'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { getLifecycleFailure } = require('../../lib/backup-key-lifecycle-contract');
const { getKeyAdapterFailure } = require('../../lib/backup-key-material');
const {
  IDS, fixedError, validatePrivateDirectory, validateNativeBinding, openIntegrationFixture,
  createTinyArchive, verifyTinyArchive
} = require('./backup-key-lifecycle-integration-fixtures');

const COMMANDS = new Set(['initialize', 'status', 'create-k1', 'export-k1', 'ack-k1', 'activate-k1',
  'archive-k1', 'create-k2', 'export-k2', 'ack-k2', 'activate-k2', 'decrypt-k1', 'replay-decrypt-k1',
  'lose-k2', 'create-k3', 'lease-read-k1', 'lease-rebase-k1', 'race-create', 'audit-create-intent',
  'audit-create-done', 'audit-export-bound', 'audit-export-done', 'audit-ack-before', 'audit-ack-after',
  'audit-lease', 'audit-create3-intent', 'audit-race-done', 'export-k3', 'ack-k3', 'activate-k3',
  'lease-read-k2']);
const BARRIERS = new Set(['before-read-commit-1', 'before-read-commit-2', 'after-read-commit-1',
  'after-read-commit-2', 'after-read-commit-3', 'before-write-commit-1', 'before-write-commit-2', 'before-write-commit-3',
  'after-write-commit-1', 'after-write-commit-2', 'after-write-commit-3',
  'before-create-generated-key', 'after-create-generated-key', 'after-publish-recovery',
  'before-with-key-material', 'after-material-use-before-release', 'after-key-material-release']);
const ALLOWED_ENV = new Set(['PATH', 'C07C_CASE_ROOT', 'C07C_FIXTURE_ROOT', 'C07C_NATIVE_BINDING',
  'C07C_BARRIERS']);

function safeCode(error) {
  const lifecycle = getLifecycleFailure(error);
  const adapter = getKeyAdapterFailure(error);
  const code = lifecycle?.code || adapter?.code;
  return typeof code === 'string' && /^C07[BC]_[A-Z0-9_]+$/.test(code) ? code : 'C07C_WORKER_FAILED';
}

function validateEnvironment(env = process.env) {
  for (const name of Object.keys(env)) if (!ALLOWED_ENV.has(name)) throw fixedError('C07C_WORKER_ENV_INVALID');
  const fixtureRoot = validatePrivateDirectory(env.C07C_FIXTURE_ROOT);
  const caseRoot = validatePrivateDirectory(env.C07C_CASE_ROOT);
  if (path.dirname(caseRoot) !== fixtureRoot ||
      (!path.basename(caseRoot).startsWith('case-') && !path.basename(caseRoot).startsWith('c07c-'))) {
    throw fixedError('C07C_WORKER_ROOT_INVALID');
  }
  const nativeBinding = validateNativeBinding(env.C07C_NATIVE_BINDING, { optional: true });
  const barriers = env.C07C_BARRIERS ? env.C07C_BARRIERS.split(',') : [];
  if (barriers.length > 4 || barriers.some(name => !BARRIERS.has(name))) throw fixedError('C07C_WORKER_BARRIER_INVALID');
  return { fixtureRoot, caseRoot, nativeBinding, barriers };
}

function makeBarrier(barriers, getCounts = () => null) {
  let next = 0;
  const pause = name => {
    if (barriers[next] !== name) return;
    const counts = getCounts();
    const frame = Buffer.from(`${JSON.stringify({ version: 1, type: 'barrier', name,
      providerCalls: counts?.providerCalls || null, providerSuccesses: counts?.providerSuccesses || null })}\n`);
    if (frame.length > 512) throw fixedError('C07C_WORKER_FRAME_INVALID');
    fs.writeSync(1, frame);
    const bytes = Buffer.alloc(64);
    const count = fs.readSync(0, bytes, 0, bytes.length, null);
    if (bytes.toString('utf8', 0, count) !== 'continue\n') throw fixedError('C07C_WORKER_BARRIER_PROTOCOL');
    next++;
  };
  return pause;
}

function databaseHooks(pause) {
  return {
    beforeReadCommit: ordinal => pause(`before-read-commit-${ordinal}`),
    afterReadCommit: ordinal => pause(`after-read-commit-${ordinal}`),
    beforeWriteCommit: ordinal => pause(`before-write-commit-${ordinal}`),
    afterWriteCommit: ordinal => pause(`after-write-commit-${ordinal}`)
  };
}

function providerHooks(pause) {
  return {
    beforeCreateGeneratedKey: () => pause('before-create-generated-key'),
    afterCreateGeneratedKey: () => pause('after-create-generated-key'),
    afterPublishRecovery: () => pause('after-publish-recovery'),
    beforeWithKeyMaterial: () => pause('before-with-key-material'),
    afterMaterialUseBeforeRelease: () => pause('after-material-use-before-release'),
    afterKeyMaterialRelease: () => pause('after-key-material-release')
  };
}

function statusSummary(status) {
  const unresolved = status.operations.filter(operation =>
    operation.phase === 'INTENT' || operation.phase === 'EXPORT_BOUND' || operation.phase === 'HOLD');
  return Object.freeze({ modelRevision: status.head.modelRevision, storeRevision: status.head.storeRevision,
    runtimeEnabled: status.head.snapshot.runtimeEnabled,
    roles: status.head.snapshot.keys.map(key => key.role),
    exportStatuses: status.head.snapshot.exports.map(item => item.status), recoveryRequired: status.recoveryRequired,
    pending: unresolved.map(operation => Object.freeze({ type: operation.request.type, phase: operation.phase })) });
}

async function execute(fixture, type, fields, opId) {
  const status = fixture.status();
  return fixture.coordinator.execute({ opId, expectedRevision: status.head.modelRevision, type, ...fields },
    fixture.localAUTH);
}

function findBinding(fixture, keyId, exportId) {
  const status = fixture.status();
  const operation = status.operations.find(item => item.request.type === 'EXPORT_RECOVERY' &&
    item.request.keyId === keyId && item.request.exportId === exportId && item.phase === 'DONE');
  if (!operation || !operation.terminalResult.binding) throw fixedError('C07C_BINDING_NOT_FOUND');
  return operation.terminalResult.binding;
}

function receiptSummary(receipt) {
  return Object.freeze({ code: receipt?.code || 'C07C_DONE', modelRevision: receipt?.modelRevision ?? null,
    hasIdentity: Boolean(receipt?.identity), hasBinding: Boolean(receipt?.binding) });
}

function captureCode(action) {
  try {
    const result = action();
    if (!result || typeof result.then !== 'function') return Promise.resolve({ code: result?.code || 'C07C_DONE',
      modelRevision: result?.modelRevision ?? null });
    return result.then(value => ({ code: value?.code || 'C07C_DONE', modelRevision: value?.modelRevision ?? null }),
      error => ({ code: safeCode(error) }));
  } catch (error) { return Promise.resolve({ code: safeCode(error) }); }
}

async function auditCreate(fixture, done) {
  const exact = await captureCode(() => fixture.coordinator.execute({ opId: IDS.create1,
    expectedRevision: 0, type: 'CREATE_CANDIDATE', keyId: IDS.key1 }, fixture.localAUTH));
  const changed = await captureCode(() => fixture.coordinator.execute({ opId: IDS.create1,
    expectedRevision: 0, type: 'CREATE_CANDIDATE', keyId: IDS.key2 }, fixture.localAUTH));
  const duplicateKey = await captureCode(() => fixture.coordinator.execute({ opId: IDS.create3,
    expectedRevision: 0, type: 'CREATE_CANDIDATE', keyId: IDS.key1 }, fixture.localAUTH));
  return { status: statusSummary(fixture.status()), exactCode: exact.code, changedRequestCode: changed.code,
    duplicateKeyCode: duplicateKey.code, expectedExactCode: done ? 'C07C_DONE' : 'C07C_RECOVERY_REQUIRED' };
}

async function auditCreate3Intent(fixture) {
  const status = fixture.status();
  const original = status.operations.find(item => item.opId === IDS.create3);
  if (!original) throw fixedError('C07C_CREATE3_INTENT_MISSING');
  const expectedRevision = original.request.expectedRevision;
  const exact = await captureCode(() => fixture.coordinator.execute({ opId: IDS.create3,
    expectedRevision, type: 'CREATE_CANDIDATE', keyId: IDS.key3 }, fixture.localAUTH));
  const changed = await captureCode(() => fixture.coordinator.execute({ opId: IDS.create3,
    expectedRevision, type: 'CREATE_CANDIDATE', keyId: IDS.key2 }, fixture.localAUTH));
  const duplicateKey = await captureCode(() => fixture.coordinator.execute({ opId: IDS.raceCreate,
    expectedRevision: status.head.modelRevision, type: 'CREATE_CANDIDATE', keyId: IDS.key3 }, fixture.localAUTH));
  const encrypt = await captureCode(() => fixture.coordinator.withMaterial({ opId: IDS.lostEncrypt2,
    expectedRevision: status.head.modelRevision, keyId: IDS.key2, usage: 'encrypt' }, fixture.localAUTH, () => {}));
  if (encrypt.code !== 'C07C_RECOVERY_REQUIRED' || fixture.providerCalls.borrow !== 0) {
    throw fixedError('C07C_ROTATION_HOLD_ENCRYPTION_FENCE_FAILED');
  }
  return { status: statusSummary(fixture.status()), exactCode: exact.code, changedRequestCode: changed.code,
    duplicateKeyCode: duplicateKey.code, expectedExactCode: 'C07C_RECOVERY_REQUIRED' };
}

async function auditRaceDone(fixture) {
  const exact = await captureCode(() => fixture.coordinator.execute({ opId: IDS.raceCreate,
    expectedRevision: 0, type: 'CREATE_CANDIDATE', keyId: IDS.key3 }, fixture.localAUTH));
  const changed = await captureCode(() => fixture.coordinator.execute({ opId: IDS.raceCreate,
    expectedRevision: 0, type: 'CREATE_CANDIDATE', keyId: IDS.key2 }, fixture.localAUTH));
  const duplicate = await captureCode(() => fixture.coordinator.execute({ opId: IDS.create3,
    expectedRevision: 0, type: 'CREATE_CANDIDATE', keyId: IDS.key3 }, fixture.localAUTH));
  return { status: statusSummary(fixture.status()), exactCode: exact.code, changedRequestCode: changed.code,
    duplicateKeyCode: duplicate.code, expectedExactCode: 'C07C_DONE' };
}

async function auditExport(fixture, done) {
  const exact = await captureCode(() => fixture.coordinator.execute({ opId: IDS.exportOp1,
    expectedRevision: 1, type: 'EXPORT_RECOVERY', keyId: IDS.key1, exportId: IDS.export1 }, fixture.localAUTH));
  const changed = await captureCode(() => fixture.coordinator.execute({ opId: IDS.exportOp1,
    expectedRevision: 1, type: 'EXPORT_RECOVERY', keyId: IDS.key1, exportId: IDS.export2 }, fixture.localAUTH));
  const status = fixture.status();
  return { status: statusSummary(status), exactCode: exact.code, changedRequestCode: changed.code,
    expectedExactCode: done ? 'C07C_DONE' : 'C07C_RECOVERY_REQUIRED' };
}

async function auditAck(fixture, alreadyDone) {
  const status = fixture.status();
  const priorAck = status.operations.find(item => item.opId === IDS.ack1);
  if (Boolean(priorAck) !== alreadyDone) throw fixedError('C07C_ACK_REPLAY_STATE_MISMATCH');
  const expectedRevision = priorAck ? priorAck.request.expectedRevision : status.head.modelRevision;
  const binding = findBinding(fixture, IDS.key1, IDS.export1);
  const result = await captureCode(() => fixture.coordinator.execute({ opId: IDS.ack1,
    expectedRevision, type: 'ACK_EXPORT', binding }, fixture.localAUTH));
  return { status: statusSummary(fixture.status()), code: result.code,
    expectedCode: 'C07C_DONE', wasAlreadyDone: alreadyDone };
}

async function auditLease(fixture) {
  const status = fixture.status();
  const unresolved = status.operations.find(item => item.request.opId === IDS.leaseCrash);
  const exact = await captureCode(() => fixture.coordinator.withMaterial({ opId: IDS.leaseCrash,
    expectedRevision: status.head.modelRevision, keyId: IDS.key2, usage: 'decrypt' }, fixture.localAUTH, () => {}));
  const sameKey = await captureCode(() => fixture.coordinator.withMaterial({ opId: IDS.conflict,
    expectedRevision: status.head.modelRevision, keyId: IDS.key2, usage: 'decrypt' }, fixture.localAUTH, () => {}));
  let consumerCalls = 0;
  const differentKey = await captureCode(() => fixture.coordinator.withMaterial({ opId: IDS.leaseRebase,
    expectedRevision: status.head.modelRevision, keyId: IDS.key1, usage: 'decrypt' }, fixture.localAUTH,
  () => { consumerCalls++; return 'not-retained'; }));
  const loss = await captureCode(() => fixture.coordinator.execute({ opId: IDS.lose2,
    expectedRevision: status.head.modelRevision, type: 'REPORT_LOST', keyId: IDS.key2 }, fixture.localAUTH));
  const activation = await captureCode(() => fixture.coordinator.execute({ opId: IDS.activate3,
    expectedRevision: status.head.modelRevision, type: 'ACTIVATE_CANDIDATE', keyId: IDS.key3 }, fixture.localAUTH));
  const after = fixture.status();
  return { status: statusSummary(after), heldLeasePhase: unresolved?.phase || null,
    exactCode: exact.code, sameKeyCode: sameKey.code, differentKeyCode: differentKey.code,
    lossCode: loss.code, activationCode: activation.code, consumerCalls,
    providerBorrowCalls: fixture.providerCalls.borrow };
}

async function runCommand(fixture, command) {
  switch (command) {
    case 'initialize': return { status: statusSummary(fixture.initialize()) };
    case 'status': return { status: statusSummary(fixture.status()) };
    case 'create-k1': return { receipt: receiptSummary(await execute(fixture, 'CREATE_CANDIDATE',
      { keyId: IDS.key1 }, IDS.create1)) };
    case 'export-k1': return { receipt: receiptSummary(await execute(fixture, 'EXPORT_RECOVERY',
      { keyId: IDS.key1, exportId: IDS.export1 }, IDS.exportOp1)) };
    case 'ack-k1': return { receipt: receiptSummary(await execute(fixture, 'ACK_EXPORT',
      { binding: findBinding(fixture, IDS.key1, IDS.export1) }, IDS.ack1)) };
    case 'activate-k1': return { receipt: receiptSummary(await execute(fixture, 'ACTIVATE_CANDIDATE',
      { keyId: IDS.key1 }, IDS.activate1)) };
    case 'archive-k1': {
      const archive = await createTinyArchive(fixture, IDS.key1, IDS.archive);
      return { archive: { size: archive.size, sha256: archive.sha256, plaintextSha256: archive.expectedConfigSha256 } };
    }
    case 'create-k2': return { receipt: receiptSummary(await execute(fixture, 'CREATE_CANDIDATE',
      { keyId: IDS.key2 }, IDS.create2)) };
    case 'export-k2': return { receipt: receiptSummary(await execute(fixture, 'EXPORT_RECOVERY',
      { keyId: IDS.key2, exportId: IDS.export2 }, IDS.exportOp2)) };
    case 'ack-k2': return { receipt: receiptSummary(await execute(fixture, 'ACK_EXPORT',
      { binding: findBinding(fixture, IDS.key2, IDS.export2) }, IDS.ack2)) };
    case 'activate-k2': return { receipt: receiptSummary(await execute(fixture, 'ACTIVATE_CANDIDATE',
      { keyId: IDS.key2 }, IDS.activate2)) };
    case 'decrypt-k1': return { archiveCheck: await verifyTinyArchive(fixture, IDS.key1, IDS.decrypt) };
    case 'replay-decrypt-k1': {
      let consumerCalls = 0;
      const status = fixture.status();
      const value = await fixture.coordinator.withMaterial({ opId: IDS.decrypt,
        expectedRevision: status.head.modelRevision, keyId: IDS.key1, usage: 'decrypt' }, fixture.localAUTH,
      () => { consumerCalls++; });
      return { noConsumerValue: value === undefined, consumerCalls };
    }
    case 'lose-k2': {
      const receipt = await execute(fixture, 'REPORT_LOST', { keyId: IDS.key2 }, IDS.lose2);
      const status = fixture.status();
      const decryptOnlyEncrypt = await captureCode(() => fixture.coordinator.withMaterial({
        opId: IDS.lostEncrypt1, expectedRevision: status.head.modelRevision,
        keyId: IDS.key1, usage: 'encrypt' }, fixture.localAUTH, () => {}));
      const retiredEncrypt = await captureCode(() => fixture.coordinator.withMaterial({
        opId: IDS.lostEncrypt2, expectedRevision: status.head.modelRevision,
        keyId: IDS.key2, usage: 'encrypt' }, fixture.localAUTH, () => {}));
      if (decryptOnlyEncrypt.code !== 'C07C_INVALID_TRANSITION' ||
          retiredEncrypt.code !== 'C07C_INVALID_TRANSITION' || fixture.providerCalls.borrow !== 0) {
        throw fixedError('C07C_ACTIVE_KEY_FALLBACK_DETECTED');
      }
      return { receipt: receiptSummary(receipt) };
    }
    case 'create-k3': return { receipt: receiptSummary(await execute(fixture, 'CREATE_CANDIDATE',
      { keyId: IDS.key3 }, IDS.create3)) };
    case 'export-k3': return { receipt: receiptSummary(await execute(fixture, 'EXPORT_RECOVERY',
      { keyId: IDS.key3, exportId: IDS.export3 }, IDS.exportOp3)) };
    case 'ack-k3': return { receipt: receiptSummary(await execute(fixture, 'ACK_EXPORT',
      { binding: findBinding(fixture, IDS.key3, IDS.export3) }, IDS.ack3)) };
    case 'activate-k3': return { receipt: receiptSummary(await execute(fixture, 'ACTIVATE_CANDIDATE',
      { keyId: IDS.key3 }, IDS.activate3)) };
    case 'lease-read-k1': {
      const status = fixture.status();
      await fixture.coordinator.withMaterial({ opId: IDS.leaseCrash, expectedRevision: status.head.modelRevision,
        keyId: IDS.key1, usage: 'decrypt' }, fixture.localAUTH, () => {});
      return { status: statusSummary(fixture.status()) };
    }
    case 'lease-read-k2': {
      const status = fixture.status();
      await fixture.coordinator.withMaterial({ opId: IDS.leaseCrash, expectedRevision: status.head.modelRevision,
        keyId: IDS.key2, usage: 'decrypt' }, fixture.localAUTH, () => {});
      return { status: statusSummary(fixture.status()) };
    }
    case 'lease-rebase-k1': {
      const status = fixture.status();
      await fixture.coordinator.withMaterial({ opId: IDS.leaseRebase, expectedRevision: status.head.modelRevision,
        keyId: IDS.key1, usage: 'decrypt' }, fixture.localAUTH, () => {});
      return { status: statusSummary(fixture.status()) };
    }
    case 'race-create': return { receipt: receiptSummary(await execute(fixture, 'CREATE_CANDIDATE',
      { keyId: IDS.key3 }, IDS.raceCreate)) };
    case 'audit-create-intent': return auditCreate(fixture, false);
    case 'audit-create-done': return auditCreate(fixture, true);
    case 'audit-create3-intent': return auditCreate3Intent(fixture);
    case 'audit-race-done': return auditRaceDone(fixture);
    case 'audit-export-bound': return auditExport(fixture, false);
    case 'audit-export-done': return auditExport(fixture, true);
    case 'audit-ack-before': return auditAck(fixture, false);
    case 'audit-ack-after': return auditAck(fixture, true);
    case 'audit-lease': return auditLease(fixture);
    default: throw fixedError('C07C_WORKER_COMMAND_INVALID');
  }
}

function writeFrame(value) {
  const data = Buffer.from(`${JSON.stringify(value)}\n`, 'utf8');
  if (data.length > 4096) throw fixedError('C07C_WORKER_FRAME_TOO_LARGE');
  fs.writeSync(1, data);
}

function createResultFrame(command, fixture, result, failureCode, finalStatus) {
  return { version: 1, type: 'result', command, ok: failureCode === null,
    code: failureCode, result: result === undefined ? null : result, status: failureCode === null ? finalStatus : null,
    providerCalls: fixture ? { ...fixture.providerCalls } : null,
    providerSuccesses: fixture ? { ...fixture.providerSuccesses } : null,
    closeSucceeded: fixture?.closed === true };
}

async function main(argv = process.argv, env = process.env) {
  let fixture;
  let command = 'invalid';
  let result;
  let finalStatus = null;
  let failureCode = null;
  try {
    if (argv.length !== 3 || !COMMANDS.has(argv[2])) throw fixedError('C07C_WORKER_COMMAND_INVALID');
    command = argv[2];
    const admission = validateEnvironment(env);
    const pause = makeBarrier(admission.barriers, () => fixture && ({
      providerCalls: { ...fixture.providerCalls }, providerSuccesses: { ...fixture.providerSuccesses }
    }));
    fixture = openIntegrationFixture(admission.caseRoot, { nativeBinding: admission.nativeBinding,
      allowDefaultBinding: admission.nativeBinding === undefined,
      databaseHooks: databaseHooks(pause), providerHooks: providerHooks(pause) });
    result = await runCommand(fixture, command);
    finalStatus = statusSummary(fixture.status());
  } catch (error) {
    failureCode = safeCode(error);
  }
  if (fixture && !fixture.closed) {
    try { fixture.close(); }
    catch { failureCode = 'C07C_WORKER_CLOSE_FAILED'; }
  }
  const frame = createResultFrame(command, fixture, result, failureCode, finalStatus);
  try { writeFrame(frame); }
  catch { process.exitCode = 1; return; }
  if (failureCode) process.exitCode = 1;
}

if (require.main === module) main();

module.exports = Object.freeze({ COMMANDS, BARRIERS, safeCode, validateEnvironment, makeBarrier,
  databaseHooks, providerHooks, statusSummary, receiptSummary, execute, findBinding, captureCode,
  auditAck, auditLease, auditCreate3Intent, auditRaceDone, createResultFrame,
  runCommand, writeFrame, main });
