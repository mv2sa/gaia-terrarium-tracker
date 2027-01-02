'use strict';

const { isDeepStrictEqual } = require('node:util');
const { hasTargetReview, reviewMatches } = require('./target-review');
const { isLinkedLedger } = require('./conflict-check');
const weightFailures = new Set(['RESTORE_WEIGHT_INVALID', 'RESTORE_WEIGHT_VERSION_UNSUPPORTED', 'RESTORE_CONFLICT']);

// Only the trailing publication of a previously absent linked ledger can
// precede its checkpoint. Resume compares the actual target in conflict-check.
function lostLink(claim, disk) {
  const previous = claim.record;
  if (claim.attempt || claim.removing || claim.terminal || claim.release || claim.abortOnly ||
      previous.status !== 'interrupted' || disk.status !== 'interrupted') return false;
  const last = previous.filesWritten.at(-1);
  return last && previous.registryPlan && previous.rewriteDigest && hasTargetReview(previous) &&
    previous.targetSnapshots[last] === null && isLinkedLedger(last) &&
    isDeepStrictEqual(disk, { ...previous, filesWritten: previous.filesWritten.slice(0, -1) });
}

function missingReview(previous, disk) {
  const reduced = { ...previous };
  for (const key of ['reviewId', 'zoneSnapshots', 'targetSnapshots']) {
    if (!Object.hasOwn(disk, key)) delete reduced[key];
  }
  if (reduced.targetSnapshots) {
    reduced.targetSnapshots = Object.fromEntries(Object.entries(reduced.targetSnapshots)
      .filter(([key]) => Object.hasOwn(disk.targetSnapshots, key)));
  }
  return !hasTargetReview(disk) && isDeepStrictEqual(reduced, disk);
}

// A live diagnostic, or an intended write that never reached persistence,
// cannot advance a record. GET can use the same comparison without adoption.
function endpoint(state, disk) {
  if (!disk || !state) return;
  if (state.attempt && isDeepStrictEqual(disk, state.attempt)) return state.attempt;
  if (isDeepStrictEqual(disk, state.record)) return state.record;
}

// Only one ordinary lock can be live per physical staging directory. A mount
// without its own observation of that incarnation never inherits its authority.
const ordinaryOwners = new Map();

function ordinaryRecords({ read, absent, snapshot, uncertain, plain, uploads, owner, notify, missing,
  stagingKey, captures, digest, lockFor, recordIdentity, references, sameReferences, settle }) {
  const records = new WeakMap();
  const lookup = id => {
    const claim = ordinaryOwners.get(stagingKey());
    return claim?.id === id ? claim : undefined;
  };
  const unregistered = job => plain(job) && job.status === 'previewed' && !records.has(job) && !uploads.has(job);
  const applies = job => plain(job) && (job.previewedAt != null || ['previewed', 'interrupted'].includes(job.status));
  function blocker(except) {
    const claim = ordinaryOwners.get(stagingKey());
    if (claim && (claim.id !== except || claim.removing)) return claim.id;
  }
  function remember(job, record = snapshot(job)) {
    const prior = records.get(job);
    const state = { record, claim: prior?.claim, completed: prior?.completed, completing: prior?.completing };
    if (record.status === 'previewed') state.refs = references(job);
    if (state.claim && record.status === 'interrupted') Object.assign(state, { projection: record, refs: references(job) });
    records.set(job, state);
  }
  function create(job, record, lock) {
    if (ordinaryOwners.has(stagingKey())) uncertain();
    const claim = { id: job.id, record, logical: digest(lock), history: new Set([digest(record)]) };
    ordinaryOwners.set(stagingKey(), claim);
    return claim;
  }
  function verify(job, state, removing = false) {
    const claim = lookup(job.id);
    if (claim !== state?.claim || state?.observer) uncertain();
    const lock = lockFor(job, Boolean(claim));
    if (!claim) {
      if (state?.completing ? !lock || !isDeepStrictEqual(owner(lock), state.completing) : lock) uncertain();
      return;
    }
    if (claim.removing) {
      if (!removing || lock || !isDeepStrictEqual(recordIdentity(job), claim.removing)) uncertain();
    } else {
      captures.finish(claim);
      if (!lock || !isDeepStrictEqual(owner(lock), claim.proof)) uncertain();
    }
    return lock;
  }
  function acquire(job, open) {
    const state = records.get(job);
    if (!state) uncertain();
    verify(job, state);
    const lock = captures.reserve(capture => open((created, fd) => {
      state.claim = create(job, state.record, created);
      return capture(state.claim, fd);
    }));
    if (!state.claim || !isDeepStrictEqual(verify(job, state), lock)) uncertain();
    return lock;
  }
  function interrupted(job, lock) {
    const disk = read(job);
    const live = snapshot(job);
    if (!disk) return;
    const projected = { ...disk, status: 'interrupted' };
    if (job.recoveryAbortRequired) Object.assign(projected, { recoveryAbortRequired: true, error: job.error });
    if (!isDeepStrictEqual(live, projected)) return;
    let claim = lookup(job.id);
    if (lock?.jobId === job.id && !claim) {
      const proof = owner(lock);
      claim = create(job, disk, lock);
      claim.proof = proof;
      claim.legacy = !Object.hasOwn(lock, 'token');
    }
    const state = { record: disk, projection: live, claim, refs: references(job) };
    if (claim?.record.status === 'applied' && isDeepStrictEqual(claim.record, disk)) {
      records.set(job, { ...state, observer: true });
      return;
    }
    verify(job, state, true);
    if (claim && !endpoint(claim, disk)) {
      if (claim.attempt || claim.removing || claim.record.status !== 'interrupted' || disk.status !== 'interrupted') uncertain();
      // Keep the peer's stronger record intact. Only this freshly swept
      // object can use the narrower predecessor while the owner is unchanged.
      if (lostLink(claim, disk)) state.linkPredecessor = claim.record;
      else if (missingReview(claim.record, disk)) state.displayOnly = claim.record;
      else uncertain();
    }
    records.set(job, state);
  }
  function legacyReview(job) {
    const state = records.get(job);
    if (!state?.claim || state.record.status !== 'interrupted' || hasTargetReview(job) || job.recoveryAbortRequired) return false;
    const { record, claim } = state;
    verify(job, state);
    return (claim.record === state.displayOnly || endpoint(claim, record)) && sameReferences(job, state.refs) &&
      isDeepStrictEqual(snapshot(job), record) && isDeepStrictEqual(read(job), record);
  }
  function diagnostic(job) {
    if (!plain(job) || job.encryption) return false;
    const state = records.get(job) ?? uploads.get(job);
    const record = state?.record;
    if (!record || state.attempt || state.displayOnly || state.linkPredecessor) return false;
    if (record.status === 'failed' && weightFailures.has(record.error?.code) && record.previewedAt === null && job.status === 'previewed' &&
        Number.isSafeInteger(job.previewedAt) && isDeepStrictEqual(snapshot(job), { ...record, status: 'previewed', previewedAt: job.previewedAt })) {
      verify(job, state);
      return isDeepStrictEqual(read(job), record);
    }
    if (!state.claim || record.status !== 'interrupted' || !sameReferences(job, state.refs)) return false;
    const extra = job.filesWritten.at(-1);
    if (!/^notes\/[^/]+\/enclosure_baseline\.txt$/.test(extra) || !hasTargetReview(record) ||
        !Object.hasOwn(record.baselineJsonSnapshots, extra.replace(/\.txt$/, '.json')) ||
        !isDeepStrictEqual(snapshot(job), { ...record, filesWritten: [...record.filesWritten, extra] })) return false;
    verify(job, state);
    return Boolean(endpoint(state.claim, record) && isDeepStrictEqual(read(job), record));
  }
  async function validateDiagnostic(job, mode, req, context, jobs) {
    if (job.reviewId && !reviewMatches(job, req)) return;
    const stillCurrent = admission(job, jobs, references, () => lookup(job.id), () => records.get(job)?.record);
    const copy = snapshot(job);
    const upload = await context.verifyRestoreJobUploadForApply(copy);
    if (!upload.ok || !stillCurrent() || !diagnostic(job)) return;
    const result = await context.buildRestoreJobConflictCheck(upload.uploadPath, mode, copy,
      context.restoreLegacyPathRewritesFromRequest(req), context.conflictContext);
    if (!result.ok && weightFailures.has(result.body.code) &&
        stillCurrent() && diagnostic(job)) return result;
  }
  function start(job) {
    if (!plain(job) || job.status === 'interrupted' || records.has(job)) return;
    const upload = uploads.get(job);
    if (upload) remember(job, upload.record);
    else if (job.status === 'uploaded' && job.previewedAt == null && missing(job)) records.set(job, { first: true });
    else uncertain();
  }
  function check(job, advance) {
    if (!applies(job)) return;
    const state = records.get(job) ?? uploads.get(job);
    if (!state) uncertain();
    if (job.status === 'aborted') {
      if (!absent(job)) uncertain();
      return;
    }
    if (state.first && !state.attempt && missing(job)) return;
    const disk = read(job);
    // A lifecycle repair may have been journaled directly after upload.
    if (!records.has(job) && job.registryPlan && !job.reviewId && job.status === 'interrupted' &&
        state.record.status === 'uploaded' && state.record.sha256 === job.sha256 && state.record.createdAt === job.createdAt &&
        isDeepStrictEqual(snapshot(job), disk)) {
      if (advance) remember(job, disk);
      return disk;
    }
    const current = endpoint(state, disk);
    if (!current || (state.claim && !endpoint(state.claim, disk) && state.linkPredecessor !== state.claim.record)) uncertain();
    if (job.status === 'interrupted' && job.reapprovalRequired && current.status === 'previewed' && !state.claim) uncertain();
    if (advance) {
      if (state.claim || lookup(job.id)) verify(job, state, true);
      if (state.claim?.attempt && isDeepStrictEqual(state.claim.attempt, current)) {
        state.claim.record = current;
        state.claim.history.add(digest(current));
        delete state.claim.attempt;
      }
      state.record = current;
      delete state.attempt;
    }
    return disk;
  }
  function write(job, commit) {
    const state = records.get(job);
    if (!state) uncertain();
    const submitted = snapshot(job);
    const { claim, released } = state;
    if (state.completed && job.completionPersistPending && job.status === 'applied' && !state.completing) {
      const lock = lockFor(job);
      if (lock) state.completing = owner(lock);
    }
    if (job.status === 'failed') state.diagnostic = submitted;
    check(job, true);
    verify(job, state);
    state.attempt = submitted;
    if (claim) claim.attempt = submitted;
    commit();
    verify(job, state);
    if (!isDeepStrictEqual(read(job), submitted)) uncertain();
    if (claim) {
      claim.record = submitted;
      claim.history.add(digest(submitted));
      delete claim.attempt;
    }
    remember(job, submitted);
    if (released && job.status === 'failed') {
      // The outer preflight cleanup can acknowledge this verified release once more.
      records.get(job).released = released;
      notify(submitted, { ordinary: released, diagnostic: true }, undefined, true);
    }
  }
  function exact(job) {
    if (!applies(job)) return true;
    const state = records.get(job) ?? uploads.get(job);
    if (!state) return false;
    try {
      const disk = check(job, false);
      if (job.status === 'aborted') return true;
      verify(job, state, true);
      if (state.projection && !sameReferences(job, state.refs)) return false;
      const live = snapshot(job);
      return isDeepStrictEqual(live, disk) || (isDeepStrictEqual(disk, state.record) &&
        (isDeepStrictEqual(live, state.projection) || isDeepStrictEqual(live, state.diagnostic)));
    } catch { return false; }
  }
  function confirmed(job) {
    try {
      if (applies(job) && !exact(job)) return false;
      if (job.status === 'aborted') return absent(job);
      return isDeepStrictEqual(snapshot(job), read(job));
    } catch { return false; }
  }
  function writable(job) {
    check(job, false);
    if (applies(job)) verify(job, records.get(job) ?? uploads.get(job));
  }
  function ready(job) {
    try {
      if (!applies(job)) return true;
      const state = records.get(job);
      if (!state || (state.projection && !exact(job))) return false;
      verify(job, state);
      return true;
    } catch { return false; }
  }
  function release(job, unlock, remove) {
    const state = records.get(job);
    const claim = state?.claim;
    if (!claim) {
      if (!remove && state?.released && job.status === 'failed' && state.record.status === 'failed' &&
          !lookup(job.id) && !lockFor(job, true) && isDeepStrictEqual(snapshot(job), check(job, false))) {
        delete state.released;
        return;
      }
      if (remove || !state?.completed || !state.completing || job.status !== 'applied' || lookup(job.id)) uncertain();
      verify(job, state);
      if (!unlock(lockFor(job).token)) uncertain();
      delete state.completing;
      return;
    }
    let record = claim.record;
    if (record.status === 'applied' || job.status === 'applied') {
      settle(job.id, claim, () => {
        if (record.status !== 'applied' || remove || state.observer || claim.removing || state.attempt || claim.attempt || !claim.proof ||
            lookup(job.id) !== claim || records.get(job) !== state || state.claim !== claim ||
            claim.record !== record || state.record !== record ||
            !isDeepStrictEqual(snapshot(job), record) || !isDeepStrictEqual(read(job), record)) uncertain();
      });
    } else {
      const lock = verify(job, state, Boolean(remove));
      record = check(job, true);
      if (!isDeepStrictEqual(record, claim.record) || (remove && !exact(job))) uncertain();
      if (!claim.removing) {
        const identity = remove && recordIdentity(job);
        if (!unlock(lock.token)) uncertain();
        if (remove) claim.removing = identity;
      }
      if (lockFor(job, true) || !isDeepStrictEqual(read(job), record)) uncertain();
      if (remove) {
        verify(job, state, true);
        remove();
        if (!absent(job) || lockFor(job, true)) uncertain();
      }
    }
    ordinaryOwners.delete(stagingKey());
    delete state.claim;
    state.completed = record.status === 'applied';
    if (!remove && !state.completed) state.released = claim;
    notify(record, { ordinary: claim }, undefined, true);
  }
  function settled(job, record, { ordinary: claim, diagnostic }) {
    const state = records.get(job);
    if ((diagnostic ? state?.released : state?.claim) !== claim || !claim.history.has(digest(state.record)) ||
        !state.projection || !sameReferences(job, state.refs) || !isDeepStrictEqual(snapshot(job), state.projection)) return false;
    delete state.claim;
    if (claim.removing) Object.assign(job, { status: 'aborted', error: null });
    else {
      for (const key of Object.keys(job)) if (!Object.hasOwn(record, key)) delete job[key];
      Object.assign(job, snapshot(record));
      remember(job, record);
      if (!diagnostic && record.status !== 'applied') {
        records.set(job, { record, projection: snapshot(job), refs: references(job), released: claim });
      }
    }
    return true;
  }
  return { remember, start, interrupted, check, write, exact, confirmed, release, settled, acquire, writable, legacyReview, diagnostic,
    state: job => records.get(job), validateDiagnostic,
    predecessor: job => records.get(job)?.record,
    unregistered, lookup, blocker, ready, owns: job => Boolean(records.get(job)?.claim) };
}

// Compare the registered object, its frozen review and the exact local and
// shared predecessors. A different job in the same directory is independent.
function admission(job, jobs, references, getClaim, getRecord) {
  const id = job.id;
  const live = JSON.stringify(job);
  const refs = references(job);
  const claim = getClaim();
  const previous = JSON.stringify(getRecord());
  return () => jobs.get(id) === job && getClaim() === claim && live === JSON.stringify(job) &&
    previous === JSON.stringify(getRecord()) && references(job).every((value, i) => value === refs[i]);
}

function guardedProjection(record) {
  const expected = { ...record };
  if (expected.externalAtomicHold) {
    expected.encryptedCleanupPending ??= { code: 'RESTORE_DATASET_UNSETTLED',
      attempts: [{ name: expected.externalAtomicHold.attempt, quiescent: false }] };
  }
  return expected;
}

const accountingWarning = { code: 'BACKUP_KEY_ACCOUNTING_UNCERTAIN' };
function terminalUpdate(claim, candidate) {
  const updated = { ...claim.terminal };
  for (const name of ['encryptedCleanupPending', 'externalAtomicHold']) {
    if (Object.hasOwn(candidate, name)) updated[name] = candidate[name];
    else delete updated[name];
  }
  if (!updated.keyAccountingWarning && candidate.keyAccountingWarning) updated.keyAccountingWarning = accountingWarning;
  return isDeepStrictEqual(updated, candidate) &&
    (!candidate.externalAtomicHold || isDeepStrictEqual(candidate.externalAtomicHold, claim.hold));
}

// Read-only exceptions never enroll a replacement review, discharge a hold,
// or turn a changed local projection into a writable record.
function recoveryViews({ saved, ordinary, shared, read, snapshot, sameReferences, pending, predecessor, matchesMirror, owned, lockPath, fs }) {
  function cancelOnly(job) {
    if (job.status !== 'interrupted' || pending.has(job) || shared.lookup(job.id)) return false;
    if (!job.reapprovalRequired) return ordinary.legacyReview(job);
    const state = saved.get(job) ?? ordinary.state(job);
    if (state?.record.status !== 'previewed' || !state.refs || !sameReferences(job, state.refs) ||
        !['additive', 'overwrite'].includes(job.mode) || ordinary.lookup(job.id) || fs.existsSync(lockPath)) return false;
    const expected = { ...state.record, status: 'interrupted', mode: job.mode, reapprovalRequired: true };
    return isDeepStrictEqual(snapshot(job), expected) && isDeepStrictEqual(read(job), state.record);
  }
  function held(job, mode) {
    if (job.status !== 'applied' || !job.encryptedCleanupPending || pending.has(job) || job.completionPersistPending) return false;
    const claim = owned(job);
    if (claim?.phase !== 'synced' || claim.release !== 'finish' || !claim.terminal || claim.terminal.mode !== mode) return false;
    const { disk } = predecessor(job, false);
    const state = saved.get(job);
    if (!isDeepStrictEqual(claim.record, claim.terminal) || !sameReferences(job, state.refs)) return false;
    const live = snapshot(job);
    if (job.keyAccountingWarningPersistPending && isDeepStrictEqual(live, state.proposal) &&
        isDeepStrictEqual(live, { ...claim.terminal, keyAccountingWarning: accountingWarning })) {
      return isDeepStrictEqual(disk, claim.terminal) || isDeepStrictEqual(disk, live);
    }
    return matchesMirror(job, claim) && isDeepStrictEqual(live, claim.terminal) && isDeepStrictEqual(disk, claim.terminal);
  }
  return { cancelOnly, held };
}

module.exports = { endpoint, ordinaryRecords, admission, guardedProjection, terminalUpdate, recoveryViews, lostLink };
