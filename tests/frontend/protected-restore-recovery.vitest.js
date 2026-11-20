import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  init as initBackupRestore,
  applyRestoreArchive,
  dryRunRestoreArchive,
  bindBackupRestoreControls,
  setupDataProtectionControls,
  syncExperimentalBackupAvailability
} from '../../public/app/features/backup-restore/index.js';
import { installUnloadGuard } from '../../public/app/core/unload-guard.js';
// Imported directly (alongside the index.js wiring above) so the reload-rehydration tests can
// drive `init()`/`rehydrateProtectedRestoreJob()` deterministically -- without waiting on
// index.js's own dynamic `import()` timing -- and so `resetProtectedRestoreState()` can guarantee
// a clean slate before each of those tests regardless of what an earlier test in this file left in
// this module's shared singleton state.
import * as protectedRestoreDirect from '../../public/app/features/backup-restore/protected-restore.js';
import { experimentalIdentityKey } from '../../public/app/core/experimental-access.js';

const PROTECTED_RESTORE_STORAGE_KEY = 'terrarium_protected_restore_job_v1';

function fixtureHtml() {
  document.body.innerHTML = `
    <div id="data-protection-live-controls">
    <input type="file" id="restore-archive-file">
    <select id="restore-mode"><option value="additive" selected>Additive only</option></select>
    <button id="btn-restore-dry-run">Dry Run</button>
    <button id="btn-restore-apply">Apply Restore</button>
    <pre id="restore-preview-output"></pre>
    <div id="restore-audit-actions" hidden></div>
    <div id="protected-restore-panel" hidden>
      <pre id="protected-restore-summary"></pre>
      <p id="protected-restore-recovery" hidden></p>
      <button id="btn-protected-restore-apply">Apply protected restore</button>
      <button id="btn-protected-restore-resume" hidden>Resume</button>
      <button id="btn-protected-restore-abort" hidden>Abort &amp; roll back</button>
    </div>
    </div>
  `;
}

function fileInput(name = 'protected.zip') {
  const file = new File(['zip-bytes'], name, { type: 'application/zip' });
  Object.defineProperty(document.getElementById('restore-archive-file'), 'files', { value: [file], configurable: true });
  return file;
}

function jsonResponse(status, body) {
  return Promise.resolve({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) });
}

const PREVIEW = {
  archive_scope: 'protected_resident_profile',
  subject: { terrarium_id: 'gaia', resident_id: 'fern', source_context_epoch: 'e'.repeat(64) },
  action: 'add_archived_resident',
  profile_action: 'write',
  media_actions: [{ slot: 'profile', action: 'write' }],
  omissions: [],
  exclusions: ['auth', 'account-attribution', 'care-profiles', 'pending-candidates', 'observations', 'external-camera-frames'],
  derived_index_verified: true,
  confirmation_hash: 'f'.repeat(64)
};

describe('Protected restore flow inside Backup & Restore (Evergreen EV-02 Phase 3)', () => {
  let showToast;
  let showConfirmDialog;
  let fetchMock;
  let anySettingsFormDirty;
  let confirmDiscardSettingsChanges;
  let ctx;
  let uninstallGuard;

  beforeEach(() => {
    localStorage.clear();
    uninstallGuard = installUnloadGuard(window);
    fixtureHtml();
    showToast = vi.fn();
    showConfirmDialog = vi.fn().mockResolvedValue(true);
    anySettingsFormDirty = vi.fn(() => false);
    confirmDiscardSettingsChanges = vi.fn();
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    ctx = {
      state: {
        activeTerrarium: 'gaia', dataProtectionBusy: false, demoModeActive: false,
        auth: { enabled: true, authenticated: true, role: 'owner', userId: 'fixture-owner' },
        experimentalFeatures: { features: { blue_whale: true }, authorityVerified: true }
      },
      deps: {
        document,
        window,
        readJsonResponse: resp => resp.json(),
        fetchTerrariums: vi.fn(),
        applyTerrariumSettings: vi.fn(),
        fetchConfig: vi.fn(),
        refreshSettingsFormsForTerrarium: vi.fn()
      },
      actions: {
        showToast,
        showConfirmDialog,
        fetchTerrariums: vi.fn(),
        applyTerrariumSettings: vi.fn(),
        fetchConfig: vi.fn(),
        fetchData: vi.fn(),
        refreshVisionReview: vi.fn(),
        fetchLastSighting: vi.fn(),
        fetchAvailableReports: vi.fn(),
        fetchUnconfirmedSightings: vi.fn(),
        loadTrends: vi.fn(),
        getActiveTabId: vi.fn(() => 'tab-settings'),
        anySettingsFormDirty,
        confirmDiscardSettingsChanges,
        refreshSettingsFormsForTerrarium: vi.fn(),
        setSelectedDateAndSync: vi.fn()
      }
    };
    ctx.state.experimentalFeatures.identity = experimentalIdentityKey(ctx);
    initBackupRestore(ctx);
    setupDataProtectionControls();
  });

  afterEach(() => {
    uninstallGuard?.();
    uninstallGuard = null;
    protectedRestoreDirect.resetProtectedRestoreState();
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  async function flush(times = 15) {
    for (let i = 0; i < times; i += 1) await Promise.resolve();
  }

  describe('reload-recovery persistence (job id + archive hash only)', () => {
    async function rehydrate() {
      protectedRestoreDirect.init(ctx);
      await protectedRestoreDirect.rehydrateProtectedRestoreJob();
    }

    it('persists only the job id and archive hash once a protected archive is detected', async () => {
      fileInput();
      fetchMock.mockResolvedValueOnce(jsonResponse(409, { code: 'PROTECTED_RESTORE_JOB_REQUIRED' }));
      fetchMock.mockResolvedValueOnce(jsonResponse(201, { id: 'job-1', status: 'uploaded', sha256: 'f'.repeat(64) }));
      fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 'job-1', status: 'previewed', sha256: 'f'.repeat(64), preview: PREVIEW }));
      await dryRunRestoreArchive();
      await flush();

      const raw = localStorage.getItem(PROTECTED_RESTORE_STORAGE_KEY);
      expect(raw).not.toBeNull();
      const persisted = JSON.parse(raw);
      expect(persisted).toEqual({ jobId: 'job-1', sha256: 'f'.repeat(64) });
      // Never the preview, subject terrarium/resident, or anything else beyond the two ids.
      expect(Object.keys(persisted).sort()).toEqual(['jobId', 'sha256']);
    });

    it('rehydrates an interrupted job on initialization purely from the persisted id + the existing GET-by-id endpoint', async () => {
      localStorage.setItem(PROTECTED_RESTORE_STORAGE_KEY, JSON.stringify({ jobId: 'job-old', sha256: 'a'.repeat(64) }));
      // Realistic GET-by-id shape (`serializeRestoreJob()`, `lib/restore-job-routes.js`) --
      // it never includes `preview`, only the immutable sha256/status/checkpoint_phase.
      fetchMock.mockResolvedValueOnce(jsonResponse(200, {
        id: 'job-old', status: 'interrupted', sha256: 'a'.repeat(64), checkpoint_phase: 'baseline:json'
      }));

      await rehydrate();

      expect(fetchMock).toHaveBeenCalledWith('/api/backup/restore/jobs/job-old');
      // Never a new list/discovery request -- only the one already-existing GET-by-id call. An
      // interrupted job's recovery actions/status are restored from that GET alone; it never
      // needs to replay a preview through the POST endpoint.
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(document.getElementById('protected-restore-panel').hidden).toBe(false);
      expect(document.getElementById('btn-protected-restore-resume').hidden).toBe(false);
      expect(document.getElementById('btn-protected-restore-abort').hidden).toBe(false);
      expect(document.getElementById('protected-restore-recovery').textContent).toContain('Restoring the enclosure baseline');
    });

    it('rehydrates an in-progress "applying" job purely from the GET-by-id endpoint, never rendering Apply and never replaying a preview', async () => {
      localStorage.setItem(PROTECTED_RESTORE_STORAGE_KEY, JSON.stringify({ jobId: 'job-mid-apply', sha256: 'a'.repeat(64) }));
      // Realistic GET-by-id shape for a job the server is actively writing files for -- reached,
      // for example, by a keeper reloading the page mid-apply (`docs/backup-restore-semantics.md`).
      fetchMock.mockResolvedValueOnce(jsonResponse(200, {
        id: 'job-mid-apply', status: 'applying', sha256: 'a'.repeat(64), checkpoint_phase: 'media:profile:started'
      }));

      await rehydrate();

      // Only the one GET-by-id call -- an `applying` job never replays a preview through the POST
      // endpoint (it would be a pointless no-op at best, and must never make Apply reappear).
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(document.getElementById('protected-restore-panel').hidden).toBe(false);
      expect(document.getElementById('btn-protected-restore-apply').hidden).toBe(true);
      expect(document.getElementById('btn-protected-restore-resume').hidden).toBe(true);
      expect(document.getElementById('btn-protected-restore-abort').hidden).toBe(true);
      expect(ctx.state.dataProtectionBusy).toBe(true);
      const leave = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(leave);
      expect(leave.defaultPrevented).toBe(true);
      const recovery = document.getElementById('protected-restore-recovery');
      expect(recovery.hidden).toBe(false);
      expect(recovery.textContent).toContain('Restoring the profile photo');
      expect(recovery.textContent).toMatch(/already in progress/i);
    });

    it('rehydrates a rolling-back "aborting" job purely from the GET-by-id endpoint, never rendering Apply or a duplicate Resume/Abort', async () => {
      localStorage.setItem(PROTECTED_RESTORE_STORAGE_KEY, JSON.stringify({ jobId: 'job-mid-abort', sha256: 'a'.repeat(64) }));
      fetchMock.mockResolvedValueOnce(jsonResponse(200, {
        id: 'job-mid-abort', status: 'aborting', sha256: 'a'.repeat(64), checkpoint_phase: 'rollback:baseline'
      }));

      await rehydrate();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(document.getElementById('protected-restore-panel').hidden).toBe(false);
      expect(document.getElementById('btn-protected-restore-apply').hidden).toBe(true);
      expect(document.getElementById('btn-protected-restore-resume').hidden).toBe(true);
      expect(document.getElementById('btn-protected-restore-abort').hidden).toBe(true);
      expect(ctx.state.dataProtectionBusy).toBe(true);
      const leave = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(leave);
      expect(leave.defaultPrevented).toBe(true);
      const recovery = document.getElementById('protected-restore-recovery');
      expect(recovery.hidden).toBe(false);
      expect(recovery.textContent).toMatch(/rolling back/i);
      expect(recovery.textContent).toMatch(/already in progress/i);
    });

    it('rehydrates a previewed (not yet interrupted) job by replaying its frozen preview through POST .../:id/preview, so Apply is available again after a reload', async () => {
      localStorage.setItem(PROTECTED_RESTORE_STORAGE_KEY, JSON.stringify({ jobId: 'job-new', sha256: 'b'.repeat(64) }));
      // The real GET-by-id response never includes `preview` -- only its own immutable fields.
      fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 'job-new', status: 'previewed', sha256: 'b'.repeat(64) }));
      // A `previewed` job's frozen keeper-safe preview is replayed through the same POST endpoint
      // the initial detection flow uses (`job.protectedPublicPreview`, `lib/restore-job-routes.js`).
      fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 'job-new', status: 'previewed', sha256: 'b'.repeat(64), preview: PREVIEW }));

      await rehydrate();

      expect(fetchMock).toHaveBeenNthCalledWith(1, '/api/backup/restore/jobs/job-new');
      expect(fetchMock).toHaveBeenNthCalledWith(2, '/api/backup/restore/jobs/job-new/preview', expect.objectContaining({ method: 'POST' }));
      expect(document.getElementById('protected-restore-panel').hidden).toBe(false);
      expect(document.getElementById('btn-protected-restore-apply').hidden).toBe(false);
      expect(document.getElementById('btn-protected-restore-resume').hidden).toBe(true);
      expect(document.getElementById('protected-restore-summary').textContent).toContain('fern');
    });

    it('clears the persisted record and renders no recovery when the GET response sha256 does not match the persisted record', async () => {
      localStorage.setItem(PROTECTED_RESTORE_STORAGE_KEY, JSON.stringify({ jobId: 'job-mismatch', sha256: 'a'.repeat(64) }));
      // A different sha256 than what was persisted -- e.g. a stale/corrupted local record, or a
      // job id that was somehow reused for a different upload. Never trusted.
      fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 'job-mismatch', status: 'previewed', sha256: 'b'.repeat(64) }));

      await rehydrate();

      expect(localStorage.getItem(PROTECTED_RESTORE_STORAGE_KEY)).toBeNull();
      expect(document.getElementById('protected-restore-panel').hidden).toBe(true);
      expect(document.getElementById('btn-restore-apply').hidden).toBe(false);
      // Never replays a preview for a hash it cannot trust.
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('renders no recovery (without clearing the pointer) when replaying the preview itself fails over the network', async () => {
      localStorage.setItem(PROTECTED_RESTORE_STORAGE_KEY, JSON.stringify({ jobId: 'job-new', sha256: 'b'.repeat(64) }));
      fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 'job-new', status: 'previewed', sha256: 'b'.repeat(64) }));
      fetchMock.mockRejectedValueOnce(new Error('Network is unreachable.'));

      await rehydrate();

      expect(document.getElementById('protected-restore-panel').hidden).toBe(true);
      // A transient failure to replay the preview leaves the persisted pointer in place so the
      // next reload can retry, exactly like a failed initial GET.
      expect(localStorage.getItem(PROTECTED_RESTORE_STORAGE_KEY)).not.toBeNull();
    });

    it('clears the persisted record and renders no authoritative job when replaying the preview confirms a hash mismatch', async () => {
      localStorage.setItem(PROTECTED_RESTORE_STORAGE_KEY, JSON.stringify({ jobId: 'job-new', sha256: 'b'.repeat(64) }));
      fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 'job-new', status: 'previewed', sha256: 'b'.repeat(64) }));
      fetchMock.mockResolvedValueOnce(jsonResponse(409, { error: 'Staged restore upload no longer matches its recorded hash.', code: 'RESTORE_JOB_HASH_MISMATCH' }));

      await rehydrate();

      expect(document.getElementById('protected-restore-panel').hidden).toBe(true);
      // A confirmed hash mismatch on the preview replay is exactly as untrustworthy as an id/sha256
      // mismatch on the GET response itself -- the pointer is cleared and no job is rendered,
      // rather than kept around for a retry against a staged upload that has already changed.
      expect(localStorage.getItem(PROTECTED_RESTORE_STORAGE_KEY)).toBeNull();
    });

    it('preserves the persisted record for a retry when replaying the preview fails with a transient (non-hash-mismatch) error', async () => {
      localStorage.setItem(PROTECTED_RESTORE_STORAGE_KEY, JSON.stringify({ jobId: 'job-new', sha256: 'b'.repeat(64) }));
      fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 'job-new', status: 'previewed', sha256: 'b'.repeat(64) }));
      fetchMock.mockResolvedValueOnce(jsonResponse(503, { error: 'Restore staging is temporarily unavailable.', code: 'RESTORE_STAGING_UNAVAILABLE' }));

      await rehydrate();

      expect(document.getElementById('protected-restore-panel').hidden).toBe(true);
      // Still recoverable on the next reload -- only a confirmed hash mismatch clears the pointer;
      // every other non-OK preview-replay response is treated as transient and retryable.
      expect(localStorage.getItem(PROTECTED_RESTORE_STORAGE_KEY)).not.toBeNull();
    });

    it('preserves the persisted record when replaying the preview returns a non-OK response with no error code at all', async () => {
      localStorage.setItem(PROTECTED_RESTORE_STORAGE_KEY, JSON.stringify({ jobId: 'job-new', sha256: 'b'.repeat(64) }));
      fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 'job-new', status: 'previewed', sha256: 'b'.repeat(64) }));
      fetchMock.mockResolvedValueOnce(jsonResponse(500, {}));

      await rehydrate();

      expect(document.getElementById('protected-restore-panel').hidden).toBe(true);
      expect(localStorage.getItem(PROTECTED_RESTORE_STORAGE_KEY)).not.toBeNull();
    });

    it('clears the persisted record when the preview-replay response itself has a mismatched id/sha256', async () => {
      localStorage.setItem(PROTECTED_RESTORE_STORAGE_KEY, JSON.stringify({ jobId: 'job-new', sha256: 'b'.repeat(64) }));
      fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 'job-new', status: 'previewed', sha256: 'b'.repeat(64) }));
      fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 'job-new', status: 'previewed', sha256: 'c'.repeat(64), preview: PREVIEW }));

      await rehydrate();

      expect(localStorage.getItem(PROTECTED_RESTORE_STORAGE_KEY)).toBeNull();
      expect(document.getElementById('protected-restore-panel').hidden).toBe(true);
    });

    it('clears the persisted record and renders nothing when the job is genuinely gone (404)', async () => {
      localStorage.setItem(PROTECTED_RESTORE_STORAGE_KEY, JSON.stringify({ jobId: 'job-gone', sha256: 'c'.repeat(64) }));
      fetchMock.mockResolvedValueOnce(Promise.resolve({
        ok: false, status: 404, json: () => Promise.resolve({ error: 'Restore job not found.', code: 'RESTORE_JOB_NOT_FOUND' })
      }));

      await rehydrate();

      expect(localStorage.getItem(PROTECTED_RESTORE_STORAGE_KEY)).toBeNull();
      expect(document.getElementById('protected-restore-panel').hidden).toBe(true);
      expect(document.getElementById('btn-restore-apply').hidden).toBe(false);
    });

    it('clears the persisted record and renders nothing when the job already reached a terminal status', async () => {
      localStorage.setItem(PROTECTED_RESTORE_STORAGE_KEY, JSON.stringify({ jobId: 'job-done', sha256: 'd'.repeat(64) }));
      fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 'job-done', status: 'applied', sha256: 'd'.repeat(64) }));

      await rehydrate();

      expect(localStorage.getItem(PROTECTED_RESTORE_STORAGE_KEY)).toBeNull();
      expect(document.getElementById('protected-restore-panel').hidden).toBe(true);
    });

    it('keeps the persisted record for a later retry when the rehydration check itself fails over the network', async () => {
      localStorage.setItem(PROTECTED_RESTORE_STORAGE_KEY, JSON.stringify({ jobId: 'job-offline', sha256: 'e'.repeat(64) }));
      fetchMock.mockRejectedValueOnce(new Error('Network is unreachable.'));

      await rehydrate();

      expect(localStorage.getItem(PROTECTED_RESTORE_STORAGE_KEY)).not.toBeNull();
      expect(document.getElementById('protected-restore-panel').hidden).toBe(true);
    });

    it('is a no-op when nothing is persisted', async () => {
      await rehydrate();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(document.getElementById('protected-restore-panel').hidden).toBe(true);
    });

    it('preserves an exact recovery pointer without dispatch when authority proof is absent', async () => {
      const pointer = JSON.stringify({ jobId: 'job-unverified', sha256: 'e'.repeat(64) });
      localStorage.setItem(PROTECTED_RESTORE_STORAGE_KEY, pointer);
      ctx.state.experimentalFeatures.authorityVerified = false;

      await rehydrate();

      expect(fetchMock).not.toHaveBeenCalled();
      expect(localStorage.getItem(PROTECTED_RESTORE_STORAGE_KEY)).toBe(pointer);
      expect(document.getElementById('protected-restore-panel').hidden).toBe(true);
    });

    it('resumes the exact deferred preview on verified sync without duplicating the status GET', async () => {
      await flush();
      const pointer = JSON.stringify({ jobId: 'job-previewed', sha256: 'b'.repeat(64) });
      localStorage.setItem(PROTECTED_RESTORE_STORAGE_KEY, pointer);
      let resolveStatus;
      fetchMock.mockImplementationOnce(() => new Promise(resolve => { resolveStatus = resolve; }));
      fetchMock.mockResolvedValueOnce(jsonResponse(200, {
        id: 'job-previewed', status: 'previewed', sha256: 'b'.repeat(64), preview: PREVIEW
      }));
      protectedRestoreDirect.init(ctx);
      const recovering = protectedRestoreDirect.rehydrateProtectedRestoreJob();
      await flush();
      ctx.state.experimentalFeatures.authorityVerified = false;
      resolveStatus(await jsonResponse(200, {
        id: 'job-previewed', status: 'previewed', sha256: 'b'.repeat(64)
      }));
      await recovering;

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledWith('/api/backup/restore/jobs/job-previewed');
      expect(localStorage.getItem(PROTECTED_RESTORE_STORAGE_KEY)).toBe(pointer);
      expect(document.getElementById('protected-restore-panel').hidden).toBe(true);

      ctx.state.experimentalFeatures.authorityVerified = true;
      const binding = new AbortController();
      bindBackupRestoreControls(ctx, {}, { signal: binding.signal });
      syncExperimentalBackupAvailability(true);
      await flush();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock).toHaveBeenNthCalledWith(2, '/api/backup/restore/jobs/job-previewed/preview',
        expect.objectContaining({ method: 'POST' }));
      expect(document.getElementById('protected-restore-panel').hidden).toBe(false);
      expect(document.getElementById('btn-protected-restore-apply').hidden).toBe(false);
      binding.abort();
    });

    it('never clobbers an already-active in-memory job with a stale persisted record', async () => {
      fileInput();
      fetchMock.mockResolvedValueOnce(jsonResponse(409, { code: 'PROTECTED_RESTORE_JOB_REQUIRED' }));
      fetchMock.mockResolvedValueOnce(jsonResponse(201, { id: 'job-active', status: 'uploaded', sha256: 'f'.repeat(64) }));
      fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 'job-active', status: 'previewed', sha256: 'f'.repeat(64), preview: PREVIEW }));
      await dryRunRestoreArchive();
      await flush();
      fetchMock.mockClear();

      // A leftover record for a different job id must never overwrite the one already active.
      localStorage.setItem(PROTECTED_RESTORE_STORAGE_KEY, JSON.stringify({ jobId: 'job-other', sha256: 'a'.repeat(64) }));
      await rehydrate();

      expect(fetchMock).not.toHaveBeenCalled();
      const summary = document.getElementById('protected-restore-summary').textContent;
      expect(summary).toContain('fern');
    });

    it('clears the persisted record once the resumed job successfully applies', async () => {
      fileInput();
      fetchMock.mockResolvedValueOnce(jsonResponse(409, { code: 'PROTECTED_RESTORE_JOB_REQUIRED' }));
      fetchMock.mockResolvedValueOnce(jsonResponse(201, { id: 'job-1', status: 'uploaded', sha256: 'f'.repeat(64) }));
      fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 'job-1', status: 'previewed', sha256: 'f'.repeat(64), preview: PREVIEW }));
      await dryRunRestoreArchive();
      await flush();
      expect(localStorage.getItem(PROTECTED_RESTORE_STORAGE_KEY)).not.toBeNull();

      fetchMock.mockResolvedValueOnce(jsonResponse(200, {
        success: true, job_id: 'job-1', restored: { profile: 1, media: 1 }
      }));
      document.getElementById('btn-protected-restore-apply').click();
      await flush();

      expect(localStorage.getItem(PROTECTED_RESTORE_STORAGE_KEY)).toBeNull();
    });
  });

  describe('Dry Run / legacy Apply Restore never start a second upload while a protected-restore job is active', () => {
    async function establishPreviewedJob() {
      fileInput();
      fetchMock.mockResolvedValueOnce(jsonResponse(409, { code: 'PROTECTED_RESTORE_JOB_REQUIRED' }));
      fetchMock.mockResolvedValueOnce(jsonResponse(201, { id: 'job-1', status: 'uploaded', sha256: 'f'.repeat(64) }));
      fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 'job-1', status: 'previewed', sha256: 'f'.repeat(64), preview: PREVIEW }));
      await dryRunRestoreArchive();
      await flush();
    }

    async function establishInterruptedJob() {
      await establishPreviewedJob();
      fetchMock.mockResolvedValueOnce(jsonResponse(500, { code: 'RESTORE_APPLY_INTERRUPTED' }));
      fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 'job-1', status: 'interrupted', checkpoint_phase: 'baseline:json' }));
      document.getElementById('btn-protected-restore-apply').click();
      await flush();
    }

    // `applying`/`aborting` are transient statuses a keeper realistically only ever observes right
    // after a reload lands mid-apply or mid-rollback -- reproduced here the same way the reload-
    // recovery tests above do, purely through the persisted pointer + a stubbed GET-by-id response,
    // never through a scripted client-side shortcut.
    async function establishRehydratedJob(status, checkpointPhase) {
      fileInput();
      // Let the automatic (no-op, since localStorage is still empty at this point) rehydration
      // attempt that `setupDataProtectionControls()` already kicked off in this file's own
      // `beforeEach` finish resolving its dynamically-imported feature module first, so `index.js`'s
      // own lazily-loaded feature reference is already populated -- exactly as it already would be
      // in the real app, well before a keeper could click anything.
      await flush();
      localStorage.setItem(PROTECTED_RESTORE_STORAGE_KEY, JSON.stringify({ jobId: 'job-rehydrated', sha256: 'a'.repeat(64) }));
      fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 'job-rehydrated', status, sha256: 'a'.repeat(64), checkpoint_phase: checkpointPhase }));
      protectedRestoreDirect.init(ctx);
      await protectedRestoreDirect.rehydrateProtectedRestoreJob();
    }

    const jobStates = [
      ['previewed', establishPreviewedJob],
      ['interrupted', establishInterruptedJob],
      ['applying', () => establishRehydratedJob('applying', 'media:profile:started')],
      ['aborting', () => establishRehydratedJob('aborting', 'rollback:baseline')]
    ];

    it.each(jobStates)('Dry Run makes no fetch/upload and leaves the job/panel/pointer untouched while the job is %s', async (_label, establish) => {
      await establish();
      expect(document.getElementById('protected-restore-panel').hidden).toBe(false);
      const summaryBefore = document.getElementById('protected-restore-summary').textContent;
      const pointerBefore = localStorage.getItem(PROTECTED_RESTORE_STORAGE_KEY);
      fetchMock.mockClear();
      showToast.mockClear();

      // The file input still holds its original (protected-archive) selection -- Dry Run must be
      // blocked even though the keeper never changed it, exactly like the file-input guard.
      await dryRunRestoreArchive();

      expect(fetchMock).not.toHaveBeenCalled();
      expect(document.getElementById('protected-restore-panel').hidden).toBe(false);
      expect(document.getElementById('protected-restore-summary').textContent).toBe(summaryBefore);
      expect(localStorage.getItem(PROTECTED_RESTORE_STORAGE_KEY)).toBe(pointerBefore);
      expect(showToast).toHaveBeenCalledWith(expect.stringMatching(/resume or abort/i), 'error');
    });

    it.each(jobStates)('legacy Apply Restore makes no fetch/upload, never opens a confirm dialog, and leaves the job/panel/pointer untouched while the job is %s', async (_label, establish) => {
      await establish();
      expect(document.getElementById('protected-restore-panel').hidden).toBe(false);
      const pointerBefore = localStorage.getItem(PROTECTED_RESTORE_STORAGE_KEY);
      fetchMock.mockClear();
      showToast.mockClear();
      showConfirmDialog.mockClear();

      await applyRestoreArchive();

      expect(fetchMock).not.toHaveBeenCalled();
      expect(showConfirmDialog).not.toHaveBeenCalled();
      expect(document.getElementById('protected-restore-panel').hidden).toBe(false);
      expect(localStorage.getItem(PROTECTED_RESTORE_STORAGE_KEY)).toBe(pointerBefore);
      expect(showToast).toHaveBeenCalledWith(expect.stringMatching(/resume or abort/i), 'error');
    });
  });

  describe('Settings dirty-confirmation contract (matches v1 restore)', () => {
    async function reachPreviewed() {
      fileInput();
      fetchMock.mockResolvedValueOnce(jsonResponse(409, { code: 'PROTECTED_RESTORE_JOB_REQUIRED' }));
      fetchMock.mockResolvedValueOnce(jsonResponse(201, { id: 'job-1', status: 'uploaded', sha256: 'f'.repeat(64) }));
      fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 'job-1', status: 'previewed', sha256: 'f'.repeat(64), preview: PREVIEW }));
      await dryRunRestoreArchive();
      await flush();
    }

    async function reachInterrupted() {
      await reachPreviewed();
      fetchMock.mockResolvedValueOnce(jsonResponse(500, { code: 'RESTORE_APPLY_INTERRUPTED' }));
      fetchMock.mockResolvedValueOnce(jsonResponse(200, {
        id: 'job-1', status: 'interrupted', sha256: 'f'.repeat(64), checkpoint_phase: 'baseline:json'
      }));
      document.getElementById('btn-protected-restore-apply').click();
      await flush();
      expect(document.getElementById('btn-protected-restore-resume').hidden).toBe(false);
    }

    function pendingConfirmation(mock = showConfirmDialog) {
      let resolve;
      mock.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
      return () => resolve(true);
    }

    it('does not apply after account scope changes while the primary confirmation is open', async () => {
      await reachPreviewed();
      const summary = document.getElementById('protected-restore-summary').textContent;
      const pointer = localStorage.getItem(PROTECTED_RESTORE_STORAGE_KEY);
      fetchMock.mockClear();
      const confirm = pendingConfirmation();

      document.getElementById('btn-protected-restore-apply').click();
      await flush();
      ctx.state.auth.userId = 'different-owner';
      confirm();
      await flush();

      expect(fetchMock).not.toHaveBeenCalled();
      expect(document.getElementById('protected-restore-summary').textContent).toBe(summary);
      expect(localStorage.getItem(PROTECTED_RESTORE_STORAGE_KEY)).toBe(pointer);
      expect(showToast).not.toHaveBeenCalledWith(expect.stringMatching(/applied/i), 'success');
    });

    it('does not resume a replaced job after dirty-settings confirmation', async () => {
      await reachInterrupted();
      anySettingsFormDirty.mockReturnValue(true);
      const summaryBefore = document.getElementById('protected-restore-summary').textContent;
      fetchMock.mockClear();
      showConfirmDialog.mockResolvedValueOnce(true);
      const confirmDiscard = pendingConfirmation(confirmDiscardSettingsChanges);

      document.getElementById('btn-protected-restore-resume').click();
      await flush();
      expect(confirmDiscardSettingsChanges).toHaveBeenCalled();
      protectedRestoreDirect.adoptStagedProtectedRestoreJob({
        id: 'job-replaced', sha256: 'c'.repeat(64),
        preview: { ...PREVIEW, subject: { ...PREVIEW.subject, resident_id: 'moss' } }, status: 'previewed'
      });
      const replacementSummary = document.getElementById('protected-restore-summary').textContent;
      const replacementPointer = localStorage.getItem(PROTECTED_RESTORE_STORAGE_KEY);
      expect(replacementSummary).not.toBe(summaryBefore);
      confirmDiscard();
      await flush();

      expect(fetchMock).not.toHaveBeenCalled();
      expect(document.getElementById('protected-restore-summary').textContent).toBe(replacementSummary);
      expect(localStorage.getItem(PROTECTED_RESTORE_STORAGE_KEY)).toBe(replacementPointer);
      expect(showToast).not.toHaveBeenCalledWith(expect.stringMatching(/applied/i), 'success');
    });

    it('does not abort a replaced job after the primary confirmation', async () => {
      await reachInterrupted();
      fetchMock.mockClear();
      const confirm = pendingConfirmation();

      document.getElementById('btn-protected-restore-abort').click();
      await flush();
      protectedRestoreDirect.adoptStagedProtectedRestoreJob({
        id: 'job-replaced', sha256: 'd'.repeat(64), preview: PREVIEW, status: 'interrupted'
      });
      const replacementPointer = localStorage.getItem(PROTECTED_RESTORE_STORAGE_KEY);
      const replacementSummary = document.getElementById('protected-restore-summary').textContent;
      confirm();
      await flush();

      expect(fetchMock).not.toHaveBeenCalled();
      expect(document.getElementById('protected-restore-summary').textContent).toBe(replacementSummary);
      expect(localStorage.getItem(PROTECTED_RESTORE_STORAGE_KEY)).toBe(replacementPointer);
      expect(showToast).not.toHaveBeenCalledWith('Protected restore rolled back.', 'info');
    });

    it('cancels Apply when Settings are dirty and the keeper declines to discard them', async () => {
      await reachPreviewed();
      anySettingsFormDirty.mockReturnValue(true);
      confirmDiscardSettingsChanges.mockResolvedValueOnce(false);

      document.getElementById('btn-protected-restore-apply').click();
      await flush();

      expect(showConfirmDialog).toHaveBeenCalledWith(expect.objectContaining({ title: 'Apply protected restore?' }));
      expect(confirmDiscardSettingsChanges).toHaveBeenCalledWith(expect.objectContaining({ reason: 'apply this protected restore' }));
      expect(fetchMock.mock.calls.some(call => String(call[0]).endsWith('/apply'))).toBe(false);
      expect(document.getElementById('btn-protected-restore-apply').hidden).toBe(false);
    });

    it('cancels Abort when Settings are dirty and the keeper declines to discard them', async () => {
      await reachPreviewed();
      anySettingsFormDirty.mockReturnValue(true);
      confirmDiscardSettingsChanges.mockResolvedValueOnce(false);

      document.getElementById('btn-protected-restore-abort').click();
      await flush();

      expect(confirmDiscardSettingsChanges).toHaveBeenCalledWith(expect.objectContaining({ reason: 'abort this protected restore' }));
      expect(fetchMock.mock.calls.some(call => String(call[0]).endsWith('/abort'))).toBe(false);
    });

    it('cancels Resume when Settings are dirty and the keeper declines to discard them', async () => {
      await reachPreviewed();
      fetchMock.mockResolvedValueOnce(jsonResponse(500, { code: 'RESTORE_APPLY_INTERRUPTED' }));
      fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 'job-1', status: 'interrupted', checkpoint_phase: 'baseline:json' }));
      document.getElementById('btn-protected-restore-apply').click();
      await flush();
      expect(document.getElementById('btn-protected-restore-resume').hidden).toBe(false);

      anySettingsFormDirty.mockReturnValue(true);
      confirmDiscardSettingsChanges.mockResolvedValueOnce(false);
      document.getElementById('btn-protected-restore-resume').click();
      await flush();

      expect(confirmDiscardSettingsChanges).toHaveBeenCalledWith(expect.objectContaining({ reason: 'resume this protected restore' }));
      expect(fetchMock.mock.calls.filter(call => String(call[0]).endsWith('/apply'))).toHaveLength(1);
    });

    it('proceeds with Apply once the keeper confirms discarding dirty Settings edits', async () => {
      await reachPreviewed();
      anySettingsFormDirty.mockReturnValue(true);
      confirmDiscardSettingsChanges.mockResolvedValueOnce(true);
      fetchMock.mockResolvedValueOnce(jsonResponse(200, {
        success: true, job_id: 'job-1', restored: { profile: 1, media: 1 }
      }));

      document.getElementById('btn-protected-restore-apply').click();
      await flush();

      expect(confirmDiscardSettingsChanges).toHaveBeenCalled();
      const applyCall = fetchMock.mock.calls.find(call => String(call[0]).endsWith('/job-1/apply'));
      expect(applyCall).toBeDefined();
      // The post-apply Settings refresh may safely skip its OWN dirty check -- the discard above
      // already handled it, exactly like v1 Apply Restore's identical justification.
      expect(ctx.deps.refreshSettingsFormsForTerrarium).toHaveBeenCalledWith(PREVIEW.subject.terrarium_id, { confirmDirty: false });
    });

    it('never even asks about dirty Settings when there are none', async () => {
      await reachPreviewed();
      fetchMock.mockResolvedValueOnce(jsonResponse(200, {
        success: true, job_id: 'job-1', restored: { profile: 1, media: 1 }
      }));

      document.getElementById('btn-protected-restore-apply').click();
      await flush();

      expect(anySettingsFormDirty).toHaveBeenCalled();
      expect(confirmDiscardSettingsChanges).not.toHaveBeenCalled();
    });
  });

  describe('busy/leave-warning contract (matches v1 restore)', () => {
    it('marks Settings busy for the duration of Apply, then clears it', async () => {
      fileInput();
      fetchMock.mockResolvedValueOnce(jsonResponse(409, { code: 'PROTECTED_RESTORE_JOB_REQUIRED' }));
      fetchMock.mockResolvedValueOnce(jsonResponse(201, { id: 'job-1', status: 'uploaded', sha256: 'f'.repeat(64) }));
      fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 'job-1', status: 'previewed', sha256: 'f'.repeat(64), preview: PREVIEW }));
      await dryRunRestoreArchive();
      await flush();
      expect(ctx.state.dataProtectionBusy).toBe(false);

      let resolveApply;
      fetchMock.mockImplementationOnce(() => new Promise(resolve => { resolveApply = resolve; }));
      document.getElementById('btn-protected-restore-apply').click();
      await flush();

      expect(ctx.state.dataProtectionBusy).toBe(true);

      resolveApply(await jsonResponse(200, { success: true, job_id: 'job-1', restored: { profile: 1, media: 1 } }));
      await flush();

      expect(ctx.state.dataProtectionBusy).toBe(false);
    });

    it('clears the busy flag even when Apply fails', async () => {
      fileInput();
      fetchMock.mockResolvedValueOnce(jsonResponse(409, { code: 'PROTECTED_RESTORE_JOB_REQUIRED' }));
      fetchMock.mockResolvedValueOnce(jsonResponse(201, { id: 'job-1', status: 'uploaded', sha256: 'f'.repeat(64) }));
      fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 'job-1', status: 'previewed', sha256: 'f'.repeat(64), preview: PREVIEW }));
      await dryRunRestoreArchive();
      await flush();

      fetchMock.mockRejectedValueOnce(new Error('Network is unreachable.'));
      document.getElementById('btn-protected-restore-apply').click();
      await flush();

      expect(ctx.state.dataProtectionBusy).toBe(false);
    });

    it('marks Settings busy for the duration of Abort, then clears it', async () => {
      fileInput();
      fetchMock.mockResolvedValueOnce(jsonResponse(409, { code: 'PROTECTED_RESTORE_JOB_REQUIRED' }));
      fetchMock.mockResolvedValueOnce(jsonResponse(201, { id: 'job-1', status: 'uploaded', sha256: 'f'.repeat(64) }));
      fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 'job-1', status: 'previewed', sha256: 'f'.repeat(64), preview: PREVIEW }));
      await dryRunRestoreArchive();
      await flush();

      let resolveAbort;
      fetchMock.mockImplementationOnce(() => new Promise(resolve => { resolveAbort = resolve; }));
      document.getElementById('btn-protected-restore-abort').click();
      await flush();

      expect(ctx.state.dataProtectionBusy).toBe(true);

      resolveAbort(await jsonResponse(200, { id: 'job-1', success: true, status: 'aborted' }));
      await flush();

      expect(ctx.state.dataProtectionBusy).toBe(false);
    });

    it('the shared beforeunload listener warns while a protected apply is in flight', async () => {
      fileInput();
      fetchMock.mockResolvedValueOnce(jsonResponse(409, { code: 'PROTECTED_RESTORE_JOB_REQUIRED' }));
      fetchMock.mockResolvedValueOnce(jsonResponse(201, { id: 'job-1', status: 'uploaded', sha256: 'f'.repeat(64) }));
      fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 'job-1', status: 'previewed', sha256: 'f'.repeat(64), preview: PREVIEW }));
      await dryRunRestoreArchive();
      await flush();

      let resolveApply;
      fetchMock.mockImplementationOnce(() => new Promise(resolve => { resolveApply = resolve; }));
      document.getElementById('btn-protected-restore-apply').click();
      await flush();

      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);

      resolveApply(await jsonResponse(200, { success: true, job_id: 'job-1', restored: { profile: 1, media: 1 } }));
      await flush();

      const cleanEvent = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(cleanEvent);
      expect(cleanEvent.defaultPrevented).toBe(false);
    });
  });
});
