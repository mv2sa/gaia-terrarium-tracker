import { afterEach, expect, it, vi } from 'vitest';
import { setup, history, item, id, leaf, response, el, edit, click, submit, ready, deferred } from './notes-fixture.js';
import { bindIdleReturn, reloadBlocked, hasUnsavedDrafts } from '../../public/app/core/idle-return.js';
import { installUnloadGuard } from '../../public/app/core/unload-guard.js';
import { noteTextError, noteDateError, validNoteItem, validNoteHistory } from '../../public/app/features/resident-notes/values.js';

let feature, stopIdle, stopUnload;
function open(data, scope) { const fixture = setup(data); feature = fixture.open(scope); return fixture; }
afterEach(() => { feature?.dispose(); feature = null; stopIdle?.(); stopUnload?.(); stopIdle = stopUnload = null; vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); document.body.replaceChildren(); });
const draft = (note = '  Keeper text\nwith line breaks  ', date = '2026-01-03') => { if (el('notes-editor').hidden) click('[data-notes-add]'); edit('notes-date', date); edit('notes-text', note); };

it('opens independent of baseline edits with loading then an explicit empty state, timezone today and no empty draft status', async () => {
  const fixture = setup(); const pending = deferred(); fixture.handlers.history.mockReturnValueOnce(pending.promise); feature = fixture.open();
  expect(el('notes-load-status').textContent).toBe('Loading notes…'); expect(el('notes-save').disabled).toBe(true);
  pending.resolve(response(history())); await ready();
  expect(el('notes-title').textContent).toBe('Notes: Fern'); expect(el('notes-list').textContent).toContain('No notes for this resident yet.');
  expect(el('notes-draft-status').hidden).toBe(true); expect(el('notes-characters').textContent).toBe('4000 characters remaining');
  expect(el('notes-editor').hidden).toBe(true); expect(el('notes-add').hidden).toBe(false); expect(feature.view.draft).toBeNull();
  expect(el('notes-add').compareDocumentPosition(el('notes-editor')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(el('notes-editor').compareDocumentPosition(el('notes-list')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  click('[data-notes-add]'); expect(el('notes-editor').hidden).toBe(false); expect(el('notes-add').hidden).toBe(true);
  expect(document.activeElement).toBe(el('notes-text')); expect(el('notes-date').value).toBe(el('notes-date').max); expect(el('notes-timezone').textContent).toBe('Calendar dates · UTC');
  expect(document.querySelector('#baseline-form #notes-editor')).toBeNull(); expect([...fixture.ctx.state.reloadBlockers][0]()).toBe(true);
});

it('sorts notes newest first, preserves plain text and revisions, and discloses linked, unavailable and skipped records', async () => {
  const text = '<img onerror="alert(1)">\nKeeper text';
  const edited = item({ note: text, revision_id: leaf, source: { type: 'caretaker_note', date: '2026-01-03' }, revisions: [...item().revisions, { revision_id: leaf, note: text, entered_at: '2026-01-03T13:00:00Z', actor: { label: 'Keeper' } }] });
  const newer = item({ note_id: '33333333-3333-4333-8333-333333333333', date: '2026-02-03', note: 'Newer note' });
  const { ctx } = open(history([edited, newer], { unavailable: [{ note_id: '44444444-4444-4444-8444-444444444444', date: '2026-01-02' }], skipped_lines: 1 })); await ready();
  expect(el('notes-list').querySelector('.notes-record .notes-text').textContent).toBe('Newer note');
  expect(el('notes-list').querySelector('img')).toBeNull(); expect(el('notes-list').textContent).toContain(text);
  expect(el('notes-list').textContent).toContain('Edited'); expect(el('notes-list').textContent).toContain('Linked from the general note for');
  expect(el('notes-list').querySelectorAll('.notes-revision')).toHaveLength(2); expect(el('notes-list').textContent).toContain('Current version');
  const unavailable = el('notes-list').querySelector('.notes-record:last-child');
  expect(unavailable.textContent).toContain("This note's history could not be read."); expect(unavailable.querySelector('button, .notes-text')).toBeNull();
  expect(el('notes-skipped').hidden).toBe(false); expect(ctx.deps.showConfirmDialog).not.toHaveBeenCalled();
  click(`[data-notes-edit="${id}"]`); await vi.waitFor(() => expect(el('notes-editor-title').textContent).toBe('Edit note'));
  expect(el('notes-characters').textContent).toBe(`${16000 - [...text].length} characters remaining`);
  expect(el('notes-editor').parentElement.id).toBe('notes-compose-slot'); expect(feature.view.dirty).toBe(false);
});

it('creates exact source text and calendar date with the history epoch and secure UUID, then refreshes without affecting baseline drafts', async () => {
  const { handlers } = open(); await ready(); draft(); submit();
  await vi.waitFor(() => expect(el('notes-save-status').textContent).toBe('Note saved.'));
  const [path, options] = handlers.post.mock.calls[0];
  expect(path).toBe('/api/resident-notes?terrarium=custom&resident_id=animal'); expect(options.method).toBe('POST');
  expect(JSON.parse(options.body)).toEqual({ context_epoch: history().context_epoch, date: '2026-01-03', note: '  Keeper text\nwith line breaks  ', operation_id: expect.stringMatching(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/) });
  expect(el('notes-list').textContent).toContain('  Keeper text\nwith line breaks  '); expect(el('notes-text').value).toBe('');
  expect(document.querySelector('#baseline-form input').value).toBe('Unrelated draft'); expect(feature.view.dirty).toBe(false);
});

it('edits in the shared form without a revision precondition, preserves date, and lists every version', async () => {
  const { handlers } = open(history([item()])); await ready(); click('[data-notes-edit]');
  await vi.waitFor(() => expect(el('notes-text').value).toBe('Synthetic note')); expect(feature.view.dirty).toBe(false);
  edit('notes-text', 'Corrected note'); submit(); await vi.waitFor(() => expect(el('notes-save-status').textContent).toBe('Note saved.'));
  expect(handlers.post.mock.calls[0][0]).toBe(`/api/resident-notes/${id}/revisions?terrarium=custom&resident_id=animal`);
  expect(JSON.parse(handlers.post.mock.calls[0][1].body)).toEqual({ operation_id: expect.any(String), context_epoch: history().context_epoch, note: 'Corrected note' });
  expect(el('notes-list').textContent).toContain('Corrected note'); expect(el('notes-list').textContent).toContain('Synthetic note');
  expect(el('notes-list').querySelectorAll('.notes-revision')).toHaveLength(2);
  expect(el('notes-editor-title').textContent).toBe('Add note'); expect(el('notes-text').value).toBe('');
});

it.each(['success', 'reload failure', 'unchanged', 'unavailable history', 'uncertain'])('focused submit stays inside the dialog after %s, without reclaiming a deliberate focus move', async outcome => {
  const { handlers } = open(); await ready(); draft();
  const pending = deferred(); handlers.post.mockReturnValueOnce(pending.promise);
  el('notes-save').focus(); submit();
  const close = document.querySelector('.weight-dialog-header [data-notes-close]');
  expect(document.activeElement).toBe(close);
  const chosen = el('notes-search');
  chosen.focus();
  expect(document.activeElement).toBe(chosen);
  chosen.blur();
  close.focus();
  if (outcome === 'reload failure') handlers.history.mockRejectedValueOnce(new Error('Reload unavailable'));
  if (['success', 'reload failure'].includes(outcome)) {
    const payload = feature.view.operation.payload;
    pending.resolve(response(item({ note_id: payload.operation_id, revision_id: payload.operation_id, note: payload.note, date: payload.date }), 201));
  } else pending.resolve(response({ code: outcome === 'unchanged' ? 'NOTE_UNCHANGED' : outcome === 'unavailable history' ? 'NOTE_REVISION_CONFLICT' : 'NOTE_HISTORY_UNAVAILABLE', error: 'Not saved' }, outcome === 'unchanged' ? 400 : outcome === 'unavailable history' ? 409 : 503));
  await vi.waitFor(() => expect(feature.view.busy).toBe(false));
  await vi.waitFor(() => expect(el('notes-save-status').textContent).not.toBe('Saving note…'));
  expect(document.activeElement).toBe(close);
  expect(el('resident-notes-modal').contains(document.activeElement)).toBe(true);
});

it('keeps textarea focus during input and restores a focused field before disabling it on keyboard submit', async () => {
  open(); await ready(); draft('Keyboard draft'); el('notes-text').focus();
  expect(document.activeElement).toBe(el('notes-text'));
  submit(); expect(document.activeElement).toBe(document.querySelector('.weight-dialog-header [data-notes-close]'));
  await vi.waitFor(() => expect(el('notes-save-status').textContent).toBe('Note saved.'));
  expect(el('resident-notes-modal').contains(document.activeElement)).toBe(true);
});

it('unchanged edits and NOTE_UNCHANGED say No changes to save without reloading or resubmitting', async () => {
  const { handlers } = open(history([item()])); await ready(); click('[data-notes-edit]'); await vi.waitFor(() => expect(feature.view.draft.mode).toBe('edit'));
  submit(); expect(el('notes-save-status').textContent).toBe('No changes to save.'); expect(handlers.post).not.toHaveBeenCalled();
  const reads = handlers.history.mock.calls.length;
  edit('notes-text', 'Changed'); handlers.post.mockResolvedValueOnce(response({ code: 'NOTE_UNCHANGED', error: 'Unchanged' }, 400)); submit();
  await vi.waitFor(() => expect(el('notes-save-status').textContent).toBe('No changes to save.'));
  expect(feature.view.operation).toBeNull(); expect(el('notes-text').readOnly).toBe(false); expect(el('notes-text').value).toBe('Changed');
  expect(el('notes-text').hasAttribute('aria-invalid')).toBe(false); expect(feature.view.dirty).toBe(false);
  submit(); expect(handlers.post).toHaveBeenCalledOnce(); expect(handlers.history).toHaveBeenCalledTimes(reads);
});

it('native textarea CR/LF presentation is not an edit and leaves stored revision text byte-exact', async () => {
  const original = '  First line\r\nSecond line\rThird line  ';
  const record = item({ note: original }); record.revisions[0].note = original;
  const { handlers } = open(history([record])); await ready(); click('[data-notes-edit]');
  await vi.waitFor(() => expect(feature.view.draft.mode).toBe('edit'));
  expect(el('notes-text').value).toBe('  First line\nSecond line\nThird line  '); expect(feature.view.dirty).toBe(false);
  submit(); expect(handlers.post).not.toHaveBeenCalled(); expect(el('notes-save-status').textContent).toBe('No changes to save.');
  expect(feature.view.items[0].note).toBe(original);
});

it.each(['NOTE_INVALID_DATE', 'NOTE_FUTURE_DATE', 'NOTE_OUTSIDE_RESIDENCY'])('archived residents get inline %s date guidance without losing the draft', async code => {
  const { handlers } = open(history(), { archived: true }); await ready(); draft('Historical note');
  handlers.post.mockResolvedValueOnce(response({ code, error: code }, code === 'NOTE_OUTSIDE_RESIDENCY' ? 409 : 400)); submit();
  await vi.waitFor(() => expect(el('notes-date').getAttribute('aria-invalid')).toBe('true'));
  expect(feature.view.operation).toBeNull(); expect(el('notes-text').value).toBe('Historical note');
});

it.each(['', ' \n\t', '\u0000', '📝'.repeat(4001)])('validates text and code points with Redline without sending: %s', async value => {
  const { handlers } = open(); await ready(); click('[data-notes-add]'); edit('notes-text', value); submit();
  expect(el('notes-text').getAttribute('aria-invalid')).toBe('true'); expect(handlers.post).not.toHaveBeenCalled();
  edit('notes-text', 'Valid'); expect(el('notes-text').hasAttribute('aria-invalid')).toBe(false);
});

it('rejects invalid/future dates and reports characters remaining without trimming source input', async () => {
  open(); await ready(); draft('📝'); expect(el('notes-characters').textContent).toBe('3999 characters remaining');
  edit('notes-date', '2099-01-01'); submit(); expect(el('notes-date-error').textContent).toContain('future');
  edit('notes-date', ''); submit(); expect(el('notes-date-error').textContent).toContain('valid');
  edit('notes-text', 'x'.repeat(4001)); expect(el('notes-characters').textContent).toBe('1 characters over the limit');
  expect(noteTextError('text\u007f')).toContain('control'); expect(noteTextError('x'.repeat(16000), 16000)).toBe('');
  expect(noteDateError('invalid', 'UTC')).toContain('valid'); expect(validNoteItem(null)).toBe(false); expect(validNoteHistory(history(), { terrarium: 'wrong', resident: 'animal' })).toBe(false);
  expect(noteTextError('📝'.repeat(4000))).toBe(''); expect(noteTextError('📝'.repeat(4001))).toBe('Use no more than 4000 characters.');
  expect(noteTextError('📝'.repeat(16000), 16000)).toBe(''); expect(noteTextError('📝'.repeat(16001), 16000)).toBe('Use no more than 16000 characters.');
});

it('Edit opens the one shared form above history and Cancel hides it and returns to that note’s Edit button', async () => {
  open(history([item()])); await ready(); expect(el('notes-editor').hidden).toBe(true); expect(el('notes-context')).toBeNull();
  click('[data-notes-edit]'); await vi.waitFor(() => expect(el('notes-editor-title').textContent).toBe('Edit note'));
  expect(document.activeElement).toBe(el('notes-text')); expect(el('notes-editor').parentElement.id).toBe('notes-compose-slot');
  expect(el('notes-add').hidden).toBe(true); expect(document.querySelectorAll('#notes-editor')).toHaveLength(1);
  expect(el('notes-editor').compareDocumentPosition(el('notes-history-title')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  click('[data-notes-cancel]'); await vi.waitFor(() => expect(el('notes-editor').hidden).toBe(true));
  expect(document.activeElement).toBe(document.querySelector('[data-notes-edit]')); expect(el('notes-text').value).toBe('');
});

it('Cancel can close a fresh Add form without a draft confirmation and returns focus to Add note', async () => {
  const { ctx } = open(); await ready(); click('[data-notes-add]');
  expect(document.querySelector('[data-notes-cancel]').hidden).toBe(false);
  click('[data-notes-cancel]'); await vi.waitFor(() => expect(el('notes-editor').hidden).toBe(true));
  expect(el('notes-add').hidden).toBe(false); expect(document.activeElement).toBe(el('notes-add')); expect(ctx.deps.showConfirmDialog).not.toHaveBeenCalled();
});

it.each(['create', 'edit'])('a successful %s hides the form and restores its opener focus', async mode => {
  open(history([item()])); await ready(); click(mode === 'edit' ? '[data-notes-edit]' : '[data-notes-add]');
  edit('notes-text', 'Changed text'); el('notes-save').focus(); submit();
  await vi.waitFor(() => expect(el('notes-save-status').textContent).toBe('Note saved.'));
  expect(el('notes-editor').hidden).toBe(true); expect(el('notes-add').hidden).toBe(false); expect(feature.view.draft).toBeNull();
  expect(document.activeElement).toBe(mode === 'edit' ? document.querySelector(`[data-notes-edit="${id}"]`) : el('notes-add'));
});

it('keeps the text and uncertainty warning when a note revision retry reaches a departed workspace', async () => {
  const { handlers } = open(history([item()])); await ready(); click('[data-notes-edit]');
  edit('notes-text', 'Earlier submission');
  handlers.post.mockRejectedValueOnce(new Error('Lost reply')).mockResolvedValueOnce(response({ code: 'DEMO_WORKSPACE_STALE' }, 409));
  submit(); await vi.waitFor(() => expect(el('notes-save-status').textContent).toContain('Lost reply'));
  await ready();
  submit(); await vi.waitFor(() => expect(el('notes-save-status').textContent).toMatch(/Copy your note before reloading.*may already be saved/));
  expect(el('notes-text').value).toBe('Earlier submission');
  expect(el('notes-text').readOnly).toBe(true);
  expect(el('notes-save').disabled).toBe(true);
  submit();
  expect(handlers.post).toHaveBeenCalledTimes(2);
});

it.each(['create', 'revise'])('locks uncertain %s writes and replays the byte-identical request/UUID without changing payloads', async mode => {
  const { handlers } = open(history(mode === 'revise' ? [item()] : [])); await ready();
  if (mode === 'revise') { click('[data-notes-edit]'); await vi.waitFor(() => expect(feature.view.draft.mode).toBe('edit')); }
  draft(); handlers.post.mockRejectedValueOnce(new Error('Offline')); submit();
  await vi.waitFor(() => expect(el('notes-save').textContent).toBe('Retry same note')); await ready();
  const first = handlers.post.mock.calls[0][1].body, path = handlers.post.mock.calls[0][0], payload = JSON.parse(first);
  expect(el('notes-text').readOnly).toBe(true); expect(el('notes-date').readOnly).toBe(true);
  handlers.post.mockResolvedValueOnce(response(item({ note_id: mode === 'revise' ? id : payload.operation_id, revision_id: payload.operation_id, note: payload.note }), 200));
  submit(); await vi.waitFor(() => expect(el('notes-save-status').textContent).toBe('Note saved.'));
  expect(handlers.post.mock.calls[1][0]).toBe(path); expect(handlers.post.mock.calls[1][1].body).toBe(first); expect(feature.view.operation).toBeNull();
});

it('an edit based on an older version saves with 201 and no conflict UI', async () => {
  const data = history([item()]); const { handlers } = open(data); await ready(); click('[data-notes-edit]');
  await vi.waitFor(() => expect(feature.view.draft.mode).toBe('edit'));
  data.items = [item({ revision_id: leaf, note: 'Another keeper’s edit', revisions: [...item().revisions, { revision_id: leaf, note: 'Another keeper’s edit', entered_at: '2026-01-03T13:00:00Z', actor: { label: 'Keeper' } }] })];
  edit('notes-text', 'My later edit'); submit(); await vi.waitFor(() => expect(el('notes-save-status').textContent).toBe('Note saved.'));
  expect(handlers.post).toHaveBeenCalledOnce(); expect(el('notes-list').querySelectorAll('.notes-revision')).toHaveLength(3);
  expect(el('notes-editor-title').textContent).toBe('Add note'); expect(document.querySelector('[data-notes-review]')).toBeNull();
  expect(document.querySelector('[data-notes-reload]').hidden).toBe(true); expect(el('resident-notes-modal').textContent).not.toMatch(/conflict|Review draft/);
});

it('unavailable-history 409 keeps a copyable draft and offers an explicit Reload in the form status', async () => {
  const { handlers } = open(history([item()])); await ready(); click('[data-notes-edit]'); await vi.waitFor(() => expect(feature.view.draft.mode).toBe('edit'));
  const reads = handlers.history.mock.calls.length;
  edit('notes-text', 'Private draft'); handlers.post.mockResolvedValueOnce(response({ code: 'NOTE_REVISION_CONFLICT', error: 'Unavailable history' }, 409)); submit();
  await vi.waitFor(() => expect(feature.view.draft.unavailable).toBe(true));
  expect(el('notes-save-status').firstChild.textContent).toBe("This note's history can't be read right now, so it can't be updated. Your text is kept.");
  expect(el('notes-text').value).toBe('Private draft'); expect(el('notes-text').readOnly).toBe(true); expect(el('notes-save').disabled).toBe(true);
  expect(el('notes-editor-title').textContent).toBe('Kept draft'); expect(feature.view.operation).toBeNull();
  expect(el('notes-list').querySelector('[data-notes-edit], .notes-text')).toBeNull(); expect(document.querySelector('[data-notes-reload]').hidden).toBe(true);
  const reload = el('notes-save-status').querySelector('[data-notes-reload-draft]');
  expect(reload.textContent).toBe('Reload'); expect(reload.disabled).toBe(false); expect(el('notes-editor').contains(reload)).toBe(true);
  expect(document.querySelector('[data-notes-review]')).toBeNull(); submit(); expect(handlers.post).toHaveBeenCalledOnce(); expect(handlers.history).toHaveBeenCalledTimes(reads);
  click('[data-notes-cancel]'); await vi.waitFor(() => expect(el('notes-text').value).toBe(''));
  expect(el('notes-editor').hidden).toBe(true); expect(el('notes-add').hidden).toBe(false); expect(document.activeElement).toBe(el('notes-add'));
});

it('explicit Reload restores the same note target and draft, and only a later Save posts a fresh revision', async () => {
  const data = history([item()]); const { handlers } = open(data); await ready(); click('[data-notes-edit]');
  edit('notes-text', 'Kept draft'); handlers.post.mockResolvedValueOnce(response({ code: 'NOTE_REVISION_CONFLICT', error: 'History unavailable' }, 409)); submit();
  await vi.waitFor(() => expect(feature.view.draft.unavailable).toBe(true));
  const restored = item({ revision_id: leaf, note: 'Current saved text\r\nSecond line', source: { type: 'caretaker_note', date: '2026-01-03' } });
  data.items = [item({ note_id: leaf, revision_id: leaf, date: '2026-01-04', note: 'Another note' }), restored];
  const reads = handlers.history.mock.calls.length;
  document.querySelector('[data-notes-reload-draft]').focus(); click('[data-notes-reload-draft]'); await ready();
  expect(feature.view.draft).toMatchObject({ mode: 'edit', noteId: id, date: restored.date, original: 'Current saved text\nSecond line', note: 'Kept draft', limit: 16000, unavailable: false });
  expect(el('notes-text').value).toBe('Kept draft'); expect(el('notes-text').readOnly).toBe(false); expect(el('notes-save').disabled).toBe(false);
  expect(document.activeElement).toBe(el('notes-text')); expect(el('notes-editor-title').textContent).toBe('Edit note');
  expect(el('notes-save-status').textContent).toBe('Notes reloaded. Your text is kept.'); expect(document.querySelector('[data-notes-reload-draft]')).toBeNull();
  expect(handlers.history).toHaveBeenCalledTimes(reads + 1); expect(handlers.post).toHaveBeenCalledOnce();
  submit(); await vi.waitFor(() => expect(el('notes-save-status').textContent).toBe('Note saved.'));
  expect(handlers.post).toHaveBeenCalledTimes(2); expect(handlers.post.mock.calls[1][0]).toBe(`/api/resident-notes/${id}/revisions?terrarium=custom&resident_id=animal`);
  const payload = JSON.parse(handlers.post.mock.calls[1][1].body);
  expect(payload).toEqual({ operation_id: expect.any(String), context_epoch: data.context_epoch, note: 'Kept draft' }); expect(payload.operation_id).not.toBe(JSON.parse(handlers.post.mock.calls[0][1].body).operation_id);
});

it.each(['missing', 'quarantined', 'different note'])('explicit Reload keeps the draft blocked when its chain is %s', async outcome => {
  const { handlers } = open(history([item()])); await ready(); click('[data-notes-edit]'); edit('notes-text', 'Kept draft');
  handlers.post.mockResolvedValueOnce(response({ code: 'NOTE_REVISION_CONFLICT', error: 'History unavailable' }, 409)); submit();
  await vi.waitFor(() => expect(feature.view.draft.unavailable).toBe(true));
  handlers.history.mockResolvedValueOnce(response(history(outcome === 'different note' ? [item({ note_id: leaf })] : [], { unavailable: outcome === 'quarantined' ? [{ note_id: id, date: '2026-01-03' }] : [] })));
  document.querySelector('[data-notes-reload-draft]').focus(); click('[data-notes-reload-draft]'); await ready();
  expect(el('notes-text').value).toBe('Kept draft'); expect(el('notes-text').readOnly).toBe(true); expect(el('notes-fields').disabled).toBe(false);
  expect(el('notes-save').disabled).toBe(true); expect(feature.view.draft).toMatchObject({ noteId: id, unavailable: true });
  expect(el('notes-save-status').firstChild.textContent).toBe("This note's history can't be read right now, so it can't be updated. Your text is kept.");
  expect(document.activeElement).toBe(document.querySelector('[data-notes-reload-draft]'));
  submit(); expect(handlers.post).toHaveBeenCalledOnce();
});

it('a failed draft Reload leaves copyable text and a usable recovery action', async () => {
  const { handlers } = open(history([item()])); await ready(); click('[data-notes-edit]'); edit('notes-text', 'Kept draft');
  handlers.post.mockResolvedValueOnce(response({ code: 'NOTE_REVISION_CONFLICT', error: 'History unavailable' }, 409)); submit();
  await vi.waitFor(() => expect(feature.view.draft.unavailable).toBe(true));
  handlers.history.mockRejectedValueOnce(new Error('Still offline')); document.querySelector('[data-notes-reload-draft]').focus(); click('[data-notes-reload-draft]');
  await vi.waitFor(() => expect(feature.view.loading).toBe(false));
  expect(el('notes-text').value).toBe('Kept draft'); expect(el('notes-text').readOnly).toBe(true); expect(el('notes-fields').disabled).toBe(false);
  expect(el('notes-save').disabled).toBe(true); expect(document.activeElement).toBe(document.querySelector('[data-notes-reload-draft]'));
  expect(document.activeElement.disabled).toBe(false); expect(handlers.post).toHaveBeenCalledOnce();
});

it.each([401, 403])('draft Reload %s scrubs the draft and ignores the unauthorized body', async code => {
  const { handlers } = open(history([item()])); await ready(); click('[data-notes-edit]'); edit('notes-text', 'Private draft');
  handlers.post.mockResolvedValueOnce(response({ code: 'NOTE_REVISION_CONFLICT', error: 'History unavailable' }, 409)); submit();
  await vi.waitFor(() => expect(feature.view.draft.unavailable).toBe(true));
  const field = el('notes-text'), json = vi.fn(); handlers.history.mockResolvedValueOnce({ ok: false, status: code, json }); click('[data-notes-reload-draft]');
  await vi.waitFor(() => expect(feature.view.invalid).toBe(true)); expect(json).not.toHaveBeenCalled(); expect(field.value).toBe('');
  expect(feature.view.draft).toBeNull(); expect(document.querySelector('[data-notes-reload-draft]')).toBeNull(); expect(handlers.post).toHaveBeenCalledOnce();
});

it('an operation-id rejection keeps editable text without treating it as an uncertain write', async () => {
  const { handlers } = open(); await ready(); draft('Kept text');
  handlers.post.mockResolvedValueOnce(response({ code: 'NOTE_OPERATION_CONFLICT', error: 'Request ID already used' }, 409)); submit();
  await vi.waitFor(() => expect(feature.view.operation).toBeNull());
  expect(el('notes-save-status').textContent).toContain('Note not saved. Your draft is kept.');
  expect(el('notes-text').readOnly).toBe(false); expect(el('notes-text').value).toBe('Kept text'); expect(el('notes-save').textContent).toBe('Save note');
});

it('save-success/load-failure is distinct and retry loading never appends the note again', async () => {
  const { handlers } = open(); await ready(); draft(); handlers.history.mockRejectedValueOnce(new Error('Reload unavailable')); submit();
  await vi.waitFor(() => expect(el('notes-save-status').textContent).toContain('Note saved, but notes could not be loaded'));
  expect(feature.view.operation).toBeNull(); expect(el('notes-text').value).toBe('');
  click('[data-notes-reload]'); await ready(); expect(handlers.post).toHaveBeenCalledOnce();
});

it.each(['NOTE_SCAN_LIMIT', 'NOTE_HISTORY_UNAVAILABLE'])('read failure %s is unavailable, not empty, and retry restores the list', async code => {
  const fixture = setup(); fixture.handlers.history.mockResolvedValueOnce(response({ code, error: '<b>Unavailable</b>' }, 503)); feature = fixture.open();
  await vi.waitFor(() => expect(el('notes-load-status').getAttribute('role')).toBe('alert'));
  expect(el('notes-list').textContent).toContain('Notes unavailable'); expect(el('notes-list').textContent).not.toContain('No notes for');
  expect(el('notes-load-status').querySelector('b')).toBeNull(); expect(el('notes-save').disabled).toBe(true);
  click('[data-notes-reload]'); await ready();
});

it('mismatched and malformed reads never paint private text for another resident', async () => {
  open(history([item({ note: 'Foreign private text' })], { resident_id: 'foreign' }));
  await vi.waitFor(() => expect(el('notes-load-status').getAttribute('role')).toBe('alert'));
  expect(el('resident-notes-modal').textContent).not.toContain('Foreign private text'); expect(feature.view.items).toEqual([]);
});

it.each([undefined, '', 23, 'malformed'])('refuses to open an unbound note editor with history epoch %s', async context_epoch => {
  open(history([item()], { context_epoch }));
  await vi.waitFor(() => expect(el('notes-load-status').getAttribute('role')).toBe('alert'));
  expect(el('notes-add').disabled).toBe(true);
  expect(el('notes-list').textContent).not.toContain('Synthetic note');
});

it.each(['create', 'revise'])('pins the independent Timeline %s to the loaded authority and keeps a rejected draft copyable', async mode => {
  const data = history([item()], { context_epoch: 'e'.repeat(64) });
  const { handlers } = open(data); await ready();
  if (mode === 'revise') click('[data-notes-edit]');
  draft('Private draft');
  data.context_epoch = 'b'.repeat(64);
  handlers.post.mockResolvedValueOnce(response({ code: 'NOTE_EPOCH_CONFLICT' }, 409));
  submit();
  await vi.waitFor(() => expect(feature.view.busy).toBe(false));
  expect(JSON.parse(handlers.post.mock.calls[0][1].body).context_epoch).toBe('e'.repeat(64));
  expect(el('notes-save-status').textContent).toContain('Copy');
  expect(el('notes-text').value).toBe('Private draft');
  expect(el('notes-text').readOnly).toBe(true);
  expect(el('notes-fields').disabled).toBe(false);
  expect(el('notes-save').disabled).toBe(true);
  expect(feature.view.dirty).toBe(true);
  submit();
  expect(handlers.post).toHaveBeenCalledOnce();
  click('[data-notes-cancel]');
  await vi.waitFor(() => expect(feature.view.draft).toBeNull());
  expect(el('notes-load-status').textContent).toMatch(/refresh Settings.*reopen/i);
  expect(document.activeElement).toBe(document.querySelector('.weight-dialog-header [data-notes-close]'));
});

it('never adopts a newer epoch when reloading an unavailable Timeline note with matching IDs', async () => {
  const data = history([item()]);
  const { handlers } = open(data); await ready();
  click('[data-notes-edit]'); edit('notes-text', 'Private draft');
  handlers.post.mockResolvedValueOnce(response({ code: 'NOTE_REVISION_CONFLICT' }, 409));
  submit();
  await vi.waitFor(() => expect(feature.view.draft.unavailable).toBe(true));
  data.context_epoch = 'b'.repeat(64);
  data.items = [item({ note: 'Different enclosure' })];
  click('[data-notes-reload-draft]');
  await vi.waitFor(() => expect(feature.view.loading).toBe(false));
  expect(el('notes-text').value).toBe('Private draft');
  expect(el('resident-notes-modal').textContent).not.toContain('Different enclosure');
  expect(el('notes-save').disabled).toBe(true);
  submit();
  expect(handlers.post).toHaveBeenCalledOnce();
});

it('dirty close/cancel and note replacement require confirmation, preserve on cancellation and restore trigger focus on close', async () => {
  const { ctx } = open(history([item()])); await ready(); draft('Keep this'); ctx.deps.showConfirmDialog.mockResolvedValueOnce(false);
  expect(await feature.close()).toBe(false); expect(el('notes-text').value).toBe('Keep this');
  ctx.deps.showConfirmDialog.mockResolvedValueOnce(false); click('[data-notes-edit]'); await vi.waitFor(() => expect(ctx.deps.showConfirmDialog).toHaveBeenCalledTimes(2));
  expect(feature.view.draft.mode).toBe('create'); await vi.waitFor(() => expect(feature.view.choosing).toBe(false));
  click('[data-notes-edit]'); await vi.waitFor(() => expect(feature.view.draft.mode).toBe('edit'));
  click('[data-notes-cancel]'); await vi.waitFor(() => expect(feature.view.draft).toBeNull());
  expect(await feature.close()).toBe(true); expect(document.activeElement).toBe(el('trigger'));
});

it('beforeunload and idle use feature-owned drafts and release without retaining detached private fields', async () => {
  const { ctx } = open(); await ready(); stopUnload = installUnloadGuard(window); stopIdle = bindIdleReturn(ctx);
  el('notes-text').focus(); draft('Private draft'); expect(hasUnsavedDrafts()).toBe(false); expect(reloadBlocked(ctx)).toBe(true);
  const event = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(event); expect(event.defaultPrevented).toBe(true);
  const field = el('notes-text'); feature.invalidate(); expect(field.value).toBe(''); expect(feature.view.draft).toBeNull(); expect(feature.view.items).toEqual([]);
  expect(await feature.close()).toBe(true); expect(reloadBlocked(ctx)).toBe(false);
});

it.each([401, 403])('%s wipes notes, names and retry payloads before reading an unauthorized body', async status => {
  const { handlers, ctx } = open(history([item()])); await ready(); draft('Private <img onerror>'); const field = el('notes-text');
  const body = vi.fn(); handlers.post.mockResolvedValueOnce({ ok: false, status, json: body }); submit();
  await vi.waitFor(() => expect(feature.view.invalid).toBe(true)); expect(body).not.toHaveBeenCalled(); expect(field.value).toBe('');
  expect(ctx.state.photoAccessEpoch).toBe(1);
  expect(el('resident-notes-modal').outerHTML).not.toMatch(/Fern|Synthetic note|Private|resident_id=/);
  expect(el('resident-notes-modal').querySelectorAll('input, textarea, [data-notes-edit]')).toHaveLength(0); expect(ctx.deps.showConfirmDialog).not.toHaveBeenCalled(); expect(feature.view.operation).toBeNull();
});

it.each(['fetch', 'body'])('pending %s times out after 30 seconds and invalidation ignores late success', async phase => {
  const { handlers, ctx } = open(); await ready(); draft(); vi.useFakeTimers(); const pending = deferred();
  handlers.post.mockReturnValueOnce(phase === 'fetch' ? pending.promise : Promise.resolve({ ok: true, status: 201, json: () => pending.promise })); submit();
  submit(); expect(handlers.post).toHaveBeenCalledOnce(); expect(await feature.close()).toBe(false);
  await vi.advanceTimersByTimeAsync(30000); expect(el('notes-save-status').textContent).toContain('timed out'); expect(el('notes-text').readOnly).toBe(true);
  const saved = item({ note_id: feature.view.operation.payload.operation_id }); ctx.state.evidenceEpoch++; feature.invalidate();
  pending.resolve(phase === 'fetch' ? response(saved) : saved); await vi.advanceTimersByTimeAsync(0);
  expect(feature.view.operation).toBeNull(); expect(feature.view.items).toEqual([]); expect(el('resident-notes-modal').textContent).not.toContain('Keeper text');
});

it('uses secure getRandomValues fallback and fails visibly without secure randomness', async () => {
  const { handlers } = open(); await ready(); draft(); vi.stubGlobal('crypto', {}); submit();
  expect(el('notes-save-status').textContent).toContain('secure request id'); expect(handlers.post).not.toHaveBeenCalled();
  vi.stubGlobal('crypto', { getRandomValues: array => array.fill(1) }); submit();
  await vi.waitFor(() => expect(el('notes-save-status').textContent).toBe('Note saved.')); expect(JSON.parse(handlers.post.mock.calls[0][1].body).operation_id).toBe('01010101-0101-4101-8101-010101010101');
});
