'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { createPositiveClosureFixture } = require('./dla-closure-fixture');

function createValidEnvironmentFixture(tmpRoot) {
  const notesDir = path.join(tmpRoot, 'notes');
  const profileDir = path.join(tmpRoot, 'resident-profile-authority');
  const timelapseDir = path.join(tmpRoot, 'timelapse');
  const authorityDir = path.join(tmpRoot, 'sensor-authority');
  const installationStateDir = path.join(tmpRoot, 'evergreen-installation-state');

  for (const dir of [notesDir, profileDir, timelapseDir, authorityDir, installationStateDir]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
  }

  const registry = {
    terrariums: [
      { id: 'terra', name: 'Terrarium terra', has_sensors: true, has_camera: true, camera_prefix: 'cam-terra' },
      { id: 'ambient', name: 'Room Reference', role: 'reference', has_sensors: true }
    ]
  };
  fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify(registry, null, 2));

  const historyDir = path.join(tmpRoot, 'sensor-history', '1'.repeat(32));
  fs.mkdirSync(historyDir, { recursive: true, mode: 0o700 });
  const historyDbPath = path.join(historyDir, 'dla.sqlite');
  const fixture = createPositiveClosureFixture();
  fixture.dlaDb.exec(`VACUUM INTO '${historyDbPath.replace(/'/g, "''")}'`);
  fixture.dlaDb.close();
  fixture.v10Db.close();
  fs.chmodSync(historyDbPath, 0o600);
  const historyDlaSha256 = crypto.createHash('sha256').update(fs.readFileSync(historyDbPath)).digest('hex');

  const configuredPaths = {
    notesDir,
    profileDir,
    timelapseDir,
    authorityDir,
    installationStateDir,
    historyDbPath
  };

  // This job-shaped object is deliberately an injected runtime unit-test fake only. The
  // operational adapter reads and validates a durable job via completed-job.js; this helper does
  // not write a synthetic completion record or qualify a native restore.
  const job = {
    id: '11111111-1111-4111-8111-111111111111',
    sha256: 'c'.repeat(64),
    status: 'applied',
    manualRecovery: {
      point: {
        pointId: '11111111-1111-4111-8111-111111111111',
        sourceCutoff: '2026-10-15T12:00:00.000Z',
        nativeIds: { app: 'native-app-1', media: 'native-media-1' },
        manifestSha256: 'a'.repeat(64),
        compatibility: { strategy: 'B', appDataFormatVersion: 2 }
      },
      paths: configuredPaths,
      completedCategories: ['notes', 'resident_profiles', 'keeper_continuity', 'sensor_authority', 'timelapse'],
      rootIdentity: {
        notes: { dev: String(fs.statSync(notesDir, { bigint: true }).dev), ino: String(fs.statSync(notesDir, { bigint: true }).ino) },
        profile: { dev: String(fs.statSync(profileDir, { bigint: true }).dev), ino: String(fs.statSync(profileDir, { bigint: true }).ino) },
        timelapse: { dev: String(fs.statSync(timelapseDir, { bigint: true }).dev), ino: String(fs.statSync(timelapseDir, { bigint: true }).ino) },
        authority: { dev: String(fs.statSync(authorityDir, { bigint: true }).dev), ino: String(fs.statSync(authorityDir, { bigint: true }).ino) },
        installationState: { dev: String(fs.statSync(installationStateDir, { bigint: true }).dev), ino: String(fs.statSync(installationStateDir, { bigint: true }).ino) }
      },
      historySha256: historyDlaSha256
    }
  };
  const jobPath = path.join(installationStateDir, `restore-job-${job.id}.json`);
  const restoredEnv = {
    GAIA_RESTORED_JOB: jobPath,
    GAIA_RESTORED_HISTORY_DB: historyDbPath,
    LOCAL_AUTH_ENABLED: '1'
  };

  return {
    job,
    jobPath,
    restoredEnv,
    configuredPaths,
    notesDir,
    profileDir,
    timelapseDir,
    authorityDir,
    installationStateDir,
    historyDbPath,
    registry
  };
}

module.exports = { createValidEnvironmentFixture };
