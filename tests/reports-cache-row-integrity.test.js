'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { readSensorCacheForDates } = require('../lib/sensors-cache-reader');
const { createSensorsService } = require('../lib/services/sensors');
const { createTrendWindowResolver } = require('../lib/trend-window');

let root;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'reports-cache-rows-')); });
afterEach(() => { jest.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });
const valid = { timestamp: '2026-10-02T10:00:00Z', probes: { room: { temp_c: 20, humidity_pct: 55 } } };

test.each([null, 5, 'not a row', [], {}, { timestamp: 'not-a-date' }, { timestamp: true }, { timestamp: {} }])
('opt-in capture marks parseable invalid cache rows as faults: %j', row => {
  const readFileSync = jest.fn(() => JSON.stringify(row) + '\n');
  const result = readSensorCacheForDates('/synthetic', ['2026-10-02'], { fs: { readFileSync }, path, captureOutcome: true });
  expect(result).toMatchObject({ acquisition_status: 'unavailable', rows: [] });
  expect(readFileSync).toHaveBeenCalledTimes(1);
});

test('numeric timestamps and the retained timestamp aliases remain valid on opt-in reads', () => {
  const rows = [{ timestamp: Date.parse(valid.timestamp) }, { ts: valid.timestamp }, { observed_at_utc: valid.timestamp }];
  const result = readSensorCacheForDates('/synthetic', ['2026-10-02'], {
    fs: { readFileSync: () => rows.map(row => JSON.stringify(row)).join('\n') }, path, captureOutcome: true
  });
  expect(result).toMatchObject({ acquisition_status: 'available', rows });
});

test.each(['readings', 'probes'])('%s distinguishes malformed measurement maps from intact empty rows', key => {
  const row = value => ({ timestamp: valid.timestamp, [key]: value });
  const gap = { ...row(false), instrumentation_gap: { reason: 'local_storage' } };
  const rows = [row('corrupt map'), row(null), row([]), row({ corrupt: 'bad probe' }), row({}), row({ ...valid.probes, broken: [] }), gap];
  const result = readSensorCacheForDates('/synthetic', ['2026-10-02'], {
    fs: { readFileSync: () => rows.map(item => JSON.stringify(item)).join('\n') }, path, captureOutcome: true
  });
  expect(result).toMatchObject({ acquisition_status: 'unavailable', rows: [
    row({}), row(valid.probes), { timestamp: valid.timestamp, instrumentation_gap: gap.instrumentation_gap }
  ] });
  expect(result.rows[1][key]).toEqual(valid.probes);
});

const cases = [
  ['invalid timestamp only', [{ timestamp: 'not-a-date', probes: valid.probes }], 'unavailable', 0],
  ['parseable null only', [null], 'unavailable', 0],
  ['valid plus invalid timestamp', [valid, { timestamp: 'not-a-date' }], 'unavailable', 1],
  ['invalid map only', [{ ...valid, probes: 'corrupt map' }], 'unavailable', 0],
  ['valid probes alongside a damaged canonical map', [{ ...valid, readings: 'corrupt map' }], 'unavailable', 1],
  ['valid timestamp outside window', [{ ...valid, timestamp: '2026-09-01T10:00:00Z' }], 'empty', 0]
];
test.each(['restored', 'no-sensors', 'pi-fallback'].flatMap(mode => cases.map(entry => [mode, ...entry])))
('%s propagates %s honestly without another read or rewriting source bytes', async (mode, _name, rows, status, count) => {
  const notesDir = path.join(root, 'notes');
  const selectedDir = path.join(notesDir, 'example-enclosure', 'sensors');
  const ambientDir = path.join(notesDir, 'example-room', 'sensors');
  fs.mkdirSync(selectedDir, { recursive: true });
  fs.mkdirSync(ambientDir, { recursive: true });
  if (mode !== 'no-sensors') fs.writeFileSync(path.join(selectedDir, '2026-10-02-sensors.jsonl'), JSON.stringify(valid) + '\n');
  const filename = path.join(ambientDir, '2026-10-02-sensors.jsonl');
  const before = Buffer.from(rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  fs.writeFileSync(filename, before);
  const readFileSync = jest.fn((...args) => fs.readFileSync(...args));
  const service = createSensorsService({ fs: { ...fs, readFileSync }, path, notesDir,
    terrariumIdPattern: /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/,
    trendWindowResolver: createTrendWindowResolver({ timezone: 'UTC' }),
    selectedSource: mode === 'pi-fallback' ? 'pi' : 'cache',
    trendFetchPiHistoryRange: async () => { throw new Error('synthetic Pi unavailable'); }
  });
  const result = await service.loadSensorHistoryWindow({
    query: { as_of: '2026-10-08T00:00:00Z', range: '7d' },
    tPaths: { terrarium: { id: 'example-enclosure', has_sensors: mode === 'pi-fallback' } },
    referenceZoneId: 'example-room', includeReference: true
  });
  expect(result.metadata.ambient_acquisition).toEqual({ source_id: 'example-room', status });
  expect(result.ambientHistory.rows).toHaveLength(count);
  expect(readFileSync.mock.calls.filter(([file]) => file === filename)).toHaveLength(1);
  expect(fs.readFileSync(filename)).toEqual(before);
});
