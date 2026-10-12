'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { openSensorAuthorityRequestV10 } = require('../lib/sensor-authority-store-v10');
const { schemaFingerprint, expectedV10Fingerprint } = require('../lib/sensor-authority-schema-v10');
const {
  createPristineNativeDbFixture,
  validateCompleteSeed,
  testOpenerFingerprintIncompatibility,
  exerciseNativeIngestWorkflows,
  exerciseNativeAssignmentWorkflows,
  exerciseNativeProcessConcurrency,
  exerciseNativeProcessSigkill,
  exerciseNegativeCuts,
  runNativeQualification
} = require('../tools/blue-whale/bw-c20-durable-admission/native-qualification');
const {
  UnsupportedNativeSourceError,
  createNativeSourceContext,
  assertSourceContextEligible,
  bindCoordinatorSeam,
  getSupportedModelMatrix
} = require('../tools/blue-whale/bw-c20-durable-admission/native-source-support');
const {
  runAllFileCohorts
} = require('../tools/blue-whale/bw-c20-durable-admission/native-file-cohorts');
const {
  createMasterFixture
} = require('../tools/blue-whale/bw-c20-durable-admission/fixtures');
const {
  prepareCandidate,
  sealCandidate
} = require('../tools/blue-whale/bw-c20-durable-admission/coordinator');
const { createFileFixtureFactory } = require('../tools/blue-whale/bw-c20-durable-admission/file-fixtures');

describe('BW-C20 Durable Native Qualification', () => {
  let tmpRoot;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-native-qual-'));
    fs.chmodSync(tmpRoot, 0o700);
  });

  afterEach(() => {
    if (tmpRoot && fs.existsSync(tmpRoot)) {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('Known native file categories cannot qualify from path classification without a publisher witness', () => {
    for (const [root, category] of [['N', 'care'], ['N', 'obs'], ['R', 'profile'], ['T', 'media']]) {
      const sourceContext = createNativeSourceContext({ root, category, nature: 'file-native' });
      try {
        assertSourceContextEligible({ sourceContext, cutOrdinal: 2 });
        throw new Error('Native file category was admitted without a version witness');
      } catch (error) {
        expect(error).toBeInstanceOf(UnsupportedNativeSourceError);
        expect(error.root).toBe(root);
        expect(error.reason).toBe('NATIVE_FILE_WITNESS_NOT_IMPLEMENTED');
      }
    }
  });

  test('Pristine Native DB: created with modes 0700/0600, opened via unchanged openSensorAuthorityRequestV10, full validation passes', () => {
    const scratch = path.join(tmpRoot, 'pristine-db');
    const fixture = createPristineNativeDbFixture({ scratchRoot: scratch, scale: 16 });

    try {
      // 1. Filesystem modes check
      const dirStat = fs.lstatSync(scratch);
      expect(dirStat.mode & 0o777).toBe(0o700);
      const dbStat = fs.lstatSync(fixture.dbPath);
      expect(dbStat.mode & 0o777).toBe(0o600);

      // 2. Unchanged V10 request pragmas and fingerprint
      const db = fixture.db;
      expect(db.pragma('user_version', { simple: true })).toBe(10);
      expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
      expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
      expect(db.pragma('synchronous', { simple: true })).toBe(2);
      expect(schemaFingerprint(db)).toEqual(expectedV10Fingerprint());

      // 3. Complete seed validation
      validateCompleteSeed(db);
      expect(fixture.seedRows).toBeGreaterThan(20);

      // 4. Source context bound to db and realpath
      expect(fixture.sourceContext.nature).toBe('pristine-native');
      expect(fixture.sourceContext.root).toBe('A');
      expect(fixture.sourceContext.realDbPath).toBe(fs.realpathSync(fixture.dbPath));

      // 5. Reopen durability and modes
      const reopened = fixture.reopen();
      expect(reopened.pragma('user_version', { simple: true })).toBe(10);
      expect(schemaFingerprint(reopened)).toEqual(expectedV10Fingerprint());
    } finally {
      fixture.close();
    }
  });

  test('True recorder-vs-native opener fingerprint incompatibility: installing recorder breaks openSensorAuthorityRequestV10', () => {
    const scratch = path.join(tmpRoot, 'fingerprint-incompat');
    const result = testOpenerFingerprintIncompatibility({ scratchRoot: scratch });
    expect(result.incompatibilityProven).toBe(true);
    expect(result.recorderTablesCount).toBeGreaterThan(0);
  });

  test('Sensor Authority Ingest Workflows: admitIngest->ingest, gap marker, exact replay, conflict, draining and hold', async () => {
    const scratch = path.join(tmpRoot, 'ingest-workflows');
    const fixture = createPristineNativeDbFixture({ scratchRoot: scratch, scale: 16 });

    try {
      const res = await exerciseNativeIngestWorkflows({
        dbPath: fixture.dbPath,
        scale: 16,
        terrariumId: 'terra'
      });
      expect(res.status).toBe('PASSED');
      expect(res.executed).toContain('admit-ingest');
      expect(res.executed).toContain('gap-marker-ingest');
      expect(res.executed).toContain('exact-replay');
      expect(res.executed).toContain('conflict-reject');
      expect(res.executed).toContain('draining-accepts-preadmitted');
      expect(res.executed).toContain('draining-rejects-new');
      expect(res.executed).toContain('hold-refuses-until-drained');
      expect(res.executed).toContain('heartbeat');
      expect(res.executed).toContain('release-maintenance');
    } finally {
      fixture.close();
    }
  });

  test('Sensor Assignment Transitions: logical assign with staged series, cancel cleanup, machine fetch/ack/receipt HMAC', async () => {
    const scratch = path.join(tmpRoot, 'assignment-workflows');
    const fixture = createPristineNativeDbFixture({ scratchRoot: scratch, scale: 16 });

    try {
      const res = await exerciseNativeAssignmentWorkflows({
        dbFixture: fixture,
        terrariumId: 'terra'
      });
      expect(res.status).toBe('PASSED');
      expect(res.executed).toContain('logical-assign-pre-state');
      expect(res.executed).toContain('requested-cancel-post-state');
      expect(res.executed).toContain('premature-commit-reject');
      expect(res.executed).toContain('fetch-publication');
      expect(res.executed).toContain('cancel-after-publish-reject');
      expect(res.executed).toContain('machine-acknowledge-hmac');
      expect(res.executed).toContain('insufficient-watermark-reject');
      expect(res.executed).toContain('machine-receipt-commit-hmac');
      expect(res.executed).toContain('state-events-triggers-verified');
      expect(res.executed).toContain('reopen-durability-verified');
    } finally {
      fixture.close();
    }
  });

  test('Separate-process native publisher concurrency & SIGKILL process interruption', async () => {
    const scratch = path.join(tmpRoot, 'process-tests');
    const fixture = createPristineNativeDbFixture({ scratchRoot: scratch, scale: 16 });

    try {
      // 1. Two separate native processes ingest distinct events concurrently
      const concRes = await exerciseNativeProcessConcurrency({
        dbPath: fixture.dbPath,
        scale: 16
      });
      expect(concRes.status).toBe('PASSED');
      expect(concRes.processesSpawned).toBe(2);
      expect(concRes.bothAdmittedBeforeRelease).toBe(true);
      expect(concRes.committedSequences.length).toBe(2);

      // 2. Process killed by SIGKILL immediately after commit retains data on disk
      const sigRes = exerciseNativeProcessSigkill({
        dbPath: fixture.dbPath,
        scale: 16
      });
      expect(sigRes.status).toBe('PASSED');
      expect(sigRes.signal).toBe('SIGKILL');
      expect(sigRes.writer).toBe('sensor-authority-service.ingest');

      // 3. Native cut remains BLOCKED after process interruption
      expect(() => {
        assertSourceContextEligible({
          sourceContext: fixture.sourceContext,
          cutOrdinal: 1,
          writerId: 'sensor-authority'
        });
      }).toThrow(UnsupportedNativeSourceError);
    } finally {
      fixture.close();
    }
  });

  test('File Cohorts: weights record/preferences/targets, lengths, profile put/delete, continuity, registry, observation byte preservation', async () => {
    const filesDir = path.join(tmpRoot, 'file-cohorts');
    const fileFixture = createFileFixtureFactory({
      root: filesDir,
      scale: 16,
      terrariumIds: ['terra']
    });

    const tid = 'terra';
    const bFile = path.join(fileFixture.roots.N, tid, 'enclosure_baseline.json');
    const baseline = JSON.parse(fs.readFileSync(bFile, 'utf8'));
    baseline.residents = [
      { id: `resident-${tid}-1`, active: true },
      { id: `resident-${tid}-archived`, active: false, arrival_date: '2019-01-01', departure_date: '2019-12-31', archive_reason: 'other' }
    ];
    const { contextEpoch } = require('../lib/occupancy-authority');
    baseline.context_epoch = contextEpoch(baseline);
    fileFixture.baselinePersistence({
      jsonFile: bFile,
      markdownFile: path.join(fileFixture.roots.N, tid, 'enclosure_baseline.txt'),
      baseline,
      markdown: `Baseline qualification markdown ${JSON.stringify(baseline)}\n`
    });

    // Seed archived profile in roots.R
    const { makeProfile } = require('../lib/resident-profile-schema');
    const profFile = path.join(fileFixture.roots.R, tid, `resident-${tid}-archived.json`);
    fs.mkdirSync(path.dirname(profFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(profFile, JSON.stringify(makeProfile({
      terrariumId: tid,
      residentId: `resident-${tid}-archived`,
      story: 'Initial archived story',
      highlights: []
    })), { mode: 0o600 });

    const results = await runAllFileCohorts({
      roots: fileFixture.roots,
      terrariumId: tid
    });

    expect(results.functionalSuccess).toBe(true);
    expect(results.cohorts.weights.functionalExercise).toBe('PASSED');
    expect(results.cohorts.weights.admissionDisposition).toBe('BLOCKED');
    expect(results.cohorts.lengths.functionalExercise).toBe('PASSED');
    expect(results.cohorts.lengths.targetDisposition).toBe('BLOCKED');
    expect(results.cohorts.lengths.admissionDisposition).toBe('BLOCKED');
    expect(results.cohorts.profile.functionalExercise).toBe('PASSED');
    expect(results.cohorts.profile.admissionDisposition).toBe('BLOCKED');
    expect(results.cohorts.continuity.functionalExercise).toBe('PASSED');
    expect(results.cohorts.continuity.admissionDisposition).toBe('BLOCKED');
    expect(results.cohorts.registryAndBaseline.functionalExercise).toBe('PASSED');
    expect(results.cohorts.registryAndBaseline.admissionDisposition).toBe('BLOCKED');
    expect(results.cohorts.observation.functionalExercise).toBe('PASSED');
    expect(results.cohorts.observation.admissionDisposition).toBe('BLOCKED');

    // Verify all missing contracts are explicitly documented as BLOCKED
    expect(results.admissionDispositions).toEqual({ N: 'BLOCKED', T: 'BLOCKED', R: 'BLOCKED' });
    expect(results.missingContractsBlocked.some(c => c.workflow === 'care-partial-append-uncertainty')).toBe(true);
    expect(results.missingContractsBlocked.some(c => c.workflow === 'pending-continuity-reservations')).toBe(true);
    expect(results.missingContractsBlocked.some(c => c.workflow === 'baseline-regeneration-marker')).toBe(true);
    expect(results.missingContractsBlocked.some(c => c.workflow === 'lengths-target')).toBe(true);
    expect(results.missingContractsBlocked.some(c => c.workflow === 'unsupported-categories-nonfsync')).toBe(true);
  });

  test('Supported-model matrix: exactly 47 rows referenced from spec (34 active, 7 blocked, 6 dropped)', () => {
    const matrix = getSupportedModelMatrix();
    expect(matrix.total).toBe(47);
    expect(matrix.active).toBe(34);
    expect(matrix.blocked).toBe(7);
    expect(matrix.dropped).toBe(6);

    // Verify historical migration tables are blocked
    const migrationRows = matrix.rows.filter(r => r.tableName.startsWith('sensor_migration_'));
    expect(migrationRows.length).toBe(7);
    expect(migrationRows.every(r => r.status === 'blocked')).toBe(true);

    // Verify dropped tables
    const droppedRows = matrix.rows.filter(r => r.action === 'drop');
    expect(droppedRows.length).toBe(6);
    expect(droppedRows.every(r => r.status === 'dropped')).toBe(true);

    // Verify active tables
    const activeRows = matrix.rows.filter(r => r.status === 'active');
    expect(activeRows.length).toBe(34);
  });

  test('Negative cuts: pristine native DB, borrowed recorder binding mismatch, forged context, and unsupported file categories BLOCKED', () => {
    const scratch = path.join(tmpRoot, 'negative-cuts');
    const fixture = createPristineNativeDbFixture({ scratchRoot: scratch, scale: 16 });

    try {
      const res = exerciseNegativeCuts({
        dbFixture: fixture,
        roots: { N: scratch, T: scratch, R: scratch }
      });
      expect(res.status).toBe('PASSED');
      expect(res.executed).toContain('pristine-db-blocked');
      expect(res.executed).toContain('borrowed-recorder-mismatch-blocked');
      expect(res.executed).toContain('forged-context-blocked');
      expect(res.executed).toContain('reopen-blocked');
      expect(res.executed).toContain('category-nonfsync-blocked');
      expect(res.executed).toContain('category-external-blocked');
      expect(res.executed).toContain('category-unclassified-blocked');
      expect(res.executed).toContain('category-safe-unclassified-blocked');
    } finally {
      fixture.close();
    }
  });

  test('Coordinator seam: real native dbFixture + sourceContext rejected before cursor/barrier/oracle/seal/transport/publication', async () => {
    const scratch = path.join(tmpRoot, 'coordinator-seam-test');
    fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });

    const nativeFixture = createPristineNativeDbFixture({
      scratchRoot: path.join(scratch, 'native-auth'),
      scale: 16
    });

    const masterFixture = createMasterFixture({
      root: path.join(scratch, 'master'),
      scale: 16
    });
    await masterFixture.seedAllFixtureEntities();

    const seam = { prepareCandidate, sealCandidate };

    // 1. Attempting candidate with pristine native DB sourceContext
    expect(() => {
      seam.prepareCandidate({
        fixtureBinding: masterFixture.fixtureBinding,
        parentPublication: null,
        dbRecorder: masterFixture.dbFixture.recorder,
        filePublisher: masterFixture.filePublisher,
        sourceContext: nativeFixture.sourceContext
      });
    }).toThrow(UnsupportedNativeSourceError);

    try {
      seam.prepareCandidate({
        fixtureBinding: masterFixture.fixtureBinding,
        parentPublication: null,
        dbRecorder: masterFixture.dbFixture.recorder,
        filePublisher: masterFixture.filePublisher,
        sourceContext: nativeFixture.sourceContext
      });
    } catch (err) {
      expect(err).toBeInstanceOf(UnsupportedNativeSourceError);
      expect(err.root).toBe('A');
      expect(err.disposition).toBe('BLOCKED');
      // Borrowed recorder DB (master) does not match source context DB (native)
      expect(err.reason).toBe('BORROWED_RECORDER_BINDING_MISMATCH');
    }

    // 2. Even if someone passes native DB directly as recorder (which lacks recorder interface)
    expect(() => {
      seam.prepareCandidate({
        fixtureBinding: masterFixture.fixtureBinding,
        parentPublication: null,
        dbRecorder: nativeFixture.db,
        filePublisher: masterFixture.filePublisher,
        sourceContext: nativeFixture.sourceContext
      });
    }).toThrow(UnsupportedNativeSourceError);

    // 3. Forged sourceContext rejected
    const forgedContext = { ...nativeFixture.sourceContext, nature: 'forged' };
    expect(() => {
      seam.prepareCandidate({
        fixtureBinding: masterFixture.fixtureBinding,
        parentPublication: null,
        dbRecorder: masterFixture.dbFixture.recorder,
        filePublisher: masterFixture.filePublisher,
        sourceContext: forgedContext
      });
    }).toThrow(UnsupportedNativeSourceError);

    try {
      seam.prepareCandidate({
        fixtureBinding: masterFixture.fixtureBinding,
        parentPublication: null,
        dbRecorder: masterFixture.dbFixture.recorder,
        filePublisher: masterFixture.filePublisher,
        sourceContext: forgedContext
      });
    } catch (err) {
      expect(err).toBeInstanceOf(UnsupportedNativeSourceError);
      expect(err.reason).toBe('FORGED_SOURCE_CONTEXT');
    }

    // 4. Unsupported file categories rejected through seam
    for (const cat of ['nonfsync', 'external', 'unclassified']) {
      const fileCtx = createNativeSourceContext({
        root: 'N',
        category: cat,
        nature: 'unsupported-file',
        roots: masterFixture.roots
      });
      expect(() => {
        seam.prepareCandidate({
          fixtureBinding: masterFixture.fixtureBinding,
          parentPublication: null,
          dbRecorder: masterFixture.dbFixture.recorder,
          filePublisher: masterFixture.filePublisher,
          sourceContext: fileCtx
        });
      }).toThrow(UnsupportedNativeSourceError);
    }

    // 5. Verify standard generated recorder flow without sourceContext remains intact
    const standardCand = seam.prepareCandidate({
      fixtureBinding: masterFixture.fixtureBinding,
      parentPublication: null,
      dbRecorder: masterFixture.dbFixture.recorder,
      filePublisher: masterFixture.filePublisher
    });
    expect(standardCand.candidateId).toBeDefined();

    nativeFixture.close();
    masterFixture.close();
  });

  test('Overall runNativeQualification: executes full suite, validates counts from real execution results', async () => {
    const scratch = path.join(tmpRoot, 'full-qualification');
    fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });

    const filesDir = path.join(scratch, 'files');
    const fileFixture = createFileFixtureFactory({
      root: filesDir,
      scale: 16,
      terrariumIds: ['terra']
    });

    const tid = 'terra';
    const bFile = path.join(fileFixture.roots.N, tid, 'enclosure_baseline.json');
    const baseline = JSON.parse(fs.readFileSync(bFile, 'utf8'));
    baseline.residents = [
      { id: `resident-${tid}-1`, active: true },
      { id: `resident-${tid}-archived`, active: false, arrival_date: '2019-01-01', departure_date: '2019-12-31', archive_reason: 'other' }
    ];
    const { contextEpoch } = require('../lib/occupancy-authority');
    baseline.context_epoch = contextEpoch(baseline);
    fileFixture.baselinePersistence({
      jsonFile: bFile,
      markdownFile: path.join(fileFixture.roots.N, tid, 'enclosure_baseline.txt'),
      baseline,
      markdown: `Baseline qualification markdown ${JSON.stringify(baseline)}\n`
    });

    const { makeProfile } = require('../lib/resident-profile-schema');
    const profFile = path.join(fileFixture.roots.R, tid, `resident-${tid}-archived.json`);
    fs.mkdirSync(path.dirname(profFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(profFile, JSON.stringify(makeProfile({
      terrariumId: tid,
      residentId: `resident-${tid}-archived`,
      story: 'Initial archived story',
      highlights: []
    })), { mode: 0o600 });

    const summary = await runNativeQualification({
      scratchRoot: scratch,
      scale: 16,
      roots: fileFixture.roots,
      terrariumId: tid
    });

    expect(summary.success).toBe(true);
    expect(summary.workflows.ingest.status).toBe('PASSED');
    expect(summary.workflows.assignment.status).toBe('PASSED');
    expect(summary.workflows.concurrency.status).toBe('PASSED');
    expect(summary.workflows.sigkill.status).toBe('PASSED');
    expect(summary.workflows.incompatibility.incompatibilityProven).toBe(true);
    expect(summary.workflows.negativeCuts.status).toBe('PASSED');
    expect(summary.workflows.fileCohorts.functionalSuccess).toBe(true);
    expect(summary.disposition).toEqual({
      rootA: 'BLOCKED',
      reason: 'PRISTINE_NATIVE_SCHEMA_FINGERPRINT_IMMUTABLE',
      positiveAdmittedCut: 'UNMET/HELD',
      negativeBlockedCut: 'ENFORCED'
    });
    expect(summary.supportedModelMatrix).toEqual({
      total: 47,
      active: 34,
      blocked: 7,
      dropped: 6
    });
  });
});
