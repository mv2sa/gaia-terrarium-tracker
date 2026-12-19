'use strict';

const express = require('express');
const request = require('supertest');
const { validateOverviewSensor, overviewSensorSummaryKey, overviewSensorSelection } = require('../lib/overview-sensor-selection');
const { createConfigService, validateConfigUpdates } = require('../lib/services/config');
const { createCareService } = require('../lib/services/care');
const { createConfigRouter } = require('../routes/config');
const { adaptLatestToV2 } = require('../lib/sensor-series-adapters');
const { sensorChannel } = require('../lib/overview-channels');

const named = selectedProbe => ({ mode: 'named', selectedProbe, meanProbes: [] });
const selected = { terrarium: 'enclosure', label: 'canonical label' };

describe('overview named sensor selection', () => {
  test.each([null, [], false, {}, { mode: 'named' }, { mode: 'mean', selectedProbe: null },
    { ...named(null), extra: true }, named([]), named({}), named({ ...selected, terrarium: 'other' }),
    named({ ...selected, label: '' }), named({ ...selected, label: ' ' }), named({ ...selected, label: 2 }),
    named({ ...selected, label: 'x'.repeat(201) }), named({ ...selected, label: 'x\n' }),
    named({ ...selected, channel: 0 }), named({ terrarium: '', label: 'x' })])('rejects invalid new config field %j', value => {
    expect(() => validateOverviewSensor(value, 'enclosure')).toThrow(expect.objectContaining({ code: 'OVERVIEW_CONFIG_INVALID', status: 400 }));
  });

  test('requires a nonempty string enclosure identity even if the supplied scope matches', () => {
    for (const terrarium of [undefined, 4, '']) {
      expect(() => validateOverviewSensor(named({ terrarium, label: 'x' }), terrarium)).toThrow();
    }
  });

  test('preserves exact recorded labels, not display names, positions or logical ids', () => {
    expect(validateOverviewSensor(named(selected), 'enclosure')).toEqual(named(selected));
    const first = { recorded_label: 'first', label: 'canonical label', series_id: 'canonical label', freshness: 'fresh' };
    const chosen = { recorded_label: 'canonical label', label: 'Renamed display', freshness: 'stale' };
    const sensors = { status: 'available', probes: [first, chosen] };
    expect(overviewSensorSelection({}, sensors, 'enclosure')).toEqual({ mode: 'named', selected_probe: null, mean_probes: [], status: 'fresh', probe: first, mean: null });
    expect(overviewSensorSelection({ overviewSensor: named(selected) }, sensors, 'enclosure'))
      .toEqual({ mode: 'named', selected_probe: selected, mean_probes: [], status: 'stale', probe: chosen, mean: null });
    expect(overviewSensorSelection({ overviewSensor: named(selected) }, { ...sensors, probes: [first] }, 'enclosure'))
      .toMatchObject({ status: 'missing', probe: null, selected_probe: selected });
    expect(overviewSensorSelection({}, { status: 'available', probes: [] }, 'enclosure').status).toBe('missing');
    expect(overviewSensorSelection({}, { status: 'unavailable' }, 'enclosure')).toMatchObject({ status: 'unavailable', probe: null });
  });

  test('preserves source per-probe time and supplied heater/fault evidence through legacy latest adaptation', () => {
    const timestamp = '2026-09-07T12:00:00Z';
    const raw = { timestamp, heater_active: false, probes: {
      older: { timestamp: '2026-09-07T10:00:00Z', temp_c: 24, humidity_pct: 60, heater_active: true, fault_code: 'provided' },
      normal: { temp_c: 25, humidity_pct: 62 }
    } };
    const data = adaptLatestToV2(raw, { terrariumId: 'enclosure', allowLegacy: true });
    const channel = sensorChannel(data, Date.parse(timestamp));
    expect(channel.probes.find(p => p.recorded_label === 'older')).toMatchObject({ freshness: 'stale', heater_active: true, fault_reported: true });
    expect(channel.probes.find(p => p.recorded_label === 'normal')).not.toHaveProperty('fault_reported');
  });

  test('explicit duplicate recorded labels fail closed regardless of order or display rename', () => {
    const probes = ['series-a', 'series-b'].map((series_id, index) => ({ series_id, recorded_label: selected.label,
      label: `Display ${index}`, temperature_c: 20 + index, freshness: 'fresh' }));
    for (const ordered of [probes, [...probes].reverse()]) {
      const sensors = { status: 'available', probes: ordered };
      expect(overviewSensorSelection({ overviewSensor: named(selected) }, sensors, 'enclosure')).toEqual({
        mode: 'named', selected_probe: selected, mean_probes: [], status: 'unavailable', probe: null, mean: null,
        error: { code: 'OVERVIEW_PROBE_AMBIGUOUS' }
      });
      expect(sensors.probes).toEqual(ordered);
      expect(overviewSensorSelection({}, sensors, 'enclosure')).toEqual({
        mode: 'named', selected_probe: null, mean_probes: [], status: 'unavailable', probe: null, mean: null,
        error: { code: 'OVERVIEW_PROBE_AMBIGUOUS' }
      });
      ordered[0].label = 'Renamed again';
    }
  });
});

describe('keeper-selected comparable probe mean', () => {
  const pair = label => ({ terrarium: 'enclosure', label });
  const probe = (label, temperature_c = 24, humidity_pct = 60, extra = {}) => ({ recorded_label: label, temperature_c, humidity_pct, freshness: 'fresh', metadata_status: 'legacy_unresolved', ...extra });
  const config = labels => ({ overviewSensor: { mode: 'mean', selectedProbe: null, meanProbes: labels.map(pair) } });
  const select = (labels, probes, status = 'available') => overviewSensorSelection(config(labels), { status, probes }, 'enclosure');

  test.each([null, {}, 'a', [pair('a'), pair('a')], [pair('a'), { terrarium: 'other', label: 'b' }],
    Array.from({ length: 65 }, (_, i) => pair(String(i)))])('rejects invalid mean list %j', meanProbes => {
    expect(() => validateOverviewSensor({ mode: 'mean', selectedProbe: null, meanProbes }, 'enclosure')).toThrow();
  });

  test('old named shape defaults its mean list; named can remember choices and mean supports 64 choices', () => {
    expect(validateOverviewSensor({ mode: 'named', selectedProbe: null }, 'enclosure')).toEqual(named(null));
    const value = { ...named(selected), meanProbes: [pair('a')] };
    expect(validateOverviewSensor(value, 'enclosure')).toEqual(value);
    expect(validateOverviewSensor(config(Array.from({ length: 64 }, (_, i) => String(i))).overviewSensor, 'enclosure').meanProbes).toHaveLength(64);
  });

  test('summary key binds normalized saved order and the versioned method', () => {
    const first = overviewSensorSummaryKey({ mode: 'mean', selectedProbe: null, meanProbes: [pair('a'), pair('b')] });
    expect(first).toMatch(/^[a-f0-9]{64}$/);
    expect(overviewSensorSummaryKey({ mode: 'mean', selectedProbe: null, meanProbes: [pair('b'), pair('a')] })).not.toBe(first);
    expect(() => overviewSensorSummaryKey({ mode: 'named', selectedProbe: null, meanProbes: [] })).toThrow();
  });

  test('averages only saved choices, preserves each metric and identities, and leaves all probes unchanged', () => {
    const probes = [probe('b', 30, 80), probe('new', 85, 100), probe('a', 20, 40)];
    const original = JSON.stringify(probes);
    const result = select(['a', 'b'], probes);
    expect(result).toEqual({ mode: 'mean', selected_probe: null, mean_probes: [pair('a'), pair('b')], status: 'available', probe: null,
      summary_key: overviewSensorSummaryKey({ mode: 'mean', selectedProbe: null, meanProbes: [pair('a'), pair('b')] }),
      mean: { temperature_c: 25, humidity_pct: 60,
        temperature: { count: 2, expected: 2, min: 20, max: 30, min_probe: pair('a'), max_probe: pair('b'), status: 'available' },
        humidity: { count: 2, expected: 2, min: 40, max: 80, min_probe: pair('a'), max_probe: pair('b'), status: 'available' }, excluded: [] } });
    expect(JSON.stringify(probes)).toBe(original);
  });

  test('missing choices stay in expected counts and partial metrics never fall back to named', () => {
    const result = select(['a', 'gone'], [probe('a', 0, null), probe('new')]);
    expect(result).toMatchObject({ status: 'partial', probe: null, mean: { temperature_c: 0, humidity_pct: null,
      temperature: { count: 1, expected: 2, status: 'partial' },
      humidity: { count: 0, expected: 2, min: null, max: null, min_probe: null, max_probe: null, status: 'unavailable' } } });
    expect(result.mean.excluded).toEqual([
      { ...pair('gone'), metric: 'temperature', reason: 'missing_probe' },
      { ...pair('a'), metric: 'humidity', reason: 'missing_reading' },
      { ...pair('gone'), metric: 'humidity', reason: 'missing_probe' }
    ]);
    expect(select(['gone'], []).status).toBe('unavailable');
  });

  test.each([
    [{ role: 'reference' }, 'reference'], [{ heater_active: true }, 'heater_active'], [{ fault_reported: true }, 'reported_fault'],
    [{ metadata_status: 'unmapped' }, 'metadata_unavailable'], [{ metadata_status: 'ambiguous' }, 'metadata_unavailable'],
    [{ metadata_status: 'incompatible' }, 'metadata_unavailable'], [{ freshness: 'stale' }, 'stale'],
    [{ freshness: 'unknown' }, 'timestamp_unavailable'], [{ freshness: 'invalid' }, 'timestamp_unavailable']
  ])('excludes explicit evidence %j from both metrics', (extra, reason) => {
    const result = select(['a'], [probe('a', 24, 60, extra)]);
    expect(result.status).toBe('unavailable');
    expect(result.mean.excluded.map(item => item.reason)).toEqual([reason, reason]);
  });

  test.each([[-40, 0], [85, 100]])('accepts physical boundary %s C / %s pct', (temperature, humidity) => {
    expect(select(['a'], [probe('a', temperature, humidity)]).status).toBe('available');
  });

  test.each([[-40.1, -0.1, 'out_of_range'], [85.1, 100.1, 'out_of_range'], [NaN, Infinity, 'missing_reading'],
    ['24', null, 'missing_reading']])('excludes invalid metrics %j / %j', (temperature, humidity, reason) => {
    expect(select(['a'], [probe('a', temperature, humidity)]).mean.excluded.map(item => item.reason)).toEqual([reason, reason]);
  });

  test('unit conflicts are per-metric; canonical fields need no extra units or resolved metadata', () => {
    const result = select(['a'], [probe('a', 24, 60, { units: { temp_c: 'F', humidity_pct: '%' }, purpose: 'arbitrary text' })]);
    expect(result).toMatchObject({ status: 'partial', mean: { temperature_c: null, humidity_pct: 60 } });
    expect(result.mean.excluded).toEqual([{ ...pair('a'), metric: 'temperature', reason: 'incompatible_unit' }]);
    expect(select(['a'], [probe('a', 24, 60, { units: { temp_c: 'C', humidity_pct: 'pct' }, metadata_status: 'resolved' })]).status).toBe('available');
  });

  test('ambiguous recorded identities and source failures exclude rather than pick a position', () => {
    expect(select(['a'], [probe('a'), probe('a')]).mean.excluded.map(item => item.reason)).toEqual(['ambiguous_probe', 'ambiguous_probe']);
    expect(select(['a'], [], 'unavailable').mean.excluded.map(item => item.reason)).toEqual(['source_unavailable', 'source_unavailable']);
  });

  test('actual v2 adaptation preserves authoritative exclusions without interpreting purpose', () => {
    const timestamp = '2026-09-07T12:00:00Z';
    const raw = { contract_version: 'sensor-telemetry-v2', timestamp,
      probe_series: [{ series_id: 'a', recorded_label: 'a', metadata_status: 'resolved', role: 'reference' },
        { series_id: 'b', recorded_label: 'b', metadata_status: 'legacy_unresolved', purpose: 'free text' }],
      readings: { a: { temp_c: 24, humidity_pct: 60 }, b: { temp_c: 26, humidity_pct: 70, units: { temp_c: 'F' } } } };
    const sensors = sensorChannel(adaptLatestToV2(raw), Date.parse(timestamp));
    const result = overviewSensorSelection(config(['a', 'b']), sensors, 'enclosure');
    expect(result.mean).toMatchObject({ temperature_c: null, humidity_pct: 70 });
    expect(result.mean.excluded.map(item => item.reason)).toEqual(['reference', 'incompatible_unit', 'reference']);
    raw.fault = true;
    expect(overviewSensorSelection(config(['b']), sensorChannel(raw, Date.parse(timestamp)), 'enclosure').mean.excluded.map(item => item.reason))
      .toEqual(['reported_fault', 'reported_fault']);
  });
});

describe('scoped overview config API', () => {
  test('matching config service delegates validation without mutating updates or closing the merge contract', () => {
    const custom = { retained: true };
    const updates = { custom, overviewSensor: { mode: 'named', selectedProbe: selected } };
    expect(validateConfigUpdates(updates, 'enclosure')).toEqual({ custom, overviewSensor: named(selected) });
    expect(updates.overviewSensor).not.toHaveProperty('meanProbes');
    expect(validateConfigUpdates({ custom }, 'enclosure')).toEqual({ custom });
    expect(() => validateConfigUpdates(updates, 'other')).toThrow(expect.objectContaining({ code: 'OVERVIEW_CONFIG_INVALID', status: 400 }));
  });

  let files, config, http, save, readErrors;
  beforeEach(() => {
    files = new Map();
    readErrors = new Map();
    const fs = {
      existsSync: target => files.has(target), mkdirSync: jest.fn(),
      readFileSync: target => { if (readErrors.has(target)) throw readErrors.get(target); if (!files.has(target)) throw Object.assign(new Error('missing'), { code: 'ENOENT' }); return files.get(target); },
      writeFileSync: (target, value) => files.set(target, value)
    };
    config = createConfigService({ fs, writeDurably: fs.writeFileSync, withConfigDefaults: createCareService().withConfigDefaults,
      getTerrariumPaths: () => { throw new Error('Must use resolved scoped paths'); }, logger: { error: jest.fn() } });
    save = jest.fn(config.saveConfig);
    const app = express(); app.use(express.json());
    app.use((req, res, next) => {
      const id = req.query.terrarium;
      if (!['enclosure', 'other', 'demo-enclosure'].includes(id)) return res.status(400).end();
      req.tPaths = { terrariumId: id, notesDir: `/${id}`, configFile: `/${id}/config.json`, demo: id === 'demo-enclosure' }; next();
    });
    app.use(createConfigRouter({ ...config, saveConfig: save }));
    app.use((error, req, res, next) => res.status(500).json({ code: 'CONFIG_UNAVAILABLE' }));
    http = request(app);
  });

  test('defaults named null, merges arbitrary config, persists exact identity and separates demo/enclosures', async () => {
    files.set('/enclosure/config.json', JSON.stringify({ unrelated: { retained: true }, temperatureUnit: 'f' }));
    expect((await http.get('/api/config?terrarium=enclosure')).body.overviewSensor).toEqual(named(null));
    for (const id of ['enclosure', 'other', 'demo-enclosure']) {
      const response = await http.post(`/api/config?terrarium=${id}`).send({ overviewSensor: named({ terrarium: id, label: 'not-present-yet' }), custom: id });
      expect(response.status).toBe(200);
      expect((await http.get(`/api/config?terrarium=${id}`)).body.overviewSensor).toEqual(named({ terrarium: id, label: 'not-present-yet' }));
    }
    expect(JSON.parse(files.get('/enclosure/config.json'))).toMatchObject({ unrelated: { retained: true }, temperatureUnit: 'f', custom: 'enclosure' });
    expect(files.size).toBe(3);
  });

  test.each([named({ ...selected, terrarium: 'other' }), named({ ...selected, label: null }), { mode: 'mean', selectedProbe: null }])('400 is isolated and retry can save %j', async overviewSensor => {
    const failed = await http.post('/api/config?terrarium=enclosure').send({ overviewSensor });
    expect(failed.status).toBe(400); expect(failed.body.code).toBe('OVERVIEW_CONFIG_INVALID'); expect(save).not.toHaveBeenCalled();
    expect((await http.post('/api/config?terrarium=enclosure').send({ overviewSensor: named(selected) })).status).toBe(200);
  });

  test('persists an explicit mean set per scope and remembers it when switching to named', async () => {
    for (const id of ['enclosure', 'demo-enclosure']) {
      const meanProbes = [{ terrarium: id, label: 'canopy' }, { terrarium: id, label: 'floor' }];
      const overviewSensor = { mode: 'mean', selectedProbe: null, meanProbes };
      expect((await http.post(`/api/config?terrarium=${id}`).send({ overviewSensor })).status).toBe(200);
      expect((await http.get(`/api/config?terrarium=${id}`)).body.overviewSensor).toEqual(overviewSensor);
      overviewSensor.mode = 'named';
      expect((await http.post(`/api/config?terrarium=${id}`).send({ overviewSensor })).body.overviewSensor.meanProbes).toEqual(meanProbes);
    }
  });

  test.each(['{broken', 'null', '[]', '42'])('does not replace unreadable config with defaults on save: %s', raw => {
    files.set('/enclosure/config.json', raw);
    return http.post('/api/config?terrarium=enclosure').send({ overviewSensor: named(null) }).expect(500).then(() => {
      expect(files.get('/enclosure/config.json')).toBe(raw); expect(save).not.toHaveBeenCalled();
    });
  });

  test.each(['enclosure', 'demo-enclosure'])('strict GET and POST isolate corruption and I/O faults, then retry in %s', async id => {
    const target = `/${id}/config.json`, url = `/api/config?terrarium=${id}`;
    expect((await http.get(url)).body.overviewSensor).toEqual(named(null)); // ENOENT only
    for (const fault of ['{broken', 'null', '[]', '42', 'EACCES', 'ENOTDIR']) {
      files.set(target, fault);
      if (['EACCES', 'ENOTDIR'].includes(fault)) readErrors.set(target, Object.assign(new Error('private path and credentials'), { code: fault }));
      const response = await http.get(url);
      expect(response.status).toBe(500);
      expect(response.body).toEqual({ error: 'Configuration could not be loaded.', code: 'CONFIG_LOAD_FAILED' });
      expect((await http.post(url).send({ custom: true })).body.code).toBe('CONFIG_SAVE_FAILED');
      expect(save).not.toHaveBeenCalled();
      expect(files.get(target)).toBe(fault);
      readErrors.clear();
      files.set(target, JSON.stringify({ custom: { preserved: true }, overviewSensor: named({ terrarium: id, label: 'saved' }) }));
      expect((await http.get(url)).body).toMatchObject({ custom: { preserved: true }, overviewSensor: named({ terrarium: id, label: 'saved' }) });
    }
    expect((await http.post(url).send({ retry: true })).status).toBe(200);
    expect(JSON.parse(files.get(target))).toMatchObject({ custom: { preserved: true }, retry: true });
    expect([...files.keys()]).toEqual([target]);
  });
});
