import { describe, expect, it } from 'vitest';
import {
  deriveKeyAlerts,
  formatDecimalBytes,
  formatDurationAge,
  validateBackupHealthPayload
} from '../../public/app/features/backup-restore/health-contract.js';
import { renderBackupHealthDashboard } from '../../public/app/features/backup-restore/health-view.js';

function makeHealthPayload(overrides = {}) {
  const base = {
    health_version: 1,
    generated_at: '2026-12-10T06:45:00.000Z',
    schedule: {
      schedule_enabled: true,
      state: 'ready',
      history_visibility: 'inspected',
      code: null,
      encryption_mode: 'plain',
      cadence: {
        kind: 'daily',
        hour: 3,
        minute: 30,
        app_phase_timeout_seconds: 1800,
        camera_phase_timeout_seconds: 3600
      },
      timezone: 'UTC',
      restore_fenced: false,
      freshness_policy: 'informational_only_c01_undecided',
      next_due_day: '2026-12-11',
      missed_run_pending: false,
      rpo_age_seconds: 11700,
      active_run: null,
      latest_verified_cycle: {
        cycle_id: '10000000-0000-4000-8000-000000000010',
        schedule_day: '2026-12-10',
        started_at: '2026-12-10T03:30:00.000Z',
        completed_at: '2026-12-10T03:35:00.000Z',
        cutoff: '2026-12-10T03:30:00.000Z',
        track1_cutoff: '2026-12-10T03:30:00.000Z',
        track2_cutoff: '2026-12-10T03:32:14.000Z',
        track_skew_seconds: 134,
        encryption: 'plain',
        app_capture_mode: 'full-selective-v2-dla',
        media_capture_mode: 'hardlink-incremental',
        specialized_authorities_excluded: ['protected_archived_resident_profiles', 'keeper_continuity'],
        independence: 'unverified',
        integrity_basis: 'Recorded publication receipts verified; does not prove a full historical-media readback scrub.',
        track1: {
          destination_id: 'canopy-reserve',
          archive_bytes: '44669337',
          generated_at: '2026-12-10T03:30:10.000Z',
          sensor_snapshot_time: '2026-12-10T03:29:55.000Z',
          verified_at: '2026-12-10T03:31:00.000Z',
          risk_condition: 'different-filesystem-unverified',
          independence: 'unverified'
        },
        track2: {
          run_id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          mode: 'incremental',
          files: 4210,
          point_logical_bytes: '3650722201',
          transferred_files: 48,
          transferred_bytes: '52428800',
          reused_files: 4162,
          inventory_iso: '2026-12-10T03:32:14.000Z',
          published_seq: 14
        }
      },
      retry_state: null,
      reconciliation_latched: null,
      last_attempt: {
        cycle_id: '10000000-0000-4000-8000-000000000010',
        schedule_day: '2026-12-10',
        trigger: 'scheduled',
        status: 'verified',
        started_at: '2026-12-10T03:30:00.000Z',
        ended_at: '2026-12-10T03:35:00.000Z',
        error_code: null,
        track1_status: 'verified',
        track1_error_code: null,
        track2_status: 'verified',
        track2_error_code: null
      },
      recent_runs_count: 14,
      specialized_authorities_excluded: ['protected_archived_resident_profiles', 'keeper_continuity']
    },
    camera_repository: {
      configured: true,
      source: 'schedule_config',
      state: 'ok',
      code: null,
      checked_at: '2026-12-10T06:44:00.000Z',
      inspection_scope: 'published_points_metadata_and_allocation',
      counts_as_complete_recovery_point: false,
      observed: {
        verified_point_count: 14,
        latest_point: {
          run_id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          mode: 'incremental',
          files: 4210,
          point_logical_bytes: '3650722201',
          inventory_iso: '2026-12-10T03:32:14.000Z',
          published_seq: 14
        },
        rpo_age_seconds: 11520,
        corrupt_point_count: 0,
        incomplete_publication_count: 0,
        pending_dir_count: 0,
        allocated_bytes: '12670153523',
        unique_inodes: 18420,
        bitrot_scrub_note: 'Publication metadata verified; does not prove a full historical-media readback scrub.'
      },
      previous_observed: null
    },
    storage: {
      measurement_unit: 'source_logical_bytes',
      allocation_note: 'Source logical bytes measure live files before compression and differ from archive bytes and hardlink-deduplicated camera repository allocated bytes.',
      status: 'complete',
      measured_at: '2026-12-10T06:45:00.000Z',
      truncated: false,
      registry_status: 'ok',
      terrarium_count: 2,
      categories: [
        {
          id: 'care_records',
          status: 'ok',
          logical_bytes: '13002342',
          file_count: 42,
          attribution_note: null,
          omitted_entries: 0,
          reason: null,
          sub_breakdown: [
            { id: 'observations', logical_bytes: '11324620', file_count: 36 },
            { id: 'resident_notes', logical_bytes: '1677722', file_count: 6 }
          ]
        },
        {
          id: 'media_uploads',
          status: 'ok',
          logical_bytes: '327155712',
          file_count: 186,
          attribution_note: null,
          omitted_entries: 0,
          reason: null,
          sub_breakdown: []
        },
        {
          id: 'media_raw_camera',
          status: 'ok',
          logical_bytes: '3650722201',
          file_count: 4210,
          attribution_note: null,
          omitted_entries: 0,
          reason: null,
          sub_breakdown: []
        },
        {
          id: 'sensor_cache',
          status: 'ok',
          logical_bytes: '67318579',
          file_count: 28,
          attribution_note: null,
          omitted_entries: 0,
          reason: null,
          sub_breakdown: []
        },
        {
          id: 'database_files',
          status: 'ok',
          logical_bytes: '26004684',
          file_count: 4,
          attribution_note: null,
          omitted_entries: 0,
          reason: null,
          sub_breakdown: [
            { id: 'main_db', logical_bytes: '22439526', file_count: 1 },
            { id: 'wal', logical_bytes: '3565158', file_count: 3 }
          ]
        }
      ],
      pools: [
        {
          pool_id: 'primary-data-pool',
          filesystem_identity: 'verified',
          status: 'available',
          available_bytes: '51754355916',
          process_identity: 'non_root',
          capacity_readings: [],
          provisional: false,
          provisional_members_excluded: false,
          roles: ['app_data', 'media_raw_camera'],
          reason: null
        },
        {
          pool_id: 'backup-reserve-pool',
          filesystem_identity: 'verified',
          status: 'available',
          available_bytes: '443025870028',
          process_identity: 'non_root',
          capacity_readings: [],
          provisional: false,
          provisional_members_excluded: false,
          roles: ['backup_destination', 'camera_repository'],
          reason: null
        }
      ],
      headroom_note: 'Free space is checked per filesystem pool and never summed across pools.'
    }
  };
  return {
    health: {
      ...base,
      ...overrides,
      schedule: { ...base.schedule, ...(overrides.schedule || {}) },
      camera_repository: { ...base.camera_repository, ...(overrides.camera_repository || {}) },
      storage: { ...base.storage, ...(overrides.storage || {}) }
    }
  };
}

describe('BW-C11 health-contract validation and formatting', () => {
  it('validates and freezes a complete health payload', () => {
    const validated = validateBackupHealthPayload(makeHealthPayload());
    expect(validated.health_version).toBe(1);
    expect(Object.isFrozen(validated)).toBe(true);
    expect(Object.isFrozen(validated.schedule)).toBe(true);
    expect(Object.isFrozen(validated.storage.categories)).toBe(true);
    expect(validated.camera_repository.counts_as_complete_recovery_point).toBe(false);
  });

  it('rejects malformed health payloads, invalid byte strings, and unsafe camera flags', () => {
    expect(() => validateBackupHealthPayload(null)).toThrow(/could not be verified/i);
    expect(() => validateBackupHealthPayload({ health: { health_version: 2 } })).toThrow();

    const badCameraFlag = makeHealthPayload({
      camera_repository: { counts_as_complete_recovery_point: true }
    });
    expect(() => validateBackupHealthPayload(badCameraFlag)).toThrow(/Camera repository status/i);

    const badStorageBytes = makeHealthPayload();
    badStorageBytes.health.storage.categories[0].logical_bytes = '-42';
    expect(() => validateBackupHealthPayload(badStorageBytes)).toThrow(/invalid byte value/i);

    const numberStorageBytes = makeHealthPayload();
    numberStorageBytes.health.storage.categories[0].logical_bytes = 1024;
    expect(() => validateBackupHealthPayload(numberStorageBytes)).toThrow(/invalid byte value/i);

    const badPoolBytes = makeHealthPayload();
    badPoolBytes.health.storage.pools[0].available_bytes = '12.5';
    expect(() => validateBackupHealthPayload(badPoolBytes)).toThrow(/invalid byte value/i);

    const badState = makeHealthPayload({ schedule: { state: 'healthy' } });
    expect(() => validateBackupHealthPayload(badState)).toThrow(/Backup schedule status/i);

    const badDueDay = makeHealthPayload({ schedule: { due_day: '12/10/2026' } });
    expect(() => validateBackupHealthPayload(badDueDay)).toThrow(/Backup schedule status/i);

    const validDueDay = validateBackupHealthPayload(makeHealthPayload({ schedule: { due_day: '2026-12-10' } }));
    expect(validDueDay.schedule.due_day).toBe('2026-12-10');

    const omittedDueDay = validateBackupHealthPayload(makeHealthPayload());
    expect(omittedDueDay.schedule.due_day).toBeNull();

    const missingCategory = makeHealthPayload();
    missingCategory.health.storage.categories.pop();
    expect(() => validateBackupHealthPayload(missingCategory)).toThrow(/Source storage summary/i);
  });

  it('formats decimal byte strings safely using BigInt, including values above Number.MAX_SAFE_INTEGER', () => {
    expect(formatDecimalBytes(null)).toBe('Unavailable');
    expect(formatDecimalBytes('0')).toBe('0 B');
    expect(formatDecimalBytes('512')).toBe('512 B');
    expect(formatDecimalBytes('1024')).toBe('1 KiB');
    expect(formatDecimalBytes('1536')).toBe('1.5 KiB');
    expect(formatDecimalBytes('1572864')).toBe('1.5 MiB');
    expect(formatDecimalBytes('1073741824')).toBe('1 GiB');
    expect(formatDecimalBytes('1099511627776')).toBe('1 TiB');
    expect(formatDecimalBytes('1125899906842624')).toBe('1 PiB');
    expect(formatDecimalBytes('18014398509481984')).toBe('16 PiB');
    expect(formatDecimalBytes('not-a-number')).toBe('Unavailable');
  });

  it('formats compact duration ages accurately', () => {
    expect(formatDurationAge(null)).toBe('Unavailable');
    expect(formatDurationAge(-1)).toBe('Unavailable');
    expect(formatDurationAge(Number.NaN)).toBe('Unavailable');
    expect(formatDurationAge(0)).toBe('< 1m');
    expect(formatDurationAge(59)).toBe('< 1m');
    expect(formatDurationAge(60)).toBe('1m');
    expect(formatDurationAge(2520)).toBe('42m');
    expect(formatDurationAge(3600)).toBe('1h');
    expect(formatDurationAge(11700)).toBe('3h 15m');
    expect(formatDurationAge(86400)).toBe('1d');
    expect(formatDurationAge(187200)).toBe('2d 4h');
  });

  it('derives managed key alerts accurately and omits disabled key state from error/warning alerts', () => {
    expect(deriveKeyAlerts(null)).toEqual([]);
    expect(deriveKeyAlerts({ freshness: 'fresh', status: { state: 'disabled', keys: [], exports: [], recoveryRequired: false } })).toEqual([]);
    expect(deriveKeyAlerts({ freshness: 'unavailable', status: null })).toEqual([
      expect.objectContaining({ tone: 'warning', title: 'Managed key status unavailable' })
    ]);
    const multi = deriveKeyAlerts({
      freshness: 'fresh',
      status: {
        state: 'recovery-required',
        recoveryRequired: true,
        keys: [
          { keyId: 'key-lost', role: 'retired', reason: 'reported-lost' },
          { keyId: 'key-pending', role: 'pending', reason: null }
        ],
        exports: [{ keyId: 'key-pending', exportGeneration: 1, status: 'published' }]
      }
    });
    expect(multi.map(item => [item.tone, item.title])).toEqual([
      ['error', 'Managed key recovery required'],
      ['warning', 'Managed key reported lost'],
      ['info', 'Recovery file awaiting acknowledgement']
    ]);
    // Publish-then-cancel leaves an export published for a retired cancelled-pending key;
    // it must NOT surface an acknowledgement/activation notice even after a replacement key is active.
    const cancelledCandidate = deriveKeyAlerts({
      freshness: 'fresh',
      status: {
        state: 'ready',
        recoveryRequired: false,
        keys: [
          { keyId: 'key-cancelled', role: 'retired', reason: 'cancelled-pending' },
          { keyId: 'key-active', role: 'active', reason: null }
        ],
        exports: [
          { keyId: 'key-cancelled', exportGeneration: 1, status: 'published' },
          { keyId: 'key-active', exportGeneration: 2, status: 'acknowledged' }
        ]
      }
    });
    expect(cancelledCandidate).toEqual([]);
    // Pending key whose latest export is already acknowledged does not show awaiting acknowledgement.
    const acknowledgedPending = deriveKeyAlerts({
      freshness: 'fresh',
      status: {
        state: 'ready',
        recoveryRequired: false,
        keys: [{ keyId: 'key-pending', role: 'pending', reason: null }],
        exports: [
          { keyId: 'key-pending', exportGeneration: 1, status: 'published' },
          { keyId: 'key-pending', exportGeneration: 2, status: 'acknowledged' }
        ]
      }
    });
    expect(acknowledgedPending).toEqual([]);
    const notConfigured = deriveKeyAlerts({
      freshness: 'fresh',
      status: { state: 'not-configured', recoveryRequired: false, keys: [], exports: [] }
    });
    expect(notConfigured).toEqual([
      expect.objectContaining({ tone: 'warning', title: 'Managed key configuration needs review' })
    ]);
  });
});

describe('BW-C11 health-view rendering and safety copy', () => {
  it('renders verified dashboard with honest disclosures, separate byte scopes, no primary CTA, no inline styles, and no em dashes', () => {
    const container = document.createElement('div');
    const health = validateBackupHealthPayload(makeHealthPayload());
    renderBackupHealthDashboard(document, container, health);

    const text = container.textContent;
    expect(text).toContain('3h 15m ago');
    expect(text).toContain('Completed: 2026-12-10 03:35:00 UTC');
    expect(text).toContain('Last checked');
    expect(text).toContain('2026-12-10 06:44:00 UTC');
    expect(text).toContain('Plain archive · unencrypted');
    expect(text).toContain('Independence unverified');
    expect(text).toContain('Protected archived-resident profiles');
    expect(text).toContain('Keeper continuity');
    expect(text).toContain('does not prove a full historical-media readback scrub');
    expect(text).toContain('Source logical bytes');
    expect(text).toContain('Hardlink-deduplicated allocated size');
    expect(text).toContain('Camera media only. This is not a complete Gaia backup.');
    expect(text).toContain('never summed across pools');
    expect(text).not.toContain('\u2014');

    expect(container.querySelector('details[data-health-disclosure="cycle-details"]')).not.toBeNull();
    expect(container.querySelector('details[data-health-disclosure="sub-care_records"]')).not.toBeNull();
    expect(container.querySelector('details[data-health-disclosure="sub-database_files"]')).not.toBeNull();
    expect(container.querySelector('details[data-health-disclosure="cycle-details"]').textContent).toContain('Completed');
    expect(container.querySelectorAll('.btn.primary')).toHaveLength(0);
    expect(container.querySelectorAll('[style]')).toHaveLength(0);
    expect(container.querySelector('#backup-health-camera-refresh').className).toBe('btn secondary small');
    expect(container.querySelector('#backup-health-camera-refresh').disabled).toBe(false);
    expect(container.querySelectorAll('progress.backup-health-bar')).toHaveLength(5);
    expect(container.querySelectorAll('.backup-health-alerts')).toHaveLength(0);
  });

  it('discloses disabled scheduling honestly without implying never backed up', () => {
    const container = document.createElement('div');
    const health = validateBackupHealthPayload(makeHealthPayload({
      schedule: {
        schedule_enabled: false,
        state: 'disabled',
        history_visibility: 'not_inspected_when_disabled',
        cadence: null,
        timezone: null,
        next_due_day: null,
        rpo_age_seconds: null,
        latest_verified_cycle: null,
        last_attempt: null
      }
    }));
    renderBackupHealthDashboard(document, container, health);

    const text = container.textContent;
    expect(text).toContain('History not inspected');
    expect(text).toContain('Scheduling is off');
    expect(text).toContain('Manual backups and restores are still available.');
    expect(text).not.toMatch(/never backed up/i);
    expect(text).not.toContain('\u2014');
  });

  it('renders degraded alerts, failed run retaining prior verified cycle, partial storage, and older camera evidence', () => {
    const container = document.createElement('div');
    const base = makeHealthPayload({
      schedule: {
        state: 'failed',
        missed_run_pending: true,
        retry_state: {
          schedule_day: '2026-12-10',
          attempts_for_day: 3,
          next_retry_at: null,
          terminal_for_day: true,
          last_error_code: 'DESTINATION_UNREACHABLE',
          updated_at: '2026-12-10T05:00:00.000Z'
        },
        last_attempt: {
          cycle_id: '10000000-0000-4000-8000-000000000011',
          schedule_day: '2026-12-10',
          trigger: 'retry',
          status: 'failed',
          started_at: '2026-12-10T04:55:00.000Z',
          ended_at: '2026-12-10T05:00:00.000Z',
          error_code: 'DESTINATION_UNREACHABLE',
          track1_status: 'failed',
          track1_error_code: 'DESTINATION_UNREACHABLE',
          track2_status: 'pending',
          track2_error_code: null
        }
      },
      camera_repository: {
        state: 'unavailable',
        observed: null,
        previous_observed: {
          checked_at: '2026-12-10T03:35:00.000Z',
          verified_point_count: 13,
          latest_point: {
            run_id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            mode: 'incremental',
            files: 4100,
            point_logical_bytes: '3500000000',
            inventory_iso: '2026-12-09T03:32:00.000Z',
            published_seq: 13
          },
          rpo_age_seconds: 98000,
          corrupt_point_count: 1,
          incomplete_publication_count: 0,
          pending_dir_count: 2,
          allocated_bytes: '12000000000',
          unique_inodes: 18000,
          bitrot_scrub_note: 'Recorded metadata only.'
        }
      },
      storage: {
        status: 'partial',
        truncated: true
      }
    });
    base.health.storage.categories[2].status = 'partial';
    base.health.storage.categories[2].omitted_entries = 12;
    base.health.storage.pools[1].status = 'unavailable';
    base.health.storage.pools[1].available_bytes = null;
    base.health.storage.pools[1].provisional = true;
    base.health.storage.pools[1].reason = 'Mount point unreachable.';

    const health = validateBackupHealthPayload(base);
    renderBackupHealthDashboard(document, container, health, {
      keySnapshot: { freshness: 'fresh', status: { state: 'recovery-required', recoveryRequired: true, keys: [], exports: [] } }
    });

    const text = container.textContent;
    expect(container.querySelector('.backup-health-alerts')).not.toBeNull();
    expect(text).toContain('Scheduled backup failed');
    expect(text).toContain('Your earlier verified cycle remains recorded.');
    expect(text).toContain('Missed scheduled run pending');
    expect(text).toContain('Daily retries exhausted');
    expect(text).toContain('Source storage measurement is partial');
    expect(text).toContain('12 omitted');
    expect(text).toContain('Filesystem headroom needs review');
    expect(text).toContain('Managed key recovery required');
    expect(text).toContain('Older evidence: the latest camera repository check failed or is unavailable.');
    expect(text).toContain('13 points');
    expect(text).not.toContain('\u2014');
  });

  it.each([
    ['not_configured', { configured: false, source: 'none', state: 'not_configured', observed: null }],
    ['disabled_restored_mode', { configured: true, state: 'disabled_restored_mode', observed: null }],
    ['invalid_configuration', { configured: true, state: 'invalid_configuration', observed: null }]
  ])('disables Check camera repository button when camera state is %s', (_label, cameraOverrides) => {
    const container = document.createElement('div');
    const health = validateBackupHealthPayload(makeHealthPayload({ camera_repository: cameraOverrides }));
    renderBackupHealthDashboard(document, container, health);
    expect(container.querySelector('#backup-health-camera-refresh').disabled).toBe(true);
  });

  it('validates and translates backend machine tokens for pools, allocation notes, headroom notes, and integrity basis', () => {
    const payload = makeHealthPayload({
      schedule: {
        specialized_authorities_excluded: ['protected_resident_profile', 'keeper_continuity']
      },
      storage: {
        allocation_note: 'logical_file_sizes_not_archive_or_hardlink_allocated_bytes',
        headroom_note: 'point_in_time_per_pool_not_summed_no_quota_or_completion_guarantee'
      }
    });
    payload.health.schedule.latest_verified_cycle.integrity_basis = 'recorded_publication_verification_not_full_media_scrub';
    payload.health.storage.pools[0] = {
      pool_id: 'pool-1',
      filesystem_identity: 'verified_common_device',
      status: 'ready',
      available_bytes: '51754355916',
      process_identity: 'non_root',
      capacity_readings: 'consistent',
      provisional: false,
      provisional_members_excluded: false,
      roles: ['notes', 'export_staging', 'sensor_db'],
      reason: null
    };
    const health = validateBackupHealthPayload(payload);
    const container = document.createElement('div');
    renderBackupHealthDashboard(document, container, health);
    const text = container.textContent;
    expect(text).toContain('Verified device');
    expect(text).toContain('Available');
    expect(text).toContain('App data & notes');
    expect(text).toContain('Export staging');
    expect(text).toContain('Sensor database');
    expect(text).toContain('Uncompressed file sizes differ from archive sizes and disk space used.');
    expect(text).toContain('Free space is per pool, not a total, quota or guarantee of completion.');
    expect(text).not.toContain('logical_file_sizes_not_archive_or_hardlink_allocated_bytes');
    expect(text).not.toContain('recorded_publication_verification_not_full_media_scrub');
  });

  it('uses due_day (not next_due_day) in overdue alerts, distinguishes in_process false records, and states manual review for durable restore fences', () => {
    const overdue = validateBackupHealthPayload(makeHealthPayload({
      schedule: {
        state: 'ready',
        due_day: '2026-12-10',
        next_due_day: '2026-12-11',
        missed_run_pending: true
      }
    }));
    const overdueContainer = document.createElement('div');
    renderBackupHealthDashboard(document, overdueContainer, overdue);
    const overdueText = overdueContainer.textContent;
    expect(overdueText).toContain('No verified scheduled backup has completed for due day 2026-12-10.');
    expect(overdueText).not.toContain('overdue for 2026-12-11');

    const stranded = validateBackupHealthPayload(makeHealthPayload({
      schedule: {
        state: 'running',
        active_run: {
          cycle_id: '10000000-0000-4000-8000-000000000022',
          schedule_day: '2026-12-10',
          trigger: 'scheduled',
          status: 'running',
          phase: 'track1_export',
          started_at: '2026-12-10T03:30:00.000Z',
          updated_at: '2026-12-10T03:31:00.000Z',
          in_process: false
        }
      }
    }));
    const strandedContainer = document.createElement('div');
    renderBackupHealthDashboard(document, strandedContainer, stranded);
    const strandedText = strandedContainer.textContent;
    expect(strandedText).toContain('Unconfirmed prior run record');
    expect(strandedText).toContain('not running in this process');
    expect(strandedText).toContain('Reconciliation is required before the next scheduled run.');
    expect(strandedText).not.toContain('Backup cycle running');

    const liveRun = validateBackupHealthPayload(makeHealthPayload({
      schedule: {
        state: 'running',
        active_run: {
          cycle_id: '10000000-0000-4000-8000-000000000023',
          schedule_day: '2026-12-10',
          trigger: 'scheduled',
          status: 'running',
          phase: 'track1_export',
          started_at: '2026-12-10T03:30:00.000Z',
          updated_at: '2026-12-10T03:31:00.000Z',
          in_process: true
        }
      }
    }));
    const liveContainer = document.createElement('div');
    renderBackupHealthDashboard(document, liveContainer, liveRun);
    expect(liveContainer.textContent).toContain('Backup cycle running');

    const fenced = validateBackupHealthPayload(makeHealthPayload({
      schedule: {
        state: 'restore-fenced',
        restore_fenced: true
      }
    }));
    const fencedContainer = document.createElement('div');
    renderBackupHealthDashboard(document, fencedContainer, fenced);
    const fencedText = fencedContainer.textContent;
    expect(fencedText).toContain('until an operator reviews the restored state and clears the fence manually');
    expect(fencedText).not.toContain('until restore completes or clears');
    expect(fencedText).not.toContain('\u2014');
  });

  it('rejects every malformed sub-object in validateBackupHealthPayload and covers byte rollover and degraded views', () => {
    // Byte rollover (1023.99 KiB rounds up to 1 MiB) + invalid byte input
    expect(formatDecimalBytes(String(1024 * 1024 - 1))).toBe('1 MiB');
    expect(formatDecimalBytes('bad')).toBe('Unavailable');
    expect(formatDecimalBytes(1024)).toBe('1 KiB');

    const badPayloads = [
      p => { p.health.schedule.cadence = { kind: 'weekly' }; },
      p => { p.health.schedule.active_run = { cycle_id: '' }; },
      p => { p.health.schedule.latest_verified_cycle.track1 = { destination_id: 123 }; },
      p => { p.health.schedule.latest_verified_cycle.track2 = { run_id: 123 }; },
      p => { p.health.schedule.latest_verified_cycle.track2.transferred_files = -1; },
      p => { p.health.schedule.latest_verified_cycle.cycle_id = ''; },
      p => { p.health.schedule.latest_verified_cycle.specialized_authorities_excluded = [123]; },
      p => { p.health.schedule.latest_verified_cycle.specialized_authorities_excluded = 'nope'; },
      p => { p.health.schedule.retry_state = { attempts_for_day: -1 }; },
      p => { p.health.schedule.reconciliation_latched = { schedule_day: 123 }; },
      p => { p.health.schedule.last_attempt = { cycle_id: 123 }; },
      p => { p.health.camera_repository.observed = { verified_point_count: -1 }; },
      p => { p.health.camera_repository.previous_observed = { verified_point_count: 0, latest_point: null, rpo_age_seconds: null, corrupt_point_count: 0, incomplete_publication_count: 0, pending_dir_count: 0, allocated_bytes: '0', unique_inodes: 0, bitrot_scrub_note: null, checked_at: 999 }; },
      p => { p.health.storage.categories[0].sub_breakdown = 'bad'; },
      p => { p.health.storage.categories[0].sub_breakdown = [{ id: '', logical_bytes: '0', file_count: 0 }]; },
      p => { p.health.storage.categories[0].status = 'unknown'; },
      p => { p.health.storage.categories[0].logical_bytes = 'not-digits'; },
      p => { p.health.storage.pools = [{ pool_id: '', filesystem_identity: null, status: 'ok', available_bytes: '0', process_identity: null, capacity_readings: [], provisional: false, provisional_members_excluded: false, roles: [], reason: null }]; },
      p => { p.health.storage.pools[0].provisional_members_excluded = 'bad'; },
      p => { p.health.storage.pools[0].capacity_readings = 42; }
    ];
    for (const mutate of badPayloads) {
      const p = makeHealthPayload();
      mutate(p);
      expect(() => validateBackupHealthPayload(p)).toThrow();
    }

    // Exercise valid null track1/track2, reconciliation_latched, retry_state, last_attempt, and object filesystem_identity
    const rich = makeHealthPayload({
      schedule: {
        state: 'failed',
        due_day: '2026-12-10',
        missed_run_pending: true,
        reconciliation_latched: { schedule_day: '2026-12-10', code: 'CAMERA_UNKNOWN', latched_at: '2026-12-10T04:00:00.000Z' },
        retry_state: { schedule_day: '2026-12-10', attempts_for_day: 3, next_retry_at: null, terminal_for_day: true, last_error_code: 'DISK_FULL', updated_at: '2026-12-10T04:05:00.000Z' },
        last_attempt: { cycle_id: 'c1', schedule_day: '2026-12-10', trigger: 'scheduled', status: 'failed', started_at: '2026-12-10T03:30:00.000Z', ended_at: '2026-12-10T03:35:00.000Z', error_code: 'DISK_FULL', track1_status: 'failed', track1_error_code: 'DISK_FULL', track2_status: 'pending', track2_error_code: null }
      }
    });
    rich.health.schedule.latest_verified_cycle.track1.risk_condition = 'same-filesystem';
    rich.health.storage.truncated = true;
    rich.health.storage.status = 'partial';
    rich.health.storage.categories[0].omitted_entries = 2;
    rich.health.storage.categories[0].status = 'partial';
    rich.health.storage.categories[0].reason = 'omitted_non_regular_entries';
    rich.health.storage.categories[1].status = 'missing';
    rich.health.storage.categories[1].logical_bytes = '0';
    rich.health.storage.categories[1].file_count = 0;
    rich.health.storage.categories[2].status = 'unavailable';
    rich.health.storage.categories[2].logical_bytes = null;
    rich.health.storage.categories[2].file_count = null;
    rich.health.storage.pools = [{
      pool_id: 'pool-div',
      filesystem_identity: { dev: '1' },
      status: 'divergent',
      available_bytes: null,
      process_identity: 'root',
      capacity_readings: 'divergent',
      provisional: false,
      provisional_members_excluded: true,
      roles: ['notes'],
      reason: 'divergent_readings'
    }];

    const container = document.createElement('div');
    renderBackupHealthDashboard(document, container, null);
    expect(container.children).toHaveLength(0);

    const validatedRich = validateBackupHealthPayload(rich);
    renderBackupHealthDashboard(document, container, validatedRich);
    const richText = container.textContent;
    expect(richText).toContain('Scheduled backup failed');
    expect(richText).toContain('Same filesystem as source');
    expect(richText).toContain('Truncated');
    expect(richText).toContain('2 omitted');

    // Empty pools + invalid-configuration / journal-unavailable / unprotected schedule alerts
    for (const st of ['invalid-configuration', 'journal-unavailable', 'unprotected']) {
      const p = makeHealthPayload({
        schedule: { state: st, latest_verified_cycle: null, rpo_age_seconds: null, cadence: null, timezone: null, next_due_day: null, due_day: null },
        storage: { pools: [] }
      });
      p.health.schedule.latest_verified_cycle = null;
      renderBackupHealthDashboard(document, container, validateBackupHealthPayload(p));
      expect(container.textContent).toContain('No filesystem headroom pools were reported');
    }
  });
});
