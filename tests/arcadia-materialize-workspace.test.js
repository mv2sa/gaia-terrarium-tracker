'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { buildDemoFixtures } = require('../lib/demo-fixtures');
const { demoWorkspacePaths } = require('../lib/demo-workspace');
const { safetyAcceptancePath } = require('../lib/safety-acceptance');
const { betaPrivacyConsentPath } = require('../lib/beta-privacy-consent');
const { checklistFilePath } = require('../lib/onboarding-checklist');
const { resolveDemoAsset, buildDemoAssetUrl } = require('../lib/arcadia/asset-resolver');
const {
  materializeArcadiaScenario,
  highResolutionWindowFloor,
  occupiedAuthorityForScenario
} = require('../lib/arcadia/materialize-workspace');
const { resolveResidentContextAt, validateOccupancyAuthority } = require('../lib/occupancy-authority');

const FIXED_ANCHOR_DATE = '2026-03-15';

const createdTempDirs = [];
function tempDir(prefix = 'arcadia-materialize-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  createdTempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of createdTempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('lib/arcadia/materialize-workspace', () => {
  describe('highResolutionWindowFloor', () => {
    test('floors at (highResolutionDays - 1) days before the anchor date', () => {
      const scenario = { meta: { anchorDate: '2026-03-15', options: { highResolutionDays: 45 } } };
      expect(highResolutionWindowFloor(scenario)).toBe('2026-01-30');
    });

    test('defaults to a 1-day window when options/highResolutionDays is missing', () => {
      expect(highResolutionWindowFloor({ meta: { anchorDate: '2026-03-15', options: {} } })).toBe('2026-03-15');
      expect(highResolutionWindowFloor({ meta: { anchorDate: '2026-03-15', options: undefined } })).toBe('2026-03-15');
    });
  });

  describe('materializeArcadiaScenario', () => {
    test('writes every static artifact and returns every absolute file path it wrote', () => {
      const root = tempDir();
      const paths = demoWorkspacePaths(root);
      const scenario = buildDemoFixtures({ anchorDate: FIXED_ANCHOR_DATE });

      const { files } = materializeArcadiaScenario(paths, scenario);

      expect(files.length).toBeGreaterThan(0);
      for (const filePath of files) {
        expect(fs.existsSync(filePath)).toBe(true);
        expect(path.relative(root, filePath)).not.toMatch(/^\.\./);
      }
      expect(files).toContain(paths.registryFile);
      expect(files).toContain(paths.provenanceFile);
      expect(files).toContain(paths.baselineJsonFile);
      expect(files).toContain(paths.configFile);
      expect(fs.existsSync(safetyAcceptancePath(paths.terrariumDir))).toBe(false);
      expect(fs.existsSync(betaPrivacyConsentPath(paths.terrariumDir))).toBe(false);
      expect(files).toContain(checklistFilePath(paths.terrariumDir));

      expect(JSON.parse(fs.readFileSync(paths.registryFile, 'utf8'))).toEqual(scenario.registry);
      const authority = JSON.parse(fs.readFileSync(paths.baselineJsonFile, 'utf8'));
      expect(authority).toEqual(occupiedAuthorityForScenario(scenario));
      expect(validateOccupancyAuthority(authority)).toEqual({ valid: true, errors: [] });
      expect(resolveResidentContextAt(authority, `${FIXED_ANCHOR_DATE}T12:00:00.000Z`)).toMatchObject({
        outcome: 'active', resident_id: scenario.baseline.primary_resident_id
      });
      expect(scenario.baseline.schema_version).toBeUndefined();
      expect(JSON.parse(fs.readFileSync(paths.configFile, 'utf8'))).toEqual(scenario.config);
      expect(JSON.parse(fs.readFileSync(checklistFilePath(paths.terrariumDir), 'utf8')))
        .toEqual({ acknowledged: [] });

      const provenanceOnDisk = JSON.parse(fs.readFileSync(paths.provenanceFile, 'utf8'));
      expect(provenanceOnDisk).toEqual(scenario.provenance);
      expect(provenanceOnDisk).toMatchObject({ demo: true, fixture_version: 3, contains_live_ai_output: false });
      expect(provenanceOnDisk.prior_year_comparison).toBeUndefined();
    });

    test('materializes an idempotent, deterministic occupied authority without mutating the scenario', () => {
      const scenario = buildDemoFixtures({ anchorDate: FIXED_ANCHOR_DATE });
      const before = JSON.parse(JSON.stringify(scenario.baseline));
      const first = occupiedAuthorityForScenario(scenario);
      const second = occupiedAuthorityForScenario(scenario);

      expect(first).toEqual(second);
      expect(first.schema_version).toBe(2);
      expect(first.installation_timezone).toBe('America/Los_Angeles');
      expect(first.periods).toEqual([
        expect.objectContaining({
          resident_id: scenario.baseline.primary_resident_id,
          end_at: null,
          primary: true
        }),
        expect.objectContaining({
          resident_id: 'aurora',
          end_at: expect.any(String),
          archive_reason: 'rehomed'
        })
      ]);
      expect(first).toEqual(expect.objectContaining({
        enclosure: scenario.baseline.enclosure,
        plants: scenario.baseline.plants,
        schedules: scenario.baseline.schedules,
        care_profiles: scenario.baseline.care_profiles,
        cleanup_crew: scenario.baseline.cleanup_crew,
        primary_resident_id: scenario.baseline.primary_resident_id,
        residents: scenario.baseline.residents.map(resident => expect.objectContaining(resident))
      }));
      expect(scenario.baseline).toEqual(before);
    });

    test('materializes unscored gallery photos byte-for-byte with raw provenance rows', () => {
      const root = tempDir();
      const paths = demoWorkspacePaths(root);
      const scenario = buildDemoFixtures({ anchorDate: FIXED_ANCHOR_DATE });

      materializeArcadiaScenario(paths, scenario);

      const files = fs.readdirSync(paths.photosDir).filter(name => name.endsWith('.jpg'));
      expect(files).toHaveLength(scenario.uploads.length);
      for (const upload of scenario.uploads) {
        const observationFile = path.join(paths.observationsDir, `${upload.date}-observations.jsonl`);
        const entries = fs.readFileSync(observationFile, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
        const entry = entries.find(candidate => candidate.id === upload.id);
        expect(entry).toMatchObject({
          image: expect.stringMatching(/^\/photos\/uploaded_/),
          demo: true,
          generation_source: 'demo_simulator'
        });
        expect(fs.existsSync(path.join(paths.photosDir, path.basename(entry.image)))).toBe(true);
        const original = resolveDemoAsset(buildDemoAssetUrl(upload.asset_id));
        expect(original.ok).toBe(true);
        expect(fs.readFileSync(path.join(paths.photosDir, path.basename(entry.image)))).toEqual(original.buffer);
        expect(entry.caption).toBe(upload.caption);
        expect(entry.photo_award_score).toBeUndefined();
        expect(entry.analyzed_at).toBeUndefined();
      }
    });

    test('fails closed when an upload references an unknown committed asset', () => {
      const root = tempDir();
      const paths = demoWorkspacePaths(root);
      const scenario = buildDemoFixtures({ anchorDate: FIXED_ANCHOR_DATE });
      scenario.uploads[0].asset_id = 'missing-upload-asset';

      expect(() => materializeArcadiaScenario(paths, scenario))
        .toThrow('Unable to materialize Arcadia upload asset "missing-upload-asset": unknown_asset_id');
    });

    test('materializes recent observations and the full rolling sensor history', () => {
      const root = tempDir();
      const paths = demoWorkspacePaths(root);
      const scenario = buildDemoFixtures({ anchorDate: FIXED_ANCHOR_DATE });
      const windowFloor = highResolutionWindowFloor(scenario);

      materializeArcadiaScenario(paths, scenario);

      const observationDates = Object.keys(scenario.observations);
      const inWindow = observationDates.filter(d => d >= windowFloor && d <= FIXED_ANCHOR_DATE);
      const outOfWindow = observationDates.filter(d => d < windowFloor || d > FIXED_ANCHOR_DATE);
      expect(outOfWindow.length).toBeGreaterThan(0);

      for (const dateStr of inWindow) {
        expect(fs.existsSync(path.join(paths.observationsDir, `${dateStr}-observations.jsonl`))).toBe(true);
      }
      for (const dateStr of outOfWindow) {
        expect(fs.existsSync(path.join(paths.observationsDir, `${dateStr}-observations.jsonl`))).toBe(false);
      }

      const sensorDates = new Set(scenario.sensor_history.rows.map(row => String(row.timestamp).slice(0, 10)));
      for (const dateStr of sensorDates) {
        expect(fs.existsSync(path.join(paths.sensorsDir, `${dateStr}-sensors.jsonl`))).toBe(true);
      }
      const materializedSensorRows = [...sensorDates].reduce((total, dateStr) => {
        const lines = fs.readFileSync(path.join(paths.sensorsDir, `${dateStr}-sensors.jsonl`), 'utf8')
          .split('\n')
          .filter(Boolean);
        return total + lines.length;
      }, 0);
      expect(materializedSensorRows).toBe(scenario.sensor_history.rows.length);
      expect(materializedSensorRows + (scenario.sensor_history.omissions?.length || 0)).toBeGreaterThanOrEqual(12000);
    });

    test('creates only raw history, never reports or consent, and leaves pre-existing historical files untouched', () => {
      const root = tempDir();
      const paths = demoWorkspacePaths(root);
      const scenario = buildDemoFixtures({ anchorDate: FIXED_ANCHOR_DATE });

      const historical = [path.join(paths.observationsDir, '2025-01-01-daily-report.json'), betaPrivacyConsentPath(paths.terrariumDir)];
      const original = Buffer.from('legacy bytes\r\n\xff', 'latin1');
      for (const file of historical) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, original);
      }
      const { files } = materializeArcadiaScenario(paths, scenario);
      expect(files.filter(file => file.startsWith(paths.observationsDir)).every(file => file.endsWith('-observations.jsonl'))).toBe(true);
      expect(scenario.reports).toBeUndefined();
      expect(scenario.confirmations).toBeUndefined();
      for (const file of historical) {
        expect(files).not.toContain(file);
        expect(fs.readFileSync(file)).toEqual(original);
      }
    });

    test('writes per-day observation JSONL rows in the exact append-only shape readers expect', () => {
      const root = tempDir();
      const paths = demoWorkspacePaths(root);
      const scenario = buildDemoFixtures({ anchorDate: FIXED_ANCHOR_DATE });

      materializeArcadiaScenario(paths, scenario);

      const [sampleDate, sampleEntries] = Object.entries(scenario.observations)
        .find(([dateStr]) => dateStr === FIXED_ANCHOR_DATE);
      const raw = fs.readFileSync(path.join(paths.observationsDir, `${sampleDate}-observations.jsonl`), 'utf8');
      const lines = raw.split('\n').filter(Boolean);
      expect(lines).toHaveLength(sampleEntries.length);
      const materialized = lines.map(line => JSON.parse(line));
      expect(materialized).toHaveLength(sampleEntries.length);
      for (const entry of materialized.filter(entry => entry.type === 'observation')) {
        expect(entry.image_time).toMatch(/-0[78]:00$/);
        expect(entry.demo).toBe(true);
        expect(entry.analyzed_at).toBeUndefined();
        expect(entry.observation).toBeUndefined();
        expect(entry.resident_sighted).toBeUndefined();
      }
      expect(materialized.find(entry => entry.type === 'caretaker_note')?.timestamp).toMatch(/-0[78]:00$/);
      expect(scenario.observations[sampleDate]).toEqual(sampleEntries);
    });

    test('materializes residentless baselines and UTC evidence without mutating the fixture', () => {
      const root = tempDir();
      const paths = demoWorkspacePaths(root);
      const scenario = buildDemoFixtures({ anchorDate: FIXED_ANCHOR_DATE });
      delete scenario.baseline.resident;
      const sample = scenario.observations[FIXED_ANCHOR_DATE][0];
      for (const key of ['image_time', 'analyzed_at', 'timestamp']) sample[key] = '2026-03-15T12:00:00';
      if (sample.observation) sample.observation.datetime = '2026-03-15T12:00:00';

      materializeArcadiaScenario(paths, scenario);

      const authority = JSON.parse(fs.readFileSync(paths.baselineJsonFile, 'utf8'));
      expect(authority).not.toHaveProperty('resident');
      expect(validateOccupancyAuthority(authority)).toEqual({ valid: true, errors: [] });
      const raw = fs.readFileSync(path.join(paths.observationsDir, `${FIXED_ANCHOR_DATE}-observations.jsonl`), 'utf8');
      expect(raw).toContain('2026-03-15T12:00:00-07:00');
    });

    test('fails closed on malformed or impossible sensor timestamps and accepts valid explicit ISO timestamps', () => {
      const root = tempDir();
      const paths = demoWorkspacePaths(root);
      const malformed = buildDemoFixtures({ anchorDate: FIXED_ANCHOR_DATE });
      malformed.sensor_history.rows[0].timestamp = 'not-a-time';
      expect(() => materializeArcadiaScenario(paths, malformed)).toThrow('Arcadia sensor timestamp is not canonical');

      const nonString = buildDemoFixtures({ anchorDate: FIXED_ANCHOR_DATE });
      nonString.sensor_history.rows[0].timestamp = 12345;
      expect(() => materializeArcadiaScenario(paths, nonString)).toThrow('Arcadia sensor timestamp must be a string.');

      const impossible = buildDemoFixtures({ anchorDate: '2026-03-08' });
      impossible.sensor_history.rows.push({ timestamp: '2026-03-08T02:30:00', terrarium: 'demo-arcadia', probes: {}, demo: true });
      expect(() => materializeArcadiaScenario(paths, impossible)).toThrow('Arcadia sensor timestamp is not a real America/Los_Angeles instant');

      const impossibleExplicit = buildDemoFixtures({ anchorDate: FIXED_ANCHOR_DATE });
      impossibleExplicit.sensor_history.rows[0].timestamp = '2026-02-30T12:00:00Z';
      expect(() => materializeArcadiaScenario(paths, impossibleExplicit))
        .toThrow('Arcadia sensor timestamp is invalid: 2026-02-30T12:00:00Z');

      const validExplicit = buildDemoFixtures({ anchorDate: FIXED_ANCHOR_DATE });
      validExplicit.sensor_history.rows[0].timestamp = '2026-03-15T12:00:00.000Z';
      validExplicit.sensor_history.rows[1].timestamp = '2026-03-15T05:00:00-07:00';
      // Observation with nonexistent civil time falls back to raw value
      validExplicit.observations[FIXED_ANCHOR_DATE].push({
        image: '/photos/gap.jpg',
        image_time: '2026-03-08T02:30:00',
        observation: { datetime: '2026-03-08T02:30:00' }
      });
      const materialized = materializeArcadiaScenario(paths, validExplicit);
      expect(materialized.files.length).toBeGreaterThan(0);
    });

    test('fails closed when authority validation rejects the materialized projection', () => {
      const scenario = buildDemoFixtures({ anchorDate: FIXED_ANCHOR_DATE });
      expect(() => occupiedAuthorityForScenario(scenario, () => ({ valid: false, errors: ['fixture rejection'] })))
        .toThrow('Arcadia baseline authority is invalid: fixture rejection');
    });

    test('covers non-zoned evidence and invalid generated authority', () => {
      const paths = demoWorkspacePaths(tempDir('arcadia-closure-'));
      const scenario = buildDemoFixtures({ anchorDate: FIXED_ANCHOR_DATE });
      scenario.baseline = { residents: [{ id: 'bad', active: 'yes' }], primary_resident_id: 'bad' };
      expect(() => materializeArcadiaScenario(paths, scenario)).toThrow(/invalid/);
    });

    test('covers Arcadia materialization write failures', () => {
      const paths = demoWorkspacePaths(tempDir('arcadia-write-fail-'));
      const scenario = buildDemoFixtures({ anchorDate: FIXED_ANCHOR_DATE });
      const original = fs.writeFileSync;
      fs.writeFileSync = () => { throw new Error('write failed'); };
      try {
        expect(() => materializeArcadiaScenario(paths, scenario)).toThrow('write failed');
      } finally {
        fs.writeFileSync = original;
      }
    });
  });
});
