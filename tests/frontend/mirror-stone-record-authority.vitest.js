import { afterEach, expect, it, vi } from 'vitest';
import { appState } from '../../public/app/app-state.js';
import { evidenceFixture, timelinePage } from './evidence-fixture.js';
import { setup as setupNotes, history, response, click, edit, el, submit, ready } from './notes-fixture.js';
import { setup as setupWeights, ready as weightReady, fill, submit as submitWeight } from './weight-fixture.js';
import { initializeExperimentalFeatures, recheckRecordAccount } from '../../public/app/features/experimental-features.js';
import { bindCaretakerNote, loadCaretakerNote } from '../../public/app/features/observations/caretaker-note.js';
import { invalidateEvidenceViews } from '../../public/app/features/evidence/paging.js';
import { loadTimeline } from '../../public/app/features/timeline/index.js';
import { bindCaretakerControls } from '../../public/app/features/observations/caretaker-controls.js';
import { closeCaretakerModal } from '../../public/app/features/core/caretaker-modal.js';

const actor = { enabled: true, authenticated: true, role: 'keeper', userId: 'keeper-a' };
const originalAuth = appState.auth;
let lifecycle, feature;
afterEach(() => {
  lifecycle?.abort();
  appState.auth = originalAuth;
  feature?.dispose(); feature = null;
  document.body.replaceChildren();
  vi.unstubAllGlobals(); vi.restoreAllMocks();
});

async function pendingLog({ demo = false, role = actor.role } = {}) {
  const ctx = evidenceFixture();
  ctx.state.auth = role === actor.role ? actor : { ...actor, role };
  appState.auth = ctx.state.auth;
  if (demo) Object.assign(ctx.state, { demoModeActive: true, demoTerrariumId: ctx.state.activeTerrarium, demoWorkspaceGeneration: 'a'.repeat(32) });
  ctx.deps.window = window;
  lifecycle = new AbortController();
  ctx.actions.invalidateEvidenceViews = vi.fn(options => invalidateEvidenceViews(ctx, options));
  ctx.actions.invalidateResidentNotes = vi.fn();
  ctx.actions.invalidateResidentWeights = vi.fn();
  ctx.actions.recheckRecordAccount = () => recheckRecordAccount(ctx);
  ctx.deps.showConfirmDialog = vi.fn(async () => false);
  const data = history([], { terrarium_id: ctx.state.activeTerrarium, date: ctx.state.selectedDate });
  delete data.resident_id;
  ctx.state.baselineFormTerrarium = ctx.state.activeTerrarium;
  ctx.state.currentBaseline = { context_epoch: data.context_epoch, residents: [{ id: 'fern', name: 'Private name' }] };
  const session = { id: actor.userId, demo, generation: ctx.state.demoWorkspaceGeneration, expired: false };
  const writes = [];
  ctx.deps.fetch.mockImplementation(async (path, options = {}) => {
    if (path === '/api/auth/status') return response({ enabled: true, authenticated: true, user: { id: session.id, role } });
    if (path === '/api/demo/status') return response({ provisioned: session.demo, generation: session.generation, expired: session.expired,
      terrariumId: ctx.state.activeTerrarium });
    if (path === '/api/experimental-features') return response({ features: { keeper_ai: false, blue_whale: false } });
    if (options.method === 'POST') { writes.push(options.body); throw new Error('Lost reply'); }
    return response(data);
  });
  await initializeExperimentalFeatures(ctx, { signal: lifecycle.signal });
  bindCaretakerNote(ctx);
  await loadCaretakerNote(ctx);
  const editor = ctx.state.caretakerResidentEditor;
  await editor.load();
  el('caretaker-note-target').value = 'fern';
  el('caretaker-note-target').dispatchEvent(new Event('change'));
  edit('txt-caretaker-note', 'Original private text');
  await editor.submit(vi.fn());
  expect(writes).toHaveLength(1);
  expect(editor.view.draft.operation).toBeTruthy();
  ctx.state.caretakerDrafts.set('other-date', 'Private enclosure draft');
  return { ctx, session, writes, editor };
}

function expectScrubbed(ctx) {
  expect(el('txt-caretaker-note').value).toBe('');
  expect(el('caretaker-note-target').textContent).not.toContain('Private name');
  expect(ctx.state.caretakerResidentEditor.view.draft).toBeNull();
  expect(ctx.state.caretakerDrafts.size).toBe(0);
  expect(ctx.state.caretakerResidentDrafts.size).toBe(0);
  expect(ctx.actions.invalidateResidentNotes).toHaveBeenCalledOnce();
  expect(ctx.actions.invalidateResidentWeights).toHaveBeenCalledOnce();
  expect(el('btn-save-note').disabled).toBe(true);
}

it.each(['account', 'Demo'])('verified %s change clears pending records without adopting the other identity', async transition => {
  const { ctx, session, editor, writes } = await pendingLog();
  if (transition === 'account') session.id = 'keeper-b'; else session.demo = true;
  ctx.deps.fetch.mockClear();
  window.dispatchEvent(new Event('focus'));
  await vi.waitFor(() => expect(ctx.state.experimentalFeatures.scopeChanged).toBe(true));
  expect(ctx.deps.fetch.mock.calls.map(([path]) => path)).toEqual(transition === 'account'
    ? ['/api/auth/status'] : ['/api/auth/status', '/api/demo/status']);
  expect(ctx.state.auth).toBe(actor);
  expectScrubbed(ctx);
  ctx.deps.fetch.mockClear();
  await loadCaretakerNote(ctx);
  await editor.load();
  await editor.submit(vi.fn());
  await loadTimeline(ctx, { editor: false });
  expect(ctx.deps.fetch).not.toHaveBeenCalled();
  expect(writes).toHaveLength(1);
});

it('retains exact retry information on unchanged identity and on a transient failure', async () => {
  const { ctx, editor, writes } = await pendingLog();
  const operation = editor.view.draft.operation;
  window.dispatchEvent(new Event('focus'));
  await vi.waitFor(() => expect(ctx.state.experimentalFeatures.request).toBeNull());
  ctx.deps.fetch.mockRejectedValueOnce(new Error('Offline'));
  window.dispatchEvent(new Event('focus'));
  await vi.waitFor(() => expect(ctx.state.experimentalFeatures.request).toBeNull());
  expect(ctx.actions.invalidateEvidenceViews).not.toHaveBeenCalled();
  expect(editor.view.draft.operation).toBe(operation);
  expect(el('txt-caretaker-note').value).toBe('Original private text');
  await editor.submit(vi.fn());
  expect(writes).toHaveLength(1);
  window.dispatchEvent(new Event('focus'));
  await vi.waitFor(() => expect(ctx.state.experimentalFeatures.request).toBeNull());
  await editor.submit(vi.fn());
  expect(writes).toEqual([writes[0], writes[0]]);
});

it.each(['cancel', 'offline', 'same', 'different'])('a voluntary account recheck never replays a resident note: %s', async outcome => {
  const { ctx, editor, writes, session } = await pendingLog();
  const operation = editor.view.draft.operation;
  const s = ctx.state.experimentalFeatures;
  ctx.deps.fetch.mockRejectedValueOnce(new Error('Offline'));
  window.dispatchEvent(new Event('focus'));
  await vi.waitFor(() => expect(s.request).toBeNull());
  ctx.deps.fetch.mockClear();
  ctx.deps.showConfirmDialog = vi.fn(async () => outcome !== 'cancel');
  if (outcome === 'offline') ctx.deps.fetch.mockRejectedValueOnce(new Error('Offline'));
  if (outcome === 'different') session.id = 'keeper-b';
  await editor.submit(vi.fn());
  expect(ctx.deps.showConfirmDialog).toHaveBeenCalledWith(expect.objectContaining({ confirmLabel: 'Recheck account' }));
  await vi.waitFor(() => expect(s.recordProbe).toBeNull());
  expect(ctx.deps.fetch.mock.calls.map(([path]) => path)).toEqual(outcome === 'cancel' ? []
    : outcome === 'same' ? ['/api/auth/status', '/api/demo/status'] : ['/api/auth/status']);
  expect(writes).toHaveLength(1);
  expect(s.recordCheckRequired).toBe(outcome !== 'same');
  expect(editor.view.draft?.operation).toBe(outcome === 'different' ? undefined : operation);
  expect(el('txt-caretaker-note').value).toBe(outcome === 'different' ? '' : 'Original private text');
});

it('waits for an in-progress recheck without a second prompt or submission', async () => {
  const { ctx, editor, writes } = await pendingLog();
  const check = Promise.withResolvers();
  ctx.deps.fetch.mockRejectedValueOnce(new Error('Offline'));
  window.dispatchEvent(new Event('focus'));
  const s = ctx.state.experimentalFeatures;
  await vi.waitFor(() => expect(s.request).toBeNull());
  ctx.deps.showConfirmDialog = vi.fn(async () => true);
  ctx.deps.fetch.mockClear().mockReturnValueOnce(check.promise);
  await editor.submit(vi.fn());
  await editor.submit(vi.fn());
  expect(ctx.deps.showConfirmDialog).toHaveBeenCalledOnce();
  expect(ctx.actions.showToast).toHaveBeenLastCalledWith(expect.stringMatching(/checking your account/i), 'info');
  expect(ctx.deps.fetch).toHaveBeenCalledOnce();
  check.resolve(response({ enabled: true, authenticated: true, user: { id: actor.userId, role: actor.role } }));
  await vi.waitFor(() => expect(s.recordCheckRequired).toBe(false));
  expect(writes).toHaveLength(1);
  await editor.submit(vi.fn());
  expect(writes).toEqual([writes[0], writes[0]]);
});

it('a superseded account prompt cannot start a check on the next visit', async () => {
  const { ctx, editor, writes } = await pendingLog();
  const s = ctx.state.experimentalFeatures;
  ctx.deps.fetch.mockRejectedValueOnce(new Error('Offline'));
  window.dispatchEvent(new Event('focus'));
  await vi.waitFor(() => expect(s.request).toBeNull());
  const dialog = Promise.withResolvers();
  ctx.deps.showConfirmDialog.mockReturnValueOnce(dialog.promise);
  await editor.submit(vi.fn());
  const signal = ctx.deps.showConfirmDialog.mock.calls[0][0].signal;
  window.dispatchEvent(new Event('focus'));
  await vi.waitFor(() => expect(s.request).toBeNull());
  expect(signal.aborted).toBe(true);
  ctx.deps.fetch.mockClear();
  dialog.resolve(true);
  await dialog.promise;
  expect(ctx.deps.fetch).not.toHaveBeenCalled();
  expect(writes).toHaveLength(1);
});

it.each(['account', 'Demo'])('returning during an older settings GET rechecks %s before any retry', async transition => {
  const { ctx, editor, session, writes } = await pendingLog();
  const flags = Promise.withResolvers();
  const nextAuth = Promise.withResolvers();
  const original = ctx.deps.fetch.getMockImplementation();
  let staleSignal;
  ctx.deps.fetch.mockImplementation((path, options) => {
    if (path === '/api/experimental-features') { staleSignal = options.signal; return flags.promise; }
    return original(path, options);
  });
  window.dispatchEvent(new Event('focus'));
  await vi.waitFor(() => expect(staleSignal).toBeDefined());
  if (transition === 'account') session.id = 'keeper-b'; else session.demo = true;
  ctx.deps.fetch.mockImplementationOnce(() => nextAuth.promise);
  window.dispatchEvent(new Event('focus'));
  try {
    expect(staleSignal.aborted).toBe(true);
    await editor.submit(vi.fn());
    expect(writes).toHaveLength(1);
    expect(editor.view.draft.operation).toBeTruthy();
  } finally {
    nextAuth.resolve(await original('/api/auth/status'));
    flags.resolve(response({ features: { keeper_ai: true, blue_whale: true } }));
  }
  await vi.waitFor(() => expect(ctx.state.experimentalFeatures.scopeChanged).toBe(true));
  expectScrubbed(ctx);
  expect(writes).toHaveLength(1);
  expect(ctx.state.experimentalFeatures.features.keeper_ai).toBeNull();
});

it.each(['account', 'Timeline denial'])('a stalled enclosure write releases the log immediately on %s and ignores late failure', async loss => {
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  const { ctx, session } = await pendingLog();
  const pending = Promise.withResolvers();
  const save = el('btn-save-note');
  const showToast = vi.fn();
  bindCaretakerControls(ctx, { lockBodyScroll: vi.fn(), showConfirmDialog: vi.fn(), showToast,
    apiPathForTerrarium: ctx.deps.apiPathForTerrarium, refreshTimeline: vi.fn() }, { signal: lifecycle.signal });
  el('caretaker-modal').hidden = false;
  el('caretaker-note-target').value = '';
  el('caretaker-note-target').dispatchEvent(new Event('change'));
  edit('txt-caretaker-note', 'Pending enclosure text');
  const post = vi.fn(() => pending.promise);
  vi.stubGlobal('fetch', post);
  save.click();
  await vi.waitFor(() => expect(post).toHaveBeenCalledOnce());
  expect(ctx.state.caretakerNoteSaving).toBe(true);
  expect(await closeCaretakerModal(false, ctx)).toBe(false);
  if (loss === 'account') {
    session.id = 'keeper-b';
    window.dispatchEvent(new Event('focus'));
  } else {
    ctx.deps.fetch.mockResolvedValueOnce(response({}, 403));
    await loadTimeline(ctx, { refresh: true, editor: false });
  }
  await vi.waitFor(() => expect(ctx.actions.invalidateEvidenceViews).toHaveBeenCalledOnce());
  expect(ctx.state.caretakerNoteSaving).toBe(false);
  expect(post.mock.calls[0][1].signal.aborted).toBe(true);
  expect(save.textContent).toContain('Save Note');
  expect(await closeCaretakerModal(false, ctx)).toBe(true);
  expectScrubbed(ctx);
  pending.reject(new Error('Late failure'));
  await pending.promise.catch(() => {});
  expect(showToast).not.toHaveBeenCalled();
  expect(save.disabled).toBe(true);
});

it.each([401, 403])('a current Timeline %s after a save clears a later open draft before decoding', async status => {
  const { ctx } = await pendingLog();
  const pending = Promise.withResolvers();
  const json = vi.fn(async () => { throw new Error('Unreadable denial'); });
  ctx.deps.fetch.mockReturnValueOnce(pending.promise);
  const refresh = loadTimeline(ctx, { refresh: true, editor: false });
  el('caretaker-modal').hidden = false;
  pending.resolve({ ok: false, status, json });
  await refresh;
  expect(json).not.toHaveBeenCalled();
  expectScrubbed(ctx);
  expect(el('timeline-context').textContent).toBe('');
  expect(el('timeline-status').textContent).toMatch(/access/i);
});

it('a superseded Timeline denial leaves the current editor and its retry alone', async () => {
  const { ctx, editor } = await pendingLog();
  const operation = editor.view.draft.operation;
  const pending = Promise.withResolvers();
  const json = vi.fn();
  ctx.deps.fetch.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(response(timelinePage()));
  const first = loadTimeline(ctx, { refresh: true, editor: false });
  await loadTimeline(ctx, { refresh: true, editor: false });
  pending.resolve({ ok: false, status: 401, json });
  await first;
  expect(json).not.toHaveBeenCalled();
  expect(ctx.actions.invalidateEvidenceViews).not.toHaveBeenCalled();
  expect(editor.view.draft.operation).toBe(operation);
});

it('a different actor cannot replay an earlier resident day note with the same roster revision', async () => {
  const { ctx, editor, writes } = await pendingLog();
  ctx.state.auth = { ...actor, userId: 'keeper-b' };
  await editor.submit(vi.fn());
  expect(writes).toHaveLength(1);
});

it.each(['reset', 'expired', 'deleted'])('retires a Demo draft for the same account and enclosure on %s', async event => {
  const { ctx, session, editor, writes } = await pendingLog({ demo: true, role: 'demo' });
  if (event === 'reset') session.generation = 'b'.repeat(32);
  if (event === 'expired') session.expired = true;
  if (event === 'deleted') session.demo = false;
  window.dispatchEvent(new Event('focus'));
  await vi.waitFor(() => expect(ctx.state.experimentalFeatures.request).toBeNull());
  expectScrubbed(ctx);
  await editor.submit(vi.fn());
  expect(writes).toHaveLength(1);
});

it('hiding retires the previous probe and holds a retry until a fresh foreground check', async () => {
  const { ctx, editor, writes } = await pendingLog();
  const previous = Promise.withResolvers();
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  ctx.deps.fetch.mockReturnValueOnce(previous.promise);
  window.dispatchEvent(new Event('focus'));
  const signal = ctx.deps.fetch.mock.calls.at(-1)[1].signal;
  visibility.mockReturnValue('hidden');
  document.dispatchEvent(new Event('visibilitychange'));
  previous.resolve(response({ enabled: true, authenticated: true, user: { id: actor.userId, role: actor.role } }));
  await previous.promise;
  expect(signal.aborted).toBe(true);
  await editor.submit(vi.fn());
  expect(writes).toHaveLength(1);
  expect(ctx.state.experimentalFeatures.recordCheckRequired).toBe(true);
  visibility.mockReturnValue('visible');
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.waitFor(() => expect(ctx.state.experimentalFeatures.recordCheckRequired).toBe(false));
  await editor.submit(vi.fn());
  expect(writes).toEqual([writes[0], writes[0]]);
});

it('does not submit an enclosure overwrite confirmed after the tab became hidden', async () => {
  const { ctx } = await pendingLog();
  const dialog = Promise.withResolvers();
  const showConfirmDialog = vi.fn(() => dialog.promise);
  bindCaretakerControls(ctx, { lockBodyScroll: vi.fn(), showConfirmDialog, showToast: vi.fn(),
    apiPathForTerrarium: ctx.deps.apiPathForTerrarium, refreshTimeline: vi.fn() }, { signal: lifecycle.signal });
  el('caretaker-modal').hidden = false;
  el('caretaker-note-target').value = '';
  el('caretaker-note-target').dispatchEvent(new Event('change'));
  edit('txt-caretaker-note', 'New enclosure text');
  ctx.state.hasExistingNote = true;
  vi.stubGlobal('fetch', vi.fn());
  el('btn-save-note').click();
  await vi.waitFor(() => expect(showConfirmDialog).toHaveBeenCalledOnce());
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  document.dispatchEvent(new Event('visibilitychange'));
  dialog.resolve(true);
  await dialog.promise;
  expect(fetch).not.toHaveBeenCalled();
  expect(el('txt-caretaker-note').value).toBe('New enclosure text');
  expect(ctx.state.caretakerNoteSaving).toBeFalsy();
});

it('retires a pending measurement retry when Demo resets without changing the visible enclosure', async () => {
  const { ctx, handlers, open } = setupWeights();
  const generation = 'a'.repeat(32);
  Object.assign(ctx.state, { auth: actor, demoModeActive: true, demoTerrariumId: ctx.state.activeTerrarium, demoWorkspaceGeneration: generation });
  const original = ctx.deps.fetch.getMockImplementation();
  let current = generation;
  ctx.deps.fetch.mockImplementation((path, options) => {
    if (path === '/api/auth/status') return Promise.resolve(response({ enabled: true, authenticated: true, user: { id: actor.userId, role: actor.role } }));
    if (path === '/api/demo/status') return Promise.resolve(response({ provisioned: true, generation: current, terrariumId: ctx.state.activeTerrarium }));
    return original(path, options);
  });
  lifecycle = new AbortController();
  ctx.actions.invalidateEvidenceViews = options => invalidateEvidenceViews(ctx, options);
  ctx.actions.invalidateResidentWeights = () => feature.invalidate();
  await initializeExperimentalFeatures(ctx, { signal: lifecycle.signal });
  feature = open(); await weightReady(); fill();
  handlers.post.mockRejectedValueOnce(new Error('Lost reply'));
  submitWeight();
  await vi.waitFor(() => expect(feature.view.operation?.uncertain).toBe(true));
  const previous = el('weight-entry-form');
  current = 'b'.repeat(32);
  window.dispatchEvent(new Event('focus'));
  await vi.waitFor(() => expect(ctx.state.experimentalFeatures.request).toBeNull());
  expect(feature.view.operation).toBeNull();
  expect(previous.isConnected).toBe(false);
  previous.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  expect(handlers.post).toHaveBeenCalledOnce();
});

it('a pending foreground check blocks new notes, then allows a deliberate save under the same account', async () => {
  const { ctx, handlers, open } = setupNotes();
  ctx.state.auth = actor;
  feature = open();
  await ready();
  click('[data-notes-add]');
  edit('notes-date', '2026-01-03'); edit('notes-text', 'Kept while checking');
  ctx.state.experimentalFeatures = { recordCheckRequired: true };
  submit();
  expect(handlers.post).not.toHaveBeenCalled();
  expect(feature.view.operation).toBeNull();
  expect(el('notes-text').value).toBe('Kept while checking');
  ctx.state.experimentalFeatures.recordCheckRequired = false;
  submit();
  await vi.waitFor(() => expect(el('notes-save-status').textContent).toBe('Note saved.'));
  expect(handlers.post).toHaveBeenCalledOnce();
});

it('suspends a measurement after the date lookup and retains the chosen unit and target during a foreground check', async () => {
  const { ctx, handlers, open } = setupWeights();
  ctx.state.auth = actor;
  lifecycle = new AbortController();
  ctx.deps.fetch.mockResolvedValueOnce(response({ enabled: true, authenticated: true, user: { id: actor.userId, role: actor.role } }))
    .mockResolvedValueOnce(response({ provisioned: false })).mockResolvedValueOnce(response({ features: { keeper_ai: false, blue_whale: false } }));
  await initializeExperimentalFeatures(ctx, { signal: lifecycle.signal });
  feature = open();
  await weightReady();
  fill();
  const date = Promise.withResolvers();
  handlers.date.mockReturnValueOnce(date.promise);
  submitWeight();
  await vi.waitFor(() => expect(handlers.date).toHaveBeenCalledOnce());
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  document.dispatchEvent(new Event('visibilitychange'));
  date.resolve(await handlers.date.getMockImplementation()('2026-01-03'));
  await vi.waitFor(() => expect(feature.view.dateBusy).toBe(false));
  expect(feature.view.operation).toBeNull();
  expect(handlers.post).not.toHaveBeenCalled();
  el('weight-display-unit').value = 'oz';
  el('weight-display-unit').dispatchEvent(new Event('change', { bubbles: true }));
  await vi.waitFor(() => expect(feature.view.preferenceDirty).toBe(true));
  expect(handlers.preference).not.toHaveBeenCalled();
  expect(el('weight-preference-status').textContent).not.toContain('Reload history');
  expect(el('weight-preference-status').textContent).toContain('Retry unit');
  edit('weight-target-lower', '30'); edit('weight-target-upper', '50');
  el('weight-target-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(feature.view.busy).toBe(false));
  expect(handlers.target).not.toHaveBeenCalled();
  expect(el('weight-target-lower').value).toBe('30');
  expect(el('weight-value').value).toBe('42.50');
});

it.each(['notes', 'measurements'])('the original %s dialog cannot submit after the actor changes', async type => {
  const fixture = type === 'notes' ? setupNotes() : setupWeights();
  fixture.ctx.state.auth = actor;
  feature = fixture.open();
  if (type === 'notes') {
    await ready(); click('[data-notes-add]');
    edit('notes-date', '2026-01-03'); edit('notes-text', 'Original draft');
  } else {
    await weightReady(); fill();
  }
  fixture.ctx.state.auth = { ...actor, userId: 'keeper-b' };
  fixture.ctx.deps.fetch.mockClear();
  if (type === 'notes') submit(); else submitWeight();
  await Promise.resolve();
  expect(fixture.ctx.deps.fetch).not.toHaveBeenCalled();
  expect(fixture.handlers.post).not.toHaveBeenCalled();
});
