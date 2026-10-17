'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { createDlaSchema } = require('../lib/sensor-authority-dla/schema');
const { createPointIndex } = require('../lib/backup-recovery/descriptor');
const { REQUIRED_CATEGORIES, completedJobError, validateCompletedRestoreJob, readCompletedRestoreJob } = require('../lib/backup-recovery/completed-job');
const { restoreJobPaths, writeRestoreJobRecord } = require('../lib/restore-jobs');
const { initializeRestoreMarker } = require('../lib/app-data-format-marker-core');
const { resolveRecoveryTarget, TARGET_LEDGER_FILENAME } = require('../lib/sensor-recovery-paths');
const instant = '2026-10-16T12:00:00.000Z';
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

const roots = [];

function privateDir(target) {
  fs.mkdirSync(target, { mode: 0o700 });
  fs.chmodSync(target, 0o700);
  return target;
}

function fixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'completed-restore-job-'));
  fs.chmodSync(base, 0o700);
  roots.push(base);
  const noteBytes = Buffer.from('{"terrariums":[]}\n');
  const continuityEvent = { event_id: '11111111-1111-4111-8111-111111111111', timestamp: instant,
    transition: 'owner_promoted', actor_label: 'owner', subject_label: 'keeper', tags: ['observed', 'verified'] };
  const continuityBytes = Buffer.from(JSON.stringify({ format: 'terrarium-tracker-backup', version: 2,
    archive_scope: 'keeper_continuity', generated_at: instant, events: [continuityEvent] }));
  const dlaRootSha = 'f'.repeat(64);
  const manifest = { format: 'terrarium-tracker-backup', version: 2, archive_scope: 'selective', generated_at: instant,
    files: [{ path: 'notes/terrariums.json', size: noteBytes.length, sha256: sha(noteBytes) }],
    sensor_authority: { format: 'portable-authority-binding', dla_root: dlaRootSha } };
  const manifestBytes = Buffer.from(JSON.stringify(manifest));
  const point = createPointIndex({ pointId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', sourceCutoff: instant,
    nativeIds: { app: 'a'.repeat(64), media: 'b'.repeat(64) }, manifestSha256: sha(manifestBytes) });
  const authorityBytes = Buffer.from(JSON.stringify({ format: 'dla-test', dla_root: dlaRootSha }));
  const installationRoot = privateDir(path.join(base, 'installation'));
  const paths = {
    notesDir: privateDir(path.join(installationRoot, 'notes')),
    profileDir: privateDir(path.join(installationRoot, 'resident-profile-authority')),
    timelapseDir: privateDir(path.join(installationRoot, 'timelapse')),
    authorityDir: privateDir(path.join(installationRoot, 'sensor-authority')),
    installationStateDir: privateDir(path.join(installationRoot, 'evergreen-installation-state'))
  };
  privateDir(path.join(paths.notesDir, 'auth'));
  privateDir(path.join(paths.notesDir, 'keeper-continuity'));
  fs.writeFileSync(path.join(paths.notesDir, 'keeper-continuity', 'events.json'), JSON.stringify({
    format: 'terrarium-tracker-keeper-continuity', version: 1, events: [continuityEvent]
  }), { mode: 0o600 });
  fs.writeFileSync(path.join(paths.notesDir, 'terrariums.json'), noteBytes, { mode: 0o600 });
  const recoveryId = 'c'.repeat(32);
  const historyRoot = privateDir(path.join(installationRoot, 'sensor-history'));
  const id = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const uploadSha256 = 'e'.repeat(64);
  const target = resolveRecoveryTarget({ recoveryRoot: historyRoot, recoveryId, jobId: id, archiveSha256: uploadSha256,
    protectedRoots: { authorityDir: paths.authorityDir, notesDir: paths.notesDir,
      authDir: path.join(paths.notesDir, 'auth'), mediaDir: paths.timelapseDir }, fs });
  const recoveryDir = target.targetDir;
  const historyDbPath = path.join(recoveryDir, 'dla.sqlite');
  const db = new Database(historyDbPath);
  createDlaSchema(db);
  db.close();
  fs.chmodSync(historyDbPath, 0o600);
  const evidenceDir = privateDir(path.join(paths.installationStateDir, 'recovery-evidence'));
  for (const [name, bytes] of [['backup-manifest.json', manifestBytes],
    ['sensor-authority-manifest.json', authorityBytes], ['keeper-continuity-events.json', continuityBytes]]) {
    fs.writeFileSync(path.join(evidenceDir, name), bytes, { mode: 0o600 });
  }
  initializeRestoreMarker({ stateDir: paths.installationStateDir, restoreOperationId: id, pointBinding: uploadSha256, restoreInstant: instant });
  const rootIdentity = Object.fromEntries(Object.entries(paths).map(([key, target]) => {
    const identityKey = key === 'notesDir' ? 'notes' : key === 'profileDir' ? 'profile' : key === 'timelapseDir' ? 'timelapse' :
      key === 'authorityDir' ? 'authority' : 'installationState';
    const stat = fs.statSync(target, { bigint: true });
    return [identityKey, { dev: String(stat.dev), ino: String(stat.ino) }];
  }));
  const job = {
    id, sha256: uploadSha256, status: 'applied', recoveryId, dlaPublished: true,
    dlaCheckpoint: { phase: 'published', recoveryId, dlaRoot: dlaRootSha },
    sensorAuthorityResult: { recovery_id: recoveryId, dla_root: dlaRootSha },
    sensorAuthorityManifestSha256: sha(authorityBytes),
    continuityEvidenceSha256: sha(continuityBytes),
    continuityPlan: { archive_scope: 'keeper_continuity', archive_sha256: sha(continuityBytes), event_count: 1 },
    categoryCheckpoints: Object.fromEntries(REQUIRED_CATEGORIES.map(category => [category, { phase: 'complete' }])),
    categoryCheckpoints: Object.fromEntries(REQUIRED_CATEGORIES.map(category => [category, { phase: 'complete' }])),
    manualRecovery: { point,
      paths: { ...paths, historyDbPath }, completedCategories: [...REQUIRED_CATEGORIES], rootIdentity,
      historySha256: sha(fs.readFileSync(historyDbPath)) }
  };
  const jobStore = privateDir(path.join(base, 'restore-job-store'));
  const jobPath = restoreJobPaths(jobStore, job.id).recordPath;
  writeRestoreJobRecord(jobPath, job);
  return { base, evidenceDir, historyDbPath, job, jobPath, paths: job.manualRecovery.paths };
}

function writeJob(value, job = value.job) {
  writeRestoreJobRecord(value.jobPath, job);
}

function reread(value, job = value.job, configuredPaths = value.paths, overrides = {}) {
  if (job !== value.job) writeJob(value, job);
  return readCompletedRestoreJob({ jobPath: value.jobPath, configuredPaths, fs, Database, ...overrides });
}

function rebindManifest(value, bytes) {
  fs.writeFileSync(path.join(value.evidenceDir, 'backup-manifest.json'), bytes, { mode: 0o600 });
  const job = { ...value.job, manualRecovery: { ...value.job.manualRecovery,
    point: { ...value.job.manualRecovery.point, manifestSha256: sha(bytes) } } };
  return job;
}

afterEach(() => roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true })));

describe('completed manual-recovery job integrity', () => {
  test('reads the exact existing-job extension with managed nested DLA and authenticated marker', () => {
    const value = fixture();
    expect(() => readCompletedRestoreJob()).toThrow('Filesystem collaborator');
    expect(readCompletedRestoreJob({ jobPath: value.jobPath, configuredPaths: value.paths, fs, Database })).toEqual(value.job);
    expect(validateCompletedRestoreJob(value.job, value.paths, fs, Database)).toEqual(value.job);
    expect(REQUIRED_CATEGORIES).toEqual(['notes', 'resident_profiles', 'keeper_continuity', 'sensor_authority', 'timelapse']);
    expect(completedJobError('example').code).toBe('COMPLETED_RESTORE_JOB_INVALID');
  });

  test('rejects job state, DLA publication and manual recovery schema drift', () => {
    const value = fixture(), base = value.job;
    expect(() => validateCompletedRestoreJob(null, value.paths, fs, Database)).toThrow('must be an object');
    expect(() => validateCompletedRestoreJob({ ...base, id: 'bad' }, value.paths, fs, Database)).toThrow('identity, upload hash');
    expect(() => validateCompletedRestoreJob({ ...base, sha256: 'BAD' }, value.paths, fs, Database)).toThrow('identity, upload hash');
    expect(() => validateCompletedRestoreJob({ ...base, status: 'previewed' }, value.paths, fs, Database)).toThrow('identity, upload hash');
    for (const patch of [{ dlaPublished: false }, { recoveryId: 'short' }, { dlaCheckpoint: { phase: 'applying', recoveryId: base.recoveryId } },
      { dlaCheckpoint: { phase: 'published', recoveryId: 'f'.repeat(32) } }, { sensorAuthorityResult: null }]) {
      expect(() => validateCompletedRestoreJob({ ...base, ...patch }, value.paths, fs, Database)).toThrow('managed DLA publication');
    }
    expect(() => validateCompletedRestoreJob({ ...base, dlaCheckpoint: { ...base.dlaCheckpoint, dlaRoot: 'bad' } }, value.paths, fs, Database)).toThrow('DLA root binding');
    expect(() => validateCompletedRestoreJob({ ...base, sensorAuthorityResult: { ...base.sensorAuthorityResult, dla_root: 'a'.repeat(64) } }, value.paths, fs, Database)).toThrow('DLA root binding');
    expect(() => validateCompletedRestoreJob({ ...base, manualRecovery: { ...base.manualRecovery, extra: true } }, value.paths, fs, Database)).toThrow('exactly');
    expect(() => validateCompletedRestoreJob({ ...base, manualRecovery: { ...base.manualRecovery, point: null } }, value.paths, fs, Database)).toThrow();
    expect(() => validateCompletedRestoreJob({ ...base, manualRecovery: { ...base.manualRecovery, completedCategories: ['notes'] } }, value.paths, fs, Database)).toThrow('fixed unique five-category set');
    expect(() => validateCompletedRestoreJob({ ...base, manualRecovery: { ...base.manualRecovery,
      completedCategories: [...REQUIRED_CATEGORIES, 'notes'] } }, value.paths, fs, Database)).toThrow('fixed unique five-category set');
    expect(() => validateCompletedRestoreJob({ ...base, manualRecovery: { ...base.manualRecovery, rootIdentity: {} } }, value.paths, fs, Database)).toThrow('exactly');
    expect(() => validateCompletedRestoreJob({ ...base, manualRecovery: { ...base.manualRecovery,
      rootIdentity: { ...base.manualRecovery.rootIdentity, notes: { dev: '01', ino: '2' } } } }, value.paths, fs, Database)).toThrow('canonical unsigned decimal');
    expect(() => validateCompletedRestoreJob({ ...base, manualRecovery: { ...base.manualRecovery, historySha256: 'short' } }, value.paths, fs, Database)).toThrow('lowercase SHA-256');
  });

  test('requires exact canonical configured paths and roots, and an authentic completed-job file', () => {
    const value = fixture();
    expect(() => readCompletedRestoreJob({ jobPath: value.jobPath, configuredPaths: value.paths })).toThrow('Filesystem collaborator');
    expect(() => readCompletedRestoreJob({ jobPath: 'relative.json', configuredPaths: value.paths, fs, Database })).toThrow('canonical absolute');
    expect(() => readCompletedRestoreJob({ jobPath: path.join(value.paths.installationStateDir, 'wrong.json'), configuredPaths: value.paths, fs, Database })).toThrow('canonical existing restore-job record');
    expect(() => readCompletedRestoreJob({ jobPath: value.jobPath, configuredPaths: { ...value.paths, extra: '/tmp/x' }, fs, Database })).toThrow('exactly');
    expect(() => validateCompletedRestoreJob(value.job, null, fs, Database)).toThrow('Configured completed restore paths are required');
    expect(() => validateCompletedRestoreJob(value.job, [], fs, Database)).toThrow('Configured completed restore paths are required');
    expect(() => reread(value, value.job, { ...value.paths, notesDir: path.join(value.base, 'other') })).toThrow('Configured path mismatch');
    fs.unlinkSync(value.jobPath);
    fs.mkdirSync(value.jobPath, { mode: 0o700 });
    expect(() => readCompletedRestoreJob({ jobPath: value.jobPath, configuredPaths: value.paths, fs, Database })).toThrow('unsafe or exceeds');
    const altered = { ...value.job, manualRecovery: { ...value.job.manualRecovery, paths: { ...value.paths,
      historyDbPath: path.join(value.paths.authorityDir, 'wrong.sqlite') } } };
    expect(() => validateCompletedRestoreJob(altered, altered.manualRecovery.paths, fs, Database)).toThrow('managed recovery database');
    const oldAuthorityRelative = { ...value.job, manualRecovery: { ...value.job.manualRecovery, paths: { ...value.paths,
      historyDbPath: path.join(value.paths.authorityDir, value.job.recoveryId, 'dla.sqlite') } } };
    expect(() => validateCompletedRestoreJob(oldAuthorityRelative, oldAuthorityRelative.manualRecovery.paths, fs, Database))
      .toThrow('managed recovery database');
  });

  test('rejects drift in materialized SQLite bytes and missing or unsafe DLA files', () => {
    const value = fixture();
    fs.writeFileSync(value.historyDbPath, 'changed', { mode: 0o600 });
    expect(() => reread(value)).toThrow('database hash mismatch');
    fs.writeFileSync(value.historyDbPath, 'invalid sqlite', { mode: 0o600 });
    const changedHashJob = { ...value.job, manualRecovery: { ...value.job.manualRecovery, historySha256: sha(fs.readFileSync(value.historyDbPath)) } };
    expect(() => validateCompletedRestoreJob(changedHashJob, value.paths, fs, Database)).toThrow();
    const badLedger = fixture();
    const ledgerPath = path.join(path.dirname(badLedger.historyDbPath), TARGET_LEDGER_FILENAME);
    const ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
    ledger.job_id = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    fs.writeFileSync(ledgerPath, JSON.stringify(ledger), { mode: 0o600 });
    expect(() => reread(badLedger)).toThrow('ledger does not bind to the existing job');
  });

  test('rejects evidence, continuity and marker substitutions after the job hash is re-read', () => {
    const value = fixture();
    const evidencePath = path.join(value.evidenceDir, 'backup-manifest.json');
    const manifestBytes = fs.readFileSync(evidencePath);
    fs.writeFileSync(evidencePath, Buffer.from('bad'), { mode: 0o600 });
    expect(() => reread(value)).toThrow('portable manifest hash mismatch');
    fs.writeFileSync(evidencePath, manifestBytes, { mode: 0o600 });
    const continuityPath = path.join(value.paths.notesDir, 'keeper-continuity', 'events.json');
    fs.writeFileSync(continuityPath, JSON.stringify({ format: 'terrarium-tracker-keeper-continuity', version: 1, events: [] }), { mode: 0o600 });
    expect(() => reread(value)).toThrow('missing or changed');
    fs.writeFileSync(continuityPath, JSON.stringify({ format: 'terrarium-tracker-keeper-continuity', version: 1,
      events: [{ event_id: 'duplicate' }, { event_id: 'duplicate' }] }), { mode: 0o600 });
    expect(() => reread(value)).toThrow('invalid or duplicated');
    const captured = JSON.parse(fs.readFileSync(path.join(value.evidenceDir, 'keeper-continuity-events.json'), 'utf8'));
    fs.writeFileSync(continuityPath, JSON.stringify({ format: 'terrarium-tracker-keeper-continuity', version: 1, events: captured.events }), { mode: 0o600 });
    fs.unlinkSync(path.join(value.paths.installationStateDir, 'app-data-format.json'));
    initializeRestoreMarker({ stateDir: value.paths.installationStateDir, restoreOperationId: value.job.id,
      pointBinding: 'f'.repeat(64), restoreInstant: instant });
    expect(() => reread(value)).toThrow('does not match the completed job');
  });

  test('fails closed for unsafe evidence parents, unreadable files, manifest framing and incomplete collaborator ports', () => {
    const unsafe = fixture();
    const evidencePath = path.join(unsafe.paths.installationStateDir, 'recovery-evidence');
    fs.renameSync(evidencePath, `${evidencePath}-owned`);
    fs.symlinkSync(`${evidencePath}-owned`, evidencePath);
    expect(() => reread(unsafe)).toThrow('unsafe parent component');

    const value = fixture();
    expect(() => readCompletedRestoreJob({ jobPath: value.jobPath, configuredPaths: value.paths,
      fs: { ...fs, readSync() { return 0; } }, Database })).toThrow('Unexpected EOF reading bounded file');
    expect(() => readCompletedRestoreJob({ jobPath: value.jobPath, configuredPaths: value.paths,
      fs: { ...fs, constants: { ...fs.constants, O_NOFOLLOW: 0 } }, Database })).toThrow('No-follow file access is unavailable');
    expect(() => validateCompletedRestoreJob(value.job, value.paths,
      { ...fs, constants: { ...fs.constants, O_NOFOLLOW: 0 } }, Database)).toThrow('No-follow file access is unavailable');
    expect(() => validateCompletedRestoreJob(value.job, value.paths, fs)).toThrow('Database constructor');
    expect(() => validateCompletedRestoreJob(value.job, value.paths, null, Database)).toThrow('Filesystem collaborator');

    const malformedUtf8 = rebindManifest(value, Buffer.from([0xff]));
    expect(() => validateCompletedRestoreJob(malformedUtf8, value.paths, fs, Database)).toThrow('valid UTF-8');
    const malformedJson = rebindManifest(value, Buffer.from('{'));
    expect(() => validateCompletedRestoreJob(malformedJson, value.paths, fs, Database)).toThrow('malformed JSON');
    const invalidShape = rebindManifest(value, Buffer.from(JSON.stringify({ format: 'wrong' })));
    expect(() => validateCompletedRestoreJob(invalidShape, value.paths, fs, Database)).toThrow('portable or authority manifest is invalid');
    const invalidFiles = rebindManifest(value, Buffer.from(JSON.stringify({ format: 'terrarium-tracker-backup', version: 2,
      generated_at: instant,
      archive_scope: 'selective', files: [null], sensor_authority: { dla_root: 'f'.repeat(64) } })));
    expect(() => validateCompletedRestoreJob(invalidFiles, value.paths, fs, Database)).toThrow('file inventory is invalid');
    const invalidContinuity = fixture();
    const malformedWire = Buffer.from('{');
    fs.writeFileSync(path.join(invalidContinuity.evidenceDir, 'keeper-continuity-events.json'), malformedWire);
    writeJob(invalidContinuity, { ...invalidContinuity.job,
      continuityEvidenceSha256: sha(malformedWire) });
    expect(() => reread(invalidContinuity)).toThrow('malformed JSON');
    const badContinuityShape = fixture();
    const badWire = Buffer.from(JSON.stringify({ events: [] }));
    fs.writeFileSync(path.join(badContinuityShape.evidenceDir, 'keeper-continuity-events.json'), badWire);
    writeJob(badContinuityShape, { ...badContinuityShape.job,
      continuityEvidenceSha256: sha(badWire) });
    expect(() => reread(badContinuityShape)).toThrow('Captured continuity evidence has an invalid shape');
    const restoredShape = fixture();
    fs.writeFileSync(path.join(restoredShape.paths.notesDir, 'keeper-continuity', 'events.json'), Buffer.from('[]'));
    expect(() => reread(restoredShape)).toThrow('Restored continuity authority has an invalid shape');
    const duplicatedCapture = fixture();
    const wire = JSON.parse(fs.readFileSync(path.join(duplicatedCapture.evidenceDir, 'keeper-continuity-events.json'), 'utf8'));
    wire.events.push(wire.events[0]);
    const duplicateWire = Buffer.from(JSON.stringify(wire));
    fs.writeFileSync(path.join(duplicatedCapture.evidenceDir, 'keeper-continuity-events.json'), duplicateWire);
    writeJob(duplicatedCapture, { ...duplicatedCapture.job,
      continuityEvidenceSha256: sha(duplicateWire) });
    expect(() => reread(duplicatedCapture)).toThrow('missing or changed');
  });

  test('rejects identity drift and actual DLA read, mode, database and byte failures', () => {
    const value = fixture();
    const wrongRoot = { ...value.job, manualRecovery: { ...value.job.manualRecovery,
      rootIdentity: { ...value.job.manualRecovery.rootIdentity, notes: { dev: '0', ino: '0' } } } };
    expect(() => validateCompletedRestoreJob(wrongRoot, value.paths, fs, Database)).toThrow('root identity mismatch');

    fs.chmodSync(value.historyDbPath, 0o644);
    expect(() => reread(value)).toThrow('output is unsafe');
    fs.chmodSync(value.historyDbPath, 0o600);
    const noReadFs = { ...fs, readSync() { return 0; } };
    expect(() => validateCompletedRestoreJob(value.job, value.paths, noReadFs, Database)).toThrow('Unexpected EOF reading bounded file');
    const corrupt = fixture();
    fs.writeFileSync(corrupt.historyDbPath, 'not a database', { mode: 0o600 });
    const corruptJob = { ...corrupt.job, manualRecovery: { ...corrupt.job.manualRecovery,
      historySha256: sha(fs.readFileSync(corrupt.historyDbPath)) } };
    expect(() => validateCompletedRestoreJob(corruptJob, corrupt.paths, fs, Database)).toThrow();
    const noClose = fixture();
    let opened;
    function DatabaseWithoutClose(...args) {
      opened = new Database(...args);
      return new Proxy(opened, { get(target, key) {
        if (key === 'close') return undefined;
        const result = Reflect.get(target, key, target);
        return typeof result === 'function' ? result.bind(target) : result;
      } });
    }
    expect(validateCompletedRestoreJob(noClose.job, noClose.paths, fs, DatabaseWithoutClose)).toBe(noClose.job);
    opened.close();
  });
});
