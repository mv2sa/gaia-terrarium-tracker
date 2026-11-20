import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  init as initBackupRestore,
  applyRestoreArchive,
  dryRunRestoreArchive,
  setupDataProtectionControls
} from '../../public/app/features/backup-restore/index.js';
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

  beforeEach(() => {
    localStorage.clear();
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
    protectedRestoreDirect.resetProtectedRestoreState();
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  async function flush(times = 15) {
    for (let i = 0; i < times; i += 1) await Promise.resolve();
  }

  it('leaves the normal v1 dry-run flow completely unchanged for an ordinary archive', async () => {
    fileInput('backup.zip');
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { source: 'restore_dry_run', archive: { entries: 1, files: 0 }, files: [], terrariums: [] }));
    await dryRunRestoreArchive();
    expect(fetchMock).toHaveBeenCalledWith('/api/backup/restore/dry-run', expect.objectContaining({ method: 'POST' }));
    expect(document.getElementById('protected-restore-panel').hidden).toBe(true);
    expect(document.getElementById('btn-restore-apply').hidden).toBe(false);
  });

  it('detects a protected archive from the v1 Dry Run button, uploads once, previews, and hides the v1 Apply button', async () => {
    fileInput();
    fetchMock.mockResolvedValueOnce(jsonResponse(409, { error: 'Protected resident restores require an upload-once restore job.', code: 'PROTECTED_RESTORE_JOB_REQUIRED' }));
    fetchMock.mockResolvedValueOnce(jsonResponse(201, { id: 'job-1', status: 'uploaded', sha256: 'f'.repeat(64) }));
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 'job-1', status: 'previewed', sha256: 'f'.repeat(64), preview: PREVIEW }));

    await dryRunRestoreArchive();
    await flush();

    expect(fetchMock).toHaveBeenNthCalledWith(1, '/api/backup/restore/dry-run', expect.objectContaining({ method: 'POST' }));
    expect(fetchMock).toHaveBeenNthCalledWith(2, '/api/backup/restore/jobs', expect.objectContaining({ method: 'POST' }));
    expect(fetchMock.mock.calls[2][0]).toBe('/api/backup/restore/jobs/job-1/preview');
    const uploadBody = fetchMock.mock.calls[1][1].body;
    expect(uploadBody.get('archive').name).toBe('protected.zip');

    expect(document.getElementById('protected-restore-panel').hidden).toBe(false);
    expect(document.getElementById('btn-restore-apply').hidden).toBe(true);
    const summary = document.getElementById('protected-restore-summary').textContent;
    expect(summary).toContain('gaia');
    expect(summary).toContain('fern');
    expect(summary).toContain(`Archive confirmation code: ${'f'.repeat(64)}`);
  });

  it('applies with the exact confirmed sha256/additive body and shows restored counts', async () => {
    fileInput();
    fetchMock.mockResolvedValueOnce(jsonResponse(409, { code: 'PROTECTED_RESTORE_JOB_REQUIRED' }));
    fetchMock.mockResolvedValueOnce(jsonResponse(201, { id: 'job-1', status: 'uploaded', sha256: 'f'.repeat(64) }));
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 'job-1', status: 'previewed', sha256: 'f'.repeat(64), preview: PREVIEW }));
    await dryRunRestoreArchive();
    await flush();

    fetchMock.mockResolvedValueOnce(jsonResponse(200, {
      success: true, job_id: 'job-1', archive_scope: 'protected_resident_profile', subject: PREVIEW.subject,
      actions: { baseline: 'add_archived_resident', profile: 'write', media: [{ slot: 'profile', action: 'write' }] },
      restored: { profile: 1, media: 1 }
    }));

    document.getElementById('btn-protected-restore-apply').click();
    await flush();

    expect(showConfirmDialog).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining('f'.repeat(64)),
      variant: 'danger'
    }));
    const applyCall = fetchMock.mock.calls.find(call => String(call[0]).endsWith('/job-1/apply'));
    expect(applyCall).toBeDefined();
    expect(JSON.parse(applyCall[1].body)).toEqual({ sha256: 'f'.repeat(64), mode: 'additive' });
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining('legacy profile added, 1 media file(s) added'), 'success');
  });

  it('renders the translated checkpoint phase and Resume/Abort controls when apply is interrupted', async () => {
    fileInput();
    fetchMock.mockResolvedValueOnce(jsonResponse(409, { code: 'PROTECTED_RESTORE_JOB_REQUIRED' }));
    fetchMock.mockResolvedValueOnce(jsonResponse(201, { id: 'job-1', status: 'uploaded', sha256: 'f'.repeat(64) }));
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 'job-1', status: 'previewed', sha256: 'f'.repeat(64), preview: PREVIEW }));
    await dryRunRestoreArchive();
    await flush();

    fetchMock.mockResolvedValueOnce(jsonResponse(500, { error: 'Protected restore was interrupted and requires recovery.', code: 'RESTORE_APPLY_INTERRUPTED', job_id: 'job-1' }));
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 'job-1', status: 'interrupted', checkpoint_phase: 'media:profile:started' }));

    document.getElementById('btn-protected-restore-apply').click();
    await flush();

    expect(document.getElementById('btn-protected-restore-apply').hidden).toBe(true);
    expect(document.getElementById('btn-protected-restore-resume').hidden).toBe(false);
    expect(document.getElementById('btn-protected-restore-abort').hidden).toBe(false);
    const recovery = document.getElementById('protected-restore-recovery');
    expect(recovery.hidden).toBe(false);
    expect(recovery.textContent).toContain('Restoring the profile photo');
  });

  it('aborts with a destructive confirmation, then resets the panel and restores the v1 button', async () => {
    fileInput();
    fetchMock.mockResolvedValueOnce(jsonResponse(409, { code: 'PROTECTED_RESTORE_JOB_REQUIRED' }));
    fetchMock.mockResolvedValueOnce(jsonResponse(201, { id: 'job-1', status: 'uploaded', sha256: 'f'.repeat(64) }));
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 'job-1', status: 'previewed', sha256: 'f'.repeat(64), preview: PREVIEW }));
    await dryRunRestoreArchive();
    await flush();

    fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 'job-1', success: true, status: 'aborted' }));
    document.getElementById('btn-protected-restore-abort').click();
    await flush();

    expect(showConfirmDialog).toHaveBeenCalledWith(expect.objectContaining({ variant: 'danger', confirmLabel: 'Abort & roll back' }));
    const abortCall = fetchMock.mock.calls.find(call => String(call[0]).endsWith('/job-1/abort'));
    expect(abortCall).toBeDefined();
    expect(showToast).toHaveBeenCalledWith('Protected restore rolled back.', 'info');
    expect(document.getElementById('protected-restore-panel').hidden).toBe(true);
    expect(document.getElementById('btn-restore-apply').hidden).toBe(false);
  });

  it('detects a protected archive from a direct Apply click without a prior Dry Run', async () => {
    fileInput();
    fetchMock.mockResolvedValueOnce(jsonResponse(409, { error: 'Protected resident restores require an upload-once restore job.', code: 'PROTECTED_RESTORE_JOB_REQUIRED' }));
    fetchMock.mockResolvedValueOnce(jsonResponse(201, { id: 'job-2', status: 'uploaded', sha256: 'c'.repeat(64) }));
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 'job-2', status: 'previewed', sha256: 'c'.repeat(64), preview: { ...PREVIEW, confirmation_hash: 'c'.repeat(64) } }));

    await applyRestoreArchive();
    await flush();

    expect(fetchMock).toHaveBeenNthCalledWith(1, '/api/backup/restore/apply', expect.objectContaining({ method: 'POST' }));
    expect(document.getElementById('protected-restore-panel').hidden).toBe(false);
  });

  it('reports a friendly error and never renders a panel when the upload-once job itself fails', async () => {
    fileInput();
    fetchMock.mockResolvedValueOnce(jsonResponse(409, { code: 'PROTECTED_RESTORE_JOB_REQUIRED' }));
    fetchMock.mockResolvedValueOnce(jsonResponse(500, { error: 'Staging disk is full.' }));

    await dryRunRestoreArchive();
    await flush();

    expect(showToast).toHaveBeenCalledWith('Staging disk is full.', 'error');
    expect(document.getElementById('protected-restore-panel').hidden).toBe(true);
  });

  it('reports a friendly error when the upload succeeds but the preview call fails', async () => {
    fileInput();
    fetchMock.mockResolvedValueOnce(jsonResponse(409, { code: 'PROTECTED_RESTORE_JOB_REQUIRED' }));
    fetchMock.mockResolvedValueOnce(jsonResponse(201, { id: 'job-3', status: 'uploaded', sha256: 'd'.repeat(64) }));
    fetchMock.mockResolvedValueOnce(jsonResponse(422, { error: 'Archive failed manifest validation.' }));

    await dryRunRestoreArchive();
    await flush();

    expect(showToast).toHaveBeenCalledWith('Archive failed manifest validation.', 'error');
    expect(document.getElementById('protected-restore-panel').hidden).toBe(true);
  });

  it('rejects a new file selection while a protected-restore job is active, preserving the job/panel/pointer and showing guidance', async () => {
    fileInput();
    fetchMock.mockResolvedValueOnce(jsonResponse(409, { code: 'PROTECTED_RESTORE_JOB_REQUIRED' }));
    fetchMock.mockResolvedValueOnce(jsonResponse(201, { id: 'job-1', status: 'uploaded', sha256: 'f'.repeat(64) }));
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 'job-1', status: 'previewed', sha256: 'f'.repeat(64), preview: PREVIEW }));
    await dryRunRestoreArchive();
    await flush();
    expect(document.getElementById('protected-restore-panel').hidden).toBe(false);
    expect(localStorage.getItem(PROTECTED_RESTORE_STORAGE_KEY)).not.toBeNull();

    fileInput('a-different-archive.zip');
    fetchMock.mockClear();
    document.getElementById('restore-archive-file').dispatchEvent(new Event('change', { bubbles: true }));

    // The active job, its panel, and its reload-recovery pointer are all left completely
    // untouched -- no reset(), no new job request -- and normal guidance is shown to Resume or
    // Abort first instead.
    expect(fetchMock).not.toHaveBeenCalled();
    expect(document.getElementById('protected-restore-panel').hidden).toBe(false);
    expect(document.getElementById('btn-restore-apply').hidden).toBe(true);
    expect(localStorage.getItem(PROTECTED_RESTORE_STORAGE_KEY)).not.toBeNull();
    const summary = document.getElementById('protected-restore-summary').textContent;
    expect(summary).toContain('fern');
    expect(showToast).toHaveBeenCalledWith(expect.stringMatching(/resume or abort/i), 'error');
    // Only the newly (rejected) selected file is discarded from the plain input.
    expect(document.getElementById('restore-archive-file').value).toBe('');
  });

  it('an interrupted protected-restore job also rejects a new file selection instead of silently forgetting it', async () => {
    fileInput();
    fetchMock.mockResolvedValueOnce(jsonResponse(409, { code: 'PROTECTED_RESTORE_JOB_REQUIRED' }));
    fetchMock.mockResolvedValueOnce(jsonResponse(201, { id: 'job-1', status: 'uploaded', sha256: 'f'.repeat(64) }));
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 'job-1', status: 'previewed', sha256: 'f'.repeat(64), preview: PREVIEW }));
    await dryRunRestoreArchive();
    await flush();

    fetchMock.mockResolvedValueOnce(jsonResponse(500, { code: 'RESTORE_APPLY_INTERRUPTED' }));
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 'job-1', status: 'interrupted', checkpoint_phase: 'baseline:json' }));
    document.getElementById('btn-protected-restore-apply').click();
    await flush();
    expect(document.getElementById('btn-protected-restore-resume').hidden).toBe(false);

    fetchMock.mockClear();
    fileInput('another.zip');
    document.getElementById('restore-archive-file').dispatchEvent(new Event('change', { bubbles: true }));

    expect(fetchMock).not.toHaveBeenCalled();
    expect(document.getElementById('btn-protected-restore-resume').hidden).toBe(false);
    expect(document.getElementById('btn-protected-restore-abort').hidden).toBe(false);
    expect(showToast).toHaveBeenCalledWith(expect.stringMatching(/resume or abort/i), 'error');
  });

  it('a stale change on the file input is a no-op once no protected-restore job is active', () => {
    document.getElementById('restore-archive-file').dispatchEvent(new Event('change', { bubbles: true }));
    expect(document.getElementById('protected-restore-panel').hidden).toBe(true);
  });

  it('never opens a confirmation dialog for Apply/Resume/Abort when no protected-restore job is active', () => {
    document.getElementById('btn-protected-restore-apply').click();
    document.getElementById('btn-protected-restore-resume').click();
    document.getElementById('btn-protected-restore-abort').click();
    expect(showConfirmDialog).not.toHaveBeenCalled();
  });

  it('leaves the job untouched when the destructive Apply confirmation is cancelled', async () => {
    fileInput();
    fetchMock.mockResolvedValueOnce(jsonResponse(409, { code: 'PROTECTED_RESTORE_JOB_REQUIRED' }));
    fetchMock.mockResolvedValueOnce(jsonResponse(201, { id: 'job-1', status: 'uploaded', sha256: 'f'.repeat(64) }));
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 'job-1', status: 'previewed', sha256: 'f'.repeat(64), preview: PREVIEW }));
    await dryRunRestoreArchive();
    await flush();

    showConfirmDialog.mockResolvedValueOnce(false);
    document.getElementById('btn-protected-restore-apply').click();
    await flush();

    expect(fetchMock.mock.calls.some(call => String(call[0]).endsWith('/apply'))).toBe(false);
    expect(document.getElementById('btn-protected-restore-apply').hidden).toBe(false);
  });

  it('leaves the job untouched when the destructive Abort confirmation is cancelled', async () => {
    fileInput();
    fetchMock.mockResolvedValueOnce(jsonResponse(409, { code: 'PROTECTED_RESTORE_JOB_REQUIRED' }));
    fetchMock.mockResolvedValueOnce(jsonResponse(201, { id: 'job-1', status: 'uploaded', sha256: 'f'.repeat(64) }));
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 'job-1', status: 'previewed', sha256: 'f'.repeat(64), preview: PREVIEW }));
    await dryRunRestoreArchive();
    await flush();

    showConfirmDialog.mockResolvedValueOnce(false);
    document.getElementById('btn-protected-restore-abort').click();
    await flush();

    expect(fetchMock.mock.calls.some(call => String(call[0]).endsWith('/abort'))).toBe(false);
  });

  it('reports a friendly error and preserves the interrupted state when Apply throws a network error', async () => {
    fileInput();
    fetchMock.mockResolvedValueOnce(jsonResponse(409, { code: 'PROTECTED_RESTORE_JOB_REQUIRED' }));
    fetchMock.mockResolvedValueOnce(jsonResponse(201, { id: 'job-1', status: 'uploaded', sha256: 'f'.repeat(64) }));
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 'job-1', status: 'previewed', sha256: 'f'.repeat(64), preview: PREVIEW }));
    await dryRunRestoreArchive();
    await flush();

    fetchMock.mockRejectedValueOnce(new Error('Network is unreachable.'));
    document.getElementById('btn-protected-restore-apply').click();
    await flush();

    expect(showToast).toHaveBeenCalledWith('Network is unreachable.', 'error');
    expect(document.getElementById('btn-protected-restore-apply').disabled).toBe(false);
  });

  it('reports a friendly error when Abort completes the request but the job does not actually report aborted', async () => {
    fileInput();
    fetchMock.mockResolvedValueOnce(jsonResponse(409, { code: 'PROTECTED_RESTORE_JOB_REQUIRED' }));
    fetchMock.mockResolvedValueOnce(jsonResponse(201, { id: 'job-1', status: 'uploaded', sha256: 'f'.repeat(64) }));
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 'job-1', status: 'previewed', sha256: 'f'.repeat(64), preview: PREVIEW }));
    await dryRunRestoreArchive();
    await flush();

    fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 'job-1', status: 'interrupted', error: 'Still recovering.' }));
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 'job-1', status: 'interrupted', checkpoint_phase: 'baseline:json' }));
    document.getElementById('btn-protected-restore-abort').click();
    await flush();

    expect(showToast).toHaveBeenCalledWith('Still recovering.', 'error');
    expect(document.getElementById('protected-restore-recovery')).toHaveProperty('hidden', false);
  });

  it('reports a friendly error when Abort itself throws a network error', async () => {
    fileInput();
    fetchMock.mockResolvedValueOnce(jsonResponse(409, { code: 'PROTECTED_RESTORE_JOB_REQUIRED' }));
    fetchMock.mockResolvedValueOnce(jsonResponse(201, { id: 'job-1', status: 'uploaded', sha256: 'f'.repeat(64) }));
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 'job-1', status: 'previewed', sha256: 'f'.repeat(64), preview: PREVIEW }));
    await dryRunRestoreArchive();
    await flush();

    fetchMock.mockRejectedValueOnce(new Error('Connection reset.'));
    document.getElementById('btn-protected-restore-abort').click();
    await flush();

    expect(showToast).toHaveBeenCalledWith('Connection reset.', 'error');
    expect(document.getElementById('btn-protected-restore-abort').disabled).toBe(false);
  });

  it('leaves an interrupted job untouched when the Resume confirmation is cancelled', async () => {
    fileInput();
    fetchMock.mockResolvedValueOnce(jsonResponse(409, { code: 'PROTECTED_RESTORE_JOB_REQUIRED' }));
    fetchMock.mockResolvedValueOnce(jsonResponse(201, { id: 'job-1', status: 'uploaded', sha256: 'f'.repeat(64) }));
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 'job-1', status: 'previewed', sha256: 'f'.repeat(64), preview: PREVIEW }));
    await dryRunRestoreArchive();
    await flush();

    fetchMock.mockResolvedValueOnce(jsonResponse(500, { code: 'RESTORE_APPLY_INTERRUPTED' }));
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 'job-1', status: 'interrupted', checkpoint_phase: 'baseline:json' }));
    document.getElementById('btn-protected-restore-apply').click();
    await flush();
    expect(document.getElementById('btn-protected-restore-resume').hidden).toBe(false);

    showConfirmDialog.mockResolvedValueOnce(false);
    document.getElementById('btn-protected-restore-resume').click();
    await flush();

    expect(showConfirmDialog).toHaveBeenCalledWith(expect.objectContaining({ title: 'Resume the interrupted restore?' }));
    expect(fetchMock.mock.calls.filter(call => String(call[0]).endsWith('/apply'))).toHaveLength(1);
  });

  it('confirming Resume re-applies the same interrupted job to completion', async () => {
    fileInput();
    fetchMock.mockResolvedValueOnce(jsonResponse(409, { code: 'PROTECTED_RESTORE_JOB_REQUIRED' }));
    fetchMock.mockResolvedValueOnce(jsonResponse(201, { id: 'job-1', status: 'uploaded', sha256: 'f'.repeat(64) }));
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 'job-1', status: 'previewed', sha256: 'f'.repeat(64), preview: PREVIEW }));
    await dryRunRestoreArchive();
    await flush();

    fetchMock.mockResolvedValueOnce(jsonResponse(500, { code: 'RESTORE_APPLY_INTERRUPTED' }));
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { id: 'job-1', status: 'interrupted', checkpoint_phase: 'baseline:json' }));
    document.getElementById('btn-protected-restore-apply').click();
    await flush();
    expect(document.getElementById('btn-protected-restore-resume').hidden).toBe(false);

    fetchMock.mockResolvedValueOnce(jsonResponse(200, {
      success: true, job_id: 'job-1', restored: { profile: 1, media: 1 }
    }));
    document.getElementById('btn-protected-restore-resume').click();
    await flush();

    expect(showToast).toHaveBeenCalledWith(expect.stringContaining('legacy profile added'), 'success');
    expect(document.getElementById('btn-protected-restore-resume').hidden).toBe(true);
  });

});
