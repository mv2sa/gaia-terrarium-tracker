'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { EventEmitter } = require('events');
const { executeReportGeneration, executeReportDecode, executeInspectMetadata, createSafePiAdapter, ProgressForwardingMap } = require('../lib/report-executor/compute');
const { parseIpcMessage, MAX_IPC_PAYLOAD_BYTES } = require('../lib/report-executor/ipc');
const { runChildWorker } = require('../lib/report-executor/child-entry');
const { startReportWorkerIfMain, runChildWorkerWithServices, buildReadonlyComputeDeps } = require('../lib/server-wiring/report-worker-entry');
const { validReport } = require('./report-latest-fixture');

describe('report compute and child defensive contracts', () => {
  let root;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'report-defensive-')); fs.chmodSync(root, 0o700); });
  afterEach(() => fs.rmSync(root, { recursive: true }));

  function job(overrides = {}) {
    return { scope: { id: 'scope-a', kind: 'enclosure' }, reportId: 'attempt-a',
      asOfMs: Date.parse('2026-11-02T12:00:00Z'), query: {}, spoolDir: root, capabilities: { notesDir: root }, ...overrides };
  }
  function compiler(body = validReport('scope-a', 'enclosure')) {
    return { createDiagnosticService: jest.fn(() => ({ buildReport: async () => ({ body }) })) };
  }

  test('enforces bounded IPC object payloads as well as serialized strings', () => {
    expect(() => parseIpcMessage({ type: 'progress', seq: 1, jobId: 'job-a', entry: 'x'.repeat(MAX_IPC_PAYLOAD_BYTES) }))
      .toThrow(expect.objectContaining({ code: 'IPC_PROTOCOL_ERROR' }));
  });

  test('does not expose opaque progress callback failures or require a subscriber', () => {
    const map = new ProgressForwardingMap(() => { throw new Error('opaque'); });
    expect(map.set('progress', { pct: 1 }).get('progress')).toEqual({ pct: 1 });
    expect(new ProgressForwardingMap().set('empty', null).get('empty')).toBeNull();
  });

  test('safe sensor adapter rejects an empty or non-allowlisted path', async () => {
    const pi = createSafePiAdapter({ baseUrl: 'http://127.0.0.1:1' });
    await expect(pi.getJson()).rejects.toMatchObject({ code: 'PI_PATH_FORBIDDEN' });
  });

  test('default compute ports fail closed without an explicit compiler', async () => {
    await expect(executeReportGeneration(job())).rejects.toMatchObject({ code: 'REPORT_GENERATION_FAILED' });
  });

  test.each([
    { name: 'empty result', result: null, code: 'REPORT_GENERATION_FAILED' },
    { name: 'status without body', result: { status: 500 }, code: 'REPORT_GENERATION_FAILED' },
    { name: 'typed compiler failure', result: { status: 503, body: { code: 'RESIDENT_CONTEXT_UNAVAILABLE' } }, code: 'RESIDENT_CONTEXT_UNAVAILABLE' },
    { name: 'invalid complete report', result: { body: {} }, code: 'REPORT_VALIDATION_FAILED' }
  ])('preserves $name without producing a successful artifact', async ({ result, code }) => {
    await expect(executeReportGeneration(job(), {
      createDiagnosticService: () => ({ buildReport: async () => result })
    })).rejects.toMatchObject({ code });
    expect(fs.readdirSync(root)).toEqual([]);
  });

  test('legacy full-report GET writes the original bare report, not a saved envelope', async () => {
    const report = validReport('scope-a', 'enclosure');
    const output = await executeReportGeneration(job({ command: 'build', reportId: null, capabilities: undefined }), compiler(report));
    expect(JSON.parse(fs.readFileSync(path.join(root, output.wire.name), 'utf8'))).toEqual(report);
    expect(output.reportId).toBeNull();
  });

  test('legacy Data Report writes its original Markdown/period body', async () => {
    const body = { markdown: '# Complete evidence', period: { timezone: 'Etc/UTC' } };
    const result = await executeReportGeneration(job({ command: 'context', reportId: null }), {
      createDiagnosticService: () => ({ contextDump: async () => ({ body }) })
    });
    expect(result.status).toBe('built');
    expect(JSON.parse(fs.readFileSync(path.join(root, result.wire.name), 'utf8'))).toEqual(body);
    expect(fs.readdirSync(root)).toEqual(['wire.json']);
  });

  test('resolves registered metadata before opening any fallback scope paths', async () => {
    const getTerrariumPaths = jest.fn();
    await expect(executeReportGeneration(job(), {
      buildReadonlyComputeDeps: () => ({ loadRegistry: () => ({}), getRegistryTerrariums: () => [], getTerrariumPaths }),
      ...compiler()
    })).rejects.toMatchObject({ code: 'REPORT_SCOPE_UNAVAILABLE' });
    expect(getTerrariumPaths).not.toHaveBeenCalled();
  });

  test('uses the trusted as-of time, registered paths and timezone resolver in the compiler', async () => {
    const resolved = { terrarium: { id: 'scope-a', name: 'Actual registered name' } };
    let deps;
    await executeReportGeneration(job(), {
      sensorsService: {},
      buildReadonlyComputeDeps: () => ({
        loadRegistry: () => ({ terrariums: [resolved.terrarium] }),
        getRegistryTerrariums: registry => registry.terrariums,
        getTerrariumPaths: () => resolved
      }),
      createDiagnosticService: input => {
        deps = input;
        return { buildReport: async paths => {
          expect(paths).toBe(resolved);
          return { body: validReport('scope-a', 'enclosure') };
        } };
      }
    });
    expect(deps.dateFactory().toISOString()).toBe('2026-11-02T12:00:00.000Z');
  });

  test('default anchored metadata and decoding do not create missing saved slots', async () => {
    const request = job();
    await expect(executeInspectMetadata(request)).resolves.toMatchObject({ status: 'absent', reportId: null });
    await expect(executeReportDecode(request)).resolves.toMatchObject({ status: 'absent', reportId: null });
    expect(fs.readdirSync(root)).toEqual(['wire.json']);
  });

  test('pure composition and conditional entry expose no writer initialization', () => {
    const deps = buildReadonlyComputeDeps({ notesDir: root, registryFile: path.join(root, 'registry.json') });
    expect(deps.residentContextReader.enabled).toBe(false);
    const target = new EventEmitter();
    const on = jest.spyOn(target, 'on');
    const moduleToken = {};
    startReportWorkerIfMain(moduleToken, {}, target);
    expect(on).not.toHaveBeenCalled();
    startReportWorkerIfMain(moduleToken, moduleToken, target);
    expect(on).toHaveBeenCalledWith('message', expect.any(Function));
  });

  test('default worker target uses the process event port only when explicitly installed', () => {
    const listener = jest.spyOn(process, 'on').mockReturnValue(process);
    try {
      runChildWorker(); runChildWorkerWithServices();
      expect(listener).toHaveBeenCalledWith('message', expect.any(Function));
    }
    finally { listener.mockRestore(); }
  });

  test.each(['missing', 'callback', 'throw'])('worker transport %s failure has a bounded terminal outcome', async mode => {
    const target = new EventEmitter();
    const exit = new Promise(resolve => { target.exit = resolve; });
    if (mode === 'callback') target.send = (message, callback) => callback(new Error('closed'));
    if (mode === 'throw') target.send = () => { throw new Error('closed'); };
    runChildWorker(target);
    target.emit('message', 'bad envelope');
    await expect(exit).resolves.toBe(1);
  });

  test.each([
    { type: 0x01021994, bavail: 10000000, bsize: 4096 },
    { type: 0x858458f6, bavail: 10000000, bsize: 4096 },
    { type: 0xef53, bavail: 1, bsize: 4096 }
  ])('refuses staging type/capacity $type/$bavail without opening the authority', async space => {
    const snapshot = jest.fn();
    await expect(executeReportGeneration(job({ capabilities: {
      notesDir: root, sensorHistorySource: 'server', dbPath: path.join(root, 'authority.db')
    } }), {
      fs: { ...fs, statfsSync: () => space },
      openSensorAuthorityStoreSnapshotReadOnlyV10: snapshot,
      ...compiler()
    })).rejects.toMatchObject({ code: 'REPORT_SAVE_TOO_LARGE' });
    expect(snapshot).not.toHaveBeenCalled();
  });

  test.each([true, false])('forwards actual snapshot-copy work with request identity: %s', async withIdentity => {
    const entries = [];
    const close = jest.fn();
    const database = { close };
    const session = { close, listEvents: jest.fn(), logicalSeriesResolver: {} };
    const spoolDir = path.join(root, 'spool');
    fs.mkdirSync(spoolDir, { mode: 0o700 });
    const request = job({ reportId: withIdentity ? 'attempt-a' : null, spoolDir, capabilities: {
      notesDir: path.join(root, 'notes'), sensorHistorySource: 'server', dbPath: path.join(root, 'authority.sqlite'),
      registeredTerrariumIds: ['scope-a'], authDir: path.join(root, 'notes/auth'), mediaDir: path.join(root, 'notes/media')
    } });
    const output = await executeReportGeneration(request, {
      ...compiler(), onProgress: entry => entries.push(entry),
      createSensorHistoryReadSession: options => {
        expect(options.database).toBe(database);
        expect(options.terrariumIds).toEqual(['scope-a']);
        expect(options.validateTerrarium('scope-a')).toBe(true);
        expect(options.validateTerrarium('foreign-scope')).toBe(false);
        return session;
      },
      openSensorAuthorityStoreSnapshotReadOnlyV10: async options => {
        expect(options.backupProgress({ totalPages: 0, remainingPages: 0 })).toBe(256);
        expect(options.backupProgress({ totalPages: 4, remainingPages: 1 })).toBe(256);
        return database;
      }
    });
    expect(output.status).toBe('saved');
    expect(close).toHaveBeenCalledTimes(1);
    expect(entries.slice(0, 1)).toEqual(withIdentity ? [{
      stage: 'acquisition', step: 1, total_steps: 3, action: 'Preparing report…', cursor_date: null,
      pct: 1, completed_units: 3, total_units: 4, unit: 'snapshot_pages'
    }] : []);
    expect(entries.every(entry => entry.cursor_date === null && entry.unit === 'snapshot_pages')).toBe(true);
  });

  test('explicit compiler can use the Pi source without a supplied sensor constructor', async () => {
    const result = await executeReportGeneration(job({
      capabilities: { notesDir: root, sensorHistorySource: 'pi' }, asOfMs: undefined
    }), { ...compiler(), dateFactory: () => new Date('2026-11-02T12:00:00Z') });
    expect(result.savedAt).toBe('2026-11-02T12:00:00.000Z');
  });

  test('anchored metadata retains the legacy missing-report-id distinction', async () => {
    const request = job();
    const directory = path.join(root, 'scope-a', '.keeper-reports');
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(directory, 'latest.json'), JSON.stringify({
      contract_version: 'keeper-report-latest-v1', scope: request.scope,
      status: 'saved', saved_at: '2026-11-02T12:00:00.000Z', report: validReport('scope-a', 'enclosure')
    }), { mode: 0o600 });
    await expect(executeInspectMetadata(request)).resolves.toMatchObject({ status: 'saved', reportId: null });
    await expect(executeReportDecode(request)).resolves.toMatchObject({ status: 'saved', reportId: null });
  });

  test.each(['malformed', 'abort', 'progress', 'success', 'failure'])('worker event port tolerates an absent exit hook for %s', async mode => {
    const target = new EventEmitter();
    const messages = [];
    target.send = (message, callback) => { messages.push(message); callback(); };
    runChildWorker(target, {
      ...compiler(),
      createDiagnosticService: mode === 'failure' ? () => { throw new Error('opaque'); } : compiler().createDiagnosticService
    });
    const handle = target.listeners('message')[0];
    const command = { type: 'job', jobId: 'job-a', seq: 1, command: 'generate', payload: job() };
    const messagesByMode = {
      malformed: 'bad input', abort: { type: 'abort', jobId: 'job-a', seq: 1 },
      progress: { type: 'progress', jobId: 'job-a', seq: 1 }, success: command, failure: command
    };
    await handle(messagesByMode[mode]);
    const expected = { malformed: ['error'], abort: [], progress: [], success: ['complete'], failure: ['error'] };
    expect(messages.filter(message => message.type !== 'memory').map(message => message.type)).toEqual(expected[mode]);
  });

  test('a progress transport failure cannot create an unhandled rejection or truncate terminal delivery', async () => {
    const target = new EventEmitter();
    const messages = [];
    target.send = (message, callback) => {
      messages.push(message);
      callback(message.type === 'progress' ? new Error('closed progress') : undefined);
    };
    target.exit = jest.fn();
    runChildWorker(target, { createDiagnosticService: ({ activeReportProgress }) => ({
      buildReport: async () => {
        activeReportProgress.set('progress', { pct: 1 });
        return { body: validReport('scope-a', 'enclosure') };
      }
    }) });
    await target.listeners('message')[0]({ type: 'job', jobId: 'job-a', seq: 1, command: 'generate', payload: job() });
    expect(messages.filter(message => message.type !== 'memory').map(message => message.type)).toEqual(['progress', 'complete']);
    expect(target.exit).toHaveBeenCalledWith(0);
  });

  test.each([undefined, Date.parse('2026-11-02T12:00:00Z')])('worker time-bound sensors use the captured as-of value %s', async asOfMs => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-11-02T12:00:00Z'));
    let dependencies;
    try {
      await executeReportGeneration(job({ asOfMs, capabilities: { notesDir: root, sensorHistorySource: 'pi' } }), {
        createSensorsService: ({ trendWindowResolver }) => {
          expect(trendWindowResolver.resolve({ range: '30d' }).anchor_at).toBe('2026-11-02T12:00:00.000Z');
          return {};
        },
        createDiagnosticService: deps => {
          dependencies = deps;
          return { buildReport: async () => ({ body: validReport('scope-a', 'enclosure') }) };
        }
      });
      expect(dependencies.dateFactory().toISOString()).toBe('2026-11-02T12:00:00.000Z');
    } finally { now.mockRestore(); }
  });

  test('a failed sensor constructor closes its acquired read session, even if close reports an error', async () => {
    const close = jest.fn(() => { throw new Error('close failed'); });
    await expect(executeReportGeneration(job({ capabilities: {
      notesDir: root, sensorHistorySource: 'server', dbPath: path.join(root, 'authority.sqlite')
    } }), {
      ...compiler(), openSensorAuthorityStoreSnapshotReadOnlyV10: async () => ({}),
      createSensorHistoryReadSession: () => ({ close, listEvents: jest.fn(), logicalSeriesResolver: {} }),
      createSensorsService: () => { throw new Error('sensor constructor refused'); }
    })).rejects.toThrow('sensor constructor refused');
    expect(close).toHaveBeenCalledTimes(1);
  });

  test('missing snapshot results do not acquire a session lease from a null handle', async () => {
    const createSession = jest.fn();
    await executeReportGeneration(job({ capabilities: {
      notesDir: root, sensorHistorySource: 'server', dbPath: path.join(root, 'authority.sqlite')
    } }), { ...compiler(), openSensorAuthorityStoreSnapshotReadOnlyV10: async () => null,
      createSensorHistoryReadSession: createSession });
    expect(createSession).not.toHaveBeenCalled();
  });

  test('failed terminal IPC delivery exits with a classified error rather than an unhandled rejection', async () => {
    const target = new EventEmitter();
    target.send = (message, callback) => callback(new Error('closed transport'));
    target.exit = jest.fn();
    runChildWorker(target, compiler());
    await target.listeners('message')[0]({ type: 'job', jobId: 'job-a', seq: 1, command: 'generate', payload: job() });
    expect(target.exit).toHaveBeenCalledWith(1);
  });
});
