'use strict';

const { previewKeeperContinuityArchive } = require('../continuity-archive');
const { isDeepStrictEqual } = require('node:util');
const { createHash } = require('node:crypto');

function validPlan(job) {
  const plan = job?.continuityPlan;
  return plan?.archive_scope === 'keeper_continuity' && plan.archive_sha256 === job.sha256 &&
    /^[a-f0-9]{64}$/.test(job.sha256) && Number.isInteger(plan.event_count) &&
    plan.event_count >= 0 && plan.event_count <= 10000 && Number.isFinite(job.previewedAt);
}

// A legacy duplicate-only publication can have an explicit null mode. Only
// its complete, matching receipt proves the additive binding.
function published(job) {
  const result = job.result;
  const count = job.continuityPlan.event_count;
  return Number.isFinite(job.continuityCheckpoint.at) && Number.isFinite(job.appliedAt) &&
    result?.success === true && result.job_id === job.id && result.archive_scope === 'keeper_continuity' &&
    (result.id === undefined || result.id === job.id) && (result.status === undefined || result.status === 'applied') &&
    !result.recovery_required && !result.completion_pending && !result.persistence_warning && !result.cleanup_warning &&
    (result.mode === undefined || result.mode === 'additive') && (result.sha256 === undefined || result.sha256 === job.sha256) &&
    result.event_count === count && result.result_count === count &&
    Number.isInteger(result.additions) && result.additions >= 0 && Number.isInteger(result.no_ops) &&
    result.no_ops >= 0 && result.additions + result.no_ops === count &&
    (job.mode === 'additive' || (job.mode === null && result.additions === 0));
}

// The intent binds one exact clean predecessor to the original lock. It
// carries no checkpoint, mode, event result or permission to merge.
function withRelease(record, owner) {
  const binding = createHash('sha256').update(JSON.stringify([record, owner])).digest('hex');
  return { ...record, continuityRelease: { owner, binding } };
}

function releaseBase(job) {
  const { continuityRelease, ...base } = job;
  const owner = continuityRelease?.owner;
  if (continuityPhase(base) !== 'review' || !owner || Object.keys(owner).length !== 4 ||
      typeof owner.digest !== 'string' || !/^[a-f0-9]{64}$/.test(owner.digest) ||
      ![owner.dev, owner.ino, owner.birth].every(n => typeof n === 'string' && /^\d+$/.test(n)) ||
      !isDeepStrictEqual(withRelease(base, owner), job)) return null;
  return base;
}

// The startup sweep projects a locked predecessor as interrupted. That
// obligation is independent of whether a boundary has been installed.
function continuityPhase(job) {
  if (job?.continuityRelease !== undefined) return releaseBase(job) ? 'release' : null;
  if (!job || !Array.isArray(job.filesWritten) || job.filesWritten.length ||
      job.recoveryRequired || job.recoveryAbortRequired || job.completionPersistPending || job.cleanupPending ||
      job.encryptedCleanupPending || job.externalAtomicHold || job.keyAccountingWarningPersistPending ||
      job.protectedPlan !== undefined || job.protectedCheckpoint !== undefined || job.selectivePlan !== undefined ||
      job.registryRestoreAuth !== undefined || job.registryRestoreState !== undefined || job.registryRestoreAbort !== undefined) return null;
  const checkpoint = job.continuityCheckpoint;
  if (checkpoint?.phase === 'publication' && validPlan(job) && published(job)) {
    if (job.status === 'applied' && job.error === null) return 'applied';
    if (job.status === 'interrupted') return 'publication';
  }
  if (job.result !== null || job.appliedAt !== null) return null;
  if (!validPlan(job)) {
    return job.continuityPlan === undefined && job.continuityPreview === undefined && job.previewedAt === null &&
      checkpoint === undefined && job.mode === null && ['uploaded', 'failed'].includes(job.status) ? 'upload' : null;
  }
  if (checkpoint !== undefined) {
    return checkpoint?.phase === 'roll_forward_boundary' && Number.isFinite(checkpoint.at) &&
      job.mode === 'additive' && ['applying', 'interrupted'].includes(job.status) ? 'boundary' : null;
  }
  if (job.status === 'interrupted' && [null, 'additive'].includes(job.mode)) return 'interrupted';
  if (job.mode !== null) return null;
  if (job.status === 'previewed' && job.error === null) return 'review';
  return job.status === 'failed' && typeof job.error?.code === 'string' && job.error.code.trim() &&
    job.error.code !== 'KEEPER_CONTINUITY_APPLY_INTERRUPTED' ? 'review' : null;
}

async function previewContinuityJob(job, uploadPath, continuityService) {
  if (!continuityService) {
    throw Object.assign(new Error('Keeper continuity service is unavailable.'), {
      code: 'KEEPER_CONTINUITY_SERVICE_UNAVAILABLE',
      status: 500
    });
  }
  const preview = await previewKeeperContinuityArchive(uploadPath, continuityService);
  const publicPreview = {
    source: 'keeper_continuity_restore_preview',
    live_writes_performed: false,
    archive_scope: 'keeper_continuity',
    event_count: preview.eventCount,
    additions: preview.added.length,
    no_ops: preview.noOps.length,
    conflicting_ids: preview.conflicts.map(event => event.event_id),
    result_count: preview.added.length + preview.noOps.length + preview.conflicts.length
  };
  job.continuityPreview = publicPreview;
  job.continuityPlan = {
    archive_sha256: job.sha256,
    archive_scope: 'keeper_continuity',
    event_count: preview.eventCount
  };
  return publicPreview;
}

async function applyContinuityJob(job, uploadPath, { continuityService, nowFn, persistJob, beforeMutation }) {
  // The complete archive and fresh-authority preflight is deliberately before the
  // irreversible checkpoint.  In particular, an interrupted record from an older
  // process may be resumed without a checkpoint, but it must not acquire one until
  // this current-authority check has passed. applyMergeAtBoundary repeats the decisive
  // conflict/capacity check under the authority lock and persists the checkpoint inside
  // that same lock immediately before the authority write.
  const preflight = await previewKeeperContinuityArchive(uploadPath, continuityService);
  if (preflight.eventCount !== job.continuityPlan.event_count) throw conflict();
  if (preflight.conflicts.length) {
    throw Object.assign(new Error(`Keeper continuity conflict: event_id "${preflight.conflicts[0].event_id}" already exists with different content.`), {
      code: 'KEEPER_CONTINUITY_CONFLICT',
      conflicts: preflight.conflicts,
      beforeBoundary: true
    });
  }
  if (preflight.wouldExceedCap) {
    throw Object.assign(new Error('Keeper continuity cap exceeded: merging would exceed the 10,000-event cap.'), {
      code: 'KEEPER_CONTINUITY_CAP_EXCEEDED',
      beforeBoundary: true
    });
  }

  const publication = continuityPhase(job) === 'publication';
  let boundaryPersisted = job.continuityCheckpoint?.phase === 'roll_forward_boundary';
  let result;
  try {
    result = await continuityService.applyMergeAtBoundary(preflight.events, async () => {
      if (publication) throw new Error('Published keeper continuity events are missing.');
      beforeMutation?.();
      if (job.continuityCheckpoint?.phase !== 'roll_forward_boundary') {
        const checkpoint = { phase: 'roll_forward_boundary', at: nowFn() };
        persistJob({ ...job, status: 'applying', mode: 'additive', continuityCheckpoint: checkpoint });
        job.status = 'applying';
        job.mode = 'additive';
        job.continuityCheckpoint = checkpoint;
      } else {
        job.status = 'applying';
        job.mode = 'additive';
      }
      boundaryPersisted = true;
    });
  } catch (error) {
    if (!boundaryPersisted) error.beforeBoundary = true;
    throw error;
  }
  const receipt = publication ? job.result : {
    success: true,
    job_id: job.id,
    archive_scope: 'keeper_continuity',
    event_count: preflight.eventCount,
    additions: result.added,
    no_ops: result.noOps,
    result_count: result.added + result.noOps
  };
  Object.assign(job, { status: 'applied', mode: job.mode ?? 'additive', error: null, result: receipt,
    continuityCheckpoint: publication ? job.continuityCheckpoint : { phase: 'publication', at: nowFn() },
    appliedAt: publication ? job.appliedAt : nowFn() });
  persistJob(job);
  return job.result;
}

// Compare the JSON representation, including fields outside this feature.
// Only the sweep's status projection and an unrecorded diagnostic can differ.
function matchesEntry(job, record) {
  const phase = continuityPhase(record);
  const live = continuityPhase(job);
  if (!phase || !live) return false;
  if (phase === 'release' || live === 'release') return isDeepStrictEqual(job, record);
  const projected = { ...record };
  if (job.status === 'interrupted' && ['review', 'boundary', 'interrupted', 'publication'].includes(phase)) {
    projected.status = 'interrupted';
    projected.error = job.error;
  } else if (job.status === 'failed' && phase === live && ['upload', 'review'].includes(phase)) {
    projected.status = 'failed';
    projected.error = job.error;
  }
  return isDeepStrictEqual(projected, JSON.parse(JSON.stringify(job)));
}

const conflict = () => Object.assign(new Error('Check the current keeper continuity restore status.'), {
  code: 'RESTORE_JOB_ABORT_CONFLICT', status: 409
});

function safeFailure(error) {
  return ['KEEPER_CONTINUITY_CONFLICT', 'KEEPER_CONTINUITY_CAP_EXCEEDED'].includes(error.code)
    ? error.message : 'Keeper continuity restore could not complete. Check its current status.';
}

// One claim, one predecessor. A thrown write can mean that rename succeeded.
// Never issue a fallback until the original record and ownership are proven.
function createContinuityRecovery({ read, jobs, current, readLock, acquire, release, active, continuityService, nowFn, beforeMutation }) {
  const identified = new WeakMap();
  const claimed = new WeakMap();
  const recovered = new WeakSet();
  const mirrors = new WeakMap();
  // A peer may settle the intent before this map can adopt it. Match
  // the entire reserved transition, then follow only verified re-reviews
  // of that exact predecessor. A missing lock is never evidence of success.
  function settled(record, predecessor, advanced) {
    const job = jobs.get(record.id);
    if (!job || !current(job)) return;
    const pending = identified.get(job);
    if (typeof predecessor !== 'string') {
      if (!recovered.has(job) || pending || !isDeepStrictEqual(job, predecessor)) return;
    } else if (mirrors.get(job)?.(predecessor, pending)) {
      recovered.add(job);
    } else if (record.status === 'applied') {
      const checkpoint = job.continuityCheckpoint;
      const sameOwner = checkpoint?.owner && isDeepStrictEqual(checkpoint.owner, record.continuityCheckpoint.owner);
      const boundary = checkpoint?.phase === 'roll_forward_boundary';
      const prior = boundaryRecord.get(job);
      const proven = boundary ? advanced?.(prior) && matchesEntry(job, prior) : sameOwner;
      const resumed = !pending && proven && job.status === 'interrupted' && matchesEntry({
        ...job, status: 'applied', error: null,
        ...(checkpoint.phase === 'roll_forward_boundary' ? {
          result: record.result, appliedAt: record.appliedAt, continuityCheckpoint: record.continuityCheckpoint
        } : {})
      }, record);
      const progressed = pending && (advanced?.(pending.candidate) || advanced?.(pending.previous)) && job.status === 'interrupted' &&
        matchesEntry(job, pending.previous) &&
        isDeepStrictEqual(pending.candidate.continuityCheckpoint?.owner, record.continuityCheckpoint.owner);
      if (!progressed && !resumed && !matchesEntry(job, record) && !(pending && isDeepStrictEqual(pending.candidate, record) &&
          matchesEntry(job, pending.previous))) return;
    } else {
      const intent = pending?.clearing ? pending.previous : pending?.candidate ?? job;
      if (intent.continuityRelease?.binding !== predecessor || !isDeepStrictEqual(releaseBase(intent), record) ||
          !(matchesEntry(job, intent) || (pending && matchesEntry(job, pending.previous)))) return;
      recovered.add(job);
    }
    delete job.continuityRelease;
    Object.assign(job, JSON.parse(JSON.stringify(record)));
    identified.set(job, null);
    claimed.delete(job);
    if (typeof predecessor === 'string') release.clear(job);
  }
  const boundaryRecord = new WeakMap();
  settled.enroll = (record, review) => {
    const job = jobs.get(record.id);
    if (!job || !current(job) || identified.get(job)) return;
    const mirror = release.fence.mirror(job, record, review);
    if (mirror) mirrors.set(job, mirror);
  };
  for (const job of jobs.values()) {
    const mirror = release.fence.mirror(job);
    if (mirror) mirrors.set(job, mirror);
    if (continuityPhase(job) !== 'boundary') continue;
    const record = recordFor(job);
    if (matchesEntry(job, record)) boundaryRecord.set(job, record);
  }
  release.fence.observe(settled);
  function recordFor(job) {
    try { return current(job) ? read(job) : null; } catch { return null; }
  }
  // A pending write can resolve only to its exact candidate or predecessor.
  // This read never advances the mounted job or grants lock ownership.
  function reconcile(job) {
    const record = recordFor(job);
    const pending = identified.get(job);
    const installed = Boolean(pending && isDeepStrictEqual(record, pending.candidate) &&
      (matchesEntry(job, record) || matchesEntry(job, pending.previous)));
    const matched = (!pending || installed || isDeepStrictEqual(record, pending.previous)) && matchesEntry(job, record);
    const phase = continuityPhase(record);
    const debt = phase === 'release' && (matched || installed ||
      (!pending && continuityPhase(job) === 'review' && matchesEntry(releaseBase(record), job)));
    const review = installed && phase === 'review' && !pending.lock && !pending.clearing;
    return { record, pending, installed, matched, phase, debt, review };
  }
  function matches(job) {
    return reconcile(job).matched;
  }
  function scope(job) {
    if (identified.has(job) || job.continuityPlan !== undefined || job.continuityPreview !== undefined ||
        job.continuityCheckpoint !== undefined || job.continuityRelease !== undefined ||
        job.result?.archive_scope === 'keeper_continuity') return 'continuity';
    // A remount between a failed first review and a peer's publication can
    // leave only the original unclassified upload in this router's map.
    if (continuityPhase(job) !== 'upload') return 'ordinary';
    const { record, matched } = reconcile(job);
    if (record?.continuityPlan !== undefined || record?.continuityCheckpoint !== undefined ||
        record?.continuityRelease !== undefined) return 'continuity';
    return matched ? 'ordinary' : 'unknown';
  }
  // A peer can finish the same archive while this router still sees the
  // upload, a review or a locked predecessor. GET only projects the receipt.
  // Finish must read it again before changing the live job or releasing it.
  function projection(job) {
    const phase = continuityPhase(job);
    if (phase === 'applied' && !release.fence.accepts(job)) throw conflict();
    if (job.status === 'applying' || !phase || phase === 'applied') return null;
    const { record, matched, installed, pending, phase: saved, debt, review } = reconcile(job);
    if (matched && release.fence.cleared(record)) return { ...record, status: 'interrupted' };
    if (phase === 'release' || saved === 'release') {
      if (!debt && !(installed && pending.clearing)) throw conflict();
      return { ...record, status: 'interrupted' };
    }
    if (review) {
      if (!owns(job)) throw conflict();
      return record;
    }
    if (record?.status !== 'applied') {
      if (phase === 'upload' && !matched) throw conflict();
      return null;
    }
    if (saved !== 'applied' || (pending && !installed) || !release.fence.accepts(record)) throw conflict();
    // Only publication fields may advance. An earlier upload also lacks
    // the review. Preserve any receipt already installed before interruption.
    const expected = { ...job, status: 'applied', error: null, mode: record.mode };
    if (phase === 'upload') {
      expected.continuityPlan = record.continuityPlan;
      expected.continuityPreview = record.continuityPreview;
      expected.previewedAt = record.previewedAt;
    }
    if (phase !== 'publication') {
      expected.appliedAt = record.appliedAt;
      expected.result = record.result;
      expected.continuityCheckpoint = record.continuityCheckpoint;
    }
    if (!matchesEntry(expected, record)) throw conflict();
    return record;
  }
  function claimReview(job) {
    if (!identified.get(job)) return;
    const { review, record } = reconcile(job);
    if (review && !release.pending(job)) {
      Object.assign(job, record);
      identified.set(job, null);
    }
  }
  function unclaimed(job) {
    try { return owns(job) && matches(job); } catch { return false; }
  }
  function expirable(job) {
    try {
      const { matched, review } = reconcile(job);
      return (matched || review) && owns(job);
    } catch { return false; }
  }
  function owns(job, lock) {
    if (!lock) return !release.pending(job);
    try { return lock.jobId === job.id && Boolean(release.owner(lock)); } catch { return false; }
  }
  function write(job, previous, candidate, lock) {
    if (!owns(job, lock) || !isDeepStrictEqual(recordFor(job), previous)) throw conflict();
    if (lock) release.fence.propose(previous, candidate, release.owner(lock));
    function verified(record) {
      const claim = lock && release.fence.retained(job.id);
      if (claim?.interruption) release.fence.advanceReview(record, claim);
      if (record === previous) return;
      if (!lock || !candidate.continuityCheckpoint) return;
      release.fence.boundary.advance(candidate, release.owner(lock));
      if (continuityPhase(candidate) === 'boundary') boundaryRecord.set(job, candidate);
    }
    try {
      release.persist(candidate);
      if (!owns(job, lock) || !isDeepStrictEqual(recordFor(job), candidate)) throw conflict();
      verified(candidate);
    }
    catch (error) {
      // If even readback fails, a subsequent review under the operation
      // claim can still recognize this exact candidate after storage returns.
      identified.set(job, { candidate, previous, lock });
      const disk = recordFor(job);
      const installed = isDeepStrictEqual(disk, candidate);
      if (!owns(job, lock)) throw conflict();
      if (!installed && !isDeepStrictEqual(disk, previous)) throw conflict();
      verified(installed ? candidate : previous);
      if (!installed && release.fence.boundary.lookup(job.id)?.initial) release.fence.retire(previous, release.owner(lock));
      else if (!installed && lock && release.fence.boundary.lookup(job.id)) release.fence.boundary.advance(previous, release.owner(lock));
      identified.set(job, null);
      return { installed, error };
    }
    return { installed: true };
  }

  function settleClean(job, record, cleared = false) {
    const base = cleared ? record : releaseBase(record);
    if (!base || !isDeepStrictEqual(recordFor(job), record)) throw conflict();
    const binding = cleared ? job.continuityRelease?.binding ?? release.fence.lookup(job.id)?.binding
      : record.continuityRelease.binding;
    if (!cleared) {
      release.reserve(record);
      Object.assign(job, record);
      identified.set(job, null);
      // A rename whose acknowledgement was lost still needs a durable
      // witness before any release step. Re-read after the sync.
      release.sync();
      if (!matches(job)) throw conflict();
      release.settle(record);
      if (!matches(job) || readLock()) throw conflict();
      identified.set(job, { candidate: base, previous: record, clearing: true });
      try { release.persist(base); }
      catch (error) {
        if (!reconcile(job).installed) throw error;
        release.sync();
      }
    } else release.sync();
    if (readLock() || !isDeepStrictEqual(recordFor(job), base)) throw conflict();
    release.finish(base, binding);
    delete job.continuityRelease;
    Object.assign(job, base);
    identified.set(job, null);
    claimed.delete(job);
    return base;
  }

  function entry(job) {
    release.retry();
    const { record, pending, installed, matched, phase, debt } = reconcile(job);
    if ((installed && pending.clearing) || (matched && release.fence.cleared(record))) return settleClean(job, record, true);
    if (debt) return settleClean(job, record);
    if (phase === 'release' || (phase !== 'applied' && release.fence.lookup(job.id))) throw conflict();
    if (installed) {
      if (phase !== 'applied' && !owns(job, pending.lock)) throw conflict();
      if (phase === 'boundary') {
        release.fence.boundary.advance(record, release.owner(pending.lock));
        boundaryRecord.set(job, record);
      }
      Object.assign(job, record);
      if (pending.lock && phase !== 'applied') job.status = 'interrupted';
    } else if (!matched || (pending?.lock && !owns(job, pending.lock))) throw conflict();
    if (!matchesEntry(job, record)) throw conflict();
    if (phase !== 'applied') identified.set(job, null);
    return record;
  }

  function completionPending(job, publication = job) {
    if (publication.status !== 'applied') return false;
    try {
      return Boolean(identified.get(job)) || release.pending(publication) ||
        (publication === job ? !matches(job) : job.status === 'interrupted');
    } catch { return true; }
  }

  function complete(job) {
    const { record, pending, matched, phase, installed } = reconcile(job);
    if (!matched || phase !== 'applied' || (pending && !installed)) throw conflict();
    if (pending || release.pending(record)) {
      release.sync();
      if (!isDeepStrictEqual(recordFor(job), record)) throw conflict();
      const binding = release.fence.reserve(record);
      release.settle(record, pending?.lock);
      if (readLock() || !isDeepStrictEqual(recordFor(job), record)) throw conflict();
      release.finish(record, binding);
    }
    identified.set(job, null);
    claimed.delete(job);
    if (completionPending(job)) throw conflict();
  }

  function terminal(job) {
    try { complete(job); return true; } catch { return false; }
  }

  async function preview(job, path) {
    if (!identified.has(job)) identified.set(job, null);
    const prior = entry(job);
    const phase = continuityPhase(job);
    if (phase === 'applied') return job.continuityPreview;
    if (job.status !== 'interrupted' && (!['upload', 'review'].includes(phase) || !owns(job))) throw conflict();
    const candidate = { ...job };
    const review = await previewContinuityJob(candidate, path, continuityService);
    if (job.status === 'interrupted') {
      if (!isDeepStrictEqual(recordFor(job), prior)) throw conflict();
      return review;
    }
    Object.assign(candidate, { status: 'previewed', previewedAt: nowFn(), error: null });
    const saved = write(job, prior, candidate);
    if (saved.installed) {
      Object.assign(job, candidate);
      release.fence.notify(candidate, prior);
    }
    else {
      const failure = { ...candidate, status: 'failed',
        error: { code: 'RESTORE_PREVIEW_FAILED', message: 'Failed to preview restore archive.' } };
      if (write(job, prior, failure).installed) {
        Object.assign(job, failure);
        release.fence.notify(failure, prior);
      }
    }
    if (saved.error) throw saved.error;
    return review;
  }

  function cleanFailure(job, previous, failure, lock) {
    const owner = release.owner(lock);
    let debt = withRelease(failure, owner);
    if (!write(job, previous, debt, lock).installed) {
      // The diagnostic could not be written. Preserve the exact prior review
      // on disk, including its timestamps, after releasing this fresh lock.
      debt = withRelease(previous, owner);
      if (!write(job, previous, debt, lock).installed) throw conflict();
    }
    // Keep the verified pair until settlement re-reads and adopts the intent.
    identified.set(job, { previous, candidate: debt, lock });
    release.reserve(debt);
    settleClean(job, debt);
    Object.assign(job, failure);
  }

  async function apply(job, path) {
    try { return await run(job, path); }
    finally {
      if (job.status === 'interrupted' && release.fence.retained(job.id)?.preflight) {
        const mirror = release.fence.mirror(job);
        if (mirror) mirrors.set(job, mirror);
      }
    }
  }

  async function run(job, path) {
    let prior;
    try { prior = entry(job); }
    catch (error) {
      if (job.status === 'interrupted' && !job.error && !mirrors.has(job)) {
        job.error = { code: 'KEEPER_CONTINUITY_APPLY_INTERRUPTED', message: conflict().message };
      }
      throw error;
    }
    if (job.status === 'applied') {
      if (!terminal(job)) throw conflict();
      return { ...prior.result, idempotent_replay: true };
    }
    if (!job.continuityPlan || !['previewed', 'failed', 'interrupted'].includes(job.status)) throw conflict();
    const held = readLock();
    const inherited = held?.jobId === job.id || active(job) || job.status === 'interrupted';
    const publication = continuityPhase(job) === 'publication';
    const boundary = continuityPhase(prior) === 'boundary';
    if (!inherited && !held) {
      if (continuityPhase(prior) !== 'review' || !matches(job)) throw conflict();
      try {
        const verify = await release.preflight(prior);
        if (!matches(job) || readLock() || !isDeepStrictEqual(recordFor(job), prior)) throw conflict();
        verify();
      } catch { throw conflict(); }
    }
    let lock;
    try {
      release.unobstructed(job.id);
      if (claimed.has(job) && !owns(job, claimed.get(job))) throw conflict();
      if (release.fence.boundary.lookup(job.id) && !boundary && !publication) {
        // An unreadable rename result reserved a veto, not authority. The
        // exact old review and original lock permit only this explicit retry.
        if (!held || !isDeepStrictEqual(recordFor(job), prior)) throw conflict();
        release.fence.retire(prior, release.owner(held));
        lock = held;
      } else if (publication || boundary) lock = release.resume(prior);
      else {
        if (!held && release.fence.retained(job.id)) throw conflict();
        lock = release.fence.acquire(prior, onCreate => acquire(job, onCreate));
        release.fence.begin(prior, lock);
      }
      release.owner(lock);
      claimed.set(job, lock);
    }
    catch (error) {
      // Exclusive creation may have succeeded before the lock sync threw.
      // Without a returned token we cannot release it as a fresh lock.
      if (release.fence.retained(job.id)?.preflight || readLock()?.jobId === job.id) job.status = 'interrupted';
      throw error;
    }
    let installedError = false;
    let receipt;
    function persist(candidate) {
      if (!publication && ['applying', 'applied'].includes(candidate.status)) {
        candidate.continuityCheckpoint = { ...candidate.continuityCheckpoint, owner: release.owner(lock) };
      }
      const saved = write(job, prior, candidate, lock);
      if (saved.installed) {
        prior = candidate;
        Object.assign(job, candidate);
        installedError = Boolean(saved.error);
        if (candidate.status === 'applied') identified.set(job, { candidate, lock });
      } else if (candidate.status === 'applied') receipt = candidate;
      if (saved.error) throw saved.error;
    }
    function verify() {
      if (!owns(job, lock) || !isDeepStrictEqual(recordFor(job), prior)) throw conflict();
      if (boundary && continuityPhase(prior) === 'boundary') release.fence.boundary.verify(prior, release.owner(lock));
    }
    let syncing = false;
    try {
      const result = await applyContinuityJob({ ...job }, path, {
        continuityService, nowFn, persistJob: persist,
        beforeMutation: () => {
          verify();
          if (boundary) {
            syncing = true;
            release.sync();
            verify();
            syncing = false;
          }
          beforeMutation?.();
          verify();
        }
      });
      complete(job);
      return result;
    } catch (error) {
      if (job.status === 'applied') {
        if (installedError) complete(job);
        throw error;
      }
      const clean = !inherited && continuityPhase(job) === 'review';
      // A failed directory sync after checkpoint installation must stop the
      // authority write and retain the exact bytes for the next Resume.
      job.status = 'interrupted';
      if (syncing || publication || installedError || identified.get(job)) throw error;
      verify();
      const failure = { ...(clean ? job : receipt ?? job), status: clean ? 'failed' : 'interrupted',
        error: { code: error.code || (clean ? 'KEEPER_CONTINUITY_APPLY_FAILED' : 'KEEPER_CONTINUITY_APPLY_INTERRUPTED'),
          message: safeFailure(error) } };
      if (clean) cleanFailure(job, prior, failure, lock);
      else if (write(job, prior, failure, lock).installed) Object.assign(job, failure);
      if (clean || error.beforeBoundary) error.status ??= 409;
      throw error;
    }
  }
  return { preview, apply, matches, unclaimed, expirable, scope, projection, claimReview, completionPending, terminal, settled };
}

module.exports = {
  safeFailure,
  continuityPhase,
  createContinuityRecovery,
  previewContinuityJob,
  applyContinuityJob
};
