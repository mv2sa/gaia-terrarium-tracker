'use strict';

const { OPERATIONAL_ROOT_REASONS } = require('./source-ownership');

const BACKUP_ONLY_ROOT_REASONS = new Map([
  ['staging_photos', 'staging-photos'],
  ['misc', 'misc-root'],
  ['observations', 'legacy-root-observations'],
  ['diagnoses', 'legacy-root-diagnoses']
]);

function isReservedOperationalRootName(name = '') {
  const value = String(name || '');
  const key = value.toLowerCase();
  return OPERATIONAL_ROOT_REASONS.has(key) ||
    BACKUP_ONLY_ROOT_REASONS.has(key) ||
    /^(?:tmp|temp|\.tmp|\.temp)$/i.test(value) ||
    value.startsWith('.');
}

function rootExclusionReason(name = '', isDirectory = false) {
  const value = String(name || '');
  const key = value.toLowerCase();
  if (OPERATIONAL_ROOT_REASONS.has(key)) return OPERATIONAL_ROOT_REASONS.get(key);
  if (BACKUP_ONLY_ROOT_REASONS.has(key)) return BACKUP_ONLY_ROOT_REASONS.get(key);
  if (/^(?:tmp|temp|\.tmp|\.temp)$/i.test(value)) return 'temporary-root';
  if (value.startsWith('.')) return 'hidden-operational-root';
  if (isDirectory) return 'not-listed-in-terrariums-json';
  return 'root-file-not-in-backup-scope';
}

module.exports = {
  BACKUP_ONLY_ROOT_REASONS,
  isReservedOperationalRootName,
  rootExclusionReason
};
