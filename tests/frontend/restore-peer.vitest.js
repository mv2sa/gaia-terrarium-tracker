import fs from 'node:fs';
import { randomUUID, webcrypto } from 'node:crypto';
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
  const status = vi.fn(async () => response(abort.mock.calls.length
    ? { ...archive, status: 'aborted', files_written_count: 0, live_writes_performed: false }
    : { ...archive, status: 'previewed' }));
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
  peer.status.mockResolvedValueOnce(response({ ...job, status: 'aborted', mode: 'overwrite', files_written_count: 1 }));
  peer.cancel.click();
  await vi.waitFor(() => expect(peer.abort).toHaveBeenCalledOnce());
  await peer.idle();
  expect(saved()).toBeNull();
}

// The server publishes before the transport fails. Storage cannot tell another
// tab whether this happened, even if it can still read its own exact pointer.
async function missedDispatch(access, denyWrite, published, initial = 'previewed') {
  const peer = tab(true, job, document.createElement('section'), access.win);
  peer.status.mockResolvedValueOnce(response({ ...job, status: initial, mode: null }));
  await peer.stage(false);
  const before = localStorage.getItem(key);
  const write = vi.spyOn(access.win.localStorage, 'setItem');
  if (denyWrite) write.mockImplementation(() => { throw new DOMException('Full', 'QuotaExceededError'); });
  peer.mode.value = 'overwrite';
  peer.apply.mockImplementationOnce(async body => {
    published.push(body);
    throw new Error('lost reply');
  });
  peer.submit.click();
  await vi.waitFor(() => expect(peer.apply).toHaveBeenCalledOnce());
  await peer.idle();
  expect(write).toHaveBeenCalledWith(key, JSON.stringify({ ...job, mode: 'overwrite' }));
  expect(localStorage.getItem(key)).toBe(before);
  expect(published).toEqual([{ sha256: job.sha256, mode: 'overwrite' }]);
  return peer;
}

const partial = { ...job, status: 'aborted', mode: 'overwrite', files_written_count: 1,
  restore_scope: 'selective', recovery_required: false };

for (const first of [true, false]) {
  const surface = first ? 'Setup' : 'Settings';
  it.each(['already applied', 'lost reply'])(`${surface} retires consent before Abort and reconciles %s by reads only`, async reason => {
    const t = tab(first);
    await t.stage(true);
    const peer = await missedDispatch(storageWindow(), true, []);
    const applied = reason === 'already applied';
    const terminal = { ...partial, status: applied ? 'applied' : 'aborted' };
    const gate = Promise.withResolvers();
    t.abort.mockReturnValueOnce(gate.promise);
    t.cancel.click();
    await vi.waitFor(() => expect(t.abort).toHaveBeenCalledOnce());
    const editor = t.mount.querySelector('#baseline-form');
    const heldAtDispatch = editor?.hasAttribute('inert');
    const retired = first ? t.submit.hidden : t.controller.model.preview === null;
    if (applied) gate.resolve(response({ code: 'RESTORE_JOB_ALREADY_APPLIED', error: 'Applied restores cannot be aborted.' }, 409));
    else gate.reject(new Error('lost after cancellation'));
    await t.idle();
    const resultText = () => t.control('error', 'restore-preview-output').textContent;
    const feedback = [resultText()];
    const recovery = t.mount.querySelector(first ? '.onboarding-restore-recovery-note' : '#staged-restore-recovery');
    const instruction = recovery.hidden ? '' : recovery.textContent;
    const refreshLabel = first ? 'Refresh status' : 'Refresh restore status';
    expect(t.refresh.textContent).toBe(refreshLabel);
    expect(t.refresh.disabled || t.refresh.hidden).toBe(false);
    expect({ heldAtDispatch, retired, blocked: t.submit.disabled || t.submit.hidden, cancel: t.cancel.disabled })
      .toEqual({ heldAtDispatch: first ? undefined : true, retired: true, blocked: true, cancel: true });
    expect(saved()).toEqual(job);
    expect(t.status).not.toHaveBeenCalled();
    t.status.mockResolvedValueOnce(response({ ...terminal, sha256: 'b'.repeat(64) }))
      .mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(response(terminal));
    for (let i = 0; i < 2; i++) {
      t.refresh.click();
      await t.idle();
      feedback.push(resultText());
      expect(t.submit.disabled || t.submit.hidden).toBe(true);
      expect(t.cancel.disabled).toBe(true);
      expect(editor?.hasAttribute('inert')).toBe(first ? undefined : true);
      expect(t.ports.onApplied).not.toHaveBeenCalled();
      expect(saved()).toEqual(job);
    }
    t.refresh.click();
    await t.idle();
    expect(saved()).toBeNull();
    expect(t.ports.onApplied).toHaveBeenCalledTimes(Number(!first));
    expect(editor?.hasAttribute('inert')).toBe(first ? undefined : false);
    expect(t.status).toHaveBeenCalledTimes(3);
    expect(t.review).toHaveBeenCalledOnce();
    expect(t.apply).not.toHaveBeenCalled();
    expect(t.abort).toHaveBeenCalledOnce();
    expect(peer.apply).toHaveBeenCalledOnce();
    expect(t.ports.onComplete).not.toHaveBeenCalled();
    if (first) {
      const complete = t.mount.querySelector('.onboarding-restore-complete');
      expect(complete.hidden).toBe(!applied);
      expect(t.control('error').hidden).toBe(applied);
      const result = applied ? complete : t.control('error');
      expect(result.textContent).toContain(applied ? '1 file restored.' : 'Earlier files may remain applied.');
    } else {
      const result = t.control('', 'restore-preview-output');
      expect(result.textContent).toContain(applied ? 'Restore applied: 1 file(s) written.' : 'Already-restored files remain in place.');
    }
    const expected = applied ? 'This restore is already applied and cannot be aborted.' : 'Cancellation could not be confirmed.';
    expect(feedback[0]).toContain(expected);
    expect(feedback[0]).not.toMatch(/Applied restores cannot|lost after cancellation/);
    expect(instruction).toContain(refreshLabel);
    expect(feedback.filter(text => text.includes(expected))).toHaveLength(applied ? 1 : 3);
    expect(feedback[0]).not.toMatch(applied ? /could not be completed/i : /could not cancel|could not be cancelled|refresh/i);
  });

  it.each(['cold', 'uploaded'])(`${surface} retains a shared %s reference after peer-only review, lost dispatch and expiry`, async phase => {
    localStorage.setItem(key, JSON.stringify(job));
    const t = tab(first);
    if (phase === 'uploaded') {
      t.status.mockResolvedValueOnce(response({ ...job, status: 'uploaded', mode: null }));
      await t.controller.recover();
    }
    const peer = await missedDispatch(storageWindow(), true, [], 'uploaded');
    t.status.mockResolvedValueOnce(missing());
    if (phase === 'cold') await t.controller.recover();
    else {
      t.refresh.click();
      await t.idle();
    }
    expect(saved()).toEqual(job);
    expect(t.control('file', 'restore-archive-file').disabled).toBe(true);
    expect(t.mount.textContent).toMatch(/outcome unknown/i);
    expect(t.mount.querySelector('#baseline-form')?.hasAttribute('inert')).toBe(first ? undefined : true);
    expect(t.ports.onApplied).not.toHaveBeenCalled();
    expect(t.review).not.toHaveBeenCalled();
    expect(t.status).toHaveBeenCalledTimes(phase === 'cold' ? 1 : 2);
    t.status.mockResolvedValueOnce(response(partial));
    t.refresh.click();
    await t.idle();
    expect(saved()).toBeNull();
    expect(t.ports.onApplied).toHaveBeenCalledTimes(Number(!first));
    expect(t.apply).not.toHaveBeenCalled();
    expect(t.abort).not.toHaveBeenCalled();
    expect(peer.apply).toHaveBeenCalledOnce();
  });

  it(`${surface} requires fresh review after Abort conflicts with a running Apply`, async () => {
    const t = tab(first);
    await t.stage(true);
    t.abort.mockResolvedValueOnce(response({ code: 'RESTORE_JOB_ABORT_CONFLICT' }, 409));
    t.cancel.click();
    await vi.waitFor(() => expect(t.abort).toHaveBeenCalledOnce());
    await t.idle();
    expect(t.submit.disabled || t.submit.hidden).toBe(true);
    t.status.mockResolvedValueOnce(response({ ...job, status: 'applying' })).mockResolvedValueOnce(response(interrupted));
    t.refresh.click();
    await t.idle();
    expect(t.cancel.disabled).toBe(true);
    expect(t.control('primary', 'btn-restore-dry-run').hidden || t.control('primary', 'btn-restore-dry-run').disabled).toBe(true);
    t.refresh.click();
    await t.idle();
    expect(t.cancel.disabled).toBe(false);
    expect(t.mode.value).toBe('overwrite');
    t.review.mockResolvedValueOnce(response({ ...interrupted, preview }));
    t.control('primary', 'btn-restore-dry-run').click();
    await t.idle();
    expect(t.submit.textContent).toMatch(/Resume/);
    expect(t.submit.disabled).toBe(false);
    expect(t.abort).toHaveBeenCalledOnce();
    expect(t.apply).not.toHaveBeenCalled();
  });
}

async function peerFinish(t) {
  t.status.mockResolvedValueOnce(response({ ...pending, status: 'applied' }));
  t.refresh.click();
  await t.idle();
  expect(saved()).toEqual(pending);
  expect(t.apply).not.toHaveBeenCalled();
  await retry(t);
  expect(t.apply).toHaveBeenCalledOnce();
}

it.each(['cancel', 'refresh', 'rebind', 'Finish'])('Setup recovers the peer after declining material in a different mode: %s', async phase => {
  const access = storageWindow();
  access.win.crypto = webcrypto;
  let t = tab(true, job, document.createElement('section'), access.win);
  await t.stage(true);
  t.mode.value = 'additive';
  t.mount.querySelector('input[value="recovery-file"]').click();
  Object.defineProperty(t.control('recovery-file'), 'files', {
    value: [{ size: 2, arrayBuffer: async () => new TextEncoder().encode('{}').buffer }]
  });
  t.submit.click();
  const form = t.mount.querySelector('#ob-restore-owner-confirm');
  await vi.waitFor(() => expect(form.hidden).toBe(false));
  form.querySelector('button[type="button"]').click();
  await t.idle();
  expect(t.apply).not.toHaveBeenCalled();
  const selected = { ...job, mode: 'additive' };
  expect(saved()).toEqual(selected);
  const peer = await missedDispatch(storageWindow(), true, []);
  if (phase === 'Finish') return peerFinish(t);
  if (phase === 'rebind') t = tab(true, job, t.mount, access.win);
  t.status.mockResolvedValueOnce(response({ ...partial, recovery_required: true })).mockResolvedValueOnce(response(partial));
  if (phase === 'rebind') await t.controller.recover();
  else (phase === 'cancel' ? t.cancel : t.refresh).click();
  await vi.waitFor(() => expect(t.status).toHaveBeenCalledOnce());
  await t.idle();
  expect(saved()).toEqual(selected);
  expect(t.controller.hasActiveJob()).toBe(true);
  t.refresh.click();
  await t.idle();
  expect(saved()).toBeNull();
  expect(t.controller.hasActiveJob()).toBe(false);
  expect(t.control('back').disabled).toBe(false);
  expect(t.control('error').textContent).toContain('Earlier files may remain applied');
  expect(t.ports.onComplete).not.toHaveBeenCalled();
  expect(t.abort).toHaveBeenCalledTimes(Number(phase === 'cancel'));
  expect(t.apply).not.toHaveBeenCalled();
  expect(peer.apply).toHaveBeenCalledOnce();
});

it.each(['interrupted', 'Finish', 'rebind'])('Setup retains the server-bound mode through a conflicting cancellation: %s', async phase => {
  let t = tab(true);
  const pointer = phase === 'Finish' ? pending : { ...job, mode: 'overwrite' };
  localStorage.setItem(key, JSON.stringify(pointer));
  t.status.mockResolvedValueOnce(response(phase === 'Finish' ? { ...pending, status: 'applied' } : interrupted));
  await t.controller.recover();
  if (phase === 'rebind') t = tab(true, job, t.mount);
  t.status.mockResolvedValueOnce(response({ ...partial, mode: 'additive' }));
  if (phase === 'rebind') await t.controller.recover();
  else t.refresh.click();
  await t.idle();
  expect(saved()).toEqual(pointer);
  expect(t.controller.hasActiveJob()).toBe(true);
  expect(t.cancel.disabled).toBe(true);
  expect(t.ports.onComplete).not.toHaveBeenCalled();
  expect(t.apply).not.toHaveBeenCalled();
});

it.each([true, false])('rechecks an already-applied refusal across rebind and preserves Finish, Setup: %s', async first => {
  const t = tab(first);
  await t.stage(true);
  t.abort.mockResolvedValueOnce(response({ code: 'RESTORE_JOB_ALREADY_APPLIED' }, 409));
  t.cancel.click();
  await vi.waitFor(() => expect(t.abort).toHaveBeenCalledOnce());
  await t.idle();
  dispose.pop()();
  const next = tab(first, job, t.mount);
  next.status.mockResolvedValueOnce(response({ ...job, status: 'previewed' }));
  await next.controller.recover();
  expect(next.cancel.disabled).toBe(true);
  expect(next.submit.hidden || next.submit.disabled).toBe(true);
  expect(saved()).toEqual(job);
  next.status.mockResolvedValueOnce(response({ ...pending, status: 'applied' }));
  next.refresh.click();
  await next.idle();
  expect(saved()).toEqual(pending);
  expect(next.submit.textContent).toBe('Finish restore');
  expect(next.submit.disabled).toBe(false);
  expect(next.ports.onApplied).not.toHaveBeenCalled();
  expect(next.ports.onComplete).not.toHaveBeenCalled();
  expect(next.abort).not.toHaveBeenCalled();
  expect(next.apply).not.toHaveBeenCalled();
  await retry(next);
  expect(next.apply).toHaveBeenCalledOnce();
  expect(t.abort).toHaveBeenCalledOnce();
});

it.each(['same mode', 'failed persistence', 'Finish'])('checks for peer writes after a local material decline: %s', async reason => {
  const local = storageWindow();
  local.win.crypto = webcrypto;
  const t = tab(false, job, document.createElement('section'), local.win);
  await t.stage(true);
  const mode = reason === 'Finish' ? 'additive' : 'overwrite';
  t.mode.value = mode;
  t.mount.querySelector('input[value="recovery-file"]').click();
  Object.defineProperty(t.control('', 'restore-recovery-file'), 'files', {
    value: [{ size: 2, arrayBuffer: async () => new TextEncoder().encode('{}').buffer }]
  });
  t.ports.confirmRestoreMaterial.mockResolvedValueOnce(null);
  await t.controller.apply();
  expect(t.ports.confirmRestoreMaterial).toHaveBeenCalledWith(expect.objectContaining({ phase: 'apply', jobId: job.id }));
  expect(t.apply).not.toHaveBeenCalled();
  const pointer = { ...job, mode };
  expect(saved()).toEqual(pointer);
  const published = [];
  const failed = reason !== 'same mode';
  const peer = await missedDispatch(storageWindow(), failed, published);
  if (reason === 'Finish') return peerFinish(t);
  const aborted = { ...pointer, status: 'aborted', files_written_count: failed ? 0 : published.length };
  t.status.mockResolvedValue(response(aborted));
  if (failed) t.status.mockRejectedValueOnce(new Error('offline'));
  t.ports.onApplied.mockResolvedValueOnce(false);
  await t.controller.cancel();
  expect(t.abort).toHaveBeenCalledOnce();
  expect(t.status).toHaveBeenCalledOnce();
  expect(t.abort.mock.invocationCallOrder[0]).toBeLessThan(t.status.mock.invocationCallOrder[0]);
  const editor = t.mount.querySelector('#baseline-form');
  expect(editor.hasAttribute('inert')).toBe(true);
  expect(saved()).toEqual(pointer);
  expect(t.ports.onApplied).toHaveBeenCalledTimes(Number(!failed));
  if (failed) await t.controller.refresh();
  expect(t.ports.onApplied).toHaveBeenCalledOnce();
  expect(editor.hasAttribute('inert')).toBe(true);
  await t.controller.refresh();
  expect(t.ports.onApplied).toHaveBeenCalledTimes(2);
  expect(editor.hasAttribute('inert')).toBe(false);
  expect(saved()).toBeNull();
  expect(t.abort).toHaveBeenCalledOnce();
  expect(t.apply).not.toHaveBeenCalled();
  expect(peer.apply).toHaveBeenCalledOnce();
});

it.each([true, false])('retries only matching cancellation evidence after a stale reply, Setup: %s', async first => {
  const t = tab(first);
  await t.stage(true);
  const cancelled = { ...job, status: 'aborted', mode: null, files_written_count: 0 };
  t.status.mockResolvedValueOnce(response({ ...cancelled, sha256: 'b'.repeat(64) }))
    .mockResolvedValueOnce(response({ ...job, status: 'previewed' }))
    .mockResolvedValueOnce(response(cancelled));
  t.cancel.click();
  await vi.waitFor(() => expect(t.status).toHaveBeenCalledOnce());
  await t.idle();
  expect(saved()).toEqual(job);
  t.refresh.click();
  await t.idle();
  expect(t.submit.disabled || t.submit.hidden).toBe(true);
  expect(t.cancel.disabled || t.cancel.hidden).toBe(true);
  expect(saved()).toEqual(job);
  t.refresh.click();
  await t.idle();
  expect(saved()).toBeNull();
  expect(t.abort).toHaveBeenCalledOnce();
  expect(t.apply).not.toHaveBeenCalled();
  expect(t.status).toHaveBeenCalledTimes(3);
  expect(t.ports.onApplied).toHaveBeenCalledTimes(Number(!first));
  expect(t.ports.onComplete).not.toHaveBeenCalled();
});

it.each([true, false])('keeps cancellation read-only after unavailable status and rebind, Setup: %s', async first => {
  const archive = { ...job, mode: 'overwrite' };
  const t = tab(first, archive);
  await t.stage(true);
  t.status.mockRejectedValueOnce(new Error('Unavailable'));
  t.cancel.click();
  await vi.waitFor(() => expect(t.status).toHaveBeenCalledOnce());
  await t.idle();
  expect(saved()).toEqual(archive);
  dispose.pop()();
  const next = tab(first, archive, t.mount);
  await next.controller.recover();
  expect(saved()).toEqual(archive);
  next.control('primary', 'btn-restore-dry-run').click();
  next.cancel.click();
  await next.idle();
  expect(next.review).not.toHaveBeenCalled();
  expect(next.abort).not.toHaveBeenCalled();
  expect(next.apply).not.toHaveBeenCalled();
  next.status.mockResolvedValueOnce(response({ ...archive, status: 'aborted', files_written_count: 1 }));
  next.refresh.click();
  await next.idle();
  expect(next.status).toHaveBeenCalledTimes(2);
  expect(next.ports.onApplied).toHaveBeenCalledTimes(Number(!first));
  expect(next.ports.onComplete).not.toHaveBeenCalled();
  expect(saved()).toBeNull();
});

it.each([true, false])('retains a shared preview after invisible peer publication and expiry, Setup: %s', async first => {
  const t = tab(first);
  await t.stage(true);
  const unbind = dispose.at(-1);
  const peer = await missedDispatch(storageWindow(), true, []);
  expect(saved()).toEqual(job);
  t.status.mockResolvedValueOnce(missing());
  t.refresh.click();
  await t.idle();
  expect(t.status).toHaveBeenCalledOnce();
  expect(t.ports.onApplied).not.toHaveBeenCalled();
  expect(saved()).toEqual(job);
  expect(t.mount.textContent).toMatch(/outcome unknown/i);
  expect(t.control('file', 'restore-archive-file').disabled).toBe(true);
  unbind();
  const next = tab(first, job, t.mount);
  next.status.mockResolvedValueOnce(missing());
  await next.controller.recover();
  expect(next.status).toHaveBeenCalledOnce();
  expect(next.mount.textContent).toMatch(/outcome unknown/i);
  expect(next.refresh.hidden).toBe(false);
  expect(next.submit.disabled || next.submit.hidden).toBe(true);
  expect(next.ports.onComplete).not.toHaveBeenCalled();
  expect(next.ports.onApplied).not.toHaveBeenCalled();
  expect(next.apply).not.toHaveBeenCalled();
  expect(next.abort).not.toHaveBeenCalled();
  expect(peer.apply).toHaveBeenCalledOnce();
  expect(saved()).toEqual(job);
});

it('fences the old workspace when a missed partial Apply and Cancel are followed by a new archive', async () => {
  const peer = tab(true);
  await peer.stage(true);
  const t = tab(false);
  await t.stage(false);
  const editor = t.mount.querySelector('#baseline-form');
  expect(editor.hasAttribute('inert')).toBe(false);
  await cancelPartial(peer);
  const replacement = { id: 'next', sha256: 'b'.repeat(64) };
  const newer = tab(true, replacement);
  await newer.stage(true);
  const raw = localStorage.getItem(key);
  expect(saved()).toEqual(replacement);
  window.dispatchEvent(new Event('storage'));
  expect(t.submit.disabled).toBe(true);
  expect(t.cancel.hidden || t.cancel.disabled).toBe(true);
  expect(localStorage.getItem(key)).toBe(raw);
  expect(editor.hasAttribute('inert')).toBe(true);
  t.controller.sync();
  expect(editor.hasAttribute('inert')).toBe(true);
  expect(t.apply).not.toHaveBeenCalled();
  expect(t.abort).not.toHaveBeenCalled();
  expect(t.ports.onApplied).not.toHaveBeenCalled();
  expect(newer.submit.disabled).toBe(false);
  expect(localStorage.getItem(key)).toBe(raw);
});

it.each(['first', 'old Finish', 'rebind', 'event', 'click', 'read', 'getter', 'missing', 'same', 'malformed', 'extra', 'ordinary', 'late status'])(
  'explains replacement recovery without consuming either archive: %s', async boundary => {
    const access = storageWindow();
    let t = tab(false, job, document.createElement('section'), access.win);
    t.mount.querySelector('#data-protection-section').hidden = false;
    await t.stage(true);
    if (boundary === 'old Finish') await publish(t);
    const stale = Promise.withResolvers();
    const late = boundary === 'late status';
    if (late) {
      t.status.mockReturnValueOnce(stale.promise);
      t.refresh.click();
    }
    expect(t.status).toHaveBeenCalledTimes(Number(late));
    const next = { id: 'newer', sha256: 'c'.repeat(64) };
    const finish = { ...next, mode: 'overwrite', completion_pending: true };
    const store = access.win.localStorage;
    const write = vi.spyOn(store, 'setItem');
    const remove = vi.spyOn(store, 'removeItem');
    // Deliver a peer's bytes before, or independently of, the storage event.
    let raw = JSON.stringify(['first', 'rebind', 'late status'].includes(boundary) ? finish : next, null, 2);
    const read = store.getItem;
    vi.spyOn(store, 'getItem').mockImplementation(name => {
      if (access.denial === 'read') return read(name);
      return name === key ? raw : null;
    });
    const recovery = t.mount.querySelector('#staged-restore-recovery');
    const action = () => recovery.querySelector('button');
    const changed = () => access.win.dispatchEvent(new Event('storage'));
    changed();
    const usesRetry = !['first', 'old Finish', 'rebind', 'late status'].includes(boundary);
    const retry = action();
    if (late) {
      stale.resolve(response({ ...job, status: 'applied', mode: 'overwrite' }));
      await stale.promise;
      await t.idle();
    } else if (boundary === 'rebind') {
      t = tab(false, job, t.mount, access.win);
      await t.controller.recover();
    }
    if (usesRetry) {
      expect(retry.disabled).toBe(false);
      retry.focus();
      if (['read', 'getter'].includes(boundary)) access.denial = boundary;
      if (boundary === 'missing') raw = null;
      if (boundary === 'same') raw = JSON.stringify(job);
      if (boundary === 'malformed') raw = '{';
      if (boundary === 'extra') raw = JSON.stringify({ ...next, unexpected: true });
      if (['event', 'click'].includes(boundary)) raw = JSON.stringify(finish);
      if (['event', 'ordinary'].includes(boundary)) changed();
      else retry.click();
    } else expect(retry).toBeNull();
    expect(t.mount.querySelector('#baseline-form').hasAttribute('inert')).toBe(true);
    expect(t.submit.disabled).toBe(true);
    expect(t.controller.model.job).toMatchObject(boundary === 'old Finish' ? pending : job);
    expect(t.ports.onApplied).not.toHaveBeenCalled();
    expect(t.ports.confirmDiscardSettingsChanges).not.toHaveBeenCalled();
    expect(t.apply).toHaveBeenCalledTimes(Number(boundary === 'old Finish'));
    expect(t.abort).not.toHaveBeenCalled();
    expect(t.status).toHaveBeenCalledTimes(Number(boundary === 'late status'));
    expect(write).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(recovery.hidden).toBe(false);
    expect(recovery.getAttribute('role')).toBe('status');
    const available = boundary === 'ordinary';
    const oldFinish = boundary === 'old Finish';
    const newFinish = ['first', 'rebind', 'click', 'event', 'late status'].includes(boundary);
    const guidance = oldFinish ? /earlier restore.*completion.*original tab/i
      : newFinish ? /new restore.*completion.*Reload the page.*Finish restore/i
        : available ? /Check and reload workspace/ : /check.*original restore/i;
    expect(recovery.textContent).toMatch(guidance);
    if (available) {
      expect(action()).toBe(retry);
      expect(action().disabled).toBe(false);
      expect(document.activeElement).toBe(retry);
    } else {
      expect(action()).toBeNull();
      if (usesRetry) expect(document.activeElement).toBe(recovery);
      else expect(recovery.textContent).toMatch(/completion/i);
    }
    const message = recovery.firstChild;
    changed();
    t.controller.sync();
    expect(recovery.firstChild).toBe(message);
    access.denial = null;
    raw = JSON.stringify(next);
    changed();
    if (oldFinish) expect(action()).toBeNull();
    else expect(action().disabled).toBe(false);
  });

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
      t.mount.querySelector('#ob-restore-owner-password').value = randomUUID();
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
