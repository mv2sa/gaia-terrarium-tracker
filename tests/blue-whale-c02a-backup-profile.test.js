'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const { readZipEntryBuffer, listZipEntries } = require('../lib/archive-helper');
const { readBackupManifest } = require('../lib/restore-preview');
const { restoreDla, openDla } = require('../lib/sensor-authority-dla');
const { createBackupHistoryReader } = require('../lib/sensor-backup-history');
const { createBackupArchiveToFile, snapshotBaselineFiles } = require('../lib/backup-export');
const { hashSensorPayload } = require('../lib/sensor-authority-canonical');
const {
  CREDENTIAL_DROP_CANARY,
  CUSTOM_REGISTERED_TERRARIUM,
  DELAYED_BEFORE_CUT,
  NOTES_JSONL_SENTINEL,
  POST_CUT_APPEND,
  captureDurableSourceRows,
  createGeneratedBackupComposeFixture,
  createBlueWhaleC02aFixture,
  makeBatch,
  makePrivateFile
} = require('./helpers/blue-whale-c02a-fixture');

const SELECTION = Object.freeze({
  format_version: 2,
  categories: ['core', 'observations', 'sensor_authority'],
  terrariums: [CUSTOM_REGISTERED_TERRARIUM, 'terra']
});

function binaryParser(response, callback) {
  const chunks = [];
  response.on('data', chunk => chunks.push(Buffer.from(chunk)));
  response.on('end', () => callback(null, Buffer.concat(chunks)));
  response.on('error', callback);
}

function jobId(index) {
  return `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

async function waitForExport(client, id, attempts = 250) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const response = await client.get(`/api/backup/export/jobs/${id}`);
    if (response.body?.status === 'ready' || response.body?.status === 'failed') return response.body;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error(`Generated C02-a export ${id} did not settle within ${attempts} event-loop turns.`);
}

async function exportAndDownload(mount, selection = SELECTION) {
  const queued = await mount.client.post('/api/backup/export/jobs').send(selection);
  expect(queued.status).toBe(202);
  expect(queued.body.job_id).toEqual(expect.any(String));

  const terminal = await waitForExport(mount.client, queued.body.job_id);
  expect(terminal.status).toBe('ready');
  const downloaded = await mount.client.get(`/api/backup/export/jobs/${queued.body.job_id}/download`)
    .buffer(true)
    .parse(binaryParser);
  expect(downloaded.status).toBe(200);
  expect(downloaded.headers['content-type']).toContain('application/zip');
  expect(Buffer.isBuffer(downloaded.body)).toBe(true);
  expect(downloaded.body.length).toBeGreaterThan(0);

  return { bytes: downloaded.body, jobId: queued.body.job_id, terminal };
}

function encodeSqlValue(value) {
  if (Buffer.isBuffer(value)) return { bufferHex: value.toString('hex') };
  if (typeof value === 'bigint') return { bigint: String(value) };
  return value;
}

function rowsFor(database, table, where = '', args = []) {
  const rows = database.prepare(`SELECT * FROM ${table}${where}`).all(...args)
    .map(row => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, encodeSqlValue(value)])));
  return rows.sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
}

function sourceEventRows(database) {
  return database.prepare(`
    SELECT e.rowid AS event_rowid,e.producer_id,e.generation_id,e.sequence,e.payload_hash,e.event_type,
      e.terrarium_id,e.label,e.config_revision_id,e.calibration_revision_id,e.observed_at_utc,
      e.original_timestamp,e.source_timezone,e.raw_value,e.raw_unit,e.calibrated_value,e.calibrated_unit,
      e.heater_state,e.heater_reason,g.range_end AS gap_range_end,g.reason AS gap_reason
    FROM sensor_events e LEFT JOIN sensor_gap_markers g USING(producer_id,generation_id,sequence)
    ORDER BY e.sequence
  `).all();
}

function physicalDlaEventRows(database) {
  return database.prepare(`
    SELECT e.event_rowid,e.producer_id,e.generation_id,e.sequence,e.payload_hash,e.event_type,
      e.terrarium_id,e.label,e.config_revision_id,e.calibration_revision_id,e.observed_at_utc,
      e.original_timestamp,e.source_timezone,e.raw_value,e.raw_unit,e.calibrated_value,e.calibrated_unit,
      e.heater_state,e.heater_reason,g.range_end AS gap_range_end,g.reason AS gap_reason
    FROM sensor_events e LEFT JOIN sensor_gap_markers g USING(producer_id,generation_id,sequence)
    ORDER BY e.sequence
  `).all();
}

function sourceEventTuple(event, rowid) {
  return {
    event_rowid: rowid,
    ...event,
    payload_hash: hashSensorPayload(event),
    raw_value: event.raw_value ?? null,
    raw_unit: event.raw_unit ?? null,
    calibrated_value: event.calibrated_value ?? null,
    calibrated_unit: event.calibrated_unit ?? null,
    gap_range_end: event.gap_range_end ?? null,
    gap_reason: event.gap_reason ?? null,
    heater_state: event.heater_state ?? null,
    heater_reason: event.heater_reason ?? null
  };
}

function findDlaDb(root) {
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const candidate = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(candidate);
      else if (entry.name === 'dla.sqlite') return candidate;
    }
  }
  return null;
}

async function materializeDownloadedArchive({ fixture, bytes, manifest, archiveJobIndex, readChunk }) {
  return restoreDla({
    manifest,
    readChunk: readChunk || (entryPath => readZipEntryBuffer(bytes, entryPath)),
    recoveryRoot: fixture.recoveryRoot,
    recoveryId: `c02a${String(archiveJobIndex).padStart(28, '0')}`,
    archiveSha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    jobId: jobId(archiveJobIndex),
    protectedRoots: {
      authorityDir: fixture.authorityDir,
      liveDir: fixture.authorityDir,
      notesDir: fixture.notesDir,
      authDir: fixture.authDir,
      mediaDir: fixture.mediaDir
    },
    fs,
    Database
  });
}

function runGeneratedBackupProfileChecker(fixture, { historySource, controlsValue } = {}) {
  const checkerFixture = createGeneratedBackupComposeFixture({
    root: fixture.root,
    historySource,
    controlsValue
  });
  const result = require('../scripts/check-compose-env').run({
    argv: checkerFixture.argv,
    ...checkerFixture.runOptions
  });
  const recoveryConfig = fixture.makeRecoveryConfig(checkerFixture.runtimeEnv);
  return { checkerFixture, result, recoveryConfig };
}

const EXPECTED_ORIGINAL_EVENTS = Object.freeze([
  {
    producer_id: 'producer-a', generation_id: 'generation-a', sequence: 1, event_type: 'reading',
    terrarium_id: 'terra', label: 'temp', config_revision_id: 'config-a', calibration_revision_id: 'calibration-a',
    observed_at_utc: '2026-10-01T12:00:00.000Z', original_timestamp: '2026-10-01T12:00:00.000Z',
    source_timezone: 'UTC', raw_value: 26.5, raw_unit: 'C', calibrated_value: 26.5, calibrated_unit: 'C'
  },
  {
    producer_id: 'producer-a', generation_id: 'generation-a', sequence: 2, event_type: 'gap_marker',
    terrarium_id: 'terra', label: 'temp', config_revision_id: 'config-a', calibration_revision_id: 'calibration-a',
    observed_at_utc: '2026-10-01T12:01:00.000Z', original_timestamp: '2026-10-01T12:01:00.000Z',
    source_timezone: 'UTC', gap_range_end: 4, gap_reason: 'outbox_quota'
  },
  {
    producer_id: 'producer-a', generation_id: 'generation-a', sequence: 5, event_type: 'heater_marker',
    terrarium_id: 'terra', label: 'temp', config_revision_id: 'config-a', calibration_revision_id: 'calibration-a',
    observed_at_utc: '2026-10-01T12:02:00.000Z', original_timestamp: '2026-10-01T12:02:00.000Z',
    source_timezone: 'UTC', heater_state: 'active', heater_reason: 'dry_down'
  }
]);

describe('BW-C02-a generated BACKUP qualification', () => {
  test.each([
    ['server history with controls unset', 'server', undefined],
    ['server history with explicit controls off', 'server', '0'],
    ['Pi history with controls unset', 'pi', undefined],
    ['Pi history with explicit controls off', 'pi', '0']
  ])('real BACKUP checker validates %s and composes the real generated V10/G2 recovery source', async (_label, historySource, controlsValue) => {
    const fixture = await createBlueWhaleC02aFixture();
    try {
      const { checkerFixture, result, recoveryConfig } = runGeneratedBackupProfileChecker(fixture, {
        historySource,
        controlsValue
      });
      expect(result.sensorHistoryProfile).toBe('backup');
      expect(result.composeFiles).toEqual([
        path.join(checkerFixture.cwd, 'docker-compose.yml'),
        path.join(checkerFixture.cwd, 'docker-compose.internal.yml'),
        path.join(checkerFixture.cwd, 'docker-compose.sensor-recovery.yml')
      ]);
      expect(checkerFixture.execCalls).toEqual([
        {
          command: 'docker',
          args: checkerFixture.overlayArgs,
          options: { cwd: checkerFixture.cwd, encoding: 'utf8' }
        },
        {
          command: 'docker',
          args: checkerFixture.baselineArgs,
          options: { cwd: checkerFixture.cwd, encoding: 'utf8' }
        }
      ]);
      expect(result).not.toHaveProperty('env');
      expect(result).not.toHaveProperty('effectiveEnv');
      expect(JSON.stringify(checkerFixture.loggerCalls)).not.toContain(checkerFixture.hostRecoveryRoot);
      expect(JSON.stringify(checkerFixture.loggerCalls)).not.toContain('SENSOR_AUTHORITY_ARCHIVE_ENABLED');
      expect(recoveryConfig).toMatchObject({
        archiveEnabled: true,
        sourceOperational: true,
        recoveryRoot: '/data/sensor-recovery'
      });
      expect(recoveryConfig.recoveryPort).not.toBeNull();
      expect(recoveryConfig.snapshotProvider).toEqual(expect.any(Function));
    } finally {
      await fixture.cleanup();
    }
  }, 20000);

  test('public generated export/download restores DLA history with independent source, lineage and cutoff evidence', async () => {
    let g2HeldAttempt = null;
    let afterCutSourceRows = null;
    let postCutIngest = null;
    let postCutSnapshotFacts = null;
    const postCutBatch = makeBatch(POST_CUT_APPEND, 'c02a-post-cut-append');
    const tripwire = jest.fn(() => { throw new Error('Generated BACKUP qualification attempted a forbidden outbound/control side effect.'); });
    const originalFetch = global.fetch;
    const fetchTripwire = jest.fn(() => { throw new Error('Generated BACKUP qualification must not call fetch.'); });

    const fixture = await createBlueWhaleC02aFixture({
      onG2Held: ({ service }) => {
        const lock = service.open().prepare('SELECT phase FROM sensor_writer_coordinator WHERE singleton=1').get();
        let admissionError = null;
        let admissionAccepted = false;
        try {
          const release = service.admitIngest();
          release();
          admissionAccepted = true;
        } catch (error) {
          admissionError = { code: error.code, retryable: error.retryable };
        }
        let heldIngestResult = null;
        let heldIngestError = null;
        try {
          heldIngestResult = service.ingest(postCutBatch);
        } catch (error) {
          heldIngestError = { code: error.code, retryable: error.retryable };
        }
        g2HeldAttempt = {
          lockPhase: lock?.phase,
          admissionAccepted,
          admissionError,
          heldIngestResult,
          heldIngestError
        };
      },
      afterSnapshot: ({ service, snapshotDb }) => {
        postCutSnapshotFacts = {
          delayedEventPresent: Boolean(snapshotDb.prepare('SELECT 1 FROM sensor_events WHERE sequence=6').get()),
          postCutEventAbsent: !snapshotDb.prepare('SELECT 1 FROM sensor_events WHERE sequence=7').get(),
          liveCoordinatorReleased: !service.open().prepare('SELECT 1 FROM sensor_writer_coordinator WHERE singleton=1').get()
        };
        const release = service.admitIngest();
        try {
          postCutIngest = service.ingest(postCutBatch, release.lease);
        } finally {
          release();
        }
        afterCutSourceRows = captureDurableSourceRows(service.open());
      }
    });

    try {
      if (typeof originalFetch === 'function') global.fetch = fetchTripwire;
      const { checkerFixture, result } = runGeneratedBackupProfileChecker(fixture, {
        historySource: 'server',
        controlsValue: '0'
      });
      expect(result.sensorHistoryProfile).toBe('backup');
      expect(result.composeFiles).toEqual([
        path.join(checkerFixture.cwd, 'docker-compose.yml'),
        path.join(checkerFixture.cwd, 'docker-compose.internal.yml'),
        path.join(checkerFixture.cwd, 'docker-compose.sensor-recovery.yml')
      ]);
      expect(result).not.toHaveProperty('env');
      expect(result).not.toHaveProperty('effectiveEnv');
      expect(JSON.stringify(checkerFixture.loggerCalls)).not.toContain(checkerFixture.hostRecoveryRoot);

      const mount = fixture.mount({
        recoveryEnv: checkerFixture.runtimeEnv,
        extraDeps: {
          outboundRequest: tripwire,
          sendPiCommand: tripwire,
          executeHardwareControl: tripwire,
          publishHeaterCommand: tripwire
        }
      });
      expect(mount.sensorRecoveryConfig).toMatchObject({
        archiveEnabled: true,
        sourceOperational: true,
        recoveryRoot: '/data/sensor-recovery'
      });

      const sourceDb = fixture.sourceService.open();
      const sourceRowsBeforeExport = fixture.captureDurableSourceRows();
      const preCutSourceEvents = sourceEventRows(sourceDb);
      const expectedPreCut = [
        ...EXPECTED_ORIGINAL_EVENTS.map((event, index) => sourceEventTuple(event, index + 1)),
        sourceEventTuple(DELAYED_BEFORE_CUT, 4)
      ];
      expect(preCutSourceEvents).toEqual(expectedPreCut);
      expect(sourceRowsBeforeExport.sensor_events).toHaveLength(4);
      const notesBeforeExport = fixture.readNotesSentinel();

      const downloaded = await exportAndDownload(mount);

      expect(g2HeldAttempt).toEqual({
        lockPhase: 'held',
        admissionAccepted: false,
        admissionError: { code: 'SENSOR_AUTHORITY_MAINTENANCE', retryable: true },
        heldIngestResult: null,
        heldIngestError: { code: 'SENSOR_AUTHORITY_MAINTENANCE', retryable: true }
      });
      expect(postCutSnapshotFacts).toEqual({
        delayedEventPresent: true,
        postCutEventAbsent: true,
        liveCoordinatorReleased: true
      });
      expect(postCutIngest).toMatchObject({ acknowledged: true, committedThroughSequence: 7 });
      expect(afterCutSourceRows.sensor_events).toHaveLength(5);
      expect(afterCutSourceRows.sensor_events.some(row => row.sequence === 7)).toBe(true);
      expect(afterCutSourceRows.sensor_events.filter(row => row.sequence !== 7))
        .toEqual(sourceRowsBeforeExport.sensor_events);
      expect(afterCutSourceRows.sensor_events.filter(row => row.sequence === 7)).toHaveLength(1);
      for (const table of Object.keys(sourceRowsBeforeExport).filter(name => name !== 'sensor_events')) {
        expect(afterCutSourceRows[table]).toEqual(sourceRowsBeforeExport[table]);
      }

      const manifest = await readBackupManifest(downloaded.bytes, { sensorAuthorityArchiveEnabled: true });
      expect(manifest.selection).toEqual({
        terrariums: [CUSTOM_REGISTERED_TERRARIUM, 'terra'],
        categories: ['core', 'observations', 'sensor_authority']
      });
      expect(manifest.sensor_authority).toBeDefined();

      const entries = await listZipEntries(downloaded.bytes);
      const entryNames = entries.map(entry => entry.name);
      expect(entryNames).toContain('sensor-authority/manifest.json');
      expect(entryNames).toContain('sensor-authority/companion-v2.json');
      expect(entryNames).toContain('notes/terra/observations/2026-10-01-observations.jsonl');
      expect(entryNames.some(name => /(?:\.sqlite(?:$|-)|\.db$|-wal$|-shm$|\.validation)/i.test(name))).toBe(false);
      expect(entryNames.some(name => name.includes('sensor_node_credentials'))).toBe(false);

      for (const entry of entries) {
        const bytes = await readZipEntryBuffer(downloaded.bytes, entry.name);
        expect(bytes.includes(Buffer.from(CREDENTIAL_DROP_CANARY, 'utf8'))).toBe(false);
        expect(bytes.includes(Buffer.from('SQLite format 3', 'ascii'))).toBe(false);
      }
      expect(await readZipEntryBuffer(downloaded.bytes, 'notes/terra/observations/2026-10-01-observations.jsonl'))
        .toEqual(NOTES_JSONL_SENTINEL);
      expect(fixture.readNotesSentinel()).toEqual(notesBeforeExport);

      const restored = await materializeDownloadedArchive({
        fixture,
        bytes: downloaded.bytes,
        manifest,
        archiveJobIndex: 41
      });
      expect(restored).toMatchObject({ replayed: false });
      const dlaPath = findDlaDb(fixture.recoveryRoot);
      expect(dlaPath).toBeTruthy();
      expect(fs.statSync(path.dirname(dlaPath)).mode & 0o777).toBe(0o700);
      expect(fs.statSync(dlaPath).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.dirname(dlaPath)).uid).toBe(process.getuid());
      expect(fs.statSync(dlaPath).uid).toBe(process.getuid());

      const dla = openDla({ dbPath: dlaPath, Database, fs });
      try {
        const physicalEvents = physicalDlaEventRows(dla);
        expect(physicalEvents).toEqual(preCutSourceEvents.map(({ event_rowid, ...event }) => ({
          event_rowid,
          ...event
        })));
        expect(physicalEvents.map(row => row.sequence)).toEqual([1, 2, 5, 6]);
        expect(physicalEvents.some(row => row.sequence === 7)).toBe(false);

        const physicalGap = physicalEvents.find(row => row.event_type === 'gap_marker');
        expect(physicalGap).toMatchObject({ sequence: 2, gap_range_end: 4, gap_reason: 'outbox_quota' });
        const physicalHeater = physicalEvents.find(row => row.event_type === 'heater_marker');
        expect(physicalHeater).toMatchObject({ sequence: 5, heater_state: 'active', heater_reason: 'dry_down' });

        const configBytes = Buffer.from('{"channel":0,"terrarium":"terra","label":"temp"}', 'utf8');
        const calibrationBytes = Buffer.from('{"temp_offset_c":0,"humidity_offset_pct":0}', 'utf8');
        const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
        const sourceConfig = sourceRowsBeforeExport.sensor_config_revisions.find(row => row.revision_id === 'config-a');
        const sourceCalibration = sourceRowsBeforeExport.sensor_calibration_revisions.find(row => row.revision_id === 'calibration-a');
        const dlaConfig = dla.prepare('SELECT * FROM sensor_config_revisions WHERE revision_id=?').get('config-a');
        const dlaCalibration = dla.prepare('SELECT * FROM sensor_calibration_revisions WHERE revision_id=?').get('calibration-a');
        expect(sourceConfig).toBeDefined();
        expect(sourceCalibration).toBeDefined();
        expect(Buffer.from(sourceConfig.payload_json, 'utf8')).toEqual(configBytes);
        expect(Buffer.from(dlaConfig.payload_json, 'utf8')).toEqual(configBytes);
        expect(sourceConfig.payload_hash).toBe(sha256(configBytes));
        expect(dlaConfig.payload_hash).toBe(sha256(configBytes));
        expect(Buffer.from(sourceCalibration.payload_json, 'utf8')).toEqual(calibrationBytes);
        expect(Buffer.from(dlaCalibration.payload_json, 'utf8')).toEqual(calibrationBytes);
        expect(sourceCalibration.payload_hash).toBe(sha256(calibrationBytes));
        expect(dlaCalibration.payload_hash).toBe(sha256(calibrationBytes));

        const generationBinding = dla.prepare(`SELECT producer_id,generation_id,config_revision_id,calibration_revision_id
          FROM sensor_generation_revisions WHERE producer_id='producer-a' AND generation_id='generation-a'`).get();
        expect(generationBinding).toEqual({
          producer_id: 'producer-a',
          generation_id: 'generation-a',
          config_revision_id: 'config-a',
          calibration_revision_id: 'calibration-a'
        });
        for (const event of physicalEvents) {
          expect(event).toMatchObject({
            producer_id: generationBinding.producer_id,
            generation_id: generationBinding.generation_id,
            config_revision_id: generationBinding.config_revision_id,
            calibration_revision_id: generationBinding.calibration_revision_id
          });
        }

        const dlaPremap = dla.prepare(`SELECT producer_id,generation_id,sequence,payload_hash,event_type
          FROM sensor_migration_premap_exclusions`).all();
        const expectedPremap = [{
          producer_id: fixture.premapIdentity.producer_id,
          generation_id: fixture.premapIdentity.generation_id,
          sequence: fixture.premapIdentity.sequence,
          payload_hash: fixture.premapIdentity.payload_hash,
          event_type: fixture.premapIdentity.event_type
        }];
        expect(dlaPremap).toEqual(expectedPremap);
        expect(physicalEvents.some(row => row.sequence === fixture.premapIdentity.sequence)).toBe(true);

        const seriesId = fixture.generated.seriesId;
        expect(rowsFor(dla, 'sensor_logical_name_events', ' WHERE series_id=?', [seriesId]))
          .toEqual(sourceRowsBeforeExport.sensor_logical_name_events.filter(row => row.series_id === seriesId));
        expect(rowsFor(dla, 'sensor_logical_purpose_events', ' WHERE series_id=?', [seriesId]))
          .toEqual(sourceRowsBeforeExport.sensor_logical_purpose_events.filter(row => row.series_id === seriesId));
        expect(rowsFor(dla, 'sensor_logical_purpose_requests', ' WHERE series_id=?', [seriesId]))
          .toEqual(sourceRowsBeforeExport.sensor_logical_purpose_requests.filter(row => row.series_id === seriesId));
        expect(dla.prepare(`SELECT prior_name,new_name,prior_version,new_version
          FROM sensor_logical_name_events WHERE series_id=?`).all(seriesId)).toEqual([{
          prior_name: 'temp', new_name: 'Ambient Temperature', prior_version: 1, new_version: 2
        }]);
        expect(dla.prepare(`SELECT prior_purpose,new_purpose,prior_version,new_version
          FROM sensor_logical_purpose_events WHERE series_id=?`).all(seriesId)).toEqual([{
          prior_purpose: 'temp', new_purpose: 'Basking Area', prior_version: 1, new_version: 2
        }]);
      } finally {
        dla.close();
      }

      const reader = createBackupHistoryReader({
        dbPath: dlaPath,
        registry: fixture.registry,
        backupCutoff: manifest.sensor_authority.context.snapshot_time,
        Database,
        fs
      });
      try {
        expect(reader.readiness).toMatchObject({
          historicalReadReady: true,
          liveIngestReady: false,
          hardwareReady: false
        });
        const history = reader.listEvents({
          terrariumId: 'terra',
          from: '2026-09-30T00:00:00.000Z',
          to: '2026-10-02T00:00:00.000Z',
          limit: 20
        });
        expect(history.nextCursor).toBeNull();
        expect(history.rows.map(row => row.sequence)).toEqual([6, 2, 5]);
        expect(history.rows.map(row => row.event_type)).toEqual(['reading', 'gap_marker', 'heater_marker']);
        expect(history.rows[0]).toMatchObject({
          observed_at_utc: DELAYED_BEFORE_CUT.observed_at_utc,
          raw_value: DELAYED_BEFORE_CUT.raw_value,
          calibrated_value: DELAYED_BEFORE_CUT.calibrated_value
        });
        expect(history.rows[1]).toMatchObject({ gap_range_end: 4, gap_reason: 'outbox_quota' });
        expect(history.rows[2]).toMatchObject({ heater_state: 'active', heater_reason: 'dry_down' });
        expect(history.rows.some(row => row.sequence === 1 || row.sequence === 7)).toBe(false);
        expect(reader.historyPresence({ probes: [{ channel: 0, terrarium: 'terra', label: 'temp' }] }))
          .toMatchObject({ probes: [{ has_history: true, last: DELAYED_BEFORE_CUT.observed_at_utc }] });
        expect(reader.listEvents({
          terrariumId: CUSTOM_REGISTERED_TERRARIUM,
          from: '2026-09-30T00:00:00.000Z',
          to: '2026-10-02T00:00:00.000Z'
        })).toEqual({ rows: [], nextCursor: null });
        expect(() => reader.listEvents({
          terrariumId: 'unknown-habitat',
          from: '2026-09-30T00:00:00.000Z',
          to: '2026-10-02T00:00:00.000Z'
        })).toThrow(expect.objectContaining({ code: 'SENSOR_TERRARIUM_UNKNOWN' }));
        expect(() => reader.logicalSeriesResolver.resolveDescriptor({
          producerId: 'producer-a', terrariumId: 'unknown-habitat', version: 2
        })).toThrow(expect.objectContaining({ code: 'SENSOR_TERRARIUM_UNKNOWN' }));

        const projectedSeries = reader.listLogicalSeries({ version: 2 }).series
          .find(series => series.series_id === fixture.generated.seriesId);
        expect(projectedSeries).toMatchObject({
          terrarium_id: 'terra',
          recorded_label: 'temp',
          name: 'Ambient Temperature',
          purpose: 'Basking Area',
          name_version: 2,
          purpose_version: 2
        });
        expect(reader.logicalSeriesResolver.resolveDescriptor({ producerId: 'producer-a', version: 2 }))
          .toMatchObject({
            series_id: fixture.generated.seriesId,
            name: 'Ambient Temperature',
            purpose: 'Basking Area',
            purpose_version: 2,
            metadata_status: 'resolved'
          });
      } finally {
        reader.close();
      }

      expect(fixture.captureDurableSourceRows()).toEqual(afterCutSourceRows);
      expect(fixture.readNotesSentinel()).toEqual(notesBeforeExport);
      expect(tripwire).not.toHaveBeenCalled();
      expect(fetchTripwire).not.toHaveBeenCalled();
    } finally {
      if (typeof originalFetch === 'function') global.fetch = originalFetch;
      await fixture.cleanup();
    }
  }, 30000);

  test('unknown explicit terrariums, authority subsets, and missing Core fail before export', async () => {
    const fixture = await createBlueWhaleC02aFixture();
    try {
      const mount = fixture.mount();
      expect(mount.sensorRecoveryConfig).toMatchObject({ archiveEnabled: true, sourceOperational: true });

      const unknown = await mount.client.post('/api/backup/export/jobs').send({
        format_version: 2,
        categories: ['core', 'sensor_authority'],
        terrariums: ['unknown-habitat']
      });
      expect(unknown.status).toBe(400);
      expect(unknown.body.code).toBe('BACKUP_SELECTION_UNKNOWN_TERRARIUM');

      const subset = await mount.client.post('/api/backup/export/jobs').send({
        format_version: 2,
        categories: ['core', 'sensor_authority'],
        terrariums: ['terra']
      });
      expect(subset.status).toBe(400);
      expect(subset.body.code).toBe('BACKUP_SELECTION_SENSOR_AUTHORITY_FULL_REGISTRY_REQUIRED');

      const missingCore = await mount.client.post('/api/backup/export/jobs').send({
        format_version: 2,
        categories: ['sensor_authority'],
        terrariums: ['terra', CUSTOM_REGISTERED_TERRARIUM]
      });
      expect(missingCore.status).toBe(400);
      expect(missingCore.body.code).toBe('BACKUP_SELECTION_SENSOR_AUTHORITY_REQUIRES_CORE');
      expect(mount.router.backupExportJobs.size).toBe(0);
    } finally {
      await fixture.cleanup();
    }
  }, 15000);

  test.each(['missing', 'corrupt'])('%s downloaded authority chunk blocks DLA publication and preserves foreign state', async failureKind => {
    const fixture = await createBlueWhaleC02aFixture();
    try {
      const mount = fixture.mount();
      const downloaded = await exportAndDownload(mount);
      const manifest = await readBackupManifest(downloaded.bytes, { sensorAuthorityArchiveEnabled: true });
      const eventsTable = manifest.sensor_authority.tables.find(table => table.source === 'sensor_events');
      expect(eventsTable?.chunks?.length).toBeGreaterThan(0);
      const brokenChunkPath = eventsTable.chunks[0].path;

      const foreignSentinel = path.join(fixture.recoveryRoot, 'foreign-c02a-sentinel.txt');
      const foreignBytes = Buffer.from('foreign recovery state: preserve exactly\n', 'utf8');
      makePrivateFile(foreignSentinel, foreignBytes);

      const readChunk = async entryPath => {
        const bytes = await readZipEntryBuffer(downloaded.bytes, entryPath);
        if (entryPath !== brokenChunkPath) return bytes;
        if (failureKind === 'missing') {
          const missing = new Error('fixture downloaded chunk is missing');
          missing.code = 'ENOENT';
          throw missing;
        }
        const corrupt = Buffer.from(bytes);
        corrupt[0] = corrupt[0] === 0x7b ? 0x5b : 0x7b;
        return corrupt;
      };

      await expect(materializeDownloadedArchive({
        fixture,
        bytes: downloaded.bytes,
        manifest,
        archiveJobIndex: failureKind === 'missing' ? 52 : 53,
        readChunk
      })).rejects.toMatchObject({ code: 'DLA_ARCHIVE_INVALID', category: 'source_state' });
      expect(findDlaDb(fixture.recoveryRoot)).toBeNull();
      expect(fs.readFileSync(foreignSentinel)).toEqual(foreignBytes);
    } finally {
      await fixture.cleanup();
    }
  }, 25000);

  test('existing quota failure cannot publish a downloadable profile and cleanup preserves foreign state', async () => {
    const fixture = await createBlueWhaleC02aFixture();
    try {
      const limitedArchiveFile = options => createBackupArchiveToFile({
        ...options,
        ports: {
          ...options.ports,
          quotaRules: { maxFileBytes: 1, maxTotalBytes: 1 }
        }
      });
      const mount = fixture.mount({ createArchiveFile: limitedArchiveFile });
      const foreignSentinel = path.join(mount.router.backupExportStagingDir, 'foreign-c02a-sentinel.txt');
      const foreignBytes = Buffer.from('foreign export staging entry\n', 'utf8');
      makePrivateFile(foreignSentinel, foreignBytes);

      const queued = await mount.client.post('/api/backup/export/jobs').send(SELECTION);
      expect(queued.status).toBe(202);
      const terminal = await waitForExport(mount.client, queued.body.job_id);
      expect(terminal.status).toBe('failed');
      expect(terminal.error.code).toBe('BACKUP_V2_LIMIT_EXCEEDED');

      const download = await mount.client.get(`/api/backup/export/jobs/${queued.body.job_id}/download`);
      expect(download.status).toBe(409);
      expect(download.body.job.status).toBe('failed');
      expect(fs.readFileSync(foreignSentinel)).toEqual(foreignBytes);
      expect(fs.existsSync(path.join(mount.router.backupExportStagingDir, `backup-export-${queued.body.job_id}.zip`))).toBe(false);
    } finally {
      await fixture.cleanup();
    }
  }, 20000);

  test('supported archive cancellation settles owned staging without deleting foreign state', async () => {
    const fixture = await createBlueWhaleC02aFixture();
    const controller = new AbortController();
    const scratchDir = path.join(fixture.stagingParent, 'cancel-capture');
    const tmpPath = path.join(fixture.stagingParent, 'cancel.zip.tmp');
    const destPath = path.join(fixture.stagingParent, 'cancel.zip');
    const foreignSentinel = path.join(fixture.stagingParent, 'foreign-cancel-sentinel.txt');
    const foreignBytes = Buffer.from('foreign cancellation state\n', 'utf8');
    makePrivateFile(path.join(fixture.notesDir, 'terra', 'reports', 'bounded-cancel-fixture.txt'), Buffer.alloc(128 * 1024, 0x61));
    makePrivateFile(foreignSentinel, foreignBytes);
    let checkCount = 0;

    try {
      await expect(createBackupArchiveToFile({
        notesDir: fixture.notesDir,
        registry: fixture.registry,
        selection: {
          format_version: 2,
          categories: ['core', 'reports'],
          terrariums: ['terra', CUSTOM_REGISTERED_TERRARIUM]
        },
        tmpPath,
        destPath,
        scratchDir,
        ports: {
          snapshotBaselineFiles,
          check: () => {
            checkCount += 1;
            if (checkCount === 1) controller.abort();
          }
        },
        signal: controller.signal
      })).rejects.toMatchObject({ code: 'ABORT_ERR', name: 'AbortError' });

      expect(controller.signal.aborted).toBe(true);
      expect(checkCount).toBeGreaterThan(0);
      expect(fs.existsSync(scratchDir)).toBe(false);
      expect(fs.existsSync(tmpPath)).toBe(false);
      expect(fs.existsSync(destPath)).toBe(false);
      expect(fs.readFileSync(foreignSentinel)).toEqual(foreignBytes);
    } finally {
      await fixture.cleanup();
    }
  }, 15000);
});
