'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { buildDemoFixtures, DEMO_TERRARIUM_ID } = require('../lib/demo-fixtures');
const {
  CANONICAL_LENGTH_BEATS,
  buildResidentLengthEvents,
  buildResidentLengthPreferences
} = require('../lib/arcadia/scenario-resident-lengths');
const { occupiedAuthorityForScenario, materializeArcadiaScenario } = require('../lib/arcadia/materialize-workspace');
const { validateOccupancyAuthority } = require('../lib/occupancy-authority');
const { lengthDateOccupied, validateResidentLengthPreferences } = require('../lib/resident-length-values');
const { readLengthEvents, projectResidentLengths } = require('../lib/resident-length-ledger');
const { addDays } = require('../lib/arcadia/scenario-clock');
const { demoWorkspacePaths } = require('../lib/demo-workspace');

const FIXED_ANCHOR = '2026-03-15';
const SEED = 'arcadia-demo-seed-2026';

describe('Resident lengths Demo fixtures and occupancy proof', () => {
  let tempRoot;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'length-demo-test-'));
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  test('proves actual active and archived resident occupancy via materialized authority', () => {
    const scenario = buildDemoFixtures({ anchorDate: FIXED_ANCHOR, seed: SEED });
    const authority = occupiedAuthorityForScenario(scenario);
    const validation = validateOccupancyAuthority(authority);
    expect(validation.valid).toBe(true);

    const timezone = authority.installation_timezone || 'America/Los_Angeles';

    // Verify every beat has valid occupancy for its respective resident
    for (const beat of CANONICAL_LENGTH_BEATS) {
      const dateStr = addDays(FIXED_ANCHOR, beat.offsetDays);
      const isOccupied = lengthDateOccupied(dateStr, authority, beat.resident_id, timezone);
      expect(isOccupied).toBe(true);
    }

    // Verify archived resident (aurora) is not occupied on/after departure date
    const auroraDeparture = addDays(FIXED_ANCHOR, -2);
    expect(lengthDateOccupied(auroraDeparture, authority, 'aurora', timezone)).toBe(false);
    expect(lengthDateOccupied(FIXED_ANCHOR, authority, 'aurora', timezone)).toBe(false);

    // Active resident (godofredo) is occupied on anchor date
    expect(lengthDateOccupied(FIXED_ANCHOR, authority, 'godofredo', timezone)).toBe(true);
  });

  test('materializes care files into demo workspace with valid hashes, core projection, and zero skipped lines', () => {
    const scenario = buildDemoFixtures({ anchorDate: FIXED_ANCHOR, seed: SEED });
    const paths = demoWorkspacePaths(tempRoot, DEMO_TERRARIUM_ID);
    materializeArcadiaScenario(paths, scenario);

    const careDir = path.join(paths.terrariumDir, 'care');
    const ledgerFile = path.join(careDir, 'resident-lengths.jsonl');
    const prefFile = path.join(careDir, 'resident-length-preferences.json');

    expect(fs.existsSync(ledgerFile)).toBe(true);
    expect(fs.existsSync(prefFile)).toBe(true);

    const ledgerBytes = fs.readFileSync(ledgerFile);
    const { events, skippedLines } = readLengthEvents(ledgerBytes);
    expect(skippedLines).toBe(0);
    expect(events.length).toBe(CANONICAL_LENGTH_BEATS.length);

    // Projection for active resident (godofredo): svl, total, other:Tail
    const godofredoProj = projectResidentLengths(events, DEMO_TERRARIUM_ID, 'godofredo');
    expect(godofredoProj.items).toHaveLength(3);
    const godofredoSeries = godofredoProj.items.map(item => item.series_key).sort();
    expect(godofredoSeries).toEqual(['other:Tail', 'svl', 'total']);

    // Projection for archived resident (aurora): svl, total
    const auroraProj = projectResidentLengths(events, DEMO_TERRARIUM_ID, 'aurora');
    expect(auroraProj.items).toHaveLength(2);
    const auroraSeries = auroraProj.items.map(item => item.series_key).sort();
    expect(auroraSeries).toEqual(['svl', 'total']);

    // Preference validation
    const prefData = JSON.parse(fs.readFileSync(prefFile, 'utf8'));
    expect(validateResidentLengthPreferences(prefData)).toBe(true);
    expect(prefData.residents.godofredo.unit).toBe('mm');
    expect(prefData.residents.aurora.unit).toBe('mm');
  });

  test('reset produces byte-for-byte identical length care files', () => {
    const scenario1 = buildDemoFixtures({ anchorDate: FIXED_ANCHOR, seed: SEED });
    const paths1 = demoWorkspacePaths(path.join(tempRoot, 'ws1'), DEMO_TERRARIUM_ID);
    materializeArcadiaScenario(paths1, scenario1);

    const scenario2 = buildDemoFixtures({ anchorDate: FIXED_ANCHOR, seed: SEED });
    const paths2 = demoWorkspacePaths(path.join(tempRoot, 'ws2'), DEMO_TERRARIUM_ID);
    materializeArcadiaScenario(paths2, scenario2);

    const ledger1 = fs.readFileSync(path.join(paths1.terrariumDir, 'care/resident-lengths.jsonl'));
    const ledger2 = fs.readFileSync(path.join(paths2.terrariumDir, 'care/resident-lengths.jsonl'));
    expect(ledger1).toEqual(ledger2);

    const pref1 = fs.readFileSync(path.join(paths1.terrariumDir, 'care/resident-length-preferences.json'));
    const pref2 = fs.readFileSync(path.join(paths2.terrariumDir, 'care/resident-length-preferences.json'));
    expect(pref1).toEqual(pref2);
  });

  test('buildResidentLengthEvents supports custom terrarium ID and default fallback', () => {
    const eventsDefault = buildResidentLengthEvents(FIXED_ANCHOR, SEED, 'a'.repeat(64));
    expect(eventsDefault[0].terrarium_id).toBe(DEMO_TERRARIUM_ID);

    const eventsCustom = buildResidentLengthEvents(FIXED_ANCHOR, SEED, 'a'.repeat(64), 'custom-habitat');
    expect(eventsCustom[0].terrarium_id).toBe('custom-habitat');

    const prefs = buildResidentLengthPreferences();
    expect(prefs.version).toBe(1);
    expect(prefs.residents.godofredo).toBeDefined();
  });

  test('materializes length care files using destination workspace basename rather than registry default metadata', () => {
    const scenario = buildDemoFixtures({ anchorDate: FIXED_ANCHOR, seed: SEED });
    const customTerrariumId = 'custom-habitat-842';
    expect(scenario.registry.default_terrarium).not.toBe(customTerrariumId);

    const paths = demoWorkspacePaths(tempRoot, customTerrariumId);
    materializeArcadiaScenario(paths, scenario);

    const writtenRegistry = JSON.parse(fs.readFileSync(paths.registryFile, 'utf8'));
    expect(writtenRegistry).toEqual(scenario.registry);

    const careDir = path.join(paths.terrariumDir, 'care');
    const ledgerFile = path.join(careDir, 'resident-lengths.jsonl');
    const prefFile = path.join(careDir, 'resident-length-preferences.json');

    expect(fs.existsSync(ledgerFile)).toBe(true);
    expect(fs.existsSync(prefFile)).toBe(true);

    const ledgerBytes = fs.readFileSync(ledgerFile);
    const { events, skippedLines } = readLengthEvents(ledgerBytes);
    expect(skippedLines).toBe(0);
    expect(events.length).toBe(CANONICAL_LENGTH_BEATS.length);

    const authority = occupiedAuthorityForScenario(scenario);
    const expectedEpoch = authority.context_epoch;
    expect(expectedEpoch).toBeDefined();

    for (const event of events) {
      expect(event.terrarium_id).toBe(customTerrariumId);
      expect(event.terrarium_id).toBe(path.basename(paths.terrariumDir));
      expect(event.context_epoch).toBe(expectedEpoch);
    }

    const godofredoProj = projectResidentLengths(events, path.basename(paths.terrariumDir), 'godofredo');
    expect(godofredoProj.items).toHaveLength(3);
    const auroraProj = projectResidentLengths(events, path.basename(paths.terrariumDir), 'aurora');
    expect(auroraProj.items).toHaveLength(2);

    const prefData = JSON.parse(fs.readFileSync(prefFile, 'utf8'));
    expect(validateResidentLengthPreferences(prefData)).toBe(true);
  });
});
