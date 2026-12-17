'use strict';

const { sha256Hex } = require('./archive-helper');
const { readWeightEvents, projectResidentWeights } = require('./resident-weight-ledger');
const { readLengthEvents, projectResidentLengths } = require('./resident-length-ledger');
const { readCareFileAnchored } = require('./resident-care-anchor');
const { PREFERENCE_LIMIT } = require('./resident-care-storage');
const { measurementError } = require('./resident-measurement-core');
const { validateResidentWeightPreferences } = require('./resident-weight-values');
const { validateResidentLengthPreferences } = require('./resident-length-values');
const path = require('path');

const RESIDENT_CARE_NAMES = Object.freeze([
  'resident-weights.jsonl',
  'resident-weight-preferences.json',
  'resident-lengths.jsonl',
  'resident-length-preferences.json'
]);

const baselineTerrarium = name => /^notes\/([^/]+)\/enclosure_baseline\.json$/.exec(name)?.[1];

function residentCareTerrarium(manifestPath) {
  const match = /^notes\/([^/]+)\/care\/(resident-weights\.jsonl|resident-weight-preferences\.json|resident-lengths\.jsonl|resident-length-preferences\.json)$/.exec(manifestPath);
  return match ? match[1] : null;
}

const CARE_KINDS = Object.freeze({
  weight: {
    kind: 'weight',
    ledgerFilename: 'resident-weights.jsonl',
    prefFilename: 'resident-weight-preferences.json',
    retainedSnapshotKey: 'retained_weight_snapshot',
    readEvents: (bytes, opts) => readWeightEvents(bytes, opts),
    project: (events, terrariumId, residentId) => projectResidentWeights(events, terrariumId, residentId),
    validatePref: value => validateResidentWeightPreferences(value),
    errorPrefix: 'WEIGHT',
    restoreInvalidCode: 'RESTORE_WEIGHT_INVALID',
    restoreVersionCode: 'RESTORE_WEIGHT_VERSION_UNSUPPORTED'
  },
  length: {
    kind: 'length',
    ledgerFilename: 'resident-lengths.jsonl',
    prefFilename: 'resident-length-preferences.json',
    retainedSnapshotKey: 'retained_length_snapshot',
    readEvents: (bytes, opts) => readLengthEvents(bytes, opts),
    project: (events, terrariumId, residentId) => projectResidentLengths(events, terrariumId, residentId),
    validatePref: value => validateResidentLengthPreferences(value),
    errorPrefix: 'LENGTH',
    restoreInvalidCode: 'RESTORE_LENGTH_INVALID',
    restoreVersionCode: 'RESTORE_LENGTH_VERSION_UNSUPPORTED'
  }
});

const ledgerPathForKind = (id, kind) => `notes/${id}/care/${CARE_KINDS[kind].ledgerFilename}`;

function validateRestorePreferences(bytes, kind = 'weight') {
  if (!bytes || !bytes.length) return;
  const kindConfig = CARE_KINDS[kind];
  if (Buffer.byteLength(bytes) > PREFERENCE_LIMIT) {
    throw Object.assign(new Error(kindConfig.restoreInvalidCode), {
      code: kindConfig.restoreInvalidCode,
      status: 409,
      filesWritten: [],
      legacyPathCorrections: []
    });
  }
  let value;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch (_) {
    throw Object.assign(new Error(kindConfig.restoreInvalidCode), {
      code: kindConfig.restoreInvalidCode,
      status: 409,
      filesWritten: [],
      legacyPathCorrections: []
    });
  }
  if (!kindConfig.validatePref(value)) {
    throw Object.assign(new Error(kindConfig.restoreInvalidCode), {
      code: kindConfig.restoreInvalidCode,
      status: 409,
      filesWritten: [],
      legacyPathCorrections: []
    });
  }
}

function validateRestoreCareLedger(bytes, id, baseline, kind) {
  const kindConfig = CARE_KINDS[kind];
  try {
    const { events } = kindConfig.readEvents(bytes, kind === 'weight' ? { rejectLegacy: true } : {});
    kindConfig.project(events, id, null);
    if (!events.length) return;
    const value = JSON.parse(baseline);
    const residents = value.residents || [value.resident];
    if (events.some(event => !residents.some(resident => resident?.id === event.resident_id))) {
      throw new Error('orphan');
    }
  } catch (error) {
    const code = (error.code === `${kindConfig.errorPrefix}_LEDGER_VERSION_UNSUPPORTED` || error.code === kindConfig.restoreVersionCode)
      ? kindConfig.restoreVersionCode
      : kindConfig.restoreInvalidCode;
    throw Object.assign(new Error(code), {
      code,
      status: 409,
      filesWritten: [],
      legacyPathCorrections: []
    });
  }
}

function safeCareBytes(fs, target) {
  const directory = path.dirname(target);
  const careDirName = path.basename(directory);
  const base = path.basename(target);
  const isLength = base === 'resident-lengths.jsonl' || base === 'resident-length-preferences.json';
  const isWeight = base === 'resident-weights.jsonl' || base === 'resident-weight-preferences.json';
  const prefix = isLength ? 'LENGTH' : 'WEIGHT';
  if (careDirName !== 'care' || (!isLength && !isWeight) || !RESIDENT_CARE_NAMES.includes(base)) {
    throw measurementError(prefix, 'PATH_UNSAFE', 503);
  }
  const root = path.dirname(directory);
  const bytes = readCareFileAnchored(fs, path, root, ['care'], base, 50 * 1024 * 1024, prefix);
  if (bytes === null) {
    throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
  }
  return bytes;
}

function currentBytes(fs, target) {
  try {
    const base = path.basename(target);
    return RESIDENT_CARE_NAMES.includes(base) ? safeCareBytes(fs, target) : fs.readFileSync(target);
  } catch (error) {
    if (error.code === 'ENOENT') return Buffer.alloc(0);
    throw error;
  }
}

function careSnapshot(fs, targetPath) {
  try {
    return { exists: true, sha256: sha256Hex(safeCareBytes(fs, targetPath)) };
  } catch (error) {
    if (error.code === 'ENOENT') return { exists: false, sha256: null };
    throw error;
  }
}

function retainedCareSnapshots(fs, notesDir, manifestPath, fileTargetPath) {
  const id = baselineTerrarium(manifestPath);
  if (!id) return undefined;
  return {
    retained_weight_snapshot: careSnapshot(fs, fileTargetPath(notesDir, ledgerPathForKind(id, 'weight'))),
    retained_length_snapshot: careSnapshot(fs, fileTargetPath(notesDir, ledgerPathForKind(id, 'length')))
  };
}

function careSnapshots(files) {
  const result = {};
  for (const file of files) {
    const id = baselineTerrarium(file.path);
    if (id) {
      if (file.retained_weight_snapshot !== undefined) {
        result[ledgerPathForKind(id, 'weight')] = file.retained_weight_snapshot;
      }
      if (file.retained_length_snapshot !== undefined) {
        result[ledgerPathForKind(id, 'length')] = file.retained_length_snapshot;
      }
    }
    if (file.care_file_snapshot !== undefined) {
      result[file.path] = file.care_file_snapshot;
    }
  }
  return result;
}

function assertCarePreimages({ fs, files, notesDir, fileTargetPath, snapshots, baselineLocksHeld, resumedPaths = new Set(), preparedPlan }) {
  const conflicts = [];
  const writtenPaths = new Set(files.map(file => file.path));
  const retained = [];
  for (const file of files) {
    const id = baselineTerrarium(file.path);
    if (id) {
      const weightLedger = ledgerPathForKind(id, 'weight');
      if (!writtenPaths.has(weightLedger)) retained.push({ path: weightLedger, retained: true });
      const lengthLedger = ledgerPathForKind(id, 'length');
      if (!writtenPaths.has(lengthLedger)) retained.push({ path: lengthLedger, retained: true });
    }
  }
  for (const file of [...files, ...retained]) {
    const id = residentCareTerrarium(file.path);
    if (!id) continue;
    const expected = snapshots?.[file.path];
    const actual = careSnapshot(fs, fileTargetPath(notesDir, file.path));
    if (file.retained && !actual.exists && (!expected || expected.exists === false)) continue;
    const resumed = resumedPaths.has(file.path);
    const matches = resumed
      ? actual.exists && actual.sha256 === sha256Hex(preparedPlan.entries[file.path].buffer)
      : expected && typeof expected.exists === 'boolean' && actual.exists === expected.exists && actual.sha256 === expected.sha256;
    if (!baselineLocksHeld.has(id) || !matches) conflicts.push(file.path);
  }
  if (conflicts.length) {
    throw Object.assign(new Error('Resident care files changed since preview or lack locked preview authorization.'), {
      code: 'RESTORE_CONFLICT',
      status: 409,
      fileConflicts: conflicts,
      filesWritten: [],
      legacyPathCorrections: []
    });
  }
}

async function validateCareRestorePlan({ fs, files, readIncoming, notesDir, fileTargetPath }) {
  for (const file of files) {
    if (file.path.endsWith('/resident-weight-preferences.json') && residentCareTerrarium(file.path)) {
      validateRestorePreferences(await readIncoming(file.path), 'weight');
    }
    if (file.path.endsWith('/resident-length-preferences.json') && residentCareTerrarium(file.path)) {
      validateRestorePreferences(await readIncoming(file.path), 'length');
    }
  }
  const paths = new Set(files.map(file => file.path));
  const read = name => paths.has(name) ? readIncoming(name) : currentBytes(fs, fileTargetPath(notesDir, name));

  for (const kind of ['weight', 'length']) {
    const kindConfig = CARE_KINDS[kind];
    const kindIds = new Set(files.map(file => {
      const bId = baselineTerrarium(file.path);
      if (bId) return bId;
      const cId = residentCareTerrarium(file.path);
      if (cId && file.path.endsWith(`/${kindConfig.ledgerFilename}`)) return cId;
      return null;
    }).filter(Boolean));

    for (const id of kindIds) {
      const ledgerFile = ledgerPathForKind(id, kind);
      const bytes = await read(ledgerFile);
      if (!bytes.length) continue;
      const baselineBytes = await read(`notes/${id}/enclosure_baseline.json`);
      validateRestoreCareLedger(bytes, id, baselineBytes, kind);
    }
  }
}

function isCareRestoreValidationError(error) {
  return typeof error?.code === 'string' && /^RESTORE_(WEIGHT|LENGTH)_/.test(error.code);
}

module.exports = {
  RESIDENT_CARE_NAMES,
  residentCareTerrarium,
  safeCareBytes,
  careSnapshot,
  careSnapshots,
  assertCarePreimages,
  validateCareRestorePlan,
  retainedCareSnapshots,
  isCareRestoreValidationError,
  validateRestorePreferences,
  validateRestoreCareLedger
};
