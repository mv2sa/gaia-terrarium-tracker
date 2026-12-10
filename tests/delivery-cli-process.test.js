'use strict';

const { EventEmitter } = require('events');
const childProcess = require('child_process');
const { setup, operation, preflight, sourceFactory } = require('../scripts/delivery/cli-process');
const { installWorker } = require('../scripts/delivery/cli-worker');
const { safeTestReport, diagnosticReproduction, PREFLIGHT_RESULT_BYTES, SELECTED_NODE_INVENTORY_MODE } = require('../scripts/local-ci/diagnostic-report');
const { PREFLIGHT_TEST_FILES } = require('../scripts/local-ci/delivery-preflight-profile');
const { POLICY } = require('../scripts/local-ci/delivery-supervision');
const { ALL_STAGE_COMMANDS } = require('../scripts/local-ci/command-manifest');

async function fixture(options = {}, dependencies = {}, action = 'validate') {
  const child = new EventEmitter(); child.send = jest.fn(); child.pid = 12345;
  const supervision = { control: { socket: '/private/socket', token: 'a'.repeat(64) },
    terminate: jest.fn(async () => ({ cleanup: 'confirmed' })), close: jest.fn(async () => {}) };
  const fork = jest.fn(() => child);
  const pending = operation(action, { cwd: '/checkout', ...options }, undefined,
    { fork, createSupervision: async () => supervision, ...dependencies });
  await Promise.resolve();
  const requestId = child.send.mock.calls[0][0].requestId;
  const send = (type, fields = {}) => child.emit('message', { version: 1, requestId, type, ...fields });
  return { child, supervision, fork, pending, send, requestId };
}

async function sourceFixture(method = 'push', deps = {}, options = {}) {
  const child = new EventEmitter(); child.send = jest.fn();
  const evidence = { onObservation: jest.fn(), bindOperation: jest.fn() };
  const createSourceSupervisionEvidence = jest.fn(() => evidence);
  const admissionLease = { release: jest.fn() };
  const sourceSupervisionAdmission = { acquireSourceSupervisionAdmission: jest.fn(() => admissionLease),
    assertSourceSupervisionAdmission: jest.fn(() => '/common'),
    assertSourceSupervisionCapacity: jest.fn(() => ({ available: true })),
    inspectSourceSupervisionCapacity: jest.fn(() => ({ limit: 272, live: 0, pending: 1 })),
    registerSourceSupervision: jest.fn((_lease, _cwd, persist) => persist()) };
  let callbacks;
  const pending = operation('source', { cwd: '/checkout', ...options }, method, {
    fork: () => child, createSourceSupervisionEvidence,
    createSupervision: async value => {
      callbacks = value;
      return { control: {}, terminate: async () => ({ cleanup: 'confirmed' }), close: async () => {} };
     }, sourceSupervisionAdmission, createSourceJournal: () => ({ capacitySnapshot: () => ({
       limit: 256, operations: 0, pending: 0, observations: 0, recoveryIntents: 0
     }) }), ...deps
  });
  await Promise.resolve();
  const start = child.send.mock.calls[0]?.[0];
  const send = (type, fields = {}) => child.emit('message', { version: 1, requestId: start.requestId, type, ...fields });
  return { child, pending, callbacks, evidence, createSourceSupervisionEvidence, start, send,
    bind: operationId => callbacks.onBindOperation({ operationId, requestId: start.requestId, owner: {}, supervisor: {} }) };
}

describe('delivery fixed child boundaries', () => {
  afterEach(() => { jest.restoreAllMocks(); jest.useRealTimers(); });
  it('setup applies restrictive umask only inside a bounded fixed child', () => {
    const spawn = jest.spyOn(childProcess, 'spawnSync').mockReturnValue({ status: 0 });
    const umask = jest.spyOn(process, 'umask');
    expect(setup({ cwd: '/checkout', 'node-distribution': '/node archive', shellcheck: '/lint' })).toEqual({
      ok: true,
      provisioned: true,
      hooksReady: 'blocked',
      doctorReady: 'blocked',
      nextAction: expect.stringContaining('checkout prepare')
    });
    expect(spawn).toHaveBeenCalledWith('/bin/sh', ['-c', 'umask 077; exec "$@"', 'delivery-setup', process.execPath,
      expect.stringContaining('toolset-prepare.js'), '--node-distribution', '/node archive', '--shellcheck', '/lint'],
    expect.objectContaining({ cwd: '/checkout', stdio: 'ignore', shell: false, timeout: expect.any(Number) }));
    expect(umask).not.toHaveBeenCalled();
    expect(spawn.mock.calls[0][2].env).not.toHaveProperty('NODE_OPTIONS');
  });
  it('setup reports blocked doctor and hooks when inspection evaluates failing checks', () => {
    jest.spyOn(childProcess, 'spawnSync').mockReturnValue({ status: 0 });
    const inspectDoctor = jest.fn(() => ({
      success: false,
      checks: [{ id: 'hooks', status: 'blocked', action: 'Install explicitly.' }]
    }));
    const outcome = setup({ cwd: '/checkout', 'node-distribution': '/node archive' }, { inspectDoctor });
    expect(outcome).toEqual({
      ok: true,
      provisioned: true,
      hooksReady: 'blocked',
      doctorReady: 'blocked',
      nextAction: expect.stringContaining('checkout prepare')
    });
  });
  it('setup reports ready doctor and hooks when checks actually pass', () => {
    jest.spyOn(childProcess, 'spawnSync').mockReturnValue({ status: 0 });
    const inspectDoctor = jest.fn(() => ({
      success: true,
      checks: [{ id: 'hooks', status: 'ready' }]
    }));
    const outcome = setup({ cwd: '/checkout', 'node-distribution': '/node archive' }, { inspectDoctor });
    expect(outcome).toEqual({
      ok: true,
      provisioned: true,
      hooksReady: 'ready',
      doctorReady: 'ready'
    });
  });
  it.each([{ status: 2 }, { status: null, signal: 'SIGTERM' }, { status: 0, error: new Error('SECRET') }])('setup refuses child failure', result => {
    jest.spyOn(childProcess, 'spawnSync').mockReturnValue(result);
    expect(setup({ cwd: '/checkout' })).toEqual({ ok: false });
  });
  it('drains buffered IPC after exit and decides only at close', async () => {
    const f = await fixture(); let settled = false; f.pending.then(() => { settled = true; });
    f.send('ready'); f.child.emit('exit', 0, null);
    await Promise.resolve(); expect(settled).toBe(false);
    f.send('result', { value: { ok: true, runId: 'retained-run' } });
    await Promise.resolve(); expect(settled).toBe(false);
    f.child.emit('close', 0, null);
    expect(await f.pending).toEqual({ ok: true, runId: 'retained-run' });
    expect(f.fork).toHaveBeenCalledWith(expect.stringContaining('cli-worker.js'), [], expect.objectContaining({ detached: true, execArgv: [] }));
  });
  it.each(['preflight', 'ready'])('transports one large bounded %s diagnostic without poisoning the worker frame', async action => {
    const files = ['tests/large.test.js'];
    const report = safeTestReport({ parsed: { testCases: Array.from({ length: 700 }, (_, index) => ({
      testId: `${files[0]}::case-${index}`, status: 'passed', durationMs: 1,
      inventoryValid: true, inventoryId: 'b'.repeat(64)
    })) }, files, outcome: 'passed', exitCode: 0, signal: null,
    sourceIdentity: 'a'.repeat(64), sourceStable: true, diagnosticMode: SELECTED_NODE_INVENTORY_MODE,
    inventoryMode: SELECTED_NODE_INVENTORY_MODE, repro: diagnosticReproduction(files, undefined, SELECTED_NODE_INVENTORY_MODE) });
    const value = { ok: true, success: true, fullRun: false, authority: false, receiptPublished: false,
      ...(action === 'ready' ? { diagnosticReport: report } : { failureSummary: { diagnostic: report } }) };
    const bytes = Buffer.byteLength(JSON.stringify(value));
    expect(bytes).toBeGreaterThan(65536);
    expect(bytes).toBeLessThan(PREFLIGHT_RESULT_BYTES - 1024);
    const f = await fixture({}, {}, action);
    f.send('ready'); f.send('result', { value }); f.child.emit('close', 0, null);
    expect(await f.pending).toEqual(value);
    expect(f.supervision.terminate).toHaveBeenCalledTimes(1);
  });
  it.each(['nonzero', 'signal', 'missing', 'duplicate', 'third-result', 'error', 'wrong-id', 'invalid', 'duplicate-ready'])('protocol failure is absorbing: %s', async kind => {
    const f = await fixture(); f.send('ready');
    if (kind !== 'missing') f.send('result', { value: { ok: true } });
    if (kind === 'duplicate' || kind === 'third-result') f.send('result', { value: { ok: true } });
    if (kind === 'third-result') f.send('result', { value: { ok: true } });
    if (kind === 'error') f.child.emit('error', new Error('SECRET'));
    if (kind === 'wrong-id') f.child.emit('message', { version: 1, requestId: 'b'.repeat(32), type: 'result', value: { ok: true } });
    if (kind === 'invalid') f.child.emit('message', { ok: true });
    if (kind === 'duplicate-ready') f.send('ready');
    f.child.emit('close', kind === 'nonzero' ? 1 : 0, kind === 'signal' ? 'SIGTERM' : null);
    expect(await f.pending).toMatchObject({ ok: false });
  });
  it.each(['deadline', 'signal'])('late success cannot restore success after %s', async kind => {
    jest.useFakeTimers(); const controller = new AbortController();
    const f = await fixture({ signal: controller.signal }, { runtimeMs: 10 }); f.send('ready');
    if (kind === 'deadline') jest.advanceTimersByTime(10); else controller.abort();
    f.send('cancelling'); f.send('result', { value: { ok: true } }); f.child.emit('close', 0, null);
    expect(await f.pending).toEqual({ ok: false, cleanup: 'confirmed' });
  });
  it('reports unknown if drained close cannot be confirmed', async () => {
    jest.useFakeTimers(); const f = await fixture({}, { runtimeMs: 1 });
    jest.advanceTimersByTime(POLICY.startupMs);
    expect(await f.pending).toEqual({ ok: false, cleanup: 'unknown' });
    expect(f.child.listenerCount('message')).toBe(0);
  });
  it('allows only bounded phase/elapsed progress', async () => {
    const progress = jest.fn(), f = await fixture({}, { progress }); f.send('ready');
    f.send('progress', { phase: 'running', elapsedMs: 2 });
    expect(progress).toHaveBeenCalledWith({ phase: 'running', elapsedMs: 2 });
    f.send('progress', { phase: 'SECRET', elapsedMs: 3 });
    f.send('result', { value: { ok: true } }); f.child.emit('close', 0);
    expect(await f.pending).toMatchObject({ ok: false });
  });
  it('retains a failed result for fixed-category CLI sanitization', async () => {
    const f = await fixture(); f.send('ready');
    f.send('result', { value: { ok: false, error: { category: 'review' } } }); f.child.emit('close', 1, null);
    expect(await f.pending).toEqual({ ok: false, error: { category: 'review' } });
  });
  it('actual worker module sanitizes gate output and propagates the same cancellation controller', async () => {
    const channel = new EventEmitter(); channel.connected = true;
    channel.send = jest.fn((value, callback) => callback?.()); channel.disconnect = jest.fn(() => { channel.connected = false; });
    const ensureFullGate = jest.fn(async () => ({ success: false, error: 'SECRET', drift: ['toolchain', 'SECRET'] }));
    const connectSupervision = async (_control, { signal }) => ({ signal, run: fn => fn(), close: jest.fn() });
    installWorker(channel, { ensureFullGate, connectSupervision });
    const message = { version: 1, requestId: 'a'.repeat(32), type: 'start', action: 'validate',
      method: null, options: { cwd: '/checkout' }, control: {} };
    const complete = new Promise(resolve => { channel.disconnect.mockImplementation(() => { channel.connected = false; resolve(); }); });
    channel.emit('message', message); await complete;
    const result = channel.send.mock.calls.map(([value]) => value).find(value => value.type === 'result');
    expect(result.value).toEqual({ ok: false, coordinatorStatus: 'failed', drift: ['toolchain'] });
    expect(JSON.stringify(channel.send.mock.calls)).not.toContain('SECRET');
    expect(ensureFullGate.mock.calls[0][0].signal).toBeInstanceOf(AbortSignal);
    expect(channel.exitCode).toBe(1);
  });
  it('projects failed validation commands and files across the worker boundary', async () => {
    const command = ALL_STAGE_COMMANDS[0];
    const channel = new EventEmitter(); channel.connected = true;
    channel.send = jest.fn((_value, callback) => callback?.());
    channel.disconnect = jest.fn();
    const complete = new Promise(resolve => { channel.disconnect.mockImplementation(resolve); });
    installWorker(channel, {
      connectSupervision: async (_control, { signal }) => ({ signal, run: fn => fn(), close: jest.fn() }),
      ensureFullGate: async () => ({ success: false, failureSummary: { failed: [
        { id: command.id, stage: 'SECRET', status: 'fail', exitCode: 1, signal: null, title: 'SECRET title' },
        { id: 'SECRET', status: 'fail', exitCode: 1, signal: null }
      ] }, failedFiles: ['tests/example.test.js', '/etc/passwd', '../secret.test.js', 'SECRET'] })
    });
    channel.emit('message', { version: 1, requestId: 'a'.repeat(32), type: 'start', action: 'validate',
      method: null, options: { cwd: '/checkout' }, control: {} });
    await complete;
    const result = channel.send.mock.calls.map(([value]) => value).find(value => value.type === 'result');
    expect(result.value).toEqual({ ok: false, coordinatorStatus: 'failed',
      failedCommands: [{ id: command.id, stage: command.stage, status: 'fail', exitCode: 1, signal: null }],
      failedFiles: ['tests/example.test.js'] });
    expect(JSON.stringify(channel.send.mock.calls)).not.toContain('SECRET');
  });
  it('exports preflight through the same supervised fixed worker and retains its explicit diagnostic report', async () => {
    const child = new EventEmitter(); child.send = jest.fn();
    const supervisor = { control: {}, terminate: async () => ({ cleanup: 'confirmed' }), close: async () => {} };
    const pending = preflight({ cwd: '/checkout', scratchParent: '/scratch' }, {
      fork: () => child, createSupervision: async () => supervisor
    });
    await Promise.resolve();
    const start = child.send.mock.calls[0][0];
    expect(start).toMatchObject({ action: 'preflight', method: null, options: { scratchParent: '/scratch' } });
    const report = { ok: true, success: true, fullRun: false, receiptPublished: false, authority: false,
      selectedCoverageOnly: true, timings: [{ phase: 'execute', durationMs: 2 }] };
    child.emit('message', { version: 1, requestId: start.requestId, type: 'ready' });
    child.emit('message', { version: 1, requestId: start.requestId, type: 'result', value: report });
    child.emit('close', 0, null);
    expect(await pending).toEqual(report);
  });
  it.each(['inspect', 'push', 'pr', 'merge'])('source factory carries coordinator-owned stateDir for %s', async method => {
    const child = new EventEmitter(); child.send = jest.fn();
    jest.spyOn(childProcess, 'fork').mockReturnValue(child);
    const pending = sourceFactory({ cwd: '/checkout', stateDir: '/private/state' }, {
      createSupervision: async () => ({ control: {}, terminate: async () => ({ cleanup: 'confirmed' }), close: async () => {} }),
      createSourceSupervisionEvidence: () => ({ onObservation() {}, bindOperation() {} }),
      sourceSupervisionAdmission: { acquireSourceSupervisionAdmission: () => ({ release() {} }),
        assertSourceSupervisionAdmission: () => '/common', assertSourceSupervisionCapacity: () => ({ available: true }),
        inspectSourceSupervisionCapacity: () => ({ limit: 272, live: 0, pending: 1 }),
        registerSourceSupervision: (_lease, _cwd, persist) => persist() },
      createSourceJournal: () => ({ capacitySnapshot: () => ({ limit: 256, operations: 0, pending: 0,
        observations: 0, recoveryIntents: 0 }) })
    })[method]({ operationId: 'op', stateDir: '/not-authority' });
    await Promise.resolve();
    expect(child.send).toHaveBeenCalledTimes(1);
    const start = child.send.mock.calls[0][0];
    expect(start).toMatchObject({ action: 'source', method, options: { stateDir: '/private/state', operationId: 'op' } });
    child.emit('message', { version: 1, requestId: start.requestId, type: 'ready' });
    child.emit('message', { version: 1, requestId: start.requestId, type: 'result', value: { ok: false } });
    child.emit('close', 1, null);
    expect(await pending).toEqual({ ok: false });
  });
  it.each(['status', 'reconcile'])('worker extracts stateDir into source dependencies, not %s inputs', async method => {
    const channel = new EventEmitter(); channel.connected = true;
    channel.send = jest.fn((value, callback) => callback?.());
    const done = new Promise(resolve => { channel.disconnect = () => { channel.connected = false; resolve(); }; });
    const invoke = jest.fn(async () => ({ ok: true })), createSourceDelivery = jest.fn(() => ({ [method]: invoke }));
    const connectSupervision = async (_control, { signal }) => ({ signal, run: fn => fn(), close: jest.fn() });
    installWorker(channel, { createSourceDelivery, connectSupervision });
    channel.emit('message', { version: 1, requestId: 'b'.repeat(32), type: 'start', action: 'source', method,
      options: { cwd: '/checkout', stateDir: '/private/state', operationId: 'retained' }, control: { private: 'control' } });
    await done;
    expect(createSourceDelivery).toHaveBeenCalledWith({ cwd: '/checkout', stateDir: '/private/state',
      signal: expect.any(AbortSignal), control: { private: 'control' }, requestId: 'b'.repeat(32) });
    expect(invoke).toHaveBeenCalledWith({ operationId: 'retained' });
    expect(channel.exitCode).toBe(0);
  });
  it.each([true, false])('worker preserves actual coordinator-shaped preflight flags, error and timings: success=%s', async success => {
    const channel = new EventEmitter(); channel.connected = true;
    channel.send = jest.fn((value, callback) => callback?.());
    const done = new Promise(resolve => { channel.disconnect = () => { channel.connected = false; resolve(); }; });
    const report = { success, fullRun: false, receiptPublished: false, authority: false, selectedCoverageOnly: true,
      timings: [{ phase: 'capture', durationMs: 1.5 }], ...(!success ? { error: 'PREFLIGHT_FAILED' } : {}) };
    const runDeliveryPreflight = jest.fn(async () => report);
    installWorker(channel, { runDeliveryPreflight,
      connectSupervision: async (_control, { signal }) => ({ signal, run: fn => fn(), close: jest.fn() }) });
    channel.emit('message', { version: 1, requestId: 'a'.repeat(32), type: 'start', action: 'preflight', method: null,
      options: { cwd: '/checkout', scratchParent: '/scratch' }, control: {} });
    await done;
    expect(channel.send.mock.calls.find(([value]) => value.type === 'result')[0].value).toEqual({ ok: success, ...report });
    expect(runDeliveryPreflight).toHaveBeenCalledWith({ cwd: '/checkout', scratchParent: '/scratch', signal: expect.any(AbortSignal) });
    expect(channel.exitCode).toBe(success ? 0 : 1);
  });
  it('worker carries a real injected diagnostic coordinator report through safeResult without granting authority', async () => {
    const { runDeliveryPreflight } = require('../scripts/local-ci/delivery-preflight');
    const { PREFLIGHT_COMMANDS, PROFILE_COMMAND } = require('../scripts/local-ci/delivery-preflight-profile');
    const { safeResult } = require('../scripts/delivery/cli-results');
    const channel = new EventEmitter(); channel.connected = true;
    channel.send = jest.fn((value, callback) => callback?.());
    const done = new Promise(resolve => { channel.disconnect = () => { channel.connected = false; resolve(); }; });
    let report, clock = 0;
    const releaseConsumer = jest.fn(), unlock = jest.fn();
    unlock.registerConsumer = jest.fn(() => releaseConsumer);
    const publish = jest.fn();
    installWorker(channel, {
      connectSupervision: async (_control, { signal }) => ({ signal, run: fn => fn(), close: jest.fn() }),
      runDeliveryPreflight: async options => {
        report = await runDeliveryPreflight({ ...options,
          capture: () => ({ fingerprint: 'a'.repeat(64), candidateTree: 'b'.repeat(40), comparisonBase: 'c'.repeat(40) }),
          snapshot: () => ({ cwd: '/synthetic-snapshot', verify() {}, cleanup() {} }),
          resourceObservers: {
            capacity: () => ({ disk: { freeBytes: 16 * 1024 ** 3 }, inodes: { freeInodes: 100000 } }),
            storage: () => ({ status: 'available', performanceClass: 'solid-state' }),
            quota: () => ({ visibility: 'mount-options', status: 'within-limit' }),
            admission: () => ({ status: 'clear' }), processObserver: () => ({ status: 'clear' })
          }, acquireLease: () => () => {},
          receiptStoreImpl: () => ({ lock: options => { expect(options).toEqual({ reclaim: false }); return unlock; } }),
          evidenceFactory: () => ({ publish }),
          run: async ({ registerConsumer }) => {
            registerConsumer({ pid: process.pid })();
            return { commands: [...PREFLIGHT_COMMANDS], results: [{ id: PROFILE_COMMAND.id,
              status: 'pass', exitCode: 0, signal: null, durationMs: 1 }],
              diagnosticReport: safeTestReport({ parsed: { testCases: PREFLIGHT_TEST_FILES.map((file, index) => ({
                testId: `${file}::fixture-${index}`, status: 'passed', inventoryValid: true,
                inventoryId: String(index).padStart(64, '0')
              })) }, files: PREFLIGHT_TEST_FILES, outcome: 'passed', exitCode: 0, signal: null,
              repro: diagnosticReproduction(PREFLIGHT_TEST_FILES, undefined, SELECTED_NODE_INVENTORY_MODE),
              diagnosticMode: SELECTED_NODE_INVENTORY_MODE, inventoryMode: SELECTED_NODE_INVENTORY_MODE,
              sourceIdentity: 'c'.repeat(64), sourceStable: true,
              execution: { coverageProvider: 'babel', maxWorkers: 4, observedWorkers: null, seed: 42,
                eligibleSources: 1, coverageEntries: 1, inventorySha256: 'd'.repeat(64) } }) };
          },
          now: () => clock++ });
        return report;
      }
    });
    channel.emit('message', { version: 1, requestId: 'a'.repeat(32), type: 'start', action: 'preflight', method: null,
      options: { cwd: process.cwd() }, control: {} });
    await done;
    const value = channel.send.mock.calls.find(([message]) => message.type === 'result')[0].value;
    expect(value).toEqual({ ok: true, ...report });
    expect(unlock.registerConsumer).toHaveBeenCalledTimes(1);
    expect(releaseConsumer).toHaveBeenCalledTimes(1);
    expect(unlock).toHaveBeenCalledTimes(1);
    expect(publish).not.toHaveBeenCalled();
    expect(safeResult(value, 'preflight')).toMatchObject({ ok: true, fullRun: false, receiptPublished: false,
      authority: false, selectedCoverageOnly: true, timings: report.timings.map(({ phase, durationMs }) => ({ phase, elapsedMs: durationMs })) });
  });
  it('worker cancellation retains diagnostic flags, fixed error and completed phase timings', async () => {
    const channel = new EventEmitter(); channel.connected = true;
    channel.send = jest.fn((value, callback) => callback?.());
    const done = new Promise(resolve => { channel.disconnect = () => { channel.connected = false; resolve(); }; });
    const report = { success: false, fullRun: false, receiptPublished: false, authority: false, selectedCoverageOnly: true,
      error: 'PREFLIGHT_CANCELLED', timings: [{ phase: 'cleanup', durationMs: 1 }] };
    installWorker(channel, {
      connectSupervision: async (_control, { signal }) => ({ signal, run: fn => fn(), close: jest.fn() }),
      runDeliveryPreflight: async ({ signal }) => { channel.emit('SIGTERM'); expect(signal.aborted).toBe(true); return report; }
    });
    channel.emit('message', { version: 1, requestId: 'a'.repeat(32), type: 'start', action: 'preflight', method: null,
      options: { cwd: '/checkout' }, control: {} });
    await done;
    expect(channel.send.mock.calls.find(([message]) => message.type === 'result')[0].value).toEqual({ ok: false, ...report });
    expect(channel.exitCode).toBe(1);
  });
  it.each(['push', 'pr', 'merge'])('requires the coordinator-owned evidence recorder for %s', async method => {
    const f = await sourceFixture(method); f.send('ready');
    expect(f.createSourceSupervisionEvidence).toHaveBeenCalledWith({ cwd: '/checkout', requestId: f.start.requestId, method });
    const id = 'c'.repeat(32); f.bind(id);
    expect(f.evidence.bindOperation).toHaveBeenCalledWith(expect.objectContaining({ operationId: id }));
    f.send('result', { value: { ok: true, operationId: id } }); f.child.emit('close', 0, null);
    expect(await f.pending).toEqual({ ok: true, operationId: id });
  });
  it.each(['inspect', 'status', 'reconcile'])('never creates evidence storage for read-only %s', async method => {
    const f = await sourceFixture(method); f.send('ready');
    expect(f.createSourceSupervisionEvidence).not.toHaveBeenCalled();
    expect(f.callbacks.onBindOperation).toBeUndefined();
    f.send('result', { value: { ok: true } }); f.child.emit('close', 0, null);
    expect(await f.pending).toEqual({ ok: true });
  });
  it('fails closed before fork if mandatory evidence creation fails', async () => {
    const fork = jest.fn(), release = jest.fn();
    const createSourceSupervisionEvidence = jest.fn(() => { throw new Error('PRIVATE'); });
    const sourceSupervisionAdmission = { acquireSourceSupervisionAdmission: () => ({ release }),
      assertSourceSupervisionAdmission: () => '/common', assertSourceSupervisionCapacity: () => ({ available: true }),
      inspectSourceSupervisionCapacity: () => ({ limit: 272, live: 0, pending: 1 }) };
    expect(await operation('source', { cwd: '/checkout' }, 'push', { fork, sourceSupervisionAdmission,
      createSourceSupervisionEvidence, createSourceJournal: () => ({ capacitySnapshot: () => ({ limit: 256,
        operations: 0, pending: 0, observations: 0, recoveryIntents: 0 }) }) })).toEqual({ ok: false, cleanup: 'unstarted',
      error: { category: 'local-state', code: 'SUPERVISION_ADMISSION_REFUSED' } });
    expect(createSourceSupervisionEvidence).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
    expect(fork).not.toHaveBeenCalled();
  });
  it.each(['operations', 'pending'])('refuses before evidence and fork when journal %s runway is insufficient', async field => {
    const fork = jest.fn(), release = jest.fn(), recorder = jest.fn();
    const sourceSupervisionAdmission = { acquireSourceSupervisionAdmission: () => ({ release }),
      assertSourceSupervisionAdmission: () => '/common', assertSourceSupervisionCapacity: () => ({ available: true }),
      inspectSourceSupervisionCapacity: () => ({ limit: 272, live: 0, pending: 1 }) };
    const result = await operation('source', { cwd: '/checkout' }, 'push', { fork, sourceSupervisionAdmission,
      createSourceJournal: () => ({ capacitySnapshot: () => ({ limit: 256, operations: field === 'operations' ? 249 : 0,
        pending: field === 'pending' ? 249 : 0, observations: 0, recoveryIntents: 0 }) }),
      createSourceSupervisionEvidence: recorder });
    expect(result.error.code).toBe('SOURCE_RUNWAY_INSUFFICIENT');
    expect(recorder).not.toHaveBeenCalled(); expect(fork).not.toHaveBeenCalled(); expect(release).toHaveBeenCalled();
  });
  it('admits PR at exactly four free native and journal slots including its own marker', async () => {
    const f = await sourceFixture('pr', {
      sourceSupervisionAdmission: { acquireSourceSupervisionAdmission: jest.fn(() => ({ release: jest.fn() })),
        assertSourceSupervisionAdmission: () => '/common', assertSourceSupervisionCapacity: () => ({ available: true }),
        inspectSourceSupervisionCapacity: () => ({ limit: 272, live: 268, pending: 1 }),
        registerSourceSupervision: (_lease, _cwd, persist, check) => { check(); return persist(); } },
      createSourceJournal: () => ({ capacitySnapshot: () => ({ limit: 256, operations: 252, pending: 0,
        observations: 0, recoveryIntents: 0 }) })
    });
    expect(f.start.type).toBe('start');
    f.send('ready'); f.send('result', { value: { ok: false } }); f.child.emit('close', 1, null);
    await f.pending;
  });
  it('rechecks runway inside the registration fence before native evidence allocation', async () => {
    const evidenceRecorder = jest.fn();
    let reads = 0;
    const sourceSupervisionAdmission = { acquireSourceSupervisionAdmission: () => ({ release: jest.fn() }),
      assertSourceSupervisionAdmission: () => '/common', assertSourceSupervisionCapacity: () => ({ available: true }),
      inspectSourceSupervisionCapacity: () => ({ limit: 272, live: 264, pending: 1 }),
      registerSourceSupervision: (_lease, _cwd, persist, check) => { check(); return persist(); } };
    const f = await sourceFixture('pr', {
      sourceSupervisionAdmission,
      createSourceJournal: () => ({ capacitySnapshot: () => {
        reads += 1;
        return { limit: 256, operations: reads === 1 ? 248 : 253, pending: 0, observations: 0, recoveryIntents: 0 };
      } })
    });
    f.evidence.onObservation.mockImplementation(evidenceRecorder);
    expect(() => f.callbacks.onObservation({ type: 'registered', sequence: 1 })).toThrow();
    expect(evidenceRecorder).not.toHaveBeenCalled();
    f.child.emit('close', 1, null); await f.pending;
  });
  it('runs the external extension before the mandatory recorder, with no post-seal extension', async () => {
    const order = [], f = await sourceFixture('push', { onObservation: record => { order.push(`extension:${record.type}`); } });
    f.evidence.onObservation.mockImplementation(record => { order.push(`mandatory:${record.type}`); });
    f.callbacks.onObservation({ type: 'registered', sequence: 1 });
    f.callbacks.onObservation({ type: 'terminal', sequence: 2 });
    expect(order).toEqual(['extension:registered', 'mandatory:registered', 'extension:terminal', 'mandatory:terminal']);
    f.child.emit('close', 1, null); await f.pending;
  });
  it.each(['throw', 'promise'])('refuses extension %s before mandatory observation persistence', async kind => {
    const f = await sourceFixture('push', { onObservation: () => {
      if (kind === 'promise') return Promise.reject(new Error('PRIVATE'));
      throw new Error('PRIVATE');
    } });
    expect(() => f.callbacks.onObservation({ type: 'terminal' })).toThrow();
    expect(f.evidence.onObservation).not.toHaveBeenCalled();
    f.child.emit('close', 1, null); await f.pending;
  });
  it('does not retain an operation ID if durable binding fails', async () => {
    const f = await sourceFixture(); f.send('ready');
    f.evidence.bindOperation.mockImplementation(() => { throw new Error('PRIVATE'); });
    expect(() => f.bind('c'.repeat(32))).toThrow();
    f.send('result', { value: { ok: true, operationId: 'c'.repeat(32) } }); f.child.emit('close', 0, null);
    expect(await f.pending).toEqual({ ok: false, cleanup: 'confirmed' });
  });
  it.each(['cancel', 'invalid', 'third-result', 'conflict'])('retains only the durably bound operation identity after %s', async kind => {
    const controller = new AbortController(), f = await sourceFixture('merge', {}, { signal: controller.signal });
    f.send('ready'); const id = 'c'.repeat(32); f.bind(id);
    if (kind === 'cancel') controller.abort();
    if (kind === 'invalid') f.child.emit('message', { PRIVATE: true });
    const result = { ok: true, operationId: kind === 'conflict' ? 'f'.repeat(32) : id };
    f.send('result', { value: result });
    if (kind === 'third-result') { f.send('result', { value: result }); f.send('result', { value: result }); }
    f.child.emit('close', 0, null);
    expect(await f.pending).toEqual({ ok: false, cleanup: 'confirmed', operationId: id, outcome: 'unknown' });
  });
  it('retains bound identity and cleanup uncertainty when termination cannot be confirmed', async () => {
    let callbacks;
    const f = await sourceFixture('push', { createSupervision: async value => {
      callbacks = value;
      return { control: {}, terminate: async () => ({ cleanup: 'unknown' }), close: async () => {} };
    } });
    f.send('ready'); callbacks.onBindOperation({ operationId: 'c'.repeat(32) });
    f.send('result', { value: { ok: true, operationId: 'c'.repeat(32) } }); f.child.emit('close', 0, null);
    expect(await f.pending).toEqual({ ok: false, cleanup: 'unknown', operationId: 'c'.repeat(32), outcome: 'unknown', cleanupUncertain: true });
  });
  it('allows an existing-PR read return without inventing an operation binding', async () => {
    const f = await sourceFixture('pr'); f.send('ready');
    f.send('result', { value: { ok: true, created: false, number: 7 } }); f.child.emit('close', 0, null);
    expect(await f.pending).toEqual({ ok: true, created: false, number: 7 });
  });
  it.each([320, 1200])('accepts bounded status rows above 64 KiB but refuses above 256 KiB: row=%s', async size => {
    const f = await sourceFixture('status'); f.send('ready');
    const value = { ok: true, operations: Array.from({ length: 256 }, () => ({ operationId: 'a'.repeat(32), phase: 'intent', detail: 'x'.repeat(size) })) };
    expect(Buffer.byteLength(JSON.stringify(value))).toBeGreaterThan(65536);
    f.send('result', { value }); f.child.emit('close', 0, null);
    expect(await f.pending).toEqual(size === 320 ? value : { ok: false, cleanup: 'confirmed' });
  });
  it('does not raise non-status result or start-input frame limits', async () => {
    const f = await sourceFixture('reconcile'); f.send('ready');
    f.send('result', { value: { ok: true, detail: 'x'.repeat(70000) } }); f.child.emit('close', 0, null);
    expect(await f.pending).toEqual({ ok: false, cleanup: 'confirmed' });
    const large = await sourceFixture('status', {}, { argument: 'x'.repeat(70000) });
    expect(large.child.send.mock.calls.some(([message]) => message.type === 'start')).toBe(false);
    large.child.emit('close', 1, null);
    expect(await large.pending).toEqual({ ok: false, cleanup: 'confirmed' });
  });
  it.each([1024 * 1024, 8 * 1024 * 1024])('bounds the PR-only serialized start frame: body bytes=%s', async size => {
    const f = await sourceFixture('pr', {}, { title: 'Private fixture', body: 'x'.repeat(size) });
    if (size === 1024 * 1024) {
      expect(f.start.type).toBe('start');
      expect(Buffer.byteLength(JSON.stringify(f.start))).toBeGreaterThan(65536);
      f.send('ready'); f.send('result', { value: { ok: true, created: false } }); f.child.emit('close', 0, null);
      expect(await f.pending).toEqual({ ok: true, created: false });
    } else {
      expect(f.child.send.mock.calls.some(([message]) => message.type === 'start')).toBe(false);
      f.child.emit('close', 1, null);
      expect(await f.pending).toEqual({ ok: false, cleanup: 'confirmed' });
    }
  });
  it.each([{ method: 'pr', size: 1024 * 1024, admitted: true },
    { method: 'push', size: 1024 * 1024, admitted: false },
    { method: 'pr', size: 8 * 1024 * 1024, admitted: false }])('worker enforces scoped start boundary: %j', async ({ method, size, admitted }) => {
    jest.useFakeTimers();
    const channel = new EventEmitter(); channel.connected = true;
    channel.send = jest.fn((value, callback) => callback?.());
    const done = new Promise(resolve => { channel.disconnect = () => { channel.connected = false; resolve(); }; });
    const invoke = jest.fn(async () => ({ ok: true, created: false }));
    const connectSupervision = jest.fn(async (_control, { signal }) => ({ signal, run: fn => fn(), close: jest.fn() }));
    installWorker(channel, { connectSupervision, createSourceDelivery: () => ({ [method]: invoke }) });
    channel.emit('message', { version: 1, requestId: 'a'.repeat(32), type: 'start', action: 'source', method,
      options: { cwd: '/checkout', title: 'Fixture', body: 'x'.repeat(size) }, control: {} });
    if (admitted) {
      await done; expect(invoke).toHaveBeenCalled(); expect(channel.exitCode).toBe(0);
    } else {
      expect(connectSupervision).not.toHaveBeenCalled(); expect(invoke).not.toHaveBeenCalled();
      jest.advanceTimersByTime(POLICY.startupMs); await done;
      expect(channel.exitCode).toBe(1);
    }
  });
  it('administrative validation uses the existing supervised worker and one bounded result frame', async () => {
    const channel = new EventEmitter(); channel.connected = true;
    channel.send = jest.fn((value, callback) => callback?.());
    const done = new Promise(resolve => { channel.disconnect = () => { channel.connected = false; resolve(); }; });
    const run = jest.fn(fn => fn());
    const evidence = { evidenceId: 'a'.repeat(64), acceptanceClass: 'release-reservation-v1' };
    const validateAdminCandidate = jest.fn(async () => ({ evidenceId: evidence.evidenceId, evidence }));
    const connectSupervision = jest.fn(async (_control, { signal }) => ({ signal, run, close: jest.fn() }));
    installWorker(channel, { connectSupervision, validateAdminCandidate });
    channel.emit('message', { version: 1, requestId: 'a'.repeat(32), type: 'start', action: 'admin', method: 'validate',
      options: { cwd: '/checkout', acceptanceClass: 'release-reservation-v1', anchorId: 'b'.repeat(64) }, control: {} });
    await done;
    expect(connectSupervision).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(1);
    expect(validateAdminCandidate).toHaveBeenCalledWith(expect.objectContaining({ cwd: '/checkout',
      acceptanceClass: 'release-reservation-v1', anchorId: 'b'.repeat(64), signal: expect.any(AbortSignal) }));
    expect(channel.send.mock.calls.find(([message]) => message.type === 'result')[0].value).toEqual({ ok: true, evidence });
    expect(channel.exitCode).toBe(0);
  });
});
