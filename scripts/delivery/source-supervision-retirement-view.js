'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { trustedDirectory, readPrivateRegularFile } = require('./admin-store-private');
const { NATIVE_LIMIT } = require('./source-capacity-policy');

const LIVE = 'delivery-supervision-v1';
const ARCHIVE = 'delivery-supervision-retired-v1';
const ID = /^[a-f0-9]{32}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const JSON_LIMIT = 131072;
const fail = () => { throw new Error('Source supervision retirement evidence unavailable.'); };
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function exactKeys(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).sort().join(',') === keys;
}

function readNames(directory, limit) {
  const reader = fs.opendirSync(directory);
  try {
    const names = [];
    for (let entry; (entry = reader.readSync());) {
      if (names.length >= limit) fail();
      names.push(entry.name);
    }
    return names.sort();
  } finally { reader.closeSync(); }
}

function readNativeRequestIds(root) {
  const names = readNames(root, NATIVE_LIMIT);
  if (names.some(name => !ID.test(name))) fail();
  return names;
}

function directoryIdentity(directory, inodes, privateMode = true) {
  const stat = trustedDirectory(directory, { privateMode, inodeMap: inodes });
  if (stat.uid !== process.getuid() || !Number.isSafeInteger(stat.dev) || !Number.isSafeInteger(stat.ino)) fail();
  return { device: stat.dev, inode: stat.ino };
}

function isDirectoryIdentity(value) {
  return exactKeys(value, 'device,inode') && Number.isSafeInteger(value.device) && value.device >= 0 &&
    Number.isSafeInteger(value.inode) && value.inode > 0;
}

function memberState(directory, sequence, inodes) {
  if (!Number.isSafeInteger(sequence) || sequence < 1 || sequence > 128) fail();
  const identity = directoryIdentity(directory, inodes);
  const expected = ['registry.json', 'head.json', ...Array.from({ length: sequence }, (_, n) => `${n + 1}.json`)].sort();
  if (!equal(readNames(directory, expected.length), expected)) fail();
  const files = expected.map(name => {
    const { bytes, stat } = readPrivateRegularFile(path.join(directory, name), { maxBytes: JSON_LIMIT, inodeMap: inodes });
    if (stat.dev !== identity.device || !Number.isSafeInteger(stat.ino)) fail();
    return { name, inode: stat.ino, bytes: bytes.length, sha256: hash(bytes) };
  });
  if (!equal(readNames(directory, expected.length), expected)) fail();
  directoryIdentity(directory, inodes);
  return { identity, files };
}

function readCanonical(directory, name, inodes) {
  const record = readPrivateRegularFile(path.join(directory, name), { maxBytes: JSON_LIMIT, inodeMap: inodes });
  const value = JSON.parse(record.text);
  if (record.text !== JSON.stringify(value)) fail();
  return { value, digest: hash(record.bytes) };
}

function absent(file) {
  try { fs.lstatSync(file); return false; }
  catch (error) { if (error.code !== 'ENOENT') throw error; return true; }
}

function validateIntent(intent, scope, archiveIdentity) {
  if (!exactKeys(intent, 'archive,entries,scope,snapshot,version') || intent.version !== 1 ||
    !equal(intent.scope, scope) || !equal(intent.archive, archiveIdentity) || !DIGEST.test(intent.snapshot) ||
    !Array.isArray(intent.entries) || intent.entries.length !== 2) fail();
  const ids = intent.entries.map(entry => {
    if (!exactKeys(entry, 'evidenceDigest,filesDigest,identity,requestId,sequence') || !ID.test(entry.requestId) ||
      !DIGEST.test(entry.evidenceDigest) || !DIGEST.test(entry.filesDigest) || !isDirectoryIdentity(entry.identity) ||
      entry.identity.device !== scope.live.device) fail();
    return entry.requestId;
  });
  if (ids[0] >= ids[1]) fail();
  return ids;
}

function readSourceSupervisionRetirementView(common) {
  if (path.resolve(common) !== common) fail();
  const inodes = new Map(), commonIdentity = directoryIdentity(common, inodes, false);
  const archive = path.join(common, ARCHIVE), live = path.join(common, LIVE);
  if (absent(archive)) return Object.freeze({ token: null, retiredIds: Object.freeze([]) });
  const archiveIdentity = directoryIdentity(archive, inodes);
  const scope = { common: commonIdentity, live: directoryIdentity(live, inodes) };
  if (archiveIdentity.device !== scope.live.device) fail();
  const { value: intent, digest: intentDigest } = readCanonical(archive, 'intent.json', inodes);
  const retiredIds = validateIntent(intent, scope, archiveIdentity);
  const names = ['intent.json', 'complete.json', ...retiredIds.flatMap(id => [id, `${id}.moved.json`])].sort();
  if (!equal(readNames(archive, names.length), names)) fail();
  const moves = intent.entries.map(entry => {
    if (!absent(path.join(live, entry.requestId))) fail();
    const state = memberState(path.join(archive, entry.requestId), entry.sequence, inodes);
    if (!equal(state.identity, entry.identity) || hash(JSON.stringify(state.files)) !== entry.filesDigest) fail();
    const { value, digest } = readCanonical(archive, `${entry.requestId}.moved.json`, inodes);
    if (!equal(value, { version: 1, intentDigest, entry })) fail();
    return digest;
  });
  const completion = readCanonical(archive, 'complete.json', inodes);
  if (!equal(completion.value, { version: 1, intentDigest, moves }) ||
    !equal(readNames(archive, names.length), names) || retiredIds.some(id => !absent(path.join(live, id)))) fail();
  return Object.freeze({ token: completion.digest, retiredIds: Object.freeze(retiredIds) });
}

module.exports = { LIVE, ARCHIVE, CAPACITY: NATIVE_LIMIT, ID, JSON_LIMIT, absent, directoryIdentity, hash, memberState,
  readCanonical, readNames, readNativeRequestIds, readSourceSupervisionRetirementView };
