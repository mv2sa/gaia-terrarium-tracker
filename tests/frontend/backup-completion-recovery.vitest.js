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
const warning = { files_written: ['notes/fern/config.json'], persistence_warning: {
  code: 'RESTORE_APPLY_PERSIST_FAILED', message: 'ENOSPC /private/synthetic-host-path', path: '/private/synthetic-host-path' } };
const saved = (extra = {}) => ({ id: 'restore-completion', sha256: hash, mode: 'overwrite', completion_pending: true, ...extra });
let dispose;

function fixture() {
  document.body.innerHTML = source;
  const ctx = { state: { backupAvailabilityKnown: true } };
  const ports = { document, window, fetch: vi.fn(), currentRole: vi.fn(() => 'owner'), showToast: vi.fn(),
    showConfirmDialog: vi.fn().mockResolvedValue(true), anySettingsFormDirty: vi.fn(() => false),
    confirmDiscardSettingsChanges: vi.fn().mockResolvedValue(true), onApplied: vi.fn(), adoptProtectedJob: vi.fn(),
    isProtectedActive: vi.fn(() => false), syncExport: vi.fn() };
  const controller = createStagedRestoreController(ctx, ports);
  dispose = controller.bind();
  const ids = { file: 'restore-archive-file', mode: 'restore-mode', apply: 'btn-restore-apply', cancel: 'btn-staged-restore-cancel',
    refresh: 'btn-staged-restore-refresh', output: 'restore-preview-output', recovery: 'staged-restore-recovery' };
  const elements = Object.fromEntries(Object.entries(ids).map(([name, id]) => [name, document.getElementById(id)]));
  return { ctx, ports, controller, ...elements };
}

async function stagePending(f) {
  Object.defineProperty(f.file, 'files', { value: [new File(['synthetic zip'], 'synthetic.zip')], configurable: true });
  f.controller.sync();
  f.ports.fetch.mockResolvedValueOnce(response(job({ status: 'uploaded' }))).mockResolvedValueOnce(response(job({ preview })));
  await f.controller.preview();
  f.mode.value = 'overwrite'; f.ports.showToast.mockClear();
  f.ports.fetch.mockResolvedValueOnce(response(warning)); await f.controller.apply();
}

function statusAndPreview(f, status = {}) {
  f.ports.fetch.mockResolvedValueOnce(response(job({ status: 'applied', completion_pending: true, mode: 'overwrite', ...status })))
    .mockResolvedValueOnce(response(job({ preview })));
}

afterEach(() => { dispose?.(); dispose = null; window.localStorage.clear(); vi.restoreAllMocks(); document.body.innerHTML = ''; });

describe('staged restore terminal-record recovery', () => {
  it('keeps the exact job, hash, original mode and source preview after a 200 persistence warning', async () => {
    const f = fixture(); await stagePending(f);
    expect(JSON.parse(window.localStorage.getItem(key))).toEqual(saved());
    expect(f.controller.model.preview).toEqual(preview); expect(f.controller.active()).toBe(true);
    expect(f.apply.textContent).toBe('Finish restore'); expect(f.apply.disabled).toBe(false);
    expect(f.mode.disabled).toBe(true); expect(f.file.disabled).toBe(true); expect(f.cancel.hidden).toBe(true);
    expect(f.refresh.hidden).toBe(false); expect(f.recovery.hidden).toBe(false);
    expect(f.output.textContent).toContain('Files were restored, but completion could not be recorded. Care entries remain paused. Free space, then finish this restore.');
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
    f.ports.fetch.mockResolvedValueOnce(response({ files_written: ['notes/fern/config.json'], preview })); await f.controller.apply();
    const applyCalls = f.ports.fetch.mock.calls.filter(([url]) => url.endsWith('/apply'));
    expect(applyCalls).toHaveLength(3);
    for (const [url, options] of applyCalls) {
      expect(url).toBe('/api/backup/restore/jobs/restore-completion/apply');
      expect(JSON.parse(options.body)).toEqual({ sha256: hash, mode: 'overwrite' });
    }
    expect(f.ports.fetch.mock.calls.filter(([, options]) => options?.body instanceof FormData)).toHaveLength(1);
    expect(window.localStorage.getItem(key)).toBeNull(); expect(f.controller.model.preview).toBeNull();
    expect(f.controller.active()).toBe(false); expect(f.ports.onApplied).toHaveBeenCalledOnce();
    expect(f.ports.showToast).toHaveBeenCalledOnce(); await f.controller.apply(); expect(f.ports.onApplied).toHaveBeenCalledOnce();
  });

  it('refreshes an applied pending job through its cached preview without clearing recovery or refreshing care', async () => {
    const f = fixture(); await stagePending(f); statusAndPreview(f); f.refresh.click();
    await vi.waitFor(() => { expect(f.ports.fetch).toHaveBeenCalledTimes(5); expect(f.controller.model.busy).toBe(false); });
    expect(f.apply.textContent).toBe('Finish restore'); expect(f.apply.disabled).toBe(false);
    expect(f.controller.model.job.status).toBe('applied'); expect(f.controller.model.preview).toEqual(preview);
    expect(f.mode.value).toBe('overwrite'); expect(JSON.parse(window.localStorage.getItem(key))).toEqual(saved());
    expect(f.ports.onApplied).not.toHaveBeenCalled(); expect(f.ports.fetch).toHaveBeenLastCalledWith('/api/backup/restore/jobs/restore-completion/preview', { method: 'POST' });
  });

  it('recovers a page reload with no file and persists no care content, filenames or paths', async () => {
    window.localStorage.setItem(key, JSON.stringify(saved({ private_preview: preview, host_path: '/private/synthetic' })));
    const f = fixture(); statusAndPreview(f); await f.controller.recover();
    expect(f.file.files).toHaveLength(0); expect(f.apply.textContent).toBe('Finish restore'); expect(f.apply.disabled).toBe(false);
    expect(f.ports.fetch).toHaveBeenCalledTimes(2); expect(f.ports.fetch.mock.calls[0][0]).toBe('/api/backup/restore/jobs/restore-completion');
    expect(f.ports.fetch.mock.calls.some(([, options]) => options?.body instanceof FormData)).toBe(false);
    expect(JSON.parse(window.localStorage.getItem(key))).toEqual(saved()); expect(f.ports.onApplied).not.toHaveBeenCalled();
  });

  it('retries an initial recovery read once after startup registry loading changes the evidence epoch', async () => {
    window.localStorage.setItem(key, JSON.stringify(saved())); const f = fixture(); let complete;
    f.ports.fetch.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const recovery = f.controller.recover(); f.ctx.state.evidenceEpoch = 1;
    statusAndPreview(f); complete(response(job({ status: 'applied', completion_pending: true, mode: 'overwrite' }))); await recovery;
    expect(f.ports.fetch).toHaveBeenCalledTimes(3); expect(f.apply.disabled).toBe(false);
    expect(f.controller.model.epoch).toBe(1); expect(f.controller.model.preview).toEqual(preview);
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
    statusAndPreview(f, { status: 'interrupted', completion_pending: undefined }); await f.controller.recover();
    expect(f.apply.textContent).toBe('Resume restore'); expect(f.mode.value).toBe('overwrite'); expect(f.mode.disabled).toBe(true);
    expect(f.output.textContent).toContain('without rolling back'); expect(f.cancel.hidden).toBe(false);
    expect(JSON.parse(window.localStorage.getItem(key))).toEqual({ id: 'restore-completion', sha256: hash, mode: 'overwrite' });
    f.ports.fetch.mockResolvedValueOnce(response({ files_written: [] })); await f.controller.apply();
    expect(JSON.parse(f.ports.fetch.mock.lastCall[1].body)).toEqual({ sha256: hash, mode: 'overwrite' });
    expect(f.ports.onApplied).toHaveBeenCalledOnce(); expect(window.localStorage.getItem(key)).toBeNull();
  });

  it.each([undefined, false])('does not auto-complete a known pending restore when refreshed status has completion_pending=%s', async flag => {
    window.localStorage.setItem(key, JSON.stringify(saved())); const f = fixture();
    statusAndPreview(f, { completion_pending: flag }); await f.controller.recover();
    expect(f.apply.textContent).toBe('Finish restore'); expect(f.apply.disabled).toBe(false);
    expect(JSON.parse(window.localStorage.getItem(key))).toEqual(saved()); expect(f.ports.onApplied).not.toHaveBeenCalled();
    expect(f.ports.fetch.mock.calls.some(([url]) => url.endsWith('/apply'))).toBe(false);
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
    expect(f.ports.fetch).toHaveBeenCalledOnce(); statusAndPreview(f); await f.controller.refresh();
    expect(f.apply.disabled).toBe(false); expect(f.mode.value).toBe('overwrite');
  });

  it('retains safe recovery when completion status is unavailable or unexpectedly missing', async () => {
    const f = fixture(); await stagePending(f);
    for (const data of [{ error: 'ENOSPC /private/synthetic-host-path' }, { code: 'RESTORE_JOB_NOT_FOUND', error: '/private/synthetic-host-path' }]) {
      f.ports.fetch.mockResolvedValueOnce(response(data, false)); await f.controller.refresh();
      expect(f.controller.active()).toBe(true); expect(f.apply.disabled).toBe(true); expect(f.cancel.hidden).toBe(true);
      expect(f.output.textContent).not.toContain('/private/'); expect(window.localStorage.getItem(key)).not.toBeNull();
    }
    statusAndPreview(f); await f.controller.refresh(); expect(f.apply.disabled).toBe(false);
  });

  it('keeps Finish retryable after a transport error without exposing host-error content', async () => {
    const f = fixture(); await stagePending(f); f.ports.fetch.mockRejectedValueOnce(new Error('ENOSPC /private/synthetic-host-path'));
    await f.controller.apply(); expect(f.apply.disabled).toBe(false); expect(f.controller.model.preview).toEqual(preview);
    expect(f.output.textContent).not.toContain('/private/'); expect(JSON.parse(window.localStorage.getItem(key))).toEqual(saved());
    expect(f.ports.onApplied).not.toHaveBeenCalled(); f.ports.fetch.mockResolvedValueOnce(response({ files_written: [] }));
    await f.controller.apply(); expect(f.ports.onApplied).toHaveBeenCalledOnce();
  });

  it.each([{ persistence_warning: { code: 'UNKNOWN', message: '/private/synthetic' } }, { completion_pending: null }, { completion_pending: 'true' }])('never treats an unverified 200 completion response %j as clean success', async data => {
    const f = fixture(); await stagePending(f); f.ports.fetch.mockResolvedValueOnce(response(data)); await f.controller.apply();
    expect(f.controller.active()).toBe(true); expect(f.apply.textContent).toBe('Finish restore'); expect(f.apply.disabled).toBe(false);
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
    f.ports.fetch.mockResolvedValueOnce(response({ files_written: [] })); await f.controller.apply();
    expect(JSON.parse(f.ports.fetch.mock.lastCall[1].body)).toEqual({ sha256: hash, mode: 'overwrite' });
  });

  it('keeps confirmation and the existing unsaved-Settings prompt ahead of a Finish retry', async () => {
    const f = fixture(); await stagePending(f); const calls = f.ports.fetch.mock.calls.length;
    f.ports.showConfirmDialog.mockResolvedValueOnce(false); await f.controller.apply(); expect(f.ports.fetch).toHaveBeenCalledTimes(calls);
    f.ports.anySettingsFormDirty.mockReturnValue(true); f.ports.confirmDiscardSettingsChanges.mockResolvedValueOnce(false);
    await f.controller.apply(); expect(f.ports.fetch).toHaveBeenCalledTimes(calls); expect(f.ports.onApplied).not.toHaveBeenCalled();
    expect(f.ports.confirmDiscardSettingsChanges).toHaveBeenCalledWith({ reason: 'apply this staged restore' });
    f.ports.fetch.mockResolvedValueOnce(response({ files_written: [] })); await f.controller.apply(); expect(f.ports.onApplied).toHaveBeenCalledOnce();
  });

  it('fences Finish at evidence-epoch changes until a fresh status and preview review', async () => {
    const f = fixture(); await stagePending(f); f.ctx.state.evidenceEpoch = 1; f.controller.sync();
    expect(f.apply.disabled).toBe(true); expect(f.recovery.textContent).toContain('context changed');
    await f.controller.apply(); expect(f.ports.fetch).toHaveBeenCalledTimes(3);
    statusAndPreview(f); await f.controller.refresh(); expect(f.apply.disabled).toBe(false); expect(f.ports.onApplied).not.toHaveBeenCalled();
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
    f.ctx.state.demoModeActive = true; f.controller.reset(); complete(response({ files_written: [] })); await pending;
    expect(f.controller.model.job).toBeNull(); expect(f.controller.model.preview).toBeNull(); expect(f.ctx.state.dataProtectionBusy).toBe(false);
    expect(f.ports.onApplied).not.toHaveBeenCalled(); expect(f.output.textContent).toBe('No restore preview run yet.');
    expect(JSON.parse(window.localStorage.getItem(key))).toEqual(saved());
  });

  it('keeps server recovery authoritative when optional browser storage cannot be written', async () => {
    const f = fixture(); vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Storage unavailable'); });
    await stagePending(f); expect(f.controller.active()).toBe(true); expect(f.apply.disabled).toBe(false);
    expect(f.ports.onApplied).not.toHaveBeenCalled(); f.ports.fetch.mockResolvedValueOnce(response({ files_written: [], completion_pending: false }));
    await f.controller.apply(); expect(f.ports.onApplied).toHaveBeenCalledOnce();
  });
});
