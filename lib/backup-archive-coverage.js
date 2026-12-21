'use strict';

const { createHash } = require('node:crypto');
const { openPrivateStagingRoot, assertRootPlacement, readPrivateFileAtRoot } = require('./backup-managed-export-staging');
const { acquireFdFlock } = require('./backup-retention-fences');
const { TERRARIUM_ID_REGEX } = require('./backup-v2-selection-parse');
const { isReferenceZone } = require('./backup-recovery/capture-values');
const { BACKUP_WIRE_FORMAT, BACKUP_FORMAT_VERSION_V2, BACKUP_SCOPE_SELECTIVE } = require('./backup-manifest-v2');

// Local advisory evidence only. Neither delivery receipts nor the recovery
// journal can acquire new fields without breaking older exact-schema readers.
const FILE = '.backup-archive-coverage-v1.json';
const MAX_BYTES = 256 * 1024;
const MAX_RECORDS = 1024;
const MAX_IDS = 1024;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function validIds(ids) {
  return Array.isArray(ids) && ids.length <= MAX_IDS && ids.every((id, i) =>
    typeof id === 'string' && id.length <= 128 && TERRARIUM_ID_REGEX.test(id) && (!i || ids[i - 1] < id));
}

function validMembership(value) {
  const ids = value?.terrarium_ids, refs = value?.reference_ids;
  return validIds(ids) && validIds(refs) && ids.length + refs.length > 0 && ids.length + refs.length <= MAX_IDS &&
    new Set([...ids, ...refs]).size === ids.length + refs.length;
}

function manifestMembership(manifest, selection) {
  const ids = manifest?.selection?.terrariums;
  if (manifest?.format !== BACKUP_WIRE_FORMAT || manifest.version !== BACKUP_FORMAT_VERSION_V2 || manifest.archive_scope !== BACKUP_SCOPE_SELECTIVE ||
      !validIds(ids) || !ids.length || !Array.isArray(selection?.terrariums) || selection.terrariums.length !== ids.length ||
      !Array.isArray(manifest.terrariums) || manifest.terrariums.length !== ids.length ||
      !Array.isArray(manifest.categories) || !manifest.categories.some(c => c?.id === 'core' && c.status === 'included')) return null;
  const roles = new Map(manifest.terrariums.map(row => [row?.id, row?.role]));
  const animals = [], references = [];
  for (const [i, id] of ids.entries()) {
    if (selection.terrariums[i] !== id || !['animal', 'reference'].includes(roles.get(id))) return null;
    // The v2 exporter supplies the animal default for an untagged historical row.
    (isReferenceZone({ id, role: roles.get(id) }) ? references : animals).push(id);
  }
  return Object.freeze({ terrarium_ids: Object.freeze(animals), reference_ids: Object.freeze(references) });
}

// The exact verified receipt binds kind, producer, destination, attempt,
// archive digest, size and verification time. Store no paths, names or notes.
function encode(entries) {
  const records = [...entries];
  return Buffer.from(JSON.stringify({ records, checksum: digest(JSON.stringify(records)) }));
}

function readIndex(fs, root) {
  const { bytes } = readPrivateFileAtRoot(fs, root, FILE, MAX_BYTES);
  let records;
  try { records = JSON.parse(bytes.toString('utf8'))?.records; } catch { return null; }
  if (!Array.isArray(records) || records.length > MAX_RECORDS) return null;
  const entries = new Map();
  for (const entry of records) {
    if (!Array.isArray(entry)) return null;
    const [key, value] = entry;
    if (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key) || !validMembership(value)) return null;
    entries.set(key, { terrarium_ids: value.terrarium_ids, reference_ids: value.reference_ids });
  }
  return bytes.equals(encode(entries)) ? entries : null;
}

function createArchiveCoverage({ fs, path, stagingDir, logger }) {
  const reported = new Set();
  function warn(reason) {
    if (reported.has(reason)) return;
    reported.add(reason);
    try { logger?.warn?.(`[Backup] Archive coverage: ${reason}. Check retention warnings before deleting backups.`); }
    catch { /* Logging cannot change a verified delivery. */ }
  }

  function snapshot() {
    let root;
    try {
      root = openPrivateStagingRoot(fs, path, stagingDir, false);
      const entries = readIndex(fs, root);
      return receipt => entries?.get(digest(receipt));
    } finally { if (root) fs.closeSync(root.fd); }
  }

  function record(receipt, membership) {
    if (!validMembership(membership)) return;
    const key = digest(receipt);
    const root = openPrivateStagingRoot(fs, path, stagingDir, false);
    const base = `/proc/self/fd/${root.fd}/${FILE}`;
    const temp = `${base}.tmp`;
    let owned = false;
    try {
      // The kernel releases this lock on exit. A temp file's age or contents
      // cannot prove that a writer stopped. Never adopt its membership hints.
      acquireFdFlock({ fd: root.fd });
      if (fs.lstatSync(temp, { throwIfNoEntry: false })) {
        readPrivateFileAtRoot(fs, root, `${FILE}.tmp`, MAX_BYTES);
        fs.unlinkSync(temp);
        warn('discarded an interrupted update');
      }
      const fd = fs.openSync(temp, 'wx', 0o600);
      owned = true;
      try {
        const existing = fs.lstatSync(base, { throwIfNoEntry: false }) ? readIndex(fs, root) : new Map();
        if (!existing) warn('damaged index; starting fresh with verified deliveries');
        const entries = existing || new Map();
        if (entries.has(key)) return;
        entries.set(key, membership);
        if (entries.size > MAX_RECORDS) entries.delete(entries.keys().next().value);
        let bytes = encode(entries);
        while (bytes.length > MAX_BYTES) {
          // Drop the oldest quarter to keep compaction work bounded.
          const remove = Math.ceil(entries.size / 4);
          for (let i = 0; i < remove; i++) entries.delete(entries.keys().next().value);
          bytes = encode(entries);
        }
        fs.writeFileSync(fd, bytes);
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      assertRootPlacement(fs, root);
      fs.renameSync(temp, base);
      owned = false;
      fs.fsyncSync(root.fd);
    } finally {
      try { if (owned) fs.unlinkSync(temp); } finally { fs.closeSync(root.fd); }
    }
  }

  return Object.freeze({
    snapshot() { try { return snapshot(); } catch { return null; } },
    record(receipt, membership) {
      try { record(receipt, membership); }
      catch (error) { warn(error.code === 'BACKUP_RETENTION_LOCK_HELD' ? 'writer busy; update skipped' : 'index unavailable; check private export staging'); }
    }
  });
}

module.exports = { createArchiveCoverage, manifestMembership, validMembership };
