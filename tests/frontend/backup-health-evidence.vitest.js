import { describe, expect, it } from 'vitest';
import { renderBackupHealthDashboard } from '../../public/app/features/backup-restore/health-view.js';
import { validateBackupHealthPayload } from '../../public/app/features/backup-restore/health-contract.js';

function makeBaseHealth(overrides = {}) {
  const base = {
    health_version: 1,
    generated_at: '2026-12-10T06:45:00.000Z',
    schedule: {
      schedule_enabled: false,
      state: 'disabled',
      history_visibility: 'not_inspected_when_disabled',
      code: null,
      encryption_mode: null,
      cadence: null,
      timezone: null,
      restore_fenced: false,
      freshness_policy: 'informational_only_c01_undecided',
      next_due_day: null,
      missed_run_pending: false,
      rpo_age_seconds: null,
      active_run: null,
      latest_verified_cycle: null,
      retry_state: null,
      reconciliation_latched: null,
      last_attempt: null,
      recent_runs_count: 0,
      specialized_authorities_excluded: ['protected_resident_profile', 'keeper_continuity']
    },
    camera_repository: {
      configured: true,
      source: 'standalone_config',
      state: 'ok',
      code: null,
      checked_at: '2026-12-10T06:44:00.000Z',
      inspection_scope: 'published_points_metadata_and_allocation',
      counts_as_complete_recovery_point: false,
      observed: {
        verified_point_count: 0,
        latest_point: null,
        rpo_age_seconds: null,
        corrupt_point_count: 0,
        incomplete_publication_count: 0,
        pending_dir_count: 0,
        allocated_bytes: '0',
        unique_inodes: 0,
        bitrot_scrub_note: 'Recorded metadata only.'
      },
      previous_observed: null
    },
    storage: {
      measurement_unit: 'source_logical_bytes',
      allocation_note: 'logical_file_sizes_not_archive_or_hardlink_allocated_bytes',
      status: 'partial',
      measured_at: '2026-12-10T06:45:00.000Z',
      truncated: false,
      registry_status: 'ok',
      terrarium_count: 1,
      categories: [
        { id: 'care_records', status: 'empty', logical_bytes: '0', file_count: 0, attribution_note: 'whole_mixed_observation_files_and_enclosure_records', omitted_entries: 0, reason: null, sub_breakdown: [] },
        { id: 'media_uploads', status: 'unavailable', logical_bytes: null, file_count: null, attribution_note: 'uploaded_and_reference_media_in_notes_root', omitted_entries: 0, reason: 'stat_failed', sub_breakdown: [] },
        { id: 'media_raw_camera', status: 'missing', logical_bytes: '0', file_count: 0, attribution_note: 'raw_camera_frames_only_generated_timelapses_excluded', omitted_entries: 0, reason: 'root_missing', sub_breakdown: [] },
        { id: 'sensor_cache', status: 'empty', logical_bytes: '0', file_count: 0, attribution_note: 'local_sensor_cache_not_canonical_db', omitted_entries: 0, reason: null, sub_breakdown: [] },
        { id: 'database_files', status: 'missing', logical_bytes: '0', file_count: 0, attribution_note: 'canonical_sensor_db_and_sidecars_lstat_only_no_db_open', omitted_entries: 0, reason: 'sensor_authority_disabled', sub_breakdown: [] }
      ],
      pools: [
        {
          pool_id: 'pool-down',
          filesystem_identity: { verified: false, dev: '1' },
          status: 'unavailable',
          available_bytes: null,
          process_identity: 'non_root',
          capacity_readings: 'unavailable',
          provisional: false,
          provisional_members_excluded: false,
          roles: ['notes'],
          reason: 'root_admission_refused'
        }
      ],
      headroom_note: 'point_in_time_per_pool_not_summed_no_quota_or_completion_guarantee'
    }
  };
  return validateBackupHealthPayload({
    health: {
      ...base,
      ...overrides,
      schedule: { ...base.schedule, ...(overrides.schedule || {}) },
      camera_repository: { ...base.camera_repository, ...(overrides.camera_repository || {}) },
      storage: { ...base.storage, ...(overrides.storage || {}) }
    }
  });
}

describe('Backup health evidence and disclosures', () => {
  it('distinguishes empty, unavailable, and unverified storage/camera states in health-view', () => {
    const container = document.createElement('div');
    renderBackupHealthDashboard(document, container, makeBaseHealth());
    const text = container.textContent;

    // Empty camera repo (0 verified points) must NOT show 'Verified points' badge
    const cameraPanel = container.querySelector('section[aria-label="Raw camera repository"]');
    expect(cameraPanel.querySelector('.setup-check-badge').textContent).not.toBe('Verified points');

    // Unavailable / empty-total storage rows must NOT render misleading 0% <progress> bars
    expect(container.querySelectorAll('progress.backup-health-bar')).toHaveLength(0);

    // Unavailable pool must NOT render 'Unavailable available' or 'Verified device' when verified: false
    const headroom = container.querySelector('section[aria-label="Filesystem headroom"]');
    expect(headroom.textContent).not.toContain('Unavailable available');
    expect(headroom.textContent).toContain('Free space unavailable');
    expect(headroom.textContent).not.toContain('Verified device');
    expect(text).not.toContain('\u2014');

    // Divergent pool with numeric bytes reports divergent readings honestly
    const divergentHealth = makeBaseHealth({
      storage: {
        ...makeBaseHealth().storage,
        pools: [{
          pool_id: 'pool-div',
          filesystem_identity: 'verified_common_device',
          status: 'divergent',
          available_bytes: '10240',
          process_identity: 'non_root',
          capacity_readings: 'divergent',
          provisional: false,
          provisional_members_excluded: false,
          roles: ['notes'],
          reason: 'divergent_readings'
        }]
      }
    });
    renderBackupHealthDashboard(document, container, divergentHealth);
    expect(container.textContent).toContain('10 KiB (divergent readings)');
  });

  it('applies health-view copy decisions TB-54–59', () => {
    const container = document.createElement('div');
    renderBackupHealthDashboard(document, container, makeBaseHealth());
    const cards = container.querySelectorAll('.backup-health-card');
    expect(cards[0].textContent).toContain('History not inspected');
    expect(cards[0].textContent).not.toContain('Scheduling disabled');
    expect(cards[1].textContent).toContain('Scheduling is off');
    expect(cards[1].textContent).toContain('Manual backups and restores are still available.');
    expect(container.textContent).toContain('Uncompressed file sizes differ from archive sizes and disk space used.');
    expect(container.textContent).toContain('Free space is per pool, not a total, quota or guarantee of completion.');
    expect(container.textContent).toContain('Camera media only. This is not a complete Gaia backup.');

    // TB-57: disabled database shows disabled note, with lstat inspection detail moved into a separate disclosure
    const dbRow = [...container.querySelectorAll('.backup-health-storage-row')].find(row => row.textContent.includes('Database files'));
    expect(dbRow.querySelector('.backup-health-row-note').textContent.trim()).toBe('Canonical sensor database is disabled.');
    const dbDetails = dbRow.querySelector('details');
    expect(dbDetails).not.toBeNull();
    expect(dbDetails.open).toBe(false);
    expect(dbDetails.textContent).toMatch(/lstat/i);
  });
});
