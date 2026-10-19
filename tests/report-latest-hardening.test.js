'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { createReportLatestStore, LATEST_LIMIT } = require('../lib/report-latest-store');
const { createArcadiaScopePolicyMiddleware } = require('../lib/middleware/arcadia-scope-policy');
const { validReport } = require('./report-latest-fixture');

function makeRes() {
  const headers = {};
  const res = { statusCode: null, body: null, headers };
  res.status = jest.fn(code => { res.statusCode = code; return res; });
  res.json = jest.fn(payload => { res.body = payload; return res; });
  res.setHeader = jest.fn((name, value) => { headers[name.toLowerCase()] = value; return res; });
  return res;
}

describe('report-latest-hardening: store UTF-8 fatal decode, write fd close, and pre-commit normalization', () => {
  let root;
  let notesDir;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'report-latest-hardening-'));
    notesDir = path.join(root, 'notes');
    fs.mkdirSync(notesDir, { recursive: true });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  describe('Fatal TextDecoder UTF-8 decode & invalid byte corruption', () => {
    test('corrupt byte in artifact fails closed as REPORT_LATEST_CORRUPT without silent U+FFFD repair and does not rewrite disk bytes', () => {
      const scope = { id: 'encl-1', kind: 'enclosure' };
      const store = createReportLatestStore({ fs, path, notesDir });

      // Publish a valid report
      const published = store.publish(scope, validReport('encl-1', 'enclosure'));
      expect(published.status).toBe('saved');

      const latestFilePath = path.join(notesDir, 'encl-1', '.keeper-reports', 'latest.json');
      expect(fs.existsSync(latestFilePath)).toBe(true);

      const originalBytes = fs.readFileSync(latestFilePath);
      expect(Buffer.isBuffer(originalBytes)).toBe(true);

      // Corrupt a byte in the artifact payload (corrupt gzip magic byte)
      const corruptedBytes = Buffer.from(originalBytes);
      const corruptOffset = 26; // First byte of compressed payload
      corruptedBytes[corruptOffset] ^= 0xFF;
      fs.writeFileSync(latestFilePath, corruptedBytes);

      // Read must throw REPORT_LATEST_UNAVAILABLE with cause REPORT_LATEST_CORRUPT
      let thrownError = null;
      try {
        store.read(scope);
      } catch (err) {
        thrownError = err;
      }

      expect(thrownError).toBeDefined();
      expect(thrownError.code).toBe('REPORT_LATEST_UNAVAILABLE');
      expect(thrownError.cause?.code).toBe('REPORT_LATEST_CORRUPT');

      // Verify read did NOT rewrite or repair the bytes on disk
      const bytesAfterRead = fs.readFileSync(latestFilePath);
      expect(bytesAfterRead.equals(corruptedBytes)).toBe(true);
      expect(bytesAfterRead[corruptOffset]).toBe(corruptedBytes[corruptOffset]);
    });

    test('corrupt byte in legacy plain JSON fails closed as REPORT_LATEST_CORRUPT without silent U+FFFD repair and does not rewrite disk bytes', () => {
      const scope = { id: 'encl-legacy-corrupt', kind: 'enclosure' };
      const store = createReportLatestStore({ fs, path, notesDir });

      const legacyDir = path.join(notesDir, 'encl-legacy-corrupt', '.keeper-reports');
      fs.mkdirSync(legacyDir, { recursive: true, mode: 0o700 });
      const latestFilePath = path.join(legacyDir, 'latest.json');

      const legacyReport = validReport('encl-legacy-corrupt', 'enclosure');
      const legacyRecord = {
        contract_version: 'keeper-report-latest-v1',
        scope,
        status: 'saved',
        saved_at: '2026-10-15T12:00:00.000Z',
        report: legacyReport
      };
      const originalBytes = Buffer.from(JSON.stringify(legacyRecord), 'utf8');

      const frogIndex = originalBytes.indexOf(Buffer.from('Exact Markdown'));
      expect(frogIndex).toBeGreaterThan(-1);

      const corruptedBytes = Buffer.from(originalBytes);
      corruptedBytes[frogIndex] = 0xFF; // Invalid UTF-8 byte
      fs.writeFileSync(latestFilePath, corruptedBytes, { mode: 0o600 });

      let thrownError = null;
      try {
        store.read(scope);
      } catch (err) {
        thrownError = err;
      }

      expect(thrownError).toBeDefined();
      expect(thrownError.code).toBe('REPORT_LATEST_UNAVAILABLE');
      expect(thrownError.cause?.code).toBe('REPORT_LATEST_CORRUPT');

      // Verify read did NOT rewrite or repair the bytes on disk
      const bytesAfterRead = fs.readFileSync(latestFilePath);
      expect(bytesAfterRead.equals(corruptedBytes)).toBe(true);
      expect(bytesAfterRead[frogIndex]).toBe(0xFF);
    });

    test('valid Unicode (emojis, accents, multi-byte UTF-8) exact roundtrip preserved', () => {
      const scope = { id: 'unicode-encl', kind: 'enclosure' };
      const store = createReportLatestStore({ fs, path, notesDir });

      const reportWithUnicode = validReport('unicode-encl', 'enclosure');
      reportWithUnicode.markdown = '# Header 🦎\n\nAccents: é, à, ç, ü. Japanese: 爬虫類. Emoji: 🐸.\n';

      const published = store.publish(scope, reportWithUnicode);
      expect(published.status).toBe('saved');

      const readBack = store.read(scope);
      expect(readBack.status).toBe('saved');
      expect(readBack.report.markdown).toBe(reportWithUnicode.markdown);
    });
  });

  describe('Write fd close & single close attempt on error', () => {
    test('assigns fd = undefined before closeSync so close error does not attempt double-close in finally', () => {
      const scope = { id: 'encl-fd', kind: 'enclosure' };
      const closeCalls = [];
      const origCloseSync = fs.closeSync;

      let injectedError = false;
      const spiedFs = {
        ...fs,
        closeSync: jest.fn(fd => {
          closeCalls.push(fd);
          // Inject an EIO error on the temporary write fd
          if (!injectedError && closeCalls.length === 1) {
            injectedError = true;
            const err = new Error('EIO: i/o error');
            err.code = 'EIO';
            throw err;
          }
          return origCloseSync(fd);
        })
      };

      const store = createReportLatestStore({ fs: spiedFs, path, notesDir });

      let publishError = null;
      try {
        store.publish(scope, validReport('encl-fd', 'enclosure'));
      } catch (err) {
        publishError = err;
      }

      expect(publishError).toBeDefined();
      expect(publishError.code).toBe('REPORT_SAVE_FAILED');
      expect(publishError.cause?.code).toBe('EIO');

      // Crucial: closeSync must have been called ONLY ONCE for our temp write fd, NOT again in finally!
      const tempFd = closeCalls[0];
      const tempFdAttempts = closeCalls.filter(fd => fd === tempFd);
      expect(tempFdAttempts).toHaveLength(1);

      // Verify no commit occurred: destination latest.json does not exist
      const destinationPath = path.join(notesDir, 'encl-fd', '.keeper-reports', 'latest.json');
      expect(fs.existsSync(destinationPath)).toBe(false);

      // Verify temp file was unlinked
      const dirPath = path.join(notesDir, 'encl-fd', '.keeper-reports');
      const filesInDir = fs.readdirSync(dirPath);
      expect(filesInDir.filter(f => f.startsWith('.latest.'))).toHaveLength(0);
    });

    test('prior bytes are preserved if closeSync fails during replacement publish', () => {
      const scope = { id: 'encl-replace', kind: 'enclosure' };
      const store = createReportLatestStore({ fs, path, notesDir });

      // First publish succeeds
      store.publish(scope, validReport('encl-replace', 'enclosure'));
      const initialRead = store.read(scope);
      expect(initialRead.status).toBe('saved');

      // Spy fs for second publish
      const closeCalls = [];
      const origCloseSync = fs.closeSync;
      const spiedFs = {
        ...fs,
        closeSync: jest.fn(fd => {
          closeCalls.push(fd);
          if (closeCalls.length === 1) {
            const err = new Error('Simulated close I/O failure');
            err.code = 'EIO';
            throw err;
          }
          return origCloseSync(fd);
        })
      };

      const faultyStore = createReportLatestStore({ fs: spiedFs, path, notesDir });
      expect(() => faultyStore.publish(scope, validReport('encl-replace', 'enclosure')))
        .toThrow(expect.objectContaining({ code: 'REPORT_SAVE_FAILED' }));

      // The write fd was attempted exactly once
      const writeFd = closeCalls[0];
      expect(closeCalls.filter(fd => fd === writeFd)).toHaveLength(1);

      // Prior bytes were untouched
      const afterFailedPublish = store.read(scope);
      expect(afterFailedPublish.status).toBe('saved');
      expect(afterFailedPublish.saved_at).toBe(initialRead.saved_at);
    });
  });

  describe('Pre-publish validation, dateFactory, and serialization error normalization', () => {
    test('dateFactory throwing an error is normalized to REPORT_SAVE_FAILED', () => {
      const scope = { id: 'encl-df', kind: 'enclosure' };
      const store = createReportLatestStore({
        fs,
        path,
        notesDir,
        dateFactory: () => {
          throw new Error('Clock sync fault');
        }
      });

      expect(() => store.publish(scope, validReport('encl-df', 'enclosure')))
        .toThrow(expect.objectContaining({ code: 'REPORT_SAVE_FAILED' }));
    });

    test('invalid report shape throws REPORT_SAVE_FAILED', () => {
      const scope = { id: 'encl-val', kind: 'enclosure' };
      const store = createReportLatestStore({ fs, path, notesDir });

      // Malformed report object throws REPORT_SAVE_FAILED
      expect(() => store.publish(scope, { malformed: true }))
        .toThrow(expect.objectContaining({ code: 'REPORT_SAVE_FAILED' }));
    });

    test('content exceeding limit throws REPORT_SAVE_TOO_LARGE directly', () => {
      const scope = { id: 'encl-large', kind: 'enclosure' };
      const store = createReportLatestStore({ fs, path, notesDir, maxReportBytes: 1000 });

      const hugeReport = validReport('encl-large', 'enclosure');
      hugeReport.sections[0].markdown = 'x'.repeat(4096);

      expect(() => store.publish(scope, hugeReport))
        .toThrow(expect.objectContaining({ code: 'REPORT_SAVE_TOO_LARGE' }));
    });

    test('decoded content exceeding ceiling throws REPORT_SAVE_TOO_LARGE directly', () => {
      const scope = { id: 'encl-large-decoded', kind: 'enclosure' };
      const store = createReportLatestStore({ fs, path, notesDir, maxDecodedBytes: 1024 });

      const hugeReport = validReport('encl-large-decoded', 'enclosure');
      hugeReport.sections[0].markdown = 'x'.repeat(2048);

      expect(() => store.publish(scope, hugeReport))
        .toThrow(expect.objectContaining({ code: 'REPORT_SAVE_TOO_LARGE' }));
    });
  });
});

describe('Arcadia scope policy middleware: path normalization and scope handling', () => {
  function makeMiddleware() {
    return createArcadiaScopePolicyMiddleware({
      globalSurfacePolicies: [
        {
          id: 'reports-surface',
          policy: 'simulate_safe_report',
          routes: [
            'GET /api/reports',
            'POST /api/reports',
            'GET /api/reports/latest',
            'GET /api/reports/progress'
          ]
        }
      ],
      isDemoTerrariumId: id => typeof id === 'string' && id.startsWith('demo-'),
      explicitTerrariumId: req => req.query?.terrarium || null
    });
  }

  test('GET /api/reports/latest/ and /API/Reports/Latest return absent envelope without report generation and set private no-store', () => {
    const middleware = makeMiddleware();

    const variants = [
      { method: 'GET', path: '/api/reports/latest/' },
      { method: 'GET', path: '/API/Reports/Latest' },
      { method: 'GET', path: '/API/REPORTS/LATEST/' },
      { method: 'HEAD', path: '/api/reports/latest/' },
      { method: 'HEAD', path: '/API/Reports/Latest' }
    ];

    for (const v of variants) {
      const req = {
        method: v.method,
        path: v.path,
        query: { terrarium: 'demo-desert' },
        tPaths: { demo: true, terrarium: { id: 'demo-desert' } }
      };
      const res = makeRes();
      const next = jest.fn();

      const handled = middleware(req, res, next);
      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
        contract_version: 'keeper-report-latest-v1',
        scope: { id: 'demo-desert', kind: 'enclosure' },
        status: 'absent',
        saved_at: null,
        report: null
      }));
      expect(res.headers['cache-control']).toBe('private, no-store');
    }
  });

  test('POST /api/reports/ and /API/REPORTS return synthetic envelope with trusted server-resolved non-default demo scope while preserving Arcadia synthetic name and no private leak', () => {
    const middleware = makeMiddleware();

    const variants = [
      { path: '/api/reports/' },
      { path: '/API/REPORTS' },
      { path: '/API/Reports/' }
    ];

    for (const v of variants) {
      const req = {
        method: 'POST',
        path: v.path,
        query: { terrarium: 'demo-desert' },
        tPaths: { demo: true, terrarium: { id: 'demo-desert', name: 'PRIVATE REAL ENCLOSURE NAME' } }
      };
      const res = makeRes();
      const next = jest.fn();

      middleware(req, res, next);
      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
        contract_version: 'keeper-report-latest-v1',
        scope: { id: 'demo-desert', kind: 'enclosure' },
        status: 'synthetic',
        saved_at: null,
        report: expect.objectContaining({
          scope: { id: 'demo-desert', name: 'Arcadia', kind: 'enclosure' },
          markdown: expect.stringContaining('Enclosure: Arcadia (Demo)')
        })
      }));
      expect(res.headers['cache-control']).toBe('private, no-store');

      // Privacy check: verify private real enclosure name was NEVER leaked into response or markdown
      const responseStr = JSON.stringify(res.json.mock.calls[0][0]);
      expect(responseStr).not.toContain('PRIVATE REAL ENCLOSURE NAME');
    }

    // Invalid date range in query forwards error from buildDemoReport
    const badDateReq = {
      method: 'POST',
      path: '/api/reports',
      query: { terrarium: 'demo-desert', startDate: 'invalid-date' },
      tPaths: { demo: true, terrarium: { id: 'demo-desert' } }
    };
    const badDateRes = makeRes();
    middleware(badDateReq, badDateRes, jest.fn());
    expect(badDateRes.status).toHaveBeenCalledWith(400);
    expect(badDateRes.json).toHaveBeenCalledWith(expect.objectContaining({
      code: 'DATA_REPORT_RANGE_INVALID'
    }));

    // Builder scope mismatch -> 503 REPORT_DEMO_UNAVAILABLE (lines 151-153)
    jest.isolateModules(() => {
      jest.doMock('../lib/report-demo', () => ({
        buildDemoReport: jest.fn(() => ({
          body: { scope: { id: 'mismatched-id', kind: 'enclosure' } }
        }))
      }));
      const { createArcadiaScopePolicyMiddleware: createIsolatedMiddleware } = require('../lib/middleware/arcadia-scope-policy');
      const isolatedMiddleware = createIsolatedMiddleware({
        globalSurfacePolicies: [
          {
            id: 'reports-surface',
            policy: 'simulate_safe_report',
            routes: ['POST /api/reports']
          }
        ],
        isDemoTerrariumId: id => typeof id === 'string' && id.startsWith('demo-'),
        explicitTerrariumId: r => r.query?.terrarium || null
      });
      const kindMismatchReq = {
        method: 'POST',
        path: '/api/reports',
        query: { terrarium: 'demo-desert' },
        tPaths: { demo: true, terrarium: { id: 'demo-desert' } }
      };
      const kindMismatchRes = makeRes();
      isolatedMiddleware(kindMismatchReq, kindMismatchRes, jest.fn());
      expect(kindMismatchRes.status).toHaveBeenCalledWith(503);
      expect(kindMismatchRes.json).toHaveBeenCalledWith({
        error: 'Synthetic report unavailable.',
        code: 'REPORT_DEMO_UNAVAILABLE'
      });
      jest.dontMock('../lib/report-demo');
    });
  });

  test('GET /api/reports (data report dump) in demo mode serves synthetic report with trusted scope (lines 165-173)', () => {
    const middleware = makeMiddleware();

    // With server-resolved tPaths.terrarium
    const req = {
      method: 'GET',
      path: '/api/reports',
      query: { terrarium: 'demo-desert' },
      tPaths: { demo: true, terrarium: { id: 'demo-desert' } }
    };
    const res = makeRes();
    middleware(req, res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      contract_version: 'keeper-report-v1',
      scope: { id: 'demo-desert', name: 'Arcadia', kind: 'enclosure' }
    }));

    // Without req.tPaths.terrarium (defaults to null trustedScope)
    const reqNoTerr = {
      method: 'GET',
      path: '/api/reports',
      query: {},
      tPaths: { demo: true }
    };
    const resNoTerr = makeRes();
    middleware(reqNoTerr, resNoTerr, jest.fn());
    expect(resNoTerr.status).toHaveBeenCalledWith(200);
    expect(resNoTerr.json).toHaveBeenCalledWith(expect.objectContaining({
      contract_version: 'keeper-report-v1',
      scope: { id: 'demo-arcadia', name: 'Arcadia', kind: 'enclosure' }
    }));
  });

  test('GET /api/reports/progress/ and /API/Reports/Progress return synthetic idle status', () => {
    const middleware = makeMiddleware();

    const variants = [
      '/api/reports/progress/',
      '/API/Reports/Progress',
      '/API/REPORTS/PROGRESS/'
    ];

    for (const p of variants) {
      const req = {
        method: 'GET',
        path: p,
        query: { terrarium: 'demo-desert', reportId: 'synth-1' },
        tPaths: { demo: true, terrarium: { id: 'demo-desert' } }
      };
      const res = makeRes();
      const next = jest.fn();

      middleware(req, res, next);
      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        contract_version: 'keeper-report-progress-v2',
        scope: { id: 'demo-desert', kind: 'enclosure' },
        status: 'unknown',
        report_id: 'synth-1',
        synthetic: true
      });
    }

    // Without reportId query
    const reqNoId = {
      method: 'GET',
      path: '/api/reports/progress',
      query: { terrarium: 'demo-desert' },
      tPaths: { demo: true, terrarium: { id: 'demo-desert' } }
    };
    const resNoId = makeRes();
    middleware(reqNoId, resNoId, jest.fn());
    expect(resNoId.json).toHaveBeenCalledWith({
      status: 'idle',
      report_id: null,
      synthetic: true
    });
  });

  test('contradictory, missing, or whitespace scope fails closed with 400 REPORT_SCOPE_REQUIRED', () => {
    const middleware = makeMiddleware();

    const invalidScopes = [
      null,
      '',
      '   ',
      'demo-desert ',   // untrimmed whitespace
      'demo-different'  // contradictory to tPaths.terrarium.id
    ];

    for (const scopeId of invalidScopes) {
      const req = {
        method: 'GET',
        path: '/API/Reports/Latest/',
        query: { terrarium: scopeId },
        tPaths: { demo: true, terrarium: { id: 'demo-desert' } }
      };
      const res = makeRes();
      const next = jest.fn();

      middleware(req, res, next);
      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: 'An explicit valid report scope is required.',
        code: 'REPORT_SCOPE_REQUIRED'
      });
    }
  });

  test('non-demo requests pass through to next middleware without interception', () => {
    const middleware = makeMiddleware();

    const req = {
      method: 'GET',
      path: '/api/reports/latest',
      query: { terrarium: 'real-desert' },
      tPaths: { demo: false, terrarium: { id: 'real-desert' } }
    };
    const res = makeRes();
    const next = jest.fn();

    middleware(req, res, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
  });

  test('handles invalid timeframe range error in demo report paths and non-string/root path handling', () => {
    const middleware = makeMiddleware();

    // GET /api/reports with invalid date
    const getReq = {
      method: 'GET',
      path: '/api/reports',
      query: { startDate: 'invalid-date' },
      tPaths: { demo: true, terrarium: { id: 'demo-desert' } }
    };
    const getRes = makeRes();
    middleware(getReq, getRes, jest.fn());
    expect(getRes.status).toHaveBeenCalledWith(400);
    expect(getRes.json).toHaveBeenCalledWith(expect.objectContaining({
      code: 'DATA_REPORT_RANGE_INVALID'
    }));

    // GET /api/reports without query object (covers req.query || {} fallback)
    const getNoQuery = {
      method: 'GET',
      path: '/api/reports',
      tPaths: { demo: true, terrarium: { id: 'demo-desert' } }
    };
    const resNoQuery = makeRes();
    middleware(getNoQuery, resNoQuery, jest.fn());
    expect(resNoQuery.status).toHaveBeenCalledWith(200);

    // Non-string path and root path
    const rootReq = {
      method: 'GET',
      path: '/',
      tPaths: { demo: true, terrarium: { id: 'demo-desert' } }
    };
    const nextRoot = jest.fn();
    middleware(rootReq, makeRes(), nextRoot);
    expect(nextRoot).toHaveBeenCalled();

    const noPathReq = {
      method: 'GET',
      path: null,
      tPaths: { demo: true, terrarium: { id: 'demo-desert' } }
    };
    const nextNoPath = jest.fn();
    middleware(noPathReq, makeRes(), nextNoPath);
    expect(nextNoPath).toHaveBeenCalled();
  });
});
