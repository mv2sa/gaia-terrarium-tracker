'use strict';

// BW-C20 auth-outbox admission canary fixture (TEST-ONLY).
//
// A thin, read-only composition over the parent-owned invariants fixture. It drives the
// REAL P1 native demotion / C1 settle in a child, snapshots the read-only semantic
// residue, and performs the caller's private-temp auth/source topology mutations used by
// the admission canaries. It never edits auth production, witnesses, fences or authority
// JSON, and it never writes protected authority meta.

const fs = require('fs');
const path = require('path');
const {
  fileIdentity,
  readAuthorityMetaAllowlist,
  runWorkerPhase,
  snapshotSemanticResidue
} = require('./bw-auth-outbox-invariants-fixture');

const AUTH_FENCE_KEY = 'auth-ownership-fence-v1';
const AUTH_TOPOLOGY_META_KEYS = Object.freeze([
  'auth-ownership-fence-v1',
  'auth-current-allocation-v1',
  'auth-outbox-pending-v1',
  'auth-outbox-ticket-v1',
  'auth-outbox-completions-v1'
]);

function baseConfig(root) {
  return {
    authOutbox: true,
    authorityRoot: path.join(root, 'authority'),
    dbDir: path.join(root, 'db'),
    filesRoot: path.join(root, 'files'),
    stagingRoot: path.join(root, 'staging'),
    authDir: path.join(root, 'private-auth'),
    terrariumId: 'forest-1'
  };
}

function authFilePath(config) {
  return path.join(config.authDir, 'local-auth.json');
}

function residueOf(config) {
  return snapshotSemanticResidue({
    authDir: config.authDir,
    filesRoot: config.filesRoot,
    authorityRoot: config.authorityRoot
  });
}

// Runs the real P1 native demotion (seeded owners, disjoint private auth, C1 settle) in a
// child and returns the config enriched with the trusted pin and the C1 head SHA.
function settleP1(root) {
  const config = baseConfig(root);
  const p1 = runWorkerPhase(root, 'p1', config);
  return {
    config,
    p1,
    crashConfig: { ...config, trustedPin: p1.trustedPin, c1HeadSha256: p1.c1HeadSha256 }
  };
}

// Read-only private protected auth meta (fence, current allocation witness, outbox custody).
function readAuthTopologyMeta(authorityRoot) {
  return readAuthorityMetaAllowlist(authorityRoot, AUTH_TOPOLOGY_META_KEYS);
}

function readAuthFence(authorityRoot) {
  return readAuthTopologyMeta(authorityRoot)[AUTH_FENCE_KEY];
}

function authSourceIdentity(config) {
  return fileIdentity(authFilePath(config));
}

// Atomically replaces the native auth source with a byte-identical new-inode clone. The
// original retained allocation witness keeps pointing at the stale inode.
function cloneAuthSourceByteIdentical(config) {
  const file = authFilePath(config);
  const inoBefore = String(fs.lstatSync(file, { bigint: true }).ino);
  const bytes = fs.readFileSync(file);
  const clone = `${file}.clone-${process.pid}-${Date.now()}`;
  fs.writeFileSync(clone, bytes, { mode: 0o600 });
  fs.renameSync(clone, file);
  const inoAfter = String(fs.lstatSync(file, { bigint: true }).ino);
  return { inoBefore, inoAfter, byteIdentical: Buffer.compare(bytes, fs.readFileSync(file)) === 0 };
}

// Replaces the canonical private-auth directory (fresh directory inode) with a copy of the
// same local-auth.json bytes. The original directory is retained aside, private only.
function replaceAuthDirectory(config) {
  const original = `${config.authDir}.original-${process.pid}-${Date.now()}`;
  fs.renameSync(config.authDir, original);
  fs.mkdirSync(config.authDir, { recursive: true, mode: 0o700 });
  fs.copyFileSync(path.join(original, 'local-auth.json'), authFilePath(config));
  fs.chmodSync(authFilePath(config), 0o600);
  return { original, authSource: authSourceIdentity(config) };
}

// Appends a forged, valid-shaped foreign 6-field continuity event to the native auth
// outbox IN PLACE (same inode). Only the source JSON is touched; no protected meta.
function appendForgedOutboxEvent(config, event) {
  const file = authFilePath(config);
  const inoBefore = String(fs.lstatSync(file, { bigint: true }).ino);
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  state.continuityOutbox = [...(state.continuityOutbox || []), event];
  fs.writeFileSync(file, JSON.stringify(state, null, 2), { mode: 0o600 });
  const inoAfter = String(fs.lstatSync(file, { bigint: true }).ino);
  return { inoBefore, inoAfter, identity: fileIdentity(file) };
}

module.exports = {
  appendForgedOutboxEvent,
  authFilePath,
  authSourceIdentity,
  cloneAuthSourceByteIdentical,
  readAuthFence,
  readAuthTopologyMeta,
  replaceAuthDirectory,
  residueOf,
  settleP1
};
