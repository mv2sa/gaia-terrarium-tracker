'use strict';

// Private immutable full-version bytes for the length-preference lane. These
// records are unsigned storage facts, not source authority, a catalogue, CURRENT
// state, or evidence that a live source matches any retained object.

const nodeFs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { types } = require('util');
const { canonicalJson } = require('./db-projection');

const FORMAT = 'bw-c20-length-preference-history';
const FORMAT_VERSION = 1;
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const MAX_BYTES = 1024 * 1024;
const MAX_MANIFEST_BYTES = 64 * 1024;
const SCOPE_KEY = /^[a-zA-Z0-9_-]+__[a-f0-9]{64}$/;
const ORDINAL = /^[1-9][0-9]*$/;
const SHA256 = /^[0-9a-f]{64}$/;
const MANIFEST_FIELDS = Object.freeze([
  'format', 'version', 'scopeKey', 'ordinal', 'predecessorDigest', 'byteLength', 'objectHash', 'objectAllocation'
]);
const ALLOCATION_FIELDS = Object.freeze(['dev', 'ino', 'ctimeNs']);

function sha256Hex(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function refusal(reason, detail) {
  const suffix = detail === undefined ? '' : ` (${detail})`;
  const error = new Error(`CARE_PREFERENCE_HISTORY: ${reason}${suffix}`);
  error.code = 'CARE_PREFERENCE_HISTORY_REFUSED';
  error.reason = reason;
  return error;
}

function fail(reason, detail) {
  throw refusal(reason, detail);
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && !types.isProxy(value);
}

function exactKeys(value, fields) {
  if (!isRecord(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  const keys = Reflect.ownKeys(value);
  return keys.length === fields.length && keys.every(key => typeof key === 'string' && fields.includes(key) &&
    Object.getOwnPropertyDescriptor(value, key)?.enumerable === true &&
    Object.prototype.hasOwnProperty.call(Object.getOwnPropertyDescriptor(value, key), 'value'));
}

function assertScopeKey(scopeKey) {
  if (typeof scopeKey !== 'string' || !SCOPE_KEY.test(scopeKey)) fail('SCOPE_KEY_INVALID');
}

function copyBytes(value, field = 'bytes') {
  if (!Buffer.isBuffer(value) || !Number.isSafeInteger(value.length)) fail('BYTES_REQUIRED', field);
  if (value.length < 1 || value.length > MAX_BYTES) fail('BYTES_SIZE_INVALID', field);
  const bytes = Buffer.from(value);
  if (bytes.length !== value.length) fail('BYTES_CHANGED_DURING_COPY', field);
  return bytes;
}

function validOrdinal(value) {
  return typeof value === 'string' && ORDINAL.test(value);
}

function validDigest(value) {
  return value === null || (typeof value === 'string' && SHA256.test(value));
}

function safeFsError(error, reason, detail) {
  if (error && error.code === 'CARE_PREFERENCE_HISTORY_REFUSED') return error;
  const info = error && (error.code || error.message);
  const suffix = info ? `${detail || ''}:${info}` : detail;
  return refusal(reason, suffix);
}

function makeStore({ root, preferenceCosts = null, fsImpl = nodeFs, manifestFormat = FORMAT } = {}) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || path.resolve(root) !== root || root === path.parse(root).root) {
    throw new TypeError('createCarePreferenceHistoryStore requires an absolute canonical non-root directory');
  }
  if (!fsImpl || !fsImpl.constants || typeof fsImpl.openSync !== 'function' ||
      typeof fsImpl.closeSync !== 'function' || typeof fsImpl.lstatSync !== 'function' ||
      typeof fsImpl.fstatSync !== 'function' || typeof fsImpl.mkdirSync !== 'function' ||
      typeof fsImpl.readdirSync !== 'function' || typeof fsImpl.readSync !== 'function' ||
      typeof fsImpl.writeSync !== 'function' || typeof fsImpl.fsyncSync !== 'function') {
    throw new TypeError('createCarePreferenceHistoryStore requires a synchronous filesystem interface');
  }
  const flags = fsImpl.constants;
  if (flags.O_NOFOLLOW === undefined || flags.O_DIRECTORY === undefined) {
    throw new TypeError('Care preference history requires O_NOFOLLOW and O_DIRECTORY support');
  }
  let attachedCosts = preferenceCosts;
  const rootParts = root.split(path.sep).filter(Boolean);

  function count(metric, amount = 0) {
    if (!attachedCosts || typeof attachedCosts !== 'object') return;
    const counter = attachedCosts[metric];
    if (!counter || typeof counter !== 'object') return;
    counter.count += 1;
    if (amount) counter.bytes += amount;
  }

  function hash(bytes) {
    count('hashes', bytes.length);
    return sha256Hex(bytes);
  }

  function procPath(fd, name = '') {
    return name ? `/proc/self/fd/${fd}/${name}` : `/proc/self/fd/${fd}`;
  }

  function currentUid() {
    if (typeof process.getuid !== 'function') fail('OWNER_UNAVAILABLE');
    return BigInt(process.getuid());
  }

  function sameIdentity(a, b) {
    return a.dev === b.dev && a.ino === b.ino;
  }

  function sameStableStat(a, b) {
    return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mode === b.mode &&
      a.uid === b.uid && a.nlink === b.nlink && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
  }

  function checkDirectoryStat(stat, privateDir, label) {
    if (!stat.isDirectory() || stat.isSymbolicLink()) fail('DIRECTORY_UNSAFE', label);
    if (privateDir && ((stat.mode & 0o7777n) !== BigInt(DIR_MODE) || stat.uid !== currentUid())) {
      fail('DIRECTORY_UNSAFE', label);
    }
  }

  function checkedLstat(filePath, label) {
    let stat;
    try { stat = fsImpl.lstatSync(filePath, { bigint: true }); }
    catch (error) { throw safeFsError(error, 'PATH_STAT_FAILED', label); }
    return stat;
  }

  function pinRoot(createRoot = false) {
    let fd;
    try { fd = fsImpl.openSync(path.sep, flags.O_RDONLY | flags.O_DIRECTORY | flags.O_NOFOLLOW); }
    catch (error) { throw safeFsError(error, 'ROOT_OPEN_FAILED', root); }
    try {
      for (let index = 0; index < rootParts.length; index += 1) {
        const name = rootParts[index];
        const candidate = procPath(fd, name);
        let before;
        try { before = fsImpl.lstatSync(candidate, { bigint: true }); }
        catch (error) {
          if (error.code !== 'ENOENT' || index !== rootParts.length - 1 || !createRoot) throw error;
          try {
            fsImpl.mkdirSync(candidate, { mode: DIR_MODE });
            fsImpl.fsyncSync(fd);
          } catch (createError) {
            throw safeFsError(createError, 'ROOT_CREATE_FAILED', root);
          }
          before = fsImpl.lstatSync(candidate, { bigint: true });
        }
        checkDirectoryStat(before, index === rootParts.length - 1, candidate);
        const next = fsImpl.openSync(candidate, flags.O_RDONLY | flags.O_DIRECTORY | flags.O_NOFOLLOW);
        let opened;
        try {
          opened = fsImpl.fstatSync(next, { bigint: true });
          const after = checkedLstat(candidate, candidate);
          checkDirectoryStat(opened, index === rootParts.length - 1, candidate);
          if (!sameIdentity(before, opened) || !sameIdentity(after, opened)) fail('DIRECTORY_NAME_CHANGED', candidate);
        } catch (error) {
          try { fsImpl.closeSync(next); } catch (_) { /* preserve pin failure */ }
          throw error;
        }
        try { fsImpl.closeSync(fd); }
        catch (error) {
          try { fsImpl.closeSync(next); } catch (_) { /* preserve first close error */ }
          throw safeFsError(error, 'DIRECTORY_CLOSE_FAILED', root);
        }
        fd = next;
      }
      return fd;
    } catch (error) {
      if (fd !== undefined) {
        try { fsImpl.closeSync(fd); } catch (_) { /* preserve first error */ }
      }
      throw safeFsError(error, 'ROOT_PIN_FAILED', root);
    }
  }

  function assertRootUnchanged(rootFd) {
    const probeFd = pinRoot();
    let first = null;
    try {
      const expected = fsImpl.fstatSync(rootFd, { bigint: true });
      const observed = fsImpl.fstatSync(probeFd, { bigint: true });
      if (!sameIdentity(expected, observed) || !sameStableStat(expected, observed)) fail('ROOT_CHANGED', root);
    } catch (error) { first = error; }
    try { fsImpl.closeSync(probeFd); } catch (error) { if (!first) first = safeFsError(error, 'DIRECTORY_CLOSE_FAILED', root); }
    if (first) throw first;
  }

  function pinChildDirectory(parentFd, name, create, privateDir, label) {
    const candidate = procPath(parentFd, name);
    let before;
    try { before = fsImpl.lstatSync(candidate, { bigint: true }); }
    catch (error) {
      if (error.code !== 'ENOENT' || !create) throw safeFsError(error, 'DIRECTORY_MISSING', label);
      try {
        fsImpl.mkdirSync(candidate, { mode: DIR_MODE });
        fsImpl.fsyncSync(parentFd);
      } catch (createError) { throw safeFsError(createError, 'DIRECTORY_CREATE_FAILED', label); }
      before = checkedLstat(candidate, label);
    }
    checkDirectoryStat(before, privateDir, label);
    let fd;
    try { fd = fsImpl.openSync(candidate, flags.O_RDONLY | flags.O_DIRECTORY | flags.O_NOFOLLOW); }
    catch (error) { throw safeFsError(error, 'DIRECTORY_OPEN_FAILED', label); }
    let opened;
    try { opened = fsImpl.fstatSync(fd, { bigint: true }); }
    catch (error) {
      try { fsImpl.closeSync(fd); } catch (_) { /* preserve fstat failure */ }
      throw safeFsError(error, 'DIRECTORY_STAT_FAILED', label);
    }
    try {
      const after = checkedLstat(candidate, label);
      checkDirectoryStat(opened, privateDir, label);
      if (!sameIdentity(before, opened) || !sameIdentity(after, opened)) fail('DIRECTORY_NAME_CHANGED', label);
    } catch (error) {
      try { fsImpl.closeSync(fd); } catch (_) { /* preserve validation failure */ }
      throw error;
    }
    return { fd, parentFd, name, privateDir, label };
  }

  function assertDirectoryPin(pin) {
    const actual = fsImpl.fstatSync(pin.fd, { bigint: true });
    const named = checkedLstat(procPath(pin.parentFd, pin.name), pin.label);
    checkDirectoryStat(actual, pin.privateDir, pin.label);
    checkDirectoryStat(named, pin.privateDir, pin.label);
    if (!sameIdentity(actual, named)) fail('DIRECTORY_NAME_CHANGED', pin.label);
  }

  function closePins(pins, first) {
    let error = first;
    for (let index = pins.length - 1; index >= 0; index -= 1) {
      try { fsImpl.closeSync(pins[index].fd); }
      catch (closeError) { if (!error) error = safeFsError(closeError, 'DIRECTORY_CLOSE_FAILED', pins[index].label); }
    }
    return error;
  }

  function withLayout(scopeKey, create, work) {
    assertScopeKey(scopeKey);
    const rootFd = pinRoot(create);
    const pins = [];
    let first = null;
    let result;
    try {
      const scope = pinChildDirectory(rootFd, scopeKey, create, true, scopeKey);
      pins.push(scope);
      const scopeEntries = fsImpl.readdirSync(procPath(scope.fd));
      if (scopeEntries.some(entry => entry !== 'versions')) fail('UNEXPECTED_SCOPE_OBJECT', scopeKey);
      const versions = pinChildDirectory(scope.fd, 'versions', create, true, `${scopeKey}/versions`);
      pins.push(versions);
      result = work({ rootFd, scopePin: scope, versionsPin: versions, versionsFd: versions.fd });
    } catch (error) { first = error; }
    for (const pin of [...pins].reverse()) {
      try { assertDirectoryPin(pin); } catch (error) { if (!first) first = error; }
    }
    try { assertRootUnchanged(rootFd); } catch (error) { if (!first) first = error; }
    first = closePins(pins, first);
    try { fsImpl.closeSync(rootFd); }
    catch (error) { if (!first) first = safeFsError(error, 'DIRECTORY_CLOSE_FAILED', root); }
    if (first) throw safeFsError(first, 'HISTORY_OPERATION_FAILED', scopeKey);
    return result;
  }

  function validatePrivateFileStat(stat, label, maximumSize) {
    if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o7777n) !== BigInt(FILE_MODE) ||
        stat.uid !== currentUid() || stat.nlink !== 1n || stat.size < 1n || stat.size > BigInt(maximumSize)) {
      fail('IMMUTABLE_FILE_UNSAFE', label);
    }
  }

  function assertFileName(parentFd, name, fd, expected, label, maxBytes) {
    const opened = fsImpl.fstatSync(fd, { bigint: true });
    const named = checkedLstat(procPath(parentFd, name), label);
    validatePrivateFileStat(opened, label, maxBytes);
    validatePrivateFileStat(named, label, maxBytes);
    if (!sameIdentity(expected, opened) || !sameIdentity(expected, named) || !sameStableStat(expected, opened) ||
        !sameStableStat(expected, named)) fail('IMMUTABLE_FILE_CHANGED', label);
  }

  function readPrivateFile(parentFd, name, maxBytes, label) {
    const filePath = procPath(parentFd, name);
    const before = checkedLstat(filePath, label);
    validatePrivateFileStat(before, label, maxBytes);
    let fd;
    try { fd = fsImpl.openSync(filePath, flags.O_RDONLY | flags.O_NOFOLLOW | (flags.O_NONBLOCK || 0)); }
    catch (error) { throw safeFsError(error, 'IMMUTABLE_FILE_OPEN_FAILED', label); }
    let first = null;
    let bytes;
    let stable;
    try {
      const opened = fsImpl.fstatSync(fd, { bigint: true });
      validatePrivateFileStat(opened, label, maxBytes);
      const named = checkedLstat(filePath, label);
      validatePrivateFileStat(named, label, maxBytes);
      if (!sameIdentity(before, opened) || !sameIdentity(named, opened) || opened.size !== before.size) fail('IMMUTABLE_FILE_CHANGED', label);
      bytes = Buffer.alloc(Number(opened.size));
      let offset = 0;
      while (offset < bytes.length) {
        const amount = fsImpl.readSync(fd, bytes, offset, bytes.length - offset, offset);
        if (!Number.isSafeInteger(amount) || amount <= 0 || amount > bytes.length - offset) fail('IMMUTABLE_READ_SHORT', label);
        offset += amount;
      }
      stable = fsImpl.fstatSync(fd, { bigint: true });
      if (!sameStableStat(opened, stable)) fail('IMMUTABLE_FILE_CHANGED', label);
      assertFileName(parentFd, name, fd, stable, label, maxBytes);
    } catch (error) { first = error; }
    try { fsImpl.closeSync(fd); } catch (error) { if (!first) first = safeFsError(error, 'IMMUTABLE_FILE_CLOSE_FAILED', label); }
    if (first) throw safeFsError(first, 'IMMUTABLE_FILE_READ_FAILED', label);
    const afterClose = checkedLstat(filePath, label);
    validatePrivateFileStat(afterClose, label, maxBytes);
    if (!sameStableStat(stable, afterClose)) fail('IMMUTABLE_FILE_CHANGED', label);
    count(name.endsWith('.bin') ? 'historyObjectReads' : 'historyManifestReads', bytes.length);
    return { bytes, stat: stable };
  }

  function writeAll(fd, bytes, label) {
    let offset = 0;
    while (offset < bytes.length) {
      const amount = fsImpl.writeSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!Number.isSafeInteger(amount) || amount <= 0 || amount > bytes.length - offset) fail('IMMUTABLE_WRITE_NO_PROGRESS', label);
      offset += amount;
    }
  }

  function writeImmutable(parentFd, name, bytes, label) {
    const filePath = procPath(parentFd, name);
    let fd;
    try {
      fd = fsImpl.openSync(filePath,
        flags.O_CREAT | flags.O_EXCL | flags.O_RDWR | flags.O_NOFOLLOW | (flags.O_NONBLOCK || 0), FILE_MODE);
    } catch (error) {
      if (error && error.code === 'EEXIST') fail('IMMUTABLE_OBJECT_ALREADY_EXISTS', label);
      throw safeFsError(error, 'IMMUTABLE_FILE_CREATE_FAILED', label);
    }
    let first = null;
    let allocation;
    let stable;
    try {
      const opened = fsImpl.fstatSync(fd, { bigint: true });
      if (!opened.isFile() || opened.isSymbolicLink() || (opened.mode & 0o7777n) !== BigInt(FILE_MODE) ||
          opened.uid !== currentUid() || opened.nlink !== 1n || opened.size !== 0n) fail('IMMUTABLE_FILE_UNSAFE', label);
      const named = checkedLstat(filePath, label);
      if (!named.isFile() || !sameIdentity(opened, named) || named.nlink !== 1n || named.uid !== currentUid() ||
          (named.mode & 0o7777n) !== BigInt(FILE_MODE)) fail('IMMUTABLE_FILE_CHANGED', label);
      writeAll(fd, bytes, label);
      fsImpl.fsyncSync(fd);
      const afterWrite = fsImpl.fstatSync(fd, { bigint: true });
      if (!afterWrite.isFile() || afterWrite.size !== BigInt(bytes.length) || afterWrite.nlink !== 1n ||
          afterWrite.uid !== currentUid() || (afterWrite.mode & 0o7777n) !== BigInt(FILE_MODE)) fail('IMMUTABLE_WRITE_SIZE', label);
      const readback = Buffer.alloc(bytes.length);
      let offset = 0;
      while (offset < readback.length) {
        const amount = fsImpl.readSync(fd, readback, offset, readback.length - offset, offset);
        if (!Number.isSafeInteger(amount) || amount <= 0 || amount > readback.length - offset) fail('IMMUTABLE_READBACK_SHORT', label);
        offset += amount;
      }
      if (!readback.equals(bytes) || hash(readback) !== hash(bytes)) fail('IMMUTABLE_READBACK_MISMATCH', label);
      stable = fsImpl.fstatSync(fd, { bigint: true });
      if (!sameStableStat(afterWrite, stable)) fail('IMMUTABLE_FILE_CHANGED', label);
      assertFileName(parentFd, name, fd, stable, label, bytes.length);
      allocation = { dev: String(stable.dev), ino: String(stable.ino), ctimeNs: String(stable.ctimeNs) };
      count('historyObjectWrites', bytes.length);
    } catch (error) { first = error; }
    try { fsImpl.closeSync(fd); } catch (error) { if (!first) first = safeFsError(error, 'IMMUTABLE_FILE_CLOSE_FAILED', label); }
    if (first) throw safeFsError(first, 'IMMUTABLE_FILE_WRITE_FAILED', label);
    try { fsImpl.fsyncSync(parentFd); }
    catch (error) { throw safeFsError(error, 'IMMUTABLE_PARENT_SYNC_FAILED', label); }
    const afterClose = checkedLstat(filePath, label);
    validatePrivateFileStat(afterClose, label, Math.max(MAX_BYTES, MAX_MANIFEST_BYTES));
    if (!sameStableStat(stable, afterClose) || String(afterClose.dev) !== allocation.dev || String(afterClose.ino) !== allocation.ino) {
      fail('IMMUTABLE_FILE_CHANGED', label);
    }
    return allocation;
  }

  function freezeJson(value) {
    if (value && typeof value === 'object' && !Object.isFrozen(value)) {
      for (const child of Object.values(value)) freezeJson(child);
      Object.freeze(value);
    }
    return value;
  }

  function makeManifest(scopeKey, ordinal, predecessorDigest, bytes, allocation) {
    return {
      format: manifestFormat,
      version: FORMAT_VERSION,
      scopeKey,
      ordinal,
      predecessorDigest,
      byteLength: bytes.length,
      objectHash: hash(bytes),
      objectAllocation: { dev: allocation.dev, ino: allocation.ino, ctimeNs: allocation.ctimeNs }
    };
  }

  function parseManifest(bytes, scopeKey, ordinal, expectedPredecessor) {
    let manifest;
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      manifest = JSON.parse(text);
    } catch (_) { fail('MANIFEST_CORRUPT', ordinal); }
    if (!exactKeys(manifest, MANIFEST_FIELDS) || !exactKeys(manifest.objectAllocation, ALLOCATION_FIELDS) ||
        manifest.format !== manifestFormat || manifest.version !== FORMAT_VERSION || manifest.scopeKey !== scopeKey ||
        manifest.ordinal !== ordinal || manifest.predecessorDigest !== expectedPredecessor ||
        !Number.isSafeInteger(manifest.byteLength) || manifest.byteLength < 1 || manifest.byteLength > MAX_BYTES ||
        typeof manifest.objectHash !== 'string' || !SHA256.test(manifest.objectHash) ||
        typeof manifest.objectAllocation.dev !== 'string' || !/^(0|[1-9][0-9]*)$/.test(manifest.objectAllocation.dev) ||
        typeof manifest.objectAllocation.ino !== 'string' || !/^(0|[1-9][0-9]*)$/.test(manifest.objectAllocation.ino) ||
        typeof manifest.objectAllocation.ctimeNs !== 'string' || !/^(0|[1-9][0-9]*)$/.test(manifest.objectAllocation.ctimeNs)) {
      fail('MANIFEST_INVALID', ordinal);
    }
    if (text !== `${canonicalJson(manifest)}\n`) fail('MANIFEST_ENCODING_INVALID', ordinal);
    return manifest;
  }

  function versionNames(ordinal) {
    return { objectName: `${ordinal}.bin`, manifestName: `${ordinal}.manifest.json` };
  }

  function listVersionOrdinals(versionsFd, scopeKey) {
    let entries;
    try { entries = fsImpl.readdirSync(procPath(versionsFd)); }
    catch (error) { throw safeFsError(error, 'VERSIONS_LIST_FAILED', scopeKey); }
    const objects = new Set();
    const manifests = new Set();
    for (const entry of entries) {
      if (typeof entry !== 'string') fail('UNEXPECTED_VERSION_OBJECT', scopeKey);
      let match = /^(0|[1-9][0-9]*)\.bin$/.exec(entry);
      if (match) {
        if (!validOrdinal(match[1])) fail('VERSION_ORDINAL_INVALID', entry);
        objects.add(match[1]);
        continue;
      }
      match = /^(0|[1-9][0-9]*)\.manifest\.json$/.exec(entry);
      if (match) {
        if (!validOrdinal(match[1])) fail('VERSION_ORDINAL_INVALID', entry);
        manifests.add(match[1]);
        continue;
      }
      fail('UNEXPECTED_VERSION_OBJECT', entry);
    }
    if (objects.size !== manifests.size || [...objects].some(ordinal => !manifests.has(ordinal)) ||
        [...manifests].some(ordinal => !objects.has(ordinal))) fail('VERSION_OBJECT_SET_MISMATCH', scopeKey);
    return [...objects].sort((a, b) => BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0);
  }

  function readVersionRecord(versionsFd, scopeKey, ordinal, predecessorDigest) {
    const { objectName, manifestName } = versionNames(ordinal);
    const manifestFile = readPrivateFile(versionsFd, manifestName, MAX_MANIFEST_BYTES, `${scopeKey}/${manifestName}`);
    const manifest = parseManifest(manifestFile.bytes, scopeKey, ordinal, predecessorDigest);
    const objectFile = readPrivateFile(versionsFd, objectName, MAX_BYTES, `${scopeKey}/${objectName}`);
    if (objectFile.bytes.length !== manifest.byteLength || hash(objectFile.bytes) !== manifest.objectHash ||
        String(objectFile.stat.dev) !== manifest.objectAllocation.dev || String(objectFile.stat.ino) !== manifest.objectAllocation.ino ||
        String(objectFile.stat.ctimeNs) !== manifest.objectAllocation.ctimeNs) {
      fail('VERSION_OBJECT_MISMATCH', `${scopeKey}:${ordinal}`);
    }
    const manifestDigest = hash(Buffer.from(canonicalJson(manifest), 'utf8'));
    return Object.freeze({
      version: ordinal,
      versionOrdinal: ordinal,
      manifest: freezeJson(manifest),
      manifestDigest,
      objectHash: manifest.objectHash,
      byteLength: manifest.byteLength,
      bytes: Buffer.from(objectFile.bytes),
      objectAllocation: Object.freeze({
        dev: manifest.objectAllocation.dev,
        ino: manifest.objectAllocation.ino,
        ctimeNs: manifest.objectAllocation.ctimeNs
      })
    });
  }

  function verifyChainAt(versionsFd, scopeKey, expectedTipVersion = null, expectedTipDigest = null) {
    count('chainVerifications');
    if (expectedTipVersion !== null && !validOrdinal(expectedTipVersion)) fail('EXPECTED_TIP_INVALID', 'version');
    if (expectedTipDigest !== null && (typeof expectedTipDigest !== 'string' || !SHA256.test(expectedTipDigest))) {
      fail('EXPECTED_TIP_INVALID', 'digest');
    }
    const before = fsImpl.fstatSync(versionsFd, { bigint: true });
    checkDirectoryStat(before, true, `${scopeKey}/versions`);
    const ordinals = listVersionOrdinals(versionsFd, scopeKey);
    const versions = [];
    let predecessorDigest = null;
    for (let index = 0; index < ordinals.length; index += 1) {
      const ordinal = ordinals[index];
      const expected = String(BigInt(index) + 1n);
      if (ordinal !== expected) fail('VERSION_CHAIN_GAP', `${expected}/${ordinal}`);
      const record = readVersionRecord(versionsFd, scopeKey, ordinal, predecessorDigest);
      versions.push(record);
      predecessorDigest = record.manifestDigest;
    }
    const after = fsImpl.fstatSync(versionsFd, { bigint: true });
    checkDirectoryStat(after, true, `${scopeKey}/versions`);
    if (!sameIdentity(before, after) || !sameStableStat(before, after)) fail('VERSION_DIRECTORY_CHANGED', scopeKey);
    const tipVersion = versions.length ? versions[versions.length - 1].version : null;
    const tipManifestDigest = versions.length ? versions[versions.length - 1].manifestDigest : null;
    if (expectedTipVersion !== null && tipVersion !== expectedTipVersion) fail('EXPECTED_TIP_MISMATCH', 'version');
    if (expectedTipDigest !== null && tipManifestDigest !== expectedTipDigest) fail('EXPECTED_TIP_MISMATCH', 'digest');
    return Object.freeze({
      versions: Object.freeze(versions),
      tipVersion,
      tipManifestDigest
    });
  }

  function persistVersion(versionsFd, scopeKey, ordinal, predecessorDigest, bytes) {
    const { objectName, manifestName } = versionNames(ordinal);
    const allocation = writeImmutable(versionsFd, objectName, bytes, `${scopeKey}/${objectName}`);
    const manifest = makeManifest(scopeKey, ordinal, predecessorDigest, bytes, allocation);
    const manifestBytes = Buffer.from(`${canonicalJson(manifest)}\n`, 'utf8');
    if (manifestBytes.length > MAX_MANIFEST_BYTES) fail('MANIFEST_SIZE_INVALID', ordinal);
    writeImmutable(versionsFd, manifestName, manifestBytes, `${scopeKey}/${manifestName}`);
    return readVersionRecord(versionsFd, scopeKey, ordinal, predecessorDigest);
  }

  function ensureInitial({ scopeKey, bytes } = {}) {
    assertScopeKey(scopeKey);
    const initialBytes = copyBytes(bytes);
    return withLayout(scopeKey, true, ({ versionsFd }) => {
      const chain = verifyChainAt(versionsFd, scopeKey);
      if (chain.versions.length) {
        const initial = chain.versions[0];
        if (!initial.bytes.equals(initialBytes)) fail('INITIAL_BYTES_CHANGED', scopeKey);
        return readVersionRecord(versionsFd, scopeKey, '1', null);
      }
      const initial = persistVersion(versionsFd, scopeKey, '1', null, initialBytes);
      const checked = verifyChainAt(versionsFd, scopeKey, '1', initial.manifestDigest);
      return checked.versions[0];
    });
  }

  function retainVersion({ scopeKey, version, predecessorDigest, bytes } = {}) {
    assertScopeKey(scopeKey);
    if (!validOrdinal(version)) fail('VERSION_ORDINAL_INVALID', String(version));
    if (!validDigest(predecessorDigest)) fail('PREDECESSOR_DIGEST_INVALID', version);
    const retainedBytes = copyBytes(bytes);
    return withLayout(scopeKey, false, ({ versionsFd }) => {
      const chain = verifyChainAt(versionsFd, scopeKey);
      if (!chain.versions.length) fail('INITIAL_VERSION_MISSING', scopeKey);
      const number = BigInt(version);
      const tipNumber = BigInt(chain.tipVersion);
      if (number <= tipNumber) {
        const existing = chain.versions[Number(number - 1n)];
        if (!existing || existing.version !== version || existing.manifest.predecessorDigest !== predecessorDigest ||
            !existing.bytes.equals(retainedBytes)) fail('VERSION_REPLAY_CONFLICT', version);
        return existing;
      }
      if (number !== tipNumber + 1n) fail('VERSION_NOT_SUCCESSOR', `${version}/${chain.tipVersion}`);
      if (predecessorDigest !== chain.tipManifestDigest) fail('PREDECESSOR_DIGEST_MISMATCH', version);
      const added = persistVersion(versionsFd, scopeKey, version, predecessorDigest, retainedBytes);
      const checked = verifyChainAt(versionsFd, scopeKey, version, added.manifestDigest);
      return checked.versions[checked.versions.length - 1];
    });
  }

  function readVersion({ scopeKey, version } = {}) {
    assertScopeKey(scopeKey);
    if (!validOrdinal(version)) fail('VERSION_ORDINAL_INVALID', String(version));
    return withLayout(scopeKey, false, ({ versionsFd }) => {
      const chain = verifyChainAt(versionsFd, scopeKey);
      const record = chain.versions[Number(BigInt(version) - 1n)];
      if (!record) fail('VERSION_MISSING', version);
      return record;
    });
  }

  function verifyChain({ scopeKey, expectedTipVersion = null, expectedTipDigest = null } = {}) {
    assertScopeKey(scopeKey);
    return withLayout(scopeKey, false, ({ versionsFd }) =>
      verifyChainAt(versionsFd, scopeKey, expectedTipVersion, expectedTipDigest));
  }

  function attachCosts(costs) {
    if (!costs || typeof costs !== 'object' || Array.isArray(costs) || types.isProxy(costs)) {
      throw new TypeError('Preference history costs must be a plain object');
    }
    if (attachedCosts && attachedCosts !== costs) fail('COST_RECORD_REBOUND');
    attachedCosts = costs;
  }

  return Object.freeze({ ensureInitial, retainVersion, readVersion, verifyChain, attachCosts });
}

function createCarePreferenceHistoryStore(options = {}) {
  return makeStore(options);
}

module.exports = { createCarePreferenceHistoryStore };
