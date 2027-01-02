import { afterEach, describe, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import { createOnboardingRestoreController } from '../../public/app/features/backup-restore/onboarding-restore.js';

const hash = 'a'.repeat(64);
const id = '12345678-1234-4123-8123-123456789abc';
const job = (extra = {}) => ({ id, sha256: hash, status: 'uploaded', ...extra });
const preview = { archive_scope: 'selective', checksum_verified: true, selection: { terrariums: ['fern'], categories: ['core'] },
  categories: [{ id: 'core', status: 'included' }], files: [{ path: 'notes/fern/config.json', action: 'write' }],
  terrariums: [{ id: 'fern', name: 'Fern', action: 'create' }] };
const response = (data, status = 200) => ({ ok: status < 400, status, json: async () => data });
let controller;
function fixture(handler, { owner = false } = {}) {
  document.body.innerHTML = '<main></main>';
  const mount = document.querySelector('main');
  const ports = { mount, document, window, fetch: vi.fn(async (url, options) => {
    if (url === '/api/backup/keys/status' && !owner) return response({ enabled: false });
    return handler(url, options);
  }), showToast: vi.fn(), showConfirmDialog: vi.fn().mockResolvedValue(true), onBack: vi.fn(),
  onComplete: vi.fn(), onBusyChange: vi.fn() };
  const ctx = owner ? { state: { auth: { enabled: true, authenticated: true, userId: 'u1', role: 'owner' }, demoModeActive: false } } : {};
  controller = createOnboardingRestoreController(ctx, ports);
  controller.open();
  const q = selector => mount.querySelector(selector);
  const selectFile = (selector, file) => {
    Object.defineProperty(q(selector), 'files', { value: [file], configurable: true });
    q(selector).dispatchEvent(new Event('change'));
  };
  const choose = source => { const radio = q(`input[value="${source}"]`); radio.checked = true; radio.dispatchEvent(new Event('change')); };
  const primary = () => q('#ob-restore-primary').click();
  selectFile('#ob-restore-file', new File(['zip'], 'backup.zip'));
  return { ports, mount, q, selectFile, choose, primary };
}
const calls = (f, suffix) => f.ports.fetch.mock.calls.filter(([url]) => url.endsWith(suffix));
afterEach(() => { controller?.dispose(); window.localStorage.clear(); vi.restoreAllMocks(); document.body.innerHTML = ''; });

describe('first-run staged restore', () => {
  const key = 'terrarium_selective_restore_job_v2';
  const selected = { id, sha256: hash, mode: 'overwrite' };
  const saved = () => JSON.parse(localStorage.getItem(key));
  const peer = { ...selected, mode: 'additive' };
  const interrupted = { ...peer, status: 'interrupted', restore_scope: 'selective',
    recovery_required: true, recovery_guidance: 'review_to_resume' };

  it.each(['same', 'other', 'warning', 'interrupted', 'rebind'])('recovers a mode-only reference from verified status: %s', async phase => {
    const resume = phase === 'interrupted' || phase === 'rebind';
    const warning = phase === 'warning';
    const status = resume ? interrupted : { ...(phase === 'same' ? selected : peer), status: 'applied',
      ...(warning ? { persistence_warning: { code: 'RESTORE_APPLY_PERSIST_FAILED' } } : {}) };
    const handler = url => response(url.endsWith('/preview') ? { ...interrupted, preview } : status);
    const f = fixture(handler);
    localStorage.setItem(key, JSON.stringify(selected));
    if (phase === 'rebind') {
      f.ports.fetch.mockResolvedValueOnce(response(job({ status: 'previewed', mode: null })));
      await controller.recover();
      controller.dispose();
      controller = createOnboardingRestoreController({}, f.ports);
      controller.open();
    }
    await controller.recover();
    expect(saved()).toEqual(resume ? peer : warning ? { ...peer, completion_pending: true } : null);
    expect(f.q('.onboarding-restore-complete').hidden).toBe(resume || warning);
    expect(calls(f, '/apply')).toHaveLength(0);
    expect(f.ports.showConfirmDialog).not.toHaveBeenCalled();
    if (!resume && !warning) return;
    expect(f.q('#ob-restore-mode').value).toBe(peer.mode);
    expect(f.q('#ob-restore-mode').disabled).toBe(true);
    if (resume) f.primary();
    await vi.waitFor(() => expect(controller.isBusy()).toBe(false));
    expect(f.q('#ob-restore-primary').textContent).toBe(resume ? 'Resume restore' : 'Finish restore');
    f.ports.showConfirmDialog.mockResolvedValueOnce(false);
    f.primary();
    await vi.waitFor(() => expect(f.ports.showConfirmDialog).toHaveBeenCalledOnce());
    expect(calls(f, '/apply')).toHaveLength(0);
  });

  it.each([undefined, null, 'unknown'])('never assigns selected mode to unverified peer Finish: %s', async mode => {
    localStorage.setItem(key, JSON.stringify(selected));
    let status = job({ status: 'applied', completion_pending: true, mode });
    const f = fixture(() => response(status));
    await controller.recover();
    expect(f.q('#ob-restore-primary').hidden || f.q('#ob-restore-primary').disabled).toBe(true);
    expect(saved()).toEqual({ id, sha256: hash, completion_pending: true });
    status = { ...peer, status: 'applied' };
    f.q('#ob-restore-refresh').click();
    await vi.waitFor(() => expect(controller.isBusy()).toBe(false));
    expect(saved()).toEqual({ ...peer, completion_pending: true });
    expect(f.q('#ob-restore-primary').textContent).toBe('Finish restore');
    expect(f.q('#ob-restore-primary').disabled).toBe(false);
    expect(calls(f, '/apply')).toHaveLength(0);
  });

  it.each(['additive', null, undefined, 'invalid'].flatMap(mode =>
    ['interrupted', 'Finish'].map(kind => [kind, mode])))('keeps the original %s through contradictory terminal mode %s', async (kind, mode) => {
    const finish = kind === 'Finish';
    const pointer = finish ? { ...selected, completion_pending: true } : selected;
    localStorage.setItem(key, JSON.stringify(pointer));
    let status = finish ? { ...pointer, status: 'applied' } : { ...interrupted, mode: selected.mode };
    const f = fixture(() => response(status));
    await controller.recover();
    status = job({ status: 'applied', mode });
    f.q('#ob-restore-refresh').click();
    await vi.waitFor(() => expect(controller.isBusy()).toBe(false));
    expect(calls(f, `/${id}`)).toHaveLength(2);
    expect(saved()).toEqual(pointer);
    expect(f.q('.onboarding-restore-complete').hidden).toBe(true);
    expect(f.q('#ob-restore-cancel').hidden || f.q('#ob-restore-cancel').disabled).toBe(true);
    expect(calls(f, '/apply')).toHaveLength(0);
  });

  it.each(['applied', 'cancel_required', 'cancel_additive_conflict', 'verify_evidence'])(
    'reconciles a repeat preview after a lost first-run reply: %s', async outcome => {
      let seen = false;
      const f = fixture(url => {
        if (url.endsWith('/apply')) throw new Error('offline');
        if (!url.endsWith('/preview')) return response(job());
        if (!seen) { seen = true; return response(job({ status: 'previewed', preview })); }
        const status = outcome === 'applied' ? { status: 'applied', restore_audit: { view_latest_data_date: '2024-02-01' } }
          : { status: 'interrupted', recovery_required: true, ...(outcome === 'cancel_required'
            ? { cancel_required: true } : { recovery_guidance: outcome }) };
        return response(job({ ...status, mode: 'additive', preview }));
      });
      f.primary();
      await vi.waitFor(() => expect(f.q('#ob-restore-primary').textContent).toBe('Restore backup'));
      f.primary();
      await vi.waitFor(() => expect(f.q('#ob-restore-primary').textContent).toBe('Preview backup'));
      f.primary();
      await vi.waitFor(() => expect(f.q('#ob-restore-primary').hidden).toBe(true));
      expect(f.q('.onboarding-restore-complete').hidden).toBe(outcome !== 'applied');
      expect(f.mount.textContent).toMatch(outcome === 'applied' ? /2024-02-01/ : outcome === 'verify_evidence' ? /could not verify/i : /cancel this staged restore/i);
      expect(calls(f, '/apply')).toHaveLength(1);
      expect(calls(f, '/preview')).toHaveLength(2);
    });

  it('requires mount, document and window', () => {
    for (const caps of [{}, { mount: document.body }, { mount: document.body, document }]) {
      expect(() => createOnboardingRestoreController({}, caps)).toThrow(TypeError);
    }
  });

  it.each(['http', 'network'])('handles managed key status %s failure', async failure => {
    const f = fixture(() => {
      if (failure === 'network') throw new Error('offline');
      return response({}, 500);
    }, { owner: true });
    await vi.waitFor(() => expect(calls(f, '/api/backup/keys/status')).toHaveLength(1));
    await vi.waitFor(() => expect(f.q('#ob-restore-managed-key').textContent).toContain('No decryptable'));
    expect(f.q('input[value="managed-key"]').disabled).toBe(true);
  });

  it('loads acknowledged managed keys and confirms the selected key for preview', async () => {
    Object.defineProperty(window.crypto, 'subtle', { value: webcrypto.subtle, configurable: true });
    const keys = ['active', 'decrypt-only'].map((role, i) => ({ keyId: `12345678-1234-4123-8123-123456789ab${i}`, fingerprint: String(i + 1).repeat(64), generation: i + 1, role, reason: null }));
    const status = { enabled: true, state: 'ready', modelId: id, revision: 2, keys, operations: [], recoveryRequired: false,
      exports: keys.map((key, i) => ({ modelId: id, purpose: 'portable-backup', keyId: key.keyId, fingerprint: key.fingerprint,
        keyGeneration: key.generation, exportId: `22345678-1234-4123-8123-123456789ab${i}`, exportGeneration: i + 1,
        descriptorVersion: 1, descriptorSha256: hash, status: 'acknowledged' })) };
    const f = fixture(url => {
      if (url.endsWith('/status')) return response(status);
      if (url.endsWith('/confirm')) return response({ grant: 'grant', expiresAt: '2030-01-01' });
      if (url.endsWith('/preview')) return response(job({ status: 'previewed', preview }));
      return response(job());
    }, { owner: true });
    await vi.waitFor(() => expect(f.q('#ob-restore-managed-key').options).toHaveLength(3));
    f.choose('managed-key');
    f.primary();
    await vi.waitFor(() => expect(f.q('#ob-restore-error').textContent).toContain('Choose an available key'));
    f.choose('managed-key');
    f.q('#ob-restore-managed-key').value = keys[1].keyId;
    f.q('#ob-restore-managed-key').dispatchEvent(new Event('change'));
    f.primary();
    await vi.waitFor(() => expect(f.q('#ob-restore-owner-confirm').hidden).toBe(false));
    f.q('#ob-restore-owner-confirm').dispatchEvent(new Event('submit', { cancelable: true }));
    expect(f.q('.backup-key-confirmation-error').textContent).toContain('Enter your Owner password');
    f.q('#ob-restore-owner-password').value = 'owner';
    f.q('#ob-restore-owner-confirm').dispatchEvent(new Event('submit', { cancelable: true }));
    await vi.waitFor(() => expect(f.q('#ob-restore-primary').textContent).toBe('Restore backup'));
    expect(JSON.parse(calls(f, '/preview')[0][1].body).managedKey.keyId).toBe(keys[1].keyId);
  });

  it.each(['declined', 'aborted', 'interrupted', 'network'])('handles cancellation: %s', async outcome => {
    let cancelled = false;
    const f = fixture(url => {
      if (url.endsWith('/abort')) {
        if (outcome === 'network') throw new Error('offline');
        cancelled = outcome === 'aborted';
        return response({ status: outcome });
      }
      if (cancelled) return response(job({ status: 'aborted', files_written_count: 0, live_writes_performed: false }));
      return response(job());
    });
    window.localStorage.setItem('terrarium_selective_restore_job_v2', JSON.stringify({ id, sha256: hash }));
    await controller.recover();
    f.ports.showConfirmDialog.mockResolvedValue(outcome !== 'declined');
    f.q('#ob-restore-cancel').click();
    await vi.waitFor(() => expect(f.ports.showConfirmDialog).toHaveBeenCalled());
    if (outcome === 'declined') {
      expect(calls(f, '/abort')).toHaveLength(0);
    } else if (outcome === 'aborted') {
      await vi.waitFor(() => expect(controller.hasActiveJob()).toBe(false));
      expect(f.ports.showToast).toHaveBeenCalledWith('Staged restore cancelled.', 'info');
    } else {
      await vi.waitFor(() => expect(controller.isBusy()).toBe(false));
      expect(f.q('#ob-restore-error').textContent).toContain('Cancellation could not be confirmed.');
      expect(controller.hasActiveJob()).toBe(true);
    }
  });

  it.each(['offline', 'wrong archive', 'unreadable', 'missing', 'conflict on GET'])(
    'checks a delayed status after acknowledging Cancel: %s', async failure => {
      const read = Promise.withResolvers();
      const settled = job({ status: 'aborted', mode: 'overwrite', files_written_count: 1 });
      const steps = [response(job()), response({ id, status: 'aborted' }), read.promise, response(settled)];
      const f = fixture(() => steps.shift());
      window.localStorage.setItem('terrarium_selective_restore_job_v2', JSON.stringify({ id, sha256: hash }));
      await controller.recover();
      f.q('#ob-restore-cancel').click();
      await vi.waitFor(() => expect(calls(f, `/${id}`)).toHaveLength(2));
      expect(f.q('#ob-restore-refresh').disabled).toBe(true);
      expect(f.q('#ob-restore-cancel').disabled).toBe(true);
      expect(f.ports.showToast).not.toHaveBeenCalled();
      if (failure === 'offline') read.reject(new Error('private detail'));
      else if (failure === 'wrong archive') read.resolve(response({ ...settled, sha256: 'b'.repeat(64) }));
      else if (failure === 'unreadable') read.resolve(response(null));
      else if (failure === 'missing') read.resolve(response({ code: 'RESTORE_JOB_NOT_FOUND' }, 404));
      else read.resolve(response({ code: 'RESTORE_JOB_ALREADY_APPLIED', error: 'private detail' }, 409));
      await vi.waitFor(() => expect(controller.isBusy()).toBe(false));
      const alert = f.q('#ob-restore-error');
      const message = alert.textContent;
      expect(alert.hidden).toBe(false);
      expect(f.q('#ob-restore-primary').hidden).toBe(true);
      expect(f.q('#ob-restore-cancel').disabled).toBe(true);
      expect(f.q('.onboarding-restore-recovery-note').textContent).toContain('Refresh status');
      f.q('#ob-restore-refresh').click();
      await vi.waitFor(() => expect(controller.hasActiveJob()).toBe(false));
      expect(alert.textContent).toContain('Earlier files may remain applied.');
      expect(calls(f, '/abort')).toHaveLength(1);
      expect(calls(f, '/apply')).toHaveLength(0);
      expect(calls(f, `/${id}`)).toHaveLength(3);
      expect(f.ports.onComplete).not.toHaveBeenCalled();
      expect(message).toContain('Cancellation could not be confirmed.');
      expect(message).not.toMatch(/could not cancel|could not be completed|already applied|private detail|refresh|choose a ZIP/i);
    });

  it.each([
    [{ status: 'applied', mode: 'additive', completion_pending: 'bad' }, 'could not be verified'],
    [{ status: 'applied', mode: 'additive', completion_pending: false, persistence_warning: {} }, 'could not be verified'],
    [{ status: 'interrupted', recovery_required: true, recovery_guidance: 'verify_evidence' }, 'could not verify'],
    [{ status: 'interrupted', recovery_required: true, recovery_guidance: 'cancel_additive_conflict' }, 'Cancel this staged restore'],
    [{ status: 'interrupted', restore_scope: 'keeper_continuity' }, 'Keeper continuity'],
    [{ status: 'interrupted', protected_scope: 'protected_resident_profile' }, 'Protected resident archive']
  ])('displays recovery evidence for status %#', async (extra, text) => {
    const f = fixture(() => response(job(extra)));
    window.localStorage.setItem('terrarium_selective_restore_job_v2', JSON.stringify({ id, sha256: hash }));
    await controller.recover();
    expect(f.mount.textContent).toContain(text);
  });

  it('honors a declined apply and shows uncertain key accounting and persistence', async () => {
    const f = fixture(url => response(url.endsWith('/preview') ? job({ status: 'previewed', preview })
      : url.endsWith('/apply') ? { success: true, job_id: id, mode: 'additive', files_written: [], key_accounting_warning: true,
        persistence_warning: { code: 'OTHER' } } : job()));
    f.primary();
    await vi.waitFor(() => expect(f.q('#ob-restore-primary').textContent).toBe('Restore backup'));
    f.ports.showConfirmDialog.mockResolvedValueOnce(false);
    f.primary();
    await vi.waitFor(() => expect(f.ports.showConfirmDialog).toHaveBeenCalledOnce());
    expect(calls(f, '/apply')).toHaveLength(0);
    f.primary();
    await vi.waitFor(() => expect(f.q('#ob-restore-primary').textContent).toBe('Finish restore'));
    expect(f.q('#ob-restore-primary').disabled).toBe(true);
    expect(f.mount.textContent).toContain('Managed key accounting is uncertain');
  });

  it('cancels pending owner confirmation and refreshes on persisted return', async () => {
    Object.defineProperty(window.crypto, 'subtle', { value: webcrypto.subtle, configurable: true });
    const f = fixture(() => response(job()));
    f.choose('recovery-file');
    f.selectFile('#ob-restore-recovery-file', { size: 2, arrayBuffer: async () => new TextEncoder().encode('{}').buffer });
    f.primary();
    await vi.waitFor(() => expect(f.q('#ob-restore-owner-confirm').hidden).toBe(false));
    f.q('#ob-restore-owner-confirm button[type="button"]').click();
    await vi.waitFor(() => expect(controller.isBusy()).toBe(false));
    expect(f.q('#ob-restore-owner-confirm').hidden).toBe(true);
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    await vi.waitFor(() => expect(calls(f, `/${id}`)).toHaveLength(1));
    controller.close();
    controller.close();
    controller.dispose();
    controller.dispose();
    expect(f.mount.hidden).toBe(true);
  });
  it('skips privileged key-status probes when native Local Auth is disabled', async () => {
    const f = fixture(() => response(job()));
    expect(calls(f, '/api/backup/keys/status')).toHaveLength(0);
    expect(f.q('input[value="managed-key"]').disabled).toBe(true);
  });

  it('announces upload progress and clears it after the request settles', async () => {
    let finish;
    const upload = new Promise(resolve => { finish = resolve; });
    const f = fixture(url => url.endsWith('/preview') ? response(job({ status: 'previewed', preview })) : upload);
    f.primary();
    expect(f.q('#ob-restore-progress').hidden).toBe(false);
    expect(f.q('#ob-restore-progress').textContent).toContain('Uploading archive');
    expect(f.q('#ob-restore-primary').disabled).toBe(true);
    finish(response(job()));
    await vi.waitFor(() => expect(f.q('#ob-restore-primary').textContent).toBe('Restore backup'));
    expect(f.q('#ob-restore-progress').hidden).toBe(true);
  });

  it.each([['v1', 'dashboard'], ['v2', 'latest']])('restores plain %s and completes via %s', async (version, action) => {
    const result = { success: true, job_id: id, mode: 'additive', status: 'applied', files_written: ['one', 'two'], restore_audit: { terrarium_count: 1,
      observation_count: 3, report_count: 4, uploaded_image_count: 5, sensor_history_day_count: 6,
      view_latest_data_date: '2024-02-01' } };
    const withDla = { ...preview, ...(version === 'v1' ? { archive_scope: undefined } : {}), sensor_authority: { status: 'dormant', dla_root: 'b'.repeat(64),
      historical_sensor_events_count: 12, logical_series_count: 2, notice: 'dormant', activation_action: null } };
    const f = fixture(url => response(url.endsWith('/preview') ? job({ status: 'previewed', preview: withDla })
      : url.endsWith('/apply') ? result : job()));
    expect(f.q('#ob-restore-primary').textContent).toBe('Preview backup');
    const visiblePrimary = () => [...f.mount.querySelectorAll('.btn.primary')].filter(el => !el.closest('[hidden]'));
    expect(visiblePrimary().map(el => el.textContent)).toEqual(['Preview backup']);
    f.primary();
    await vi.waitFor(() => expect(f.q('#ob-restore-primary').textContent).toBe('Restore backup'));
    expect(visiblePrimary().map(el => el.textContent)).toEqual(['Restore backup']);
    f.primary();
    await vi.waitFor(() => expect(f.q('.onboarding-restore-complete').hidden).toBe(false));
    expect(f.ports.showConfirmDialog.mock.calls[0][0].message).toContain(`Archive SHA-256: ${hash}`);
    expect(calls(f, '/api/backup/restore/jobs')).toHaveLength(1);
    expect(f.q('.onboarding-restore-complete').textContent).toMatch(/2 files.*1 enclosure.*3 observations.*4 reports.*5 uploaded photos.*6 sensor-history days/s);
    expect(f.q('.onboarding-restore-complete').textContent).toContain('dormant');
    expect(f.q('#ob-restore-jump-latest').textContent).toContain('2024-02-01');
    f.q(action === 'latest' ? '#ob-restore-jump-latest' : '#ob-restore-open-dashboard').click();
    expect(f.ports.onComplete).toHaveBeenCalledWith({ result, jumpDate: action === 'latest' ? '2024-02-01' : null });
  });

  it('retains the staged encrypted archive and preserves exact passphrase while clearing the input', async () => {
    let n = 0;
    const f = fixture(url => url.endsWith('/preview')
      ? response({ code: ++n === 1 ? 'RESTORE_PASSPHRASE_REQUIRED' : 'RESTORE_AUTHENTICATION_FAILED' }, 400) : response(job()));
    f.primary();
    await vi.waitFor(() => expect(f.q('#ob-restore-error').dataset.kind).toBe('material-required'));
    expect(f.q('#ob-restore-material').classList.contains('restore-material-highlight')).toBe(true);
    f.choose('passphrase'); f.q('#onboarding-restore-passphrase').value = '  exact secret  '; f.primary();
    await vi.waitFor(() => expect(f.q('#ob-restore-error').dataset.kind).toBe('wrong-key'));
    expect(JSON.parse(calls(f, '/preview')[1][1].body).passphrase).toBe('  exact secret  ');
    expect(f.q('#onboarding-restore-passphrase').value).toBe('');
    expect(f.q('#ob-restore-error').textContent).toContain('no backdoor');
    expect(controller.hasActiveJob()).toBe(true);
    expect(calls(f, '/api/backup/restore/jobs')).toHaveLength(1);
  });

  it('confirms recovery-file material with Owner password, retrying a failed confirmation', async () => {
    Object.defineProperty(window.crypto, 'subtle', { value: webcrypto.subtle, configurable: true });
    let attempts = 0;
    const f = fixture(url => {
      if (url.endsWith('/confirm')) return ++attempts === 1 ? response({ code: 'BACKUP_KEY_CONFIRMATION_FAILED' }, 401)
        : response({ grant: 'grant', expiresAt: '2030-01-01T00:00:00Z' });
      if (url.endsWith('/preview')) return response(job({ status: 'previewed', preview }));
      if (url.endsWith('/apply')) return response({ success: true, job_id: id, mode: 'additive', files_written: [] });
      return response(job());
    });
    f.choose('recovery-file');
    f.selectFile('#ob-restore-recovery-file', { size: 2, arrayBuffer: async () => new TextEncoder().encode('{}').buffer });
    f.primary();
    await vi.waitFor(() => expect(f.q('#ob-restore-owner-confirm').hidden).toBe(false));
    expect(f.q('#ob-restore-owner-password').autocomplete).toBe('current-password');
    const submit = () => f.q('#ob-restore-owner-confirm').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    f.q('#ob-restore-owner-password').value = 'wrong'; submit();
    await vi.waitFor(() => expect(f.q('.backup-key-confirmation-error').textContent).toContain('confirmation failed'));
    expect(f.q('#ob-restore-owner-confirm').hidden).toBe(false);
    f.q('#ob-restore-owner-password').value = 'owner'; submit();
    await vi.waitFor(() => expect(f.q('#ob-restore-primary').textContent).toBe('Restore backup'));
    expect(JSON.parse(calls(f, '/confirm')[1][1].body).request).toMatchObject({ type: 'RESTORE_MATERIAL', expectedRevision: 0, phase: 'preview' });
    const previewBody = JSON.parse(calls(f, '/preview')[0][1].body);
    expect(previewBody).toMatchObject({ recoveryFile: '{}', keyConfirmation: { grant: 'grant' } });
    expect(Object.keys(previewBody.keyConfirmation).sort()).toEqual(['grant', 'request']);
    expect(f.q('#ob-restore-owner-password').value).toBe('');
    expect(f.q('#ob-restore-recovery-file').value).toBe('');
    f.choose('recovery-file');
    f.selectFile('#ob-restore-recovery-file', { size: 2, arrayBuffer: async () => new TextEncoder().encode('{}').buffer });
    f.primary();
    await vi.waitFor(() => expect(f.q('#ob-restore-owner-confirm').hidden).toBe(false));
    f.q('#ob-restore-owner-password').value = 'owner'; submit();
    await vi.waitFor(() => expect(f.q('.onboarding-restore-complete').hidden).toBe(false));
    expect(JSON.parse(calls(f, '/apply')[0][1].body)).toMatchObject({ recoveryFile: '{}', keyConfirmation: { grant: 'grant', request: { phase: 'apply' } } });
    expect(f.q('#ob-restore-owner-password').value).toBe('');
    expect(f.q('#ob-restore-recovery-file').value).toBe('');
  });

  it('locks additive conflict recovery to cancellation after apply', async () => {
    const f = fixture(url => {
      if (url.endsWith('/preview')) return response(job({ status: 'previewed', preview }));
      if (url.endsWith('/apply')) return response({ code: 'RESTORE_CONFLICT', recovery_required: true, job_id: id }, 409);
      return response(job());
    });
    f.primary();
    await vi.waitFor(() => expect(f.q('#ob-restore-primary').textContent).toBe('Restore backup'));
    f.primary();
    await vi.waitFor(() => expect(f.q('#ob-restore-error').dataset.kind).toBe('conflict'));
    expect(f.q('#ob-restore-primary').hidden).toBe(true);
    expect(f.q('#ob-restore-cancel').hidden).toBe(false);
    expect(f.q('#ob-restore-error').textContent).toContain('Cancel');
  });
  it.each([['UNSUPPORTED_MANIFEST', 'unsupported-version'], ['CHECKSUM_MISMATCH', 'corrupted-archive']])(
    'shows typed %s errors', async (code, kind) => {
      const f = fixture(url => url.endsWith('/preview') ? response({ code }, 400) : response(job()));
      f.primary(); await vi.waitFor(() => expect(f.q('#ob-restore-error').dataset.kind).toBe(kind));
      expect(f.q('#ob-restore-error').getAttribute('role')).toBe('alert');
    });

  it('refuses a protected resident archive without aborting and allows returning', async () => {
    const f = fixture(url => response(url.endsWith('/preview')
      ? job({ status: 'previewed', preview: { ...preview, archive_scope: 'protected_resident_profile' } }) : job()));
    f.primary();
    await vi.waitFor(() => expect(f.q('#ob-restore-error').textContent).toContain('cannot start a new installation'));
    expect(f.q('#ob-restore-primary').hidden).toBe(true);
    expect(f.q('#ob-restore-cancel').hidden).toBe(true);
    expect(f.q('#ob-restore-back').disabled).toBe(false);
    f.q('#ob-restore-cancel').click();
    expect(calls(f, '/abort')).toHaveLength(0);
    f.q('#ob-restore-back').click();
    expect(f.ports.onBack).toHaveBeenCalledOnce();
  });

  it.each([
    [job({ status: 'interrupted', mode: 'additive', recovery_guidance: 'review_to_resume' }), 'Review to prepare resume', false],
    [job({ status: 'applied', mode: 'additive', completion_pending: true }), 'Finish restore', true],
    [job({ status: 'interrupted', mode: 'additive', recovery_required: true, recovery_guidance: 'cancel_additive_conflict',
      error: { code: 'RESTORE_CONFLICT' } }), null, false]
  ])('rehydrates recovery state %# without uploading', async (status, label, cancelHidden) => {
    const f = fixture(url => response(url.endsWith('/preview') ? job({ status: 'interrupted', preview }) : status));
    window.localStorage.setItem('terrarium_selective_restore_job_v2', JSON.stringify({ id, sha256: hash, mode: 'additive' }));
    controller.open({ recoverExisting: true });
    await vi.waitFor(() => expect(calls(f, `/${id}`)).toHaveLength(1));
    await vi.waitFor(() => expect(controller.isBusy()).toBe(false));
    expect(f.q('#ob-restore-refresh').hidden).toBe(false);
    expect(f.q('#ob-restore-cancel').hidden).toBe(cancelHidden);
    if (label) {
      expect(f.q('#ob-restore-primary').textContent).toBe(label);
    } else {
      expect(f.q('#ob-restore-primary').hidden).toBe(true);
    }
    if (label === 'Review to prepare resume') {
      f.primary();
      await vi.waitFor(() => expect(f.q('#ob-restore-primary').textContent).toBe('Resume restore'));
    } else {
      expect(calls(f, '/preview')).toHaveLength(0);
    }
  });

  it('clears sensitive fields and cancels pending confirmation on pagehide', async () => {
    Object.defineProperty(window.crypto, 'subtle', { value: webcrypto.subtle, configurable: true });
    const f = fixture(() => response(job()));
    f.choose('recovery-file');
    f.selectFile('#ob-restore-recovery-file', { size: 2, arrayBuffer: async () => new TextEncoder().encode('{}').buffer });
    f.primary();
    await vi.waitFor(() => expect(f.q('#ob-restore-owner-confirm').hidden).toBe(false));
    f.q('#ob-restore-owner-password').value = 'secret';
    f.q('#onboarding-restore-passphrase').value = 'secret';
    window.dispatchEvent(new Event('pagehide'));
    await vi.waitFor(() => expect(controller.isBusy()).toBe(false));
    expect(f.q('#ob-restore-owner-confirm').hidden).toBe(true);
    expect(f.q('#ob-restore-owner-password').value).toBe('');
    expect(f.q('#onboarding-restore-passphrase').value).toBe('');
  });

  it.each(['failed', 'mismatched'])('never aborts an unverified recovered pointer after %s status', async kind => {
    const f = fixture(() => kind === 'failed' ? response({}, 500) : response(job({ sha256: 'b'.repeat(64) })));
    window.localStorage.setItem('terrarium_selective_restore_job_v2', JSON.stringify({ id, sha256: hash }));
    await controller.recover();
    expect(f.q('#ob-restore-cancel').disabled).toBe(true);
    f.q('#ob-restore-cancel').click();
    expect(calls(f, '/abort')).toHaveLength(0);
  });

  it.each(['malformed', 'unreadable'])('preserves pointer on %s apply receipt', async kind => {
    const f = fixture(url => {
      if (url.endsWith('/preview')) return response(job({ status: 'previewed', preview }));
      if (url.endsWith('/apply')) return kind === 'malformed' ? response({ status: 'applied' })
        : { ok: true, status: 200, json: async () => { throw new Error('bad JSON'); } };
      return response(job());
    });
    f.primary();
    await vi.waitFor(() => expect(f.q('#ob-restore-primary').textContent).toBe('Restore backup'));
    f.primary();
    await vi.waitFor(() => expect(f.q('#ob-restore-error').textContent).toContain('Refresh status'));
    expect(f.q('.onboarding-restore-complete').hidden).toBe(true);
    expect(window.localStorage.getItem('terrarium_selective_restore_job_v2')).not.toBeNull();
  });

  it('keeps pending completion disabled when recovery status fails', async () => {
    const f = fixture(() => response({}, 500));
    window.localStorage.setItem('terrarium_selective_restore_job_v2', JSON.stringify({ id, sha256: hash, mode: 'additive', completion_pending: true }));
    await controller.recover();
    expect(f.q('#ob-restore-primary').textContent).toBe('Finish restore');
    expect(f.q('#ob-restore-primary').disabled).toBe(true);
    f.primary();
    expect(calls(f, '/apply')).toHaveLength(0);
    expect(f.ports.showConfirmDialog).not.toHaveBeenCalled();
    expect(window.localStorage.getItem('terrarium_selective_restore_job_v2')).not.toBeNull();
  });

  it('requires a successful refresh before cancelling after a lost apply response', async () => {
    const f = fixture(url => {
      if (url.endsWith('/preview')) return response(job({ status: 'previewed', preview }));
      if (url.endsWith('/apply')) throw new Error('network');
      return response(job({ status: 'interrupted', mode: 'additive' }));
    });
    f.primary();
    await vi.waitFor(() => expect(f.q('#ob-restore-primary').textContent).toBe('Restore backup'));
    f.primary();
    await vi.waitFor(() => expect(f.q('#ob-restore-cancel').disabled).toBe(true));
    expect(calls(f, '/apply')).toHaveLength(1);
    f.q('#ob-restore-refresh').click();
    await vi.waitFor(() => expect(f.q('#ob-restore-cancel').disabled).toBe(false));
  });

  it('preserves a peer dispatch that becomes readable between setup disposal and rebind', async () => {
    const key = 'terrarium_selective_restore_job_v2';
    const pointer = { id, sha256: hash };
    const f = fixture(() => response(job({ status: 'previewed', mode: null })));
    localStorage.setItem(key, JSON.stringify(pointer));
    await controller.recover();
    localStorage.removeItem(key);
    controller.dispose();
    const dispatched = { ...pointer, mode: 'overwrite' };
    localStorage.setItem(key, JSON.stringify(dispatched));
    controller = createOnboardingRestoreController({}, f.ports);
    controller.open();
    await controller.recover();
    expect(calls(f, `/${id}`)).toHaveLength(2);
    expect(JSON.parse(localStorage.getItem(key))).toEqual(dispatched);
    expect(calls(f, '/apply')).toHaveLength(0);
    expect(f.ports.onComplete).not.toHaveBeenCalled();
  });

  it('keeps a missing saved reference for read-only checks on cold startup', async () => {
    const f = fixture(() => response({ code: 'RESTORE_JOB_NOT_FOUND' }, 404));
    const key = 'terrarium_selective_restore_job_v2';
    const raw = JSON.stringify({ id, sha256: hash });
    window.localStorage.setItem(key, raw);
    await controller.recover();
    expect(window.localStorage.getItem(key)).toBe(raw);
    expect(f.q('#ob-restore-back').disabled).toBe(true);
    expect(f.q('#ob-restore-file').disabled).toBe(true);
    expect(f.q('#ob-restore-error').textContent).toContain('outcome unknown');
    expect(calls(f, `/${id}`)).toHaveLength(1);
    expect(calls(f, '/apply')).toHaveLength(0);
  });

  it('clears an expired unshared upload and unlocks file selection', async () => {
    const f = fixture(url => {
      if (url.endsWith('/jobs')) return response(job());
      if (url.endsWith('/preview')) throw new Error('offline');
      return response({ code: 'RESTORE_JOB_NOT_FOUND' }, 404);
    });
    const denied = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full'); });
    f.primary();
    await vi.waitFor(() => expect(calls(f, '/preview')).toHaveLength(1));
    await vi.waitFor(() => expect(controller.isBusy()).toBe(false));
    expect(denied).toHaveBeenCalled();
    expect(controller.hasActiveJob()).toBe(true);
    f.q('#ob-restore-refresh').click();
    await vi.waitFor(() => expect(controller.isBusy()).toBe(false));
    expect(window.localStorage.getItem('terrarium_selective_restore_job_v2')).toBeNull();
    expect(f.q('#ob-restore-back').disabled).toBe(false);
    expect(f.q('#ob-restore-file').disabled).toBe(false);
    expect(f.q('#ob-restore-error').textContent).toContain('expired');
  });

  it.each([undefined, false])('keeps first-run Finish through a miss and a later applied status with marker %s', async flag => {
    const key = 'terrarium_selective_restore_job_v2';
    const pending = { id, sha256: hash, mode: 'overwrite', completion_pending: true };
    localStorage.setItem(key, JSON.stringify(pending));
    let found = false;
    const f = fixture(url => {
      if (url.endsWith('/apply')) return response({ success: true, job_id: id, mode: 'overwrite', files_written: [] });
      return found ? response(job({ status: 'applied', mode: 'overwrite', completion_pending: flag }))
        : response({ code: 'RESTORE_JOB_NOT_FOUND' }, 404);
    });
    await controller.recover();
    expect(f.q('#ob-restore-error').textContent).toContain('needs completion evidence');
    expect(f.q('#ob-restore-primary').disabled).toBe(true);
    expect(JSON.parse(localStorage.getItem(key))).toEqual(pending);
    found = true;
    f.q('#ob-restore-refresh').click();
    await vi.waitFor(() => expect(f.q('#ob-restore-primary').disabled).toBe(false));
    expect(f.q('#ob-restore-primary').textContent).toBe('Finish restore');
    expect(f.q('.onboarding-restore-complete').hidden).toBe(true);
    expect(calls(f, '/apply')).toHaveLength(0);
    expect(JSON.parse(localStorage.getItem(key))).toEqual(pending);
    f.primary();
    await vi.waitFor(() => expect(f.q('.onboarding-restore-complete').hidden).toBe(false));
    expect(JSON.parse(calls(f, '/apply')[0][1].body)).toEqual({ sha256: hash, mode: 'overwrite', completion_only: true });
    expect(localStorage.getItem(key)).toBeNull();
  });

  it.each([false, true])('shows one first-run missing result and only Refresh status, pending: %s', async pending => {
    const record = { id, sha256: hash, mode: 'overwrite', ...(pending ? { completion_pending: true } : {}) };
    localStorage.setItem('terrarium_selective_restore_job_v2', JSON.stringify(record));
    const next = Promise.withResolvers();
    const f = fixture(() => next.promise);
    const check = controller.recover();
    expect(f.q('.onboarding-restore-recovery-note').hidden).toBe(true);
    expect(f.q('#ob-restore-refresh').disabled).toBe(true);
    next.resolve(response({ code: 'RESTORE_JOB_NOT_FOUND' }, 404));
    await check;
    expect(f.q('.onboarding-restore-recovery-note').hidden).toBe(true);
    expect(f.q('#ob-restore-error').hidden).toBe(false);
    expect(f.q('#ob-restore-error').textContent).toBe('Restore needs attention' +
      (pending ? 'Finish restore still needs completion evidence.' : 'Restore outcome unknown.') +
      'Refresh status if the original job becomes available. Do not reapply.');
    const enabled = [...f.mount.querySelectorAll('button')].filter(b => !b.disabled && !b.closest('[hidden]'));
    expect(enabled.map(b => b.textContent)).toEqual(['Refresh status']);
    expect(JSON.parse(localStorage.getItem('terrarium_selective_restore_job_v2'))).toEqual(record);
  });

  it.each([{ success: true, files_written: [] }, { files_written: [] }, { completion_pending: true }])('rejects an unbound receipt %#', async receipt => {
    const f = fixture(url => response(url.endsWith('/preview') ? job({ status: 'previewed', preview })
      : url.endsWith('/apply') ? receipt : job()));
    f.primary();
    await vi.waitFor(() => expect(f.q('#ob-restore-primary').textContent).toBe('Restore backup'));
    f.primary();
    await vi.waitFor(() => expect(f.q('#ob-restore-error').textContent).toContain('Refresh status'));
    expect(window.localStorage.getItem('terrarium_selective_restore_job_v2')).not.toBeNull();
    expect(f.q('.onboarding-restore-complete').hidden).toBe(true);
    expect(f.q('#ob-restore-cancel').disabled).toBe(true);
  });

  it('sends completion-only on Finish and can reset a completed reference-only restore for another archive', async () => {
    let applies = 0;
    const f = fixture(url => response(url.endsWith('/preview') ? job({ status: 'previewed', preview })
      : url.endsWith('/apply') ? { success: true, job_id: id, mode: 'additive', files_written: [], ...(++applies === 1 ? { completion_pending: true } : {}) } : job()));
    f.primary();
    await vi.waitFor(() => expect(f.q('#ob-restore-primary').textContent).toBe('Restore backup'));
    f.primary();
    await vi.waitFor(() => expect(f.q('#ob-restore-primary').textContent).toBe('Finish restore'));
    f.primary();
    await vi.waitFor(() => expect(f.q('.onboarding-restore-complete').hidden).toBe(false));
    expect(JSON.parse(calls(f, '/apply')[1][1].body).completion_only).toBe(true);
    controller.resetCompleted();
    f.selectFile('#ob-restore-file', new File(['second'], 'second.zip'));
    f.primary();
    await vi.waitFor(() => expect(f.q('#ob-restore-primary').textContent).toBe('Restore backup'));
    f.primary();
    await vi.waitFor(() => expect(f.q('.onboarding-restore-complete').hidden).toBe(false));
    expect(calls(f, '/api/backup/restore/jobs')).toHaveLength(2);
  });

  it('marks completion unverified on 409 RESTORE_JOB_NOT_APPLIED and refreshes into Review to prepare resume', async () => {
    let applies = 0;
    const f = fixture(url => {
      if (url.endsWith('/preview')) return response(job({ status: 'previewed', preview }));
      if (url.endsWith('/apply')) {
        return ++applies === 1
          ? response({ success: true, job_id: id, mode: 'additive', files_written: [], completion_pending: true })
          : response({ code: 'RESTORE_JOB_NOT_APPLIED', error: 'Not applied' }, 409);
      }
      if (url.endsWith(`/${id}`)) return response(job({ status: 'interrupted', mode: 'additive' }));
      return response(job());
    });
    f.primary();
    await vi.waitFor(() => expect(f.q('#ob-restore-primary').textContent).toBe('Restore backup'));
    f.primary();
    await vi.waitFor(() => expect(f.q('#ob-restore-primary').textContent).toBe('Finish restore'));
    f.primary();
    await vi.waitFor(() => expect(f.q('#ob-restore-error').textContent).toContain('no longer awaiting completion only'));
    expect(f.q('#ob-restore-primary').disabled).toBe(true);
    expect(f.q('.onboarding-restore-recovery-note').textContent).toContain('could not be verified');
    expect(window.localStorage.getItem('terrarium_selective_restore_job_v2')).not.toBeNull();
    f.q('#ob-restore-refresh').click();
    await vi.waitFor(() => expect(f.q('#ob-restore-primary').textContent).toBe('Review to prepare resume'));
    expect(f.q('#ob-restore-primary').disabled).toBe(false);
  });

  it('refuses continuity preview and allows returning to setup', async () => {
    const f = fixture(url => response(url.endsWith('/preview')
      ? job({ status: 'previewed', preview: { archive_scope: 'keeper_continuity', event_count: 2, additions: 1, no_ops: 1, conflicting_ids: [] } }) : job()));
    f.primary();
    await vi.waitFor(() => expect(f.q('#ob-restore-error').textContent).toContain('Settings → Data & Support'));
    expect(f.q('#ob-restore-primary').hidden).toBe(true);
    expect(f.q('#ob-restore-back').disabled).toBe(false);
    f.q('#ob-restore-back').click();
    expect(f.ports.onBack).toHaveBeenCalledOnce();
    expect(calls(f, '/apply')).toHaveLength(0);
  });

  it.each([[5, '5 files'], [undefined, 'Backup restore completed.']])('reports recovered terminal count %# honestly', async (count, text) => {
    const f = fixture(() => response(job({ status: 'applied', files_written_count: count })));
    window.localStorage.setItem('terrarium_selective_restore_job_v2', JSON.stringify({ id, sha256: hash }));
    await controller.recover();
    expect(f.q('.onboarding-restore-complete').textContent).toContain(text);
    expect(f.q('.onboarding-restore-complete').textContent).not.toContain('0 files');
  });

  it.each(['pagehide', 'interrupt'])('fences a pending recovery-file read on %s', async action => {
    Object.defineProperty(window.crypto, 'subtle', { value: webcrypto.subtle, configurable: true });
    const f = fixture(() => response(job()));
    window.localStorage.setItem('terrarium_selective_restore_job_v2', JSON.stringify({ id, sha256: hash }));
    await controller.recover();
    f.ports.fetch.mockClear();
    let finish;
    f.choose('recovery-file');
    f.selectFile('#ob-restore-recovery-file', { size: 2, arrayBuffer: () => new Promise(resolve => { finish = resolve; }) });
    f.primary();
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    f.q('#onboarding-restore-passphrase').value = 'secret';
    if (action === 'pagehide') window.dispatchEvent(new Event('pagehide'));
    else controller.interrupt();
    finish(new TextEncoder().encode('{}').buffer);
    await vi.waitFor(() => expect(controller.isBusy()).toBe(false));
    expect(f.q('#ob-restore-owner-confirm').hidden).toBe(true);
    expect(f.q('#onboarding-restore-passphrase').value).toBe('');
    expect(f.ports.fetch).not.toHaveBeenCalled();
  });
});
