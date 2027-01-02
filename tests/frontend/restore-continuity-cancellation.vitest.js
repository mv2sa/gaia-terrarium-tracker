import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { installBrowserCrypto, cleanupTestEnvironment } from './backup-owner-test-fixtures.js';
import { createStagedRestoreController } from '../../public/app/features/backup-restore/staged-restore.js';
import { createOnboardingRestoreController } from '../../public/app/features/backup-restore/onboarding-restore.js';
import {
  SELECTIVE_RESTORE_STORAGE_KEY as key, cancellationBlocked, confirmedNoWrites, confirmedCancellation
} from '../../public/app/features/backup-restore/restore-session.js';

const html = fs.readFileSync('public/html/14-tab-settings-data-protection-support-manage.html', 'utf8');
const job = { id: 'restore-one', sha256: 'a'.repeat(64) };
const scope = { ...job, mode: null, restore_scope: 'keeper_continuity', files_written_count: 0, recovery_required: false };
const failed = { ...scope, status: 'failed', error: { code: 'EIO' }, continuity_abort_allowed: true };
const aborted = { ...scope, status: 'aborted', error: null, continuity_abort_allowed: false };
const response = (body, status = 200) => ({ status, ok: status === 200, json: async () => body });
const saved = () => JSON.parse(localStorage.getItem(key));
let dispose;
afterEach(() => {
  dispose?.();
  dispose = null;
  localStorage.clear();
  document.body.replaceChildren();
});

function fixture(setup = false, pointer = job, transport) {
  localStorage.setItem(key, JSON.stringify(pointer));
  document.body.innerHTML = setup ? '<main></main>' : `${html}<form id="baseline-form"></form><form id="config-form" inert></form>`;
  const state = { backupAvailabilityKnown: true, activeTerrarium: 'fern', terrariumsRegistry: [{ id: 'fern' }],
    auth: { role: 'owner', userId: 'first' }, experimentalFeatures: { identityGeneration: 1 } };
  const status = vi.fn();
  const abort = vi.fn(async () => response({ id: job.id, status: 'aborted' }));
  const apply = vi.fn(async () => response({ success: true, job_id: job.id, archive_scope: 'keeper_continuity', additions: 1, no_ops: 0 }));
  const preview = vi.fn();
  const ports = {
    window, document, mount: document.querySelector('main'), onBack: vi.fn(), onBusyChange: vi.fn(), onComplete: vi.fn(),
    fetch: transport ?? (async (url, options) => {
      if (url.endsWith('/keys/status')) return response({ enabled: false });
      if (url.endsWith(`/${job.id}`)) return status();
      if (url.endsWith('/abort')) return abort();
      if (url.endsWith('/apply')) return apply(JSON.parse(options.body));
      if (url.endsWith('/preview')) return preview();
      throw new Error('Unexpected request');
    }),
    currentRole: () => 'owner', isExperimentalEnabled: () => true, isRecoveryAllowed: () => true,
    showToast: vi.fn(), showConfirmDialog: vi.fn(async () => true), anySettingsFormDirty: vi.fn(() => false),
    confirmDiscardSettingsChanges: vi.fn(async () => true), onApplied: vi.fn(async () => true),
    adoptProtectedJob: vi.fn(), isProtectedActive: () => false, syncExport: vi.fn(),
    getManagedRestoreSelections: () => [], confirmRestoreMaterial: vi.fn(), cancelRestoreMaterial: vi.fn(), refreshKeyStatus: vi.fn()
  };
  const controller = setup ? createOnboardingRestoreController({ state }, ports) : createStagedRestoreController({ state }, ports);
  if (setup) controller.open();
  dispose = setup ? controller.dispose : controller.bind();
  const held = () => document.getElementById('baseline-form').hasAttribute('inert');
  return { controller, state, ports, held, apply, abort, preview, status };
}

it.each([{ mode: undefined }, { checkpoint_phase: null }, { result: {} }, { files_written_count: '0' },
  { recovery_required: true }, { cleanup_warning: {} }, { applied_at: 123 }, { completion_pending: true },
  { protected_scope: 'protected_resident_profile' }, { restore_scope: undefined }, { live_writes_performed: false }])(
  'does not use an eligibility flag to override contradictory evidence: %j', change => {
    expect(cancellationBlocked({ ...failed, ...change })).toBe(true);
    expect(confirmedNoWrites({ ...failed, ...change })).toBe(false);
    expect(confirmedCancellation(failed, { ...aborted, ...change })).toBe(false);
  });

it.each([false, 'true', null, undefined])('requires affirmative server eligibility for a persistence failure: %j', allowed => {
  expect(cancellationBlocked({ ...failed, continuity_abort_allowed: allowed })).toBe(true);
});

it.each(['owner', 'enclosure', 'generation'])('requires fresh evidence after a change of %s', async change => {
  const t = fixture();
  t.status.mockResolvedValueOnce(response(failed)).mockResolvedValueOnce(response(aborted));
  t.ports.onApplied.mockResolvedValueOnce(false);
  await t.controller.recover();
  await t.controller.cancel();
  expect(t.held()).toBe(true);
  if (change === 'owner') t.state.auth.userId = 'second';
  if (change === 'enclosure') t.state.activeTerrarium = 'other';
  if (change === 'generation') t.state.experimentalFeatures.identityGeneration++;
  t.status.mockResolvedValueOnce(response({ code: 'RESTORE_JOB_NOT_FOUND' }, 404))
    .mockResolvedValueOnce(response({ ...aborted, sha256: 'b'.repeat(64) }))
    .mockResolvedValueOnce(response({ ...aborted, mode: undefined }))
    .mockResolvedValueOnce(response(aborted));
  for (let i = 0; i < 3; i++) {
    await t.controller.refresh();
    expect([t.held(), saved(), t.ports.onApplied.mock.calls.length]).toEqual([true, job, 1]);
  }
  await t.controller.refresh();
  expect(t.status).toHaveBeenCalledTimes(6);
  expect(t.ports.onApplied).toHaveBeenCalledTimes(2);
  expect([t.held(), saved(), t.abort.mock.calls.length, t.apply.mock.calls.length]).toEqual([false, null, 1, 0]);
});

it('keeps the frozen terminal evidence independent of the response and revokes a late workspace release', async () => {
  const t = fixture();
  const wire = { ...aborted };
  t.status.mockResolvedValueOnce(response(failed)).mockResolvedValueOnce(response(wire));
  t.ports.onApplied.mockResolvedValueOnce(false);
  await t.controller.recover();
  await t.controller.cancel();
  wire.mode = 'overwrite';
  t.ports.onApplied.mockImplementationOnce(async () => {
    t.state.activeTerrarium = 'other';
    return true;
  });
  await t.controller.refresh();
  expect(t.status).toHaveBeenCalledTimes(2);
  const [receipt, current] = t.ports.onApplied.mock.calls[1];
  expect(receipt).toMatchObject({ ...scope, status: 'aborted' });
  expect(Object.isFrozen(receipt)).toBe(true);
  expect([current(), t.held(), saved(), t.abort.mock.calls.length]).toEqual([false, true, job, 1]);
});

it.each([null, 'additive'])('Setup refuses interrupted continuity without offering Abort: %j', async mode => {
  const t = fixture(true);
  t.status.mockResolvedValueOnce(response({ ...scope, mode, status: 'interrupted', recovery_required: true }));
  await t.controller.recover();
  const cancel = document.getElementById('ob-restore-cancel');
  expect(cancel.hidden).toBe(true);
  cancel.click();
  expect(document.querySelector('.onboarding-restore-complete').hidden).toBe(true);
  expect(t.ports.showConfirmDialog).not.toHaveBeenCalled();
  expect(t.ports.onComplete).not.toHaveBeenCalled();
  expect([saved().id, t.apply.mock.calls.length, t.abort.mock.calls.length]).toEqual([job.id, 0, 0]);
});

it('offers only a fresh additive Resume after the pre-checkpoint lock interruption', async () => {
  const t = fixture();
  const interrupted = { ...scope, status: 'interrupted', recovery_required: true, continuity_abort_allowed: false };
  t.status.mockResolvedValueOnce(response(interrupted));
  t.preview.mockResolvedValueOnce(response({ ...interrupted, preview: {
    archive_scope: 'keeper_continuity', event_count: 1, additions: 1, no_ops: 0, conflicting_ids: []
  } }));
  await t.controller.recover();
  await t.controller.cancel();
  await t.controller.apply();
  expect([t.held(), t.abort.mock.calls.length, t.apply.mock.calls.length]).toEqual([true, 0, 0]);
  await t.controller.preview();
  expect(t.ports.showConfirmDialog).not.toHaveBeenCalled();
  await t.controller.apply();
  expect(t.ports.showConfirmDialog).toHaveBeenCalledOnce();
  expect(t.apply).toHaveBeenCalledWith(expect.objectContaining({ mode: 'additive', sha256: job.sha256 }));
  expect([t.held(), saved()]).toEqual([false, null]);
});

const require = createRequire(import.meta.url);
const { serializeRestoreJobForRoute } = require('../../lib/restore-job/serialization');
const { previewContinuityJob, applyContinuityJob } = require('../../lib/restore-job/continuity');
const { createKeeperContinuityService } = require('../../lib/services/keeper-continuity');
const { buildKeeperContinuityArchiveForEvents } = require('../../lib/continuity-archive');
const wire = record => JSON.parse(JSON.stringify(serializeRestoreJobForRoute(record)));

// Derive the status from the product's actual no-op merge and serializer.
// A hand-written applied mode would assume the very transition under test.
async function duplicate() {
  const notesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'continuity-peer-'));
  onTestFinished(() => fs.rmSync(notesDir, { force: true, recursive: true }));
  const continuityService = createKeeperContinuityService({ notesDir });
  const event = { event_id: '550e8400-e29b-41d4-a716-446655440000', timestamp: '2026-08-14T11:59:00.000Z',
    transition: 'self_owner_demoted', actor_label: 'Keeper', subject_label: 'Keeper' };
  await continuityService.applyMerge([event]);
  const { buffer } = await buildKeeperContinuityArchiveForEvents({ continuityService, eventIds: [event.event_id],
    generatedAt: '2026-08-14T12:00:00.000Z' });
  const pointer = { id: job.id, sha256: createHash('sha256').update(buffer).digest('hex') };
  const record = { ...pointer, status: 'previewed', createdAt: 1, previewedAt: 2, appliedAt: null,
    filesWritten: [], mode: null, error: null, result: null };
  const preview = await previewContinuityJob(record, buffer, continuityService);
  const prior = wire(record);
  let persisted;
  const result = await applyContinuityJob(record, buffer, {
    continuityService, nowFn: () => 3, persistJob: candidate => { persisted = wire(candidate); }
  });
  expect(result).toMatchObject({ success: true, additions: 0, no_ops: 1 });
  expect(persisted).toMatchObject({ ...pointer, status: 'applied', recovery_required: false });
  return { pointer, prior, preview, persisted };
}

const reviewButton = () => document.getElementById('btn-restore-dry-run');
const resumeButton = () => document.getElementById('btn-restore-apply');
const cancelButton = () => document.getElementById('btn-staged-restore-cancel');
const posts = t => [t.preview, t.apply, t.abort].map(mock => mock.mock.calls.length);
async function reconnect(t) {
  dispose();
  t.controller = createStagedRestoreController({ state: t.state }, t.ports);
  dispose = t.controller.bind();
  await t.controller.recover();
}

it.each(['lost Apply', 'late Cancel', 'lost Apply re-preview'])('hydrates the real duplicate publication after %s', async action => {
  const { pointer, prior, preview, persisted } = await duplicate();
  const t = fixture(false, pointer);
  t.status.mockResolvedValueOnce(response(prior)).mockResolvedValueOnce(response(persisted));
  t.preview.mockResolvedValueOnce(response({ ...prior, preview })).mockResolvedValueOnce(response({ ...persisted, preview }));
  t.apply.mockRejectedValueOnce(new Error('reply lost'));
  t.abort.mockResolvedValueOnce(response({ code: 'KEEPER_CONTINUITY_ABORT_FORBIDDEN' }, 409));
  await t.controller.recover();
  await t.controller.preview();
  const apply = action !== 'late Cancel';
  await (apply ? t.controller.apply() : t.controller.cancel());
  const sent = [1, Number(apply), Number(!apply)];
  expect(posts(t)).toEqual(sent);
  expect([t.held(), saved()?.sha256 === pointer.sha256]).toEqual([true, true]);
  const repeat = action === 'lost Apply re-preview';
  await (repeat ? t.controller.preview() : t.controller.refresh());
  expect(t.status).toHaveBeenCalledTimes(repeat ? 1 : 2);
  expect(posts(t)).toEqual([1 + Number(repeat), ...sent.slice(1)]);
  expect(t.ports.onApplied).toHaveBeenCalledOnce();
  expect([t.held(), saved()]).toEqual([false, null]);
});

const interrupted = { ...scope, status: 'interrupted', recovery_required: true, continuity_abort_allowed: false };
const reviewed = { ...scope, status: 'previewed', error: null, continuity_abort_allowed: true };
const preview = { archive_scope: 'keeper_continuity', event_count: 1, additions: 1, no_ops: 0, conflicting_ids: [] };

async function expectFreshReview(t, sent) {
  expect(posts(t)).toEqual(sent);
  expect([t.held(), saved()?.id, t.ports.onApplied.mock.calls.length]).toEqual([true, job.id, 0]);
  expect([resumeButton().disabled, cancelButton().hidden, reviewButton().disabled]).toEqual([true, true, false]);
  expect(t.controller.model.job).toMatchObject({ status: 'interrupted', mode: null });
  await t.controller.cancel();
  await t.controller.apply();
  expect(posts(t)).toEqual(sent);
  const decisions = t.ports.showConfirmDialog.mock.calls.length;
  await t.controller.preview();
  expect(t.ports.showConfirmDialog).toHaveBeenCalledTimes(decisions);
  expect(t.controller.model.job).toMatchObject({ status: 'interrupted', mode: null });
  expect([resumeButton().disabled, cancelButton().hidden, t.held()]).toEqual([false, true, true]);
  await t.controller.apply();
  expect(t.ports.showConfirmDialog).toHaveBeenCalledTimes(decisions + 1);
  expect(t.apply).toHaveBeenLastCalledWith({ mode: 'additive', sha256: job.sha256 });
  expect(posts(t)).toEqual([sent[0] + 1, sent[1] + 1, sent[2]]);
  expect([t.held(), saved(), t.ports.onApplied.mock.calls.length]).toEqual([false, null, 1]);
}

it.each(['material', 'write', 'material rebind', 'write rebind'])('keeps Resume unbound after %s', async phase => {
  const t = fixture();
  const local = phase.startsWith('material');
  const next = local ? interrupted : { ...interrupted, error: { code: 'EIO' } };
  t.status.mockResolvedValueOnce(response(interrupted)).mockResolvedValueOnce(response(next));
  t.preview.mockResolvedValueOnce(response({ ...interrupted, preview })).mockResolvedValueOnce(response({ ...next, preview }));
  if (!local) t.apply.mockResolvedValueOnce(response({ code: 'EIO', job_id: job.id }, 409));
  await t.controller.recover();
  await t.controller.preview();
  if (local) document.querySelector('[name="restore-material-source"][value="passphrase"]').click();
  await t.controller.apply();
  expect(t.ports.showConfirmDialog).toHaveBeenCalledOnce();
  expect(posts(t)).toEqual([1, Number(!local), 0]);
  expect([t.held(), saved()?.id, t.ports.onApplied.mock.calls.length]).toEqual([true, job.id, 0]);
  document.querySelector('[name="restore-material-source"][value="none"]').click();
  await (phase.endsWith('rebind') ? reconnect(t) : t.controller.refresh());
  expect(t.status).toHaveBeenCalledTimes(2);
  await expectFreshReview(t, [1, Number(!local), 0]);
});

it.each(['refused', 'lost rebind', 'lost then failed Resume'])('recovers the peer lock after Cancel: %s', async phase => {
  const t = fixture();
  t.status.mockResolvedValueOnce(response(reviewed)).mockResolvedValue(response(interrupted));
  t.preview.mockResolvedValue(response({ ...interrupted, preview }));
  if (phase === 'refused') t.abort.mockResolvedValueOnce(response({ code: 'KEEPER_CONTINUITY_ABORT_FORBIDDEN' }, 409));
  else t.abort.mockRejectedValueOnce(new Error('Abort reply lost'));
  await t.controller.recover();
  await t.controller.cancel();
  expect(posts(t)).toEqual([0, 0, 1]);
  expect([t.held(), saved()?.id]).toEqual([true, job.id]);
  await (phase === 'lost rebind' ? reconnect(t) : t.controller.refresh());
  const retry = phase === 'lost then failed Resume';
  if (retry) {
    t.apply.mockResolvedValueOnce(response({ code: 'EIO', job_id: job.id }, 409));
    await t.controller.preview();
    await t.controller.apply();
    await reconnect(t);
  }
  expect(t.status).toHaveBeenCalledTimes(retry ? 3 : 2);
  await expectFreshReview(t, [Number(retry), Number(retry), 1]);
});

it.each(['acknowledged', 'bound', 'wrong archive'])('rejects a contradictory unbound interruption: %s', async phase => {
  const t = fixture();
  const bound = phase === 'bound';
  const prior = bound ? { ...interrupted, mode: 'additive', checkpoint_phase: 'roll_forward_boundary' } : reviewed;
  const next = phase === 'wrong archive' ? { ...interrupted, sha256: 'b'.repeat(64) } : interrupted;
  t.status.mockResolvedValueOnce(response(prior)).mockResolvedValueOnce(response(next));
  t.preview.mockResolvedValue(response({ ...next, preview }));
  if (phase === 'wrong archive') t.abort.mockRejectedValueOnce(new Error('lost'));
  await t.controller.recover();
  if (!bound) await t.controller.cancel();
  if (phase !== 'acknowledged') await t.controller.refresh();
  expect(t.status).toHaveBeenCalledTimes(2);
  await t.controller.preview();
  await t.controller.apply();
  expect([t.held(), saved()?.id, resumeButton().disabled]).toEqual([true, job.id, true]);
  expect([t.abort.mock.calls.length, t.apply.mock.calls.length, t.ports.onApplied.mock.calls.length]).toEqual([Number(!bound), 0, 0]);
});

it.each([{ checkpoint_phase: 'publication' }, { applied_at: 3 }, { result: {} }, { cleanup_warning: {} },
  { live_writes_performed: false }, { files_written: [] }, { continuity_abort_allowed: true }, { mode: undefined }])(
  'a sent Abort cannot accept conflicting interruption evidence %j', async extra => {
    const t = fixture();
    t.status.mockResolvedValueOnce(response(reviewed)).mockResolvedValueOnce(response({ ...interrupted, ...extra }));
    t.abort.mockRejectedValueOnce(new Error('reply lost'));
    await t.controller.recover();
    await t.controller.cancel();
    await t.controller.refresh();
    expect([t.held(), reviewButton().disabled, resumeButton().disabled, cancelButton().hidden]).toEqual([true, true, true, true]);
    expect([saved()?.id, t.ports.onApplied.mock.calls.length, ...posts(t)]).toEqual([job.id, 0, 0, 0, 1]);
  });

it('keeps an explicit already-applied refusal through a rebind and delayed null interruption', async () => {
  const t = fixture();
  t.status.mockResolvedValueOnce(response(reviewed)).mockResolvedValueOnce(response(interrupted));
  t.abort.mockResolvedValueOnce(response({ code: 'RESTORE_JOB_ALREADY_APPLIED' }, 409));
  await t.controller.recover();
  await t.controller.cancel();
  await reconnect(t);
  expect([t.held(), reviewButton().disabled, resumeButton().disabled]).toEqual([true, true, true]);
  expect([saved()?.id, t.ports.onApplied.mock.calls.length, ...posts(t)]).toEqual([job.id, 0, 0, 0, 1]);
});

it('accepts a fresh unbound review directly after a failed Resume', async () => {
  const t = fixture();
  t.status.mockResolvedValueOnce(response(interrupted));
  t.preview.mockResolvedValue(response({ ...interrupted, preview }));
  t.apply.mockResolvedValueOnce(response({ code: 'EIO', job_id: job.id }, 409));
  await t.controller.recover();
  await t.controller.preview();
  await t.controller.apply();
  expect(saved()).toEqual(job);
  await expectFreshReview(t, [1, 1, 0]);
  expect(t.status).toHaveBeenCalledOnce();
});

const { createRoutesBackupFixtures } = require('../routes-backup-demo-fixtures');
const { restoreLockPath, restoreJobPaths, acquireRestoreLock } = require('../../lib/restore-jobs');

// Keep transport and disk real, including the exact status, preview and
// completion-only payloads. Only the surrounding Settings ports are synthetic.
async function settingsRoute(start = 'review', replyFor = response) {
  const f = createRoutesBackupFixtures('settings-continuity');
  onTestFinished(f.cleanTestDir);
  f.resetFixtures();
  const event = { event_id: '550e8400-e29b-41d4-a716-446655440000', timestamp: '2026-08-14T11:59:00.000Z',
    transition: 'self_owner_demoted', actor_label: 'Keeper', subject_label: 'Keeper' };
  const source = createKeeperContinuityService({ notesDir: path.join(f.testDir, 'source') });
  await source.applyMerge([event]);
  const { buffer } = await buildKeeperContinuityArchiveForEvents({ continuityService: source,
    eventIds: [event.event_id], generatedAt: '2026-08-14T12:00:00.000Z' });
  const target = createKeeperContinuityService({ notesDir: f.notesDir });
  const merge = vi.spyOn(target, 'applyMergeAtBoundary');
  onTestFinished(() => merge.mockRestore());
  function mount() {
    // The shared Express fixture uses jest.fn while building its ports.
    vi.stubGlobal('jest', { fn: vi.fn });
    try { return f.mountedBackup({ continuityService: target, nowFn: Date.now }); }
    finally { vi.unstubAllGlobals(); }
  }
  let server = mount();
  const base = '/api/backup/restore/jobs';
  const upload = async () => {
    const { body: { id, sha256 } } = await server.client.post(base).attach('archive', buffer, 'history.zip').expect(201);
    return { id, sha256 };
  };
  const pointer = await upload(), sibling = await upload();
  const url = `${base}/${pointer.id}`;
  const dir = server.router.restoreStagingDir;
  const lock = restoreLockPath(dir);
  const { recordPath } = restoreJobPaths(dir, pointer.id);
  const peer = server.client;
  await peer.post(`${base}/${sibling.id}/preview`).send({}).expect(200);
  const siblingBefore = fs.readFileSync(restoreJobPaths(dir, sibling.id).recordPath);
  if (start !== 'upload') await peer.post(`${url}/preview`).send({}).expect(200);
  if (start === 'interrupted') acquireRestoreLock(lock, pointer.id);
  const remount = () => { server = mount(); };
  if (start !== 'review') remount();
  const requests = [];
  const transport = async (route, options) => {
    const body = options.body && JSON.parse(options.body);
    const reply = options.method === 'POST' ? await server.client.post(route).send(body) : await server.client.get(route);
    requests.push({ route, body, status: reply.status, reply: reply.body });
    return replyFor(reply.body, reply.status, route);
  };
  const applied = () => requests.filter(r => r.route === `${url}/apply`);
  const payload = { sha256: pointer.sha256, mode: 'additive' };
  const t = fixture(false, start === 'upload' ? { ...pointer, mode: 'additive' } : pointer, transport);
  await t.controller.recover();
  async function settled() {
    expect([t.held(), saved(), t.ports.onApplied.mock.calls.length]).toEqual([false, null, 1]);
    expect(merge).toHaveBeenCalledTimes(1);
    expect(server.router.restoreBlocked()).toBe(false);
    expect(fs.readdirSync(dir).filter(name => name.startsWith('restore.lock'))).toEqual([]);
    expect(fs.readFileSync(restoreJobPaths(dir, sibling.id).recordPath)).toEqual(siblingBefore);
    expect((await server.client.get(url).expect(200)).body.completion_pending).toBeUndefined();
    const result = await server.client.post(`${base}/${sibling.id}/apply`).send({ mode: 'additive', sha256: sibling.sha256 }).expect(200);
    expect(result.body).toMatchObject({ job_id: sibling.id, success: true, additions: 0, no_ops: 1 });
    expect((await target.snapshot()).events).toEqual([event]);
  }
  return { t, pointer, peer, url, payload, recordPath, lock, remount, applied, requests, settled };
}

async function interruptRelease(s, renamed, action) {
  const { renameSync } = fs;
  let release;
  const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (from !== s.lock) return renameSync(from, to);
    release = to;
    if (renamed) renameSync(from, to);
    throw new Error('interrupted release');
  });
  try { await action(); } finally { spy.mockRestore(); }
  expect(release).toBe(`${s.lock}.releasing-${s.pointer.id}-${process.pid}`);
  expect(fs.existsSync(release)).toBe(renamed);
  return release;
}

async function finishFromSettings(s) {
  const { t, pointer, payload, recordPath, applied } = s;
  const before = fs.readFileSync(recordPath);
  const sent = applied().length;
  await t.controller.refresh();
  expect(saved()).toEqual({ ...pointer, mode: 'additive', completion_pending: true });
  expect([resumeButton().textContent, resumeButton().disabled, cancelButton().hidden]).toEqual(['Finish restore', false, true]);
  expect([applied().length, t.held(), t.ports.onApplied.mock.calls.length]).toEqual([sent, true, 0]);
  await t.controller.apply();
  expect(t.ports.showConfirmDialog).toHaveBeenLastCalledWith(expect.objectContaining({ confirmLabel: 'Finish restore' }));
  expect(applied()).toHaveLength(sent + 1);
  expect(applied().at(-1)).toMatchObject({ status: 200, reply: { idempotent_replay: true, additions: 1 } });
  expect(applied().at(-1).body).toEqual({ ...payload, completion_only: true });
  expect(fs.readFileSync(recordPath)).toEqual(before);
  await s.settled();
}

it.each(['before rename', 'after rename and remount'])('Settings finishes a publication interrupted %s', async phase => {
  const s = await settingsRoute();
  const renamed = phase.startsWith('after');
  await s.t.controller.preview();
  await interruptRelease(s, renamed, () => s.t.controller.apply());
  expect(s.applied().map(r => [r.body, r.status])).toEqual([[s.payload, 500]]);
  expect([s.t.held(), s.t.ports.onApplied.mock.calls.length]).toEqual([true, 0]);
  if (renamed) s.remount();
  await finishFromSettings(s);
});

it('Settings consumes clean continuity success directly without Finish', async () => {
  const s = await settingsRoute();
  await s.t.controller.preview();
  await s.t.controller.apply();
  expect(s.applied().map(r => [r.body, r.status])).toEqual([[s.payload, 200]]);
  await s.settled();
});

it('Settings keeps a changed release on hold and can Finish when the original returns', async () => {
  const s = await settingsRoute();
  const { t } = s;
  await t.controller.preview();
  const release = await interruptRelease(s, true, () => t.controller.apply());
  const held = path.join(path.dirname(release), 'held');
  fs.renameSync(release, held);
  fs.copyFileSync(held, release);
  s.remount();
  await t.controller.refresh();
  await t.controller.apply();
  expect(s.applied().at(-1)).toMatchObject({ status: 409, body: { completion_only: true } });
  expect(fs.readFileSync(release)).toEqual(fs.readFileSync(held));
  expect([t.held(), saved().completion_pending, t.ports.onApplied.mock.calls.length]).toEqual([true, true, 0]);
  fs.unlinkSync(release);
  fs.renameSync(held, release);
  await finishFromSettings(s);
});

it('Settings holds a stale upload during a read failure and finishes the verified peer publication', async () => {
  const s = await settingsRoute('upload');
  await s.peer.post(`${s.url}/preview`).send({}).expect(200);
  await interruptRelease(s, false, () => s.peer.post(`${s.url}/apply`).send(s.payload).expect(500));
  const before = [s.recordPath, s.lock].map(file => fs.readFileSync(file));
  const { readFileSync } = fs;
  const read = vi.spyOn(fs, 'readFileSync').mockImplementation((file, ...args) => {
    if (file === s.recordPath) throw new Error('unavailable');
    return readFileSync(file, ...args);
  });
  try {
    await s.t.controller.cancel();
    await s.t.controller.refresh();
  } finally { read.mockRestore(); }
  expect(s.requests.slice(-2).map(r => [r.route, r.status])).toEqual([[`${s.url}/abort`, 409], [s.url, 409]]);
  expect([s.recordPath, s.lock].map(file => fs.readFileSync(file))).toEqual(before);
  expect([s.t.held(), saved().id, s.applied().length]).toEqual([true, s.pointer.id, 0]);
  await finishFromSettings(s);
});

function peerPointer(pointer) {
  localStorage.setItem(key, JSON.stringify(pointer));
  window.dispatchEvent(new Event('storage'));
}

it.each(['refresh', 'rebind'])('keeps verified null after tentative peer selection and declined material through %s', async phase => {
  installBrowserCrypto();
  onTestFinished(cleanupTestEnvironment);
  const s = await settingsRoute('interrupted');
  const { t, pointer } = s;
  await t.controller.preview();
  peerPointer({ ...pointer, mode: 'additive' });
  expect(t.controller.model.job).toMatchObject({ status: 'interrupted', mode: null });
  expect([t.held(), resumeButton().disabled]).toEqual([true, true]);
  await t.controller.refresh();
  await t.controller.preview();
  document.querySelector('[name="restore-material-source"][value="recovery-file"]').click();
  const bytes = new TextEncoder().encode('synthetic recovery file');
  Object.defineProperty(document.getElementById('restore-recovery-file'), 'files', {
    configurable: true, value: [{ size: bytes.length, arrayBuffer: async () => bytes.slice().buffer }]
  });
  t.ports.confirmRestoreMaterial.mockResolvedValueOnce(null);
  await t.controller.apply();
  expect(t.ports.confirmRestoreMaterial).toHaveBeenCalledWith(expect.objectContaining({ phase: 'apply', jobId: pointer.id }));
  expect([s.applied().length, t.held(), saved()]).toEqual([0, true, pointer]);
  document.querySelector('[name="restore-material-source"][value="none"]').click();
  peerPointer({ ...pointer, mode: 'additive' });
  await (phase === 'refresh' ? t.controller.refresh() : reconnect(t));
  expect(t.controller.model.job).toMatchObject({ status: 'interrupted', mode: null });
  expect([resumeButton().disabled, cancelButton().hidden, reviewButton().disabled]).toEqual([true, true, false]);
  await t.controller.preview();
  expect(t.ports.showConfirmDialog).toHaveBeenCalledOnce();
  expect(t.controller.model.job.mode).toBeNull();
  await t.controller.apply();
  expect(t.ports.showConfirmDialog).toHaveBeenCalledTimes(2);
  expect(t.ports.showConfirmDialog).toHaveBeenLastCalledWith(expect.objectContaining({ confirmLabel: 'Resume restore' }));
  expect(s.applied().map(r => [r.body, r.status])).toEqual([[s.payload, 200]]);
  await s.settled();
});

it('a tentative selection cannot hide verified progress or overwrite a newer archive', async () => {
  const s = await settingsRoute('interrupted');
  const { t, pointer } = s;
  peerPointer({ ...pointer, mode: 'additive' });
  await interruptRelease(s, false, () => s.peer.post(`${s.url}/apply`).send(s.payload).expect(500));
  await t.controller.refresh();
  expect(t.controller.model.job).toMatchObject({ status: 'applied', mode: 'additive', completion_pending: true });
  const next = { ...job, mode: 'overwrite' };
  peerPointer(next);
  await t.controller.apply();
  await t.controller.refresh();
  expect([saved(), t.held(), s.applied().length, t.ports.onApplied.mock.calls.length]).toEqual([next, true, 0, 0]);
  expect(fs.existsSync(s.lock)).toBe(true);
});

it('Settings can Finish the peer publication from the interrupted view without replaying the merge', async () => {
  const s = await settingsRoute('interrupted');
  peerPointer({ ...s.pointer, mode: 'additive' });
  await interruptRelease(s, false, () => s.peer.post(`${s.url}/apply`).send(s.payload).expect(500));
  const lock = fs.readFileSync(s.lock);
  await s.t.controller.refresh();
  expect(s.t.controller.model.job).toMatchObject({ status: 'applied', mode: 'additive', completion_pending: true });
  expect(fs.readFileSync(s.lock)).toEqual(lock);
  expect(s.applied()).toHaveLength(0);
  await finishFromSettings(s);
});

it('a stale review keeps Finish owed when the peer release disappears before the final sync', async () => {
  const s = await settingsRoute();
  s.remount();
  const release = await interruptRelease(s, true, () => s.peer.post(`${s.url}/apply`).send(s.payload).expect(500));
  const record = fs.readFileSync(s.recordPath);
  await s.t.controller.refresh();
  const dir = fs.statSync(path.dirname(release));
  const { fsyncSync } = fs;
  const sync = vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
    const stat = fs.fstatSync(fd);
    if (stat.dev === dir.dev && stat.ino === dir.ino && !fs.existsSync(release)) throw new Error('lost release sync');
    return fsyncSync(fd);
  });
  try { await s.t.controller.apply(); } finally { sync.mockRestore(); }
  expect(s.applied().at(-1)).toMatchObject({ status: 409, body: { completion_only: true } });
  expect([fs.existsSync(release), s.t.held(), s.t.ports.onApplied.mock.calls.length]).toEqual([false, true, 0]);
  await s.t.controller.refresh();
  expect(s.requests.at(-1)).toMatchObject({ route: s.url, status: 200, reply: { status: 'applied', completion_pending: true } });
  expect(fs.readFileSync(s.recordPath)).toEqual(record);
  await finishFromSettings(s);
});

async function lostRecordReply(s, status, action) {
  const { renameSync, readFileSync } = fs;
  let installed;
  let missed = false;
  const rename = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    renameSync(from, to);
    if (to === s.recordPath && JSON.parse(readFileSync(to)).status === status) {
      installed = readFileSync(to);
      throw new Error('lost acknowledgement');
    }
  });
  const read = vi.spyOn(fs, 'readFileSync').mockImplementation((file, ...args) => {
    if (installed && file === s.recordPath) { missed = true; throw new Error('lost readback'); }
    return readFileSync(file, ...args);
  });
  try { await action(); } finally { read.mockRestore(); rename.mockRestore(); }
  expect([missed, fs.readFileSync(s.recordPath)]).toEqual([true, installed]);
  expect(s.requests.at(-1).status).toBeGreaterThanOrEqual(400);
  return installed;
}

it.each(['Refresh', 'immediate'])('Settings can Cancel an installed first review after lost readback: %s', async next => {
  const s = await settingsRoute('upload');
  const { t } = s;
  const installed = await lostRecordReply(s, 'previewed', () => t.controller.preview());
  const refreshed = next === 'Refresh';
  if (refreshed) await t.controller.refresh();
  expect(t.controller.model.job.status).toBe(refreshed ? 'previewed' : 'uploaded');
  expect(t.controller.model.job.continuity_abort_allowed).toBe(refreshed ? true : undefined);
  expect([cancelButton().hidden, cancelButton().disabled, fs.readFileSync(s.recordPath)]).toEqual([false, false, installed]);
  await t.controller.cancel();
  expect(s.requests.filter(r => r.route === `${s.url}/preview`)).toHaveLength(1);
  expect(s.requests.slice(-2).map(r => [r.route, r.status, r.reply.status]))
    .toEqual([[`${s.url}/abort`, 200, 'aborted'], [s.url, 200, 'aborted']]);
  expect([s.applied().length, fs.existsSync(s.recordPath), fs.existsSync(s.lock)]).toEqual([0, false, false]);
  expect([saved(), t.held(), t.ports.onApplied.mock.calls.length]).toEqual([null, false, 1]);
});

it.each(['live', 'remount'])('Settings finishes a durable publication after failed acknowledgement and readback: %s', async phase => {
  const s = await settingsRoute();
  await s.t.controller.preview();
  const installed = await lostRecordReply(s, 'applied', () => s.t.controller.apply());
  expect([s.t.held(), fs.existsSync(s.lock), s.t.ports.onApplied.mock.calls.length]).toEqual([true, true, 0]);
  if (phase === 'remount') s.remount();
  await finishFromSettings(s);
  expect(fs.readFileSync(s.recordPath)).toEqual(installed);
});

it.each(['initial', 'renamed', 'unlinked'])('Settings retains the hold through a clean release fault: %s', async phase => {
  const s = await settingsRoute();
  const { t, lock, recordPath } = s;
  await t.controller.preview();
  const { lstatSync, renameSync, fsyncSync } = fs;
  const directory = fs.statSync(path.dirname(lock));
  let failed = false;
  let renamed;
  const read = vi.spyOn(fs, 'lstatSync').mockImplementation((file, ...args) => {
    if (!failed && String(file).endsWith('/keeper-continuity/events.json') && fs.existsSync(lock)) {
      failed = true;
      throw Object.assign(new Error('preflight failed'), { code: 'EIO' });
    }
    return lstatSync(file, ...args);
  });
  const rename = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (from !== lock) return renameSync(from, to);
    if (phase === 'initial') throw new Error('rename refused');
    renameSync(from, to);
    renamed = to;
    if (phase === 'renamed') throw new Error('rename interrupted');
  });
  const sync = vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
    const stat = fs.fstatSync(fd);
    if (renamed && !fs.existsSync(renamed) && stat.dev === directory.dev && stat.ino === directory.ino) {
      throw new Error('release sync lost');
    }
    return fsyncSync(fd);
  });
  try { await t.controller.apply(); } finally { sync.mockRestore(); rename.mockRestore(); read.mockRestore(); }
  expect([failed, fs.existsSync(lock), renamed && fs.existsSync(renamed)])
    .toEqual([true, phase === 'initial', phase === 'initial' ? undefined : phase === 'renamed']);
  const before = fs.readFileSync(recordPath);
  expect(JSON.parse(before).continuityRelease.owner.digest).toHaveLength(64);
  s.remount();
  await t.controller.refresh();
  expect(t.controller.model.job).toMatchObject({ status: 'interrupted', mode: null, continuity_abort_allowed: false });
  expect([cancelButton().hidden, resumeButton().disabled, t.held(), t.ports.onApplied.mock.calls.length]).toEqual([true, true, true, 0]);
  expect(fs.readFileSync(recordPath)).toEqual(before);
  await t.controller.preview();
  expect([JSON.parse(fs.readFileSync(recordPath)).continuityRelease, s.applied().length, t.held()]).toEqual([undefined, 1, true]);
  expect([resumeButton().textContent, resumeButton().disabled, cancelButton().hidden]).toEqual(['Resume restore', false, true]);
  await t.controller.apply();
  expect(t.ports.showConfirmDialog).toHaveBeenLastCalledWith(expect.objectContaining({ confirmLabel: 'Resume restore' }));
  expect(s.applied().at(-1)).toMatchObject({ body: s.payload, status: 200, reply: { additions: 1, no_ops: 0 } });
  await s.settled();
});

it.each(['delivered', 'lost'])('Refresh after %s clean re-review still requires fresh review and Resume', async phase => {
  let lose = false;
  const s = await settingsRoute('review', (body, status, route) => {
    if (lose && route.endsWith('/preview')) throw new Error('synthetic response loss');
    return response(body, status);
  });
  const { t, lock, recordPath } = s;
  const { lstatSync } = fs;
  let failed = false;
  const read = vi.spyOn(fs, 'lstatSync').mockImplementation((file, ...args) => {
    if (!failed && String(file).endsWith('/keeper-continuity/events.json') && fs.existsSync(lock)) {
      failed = true;
      throw Object.assign(new Error('synthetic preflight interruption'), { code: 'EIO' });
    }
    return lstatSync(file, ...args);
  });
  try { await interruptRelease(s, false, () => s.peer.post(`${s.url}/apply`).send(s.payload)); }
  finally { read.mockRestore(); }
  expect([failed, JSON.parse(fs.readFileSync(recordPath)).continuityRelease.binding.length]).toEqual([true, 64]);
  await t.controller.refresh();
  expect(t.controller.model.job).toMatchObject({ status: 'interrupted', mode: null });
  lose = phase === 'lost';
  await t.controller.preview();
  lose = false;
  expect(s.requests.at(-1)).toMatchObject({ status: 200, reply: { status: 'previewed', continuity_abort_allowed: true } });
  expect(resumeButton().disabled).toBe(phase === 'lost');
  const cleared = fs.readFileSync(recordPath);
  expect([JSON.parse(cleared).continuityRelease, fs.existsSync(lock)]).toEqual([undefined, false]);
  await t.controller.refresh();
  expect(s.requests.at(-1)).toMatchObject({ route: s.url, reply: { status: 'previewed', mode: null, recovery_required: false } });
  expect(t.controller.model.job).toMatchObject({ status: 'interrupted', mode: null, continuity_abort_allowed: false });
  expect([t.held(), reviewButton().disabled, resumeButton().disabled, cancelButton().hidden]).toEqual([true, false, true, true]);
  await t.controller.apply();
  await t.controller.cancel();
  expect([s.applied().length, t.ports.showConfirmDialog.mock.calls.length, saved(), fs.readFileSync(recordPath)])
    .toEqual([0, 0, s.pointer, cleared]);
  await t.controller.preview();
  expect([resumeButton().textContent, resumeButton().disabled, t.held()]).toEqual(['Resume restore', false, true]);
  await t.controller.apply();
  expect(t.ports.showConfirmDialog).toHaveBeenCalledOnce();
  expect(t.ports.showConfirmDialog).toHaveBeenCalledWith(expect.objectContaining({ confirmLabel: 'Resume restore' }));
  expect(s.applied().map(r => [r.body, r.status])).toEqual([[s.payload, 200]]);
  await s.settled();
});

it.each(['permission', 'mode', 'checkpoint', 'scope', 'new reference'])('clean Refresh cannot adopt contrary %s', async phase => {
  const t = fixture();
  t.status.mockResolvedValueOnce(response(interrupted));
  await t.controller.recover();
  const next = { id: 'newer', sha256: 'b'.repeat(64) };
  const changes = { permission: { continuity_abort_allowed: false }, mode: { mode: 'additive' },
    checkpoint: { checkpoint_phase: 'publication' }, scope: { restore_scope: 'selective' } };
  if (phase === 'new reference') peerPointer(next);
  t.status.mockResolvedValueOnce(response({ ...reviewed, ...changes[phase] }));
  await t.controller.refresh();
  await t.controller.apply();
  await t.controller.cancel();
  expect([saved(), t.held(), t.apply.mock.calls.length, t.abort.mock.calls.length, t.ports.onApplied.mock.calls.length])
    .toEqual([phase === 'new reference' ? next : job, true, 0, 0, 0]);
});

import { registerRecoveryTransitions } from './restore-recovery-transitions.js';
registerRecoveryTransitions({
  fixture, reconnect, settingsRoute, interruptRelease, saved, response, job, interrupted, failed, posts,
  reviewButton, resumeButton, cancelButton
});

async function selectiveRoute(installed) {
  const f = createRoutesBackupFixtures('selective-finish');
  onTestFinished(f.cleanTestDir);
  f.resetFixtures();
  function mount() {
    vi.stubGlobal('jest', { fn: vi.fn });
    try { return f.mountedBackup({ nowFn: Date.now }); }
    finally { vi.unstubAllGlobals(); }
  }
  const origin = mount();
  const base = '/api/backup/restore/jobs';
  const { buffer } = await f.createBackupArchive({ notesDir: f.notesDir, registry: f.loadRegistry(),
    selection: { terrariums: ['primary'], categories: ['core'] } });
  const upload = async () => (await origin.client.post(base).attach('archive', buffer, 'synthetic.zip').expect(201)).body;
  const { id, sha256 } = await upload();
  const sibling = await upload();
  const dir = origin.router.restoreStagingDir;
  const { recordPath } = restoreJobPaths(dir, id);
  const lock = restoreLockPath(dir);
  const url = `${base}/${id}`;
  const preview = await origin.client.post(`${url}/preview`).send({}).expect(200);
  const { renameSync } = fs;
  const rename = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (to === recordPath && JSON.parse(fs.readFileSync(from)).status === 'applied') {
      if (installed) renameSync(from, to);
      throw new Error('synthetic terminal acknowledgement');
    }
    return renameSync(from, to);
  });
  const mode = 'overwrite';
  let published;
  try {
    published = await origin.client.post(`${url}/apply`).send({ mode, sha256, review_id: preview.body.review_id }).expect(200);
  } finally { rename.mockRestore(); }
  expect(published.body.persistence_warning.code).toBe('RESTORE_APPLY_PERSIST_FAILED');
  const expected = JSON.parse(JSON.stringify(origin.router.restoreJobs.get(id)));
  const before = fs.readFileSync(recordPath);
  const files = [path.join(f.notesDir, 'primary', 'config.json'), path.join(f.notesDir, 'terrariums.json'),
    restoreJobPaths(dir, sibling.id).recordPath, restoreJobPaths(dir, sibling.id).uploadPath];
  const evidence = () => files.map(file => [fs.statSync(file).ino, fs.readFileSync(file)]);
  const original = evidence();
  const peer = mount();
  const requests = [];
  const transport = async (route, options) => {
    if (route.endsWith('/keys/status')) return response({ enabled: false });
    const body = options.body && JSON.parse(options.body);
    const reply = options.method === 'POST' ? await peer.client.post(route).send(body) : await peer.client.get(route);
    requests.push({ route, body, headers: options.headers, reply: reply.body, status: reply.status });
    return response(reply.body, reply.status);
  };
  function held() {
    expect([fs.readFileSync(recordPath), fs.existsSync(lock), evidence(), peer.router.restoreBlocked()])
      .toEqual([before, true, original, true]);
    expect(JSON.parse(before).status).toBe(installed ? 'applied' : 'applying');
  }
  function settled() {
    expect(requests.map(r => [r.route, r.status])).toEqual([[url, 200], [`${url}/apply`, 200]]);
    expect(requests[1].body).toEqual({ mode, sha256, completion_only: true });
    expect(requests[1].headers).toEqual({ 'Content-Type': 'application/json' });
    expect(requests[1].reply).toEqual({ ...expected.result, idempotent_replay: true });
    expect([JSON.parse(fs.readFileSync(recordPath)), fs.existsSync(lock), evidence()]).toEqual([expected, false, original]);
    expect([origin.router.restoreBlocked(), peer.router.restoreBlocked()]).toEqual([false, false]);
  }
  return { pointer: { id, sha256, mode, completion_pending: true }, requests, transport, held, settled };
}

it.each(['Settings', 'Setup', 'Settings installed', 'Setup installed'])('verified selective handoff to %s requires one explicit Finish', async surface => {
  const setup = surface.startsWith('Setup');
  const installed = surface.endsWith('installed');
  const s = await selectiveRoute(installed);
  const t = fixture(setup, installed ? s.pointer : { id: s.pointer.id, sha256: s.pointer.sha256 }, s.transport);
  await t.controller.recover();
  const button = setup ? document.getElementById('ob-restore-primary') : resumeButton();
  expect(s.requests).toHaveLength(1);
  expect(s.requests[0].reply).toMatchObject({ ...s.pointer, status: installed ? 'applied' : 'interrupted',
    recovery_required: !installed, restore_scope: 'selective' });
  expect([button.textContent, button.disabled, button.hidden, saved()]).toEqual(['Finish restore', false, false, s.pointer]);
  expect(t.ports.showConfirmDialog).not.toHaveBeenCalled();
  expect(t.ports.onApplied).not.toHaveBeenCalled();
  expect(t.ports.onComplete).not.toHaveBeenCalled();
  s.held();
  expect(setup ? document.querySelector('.onboarding-restore-complete').hidden : t.held()).toBe(true);
  if (setup) {
    const idle = new Promise(resolve => t.ports.onBusyChange.mockImplementation(busy => { if (!busy) resolve(); }));
    button.click();
    await idle;
  } else {
    await t.controller.apply();
  }
  expect(t.ports.showConfirmDialog).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ confirmLabel: 'Finish restore' }));
  expect(t.ports.confirmRestoreMaterial).not.toHaveBeenCalled();
  expect(t.ports.onComplete).not.toHaveBeenCalled();
  expect(t.ports.onApplied).toHaveBeenCalledTimes(Number(!setup));
  expect(setup ? document.querySelector('.onboarding-restore-complete').hidden : t.held()).toBe(false);
  s.settled();
});

it.each(['Settings', 'Setup'])('a contrary mode keeps the selective Finish pending in %s', async surface => {
  const setup = surface === 'Setup';
  const s = await selectiveRoute(false);
  const pointer = { ...s.pointer, mode: 'additive' };
  const t = fixture(setup, pointer, s.transport);
  await t.controller.recover();
  const button = setup ? document.getElementById('ob-restore-primary') : resumeButton();
  expect(button.hidden || button.disabled).toBe(true);
  expect(setup ? document.querySelector('.onboarding-restore-complete').hidden : t.held()).toBe(true);
  expect([saved(), s.requests.length, t.ports.showConfirmDialog.mock.calls.length]).toEqual([pointer, 1, 0]);
  s.held();
});
