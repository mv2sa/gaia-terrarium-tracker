'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const CHUNK_BYTES = 64 * 1024;
const DEFAULT_LIMITS = Object.freeze({ entries: 100000, bytes: 4 * 1024 ** 3, symlinks: 40 });
const MAX_GROUPS = 16;
function failure(category) {
  return Object.assign(new Error(`Input fingerprint failed: ${category}`), { code: `INPUT_FINGERPRINT_${category}` });
}
function identity(stat) {
  return [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
}
function relativeExclusion(value) {
  return typeof value === 'string' && value.length > 0 && !path.isAbsolute(value) &&
    !value.includes('\\') && !value.includes('\0') && !/[?*\[\]{}]/.test(value) &&
    value.split('/').every(part => part && part !== '.' && part !== '..');
}

// Native realpath optimization trust boundary:
// Built-in FS reference capture assumes a controlled module load where default Node.js
// fs functions are not pre-mocked. If any captured or current function is a mock
// (e.g. _isMockFunction) or overridden, native execution is strictly disabled.
const defaultNativeRealpathSync = fs.realpathSync?.native;
const DEFAULT_FS_FUNCTIONS = [
  'realpathSync',
  'lstatSync',
  'readlinkSync',
  'openSync',
  'fstatSync',
  'readSync',
  'closeSync',
  'readdirSync'
];
const DEFAULT_FS_REFS = Object.freeze(
  Object.fromEntries(DEFAULT_FS_FUNCTIONS.map(name => [name, fs[name]]))
);

const capturedMockDetected = Boolean(
  defaultNativeRealpathSync?._isMockFunction ||
  DEFAULT_FS_FUNCTIONS.some(name => DEFAULT_FS_REFS[name]?._isMockFunction)
);

let isGlibcLinuxX64 = false;
try {
  isGlibcLinuxX64 = process.platform === 'linux' &&
    process.arch === 'x64' &&
    Boolean(process.report?.getReport?.()?.header?.glibcVersionRuntime);
} catch (_) {
  isGlibcLinuxX64 = false;
}

function checkCanonical(fsImpl, target) {
  if (
    fsImpl === fs &&
    isGlibcLinuxX64 &&
    !capturedMockDetected &&
    defaultNativeRealpathSync &&
    !defaultNativeRealpathSync._isMockFunction &&
    fs.realpathSync?.native === defaultNativeRealpathSync
  ) {
    let unmocked = true;
    for (const name of DEFAULT_FS_FUNCTIONS) {
      const fn = fs[name];
      if (fn !== DEFAULT_FS_REFS[name] || fn?._isMockFunction) {
        unmocked = false;
        break;
      }
    }
    if (unmocked) {
      try {
        const nativeResult = defaultNativeRealpathSync(target);
        if (nativeResult === target) {
          return target;
        }
      } catch (_) {}
    }
  }
  return fsImpl.realpathSync(target);
}

/** Closed-manifest capture. files counts logical regular-file occurrences (aliases included),
 * bytes counts unique canonical content read. Directory cycles record an edge, not another walk.
 * No captured content, absolute path, timestamp cache or private error detail is published.
 */
function fingerprintInputs({ inputs, allowedRoots, limits = {}, fsImpl = fs, groups }) {
  const bounds = { ...DEFAULT_LIMITS, ...limits };
  const hash = crypto.createHash('sha256');
  let entries = 0;
  let files = 0;
  let bytes = 0;
  let readBuffer = null;
  const contents = new Map();
  const active = new Map();
  const checks = [];
  try {
    if (!Array.isArray(allowedRoots) || !allowedRoots.length || allowedRoots.some(root => typeof root !== 'string' || !path.isAbsolute(root))) throw failure('ROOTS_INVALID');
    const roots = [...new Set(allowedRoots.map(root => path.resolve(root)))];
    // Roots themselves must be canonical: otherwise an apparent allowed root could silently
    // redirect the entire capture outside the declared union before checking any link edge.
    if (roots.some(root => checkCanonical(fsImpl, root) !== root || !fsImpl.lstatSync(root).isDirectory())) throw failure('ROOTS_INVALID');
    const rootEntries = roots.map((root, index) => ({
      root,
      prefix: root.endsWith(path.sep) ? root : root + path.sep,
      index
    })).sort((a, b) => b.root.length - a.root.length || a.index - b.index);
    if (Object.keys(limits).some(key => !Object.hasOwn(DEFAULT_LIMITS, key)) ||
        Object.values(bounds).some(value => !Number.isSafeInteger(value) || value < 0)) throw failure('LIMITS_INVALID');
    if (!Array.isArray(inputs) || !inputs.length) throw failure('MANIFEST_INVALID');
    const ids = new Set();
    for (const input of inputs) {
      if (!input || typeof input.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(input.id) || ids.has(input.id) ||
          !['file', 'tree', 'optional-file'].includes(input.kind) || typeof input.path !== 'string' || !path.isAbsolute(input.path) || input.path.includes('\0') ||
          (input.exclusions !== undefined && (input.kind !== 'tree' || !Array.isArray(input.exclusions) || !input.exclusions.every(relativeExclusion)))) throw failure('MANIFEST_INVALID');
      ids.add(input.id);
    }
    let groupMap = null;
    let groupEntries = null;
    const groupHashes = new Map();
    const groupFiles = new Map();
    const groupBytes = new Map();
    const groupContents = new Map();
    if (groups !== undefined) {
      if (typeof groups !== 'object' || groups === null || Array.isArray(groups)) throw failure('GROUPS_INVALID');
      groupEntries = Object.entries(groups);
      if (groupEntries.length === 0 || groupEntries.length > MAX_GROUPS) throw failure('GROUPS_INVALID');
      groupMap = new Map();
      for (const [name, subset] of groupEntries) {
        if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)) throw failure('GROUPS_INVALID');
        if (!Array.isArray(subset) || subset.length === 0) throw failure('GROUPS_INVALID');
        const subsetIds = new Set();
        for (const id of subset) {
          if (typeof id !== 'string' || !ids.has(id) || subsetIds.has(id)) throw failure('GROUPS_INVALID');
          subsetIds.add(id);
          if (!groupMap.has(id)) groupMap.set(id, []);
          groupMap.get(id).push(name);
        }
        groupHashes.set(name, crypto.createHash('sha256'));
        groupFiles.set(name, 0);
        groupBytes.set(name, 0);
        groupContents.set(name, new Set());
      }
    }
    const assertAllowed = target => { if (!rootEntries.some(entry => target === entry.root || target.startsWith(entry.prefix))) throw failure('ROOT_ESCAPE'); };
    let currentGroups = null;
    const emit = value => {
      const line = JSON.stringify(value) + '\n';
      hash.update(line);
      if (currentGroups) {
        for (const name of currentGroups) {
          groupHashes.get(name).update(line);
        }
      }
    };
    function count() {
      if (++entries > bounds.entries) throw failure('ENTRY_LIMIT');
    }
    function remember(file, stat) {
      const key = identity(stat);
      checks.push(() => { if (identity(fsImpl.lstatSync(file)) !== key) throw failure('UNSTABLE'); });
    }

    // Keep unresolved components verbatim: normalizing link/.. would select the lexical
    // parent instead of the link destination's parent. Simple relative ../ links remain
    // supported when every traversed component stays in the explicit root union.
    function resolve(target, logical, trace, depth = 0, links = new Set()) {
      const match = rootEntries.find(entry => target === entry.root || target.startsWith(entry.prefix));
      if (!match) throw failure('ROOT_ESCAPE');
      const root = match.root;
      const parts = target.slice(root.length).split(path.sep).filter(Boolean);
      let current = root;
      for (let index = 0; index <= parts.length; index++) {
        // current is already resolved, so joining exactly one component is safe.
        if (index) current = path.join(current, parts[index - 1]);
        assertAllowed(current);
        const stat = fsImpl.lstatSync(current);
        remember(current, stat);
        if (stat.isSymbolicLink()) {
          trace.push(current);
          count();
          if (depth >= bounds.symlinks || links.has(current)) throw failure('SYMLINK_CYCLE_OR_LIMIT');
          const text = fsImpl.readlinkSync(current);
          if (identity(fsImpl.lstatSync(current)) !== identity(stat)) throw failure('UNSTABLE');
          emit(['link', logical, index, stat.mode & 0o7777, text]);
          const destination = path.isAbsolute(text) ? text : path.dirname(current) + path.sep + text;
          const nextLinks = new Set(links); nextLinks.add(current);
          const resolved = resolve(destination, logical, trace, depth + 1, nextLinks);
          return index === parts.length ? resolved : resolve(resolved.file + path.sep + parts.slice(index).join(path.sep), logical, trace, depth + 1, nextLinks);
        }
        if (index < parts.length && !stat.isDirectory()) throw failure('PATH_COMPONENT_INVALID');
        if (index === parts.length) return { file: current, stat };
      }
    }

    function regular(file, stat, logical) {
      if (checkCanonical(fsImpl, file) !== file) throw failure('UNSTABLE');
      files++;
      if (currentGroups) {
        for (const name of currentGroups) {
          groupFiles.set(name, groupFiles.get(name) + 1);
          if (!groupContents.get(name).has(file)) {
            groupContents.get(name).add(file);
            groupBytes.set(name, groupBytes.get(name) + stat.size);
          }
        }
      }
      const cached = contents.get(file);
      if (cached) {
        if (cached.identity !== identity(stat)) throw failure('UNSTABLE');
        emit(['content', logical, cached.digest]);
        return;
      }
      let fd;
      try {
        fd = fsImpl.openSync(file, fsImpl.constants.O_RDONLY | fsImpl.constants.O_NOFOLLOW);
        const before = fsImpl.fstatSync(fd);
        if (!before.isFile() || identity(before) !== identity(stat)) throw failure('UNSTABLE');
        if (!Number.isSafeInteger(before.size) || before.size < 0 || before.size > bounds.bytes - bytes) throw failure('BYTE_LIMIT');
        const content = crypto.createHash('sha256');
        if (!readBuffer) readBuffer = Buffer.alloc(CHUNK_BYTES);
        let position = 0;
        while (true) {
          const size = fsImpl.readSync(fd, readBuffer, 0, readBuffer.length, position);
          if (!Number.isSafeInteger(size) || size < 0 || size > readBuffer.length) throw failure('READ_INVALID');
          if (size === 0) break;
          if (size > bounds.bytes - bytes) throw failure('BYTE_LIMIT');
          content.update(readBuffer.subarray(0, size)); bytes += size; position += size;
        }
        if (position !== before.size || identity(fsImpl.fstatSync(fd)) !== identity(before) || identity(fsImpl.lstatSync(file)) !== identity(before) || checkCanonical(fsImpl, file) !== file) throw failure('UNSTABLE');
        const digest = content.digest('hex');
        contents.set(file, { identity: identity(before), digest });
        emit(['content', logical, digest]);
      } finally { if (fd !== undefined) fsImpl.closeSync(fd); }
    }

    function visit(target, logical, relative, exclusions, requiredKind) {
      count();
      let resolved;
      const trace = [];
      try { resolved = resolve(target, logical, trace); }
      catch (error) {
        // Only an absent optional input (not a dangling link in that input) is optional.
        if (requiredKind === 'optional-file' && error.code === 'ENOENT' && trace.length === 0) {
          try { fsImpl.lstatSync(target); } catch (ownError) {
            if (ownError.code === 'ENOENT') {
              checks.push(() => {
                try { fsImpl.lstatSync(target); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
                throw failure('UNSTABLE');
              });
              emit(['missing', logical]); return;
            }
            throw ownError;
          }
        }
        throw error;
      }
      const { file, stat } = resolved;
      if ((requiredKind === 'file' || requiredKind === 'optional-file') && !stat.isFile()) throw failure('TYPE_INVALID');
      if (requiredKind === 'tree' && !stat.isDirectory()) throw failure('TYPE_INVALID');
      if (stat.isFile()) { emit(['file', logical, stat.mode & 0o7777]); regular(file, stat, logical); return; }
      if (!stat.isDirectory()) throw failure('TYPE_INVALID');
      if (active.has(file)) { emit(['cycle', logical, active.get(file)]); return; }
      emit(['directory', logical, stat.mode & 0o7777]);
      active.set(file, logical);
      const names = fsImpl.readdirSync(file).sort();
      for (const name of names) {
        if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\') || name.includes('\0')) throw failure('DIRECTORY_ENTRY_INVALID');
        const child = relative ? `${relative}/${name}` : name;
        if (exclusions.some(exclusion => child === exclusion || child.startsWith(exclusion + '/'))) { emit(['excluded', `${logical}/${name}`]); continue; }
        visit(path.join(file, name), `${logical}/${name}`, child, exclusions);
      }
      active.delete(file);
      if (identity(fsImpl.lstatSync(file)) !== identity(stat) || JSON.stringify(fsImpl.readdirSync(file).sort()) !== JSON.stringify(names)) throw failure('UNSTABLE');
    }
    for (const input of [...inputs].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) {
      currentGroups = groupMap?.get(input.id) || null;
      const exclusions = [...new Set(input.exclusions || [])].sort();
      emit(['input', input.id, input.kind, exclusions]);
      visit(input.path, input.id, '', exclusions, input.kind);
    }
    currentGroups = null;
    for (const check of checks) check();
    const result = { digest: hash.digest('hex'), files, bytes };
    if (groupEntries) {
      result.groups = {};
      result.groupDigests = {};
      for (const [name] of groupEntries) {
        const groupDigest = groupHashes.get(name).digest('hex');
        result.groups[name] = {
          digest: groupDigest,
          files: groupFiles.get(name),
          bytes: groupBytes.get(name),
          toString() { return groupDigest; },
          valueOf() { return groupDigest; }
        };
        result.groupDigests[name] = groupDigest;
      }
    }
    return result;
  } catch (error) {
    if (typeof error.code === 'string' && error.code.startsWith('INPUT_FINGERPRINT_')) throw error;
    const category = ['ENOENT', 'EACCES', 'EPERM', 'ELOOP', 'ENOTDIR'].includes(error.code) ? error.code : 'IO';
    throw failure(category);
  }
}

module.exports = { fingerprintInputs };
