import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStagedRestoreController } from '../../public/app/features/backup-restore/staged-restore.js';
import * as protectedRestore from '../../public/app/features/backup-restore/protected-restore.js';
import { experimentalIdentityKey } from '../../public/app/core/experimental-access.js';
import { bindIdleReturn, hasUnsavedDrafts } from '../../public/app/core/idle-return.js';

function verifyProtectedScope(ctx) {
  ctx.state.auth = { enabled: true, authenticated: true, role: 'owner', userId: 'synthetic-verified-owner' };
  ctx.state.experimentalFeatures = { features: { blue_whale: true }, authorityVerified: true, identity: experimentalIdentityKey(ctx) };
}

const source = fs.readFileSync('public/html/14-tab-settings-data-protection-support-manage.html', 'utf8');
const hash = 'c'.repeat(64);
const preview = {
  archive_scope: 'selective',
  checksum_verified: true,
  selection: { terrariums: ['fern'], categories: ['core'] },
  categories: [{ id: 'core', status: 'included' }],
  files: [{ path: 'notes/fern/config.json', action: 'write' }],
  terrariums: [{ id: 'fern', name: 'Fern enclosure', action: 'create' }]
};
const job = (extra = {}) => ({ id: 'restore-staged-1', sha256: hash, status: 'previewed', ...extra });
const response = (data, ok = true) => ({ ok, json: async () => data });

describe('Live staged and protected restore draft completion (#969)', () => {
  let dispose;
  let stopIdle;

  beforeEach(() => {
    document.body.innerHTML = `
      <div id="unrelated-section" data-draft-policy="fields" data-draft-owner="settings" data-draft-surface="settings">
        <input id="unrelated-draft" value="initial">
      </div>
      ${source}
    `;
    document.getElementById('data-protection-section').hidden = false;

    stopIdle = bindIdleReturn({ state: {}, deps: {} }, {
      reload: vi.fn(),
      rendered: field => !field.closest('[hidden]')
    });
  });

  afterEach(() => {
    dispose?.();
    dispose = null;
    stopIdle?.();
    stopIdle = null;
    window.localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.replaceChildren();
  });

  function setupStagedFixture() {
    document.getElementById('data-protection-section').hidden = false;
    const ctx = { state: { backupAvailabilityKnown: true, experimentalFeatures: { features: { blue_whale: true } }, evidenceEpoch: 0 } };
    const ports = {
      document,
      window,
      fetch: vi.fn(),
      currentRole: vi.fn(() => 'owner'),
      isExperimentalEnabled: vi.fn(() => true),
      isRecoveryAllowed: vi.fn(() => false),
      showToast: vi.fn(),
      showConfirmDialog: vi.fn().mockResolvedValue(true),
      anySettingsFormDirty: vi.fn(() => false),
      confirmDiscardSettingsChanges: vi.fn().mockResolvedValue(true),
      onApplied: vi.fn().mockResolvedValue(true),
      adoptProtectedJob: vi.fn(),
      isProtectedActive: vi.fn(() => false),
      syncExport: vi.fn(),
      getManagedRestoreSelections: vi.fn(() => []),
      confirmRestoreMaterial: vi.fn().mockResolvedValue(null),
      cancelRestoreMaterial: vi.fn(),
      refreshKeyStatus: vi.fn()
    };
    const controller = createStagedRestoreController(ctx, ports);
    dispose = controller.bind();

    const fileInput = document.getElementById('restore-archive-file');
    const modeSelect = document.getElementById('restore-mode');
    const file = new File(['synthetic zip'], 'backup.zip', { type: 'application/zip' });

    fileInput.focus();
    Object.defineProperty(fileInput, 'files', { value: [file], configurable: true });
    fileInput.dispatchEvent(new Event('input', { bubbles: true }));
    fileInput.dispatchEvent(new Event('change', { bubbles: true }));

    modeSelect.focus();
    modeSelect.value = 'overwrite';
    modeSelect.dispatchEvent(new Event('input', { bubbles: true }));
    modeSelect.dispatchEvent(new Event('change', { bubbles: true }));

    controller.sync();

    return { ctx, ports, controller, fileInput, modeSelect, file };
  }

  it('cleans unchanged submitted fields upon successful apply while retaining unrelated drafts', async () => {
    const f = setupStagedFixture();

    // Create an unrelated draft
    const unrelated = document.getElementById('unrelated-draft');
    unrelated.focus();
    unrelated.value = 'edited unrelated';
    unrelated.dispatchEvent(new Event('input', { bubbles: true }));

    expect(hasUnsavedDrafts()).toBe(true);

    // Stage preview
    f.ports.fetch
      .mockResolvedValueOnce(response(job({ status: 'uploaded' })))
      .mockResolvedValueOnce(response(job({ preview })));
    await f.controller.preview();

    expect(f.ctx.state.dataProtectionBusy).toBe(false);

    // Apply restore
    f.ports.fetch.mockResolvedValueOnce(response({ success: true, job_id: 'restore-staged-1', mode: 'overwrite', files_written: ['notes/fern/config.json'], preview }));
    await f.controller.apply();

    expect(f.ports.onApplied).toHaveBeenCalledOnce();

    // Restore fields are clean; unrelated draft remains protected
    expect(hasUnsavedDrafts()).toBe(true);

    // Reverting unrelated draft clears all drafts
    unrelated.value = 'initial';
    unrelated.dispatchEvent(new Event('input', { bubbles: true }));
    expect(hasUnsavedDrafts()).toBe(false);
  });

  it('preserves newer replacement archive and mode when edited after stage/apply', async () => {
    const f = setupStagedFixture();

    f.ports.fetch
      .mockResolvedValueOnce(response(job({ status: 'uploaded' })))
      .mockResolvedValueOnce(response(job({ preview })));
    await f.controller.preview();

    f.ports.fetch.mockResolvedValueOnce(response({ success: true, job_id: 'restore-staged-1', mode: 'overwrite', files_written: ['notes/fern/config.json'], preview }));
    await f.controller.apply();

    // Now user switches restore-mode to a newer value
    f.modeSelect.focus();
    f.modeSelect.value = 'additive';
    f.modeSelect.dispatchEvent(new Event('input', { bubbles: true }));
    f.modeSelect.dispatchEvent(new Event('change', { bubbles: true }));

    // Newer value is recognized as a fresh draft
    expect(hasUnsavedDrafts()).toBe(true);
  });

  it('keeps restore draft when apply results in persistence_warning or completion_pending', async () => {
    const f = setupStagedFixture();

    f.ports.fetch
      .mockResolvedValueOnce(response(job({ status: 'uploaded' })))
      .mockResolvedValueOnce(response(job({ preview })));
    await f.controller.preview();

    expect(hasUnsavedDrafts()).toBe(true);

    // Return apply with persistence_warning
    f.ports.fetch.mockResolvedValueOnce(response({
      success: true,
      job_id: 'restore-staged-1',
      mode: 'overwrite',
      files_written: ['notes/fern/config.json'],
      persistence_warning: { code: 'RESTORE_APPLY_PERSIST_FAILED' },
      completion_pending: true,
      preview
    }));
    await f.controller.apply();

    // Draft is NOT cleaned because completion is still pending
    expect(hasUnsavedDrafts()).toBe(true);
  });

  const jobs = '/api/backup/restore/jobs';
  const staged = `${jobs}/${job().id}`;
  const statusRead = ['GET', staged];
  const cancelSequence = [
    ['POST', jobs], ['POST', `${staged}/preview`], ['POST', `${staged}/abort`], statusRead
  ];
  const requests = f => f.ports.fetch.mock.calls.map(([url, { method = 'GET' }]) => [method, url]);
  const aborted = { id: job().id, status: 'aborted' };
  const unusedStatus = () => response(job({
    ...aborted, mode: null, restore_scope: 'selective', recovery_required: false,
    files_written_count: 0, live_writes_performed: false
  }));

  async function stageWithUnrelatedDraft() {
    const f = setupStagedFixture();

    // Unrelated draft outside
    const unrelated = document.getElementById('unrelated-draft');
    unrelated.focus();
    unrelated.value = 'unrelated-must-stay';
    unrelated.dispatchEvent(new Event('input', { bubbles: true }));

    f.ports.fetch
      .mockResolvedValueOnce(response(job({ status: 'uploaded' })))
      .mockResolvedValueOnce(response(job({ preview })));
    await f.controller.preview();
    return { f, unrelated };
  }

  it('commits canceled selection on explicit abort and does not clear unrelated drafts', async () => {
    const { f, unrelated } = await stageWithUnrelatedDraft();
    expect(hasUnsavedDrafts()).toBe(true);
    expect(hasUnsavedDrafts({ owner: 'backup-restore' })).toBe(true);

    // Only the status read can confirm that the canceled archive wrote nothing.
    f.ports.fetch.mockResolvedValueOnce(response(aborted)).mockResolvedValueOnce(unusedStatus());
    await f.controller.cancel();
    expect(requests(f)).toEqual(cancelSequence);
    expect(f.ports.onApplied).not.toHaveBeenCalled();
    expect(hasUnsavedDrafts({ owner: 'backup-restore' })).toBe(false);

    // Restore fields are released/cleaned; unrelated draft remains protected
    expect(hasUnsavedDrafts()).toBe(true);

    unrelated.value = 'initial';
    unrelated.dispatchEvent(new Event('input', { bubbles: true }));
    expect(hasUnsavedDrafts()).toBe(false);
  });

  it('keeps the selection after an unavailable status and preserves a newer draft during the read-only retry', async () => {
    const { f, unrelated } = await stageWithUnrelatedDraft();
    f.ports.fetch.mockResolvedValueOnce(response(aborted)).mockRejectedValueOnce(new Error('offline'));
    await f.controller.cancel();
    expect(requests(f)).toEqual(cancelSequence);

    unrelated.value = 'initial';
    unrelated.dispatchEvent(new Event('input', { bubbles: true }));
    expect(hasUnsavedDrafts({ owner: 'settings' })).toBe(false);
    expect(hasUnsavedDrafts({ owner: 'backup-restore' })).toBe(true);
    expect(f.controller.active()).toBe(true);

    const read = Promise.withResolvers();
    f.ports.fetch.mockReturnValueOnce(read.promise);
    const refresh = f.controller.refresh();
    expect(f.fileInput.disabled).toBe(true);
    expect(f.modeSelect.disabled).toBe(true);
    expect(hasUnsavedDrafts({ owner: 'backup-restore' })).toBe(true);
    unrelated.focus();
    unrelated.value = 'edited during refresh';
    unrelated.dispatchEvent(new Event('input', { bubbles: true }));
    read.resolve(unusedStatus());
    await refresh;

    expect(requests(f)).toEqual([...cancelSequence, statusRead]);
    expect(f.ports.onApplied).not.toHaveBeenCalled();
    expect(f.controller.active()).toBe(false);
    expect(hasUnsavedDrafts({ owner: 'backup-restore' })).toBe(false);
    expect(unrelated.value).toBe('edited during refresh');
    expect(hasUnsavedDrafts({ owner: 'settings' })).toBe(true);
    unrelated.value = 'initial';
    unrelated.dispatchEvent(new Event('input', { bubbles: true }));
    expect(hasUnsavedDrafts()).toBe(false);
  });

  it('cleans restore fields upon authoritative protected restore apply and abort', async () => {
    const fileInput = document.getElementById('restore-archive-file');
    const modeSelect = document.getElementById('restore-mode');
    const file = new File(['synthetic protected zip'], 'protected.zip', { type: 'application/zip' });

    fileInput.focus();
    Object.defineProperty(fileInput, 'files', { value: [file], configurable: true });
    fileInput.dispatchEvent(new Event('input', { bubbles: true }));

    modeSelect.focus();
    modeSelect.value = 'additive';
    modeSelect.dispatchEvent(new Event('input', { bubbles: true }));

    expect(hasUnsavedDrafts()).toBe(true);

    const ctx = {
      state: { evidenceEpoch: 0, activeTerrarium: 'gaia' },
      deps: {
        document,
        window,
        showToast: vi.fn(),
        showConfirmDialog: vi.fn().mockResolvedValue(true),
        readJsonResponse: resp => resp.json(),
        fetchTerrariums: vi.fn().mockResolvedValue({}),
        applyTerrariumSettings: vi.fn(),
        fetchConfig: vi.fn().mockResolvedValue({}),
        refreshSettingsFormsForTerrarium: vi.fn().mockResolvedValue(),
        anySettingsFormDirty: () => false,
        confirmDiscardSettingsChanges: () => Promise.resolve(true)
      },
      actions: {}
    };

    verifyProtectedScope(ctx);
    protectedRestore.init(ctx);
    protectedRestore.setupProtectedRestoreControls();
    protectedRestore.adoptStagedProtectedRestoreJob({
      id: 'job-prot-1',
      sha256: hash,
      preview: { archive_scope: 'protected_resident_profile', subject: { terrarium_id: 'gaia' } },
      status: 'previewed'
    });

    const fetchMock = vi.fn().mockResolvedValue(response({
      ok: true,
      restored: { profile: true, media: 2 }
    }));
    vi.stubGlobal('fetch', fetchMock);

    // Apply protected restore
    const applyBtn = document.getElementById('btn-protected-restore-apply');
    applyBtn.click();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());

    // Successfully applied protected restore cleans restore fields
    expect(hasUnsavedDrafts()).toBe(false);

    // Now test abort flow: re-dirty mode select and adopt an interrupted job
    modeSelect.focus();
    modeSelect.value = 'overwrite';
    modeSelect.dispatchEvent(new Event('input', { bubbles: true }));
    expect(hasUnsavedDrafts()).toBe(true);

    protectedRestore.adoptStagedProtectedRestoreJob({
      id: 'job-prot-2',
      sha256: hash,
      preview: { archive_scope: 'protected_resident_profile', subject: { terrarium_id: 'gaia' } },
      status: 'interrupted'
    });

    fetchMock.mockResolvedValueOnce(response({ status: 'aborted' }));
    const abortBtn = document.getElementById('btn-protected-restore-abort');
    abortBtn.click();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    expect(hasUnsavedDrafts()).toBe(false);
  });

  it('a protected response cannot clean drafts after its request context changes', async () => {
    const input = document.getElementById('restore-archive-file');
    input.focus();
    Object.defineProperty(input, 'files', { value: [new File(['synthetic'], 'pending.zip')], configurable: true });
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const showToast = vi.fn();
    const ctx = { state: { evidenceEpoch: 0 }, deps: { document, window, showToast,
      showConfirmDialog: async () => true, readJsonResponse: r => r.json(),
      anySettingsFormDirty: () => false, fetchTerrariums: async () => {}, fetchConfig: async () => {},
      applyTerrariumSettings: () => {}, refreshSettingsFormsForTerrarium: async () => {} }, actions: {} };
    verifyProtectedScope(ctx);
    protectedRestore.init(ctx); protectedRestore.setupProtectedRestoreControls();
    protectedRestore.adoptStagedProtectedRestoreJob({ id: 'context-job', sha256: hash, preview: { archive_scope: 'protected_resident_profile' }, status: 'previewed' });
    let resolveBody;
    const body = new Promise(resolve => { resolveBody = resolve; });
    const fetchMock = vi.fn(async () => ({ ok: true, json: () => body }));
    vi.stubGlobal('fetch', fetchMock);
    document.getElementById('btn-protected-restore-apply').click();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    ctx.state.evidenceEpoch++;
    resolveBody({ restored: { profile: true, media: 0 } });
    await vi.waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.any(String), 'success'));
    expect(hasUnsavedDrafts()).toBe(true);
  });
});
