'use strict';

const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { fsyncDirectory } = require('../atomic-write');
const { readRestoreJobRecord, readRestoreLock, restoreJobPaths, restoreLockPath } = require('../restore-jobs');
const { continuityPhase } = require('./continuity');
const { hasTargetReview } = require('./target-review');
const { stagingObservers, physicalIdentity, captureSlot, writerClock, pinStaging, scanStaging } = require('./staging');
const { endpoint, ordinaryRecords, admission, guardedProjection, terminalUpdate, recoveryViews, lostLink } = require('./record-progress');

function uncertain() {
  throw Object.assign(new Error('Check the current keeper continuity restore status.'), {
    code: 'RESTORE_JOB_ABORT_CONFLICT', status: 409
  });
}

function releaseFiles(fs, dir, id) {
  const prefix = `${path.basename(restoreLockPath(dir))}.releasing-${id}-`;
  return fs.readdirSync(dir).filter(name => name.startsWith(prefix))
    .map(name => ({ file: path.join(dir, name), pid: name.slice(prefix.length) }));
}

// One writer, potentially several mounted maps. A hit is a veto;
// settlement still proves the saved job and the physical owner.
const outstanding = new Map();
const boundaries = new Map();
const executing = new Map();
const temporaries = new Map();
const digest = record => createHash('sha256').update(JSON.stringify(record)).digest('hex');
function privateFile(fs, file) {
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.uid !== BigInt(process.getuid()) || stat.nlink !== 1n ||
      (stat.mode & 0o7777n) !== 0o600n) uncertain();
  return stat;
}
function legacyArchive(fs, dir, record) {
  const { uploadPath, recordPath } = restoreJobPaths(dir, record.id);
  privateFile(fs, recordPath);
  if (!isDeepStrictEqual(readRestoreJobRecord(recordPath), record)) uncertain();
  const { dev, ino, birthtimeNs, mtimeNs, size } = privateFile(fs, uploadPath);
  if (Number(size) !== record.size) uncertain();
  return { dev, ino, birthtimeNs, mtimeNs, size };
}

function boundaryClaims(fs, dir, stagingKey) {
  const lookup = id => boundaries.get(stagingKey())?.get(id);
  function hold(record, proposal) {
    const staging = stagingKey();
    if (!boundaries.has(staging)) boundaries.set(staging, new Map());
    const holds = boundaries.get(staging);
    if (holds.has(record.id)) return;
    const claim = { current: digest(record), owner: record.continuityCheckpoint.owner, predecessors: new Set() };
    if (proposal) {
      claim.review = proposal.review;
      claim.initial = digest(proposal.previous);
      claim.next = claim.current;
      claim.current = claim.initial;
    }
    holds.set(record.id, claim);
    if (Object.hasOwn(record.continuityCheckpoint, 'owner') || continuityPhase(record) !== 'boundary') return;
    // Old records have no independent token link. Pin only the intact pair
    // at first observation. A gap before that observation is irreversible.
    try {
      if (Object.keys(record.continuityCheckpoint).length !== 2 ||
          executing.has(staging) || outstanding.has(staging) || holds.size !== 1 ||
          fs.readdirSync(dir).some(name => name.startsWith('restore.lock.releasing-') ||
            (/^restore-job-[a-f0-9-]+\.json$/.test(name) && readRestoreJobRecord(path.join(dir, name))?.continuityRelease !== undefined))) return;
      claim.archive = legacyArchive(fs, dir, record);
      claim.owner = inspectOwner(fs, restoreLockPath(dir), record.id).proof;
    } catch { /* An unverified first observation retains only the veto. */ }
  }
  function verify(record, proof) {
    const claim = lookup(record.id);
    if (!claim || !proof || !isDeepStrictEqual(claim.owner, proof) ||
        ![claim.current, claim.next].includes(digest(record))) uncertain();
    if (claim.archive && !isDeepStrictEqual(claim.archive, legacyArchive(fs, dir, record))) uncertain();
  }
  function advance(record, proof) {
    const claim = lookup(record.id);
    if (!claim) return;
    verify(record, proof);
    if (claim.next === digest(record)) {
      claim.predecessors.add(claim.current);
      claim.current = claim.next;
      delete claim.initial;
    }
    // A verified unchanged checkpoint retires only the unsuccessful edge.
    delete claim.next;
  }
  function retire(previous, proof) {
    const claim = lookup(previous.id);
    if (!claim?.initial || claim.initial !== digest(previous) || !isDeepStrictEqual(proof, claim.owner)) uncertain();
    const holds = boundaries.get(stagingKey());
    holds.delete(previous.id);
    if (!holds.size) boundaries.delete(stagingKey());
    return claim.review;
  }
  // Record the exact proposed edge before rename; the destination alone is
  // never authoritative. A later reader must prove which endpoint survived.
  function propose(previous, candidate, proof, review) {
    const claim = lookup(previous.id);
    if (!claim) {
      if (candidate.continuityCheckpoint) hold(candidate, { previous, review });
      return;
    }
    if (!['boundary', 'publication'].includes(continuityPhase(previous))) uncertain();
    advance(previous, proof);
    if (claim.current !== digest(previous)) uncertain();
    claim.next = digest(candidate);
  }
  function published(record) {
    const claim = lookup(record.id);
    return !claim || (continuityPhase(record) === 'applied' &&
      (claim.next ?? claim.current) === digest(record) && isDeepStrictEqual(claim.owner, record.continuityCheckpoint?.owner));
  }
  function finish(record) {
    const claim = lookup(record.id);
    if (!claim) return;
    if (!published(record)) uncertain();
    if (claim.next === digest(record)) claim.predecessors.add(claim.current);
    const holds = boundaries.get(stagingKey());
    holds.delete(record.id);
    if (!holds.size) boundaries.delete(stagingKey());
    return prior => Boolean(prior && claim.predecessors.has(digest(prior)));
  }
  return { hold, lookup, verify, propose, advance, retire, published, finish };
}

function continuityFence(fs, dir) {
  const { stagingKey, observe, listeners } = stagingObservers(fs, dir);
  const captures = captureSlot(fs, stagingKey, uncertain);
  const retained = id => outstanding.get(stagingKey())?.get(id);
  const lookup = id => retained(id)?.preflight ? undefined : retained(id);
  const boundary = boundaryClaims(fs, dir, stagingKey);
  function claim(id) {
    const staging = stagingKey();
    if (executing.has(staging)) uncertain();
    const owner = { id };
    executing.set(staging, owner);
    return () => {
      if (executing.get(staging) === owner) executing.delete(staging);
    };
  }
  // Keep disk and live ownership separate. Only a verified transition can
  // notify another mounted map; dropping a map must not retain its jobs.
  function notify(record, previous, advanced, selective = false) {
    for (const ref of listeners()) {
      const listener = ref.deref();
      if (listener && Boolean(listener.selective) === selective) listener(record, previous, advanced);
    }
  }
  function applying(job) {
    for (const ref of listeners()) ref.deref()?.used?.(job.id, job.sha256);
  }
  function selectiveClaim(id, proof, record) {
    const staging = stagingKey();
    const prior = retained(id);
    if (prior) {
      captures.finish(prior);
      if (!prior.selective || !isDeepStrictEqual(prior.proof, proof)) uncertain();
      return prior;
    }
    if (!outstanding.has(staging)) outstanding.set(staging, new Map());
    const claim = { selective: true, proof, record, history: new Set([digest(record)]) };
    outstanding.get(staging).set(id, claim);
    return claim;
  }
  function discharge(id, claim) {
    if (claim !== lookup(id)) uncertain();
    const staging = outstanding.get(stagingKey());
    staging.delete(id);
    if (!staging.size) outstanding.delete(stagingKey());
    if (claim.phase === 'synced') notify(claim.terminal ?? claim.record, claim, undefined, true);
  }
  function reserve(record) {
    const { continuityRelease, ...base } = record;
    const staging = stagingKey();
    const prior = outstanding.get(staging)?.get(record.id);
    const publication = continuityPhase(record) === 'applied';
    if (!boundary.published(record)) uncertain();
    const binding = publication ? digest(record) : continuityRelease.binding;
    const proof = publication ? record.continuityCheckpoint.owner : continuityRelease.owner;
    if (prior) {
      if (!proof || !isDeepStrictEqual(prior.proof, proof)) uncertain();
      if (!prior.preflight) {
        if (prior.binding !== binding || prior.publication !== publication || prior.cleared !== digest(base)) uncertain();
        return binding;
      }
      if (publication && (prior.review.binding !== binding || releasePosition(fs, dir, record.id, prior) !== 'owned')) uncertain();
    }
    if (!outstanding.has(staging)) outstanding.set(staging, new Map());
    outstanding.get(staging).set(record.id, { binding, publication, proof, cleared: digest(base) });
    return binding;
  }
  function cleared(record) {
    const debt = lookup(record?.id);
    return Boolean(debt?.phase === 'synced' && !debt.publication && debt.cleared === digest(record));
  }
  function accepts(record) {
    const prior = retained(record.id);
    if (prior?.preflight && (prior.review.binding !== digest(record) ||
        releasePosition(fs, dir, record.id, prior) !== 'owned')) return false;
    const debt = lookup(record.id);
    return boundary.published(record) && (!debt || (debt.publication && debt.binding === digest(record)));
  }
  function finish(record, binding) {
    const debt = lookup(record.id);
    if (debt?.phase !== 'synced' || debt.cleared !== digest(record) || debt.binding !== binding) uncertain();
    const staging = outstanding.get(stagingKey());
    const advanced = boundary.finish(record);
    staging.delete(record.id);
    if (!staging.size) outstanding.delete(stagingKey());
    notify(record, binding, advanced);
  }
  function blocker(except) {
    for (const id of outstanding.get(stagingKey())?.keys() ?? []) if (id !== except) return id;
    for (const id of boundaries.get(stagingKey())?.keys() ?? []) if (id !== except) return id;
    return reviews.ordinary.blocker(except) ?? null;
  }
  const running = () => executing.get(stagingKey())?.id;
  function preflightGuard(id) {
    const key = stagingKey(), operation = executing.get(key);
    const placement = pinStaging(fs, dir, key);
    return () => {
      if (operation?.id !== id || executing.get(key) !== operation || blocker()) uncertain();
      return placement();
    };
  }
  function preflight(record, lock) {
    const staging = stagingKey();
    if (running() !== record.id || retained(record.id)) uncertain();
    const previous = digest(record);
    const claim = { preflight: true, logical: digest(lock), review: { previous, history: new Set([previous]) } };
    if (!outstanding.has(staging)) outstanding.set(staging, new Map());
    outstanding.get(staging).set(record.id, claim);
    enroll(record, claim);
    return claim;
  }
  function enroll(record, claim) {
    for (const ref of listeners()) ref.deref()?.enroll?.(record, claim.review);
  }
  function acquire(record, open) {
    const prior = retained(record.id);
    if (prior) {
      captures.finish(prior);
      if (!prior.preflight || !prior.proof) uncertain();
      const { lock, proof } = inspectOwner(fs, restoreLockPath(dir), record.id, prior.unsynced ? prior.proof : undefined);
      if (!isDeepStrictEqual(proof, prior.proof)) uncertain();
      if (prior.unsynced) {
        fsyncDirectory(fs, dir);
        delete prior.unsynced;
      }
      return lock;
    }
    return captures.reserve(capture => {
      let claim;
      const lock = open((created, fd) => {
        claim = preflight(record, created);
        claim.unsynced = true;
        return capture(claim, fd);
      });
      if (claim) delete claim.unsynced;
      return lock;
    });
  }
  function advanceReview(record, claim) {
    const saved = digest(record);
    if (![claim.review.previous, claim.interruption].includes(saved)) uncertain();
    claim.review.previous = saved;
    claim.review.history.add(saved);
    delete claim.interruption;
  }
  function begin(record, lock) {
    const staging = stagingKey();
    const operation = executing.get(staging);
    if (operation?.id !== record.id) uncertain();
    let claim = retained(record.id);
    if (!claim) {
      // A legacy lock found at first mount has no in-process creator.
      claim = preflight(record, lock);
      captureReturned(fs, restoreLockPath(dir), claim, captures);
    }
    if (!claim.preflight || !claim.proof || claim.logical !== digest(lock)) uncertain();
    advanceReview(record, claim);
    claim.review.owner = claim.proof;
    operation.review = claim.review;
    enroll(record, claim);
  }
  function mirror(job, record, enrolled) {
    const operation = executing.get(stagingKey());
    const review = enrolled ?? ((operation?.id === job.id && operation.review) || boundary.lookup(job.id)?.review || retained(job.id)?.review);
    if (!review) return;
    try {
      const prior = record ?? readRestoreJobRecord(restoreJobPaths(dir, job.id).recordPath);
      const saved = digest(prior);
      const swept = digest({ ...prior, status: 'interrupted' });
      const live = digest(job);
      if ((!review.history.has(saved) && saved !== retained(job.id)?.interruption) || ![saved, swept].includes(live)) return;
      return (binding, pending) => review.owner && review.history.has(saved) && review.binding === binding &&
        [live, swept].includes(digest(job)) && (!pending || (pending.lock && review.owner.digest === digest(pending.lock) &&
          [pending.previous, pending.candidate].some(value => value && review.history.has(digest(value)))));
    } catch { return; }
  }
  function propose(previous, candidate, owner) {
    const claim = boundary.lookup(previous.id);
    const review = claim?.review ?? executing.get(stagingKey())?.review ?? retained(previous.id)?.review;
    boundary.propose(previous, candidate, owner, review);
    const preflight = retained(previous.id);
    if (preflight?.preflight && continuityPhase(candidate) === 'interrupted' &&
        preflight.review.previous === digest(previous) && isDeepStrictEqual(preflight.proof, owner)) {
      preflight.interruption = digest(candidate);
    }
    if (review && (claim?.review === review || review.previous === digest(previous)) && isDeepStrictEqual(owner, review.owner)) {
      review.binding = candidate.continuityRelease?.binding ?? digest(candidate);
    }
  }
  function retire(previous, proof) {
    const operation = executing.get(stagingKey());
    if (operation?.id !== previous.id) uncertain();
    operation.review = boundary.retire(previous, proof);
  }
  function temporary(start = false) {
    const staging = stagingKey();
    if (start) temporaries.get(staging)?.retry();
    const tracked = temporaries.get(staging);
    if (!start || tracked) return tracked;
    const records = temporaryRecords(fs, dir, () => temporaries.delete(staging));
    temporaries.set(staging, records);
    return records;
  }
  const reviews = selectiveReviews(fs, dir, record => temporary(true).persist(record),
    { lookup, selectiveClaim, discharge, observe, notify, claim, captures, stagingKey });
  return { reserve, cleared, finish, accepts, blocker, lookup, retained, running, claim, observe, notify, temporary, reviews,
    boundary, acquire, begin, mirror, propose, retire, advanceReview, captures, applying, preflightGuard };
}

// The protected startup sweep normally releases a published lock by job ID.
// Reserve publication and clean release records until explicit recovery.
// A clean release may already have unlinked the lock before losing sync.
function preserveContinuityReleases(fs, dir, preserve, fence = continuityFence(fs, dir)) {
  // The cold-start sweep knows only the filename convention. Never pass
  // a replacement at a currently tracked path to its orphan cleanup.
  fence.temporary()?.retry();
  if (fence.temporary()?.incomplete()) uncertain();
  const ids = new Set();
  const renamed = new Set();
  const retained = new Map();
  const lock = readRestoreLock(restoreLockPath(dir));
  for (const name of fs.readdirSync(dir)) {
    const id = /^restore\.lock\.releasing-([a-f0-9-]+)-\d+$/.exec(name)?.[1];
    if (id) renamed.add(id);
    const recordId = /^restore-job-([a-f0-9-]+)\.(?:json|upload)$/.exec(name)?.[1];
    if (recordId) ids.add(recordId);
  }
  for (const id of ids) {
    if (preserve.has(id)) continue;
    const { recordPath, uploadPath } = restoreJobPaths(dir, id);
    const record = readRestoreJobRecord(recordPath);
    const debt = fence.lookup(id);
    const ordinary = fence.reviews.ordinary.lookup(id);
    if (ordinary && (ordinary.record.status === 'applied' || ordinary.removing || lock?.jobId !== id)) {
      preserve.add(id);
      if (record?.id === id) retained.set(id, { ...record, status: 'interrupted' });
      continue;
    }
    if (debt?.selective && (debt.terminal || debt.release || !lock || lock.jobId !== id || !record || record.status === 'applied')) {
      // Do not let the cold-start sweep release or expire a live Finish.
      // Rehydration below must still authenticate this projection.
      preserve.add(id);
      if (record?.id === id) retained.set(id, debt.abortOnly ? JSON.parse(JSON.stringify(debt.abortOnly)) : {
        ...record, status: record.status === 'applied' ? 'applied' : 'interrupted'
      });
      continue;
    }
    if (record?.id !== id || !record.continuityPlan ||
        record.registryRestoreAuth !== undefined ||
        record.registryRestoreState !== undefined || record.registryRestoreAbort !== undefined) continue;
    const phase = continuityPhase(record);
    if (record.continuityCheckpoint?.phase === 'roll_forward_boundary') fence.boundary.hold(record);
    if (phase === 'release' && !fence.lookup(id)) fence.reserve(record);
    const clearing = fence.cleared(record);
    const preflight = fence.retained(id)?.preflight;
    if (!preflight && !fence.lookup(id) && !fence.boundary.lookup(id) && record.continuityRelease === undefined && !renamed.has(id) &&
        !(record.status === 'interrupted' && record.continuityCheckpoint?.phase === 'publication') &&
        !(lock?.jobId === id && (record.status === 'applied' || record.continuityCheckpoint?.phase === 'publication'))) continue;
    preserve.add(id);
    const projected = phase === 'boundary' || (phase === 'review' && (preflight || fence.boundary.lookup(id)?.initial));
    if ((clearing || projected || (preflight && phase === 'interrupted') ||
        ['applied', 'release', 'publication'].includes(phase)) && fs.existsSync(uploadPath)) {
      retained.set(id, projected ? { ...record, status: 'interrupted' } : record);
    }
  }
  return retained;
}

function captureReturned(fs, file, claim, captures) {
  let identity;
  try { identity = fs.statSync(file, { bigint: true }); }
  catch {
    try { identity = privateFile(fs, file); }
    catch {
      return captures.reserve(capture => {
        const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        if (capture(claim, fd)) uncertain();
        fs.closeSync(fd);
      });
    }
  }
  claim.proof = physicalIdentity(identity, claim.logical);
}

// Bind the private lock's incarnation at publication. A filename or a job
// ID alone cannot distinguish a replacement from an interrupted rename.
function inspectOwner(fs, file, id, syncProof, legacy = false) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.uid !== BigInt(process.getuid()) || stat.nlink !== 1n ||
        (stat.mode & 0o7777n) !== 0o600n || stat.size <= 0n || stat.size > 1024n) uncertain();
    const bytes = fs.readFileSync(fd);
    const lock = JSON.parse(bytes.toString('utf8'));
    const validToken = legacy ? !Object.hasOwn(lock, 'token') : /^[a-f0-9]{48}$/.test(lock.token);
    if (lock.jobId !== id || !validToken || lock.operationToken !== undefined ||
        !Number.isSafeInteger(lock.pid) || lock.pid <= 0 || !Number.isSafeInteger(lock.startedAt)) uncertain();
    const live = fs.lstatSync(file, { bigint: true });
    if (stat.dev !== live.dev || stat.ino !== live.ino || stat.ctimeNs !== live.ctimeNs) uncertain();
    const proof = physicalIdentity(stat, createHash('sha256').update(bytes).digest('hex'));
    if (syncProof) {
      if (!isDeepStrictEqual(proof, syncProof)) uncertain();
      fs.fsyncSync(fd);
    }
    return { lock, proof };
  } finally { fs.closeSync(fd); }
}

// Only an acknowledged unlink of the verified incarnation leaves a sync
// outstanding. Losing sight of either name before then is not a transition.
function releasePosition(fs, dir, id, claim) {
  const file = restoreLockPath(dir);
  const held = fs.lstatSync(file, { throwIfNoEntry: false });
  const files = releaseFiles(fs, dir, id);
  if (!claim.proof || files.length > 1) uncertain();
  if (claim.phase === 'unlinked' || claim.phase === 'synced') {
    if (held || files.length) uncertain();
    return claim.phase;
  }
  if (held) {
    if (files.length || claim.phase === 'renamed' ||
        !isDeepStrictEqual(inspectOwner(fs, file, id, undefined, claim.legacy).proof, claim.proof)) uncertain();
    return 'owned';
  }
  const renamed = files[0];
  if (!renamed || !/^[1-9]\d*$/.test(renamed.pid) ||
      (claim.rename ? claim.rename !== renamed.file : claim.selective || claim.id) ||
      !isDeepStrictEqual(inspectOwner(fs, renamed.file, id, undefined, claim.legacy).proof, claim.proof)) uncertain();
  return 'renamed';
}

function settleOwner(fs, dir, id, claim, verify) {
  const file = restoreLockPath(dir);
  const check = () => {
    verify();
    return releasePosition(fs, dir, id, claim);
  };
  claim.phase = check();
  if (claim.phase === 'owned') {
    claim.rename = `${file}.releasing-${id}-${process.pid}`;
    fs.renameSync(file, claim.rename);
    claim.phase = 'renamed';
  }
  if (claim.phase === 'renamed') {
    claim.rename ??= releaseFiles(fs, dir, id)[0]?.file;
    fsyncDirectory(fs, dir);
    if (check() !== 'renamed') uncertain();
    fs.unlinkSync(claim.rename);
    claim.phase = 'unlinked';
  }
  fsyncDirectory(fs, dir);
  check();
  claim.phase = 'synced';
}

// Keep the startup sweep's temporary-record convention. During this
// runtime, retry disposal only for the exclusive file we actually opened.
function temporaryRecords(fs, dir, drained) {
  const pending = new Map();
  function identity(stat) {
    if (!stat.isFile() || stat.nlink !== 1n || stat.uid !== BigInt(process.getuid()) ||
        (stat.mode & 0o7777n) !== 0o600n) uncertain();
    const { dev, ino, birthtimeNs, ctimeNs, size } = stat;
    return { dev, ino, birthtimeNs, ctimeNs, size };
  }
  function verify(file, proof) {
    const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!stat) return false;
    if (!proof || !isDeepStrictEqual(identity(stat), proof)) uncertain();
    return true;
  }
  function capture(entry) {
    const stat = fs.fstatSync(entry.fd, { bigint: true });
    if (stat.nlink === 0n) {
      const { fd } = entry;
      delete entry.fd;
      fs.closeSync(fd);
      uncertain();
    }
    entry.proof = identity(stat);
  }
  function close(entry) {
    if (entry.fd === undefined) return;
    if (!entry.proof) capture(entry);
    const { fd } = entry;
    delete entry.fd;
    fs.closeSync(fd);
  }
  function dispose(file, entry) {
    close(entry);
    if (verify(file, entry.proof)) {
      fs.unlinkSync(file);
      entry.proof = null;
    }
    fsyncDirectory(fs, dir);
    if (fs.lstatSync(file, { throwIfNoEntry: false })) uncertain();
    pending.delete(file);
    if (!pending.size) drained();
  }
  function retry() {
    for (const [file, entry] of pending) {
      if (entry.writing) continue;
      try { dispose(file, entry); } catch { /* Retain unknown or unavailable evidence. */ }
    }
  }
  function shutdown() {
    retry();
    for (const entry of pending.values()) {
      if (entry.fd === undefined || entry.writing) continue;
      const { fd } = entry;
      delete entry.fd;
      // Closing the last handle never authorizes disposal by name.
      fs.closeSync(fd);
    }
  }
  function write(file, bytes, destination) {
    if (pending.size) uncertain();
    const entry = { writing: true };
    pending.set(file, entry);
    try { entry.fd = fs.openSync(file, 'wx', 0o600); }
    catch (error) {
      pending.delete(file);
      if (!pending.size) drained();
      throw error;
    }
    try {
      capture(entry);
      if (!verify(file, entry.proof)) uncertain();
      // The write changes size and ctime. Keep the descriptor until a
      // post-write stat succeeds, even when the first stat itself fails.
      entry.proof = null;
      try {
        fs.writeFileSync(entry.fd, bytes);
      } finally { capture(entry); }
      if (entry.proof.size !== BigInt(Buffer.byteLength(bytes))) uncertain();
      fs.fsyncSync(entry.fd);
      close(entry);
      if (destination) {
        if (!verify(file, entry.proof)) uncertain();
        fs.renameSync(file, destination);
        pending.delete(file);
        if (!pending.size) drained();
        fsyncDirectory(fs, dir);
        return;
      }
    } catch (error) {
      if (pending.has(file)) {
        try { dispose(file, entry); } catch { /* Retry on cleanup. */ }
      }
      throw error;
    } finally { delete entry.writing; }
    dispose(file, entry);
  }
  function persist(record) {
    const { recordPath } = restoreJobPaths(dir, record.id);
    write(`${recordPath}.${randomUUID()}.tmp`, `${JSON.stringify(record)}\n`, recordPath);
  }
  return { write, persist, retry, shutdown, incomplete: () => pending.size > 0 };
}

// Keep an authenticated selective review local until its exact serialized
// candidate can be read back. GET observes; only an operation adopts it.
function selectiveReviews(fs, dir, persist, shared) {
  const pending = new WeakMap();
  const recovered = new WeakMap();
  const saved = new WeakMap();
  const owners = new WeakMap();
  const deferred = new WeakMap();
  const uploads = new WeakMap();
  const unused = new WeakSet();
  const snapshot = job => JSON.parse(JSON.stringify(job));
  const read = job => readRestoreJobRecord(restoreJobPaths(dir, job.id).recordPath);
  const absent = job => Object.values(restoreJobPaths(dir, job.id))
    .every(file => !fs.lstatSync(file, { throwIfNoEntry: false }));
  const selective = job => job.selectivePlan || job.selectivePublicPreview || saved.has(job);
  const lockPath = restoreLockPath(dir);
  const reviewKeys = ['careFileSnapshots', 'baselineJsonSnapshots', 'observationBaselines', 'targetSnapshots', 'zoneSnapshots'];
  const references = job => reviewKeys.map(key => job[key]);
  const sameReferences = (job, refs) => references(job).every((ref, i) => ref === refs[i]);
  function remember(job, fresh = false) {
    uploads.set(job, { record: snapshot(job), warned: Boolean(job.encryptedCleanupPending || job.keyAccountingWarning) });
    if (fresh) unused.add(job);
  }
  const plain = job => !selective(job) && !job.continuityPlan && !job.protectedPlan && !job.registryRestoreAuth;
  const missingRecord = job => !fs.lstatSync(restoreJobPaths(dir, job.id).recordPath, { throwIfNoEntry: false });
  const ordinary = ordinaryRecords({ ...shared, read, absent, snapshot, uncertain, plain, uploads, digest, references, sameReferences,
    settle: (id, claim, verify) => settleOwner(fs, dir, id, claim, verify),
    missing: missingRecord, owner: lock => physicalIdentity(privateFile(fs, lockPath), digest(lock)),
    recordIdentity: job => physicalIdentity(privateFile(fs, restoreJobPaths(dir, job.id).recordPath)),
    lockFor(job, exclusive) {
      if (!fs.lstatSync(lockPath, { throwIfNoEntry: false })) return;
      const lock = readRestoreLock(lockPath);
      if (!lock) uncertain();
      if (exclusive || lock.jobId === job.id) return lock;
    } });
  function ticket(job, jobs) {
    const claim = () => shared.lookup(job.id) ?? ordinary.lookup(job.id);
    return admission(job, jobs, references, claim, () => claim()?.record ?? saved.get(job)?.record ??
      ordinary.predecessor(job) ?? uploads.get(job)?.record);
  }
  function advanceRecord(prior, disk) {
    const record = endpoint(prior, disk);
    if (!record) uncertain();
    if (prior.attempt && record !== prior.attempt) (prior.rejected ??= new WeakSet()).add(prior.attempt);
    prior.record = record;
    prior.history?.add(digest(record));
    delete prior.attempt;
  }
  function owned(job) {
    const claim = shared.lookup(job.id);
    if (claim?.selective && owners.get(job) !== claim) uncertain();
    if (owners.has(job) && owners.get(job) !== claim) uncertain();
    const state = saved.get(job);
    if (state?.creating && !sameReferences(job, state.refs)) uncertain();
    return claim?.selective ? claim : null;
  }
  // Only the trusted O_EXCL creator supplies this descriptor. Publish the
  // veto before writing; even a lost write/close acknowledgement must not
  // let another mount adopt a later file. Keep at most one fd per staging
  // area, and only until its metadata can be read or the owner shuts down.
  function acquire(job, acquireRestoreLock) {
    const state = saved.get(job);
    if (!state || job.registryRestoreAuth || job.protectedOperationToken) uncertain();
    const prior = owned(job);
    if (prior) {
      if (ownership(job) !== 'owned') uncertain();
      const { lock } = inspectOwner(fs, lockPath, job.id, prior.unsynced ? prior.proof : undefined);
      if (prior.unsynced) {
        fsyncDirectory(fs, dir);
        delete prior.unsynced;
      }
      return lock;
    }
    const lock = shared.captures.reserve(capture => acquireRestoreLock(lockPath, job.id, undefined, (created, fd) => {
      const claim = shared.selectiveClaim(job.id, undefined, state.record);
      owners.set(job, claim);
      state.refs = references(job);
      state.creating = claim;
      claim.logical = digest(created);
      claim.unsynced = true;
      return capture(claim, fd);
    }));
    const claim = owned(job);
    if (!claim) uncertain();
    delete claim.unsynced;
    return lock;
  }
  function bind(job, lock) {
    if (job.registryRestoreAuth || !selective(job)) return;
    const state = saved.get(job);
    delete state.released;
    let claim = owned(job);
    if (!claim) {
      claim = shared.selectiveClaim(job.id, undefined, state.record);
      owners.set(job, claim);
      state.refs = references(job);
      claim.logical = digest(lock);
      captureReturned(fs, lockPath, claim, shared.captures);
    }
    if (claim.proof?.digest !== digest(lock) || claim.release) uncertain();
    ownership(job);
    delete state.creating;
  }
  function ownership(job) {
    const claim = owned(job);
    if (claim) return releasePosition(fs, dir, job.id, claim);
    const lock = readRestoreLock(lockPath);
    if (job.status === 'interrupted' || lock?.jobId === job.id || releaseFiles(fs, dir, job.id).length ||
        (!lock && fs.lstatSync(lockPath, { throwIfNoEntry: false }))) uncertain();
  }
  // Pipeline writes mutate the live object first. Remember the last successful
  // serialized checkpoint separately, including across a failed Finish.
  function predecessor(job, advance = true) {
    const prior = owned(job) ?? saved.get(job) ?? uploads.get(job);
    if (advance && prior) shared.captures.finish(prior);
    ownership(job);
    const disk = read(job);
    const local = saved.get(job) ?? uploads.get(job);
    if (!endpoint(prior, disk) && !(local?.linkPredecessor && local.linkPredecessor === prior.record &&
        sameReferences(job, local.refs) && isDeepStrictEqual(disk, local.record))) uncertain();
    if (!advance) return { prior, disk };
    if (prior.attempt) advanceRecord(prior, disk);
    if (local?.submitted) {
      if (isDeepStrictEqual(local.submitted, disk)) local.record = disk;
      delete local.submitted;
    }
    return { prior, disk };
  }
  function writable(job) {
    try {
      if (plain(job)) ordinary.writable(job);
      if (!selective(job) || job.registryRestoreAuth) return true;
      const { prior, disk } = predecessor(job);
      return !pending.has(job) && !prior.release && !prior.terminal && !prior.abortOnly && isDeepStrictEqual(saved.get(job).record, disk);
    } catch { return false; }
  }
  function write(job, commit) {
    if (plain(job) && job.previewedAt != null) {
      return ordinary.write(job, commit);
    }
    const early = uploads.has(job) && !job.continuityPlan && !job.protectedPlan && job.previewedAt === null;
    if ((!selective(job) && !early) || job.registryRestoreAuth) return commit();
    const state = saved.get(job) ?? uploads.get(job);
    const candidate = snapshot(job);
    if (early && (candidate.encryptedCleanupPending || candidate.keyAccountingWarning)) state.warned = true;
    const claim = owned(job);
    if (claim?.abortOnly || (claim?.release && !claim.terminal)) uncertain();
    if (claim && candidate.status === 'applied') {
      state.refs ??= references(job);
      if (!sameReferences(job, state.refs)) uncertain();
      if (claim.terminal) {
        if (!terminalUpdate(claim, candidate)) uncertain();
      } else {
        claim.hold = candidate.externalAtomicHold;
        claim.terminal = candidate;
      }
    } else if (claim?.terminal) uncertain();
    // A diagnostic or terminal transition can already be live when even
    // reading its predecessor fails. Only submitted bytes can be installed.
    state.proposal = candidate;
    const { prior, disk } = predecessor(job);
    if (!isDeepStrictEqual(state.record, disk)) uncertain();
    prior.attempt = state.submitted = candidate;
    commit();
    if (!isDeepStrictEqual(read(job), candidate)) uncertain();
    if (claim?.terminal) claim.terminal = candidate;
    prior.record = state.record = candidate;
    delete state.linkPredecessor;
    prior.history?.add(digest(candidate));
    delete prior.attempt;
    delete state.proposal;
    delete state.submitted;
    recovered.delete(job);
    if (state.released && candidate.status === 'failed') {
      shared.notify(candidate, state.released, disk, true);
      delete state.released;
    }
    if (claim?.phase === 'synced' && !candidate.externalAtomicHold && !candidate.encryptedCleanupPending) {
      shared.discharge(job.id, claim);
    }
    if (claim && candidate.status === 'interrupted') {
      recovered.set(job, { previous: candidate, proof: claim.proof, live: candidate, refs: references(job) });
    }
  }
  function exact(job, advance = true) {
    if (shared.lookup(job.id)?.selective && !owners.has(job)) uncertain();
    if (plain(job)) ordinary.check(job, advance);
    const warning = job.previewedAt === null && uploads.get(job)?.warned;
    if ((!selective(job) && !warning) || job.registryRestoreAuth) return;
    if (job.status === 'aborted') {
      if (fs.lstatSync(restoreJobPaths(dir, job.id).recordPath, { throwIfNoEntry: false })) uncertain();
      return;
    }
    const { prior, disk } = predecessor(job, advance);
    const live = snapshot(job);
    const state = saved.get(job) ?? uploads.get(job);
    if (prior.terminal) {
      if (!matchesMirror(job, prior)) uncertain();
      return disk;
    }
    if (prior.abortOnly) {
      if (!isDeepStrictEqual(live, prior.abortOnly) ||
          fs.lstatSync(restoreJobPaths(dir, job.id).uploadPath, { throwIfNoEntry: false })) uncertain();
      return;
    }
    if (!isDeepStrictEqual(disk, state.record) && !isDeepStrictEqual(disk, state.submitted)) uncertain();
    if (prior.release && !matchesMirror(job, prior)) uncertain();
    if (prior.release && !recovered.has(job)) return;
    if (isDeepStrictEqual(live, state.proposal) &&
        (warning || ['failed', 'interrupted'].includes(job.status) || job.keyAccountingWarningPersistPending)) return;
    const expected = { ...disk };
    if (recovered.has(job)) expected.status = 'interrupted';
    // A missing display-only preview uses the generic pipeline preview.
    if (job.selectivePlan && !Object.hasOwn(live, 'selectivePublicPreview')) delete expected.selectivePublicPreview;
    if (!isDeepStrictEqual(live, expected)) uncertain();
  }
  function current(job) {
    try { exact(job); return !pending.has(job) && !shared.lookup(job.id)?.terminal; } catch { return false; }
  }
  // The startup sweep projects a locked record as interrupted without writing
  // that status. Bind only the actual swept object, before serving requests.
  function rehydrate(job, lock) {
    if (job.registryRestoreAuth) return;
    if (!job.previewedAt && job.status !== 'interrupted') remember(job);
    if (selective(job)) saved.set(job, { record: snapshot(job), refs: references(job) });
    if (plain(job) && (job.previewedAt != null || job.status === 'interrupted')) {
      if (job.status !== 'interrupted') ordinary.remember(job);
      else if (!job.observationBaselines || !hasTargetReview(job, true)) {
        try { ordinary.interrupted(job, lock); } catch { return; }
      }
    }
    if (job.status !== 'interrupted' && !shared.lookup(job.id)?.terminal) return;
    if (!selective(job) && !job.observationBaselines) return;
    try {
      const previous = read(job);
      const debt = shared.lookup(job.id);
      const missing = job.recoveryAbortRequired && job.error?.code === 'RESTORE_JOB_RECOVERY_ABORT_REQUIRED' &&
        !fs.lstatSync(restoreJobPaths(dir, job.id).uploadPath, { throwIfNoEntry: false });
      const waiting = deferred.get(job);
      const projection = { ...(waiting?.retire ? guardedProjection(previous) : previous), status: job.status };
      if (missing) Object.assign(projection, { recoveryAbortRequired: true, error: job.error });
      if (!previous || previous.id !== job.id || !isDeepStrictEqual(projection, job) ||
          (!debt?.terminal && !debt?.release && !['previewed', 'applying', 'interrupted'].includes(previous.status))) return;
      if (!selective(job) && !hasTargetReview(job, true)) return;
      let claim = debt;
      if (!waiting && !missing && debt?.selective && endpoint(debt, previous)) {
        deferred.set(job, { debt, previous: digest(previous), live: snapshot(job), refs: references(job) });
      }
      if (claim?.release) releasePosition(fs, dir, job.id, claim);
      else {
        const owner = inspectOwner(fs, lockPath, job.id);
        if (!isDeepStrictEqual(owner.lock, lock) || (debt?.proof && !isDeepStrictEqual(debt.proof, owner.proof))) return;
        claim = shared.selectiveClaim(job.id, owner.proof, previous);
      }
      const state = { record: previous, refs: references(job) };
      if (!endpoint(claim, previous)) {
        if (missing || !lostLink(claim, previous)) return;
        state.linkPredecessor = claim.record;
      }
      if (missing && !claim.terminal) claim.abortOnly = snapshot(job);
      recovered.set(job, { previous, proof: claim.proof, live: snapshot(job), refs: references(job), retire: waiting?.retire });
      saved.set(job, state);
      owners.set(job, claim);
      deferred.delete(job);
    } catch { /* Without exact evidence, only the ordinary exact match is available. */ }
  }
  function checkOwner(job, recovery) {
    if (recovery && !isDeepStrictEqual(recovery.proof, inspectOwner(fs, restoreLockPath(dir), job.id).proof)) uncertain();
  }
  function view(job, rebuilding = false, advance = false) {
    const pair = pending.get(job);
    if (!pair) {
      // The sweep can expose a lock-only interruption. GET may display it,
      // but there is no predecessor to adopt, cancel or replace.
      if (!advance && plain(job) && job.status === 'interrupted' && job.recoveryAbortRequired &&
          job.sha256 === undefined && !shared.lookup(job.id) && missingRecord(job)) return job;
      if (!rebuilding || job.selectivePlan || job.selectivePublicPreview || plain(job) || recovered.get(job)?.recheck) {
        const disk = exact(job, advance);
        const terminal = shared.lookup(job.id)?.terminal;
        if (terminal && isDeepStrictEqual(terminal, disk) && !job.encryptedCleanupPending) return disk;
      }
      return job;
    }
    const disk = read(job);
    checkOwner(job, pair.recovery);
    if (!pair.recovery && !job.registryRestoreAuth) ownership(job);
    if (!isDeepStrictEqual(pair.live, snapshot(job)) || !sameReferences(job, pair.refs)) uncertain();
    const installed = endpoint({ record: pair.previous, attempt: pair.candidate }, disk);
    if (!installed || (pair.claim && (owned(job) !== pair.claim || !endpoint(pair.claim, disk)))) uncertain();
    return installed === pair.candidate ? installed : job;
  }
  function resolve(job, rebuilding) {
    const record = view(job, rebuilding, true);
    const pair = pending.get(job);
    if (record !== job) {
      // Preserve the original authorization objects only when their complete
      // serialized values still agree with the verified installation.
      const next = { ...record };
      for (const key of ['careFileSnapshots', 'baselineJsonSnapshots', 'observationBaselines']) {
        if (job[key] != null) next[key] = job[key];
      }
      if (!isDeepStrictEqual(snapshot(next), record)) uncertain();
      if (pair.claim) advanceRecord(pair.claim, record);
      if (!Object.hasOwn(record, 'originalReviewId')) delete job.originalReviewId;
      Object.assign(job, next);
      const refs = references(job);
      const state = { record: snapshot(record), refs };
      if (pair.claim && saved.get(job)?.creating === pair.claim) state.creating = pair.claim;
      saved.set(job, state);
      if (pair.recovery) {
        recovered.set(job, { previous: state.record, proof: pair.claim.proof, live: snapshot(job), refs,
          retire: pair.recovery.retire });
      } else recovered.delete(job);
    }
    if (record === job && pair?.candidate && pair.claim?.attempt === pair.candidate) {
      advanceRecord(pair.claim, pair.previous);
    }
    pending.delete(job);
    return record !== job;
  }
  function adopt(job, rebuilding, resuming = false) {
    try {
      if (!resuming && (saved.get(job) ?? ordinary.state(job))?.linkPredecessor) return false;
      const waiting = deferred.get(job);
      if (waiting) {
        if (shared.lookup(job.id) !== waiting.debt || digest(read(job)) !== waiting.previous || !sameReferences(job, waiting.refs) ||
            !isDeepStrictEqual(snapshot(job), waiting.live)) return false;
        rehydrate(job, readRestoreLock(lockPath));
        if (deferred.has(job)) return false;
      }
      if (shared.lookup(job.id)?.terminal || (rebuilding && (owners.get(job)?.abortOnly || owners.get(job)?.release))) return false;
      resolve(job, rebuilding);
      return true;
    } catch { return false; }
  }
  function install(job, candidate, admitted) {
    if (!admitted()) return null;
    const live = snapshot(job);
    // A later checkpoint supersedes the projection; it must match in full.
    const swept = recovered.get(job);
    let recovery = swept && isDeepStrictEqual(live, { ...swept.previous, status: 'interrupted' }) ? swept : null;
    if (job.status === 'interrupted' && !recovery && !job.registryRestoreAuth) {
      const proof = owners.get(job)?.proof ?? inspectOwner(fs, lockPath, job.id).proof;
      recovery = { previous: live, proof };
    }
    // A contrary interrupted predecessor also vetoes later mutations. Never
    // adopt a candidate that was not even submitted to persistence.
    const local = saved.get(job) ?? uploads.get(job);
    const diagnostic = isDeepStrictEqual(live, local?.proposal) && (job.status === 'failed' || job.keyAccountingWarningPersistPending);
    const pair = { live, recovery, refs: references(job), previous: recovery?.previous ?? (diagnostic ? local.record : live) };
    // A veto before submission leaves the swept mirror eligible for peer
    // settlement. A local retry must first verify its original owner and record.
    if (swept) swept.recheck = true;
    const current = owned(job);
    if (current?.terminal || current?.abortOnly || current?.release) uncertain();
    checkOwner(job, recovery);
    if (!recovery && !job.registryRestoreAuth) ownership(job);
    if (!isDeepStrictEqual(read(job), pair.previous)) uncertain();
    const submitted = snapshot(candidate);
    if (recovery || current) {
      const claim = recovery ? shared.selectiveClaim(job.id, recovery.proof, pair.previous) : current;
      advanceRecord(claim, pair.previous);
      owners.set(job, claim);
      pair.claim = claim;
      claim.attempt = submitted;
    }
    pair.candidate = submitted;
    pending.set(job, pair);
    if (swept) delete swept.recheck;
    let acknowledged = false;
    try { persist(pair.candidate); acknowledged = true; }
    catch { /* Resolve from the saved bytes, including a lost rename acknowledgement. */ }
    const installed = resolve(job);
    // A held review which never installed still belongs to its original
    // owner. Do not replace it with a generic first-preview diagnostic.
    if (installed ? !acknowledged : pair.claim) uncertain();
    return installed;
  }
  // The operation layer adds its warning after the startup sweep. Bind that
  // one projection and its guard to the same authenticated swept object.
  function guard(job, retire) {
    const mirror = recovered.get(job) ?? deferred.get(job);
    if (!mirror || !sameReferences(job, mirror.refs)) return;
    const expected = guardedProjection(mirror.live);
    if (!isDeepStrictEqual(expected, snapshot(job))) return;
    mirror.live = expected;
    mirror.retire = retire;
  }
  function matchesMirror(job, claim) {
    if (owners.get(job) !== claim) return false;
    const live = snapshot(job);
    const pair = pending.get(job);
    if (pair) return Boolean(pair.candidate && sameReferences(job, pair.refs) && isDeepStrictEqual(live, pair.live) &&
      isDeepStrictEqual(pair.recovery?.proof, claim.proof) && claim.history.has(digest(pair.previous)) &&
      (claim.history.has(digest(pair.candidate)) || claim.rejected?.has(pair.candidate) || isDeepStrictEqual(claim.record, pair.previous)));
    const mirror = recovered.get(job);
    if (!mirror) {
      const refs = saved.get(job)?.refs;
      return Boolean(refs && sameReferences(job, refs) && isDeepStrictEqual(live, claim.terminal ?? claim.departing ?? claim.record));
    }
    return Boolean(isDeepStrictEqual(live, mirror.live) && sameReferences(job, mirror.refs) &&
      (claim.history.has(digest(mirror.previous)) || isDeepStrictEqual(mirror.previous, claim.attempt)));
  }
  function publish(job, record) {
    const next = snapshot(record);
    for (const key of reviewKeys) {
      if (job[key] != null && isDeepStrictEqual(snapshot(job[key]), next[key])) next[key] = job[key];
    }
    for (const key of Object.keys(job)) if (!Object.hasOwn(next, key)) delete job[key];
    Object.assign(job, next);
    saved.set(job, { record: snapshot(record), refs: references(job) });
    recovered.delete(job);
  }
  function listen(jobs, clear) {
    function settled(record, claim, diagnosticBase) {
      const job = jobs.get(record.id);
      if (diagnosticBase) {
        const state = saved.get(job);
        if (state?.released === claim && sameReferences(job, state.refs) &&
            isDeepStrictEqual(snapshot(job), diagnosticBase)) publish(job, record);
        return;
      }
      if (!job) return;
      if (claim.ordinary) {
        if (ordinary.settled(job, record, claim)) clear(job);
        return;
      }
      // A peer can finish before the creator ever entered the apply engine.
      // Notify only its unchanged preview; this grants no operation authority.
      const state = saved.get(job);
      const creating = state?.creating === claim && owners.get(job) === claim && sameReferences(job, state.refs) &&
        claim.history.has(digest(state.record)) && isDeepStrictEqual(snapshot(job), state.record);
      const waiting = deferred.get(job);
      const observed = waiting?.debt === claim && claim.proof && claim.history.has(waiting.previous) &&
        sameReferences(job, waiting.refs) && isDeepStrictEqual(snapshot(job), waiting.live);
      if (!creating && !observed && !matchesMirror(job, claim)) return;
      const mirror = recovered.get(job) ?? waiting;
      if (mirror?.retire && (record.externalAtomicHold || record.encryptedCleanupPending || !mirror.retire())) return;
      pending.delete(job);
      deferred.delete(job);
      if (claim.release === 'abort') {
        job.status = 'aborted';
        job.error = null;
        recovered.delete(job);
      } else if (claim.terminal || mirror || observed) publish(job, record);
      if (claim.release === 'clean') saved.get(job).released = claim;
      if (creating) delete state.creating;
      if (claim.terminal) {
        delete job.completionPersistPending;
        delete job.keyAccountingWarningPersistPending;
      }
      owners.delete(job);
      clear(job);
    }
    settled.selective = true;
    settled.used = (id, sha256) => {
      const job = jobs.get(id);
      if (job?.sha256 === sha256) unused.delete(job);
    };
    shared.observe(settled);
    return settled;
  }
  function unlock(job, abort) {
    const claim = owned(job);
    if (!claim) return false;
    const { terminal } = claim;
    if (terminal || abort || claim.release) exact(job);
    else {
      if (!writable(job)) uncertain();
      claim.departing = snapshot(job);
    }
    if (claim.release === 'abort' && !abort) uncertain();
    if (abort && terminal) uncertain();
    claim.release = abort ? 'abort' : terminal ? 'finish' : 'clean';
    if (terminal) {
      if (job.status !== 'applied') uncertain();
      fsyncDirectory(fs, dir);
      if (!isDeepStrictEqual(read(job), terminal)) uncertain();
    }
    settleOwner(fs, dir, job.id, claim, () => {
      if (!matchesMirror(job, claim) || !isDeepStrictEqual(read(job), terminal ?? claim.record)) uncertain();
    });
    if (abort) abort();
    if (!terminal?.externalAtomicHold && !terminal?.encryptedCleanupPending) shared.discharge(job.id, claim);
    return true;
  }
  // Called only after explicit confirmation of this upload and mode. A
  // mounted Resume can discharge Finish but cannot enter the apply engine.
  function finish(job, mode, persistJob, releaseLock) {
    const claim = shared.lookup(job.id);
    if (!claim?.terminal) return null;
    if (claim.terminal.mode !== mode || pending.has(job) || !matchesMirror(job, claim)) uncertain();
    const done = shared.claim(job.id);
    try {
      exact(job);
      if (claim.terminal.externalAtomicHold || claim.terminal.encryptedCleanupPending) uncertain();
      if (!isDeepStrictEqual(snapshot(job), claim.terminal)) {
        publish(job, claim.terminal);
        saved.get(job).record = claim.record;
      }
      if (!isDeepStrictEqual(claim.record, claim.terminal)) {
        Object.defineProperty(job, 'completionPersistPending', { configurable: true, writable: true, value: true });
        if (persistJob(job, 'recording completed apply')) return { persistence_warning: { code: 'RESTORE_APPLY_PERSIST_FAILED' } };
      }
      releaseLock(job.id);
      return {};
    } finally { done(); }
  }
  function enrolled(job) {
    const claim = owned(job);
    if (!claim) return;
    ownership(job);
    if (claim.terminal || claim.abortOnly || claim.release) uncertain();
    shared.discharge(job.id, claim);
    owners.delete(job);
  }
  const views = recoveryViews({ saved, ordinary, shared, read, snapshot, sameReferences, pending, predecessor, matchesMirror, owned, lockPath, fs });
  return { ...views, install, view, adopt, pending, rehydrate, current, write, writable, acquire, bind, remember, unlock, finish, ordinary,
    listen, enrolled, guard, unused, ticket, plain };
}

function createContinuityRelease({ fs, lockPath, restoreLockState, restoreJobs, fence }) {
  const dir = path.dirname(lockPath);
  const acquired = new WeakMap();
  function unobstructed(id) {
    if (releaseFiles(fs, dir, id).length || fence.lookup(id) || fence.blocker(id)) uncertain();
  }
  function owner(lock) {
    unobstructed(lock.jobId);
    const { proof, lock: actual } = inspectOwner(fs, lockPath, lock.jobId);
    const retained = fence.retained(lock.jobId);
    if (retained && !isDeepStrictEqual(retained.proof, proof)) uncertain();
    if (!isDeepStrictEqual(actual, lock) || (acquired.has(lock) && !isDeepStrictEqual(acquired.get(lock), proof))) uncertain();
    acquired.set(lock, proof);
    return proof;
  }
  function resume(job) {
    const lock = readRestoreLock(lockPath);
    if (lock?.jobId !== job.id) uncertain();
    const proof = owner(lock);
    if (continuityPhase(job) !== 'boundary' && !isDeepStrictEqual(proof, job.continuityCheckpoint.owner)) uncertain();
    if (fence.boundary.lookup(job.id)) fence.boundary.advance(job, proof);
    else if (continuityPhase(job) === 'boundary') uncertain();
    return lock;
  }
  // Use a separate temporary record in the existing startup sweep namespace.
  // No rename: a peer's stronger record must never be replaced by this probe.
  async function preflight(record) {
    const clock = writerClock(fs, dir), start = clock.generation;
    const placement = fence.preflightGuard(record.id);
    const check = () => {
      if (clock.generation !== start || restoreLockState.activeJobId) uncertain();
      return placement();
    };
    const { recordPath } = restoreJobPaths(dir, record.id);
    const bytes = fs.readFileSync(recordPath);
    if (!isDeepStrictEqual(JSON.parse(bytes), record) || !await scanStaging(fs, check(), check)) uncertain();
    check();
    const tmp = `${restoreJobPaths(dir, randomUUID()).recordPath}.${path.basename(recordPath)}.tmp`;
    fence.temporary(true).write(tmp, bytes);
    if (!await scanStaging(fs, check(), check)) uncertain();
    return () => { check(); if (!bytes.equals(fs.readFileSync(recordPath))) uncertain(); };
  }
  function pending(job) {
    if (fence.retained(job.id) || fence.boundary.lookup(job.id) ||
        restoreLockState.activeJobId === job.id || releaseFiles(fs, dir, job.id).length) return true;
    const lock = readRestoreLock(lockPath);
    return lock?.jobId ? lock.jobId === job.id : Boolean(fs.lstatSync(lockPath, { throwIfNoEntry: false }));
  }
  function settle(job, lock) {
    const clean = continuityPhase(job) === 'release';
    const proof = clean ? job.continuityRelease.owner : job.continuityCheckpoint?.owner;
    const claim = fence.lookup(job.id);
    if (!proof || !isDeepStrictEqual(proof, claim?.proof) || (lock && digest(lock) !== proof.digest)) uncertain();
    settleOwner(fs, dir, job.id, claim, () => {
      if (claim !== fence.lookup(job.id) ||
          !isDeepStrictEqual(readRestoreJobRecord(restoreJobPaths(dir, job.id).recordPath), job)) uncertain();
    });
  }
  function clear(job) {
    if (restoreLockState.activeJobId === job.id) restoreLockState.activeJobId = null;
  }
  function reserve(record) {
    fence.reserve(record);
    // Transfer this mirror to the shared veto, so a peer can settle it.
    clear(record);
  }
  function finish(record, binding) {
    if (releaseFiles(fs, dir, record.id).length) uncertain();
    fence.finish(record, binding);
    clear(record);
  }
  const persist = record => fence.temporary(true).persist(record);
  return { owner, pending, settle, resume, preflight, unobstructed, reserve, finish, fence, clear,
    reviews: fence.reviews, settled: fence.reviews.listen(restoreJobs, clear), persist,
    retry() {
      fence.captures.retry();
      fence.temporary()?.retry();
    },
    shutdown() {
      try { fence.captures.retry(true); }
      finally { fence.temporary()?.shutdown(); }
    },
    incomplete: () => fence.captures.incomplete() || Boolean(fence.temporary()?.incomplete()), sync: () => fsyncDirectory(fs, dir) };
}

module.exports = { createContinuityRelease, preserveContinuityReleases, continuityFence };
