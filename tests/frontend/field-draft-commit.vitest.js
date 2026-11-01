import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { bindFieldDrafts, draftDetails, hasUnsavedDrafts, prepareFieldDraftCommit, releaseFieldDrafts } from '../../public/app/core/field-drafts.js';
import { init, setupSupportDiagnosticsControls } from '../../public/app/features/diagnostics/index.js';

let stop;
beforeEach(() => {
  document.body.innerHTML = `<section id="support-diagnostics-section" data-draft-policy="fields" data-draft-owner="settings" data-draft-surface="diagnostics">
    <textarea id="diagnostics-feedback-note">Saved</textarea><button id="btn-download-diagnostics">Download</button>
    </section><div data-draft-policy="fields" data-draft-owner="timelapse" data-draft-surface="timelapse"><input id="unrelated" value="Saved"></div>`;
  stop = bindFieldDrafts({ doc: document, win: window, rendered: () => true });
});
afterEach(() => { stop(); vi.restoreAllMocks(); vi.unstubAllGlobals(); document.body.replaceChildren(); });

const field = () => document.getElementById('diagnostics-feedback-note');
function edit(el, text) { el.focus(); el.value = text; el.dispatchEvent(new Event('input', { bubbles: true })); }
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }

it('cleans the submitted value only, preserving newer edits and unrelated owners', () => {
  edit(field(), 'Submitted');
  const commit = prepareFieldDraftCommit(document.body, { owner: 'settings' });
  edit(field(), 'Newer');
  edit(document.getElementById('unrelated'), 'Other draft');
  commit();
  expect(draftDetails()).toMatchObject({ owner: 'settings', surface: 'diagnostics' });
  releaseFieldDrafts(document.getElementById('unrelated'), { owner: 'timelapse' });
  expect(hasUnsavedDrafts()).toBe(true);
  field().value = 'Submitted';
  commit();
  expect(hasUnsavedDrafts()).toBe(false);
});

it('does not clear a draft from a later tracking session after explicit release', () => {
  edit(field(), 'Submitted');
  const commit = prepareFieldDraftCommit(field(), { owner: 'settings' });
  releaseFieldDrafts(field(), { owner: 'settings' });
  field().blur(); field().value = 'Saved';
  edit(field(), 'Submitted');
  commit();
  expect(hasUnsavedDrafts()).toBe(true);
});

it('does not clean unknown fields or an owner mismatch', () => {
  edit(field(), 'Draft');
  prepareFieldDraftCommit(field(), { owner: 'timelapse' })();
  prepareFieldDraftCommit(null, { owner: 'settings' })();
  expect(hasUnsavedDrafts()).toBe(true);
});

it('preserves a replacement archive even when both selections contain one file', () => {
  const input = document.createElement('input');
  input.type = 'file'; input.dataset.draftPolicy = 'fields'; input.dataset.draftOwner = 'backup-restore';
  let files = [];
  Object.defineProperty(input, 'files', { get: () => files });
  document.body.append(input); input.focus();
  const submitted = new File(['synthetic A'], 'a.zip');
  files = [submitted]; input.dispatchEvent(new Event('change', { bubbles: true }));
  const commit = prepareFieldDraftCommit(input, { owner: 'backup-restore' });
  files = [new File(['synthetic B'], 'b.zip')];
  input.dispatchEvent(new Event('change', { bubbles: true })); commit();
  expect(hasUnsavedDrafts()).toBe(true);
  files = [submitted]; commit();
  expect(hasUnsavedDrafts()).toBe(false);
});

function download(body, ok = true) {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok, blob: () => body.promise })));
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:synthetic-diagnostics');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  const showToast = vi.fn();
  init({ actions: { showToast } });
  setupSupportDiagnosticsControls();
  document.getElementById('btn-download-diagnostics').click();
  return showToast;
}

it('actual diagnostics success keeps a newer draft entered during response decoding', async () => {
  edit(field(), 'Submitted');
  const body = deferred();
  const toast = download(body);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  edit(field(), 'Newer feedback');
  body.resolve(new Blob(['synthetic bundle']));
  await vi.waitFor(() => expect(toast).toHaveBeenCalledWith(expect.any(String), 'success'));
  expect(hasUnsavedDrafts()).toBe(true);
  expect(field().value).toBe('Newer feedback');
});

it('actual diagnostics success cleans unchanged submitted feedback but not another owner', async () => {
  edit(field(), 'Submitted');
  edit(document.getElementById('unrelated'), 'Other draft');
  const body = deferred(); const toast = download(body);
  body.resolve(new Blob(['synthetic bundle']));
  await vi.waitFor(() => expect(toast).toHaveBeenCalledWith(expect.any(String), 'success'));
  expect(draftDetails()).toMatchObject({ owner: 'timelapse' });
  releaseFieldDrafts(document.getElementById('unrelated'), { owner: 'timelapse' });
  expect(hasUnsavedDrafts()).toBe(false);
});

it('failed diagnostics preserve the feedback draft', async () => {
  edit(field(), 'Submitted');
  const toast = download(deferred(), false);
  await vi.waitFor(() => expect(toast).toHaveBeenCalledWith(expect.any(String), 'error'));
  expect(hasUnsavedDrafts()).toBe(true);
});

it('a fresh same-target pointer gesture recaptures a silently replaced clean value without blur', () => {
  const el = field();
  el.dispatchEvent(new Event('focusin', { bubbles: true }));
  el.parentElement.hidden = true; el.value = 'Hydrated'; el.parentElement.hidden = false;
  el.dispatchEvent(new Event('pointerdown', { bubbles: true }));
  el.dispatchEvent(new Event('focusin', { bubbles: true }));
  el.dispatchEvent(new Event('beforeinput', { bubbles: true }));
  el.dispatchEvent(new Event('input', { bubbles: true }));
  expect(hasUnsavedDrafts()).toBe(false);
  edit(el, 'Keeper edit');
  expect(hasUnsavedDrafts()).toBe(true);
});

it('a fresh same-target focus event recaptures a silently replaced clean value without blur', () => {
  const el = field();
  el.dispatchEvent(new Event('focusin', { bubbles: true }));
  el.parentElement.hidden = true; el.value = 'Hydrated'; el.parentElement.hidden = false;
  el.dispatchEvent(new Event('focusin', { bubbles: true }));
  el.dispatchEvent(new Event('beforeinput', { bubbles: true }));
  el.dispatchEvent(new Event('input', { bubbles: true }));
  expect(hasUnsavedDrafts()).toBe(false);
});

it('async diagnostics commit advances the baseline while preserving a newer value', async () => {
  edit(field(), 'A');
  const first = prepareFieldDraftCommit(field(), { owner: 'settings' }); first();
  edit(field(), 'B');
  const body = deferred(); const toast = download(body);
  edit(field(), 'C'); body.resolve(new Blob(['synthetic bundle']));
  await vi.waitFor(() => expect(toast).toHaveBeenCalledWith(expect.any(String), 'success'));
  expect(hasUnsavedDrafts()).toBe(true);
  edit(field(), 'A');
  expect(hasUnsavedDrafts()).toBe(true);
  edit(field(), 'B');
  expect(hasUnsavedDrafts()).toBe(false);
});

it('clean revert and refocus during decoding do not invalidate the pending committed baseline', async () => {
  edit(field(), 'A'); prepareFieldDraftCommit(field(), { owner: 'settings' })();
  edit(field(), 'B');
  const body = deferred(); const toast = download(body);
  edit(field(), 'A'); field().blur(); field().focus();
  expect(hasUnsavedDrafts()).toBe(false);
  body.resolve(new Blob(['synthetic bundle']));
  await vi.waitFor(() => expect(toast).toHaveBeenCalledWith(expect.any(String), 'success'));
  expect(hasUnsavedDrafts()).toBe(true);
  edit(field(), 'B');
  expect(hasUnsavedDrafts()).toBe(false);
});

it('a genuine owner replacement invalidates the earlier owner commit', () => {
  edit(field(), 'A'); prepareFieldDraftCommit(field(), { owner: 'settings' })();
  edit(field(), 'B'); const oldCommit = prepareFieldDraftCommit(field(), { owner: 'settings' });
  edit(field(), 'A'); field().blur();
  field().dataset.draftOwner = 'timelapse'; field().dataset.draftSurface = 'timelapse';
  edit(field(), 'B'); oldCommit();
  expect(hasUnsavedDrafts()).toBe(true);
  expect(draftDetails()).toMatchObject({ owner: 'timelapse' });
});
