'use strict';

const { writeFileAtomicDurable } = require('../atomic-write');

const STATE_FILE_NAME = 'experimental-features.json';
const STATE_MALFORMED = 'EXPERIMENTAL_FEATURES_STATE_MALFORMED';
const STATE_UNREADABLE = 'EXPERIMENTAL_FEATURES_STATE_UNREADABLE';
const STATE_WRITE_FAILED = 'EXPERIMENTAL_FEATURES_STATE_WRITE_FAILED';
const INPUT_INVALID = 'EXPERIMENTAL_FEATURES_INVALID';

function stateError(code, message) {
  return Object.assign(new Error(message), { code });
}

function stateFilePath({ notesDir, path }) {
  if (!path || typeof path.join !== 'function' || typeof path.dirname !== 'function' ||
      typeof notesDir !== 'string' || !notesDir.trim()) {
    throw stateError(STATE_UNREADABLE, 'Experimental feature state is unavailable.');
  }
  return path.join(notesDir, 'auth', STATE_FILE_NAME);
}

function isExactState(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === 1 && Object.hasOwn(value, 'enabled') &&
    typeof value.enabled === 'boolean';
}

function readExperimentalFeatures({ fs, path, notesDir } = {}) {
  const file = stateFilePath({ fs, path, notesDir });
  let content;
  try {
    content = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return { enabled: false };
    throw stateError(STATE_UNREADABLE, 'Experimental feature state is unavailable.');
  }

  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch (_) {
    throw stateError(STATE_MALFORMED, 'Experimental feature state is malformed.');
  }
  if (!isExactState(parsed)) {
    throw stateError(STATE_MALFORMED, 'Experimental feature state is malformed.');
  }
  return { enabled: parsed.enabled };
}

function validateWriteInput(input) {
  if (!isExactState(input)) {
    throw stateError(INPUT_INVALID, 'Request body must contain only an enabled boolean.');
  }
  return { enabled: input.enabled };
}

function writeExperimentalFeatures({ fs, path, notesDir, writeFileAtomic } = {}, input) {
  const state = validateWriteInput(input);
  const file = stateFilePath({ fs, path, notesDir });
  const directory = path.dirname(file);
  const payload = `${JSON.stringify(state)}\n`;
  const atomicWrite = writeFileAtomic || ((target, content, options) =>
    writeFileAtomicDurable(fs, target, content, options));

  try {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    atomicWrite(file, payload, { encoding: 'utf8', mode: 0o600 });
  } catch (_) {
    throw stateError(STATE_WRITE_FAILED, 'Experimental feature state could not be saved.');
  }
  return state;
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
  isExactState,
  readExperimentalFeatures,
  writeExperimentalFeatures,
  createExperimentalFeaturesService
};
