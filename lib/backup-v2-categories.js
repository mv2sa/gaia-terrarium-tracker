'use strict';

const path = require('path');
const { isAuthProtectedPath, isMisplacedSecretPath } = require('./auth-data-protection');
const { operationalDataPathReason } = require('./source-ownership');
const { isReservedOperationalRootName, rootExclusionReason } = require('./backup-path-policy');

const CATEGORY_IDS = Object.freeze([
  'core',
  'observations',
  'reports',
  'uploads',
  'sensor_cache',
  'sensor_authority'
]);

const AVAILABLE_CATEGORY_IDS = Object.freeze([
  'core',
  'observations',
  'reports',
  'uploads',
  'sensor_cache'
]);

const REPORT_OBSERVATION_REGEX = /^(?:\d{4}-\d{2}-\d{2}(?:-(?:daily|weekly))?|\d{4}-\d{2}-monthly|\d{4}-Q[1-4]-quarterly|\d{4}-yearly)-report\.json$/;
const DIAGNOSTIC_TIMESTAMP_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.json$/;
const DAILY_OBSERVATION_REGEX = /^\d{4}-\d{2}-\d{2}-observations\.jsonl$/;
const DAILY_SENSORS_REGEX = /^\d{4}-\d{2}-\d{2}-sensors\.jsonl$/;

const RESIDENT_CARE_FILENAMES = new Set([
  'resident-weights.jsonl',
  'resident-weight-preferences.json',
  'resident-lengths.jsonl',
  'resident-length-preferences.json'
]);

const BASELINE_FILENAMES = new Set([
  'enclosure_baseline.json',
  'enclosure_baseline.txt',
  'enclosure_baseline.txt.regeneration-required'
]);

function isSafeNotesPath(relPath) {
  if (typeof relPath !== 'string' || relPath.length === 0) {
    return false;
  }
  if (relPath.includes('\0') || relPath.includes('\\')) {
    return false;
  }
  if (path.isAbsolute(relPath) || relPath.startsWith('/') || relPath.endsWith('/')) {
    return false;
  }
  if (relPath.startsWith(' ') || relPath.endsWith(' ')) {
    return false;
  }
  if (/^[A-Za-z]:/.test(relPath)) {
    return false;
  }
  const parts = relPath.split('/');
  for (const p of parts) {
    if (p === '' || p === '.' || p === '..' || p === '.git') {
      return false;
    }
  }
  return true;
}

function normalizeNotesPath(relPath) {
  if (!isSafeNotesPath(relPath)) {
    throw new Error(`Unsafe or invalid notes path: ${relPath}`);
  }
  return relPath;
}

function classifyNotesPath(relPath, { registry = {}, selectedIds = [] } = {}) {
  const normalized = normalizeNotesPath(relPath);
  const parts = normalized.split('/');

  // 1. Auth data protection check runs first
  if (parts[0].toLowerCase() === 'auth') {
    return { kind: 'excluded', reason: 'auth-protected-paths', itemize: false };
  }
  const fakeNotesDir = '/notes';
  if (isAuthProtectedPath(fakeNotesDir, path.resolve(fakeNotesDir, normalized))) {
    return { kind: 'excluded', reason: 'auth-protected-paths', itemize: false };
  }

  // 2. Operational source ownership and root policy checks
  const opReason = operationalDataPathReason(normalized);
  if (opReason) {
    return { kind: 'excluded', reason: opReason, itemize: false };
  }

  if (isReservedOperationalRootName(parts[0])) {
    return { kind: 'excluded', reason: rootExclusionReason(parts[0], parts.length > 1), itemize: false };
  }

  if (normalized === 'terrariums.json.publication-journal') {
    return { kind: 'excluded', reason: 'operational-data', itemize: false };
  }

  // 3. Global root files: only terrariums.json is eligible; arbitrary global root files are excluded
  if (parts.length === 1) {
    if (normalized === 'terrariums.json') {
      return { kind: 'file', terrariumId: null, category: 'core' };
    }
    return { kind: 'excluded', reason: 'root-file-not-in-backup-scope', itemize: false };
  }

  // 4. Registry and terrarium matching
  const registeredTerrariums = Array.isArray(registry?.terrariums) ? registry.terrariums : [];
  const registeredIds = new Set(registeredTerrariums.map(t => t && t.id).filter(Boolean));
  const selectedSet = selectedIds instanceof Set ? selectedIds : new Set(Array.isArray(selectedIds) ? selectedIds : []);

  const tid = parts[0];
  if (!registeredIds.has(tid)) {
    // Unregistered root directory: admissible via existing reasons (itemized)
    return { kind: 'excluded', reason: 'not-listed-in-terrariums-json', itemize: true };
  }

  if (!selectedSet.has(tid)) {
    // Unselected registered terrarium root: privacy rule -> aggregate count only, do not itemize
    return { kind: 'excluded', reason: 'terrarium-not-selected', itemize: false };
  }

  // 5. Categorize within selected terrarium
  const subParts = parts.slice(1);
  if (isMisplacedSecretPath(subParts)) {
    return { kind: 'excluded', reason: 'auth-protected-paths', itemize: false };
  }
  const section = subParts[0];

  // Observations: daily jsonl
  if (section === 'observations' && subParts.length === 2 && DAILY_OBSERVATION_REGEX.test(subParts[1])) {
    return { kind: 'file', terrariumId: tid, category: 'observations' };
  }

  // Reports: historical observation reports or timestamp diagnostics
  if (section === 'observations' && subParts.length === 2 && REPORT_OBSERVATION_REGEX.test(subParts[1])) {
    return { kind: 'file', terrariumId: tid, category: 'reports' };
  }
  if (section === 'diagnostics' && subParts.length === 2 && DIAGNOSTIC_TIMESTAMP_REGEX.test(subParts[1])) {
    return { kind: 'file', terrariumId: tid, category: 'reports' };
  }

  // Uploads: photos/**
  if (section === 'photos') {
    return { kind: 'file', terrariumId: tid, category: 'uploads' };
  }

  // Sensor cache: match ONLY frozen daily file pattern
  if (section === 'sensors' && subParts.length === 2 && DAILY_SENSORS_REGEX.test(subParts[1])) {
    return { kind: 'file', terrariumId: tid, category: 'sensor_cache' };
  }

  // Core: baseline, config, care, residents, branding
  if (subParts.length === 1 && (BASELINE_FILENAMES.has(section) || section === 'config.json' || section === 'icon.png')) {
    return { kind: 'file', terrariumId: tid, category: 'core' };
  }
  if (section === 'care' && subParts.length === 2 && RESIDENT_CARE_FILENAMES.has(subParts[1])) {
    return { kind: 'file', terrariumId: tid, category: 'core' };
  }
  if (section === 'residents' || section === 'brand' || section === 'branding') {
    return { kind: 'file', terrariumId: tid, category: 'core' };
  }

  // Otherwise eligible unknown path under selected registered terrarium stays core with class 'unclassified'
  return { kind: 'file', terrariumId: tid, category: 'core', class: 'unclassified' };
}

module.exports = {
  CATEGORY_IDS,
  AVAILABLE_CATEGORY_IDS,
  REPORT_OBSERVATION_REGEX,
  DIAGNOSTIC_TIMESTAMP_REGEX,
  DAILY_OBSERVATION_REGEX,
  DAILY_SENSORS_REGEX,
  RESIDENT_CARE_FILENAMES,
  BASELINE_FILENAMES,
  isSafeNotesPath,
  normalizeNotesPath,
  classifyNotesPath
};
