import fs from 'node:fs';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOnboardingRestoreController } from '../../public/app/features/backup-restore/onboarding-restore.js';
import { createStagedRestoreController } from '../../public/app/features/backup-restore/staged-restore.js';
import { confirmedNoWrites, createRestoreJobClient, readRestorePointer, writeRestorePointer, summarizeRestoreConflicts, validateRestoreApplyReceipt, SELECTIVE_RESTORE_STORAGE_KEY } from '../../public/app/features/backup-restore/restore-session.js';
import { captureRestoreMaterial, confirmStandaloneRestoreMaterial, wipeMaterialPayload } from '../../public/app/features/backup-restore/restore-material.js';
import { describeRestoreError } from '../../public/app/features/backup-restore/restore-copy.js';
import { experimentalFeatureEnabled, experimentalIdentityKey, hasSelectiveRestoreRecoveryPointer } from '../../public/app/core/experimental-access.js';
import { syncExperimentalIdentity } from '../../public/app/features/experimental-features.js';

const job = { id: '123e4567-e89b-42d3-a456-426614174000', sha256: 'a'.repeat(64) };
const ok = data => ({ ok: true, status: 200, json: async () => data });
const cryptoApi = { subtle: { digest: async () => new Uint8Array(32).buffer }, randomUUID: () => job.id };

const settingsHtml = fs.readFileSync('public/html/14-tab-settings-data-protection-support-manage.html', 'utf8');
const preview = { archive_scope: 'selective', checksum_verified: true,
  selection: { terrariums: ['fern'], categories: ['core'] }, categories: [{ id: 'core', status: 'included' }],
  files: [{ path: 'notes/fern/config.json', action: 'write' }], terrariums: [{ id: 'fern', name: 'Fern', action: 'create' }] };
const key = SELECTIVE_RESTORE_STORAGE_KEY;
const stored = () => JSON.parse(localStorage.getItem(key));
const selected = { ...job, mode: 'additive' };
const bound = { ...job, mode: 'overwrite' };
const finish = { ...bound, completion_pending: true };
const applied = { ...bound, status: 'applied', files_written_count: 1 };
const applying = { ...bound, status: 'applying', files_written_count: 0 };
const interrupted = { ...applying, status: 'interrupted' };
const earlyLock = { ...interrupted, mode: null };
const pristineFailure = { ...applying, status: 'failed', error: { code: 'RESTORE_CONFLICT' }, live_writes_performed: false };
const warning = { persistence_warning: { code: 'RESTORE_APPLY_PERSIST_FAILED' } };
const marker = { completion_pending: true };
const available = button => !button.hidden && !button.disabled;
const disposed = [];

function mountTransition(setup, pointer = selected, backupOff = false) {
  localStorage.setItem(key, JSON.stringify(pointer));
  const mount = document.createElement('section');
  document.body.append(mount);
  if (!setup) mount.innerHTML = `${settingsHtml}<form id="baseline-form"></form><form id="config-form" inert></form>`;
  const ctx = { state: { backupAvailabilityKnown: true, auth: { role: 'owner', userId: 'fixture' },
    experimentalFeatures: { features: { blue_whale: true } } } };
  const status = vi.fn();
  const apply = vi.fn(async body => ok({ job_id: job.id, mode: body.mode, success: true, files_written: [] }));
  const abort = vi.fn(async () => ok({ id: job.id, status: 'aborted' }));
  const review = vi.fn(async () => ok({ ...bound, status: 'previewed', preview }));
  const ports = {
    window, document, mount, onBack: vi.fn(), onBusyChange: vi.fn(), onComplete: vi.fn(),
    fetch: vi.fn(async (url, options) => {
      if (url.endsWith('/keys/status')) return ok({ enabled: false });
      if (url.endsWith(`/${job.id}`)) return status();
      if (url.endsWith('/preview')) return review();
      if (url.endsWith('/apply')) return apply(JSON.parse(options.body));
      if (url.endsWith('/abort')) return abort();
      throw new Error('Unexpected request');
    }),
    currentRole: () => 'owner', isExperimentalEnabled: () => true, isRecoveryAllowed: () => true,
    showToast: vi.fn(), showConfirmDialog: vi.fn(async () => true), anySettingsFormDirty: vi.fn(() => false),
    confirmDiscardSettingsChanges: vi.fn(async () => true), onApplied: vi.fn(async () => true),
    adoptProtectedJob: vi.fn(), isProtectedActive: () => false, syncExport: vi.fn(),
    getManagedRestoreSelections: () => [], confirmRestoreMaterial: vi.fn(), cancelRestoreMaterial: vi.fn(), refreshKeyStatus: vi.fn()
  };
  if (backupOff) {
    Object.assign(ctx.state.auth, { enabled: true, authenticated: true });
    ctx.state.experimentalFeatures = {
      features: { blue_whale: false }, identity: experimentalIdentityKey(ctx), authorityVerified: true
    };
    ports.isExperimentalEnabled = () => experimentalFeatureEnabled(ctx, 'blue_whale');
    ports.isRecoveryAllowed = () => hasSelectiveRestoreRecoveryPointer(ctx);
  }
  const t = { ctx, status, apply, abort, review, ports, bind };
  function bind() {
    t.dispose?.();
    const controller = setup ? createOnboardingRestoreController(ctx, ports) : createStagedRestoreController(ctx, ports);
    if (setup) controller.open();
    const control = (ob, settings) => mount.querySelector(`#${setup ? `ob-restore-${ob}` : settings}`);
    Object.assign(t, {
      controller, dispose: setup ? controller.dispose : controller.bind(),
      idle: () => vi.waitFor(() => expect(setup ? controller.isBusy() : ctx.state.dataProtectionBusy).toBeFalsy()),
      cancel: control('cancel', 'btn-staged-restore-cancel'), refresh: control('refresh', 'btn-staged-restore-refresh'),
      preview: control('primary', 'btn-restore-dry-run'), submit: control('primary', 'btn-restore-apply'),
      mode: control('mode', 'restore-mode')
    });
  }
  bind();
  disposed.push(() => t.dispose());
  t.held = () => setup ? mount.querySelector('.onboarding-restore-complete').hidden :
    mount.querySelector('#baseline-form').hasAttribute('inert');
  t.read = async (body, rebind = false) => {
    const count = status.mock.calls.length;
    if (rebind) bind();
    status.mockResolvedValueOnce(ok(body));
    if (!count || rebind) await t.controller.recover();
    else t.refresh.click();
    await t.idle();
    expect(status).toHaveBeenCalledTimes(count + 1);
  };
  return t;
}

function expectPaused(t) {
  expect(t.held()).toBe(true);
  expect(t.ports.onComplete).not.toHaveBeenCalled();
  expect(t.ports.onApplied).not.toHaveBeenCalled();
  expect(t.apply).not.toHaveBeenCalled();
  expect(t.review).not.toHaveBeenCalled();
}

async function finishExplicitly(t) {
  expectPaused(t);
  expect(stored()).toEqual(finish);
  expect(available(t.cancel)).toBe(false);
  expect(t.submit.textContent).toBe('Finish restore');
  expect(available(t.submit)).toBe(true);
  expect(t.mode.value).toBe('overwrite');
  expect(t.mode.disabled).toBe(true);
  t.ports.showConfirmDialog.mockResolvedValueOnce(false);
  t.submit.click();
  await vi.waitFor(() => expect(t.ports.showConfirmDialog).toHaveBeenLastCalledWith(
    expect.objectContaining({ confirmLabel: 'Finish restore' })));
  await t.idle();
  expectPaused(t);
  expect(stored()).toEqual(finish);
  const previous = t.ports.showConfirmDialog.mock.calls.length;
  t.submit.click();
  await vi.waitFor(() => expect(t.apply).toHaveBeenCalledOnce());
  await t.idle();
  expect(t.ports.showConfirmDialog).toHaveBeenCalledTimes(previous + 1);
  expect(t.apply.mock.calls).toEqual([[{ sha256: job.sha256, mode: 'overwrite', completion_only: true }]]);
  expect(stored()).toBeNull();
  expect(t.held()).toBe(false);
}

async function lostDispatch(t) {
  await t.read({ ...job, status: 'previewed', mode: null });
  t.review.mockResolvedValueOnce(ok({ ...job, status: 'previewed', mode: null, preview }));
  t.preview.click();
  await t.idle();
  t.mode.value = 'overwrite';
  t.apply.mockRejectedValueOnce(new Error('lost reply'));
  t.submit.click();
  await vi.waitFor(() => expect(t.apply).toHaveBeenCalledOnce());
  await t.idle();
  expect(t.apply.mock.calls).toEqual([[{ sha256: job.sha256, mode: 'overwrite' }]]);
}

async function refusedAbort(t) {
  await t.read({ ...job, status: 'previewed', mode: null });
  t.abort.mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({ code: 'RESTORE_JOB_ALREADY_APPLIED' }) });
  t.cancel.click();
  await vi.waitFor(() => expect(t.abort).toHaveBeenCalledOnce());
  await t.idle();
}

for (const setup of [true, false]) describe(setup ? 'Setup transitions' : 'Settings transitions', () => {
  afterEach(() => {
    while (disposed.length) disposed.pop()();
    vi.restoreAllMocks();
    localStorage.clear();
    document.body.replaceChildren();
  });

  it.each(['id only', 'selected', 'selective', 'dispatched', 'cancel required'])('allows only Cancel after lock before mode: %s', async phase => {
    const t = mountTransition(setup, phase === 'selected' ? selected : job);
    if (phase === 'dispatched') await lostDispatch(t);
    const status = phase === 'selective' ? { ...earlyLock, restore_scope: 'selective', recovery_required: true } : earlyLock;
    await t.read(phase === 'cancel required' ? { ...status, cancel_required: true } : status);
    expect(t.held()).toBe(true);
    expect(t.abort).not.toHaveBeenCalled();
    expect(t.apply).toHaveBeenCalledTimes(Number(phase === 'dispatched'));
    expect([available(t.cancel), available(t.preview), available(t.submit), stored()]).toEqual([true, false, false, job]);
    t.status.mockResolvedValueOnce(ok({ ...earlyLock, status: 'aborted' }));
    t.cancel.click();
    await vi.waitFor(() => expect(t.abort).toHaveBeenCalledOnce());
    await t.idle();
    expect(stored()).toBeNull();
    expect(t.ports.onApplied).toHaveBeenCalledTimes(Number(!setup));
    expect(t.apply).toHaveBeenCalledTimes(Number(phase === 'dispatched'));
    expect(t.review).toHaveBeenCalledTimes(Number(phase === 'dispatched'));
  });

  it.each([{ mode: 'invalid' }, { id: 'another' }, { sha256: 'f'.repeat(64) }, { completion_pending: true },
    { persistence_warning: warning.persistence_warning }, { protected_scope: 'protected_resident_profile' }])(
    'rejects unsafe ordinary lock recovery %j', async override => {
      const t = mountTransition(setup);
      await t.read({ ...earlyLock, ...override });
      expect(available(t.cancel)).toBe(false);
      const foreignSetup = setup && Boolean(override.id || override.sha256);
      expect(available(t.submit)).toBe(foreignSetup);
      expect(t.abort).not.toHaveBeenCalled();
      expectPaused(t);
      if (!foreignSetup) return;

      // Setup shares a button between Preview and Apply. A fresh Preview
      // must still address the original job and reject another mismatch.
      expect(stored()).toEqual(selected);
      expect(t.ports.fetch).toHaveBeenCalledOnce();
      expect(t.submit.dataset.action).toBe('preview');
      expect(t.submit.textContent).toBe('Preview backup');
      t.review.mockResolvedValueOnce(ok({ ...bound, status: 'previewed', preview, ...override }));
      t.preview.click();
      await t.idle();
      expect(t.ports.fetch).toHaveBeenCalledTimes(2);
      expect(t.ports.fetch).toHaveBeenLastCalledWith(`/api/backup/restore/jobs/${job.id}/preview`,
        expect.objectContaining({ method: 'POST', body: JSON.stringify({ sha256: job.sha256 }) }));
      expect(t.review).toHaveBeenCalledOnce();
      expect(stored()).toEqual(selected);
      expect(t.submit.dataset.action).toBe('preview');
      expect(available(t.cancel)).toBe(false);
      expect(t.ports.showConfirmDialog).not.toHaveBeenCalled();
      expect(t.apply).not.toHaveBeenCalled();
      expect(t.abort).not.toHaveBeenCalled();
      expect(t.held()).toBe(true);
    });

  it.each(['direct', 'observed', 'rebound'])('permits a new review of a pristine failure, bound through retry: %s', async phase => {
    const t = mountTransition(setup);
    if (phase !== 'direct') await t.read(applying);
    await t.read(pristineFailure, phase === 'rebound');
    expect(t.apply).not.toHaveBeenCalled();
    expect(t.abort).not.toHaveBeenCalled();
    expect(t.ports.onApplied).not.toHaveBeenCalled();
    expect([available(t.preview), available(t.cancel), t.held(), stored()]).toEqual([true, true, setup, bound]);
    t.preview.click();
    await t.idle();
    expect(t.review).toHaveBeenCalledOnce();
    expect(t.mode.value).toBe('overwrite');
    expect(t.mode.disabled).toBe(true);
    expect(available(t.submit)).toBe(true);
    expect(t.submit.textContent).not.toMatch(/Resume|Finish/);
    expect(t.apply).not.toHaveBeenCalled();
    t.submit.click();
    await vi.waitFor(() => expect(t.apply).toHaveBeenCalledOnce());
    await t.idle();
    expect(t.ports.showConfirmDialog).toHaveBeenCalledOnce();
    expect(t.apply.mock.calls).toEqual([[{ sha256: job.sha256, mode: 'overwrite' }]]);
  });

  it.each([{ mode: null }, { mode: 'additive' }, { live_writes_performed: true }, { live_writes_performed: undefined },
    { files_written_count: 1 }, { files_written_count: '0' }, { files_written_count: undefined },
    { recovery_required: true }, { cleanup_warning: {} }, marker, warning, { id: 'other' }, { sha256: 'e'.repeat(64) }])(
    'retains the applying hold on unproven failure %j', async override => {
      const t = mountTransition(setup);
      await t.read(applying);
      await t.read({ ...pristineFailure, ...override });
      expectPaused(t);
      expect(available(t.preview)).toBe(false);
      expect(available(t.cancel)).toBe(false);
      expect(stored()).toEqual(bound);
    });

  it.each(['interrupted', 'interrupted then applying', 'pending Finish'])('protects earlier %s from pristine-looking failure', async phase => {
    const pending = phase === 'pending Finish';
    const t = mountTransition(setup, pending ? finish : selected);
    await t.read(pending ? applied : interrupted);
    if (phase === 'interrupted then applying') await t.read(applying);
    await t.read(pristineFailure, true);
    expectPaused(t);
    expect(stored()).toEqual(pending ? finish : bound);
    expect(available(t.preview)).toBe(false);
    expect(available(t.cancel)).toBe(false);
    expect(t.abort).not.toHaveBeenCalled();
  });

  it.each(['applying', 'interrupted', 'Finish'])('does not discard the original %s mode on a later null lock', async history => {
    const pending = history === 'Finish';
    const t = mountTransition(setup, pending ? finish : job);
    await t.read(pending ? applied : history === 'applying' ? applying : interrupted);
    await t.read(earlyLock, true);
    expectPaused(t);
    expect(stored()).toEqual(pending ? finish : bound);
    expect(available(t.submit)).toBe(false);
    expect(available(t.cancel)).toBe(false);
  });

  it.each(['missing', 'contrary', 'recovery', 'cleanup'])('holds Finish over a second %s read until explicit completion', async reason => {
    const t = mountTransition(setup);
    await t.read(interrupted);
    const contradictions = { missing: { mode: undefined }, contrary: { mode: 'additive' },
      recovery: { recovery_required: true }, cleanup: { cleanup_warning: { code: 'RESTORE_DATASET_CLEANUP_FAILED' } } };
    await t.read({ ...applied, ...marker, ...contradictions[reason] });
    const first = stored();
    await t.read({ ...applied, mode: 'additive' });
    const second = stored();
    expectPaused(t);
    expect(available(t.cancel)).toBe(false);
    expect(available(t.submit)).toBe(false);
    await t.read(applied);
    expect([first, second, stored(), t.held()]).toEqual([finish, finish, finish, true]);
    await finishExplicitly(t);
  });

  it.each([
    ['applying', 'invalid', marker], ['applying', 'additive', warning], ['applying', 'overwrite', marker],
    ['interrupted', undefined, marker], ['interrupted', null, warning], ['interrupted', 'additive', marker],
    ['interrupted', 'overwrite', warning], ['cold', undefined, marker], ['cold', null, warning],
    ['refusal', undefined, marker], ['refusal', null, warning], ['refusal', 'overwrite', marker],
    ['write denied', 'additive', marker], ['write denied', 'overwrite', warning]
  ])('retains Finish from %s with mode %s and %j through a clean rebind', async (history, mode, evidence) => {
    const t = mountTransition(setup);
    const refused = history === 'refusal';
    const unbound = refused || history === 'cold';
    if (!unbound) await t.read(history === 'interrupted' ? interrupted : applying);
    if (refused) await refusedAbort(t);
    const denied = history === 'write denied';
    const write = denied && vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full'); });
    await t.read({ ...applied, ...evidence, mode });
    const observed = { marker: stored(), held: t.held(), cancel: available(t.cancel), submit: available(t.submit) };
    if (write) write.mockRestore();
    expectPaused(t);
    await t.read(applied, true);
    expect(t.abort).toHaveBeenCalledTimes(Number(refused));
    expect(t.ports.showConfirmDialog).toHaveBeenCalledTimes(Number(refused));
    expect({ observed, after: stored(), held: t.held(), hydrated: t.ports.onApplied.mock.calls.length }).toEqual({
      observed: { marker: denied ? bound : unbound && !mode ? { ...job, ...marker } : finish,
        held: true, cancel: false, submit: mode === 'overwrite' },
      after: finish, held: true, hydrated: 0
    });
    await finishExplicitly(t);
  });

  it.each([{ id: 'unrelated' }, { sha256: 'b'.repeat(64) }])('cannot transfer a foreign Finish %j', async mismatch => {
    const t = mountTransition(setup);
    await t.read(applying);
    await t.read({ ...applied, ...marker, ...mismatch });
    expectPaused(t);
    expect(stored()).toEqual(bound);
    await t.read(applied);
    expect(stored()).toBeNull();
    expect(t.held()).toBe(false);
    expect(t.apply).not.toHaveBeenCalled();
  });

  it('preserves a peer Finish arriving during a stale failed read', async () => {
    const t = mountTransition(setup);
    await t.read(applying);
    const gate = Promise.withResolvers();
    t.status.mockReturnValueOnce(gate.promise);
    t.refresh.click();
    await vi.waitFor(() => expect(t.status).toHaveBeenCalledTimes(2));
    localStorage.setItem(key, JSON.stringify(finish));
    gate.resolve(ok(pristineFailure));
    await t.idle();
    expectPaused(t);
    expect(stored()).toEqual(finish);
    await t.read(applied, true);
    await finishExplicitly(t);
  });

  it.each([false, true])('requires fresh consent after a peer re-previews between reads, rebound=%s', async rebound => {
    const t = mountTransition(setup);
    await t.read(applying);
    await t.read({ ...applying, status: 'previewed', error: null }, rebound);
    expectPaused(t);
    expect([available(t.preview), available(t.cancel), stored()]).toEqual([true, true, bound]);
    t.preview.click();
    await t.idle();
    expect(t.review).toHaveBeenCalledOnce();
    expect([t.mode.value, t.mode.disabled, t.held()]).toEqual(['overwrite', true, true]);
    expect(t.ports.showConfirmDialog).not.toHaveBeenCalled();
    t.submit.click();
    await vi.waitFor(() => expect(t.apply).toHaveBeenCalledOnce());
    await t.idle();
    expect(t.ports.showConfirmDialog).toHaveBeenCalledOnce();
    expect(t.apply.mock.calls).toEqual([[{ sha256: job.sha256, mode: 'overwrite' }]]);
  });

  it.each(['cold', 'observed', 'rebound'])('can cancel a continuity preflight failure: %s', async phase => {
    const t = mountTransition(setup, phase === 'cold' ? job : selected);
    const scope = { ...job, mode: null, restore_scope: 'keeper_continuity', recovery_required: false, files_written_count: 0 };
    if (phase !== 'cold') await t.read({ ...scope, status: 'applying' });
    const code = phase === 'observed' ? 'KEEPER_CONTINUITY_CAP_EXCEEDED' : 'KEEPER_CONTINUITY_CONFLICT';
    await t.read({ ...scope, status: 'failed', error: { code } }, phase === 'rebound');
    expectPaused(t);
    expect([available(t.cancel), available(t.submit), stored()]).toEqual([true, false, job]);
    expect(t.abort).not.toHaveBeenCalled();
    t.status.mockResolvedValueOnce(ok({ ...scope, status: 'aborted', error: null }));
    t.cancel.click();
    await vi.waitFor(() => expect(t.abort).toHaveBeenCalledOnce());
    await t.idle();
    expect(stored()).toBeNull();
    expect(t.ports.onApplied).toHaveBeenCalledTimes(Number(!setup));
    expect(t.apply).not.toHaveBeenCalled();
    expect(t.held()).toBe(setup);
  });

  it('blocks cancellation after the continuity boundary', async () => {
    const t = mountTransition(setup);
    await t.read({ ...interrupted, restore_scope: 'keeper_continuity', mode: 'additive',
      checkpoint_phase: 'roll_forward_boundary', recovery_required: true });
    expectPaused(t);
    expect(available(t.cancel)).toBe(false);
  });
});

describe('restore session', () => {
  it('tolerates inaccessible storage and rejects invalid continuity receipts', () => {
    const fail = () => { throw new Error('storage denied'); };
    const storage = { getItem: fail, setItem: fail, removeItem: fail };
    expect(readRestorePointer(storage)).toBeNull();
    expect(() => writeRestorePointer(storage, job)).not.toThrow();
    expect(() => writeRestorePointer(storage, null)).not.toThrow();
    const receipt = { success: true, job_id: job.id, archive_scope: 'keeper_continuity', additions: 1, no_ops: 0 };
    for (const value of [null, [], 'bad', { ...receipt, additions: -1 }, { ...receipt, no_ops: -1 }, { ...receipt, mode: 'overwrite' }]) {
      expect(validateRestoreApplyReceipt(value, job, 'additive')).toEqual({ valid: false });
    }
    expect(validateRestoreApplyReceipt({ job_id: job.id }, job, 'additive')).toEqual({ valid: false });
    expect(validateRestoreApplyReceipt({ success: true, job_id: job.id, mode: 'overwrite', files_written: [] }, job, 'additive')).toEqual({ valid: false });
  });
  it('normalizes abort and status transport and HTTP errors', async () => {
    const fetch = vi.fn().mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ ok: false, status: 500, json: vi.fn().mockRejectedValue(new Error('invalid')) });
    const client = createRestoreJobClient({ fetch });
    await expect(client.abort(job.id)).rejects.toMatchObject({ status: 0, safeCopy: true });
    await expect(client.status(job.id)).rejects.toMatchObject({ status: 500, safeCopy: true });
  });
  it('validates bound apply receipts without accepting ambiguous completion', () => {
    const check = (value, options) => validateRestoreApplyReceipt(value, job, 'additive', options);
    const strict = { allowContinuity: false };
    expect(check({})).toEqual({ valid: false });
    expect(check({ files_written: [] }, strict)).toEqual({ valid: false });
    expect(check({ success: true, job_id: job.id, mode: 'additive', files_written: [] }, strict)).toEqual({ valid: true, pending: false });
    expect(check({ files_written: [] })).toEqual({ valid: false });
    expect(check({ files_written: [], job_id: 'other' })).toEqual({ valid: false });
    expect(check({ files_written: [], mode: 'overwrite' })).toEqual({ valid: false });
    expect(check({ success: true, job_id: job.id, archive_scope: 'keeper_continuity', additions: 1, no_ops: 0 })).toEqual({ valid: true, pending: false });
    expect(check({ archive_scope: 'keeper_continuity', additions: -1, no_ops: 0 })).toEqual({ valid: false });
    expect(check({ persistence_warning: { code: 'RESTORE_APPLY_PERSIST_FAILED' } }, strict)).toEqual({ valid: false });
    expect(check({ completion_pending: true }, strict)).toEqual({ valid: false });
    expect(check({ success: true, job_id: job.id, mode: 'additive', files_written: [], completion_pending: true }, strict)).toEqual({ valid: true, pending: true });
    expect(check({ success: true, job_id: job.id, id: 'other', mode: 'additive', files_written: [] })).toEqual({ valid: false });
    expect(check({ success: true, job_id: job.id, mode: 'overwrite', archive_scope: 'keeper_continuity', additions: 1, no_ops: 0 })).toEqual({ valid: false });
    expect(check({ persistence_warning: 'bad' }, strict)).toEqual({ valid: false });
    expect(check({ persistence_warning: {}, completion_pending: false })).toEqual({ valid: false });
    expect(check({ completion_pending: 'yes' })).toEqual({ valid: false });
  });
  it('stores only a minimal validated pointer', () => {
    const storage = { setItem: vi.fn(), getItem: vi.fn(), removeItem: vi.fn() };
    writeRestorePointer(storage, { ...job, mode: 'overwrite', completion_pending: true, passphrase: 'secret', preview: { path: '/private' } });
    const [key, value] = storage.setItem.mock.calls[0];
    expect(key).toBe(SELECTIVE_RESTORE_STORAGE_KEY);
    expect(JSON.parse(value)).toEqual({ ...job, mode: 'overwrite', completion_pending: true });
    storage.getItem.mockReturnValue(value);
    expect(readRestorePointer(storage)).toEqual(JSON.parse(value));
  });
  it('uploads once and sends preview, apply, status and abort', async () => {
    const fetch = vi.fn().mockResolvedValue(ok(job));
    const client = createRestoreJobClient({ fetch });
    await client.upload(new File(['zip'], 'backup.zip'));
    expect(fetch.mock.calls[0][1].body.get('archive').name).toBe('backup.zip');
    const material = { passphrase: ' secret ' };
    await client.preview(job, material);
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ sha256: job.sha256, passphrase: ' secret ' });
    expect(material.passphrase).toBe('');
    await client.apply(job, 'additive', { recoveryFile: 'key' }, { completionOnly: true });
    expect(JSON.parse(fetch.mock.calls[2][1].body).mode).toBe('additive');
    expect(JSON.parse(fetch.mock.calls[2][1].body).completion_only).toBe(true);
    await client.status(job.id);
    await client.abort(job.id);
    expect(fetch.mock.calls.map(call => call[0])).toEqual(['/api/backup/restore/jobs',
      `/api/backup/restore/jobs/${job.id}/preview`, `/api/backup/restore/jobs/${job.id}/apply`,
      `/api/backup/restore/jobs/${job.id}`, `/api/backup/restore/jobs/${job.id}/abort`]);
  });
  it('clears secrets and normalizes failures', async () => {
    const client = createRestoreJobClient({ fetch: vi.fn().mockResolvedValue({ ok: false, status: 409, json: async () => ({ code: 'RESTORE_CONFLICT', recovery_required: true, job_id: job.id }) }) });
    const payload = { passphrase: 'secret' };
    await expect(client.apply(job, 'additive', payload, { conflictJobId: job.id })).rejects.toMatchObject({ code: 'RESTORE_CONFLICT', safeCopy: true, restoreConflict: true });
    expect(payload.passphrase).toBe('');
  });
  it('summarizes conflicts and file actions', () => {
    expect(summarizeRestoreConflicts({ archive_scope: 'selective', terrariums: [{ id: 'room', role: 'reference', action: 'conflict' }],
      files: [{ action: 'write' }, { action: 'replace_conflict' }], sensor_authority: {} })).toMatchObject({
      hasConflicts: true, terrariumConflicts: ['room'], roomReferenceConflicts: ['room'],
      fileConflictCount: 1, totalFiles: 2, writeCount: 1, replaceCount: 1, hasDormantAuthority: true
    });
    expect(summarizeRestoreConflicts({ terrariums: [{ id: 'fern', role_conflict: true }] }, { role_conflict_terrarium: 'other' }).roleConflicts).toEqual(['fern', 'other']);
  });
  it('rejects unreadable and non-object successful responses', async () => {
    const fetch = vi.fn().mockResolvedValueOnce({ ok: true, status: 200, json: async () => { throw new Error('invalid'); } })
      .mockResolvedValueOnce(ok([]));
    const client = createRestoreJobClient({ fetch });
    await expect(client.status(job.id)).rejects.toMatchObject({ unreadableSuccess: true, safeCopy: true });
    await expect(client.status(job.id)).rejects.toMatchObject({ unreadableSuccess: true, safeCopy: true });
  });
  it('projects real conflict responses without file paths', () => {
    const details = describeRestoreError({ status: 409 }, { code: 'RESTORE_CONFLICT', file_conflicts: ['notes/fern/config.json'] }).details;
    expect(summarizeRestoreConflicts({}, details)).toMatchObject({ hasConflicts: true, fileConflictCount: 1 });
    const role = describeRestoreError({ status: 409 }, { code: 'RESTORE_ROLE_CONFLICT' }).details;
    expect(summarizeRestoreConflicts({}, role)).toMatchObject({ hasConflicts: true, hasRoleConflict: true });
  });
});

describe('restore material', () => {
  it('rejects invalid recovery material, hashing failures, and unsupported sources', async () => {
    for (const recoveryFile of [null, { size: -1 }, { size: 1.5 }, { size: 8193 }]) {
      await expect(captureRestoreMaterial({ source: 'recovery-file', recoveryFile, cryptoApi })).rejects.toMatchObject({ safeCopy: true });
    }
    const oversized = new Uint8Array(8193).fill(1).buffer;
    await expect(captureRestoreMaterial({ source: 'recovery-file', recoveryFile: { size: 1, arrayBuffer: async () => oversized }, cryptoApi })).rejects.toThrow('8 KiB');
    expect(new Uint8Array(oversized).every(byte => byte === 0)).toBe(true);
    const file = () => ({ size: 1, arrayBuffer: async () => new Uint8Array([65]).buffer });
    await expect(captureRestoreMaterial({ source: 'recovery-file', recoveryFile: file(), cryptoApi: {} })).rejects.toThrow('hashing is unavailable');
    await expect(captureRestoreMaterial({ source: 'recovery-file', recoveryFile: file(), cryptoApi: { subtle: { digest: vi.fn().mockRejectedValue(new Error('failed')) } } })).rejects.toThrow('hashing failed');
    await expect(captureRestoreMaterial({ source: 'passphrase', passphrase: '' })).rejects.toThrow('exact backup passphrase');
    await expect(captureRestoreMaterial({ source: 'unknown' })).rejects.toThrow('supported restore material');
  });

  it('captures canonical managed selections and rejects changed selections', async () => {
    const selection = { mode: 'managed-key', modelId: job.id, keyId: job.id, fingerprint: job.sha256, expectedRevision: 3 };
    const result = await captureRestoreMaterial({ source: 'managed-key', managedChoice: { selection, generation: 2 }, cryptoApi });
    expect(result).toMatchObject({ payload: { managedKey: selection }, expectedRevision: 3, sourceSha256: '0'.repeat(64), summary: expect.stringContaining('generation 2') });
    await expect(captureRestoreMaterial({ source: 'managed-key', managedSelection: {} })).rejects.toThrow('selected managed key changed');
  });

  it('generates a v4 operation ID with secure random fallback and fails closed without randomness', async () => {
    const args = { jobId: job.id, sha256: job.sha256, sourceSha256: 'b'.repeat(64), phase: 'preview', password: 'owner', fetch: vi.fn().mockResolvedValue(ok({ grant: 'g', expiresAt: '2030-01-01' })) };
    for (const randomUUID of [undefined, () => 'invalid']) {
      const getRandomValues = vi.fn(bytes => bytes.fill(0));
      const result = await confirmStandaloneRestoreMaterial({ ...args, windowObj: { crypto: { randomUUID, getRandomValues } } });
      expect(result.request.opId).toBe('00000000-0000-4000-8000-000000000000');
      expect(getRandomValues).toHaveBeenCalledOnce();
    }
    await expect(confirmStandaloneRestoreMaterial({ ...args, windowObj: { crypto: {} } })).rejects.toThrow('randomness is unavailable');
    await expect(confirmStandaloneRestoreMaterial({ ...args, windowObj: { crypto: { getRandomValues: () => { throw new Error('failed'); } } } })).rejects.toThrow('randomness failed');
  });

  it('rejects invalid confirmation bindings, passwords and unavailable confirmation', async () => {
    const fetch = vi.fn();
    const args = { fetch, windowObj: { crypto: cryptoApi }, jobId: job.id, sha256: job.sha256, sourceSha256: 'b'.repeat(64), phase: 'preview', password: 'owner' };
    for (const invalid of [{ jobId: 'bad' }, { sha256: 'bad' }, { sourceSha256: 'bad' }, { phase: 'bad' }, { expectedRevision: -1 }, { expectedRevision: 1.5 }]) {
      await expect(confirmStandaloneRestoreMaterial({ ...args, ...invalid })).rejects.toThrow('Fresh Owner confirmation');
    }
    for (const password of ['', 'é'.repeat(513)]) {
      await expect(confirmStandaloneRestoreMaterial({ ...args, password })).rejects.toThrow('Owner password');
    }
    expect(fetch).not.toHaveBeenCalled();
    await expect(confirmStandaloneRestoreMaterial({ ...args, fetch: vi.fn().mockRejectedValue(new Error('offline')) })).rejects.toMatchObject({ status: 0, safeCopy: true });
    await expect(confirmStandaloneRestoreMaterial({ ...args, fetch: vi.fn().mockResolvedValue({ ok: false, status: 500, json: vi.fn().mockRejectedValue(new Error('invalid')) }) })).rejects.toMatchObject({ status: 500, safeCopy: true });
    for (const data of [{ grant: '', expiresAt: '2030-01-01' }, { grant: 'g'.repeat(129), expiresAt: '2030-01-01' }, { grant: 'g', expiresAt: 'bad' }]) {
      await expect(confirmStandaloneRestoreMaterial({ ...args, fetch: vi.fn().mockResolvedValue(ok(data)) })).rejects.toMatchObject({ status: 500, safeCopy: true });
    }
  });
  it('preserves whitespace, enforces the byte limit and wipes payload', async () => {
    const material = await captureRestoreMaterial({ source: 'passphrase', passphrase: ' pass ' });
    expect(material.payload.passphrase).toBe(' pass ');
    wipeMaterialPayload(material);
    expect(material.payload.passphrase).toBe('');
    await expect(captureRestoreMaterial({ source: 'passphrase', passphrase: 'é'.repeat(513) })).rejects.toThrow('1 KiB');
  });
  it('hashes exact recovery bytes and wipes the backing buffer including on invalid UTF-8', async () => {
    const raw = new Uint8Array([65, 66]).buffer;
    const file = { size: 2, arrayBuffer: async () => raw };
    const captured = await captureRestoreMaterial({ source: 'recovery-file', recoveryFile: file, cryptoApi });
    expect(captured.payload.recoveryFile).toBe('AB');
    expect([...new Uint8Array(raw)]).toEqual([0, 0]);
    const invalid = new Uint8Array([255]).buffer;
    await expect(captureRestoreMaterial({ source: 'recovery-file', recoveryFile: { size: 1, arrayBuffer: async () => invalid }, cryptoApi })).rejects.toThrow('UTF-8');
    expect([...new Uint8Array(invalid)]).toEqual([0]);
    await expect(captureRestoreMaterial({ source: 'recovery-file', recoveryFile: { size: 8193 }, cryptoApi })).rejects.toThrow('8 KiB');
  });
  it('confirms material and validates grants and mapped errors', async () => {
    const args = { windowObj: { crypto: cryptoApi }, jobId: job.id, sha256: job.sha256, sourceSha256: 'b'.repeat(64), phase: 'preview', password: 'password' };
    const fetch = vi.fn().mockResolvedValue(ok({ grant: 'grant', expiresAt: '2030-01-01T00:00:00Z' }));
    const result = await confirmStandaloneRestoreMaterial({ ...args, fetch });
    expect(result.request).toMatchObject({ type: 'RESTORE_MATERIAL', jobId: job.id });
    expect(JSON.parse(fetch.mock.calls[0][1].body).password).toBe('password');
    await expect(confirmStandaloneRestoreMaterial({ ...args, fetch: vi.fn().mockResolvedValue(ok({})) })).rejects.toMatchObject({ safeCopy: true, code: 'BACKUP_KEY_CONFIRM_UNAVAILABLE' });
    await expect(confirmStandaloneRestoreMaterial({ ...args, fetch: vi.fn().mockResolvedValue({ ok: false, status: 429, json: async () => ({ code: 'BACKUP_KEY_CONFIRM_RATE_LIMITED' }) }) })).rejects.toMatchObject({ kind: 'rate-limit' });
  });
});

describe('Settings guidance with Backup off', () => {
  const output = () => document.getElementById('restore-preview-output');
  const help = () => document.getElementById('staged-restore-recovery');
  const previewed = { ...job, status: 'previewed', mode: null };
  const refused = data => ({ ok: false, status: 409, json: async () => data });
  const mountOff = () => mountTransition(false, job, true);

  afterEach(() => {
    while (disposed.length) disposed.pop()();
    vi.restoreAllMocks();
    localStorage.clear();
    document.body.replaceChildren();
  });

  async function cancelAndCheck(t, status, reloads) {
    expect(available(t.cancel)).toBe(true);
    t.status.mockResolvedValueOnce(ok({ ...status, status: 'aborted' }));
    await t.controller.cancel();
    expect(t.abort).toHaveBeenCalledOnce();
    expect(t.status).toHaveBeenCalledTimes(2);
    expect(t.ports.onApplied).toHaveBeenCalledTimes(reloads);
    expect(t.held()).toBe(false);
    expect(t.controller.active()).toBe(false);
    expect(stored()).toBeNull();
    expect(t.ports.isExperimentalEnabled()).toBe(false);
    expect(t.ports.isRecoveryAllowed()).toBe(false);
    const file = document.getElementById('restore-archive-file');
    Object.defineProperty(file, 'files', { value: [new File(['fixture'], 'another.zip')] });
    t.controller.sync();
    expect(file.disabled).toBe(true);
    expect(file.closest('.data-protection-row').hasAttribute('data-existing-restore')).toBe(false);
    expect(available(t.preview)).toBe(false);
    const calls = t.ports.fetch.mock.calls.length;
    await t.controller.preview();
    expect(t.ports.fetch).toHaveBeenCalledTimes(calls);
    expect(t.ports.fetch.mock.calls.some(([url]) => url.endsWith('/jobs'))).toBe(false);
  }

  it.each([earlyLock, { ...interrupted, files_written_count: 1, cancel_required: true }])(
    'offers Cancel and Refresh without promising another upload: %j', async status => {
      const t = mountOff();
      await t.read(status);
      expectPaused(t);
      expect([t.cancel, t.refresh, t.preview, t.submit].map(available)).toEqual([true, true, false, false]);
      expect([output().hidden, help().hidden]).toEqual([false, false]);
      expect(help().textContent).toContain('Refresh restore status');
      const notice = output().textContent;
      await cancelAndCheck(t, { ...job, mode: status.mode, files_written_count: status.files_written_count }, 1);
      expect(notice).toBe('Restore interrupted. Cancel this staged restore. Cancellation does not undo earlier files.');
    });

  it('keeps editing paused and offers Refresh after a known Cancel refusal', async () => {
    const t = mountOff();
    await t.read(earlyLock);
    t.abort.mockResolvedValueOnce(refused({ code: 'RESTORE_JOB_RECOVERY_PROOF_REQUIRED' }));
    await t.controller.cancel();
    expect(output().textContent).toMatch(/^Restore could not be cancelled\. Gaia could not verify.*Refresh restore status/);
    expect([t.cancel, t.refresh, t.preview, t.submit].map(available)).toEqual([false, true, false, false]);
    await t.read(earlyLock);
    expect(available(t.cancel)).toBe(true);
    expect(t.abort).toHaveBeenCalledOnce();
    expectPaused(t);
  });

  it('releases a verified unused cancellation without hydration or another upload', async () => {
    const t = mountOff();
    await t.read(previewed);
    await cancelAndCheck(t, { ...earlyLock, live_writes_performed: false }, 0);
  });

  it('offers same-job review or Cancel after a proven pre-write conflict', async () => {
    const t = mountOff();
    await t.read(previewed);
    t.review.mockResolvedValue(ok({ ...previewed, preview }));
    await t.controller.preview();
    t.apply.mockResolvedValueOnce(refused({ code: 'RESTORE_CONFLICT', job_id: job.id, live_writes_performed: false }));
    await t.controller.apply();
    expect(t.apply).toHaveBeenCalledOnce();
    expect([t.preview, t.cancel, t.submit].map(available)).toEqual([true, true, false]);
    const notice = output().textContent;
    await t.controller.preview();
    expect(available(t.submit)).toBe(true);
    expect(t.apply).toHaveBeenCalledOnce();
    expect(t.review).toHaveBeenCalledTimes(2);
    expect(t.ports.fetch.mock.lastCall[0]).toBe(`/api/backup/restore/jobs/${job.id}/preview`);
    expect(JSON.parse(t.ports.fetch.mock.lastCall[1].body).sha256).toBe(job.sha256);
    expect(notice).toBe('Nothing was written. Local data conflicts with this preview. Review the same staged archive again or cancel this staged restore.');
  });

  it('directs the Owner to Cancel after the reviewed local records change', async () => {
    const t = mountOff();
    await t.read(previewed);
    t.review.mockResolvedValueOnce(ok({ ...previewed, preview: { ...preview, authorization_changed: true } }));
    await t.controller.preview();
    expect(help().hidden).toBe(false);
    expect([t.cancel, t.refresh, t.submit].map(available)).toEqual([true, true, false]);
    await t.controller.apply();
    expect(t.apply).not.toHaveBeenCalled();
    expect(t.ports.showConfirmDialog).not.toHaveBeenCalled();
    expect(help().textContent).toBe('Care records, a baseline or a day log changed since the first review. Cancel this staged restore.');
  });
});

describe('Settings loses a previously verified restore during a POST', () => {
  const path = `/api/backup/restore/jobs/${job.id}`;
  const plain = { ...job, status: 'previewed', mode: null };
  const pending = { ...applied, ...marker, key_accounting_warning: { code: 'BACKUP_KEY_ACCOUNTING_UNCERTAIN' } };
  const missing = { ok: false, status: 404, json: async () => ({ error: 'Restore job not found.', code: 'RESTORE_JOB_NOT_FOUND' }) };
  const q = id => document.getElementById(id);
  const visible = el => !el.closest('[hidden], [inert], [aria-hidden="true"]');
  const banner = () => q('staged-restore-error-banner');
  const feedback = () => [banner(), q('restore-preview-output'), q('staged-restore-recovery')]
    .filter(visible).map(el => el.textContent).join(' ');

  afterEach(() => {
    while (disposed.length) disposed.pop()();
    vi.restoreAllMocks();
    localStorage.clear();
    document.body.replaceChildren();
  });

  async function recover(enabled, status) {
    const t = mountTransition(false, status === pending ? finish : job, true);
    const { ctx } = t;
    Object.assign(ctx.state, { activeTerrarium: 'fern', registryNeedsSetup: false, activeSettingsSubPage: 'data-support' });
    Object.assign(ctx.state.experimentalFeatures, { bound: true, demoActive: false, errors: {}, features: { blue_whale: enabled } });
    ctx.deps = { document, window, experimentalWorkStatus: () => ({ blue_whale: { selectiveRecoveryOnly: t.controller.active() } }) };
    ctx.actions = { syncExperimentalIdentity: () => syncExperimentalIdentity(ctx) };
    ctx.actions.syncExperimentalIdentity();
    await t.read(status);
    expect(t.ports.isExperimentalEnabled()).toBe(enabled);
    expect(q('data-protection-section').dataset.experimentalState).toBe(enabled ? 'on' : 'recovery-only');
    return t;
  }

  async function review(t) {
    t.review.mockResolvedValueOnce(ok({ ...plain, preview }));
    await t.controller.preview();
    expect(available(t.submit)).toBe(true);
  }

  async function losePost(t, phase) {
    if (phase === 'apply') await review(t);
    const writing = phase === 'apply' || phase === 'finish';
    const action = writing ? 'apply' : 'preview';
    const before = t.ports.fetch.mock.calls.length;
    (writing ? t.apply : t.review).mockResolvedValueOnce(missing);
    await t.controller[action]();
    t.ctx.actions.syncExperimentalIdentity();
    t.controller.sync();
    expect(t.ports.fetch).toHaveBeenCalledTimes(before + 1);
    const [url, options] = t.ports.fetch.mock.lastCall;
    expect([url, options.method]).toEqual([`${path}/${action}`, 'POST']);
    const mode = phase === 'finish' ? { mode: 'overwrite', completion_only: true } : { mode: 'additive' };
    expect(JSON.parse(options.body)).toEqual({ sha256: job.sha256, ...(writing ? mode : {}) });
    expect(t.ports.showConfirmDialog).toHaveBeenCalledTimes(Number(writing));
  }

  const scenarios = [
    ['preview', plain, job, false],
    ['interrupted preview', interrupted, bound, true],
    ['apply', plain, selected, true],
    ['finish', pending, finish, true]
  ];
  it.each([false, true].flatMap(enabled => scenarios.map(row => [enabled, ...row])))(
    'Backup %s, missing %s: retain evidence and direct one deliberate status check', async (enabled, phase, status, pointer, held) => {
      const t = await recover(enabled, status);
      await losePost(t, phase);
      expect([visible(banner()), visible(q('restore-preview-output')), visible(t.refresh)]).toEqual([true, true, true]);
      expect([t.controller.active(), t.held(), stored()]).toEqual([true, held, pointer]);
      expect([available(t.submit), available(t.refresh), q('restore-archive-file').disabled]).toEqual([false, true, true]);
      expect(t.ports.onApplied).not.toHaveBeenCalled();
      expect(t.abort).not.toHaveBeenCalled();
      const finishing = phase === 'finish';
      expect(visible(q('restore-key-accounting-warning'))).toBe(finishing);
      const copy = feedback();
      const heading = q('staged-restore-error-heading').textContent;
      const next = q('staged-restore-error-next').textContent;
      t.ctx.state.retentionWriteBusy = true;
      t.controller.sync();
      expect(t.refresh.disabled).toBe(true);
      const blocked = feedback();
      t.ctx.state.retentionWriteBusy = false;
      t.controller.sync();
      expect(feedback()).toBe(copy);
      const calls = t.ports.fetch.mock.calls.length;
      const fresh = phase === 'apply' ? { ...interrupted, mode: 'additive' } : status;
      await t.read(finishing ? { ...applied, completion_pending: false } : fresh);
      expect(t.ports.fetch).toHaveBeenCalledTimes(calls + 1);
      const [url, options] = t.ports.fetch.mock.lastCall;
      expect([url, options.method || 'GET']).toEqual([path, 'GET']);
      expect(visible(banner())).toBe(false);
      expect(stored()).toEqual(pointer);
      expect(available(t.submit)).toBe(finishing);
      expect(t.ports.onApplied).not.toHaveBeenCalled();
      expect(t.ports.fetch.mock.calls.some(([request]) => request.endsWith('/jobs'))).toBe(false);
      expect.soft(heading).not.toBe('Restore interrupted');
      expect.soft(next).not.toBe('Choose a ZIP.');
      expect.soft(copy).not.toMatch(/Choose a ZIP|preview it again|Review the staged archive again|then resume|did not complete|nothing was written/i);
      expect.soft(copy).toMatch(finishing ? /Finish restore still needs completion evidence/ : /outcome unknown/i);
      expect.soft(copy).toMatch(finishing ? /completion could not be verified/i : /earlier files may already be written/i);
      expect.soft(copy).toContain('Do not reapply.');
      expect.soft(copy.match(/Refresh (?:restore )?status/gi)).toEqual(['Refresh restore status']);
      expect.soft(blocked).not.toMatch(/Refresh (?:restore )?status/i);
    });

  it.each(['actor', 'archive'])('ignores a late missing Apply reply after a change of %s', async boundary => {
    const t = await recover(false, plain);
    await review(t);
    const other = { ...job, sha256: 'b'.repeat(64) };
    t.apply.mockImplementationOnce(async () => {
      if (boundary === 'actor') t.ctx.state.auth.userId = 'another-owner';
      else localStorage.setItem(key, JSON.stringify(other));
      return missing;
    });
    await t.controller.apply();
    expect(t.apply).toHaveBeenCalledOnce();
    expect(visible(banner())).toBe(false);
    expect(stored()).toEqual(boundary === 'actor' ? selected : other);
    expect(t.ports.onApplied).not.toHaveBeenCalled();
  });

  it('keeps a different preview error and the shared missing-job catalog intact', async () => {
    const t = await recover(false, plain);
    t.review.mockResolvedValueOnce({ ...missing, json: async () => ({ code: 'RESTORE_JOB_HASH_MISMATCH' }) });
    await t.controller.preview();
    expect(visible(banner())).toBe(true);
    expect(banner().textContent).toContain('Archive could not be verified');
    expect(describeRestoreError(missing, await missing.json()).nextStep).toBe('Choose a ZIP.');
  });
});

describe('continuity cancellation', () => {
  const { serializeRestoreJobForRoute } = createRequire(import.meta.url)('../../lib/restore-job/serialization');
  const failed = code => JSON.parse(JSON.stringify(serializeRestoreJobForRoute({
    ...job, mode: null, status: 'failed', filesWritten: [], error: { code }, result: null,
    createdAt: 1000, previewedAt: 1001, appliedAt: null,
    continuityPlan: { archive_scope: 'keeper_continuity', archive_sha256: job.sha256, event_count: 1 }
  })));
  const cancelled = { ...job, status: 'aborted', mode: null, restore_scope: 'keeper_continuity',
    recovery_required: false, files_written_count: 0, error: null };
  afterEach(() => {
    while (disposed.length) disposed.pop()();
    vi.restoreAllMocks();
    localStorage.clear();
    document.body.replaceChildren();
  });

  it.each(['declined', 'incomplete', 'thrown', 'deferred'])('retries workspace hydration after %s without repeating Abort', async reason => {
    const t = mountTransition(false, job);
    const draft = document.querySelector('#baseline-form').appendChild(document.createElement('input'));
    draft.value = 'unsaved';
    const independent = document.querySelector('#config-form');
    t.ports.anySettingsFormDirty.mockReturnValue(true);
    t.ports.confirmDiscardSettingsChanges.mockResolvedValueOnce(reason !== 'declined').mockResolvedValueOnce(false);
    const hydration = Promise.withResolvers();
    const started = Promise.withResolvers();
    if (reason === 'deferred') t.ports.onApplied.mockImplementationOnce(() => {
      started.resolve();
      return hydration.promise;
    });
    if (reason === 'incomplete') t.ports.onApplied.mockResolvedValueOnce(false);
    if (reason === 'thrown') t.ports.onApplied.mockRejectedValueOnce(new Error('workspace offline'));
    await t.read(failed('KEEPER_CONTINUITY_CONFLICT'));
    t.status.mockResolvedValueOnce(ok(cancelled));
    const pending = t.controller.cancel();
    if (reason === 'deferred') {
      await started.promise;
      hydration.resolve(false);
    }
    await pending;
    const attempts = Number(reason !== 'declined');
    expect(t.status).toHaveBeenCalledTimes(2);
    expect(t.ports.onApplied).toHaveBeenCalledTimes(attempts);
    expect(t.ports.confirmDiscardSettingsChanges).toHaveBeenCalledTimes(1);
    expect([t.held(), independent.hasAttribute('inert'), stored(), draft.value]).toEqual([true, true, job, 'unsaved']);
    if (reason === 'incomplete') await t.controller.refresh();
    else {
      t.bind();
      await t.controller.recover();
    }
    expect([t.held(), available(t.refresh), available(t.cancel), stored(), draft.value]).toEqual([true, true, false, job, 'unsaved']);
    expect(t.ports.onApplied).toHaveBeenCalledTimes(attempts);
    t.ports.onApplied.mockImplementationOnce(async (_result, current) => {
      if (!current() || !t.held() || draft.value !== 'unsaved') return false;
      draft.value = 'reloaded';
      return true;
    });
    t.refresh.click();
    await t.idle();
    expect(t.abort).toHaveBeenCalledOnce();
    expect(t.status).toHaveBeenCalledTimes(2);
    expect(t.apply).not.toHaveBeenCalled();
    expect(t.ports.confirmDiscardSettingsChanges).toHaveBeenCalledTimes(3);
    expect(t.ports.onApplied).toHaveBeenCalledTimes(attempts + 1);
    expect([t.held(), independent.hasAttribute('inert'), stored(), draft.value]).toEqual([false, true, null, 'reloaded']);
  });

  it('keeps a newer archive and its hold when hydration finishes late', async () => {
    const t = mountTransition(false, job);
    const newer = { ...selected, sha256: 'b'.repeat(64) };
    await t.read(failed('KEEPER_CONTINUITY_CONFLICT'));
    t.status.mockResolvedValueOnce(ok(cancelled));
    const hydration = Promise.withResolvers();
    t.ports.onApplied.mockReturnValueOnce(hydration.promise);
    const pending = t.controller.cancel();
    await vi.waitFor(() => expect(t.ports.onApplied).toHaveBeenCalledOnce());
    expect(t.held()).toBe(true);
    localStorage.setItem(key, JSON.stringify(newer));
    hydration.resolve(true);
    await pending;
    expect([stored(), t.held(), t.abort.mock.calls.length, t.apply.mock.calls.length]).toEqual([newer, true, 1, 0]);
  });

  it.each([[false, 'EIO'], [true, 'EIO'], [false, 'KEEPER_CONTINUITY_APPLY_FAILED'], [true, 'KEEPER_CONTINUITY_APPLY_FAILED']])(
    'offers verified cancellation without ordinary no-write credit, setup=%s code=%s', async (setup, code) => {
      const t = mountTransition(setup, job);
      const status = failed(code);
      await t.read({ ...cancelled, status: 'applying' });
      await t.read(status, true);
      expectPaused(t);
      expect(confirmedNoWrites(status)).toBe(false);
      expect([available(t.cancel), stored()]).toEqual([true, job]);
      t.status.mockResolvedValueOnce(ok(cancelled));
      t.cancel.click();
      await vi.waitFor(() => expect(t.abort).toHaveBeenCalledOnce());
      await t.idle();
      expect([stored(), t.ports.onApplied.mock.calls.length, t.apply.mock.calls.length]).toEqual([null, Number(!setup), 0]);
    });

  it.each([{ mode: undefined }, { checkpoint_phase: 'publication' }, { recovery_required: true },
    { status: 'interrupted', mode: 'additive', recovery_required: true }])(
    'retains the hold for ambiguous legacy or checkpoint evidence %j', async override => {
      const t = mountTransition(false, job);
      await t.read({ ...cancelled, status: 'applying' });
      const status = { ...cancelled, status: 'failed', error: { code: 'EIO' }, ...override };
      await t.read(status);
      const offered = available(t.cancel);
      await t.controller.cancel();
      expectPaused(t);
      expect([offered, t.abort.mock.calls.length, confirmedNoWrites(status)]).toEqual([false, 0, false]);
    });
});
