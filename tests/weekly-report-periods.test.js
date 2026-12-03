'use strict';

const { latestDueSaturday, weeklyPeriods, weeklyRevision } = require('../lib/weekly-report-periods');
const { compileWeeklyReport, validateWeeklyEvidence } = require('../lib/weekly-report-comparison');
const { resolveDataReportPeriod } = require('../lib/data-report-period');
const { validReport } = require('./report-latest-fixture');
const { createService, makePaths } = require('./helpers/report-service-fixture');
const { createSensorsService } = require('../lib/services/sensors');
const { createTrendWindowResolver } = require('../lib/trend-window');
const { resolveReportWindows, resolveReportWindowsAsync } = require('../lib/sensor-report-telemetry');
const fs = require('fs');
const path = require('path');
const os = require('os');

test.each([
  ['2026-12-05T12:59:59Z', 'America/Los_Angeles', '2026-11-28'],
  ['2026-12-05T13:00:00Z', 'America/Los_Angeles', '2026-12-05'],
  ['2026-12-08T19:30:01Z', 'America/Los_Angeles', '2026-12-05'],
  ['2026-12-04T23:15:00Z', 'Asia/Kathmandu', '2026-12-05'],
  ['2026-12-05T08:00:00Z', 'America/Los_Angeles', '2026-11-28']
])('most recent due installation Saturday at %s in %s', (instant, timezone, expected) => {
  expect(latestDueSaturday(Date.parse(instant), timezone)).toBe(expected);
});

test.each([['2024-03-16', 167], ['2024-11-09', 169]])('full week across a DST transition on %s', (saturday, hours) => {
  const range = weeklyPeriods(saturday)[0];
  const period = resolveDataReportPeriod({ ...range, timezone: 'America/Los_Angeles', dateFactory: () => saturday + 'T20:00Z' });
  expect(period.timeframe).toBe(7);
  expect(period.finalDatePartial).toBe(false);
  expect((period.endMs - period.startMs) / 3600000).toBe(hours);
});

test('calendar offsets clamp month-end and cross the year boundary without shortening a comparison', () => {
  expect(weeklyPeriods('2024-03-02').map(row => [row.startDate, row.endDate])).toEqual([
    ['2024-02-24', '2024-03-01'], ['2024-02-17', '2024-02-23'],
    ['2024-01-26', '2024-02-01'], ['2023-11-25', '2023-12-01']
  ]);
  expect(weeklyPeriods('2024-06-01')[3]).toMatchObject({ startDate: '2024-02-23', endDate: '2024-02-29' });
  expect(weeklyPeriods('2025-05-31')[3].endDate).toBe('2025-02-28');
  expect(() => weeklyPeriods('2026-12-06')).toThrow();
  expect(() => weeklyRevision('../latest')).toThrow();
});

const exampleSaturday = '2026-10-10';
const exampleScope = { id: 'fixture-enclosure', kind: 'enclosure' };
function recorded(range) {
  const report = validReport(exampleScope.id);
  delete report.changes;
  report.period = resolveDataReportPeriod({ ...range, timezone: 'Etc/UTC', dateFactory: () => exampleSaturday + 'T05:00Z' });
  return report;
}

test('closed rolling windows use in-period anchors and respect the start of the report', async () => {
  const period = resolveDataReportPeriod({ ...weeklyPeriods(exampleSaturday)[0], timezone: 'Etc/UTC', dateFactory: () => exampleSaturday + 'T05:00Z' });
  const row = timestamp => ({ timestamp, readings: { Air: { temp_c: 18 } } });
  const boundaryRows = [row(period.startMs - 60000), row(period.endMs)];
  for (const resolve of [resolveReportWindows, resolveReportWindowsAsync]) {
    const options = { period, asOf: period.endMs, timezone: period.timezone, terrariumHistory: boundaryRows };
    expect((await resolve(options))[0]).toMatchObject({ available: false, reason: 'no_rolling_anchor' });
    for (const rollingAnchorMs of [period.startMs - 1, period.endMs]) {
      const [window] = await resolve({ ...options, rollingAnchorMs, terrariumHistory: [...boundaryRows, row(period.startMs + 60000)] });
      expect(window).toMatchObject({ start_ms: period.startMs, end_ms: period.startMs + 60000, duration_ms: 60000 });
    }
    expect((await resolve({ ...options, period: undefined }))[0].end_ms).toBe(period.endMs);
  }
});

test('closed rolling evidence ends at the last accepted probe metric after timestamp conflicts', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-rolling-conflict-'));
  try {
    const { service, history } = createService(root);
    const paths = makePaths(root);
    const range = weeklyPeriods(exampleSaturday)[0];
    const sample = (timestamp, temp_c, humidity_pct) => ({ timestamp, readings: { air: { temp_c, humidity_pct } } });
    const tuesday = [0, 15, 30, 45].map(minute => sample('2026-10-06T20:' + String(minute).padStart(2, '0') + ':00.000Z', 22, 60));
    const friday = '2026-10-09T23:45:00.000Z';
    const earlier = tuesday.at(-1).timestamp;
    const conflicts = [sample(friday, 24, 64), sample(friday, 25, 65)];
    const compile = async rows => {
      history.mockResolvedValue({ terrariumHistory: { contract_version: 'sensor-telemetry-v2',
        probe_series: [{ series_id: 'air', name: 'Air', recorded_label: 'Air' }], rows } });
      return (await service.buildReport(paths, range)).body;
    };
    const report = await compile([conflicts[0], ...tuesday, conflicts[1]]);
    const [rolling, selected] = report.telemetry.summary.windows;
    expect(rolling.window.anchor_at).toBe(earlier);
    for (const view of [rolling, selected]) {
      expect(view.probes[0].metrics.temp_c).toMatchObject({ sample_count: 4, latest: { timestamp: earlier, value: 22 } });
    }
    const rollingMarkdown = report.markdown.split('### Rolling 24h')[1].split('### 7-local-date window')[0];
    expect(rollingMarkdown).toContain(earlier);
    expect(rollingMarkdown).not.toContain(friday);
    const mixed = await compile([...tuesday, conflicts[0], sample(friday, 25, 64)]);
    const last = mixed.telemetry.summary.windows[0];
    expect(last.window.anchor_at).toBe(friday);
    expect(last.probes[0].metrics.temp_c.sample_count).toBe(0);
    expect(last.probes[0].metrics.humidity_pct).toMatchObject({ sample_count: 1, latest: { timestamp: friday, value: 64 } });
    const onlyConflicts = await compile(conflicts);
    expect(onlyConflicts.telemetry.summary.windows[0].window).toMatchObject({ available: false, reason: 'no_rolling_anchor' });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test.each([false, true])('retained sensor outcomes are scoped to the selected dates with live monitoring %s', async enabled => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-retained-cache-'));
  try {
    const paths = makePaths(root, { id: 'retained', name: 'Retained enclosure', has_sensors: enabled });
    const ranges = weeklyPeriods(exampleSaturday);
    const dir = path.join(root, paths.terrarium.id, 'sensors');
    const files = ranges.map(range => path.join(dir, range.endDate + '-sensors.jsonl'));
    const reading = range => JSON.stringify({ timestamp: range.endDate + 'T12:00:00Z', probes: { Air: { temp_c: 21, humidity_pct: 54 } } });
    fs.mkdirSync(dir);
    fs.writeFileSync(files[0], reading(ranges[0]) + '\n');
    fs.writeFileSync(files[1], reading(ranges[1]) + '\n{"truncated"\n');
    fs.writeFileSync(files[2], '{"truncated"\n');
    let denied = true;
    const cacheFs = { ...fs, existsSync: file => !(denied && file === files[0]) && fs.existsSync(file),
      readFileSync(file, ...args) {
        if (denied && file === files[0]) throw Object.assign(new Error('fixture'), { code: 'EACCES' });
        return fs.readFileSync(file, ...args);
      } };
    const timezone = 'Etc/UTC';
    const piClient = { getJson: jest.fn().mockRejectedValue(new Error('Synthetic feed offline')) };
    const sensorsService = createSensorsService({ fs: cacheFs, path, piClient, notesDir: root, selectedSource: 'pi',
      terrariumIdPattern: /^[\w-]+$/, trendWindowResolver: createTrendWindowResolver({ timezone }) });
    const { service } = createService(root, { piClient, sensorsService });
    const compile = query => service.buildReport(paths, query);
    const { body } = await compileWeeklyReport({ saturday: exampleSaturday, scope: { id: paths.terrarium.id, kind: 'enclosure' }, timezone, compile });
    expect(body.weekly.periods.map(p => p.status)).toEqual(['unavailable', 'partial', 'unavailable', enabled ? 'unavailable' : 'not_applicable']);
    expect(body.weekly.periods[1].probes[0].temp_c).toMatchObject({ mean: 21, samples: 1 });
    expect(body.telemetry.details.history).toMatchObject({ status: 'unavailable', error_code: 'SENSOR_HISTORY_UNAVAILABLE' });
    expect(body.markdown).toContain('Some retained sensor history could not be read.');
    expect(body.markdown.split('Sensor history unavailable.')).toHaveLength(enabled ? 4 : 3);
    expect(() => validateWeeklyEvidence(body, exampleSaturday)).not.toThrow();
    const partial = (await compile(ranges[1])).body;
    expect(partial.telemetry.details.history.status).toBe('partial');
    expect(partial.sections.find(s => s.key === 'sensors')).toMatchObject({ state: 'partial', reason: 'source_partial' });
    denied = false;
    const selected = ranges[0];
    fs.rmSync(files[0]);
    const before = path.join(dir, ranges[1].endDate + '-sensors.jsonl');
    const after = path.join(dir, exampleSaturday + '-sensors.jsonl');
    const endpoint = JSON.stringify({ timestamp: exampleSaturday + 'T00:00:00Z', probes: { Neighbor: { temp_c: 99 } } });
    for (const [file, line] of [[before, reading(ranges[1])], [after, endpoint]]) {
      fs.writeFileSync(file, line + '\n');
      const adjacentOnly = (await compile(selected)).body;
      expect(adjacentOnly.sections.find(s => s.key === 'sensors')).toMatchObject({ state: enabled ? 'unavailable' : 'not_measured', records: [] });
      expect(adjacentOnly.telemetry.summary.history_status).toBe(enabled ? 'unavailable' : 'not_applicable');
      fs.rmSync(file);
    }
    const damagedMap = JSON.stringify({ timestamp: selected.endDate + 'T13:00:00Z', probes: 'corrupt map' });
    fs.writeFileSync(files[0], damagedMap + '\n');
    let damaged = (await compile(selected)).body;
    expect(damaged.telemetry.summary.history_status).toBe('unavailable');
    fs.appendFileSync(files[0], reading(selected) + '\n');
    damaged = (await compile(selected)).body;
    expect(damaged.telemetry.summary.history_status).toBe('partial');
    expect(damaged.sections.find(s => s.key === 'sensors').state).toBe('partial');
    expect(damaged.telemetry.summary.windows.at(-1).probes[0].metrics.temp_c).toMatchObject({ sample_count: 1, sample_stats: { mean: 21 } });
    for (let t = Date.parse(selected.startDate); t <= Date.parse(selected.endDate); t += 86400000) {
      const date = new Date(t).toISOString().slice(0, 10);
      fs.writeFileSync(path.join(dir, date + '-sensors.jsonl'), reading({ endDate: date }) + '\n');
    }
    const successor = { timestamp: exampleSaturday + 'T00:00:00Z', probes: { Air: { temp_c: 100 } } };
    fs.writeFileSync(after, JSON.stringify(successor) + '\n{"truncated"\n' + JSON.stringify({ ...successor, probes: 'corrupt map' }) + '\n');
    const outside = { timestamp: selected.endDate + 'T23:30:00-02:00', probes: 'corrupt map' };
    fs.appendFileSync(files[0], JSON.stringify(outside) + '\n');
    const reread = (await compile(selected)).body;
    expect(reread.telemetry.summary.history_status).toBe('ok');
    expect(reread.telemetry.summary.windows.at(-1).probes[0].metrics.temp_c).toMatchObject({ sample_count: 7, sample_stats: { mean: 21 } });
    expect(reread.telemetry.details.history.diagnostics).not.toContain('PARTIAL_CACHE');
    expect(reread.telemetry.details.history.diagnostics).not.toContain('SENSOR_CACHE_INCOMPLETE');
    const inside = { timestamp: exampleSaturday + 'T01:00:00+02:00', probes: 'corrupt map' };
    fs.appendFileSync(after, JSON.stringify(inside) + '\n');
    expect((await compile(selected)).body.telemetry.summary.history_status).toBe('partial');
    if (enabled) {
      piClient.getJson.mockResolvedValue([{ timestamp: ranges[1].endDate + 'T10:00:00Z', probes: { Air: { temp_c: 24 } } }]);
      expect((await compile(ranges[1])).body.telemetry.summary.history_status).toBe('ok');
    } else expect(piClient.getJson).not.toHaveBeenCalled();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('each period describes its own evidence, coverage and gaps including weeks without configured monitoring', async () => {
  const ranges = weeklyPeriods(exampleSaturday);
  const compile = async query => {
    const report = recorded(query);
    const i = ranges.findIndex(range => range.endDate === query.endDate);
    const summary = report.telemetry.summary;
    if (i === 0) {
      const window = summary.windows[0];
      window.window = { mode: 'selected_period', start_ms: report.period.startMs, end_ms: report.period.endMs };
      window.probes[0].metrics.temp_c.duration = { available: true, known_duration_ms: 42 * 3600000 };
    } else if (i === 1) delete report.telemetry;
    else {
      summary.history_status = summary.latest_status = i === 2 ? 'not_applicable' : 'no_rows';
      summary.probe_count = 0;
      summary.windows = [];
    }
    return { body: report };
  };
  const { body } = await compileWeeklyReport({ saturday: exampleSaturday, scope: exampleScope, timezone: 'Etc/UTC', compile });
  expect(body.weekly.periods[0].probes[0]).toMatchObject({ label: 'Probe 1', temp_c: { coverage_pct: 25 }, humidity_pct: { mean: null, samples: 0 } });
  expect(body.weekly.periods.map(p => p.status)).toEqual(['ok', 'unavailable', 'not_applicable', 'no_rows']);
  for (const phrase of ['25% coverage', 'Sensor history unavailable.', 'Sensor monitoring is not configured.', 'No recorded probe readings.']) expect(body.markdown).toContain(phrase);
  validateWeeklyEvidence(body, exampleSaturday);
  body.weekly.periods[0].probes[0].temp_c.coverage_pct = 101;
  expect(() => validateWeeklyEvidence(body, exampleSaturday)).toThrow('Invalid weekly evidence');
});

test('failed or mismatched source periods and timezones cannot produce a weekly artifact', async () => {
  const params = { saturday: exampleSaturday, scope: exampleScope, timezone: 'Etc/UTC' };
  await expect(compileWeeklyReport({ ...params, compile: () => ({ status: 503, body: { code: 'REPORT_SOURCE_UNAVAILABLE' } }) })).rejects.toHaveProperty('code', 'REPORT_SOURCE_UNAVAILABLE');
  const wrongPeriod = recorded(weeklyPeriods(exampleSaturday)[1]);
  await expect(compileWeeklyReport({ ...params, compile: () => ({ body: wrongPeriod }) })).rejects.toThrow('different period');
  await expect(compileWeeklyReport({ ...params, timezone: 'Asia/Tokyo', compile: query => ({ body: recorded(query) }) })).rejects.toThrow('timezone changed');
});

test('weekly comparison uses measured samples from each requested range and keeps empty history distinct', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-comparison-'));
  try {
    const { service, sensorsService, history } = createService(root);
    const paths = makePaths(root);
    const saturday = '2026-10-10';
    const load = history.getMockImplementation();
    sensorsService.loadSensorHistoryWindow.mockImplementation(async (args) => {
      const batch = await load(args);
      const month = new Date(args.window.end_ms).getUTCMonth();
      batch.terrariumHistory.rows = month === 6 ? [] : batch.terrariumHistory.rows.map(row => ({
        ...row, timestamp: new Date(Date.parse(row.timestamp) - 1000).toISOString(),
        readings: { 'probe-a': { temp_c: month, humidity_pct: 60 } }
      }));
      return batch;
    });
    const report = (await compileWeeklyReport({ saturday, scope: { id: paths.terrarium.id, kind: 'enclosure' },
      timezone: 'Etc/UTC', compile: query => service.buildReport(paths, query) })).body;
    expect(() => validateWeeklyEvidence(report, saturday)).not.toThrow();
    expect(report.weekly.periods.map(p => p.probes[0]?.temp_c.mean ?? null)).toEqual([9, 9, 8, null]);
    expect(report.weekly.periods[0].probes[0].temp_c.samples).toBeGreaterThan(0);
    expect(report.markdown).toContain('Three months ago');
    report.weekly.periods[1].endDate = report.period.endDate;
    expect(() => validateWeeklyEvidence(report, saturday)).toThrow();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('weekly Markdown keeps recorded probe labels, the history cutoff and report-generation captures distinct', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-captures-'));
  const generated = '2024-11-09T14:00:00.000Z';
  const captured = '2024-11-09T13:59:00.000Z';
  const stale = '2024-11-09T13:00:00.000Z';
  const timezone = 'America/Los_Angeles';
  const room = { id: 'ambient', role: 'reference', has_sensors: true };
  const roomReading = { temp_c: 26, humidity_pct: 53 };
  const piClient = { getJson: jest.fn() };
  try {
    const paths = makePaths(root);
    const { service, sensorsService, history } = createService(root, { piClient, dateFactory: () => new Date(generated),
      getRegistryTerrariums: () => [paths.terrarium, room] });
    sensorsService.trendWindowResolver.getTimezone = () => timezone;
    const probes = ['East', 'West'].map(side => ({ series_id: side, name: `Air <${side}>`, recorded_label: `Air <${side}>`, metadata_status: 'resolved' }));
    const readings = { East: { temp_c: 17, humidity_pct: 48 }, West: { temp_c: 20, humidity_pct: 52 } };
    sensorsService.fetchLatest.mockResolvedValue({ contract_version: 'sensor-telemetry-v2', timestamp: captured, probe_series: probes, readings });
    history.mockImplementation(async ({ window }) => ({ source: 'test-authority', terrariumHistory: {
      contract_version: 'sensor-telemetry-v2', probe_series: probes,
      rows: [{ timestamp: new Date(window.end_ms - 60000).toISOString(), readings }]
    } }));
    const compile = query => service.buildReport(paths, query);
    piClient.getJson.mockResolvedValue({ mode: 'cycling', heater_active: true, timestamp: generated, probes: { Room: { ...roomReading, timestamp: stale } } });
    const { body } = await compileWeeklyReport({ saturday: '2024-11-09', scope: { id: paths.terrarium.id, kind: 'enclosure' }, timezone, compile });
    expect(body.telemetry.details.room_reference).toBeNull();
    expect(body.markdown).not.toContain('Room reference (ambient)');
    expect(body.period.instantIso).toBe(generated);
    expect(body.markdown).toContain(`**Report instant:** ${generated}`);
    expect(body.markdown).toContain('**Historical cutoff (exclusive):** 2024-11-09T08:00:00.000Z');
    expect(body.markdown).toContain('### Latest readings at report generation');
    expect(body.markdown).toContain(`Captured: ${captured} (1 min before report instant)`);
    for (const period of body.weekly.periods) {
      expect(period.probes.map(p => [p.label, p.temp_c.mean])).toEqual([['Air <East>', 17], ['Air <West>', 20]]);
    }
    const comparison = body.markdown.split('## Weekly climate comparisons')[1];
    for (const [side, value] of [['East', 17], ['West', 20]]) {
      expect(comparison.split(`| Air \\<${side}\\> | ${value} °C`)).toHaveLength(5);
    }
    const range = weeklyPeriods('2024-11-09')[0];
    const referenceFor = async payload => {
      piClient.getJson.mockResolvedValue(payload);
      return (await compile({ startDate: range.startDate, endDate: range.endDate })).body.telemetry.details.room_reference;
    };
    expect(await referenceFor({ mode: 'cycling', timestamp: captured, probes: { Room: roomReading } })).toBeNull();
    expect(await referenceFor({ probes: { Room: roomReading } })).toBeNull();
    expect(await referenceFor({ timestamp: captured, probes: { Room: { temp_c: 130, humidity_pct: 150 } } })).toBeNull();
    expect(await referenceFor({ timestamp: generated, probes: { Empty: {}, Room: { ...roomReading, timestamp: captured } } })).toMatchObject({
      captured_at: captured, room: roomReading, enclosure_mean_temp_c: 18.5
    });
    expect(await referenceFor({ timestamp: captured, probes: { Room: { temp_c: -41, humidity_pct: 100 } } })).toMatchObject({
      room: { temp_c: null, humidity_pct: 100 }
    });
    expect(await referenceFor({ timestamp: captured, probes: { Room: { ...roomReading, timestamp: stale } } })).toBeNull();
    const earlier = '2024-11-09T13:50:00.000Z';
    expect(await referenceFor({ timestamp: earlier, probes: { Room: roomReading } })).toMatchObject({
      captured_at: earlier, enclosure_captured_at: captured, room: roomReading, enclosure_mean_temp_c: null, enclosure_mean_humidity_pct: null
    });
    expect(await referenceFor({ timestamp: generated, probes: { Room: roomReading, Old: { temp_c: 99, timestamp: stale } } })).toMatchObject({
      captured_at: generated, enclosure_captured_at: captured, room: roomReading, enclosure_mean_temp_c: 18.5, enclosure_mean_humidity_pct: 50
    });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a closed report reads disabled-scope history without polling live sensors and distinguishes absent and failed sources', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-disabled-'));
  try {
    const piClient = { getJson: jest.fn() };
    const { service, sensorsService, history } = createService(root, {
      piClient, getRegistryTerrariums: () => [{ id: 'ambient', role: 'reference' }]
    });
    const paths = makePaths(root, { id: 'retired-probes', name: 'Historical enclosure', has_sensors: false });
    const emptyHistory = { terrariumHistory: { contract_version: 'sensor-telemetry-v2', rows: [], probe_series: [] } };
    history.mockResolvedValueOnce(emptyHistory)
      .mockRejectedValueOnce(Object.assign(new Error(), { code: 'SENSOR_HISTORY_UNAVAILABLE' }))
      .mockResolvedValueOnce({ ...emptyHistory, metadata: { available: false, reason: 'no_sensors' } });
    const compile = query => service.buildReport(paths, query);
    const { body } = await compileWeeklyReport({
      saturday: '2026-10-10', scope: { id: paths.terrarium.id, kind: 'enclosure' }, timezone: 'Etc/UTC', compile
    });
    expect(body.weekly.periods.map(row => row.status)).toEqual(['no_rows', 'unavailable', 'not_applicable', 'ok']);
    expect(body.weekly.periods[3].probes[0].temp_c.samples).toBe(3);
    expect(body.telemetry.summary.latest_status).toBe('not_applicable');
    expect(body.markdown).toContain(`**Report instant:** ${body.period.instantIso}`);
    expect(body.markdown).toContain(`**Historical cutoff (exclusive):** ${new Date(body.period.endMs).toISOString()}`);
    expect(history).toHaveBeenCalledTimes(4);
    expect(sensorsService.fetchLatest).not.toHaveBeenCalled();
    expect(piClient.getJson).not.toHaveBeenCalled();

    history.mockResolvedValueOnce({ ...emptyHistory, terrariumHistory: { ...emptyHistory.terrariumHistory,
      probe_series: [{ series_id: 'edge', recorded_label: 'Neighbor' }],
      rows: [{ timestamp: new Date(body.period.endMs).toISOString(), readings: { edge: { temp_c: 24 } } }] } });
    const edgeOnly = (await compile(weeklyPeriods('2026-10-10')[0])).body;
    expect(edgeOnly.telemetry.summary).toMatchObject({ history_status: 'no_rows', probe_count: 0 });
    expect(edgeOnly.sections.find(s => s.key === 'sensors')).toMatchObject({ state: 'empty', records: [] });
    expect(edgeOnly.markdown).not.toContain('Neighbor');

    const current = await compile({ timeframe: '7' });
    expect(current.body.telemetry.summary.history_status).toBe('not_applicable');
    expect(history).toHaveBeenCalledTimes(5);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('simultaneous canonical gap markers survive a weekly comparison with no samples and its Markdown download', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-gap-'));
  try {
    const { service, history } = createService(root);
    const paths = makePaths(root);
    const load = history.getMockImplementation();
    const timestamp = '2026-09-09T12:00:00.000Z';
    const later = '2026-09-09T17:00:00.000Z';
    const events = [
      ['probe-a', timestamp, 'outbox_quota'], ['probe-b', timestamp, 'local_storage'], ['probe-a', later, 'outbox_quota']
    ].map(([producer_id, observed_at_utc, gap_reason]) => ({ producer_id, observed_at_utc, gap_reason, event_type: 'gap_marker' }));
    const canonical = createSensorsService({}).projectCanonicalRows(events, { format: 'v2', terrariumId: paths.terrarium.id });
    expect(canonical.rows).toHaveLength(2);
    expect(canonical.rows[0].instrumentation_gap.reason).toBe('local_storage');
    history.mockImplementation(async args => {
      const batch = await load(args);
      batch.terrariumHistory.rows = canonical.rows;
      return batch;
    });
    const report = (await compileWeeklyReport({ saturday: exampleSaturday, scope: { id: paths.terrarium.id, kind: 'enclosure' },
      timezone: 'Etc/UTC', compile: query => service.buildReport(paths, query) })).body;
    const month = report.weekly.periods[2];
    expect(month.probes.every(p => p.temp_c.samples === 0 && p.humidity_pct.samples === 0)).toBe(true);
    expect(month.coverage_gap_provenance).toEqual([
      { reason: 'local_storage', count: 1, first_at: timestamp, last_at: timestamp },
      { reason: 'outbox_quota', count: 2, first_at: timestamp, last_at: later }
    ]);
    expect(report.weekly.periods[0].coverage_gap_provenance).toEqual([]);
    const markdown = report.markdown.split('### One month ago')[1];
    expect(markdown).toContain(`local\\_storage · 1 marker · ${timestamp}`);
    expect(markdown).toContain(`outbox\\_quota · 2 markers · ${timestamp} to ${later}`);
    expect(() => validateWeeklyEvidence(report, exampleSaturday)).not.toThrow();
    month.coverage_gap_provenance[0].count = -1;
    expect(() => validateWeeklyEvidence(report, exampleSaturday)).toThrow();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test.each(['blank', 'gap', 'measured'])('a %s row admits only its own series to the saved weekly inventory', async kind => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-series-membership-'));
  try {
    const { service, history } = createService(root);
    const paths = makePaths(root, { id: 'archived', name: 'Archived scope', has_sensors: false });
    const timestamp = '2026-10-07T12:00:00Z';
    const descriptors = [
      { series_id: 'old', recorded_label: 'Same label', name: 'PreviousWeekOnly' },
      { series_id: 'kept', recorded_label: 'Same label', name: 'ThisWeek' },
      { series_id: 'new', recorded_label: 'NextWeekOnly', name: 'NextWeekOnly' }
    ];
    const row = { timestamp, readings: kind === 'measured' ? { kept: { temp_c: 22 } } : {} };
    if (kind === 'gap') row.instrumentation_gap = { reason: 'local_storage' };
    const rows = [
      { timestamp: '2026-10-02T23:55:00Z', readings: { old: { temp_c: 17 } } }, row,
      { timestamp: exampleSaturday + 'T00:00:00Z', readings: { new: { temp_c: 99 } } }
    ];
    history.mockResolvedValue({ terrariumHistory: { contract_version: 'sensor-telemetry-v2', rows, probe_series: descriptors } });
    const { body } = await compileWeeklyReport({ saturday: exampleSaturday, scope: { id: 'archived', kind: 'enclosure' },
      timezone: 'Etc/UTC', compile: query => service.buildReport(paths, query) });
    const expected = kind === 'measured' ? ['kept'] : [];
    expect(body.telemetry.details.descriptors.map(d => d.series_id)).toEqual(expected);
    expect(body.sections.find(s => s.key === 'sensors').records.map(d => d.series_id)).toEqual(expected);
    expect(body.weekly.periods[0].probes.map(d => d.series_id)).toEqual(expected);
    expect(body.weekly.periods[1].probes.map(d => d.series_id)).toEqual(['old']);
    expect(body.markdown).not.toContain('NextWeekOnly');
    expect(body.weekly.periods[0].coverage_gap_provenance).toMatchObject(kind === 'gap' ? [{ reason: 'local_storage', count: 1 }] : []);
    expect(body.weekly.periods[0].probes.map(d => d.temp_c)).toMatchObject(kind === 'measured' ? [{ samples: 1, mean: 22 }] : []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('weekly Pi reports use recorded room history without a live latest or history request to a disabled room', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-room-cache-'));
  try {
    const room = { id: 'old-room', role: 'reference', has_sensors: false };
    const paths = makePaths(root);
    const cacheDir = path.join(root, room.id, 'sensors');
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(path.join(cacheDir, '2026-10-09-sensors.jsonl'), JSON.stringify({
      timestamp: '2026-10-09T12:00:00Z', probes: { Air: { temp_c: 17, humidity_pct: 63 } }
    }) + '\n');
    const piClient = { getJson: jest.fn().mockResolvedValue({ probes: { Air: { temp_c: 21, humidity_pct: 50 } } }) };
    const history = jest.fn().mockResolvedValue([]);
    const sensorsService = createSensorsService({ fs, path, notesDir: root, terrariumIdPattern: /^[\w-]+$/,
      piClient, selectedSource: 'pi', trendFetchPiHistoryRange: history, trendWindowResolver: createTrendWindowResolver({ timezone: 'Etc/UTC' }) });
    const reads = jest.spyOn(sensorsService, 'loadSensorHistoryWindow');
    const { service } = createService(root, { sensorsService, piClient, getRegistryTerrariums: () => [paths.terrarium, room], referenceZoneId: room.id });
    const { body } = await compileWeeklyReport({ saturday: exampleSaturday, scope: { id: paths.terrarium.id, kind: 'enclosure' },
      timezone: 'Etc/UTC', compile: query => service.buildReport(paths, query) });
    expect(reads).toHaveBeenCalledTimes(4);
    expect(new Set(history.mock.calls.map(([id]) => id))).toEqual(new Set([paths.terrarium.id]));
    expect(piClient.getJson.mock.calls.map(([url]) => new URL(url, 'http://pi.test').searchParams.get('terrarium'))).toEqual(Array(4).fill(paths.terrarium.id));
    const first = await reads.mock.results[0].value;
    expect(first.metadata).toMatchObject({ ambient_source: 'restored_sensor_cache', ambient_acquisition: { source_id: room.id, status: 'available' } });
    expect(first.ambientHistory.rows).toHaveLength(1);
    expect(body.telemetry.details.room_reference).toBeNull();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
