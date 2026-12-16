'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const Database = require('better-sqlite3');
const { evaluateSensorRetentionPreview } = require('../lib/backup-sensor-retention-preview');
const {
  inspectSensorAuthorityInventoryReadOnly,
  inspectSensorAuthorityInventoryReadOnlyAsync,
  inspectMigrationState,
  inspectTransitionFences,
  inspectWatermarkGaps
} = require('../lib/backup-sensor-retention-inventory');
const {
  inspectSensorBackupProofDestinationAsync,
  verifySensorBackupArchiveBuffer,
  parseTableChunkRows,
  buildLineagesFromVerifiedTables,
  openPrivateDirRoot
} = require('../lib/backup-sensor-retention-proof');
const { createZipBuffer, iterateZipEntries } = require('../lib/archive-helper');
const { hashSensorPayload } = require('../lib/sensor-authority-canonical');
const {
  createSensorRetentionFixture,
  exportVerifiedProofArchive,
  insertReadingEvent,
  snapshotDirectoryHashes
} = require('./helpers/sensor-retention-preview-fixture');

const NOW_MS = Date.parse('2026-01-01T00:00:00.000Z');
const CUTOFF = '2025-06-01T00:00:00.000Z';

describe('real V10 read-only sensor authority inventory and cryptographic DLA proof binding', () => {
  const roots = [];
  function track(fixture) {
    roots.push(fixture.root);
    return fixture;
  }
  afterEach(() => {
    for (const root of roots.splice(0)) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('verifies real DLA backup archive proof end-to-end with zero DB byte mutation', async () => {
    const fixture = track(createSensorRetentionFixture({ walMode: true }));
    const exported = await exportVerifiedProofArchive(fixture, { destinationId: 'dest-a', scheduled: true });

    // Record exact SHA-256 of every file in authorityDir BEFORE read-only inspection
    const beforeHashes = snapshotDirectoryHashes(fixture.authorityDir);

    const authority = await inspectSensorAuthorityInventoryReadOnlyAsync({
      dbPath: fixture.dbPath,
      Database,
      registeredTerrariumIds: fixture.registry.terrariums.map(t => t.id)
    });
    expect(authority).toMatchObject({
      status: 'ok',
      fail_closed_reason: null,
      schema_version: 10,
      maintenance_lock_active: false,
      migration_state: 'none'
    });
    expect(authority.series.map(s => `${s.terrarium_id}:${s.label}`).sort())
      .toEqual(['paludarium-north:canopy-temp', 'vivarium-west:floor-humidity']);

    const proofRes = await inspectSensorBackupProofDestinationAsync({
      destination: { id: 'dest-a', label: 'Primary NAS', root: fixture.destDir },
      allowReadOnlyRoot: true,
      enforceDestinationId: true
    });
    expect(proofRes.destination).toMatchObject({
      destination_id: 'dest-a',
      status: 'ok',
      fail_closed_reason: null,
      verified_proofs: 1,
      unverified_proofs: 0
    });
    expect(proofRes.verifiedProofs).toHaveLength(1);
    expect(proofRes.verifiedProofs[0]).toMatchObject({
      verified: true,
      archive_sha256: exported.sha256,
      dla_root: exported.manifest.sensor_authority.dla_root
    });

    const preview = evaluateSensorRetentionPreview({
      request: { policy: { older_than_iso: CUTOFF } },
      authority,
      proofs: proofRes.verifiedProofs,
      proofDestinations: [proofRes.destination],
      unverifiedProofs: proofRes.unverifiedProofs,
      restoreAnchorsInspected: true,
      nowMs: NOW_MS
    });

    expect(preview).toMatchObject({
      status: 'ok',
      read_only: true,
      apply_supported: false,
      automatic_deletion_enabled: false
    });
    expect(preview.totals).toMatchObject({
      terrariums_inspected: 2,
      series_inspected: 2,
      series_fail_closed: 0,
      total_events: 14,
      protected_events: 7,
      candidate_events: 7,
      candidate_generations: 2
    });
    const north = preview.series.find(s => s.terrarium_id === 'paludarium-north');
    expect(north.candidates[0]).toMatchObject({
      producer_id: 'prod-north-1',
      generation_id: 'gen-north-1',
      fence: 1,
      sequence_start: 1,
      sequence_end: 5,
      row_count: 5
    });
    expect(north.calibration_revisions).toEqual({
      protected_ids: ['cal-north-new'],
      unreferenced_after_prune_ids: ['cal-north-old'],
      prune_eligible: false
    });

    const west = preview.series.find(s => s.terrarium_id === 'vivarium-west');
    expect(west.candidates[0]).toMatchObject({
      producer_id: 'prod-west-1',
      generation_id: 'gen-west-1',
      fence: 1,
      sequence_start: 1,
      sequence_end: 2,
      row_count: 2
    });
    expect(west.calibration_revisions.protected_ids).toEqual(['cal-west-1']);

    // Prove ZERO bytes changed on the live SQLite DB and sidecars!
    const afterHashes = snapshotDirectoryHashes(fixture.authorityDir);
    expect(afterHashes).toEqual(beforeHashes);
  }, 15000);

  test('copies active uncheckpointed WAL + SHM sidecars from an open writer with zero byte mutation on all three files', async () => {
    const fixture = track(createSensorRetentionFixture({ walMode: true }));
    // Hold a live WAL writer open with auto-checkpointing disabled so uncheckpointed data stays in -wal
    const writer = new Database(fixture.dbPath);
    try {
      writer.pragma('journal_mode = WAL');
      writer.pragma('wal_autocheckpoint = 0');
      insertReadingEvent(writer, {
        producerId: 'prod-north-1', generationId: 'gen-north-1', sequence: 11,
        terrariumId: 'paludarium-north', label: 'canopy-temp',
        configRevId: 'cfg-north-1', calRevId: 'cal-north-new',
        observedAtUtc: '2025-12-31T23:00:00.000Z', rawValue: 25.2, calibratedValue: 25.3
      });
      const walPath = `${fixture.dbPath}-wal`;
      const shmPath = `${fixture.dbPath}-shm`;
      fs.chmodSync(walPath, 0o600);
      fs.chmodSync(shmPath, 0o600);
      expect(fs.existsSync(walPath)).toBe(true);
      expect(fs.existsSync(shmPath)).toBe(true);
      expect(fs.statSync(walPath).size).toBeGreaterThan(0);

      const liveFiles = [fixture.dbPath, walPath, shmPath];
      const beforeMeta = liveFiles.map(file => ({
        mode: fs.statSync(file).mode & 0o777,
        mtimeMs: fs.statSync(file).mtimeMs
      }));
      const beforeHashes = snapshotDirectoryHashes(fixture.authorityDir);
      expect(Object.keys(beforeHashes)).toEqual(
        expect.arrayContaining(['sensor-authority.db', 'sensor-authority.db-wal', 'sensor-authority.db-shm'])
      );

      const authority = await inspectSensorAuthorityInventoryReadOnlyAsync({
        dbPath: fixture.dbPath,
        Database,
        registeredTerrariumIds: fixture.registry.terrariums.map(t => t.id)
      });
      expect(authority.status).toBe('ok');
      const north = authority.series.find(s => s.terrarium_id === 'paludarium-north');
      expect(north.generations[0].events.map(e => e.sequence)).toContain(11);

      // All three live files (.db, -wal, -shm) must remain byte-for-byte, mode, and mtime identical
      expect(snapshotDirectoryHashes(fixture.authorityDir)).toEqual(beforeHashes);
      liveFiles.forEach((file, idx) => {
        expect(fs.statSync(file).mode & 0o777).toBe(beforeMeta[idx].mode);
        expect(fs.statSync(file).mtimeMs).toBe(beforeMeta[idx].mtimeMs);
      });
    } finally {
      writer.close();
    }
  });

  test('rejects live authority snapshot when a rollback journal file is present without mutating live files', async () => {
    const fixture = track(createSensorRetentionFixture({ walMode: false }));
    const journalPath = `${fixture.dbPath}-journal`;
    fs.writeFileSync(journalPath, Buffer.from('rollback-journal-sentinel'), { mode: 0o600 });
    const beforeHashes = snapshotDirectoryHashes(fixture.authorityDir);

    const authority = await inspectSensorAuthorityInventoryReadOnlyAsync({
      dbPath: fixture.dbPath,
      Database,
      registeredTerrariumIds: fixture.registry.terrariums.map(t => t.id)
    });
    expect(authority.fail_closed_reason).toBe('authority_db_changed');
    expect(snapshotDirectoryHashes(fixture.authorityDir)).toEqual(beforeHashes);
  });

  test('fails closed when backup archive is tampered, corrupt, encrypted, missing sensor_authority, or lineage-mismatched', async () => {
    const fixture = track(createSensorRetentionFixture());
    const exported = await exportVerifiedProofArchive(fixture, { destinationId: 'dest-a', scheduled: false });

    // 1. Tamper 1 byte in ZIP archive -> archive_sha256_mismatch
    const rawZip = fs.readFileSync(exported.archivePath);
    const tampered = Buffer.from(rawZip);
    tampered[tampered.length - 1] ^= 0xff;
    fs.writeFileSync(exported.archivePath, tampered, { mode: 0o600 });

    const tamperedRes = await inspectSensorBackupProofDestinationAsync({
      destination: { id: 'dest-a', label: 'NAS', root: fixture.destDir },
      allowReadOnlyRoot: true
    });
    expect(tamperedRes.verifiedProofs).toHaveLength(0);
    expect(tamperedRes.unverifiedProofs[0].reason).toBe('archive_sha256_mismatch');
    expect(tamperedRes.destination.fail_closed_reason).toBe('corrupt_proof_inventory');

    // 2. Restore valid zip, then tamper receipt source.kind to managed (encrypted) -> proof_encrypted_uninspectable
    fs.writeFileSync(exported.archivePath, rawZip, { mode: 0o600 });
    const receipt = JSON.parse(fs.readFileSync(exported.receiptPath, 'utf8'));
    receipt.source.kind = 'managed';
    fs.writeFileSync(exported.receiptPath, JSON.stringify(receipt), { mode: 0o600 });
    const encRes = await inspectSensorBackupProofDestinationAsync({
      destination: { id: 'dest-a', label: 'NAS', root: fixture.destDir },
      allowReadOnlyRoot: true
    });
    expect(encRes.verifiedProofs).toHaveLength(0);
    expect(encRes.unverifiedProofs[0].reason).toBe('proof_encrypted_uninspectable');

    // 3. Archive without sensor_authority category is skipped (not applicable -> 0 verified proofs -> fail_closed_unproven)
    fs.unlinkSync(exported.archivePath);
    fs.unlinkSync(exported.receiptPath);
    await exportVerifiedProofArchive(fixture, {
      destinationId: 'dest-a',
      attemptId: '00000000-0000-4000-8000-000000000002',
      scheduled: false,
      includeSensorAuthority: false
    });
    const noSensorRes = await inspectSensorBackupProofDestinationAsync({
      destination: { id: 'dest-a', label: 'NAS', root: fixture.destDir },
      allowReadOnlyRoot: true
    });
    expect(noSensorRes.verifiedProofs).toHaveLength(0);
    expect(noSensorRes.destination.status).toBe('empty');

    const authority = inspectSensorAuthorityInventoryReadOnly({ dbPath: fixture.dbPath, Database });
    const preview = evaluateSensorRetentionPreview({
      request: { policy: { older_than_iso: CUTOFF } },
      authority,
      proofs: noSensorRes.verifiedProofs,
      nowMs: NOW_MS
    });
    expect(preview.status).toBe('fail_closed');
    expect(preview.totals.candidate_events).toBe(0);

    // 4. Lineage mismatch: export proof from fixture A (fence 1), evaluate against fixture B (fence 2)
    const fixtureB = track(createSensorRetentionFixture({ northFence: 2 }));
    const goodDest = path.join(fixture.root, 'good-dest');
    fs.mkdirSync(goodDest, { mode: 0o700 });
    await exportVerifiedProofArchive(fixture, {
      destinationId: 'dest-a',
      attemptId: '00000000-0000-4000-8000-000000000003',
      targetDestDir: goodDest
    });
    const goodProofs = await inspectSensorBackupProofDestinationAsync({
      destination: { id: 'dest-a', label: 'NAS', root: goodDest },
      allowReadOnlyRoot: true
    });
    const authB = inspectSensorAuthorityInventoryReadOnly({ dbPath: fixtureB.dbPath, Database });
    const mismatchPreview = evaluateSensorRetentionPreview({
      request: { policy: { older_than_iso: CUTOFF } },
      authority: authB,
      proofs: goodProofs.verifiedProofs,
      nowMs: NOW_MS
    });
    const northB = mismatchPreview.series.find(s => s.terrarium_id === 'paludarium-north');
    expect(northB.fail_closed_reason).toBe('proof_lineage_mismatch');
    expect(northB.candidate_events_count).toBe(0);
  }, 15000);

  test('detects maintenance lock, incomplete migration, unresolved transition, and unrecorded sequence gap in real SQLite', () => {
    // 1. Maintenance lock in sensor_writer_coordinator
    const maintFix = track(createSensorRetentionFixture({
      customizeDb: db => {
        db.prepare(
          'INSERT INTO sensor_writer_coordinator VALUES (1,?,?,?,?,?,?,?,?)'
        ).run('op-maint-1', 'operator', 'retention', 'all', 'held', 1000, 1000, null);
      }
    }));
    const maintAuth = inspectSensorAuthorityInventoryReadOnly({ dbPath: maintFix.dbPath, Database });
    expect(maintAuth.maintenance_lock_active).toBe(true);
    expect(evaluateSensorRetentionPreview({
      request: { policy: { older_than_iso: CUTOFF } },
      authority: maintAuth,
      nowMs: NOW_MS
    }).fail_closed_reason).toBe('maintenance_lock_active');

    // 2. Incomplete migration checkpoints (only phase 1 of 5)
    const migFix = track(createSensorRetentionFixture({
      customizeDb: db => {
        const h = 'a'.repeat(64);
        db.prepare('INSERT INTO sensor_activation_authorizations VALUES (?,?,?,?,?,?,?,?)')
          .run('act-1', 'node-1', 9999999999, 'art', h, h, 'cred-1', 100);
        db.prepare(
          'INSERT INTO sensor_migration_checkpoints VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
        ).run(
          'mig-op-1', 'premap-retired', null, 'prefence_rehearsal',
          h, h, h, 'legacy', 'Etc/UTC', 'ambiguous-reject_nonexistent-reject',
          h, h, h, h, h, h, 0, 0, h, 0, h, 0, null, 'act-1', h, null, null, 100
        );
      }
    }));
    const migAuth = inspectSensorAuthorityInventoryReadOnly({ dbPath: migFix.dbPath, Database });
    expect(migAuth.migration_state).toBe('incomplete');
    expect(evaluateSensorRetentionPreview({
      request: { policy: { older_than_iso: CUTOFF } },
      authority: migAuth,
      nowMs: NOW_MS
    }).fail_closed_reason).toBe('migration_incomplete');

    // 3. Unresolved sequence gap (hole between seq 10 and seq 12)
    const gapFix = track(createSensorRetentionFixture({
      customizeDb: db => {
        insertReadingEvent(db, {
          producerId: 'prod-north-1', generationId: 'gen-north-1', sequence: 12,
          terrariumId: 'paludarium-north', label: 'canopy-temp',
          configRevId: 'cfg-north-1', calRevId: 'cal-north-new',
          observedAtUtc: '2025-12-31T22:00:00.000Z'
        });
      }
    }));
    const gapAuth = inspectSensorAuthorityInventoryReadOnly({ dbPath: gapFix.dbPath, Database });
    const gapPreview = evaluateSensorRetentionPreview({
      request: { policy: { older_than_iso: CUTOFF } },
      authority: gapAuth,
      nowMs: NOW_MS
    });
    expect(gapPreview.series.find(s => s.terrarium_id === 'paludarium-north').fail_closed_reason).toBe('unresolved_gap_window');

    // 4. Staged generation / unresolved transition
    const stageFix = track(createSensorRetentionFixture({
      customizeDb: db => {
        db.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)')
          .run('prod-north-1', 'gen-north-staged', 'paludarium-north', 'canopy-temp', 2, 'staged', 'capture', 300);
      }
    }));
    const stageAuth = inspectSensorAuthorityInventoryReadOnly({ dbPath: stageFix.dbPath, Database });
    expect(stageAuth.series.find(s => s.terrarium_id === 'paludarium-north').unresolved_transition).toBe(true);

    // 5. inspectMigrationState handles multiple operations safely
    const fakeDb = { prepare: () => ({ iterate: () => [{ operation_id: 'a' }, { operation_id: 'b' }][Symbol.iterator]() }) };
    expect(inspectMigrationState(fakeDb)).toBe('incomplete');

    // 6. Live DB event whose canonical contents no longer match its stored payload_hash fails closed
    const tamperedLiveFix = track(createSensorRetentionFixture({
      customizeDb: db => {
        db.prepare('UPDATE sensor_events SET calibrated_value = calibrated_value + 5.0 WHERE producer_id=? AND sequence=1')
          .run('prod-north-1');
      }
    }));
    const tamperedLiveAuth = inspectSensorAuthorityInventoryReadOnly({ dbPath: tamperedLiveFix.dbPath, Database });
    expect(tamperedLiveAuth.fail_closed_reason).toBe('authority_schema_invalid');

    // 7. Live DB event whose (terrarium_id, label) scope mismatches its generation fails closed instead of being silently dropped
    const mismatchedScopeFix = track(createSensorRetentionFixture({
      customizeDb: db => {
        db.prepare('UPDATE sensor_events SET label = ? WHERE producer_id=? AND sequence=10')
          .run('mismatched-label', 'prod-north-1');
      }
    }));
    const mismatchedScopeAuth = inspectSensorAuthorityInventoryReadOnly({ dbPath: mismatchedScopeFix.dbPath, Database });
    expect(mismatchedScopeAuth.fail_closed_reason).toBe('authority_schema_invalid');

    // 8. Live DB non-heater producer missing sensor_logical_memberships fails closed (never infers series_id by scope)
    const missingLiveMemFix = track(createSensorRetentionFixture());
    const dbMissingMem = new Database(missingLiveMemFix.dbPath);
    try {
      dbMissingMem.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)')
        .run('prod-orphan', 'node-1', 'paludarium-north', 'canopy-temp', 300);
      dbMissingMem.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)')
        .run('prod-orphan', 'gen-orphan', 'paludarium-north', 'canopy-temp', 2, 'retired', 'capture', 300);
      insertReadingEvent(dbMissingMem, {
        producerId: 'prod-orphan', generationId: 'gen-orphan', sequence: 1,
        terrariumId: 'paludarium-north', label: 'canopy-temp',
        configRevId: 'cfg-north-1', calRevId: 'cal-north-old',
        observedAtUtc: '2025-01-01T00:00:00.000Z'
      });
    } finally {
      dbMissingMem.close();
    }
    fs.chmodSync(missingLiveMemFix.dbPath, 0o600);
    expect(inspectSensorAuthorityInventoryReadOnly({ dbPath: missingLiveMemFix.dbPath, Database }).fail_closed_reason)
      .toBe('authority_schema_invalid');

    // 9. Live DB sensor_logical_memberships with scope mismatch against sensor_producers fails closed
    const badLiveMemFix = track(createSensorRetentionFixture());
    const dbBadMem = new Database(badLiveMemFix.dbPath);
    try {
      const northSeriesId = dbBadMem.prepare("SELECT series_id FROM sensor_logical_series WHERE recorded_label='canopy-temp'").get().series_id;
      dbBadMem.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)')
        .run('prod-mismatch', 'node-1', 'paludarium-north', 'different-label', 300);
      dbBadMem.prepare('INSERT INTO sensor_logical_memberships VALUES (?,?,?,?,?,?)')
        .run(northSeriesId, 'prod-mismatch', 'paludarium-north', 'canopy-temp', 'restore', 300);
    } finally {
      dbBadMem.close();
    }
    fs.chmodSync(badLiveMemFix.dbPath, 0o600);
    expect(inspectSensorAuthorityInventoryReadOnly({ dbPath: badLiveMemFix.dbPath, Database }).fail_closed_reason)
      .toBe('authority_schema_invalid');

    // 9b. Live DB sensor_logical_memberships with scope mismatch against sensor_logical_series fails closed
    const badSeriesMemFix = track(createSensorRetentionFixture());
    const dbBadSeriesMem = new Database(badSeriesMemFix.dbPath);
    try {
      const northSeriesId = dbBadSeriesMem.prepare("SELECT series_id FROM sensor_logical_series WHERE recorded_label='canopy-temp'").get().series_id;
      dbBadSeriesMem.prepare('INSERT INTO sensor_logical_memberships VALUES (?,?,?,?,?,?)')
        .run(northSeriesId, 'prod-mismatched-series', 'paludarium-north', 'wrong-label', 'restore', 300);
    } finally {
      dbBadSeriesMem.close();
    }
    fs.chmodSync(badSeriesMemFix.dbPath, 0o600);
    expect(inspectSensorAuthorityInventoryReadOnly({ dbPath: badSeriesMemFix.dbPath, Database }).fail_closed_reason)
      .toBe('authority_schema_invalid');

    // 10. Heater series (series_id: null) and a second retired producer bound by sensor_logical_memberships both load cleanly
    const heaterAndRetiredFix = track(createSensorRetentionFixture({
      customizeDb: db => {
        const northSeriesId = db.prepare("SELECT series_id FROM sensor_logical_series WHERE recorded_label='canopy-temp'").get().series_id;
        db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)')
          .run('prod-north-old', 'node-1', 'paludarium-north', 'canopy-temp', 50);
        db.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)')
          .run('prod-north-old', 'gen-north-old', 'paludarium-north', 'canopy-temp', 1, 'retired', 'capture', 50);
        db.prepare('INSERT INTO sensor_logical_memberships VALUES (?,?,?,?,?,?)')
          .run(northSeriesId, 'prod-north-old', 'paludarium-north', 'canopy-temp', 'v9_seed', 50);
        insertReadingEvent(db, {
          producerId: 'prod-north-old', generationId: 'gen-north-old', sequence: 1,
          terrariumId: 'paludarium-north', label: 'canopy-temp',
          configRevId: 'cfg-north-1', calRevId: 'cal-north-old',
          observedAtUtc: '2024-06-01T00:00:00.000Z'
        });

        const hCfg = Buffer.from(JSON.stringify({ channel: 7, terrarium: 'paludarium-north', label: 'heater' }));
        const hCal = Buffer.from(JSON.stringify({ temp_offset_c: 0, humidity_offset_pct: 0 }));
        const hCfgHash = crypto.createHash('sha256').update(hCfg).digest('hex');
        const hCalHash = crypto.createHash('sha256').update(hCal).digest('hex');
        db.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)')
          .run('prod-heater-1', 'node-1', 'paludarium-north', 'heater', 60);
        db.prepare('INSERT INTO sensor_config_revisions VALUES (?,?,?,?,?,?)')
          .run('cfg-heater-1', 'paludarium-north', 'heater', hCfg.toString(), hCfgHash, 60);
        db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)')
          .run('cal-heater-1', 'paludarium-north', 'heater', hCal.toString(), hCalHash, 60);
        db.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)')
          .run('prod-heater-1', 'gen-heater-1', 'paludarium-north', 'heater', 1, 'active', 'capture', 60);
        insertReadingEvent(db, {
          producerId: 'prod-heater-1', generationId: 'gen-heater-1', sequence: 1,
          terrariumId: 'paludarium-north', label: 'heater', eventType: 'heater_marker',
          configRevId: 'cfg-heater-1', calRevId: 'cal-heater-1',
          observedAtUtc: '2025-12-31T23:00:00.000Z', heaterState: 'on', heaterReason: 'below_target'
        });
      }
    }));
    const hrAuth = inspectSensorAuthorityInventoryReadOnly({ dbPath: heaterAndRetiredFix.dbPath, Database });
    expect(hrAuth.status).toBe('ok');
    const northTemp = hrAuth.series.find(s => s.terrarium_id === 'paludarium-north' && s.label === 'canopy-temp');
    expect(northTemp.generations.map(g => g.producer_id).sort()).toEqual(['prod-north-1', 'prod-north-old']);
    const northHeater = hrAuth.series.find(s => s.terrarium_id === 'paludarium-north' && s.label === 'heater');
    expect(northHeater).toMatchObject({ series_id: null, series_status: 'heater' });
    expect(northHeater.generations.map(g => g.producer_id)).toEqual(['prod-heater-1']);
  });

  test('enforces scan row/archive/deadline budgets and yields cleanly during async inspection', async () => {
    const fixture = track(createSensorRetentionFixture());
    const exported = await exportVerifiedProofArchive(fixture, { destinationId: 'dest-a' });

    // Row budget overflow on DB scan
    const rowOverflow = await inspectSensorAuthorityInventoryReadOnlyAsync({
      dbPath: fixture.dbPath,
      Database,
      maxRows: 2
    });
    expect(rowOverflow.fail_closed_reason).toBe('inventory_budget_exceeded');

    // Deadline overflow on DB scan
    let tick = NOW_MS;
    const dbTimeout = await inspectSensorAuthorityInventoryReadOnlyAsync({
      dbPath: fixture.dbPath,
      Database,
      nowFn: () => { tick += 500; return tick; },
      maxDurationMs: 100
    });
    expect(dbTimeout.fail_closed_reason).toBe('inventory_budget_exceeded');

    // Async yielding count on DB scan
    let dbYields = 0;
    const yieldedDb = await inspectSensorAuthorityInventoryReadOnlyAsync({
      dbPath: fixture.dbPath,
      Database,
      yieldEvery: 1,
      yieldSliceMs: 10000,
      yieldFn: () => new Promise(resolve => setImmediate(() => { dbYields++; resolve(); }))
    });
    expect(yieldedDb.status).toBe('ok');
    expect(dbYields).toBeGreaterThan(5);

    // Proof destination budget overflow (row budget + archive budget + async yielding)
    const proofRowOverflow = await inspectSensorBackupProofDestinationAsync({
      destination: { id: 'dest-a', label: 'NAS', root: fixture.destDir },
      allowReadOnlyRoot: true,
      maxRows: 2
    });
    expect(proofRowOverflow.destination.fail_closed_reason).toBe('inventory_budget_exceeded');
    expect(proofRowOverflow.verifiedProofs).toEqual([]);

    const proofArchiveOverflow = await inspectSensorBackupProofDestinationAsync({
      destination: { id: 'dest-a', label: 'NAS', root: fixture.destDir },
      allowReadOnlyRoot: true,
      maxArchives: 0
    });
    expect(proofArchiveOverflow.destination.fail_closed_reason).toBe('inventory_budget_exceeded');

    // Proof byte budget must reject BEFORE allocating the archive buffer
    const archiveSize = fs.statSync(exported.archivePath).size;
    const allocSpy = jest.spyOn(Buffer, 'alloc');
    try {
      const proofByteOverflow = await inspectSensorBackupProofDestinationAsync({
        destination: { id: 'dest-a', label: 'NAS', root: fixture.destDir },
        allowReadOnlyRoot: true,
        maxBytes: Math.max(1, archiveSize - 1)
      });
      expect(proofByteOverflow.destination.fail_closed_reason).toBe('inventory_budget_exceeded');
      expect(allocSpy.mock.calls.some(([sz]) => sz === archiveSize)).toBe(false);
    } finally {
      allocSpy.mockRestore();
    }

    let proofYields = 0;
    const yieldedProof = await inspectSensorBackupProofDestinationAsync({
      destination: { id: 'dest-a', label: 'NAS', root: fixture.destDir },
      allowReadOnlyRoot: true,
      yieldEvery: 1,
      yieldSliceMs: 10000,
      yieldFn: () => new Promise(resolve => setImmediate(() => { proofYields++; resolve(); }))
    });
    expect(yieldedProof.verifiedProofs).toHaveLength(1);
    expect(proofYields).toBeGreaterThan(5);
  }, 15000);

  test('rejects unsafe permissions, missing DB, corrupt schema, non-readonly handle, and malformed ZIP archives', async () => {
    const fixture = track(createSensorRetentionFixture());

    // Unsafe group-readable DB fails closed
    fs.chmodSync(fixture.dbPath, 0o644);
    expect(inspectSensorAuthorityInventoryReadOnly({ dbPath: fixture.dbPath, Database }).fail_closed_reason)
      .toBe('authority_db_unreadable');
    fs.chmodSync(fixture.dbPath, 0o600);

    // Non-V10 SQLite DB fails closed with authority_schema_invalid
    const badDbPath = path.join(fixture.authorityDir, 'bad.db');
    const badDb = new Database(badDbPath);
    badDb.exec('CREATE TABLE t (x INTEGER)');
    badDb.close();
    fs.chmodSync(badDbPath, 0o600);
    expect(inspectSensorAuthorityInventoryReadOnly({ dbPath: badDbPath, Database }).fail_closed_reason)
      .toBe('authority_schema_invalid');

    // Writable openReadOnlyDb handle is refused
    const memWritable = new Database(':memory:');
    expect(inspectSensorAuthorityInventoryReadOnly({ openReadOnlyDb: () => memWritable }).fail_closed_reason)
      .toBe('authority_db_unreadable');

    // Unavailable proof destination directory fails closed
    const missingDest = await inspectSensorBackupProofDestinationAsync({
      destination: { id: 'dest-x', label: 'Missing', root: path.join(fixture.root, 'no-such-dir') },
      allowReadOnlyRoot: true
    });
    expect(missingDest.destination.fail_closed_reason).toBe('destination_unavailable');

    // Unexpected / orphan files in proof destination are flagged in unverifiedProofs
    fs.writeFileSync(path.join(fixture.destDir, 'stray.txt'), 'x', { mode: 0o600 });
    fs.writeFileSync(path.join(fixture.destDir, 'backup-delivery-00000000-0000-4000-8000-000000000010.tmp'), 'x', { mode: 0o600 });
    fs.writeFileSync(path.join(fixture.destDir, 'backup-delivery-00000000-0000-4000-8000-000000000011.zip'), 'x', { mode: 0o600 });
    const orphanRes = await inspectSensorBackupProofDestinationAsync({
      destination: { id: 'dest-a', label: 'NAS', root: fixture.destDir },
      allowReadOnlyRoot: true
    });
    expect(orphanRes.unverifiedProofs.map(u => u.reason)).toEqual(
      expect.arrayContaining(['unexpected_entry', 'incomplete_artifact'])
    );

    // Direct corrupt ZIP buffer rejection
    const { buffer: noManifestZip, sha256: noManifestSha } = await createZipBuffer([{ name: 'other.txt', content: 'hi' }]);
    await expect(verifySensorBackupArchiveBuffer({
      zipBuffer: noManifestZip,
      proofId: 'p1',
      sourceKind: 'manual_delivery',
      expectedArchiveSha256: noManifestSha,
      receiptSha256: crypto.createHash('sha256').update('r').digest('hex'),
      verifiedAt: '2026-01-01T00:00:00.000Z'
    })).rejects.toMatchObject({ code: 'SENSOR_PROOF_REJECTED', proofReason: 'manifest_invalid' });

    const invalidZipBuf = Buffer.from('not-a-zip');
    await expect(verifySensorBackupArchiveBuffer({
      zipBuffer: invalidZipBuf,
      proofId: 'p2',
      sourceKind: 'manual_delivery',
      expectedArchiveSha256: crypto.createHash('sha256').update(invalidZipBuf).digest('hex'),
      receiptSha256: crypto.createHash('sha256').update('r').digest('hex'),
      verifiedAt: '2026-01-01T00:00:00.000Z'
    })).rejects.toMatchObject({ code: 'SENSOR_PROOF_REJECTED', proofReason: 'archive_corrupt' });
  });

  test('covers resolved durable gap_marker in real DLA proof, openReadOnlyDb, concurrent DB change, and migration/transition/watermark/metadata checks', async () => {
    // 1. Real SQLite + real DLA archive containing a durable resolved gap_marker
    const gapFixture = track(createSensorRetentionFixture({
      customizeDb: db => {
        // Append gap_marker at seq 11..13 followed by recovery reading at seq 14
        insertReadingEvent(db, {
          producerId: 'prod-north-1', generationId: 'gen-north-1', sequence: 11,
          terrariumId: 'paludarium-north', label: 'canopy-temp',
          configRevId: 'cfg-north-1', calRevId: 'cal-north-new',
          observedAtUtc: '2025-12-31T21:00:00.000Z',
          eventType: 'gap_marker', gapRangeEnd: 13, gapReason: 'sensor_reset'
        });
        insertReadingEvent(db, {
          producerId: 'prod-north-1', generationId: 'gen-north-1', sequence: 14,
          terrariumId: 'paludarium-north', label: 'canopy-temp',
          configRevId: 'cfg-north-1', calRevId: 'cal-north-new',
          observedAtUtc: '2025-12-31T22:00:00.000Z'
        });
      }
    }));
    const exportedGap = await exportVerifiedProofArchive(gapFixture, { destinationId: 'dest-a', scheduled: true });
    const gapProofs = await inspectSensorBackupProofDestinationAsync({
      destination: { id: 'dest-a', label: 'NAS', root: gapFixture.destDir },
      allowReadOnlyRoot: true
    });
    expect(gapProofs.verifiedProofs).toHaveLength(1);
    const northLineage = gapProofs.verifiedProofs[0].lineages.find(l => l.terrarium_id === 'paludarium-north');
    expect(northLineage.events_by_sequence.get('11')).toMatchObject({
      event_type: 'gap_marker', gap_range_end: 13, gap_reason: 'sensor_reset'
    });

    // 2. Valid openReadOnlyDb with query_only=ON succeeds; invalid schema fails closed
    const roDb = new Database(gapFixture.dbPath, { readonly: true });
    roDb.pragma('query_only=ON');
    const roAuth = inspectSensorAuthorityInventoryReadOnly({ openReadOnlyDb: () => roDb });
    expect(roAuth.status).toBe('ok');

    const badRoDb = new Database(':memory:');
    badRoDb.pragma('query_only=ON');
    expect(inspectSensorAuthorityInventoryReadOnly({ openReadOnlyDb: () => badRoDb }).fail_closed_reason)
      .toBe('authority_schema_invalid');

    // 3. Concurrent DB change mid-copy fails closed with authority_db_changed
    let lstatCalls = 0;
    const changingFs = {
      ...fs,
      lstatSync(target, opts) {
        const res = fs.lstatSync(target, opts);
        if (String(target).endsWith('sensor-authority.db')) {
          lstatCalls++;
          if (lstatCalls >= 2) {
            return new Proxy(res, {
              get(obj, prop) {
                if (prop === 'mtimeNs') return obj.mtimeNs + 1n;
                const v = obj[prop];
                return typeof v === 'function' ? v.bind(obj) : v;
              }
            });
          }
        }
        return res;
      }
    };
    expect(inspectSensorAuthorityInventoryReadOnly({ dbPath: gapFixture.dbPath, Database, fs: changingFs }).fail_closed_reason)
      .toBe('authority_db_changed');

    // 4. Direct unit proof of inspectMigrationState (completed vs bad hash vs mismatched columns vs mismatched watermarks)
    const h = 'a'.repeat(64);
    const makeCp = (phase, parent, role, extra = {}) => ({
      rowid: 1, operation_id: 'op1', phase, parent_phase: parent, artifact_role: role,
      activation_id: 'act1', verification_root_sha256: role === 'gate3c_verification' ? h : null,
      committed_at_ms: 100, snapshot_sha256: h, ...extra
    });
    const fullCps = [
      makeCp('premap-retired', null, 'prefence_rehearsal'),
      makeCp('epoch-transitioned', 'premap-retired', 'prefence_rehearsal'),
      makeCp('pre-apply', 'epoch-transitioned', 'postfence_final'),
      makeCp('import-complete', 'pre-apply', 'postfence_final'),
      makeCp('gate3c-verified', 'import-complete', 'gate3c_verification')
    ];
    const wm = [{ producer_id: 'p1', generation_id: 'g1', final_sequence: 10 }];
    const mockMigDb = ({ cps = fullCps, actWm = wm, epWm = wm, gateWm = wm } = {}) => ({
      prepare: sql => ({
        iterate: () => {
          if (sql.includes('DISTINCT operation_id')) return [{ operation_id: 'op1' }][Symbol.iterator]();
          if (sql.includes('FROM sensor_migration_checkpoints')) return cps[Symbol.iterator]();
          if (sql.includes('sensor_activation_old_watermarks')) return actWm[Symbol.iterator]();
          if (sql.includes("phase='epoch-transitioned'")) return epWm[Symbol.iterator]();
          return gateWm[Symbol.iterator]();
        }
      })
    });
    expect(inspectMigrationState(mockMigDb())).toBe('completed');
    expect(inspectMigrationState(mockMigDb({ cps: [...fullCps.slice(0, 4), makeCp('gate3c-verified', 'import-complete', 'gate3c_verification', { verification_root_sha256: 'bad' })] }))).toBe('incomplete');
    expect(inspectMigrationState(mockMigDb({ cps: [...fullCps.slice(0, 4), makeCp('gate3c-verified', 'import-complete', 'gate3c_verification', { snapshot_sha256: 'b'.repeat(64) })] }))).toBe('incomplete');
    expect(inspectMigrationState(mockMigDb({ gateWm: [] }))).toBe('incomplete');

    // 5. Direct unit proof of inspectTransitionFences & inspectWatermarkGaps (including recovered retired gen)
    const mockTransDb = {
      prepare: sql => ({
        iterate: () => {
          if (sql.includes('sensor_assignment_operations')) return [{ operation_id: 'op-u', node_id: 'node-u' }][Symbol.iterator]();
          if (sql.includes('sensor_assignment_entries')) return [{ terrarium: 't1', label: 'temp' }][Symbol.iterator]();
          if (sql.includes('sensor_assignment_request_probes')) return [{ terrarium: 't2', label: 'hum' }][Symbol.iterator]();
          if (sql.includes('sensor_assignment_request_resets')) return [{ terrarium: 't3', label: 'co2' }][Symbol.iterator]();
          if (sql.includes('sensor_assignment_scope_reservations')) return [{ terrarium: 't4', label: 'lux' }][Symbol.iterator]();
          if (sql.includes('sensor_generations')) return [{ terrarium_id: 't5', label: 'soil' }][Symbol.iterator]();
          return [{ terrarium_id: 't6', recorded_label: 'water' }][Symbol.iterator]();
        }
      })
    };
    const fences = inspectTransitionFences(mockTransDb);
    expect(fences.unresolvedNodeIds.has('node-u')).toBe(true);
    expect(fences.unresolvedScopes.size).toBe(6);

    const mockWmDb = {
      prepare: sql => ({
        get: (producerId) => ({ val: producerId === 'p-recovered' ? 10 : 5 }),
        iterate: () => {
          if (sql.includes('sensor_assignment_closing_watermarks')) {
            return [
              { producer_id: 'p1', generation_id: 'g1', server_max_sequence: 5, final_sequence: 10 },
              { producer_id: 'p-recovered', generation_id: 'g-rec', server_max_sequence: 5, final_sequence: 10 }
            ][Symbol.iterator]();
          }
          return [{ producer_id: 'p2', generation_id: 'g2', final_sequence: 8 }][Symbol.iterator]();
        }
      })
    };
    const gapped = inspectWatermarkGaps(mockWmDb);
    expect(gapped.has('p1\0g1')).toBe(true);
    expect(gapped.has('p-recovered\0g-rec')).toBe(false);
    expect(gapped.has('p2\0g2')).toBe(true);

    // 6. Tampered DLA inner manifest, companion, and chunk NDJSON inside a re-packed ZIP archive
    const origEntries = [];
    for await (const entry of iterateZipEntries(fs.readFileSync(exportedGap.archivePath))) {
      const chunks = [];
      for await (const c of await entry.openReadStream()) chunks.push(c);
      origEntries.push({ name: entry.name, buffer: Buffer.concat(chunks) });
    }
    const repackAndCheck = async (mutateFn, expectedReason) => {
      const cloned = origEntries.map(e => ({ name: e.name, buffer: Buffer.from(e.buffer) }));
      mutateFn(cloned);
      const { buffer, sha256: zipSha } = await createZipBuffer(cloned);
      await expect(verifySensorBackupArchiveBuffer({
        zipBuffer: buffer,
        proofId: 'tamper-test',
        sourceKind: 'scheduled_cycle',
        expectedArchiveSha256: zipSha,
        receiptSha256: h,
        verifiedAt: '2026-01-01T00:00:00.000Z'
      })).rejects.toMatchObject({ code: 'SENSOR_PROOF_REJECTED', proofReason: expectedReason });
    };

    // Inner DLA manifest differs from outer backup-manifest.json
    await repackAndCheck(entries => {
      const inner = entries.find(e => e.name === 'sensor-authority/manifest.json');
      inner.buffer = Buffer.concat([inner.buffer, Buffer.from(' ')]);
    }, 'dla_manifest_mismatch');

    // Tampered DLA chunk fails manifest chunk SHA-256 validation
    await repackAndCheck(entries => {
      const chunk = entries.find(e => e.name === 'sensor-authority/sensor_events/0001.ndjson');
      chunk.buffer[0] ^= 0x01;
    }, 'dla_manifest_invalid');

    // Malformed outer manifest JSON fails manifest_invalid
    await repackAndCheck(entries => {
      const outer = entries.find(e => e.name === 'backup-manifest.json');
      outer.buffer = Buffer.from('{bad json');
    }, 'manifest_invalid');

    // Receipt JSON parse failure, invalid receipt metadata, size mismatch, unreadable mode, partial_unverified, truncation, and root mismatch
    const badDest = path.join(gapFixture.root, 'bad-dest');
    fs.mkdirSync(badDest, { mode: 0o700 });
    const id1 = '00000000-0000-4000-8000-000000000021';
    const id2 = '00000000-0000-4000-8000-000000000022';
    const id3 = '00000000-0000-4000-8000-000000000023';
    const id4 = '00000000-0000-4000-8000-000000000024';
    fs.writeFileSync(path.join(badDest, `backup-delivery-${id1}.zip`), 'x', { mode: 0o600 });
    fs.writeFileSync(path.join(badDest, `backup-delivery-${id1}.receipt.json`), '{broken', { mode: 0o600 });
    fs.writeFileSync(path.join(badDest, `backup-delivery-${id2}.zip`), 'x', { mode: 0o600 });
    fs.writeFileSync(path.join(badDest, `backup-delivery-${id2}.receipt.json`), JSON.stringify({ version: 2 }), { mode: 0o600 });
    fs.writeFileSync(path.join(badDest, `backup-delivery-${id3}.zip`), 'x', { mode: 0o600 });
    fs.writeFileSync(path.join(badDest, `backup-delivery-${id3}.receipt.json`), JSON.stringify({
      version: 1, attempt_id: id3, destination: { id: 'dest-a' },
      source: { sha256: h, bytes: 99, archive_version: 2 },
      verification: { outcome: 'verified', verified_at: '2026-01-01T00:00:00.000Z' }
    }), { mode: 0o600 });
    fs.writeFileSync(path.join(badDest, `backup-delivery-${id4}.zip`), 'x', { mode: 0o644 });
    fs.writeFileSync(path.join(badDest, `backup-delivery-${id4}.receipt.json`), JSON.stringify({
      version: 1, attempt_id: id4, destination: { id: 'dest-a' },
      source: { sha256: h, bytes: 1, archive_version: 2 },
      verification: { outcome: 'verified', verified_at: '2026-01-01T00:00:00.000Z' }
    }), { mode: 0o600 });
    fs.writeFileSync(path.join(badDest, '.retention-pins.json'), '{}', { mode: 0o600 });
    const badDestRes = await inspectSensorBackupProofDestinationAsync({
      destination: { id: 'dest-a', label: 'Bad', root: badDest },
      allowReadOnlyRoot: true
    });
    expect(badDestRes.unverifiedProofs.map(u => u.reason)).toEqual(
      expect.arrayContaining(['receipt_invalid', 'archive_size_mismatch', 'proof_unreadable'])
    );

    // Partial unverified destination (1 verified archive + 1 stray file)
    fs.writeFileSync(path.join(gapFixture.destDir, 'stray-note.txt'), 'x', { mode: 0o600 });
    const partialDestRes = await inspectSensorBackupProofDestinationAsync({
      destination: { id: 'dest-a', label: 'NAS', root: gapFixture.destDir },
      allowReadOnlyRoot: true
    });
    expect(partialDestRes.destination.status).toBe('partial_unverified');
    expect(partialDestRes.verifiedProofs).toHaveLength(1);

    // Truncates unverified_proofs above MAX_UNVERIFIED_PROOFS (256)
    const manyDir = path.join(gapFixture.root, 'many-stray');
    fs.mkdirSync(manyDir, { mode: 0o700 });
    for (let i = 0; i < 260; i++) fs.writeFileSync(path.join(manyDir, `stray-${i}`), 'x', { mode: 0o600 });
    const manyRes = await inspectSensorBackupProofDestinationAsync({
      destination: { id: 'dest-many', label: 'Many', root: manyDir },
      allowReadOnlyRoot: true
    });
    expect(manyRes.unverifiedProofs).toHaveLength(256);
    expect(manyRes.unverifiedProofs[255].reason).toBe('unverified_proofs_truncated');

    // Tampered DLA chunk with re-signed manifest chunk SHA-256 but wrong table.root -> dla_root_mismatch
    await repackAndCheck(entries => {
      const evEntry = entries.find(e => e.name === 'sensor-authority/sensor_events/0001.ndjson');
      const lines = evEntry.buffer.toString('utf8').trimEnd().split('\n');
      // Drop the last row so chunk JSON is valid & ordered, update chunk size/sha256 in manifest, keep table.rows & table.root!
      evEntry.buffer = Buffer.from(`${lines.slice(0, -1).join('\n')}\n`, 'utf8');
      const newChunkSha = crypto.createHash('sha256').update(evEntry.buffer).digest('hex');
      const outer = entries.find(e => e.name === 'backup-manifest.json');
      const inner = entries.find(e => e.name === 'sensor-authority/manifest.json');
      const m = JSON.parse(outer.buffer.toString('utf8'));
      const evTable = m.sensor_authority.tables.find(t => t.source === 'sensor_events');
      evTable.chunks[0].size = evEntry.buffer.length;
      evTable.chunks[0].sha256 = newChunkSha;
      outer.buffer = Buffer.from(JSON.stringify(m));
      inner.buffer = Buffer.from(`${JSON.stringify(m.sensor_authority)}\n`);
    }, 'dla_root_mismatch');

    // Relative / missing dbPath fails closed cleanly
    expect(inspectSensorAuthorityInventoryReadOnly({ dbPath: 'relative.db', Database }).fail_closed_reason)
      .toBe('authority_db_unreadable');
    expect(inspectSensorAuthorityInventoryReadOnly({ dbPath: path.join(gapFixture.authorityDir, 'missing.db'), Database }).fail_closed_reason)
      .toBe('authority_db_unreadable');

    // Close failure on proof destination session fails closed
    const closeFail = await inspectSensorBackupProofDestinationAsync({
      destination: { id: 'dest-c', label: 'C', root: gapFixture.destDir },
      openDestination: () => {
        const fd = fs.openSync(gapFixture.destDir, 'r');
        return { fd, close: () => { fs.closeSync(fd); throw new Error('close err'); } };
      }
    });
    expect(closeFail.destination.fail_closed_reason).toBe('proof_inventory_unreadable');
    expect(closeFail.verifiedProofs).toEqual([]);
  }, 15000);

  test('covers parseTableChunkRows, buildLineagesFromVerifiedTables, and openPrivateDirRoot negative defenses', async () => {
    // openPrivateDirRoot rejects relative / non-canonical / unsafe root
    expect(() => openPrivateDirRoot({ root: 'relative', fs, path, uid: process.getuid() })).toThrow();
    expect(() => openPrivateDirRoot({ root: '/tmp/../tmp', fs, path, uid: process.getuid() })).toThrow();

    // parseTableChunkRows rejects non-LF, non-canonical JSON, bad order, and yields cooperatively per row
    await expect(parseTableChunkRows('sensor_producers', Buffer.from('no-newline'), null))
      .rejects.toMatchObject({ proofReason: 'dla_chunk_tampered' });
    await expect(parseTableChunkRows('sensor_producers', Buffer.from(' [1]\n'), null))
      .rejects.toMatchObject({ proofReason: 'dla_chunk_tampered' });
    const r1 = JSON.stringify([['T', Buffer.from('p2').toString('base64')], ['T', Buffer.from('n1').toString('base64')], ['T', Buffer.from('t1').toString('base64')], ['T', Buffer.from('temp').toString('base64')], ['I', '1']]);
    const r2 = JSON.stringify([['T', Buffer.from('p1').toString('base64')], ['T', Buffer.from('n1').toString('base64')], ['T', Buffer.from('t1').toString('base64')], ['T', Buffer.from('temp').toString('base64')], ['I', '1']]);
    await expect(parseTableChunkRows('sensor_producers', Buffer.from(`${r1}\n${r2}\n`), null))
      .rejects.toMatchObject({ proofReason: 'dla_chunk_tampered' });
    let parseSteps = 0;
    await parseTableChunkRows('sensor_producers', Buffer.from(`${r2}\n${r1}\n`), null, { step: async () => { parseSteps++; } });
    expect(parseSteps).toBe(2);

    // buildLineagesFromVerifiedTables rejects bad membership, missing/mismatched companion memberships, bad config/calibration/event hashes, orphan gaps, and enforces deadline/yields
    const cfgJson = '{"channel":0,"terrarium":"t1","label":"temp"}';
    const cfgHash = crypto.createHash('sha256').update(cfgJson).digest('hex');
    const calJson = '{"temp_offset_c":0,"humidity_offset_pct":0}';
    const calHash = crypto.createHash('sha256').update(calJson).digest('hex');
    const baseExtracted = () => {
      const evPayload = {
        version: 'sensor-event-payload-v1', event_type: 'reading', producer_id: 'p1', generation_id: 'g1',
        sequence: 1, terrarium_id: 't1', label: 'temp', config_revision_id: 'c1', calibration_revision_id: 'cal1',
        observed_at_utc: '2025-01-01T00:00:00.000Z', original_timestamp: '2025-01-01T00:00:00.000Z',
        source_timezone: 'Etc/UTC', raw_value: 20, raw_unit: 'C', calibrated_value: 20, calibrated_unit: 'C',
        heater_state: null, heater_reason: null, gap_range_end: null, gap_reason: null
      };
      return {
        sensor_producers: [{ producer_id: 'p1', node_id: 'n1', terrarium_id: 't1', label: 'temp', created_at_ms: 100n }],
        sensor_logical_series: [{ series_id: 's1', terrarium_id: 't1', recorded_label: 'temp', status: 'active' }],
        sensor_logical_memberships: [{ series_id: 's1', producer_id: 'p1', terrarium_id: 't1', recorded_label: 'temp', reason: 'v9_seed', linked_at_ms: 100n }],
        sensor_assignment_entries: [],
        sensor_assignment_operations: [],
        sensor_config_revisions: [{ revision_id: 'c1', terrarium_id: 't1', label: 'temp', payload_json: cfgJson, payload_hash: cfgHash }],
        sensor_calibration_revisions: [{ revision_id: 'cal1', terrarium_id: 't1', label: 'temp', payload_json: calJson, payload_hash: calHash }],
        sensor_generations: [{ producer_id: 'p1', generation_id: 'g1', terrarium_id: 't1', label: 'temp', fence: 1n, purpose: 'capture', state: 'active' }],
        sensor_generation_revisions: [{ producer_id: 'p1', generation_id: 'g1', config_revision_id: 'c1', calibration_revision_id: 'cal1', created_at_ms: 100n }],
        sensor_gap_markers: [],
        sensor_events: [{
          producer_id: 'p1', generation_id: 'g1', sequence: 1n, payload_hash: hashSensorPayload(evPayload),
          event_type: 'reading', terrarium_id: 't1', label: 'temp', config_revision_id: 'c1', calibration_revision_id: 'cal1',
          observed_at_utc: '2025-01-01T00:00:00.000Z', original_timestamp: '2025-01-01T00:00:00.000Z',
          source_timezone: 'Etc/UTC', received_at_utc: '2025-01-01T00:00:00.000Z',
          raw_value: 20, raw_unit: 'C', calibrated_value: 20, calibrated_unit: 'C', heater_state: null, heater_reason: null
        }]
      };
    };
    const comp = { memberships: [{ series_id: 's1', producer_id: 'p1', terrarium_id: 't1', recorded_label: 'temp', reason: 'v9_seed', linked_at_ms: 100 }] };
    let lineageSteps = 0;
    const yieldCtrl = { step: async () => { lineageSteps++; } };
    expect(await buildLineagesFromVerifiedTables(baseExtracted(), comp, null, yieldCtrl)).toHaveLength(1);
    expect(lineageSteps).toBeGreaterThanOrEqual(8);

    // Missing or tampered config revision fails closed
    const badCfgHash = baseExtracted();
    badCfgHash.sensor_config_revisions[0].payload_hash = '0'.repeat(64);
    await expect(buildLineagesFromVerifiedTables(badCfgHash, comp)).rejects.toMatchObject({ proofReason: 'dla_content_hash_mismatch' });

    const missingCfg = baseExtracted();
    missingCfg.sensor_config_revisions = [];
    await expect(buildLineagesFromVerifiedTables(missingCfg, comp)).rejects.toMatchObject({ proofReason: 'dla_lineage_invalid' });

    // Companion omitting an exported v9_seed membership must fail closed (unrestorable archive parity)
    await expect(buildLineagesFromVerifiedTables(baseExtracted(), { memberships: [] }))
      .rejects.toMatchObject({ proofReason: 'dla_companion_invalid' });

    // Companion with mismatched retained field (linked_at_ms / reason) must fail closed
    await expect(buildLineagesFromVerifiedTables(baseExtracted(), {
      memberships: [{ series_id: 's1', producer_id: 'p1', terrarium_id: 't1', recorded_label: 'temp', reason: 'v9_seed', linked_at_ms: 999 }]
    })).rejects.toMatchObject({ proofReason: 'dla_companion_invalid' });

    const expiredBudget = { entries: 0, maxEntries: 10, archives: 0, maxArchives: 10, bytes: 0, maxBytes: 10, rows: 0, maxRows: 10, deadlineMs: 0, nowFn: () => 1 };
    await expect(buildLineagesFromVerifiedTables(baseExtracted(), comp, expiredBudget, null))
      .rejects.toMatchObject({ code: 'INVENTORY_BUDGET_EXCEEDED' });

    const badMem = baseExtracted();
    badMem.sensor_logical_memberships[0].recorded_label = 'other';
    await expect(buildLineagesFromVerifiedTables(badMem, comp)).rejects.toMatchObject({ proofReason: 'dla_lineage_invalid' });

    await expect(buildLineagesFromVerifiedTables(baseExtracted(), {
      memberships: [{ series_id: 'wrong', producer_id: 'p1', terrarium_id: 't1', recorded_label: 'temp', reason: 'v9_seed', linked_at_ms: 100 }]
    })).rejects.toMatchObject({ proofReason: 'dla_companion_invalid' });

    const badCal = baseExtracted();
    badCal.sensor_calibration_revisions[0].payload_hash = '0'.repeat(64);
    await expect(buildLineagesFromVerifiedTables(badCal, comp)).rejects.toMatchObject({ proofReason: 'dla_content_hash_mismatch' });

    const badGen = baseExtracted();
    badGen.sensor_generations[0].label = 'wrong';
    await expect(buildLineagesFromVerifiedTables(badGen, comp)).rejects.toMatchObject({ proofReason: 'dla_lineage_invalid' });

    const missingCal = baseExtracted();
    missingCal.sensor_events[0].calibration_revision_id = 'missing';
    await expect(buildLineagesFromVerifiedTables(missingCal, comp)).rejects.toMatchObject({ proofReason: 'dla_lineage_invalid' });

    const badEvHash = baseExtracted();
    badEvHash.sensor_events[0].payload_hash = '0'.repeat(64);
    await expect(buildLineagesFromVerifiedTables(badEvHash, comp)).rejects.toMatchObject({ proofReason: 'dla_content_hash_mismatch' });

    const orphanGap = baseExtracted();
    orphanGap.sensor_gap_markers.push({ producer_id: 'p1', generation_id: 'g1', sequence: 9n, range_end: 10n, reason: 'orphan' });
    await expect(buildLineagesFromVerifiedTables(orphanGap, comp)).rejects.toMatchObject({ proofReason: 'dla_gap_marker_mismatch' });

    const unmatchedGapEv = baseExtracted();
    unmatchedGapEv.sensor_events[0].event_type = 'gap_marker';
    await expect(buildLineagesFromVerifiedTables(unmatchedGapEv, comp)).rejects.toMatchObject({ proofReason: 'dla_gap_marker_mismatch' });

    const noMembership = baseExtracted();
    noMembership.sensor_logical_memberships = [];
    await expect(buildLineagesFromVerifiedTables(noMembership, { memberships: [] })).rejects.toMatchObject({ proofReason: 'dla_lineage_invalid' });

    // Empty sensor_producers must fail closed even when all other tables match
    const emptyProducers = baseExtracted();
    emptyProducers.sensor_producers = [];
    await expect(buildLineagesFromVerifiedTables(emptyProducers, comp)).rejects.toMatchObject({ proofReason: 'dla_lineage_invalid' });

    // Producer scope mismatch against membership must fail closed
    const badProdScope = baseExtracted();
    badProdScope.sensor_producers[0].label = 'other';
    await expect(buildLineagesFromVerifiedTables(badProdScope, comp)).rejects.toMatchObject({ proofReason: 'dla_lineage_invalid' });

    // Duplicate event identity (same producer_id, generation_id, sequence across distinct rowids) must fail closed
    const dupEvent = baseExtracted();
    dupEvent.sensor_events.push({ ...dupEvent.sensor_events[0] });
    await expect(buildLineagesFromVerifiedTables(dupEvent, comp)).rejects.toMatchObject({ proofReason: 'dla_chunk_tampered' });

    // Duplicate membership producer_id across distinct series must fail closed
    const dupMem = baseExtracted();
    dupMem.sensor_logical_series.push({ series_id: 's2', terrarium_id: 't1', recorded_label: 'hum', status: 'active' });
    dupMem.sensor_logical_memberships.push({ series_id: 's2', producer_id: 'p1', terrarium_id: 't1', recorded_label: 'hum', reason: 'v9_seed', linked_at_ms: 100n });
    await expect(buildLineagesFromVerifiedTables(dupMem, comp)).rejects.toMatchObject({ proofReason: 'dla_lineage_invalid' });

    // Duplicate logical series (terrarium_id, recorded_label) scope must fail closed
    const dupSeriesScope = baseExtracted();
    dupSeriesScope.sensor_logical_series.push({ series_id: 's2', terrarium_id: 't1', recorded_label: 'temp', status: 'retired' });
    await expect(buildLineagesFromVerifiedTables(dupSeriesScope, comp)).rejects.toMatchObject({ proofReason: 'dla_lineage_invalid' });
  });
});
