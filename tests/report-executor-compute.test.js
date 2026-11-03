'use strict';

const fs = require('fs');
const path = require('path');
const {
  createSafePiAdapter,
  ProgressForwardingMap,
  executeReportGeneration,
  executeReportDecode,
  executeInspectMetadata
} = require('../lib/report-executor/compute');
const { validReport } = require('./report-latest-fixture');
const { createAuthorityFixture } = require('./helpers/report-v10-liveness-fixture');
const { createExecutorTempDir, cleanupExecutorTempDir } = require('./helpers/report-executor-fixture');

describe('report-executor-compute', () => {
  let tempDir;

  beforeEach(() => {
    tempDir = createExecutorTempDir('rep-compute-');
  });

  afterEach(() => {
    cleanupExecutorTempDir(tempDir);
  });

  test('executeReportGeneration throws when scope kind is invalid', async () => {
    await expect(
      executeReportGeneration({ scope: { id: 'enc-1', kind: 'invalid-kind' } }, {})
    ).rejects.toMatchObject({ code: 'REPORT_SCOPE_REQUIRED' });
  });

  test('createSafePiAdapter permits allowlisted GET paths and blocks mutations', async () => {
    expect(createSafePiAdapter({})).toBeNull();

    const mockFetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ value: 42 })
    }));

    const pi = createSafePiAdapter({
      baseUrl: 'http://localhost:8080',
      fetchImpl: mockFetch
    });

    // Allowed GETs
    const latest = await pi.getJson('/api/sensors/latest?terrarium=enc-1');
    expect(latest).toEqual({ value: 42 });

    const history = await pi.getJson('/api/sensors/history?start=a&end=b');
    expect(history).toEqual({ value: 42 });

    // Blocked GET
    await expect(pi.getJson('/api/config')).rejects.toMatchObject({ code: 'PI_PATH_FORBIDDEN' });

    // Blocked POST
    expect(() => pi.postJson()).toThrow(/forbidden/);
  });

  test('ProgressForwardingMap invokes onProgress callback', () => {
    const calls = [];
    const map = new ProgressForwardingMap((e) => calls.push(e));
    map.set('k1', { pct: 50 });
    expect(calls).toEqual([{ pct: 50 }]);
  });

  test('executeReportGeneration handles server sensor history source and snapshot lifecycle', async () => {
    const notesDir = path.join(tempDir, 'notes');
    const jobDir = path.join(tempDir, 'spool');
    fs.mkdirSync(notesDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(jobDir, { recursive: true, mode: 0o700 });

    const fix = createAuthorityFixture(1, { terrariumId: 'enc-1' });

    const mockCompiler = {
      buildReport: jest.fn(async () => ({
        status: 200,
        body: validReport('enc-1', 'enclosure')
      }))
    };

    const manifest = await executeReportGeneration(
      {
        scope: { id: 'enc-1', kind: 'enclosure' },
        reportId: 'rep-srv-1',
        query: {},
        spoolDir: jobDir,
        capabilities: {
          notesDir,
          sensorHistorySource: 'server',
          dbPath: fix.dbPath
        }
      },
      {
        fs,
        path,
        Database: require('better-sqlite3'),
        openSensorAuthorityStoreSnapshotReadOnlyV10: require('../lib/sensor-authority-store-v10').openSensorAuthorityStoreSnapshotReadOnlyV10,
        createDiagnosticService: () => mockCompiler,
        createSensorsService: ({ canonicalPageReader }) => {
          canonicalPageReader({ terrariumId: 'enc-1', from: new Date(Date.now() - 86400000).toISOString(), to: new Date().toISOString() });
          return {};
        }
      }
    );

    expect(manifest.status).toBe('saved');
    fs.rmSync(fix.tempDir, { recursive: true, force: true });
  }, 30000);

  test('executeReportGeneration handles pi sensor history source', async () => {
    const jobDir = path.join(tempDir, 'gen-pi-spool');
    fs.mkdirSync(jobDir, { recursive: true, mode: 0o700 });

    let sensorsCreated = false;
    const manifest = await executeReportGeneration(
      {
        scope: { id: 'enc-1', kind: 'enclosure' },
        reportId: 'rep-pi-1',
        query: {},
        spoolDir: jobDir,
        capabilities: {
          notesDir: tempDir,
          sensorHistorySource: 'pi',
          piBaseUrl: 'http://localhost:8080'
        }
      },
      {
        fs,
        path,
        createSensorsService: () => {
          sensorsCreated = true;
          return {};
        },
        createDiagnosticService: () => ({
          buildReport: async () => ({ status: 200, body: validReport('enc-1', 'enclosure') })
        })
      }
    );

    expect(manifest.status).toBe('saved');
    expect(sensorsCreated).toBe(true);
  });

  test('executeReportGeneration throws when buildReport returns an error status', async () => {
    const jobDir = path.join(tempDir, 'gen-err-spool');
    fs.mkdirSync(jobDir, { recursive: true, mode: 0o700 });

    await expect(
      executeReportGeneration(
        {
          scope: { id: 'enc-1', kind: 'enclosure' },
          reportId: 'rep-err-1',
          query: {},
          spoolDir: jobDir,
          capabilities: { notesDir: tempDir }
        },
        {
          fs,
          path,
          createDiagnosticService: () => ({
            buildReport: async () => ({ status: 500, body: { code: 'REPORT_GENERATION_FAILED', error: 'Failed' } })
          })
        }
      )
    ).rejects.toMatchObject({ code: 'REPORT_GENERATION_FAILED' });

    // Empty generated report
    await expect(
      executeReportGeneration(
        {
          scope: { id: 'enc-1', kind: 'enclosure' },
          reportId: 'rep-empty',
          query: {},
          spoolDir: jobDir,
          capabilities: { notesDir: tempDir }
        },
        {
          fs,
          path,
          createDiagnosticService: () => ({
            buildReport: async () => null
          })
        }
      )
    ).rejects.toMatchObject({ code: 'REPORT_GENERATION_FAILED' });

    // Report validation failure
    await expect(
      executeReportGeneration(
        {
          scope: { id: 'enc-1', kind: 'enclosure' },
          reportId: 'rep-val-err',
          query: {},
          spoolDir: jobDir,
          capabilities: { notesDir: tempDir }
        },
        {
          fs,
          path,
          createDiagnosticService: () => ({
            buildReport: async () => ({ status: 200, body: { invalid: 'schema' } })
          })
        }
      )
    ).rejects.toMatchObject({ code: 'REPORT_VALIDATION_FAILED' });

    // Missing compiler factory
    await expect(
      executeReportGeneration(
        {
          scope: { id: 'enc-1', kind: 'enclosure' },
          reportId: 'rep-no-compiler',
          query: {},
          spoolDir: jobDir,
          capabilities: { notesDir: tempDir }
        },
        { fs, path, createDiagnosticService: null }
      )
    ).rejects.toMatchObject({ code: 'REPORT_GENERATION_FAILED' });

    // Snapshot closure when read session initialization fails
    let snapshotClosed = false;
    const failingSnapshot = {
      close: jest.fn(() => { snapshotClosed = true; })
    };
    await expect(
      executeReportGeneration(
        {
          scope: { id: 'enc-1', kind: 'enclosure' },
          reportId: 'rep-snap-err',
          query: {},
          spoolDir: jobDir,
          capabilities: { notesDir: tempDir, sensorHistorySource: 'server', dbPath: '/snap' }
        },
        {
          fs,
          path,
          Database: function() {},
          openSensorAuthorityStoreSnapshotReadOnlyV10: async () => failingSnapshot,
          createDiagnosticService: () => { throw new Error('early'); }
        }
      )
    ).rejects.toThrow();
    expect(snapshotClosed).toBe(true);
  });

  test('createSafePiAdapter handles HTTP and timeout errors', async () => {
    const mockFetchErr = jest.fn(async () => ({ ok: false, status: 500 }));
    const piHttpErr = createSafePiAdapter({ baseUrl: 'http://localhost:8080', fetchImpl: mockFetchErr });
    await expect(piHttpErr.getJson('/api/sensors/latest?terrarium=enc-1')).rejects.toMatchObject({ code: 'PI_BAD_STATUS' });

    const mockFetchTimeout = jest.fn(async () => {
      const err = new Error('abort');
      err.name = 'AbortError';
      throw err;
    });
    const piTimeout = createSafePiAdapter({ baseUrl: 'http://localhost:8080', fetchImpl: mockFetchTimeout });
    await expect(piTimeout.getJson('/api/sensors/latest?terrarium=enc-1')).rejects.toMatchObject({ name: 'AbortError' });
  });

  test('executeReportDecode reads existing saved report from latest.json', async () => {
    const encReportsDir = path.join(tempDir, 'enc-saved', '.keeper-reports');
    fs.mkdirSync(encReportsDir, { recursive: true, mode: 0o700 });

    const { createReportLatestStore } = require('../lib/report-latest-store');
    const store = createReportLatestStore({ fs, path, notesDir: tempDir });
    store.publish({ id: 'enc-saved', kind: 'enclosure' }, validReport('enc-saved', 'enclosure'), { reportId: 'rep-saved-1' });

    const spoolDir = path.join(tempDir, 'dec-saved-spool');
    fs.mkdirSync(spoolDir, { recursive: true, mode: 0o700 });

    const manifest = await executeReportDecode(
      {
        scope: { id: 'enc-saved', kind: 'enclosure' },
        spoolDir,
        capabilities: { notesDir: tempDir }
      },
      { fs, path }
    );

    expect(manifest.status).toBe('saved');
    expect(manifest.reportId).toBe('rep-saved-1');
    expect(fs.existsSync(path.join(spoolDir, 'wire.json'))).toBe(true);
  });

  test('executeReportDecode and executeInspectMetadata read through anchored store', async () => {
    const encReportsDir = path.join(tempDir, 'enc-1', '.keeper-reports');
    fs.mkdirSync(encReportsDir, { recursive: true, mode: 0o700 });

    const spoolDir = path.join(tempDir, 'dec-spool');
    fs.mkdirSync(spoolDir, { recursive: true, mode: 0o700 });

    // When absent
    const absentManifest = await executeReportDecode(
      {
        scope: { id: 'enc-1', kind: 'enclosure' },
        spoolDir,
        capabilities: { notesDir: tempDir }
      },
      { fs, path }
    );
    expect(absentManifest.status).toBe('absent');

    // Metadata only inspect
    const meta = await executeInspectMetadata(
      {
        scope: { id: 'enc-1', kind: 'enclosure' },
        capabilities: { notesDir: tempDir }
      },
      { fs, path }
    );
    expect(meta.status).toBe('absent');
  });
});
