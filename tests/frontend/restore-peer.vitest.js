import fs from 'node:fs';
import { webcrypto } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { createOnboardingRestoreController } from '../../public/app/features/backup-restore/onboarding-restore.js';
import { createStagedRestoreController } from '../../public/app/features/backup-restore/staged-restore.js';
import { SELECTIVE_RESTORE_STORAGE_KEY as key } from '../../public/app/features/backup-restore/restore-session.js';

const html = fs.readFileSync('public/html/14-tab-settings-data-protection-support-manage.html', 'utf8');
const job = { id: '12345678-1234-4123-8123-123456789abc', sha256: 'a'.repeat(64) };
const pending = { ...job, mode: 'overwrite', completion_pending: true };
const interrupted = { ...job, status: 'interrupted', mode: 'overwrite', restore_scope: 'selective',
  recovery_required: true, recovery_guidance: 'review_to_resume' };
const preview = { archive_scope: 'selective', checksum_verified: true,
  selection: { terrariums: ['fern'], categories: ['core'] }, categories: [{ id: 'core', status: 'included' }],
  files: [{ path: 'notes/fern/config.json', action: 'write' }], terrariums: [{ id: 'fern', name: 'Fern', action: 'create' }] };
const saved = () => JSON.parse(localStorage.getItem(key));
const response = (body, status = 200) => ({ status, ok: status === 200, json: async () => body });
const missing = () => response({ code: 'RESTORE_JOB_NOT_FOUND' }, 404);
const clean = mode => response({ success: true, job_id: job.id, mode, files_written: [] });
const dispose = [];
afterEach(() => {
  while (dispose.length) dispose.pop()();
  vi.restoreAllMocks();
  localStorage.clear();
  document.body.replaceChildren();
});

// Each tab has its own controls and requests. Only the production controllers
// write the shared pointer. A peer write can be visible before its storage event.
function tab(firstRun, archive = job, mount = document.createElement('section'), win = window, userId = 'fixture') {
  document.body.append(mount);
  const status = vi.fn(async () => response({ ...archive, status: 'previewed' }));
  const apply = vi.fn(async body => clean(body.mode));
  const abort = vi.fn(async () => response({ id: archive.id, status: 'aborted' }));
  const review = vi.fn(async () => response({ ...archive, status: 'previewed', preview }));
  const ports = {
    window: win, document, mount, onBack: vi.fn(), onBusyChange: vi.fn(), onComplete: vi.fn(),
    fetch: vi.fn(async (url, options) => {
      if (url.endsWith('/keys/status')) return response({ enabled: false });
      if (url.endsWith('/keys/confirm')) return response({ code: 'BACKUP_KEY_CONFIRM_UNAVAILABLE' }, 503);
      if (url.endsWith('/jobs')) return response({ ...archive, status: 'uploaded' });
      if (url.endsWith('/preview')) return review();
      if (url.endsWith('/apply')) return apply(JSON.parse(options.body));
      if (url.endsWith('/abort')) return abort();
      if (url.endsWith(`/${archive.id}`)) return status();
      throw new Error(`Unexpected route ${url}`);
    }),
    currentRole: () => 'owner', isExperimentalEnabled: () => true, isRecoveryAllowed: () => true,
    showToast: vi.fn(), showConfirmDialog: vi.fn(async () => true), anySettingsFormDirty: vi.fn(() => false),
    confirmDiscardSettingsChanges: vi.fn(async () => true), onApplied: vi.fn(async () => true),
    adoptProtectedJob: vi.fn(), isProtectedActive: () => false, syncExport: vi.fn(),
    getManagedRestoreSelections: () => [], confirmRestoreMaterial: vi.fn(), cancelRestoreMaterial: vi.fn(), refreshKeyStatus: vi.fn()
  };
  const ctx = { state: { backupAvailabilityKnown: true, auth: { role: 'owner', userId },
    experimentalFeatures: { features: { blue_whale: true } } } };
  if (!firstRun && !mount.querySelector('#baseline-form')) mount.innerHTML = `${html}<form id="baseline-form"></form><form id="config-form" inert></form>`;
  const controller = firstRun ? createOnboardingRestoreController(ctx, ports) : createStagedRestoreController(ctx, ports);
  if (firstRun) controller.open();
  dispose.push(firstRun ? controller.dispose : controller.bind());
  const control = (ob, settings) => mount.querySelector(`#${firstRun ? `ob-restore-${ob}` : settings}`);
  const file = control('file', 'restore-archive-file');
  const mode = control('mode', 'restore-mode');
  const submit = control('primary', 'btn-restore-apply');
  const cancel = control('cancel', 'btn-staged-restore-cancel');
  const refresh = control('refresh', 'btn-staged-restore-refresh');
  const idle = async () => vi.waitFor(() => expect(firstRun ? controller.isBusy() : ctx.state.dataProtectionBusy).toBeFalsy());
  const choose = () => {
    Object.defineProperty(file, 'files', { configurable: true, value: [new File(['fixture'], 'fixture.zip')] });
    file.dispatchEvent(new Event('change'));
  };
  const stage = async upload => {
    if (upload) choose();
    else await controller.recover();
    control('primary', 'btn-restore-dry-run').click();
    await idle();
    expect(review).toHaveBeenCalledOnce();
    expect(submit.disabled).toBe(false);
    ports.showToast.mockClear();
  };
  return { ports, apply, abort, review, status, mode, submit, cancel, refresh, stage, idle, controller, mount, control, choose };
}

async function publish(peer) {
  peer.mode.value = 'overwrite';
  peer.apply.mockResolvedValueOnce(response({ success: true, job_id: job.id, mode: 'overwrite',
    files_written: [], persistence_warning: { code: 'RESTORE_APPLY_PERSIST_FAILED' } }));
  peer.submit.click();
  await vi.waitFor(() => expect(saved()).toEqual(pending));
  expect(peer.apply).toHaveBeenCalledOnce();
}

async function retry(t) {
  t.status.mockResolvedValueOnce(response({ ...job, mode: 'overwrite', status: 'applied' }));
  expect(t.refresh.hidden).toBe(false);
  t.refresh.click();
  await t.idle();
  expect(t.submit.textContent).toBe('Finish restore');
  expect(t.submit.disabled).toBe(false);
  expect(saved()).toEqual(pending);
  t.submit.click();
  await vi.waitFor(() => expect(saved()).toBeNull());
  expect(t.apply).toHaveBeenLastCalledWith({ sha256: job.sha256, mode: 'overwrite', completion_only: true });
}

function storageWindow() {
  const win = Object.assign(new EventTarget(), { crypto: window.crypto, location: window.location });
  const access = { win, denial: null };
  const store = {
    getItem(name) {
      if (access.denial === 'read') throw new DOMException('Denied', 'SecurityError');
      return localStorage.getItem(name);
    },
    setItem: (...args) => localStorage.setItem(...args),
    removeItem: (...args) => localStorage.removeItem(...args)
  };
  Object.defineProperty(win, 'localStorage', { get() {
    if (access.denial === 'getter') throw new DOMException('Denied', 'SecurityError');
    return store;
  } });
  return access;
}

const ordinary = { ...job, status: 'interrupted', mode: 'overwrite', recovery_required: true };

async function cancelPartial(peer) {
  peer.mode.value = 'overwrite';
  peer.apply.mockRejectedValueOnce(new Error('lost reply'));
  peer.submit.click();
  await vi.waitFor(() => expect(peer.apply).toHaveBeenCalledOnce());
  await peer.idle();
  expect(saved()).toEqual({ ...job, mode: 'overwrite' });
  peer.status.mockResolvedValueOnce(response({ ...ordinary, files_written_count: 1 }));
  peer.refresh.click();
  await peer.idle();
  peer.cancel.click();
  await vi.waitFor(() => expect(peer.abort).toHaveBeenCalledOnce());
  await peer.idle();
  expect(saved()).toBeNull();
}

for (const first of [true, false]) {
  const surface = first ? 'setup' : 'Settings';
  it.each([null, 'getter', 'read'])(`${surface} remembers a missed peer Apply and Cancel across expiry and rebind: %s`, async denial => {
    const access = storageWindow();
    const peer = tab(true);
    await peer.stage(true);
    const t = tab(first, job, document.createElement('section'), access.win);
    await t.stage(false);
    expect(saved()).toEqual(job);
    const stale = Promise.withResolvers();
    t.status.mockReturnValueOnce(stale.promise);
    t.refresh.click();
    expect(t.status).toHaveBeenCalledTimes(2);
    access.denial = denial;
    await cancelPartial(peer);
    stale.resolve(response({ ...job, status: 'previewed', files_written_count: 0 }));
    await t.idle();
    expect(t.submit.disabled || t.submit.hidden).toBe(true);
    expect(t.ports.onApplied).not.toHaveBeenCalled();
    t.status.mockResolvedValueOnce(missing());
    t.refresh.click();
    await t.idle();
    expect(t.refresh.hidden).toBe(false);
    expect(t.mount.textContent).toMatch(/outcome unknown/i);
    expect(t.apply).not.toHaveBeenCalled();
    expect(t.abort).not.toHaveBeenCalled();
    dispose.pop()();
    const next = tab(first, job, t.mount, access.win);
    next.status.mockResolvedValueOnce(missing());
    await next.controller.recover();
    expect(next.status).toHaveBeenCalledOnce();
    expect(next.mount.textContent).toMatch(/outcome unknown/i);
    expect(next.apply).not.toHaveBeenCalled();
    expect(next.ports.onComplete).not.toHaveBeenCalled();
    expect(saved()).toBeNull();
    access.denial = null;
    localStorage.setItem(key, JSON.stringify(pending));
    access.win.dispatchEvent(new Event('storage'));
    await retry(next);
  });

  it(`${surface} expires a never-shared preview with storage unavailable from the start`, async () => {
    const access = storageWindow();
    access.denial = 'getter';
    const t = tab(first, job, document.createElement('section'), access.win);
    await t.stage(true);
    expect(saved()).toBeNull();
    t.status.mockResolvedValueOnce(missing());
    t.refresh.click();
    await t.idle();
    expect(t.control('file', 'restore-archive-file').disabled).toBe(false);
    expect(t.mount.textContent).toContain('expired');
    expect(t.ports.onApplied).not.toHaveBeenCalled();
  });
}

it.each([
  ['count alone', { files_written_count: 1 }],
  ['dispatch before checkpoint', { mode: 'overwrite', files_written_count: 0 }],
  ['peer loss alone', { files_written_count: 0 }]
])('Settings reloads a cancelled restore with %s and retries reads only', async (reason, evidence) => {
  const t = tab(false);
  await t.stage(true);
  if (reason === 'peer loss alone') {
    localStorage.removeItem(key);
    window.dispatchEvent(new Event('storage'));
  }
  const result = { ...job, status: 'aborted', ...evidence };
  t.status.mockResolvedValueOnce(response(result));
  t.ports.onApplied.mockResolvedValueOnce(false);
  await t.controller.refresh();
  expect(t.ports.onApplied).toHaveBeenCalledOnce();
  expect(t.mount.querySelector('#baseline-form').hasAttribute('inert')).toBe(true);
  expect(t.controller.active()).toBe(true);
  const hold = Promise.withResolvers();
  t.ports.onApplied.mockReturnValueOnce(hold.promise);
  const reading = t.controller.refresh();
  expect(t.ports.onApplied).toHaveBeenCalledTimes(2);
  expect(t.mount.querySelector('#baseline-form').hasAttribute('inert')).toBe(true);
  hold.resolve(true);
  await reading;
  expect(t.mount.querySelector('#baseline-form').hasAttribute('inert')).toBe(false);
  expect(t.mount.querySelector('#config-form').hasAttribute('inert')).toBe(true);
  expect(t.status).toHaveBeenCalledOnce();
  expect(t.abort).not.toHaveBeenCalled();
  expect(t.apply).not.toHaveBeenCalled();
  expect(saved()).toBeNull();
});

it('setup distinguishes a peer cancellation with recorded writes from success or an unused ZIP', async () => {
  const t = tab(true);
  await t.stage(true);
  localStorage.removeItem(key);
  window.dispatchEvent(new Event('storage'));
  t.status.mockResolvedValueOnce(response({ ...job, status: 'aborted', mode: 'overwrite', files_written_count: 1 }));
  t.refresh.click();
  await t.idle();
  expect(t.mount.querySelector('#ob-restore-error').textContent).toMatch(/earlier files may remain applied/i);
  expect(t.mount.querySelector('.onboarding-restore-complete').hidden).toBe(true);
  expect(t.controller.hasActiveJob()).toBe(false);
  expect(t.mount.querySelector('#ob-restore-back').disabled).toBe(false);
  expect(t.ports.onComplete).not.toHaveBeenCalled();
  expect(t.apply).not.toHaveBeenCalled();
});

it.each(['ordinary', 'evidence'])('Settings checks %s recovery after invalidating a peer dispatch', async kind => {
  const t = tab(false);
  await t.stage(true);
  const dispatched = { ...job, mode: 'overwrite' };
  localStorage.setItem(key, JSON.stringify(dispatched));
  window.dispatchEvent(new Event('storage'));
  const review = t.control('primary', 'btn-restore-dry-run');
  expect(review.disabled).toBe(true);
  t.status.mockResolvedValueOnce(response({ ...ordinary, sha256: 'b'.repeat(64) }));
  await t.controller.refresh();
  expect(review.disabled).toBe(true);
  expect(saved()).toEqual(dispatched);
  if (kind === 'evidence') {
    t.status.mockResolvedValueOnce(response({ ...interrupted, recovery_guidance: 'verify_evidence' }));
    await t.controller.refresh();
    expect(review.disabled).toBe(true);
  } else expect(t.status).toHaveBeenCalledOnce();
  t.status.mockResolvedValueOnce(response(ordinary));
  await t.controller.refresh();
  expect(review.disabled).toBe(kind === 'evidence');
  expect(t.apply).not.toHaveBeenCalled();
  if (kind === 'ordinary') {
    t.review.mockResolvedValueOnce(response({ ...ordinary, preview }));
    review.click();
    await t.idle();
    expect(t.submit.textContent).toMatch(/Resume/);
    t.submit.click();
    await vi.waitFor(() => expect(t.apply).toHaveBeenCalledWith({ sha256: job.sha256, mode: 'overwrite' }));
  } else expect(t.review).toHaveBeenCalledOnce();
});

for (const first of [true, false]) {
  const surface = first ? 'first run' : 'Settings';
  it.each(['getter', 'read'])(`${surface} retires Cancel on lost storage %s and checks the remembered interruption`, async denial => {
    const access = storageWindow();
    localStorage.setItem(key, JSON.stringify({ ...job, mode: 'overwrite' }));
    const t = tab(first, job, document.createElement('section'), access.win);
    t.status.mockResolvedValueOnce(response(ordinary));
    await t.controller.recover();
    const gate = Promise.withResolvers();
    t.ports.showConfirmDialog.mockReturnValueOnce(gate.promise);
    t.cancel.click();
    expect(t.ports.showConfirmDialog).toHaveBeenCalledOnce();
    access.denial = denial;
    localStorage.setItem(key, JSON.stringify(pending));
    gate.resolve(true);
    await Promise.resolve();
    await t.idle();
    expect(t.abort).not.toHaveBeenCalled();
    expect(saved()).toEqual(pending);
    expect(t.cancel.disabled || t.cancel.hidden).toBe(true);
    const review = t.control('primary', 'btn-restore-dry-run');
    expect(review.disabled || review.hidden).toBe(true);
    t.status.mockResolvedValueOnce(response(ordinary));
    t.refresh.click();
    await t.idle();
    expect(t.status).toHaveBeenCalledTimes(2);
    expect(t.cancel.disabled || t.cancel.hidden).toBe(false);
    expect(saved()).toEqual(pending);
    access.denial = null;
    access.win.dispatchEvent(new Event('storage'));
    expect(t.cancel.disabled || t.cancel.hidden).toBe(true);
    expect(t.apply).not.toHaveBeenCalled();
    await retry(t);
  });
  it.each(['status', 'changed mode', 'preview', 'cancel', 'abort reply'])(
    `${surface} retires a delayed %s when another tab dispatches Apply`, async phase => {
      const peer = tab(true);
      await peer.stage(true);
      if (phase === 'changed mode') {
        peer.mode.value = 'additive';
        peer.apply.mockRejectedValueOnce(new Error('lost'));
        peer.submit.click();
        await vi.waitFor(() => expect(saved()).toEqual({ ...job, mode: 'additive' }));
        await peer.idle();
        peer.refresh.click();
        await peer.idle();
        peer.submit.click();
        await peer.idle();
        expect(peer.review).toHaveBeenCalledTimes(2);
      } else expect(peer.apply).not.toHaveBeenCalled();
      const t = tab(first);
      const gate = Promise.withResolvers();
      const read = ['status', 'changed mode'].includes(phase);
      const boundary = read ? t.status : phase === 'preview' ? t.review
        : phase === 'cancel' ? t.ports.showConfirmDialog : t.abort;
      boundary.mockReturnValueOnce(gate.promise);
      if (read) void t.controller.recover();
      else if (phase === 'preview') {
        await t.controller.recover();
        t.control('primary', 'btn-restore-dry-run').click();
      } else {
        await t.stage(false);
        t.cancel.click();
      }
      await vi.waitFor(() => expect(boundary).toHaveBeenCalledOnce());
      peer.mode.value = 'overwrite';
      peer.apply.mockRejectedValueOnce(new Error('lost'));
      peer.submit.click();
      const dispatched = { ...job, mode: 'overwrite' };
      await vi.waitFor(() => expect(saved()).toEqual(dispatched));
      await peer.idle();
      expect(peer.apply).toHaveBeenLastCalledWith({ sha256: job.sha256, mode: 'overwrite' });
      gate.resolve(phase === 'cancel' ? true : phase === 'abort reply'
        ? response({ id: job.id, status: 'aborted' }) : response({ ...job, status: 'previewed', preview }));
      await Promise.resolve();
      await t.idle();
      expect(t.abort).toHaveBeenCalledTimes(Number(phase === 'abort reply'));
      expect(saved()).toEqual(dispatched);
      expect(t.apply).not.toHaveBeenCalled();
      expect(t.ports.onApplied).not.toHaveBeenCalled();
      expect(t.cancel.disabled || t.cancel.hidden).toBe(true);
      if (first) expect(t.mount.querySelector('.onboarding-restore-complete').hidden).toBe(true);
      else expect(t.mount.querySelector('#baseline-form').hasAttribute('inert')).toBe(true);
      t.status.mockResolvedValueOnce(missing());
      t.refresh.click();
      await t.idle();
      expect(saved()).toEqual(dispatched);
      dispose.pop()();
      t.mount.remove();
      const next = tab(first);
      next.status.mockResolvedValueOnce(missing());
      await next.controller.recover();
      expect(next.status).toHaveBeenCalledOnce();
      expect(saved()).toEqual(dispatched);
      expect(next.refresh.hidden).toBe(false);
      expect(next.apply).not.toHaveBeenCalled();
      if (first) expect(next.mount.querySelector('.onboarding-restore-complete').hidden).toBe(true);
      else expect(next.mount.querySelector('#baseline-form').hasAttribute('inert')).toBe(true);
    });

  it.each(['apply', 'cancel', 'review event', 'late apply', 'late abort', 'resume', ...(first ? [] : ['discard', 'hydrate'])])(
    `${surface} protects peer Finish across %s`, async phase => {
      const peer = tab(true);
      await peer.stage(true);
      const t = tab(first);
      if (phase === 'resume') {
        t.status.mockResolvedValueOnce(response(interrupted));
        t.review.mockResolvedValueOnce(response({ ...interrupted, preview }));
      }
      await t.stage(false);
      expect(t.submit.textContent).toMatch(phase === 'resume' ? /Resume/ : /Restore/);
      if (phase !== 'resume') t.mode.value = 'additive';
      const gate = Promise.withResolvers();
      const abort = phase === 'cancel' || phase === 'late abort';
      const boundary = { 'late apply': t.apply, 'late abort': t.abort, discard: t.ports.confirmDiscardSettingsChanges,
        hydrate: t.ports.onApplied }[phase] || t.ports.showConfirmDialog;
      t.ports.anySettingsFormDirty.mockReturnValue(phase === 'discard');
      boundary.mockReturnValueOnce(gate.promise);
      (abort ? t.cancel : t.submit).click();
      await vi.waitFor(() => expect(boundary).toHaveBeenCalledOnce());
      // The earlier review cannot dispatch over a mode saved by the first
      // request. Reconcile it in a fresh tab before publishing peer Finish.
      const publisher = saved().mode ? tab(true) : peer;
      if (publisher !== peer) await publisher.stage(false);
      await publish(publisher);
      if (phase === 'review event') window.dispatchEvent(new Event('storage'));
      const retired = t.ports.showConfirmDialog.mock.calls[0][0].signal?.aborted ?? false;
      gate.resolve(phase === 'late apply' ? clean('additive') : phase === 'late abort' ? response({ status: 'aborted' }) : true);
      await Promise.resolve();
      await t.idle();
      expect(retired).toBe(phase === 'review event');
      expect({ record: saved(), aborts: t.abort.mock.calls.length, applies: t.apply.mock.calls.length }).toEqual({
        record: pending, aborts: Number(phase === 'late abort'), applies: Number(['late apply', 'hydrate'].includes(phase))
      });
      expect(t.ports.onApplied).toHaveBeenCalledTimes(Number(phase === 'hydrate'));
      expect(t.ports.showToast).not.toHaveBeenCalled();
      if (first) expect(t.mount.querySelector('.onboarding-restore-complete').hidden).toBe(true);
      else expect(document.getElementById('baseline-form').hasAttribute('inert')).toBe(true);
      t.ports.anySettingsFormDirty.mockReturnValue(false);
      await retry(t);
      if (first) expect(t.mount.querySelector('.onboarding-restore-complete').hidden).toBe(false);
      else expect(document.getElementById('config-form').hasAttribute('inert')).toBe(true);
    });

  it.each(['material', 'preview reply', ...(first ? ['owner submit'] : [])])(`${surface} revokes stale %s before the storage event`, async phase => {
    const peer = tab(true);
    await peer.stage(true);
    const t = tab(first);
    await t.controller.recover();
    const gate = Promise.withResolvers();
    if (phase !== 'preview reply') {
      const original = Object.getOwnPropertyDescriptor(window.crypto, 'subtle');
      Object.defineProperty(window.crypto, 'subtle', { value: webcrypto.subtle, configurable: true });
      dispose.push(() => {
        if (original) Object.defineProperty(window.crypto, 'subtle', original);
        else delete window.crypto.subtle;
      });
      t.mount.querySelector('input[value="recovery-file"]').click();
      const file = t.control('recovery-file', 'restore-recovery-file');
      const read = vi.fn(() => gate.promise);
      Object.defineProperty(file, 'files', { configurable: true, value: [{ size: 2, arrayBuffer: read }] });
      t.control('primary', 'btn-restore-dry-run').click();
      await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    } else {
      t.review.mockReturnValueOnce(gate.promise);
      t.control('primary', 'btn-restore-dry-run').click();
      await vi.waitFor(() => expect(t.review).toHaveBeenCalledOnce());
    }
    const bytes = new TextEncoder().encode('{}').buffer;
    const form = t.mount.querySelector('#ob-restore-owner-confirm');
    if (phase === 'owner submit') {
      gate.resolve(bytes);
      await vi.waitFor(() => expect(form.hidden).toBe(false));
    } else expect(t.review).toHaveBeenCalledTimes(Number(phase === 'preview reply'));
    await publish(peer);
    if (phase === 'owner submit') {
      t.mount.querySelector('#ob-restore-owner-password').value = 'synthetic-input';
      form.querySelector('button[type="submit"]').click();
    } else gate.resolve(phase === 'material' ? bytes : response({ ...job, status: 'previewed', preview }));
    if (first) {
      await vi.waitFor(() => expect(!t.controller.isBusy() || !form.hidden).toBe(true));
      expect(t.ports.fetch.mock.calls.map(([url]) => url)).not.toContain('/api/backup/keys/confirm');
      expect(form.hidden).toBe(true);
    } else await vi.waitFor(() => expect(t.control('refresh', 'btn-staged-restore-refresh').disabled).toBe(false));
    await t.idle();
    expect(t.ports.confirmRestoreMaterial).not.toHaveBeenCalled();
    expect(t.ports.showToast).not.toHaveBeenCalled();
    expect(saved()).toEqual(pending);
    await retry(t);
  });

  it(`${surface} permits a freshly reviewed interrupted Resume after restart`, async () => {
    const peer = tab(true);
    await peer.stage(true);
    await publish(peer);
    const t = tab(first);
    t.status.mockResolvedValueOnce(response(interrupted));
    t.review.mockResolvedValueOnce(response({ ...interrupted, preview }));
    await t.stage(false);
    expect(t.submit.textContent).toMatch(/Resume/);
    expect(saved()).toEqual(pending);
    t.submit.click();
    await vi.waitFor(() => expect(saved()).toBeNull());
    expect(t.apply).toHaveBeenCalledWith({ sha256: job.sha256, mode: 'overwrite' });
  });

  it.each(['apply', 'cancel'])(`${surface} allows current %s`, async action => {
    const t = tab(first);
    await t.stage(true);
    t.mode.value = 'overwrite';
    (action === 'apply' ? t.submit : t.cancel).click();
    await vi.waitFor(() => expect(saved()).toBeNull());
    expect(t.abort).toHaveBeenCalledTimes(Number(action === 'cancel'));
    if (action === 'apply') expect(t.apply).toHaveBeenCalledWith({ sha256: job.sha256, mode: 'overwrite' });
    else expect(t.apply).not.toHaveBeenCalled();
  });

  it.each(['miss', 'malformed', 'interrupted', 'no mode'])(`${surface} retains peer marker during %s status`, async reason => {
    const peer = tab(true);
    await peer.stage(true);
    const t = tab(first);
    const gate = Promise.withResolvers();
    t.status.mockReturnValueOnce(gate.promise);
    const reading = t.controller.recover();
    expect(t.status).toHaveBeenCalledOnce();
    await publish(peer);
    gate.resolve(reason === 'miss' ? missing() : response(reason === 'interrupted' ? interrupted :
      { ...job, status: 'applied', ...(reason === 'no mode' ? {} : { mode: 'overwrite', completion_pending: 'false' }) }));
    await reading;
    expect(saved()).toEqual(pending);
    expect(t.apply).not.toHaveBeenCalled();
    expect(t.ports.onApplied).not.toHaveBeenCalled();
    expect(t.submit.disabled || t.submit.hidden || t.submit.textContent.includes('Review')).toBe(true);
    await retry(t);
  });

  it(`${surface} retains an uncertain dispatch on a delayed miss`, async () => {
    const peer = tab(true);
    await peer.stage(true);
    const t = tab(first);
    const gate = Promise.withResolvers();
    t.status.mockReturnValueOnce(gate.promise);
    const reading = t.controller.recover();
    peer.mode.value = 'overwrite';
    peer.apply.mockRejectedValueOnce(new Error('lost'));
    peer.submit.click();
    await vi.waitFor(() => expect(peer.apply).toHaveBeenCalledOnce());
    gate.resolve(missing());
    await reading;
    expect(saved()).toEqual({ ...job, mode: 'overwrite' });
    expect(t.refresh.hidden).toBe(false);
    expect(t.apply).not.toHaveBeenCalled();
  });

  it(`${surface} stops a delayed upload before previewing over another job`, async () => {
    const t = tab(first);
    t.choose();
    const gate = Promise.withResolvers();
    t.ports.fetch.mockReturnValueOnce(gate.promise);
    t.control('primary', 'btn-restore-dry-run').click();
    const next = { ...job, id: 'newer' };
    await tab(true, next).stage(true);
    gate.resolve(response({ ...job, status: 'uploaded' }));
    await t.idle();
    expect(t.review).not.toHaveBeenCalled();
    expect(t.ports.showToast).not.toHaveBeenCalled();
    expect(saved()).toEqual(next);
  });

  it.each(['cancel', 'apply'])(`${surface} revokes %s if the peer has just retired the pointer`, async action => {
    const peer = tab(true);
    await peer.stage(true);
    const t = tab(first);
    await t.stage(false);
    const gate = Promise.withResolvers();
    t.ports.showConfirmDialog.mockReturnValueOnce(gate.promise);
    (action === 'cancel' ? t.cancel : t.submit).click();
    expect(t.ports.showConfirmDialog).toHaveBeenCalledOnce();
    peer.submit.click();
    await vi.waitFor(() => expect(saved()).toBeNull());
    expect(peer.apply).toHaveBeenCalledOnce();
    gate.resolve(true);
    await Promise.resolve();
    await t.idle();
    expect(t.apply).not.toHaveBeenCalled();
    expect(t.abort).not.toHaveBeenCalled();
    expect(t.ports.showToast).not.toHaveBeenCalled();
    expect(saved()).toBeNull();
    t.status.mockResolvedValueOnce(response({ ...job, status: 'applied', mode: 'additive' }));
    t.refresh.click();
    await t.idle();
    expect(t.status).toHaveBeenCalledTimes(2);
    expect(saved()).toBeNull();
  });
}

it.each(['before preview', 'after dispatch'])('first run keeps Finish in memory when storage throws %s', async phase => {
  let denied = phase === 'before preview';
  const win = Object.assign(new EventTarget(), { crypto: window.crypto });
  Object.defineProperty(win, 'localStorage', { get() {
    if (denied) throw new DOMException('Storage denied', 'SecurityError');
    return window.localStorage;
  } });
  const t = tab(true, job, document.createElement('section'), win);
  await t.controller.recover();
  await t.stage(true);
  t.mode.value = 'overwrite';
  const gate = Promise.withResolvers();
  t.apply.mockReturnValueOnce(gate.promise);
  t.submit.click();
  await vi.waitFor(() => expect(t.apply).toHaveBeenCalledOnce());
  expect(saved()).toEqual(denied ? null : { ...job, mode: 'overwrite' });
  denied = true;
  gate.resolve(response({ success: true, job_id: job.id, mode: 'overwrite', files_written: [],
    persistence_warning: { code: 'RESTORE_APPLY_PERSIST_FAILED' } }));
  await t.idle();
  t.status.mockResolvedValueOnce(missing());
  t.refresh.click();
  await t.idle();
  expect(t.mount.textContent).toContain('Finish restore still needs completion evidence');
  t.status.mockResolvedValueOnce(response({ ...job, mode: 'overwrite', status: 'applied' }));
  t.refresh.click();
  await t.idle();
  expect(t.submit.textContent).toBe('Finish restore');
  t.submit.click();
  await vi.waitFor(() => expect(t.mount.querySelector('.onboarding-restore-complete').hidden).toBe(false));
  expect(t.apply.mock.calls.map(([body]) => body)).toEqual([
    { sha256: job.sha256, mode: 'overwrite' }, { sha256: job.sha256, mode: 'overwrite', completion_only: true }
  ]);
});

it.each(['denied', 'writable'])('first run rebinds pending Finish with %s storage and forgets it after completion', async kind => {
  const access = storageWindow();
  access.denial = kind === 'denied' ? 'getter' : null;
  const t = tab(true, job, document.createElement('section'), access.win);
  await t.stage(true);
  t.mode.value = 'overwrite';
  t.apply.mockResolvedValueOnce(response({ success: true, job_id: job.id, mode: 'overwrite',
    files_written: [], persistence_warning: { code: 'RESTORE_APPLY_PERSIST_FAILED' } }));
  t.submit.click();
  await vi.waitFor(() => expect(t.submit.textContent).toBe('Finish restore'));
  await t.idle();
  expect(t.apply).toHaveBeenCalledOnce();
  expect(saved()).toEqual(kind === 'denied' ? null : pending);
  t.controller.dispose();
  const next = tab(true, job, t.mount, access.win);
  next.status.mockResolvedValueOnce(missing());
  await next.controller.recover();
  expect(next.status).toHaveBeenCalledOnce();
  expect(next.mount.textContent).toContain('Finish restore still needs completion evidence');
  expect(next.apply).not.toHaveBeenCalled();
  expect(next.cancel.hidden || next.cancel.disabled).toBe(true);
  next.status.mockResolvedValueOnce(response({ ...job, mode: 'overwrite', status: 'applied' }));
  next.refresh.click();
  await next.idle();
  expect(next.submit.textContent).toBe('Finish restore');
  next.submit.click();
  await vi.waitFor(() => expect(next.apply).toHaveBeenCalledOnce());
  await next.idle();
  expect(next.apply.mock.calls).toEqual([[{ sha256: job.sha256, mode: 'overwrite', completion_only: true }]]);
  expect(next.review).not.toHaveBeenCalled();
  expect(next.mount.querySelector('.onboarding-restore-complete').hidden).toBe(false);
  const cleared = tab(true, job, t.mount, access.win);
  await cleared.controller.recover();
  expect(cleared.status).not.toHaveBeenCalled();
  expect(cleared.controller.hasActiveJob()).toBe(false);
});

it.each(['actor', 'archive'])('first run cannot transfer a pending Finish to another %s', async change => {
  const access = storageWindow();
  const t = tab(true, job, document.createElement('section'), access.win);
  await t.stage(true);
  await publish(t);
  const other = { ...job, id: 'replacement' };
  access.denial = change === 'actor' ? 'getter' : null;
  localStorage.setItem(key, JSON.stringify(other));
  const next = tab(true, other, t.mount, access.win, change === 'actor' ? 'different' : 'fixture');
  await next.controller.recover();
  expect(next.status).toHaveBeenCalledTimes(Number(change === 'archive'));
  expect(next.apply).not.toHaveBeenCalled();
  expect(saved()).toEqual(other);
  expect(next.submit.textContent).not.toBe('Finish restore');
});

it('first run retires an outstanding review when its mount is rebound', async () => {
  const t = tab(true);
  await t.stage(true);
  const gate = Promise.withResolvers();
  t.ports.showConfirmDialog.mockReturnValueOnce(gate.promise);
  t.submit.click();
  const next = tab(true, job, t.mount);
  await next.controller.recover();
  gate.resolve(true);
  await Promise.resolve();
  await t.idle();
  expect(t.apply).not.toHaveBeenCalled();
  expect(t.ports.showToast).not.toHaveBeenCalled();
  expect(saved()).toEqual(job);
  expect(next.refresh.disabled).toBe(false);
});

it.each(['id', 'digest'])('first run refuses stale Cancel after a new %s', async field => {
  const peer = tab(true);
  await peer.stage(true);
  const t = tab(true);
  await t.stage(false);
  const gate = Promise.withResolvers();
  t.ports.showConfirmDialog.mockReturnValueOnce(gate.promise);
  t.cancel.click();
  expect(t.ports.showConfirmDialog).toHaveBeenCalledOnce();
  peer.cancel.click();
  await vi.waitFor(() => expect(saved()).toBeNull());
  const next = field === 'id' ? { ...job, id: 'second' } : { ...job, sha256: 'b'.repeat(64) };
  await tab(true, next).stage(true);
  gate.resolve(true);
  await Promise.resolve();
  await t.idle();
  expect(t.abort).not.toHaveBeenCalled();
  expect(t.ports.showToast).not.toHaveBeenCalled();
  expect(saved()).toEqual(next);
});
