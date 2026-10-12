'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const {
  SECRET_CANARY,
  createDeterministicPng,
  buildSyntheticAuthorityDatabase,
  buildObservationFixture,
  buildSyntheticFixtureTree
} = require('../tools/blue-whale/bw-c20-synthetic-evaluation/fixtures');
const {
  filterObservationBytes,
  encodeProjectedRow,
  createFullPositiveProjection
} = require('../tools/blue-whale/bw-c20-synthetic-evaluation/projection');
const {
  verifyPngStructure,
  buildIndependentExpectedInventory,
  verifyRestoredTree,
  verifySourceToRestored
} = require('../tools/blue-whale/bw-c20-synthetic-evaluation/oracle');
const { validateV10 } = require('../lib/sensor-authority-schema-v10');
const { AUTHORITY_FORMAT, AUTHORITY_VERSION, validateAuthorityDocument } = require('../lib/keeper-continuity-schema');

describe('BW-C20 Synthetic Evaluation - Fixtures, Projections & Oracle', () => {
  let testScratchDir;
  const baseTmp = os.tmpdir();

  beforeEach(() => {
    testScratchDir = fs.mkdtempSync(path.join(baseTmp, 'bw-c20-fixtures-'));
    expect(path.dirname(testScratchDir)).toBe(path.resolve(os.tmpdir()));
  });

  afterEach(() => {
    if (testScratchDir && fs.existsSync(testScratchDir)) {
      fs.rmSync(testScratchDir, { recursive: true, force: true });
    }
  });

  describe('buildSyntheticAuthorityDatabase', () => {
    test('creates full 47-table schema with mmap_size=0, valid events and secret canaries', () => {
      const dbPath = path.join(testScratchDir, 'source.sqlite');
      const { db, eventCount, terrariumId, label } = buildSyntheticAuthorityDatabase({
        targetPath: dbPath,
        eventCount: 128
      });

      expect(eventCount).toBe(128);
      expect(terrariumId).toBe('terra');
      expect(label).toBe('temp');

      // Check all 47 tables exist
      const tables = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
      ).all().map(r => r.name);
      expect(tables).toHaveLength(47);

      // Check events count
      const count = db.prepare('SELECT COUNT(*) as count FROM sensor_events').get().count;
      expect(count).toBe(128);

      // Check secret canary presence in dropped tables and columns
      const nonceRow = db.prepare('SELECT nonce FROM sensor_credential_nonces WHERE credential_id=?').get('cred-canary-1');
      expect(nonceRow.nonce).toBe(SECRET_CANARY);

      const authRow = db.prepare('SELECT artifact FROM sensor_activation_authorizations WHERE activation_id=?').get('act-canary-1');
      expect(authRow.artifact).toBe(SECRET_CANARY);

      // Verify V10 schema validity
      expect(() => validateV10(db)).not.toThrow();

      db.close();
    });
  });

  describe('Typed Fidelity Preservation', () => {
    test('preserves BigInt > 2^53, BLOB invalid UTF-8, TEXT with BOM, -0, and null without precision loss', () => {
      const cols = [
        { name: 'big_int', type: 'INTEGER' },
        { name: 'real_val', type: 'REAL' },
        { name: 'text_bom', type: 'TEXT' },
        { name: 'blob_data', type: 'BLOB' },
        { name: 'null_col', type: 'TEXT' }
      ];

      const row = {
        big_int: 9007199254740993n, // > Number.MAX_SAFE_INTEGER
        real_val: -0.0,
        text_bom: '\ufeff{"bom":true}',
        blob_data: Buffer.from([0x00, 0xff, 0xfe, 0x01]), // invalid UTF-8
        null_col: null
      };

      const encoded = encodeProjectedRow(row, cols);
      const parsed = JSON.parse(encoded);

      // BigInt must be exact string tag
      expect(parsed[0]).toEqual(['I', '9007199254740993']);
      // -0.0 must be hex IEEE 754
      expect(parsed[1]).toEqual(['R', '8000000000000000']);
      // TEXT with BOM must be base64
      expect(parsed[2][0]).toBe('T');
      expect(Buffer.from(parsed[2][1], 'base64').toString('utf8')).toBe('\ufeff{"bom":true}');
      // BLOB must be base64 exact bytes
      expect(parsed[3][0]).toBe('B');
      expect(Buffer.from(parsed[3][1], 'base64')).toEqual(Buffer.from([0x00, 0xff, 0xfe, 0x01]));
      // null must be 'N' tag
      expect(parsed[4]).toEqual(['N']);
    });
  });

  describe('Observation Fixture & Filter', () => {
    test('filters candidate lines and keeps confirmed, non-sighting, blank, CRLF, and invalid UTF-8', () => {
      const { rawBytes, expectedKeptBytes } = buildObservationFixture(32);
      expect(rawBytes.length).toBeGreaterThan(expectedKeptBytes.length);

      const filtered = filterObservationBytes(rawBytes);
      expect(filtered.toString('binary')).toBe(expectedKeptBytes.toString('binary'));
    });
  });

  describe('Deterministic PNG with Valid CRC32 Chunks', () => {
    test('generates valid PNG with correct IHDR, tEXt, IDAT, IEND and valid CRC checksums', () => {
      const pngBuf = createDeterministicPng(1, Date.now());
      expect(verifyPngStructure(pngBuf)).toBe(true);
      expect(pngBuf.length).toBeGreaterThan(100);
      expect(pngBuf.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    });
  });

  describe('buildSyntheticFixtureTree & createFullPositiveProjection', () => {
    test('projects 41 tables and application files while excluding dropped tables, columns, and canaries', () => {
      const sourceDir = path.join(testScratchDir, 'sources');
      const mediaDir = path.join(testScratchDir, 'external-media');
      const stagingDir = path.join(testScratchDir, 'staging');

      const fixtureTree = buildSyntheticFixtureTree({
        sourceDir,
        mediaDir,
        scale: 128
      });

      expect(fs.existsSync(path.join(sourceDir, 'app', 'care', 'resident-weights.jsonl'))).toBe(true);
      expect(fs.existsSync(path.join(sourceDir, 'app', 'care', 'resident-lengths.jsonl'))).toBe(true);
      expect(fixtureTree.mediaFiles.length).toBe(2);

      // Verify misplaced canary exists in source tree
      const misplacedFile = path.join(sourceDir, 'app', 'N', 'terra', 'misplaced.env.key.pem');
      expect(fs.existsSync(misplacedFile)).toBe(true);

      // Create positive projection
      const projResult = createFullPositiveProjection({
        sourceAppDir: fixtureTree.appDir,
        db: fixtureTree.authorityInfo.db,
        targetDir: stagingDir
      });

      expect(projResult.fileCount).toBeGreaterThan(41);
      expect(Object.keys(projResult.tableStats)).toHaveLength(41);

      // Misplaced file must NOT be present in staging
      expect(fs.existsSync(path.join(stagingDir, 'N', 'terra', 'misplaced.env.key.pem'))).toBe(false);

      // Dropped tables must NOT exist in projected sensor-authority
      expect(fs.existsSync(path.join(stagingDir, 'sensor-authority', 'sensor_credential_nonces.jsonl'))).toBe(false);
      expect(fs.existsSync(path.join(stagingDir, 'sensor-authority', 'sensor_writer_coordinator.jsonl'))).toBe(false);

      // Canary secret must NOT be present anywhere in projection
      function checkNoCanary(dir) {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) {
            checkNoCanary(full);
          } else {
            const data = fs.readFileSync(full);
            expect(data.includes(Buffer.from(SECRET_CANARY))).toBe(false);
          }
        }
      }
      checkNoCanary(stagingDir);

      fixtureTree.authorityInfo.db.close();
    });
  });

  describe('Independent Expected Inventory Oracle & Negative Tests', () => {
    test('computes inventory independently and verifies 100% fidelity on clean reconstructed directory', () => {
      const sourceDir = path.join(testScratchDir, 'src-oracle');
      const mediaDir = path.join(testScratchDir, 'media-oracle');
      const stagingDir = path.join(testScratchDir, 'staging-oracle');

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

      const independentInv = buildIndependentExpectedInventory({
        appDir: fixtureTree.appDir,
        mediaDir,
        db: fixtureTree.authorityInfo.db,
        obsFixture: fixtureTree.obsFixture,
        phase: 'seed'
      });

      // Construct a valid combined restore directory
      const restoredDir = path.join(testScratchDir, 'restored-oracle');
      fs.mkdirSync(restoredDir, { mode: 0o700, recursive: true });
      fs.cpSync(stagingDir, restoredDir, { recursive: true, preserveTimestamps: true });
      fs.cpSync(mediaDir, path.join(restoredDir, 'media'), { recursive: true, preserveTimestamps: true });

      const verification = verifyRestoredTree({
        restoredDir,
        expectedInventory: independentInv,
        mtimeToleranceMs: 2000,
        verifyMediaMetadata: true
      });

      expect(verification.ok).toBe(true);
      expect(verification.matchedFiles).toBe(verification.totalExpected);
      expect(verification.missingFiles).toHaveLength(0);
      expect(verification.mismatchedFiles).toHaveLength(0);
      expect(verification.canaryLeaks).toHaveLength(0);

      fixtureTree.authorityInfo.db.close();
    });

    test('negative test: exporter omission fails source oracle', () => {
      const sourceDir = path.join(testScratchDir, 'src-omission');
      const mediaDir = path.join(testScratchDir, 'media-omission');
      const stagingDir = path.join(testScratchDir, 'staging-omission');

      const fixtureTree = buildSyntheticFixtureTree({ sourceDir, mediaDir, scale: 64 });
      createFullPositiveProjection({
        sourceAppDir: fixtureTree.appDir,
        db: fixtureTree.authorityInfo.db,
        targetDir: stagingDir
      });

      const independentInv = buildIndependentExpectedInventory({
        appDir: fixtureTree.appDir,
        mediaDir,
        db: fixtureTree.authorityInfo.db,
        obsFixture: fixtureTree.obsFixture
      });

      const restoredDir = path.join(testScratchDir, 'restored-omission');
      fs.cpSync(stagingDir, restoredDir, { recursive: true });
      // Simulate omission: delete an expected table file
      fs.unlinkSync(path.join(restoredDir, 'sensor-authority', 'sensor_events.jsonl'));

      const verification = verifyRestoredTree({
        restoredDir,
        expectedInventory: independentInv
      });

      expect(verification.ok).toBe(false);
      expect(verification.missingFiles).toContain('sensor-authority/sensor_events.jsonl');

      fixtureTree.authorityInfo.db.close();
    });

    test('negative test: exporter alteration (modified content) fails source oracle', () => {
      const sourceDir = path.join(testScratchDir, 'src-alter');
      const mediaDir = path.join(testScratchDir, 'media-alter');
      const stagingDir = path.join(testScratchDir, 'staging-alter');

      const fixtureTree = buildSyntheticFixtureTree({ sourceDir, mediaDir, scale: 64 });
      createFullPositiveProjection({
        sourceAppDir: fixtureTree.appDir,
        db: fixtureTree.authorityInfo.db,
        targetDir: stagingDir
      });

      const independentInv = buildIndependentExpectedInventory({
        appDir: fixtureTree.appDir,
        mediaDir,
        db: fixtureTree.authorityInfo.db,
        obsFixture: fixtureTree.obsFixture
      });

      const restoredDir = path.join(testScratchDir, 'restored-alter');
      fs.cpSync(stagingDir, restoredDir, { recursive: true });
      // Alter a file
      fs.writeFileSync(path.join(restoredDir, 'care', 'resident-weights.jsonl'), 'corrupted-record\n');

      const verification = verifyRestoredTree({
        restoredDir,
        expectedInventory: independentInv
      });

      expect(verification.ok).toBe(false);
      expect(verification.mismatchedFiles.length).toBeGreaterThan(0);
      expect(verification.mismatchedFiles[0].relPath).toBe('care/resident-weights.jsonl');

      fixtureTree.authorityInfo.db.close();
    });

    test('negative test: canary leak fails source oracle', () => {
      const sourceDir = path.join(testScratchDir, 'src-canary');
      const mediaDir = path.join(testScratchDir, 'media-canary');
      const stagingDir = path.join(testScratchDir, 'staging-canary');

      const fixtureTree = buildSyntheticFixtureTree({ sourceDir, mediaDir, scale: 64 });
      createFullPositiveProjection({
        sourceAppDir: fixtureTree.appDir,
        db: fixtureTree.authorityInfo.db,
        targetDir: stagingDir
      });

      const independentInv = buildIndependentExpectedInventory({
        appDir: fixtureTree.appDir,
        mediaDir,
        db: fixtureTree.authorityInfo.db,
        obsFixture: fixtureTree.obsFixture
      });

      const restoredDir = path.join(testScratchDir, 'restored-canary');
      fs.cpSync(stagingDir, restoredDir, { recursive: true });
      // Inject canary leak
      fs.appendFileSync(path.join(restoredDir, 'care', 'resident-lengths.jsonl'), `\nLEAK: ${SECRET_CANARY}\n`);

      const verification = verifyRestoredTree({
        restoredDir,
        expectedInventory: independentInv
      });

      expect(verification.ok).toBe(false);
      expect(verification.canaryLeaks).toContain('care/resident-lengths.jsonl');

      fixtureTree.authorityInfo.db.close();
    });

    test('verifySourceToRestored performs recipe -> actual SOURCE -> restored verification and accounts for 41 included and 6 dropped tables', () => {
      const sourceDir = path.join(testScratchDir, 'src-direct-oracle');
      const mediaDir = path.join(testScratchDir, 'media-direct-oracle');
      const stagingDir = path.join(testScratchDir, 'staging-direct-oracle');

      const fixtureTree = buildSyntheticFixtureTree({ sourceDir, mediaDir, scale: 64 });
      createFullPositiveProjection({
        sourceAppDir: fixtureTree.appDir,
        db: fixtureTree.authorityInfo.db,
        targetDir: stagingDir
      });

      // Valid combined restore directory
      const restoredDir = path.join(testScratchDir, 'restored-direct');
      fs.mkdirSync(restoredDir, { mode: 0o700, recursive: true });
      fs.cpSync(stagingDir, restoredDir, { recursive: true, preserveTimestamps: true });
      fs.cpSync(mediaDir, path.join(restoredDir, 'media'), { recursive: true, preserveTimestamps: true });

      const res = verifySourceToRestored({
        sourceDb: fixtureTree.authorityInfo.db,
        sourceAppDir: fixtureTree.appDir,
        mediaDir,
        restoredDir,
        obsFixture: fixtureTree.obsFixture,
        mtimeToleranceMs: 2000
      });

      expect(res.ok).toBe(true);
      expect(res.table_accounting.total_included_tables).toBe(41);
      expect(res.table_accounting.populated_included_tables.length).toBeGreaterThan(0);
      expect(res.table_accounting.empty_included_tables.length).toBeGreaterThan(0);
      expect(res.table_accounting.total_dropped_tables).toBe(6);
      expect(res.table_accounting.dropped_tables_absent_confirmed).toBe(true);
      expect(res.table_accounting.dropped_tables_source_counts).toHaveLength(6);
      expect(res.canary_leaks).toHaveLength(0);
      expect(res.missing_files).toHaveLength(0);
      expect(res.mismatched_files).toHaveLength(0);

      // Negative check: simulate leak of a dropped table file into restoredDir
      const leakFile = path.join(restoredDir, 'sensor-authority', 'sensor_writer_coordinator.jsonl');
      fs.writeFileSync(leakFile, '{"singleton":1}\n');

      const leakRes = verifySourceToRestored({
        sourceDb: fixtureTree.authorityInfo.db,
        sourceAppDir: fixtureTree.appDir,
        mediaDir,
        restoredDir,
        obsFixture: fixtureTree.obsFixture
      });

      expect(leakRes.ok).toBe(false);
      expect(leakRes.table_accounting.dropped_tables_absent_confirmed).toBe(false);
      expect(leakRes.dropped_tables_leaks).toContain('sensor_writer_coordinator');

      fixtureTree.authorityInfo.db.close();
    });

    test('keeper continuity authority document conforms strictly to lib/keeper-continuity-schema.js', () => {
      const sourceDir = path.join(testScratchDir, 'src-keeper');
      const mediaDir = path.join(testScratchDir, 'media-keeper');

      const fixtureTree = buildSyntheticFixtureTree({ sourceDir, mediaDir, scale: 64 });
      const contFile = path.join(fixtureTree.appDir, 'N', 'keeper-continuity', 'events.json');

      expect(fs.existsSync(contFile)).toBe(true);
      const doc = JSON.parse(fs.readFileSync(contFile, 'utf8'));

      expect(() => validateAuthorityDocument(doc)).not.toThrow();
      expect(doc.format).toBe(AUTHORITY_FORMAT);
      expect(doc.version).toBe(AUTHORITY_VERSION);
      expect(doc.events.length).toBeGreaterThanOrEqual(2);
      expect(doc.events[0].transition).toBe('owner_promoted');

      fixtureTree.authorityInfo.db.close();
    });
  });
});
