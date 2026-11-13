'use strict';

const path = require('node:path');
const { types } = require('node:util');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CONFIGS = new WeakSet();
const DEFAULT_LIMITS = Object.freeze({ actorAttempts: 40, ipAttempts: 120, windowMs: 15 * 60 * 1000 });
const LIMIT_RANGES = Object.freeze({
  BACKUP_KEY_CONFIRM_ACTOR_ATTEMPTS: Object.freeze({ field: 'actorAttempts', min: 24, max: 120 }),
  BACKUP_KEY_CONFIRM_IP_ATTEMPTS: Object.freeze({ field: 'ipAttempts', min: 48, max: 360 }),
  BACKUP_KEY_CONFIRM_WINDOW_MS: Object.freeze({ field: 'windowMs', min: 60_000, max: 3_600_000 })
});

function valueFrom(record, key) {
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  if (!descriptor || !Object.hasOwn(descriptor, 'value')) return undefined;
  return descriptor.value;
}

function validPath(value) {
  return typeof value === 'string' && value.length > 0 && !value.includes('\0') &&
    path.isAbsolute(value) && path.resolve(value) === value && path.normalize(value) === value;
}

function within(parent, child) {
  const relative = path.relative(parent, child);
  return relative === '' || (!!relative && relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function readDataRoots(value, notesDir) {
  if (types.isProxy(value) || !Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return null;
  const length = Object.getOwnPropertyDescriptor(value, 'length').value;
  if (length < 1 || length > 64 || Reflect.ownKeys(value).length !== length + 1) return null;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const roots = [];
  for (let index = 0; index < length; index++) {
    const descriptor = descriptors[String(index)];
    if (!descriptor || descriptor.enumerable !== true || !Object.hasOwn(descriptor, 'value') ||
        !validPath(descriptor.value)) return null;
    roots.push(descriptor.value);
  }
  if (new Set(roots).size !== roots.length || !roots.includes(notesDir)) return null;
  return Object.freeze(roots);
}

function notConfigured() {
  const config = Object.freeze({ enabled: false, configured: false, state: 'not-configured', modelId: null,
    notesDir: null, protectedRoot: null, lifecycleRoot: null, deliveryRoot: null, dataRoots: Object.freeze([]),
    limits: DEFAULT_LIMITS });
  CONFIGS.add(config);
  return config;
}

function disabled() {
  const config = Object.freeze({ enabled: false, configured: true, state: 'disabled', modelId: null,
    notesDir: null, protectedRoot: null, lifecycleRoot: null, deliveryRoot: null, dataRoots: Object.freeze([]),
    limits: DEFAULT_LIMITS });
  CONFIGS.add(config);
  return config;
}

function readLimit(env, name, defaults) {
  const descriptor = Object.getOwnPropertyDescriptor(env, name);
  if (!descriptor) return defaults;
  if (!Object.hasOwn(descriptor, 'value') || typeof descriptor.value !== 'string' ||
      !/^(?:0|[1-9][0-9]*)$/.test(descriptor.value)) return null;
  const value = Number(descriptor.value);
  const range = LIMIT_RANGES[name];
  if (!Number.isSafeInteger(value) || value < range.min || value > range.max) return null;
  return value;
}

function parseLimits(env) {
  const limits = {};
  for (const [name, range] of Object.entries(LIMIT_RANGES)) {
    const fallback = DEFAULT_LIMITS[range.field];
    const value = readLimit(env, name, fallback);
    if (value === null) return null;
    limits[range.field] = value;
  }
  if (limits.ipAttempts < limits.actorAttempts) return null;
  return Object.freeze(limits);
}

function parseBackupKeyOwnerConfig(input) {
  if (input === null || typeof input !== 'object' || types.isProxy(input) ||
      (Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null)) {
    return notConfigured();
  }
  const inputKeys = Reflect.ownKeys(input);
  if (inputKeys.length !== 3 || inputKeys.some(key => !['env', 'notesDir', 'dataRoots'].includes(key))) {
    return notConfigured();
  }
  const inputDescriptors = Object.getOwnPropertyDescriptors(input);
  if (['env', 'notesDir', 'dataRoots'].some(key => !inputDescriptors[key] ||
      inputDescriptors[key].enumerable !== true || !Object.hasOwn(inputDescriptors[key], 'value'))) {
    return notConfigured();
  }
  const { env, notesDir, dataRoots } = inputDescriptors.env.value === undefined
    ? { env: null, notesDir: inputDescriptors.notesDir.value, dataRoots: inputDescriptors.dataRoots.value }
    : { env: inputDescriptors.env.value, notesDir: inputDescriptors.notesDir.value, dataRoots: inputDescriptors.dataRoots.value };
  if (env === null || typeof env !== 'object' || types.isProxy(env) ||
      (Object.getPrototypeOf(env) !== Object.prototype && Object.getPrototypeOf(env) !== null)) {
    return notConfigured();
  }
  const enabledDescriptor = Object.getOwnPropertyDescriptor(env, 'BACKUP_KEY_MANAGEMENT_ENABLED');
  if (!enabledDescriptor) return disabled();
  if (!Object.hasOwn(enabledDescriptor, 'value') || typeof enabledDescriptor.value !== 'string') return notConfigured();
  const enabled = enabledDescriptor.value;
  if (enabled === '0') return disabled();
  if (enabled !== '1') return notConfigured();

  const modelId = valueFrom(env, 'BACKUP_KEY_MODEL_ID');
  const deliveryRoot = valueFrom(env, 'BACKUP_KEY_RECOVERY_DELIVERY_DIR');
  if (typeof modelId !== 'string' || modelId.length !== 36 || !UUID.test(modelId) ||
      !validPath(notesDir) || !validPath(deliveryRoot)) return notConfigured();
  const roots = readDataRoots(dataRoots, notesDir);
  if (!roots) return notConfigured();

  const protectedRoot = path.join(notesDir, 'auth', 'backup-keys');
  const lifecycleRoot = path.join(notesDir, 'auth', 'backup-lifecycle');
  const deliveryConflicts = [...roots, protectedRoot, lifecycleRoot].some(root =>
    within(root, deliveryRoot) || within(deliveryRoot, root));
  const protectedConflict = roots.some(root => root !== notesDir &&
    (within(root, protectedRoot) || within(protectedRoot, root) ||
     within(root, lifecycleRoot) || within(lifecycleRoot, root)));
  const limits = parseLimits(env);
  if (deliveryConflicts || protectedConflict || !limits) return notConfigured();

  const config = Object.freeze({ enabled: true, configured: true, state: 'not-initialized', modelId, notesDir,
    protectedRoot, lifecycleRoot, deliveryRoot, dataRoots: roots, limits });
  CONFIGS.add(config);
  return config;
}

function isBackupKeyOwnerConfig(value) { return value !== null && typeof value === 'object' && CONFIGS.has(value); }

module.exports = { parseBackupKeyOwnerConfig, isBackupKeyOwnerConfig };
