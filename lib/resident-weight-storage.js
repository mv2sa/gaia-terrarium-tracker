'use strict';

const {
  createResidentCareStorage,
  readCareFile,
  LEDGER_READ_LIMIT,
  PREFERENCE_LIMIT
} = require('./resident-care-storage');

function readWeightFile(fs, file, limit = LEDGER_READ_LIMIT) {
  return readCareFile(fs, file, limit, 'WEIGHT');
}

function createResidentWeightStorage({ fs, path, writePreference }) {
  return createResidentCareStorage({
    fs,
    path,
    writePreference,
    ledgerFilename: 'resident-weights.jsonl',
    preferenceFilename: 'resident-weight-preferences.json',
    prefix: 'WEIGHT'
  });
}

module.exports = { createResidentWeightStorage, readWeightFile, PREFERENCE_LIMIT };
