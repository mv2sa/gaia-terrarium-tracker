import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBackupKeyOwnerWorkflow } from '../../public/app/features/backup-restore/owner-workflow.js';
import { createStagedRestoreController } from '../../public/app/features/backup-restore/staged-restore.js';
import { HASH, RESTORE_JOB, SOURCE_SECRET, html, installBrowserCrypto, ownerContextState, response, stagedJob, stagedPreview } from './backup-owner-test-fixtures.js';

function setupStaged({ experimental = true, recoveryAllowed = false, fetchImpl, createController = true } = {}) {
  document.body.innerHTML = html;
  document.getElementById('data-protection-section').hidden = false;
  const ctx = { state: { ...ownerContextState(), experimentalFeatures: { status: experimental ? 'on' : 'off', enabled: experimental } } };
  const fetch = vi.fn(fetchImpl || (async () => response({})));
  const ports = {
    document, window, fetch, currentRole: () => 'owner', showToast: vi.fn(),
    showConfirmDialog: vi.fn().mockResolvedValue(true), anySettingsFormDirty: () => false,
    confirmDiscardSettingsChanges: vi.fn().mockResolvedValue(true), onApplied: vi.fn(), adoptProtectedJob: vi.fn(),
    isProtectedActive: () => false, syncExport: vi.fn(), getManagedRestoreSelections: () => [],
    confirmRestoreMaterial: vi.fn(), cancelRestoreMaterial: vi.fn(), refreshKeyStatus: vi.fn(),
    isExperimentalEnabled: () => experimental, isRecoveryAllowed: () => recoveryAllowed
  };
  const controller = createController ? createStagedRestoreController(ctx, ports) : null;
  const dispose = controller?.bind() || (() => {});
  return { ctx, fetch, ports, controller, dispose };
}

afterEach(() => {
  window.localStorage.clear();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('experimental recovery regressions', () => {
  it.each(['applied', 'aborted'])('does not POST a new restore job from terminal %s recovery while off', async status => {
    const flow = setupStaged({ experimental: false, recoveryAllowed: true });
    flow.controller.model.job = { id: RESTORE_JOB, sha256: HASH, status, mode: 'overwrite' };
    Object.defineProperty(document.getElementById('restore-archive-file'), 'files', {
      configurable: true, value: [new File(['replacement'], 'replacement.zip')]
    });
    flow.controller.sync();
    await flow.controller.preview();
    await flow.controller.apply();
    expect(flow.fetch.mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(0);
    expect(flow.controller.model.job.status).toBe(status);
    flow.dispose();
  });

  it('recovers an interrupted encrypted job off with matching recovery material and fresh Owner confirmation', async () => {
    installBrowserCrypto();
    const confirmations = [];
    const restoreCalls = [];
    const flow = setupStaged({
      experimental: false,
      recoveryAllowed: true,
      createController: false,
      fetchImpl: async (path, options = {}) => {
        if (path === `/api/backup/restore/jobs/${RESTORE_JOB}`) return response(stagedJob({ status: 'interrupted', mode: 'overwrite' }));
        if (path === '/api/backup/keys/confirm') {
          confirmations.push(JSON.parse(options.body));
          return response({ grant: 'fresh-restore-grant', expiresAt: new Date(Date.now() + 300000).toISOString() });
        }
        if (path.endsWith('/preview') && options.method === 'POST') {
          restoreCalls.push(JSON.parse(options.body));
          return response({ ...stagedJob({ status: 'previewed' }), preview: stagedPreview() });
        }
        return response({});
      }
    });
    const owner = createBackupKeyOwnerWorkflow(flow.ctx, {
      document, window, fetch: flow.fetch, currentRole: () => 'owner',
      isExperimentalEnabled: () => false, isRecoveryAllowed: () => true,
      onStatusChange: () => flow.controller?.sync()
    });
    owner.bind();
    const staged = createStagedRestoreController(flow.ctx, {
      ...flow.ports,
      getManagedRestoreSelections: () => owner.getManagedRestoreSelections(),
      confirmRestoreMaterial: options => owner.confirmRestoreMaterial(options),
      cancelRestoreMaterial: () => owner.cancelRestoreMaterial(),
      refreshKeyStatus: () => owner.refresh()
    });
    const dispose = staged.bind();
    window.localStorage.setItem('terrarium_selective_restore_job_v2', JSON.stringify({ id: RESTORE_JOB, sha256: HASH, mode: 'overwrite' }));
    await staged.recover();
    expect(staged.model.job.status).toBe('interrupted');

    const bytes = new TextEncoder().encode(`{"synthetic":"${SOURCE_SECRET}"}`);
    let files = [{ name: 'matching-recovery.json', size: bytes.length, arrayBuffer: async () => bytes.slice().buffer }];
    const recoveryInput = document.getElementById('restore-recovery-file');
    Object.defineProperty(recoveryInput, 'files', { configurable: true, get: () => files });
    Object.defineProperty(recoveryInput, 'value', { configurable: true, get: () => files.length ? 'C:\\fakepath\\matching-recovery.json' : '', set: value => { if (!value) files = []; } });
    const source = document.querySelector('[name="restore-material-source"][value="recovery-file"]');
    source.checked = true;
    source.dispatchEvent(new Event('change', { bubbles: true }));

    const preview = staged.preview();
    await vi.waitFor(() => expect(document.getElementById('backup-key-confirmation').hidden).toBe(false));
    document.getElementById('backup-key-password').value = 'fresh Owner password';
    document.getElementById('backup-key-confirmation').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await preview;

    expect(flow.fetch.mock.calls.filter(([, options]) => options?.body instanceof FormData)).toHaveLength(0);
    expect(confirmations[0].request).toMatchObject({ type: 'RESTORE_MATERIAL', jobId: RESTORE_JOB, sha256: HASH, phase: 'preview' });
    expect(restoreCalls[0]).toMatchObject({ sha256: HASH, recoveryFile: `{"synthetic":"${SOURCE_SECRET}"}`, keyConfirmation: { grant: 'fresh-restore-grant' } });
    expect(flow.fetch.mock.calls.some(([path, options]) => path === '/api/backup/restore/jobs' && options?.method === 'POST')).toBe(false);
    expect(JSON.stringify(flow.ctx.state)).not.toContain(SOURCE_SECRET);
    dispose();
    flow.dispose();
  });

  it('does not dispatch restore material when Owner confirmation is refused', async () => {
    installBrowserCrypto();
    const calls = [];
    const flow = setupStaged({
      experimental: false,
      recoveryAllowed: true,
      createController: false,
      fetchImpl: async (path, options = {}) => {
        if (path === `/api/backup/restore/jobs/${RESTORE_JOB}`) return response(stagedJob({ status: 'interrupted', mode: 'overwrite' }));
        if (path === '/api/backup/keys/confirm') { calls.push(path); return response({ error: 'refused' }, false, 403); }
        if (path.endsWith('/preview') && options.method === 'POST') calls.push(path);
        return response({});
      }
    });
    const owner = createBackupKeyOwnerWorkflow(flow.ctx, {
      document, window, fetch: flow.fetch, currentRole: () => 'owner', isExperimentalEnabled: () => false,
      isRecoveryAllowed: () => true, onStatusChange: () => flow.controller?.sync()
    });
    owner.bind();
    const staged = createStagedRestoreController(flow.ctx, { ...flow.ports,
      getManagedRestoreSelections: () => owner.getManagedRestoreSelections(),
      confirmRestoreMaterial: options => owner.confirmRestoreMaterial(options),
      cancelRestoreMaterial: () => owner.cancelRestoreMaterial(), refreshKeyStatus: () => owner.refresh() });
    const dispose = staged.bind();
    window.localStorage.setItem('terrarium_selective_restore_job_v2', JSON.stringify({ id: RESTORE_JOB, sha256: HASH, mode: 'overwrite' }));
    await staged.recover();
    const source = document.querySelector('[name="restore-material-source"][value="recovery-file"]');
    const recoveryInput = document.getElementById('restore-recovery-file');
    const bytes = new TextEncoder().encode('{"synthetic":"matching"}');
    let files = [{ size: bytes.length, arrayBuffer: async () => bytes.slice().buffer }];
    Object.defineProperty(recoveryInput, 'files', { configurable: true, get: () => files });
    Object.defineProperty(recoveryInput, 'value', { configurable: true, get: () => files.length ? 'C:\\fakepath\\matching.json' : '', set: value => { if (!value) files = []; } });
    source.checked = true; source.dispatchEvent(new Event('change', { bubbles: true }));
    const preview = staged.preview();
    await vi.waitFor(() => expect(document.getElementById('backup-key-confirmation').hidden).toBe(false));
    document.getElementById('backup-key-password').value = 'wrong or refused';
    document.getElementById('backup-key-confirmation').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(document.getElementById('backup-key-confirmation-error').hidden).toBe(false));
    document.getElementById('backup-key-confirm-cancel').click();
    await preview;
    expect(calls).toEqual(['/api/backup/keys/confirm']);
    expect(flow.fetch.mock.calls.some(([path, options]) => path.endsWith('/preview') && options?.method === 'POST')).toBe(false);
    dispose(); flow.dispose();
  });
});
