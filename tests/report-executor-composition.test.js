'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { createReportExecutionGroup } = require('../lib/server-wiring/report-execution-group');
const { encodeReportArtifact } = require('../lib/report-artifact-codec');
const { validReport } = require('./report-latest-fixture');
const { createExecutorTempDir, cleanupExecutorTempDir } = require('./helpers/report-executor-fixture');

describe('report-executor-composition', () => {
  let tempDir;

  beforeEach(() => {
    tempDir = createExecutorTempDir('rep-comp-');
  });

  afterEach(() => {
    cleanupExecutorTempDir(tempDir);
  });

  test('buildReport delegates to supervisor.buildReport', async () => {
    const mockSupervisor = {
      buildReport: jest.fn(async () => ({ status: 200, body: 'ok' })),
      stop: jest.fn()
    };

    const group = createReportExecutionGroup({
      fs,
      path,
      notesDir: tempDir,
      spoolRoot: tempDir
    });
    expect(group.coordinateLatestGeneration).toEqual(expect.any(Function));
    expect(group.decodeLatestReport).toEqual(expect.any(Function));
    group.supervisor.buildReport = mockSupervisor.buildReport;

    const res = await group.buildReport({ tPaths: { terrarium: { id: 'enc-1' } }, query: {} });
    expect(mockSupervisor.buildReport).toHaveBeenCalled();
    expect(res.body).toBe('ok');
  });

  test('direct generation captures the default factory clock before dispatching the worker', async () => {
    const group = createReportExecutionGroup({ notesDir: tempDir, spoolRoot: tempDir });
    group.supervisor.generateLatestReport = jest.fn(async input => input);
    const before = Date.now();
    const result = await group.generateLatestReport({ scope: { id: 'arbitrary-scope' }, query: {} });
    expect(result.asOfMs).toBeGreaterThanOrEqual(before);
    expect(result.asOfMs).toBeLessThanOrEqual(Date.now());
    await group.stop();
  });

  test.each([true, false])('worker capabilities preserve restored provenance only when supplied: %s', async restored => {
    const child = new EventEmitter();
    child.exitCode = null;
    child.signalCode = null;
    child.send = jest.fn(() => queueMicrotask(() => { child.exitCode = 1; child.emit('exit', 1, null); }));
    const group = createReportExecutionGroup({
      notesDir: tempDir, spoolRoot: tempDir, fork: () => child,
      ...(restored ? { restoredHistoryDbPath: '/restored/dla.sqlite', backupCutoff: '2026-10-01T12:00:00.000Z' } : {})
    });
    try {
      await expect(group.generateLatestReport({ scope: { id: 'enc-1', kind: 'enclosure' } }))
        .rejects.toMatchObject({ code: 'REPORT_PROCESS_CRASHED' });
      const capabilities = child.send.mock.calls[0][0].payload.capabilities;
      if (restored) expect(capabilities).toMatchObject({
        restoredHistoryDbPath: '/restored/dla.sqlite', backupCutoff: '2026-10-01T12:00:00.000Z'
      });
      else {
        expect(capabilities).not.toHaveProperty('restoredHistoryDbPath');
        expect(capabilities).not.toHaveProperty('backupCutoff');
      }
    } finally { await group.stop(); }
  });

  test('omitted timezone and host media settings retain literal defaults under the full-gate environment', async () => {
    const original = process.env.TIMELAPSE_HOST_DIR;
    const originalTimezone = process.env.TZ;
    delete process.env.TIMELAPSE_HOST_DIR;
    delete process.env.TZ;
    const child = new EventEmitter();
    child.exitCode = null;
    child.signalCode = null;
    child.send = jest.fn(() => queueMicrotask(() => { child.exitCode = 1; child.emit('exit', 1, null); }));
    const fork = jest.fn(() => child);
    let group;
    try {
      group = createReportExecutionGroup({ notesDir: tempDir, spoolRoot: tempDir, fork });
      await expect(group.generateLatestReport({ scope: { id: 'media-default', kind: 'enclosure' }, reportId: 'media-a' }))
        .rejects.toMatchObject({ code: 'REPORT_PROCESS_CRASHED' });
      expect(fork.mock.calls[0][2].env.TIMELAPSE_HOST_DIR).toBe('');
      expect(child.send.mock.calls[0][0].payload.capabilities.timelapseHostDir).toBe('');
      expect(fork.mock.calls[0][2].env.TZ).toBe('Etc/UTC');
      expect(child.send.mock.calls[0][0].payload.capabilities.installationTimezone).toBe('Etc/UTC');
    } finally {
      await group?.stop();
      if (original === undefined) delete process.env.TIMELAPSE_HOST_DIR;
      else process.env.TIMELAPSE_HOST_DIR = original;
      if (originalTimezone === undefined) delete process.env.TZ;
      else process.env.TZ = originalTimezone;
    }
  });

  test('legacy context compilation delegates without changing its command or supplied query', async () => {
    const group = createReportExecutionGroup({ notesDir: tempDir, spoolRoot: tempDir });
    group.supervisor.buildReport = jest.fn(async () => ({ wireHandle: 'context' }));
    const tPaths = { terrarium: { id: 'arbitrary-scope' } };
    const query = { timeframe: '30' };
    await expect(group.contextDump({ tPaths, query })).resolves.toEqual({ wireHandle: 'context' });
    expect(group.supervisor.buildReport).toHaveBeenCalledWith({ tPaths, query, onProgress: undefined, context: true });
    await group.stop();
  });

  test.each(['REPORT_SAVE_UNCERTAIN', 'REPORT_SAVE_FAILED', undefined])('publication failure %s closes wire ownership and retains the terminal classification', async code => {
    const group = createReportExecutionGroup({ notesDir: tempDir, spoolRoot: tempDir, env: { TZ: 'America/Sao_Paulo' }, installationTimezone: 'America/New_York' });
    const close = jest.fn(async () => { throw new Error('close diagnostic'); });
    group.supervisor.generateLatestReport = jest.fn(async ({ onProgress }) => {
      onProgress({ pct: 1 });
      return { manifest: {}, wireHandle: { close } };
    });
    const failure = Object.assign(new Error('publication refused'), code ? { code } : {});
    const receipt = jest.fn();
    const progress = new Map([['progress-a', { started_at: 20 }]]);
    await expect(group.coordinateLatestGeneration({
      scope: { id: 'arbitrary-scope', kind: 'enclosure' }, reportId: 'attempt-a', query: {},
      startedAt: 30, progressKey: 'progress-a', restoreEpoch: 0,
      activeReportProgress: progress, terminalReportReceipts: new Map(), latestMetadataCache: new Map(),
      reportLatestStore: { publishPrepared: async () => { throw failure; } },
      assertReportRestoreFence: () => 0, latestReportScope: () => ({ id: 'arbitrary-scope', kind: 'enclosure' }),
      recordTerminalReceipt: receipt, FAILURE_CODES: new Set(['REPORT_SAVE_UNCERTAIN', 'REPORT_SAVE_FAILED'])
    })).rejects.toBe(failure);
    expect(progress.get('progress-a').started_at).toBe(20);
    expect(close).toHaveBeenCalledTimes(1);
    expect(receipt).toHaveBeenCalledWith(expect.any(Map), 'arbitrary-scope', 'attempt-a',
      code === 'REPORT_SAVE_FAILED' ? 'failed' : 'uncertain', code === 'REPORT_SAVE_FAILED' ? code : undefined);
    await group.stop();
  });

  test('a legacy request without identity never fabricates tracked progress or a terminal receipt', async () => {
    const group = createReportExecutionGroup({ notesDir: tempDir, spoolRoot: tempDir, env: { TIMELAPSE_HOST_DIR: '/media' } });
    group.supervisor.generateLatestReport = jest.fn(async ({ onProgress }) => {
      onProgress({ pct: 1 });
      return { manifest: { savedAt: '2026-11-02T12:00:00.000Z' } };
    });
    const progress = new Map(), receipt = jest.fn();
    const saved = { status: 'saved' };
    const result = await group.coordinateLatestGeneration({
      scope: { id: 'arbitrary-scope', kind: 'enclosure' }, reportId: null, query: {},
      startedAt: 30, progressKey: '', restoreEpoch: 0,
      activeReportProgress: progress, terminalReportReceipts: new Map(), latestMetadataCache: new Map(),
      reportLatestStore: { publishPrepared: async (scope, manifest, directory, { beforeCommit }) => { beforeCommit(); return saved; } },
      assertReportRestoreFence: () => 0, latestReportScope: () => ({ id: 'arbitrary-scope', kind: 'enclosure' }),
      recordTerminalReceipt: receipt
    });
    expect(result.body).toBe(saved);
    expect(progress.size).toBe(0);
    expect(receipt).not.toHaveBeenCalled();
    await group.stop();
  });

  test('default process-private staging can be created without borrowing the notes directory', async () => {
    const group = createReportExecutionGroup({ notesDir: tempDir });
    expect(group.supervisor._activeJobs.size).toBe(0);
    expect(fs.readdirSync(tempDir)).toEqual([]);
    await group.stop();
  });

  test('an untracked legacy save error remains an error without a fabricated terminal identity', async () => {
    const group = createReportExecutionGroup({ notesDir: tempDir, spoolRoot: tempDir });
    group.supervisor.generateLatestReport = jest.fn(async () => ({ manifest: {} }));
    const receipt = jest.fn();
    await expect(group.coordinateLatestGeneration({
      scope: { id: 'arbitrary-scope', kind: 'enclosure' }, reportId: null,
      activeReportProgress: new Map(), reportLatestStore: { publishPrepared: async () => { throw new Error('save refused'); } },
      recordTerminalReceipt: receipt
    })).rejects.toThrow('save refused');
    expect(receipt).not.toHaveBeenCalled();
    await group.stop();
  });

  test('coordinateLatestGeneration handles scope change before commit', async () => {
    const mockSupervisor = {
      generateLatestReport: jest.fn(async () => ({
        manifest: { scopeId: 'enc-1', reportId: 'rep-1', wire: { name: 'wire.json', sha256: '0'.repeat(64) } },
        spoolDir: tempDir
      }))
    };

    const group = createReportExecutionGroup({
      fs,
      path,
      notesDir: tempDir,
      spoolRoot: tempDir
    });
    group.supervisor.generateLatestReport = mockSupervisor.generateLatestReport;

    const mockStore = {
      publishPrepared: jest.fn(async (scope, manifest, spoolDir, opts) => {
        opts.beforeCommit();
      })
    };

    await expect(
      group.coordinateLatestGeneration({
        scope: { id: 'enc-1', kind: 'enclosure' },
        reportId: 'rep-1',
        query: {},
        tPaths: { terrarium: { id: 'enc-changed' } },
        terrariumId: 'enc-1',
        startedAt: Date.now(),
        generationId: Symbol('gen'),
        progressKey: 'k',
        restoreEpoch: 1,
        activeReportProgress: new Map(),
        terminalReportReceipts: new Map(),
        latestMetadataCache: new Map(),
        reportLatestStore: mockStore,
        assertReportRestoreFence: () => 1,
        latestReportScope: () => ({ id: 'enc-changed', kind: 'enclosure' }),
        recordTerminalReceipt: () => {},
        FAILURE_CODES: new Set()
      })
    ).rejects.toMatchObject({ code: 'REPORT_SCOPE_UNAVAILABLE' });
  });

  test('coordinateLatestGeneration succeeds and forwards progress events', async () => {
    const mockSupervisor = {
      generateLatestReport: jest.fn(async ({ onProgress }) => {
        onProgress({ pct: 50 });
        return {
          manifest: { scopeId: 'enc-1', reportId: 'rep-success', savedAt: '2026-11-01T00:00:00Z', artifact: { sha256: 'a' } },
          spoolDir: tempDir,
          wireHandle: { stream: true }
        };
      })
    };

    const group = createReportExecutionGroup({
      fs,
      path,
      notesDir: tempDir,
      spoolRoot: tempDir
    });
    group.supervisor.generateLatestReport = mockSupervisor.generateLatestReport;

    const activeReportProgress = new Map();
    const terminalReportReceipts = new Map();
    const latestMetadataCache = new Map();
    const mockStore = {
      publishPrepared: jest.fn(async (scope, manifest, spoolDir, opts) => {
        opts.beforeCommit();
        return { status: 'saved' };
      })
    };

    const result = await group.coordinateLatestGeneration({
      scope: { id: 'enc-1', kind: 'enclosure' },
      reportId: 'rep-success',
      query: {},
      tPaths: { terrarium: { id: 'enc-1' } },
      terrariumId: 'enc-1',
      startedAt: Date.now(),
      generationId: Symbol('gen'),
      progressKey: 'k',
      restoreEpoch: 1,
      activeReportProgress,
      terminalReportReceipts,
      latestMetadataCache,
      reportLatestStore: mockStore,
      assertReportRestoreFence: () => 1,
      latestReportScope: () => ({ id: 'enc-1', kind: 'enclosure' }),
      recordTerminalReceipt: (map, sId, rId, status) => {
        if (!map.has(sId)) map.set(sId, new Map());
        map.get(sId).set(rId, { status });
      },
      FAILURE_CODES: new Set(['REPORT_SAVE_FAILED'])
    });

    expect(result.status).toBe(200);
    expect(activeReportProgress.get('k').pct).toBe(50);
    expect(terminalReportReceipts.get('enc-1')?.get('rep-success')).toMatchObject({ status: 'saved' });
    expect(latestMetadataCache.get('enc-1')).toMatchObject({ status: 'saved', reportId: 'rep-success' });
  });

  test('coordinateLatestGeneration falls back to group.publishPrepared when store lacks publishPrepared', async () => {
    const artContent = encodeReportArtifact({
      contract_version: 'keeper-report-latest-v1',
      scope: { id: 'enc-1', kind: 'enclosure' },
      status: 'saved',
      saved_at: '2026-11-01T00:00:00Z',
      report: validReport('enc-1', 'enclosure')
    });
    const artSha = crypto.createHash('sha256').update(artContent).digest('hex');
    fs.writeFileSync(path.join(tempDir, 'artifact.bin'), artContent, { mode: 0o600 });

    const mockSupervisor = {
      generateLatestReport: jest.fn(async () => ({
        manifest: {
          scopeId: 'enc-1',
          reportId: 'rep-fallback',
          savedAt: '2026-11-01T00:00:00Z',
          artifact: { name: 'artifact.bin', size: artContent.length, sha256: artSha }
        },
        spoolDir: tempDir,
        wireHandle: { stream: true }
      }))
    };

    const group = createReportExecutionGroup({
      fs,
      path,
      notesDir: tempDir,
      spoolRoot: tempDir
    });
    group.supervisor.generateLatestReport = mockSupervisor.generateLatestReport;

    // Store without publishPrepared
    const mockStore = {
      withGeneration: (id, fn) => fn()
    };

    const result = await group.coordinateLatestGeneration({
      scope: { id: 'enc-1', kind: 'enclosure' },
      reportId: 'rep-fallback',
      query: {},
      tPaths: { terrarium: { id: 'enc-1' } },
      terrariumId: 'enc-1',
      startedAt: Date.now(),
      generationId: Symbol('gen'),
      progressKey: 'k',
      restoreEpoch: 1,
      activeReportProgress: new Map(),
      terminalReportReceipts: new Map(),
      latestMetadataCache: new Map(),
      reportLatestStore: mockStore,
      assertReportRestoreFence: () => 1,
      latestReportScope: () => ({ id: 'enc-1', kind: 'enclosure' }),
      recordTerminalReceipt: () => {},
      FAILURE_CODES: new Set()
    });

    expect(result.status).toBe(200);
    expect(fs.existsSync(path.join(tempDir, 'enc-1', '.keeper-reports', 'latest.json'))).toBe(true);
  });
});
