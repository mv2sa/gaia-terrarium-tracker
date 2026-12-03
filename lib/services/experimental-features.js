'use strict';

const { writeFileAtomicDurable } = require('../atomic-write');

const STATE_FILE_NAME = 'experimental-features.json';
const OPTIONAL_LEAVES = Object.freeze({
  timelapse_buffer: 'experimental-timelapse-buffer.json',
  smart_plug_sync: 'experimental-smart-plug-sync.json',
  monitoring_incidents: 'experimental-monitoring-incidents.json'
});
const STATE_MALFORMED = 'EXPERIMENTAL_FEATURES_STATE_MALFORMED';
const STATE_UNREADABLE = 'EXPERIMENTAL_FEATURES_STATE_UNREADABLE';
const STATE_WRITE_FAILED = 'EXPERIMENTAL_FEATURES_STATE_WRITE_FAILED';
const INPUT_INVALID = 'EXPERIMENTAL_FEATURES_INVALID';
const FEATURE_NAMES = ['keeper_ai', 'blue_whale'];

function stateError(code, message) {
  return Object.assign(new Error(message), { code });
}

function stateFilePath({ notesDir, path }) {
  if (!path || typeof path.join !== 'function' || typeof path.dirname !== 'function' ||
      typeof notesDir !== 'string' || !notesDir.trim()) {
    throw stateError(STATE_UNREADABLE, 'Experimental feature state is unavailable.');
  }
  try {
    return path.join(notesDir, 'auth', STATE_FILE_NAME);
  } catch (_) {
    throw stateError(STATE_UNREADABLE, 'Experimental feature state is unavailable.');
  }
}

function exactKeys(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null) &&
    Object.keys(value).length === keys.length &&
    keys.every(key => Object.hasOwn(value, key));
}

function isCanonicalState(value) {
  return exactKeys(value, ['features']) && exactKeys(value.features, FEATURE_NAMES) &&
    FEATURE_NAMES.every(feature => typeof value.features[feature] === 'boolean');
}

function isLegacyState(value) {
  return exactKeys(value, ['enabled']) && typeof value.enabled === 'boolean';
}

function validateWriteInput(input) {
  if (!exactKeys(input, ['feature', 'enabled']) ||
      typeof input.feature !== 'string' ||
      !(FEATURE_NAMES.includes(input.feature) || Object.hasOwn(OPTIONAL_LEAVES, input.feature)) ||
      typeof input.enabled !== 'boolean') {
    throw stateError(INPUT_INVALID, 'Request body must contain a feature and enabled boolean.');
  }
  return { feature: input.feature, enabled: input.enabled };
}

function readDiskState(fs, file) {
  let content;
  try {
    content = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return { features: { keeper_ai: false, blue_whale: false } };
    throw stateError(STATE_UNREADABLE, 'Experimental feature state is unavailable.');
  }
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch (_) {
    throw stateError(STATE_MALFORMED, 'Experimental feature state is malformed.');
  }
  if (isCanonicalState(parsed)) {
    return { features: { ...parsed.features } };
  }
  if (isLegacyState(parsed)) {
    return {
      features: {
        keeper_ai: parsed.enabled,
        blue_whale: parsed.enabled
      }
    };
  }
  throw stateError(STATE_MALFORMED, 'Experimental feature state is malformed.');
}

function readLeaf(fs, file) {
  let content;
  try {
    content = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return false;
    throw stateError(STATE_UNREADABLE, 'Experimental feature state is unavailable.');
  }
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch (_) {
    throw stateError(STATE_MALFORMED, 'Experimental feature state is malformed.');
  }
  if (!exactKeys(parsed, ['enabled']) || typeof parsed.enabled !== 'boolean') {
    throw stateError(STATE_MALFORMED, 'Experimental feature state is malformed.');
  }
  return parsed.enabled;
}

function readOptionalLeaf(fs, file) {
  try {
    return readLeaf(fs, file);
  } catch (_) {
    return null;
  }
}

function includeLeaves({ fs, path, directory }, features, requested = null) {
  const result = { ...features };
  for (const [feature, name] of Object.entries(OPTIONAL_LEAVES)) {
    const leaf = path.join(directory, name);
    let enabled;
    if (requested?.feature === feature) {
      readLeaf(fs, leaf); // Never overwrite unknown or malformed state for the target switch.
      enabled = requested.enabled;
    } else {
      enabled = readOptionalLeaf(fs, leaf);
    }
    if (enabled !== false) result[feature] = enabled;
  }
  return { features: result };
}

function readExperimentalFeatures({ fs, path, notesDir } = {}) {
  const file = stateFilePath({ fs, path, notesDir });
  const { features } = readDiskState(fs, file);
  return includeLeaves({ fs, path, directory: path.dirname(file) }, features);
}

function writeExperimentalFeatures({ fs, path, notesDir, writeFileAtomic } = {}, input) {
  const requested = validateWriteInput(input);
  const file = stateFilePath({ fs, path, notesDir });
  const directory = path.dirname(file);
  const current = readDiskState(fs, file);
  const isLeaf = Object.hasOwn(OPTIONAL_LEAVES, requested.feature);
  const features = isLeaf ? current.features : { ...current.features, [requested.feature]: requested.enabled };
  const result = includeLeaves({ fs, path, directory }, features, requested);
  const target = isLeaf ? path.join(directory, OPTIONAL_LEAVES[requested.feature]) : file;
  const payload = `${JSON.stringify(isLeaf ? { enabled: requested.enabled } : { features })}\n`;
  const atomicWrite = writeFileAtomic || ((target, content, options) =>
    writeFileAtomicDurable(fs, target, content, options));
  try {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    atomicWrite(target, payload, { encoding: 'utf8', mode: 0o600 });
  } catch (_) {
    throw stateError(STATE_WRITE_FAILED, 'Experimental feature state could not be saved.');
  }
  return result;
}

function createExperimentalFeaturesService(deps) {
  const dependencies = { ...deps };
  return {
    readExperimentalFeatures: () => readExperimentalFeatures(dependencies),
    writeExperimentalFeatures: input => writeExperimentalFeatures(dependencies, input)
  };
}

module.exports = {
  STATE_FILE_NAME,
  STATE_MALFORMED,
  STATE_UNREADABLE,
  STATE_WRITE_FAILED,
  INPUT_INVALID,
  stateFilePath,
  readExperimentalFeatures,
  writeExperimentalFeatures,
  createExperimentalFeaturesService
};
