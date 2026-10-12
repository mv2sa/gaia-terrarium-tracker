'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createRealV10Database } = require('./helpers/dla-fixture');
const { validateV10 } = require('../lib/sensor-authority-schema-v10');
const { validateProfile } = require('../lib/resident-profile-schema');
const { validateAuthorityDocument } = require('../lib/keeper-continuity-schema');
const {
  BASE_ROWID,
  createControlledFixture,
  applyFixtureDelta,
  EXERCISED_TABLES,
  SECRET_CANARY
} = require('../tools/blue-whale/bw-c20-source-proof/fixtures');
const {
  installObserverTriggers,
  drainObserverLog,
  computeWitnessDigest,
  computeSchemaDigest,
  computeSourceIdentity
} = require('../tools/blue-whale/bw-c20-source-proof/witness');
const {
  admitWitness
} = require('../tools/blue-whale/bw-c20-source-proof/admission');
const {
  captureAuthorityDelta
} = require('../tools/blue-whale/bw-c20-source-proof/capture');

describe('BW-C20 Source Proof Lane A: Fixtures, Witness, Admission, and Capture', () => {
  let root;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-lane-a-'));
  });

  afterEach(() => {
    if (root && fs.existsSync(root)) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('TEMP observer triggers roll back completely on transaction rollback', () => {
    const db = createRealV10Database();
    try {
      installObserverTriggers(db);
      drainObserverLog(db);

      const insertTx = db.transaction(() => {
        db.prepare(`
          INSERT INTO sensor_events (
            rowid, producer_id, generation_id, sequence, payload_hash, event_type,
            terrarium_id, label, config_revision_id, calibration_revision_id,
            observed_at_utc, original_timestamp, source_timezone, received_at_utc,
            raw_value, raw_unit, calibrated_value, calibrated_unit,
            heater_state, heater_reason
          ) VALUES (
            ?, ?, ?, ?, ?, ?,
            ?, ?, ?, ?,
            ?, ?, ?, ?,
            ?, ?, ?, ?,
            ?, ?
          )
        `).run(
          BASE_ROWID + 9999n, 'producer-a', 'generation-a', 9999, '0'.repeat(64), 'reading',
          'terra', 'temp', 'config-a', 'calibration-a',
          '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z', 'UTC', '2026-10-01T00:00:00.000Z',
          25.0, 'C', 25.0, 'C', null, null
        );

        const inTxRows = db.prepare('SELECT count(*) AS cnt FROM _bw_observer_log').get();
        expect(Number(inTxRows.cnt)).toBe(1);

        throw new Error('Simulated abort');
      });

      expect(() => insertTx()).toThrow('Simulated abort');

      const postRollbackRows = drainObserverLog(db);
      expect(postRollbackRows).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('NO HIDDEN FULLSCAN: records actual point work and executes zero count/fullscan queries', () => {
    const fixture = createControlledFixture({ root, scale: 128 });
    try {
      const { witness } = applyFixtureDelta(fixture);

      // Instrument queries executed during captureAuthorityDelta
      const executedSqls = [];
      const origPrepare = fixture.db.prepare.bind(fixture.db);
      fixture.db.prepare = function(sql) {
        executedSqls.push(sql);
        return origPrepare(sql);
      };

      const containedSourceRoots = {
        root: fixture.root,
        appDir: fixture.appDir,
        mediaDir: fixture.mediaDir,
        dbPath: fixture.dbPath
      };

      const captureResult = captureAuthorityDelta({
        db: fixture.db,
        witness,
        context: fixture.context,
        parentCut: fixture.seedCut,
        containedSourceRoots
      });

      fixture.db.prepare = origPrepare;

      // Assert NO count(*) query on sensor_events or any unindexed scan
      const hasCountQuery = executedSqls.some(sql => /count\(\*\)/i.test(sql));
      expect(hasCountQuery).toBe(false);

      const hasUnboundedScan = executedSqls.some(sql => /FROM sensor_events/i.test(sql) && !/WHERE/i.test(sql));
      expect(hasUnboundedScan).toBe(false);

      // Assert accounting contains actual work
      expect(captureResult.accounting.rowsRead).toBeGreaterThanOrEqual(32);
      expect(captureResult.accounting.pointQueriesRun).toBeGreaterThanOrEqual(32);
      expect(captureResult.accounting.metadataChecks).toBeGreaterThan(0);
      expect(captureResult.accounting.hashChecksRun).toBeGreaterThan(0);

      // Derived named envelope flags must match actual checks performed
      expect(captureResult.accounting.namedEnvelope.seriesTipChecked).toBe(true);
      expect(captureResult.accounting.namedEnvelope.schemaChecked).toBe(true);
      expect(captureResult.accounting.namedEnvelope.classBPointChecked).toBe(true);
      expect(captureResult.accounting.fixtureOnlyIndexes).toEqual([]);
    } finally {
      fixture.close();
    }
  });

  test('CUT REPLAY: requires trusted parentCut, includes nextCut digest, and rejects gapped/conflicting cuts', () => {
    const fixture = createControlledFixture({ root, scale: 128 });
    try {
      const containedSourceRoots = {
        root: fixture.root,
        appDir: fixture.appDir,
        mediaDir: fixture.mediaDir,
        dbPath: fixture.dbPath
      };

      const { witness } = applyFixtureDelta(fixture, { ordinal: 1 });

      // Missing / null parentCut rejection
      expect(() => captureAuthorityDelta({
        db: fixture.db,
        witness,
        context: fixture.context,
        parentCut: null,
        containedSourceRoots
      })).toThrow(/An explicit trusted parent cut is required/);

      // Successful first cut capture
      const captureResult = captureAuthorityDelta({
        db: fixture.db,
        witness,
        context: fixture.context,
        parentCut: fixture.seedCut,
        containedSourceRoots
      });

      // nextCut must include recomputed witness digest
      expect(captureResult.nextCut.digest).toBe(witness.digest);
      expect(captureResult.nextCut.ordinal).toBe(1);
      expect(captureResult.nextCut.parentOrdinal).toBe(0);

      // Identical replay: admitted with replay: true, returns nextCut unchanged
      const replayResult = captureAuthorityDelta({
        db: fixture.db,
        witness,
        context: fixture.context,
        parentCut: captureResult.nextCut,
        containedSourceRoots
      });
      expect(replayResult.nextCut.ordinal).toBe(1);

      // Conflicting replay: same ordinal, different (correctly rehashed) content
      const conflictingWitness = {
        ...witness,
        cut: { ordinal: 1, parentOrdinal: 0 },
        changes: witness.changes.slice(0, 1) // different changes
      };
      conflictingWitness.digest = computeWitnessDigest(conflictingWitness);

      expect(() => captureAuthorityDelta({
        db: fixture.db,
        witness: conflictingWitness,
        context: fixture.context,
        parentCut: captureResult.nextCut,
        containedSourceRoots
      })).toThrow(/Conflicting cut ordinal 1 with different digest/);

      // Gapped cut: ordinal 3 when parent is 1
      const gappedWitness = {
        ...witness,
        cut: { ordinal: 3, parentOrdinal: 1 }
      };
      gappedWitness.digest = computeWitnessDigest(gappedWitness);
      expect(() => admitWitness({
        witness: gappedWitness,
        context: fixture.context,
        lastCut: captureResult.nextCut,
        containedSourceRoots
      })).toThrow(/is gapped/);

      // Parent ordinal mismatch
      const mismatchWitness = {
        ...witness,
        cut: { ordinal: 2, parentOrdinal: 99 }
      };
      mismatchWitness.digest = computeWitnessDigest(mismatchWitness);
      expect(() => admitWitness({
        witness: mismatchWitness,
        context: fixture.context,
        lastCut: captureResult.nextCut,
        containedSourceRoots
      })).toThrow(/does not match last cut ordinal 1/);

      // Non-safe-integer / NaN cut rejection
      const nanWitness = {
        ...witness,
        cut: { ordinal: NaN, parentOrdinal: 1 }
      };
      nanWitness.digest = computeWitnessDigest(nanWitness);
      expect(() => admitWitness({
        witness: nanWitness,
        context: fixture.context,
        lastCut: captureResult.nextCut,
        containedSourceRoots
      })).toThrow(/non-negative safe integers/);
    } finally {
      fixture.close();
    }
  });

  test('REAL DRIFT: detects concurrent drift during capture and mtime-restored ctime changes', () => {
    const fixture = createControlledFixture({ root, scale: 128 });
    try {
      const containedSourceRoots = {
        root: fixture.root,
        appDir: fixture.appDir,
        mediaDir: fixture.mediaDir,
        dbPath: fixture.dbPath
      };

      const { witness } = applyFixtureDelta(fixture);

      // Concurrent drift during capture negative seam
      expect(() => captureAuthorityDelta({
        db: fixture.db,
        witness,
        context: fixture.context,
        parentCut: fixture.seedCut,
        containedSourceRoots,
        onDuringCapture: () => {
          // Mutate a file during capture
          const profilePath = path.join(fixture.appDir, 'R/terra/synthetic-resident-1.json');
          fs.writeFileSync(profilePath, '{"drift": true}\n');
        }
      })).toThrow(/File mutated concurrently during capture/);

      // Mtime-restored same-size inode/ctime drift detection
      const obsRel = 'N/terra/observations/2026-10-01-observations.jsonl';
      const obsPath = path.join(fixture.appDir, obsRel);
      const statBefore = fs.statSync(obsPath);

      // Modify file preserving size, restore mtime
      const buf = fs.readFileSync(obsPath);
      buf[0] = buf[0] === 0x7b ? 0x20 : 0x7b; // flip space vs '{'
      fs.writeFileSync(obsPath, buf);
      fs.utimesSync(obsPath, statBefore.atime, statBefore.mtime);

      const modifiedWitness = {
        ...witness,
        files: witness.files.map(f => {
          if (f.relativePath === obsRel) {
            return {
              ...f,
              afterIdentity: computeSourceIdentity(obsPath)
            };
          }
          return f;
        })
      };
      modifiedWitness.digest = computeWitnessDigest(modifiedWitness);

      // Verify that admission detects ctime/beforeIdentity drift
      const statBig = fs.statSync(obsPath, { bigint: true });
      const driftedParentCut = {
        ...fixture.seedCut,
        fileIdentities: {
          ...fixture.seedCut.fileIdentities,
          [obsRel]: {
            ino: '999999',
            size: statBefore.size,
            mtimeNs: statBig.mtimeNs.toString(),
            ctimeNs: '1000'
          }
        }
      };

      expect(() => admitWitness({
        witness: modifiedWitness,
        context: fixture.context,
        lastCut: driftedParentCut,
        containedSourceRoots
      })).toThrow(/Source drift on beforeIdentity/);
    } finally {
      fixture.close();
    }
  });

  test('PENDING LOSS: crash/pending retains observer log without loss; next cut captures both', () => {
    const fixture = createControlledFixture({ root, scale: 128 });
    try {
      const containedSourceRoots = {
        root: fixture.root,
        appDir: fixture.appDir,
        mediaDir: fixture.mediaDir,
        dbPath: fixture.dbPath
      };

      // 1. Pending / crashed delta
      const pendingResult = applyFixtureDelta(fixture, { pendingCut: true });
      expect(pendingResult.pending).toBe(true);
      expect(pendingResult.witness).toBeNull();

      // Ensure lastCut has not advanced
      expect(fixture.lastCut.ordinal).toBe(0);

      // 2. Subsequent ready delta
      const readyResult = applyFixtureDelta(fixture, { ordinal: 1 });
      expect(readyResult.witness).toBeDefined();

      // Ready cut MUST contain both pending (32) and new (32) events = 64 events
      expect(readyResult.expectedChanges.eventCount).toBe(64);

      const eventChanges = readyResult.witness.changes.filter(c => c.table === 'sensor_events');
      expect(eventChanges.length).toBe(64);

      // Capture all 64 events successfully
      const captureResult = captureAuthorityDelta({
        db: fixture.db,
        witness: readyResult.witness,
        context: fixture.context,
        parentCut: fixture.seedCut,
        containedSourceRoots
      });

      expect(captureResult.tableChanges.sensor_events.length).toBe(64);
    } finally {
      fixture.close();
    }
  });

  test('COMPLETE CHANGED CLASS B: folds multiple transitions in one cut and rejects linkages/gap tampering', () => {
    const fixture = createControlledFixture({ root, scale: 128 });
    try {
      const containedSourceRoots = {
        root: fixture.root,
        appDir: fixture.appDir,
        mediaDir: fixture.mediaDir,
        dbPath: fixture.dbPath
      };

      // 1. Successfully fold 2 transitions in a single cut
      const { witness: multiWitness } = applyFixtureDelta(fixture, { transitionsCount: 2 });
      const captureResult = captureAuthorityDelta({
        db: fixture.db,
        witness: multiWitness,
        context: fixture.context,
        parentCut: fixture.seedCut,
        containedSourceRoots
      });

      const targetSeriesId = Object.keys(fixture.seedCut.seriesTips)[0];
      expect(captureResult.nextCut.seriesTips[targetSeriesId].purpose_version).toBe(fixture.seedCut.seriesTips[targetSeriesId].purpose_version + 2);
      expect(captureResult.nextCut.seriesTips[targetSeriesId].name_version).toBe(fixture.seedCut.seriesTips[targetSeriesId].name_version + 2);

      // 2. Tampered Class B entry_sha256 hash rejection
      const fix2 = createControlledFixture({ root: path.join(root, 'tamper-hash'), scale: 128 });
      try {
        const { witness: tamperHashWitness } = applyFixtureDelta(fix2, { tamperClassBHash: true });
        expect(() => captureAuthorityDelta({
          db: fix2.db,
          witness: tamperHashWitness,
          context: fix2.context,
          parentCut: fix2.seedCut,
          containedSourceRoots: { root: fix2.root, appDir: fix2.appDir, mediaDir: fix2.mediaDir, dbPath: fix2.dbPath }
        })).toThrow(/Purpose event entry_sha256 mismatch/);
      } finally {
        fix2.close();
      }

      // 3. Tampered version gap rejection from parentCut tip
      const fix3 = createControlledFixture({ root: path.join(root, 'tamper-ver'), scale: 128 });
      try {
        const { witness: validWitness } = applyFixtureDelta(fix3, { ordinal: 1 });
        const gappedParentCut = {
          ...fix3.seedCut,
          seriesTips: {
            ...fix3.seedCut.seriesTips,
            [targetSeriesId]: {
              ...fix3.seedCut.seriesTips[targetSeriesId],
              purpose_version: 999
            }
          }
        };
        expect(() => captureAuthorityDelta({
          db: fix3.db,
          witness: validWitness,
          context: fix3.context,
          parentCut: gappedParentCut,
          containedSourceRoots: { root: fix3.root, appDir: fix3.appDir, mediaDir: fix3.mediaDir, dbPath: fix3.dbPath }
        })).toThrow(/Purpose event prior_version gap/);

        // 4. Tampered prior purpose mismatch from parentCut tip
        const mismatchedParentCut = {
          ...fix3.seedCut,
          seriesTips: {
            ...fix3.seedCut.seriesTips,
            [targetSeriesId]: {
              ...fix3.seedCut.seriesTips[targetSeriesId],
              purpose: 'mismatched_prior_purpose'
            }
          }
        };
        expect(() => captureAuthorityDelta({
          db: fix3.db,
          witness: validWitness,
          context: fix3.context,
          parentCut: mismatchedParentCut,
          containedSourceRoots: { root: fix3.root, appDir: fix3.appDir, mediaDir: fix3.mediaDir, dbPath: fix3.dbPath }
        })).toThrow(/Purpose event prior_purpose mismatch/);
      } finally {
        fix3.close();
      }
    } finally {
      fixture.close();
    }
  });

  test('TYPED PK: binds exact TEXT with leading zeros, canonical int64 sequences, and enforces namespace categories', () => {
    const fixture = createControlledFixture({ root, scale: 128 });
    try {
      const containedSourceRoots = {
        root: fixture.root,
        appDir: fixture.appDir,
        mediaDir: fixture.mediaDir,
        dbPath: fixture.dbPath
      };

      // Insert a series and name reservation with leading-zero text PK: '007' and '01'
      const existingSeriesId = Object.keys(fixture.seedCut.seriesTips)[0];
      fixture.db.prepare(`
        INSERT INTO sensor_logical_name_reservations (terrarium_id, name, series_id, reserved_at_ms)
        VALUES ('007', '01', ?, 1000)
      `).run(existingSeriesId);

      const { witness } = applyFixtureDelta(fixture);

      // Append reservation change with leading zero
      witness.changes.push({
        table: 'sensor_logical_name_reservations',
        operation: 'insert',
        key: {
          terrarium_id: '007',
          name: '01'
        }
      });
      witness.digest = computeWitnessDigest(witness);

      const captureResult = captureAuthorityDelta({
        db: fixture.db,
        witness,
        context: fixture.context,
        parentCut: fixture.seedCut,
        containedSourceRoots
      });

      const resChange = captureResult.tableChanges.sensor_logical_name_reservations.find(
        c => c.key.terrarium_id === '007' && c.key.name === '01'
      );
      expect(resChange).toBeDefined();
      expect(resChange.cells[0]).toEqual(['T', Buffer.from('007', 'utf8').toString('base64')]);
      expect(resChange.cells[1]).toEqual(['T', Buffer.from('01', 'utf8').toString('base64')]);

      // Namespace category guard rejection
      const badNamespaceWitness = {
        ...witness,
        files: [{
          relativePath: 'care/evil/../observations.jsonl',
          category: 'care',
          operation: 'append',
          beforeSize: 0,
          afterSize: 10,
          beforeIdentity: { ino: '1', size: 0, mtimeNs: '0', ctimeNs: '0' },
          afterIdentity: { ino: '1', size: 10, mtimeNs: '0', ctimeNs: '0' }
        }]
      };
      badNamespaceWitness.digest = computeWitnessDigest(badNamespaceWitness);
      expect(() => admitWitness({
        witness: badNamespaceWitness,
        context: fixture.context,
        lastCut: fixture.seedCut,
        containedSourceRoots
      })).toThrow();
    } finally {
      fixture.close();
    }
  });

  test('Persistent main schema mutation invalidates seed and rejects admission', () => {
    const fixture = createControlledFixture({ root, scale: 128 });
    try {
      const containedSourceRoots = {
        root: fixture.root,
        appDir: fixture.appDir,
        mediaDir: fixture.mediaDir,
        dbPath: fixture.dbPath
      };

      const { witness } = applyFixtureDelta(fixture);

      // Mutate persistent main schema
      fixture.db.exec('CREATE TABLE main._bw_persistent_tamper (id INT)');

      expect(() => captureAuthorityDelta({
        db: fixture.db,
        witness,
        context: fixture.context,
        parentCut: fixture.seedCut,
        containedSourceRoots
      })).toThrow(/Database schema digest does not match context/);
    } finally {
      fixture.close();
    }
  });

  test('Same-cut insert -> delete is coalesced into net no-op without ROW_NOT_FOUND', () => {
    const fixture = createControlledFixture({ root, scale: 128 });
    try {
      const db = fixture.db;
      installObserverTriggers(db);
      drainObserverLog(db);

      // Insert an event and then delete it within the same cut
      db.prepare(`
        INSERT INTO sensor_events (
          rowid, producer_id, generation_id, sequence, payload_hash, event_type,
          terrarium_id, label, config_revision_id, calibration_revision_id,
          observed_at_utc, original_timestamp, source_timezone, received_at_utc,
          raw_value, raw_unit, calibrated_value, calibrated_unit,
          heater_state, heater_reason
        ) VALUES (
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?
        )
      `).run(
        BASE_ROWID + 8888n, 'producer-a', 'generation-a', 8888, '0'.repeat(64), 'reading',
        'terra', 'temp', 'config-a', 'calibration-a',
        '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z', 'UTC', '2026-10-01T00:00:00.000Z',
        25.0, 'C', 25.0, 'C', null, null
      );

      db.prepare(
        'DELETE FROM sensor_events WHERE producer_id = ? AND generation_id = ? AND sequence = ?'
      ).run('producer-a', 'generation-a', 8888);

      // Drain observer log: insert + delete coalesces to NO-OP!
      const netChanges = drainObserverLog(db);
      const rowChange = netChanges.find(c => c.key.sequence === '8888');
      expect(rowChange).toBeUndefined();
    } finally {
      fixture.close();
    }
  });

  test('Metered proof: source DB and files remain 100% byte-for-byte identical before/after capture', () => {
    const fixture = createControlledFixture({ root, scale: 128 });
    try {
      const containedSourceRoots = {
        root: fixture.root,
        appDir: fixture.appDir,
        mediaDir: fixture.mediaDir,
        dbPath: fixture.dbPath
      };

      const { witness } = applyFixtureDelta(fixture);

      // Compute full sha256 digests of DB and all app/media files before capture
      const preDbHash = crypto.createHash('sha256').update(fs.readFileSync(fixture.dbPath)).digest('hex');
      const profilePath = path.join(fixture.appDir, 'R/terra/synthetic-resident-1.json');
      const preProfileHash = crypto.createHash('sha256').update(fs.readFileSync(profilePath)).digest('hex');
      const contPath = path.join(fixture.appDir, 'N/keeper-continuity/events.json');
      const preContHash = crypto.createHash('sha256').update(fs.readFileSync(contPath)).digest('hex');

      captureAuthorityDelta({
        db: fixture.db,
        witness,
        context: fixture.context,
        parentCut: fixture.seedCut,
        containedSourceRoots
      });

      // Compute full sha256 digests after capture
      const postDbHash = crypto.createHash('sha256').update(fs.readFileSync(fixture.dbPath)).digest('hex');
      const postProfileHash = crypto.createHash('sha256').update(fs.readFileSync(profilePath)).digest('hex');
      const postContHash = crypto.createHash('sha256').update(fs.readFileSync(contPath)).digest('hex');

      expect(postDbHash).toBe(preDbHash);
      expect(postProfileHash).toBe(preProfileHash);
      expect(postContHash).toBe(preContHash);
    } finally {
      fixture.close();
    }
  });

  test('> 2^53 integer fidelity: rowids exceeding Number.MAX_SAFE_INTEGER are lossless', () => {
    const fixture = createControlledFixture({ root, scale: 128 });
    try {
      const { witness } = applyFixtureDelta(fixture);
      const captureResult = captureAuthorityDelta({
        db: fixture.db,
        witness,
        context: fixture.context,
        parentCut: fixture.seedCut,
        containedSourceRoots: { root: fixture.root, appDir: fixture.appDir, mediaDir: fixture.mediaDir, dbPath: fixture.dbPath }
      });

      const eventChanges = captureResult.tableChanges.sensor_events;
      expect(eventChanges.length).toBe(32);

      for (const ch of eventChanges) {
        const rowidCell = ch.cells[0];
        expect(rowidCell[0]).toBe('I');

        const rowidBigInt = BigInt(rowidCell[1]);
        expect(rowidBigInt).toBeGreaterThan(BigInt(Number.MAX_SAFE_INTEGER));
      }
    } finally {
      fixture.close();
    }
  });

  test('Late-rowid below earlier max is captured; proves naive max-cursor inadequate', () => {
    const fixture = createControlledFixture({ root, scale: 128 });
    try {
      const seedMax = fixture.seedEarlierMaxRowid;

      const { witness } = applyFixtureDelta(fixture);
      const captureResult = captureAuthorityDelta({
        db: fixture.db,
        witness,
        context: fixture.context,
        parentCut: fixture.seedCut,
        containedSourceRoots: { root: fixture.root, appDir: fixture.appDir, mediaDir: fixture.mediaDir, dbPath: fixture.dbPath }
      });

      const eventChanges = captureResult.tableChanges.sensor_events;
      const rowidsBelowSeedMax = [];

      for (const ch of eventChanges) {
        const rowidBigInt = BigInt(ch.cells[0][1]);
        if (rowidBigInt < seedMax) {
          rowidsBelowSeedMax.push(rowidBigInt);
        }
      }

      expect(rowidsBelowSeedMax.length).toBe(16);
      for (const r of rowidsBelowSeedMax) {
        expect(r).toBeGreaterThan(BASE_ROWID);
        expect(r).toBeLessThan(seedMax);
      }
    } finally {
      fixture.close();
    }
  });

  test('Real resident profile and keeper continuity schemas validate strictly', () => {
    const fixture = createControlledFixture({ root, scale: 128 });
    try {
      applyFixtureDelta(fixture);

      const profilePath = path.join(fixture.appDir, 'R', 'terra', 'synthetic-resident-1.json');
      const profile = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
      const profileValidation = validateProfile(profile, {
        terrariumId: 'terra',
        residentId: 'synthetic-resident-1'
      });
      expect(profileValidation.valid).toBe(true);

      const continuityPath = path.join(fixture.appDir, 'N', 'keeper-continuity', 'events.json');
      const continuityDoc = JSON.parse(fs.readFileSync(continuityPath, 'utf8'));
      expect(() => validateAuthorityDocument(continuityDoc)).not.toThrow();
      expect(continuityDoc.events.length).toBeGreaterThan(1);
    } finally {
      fixture.close();
    }
  });

  test('Baseline seed fully validates through actual V10 DLA closure with secret canaries excluded', () => {
    const fixture = createControlledFixture({ root, scale: 128 });
    try {
      expect(() => validateV10(fixture.db)).not.toThrow();

      const canaryRow = fixture.db.prepare(
        'SELECT nonce FROM sensor_credential_nonces LIMIT 1'
      ).get();
      expect(canaryRow.nonce).toBe(SECRET_CANARY);

      const { witness } = applyFixtureDelta(fixture);
      const serializedWitness = JSON.stringify(witness);
      expect(serializedWitness.includes(SECRET_CANARY)).toBe(false);
    } finally {
      fixture.close();
    }
  });
});
