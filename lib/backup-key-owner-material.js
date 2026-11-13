'use strict';

const { types } = require('node:util');
const { createOwnerKeyAdapter, getKeyAdapterFailure } = require('./backup-key-material');
const { isBackupKeyOwnerRoots } = require('./backup-key-owner-roots');

const MATERIALS = new WeakSet();

function createBackupKeyOwnerMaterial(options, getRestoreSettlement) {
  if (getRestoreSettlement !== undefined &&
      (typeof getRestoreSettlement !== 'function' || types.isProxy(getRestoreSettlement))) {
    throw Object.assign(new Error('C07B_INVALID_INPUT'), { code: 'C07B_INVALID_INPUT' });
  }
  if (options === null || typeof options !== 'object' || types.isProxy(options) ||
      Object.getPrototypeOf(options) !== Object.prototype || Reflect.ownKeys(options).length !== 4 ||
      !Object.hasOwn(options, 'roots') || !Object.hasOwn(options, 'fsImpl') ||
      !Object.hasOwn(options, 'crypto') || !Object.hasOwn(options, 'assertAuthority') ||
      !isBackupKeyOwnerRoots(options.roots) || options.fsImpl === null || typeof options.fsImpl !== 'object' ||
      types.isProxy(options.fsImpl) || options.crypto === null || typeof options.crypto !== 'object' ||
      types.isProxy(options.crypto) || typeof options.assertAuthority !== 'function' ||
      types.isProxy(options.assertAuthority)) throw Object.assign(new Error('C07B_INVALID_INPUT'), { code: 'C07B_INVALID_INPUT' });
  const adapter = createOwnerKeyAdapter({ roots: options.roots, fsImpl: options.fsImpl,
    assertAuthority: options.assertAuthority }, options.crypto, getRestoreSettlement);
  MATERIALS.add(adapter);
  return adapter;
}

function isBackupKeyOwnerMaterial(value) { return value !== null && typeof value === 'object' && MATERIALS.has(value); }

function getBackupKeyOwnerMaterialFailure(error) {
  const failure = getKeyAdapterFailure(error);
  return failure ? Object.freeze({ ...failure }) : undefined;
}

module.exports = { createBackupKeyOwnerMaterial, isBackupKeyOwnerMaterial, getBackupKeyOwnerMaterialFailure };
