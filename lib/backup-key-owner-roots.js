'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { types } = require('node:util');
const { isBackupKeyOwnerConfig } = require('./backup-key-owner-config');

const ROOTS = new WeakMap();
const O_DIRECTORY = fs.constants.O_DIRECTORY;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW;
const O_CLOEXEC = fs.constants.O_CLOEXEC;
const PRIVATE_ROOTS = Object.freeze(['protectedRoot', 'lifecycleRoot', 'deliveryRoot']);

function fixedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function rawCode(error) {
  if (error === null || (typeof error !== 'object' && typeof error !== 'function') || types.isProxy(error)) return '';
  const descriptor = Object.getOwnPropertyDescriptor(error, 'code');
  return descriptor && Object.hasOwn(descriptor, 'value') && typeof descriptor.value === 'string'
    ? descriptor.value : '';
}

function fsPortValid(fsImpl) {
  if (fsImpl === null || typeof fsImpl !== 'object' || types.isProxy(fsImpl)) return false;
  return ['openSync', 'fstatSync', 'lstatSync', 'realpathSync', 'closeSync', 'mkdirSync']
    .every(name => typeof fsImpl[name] === 'function');
}

function identity(stat) {
  return { dev: stat.dev, ino: stat.ino, uid: stat.uid, mode: stat.mode & 0o7777 };
}

function sameIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino && left.uid === right.uid && left.mode === right.mode;
}

function trustedDirectory(stat, uid) {
  const ownerTrusted = stat.uid === uid || stat.uid === 0;
  const writableByGroupOrWorld = (stat.mode & 0o022) !== 0;
  const sticky = (stat.mode & 0o1000) !== 0;
  return stat.isDirectory() && ownerTrusted && (!writableByGroupOrWorld || sticky);
}

function closeTree(fsImpl, tree) {
  let failed = false;
  for (let index = tree.descriptors.length - 1; index >= 0; index--) {
    try { fsImpl.closeSync(tree.descriptors[index]); }
    catch (_) { failed = true; }
  }
  tree.descriptors.length = 0;
  if (failed) throw fixedError('C07B_UNSETTLED');
}

function openTree(fsImpl, absolutePath, uid, allowMissing = false) {
  const descriptors = [];
  const nodes = [];
  const flags = fs.constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC;
  let currentFd;
  let cursor = '/';
  try {
    currentFd = fsImpl.openSync('/', flags);
    descriptors.push(currentFd);
    let stat = fsImpl.fstatSync(currentFd);
    if (!trustedDirectory(stat, uid)) throw fixedError('C07B_UNSAFE_PATH');
    nodes.push({ fd: currentFd, path: '/', identity: identity(stat) });
    for (const segment of absolutePath.split(path.sep).filter(Boolean)) {
      const nextPath = `/proc/self/fd/${currentFd}/${segment}`;
      let nextFd;
      try { nextFd = fsImpl.openSync(nextPath, flags); }
      catch (error) {
        if (allowMissing && rawCode(error) === 'ENOENT') {
          closeTree(fsImpl, { descriptors });
          return null;
        }
        throw error;
      }
      descriptors.push(nextFd);
      currentFd = nextFd;
      cursor = path.join(cursor, segment);
      stat = fsImpl.fstatSync(currentFd);
      const pathStat = fsImpl.lstatSync(cursor);
      if (!trustedDirectory(stat, uid) || !trustedDirectory(pathStat, uid) ||
          !sameIdentity(identity(stat), identity(pathStat)) ||
          fsImpl.realpathSync(`/proc/self/fd/${currentFd}`) !== cursor) {
        throw fixedError('C07B_UNSAFE_PATH');
      }
      nodes.push({ fd: currentFd, path: cursor, identity: identity(stat) });
    }
    return { path: absolutePath, fd: currentFd, descriptors, nodes, stat: fsImpl.fstatSync(currentFd) };
  } catch (error) {
    try { closeTree(fsImpl, { descriptors }); }
    catch (_) { throw fixedError('C07B_UNSETTLED'); }
    if (error.code === 'C07B_UNSAFE_PATH') throw error;
    throw fixedError('C07B_UNSAFE_PATH');
  }
}

function openLeaf(fsImpl, parent, leaf, expectedPath, uid) {
  const target = `/proc/self/fd/${parent.fd}/${leaf}`;
  let fd;
  try { fd = fsImpl.openSync(target, fs.constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC); }
  catch (error) {
    if (rawCode(error) === 'ENOENT') return null;
    throw fixedError('C07B_UNSAFE_PATH');
  }
  try {
    const stat = fsImpl.fstatSync(fd);
    const pathStat = fsImpl.lstatSync(target);
    const actual = identity(stat);
    if (!stat.isDirectory() || stat.uid !== uid || actual.mode !== 0o700 ||
        !pathStat.isDirectory() || !sameIdentity(actual, identity(pathStat)) ||
        fsImpl.realpathSync(`/proc/self/fd/${fd}`) !== expectedPath) {
      throw fixedError('C07B_UNSAFE_PATH');
    }
    return { path: expectedPath, fd, descriptors: [fd], nodes: [{ fd, path: expectedPath, identity: actual }],
      stat, identity: actual };
  } catch (error) {
    try { fsImpl.closeSync(fd); }
    catch (_) { throw fixedError('C07B_UNSETTLED'); }
    throw error.code === 'C07B_UNSAFE_PATH' ? error : fixedError('C07B_UNSAFE_PATH');
  }
}

function closeAll(fsImpl, trees) {
  let failed = false;
  for (let index = trees.length - 1; index >= 0; index--) {
    try { closeTree(fsImpl, trees[index]); }
    catch (_) { failed = true; }
  }
  if (failed) throw fixedError('C07B_UNSETTLED');
}

function assertNoAliases(left, right) {
  for (const a of left.nodes) {
    for (const b of right.nodes) {
      if (a.identity.dev === b.identity.dev && a.identity.ino === b.identity.ino && a.path !== b.path) {
        throw fixedError('C07B_UNSAFE_PATH');
      }
    }
  }
}

function createBackupKeyOwnerRoots(options) {
  if (options === null || typeof options !== 'object' || types.isProxy(options) ||
      Object.getPrototypeOf(options) !== Object.prototype || Reflect.ownKeys(options).length !== 3 ||
      !Object.hasOwn(options, 'config') || !Object.hasOwn(options, 'fsImpl') || !Object.hasOwn(options, 'uid') ||
      !isBackupKeyOwnerConfig(options.config) || !options.config.enabled || !options.config.configured ||
      !fsPortValid(options.fsImpl) || !Number.isSafeInteger(options.uid) || options.uid < 0) {
    throw fixedError('C07B_INVALID_INPUT');
  }
  const { config, fsImpl, uid } = options;
  const pinned = new Map();
  const paths = Object.freeze({ modelId: config.modelId, notesDir: config.notesDir, protectedRoot: config.protectedRoot,
    lifecycleRoot: config.lifecycleRoot, deliveryRoot: config.deliveryRoot,
    dataRoots: config.dataRoots });

  function inspectRaw() {
    const trees = [];
    const dataTrees = [];
    try {
      const notes = openTree(fsImpl, config.notesDir, uid);
      trees.push(notes);
      const auth = openTree(fsImpl, path.join(config.notesDir, 'auth'), uid);
      trees.push(auth);
      const deliveryParentPath = path.dirname(config.deliveryRoot);
      const deliveryParent = openTree(fsImpl, deliveryParentPath, uid);
      trees.push(deliveryParent);
      assertNoAliases(deliveryParent, auth);

      for (const dataRoot of config.dataRoots) {
        const tree = openTree(fsImpl, dataRoot, uid, dataRoot !== config.notesDir);
        if (tree) {
          dataTrees.push(tree);
          trees.push(tree);
        }
      }
      for (const dataTree of dataTrees) {
        assertNoAliases(deliveryParent, dataTree);
        if (dataTree.path !== config.notesDir) assertNoAliases(auth, dataTree);
      }

      const rootsByName = new Map();
      for (const name of PRIVATE_ROOTS) {
        const rootPath = config[name];
        const parent = rootPath === config.deliveryRoot ? deliveryParent : auth;
        const root = openLeaf(fsImpl, parent, path.basename(rootPath), rootPath, uid);
        rootsByName.set(name, root);
        if (root) trees.push(root);
      }

      const present = PRIVATE_ROOTS.filter(name => rootsByName.get(name) !== null).length;
      if (present !== 0 && present !== PRIVATE_ROOTS.length) return { state: 'recovery-required' };
      if (present === 0) return { state: 'not-initialized' };

      const protectedTree = rootsByName.get('protectedRoot');
      const lifecycleTree = rootsByName.get('lifecycleRoot');
      const deliveryTree = rootsByName.get('deliveryRoot');
      for (const dataTree of dataTrees) {
        assertNoAliases(protectedTree, dataTree);
        assertNoAliases(lifecycleTree, dataTree);
        assertNoAliases(deliveryTree, dataTree);
      }
      assertNoAliases(protectedTree, lifecycleTree);
      assertNoAliases(protectedTree, deliveryTree);
      assertNoAliases(lifecycleTree, deliveryTree);
      assertNoAliases(auth, deliveryTree);

      for (const name of PRIVATE_ROOTS) {
        const root = rootsByName.get(name);
        const expected = root.identity;
        const previous = pinned.get(name);
        if (previous && !sameIdentity(previous, expected)) throw fixedError('C07B_UNSAFE_PATH');
        if (!previous) pinned.set(name, Object.freeze({ ...expected }));
      }
      return { state: 'initialized' };
    } finally { closeAll(fsImpl, trees); }
  }

  function inspect() {
    try { return Object.freeze(inspectRaw()); }
    catch (_) { return Object.freeze({ state: 'recovery-required' }); }
  }

  function assertInitialized() {
    const result = inspect();
    if (result.state !== 'initialized') throw fixedError('C07B_UNSAFE_PATH');
    return true;
  }

  function currentDataRoots() {
    assertInitialized();
    const opened = [];
    const present = [];
    try {
      for (const dataRoot of config.dataRoots) {
        const tree = openTree(fsImpl, dataRoot, uid, dataRoot !== config.notesDir);
        if (!tree) continue;
        opened.push(tree);
        present.push(dataRoot);
      }
      return Object.freeze(present);
    } finally { closeAll(fsImpl, opened); }
  }

  function initialize() {
    const current = inspect();
    if (current.state !== 'not-initialized') throw fixedError('C07B_CONFLICT');
    const parents = [];
    try {
      const auth = openTree(fsImpl, path.join(config.notesDir, 'auth'), uid);
      parents.push(auth);
      const deliveryParent = openTree(fsImpl, path.dirname(config.deliveryRoot), uid);
      parents.push(deliveryParent);
      const destinations = [
        { name: 'protectedRoot', parent: auth },
        { name: 'lifecycleRoot', parent: auth },
        { name: 'deliveryRoot', parent: deliveryParent }
      ];
      for (const entry of destinations) {
        try { fsImpl.lstatSync(`/proc/self/fd/${entry.parent.fd}/${path.basename(config[entry.name])}`); }
        catch (error) {
          if (rawCode(error) !== 'ENOENT') throw fixedError('C07B_UNSAFE_PATH');
          continue;
        }
        throw fixedError('C07B_CONFLICT');
      }
      for (const entry of destinations) {
        fsImpl.mkdirSync(`/proc/self/fd/${entry.parent.fd}/${path.basename(config[entry.name])}`, { mode: 0o700 });
        const root = openLeaf(fsImpl, entry.parent, path.basename(config[entry.name]), config[entry.name], uid);
        if (!root) throw fixedError('C07B_UNSETTLED');
        closeTree(fsImpl, root);
      }
      if (inspect().state !== 'initialized') throw fixedError('C07B_UNSETTLED');
    } catch (error) {
      if (error.code && error.code.startsWith('C07B_')) throw error;
      throw fixedError(rawCode(error) === 'EEXIST' ? 'C07B_CONFLICT' : 'C07B_UNSAFE_PATH');
    } finally { closeAll(fsImpl, parents); }
  }

  const roots = Object.freeze({ inspect, initialize, assertInitialized, currentDataRoots });
  ROOTS.set(roots, Object.freeze({ config, fsImpl, uid, paths }));
  return roots;
}

function isBackupKeyOwnerRoots(value) { return value !== null && typeof value === 'object' && ROOTS.has(value); }

function getBackupKeyOwnerRootPaths(value) {
  const record = ROOTS.get(value);
  if (!record) throw fixedError('C07B_INVALID_INPUT');
  return record.paths;
}

function assertBackupKeyOwnerRoots(value) {
  const record = ROOTS.get(value);
  if (!record) throw fixedError('C07B_INVALID_INPUT');
  value.assertInitialized();
  return record;
}

function currentBackupKeyOwnerDataRoots(value) {
  if (!ROOTS.has(value)) throw fixedError('C07B_INVALID_INPUT');
  return value.currentDataRoots();
}

module.exports = { createBackupKeyOwnerRoots, isBackupKeyOwnerRoots,
  getBackupKeyOwnerRootPaths, assertBackupKeyOwnerRoots, currentBackupKeyOwnerDataRoots };
