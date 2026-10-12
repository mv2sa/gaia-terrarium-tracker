'use strict';

// Immutable raw care history. The enrolled native care ledger is a mutable,
// append-only source; a hardlink pins its inode but can never freeze the bytes a
// later append adds. This store retains the exact enrolled initial bytes and each
// native append suffix as separate, exclusively-created objects plus a protected
// manifest, OUTSIDE the mutable cohort/source/cache roots.
//
// Chain model: every object manifest carries `chainHash`, the SHA-256 of the full
// byte prefix through that object (initial.chainHash = sha256(initialBytes);
// suffix[i].chainHash = sha256(initialBytes || s0 || ... || si)) and
// `predecessorHash`, the chainHash of the object before it. verifyChain reads every
// object contiguously and rejects gaps, orphans, tampering, a broken predecessor
// link or a broken cumulative hash. The source descriptor is then tied to the
// chain: its size must equal the chain total and its full hash must equal the
// chain tip. Objects are written with O_CREAT|O_EXCL, fully written, fsync'd, read
// back and hashed, and the containing directory is fsync'd, so a missing object can
// never be silently reseeded or rebuilt from the current source.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

function sha256Hex(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function refusal(reason, detail) {
  const suffix = detail === undefined ? '' : ` (${detail})`;
  const err = new Error(`CARE_HISTORY: ${reason}${suffix}`);
  err.code = 'CARE_HISTORY_REFUSED';
  err.reason = reason;
  return err;
}

function assertScopeKey(scopeKey) {
  if (typeof scopeKey !== 'string' || !/^[a-zA-Z0-9_-]+__[a-f0-9]{64}$/.test(scopeKey)) {
    throw refusal('SCOPE_KEY_INVALID', String(scopeKey));
  }
}

function privateDir(directory, create) {
  let stat;
  try {
    stat = fs.lstatSync(directory, { bigint: true });
  } catch (err) {
    if (err.code !== 'ENOENT' || !create) throw refusal('HISTORY_DIR_MISSING', directory);
    fs.mkdirSync(directory, { recursive: true, mode: DIR_MODE });
    stat = fs.lstatSync(directory, { bigint: true });
  }
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o777n) !== BigInt(DIR_MODE) ||
      (typeof process.getuid === 'function' && stat.uid !== BigInt(process.getuid()))) {
    throw refusal('HISTORY_DIR_UNSAFE', directory);
  }
  return stat;
}

function fsyncDir(directory) {
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

// Exclusively create one immutable object. Returns a descriptor pinning the real
// dev/ino/size/sha256 read back from the written descriptor.
function writeImmutableObject(filePath, bytes) {
  if (!Buffer.isBuffer(bytes)) throw refusal('OBJECT_NOT_BYTES', filePath);
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, FILE_MODE);
  } catch (err) {
    if (err && err.code === 'EEXIST') throw refusal('OBJECT_ALREADY_EXISTS', filePath);
    throw err;
  }
  let opError = null;
  try {
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.writeSync(fd, bytes, offset, bytes.length - offset);
      if (!Number.isSafeInteger(count) || count <= 0 || count > bytes.length - offset) {
        throw refusal('OBJECT_WRITE_NO_PROGRESS', filePath);
      }
      offset += count;
    }
    fs.fsyncSync(fd);
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.size !== BigInt(bytes.length)) throw refusal('OBJECT_SIZE_MISMATCH', filePath);
    const readback = Buffer.alloc(bytes.length);
    let read = 0;
    while (read < readback.length) {
      const count = fs.readSync(fd, readback, read, readback.length - read, read);
      if (!count) throw refusal('OBJECT_READBACK_SHORT', filePath);
      read += count;
    }
    if (!readback.equals(bytes)) throw refusal('OBJECT_READBACK_MISMATCH', filePath);
    return { dev: String(stat.dev), ino: String(stat.ino), size: bytes.length, sha256: sha256Hex(bytes) };
  } catch (err) {
    opError = err;
    throw err;
  } finally {
    try { fs.closeSync(fd); } catch (closeErr) { if (!opError) throw closeErr; }
    if (!opError) fsyncDir(path.dirname(filePath));
  }
}

function readManifest(filePath, onRead = null) {
  let stat;
  try {
    stat = fs.lstatSync(filePath, { bigint: true });
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o777n) !== BigInt(FILE_MODE)) {
    throw refusal('MANIFEST_UNSAFE', filePath);
  }
  const bytes = fs.readFileSync(filePath);
  if (onRead) onRead(bytes.length);
  let value;
  try { value = JSON.parse(bytes.toString('utf8')); } catch (_) { throw refusal('MANIFEST_CORRUPT', filePath); }
  return value;
}

function createCareHistoryStore({ root, careCosts = null } = {}) {
  if (typeof root !== 'string' || !path.isAbsolute(root)) {
    throw new TypeError('createCareHistoryStore requires an absolute root directory');
  }
  privateDir(root, true);
  let attachedCosts = careCosts;

  function count(metric, amount = 0) {
    if (!attachedCosts || !attachedCosts[metric]) return;
    attachedCosts[metric].count += 1;
    if (amount) attachedCosts[metric].bytes += amount;
  }

  function hash(bytes) {
    count('hashes', bytes.length);
    return sha256Hex(bytes);
  }

  function readManifestCosted(filePath) {
    return readManifest(filePath, bytes => count('historyManifestReads', bytes));
  }

  function scopeDir(scopeKey) {
    assertScopeKey(scopeKey);
    return path.join(root, scopeKey);
  }

  function initialPaths(scopeKey) {
    const dir = scopeDir(scopeKey);
    return { dir, object: path.join(dir, 'initial.bin'), manifest: path.join(dir, 'initial.manifest.json') };
  }

  function suffixPaths(scopeKey, index) {
    const dir = scopeDir(scopeKey);
    const base = `suffix-${String(index).padStart(6, '0')}`;
    return { dir, object: path.join(dir, `${base}.bin`), manifest: path.join(dir, `${base}.manifest.json`) };
  }

  // Capture the enrolled initial bytes exactly once. A repeated identical capture
  // returns the retained descriptor; different bytes for the same scope refuse.
  function ensureInitial({ scopeKey, bytes, context }) {
    const { dir, object, manifest } = initialPaths(scopeKey);
    privateDir(dir, true);
    const existingManifest = readManifestCosted(manifest);
    if (existingManifest) {
      let objectBytes;
      try { objectBytes = fs.readFileSync(object); } catch (_) { throw refusal('INITIAL_OBJECT_MISSING', scopeKey); }
      count('historyObjectReads', objectBytes.length);
      if (hash(objectBytes) !== existingManifest.bytesHash) throw refusal('INITIAL_OBJECT_TAMPERED', scopeKey);
      if (existingManifest.bytesHash !== hash(bytes) || existingManifest.size !== bytes.length) {
        throw refusal('INITIAL_BYTES_CHANGED', scopeKey);
      }
      return Object.freeze({ ...existingManifest.object, scopeKey, index: 'initial', chainHash: existingManifest.chainHash });
    }
    const descriptor = writeImmutableObject(object, bytes);
    const chainHash = hash(bytes);
    const record = {
      format: 'bw-c20-care-history-initial', version: 1, scopeKey, context: context || null,
      object: descriptor, size: bytes.length, bytesHash: descriptor.sha256, chainHash
    };
    writeImmutableObject(manifest, Buffer.from(JSON.stringify(record) + '\n', 'utf8'));
    return Object.freeze({ ...descriptor, scopeKey, index: 'initial', chainHash });
  }

  function listSuffixBins(scopeKey) {
    const dir = scopeDir(scopeKey);
    let entries;
    try { entries = fs.readdirSync(dir); } catch (err) { if (err.code === 'ENOENT') return []; throw err; }
    return entries.filter(name => /^suffix-\d{6}\.bin$/.test(name)).sort();
  }

  function countSuffixes(scopeKey) {
    return listSuffixBins(scopeKey).length;
  }

  // Append one immutable suffix object, chaining the cumulative hash. The prior
  // full bytes are required so the manifest binds the exact cumulative hash of the
  // whole prefix; a caller cannot append without proving the current chain.
  function appendSuffix({ scopeKey, predecessorHash, priorBytes, suffixBytes, manifest: extraManifest }) {
    if (!Buffer.isBuffer(priorBytes) || !Buffer.isBuffer(suffixBytes) || !suffixBytes.length) {
      throw refusal('SUFFIX_BYTES_REQUIRED', scopeKey);
    }
    const index = countSuffixes(scopeKey);
    const { object, manifest } = suffixPaths(scopeKey, index);
    const descriptor = writeImmutableObject(object, suffixBytes);
    const chainBytes = Buffer.concat([priorBytes, suffixBytes]);
    const chainHash = hash(chainBytes);
    const record = {
      format: 'bw-c20-care-history-suffix', version: 1, scopeKey, index,
      predecessorHash: predecessorHash || null, chainHash,
      object: descriptor, size: suffixBytes.length, bytesHash: descriptor.sha256,
      ...(extraManifest && typeof extraManifest === 'object' ? { binding: extraManifest } : {})
    };
    writeImmutableObject(manifest, Buffer.from(JSON.stringify(record) + '\n', 'utf8'));
    return Object.freeze({ ...descriptor, bytesHash: descriptor.sha256, chainHash, scopeKey, index, predecessorHash: predecessorHash || null });
  }

  function readObject(objectPath, expected, label) {
    const bytes = fs.readFileSync(objectPath);
    count('historyObjectReads', bytes.length);
    if (hash(bytes) !== expected.bytesHash || bytes.length !== expected.size) {
      throw refusal(`${label}_TAMPERED`, objectPath);
    }
    return bytes;
  }

  // Read the whole chain contiguously and verify every link. Returns null when no
  // initial object exists. Refuses gaps, orphan objects, tampering, a broken
  // predecessor link or a broken cumulative hash.
  function verifyChain({ scopeKey }) {
    count('chainVerifications');
    const initialManifest = readManifestCosted(initialPaths(scopeKey).manifest);
    if (!initialManifest) return null;
    const initialBytes = readObject(initialPaths(scopeKey).object, initialManifest, 'INITIAL');
    if (initialManifest.chainHash !== hash(initialBytes)) throw refusal('INITIAL_CHAIN_MISMATCH', scopeKey);
    const bins = listSuffixBins(scopeKey);
    const manifests = fs.readdirSync(scopeDir(scopeKey)).filter(name => /^suffix-\d{6}\.manifest\.json$/.test(name));
    if (bins.length !== manifests.length) throw refusal('SUFFIX_SET_MISMATCH', `${bins.length}/${manifests.length}`);
    let running = Buffer.from(initialBytes);
    let tipChainHash = initialManifest.chainHash;
    for (let index = 0; index < bins.length; index += 1) {
      const expectedName = `suffix-${String(index).padStart(6, '0')}.bin`;
      if (bins[index] !== expectedName) throw refusal('SUFFIX_GAP', `${bins[index]}/${expectedName}`);
      const record = readManifestCosted(suffixPaths(scopeKey, index).manifest);
      if (!record) throw refusal('SUFFIX_MANIFEST_MISSING', `${scopeKey}:${index}`);
      if (record.index !== index) throw refusal('SUFFIX_INDEX_MISMATCH', `${scopeKey}:${index}`);
      if (record.predecessorHash !== tipChainHash) throw refusal('SUFFIX_PREDECESSOR_MISMATCH', `${scopeKey}:${index}`);
      const bytes = readObject(suffixPaths(scopeKey, index).object, record, 'SUFFIX');
      running = Buffer.concat([running, bytes]);
      const chainHash = hash(running);
      if (record.chainHash !== chainHash) throw refusal('SUFFIX_CHAIN_MISMATCH', `${scopeKey}:${index}`);
      tipChainHash = chainHash;
    }
    return Object.freeze({
      suffixCount: bins.length, totalSize: running.length, fullHash: tipChainHash,
      tipChainHash, bytes: running
    });
  }

  function readAll({ scopeKey }) {
    const initialManifest = readManifestCosted(initialPaths(scopeKey).manifest);
    if (!initialManifest) return null;
    const initial = readObject(initialPaths(scopeKey).object, initialManifest, 'INITIAL');
    const suffixes = [];
    for (let index = 0; index < countSuffixes(scopeKey); index += 1) {
      const record = readManifestCosted(suffixPaths(scopeKey, index).manifest);
      if (!record) throw refusal('SUFFIX_MANIFEST_MISSING', `${scopeKey}:${index}`);
      suffixes.push({ index, manifest: record, bytes: readObject(suffixPaths(scopeKey, index).object, record, 'SUFFIX') });
    }
    return { initial: { manifest: initialManifest, bytes: initial }, suffixes };
  }

  function hasHistory({ scopeKey }) {
    return readManifestCosted(initialPaths(scopeKey).manifest) !== null;
  }

  function tip({ scopeKey }) {
    const chain = verifyChain({ scopeKey });
    return chain ? Object.freeze({ suffixCount: chain.suffixCount, tipChainHash: chain.tipChainHash, totalSize: chain.totalSize, fullHash: chain.fullHash }) : null;
  }

  return Object.freeze({
    root, ensureInitial, appendSuffix, verifyChain, readAll, hasHistory, tip, countSuffixes,
    attachCareCosts: next => {
      if (!next || typeof next !== 'object') throw new TypeError('Care custody cost record is required');
      if (attachedCosts && attachedCosts !== next) throw refusal('COST_RECORD_REBOUND');
      attachedCosts = next;
    }
  });
}

module.exports = { createCareHistoryStore, sha256Hex, refusal };
