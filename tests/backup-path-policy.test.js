'use strict';

const {
  BACKUP_ONLY_ROOT_REASONS,
  isReservedOperationalRootName,
  rootExclusionReason
} = require('../lib/backup-path-policy');

describe('backup-path-policy', () => {
  test('exports BACKUP_ONLY_ROOT_REASONS map', () => {
    expect(BACKUP_ONLY_ROOT_REASONS.get('staging_photos')).toBe('staging-photos');
    expect(BACKUP_ONLY_ROOT_REASONS.get('misc')).toBe('misc-root');
    expect(BACKUP_ONLY_ROOT_REASONS.get('observations')).toBe('legacy-root-observations');
    expect(BACKUP_ONLY_ROOT_REASONS.get('diagnoses')).toBe('legacy-root-diagnoses');
  });

  test('isReservedOperationalRootName detects reserved root names', () => {
    expect(isReservedOperationalRootName('scripts')).toBe(true);
    expect(isReservedOperationalRootName('staging_photos')).toBe(true);
    expect(isReservedOperationalRootName('tmp')).toBe(true);
    expect(isReservedOperationalRootName('.git')).toBe(true);
    expect(isReservedOperationalRootName('desert-01')).toBe(false);
    expect(isReservedOperationalRootName(null)).toBe(false);
    expect(isReservedOperationalRootName('')).toBe(false);
    expect(isReservedOperationalRootName()).toBe(false);
  });

  test('rootExclusionReason returns correct reasons', () => {
    expect(rootExclusionReason('scripts')).toBe('operational-scripts');
    expect(rootExclusionReason('misc')).toBe('misc-root');
    expect(rootExclusionReason('temp')).toBe('temporary-root');
    expect(rootExclusionReason('.hidden')).toBe('hidden-operational-root');
    expect(rootExclusionReason('unknown-dir', true)).toBe('not-listed-in-terrariums-json');
    expect(rootExclusionReason('root-file.txt', false)).toBe('root-file-not-in-backup-scope');
    expect(rootExclusionReason(null, false)).toBe('root-file-not-in-backup-scope');
    expect(rootExclusionReason()).toBe('root-file-not-in-backup-scope');
  });
});
