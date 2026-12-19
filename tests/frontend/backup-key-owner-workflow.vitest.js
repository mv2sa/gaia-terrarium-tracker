import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSelectiveExportController } from '../../public/app/features/backup-restore/selective-export.js';
import {
  canonicalManagedSelection,
  managedSelectionFor,
  restoreKeyChoices,
  validateBackupKeyStatus
} from '../../public/app/features/backup-restore/owner-workflow-contract.js';
import {
  ACTIVE_FINGERPRINT, ACTIVE_KEY_ID, DIGEST, MODEL_ID, OLD_FINGERPRINT, OLD_KEY_ID,
  RESTORE_JOB, SOURCE_SECRET, activeStatus, emptyStatus, exportRecord, findButton, flush, html,
  installBrowserCrypto, key, mountOwner, registerDisposer, response, responseWithBlob, submitOwnerConfirmation, uuid, waitForStatus,
  cleanupTestEnvironment
} from './backup-owner-test-fixtures.js';

afterEach(cleanupTestEnvironment);

describe('C07 public status and explicit key selection', () => {
  it('accepts only the frozen public DTO and never retains operation receipt contents', () => {
    const active = key();
    const status = emptyStatus('ready', { revision: 4, keys: [active], exports: [exportRecord({ keyRecord: active })],
      operations: [{ opId: uuid(2), request: { secret: SOURCE_SECRET }, phase: 'DONE' }] });
    const safe = validateBackupKeyStatus(status);
    expect(safe).not.toHaveProperty('operations');
    expect(JSON.stringify(safe)).not.toContain(SOURCE_SECRET);
    expect(() => validateBackupKeyStatus({ ...status, providerSecret: SOURCE_SECRET })).toThrow('could not be verified');
    expect(() => validateBackupKeyStatus({ ...status, keys: [{ ...active, providerSecret: SOURCE_SECRET }] })).toThrow('could not be verified');
  });

  it('keeps new encryption fenced but offers an explicitly selected disjoint historical decrypt key during a readable lifecycle hold', () => {
    const old = key({ keyId: OLD_KEY_ID, fingerprint: OLD_FINGERPRINT, generation: 1, role: 'decrypt-only' });
    const current = key({ keyId: ACTIVE_KEY_ID, fingerprint: ACTIVE_FINGERPRINT, generation: 2, role: 'active' });
    const held = validateBackupKeyStatus(emptyStatus('recovery-required', {
      revision: 12, recoveryRequired: true, keys: [old, current],
      exports: [exportRecord({ keyRecord: old }), exportRecord({ keyRecord: current, exportId: uuid(3), exportGeneration: 2 })]
    }));
    expect(managedSelectionFor(held, current)).toBeNull();
    expect(restoreKeyChoices(held)).toEqual([expect.objectContaining({ generation: 1, role: 'decrypt-only', selection: expect.objectContaining({ keyId: OLD_KEY_ID, expectedRevision: 12 }) })]);

    const unreadable = { ...held, revision: null };
    expect(restoreKeyChoices(unreadable)).toEqual([]);
    expect(canonicalManagedSelection({ mode: 'managed-key', modelId: MODEL_ID, keyId: OLD_KEY_ID,
      fingerprint: OLD_FINGERPRINT, expectedRevision: 12 })).toBe(JSON.stringify({ mode: 'managed-key', modelId: MODEL_ID,
      keyId: OLD_KEY_ID, fingerprint: OLD_FINGERPRINT, expectedRevision: 12 }));
  });

  it('does not fetch for a non-Owner or in Demo Mode and never displays a fake enable control', async () => {
    installBrowserCrypto();
    const fetch = vi.fn();
    const nonOwner = mountOwner({ fetchImpl: fetch, role: 'keeper' });
    await flush();
    expect(fetch).not.toHaveBeenCalled();
    expect(document.getElementById('backup-key-status').textContent).toContain('Owner-only');
    expect(document.getElementById('backup-key-actions').querySelectorAll('button')).toHaveLength(0);
    nonOwner.controller.reset();

    const state = emptyStatus('disabled', { enabled: false, modelId: null, revision: null });
    const disabled = mountOwner({ state, fetchImpl: vi.fn(async () => response(state)) });
    await waitForStatus('Managed keys are off on the server. Plain ZIPs remain available.');
    expect(document.getElementById('backup-key-actions').querySelectorAll('button')).toHaveLength(0);
    expect(document.querySelector('[name="backup-encryption-mode"][value="plain"]').checked).toBe(true);
    expect(document.querySelector('[name="backup-encryption-mode"][value="managed-key"]').disabled).toBe(true);
    disabled.ctx.state.demoModeActive = true;
    disabled.controller.sync();
    expect(document.getElementById('backup-key-status').textContent).toContain('unavailable in Demo Mode');
  });
});

describe('Owner-confirmed key lifecycle', () => {
  it('notifies prepared-copy consumers when a failed operation invalidates the active selection', async () => {
    installBrowserCrypto();
    const status = activeStatus(9);
    const onStatusChange = vi.fn();
    const h = mountOwner({ state: status, onStatusChange, fetchImpl: async path => {
      if (path === '/api/backup/keys/status') return response(status);
      if (path === '/api/backup/keys/confirm') return response({ grant: 'synthetic-grant', expiresAt: new Date(Date.now() + 300000).toISOString() });
      return response({ code: 'BACKUP_KEY_RECOVERY_REQUIRED' }, false, 409);
    } });
    await waitForStatus('An active key is available');
    expect(h.controller.getManagedSelection()).not.toBeNull();
    onStatusChange.mockClear();
    findButton(document.getElementById('backup-key-actions'), 'Create rotation candidate').click();
    await submitOwnerConfirmation();
    expect(h.controller.getManagedSelection()).toBeNull();
    expect(onStatusChange).toHaveBeenCalled();
  });

  it('initializes, creates, publishes, downloads, acknowledges, activates, and rotates through fresh exact requests', async () => {
    installBrowserCrypto();
    let status = emptyStatus('not-initialized', { revision: null });
    const confirmations = [];
    const operations = [];
    const downloads = [];
    let grantNumber = 0;
    const fetch = vi.fn(async (path, options = {}) => {
      if (path === '/api/backup/keys/status') return response(JSON.parse(JSON.stringify(status)));
      if (path === '/api/backup/keys/confirm') {
        const body = JSON.parse(options.body); confirmations.push({ path, options, body });
        return response({ grant: `owner-grant-${++grantNumber}`, expiresAt: new Date(Date.now() + 300000).toISOString() });
      }
      if (path === '/api/backup/keys/operations') {
        const body = JSON.parse(options.body); operations.push({ path, options, body });
        const request = body.request;
        if (request.type === 'INITIALIZE') status = emptyStatus('ready', { revision: 0 });
        else if (request.type === 'CREATE_CANDIDATE') {
          const next = key({ keyId: request.keyId, fingerprint: 'e'.repeat(64), generation: status.keys.length + 1, role: 'pending' });
          status = { ...status, revision: status.revision + 1, keys: [...status.keys, next] };
        } else if (request.type === 'EXPORT_RECOVERY') {
          const pending = status.keys.find(item => item.keyId === request.keyId);
          const record = exportRecord({ keyRecord: pending, exportId: request.exportId, exportGeneration: status.exports.length + 1, status: 'published' });
          status = { ...status, revision: status.revision + 2, exports: [...status.exports, record] };
        } else if (request.type === 'ACK_EXPORT') {
          status = { ...status, revision: status.revision + 1, exports: status.exports.map(item => item.exportId === request.binding.exportId ? { ...item, status: 'acknowledged' } : item) };
        } else if (request.type === 'ACTIVATE_CANDIDATE') {
          status = { ...status, revision: status.revision + 1,
            keys: status.keys.map(item => item.keyId === request.keyId ? { ...item, role: 'active' }
              : item.role === 'active' ? { ...item, role: 'decrypt-only' } : item) };
        } else if (request.type === 'CANCEL_CANDIDATE') {
          status = { ...status, revision: status.revision + 1,
            keys: status.keys.map(item => item.keyId === request.keyId ? { ...item, role: 'retired', reason: 'cancelled-pending' } : item) };
        }
        return response({ opId: request.opId, type: request.type, result: 'recorded' });
      }
      if (path.endsWith('/download')) {
        downloads.push({ path, options, body: JSON.parse(options.body) });
        return responseWithBlob('{"synthetic":"recovery material"}');
      }
      return response({ error: 'unmatched test route' }, false, 404);
    });
    const h = mountOwner({ state: status, fetchImpl: fetch });
    await waitForStatus('not initialized');
    expect(fetch.mock.calls.filter(([path]) => path === '/api/backup/keys/confirm')).toHaveLength(0);
    expect(findButton(document.getElementById('backup-key-actions'), 'Initialize protected key storage')).not.toBeNull();

    findButton(document.getElementById('backup-key-actions'), 'Initialize protected key storage').click();
    document.getElementById('backup-key-password').value = 'cancel this confirmation';
    document.getElementById('backup-key-confirm-cancel').click();
    expect(document.getElementById('backup-key-confirmation').hidden).toBe(true);
    expect(document.getElementById('backup-key-password').value).toBe('');
    expect(findButton(document.getElementById('backup-key-actions'), 'Initialize protected key storage')).not.toBeNull();
    expect(document.activeElement).toBe(document.getElementById('backup-key-status'));
    expect(confirmations).toHaveLength(0);
    const initialize = findButton(document.getElementById('backup-key-actions'), 'Initialize protected key storage');
    initialize.click();
    expect(document.getElementById('backup-key-confirmation').hidden).toBe(false);
    expect(document.activeElement).toBe(document.getElementById('backup-key-password'));
    await submitOwnerConfirmation();
    await waitForStatus('no active managed key');
    expect(confirmations[0].body).toEqual({ request: { opId: expect.stringMatching(/^[0-9a-f-]{36}$/), expectedRevision: 0, type: 'INITIALIZE' }, password: '  synthetic Owner password  ' });
    expect(operations[0].body).toEqual({ request: confirmations[0].body.request, grant: 'owner-grant-1' });

    const create = findButton(document.getElementById('backup-key-actions'), 'Create recovery key');
    create.click();
    const createCopy = document.getElementById('backup-key-confirmation-copy').textContent;
    expect(createCopy).toContain('cannot encrypt backups');
    await submitOwnerConfirmation(' Owner create ');
    await vi.waitFor(() => expect(document.getElementById('backup-key-actions').textContent).toContain('Publish recovery file'));
    const createRequest = operations[1].body.request;
    expect(Object.keys(createRequest).sort()).toEqual(['expectedRevision', 'keyId', 'opId', 'type']);
    expect(createRequest).toMatchObject({ expectedRevision: 0, type: 'CREATE_CANDIDATE' });
    expect(createRequest.opId).toMatch(/^[0-9a-f-]{36}$/); expect(createRequest.keyId).toMatch(/^[0-9a-f-]{36}$/);

    findButton(document.getElementById('backup-key-actions'), 'Publish recovery file').click();
    await submitOwnerConfirmation(' Owner publish ');
    await vi.waitFor(() => expect(document.getElementById('backup-key-actions').textContent).toContain('Acknowledge this recovery file'));
    const exportRequest = operations[2].body.request;
    expect(Object.keys(exportRequest).sort()).toEqual(['expectedRevision', 'exportId', 'keyId', 'opId', 'type']);
    expect(exportRequest.type).toBe('EXPORT_RECOVERY');
    expect(exportRequest.exportId).toMatch(/^[0-9a-f-]{36}$/);
    expect(document.getElementById('backup-key-actions').textContent).toContain('Download recovery file');

    const downloadButton = findButton(document.getElementById('backup-key-inventory'), 'Download recovery file');
    vi.spyOn(window.HTMLAnchorElement.prototype, 'click').mockImplementation(function click() { this.dataset.syntheticClick = 'true'; });
    downloadButton.click();
    const downloadConfirmCount = confirmations.length;
    await submitOwnerConfirmation(' Owner download ');
    expect(confirmations[downloadConfirmCount].body.request).toMatchObject({
      type: 'DOWNLOAD_RECOVERY', expectedRevision: status.revision,
      binding: expect.objectContaining({ modelId: MODEL_ID, purpose: 'portable-backup', keyId: createRequest.keyId,
        fingerprint: 'e'.repeat(64), keyGeneration: 1, exportId: exportRequest.exportId,
        exportGeneration: 1, descriptorVersion: 1, descriptorSha256: DIGEST })
    });
    expect(Object.keys(confirmations[downloadConfirmCount].body.request.binding).sort()).toEqual([
      'descriptorSha256', 'descriptorVersion', 'exportGeneration', 'exportId', 'fingerprint', 'keyGeneration', 'keyId', 'modelId', 'purpose'
    ]);
    expect(downloads).toHaveLength(1);
    expect(downloads[0].path).toBe(`/api/backup/keys/exports/${exportRequest.exportId}/download`);
    expect(Object.keys(downloads[0].body).sort()).toEqual(['grant', 'request']);
    expect(window.URL.createObjectURL).toHaveBeenCalledOnce();
    expect(window.URL.revokeObjectURL).toHaveBeenCalledWith('blob:synthetic-recovery');
    expect(operations).toHaveLength(3);
    expect(status.exports[0].status).toBe('published');
    expect(document.getElementById('backup-key-status').textContent).toContain('does not confirm saving');

    const ack = findButton(document.getElementById('backup-key-actions'), 'Acknowledge this recovery file');
    ack.click();
    document.getElementById('backup-key-password').value = 'Owner ack';
    document.getElementById('backup-key-confirmation').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flush();
    expect(confirmations).toHaveLength(downloadConfirmCount + 1);
    expect(document.getElementById('backup-key-confirmation-error').textContent).toContain('acknowledgement');
    expect(operations).toHaveLength(3);
    await submitOwnerConfirmation(' Owner ack ', true);
    await vi.waitFor(() => expect(document.getElementById('backup-key-actions').textContent).toContain('Activate recovery key'));
    const ackRequest = operations[3].body.request;
    expect(Object.keys(ackRequest).sort()).toEqual(['binding', 'expectedRevision', 'opId', 'type']);
    expect(ackRequest.type).toBe('ACK_EXPORT');
    expect(Object.keys(ackRequest.binding)).toHaveLength(9);
    expect(status.exports[0].status).toBe('acknowledged');

    findButton(document.getElementById('backup-key-actions'), 'Activate recovery key').click();
    await submitOwnerConfirmation(' Owner activate ');
    await vi.waitFor(() => expect(document.getElementById('backup-key-status').textContent).toContain('An active key is available'));
    expect(operations[4].body.request).toMatchObject({ type: 'ACTIVATE_CANDIDATE', keyId: createRequest.keyId });
    expect(h.controller.getManagedSelection()).toEqual({ mode: 'managed-key', modelId: MODEL_ID,
      keyId: createRequest.keyId, fingerprint: 'e'.repeat(64), expectedRevision: status.revision });
    expect(document.getElementById('backup-key-password').value).toBe('');
    expect(JSON.stringify(h.ctx.state)).not.toContain('Owner activate');
    expect(window.localStorage.length).toBe(0);

    const rotate = findButton(document.getElementById('backup-key-actions'), 'Create rotation candidate');
    rotate.click();
    expect(document.getElementById('backup-key-confirmation-copy').textContent).toContain('remains active for future exports');
    await submitOwnerConfirmation(' Owner rotate ');
    expect(status.keys.find(item => item.keyId === createRequest.keyId).role).toBe('active');
    const candidate = status.keys.find(item => item.role === 'pending');
    expect(candidate).toBeTruthy();
    expect(h.controller.getManagedSelection().keyId).toBe(createRequest.keyId);
    expect(operations[5].body.request.type).toBe('CREATE_CANDIDATE');
    findButton(document.getElementById('backup-key-actions'), 'Cancel pending candidate').click();
    expect(document.getElementById('backup-key-confirmation-copy').textContent).toContain('leaves the current active key unchanged');
    await submitOwnerConfirmation(' Owner cancel ');
    expect(Object.keys(operations[6].body.request).sort()).toEqual(['expectedRevision', 'keyId', 'opId', 'type']);
    expect(operations[6].body.request).toMatchObject({ type: 'CANCEL_CANDIDATE', keyId: candidate.keyId });
    expect(status.keys.find(item => item.keyId === createRequest.keyId).role).toBe('active');
    expect(status.keys.find(item => item.keyId === candidate.keyId)).toMatchObject({ role: 'retired', reason: 'cancelled-pending' });
  });

  it('requires an explicit loss acknowledgement and never falls back to an older key', async () => {
    installBrowserCrypto();
    let status = activeStatus(9);
    const operations = [];
    const fetch = vi.fn(async (path, options = {}) => {
      if (path === '/api/backup/keys/status') return response(JSON.parse(JSON.stringify(status)));
      if (path === '/api/backup/keys/confirm') return response({ grant: 'loss-grant', expiresAt: new Date(Date.now() + 300000).toISOString() });
      if (path === '/api/backup/keys/operations') {
        const body = JSON.parse(options.body); operations.push(body);
        status = { ...status, revision: status.revision + 1, keys: status.keys.map(item => item.keyId === ACTIVE_KEY_ID ? { ...item, role: 'retired', reason: 'reported-lost' } : item) };
        return response({ opId: body.request.opId, type: body.request.type });
      }
      return response({});
    });
    const h = mountOwner({ state: status, fetchImpl: fetch });
    await waitForStatus('An active key is available');
    findButton(document.getElementById('backup-key-actions'), 'Report active key lost').click();
    expect(document.getElementById('backup-key-confirmation-copy').textContent).toContain('will not fall back to an older key');
    await submitOwnerConfirmation(' Owner loss ', true);
    await waitForStatus('A key has been reported lost');
    expect(Object.keys(operations[0].request).sort()).toEqual(['expectedRevision', 'keyId', 'opId', 'type']);
    expect(operations[0].request.type).toBe('REPORT_LOST');
    expect(h.controller.getManagedSelection()).toBeNull();
    expect(document.getElementById('backup-key-actions').textContent).toContain('Create recovery key');
    expect(document.getElementById('backup-key-status').textContent).not.toContain('older key is active');
  });
});

describe('explicit managed export and staged restore material', () => {
  const options = { format_version: 2,
    terrariums: [{ id: 'fern', name: 'Synthetic enclosure', role: 'animal' }],
    categories: ['core', 'observations', 'reports', 'uploads', 'sensor_cache', 'sensor_authority'].map(id => ({ id,
      label: id, mandatory: id === 'core', available: id !== 'sensor_authority', selected_by_default: id !== 'sensor_authority' })),
    limits: { max_entries: 5000, max_entry_bytes: 52428800, max_total_bytes: 536870912 } };

  it('sends the exact managed selection only when explicitly selected and never falls back if it disappears', async () => {
    installBrowserCrypto();
    document.body.innerHTML = html;
    const selection = { mode: 'managed-key', modelId: MODEL_ID, keyId: ACTIVE_KEY_ID, fingerprint: ACTIVE_FINGERPRINT, expectedRevision: 8 };
    let selectionAvailable = true;
    const posts = [];
    const fetch = vi.fn(async (path, init = {}) => {
      if (path === '/api/backup/export/options') return response(options);
      if (path === '/api/backup/export/jobs' && init.method === 'POST') {
        posts.push(JSON.parse(init.body)); return response({ job_id: RESTORE_JOB, status: 'ready', phase: 'ready' });
      }
      if (path.endsWith('/download')) return responseWithBlob('synthetic encrypted zip');
      return response({});
    });
    const ctx = { state: { backupAvailabilityKnown: true, experimentalFeatures: { features: { blue_whale: true } }, terrariumsRegistry: [] } };
    const ports = { document, window, fetch, currentRole: vi.fn(() => 'owner'), isExperimentalEnabled: () => true, showToast: vi.fn(),
      isRestoreActive: vi.fn(() => false), syncRestore: vi.fn(), navigateProtectedProfile: vi.fn(),
      getManagedSelection: vi.fn(() => selectionAvailable ? selection : null),
      getManagedSelectionSummary: vi.fn(() => selectionAvailable ? { generation: 4, fingerprint: ACTIVE_FINGERPRINT, expectedRevision: 8 } : null) };
    const controller = createSelectiveExportController(ctx, ports); const dispose = controller.bind(); registerDisposer(dispose);
    vi.spyOn(window.HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    await controller.load();
    const managedRadio = document.querySelector('[name="backup-encryption-mode"][value="managed-key"]');
    managedRadio.checked = true; managedRadio.dispatchEvent(new Event('change', { bubbles: true }));
    expect(document.getElementById('backup-encryption-summary').textContent).toContain('key generation 4');
    await controller.start();
    expect(posts).toHaveLength(1);
    expect(posts[0]).toEqual({ format_version: 2, terrariums: ['fern'],
      categories: ['core', 'observations', 'reports', 'uploads', 'sensor_cache'], encryption: selection });

    selectionAvailable = false;
    managedRadio.checked = true; managedRadio.dispatchEvent(new Event('change', { bubbles: true }));
    await controller.start();
    expect(posts).toHaveLength(1);
    expect(document.getElementById('backup-encryption-summary').textContent).toContain('will not fall back to plaintext');
  });

  it('uses fixed export error copy instead of showing server diagnostics or material', async () => {
    installBrowserCrypto();
    document.body.innerHTML = html;
    const fetch = vi.fn(async (path, init = {}) => {
      if (path === '/api/backup/export/options') return response(options);
      if (path === '/api/backup/export/jobs' && init.method === 'POST') return response({ job_id: RESTORE_JOB,
        status: 'failed', phase: 'failed', error: { code: 'BACKUP_EXPORT_FAILED', message: `${SOURCE_SECRET} /private/synthetic-root` } });
      return response({});
    });
    const ctx = { state: { backupAvailabilityKnown: true, experimentalFeatures: { features: { blue_whale: true } }, terrariumsRegistry: [] } };
    const toast = vi.fn();
    const controller = createSelectiveExportController(ctx, { document, window, fetch, currentRole: () => 'owner', isExperimentalEnabled: () => true, isRecoveryAllowed: () => false, showToast: toast,
      isRestoreActive: () => false, syncRestore: vi.fn(), navigateProtectedProfile: vi.fn(),
      getManagedSelection: () => null, getManagedSelectionSummary: () => null });
    const dispose = controller.bind(); registerDisposer(dispose);
    await controller.load(); await controller.start();
    const progress = document.getElementById('backup-export-progress').textContent;
    expect(progress).toContain('The backup could not be completed');
    expect(progress).not.toContain(SOURCE_SECRET);
    expect(progress).not.toContain('/private/');
    expect(toast).toHaveBeenCalledWith('Backup could not be downloaded. Review the backup status.', 'error');
  });
});
