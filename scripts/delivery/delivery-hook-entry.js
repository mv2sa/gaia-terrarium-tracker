'use strict';

const fs = require('fs');
const path = require('path');
const { parseUpdates, runPrePush } = require('../local-ci/pre-push');
const { receiptStore, reusableReceipt, bootId } = require('../local-ci/gate-receipt');
const { ALL_STAGE_COMMANDS, commandIdentity } = require('../local-ci/command-manifest');
const { bridgeFromEnvironment, connectSupervision } = require('../local-ci/delivery-supervision');
const { writeHookWitness, validateDescriptor, readPrivate, writeHookFailureDiagnostic, recoveryTimeCurrent } = require('./source-hook');
const { repository } = require('./source-state');
const { validateAdminSelection } = require('./source-acceptance');

async function runDeliveryHookEntry({ cwd = process.cwd(), descriptorPath, descriptor: supplied, input = '', argv = [],
  runPrePushImpl = runPrePush, fsImpl = fs, receiptStoreImpl = receiptStore, reusableReceiptImpl = reusableReceipt,
  repositoryImpl = repository, now = Date.now, signal } = {}) {
  const descriptor = validateDescriptor(supplied || readPrivate(descriptorPath, fsImpl));
  if (descriptorPath && path.dirname(descriptorPath) !== path.dirname(descriptor.witnessPath)) throw new Error('Hook artifact scope mismatch.');
  let hookStage = 'outgoing-context', failure, failurePresent = false, failureStage, supervision, result;
  let original, environmentCaptured = false, witnessedAt;
  const recovery = descriptor.version === 5;
  try {
    if (!Array.isArray(argv) || argv.length !== 2 || argv[0] !== 'origin') throw new Error('Git remote arguments missing or invalid.');
    if (repositoryImpl(argv[1]) !== descriptor.destination.split(':')[0]) throw new Error('Git remote URL mismatch.');
    const updates = parseUpdates(input);
    if (updates.length !== 1) throw new Error('Expected exactly one Git pre-push ref update.');
    const update = updates[0];
    const remoteRef = `refs/heads/${descriptor.branch}`;
    if (update.remoteRef !== remoteRef || ![descriptor.head, remoteRef, 'HEAD'].includes(update.localRef)) throw new Error('Scope mismatch.');
    if (update.localOid !== descriptor.head) throw new Error('Outgoing head mismatch.');
    if (update.remoteOid !== descriptor.expectedRemoteOid) throw new Error('Remote old OID mismatch.');
    hookStage = 'supervision';
    const control = bridgeFromEnvironment();
    hookStage = 'acceptance';
    const isCloseout = descriptor.version === 3 || recovery;
    const admin = descriptor.version === 2 || isCloseout || descriptor.version === 4;
    const hookStarted = recovery ? now() : 0;
    if (recovery && !recoveryTimeCurrent(descriptor.recoveryWindow, hookStarted)) throw new Error('Closeout recovery authority is not current.');
    const acceptanceSelection = admin
      ? validateAdminSelection({
        kind: isCloseout ? 'project-closeout-v2'
          : descriptor.version === 4 ? 'release-reservation-v2' : 'admin',
        acceptanceClass: descriptor.acceptanceClass,
        evidenceId: descriptor.evidenceId
      })
      : undefined;
    const operationId = descriptor.version === 4 ? descriptor.operationId : undefined;
    hookStage = 'supervision';
    supervision = control ? await connectSupervision(control, { signal }) : undefined;
    original = process.env.DESIGN_REVIEWED;
    environmentCaptured = true;
    if (descriptor.designReviewed) process.env.DESIGN_REVIEWED = '1'; else delete process.env.DESIGN_REVIEWED;
    const run = () => runPrePushImpl({ cwd, input, signal: supervision?.signal || signal,
      ...(acceptanceSelection ? { acceptanceSelection } : {}),
      ...(operationId ? { operationId } : {}) });
    hookStage = 'pre-push';
    result = supervision ? await supervision.run(run) : await run();
    hookStage = 'result';
    if (signal?.aborted || supervision?.signal.aborted) throw new Error('Pre-push interrupted.');
    const gate = result?.gate;
    if (result?.ok !== true || result.tree !== descriptor.tree || gate?.success !== true || gate.candidateTree !== descriptor.tree ||
        gate.runId !== descriptor.runId || gate.fingerprint !== descriptor.fingerprint || !gate.verifiedCandidate) throw new Error('Pre-push gate result verification failed.');
    hookStage = 'acceptance';
    if (descriptor.version === 1) {
      const receipt = receiptStoreImpl(cwd).read();
      if (receipt?.runId !== descriptor.runId || receipt.fingerprint !== descriptor.fingerprint || receipt.candidateTree !== descriptor.tree ||
          receipt.comparisonBase !== descriptor.baseOid || !reusableReceiptImpl(receipt, gate.verifiedCandidate,
            { now: Date.now(), boot: bootId(), commands: ALL_STAGE_COMMANDS.map(commandIdentity) })) throw new Error('Gate receipt is not reusable under current policy.');
    } else if (gate.acceptanceClass !== descriptor.acceptanceClass || gate.evidenceId !== descriptor.evidenceId ||
        gate.fullRun !== false || gate.receiptPublished !== false || gate.verifiedCandidate.head !== descriptor.head ||
        gate.verifiedCandidate.candidateTree !== descriptor.tree || gate.verifiedCandidate.comparisonBase !== descriptor.baseOid ||
        gate.verifiedCandidate.fingerprint !== descriptor.fingerprint) {
      throw new Error('Administrative pre-push evidence verification failed.');
    }
    if (signal?.aborted || supervision?.signal.aborted) throw new Error('Pre-push interrupted.');
    hookStage = 'witness';
    witnessedAt = now();
    if (recovery && (witnessedAt < hookStarted || !recoveryTimeCurrent(descriptor.recoveryWindow, witnessedAt))) {
      throw new Error('Closeout recovery authority expired before the push hook authorized the update.');
    }
    writeHookWitness(descriptor.witnessPath, { operationId: descriptor.operationId, requestIdentity: descriptor.requestIdentity,
      destination: descriptor.destination, head: descriptor.head, tree: descriptor.tree, baseOid: descriptor.baseOid,
      runId: descriptor.runId, fingerprint: descriptor.fingerprint, witnessedAt,
      ...(admin
        ? { version: descriptor.version, acceptanceClass: descriptor.acceptanceClass, evidenceId: descriptor.evidenceId } : {}) }, fsImpl);
  } catch (error) {
    failure = error;
    failurePresent = true;
    failureStage = hookStage;
  } finally {
    hookStage = 'close';
    if (environmentCaptured) {
      try {
        if (original === undefined) delete process.env.DESIGN_REVIEWED; else process.env.DESIGN_REVIEWED = original;
      } catch (error) {
        if (!failurePresent) { failure = error; failurePresent = true; failureStage = 'close'; }
      }
    }
    try { await supervision?.close(); }
    catch (error) { if (!failurePresent) { failure = error; failurePresent = true; failureStage = 'close'; } }
  }
  if (!failurePresent && recovery) {
    const authorizedAt = now();
    if (signal?.aborted || authorizedAt < witnessedAt || !recoveryTimeCurrent(descriptor.recoveryWindow, authorizedAt)) {
      failurePresent = true;
      failure = new Error('Closeout recovery authority expired before the push hook authorized the update.');
      failureStage = 'close';
    }
  }
  if (failurePresent) {
    try { writeHookFailureDiagnostic({ descriptor, descriptorPath, hookStage: failureStage, fsImpl }); }
    catch (_) { /* Keep the original hook failure and authorization witness semantics. */ }
    throw failure;
  }
  return { ok: true };
}

if (require.main === module) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.on('SIGINT', abort); process.on('SIGTERM', abort);
  Promise.resolve().then(async () => {
    const args = process.argv.slice(2);
    if (args.length !== 4 || args[0] !== '--descriptor') throw new Error('Invalid hook arguments.');
    return runDeliveryHookEntry({ cwd: process.cwd(), descriptorPath: args[1], argv: args.slice(2),
      input: fs.readFileSync(0, 'utf8'), signal: controller.signal });
  }).then(() => { process.exitCode = 0; }, () => { console.error('Delivery hook refused.'); process.exitCode = 1; })
    .finally(() => { process.removeListener('SIGINT', abort); process.removeListener('SIGTERM', abort); });
}

module.exports = { runDeliveryHookEntry };
