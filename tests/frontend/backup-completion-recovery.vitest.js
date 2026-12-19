import fs from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createStagedRestoreController } from '../../public/app/features/backup-restore/staged-restore.js';

const source = fs.readFileSync('public/html/14-tab-settings-data-protection-support-manage.html', 'utf8');
const key = 'terrarium_selective_restore_job_v2';
const hash = 'a'.repeat(64);
const preview = { archive_scope: 'selective', checksum_verified: true,
  selection: { terrariums: ['fern'], categories: ['core'] }, categories: [{ id: 'core', status: 'included' }],
  files: [{ path: 'notes/fern/config.json', action: 'write' }], terrariums: [{ id: 'fern', name: 'Fern enclosure', action: 'create' }] };
const job = (extra = {}) => ({ id: 'restore-completion', sha256: hash, status: 'previewed', ...extra });
const response = (data, ok = true) => ({ ok, json: async () => data });
const applied = (extra = {}) => ({ success: true, job_id: 'restore-completion', mode: 'overwrite', files_written: ['notes/fern/config.json'], ...extra });
const warning = applied({ persistence_warning: {
  code: 'RESTORE_APPLY_PERSIST_FAILED', message: 'ENOSPC /private/synthetic-host-path', path: '/private/synthetic-host-path' } });
const keyAccountingWarning = { code: 'BACKUP_KEY_ACCOUNTING_UNCERTAIN' };
const combinedWarning = { ...warning, completion_pending: true, key_accounting_warning: keyAccountingWarning };
const combinedStatus = { status: 'applied', mode: 'overwrite', files_written_count: 1, completion_pending: true,
  persistence_warning: warning.persistence_warning, key_accounting_warning: keyAccountingWarning };
const saved = (extra = {}) => ({ id: 'restore-completion', sha256: hash, mode: 'overwrite', completion_pending: true, ...extra });
let dispose;

function fixture() {
  document.body.innerHTML = source;
  const ctx = { state: { backupAvailabilityKnown: true, experimentalFeatures: { features: { blue_whale: true } } } };
  const ports = { document, window, fetch: vi.fn(), currentRole: vi.fn(() => 'owner'), isExperimentalEnabled: vi.fn(() => true), isRecoveryAllowed: vi.fn(() => false), showToast: vi.fn(),
    showConfirmDialog: vi.fn().mockResolvedValue(true), anySettingsFormDirty: vi.fn(() => false),
    confirmDiscardSettingsChanges: vi.fn().mockResolvedValue(true), onApplied: vi.fn().mockResolvedValue(true), adoptProtectedJob: vi.fn(),
    isProtectedActive: vi.fn(() => false), syncExport: vi.fn(), getManagedRestoreSelections: vi.fn(() => []),
    confirmRestoreMaterial: vi.fn().mockResolvedValue(null), cancelRestoreMaterial: vi.fn(), refreshKeyStatus: vi.fn() };
  const controller = createStagedRestoreController(ctx, ports);
  dispose = controller.bind();
  const ids = { file: 'restore-archive-file', mode: 'restore-mode', apply: 'btn-restore-apply', cancel: 'btn-staged-restore-cancel',
    refresh: 'btn-staged-restore-refresh', output: 'restore-preview-output', recovery: 'staged-restore-recovery',
    accountingWarning: 'restore-key-accounting-warning' };
  const elements = Object.fromEntries(Object.entries(ids).map(([name, id]) => [name, document.getElementById(id)]));
  return { ctx, ports, controller, ...elements };
}

async function stagePending(f, applyWarning = warning) {
  Object.defineProperty(f.file, 'files', { value: [new File(['synthetic zip'], 'synthetic.zip')], configurable: true });
  f.controller.sync();
  f.ports.fetch.mockResolvedValueOnce(response(job({ status: 'uploaded' }))).mockResolvedValueOnce(response(job({ preview })));
  await f.controller.preview();
  f.mode.value = 'overwrite'; f.ports.showToast.mockClear();
  f.ports.fetch.mockResolvedValueOnce(response(applyWarning)); await f.controller.apply();
}

function statusOnly(f, status = {}) {
  f.ports.fetch.mockResolvedValueOnce(response(job({ status: 'applied', completion_pending: true, mode: 'overwrite', ...status })));
}
function previewResponse(f, extra = {}) {
  f.ports.fetch.mockResolvedValueOnce(response(job({ preview, ...extra })));
}

afterEach(() => { dispose?.(); dispose = null; window.localStorage.clear(); vi.restoreAllMocks(); document.body.innerHTML = ''; });

describe('staged restore terminal-record recovery', () => {
  it.each(['cancel', 'already aborted'])('releases only its own editor holds after pending completion restarts interrupted: %s', async action => {
    const f = fixture();
    document.body.insertAdjacentHTML('beforeend', '<form id="baseline-form"></form><form id="config-form" inert></form>');
    const editor = document.getElementById('baseline-form');
    await stagePending(f);
    expect(editor.hasAttribute('inert')).toBe(true);
    statusOnly(f, { status: 'interrupted', completion_pending: undefined });
    await f.controller.refresh();
    expect(f.cancel.disabled).toBe(false);
    f.ports.fetch.mockResolvedValueOnce(response(job({ status: 'aborted', mode: 'overwrite' })));
    if (action === 'cancel') await f.controller.cancel();
    else await f.controller.refresh();
    expect(f.controller.active()).toBe(false);
    expect(editor.hasAttribute('inert')).toBe(false);
    expect(document.getElementById('config-form').hasAttribute('inert')).toBe(true);
    expect(f.ports.fetch.mock.calls.filter(([url]) => url.endsWith('/apply'))).toHaveLength(1);
  });

  it('keeps the exact job, hash, original mode and source preview after a 200 persistence warning', async () => {
    const f = fixture(); await stagePending(f);
    expect(JSON.parse(window.localStorage.getItem(key))).toEqual(saved());
    expect(f.controller.model.preview).toEqual(preview); expect(f.controller.active()).toBe(true);
    expect(f.apply.textContent).toBe('Finish restore'); expect(f.apply.disabled).toBe(false);
    expect(f.mode.disabled).toBe(true); expect(f.file.disabled).toBe(true); expect(f.cancel.hidden).toBe(true);
    expect(f.refresh.hidden).toBe(false); expect(f.recovery.hidden).toBe(false);
    expect(f.output.textContent).toContain('Restore files are applied, but completion is not recorded. Care entries remain paused.');
    expect(f.output.textContent).toContain('Selective backup · format 2');
    expect(document.body.textContent).not.toContain('/private/');
    expect(f.ports.showToast).not.toHaveBeenCalled(); expect(f.ports.onApplied).not.toHaveBeenCalled();
    expect(f.ctx.state.dataProtectionBusy).toBe(false);
  });

  it('retries only the same apply with the immutable hash/mode, retaining repeated warnings until clean completion', async () => {
    const f = fixture(); await stagePending(f);
    f.ports.fetch.mockResolvedValueOnce(response(warning)); f.apply.click();
    await vi.waitFor(() => { expect(f.ports.fetch).toHaveBeenCalledTimes(4); expect(f.controller.model.busy).toBe(false); });
    expect(JSON.parse(window.localStorage.getItem(key))).toEqual(saved()); expect(f.apply.disabled).toBe(false);
    expect(f.ports.onApplied).not.toHaveBeenCalled(); expect(f.ports.showToast).not.toHaveBeenCalled();
    expect(f.ports.showConfirmDialog).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'Finish this restore?', confirmLabel: 'Finish restore',
      message: expect.stringContaining(`original overwrite mode`), variant: 'danger' }));
    expect(f.ports.showConfirmDialog.mock.lastCall[0].message).toContain(hash);
    f.ports.fetch.mockResolvedValueOnce(response(applied({ preview }))); await f.controller.apply();
    const applyCalls = f.ports.fetch.mock.calls.filter(([url]) => url.endsWith('/apply'));
    expect(applyCalls).toHaveLength(3);
    for (const [index, [url, options]] of applyCalls.entries()) {
      expect(url).toBe('/api/backup/restore/jobs/restore-completion/apply');
      expect(JSON.parse(options.body)).toEqual(index === 0 ? { sha256: hash, mode: 'overwrite' } : { sha256: hash, mode: 'overwrite', completion_only: true });
    }
    expect(f.ports.fetch.mock.calls.filter(([, options]) => options?.body instanceof FormData)).toHaveLength(1);
    expect(window.localStorage.getItem(key)).toBeNull(); expect(f.controller.model.preview).toBeNull();
    expect(f.controller.active()).toBe(false); expect(f.ports.onApplied).toHaveBeenCalledOnce();
    expect(f.ports.showToast).toHaveBeenCalledOnce(); await f.controller.apply(); expect(f.ports.onApplied).toHaveBeenCalledOnce();
  });

  it('keeps key-accounting and completion warnings independent when apply reports both', async () => {
    const f = fixture(); await stagePending(f, combinedWarning);
    expect(f.controller.model.job).toMatchObject({ id: 'restore-completion', sha256: hash, mode: 'overwrite', status: 'applied',
      files_written: warning.files_written, completion_pending: true, key_accounting_warning: keyAccountingWarning,
      persistence_warning: warning.persistence_warning });
    expect(f.controller.model.preview).toEqual(preview); expect(f.controller.active()).toBe(true);
    expect(f.apply.textContent).toBe('Finish restore'); expect(f.apply.disabled).toBe(false);
    expect(f.mode.disabled).toBe(true); expect(f.file.disabled).toBe(true); expect(f.cancel.hidden).toBe(true);
    expect(f.accountingWarning.hidden).toBe(false);
    expect(f.accountingWarning.textContent).toContain('The restored files remain applied');
    expect(f.output.textContent).toContain('Care entries remain paused');
    expect(f.output.textContent).toContain('does not upload, decrypt, or reapply');
    expect(f.output.textContent).not.toContain('/private/');
    expect(JSON.parse(window.localStorage.getItem(key))).toEqual(saved());
    expect(f.ports.onApplied).not.toHaveBeenCalled(); expect(f.ports.refreshKeyStatus).toHaveBeenCalledOnce();
    expect(f.ports.confirmRestoreMaterial).not.toHaveBeenCalled();
    const applyCalls = f.ports.fetch.mock.calls.filter(([url]) => url.endsWith('/apply'));
    expect(applyCalls).toHaveLength(1);
    expect(JSON.parse(applyCalls[0][1].body)).toEqual({ sha256: hash, mode: 'overwrite' });
  });

  it('retains both warnings and the original completion pointer after a combined-warning GET refresh', async () => {
    const f = fixture(); await stagePending(f, combinedWarning);
    statusOnly(f, combinedStatus); f.refresh.click();
    await vi.waitFor(() => { expect(f.ports.fetch).toHaveBeenCalledTimes(4); expect(f.controller.model.busy).toBe(false); });
    expect(f.controller.model.job).toMatchObject({ id: 'restore-completion', sha256: hash, mode: 'overwrite', status: 'applied',
      files_written_count: 1, completion_pending: true, key_accounting_warning: keyAccountingWarning,
      persistence_warning: warning.persistence_warning });
    expect(f.controller.model.preview).toBeNull(); expect(f.controller.active()).toBe(true);
    expect(f.apply.textContent).toBe('Finish restore'); expect(f.apply.disabled).toBe(false);
    expect(f.accountingWarning.hidden).toBe(false); expect(f.accountingWarning.textContent).toContain('key accounting is uncertain');
    expect(f.output.textContent).toContain('Care entries remain paused');
    expect(JSON.parse(window.localStorage.getItem(key))).toEqual(saved());
    expect(f.ports.onApplied).not.toHaveBeenCalled(); expect(f.ports.refreshKeyStatus).toHaveBeenCalledTimes(2);
    expect(f.ports.fetch.mock.calls.filter(([url]) => url.endsWith('/preview'))).toHaveLength(1);
    expect(f.ports.fetch.mock.calls.filter(([url]) => url.endsWith('/apply'))).toHaveLength(1);
    expect(f.ports.fetch.mock.calls.filter(([, options]) => options?.body instanceof FormData)).toHaveLength(1);
  });

  it('reloads a combined-warning applied job as Finish-only without re-upload, preview, or key confirmation', async () => {
    window.localStorage.setItem(key, JSON.stringify(saved()));
    const f = fixture(); statusOnly(f, combinedStatus); await f.controller.recover();
    expect(f.controller.model.job).toMatchObject({ id: 'restore-completion', sha256: hash, mode: 'overwrite', status: 'applied',
      files_written_count: 1, completion_pending: true, key_accounting_warning: keyAccountingWarning,
      persistence_warning: warning.persistence_warning });
    expect(f.controller.model.preview).toBeNull(); expect(f.controller.active()).toBe(true);
    expect(f.apply.textContent).toBe('Finish restore'); expect(f.apply.disabled).toBe(false);
    expect(f.accountingWarning.hidden).toBe(false); expect(f.output.textContent).toContain('Care entries remain paused');
    expect(JSON.parse(window.localStorage.getItem(key))).toEqual(saved());
    expect(f.ports.fetch).toHaveBeenCalledOnce(); expect(f.ports.fetch.mock.calls[0][0]).toBe('/api/backup/restore/jobs/restore-completion');
    expect(f.ports.fetch.mock.calls.some(([, options]) => options?.body instanceof FormData)).toBe(false);
    expect(f.ports.onApplied).not.toHaveBeenCalled(); expect(f.ports.confirmRestoreMaterial).not.toHaveBeenCalled();
    expect(f.ports.refreshKeyStatus).toHaveBeenCalledOnce();
  });

  it('keeps malformed combined completion status fenced and displays the independent key warning', async () => {
    window.localStorage.setItem(key, JSON.stringify(saved()));
    const f = fixture(); statusOnly(f, { ...combinedStatus, completion_pending: 'true' }); await f.controller.recover();
    expect(f.controller.model.job).toMatchObject({ id: 'restore-completion', sha256: hash, mode: 'overwrite', status: 'applied',
      completion_pending: true, key_accounting_warning: keyAccountingWarning });
    expect(f.controller.active()).toBe(true); expect(f.apply.textContent).toBe('Finish restore'); expect(f.apply.disabled).toBe(true);
    expect(f.cancel.hidden).toBe(true); expect(f.file.disabled).toBe(true);
    expect(f.accountingWarning.hidden).toBe(false); expect(f.accountingWarning.textContent).toContain('The restored files remain applied');
    expect(f.output.textContent).toContain('completion could not be verified');
    expect(f.output.textContent).toContain('Care entries may remain paused');
    expect(JSON.parse(window.localStorage.getItem(key))).toEqual(saved());
    await f.controller.apply();
    expect(f.ports.fetch).toHaveBeenCalledOnce(); expect(f.ports.onApplied).not.toHaveBeenCalled();
    expect(f.ports.confirmRestoreMaterial).not.toHaveBeenCalled();
  });

  it('replays completion only, keeps the key warning, and resumes care only after a clean Finish response', async () => {
    const f = fixture(); await stagePending(f, combinedWarning);
    const managedSelection = { mode: 'managed-key', modelId: 'synthetic-model', keyId: 'synthetic-key',
      fingerprint: 'b'.repeat(64), expectedRevision: 7 };
    f.ports.getManagedRestoreSelections.mockReturnValue([{ selection: managedSelection, generation: 1,
      role: 'decrypt-only', fingerprint: managedSelection.fingerprint }]);
    const managedSource = document.querySelector('[name="restore-material-source"][value="managed-key"]');
    managedSource.checked = true; managedSource.dispatchEvent(new Event('change', { bubbles: true }));
    document.getElementById('restore-managed-key').value = managedSelection.keyId;
    let complete;
    f.ports.fetch.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const finish = f.controller.apply();
    await vi.waitFor(() => expect(complete).toBeTypeOf('function'));
    expect(f.ports.onApplied).not.toHaveBeenCalled();
    expect(f.ports.confirmRestoreMaterial).not.toHaveBeenCalled();
    const finishCall = f.ports.fetch.mock.lastCall;
    expect(finishCall[0]).toBe('/api/backup/restore/jobs/restore-completion/apply');
    expect(JSON.parse(finishCall[1].body)).toEqual({ sha256: hash, mode: 'overwrite', completion_only: true });
    expect(JSON.parse(finishCall[1].body)).not.toHaveProperty('keyConfirmation');
    expect(f.ports.fetch.mock.calls.filter(([url]) => url.endsWith('/preview'))).toHaveLength(1);
    expect(f.ports.fetch.mock.calls.filter(([, options]) => options?.body instanceof FormData)).toHaveLength(1);
    complete(response(applied({ completion_pending: false })));
    await finish;
    expect(f.controller.model.job).toMatchObject({ id: 'restore-completion', sha256: hash, mode: 'overwrite', status: 'applied',
      completion_pending: false, key_accounting_warning: keyAccountingWarning });
    expect(f.controller.active()).toBe(false); expect(window.localStorage.getItem(key)).toBeNull();
    expect(f.output.textContent).toContain('Restore completion recorded');
    expect(f.accountingWarning.hidden).toBe(false); expect(f.accountingWarning.textContent).toContain('The restored files remain applied');
    expect(f.ports.onApplied).toHaveBeenCalledOnce(); expect(f.ports.refreshKeyStatus).toHaveBeenCalledTimes(2);
    expect(f.ports.fetch.mock.calls.filter(([url]) => url.endsWith('/apply'))).toHaveLength(2);
  });

  it('refreshes applied completion status without resending restore material or re-previewing the terminal job', async () => {
    const f = fixture(); await stagePending(f); statusOnly(f); f.refresh.click();
    await vi.waitFor(() => { expect(f.ports.fetch).toHaveBeenCalledTimes(4); expect(f.controller.model.busy).toBe(false); });
    expect(f.apply.textContent).toBe('Finish restore'); expect(f.apply.disabled).toBe(false);
    expect(f.controller.model.job.status).toBe('applied'); expect(f.controller.model.preview).toBeNull();
    expect(f.mode.value).toBe('overwrite'); expect(JSON.parse(window.localStorage.getItem(key))).toEqual(saved());
    expect(f.ports.onApplied).not.toHaveBeenCalled();
    expect(f.ports.fetch.mock.calls.some(([url]) => url.endsWith('/preview') && url !== '/api/backup/restore/jobs')).toBe(true);
    expect(f.ports.fetch.mock.calls.filter(([url]) => url.endsWith('/preview'))).toHaveLength(1);
  });

  it('recovers a page reload with no file and persists no care content, filenames or paths', async () => {
    window.localStorage.setItem(key, JSON.stringify(saved({ private_preview: preview, host_path: '/private/synthetic' })));
    const f = fixture(); Object.defineProperty(f.file, 'files', { value: [], configurable: true }); statusOnly(f); await f.controller.recover();
    expect(f.file.files).toHaveLength(0); expect(f.apply.textContent).toBe('Finish restore'); expect(f.apply.disabled).toBe(false);
    expect(f.ports.fetch).toHaveBeenCalledTimes(1); expect(f.ports.fetch.mock.calls[0][0]).toBe('/api/backup/restore/jobs/restore-completion');
    expect(f.ports.fetch.mock.calls.some(([, options]) => options?.body instanceof FormData)).toBe(false);
    expect(f.ports.fetch.mock.calls.some(([url]) => url.endsWith('/preview'))).toBe(false);
    expect(JSON.parse(window.localStorage.getItem(key))).toEqual(saved()); expect(f.ports.onApplied).not.toHaveBeenCalled();
  });

  it('retries an initial recovery read once after startup registry loading changes the evidence epoch', async () => {
    window.localStorage.setItem(key, JSON.stringify(saved())); const f = fixture(); let complete;
    f.ports.fetch.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const recovery = f.controller.recover(); f.ctx.state.evidenceEpoch = 1;
    statusOnly(f); complete(response(job({ status: 'applied', completion_pending: true, mode: 'overwrite' }))); await recovery;
    expect(f.ports.fetch).toHaveBeenCalledTimes(2); expect(f.apply.disabled).toBe(false);
    expect(f.controller.model.epoch).toBe(1); expect(f.controller.model.preview).toBeNull();
    expect(f.ports.fetch.mock.calls.filter(([url]) => url.endsWith('/apply'))).toHaveLength(0);
    expect(JSON.parse(window.localStorage.getItem(key))).toEqual(saved());
  });

  it('does not retry a stale recovery read after a demo/reset boundary', async () => {
    window.localStorage.setItem(key, JSON.stringify(saved())); const f = fixture(); let complete;
    f.ports.fetch.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const recovery = f.controller.recover(); f.ctx.state.demoModeActive = true; f.controller.reset();
    complete(response(job({ status: 'applied', completion_pending: true, mode: 'overwrite' }))); await recovery;
    expect(f.ports.fetch).toHaveBeenCalledOnce(); expect(f.controller.model.job).toBeNull(); expect(f.controller.model.preview).toBeNull();
    expect(f.apply.disabled).toBe(true); expect(JSON.parse(window.localStorage.getItem(key))).toEqual(saved());
  });

  it('uses the restarted server interrupted state and original mode for the existing Resume flow', async () => {
    window.localStorage.setItem(key, JSON.stringify(saved())); const f = fixture();
    statusOnly(f, { status: 'interrupted', completion_pending: undefined }); await f.controller.recover();
    expect(f.apply.textContent).toBe('Resume restore'); expect(f.mode.value).toBe('overwrite'); expect(f.mode.disabled).toBe(true);
    expect(f.output.textContent).toContain('does not roll them back'); expect(f.cancel.hidden).toBe(false); expect(f.apply.disabled).toBe(true);
    previewResponse(f, { status: 'interrupted' }); await f.controller.preview(); expect(f.apply.disabled).toBe(false);
    expect(JSON.parse(window.localStorage.getItem(key))).toEqual({ id: 'restore-completion', sha256: hash, mode: 'overwrite' });
    f.ports.fetch.mockResolvedValueOnce(response(applied({ files_written: [] }))); await f.controller.apply();
    expect(JSON.parse(f.ports.fetch.mock.lastCall[1].body)).toEqual({ sha256: hash, mode: 'overwrite' });
    expect(f.ports.onApplied).toHaveBeenCalledOnce(); expect(window.localStorage.getItem(key)).toBeNull();
  });

  it.each([undefined, false])('does not auto-complete a known pending restore when refreshed status has completion_pending=%s', async flag => {
    window.localStorage.setItem(key, JSON.stringify(saved())); const f = fixture();
    statusOnly(f, { completion_pending: flag }); await f.controller.recover();
    expect(f.apply.textContent).toBe('Finish restore'); expect(f.apply.disabled).toBe(false);
    expect(JSON.parse(window.localStorage.getItem(key))).toEqual(saved()); expect(f.ports.onApplied).not.toHaveBeenCalled();
    expect(f.ports.fetch.mock.calls.some(([url]) => url.endsWith('/apply'))).toBe(false);
    expect(f.ports.fetch.mock.calls.some(([url]) => url.endsWith('/preview'))).toBe(false);
  });

  it.each([null, '', 'true', 1, {}, []])('fails closed for a malformed completion_pending status marker %j', async flag => {
    const f = fixture(); window.localStorage.setItem(key, JSON.stringify({ id: 'restore-completion', sha256: hash }));
    f.ports.fetch.mockResolvedValueOnce(response(job({ status: 'applied', mode: 'overwrite', completion_pending: flag })));
    await f.controller.recover();
    expect(f.controller.active()).toBe(true); expect(f.apply.disabled).toBe(true); expect(f.cancel.hidden).toBe(true);
    expect(f.file.disabled).toBe(true); expect(f.output.textContent).toContain('Care entries may remain paused');
    expect(JSON.parse(window.localStorage.getItem(key))).toEqual(saved()); expect(f.ports.fetch).toHaveBeenCalledOnce();
  });

  it('requires a verified original mode before a recovered Finish is enabled', async () => {
    const f = fixture(); window.localStorage.setItem(key, JSON.stringify({ id: 'restore-completion', sha256: hash }));
    f.ports.fetch.mockResolvedValueOnce(response(job({ status: 'applied', completion_pending: true, mode: 'invalid' })));
    await f.controller.recover(); expect(f.apply.disabled).toBe(true); expect(f.controller.active()).toBe(true);
    expect(f.ports.fetch).toHaveBeenCalledOnce(); statusOnly(f, { mode: 'overwrite', completion_pending: true }); await f.controller.refresh();
    expect(f.apply.disabled).toBe(false); expect(f.mode.value).toBe('overwrite');
  });

  it('retains safe recovery when completion status is unavailable or unexpectedly missing', async () => {
    const f = fixture(); await stagePending(f);
    for (const data of [{ error: 'ENOSPC /private/synthetic-host-path' }, { code: 'RESTORE_JOB_NOT_FOUND', error: '/private/synthetic-host-path' }]) {
      f.ports.fetch.mockResolvedValueOnce(response(data, false)); await f.controller.refresh();
      expect(f.controller.active()).toBe(true); expect(f.apply.disabled).toBe(true); expect(f.cancel.hidden).toBe(true);
      expect(f.output.textContent).not.toContain('/private/'); expect(window.localStorage.getItem(key)).not.toBeNull();
    }
    statusOnly(f); await f.controller.refresh(); expect(f.apply.disabled).toBe(false);
  });

  it('fences Finish after a transport error until status refresh without exposing host-error content', async () => {
    const f = fixture(); await stagePending(f); f.ports.fetch.mockRejectedValueOnce(new Error('ENOSPC /private/synthetic-host-path'));
    await f.controller.apply(); expect(f.apply.disabled).toBe(true); expect(f.controller.model.preview).toBeNull();
    expect(f.output.textContent).not.toContain('/private/'); expect(JSON.parse(window.localStorage.getItem(key))).toEqual(saved());
    expect(f.ports.onApplied).not.toHaveBeenCalled();
    statusOnly(f); await f.controller.refresh(); expect(f.apply.disabled).toBe(false);
    f.ports.fetch.mockResolvedValueOnce(response(applied({ files_written: [] })));
    await f.controller.apply(); expect(f.ports.onApplied).toHaveBeenCalledOnce();
  });

  it.each([
    applied({ persistence_warning: { code: 'UNKNOWN', message: '/private/synthetic' } }),
    applied({ completion_pending: null }),
    applied({ completion_pending: 'true' })
  ])('never treats an unverified 200 completion response %j as clean success', async data => {
    const f = fixture(); await stagePending(f); f.ports.fetch.mockResolvedValueOnce(response(data)); await f.controller.apply();
    expect(f.controller.active()).toBe(true); expect(f.apply.textContent).toBe('Finish restore');
    expect(f.apply.disabled).toBe(Object.prototype.hasOwnProperty.call(data, 'completion_pending'));
    expect(f.output.textContent).toContain('completion could not be verified'); expect(f.output.textContent).not.toContain('/private/');
    expect(f.ports.onApplied).not.toHaveBeenCalled(); expect(window.localStorage.getItem(key)).not.toBeNull();
  });

  it('cannot abandon completion by changing mode, choosing another file, or invoking Cancel directly', async () => {
    const f = fixture(); await stagePending(f); f.mode.value = 'additive'; f.mode.dispatchEvent(new Event('change'));
    expect(f.mode.value).toBe('overwrite');
    Object.defineProperty(f.file, 'files', { value: [new File(['another'], 'another.zip')], configurable: true });
    f.file.dispatchEvent(new Event('change')); expect(f.ports.showToast).toHaveBeenCalledWith(expect.stringContaining('Care entries remain paused'), 'error');
    expect(f.controller.model.preview).toEqual(preview); const calls = f.ports.fetch.mock.calls.length;
    f.cancel.dispatchEvent(new Event('click')); await f.controller.preview(); expect(f.ports.fetch).toHaveBeenCalledTimes(calls);
    expect(JSON.parse(window.localStorage.getItem(key))).toEqual(saved());
    f.ports.fetch.mockResolvedValueOnce(response(applied({ files_written: [] }))); await f.controller.apply();
    expect(JSON.parse(f.ports.fetch.mock.lastCall[1].body)).toEqual({ sha256: hash, mode: 'overwrite', completion_only: true });
  });

  it('keeps confirmation and the existing unsaved-Settings prompt ahead of a Finish retry', async () => {
    const f = fixture(); await stagePending(f); const calls = f.ports.fetch.mock.calls.length;
    f.ports.showConfirmDialog.mockResolvedValueOnce(false); await f.controller.apply(); expect(f.ports.fetch).toHaveBeenCalledTimes(calls);
    f.ports.anySettingsFormDirty.mockReturnValue(true); f.ports.confirmDiscardSettingsChanges.mockResolvedValueOnce(false);
    await f.controller.apply(); expect(f.ports.fetch).toHaveBeenCalledTimes(calls); expect(f.ports.onApplied).not.toHaveBeenCalled();
    expect(f.ports.confirmDiscardSettingsChanges).toHaveBeenCalledWith({ reason: 'apply this staged restore', resetOnConfirm: false });
    f.ports.fetch.mockResolvedValueOnce(response(applied({ files_written: [] }))); await f.controller.apply(); expect(f.ports.onApplied).toHaveBeenCalledOnce();
    expect(f.ports.confirmDiscardSettingsChanges).toHaveBeenCalledTimes(2);
    expect(f.ports.confirmDiscardSettingsChanges).toHaveBeenLastCalledWith({ reason: 'apply this staged restore', resetOnConfirm: false });
    expect(JSON.parse(f.ports.fetch.mock.lastCall[1].body)).toEqual({ sha256: hash, mode: 'overwrite', completion_only: true });
  });

  it('fences Finish at evidence-epoch changes until a fresh status and preview review', async () => {
    const f = fixture(); await stagePending(f); f.ctx.state.evidenceEpoch = 1; f.controller.sync();
    expect(f.apply.disabled).toBe(true); expect(f.recovery.textContent).toContain('context changed');
    await f.controller.apply(); expect(f.ports.fetch).toHaveBeenCalledTimes(3);
    statusOnly(f); await f.controller.refresh(); expect(f.apply.disabled).toBe(false); expect(f.ports.onApplied).not.toHaveBeenCalled();
  });

  it.each(['keeper', 'demo', 'unknown-availability', 'active-demo', 'protected-job'])('makes no pending recovery requests for %s', async unavailable => {
    window.localStorage.setItem(key, JSON.stringify(saved())); const f = fixture();
    if (['keeper', 'demo'].includes(unavailable)) f.ports.currentRole.mockReturnValue(unavailable);
    if (unavailable === 'unknown-availability') f.ctx.state.backupAvailabilityKnown = false;
    if (unavailable === 'active-demo') f.ctx.state.demoModeActive = true;
    if (unavailable === 'protected-job') f.ports.isProtectedActive.mockReturnValue(true);
    await f.controller.recover(); await f.controller.apply(); expect(f.ports.fetch).not.toHaveBeenCalled();
    expect(f.apply.disabled).toBe(true); expect(window.localStorage.getItem(key)).not.toBeNull();
  });

  it('fences a stale Finish response at a demo/reset boundary without deleting the recovery pointer', async () => {
    const f = fixture(); await stagePending(f); let complete;
    f.ports.fetch.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const pending = f.controller.apply(); await vi.waitFor(() => expect(complete).toBeTypeOf('function'));
    f.ctx.state.demoModeActive = true; f.controller.reset(); complete(response(applied({ files_written: [] }))); await pending;
    expect(f.controller.model.job).toBeNull(); expect(f.controller.model.preview).toBeNull(); expect(f.ctx.state.dataProtectionBusy).toBe(false);
    expect(f.ports.onApplied).not.toHaveBeenCalled(); expect(f.output.textContent).toBe('No restore preview run yet.');
    expect(JSON.parse(window.localStorage.getItem(key))).toEqual(saved());
  });

  it('keeps server recovery authoritative when optional browser storage cannot be written', async () => {
    const f = fixture(); vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Storage unavailable'); });
    await stagePending(f); expect(f.controller.active()).toBe(true); expect(f.apply.disabled).toBe(false);
    expect(f.ports.onApplied).not.toHaveBeenCalled(); f.ports.fetch.mockResolvedValueOnce(response(applied({ files_written: [], completion_pending: false })));
    await f.controller.apply(); expect(f.ports.onApplied).toHaveBeenCalledOnce();
  });
});
