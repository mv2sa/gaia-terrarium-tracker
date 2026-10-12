import { afterEach, expect, it, vi } from 'vitest';
import { measurementPanelMarkup, renderMeasurementValues, renderMeasurementChart, renderMeasurementAmendments } from '../../public/app/features/weights/measurements/view.js';
import { lengthDefinition } from '../../public/app/features/weights/measurements/definitions.js';
import { formatWeightDate } from '../../public/app/features/weights/values.js';
import { plotLength } from '../../public/app/features/weights/lengths/values.js';
import { lengthRow, setupLengths, selectSeries, change, el } from './length-fixture.js';

let feature;
afterEach(() => { feature?.dispose(); feature = null; document.body.replaceChildren(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
function setup(items, seriesKey = 'svl') {
  document.body.innerHTML = measurementPanelMarkup(lengthDefinition);
  const configs = [];
  class Chart { constructor(canvas, config) { configs.push(config); this.destroy = vi.fn(); } }
  const ctx = { deps: { document, window: { Chart, getComputedStyle: () => ({ getPropertyValue: key => `token-${key}` }) } } };
  const view = { items, records: items, seriesKey, unit: 'cm', timezone: 'UTC' };
  return { ctx, view, configs };
}
it('length chart, dates and semantic list use only the selected series with straight connections, no zero baseline or target', () => {
  const items = [lengthRow(), { ...lengthRow('two', 'svl', null, '2026-04-02'), source_value: '0.000001', millimetres: '0.000001' }];
  const original = JSON.stringify(items), { ctx, view, configs } = setup(items);
  renderMeasurementValues(document, view, lengthDefinition); renderMeasurementChart(ctx, view, lengthDefinition);
  const config = configs[0]; expect(config.type).toBe('scatter'); expect(config.options.scales.y.beginAtZero).toBe(false);
  expect(config.data.datasets[0]).toMatchObject({ showLine: true, borderWidth: 2, tension: 0, spanGaps: false, fill: false, pointRadius: 4, pointHoverRadius: 6, pointBorderWidth: 1,
    backgroundColor: 'token---chart-temperature', borderColor: 'token---chart-temperature' });
  expect(config.options.scales.y.min).toBeGreaterThan(0);
  expect(config.options.plugins.telemetryOverlays.targetBands).toEqual([]); expect(config.data.datasets[0].data[1].y).toBeGreaterThan(0);
  expect(config.data.datasets[0].data[0].y).toBe(12.05);
  expect(config.options.plugins.tooltip.callbacks.label({ dataIndex: 0 })).toBe('12.05 cm'); expect(config.options.plugins.tooltip.callbacks.label({ dataIndex: 1 })).toBe('<0.01 cm');
  expect(document.querySelectorAll('#length-accessible-values li')).toHaveLength(2); expect(document.querySelector('#length-recorded-date').options).toHaveLength(3);
  expect(document.querySelector('#length-accessible-values').textContent).toContain('<0.01 cm'); expect(JSON.stringify(items)).toBe(original);
  renderMeasurementAmendments(document, [lengthRow('old', 'other', '<script>Shell width</script>')], 'UTC', () => '12:00 PM', lengthDefinition);
  expect(document.querySelector('#length-amendments script')).toBeNull(); expect(document.querySelector('#length-amendments').textContent).toContain('<script>Shell width</script>');
});
it('sorts only the chart copy and keeps every converted tooltip matched to its precise effective point', () => {
  const first = Object.freeze(lengthRow('first', 'svl', null, '2026-01-03'));
  const middle = Object.freeze({ ...lengthRow('leaf', 'svl', null, '2026-02-14'), source_value: '12.5250001', source_unit: 'cm', millimetres: '125.250001' });
  const last = Object.freeze({ ...lengthRow('last', 'svl', null, '2026-04-02'), source_value: '5.00', source_unit: 'in', millimetres: '127' });
  const items = Object.freeze([last, first, middle]), sorted = [first, middle, last];
  const { ctx, view, configs } = setup(items);
  view.records = [{ ...middle, record_id: 'earlier', effective: false, source_value: '99', millimetres: '990' }, ...items];
  renderMeasurementValues(document, view, lengthDefinition); renderMeasurementChart(ctx, view, lengthDefinition);
  const config = configs[0], tooltip = config.options.plugins.tooltip.callbacks;
  expect(config.data.datasets).toHaveLength(1);
  expect(config.data.datasets[0].data).toEqual(sorted.map(item => ({ x: Date.parse(`${item.measured_date}T00:00:00Z`), y: plotLength(item.millimetres, 'cm') })));
  for (const [index, label] of ['12.05 cm', '12.5250001 cm', '12.7 cm'].entries()) {
    expect(tooltip.label({ dataIndex: index })).toBe(label);
    expect(tooltip.title([{ dataIndex: index }])).toBe(formatWeightDate(sorted[index].measured_date));
  }
  expect(config.options.scales.x.type).toBe('linear'); expect(config.options.animation).toBe(false);
  expect(view.items).toBe(items); expect(items).toEqual([last, first, middle]); expect(items[2]).toBe(middle);
  expect(view.records[0].millimetres).toBe('990');
  expect([...document.getElementById('length-recorded-date').options].slice(1).map(option => option.value)).toEqual(items.map(item => item.measured_date));
});
it('initial markup offers only standard history types with Total Length selected, but keeps entry classification blank and required', () => {
  setup([]);
  expect(el('length-series').querySelector('option[value=""]')).toBeNull();
  expect([...el('length-series').options].map(option => option.value)).toEqual(['svl', 'total']);
  expect(el('length-series').value).toBe('total');
  expect(el('length-type').querySelector('option[value=""]').textContent).toBe('Choose a measurement type');
  expect(el('length-type').value).toBe(''); expect(el('length-type').required).toBe(true);
});
it.each([['svl', 'No lengths recorded yet.'], ['total', 'No Total Length measurements recorded yet.']])('empty length history (%s) keeps its selected state and does not construct a series', (seriesKey, message) => {
  const { ctx, view, configs } = setup([], seriesKey); renderMeasurementChart(ctx, view, lengthDefinition);
  expect(configs).toEqual([]); expect(view.chart).toBeNull();
  expect(document.getElementById('length-chart-state').textContent).toBe(message);
  expect(document.getElementById('length-chart-state').dataset.chartState).toBe('empty');
});
it('a single length has only its observed point and the existing half-day date padding', () => {
  const { ctx, view, configs } = setup([lengthRow()]); renderMeasurementChart(ctx, view, lengthDefinition);
  expect(configs[0].data.datasets[0].data).toEqual([{ x: Date.parse('2026-01-01T00:00:00Z'), y: 12.05 }]);
  expect(configs[0].options.scales.x.max - configs[0].options.scales.x.min).toBe(86400000);
});
it('series changes and display conversion never connect different types or Other labels', async () => {
  const rows = [lengthRow('svl'), lengthRow('total', 'total'), lengthRow('width-one', 'other', 'Shell width'),
    { ...lengthRow('width-two', 'other', 'Shell width', '2026-04-02'), source_value: '130.000001', millimetres: '130.000001' },
    { ...lengthRow('height', 'other', 'Shell height'), source_value: '25', millimetres: '25' }];
  const fixture = setupLengths(rows), configs = [];
  class Chart { constructor(canvas, config) { configs.push(config); this.destroy = vi.fn(); } }
  vi.stubGlobal('Chart', Chart);
  feature = await fixture.open();
  expect(configs).toHaveLength(1);
  expect(configs[0].data.datasets[0].data.map(point => point.y)).toEqual([120.5]);
  expect(feature.view.items.map(item => item.series_key)).toEqual(['total']);
  for (const [series, values] of [['other:Shell width', [120.5, 130.000001]], ['other:Shell height', [25]], ['total', [120.5]], ['svl', [120.5]]]) {
    await selectSeries(series);
    expect(configs.at(-1).data.datasets).toHaveLength(1);
    expect(configs.at(-1).data.datasets[0].data.map(point => point.y)).toEqual(values);
    expect(feature.view.items.every(item => item.series_key === series)).toBe(true);
  }
  await selectSeries('other:Shell width'); change('length-display-unit', 'in');
  await vi.waitFor(() => expect(el('length-preference-status').textContent).toBe('Saved.'));
  expect(configs.at(-1).data.datasets[0].data.map(point => point.y)).toEqual([plotLength('120.5', 'in'), plotLength('130.000001', 'in')]);
  expect(feature.view.items.map(item => item.record_id)).toEqual(['width-one', 'width-two']);
  expect(rows[4].millimetres).toBe('25'); expect(fixture.handlers.post).not.toHaveBeenCalled();
});
