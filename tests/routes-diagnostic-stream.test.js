'use strict';

const express = require('express');
const request = require('supertest');
const { createDiagnosticRouter } = require('../routes/diagnostic');
const { openPreparedWire } = require('../lib/report-artifact-io');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');

describe('routes-diagnostic-stream', () => {
  let tempDir;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'route-stream-test-'));
  });

  afterEach(() => {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch (_) {}
  });

  function setupApp(mockService) {
    const app = express();
    app.use(express.json());
    // Attach tPaths middleware simulator
    app.use((req, res, next) => {
      const terrariumId = req.query.terrarium || 'enc-1';
      req.tPaths = {
        terrarium: { id: terrariumId, name: 'Habitat 1' }
      };
      next();
    });
    const router = createDiagnosticRouter({
      routes: ['reports', 'progress'],
      service: mockService
    });
    app.use(router);
    return app;
  }

  async function makeWire(name = 'wire.json', data = { contract_version: 'keeper-report-latest-v1', status: 'saved', report: { summary: 'ok' } }, sub = '') {
    const spoolDir = path.join(tempDir, sub || 'spool');
    if (!fs.existsSync(spoolDir)) {
      fs.mkdirSync(spoolDir, { mode: 0o700, recursive: true });
    }
    const wirePath = path.join(spoolDir, name);
    const content = Buffer.from(JSON.stringify(data), 'utf8');
    fs.writeFileSync(wirePath, content, { mode: 0o600 });
    fs.chmodSync(wirePath, 0o600);
    const sha256 = crypto.createHash('sha256').update(content).digest('hex');

    const manifest = {
      scopeId: 'enc-1',
      reportId: 'rep-123',
      wire: {
        name,
        size: content.length,
        sha256
      }
    };

    const wireHandle = await openPreparedWire({
      spoolDir,
      manifest,
      expect: { scopeId: 'enc-1', reportId: 'rep-123' },
      fs
    });

    return { wireHandle, data, spoolDir };
  }

  test('GET /api/reports/latest streams response when service returns branded wireHandle', async () => {
    const { wireHandle, data } = await makeWire('wire.json', { contract_version: 'keeper-report-latest-v1', status: 'saved', report: { summary: 'ok' } }, 'spool-get');

    const mockService = {
      getLatestReport: jest.fn(async () => ({
        status: 200,
        wireHandle
      }))
    };

    const app = setupApp(mockService);
    const res = await request(app)
      .get('/api/reports/latest?terrarium=enc-1')
      .expect(200)
      .expect('Content-Type', /application\/json/)
      .expect('Cache-Control', 'private, no-store');

    expect(res.body).toEqual(data);
    expect(mockService.getLatestReport).toHaveBeenCalledWith(expect.anything(), 'enc-1');
  });

  test('legacy GET streams a direct branded handle without wrapping or serializing it', async () => {
    const { wireHandle, data } = await makeWire();
    const app = setupApp({ buildReport: async () => wireHandle });
    const res = await request(app).get('/api/reports?terrarium=enc-1').expect(200);
    expect(res.body).toEqual(data);
  });

  test('GET /api/reports/latest handles absent report with res.json', async () => {
    const absentData = {
      contract_version: 'keeper-report-latest-v1',
      status: 'absent',
      saved_at: null,
      report: null
    };

    const mockService = {
      getLatestReport: jest.fn(async () => absentData)
    };

    const app = setupApp(mockService);
    const res = await request(app)
      .get('/api/reports/latest?terrarium=enc-1')
      .expect(200);

    expect(res.body).toEqual(absentData);
  });

  test('GET /api/reports/latest handles errors with appropriate status codes', async () => {
    const mockService = {
      getLatestReport: jest.fn(async () => {
        throw Object.assign(new Error('Blocked'), { code: 'REPORT_RESTORE_BLOCKED' });
      })
    };

    const app = setupApp(mockService);
    const res = await request(app)
      .get('/api/reports/latest?terrarium=enc-1')
      .expect(503);

    expect(res.body).toEqual({
      error: 'Report storage is temporarily unavailable.',
      code: 'REPORT_RESTORE_BLOCKED'
    });
  });

  test('POST /api/reports streams response when service returns wireHandle', async () => {
    const responseData = { contract_version: 'keeper-report-latest-v1', status: 'saved', report: { id: 'rep-post-1' } };
    const { wireHandle } = await makeWire('wire.json', responseData, 'spool-post');

    const mockService = {
      generateLatestReport: jest.fn(async () => ({
        status: 200,
        wireHandle
      }))
    };

    const app = setupApp(mockService);
    const res = await request(app)
      .post('/api/reports?terrarium=enc-1&reportId=rep-post-1')
      .expect(200)
      .expect('Content-Type', /application\/json/)
      .expect('Cache-Control', 'private, no-store');

    expect(res.body).toEqual(responseData);
  });

  test('POST /api/reports translates resident context error codes', async () => {
    const mockService = {
      generateLatestReport: jest.fn(async () => ({
        status: 503,
        body: { code: 'RESIDENT_CONTEXT_UNAVAILABLE' }
      }))
    };

    const app = setupApp(mockService);
    const res = await request(app)
      .post('/api/reports?terrarium=enc-1&reportId=rep-ctx-1')
      .expect(503);

    expect(res.body).toEqual({
      error: 'Saved enclosure context is unavailable.',
      code: 'RESIDENT_CONTEXT_UNAVAILABLE'
    });
  });

  test('GET /api/reports/progress returns private no-store JSON', async () => {
    const mockService = {
      reportProgressV2: jest.fn(async () => ({
        contract_version: 'keeper-report-progress-v2',
        scope: { id: 'enc-1', kind: 'enclosure' },
        report_id: 'rep-prog-1',
        status: 'generating',
        pct: 42
      }))
    };

    const app = setupApp(mockService);
    const res = await request(app)
      .get('/api/reports/progress?terrarium=enc-1&reportId=rep-prog-1')
      .expect(200)
      .expect('Cache-Control', 'private, no-store');

    expect(res.body.status).toBe('generating');
    expect(res.body.pct).toBe(42);
  });

  test('routes reject unbranded duck-typed pipeResponse, forged symbol and unbranded sendWire', async () => {
    // 1. Duck-typed pipeResponse
    const unbrandedDuckType = {
      status: 200,
      body: { data: 'duck-fallback' },
      pipeResponse: jest.fn((res) => {
        res.status(200).send('should-not-be-called');
      })
    };

    const app1 = setupApp({ getLatestReport: jest.fn(async () => unbrandedDuckType) });
    const res1 = await request(app1).get('/api/reports/latest?terrarium=enc-1').expect(200);
    expect(unbrandedDuckType.pipeResponse).not.toHaveBeenCalled();
    expect(res1.body).toEqual({ data: 'duck-fallback' });

    // 2. Forged global symbol with pipeResponse
    const forgedSymbolObj = {
      [Symbol.for('terrarium.prepared_wire_handle')]: true,
      status: 200,
      body: { data: 'forged-fallback' },
      pipeResponse: jest.fn()
    };
    const app2 = setupApp({ getLatestReport: jest.fn(async () => forgedSymbolObj) });
    const res2 = await request(app2).get('/api/reports/latest?terrarium=enc-1').expect(200);
    expect(forgedSymbolObj.pipeResponse).not.toHaveBeenCalled();
    expect(res2.body).toEqual({ data: 'forged-fallback' });

    // 3. Unbranded sendWire delegate
    const unbrandedSendWire = {
      status: 200,
      body: { data: 'sendwire-fallback' },
      sendWire: jest.fn((res) => {
        res.status(200).send('arbitrary-delegate-invoked');
      })
    };
    const app3 = setupApp({ getLatestReport: jest.fn(async () => unbrandedSendWire) });
    const res3 = await request(app3).get('/api/reports/latest?terrarium=enc-1').expect(200);
    expect(unbrandedSendWire.sendWire).not.toHaveBeenCalled();
    expect(res3.body).toEqual({ data: 'sendwire-fallback' });
  });

  test('sendResult supports nested body.wireHandle when genuinely branded', async () => {
    const responseData = { contract_version: 'keeper-report-latest-v1', status: 'saved', nested: true };
    const { wireHandle } = await makeWire('wire.json', responseData, 'spool-nested');

    const mockServiceNested = {
      getLatestReport: jest.fn(async () => ({
        status: 200,
        body: { wireHandle }
      }))
    };

    const appNested = setupApp(mockServiceNested);
    const resNested = await request(appNested)
      .get('/api/reports/latest?terrarium=enc-1')
      .expect(200);
    expect(resNested.body).toEqual(responseData);
  });
});
