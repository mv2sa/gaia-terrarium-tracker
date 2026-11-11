'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { createService, makePaths, AS_OF } = require('./helpers/report-service-fixture');
const { createReportLatestStore } = require('../lib/report-latest-store');
const { executeProjectLatestReport } = require('../lib/report-executor/compute');
const { runChildWorker } = require('../lib/report-executor/child-entry');
const { createReportSupervisor } = require('../lib/report-executor/supervisor');
const { serializeIpcMessage, MAX_IPC_PAYLOAD_BYTES } = require('../lib/report-executor/ipc');
const { serializeCompactProjection } = require('../lib/report-latest-projection');

function makeControlledProjectionSupervisor({ spoolRoot, bytes, maxDecodeWorkers = 2, failClose = () => false, holdFirstReads = 0 } = {}) {
  const snapshotId = 'd'.repeat(64);
  const projectionBytes = bytes || serializeCompactProjection({
    manifest: { snapshot_id: snapshotId, evidence_count: 0 }, snapshotId, projectionText: 'bounded', evidenceMap: new Map()
  });
  const heldHandles = new Set();
  const rawHandles = new Map();
  const closeControl = { fail: failClose };
  let forkCount = 0;
  let heldReads = 0;
  let releaseReadGate;
  const readGate = new Promise(resolve => { releaseReadGate = resolve; });
  let resolveHeldReads;
  const heldReadsReady = new Promise(resolve => { resolveHeldReads = resolve; });

  const injectedFs = new Proxy(fs, {
    get(target, key) {
      if (key === 'promises') return { ...target.promises, open: async (...args) => {
        const raw = await target.promises.open(...args);
        const kind = String(args[0]).endsWith('projection.json') ? 'file' : 'directory';
        let didHoldRead = false;
        let held;
        held = new Proxy(raw, { get(fileHandle, property) {
          if (property === 'read') return async (...readArgs) => {
            if (kind === 'file' && !didHoldRead && heldReads < holdFirstReads) {
              didHoldRead = true;
              heldReads++;
              if (heldReads === holdFirstReads) resolveHeldReads();
              await readGate;
            }
            return fileHandle.read(...readArgs);
          };
          if (property === 'close') return async () => {
            if (closeControl.fail(kind, held)) throw new Error(`injected ${kind} close rejection before close`);
            await fileHandle.close();
            heldHandles.delete(held);
          };
          const value = Reflect.get(fileHandle, property, fileHandle);
          return typeof value === 'function' ? value.bind(fileHandle) : value;
        } });
        heldHandles.add(held);
        rawHandles.set(held, raw);
        return held;
      } };
      return Reflect.get(target, key, target);
    }
  });
  const children = [];
  const fork = () => {
    forkCount++;
    const child = new EventEmitter();
    child.exitCode = null;
    child.signalCode = null;
    child.send = message => {
      const jobDir = message.payload.spoolDir;
      fs.writeFileSync(path.join(jobDir, 'projection.json'), projectionBytes, { mode: 0o600, flag: 'wx' });
      child.emit('message', { type: 'complete', seq: 1, jobId: message.jobId, manifest: {
        scopeId: message.payload.scope.id, reportId: null, status: 'saved', resultStatus: 200, savedAt: AS_OF,
        projection: { name: 'projection.json', size: projectionBytes.length,
          sha256: crypto.createHash('sha256').update(projectionBytes).digest('hex') }
      } });
      child.exitCode = 0;
      child.emit('exit', 0, null);
    };
    child.kill = signal => { child.exitCode = 0; child.signalCode = signal; child.emit('exit', 0, signal); };
    children.push(child);
    return child;
  };
  const supervisor = createReportSupervisor({ fs: injectedFs, path, spoolRoot, capabilities: {}, fork,
    maxDecodeWorkers, availableMemory: () => Number.MAX_SAFE_INTEGER });
  return {
    supervisor,
    children,
    heldHandles,
    rawHandles,
    closeControl,
    get forkCount() { return forkCount; },
    get heldReads() { return heldReads; },
    heldReadsReady,
    releaseReads: () => releaseReadGate()
  };
}

function expectOwnedProjectionDescriptorsMatchSpools(fixture, jobs) {
  const expected = [];
  for (const job of jobs) {
    expected.push(fs.statSync(job.jobDir));
    expected.push(fs.statSync(path.join(job.jobDir, 'projection.json')));
  }
  const actual = [...fixture.heldHandles].map(handle => fs.fstatSync(handle.fd));
  expect(actual).toHaveLength(expected.length);
  expect(actual.map(stat => `${stat.dev}:${stat.ino}`).sort())
    .toEqual(expected.map(stat => `${stat.dev}:${stat.ino}`).sort());
}

describe('report executor compact latest projection command', () => {
  let root;
  let spoolRoot;
  let report;
  let latestStore;
  const scope = { id: 'custom-enclosure', kind: 'enclosure' };
  const model = { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' };

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'report-executor-projection-'));
    spoolRoot = path.join(root, 'spool');
    fs.mkdirSync(spoolRoot, { mode: 0o700 });
    const paths = makePaths(root, { id: scope.id, name: 'Custom Habitat', has_sensors: false });
    const generated = await createService(root, { dateFactory: () => new Date(AS_OF) }).service.buildReport(paths, { timeframe: '2' });
    expect(generated.status).toBeUndefined();
    report = generated.body;
    latestStore = createReportLatestStore({ fs, path, notesDir: root, dateFactory: () => new Date(AS_OF) });
    latestStore.publish(scope, report, { reportId: 'rep-projection' });
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test('computes and spools a compact verified projection, and returns absence without a file', async () => {
    const jobDir = path.join(spoolRoot, 'job-saved');
    fs.mkdirSync(jobDir, { mode: 0o700 });
    const manifest = await executeProjectLatestReport({ scope, spoolDir: jobDir, capabilities: { notesDir: root },
      includeNotes: false, model });
    expect(manifest).toMatchObject({ scopeId: scope.id, reportId: 'rep-projection', status: 'saved', savedAt: AS_OF,
      projection: { name: 'projection.json', size: expect.any(Number), sha256: expect.stringMatching(/^[0-9a-f]{64}$/) } });
    const dto = JSON.parse(fs.readFileSync(path.join(jobDir, 'projection.json'), 'utf8'));
    expect(dto.manifest.snapshot_id).toBe(dto.snapshotId);
    expect(dto.evidenceEntries.length).toBe(dto.manifest.evidence_count);
    expect(dto.manifest.notes_included).toBe(false);
    expect((fs.statSync(path.join(jobDir, 'projection.json')).mode & 0o077)).toBe(0);

    latestStore.publish(scope, report);
    const noIdDir = path.join(spoolRoot, 'job-no-id');
    fs.mkdirSync(noIdDir, { mode: 0o700 });
    const withoutReportId = await executeProjectLatestReport({ scope, spoolDir: noIdDir, capabilities: { notesDir: root },
      includeNotes: false, model });
    expect(withoutReportId.reportId).toBeNull();

    const absentDir = path.join(spoolRoot, 'job-absent');
    fs.mkdirSync(absentDir, { mode: 0o700 });
    const absent = await executeProjectLatestReport({ scope: { id: 'unknown-enclosure', kind: 'enclosure' },
      spoolDir: absentDir, capabilities: { notesDir: root }, includeNotes: true, model });
    expect(absent).toEqual({ scopeId: 'unknown-enclosure', reportId: null, status: 'absent', resultStatus: 200, savedAt: null });
    expect(fs.readdirSync(absentDir)).toEqual([]);
  });

  test('rejects invalid include-notes and model capability input before reading the saved slot', async () => {
    for (const invalid of [
      { includeNotes: undefined, model },
      { includeNotes: false, model: null },
      { includeNotes: false, model: { id: 1, name: 'Model' } },
      { includeNotes: false, model: { id: 'gemini-model' } }
    ]) {
      await expect(executeProjectLatestReport({ scope, spoolDir: spoolRoot, capabilities: { notesDir: root }, ...invalid }))
        .rejects.toMatchObject({ code: 'REPORT_GENERATION_FAILED' });
    }
  });

  test('child entry dispatch transports only a bounded spool descriptor over IPC', async () => {
    const jobDir = path.join(spoolRoot, 'job-child');
    fs.mkdirSync(jobDir, { mode: 0o700 });
    const target = new EventEmitter();
    const messages = [];
    let resolveExit;
    const exited = new Promise(resolve => { resolveExit = resolve; });
    target.send = (message, callback) => { messages.push(message); callback?.(); };
    target.exit = code => resolveExit(code);
    runChildWorker(target, { fs, path });
    target.emit('message', serializeIpcMessage({ type: 'job', seq: 1, jobId: 'job-child', command: 'project-latest',
      payload: { scope, spoolDir: jobDir, capabilities: { notesDir: root }, includeNotes: true, model } }));
    await expect(exited).resolves.toBe(0);
    const complete = messages.find(item => item.type === 'complete');
    expect(complete.manifest).toMatchObject({ scopeId: scope.id, status: 'saved', projection: { name: 'projection.json' } });
    expect(Buffer.byteLength(JSON.stringify(complete))).toBeLessThan(MAX_IPC_PAYLOAD_BYTES);
    expect(complete.manifest.report).toBeUndefined();
    expect(fs.existsSync(path.join(jobDir, 'projection.json'))).toBe(true);
  });

  test('supervisor projection admission fails closed for invalid scope, resource pressure, and shutdown', async () => {
    const supervisorSpool = path.join(spoolRoot, 'supervisor');
    const fork = jest.fn();
    const supervisor = createReportSupervisor({ fs, path, spoolRoot: supervisorSpool, capabilities: {},
      availableMemory: () => 0, fork });
    await expect(supervisor.projectLatestReport({ scope: null, includeNotes: false, model }))
      .rejects.toMatchObject({ code: 'REPORT_SCOPE_REQUIRED' });
    await expect(supervisor.projectLatestReport({ scope, model }))
      .rejects.toMatchObject({ code: 'REPORT_GENERATION_BUSY' });
    expect(fork).not.toHaveBeenCalled();
    await supervisor.stop();
    await expect(supervisor.projectLatestReport({ scope, includeNotes: false, model }))
      .rejects.toMatchObject({ code: 'REPORT_RESTORE_BLOCKED' });
  });

  test('supervisor observes abort after child completion and always retires the spool job', async () => {
    const fork = () => {
      const child = new EventEmitter();
      child.exitCode = null;
      child.signalCode = null;
      child.send = message => {
        child.emit('message', { type: 'complete', seq: 1, jobId: message.jobId,
          manifest: { scopeId: scope.id, reportId: null, status: 'absent' } });
        child.exitCode = 0;
        child.emit('exit', 0, null);
      };
      child.kill = signal => { child.exitCode = 0; child.signalCode = signal; child.emit('exit', 0, signal); };
      return child;
    };
    const supervisor = createReportSupervisor({ fs, path, spoolRoot: path.join(spoolRoot, 'abort-after-child'),
      capabilities: {}, fork, runtimeLifecycle: { run: (_name, operation) => operation(),
        registerProducer() {}, registerCancellation() {}, registerResource() {} } });
    const controller = new AbortController();
    const operation = supervisor.projectLatestReport({ scope, includeNotes: false, model, signal: controller.signal });
    controller.abort();
    await expect(operation).rejects.toMatchObject({ code: 'REPORT_GENERATION_FAILED' });
    expect(supervisor._activeJobs.size).toBe(0);
    await supervisor.stop();
  });

  test('supervisor observes abort after verified descriptor consumption and closes spool resources', async () => {
    const snapshotId = 'c'.repeat(64);
    const bytes = serializeCompactProjection({
      manifest: { snapshot_id: snapshotId, evidence_count: 0 }, snapshotId, projectionText: 'bounded', evidenceMap: new Map()
    });
    const controller = new AbortController();
    const fork = () => {
      const child = new EventEmitter();
      child.exitCode = null;
      child.signalCode = null;
      child.send = message => {
        const spoolDir = message.payload.spoolDir;
        fs.writeFileSync(path.join(spoolDir, 'projection.json'), bytes, { mode: 0o600, flag: 'wx' });
        child.emit('message', { type: 'complete', seq: 1, jobId: message.jobId, manifest: {
          scopeId: scope.id, reportId: null, status: 'saved', resultStatus: 200, savedAt: AS_OF,
          projection: { name: 'projection.json', size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') }
        } });
        child.exitCode = 0;
        child.emit('exit', 0, null);
      };
      child.kill = signal => { child.exitCode = 0; child.signalCode = signal; child.emit('exit', 0, signal); };
      return child;
    };
    const injectedFs = new Proxy(fs, {
      get(target, key) {
        if (key === 'promises') return { ...target.promises, open: async (...args) => {
          const handle = await target.promises.open(...args);
          if (!String(args[0]).endsWith('projection.json')) return handle;
          let reads = 0;
          return new Proxy(handle, { get(fileHandle, property) {
            if (property === 'read') return async (...readArgs) => {
              const result = await fileHandle.read(...readArgs);
              reads++;
              if (reads === 2) controller.abort();
              return result;
            };
            const value = Reflect.get(fileHandle, property, fileHandle);
            return typeof value === 'function' ? value.bind(fileHandle) : value;
          } });
        } };
        return Reflect.get(target, key, target);
      }
    });
    const supervisorSpool = path.join(spoolRoot, 'abort-after-read');
    const supervisor = createReportSupervisor({ fs: injectedFs, path, spoolRoot: supervisorSpool,
      capabilities: {}, fork });
    await expect(supervisor.projectLatestReport({ scope, includeNotes: false, model, signal: controller.signal }))
      .rejects.toMatchObject({ code: 'REPORT_GENERATION_FAILED' });
    expect(supervisor._activeJobs.size).toBe(0);
    expect(fs.readdirSync(supervisorSpool)).toEqual([]);
    await supervisor.stop();
  });

  test('projection queue rejects beyond bounded admission and shutdown settles active and queued owners', async () => {
    const children = [];
    const fork = () => {
      const child = new EventEmitter();
      child.exitCode = null;
      child.signalCode = null;
      child.send = jest.fn();
      child.kill = signal => { child.exitCode = 0; child.signalCode = signal; child.emit('exit', 0, signal); };
      children.push(child);
      return child;
    };
    const supervisor = createReportSupervisor({ fs, path, spoolRoot: path.join(spoolRoot, 'queue'), capabilities: {},
      fork, availableMemory: () => Number.MAX_SAFE_INTEGER, maxDecodeWorkers: 2 });
    const pending = Array.from({ length: 10 }, (_, index) => supervisor.projectLatestReport({
      scope: { id: `queue-scope-${index}`, kind: 'enclosure' }, includeNotes: false, model
    }).catch(error => error));
    expect(children).toHaveLength(2);
    await expect(supervisor.projectLatestReport({ scope: { id: 'overflow', kind: 'enclosure' }, includeNotes: false, model }))
      .rejects.toMatchObject({ code: 'REPORT_GENERATION_BUSY' });
    await supervisor.stop();
    const settled = await Promise.all(pending);
    expect(settled).toHaveLength(10);
    expect(settled.every(value => value instanceof Error)).toBe(true);
    expect(fs.readdirSync(path.join(spoolRoot, 'queue'))).toEqual([]);
  });

  test('parent descriptor consumption retains the decode permit after child exit and bounds queued work', async () => {
    const supervisorSpool = path.join(spoolRoot, 'held-parent-reads');
    const fixture = makeControlledProjectionSupervisor({ spoolRoot: supervisorSpool, maxDecodeWorkers: 2, holdFirstReads: 2 });
    const active = [0, 1].map(index => fixture.supervisor.projectLatestReport({
      scope: { id: `held-reader-${index}`, kind: 'enclosure' }, includeNotes: false, model
    }));
    await fixture.heldReadsReady;
    expect(fixture.forkCount).toBe(2);
    expect(fixture.supervisor._activeJobs.size).toBe(2);
    expect(fixture.heldHandles.size).toBe(4);
    expect(fs.readdirSync(supervisorSpool)).toHaveLength(2);
    const activeJobs = [...fixture.supervisor._activeJobs.values()];
    for (const job of activeJobs) expect(job.parentDescriptorOwner.pendingCount()).toBe(2);
    expectOwnedProjectionDescriptorsMatchSpools(fixture, activeJobs);

    const queued = Array.from({ length: 8 }, (_, index) => fixture.supervisor.projectLatestReport({
      scope: { id: `queued-reader-${index}`, kind: 'enclosure' }, includeNotes: false, model
    }));
    expect(fixture.forkCount).toBe(2);
    await expect(fixture.supervisor.projectLatestReport({ scope: { id: 'beyond-queue', kind: 'enclosure' },
      includeNotes: false, model })).rejects.toMatchObject({ code: 'REPORT_GENERATION_BUSY' });
    expect(fixture.heldHandles.size).toBe(4);
    expect(fs.readdirSync(supervisorSpool)).toHaveLength(2);

    fixture.releaseReads();
    const [activeResults, queuedResults] = await Promise.all([Promise.all(active), Promise.all(queued)]);
    expect(activeResults.concat(queuedResults).every(result => result.status === 'saved')).toBe(true);
    expect(fixture.forkCount).toBe(10);
    expect(fixture.supervisor._activeJobs.size).toBe(0);
    expect(fixture.heldHandles.size).toBe(0);
    expect(fs.readdirSync(supervisorSpool)).toEqual([]);
    await fixture.supervisor.stop();
  });

  test('close failures after successful and failed reads retain job, spool and permit until shutdown confirms closure', async () => {
    const successfulReadSpool = path.join(spoolRoot, 'close-failure-success');
    let allowSuccessfulReadClose = false;
    const successfulRead = makeControlledProjectionSupervisor({ spoolRoot: successfulReadSpool, maxDecodeWorkers: 1,
      failClose: () => !allowSuccessfulReadClose });
    const failedResult = await successfulRead.supervisor.projectLatestReport({ scope, includeNotes: false, model })
      .then(value => value, error => error);
    expect(failedResult).toBeInstanceOf(Error);
    expect(failedResult.message).toMatch(/injected file close rejection before close/);
    expect(successfulRead.supervisor._activeJobs.size).toBe(1);
    const heldJob = [...successfulRead.supervisor._activeJobs.values()][0];
    expect(heldJob.parentReadCleanupPending).toBe(true);
    expect(heldJob.parentDescriptorOwner.pendingCount()).toBe(2);
    expectOwnedProjectionDescriptorsMatchSpools(successfulRead, [heldJob]);
    expect(fs.readdirSync(successfulReadSpool)).toHaveLength(1);
    const queued = successfulRead.supervisor.projectLatestReport({ scope: { id: 'close-waits', kind: 'enclosure' },
      includeNotes: false, model }).catch(error => error);
    expect(successfulRead.forkCount).toBe(1);
    allowSuccessfulReadClose = true;
    await successfulRead.supervisor.stop();
    await expect(queued).resolves.toMatchObject({ code: 'REPORT_RESTORE_BLOCKED' });
    expect(successfulRead.supervisor._activeJobs.size).toBe(0);
    expect(successfulRead.heldHandles.size).toBe(0);
    expect(fs.readdirSync(successfulReadSpool)).toEqual([]);

    const failedReadSpool = path.join(spoolRoot, 'close-failure-read-error');
    let allowFailedReadClose = false;
    const failedRead = makeControlledProjectionSupervisor({ spoolRoot: failedReadSpool, bytes: Buffer.from('{'),
      failClose: () => !allowFailedReadClose });
    await expect(failedRead.supervisor.projectLatestReport({ scope, includeNotes: false, model }))
      .rejects.toMatchObject({ code: 'REPORT_LATEST_UNAVAILABLE' });
    expect(failedRead.supervisor._activeJobs.size).toBe(1);
    const failedReadJob = [...failedRead.supervisor._activeJobs.values()][0];
    expect(failedReadJob.parentReadCleanupPending).toBe(true);
    expect(failedReadJob.parentDescriptorOwner.pendingCount()).toBe(2);
    expectOwnedProjectionDescriptorsMatchSpools(failedRead, [failedReadJob]);
    expect(fs.readdirSync(failedReadSpool)).toHaveLength(1);
    allowFailedReadClose = true;
    await failedRead.supervisor.stop();
    expect(failedRead.supervisor._activeJobs.size).toBe(0);
    expect(failedRead.heldHandles.size).toBe(0);
    expect(fs.readdirSync(failedReadSpool)).toEqual([]);
  });

  test('persistent descriptor close failure remains explicitly owned through bounded shutdown', async () => {
    const supervisorSpool = path.join(spoolRoot, 'persistent-close-failure');
    const fixture = makeControlledProjectionSupervisor({ spoolRoot: supervisorSpool, failClose: () => true });
    await expect(fixture.supervisor.projectLatestReport({ scope, includeNotes: false, model }))
      .rejects.toThrow(/injected file close rejection before close/);
    const job = [...fixture.supervisor._activeJobs.values()][0];
    expect(job.parentDescriptorOwner.pendingCount()).toBe(2);
    await expect(fixture.supervisor.stop()).rejects.toMatchObject({ code: 'REPORT_STREAM_FAILED' });
    expect(fixture.supervisor._activeJobs.size).toBe(1);
    expect(job.parentDescriptorOwner.pendingCount()).toBe(2);
    expectOwnedProjectionDescriptorsMatchSpools(fixture, [job]);
    expect(fs.readdirSync(supervisorSpool)).toHaveLength(1);
    await expect(fixture.supervisor.stop()).rejects.toMatchObject({ code: 'REPORT_STREAM_FAILED' });

    // Simulate an operator/OS-level recovery using the still-owned FileHandle objects, never raw fd numbers.
    for (const held of job.parentDescriptorOwner.pendingHandles()) {
      await fixture.rawHandles.get(held).close();
      fixture.heldHandles.delete(held);
      job.parentDescriptorOwner.confirmClosed(held);
    }
    await fixture.supervisor.stop();
    expect(job.parentDescriptorOwner.pendingCount()).toBe(0);
    expect(fixture.supervisor._activeJobs.size).toBe(0);
    expect(fixture.heldHandles.size).toBe(0);
    expect(fs.readdirSync(supervisorSpool)).toEqual([]);
  });
});
