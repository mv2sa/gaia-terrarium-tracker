import { afterEach, describe, expect, it, vi } from 'vitest';
import { appState } from '../../public/app/app-state.js';
import { currentRole, fetchAuthRole } from '../../public/app/features/auth/role.js';
import { createBackupHealthController } from '../../public/app/features/backup-restore/health-dashboard.js';
import {
  cleanupTestEnvironment,
  flush,
  html,
  ownerContextState,
  registerDisposer,
  response
} from './backup-owner-test-fixtures.js';

afterEach(() => {
  cleanupTestEnvironment();
  appState.auth = { role: null };
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function healthResponse(overrides = {}) {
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
        integrity_basis: 'Recorded publication receipts only.',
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
      last_attempt: null,
      recent_runs_count: 14,
      specialized_authorities_excluded: ['protected_archived_resident_profiles', 'keeper_continuity']
    },
    camera_repository: {
      configured: true,
      source: 'schedule_config',
      state: 'idle',
      code: null,
      checked_at: null,
      inspection_scope: 'not_inspected',
      counts_as_complete_recovery_point: false,
      observed: null,
      previous_observed: null
    },
    storage: {
      measurement_unit: 'source_logical_bytes',
      allocation_note: 'Source logical bytes differ from archive and deduplicated repository size.',
      status: 'complete',
      measured_at: '2026-12-10T06:45:00.000Z',
      truncated: false,
      registry_status: 'ok',
      terrarium_count: 2,
      categories: [
        { id: 'care_records', status: 'ok', logical_bytes: '1048576', file_count: 10, attribution_note: null, omitted_entries: 0, reason: null, sub_breakdown: [] },
        { id: 'media_uploads', status: 'ok', logical_bytes: '2097152', file_count: 20, attribution_note: null, omitted_entries: 0, reason: null, sub_breakdown: [] },
        { id: 'media_raw_camera', status: 'ok', logical_bytes: '10485760', file_count: 100, attribution_note: null, omitted_entries: 0, reason: null, sub_breakdown: [] },
        { id: 'sensor_cache', status: 'ok', logical_bytes: '524288', file_count: 4, attribution_note: null, omitted_entries: 0, reason: null, sub_breakdown: [] },
        { id: 'database_files', status: 'ok', logical_bytes: '2097152', file_count: 2, attribution_note: null, omitted_entries: 0, reason: null, sub_breakdown: [] }
      ],
      pools: [
        {
          pool_id: 'primary-pool',
          filesystem_identity: 'verified',
          status: 'available',
          available_bytes: '53687091200',
          process_identity: 'non_root',
          capacity_readings: [],
          provisional: false,
          provisional_members_excluded: false,
          roles: ['app_data'],
          reason: null
        }
      ],
      headroom_note: 'Pools are never summed across separate filesystems.'
    }
  };
  return response({
    health: {
      ...base,
      ...overrides,
      schedule: { ...base.schedule, ...(overrides.schedule || {}) },
      camera_repository: { ...base.camera_repository, ...(overrides.camera_repository || {}) },
      storage: { ...base.storage, ...(overrides.storage || {}) }
    }
  });
}

async function publishAuth(auth) {
  vi.stubGlobal('fetch', vi.fn(async () => response({
    enabled: auth?.enabled,
    authenticated: auth?.authenticated,
    user: auth?.userId === undefined ? null : { id: auth.userId, role: auth.role }
  })));
  await fetchAuthRole();
}

async function waitForText(id, fragment) {
  for (let i = 0; i < 30; i += 1) {
    if (document.getElementById(id)?.textContent.includes(fragment)) return;
    await flush();
  }
  expect(document.getElementById(id)?.textContent).toContain(fragment);
}

async function mount({
  state = ownerContextState(),
  fetch = vi.fn(async () => healthResponse()),
  isExperimentalEnabled = () => true,
  getKeyStatusSnapshot = () => null
} = {}) {
  document.body.innerHTML = `<div id="tab-settings" class="active">${html}</div><button id="outside" type="button">Outside control</button>`;
  document.getElementById('data-protection-section').hidden = false;
  Object.assign(appState, state);
  await publishAuth(state.auth);
  const ctx = { state: appState };
  const ports = { document, window, currentRole, fetch, isExperimentalEnabled, getKeyStatusSnapshot };
  const controller = createBackupHealthController(ctx, ports);
  const dispose = registerDisposer(controller.bind());
  return { ctx, ports, controller, dispose };
}

describe('BW-C11 Owner-only visibility, gating, and lifecycle', () => {
  it.each([
    ['Keeper', { auth: { enabled: true, authenticated: true, role: 'keeper', userId: 'keeper-1' } }, true],
    ['Demo role', { auth: { enabled: true, authenticated: true, role: 'demo', userId: 'demo-1' } }, true],
    ['Demo workspace', { demoModeActive: true }, true],
    ['unknown startup', { auth: { role: null }, backupAvailabilityKnown: false }, true],
    ['unavailable auth', { auth: undefined }, true],
    ['signed out', { auth: { enabled: true, authenticated: false, role: 'owner', userId: null } }, true],
    ['Local Auth off', { auth: { enabled: false, authenticated: false, role: 'owner', userId: null } }, true],
    ['empty userId', { auth: { enabled: true, authenticated: true, role: 'owner', userId: '' } }, true],
    ['unknown role', { auth: { enabled: true, authenticated: true, role: 'invalid-role', userId: 'acct-1' } }, true],
    ['workspace not ready', { backupAvailabilityKnown: false }, true],
    ['blue_whale off', {}, false]
  ])('issues zero requests and keeps #backup-health hidden for %s', async (_label, overrides, experimentalOn) => {
    const h = await mount({
      state: { ...ownerContextState(), ...overrides },
      isExperimentalEnabled: () => experimentalOn
    });
    h.controller.sync();
    await h.controller.refresh();
    await flush();
    expect(h.ports.fetch).not.toHaveBeenCalled();
    expect(document.getElementById('backup-health').hidden).toBe(true);
    expect(document.getElementById('backup-health-content').children).toHaveLength(0);
    expect(document.getElementById('data-protection-live-controls').hidden).toBe(false);
  });

  it('defers requests while Overview or another settings subpage is active, then fetches once on Data & Support activation', async () => {
    const h = await mount({
      state: { ...ownerContextState(), activeSettingsSubPage: 'residents-care' }
    });
    const tab = document.getElementById('tab-settings');
    tab.classList.remove('active');
    h.controller.sync();
    await flush();
    expect(h.ports.fetch).not.toHaveBeenCalled();

    h.ctx.state.activeSettingsSubPage = 'data-support';
    tab.classList.add('active');
    h.controller.sync();
    await waitForText('backup-health-content', 'Last verified scheduled cycle');
    expect(h.ports.fetch).toHaveBeenCalledTimes(1);
    expect(h.ports.fetch).toHaveBeenCalledWith(
      '/api/backup/export/options?include_health=1',
      expect.objectContaining({ cache: 'no-store' })
    );
    expect(document.getElementById('backup-health').querySelectorAll('.btn.primary')).toHaveLength(0);
    expect(document.getElementById('backup-health').textContent).not.toContain('\u2014');
  });

  it('refreshes without stealing focus and recovers from error via Retry', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(response({ code: 'INTERNAL_ERROR' }, false, 500))
      .mockResolvedValueOnce(healthResponse())
      .mockResolvedValueOnce(healthResponse({ generated_at: '2026-12-10T07:00:00.000Z' }));
    await mount({ fetch });
    await waitForText('backup-health-status', 'could not be loaded');
    expect(document.getElementById('backup-health-retry').hidden).toBe(false);

    document.getElementById('backup-health-retry').click();
    await waitForText('backup-health-content', 'Last verified scheduled cycle');
    expect(document.getElementById('backup-health-retry').hidden).toBe(true);

    document.getElementById('outside').focus();
    document.getElementById('backup-health-refresh').click();
    await waitForText('backup-health-status', '2026-12-10 07:00:00 UTC');
    expect(document.activeElement.id).toBe('outside');
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('runs Check camera repository explicitly without blocking the dashboard and preserves older evidence on failure', async () => {
    const pendingCam = deferred();
    const observed = {
      verified_point_count: 9,
      latest_point: {
        run_id: 'cccccccccccccccccccccccccccccccc',
        mode: 'incremental',
        files: 2048,
        point_logical_bytes: '2147483648',
        inventory_iso: '2026-12-10T03:32:00.000Z',
        published_seq: 9
      },
      rpo_age_seconds: 12000,
      corrupt_point_count: 0,
      incomplete_publication_count: 0,
      pending_dir_count: 0,
      allocated_bytes: '6442450944',
      unique_inodes: 8100,
      bitrot_scrub_note: 'Recorded metadata only.'
    };
    const fetch = vi.fn()
      .mockResolvedValueOnce(healthResponse())
      .mockImplementationOnce(() => pendingCam.promise)
      .mockRejectedValueOnce(new Error('network timeout'));
    await mount({ fetch });
    await waitForText('backup-health-content', 'Raw camera repository');

    const checkBtn = document.getElementById('backup-health-camera-refresh');
    checkBtn.click();
    await flush();
    expect(fetch).toHaveBeenLastCalledWith(
      '/api/backup/export/options?include_health=1&include_camera_status=1',
      expect.objectContaining({ cache: 'no-store' })
    );
    expect(document.getElementById('backup-health-content').textContent).toContain('Checking camera repository');
    expect(document.getElementById('backup-health-content').textContent).toContain('Last verified scheduled cycle');
    expect(document.getElementById('backup-health-camera-refresh').disabled).toBe(true);

    pendingCam.resolve(healthResponse({
      camera_repository: {
        state: 'ok',
        checked_at: '2026-12-10T06:50:00.000Z',
        inspection_scope: 'published_points_metadata_and_allocation',
        observed
      }
    }));
    await waitForText('backup-health-content', '9 points');
    expect(document.getElementById('backup-health-content').textContent).toContain('6 GiB');

    document.getElementById('backup-health-camera-refresh').click();
    await waitForText('backup-health-content', 'Older evidence:');
    const text = document.getElementById('backup-health-content').textContent;
    expect(text).toContain('9 points');
    expect(text).toContain('2026-12-10 06:50:00 UTC');
    expect(text).toContain('Last verified scheduled cycle');
  });

  it('updates managed key alerts via syncKeyStatus without issuing a network request', async () => {
    const h = await mount();
    await waitForText('backup-health-content', 'Last verified scheduled cycle');
    expect(h.ports.fetch).toHaveBeenCalledTimes(1);
    expect(document.getElementById('backup-health-content').textContent).not.toContain('Managed key recovery required');

    h.controller.syncKeyStatus({
      freshness: 'fresh',
      status: { state: 'recovery-required', recoveryRequired: true, keys: [], exports: [] }
    });
    expect(h.ports.fetch).toHaveBeenCalledTimes(1);
    expect(document.getElementById('backup-health-content').textContent).toContain('Managed key recovery required');
  });

  it('preserves open disclosures and inner focus across background syncKeyStatus updates', async () => {
    const h = await mount();
    await waitForText('backup-health-content', 'Last verified scheduled cycle');

    const content = document.getElementById('backup-health-content');
    const cycleDetails = content.querySelector('details[data-health-disclosure="cycle-details"]');
    expect(cycleDetails).not.toBeNull();
    cycleDetails.open = true;
    const summary = cycleDetails.querySelector('summary');
    summary.focus();
    expect(document.activeElement).toBe(summary);

    h.controller.syncKeyStatus({
      freshness: 'fresh',
      status: { state: 'recovery-required', recoveryRequired: true, keys: [], exports: [] }
    });
    const reopened = content.querySelector('details[data-health-disclosure="cycle-details"]');
    expect(reopened.open).toBe(true);
    expect(document.activeElement).toBe(reopened.querySelector('summary'));

    const cameraBtn = document.getElementById('backup-health-camera-refresh');
    cameraBtn.focus();
    expect(document.activeElement).toBe(cameraBtn);

    h.controller.syncKeyStatus({
      freshness: 'fresh',
      status: { state: 'disabled', recoveryRequired: false, keys: [], exports: [] }
    });
    expect(content.querySelector('details[data-health-disclosure="cycle-details"]').open).toBe(true);
    expect(document.activeElement).toBe(document.getElementById('backup-health-camera-refresh'));
  });

  it('aborts in-flight requests and drops late responses on role loss, Owner switch, and disposal', async () => {
    const pendingOwnerA = deferred();
    const fetch = vi.fn()
      .mockImplementationOnce(() => pendingOwnerA.promise)
      .mockResolvedValueOnce(healthResponse({ generated_at: '2026-12-10T08:15:00.000Z' }));
    const h = await mount({ fetch });
    const signalA = fetch.mock.calls[0][1].signal;

    await publishAuth({ enabled: true, authenticated: true, role: 'keeper', userId: 'former-owner' });
    expect(signalA.aborted).toBe(true);
    expect(document.getElementById('backup-health').hidden).toBe(true);

    pendingOwnerA.resolve(healthResponse({ generated_at: '2026-12-10T01:00:00.000Z' }));
    await flush();
    expect(document.getElementById('backup-health-content').children).toHaveLength(0);

    await publishAuth({ enabled: true, authenticated: true, role: 'owner', userId: 'owner-b' });
    await waitForText('backup-health-status', '2026-12-10 08:15:00 UTC');
    expect(fetch).toHaveBeenCalledTimes(2);

    h.dispose();
    expect(document.getElementById('backup-health-content').children).toHaveLength(0);
  });

  it('disables camera check during health refresh and ignores stale out-of-order responses', async () => {
    const slowRefresh = deferred();
    const fetch = vi.fn()
      .mockResolvedValueOnce(healthResponse({ generated_at: '2026-12-10T06:00:00.000Z' }))
      .mockImplementationOnce(() => slowRefresh.promise)
      .mockResolvedValueOnce(healthResponse({
        generated_at: '2026-12-10T07:00:00.000Z',
        camera_repository: {
          configured: true, source: 'standalone_config', state: 'ok', code: null,
          checked_at: '2026-12-10T07:00:00.000Z',
          inspection_scope: 'metadata_and_hardlink_usage_not_full_readback_scrub',
          counts_as_complete_recovery_point: false,
          observed: {
            verified_point_count: 4,
            latest_point: { run_id: 'cam-new', mode: 'incremental', files: 10, point_logical_bytes: '4096', inventory_iso: '2026-12-10T06:55:00.000Z', published_seq: 4 },
            rpo_age_seconds: 300, corrupt_point_count: 0, incomplete_publication_count: 0, pending_dir_count: 0,
            allocated_bytes: '8192', unique_inodes: 10, bitrot_scrub_note: 'metadata_only'
          },
          previous_observed: null
        }
      }));
    const h = await mount({ fetch });
    await waitForText('backup-health-status', '2026-12-10 06:00:00 UTC');

    // Trigger Refresh health & storage: camera check button must disable while loading
    const refreshPromise = h.controller.refresh();
    expect(document.getElementById('backup-health-camera-refresh').disabled).toBe(true);
    // Programmatic camera refresh while health refresh is loading is serialized (no concurrent fetch)
    expect(await h.controller.refreshCameraRepository()).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);

    // Resolve health refresh, then trigger camera refresh and ensure a newer health refresh rejects stale camera
    slowRefresh.resolve(healthResponse({ generated_at: '2026-12-10T06:30:00.000Z' }));
    await refreshPromise;
    expect(document.getElementById('backup-health-camera-refresh').disabled).toBe(false);

    // Verify camera refresh completes cleanly once refresh finishes
    await h.controller.refreshCameraRepository();
    expect(document.getElementById('backup-health-content').textContent).toContain('4 points');

    // Out-of-order: start slow camera check, supersede with health refresh, then resolve slow camera check
    const staleCamera = deferred();
    const newerHealth = deferred();
    fetch
      .mockImplementationOnce(() => staleCamera.promise)
      .mockImplementationOnce(() => newerHealth.promise);
    const camPromise = h.controller.refreshCameraRepository();
    const newestPromise = h.controller.refresh();
    newerHealth.resolve(healthResponse({ generated_at: '2026-12-10T09:00:00.000Z' }));
    await newestPromise;
    staleCamera.resolve(healthResponse({ generated_at: '2026-12-10T07:30:00.000Z' }));
    await camPromise;
    expect(document.getElementById('backup-health-status').textContent).toContain('2026-12-10 09:00:00 UTC');
    h.dispose();
  });

  it('handles 403/experimental-disabled/network errors, missing root, pre-aborted bind, and subpage departure reset', async () => {
    // Missing root returns null cleanly
    const origRoot = document.getElementById('backup-health');
    document.body.innerHTML = '';
    const { createBackupHealthController } = await import('../../public/app/features/backup-restore/health-dashboard.js');
    expect(createBackupHealthController({ state: {} }, { fetch: vi.fn(), currentRole: () => 'owner', isExperimentalEnabled: () => true, document })).toBeNull();
    if (origRoot) document.body.appendChild(origRoot);

    // 403 session change error + EXPERIMENTAL_FEATURE_DISABLED + non-JSON error body
    const fetchErr = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 403, json: async () => ({ code: 'OWNER_AUTHORITY_REQUIRED' }) })
      .mockResolvedValueOnce({ ok: false, status: 403, json: async () => ({ code: 'EXPERIMENTAL_FEATURE_DISABLED' }) })
      .mockResolvedValueOnce({ ok: false, status: 500, json: async () => { throw new Error('not json'); } })
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce(healthResponse({ generated_at: 'not-a-date' }));
    const h = await mount({ fetch: fetchErr });
    await waitForText('backup-health-status', 'Your Owner session or permission changed');

    await h.controller.refresh();
    expect(document.getElementById('backup-health-status').textContent).toContain('Your Owner session or permission changed');

    await h.controller.refresh();
    expect(document.getElementById('backup-health-status').textContent).toContain('could not be loaded');

    await h.controller.refresh();
    expect(document.getElementById('backup-health-status').textContent).toContain('could not be loaded');

    await h.controller.refresh();
    expect(document.getElementById('backup-health-status').textContent).toBe('Backup health and storage loaded.');

    // Camera check returning unavailable without observed preserves prior evidence + notice
    fetchErr.mockResolvedValueOnce(healthResponse({
      camera_repository: {
        configured: true, source: 'standalone_config', state: 'ok', code: null,
        checked_at: '2026-12-10T06:40:00.000Z',
        inspection_scope: 'metadata_and_hardlink_usage_not_full_readback_scrub',
        counts_as_complete_recovery_point: false,
        observed: {
          verified_point_count: 1, latest_point: null, rpo_age_seconds: null,
          corrupt_point_count: 0, incomplete_publication_count: 0, pending_dir_count: 0,
          allocated_bytes: '0', unique_inodes: 0, bitrot_scrub_note: 'metadata_only'
        },
        previous_observed: null
      }
    })).mockResolvedValueOnce(healthResponse({
      camera_repository: {
        configured: true, source: 'standalone_config', state: 'unavailable', code: 'BACKUP_CAMERA_STATUS_UNAVAILABLE',
        checked_at: '2026-12-10T06:50:00.000Z',
        inspection_scope: 'metadata_and_hardlink_usage_not_full_readback_scrub',
        counts_as_complete_recovery_point: false,
        observed: null,
        previous_observed: null
      }
    }));
    await h.controller.refreshCameraRepository();
    await h.controller.refreshCameraRepository();
    expect(document.getElementById('backup-health-status').textContent).toContain('Showing older recorded evidence');

    // Leaving Data & Support subpage resets content
    h.ctx.state.activeSettingsSubPage = 'setup-hardware';
    h.controller.sync();
    expect(document.getElementById('backup-health-content').children).toHaveLength(0);

    // Pre-aborted bind returns clean no-op dispose
    const preAborted = new AbortController();
    preAborted.abort();
    expect(typeof h.controller.bind({ signal: preAborted.signal })).toBe('function');
    h.dispose();
  });
});
