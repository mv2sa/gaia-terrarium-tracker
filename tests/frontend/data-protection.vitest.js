import { describe, expect, it } from 'vitest';
import {
  formatBackupExportJobSummary,
  formatRestorePreviewSummary,
  sanitizeBackupDisplayPath
} from '../../public/app/features/data-protection.js';

describe('features/data-protection', () => {
  it('formats restore preview data into a keeper-readable summary', () => {
    const summary = formatRestorePreviewSummary({
      archive: { entries: 3, files: 2 },
      terrariums: [{ id: 'gaia', name: "Gaia's Cloud Forest", action: 'conflict' }],
      files: [{ action: 'replace_conflict' }, { action: 'write' }],
      auth_exclusions: ['notes/auth/local-auth.json'],
      room_reference: [{ name: 'Room Reference' }],
      legacy_path_candidates: [{ path: 'notes/gaia/observations/day.jsonl' }],
      restore_audit: {
        terrarium_count: 1,
        observation_count: 2,
        report_count: 1,
        uploaded_image_count: 1,
        sensor_history_day_count: 1,
        earliest_restored_date: '2026-06-20',
        latest_restored_date: '2026-06-21',
        view_latest_data_date: '2026-06-21'
      },
      checksum_verified: true
    });
    expect(summary).toContain("Gaia's Cloud Forest (conflict)");
    expect(summary).toContain('replace_conflict: 1');
    expect(summary).toContain('Auth/secret exclusions: notes/auth/local-auth.json');
    expect(summary).toContain('Restored data: 1 terrarium, 2 observations, 1 report, 1 uploaded image, 1 sensor-history day');
    expect(summary).toContain('View latest restored data (2026-06-21)');
    expect(summary).toContain('Explicit overwrite may replace conflicting files');
  });

  it('handles empty payloads', () => {
    expect(formatRestorePreviewSummary()).toContain('No restore preview run yet');
    expect(formatRestorePreviewSummary({})).toContain('none in manifest');
  });

  it('formats backup export progress without leaking private paths', () => {
    const summary = formatBackupExportJobSummary({
      status: 'running',
      phase: 'hashing',
      counts: { files_processed: 1, files_total: 2 },
      bytes: { processed: 512, total: 2048, archive: 0 },
      current_item: '/home/keeper/notes/private.txt',
      excluded_roots: [
        { root: 'setup-token.txt', reason: 'auth-safety-checklist-state' },
        { root: 'C:\\Users\\keeper\\secret.txt', reason: 'root-file-not-in-backup-scope' }
      ],
      elapsed_ms: 1250
    });

    expect(summary).toContain('Status: Running');
    expect(summary).toContain('Phase: hashing');
    expect(summary).toContain('Files: 1 / 2');
    expect(summary).toContain('Data: 512 B / 2 KB');
    expect(summary).toContain('setup-token.txt (auth-safety-checklist-state)');
    expect(summary).toContain('[redacted] (root-file-not-in-backup-scope)');
    expect(summary).not.toContain('/home/keeper');
    expect(summary).not.toContain('C:\\Users');
    expect(sanitizeBackupDisplayPath('../notes/private.txt')).toBe('[redacted]');
  });

  it('keeps failed backup export summaries actionable', () => {
    const summary = formatBackupExportJobSummary({
      status: 'failed',
      phase: 'failed',
      counts: { files_processed: 3, files_total: 4 },
      bytes: { processed: 1024, total: 2048, archive: 0 },
      excluded_roots: [],
      error: { message: 'Failed to create backup archive.' }
    });

    expect(summary).toContain('Backup export failed');
    expect(summary).toContain('Error: Failed to create backup archive.');
    expect(summary).toContain('Action: Try Download Backup again');
  });
});
