'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { buildDemoFixtures } = require('../../lib/demo-fixtures');
const { demoWorkspacePaths } = require('../../lib/demo-workspace');
const { materializeArcadiaScenario } = require('../../lib/arcadia/materialize-workspace');
const { verifiedSensorOffsetSuffix } = require('../../lib/arcadia/scenario-sensors');
const { zonedWallTimeToInstant, getUtcOffsetMinutes, formatUtcOffset } = require('../../lib/trend-window');

const timezone = 'America/Los_Angeles';
let scenario, root;
beforeAll(() => { scenario = buildDemoFixtures({ anchorDate: '2026-11-05' }); });
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'verified-sensor-offset-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

function render(row, name) {
  const paths = demoWorkspacePaths(path.join(root, name));
  const input = { ...scenario, sensor_history: { ...scenario.sensor_history, rows: [row] } };
  materializeArcadiaScenario(paths, input);
  const file = path.join(paths.sensorsDir, `${row.timestamp.slice(0, 10)}-sensors.jsonl`);
  return JSON.parse(fs.readFileSync(file, 'utf8').trim());
}

function treeEvidence(directory) {
  const records = [];
  function walk(current) {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(current, entry.name);
      if (entry.isDirectory()) walk(file);
      else records.push({ name: path.relative(directory, file),
        sha256: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
        photoMtime: file.includes(`${path.sep}photos${path.sep}`) ? fs.statSync(file).mtimeMs : null });
    }
  }
  walk(directory);
  return records;
}

test('memo is row-identity, exact-timestamp and timezone bound without changing the row shape', () => {
  const row = scenario.sensor_history.rows.find(item => !item.gap);
  const before = JSON.stringify(row);
  const [date, time] = row.timestamp.split('T');
  const instant = zonedWallTimeToInstant(date, time, timezone, { disambiguation: 'earlier' });
  expect(verifiedSensorOffsetSuffix(row, timezone)).toBe(formatUtcOffset(getUtcOffsetMinutes(instant, timezone)));
  expect(verifiedSensorOffsetSuffix(row, 'UTC')).toBeNull();
  expect(verifiedSensorOffsetSuffix(structuredClone(row), timezone)).toBeNull();
  expect(verifiedSensorOffsetSuffix({}, timezone)).toBeNull();
  expect(JSON.stringify(row)).toBe(before);
  expect(Object.getOwnPropertySymbols(row)).toEqual([]);
  expect(verifiedSensorOffsetSuffix(scenario.sensor_history.rows.find(item => item.gap), timezone)).toMatch(/^-0[78]:00$/);
});

test.each([
  ['2026-11-01T01:30:00', '-07:00'],
  ['2026-11-01T12:00:00', '-08:00']
])('edited civil timestamp %s ignores the memo and matches the fresh conversion', (timestamp, suffix) => {
  const row = scenario.sensor_history.rows[0];
  const original = row.timestamp;
  try {
    row.timestamp = timestamp;
    expect(verifiedSensorOffsetSuffix(row, timezone)).toBeNull();
    const result = render(row, 'edited');
    expect(result.timestamp).toBe(timestamp + suffix);
    expect(result).toEqual(render(structuredClone(row), 'fresh'));
  } finally { row.timestamp = original; }
  expect(verifiedSensorOffsetSuffix(row, timezone)).toMatch(/^-0[78]:00$/);
});

test.each([
  ['2026-03-08T02:30:00', /not a real America\/Los_Angeles instant/],
  ['not-canonical', /not canonical/],
  ['2026-02-30T12:00:00Z', /timestamp is invalid/],
  [123, /must be a string/]
])('edited invalid timestamp %s cannot bypass validation', (timestamp, error) => {
  const row = scenario.sensor_history.rows[0];
  const original = row.timestamp;
  try {
    row.timestamp = timestamp;
    expect(verifiedSensorOffsetSuffix(row, timezone)).toBeNull();
    expect(() => render(row, 'invalid')).toThrow(error);
    expect(() => render(structuredClone(row), 'cloned-invalid')).toThrow(error);
  } finally { row.timestamp = original; }
});

test('explicit offset and nested additive fields retain normal validation and deep-copy semantics', () => {
  const row = scenario.sensor_history.rows[0];
  const original = row.timestamp;
  try {
    row.timestamp = '2026-11-01T09:30:00Z';
    row.future = { nested: ['preserved'] };
    const result = render(row, 'explicit');
    expect(result.timestamp).toBe(row.timestamp);
    expect(result.future).toEqual(row.future);
    result.future.nested.push('detached');
    expect(row.future.nested).toEqual(['preserved']);
  } finally { row.timestamp = original; delete row.future; }
});

test('a structured-cloned scenario takes the fallback and materializes identical files and photo mtimes', () => {
  const before = JSON.stringify(scenario);
  const originalPaths = demoWorkspacePaths(path.join(root, 'memo'));
  const clonePaths = demoWorkspacePaths(path.join(root, 'clone'));
  materializeArcadiaScenario(originalPaths, scenario);
  materializeArcadiaScenario(clonePaths, structuredClone(scenario));
  const expected = treeEvidence(path.join(root, 'memo'));
  expect(expected.length).toBeGreaterThan(400);
  expect(treeEvidence(path.join(root, 'clone'))).toEqual(expected);
  expect(JSON.stringify(scenario)).toBe(before);
});
