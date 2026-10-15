'use strict';

// Fixed weight preference replacement adapter wrapper. Reuses the existing
// family-neutral atomic replacement implementation from pilot-length-preference-fs-adapter,
// parameterized for resident-weight-preferences.json and native weight document validation.

const path = require('path');
const { validateResidentWeightPreferences } = require('../../../lib/resident-weight-values');
const {
  createLengthPreferenceFsAdapter,
  PREFERENCE_LIMIT
} = require('./pilot-length-preference-fs-adapter');

const TARGET_FILENAME = 'resident-weight-preferences.json';

function preferenceMismatch(reason, detail) {
  const suffix = detail === undefined ? '' : ` (${detail})`;
  const err = new Error(`WEIGHT_UNIT_PREFERENCE_ALLOCATION_MISMATCH: ${reason}${suffix}`);
  err.code = 'WEIGHT_UNIT_PREFERENCE_ALLOCATION_MISMATCH';
  err.reason = reason;
  return err;
}

function translateError(err) {
  if (err && err.code === 'LENGTH_PREFERENCE_ALLOCATION_MISMATCH') {
    const next = new Error(err.message.replace('LENGTH_PREFERENCE_ALLOCATION_MISMATCH', 'WEIGHT_UNIT_PREFERENCE_ALLOCATION_MISMATCH'));
    next.code = 'WEIGHT_UNIT_PREFERENCE_ALLOCATION_MISMATCH';
    next.reason = err.reason;
    if (err.replacementVisible) next.replacementVisible = true;
    return next;
  }
  return err;
}

function createWeightPreferenceFsAdapter(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('createWeightPreferenceFsAdapter requires an options object');
  }
  if (path.basename(options.sourcePath || '') !== TARGET_FILENAME) {
    throw preferenceMismatch('TARGET_FILENAME_UNSUPPORTED', path.basename(options.sourcePath || ''));
  }

  const originalPrepared = options.onPrepared;
  const wrappedOptions = {
    ...options,
    onPrepared(descriptor) {
      if (descriptor && descriptor.bytes) {
        let doc;
        try {
          doc = JSON.parse(descriptor.bytes.toString('utf8'));
        } catch (_) {
          throw preferenceMismatch('MALFORMED_JSON');
        }
        if (!validateResidentWeightPreferences(doc)) {
          throw preferenceMismatch('INVALID_WEIGHT_PREFERENCES_DOCUMENT');
        }
      }
      if (typeof originalPrepared === 'function') {
        return originalPrepared(descriptor);
      }
    }
  };

  let adapter;
  try {
    adapter = createLengthPreferenceFsAdapter(wrappedOptions);
  } catch (err) {
    throw translateError(err);
  }

  const facade = {};
  facade.constants = adapter.constants;

  for (const key of Object.getOwnPropertyNames(adapter)) {
    if (key === 'promises') continue;
    const desc = Object.getOwnPropertyDescriptor(adapter, key);
    if (desc && typeof desc.value === 'function') {
      facade[key] = function(...args) {
        try {
          return desc.value.apply(adapter, args);
        } catch (err) {
          throw translateError(err);
        }
      };
    }
  }

  Object.defineProperty(facade, 'promises', {
    enumerable: false,
    get() {
      try {
        return adapter.promises;
      } catch (err) {
        throw translateError(err);
      }
    }
  });

  facade.runAnchored = function runAnchored(work) {
    try {
      const res = adapter.runAnchored(work);
      if (res && typeof res.then === 'function') {
        return res.catch(err => {
          throw translateError(err);
        });
      }
      return res;
    } catch (err) {
      throw translateError(err);
    }
  };

  return Object.freeze(facade);
}

module.exports = {
  createWeightPreferenceFsAdapter,
  preferenceMismatch,
  PREFERENCE_LIMIT,
  TARGET_FILENAME
};
