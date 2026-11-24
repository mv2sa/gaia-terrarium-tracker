'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { fsyncDirectory } = require('../../lib/atomic-write');
const { writeExclusivePrivateFile, readPrivateRegularFile, sameFileState, trustedDirectory } = require('./admin-store-private');
const { verifySourceRetentionTestRepository } = require('./source-history-isolation');
const { assertSourceHistoryIdle, SOURCE_HISTORY_PENDING, SOURCE_HISTORY_ROOT,
  readSourceHistoryGenerationFloor } = require('./source-history-control');
const { historyExpiry } = require('./source-history-policy');
const { isOrdinarySourceHistoryAcceptance } = require('./source-history-policy');
const { createSourceHistoryBundleStore } = require('./source-history-bundle');
const { createSourceJournal } = require('./source-journal');
const { acquireSourceSupervisionAdmission, assertSourceSupervisionAdmission, inspectSourceSupervisionCapacity } =
  require('./source-supervision-admission');
const { inspectUnboundTerminalEvidence } = require('./source-supervision-evidence');
const { buildLegacyExpiryIntent, canonicalLegacyExpiryIntent, readVerifiedArchiveCommit } =
  require('./source-history-legacy-expiry');
const controlApi = require('./source-history-control');

const HASH = /^[a-f0-9]{64}$/;
const ID = /^[a-f0-9]{32}$/;
const MAX_PENDING = 32768;
const fail = () => { throw new Error('Source history transaction unavailable.'); };
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const capabilities = new WeakMap();
const verifySourceHistoryTransactionCapability = (capability, handle) => {
  const entry = capabilities.get(capability);
  if (!entry || entry.handle !== handle || !entry.active || !entry.lease) fail();
  try { assertSourceSupervisionAdmission(entry.lease, handle.cwd, 'maintenance'); } catch (_) { fail(); }
  return Object.freeze({ ...entry.data });
};

function canonical(value) { return Buffer.from(JSON.stringify(value)); }
const equal = (left, right) => JSON.stringify(left) === JSON.stringify(right);
function operationScope(operation) {
  if (!operation?.pin || typeof operation.pin.repo !== 'string' || typeof operation.pin.base !== 'string') return null;
  return crypto.createHash('sha256').update(JSON.stringify([operation.pin.repo.toLowerCase(), operation.pin.base])).digest('hex');
}
function boundIdentityMatches(proof, operation, operationId) {
  const scopeId = operation.scopeId || operationScope(operation);
  return !!proof && !!operation && proof.requestId && proof.requestId.length === 32 &&
    proof.operationId === operationId && proof.operationId === operation.operationId &&
    proof.generation === operation.generation && proof.bindingDigest === operation.bindingDigest &&
    typeof proof.bindingDigest === 'string' && HASH.test(proof.bindingDigest) &&
    Number.isSafeInteger(proof.generation) && proof.generation > 0 &&
    typeof scopeId === 'string' && HASH.test(scopeId);
}
function archivedOperation(common, requestId, archive) {
  const file = path.join(common, SOURCE_HISTORY_ROOT, 'records', requestId.slice(0, 2), requestId, 'journal', 'operation.json');
  const record = readPrivateRegularFile(file, { maxBytes: MAX_PENDING });
  const operation = JSON.parse(record.text);
  const expected = archive.manifest.journal?.files.find(item =>
    item.relative === `operations/${archive.manifest.operationId}.json`)?.state;
  if (!expected || sha(record.bytes) !== expected.sha256 || record.stat.dev !== expected.device ||
      record.stat.ino !== expected.inode || record.text !== JSON.stringify(operation) ||
       operation?.kind !== 'pr' || operation.outcome !== 'verified' ||
       !isOrdinarySourceHistoryAcceptance(operation.acceptanceIdentity) ||
      operation.operationId !== archive.manifest.operationId || !HASH.test(operation.bindingDigest) ||
      !Number.isSafeInteger(operation.generation) || operation.generation < 1 || !operation.pin ||
      typeof operation.pin.repo !== 'string' || typeof operation.pin.base !== 'string') fail();
  const scopeId = operationScope(operation);
  return Object.freeze({ operationId: operation.operationId, generation: operation.generation, scopeId,
    bindingDigest: operation.bindingDigest });
}
function nativeOwner(common, requestId, archive) {
  const dir = path.join(common, SOURCE_HISTORY_ROOT, 'records', requestId.slice(0, 2), requestId, 'native');
  const record = readPrivateRegularFile(path.join(dir, 'registry.json'), { maxBytes: MAX_PENDING });
  const expected = archive.manifest.native.files.find(item => item.name === 'registry.json');
  const value = JSON.parse(record.text), owner = value?.owner;
  if (!expected || sha(record.bytes) !== expected.sha256 || record.stat.dev !== expected.device ||
      record.stat.ino !== expected.inode || value?.requestId !== requestId ||
      !Number.isSafeInteger(owner?.pid) || owner.pid < 2 || typeof owner.start !== 'string' ||
      typeof owner.bootId !== 'string') fail();
  return owner;
}
function hasCurrentDependency(operations, { operationId, requestId, owner }) {
  return operations.some(op => op.operationId === operationId || op.requestIdentity === requestId || (owner &&
    op.owner.pid === owner.pid && op.owner.boot === owner.bootId && op.owner.ticks === owner.start));
}
function hasNativeDependency(view, requestId, owner) {
  const sameOwner = value => value?.pid === owner.pid && value.boot === owner.bootId && value.ticks === owner.start;
  return view.operations.some(item => sameOwner(item.operation.owner)) ||
    view.observations.some(item => sameOwner(item.value.owner)) ||
    view.recoveries.some(({ value }) => value.claim.requestId === requestId ||
      value.plan.nativeProof.requestId === requestId || sameOwner(value.claim.owner));
}
function requireProofSnapshot(proof, snapshot) {
  const { device, inode } = snapshot.native.identity;
  if (proof.requestId !== snapshot.requestId || proof.identity.device !== device || proof.identity.inode !== inode ||
      JSON.stringify(proof.files) !== JSON.stringify(snapshot.native.files.map(file => [file.name, file.sha256]))) fail();
}
function exactPending(root, fsImpl = fs) {
  const record = readPrivateRegularFile(path.join(root, SOURCE_HISTORY_PENDING), { fsImpl, maxBytes: MAX_PENDING });
  const value = JSON.parse(record.text);
  if (record.text !== JSON.stringify(value) || value?.version !== 2 ||
       !['archive', 'expire', 'archive-batch', 'restore-batch'].includes(value.action) ||
       typeof value.requestId !== 'string' || !ID.test(value.requestId) ||
      typeof value.scopeId !== 'string' || !HASH.test(value.scopeId)) fail();
  return { value, digest: sha(record.bytes), stat: record.stat };
}
function writePending(root, value) {
  const bytes = canonical(value);
  if (bytes.length > MAX_PENDING) fail();
  writeExclusivePrivateFile(path.join(root, SOURCE_HISTORY_PENDING), bytes, { maxBytes: MAX_PENDING });
  fsyncDirectory(fs, root);
  const pending = exactPending(root);
  if (pending.digest !== sha(bytes)) fail();
  return { digest: pending.digest, root: fs.lstatSync(root), marker: pending.stat };
}
function removePending(root, owned) {
  const file = path.join(root, SOURCE_HISTORY_PENDING);
  const current = exactPending(root);
  const rootNow = fs.lstatSync(root);
  if (current.digest !== owned.digest || rootNow.dev !== owned.root.dev || rootNow.ino !== owned.root.ino ||
      rootNow.uid !== owned.root.uid || (rootNow.mode & 0o777) !== (owned.root.mode & 0o777)) fail();
  const stat = fs.lstatSync(file);
  if (!sameFileState(current.stat, stat) || stat.dev !== owned.marker.dev || stat.ino !== owned.marker.ino) fail();
  trustedDirectory(root, { privateMode: true });
  fs.unlinkSync(file);
  fsyncDirectory(fs, root);
}

function createIsolatedSourceHistoryCoordinator(handle, { clock = Date.now } = {}) {
  let common;
  try { common = verifySourceRetentionTestRepository(handle); } catch (_) { fail(); }
  if (typeof clock !== 'function') fail();
  const plans = new WeakMap();
  const receipts = new WeakMap();
  const bundle = createSourceHistoryBundleStore(handle);
  const journal = createSourceJournal({ cwd: handle.cwd, commonDir: common });

  function makePlan(control, options) {
    const token = Object.freeze({});
    plans.set(token, { ...options, control: sha(canonical(control)) });
    return token;
  }
  function proofFor(requestId, operationId) {
    if (operationId === null) return inspectUnboundTerminalEvidence(handle.cwd, requestId);
    const { inspectBoundPrTerminalEvidence } = require('./source-supervision-evidence');
    if (typeof inspectBoundPrTerminalEvidence !== 'function') fail();
    return inspectBoundPrTerminalEvidence({ cwd: handle.cwd, requestId, operationId });
  }
  function planArchive({ requestId, operationId = null } = {}) {
    if (typeof requestId !== 'string' || !ID.test(requestId) ||
        operationId !== null && (typeof operationId !== 'string' || !ID.test(operationId))) fail();
    const control = assertSourceHistoryIdle(common);
    if (!control || bundle.readArchive(requestId)) fail();
    const candidates = operationId === null
      ? journal.inspectNativeOnlyHistoryCandidates(view => view)
      : journal.inspectSourceHistoryCandidates(({ operations, inspectPr }) => ({
        operations, selected: operations.find(item => item.operationId === operationId),
        inspected: inspectPr(operationId)
      }));
    const capacity = journal.capacitySnapshot();
    if (!requestId.startsWith(control.prefixes.request) ||
        (operationId !== null && (capacity.pending || capacity.recoveryIntents))) fail();
    const proof = proofFor(requestId, operationId);
    let operation = null;
    if (operationId === null) {
      if (hasNativeDependency(candidates, requestId, proof.owner)) fail();
      if (capacity.pending !== candidates.bounds.pending || capacity.recoveryIntents !== candidates.bounds.recoveryIntents) fail();
    } else {
      if (!operationId.startsWith(control.prefixes.operation)) fail();
      operation = candidates.selected;
      if (!candidates.inspected || !boundIdentityMatches(proof, operation, operationId) ||
          !isOrdinarySourceHistoryAcceptance(operation.acceptanceIdentity)) fail();
    }
    const snapshot = bundle.capture(requestId, operationId);
    requireProofSnapshot(proof, snapshot);
    const floorState = operation ? controlApi.preflightSourceHistoryGenerationFloor(handle, operation.scopeId || operationScope(operation), operation.generation) : null;
    return makePlan(control, { action: 'archive', requestId, operationId, snapshot, proof, operation,
      nativeJournalFingerprint: operationId === null ? candidates.fingerprint : null,
      floorCatalog: floorState?.catalog ?? null });
  }

  function expiryWitness(requestId, archive, control, operations) {
    const { operationId } = archive.manifest;
    if (!requestId.startsWith(control.prefixes.request) ||
        (operationId !== null && !operationId.startsWith(control.prefixes.operation))) fail();
    const expiry = historyExpiry(archive.manifest, clock(), control.retentionDays);
    if (expiry.state !== 'due') fail();
    const owner = nativeOwner(common, requestId, archive);
    if (hasCurrentDependency(operations, { operationId, requestId, owner })) fail();
    const binding = operationId === null ? null : archivedOperation(common, requestId, archive);
    if (binding && readSourceHistoryGenerationFloor(common, binding.scopeId) < binding.generation) fail();
    return { binding, expiryAt: expiry.expiresAtMs };
  }
  function planExpiry(requestId) {
    if (typeof requestId !== 'string' || !ID.test(requestId)) fail();
    const candidates = journal.inspectSourceHistoryCandidates(({ operations }) => ({ operations }));
    const control = assertSourceHistoryIdle(common);
    const archive = bundle.readArchive(requestId);
    if (!control || !archive) fail();
    const capacity = journal.capacitySnapshot();
    if (capacity.pending || capacity.recoveryIntents) fail();
    const witness = expiryWitness(requestId, archive, control, candidates.operations);
    if (bundle.readArchive(requestId)?.digest !== archive.digest) fail();
    return makePlan(control, { action: 'expire', requestId, archive, witness });
  }
  function batchState(lockToken, lease) {
    return controlApi.readIsolatedSourceHistoryBatchState(handle, lockToken, lease);
  }
  function journalState() {
    return journal.inspectNativeOnlyHistoryCandidates(view => view);
  }
  function batchIntent(action, state, fingerprint, members) {
    return { version: 2, action, requestId: members[0].requestId, operationId: null,
      scopeId: '0'.repeat(64), epoch: state.epoch, checkpointDigest: sha(canonical(state.transaction)),
      journalFingerprint: fingerprint, requestHighWater: state.requestHighWater,
      operationHighWater: state.operationHighWater, members };
  }
  function readBatchAudit(root, digest, name) {
    const dir = path.join(root, 'batches', digest);
    const record = readPrivateRegularFile(path.join(dir, name), { maxBytes: MAX_PENDING });
    const value = JSON.parse(record.text);
    if (record.text !== JSON.stringify(value)) fail();
    return { dir, value, digest: sha(record.bytes) };
  }
  function requireRestoreCapacity() {
    const capacity = inspectSourceSupervisionCapacity(handle.cwd);
    if (!capacity || capacity.live + capacity.pending > capacity.limit - 4) fail();
    return capacity;
  }
  function verifyCompletedArchive(saved, state, guards) {
    if (!state || !saved || sha(canonical(state.control)) !== saved.epoch ||
        state.requestHighWater !== saved.requestHighWater ||
        state.operationHighWater !== saved.operationHighWater ||
        sha(canonical(state.transaction)) !== sha(canonical(saved.checkpoint)) ||
        state.transaction.phase !== 'completed' || state.transaction.action !== 'archive-batch' ||
        state.transaction.intentDigest !== saved.outerDigest ||
        state.transaction.resultDigest !== saved.completionDigest ||
        guards.fingerprint !== saved.fingerprint) fail();
    const intent = readBatchAudit(state.control.root, saved.outerDigest, 'archive-intent.json');
    const completion = readBatchAudit(state.control.root, saved.outerDigest, 'archive-completion.json');
    if (intent.digest !== saved.outerDigest || completion.digest !== saved.completionDigest ||
        intent.value.action !== 'archive-batch' || intent.value.epoch !== saved.epoch ||
        intent.value.journalFingerprint !== saved.fingerprint ||
        intent.value.requestHighWater !== saved.requestHighWater ||
        intent.value.operationHighWater !== saved.operationHighWater ||
        completion.value.version !== 1 || completion.value.action !== 'archive-batch' ||
        completion.value.intentDigest !== saved.outerDigest || completion.value.epoch !== saved.epoch ||
        completion.value.journalFingerprint !== saved.fingerprint ||
        completion.value.members?.length !== 4 || saved.members.length !== 4) fail();
    const members = saved.members.map((member, index) => {
      const witness = completion.value.members[index];
      if (!witness || witness.requestId !== member.requestId ||
          witness.intentDigest !== member.intentDigest || witness.manifestDigest !== member.manifestDigest ||
          intent.value.members?.[index]?.requestId !== member.requestId ||
          intent.value.members[index].intentDigest !== member.intentDigest) fail();
      const archive = bundle.readArchive(member.requestId);
      if (!archive || archive.digest !== member.manifestDigest ||
          archive.manifest.snapshotDigest !== intent.value.members[index].snapshotDigest ||
          fs.existsSync(path.join(common, 'delivery-supervision-v1', member.requestId)) ||
          hasNativeDependency(guards, member.requestId, member.proof.owner)) fail();
      return { ...member, archive };
    });
    return members;
  }
  function batchDependencies(guards, members) {
    for (const member of members) {
      const proof = member.proof;
      if (hasNativeDependency(guards, member.requestId, proof.owner)) fail();
    }
  }
  function matchesAdoptionInventory(member, snapshot) {
    if (!member || !snapshot || member.requestId !== snapshot.requestId ||
        member.identity[0] !== snapshot.native.identity.device ||
        member.identity[1] !== snapshot.native.identity.inode ||
        (member.identity[2] & 0o777) !== snapshot.native.identity.mode ||
        member.files.length !== snapshot.native.files.length) return false;
    return member.files.every((pin, index) => {
      const file = snapshot.native.files[index];
      return pin[0] === file.name && pin[1] === file.device && pin[2] === file.inode &&
        (pin[3] & 0o777) === file.mode && pin[7] === file.sha256;
    });
  }
  function planLegacyArchiveBatch({ cohort } = {}) {
    const inspected = controlApi.inspectIsolatedSourceHistoryCohort(handle, cohort);
    if (!inspected || inspected.requestIds?.length !== 4 || inspected.proofs?.length !== 4) fail();
    const state = batchState(), guards = journalState();
    if (!state || state.transaction.phase === 'blocked') fail();
    const requestIds = [...inspected.requestIds].sort();
    if (new Set(requestIds).size !== 4 || requestIds.some(id => !ID.test(id))) fail();
    const members = requestIds.map(requestId => {
      const proof = inspected.proofs.find(item => item.requestId === requestId);
      const adoptionMember = inspected.members.find(item => item.requestId === requestId);
      if (!proof || proof.operationId != null) fail();
      const snapshot = bundle.capture(requestId, null);
      requireProofSnapshot(proof, snapshot);
      if (!matchesAdoptionInventory(adoptionMember, snapshot)) fail();
      return { requestId, proof, snapshot, adoptionMember, snapshotDigest: sha(canonical(snapshot)) };
    });
    batchDependencies(guards, members);
    const pins = members.map(member => {
      const adoptedAtMs = clock();
      if (!Number.isSafeInteger(adoptedAtMs) || adoptedAtMs < 0) fail();
      const memberIntent = { version: 2, action: 'archive', requestId: member.requestId, operationId: null,
        scopeId: '0'.repeat(64), generation: 0, proofDigest: sha(canonical(member.proof)),
        nativeProof: member.proof, snapshotDigest: member.snapshotDigest, adoptedAtMs };
      return { ...member, adoptedAtMs, memberIntent, intentDigest: sha(canonical(memberIntent)) };
    });
    const control = assertSourceHistoryIdle(common);
    if (sha(canonical(control)) !== inspected.epoch) fail();
    const token = makePlan(control, { action: 'archive-batch', inspected, cohort, state,
      fingerprint: guards.fingerprint, members: pins });
    return token;
  }
  function planLegacyRestoreBatch({ receipt } = {}) {
    const saved = receipts.get(receipt);
    if (!saved || saved.handle !== handle) fail();
    const state = batchState(), guards = journalState();
    requireRestoreCapacity();
    const members = verifyCompletedArchive(saved, state, guards).map(item => ({
      requestId: item.requestId, manifestDigest: item.manifestDigest, intentDigest: item.intentDigest,
      archive: item.archive, proof: item.proof
    }));
    return makePlan(state.control, { action: 'restore-batch', state, fingerprint: guards.fingerprint,
      saved, members });
  }
  function priorLegacyExpiryReceipt(root, batchDigest, member, completion, archiveCommit, retentionDays) {
    const stem = `legacy-expiry-${member.requestId}`;
    const readOptional = name => {
      try { return readBatchAudit(root, batchDigest, name); }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    };
    const expired = readOptional(`${stem}.json`), committed = readOptional(`${stem}-committed.json`);
    if (!expired && !committed) return false;
    if (!expired || !committed) return null;
    const witness = expired.value, proof = committed.value, checkpoint = proof.checkpoint;
    const exactKeys = (value, keys) => value && !Array.isArray(value) &&
      Object.keys(value).sort().join(',') === [...keys].sort().join(',');
    const intent = canonicalLegacyExpiryIntent(witness.intent);
    if (!Number.isSafeInteger(archiveCommit.value.committedAtMs) ||
        archiveCommit.value.committedAtMs < completion.adoptedAtMs) return null;
    const expiryAtMs = archiveCommit.value.committedAtMs + 86400000 * retentionDays;
    const intentDigest = sha(canonical(intent));
    if (!exactKeys(witness, ['version', 'action', 'intent', 'intentDigest', 'decisionAtMs']) ||
        witness.version !== 1 || witness.action !== 'legacy-expiry' ||
        witness.intentDigest !== intentDigest || witness.decisionAtMs !== intent.decisionAtMs ||
        intent.requestId !== member.requestId || intent.batchIntentDigest !== batchDigest ||
        intent.archiveIntentDigest !== batchDigest ||
        intent.archiveCompletionDigest !== sha(canonical(completion)) ||
        intent.archiveCommittedDigest !== archiveCommit.digest || intent.manifestDigest !== member.manifestDigest ||
        intent.epoch !== completion.epoch || intent.expiresAtMs !== expiryAtMs ||
        !Number.isSafeInteger(witness.decisionAtMs) || witness.decisionAtMs < expiryAtMs ||
        !exactKeys(proof, ['version', 'action', 'requestId',
          'batchIntentDigest', 'archiveCompletionDigest', 'archiveCommittedDigest', 'manifestDigest',
          'expiryWitnessDigest', 'intentDigest', 'epoch', 'expiresAtMs', 'decisionAtMs', 'expiredAtMs',
          'checkpointDigest', 'checkpoint']) ||
        proof.version !== 1 || proof.action !== 'legacy-expiry-committed' || proof.requestId !== member.requestId ||
        proof.batchIntentDigest !== batchDigest || proof.archiveCompletionDigest !== intent.archiveCompletionDigest ||
        proof.archiveCommittedDigest !== archiveCommit.digest || proof.manifestDigest !== member.manifestDigest ||
        proof.expiryWitnessDigest !== expired.digest || proof.epoch !== completion.epoch ||
        proof.intentDigest !== intentDigest || proof.expiresAtMs !== expiryAtMs ||
        proof.decisionAtMs !== witness.decisionAtMs || proof.expiredAtMs !== witness.decisionAtMs ||
        proof.checkpointDigest !== sha(canonical(checkpoint)) ||
        !exactKeys(checkpoint, ['version', 'phase', 'action', 'requestId', 'intentDigest',
          'completionDigest', 'resultDigest']) ||
        checkpoint.version !== 2 || checkpoint.phase !== 'completed' || checkpoint.action !== 'expire' ||
        checkpoint.requestId !== member.requestId || checkpoint.intentDigest !== intentDigest ||
        checkpoint.completionDigest !== expired.digest ||
        checkpoint.resultDigest !== expired.digest) return null;
    return true;
  }
  function legacyExpiryEvidence(requestId, batchDigest, guards, initialState, lockToken, lease) {
    try {
      if (!ID.test(requestId) || !HASH.test(batchDigest) || !guards) return null;
      const before = initialState || batchState(lockToken, lease);
      const observationBefore = controlApi.readSourceHistoryObservation(common);
      if (!before || !before.control || sha(canonical(before.control)) !==
          sha(canonical(assertSourceHistoryIdle(common)))) return null;
      const archive = bundle.readArchive(requestId);
      if (!archive || archive.manifest.requestId !== requestId || archive.manifest.operationId !== null ||
          requestId.startsWith(before.control.prefixes.request)) return null;
      const auditRoot = path.join(before.control.root, 'batches', batchDigest);
      const intent = readBatchAudit(before.control.root, batchDigest, 'archive-intent.json');
      const completion = readBatchAudit(before.control.root, batchDigest, 'archive-completion.json');
      const committed = readVerifiedArchiveCommit(before.control.root, batchDigest);
      const intentValue = intent.value, completionValue = completion.value, committedValue = committed.value;
      const ids = intentValue.members?.map(item => item.requestId);
      const exactKeys = (value, keys) => value && !Array.isArray(value) &&
        Object.keys(value).sort().join(',') === [...keys].sort().join(',');
      if (intent.digest !== batchDigest || intentValue.version !== 2 || intentValue.action !== 'archive-batch' ||
          !exactKeys(intentValue, ['version', 'action', 'requestId', 'operationId', 'scopeId', 'epoch',
            'checkpointDigest', 'journalFingerprint', 'requestHighWater', 'operationHighWater', 'members']) ||
          intentValue.operationId !== null || intentValue.scopeId !== '0'.repeat(64) ||
          !HASH.test(intentValue.epoch) || intentValue.epoch !== sha(canonical(before.control)) ||
          intentValue.requestId !== ids?.[0] || ids.length !== 4 || ids.some((id, i) =>
            !ID.test(id) || i > 0 && ids[i - 1] >= id) ||
          intentValue.members.some(item => !exactKeys(item, ['requestId', 'intentDigest', 'snapshotDigest']) ||
            !HASH.test(item.intentDigest) || !HASH.test(item.snapshotDigest)) ||
          !HASH.test(intentValue.checkpointDigest) ||
          !/^[a-f0-9]{16}$/.test(intentValue.requestHighWater) ||
          !/^[a-f0-9]{16}$/.test(intentValue.operationHighWater) ||
          !HASH.test(intentValue.journalFingerprint)) return null;
      const pin = intentValue.members.find(item => item.requestId === requestId);
      if (!pin || !HASH.test(pin.intentDigest) || !HASH.test(pin.snapshotDigest) ||
          !exactKeys(pin, ['requestId', 'intentDigest', 'snapshotDigest']) ||
          completionValue.version !== 1 || completionValue.action !== 'archive-batch' ||
          !exactKeys(completionValue, ['version', 'action', 'intentDigest', 'epoch', 'journalFingerprint',
            'adoptedAtMs', 'members']) ||
          completionValue.intentDigest !== batchDigest || completionValue.epoch !== intentValue.epoch ||
          completionValue.journalFingerprint !== intentValue.journalFingerprint ||
          !Number.isSafeInteger(completionValue.adoptedAtMs) || completionValue.adoptedAtMs < 0 ||
          completionValue.members?.length !== 4) return null;
      const completedMember = completionValue.members[ids.indexOf(requestId)];
      if (!completedMember || completedMember.requestId !== requestId ||
          !exactKeys(completedMember, ['requestId', 'intentDigest', 'snapshotDigest', 'manifestDigest', 'identity']) ||
          completedMember.intentDigest !== pin.intentDigest ||
          completedMember.snapshotDigest !== pin.snapshotDigest ||
          completedMember.manifestDigest !== archive.digest ||
          archive.manifest.intentDigest !== pin.intentDigest ||
          archive.manifest.snapshotDigest !== pin.snapshotDigest ||
          archive.manifest.adoptedAtMs > completionValue.adoptedAtMs) return null;
      const memberIntentPath = path.join(before.control.root, 'records', requestId.slice(0, 2), requestId, 'intent.json');
      const memberIntentRecord = readPrivateRegularFile(memberIntentPath, { maxBytes: MAX_PENDING });
      const memberIntent = JSON.parse(memberIntentRecord.text);
      if (memberIntentRecord.text !== JSON.stringify(memberIntent) || sha(memberIntentRecord.bytes) !== pin.intentDigest ||
          memberIntent.action !== 'archive' || memberIntent.requestId !== requestId ||
          memberIntent.operationId !== null || memberIntent.nativeProof?.requestId !== requestId ||
          !memberIntent.nativeProof?.owner) return null;
      const checkpoint = committedValue.checkpoint;
      if (committedValue.version !== 1 || committedValue.action !== 'archive-committed' ||
          !exactKeys(committedValue, ['version', 'action', 'intentDigest', 'completionDigest', 'epoch',
            'committedAtMs', 'checkpointDigest', 'checkpoint']) ||
          committedValue.intentDigest !== batchDigest || committedValue.completionDigest !== completion.digest ||
          committedValue.epoch !== intentValue.epoch || committedValue.checkpointDigest !== sha(canonical(checkpoint)) ||
          !Number.isSafeInteger(committedValue.committedAtMs) ||
          committedValue.committedAtMs < completionValue.adoptedAtMs ||
          checkpoint?.version !== 2 || checkpoint.phase !== 'completed' || checkpoint.action !== 'archive-batch' ||
          !exactKeys(checkpoint, ['version', 'phase', 'action', 'requestId', 'intentDigest',
            'completionDigest', 'resultDigest']) ||
          checkpoint.requestId !== intentValue.requestId || checkpoint.intentDigest !== batchDigest ||
          checkpoint.completionDigest !== completion.digest || checkpoint.resultDigest !== completion.digest ||
          sha(canonical(checkpoint)) !== committedValue.checkpointDigest) return null;
      for (const name of ['restore-intent.json', 'restore-completion.json', 'legacy-expiry.json']) {
        try { fs.lstatSync(path.join(auditRoot, name)); return null; }
        catch (error) { if (error.code !== 'ENOENT') return null; }
      }
      if (!Array.isArray(completionValue.members) ||
          completionValue.members.some((item, index) => !exactKeys(item,
            ['requestId', 'intentDigest', 'snapshotDigest', 'manifestDigest', 'identity']) ||
            item.requestId !== ids[index] ||
            item.intentDigest !== intentValue.members[index].intentDigest ||
            item.snapshotDigest !== intentValue.members[index].snapshotDigest ||
            !HASH.test(item.manifestDigest))) return null;
      for (const item of completionValue.members) {
        const saved = bundle.readArchive(item.requestId);
        if (saved) {
          if (saved.digest !== item.manifestDigest || saved.manifest.operationId !== null ||
              saved.manifest.snapshotDigest !== item.snapshotDigest ||
              saved.manifest.adoptedAtMs > committedValue.committedAtMs ||
              !equal(saved.manifest.native.identity, item.identity) ||
              priorLegacyExpiryReceipt(before.control.root, batchDigest, item, completionValue, committed,
                before.control.retentionDays) !== false) return null;
        } else if (priorLegacyExpiryReceipt(before.control.root, batchDigest, item, completionValue, committed,
          before.control.retentionDays) !== true) return null;
      }
      const after = batchState(lockToken, lease);
      const observationAfter = controlApi.readSourceHistoryObservation(common);
      if (sha(canonical(after.control)) !== sha(canonical(before.control)) ||
          after.requestHighWater !== before.requestHighWater ||
          after.operationHighWater !== before.operationHighWater ||
          !equal(after.transaction, before.transaction) ||
          !equal(observationBefore, observationAfter)) return null;
      const checkedAtMs = clock();
      const expiry = historyExpiry({ settledAtMs: null, adoptedAtMs: committedValue.committedAtMs },
        checkedAtMs, before.control.retentionDays);
      if (expiry.state === 'unknown') return null;
      const pinned = hasNativeDependency(guards, requestId, memberIntent.nativeProof.owner);
      return { state: expiry.state === 'due' && pinned ? 'due-but-pinned' : expiry.state,
        expiresAtMs: expiry.expiresAtMs, archive, intentValue, completionValue, committedValue,
        intentDigest: intent.digest, completionDigest: completion.digest, committedDigest: committed.digest,
        memberIntent, journalFingerprint: guards.fingerprint, checkpoint: before.transaction, batchState: before,
        checkedAtMs, expiryIntentFields: { requestId, batchIntentDigest: batchDigest,
          archiveIntentDigest: intent.digest, archiveCompletionDigest: completion.digest,
          archiveCommittedDigest: committed.digest, manifestDigest: archive.digest,
          expiresAtMs: expiry.expiresAtMs, decisionAtMs: checkedAtMs,
          journalFingerprint: guards.fingerprint, epoch: intentValue.epoch } };
    } catch (_) { return null; }
  }
  function inspectLegacyExpiry({ requestId, batchIntentDigest } = {}) {
    const unknown = () => Object.freeze({ state: 'unknown', expiresAtMs: null, readOnly: true, authority: false });
    try {
      if (typeof requestId !== 'string' || !ID.test(requestId) ||
          typeof batchIntentDigest !== 'string' || !HASH.test(batchIntentDigest)) return unknown();
      const value = journal.inspectNativeOnlyHistoryCandidates(guards =>
        legacyExpiryEvidence(requestId, batchIntentDigest, guards));
      if (!value) return unknown();
      return Object.freeze({ state: value.state, expiresAtMs: value.expiresAtMs, readOnly: true, authority: false });
    } catch (_) { return unknown(); }
  }
  function planLegacyExpiry({ requestId, batchIntentDigest } = {}) {
    if (typeof requestId !== 'string' || !ID.test(requestId) ||
        typeof batchIntentDigest !== 'string' || !HASH.test(batchIntentDigest)) fail();
    const value = journal.inspectNativeOnlyHistoryCandidates(guards =>
      legacyExpiryEvidence(requestId, batchIntentDigest, guards));
    if (!value || value.state !== 'due') fail();
    return makePlan(value.batchState.control, { action: 'legacy-expire', requestId, batchIntentDigest,
      witness: value, state: value.batchState, fingerprint: value.journalFingerprint });
  }
  function expireLegacySelected(proposed, guards, control, lease, capabilitySink, lockToken) {
    const state = batchState(lockToken, lease);
    if (!state || state.requestHighWater !== proposed.state.requestHighWater ||
        state.operationHighWater !== proposed.state.operationHighWater ||
        !equal(state.transaction, proposed.state.transaction) || guards.fingerprint !== proposed.fingerprint) fail();
    const current = legacyExpiryEvidence(proposed.requestId, proposed.batchIntentDigest, guards,
      state, lockToken, lease);
    if (!current || current.state !== 'due' || current.expiresAtMs !== proposed.witness.expiresAtMs ||
        current.archive.digest !== proposed.witness.archive.digest ||
        current.completionDigest !== proposed.witness.completionDigest ||
        current.committedDigest !== proposed.witness.committedDigest) fail();
    const expiryIntent = buildLegacyExpiryIntent(current.expiryIntentFields);
    const pending = writePending(control.root, expiryIntent);
    if (pending.digest !== sha(canonical(expiryIntent))) fail();
    const capability = Object.freeze({});
    const owned = { handle, active: true, lease, data: { common, requestId: proposed.requestId, operationId: null,
      action: 'expire', intentDigest: pending.digest, scopeId: '0'.repeat(64), floor: 0,
      manifestDigest: current.archive.digest } };
    capabilities.set(capability, owned);
    capabilitySink.value = owned;
    controlApi.beginSourceHistoryTransaction(handle, capability);
    if (!bundle.removeArchive(proposed.requestId, capability)) fail();
    const witness = { version: 1, action: 'legacy-expiry', intent: expiryIntent,
      intentDigest: pending.digest, decisionAtMs: current.checkedAtMs };
    const audit = path.join(control.root, 'batches', proposed.batchIntentDigest);
    const completionDigest = writeBatchRecord(audit, `legacy-expiry-${proposed.requestId}.json`, witness);
    owned.data.completionDigest = completionDigest;
    Object.assign(owned.data, { legacyBatchDigest: proposed.batchIntentDigest,
      legacyArchiveCompletionDigest: current.completionDigest,
      legacyArchiveCommittedDigest: current.committedDigest, legacyManifestDigest: current.archive.digest,
      legacyExpiryWitnessDigest: completionDigest, legacyExpiresAtMs: expiryIntent.expiresAtMs,
      legacyIntentDigest: pending.digest, legacyDecisionAtMs: current.checkedAtMs });
    removePending(control.root, pending);
    controlApi.completeSourceHistoryTransaction(handle, capability, completionDigest);
    return Object.freeze({ state: 'expired' });
  }
  function archiveSelected(proposed, guards, control, lease, capabilitySink) {
    const { inspectPr, operations } = guards;
    const { requestId, operationId } = proposed;
    const proof = proofFor(requestId, operationId);
    let picked = null;
    if (operationId === null) {
      if (guards.fingerprint !== proposed.nativeJournalFingerprint) fail();
      if (hasNativeDependency(guards, requestId, proof.owner)) fail();
    } else {
      const current = operations.find(op => op.operationId === operationId);
      picked = inspectPr(operationId);
      if (!current || !boundIdentityMatches(proof, picked, operationId) || picked.scopeId !== operationScope(current) ||
          JSON.stringify(current) !== JSON.stringify(proposed.operation)) fail();
    }
    const snapshot = bundle.capture(requestId, operationId);
    requireProofSnapshot(proof, snapshot);
    if (JSON.stringify(proof) !== JSON.stringify(proposed.proof) ||
        JSON.stringify(snapshot) !== JSON.stringify(proposed.snapshot)) fail();
    const adoptedAtMs = clock();
    if (!Number.isSafeInteger(adoptedAtMs) || adoptedAtMs < 0) fail();
    const preflight = picked ? controlApi.preflightSourceHistoryGenerationFloor(handle, picked.scopeId, picked.generation) : null;
    const floor = preflight?.floor ?? 0;
    if (picked && JSON.stringify(preflight.catalog) !== JSON.stringify(proposed.floorCatalog)) fail();
    const pending = writePending(control.root, { version: 2, action: 'archive', requestId, operationId,
      scopeId: picked?.scopeId ?? '0'.repeat(64), generation: picked?.generation ?? 0, proofDigest: sha(canonical(proof)),
      nativeProof: proof, snapshotDigest: sha(canonical(snapshot)), adoptedAtMs });
    const capability = Object.freeze({});
    const owned = { handle, active: true, lease, data: { common, requestId, operationId, action: 'archive',
      intentDigest: pending.digest, scopeId: picked?.scopeId ?? '0'.repeat(64), floor,
      snapshotDigest: sha(canonical(snapshot)), adoptedAtMs } };
    capabilities.set(capability, owned);
    capabilitySink.value = owned;
    controlApi.beginSourceHistoryTransaction(handle, capability);
    if (picked) controlApi.advanceSourceHistoryGenerationFloor(handle, picked.scopeId, floor, pending.digest, capability);
    const archived = bundle.moveToArchive(snapshot, capability);
    if (archived.manifest.requestId !== requestId || archived.manifest.operationId !== operationId) fail();
    const completionDigest = archived.digest;
    owned.data.completionDigest = completionDigest;
    removePending(control.root, pending);
    controlApi.completeSourceHistoryTransaction(handle, capability, completionDigest);
    return Object.freeze({ state: 'archived' });
  }
  function expireSelected(proposed, operations, control, lease, capabilitySink) {
    const { requestId } = proposed, current = bundle.readArchive(requestId);
    if (!current || current.digest !== proposed.archive.digest) fail();
    const witness = expiryWitness(requestId, current, control, operations);
    if (JSON.stringify(witness) !== JSON.stringify(proposed.witness)) fail();
    const pending = writePending(control.root, { version: 2, action: 'expire', requestId,
      scopeId: witness.binding?.scopeId ?? '0'.repeat(64), generation: witness.binding?.generation ?? 0,
      operationId: current.manifest.operationId, manifestDigest: current.digest, expiresAtMs: witness.expiryAt });
    const capability = Object.freeze({});
    const owned = { handle, active: true, lease, data: { common, requestId, operationId: current.manifest.operationId,
      action: 'expire', intentDigest: pending.digest, scopeId: witness.binding?.scopeId ?? '0'.repeat(64),
      floor: witness.binding?.generation ?? 0, snapshotDigest: current.manifest.snapshotDigest,
      manifestDigest: current.digest } };
    capabilities.set(capability, owned);
    capabilitySink.value = owned;
    controlApi.beginSourceHistoryTransaction(handle, capability);
    if (!bundle.removeArchive(requestId, capability)) fail();
    const completionDigest = sha(canonical(witness));
    owned.data.completionDigest = completionDigest;
    removePending(control.root, pending);
    controlApi.completeSourceHistoryTransaction(handle, capability, completionDigest);
    return Object.freeze({ state: 'expired' });
  }
  function writeBatchRecord(directory, name, value) {
    const parent = path.dirname(directory);
    if (!fs.existsSync(parent)) {
      fs.mkdirSync(parent, { mode: 0o700 });
      fsyncDirectory(fs, path.dirname(parent));
    }
    trustedDirectory(parent, { privateMode: true });
    if (!fs.existsSync(directory)) {
      fs.mkdirSync(directory, { mode: 0o700 });
      fsyncDirectory(fs, parent);
    }
    trustedDirectory(directory, { privateMode: true });
    writeExclusivePrivateFile(path.join(directory, name), canonical(value), { maxBytes: MAX_PENDING });
    fsyncDirectory(fs, directory);
    const read = readPrivateRegularFile(path.join(directory, name), { maxBytes: MAX_PENDING });
    if (read.text !== JSON.stringify(value)) fail();
    return sha(read.bytes);
  }
  function batchSelected(proposed, guards, control, lease, capabilitySink, lockToken) {
    const state = batchState(lockToken, lease);
    if (!state || sha(canonical(state.control)) !== proposed.inspected.epoch ||
        state.requestHighWater !== proposed.state.requestHighWater ||
        state.operationHighWater !== proposed.state.operationHighWater ||
        sha(canonical(state.transaction)) !== sha(canonical(proposed.state.transaction)) ||
        guards.fingerprint !== proposed.fingerprint) fail();
    const inspected = controlApi.inspectIsolatedSourceHistoryCohort(handle, proposed.cohort, lockToken, lease);
    if (inspected.epoch !== proposed.inspected.epoch) fail();
    const currentMembers = proposed.members.map(member => {
      const proof = proofFor(member.requestId, null), snapshot = bundle.capture(member.requestId, null);
      requireProofSnapshot(proof, snapshot);
      if (JSON.stringify(proof) !== JSON.stringify(member.proof) ||
          JSON.stringify(snapshot) !== JSON.stringify(member.snapshot) ||
          !matchesAdoptionInventory(inspected.members.find(item => item.requestId === member.requestId), snapshot) ||
          bundle.readArchive(member.requestId)) fail();
      return member;
    });
    batchDependencies(guards, currentMembers);
    const members = currentMembers.map(({ requestId, intentDigest, snapshotDigest }) =>
      ({ requestId, intentDigest, snapshotDigest }));
    const value = batchIntent('archive-batch', { ...state, epoch: proposed.inspected.epoch },
      guards.fingerprint, members);
    const pending = writePending(control.root, value);
    const capability = Object.freeze({});
    const owned = { handle, active: true, lease, data: { common, requestId: value.requestId, operationId: null,
      action: 'archive-batch', intentDigest: pending.digest, scopeId: value.scopeId, floor: 0,
      outerDigest: pending.digest, outerRequestId: value.requestId, archiveClock: clock } };
    capabilities.set(capability, owned);
    capabilitySink.value = owned;
    controlApi.beginSourceHistoryTransaction(handle, capability);
    const completedMembers = [];
    for (const member of currentMembers) {
      const memberCapability = Object.freeze({});
      const memberOwned = { handle, active: true, lease, data: { ...owned.data, memberRequestId: member.requestId,
        requestId: value.requestId, snapshotDigest: member.snapshotDigest, adoptedAtMs: member.adoptedAtMs,
        memberIntent: member.memberIntent } };
      capabilities.set(memberCapability, memberOwned);
      const archived = bundle.moveToArchive(member.snapshot, memberCapability);
      memberOwned.active = false;
      if (!archived || archived.manifest.requestId !== member.requestId) fail();
      completedMembers.push({ requestId: member.requestId, intentDigest: member.intentDigest,
        snapshotDigest: member.snapshotDigest, manifestDigest: archived.digest,
        identity: archived.manifest.native.identity });
    }
    const adoptedAtMs = clock();
    if (!Number.isSafeInteger(adoptedAtMs) || adoptedAtMs < Math.max(...currentMembers.map(member =>
      member.adoptedAtMs))) fail();
    const audit = path.join(control.root, 'batches', pending.digest);
    writeBatchRecord(audit, 'archive-intent.json', value);
    const completion = { version: 1, action: 'archive-batch', intentDigest: pending.digest,
      epoch: value.epoch, journalFingerprint: value.journalFingerprint, adoptedAtMs, members: completedMembers };
    const completionDigest = writeBatchRecord(audit, 'archive-completion.json', completion);
    owned.data.completionDigest = completionDigest;
    removePending(control.root, pending);
    controlApi.completeSourceHistoryTransaction(handle, capability, completionDigest);
    const checkpoint = batchState(lockToken, lease)?.transaction;
    if (!checkpoint || checkpoint.phase !== 'completed' || checkpoint.intentDigest !== pending.digest ||
        checkpoint.resultDigest !== completionDigest) fail();
    const receipt = Object.freeze({});
    receipts.set(receipt, { handle, outerDigest: pending.digest, completionDigest,
      requestHighWater: value.requestHighWater, operationHighWater: value.operationHighWater,
      fingerprint: value.journalFingerprint, epoch: value.epoch, checkpoint,
      members: currentMembers.map((member, i) => ({
        requestId: member.requestId, proof: member.proof, intentDigest: member.intentDigest,
        manifestDigest: completedMembers[i].manifestDigest
      })) });
    return Object.freeze({ state: 'archived', count: 4, batchIntentDigest: pending.digest, receipt });
  }
  function restoreBatchSelected(proposed, guards, control, lease, capabilitySink, lockToken) {
    const saved = proposed.saved, state = batchState(lockToken, lease);
    requireRestoreCapacity();
    const current = verifyCompletedArchive(saved, state, guards);
    const audit = path.join(control.root, 'batches', saved.outerDigest);
    const value = batchIntent('restore-batch', { ...state, epoch: saved.epoch },
      guards.fingerprint, current.map(({ requestId, intentDigest, manifestDigest }) =>
        ({ requestId, intentDigest, manifestDigest })));
    const pending = writePending(control.root, value);
    const capability = Object.freeze({});
    const owned = { handle, active: true, lease, data: { common, requestId: value.requestId, operationId: null,
      action: 'restore-batch', intentDigest: pending.digest, scopeId: value.scopeId, floor: 0,
      outerDigest: pending.digest, outerRequestId: value.requestId } };
    capabilities.set(capability, owned);
    capabilitySink.value = owned;
    controlApi.beginSourceHistoryTransaction(handle, capability);
    const restored = [];
    for (const member of current) {
      const memberCapability = Object.freeze({});
      const memberOwned = { handle, active: true, lease, data: { ...owned.data,
        memberRequestId: member.requestId, memberIntentDigest: member.intentDigest,
        manifestDigest: member.manifestDigest } };
      capabilities.set(memberCapability, memberOwned);
      restored.push(bundle.restoreBatchMember(member.requestId, member.manifestDigest, memberCapability));
      memberOwned.active = false;
    }
    const completion = { version: 1, action: 'restore-batch', intentDigest: pending.digest,
      archiveIntentDigest: saved.outerDigest, archiveCompletionDigest: saved.completionDigest,
      members: restored };
    writeBatchRecord(audit, 'restore-intent.json', value);
    const witnessDigest = writeBatchRecord(audit, 'restore-completion.json', completion);
    owned.data.completionDigest = witnessDigest;
    removePending(control.root, pending);
    controlApi.completeSourceHistoryTransaction(handle, capability, witnessDigest);
    return Object.freeze({ state: 'restored', count: 4 });
  }
  function apply(plan) {
    const proposed = plans.get(plan);
    if (!proposed) fail();
    if (proposed.action === 'legacy-expire') plans.delete(plan);
    verifySourceRetentionTestRepository(handle);
    const lease = acquireSourceSupervisionAdmission(handle.cwd, 'maintenance');
    const cap = {};
    try {
      const allocation = proposed.action === 'archive' && proposed.operationId === null ||
        proposed.action === 'archive-batch' || proposed.action === 'restore-batch' ||
        proposed.action === 'legacy-expire'
        ? journal.withNativeOnlyHistoryAllocation.bind(journal) : journal.withSourceHistoryAllocation.bind(journal);
      const result = allocation(guards => {
        assertSourceSupervisionAdmission(lease, handle.cwd, 'maintenance');
        const control = assertSourceHistoryIdle(common);
        if (!control || sha(canonical(control)) !== proposed.control) fail();
        const batchAction = proposed.action === 'archive-batch' || proposed.action === 'restore-batch' ||
          proposed.action === 'legacy-expire';
        const locks = batchAction
          ? controlApi.acquireIsolatedSourceHistoryBatchCounterLocks(handle, lease) : null;
        try {
          const value = proposed.action === 'archive' ? archiveSelected(proposed, guards, control, lease, cap)
          : proposed.action === 'expire' ? expireSelected(proposed, guards.operations, control, lease, cap)
            : proposed.action === 'archive-batch' ? batchSelected(proposed, guards, control, lease, cap, locks)
              : proposed.action === 'restore-batch' ? restoreBatchSelected(proposed, guards, control, lease, cap, locks)
                : expireLegacySelected(proposed, guards, control, lease, cap, locks);
          if (cap.value) cap.value.active = false;
          return value;
        } finally {
          if (locks) controlApi.releaseIsolatedSourceHistoryBatchCounterLocks(handle, lease, locks);
        }
      });
      plans.delete(plan);
      return result;
    } finally {
      if (cap.value) cap.value.active = false;
      lease.release();
    }
  }
  function inspectPending() {
    const root = path.join(common, SOURCE_HISTORY_ROOT);
    try { fs.lstatSync(root); } catch (error) {
      try {
        if (error.code === 'ENOENT' && !assertSourceHistoryIdle(common)) return Object.freeze({ state: 'none', count: 0 });
      } catch (_) { /* A missing adopted root is not an idle legacy repository. */ }
      return Object.freeze({ state: 'unknown', count: 0 });
    }
    try {
      fs.lstatSync(path.join(root, SOURCE_HISTORY_PENDING));
      const pending = exactPending(root);
      return Object.freeze({ state: 'blocked', count: 1, action: pending.value.action });
    } catch (error) {
      if (error.code === 'ENOENT') {
        try {
          assertSourceHistoryIdle(common);
          return Object.freeze({ state: 'none', count: 0 });
        } catch (_) { return Object.freeze({ state: 'unknown', count: 0 }); }
      }
      return Object.freeze({ state: 'unknown', count: 1 });
    }
  }
  function readArchive(requestId) {
    if (typeof requestId !== 'string' || !ID.test(requestId)) fail();
    const archive = bundle.readArchive(requestId);
    return archive && Object.freeze({ ...archive, readOnly: true, authority: false });
  }
  return Object.freeze({ planArchive, planExpiry, planLegacyArchiveBatch, planLegacyRestoreBatch,
    inspectLegacyExpiry, planLegacyExpiry,
    apply, readArchive, inspectPending });
}

module.exports = { createIsolatedSourceHistoryCoordinator, verifySourceHistoryTransactionCapability };
