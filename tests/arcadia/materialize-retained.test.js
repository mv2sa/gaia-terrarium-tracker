'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { demoWorkspacePaths } = require('../../lib/demo-workspace');
const { buildArcadiaScenario } = require('../../lib/arcadia/scenario-engine');
const { materializeArcadiaScenario, highResolutionWindowFloor, occupiedAuthorityForScenario } = require('../../lib/arcadia/materialize-workspace');

describe('retained Arcadia workspace materialization', () => {
  const anchorDate = '2026-03-15';
  let root, paths, scenario;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'arcadia-retained-'));
    paths = demoWorkspacePaths(root);
    scenario = buildArcadiaScenario({ anchorDate, profile: 'partial-history', seed: 'retained-materializer' });
    scenario.sensor_history.rows = [];
    scenario.uploads = [];
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
  test('defaults the materialized window and validates occupancy without modifying scenario authority', () => {
    expect(highResolutionWindowFloor({ meta: { anchorDate } })).toBe(anchorDate);
    expect(highResolutionWindowFloor({ meta: { anchorDate, options: {} } })).toBe(anchorDate);
    const before = structuredClone(scenario.baseline);
    expect(occupiedAuthorityForScenario(scenario).resident.id).toBe(scenario.baseline.resident.id);
    expect(scenario.baseline).toEqual(before);
    expect(() => occupiedAuthorityForScenario(scenario, () => ({ valid: false, errors: ['invalid'] }))).toThrow('invalid');
    delete scenario.baseline.resident;
    expect(occupiedAuthorityForScenario(scenario).resident).toBeUndefined();
  });
  test.each([null, 'bad', '2026-03-08T02:30:00', '2026-02-30T12:00:00Z',
    '2026-13-01T12:00:00Z', '2026-03-15T24:00:00Z', '2026-03-15T12:60:00Z',
    '2026-03-15T12:00:60Z', '2026-03-15T12:00:00+24:00', '2026-03-15T12:00:00+01:60'])('rejects malformed sensor timestamp %p', timestamp => {
    scenario.sensor_history.rows = [{ timestamp }];
    expect(() => materializeArcadiaScenario(paths, scenario)).toThrow(/Arcadia sensor timestamp/);
  });
  test('explicit timestamps are retained; naive real timestamps receive the installation offset', () => {
    scenario.sensor_history.rows = [
      { timestamp: '2026-03-15T12:00:00.000Z' }, { timestamp: '2026-03-15T05:00:00-07:00' },
      { timestamp: '2026-03-15T12:00:00' }
    ];
    scenario.observations[anchorDate].push({ image_time: '2026-03-08T02:30:00', observation: { datetime: '2026-03-08T02:30:00' } });
    const files = materializeArcadiaScenario(paths, scenario).files;
    const sensors = fs.readFileSync(path.join(paths.sensorsDir, `${anchorDate}-sensors.jsonl`), 'utf8').trim().split('\n').map(JSON.parse);
    expect(sensors.map(row => row.timestamp)).toEqual(['2026-03-15T12:00:00.000Z', '2026-03-15T05:00:00-07:00', '2026-03-15T12:00:00-07:00']);
    expect(files.some(file => file.endsWith('-report.json'))).toBe(false);
    expect(files.some(file => file.endsWith('safety-acceptance.json'))).toBe(false);
    expect(files.some(file => file.endsWith('beta-privacy-consent.json'))).toBe(false);
    expect(fs.readFileSync(path.join(paths.observationsDir, `${anchorDate}-observations.jsonl`), 'utf8')).toContain('2026-03-08T02:30:00');
  });
  test('invalid upload assets fail closed instead of falling back to another image', () => {
    scenario.uploads = [{ asset_id: 'unknown', uploaded_at: `${anchorDate}T12:00:00` }];
    expect(() => materializeArcadiaScenario(paths, scenario)).toThrow('Unable to materialize Arcadia upload asset');
  });
});
