'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const Database = require('better-sqlite3');

const { V7_SCHEMA } = require('../../lib/sensor-authority-schema');
const { migrateV7ToV8 } = require('../../lib/sensor-authority-schema-v8');
const { migrateV8ToV9 } = require('../../lib/sensor-authority-schema-v9');
const { migrateV9ToV10 } = require('../../scripts/sensor-authority-v10-offline-migration');
const { makeProfile } = require('../../lib/resident-profile-schema');
const { createSourceWorkspace, createTemporarySourceSession } = require('../../lib/source-lease');
const { hashSensorPayload } = require('../../lib/sensor-authority-canonical');
const { contextEpoch } = require('../../lib/occupancy-authority');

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
      event_type: 'reading',
      producer_id: 'p-1',
      generation_id: 'g-1',
      sequence: 1,
      terrarium_id: 'terra-1',
      label: 'temp',
      config_revision_id: 'c-1',
      calibration_revision_id: 'ca-1',
      observed_at_utc: '2026-10-16T12:00:00.000Z',
      original_timestamp: '2026-10-16T12:00:00',
      source_timezone: 'Etc/UTC',
      raw_value: 24.5,
      raw_unit: 'C',
      calibrated_value: 24.5,
      calibrated_unit: 'C'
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

  const sourceDir = path.join(baseDir, 'source');
  const roots = {
    N: path.join(sourceDir, 'notes'),
    R: path.join(sourceDir, 'resident-profile-authority'),
    T: path.join(sourceDir, 'timelapse'),
    A: path.join(sourceDir, 'sensor-authority')
  };

  // This test-only generator remains inside the same live controller that owns
  // every named staging writer; no source enrollment file confers authority.
  const workspace = createSourceWorkspace({ workspaceDir: sourceDir, roots });

  const dbPath = path.join(roots.A, 'sensor-authority.sqlite');
  const installationStateDir = path.join(sourceDir, 'evergreen-installation-state');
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
  const observationRelativePath = 'terra-1/observations/2026-10-16-observations.jsonl';
  const confirmedObservation = Buffer.from('{"resident_sighted":true,"resident_confirmed":true,"reading_c":25.2}\n');
  const pendingCandidate = Buffer.from('{"resident_sighted":true,"candidate_only":true}\n');
  const retainedOpaqueLines = Buffer.concat([Buffer.from('\n{"unparseable line\n'), Buffer.from([0xff, 0x0a])]);
  const expectedObservationBytes = Buffer.concat([confirmedObservation, retainedOpaqueLines]);

  {
    // 2. Root A: sensor authority DB
    setupSensorAuthorityV10Db(dbPath);

    // 3. Evergreen installation state
    fs.mkdirSync(installationStateDir, { mode: 0o700 });
    const formatMarker = {
      schema_version: 1,
      app_data_format_version: 2,
      initialized_from: 'supervised_occupancy_schema_v2',
      initialized_at: '2026-10-16T12:00:00.000Z',
      migration_operation_id: '11111111-1111-4111-8111-111111111111',
      migration_plan_sha256: 'a'.repeat(64)
    };
    fs.writeFileSync(path.join(installationStateDir, 'app-data-format.json'), `${JSON.stringify(formatMarker)}\n`, { mode: 0o600 });

    // 4. Root N: notes, baselines, observations, continuity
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
      residents: [
        { id: 'resident-1', active: false }
      ],
      primary_resident_id: null,
      periods: [
        {
          resident_id: 'resident-1',
          start_at: '2026-01-01T00:00:00.000Z',
          end_at: '2026-11-01T00:00:00.000Z',
          arrival_date: '2026-01-01',
          departure_date: '2026-10-31',
          archive_reason: 'rehomed',
          recognition_namespace: 'rec-resident-1'
        }
      ]
    };
    baseline.context_epoch = contextEpoch(baseline);
    fs.writeFileSync(path.join(terraDir, 'enclosure_baseline.json'), `${JSON.stringify(baseline, null, 2)}\n`, { mode: 0o600 });
    fs.writeFileSync(path.join(terraDir, 'enclosure_baseline.txt'), '# Terrarium One Baseline\n', { mode: 0o600 });

    const obsDir = path.join(terraDir, 'observations');
    fs.mkdirSync(obsDir, { mode: 0o700 });
    fs.writeFileSync(
      path.join(obsDir, '2026-10-16-observations.jsonl'),
      Buffer.concat([confirmedObservation, pendingCandidate, retainedOpaqueLines]),
      { mode: 0o600 }
    );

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
    fs.writeFileSync(
      path.join(careDir, 'resident-weights.jsonl'),
      Buffer.from(`${JSON.stringify(weightEvent)}\n`),
      { mode: 0o600 }
    );

    const photosDir = path.join(terraDir, 'photos');
    fs.mkdirSync(photosDir, { mode: 0o700 });
    fs.writeFileSync(path.join(photosDir, 'resident-photo.jpg'), validJpeg, { mode: 0o600 });

    const continuityDir = path.join(roots.N, 'keeper-continuity');
    fs.mkdirSync(continuityDir, { mode: 0o700 });
    const continuityDoc = {
      format: 'terrarium-tracker-keeper-continuity',
      version: 1,
      events: [
        {
          event_id: '11111111-1111-4111-8111-111111111111',
          timestamp: '2026-10-16T12:00:00.000Z',
          transition: 'owner_promoted',
          actor_label: 'admin-1',
          subject_label: 'keeper-1'
        }
      ]
    };
    fs.writeFileSync(path.join(continuityDir, 'events.json'), `${JSON.stringify(continuityDoc, null, 2)}\n`, { mode: 0o600 });

    // 3. Root R: validated resident profile
    const rTerraDir = path.join(roots.R, 'terra-1');
    fs.mkdirSync(rTerraDir, { mode: 0o700 });
    const profile = makeProfile({
      terrariumId: 'terra-1',
      residentId: 'resident-1',
      story: 'Initial gecko rescue profile.',
      highlights: []
    });
    fs.writeFileSync(path.join(rTerraDir, 'resident-1.json'), `${JSON.stringify(profile, null, 2)}\n`, { mode: 0o600 });

    // 5. Root T: timelapse media with standard YYYY/MM/DD layout
    const camDir = path.join(roots.T, 'cam-1', '2026', '10', '16');
    fs.mkdirSync(camDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(camDir, 'cam-1_20261016120000.jpg'), validJpeg, { mode: 0o600 });
  }

  // Population finished under the live workspace controller before any writer
  // was launched. The capture session now takes the already-populated roots.
  const session = createTemporarySourceSession({
    sessionDir: path.join(baseDir, 'capture-session'), roots, ownedWorkspace: workspace,
    namedWriters: { server: { executable: 'node' } }
  });

  // 6. Restic repositories setup
  const repoBase = path.join(baseDir, 'repositories');
  const appRepoDir = path.join(repoBase, 'app');
  const mediaRepoDir = path.join(repoBase, 'media');
  fs.mkdirSync(appRepoDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(mediaRepoDir, { recursive: true, mode: 0o700 });

  const passwordFile = path.join(baseDir, 'repo-password.txt');
  fs.writeFileSync(passwordFile, 'test-secure-restic-password-12345\n', { mode: 0o600 });

  const scratchDir = path.join(baseDir, 'scratch');
  fs.mkdirSync(scratchDir, { recursive: true, mode: 0o700 });

  const destDir = path.join(baseDir, 'destination');
  fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });

  return {
    baseDir,
    sourceDir,
    workspace,
    session,
    sessionPath: session.sessionPath,
    roots,
    dbPath,
    registry,
    appRepoDir,
    mediaRepoDir,
    passwordFile,
    scratchDir,
    destDir,
    installationStateDir,
    expectedObservations: { relativePath: observationRelativePath, bytes: expectedObservationBytes }
  };
}

module.exports = {
  setupTestInstallation
};
