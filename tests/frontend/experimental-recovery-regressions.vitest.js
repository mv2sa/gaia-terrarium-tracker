import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBackupKeyOwnerWorkflow } from '../../public/app/features/backup-restore/owner-workflow.js';
import { createStagedRestoreController } from '../../public/app/features/backup-restore/staged-restore.js';
import { experimentalIdentityKey } from '../../public/app/core/experimental-access.js';
import * as protectedRestore from '../../public/app/features/backup-restore/protected-restore.js';
import { ACTIVE_KEY_ID, HASH, RESTORE_JOB, SOURCE_SECRET, activeStatus, html, installBrowserCrypto, ownerContextState, response, stagedJob, stagedPreview } from './backup-owner-test-fixtures.js';

function setupStaged({ experimental = true, recoveryAllowed = false, fetchImpl, createController = true,
  adoptProtectedJob = vi.fn() } = {}) {
  document.body.innerHTML = html;
  document.getElementById('data-protection-section').hidden = false;
  const ctx = { state: { ...ownerContextState(), experimentalFeatures: { features: { blue_whale: experimental }, authorityVerified: true } } };
  ctx.state.experimentalFeatures.identity = experimentalIdentityKey(ctx);
  const fetch = vi.fn(fetchImpl || (async () => response({})));
  const ports = {
    document, window, fetch, currentRole: () => 'owner', showToast: vi.fn(),
    showConfirmDialog: vi.fn().mockResolvedValue(true), anySettingsFormDirty: () => false,
    confirmDiscardSettingsChanges: vi.fn().mockResolvedValue(true), onApplied: vi.fn().mockResolvedValue(true), adoptProtectedJob,
    isProtectedActive: () => false, syncExport: vi.fn(), getManagedRestoreSelections: () => [],
    confirmRestoreMaterial: vi.fn(), cancelRestoreMaterial: vi.fn(), refreshKeyStatus: vi.fn(),
    isExperimentalEnabled: () => experimental, isRecoveryAllowed: () => recoveryAllowed
  };
  const controller = createController ? createStagedRestoreController(ctx, ports) : null;
  const dispose = controller?.bind() || (() => {});
  return { ctx, fetch, ports, controller, dispose };
}

afterEach(() => {
  protectedRestore.resetProtectedRestoreState();
  window.localStorage.clear();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('experimental recovery regressions', () => {
  it('loads key choices only after an explicit selection on a verified raw upload and confirms that exact job while Off', async () => {
    installBrowserCrypto();
    const flow = setupStaged({ experimental: false, recoveryAllowed: true, createController: false, fetchImpl: async path => {
      if (path === `/api/backup/restore/jobs/${RESTORE_JOB}`) return response(stagedJob());
      if (path === '/api/backup/keys/status') return response(activeStatus(19));
      if (path === '/api/backup/keys/confirm') return response({ grant: 'managed-key-fresh-grant', expiresAt: new Date(Date.now() + 300000).toISOString() });
      if (path.endsWith('/preview')) return response({ ...stagedJob({ status: 'previewed' }), preview: stagedPreview() });
      return response({});
    } });
    const owner = createBackupKeyOwnerWorkflow(flow.ctx, {
      document, window, fetch: flow.fetch, currentRole: () => 'owner',
      isExperimentalEnabled: () => false, isRecoveryAllowed: () => true, onStatusChange: vi.fn()
    });
    const ownerDispose = owner.bind();
    const staged = createStagedRestoreController(flow.ctx, { ...flow.ports,
      getManagedRestoreSelections: () => owner.getManagedRestoreSelections(),
      confirmRestoreMaterial: options => owner.confirmRestoreMaterial(options),
      cancelRestoreMaterial: () => owner.cancelRestoreMaterial(), refreshKeyStatus: () => owner.refresh() });
    const stagedDispose = staged.bind();
    window.localStorage.setItem('terrarium_selective_restore_job_v2', JSON.stringify({ id: RESTORE_JOB, sha256: HASH, mode: 'overwrite' }));
    await staged.recover();
    const jobPath = `/api/backup/restore/jobs/${RESTORE_JOB}`;
    expect(flow.fetch.mock.calls.map(([path]) => path)).toEqual([jobPath]);
    const source = document.querySelector('[name="restore-material-source"][value="managed-key"]');
    source.checked = true;
    source.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => expect(owner.getManagedRestoreSelections()).toHaveLength(1));
    const managedKey = document.getElementById('restore-managed-key');
    await vi.waitFor(() => expect(managedKey.disabled).toBe(false));
    expect([...managedKey.options].map(option => option.value)).toEqual(['', ACTIVE_KEY_ID]);
    expect(managedKey.value).toBe('');
    const workflow = document.getElementById('backup-key-workflow');
    expect(workflow.hidden).toBe(true);
    managedKey.value = ACTIVE_KEY_ID;
    const preview = staged.preview();
    const confirmation = document.getElementById('backup-key-confirmation');
    await vi.waitFor(() => expect(confirmation.hidden).toBe(false));
    expect([...workflow.children].filter(element => !element.hidden)).toEqual([confirmation]);
    document.getElementById('backup-key-password').value = 'synthetic Owner password';
    confirmation.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await preview;
    expect(flow.fetch.mock.calls.map(([path]) => path)).toEqual([jobPath, '/api/backup/keys/status', '/api/backup/keys/confirm', `${jobPath}/preview`]);
    expect(JSON.parse(flow.fetch.mock.calls[3][1].body)).toMatchObject({ sha256: HASH, managedKey: { keyId: ACTIVE_KEY_ID, expectedRevision: 19 },
      keyConfirmation: { request: { jobId: RESTORE_JOB, sha256: HASH, phase: 'preview' }, grant: 'managed-key-fresh-grant' } });
    expect(staged.model.job).toMatchObject({ id: RESTORE_JOB, sha256: HASH });
    stagedDispose(); ownerDispose(); flow.dispose();
  });
  it('does not request key status for a different archive hash while recovering', async () => {
    const flow = setupStaged({ experimental: false, recoveryAllowed: true, fetchImpl: async () =>
      response(stagedJob({ status: 'interrupted', mode: 'overwrite', sha256: 'e'.repeat(64), encrypted: true, requires_passphrase: true })) });
    window.localStorage.setItem('terrarium_selective_restore_job_v2', JSON.stringify({ id: RESTORE_JOB, sha256: HASH, mode: 'overwrite' }));
    await flow.controller.recover();
    const source = document.querySelector('[name="restore-material-source"][value="managed-key"]');
    source.checked = true;
    source.dispatchEvent(new Event('change', { bubbles: true }));
    expect(flow.ports.refreshKeyStatus).not.toHaveBeenCalled();
    expect(flow.controller.model.job.sha256).toBe(HASH);
    flow.dispose();
  });
  it('rehydrates completion-pending same job after persisted pagehide without material or a new upload', async () => {
    const flow = setupStaged({ experimental: false, recoveryAllowed: true, fetchImpl: async path => {
      if (path === `/api/backup/restore/jobs/${RESTORE_JOB}`) {
        return response(stagedJob({ status: 'applied', sha256: HASH, completion_pending: true, mode: 'overwrite' }));
      }
      return response({});
    } });
    const staged = flow.controller;
    staged.model.job = { id: RESTORE_JOB, sha256: HASH, status: 'applied', completion_pending: true, mode: 'overwrite' };
    window.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: true }));
    expect(staged.model.job.id).toBe(RESTORE_JOB);
    const passphrase = document.getElementById('restore-passphrase');
    passphrase.value = 'secret-canary';
    flow.ctx.state.experimentalFeatures.authorityVerified = false;
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    expect(flow.fetch).not.toHaveBeenCalled();
    flow.ctx.state.experimentalFeatures.authorityVerified = true;
    staged.sync();
    staged.sync();
    await vi.waitFor(() => expect(staged.model.busy).toBe(false));
    expect(staged.model.job).toMatchObject({ id: RESTORE_JOB, sha256: HASH, completion_pending: true });
    expect(document.getElementById('btn-restore-apply').textContent).toBe('Finish restore');
    expect(passphrase.value).toBe('');
    expect(flow.fetch.mock.calls.map(([path]) => path)).toEqual([`/api/backup/restore/jobs/${RESTORE_JOB}`]);
    flow.dispose();
  });

  it.each([true, false])('hands a verified protected preview to the same Owner while authority is unknown (can store new pointer: %s)', async canStorePointer => {
    const protectedJob = stagedJob();
    const protectedPreview = { archive_scope: 'protected_resident_profile' };
    const flow = setupStaged({ fetchImpl: async (path, options = {}) => {
      if (path === '/api/backup/restore/jobs' && options.method === 'POST') return response(protectedJob);
      if (path === `/api/backup/restore/jobs/${RESTORE_JOB}/preview` && options.method === 'POST') {
        flow.ctx.state.experimentalFeatures.authorityVerified = false;
        return response({ ...protectedJob, status: 'previewed', preview: protectedPreview });
      }
      return response({});
    }, adoptProtectedJob: (job, { current }) => protectedRestore.adoptStagedProtectedRestoreJob(job, { current }) });
    protectedRestore.init(flow.ctx);
    window.localStorage.setItem('terrarium_selective_restore_job_v2', JSON.stringify({ id: RESTORE_JOB, sha256: HASH }));
    const setItem = Storage.prototype.setItem;
    if (!canStorePointer) vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function(key, value) {
      if (key === 'terrarium_protected_restore_job_v1') throw new DOMException('Synthetic storage refusal', 'QuotaExceededError');
      return setItem.call(this, key, value);
    });
    const file = new File(['synthetic archive'], 'protected.zip');
    Object.defineProperty(document.getElementById('restore-archive-file'), 'files', { configurable: true, value: [file] });

    await flow.controller.preview();

    expect(flow.fetch.mock.calls.map(([path]) => path)).toEqual([
      '/api/backup/restore/jobs', `/api/backup/restore/jobs/${RESTORE_JOB}/preview`
    ]);
    expect(window.localStorage.getItem('terrarium_protected_restore_job_v1')).toBe(canStorePointer ? JSON.stringify({ jobId: RESTORE_JOB, sha256: HASH }) : null);
    expect(window.localStorage.getItem('terrarium_selective_restore_job_v2')).toBe(canStorePointer ? null : JSON.stringify({ id: RESTORE_JOB, sha256: HASH }));
    expect(protectedRestore.hasActiveProtectedRestoreJob()).toBe(true);
    expect(flow.controller.model.job).toBeNull();
    flow.dispose();
  });

  it('preserves the exact staged pointer when protected adoption loses the captured actor/job lifecycle', async () => {
    for (const reason of ['scope', 'job']) {
      const protectedJob = stagedJob({ id: `${RESTORE_JOB}-${reason}` });
      let finishPreview;
      const flow = setupStaged({ fetchImpl: async (path, options = {}) => {
        if (path === '/api/backup/restore/jobs' && options.method === 'POST') return response(protectedJob);
        if (path.endsWith('/preview') && options.method === 'POST') {
          return new Promise(resolve => { finishPreview = resolve; });
        }
        return response({});
      }, adoptProtectedJob: (job, { current }) => protectedRestore.adoptStagedProtectedRestoreJob(job, { current }) });
      protectedRestore.init(flow.ctx);
      const pointer = JSON.stringify({ id: protectedJob.id, sha256: HASH });
      window.localStorage.setItem('terrarium_selective_restore_job_v2', pointer);
      Object.defineProperty(document.getElementById('restore-archive-file'), 'files', {
        configurable: true, value: [new File(['synthetic archive'], 'protected.zip')]
      });
      const preview = flow.controller.preview();
      await vi.waitFor(() => expect(finishPreview).toBeTypeOf('function'));
      if (reason === 'scope') flow.ctx.state.auth.userId = 'different-owner';
      else flow.controller.reset();
      finishPreview(response({ ...protectedJob, status: 'previewed', preview: { archive_scope: 'protected_resident_profile' } }));
      await preview;

      expect(flow.fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(2);
      expect(window.localStorage.getItem('terrarium_selective_restore_job_v2')).toBe(pointer);
      expect(protectedRestore.hasActiveProtectedRestoreJob()).toBe(false);
      flow.dispose();
      protectedRestore.resetProtectedRestoreState();
      window.localStorage.clear();
    }
  });
  it('recovers an interrupted protected apply through its retained staged pointer without generic cancellation', async () => {
    const pending = stagedJob({ status: 'interrupted', mode: 'additive', protected_scope: 'protected_resident_profile', checkpoint_phase: 'publishing' });
    const flow = setupStaged({ experimental: false, recoveryAllowed: true, createController: false,
      fetchImpl: async () => response(pending), adoptProtectedJob: (job, { current }) => protectedRestore.adoptStagedProtectedRestoreJob(job, { current }) });
    protectedRestore.init(flow.ctx);
    const staged = createStagedRestoreController(flow.ctx, { ...flow.ports, isProtectedActive: protectedRestore.hasActiveProtectedRestoreJob });
    const dispose = staged.bind();
    const pointer = JSON.stringify({ id: RESTORE_JOB, sha256: HASH, mode: 'additive' });
    window.localStorage.setItem('terrarium_selective_restore_job_v2', pointer);
    const setItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function(key, value) {
      if (key === 'terrarium_protected_restore_job_v1') throw new DOMException('Synthetic storage refusal', 'QuotaExceededError');
      return setItem.call(this, key, value);
    });
    await staged.recover();
    await staged.cancel();
    expect(flow.fetch.mock.calls.map(([path]) => path)).toEqual([`/api/backup/restore/jobs/${RESTORE_JOB}`]);
    expect(window.localStorage.getItem('terrarium_selective_restore_job_v2')).toBe(pointer);
    expect(protectedRestore.hasActiveProtectedRestoreJob()).toBe(true);
    expect(document.getElementById('btn-protected-restore-abort').hidden).toBe(false);
    expect(document.getElementById('btn-staged-restore-cancel').hidden).toBe(true);
    dispose();
  });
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
