import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBackupKeyOwnerWorkflow } from '../../public/app/features/backup-restore/owner-workflow.js';
import { createStagedRestoreController } from '../../public/app/features/backup-restore/staged-restore.js';
import { canonicalManagedSelection } from '../../public/app/features/backup-restore/owner-workflow-contract.js';
import {
  ACTIVE_FINGERPRINT, ACTIVE_KEY_ID, HASH, MODEL_ID, OLD_FINGERPRINT, OLD_KEY_ID,
  RESTORE_JOB, SOURCE_SECRET, activeStatus, emptyStatus, exportRecord, html, installBrowserCrypto,
  key, ownerContextState, registerDisposer, response, stagedJob, stagedPreview, uuid, waitForStatus, flush,
  startMaterialRestoreConfirmation, cleanupTestEnvironment
} from './backup-owner-test-fixtures.js';

afterEach(cleanupTestEnvironment);

describe('explicit managed export and staged restore material', () => {
  const pointerKey = 'terrarium_selective_restore_job_v2';
  const pointer = () => JSON.parse(localStorage.getItem(pointerKey));
  const selected = { id: RESTORE_JOB, sha256: HASH, mode: 'additive' };
  const peer = { ...selected, mode: 'overwrite' };
  const interruption = { ...peer, status: 'interrupted', restore_scope: 'selective',
    recovery_required: true, recovery_guidance: 'review_to_resume' };

  async function decline() {
    const flow = await startMaterialRestoreConfirmation('recovery-file', 'apply');
    document.getElementById('backup-key-confirm-cancel').click();
    await flow.actionPromise;
    expect(pointer()).toEqual(selected);
    expect(flow.recoveryInput.value).toBe('');
    flow.fetch.mockClear();
    return flow;
  }

  it.each(['status', 'review', 'reference lost', 'ordinary'])(
    'requires fresh approval in the interrupted peer mode after declining material: %s', async phase => {
      const { fetch, staged, applyButton } = await decline();
      if (phase === 'reference lost') {
        localStorage.removeItem(pointerKey);
        window.dispatchEvent(new Event('storage'));
      }
      const status = phase === 'ordinary' ? { ...peer, status: 'interrupted', recovery_required: true } : interruption;
      if (phase !== 'review') {
        fetch.mockResolvedValueOnce(response(status));
        await staged.refresh();
      }
      expect(applyButton.disabled).toBe(phase !== 'review');
      expect(fetch.mock.calls.every(([, options]) => !options.method)).toBe(true);
      fetch.mockResolvedValueOnce(response({ ...status, preview: stagedPreview() }));
      await staged.preview();
      expect(pointer()).toEqual(peer);
      expect(document.getElementById('restore-mode').value).toBe(peer.mode);
      expect(applyButton.textContent).toBe('Resume restore');
      expect(applyButton.disabled).toBe(false);
      expect(fetch.mock.calls.filter(([path]) => path.endsWith('/apply'))).toHaveLength(0);
      fetch.mockResolvedValueOnce(response({ success: true, job_id: peer.id, mode: peer.mode, files_written: [] }));
      await staged.apply();
      expect(fetch.mock.calls.filter(([path]) => path.endsWith('/apply')).map(([, opts]) => JSON.parse(opts.body)))
        .toEqual([{ sha256: HASH, mode: peer.mode }]);
      expect(pointer()).toBeNull();
    });

  it.each(['same', 'other', 'warning'])('adopts verified peer completion after material refusal: %s', async phase => {
    const { fetch, staged, applyButton } = await decline();
    const mode = phase === 'same' ? selected.mode : peer.mode;
    const warning = phase === 'warning';
    fetch.mockResolvedValueOnce(response(stagedJob({ status: 'applied', mode,
      ...(warning ? { persistence_warning: { code: 'RESTORE_APPLY_PERSIST_FAILED' } } : {}) })));
    await staged.refresh();
    expect(pointer()).toEqual(warning ? { ...peer, completion_pending: true } : null);
    expect(applyButton.disabled).toBe(!warning);
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0][1].method).toBeUndefined();
  });

  it.each(['overwrite', null, undefined, 'other'])('keeps an established interruption on contradictory applied mode %s', async mode => {
    const { fetch, staged, applyButton } = await decline();
    fetch.mockResolvedValueOnce(response({ ...interruption, mode: selected.mode }));
    await staged.refresh();
    fetch.mockResolvedValueOnce(response(stagedJob({ status: 'applied', mode })));
    await staged.refresh();
    expect(pointer()).toEqual(selected);
    expect(applyButton.disabled).toBe(true);
    expect(fetch.mock.calls.every(([, options]) => !options.method)).toBe(true);
  });

  it.each([undefined, null, 'unknown'])('retains a persistence warning without borrowing the declined selection: %s', async mode => {
    const { fetch, staged, applyButton } = await decline();
    fetch.mockResolvedValueOnce(response(stagedJob({ status: 'applied', mode,
      persistence_warning: { code: 'RESTORE_APPLY_PERSIST_FAILED' } })));
    await staged.refresh();
    expect(applyButton.disabled).toBe(true);
    expect(pointer()).toEqual({ id: peer.id, sha256: HASH, completion_pending: true });
    fetch.mockResolvedValueOnce(response({ ...peer, status: 'applied', completion_pending: false }));
    await staged.refresh();
    expect(pointer()).toEqual({ ...peer, completion_pending: true });
    expect(applyButton.textContent).toBe('Finish restore');
    expect(applyButton.disabled).toBe(false);
    expect(fetch.mock.calls.every(([, options]) => !options.method)).toBe(true);
  });

  it('keeps legacy passphrase whitespace exact and requires it again for apply without storing it', async () => {
    installBrowserCrypto();
    document.body.innerHTML = html;
    document.getElementById('data-protection-section').hidden = false;
    const calls = [];
    const fetch = vi.fn(async (path, init = {}) => {
      if (path === '/api/backup/restore/jobs' && init.method === 'POST') return response(stagedJob());
      if (path.endsWith('/preview') && init.method === 'POST') {
        calls.push({ phase: 'preview', body: JSON.parse(init.body) });
        return response({ ...stagedJob({ status: 'previewed' }), preview: stagedPreview() });
      }
      if (path.endsWith('/apply') && init.method === 'POST') {
        calls.push({ phase: 'apply', body: JSON.parse(init.body) });
        return response({ success: true, job_id: RESTORE_JOB, mode: 'additive', files_written: ['notes/fern/config.json'], archive_scope: 'selective', preview: stagedPreview() });
      }
      return response({});
    });
    const ctx = { state: ownerContextState() };
    const confirmRestoreMaterial = vi.fn();
    const ports = { document, window, fetch, currentRole: () => 'owner', isExperimentalEnabled: () => true, isRecoveryAllowed: () => false, showToast: vi.fn(),
      showConfirmDialog: vi.fn().mockResolvedValue(true), anySettingsFormDirty: () => false,
      confirmDiscardSettingsChanges: vi.fn().mockResolvedValue(true), onApplied: vi.fn().mockResolvedValue(true), adoptProtectedJob: vi.fn(),
      isProtectedActive: () => false, syncExport: vi.fn(), getManagedRestoreSelections: () => [],
      confirmRestoreMaterial, cancelRestoreMaterial: vi.fn(), refreshKeyStatus: vi.fn() };
    const controller = createStagedRestoreController(ctx, ports); const dispose = controller.bind(); registerDisposer(dispose);
    const archive = document.getElementById('restore-archive-file');
    Object.defineProperty(archive, 'files', { configurable: true, value: [new File(['synthetic zip'], 'synthetic.zip')] });
    archive.dispatchEvent(new Event('change', { bubbles: true }));
    const source = document.querySelector('[name="restore-material-source"][value="passphrase"]');
    source.checked = true; source.dispatchEvent(new Event('change', { bubbles: true }));
    const secret = '  exact synthetic passphrase  ';
    const passphrase = document.getElementById('restore-passphrase');
    passphrase.value = secret;
    await controller.preview();
    expect(calls[0]).toEqual({ phase: 'preview', body: { sha256: HASH, passphrase: secret } });
    expect(passphrase.value).toBe('');
    expect(confirmRestoreMaterial).not.toHaveBeenCalled();
    expect(passphrase.getAttribute('data-dirty-ignore')).toBe('true');
    expect(passphrase.getAttribute('data-preserve-whitespace')).toBe('true');
    expect(JSON.stringify(ctx.state)).not.toContain(secret);
    expect(window.localStorage.getItem('terrarium_selective_restore_job_v2')).not.toContain(secret);

    source.checked = true; source.dispatchEvent(new Event('change', { bubbles: true }));
    passphrase.value = secret;
    await controller.apply();
    expect(calls[1]).toEqual({ phase: 'apply', body: { sha256: HASH, passphrase: secret, mode: 'additive' } });
    expect(passphrase.value).toBe('');
    expect(confirmRestoreMaterial).not.toHaveBeenCalled();
    expect(window.localStorage.getItem('terrarium_selective_restore_job_v2')).toBeNull();
  });

  it('clears recovery bytes, password and pending material confirmation on an evidence-scope reset', async () => {
    installBrowserCrypto();
    document.body.innerHTML = `${html}<input id="date-select">`;
    document.getElementById('data-protection-section').hidden = false;
    const status = activeStatus(9);
    const fetch = vi.fn(async (path, init = {}) => {
      if (path === '/api/backup/keys/status') return response(status);
      if (path === '/api/backup/restore/jobs' && init.method === 'POST') return response(stagedJob());
      return response({});
    });
    const ctx = { state: ownerContextState() };
    const stagedRef = { current: null };
    const owner = createBackupKeyOwnerWorkflow(ctx, { document, window, fetch, currentRole: () => 'owner', isExperimentalEnabled: () => true, isRecoveryAllowed: () => false, onStatusChange: () => stagedRef.current?.sync() });
    const staged = createStagedRestoreController(ctx, { document, window, fetch, currentRole: () => 'owner', isExperimentalEnabled: () => true, isRecoveryAllowed: () => false, showToast: vi.fn(),
      showConfirmDialog: vi.fn().mockResolvedValue(true), anySettingsFormDirty: () => false,
      confirmDiscardSettingsChanges: vi.fn().mockResolvedValue(true), onApplied: vi.fn().mockResolvedValue(true), adoptProtectedJob: vi.fn(),
      isProtectedActive: () => false, syncExport: vi.fn(), getManagedRestoreSelections: () => owner.getManagedRestoreSelections(),
      confirmRestoreMaterial: value => owner.confirmRestoreMaterial(value), cancelRestoreMaterial: () => owner.cancelRestoreMaterial(),
      refreshKeyStatus: () => owner.refresh() });
    stagedRef.current = staged;
    registerDisposer(owner.bind());
    registerDisposer(staged.bind());
    await waitForStatus('An active key is available');
    const archive = document.getElementById('restore-archive-file');
    Object.defineProperty(archive, 'files', { configurable: true, value: [new File(['synthetic zip'], 'synthetic.zip')] });
    archive.dispatchEvent(new Event('change', { bubbles: true }));
    const materialText = `{"synthetic":"${SOURCE_SECRET}"}\n`;
    const bytes = new TextEncoder().encode(materialText);
    let selectedFiles = [{ name: 'synthetic-recovery.json', size: bytes.length, arrayBuffer: async () => bytes.slice().buffer }];
    const recovery = document.getElementById('restore-recovery-file');
    Object.defineProperty(recovery, 'files', { configurable: true, get: () => selectedFiles });
    Object.defineProperty(recovery, 'value', { configurable: true, get: () => selectedFiles.length ? 'C:\\fakepath\\synthetic-recovery.json' : '', set: value => { if (!value) selectedFiles = []; } });
    const source = document.querySelector('[name="restore-material-source"][value="recovery-file"]');
    source.checked = true; source.dispatchEvent(new Event('change', { bubbles: true }));
    const pending = staged.preview();
    await vi.waitFor(() => expect(document.getElementById('backup-key-confirmation').hidden).toBe(false));
    document.getElementById('backup-key-password').value = 'synthetic pending password';
    ctx.state.evidenceEpoch = 1;
    const date = document.getElementById('date-select');
    date.dispatchEvent(new Event('change', { bubbles: true }));
    await flush(); await pending;
    expect(document.getElementById('backup-key-confirmation').hidden).toBe(true);
    expect(document.getElementById('backup-key-password').value).toBe('');
    expect(document.getElementById('restore-recovery-file').value).toBe('');
    expect(selectedFiles).toHaveLength(0);
    expect(fetch.mock.calls.some(([path]) => path.endsWith('/preview'))).toBe(false);
    expect(document.body.textContent).not.toContain(SOURCE_SECRET);
  });

  it.each(['managed-key', 'recovery-file'])('returns keyboard focus after cancelling %s confirmation settles', async sourceValue => {
    const flow = await startMaterialRestoreConfirmation(sourceValue);
    expect(flow.previewButton.disabled).toBe(true);
    expect(document.activeElement).toBe(document.getElementById('backup-key-password'));

    document.getElementById('backup-key-confirm-cancel').click();
    expect(document.getElementById('backup-key-confirmation').hidden).toBe(true);
    await flow.actionPromise;

    expect(flow.previewButton.disabled).toBe(false);
    expect(document.activeElement).toBe(flow.previewButton);
    expect(document.getElementById('restore-preview-output').textContent).toContain('Owner confirmation was cancelled');
    expect(document.querySelector('[name="restore-material-source"][value="none"]').checked).toBe(true);
    expect(document.getElementById('restore-managed-key').value).toBe('');
    expect(document.getElementById('restore-passphrase').value).toBe('');
    expect(document.getElementById('backup-key-password').value).toBe('');
    expect(flow.recoveryInput?.value || '').toBe('');
    expect(flow.fetch.mock.calls.some(([path]) => path.endsWith('/api/backup/keys/confirm'))).toBe(false);
    expect(flow.fetch.mock.calls.some(([path]) => path.endsWith('/preview'))).toBe(false);
  });

  it.each(['managed-key', 'recovery-file'])('returns keyboard focus to Apply after cancelling %s confirmation settles', async sourceValue => {
    const flow = await startMaterialRestoreConfirmation(sourceValue, 'apply');
    expect(flow.applyButton.disabled).toBe(true);

    document.getElementById('backup-key-confirm-cancel').click();
    await flow.actionPromise;

    expect(flow.applyButton.disabled).toBe(false);
    expect(document.activeElement).toBe(flow.applyButton);
    expect(document.querySelector('[name="restore-material-source"][value="none"]').checked).toBe(true);
    expect(flow.recoveryInput?.value || '').toBe('');
    expect(document.getElementById('restore-managed-key').value).toBe('');
    expect(document.getElementById('restore-passphrase').value).toBe('');
    expect(document.getElementById('backup-key-password').value).toBe('');
    expect(flow.fetch.mock.calls.filter(([path]) => path.endsWith('/preview'))).toHaveLength(1);
    expect(flow.fetch.mock.calls.some(([path]) => path.endsWith('/apply'))).toBe(false);
    expect(flow.fetch.mock.calls.some(([path]) => path.endsWith('/api/backup/keys/confirm'))).toBe(false);
  });

  it.each(['managed-key', 'recovery-file'])('retires a pending %s grant when leaving Data & Support', async source => {
    const { notifySettingsTabHidden } = await import('../../public/app/features/settings/state.js');
    const flow = await startMaterialRestoreConfirmation(source, 'apply');
    const grant = Promise.withResolvers();
    flow.fetch.mockReturnValueOnce(grant.promise);
    document.getElementById('backup-key-password').value = 'synthetic test input';
    const form = document.getElementById('backup-key-confirmation');
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(flow.fetch.mock.calls.at(-1)[0]).toBe('/api/backup/keys/confirm'));
    notifySettingsTabHidden();
    grant.resolve(response({ grant: 'synthetic', expiresAt: new Date(Date.now() + 60000).toISOString() }));
    await flow.actionPromise;
    expect(form.hidden).toBe(true);
    expect(document.getElementById('backup-key-password').value).toBe('');
    expect(document.getElementById('restore-managed-key').value).toBe('');
    expect(flow.recoveryInput?.value || '').toBe('');
    expect(flow.fetch.mock.calls.some(([path]) => path.endsWith('/apply'))).toBe(false);
  });

  it('does not move focus back to a stale review control after the view changes and the controller is disposed', async () => {
    const flow = await startMaterialRestoreConfirmation('managed-key');
    document.getElementById('backup-key-confirm-cancel').click();
    const nextAction = document.createElement('button');
    nextAction.textContent = 'Continue in the new view';
    document.body.appendChild(nextAction);
    nextAction.focus();
    flow.ctx.state.evidenceEpoch = 1;
    flow.staged.sync();
    flow.disposeStaged();
    await flow.actionPromise;

    expect(document.activeElement).toBe(nextAction);
    expect(flow.staged.model.job).toBeNull();
    expect(flow.fetch.mock.calls.some(([path]) => path.endsWith('/preview'))).toBe(false);
  });

  it('sends exact recovery-file UTF-8 bytes, binds the fresh preview grant, and clears all material after review', async () => {
    installBrowserCrypto();
    document.body.innerHTML = html;
    document.getElementById('data-protection-section').hidden = false;
    const status = activeStatus(9);
    const confirmations = [];
    const previewBodies = [];
    const job = stagedJob();
    const fetch = vi.fn(async (path, init = {}) => {
      if (path === '/api/backup/keys/status') return response(status);
      if (path === '/api/backup/keys/confirm') {
        const body = JSON.parse(init.body); confirmations.push(body);
        return response({ grant: 'restore-preview-grant', expiresAt: new Date(Date.now() + 300000).toISOString() });
      }
      if (path === '/api/backup/restore/jobs' && init.method === 'POST') return response(job);
      if (path.endsWith('/preview') && init.method === 'POST') {
        previewBodies.push(JSON.parse(init.body)); return response({ ...job, status: 'previewed', preview: stagedPreview() });
      }
      return response({});
    });
    const ctx = { state: ownerContextState() };
    const stagedRef = { current: null };
    const owner = createBackupKeyOwnerWorkflow(ctx, { document, window, fetch,
      currentRole: () => 'owner', isExperimentalEnabled: () => true, isRecoveryAllowed: () => false, onStatusChange: () => stagedRef.current?.sync() });
    const staged = createStagedRestoreController(ctx, { document, window, fetch, currentRole: () => 'owner', isExperimentalEnabled: () => true, isRecoveryAllowed: () => false,
      showToast: vi.fn(), showConfirmDialog: vi.fn().mockResolvedValue(true), anySettingsFormDirty: () => false,
      confirmDiscardSettingsChanges: vi.fn().mockResolvedValue(true), onApplied: vi.fn().mockResolvedValue(true), adoptProtectedJob: vi.fn(),
      isProtectedActive: () => false, syncExport: vi.fn(), getManagedRestoreSelections: () => owner.getManagedRestoreSelections(),
      confirmRestoreMaterial: value => owner.confirmRestoreMaterial(value), cancelRestoreMaterial: () => owner.cancelRestoreMaterial(),
      refreshKeyStatus: () => owner.refresh() });
    stagedRef.current = staged;
    registerDisposer(owner.bind());
    registerDisposer(staged.bind());
    await waitForStatus('An active key is available');

    const recoveryText = `\uFEFF {\n  "synthetic": "${SOURCE_SECRET}"\t\n} \n`;
    const bytes = new TextEncoder().encode(recoveryText);
    const fakeFile = { name: 'do-not-display.json', size: bytes.byteLength,
      arrayBuffer: async () => bytes.slice().buffer };
    const recoveryInput = document.getElementById('restore-recovery-file');
    let fileSelection = [];
    Object.defineProperty(recoveryInput, 'files', { configurable: true, get: () => fileSelection });
    Object.defineProperty(recoveryInput, 'value', { configurable: true, get: () => fileSelection.length ? 'C:\\fakepath\\do-not-display.json' : '', set: value => { if (!value) fileSelection = []; } });
    const archive = document.getElementById('restore-archive-file');
    Object.defineProperty(archive, 'files', { configurable: true, value: [new File(['synthetic zip'], 'synthetic.zip', { type: 'application/zip' })] });
    archive.dispatchEvent(new Event('change', { bubbles: true }));
    fileSelection = [fakeFile];
    document.querySelector('[name="restore-material-source"][value="recovery-file"]').checked = true;
    document.querySelector('[name="restore-material-source"][value="recovery-file"]').dispatchEvent(new Event('change', { bubbles: true }));

    const previewPromise = staged.preview();
    await flush();
    await vi.waitFor(() => expect(document.getElementById('backup-key-confirmation').hidden).toBe(false));
    const confirmationInput = document.getElementById('backup-key-password');
    confirmationInput.value = '  restore Owner password  ';
    document.getElementById('backup-key-confirmation').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await previewPromise;

    const materialRequest = confirmations[0].request;
    expect(Object.keys(materialRequest).sort()).toEqual(['expectedRevision', 'jobId', 'opId', 'phase', 'sha256', 'sourceSha256', 'type']);
    expect(materialRequest).toMatchObject({ type: 'RESTORE_MATERIAL', expectedRevision: 0, jobId: RESTORE_JOB, sha256: HASH, phase: 'preview' });
    expect(materialRequest.sourceSha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(confirmations[0].password).toBe('  restore Owner password  ');
    expect(previewBodies).toHaveLength(1);
    expect(previewBodies[0]).toMatchObject({ sha256: HASH, recoveryFile: recoveryText,
      keyConfirmation: { request: materialRequest, grant: 'restore-preview-grant' } });
    expect([...new TextEncoder().encode(previewBodies[0].recoveryFile)]).toEqual([...bytes]);
    expect(previewBodies[0]).not.toHaveProperty('passphrase');
    expect(previewBodies[0]).not.toHaveProperty('managedKey');
    expect(document.getElementById('restore-recovery-file').value).toBe('');
    expect(document.getElementById('restore-passphrase').value).toBe('');
    expect(document.getElementById('backup-key-password').value).toBe('');
    expect(document.body.textContent).not.toContain(SOURCE_SECRET);
    expect(document.body.textContent).not.toContain('do-not-display.json');
    expect(JSON.stringify(ctx.state)).not.toContain(SOURCE_SECRET);
    expect(window.localStorage.getItem('terrarium_selective_restore_job_v2')).not.toContain(SOURCE_SECRET);
    expect([...document.querySelectorAll('[data-dirty-ignore="true"]')]).toContain(document.getElementById('restore-recovery-file'));
    expect(document.getElementById('restore-recovery-file').getAttribute('data-preserve-whitespace')).toBe('true');
  });

  it('rejects invalid recovery-file UTF-8 before sending recovery material or requesting Owner confirmation', async () => {
    installBrowserCrypto();
    document.body.innerHTML = html;
    document.getElementById('data-protection-section').hidden = false;
    const fetch = vi.fn(async path => path === '/api/backup/restore/jobs' ? response(stagedJob()) : response({}));
    const confirmRestoreMaterial = vi.fn();
    const ctx = { state: ownerContextState() };
    const staged = createStagedRestoreController(ctx, { document, window, fetch, currentRole: () => 'owner', isExperimentalEnabled: () => true, isRecoveryAllowed: () => false, showToast: vi.fn(),
      showConfirmDialog: vi.fn().mockResolvedValue(true), anySettingsFormDirty: () => false,
      confirmDiscardSettingsChanges: vi.fn().mockResolvedValue(true), onApplied: vi.fn().mockResolvedValue(true), adoptProtectedJob: vi.fn(),
      isProtectedActive: () => false, syncExport: vi.fn(), getManagedRestoreSelections: () => [], confirmRestoreMaterial,
      cancelRestoreMaterial: vi.fn(), refreshKeyStatus: vi.fn() });
    registerDisposer(staged.bind());

    const archive = document.getElementById('restore-archive-file');
    Object.defineProperty(archive, 'files', { configurable: true, value: [new File(['synthetic zip'], 'synthetic.zip')] });
    archive.dispatchEvent(new Event('change', { bubbles: true }));
    const bytes = Uint8Array.from([0x7b, 0x22, 0x73, 0x79, 0x6e, 0x74, 0x68, 0x65, 0x74, 0x69, 0x63, 0x22, 0x3a, 0xff, 0x7d]);
    const recoveryInput = document.getElementById('restore-recovery-file');
    let selectedFiles = [{ name: 'invalid-private-name.json', size: bytes.byteLength, arrayBuffer: async () => bytes.slice().buffer }];
    Object.defineProperty(recoveryInput, 'files', { configurable: true, get: () => selectedFiles });
    Object.defineProperty(recoveryInput, 'value', { configurable: true, get: () => selectedFiles.length ? 'C:\\fakepath\\invalid-private-name.json' : '',
      set: value => { if (!value) selectedFiles = []; } });
    const source = document.querySelector('[name="restore-material-source"][value="recovery-file"]');
    source.checked = true; source.dispatchEvent(new Event('change', { bubbles: true }));

    await staged.preview();

    expect(fetch.mock.calls.map(([path]) => path)).toEqual(['/api/backup/restore/jobs']);
    expect(confirmRestoreMaterial).not.toHaveBeenCalled();
    expect(document.getElementById('restore-preview-output').textContent).toContain('not valid UTF-8');
    expect(document.getElementById('restore-preview-output').textContent).toContain('No recovery material was sent');
    expect(document.getElementById('restore-preview-output').textContent).not.toContain('invalid-private-name.json');
    expect(recoveryInput.value).toBe(''); expect(selectedFiles).toHaveLength(0);
    expect(JSON.stringify(ctx.state)).not.toContain('invalid-private-name');
  });

  it('binds a managed historical decrypt selection during a readable lifecycle hold and re-enters it for apply', async () => {
    installBrowserCrypto();
    document.body.innerHTML = html;
    document.getElementById('data-protection-section').hidden = false;
    const old = key({ keyId: OLD_KEY_ID, fingerprint: OLD_FINGERPRINT, generation: 1, role: 'decrypt-only' });
    const current = key({ keyId: ACTIVE_KEY_ID, fingerprint: ACTIVE_FINGERPRINT, generation: 2, role: 'active' });
    const status = emptyStatus('recovery-required', { revision: 12, recoveryRequired: true,
      keys: [old, current], exports: [exportRecord({ keyRecord: old }), exportRecord({ keyRecord: current, exportId: uuid(90), exportGeneration: 2 })] });
    const confirmations = [];
    const restoreCalls = [];
    const job = stagedJob();
    let applied = false;
    const fetch = vi.fn(async (path, init = {}) => {
      if (path === '/api/backup/keys/status') return response(status);
      if (path === '/api/backup/keys/confirm') {
        const body = JSON.parse(init.body); confirmations.push(body);
        return response({ grant: `managed-restore-grant-${confirmations.length}`, expiresAt: new Date(Date.now() + 300000).toISOString() });
      }
      if (path === '/api/backup/restore/jobs' && init.method === 'POST') return response(job);
      if (path.endsWith('/preview') && init.method === 'POST') {
        restoreCalls.push({ phase: 'preview', body: JSON.parse(init.body) });
        return response({ ...job, status: 'previewed', preview: stagedPreview() });
      }
      if (path.endsWith('/apply') && init.method === 'POST') {
        applied = true; restoreCalls.push({ phase: 'apply', body: JSON.parse(init.body) });
        return response({ success: true, job_id: RESTORE_JOB, mode: 'additive', files_written: ['notes/fern/config.json'], archive_scope: 'selective', preview: stagedPreview() });
      }
      return response({});
    });
    const ctx = { state: ownerContextState() };
    const stagedRef = { current: null };
    const owner = createBackupKeyOwnerWorkflow(ctx, { document, window, fetch, currentRole: () => 'owner', isExperimentalEnabled: () => true, isRecoveryAllowed: () => false, onStatusChange: () => stagedRef.current?.sync() });
    const showConfirmDialog = vi.fn().mockResolvedValue(true);
    const appliedRefresh = vi.fn().mockResolvedValue(true);
    const staged = createStagedRestoreController(ctx, { document, window, fetch, currentRole: () => 'owner', isExperimentalEnabled: () => true, isRecoveryAllowed: () => false, showToast: vi.fn(),
      showConfirmDialog, anySettingsFormDirty: () => false, confirmDiscardSettingsChanges: vi.fn().mockResolvedValue(true),
      onApplied: appliedRefresh, adoptProtectedJob: vi.fn(), isProtectedActive: () => false, syncExport: vi.fn(),
      getManagedRestoreSelections: () => owner.getManagedRestoreSelections(), confirmRestoreMaterial: value => owner.confirmRestoreMaterial(value),
      cancelRestoreMaterial: () => owner.cancelRestoreMaterial(), refreshKeyStatus: () => owner.refresh() });
    stagedRef.current = staged;
    registerDisposer(owner.bind());
    registerDisposer(staged.bind());
    await waitForStatus('Recovery required');
    expect(owner.getManagedSelection()).toBeNull();
    expect(owner.getManagedRestoreSelections().map(item => item.selection.keyId)).toEqual([OLD_KEY_ID]);
    expect(document.getElementById('backup-key-actions').querySelectorAll('button')).toHaveLength(0);

    const file = document.getElementById('restore-archive-file');
    Object.defineProperty(file, 'files', { configurable: true, value: [new File(['synthetic zip'], 'synthetic.zip')] });
    file.dispatchEvent(new Event('change', { bubbles: true }));
    document.querySelector('[name="restore-material-source"][value="managed-key"]').checked = true;
    document.querySelector('[name="restore-material-source"][value="managed-key"]').dispatchEvent(new Event('change', { bubbles: true }));
    const keySelect = document.getElementById('restore-managed-key');
    expect(keySelect.querySelectorAll('option')).toHaveLength(2);
    keySelect.value = OLD_KEY_ID;
    keySelect.dispatchEvent(new Event('change', { bubbles: true }));
    const previewPromise = staged.preview();
    await vi.waitFor(() => expect(document.getElementById('backup-key-confirmation').hidden).toBe(false));
    document.getElementById('backup-key-password').value = 'preview password';
    document.getElementById('backup-key-confirmation').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await previewPromise;

    const selected = { mode: 'managed-key', modelId: MODEL_ID, keyId: OLD_KEY_ID, fingerprint: OLD_FINGERPRINT, expectedRevision: 12 };
    const sourceSha256 = createHash('sha256').update(canonicalManagedSelection(selected), 'utf8').digest('hex');
    expect(confirmations[0].request).toMatchObject({ type: 'RESTORE_MATERIAL', expectedRevision: 12, jobId: RESTORE_JOB,
      sha256: HASH, phase: 'preview', sourceSha256 });
    expect(restoreCalls[0].body).toMatchObject({ sha256: HASH, managedKey: selected,
      keyConfirmation: { request: confirmations[0].request, grant: 'managed-restore-grant-1' } });
    expect(restoreCalls[0].body).not.toHaveProperty('passphrase');
    expect(restoreCalls[0].body).not.toHaveProperty('recoveryFile');
    expect(document.querySelector('[name="restore-material-source"][value="none"]').checked).toBe(true);

    document.querySelector('[name="restore-material-source"][value="managed-key"]').checked = true;
    document.querySelector('[name="restore-material-source"][value="managed-key"]').dispatchEvent(new Event('change', { bubbles: true }));
    keySelect.value = OLD_KEY_ID;
    keySelect.dispatchEvent(new Event('change', { bubbles: true }));
    const applyPromise = staged.apply();
    await vi.waitFor(() => expect(showConfirmDialog).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(document.getElementById('backup-key-confirmation').hidden).toBe(false));
    document.getElementById('backup-key-password').value = 'apply password';
    document.getElementById('backup-key-confirmation').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await applyPromise;
    expect(confirmations).toHaveLength(2);
    expect(confirmations[1].request).toMatchObject({ type: 'RESTORE_MATERIAL', expectedRevision: 12,
      jobId: RESTORE_JOB, sha256: HASH, phase: 'apply', sourceSha256 });
    expect(confirmations[1].request.opId).not.toBe(confirmations[0].request.opId);
    expect(restoreCalls[1].body).toMatchObject({ sha256: HASH, mode: 'additive', managedKey: selected,
      keyConfirmation: { request: confirmations[1].request, grant: 'managed-restore-grant-2' } });
    expect(applied).toBe(true);
    expect(appliedRefresh).toHaveBeenCalledOnce();
    expect(document.getElementById('restore-managed-key').value).toBe('');
    expect(document.getElementById('restore-passphrase').value).toBe('');
    expect(JSON.stringify(ctx.state)).not.toContain('apply password');
    expect(window.localStorage.getItem('terrarium_selective_restore_job_v2')).toBeNull();
  });

  it('keeps an applied key-accounting warning terminal and does not offer finish or resume', async () => {
    installBrowserCrypto();
    const fetch = vi.fn(async (path, init = {}) => {
      if (path === '/api/backup/restore/jobs' && init.method === 'POST') return response(stagedJob());
      if (path.endsWith('/preview')) return response({ ...stagedJob({ status: 'previewed' }), preview: stagedPreview() });
      if (path.endsWith('/apply')) return response({ success: true, job_id: RESTORE_JOB, mode: 'additive', files_written: ['notes/fern/config.json'],
        key_accounting_warning: { code: 'BACKUP_KEY_ACCOUNTING_UNCERTAIN' } });
      return response({});
    });
    document.body.innerHTML = html;
    document.getElementById('data-protection-section').hidden = false;
    const ctx = { state: ownerContextState() };
    const ports = { document, window, fetch, currentRole: () => 'owner', isExperimentalEnabled: () => true, isRecoveryAllowed: () => false, showToast: vi.fn(),
      showConfirmDialog: vi.fn().mockResolvedValue(true), anySettingsFormDirty: () => false,
      confirmDiscardSettingsChanges: vi.fn().mockResolvedValue(true), onApplied: vi.fn().mockResolvedValue(true), adoptProtectedJob: vi.fn(),
      isProtectedActive: () => false, syncExport: vi.fn(), getManagedRestoreSelections: () => [],
      confirmRestoreMaterial: vi.fn(), cancelRestoreMaterial: vi.fn(), refreshKeyStatus: vi.fn() };
    const controller = createStagedRestoreController(ctx, ports); const dispose = controller.bind(); registerDisposer(dispose);
    const archive = document.getElementById('restore-archive-file');
    Object.defineProperty(archive, 'files', { configurable: true, value: [new File(['synthetic zip'], 'synthetic.zip')] });
    archive.dispatchEvent(new Event('change', { bubbles: true }));
    await controller.preview();
    await controller.apply();
    const warning = document.getElementById('restore-key-accounting-warning');
    expect(warning.hidden).toBe(false);
    expect(warning.textContent).toContain('The restored files remain applied');
    expect(document.getElementById('restore-preview-output').textContent).toContain('Restore applied');
    expect(controller.model.job.status).toBe('applied');
    expect(controller.model.job.completion_pending).toBe(false);
    expect(document.getElementById('btn-restore-apply').disabled).toBe(true);
    expect(document.getElementById('btn-staged-restore-cancel').hidden).toBe(true);
    expect(document.getElementById('restore-preview-output').textContent).not.toContain('Resume restore');
    expect(window.localStorage.getItem('terrarium_selective_restore_job_v2')).toBeNull();
    expect(ports.refreshKeyStatus).toHaveBeenCalledOnce();
    expect(ports.onApplied).toHaveBeenCalledOnce();
    const body = JSON.parse(fetch.mock.calls.find(([path]) => path.endsWith('/apply'))[1].body);
    expect(body).toEqual({ sha256: HASH, mode: 'additive' });
  });
});
