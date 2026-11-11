'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { createReportSupervisor } = require('../lib/report-executor/supervisor');
const { serializeCompactProjection } = require('../lib/report-latest-projection');

const MODEL = { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' };
const SCOPE = { id: 'coverage-enclosure', kind: 'enclosure' };
const SAVED_AT = '2026-10-12T12:00:00.000Z';

function makeChild({ fsImpl = fs, bytes, onChild } = {}) {
  return () => {
    const child = new EventEmitter();
    child.exitCode = null;
    child.signalCode = null;
    child.killCalls = [];
    child.send = message => {
      onChild?.(child, message);
      if (message.command === 'project-latest') {
        const jobDir = message.payload.spoolDir;
        fsImpl.writeFileSync(path.join(jobDir, 'projection.json'), bytes, { mode: 0o600, flag: 'wx' });
        child.emit('message', { type: 'complete', seq: 1, jobId: message.jobId, manifest: {
          scopeId: message.payload.scope.id,
          reportId: null,
          status: 'saved',
          resultStatus: 200,
          savedAt: SAVED_AT,
          projection: { name: 'projection.json', size: bytes.length,
            sha256: crypto.createHash('sha256').update(bytes).digest('hex') }
        } });
      } else {
        const wire = Buffer.from('{}');
        fsImpl.writeFileSync(path.join(message.payload.spoolDir, 'wire.json'), wire, { mode: 0o600, flag: 'wx' });
        child.emit('message', { type: 'complete', seq: 1, jobId: message.jobId, manifest: {
          scopeId: message.payload.scope.id,
          reportId: message.payload.reportId,
          wire: { name: 'wire.json', size: wire.length, sha256: crypto.createHash('sha256').update(wire).digest('hex') }
        } });
      }
      child.exitCode = 0;
      child.emit('exit', 0, null);
    };
    child.kill = signal => {
      child.killCalls.push(signal);
      child.exitCode = 0;
      child.signalCode = signal;
      child.emit('exit', 0, signal);
    };
    return child;
  };
}

function makeHeldParentReadSupervisor({ spoolRoot, wallBudgetMs = 20 * 60 * 1000 } = {}) {
  const snapshotId = 'e'.repeat(64);
  const bytes = serializeCompactProjection({ manifest: { snapshot_id: snapshotId, evidence_count: 0 },
    snapshotId, projectionText: 'bounded evidence', evidenceMap: new Map() });
  let releaseRead;
  let resolveReadStarted;
  const readGate = new Promise(resolve => { releaseRead = resolve; });
  const readStarted = new Promise(resolve => { resolveReadStarted = resolve; });
  let readBlocked = false;
  const injectedFs = new Proxy(fs, {
    get(target, key) {
      if (key === 'promises') return { ...target.promises, open: async (...args) => {
        const handle = await target.promises.open(...args);
        if (!String(args[0]).endsWith('projection.json')) return handle;
        let held = false;
        return new Proxy(handle, { get(fileHandle, property) {
          if (property === 'read') return async (...readArgs) => {
            if (!held) {
              held = true;
              readBlocked = true;
              resolveReadStarted();
              await readGate;
            }
            return fileHandle.read(...readArgs);
          };
          const value = Reflect.get(fileHandle, property, fileHandle);
          return typeof value === 'function' ? value.bind(fileHandle) : value;
        } });
      } };
      return Reflect.get(target, key, target);
    }
  });
  const children = [];
  const forkOne = makeChild({ fsImpl: fs, bytes });
  const supervisor = createReportSupervisor({ fs: injectedFs, path, spoolRoot, capabilities: {},
    fork: () => { const child = forkOne(); children.push(child); return child; }, availableMemory: () => Number.MAX_SAFE_INTEGER,
    maxDecodeWorkers: 1, wallBudgetMs });
  const originalFork = supervisor;
  return {
    supervisor: originalFork,
    children,
    readStarted,
    get readBlocked() { return readBlocked; },
    releaseRead
  };
}

describe('report projection supervisor enqueue and shutdown edge coverage', () => {
  let root;
  let spoolRoot;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'report-projection-coverage-'));
    spoolRoot = path.join(root, 'spool');
    fs.mkdirSync(spoolRoot, { mode: 0o700 });
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test('covers re-entrant shutdown admission and a pre-aborted request without spawning', async () => {
    let supervisor;
    let shutdown;
    const fork = jest.fn(makeChild({ bytes: Buffer.from('{}') }));
    const capabilities = {
      get env() {
        shutdown = supervisor.stop();
        return {};
      }
    };
    supervisor = createReportSupervisor({ fs, path, spoolRoot: path.join(spoolRoot, 'reentrant-stop'), capabilities,
      fork, availableMemory: () => Number.MAX_SAFE_INTEGER });
    await expect(supervisor.projectLatestReport({ scope: SCOPE, includeNotes: false, model: MODEL }))
      .rejects.toMatchObject({ code: 'REPORT_RESTORE_BLOCKED' });
    await shutdown;
    expect(fork).not.toHaveBeenCalled();
    expect(fs.readdirSync(path.join(spoolRoot, 'reentrant-stop'))).toEqual([]);

    const secondFork = jest.fn(makeChild({ bytes: Buffer.from('{}') }));
    const second = createReportSupervisor({ fs, path, spoolRoot: path.join(spoolRoot, 'pre-aborted'), capabilities: {},
      fork: secondFork, availableMemory: () => Number.MAX_SAFE_INTEGER });
    const controller = new AbortController();
    controller.abort();
    await expect(second.projectLatestReport({ scope: SCOPE, includeNotes: false, model: MODEL, signal: controller.signal }))
      .rejects.toMatchObject({ code: 'REPORT_GENERATION_FAILED' });
    expect(secondFork).not.toHaveBeenCalled();
    expect(fs.readdirSync(path.join(spoolRoot, 'pre-aborted'))).toEqual([]);
    await second.stop();
  });

  test('queued abort, stale deadline, real queued timeout and late active abort settle exactly once', async () => {
    const wallBudgetMs = 20 * 60 * 1000;
    const timerCallbacks = [];
    const realSetTimeout = global.setTimeout.bind(global);
    const timerSpy = jest.spyOn(global, 'setTimeout').mockImplementation((callback, delay, ...args) => {
      if (delay === wallBudgetMs) timerCallbacks.push(callback);
      return realSetTimeout(callback, delay, ...args);
    });
    const held = makeHeldParentReadSupervisor({ spoolRoot: path.join(spoolRoot, 'held'), wallBudgetMs });
    const activeController = new AbortController();
    const activeListenerSpy = jest.spyOn(activeController.signal, 'addEventListener');
    const active = held.supervisor.projectLatestReport({ scope: SCOPE, includeNotes: false, model: MODEL,
      signal: activeController.signal }).then(value => value, error => error);
    try {
      await held.readStarted;
      expect(held.readBlocked).toBe(true);
      expect(timerCallbacks).toHaveLength(2); // admission deadline, then the child's wall clock
      const activeAbortListener = activeListenerSpy.mock.calls.find(([type]) => type === 'abort')?.[1];
      expect(typeof activeAbortListener).toBe('function');
      const activeJob = [...held.supervisor._activeJobs.values()][0];
      expect(activeJob.childExited).toBe(true);

      const queuedAbortController = new AbortController();
      const queuedAbort = held.supervisor.projectLatestReport({ scope: { ...SCOPE, id: 'queued-abort' },
        includeNotes: false, model: MODEL, signal: queuedAbortController.signal }).then(value => value, error => error);
      expect(timerCallbacks).toHaveLength(3);
      const staleQueuedDeadline = timerCallbacks[2];
      queuedAbortController.abort();
      const abortResult = await queuedAbort;
      expect(abortResult).toMatchObject({ code: 'REPORT_GENERATION_FAILED' });
      staleQueuedDeadline(); // The canceled queued callback must observe that ownership was already removed.
      expect(held.supervisor._activeJobs.size).toBe(1);

      const timeoutController = new AbortController();
      const timedOut = held.supervisor.projectLatestReport({ scope: { ...SCOPE, id: 'queued-timeout' },
        includeNotes: false, model: MODEL, signal: timeoutController.signal }).then(value => value, error => error);
      expect(timerCallbacks).toHaveLength(4);
      timerCallbacks[3](); // Invoke the captured deadline deterministically, without sleeping or polling.
      expect(await timedOut).toMatchObject({ code: 'REPORT_TIMEOUT' });
      timeoutController.abort(); // Its listener was removed by timeout settlement.
      expect(held.supervisor._activeJobs.size).toBe(1);

      activeController.abort();
      activeAbortListener(); // Simulates a listener callback already queued when the child exit removed it.
      expect(held.children[0].killCalls).toEqual([]);
      expect(held.supervisor._activeJobs.size).toBe(1);
      held.releaseRead();
      expect(await active).toMatchObject({ code: 'REPORT_GENERATION_FAILED' });
      expect(held.supervisor._activeJobs.size).toBe(0);
      expect(fs.readdirSync(path.join(spoolRoot, 'held'))).toEqual([]);
      await held.supervisor.stop();
    } finally {
      held.releaseRead();
      timerSpy.mockRestore();
      await Promise.allSettled([active]);
      await held.supervisor.stop().catch(() => {});
    }
  });

  test('stop skips a live non-projection wire job without treating it as retained projection ownership', async () => {
    const supervisorSpool = path.join(spoolRoot, 'wire-job');
    const child = makeChild({ fsImpl: fs });
    const sup = createReportSupervisor({ fs, path, spoolRoot: supervisorSpool, capabilities: {}, fork: child,
      availableMemory: () => Number.MAX_SAFE_INTEGER });
    const result = await sup.generateLatestReport({ scope: SCOPE, reportId: 'rep-normal-wire' });
    expect(result.wireHandle).toBeDefined();
    expect(sup._activeJobs.size).toBe(1);
    expect([...sup._activeJobs.values()][0].parentReadCleanupPending).toBeUndefined();
    await sup.stop();
    expect(sup._activeJobs.size).toBe(0);
    expect(fs.readdirSync(supervisorSpool)).toEqual([]);
    await result.wireHandle.close();
  });

  test('stop reports empty-close-error retained-owner and already-released-lease defensive states', async () => {
    const sup = createReportSupervisor({ fs, path, spoolRoot: path.join(spoolRoot, 'owner-seams'), capabilities: {},
      fork: jest.fn(), availableMemory: () => Number.MAX_SAFE_INTEGER });
    const retainedId = 'retained-owner-fault';
    const retainedDir = path.join(spoolRoot, 'owner-seams', retainedId);
    fs.mkdirSync(retainedDir, { mode: 0o700 });
    const owner = { hasOpenDescriptors: () => true, closeAllOnce: jest.fn(async () => []) };
    const retained = { jobDir: retainedDir, child: null, childExited: true, wireHandles: new Set(), activeLeases: 1,
      parentReadCleanupPending: true, parentDescriptorOwner: owner, checkAndCleanupSpool: jest.fn() };
    sup._activeJobs.set(retainedId, retained);
    const ordinaryId = 'ordinary-job-no-projection-owner';
    const ordinary = { child: null, childExited: true, wireHandles: new Set(), activeLeases: 1,
      parentReadCleanupPending: false, checkAndCleanupSpool: jest.fn() };
    sup._activeJobs.set(ordinaryId, ordinary);
    await expect(sup.stop()).rejects.toMatchObject({ code: 'REPORT_STREAM_FAILED' });
    expect(owner.closeAllOnce).toHaveBeenCalledTimes(1);
    expect(retained.activeLeases).toBe(1);
    expect(sup._activeJobs.has(retainedId)).toBe(true);
    expect(ordinary.checkAndCleanupSpool).toHaveBeenCalledTimes(1);
    expect(sup._activeJobs.has(ordinaryId)).toBe(true);
    expect(fs.existsSync(retainedDir)).toBe(true);

    const releasedId = 'confirmed-owner-released-lease';
    const released = { child: null, childExited: true, wireHandles: new Set(), activeLeases: 0,
      parentReadCleanupPending: true, parentDescriptorOwner: { hasOpenDescriptors: () => false, closeAllOnce: jest.fn() },
      cleanupCalls: 0, checkAndCleanupSpool() {
        this.cleanupCalls++;
        if (this.cleanupCalls >= 2) sup._activeJobs.delete(releasedId);
      } };
    sup._activeJobs.set(releasedId, released);
    await expect(sup.stop()).rejects.toMatchObject({ code: 'REPORT_STREAM_FAILED' });
    expect(released.cleanupCalls).toBe(2);
    expect(released.activeLeases).toBe(0);
    expect(released.parentDescriptorOwner.closeAllOnce).not.toHaveBeenCalled();

    sup._activeJobs.delete(retainedId);
    fs.rmSync(retainedDir, { recursive: true, force: true });
  });
});
