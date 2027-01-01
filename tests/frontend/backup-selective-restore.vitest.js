import fs from 'node:fs';
import { webcrypto } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createStagedRestoreController } from '../../public/app/features/backup-restore/staged-restore.js';
import { experimentalIdentityKey } from '../../public/app/core/experimental-access.js';
import * as settings from '../../public/app/features/settings/state.js';

const source = fs.readFileSync('public/html/14-tab-settings-data-protection-support-manage.html', 'utf8');
const hash = 'a'.repeat(64);
const preview = { archive_scope: 'selective', checksum_verified: true, selection: { terrariums: ['fern'], categories: ['core'] }, categories: [{ id: 'core', status: 'included' }], files: [{ path: 'notes/fern/config.json', action: 'write' }], terrariums: [{ id: 'fern', name: 'Fern enclosure', action: 'create' }] };
const job = (extra = {}) => ({ id: 'restore-2', sha256: hash, status: 'previewed', ...extra });
const dormantPreview = () => ({ ...preview, selection: { terrariums: ['fern', 'room'], categories: ['core', 'sensor_authority'] },
  categories: [{ id: 'core', status: 'included' }, { id: 'sensor_authority', status: 'included' }],
  sensor_authority: { status: 'dormant', dla_root: 'b'.repeat(64), historical_sensor_events_count: 12345, logical_series_count: 8,
    notice: 'dormant — requires offline Owner recovery tooling', activation_action: null } });
const response = (data, ok = true, status = ok ? 200 : 409) => ({ ok, status, json: async () => data });
const privateMessage = 'PRIVATE_SYNTHETIC_RESTORE_DETAIL';
const conflictStatus = (extra = {}) => job({ status: 'interrupted', mode: 'additive', restore_scope: 'selective',
  recovery_required: true, recovery_guidance: 'cancel_additive_conflict',
  error: { code: 'RESTORE_CONFLICT', message: privateMessage }, ...extra });
const pointerKey = 'terrarium_selective_restore_job_v2';
const savedPointer = (mode = 'additive') => ({ id: 'restore-2', sha256: hash, mode });
const coldProofError = { code: 'RESTORE_JOB_RECOVERY_PROOF_REQUIRED', message: privateMessage };
const recoveryCopy = f => [f.output, document.getElementById('staged-restore-recovery')]
  .filter(element => !element.hidden).map(element => element.textContent).join(' ');
const flush = async () => { await Promise.resolve(); await Promise.resolve(); };
let dispose;
function fixture() {
  document.body.innerHTML = source;
  const ctx = { state: { backupAvailabilityKnown: true, experimentalFeatures: { features: { blue_whale: true } } } };
  const ports = { document, window, fetch: vi.fn(), currentRole: vi.fn(() => 'owner'), isExperimentalEnabled: vi.fn(() => true), isRecoveryAllowed: vi.fn(() => false), showToast: vi.fn(), showConfirmDialog: vi.fn().mockResolvedValue(true), anySettingsFormDirty: vi.fn(() => false), confirmDiscardSettingsChanges: vi.fn().mockResolvedValue(true), onApplied: vi.fn().mockResolvedValue(true), adoptProtectedJob: vi.fn(), isProtectedActive: vi.fn(() => false), syncExport: vi.fn(), getManagedRestoreSelections: vi.fn(() => []), confirmRestoreMaterial: vi.fn().mockResolvedValue(null), cancelRestoreMaterial: vi.fn(), refreshKeyStatus: vi.fn() };
  const controller = createStagedRestoreController(ctx, ports);
  dispose = controller.bind();
  const input = document.getElementById('restore-archive-file');
  const file = new File(['synthetic zip'], 'synthetic.zip');
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  controller.sync();
  return { ctx, ports, controller, input, file, output: document.getElementById('restore-preview-output'), apply: document.getElementById('btn-restore-apply') };
}
async function stage(f, stagedPreview = preview) {
  f.ports.fetch.mockResolvedValueOnce(response(job({ status: 'uploaded' }))).mockResolvedValueOnce(response(job({ preview: stagedPreview })));
  await f.controller.preview();
}
afterEach(() => { dispose?.(); dispose = null; window.localStorage.clear(); vi.restoreAllMocks(); document.body.innerHTML = ''; });

describe('upload-once staged restore', () => {
  it.each(['declined', 'lost reference', 'interrupted', 'wrong mode', 'Finish'])(
    'checks cancellation against the server mode when a new archive replaces this one: %s', async phase => {
      const f = fixture();
      const { state } = f.ctx;
      Object.assign(state, { auth: { enabled: true, authenticated: true, role: 'owner', userId: 'owner' },
        activeTerrarium: 'fern', terrariumsRegistry: [{ id: 'fern' }], registryRequestSequence: 1,
        registryReadinessGeneration: 1, registryReadinessKnown: true, registryReadinessScope: 'real',
        registryNeedsSetup: false, settingsFormGeneration: 1, evidenceEpoch: 0 });
      Object.assign(state.experimentalFeatures, { authorityVerified: true, identity: experimentalIdentityKey(f.ctx) });
      document.body.insertAdjacentHTML('beforeend', '<form id="baseline-form"></form><form id="config-form" inert></form>');
      vi.spyOn(window, 'crypto', 'get').mockReturnValue(webcrypto);
      await stage(f);
      document.querySelector('input[value="recovery-file"]').click();
      Object.defineProperty(document.getElementById('restore-recovery-file'), 'files', {
        value: [{ size: 2, arrayBuffer: async () => new TextEncoder().encode('{}').buffer }]
      });
      await f.controller.apply();
      expect(f.ports.confirmRestoreMaterial).toHaveBeenCalledOnce();
      expect(f.ports.fetch).toHaveBeenCalledTimes(2);
      expect(JSON.parse(localStorage.getItem(pointerKey))).toEqual(savedPointer());
      const finish = phase === 'Finish';
      const bound = phase === 'interrupted' || phase === 'wrong mode';
      if (bound || finish) {
        f.ports.fetch.mockResolvedValueOnce(response(job({ mode: 'additive', status: finish ? 'applied' : 'interrupted',
          recovery_required: bound, completion_pending: finish })));
        await f.controller.refresh();
      }
      if (phase === 'lost reference') {
        localStorage.removeItem(pointerKey);
        window.dispatchEvent(new Event('storage'));
      }
      const replacement = JSON.stringify({ id: 'new', sha256: 'b'.repeat(64) }, null, 2);
      localStorage.setItem(pointerKey, replacement);
      window.dispatchEvent(new Event('storage'));
      const modes = [];
      f.ports.fetch.mockClear().mockImplementation(async (_url, options) => {
        const [challenge, , , , mode] = JSON.parse(decodeURIComponent(options.headers['X-Restore-Reload']));
        modes.push(mode);
        const headers = new Headers({ 'Cache-Control': 'private, no-store' });
        if (bound || mode === 'unknown') headers.set('X-Restore-Reload', `${challenge}.${'a'.repeat(64)}`);
        return { ...response(job({ status: 'aborted', mode: phase === 'interrupted' ? 'additive' : null })), headers };
      });
      f.ports.onApplied.mockImplementation(async (_result, current, replace) => {
        state.registryRequestSequence++;
        state.registryReadinessGeneration++;
        state.evidenceEpoch++;
        if (!current() || !replace()) return false;
        state.settingsFormGeneration++;
        return true;
      });
      const retry = document.querySelector('#staged-restore-recovery button');
      expect(Boolean(retry)).toBe(!finish);
      retry?.click();
      await vi.waitFor(() => expect(state.dataProtectionBusy).toBe(false));
      const blocked = finish || phase === 'wrong mode';
      expect(modes).toEqual(finish ? [] : Array(blocked ? 1 : 2).fill(bound ? 'additive' : 'unknown'));
      expect(f.ports.fetch.mock.calls.every(([url, options]) => url.endsWith('/restore-2') && !options.method)).toBe(true);
      expect(f.ports.onApplied).toHaveBeenCalledTimes(Number(!blocked));
      expect(document.getElementById('baseline-form').hasAttribute('inert')).toBe(blocked);
      expect(document.getElementById('config-form').hasAttribute('inert')).toBe(true);
      expect(localStorage.getItem(pointerKey)).toBe(replacement);
    });

  it.each(['before status', 'during consent'])('requires fresh permission to reload a dirty workspace after leaving %s', async boundary => {
    const f = fixture();
    await stage(f);
    document.body.insertAdjacentHTML('beforeend', '<form id="baseline-form"></form>');
    const status = response(job({ status: 'applied', mode: 'additive', files_written_count: 1 }));
    const result = Promise.withResolvers();
    const consent = Promise.withResolvers();
    f.ports.fetch.mockClear().mockReturnValueOnce(result.promise);
    f.ports.anySettingsFormDirty.mockReturnValue(true);
    f.ports.confirmDiscardSettingsChanges.mockReturnValueOnce(consent.promise);
    const read = f.controller.refresh();
    if (boundary === 'before status') {
      settings.notifySettingsTabHidden();
      expect(f.ports.fetch).toHaveBeenCalledOnce();
      result.resolve(status);
    } else {
      result.resolve(status);
      await vi.waitFor(() => expect(f.ports.confirmDiscardSettingsChanges).toHaveBeenCalledOnce());
      settings.notifySettingsTabHidden();
      expect(f.ports.confirmDiscardSettingsChanges.mock.calls[0][0].signal.aborted).toBe(true);
    }
    consent.resolve(true);
    await read;
    expect(f.ports.confirmDiscardSettingsChanges).toHaveBeenCalledTimes(Number(boundary === 'during consent'));
    expect(f.ports.onApplied).not.toHaveBeenCalled();
    expect(document.getElementById('baseline-form').hasAttribute('inert')).toBe(true);
    f.ports.fetch.mockResolvedValueOnce(status);
    f.ports.confirmDiscardSettingsChanges.mockResolvedValueOnce(true);
    await f.controller.refresh();
    expect(f.ports.onApplied).toHaveBeenCalledOnce();
    expect(f.ports.fetch.mock.calls.map(([, options]) => options.method || 'GET')).toEqual(['GET', 'GET']);
  });

  it.each(['tab exit', 'pagehide'])('keeps a dispatched write paused after %s until status verifies it', async exit => {
    const f = fixture();
    await stage(f);
    const form = document.createElement('form');
    form.id = 'baseline-form';
    document.body.append(form);
    const reply = Promise.withResolvers();
    f.ports.fetch.mockClear().mockReturnValueOnce(reply.promise);
    const work = f.controller.apply();
    await vi.waitFor(() => expect(f.ports.fetch).toHaveBeenCalledOnce());
    expect(f.ports.fetch.mock.calls[0][0]).toMatch(/\/apply$/);
    if (exit === 'pagehide') window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    else settings.notifySettingsTabHidden();
    reply.resolve(response({ success: true, job_id: job().id, mode: 'additive', files_written: ['notes/fern/config.json'] }));
    await work;
    expect(form.hasAttribute('inert')).toBe(true);
    expect(f.ports.onApplied).not.toHaveBeenCalled();
    f.ports.fetch.mockResolvedValueOnce(response(job({ status: 'applied', mode: 'additive', files_written_count: 1 })));
    if (exit === 'pagehide') window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    else await f.controller.refresh();
    await vi.waitFor(() => expect(form.hasAttribute('inert')).toBe(false));
    expect(f.ports.fetch.mock.calls.map(([url]) => url)).toEqual([
      `/api/backup/restore/jobs/${job().id}/apply`, `/api/backup/restore/jobs/${job().id}`
    ]);
  });

  it('releases the original editors on a settled, same-job failure with explicit proof of no writes', async () => {
    const f = fixture(); await stage(f);
    document.body.insertAdjacentHTML('beforeend', '<form id="baseline-form"></form>');
    const editor = document.getElementById('baseline-form');
    f.ports.fetch.mockRejectedValueOnce(new Error('lost'))
      .mockResolvedValueOnce(response(job({ status: 'failed', files_written_count: 0, live_writes_performed: false })));
    await f.controller.apply();
    expect(editor.hasAttribute('inert')).toBe(true);
    await f.controller.refresh();
    expect(editor.hasAttribute('inert')).toBe(false);
    expect(f.ports.onApplied).not.toHaveBeenCalled();
  });

  it.each(['previewed', 'applying', 'uploaded', 'failed'])('zero checkpoints during %s do not release a dispatched restore', async status => {
    const f = fixture(); await stage(f);
    document.body.insertAdjacentHTML('beforeend', '<form id="baseline-form"></form>');
    const editor = document.getElementById('baseline-form');
    let finish;
    f.ports.onApplied.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    f.ports.fetch.mockRejectedValueOnce(new Error('dropped reply'))
      .mockResolvedValueOnce(response(job({ status, files_written_count: 0 })))
      .mockResolvedValueOnce(response(job({ status: 'applied', mode: 'additive', files_written_count: 1 })));
    await f.controller.apply();
    await f.controller.refresh();
    expect(editor.hasAttribute('inert')).toBe(true);
    const reloading = f.controller.refresh();
    await vi.waitFor(() => expect(f.ports.onApplied).toHaveBeenCalledOnce());
    expect(editor.hasAttribute('inert')).toBe(true);
    finish(true); await reloading;
    expect(editor.hasAttribute('inert')).toBe(false);
    expect(f.ports.fetch.mock.calls.filter(([url]) => url.endsWith('/apply'))).toHaveLength(1);
  });

  it.each(['cancel_additive_conflict', 'verify_evidence'])('honors typed %s on re-preview after an unanswered Apply', async guidance => {
    const f = fixture(); await stage(f, dormantPreview());
    f.ports.fetch.mockRejectedValueOnce(new Error('lost')).mockResolvedValueOnce(response(conflictStatus({
      recovery_guidance: guidance, preview: dormantPreview()
    })));
    await f.controller.apply();
    await f.controller.preview();
    expect(f.apply.disabled).toBe(true);
    expect(recoveryCopy(f)).toMatch(guidance === 'verify_evidence' ? /could not verify/i : /cancel staged restore/i);
    expect(recoveryCopy(f)).not.toContain('resuming');
    await f.controller.apply();
    expect(f.ports.fetch.mock.calls.filter(([url]) => url.endsWith('/apply'))).toHaveLength(1);
  });

  it.each(['network', 'unreadable', 'partial', 'unverified'])('holds stale forms after %s until status and reload succeed', async failure => {
    const f = fixture(); await stage(f);
    document.body.insertAdjacentHTML('beforeend', '<form id="baseline-form"></form><form id="config-form" inert></form>');
    const editor = document.getElementById('baseline-form');
    const message = () => document.querySelector('[data-restore-editor-hold]');
    f.ports.fetch.mockImplementationOnce(async () => {
      if (failure === 'network') throw new Error('Lost reply');
      if (failure === 'unreadable') return { ok: true, json: async () => { throw new Error('lost JSON'); } };
      if (failure === 'partial') return response({ code: 'RESTORE_DISK_FULL', job_id: job().id }, false, 500);
      return response({ success: true, job_id: 'another-restore' });
    });
    await f.controller.apply();
    expect(editor.hasAttribute('inert')).toBe(true);
    expect(message().closest('[inert]')).toBeNull();
    expect(message().getAttribute('role')).toBe('status');
    expect(message().textContent).toContain('Refresh restore status');
    f.ports.fetch.mockRejectedValueOnce(new Error('offline'));
    await f.controller.refresh();
    expect(editor.hasAttribute('inert')).toBe(true);
    f.ports.fetch.mockResolvedValueOnce(response(job({ status: 'applied', mode: 'additive', files_written_count: 1 })));
    await f.controller.refresh();
    expect(editor.hasAttribute('inert')).toBe(false);
    expect(document.getElementById('config-form').hasAttribute('inert')).toBe(true);
    expect(message()).toBeNull();
    expect(f.ports.onApplied).toHaveBeenCalledOnce();
  });

  it('reloads after cancelling an interrupted partial restore and retries only the reads', async () => {
    const f = fixture(); await stage(f);
    document.body.insertAdjacentHTML('beforeend', '<form id="baseline-form"></form>');
    const editor = document.getElementById('baseline-form');
    f.ports.fetch.mockRejectedValueOnce(new Error('lost')).mockResolvedValueOnce(response(job({
      status: 'interrupted', mode: 'additive', files_written_count: 1, cancel_required: true
    }))).mockResolvedValueOnce(response({ status: 'aborted', id: job().id }))
      .mockResolvedValueOnce(response(job({ status: 'aborted', mode: 'additive', files_written_count: 1 })));
    f.ports.onApplied.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await f.controller.apply(); await f.controller.refresh(); await f.controller.cancel();
    expect(editor.hasAttribute('inert')).toBe(true);
    expect(f.output.textContent).toMatch(/cancelled/i);
    expect(f.controller.active()).toBe(true);
    await f.controller.refresh();
    expect(f.ports.onApplied).toHaveBeenCalledTimes(2);
    expect(editor.hasAttribute('inert')).toBe(false);
    expect(f.controller.active()).toBe(false);
    expect(f.ports.fetch.mock.calls.filter(([url]) => url.endsWith('/apply'))).toHaveLength(1);
    expect(f.ports.fetch.mock.calls.filter(([url]) => url.endsWith('/abort'))).toHaveLength(1);
  });

  it('keeps an uncertain dispatch paused across a missing job until a matching terminal result and reload', async () => {
    const f = fixture(); await stage(f);
    document.body.insertAdjacentHTML('beforeend', '<form id="baseline-form"></form>');
    const editor = document.getElementById('baseline-form');
    f.ports.fetch.mockResolvedValueOnce(response({ code: 'RESTORE_HARD_LINK_REQUIRED' }, false, 500))
      .mockResolvedValueOnce(response({ code: 'RESTORE_JOB_NOT_FOUND' }, false, 404));
    await f.controller.apply();
    expect(editor.hasAttribute('inert')).toBe(true);
    expect(f.output.textContent).toMatch(/hard link support.*earlier files/i);
    await f.controller.refresh();
    expect(f.ports.onApplied).not.toHaveBeenCalled();
    expect(f.output.textContent).toContain('Refresh restore status');
    expect(f.controller.active()).toBe(true);
    expect(editor.hasAttribute('inert')).toBe(true);
    expect(JSON.parse(localStorage.getItem(pointerKey)).id).toBe(job().id);
    f.ports.fetch.mockResolvedValueOnce(response(job({ status: 'aborted', mode: 'additive' })));
    await f.controller.refresh();
    expect(f.ports.onApplied).toHaveBeenCalledOnce();
    expect(f.output.textContent).toContain('Already-restored files remain');
    expect(f.ports.fetch.mock.calls.filter(([url]) => url.endsWith('/apply'))).toHaveLength(1);
    expect(editor.hasAttribute('inert')).toBe(false);
    expect(f.controller.active()).toBe(false);
  });

  it.each(['sensors', 'care'])('permits an additive no-op for a verified identical %s ledger', async category => {
    const f = fixture();
    await stage(f, { ...preview, files: [{ path: `notes/fern/${category}/existing.jsonl`, action: 'replace_conflict', ledger: 'identical' }] });
    expect(f.apply.disabled).toBe(false);
  });

  it.each(['applied', 'reload fails', 'completion pending'])(
    're-review after a lost reply handles the authoritative %s status without another write', async outcome => {
      const f = fixture();
      document.body.insertAdjacentHTML('beforeend', '<form id="baseline-form"></form>');
      const editor = document.getElementById('baseline-form');
      await stage(f);
      const pending = outcome === 'completion pending';
      const reload = outcome !== 'reload fails';
      const status = job({ status: 'applied', mode: 'additive', files_written_count: 1, completion_pending: pending });
      f.ports.fetch.mockRejectedValueOnce(new Error('Lost acknowledgement'))
        .mockResolvedValueOnce(response({ ...status, preview }));
      f.ports.onApplied.mockResolvedValueOnce(reload);
      await f.controller.apply();
      await f.controller.preview();
      expect(f.ports.onApplied).toHaveBeenCalledTimes(pending ? 0 : 1);
      expect(f.output.textContent).not.toContain('Selective backup · format 2');
      expect(f.output.textContent).toMatch(pending ? /finish/i : reload ? /Restore applied: 1/ : /workspace could not reload/);
      expect(f.input.disabled).toBe(pending || !reload);
      expect(editor.hasAttribute('inert')).toBe(pending || !reload);
      expect(f.apply.disabled).toBe(!pending);
      expect(Boolean(window.localStorage.getItem(pointerKey))).toBe(pending || !reload);
      expect(f.ports.fetch.mock.calls.filter(([url]) => url.endsWith('/apply'))).toHaveLength(1);
      expect(f.ports.fetch.mock.calls.filter(([, init]) => init.body instanceof FormData)).toHaveLength(1);
    });

  it('does not offer Resume when re-review finds a cancellation-only interruption', async () => {
    const f = fixture(); await stage(f);
    f.ports.fetch.mockResolvedValueOnce(response(job({ status: 'interrupted', mode: 'additive', cancel_required: true, preview })));
    await f.controller.preview();
    expect(recoveryCopy(f)).toMatch(/cancel this staged restore/i);
    expect(recoveryCopy(f)).not.toMatch(/resum/i);
    expect(f.apply.disabled).toBe(true);
    expect(document.getElementById('btn-staged-restore-cancel').disabled).toBe(false);
    await f.controller.apply();
    expect(f.ports.fetch.mock.calls.filter(([url]) => url.endsWith('/apply'))).toHaveLength(0);
  });

  it.each(['direct', 'recovered', 'finish'])('publishes the %s receipt only when the next archive can be selected', async path => {
    const f = fixture(); await stage(f);
    const done = { success: true, job_id: job().id, mode: 'additive', files_written: ['notes/fern/config.json'] };
    let release;
    const reload = new Promise(resolve => { release = resolve; });
    f.ports.onApplied.mockReturnValueOnce(reload);
    if (path === 'recovered') {
      f.ports.fetch.mockRejectedValueOnce(new Error('Lost acknowledgement'));
      await f.controller.apply();
      f.ports.fetch.mockResolvedValueOnce(response(job({ status: 'applied', mode: 'additive', files_written_count: 1 })));
    } else {
      if (path === 'finish') {
        f.ports.fetch.mockResolvedValueOnce(response({ ...done, completion_pending: true }));
        await f.controller.apply();
      }
      f.ports.fetch.mockResolvedValueOnce(response(done));
    }
    const pending = path === 'recovered' ? f.controller.refresh() : f.controller.apply();
    try {
      await vi.waitFor(() => expect(f.ports.onApplied).toHaveBeenCalledOnce());
      expect(f.input.disabled).toBe(true);
      expect(window.localStorage.getItem(pointerKey)).not.toBeNull();
      expect(f.output.textContent).not.toMatch(/Restore (applied|completion recorded):/);
      expect(f.output.textContent).toContain('Reloading');
    } finally { release(true); await pending; }
    expect(f.output.textContent).toContain(path === 'finish' ? 'Restore completion recorded:' : 'Restore applied:');
    expect(f.input.disabled).toBe(false);
    expect(window.localStorage.getItem(pointerKey)).toBeNull();
    f.input.dispatchEvent(new Event('change'));
    expect(f.output.textContent).toContain('Preview the selected archive');
  });

  it('keeps a confirmed receipt through a stale status and can reload after the archive expires', async () => {
    const f = fixture(); await stage(f);
    f.ports.onApplied.mockResolvedValueOnce(undefined);
    f.ports.fetch.mockResolvedValueOnce(response({ success: true, job_id: job().id, mode: 'additive', files_written: [] }))
      .mockResolvedValueOnce(response(job())).mockResolvedValueOnce(response({ code: 'RESTORE_JOB_NOT_FOUND' }, false, 404));
    await f.controller.apply();
    await f.controller.refresh();
    expect(f.controller.active()).toBe(true);
    expect(f.apply.disabled).toBe(true);
    expect(window.localStorage.getItem(pointerKey)).not.toBeNull();
    await f.controller.refresh();
    expect(f.ports.onApplied).toHaveBeenCalledTimes(2);
    expect(f.ports.fetch.mock.calls.filter(([url]) => url.endsWith('/apply'))).toHaveLength(1);
    expect(window.localStorage.getItem(pointerKey)).toBeNull();
  });

  it.each(['direct', 'recovered', 'finish'])('keeps restored editors fenced and retries only hydration on %s completion', async path => {
    const f = fixture();
    document.body.insertAdjacentHTML('beforeend', '<form id="baseline-form"></form><form id="config-form" inert></form>');
    const editor = document.getElementById('baseline-form');
    const done = { success: true, job_id: job().id, mode: 'additive', files_written: ['notes/fern/config.json'] };
    const status = job({ status: 'applied', mode: 'additive', files_written_count: 1 });
    f.ports.onApplied.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await stage(f);
    if (path === 'recovered') {
      f.ports.fetch.mockRejectedValueOnce(new Error('Lost acknowledgement')).mockResolvedValueOnce(response(status));
      await f.controller.apply();
      await f.controller.refresh();
    } else {
      if (path === 'finish') {
        f.ports.fetch.mockResolvedValueOnce(response({ ...done, completion_pending: true }));
        await f.controller.apply();
      }
      f.ports.fetch.mockResolvedValueOnce(response(done));
      await f.controller.apply();
    }
    expect(editor.hasAttribute('inert')).toBe(true);
    expect(f.controller.active()).toBe(true);
    expect(f.apply.disabled).toBe(true);
    expect(JSON.parse(window.localStorage.getItem(pointerKey))).toEqual(savedPointer());
    expect(f.output.textContent).toContain('workspace could not reload');
    const attempts = () => f.ports.fetch.mock.calls.filter(([url]) => url.endsWith('/apply')).length;
    const count = attempts();
    f.ports.fetch.mockResolvedValueOnce(response(status));
    await f.controller.refresh();
    expect(attempts()).toBe(count);
    expect(f.ports.onApplied).toHaveBeenCalledTimes(2);
    expect(f.controller.active()).toBe(false);
    expect(window.localStorage.getItem(pointerKey)).toBeNull();
    expect(editor.hasAttribute('inert')).toBe(false);
    expect(document.getElementById('config-form').hasAttribute('inert')).toBe(true);
  });

  it.each(['previewed', 'interrupted'])('requires the displayed review after a stale-tab refusal for a %s job', async status => {
    const f = fixture();
    const first = 'b'.repeat(64), second = 'c'.repeat(64);
    f.ports.fetch.mockResolvedValueOnce(response(job({ status: 'uploaded' })))
      .mockResolvedValueOnce(response(job({ preview, review_id: first })));
    await f.controller.preview();
    f.ports.fetch.mockResolvedValueOnce(response({ code: 'RESTORE_REVIEW_CHANGED', job_id: job().id,
      live_writes_performed: false, recovery_required: status === 'interrupted' }, false));
    await f.controller.apply();
    expect(f.ports.fetch.mock.lastCall[1].headers['X-Restore-Review']).toBe(first);
    expect(f.apply.disabled).toBe(true);
    expect(recoveryCopy(f)).toContain('review changed');
    expect(f.ports.onApplied).not.toHaveBeenCalled();
    f.ports.fetch.mockResolvedValueOnce(response(job({ status, mode: 'additive', preview, review_id: second })));
    await f.controller.preview();
    expect(f.apply.textContent).toBe(status === 'interrupted' ? 'Resume restore' : 'Apply Restore');
    f.ports.fetch.mockResolvedValueOnce(response({ success: true, job_id: job().id, mode: 'additive', files_written: [] }));
    await f.controller.apply();
    expect(f.ports.fetch.mock.lastCall[1].headers['X-Restore-Review']).toBe(second);
    expect(f.ports.onApplied).toHaveBeenCalledOnce();
    expect(f.ports.fetch.mock.calls.filter(([, init]) => init?.body instanceof FormData)).toHaveLength(1);
  });

  it.each(['observations/2026-01-01-observations.jsonl', 'sensors/2026-01-01-sensors.jsonl'])(
    'allows Resume for an interrupted v1 review with a verified matching %s', async filename => {
      const f = fixture();
      const interrupted = job({ status: 'interrupted', mode: 'overwrite' });
      window.localStorage.setItem(pointerKey, JSON.stringify(savedPointer('overwrite')));
      f.ports.fetch.mockResolvedValueOnce(response(interrupted));
      await f.controller.recover();
      const file = { path: `notes/fern/${filename}`, action: 'replace_conflict', ledger: 'identical' };
      const frozenReview = 'b'.repeat(64);
      f.ports.fetch.mockResolvedValueOnce(response({ ...interrupted, review_id: frozenReview, preview: {
        checksum_verified: true, files: [file], terrariums: preview.terrariums
      } }));
      await f.controller.preview();
      expect(f.apply.textContent).toContain('Resume restore');
      expect(f.apply.disabled).toBe(false);
      f.ports.fetch.mockResolvedValueOnce(response({ success: true, job_id: job().id, mode: 'overwrite', files_written: [] }));
      await f.controller.apply();
      expect(f.ports.fetch.mock.lastCall[0]).toBe('/api/backup/restore/jobs/restore-2/apply');
      expect(f.ports.fetch.mock.lastCall[1].headers['X-Restore-Review']).toBe(frozenReview);
      expect(f.ports.onApplied).toHaveBeenCalledOnce();
    });

  it('names affected day logs, measurements and sensor history and blocks both modes until reconciliation', async () => {
    const f = fixture();
    const files = ['observations/2026-08-01-observations.jsonl', 'care/resident-lengths.jsonl', 'sensors/2026-08-02-sensors.jsonl']
      .map((path, i) => ({ path: `notes/fern/${path}`, action: 'replace_conflict', category: path.split('/')[0],
        ledger: i === 1 ? 'divergent' : 'local_append' }));
    await stage(f, { ...preview, files });
    const panel = document.getElementById('staged-restore-conflicts');
    for (const file of files) expect(panel.textContent).toContain(file.path);
    expect(panel.textContent).toContain('Extra local entries');
    expect(panel.textContent).toContain('Different log history');
    expect(f.apply.disabled).toBe(true);
    const mode = document.getElementById('restore-mode');
    mode.value = 'overwrite'; mode.dispatchEvent(new Event('change'));
    expect(f.apply.disabled).toBe(true);
    await f.controller.apply();
    expect(f.ports.showConfirmDialog).not.toHaveBeenCalled();
    expect(f.ports.fetch).toHaveBeenCalledTimes(2);
  });

  it('permits an informed overwrite of listed non-logs and honours Cancel before applying', async () => {
    const f = fixture();
    const files = [{ path: 'notes/fern/config.json', action: 'replace_conflict', category: 'core' }];
    await stage(f, { ...preview, files });
    expect(f.apply.disabled).toBe(true);
    const mode = document.getElementById('restore-mode');
    mode.value = 'overwrite'; mode.dispatchEvent(new Event('change'));
    expect(f.apply.disabled).toBe(false);
    f.ports.showConfirmDialog.mockResolvedValueOnce(false);
    await f.controller.apply();
    const copy = f.ports.showConfirmDialog.mock.lastCall[0].message;
    for (const phrase of ['Fern enclosure', 'core', files[0].path, 'remove records', 'cancellation does not undo', hash]) {
      expect(copy).toContain(phrase);
    }
    expect(f.ports.fetch).toHaveBeenCalledTimes(2);
  });

  it('distinguishes a server-proven pre-write refusal and re-reviews the same upload', async () => {
    const f = fixture(); await stage(f);
    f.ports.fetch.mockResolvedValueOnce(response({ code: 'RESTORE_CONFLICT', job_id: job().id,
      live_writes_performed: false, file_conflicts: ['/private/file'] }, false));
    await f.controller.apply();
    expect(recoveryCopy(f)).toContain('Nothing was written');
    expect(document.body.textContent).not.toContain('/private/file');
    expect(f.apply.disabled).toBe(true);
    f.ports.fetch.mockResolvedValueOnce(response(job({ preview })));
    await f.controller.preview();
    expect(f.apply.disabled).toBe(false);
    expect(f.ports.fetch.mock.calls.filter(([, init]) => init?.body instanceof FormData)).toHaveLength(1);
  });

  it('does not infer zero writes from an interruption or a different job', async () => {
    const f = fixture(); await stage(f);
    f.ports.fetch.mockResolvedValueOnce(response({ code: 'RESTORE_CONFLICT', job_id: 'other',
      live_writes_performed: false }, false));
    await f.controller.apply();
    expect(recoveryCopy(f)).not.toContain('Nothing was written');
    expect(recoveryCopy(f)).toContain('Earlier files');
  });

  it('keeps a recovered draft until accepted, then accommodates the registry refresh epoch without a second Apply', async () => {
    const f = fixture(); await stage(f);
    document.body.insertAdjacentHTML('beforeend', '<form id="baseline-form"><input value="Unsaved draft"></form>');
    const editor = document.getElementById('baseline-form');
    f.ports.fetch.mockRejectedValueOnce(new Error('offline'));
    await f.controller.apply();
    f.ports.anySettingsFormDirty.mockReturnValue(true);
    f.ports.confirmDiscardSettingsChanges.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    f.ports.fetch.mockResolvedValue(response(job({ status: 'applied', mode: 'additive', files_written_count: 1 })));
    await f.controller.refresh();
    expect(f.ports.onApplied).not.toHaveBeenCalled();
    expect(f.controller.active()).toBe(true);
    expect(editor.hasAttribute('inert')).toBe(true);
    expect(editor.querySelector('input').value).toBe('Unsaved draft');
    f.ports.onApplied.mockImplementation(() => { f.ctx.state.evidenceEpoch = 1; f.controller.sync(); return true; });
    await f.controller.refresh();
    expect(editor.hasAttribute('inert')).toBe(false);
    expect(f.ports.onApplied).toHaveBeenCalledOnce();
    expect(window.localStorage.getItem(pointerKey)).toBeNull();
    expect(f.ports.fetch.mock.calls.filter(([url]) => url.endsWith('/apply'))).toHaveLength(1);
  });

  it('refreshes the workspace once after a lost apply reply without replaying the write', async () => {
    const f = fixture(); await stage(f);
    f.ports.fetch.mockRejectedValueOnce(new Error('offline'));
    await f.controller.apply();
    expect(f.ports.onApplied).not.toHaveBeenCalled();
    f.ports.fetch.mockResolvedValueOnce(response(job({ status: 'applied', mode: 'additive', files_written_count: 1 })));
    await f.controller.refresh();
    expect(f.ports.onApplied).toHaveBeenCalledOnce();
    expect(f.ports.fetch.mock.calls.filter(([url]) => url.endsWith('/apply'))).toHaveLength(1);
    expect(window.localStorage.getItem(pointerKey)).toBeNull();
  });

  it('leaves draft tracking intact when decryption material fails after discard confirmation', async () => {
    const f = fixture(); await stage(f);
    document.body.insertAdjacentHTML('beforeend', '<form id="terrarium-branding-form"><input value="clean"></form>');
    const field = document.querySelector('#terrarium-branding-form input');
    settings.init({ deps: { showConfirmDialog: async () => true } });
    settings.markSettingsFormClean('dashboardConfig');
    field.value = 'before restore';
    f.ports.anySettingsFormDirty.mockImplementation(settings.anySettingsFormDirty);
    f.ports.confirmDiscardSettingsChanges.mockImplementation(settings.confirmDiscardSettingsChanges);
    document.querySelector('[name="restore-material-source"][value="passphrase"]').checked = true;
    await f.controller.apply();
    expect(f.ports.confirmDiscardSettingsChanges).toHaveBeenCalledWith(expect.objectContaining({ resetOnConfirm: false }));
    expect(f.ports.fetch).toHaveBeenCalledTimes(2);
    expect(f.ports.onApplied).not.toHaveBeenCalled();
    expect(field.closest('[inert]')).toBeNull();
    expect(document.querySelector('[data-restore-editor-hold]')).toBeNull();
    field.value = 'subsequent edit';
    expect(settings.isSettingsFormDirty('dashboardConfig')).toBe(true);
    field.value = 'clean';
    expect(settings.isSettingsFormDirty('dashboardConfig')).toBe(false);
  });

  it('prevents upload and rechecks retention after asynchronous confirmation', async () => {
    const f = fixture();
    f.ctx.state.retentionWriteBusy = true;
    await f.controller.preview();
    expect(f.ports.fetch).not.toHaveBeenCalled();
    f.ctx.state.retentionWriteBusy = false;
    await stage(f);
    f.ports.showConfirmDialog.mockImplementationOnce(async () => {
      f.ctx.state.retentionWriteBusy = true;
      return true;
    });
    await f.controller.apply();
    expect(f.ports.showConfirmDialog).toHaveBeenCalledOnce();
    expect(f.ports.fetch).toHaveBeenCalledTimes(2);
  });
  it.each([{}, { completion_pending: true }, { files_written: [] }, { job_id: 'other', files_written: [] }, { mode: 'overwrite', files_written: [] }])('rejects unverified apply receipt %#', async receipt => {
    const f = fixture();
    await stage(f);
    f.ports.fetch.mockResolvedValueOnce(response(receipt));
    await f.controller.apply();
    expect(f.ports.onApplied).not.toHaveBeenCalled();
    expect(window.localStorage.getItem(pointerKey)).not.toBeNull();
    expect(f.output.textContent).toContain('Refresh status');
    expect(f.apply.disabled).toBe(true);
    expect(document.getElementById('btn-staged-restore-cancel').disabled).toBe(true);
  });
  it('keeps an interrupted same-job recovery available when the reveal flag is off', async () => {
    const f = fixture();
    f.ctx.state.experimentalFeatures = { features: { blue_whale: false }, identity: experimentalIdentityKey(f.ctx), authorityVerified: true };
    f.ports.isExperimentalEnabled.mockReturnValue(false);
    f.ports.isRecoveryAllowed.mockReturnValue(true);
    window.localStorage.setItem('terrarium_selective_restore_job_v2', JSON.stringify({ id: 'restore-2', sha256: hash, mode: 'overwrite' }));
    f.ports.fetch.mockResolvedValueOnce(response(job({ status: 'interrupted', mode: 'overwrite' })));
    await f.controller.recover();
    expect(f.ports.fetch).toHaveBeenCalledWith('/api/backup/restore/jobs/restore-2', expect.anything());
    expect(f.controller.model.job.status).toBe('interrupted');
    expect(f.apply.textContent).toContain('Resume restore');
    expect(f.controller.model.job).not.toBeNull();
    f.ports.fetch.mockResolvedValueOnce(response({ status: 'aborted' }))
      .mockResolvedValueOnce(response(job({ status: 'aborted', mode: 'overwrite', files_written_count: 0 })));
    await f.controller.cancel();
    expect(f.ports.fetch.mock.calls.slice(-2).map(([url]) => url)).toEqual([
      '/api/backup/restore/jobs/restore-2/abort', '/api/backup/restore/jobs/restore-2'
    ]);
    expect(f.controller.model.job).toBeNull();
  });

  it('finishes completion-pending work off while refusing a new upload', async () => {
    const f = fixture();
    f.ctx.state.experimentalFeatures = { features: { blue_whale: null }, identity: experimentalIdentityKey(f.ctx), authorityVerified: true };
    f.ports.isExperimentalEnabled.mockReturnValue(false);
    f.ports.isRecoveryAllowed.mockReturnValue(true);
    window.localStorage.setItem('terrarium_selective_restore_job_v2', JSON.stringify({ id: 'restore-2', sha256: hash, mode: 'overwrite', completion_pending: true }));
    f.ports.fetch.mockResolvedValueOnce(response(job({ status: 'applied', mode: 'overwrite', completion_pending: true })));
    await f.controller.recover();
    expect(f.apply.textContent).toContain('Finish restore');
    expect(f.input.disabled).toBe(true);
    f.ports.fetch.mockResolvedValueOnce(response({ status: 'applied', completion_pending: false }));
    await f.controller.apply();
    expect(f.ports.fetch.mock.calls.at(-1)[0]).toBe('/api/backup/restore/jobs/restore-2/apply');
  });

  it('uploads once, verifies the same id/hash, requires preview and sends explicit SHA-confirmed mode', async () => {
    const f = fixture(); expect(f.apply.disabled).toBe(true);
    await stage(f); expect(f.ctx.state.dataProtectionBusy).toBe(false); expect(f.apply.disabled).toBe(false);
    expect(f.ports.fetch.mock.calls[0][1].body).toBeInstanceOf(FormData);
    expect(f.ports.fetch.mock.calls[0][1].body.get('archive').name).toBe('synthetic.zip');
    expect(f.output.textContent).toContain('Selective backup · format 2');
    expect(f.output.textContent).toContain('Checksum verification: passed');
    f.ports.fetch.mockResolvedValueOnce(response({ success: true, job_id: job().id, mode: 'additive', files_written: ['notes/fern/config.json'], preview })); await f.controller.apply();
    expect(f.ports.fetch.mock.lastCall[0]).toBe('/api/backup/restore/jobs/restore-2/apply');
    expect(f.ports.fetch.mock.lastCall[1]).toMatchObject({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sha256: hash, mode: 'additive' }), signal: expect.any(AbortSignal) });
    expect(f.ports.fetch.mock.calls.filter(([, init]) => init?.body instanceof FormData)).toHaveLength(1);
    expect(f.ports.onApplied).toHaveBeenCalledOnce(); expect(f.output.textContent).toContain('1 file(s) written');
    expect(window.localStorage.length).toBe(0);
  });
  it('leads with accessible dormant counts and never offers browser activation or exposes the recovery root', async () => {
    const f = fixture(); const stagedPreview = dormantPreview(); await stage(f, stagedPreview);
    expect(f.output.getAttribute('aria-live')).toBe('polite'); expect(f.output.tabIndex).toBe(0);
    expect(f.output.textContent.startsWith('Canonical sensor history · dormant copy')).toBe(true);
    expect(f.output.textContent).toContain('Historical sensor events: 12,345. Logical series: 8.');
    expect(f.output.textContent).toContain('Restores a separate dormant copy');
    expect(f.output.textContent).toContain('does not overwrite or activate live sensor history');
    expect(f.output.textContent).toContain('Offline Owner recovery tooling is required to inspect, re-pair and activate it');
    expect(f.output.textContent).not.toContain(stagedPreview.sensor_authority.dla_root);
    expect([...document.querySelectorAll('button, a')].some(element => /activate|cut.?over/i.test(element.textContent))).toBe(false);
    document.getElementById('restore-mode').value = 'overwrite';
    f.ports.fetch.mockResolvedValueOnce(response({ files_written: [], preview: stagedPreview })); await f.controller.apply();
    expect(f.ports.showConfirmDialog).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('does not overwrite or activate live sensor history') }));
    expect(f.ports.showConfirmDialog.mock.calls[0][0]).toMatchObject({ scrollable: true, reviewLabel: 'Restore confirmation details' });
    expect(f.ports.showConfirmDialog.mock.calls[0][0].message).toContain(hash);
    expect(f.ports.fetch.mock.lastCall[0]).toBe('/api/backup/restore/jobs/restore-2/apply');
    expect(f.ports.fetch.mock.lastCall[1]).toMatchObject({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sha256: hash, mode: 'overwrite' }), signal: expect.any(AbortSignal) });
    expect(f.ports.fetch.mock.calls.filter(([, init]) => init?.body instanceof FormData)).toHaveLength(1);
  });
  it.each([null, { status: 'active' }, { historical_sensor_events_count: -1 }, { logical_series_count: '8' }, { activation_action: '/activate' }])('refuses an incomplete or non-dormant sensor summary %#', async changes => {
    const f = fixture(); const stagedPreview = dormantPreview();
    stagedPreview.sensor_authority = changes === null ? null : { ...stagedPreview.sensor_authority, ...changes };
    await stage(f, stagedPreview);
    expect(f.output.textContent).toContain('Dormant sensor history preview could not be verified'); expect(f.apply.disabled).toBe(true);
    await f.controller.apply(); expect(f.ports.fetch).toHaveBeenCalledTimes(2);
  });
  it('requires a dormant summary for selected canonical history, but allows an honestly empty dormant copy', async () => {
    const f = fixture(); const stagedPreview = dormantPreview(); delete stagedPreview.sensor_authority;
    await stage(f, stagedPreview); expect(f.apply.disabled).toBe(true);
    f.controller.reset();
    stagedPreview.sensor_authority = { ...dormantPreview().sensor_authority, historical_sensor_events_count: 0, logical_series_count: 0 };
    await stage(f, stagedPreview); expect(f.output.textContent).toContain('Historical sensor events: 0. Logical series: 0.'); expect(f.apply.disabled).toBe(false);
  });
  it('names explicit overwrite and leaves settings drafts untouched after cancellation', async () => {
    const f = fixture(); await stage(f); document.getElementById('restore-mode').value = 'overwrite';
    f.ports.showConfirmDialog.mockResolvedValueOnce(false); await f.controller.apply();
    expect(f.ports.fetch).toHaveBeenCalledTimes(2);
    expect(f.ports.showConfirmDialog).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('Explicit overwrite') }));
    f.ports.anySettingsFormDirty.mockReturnValue(true); f.ports.confirmDiscardSettingsChanges.mockResolvedValueOnce(false); await f.controller.apply();
    expect(f.ports.fetch).toHaveBeenCalledTimes(2); expect(f.ports.onApplied).not.toHaveBeenCalled();
  });
  it('fences a mode change during confirmation and a reset during dirty confirmation', async () => {
    const f = fixture(); await stage(f); let confirm;
    f.ports.showConfirmDialog.mockImplementationOnce(() => new Promise(resolve => { confirm = resolve; }));
    const pending = f.controller.apply(); document.getElementById('restore-mode').value = 'overwrite'; confirm(true); await pending; expect(f.ports.fetch).toHaveBeenCalledTimes(2);
    f.ports.anySettingsFormDirty.mockReturnValue(true); f.ports.confirmDiscardSettingsChanges.mockImplementationOnce(() => new Promise(resolve => { confirm = resolve; }));
    const second = f.controller.apply(); await flush(); f.controller.reset(); confirm(true); await second; expect(f.ports.fetch).toHaveBeenCalledTimes(2);
  });
  it('adopts a protected job without a second upload or changing protected UI ownership', async () => {
    const f = fixture(); const protectedJob = job({ preview: { archive_scope: 'protected_resident_profile' } });
    f.ports.adoptProtectedJob.mockReturnValue({ accepted: true, pointerStored: true });
    f.ports.fetch.mockResolvedValueOnce(response(job())).mockResolvedValueOnce(response(protectedJob)); await f.controller.preview();
    expect(f.ports.adoptProtectedJob).toHaveBeenCalledWith(protectedJob, { current: expect.any(Function) });
    expect(f.ports.fetch).toHaveBeenCalledTimes(2); expect(f.controller.active()).toBe(false);
  });
  it('keeps keeper continuity additive and distinct from enclosure restores', async () => {
    const f = fixture(); f.ports.fetch.mockResolvedValueOnce(response(job())).mockResolvedValueOnce(response(job({ preview: { archive_scope: 'keeper_continuity', event_count: 2, additions: 1, no_ops: 1, conflicting_ids: [] } })));
    document.getElementById('restore-mode').value = 'overwrite'; await f.controller.preview();
    expect(document.getElementById('restore-mode').value).toBe('additive'); expect(document.getElementById('restore-mode').disabled).toBe(true);
    expect(f.output.textContent).toContain('No accounts, access, roles');
    f.ports.fetch.mockResolvedValueOnce(response({ success: true, job_id: job().id, archive_scope: 'keeper_continuity', additions: 1, no_ops: 1 })); await f.controller.apply();
    expect(f.output.textContent).toContain('Accounts and access stay unchanged');
  });
  it.each(['keeper', 'demo'])('refuses staged requests for %s', async role => {
    const f = fixture(); f.ports.currentRole.mockReturnValue(role); await f.controller.preview(); await f.controller.recover();
    expect(f.ports.fetch).not.toHaveBeenCalled(); expect(f.apply.disabled).toBe(true);
  });
  it('refuses real requests in demo, unknown availability, during export and active protected jobs', async () => {
    const f = fixture(); f.ctx.state.demoModeActive = true; await f.controller.preview(); f.ctx.state.demoModeActive = false;
    f.ctx.state.backupAvailabilityKnown = false; await f.controller.preview(); f.ctx.state.backupAvailabilityKnown = true;
    f.ctx.state.dataProtectionBusy = true; await f.controller.preview(); f.ctx.state.dataProtectionBusy = false;
    f.ports.isProtectedActive.mockReturnValue(true); await f.controller.preview(); expect(f.ports.fetch).not.toHaveBeenCalled();
  });
  it('keeps malformed or mismatched staged metadata from authorizing apply', async () => {
    const f = fixture(); f.ports.fetch.mockResolvedValueOnce(response({ id: 'bad' })); await f.controller.preview();
    expect(f.output.textContent).toContain('could not be verified'); expect(f.apply.disabled).toBe(true);
    f.ports.fetch.mockResolvedValueOnce(response(job())).mockResolvedValueOnce(response(job({ sha256: 'b'.repeat(64), preview }))); await f.controller.preview();
    expect(f.output.textContent).toContain('does not match'); expect(f.apply.disabled).toBe(true);
  });
  it('keeps incomplete checksum verification unavailable instead of enabling apply', async () => {
    const f = fixture(); f.ports.fetch.mockResolvedValueOnce(response(job())).mockResolvedValueOnce(response(job({ preview: { ...preview, checksum_verified: false } }))); await f.controller.preview();
    expect(f.output.textContent).toContain('verification is incomplete'); expect(f.apply.disabled).toBe(true);
  });
  it('requires a fresh review after a context epoch change and clears busy after an apply reload', async () => {
    const f = fixture(); await stage(f); f.ctx.state.evidenceEpoch = 1; f.controller.sync();
    expect(f.apply.disabled).toBe(true); await f.controller.apply(); expect(f.ports.fetch).toHaveBeenCalledTimes(2);
    expect(document.getElementById('staged-restore-recovery').textContent).toContain('context changed');
    f.ports.fetch.mockResolvedValueOnce(response(job())).mockResolvedValueOnce(response(job({ preview }))); await f.controller.refresh();
    f.ports.onApplied.mockImplementationOnce(() => { f.ctx.state.evidenceEpoch = 2; return true; });
    f.ports.fetch.mockResolvedValueOnce(response({ files_written: [] })); await f.controller.apply();
    expect(f.ctx.state.dataProtectionBusy).toBe(false);
  });
  it('fences stale upload, preview and apply completions at reset boundaries', async () => {
    const f = fixture(); let complete;
    f.ports.fetch.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const pending = f.controller.preview(); await vi.waitFor(() => expect(complete).toBeTypeOf('function'));
    f.controller.reset(); complete(response(job())); await pending;
    expect(f.controller.model.job).toBeNull(); expect(f.ctx.state.dataProtectionBusy).toBe(false);
    complete = null;
    f.ports.fetch.mockResolvedValueOnce(response(job())).mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const second = f.controller.preview(); await vi.waitFor(() => expect(complete).toBeTypeOf('function'));
    f.controller.reset(); complete(response(job({ preview }))); await second;
    expect(f.controller.model.preview).toBeNull();
    await stage(f); complete = null; f.ports.fetch.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    const third = f.controller.apply(); await vi.waitFor(() => expect(complete).toBeTypeOf('function'));
    f.controller.reset(); complete(response({ files_written: ['synthetic'] })); await third;
    expect(f.ports.onApplied).not.toHaveBeenCalled();
  });
  it('clears old preview on file selection, but refuses abandoning an active staged job', async () => {
    const f = fixture(); f.input.dispatchEvent(new Event('change')); expect(f.output.textContent).toContain('Preview the selected');
    await stage(f); f.input.dispatchEvent(new Event('change')); expect(f.ports.showToast).toHaveBeenCalledWith(expect.stringContaining('Finish or cancel'), 'error');
    expect(f.controller.active()).toBe(true); expect(f.apply.disabled).toBe(false);
  });
});

describe('restore recovery and failure', () => {
  it('offers the existing explicit cancel action after the exact additive conflict and verified refresh', async () => {
    const f = fixture(); await stage(f, dormantPreview());
    f.ports.fetch.mockResolvedValueOnce(response({ code: 'RESTORE_CONFLICT', job_id: 'restore-2',
      recovery_required: true, error: privateMessage }, false));
    await f.controller.apply();
    expect(f.ports.fetch).toHaveBeenCalledTimes(3);
    expect(recoveryCopy(f)).toMatch(/cancel staged restore/i);
    expect(recoveryCopy(f)).not.toMatch(/(?:then|before|and)\s+resum/i);
    expect(recoveryCopy(f)).not.toContain(privateMessage);
    expect(document.body.textContent).not.toContain(privateMessage);
    expect(document.getElementById('btn-staged-restore-cancel').hidden).toBe(false);
    const sameProcessCopy = recoveryCopy(f);
    expect(JSON.parse(window.localStorage.getItem('terrarium_selective_restore_job_v2')))
      .toEqual({ id: 'restore-2', sha256: hash, mode: 'additive' });
    f.ports.fetch.mockResolvedValueOnce(response(conflictStatus()));
    await f.controller.refresh();
    expect(f.ports.fetch).toHaveBeenCalledTimes(4);
    expect(f.ports.fetch.mock.lastCall[0]).toBe('/api/backup/restore/jobs/restore-2');
    expect(recoveryCopy(f)).toMatch(/cancel staged restore/i);
    expect(recoveryCopy(f)).toBe(sameProcessCopy);
    expect(recoveryCopy(f)).not.toMatch(/(?:then|before|and)\s+resum/i);
    expect(recoveryCopy(f)).not.toContain(privateMessage);
    expect(document.body.textContent).not.toContain(privateMessage);
    expect(document.getElementById('restore-mode').value).toBe('additive');
    expect(document.getElementById('restore-mode').disabled).toBe(true);
    expect(JSON.parse(window.localStorage.getItem('terrarium_selective_restore_job_v2')))
      .toEqual({ id: 'restore-2', sha256: hash, mode: 'additive' });
    expect(f.ports.fetch.mock.calls.filter(([, init]) => init?.body instanceof FormData)).toHaveLength(1);
    expect(f.ports.fetch.mock.calls.filter(([url]) => url.endsWith('/abort'))).toHaveLength(0);
    f.ports.showConfirmDialog.mockResolvedValueOnce(false);
    await f.controller.cancel();
    expect(f.ports.fetch).toHaveBeenCalledTimes(4);
    f.ports.fetch.mockResolvedValueOnce(response({ id: 'restore-2', status: 'aborted' }))
      .mockResolvedValueOnce(response(job({ status: 'aborted', mode: 'additive', files_written_count: 0 })));
    await f.controller.cancel();
    expect(f.ports.fetch).toHaveBeenCalledTimes(6);
    expect(f.ports.fetch.mock.calls[4]).toEqual(['/api/backup/restore/jobs/restore-2/abort',
      expect.objectContaining({ method: 'POST' })]);
    expect(f.ports.fetch.mock.lastCall).toEqual(['/api/backup/restore/jobs/restore-2',
      expect.objectContaining({ cache: 'no-store' })]);
    expect(window.localStorage.getItem('terrarium_selective_restore_job_v2')).toBeNull();
  });

  it('recovers conflict guidance from the exact persisted job without uploading or retrying', async () => {
    const f = fixture();
    window.localStorage.setItem('terrarium_selective_restore_job_v2', JSON.stringify({ id: 'restore-2', sha256: hash, mode: 'additive' }));
    f.ports.fetch.mockResolvedValueOnce(response(conflictStatus()));
    await f.controller.recover();
    expect(f.ports.fetch).toHaveBeenCalledTimes(1);
    expect(f.ports.fetch.mock.lastCall[0]).toBe('/api/backup/restore/jobs/restore-2');
    expect(recoveryCopy(f)).toMatch(/cancel staged restore/i);
    expect(recoveryCopy(f)).not.toMatch(/(?:then|before|and)\s+resum/i);
    expect(recoveryCopy(f)).not.toContain(privateMessage);
    expect(document.getElementById('restore-mode').disabled).toBe(true);
    expect(JSON.parse(window.localStorage.getItem('terrarium_selective_restore_job_v2')))
      .toEqual({ id: 'restore-2', sha256: hash, mode: 'additive' });
  });

  it('keeps the same staged job and explicit Cancel when evidence is unavailable', async () => {
    const f = fixture();
    window.localStorage.setItem(pointerKey, JSON.stringify(savedPointer()));
    const proofStatus = conflictStatus({ recovery_guidance: 'verify_evidence', error: coldProofError,
      cleanup_warning: { code: 'RESTORE_DATASET_CLEANUP_FAILED', token: privateMessage } });
    f.ports.fetch.mockResolvedValueOnce(response(proofStatus));
    await f.controller.recover();
    const recovery = document.getElementById('staged-restore-recovery');
    const cancel = document.getElementById('btn-staged-restore-cancel');
    const refresh = document.getElementById('btn-staged-restore-refresh');
    for (const region of [f.output, recovery]) {
      expect(region.hidden).toBe(false);
      expect(region.textContent).toContain('Refresh restore status');
      expect(region.textContent).not.toMatch(/resum|review|release|cancel/i);
    }
    for (const id of ['btn-restore-dry-run', 'btn-restore-apply', 'restore-mode', 'restore-material-fields']) {
      expect(document.getElementById(id).disabled).toBe(true);
    }
    expect(f.apply.textContent).not.toContain('Resume');
    expect(document.getElementById('restore-mode').value).toBe('additive');
    for (const button of [cancel, refresh]) expect([button.hidden, button.disabled]).toEqual([false, false]);
    await f.controller.preview(); await f.controller.apply();
    expect(f.ports.fetch.mock.calls.map(([url, opts]) => [url, opts.method || 'GET'])).toEqual([['/api/backup/restore/jobs/restore-2', 'GET']]);
    expect(f.ports.confirmRestoreMaterial).not.toHaveBeenCalled();
    expect(f.ports.showConfirmDialog).not.toHaveBeenCalled();
    expect(JSON.parse(window.localStorage.getItem(pointerKey))).toEqual(savedPointer());
    f.ports.fetch.mockResolvedValueOnce(response({ code: 'RESTORE_REGISTRY_PROOF_REQUIRED', error: privateMessage }, false));
    await f.controller.cancel();
    expect(f.ports.fetch.mock.lastCall).toEqual(['/api/backup/restore/jobs/restore-2/abort', expect.objectContaining({ method: 'POST' })]);
    expect(f.output.textContent).toContain('Restore could not be cancelled. Gaia could not verify');
    expect(document.body.textContent).not.toContain(privateMessage);
    expect(JSON.parse(window.localStorage.getItem(pointerKey))).toEqual(savedPointer());
  });

  it.each([undefined, null, {}, 'review_to_Resume', privateMessage])('fails closed for missing or unknown recovery guidance %j', async guidance => {
    const f = fixture();
    window.localStorage.setItem(pointerKey, JSON.stringify(savedPointer()));
    const status = conflictStatus({ recovery_guidance: guidance, error: coldProofError });
    if (guidance === undefined) delete status.recovery_guidance;
    f.ports.fetch.mockResolvedValueOnce(response(status));
    await f.controller.recover();
    expect(recoveryCopy(f)).toContain('Refresh restore status');
    expect(recoveryCopy(f)).not.toMatch(/resum|cancel staged restore/i);
    expect(document.body.textContent).not.toContain(privateMessage);
    expect(document.getElementById('btn-restore-dry-run').disabled).toBe(true);
    await f.controller.preview(); await f.controller.apply();
    expect(f.ports.fetch).toHaveBeenCalledOnce();
  });

  it('requires verification if the same known typed job later omits its recovery guidance', async () => {
    const f = fixture();
    window.localStorage.setItem(pointerKey, JSON.stringify(savedPointer()));
    f.ports.fetch.mockResolvedValueOnce(response(conflictStatus({ recovery_guidance: 'review_to_resume', error: coldProofError })));
    await f.controller.recover();
    expect(document.getElementById('btn-restore-dry-run').disabled).toBe(false);
    const undescribed = conflictStatus();
    delete undescribed.recovery_guidance;
    f.ports.fetch.mockResolvedValueOnce(response(undescribed));
    await f.controller.refresh();
    expect(document.getElementById('btn-restore-dry-run').disabled).toBe(true);
    expect(recoveryCopy(f)).toContain('Refresh restore status');
    expect(recoveryCopy(f)).not.toMatch(/resum|cancel staged restore/i);
    expect(f.ports.fetch).toHaveBeenCalledTimes(2);
  });

  it.each([undefined, 'keeper_continuity'])('does not resume a cold typed job with restore scope %j', async scope => {
    const f = fixture();
    window.localStorage.setItem(pointerKey, JSON.stringify(savedPointer()));
    const status = conflictStatus({ restore_scope: scope, recovery_guidance: 'review_to_resume' });
    if (scope === undefined) delete status.restore_scope;
    f.ports.fetch.mockResolvedValueOnce(response(status));
    await f.controller.recover();
    expect(recoveryCopy(f)).toContain('Refresh restore status');
    expect(recoveryCopy(f)).not.toMatch(/resum|cancel staged restore/i);
    expect(document.getElementById('btn-restore-dry-run').disabled).toBe(true);
    expect(f.apply.disabled).toBe(true);
    expect(document.getElementById('btn-staged-restore-refresh').disabled).toBe(false);
    expect(document.body.textContent).not.toContain(privateMessage);
    expect(JSON.parse(window.localStorage.getItem(pointerKey))).toEqual(savedPointer());
    await f.controller.preview(); await f.controller.apply();
    expect(f.ports.fetch.mock.calls).toEqual([['/api/backup/restore/jobs/restore-2', {
      signal: expect.any(AbortSignal), cache: 'no-store', redirect: 'error'
    }]]);
  });

  it('does not rebind the saved mode or infer Resume from a contradictory descriptor', async () => {
    const f = fixture();
    window.localStorage.setItem(pointerKey, JSON.stringify(savedPointer()));
    f.ports.fetch.mockResolvedValueOnce(response(conflictStatus({ mode: 'overwrite', recovery_guidance: 'review_to_resume' })));
    await f.controller.recover();
    expect(recoveryCopy(f)).not.toMatch(/resum|cancel staged restore/i);
    expect(JSON.parse(window.localStorage.getItem(pointerKey))).toEqual(savedPointer());
    expect(document.getElementById('restore-mode').value).toBe('additive');
    expect(document.getElementById('btn-restore-dry-run').disabled).toBe(true);
    expect(f.ports.fetch).toHaveBeenCalledOnce();
  });

  it.each(['keeper', 'demo', 'actor', 'epoch', 'reset'])('ignores precise GET guidance when %s changes during recovery', async boundary => {
    const f = fixture();
    window.localStorage.setItem(pointerKey, JSON.stringify(savedPointer()));
    let settle;
    f.ports.fetch.mockReturnValueOnce(new Promise(resolve => { settle = resolve; }));
    const recovery = f.controller.recover();
    expect(f.ports.fetch).toHaveBeenCalledOnce();
    if (boundary === 'keeper') f.ports.currentRole.mockReturnValue('keeper');
    if (boundary === 'demo') f.ctx.state.demoModeActive = true;
    if (boundary === 'actor') f.ctx.state.auth = { enabled: true, authenticated: true, role: 'owner', userId: 'other-synthetic-owner' };
    if (boundary === 'epoch') f.ctx.state.evidenceEpoch = 1;
    if (boundary === 'reset') f.controller.reset();
    // The existing one-time read in the new epoch must not accept the previous epoch's result.
    if (boundary === 'epoch') f.ports.fetch.mockResolvedValueOnce(response(job({ sha256: 'b'.repeat(64) })));
    settle(response(conflictStatus({ recovery_guidance: 'verify_evidence', error: coldProofError })));
    await recovery;
    expect(recoveryCopy(f)).not.toMatch(/could not verify how|cancel staged restore/i);
    expect(document.getElementById('btn-staged-restore-cancel').disabled).toBe(true);
    expect(f.ports.fetch.mock.calls.every(([, opts]) => !opts.method || opts.method === 'GET')).toBe(true);
    expect(JSON.parse(window.localStorage.getItem(pointerKey))).toEqual(savedPointer());
  });

  it.each([
    { job_id: 'other-job', recovery_required: true },
    { job_id: 'restore-2', recovery_required: 'true' },
    { job_id: 'restore-2', recovery_required: false }
  ])('does not trust an unverified initial conflict signal %#', async signal => {
    const f = fixture(); await stage(f, dormantPreview());
    f.ports.fetch.mockResolvedValueOnce(response({ code: 'RESTORE_CONFLICT', error: privateMessage, ...signal }, false));
    await f.controller.apply();
    expect(f.ports.fetch).toHaveBeenCalledTimes(3);
    expect(recoveryCopy(f)).not.toMatch(/cancel staged restore/i);
    expect(recoveryCopy(f)).not.toContain(privateMessage);
    expect(f.ports.fetch.mock.calls.filter(([url]) => url.endsWith('/abort'))).toHaveLength(0);
  });

  it.each(['overwrite', 'keeper_continuity'])('does not apply additive selective conflict guidance to %s', async scope => {
    const f = fixture();
    const selected = scope === 'keeper_continuity'
      ? { archive_scope: 'keeper_continuity', event_count: 2, additions: 1, no_ops: 1, conflicting_ids: [] }
      : dormantPreview();
    await stage(f, selected);
    document.getElementById('restore-mode').value = scope === 'overwrite' ? 'overwrite' : 'additive';
    f.ports.fetch.mockResolvedValueOnce(response({ code: 'RESTORE_CONFLICT', job_id: 'restore-2',
      recovery_required: true, error: privateMessage }, false));
    await f.controller.apply();
    expect(f.ports.fetch).toHaveBeenCalledTimes(3);
    expect(recoveryCopy(f)).not.toMatch(/cancel staged restore/i);
    expect(document.body.textContent).not.toContain(privateMessage);
    expect(f.ports.fetch.mock.calls.filter(([url]) => url.endsWith('/abort'))).toHaveLength(0);
  });

  it.each([
    { id: 'other-job' },
    { sha256: 'b'.repeat(64) },
    { restore_scope: 'keeper_continuity' },
    { mode: 'overwrite' },
    { mode: undefined },
    { recovery_required: 'true' },
    { protected_scope: 'wrong_scope' },
    { completion_pending: true }
  ])('does not infer conflict-specific guidance from unverified or non-target status %#', async changes => {
    const f = fixture(); await stage(f, dormantPreview());
    f.ports.fetch.mockResolvedValueOnce(response(conflictStatus(changes)));
    await f.controller.refresh();
    expect(f.ports.fetch).toHaveBeenCalledTimes(3);
    expect(recoveryCopy(f)).not.toMatch(/cancel staged restore/i);
    expect(recoveryCopy(f)).not.toContain(privateMessage);
    expect(f.ports.fetch.mock.calls.filter(([url]) => url.endsWith('/abort'))).toHaveLength(0);
  });

  it('persists only the id/hash and recovers preview through the real status and preview ports', async () => {
    const f = fixture(); await stage(f);
    const saved = JSON.parse(window.localStorage.getItem('terrarium_selective_restore_job_v2'));
    expect(saved).toEqual({ id: 'restore-2', sha256: hash });
    f.controller.reset(); f.ports.fetch.mockResolvedValueOnce(response(job())).mockResolvedValueOnce(response(job({ preview }))); await f.controller.recover();
    expect(f.controller.model.preview).toBeNull(); expect(f.apply.disabled).toBe(true);
    await f.controller.preview();
    expect(f.controller.model.preview).toEqual(preview); expect(f.apply.disabled).toBe(false);
  });
  it.each(['applying', 'aborting', 'applied', 'aborted'])('does not offer a duplicate apply for recovered %s', async status => {
    const f = fixture(); await stage(f); f.ports.fetch.mockResolvedValueOnce(response(job({ status }))); await f.controller.refresh();
    expect(f.apply.disabled).toBe(true); expect(f.ports.fetch).toHaveBeenCalledTimes(3);
    expect(f.controller.active()).toBe(!['applied', 'aborted'].includes(status));
  });
  it.each(['RESTORE_DISK_FULL', 'RESTORE_CONFLICT'])('offers ordinary Resume with original mode for %s without typed guidance', async code => {
    const f = fixture(); await stage(f);
    f.ports.fetch.mockResolvedValueOnce(response(job({ status: 'interrupted', mode: 'overwrite', restore_scope: 'selective',
      recovery_required: true, error: { code, message: privateMessage } }))).mockResolvedValueOnce(response(job({ preview, status: 'interrupted' }))); await f.controller.refresh();
    expect(f.apply.textContent).toBe('Resume restore'); expect(f.output.textContent).toContain('does not roll them back'); expect(f.apply.disabled).toBe(true);
    expect(recoveryCopy(f)).not.toMatch(/cancel staged restore|could not verify how/i);
    expect(document.body.textContent).not.toContain(privateMessage);
    await f.controller.preview();
    expect(f.apply.disabled).toBe(false); expect(f.output.textContent).toContain('does not roll them back');
    expect(document.getElementById('restore-mode').value).toBe('overwrite'); expect(document.getElementById('restore-mode').disabled).toBe(true);
    f.ports.fetch.mockResolvedValueOnce(response({ files_written: [] })); await f.controller.apply(); expect(f.ports.showConfirmDialog).toHaveBeenCalledWith(expect.objectContaining({ title: 'Resume this restore?' }));
  });
  it('retains dormant notice and SHA-bound Resume after an interrupted sensor restore without re-uploading', async () => {
    const f = fixture(); const stagedPreview = dormantPreview();
    window.localStorage.setItem(pointerKey, JSON.stringify(savedPointer('overwrite')));
    f.ports.fetch.mockResolvedValueOnce(response(conflictStatus({ mode: 'overwrite', recovery_guidance: 'review_to_resume', error: coldProofError })))
      .mockResolvedValueOnce(response(conflictStatus({ preview: stagedPreview, mode: 'overwrite', recovery_guidance: 'review_to_resume', error: coldProofError }))); await f.controller.recover();
    expect(f.ports.fetch).toHaveBeenCalledOnce();
    expect(f.apply.textContent).toBe('Resume restore'); expect(f.apply.disabled).toBe(true);
    expect(document.getElementById('btn-restore-dry-run').disabled).toBe(false);
    expect(document.getElementById('restore-mode').value).toBe('overwrite');
    expect(document.getElementById('restore-mode').disabled).toBe(true);
    expect(document.body.textContent).not.toContain(privateMessage);
    await f.controller.preview(); expect(f.apply.disabled).toBe(false);
    expect(f.output.textContent).toContain('Canonical sensor history · dormant copy');
    expect(f.output.textContent).toContain('does not roll them back');
    f.ports.fetch.mockResolvedValueOnce(response({ files_written: [], preview: stagedPreview })); await f.controller.apply();
    expect(f.ports.showConfirmDialog).toHaveBeenCalledWith(expect.objectContaining({ title: 'Resume this restore?' }));
    expect(JSON.parse(f.ports.fetch.mock.calls.at(-1)[1].body)).toEqual({ sha256: hash, mode: 'overwrite' });
    expect(f.ports.fetch.mock.calls.map(([url]) => url)).toEqual(['/api/backup/restore/jobs/restore-2',
      '/api/backup/restore/jobs/restore-2/preview', '/api/backup/restore/jobs/restore-2/apply']);
  });
  it('keeps dormant counts and Finish available when terminal persistence is pending', async () => {
    const f = fixture(); const stagedPreview = dormantPreview(); await stage(f, stagedPreview);
    f.ports.fetch.mockResolvedValueOnce(response({ success: true, job_id: job().id, mode: 'additive', files_written: [], persistence_warning: { code: 'RESTORE_APPLY_PERSIST_FAILED' } })); await f.controller.apply();
    expect(f.apply.textContent).toBe('Finish restore'); expect(f.apply.disabled).toBe(false);
    expect(f.output.textContent).toContain('Historical sensor events: 12,345. Logical series: 8.');
    expect(f.output.textContent).toContain('Care entries remain paused');
    f.ports.fetch.mockResolvedValueOnce(response({ success: true, job_id: job().id, mode: 'additive', files_written: [], preview: stagedPreview })); await f.controller.apply();
    expect(f.ports.showConfirmDialog).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'Finish this restore?', message: expect.stringContaining('does not overwrite or activate live sensor history') }));
    expect(JSON.parse(f.ports.fetch.mock.calls.at(-1)[1].body)).toEqual({ sha256: hash, mode: 'additive', completion_only: true });
    expect(f.ports.fetch.mock.calls.filter(([, init]) => init?.body instanceof FormData)).toHaveLength(1);
  });
  it('preserves a failed apply as a recovery state, with retry and no fabricated success', async () => {
    const f = fixture(); await stage(f); f.ports.fetch.mockResolvedValueOnce(response({ error: 'Disk full', code: 'RESTORE_DISK_FULL' }, false)); await f.controller.apply();
    expect(f.output.textContent).toContain('Earlier files may already'); expect(f.apply.disabled).toBe(true); expect(f.ports.onApplied).not.toHaveBeenCalled();
    f.ports.fetch.mockResolvedValueOnce(response({ error: 'Status offline' }, false)); await f.controller.refresh(); expect(f.output.textContent).toContain('Refresh status to retry');
  });
  it.each(['lost', 'unreadable'])('disables cancellation after %s apply until status is refreshed', async failure => {
    const f = fixture(); await stage(f);
    if (failure === 'lost') f.ports.fetch.mockRejectedValueOnce(new Error('network'));
    else f.ports.fetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => { throw new Error('invalid'); } });
    await f.controller.apply();
    const cancel = document.getElementById('btn-staged-restore-cancel');
    expect(cancel.disabled).toBe(true);
    expect(window.localStorage.getItem(pointerKey)).not.toBeNull();
    f.ports.fetch.mockResolvedValueOnce(response(job({ status: 'interrupted', mode: 'additive' })));
    await f.controller.refresh();
    expect(cancel.disabled).toBe(false);
  });
  it('rejects a mismatched recovery hash and failed preview response', async () => {
    const f = fixture(); await stage(f); f.ports.fetch.mockResolvedValueOnce(response(job({ sha256: 'b'.repeat(64) }))); await f.controller.refresh();
    expect(f.output.textContent).toContain('no longer matches'); expect(f.apply.disabled).toBe(true);
    f.ports.fetch.mockResolvedValueOnce(response(job())).mockResolvedValueOnce(response(job({ sha256: 'c'.repeat(64), preview }))); await f.controller.refresh();
    await f.controller.preview();
    expect(f.output.textContent).toContain('does not match the uploaded archive');
  });
  it('clears an authoritatively expired job instead of trapping the next upload', async () => {
    const f = fixture();
    const denied = vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => { throw new Error('unavailable'); });
    await stage(f);
    f.ports.fetch.mockResolvedValueOnce(response({ code: 'RESTORE_JOB_NOT_FOUND', error: 'Gone' }, false, 404));
    await f.controller.refresh();
    denied.mockRestore();
    expect(f.controller.active()).toBe(false); expect(f.output.textContent).toContain('expired'); expect(window.localStorage.length).toBe(0);
  });
  it('keeps a shared preview on a missing-job code with HTTP 409', async () => {
    const f = fixture(); await stage(f);
    const raw = window.localStorage.getItem(pointerKey);
    expect(raw).not.toBeNull();
    f.ports.fetch.mockResolvedValueOnce(response({ code: 'RESTORE_JOB_NOT_FOUND', error: 'Gone' }, false, 409));
    await f.controller.refresh();
    expect(f.controller.active()).toBe(true);
    expect(f.input.disabled).toBe(true);
    expect(window.localStorage.getItem(pointerKey)).toBe(raw);
    expect(f.ports.onApplied).not.toHaveBeenCalled();
    expect(f.ports.fetch).toHaveBeenCalledTimes(3);
  });
  it('makes cancellation explicit, does not pretend to roll back, and permits a new selection', async () => {
    const f = fixture(); await stage(f); f.ports.showConfirmDialog.mockResolvedValueOnce(false); await f.controller.cancel(); expect(f.ports.fetch).toHaveBeenCalledTimes(2);
    f.ports.fetch.mockResolvedValueOnce(response({ status: 'aborted' }))
      .mockResolvedValueOnce(response(job({ status: 'aborted', mode: null, files_written_count: 0, live_writes_performed: false })));
    await f.controller.cancel();
    expect(f.ports.onApplied).not.toHaveBeenCalled();
    expect(f.output.textContent).toContain('Already-restored files remain'); expect(f.controller.active()).toBe(false); expect(window.localStorage.length).toBe(0);
  });
  it('retains recovery on cancellation error and incomplete cancellation', async () => {
    const f = fixture(); await stage(f); f.ports.fetch.mockResolvedValueOnce(response({ error: 'Locked' }, false)); await f.controller.cancel();
    const first = f.output.textContent;
    expect(f.controller.active()).toBe(true);
    await f.controller.cancel();
    expect(f.ports.fetch).toHaveBeenCalledTimes(3);
    expect(f.apply.disabled).toBe(true);
    f.ports.fetch.mockResolvedValueOnce(response(job()));
    await f.controller.refresh();
    expect(f.apply.disabled).toBe(true);
    f.ports.fetch.mockResolvedValueOnce(response({ status: 'interrupted' }));
    await f.controller.cancel();
    expect(f.ports.fetch.mock.calls.slice(2).map(([, options]) => options.method || 'GET')).toEqual(['POST', 'GET', 'POST']);
    expect([first, f.output.textContent]).toEqual(Array(2).fill('Cancellation could not be confirmed.'));
  });
  it.each(['offline', 'wrong archive', 'malformed', 'unavailable', 'missing'])(
    'keeps editing paused after an acknowledged Cancel with a delayed %s read', async failure => {
      const f = fixture();
      await stage(f);
      const editor = document.createElement('form');
      editor.id = 'baseline-form';
      document.body.append(editor);
      const read = Promise.withResolvers();
      const settled = job({ status: 'aborted', mode: 'overwrite', files_written_count: 1 });
      f.ports.fetch.mockClear().mockResolvedValueOnce(response({ id: settled.id, status: 'aborted' }))
        .mockReturnValueOnce(read.promise).mockResolvedValueOnce(response(settled));
      const cancel = f.controller.cancel();
      await vi.waitFor(() => expect(f.ports.fetch).toHaveBeenCalledTimes(2));
      expect(editor.hasAttribute('inert')).toBe(true);
      expect(f.apply.disabled).toBe(true);
      expect(f.ports.onApplied).not.toHaveBeenCalled();
      if (failure === 'offline') read.reject(new Error(privateMessage));
      else if (failure === 'wrong archive') read.resolve(response({ ...settled, sha256: 'b'.repeat(64) }));
      else if (failure === 'malformed') read.resolve(response(null));
      else if (failure === 'missing') read.resolve(response({ code: 'RESTORE_JOB_NOT_FOUND' }, false, 404));
      else read.resolve(response({ code: 'RESTORE_JOB_ALREADY_APPLIED', error: privateMessage }, false));
      await cancel;
      const feedback = recoveryCopy(f);
      expect(editor.hasAttribute('inert')).toBe(true);
      expect(document.getElementById('btn-staged-restore-cancel').disabled).toBe(true);
      await f.controller.refresh();
      expect(f.ports.fetch.mock.calls.map(([, options]) => options.method || 'GET')).toEqual(['POST', 'GET', 'GET']);
      expect(f.ports.onApplied).toHaveBeenCalledOnce();
      expect(editor.hasAttribute('inert')).toBe(false);
      expect(f.output.textContent).toContain('Already-restored files remain in place.');
      expect(feedback).toContain(failure === 'missing' ? 'Restore outcome unknown.' : 'Cancellation could not be confirmed.');
      expect(feedback.match(/Refresh restore status/g)).toHaveLength(1);
      expect(feedback).not.toMatch(/could not be cancelled|could not be completed|already applied|Refresh status/i);
      expect(feedback).not.toContain(privateMessage);
    });
  it.each(['unreadable', 'wrong job', 'unknown error', 'server error'])(
    'does not infer an Abort refusal from %s', async failure => {
      const f = fixture();
      await stage(f);
      const replies = {
        unreadable: { ok: true, status: 200, json: async () => { throw new Error(privateMessage); } },
        'wrong job': response({ id: 'other', status: 'aborted' }),
        'unknown error': response({ code: 'UNKNOWN', error: privateMessage }, false),
        'server error': response({ code: 'RESTORE_APPLY_FAILED', error: privateMessage }, false, 503)
      };
      f.ports.fetch.mockClear().mockResolvedValueOnce(replies[failure]);
      await f.controller.cancel();
      expect(f.ports.fetch).toHaveBeenCalledOnce();
      expect(f.apply.disabled).toBe(true);
      expect(f.output.textContent).toBe('Cancellation could not be confirmed.');
      expect(recoveryCopy(f)).toContain('Refresh restore status');
    });
  it('marks completion unverified on 409 RESTORE_JOB_NOT_APPLIED and refreshes into Review to prepare resume', async () => {
    const f = fixture(); await stage(f);
    f.ports.fetch.mockResolvedValueOnce(response({ success: true, job_id: job().id, mode: 'additive', files_written: [], persistence_warning: { code: 'RESTORE_APPLY_PERSIST_FAILED' } }));
    await f.controller.apply();
    expect(f.apply.textContent).toBe('Finish restore'); expect(f.apply.disabled).toBe(false);
    f.ports.fetch.mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({ code: 'RESTORE_JOB_NOT_APPLIED', error: 'Not applied' }) });
    await f.controller.apply();
    expect(f.apply.disabled).toBe(true);
    expect(f.output.textContent).toContain('no longer awaiting completion only');
    expect(document.getElementById('staged-restore-recovery').textContent).toContain('could not be verified');
    expect(window.localStorage.getItem('terrarium_selective_restore_job_v2')).not.toBeNull();
    f.ports.fetch.mockResolvedValueOnce(response(job({ status: 'interrupted', mode: 'additive' })));
    await f.controller.refresh();
    expect(document.getElementById('btn-restore-dry-run').textContent).toBe('Review to prepare resume');
    expect(document.getElementById('btn-restore-dry-run').disabled).toBe(false);
  });
  it('ignores corrupt browser pointers and rebinds one listener set with abort cleanup', async () => {
    const f = fixture(); window.localStorage.setItem('terrarium_selective_restore_job_v2', '{bad'); await f.controller.recover(); expect(f.ports.fetch).not.toHaveBeenCalled();
    const second = createStagedRestoreController(f.ctx, f.ports); const abort = new AbortController(); dispose = second.bind({ signal: abort.signal });
    f.ports.fetch.mockResolvedValueOnce(response(job())).mockResolvedValueOnce(response(job({ preview }))); document.getElementById('btn-restore-dry-run').click();
    await vi.waitFor(() => expect(second.model.preview).toEqual(preview)); expect(f.ports.fetch).toHaveBeenCalledTimes(2);
    abort.abort(); expect(second.model.job).toBeNull(); await second.preview(); expect(f.ports.fetch).toHaveBeenCalledTimes(2);
  });
});
