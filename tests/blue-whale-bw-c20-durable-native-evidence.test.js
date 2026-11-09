'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { SPEC } = require('../lib/sensor-authority-dla/source-spec');
const { openSensorAuthorityRequestV10 } = require('../lib/sensor-authority-store-v10');
const {
  SUPPORTED_SCALES,
  createNativeQualificationFileFixture,
  runNativeQualificationEvidence
} = require('../tools/blue-whale/bw-c20-durable-admission/native-qualification-fixture');
const {
  exerciseObservationPreservation
} = require('../tools/blue-whale/bw-c20-durable-admission/native-file-cohorts');

describe('BW-C20 Durable Native Evidence & Fixture Qualification', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-evidence-test-'));
    fs.chmodSync(tmpRoot, 0o700);
  });

  afterEach(() => {
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('Real public native cohort scale 16: full path execution and verification', async () => {
    const scratch = path.join(tmpRoot, 'real-scale-16');
    const evidence = await runNativeQualificationEvidence({
      scratchRoot: scratch,
      scales: [16],
      terrariumId: 'terra'
    });

    expect(evidence).toBeDefined();
    expect(evidence.publicSummary).toBeDefined();
    expect(evidence.publicSummary.scalesEvaluated).toEqual([16]);

    const scale16 = evidence.publicSummary.scaleEvidence[0];
    expect(scale16.scale).toBe(16);
    expect(scale16.success).toBe(true);

    // Verify all workflow checkpoints ran to completion
    expect(scale16.workflows.ingest.status).toBe('PASSED');
    expect(scale16.workflows.ingest.checkpointsCount).toBeGreaterThan(0);
    expect(scale16.workflows.assignment.status).toBe('PASSED');
    expect(scale16.workflows.assignment.checkpointsCount).toBeGreaterThan(0);
    expect(scale16.workflows.concurrency.status).toBe('PASSED');
    expect(scale16.workflows.concurrency.processesSpawned).toBe(2);
    expect(scale16.workflows.sigkill.status).toBe('PASSED');
    expect(scale16.workflows.sigkill.signal).toBe('SIGKILL');
    expect(scale16.workflows.incompatibility.incompatibilityProven).toBe(true);
    expect(scale16.workflows.negativeCuts.status).toBe('PASSED');
    expect(scale16.workflows.fileCohorts.functionalSuccess).toBe(true);
    expect(scale16.workflows.fileCohorts.admissionDispositions).toEqual({
      N: 'BLOCKED',
      T: 'BLOCKED',
      R: 'BLOCKED'
    });
  }, 15000);

  test('Arbitrary terrariumId forest-1: full native public evidence and no fallback', async () => {
    const scratch = path.join(tmpRoot, 'real-forest-1');
    const evidence = await runNativeQualificationEvidence({
      scratchRoot: scratch,
      scales: [16],
      terrariumId: 'forest-1'
    });

    expect(evidence).toBeDefined();
    expect(evidence.publicSummary).toBeDefined();
    expect(evidence.publicSummary.scalesEvaluated).toEqual([16]);

    const scale16 = evidence.publicSummary.scaleEvidence[0];
    expect(scale16.scale).toBe(16);
    expect(scale16.success).toBe(true);
    expect(scale16.workflows.ingest.status).toBe('PASSED');
    expect(scale16.workflows.assignment.status).toBe('PASSED');
    expect(scale16.workflows.concurrency.status).toBe('PASSED');
    expect(scale16.workflows.sigkill.status).toBe('PASSED');

    // Verify the authority database for forest-1 has explicit forest-1 records and no fallback to terra
    const authorityDbPath = path.join(scratch, 'scale-16', 'authority', 'sensor-authority.db');
    expect(fs.existsSync(authorityDbPath)).toBe(true);
    const db = openSensorAuthorityRequestV10({ dbPath: authorityDbPath, Database, fs });
    try {
      const producer = db.prepare('SELECT terrarium_id FROM sensor_producers WHERE producer_id=?').get('producer-a');
      expect(producer.terrarium_id).toBe('forest-1');

      const anyTerra = db.prepare("SELECT count(*) as c FROM sensor_producers WHERE terrarium_id='terra'").get().c;
      expect(anyTerra).toBe(0);

      const eventsCount = db.prepare("SELECT count(*) as c FROM sensor_events WHERE terrarium_id='forest-1'").get().c;
      expect(eventsCount).toBeGreaterThan(0);

      const terraEvents = db.prepare("SELECT count(*) as c FROM sensor_events WHERE terrarium_id='terra'").get().c;
      expect(terraEvents).toBe(0);
    } finally {
      db.close();
    }
  }, 15000);

  test('Positive lstat: existing empty root and foreign marker preserved, symlink ancestry rejected', () => {
    // 1. Existing empty root is rejected and foreign marker is preserved
    const existingEmpty = path.join(tmpRoot, 'existing-empty-root');
    fs.mkdirSync(existingEmpty, { mode: 0o700 });
    const foreignMarker = path.join(tmpRoot, 'foreign-marker.txt');
    fs.writeFileSync(foreignMarker, 'foreign-marker-payload', { mode: 0o600 });

    expect(() => {
      createNativeQualificationFileFixture({
        root: existingEmpty,
        scale: 16
      });
    }).toThrow(/Fresh exclusive allocation required/i);

    // Foreign marker and empty directory must be preserved (not deleted)
    expect(fs.existsSync(foreignMarker)).toBe(true);
    expect(fs.readFileSync(foreignMarker, 'utf8')).toBe('foreign-marker-payload');
    expect(fs.existsSync(existingEmpty)).toBe(true);

    // 2. Existing non-empty root is rejected
    const existingNonEmpty = path.join(tmpRoot, 'existing-non-empty');
    fs.mkdirSync(existingNonEmpty, { mode: 0o700 });
    fs.writeFileSync(path.join(existingNonEmpty, 'child.txt'), 'child', { mode: 0o600 });
    expect(() => {
      createNativeQualificationFileFixture({
        root: existingNonEmpty,
        scale: 16
      });
    }).toThrow(/Fresh exclusive allocation required/i);

    // 3. Symlink root is rejected
    const targetDir = path.join(tmpRoot, 'symlink-target');
    fs.mkdirSync(targetDir, { mode: 0o700 });
    const symlinkRoot = path.join(tmpRoot, 'symlink-root');
    fs.symlinkSync(targetDir, symlinkRoot);

    expect(() => {
      createNativeQualificationFileFixture({
        root: symlinkRoot,
        scale: 16
      });
    }).toThrow(/Fresh exclusive allocation required/i);

    // 4. Ancestor symlink adoption is rejected
    const parentSymlink = path.join(tmpRoot, 'parent-symlink');
    fs.symlinkSync(targetDir, parentSymlink);
    const childUnderSymlink = path.join(parentSymlink, 'child-root');

    expect(() => {
      createNativeQualificationFileFixture({
        root: childUnderSymlink,
        scale: 16
      });
    }).toThrow(/parent directory cannot be a symlink/i);
  }, 15000);

  test('Observation rewrite: exact byte preservation of preceding, unrelated, blank, malformed, and invalid UTF-8 bytes', async () => {
    const filesDir = path.join(tmpRoot, 'obs-exact-test');
    const fixture = createNativeQualificationFileFixture({
      root: filesDir,
      scale: 16,
      terrariumId: 'terra'
    });

    try {
      const result = await exerciseObservationPreservation({
        roots: fixture.roots,
        terrariumId: 'terra'
      });

      expect(result.functionalExercise).toBe('PASSED');
      expect(result.admissionDisposition).toBe('BLOCKED');
      expect(result.verifiedAssertions.appendPrefixExactMatch).toBe(true);
      expect(result.verifiedAssertions.rewriteExactByteMatch).toBe(true);
    } finally {
      fixture.cleanup();
    }
  }, 15000);

  test('Sanitizer: public summary reflects actual known status and contains no private paths, credentials, or raw records', async () => {
    const scratch = path.join(tmpRoot, 'sanitizer-test');
    const evidence = await runNativeQualificationEvidence({
      scratchRoot: scratch,
      scales: [16],
      terrariumId: 'terra'
    });

    // 1. Public summary reflects actual known statuses without slash mangling
    expect(evidence.publicSummary.disposition.positiveAdmittedCut).toBe('UNMET/HELD');
    expect(evidence.publicSummary.disposition.rootA).toBe('BLOCKED');
    expect(evidence.publicSummary.disposition.negativeBlockedCut).toBe('ENFORCED');
    expect(evidence.publicSummary.scaleEvidence[0].workflows.ingest.status).toBe('PASSED');
    expect(evidence.publicSummary.scaleEvidence[0].workflows.fileCohorts.admissionDispositions.N).toBe('BLOCKED');
    expect(evidence.publicSummary.scaleEvidence[0].workflows.fileCohorts.admissionDispositions.T).toBe('BLOCKED');
    expect(evidence.publicSummary.scaleEvidence[0].workflows.fileCohorts.admissionDispositions.R).toBe('BLOCKED');

    const publicJson = JSON.stringify(evidence.publicSummary);

    // 2. No absolute filesystem paths
    expect(publicJson).not.toContain(tmpRoot);
    expect(publicJson).not.toMatch(/\/home\/[a-zA-Z0-9_-]+/);
    expect(publicJson).not.toMatch(/\/tmp\/[a-zA-Z0-9_-]+/);
    expect(publicJson).not.toContain('.db');
    expect(publicJson).not.toContain('.jsonl');

    // 3. No credentials or secrets
    expect(publicJson).not.toContain('cred-canary');
    expect(publicJson).not.toContain('SECRET_CANARY');
    expect(publicJson).not.toContain('GAIA_SYNTHETIC');

    // 4. No raw care / sensor line payloads
    expect(publicJson).not.toContain('calibrated_value');
    expect(publicJson).not.toContain('source_value');
    expect(publicJson).not.toContain('resident_sighted');
  }, 15000);

  test('Model counts derive directly from SPEC: 47 total, 34 active, 7 blocked, 6 dropped', async () => {
    const scratch = path.join(tmpRoot, 'model-counts-test');
    const evidence = await runNativeQualificationEvidence({
      scratchRoot: scratch,
      scales: [16],
      terrariumId: 'terra'
    });

    const matrix = evidence.publicSummary.supportedModelMatrix;

    // Derived directly from SPEC.tables
    const allTables = Object.keys(SPEC.tables);
    expect(matrix.total).toBe(allTables.length);
    expect(matrix.total).toBe(47);

    const migrationTables = allTables.filter(t => t.startsWith('sensor_migration_'));
    expect(matrix.blocked).toBe(migrationTables.length);
    expect(matrix.blocked).toBe(7);

    const droppedTables = allTables.filter(t => SPEC.tables[t].action === 'drop');
    expect(matrix.dropped).toBe(droppedTables.length);
    expect(matrix.dropped).toBe(6);

    const activeTables = allTables.filter(t => SPEC.tables[t].action === 'include' && !t.startsWith('sensor_migration_'));
    expect(matrix.active).toBe(activeTables.length);
    expect(matrix.active).toBe(34);
  }, 15000);

  test('Native positive admitted cut remains UNMET/HELD', async () => {
    const scratch = path.join(tmpRoot, 'disposition-test');
    const evidence = await runNativeQualificationEvidence({
      scratchRoot: scratch,
      scales: [16],
      terrariumId: 'terra'
    });

    expect(evidence.publicSummary.disposition).toEqual({
      rootA: 'BLOCKED',
      positiveAdmittedCut: 'UNMET/HELD',
      negativeBlockedCut: 'ENFORCED'
    });

    const scaleDetails = evidence.publicSummary.scaleEvidence[0];
    expect(scaleDetails.disposition.positiveAdmittedCut).toBe('UNMET/HELD');
    expect(scaleDetails.disposition.rootA).toBe('BLOCKED');
    expect(scaleDetails.disposition.reason).toBe('PRISTINE_NATIVE_SCHEMA_FINGERPRINT_IMMUTABLE');
  }, 15000);

  test('createNativeQualificationFileFixture validates scales, modes, baseline authority, and profile', () => {
    // 1. Supported scales verification
    expect(SUPPORTED_SCALES.has(16)).toBe(true);
    expect(SUPPORTED_SCALES.has(128)).toBe(true);
    expect(SUPPORTED_SCALES.has(512)).toBe(true);
    expect(SUPPORTED_SCALES.has(2048)).toBe(true);

    const invalidRoot = path.join(tmpRoot, 'invalid-scale');
    expect(() => {
      createNativeQualificationFileFixture({
        root: invalidRoot,
        scale: 64
      });
    }).toThrow(RangeError);

    // 2. Valid fixture construction
    const validRoot = path.join(tmpRoot, 'valid-fixture');
    const fixture = createNativeQualificationFileFixture({
      root: validRoot,
      scale: 16,
      terrariumId: 'terra'
    });

    try {
      expect(fixture.roots.N).toBeDefined();
      expect(fixture.roots.T).toBeDefined();
      expect(fixture.roots.R).toBeDefined();

      // Check modes 0700 on directories
      for (const r of ['N', 'T', 'R']) {
        expect(fs.lstatSync(fixture.roots[r]).mode & 0o777).toBe(0o700);
      }

      // Check baseline authority
      const bFile = path.join(fixture.roots.N, 'terra', 'enclosure_baseline.json');
      expect(fs.existsSync(bFile)).toBe(true);
      expect(fs.lstatSync(bFile).mode & 0o777).toBe(0o600);
      const baseline = JSON.parse(fs.readFileSync(bFile, 'utf8'));
      expect(baseline.schema_version).toBe(2);
      expect(baseline.context_epoch).toBeDefined();
      expect(baseline.residents.some(r => r.id === 'resident-terra-1' && r.active === true)).toBe(true);
      expect(baseline.residents.some(r => r.id === 'resident-terra-archived' && r.active === false)).toBe(true);

      // Check archived profile in root R
      const pFile = path.join(fixture.roots.R, 'terra', 'resident-terra-archived.json');
      expect(fs.existsSync(pFile)).toBe(true);
      expect(fs.lstatSync(pFile).mode & 0o777).toBe(0o600);
      const profile = JSON.parse(fs.readFileSync(pFile, 'utf8'));
      expect(profile.resident_id).toBe('resident-terra-archived');
      expect(profile.revision).toBeDefined();
    } finally {
      fixture.cleanup();
    }
  }, 15000);
});
