import { afterEach, expect, it, vi } from 'vitest';
import { openWeightHistory } from '../../public/app/features/weights/controller.js';
import { ready, history as weightHistory } from './weight-fixture.js';
import { setupLengths, lengthRow, lengthHistory, lengthReady, selectSeries, el, edit, change, deferred, response } from './length-fixture.js';

let feature;
afterEach(() => { feature?.dispose(); feature = null; vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const totalRow = () => ({ ...lengthRow('total-one', 'total', null, '2026-01-04'), source_value: '000245.750000', millimetres: '245.75' });
const rows = () => [lengthRow(), lengthRow('width', 'other', 'Shell width'), totalRow()];

it('retains an empty Other selection on retry after another tab moves its last measurement', async () => {
  const label = 'Café: width', key = `other:${label}`;
  const moved = lengthRow('width', 'other', label);
  const items = [lengthRow(), totalRow(), moved];
  const fixture = setupLengths(items);
  feature = await fixture.open();
  fixture.handlers.history.mockRejectedValueOnce(new Error('Offline'));
  change('length-series', key);
  const retry = document.querySelector('[data-length-reload]');
  await vi.waitFor(() => expect(retry.hidden).toBe(false));
  items.pop();
  fixture.handlers.history.mockResolvedValueOnce(response(lengthHistory(items, key, { revision: 'b'.repeat(64) })));
  retry.click();
  await lengthReady();
  const options = () => [...el('length-series').options].filter(option => option.value === key);
  expect(query(fixture).get('series')).toBe(key);
  expect(fixture.handlers.history).toHaveBeenCalledTimes(3);
  expect(feature.view.seriesKey).toBe(key);
  expect(el('length-series').value).toBe(key);
  expect(options()).toHaveLength(1);
  expect(options()[0].text).toBe(label);
  expect(el('length-labels').options).toHaveLength(0);
  expect(feature.view.items).toEqual([]);
  expect(feature.view.chart).toBeNull();
  expect(el('length-chart-state').dataset.chartState).toBe('empty');
  expect(el('length-accessible-values').querySelectorAll('li')).toHaveLength(0);
  expect(el('length-recorded-date').options).toHaveLength(1);
  expect(el('length-type').value).toBe('');
  expect(fixture.handlers.post).not.toHaveBeenCalled();
  items.push(moved);
  retry.click();
  await lengthReady();
  expect(options()).toHaveLength(1);
  expect(feature.view.items).toEqual([moved]);
  items.pop();
  await selectSeries('total');
  expect(options()).toHaveLength(0);
});
const query = fixture => new URL(fixture.handlers.history.mock.calls.at(-1)[0], 'http://localhost').searchParams;
async function openWeight(fixture, scope = {}) {
  feature = openWeightHistory(fixture.ctx, { terrarium: 'custom', resident: 'animal', name: 'Fern', ...scope });
  await ready();
  expect(el('weight-tab').getAttribute('aria-selected')).toBe('true');
  expect(el('length-panel').children).toHaveLength(0);
}
function activate(key = 'click') {
  el('length-tab').focus();
  if (key === 'click') el('length-tab').click();
  else el('length-tab').dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
}

it.each(['click', 'Enter', ' '])('starts Length history at explicit Total Length via %s without classifying the entry', async key => {
  const items = rows(), fixture = setupLengths(items), pending = deferred();
  fixture.handlers.history.mockReturnValueOnce(pending.promise);
  await openWeight(fixture);
  expect(fixture.handlers.history).not.toHaveBeenCalled();
  activate(key);
  await vi.waitFor(() => expect(fixture.handlers.history).toHaveBeenCalledOnce());
  expect(query(fixture).get('series')).toBe('total');
  expect(query(fixture).get('offset')).toBe('0'); expect(query(fixture).get('limit')).toBe('100');
  expect(el('length-series').value).toBe('total'); expect(el('length-type').value).toBe('');
  expect(el('length-series').querySelector('option[value=""]')).toBeNull();
  expect([...el('length-series').options].map(option => option.value)).toEqual(['svl', 'total']);
  expect(el('length-chart-state').dataset.chartState).toBe('loading');
  pending.resolve(response(lengthHistory(items, 'total'))); await lengthReady();
  expect(feature.view.seriesKey).toBe('total'); expect(feature.view.items).toEqual([items[2]]);
  expect(feature.view.records).toEqual([items[2]]); expect(el('length-series').value).toBe('total');
  expect(el('length-series').querySelector('option[value=""]')).toBeNull();
  expect([...el('length-series').options].map(option => option.value)).toEqual(['svl', 'total', 'other:Shell width']);
  expect(el('length-accessible-values').querySelectorAll('li')).toHaveLength(1);
  expect(el('length-accessible-values').textContent).toBe('Jan 4, 2026: 245.75 mm');
  expect([...el('length-recorded-date').options].map(option => option.value)).toEqual(['', '2026-01-04']);
  expect(el('length-type').value).toBe(''); expect(el('length-value').value).toBe('');
  expect(el('length-label').value).toBe(''); expect(fixture.handlers.post).not.toHaveBeenCalled();
});

it.each([
  ['only SVL', [lengthRow()]],
  ['only Other', [lengthRow('width', 'other', 'Shell width')]],
  ['SVL and Other', [lengthRow(), lengthRow('width', 'other', 'Shell width')]],
  ['zero-history metadata', []]
])('keeps an honest empty Total Length with %s rather than selecting available evidence', async (_name, items) => {
  const fixture = setupLengths(items); await openWeight(fixture); activate(); await lengthReady();
  expect(query(fixture).get('series')).toBe('total'); expect(fixture.handlers.history).toHaveBeenCalledOnce();
  expect(feature.view.seriesKey).toBe('total'); expect(el('length-series').value).toBe('total');
  expect(feature.view.items).toEqual([]); expect(feature.view.records).toEqual([]); expect(feature.view.chart).toBeNull();
  expect(feature.view.series.map(series => series.series_key)).toEqual([...new Set(items.map(item => item.series_key))]);
  expect(el('length-chart-state').dataset.chartState).toBe('empty');
  expect(el('length-chart-state').textContent).toBe('No Total Length measurements recorded yet.');
  expect(el('length-accessible-values').querySelectorAll('li')).toHaveLength(0);
  expect(el('length-recorded-date').options).toHaveLength(1);
  expect(el('length-series').querySelector('option[value=""]')).toBeNull();
  expect([...el('length-series').options].map(option => option.value)).toEqual(['svl', 'total', ...items.filter(item => item.measurement_type === 'other').map(item => item.series_key)]);
  expect(el('length-type').value).toBe(''); expect(el('length-save').disabled).toBe(false);
  expect(fixture.handlers.post).not.toHaveBeenCalled();
});

it('keeps Total, SVL and each Other label separately selectable without changing entry classification', async () => {
  const items = [...rows(), { ...lengthRow('height', 'other', 'Shell height'), source_value: '14.50', millimetres: '14.5' }];
  const fixture = setupLengths(items); await openWeight(fixture); activate(); await lengthReady();
  for (const selected of ['svl', 'other:Shell width', 'other:Shell height', 'total']) {
    await selectSeries(selected);
    expect(query(fixture).get('series')).toBe(selected); expect(el('length-series').value).toBe(selected);
    expect(feature.view.items).toEqual(items.filter(item => item.series_key === selected));
    expect(feature.view.records).toEqual(items.filter(item => item.series_key === selected));
    expect(el('length-accessible-values').querySelectorAll('li')).toHaveLength(1);
    expect(el('length-type').value).toBe(''); expect(el('length-value').value).toBe('');
  }
  expect(fixture.handlers.post).not.toHaveBeenCalled();
});

it('cancel keeps selected Other and the exact draft; confirmed replacement and reopened scopes start fresh', async () => {
  const fixture = setupLengths(rows()); await openWeight(fixture); activate(); await lengthReady();
  await selectSeries('other:Shell width'); change('length-type', 'svl'); edit('length-value', '00099.500000');
  fixture.ctx.deps.showConfirmDialog.mockResolvedValueOnce(false); change('length-series', 'total');
  await vi.waitFor(() => expect(el('length-series').value).toBe('other:Shell width'));
  expect(feature.view.seriesKey).toBe('other:Shell width'); expect(el('length-type').value).toBe('svl');
  expect(el('length-value').value).toBe('00099.500000'); expect(query(fixture).get('series')).toBe('other:Shell width');
  fixture.ctx.deps.showConfirmDialog.mockResolvedValueOnce(false); el('weight-tab').click();
  await vi.waitFor(() => expect(el('weight-tab').getAttribute('aria-disabled')).toBe('false'));
  expect(el('length-series').value).toBe('other:Shell width'); expect(el('length-value').value).toBe('00099.500000');
  el('weight-tab').click(); await ready(); activate(); await lengthReady();
  expect(el('length-series').value).toBe('total'); expect(el('length-type').value).toBe(''); expect(el('length-value').value).toBe('');
  await selectSeries('svl'); expect(await feature.close()).toBe(true); feature = null;
  await openWeight(fixture); activate('Enter'); await lengthReady();
  expect(el('length-series').value).toBe('total'); expect(el('length-type').value).toBe('');
  feature.dispose(); fixture.ctx.state.activeTerrarium = 'second-habitat';
  fixture.weightHandlers.history.mockResolvedValue(response(weightHistory([], { terrarium_id: 'second-habitat', resident_id: 'second-animal' })));
  fixture.handlers.history.mockImplementation(async path => {
    const parameters = new URL(path, 'http://localhost').searchParams;
    return response(lengthHistory([], parameters.get('series'), { terrarium_id: parameters.get('terrarium'), resident_id: parameters.get('resident_id') }));
  });
  feature = openWeightHistory(fixture.ctx, { terrarium: 'second-habitat', resident: 'second-animal', name: 'Moss' });
  await ready(); expect(fixture.weightHandlers.history).toHaveBeenCalledTimes(4);
  expect(el('weight-tab').getAttribute('aria-selected')).toBe('true'); activate(' '); await lengthReady();
  expect(query(fixture).get('terrarium')).toBe('second-habitat'); expect(query(fixture).get('resident_id')).toBe('second-animal');
  expect(query(fixture).get('series')).toBe('total'); expect(el('length-series').value).toBe('total');
  expect(feature.view.items).toEqual([]); expect(el('length-type').value).toBe(''); expect(fixture.handlers.post).not.toHaveBeenCalled();
});
