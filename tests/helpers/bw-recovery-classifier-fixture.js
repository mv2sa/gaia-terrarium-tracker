'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');

const {
  makeSafeScratchDir,
  isPidAlive,
  captureAuthorityMetaSnapshot,
  captureFilesystemSnapshot,
  runChildProcessCrash
} = require('./bw-recovery-security-fixture');

const sha256Hex = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

const PENDING = 'continuity-reserved-pending-v1';
const TICKET = 'continuity-reserved-ticket-v1';
const COMPLETIONS = 'continuity-reserved-completions-v1';
const CURRENT = 'continuity-current-v1';

/** Read-only allowlisted authority_meta record. */
function readMetaJson(authorityRoot, key) {
  const db = new Database(path.join(authorityRoot, 'authority.db'), { readonly: true });
  try {
    const row = db.prepare('SELECT value FROM authority_meta WHERE key=?').get(key);
    return row ? JSON.parse(row.value) : null;
  } finally { db.close(); }
}

/** Read-only current sealed head row. */
function readHeadRow(authorityRoot) {
  const db = new Database(path.join(authorityRoot, 'authority.db'), { readonly: true });
  try { return db.prepare('SELECT * FROM authority_head WHERE id=1').get() || null; }
  finally { db.close(); }
}

function sidecarPath(roots) {
  return path.join(roots.N, 'keeper-continuity', 'reservations.json');
}

function continuityEventsPath(roots) {
  return path.join(roots.N, 'keeper-continuity', 'events.json');
}

function intentPath(journalRoot, transactionId) {
  return path.join(journalRoot, 'intents', `${transactionId}.json`);
}

function lockDir(roots) {
  return path.join(roots.N, 'keeper-continuity', 'events.json.mutation-lock');
}

function publisherLockPath(journalRoot) {
  return path.join(journalRoot, '.publisher.lock');
}

/** Writes exact bytes to the SOURCE sidecar as an independent private file (no native witness). */
function writeSourceSidecarBytes(roots, bytes) {
  const target = sidecarPath(roots);
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  fs.writeFileSync(target, bytes, { mode: 0o600 });
  fs.chmodSync(target, 0o600);
}

/**
 * Replaces a SOURCE file with an identical-byte clone via atomic rename from a new
 * 0600 file created OUTSIDE the protected allocation directory.
 */
function cloneFileViaAtomicRename(target, bytes, scratchRoot) {
  const staging = path.join(scratchRoot, `.classifier-clone-${crypto.randomBytes(6).toString('hex')}`);
  fs.writeFileSync(staging, bytes, { mode: 0o600 });
  fs.chmodSync(staging, 0o600);
  fs.renameSync(staging, target);
}

/** Rewrites a prepared intent body preserving private 0600 permissions. */
function rewriteIntentBody(filePath, mutate) {
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const next = mutate({ ...parsed });
  fs.writeFileSync(filePath, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(filePath, 0o600);
  return next;
}

/** Removes a single field from a SOURCE lock owner JSON preserving private permissions. */
function removeLockOwnerField(ownerPath, field) {
  const parsed = JSON.parse(fs.readFileSync(ownerPath, 'utf8'));
  delete parsed[field];
  fs.writeFileSync(ownerPath, JSON.stringify(parsed), { mode: 0o600 });
  fs.chmodSync(ownerPath, 0o600);
  return parsed;
}

function inventoryDirectory(dir) {
  if (!dir || !fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).sort().map(name => {
    const full = path.join(dir, name);
    const st = fs.lstatSync(full, { bigint: true });
    return { name, kind: st.isDirectory() ? 'dir' : 'file', ino: String(st.ino),
      size: st.isFile() ? String(st.size) : null, sha256: st.isFile() ? sha256Hex(fs.readFileSync(full)) : null };
  });
}

/**
 * Canonical read-only fingerprint of protected metadata, current HEAD, source bytes,
 * allocation inventory and lock/claim residue. Used to assert a refusal leaves all
 * protected state byte-for-byte unchanged.
 */
function captureClassifierSnapshot({ authorityRoot, roots, journalRoot }) {
  return {
    meta: captureAuthorityMetaSnapshot(authorityRoot),
    head: readHeadRow(authorityRoot),
    events: fs.existsSync(continuityEventsPath(roots)) ? sha256Hex(fs.readFileSync(continuityEventsPath(roots))) : null,
    sidecar: fs.existsSync(sidecarPath(roots)) ? sha256Hex(fs.readFileSync(sidecarPath(roots))) : null,
    allocations: inventoryDirectory(path.join(authorityRoot, 'allocations')),
    intents: inventoryDirectory(path.join(journalRoot, 'intents')),
    lockDir: inventoryDirectory(lockDir(roots)),
    journalLocks: inventoryDirectory(journalRoot).filter(entry => entry.name.startsWith('.')),
    sourceFiles: captureFilesystemSnapshot({ roots, journalRoot })
  };
}

module.exports = {
  makeSafeScratchDir,
  isPidAlive,
  runChildProcessCrash,
  readMetaJson,
  sidecarPath,
  intentPath,
  lockDir,
  publisherLockPath,
  writeSourceSidecarBytes,
  cloneFileViaAtomicRename,
  rewriteIntentBody,
  removeLockOwnerField,
  captureClassifierSnapshot,
  PENDING,
  TICKET,
  COMPLETIONS,
  CURRENT
};
