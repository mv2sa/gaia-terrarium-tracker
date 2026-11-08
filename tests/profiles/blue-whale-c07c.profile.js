'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const {
  IDS, fixedError, validatePrivateDirectory, validateNativeBinding, createCaseRoot,
  prepareCaseRoot, cleanupCaseRoot
} = require('../helpers/backup-key-lifecycle-integration-fixtures');
const {
  MAX_CHILD_MS, runOwnedWorker, launchOwnedWorker, nextFrame, writeRelease,
  awaitFinalFrame, killOwnedWorker, disposeWorker
} = require('../helpers/backup-key-lifecycle-profile-supervisor');

const TOTAL_PROFILE_MS = 180000;
const REPORT_NAME = 'c07c-profile-report.json';
const SOURCE_PATHS = Object.freeze([
  'lib/backup-key-lifecycle-store.js', 'lib/backup-key-lifecycle-coordinator.js',
  'lib/backup-key-lifecycle-coordinator-operations.js', 'lib/backup-key-lifecycle-coordinator-leases.js',
  'lib/backup-key-lifecycle-model.js', 'lib/backup-key-material.js', 'lib/backup-export.js',
  'lib/backup-encrypted-zip.js', 'lib/restore-encrypted-dataset.js',
  'tests/backup-key-material-integration.test.js', 'tests/backup-key-lifecycle-integration.test.js',
  'tests/helpers/backup-key-lifecycle-integration-fixtures.js', 'tests/helpers/backup-key-lifecycle-worker.js',
  'tests/helpers/backup-key-lifecycle-store-concurrency.js',
  'tests/helpers/backup-key-lifecycle-profile-supervisor.js', 'tests/blue-whale-c07c-profile.test.js',
  'tests/profiles/blue-whale-c07c.profile.js'
]);

function parseArgs(argv) {
  if (!Array.isArray(argv)) throw fixedError('C07C_PROFILE_ARGUMENTS_INVALID');
  const parsed = { fixtureRoot: null, nativeBinding: undefined };
  for (let index = 0; index < argv.length; index += 2) {
    const option = argv[index], value = argv[index + 1];
    if ((option !== '--fixture-root' && option !== '--native-binding') || !value || value.startsWith('--')) {
      throw fixedError('C07C_PROFILE_ARGUMENTS_INVALID');
    }
    const key = option === '--fixture-root' ? 'fixtureRoot' : 'nativeBinding';
    if (parsed[key] !== null && parsed[key] !== undefined) throw fixedError('C07C_PROFILE_ARGUMENTS_INVALID');
    parsed[key] = value;
  }
  if (!parsed.fixtureRoot) throw fixedError('C07C_PROFILE_FIXTURE_ROOT_REQUIRED');
  return Object.freeze(parsed);
}

function validateAdmission(parsed) {
  const fixtureRoot = validatePrivateDirectory(parsed.fixtureRoot);
  const reportRoot = validatePrivateDirectory(path.dirname(fixtureRoot));
  if (fs.readdirSync(fixtureRoot).length !== 0) throw fixedError('C07C_PROFILE_FIXTURE_ROOT_NOT_EMPTY');
  const reportPath = availableReportPath(reportRoot);
  const nativeBinding = validateNativeBinding(parsed.nativeBinding, { optional: true });
  return Object.freeze({ fixtureRoot, reportRoot, reportPath, nativeBinding });
}

function availableReportPath(reportRoot) {
  const preferred = path.join(reportRoot, REPORT_NAME);
  if (!fs.existsSync(preferred)) return preferred;
  for (let attempt = 0; attempt < 8; attempt++) {
    const candidate = path.join(reportRoot,
      `c07c-profile-report-${crypto.randomBytes(8).toString('hex')}.json`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  throw fixedError('C07C_PROFILE_REPORT_NAMESPACE_EXHAUSTED');
}

function profileError(error) {
  const code = error?.code;
  return typeof code === 'string' && /^C07C_PROFILE_[A-Z0-9_]+$/.test(code)
    ? code : 'C07C_PROFILE_FAILED';
}

function requireCondition(condition, code) {
  if (!condition) throw fixedError(`C07C_PROFILE_${code}`);
}

function deferred() {
  let resolve;
  const promise = new Promise(resolvePromise => { resolve = resolvePromise; });
  return { promise, resolve };
}

async function waitWithinProfile(ctx, promise) {
  const remaining = Math.floor(ctx.deadline - performance.now());
  if (remaining < 1) throw fixedError('C07C_PROFILE_TOTAL_TIMEOUT');
  let timer;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(fixedError('C07C_PROFILE_TOTAL_TIMEOUT')), remaining);
  });
  try { return await Promise.race([promise, timeout]); }
  finally { clearTimeout(timer); }
}

async function runOwnedCase(ctx, label, action) {
  const caseRoot = createCaseRoot(ctx.fixtureRoot, `case-${label}`);
  const row = { caseId: path.basename(caseRoot), name: label, passed: false, cleanupComplete: false, workers: [] };
  ctx.cases.push(row);
  const previous = ctx.currentCase;
  ctx.currentCase = row;
  try {
    prepareCaseRoot(caseRoot);
    const result = await action(caseRoot);
    requireCondition(performance.now() < ctx.deadline, 'TOTAL_TIMEOUT');
    cleanupCaseRoot(caseRoot, ctx.fixtureRoot, true);
    row.passed = true;
    row.cleanupComplete = true;
    if (result !== undefined) row.result = result;
    return result;
  } catch (error) {
    row.code = profileError(error);
    ctx.retainedCases.push(row.caseId);
    throw fixedError(row.code);
  } finally { ctx.currentCase = previous; }
}

function makeProfileContext(admission, options = {}) {
  return { ...admission, deadline: performance.now() + (options.totalTimeoutMs || TOTAL_PROFILE_MS),
    spawnImpl: options.spawnImpl, cases: [], retainedCases: [], currentCase: null };
}

function sourceHashes() {
  const hashes = {};
  for (const file of SOURCE_PATHS) {
    const bytes = fs.readFileSync(path.resolve(__dirname, '../..', file));
    hashes[file] = crypto.createHash('sha256').update(bytes).digest('hex');
  }
  return hashes;
}

function workerOptions(ctx, caseRoot, options = {}) {
  const remaining = Math.floor(ctx.deadline - performance.now());
  requireCondition(remaining > 0, 'TOTAL_TIMEOUT');
  return { fixtureRoot: ctx.fixtureRoot, caseRoot, nativeBinding: ctx.nativeBinding,
    childTimeoutMs: Math.min(MAX_CHILD_MS, remaining), overallDeadline: ctx.deadline,
    ...(ctx.spawnImpl ? { spawnImpl: ctx.spawnImpl } : {}), ...options };
}

async function runStep(ctx, caseRoot, command) {
  const outcome = await runOwnedWorker(command, workerOptions(ctx, caseRoot));
  requireCondition(outcome.kind === 'completed' && outcome.frame.ok === true &&
    outcome.frame.closeSucceeded === true && outcome.close.code === 0 && outcome.close.signal === null,
  'WORKER_FAILED');
  ctx.currentCase.workers.push({ command, elapsedMs: outcome.elapsedMs,
    providerCalls: outcome.frame.providerCalls, providerSuccesses: outcome.frame.providerSuccesses,
    status: outcome.frame.status, result: outcome.frame.result, closeCode: outcome.close.code });
  return outcome.frame;
}

async function runCrash(ctx, caseRoot, command, barrierName) {
  const outcome = await runOwnedWorker(command, workerOptions(ctx, caseRoot, {
    barriers: [barrierName], onBarrier: name => name === barrierName ? 'kill' : 'invalid'
  }));
  requireCondition(outcome.kind === 'crashed' && outcome.barrier === barrierName &&
    outcome.close.signal === 'SIGKILL', 'CRASH_BARRIER_INVALID');
  ctx.currentCase.workers.push({ command, elapsedMs: outcome.elapsedMs, crashBarrier: barrierName,
    providerCalls: outcome.barrierFrame.providerCalls, providerSuccesses: outcome.barrierFrame.providerSuccesses,
    closeSignal: outcome.close.signal });
  return outcome;
}

function expectCalls(frame, calls, successes = calls) {
  for (const name of ['create', 'describe', 'publish', 'borrow']) {
    requireCondition(frame.providerCalls[name] === (calls[name] || 0), 'PROVIDER_CALL_COUNT_MISMATCH');
    requireCondition(frame.providerSuccesses[name] === (successes[name] || 0), 'PROVIDER_SUCCESS_COUNT_MISMATCH');
  }
}

function expectAudit(frame, { done, type, status }) {
  const result = frame.result;
  requireCondition(result.exactCode === (done ? 'C07C_DONE' : 'C07C_RECOVERY_REQUIRED'), 'EXACT_REPLAY_MISMATCH');
  requireCondition(result.changedRequestCode === 'C07C_CONFLICT', 'CHANGED_REQUEST_NOT_CONFLICT');
  if (result.duplicateKeyCode !== undefined) requireCondition(result.duplicateKeyCode === 'C07C_CONFLICT',
    'DUPLICATE_KEY_NOT_CONFLICT');
  const pendingPhase = type === 'EXPORT_RECOVERY' ? 'EXPORT_BOUND' : 'INTENT';
  const pending = result.status.pending.some(item => item.type === type && item.phase === pendingPhase);
  requireCondition(pending === !done && result.status.recoveryRequired === !done, 'PERSISTED_FENCE_MISMATCH');
  if (status) requireCondition(result.status.exportStatuses.includes(status), 'EXPORT_STATE_MISMATCH');
  expectCalls(frame, { create: 0, describe: 0, publish: 0, borrow: 0 });
}

function fileCount(directory) {
  const leaves = fs.readdirSync(directory);
  for (const leaf of leaves) {
    const stat = fs.lstatSync(path.join(directory, leaf));
    requireCondition(stat.isFile() && !stat.isSymbolicLink() && stat.uid === process.getuid() &&
      (stat.mode & 0o777) === 0o600 && stat.nlink === 1, 'PRIVATE_FILE_INVENTORY_INVALID');
  }
  return leaves.length;
}

async function setupCandidateK1(ctx, caseRoot) {
  const init = await runStep(ctx, caseRoot, 'initialize');
  requireCondition(init.status.modelRevision === 0 && init.status.runtimeEnabled === false, 'EMPTY_INIT_INVALID');
  const created = await runStep(ctx, caseRoot, 'create-k1');
  requireCondition(created.result.receipt.code === 'C07C_DONE', 'K1_CREATE_FAILED');
  expectCalls(created, { create: 1 }, { create: 1 });
}

async function setupPublishedK1(ctx, caseRoot) {
  await setupCandidateK1(ctx, caseRoot);
  const exported = await runStep(ctx, caseRoot, 'export-k1');
  requireCondition(exported.result.receipt.code === 'C07C_DONE', 'K1_EXPORT_FAILED');
  expectCalls(exported, { describe: 1, publish: 1 }, { describe: 1, publish: 1 });
}

async function setupActiveK1(ctx, caseRoot, withArchive = false) {
  await setupPublishedK1(ctx, caseRoot);
  const ack = await runStep(ctx, caseRoot, 'ack-k1');
  const activate = await runStep(ctx, caseRoot, 'activate-k1');
  requireCondition(ack.result.receipt.code === 'C07C_DONE' && activate.result.receipt.code === 'C07C_DONE',
    'K1_ACTIVATION_FAILED');
  if (withArchive) {
    const archive = await runStep(ctx, caseRoot, 'archive-k1');
    requireCondition(archive.result.archive.size > 0 && /^[0-9a-f]{64}$/.test(archive.result.archive.sha256),
      'C06_ARCHIVE_CREATION_FAILED');
    expectCalls(archive, { borrow: 1 }, { borrow: 1 });
  }
}

async function rotateToK2(ctx, caseRoot) {
  for (const command of ['create-k2', 'export-k2', 'ack-k2', 'activate-k2']) {
    const frame = await runStep(ctx, caseRoot, command);
    if (command === 'create-k2') expectCalls(frame, { create: 1 }, { create: 1 });
    if (command === 'export-k2') expectCalls(frame, { describe: 1, publish: 1 }, { describe: 1, publish: 1 });
    if (command === 'activate-k2') requireCondition(frame.result.receipt.code === 'C07C_DONE', 'K2_ROTATION_FAILED');
  }
}

async function setupActiveK1K2(ctx, caseRoot, withArchive = false, pendingK3 = false) {
  await setupActiveK1(ctx, caseRoot, withArchive);
  await rotateToK2(ctx, caseRoot);
  if (pendingK3) {
    for (const command of ['create-k3', 'export-k3', 'ack-k3']) await runStep(ctx, caseRoot, command);
  }
}

async function runMainLifecycle(ctx) {
  return runOwnedCase(ctx, 'lifecycle', async caseRoot => {
    await setupActiveK1(ctx, caseRoot, true);
    const restart = await runStep(ctx, caseRoot, 'status');
    requireCondition(restart.status.roles.join(',') === 'active' && restart.status.runtimeEnabled === false,
      'K1_RESTART_STATE_INVALID');
    await rotateToK2(ctx, caseRoot);
    const rotated = await runStep(ctx, caseRoot, 'status');
    requireCondition(rotated.status.roles.join(',') === 'decrypt-only,active', 'K2_ROTATION_STATE_INVALID');
    const createReplay = await runStep(ctx, caseRoot, 'audit-create-done');
    requireCondition(createReplay.result.exactCode === 'C07C_DONE', 'CREATE_TERMINAL_REPLAY_FAILED');
    expectCalls(createReplay, { create: 0, describe: 0, publish: 0, borrow: 0 });
    const exportReplay = await runStep(ctx, caseRoot, 'audit-export-done');
    requireCondition(exportReplay.result.exactCode === 'C07C_DONE', 'EXPORT_TERMINAL_REPLAY_FAILED');
    expectCalls(exportReplay, { create: 0, describe: 0, publish: 0, borrow: 0 });
    const decrypted = await runStep(ctx, caseRoot, 'decrypt-k1');
    requireCondition(decrypted.result.archiveCheck.verified && decrypted.result.archiveCheck.actualKeyBytesAbsent &&
      decrypted.result.archiveCheck.publicInventoryCanariesPresent && decrypted.result.archiveCheck.privateInventoryExcluded &&
      decrypted.result.archiveCheck.lifecycleDatabasePresent && decrypted.result.archiveCheck.quarantineEmpty &&
      decrypted.result.archiveCheck.protectedKeyCount === 2 &&
      decrypted.result.archiveCheck.recoveryArtifactCount === 2 &&
      decrypted.result.archiveCheck.plaintextSha256 === crypto.createHash('sha256')
        .update(Buffer.from('{"temperature":23.5,"fixture":"blue-whale-c07c"}', 'utf8')).digest('hex'),
    'K1_ARCHIVE_FIDELITY_FAILED');
    const replayDecrypt = await runStep(ctx, caseRoot, 'replay-decrypt-k1');
    requireCondition(replayDecrypt.result.noConsumerValue && replayDecrypt.result.consumerCalls === 0,
      'LEASE_REPLAY_REPEATED_CONSUMER');
    expectCalls(replayDecrypt, { create: 0, describe: 0, publish: 0, borrow: 0 });
    const loss = await runStep(ctx, caseRoot, 'lose-k2');
    requireCondition(loss.result.receipt.code === 'C07C_DONE' &&
      loss.status.roles.join(',') === 'decrypt-only,retired' && loss.status.runtimeEnabled === false,
    'ACTIVE_KEY_LOSS_FALLBACK_INVALID');
    return { finalRoles: loss.status.roles, archiveSha256: decrypted.result.archiveCheck.sha256,
      plaintextSha256: decrypted.result.archiveCheck.plaintextSha256 };
  });
}

async function runCreateCrash(ctx, label, barrier, expectDone, expectedProviderCalls) {
  return runOwnedCase(ctx, label, async caseRoot => {
    await runStep(ctx, caseRoot, 'initialize');
    const crash = await runCrash(ctx, caseRoot, 'create-k1', barrier);
    expectCalls(crash.barrierFrame, expectedProviderCalls.calls, expectedProviderCalls.successes);
    const keyFiles = fileCount(path.join(caseRoot, 'notes', 'auth', 'backup-keys'));
    requireCondition(keyFiles === expectedProviderCalls.keyFiles, 'CREATE_KEY_FILE_COUNT_MISMATCH');
    const auditCommand = expectDone ? 'audit-create-done' : 'audit-create-intent';
    let last;
    for (let index = 0; index < 2; index++) {
      last = await runStep(ctx, caseRoot, auditCommand);
      expectAudit(last, { done: expectDone, type: 'CREATE_CANDIDATE' });
    }
    return { verifiedFreshProcesses: 2, keyFileCount: keyFiles, terminalDone: expectDone };
  });
}

async function runExportCrash(ctx, label, barrier, expectDone, expectedProviderCalls, expectedRecoveryFiles) {
  return runOwnedCase(ctx, label, async caseRoot => {
    await setupCandidateK1(ctx, caseRoot);
    const crash = await runCrash(ctx, caseRoot, 'export-k1', barrier);
    expectCalls(crash.barrierFrame, expectedProviderCalls.calls, expectedProviderCalls.successes);
    const recoveryFiles = fileCount(path.join(caseRoot, 'recovery'));
    requireCondition(recoveryFiles === expectedRecoveryFiles, 'RECOVERY_FILE_COUNT_MISMATCH');
    const auditCommand = expectDone ? 'audit-export-done' : 'audit-export-bound';
    let last;
    for (let index = 0; index < 2; index++) {
      last = await runStep(ctx, caseRoot, auditCommand);
      expectAudit(last, { done: expectDone, type: 'EXPORT_RECOVERY',
        status: expectDone ? 'published' : 'pending' });
    }
    return { verifiedFreshProcesses: 2, recoveryFileCount: recoveryFiles, terminalDone: expectDone };
  });
}

async function runAckCrash(ctx, label, barrier, afterCommit) {
  return runOwnedCase(ctx, label, async caseRoot => {
    await setupPublishedK1(ctx, caseRoot);
    const before = await runCrash(ctx, caseRoot, 'ack-k1', barrier);
    expectCalls(before.barrierFrame, { create: 0, describe: 0, publish: 0, borrow: 0 });
    const firstStatus = await runStep(ctx, caseRoot, 'status');
    requireCondition(firstStatus.status.modelRevision === (afterCommit ? 4 : 3) &&
      firstStatus.status.exportStatuses.join(',') === (afterCommit ? 'acknowledged' : 'published'),
    'ACK_ATOMIC_BOUNDARY_INVALID');
    const firstAudit = await runStep(ctx, caseRoot, afterCommit ? 'audit-ack-after' : 'audit-ack-before');
    requireCondition(firstAudit.result.code === 'C07C_DONE', 'ACK_REPLAY_OR_COMPLETION_FAILED');
    const secondAudit = await runStep(ctx, caseRoot, 'audit-ack-after');
    requireCondition(secondAudit.result.code === 'C07C_DONE' && secondAudit.result.wasAlreadyDone,
      'ACK_TERMINAL_REPLAY_FAILED');
    expectCalls(firstAudit, { create: 0, describe: 0, publish: 0, borrow: 0 });
    expectCalls(secondAudit, { create: 0, describe: 0, publish: 0, borrow: 0 });
    return { beforeCommit: !afterCommit, afterCommit, freshReplayCode: secondAudit.result.code };
  });
}

async function setupLeaseCase(ctx, caseRoot) {
  await setupActiveK1K2(ctx, caseRoot, true, true);
}

async function runLeaseCrash(ctx, label, barrier) {
  return runOwnedCase(ctx, label, async caseRoot => {
    await setupLeaseCase(ctx, caseRoot);
    const crash = await runCrash(ctx, caseRoot, 'lease-read-k2', barrier);
    requireCondition(crash.barrierFrame.providerCalls.borrow === 1, 'LEASE_PROVIDER_CALL_COUNT_INVALID');
    requireCondition(crash.barrierFrame.providerSuccesses.borrow ===
      (barrier === 'after-key-material-release' ? 1 : 0), 'LEASE_RELEASE_BOUNDARY_INVALID');
    let lastAudit;
    for (let index = 0; index < 2; index++) {
      lastAudit = await runStep(ctx, caseRoot, 'audit-lease');
      requireCondition(lastAudit.result.heldLeasePhase === 'INTENT' &&
        lastAudit.result.exactCode === 'C07C_RECOVERY_REQUIRED' &&
        lastAudit.result.sameKeyCode === 'C07C_RECOVERY_REQUIRED' &&
        lastAudit.result.differentKeyCode === 'C07C_DONE' &&
        lastAudit.result.lossCode === 'C07C_RECOVERY_REQUIRED' &&
        lastAudit.result.activationCode === 'C07C_RECOVERY_REQUIRED', 'LEASE_FENCE_OR_R2_INVALID');
      requireCondition(lastAudit.result.consumerCalls === (index === 0 ? 1 : 0), 'LEASE_CONSUMER_REPLAY_INVALID');
      expectCalls(lastAudit, { create: 0, describe: 0, publish: 0,
        borrow: index === 0 ? 1 : 0 });
    }
    const recovery = await runStep(ctx, caseRoot, 'decrypt-k1');
    requireCondition(recovery.result.archiveCheck.verified && recovery.result.archiveCheck.actualKeyBytesAbsent &&
      recovery.result.archiveCheck.privateInventoryExcluded && recovery.status.recoveryRequired,
    'HELD_LEASE_HISTORICAL_ARCHIVE_RECOVERY_FAILED');
    return { verifiedFreshProcesses: 2, historicalDecryptAllowed: true,
      holdPreserved: recovery.status.pending.some(item => item.type === 'LEASE_DECRYPT' && item.phase === 'INTENT') };
  });
}

async function runRotationHold(ctx) {
  return runOwnedCase(ctx, 'rotation-hold', async caseRoot => {
    await setupActiveK1K2(ctx, caseRoot, true, false);
    const crash = await runCrash(ctx, caseRoot, 'create-k3', 'after-create-generated-key');
    expectCalls(crash.barrierFrame, { create: 1 }, { create: 1 });
    requireCondition(fileCount(path.join(caseRoot, 'notes', 'auth', 'backup-keys')) === 3,
      'ROTATION_KEY_PUBLICATION_NOT_SETTLED');
    let audit;
    for (let index = 0; index < 2; index++) {
      audit = await runStep(ctx, caseRoot, 'audit-create3-intent');
      expectAudit(audit, { done: false, type: 'CREATE_CANDIDATE' });
      requireCondition(audit.status.roles.join(',') === 'decrypt-only,active' &&
        audit.status.recoveryRequired, 'ROTATION_HOLD_STATE_INVALID');
    }
    const recovery = await runStep(ctx, caseRoot, 'decrypt-k1');
    requireCondition(recovery.result.archiveCheck.verified && recovery.status.recoveryRequired,
      'ROTATION_HOLD_OLD_ARCHIVE_REFUSED');
    return { verifiedFreshProcesses: 2, oldArchiveRecoveryAllowed: true,
      retainedFence: recovery.status.pending.some(item => item.type === 'CREATE_CANDIDATE' && item.phase === 'INTENT') };
  });
}

async function runClaimRace(ctx) {
  return runOwnedCase(ctx, 'claim-race', async caseRoot => {
    await runStep(ctx, caseRoot, 'initialize');
    const bothRead = deferred();
    const providerReached = deferred();
    const releaseProvider = deferred();
    let readCount = 0;
    let providerBarrierCount = 0;
    let owner = null;
    const outcomes = {};
    const options = workerOptions(ctx, caseRoot, { barriers: ['after-read-commit-2', 'before-create-generated-key'] });
    const handleBarrier = label => async name => {
      if (name === 'after-read-commit-2') {
        readCount++;
        if (readCount === 2) bothRead.resolve(true);
        if (await waitWithinProfile(ctx, bothRead.promise) !== true) throw fixedError('C07C_PROFILE_RACE_ABORTED');
        return 'continue';
      }
      if (name === 'before-create-generated-key' && owner === null) {
        providerBarrierCount++;
        owner = label;
        providerReached.resolve();
        if (await waitWithinProfile(ctx, releaseProvider.promise) !== true) throw fixedError('C07C_PROFILE_RACE_ABORTED');
        return 'continue';
      }
      throw fixedError('C07C_PROFILE_RACE_BARRIER_INVALID');
    };
    const launch = label => runOwnedWorker('race-create', { ...options, onBarrier: handleBarrier(label) })
      .then(value => { outcomes[label] = value; return value; }, error => {
        outcomes[label] = { kind: 'failed', code: profileError(error) };
        return outcomes[label];
      });
    const first = launch('first'), second = launch('second');
    try {
      await waitWithinProfile(ctx, bothRead.promise);
      await waitWithinProfile(ctx, providerReached.promise);
      const loserName = owner === 'first' ? 'second' : 'first';
      const loser = await waitWithinProfile(ctx, loserName === 'first' ? first : second);
      requireCondition(loser.kind === 'completed' && loser.frame.ok === false &&
        loser.frame.code === 'C07C_RECOVERY_REQUIRED' && loser.frame.providerCalls.create === 0,
      'CLAIM_RACE_LOSER_INVALID');
      releaseProvider.resolve(true);
      const winner = await waitWithinProfile(ctx, owner === 'first' ? first : second);
      requireCondition(winner.kind === 'completed' && winner.frame.ok === true &&
        winner.frame.result.receipt.code === 'C07C_DONE' && winner.frame.providerCalls.create === 1 &&
        winner.frame.providerSuccesses.create === 1, 'CLAIM_RACE_WINNER_INVALID');
      for (const [label, outcome] of Object.entries(outcomes)) {
      if (outcome.kind === 'completed') ctx.currentCase.workers.push({ command: 'race-create', label,
          elapsedMs: outcome.elapsedMs, barriers: outcome.barriers,
          closeCode: outcome.close.code, closeSignal: outcome.close.signal,
          providerCalls: outcome.frame.providerCalls, providerSuccesses: outcome.frame.providerSuccesses,
          resultCode: outcome.frame.code || outcome.frame.result?.receipt?.code || null });
      }
    } catch (error) {
      bothRead.resolve(false);
      releaseProvider.resolve(false);
      await Promise.all([first, second]);
      throw fixedError(profileError(error));
    }
    const winner = outcomes[owner];
    const loser = outcomes[owner === 'first' ? 'second' : 'first'];
    requireCondition(readCount === 2 && providerBarrierCount === 1, 'CLAIM_RACE_BARRIER_COUNT_INVALID');
    const replay = await runStep(ctx, caseRoot, 'audit-race-done');
    requireCondition(replay.result.exactCode === 'C07C_DONE' &&
      replay.result.changedRequestCode === 'C07C_CONFLICT' && replay.result.duplicateKeyCode === 'C07C_CONFLICT',
    'CLAIM_RACE_REPLAY_INVALID');
    expectCalls(replay, { create: 0, describe: 0, publish: 0, borrow: 0 });
    return { twoProcesses: true, initialReadsBeforeClaim: readCount, providerEntryBarriers: providerBarrierCount,
      oneProviderCall: true, loserCode: loser.frame.code,
      winnerCode: winner.frame.result.receipt.code };
  });
}

function journalMetadata(caseRoot) {
  const file = path.join(caseRoot, 'notes', 'auth', 'backup-lifecycle', 'lifecycle.sqlite-journal');
  try {
    const stat = fs.lstatSync(file);
    const valid = stat.isFile() && !stat.isSymbolicLink() && stat.uid === process.getuid() &&
      (stat.mode & 0o777) === 0o600 && stat.nlink === 1 && stat.size > 0;
    requireCondition(valid, 'SQLITE_JOURNAL_NOT_PRIVATE');
    return { present: true, bytes: stat.size, mode: stat.mode & 0o777 };
  } catch (error) {
    if (error.code === 'ENOENT') return { present: false, bytes: 0, mode: null };
    if (error.code?.startsWith('C07C_PROFILE_')) throw error;
    throw fixedError('C07C_PROFILE_JOURNAL_STAT_FAILED');
  }
}

async function nextProfileFrame(worker, ctx) {
  const remaining = Math.floor(ctx.deadline - performance.now());
  if (remaining < 1) throw fixedError('C07C_PROFILE_TOTAL_TIMEOUT');
  return nextFrame(worker, { childTimeoutMs: MAX_CHILD_MS, overallDeadline: ctx.deadline });
}

async function runR1JournalRace(ctx) {
  return runOwnedCase(ctx, 'r1-journal-race', async caseRoot => {
    await setupActiveK1K2(ctx, caseRoot, false, false);
    const leaseWorker = launchOwnedWorker('lease-rebase-k1', workerOptions(ctx, caseRoot, {
      barriers: ['after-material-use-before-release', 'after-read-commit-3']
    }));
    let writerWorker;
    try {
      const leaseHeld = await nextProfileFrame(leaseWorker, ctx);
      requireCondition(leaseHeld.type === 'barrier' && leaseHeld.name === 'after-material-use-before-release' &&
        leaseHeld.providerCalls.borrow === 1, 'R1_LEASE_BARRIER_INVALID');
      writerWorker = launchOwnedWorker('create-k3', workerOptions(ctx, caseRoot,
        { barriers: ['before-write-commit-2'] }));
      const writerHeld = await nextProfileFrame(writerWorker, ctx);
      requireCondition(writerHeld.type === 'barrier' && writerHeld.name === 'before-write-commit-2' &&
        writerHeld.providerSuccesses.create === 1, 'R1_WRITER_BARRIER_INVALID');
      const journalAtWriter = journalMetadata(caseRoot);
      requireCondition(journalAtWriter.present, 'R1_VALID_JOURNAL_NOT_OBSERVED');

      await writeRelease(leaseWorker);
      const leaseRead = await nextProfileFrame(leaseWorker, ctx);
      requireCondition(leaseRead.type === 'barrier' && leaseRead.name === 'after-read-commit-3' &&
        leaseRead.providerSuccesses.borrow === 1, 'R1_READ_DURING_JOURNAL_FAILED');
      const journalAtRead = journalMetadata(caseRoot);
      requireCondition(journalAtRead.present, 'R1_JOURNAL_DISAPPEARED_BEFORE_READ');

      await writeRelease(writerWorker);
      const writerFrame = await nextProfileFrame(writerWorker, ctx);
      requireCondition(writerFrame.type === 'result' && writerFrame.ok && writerFrame.closeSucceeded,
        'R1_DISJOINT_WRITER_FAILED');
      const writerDone = await awaitFinalFrame(writerWorker, writerFrame,
        { childTimeoutMs: MAX_CHILD_MS, overallDeadline: ctx.deadline });
      requireCondition(writerDone.close.code === 0 && writerDone.close.signal === null,
        'R1_WRITER_CLOSE_UNCONFIRMED');
      const journalAfterCommit = journalMetadata(caseRoot);
      requireCondition(!journalAfterCommit.present, 'R1_JOURNAL_DID_NOT_DISAPPEAR');

      await writeRelease(leaseWorker);
      const leaseFrame = await nextProfileFrame(leaseWorker, ctx);
      requireCondition(leaseFrame.type === 'result' && leaseFrame.ok && leaseFrame.closeSucceeded,
        'R1_REBASED_LEASE_FAILED');
      const leaseDone = await awaitFinalFrame(leaseWorker, leaseFrame,
        { childTimeoutMs: MAX_CHILD_MS, overallDeadline: ctx.deadline });
      requireCondition(leaseDone.close.code === 0 && leaseDone.close.signal === null &&
        leaseFrame.status.recoveryRequired === false && leaseFrame.status.roles.join(',') ===
          'decrypt-only,active,pending', 'R1_REBASED_STATE_LOST');
      requireCondition(leaseFrame.providerCalls.borrow === 1 && leaseFrame.providerSuccesses.borrow === 1 &&
        writerFrame.providerCalls.create === 1 && writerFrame.providerSuccesses.create === 1,
      'R1_PROVIDER_REPEATED_OR_MISSING');
      ctx.currentCase.workers.push({ command: 'create-k3', elapsedMs: writerDone.elapsedMs,
        barriers: ['before-write-commit-2'],
        providerCalls: writerFrame.providerCalls, providerSuccesses: writerFrame.providerSuccesses,
        closeCode: writerDone.close.code, closeSignal: writerDone.close.signal });
      ctx.currentCase.workers.push({ command: 'lease-rebase-k1', elapsedMs: leaseDone.elapsedMs,
        barriers: ['after-material-use-before-release', 'after-read-commit-3'],
        providerCalls: leaseFrame.providerCalls, providerSuccesses: leaseFrame.providerSuccesses,
        closeCode: leaseDone.close.code, closeSignal: leaseDone.close.signal });
      return { readCompletedWhilePrivateJournalPresent: true, journalDisappearedAfterCommit: true,
        journalBytesDuringRace: journalAtRead.bytes, journalModeDuringRace: journalAtRead.mode,
        barriers: ['after-material-use-before-release', 'before-write-commit-2', 'after-read-commit-3'],
        oneLeaseProviderCall: true, oneCreateProviderCall: true };
    } finally {
      let cleanupFailure = false;
      for (const worker of [leaseWorker, writerWorker]) {
        if (!worker || worker.monitor.isClosed) { if (worker) disposeWorker(worker); continue; }
        try { await killOwnedWorker(worker); }
        catch { cleanupFailure = true; }
        if (worker.monitor.isClosed) disposeWorker(worker);
      }
      if (cleanupFailure) throw fixedError('C07C_PROFILE_CHILD_UNSETTLED');
    }
  });
}

async function runRemainingCases(ctx) {
  await runCreateCrash(ctx, 'create-intent', 'after-write-commit-1', false,
    { calls: {}, successes: {}, keyFiles: 0 });
  await runCreateCrash(ctx, 'create-provider', 'after-create-generated-key', false,
    { calls: { create: 1 }, successes: { create: 1 }, keyFiles: 1 });
  await runCreateCrash(ctx, 'create-before-register', 'before-write-commit-2', false,
    { calls: { create: 1 }, successes: { create: 1 }, keyFiles: 1 });
  await runCreateCrash(ctx, 'create-after-register', 'after-write-commit-2', true,
    { calls: { create: 1 }, successes: { create: 1 }, keyFiles: 1 });

  await runExportCrash(ctx, 'export-bound', 'after-write-commit-2', false,
    { calls: { describe: 1 }, successes: { describe: 1 } }, 0);
  await runExportCrash(ctx, 'export-provider', 'after-publish-recovery', false,
    { calls: { describe: 1, publish: 1 }, successes: { describe: 1, publish: 1 } }, 1);
  await runExportCrash(ctx, 'export-before-final', 'before-write-commit-3', false,
    { calls: { describe: 1, publish: 1 }, successes: { describe: 1, publish: 1 } }, 1);
  await runExportCrash(ctx, 'export-after-final', 'after-write-commit-3', true,
    { calls: { describe: 1, publish: 1 }, successes: { describe: 1, publish: 1 } }, 1);

  await runAckCrash(ctx, 'ack-before-commit', 'before-write-commit-1', false);
  await runAckCrash(ctx, 'ack-after-commit', 'after-write-commit-1', true);
  await runLeaseCrash(ctx, 'lease-before-release', 'after-material-use-before-release');
  await runLeaseCrash(ctx, 'lease-after-release', 'after-key-material-release');
  await runRotationHold(ctx);
  await runClaimRace(ctx);
  await runR1JournalRace(ctx);
}

function safeFailureCode(error) {
  return profileError(error);
}

function buildReport(ctx, ok, failureCode) {
  return Object.freeze({ schemaVersion: 1, milestone: 'C07-c fixture integration/profile',
    observedAt: new Date().toISOString(), fullGate: false, productionActivated: false,
    published: false, node: process.version, modulesAbi: process.versions.modules,
    platform: process.platform, arch: process.arch,
    nativeBindingSha256: ctx.nativeBinding ? 'df9fbd0d061f360d81fb51e265c53c9605020bd68219e34f33c07c85de15719a' : 'prepared-default',
    sourceSha256: sourceHashes(), cases: ctx.cases, workers: ctx.cases.flatMap(item => item.workers),
    retainedCaseIds: ctx.retainedCases, caseCount: ctx.cases.length,
    crashBarriers: ctx.cases.flatMap(item => item.workers.filter(worker => worker.crashBarrier)
      .map(worker => ({ caseId: item.caseId, command: worker.command, barrier: worker.crashBarrier,
        providerCalls: worker.providerCalls, providerSuccesses: worker.providerSuccesses }))),
    status: ok ? 'PASS' : 'INCOMPLETE', failureCode,
    unqualified: ['physical power-loss durability', 'root/same-UID malicious mutation',
      'hardware or other platforms', 'live keys/providers/schedules', 'comprehensive memory zeroization'] });
}

async function runProfile(argv, options = {}) {
  const parsed = Array.isArray(argv) ? parseArgs(argv) : parseArgs(process.argv.slice(2));
  const admission = validateAdmission(parsed);
  const ctx = makeProfileContext(admission, options);
  let failureCode = null;
  try {
    await runMainLifecycle(ctx);
    await runRemainingCases(ctx);
    requireCondition(performance.now() < ctx.deadline, 'TOTAL_TIMEOUT');
    requireCondition(fs.readdirSync(ctx.fixtureRoot).length === 0, 'FIXTURE_ROOT_NOT_CLEAN');
  } catch (error) { failureCode = safeFailureCode(error); }
  const report = buildReport(ctx, failureCode === null, failureCode);
  try { fs.writeFileSync(admission.reportPath, JSON.stringify(report, null, 2), { flag: 'wx', mode: 0o600 }); }
  catch { return Object.freeze({ ok: false, code: 'C07C_PROFILE_REPORT_WRITE_FAILED', report: null }); }
  return Object.freeze({ ok: failureCode === null, code: failureCode,
    reportPath: admission.reportPath, report });
}

async function main(argv = process.argv.slice(2)) {
  try {
    const result = await runProfile(argv);
    if (result.ok) console.log(`C07C_PROFILE_REPORT ${path.basename(result.reportPath)}`);
    else console.error(`C07C_PROFILE_FAILED ${result.code || 'C07C_PROFILE_FAILED'}`);
    return result.ok ? 0 : 1;
  } catch (error) {
    console.error(`C07C_PROFILE_ADMISSION_FAILED ${safeFailureCode(error)}`);
    return 1;
  }
}

if (require.main === module) main().then(code => { process.exitCode = code; });

module.exports = Object.freeze({ TOTAL_PROFILE_MS, REPORT_NAME, SOURCE_PATHS, parseArgs, validateAdmission,
  availableReportPath, requireCondition, waitWithinProfile, runOwnedCase, makeProfileContext,
  buildReport, runProfile, main });
