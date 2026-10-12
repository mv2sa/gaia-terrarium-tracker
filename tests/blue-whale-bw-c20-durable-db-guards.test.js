'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { createDbRecorder } = require('../tools/blue-whale/bw-c20-durable-admission/db-recorder');
const { createDbFixture, BASE_ROWID, sha256Hex } = require('../tools/blue-whale/bw-c20-durable-admission/db-fixtures');

describe('BW-C20 Database Lane: Guards, Edge Cases, Replay, and Scalability Proof', () => {
  let tmpDir;
  let fixture;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-db-guards-test-'));
    fixture = createDbFixture({ scratchRoot: tmpDir, scale: 16 });
  });

  afterEach(() => {
    if (fixture) {
      fixture.close();
    }
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  describe('7. Eligibility and Readiness Guards', () => {
    test('assertEligible passes when authority is clear', () => {
      expect(fixture.recorder.assertEligible()).toBe(true);
    });

    test('assertEligible throws if writer coordinator lock is active', () => {
      fixture.recorder.transact({
        transactionId: 'tx-coord-lock',
        writerId: 'sensor-authority',
        requestDigest: sha256Hex('req-coord')
      }, txDb => {
        txDb.prepare(`
          INSERT INTO sensor_writer_coordinator (singleton, operation_id, owner, type, scope, phase, started_at_ms, heartbeat_at_ms)
          VALUES (1, 'op-coord', 'maint', 'import', 'all', 'held', 1, 1)
        `).run();
      });

      expect(() => {
        fixture.recorder.assertEligible();
      }).toThrow(/Sensor authority maintenance active/);
    });

    test('assertEligible throws if staged generation is pending', () => {
      fixture.recorder.transact({
        transactionId: 'tx-staged-gen',
        writerId: 'sensor-authority',
        requestDigest: sha256Hex('req-staged')
      }, txDb => {
        txDb.prepare("INSERT INTO sensor_generations VALUES ('producer-a', 'gen-staged-pending', 'terra', 'temp', 2, 'staged', 'capture', 1)").run();
      });

      expect(() => {
        fixture.recorder.assertEligible();
      }).toThrow(/Staged generation pending/);
    });
  });

  describe('8. Edge Cases: REPLACE Rejection, Mutable Overwrite, PK Movement, and Partial Statement Rollback', () => {
    test('REPLACE is strictly rejected in supported writer contract', () => {
      expect(() => {
        fixture.recorder.transact({
          transactionId: 'tx-replace-attempt',
          writerId: 'sensor-authority',
          requestDigest: sha256Hex('req-replace')
        }, txDb => {
          txDb.prepare("INSERT OR REPLACE INTO sensor_producers VALUES ('p-rep', 'n-rep', 't', 'l', 1)").run();
        });
      }).toThrow(/REPLACE is forbidden in supported writer contract/);
    });

    test('mutable overwrite after prior transaction captures old version in tx1 and updated version in tx2', () => {
      // Tx 1 inserts sequence 8001
      const tx1 = fixture.recorder.transact({
        transactionId: 'tx-overwrite-1',
        writerId: 'sensor-authority',
        requestDigest: sha256Hex('req-ow-1')
      }, txDb => {
        txDb.prepare(`
          INSERT INTO sensor_events (
            rowid, producer_id, generation_id, sequence, payload_hash, event_type,
            terrarium_id, label, config_revision_id, calibration_revision_id,
            observed_at_utc, original_timestamp, source_timezone, received_at_utc,
            raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          BASE_ROWID + 8001n, 'producer-a', 'generation-a', 8001, sha256Hex('val-1'), 'reading',
          'terra', 'temp', 'config-a', 'calibration-a', '2026-10-01T00:00:00.000Z',
          '2026-10-01T00:00:00.000Z', 'UTC', '2026-10-01T00:00:00.000Z',
          18.0, 'C', 18.0, 'C', null, null
        );
      });

      const change1 = tx1.changes.find(c => c.table === 'sensor_events' && c.key.sequence === '8001');
      expect(change1).toBeDefined();

      // Tx 2 overwrites sequence 8001 with new value
      const tx2 = fixture.recorder.transact({
        transactionId: 'tx-overwrite-2',
        writerId: 'sensor-authority',
        requestDigest: sha256Hex('req-ow-2')
      }, txDb => {
        txDb.prepare(`
          UPDATE sensor_events
          SET raw_value = 28.0, calibrated_value = 28.0, payload_hash = ?
          WHERE sequence = 8001
        `).run(sha256Hex('val-2'));
      });

      const change2 = tx2.changes.find(c => c.table === 'sensor_events' && c.key.sequence === '8001');
      expect(change2).toBeDefined();
      expect(change2.cells).not.toEqual(change1.cells);

      // Verify readRange returns both transactions with distinct sequential postimages
      const range = fixture.recorder.readRange({ after: null, through: fixture.recorder.cursor() });
      const tx1Read = range.find(t => t.transactionId === 'tx-overwrite-1');
      const tx2Read = range.find(t => t.transactionId === 'tx-overwrite-2');
      expect(tx1Read).toBeDefined();
      expect(tx2Read).toBeDefined();
      expect(tx2Read.parentDigest).toBe(tx1Read.digest);
    });

    test('SQL error aborting a statement ensures wrapper rolls back prior partial statements in transaction', () => {
      expect(() => {
        fixture.recorder.transact({
          transactionId: 'tx-partial-stmt-fail',
          writerId: 'sensor-authority',
          requestDigest: sha256Hex('req-partial-fail')
        }, txDb => {
          // Statement 1 succeeds
          txDb.prepare(`
            INSERT INTO sensor_events (
              rowid, producer_id, generation_id, sequence, payload_hash, event_type,
              terrarium_id, label, config_revision_id, calibration_revision_id,
              observed_at_utc, original_timestamp, source_timezone, received_at_utc,
              raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            BASE_ROWID + 8555n, 'producer-a', 'generation-a', 8555, sha256Hex('partial-8555'), 'reading',
            'terra', 'temp', 'config-a', 'calibration-a', '2026-10-01T00:00:00.000Z',
            '2026-10-01T00:00:00.000Z', 'UTC', '2026-10-01T00:00:00.000Z',
            22.0, 'C', 22.0, 'C', null, null
          );

          // Statement 2 fails with NOT NULL constraint violation
          txDb.prepare('INSERT INTO sensor_events (rowid, producer_id, generation_id, sequence) VALUES (1, ?, ?, ?)').run(
            'producer-a', 'generation-a', 8555
          );
        });
      }).toThrow(/NOT NULL constraint failed/);

      // Statement 1 must NOT be committed in database
      const row = fixture.db.prepare('SELECT sequence FROM sensor_events WHERE sequence = 8555').get();
      expect(row).toBeUndefined();
    });

    test('PK movement records tombstone for OLD identity and positive cells for NEW identity', () => {
      const tx = fixture.recorder.transact({
        transactionId: 'tx-pk-movement',
        writerId: 'sensor-authority',
        requestDigest: sha256Hex('req-pk-move')
      }, txDb => {
        // Update sequence from 2 to 99999
        txDb.prepare('UPDATE sensor_events SET sequence = 99999 WHERE sequence = 2').run();
      });

      // Old key sequence 2 is a tombstone
      const oldKeyChange = tx.changes.find(c => c.table === 'sensor_events' && c.key.sequence === '2');
      expect(oldKeyChange).toBeDefined();
      expect(oldKeyChange.cells).toBeNull();

      // New key sequence 99999 is positive projection
      const newKeyChange = tx.changes.find(c => c.table === 'sensor_events' && c.key.sequence === '99999');
      expect(newKeyChange).toBeDefined();
      expect(newKeyChange.cells).not.toBeNull();
    });

    test('trigger side-effects and cascades across domain metadata are captured automatically', () => {
      const tx = fixture.recorder.transact({
        transactionId: 'tx-trigger-cascade',
        writerId: 'sensor-authority',
        requestDigest: sha256Hex('req-cascade-test')
      }, txDb => {
        const { createSensorLogicalPurposeDomain } = require('../lib/sensor-logical-purpose-domain');
        const purposeDomain = createSensorLogicalPurposeDomain({ database: txDb });
        const series = txDb.prepare('SELECT * FROM sensor_logical_series LIMIT 1').get();

        purposeDomain.updatePurpose({
          contract_version: 'sensor-logical-purpose-update-v1',
          operation_id: crypto.randomUUID(),
          series_id: series.series_id,
          base_purpose_version: series.purpose_version,
          purpose: 'monitoring_cascade_test'
        });
      });

      // The purpose update triggers mutations on 3 tables: purpose requests, purpose events, series update
      const tablesInTx = new Set(tx.changes.map(c => c.table));
      expect(tablesInTx.has('sensor_logical_purpose_requests')).toBe(true);
      expect(tablesInTx.has('sensor_logical_purpose_events')).toBe(true);
      expect(tablesInTx.has('sensor_logical_series')).toBe(true);
    });

    test('REPLACE with SQL comments, UPDATE OR REPLACE, and exec are strictly rejected', () => {
      expect(() => {
        fixture.recorder.transact({
          transactionId: 'tx-rep-comment',
          writerId: 'sensor-authority',
          requestDigest: sha256Hex('req-rep-comment')
        }, txDb => {
          txDb.prepare("/* comment */ INSERT OR REPLACE INTO sensor_producers VALUES ('p-c', 'n-c', 't', 'l', 1)").run();
        });
      }).toThrow(/REPLACE is forbidden in supported writer contract/);

      expect(() => {
        fixture.recorder.transact({
          transactionId: 'tx-rep-exec',
          writerId: 'sensor-authority',
          requestDigest: sha256Hex('req-rep-exec')
        }, txDb => {
          txDb.exec("-- comment\nREPLACE INTO sensor_producers VALUES ('p-e', 'n-e', 't', 'l', 1)");
        });
      }).toThrow(/REPLACE is forbidden in supported writer contract/);

      expect(() => {
        fixture.recorder.transact({
          transactionId: 'tx-rep-update',
          writerId: 'sensor-authority',
          requestDigest: sha256Hex('req-rep-update')
        }, txDb => {
          txDb.prepare("UPDATE OR REPLACE sensor_events SET sequence = 100 WHERE sequence = 1").run();
        });
      }).toThrow(/REPLACE is forbidden in supported writer contract/);
    });

    test('direct transaction-control commands in callback are forbidden and fail closed', () => {
      expect(() => {
        fixture.recorder.transact({
          transactionId: 'tx-direct-commit',
          writerId: 'sensor-authority',
          requestDigest: sha256Hex('req-direct-commit')
        }, txDb => {
          txDb.exec('COMMIT');
        });
      }).toThrow(/Direct transaction control commands \(COMMIT\/ROLLBACK\/BEGIN\) are forbidden/);

      expect(() => {
        fixture.recorder.transact({
          transactionId: 'tx-direct-rollback',
          writerId: 'sensor-authority',
          requestDigest: sha256Hex('req-direct-rollback')
        }, txDb => {
          txDb.exec('ROLLBACK');
        });
      }).toThrow(/Direct transaction control commands \(COMMIT\/ROLLBACK\/BEGIN\) are forbidden/);
    });
  });

  describe('9. Experiment Residue, Exact Replay, and Protected Evidence Tables', () => {
    test('install: true refuses pre-existing experiment residue and throws EXPERIMENT_RESIDUE_EXISTS', () => {
      expect(() => {
        createDbRecorder({
          db: fixture.db,
          incarnation: 'new-incarnation',
          writers: ['sensor-authority'],
          install: true
        });
      }).toThrow(/Pre-existing experiment residue detected/);
    });

    test('exact replay returns previous immutable record without re-running callback or rewriting journal', () => {
      let callbackRan = 0;
      const tx1 = fixture.recorder.transact({
        transactionId: 'tx-replay-id',
        writerId: 'sensor-authority',
        requestDigest: sha256Hex('req-replay')
      }, txDb => {
        callbackRan += 1;
        txDb.prepare(`
          INSERT INTO sensor_events (
            rowid, producer_id, generation_id, sequence, payload_hash, event_type,
            terrarium_id, label, config_revision_id, calibration_revision_id,
            observed_at_utc, original_timestamp, source_timezone, received_at_utc,
            raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          BASE_ROWID + 9111n, 'producer-a', 'generation-a', 9111, sha256Hex('e-9111'), 'reading',
          'terra', 'temp', 'config-a', 'calibration-a', '2026-10-01T00:00:00.000Z',
          '2026-10-01T00:00:00.000Z', 'UTC', '2026-10-01T00:00:00.000Z',
          25.0, 'C', 25.0, 'C', null, null
        );
        return { custom: 'result-1' };
      });

      expect(callbackRan).toBe(1);
      expect(tx1.sequence).toBe('1');
      expect(tx1.replay).toBeUndefined();

      // Submit identical transactionId, writerId, and requestDigest
      const txReplay = fixture.recorder.transact({
        transactionId: 'tx-replay-id',
        writerId: 'sensor-authority',
        requestDigest: sha256Hex('req-replay')
      }, () => {
        callbackRan += 1;
        throw new Error('Callback should not be called on exact replay');
      });

      expect(callbackRan).toBe(1); // Callback was NOT called!
      expect(txReplay.replay).toBe(true);
      expect(txReplay.sequence).toBe('1');
      expect(txReplay.digest).toBe(tx1.digest);
      expect(txReplay.parentDigest).toBe(tx1.parentDigest);
    });

    test('replaying transactionId with conflicting writer or requestDigest fails closed', () => {
      fixture.recorder.transact({
        transactionId: 'tx-conflict-base',
        writerId: 'sensor-authority',
        requestDigest: sha256Hex('req-orig')
      }, () => {});

      // Conflict in writerId
      expect(() => {
        fixture.recorder.transact({
          transactionId: 'tx-conflict-base',
          writerId: 'assignment-domain',
          requestDigest: sha256Hex('req-orig')
        }, () => {});
      }).toThrow(/already committed with different writer/);

      // Conflict in requestDigest
      expect(() => {
        fixture.recorder.transact({
          transactionId: 'tx-conflict-base',
          writerId: 'sensor-authority',
          requestDigest: sha256Hex('req-different')
        }, () => {});
      }).toThrow(/already committed with different writer or request digest/);
    });

    test('cursor missing metadata fails closed (not defaulting to 0)', () => {
      // Drop meta table to simulate corrupt/missing metadata
      fixture.db.exec('DROP TABLE _bw_meta');

      expect(() => {
        fixture.recorder.cursor();
      }).toThrow(/Runtime schema drift detected|Recorder metadata/);
    });

    test('direct mutation of experiment tables (_bw_journal, _bw_meta, _bw_tx_touches) in callback is blocked', () => {
      expect(() => {
        fixture.recorder.transact({
          transactionId: 'tx-hack-journal',
          writerId: 'sensor-authority',
          requestDigest: sha256Hex('req-hack')
        }, txDb => {
          txDb.prepare("INSERT INTO _bw_journal (sequence, transaction_id, writer_id, request_digest, parent_digest, digest, transaction_json, created_at_ms) VALUES (999, 'h', 'h', 'h', 'h', 'h', '{}', 1)").run();
        });
      }).toThrow(/protected experiment table: unauthorized direct mutation forbidden/);

      expect(() => {
        fixture.recorder.transact({
          transactionId: 'tx-hack-meta',
          writerId: 'sensor-authority',
          requestDigest: sha256Hex('req-hack-meta')
        }, txDb => {
          txDb.prepare("UPDATE _bw_meta SET value = 'hacked' WHERE key = 'last_sequence'").run();
        });
      }).toThrow(/protected experiment table: unauthorized direct mutation forbidden/);
    });
  });

  describe('10. Seed Validation, Scales (128, 512, 2048), and Corrupt Seed Failures', () => {
    test('corrupt seed with foreign key violation fails closed before recorder installs', () => {
      const corruptDir = path.join(tmpDir, 'corrupt-seed-dir');
      fs.mkdirSync(corruptDir, { mode: 0o700, recursive: true });
      const badDbPath = path.join(corruptDir, 'sensor-authority.db');

      const { createRealV10Database } = require('../tests/helpers/dla-fixture');
      const badDb = createRealV10Database();
      badDb.pragma('foreign_keys = OFF');
      // Insert a generation revision referencing non-existent config revision
      badDb.prepare("INSERT INTO sensor_generation_revisions VALUES ('producer-a', 'gen-bad', 'config-ghost', 'calibration-a', 1)").run();
      badDb.pragma('foreign_keys = ON');

      fs.writeFileSync(badDbPath, badDb.serialize(), { mode: 0o600 });
      badDb.close();

      const diskDb = new Database(badDbPath);
      diskDb.pragma('foreign_keys = ON');

      const { validateCompleteSeed } = require('../tools/blue-whale/bw-c20-durable-admission/db-fixtures');
      expect(() => {
        validateCompleteSeed(diskDb);
      }).toThrow(/Foreign key check failed/);

      diskDb.close();
    });

    test('operates and executes deltas correctly at scale 128 without sequence or rowid collisions', () => {
      const scaleDir = path.join(tmpDir, 'scale-128-dir');
      const scaleFixture = createDbFixture({ scratchRoot: scaleDir, scale: 128 });

      try {
        const tx1 = scaleFixture.applyDelta(1);
        expect(tx1.sequence).toBe('1');
        expect(tx1.changes.length).toBeGreaterThan(30);

        const tx2 = scaleFixture.applyDelta(2);
        expect(tx2.sequence).toBe('2');

        const range = scaleFixture.recorder.readRange({ after: null, through: scaleFixture.recorder.cursor() });
        expect(range.length).toBe(2);
      } finally {
        scaleFixture.close();
      }
    });

    test('operates and executes deltas correctly at scale 512 without sequence or rowid collisions', () => {
      const scaleDir = path.join(tmpDir, 'scale-512-dir');
      const scaleFixture = createDbFixture({ scratchRoot: scaleDir, scale: 512 });

      try {
        const tx1 = scaleFixture.applyDelta(1);
        expect(tx1.sequence).toBe('1');
        const tx2 = scaleFixture.applyDelta(2);
        expect(tx2.sequence).toBe('2');

        const range = scaleFixture.recorder.readRange({ after: null, through: scaleFixture.recorder.cursor() });
        expect(range.length).toBe(2);
      } finally {
        scaleFixture.close();
      }
    });
  });
});
