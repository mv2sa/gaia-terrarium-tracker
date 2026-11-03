'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { createDiagnosticService } = require('../lib/services/diagnostic');
const { createReportLatestStore } = require('../lib/report-latest-store');

describe('services-diagnostic-executor', () => {
  let tempDir;
  let notesDir;
  let registryFile;
  let reportLatestStore;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'srv-diag-exec-'));
    notesDir = path.join(tempDir, 'notes');
    fs.mkdirSync(notesDir, { recursive: true, mode: 0o700 });

    const encDir = path.join(notesDir, 'enc-1');
    fs.mkdirSync(encDir, { recursive: true, mode: 0o700 });

    registryFile = path.join(tempDir, 'terrariums.json');
    fs.writeFileSync(registryFile, JSON.stringify({
      terrariums: [{ id: 'enc-1', name: 'Habitat 1' }]
    }));

    reportLatestStore = createReportLatestStore({ fs, path, notesDir });
  });

  afterEach(() => {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch (_) {}
  });

  const validScopeResolver = (id) => (id === 'enc-1' ? { id: 'enc-1', kind: 'enclosure' } : null);
  const tPaths = { terrarium: { id: 'enc-1' } };

  test('an executor without a publication coordinator cannot claim a durable save', async () => {
    const generateLatestReport = jest.fn(async () => ({ manifest: { status: 'saved' } }));
    const publish = jest.spyOn(reportLatestStore, 'publish');
    const service = createDiagnosticService({ fs, path, notesDir, reportLatestStore,
      resolveRegisteredReportScope: validScopeResolver, reportExecutor: { generateLatestReport } });
    await expect(service.generateLatestReport(tPaths, { reportId: 'missing-coordinator' }, 'enc-1'))
      .rejects.toMatchObject({ code: 'REPORT_GENERATION_FAILED' });
    expect(generateLatestReport).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(await service.reportProgressV2(tPaths, 'enc-1', 'missing-coordinator'))
      .toMatchObject({ status: 'failed', code: 'REPORT_GENERATION_FAILED' });
  });

  test.each([undefined, null, {}])('invalid decoded metadata %p cannot trigger a synchronous artifact fallback', async decoded => {
    const read = jest.spyOn(reportLatestStore, 'read');
    const service = createDiagnosticService({ fs, path, notesDir, reportLatestStore,
      resolveRegisteredReportScope: validScopeResolver,
      reportExecutor: { decodeLatestReport: async () => decoded } });
    await expect(service.getLatestReport(tPaths, 'enc-1')).rejects.toMatchObject({ code: 'REPORT_LATEST_UNAVAILABLE' });
    expect(read).not.toHaveBeenCalled();
  });

  test('an injected executor without a decoder never reads the full saved slot on the HTTP thread', async () => {
    const read = jest.spyOn(reportLatestStore, 'read');
    const service = createDiagnosticService({ fs, path, notesDir, reportLatestStore,
      resolveRegisteredReportScope: validScopeResolver, reportExecutor: {} });
    await expect(service.getLatestReport(tPaths, 'enc-1')).rejects.toMatchObject({ code: 'REPORT_LATEST_UNAVAILABLE' });
    expect(read).not.toHaveBeenCalled();
  });

  test('an absent decoded snapshot caches absence without opening the slot on the HTTP thread', async () => {
    const latestMetadataCache = new Map(), read = jest.spyOn(reportLatestStore, 'read');
    const absent = { status: 'absent', report: null };
    const service = createDiagnosticService({ fs, path, notesDir, reportLatestStore, latestMetadataCache,
      resolveRegisteredReportScope: validScopeResolver,
      reportExecutor: { decodeLatestReport: async () => absent } });
    expect(await service.getLatestReport(tPaths, 'enc-1')).toBe(absent);
    expect(latestMetadataCache.get('enc-1')).toEqual({ reportId: null, status: 'absent', epoch: 0 });
    expect(read).not.toHaveBeenCalled();
  });

  test.each([-1, 0, undefined])('duplicate admission metadata is checked against restore epoch %p', async epoch => {
    const latestMetadataCache = new Map([['enc-1', { status: 'saved', reportId: 'metadata-a', epoch }]]);
    const inspectLatestMetadata = jest.fn(async () => null);
    const coordinateLatestGeneration = jest.fn(async () => {
      throw Object.assign(new Error('capacity unavailable'), { code: 'REPORT_GENERATION_BUSY' });
    });
    const service = createDiagnosticService({ fs, path, notesDir, reportLatestStore, latestMetadataCache,
      resolveRegisteredReportScope: validScopeResolver,
      reportExecutor: { inspectLatestMetadata, coordinateLatestGeneration } });
    await expect(service.generateLatestReport(tPaths, { reportId: 'metadata-a' }, 'enc-1'))
      .rejects.toMatchObject({ code: epoch === -1 ? 'REPORT_GENERATION_BUSY' : 'REPORT_GENERATION_IN_PROGRESS' });
    expect(inspectLatestMetadata).toHaveBeenCalledTimes(epoch === -1 ? 1 : 0);
    expect(coordinateLatestGeneration).toHaveBeenCalledTimes(epoch === -1 ? 1 : 0);
  });

  test.each([null, 'failed lookup'])('a cold metadata inspection %p never confirms a saved report', async result => {
    const latestMetadataCache = new Map([['enc-1', { status: 'saved', reportId: 'saved-a', epoch: -1 }]]);
    const inspectLatestMetadata = jest.fn(async () => {
      if (result === 'failed lookup') throw new Error('lookup unavailable');
      return result;
    });
    const service = createDiagnosticService({ fs, path, notesDir, reportLatestStore, latestMetadataCache,
      resolveRegisteredReportScope: validScopeResolver, reportExecutor: { inspectLatestMetadata } });
    expect(await service.reportProgressV2(tPaths, 'enc-1', 'saved-a')).toMatchObject({ status: 'unknown' });
    expect(inspectLatestMetadata).toHaveBeenCalledTimes(1);
  });

  test('legacy decoded metadata defaults to saved only on a returned prepared snapshot', async () => {
    const latestMetadataCache = new Map();
    const wireHandle = {};
    const service = createDiagnosticService({ fs, path, notesDir, reportLatestStore, latestMetadataCache,
      resolveRegisteredReportScope: validScopeResolver,
      reportExecutor: { decodeLatestReport: async () => ({ manifest: { reportId: 'decoded-a' }, wireHandle }) } });
    expect((await service.getLatestReport(tPaths, 'enc-1')).wireHandle).toBe(wireHandle);
    expect(latestMetadataCache.get('enc-1')).toMatchObject({ status: 'saved', reportId: 'decoded-a', epoch: 0 });
  });

  test.each(['REPORT_GENERATION_IN_PROGRESS', 'REPORT_RESTORE_BLOCKED'])(
    'inline duplicate preflight preserves a classified admission fence %s', async code => {
      const read = jest.fn(() => { throw Object.assign(new Error('preflight blocked'), { code }); });
      const service = createDiagnosticService({ fs, path, notesDir,
        reportLatestStore: { read, withGeneration: async (scope, operation) => operation() },
        resolveRegisteredReportScope: validScopeResolver });
      await expect(service.generateLatestReport(tPaths, { reportId: 'preflight-a' }, 'enc-1'))
        .rejects.toMatchObject({ code });
      expect(read).toHaveBeenCalledTimes(1);
    });

  test.each(['context', 'structured'])('legacy %s execution keeps exact progress observable until the off-process result settles', async kind => {
    let finish;
    const pending = new Promise(resolve => { finish = resolve; });
    const activeReportProgress = new Map();
    const run = jest.fn(({ onProgress }) => {
      onProgress({ stage: 'acquisition', pct: 24, cursor_date: '2026-10-25', step: 1, total_steps: 3 });
      return pending;
    });
    const service = createDiagnosticService({ fs, path, notesDir, activeReportProgress,
      reportExecutor: { contextDump: run, buildReport: run }, dateFactory: () => new Date('2026-11-02T12:00:00Z') });
    const work = kind === 'context'
      ? service.contextDump(tPaths, { reportId: 'legacy-a' })
      : service.buildReport(tPaths, { report_id: 'legacy-a' });
    expect(service.reportProgressExact('enc-1', 'legacy-a')).toMatchObject({ status: 'generating', pct: 24 });
    expect(activeReportProgress.has('enc-1')).toBe(kind === 'context');
    finish({ status: 200, body: { exact: 'original response shape' } });
    await expect(work).resolves.toMatchObject({ body: { exact: 'original response shape' } });
    expect(activeReportProgress.size).toBe(0);
  });

  test('legacy progress cleanup cannot remove a newer request generation', async () => {
    const activeReportProgress = new Map();
    let reject;
    const pending = new Promise((resolve, fail) => { reject = fail; });
    const service = createDiagnosticService({ fs, path, notesDir, activeReportProgress,
      reportExecutor: { contextDump: ({ onProgress }) => {
        onProgress({ pct: 24 });
        return pending;
      } } });
    const work = service.contextDump(tPaths, { reportId: 'legacy-a' });
    const newer = { generationId: Symbol('newer'), pct: 58 };
    activeReportProgress.set('enc-1:legacy-a', newer);
    activeReportProgress.set('enc-1', newer);
    reject(new Error('worker failed'));
    await expect(work).rejects.toThrow('worker failed');
    expect(activeReportProgress.get('enc-1:legacy-a')).toBe(newer);
    expect(activeReportProgress.get('enc-1')).toBe(newer);
  });

  test('untracked legacy requests do not create request identities or fallback progress', async () => {
    const activeReportProgress = new Map();
    const run = jest.fn(async ({ onProgress }) => {
      expect(onProgress).toBeUndefined();
      return { body: { markdown: '# Report' } };
    });
    const service = createDiagnosticService({ fs, path, notesDir, activeReportProgress,
      reportExecutor: { contextDump: run, buildReport: run } });
    await expect(service.contextDump(tPaths)).resolves.toMatchObject({ body: { markdown: '# Report' } });
    await expect(service.buildReport(tPaths)).resolves.toMatchObject({ body: { markdown: '# Report' } });
    expect(activeReportProgress.size).toBe(0);
  });

  test.each(['epoch', 'scope'])('latest retrieval rechecks the %s fence and closes its wire lease on invalidation', async fence => {
    let epoch = 0, registered = true;
    const close = jest.fn(async () => {});
    const service = createDiagnosticService({ fs, path, notesDir, reportLatestStore,
      reportRestoreFence: { epoch: () => epoch, isBlocked: () => false },
      resolveRegisteredReportScope: id => registered ? validScopeResolver(id) : null,
      reportExecutor: { decodeLatestReport: async () => {
        epoch = fence === 'epoch' ? 1 : 0;
        registered = fence !== 'scope';
        return { wireHandle: { close }, manifest: { reportId: 'saved-a' } };
      } } });
    await expect(service.getLatestReport(tPaths, 'enc-1')).rejects.toMatchObject({
      code: fence === 'epoch' ? 'REPORT_RESTORE_BLOCKED' : 'REPORT_SCOPE_UNAVAILABLE'
    });
    expect(close).toHaveBeenCalledTimes(1);
  });

  test('records 3-step 0% admission receipt with null cursor_date before async child execution', async () => {
    const activeReportProgress = new Map();
    let admissionSnapshot = null;

    const mockExecutor = {
      coordinateLatestGeneration: jest.fn(async () => {
        // Capture activeReportProgress state at start of executor execution
        const key = 'enc-1:rep-adm-1';
        admissionSnapshot = { ...activeReportProgress.get(key) };

        // Simulate child progress
        activeReportProgress.set(key, {
          ...admissionSnapshot,
          step: 1,
          total_steps: 3,
          stage: 'acquisition',
          pct: 35,
          cursor_date: '2026-10-02',
          completed_units: 50,
          total_units: 200,
          unit: 'history_rows'
        });

        return {
          status: 200,
          body: { stream: true }
        };
      })
    };

    const service = createDiagnosticService({
      fs,
      path,
      notesDir,
      reportLatestStore,
      resolveRegisteredReportScope: validScopeResolver,
      reportExecutor: mockExecutor,
      activeReportProgress
    });

    const res = await service.generateLatestReport(tPaths, { reportId: 'rep-adm-1' }, 'enc-1');
    expect(res.status).toBe(200);

    // Verify admission receipt recorded prior to child progress
    expect(admissionSnapshot).toMatchObject({
      step: 1,
      total_steps: 3,
      stage: 'acquisition',
      pct: 0,
      cursor_date: null,
      completed_units: 0,
      total_units: null,
      unit: 'history_rows'
    });

    // Post-settlement active progress should be cleaned up
    expect(activeReportProgress.has('enc-1:rep-adm-1')).toBe(false);
  });

  test('enforces duplicate preflight: rejects when reportId has already completed', async () => {
    const latestMetadataCache = new Map();
    latestMetadataCache.set('enc-1', {
      reportId: 'rep-dup-1',
      status: 'saved',
      savedAt: '2026-11-01T00:00:00.000Z'
    });

    const mockExecutor = {
      coordinateLatestGeneration: jest.fn()
    };

    const service = createDiagnosticService({
      fs,
      path,
      notesDir,
      reportLatestStore,
      resolveRegisteredReportScope: validScopeResolver,
      reportExecutor: mockExecutor,
      latestMetadataCache
    });

    await expect(
      service.generateLatestReport(tPaths, { reportId: 'rep-dup-1' }, 'enc-1')
    ).rejects.toMatchObject({ code: 'REPORT_GENERATION_IN_PROGRESS' });

    expect(mockExecutor.coordinateLatestGeneration).not.toHaveBeenCalled();
  });

  test('reportProgressV2 uses metadataCache and off-process inspection for uncached states', async () => {
    const latestMetadataCache = new Map();
    const mockExecutor = {
      inspectLatestMetadata: jest.fn(async ({ scope }) => ({
        scopeId: scope.id,
        reportId: 'rep-off-proc',
        status: 'saved'
      }))
    };

    const service = createDiagnosticService({
      fs,
      path,
      notesDir,
      reportLatestStore,
      resolveRegisteredReportScope: validScopeResolver,
      reportExecutor: mockExecutor,
      latestMetadataCache
    });

    // 1. Cached hit
    latestMetadataCache.set('enc-1', { reportId: 'rep-cached', status: 'saved' });
    const cachedProg = await service.reportProgressV2(tPaths, 'enc-1', 'rep-cached');
    expect(cachedProg.status).toBe('saved');
    expect(mockExecutor.inspectLatestMetadata).not.toHaveBeenCalled();

    // 2. Uncached hit hydrated via executor
    const uncachedProg = await service.reportProgressV2(tPaths, 'enc-1', 'rep-off-proc');
    expect(uncachedProg.status).toBe('saved');
    expect(mockExecutor.inspectLatestMetadata).toHaveBeenCalledWith({ scope: { id: 'enc-1', kind: 'enclosure' } });

    // 3. Uncached unknown
    const unknownProg = await service.reportProgressV2(tPaths, 'enc-1', 'rep-unknown');
    expect(unknownProg.status).toBe('unknown');
  });

  test('records failure terminal receipt and cleans progress on child generation failure', async () => {
    const terminalReportReceipts = new Map();
    const activeReportProgress = new Map();

    const mockExecutor = {
      coordinateLatestGeneration: jest.fn(async () => {
        throw Object.assign(new Error('Validation failed'), { code: 'REPORT_VALIDATION_FAILED' });
      })
    };

    const service = createDiagnosticService({
      fs,
      path,
      notesDir,
      reportLatestStore,
      resolveRegisteredReportScope: validScopeResolver,
      reportExecutor: mockExecutor,
      terminalReportReceipts,
      activeReportProgress
    });

    await expect(
      service.generateLatestReport(tPaths, { reportId: 'rep-fail-1' }, 'enc-1')
    ).rejects.toMatchObject({ code: 'REPORT_VALIDATION_FAILED' });

    expect(activeReportProgress.has('enc-1:rep-fail-1')).toBe(false);
    const term = terminalReportReceipts.get('enc-1')?.get('rep-fail-1');
    expect(term).toMatchObject({
      status: 'failed',
      code: 'REPORT_VALIDATION_FAILED'
    });
  });

  test('getLatestReport delegates to executor decodeLatestReport and caches metadata', async () => {
    const latestMetadataCache = new Map();
    const mockWire = { pipeResponse: jest.fn() };
    const mockExecutor = {
      decodeLatestReport: jest.fn(async () => ({
        manifest: { reportId: 'rep-decoded', status: 'saved', savedAt: '2026-11-01T00:00:00Z' },
        spoolDir: tempDir,
        wireHandle: mockWire
      }))
    };

    const service = createDiagnosticService({
      fs,
      path,
      notesDir,
      reportLatestStore,
      resolveRegisteredReportScope: validScopeResolver,
      reportExecutor: mockExecutor,
      latestMetadataCache
    });

    const result = await service.getLatestReport(tPaths, 'enc-1');
    expect(result.status).toBe(200);
    expect(result.wireHandle).toBe(mockWire);
    expect(latestMetadataCache.get('enc-1')).toMatchObject({
      reportId: 'rep-decoded',
      status: 'saved'
    });
  });

  test('beforeCommit synchronous callback aborts and closes wireHandle on restore fence change', async () => {
    let restoreEpoch = 1;
    let closed = false;

    const mockWire = {
      close: jest.fn(async () => {
        closed = true;
      })
    };

    const mockSupervisor = {
      generateLatestReport: jest.fn(async () => ({
        manifest: { scopeId: 'enc-1', reportId: 'rep-commit-1', status: 'saved', artifact: { sha256: 'a' } },
        spoolDir: tempDir,
        wireHandle: mockWire
      }))
    };

    const { createReportExecutionGroup } = require('../lib/server-wiring/report-execution-group');
    const group = createReportExecutionGroup({
      fs,
      path,
      notesDir,
      spoolRoot: tempDir
    });
    // Replace supervisor in group with mockSupervisor
    group.supervisor.generateLatestReport = mockSupervisor.generateLatestReport;

    const mockStore = {
      withGeneration: (id, fn) => fn(),
      publishPrepared: jest.fn(async (scope, manifest, spoolDir, opts) => {
        // Epoch changes right before commit
        restoreEpoch = 2;
        opts.beforeCommit();
      })
    };

    const service = createDiagnosticService({
      fs,
      path,
      notesDir,
      reportLatestStore: mockStore,
      resolveRegisteredReportScope: validScopeResolver,
      reportExecutor: group,
      reportRestoreFence: {
        isBlocked: () => false,
        epoch: () => restoreEpoch
      }
    });

    await expect(
      service.generateLatestReport(tPaths, { reportId: 'rep-commit-1' }, 'enc-1')
    ).rejects.toMatchObject({ code: 'REPORT_RESTORE_BLOCKED' });

    expect(mockWire.close).toHaveBeenCalled();
  });

  test('buildReport delegates to executor.buildReport when executor is present', async () => {
    const mockWire = { stream: true };
    const mockExecutor = {
      buildReport: jest.fn(async () => ({
        status: 200,
        wireHandle: mockWire
      }))
    };

    const service = createDiagnosticService({
      fs,
      path,
      notesDir,
      reportLatestStore,
      resolveRegisteredReportScope: validScopeResolver,
      reportExecutor: mockExecutor
    });

    const res = await service.buildReport(tPaths, { format: 'v2' });
    expect(mockExecutor.buildReport).toHaveBeenCalledWith({ tPaths, query: { format: 'v2' } });
    expect(res.wireHandle).toBe(mockWire);
  });
});
