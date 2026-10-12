import { afterEach, expect, it, vi } from 'vitest';
import { setup, history, item, id, leaf, response, el, edit, click, submit, ready, deferred } from './notes-fixture.js';

let feature;
afterEach(() => { feature?.dispose(); feature = null; vi.restoreAllMocks(); document.body.replaceChildren(); });

const editedNote = () => item({ revision_id: leaf, note: 'Edited note', revisions: [
  ...item().revisions, { revision_id: leaf, note: 'Edited note', entered_at: '2026-01-03T13:00:00Z', actor: { label: 'Keeper' } }
] });
const disclosure = () => document.querySelector(`[data-notes-edit="${id}"]`)?.closest('.notes-record').querySelector('summary');
const close = () => document.querySelector('.weight-dialog-footer [data-notes-close]');
const expectDialogFocus = () => expect(document.querySelector('[role="dialog"]').contains(document.activeElement)).toBe(true);

it.each(['disclosure', 'close', 'move during reload', 'missing note', 'unavailable note', 'reload error'])('delayed save preserves list focus or surviving Close: %s', async target => {
  const { handlers, open } = setup(history([editedNote()])); feature = open(); await ready();
  const post = deferred(), reload = deferred();
  const append = handlers.post.getMockImplementation(), read = handlers.history.getMockImplementation();
  handlers.post.mockImplementationOnce(async (...args) => { await post.promise; return append(...args); });
  handlers.history.mockImplementationOnce(async (...args) => {
    await reload.promise;
    if (target === 'missing note') return response(history());
    if (target === 'unavailable note') return response(history([], { unavailable: [{ note_id: id, date: '2026-01-03' }] }));
    if (target === 'reload error') return response({ code: 'NOTE_HISTORY_UNAVAILABLE', error: 'Reload unavailable' }, 503);
    return read(...args);
  });
  click('[data-notes-add]'); edit('notes-text', 'New note'); el('notes-save').focus(); submit();
  const original = disclosure(); original.parentElement.open = true;
  original.focus(); if (target === 'close') close().focus();
  expect(feature.view.busy).toBe(true); expectDialogFocus();
  post.resolve(); await vi.waitFor(() => expect(feature.view.loading).toBe(true));
  expect(document.activeElement).toBe(target === 'close' ? close() : el('notes-title'));
  expectDialogFocus();
  if (target === 'move during reload') close().focus();
  reload.resolve(); await vi.waitFor(() => expect(el('notes-save-status').textContent).toMatch(/^Note saved/));
  const survivingClose = ['close', 'move during reload'].includes(target);
  const missing = ['missing note', 'unavailable note', 'reload error'].includes(target);
  expect(document.activeElement).toBe(survivingClose ? close() : missing ? el('notes-title') : disclosure());
  expectDialogFocus();
  if (!missing) { expect(disclosure()).not.toBe(original); expect(disclosure().parentElement.open).toBe(true); }
});

it.each(['disclosure', 'close'])('unavailable-history 409 keeps focus inside when its note becomes unavailable: %s', async target => {
  const { handlers, open } = setup(history([editedNote()])); feature = open(); await ready();
  click('[data-notes-edit]'); await vi.waitFor(() => expect(feature.view.draft.mode).toBe('edit'));
  const post = deferred(); handlers.post.mockReturnValueOnce(post.promise);
  edit('notes-text', 'My revision'); el('notes-save').focus(); submit();
  const original = disclosure(); original.parentElement.open = true; (target === 'close' ? close() : original).focus();
  post.resolve(response({ code: 'NOTE_REVISION_CONFLICT', error: 'Unavailable history' }, 409));
  await vi.waitFor(() => expect(feature.view.draft.unavailable).toBe(true));
  expect(document.activeElement).toBe(target === 'close' ? close() : el('notes-title')); expectDialogFocus();
  expect(document.querySelector(`[data-notes-edit="${id}"]`)).toBeNull();
  expect(handlers.post).toHaveBeenCalledOnce();
});

it('Retry loading leaves focus on Close when the keeper moves there during the request', async () => {
  const { handlers, open } = setup(history([editedNote()]));
  handlers.history.mockResolvedValueOnce(response({ code: 'NOTE_HISTORY_UNAVAILABLE', error: 'Unavailable' }, 503));
  feature = open(); await vi.waitFor(() => expect(el('notes-load-status').getAttribute('role')).toBe('alert'));
  const reload = deferred(); handlers.history.mockReturnValueOnce(reload.promise);
  document.querySelector('[data-notes-reload]').focus(); click('[data-notes-reload]');
  close().focus(); expectDialogFocus();
  reload.resolve(response(history([editedNote()]))); await ready();
  expect(document.activeElement).toBe(close()); expectDialogFocus(); expect(disclosure()).not.toBeNull();
});

it('draft Reload restores editing without reclaiming a deliberate focus move', async () => {
  const { handlers, open } = setup(history([editedNote()])); feature = open(); await ready(); click('[data-notes-edit]');
  edit('notes-text', 'Kept draft'); handlers.post.mockResolvedValueOnce(response({ code: 'NOTE_REVISION_CONFLICT', error: 'History unavailable' }, 409)); submit();
  await vi.waitFor(() => expect(feature.view.draft.unavailable).toBe(true));
  const pending = deferred(); handlers.history.mockReturnValueOnce(pending.promise);
  document.querySelector('[data-notes-reload-draft]').focus(); click('[data-notes-reload-draft]');
  const chosen = document.querySelector('.weight-dialog-header [data-notes-close]'); chosen.focus();
  pending.resolve(response(history([editedNote()]))); await ready();
  expect(el('notes-text').readOnly).toBe(false); expect(el('notes-text').value).toBe('Kept draft');
  expect(document.activeElement).toBe(chosen); expectDialogFocus(); expect(handlers.post).toHaveBeenCalledOnce();
});

it('draft Reload keeps a deliberate keyboard return to the footer Close button', async () => {
  const { handlers, open } = setup(history([editedNote()])); feature = open(); await ready(); click('[data-notes-edit]');
  edit('notes-text', 'Kept draft'); handlers.post.mockResolvedValueOnce(response({ code: 'NOTE_REVISION_CONFLICT', error: 'History unavailable' }, 409)); submit();
  await vi.waitFor(() => expect(feature.view.draft.unavailable).toBe(true));
  const pending = deferred(); handlers.history.mockReturnValueOnce(pending.promise);
  document.querySelector('[data-notes-reload-draft]').focus(); click('[data-notes-reload-draft]');
  // The keeper tabs away and Shift+Tabs back to the footer Close, the same control used as the automatic fallback.
  close().dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true })); close().focus();
  pending.resolve(response(history([editedNote()]))); await ready();
  expect(el('notes-text').readOnly).toBe(false); expect(document.activeElement).toBe(close()); expectDialogFocus();
});

it('draft Reload still focuses the textarea when focus only fell back to the footer Close automatically', async () => {
  const { handlers, open } = setup(history([editedNote()])); feature = open(); await ready(); click('[data-notes-edit]');
  edit('notes-text', 'Kept draft'); handlers.post.mockResolvedValueOnce(response({ code: 'NOTE_REVISION_CONFLICT', error: 'History unavailable' }, 409)); submit();
  await vi.waitFor(() => expect(feature.view.draft.unavailable).toBe(true));
  const pending = deferred(); handlers.history.mockReturnValueOnce(pending.promise);
  document.querySelector('[data-notes-reload-draft]').focus(); click('[data-notes-reload-draft]');
  expect(document.activeElement).toBe(close());
  pending.resolve(response(history([editedNote()]))); await ready();
  expect(document.activeElement).toBe(el('notes-text'));
});
