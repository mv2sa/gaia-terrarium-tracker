import { afterEach, expect, it } from 'vitest';
import { timelineItem } from '../../public/app/features/timeline/index.js';
import { residentNoteName } from '../../public/app/features/resident-notes/values.js';

afterEach(() => document.body.replaceChildren());
const event = extra => ({ id: 'synthetic', type: 'note', kind: 'resident', date: '2026-01-03', note: '<img src=x>\nKeeper text', edited: true,
  resident: { id: 'fern', name: 'Fern <b>', archived: false }, source: { date: '2026-01-03' }, ...extra });
it.each([false, true])('labels known residents, archived=%s, escapes text and supplies the existing dialog trigger', archived => {
  document.body.innerHTML = timelineItem(event({ resident: { id: 'fern', name: 'Fern <b>', archived, context_epoch: 'a'.repeat(64) } }), 'UTC');
  expect(document.querySelector('h3').textContent).toContain(`Resident note · Fern <b>${archived ? ' (archived)' : ''}`);
  expect(document.querySelector('.raw-note-text').textContent).toBe('<img src=x>\nKeeper text'); expect(document.querySelector('img,b')).toBeNull();
  expect(document.body.textContent).toContain('Edited'); expect(document.body.textContent).toContain('Linked from the general note for');
  const action = document.querySelector('[data-resident-notes]'); expect(action.dataset.residentNotes).toBe('fern'); expect(action.dataset.archived).toBe(String(archived));
  expect(action.dataset.rosterRevision).toBe('a'.repeat(64));
});
it.each([undefined, 'bad'])('cached entries without a valid recipient revision remain readable but cannot open history (%s)', context_epoch => {
  document.body.innerHTML = timelineItem(event({ resident: { id: 'fern', name: 'Fern', archived: false, context_epoch } }), 'UTC');
  expect(document.body.textContent).toContain('Keeper text');
  expect(document.querySelector('[data-resident-notes]')).toBeNull();
  expect(document.body.textContent).toContain('Refresh Timeline');
});
it('unknown residents remain visible without an invented association or action', () => {
  document.body.innerHTML = timelineItem(event({ resident: { id: 'unknown', name: null, archived: false } }), 'UTC');
  expect(document.querySelector('h3').textContent).toContain('Unknown resident'); expect(document.querySelector('button')).toBeNull();
});
it('keeps a real resident named Unknown resident distinct from a missing roster entry', () => {
  const resident = { id: 'fern', name: 'Unknown resident', archived: true, context_epoch: 'a'.repeat(64) };
  document.body.innerHTML = timelineItem(event({ resident }), 'UTC');
  expect(document.querySelector('[data-resident-notes]')?.dataset.residentNotes).toBe('fern');
  expect(document.querySelector('h3').textContent).toContain('Unknown resident (archived)');
  expect(residentNoteName(resident, [resident, { ...resident, id: 'moss' }])).toBe('Unknown resident (fern) (archived)');
  expect(residentNoteName({ id: 'missing', name: null, archived: true })).toBe('Unknown resident');
});
it('unavailable chains never expose supplied text or linked/edited metadata', () => {
  document.body.innerHTML = timelineItem(event({ unavailable: true }), 'UTC');
  expect(document.body.textContent).toContain("This note's history could not be read."); expect(document.body.textContent).not.toMatch(/Keeper text|Edited|Linked from/);
});
it('general caretaker notes retain the existing rendering and source', () => {
  document.body.innerHTML = timelineItem({ id: 'general', type: 'note', date: '2026-01-03', note: 'General note', revision: { current: false } }, 'UTC');
  expect(document.querySelector('h3').textContent).toBe('Caretaker note Earlier revision'); expect(document.querySelector('.evidence-source-label').textContent).toBe('Notes');
  expect(document.querySelector('[data-resident-notes]')).toBeNull();
});
