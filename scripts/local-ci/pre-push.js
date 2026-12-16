'use strict';

const fs = require('fs');
const { execFileSync } = require('child_process');
const { runCommitChecks } = require('./commit-checks');
const { hookEnvironment } = require('./hook-environment');
const { connectSupervision, bridgeFromEnvironment } = require('./delivery-supervision');
const { validateAdminSelection, verifyAdminEvidence } = require('../delivery/source-acceptance');
const { RELEASE_RESERVATION_V2_CLASS } = require('../delivery/admin-change-policy');
const { resolveExactTrackingBase, resolveInitialPushContext } = require('./initial-comparison-base');
const { fastPush, runFastStages } = require('./fast-push');
const { readOnlyReceiptStore, reusableReceipt, bootId } = require('./gate-receipt');
const { ALL_STAGE_COMMANDS, commandIdentity } = require('./command-manifest');

function parseUpdates(input) {
  const updates = input.split(/\r?\n/).filter(line => line.trim()).map(line => {
    const fields = line.trim().split(/\s+/);
    if (fields.length !== 4 || ![fields[1], fields[3]].every(oid => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid))) {
      throw new Error('Malformed Git pre-push ref update');
    }
    return { localRef: fields[0], localOid: fields[1], remoteRef: fields[2], remoteOid: fields[3] };
  });
  if (!updates.length) throw new Error('No Git pre-push ref updates received; refusing an unbound gate');
  return updates;
}

function outgoingTree(updates, { cwd, execImpl }) {
  const trees = new Set();
  const commits = [];
  for (const update of updates) {
    if (/^0+$/.test(update.localOid)) continue;
    let commit;
    try {
      commit = execImpl('git', ['rev-parse', '--verify', `${update.localOid}^{commit}`], { cwd, encoding: 'utf8' }).trim();
    } catch (_) {
      throw new Error(`Unsupported non-commit outgoing object: ${update.localRef}`);
    }
    trees.add(execImpl('git', ['rev-parse', '--verify', `${commit}^{tree}`], { cwd, encoding: 'utf8' }).trim());
    commits.push({ ...update, commit });
  }
  if (trees.size > 1) throw new Error('Multiple distinct outgoing trees; push one candidate tree at a time');
  return { tree: [...trees][0], commits };
}

// Existing refs compare against the exact remote old commit (including forced updates). New
// refs compare against their unique merge-base with pinned origin/master. Missing old objects,
// missing origin/master, unrelated histories and ambiguous merge-bases all fail closed.
function pushContexts(commits, { cwd, execImpl }) {
  const git = args => execImpl('git', args, { cwd, encoding: 'utf8' }).trim();
  const initial = resolveInitialPushContext({ cwd, commits, gitImpl: (_cwd, args) => git(args) });
  if (initial) return initial;
  if (commits.some(({ remoteRef, remoteOid }) => remoteRef === 'refs/heads/master' && /^0+$/.test(remoteOid))) {
    throw new Error('Refusing empty-target master creation while local refs/remotes/origin/master already exists.');
  }
  const comparisonBase = resolveExactTrackingBase(cwd, (_cwd, args) => git(args));
  if (!comparisonBase) throw new Error('Cannot resolve refs/remotes/origin/master comparison base');
  return commits.map(({ commit, remoteOid, remoteRef }) => {
    const base = /^0+$/.test(remoteOid)
      ? git(['merge-base', '--all', comparisonBase, commit])
      : git(['rev-parse', '--verify', `${remoteOid}^{commit}`]);
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base)) throw new Error('Cannot resolve a unique outgoing comparison base');
    return { commit, base, comparisonBase, remoteRef };
  });
}

function assertComparisonBinding(candidate, contexts) {
  if ((candidate.comparisonBaseBinding || contexts.some(context => context.comparisonBaseBinding)) &&
      contexts.some(context => context.comparisonBase !== candidate.comparisonBase ||
        JSON.stringify(context.comparisonBaseBinding || null) !== JSON.stringify(candidate.comparisonBaseBinding || null))) {
    throw new Error('Outgoing comparison-base binding does not match captured candidate.');
  }
}

// Lazy imports keep deletion-only pushes independent of the product gate and permit focused
// tests to inject the gate boundary. No environment variable authorizes a bypass or receipt hit.
function defaultCaptureCandidate(options) {
  const { captureCandidate } = require('./candidate-inputs');
  return captureCandidate(options);
}

function defaultEnsureFullGate(options) {
  const { ensureFullGate } = require('./full-gate');
  return ensureFullGate(options);
}

async function runPrePush({
  cwd = process.cwd(), input = fs.readFileSync(0, 'utf8'), execImpl = execFileSync,
  captureCandidateImpl = defaultCaptureCandidate, contextChecksImpl = runCommitChecks,
  ensureFullGateImpl = defaultEnsureFullGate, signal, supervision, acceptanceSelection, verifyAdminAcceptanceImpl,
  verifyReleaseReservationV2Impl, operationId, featurePush = false, stages = runFastStages
} = {}) {
  if (supervision) return supervision.run(() => runPrePush({ cwd, input, execImpl, captureCandidateImpl,
    contextChecksImpl, ensureFullGateImpl, signal: supervision.signal, acceptanceSelection, verifyAdminAcceptanceImpl,
    verifyReleaseReservationV2Impl, operationId, stages }));
  if (signal?.aborted) throw new Error('Pre-push interrupted.');
  if (acceptanceSelection !== undefined) validateAdminSelection(acceptanceSelection);
  const reservationV2 = acceptanceSelection?.acceptanceClass === RELEASE_RESERVATION_V2_CLASS;
  if (operationId !== undefined && (!reservationV2 || typeof operationId !== 'string' || !/^[a-f0-9]{32}$/.test(operationId))) {
    throw new Error('Operation identity is only valid for release reservation v2.');
  }
  const safeExec = (command, args, opts) => execImpl(command, args, { ...opts, env: hookEnvironment() });
  const updates = parseUpdates(input);
  const { tree, commits } = outgoingTree(updates, { cwd, execImpl: safeExec });
  if (!tree) {
    if (acceptanceSelection) throw new Error('Administrative evidence cannot authorize a deletion-only push.');
    return { ok: true, skipped: 'deletion-only' };
  }

  if (acceptanceSelection) {
    if (updates.length !== 1) throw new Error('Administrative evidence requires exactly one outgoing commit.');
    const candidate = captureCandidateImpl({ cwd });
    if (candidate?.comparisonBaseBinding) throw new Error('Administrative evidence is not permitted in initial migration mode.');
    if (signal?.aborted) throw new Error('Pre-push interrupted.');
    if (!candidate || candidate.head !== commits[0].commit || candidate.candidateTree !== tree ||
        !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(candidate.comparisonBase || '')) {
      throw new Error('Administrative outgoing commit does not match the captured candidate.');
    }
    let fullVerified = false;
    const validateCandidate = fresh => {
      if (signal?.aborted || fresh?.head !== commits[0].commit || fresh.candidateTree !== tree) {
        throw new Error('Administrative outgoing candidate changed.');
      }
      const contexts = pushContexts(commits, { cwd, execImpl: safeExec });
      assertComparisonBinding(fresh, contexts);
      if (contexts.length !== 1 || contexts[0].commit !== fresh.head ||
          contexts[0].comparisonBase !== fresh.comparisonBase || contexts[0].base !== fresh.comparisonBase) {
        throw new Error('Administrative outgoing context does not match the captured comparison base.');
      }
      const context = contextChecksImpl({ cwd, contexts });
      if (context?.then || context?.ok !== true || signal?.aborted) throw new Error('Fresh synchronous outgoing context checks did not pass.');
      // The typed verifier already owns the non-reclaiming receipt lock.
      if (acceptanceSelection.kind !== 'admin') {
        fullVerified = reusableReceipt(readOnlyReceiptStore(cwd).read(), fresh,
          { now: Date.now(), boot: bootId(), commands: ALL_STAGE_COMMANDS.map(commandIdentity) });
      }
    };
    const verified = verifyAdminEvidence({ cwd, candidate, evidenceId: acceptanceSelection.evidenceId,
      expectedClass: acceptanceSelection.acceptanceClass, fsImpl: fs, verifyAdminAcceptanceImpl,
      captureCandidateImpl, validateCandidate, signal, verifyReleaseReservationV2Impl,
      ...(reservationV2 ? { inFlight: { operationId, evidenceId: acceptanceSelection.evidenceId } } : {}) });
    if (signal?.aborted) throw new Error('Pre-push interrupted.');
    if (!fullVerified) throw new Error('Use ordinary full-gated delivery or eligible V2 evidence with a current full receipt.');
    const acceptance = verified.acceptanceIdentity;
    return { ok: true, tree, gate: { success: true, candidateTree: acceptance.candidateTree,
      fingerprint: acceptance.fingerprint, runId: acceptance.runId, verifiedCandidate: verified.candidate,
      fullRun: false, receiptPublished: false, acceptanceClass: acceptance.policy, evidenceId: acceptance.receiptId } };
  }

  if (featurePush === true && process.env.GAIA_PRE_PUSH_STRICT === undefined &&
      updates.every(({ remoteRef }) => remoteRef.startsWith('refs/heads/') && remoteRef !== 'refs/heads/master')) {
    for (const { remoteRef } of updates) safeExec('git', ['check-ref-format', remoteRef], { cwd });
    return fastPush({ cwd, tree, contexts: pushContexts(commits, { cwd, execImpl: safeExec }),
      contextChecksImpl, stages, signal });
  }

  const isBuiltin = ensureFullGateImpl === defaultEnsureFullGate && captureCandidateImpl === defaultCaptureCandidate;

  if (isBuiltin) {
    let capturedCandidate = null;
    const validateCandidate = async candidate => {
      if (signal?.aborted) throw new Error('Pre-push interrupted.');
      if (!candidate || candidate.candidateTree !== tree) {
        throw new Error('Outgoing tree does not match the index and working candidate; no stash or checkout is performed');
      }
      const contexts = pushContexts(commits, { cwd, execImpl: safeExec });
      assertComparisonBinding(candidate, contexts);
      const context = await contextChecksImpl({ cwd, contexts });
      if (signal?.aborted) throw new Error('Pre-push interrupted.');
      if (!context || context.ok !== true) throw new Error('Fresh context checks did not pass');
      capturedCandidate = candidate;
    };
    const result = await ensureFullGateImpl({ cwd, force: false, validateCandidate, ...(signal ? { signal } : {}) });
    if (signal?.aborted) throw new Error('Pre-push interrupted.');
    if (!result || result.success !== true || result.candidateTree !== tree) {
      throw new Error(`Full gate did not return verified success for the outgoing tree${result?.error ? `: ${result.error}` : ''}`);
    }
    const after = result?.verifiedCandidate || await captureCandidateImpl({ cwd });
    if (!capturedCandidate || !after || after.candidateTree !== tree || after.fingerprint !== capturedCandidate.fingerprint) {
      throw new Error('Candidate changed during pre-push validation');
    }
    return { ok: true, tree, gate: result };
  }

  const candidate = await captureCandidateImpl({ cwd });
  if (signal?.aborted) throw new Error('Pre-push interrupted.');
  if (!candidate || candidate.candidateTree !== tree) {
    throw new Error('Outgoing tree does not match the index and working candidate; no stash or checkout is performed');
  }
  const contexts = pushContexts(commits, { cwd, execImpl: safeExec });
  assertComparisonBinding(candidate, contexts);
  const context = await contextChecksImpl({ cwd, contexts });
  if (signal?.aborted) throw new Error('Pre-push interrupted.');
  if (!context || context.ok !== true) throw new Error('Fresh context checks did not pass');
  const result = await ensureFullGateImpl({ cwd, force: false, ...(signal ? { signal } : {}) });
  if (signal?.aborted) throw new Error('Pre-push interrupted.');
  if (!result || result.success !== true || result.candidateTree !== tree) {
    throw new Error(`Full gate did not return verified success for the outgoing tree${result?.error ? `: ${result.error}` : ''}`);
  }
  const after = await captureCandidateImpl({ cwd });
  if (!after || after.candidateTree !== tree || after.fingerprint !== candidate.fingerprint) {
    throw new Error('Candidate changed during pre-push validation');
  }
  return { ok: true, tree, gate: result };
}

if (require.main === module) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.on('SIGINT', abort); process.on('SIGTERM', abort);
  let supervision;
  Promise.resolve().then(async () => {
    const control = bridgeFromEnvironment();
    if (control) supervision = await connectSupervision(control, { signal: controller.signal });
    return runPrePush({ signal: supervision?.signal || controller.signal, supervision, featurePush: !control });
  }).catch(error => {
    console.error(`Pre-push gate failed: ${error.message}`);
    process.exitCode = 1;
  }).finally(() => { supervision?.close(); process.removeListener('SIGINT', abort); process.removeListener('SIGTERM', abort); });
}

module.exports = { parseUpdates, runPrePush, defaultCaptureCandidate, defaultEnsureFullGate };
