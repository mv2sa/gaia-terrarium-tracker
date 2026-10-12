'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const Database = require('better-sqlite3');
const {
  runDlaBaselineControl,
  runFullZipBaselineControl,
  runClassABaselineControl,
  independentTableRoot,
  EXPORT_OWNER,
  EXPORT_TYPE,
  EXPORT_SCOPE,
  CONTRACT_VERSION
} = require('../tools/blue-whale/bw-c20-synthetic-evaluation/baselines');
const {
  buildSyntheticAuthorityDatabase,
  buildSyntheticFixtureTree
} = require('../tools/blue-whale/bw-c20-synthetic-evaluation/fixtures');
const {
  createFullPositiveProjection,
  applyCommittedChangeWitness
} = require('../tools/blue-whale/bw-c20-synthetic-evaluation/projection');
const { createSensorLogicalPurposeDomain } = require('../lib/sensor-logical-purpose-domain');
const { createSensorLogicalSeriesDomain } = require('../lib/sensor-logical-series-domain');
const { hashSensorPayload } = require('../lib/sensor-authority-canonical');

describe('BW-C20 Synthetic Evaluation - Baseline Controls & Witness Adapter', () => {
  let testScratchDir;
  const baseTmp = os.tmpdir();

  beforeEach(() => {
    testScratchDir = fs.mkdtempSync(path.join(baseTmp, 'bw-c20-baselines-'));
    expect(path.dirname(testScratchDir)).toBe(path.resolve(os.tmpdir()));
  });

  afterEach(() => {
    if (testScratchDir && fs.existsSync(testScratchDir)) {
      fs.rmSync(testScratchDir, { recursive: true, force: true });
    }
  });

  describe('DLA Baseline Control with SQLite Backup API', () => {
    test('copies full database pages and projects 41 tables using canonical coordinator constants', async () => {
      const dbPath = path.join(testScratchDir, 'authority.sqlite');
      const { db } = buildSyntheticAuthorityDatabase({
        targetPath: dbPath,
        eventCount: 128
      });
      db.close();

      const result = await runDlaBaselineControl({
        dbPath,
        scratchDir: testScratchDir,
        terrariums: ['terra']
      });

      expect(result.baselineType).toBe('sqlite-backup-api-dla');
      expect(result.pagesCopied).toBeGreaterThan(0);
      expect(result.dlaTablesCount).toBe(41);
      expect(result.stagedFilesCount).toBeGreaterThan(2);
      expect(result.stagedBytes).toBeGreaterThan(1000);
      expect(result.hashedBytes).toBeGreaterThan(0);
      expect(result.durationMs).toBeGreaterThanOrEqual(0);
    });
  });

  describe('Full Regenerated ZIP Baseline Control', () => {
    test('walks all projection files and creates full zip archive, measuring source read and hash bytes', async () => {
      const sourceDir = path.join(testScratchDir, 'src');
      const mediaDir = path.join(testScratchDir, 'media');
      const stagingDir = path.join(testScratchDir, 'staging');

      const fixtureTree = buildSyntheticFixtureTree({
        sourceDir,
        mediaDir,
        scale: 128
      });

      createFullPositiveProjection({
        sourceAppDir: fixtureTree.appDir,
        db: fixtureTree.authorityInfo.db,
        targetDir: stagingDir
      });

      const result = await runFullZipBaselineControl({
        projectionDir: stagingDir,
        scratchDir: testScratchDir
      });

      expect(result.baselineType).toBe('regenerated-full-zip');
      expect(result.entriesCount).toBeGreaterThan(40);
      expect(result.inventoryBytes).toBeGreaterThan(1000);
      expect(result.zipSizeBytes).toBeGreaterThan(500);
      expect(result.hashedBytes).toBeGreaterThan(0);

      fixtureTree.authorityInfo.db.close();
    });
  });

  describe('Class A Historical Root Baseline Control', () => {
    test('computes flat count-first SHA roots over all 41 tables', () => {
      const dbPath = path.join(testScratchDir, 'authority-class-a.sqlite');
      const { db } = buildSyntheticAuthorityDatabase({
        targetPath: dbPath,
        eventCount: 64
      });

      const result = runClassABaselineControl({ db });
      expect(result.baselineType).toBe('class-a-historical-root');
      expect(result.totalTables).toBe(41);
      expect(result.totalRowsScanned).toBeGreaterThan(64);
      expect(result.tableRoots.sensor_events).toBeDefined();
      expect(typeof result.tableRoots.sensor_events.root).toBe('string');
      expect(result.tableRoots.sensor_events.root).toHaveLength(64);

      db.close();
    });
  });

  describe('applyCommittedChangeWitness & Real Delta', () => {
    test('updates projection for genuine delayed-reading DB mutation and domain updates', () => {
      const sourceDir = path.join(testScratchDir, 'src-delta');
      const mediaDir = path.join(testScratchDir, 'media-delta');
      const stagingDir = path.join(testScratchDir, 'staging-delta');

      const fixtureTree = buildSyntheticFixtureTree({
        sourceDir,
        mediaDir,
        scale: 64
      });

      createFullPositiveProjection({
        sourceAppDir: fixtureTree.appDir,
        db: fixtureTree.authorityInfo.db,
        targetDir: stagingDir
      });

      const newSeq = 65;
      const delayedObserved = '2026-09-30T10:00:00.000Z'; // older observed date
      const commitTime = '2026-10-02T10:00:00.000Z'; // later commit date
      const payloadObj = {
        producer_id: fixtureTree.authorityInfo.producerId,
        generation_id: fixtureTree.authorityInfo.generationId,
        sequence: newSeq,
        event_type: 'reading',
        terrarium_id: fixtureTree.authorityInfo.terrariumId,
        label: fixtureTree.authorityInfo.label,
        config_revision_id: 'config-a',
        calibration_revision_id: 'calibration-a',
        observed_at_utc: delayedObserved,
        original_timestamp: delayedObserved,
        source_timezone: 'UTC',
        raw_value: 27.5,
        raw_unit: 'C',
        calibrated_value: 27.5,
        calibrated_unit: 'C',
        heater_state: null,
        heater_reason: null
      };

      const payloadHash = hashSensorPayload(payloadObj);
      fixtureTree.authorityInfo.db.prepare(`
        INSERT INTO sensor_events (
          producer_id, generation_id, sequence, payload_hash, event_type,
          terrarium_id, label, config_revision_id, calibration_revision_id,
          observed_at_utc, original_timestamp, source_timezone, received_at_utc,
          raw_value, raw_unit, calibrated_value, calibrated_unit
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        fixtureTree.authorityInfo.producerId,
        fixtureTree.authorityInfo.generationId,
        newSeq,
        payloadHash,
        'reading',
        fixtureTree.authorityInfo.terrariumId,
        fixtureTree.authorityInfo.label,
        'config-a',
        'calibration-a',
        delayedObserved,
        delayedObserved,
        'UTC',
        commitTime,
        27.5,
        'C',
        27.5,
        'C'
      );

      // Mutate purpose domain
      const seriesRow = fixtureTree.authorityInfo.db.prepare('SELECT series_id, purpose_version, name_version FROM sensor_logical_series LIMIT 1').get();
      const purposeDomain = createSensorLogicalPurposeDomain({ database: fixtureTree.authorityInfo.db });
      const opId = '00000000-0000-4000-8000-000000000099';
      purposeDomain.updatePurpose({
        contract_version: 'sensor-logical-purpose-update-v1',
        operation_id: opId,
        series_id: seriesRow.series_id,
        base_purpose_version: seriesRow.purpose_version,
        purpose: 'Hot Spot'
      });

      const witnessChanges = {
        newEvents: [{
          producer_id: fixtureTree.authorityInfo.producerId,
          generation_id: fixtureTree.authorityInfo.generationId,
          sequence: newSeq
        }],
        newPurposeEvents: [opId],
        updatedSeries: [seriesRow.series_id]
      };

      const witnessRes = applyCommittedChangeWitness({
        witnessChanges,
        db: fixtureTree.authorityInfo.db,
        targetDir: stagingDir,
        sourceAppDir: fixtureTree.appDir
      });

      expect(witnessRes.witnessApplied).toBe(true);
      expect(witnessRes.updatedFiles.length).toBeGreaterThanOrEqual(3);

      fixtureTree.authorityInfo.db.close();
    });

    test('fails closed when change witness is corrupted or missing without auto fallback', () => {
      const db = new Database(':memory:');
      expect(() => {
        applyCommittedChangeWitness({
          witnessChanges: { corrupted: true },
          db,
          targetDir: testScratchDir,
          sourceAppDir: testScratchDir
        });
      }).toThrow(/WITNESS_CORRUPTED/);

      expect(() => {
        applyCommittedChangeWitness({
          witnessChanges: null,
          db,
          targetDir: testScratchDir,
          sourceAppDir: testScratchDir
        });
      }).toThrow(/WITNESS_CORRUPTED/);

      db.close();
    });

    test('fails closed when witness references row missing from source database', () => {
      const db = new Database(':memory:');
      const { createRealV10Database } = require('../tests/helpers/dla-fixture');
      const v10 = createRealV10Database();

      const missingWitness = {
        newEvents: [{
          producer_id: 'producer-a',
          generation_id: 'generation-a',
          sequence: 999999 // missing row
        }]
      };

      expect(() => {
        applyCommittedChangeWitness({
          witnessChanges: missingWitness,
          db: v10,
          targetDir: testScratchDir,
          sourceAppDir: testScratchDir
        });
      }).toThrow(/WITNESS_ROW_MISSING/);

      v10.close();
    });
  });
});
