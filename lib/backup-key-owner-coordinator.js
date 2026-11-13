'use strict';

const { types } = require('node:util');
const { createFixtureLifecycleCoordinator } = require('./backup-key-lifecycle-coordinator');
const { lifecycleError } = require('./backup-key-lifecycle-contract');
const { isBackupKeyOwnerStore } = require('./backup-key-owner-store');
const { isBackupKeyOwnerMaterial } = require('./backup-key-owner-material');

function createBackupKeyOwnerCoordinator(options) {
  if (options === null || typeof options !== 'object' || types.isProxy(options) ||
      Object.getPrototypeOf(options) !== Object.prototype || Reflect.ownKeys(options).length !== 5 ||
      !Object.hasOwn(options, 'store') || !Object.hasOwn(options, 'model') ||
      !Object.hasOwn(options, 'material') || !Object.hasOwn(options, 'getMaterialFailure') ||
      !Object.hasOwn(options, 'assertAuthority') || !isBackupKeyOwnerStore(options.store) ||
      !isBackupKeyOwnerMaterial(options.material) || options.model === null || typeof options.model !== 'object' ||
      types.isProxy(options.model) || typeof options.getMaterialFailure !== 'function' ||
      types.isProxy(options.getMaterialFailure) || typeof options.assertAuthority !== 'function' ||
      types.isProxy(options.assertAuthority)) throw lifecycleError('INVALID_INPUT');
  return createFixtureLifecycleCoordinator({ store: options.store, model: options.model,
    material: options.material, getMaterialFailure: options.getMaterialFailure,
    assertAuthority: options.assertAuthority });
}

module.exports = { createBackupKeyOwnerCoordinator };
