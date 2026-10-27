'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { spawnSync } = require('child_process');

const { createKeeperContinuityService } = require('../lib/services/keeper-continuity');
const { createSensorAuthorityService } = require('../lib/services/sensor-authority');
const { createBackupRecoveryService } = require('../lib/services/backup-recovery');
const { computeConfirmationHash } = require('../lib/backup-recovery/materialize');
const { openDla } = require('../lib/sensor-authority-dla');
const { createApplyContextFactory, main: operatorMain } = require('../scripts/blue-whale-backup');
const { stageApplicationRecoveryDataset } = require('../lib/backup-recovery/capture');

const { createSourceWorkspace, createTemporarySourceSession } = require('../lib/source-lease');
const { V7_SCHEMA } = require('../lib/sensor-authority-schema');
const { migrateV7ToV8 } = require('../lib/sensor-authority-schema-v8');
const { migrateV8ToV9 } = require('../lib/sensor-authority-schema-v9');
const { migrateV9ToV10 } = require('../scripts/sensor-authority-v10-offline-migration');
const { makeProfile } = require('../lib/resident-profile-schema');
const { hashSensorPayload } = require('../lib/sensor-authority-canonical');
const { contextEpoch } = require('../lib/occupancy-authority');

const NATIVE_ENGINE_DIR = process.env.BW_C20_TEST_ENGINE_DIR;
const IS_NATIVE = Boolean(NATIVE_ENGINE_DIR);
const REAL_RESTIC = IS_NATIVE ? path.join(NATIVE_ENGINE_DIR, 'restic') : null;

const VALID_JPEG_BASE64 = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDi6KKK+ZP3E//Z';
const validJpeg = Buffer.from(VALID_JPEG_BASE64, 'base64');
const hash = v => crypto.createHash('sha256').update(v).digest('hex');

function setupSensorAuthorityV10Db(dbPath) {
  const dir = path.dirname(dbPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const db = new Database(dbPath);
  db.transaction(() => {
    db.exec(V7_SCHEMA);
    db.pragma('user_version = 7');
    db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('p-1', 'node-1', 'terra-1', 'temp', 1);
    db.prepare('INSERT INTO sensor_node_credentials VALUES (?,?,?,?,?)').run('cred-1', 'node-1', 'active', 1, null);
    const cfg = Buffer.from('{"channel":0,"terrarium":"terra-1","label":"temp"}');
    const cal = Buffer.from('{"temp_offset_c":0,"humidity_offset_pct":0}');
    db.prepare('INSERT INTO sensor_config_revisions VALUES (?,?,?,?,?,?)').run('c-1', 'terra-1', 'temp', cfg.toString(), hash(cfg), 1);
    db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)').run('ca-1', 'terra-1', 'temp', cal.toString(), hash(cal), 1);
    db.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)').run('p-1', 'g-1', 'terra-1', 'temp', 1, 'active', 'capture', 1);
    db.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)').run('p-1', 'g-1', 'c-1', 'ca-1', 1);
    db.prepare('INSERT INTO sensor_provisioning_acknowledgments VALUES (?,?,?,?,?,?,?,?,?)').run('p-1', 'g-1', 'node-1', 'terra-1', 'temp', 1, 'c-1', 'ca-1', 1);
    const readingPayload = {
      event_type: 'reading', producer_id: 'p-1', generation_id: 'g-1', sequence: 1, terrarium_id: 'terra-1', label: 'temp',
      config_revision_id: 'c-1', calibration_revision_id: 'ca-1', observed_at_utc: '2026-10-16T12:00:00.000Z',
      original_timestamp: '2026-10-16T12:00:00', source_timezone: 'Etc/UTC', raw_value: 24.5, raw_unit: 'C',
      calibrated_value: 24.5, calibrated_unit: 'C'
    };
    db.prepare('INSERT INTO sensor_events (producer_id,generation_id,sequence,payload_hash,event_type,terrarium_id,label,config_revision_id,calibration_revision_id,observed_at_utc,original_timestamp,source_timezone,received_at_utc,raw_value,raw_unit,calibrated_value,calibrated_unit) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
      'p-1', 'g-1', 1, hashSensorPayload(readingPayload), 'reading', 'terra-1', 'temp', 'c-1', 'ca-1', '2026-10-16T12:00:00.000Z', '2026-10-16T12:00:00', 'Etc/UTC', '2026-10-16T12:00:01.000Z', 24.5, 'C', 24.5, 'C'
    );
  })();
  migrateV7ToV8(db);
  migrateV8ToV9(db);
  migrateV9ToV10(db);
  db.close();
  fs.chmodSync(dbPath, 0o600);
}

function setupTestInstallation(baseDir) {
  fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });

  const workspaceDir = path.join(baseDir, 'workspace');
  const workspace = createSourceWorkspace({ workspaceDir });
  const roots = workspace.roots;

  const sessionDir = path.join(baseDir, 'temporary-session');
  const session = createTemporarySourceSession({
    sessionDir,
    roots,
    namedWriters: { node: { executable: 'node' } },
    ownedWorkspace: workspace
  });

  const dbPath = path.join(roots.A, 'sensor-authority.sqlite');
  setupSensorAuthorityV10Db(dbPath);

  const registry = {
    default_terrarium: 'terra-1',
    terrariums: [{
      id: 'terra-1',
      name: 'Terrarium One',
      has_camera: true,
      has_sensors: true,
      role: 'primary',
      camera_prefix: 'cam-1_'
    }]
  };
  fs.writeFileSync(path.join(roots.N, 'terrariums.json'), `${JSON.stringify(registry, null, 2)}\n`, { mode: 0o600 });

  const terraDir = path.join(roots.N, 'terra-1');
  fs.mkdirSync(terraDir, { mode: 0o700 });

  const baseline = {
    schema_version: 2,
    terrarium_id: 'terra-1',
    bioactive: true,
    plants: [],
    equipment: [],
    installation_timezone: 'Etc/UTC',
    provenance: { source: 'seed' },
    residents: [{ id: 'resident-1', active: false }],
    primary_resident_id: null,
    periods: [{
      resident_id: 'resident-1',
      start_at: '2026-01-01T00:00:00.000Z',
      end_at: '2026-11-01T00:00:00.000Z',
      arrival_date: '2026-01-01',
      departure_date: '2026-10-31',
      archive_reason: 'rehomed',
      recognition_namespace: 'rec-resident-1'
    }]
  };
  baseline.context_epoch = contextEpoch(baseline);
  fs.writeFileSync(path.join(terraDir, 'enclosure_baseline.json'), `${JSON.stringify(baseline, null, 2)}\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(terraDir, 'enclosure_baseline.txt'), '# Terrarium One Baseline\n', { mode: 0o600 });

  const obsDir = path.join(terraDir, 'observations');
  fs.mkdirSync(obsDir, { mode: 0o700 });
  fs.writeFileSync(path.join(obsDir, '2026-10-16-observations.jsonl'), '{"resident_sighted":true,"resident_confirmed":true,"reading_c":25.2}\n', { mode: 0o600 });

  const careDir = path.join(terraDir, 'care');
  fs.mkdirSync(careDir, { mode: 0o700 });
  const weightEvent = {
    version: 2,
    type: 'resident_weight',
    record_id: '11111111-1111-4111-8111-111111111111',
    corrects: null,
    terrarium_id: 'terra-1',
    resident_id: 'resident-1',
    context_epoch: 'a'.repeat(64),
    request_hash: 'b'.repeat(64),
    source_value: '45.20',
    source_unit: 'g',
    grams: '45.2',
    measured_date: '2026-10-16',
    entered_at: '2026-10-16T12:00:00.000Z',
    note: 'Routine weigh-in',
    actor: { kind: 'keeper', label: 'Keeper' }
  };
  fs.writeFileSync(path.join(careDir, 'resident-weights.jsonl'), `${JSON.stringify(weightEvent)}\n`, { mode: 0o600 });

  const photosDir = path.join(terraDir, 'photos');
  fs.mkdirSync(photosDir, { mode: 0o700 });
  fs.writeFileSync(path.join(photosDir, 'resident-photo.jpg'), validJpeg, { mode: 0o600 });

  const continuityDir = path.join(roots.N, 'keeper-continuity');
  fs.mkdirSync(continuityDir, { mode: 0o700 });
  const continuityDoc = {
    format: 'terrarium-tracker-keeper-continuity',
    version: 1,
    events: [{
      event_id: '11111111-1111-4111-8111-111111111111',
      timestamp: '2026-10-16T12:00:00.000Z',
      transition: 'owner_promoted',
      actor_label: 'admin-1',
      subject_label: 'keeper-1'
    }]
  };
  fs.writeFileSync(path.join(continuityDir, 'events.json'), `${JSON.stringify(continuityDoc, null, 2)}\n`, { mode: 0o600 });

  const rTerraDir = path.join(roots.R, 'terra-1');
  fs.mkdirSync(rTerraDir, { mode: 0o700 });
  const profile = makeProfile({ terrariumId: 'terra-1', residentId: 'resident-1', story: 'Gecko profile', highlights: [] });
  fs.writeFileSync(path.join(rTerraDir, 'resident-1.json'), `${JSON.stringify(profile, null, 2)}\n`, { mode: 0o600 });

  const camDir = path.join(roots.T, 'cam-1', '2026', '10', '16');
  fs.mkdirSync(camDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(camDir, 'cam-1_20261016120000.jpg'), validJpeg, { mode: 0o600 });

  const repoBase = path.join(baseDir, 'repositories');
  const appRepoDir = path.join(repoBase, 'app');
  const mediaRepoDir = path.join(repoBase, 'media');
  fs.mkdirSync(appRepoDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(mediaRepoDir, { recursive: true, mode: 0o700 });

  const passwordFile = path.join(baseDir, 'repo-password.txt');
  fs.writeFileSync(passwordFile, 'test-secure-restic-password-12345\n', { mode: 0o600 });

  const scratchDir = path.join(baseDir, 'scratch');
  fs.mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
  const destDir = path.join(baseDir, 'dest');
  fs.mkdirSync(destDir, { mode: 0o700 });

  return {
    baseDir,
    workspace,
    session,
    sourceDir: workspaceDir,
    destDir,
    roots,
    appRepoDir,
    mediaRepoDir,
    passwordFile,
    scratchDir,
    dbPath,
    registry
  };
}

jest.setTimeout(120000);

describe('Manual B Capture, Preview, and Confirmed Restore Suite', () => {
  let tempRoots = [];

  function makeTempDir(prefix = 'b-manual-test-') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    fs.chmodSync(dir, 0o700);
    tempRoots.push(dir);
    return fs.realpathSync(dir);
  }

  beforeAll(() => {
    if (IS_NATIVE) {
      if (!fs.existsSync(REAL_RESTIC)) {
        throw new Error(`Configured BW_C20_TEST_ENGINE_DIR restic binary missing at: ${REAL_RESTIC}`);
      }
    }
  });

  afterEach(() => {
    for (const dir of tempRoots) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (_) {}
    }
    tempRoots = [];
  });

  if (IS_NATIVE) {
    describe('Native Engine Vertical Slices', () => {
      test('Full native vertical slice: capture -> source unavailable -> preview -> confirmed apply -> verify job and DLA', async () => {
        const baseDir = makeTempDir('slice-drill-');
        const fixture = setupTestInstallation(baseDir);

        const service = createBackupRecoveryService({
          createKeeperContinuityService,
          createSensorAuthorityService,
          createApplyContext: createApplyContextFactory({ fs, Database }),
          stageApplicationRecoveryDataset: stageApplicationRecoveryDataset
        });

        // 1. Capture under real source cut
        const point = await service.capture({
          session: fixture.session,
          paths: fixture.roots,
          repos: {
            binaryPath: REAL_RESTIC,
            appRepoDir: fixture.appRepoDir,
            mediaRepoDir: fixture.mediaRepoDir,
            passwordFile: fixture.passwordFile,
            scratchDir: fixture.scratchDir
          }
        });

        expect(point).toBeDefined();
        expect(point.compatibility.strategy).toBe('B');
        expect(point.compatibility.appDataFormatVersion).toBe(2);
        expect(point.nativeIds.app).toMatch(/^[0-9a-f]{64}$/);
        expect(point.nativeIds.media).toMatch(/^[0-9a-f]{64}$/);
        expect(point.manifestSha256).toMatch(/^[0-9a-f]{64}$/);

        // 2. Source Unavailable: delete the source directory entirely
        try { fixture.session.close(); } catch (_) {}
        try { fixture.workspace.close(); } catch (_) {}
        fs.rmSync(fixture.sourceDir, { recursive: true, force: true });
        expect(fs.existsSync(fixture.sourceDir)).toBe(false);

        // 3. Preview from destination only
        const preview = await service.previewRestore({
          point,
          destinationRoot: fixture.destDir,
          repos: {
            binaryPath: REAL_RESTIC,
            appRepoDir: fixture.appRepoDir,
            mediaRepoDir: fixture.mediaRepoDir,
            passwordFile: fixture.passwordFile,
            scratchDir: fixture.scratchDir
          }
        });

        expect(preview.status).toBe('preview_ready');
        expect(preview.confirmationHash).toBeDefined();

        // 4. Confirmed Apply into fresh empty installation
        const jobRoot = path.join(path.dirname(fixture.destDir), '.gaia-restore-jobs');
        if (!fs.existsSync(jobRoot)) {
          fs.mkdirSync(jobRoot, { mode: 0o700, recursive: true });
        }

        const result = await service.applyRestore({
          point,
          destinationRoot: fixture.destDir,
          confirmationHash: preview.confirmationHash,
          jobRoot,
          repos: {
            binaryPath: REAL_RESTIC,
            appRepoDir: fixture.appRepoDir,
            mediaRepoDir: fixture.mediaRepoDir,
            passwordFile: fixture.passwordFile,
            scratchDir: fixture.scratchDir
          }
        });

        expect(result.job).toBeDefined();
        expect(result.jobPath).toBeDefined();
        expect(fs.existsSync(result.jobPath)).toBe(true);

        const paths = result.paths || result.job?.manualRecovery?.paths || result.receipt?.paths;
        expect(fs.existsSync(paths.notesDir)).toBe(true);
        expect(fs.existsSync(paths.profileDir)).toBe(true);
        expect(fs.existsSync(paths.timelapseDir)).toBe(true);
        expect(fs.existsSync(paths.authorityDir)).toBe(true);
        expect(fs.existsSync(paths.historyDbPath)).toBe(true);

        // Verify DLA identity
        const db = openDla({ dbPath: paths.historyDbPath, Database, fs });
        expect(db).toBeDefined();
        if (typeof db.close === 'function') db.close();

        // Verify credentials excluded: no secret tokens in notes
        expect(fs.existsSync(path.join(paths.notesDir, '.env'))).toBe(false);
      });

      test('C1 after C2 remains recoverable independently and source data remains unchanged during capture', async () => {
        const baseDir = makeTempDir('c1-c2-drill-');
        const fixture = setupTestInstallation(baseDir);

        const service = createBackupRecoveryService({
          createKeeperContinuityService,
          createSensorAuthorityService,
          createApplyContext: createApplyContextFactory({ fs, Database }),
          stageApplicationRecoveryDataset: stageApplicationRecoveryDataset
        });

        const obsFile = path.join(fixture.roots.N, 'terra-1', 'observations', '2026-10-16-observations.jsonl');
        const obsBefore = fs.readFileSync(obsFile, 'utf8');

        // Capture C1
        const pointC1 = await service.capture({
          session: fixture.session,
          paths: fixture.roots,
          repos: {
            binaryPath: REAL_RESTIC,
            appRepoDir: fixture.appRepoDir,
            mediaRepoDir: fixture.mediaRepoDir,
            passwordFile: fixture.passwordFile,
            scratchDir: fixture.scratchDir
          }
        });

        // Verify source is unchanged after capture
        const obsAfter = fs.readFileSync(obsFile, 'utf8');
        expect(obsAfter).toBe(obsBefore);

        // Mutate source: add C2 observation
        fs.appendFileSync(obsFile, '{"resident_sighted":true,"feedback":[{"type":"confirm"}],"reading_c":29.9,"generation":2}\n');

        // Capture C2
        const pointC2 = await service.capture({
          session: fixture.session,
          paths: fixture.roots,
          repos: {
            binaryPath: REAL_RESTIC,
            appRepoDir: fixture.appRepoDir,
            mediaRepoDir: fixture.mediaRepoDir,
            passwordFile: fixture.passwordFile,
            scratchDir: fixture.scratchDir
          }
        });

        expect(pointC1.pointId).not.toBe(pointC2.pointId);
        expect(pointC1.nativeIds.app).not.toBe(pointC2.nativeIds.app);

        // Restore C1 into dest1
        const dest1 = path.join(baseDir, 'dest-c1');
        fs.mkdirSync(dest1, { mode: 0o700 });
        const stat1 = fs.statSync(dest1);
        const hash1 = computeConfirmationHash({
          point: pointC1,
          destinationRoot: dest1,
          dev: stat1.dev,
          ino: stat1.ino
        });
        const jobRoot1 = path.join(baseDir, '.gaia-restore-jobs-1');
        if (!fs.existsSync(jobRoot1)) {
          fs.mkdirSync(jobRoot1, { mode: 0o700, recursive: true });
        }
        const res1 = await service.applyRestore({
          point: pointC1,
          destinationRoot: dest1,
          confirmationHash: hash1,
          jobRoot: jobRoot1,
          repos: {
            binaryPath: REAL_RESTIC,
            appRepoDir: fixture.appRepoDir,
            mediaRepoDir: fixture.mediaRepoDir,
            passwordFile: fixture.passwordFile,
            scratchDir: fixture.scratchDir
          }
        });

        // Restore C2 into dest2
        const dest2 = path.join(baseDir, 'dest-c2');
        fs.mkdirSync(dest2, { mode: 0o700 });
        const stat2 = fs.statSync(dest2);
        const hash2 = computeConfirmationHash({
          point: pointC2,
          destinationRoot: dest2,
          dev: stat2.dev,
          ino: stat2.ino
        });
        const jobRoot2 = path.join(baseDir, '.gaia-restore-jobs-2');
        if (!fs.existsSync(jobRoot2)) {
          fs.mkdirSync(jobRoot2, { mode: 0o700, recursive: true });
        }
        const res2 = await service.applyRestore({
          point: pointC2,
          destinationRoot: dest2,
          confirmationHash: hash2,
          jobRoot: jobRoot2,
          repos: {
            binaryPath: REAL_RESTIC,
            appRepoDir: fixture.appRepoDir,
            mediaRepoDir: fixture.mediaRepoDir,
            passwordFile: fixture.passwordFile,
            scratchDir: fixture.scratchDir
          }
        });

        const paths1 = res1.paths;
        const paths2 = res2.paths;

        // Verify C1 restored data has ONLY C1 observation
        const obsC1 = fs.readFileSync(path.join(paths1.notesDir, 'terra-1', 'observations', '2026-10-16-observations.jsonl'), 'utf8');
        expect(obsC1).not.toContain('"generation":2');

        // Verify C2 restored data HAS C2 observation
        const obsC2 = fs.readFileSync(path.join(paths2.notesDir, 'terra-1', 'observations', '2026-10-16-observations.jsonl'), 'utf8');
        expect(obsC2).toContain('"generation":2');
      });

      test('Cold point restore succeeds when original source and cache are unavailable', async () => {
        const baseDir = makeTempDir('cold-point-');
        const fixture = setupTestInstallation(baseDir);

        const service = createBackupRecoveryService({
          createKeeperContinuityService,
          createSensorAuthorityService,
          createApplyContext: createApplyContextFactory({ fs, Database }),
          stageApplicationRecoveryDataset: stageApplicationRecoveryDataset
        });

        const point = await service.capture({
          session: fixture.session,
          paths: fixture.roots,
          repos: {
            binaryPath: REAL_RESTIC,
            appRepoDir: fixture.appRepoDir,
            mediaRepoDir: fixture.mediaRepoDir,
            passwordFile: fixture.passwordFile,
            scratchDir: fixture.scratchDir
          }
        });

        // Wipe source and scratch cache completely
        try { fixture.session.close(); } catch (_) {}
        try { fixture.workspace.close(); } catch (_) {}
        fs.rmSync(fixture.sourceDir, { recursive: true, force: true });
        fs.rmSync(fixture.scratchDir, { recursive: true, force: true });
        const freshScratch = path.join(baseDir, 'fresh-scratch');
        fs.mkdirSync(freshScratch, { mode: 0o700 });

        const coldDest = path.join(baseDir, 'cold-dest');
        fs.mkdirSync(coldDest, { mode: 0o700 });

        const preview = await service.previewRestore({
          point,
          destinationRoot: coldDest,
          repos: {
            binaryPath: REAL_RESTIC,
            appRepoDir: fixture.appRepoDir,
            mediaRepoDir: fixture.mediaRepoDir,
            passwordFile: fixture.passwordFile,
            scratchDir: freshScratch
          }
        });

        const coldJobRoot = path.join(baseDir, '.gaia-restore-jobs-cold');
        if (!fs.existsSync(coldJobRoot)) {
          fs.mkdirSync(coldJobRoot, { mode: 0o700, recursive: true });
        }

        const res = await service.applyRestore({
          point,
          destinationRoot: coldDest,
          confirmationHash: preview.confirmationHash,
          jobRoot: coldJobRoot,
          repos: {
            binaryPath: REAL_RESTIC,
            appRepoDir: fixture.appRepoDir,
            mediaRepoDir: fixture.mediaRepoDir,
            passwordFile: fixture.passwordFile,
            scratchDir: freshScratch
          }
        });

        expect(res.job.status).toBe('applied');
        const paths = res.paths;
        expect(fs.existsSync(paths.historyDbPath)).toBe(true);
      });

      test('Negative: wrong password fails closed with authentication error', async () => {
        const baseDir = makeTempDir('wrong-pass-');
        const fixture = setupTestInstallation(baseDir);

        const service = createBackupRecoveryService({
          createKeeperContinuityService,
          createSensorAuthorityService,
          createApplyContext: createApplyContextFactory({ fs, Database }),
          stageApplicationRecoveryDataset: stageApplicationRecoveryDataset
        });

        // 1. Initialize and capture first with the CORRECT password
        const point = await service.capture({
          session: fixture.session,
          paths: fixture.roots,
          repos: {
            binaryPath: REAL_RESTIC,
            appRepoDir: fixture.appRepoDir,
            mediaRepoDir: fixture.mediaRepoDir,
            passwordFile: fixture.passwordFile,
            scratchDir: fixture.scratchDir
          }
        });
        expect(point).toBeDefined();

        // 2. Supply a private 0600 wrong key against the EXISTING initialized repository
        const wrongPassFile = path.join(baseDir, 'wrong-key-0600.txt');
        fs.writeFileSync(wrongPassFile, 'definitely-wrong-secret\n', { mode: 0o600 });
        expect((fs.statSync(wrongPassFile).mode & 0o777)).toBe(0o600);

        // 3. Attempt previewRestore against the existing repo with wrong key - must fail with auth error!
        await expect(service.previewRestore({
          point,
          destinationRoot: fixture.destDir,
          repos: {
            binaryPath: REAL_RESTIC,
            appRepoDir: fixture.appRepoDir,
            mediaRepoDir: fixture.mediaRepoDir,
            passwordFile: wrongPassFile,
            scratchDir: fixture.scratchDir
          }
        })).rejects.toThrow(/password|auth|failed/i);
      });

      test('native live-controller capture and standalone CLI preview/apply complete', async () => {
        const baseDir = makeTempDir('native-cli-');
        const fixture = setupTestInstallation(baseDir);
        const scriptPath = path.resolve('scripts/blue-whale-backup.js');

        const pointFile = path.join(baseDir, 'captured-point.json');
        const jobFile = path.join(baseDir, 'applied-job.json');

        // Capture remains in the owning controller; a subprocess cannot inherit
        // a serialized WeakMap handle. This invokes the real operator/service.
        const log = jest.spyOn(console, 'log').mockImplementation(() => {});
        let captureCode;
        try { captureCode = await operatorMain([
          'node', scriptPath, 'capture',
          '--root-n', fixture.roots.N,
          '--root-r', fixture.roots.R,
          '--root-t', fixture.roots.T,
          '--root-a', fixture.roots.A,
          '--binary-path', REAL_RESTIC,
          '--scratch-dir', fixture.scratchDir,
          '--app-repo', fixture.appRepoDir,
          '--media-repo', fixture.mediaRepoDir,
          '--password-file', fixture.passwordFile,
          '--out-point', pointFile
        ], null, { session: fixture.session }); }
        finally { log.mockRestore(); }

        expect(captureCode).toBe(0);
        expect(fs.existsSync(pointFile)).toBe(true);

        // 2. Preview via CLI
        const prevRes = spawnSync(process.execPath, [
          scriptPath, 'preview',
          '--point', pointFile,
          '--destination', fixture.destDir,
          '--binary-path', REAL_RESTIC,
          '--scratch-dir', fixture.scratchDir,
          '--app-repo', fixture.appRepoDir,
          '--media-repo', fixture.mediaRepoDir,
          '--password-file', fixture.passwordFile
        ], { encoding: 'utf8' });

        expect(prevRes.status).toBe(0);
        const previewParsed = JSON.parse(prevRes.stdout);
        const confHash = previewParsed.preview.confirmationHash;
        expect(confHash).toBeDefined();

        // 3. Apply via CLI
        const applyRes = spawnSync(process.execPath, [
          scriptPath, 'apply',
          '--apply',
          '--point', pointFile,
          '--destination', fixture.destDir,
          '--confirmation-hash', confHash,
          '--binary-path', REAL_RESTIC,
          '--scratch-dir', fixture.scratchDir,
          '--app-repo', fixture.appRepoDir,
          '--media-repo', fixture.mediaRepoDir,
          '--password-file', fixture.passwordFile,
          '--out-job', jobFile
        ], { encoding: 'utf8' });

        expect(applyRes.status).toBe(0);
        expect(fs.existsSync(jobFile)).toBe(true);
        expect((fs.statSync(jobFile).mode & 0o777)).toBe(0o600);
      });
    });
  } else {
    describe('Default Hermetic Suite', () => {
      test('Hermetic vertical slice with mock engine repository', async () => {
        const baseDir = makeTempDir('hermetic-slice-');
        const destDir = makeTempDir('hermetic-dest-');

        const manifestBytes = Buffer.from('{"manifest":true}');
        const manifestSha256 = crypto.createHash('sha256').update(manifestBytes).digest('hex');

        let pointTag = null;
        const fakeRepo = (isApp) => ({
          initialize: async () => {},
          verify: async () => {},
          backup: async ({ tag }) => {
            pointTag = tag;
            return { nativeId: isApp ? 'a'.repeat(64) : 'b'.repeat(64) };
          },
          inspectSnapshot: async () => ({
            nativeId: isApp ? 'a'.repeat(64) : 'b'.repeat(64),
            tags: [pointTag],
            nodes: isApp ? [{ relativePath: 'backup-manifest.json', type: 'file', size: manifestBytes.length, inode: '1' }] : [],
            fileCount: isApp ? 1 : 0,
            totalBytes: isApp ? manifestBytes.length : 0
          }),
          readAppManifest: async () => manifestBytes,
          restore: async ({ targetDir }) => {
            if (isApp) fs.writeFileSync(path.join(targetDir, 'backup-manifest.json'), manifestBytes);
          }
        });

        const fakeJob = {
          id: 'job-1234',
          status: 'applied',
          manualRecovery: {
            paths: {
              notesDir: path.join(destDir, 'notes'),
              profileDir: path.join(destDir, 'profile'),
              timelapseDir: path.join(destDir, 'timelapse'),
              authorityDir: path.join(destDir, 'auth'),
              installationStateDir: path.join(destDir, 'state'),
              historyDbPath: path.join(destDir, 'db.db')
            }
          }
        };

        const protectedSourcePaths = { N: makeTempDir('N-'), R: makeTempDir('R-'), T: makeTempDir('T-'), A: makeTempDir('A-') };
        const service = createBackupRecoveryService({
          createResticRepository: ({ repositoryDir }) => fakeRepo(!repositoryDir.includes('media')),
          withCoherentSourceCut: async (opts, fn) => fn({
            sourcePaths: protectedSourcePaths,
            cutoff: 1700000000000
          }),
          stageApplicationRecoveryDataset: async () => ({
            registry: {},
            manifestSha256,
            authorityManifestSha256: '2'.repeat(64),
            inventory: [{ relativePath: 'backup-manifest.json', repo: 'app', size: manifestBytes.length, sha256: manifestSha256 }]
          }),
          runPreviewValidation: async () => ({ status: 'preview_ready', confirmationHash: 'hash-123' }),
          materializeRestoration: async () => ({ job: fakeJob, jobPath: path.join(destDir, 'job.json'), paths: fakeJob.manualRecovery.paths })
        });

        const binDir = makeTempDir('bin-');
        const bin = path.join(binDir, 'bin');
        fs.writeFileSync(bin, 'content');
        fs.chmodSync(bin, 0o755);
        const keyDir = makeTempDir('key-');
        const pass = path.join(keyDir, 'pass');
        fs.writeFileSync(pass, 'secret');

        const repos = {
          binaryPath: bin,
          appRepoDir: makeTempDir('app-'),
          mediaRepoDir: makeTempDir('media-'),
          passwordFile: pass,
          scratchDir: makeTempDir('scratch-')
        };

        const point = await service.capture({
          repos,
          session: { unitFake: true },
          paths: protectedSourcePaths
        });

        expect(point.compatibility.strategy).toBe('B');
        expect(point.compatibility.appDataFormatVersion).toBe(2);
        expect(point.nativeIds.app).toBe('a'.repeat(64));
        expect(point.nativeIds.media).toBe('b'.repeat(64));
        expect(point.manifestSha256).toBe(manifestSha256);

        const preview = await service.previewRestore({
          point,
          destinationRoot: destDir,
          repos
        });

        expect(preview.status).toBe('preview_ready');

        const apply = await service.applyRestore({
          point,
          destinationRoot: destDir,
          confirmationHash: preview.confirmationHash,
          repos
        });

        expect(apply.job).toBe(fakeJob);
        expect(apply.jobPath).toBe(path.join(destDir, 'job.json'));
      });
    });
  }
});
