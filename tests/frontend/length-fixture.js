import { expect, vi } from 'vitest';
import { setup as weightSetup, history as weightHistory, response, epoch, el, change } from './weight-fixture.js';
export { response, el, change, edit, click, deferred } from './weight-fixture.js';

export const lengthRow = (id = 'length-one', type = 'svl', label = null, date = '2026-01-01') => ({ version: 1, record_id: id, root_record_id: id, effective: true,
  measured_date: date, source_value: '000120.50', source_unit: 'mm', millimetres: '120.5', measurement_type: type, measurement_label: label,
  series_key: type === 'other' ? `other:${label}` : type, note: '<script>length note</script>', entered_at: '2026-01-02T12:00:00Z', actor: { label: 'Keeper' } });
export function lengthHistory(items = [], selected = null, extra = {}) {
  const series = [...new Set(items.map(item => item.series_key))].map(key => {
    const rows = items.filter(item => item.series_key === key), first = rows[0];
    return { series_key: key, measurement_type: first.measurement_type, measurement_label: first.measurement_label, total: rows.length, bounds: { first: first.measured_date, last: rows.at(-1).measured_date } };
  });
  const leaves = selected ? items.filter(item => item.series_key === selected) : [];
  return { ...weightHistory(leaves), preferred_unit: 'mm', target: undefined, series, series_key: selected, records: leaves, bounds: leaves.length ? { first: leaves[0].measured_date, last: leaves.at(-1).measured_date } : null, ...extra };
}
export function setupLengths(items = []) {
  const fixture = weightSetup();
  const handlers = {
    history: vi.fn(async path => response(lengthHistory(items, new URL(path, 'http://localhost').searchParams.get('series')))),
    date: vi.fn(async (date, path) => { const selected = new URL(path, 'http://localhost').searchParams.get('series'); return response({ ...lengthHistory(items.filter(item => item.measured_date === date), selected), measured_date: date, next_offset: null }); }),
    post: vi.fn(async (path, options) => {
      const payload = JSON.parse(options.body), record = { ...lengthRow(payload.operation_id, payload.measurement_type, payload.measurement_label, payload.measured_date), ...payload };
      record.series_key = record.measurement_type === 'other' ? `other:${record.measurement_label}` : record.measurement_type;
      items.push(record); return response({ record }, 201);
    }),
    preference: vi.fn(async (path, options) => response({ preferred_unit: JSON.parse(options.body).unit, context_epoch: epoch }))
  };
  const weightFetch = fixture.ctx.deps.fetch.getMockImplementation();
  fixture.ctx.deps.fetch.mockImplementation((path, options = {}) => {
    const url = new URL(path, 'http://localhost');
    if (!url.pathname.startsWith('/api/resident-lengths')) return weightFetch(path, options);
    if (options.method === 'PUT') return handlers.preference(path, options);
    if (options.method === 'POST') return handlers.post(path, options);
    if (url.searchParams.has('measured_date')) return handlers.date(url.searchParams.get('measured_date'), path, options);
    return handlers.history(path, options);
  });
  const open = async () => { const feature = fixture.open(); await vi.waitFor(() => expect(el('weight-save').disabled).toBe(false)); el('length-tab').click(); await lengthReady(); return feature; };
  return { ...fixture, handlers, weightHandlers: fixture.handlers, open };
}
export const lengthReady = () => vi.waitFor(() => expect(el('length-save')?.disabled).toBe(false));
export async function selectSeries(series) { change('length-series', series); await Promise.resolve(); await lengthReady(); }
export function fillLength(type = 'svl', value = '000120.50', date = '2026-01-03', label = '') {
  change('length-type', type); el('length-value').value = value; el('length-value').dispatchEvent(new Event('input', { bubbles: true }));
  el('length-measured').value = date; el('length-label').value = label;
}
export const submitLength = () => el('length-entry-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
