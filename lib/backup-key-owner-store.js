'use strict';

const { types } = require('node:util');
const { createFixtureLifecycleStore } = require('./backup-key-lifecycle-store');
const { lifecycleError } = require('./backup-key-lifecycle-contract');
const { isBackupKeyOwnerRoots, getBackupKeyOwnerRootPaths, assertBackupKeyOwnerRoots } = require('./backup-key-owner-roots');

const STORES = new WeakSet();

function createBackupKeyOwnerStore(options) {
  if (options === null || typeof options !== 'object' || types.isProxy(options) ||
      Object.getPrototypeOf(options) !== Object.prototype || Reflect.ownKeys(options).length !== 3 ||
      !Object.hasOwn(options, 'roots') || !Object.hasOwn(options, 'Database') || !Object.hasOwn(options, 'fsImpl') ||
      !isBackupKeyOwnerRoots(options.roots) || typeof options.Database !== 'function' ||
      types.isProxy(options.Database) || options.fsImpl === null || typeof options.fsImpl !== 'object' ||
      types.isProxy(options.fsImpl)) throw lifecycleError('INVALID_INPUT');
  const paths = getBackupKeyOwnerRootPaths(options.roots);
  const store = createFixtureLifecycleStore({ notesDir: paths.notesDir, storeRoot: paths.lifecycleRoot,
    modelId: paths.modelId, Database: options.Database, fsImpl: options.fsImpl });
  const checked = method => function checkedStoreMethod(...args) {
    try { assertBackupKeyOwnerRoots(options.roots); }
    catch (_) { throw lifecycleError('UNSAFE_PATH'); }
    return Reflect.apply(method, store, args);
  };
  const value = Object.freeze({
    modelId: store.modelId,
    initialize: checked(store.initialize),
    read: checked(store.read),
    claim: checked(store.claim),
    bindExport: checked(store.bindExport),
    finish: checked(store.finish),
    hold: checked(store.hold),
    close() { return store.close(); }
  });
  STORES.add(value);
  return value;
}

function isBackupKeyOwnerStore(value) { return value !== null && typeof value === 'object' && STORES.has(value); }

module.exports = { createBackupKeyOwnerStore, isBackupKeyOwnerStore };
