'use strict';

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

function matchesOrMissing(fs, file, expected) {
  const stat = statIfPresent(fs, file);
  if (!stat) return false;
  if (!stat.isFile() || stat.size !== expected.length || !fs.readFileSync(file).equals(expected)) {
    throw new Error('Occupied creation artifact changed');
  }
  return true;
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
    const stat = statIfPresent(fs, dir);
    if (stat && !stat.isDirectory()) throw new Error('Occupied directory changed');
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

  function apply({ published, isOwnerAlive = () => true, publishRegistry }) {
    // Check the parent before the lock helper creates any directories. Recheck
    // all artifacts under the lock, even for a complete pair left by a crash.
    const parent = statIfPresent(fs, dir);
    if (parent ? !parent.isDirectory() : published) throw new Error('Occupied directory changed');
    const lockDir = `${jsonFile}.mutation-lock`;
    const lock = statIfPresent(fs, lockDir);
    if (lock && !lock.isDirectory()) throw new Error('Occupied baseline lock changed');
    // Only explicit startup supplies the dead-owner proof. During normal writes
    // the default always reports busy, without waiting under the registry lock.
    return withFileMutationLockSync(lockDir, () => {
      writeUnderLock(published);
      publishRegistry();
    }, { fsImpl: fs, startupRecovery: true, isOwnerAlive });
  }

  function assertFresh() {
    const stat = statIfPresent(fs, dir);
    if (stat && (!stat.isDirectory() || fs.readdirSync(dir).length)) {
      throw Object.assign(new Error('Enclosure data changed before creation.'), { code: 'REGISTRY_CAS_MISMATCH' });
    }
  }
  return { assertFresh, apply };
}

module.exports = { prepareOccupiedFiles };
