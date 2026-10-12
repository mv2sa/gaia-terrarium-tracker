'use strict';

const fs = require('fs');
const path = require('path');
const { canonicalJson } = require('./db-projection');
const { sha256Hex } = require('./pilot-component-cut');
const { pinnedBytes } = require('./pilot-recovery-source');
const { privateDirectory, assertStrictAncestors } = require('./pilot-file-security');
const { fsyncDirectory } = require('../../../lib/atomic-write');
const { parseStrict } = require('./core-artifacts');
const CAPTURES = new WeakSet();
const AUTH_SOURCE_FORMAT = 'bw-c20-auth-source-binding-v1';

function failure(message) {
  throw Object.assign(new Error(message), { code: 'REFUSED_AUTH_SOURCE_ALLOCATION' });
}
function captureAuthSourceBinding({ authDir, authFilePath, authVersion }) {
  const dir = path.resolve(authDir), file = path.resolve(authFilePath || path.join(dir, 'local-auth.json'));
  if (path.dirname(file) !== dir) failure('Auth file must be a direct private directory child');
  privateDirectory(dir); assertStrictAncestors(file);
  if (fs.readdirSync(dir).some(entry => entry !== 'local-auth.json')) failure('Initial auth capture must exclude activation and recovery artifacts');
  const stat = fs.lstatSync(dir, { bigint: true }), original = pinnedBytes(file, 1);
  const state = parseStrict(original.bytes);
  require('../../../lib/owner-authority-schema').validateState(state);
  if (state.authorityRevision !== authVersion || state.operations.length || state.continuityOutbox.length || state.auditOutbox.length) failure('Auth enrollment requires settled generated initial state');
  const binding = Object.freeze({ format: AUTH_SOURCE_FORMAT, authDir: dir, authFilePath: file,
    dirDev: String(stat.dev), dirIno: String(stat.ino), fileDev: original.dev, fileIno: original.ino,
    fileSha256: original.sha256, fileSize: original.size, authVersion, writeVersion: '0' });
  CAPTURES.add(binding);
  return binding;
}
function validateAuthSourceBinding(binding, { authDir = binding?.authDir, authFilePath = binding?.authFilePath, requireInitialBytes = false } = {}) {
  if (!binding || binding.format !== AUTH_SOURCE_FORMAT || !binding.initialAllocation) failure('Signed auth source inventory is missing');
  const dir = path.resolve(authDir), file = path.resolve(authFilePath);
  if (dir !== binding.authDir || file !== binding.authFilePath) failure('Auth path differs from signed binding');
  privateDirectory(dir); assertStrictAncestors(file);
  const stat = fs.lstatSync(dir, { bigint: true });
  if (String(stat.dev) !== binding.dirDev || String(stat.ino) !== binding.dirIno) failure('Auth directory differs from signed allocation');
  for (const entry of fs.readdirSync(dir)) {
    if (!['local-auth.json', 'auth'].includes(entry)) failure('Unclassified private auth entry is not admitted');
  }
  const auxiliary = path.join(dir, 'auth');
  if (fs.existsSync(auxiliary)) {
    privateDirectory(auxiliary);
    if (fs.readdirSync(auxiliary).some(entry => entry !== 'recovery-audit.log')) failure('Credential activation, recovery marker or audit lock is outside this auth envelope');
  }
  const retained = pinnedBytes(binding.initialAllocation.linkPath, requireInitialBytes ? 2 : null);
  if (retained.dev !== binding.fileDev || retained.ino !== binding.fileIno || retained.sha256 !== binding.fileSha256) failure('Retained initial auth allocation changed');
  if (requireInitialBytes) verifyAuthAllocationWitness(binding.initialAllocation, file);
  return true;
}
function retainAuthAllocation(authorityRoot, target, version, expectedBytes) {
  const actual = pinnedBytes(target, 1);
  if (!actual.bytes.equals(expectedBytes)) failure('Auth native allocation differs from planned bytes');
  const directory = path.join(authorityRoot, 'allocations'); privateDirectory(directory);
  const linkPath = path.join(directory, `auth-${version}-${actual.dev}-${actual.ino}.allocation`);
  fs.linkSync(target, linkPath); fsyncDirectory(fs, directory);
  const witness = { targetPath: target, linkPath, dev: actual.dev, ino: actual.ino, sha256: actual.sha256,
    size: actual.size, version: String(version) };
  verifyAuthAllocationWitness(witness, target);
  return witness;
}
function verifyAuthAllocationWitness(witness, file) {
  if (!witness || witness.targetPath !== path.resolve(file)) failure('Auth witness binding is missing or foreign');
  let current, retained;
  try { current = pinnedBytes(file, 2); retained = pinnedBytes(witness.linkPath, 2); }
  catch (_) { failure('Auth original allocation is missing, replaced or unsafe'); }
  if (current.dev !== witness.dev || current.ino !== witness.ino || current.sha256 !== witness.sha256 ||
      current.size !== witness.size || retained.dev !== current.dev || retained.ino !== current.ino ||
      !retained.bytes.equals(current.bytes)) failure('Auth original allocation or bytes changed');
  return current;
}
function applyAuthSourceBinding(payload, capture, inst) {
  if (!CAPTURES.has(capture)) failure('Genuine auth initial capture is required');
  privateDirectory(capture.authDir);
  const directory = fs.lstatSync(capture.authDir, { bigint: true });
  if (String(directory.dev) !== capture.dirDev || String(directory.ino) !== capture.dirIno) failure('Auth initial directory changed');
  const current = pinnedBytes(capture.authFilePath, 1);
  if (current.dev !== capture.fileDev || current.ino !== capture.fileIno || current.sha256 !== capture.fileSha256) failure('Auth initial capture changed');
  const initialAllocation = retainAuthAllocation(inst.authorityRoot, capture.authFilePath, '0', current.bytes);
  payload.authSource = { ...capture, initialAllocation };
  payload.authSourceDigest = sha256Hex(canonicalJson(payload.authSource));
  inst.db.prepare('INSERT INTO authority_meta(key,value) VALUES(?,?)').run('auth-current-allocation-v1', canonicalJson({
    witness: initialAllocation, writeVersion: '0', authRevision: capture.authVersion }));
  inst.db.prepare('INSERT INTO authority_meta(key,value) VALUES(?,?)').run('auth-outbox-completions-v1', '[]');
  inst.db.prepare('INSERT INTO authority_meta(key,value) VALUES(?,?)').run('auth-audit-current-v1', 'null');
}

module.exports = { AUTH_SOURCE_FORMAT, captureAuthSourceBinding, validateAuthSourceBinding,
  retainAuthAllocation, verifyAuthAllocationWitness, applyAuthSourceBinding };
