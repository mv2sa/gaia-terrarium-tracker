import { expect, vi } from 'vitest';
import { openResidentNotes } from '../../public/app/features/resident-notes/controller.js';

const epoch = 'a'.repeat(64);
export const id = '11111111-1111-4111-8111-111111111111';
export const leaf = '22222222-2222-4222-8222-222222222222';
export const item = (extra = {}) => ({ note_id: id, revision_id: id, date: '2026-01-03', note: 'Synthetic note', source: null,
  created_at: '2026-01-03T12:00:00Z', updated_at: '2026-01-03T12:00:00Z', actor: { label: 'Keeper' },
  revisions: [{ revision_id: id, note: 'Synthetic note', entered_at: '2026-01-03T12:00:00Z', actor: { label: 'Keeper' } }], ...extra });
export const history = (items = [], extra = {}) => ({ terrarium_id: 'custom', resident_id: 'animal', context_epoch: epoch, installation_timezone: 'UTC', items, unavailable: [], skipped_lines: 0, ...extra });
export const response = (data, status = 200) => ({ ok: status < 400, status, json: async () => data });
export const el = id => document.getElementById(id);
export const edit = (id, value) => { el(id).value = value; el(id).dispatchEvent(new Event('input', { bubbles: true })); };
export const click = selector => document.querySelector(selector).click();
export const submit = () => el('notes-editor').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
export const ready = () => vi.waitFor(() => expect(el('notes-add')?.disabled).toBe(false));
export const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

export function setup(data = history()) {
  document.body.innerHTML = '<form id="baseline-form"><input value="Unrelated draft"></form><button class="tab-btn active">Settings</button><button id="trigger" data-resident-notes="animal" data-resident-name="Fern">Notes</button><button id="other" data-resident-notes="other" data-resident-name="Moss">Other notes</button>';
  const handlers = { history: vi.fn(async () => response(data)), post: vi.fn(async (path, options) => {
    const payload = JSON.parse(options.body), previous = path.includes('/revisions?') ? data.items.find(item => path.includes(item.note_id)) : null;
    const saved = item({ note_id: previous?.note_id || payload.operation_id, revision_id: payload.operation_id, date: previous?.date || payload.date,
      ...(data.date ? { resident_id: new URL(path, 'http://localhost').searchParams.get('resident_id') } : {}),
      note: payload.note, source: previous?.source || null, revisions: [...(previous?.revisions || []), { revision_id: payload.operation_id, note: payload.note, entered_at: '2026-01-03T13:00:00Z', actor: { label: 'Keeper' } }] });
    data.items = [saved, ...data.items.filter(item => item.note_id !== saved.note_id)];
    return response(saved, 201);
  }) };
  const ctx = { state: { activeTerrarium: 'custom', evidenceEpoch: 0 }, deps: {
    document, window, fetch: vi.fn((path, options = {}) => options.method === 'POST' ? handlers.post(path, options) : handlers.history(path, options)),
    openModal: modal => { modal.hidden = false; }, closeModal: modal => { modal.hidden = true; }, lockBodyScroll: vi.fn(), unlockBodyScroll: vi.fn(), showConfirmDialog: vi.fn(async () => true)
  } };
  return { ctx, handlers, open: (scope = {}) => openResidentNotes(ctx, { terrarium: 'custom', resident: 'animal', name: 'Fern', trigger: el('trigger'), ...scope }) };
}
