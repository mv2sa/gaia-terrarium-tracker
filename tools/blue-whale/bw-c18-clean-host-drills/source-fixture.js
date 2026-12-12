'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const { unusedPort } = require('../../../tests/helpers/gaia-http-process');
const { sha256Hex } = require('./http-client');
const { run: initializeMarker } = require('../../../scripts/initialize-source-install-marker');
const { contextEpoch } = require('../../../lib/occupancy-authority');
const { validateAndNormalizeHardwareCards } = require('../../../lib/hardware-cards');
const { V7_SCHEMA } = require('../../../lib/sensor-authority-schema');
const { migrateV7ToV8 } = require('../../../lib/sensor-authority-schema-v8');
const { migrateV8ToV9 } = require('../../../lib/sensor-authority-schema-v9');
const { migrateV9ToV10 } = require('../../../scripts/sensor-authority-v10-offline-migration');
const { hashSensorPayload } = require('../../../lib/sensor-authority-canonical');

const VALID_JPEG_BYTES = Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/' +
  '2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAHwAA' +
  'AQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRol' +
  'JicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW' +
  '19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdh' +
  'cRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJma' +
  'oqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDi6KKK+ZP3E//Z',
  'base64'
);

const DEFAULT_TERRARIUMS = Object.freeze({
  primaryId: 'canopy-west',
  primaryName: 'Canopy West Vivarium',
  secondaryId: 'basalt-east',
  secondaryName: 'Basalt East Terrarium',
  referenceId: 'hall-ambient',
  referenceName: 'Hall Ambient Reference'
});

const NATIVE_DIR_MAP = Object.freeze({
  NOTES_DIR: 'notes',
  RESIDENT_PROFILE_AUTHORITY_DIR: 'resident-profile-authority',
  DEMO_NOTES_DIR: 'demo-notes',
  TIMELAPSE_DIR: 'timelapse',
  SENSOR_AUTHORITY_DIR: 'sensor-authority',
  EVERGREEN_INSTALLATION_STATE_DIR: 'evergreen-installation-state',
  MEDIA_QUALITY_CACHE_DIR: 'media-quality-cache',
  BACKUP_EXPORT_STAGING_DIR: 'backup-export-staging',
  BACKUP_RESTORE_STAGING_DIR: 'backup-restore-staging',
  UPLOAD_STAGING_DIR: 'upload-staging',
  TMPDIR: 'tmp'
});

function writePrivateFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(filePath, content, { mode: 0o600 });
}

async function reserveUnreachablePiUrl() {
  const port = await unusedPort();
  return `http://127.0.0.1:${port}`;
}

function createNativeDataEnvironment(dataRoot, extraEnv = {}) {
  fs.mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
  fs.chmodSync(dataRoot, 0o700);
  const env = {};
  for (const [envKey, folder] of Object.entries(NATIVE_DIR_MAP)) {
    const target = path.join(dataRoot, folder);
    fs.mkdirSync(target, { recursive: true, mode: 0o700 });
    fs.chmodSync(target, 0o700);
    env[envKey] = target;
  }
  initializeMarker({ argv: ['--native', '--apply'], environment: env });
  const sensorRecoveryRoot = path.join(dataRoot, 'sensor-recovery');
  fs.mkdirSync(sensorRecoveryRoot, { recursive: true, mode: 0o700 });
  fs.chmodSync(sensorRecoveryRoot, 0o700);
  return {
    PATH: process.env.PATH,
    HOME: dataRoot,
    TZ: 'Etc/UTC',
    BIND_HOST: '127.0.0.1',
    LOCAL_AUTH_ENABLED: '1',
    SENSOR_RECOVERY_ROOT: sensorRecoveryRoot,
    ...env,
    ...extraEnv
  };
}

function buildSwitchboardCards(sensorLabel) {
  const cards = [
    {
      id: 'hw_11111111-1111-4111-8111-111111111111',
      type: 'light',
      name: 'Canopy Dawn LED',
      icon: 'lightbulb',
      description: 'Synthetic photoperiod LED fixture.',
      mode: 'timer',
      photoperiod_primary: true,
      timers: [
        {
          id: 't_11111111-1111-4111-8111-111111111111',
          label: 'Daylight',
          start_time: '08:00',
          end_time: '20:00',
          chart_visible: true
        }
      ],
      triggers: []
    },
    {
      id: 'hw_22222222-2222-4222-8222-222222222222',
      type: 'mister',
      name: 'Canopy Mist Bar',
      icon: 'misting',
      description: 'Synthetic humidity-triggered mist bar.',
      mode: 'timer_and_trigger',
      photoperiod_primary: false,
      timers: [
        {
          id: 't_22222222-2222-4222-8222-222222222222',
          label: 'Morning mist',
          start_time: '08:30',
          end_time: '08:31',
          chart_visible: true
        }
      ],
      triggers: [
        {
          id: 'tr_22222222-2222-4222-8222-222222222222',
          sensor_label: sensorLabel,
          metric: 'humidity_pct',
          direction: 'below',
          threshold: 68,
          release_deadband: 4,
          max_duration_sec: 120,
          cooldown_sec: 900,
          max_runs_per_24h: 8,
          max_stale_sec: 600
        }
      ]
    }
  ];
  return validateAndNormalizeHardwareCards(cards, { triggersAllowed: true });
}

function buildSchemaV2Baseline({ terrariumId, residents, primaryResidentId, periods, hardwareCards = [] }) {
  const baseline = {
    schema_version: 2,
    terrarium_id: terrariumId,
    bioactive: true,
    plants: ['Synthetic Moss'],
    equipment: ['Thermostat'],
    hardware_cards: hardwareCards,
    installation_timezone: 'Etc/UTC',
    provenance: { source: 'bw-c18-drill' },
    residents,
    primary_resident_id: primaryResidentId,
    periods
  };
  baseline.context_epoch = contextEpoch(baseline);
  return baseline;
}

function seedV10SensorAuthorityDb(dbPath, spec) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
  const db = new Database(dbPath);
  try {
    db.transaction(() => {
      db.exec(V7_SCHEMA);
      db.pragma('user_version = 7');
      const entries = [
        {
          producerId: 'prod-primary',
          nodeId: 'node-drill-1',
          generationId: 'gen-primary-1',
          configId: 'cfg-primary-1',
          calId: 'cal-primary-1',
          terrariumId: spec.terrariums.primaryId,
          label: spec.sensorLabels.primary,
          calibration: { temp_offset_c: -0.25, humidity_offset_pct: 1.5 },
          rawValue: 25.0,
          calibratedValue: 24.75
        },
        {
          producerId: 'prod-secondary',
          nodeId: 'node-drill-1',
          generationId: 'gen-secondary-1',
          configId: 'cfg-secondary-1',
          calId: 'cal-secondary-1',
          terrariumId: spec.terrariums.secondaryId,
          label: spec.sensorLabels.secondary,
          calibration: { temp_offset_c: 0.1, humidity_offset_pct: -0.5 },
          rawValue: 27.4,
          calibratedValue: 27.5
        },
        {
          producerId: 'prod-reference',
          nodeId: 'node-drill-1',
          generationId: 'gen-reference-1',
          configId: 'cfg-reference-1',
          calId: 'cal-reference-1',
          terrariumId: spec.terrariums.referenceId,
          label: spec.sensorLabels.reference,
          calibration: { temp_offset_c: 0.0, humidity_offset_pct: 0.0 },
          rawValue: 21.8,
          calibratedValue: 21.8
        }
      ];
      db.prepare('INSERT INTO sensor_node_credentials VALUES (?,?,?,?,?)').run(
        'cred-drill-1', 'node-drill-1', 'active', 1, null
      );
      for (const [index, item] of entries.entries()) {
        const cfg = Buffer.from(JSON.stringify({ channel: index, terrarium: item.terrariumId, label: item.label }));
        const cal = Buffer.from(JSON.stringify(item.calibration));
        db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run(
          item.producerId, item.nodeId, item.terrariumId, item.label, 1
        );
        db.prepare('INSERT INTO sensor_config_revisions VALUES (?,?,?,?,?,?)').run(
          item.configId, item.terrariumId, item.label, cfg.toString(), sha256Hex(cfg), 1
        );
        db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)').run(
          item.calId, item.terrariumId, item.label, cal.toString(), sha256Hex(cal), 1
        );
        db.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)').run(
          item.producerId, item.generationId, item.terrariumId, item.label, 1, 'active', 'capture', 1
        );
        db.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)').run(
          item.producerId, item.generationId, item.configId, item.calId, 1
        );
        db.prepare('INSERT INTO sensor_provisioning_acknowledgments VALUES (?,?,?,?,?,?,?,?,?)').run(
          item.producerId, item.generationId, item.nodeId, item.terrariumId, item.label, 1, item.configId, item.calId, 1
        );
        const reading = {
          event_type: 'reading',
          producer_id: item.producerId,
          generation_id: item.generationId,
          sequence: 1,
          terrarium_id: item.terrariumId,
          label: item.label,
          config_revision_id: item.configId,
          calibration_revision_id: item.calId,
          observed_at_utc: '2026-10-15T12:00:00.000Z',
          original_timestamp: '2026-10-15T12:00:00',
          source_timezone: 'Etc/UTC',
          raw_value: item.rawValue,
          raw_unit: 'C',
          calibrated_value: item.calibratedValue,
          calibrated_unit: 'C'
        };
        db.prepare(
          'INSERT INTO sensor_events (producer_id,generation_id,sequence,payload_hash,event_type,terrarium_id,label,' +
          'config_revision_id,calibration_revision_id,observed_at_utc,original_timestamp,source_timezone,' +
          'received_at_utc,raw_value,raw_unit,calibrated_value,calibrated_unit) ' +
          'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
        ).run(
          item.producerId, item.generationId, 1, hashSensorPayload(reading), 'reading',
          item.terrariumId, item.label, item.configId, item.calId,
          '2026-10-15T12:00:00.000Z', '2026-10-15T12:00:00', 'Etc/UTC', '2026-10-15T12:00:01.000Z',
          item.rawValue, 'C', item.calibratedValue, 'C'
        );
      }
    })();
    migrateV7ToV8(db);
    migrateV8ToV9(db);
    migrateV9ToV10(db);
  } finally {
    db.close();
  }
  fs.chmodSync(dbPath, 0o600);
}

function seedCachedSensorHistory(notesDir, terrariums, sensorLabels) {
  const days = ['2026-10-15', '2026-10-16'];
  const targets = [
    { id: terrariums.primaryId, label: sensorLabels.primary, temp: 24.8, humidity: 72.5 },
    { id: terrariums.secondaryId, label: sensorLabels.secondary, temp: 27.5, humidity: 48.0 },
    { id: terrariums.referenceId, label: sensorLabels.reference, temp: 21.8, humidity: 51.0 }
  ];
  for (const target of targets) {
    for (const day of days) {
      const rows = [
        JSON.stringify({
          timestamp: `${day}T09:00:00.000Z`,
          terrarium: target.id,
          label: target.label,
          temperature: target.temp,
          humidity: target.humidity
        }),
        JSON.stringify({
          timestamp: `${day}T15:00:00.000Z`,
          terrarium: target.id,
          label: target.label,
          temperature: Number((target.temp + 0.6).toFixed(1)),
          humidity: Number((target.humidity - 2.0).toFixed(1))
        })
      ];
      writePrivateFile(
        path.join(notesDir, target.id, 'sensors', `${day}-sensors.jsonl`),
        `${rows.join('\n')}\n`
      );
    }
  }
}

function seedExcludedSourceCanaries(notesDir, primaryId) {
  writePrivateFile(
    path.join(notesDir, 'auth', 'experimental-features.json'),
    '{"features":{"keeper_ai":true,"blue_whale":true,"hardware_cards":true}}\n'
  );
  writePrivateFile(path.join(notesDir, 'safety-acceptance.json'), '{"accepted":true,"source":"canary"}\n');
  writePrivateFile(path.join(notesDir, 'onboarding-checklist.json'), '{"completed":true,"source":"canary"}\n');
  writePrivateFile(path.join(notesDir, 'beta-privacy-consent.json'), '{"consented":true,"source":"canary"}\n');
  writePrivateFile(path.join(notesDir, primaryId, '.env'), 'SYNTHETIC_API_TOKEN=bw-c18-source-secret-canary\n');
  writePrivateFile(path.join(notesDir, primaryId, 'device.key'), 'synthetic-private-key-canary\n');
  writePrivateFile(path.join(notesDir, primaryId, 'support.log'), 'synthetic-support-log-canary\n');
  writePrivateFile(
    path.join(notesDir, primaryId, '.keeper-reports', 'latest.json'),
    '{"derived_snapshot":"source-only-canary"}\n'
  );
}

function seedSourceBaselinesAndConfig(notesDir, terrariums, sensorLabels) {
  const activeResidentId = 'res-moss';
  const archivedResidentId = 'res-ember';
  const hardwareCards = buildSwitchboardCards(sensorLabels.primary);
  const primaryBaseline = buildSchemaV2Baseline({
    terrariumId: terrariums.primaryId,
    residents: [
      { id: activeResidentId, name: 'Moss', species: 'Synthetic Gecko', active: true },
      { id: archivedResidentId, name: 'Ember', species: 'Synthetic Gecko', active: false }
    ],
    primaryResidentId: activeResidentId,
    periods: [
      {
        resident_id: archivedResidentId,
        start_at: '2025-01-01T00:00:00.000Z',
        end_at: '2026-01-01T00:00:00.000Z',
        arrival_date: '2025-01-01',
        departure_date: '2025-12-31',
        archive_reason: 'rehomed',
        recognition_namespace: 'rec-res-ember'
      },
      {
        resident_id: activeResidentId,
        start_at: '2026-01-01T00:00:00.000Z',
        end_at: null,
        arrival_date: '2026-01-01',
        departure_date: null,
        primary: true,
        recognition_namespace: 'rec-res-moss'
      }
    ],
    hardwareCards
  });
  const secondaryBaseline = buildSchemaV2Baseline({
    terrariumId: terrariums.secondaryId,
    residents: [{ id: 'res-slate', name: 'Slate', species: 'Synthetic Skink', active: true }],
    primaryResidentId: 'res-slate',
    periods: [{
      resident_id: 'res-slate',
      start_at: '2026-02-01T00:00:00.000Z',
      end_at: null,
      arrival_date: '2026-02-01',
      departure_date: null,
      primary: true,
      recognition_namespace: 'rec-res-slate'
    }]
  });
  const referenceBaseline = buildSchemaV2Baseline({
    terrariumId: terrariums.referenceId,
    residents: [],
    primaryResidentId: null,
    periods: []
  });

  writePrivateFile(path.join(notesDir, terrariums.primaryId, 'enclosure_baseline.json'), `${JSON.stringify(primaryBaseline, null, 2)}\n`);
  writePrivateFile(path.join(notesDir, terrariums.secondaryId, 'enclosure_baseline.json'), `${JSON.stringify(secondaryBaseline, null, 2)}\n`);
  writePrivateFile(path.join(notesDir, terrariums.referenceId, 'enclosure_baseline.json'), `${JSON.stringify(referenceBaseline, null, 2)}\n`);
  for (const tid of [terrariums.primaryId, terrariums.secondaryId, terrariums.referenceId]) {
    writePrivateFile(path.join(notesDir, tid, 'config.json'), '{"temperatureUnit":"c"}\n');
  }
  return { activeResidentId, archivedResidentId, primaryBaseline, hardwareCards };
}

function seedSourceObservationsAndMedia(sourceEnv, primaryId) {
  const notesDir = sourceEnv.NOTES_DIR;
  const confirmedLine = Buffer.from(
    '{"timestamp":"2026-10-15T09:30:00.000Z","resident_sighted":true,"resident_confirmed":true,' +
    '"resident_notes":"Active on upper branch","custom_keeper_tag":"bw-c18-drill","substrate_check":"moist"}\r\n',
    'utf8'
  );
  const blankLine = Buffer.from('\r\n', 'utf8');
  const pendingCandidateLine = Buffer.from(
    '{"timestamp":"2026-10-15T10:15:00.000Z","resident_sighted":true,"candidate_only":true}\n',
    'utf8'
  );
  const caretakerLine = Buffer.from(
    '{"timestamp":"2026-10-15T11:00:00.000Z","type":"caretaker_note","note":"Synthetic misting nozzle check"}\n',
    'utf8'
  );
  const malformedLine = Buffer.from('{unclassified synthetic malformed observation row\n', 'utf8');
  const sourceObservationBytes = Buffer.concat([
    confirmedLine, blankLine, pendingCandidateLine, caretakerLine, malformedLine
  ]);
  const observationRelPath = path.join(primaryId, 'observations', '2026-10-15-observations.jsonl');
  writePrivateFile(path.join(notesDir, observationRelPath), sourceObservationBytes);

  const historicalReportRelPath = path.join(primaryId, 'observations', '2026-10-15-report.json');
  const historicalReportBytes = Buffer.from(
    `${JSON.stringify({ date: '2026-10-15', terrarium: primaryId, summary: 'Synthetic historical report' })}\n`,
    'utf8'
  );
  writePrivateFile(path.join(notesDir, historicalReportRelPath), historicalReportBytes);

  const uploadPhotoFilename = 'uploaded_2026-10-15T12-00-00-000Z.jpg';
  const uploadPhotoRelPath = path.join(primaryId, 'photos', uploadPhotoFilename);
  writePrivateFile(path.join(notesDir, uploadPhotoRelPath), VALID_JPEG_BYTES);
  writePrivateFile(
    path.join(sourceEnv.TIMELAPSE_DIR, '2026', '10', '15', 'cw_20261015_120000.jpg'),
    VALID_JPEG_BYTES
  );
  return {
    observationRelPath,
    pendingCandidateLine,
    historicalReportRelPath,
    historicalReportBytes,
    uploadPhotoFilename,
    uploadPhotoRelPath,
    uploadPhotoBytes: Buffer.from(VALID_JPEG_BYTES)
  };
}

function populateSourceInstallation(sourceEnv, terrariumOverrides = {}) {
  const terrariums = { ...DEFAULT_TERRARIUMS, ...terrariumOverrides };
  const sensorLabels = {
    primary: 'Canopy Upper',
    secondary: 'Basking Slate',
    reference: 'Room Ambient'
  };
  const notesDir = sourceEnv.NOTES_DIR;
  const registry = {
    default_terrarium: terrariums.primaryId,
    terrariums: [
      {
        id: terrariums.primaryId,
        name: terrariums.primaryName,
        theme: 'tropical',
        has_camera: true,
        has_sensors: true,
        role: 'animal',
        camera_prefix: 'cw_'
      },
      {
        id: terrariums.secondaryId,
        name: terrariums.secondaryName,
        theme: 'arid',
        has_camera: false,
        has_sensors: true,
        role: 'animal'
      },
      {
        id: terrariums.referenceId,
        name: terrariums.referenceName,
        theme: 'neutral',
        has_camera: false,
        has_sensors: true,
        role: 'reference'
      }
    ]
  };
  writePrivateFile(path.join(notesDir, 'terrariums.json'), `${JSON.stringify(registry, null, 2)}\n`);

  const baselineState = seedSourceBaselinesAndConfig(notesDir, terrariums, sensorLabels);
  const mediaState = seedSourceObservationsAndMedia(sourceEnv, terrariums.primaryId);
  seedCachedSensorHistory(notesDir, terrariums, sensorLabels);
  seedV10SensorAuthorityDb(path.join(sourceEnv.SENSOR_AUTHORITY_DIR, 'sensor-authority.db'), {
    terrariums,
    sensorLabels
  });
  seedExcludedSourceCanaries(notesDir, terrariums.primaryId);

  return {
    terrariums,
    sensorLabels,
    ...baselineState,
    ...mediaState,
    excludedPaths: [
      path.join('auth', 'experimental-features.json'),
      'safety-acceptance.json',
      'onboarding-checklist.json',
      'beta-privacy-consent.json',
      path.join(terrariums.primaryId, '.env'),
      path.join(terrariums.primaryId, 'device.key'),
      path.join(terrariums.primaryId, 'support.log'),
      path.join(terrariums.primaryId, '.keeper-reports', 'latest.json')
    ],
    encryptedExcludedPaths: [
      path.join('auth', 'backup-keys'),
      path.join('auth', 'backup-lifecycle')
    ],
    sourceCanaryStrings: [
      'bw-c18-source-secret-canary',
      'synthetic-private-key-canary',
      'synthetic-support-log-canary',
      'source-only-canary'
    ]
  };
}

async function seedLiveSourceCareLedgers(sourceClient, sourceEnv, fixture) {
  const { primaryId } = fixture.terrariums;
  const residentId = fixture.activeResidentId;
  const epoch = fixture.primaryBaseline.context_epoch;

  const noteText = 'Synthetic resident note verified across clean-host recovery.';
  const noteRes = await sourceClient.requestJson(
    'POST',
    `/api/resident-notes?terrarium=${encodeURIComponent(primaryId)}&resident_id=${encodeURIComponent(residentId)}`,
    {
      operation_id: crypto.randomUUID(),
      context_epoch: epoch,
      date: '2026-10-15',
      note: noteText
    }
  );
  if (noteRes.status !== 201) {
    throw new Error(`Failed seeding resident note (${noteRes.status}): ${noteRes.rawText}`);
  }

  const weightRes = await sourceClient.requestJson(
    'POST',
    `/api/resident-weights?terrarium=${encodeURIComponent(primaryId)}&resident_id=${encodeURIComponent(residentId)}`,
    {
      operation_id: crypto.randomUUID(),
      context_epoch: epoch,
      source_value: '42.5',
      source_unit: 'g',
      measured_date: '2026-10-15'
    }
  );
  if (weightRes.status !== 201) {
    throw new Error(`Failed seeding resident weight (${weightRes.status}): ${weightRes.rawText}`);
  }

  const lengthRes = await sourceClient.requestJson(
    'POST',
    `/api/resident-lengths?terrarium=${encodeURIComponent(primaryId)}&resident_id=${encodeURIComponent(residentId)}`,
    {
      operation_id: crypto.randomUUID(),
      context_epoch: epoch,
      measurement_type: 'svl',
      measurement_label: null,
      source_value: '120.5',
      source_unit: 'mm',
      measured_date: '2026-10-15'
    }
  );
  if (lengthRes.status !== 201) {
    throw new Error(`Failed seeding resident length (${lengthRes.status}): ${lengthRes.rawText}`);
  }

  const fullObsBytes = fs.readFileSync(path.join(sourceEnv.NOTES_DIR, fixture.observationRelPath));
  const candidateIdx = fullObsBytes.indexOf(fixture.pendingCandidateLine);
  if (candidateIdx === -1) {
    throw new Error('Expected pending candidate row missing from source observation file');
  }
  const expectedRestoredObservationBytes = Buffer.concat([
    fullObsBytes.subarray(0, candidateIdx),
    fullObsBytes.subarray(candidateIdx + fixture.pendingCandidateLine.length)
  ]);

  return {
    noteText,
    noteId: noteRes.body.note_id,
    weightRecord: weightRes.body.record,
    lengthRecord: lengthRes.body.record,
    expectedRestoredObservationBytes
  };
}

module.exports = {
  DEFAULT_TERRARIUMS,
  reserveUnreachablePiUrl,
  createNativeDataEnvironment,
  populateSourceInstallation,
  seedLiveSourceCareLedgers
};
