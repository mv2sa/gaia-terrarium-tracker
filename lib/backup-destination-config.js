'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { types } = require('node:util');
const { parseTree } = require('jsonc-parser');

const MAX_DESTINATIONS = 16;
const MAX_REGISTRY_BYTES = 64 * 1024;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const DECIMAL = /^(?:0|[1-9][0-9]{0,19})$/;
const MAJOR_MINOR = /^(?:0|[1-9][0-9]{0,9}):(?:0|[1-9][0-9]{0,9})$/;
const ROOT_FIELDS = Object.freeze(['dev', 'ino', 'uid', 'mode']);
const DESTINATION_FIELDS = Object.freeze(['id', 'label', 'kind', 'root', 'expectedRoot', 'mount']);
const MOUNT_FIELDS = Object.freeze(['mountPoint', 'root', 'fsType', 'source', 'majorMinor']);
const CONFIG_CODES = Object.freeze({ INVALID: 'configuration_invalid', ROOT: 'root_unavailable',
  OVERLAP: 'root_not_disjoint', MOUNT: 'mount_unavailable', CAPABILITY: 'filesystem_unsupported' });
const DIRECTORY_FLAGS = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY |
  fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC;

function exactObject(value, fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || types.isProxy(value)) return false;
  const keys = Reflect.ownKeys(value);
  if (keys.length !== fields.length || keys.some(key => typeof key !== 'string' || !fields.includes(key))) return false;
  return fields.every(field => {
    const descriptor = Object.getOwnPropertyDescriptor(value, field);
    return Boolean(descriptor && Object.hasOwn(descriptor, 'value') && descriptor.enumerable === true);
  });
}

function hasUnpairedSurrogate(value) {
  for (let index = 0; index < value.length; index++) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index++;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) return true;
  }
  return false;
}

function rejectDuplicateKeys(node) {
  if (node.type === 'object') {
    const names = new Set();
    for (const property of node.children) {
      const name = property.children[0].value;
      if (names.has(name)) return false;
      names.add(name);
      if (!rejectDuplicateKeys(property.children[1])) return false;
    }
  } else if (node.type === 'array') {
    for (const child of node.children) if (!rejectDuplicateKeys(child)) return false;
  }
  return true;
}

function parseRegistryJson(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MAX_REGISTRY_BYTES || hasUnpairedSurrogate(text)) return null;
  const errors = [];
  let tree;
  try { tree = parseTree(text, errors, { disallowComments: true, allowTrailingComma: false, allowEmptyContent: false }); }
  catch (_) { return null; }
  if (!tree || tree.type !== 'object' || errors.length || !rejectDuplicateKeys(tree)) return null;
  try { return JSON.parse(text); } catch (_) { return null; }
}

function canonicalDecimal(value) {
  if (typeof value !== 'string' || !DECIMAL.test(value)) return null;
  return BigInt(value).toString(10) === value ? value : null;
}

function validExpectedRoot(value) {
  if (!exactObject(value, ROOT_FIELDS) || value.mode !== 448) return false;
  return ['dev', 'ino', 'uid'].every(field => canonicalDecimal(value[field]) !== null);
}

function validAbsolutePath(value, pathImpl) {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096 && !value.includes('\0') &&
    pathImpl.isAbsolute(value) && pathImpl.resolve(value) === value && pathImpl.normalize(value) === value;
}

function validLabel(value) {
  return typeof value === 'string' && value.length > 0 && [...value].length <= 120 &&
    value.trim() === value && !hasUnpairedSurrogate(value) && !/[\u0000-\u001f\u007f]/.test(value);
}

function validMount(value, pathImpl) {
  if (!exactObject(value, MOUNT_FIELDS) || !validAbsolutePath(value.mountPoint, pathImpl) ||
      !validAbsolutePath(value.root, pathImpl) || !MAJOR_MINOR.test(value.majorMinor)) return false;
  return ['fsType', 'source'].every(field => typeof value[field] === 'string' && value[field].length > 0 &&
    value[field].length <= 2048 && !hasUnpairedSurrogate(value[field]) && !/[\u0000-\u001f\u007f]/.test(value[field]));
}

function normalizeDestination(value, pathImpl) {
  if (!exactObject(value, DESTINATION_FIELDS) || !ID_PATTERN.test(value.id || '') || !validLabel(value.label) ||
      !['local', 'mounted'].includes(value.kind) || !validAbsolutePath(value.root, pathImpl) ||
      !validExpectedRoot(value.expectedRoot)) return null;
  if ((value.kind === 'local' && value.mount !== null) ||
      (value.kind === 'mounted' && !validMount(value.mount, pathImpl))) return null;
  const expectedRoot = Object.freeze({ dev: value.expectedRoot.dev, ino: value.expectedRoot.ino,
    uid: value.expectedRoot.uid, mode: value.expectedRoot.mode });
  const mount = value.mount === null ? null : Object.freeze({ mountPoint: value.mount.mountPoint,
    root: value.mount.root, fsType: value.mount.fsType, source: value.mount.source,
    majorMinor: value.mount.majorMinor });
  return Object.freeze({ id: value.id, label: value.label, kind: value.kind, root: value.root,
    expectedRoot, mount });
}

function isWithin(base, candidate, pathImpl) {
  const relative = pathImpl.relative(base, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${pathImpl.sep}`) && !pathImpl.isAbsolute(relative));
}

function pathsOverlap(left, right, pathImpl) {
  return isWithin(left, right, pathImpl) || isWithin(right, left, pathImpl);
}

function excludedPathValues(input) {
  if (input === undefined || input === null) return [];
  if (Array.isArray(input)) return input.map(value => typeof value === 'string' ? value : value?.path);
  if (typeof input !== 'object' || types.isProxy(input)) return null;
  const keys = Reflect.ownKeys(input);
  const result = [];
  for (const key of keys) {
    if (typeof key !== 'string') return null;
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) return null;
    const value = descriptor.value;
    if (typeof value === 'string') result.push(value);
    else if (value && typeof value === 'object' && !types.isProxy(value)) {
      const pathDescriptor = Object.getOwnPropertyDescriptor(value, 'path');
      result.push(pathDescriptor && Object.hasOwn(pathDescriptor, 'value') ? pathDescriptor.value : null);
    } else result.push(null);
  }
  return result;
}

function normalizeExcludedRoots(input, pathImpl) {
  const values = excludedPathValues(input);
  if (!values || values.some(value => typeof value !== 'string' || value.length === 0 || value.includes('\0'))) return null;
  try { return [...new Set(values.map(value => pathImpl.resolve(value)))]; }
  catch (_) { return null; }
}

function statNumber(value) {
  if (typeof value === 'bigint') return value >= 0n ? value.toString(10) : null;
  return Number.isSafeInteger(value) && value >= 0 ? String(value) : null;
}

function directoryIdentity(stat) {
  const dev = statNumber(stat.dev), ino = statNumber(stat.ino), uid = statNumber(stat.uid);
  const mode = Number(typeof stat.mode === 'bigint' ? stat.mode & 0o7777n : stat.mode & 0o7777);
  if (dev === null || ino === null || uid === null || !Number.isSafeInteger(mode)) return null;
  return Object.freeze({ dev, ino, uid, mode });
}

function sameDirectoryIdentity(left, right) {
  return Boolean(left && right && left.dev === right.dev && left.ino === right.ino &&
    left.uid === right.uid && left.mode === right.mode);
}

function trustedDirectory(stat, currentUid, isTarget) {
  if (!stat || typeof stat.isDirectory !== 'function' || !stat.isDirectory()) return false;
  const uid = BigInt(currentUid);
  const owner = BigInt(stat.uid);
  const mode = Number(typeof stat.mode === 'bigint' ? stat.mode & 0o7777n : stat.mode & 0o7777);
  if (isTarget) return owner === uid && mode === 0o700;
  const sticky = (mode & 0o1000) !== 0;
  const groupOrWorldWritable = (mode & 0o022) !== 0;
  if (!groupOrWorldWritable) return owner === 0n || owner === uid;
  return owner === 0n && sticky;
}

function sameStatDirectory(left, right) {
  return Boolean(left && right && BigInt(left.dev) === BigInt(right.dev) &&
    BigInt(left.ino) === BigInt(right.ino) && BigInt(left.uid) === BigInt(right.uid) &&
    BigInt(left.mode & (typeof left.mode === 'bigint' ? 0o7777n : 0o7777)) ===
      BigInt(right.mode & (typeof right.mode === 'bigint' ? 0o7777n : 0o7777)));
}

function mountEscape(value) {
  return value.replace(/\\(040|011|012|134)/g, (_match, code) => ({
    '040': ' ', '011': '\t', '012': '\n', '134': '\\'
  })[code]);
}

function parseMountInfo(text) {
  if (typeof text !== 'string' || text.length > 2 * 1024 * 1024) return null;
  const entries = [];
  const lines = text.split('\n').filter(Boolean);
  if (!lines.length) return null;
  for (const line of lines) {
    const fields = line.split(' ');
    const separator = fields.indexOf('-');
    if (separator < 6 || fields.length < separator + 4 || !/^\d+$/.test(fields[0]) ||
        !/^\d+$/.test(fields[1]) || !MAJOR_MINOR.test(fields[2])) return null;
    if ([fields[3], fields[4], fields[separator + 2]].some(value => /\\(?!040|011|012|134)/.test(value))) return null;
    const root = mountEscape(fields[3]);
    const mountPoint = mountEscape(fields[4]);
    const source = mountEscape(fields[separator + 2]);
    const fsType = fields[separator + 1];
    if (!path.isAbsolute(root) || !path.isAbsolute(mountPoint) || path.normalize(root) !== root ||
        path.normalize(mountPoint) !== mountPoint || !fsType || !source) return null;
    entries.push(Object.freeze({ mountPoint, root, fsType, source, majorMinor: fields[2] }));
  }
  return entries;
}

function sameMount(left, right) {
  return Boolean(left && right && MOUNT_FIELDS.every(field => left[field] === right[field]));
}

function readMountInfo(fsImpl, filePath, reader) {
  try {
    const text = typeof reader === 'function' ? reader(filePath) : fsImpl.readFileSync(filePath, 'utf8');
    return parseMountInfo(text);
  } catch (_) { return null; }
}

function assertMountedPlacement(destination, fsImpl, pathImpl, readMountInfoFn) {
  if (destination.kind === 'local') return null;
  const entries = readMountInfo(fsImpl, destination.mountInfoPath || '/proc/self/mountinfo', readMountInfoFn);
  if (!entries) throw Object.assign(new Error('Mount witness is unavailable.'), { code: CONFIG_CODES.MOUNT });
  const containing = entries.filter(entry => isWithin(entry.mountPoint, destination.root, pathImpl))
    .sort((left, right) => right.mountPoint.length - left.mountPoint.length);
  const selected = containing[0];
  const equallySpecific = selected ? containing.filter(entry => entry.mountPoint.length === selected.mountPoint.length) : [];
  if (!selected || equallySpecific.length !== 1 || !sameMount(selected, destination.mount)) {
    throw Object.assign(new Error('Mount witness does not match.'), { code: CONFIG_CODES.MOUNT });
  }
  return selected;
}

function openDestinationRoot({ destination, fs: fsImpl = fs, path: pathImpl = path,
  effectiveUid = () => process.getuid(), readMountInfo: readMountInfoFn } = {}) {
  if (!destination || !validAbsolutePath(destination.root, pathImpl) || !validExpectedRoot(destination.expectedRoot)) {
    throw Object.assign(new Error('Destination root configuration is invalid.'), { code: CONFIG_CODES.ROOT });
  }
  let uid;
  try { uid = effectiveUid(); } catch (_) { uid = null; }
  if (!Number.isSafeInteger(uid) || uid < 0 || typeof fsImpl.openSync !== 'function') {
    throw Object.assign(new Error('Destination root cannot be admitted.'), { code: CONFIG_CODES.CAPABILITY });
  }
  const descriptors = [];
  const nodes = [];
  let currentFd;
  let cursor = pathImpl.parse(destination.root).root;
  try {
    currentFd = fsImpl.openSync(cursor, DIRECTORY_FLAGS);
    descriptors.push(currentFd);
    let stat = fsImpl.fstatSync(currentFd, { bigint: true });
    if (!trustedDirectory(stat, uid, false)) throw Object.assign(new Error(), { code: CONFIG_CODES.ROOT });
    nodes.push({ fd: currentFd, path: cursor, identity: directoryIdentity(stat), target: false });
    const segments = destination.root.slice(cursor.length).split(pathImpl.sep).filter(Boolean);
    for (const [index, segment] of segments.entries()) {
      const nextPath = `/proc/self/fd/${currentFd}/${segment}`;
      const nextFd = fsImpl.openSync(nextPath, DIRECTORY_FLAGS);
      descriptors.push(nextFd);
      currentFd = nextFd;
      cursor = pathImpl.join(cursor, segment);
      stat = fsImpl.fstatSync(currentFd, { bigint: true });
      const pathStat = fsImpl.lstatSync(cursor, { bigint: true });
      const target = index === segments.length - 1;
      if (!trustedDirectory(stat, uid, target) || !sameStatDirectory(stat, pathStat) ||
          fsImpl.realpathSync(`/proc/self/fd/${currentFd}`) !== cursor) {
        throw Object.assign(new Error(), { code: CONFIG_CODES.ROOT });
      }
      nodes.push({ fd: currentFd, path: cursor, identity: directoryIdentity(stat), target });
    }
    const identity = nodes.at(-1)?.identity;
    if (!sameDirectoryIdentity(identity, destination.expectedRoot)) {
      throw Object.assign(new Error(), { code: CONFIG_CODES.ROOT });
    }
    const mount = assertMountedPlacement(destination, fsImpl, pathImpl, readMountInfoFn);
    let closed = false;

    function assertPlacement() {
      if (closed) throw Object.assign(new Error(), { code: CONFIG_CODES.ROOT });
      for (const node of nodes) {
        const descriptorStat = fsImpl.fstatSync(node.fd, { bigint: true });
        const pathStat = fsImpl.lstatSync(node.path, { bigint: true });
        if (!trustedDirectory(descriptorStat, uid, node.target) || !trustedDirectory(pathStat, uid, node.target) ||
            !sameStatDirectory(descriptorStat, pathStat) ||
            !sameDirectoryIdentity(directoryIdentity(descriptorStat), node.identity) ||
            fsImpl.realpathSync(`/proc/self/fd/${node.fd}`) !== node.path) {
          throw Object.assign(new Error(), { code: CONFIG_CODES.ROOT });
        }
      }
      if (!sameDirectoryIdentity(nodes.at(-1)?.identity, destination.expectedRoot)) {
        throw Object.assign(new Error(), { code: CONFIG_CODES.ROOT });
      }
      assertMountedPlacement(destination, fsImpl, pathImpl, readMountInfoFn);
      return true;
    }

    function close() {
      if (closed) return;
      closed = true;
      let failed = false;
      for (let index = descriptors.length - 1; index >= 0; index--) {
        try { fsImpl.closeSync(descriptors[index]); } catch (_) { failed = true; }
      }
      if (failed) throw Object.assign(new Error('Destination root closure is uncertain.'), { code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' });
    }

    return Object.freeze({ fd: nodes.at(-1).fd, nodes: Object.freeze(nodes.map(node => Object.freeze({ ...node }))),
      identity, mount: mount ? Object.freeze({ ...mount }) : null, mountFingerprint: null,
      assertPlacement, close });
  } catch (error) {
    let closeFailed = false;
    for (let index = descriptors.length - 1; index >= 0; index--) {
      try { fsImpl.closeSync(descriptors[index]); } catch (_) { closeFailed = true; }
    }
    if (closeFailed) throw Object.assign(new Error('Destination root closure is uncertain.'), { code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' });
    if (error?.code === CONFIG_CODES.MOUNT || error?.code === CONFIG_CODES.CAPABILITY || error?.code === CONFIG_CODES.ROOT) throw error;
    throw Object.assign(new Error('Destination root cannot be admitted.'), { code: CONFIG_CODES.ROOT });
  }
}

function comparisonPath(value, fsImpl, pathImpl) {
  const absolute = pathImpl.resolve(value);
  let cursor = absolute;
  const suffix = [];
  while (true) {
    try {
      fsImpl.lstatSync(cursor, { bigint: true });
      const resolved = fsImpl.realpathSync(cursor);
      const followed = fsImpl.statSync(cursor, { bigint: true });
      const identity = directoryIdentity(followed);
      return Object.freeze({ path: pathImpl.resolve(resolved, ...suffix), identity: suffix.length === 0 ? identity : null });
    } catch (error) {
      if (error?.code !== 'ENOENT') return null;
      const parent = pathImpl.dirname(cursor);
      if (parent === cursor) return null;
      suffix.unshift(pathImpl.basename(cursor));
      cursor = parent;
    }
  }
}

function mountFingerprint(destination, cryptoImpl) {
  if (!destination.mount) return null;
  const canonical = JSON.stringify({ mountPoint: destination.mount.mountPoint, root: destination.mount.root,
    fsType: destination.mount.fsType, source: destination.mount.source,
    majorMinor: destination.mount.majorMinor });
  return cryptoImpl.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function readConfigEnvironment(env) {
  if (!env || typeof env !== 'object' || types.isProxy(env)) return { state: 'invalid-configuration' };
  const read = name => {
    const descriptor = Object.getOwnPropertyDescriptor(env, name);
    if (!descriptor) return { present: false, value: undefined };
    if (!Object.hasOwn(descriptor, 'value') || typeof descriptor.value !== 'string') return { present: true, invalid: true };
    return { present: true, value: descriptor.value };
  };
  const enabled = read('BACKUP_DESTINATIONS_ENABLED');
  if (enabled.invalid) return { state: 'invalid-configuration' };
  if (!enabled.present || enabled.value === '0') return { state: 'disabled' };
  if (enabled.value !== '1') return { state: 'invalid-configuration' };
  const registry = read('BACKUP_DESTINATIONS_JSON');
  if (!registry.present || registry.invalid) return { state: 'invalid-configuration' };
  return { state: 'enabled', text: registry.value };
}

function canonicalRegistry(destinations) {
  return JSON.stringify({ version: 1, destinations: [...destinations].sort((a, b) => a.id.localeCompare(b.id))
    .map(destination => ({ id: destination.id, label: destination.label, kind: destination.kind,
      root: destination.root, expectedRoot: { dev: destination.expectedRoot.dev, ino: destination.expectedRoot.ino,
        uid: destination.expectedRoot.uid, mode: destination.expectedRoot.mode },
      mount: destination.mount ? { mountPoint: destination.mount.mountPoint, root: destination.mount.root,
        fsType: destination.mount.fsType, source: destination.mount.source,
        majorMinor: destination.mount.majorMinor } : null })) });
}

function invalidSnapshot() {
  return Object.freeze({ enabled: true, state: 'invalid-configuration', revision: null, destinations: Object.freeze([]) });
}

function emptySnapshot(state) {
  return Object.freeze({ enabled: false, state, revision: null, destinations: Object.freeze([]) });
}

function validateRegistry(value, pathImpl) {
  if (!exactObject(value, ['version', 'destinations']) || value.version !== 1 ||
      !Array.isArray(value.destinations) || value.destinations.length > MAX_DESTINATIONS) return null;
  const destinations = value.destinations.map(item => normalizeDestination(item, pathImpl));
  if (destinations.some(item => !item) || new Set(destinations.map(item => item.id)).size !== destinations.length) return null;
  return destinations;
}

function destinationSnapshot({ env = {}, fs: fsImpl = fs, path: pathImpl = path, crypto: cryptoImpl = crypto,
  excludedRoots = [], effectiveUid = () => process.getuid(), readMountInfo: readMountInfoFn,
  mountInfoPath = '/proc/self/mountinfo' } = {}) {
  const environment = readConfigEnvironment(env);
  if (environment.state === 'disabled') return emptySnapshot('disabled');
  if (environment.state !== 'enabled') return invalidSnapshot();
  const parsed = parseRegistryJson(environment.text);
  const destinations = parsed && validateRegistry(parsed, pathImpl);
  const exclusions = normalizeExcludedRoots(excludedRoots, pathImpl);
  if (!destinations || !exclusions) return invalidSnapshot();
  const lexicalRoots = destinations.map(item => item.root);
  for (let left = 0; left < lexicalRoots.length; left++) {
    for (let right = left + 1; right < lexicalRoots.length; right++) {
      if (pathsOverlap(lexicalRoots[left], lexicalRoots[right], pathImpl)) return invalidSnapshot();
    }
    if (exclusions.some(root => pathsOverlap(lexicalRoots[left], root, pathImpl))) return invalidSnapshot();
  }
  const revision = cryptoImpl.createHash('sha256').update(canonicalRegistry(destinations), 'utf8').digest('hex');
  const checked = [];
  for (const raw of destinations) {
    const destination = Object.freeze({ ...raw, mountInfoPath });
    let session;
    try {
      session = openDestinationRoot({ destination, fs: fsImpl, path: pathImpl, effectiveUid, readMountInfo: readMountInfoFn });
      session.assertPlacement();
      const excludedRecords = exclusions.map(root => comparisonPath(root, fsImpl, pathImpl));
      if (excludedRecords.some(record => !record)) throw Object.assign(new Error(), { code: CONFIG_CODES.ROOT });
      const candidate = comparisonPath(raw.root, fsImpl, pathImpl);
      const isAlias = !candidate || excludedRecords.some(record =>
        pathsOverlap(candidate.path, record.path, pathImpl) ||
        (record.identity && record.identity.dev === session.identity.dev && record.identity.ino === session.identity.ino));
      if (isAlias) throw Object.assign(new Error(), { code: CONFIG_CODES.OVERLAP });
      checked.push({ destination, session, state: 'available', code: null,
        identity: session.identity, mountFingerprint: mountFingerprint(destination, cryptoImpl) });
    } catch (error) {
      checked.push({ destination, session: null, state: 'unavailable', code:
        error?.code === CONFIG_CODES.MOUNT ? CONFIG_CODES.MOUNT :
          error?.code === CONFIG_CODES.OVERLAP ? CONFIG_CODES.OVERLAP :
            error?.code === CONFIG_CODES.CAPABILITY ? CONFIG_CODES.CAPABILITY : CONFIG_CODES.ROOT,
        identity: null, mountFingerprint: null });
    } finally {
      if (session) {
        try { session.close(); } catch (_) {
          const item = checked.at(-1);
          if (item?.destination.id === raw.id) {
            item.state = 'unavailable';
            item.code = CONFIG_CODES.CAPABILITY;
            item.identity = null;
            item.mountFingerprint = null;
          }
        }
      }
    }
  }
  for (let left = 0; left < checked.length; left++) {
    for (let right = left + 1; right < checked.length; right++) {
      const a = checked[left], b = checked[right];
      if (a.state !== 'available' || b.state !== 'available') continue;
      const aPath = comparisonPath(a.destination.root, fsImpl, pathImpl);
      const bPath = comparisonPath(b.destination.root, fsImpl, pathImpl);
      if (!aPath || !bPath || pathsOverlap(aPath.path, bPath.path, pathImpl) ||
          (a.identity.dev === b.identity.dev && a.identity.ino === b.identity.ino)) {
        a.state = 'unavailable'; b.state = 'unavailable';
        a.code = CONFIG_CODES.OVERLAP; b.code = CONFIG_CODES.OVERLAP;
        a.identity = null; b.identity = null; a.mountFingerprint = null; b.mountFingerprint = null;
      }
    }
  }
  const publicEntries = checked.map(item => Object.freeze({ ...item.destination, mountInfoPath,
    state: item.state, code: item.code, identity: item.identity, mountFingerprint: item.mountFingerprint }));
  return Object.freeze({ enabled: true, state: 'available', revision, destinations: Object.freeze(publicEntries) });
}

function createBackupDestinationConfig(options = {}) {
  return Object.freeze({ snapshot: () => destinationSnapshot(options),
    openDestination: destination => openDestinationRoot({ ...options, destination }) });
}

module.exports = Object.freeze({ MAX_DESTINATIONS, MAX_REGISTRY_BYTES, CONFIG_CODES,
  exactObject, hasUnpairedSurrogate, canonicalDecimal, validExpectedRoot, validAbsolutePath,
  validLabel, validMount, normalizeDestination, excludedPathValues, normalizeExcludedRoots, directoryIdentity,
  sameDirectoryIdentity, trustedDirectory, sameStatDirectory, mountEscape, readMountInfo,
  parseRegistryJson, parseMountInfo, sameMount, assertMountedPlacement, comparisonPath, statNumber,
  canonicalRegistry, validateRegistry,
  openDestinationRoot, destinationSnapshot, parseBackupDestinationConfig: destinationSnapshot,
  createBackupDestinationConfig, pathsOverlap, mountFingerprint });
