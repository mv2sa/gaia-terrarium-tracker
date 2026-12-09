import { describe, expect, it } from 'vitest';
import { describeRestoreError, RESTORE_ERROR_CATALOG, RESTORE_PHASE_COPY } from '../../public/app/features/backup-restore/restore-copy.js';

describe('restore copy', () => {
  it.each([
    ['RESTORE_AUTHENTICATION_FAILED', 'wrong-key'], ['RESTORE_PASSPHRASE_REQUIRED', 'material-required'],
    ['UNSUPPORTED_MANIFEST', 'unsupported-version'], ['CHECKSUM_MISMATCH', 'corrupted-archive'],
    ['RESTORE_CONFLICT', 'conflict'], ['RESTORE_DISK_FULL', 'disk-full'],
    ['RESTORE_APPLY_INTERRUPTED', 'interrupted'], ['LIMIT_FILE_SIZE', 'limit'],
    ['BACKUP_KEY_CONFIRMATION_FAILED', 'auth'], ['BACKUP_KEY_CONFIRM_RATE_LIMITED', 'rate-limit']
  ])('classifies %s', (code, kind) => {
    expect(describeRestoreError({ status: 400 }, { code }).kind).toBe(kind);
    expect(Object.isFrozen(RESTORE_ERROR_CATALOG[code])).toBe(true);
  });
  it('explains lost keys and rejects path and stack details', () => {
    expect(RESTORE_ERROR_CATALOG.RESTORE_AUTHENTICATION_FAILED.message).toContain('There is no backdoor recovery');
    const result = describeRestoreError({ status: 409 }, { code: 'RESTORE_CONFLICT', error: '/private/stack',
      details: { terrarium_conflicts: ['tank', '/private/notes', '../secret', 'C:\\secret'], file_conflicts: ['notes/private.json'] } });
    expect(result.details.terrarium_conflicts).toEqual(['tank']);
    expect(JSON.stringify(result)).not.toContain('/private');
    expect(result.details.file_conflict_count).toBe(1);
    expect(JSON.stringify(result)).not.toContain('notes/private.json');
    expect(describeRestoreError({ status: 409 }, { code: 'RESTORE_ROLE_CONFLICT', terrarium_id: 'fern' }).details)
      .toMatchObject({ role_conflict: true, role_conflict_terrarium: 'fern' });
  });
  it('provides each phase', () => {
    for (const phase of ['idle', 'uploading', 'validating', 'previewed', 'confirming', 'applying', 'finishing', 'interrupted', 'completion-pending', 'applied', 'error']) {
      expect(RESTORE_PHASE_COPY[phase]).toBeTruthy();
    }
  });
});
