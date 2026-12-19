'use strict';

const crypto = require('crypto');
const { writeFileAtomicDurable } = require('./atomic-write');
const { isReservedOperationalRootName } = require('./backup-path-policy');
const { isDemoTerrariumId } = require('./demo-mode');
const { validateOccupancyAuthority } = require('./occupancy-authority');
const { withFileMutationLockSync } = require('./fs-mutation-lock');
const { createAtomicBaselinePersistence, REGENERATION_NOTICE } = require('./occupancy-persistence');

// The registry is the last file published. Never infer ownership from the presence of a
// directory, or accept a path from a journal. The manifest comes from the frozen registry.
function occupiedEntry(registry, creation) {
  const { id, baseline, markdown } = creation;
  const entry = registry.terrariums.at(-1);
  if (typeof id !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) || id === 'auth' ||
      isReservedOperationalRootName(id) || isDemoTerrariumId(id) || entry?.id !== id || entry.role === 'reference' ||
      typeof entry.species !== 'string' || !entry.species || typeof markdown !== 'string' || !markdown) {
    throw new Error('Invalid occupied registration');
  }
  const resident = baseline.residents?.[0];
  if (baseline.bioactive !== false || !Array.isArray(baseline.residents) || baseline.residents.length !== 1 ||
      !resident?.id || resident.id !== baseline.primary_resident_id ||
      resident.species !== entry.species || resident.name !== (entry.resident || '') ||
      (baseline.schema_version !== undefined && !validateOccupancyAuthority(baseline).valid)) {
    throw new Error('Occupied baseline does not match registration');
  }
  return entry;
}

function statIfPresent(fs, file) {
  try { return fs.lstatSync(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}

function occupiedDirectory(fs, dir) {
  const stat = statIfPresent(fs, dir);
  if (stat && !stat.isDirectory()) throw new Error('Occupied directory changed');
  return stat;
}

function matchesOrMissing(fs, file, expected) {
  const stat = statIfPresent(fs, file);
  if (!stat) return false;
  if (!stat.isFile() || stat.size !== expected.length || !fs.readFileSync(file).equals(expected)) {
    throw new Error('Occupied creation artifact changed');
  }
  return true;
}

// A process lease protects preparation. Before registration the journal itself
// takes ownership: a process restart or lease expiry must not admit a writer.
// Only the registry lock holder can resume this exact reservation in place.
const reservationKind = 'occupied-creation-v3';
const completedKind = 'occupied-creation-v3-complete';
const leaseUntil = '9999-12-31T23:59:59.999Z';
const cleanupPath = lock => `${lock}.releasing-occupied-v3`;
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const isHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function reservationBytes(id, journalHash, registryHash, json, markdown, manifest) {
  const token = hash(JSON.stringify([id, journalHash, registryHash, hash(json), hash(markdown), hash(manifest)]));
  return JSON.stringify({ kind: reservationKind, id, journalHash, registryHash, token, leaseUntil });
}

// Completion names the verified reservation, not a later generation of the
// files. It is a cleanup proof only, never authority to publish or replay.
function completionBytes({ id, journalHash, registryHash }, reservationToken) {
  const proof = { kind: completedKind, id, journalHash, registryHash, reservationToken };
  return JSON.stringify({ ...proof, token: hash(JSON.stringify(proof)), leaseUntil });
}

function reservationAt(fs, path, dir) {
  // lstat of the lock alone would follow a substituted enclosure symlink.
  // Check the parent on every lookup, including the checks around release.
  if (!occupiedDirectory(fs, path.dirname(dir))) return null;
  const lock = statIfPresent(fs, dir);
  if (!lock) return null;
  if (!lock.isDirectory()) throw new Error('Occupied baseline lock changed');
  const file = path.join(dir, 'owner.json');
  const stat = statIfPresent(fs, file);
  if (!stat) return null;
  if (!stat.isFile() || stat.size > 4096) throw new Error('Invalid occupied lock owner');
  const raw = fs.readFileSync(file, 'utf8');
  const owner = JSON.parse(raw);
  if (owner.kind !== reservationKind && owner.kind !== completedKind) {
    if ('journalHash' in owner || 'reservationToken' in owner) throw new Error('Unknown creation reservation');
    return null;
  }
  if (owner.id !== path.basename(path.dirname(dir)) || !isHash(owner.journalHash) || !isHash(owner.registryHash) || !isHash(owner.token)) {
    throw new Error('Invalid creation reservation');
  }
  if (owner.kind === completedKind && (!isHash(owner.reservationToken) || raw !== completionBytes(owner, owner.reservationToken))) {
    throw new Error('Invalid creation completion');
  }
  return { raw, owner };
}

function assertReservation(fs, path, dir, expected) {
  if (reservationAt(fs, path, dir)?.raw !== expected) throw new Error('Occupied reservation changed');
}

// A crash before the atomic owner replacement can strand a temporary file.
// Only discard a regular file containing a prefix of this exact completion.
function clearInterruptedCopies(fs, path, moved, expected) {
  for (const name of fs.readdirSync(moved)) {
    if (name === 'owner.json') continue;
    const file = path.join(moved, name);
    const stat = fs.lstatSync(file);
    if (!/^owner\.json\.\d+\.\d+\.[a-f0-9]{16}\.tmp$/.test(name) || !stat.isFile() ||
        stat.size > expected.length || !expected.startsWith(fs.readFileSync(file, 'utf8'))) {
      throw new Error('Unexpected occupied cleanup file');
    }
    fs.unlinkSync(file);
  }
}

function cleanupDetached(fs, path, moved, expected, directorySync) {
  // The release was already committed while the canonical lock was held.
  // Keep its proof until the parent entry is durable. A successor may now
  // own the canonical lock: never inspect its data or move it back.
  assertReservation(fs, path, moved, expected);
  directorySync(fs, path.dirname(moved));
  assertReservation(fs, path, moved, expected);
  clearInterruptedCopies(fs, path, moved, expected);
  assertReservation(fs, path, moved, expected);
  fs.unlinkSync(path.join(moved, 'owner.json'));
  fs.rmdirSync(moved);
}

function detachCompleted(fs, path, lockDir, expected, directorySync) {
  // Repeat these barriers after an uncertain owner replacement. No ordinary
  // writer can enter until the non-expiring completion proof is durable.
  assertReservation(fs, path, lockDir, expected);
  directorySync(fs, lockDir);
  directorySync(fs, path.dirname(lockDir));
  assertReservation(fs, path, lockDir, expected);
  const moved = cleanupPath(lockDir);
  if (statIfPresent(fs, moved)) throw new Error('Occupied cleanup path changed');
  fs.renameSync(lockDir, moved);
  cleanupDetached(fs, path, moved, expected, directorySync);
}

function releaseReservation(fs, path, lockDir, expected, directorySync) {
  assertReservation(fs, path, lockDir, expected);
  const reservation = JSON.parse(expected);
  const completed = completionBytes(reservation, reservation.token);
  writeFileAtomicDurable(fs, path.join(lockDir, 'owner.json'), completed);
  detachCompleted(fs, path, lockDir, completed, directorySync);
}

function releaseForEntry({ fs, path, notesDir, readRegistryBytes, directorySync }, id) {
  if (typeof id !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) return null;
  const dir = path.join(notesDir, id);
  const json = path.join(dir, 'enclosure_baseline.json');
  const lockDir = `${json}.mutation-lock`;
  const reservation = reservationAt(fs, path, lockDir);
  const moved = cleanupPath(lockDir);
  const detached = reservationAt(fs, path, moved);
  if (detached) {
    if (reservation || detached.owner.kind !== completedKind) throw new Error('Ambiguous occupied release');
    return () => cleanupDetached(fs, path, moved, detached.raw, directorySync);
  }
  // An exit between unlink and rmdir leaves only the dedicated, empty
  // cleanup directory. Never recursively delete it or touch a successor.
  if (statIfPresent(fs, moved)) {
    if (reservation || fs.readdirSync(moved).length) throw new Error('Unknown occupied cleanup');
    return () => {
      occupiedDirectory(fs, dir);
      fs.rmdirSync(moved);
    };
  }
  if (!reservation) return null;
  if (reservation.owner.kind === completedKind) {
    return () => detachCompleted(fs, path, lockDir, reservation.raw, directorySync);
  }
  return () => {
    assertReservation(fs, path, lockDir, reservation.raw);
    const read = file => {
      if (!statIfPresent(fs, file)?.isFile()) throw new Error('Missing occupied artifact');
      return fs.readFileSync(file);
    };
    const markdown = path.join(dir, 'enclosure_baseline.txt');
    if (statIfPresent(fs, `${markdown}.regeneration-required`)) throw new Error('Incomplete occupied creation');
    const expected = reservationBytes(id, reservation.owner.journalHash, hash(readRegistryBytes()),
      read(json), read(markdown), read(path.join(dir, 'terrarium.json')));
    if (expected !== reservation.raw) throw new Error('Published creation changed');
    releaseReservation(fs, path, lockDir, expected, directorySync);
  };
}

// Publication appends its entry last. On startup also check earlier registered
// IDs for completed locks restored by a crash after a later registry update.
function pendingOccupiedRelease(deps, startup = false) {
  const registry = deps.readRegistryBytes();
  if (registry === null) return null;
  const entries = JSON.parse(registry)?.terrariums;
  if (!Array.isArray(entries)) return null;
  const releases = (startup ? entries : entries.slice(-1)).map(entry => releaseForEntry(deps, entry?.id)).filter(Boolean);
  return releases.length ? () => { for (const release of releases) release(); } : null;
}

function prepareOccupiedFiles({ fs, path, notesDir, durableWrite, directorySync }, registry, creation) {
  const entry = occupiedEntry(registry, creation);
  const dir = path.join(notesDir, entry.id);
  const jsonFile = path.join(dir, 'enclosure_baseline.json');
  const markdownFile = path.join(dir, 'enclosure_baseline.txt');
  const marker = `${markdownFile}.regeneration-required`;
  const manifest = path.join(dir, 'terrarium.json');
  const json = Buffer.from(JSON.stringify(creation.baseline, null, 2));
  const markdown = Buffer.from(creation.markdown);
  const manifestBytes = Buffer.from(JSON.stringify(entry, null, 2));
  const persist = createAtomicBaselinePersistence({ fs, writeDurably: (file, bytes) => durableWrite(fs, file, bytes) });

  function inspect() {
    occupiedDirectory(fs, dir);
    const hasJson = matchesOrMissing(fs, jsonFile, json);
    const hasMarkdown = matchesOrMissing(fs, markdownFile, markdown);
    const hasMarker = matchesOrMissing(fs, marker, Buffer.from(REGENERATION_NOTICE));
    const hasManifest = matchesOrMissing(fs, manifest, manifestBytes);
    return { hasJson, hasManifest, complete: hasJson && hasMarkdown && !hasMarker };
  }

  function writeUnderLock(published) {
    const state = inspect();
    if (published && (!state.complete || !state.hasManifest)) throw new Error('Published creation changed');
    if (!state.complete) {
      persist({ jsonFile, markdownFile, jsonContent: json, markdown, expectedJson: state.hasJson ? json : null,
        beforeWrite: inspect, lockHeld: true });
    }
    if (!state.hasManifest && !matchesOrMissing(fs, manifest, manifestBytes)) durableWrite(fs, manifest, manifestBytes);
    directorySync(fs, dir);
    directorySync(fs, notesDir);
    const after = inspect();
    if (!after.complete || !after.hasManifest) throw new Error('Incomplete occupied creation');
  }

  function apply({ published, isOwnerAlive = () => true, publishRegistry, journalHash, registryHash }) {
    // Check the parent before the lock helper creates any directories. Recheck
    // all artifacts under the lock, even for a complete pair left by a crash.
    if (!occupiedDirectory(fs, dir) && published) throw new Error('Occupied directory changed');
    const lockDir = `${jsonFile}.mutation-lock`;
    const expected = reservationBytes(entry.id, journalHash, registryHash, json, markdown, manifestBytes);
    const finish = () => {
      // Repeat both barriers on replay after an uncertain owner-file rename.
      directorySync(fs, lockDir);
      directorySync(fs, dir);
      assertReservation(fs, path, lockDir, expected);
      publishRegistry();
      releaseReservation(fs, path, lockDir, expected, directorySync);
    };
    if (reservationAt(fs, path, lockDir)) {
      assertReservation(fs, path, lockDir, expected);
      writeUnderLock(published);
      return finish();
    }
    // Only explicit startup supplies the dead-owner proof. During normal writes
    // the default always reports busy, without waiting under the registry lock.
    const token = crypto.randomBytes(24).toString('hex');
    return withFileMutationLockSync(lockDir, () => {
      writeUnderLock(published);
      const ownerFile = path.join(lockDir, 'owner.json');
      if (JSON.parse(fs.readFileSync(ownerFile, 'utf8')).token !== token) throw new Error('Occupied lock changed');
      // Transfer atomically to a different token. The process lock's finally
      // releases only its own token, never a pending journal's reservation.
      writeFileAtomicDurable(fs, ownerFile, expected);
      finish();
    }, { fsImpl: fs, token, startupRecovery: true, isOwnerAlive });
  }

  function assertFresh() {
    const stat = statIfPresent(fs, dir);
    if (stat && (!stat.isDirectory() || fs.readdirSync(dir).length)) {
      throw Object.assign(new Error('Enclosure data changed before creation.'), { code: 'REGISTRY_CAS_MISMATCH' });
    }
  }
  return { assertFresh, apply };
}

module.exports = { prepareOccupiedFiles, pendingOccupiedRelease };
