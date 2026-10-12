'use strict';

const path = require('path');
const {
  readCareFileAnchored,
  appendCareFileAnchored,
  writePreferenceAnchored,
  LEDGER_READ_LIMIT,
  LEDGER_APPEND_LIMIT,
  PREFERENCE_LIMIT
} = require('./resident-care-anchor');

function readCareFile(fs, file, limit = LEDGER_READ_LIMIT, prefix = 'CARE') {
  const dir = path.dirname(file);
  const root = path.dirname(dir);
  const seg = path.basename(dir);
  const leaf = path.basename(file);
  const bytes = readCareFileAnchored(fs, path, root, [seg], leaf, limit, prefix);
  if (bytes === null) {
    throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
  }
  return bytes;
}

function createResidentCareStorage({ fs, path: pathImpl = path, writePreference, ledgerFilename, preferenceFilename, prefix = 'CARE' }) {
  function read(p, name) {
    const bytes = readCareFileAnchored(
      fs,
      pathImpl,
      p.notesDir,
      ['care'],
      name,
      name === ledgerFilename ? LEDGER_READ_LIMIT : PREFERENCE_LIMIT,
      prefix
    );
    return bytes === null ? Buffer.alloc(0) : bytes;
  }

  function append(p, bytes, event) {
    appendCareFileAnchored(
      fs,
      pathImpl,
      p.notesDir,
      ['care'],
      ledgerFilename,
      bytes,
      event,
      prefix
    );
  }

  function preference(p, value) {
    writePreferenceAnchored(
      fs,
      pathImpl,
      p.notesDir,
      ['care'],
      preferenceFilename,
      value,
      writePreference,
      prefix
    );
  }

  return { read, append, preference };
}

module.exports = {
  createResidentCareStorage,
  readCareFile,
  LEDGER_READ_LIMIT,
  LEDGER_APPEND_LIMIT,
  PREFERENCE_LIMIT
};
