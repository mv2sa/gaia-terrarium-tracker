import { expect, vi } from 'vitest';
import { openWeightHistory } from '../../public/app/features/weights/controller.js';
import { createInitialAppState } from '../../public/app/app-state.js';

export const epoch = 'a'.repeat(64);
export const row = (id = 'one', date = '2026-01-01') => ({ version: 2, record_id: id, root_record_id: id, effective: true, source_value: '00042.50', source_unit: 'g', grams: '42.5', measured_date: date, entered_at: '2026-01-02T12:00:00Z', note: '<script>keeper text</script>', actor: { label: 'Keeper' } });
export const history = (items = [], extra = {}) => ({ terrarium_id: 'custom', resident_id: 'animal', context_epoch: epoch, installation_timezone: 'UTC', preferred_unit: 'g', target: null, items, records: items, total: items.length, bounds: items.length ? { first: items[0].measured_date, last: items.at(-1).measured_date } : null, revision: 'b'.repeat(64), next_offset: null, skipped_lines: 0, ...extra });
export const response = (data, status = 200) => ({ ok: status < 400, status, json: async () => data });
export const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
export const el = id => document.getElementById(id);
export const click = selector => document.querySelector(selector).click();
export const edit = (id, value) => { el(id).value = value; el(id).dispatchEvent(new Event('input', { bubbles: true })); };
export const change = (id, value) => { el(id).value = value; el(id).dispatchEvent(new Event('change', { bubbles: true })); };
export const submit = () => el('weight-entry-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
export const ready = () => vi.waitFor(() => expect(el('weight-save')?.disabled).toBe(false));
export function fill(value = '42.50', date = '2026-01-03') { edit('weight-value', value); el('weight-measured').value = date; }
export async function correct(date = '2026-01-01') {
  click('[data-weight-correct]');
  await vi.waitFor(() => expect(el('weight-date-picker').hidden).toBe(false));
  change('weight-measured', date);
  await vi.waitFor(() => expect(el('weight-date-status').textContent).not.toContain('Loading'));
}
export function setup(data = history()) {
  document.body.innerHTML = '<form id="baseline-form"><input id="baseline-draft" value="unsaved"></form><button class="tab-btn active">Settings</button><button id="trigger" data-resident-weights="animal" data-resident-name="Fern">Weight history</button><button id="other" data-resident-weights="other" data-archived="true">Other history</button>';
  const handlers = {
    history: vi.fn(async () => response(data)),
    date: vi.fn(async date => response({ ...data, items: data.items.filter(item => item.measured_date === date), records: data.records.filter(item => item.measured_date === date), measured_date: date, limit: 1, offset: 0, next_offset: null })),
    post: vi.fn(async () => response({ record: row('saved', '2026-01-03') }, 201)),
    preference: vi.fn(async (path, options) => response({ preferred_unit: options?.body ? JSON.parse(options.body).unit : 'oz', context_epoch: epoch })),
    target: vi.fn(async (path, options) => response({ target: JSON.parse(options.body).target, preferred_unit: data.preferred_unit, context_epoch: data.context_epoch }))
  };
  const ctx = { state: { ...createInitialAppState(), activeTerrarium: 'custom' }, deps: {
    document, window, fetch: vi.fn(async (path, options = {}) => {
      const url = new URL(path, 'http://localhost');
      if (options.method === 'PUT') return url.pathname.endsWith('/target') ? handlers.target(path, options) : handlers.preference(path, options);
      if (options.method === 'POST') return handlers.post(path, options);
      if (url.searchParams.has('measured_date')) return handlers.date(url.searchParams.get('measured_date'), path, options);
      return handlers.history(path, options);
    }),
    openModal: modal => { modal.hidden = false; }, closeModal: modal => { modal.hidden = true; },
    lockBodyScroll: vi.fn(), unlockBodyScroll: vi.fn(), showConfirmDialog: vi.fn(async () => true)
  }, actions: {} };
  const open = (scope = {}) => openWeightHistory(ctx, { terrarium: 'custom', resident: 'animal', name: 'Fern', trigger: el('trigger'), ...scope });
  return { ctx, handlers, open };
}
