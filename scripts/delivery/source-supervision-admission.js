'use strict';

// A checkout-independent admission fence for foreground source mutations and
// maintenance. It deliberately never guesses whether a crashed owner is stale.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { fsyncDirectory } = require('../../lib/atomic-write');
const { trustedDirectory, readPrivateRegularFile } = require('./admin-store-private');
const { bootId } = require('../local-ci/gate-receipt');
const { identity: nativeIdentity } = require('../local-ci/delivery-supervision');
const { LIVE, ID, absent, directoryIdentity, readNames, readNativeRequestIds, readSourceSupervisionRetirementView } =
  require('./source-supervision-retirement-view');
const { withSourceDirectoryLock } = require('./source-native-directory-lock');
const { NATIVE_LIMIT } = require('./source-capacity-policy');
const historyControl = require('./source-history-control');

const leases = new WeakMap();
const NAME = 'delivery-supervision-admission-v1';
const OWNER = 'owner.json';
const MAINTENANCE = 'maintenance';
const WRITERS = 'writers';
const REGISTRATION_WAIT_MS = 1500;
const registrationWait = new Int32Array(new SharedArrayBuffer(4));
const unallocated = new WeakSet();
const publicationPermits = new Map();
const legacyCommonDirs = new Set();
const fail = () => { throw new Error('Source supervision admission unavailable.'); };

function historyIdle(common) {
  try {
    const value = historyControl.assertSourceHistoryIdle(common);
    if (value === null) legacyCommonDirs.add(common);
    return value;
  } catch (error) {
    if (legacyCommonDirs.has(common) && absent(path.join(common, 'delivery-source-history-v2')) &&
        absent(path.join(common, 'delivery-source-history-v2-adoption.json'))) return null;
    throw error;
  }
}

function resolveCommon(cwd, inodes) {
  if (typeof cwd !== 'string' || path.resolve(cwd) !== cwd || fs.realpathSync(cwd) !== cwd) fail();
  const [top, common, extra] = execFileSync('/usr/bin/git', [
    'rev-parse', '--show-toplevel', '--path-format=absolute', '--git-common-dir'
  ], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000, maxBuffer: 8192,
    env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_LAZY_FETCH: '1' }
  }).trimEnd().split('\n');
  if (top !== cwd || extra !== undefined || !common || path.resolve(common) !== common) fail();
  return { common, identity: directoryIdentity(common, inodes, false) };
}
function commonPath(cwd) { return resolveCommon(cwd).common; }
function nativeOwner() {
  const { pid, start } = nativeIdentity(process.pid);
  const boot = bootId();
  if (!/^[1-9]\d*$/.test(start) || !/^[a-f0-9-]{36}$/.test(boot)) fail();
  return { pid, start, boot };
}

function readOwnedLease(state) {
  const owner = nativeOwner();
  if (owner.pid !== state.owner.pid || owner.start !== state.owner.start || owner.boot !== state.owner.boot) fail();
  const current = readPrivateRegularFile(state.ownerPath, { maxBytes: 512, inodeMap: state.inodes });
  if (!current.bytes.equals(state.bytes) || current.stat.dev !== state.file.dev || current.stat.ino !== state.file.ino) fail();
}

function createOwnerFile(state) {
  const fd = fs.openSync(state.ownerPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL |
    fs.constants.O_NOFOLLOW, 0o600);
  try {
    fs.fchmodSync(fd, 0o600);
    state.file = fs.fstatSync(fd);
    fs.writeFileSync(fd, state.bytes);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  fsyncDirectory(fs, state.dir);
  readOwnedLease(state);
}

function ensureDirectory(directory, parent, inodes) {
  try { fs.mkdirSync(directory, { mode: 0o700 }); fsyncDirectory(fs, parent); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  trustedDirectory(directory, { privateMode: true, inodeMap: inodes });
}

function writerIds(root, inodes) {
  const writers = path.join(root, WRITERS);
  if (absent(writers)) return [];
  trustedDirectory(writers, { privateMode: true, inodeMap: inodes });
  return readNames(writers, NATIVE_LIMIT + 1).map(id => {
    if (!ID.test(id)) fail();
    trustedDirectory(path.join(writers, id), { privateMode: true, inodeMap: inodes });
    return id;
  });
}

function compatible(state) {
  return state.kind === 'source' ? absent(path.join(state.root, MAINTENANCE)) :
    absent(path.join(state.root, 'registration')) && writerIds(state.root, state.inodes).length === 0;
}

function makeLease(state) {
  const lease = Object.freeze({ release() {
    if (leases.get(lease) !== state) fail();
    readOwnedLease(state);
    const listing = fs.opendirSync(state.dir);
    try { if (listing.readSync()?.name !== OWNER || listing.readSync()) fail(); }
    finally { listing.closeSync(); }
    fs.unlinkSync(state.ownerPath); fsyncDirectory(fs, state.dir);
    fs.rmdirSync(state.dir); fsyncDirectory(fs, path.dirname(state.dir));
    leases.delete(lease);
  } });
  leases.set(lease, state);
  return lease;
}

function claimSourceHistoryRequest(lease, cwd) {
  const { state, control } = inspectAdmission(lease, cwd, 'source');
  const { common } = state;
  if (state.requestClaim) fail();
  if (!control) {
    state.requestClaim = { common, requestId: null, v2: false };
    return null;
  }
  const registration = publishLease({ common, root: state.root, dir: path.join(state.root, 'registration'),
    inodes: new Map(state.inodes), owner: state.owner, kind: 'registration', waitMs: REGISTRATION_WAIT_MS });
  try {
    const nativeRoot = path.join(common, LIVE), native = path.join(nativeRoot, path.basename(state.dir));
    if (!absent(native) || !absent(path.join(state.root, MAINTENANCE))) fail();
    if (!absent(nativeRoot)) trustedDirectory(nativeRoot, { privateMode: true, inodeMap: state.inodes });
    const current = historyControl.proposeSourceHistoryId(common, 'request');
    if (current !== path.basename(state.dir) ||
        !historyControl.consumeSourceHistoryId(common, 'request', current)) fail();
    state.requestClaim = { common, requestId: current, v2: true, epoch: historyEpoch(control) };
    return current;
  } finally { registration.release(); }
}

function historyEpoch(control) {
  // Verified immutable control, not a counter or a changing transaction checkpoint.
  return control === null ? null : JSON.stringify(control);
}
function matchesClaim(state, control, requestId) {
  const claim = state.requestClaim;
  return claim?.v2 === true && claim.common === state.common && path.basename(state.dir) === requestId &&
    claim.requestId === requestId && claim.epoch === historyEpoch(control);
}
function assertSourceHistoryRequestClaim(lease, cwd, requestId) {
  const { state, control } = inspectAdmission(lease, cwd, 'source');
  if (!control || !matchesClaim(state, control, requestId)) fail();
}

function makeLeaseDirectory(dir, waitMs) {
  const deadline = process.hrtime.bigint() + BigInt(waitMs) * 1000000n;
  for (;;) {
    try { fs.mkdirSync(dir, { mode: 0o700 }); return; }
    catch (error) {
      const remaining = Number(deadline - process.hrtime.bigint()) / 1000000;
      if (error.code !== 'EEXIST' || remaining <= 0) throw error;
      Atomics.wait(registrationWait, 0, 0, Math.min(20, remaining));
    }
  }
}

function publishLease({ common, root, dir, inodes, owner, kind, waitMs = 0 }) {
  makeLeaseDirectory(dir, waitMs); fsyncDirectory(fs, path.dirname(dir));
  trustedDirectory(dir, { privateMode: true, inodeMap: inodes });
  const bytes = Buffer.from(JSON.stringify({ version: 1, kind, ...owner, token: crypto.randomBytes(24).toString('hex') }));
  const state = { common, root, dir, inodes, owner, kind, ownerPath: path.join(dir, OWNER), bytes };
  createOwnerFile(state);
  return makeLease(state);
}

function acquireSourceSupervisionAdmission(cwd, kind, requestId) {
  if (!['source', 'maintenance'].includes(kind) ||
      (requestId !== undefined && (typeof requestId !== 'string' || !ID.test(requestId)))) fail();
  const inodes = new Map(), { common, identity } = resolveCommon(cwd, inodes);
  const publish = () => publishAdmission(common, kind, inodes, requestId);
  // The CLI's earlier proposal is only a hint. Sample and publish under the
  // initializer's common inode; populated adoption already holds it for maintenance.
  return kind === 'source' ? withSourceDirectoryLock(common, publish, { expected: identity }) : publish();
}

function publishAdmission(common, kind, inodes, requestId = crypto.randomBytes(16).toString('hex')) {
  const history = historyIdle(common);
  if (kind === 'source') {
    const proposed = historyControl.proposeSourceHistoryId(common, 'request');
    if (history === null ? proposed !== null : proposed !== requestId) fail();
  }
  const root = path.join(common, NAME), owner = nativeOwner();
  trustedDirectory(common, { inodeMap: inodes });
  ensureDirectory(root, common, inodes);
  if (!compatible({ root, kind, inodes })) fail();
  const parent = kind === 'maintenance' ? root : path.join(root, WRITERS);
  if (kind === 'source') ensureDirectory(parent, root, inodes);
  const dir = path.join(parent, kind === 'source' ? requestId : MAINTENANCE);
  const lease = publishLease({ common, root, dir, inodes, owner, kind });
  // Both sides publish before their second check. A racing writer that cannot
  // pass it has not created a locator, worker, or native supervision record.
  if (!compatible({ root, kind, inodes })) { lease.release(); fail(); }
  leases.get(lease).epoch = historyEpoch(history);
  return lease;
}

function inspectAdmission(lease, cwd, kind) {
  const state = leases.get(lease);
  if (!state || state.kind !== kind || state.common !== commonPath(cwd)) fail();
  readOwnedLease(state);
  const control = kind === 'source' ? historyIdle(state.common) : null;
  if (kind === 'source' && state.epoch !== historyEpoch(control)) fail();
  if (kind === 'maintenance' && !compatible(state)) fail();
  return { state, control };
}
function assertSourceSupervisionAdmission(lease, cwd, kind) {
  return inspectAdmission(lease, cwd, kind).state.common;
}

function registerSourceSupervision(lease, cwd, persist, beforePersist = () => {}) {
  const { state, control } = inspectAdmission(lease, cwd, 'source');
  const { common, root, owner, inodes, dir } = state;
  const requestId = path.basename(dir);
  if (control && !matchesClaim(state, control, requestId)) fail();
  const nativeRoot = path.join(common, LIVE), native = path.join(nativeRoot, requestId);
  const registration = publishLease({ common, root, dir: path.join(root, 'registration'),
    inodes: new Map(inodes), owner, kind: 'registration', waitMs: REGISTRATION_WAIT_MS });
  // Only initial native record creation is serialized. Do not hold this gate
  // through worker authorization or conflate it with journal allocation.
  const noRecord = () => {
    trustedDirectory(common, { inodeMap: inodes });
    if (!absent(nativeRoot)) trustedDirectory(nativeRoot, { privateMode: true, inodeMap: inodes });
    return absent(native);
  };
  if (!noRecord()) { registration.release(); fail(); }
  let result;
  try {
    beforePersist();
    publicationPermits.set(common, { lease, registration, used: false });
    try { result = persist(); }
    finally { publicationPermits.delete(common); }
  }
  catch (error) {
    // The recorder's first request-specific effect is creating this exact
    // directory. If present or uninspectable the write is ambiguous.
    if (noRecord()) {
      registration.release();
      if (error && typeof error === 'object') unallocated.add(error);
    }
    throw error;
  }
  if (result && typeof result.then === 'function') {
    Promise.resolve(result).catch(() => {});
    fail();
  }
  registration.release();
  return result;
}

function verifyPublicationPermit(permit, common, requestId, control) {
  const writer = leases.get(permit.lease), registration = leases.get(permit.registration);
  if (publicationPermits.get(common) !== permit || writer?.kind !== 'source' || writer.common !== common ||
      registration?.kind !== 'registration' || registration.common !== common ||
      path.basename(writer.dir) !== requestId || writer.epoch !== historyEpoch(control) ||
      (control !== null && !matchesClaim(writer, control, requestId))) fail();
  readOwnedLease(writer);
  readOwnedLease(registration);
}
function consumePublication(common, requestId) {
  const control = historyIdle(common), permit = publicationPermits.get(common);
  if (!permit && control === null) return null;
  if (!permit || permit.used) fail();
  verifyPublicationPermit(permit, common, requestId, control);
  permit.used = true;
  return permit;
}
function assertSourceHistoryPublication(common, requestId) {
  consumePublication(common, requestId);
}

// Consume the permit before creating even the native root. Count under its
// flock later, discounting only the caller's verified pending marker.
function nativePublicationRunway(common, requestId) {
  const permit = consumePublication(common, requestId);
  return () => {
    const counts = inspectNativeCapacity(common, requestId, permit !== null, permit);
    return counts.limit - counts.live - counts.pending + (permit ? 1 : 0);
  };
}

function proposeSourceSupervisionRequestId(cwd) {
  return historyControl.proposeSourceHistoryId(commonPath(cwd), 'request');
}

function assertSourceSupervisionCapacity(cwd, requestId) {
  const snapshot = inspectSourceSupervisionCapacity(cwd, requestId);
  if (requestId === undefined) return { available: snapshot.live + snapshot.pending < NATIVE_LIMIT };
  return { available: snapshot.live + snapshot.pending <= NATIVE_LIMIT };
}

function inspectSourceSupervisionCapacity(cwd, requestId) {
  return inspectNativeCapacity(commonPath(cwd), requestId, requestId !== undefined);
}

function inspectNativeCapacity(common, requestId, requirePendingMarker, permit) {
  const historyStart = historyControl.readSourceHistoryObservation(common);
  // Undefined denotes read-only inspection; null is a prospective direct legacy write.
  if (permit === null && (historyStart.epoch !== null || !absent(path.join(common, NAME, MAINTENANCE)) ||
      !absent(path.join(common, NAME, 'registration')))) fail();
  const control = historyIdle(common);
  if (permit) verifyPublicationPermit(permit, common, requestId, control);
  const root = path.join(common, LIVE), inodes = new Map();
  const view = readSourceSupervisionRetirementView(common);
  if (requestId !== undefined && view.retiredIds.includes(requestId)) fail();
  trustedDirectory(common, { inodeMap: inodes });
  // Count pending registrations before the native listing: if a visible
  // writer marker disappears meanwhile, its native record has already settled.
  const pending = writerIds(path.join(common, NAME), inodes);
  // A pending marker reserves its ID as well as its slot. A direct recorder owns neither.
  if (permit === null && pending.includes(requestId)) fail();
  const live = new Set();
  try { trustedDirectory(root, { privateMode: true, inodeMap: inodes }); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (!absent(root)) {
    for (const id of readNativeRequestIds(root)) {
      trustedDirectory(path.join(root, id), { privateMode: true, inodeMap: inodes });
      live.add(id);
    }
    trustedDirectory(root, { privateMode: true, inodeMap: inodes });
  }
  if (view.token !== readSourceSupervisionRetirementView(common).token) fail();
  historyIdle(common);
  const historyEnd = historyControl.readSourceHistoryObservation(common);
  if (JSON.stringify(historyStart) !== JSON.stringify(historyEnd)) fail();
  const pendingIds = pending.filter(id => !live.has(id));
  if (requirePendingMarker && !pendingIds.includes(requestId)) fail();
  return { limit: NATIVE_LIMIT, live: live.size, pending: pendingIds.length };
}

module.exports = { acquireSourceSupervisionAdmission, assertSourceSupervisionAdmission,
  assertSourceSupervisionCapacity, inspectSourceSupervisionCapacity, registerSourceSupervision, claimSourceHistoryRequest,
  assertSourceHistoryRequestClaim, sourceRegistrationUnallocated: error => unallocated.has(error),
  sourceSupervisionCommon: commonPath, proposeSourceSupervisionRequestId, assertSourceHistoryPublication, nativePublicationRunway };
