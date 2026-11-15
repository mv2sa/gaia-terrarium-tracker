'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { fork } = require('child_process');
const {
  SQLITE_FAILURE_PREFIX,
  attachFailureDiagnostic,
  createFailureDiagnostic,
  failureDiagnosticProperty,
  projectFailureDiagnostic,
  projectFailureDiagnosticFrom,
  sqliteFailureFromChildOutput
} = require('../scripts/delivery/failure-diagnostic');
const { safeResult } = require('../scripts/delivery/cli-results');
const { PROFILE_COMMAND_IDS } = require('../scripts/delivery/project-closeout-profile');

const RUN_ID = '12345678-1234-4234-8234-123456789abc';
const roots = [];
afterEach(() => roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true })));

function diagnostic(overrides = {}) {
  return createFailureDiagnostic({
    domain: 'image-deployment',
    stage: 'local-image-inspection',
    cause: 'unknown',
    runId: RUN_ID,
    outcome: 'unknown',
    exitCode: null,
    signal: null,
    cleanupCertain: false,
    ...overrides
  });
}

test('diagnostic v1 defaults to unknown, is closed, and keeps command identities in the fixed manifest', () => {
  expect(createFailureDiagnostic({ domain: 'image-deployment', stage: 'local-image-inspection', runId: RUN_ID })).toEqual({
    version: 1,
    domain: 'image-deployment',
    stage: 'local-image-inspection',
    cause: 'unknown',
    runId: RUN_ID,
    outcome: 'unknown',
    exitCode: null,
    signal: null,
    cleanupCertain: false
  });

  const command = createFailureDiagnostic({
    domain: 'project-closeout-v2',
    stage: 'profile-command',
    cause: 'fixed-command-failed',
    runId: RUN_ID,
    commandId: PROFILE_COMMAND_IDS[0],
    outcome: 'nonzero',
    exitCode: 23,
    signal: null,
    cleanupCertain: true
  }, { commandIds: PROFILE_COMMAND_IDS });
  expect(command).toMatchObject({ commandId: PROFILE_COMMAND_IDS[0], outcome: 'nonzero', exitCode: 23 });
  expect(projectFailureDiagnostic(command, { commandIds: PROFILE_COMMAND_IDS })).toEqual(command);
  expect(projectFailureDiagnostic(command, { commandIds: ['not-a-manifest-command'] })).toBeNull();
});

test.each([
  ['extra message', { message: 'PRIVATE_SENTINEL' }],
  ['invalid outcome', { outcome: 'success' }],
  ['zero exit on a nonzero outcome', { outcome: 'nonzero', exitCode: 0 }],
  ['exit and signal contradiction', { outcome: 'signaled', exitCode: 1, signal: 'SIGTERM' }],
  ['unsupported signal', { outcome: 'signaled', exitCode: null, signal: 'PRIVATE_SIGNAL' }],
  ['invalid run UUID', { runId: 'private-path' }],
  ['invalid cleanup certainty', { cleanupCertain: 'true' }],
  ['unproven image cleanup certainty', { cleanupCertain: true }],
  ['unsupported cause', { cause: 'inferred-from-message' }],
  ['long identity', { runId: 'a'.repeat(10000) }]
])('rejects malformed or oversized projected diagnostic: %s', (_label, override) => {
  const value = { ...diagnostic(), ...override };
  expect(projectFailureDiagnostic(value)).toBeNull();
  expect(JSON.stringify(projectFailureDiagnostic(value))).not.toContain('PRIVATE_SENTINEL');
});

test('accessor-backed, proxy, extra and oversized values fail closed without evaluating or echoing content', () => {
  let getterCalled = false;
  const accessor = { ...diagnostic() };
  Object.defineProperty(accessor, 'cause', {
    enumerable: true,
    get() { getterCalled = true; throw new Error('PRIVATE_GETTER_SENTINEL'); }
  });
  expect(projectFailureDiagnostic(accessor)).toBeNull();
  expect(getterCalled).toBe(false);
  expect(projectFailureDiagnostic(new Proxy(diagnostic(), { ownKeys() { throw new Error('PRIVATE_PROXY_SENTINEL'); } }))).toBeNull();
  expect(projectFailureDiagnostic({ ...diagnostic(), privateField: 'PRIVATE_EXTRA_SENTINEL' })).toBeNull();

  const error = new Error('PRIVATE_MESSAGE_SENTINEL');
  expect(attachFailureDiagnostic(error, { ...diagnostic(), stack: 'PRIVATE_STACK_SENTINEL' })).toBe(false);
  expect(projectFailureDiagnosticFrom(error)).toBeNull();
  expect(failureDiagnosticProperty({ get failureDiagnostic() { throw new Error('PRIVATE_ACCESSOR_SENTINEL'); } }))
    .toMatchObject({ present: true, valid: false });
});

test('projector accepts foreign-realm ordinary records and JSON copies but rejects class and transparent proxy instances', () => {
  const expected = diagnostic(), text = JSON.stringify(expected);
  const foreign = vm.runInNewContext(`JSON.parse(${JSON.stringify(text)})`);
  const foreignClass = vm.runInNewContext(`(() => { class Record { constructor(value) { Object.assign(this, value); } }
    return new Record(JSON.parse(${JSON.stringify(text)})); })()`);
  expect(Object.getPrototypeOf(foreign)).not.toBe(Object.prototype);
  expect(projectFailureDiagnostic(foreign)).toEqual(expected);
  expect(projectFailureDiagnostic(JSON.parse(text))).toEqual(expected);
  expect(projectFailureDiagnostic(foreignClass)).toBeNull();
  expect(projectFailureDiagnostic(new Proxy(JSON.parse(text), {}))).toBeNull();
});

test('SQLite child transport requires an exact bounded producer record and never infers cause from text', () => {
  const child = {
    version: 1,
    domain: 'image-deployment',
    stage: 'sqlite-final-verification',
    cause: 'final-revalidation-failed',
    runId: RUN_ID,
    outcome: 'failed',
    exitCode: null,
    signal: null,
    cleanupCertain: false
  };
  const output = `${SQLITE_FAILURE_PREFIX}${JSON.stringify(child)}`;
  expect(sqliteFailureFromChildOutput(output, {
    runId: RUN_ID,
    status: { outcome: 'nonzero', exitCode: 1, signal: null }
  })).toMatchObject({ cause: 'final-revalidation-failed', outcome: 'nonzero', exitCode: 1, cleanupCertain: false });
  expect(sqliteFailureFromChildOutput(output, {
    runId: RUN_ID,
    probeLeg: 'target',
    status: { outcome: 'nonzero', exitCode: 1, signal: null }
  })).toMatchObject({ probeLeg: 'unknown', sqliteReason: 'unknown', inputRole: 'unknown' });
  const detailed = { ...child, probeLeg: 'source', sqliteReason: 'metadata-size-mismatch', inputRole: 'auth-main' };
  const detailedOutput = `${SQLITE_FAILURE_PREFIX}${JSON.stringify(detailed)}`;
  expect(sqliteFailureFromChildOutput(detailedOutput, {
    runId: RUN_ID,
    probeLeg: 'source',
    status: { outcome: 'nonzero', exitCode: 1, signal: null }
  })).toMatchObject({ probeLeg: 'source', sqliteReason: 'metadata-size-mismatch', inputRole: 'auth-main' });
  expect(sqliteFailureFromChildOutput(detailedOutput, {
    runId: RUN_ID,
    probeLeg: 'target',
    status: { outcome: 'nonzero', exitCode: 1, signal: null }
  })).toBeNull();
  const partial = { ...detailed }; delete partial.inputRole;
  expect(sqliteFailureFromChildOutput(`${SQLITE_FAILURE_PREFIX}${JSON.stringify(partial)}`, {
    runId: RUN_ID,
    probeLeg: 'source'
  })).toBeNull();
  const cleanedOutput = `${SQLITE_FAILURE_PREFIX}${JSON.stringify({ ...child, cleanupCertain: true })}`;
  expect(sqliteFailureFromChildOutput(output, {
    runId: RUN_ID,
    status: { outcome: 'nonzero', exitCode: 1, signal: null }
  })).toMatchObject({ cleanupCertain: false });
  expect(sqliteFailureFromChildOutput(output, {
    runId: RUN_ID,
    status: { outcome: 'signaled', exitCode: null, signal: 'SIGTERM' }
  })).toMatchObject({ cleanupCertain: false });
  expect(sqliteFailureFromChildOutput(cleanedOutput, { runId: RUN_ID })).toBeNull();
  expect(sqliteFailureFromChildOutput(`${output}PRIVATE_TRAILING_SENTINEL`, { runId: RUN_ID })).toBeNull();
  expect(sqliteFailureFromChildOutput(`${SQLITE_FAILURE_PREFIX}{"message":"PRIVATE_SENTINEL"}`, { runId: RUN_ID })).toBeNull();
  expect(sqliteFailureFromChildOutput('SQLite final verification failed: PRIVATE_SENTINEL', { runId: RUN_ID })).toBeNull();
  expect(sqliteFailureFromChildOutput(output, { runId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' })).toBeNull();
});

test('SQLite detail projection accepts only the complete fixed group and binds it into primary identity', () => {
  const fields = {
    domain: 'image-deployment',
    stage: 'sqlite-final-verification',
    cause: 'final-revalidation-failed',
    runId: RUN_ID,
    outcome: 'failed',
    exitCode: null,
    signal: null,
    cleanupCertain: false,
    probeLeg: 'source',
    sqliteReason: 'metadata-size-mismatch',
    inputRole: 'auth-main'
  };
  const diagnostic = createFailureDiagnostic(fields);
  expect(diagnostic).toEqual({ version: 1, ...fields });
  expect(projectFailureDiagnostic(diagnostic)).toEqual(diagnostic);
  const partial = { ...diagnostic }; delete partial.inputRole;
  expect(projectFailureDiagnostic(partial)).toBeNull();
  expect(projectFailureDiagnostic({ ...diagnostic, probeLeg: 'target', sqliteReason: 'unknown-path' })).toBeNull();

  const error = new Error('synthetic refusal');
  expect(attachFailureDiagnostic(error, diagnostic)).toBe(true);
  expect(attachFailureDiagnostic(error, { ...diagnostic, sqliteReason: 'metadata-mode-mismatch' },
    { replaceSamePrimary: true })).toBe(false);
  expect(projectFailureDiagnosticFrom(error)).toEqual(diagnostic);
});

test('CLI projects only valid deployment and closeout diagnostics and preserves failure status', () => {
  const imageFailure = diagnostic({
    cause: 'local-image-missing',
    outcome: 'failed'
  });
  expect(safeResult({ ok: false, code: 'DEPLOY_IMAGE', failureDiagnostic: imageFailure, stderr: 'PRIVATE_SENTINEL' }, 'deploy plan'))
    .toEqual({ ok: false, code: 'DEPLOY_IMAGE', failureDiagnostic: imageFailure });
  expect(safeResult({ ok: false, code: 'DEPLOY_IMAGE', failureDiagnostic: { ...imageFailure, private: 'PRIVATE_SENTINEL' } }, 'deploy plan'))
    .toEqual({ ok: false, code: 'DEPLOY_IMAGE' });
  expect(safeResult({ ok: true, failureDiagnostic: imageFailure }, 'deploy plan'))
    .toEqual({ ok: false, code: 'DELIVERY_OPERATION_REFUSED' });

  const closeoutFailure = createFailureDiagnostic({
    domain: 'project-closeout-v2',
    stage: 'profile-command',
    cause: 'fixed-command-failed',
    runId: RUN_ID,
    commandId: PROFILE_COMMAND_IDS[0],
    outcome: 'nonzero',
    exitCode: 1,
    signal: null,
    cleanupCertain: false
  }, { commandIds: PROFILE_COMMAND_IDS });
  expect(safeResult({ ok: false, failureDiagnostic: closeoutFailure, message: 'PRIVATE_SENTINEL' }, 'admin validate'))
    .toEqual({ ok: false, code: 'DELIVERY_OPERATION_REFUSED', readOnly: false, authority: false,
      fullRun: false, receiptPublished: false, failureDiagnostic: closeoutFailure });
  expect(JSON.stringify(safeResult({ ok: false, failureDiagnostic: closeoutFailure, message: 'PRIVATE_SENTINEL' }, 'admin validate')))
    .not.toContain('PRIVATE_SENTINEL');
});

test('native worker carries only the producer diagnostic across its existing IPC result channel', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-failure-diagnostic-worker-'));
  roots.push(root);
  const workerFile = path.join(root, 'worker.js');
  const workerModule = JSON.stringify(require.resolve('../scripts/delivery/cli-worker'));
  const diagnosticModule = JSON.stringify(require.resolve('../scripts/delivery/failure-diagnostic'));
  const profileModule = JSON.stringify(require.resolve('../scripts/delivery/project-closeout-profile'));
  for (const closeFails of [false, true]) {
    const script = [
      `'use strict';`,
      `const { installWorker } = require(${workerModule});`,
      `const { attachFailureDiagnostic, createFailureDiagnostic } = require(${diagnosticModule});`,
      `const { PROFILE_COMMAND_IDS } = require(${profileModule});`,
      `const runId = '${RUN_ID}';`,
      `const commandIds = PROFILE_COMMAND_IDS;`,
      `const diagnostic = createFailureDiagnostic({ domain: 'project-closeout-v2', stage: 'profile-command',`,
      `  cause: 'fixed-command-failed', runId, commandId: commandIds[0], outcome: 'nonzero', exitCode: 1, signal: null, cleanupCertain: true },`,
      `  { commandIds });`,
      `const failure = new Error('PRIVATE_WORKER_MESSAGE_SENTINEL');`,
      `attachFailureDiagnostic(failure, diagnostic, { expectedRunId: runId, commandIds });`,
      `installWorker(process, {`,
      `  connectSupervision: async () => ({ signal: new AbortController().signal, run: callback => callback(), close() { ${closeFails ? "throw new Error('PRIVATE_CLEANUP_SENTINEL');" : ''} } }),`,
      `  createProjectCloseoutRemoteImpl: () => async () => ({}),`,
      `  validateProjectCloseoutCandidate: async () => { throw failure; }`,
      `});`
    ].join('\n');
    const workerPath = path.join(root, `worker-${closeFails}.js`);
    fs.writeFileSync(workerPath, script, { mode: 0o600 });
    let child;
    try {
      child = fork(workerPath, [], {
        cwd: process.cwd(),
        env: { PATH: process.env.PATH || '/usr/bin:/bin', HOME: os.homedir(), LANG: 'C.UTF-8' },
        execArgv: [],
        stdio: ['ignore', 'ignore', 'ignore', 'ipc']
      });
      const closed = new Promise((resolve, reject) => {
        let value;
        child.on('message', message => { if (message?.type === 'result') value = message.value; });
        child.once('error', reject);
        child.once('close', (code, signal) => value
          ? resolve({ value, code, signal })
          : reject(new Error(`Worker ended without a result (${code || 'no-code'}).`)));
      });
      child.send({ version: 1, requestId: 'a'.repeat(32), type: 'start', action: 'admin', method: 'validate',
        options: { cwd: process.cwd(), acceptanceClass: 'project-closeout-v2' }, control: {} });
      const { value, code, signal } = await closed;
      expect(code).toBe(1);
      expect(signal).toBeNull();
      expect(value).toMatchObject({ ok: false, failureDiagnostic: {
        domain: 'project-closeout-v2', stage: 'profile-command', cause: 'fixed-command-failed',
        runId: RUN_ID, commandId: PROFILE_COMMAND_IDS[0], outcome: 'nonzero', exitCode: 1,
        cleanupCertain: !closeFails
      } });
      expect(safeResult(value, 'admin validate')).toMatchObject({
        ok: false, code: 'DELIVERY_OPERATION_REFUSED', failureDiagnostic: value.failureDiagnostic
      });
      expect(JSON.stringify(value)).not.toMatch(/PRIVATE_(?:WORKER_MESSAGE|CLEANUP)_SENTINEL/);
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  }
});
