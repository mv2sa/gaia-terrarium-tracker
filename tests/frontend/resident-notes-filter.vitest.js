import { afterEach, expect, it, vi } from 'vitest';
import { setup, history, item, id, leaf, response, el, click, edit, submit, ready, deferred } from './notes-fixture.js';
import { installUnloadGuard } from '../../public/app/core/unload-guard.js';
import { reloadBlocked } from '../../public/app/core/idle-return.js';

let feature, stopUnload;
afterEach(() => { feature?.dispose(); feature = null; stopUnload?.(); stopUnload = null; vi.restoreAllMocks(); document.body.replaceChildren(); });

const control = label => {
  const modal = el('resident-notes-modal');
  const labelled = [...modal.querySelectorAll('label')].find(node => node.textContent.trim() === label);
  return labelled?.control || modal.querySelector(`[aria-label="${label}"]`);
};
const set = (node, value) => { node.value = value; node.dispatchEvent(new Event('input', { bubbles: true })); node.dispatchEvent(new Event('change', { bubbles: true })); };
const clear = () => [...el('resident-notes-modal').querySelectorAll('button')].find(button => button.textContent.trim() === 'Clear filters').click();
const visible = node => !node.closest('[hidden]');
const records = () => [...el('notes-list').querySelectorAll('.notes-record')].filter(visible).map(node => node.textContent);
const visibleText = text => [...el('notes-list').querySelectorAll('*')].some(node => visible(node) && [...node.childNodes].some(child => child.nodeType === Node.TEXT_NODE && child.textContent.includes(text)));
const data = () => history([
  item({ revision_id: leaf, note: 'Current [Fern] leaf', updated_at: '2026-01-05T01:00:00Z', revisions: [
    item().revisions[0], { revision_id: leaf, note: 'Current [Fern] leaf', entered_at: '2026-01-05T01:00:00Z', actor: { label: 'Keeper' } }
  ] }),
  item({ note_id: '33333333-3333-4333-8333-333333333333', date: '2026-01-03', note: 'Fern second' }),
  item({ note_id: '44444444-4444-4444-8444-444444444444', date: '2026-01-04', note: 'Fern newer' })
]);
const open = async value => { const fixture = setup(value); feature = fixture.open(); await ready(); return fixture; };

it('filters current saved text literally and case-insensitively, combines the calendar date, and retains versions and order', async () => {
  const { handlers } = await open(data());
  const search = control('Find in current notes'), date = control('On date');
  expect(search.type).toBe('search'); expect(date.type).toBe('date');
  const reads = handlers.history.mock.calls.length;
  const originalOrder = records();
  set(search, '  fErN  ');
  expect(records()).toEqual(originalOrder); expect(records()[0]).toContain('Fern newer');
  set(date, '2026-01-03'); expect(records()).toHaveLength(2);
  set(search, '[fern]'); expect(records()).toHaveLength(1); expect(records()[0]).toContain('Earlier versions');
  set(search, 'Synthetic note'); expect(visibleText('No matching notes')).toBe(true);
  set(search, 'current'); set(date, '2026-01-05'); expect(visibleText('No matching notes')).toBe(true);
  clear(); expect(search.value).toBe(''); expect(date.value).toBe(''); expect(records()).toHaveLength(3);
  expect(handlers.history).toHaveBeenCalledTimes(reads); expect(handlers.post).not.toHaveBeenCalled();
});

it('uses Unicode case folding for literal current text and handles an oversized pasted query', async () => {
  await open(history([item({ note: 'προσθήκη' })]));
  const search = control('Find in current notes');
  set(search, 'ΟΣ');
  expect(records()).toHaveLength(1);
  expect(records()[0]).toContain('προσθήκη');
  const pasted = '['.repeat(32001);
  set(search, pasted);
  expect(search.value).toBe(pasted);
  expect(records()).toHaveLength(0);
  expect(visibleText('No matching notes')).toBe(true);
});

it('keeps unavailable cards and skipped warnings visible when no readable notes match', async () => {
  await open(history([item()], { unavailable: [{ note_id: leaf, date: '2026-01-02' }], skipped_lines: 1 }));
  set(control('Find in current notes'), 'absent');
  expect(visibleText('No matches in readable notes')).toBe(true);
  expect(records().some(text => text.includes("This note's history could not be read."))).toBe(true);
  expect(visible(el('notes-skipped'))).toBe(true);
});

it('skipped-only incomplete history does not claim there are no notes', async () => {
  await open(history([], { skipped_lines: 1 }));
  expect(visible(el('notes-skipped'))).toBe(true);
  expect(visibleText('No notes for this resident yet.')).toBe(false);
});

it('filter input is not a draft or unload blocker, while a real draft remains protected', async () => {
  const { ctx, handlers } = await open(history([item()])); stopUnload = installUnloadGuard(window);
  expect(reloadBlocked(ctx)).toBe(true);
  set(control('Find in current notes'), 'synthetic');
  expect(reloadBlocked(ctx)).toBe(true);
  const event = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(event); expect(event.defaultPrevented).toBe(false);
  click('[data-notes-edit]'); edit('notes-text', 'Kept draft'); set(control('Find in current notes'), 'absent');
  expect(el('notes-text').value).toBe('Kept draft'); expect(reloadBlocked(ctx)).toBe(true);
  const draftEvent = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(draftEvent); expect(draftEvent.defaultPrevented).toBe(true);
  ctx.deps.showConfirmDialog.mockResolvedValueOnce(false); expect(await feature.close()).toBe(false);
  expect(el('notes-text').value).toBe('Kept draft'); expect(handlers.post).not.toHaveBeenCalled();
  click('[data-notes-cancel]'); await vi.waitFor(() => expect(feature.view.draft).toBeNull());
  ctx.deps.showConfirmDialog.mockClear(); expect(await feature.close()).toBe(true); expect(ctx.deps.showConfirmDialog).not.toHaveBeenCalled(); expect(reloadBlocked(ctx)).toBe(false);
});

it.each(['503', 'mismatched'])('failed %s reload never shows stale filtered results and retry reapplies the query', async failure => {
  const { handlers } = await open(history([item()])); set(control('Find in current notes'), 'synthetic');
  click('[data-notes-add]'); edit('notes-text', 'New saved note');
  handlers.history.mockResolvedValueOnce(failure === '503' ? response({ error: 'Unavailable' }, 503) : response(history([item({ note: 'Foreign text' })], { resident_id: 'foreign' })));
  submit(); await vi.waitFor(() => expect(el('notes-save-status').textContent).toContain('Note saved, but notes could not be loaded'));
  expect(visibleText('Synthetic note')).toBe(false); expect(visibleText('Foreign text')).toBe(false); expect(visibleText('No matching notes')).toBe(false);
  click('[data-notes-reload]'); await ready();
  expect(control('Find in current notes').value).toBe('synthetic');
  expect(records().some(text => text.includes('Synthetic note'))).toBe(true); expect(records().some(text => text.includes('New saved note'))).toBe(false);
});

it('invalidation and disposal clear filter state, including detached controls', async () => {
  const fixture = await open(history([item()]));
  const search = control('Find in current notes'), date = control('On date');
  set(search, 'private query'); set(date, '2026-01-03'); feature.invalidate();
  expect(search.value).toBe(''); expect(date.value).toBe('');
  feature.dispose(); feature = fixture.open(); await ready();
  expect(control('Find in current notes').value).toBe(''); expect(control('On date').value).toBe('');
});

it('does not leave focus on a filtered-away Edit or steal a later deliberate focus move', async () => {
  await open(history([item()]));
  const search = control('Find in current notes'), button = document.querySelector(`[data-notes-edit="${id}"]`);
  button.focus(); set(search, 'absent');
  expect(el('resident-notes-modal').contains(document.activeElement)).toBe(true);
  expect(document.activeElement).not.toBe(button);
  const chosen = document.querySelector('.weight-dialog-header [data-notes-close]'); chosen.focus();
  set(search, 'synthetic'); expect(document.activeElement).toBe(chosen);
});

it('a successful same-scope draft reload keeps both the draft and current filter', async () => {
  const { handlers } = await open(history([item()]));
  set(control('Find in current notes'), 'synthetic'); click('[data-notes-edit]'); edit('notes-text', 'Kept draft');
  handlers.post.mockResolvedValueOnce(response({ code: 'NOTE_REVISION_CONFLICT', error: 'Unavailable' }, 409)); submit();
  await vi.waitFor(() => expect(feature.view.draft.unavailable).toBe(true));
  const pending = deferred(); handlers.history.mockReturnValueOnce(pending.promise); click('[data-notes-reload-draft]');
  pending.resolve(response(history([item()]))); await ready();
  expect(control('Find in current notes').value).toBe('synthetic'); expect(el('notes-text').value).toBe('Kept draft');
  expect(records().some(text => text.includes('Synthetic note'))).toBe(true); expect(handlers.post).toHaveBeenCalledOnce();
});
