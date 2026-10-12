import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { bindCaretakerNote, loadCaretakerNote } from '../../public/app/features/observations/caretaker-note.js';
let ctx, request;
beforeEach(() => {
  document.body.innerHTML = '<div data-caretaker-note-status hidden></div><textarea id="txt-caretaker-note"></textarea><button id="btn-save-note"></button>';
  request = { terrarium: 'custom', date: '2026-09-06' };
  ctx = { state: {}, deps: { document, captureRequestContext: () => ({ ...request }), requestContextIsCurrent: captured => captured.terrarium === request.terrarium && captured.date === request.date, apiPathForTerrarium: (url, id) => `${url}&terrarium=${id}` } };
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ note: '' }) })));
  bindCaretakerNote(ctx);
});
afterEach(() => vi.unstubAllGlobals());
it('does not clobber a draft entered during the read or on retry', async () => {
  let resolve;
  fetch.mockReturnValueOnce(new Promise(done => { resolve = done; }));
  const pending = loadCaretakerNote(ctx);
  const input = document.querySelector('textarea'); input.value = 'Typing'; input.dispatchEvent(new Event('input'));
  resolve({ ok: true, json: async () => ({ note: 'Saved' }) }); await pending;
  expect(input.value).toBe('Typing'); expect(ctx.state.currentCaretakerNote.note).toBe('Saved');
  fetch.mockRejectedValueOnce(new Error('offline')); await loadCaretakerNote(ctx);
  expect(input.value).toBe('Typing'); expect(ctx.state.hasExistingNote).toBe(true);
  expect(document.querySelector('[role="alert"]')).not.toBeNull();
});
it('preserves text typed before the first note request', async () => {
  const input = document.querySelector('textarea'); input.value = 'Early draft'; input.dispatchEvent(new Event('input'));
  await loadCaretakerNote(ctx); expect(input.value).toBe('Early draft');
});
it('keeps drafts separately by enclosure and date, without showing another scope’s note', async () => {
  await loadCaretakerNote(ctx);
  const input = document.querySelector('textarea'); input.value = 'Custom draft'; input.dispatchEvent(new Event('input'));
  request.terrarium = 'other'; await loadCaretakerNote(ctx); expect(input.value).toBe('');
  input.value = 'Other draft'; input.dispatchEvent(new Event('input'));
  request.terrarium = 'custom'; await loadCaretakerNote(ctx); expect(input.value).toBe('Custom draft');
  request.date = '2026-09-07'; await loadCaretakerNote(ctx); expect(input.value).toBe('');
});
it('ignores late successes and errors from a superseded read', async () => {
  let resolve;
  fetch.mockReturnValueOnce(new Promise(done => { resolve = done; }));
  const old = loadCaretakerNote(ctx); await loadCaretakerNote(ctx);
  resolve({ ok: true, json: async () => ({ note: 'Stale' }) }); await old;
  expect(document.querySelector('textarea').value).toBe('');
  let reject;
  fetch.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
  const failure = loadCaretakerNote(ctx); await loadCaretakerNote(ctx); reject(new Error('stale')); await failure;
  expect(document.querySelector('[data-caretaker-note-status]').hidden).toBe(true);
});
it('shows malformed-response failures and safely handles absent markup or scope', async () => {
  fetch.mockResolvedValueOnce({ ok: true, json: async () => ({}) }); await loadCaretakerNote(ctx);
  expect(document.querySelector('[data-note-retry]')).not.toBeNull();
  bindCaretakerNote(ctx); document.querySelector('[data-caretaker-note-status]').click();
  document.querySelector('[data-note-retry]').click(); await vi.waitFor(() => expect(ctx.state.caretakerNoteReady).toBe(true));
  document.body.replaceChildren(); bindCaretakerNote(ctx); await loadCaretakerNote(ctx);
  request.terrarium = null; const calls = fetch.mock.calls.length; await loadCaretakerNote(ctx); expect(fetch).toHaveBeenCalledTimes(calls);
});
