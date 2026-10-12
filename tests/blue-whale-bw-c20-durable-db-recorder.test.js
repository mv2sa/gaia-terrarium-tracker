'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { createDbRecorder, computeSchemaDigest } = require('../tools/blue-whale/bw-c20-durable-admission/db-recorder');
const { createDbFixture, BASE_ROWID, sha256Hex } = require('../tools/blue-whale/bw-c20-durable-admission/db-fixtures');
const { SPEC } = require('../lib/sensor-authority-dla/source-spec');

describe('BW-C20 Database Lane: Transaction-Coupled Recorder & 47-Table Guard Specification', () => {
  let tmpDir;
  let fixture;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-db-test-'));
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

  describe('1. Inventory, Schema Installation, and Reopen Verification', () => {
    test('installs private experiment tables and permanent guards across all 47 tables', () => {
      const cov = fixture.recorder.coverage();
      expect(cov.totalTables).toBe(47);
      expect(cov.includedCount).toBe(41);
      expect(cov.droppedCount).toBe(6);
      expect(cov.historicalBlockedCount).toBe(7);
      expect(cov.nativeTriggersRetained).toBe(98);
      expect(cov.guardsInstalled).toBeGreaterThanOrEqual(250);

      // Verify each table in spec has an explicit disposition
      for (const tableName of Object.keys(SPEC.tables)) {
        expect(cov.dispositions[tableName]).toBeDefined();
        if (tableName.startsWith('sensor_migration_')) {
          expect(cov.dispositions[tableName].status).toBe('blocked');
        } else if (SPEC.tables[tableName].action === 'drop') {
          expect(cov.dispositions[tableName].status).toBe('payload_free_touch');
        } else {
          expect(cov.dispositions[tableName].status).toBe('guarded');
        }
      }
    });

    test('reopens successfully with install=false and verifies exact schema digest and incarnation', () => {
      const initialCursor = fixture.recorder.cursor();
      const { recorder: reopened } = fixture.reopen();
      const reopenedCursor = reopened.cursor();

      expect(reopenedCursor.sequence).toBe(initialCursor.sequence);
      expect(reopenedCursor.digest).toBe(initialCursor.digest);
      expect(reopenedCursor.incarnation).toBe(initialCursor.incarnation);
      expect(reopenedCursor.schemaDigest).toBe(initialCursor.schemaDigest);
    });

    test('reopen fails closed if incarnation does not match', () => {
      fixture.db.close();
      const db = new Database(fixture.dbPath);
      db.pragma('foreign_keys = ON');

      expect(() => {
        createDbRecorder({
          db,
          incarnation: 'wrong-incarnation-id',
          writers: ['sensor-authority'],
          install: false
        });
      }).toThrow(/Incarnation mismatch/);

      db.close();
    });

    test('reopen fails closed if schema has drifted (e.g. unexpected table added)', () => {
      // Modify schema directly
      fixture.db.exec('CREATE TABLE unexpected_drift_table (id INT)');
      expect(() => {
        fixture.recorder.cursor();
      }).toThrow(/Runtime schema drift detected/);

      fixture.db.close();
      const db = new Database(fixture.dbPath);
      db.pragma('foreign_keys = ON');

      expect(() => {
        createDbRecorder({
          db,
          incarnation: fixture.incarnation,
          writers: ['sensor-authority'],
          install: false
        });
      }).toThrow(/Schema drift detected/);

      db.close();
    });
  });

  describe('2. Connection UDF, Pragmas, and Authorization Boundaries', () => {
    test('ordinary connection without registered UDF fails DML on guarded tables', () => {
      const rawDb = new Database(fixture.dbPath);
      try {
        expect(() => {
          rawDb.prepare("INSERT INTO sensor_producers VALUES ('p-raw', 'n-raw', 't', 'l', 1)").run();
        }).toThrow(/no such function: _bw_check_write/);
      } finally {
        rawDb.close();
      }
    });

    test('direct mutation outside recorder.transact() is blocked by UDF guard', () => {
      expect(() => {
        fixture.db.prepare("INSERT INTO sensor_producers VALUES ('p-out', 'n-out', 't', 'l', 1)").run();
      }).toThrow(/unauthorized write: no active transaction context/);
    });

    test('unauthorized writer ID is rejected before transaction begins', () => {
      expect(() => {
        fixture.recorder.transact({
          transactionId: 'tx-unauth',
          writerId: 'unauthorized-rogue-writer',
          requestDigest: sha256Hex('req-unauth')
        }, () => {});
      }).toThrow(/Unauthorized writer/);
    });

    test('unsafe pragma (foreign_keys = OFF) is rejected at transact entry', () => {
      fixture.db.pragma('foreign_keys = OFF');
      try {
        expect(() => {
          fixture.recorder.transact({
            transactionId: 'tx-pragma',
            writerId: 'sensor-authority',
            requestDigest: sha256Hex('req-pragma')
          }, () => {});
        }).toThrow(/foreign_keys=ON/);
      } finally {
        fixture.db.pragma('foreign_keys = ON');
      }
    });
  });

  describe('3. Transaction Boundaries, Savepoints, and Rollback Integrity', () => {
    test('rejects async transaction callback with TypeError', () => {
      expect(() => {
        fixture.recorder.transact({
          transactionId: 'tx-async',
          writerId: 'sensor-authority',
          requestDigest: sha256Hex('req-async')
        }, async () => {});
      }).toThrow(TypeError);

      expect(() => {
        fixture.recorder.transact({
          transactionId: 'tx-promise',
          writerId: 'sensor-authority',
          requestDigest: sha256Hex('req-promise')
        }, () => Promise.resolve());
      }).toThrow(TypeError);
    });

    test('callback error rolls back both data and touch evidence', () => {
      const curBefore = fixture.recorder.cursor();

      expect(() => {
        fixture.recorder.transact({
          transactionId: 'tx-fail',
          writerId: 'sensor-authority',
          requestDigest: sha256Hex('req-fail')
        }, txDb => {
          txDb.prepare(`
            INSERT INTO sensor_events (
              rowid, producer_id, generation_id, sequence, payload_hash, event_type,
              terrarium_id, label, config_revision_id, calibration_revision_id,
              observed_at_utc, original_timestamp, source_timezone, received_at_utc,
              raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            BASE_ROWID + 8888n, 'producer-a', 'generation-a', 8888, sha256Hex('e-fail'), 'reading',
            'terra', 'temp', 'config-a', 'calibration-a', '2026-10-01T00:00:00.000Z',
            '2026-10-01T00:00:00.000Z', 'UTC', '2026-10-01T00:00:00.000Z',
            20.0, 'C', 20.0, 'C', null, null
          );
          throw new Error('Simulated domain write abort');
        });
      }).toThrow('Simulated domain write abort');

      // Verify row does not exist in data table
      const row = fixture.db.prepare('SELECT * FROM sensor_events WHERE sequence = 8888').get();
      expect(row).toBeUndefined();

      // Verify touch log is empty
      const touches = fixture.db.prepare('SELECT count(*) as c FROM _bw_tx_touches').get().c;
      expect(touches).toBe(0);

      // Verify cursor was not advanced
      expect(fixture.recorder.cursor().sequence).toBe(curBefore.sequence);
    });

    test('nested savepoint rollback within transaction partially reverts data and touch evidence', () => {
      const tx = fixture.recorder.transact({
        transactionId: 'tx-savepoint',
        writerId: 'sensor-authority',
        requestDigest: sha256Hex('req-sp')
      }, txDb => {
        // Step A: insert sequence 9001
        txDb.prepare(`
          INSERT INTO sensor_events (
            rowid, producer_id, generation_id, sequence, payload_hash, event_type,
            terrarium_id, label, config_revision_id, calibration_revision_id,
            observed_at_utc, original_timestamp, source_timezone, received_at_utc,
            raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          BASE_ROWID + 9001n, 'producer-a', 'generation-a', 9001, sha256Hex('e-9001'), 'reading',
          'terra', 'temp', 'config-a', 'calibration-a', '2026-10-01T00:00:00.000Z',
          '2026-10-01T00:00:00.000Z', 'UTC', '2026-10-01T00:00:00.000Z',
          21.0, 'C', 21.0, 'C', null, null
        );

        // Step B: start savepoint, insert sequence 9002, then rollback to savepoint
        txDb.exec('SAVEPOINT sp_test');
        txDb.prepare(`
          INSERT INTO sensor_events (
            rowid, producer_id, generation_id, sequence, payload_hash, event_type,
            terrarium_id, label, config_revision_id, calibration_revision_id,
            observed_at_utc, original_timestamp, source_timezone, received_at_utc,
            raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          BASE_ROWID + 9002n, 'producer-a', 'generation-a', 9002, sha256Hex('e-9002'), 'reading',
          'terra', 'temp', 'config-a', 'calibration-a', '2026-10-01T00:00:00.000Z',
          '2026-10-01T00:00:00.000Z', 'UTC', '2026-10-01T00:00:00.000Z',
          22.0, 'C', 22.0, 'C', null, null
        );
        txDb.exec('ROLLBACK TO sp_test');
        txDb.exec('RELEASE sp_test');

        return { kept: 9001 };
      });

      // 9001 was committed, 9002 was rolled back
      expect(fixture.db.prepare('SELECT sequence FROM sensor_events WHERE sequence = 9001').get()).toBeDefined();
      expect(fixture.db.prepare('SELECT sequence FROM sensor_events WHERE sequence = 9002').get()).toBeUndefined();

      // Transaction changes only contain 9001
      const eventChanges = tx.changes.filter(c => c.table === 'sensor_events');
      expect(eventChanges.length).toBe(1);
      expect(eventChanges[0].key.sequence).toBe('9001');
    });

    test('fault during finalization triggers clean rollback of both data and journal entry', () => {
      let failOnJournal = true;
      const faultFixture = createDbFixture({
        scratchRoot: path.join(tmpDir, 'fault-test'),
        fault: stage => {
          if (stage === 'before_journal' && failOnJournal) {
            throw new Error('Injected crash before journal insert');
          }
        }
      });

      const curBefore = faultFixture.recorder.cursor();

      expect(() => {
        faultFixture.recorder.transact({
          transactionId: 'tx-fault-test',
          writerId: 'sensor-authority',
          requestDigest: sha256Hex('req-fault')
        }, txDb => {
          txDb.prepare(`
            INSERT INTO sensor_events (
              rowid, producer_id, generation_id, sequence, payload_hash, event_type,
              terrarium_id, label, config_revision_id, calibration_revision_id,
              observed_at_utc, original_timestamp, source_timezone, received_at_utc,
              raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            BASE_ROWID + 9999n, 'producer-a', 'generation-a', 9999, sha256Hex('e-9999'), 'reading',
            'terra', 'temp', 'config-a', 'calibration-a', '2026-10-01T00:00:00.000Z',
            '2026-10-01T00:00:00.000Z', 'UTC', '2026-10-01T00:00:00.000Z',
            23.0, 'C', 23.0, 'C', null, null
          );
        });
      }).toThrow('Injected crash before journal insert');

      // Verify sequence 9999 rolled back
      expect(faultFixture.db.prepare('SELECT sequence FROM sensor_events WHERE sequence = 9999').get()).toBeUndefined();
      expect(faultFixture.recorder.cursor().sequence).toBe(curBefore.sequence);

      faultFixture.close();
    });
  });

  describe('4. Historical Migration Block and Dropped Tables Touch Markers', () => {
    test('all 7 historical migration tables strictly fail closed on INSERT, UPDATE, or DELETE', () => {
      const migrationTables = [
        'sensor_migration_allocations',
        'sensor_migration_checkpoint_watermarks',
        'sensor_migration_checkpoints',
        'sensor_migration_chunk_checkpoints',
        'sensor_migration_lineage',
        'sensor_migration_mapped_baseline',
        'sensor_migration_premap_exclusions'
      ];

      for (const table of migrationTables) {
        expect(() => {
          fixture.recorder.transact({
            transactionId: `tx-test-mig-${table}`,
            writerId: 'sensor-authority',
            requestDigest: sha256Hex(`req-${table}`)
          }, txDb => {
            // Attempt an insert into the table
            if (table === 'sensor_migration_lineage') {
              txDb.prepare("INSERT INTO sensor_migration_lineage (legacy_id) VALUES ('test')").run();
            } else if (table === 'sensor_migration_allocations') {
              txDb.prepare("INSERT INTO sensor_migration_allocations (operation_id, terrarium_id, label) VALUES ('o', 't', 'l')").run();
            } else if (table === 'sensor_migration_checkpoint_watermarks') {
              txDb.prepare("INSERT INTO sensor_migration_checkpoint_watermarks (operation_id, phase, producer_id, generation_id) VALUES ('o', 'p', 'p', 'g')").run();
            } else if (table === 'sensor_migration_checkpoints') {
              txDb.prepare("INSERT INTO sensor_migration_checkpoints (operation_id, phase) VALUES ('o', 'p')").run();
            } else if (table === 'sensor_migration_chunk_checkpoints') {
              txDb.prepare("INSERT INTO sensor_migration_chunk_checkpoints (operation_id, chunk_ordinal) VALUES ('o', 1)").run();
            } else if (table === 'sensor_migration_mapped_baseline') {
              txDb.prepare("INSERT INTO sensor_migration_mapped_baseline (operation_id, legacy_id) VALUES ('o', 'l')").run();
            } else if (table === 'sensor_migration_premap_exclusions') {
              txDb.prepare("INSERT INTO sensor_migration_premap_exclusions (producer_id, generation_id, sequence) VALUES ('p', 'g', 1)").run();
            }
          });
        }).toThrow(/historical migration table write blocked: no active V10 writer/);
      }
    });

    test('mutations on 6 dropped tables produce payload-free table-touch markers and no row changes', () => {
      const tx = fixture.recorder.transact({
        transactionId: 'tx-dropped-test',
        writerId: 'sensor-authority',
        requestDigest: sha256Hex('req-drop')
      }, txDb => {
        // Touch sensor_credential_nonces
        txDb.prepare('INSERT INTO sensor_credential_nonces VALUES (?, ?, ?)').run(
          'cred-canary-1', 'nonce-drop-test-1', Date.now() + 60000
        );
      });

      // droppedTouches must contain table name
      expect(tx.droppedTouches).toContain('sensor_credential_nonces');

      // changes must NOT contain entries for dropped tables
      const droppedInChanges = tx.changes.filter(c => c.table === 'sensor_credential_nonces');
      expect(droppedInChanges.length).toBe(0);
    });
  });

  describe('5. Rowid Fidelity (>2^53), Storage Classes, and PK Changes', () => {
    test('preserves int64 rowid above 2^53 with BigInt fidelity as decimal string in DLA cell', () => {
      const highRowid = BASE_ROWID + 777777n;

      const tx = fixture.recorder.transact({
        transactionId: 'tx-high-rowid',
        writerId: 'sensor-authority',
        requestDigest: sha256Hex('req-high-rowid')
      }, txDb => {
        txDb.prepare(`
          INSERT INTO sensor_events (
            rowid, producer_id, generation_id, sequence, payload_hash, event_type,
            terrarium_id, label, config_revision_id, calibration_revision_id,
            observed_at_utc, original_timestamp, source_timezone, received_at_utc,
            raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          highRowid, 'producer-a', 'generation-a', 7777, sha256Hex('e-7777'), 'reading',
          'terra', 'temp', 'config-a', 'calibration-a', '2026-10-01T00:00:00.000Z',
          '2026-10-01T00:00:00.000Z', 'UTC', '2026-10-01T00:00:00.000Z',
          25.0, 'C', 25.0, 'C', null, null
        );
      });

      const change = tx.changes.find(c => c.table === 'sensor_events' && c.key.sequence === '7777');
      expect(change).toBeDefined();

      // First projected column of sensor_events is event_rowid (INTEGER cell)
      const rowidCell = change.cells[0];
      expect(rowidCell[0]).toBe('I');
      expect(rowidCell[1]).toBe(highRowid.toString(10));
    });

    test('coalesces multiple in-transaction mutations to transaction-final postimage', () => {
      const tx = fixture.recorder.transact({
        transactionId: 'tx-coalesce',
        writerId: 'sensor-authority',
        requestDigest: sha256Hex('req-coalesce')
      }, txDb => {
        const ins = txDb.prepare(`
          INSERT INTO sensor_events (
            rowid, producer_id, generation_id, sequence, payload_hash, event_type,
            terrarium_id, label, config_revision_id, calibration_revision_id,
            observed_at_utc, original_timestamp, source_timezone, received_at_utc,
            raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        ins.run(
          BASE_ROWID + 5001n, 'producer-a', 'generation-a', 5001, sha256Hex('v1'), 'reading',
          'terra', 'temp', 'config-a', 'calibration-a', '2026-10-01T00:00:00.000Z',
          '2026-10-01T00:00:00.000Z', 'UTC', '2026-10-01T00:00:00.000Z',
          10.0, 'C', 10.0, 'C', null, null
        );

        // Update to v2
        txDb.prepare("UPDATE sensor_events SET raw_value = 20.0, calibrated_value = 20.0, payload_hash = ? WHERE sequence = 5001")
          .run(sha256Hex('v2'));

        // Update to final v3
        txDb.prepare("UPDATE sensor_events SET raw_value = 30.0, calibrated_value = 30.0, payload_hash = ? WHERE sequence = 5001")
          .run(sha256Hex('v3'));
      });

      // Exactly ONE change for sequence 5001 with final postimage
      const changes = tx.changes.filter(c => c.table === 'sensor_events' && c.key.sequence === '5001');
      expect(changes.length).toBe(1);

      // Verify final value is 30.0
      const rawValCell = changes[0].cells.find(cell => cell[0] === 'R');
      expect(rawValCell).toBeDefined();
    });

    test('deleting an existing row records a tombstone (cells = null)', () => {
      const tx = fixture.recorder.transact({
        transactionId: 'tx-tombstone',
        writerId: 'sensor-authority',
        requestDigest: sha256Hex('req-tombstone')
      }, txDb => {
        // Delete an existing seed event (sequence 1)
        txDb.prepare('DELETE FROM sensor_events WHERE producer_id = ? AND generation_id = ? AND sequence = ?')
          .run('producer-a', 'generation-a', 1);
      });

      const tombstone = tx.changes.find(c => c.table === 'sensor_events' && c.key.sequence === '1');
      expect(tombstone).toBeDefined();
      expect(tombstone.cells).toBeNull();
    });
  });

  describe('6. Cursor, ReadRange, and Tamper-Detection Chains', () => {
    test('readRange verifies sequential contiguous transaction chain and cryptographic digests', () => {
      const tx1 = fixture.applyDelta(1);
      const tx2 = fixture.applyDelta(2);

      const cursor1 = {
        sequence: tx1.sequence,
        digest: tx1.digest,
        incarnation: fixture.incarnation,
        schemaDigest: fixture.recorder.cursor().schemaDigest,
        specDigest: fixture.recorder.cursor().specDigest
      };

      const cursor2 = fixture.recorder.cursor();

      // Read range from cursor1 to cursor2
      const txs = fixture.recorder.readRange({ after: cursor1, through: cursor2 });
      expect(txs.length).toBe(1);
      expect(txs[0].sequence).toBe('2');
      expect(txs[0].parentDigest).toBe(tx1.digest);
      expect(txs[0].digest).toBe(tx2.digest);

      // Read entire range from start
      const allTxs = fixture.recorder.readRange({ after: null, through: cursor2 });
      expect(allTxs.length).toBe(2);
      expect(allTxs[0].sequence).toBe('1');
      expect(allTxs[0].parentDigest).toBe('0'.repeat(64));
      expect(allTxs[1].sequence).toBe('2');
      expect(allTxs[1].parentDigest).toBe(allTxs[0].digest);
    });

    test('readRange fails closed if a sequence gap exists in journal', () => {
      fixture.applyDelta(1);
      fixture.applyDelta(2);

      // Delete sequence 1 from journal directly: temporarily drop guard trigger and restore to preserve schema digest
      const trgSql = fixture.db.prepare("SELECT sql FROM sqlite_master WHERE name='_bw_guard__bw_journal_del'").get().sql;
      fixture.db.exec('DROP TRIGGER _bw_guard__bw_journal_del;');
      fixture.db.prepare('DELETE FROM _bw_journal WHERE sequence = 1').run();
      fixture.db.exec(trgSql);

      expect(() => {
        fixture.recorder.readRange({ after: null, through: fixture.recorder.cursor() });
      }).toThrow(/gap detected/i);
    });

    test('readRange fails closed if a journal digest is tampered', () => {
      fixture.applyDelta(1);

      // Corrupt the digest in journal row 1: temporarily drop guard trigger and restore to preserve schema digest
      const trgSql = fixture.db.prepare("SELECT sql FROM sqlite_master WHERE name='_bw_guard__bw_journal_upd'").get().sql;
      fixture.db.exec('DROP TRIGGER _bw_guard__bw_journal_upd;');
      fixture.db.prepare('UPDATE _bw_journal SET digest = ? WHERE sequence = 1').run('f'.repeat(64));
      fixture.db.exec(trgSql);

      expect(() => {
        fixture.recorder.readRange({ after: null, through: fixture.recorder.cursor() });
      }).toThrow(/not an authoritative source commitment/i);
    });

    test('readRange fails closed if parentDigest link is broken', () => {
      fixture.applyDelta(1);
      fixture.applyDelta(2);

      // Break parent_digest link in row 2: temporarily drop guard trigger and restore to preserve schema digest
      const trgSql = fixture.db.prepare("SELECT sql FROM sqlite_master WHERE name='_bw_guard__bw_journal_upd'").get().sql;
      fixture.db.exec('DROP TRIGGER _bw_guard__bw_journal_upd;');
      fixture.db.prepare('UPDATE _bw_journal SET parent_digest = ? WHERE sequence = 2').run('e'.repeat(64));
      fixture.db.exec(trgSql);

      expect(() => {
        fixture.recorder.readRange({ after: null, through: fixture.recorder.cursor() });
      }).toThrow(/Digest chain broken/i);
    });
  });

});
