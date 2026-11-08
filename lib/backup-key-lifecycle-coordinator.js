'use strict';

const { types } = require('node:util');
const { readRecord, lifecycleError } = require('./backup-key-lifecycle-contract');
const {
  initializeCoordinator, statusCoordinator, executeCoordinator, withMaterialCoordinator, closeCoordinator
} = require('./backup-key-lifecycle-coordinator-operations');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const STORE_METHODS = ['initialize', 'read', 'claim', 'bindExport', 'finish', 'hold', 'close'];
const MODEL_METHODS = ['initialState', 'restoreSnapshot', 'transition', 'projectPublic'];
const MATERIAL_METHODS = ['createGeneratedKey', 'describeRecovery', 'publishRecovery', 'withKeyMaterial'];

function ownFunction(port, name) {
  if (port === null || typeof port !== 'object' || types.isProxy(port)) {
    throw lifecycleError('INVALID_INPUT');
  }
  const descriptor = Object.getOwnPropertyDescriptor(port, name);
  if (!descriptor || descriptor.enumerable !== true || !Object.hasOwn(descriptor, 'value') ||
      typeof descriptor.value !== 'function' || types.isProxy(descriptor.value)) {
    throw lifecycleError('INVALID_INPUT');
  }
  return descriptor.value;
}

function validateStore(store) {
  if (store === null || typeof store !== 'object' || types.isProxy(store)) {
    throw lifecycleError('INVALID_INPUT');
  }
  const descriptor = Object.getOwnPropertyDescriptor(store, 'modelId');
  if (!descriptor || !Object.hasOwn(descriptor, 'value') || descriptor.writable !== false ||
      descriptor.configurable !== false || typeof descriptor.value !== 'string' ||
      descriptor.value.length !== 36 || !UUID.test(descriptor.value)) {
    throw lifecycleError('INVALID_INPUT');
  }
  const methods = {};
  for (const name of STORE_METHODS) methods[name] = ownFunction(store, name);
  return { modelId: descriptor.value, methods: Object.freeze(methods) };
}

function validateMethods(port, names) {
  const methods = {};
  for (const name of names) methods[name] = ownFunction(port, name);
  return Object.freeze(methods);
}

function createFixtureLifecycleCoordinator(dependencies) {
  const options = readRecord(dependencies,
    ['store', 'model', 'material', 'getMaterialFailure', 'assertAuthority']);
  const stored = validateStore(options.store);
  const modelMethods = validateMethods(options.model, MODEL_METHODS);
  const materialMethods = validateMethods(options.material, MATERIAL_METHODS);
  if (typeof options.assertAuthority !== 'function' || types.isProxy(options.assertAuthority) ||
      typeof options.getMaterialFailure !== 'function' || types.isProxy(options.getMaterialFailure)) {
    throw lifecycleError('INVALID_INPUT');
  }
  const runtime = { store: options.store, model: options.model, material: options.material,
    storeMethods: stored.methods, modelMethods, materialMethods, modelId: stored.modelId,
    assertAuthority: options.assertAuthority, getMaterialFailure: options.getMaterialFailure,
    closed: false, closeFailed: false, quarantined: false, initialized: false, activeCalls: 0 };
  return Object.freeze({
    initialize: context => initializeCoordinator(runtime, context),
    status: (query, context) => statusCoordinator(runtime, query, context),
    execute: (request, context) => executeCoordinator(runtime, request, context),
    withMaterial: (request, context, use) => withMaterialCoordinator(runtime, request, context, use),
    close: () => closeCoordinator(runtime)
  });
}

module.exports = { createFixtureLifecycleCoordinator };
