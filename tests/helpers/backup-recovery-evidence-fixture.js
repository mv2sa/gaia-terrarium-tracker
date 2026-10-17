'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { createDlaSchema } = require('../../lib/sensor-authority-dla/schema');
const { createPointIndex } = require('../../lib/backup-recovery/descriptor');
const { REQUIRED_CATEGORIES } = require('../../lib/backup-recovery/completed-job');
const { restoreJobPaths, writeRestoreJobRecord } = require('../../lib/restore-jobs');
const { initializeRestoreMarker } = require('../../lib/app-data-format-marker-core');
const { TARGET_LEDGER_FILENAME } = require('../../lib/sensor-recovery-paths-guards');

const TEST_CUTOFF = '2026-10-16T12:00:00.000Z';
const sha256Hex = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function ensurePrivateDir(target) {
  fs.mkdirSync(target, { mode: 0o700, recursive: true });
  fs.chmodSync(target, 0o700);
  return target;
}

function createCompletedJobEvidenceFixture(base) {
  const noteBytes = Buffer.from('{"terrariums":[]}\n');
  const continuityEvent = {
    event_id: '11111111-1111-4111-8111-111111111111',
    timestamp: TEST_CUTOFF,
    transition: 'owner_promoted',
    actor_label: 'owner',
    subject_label: 'keeper',
    tags: ['observed', 'verified']
  };
  const continuityBytes = Buffer.from(JSON.stringify({
    format: 'terrarium-tracker-backup',
    version: 2,
    archive_scope: 'keeper_continuity',
    generated_at: TEST_CUTOFF,
    events: [continuityEvent]
  }));
  const dlaRootSha = 'f'.repeat(64);
  const manifest = {
    format: 'terrarium-tracker-backup',
    version: 2,
    archive_scope: 'selective',
    generated_at: TEST_CUTOFF,
    files: [{ path: 'notes/terrariums.json', size: noteBytes.length, sha256: sha256Hex(noteBytes) }],
    sensor_authority: { format: 'portable-authority-binding', dla_root: dlaRootSha }
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifest));
  const point = createPointIndex({
    pointId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    sourceCutoff: TEST_CUTOFF,
    nativeIds: { app: 'a'.repeat(64), media: 'b'.repeat(64) },
    manifestSha256: sha256Hex(manifestBytes)
  });
  const authorityBytes = Buffer.from(JSON.stringify({ format: 'dla-test', dla_root: dlaRootSha }));

  const installationRoot = ensurePrivateDir(path.join(base, 'installation'));
  const paths = {
    notesDir: ensurePrivateDir(path.join(installationRoot, 'notes')),
    profileDir: ensurePrivateDir(path.join(installationRoot, 'resident-profile-authority')),
    timelapseDir: ensurePrivateDir(path.join(installationRoot, 'timelapse')),
    authorityDir: ensurePrivateDir(path.join(installationRoot, 'sensor-authority')),
    installationStateDir: ensurePrivateDir(path.join(installationRoot, 'evergreen-installation-state'))
  };

  ensurePrivateDir(path.join(paths.notesDir, 'keeper-continuity'));
  ensurePrivateDir(path.join(paths.notesDir, 'auth'));
  fs.writeFileSync(path.join(paths.notesDir, 'keeper-continuity', 'events.json'), JSON.stringify({
    format: 'terrarium-tracker-keeper-continuity',
    version: 1,
    events: [continuityEvent]
  }), { mode: 0o600 });
  fs.writeFileSync(path.join(paths.notesDir, 'terrariums.json'), noteBytes, { mode: 0o600 });

  const id = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const uploadSha256 = 'e'.repeat(64);
  const recoveryId = 'c'.repeat(32);

  const historyRoot = ensurePrivateDir(path.join(installationRoot, 'sensor-history'));
  const historyTarget = ensurePrivateDir(path.join(historyRoot, recoveryId));
  const historyDbPath = path.join(historyTarget, 'dla.sqlite');
  const db = new Database(historyDbPath);
  createDlaSchema(db);
  db.close();
  fs.chmodSync(historyDbPath, 0o600);

  const ledgerPath = path.join(historyTarget, TARGET_LEDGER_FILENAME);
  fs.writeFileSync(ledgerPath, JSON.stringify({
    archive_sha256: uploadSha256,
    bound_at_utc: TEST_CUTOFF,
    contract_version: 'sensor-recovery-target-binding-v1',
    job_id: id,
    recovery_id: recoveryId
  }), { mode: 0o600 });

  const evidenceDir = ensurePrivateDir(path.join(paths.installationStateDir, 'recovery-evidence'));
  fs.writeFileSync(path.join(evidenceDir, 'backup-manifest.json'), manifestBytes, { mode: 0o600 });
  fs.writeFileSync(path.join(evidenceDir, 'sensor-authority-manifest.json'), authorityBytes, { mode: 0o600 });
  fs.writeFileSync(path.join(evidenceDir, 'keeper-continuity-events.json'), continuityBytes, { mode: 0o600 });

  initializeRestoreMarker({
    stateDir: paths.installationStateDir,
    restoreOperationId: id,
    pointBinding: uploadSha256,
    restoreInstant: TEST_CUTOFF
  });

  const rootIdentity = Object.fromEntries(Object.entries(paths).map(([key, target]) => {
    const identityKey = key === 'notesDir' ? 'notes' : key === 'profileDir' ? 'profile' : key === 'timelapseDir' ? 'timelapse' :
      key === 'authorityDir' ? 'authority' : 'installationState';
    const stat = fs.statSync(target, { bigint: true });
    return [identityKey, { dev: String(stat.dev), ino: String(stat.ino) }];
  }));

  const job = {
    id,
    sha256: uploadSha256,
    status: 'applied',
    recoveryId,
    dlaPublished: true,
    dlaCheckpoint: { phase: 'published', recoveryId, dlaRoot: dlaRootSha },
    sensorAuthorityResult: { recovery_id: recoveryId, dla_root: dlaRootSha },
    sensorAuthorityManifestSha256: sha256Hex(authorityBytes),
    continuityEvidenceSha256: sha256Hex(continuityBytes),
    continuityPlan: { archive_scope: 'keeper_continuity', archive_sha256: sha256Hex(continuityBytes), event_count: 1 },
    categoryCheckpoints: Object.fromEntries(REQUIRED_CATEGORIES.map(category => [category, { phase: 'complete' }])),
    manualRecovery: {
      point,
      paths: { ...paths, historyDbPath },
      completedCategories: [...REQUIRED_CATEGORIES],
      rootIdentity,
      historySha256: sha256Hex(fs.readFileSync(historyDbPath))
    }
  };

  const jobStore = ensurePrivateDir(path.join(base, 'restore-job-store'));
  const jobPath = restoreJobPaths(jobStore, job.id).recordPath;
  writeRestoreJobRecord(jobPath, job);

  return {
    base,
    evidenceDir,
    historyDbPath,
    historyRoot,
    historyTarget,
    ledgerPath,
    job,
    jobPath,
    paths: job.manualRecovery.paths,
    point,
    manifest,
    manifestBytes,
    authorityBytes,
    continuityBytes,
    dlaRootSha
  };
}

module.exports = {
  sha256Hex,
  ensurePrivateDir,
  createCompletedJobEvidenceFixture
};
