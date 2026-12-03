'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { createReportSupervisor, buildSanitizedEnv } = require('../lib/report-executor/supervisor');

describe('supervised report ownership and resource failures', () => {
  let root, children;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'report-supervisor-boundary-')); fs.chmodSync(root, 0o700); children = []; });
  afterEach(() => fs.rmSync(root, { recursive: true }));

  function fork() {
    const child = new EventEmitter();
    child.exitCode = null;
    child.signalCode = null;
    child.send = message => { child.job = message; };
    child.finish = (code = 0, signal = null) => {
      child.exitCode = code;
      child.signalCode = signal;
      child.emit('exit', code, signal);
      child.emit('close', code, signal);
    };
    child.kill = jest.fn(signal => { child.finish(null, signal); });
    child.complete = (extra = {}) => {
      const { payload, jobId } = child.job;
      const bytes = Buffer.from('{"complete":true}');
      fs.writeFileSync(path.join(payload.spoolDir, 'wire.json'), bytes, { mode: 0o600 });
      child.emit('message', {
        type: 'complete', seq: 2, jobId,
        manifest: { scopeId: payload.scope.id, reportId: payload.reportId || 'previous-a', status: 'saved',
          wire: { name: 'wire.json', size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') }, ...extra }
      });
      child.finish();
    };
    children.push(child);
    return child;
  }
  function supervisor(options = {}) { return createReportSupervisor({ spoolRoot: root, fork, ...options }); }
  const request = () => ({ scope: { id: 'scope-a', kind: 'enclosure' }, reportId: 'attempt-a', query: {} });

  test('default collaborator roots are private and budget admission refuses before spawning', async () => {
    expect(buildSanitizedEnv()).not.toHaveProperty('NODE_OPTIONS');
    const instance = createReportSupervisor({ availableMemory: () => 0 });
    await expect(instance.generateLatestReport(request())).rejects.toMatchObject({ code: 'REPORT_GENERATION_BUSY' });
    expect(instance._activeJobs.size).toBe(0);
    await instance.stop();
  });

  test.each([0, NaN, 1.5])('rejects invalid trusted heap budget %s', heapMb => {
    expect(() => supervisor({ heapMb })).toThrow(RangeError);
  });

  test('rejects an unsafe spool root instead of adopting it', () => {
    fs.chmodSync(root, 0o775);
    expect(() => supervisor()).toThrow(expect.objectContaining({ code: 'REPORT_SAVE_FAILED' }));
    fs.chmodSync(root, 0o700);
  });

  test('observes native error and actual close without freeing a live child early', async () => {
    const instance = supervisor();
    const operation = instance.generateLatestReport(request());
    children[0].emit('error', new Error('native spawn error'));
    await expect(operation).rejects.toMatchObject({ code: 'REPORT_GENERATION_FAILED' });
    expect(instance._activeJobs.size).toBe(0);
    expect(instance._scopeGenerationLocks.size).toBe(0);
    await instance.stop();
  });

  test('a valid terminal manifest still owns its spool until the returned wire lease closes', async () => {
    const instance = supervisor();
    const operation = instance.generateLatestReport({ ...request(), onProgress: () => { throw new Error('observer'); } });
    const child = children[0];
    child.emit('message', { type: 'progress', seq: 1, jobId: child.job.jobId, entry: { stage: 'acquisition', pct: 1 } });
    child.complete();
    const result = await operation;
    expect(instance._activeJobs.size).toBe(1);
    expect(fs.existsSync(result.spoolDir)).toBe(true);
    await result.releaseLease();
    expect(instance._activeJobs.size).toBe(0);
    expect(fs.existsSync(result.spoolDir)).toBe(false);
    await instance.stop();
  });

  test('stop closes already-exited worker wire leases without pretending they are live children', async () => {
    const instance = supervisor();
    const operation = instance.generateLatestReport(request());
    children[0].complete();
    const result = await operation;
    await instance.stop();
    expect(instance._activeJobs.size).toBe(0);
    expect(fs.existsSync(result.spoolDir)).toBe(false);
  });

  test('late native error after a clean exit is contained and cannot execute kill against an exited child', async () => {
    const instance = supervisor();
    const operation = instance.generateLatestReport(request());
    children[0].complete();
    const result = await operation;
    children[0].emit('error', new Error('late channel event'));
    expect(children[0].kill).not.toHaveBeenCalled();
    await result.wireHandle.close();
    await instance.stop();
  });

  test('missing child error fields still produce a classified terminal failure', async () => {
    const instance = supervisor();
    const operation = instance.generateLatestReport(request());
    children[0].emit('message', { type: 'error', seq: 1, jobId: children[0].job.jobId });
    children[0].finish(1);
    await expect(operation).rejects.toMatchObject({ code: 'REPORT_GENERATION_FAILED' });
    await instance.stop();
  });

  test('memory receipts are not mistaken for public progress or completion', async () => {
    const instance = supervisor();
    const onProgress = jest.fn();
    const operation = instance.generateLatestReport({ ...request(), onProgress });
    children[0].emit('message', { type: 'memory', seq: 1, jobId: children[0].job.jobId, memory: { stage: 'started', heapUsed: 1 } });
    children[0].complete();
    const result = await operation;
    expect(onProgress).not.toHaveBeenCalled();
    await result.wireHandle.close();
    await instance.stop();
  });

  test('a failed wire open releases its owned spool after actual child exit', async () => {
    const instance = supervisor();
    const operation = instance.generateLatestReport(request());
    children[0].complete({ wire: { name: 'wire.json', size: 5, sha256: 'a'.repeat(64) } });
    await expect(operation).rejects.toMatchObject({ code: 'REPORT_SAVE_FAILED' });
    expect(instance._activeJobs.size).toBe(0);
    await instance.stop();
  });

  test('one failed shared decode consumer cannot delete another consumer lease', async () => {
    let opens = 0;
    const injectedFs = { ...fs, promises: { ...fs.promises, async open(file, ...args) {
      if (String(file).endsWith('/wire.json') && ++opens === 1) throw Object.assign(new Error('read refused'), { code: 'EACCES' });
      return fs.promises.open(file, ...args);
    } } };
    const instance = supervisor({ fs: injectedFs });
    const readers = Promise.allSettled([instance.decodeLatestReport(request()), instance.decodeLatestReport(request())]);
    expect(children).toHaveLength(1);
    children[0].complete();
    const outcomes = await readers;
    expect(outcomes.map(reader => reader.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(outcomes.find(reader => reader.status === 'rejected').reason).toMatchObject({ code: 'REPORT_SAVE_FAILED' });
    const result = outcomes.find(reader => reader.status === 'fulfilled').value;
    expect(fs.existsSync(result.spoolDir)).toBe(true);
    await result.releaseLease();
    expect(fs.existsSync(result.spoolDir)).toBe(false);
    await instance.stop();
  });

  test('a failed shared secondary decode releases its reference and cannot pin the spool forever', async () => {
    const instance = supervisor();
    const first = instance.decodeLatestReport(request()).catch(error => error);
    const second = instance.decodeLatestReport(request()).catch(error => error);
    children[0].complete({ wire: { name: 'wire.json', size: 5, sha256: 'a'.repeat(64) } });
    expect((await first).code).toBe('REPORT_SAVE_FAILED');
    expect((await second).code).toBe('REPORT_SAVE_FAILED');
    expect(instance._activeJobs.size).toBe(0);
    await instance.stop();
  });

  test('simultaneous absent decodes share one child and allocate no wire leases', async () => {
    const instance = supervisor();
    const first = instance.decodeLatestReport(request());
    const second = instance.decodeLatestReport(request());
    children[0].complete({ status: 'absent', reportId: null });
    expect((await first).status).toBe('absent');
    expect((await second).status).toBe('absent');
    expect(children).toHaveLength(1);
    await instance.stop();
  });

  test('metadata inspection cannot bypass the bounded pending decode queue', async () => {
    const instance = supervisor({ maxDecodeWorkers: 0 });
    const pending = Array.from({ length: 8 }, (_, index) => instance.inspectLatestMetadata({ scope: { id: `scope-${index}` } }).catch(error => error));
    await expect(instance.inspectLatestMetadata(request())).rejects.toMatchObject({ code: 'REPORT_GENERATION_BUSY' });
    await instance.stop();
    expect((await Promise.all(pending)).every(error => error.code === 'REPORT_RESTORE_BLOCKED')).toBe(true);
  });

  test('reference and context legacy requests preserve their trusted scope and command', async () => {
    const instance = supervisor();
    const operation = instance.buildReport({ tPaths: { terrarium: { id: 'reference-a', role: 'reference' } }, query: { report_id: 'context-a' }, context: true });
    expect(children[0].job.command).toBe('context');
    expect(children[0].job.payload.scope.kind).toBe('reference');
    children[0].complete();
    const result = await operation;
    await result.wireHandle.close();
    await instance.stop();
  });

  test('close before an exit notification still settles one native process owner', async () => {
    const instance = supervisor();
    const operation = instance.generateLatestReport(request());
    children[0].exitCode = 0;
    children[0].emit('close', 0, null);
    await expect(operation).rejects.toMatchObject({ code: 'REPORT_PROCESS_CRASHED' });
    expect(instance._activeJobs.size).toBe(0);
    await instance.stop();
  });

  test('unavailable signal delivery does not pretend a still-live worker exited', async () => {
    const instance = supervisor();
    const operation = instance.generateLatestReport(request()).catch(error => error);
    children[0].kill.mockImplementation(() => { throw new Error('signal delivery failed'); });
    children[0].emit('message', 'malformed');
    expect(instance._activeJobs.size).toBe(1);
    expect(instance._scopeGenerationLocks.size).toBe(1);
    children[0].finish(1);
    expect((await operation).code).toBe('IPC_PROTOCOL_ERROR');
    expect(instance._activeJobs.size).toBe(0);
    await instance.stop();
  });

  test('concurrent decode and generation admission shares the measured aggregate memory reservation', async () => {
    const instance = supervisor({ availableMemory: () => 2304 * 1024 * 1024 });
    const first = instance.generateLatestReport(request());
    await expect(instance.decodeLatestReport({ scope: { id: 'other-scope', kind: 'enclosure' } }))
      .rejects.toMatchObject({ code: 'REPORT_GENERATION_BUSY' });
    expect(children).toHaveLength(1);
    children[0].complete();
    const saved = await first;
    await saved.wireHandle.close();
    const next = instance.inspectLatestMetadata(request());
    expect(children).toHaveLength(2);
    children[1].complete({ reportId: null, status: 'absent' });
    expect((await next).status).toBe('absent');
    await instance.stop();
  });

  test.each(['inspectLatestMetadata', 'decodeLatestReport'])('weekly generation waits for memory held by %s', async command => {
    const instance = supervisor({ availableMemory: () => 3 * 1024 ** 3 });
    const foreground = instance[command](request());
    const weekly = instance.generateLatestReport({ ...request(), command: 'weekly' });
    expect(children).toHaveLength(1);
    children[0].complete();
    const saved = await foreground;
    await saved.releaseLease?.();
    expect(children).toHaveLength(2);
    children[1].complete();
    const prepared = await weekly;
    await prepared.releaseLease();
    await instance.stop();
  });

  test('stopping an active generation waits for the real terminal event and runs its settlement callback', async () => {
    const instance = supervisor();
    const operation = instance.generateLatestReport(request()).catch(error => error);
    const weekly = instance.generateLatestReport({ ...request(), command: 'weekly' }).catch(error => error);
    await instance.stop();
    expect((await operation).code).toBe('REPORT_PROCESS_CRASHED');
    expect((await weekly).code).toBe('REPORT_RESTORE_BLOCKED');
    expect(children).toHaveLength(1);
    expect(children[0].kill).toHaveBeenCalledWith('SIGTERM');
    expect(instance._activeJobs.size).toBe(0);
    expect(instance._scopeGenerationLocks.size).toBe(0);
  });

  test('native decode failure closes its spool and pumps no further work during shutdown', async () => {
    const instance = supervisor();
    const operation = instance.decodeLatestReport(request()).catch(error => error);
    const stopping = instance.stop();
    expect((await operation).code).toBe('REPORT_PROCESS_CRASHED');
    await stopping;
    expect(instance._activeJobs.size).toBe(0);
    expect(fs.readdirSync(root)).toEqual([]);
  });
});
