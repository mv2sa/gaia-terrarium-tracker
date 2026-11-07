'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { EventEmitter } = require('events');
const crypto = require('crypto');
const { createReportSupervisor } = require('../lib/report-executor/supervisor');
const { serializeIpcMessage } = require('../lib/report-executor/ipc');
const { executeReportGeneration } = require('../lib/report-executor/compute');
const { createDiagnosticsLogger } = require('../lib/diagnostics-logger');
const { createDiagnosticsLogRing } = require('../lib/diagnostics-log-ring');
const { createService, makePaths } = require('./helpers/report-service-fixture');

const secret = 'private-error-message-stack-care-sentinel';
const scope = { id: 'enclosure-a', kind: 'enclosure' };
let root;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'report-failure-evidence-')); fs.chmodSync(root, 0o700); });
afterEach(() => { fs.rmSync(root, { recursive: true }); });

test('the compiler catches the originating config failure before returning opaque 500', async () => {
  const paths = makePaths(root); const notify = jest.fn(); const logger = { error: jest.fn() };
  const { service } = createService(root, { onReportFailure: notify, logger,
    loadConfig: () => { throw new TypeError(secret); } });
  const response = await service.buildReport(paths, { sensors: 'false' });
  expect(response).toMatchObject({ status: 500, body: { code: 'REPORT_GENERATION_FAILED' } });
  expect(notify).toHaveBeenCalledTimes(1);
  expect(notify.mock.calls[0][0]).toMatchObject({ operation: 'config_read', name: 'TypeError', category: 'programming' });
  expect(logger.error).not.toHaveBeenCalled();
  expect(JSON.stringify([response, notify.mock.calls])).not.toContain(secret);
});

test('a pre-try resident-reader failure is captured and rethrown unchanged', async () => {
  const paths = makePaths(root); const notify = jest.fn(); const error = Object.assign(new Error(secret), { code: 'EACCES' });
  const { service } = createService(root, { onReportFailure: notify,
    residentContextReader: { enabled: true, current: () => { throw error; } } });
  await expect(service.buildReport(paths, { sensors: 'false' })).rejects.toBe(error);
  expect(notify.mock.calls[0][0]).toMatchObject({ operation: 'resident_context', code: 'EACCES', category: 'permission' });
});

test('compute preserves the real compiler cause across its generic response wrapper', async () => {
  const paths = makePaths(root, { id: scope.id, name: 'Synthetic Enclosure', has_sensors: true });
  const notify = jest.fn(); const overwritten = jest.fn();
  await expect(executeReportGeneration({ scope, command: 'generate', query: { sensors: 'false' }, spoolDir: root,
    capabilities: { notesDir: root } }, {
    tPaths: paths, onFailureDiagnostic: notify, compilerDeps: { onReportFailure: overwritten },
    createDiagnosticService: deps => createService(root, { ...deps, loadConfig: () => { throw new TypeError(secret); } }).service
  })).rejects.toMatchObject({ code: 'REPORT_GENERATION_FAILED' });
  expect(notify).toHaveBeenCalledTimes(1);
  expect(notify.mock.calls[0][0]).toMatchObject({ operation: 'config_read', name: 'TypeError' });
  expect(overwritten).not.toHaveBeenCalled();
  expect(JSON.stringify(notify.mock.calls)).not.toContain(secret);
});

test('native-source acquisition faults remain distinct before compiler construction', async () => {
  const notify = jest.fn(); const compiler = jest.fn();
  const error = Object.assign(new Error(secret), { code: 'EACCES' });
  await expect(executeReportGeneration({ scope, command: 'generate', query: {}, spoolDir: root,
    capabilities: { notesDir: root, sensorHistorySource: 'server', dbPath: '/synthetic-authority.db' } }, {
    onFailureDiagnostic: notify, createDiagnosticService: compiler, Database: function SyntheticDatabase() {},
    openSensorAuthorityStoreSnapshotReadOnlyV10: async () => { throw error; }
  })).rejects.toBe(error);
  expect(compiler).not.toHaveBeenCalled();
  expect(notify.mock.calls[0][0]).toMatchObject({ operation: 'snapshot_preparation', code: 'EACCES', category: 'permission' });
});

function fakeWorker() {
  const child = new EventEmitter(); child.exitCode = null; child.signalCode = null; child.pid = 123;
  let resolveSent;
  const sent = new Promise(resolve => { resolveSent = resolve; });
  child.send = job => resolveSent(job);
  child.kill = jest.fn();
  return { child, sent, exit(code = 1, signal = null) {
    child.exitCode = code; child.signalCode = signal; child.emit('exit', code, signal); child.emit('close', code, signal);
  } };
}

test('parent logging waits for actual exit, keeps first cause, and reaches the real ring', async () => {
  const worker = fakeWorker(); const ring = createDiagnosticsLogRing(); const underlying = { error: jest.fn() };
  const logger = createDiagnosticsLogger({ underlying, ring, scope: 'reports' });
  let clock = 10;
  const supervisor = createReportSupervisor({ spoolRoot: root, fork: () => worker.child, logger, monotonicNow: () => clock });
  const result = supervisor.generateLatestReport({ scope, reportId: 'attempt-a' }).catch(error => error);
  const job = await worker.sent;
  const diagnostic = { operation: 'sections_build', name: 'TypeError', code: 'unknown', category: 'programming',
    cause: null, scope_id: 'foreign', message: secret, stack: secret };
  worker.child.emit('message', serializeIpcMessage({ type: 'error', seq: 2, jobId: job.jobId,
    error: { code: 'REPORT_GENERATION_FAILED', message: secret, diagnostic } }));
  expect(underlying.error).not.toHaveBeenCalled();
  expect(supervisor._scopeGenerationLocks.has(scope.id)).toBe(true);
  worker.child.emit('message', { type: 'error', seq: 3, jobId: job.jobId,
    error: { code: 'REPORT_GENERATION_FAILED', diagnostic: { operation: 'compiler_call' } } });
  clock = 34; worker.exit();
  expect(await result).toMatchObject({ code: 'REPORT_GENERATION_FAILED' });
  expect(underlying.error).toHaveBeenCalledTimes(1);
  const line = underlying.error.mock.calls[0][0];
  const record = JSON.parse(line.slice('[reports] generation-failure '.length));
  expect(record).toMatchObject({ scope_id: scope.id, report_id: 'attempt-a', job_id: '[REDACTED]',
    job_fingerprint: crypto.createHash('sha256').update(job.jobId).digest('hex').slice(0, 24),
    worker_pid: 123, exit_code: 1, exit_signal: null, elapsed_ms: 24,
    diagnostic: { operation: 'sections_build', name: 'TypeError', category: 'programming' } });
  expect(line).not.toContain(secret); expect(line).not.toContain('foreign');
  expect(ring.snapshotRedactedText()).toContain('sections_build');
  expect(ring.snapshotRedactedText()).toContain('programming');
  expect(ring.snapshotRedactedText()).toContain(scope.id);
  expect(ring.snapshotRedactedText()).toContain('attempt-a');
  expect(ring.snapshotRedactedText()).toContain(record.job_fingerprint);
  expect(supervisor._scopeGenerationLocks.size).toBe(0);
  expect(supervisor._activeJobs.size).toBe(0);
  await supervisor.stop();
});

test.each(['foreign-job', 'stale-sequence'])('untrusted %s cannot supply originating evidence', async scenario => {
  const worker = fakeWorker(); const logger = { error: jest.fn() };
  const supervisor = createReportSupervisor({ spoolRoot: root, fork: () => worker.child, logger });
  const result = supervisor.generateLatestReport({ scope }).catch(error => error);
  const job = await worker.sent;
  worker.child.emit('message', { type: 'progress', seq: 2, jobId: job.jobId, entry: {} });
  worker.child.emit('message', { type: 'error', seq: scenario === 'stale-sequence' ? 1 : 3,
    jobId: scenario === 'foreign-job' ? 'other-job' : job.jobId,
    error: { message: secret, diagnostic: { operation: 'sections_build', name: 'TypeError', category: 'programming' } } });
  worker.exit();
  expect(await result).toMatchObject({ code: 'IPC_PROTOCOL_ERROR' });
  const line = logger.error.mock.calls[0][0];
  expect(line).toContain('worker_execution'); expect(line).not.toContain('sections_build'); expect(line).not.toContain(secret);
  await supervisor.stop();
});

test('a rejecting logger cannot change a no-child capacity refusal or strand admission', async () => {
  const fork = jest.fn(); const logger = { error: jest.fn(() => Promise.reject(new Error(secret))) };
  const supervisor = createReportSupervisor({ spoolRoot: root, availableMemory: () => 0, fork, logger, monotonicNow: () => NaN });
  await expect(supervisor.generateLatestReport({ scope })).rejects.toMatchObject({ code: 'REPORT_GENERATION_BUSY' });
  expect(fork).not.toHaveBeenCalled(); expect(logger.error).toHaveBeenCalledTimes(1);
  const record = JSON.parse(logger.error.mock.calls[0][0].slice('[reports] generation-failure '.length));
  expect(record).toMatchObject({ worker_pid: null, exit_code: null, exit_signal: null, elapsed_ms: null });
  expect(supervisor._scopeGenerationLocks.size).toBe(0);
  await supervisor.stop();
});

test('oversized received error cannot supply cause evidence or release admission before exit', async () => {
  const worker = fakeWorker(); const logger = { error: jest.fn() };
  const supervisor = createReportSupervisor({ spoolRoot: root, fork: () => worker.child, logger });
  const result = supervisor.generateLatestReport({ scope, reportId: 'bounded-attempt' }).catch(error => error);
  const job = await worker.sent;
  worker.child.emit('message', { type: 'error', seq: 2, jobId: job.jobId, error: {
    code: 'REPORT_GENERATION_FAILED', message: secret.repeat(4000),
    diagnostic: { operation: 'sections_build', name: 'TypeError', code: 'unknown', category: 'programming', cause: null }
  } });
  expect(worker.child.kill).toHaveBeenCalledWith('SIGTERM');
  expect(supervisor._scopeGenerationLocks.has(scope.id)).toBe(true);
  expect(logger.error).not.toHaveBeenCalled();
  worker.exit();
  expect(await result).toMatchObject({ code: 'IPC_PROTOCOL_ERROR' });
  expect(logger.error).toHaveBeenCalledTimes(1);
  expect(logger.error.mock.calls[0][0]).toContain('worker_execution');
  expect(logger.error.mock.calls[0][0]).not.toContain('sections_build');
  expect(logger.error.mock.calls[0][0]).not.toContain(secret);
  expect(supervisor._scopeGenerationLocks.size).toBe(0);
  await supervisor.stop();
});
