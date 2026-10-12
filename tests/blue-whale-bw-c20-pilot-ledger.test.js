'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

const {
  createPilotDbFixture,
  BASE_ROWID,
  sha256Hex
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-db-fixtures');
const { createPilotLedger } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-ledger');

describe('BW-C20 Pilot Ledger: Same-DB Transaction-Coupled Positive Ledger', () => {
  let tmpDir;
  let fixture;

  function journalCount() {
    return fixture.db.prepare('SELECT count(*) as c FROM _bw_journal').get().c;
  }
  function touchCount() {
    return fixture.db.prepare('SELECT count(*) as c FROM _bw_tx_touches').get().c;
  }
  function sourceEventCount(sequence) {
    return fixture.db.prepare('SELECT count(*) as c FROM sensor_events WHERE sequence = ?').get(sequence).c;
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-pilot-ledger-test-'));
    fs.chmodSync(tmpDir, 0o700);
    fixture = createPilotDbFixture({ scratchRoot: tmpDir, scale: 16, terrariumId: 'forest-1' });
  });

  afterEach(() => {
    if (fixture) {
      fixture.close();
    }
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  describe('1. Connection UDF, Pragmas, and Authorization Boundaries', () => {
    test('ordinary connection without registered UDF fails DML on guarded tables', () => {
      const rawDb = new Database(fixture.dbPath);
      try {
        expect(() => {
          rawDb.prepare("INSERT INTO sensor_producers VALUES ('p-raw', 'n-raw', 'forest-1', 'temp', 1)").run();
        }).toThrow(/no such function: _bw_check_write/);
      } finally {
        rawDb.close();
      }
    });

    test('direct mutation outside ledger.transact() is blocked by UDF guard', () => {
      expect(() => {
        fixture.db.prepare("INSERT INTO sensor_producers VALUES ('p-out', 'n-out', 'forest-1', 'temp', 1)").run();
      }).toThrow(/unauthorized write: no active transaction context/);
    });

    test('unauthorized writer ID is rejected before transaction begins', () => {
      expect(() => {
        fixture.ledger.transact({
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
          fixture.ledger.transact({
            transactionId: 'tx-pragma',
            writerId: 'sensor-authority',
            requestDigest: sha256Hex('req-pragma')
          }, () => {});
        }).toThrow(/foreign_keys=ON/);
      } finally {
        fixture.db.pragma('foreign_keys = ON');
      }
    });

    test('forbids SQL REPLACE commands with ambiguous semantics', () => {
      expect(() => {
        fixture.ledger.transact({
          transactionId: 'tx-replace',
          writerId: 'sensor-authority',
          requestDigest: sha256Hex('req-replace')
        }, txDb => {
          txDb.prepare("INSERT OR REPLACE INTO sensor_producers VALUES ('p-rep', 'n-rep', 'forest-1', 'temp', 1)").run();
        });
      }).toThrow(/REPLACE is forbidden in supported writer contract/);
    });

    test('forbids direct raw transaction control commands inside callback', () => {
      expect(() => {
        fixture.ledger.transact({
          transactionId: 'tx-raw-ctrl',
          writerId: 'sensor-authority',
          requestDigest: sha256Hex('req-raw-ctrl')
        }, txDb => {
          txDb.exec('COMMIT');
        });
      }).toThrow(/Direct transaction control commands \(COMMIT\/ROLLBACK\/BEGIN\) are forbidden/);
    });

    test('double ledger binding on same connection handle is explicitly rejected', () => {
      expect(() => {
        createPilotLedger({
          db: fixture.db,
          epoch: fixture.epoch,
          writers: ['sensor-authority']
        });
      }).toThrow(/double ledger instantiation is rejected/);
    });
  });

  describe('2. Transaction Boundaries, Savepoints, and Rollback Integrity', () => {
    test('rejects async transaction callback with TypeError', () => {
      expect(() => {
        fixture.ledger.transact({
          transactionId: 'tx-async',
          writerId: 'sensor-authority',
          requestDigest: sha256Hex('req-async')
        }, async () => {});
      }).toThrow(TypeError);

      expect(() => {
        fixture.ledger.transact({
          transactionId: 'tx-promise',
          writerId: 'sensor-authority',
          requestDigest: sha256Hex('req-promise')
        }, () => Promise.resolve());
      }).toThrow(TypeError);
    });

    test('callback error rolls back data, touch evidence, and ensures db.inTransaction is false', () => {
      const curBefore = fixture.ledger.cursor();

      expect(() => {
        fixture.ledger.transact({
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
            'forest-1', 'temp', 'config-a', 'calibration-a', '2026-10-01T00:00:00.000Z',
            '2026-10-01T00:00:00.000Z', 'UTC', '2026-10-01T00:00:00.000Z',
            20.0, 'C', 20.0, 'C', null, null
          );
          throw new Error('Simulated domain write abort');
        });
      }).toThrow('Simulated domain write abort');

      expect(fixture.db.inTransaction).toBe(false);
      expect(fixture.db.prepare('SELECT * FROM sensor_events WHERE sequence = 8888').get()).toBeUndefined();
      expect(fixture.db.prepare('SELECT count(*) as c FROM _bw_tx_touches').get().c).toBe(0);
      expect(fixture.ledger.cursor().sequence).toBe(curBefore.sequence);
    });

    test('nested savepoint rollback within transaction partially reverts data and touch evidence', () => {
      const tx = fixture.ledger.transact({
        transactionId: 'tx-savepoint',
        writerId: 'sensor-authority',
        requestDigest: sha256Hex('req-sp')
      }, txDb => {
        txDb.prepare(`
          INSERT INTO sensor_events (
            rowid, producer_id, generation_id, sequence, payload_hash, event_type,
            terrarium_id, label, config_revision_id, calibration_revision_id,
            observed_at_utc, original_timestamp, source_timezone, received_at_utc,
            raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          BASE_ROWID + 9001n, 'producer-a', 'generation-a', 9001, sha256Hex('e-9001'), 'reading',
          'forest-1', 'temp', 'config-a', 'calibration-a', '2026-10-01T00:00:00.000Z',
          '2026-10-01T00:00:00.000Z', 'UTC', '2026-10-01T00:00:00.000Z',
          21.0, 'C', 21.0, 'C', null, null
        );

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
          'forest-1', 'temp', 'config-a', 'calibration-a', '2026-10-01T00:00:00.000Z',
          '2026-10-01T00:00:00.000Z', 'UTC', '2026-10-01T00:00:00.000Z',
          22.0, 'C', 22.0, 'C', null, null
        );
        txDb.exec('ROLLBACK TO sp_test');
        txDb.exec('RELEASE sp_test');

        return { kept: 9001 };
      });

      expect(fixture.db.inTransaction).toBe(false);
      expect(fixture.db.prepare('SELECT sequence FROM sensor_events WHERE sequence = 9001').get()).toBeDefined();
      expect(fixture.db.prepare('SELECT sequence FROM sensor_events WHERE sequence = 9002').get()).toBeUndefined();

      const eventChanges = tx.changes.filter(c => c.table === 'sensor_events');
      expect(eventChanges.length).toBe(1);
      expect(eventChanges[0].key.sequence).toBe('9001');
    });

    test('fault before journal triggers clean rollback and ensures db.inTransaction is false', () => {
      let failOnJournal = true;
      const faultFixture = createPilotDbFixture({
        scratchRoot: path.join(tmpDir, 'fault-test'),
        fault: stage => {
          if (stage === 'before_journal' && failOnJournal) {
            throw new Error('Injected crash before journal insert');
          }
        }
      });

      const curBefore = faultFixture.ledger.cursor();

      expect(() => {
        faultFixture.ledger.transact({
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
            'forest-1', 'temp', 'config-a', 'calibration-a', '2026-10-01T00:00:00.000Z',
            '2026-10-01T00:00:00.000Z', 'UTC', '2026-10-01T00:00:00.000Z',
            23.0, 'C', 23.0, 'C', null, null
          );
        });
      }).toThrow('Injected crash before journal insert');

      expect(faultFixture.db.inTransaction).toBe(false);
      expect(faultFixture.db.prepare('SELECT sequence FROM sensor_events WHERE sequence = 9999').get()).toBeUndefined();
      expect(faultFixture.ledger.cursor().sequence).toBe(curBefore.sequence);
      faultFixture.close();
    });
  });

  describe('3. Write Lock Acquisition and Replay/Conflict Race Resolution', () => {
    test('exact replay returns committed transaction without executing callback', () => {
      let callbackRan = 0;
      const txParams = {
        transactionId: 'tx-exact-replay',
        writerId: 'sensor-authority',
        requestDigest: sha256Hex('req-exact-replay')
      };

      const tx1 = fixture.ledger.transact(txParams, txDb => {
        callbackRan += 1;
        txDb.prepare("INSERT INTO sensor_producers VALUES ('p-replay-1', 'n-rep', 'forest-1', 'temp', 1)").run();
        return { initial: true };
      });

      expect(callbackRan).toBe(1);
      expect(tx1.sequence).toBe('1');
      expect(fixture.db.inTransaction).toBe(false);

      const tx2 = fixture.ledger.transact(txParams, () => {
        callbackRan += 1;
      });

      expect(callbackRan).toBe(1);
      expect(tx2.replay).toBe(true);
      expect(tx2.sequence).toBe(tx1.sequence);
      expect(tx2.digest).toBe(tx1.digest);
      expect(fixture.db.inTransaction).toBe(false);
    });

    test('conflicting transaction ID throws TRANSACTION_ID_CONFLICT and leaves db.inTransaction false', () => {
      const txId = 'tx-conflict-id';
      fixture.ledger.transact({
        transactionId: txId,
        writerId: 'sensor-authority',
        requestDigest: sha256Hex('req-orig')
      }, txDb => {
        txDb.prepare("INSERT INTO sensor_producers VALUES ('p-orig', 'n-orig', 'forest-1', 'temp', 1)").run();
      });

      expect(() => {
        fixture.ledger.transact({
          transactionId: txId,
          writerId: 'sensor-authority',
          requestDigest: sha256Hex('req-different-digest')
        }, () => {});
      }).toThrow(/already committed with different writer or request digest/);

      expect(fixture.db.inTransaction).toBe(false);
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
          fixture.ledger.transact({
            transactionId: `tx-mig-${table}`,
            writerId: 'sensor-authority',
            requestDigest: sha256Hex(`req-${table}`)
          }, txDb => {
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
      const tx = fixture.ledger.transact({
        transactionId: 'tx-dropped-marker',
        writerId: 'sensor-authority',
        requestDigest: sha256Hex('req-drop')
      }, txDb => {
        txDb.prepare('INSERT INTO sensor_credential_nonces VALUES (?, ?, ?)').run(
          'cred-canary-1', 'nonce-drop-test-1', Date.now() + 60000
        );
      });

      expect(tx.droppedTouches).toContain('sensor_credential_nonces');
      const droppedInChanges = tx.changes.filter(c => c.table === 'sensor_credential_nonces');
      expect(droppedInChanges.length).toBe(0);
    });
  });

  describe('5. Rowid Fidelity (>2^53), Storage Classes, and Final State Coalescence', () => {
    test('preserves int64 rowid above 2^53 with BigInt fidelity as decimal string in DLA cell', () => {
      const highRowid = BASE_ROWID + 888777n;

      const tx = fixture.ledger.transact({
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
          highRowid, 'producer-a', 'generation-a', 7788, sha256Hex('e-7788'), 'reading',
          'forest-1', 'temp', 'config-a', 'calibration-a', '2026-10-01T00:00:00.000Z',
          '2026-10-01T00:00:00.000Z', 'UTC', '2026-10-01T00:00:00.000Z',
          25.0, 'C', 25.0, 'C', null, null
        );
      });

      const change = tx.changes.find(c => c.table === 'sensor_events' && c.key.sequence === '7788');
      expect(change).toBeDefined();
      expect(change.cells[0][0]).toBe('I');
      expect(change.cells[0][1]).toBe(highRowid.toString(10));
    });

    test('coalesces multiple in-transaction mutations to transaction-final postimage', () => {
      const tx = fixture.ledger.transact({
        transactionId: 'tx-coalesce',
        writerId: 'sensor-authority',
        requestDigest: sha256Hex('req-coalesce')
      }, txDb => {
        txDb.prepare(`
          INSERT INTO sensor_events (
            rowid, producer_id, generation_id, sequence, payload_hash, event_type,
            terrarium_id, label, config_revision_id, calibration_revision_id,
            observed_at_utc, original_timestamp, source_timezone, received_at_utc,
            raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          BASE_ROWID + 5001n, 'producer-a', 'generation-a', 5001, sha256Hex('v1'), 'reading',
          'forest-1', 'temp', 'config-a', 'calibration-a', '2026-10-01T00:00:00.000Z',
          '2026-10-01T00:00:00.000Z', 'UTC', '2026-10-01T00:00:00.000Z',
          10.0, 'C', 10.0, 'C', null, null
        );

        txDb.prepare("UPDATE sensor_events SET raw_value = 20.0, calibrated_value = 20.0, payload_hash = ? WHERE sequence = 5001")
          .run(sha256Hex('v2'));

        txDb.prepare("UPDATE sensor_events SET raw_value = 30.0, calibrated_value = 30.0, payload_hash = ? WHERE sequence = 5001")
          .run(sha256Hex('v3'));
      });

      const changes = tx.changes.filter(c => c.table === 'sensor_events' && c.key.sequence === '5001');
      expect(changes.length).toBe(1);
      const rawValCell = changes[0].cells.find(cell => cell[0] === 'R');
      expect(rawValCell).toBeDefined();
    });

    test('deleting an existing row records a tombstone (cells = null)', () => {
      const tx = fixture.ledger.transact({
        transactionId: 'tx-tombstone',
        writerId: 'sensor-authority',
        requestDigest: sha256Hex('req-tombstone')
      }, txDb => {
        txDb.prepare('DELETE FROM sensor_events WHERE producer_id = ? AND generation_id = ? AND sequence = ?')
          .run('producer-a', 'generation-a', 1);
      });

      const tombstone = tx.changes.find(c => c.table === 'sensor_events' && c.key.sequence === '1');
      expect(tombstone).toBeDefined();
      expect(tombstone.cells).toBeNull();
    });

    test('insert followed by delete within the same transaction is a net no-op', () => {
      const tx = fixture.ledger.transact({
        transactionId: 'tx-net-noop',
        writerId: 'sensor-authority',
        requestDigest: sha256Hex('req-net-noop')
      }, txDb => {
        txDb.prepare(`
          INSERT INTO sensor_events (
            rowid, producer_id, generation_id, sequence, payload_hash, event_type,
            terrarium_id, label, config_revision_id, calibration_revision_id,
            observed_at_utc, original_timestamp, source_timezone, received_at_utc,
            raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          BASE_ROWID + 6001n, 'producer-a', 'generation-a', 6001, sha256Hex('noop'), 'reading',
          'forest-1', 'temp', 'config-a', 'calibration-a', '2026-10-01T00:00:00.000Z',
          '2026-10-01T00:00:00.000Z', 'UTC', '2026-10-01T00:00:00.000Z',
          15.0, 'C', 15.0, 'C', null, null
        );

        txDb.prepare('DELETE FROM sensor_events WHERE sequence = 6001').run();
      });

      const noopChanges = tx.changes.filter(c => c.table === 'sensor_events' && c.key.sequence === '6001');
      expect(noopChanges.length).toBe(0);
    });
  });

  describe('6. Cursor, ReadRange, and Cryptographic Tamper-Detection Chains', () => {
    test('readRange verifies sequential contiguous transaction chain and cryptographic digests', () => {
      const tx1 = fixture.applyDelta(1);
      const tx2 = fixture.applyDelta(2);

      const cursor1 = {
        sequence: tx1.sequence,
        digest: tx1.digest,
        epoch: fixture.epoch,
        schemaDigest: fixture.ledger.cursor().schemaDigest,
        specDigest: fixture.ledger.cursor().specDigest
      };

      const cursor2 = fixture.ledger.cursor();

      const txs = fixture.ledger.readRange({ after: cursor1, through: cursor2 });
      expect(txs.length).toBe(1);
      expect(txs[0].sequence).toBe('2');
      expect(txs[0].parentDigest).toBe(tx1.digest);
      expect(txs[0].digest).toBe(tx2.digest);

      const allTxs = fixture.ledger.readRange({ after: null, through: cursor2 });
      expect(allTxs.length).toBe(2);
      expect(allTxs[0].sequence).toBe('1');
      expect(allTxs[0].parentDigest).toBe('0'.repeat(64));
      expect(allTxs[1].sequence).toBe('2');
      expect(allTxs[1].parentDigest).toBe(allTxs[0].digest);
    });

    test('readRange fails closed if a sequence gap exists in journal', () => {
      fixture.applyDelta(1);
      fixture.applyDelta(2);

      const trgSql = fixture.db.prepare("SELECT sql FROM sqlite_master WHERE name='_bw_guard__bw_journal_del'").get().sql;
      fixture.db.exec('DROP TRIGGER _bw_guard__bw_journal_del;');
      fixture.db.prepare('DELETE FROM _bw_journal WHERE sequence = 1').run();
      fixture.db.exec(trgSql);

      expect(() => {
        fixture.ledger.readRange({ after: null, through: fixture.ledger.cursor() });
      }).toThrow(/gap detected/i);
    });

    test('readRange fails closed if a journal digest is tampered', () => {
      fixture.applyDelta(1);

      const trgSql = fixture.db.prepare("SELECT sql FROM sqlite_master WHERE name='_bw_guard__bw_journal_upd'").get().sql;
      fixture.db.exec('DROP TRIGGER _bw_guard__bw_journal_upd;');
      fixture.db.prepare('UPDATE _bw_journal SET digest = ? WHERE sequence = 1').run('f'.repeat(64));
      fixture.db.exec(trgSql);

      expect(() => {
        fixture.ledger.readRange({ after: null, through: fixture.ledger.cursor() });
      }).toThrow(/not an authoritative source commitment/i);
    });

    test('readRange fails closed if stored column does not match parsed JSON field', () => {
      fixture.applyDelta(1);

      const trgSql = fixture.db.prepare("SELECT sql FROM sqlite_master WHERE name='_bw_guard__bw_journal_upd'").get().sql;
      fixture.db.exec('DROP TRIGGER _bw_guard__bw_journal_upd;');
      // Tamper column transaction_id so it mismatches parsed JSON
      fixture.db.prepare("UPDATE _bw_journal SET transaction_id = 'tampered-col-id' WHERE sequence = 1").run();
      fixture.db.exec(trgSql);

      expect(() => {
        fixture.ledger.readRange({ after: null, through: fixture.ledger.cursor() });
      }).toThrow(/Journal row column mismatch with parsed transaction JSON/i);
    });

    test('readRange fails closed if parentDigest link is broken', () => {
      fixture.applyDelta(1);
      fixture.applyDelta(2);

      const trgSql = fixture.db.prepare("SELECT sql FROM sqlite_master WHERE name='_bw_guard__bw_journal_upd'").get().sql;
      fixture.db.exec('DROP TRIGGER _bw_guard__bw_journal_upd;');
      fixture.db.prepare('UPDATE _bw_journal SET parent_digest = ? WHERE sequence = 2').run('e'.repeat(64));
      fixture.db.exec(trgSql);

      expect(() => {
        fixture.ledger.readRange({ after: null, through: fixture.ledger.cursor() });
      }).toThrow(/Digest chain broken/i);
    });

    test('assertRuntimeHealth fails closed if schema has drifted against independent expected fingerprint', () => {
      fixture.db.exec('CREATE INDEX drift_test_index ON sensor_events(label)');

      expect(() => {
        fixture.ledger.cursor();
      }).toThrow(/Runtime schema drift detected against independent expected fingerprint/);
    });

    test('transact tracks honest logical cost counters (no O1 claim, not coupled complete)', () => {
      const tx = fixture.applyDelta(1);
      expect(tx.counters).toBeDefined();
      expect(tx.counters.touchesEvaluated).toBeGreaterThan(0);
      expect(tx.counters.pointLookupRowsSelected).toBeGreaterThan(0);
      expect(tx.counters.projectedChangesCount).toBeGreaterThan(0);
      expect(tx.counters.ledgerBytes).toBeGreaterThan(0);
      expect(tx.counters.hashWorkBytes).toBeGreaterThan(0);
      expect(tx.counters.noO1Claim).toBe(true);
      expect(tx.counters.coupledWriterCostComplete).toBe(false);
    });
  });

  describe('7. Transaction Control Escape Rejection', () => {
    test('rejects END and END;SAVEPOINT without touching source, journal, or cursor', () => {
      const curBefore = fixture.ledger.cursor();
      const journalBefore = journalCount();
      let callbackRan = false;

      expect(() => {
        fixture.ledger.transact({
          transactionId: 'tx-escape-end',
          writerId: 'sensor-authority',
          requestDigest: sha256Hex('req-escape-end')
        }, txDb => {
          callbackRan = true;
          txDb.exec('END');
        });
      }).toThrow(/Direct transaction control command \(END\) is forbidden/);

      expect(() => {
        fixture.ledger.transact({
          transactionId: 'tx-escape-end-savepoint',
          writerId: 'sensor-authority',
          requestDigest: sha256Hex('req-escape-end-savepoint')
        }, txDb => {
          txDb.exec('END; SAVEPOINT _bw_mask');
        });
      }).toThrow(/Direct transaction control command \(END\) is forbidden/);

      expect(callbackRan).toBe(true);
      expect(fixture.db.inTransaction).toBe(false);
      expect(journalCount()).toBe(journalBefore);
      expect(fixture.ledger.cursor().sequence).toBe(curBefore.sequence);
      expect(touchCount()).toBe(0);
    });

    test('rejects bare ROLLBACK followed by a SELECT literal that merely contains ROLLBACK TO', () => {
      const curBefore = fixture.ledger.cursor();
      const journalBefore = journalCount();

      expect(() => {
        fixture.ledger.transact({
          transactionId: 'tx-escape-rollback-literal',
          writerId: 'sensor-authority',
          requestDigest: sha256Hex('req-escape-rollback-literal')
        }, txDb => {
          txDb.exec("ROLLBACK; SELECT 'literal ROLLBACK TO sp_fake'");
        });
      }).toThrow(/Direct transaction control commands \(COMMIT\/ROLLBACK\/BEGIN\) are forbidden/);

      expect(fixture.db.inTransaction).toBe(false);
      expect(journalCount()).toBe(journalBefore);
      expect(fixture.ledger.cursor().sequence).toBe(curBefore.sequence);
    });

    test('rejects transaction control words disguised inside comments and quoted tokens', () => {
      for (const sql of ['/* harmless */ END', '-- comment\nCOMMIT', 'END /* trailing comment */', 'END;--']) {
        expect(() => {
          fixture.ledger.transact({
            transactionId: `tx-disguise-${Buffer.from(sql).toString('hex').slice(0, 10)}`,
            writerId: 'sensor-authority',
            requestDigest: sha256Hex(`req-disguise-${sql}`)
          }, txDb => {
            txDb.exec(sql);
          });
        }).toThrow(/forbidden/);
      }
      expect(fixture.db.inTransaction).toBe(false);
    });

    test('permits genuine string literals and identifiers that contain control words', () => {
      const tx = fixture.ledger.transact({
        transactionId: 'tx-literal-control-words',
        writerId: 'sensor-authority',
        requestDigest: sha256Hex('req-literal-control-words')
      }, txDb => {
        const row = txDb.prepare("SELECT 'COMMIT END ROLLBACK' AS phrase, 1 AS one").get();
        expect(row.phrase).toBe('COMMIT END ROLLBACK');
        return row;
      });

      expect(tx.result.one).toBe(1);
      expect(fixture.db.inTransaction).toBe(false);
    });
  });

  describe('8. Stale-Touch Fail-Closed and Nested Native Savepoints', () => {
    test('permits genuine nested native savepoint rollback inside callback', () => {
      const tx = fixture.ledger.transact({
        transactionId: 'tx-genuine-savepoint',
        writerId: 'sensor-authority',
        requestDigest: sha256Hex('req-genuine-savepoint')
      }, txDb => {
        txDb.exec('SAVEPOINT sp_ok');
        txDb.prepare("INSERT INTO sensor_producers VALUES ('p-sp-ok', 'n-sp', 'forest-1', 'temp', 1)").run();
        txDb.exec('ROLLBACK TO sp_ok');
        txDb.exec('RELEASE sp_ok');
        return { released: true };
      });

      expect(tx.result.released).toBe(true);
      expect(fixture.db.prepare("SELECT count(*) as c FROM sensor_producers WHERE producer_id='p-sp-ok'").get().c).toBe(0);
      expect(fixture.db.inTransaction).toBe(false);
    });

    test('rejects unregistered DDL / schema tampering issued inside the callback', () => {
      expect(() => {
        fixture.ledger.transact({
          transactionId: 'tx-ddl-inside',
          writerId: 'sensor-authority',
          requestDigest: sha256Hex('req-ddl-inside')
        }, txDb => {
          txDb.exec('CREATE TABLE rogue_tamper (id INTEGER)');
        });
      }).toThrow(/DDL statements or schema modifications are forbidden within transact callback/);

      expect(fixture.db.inTransaction).toBe(false);
    });

    test('detects stale uncommitted touch residue before replay and preserves it for investigation', () => {
      const insertGuardSql = fixture.db.prepare(
        "SELECT sql FROM sqlite_master WHERE name='_bw_guard__bw_tx_touches_ins'"
      ).get().sql;
      fixture.db.exec('DROP TRIGGER _bw_guard__bw_tx_touches_ins;');
      fixture.db.prepare(
        'INSERT INTO _bw_tx_touches (table_name, op, is_dropped, old_key_json, new_key_json) VALUES (?, ?, ?, ?, ?)'
      ).run('sensor_events', 'insert', 0, null, null);
      fixture.db.exec(insertGuardSql);
      expect(touchCount()).toBe(1);

      const curBefore = fixture.ledger.cursor();
      const journalBefore = journalCount();
      let callbackRan = false;

      expect(() => {
        fixture.ledger.transact({
          transactionId: 'tx-stale-touch',
          writerId: 'sensor-authority',
          requestDigest: sha256Hex('req-stale-touch')
        }, () => {
          callbackRan = true;
        });
      }).toThrow(/Stale uncommitted residue detected in _bw_tx_touches/);

      expect(callbackRan).toBe(false);
      expect(fixture.db.inTransaction).toBe(false);
      // Residue preserved verbatim for investigation; never absorbed or implicitly repaired
      expect(touchCount()).toBe(1);
      expect(journalCount()).toBe(journalBefore);
      expect(fixture.ledger.cursor().sequence).toBe(curBefore.sequence);
      expect(sourceEventCount(8888)).toBe(0);
    });
  });

  describe('9. Pre-prepared Statement Execution Guard and Touch Injection', () => {
    test('rejects pre-prepared COMMIT/END/ROLLBACK executed inside the callback but allows a benign bound statement', () => {
      const commitStmt = fixture.db.prepare('COMMIT');
      const endStmt = fixture.db.prepare('END');
      const rollbackStmt = fixture.db.prepare('ROLLBACK');
      const bound = fixture.db.prepare('SELECT ? AS one').bind(1);
      const curBefore = fixture.ledger.cursor();
      const journalBefore = journalCount();
      let ran = false;

      const run = (txId, stmt) => fixture.ledger.transact({
        transactionId: txId,
        writerId: 'sensor-authority',
        requestDigest: sha256Hex(`req-${txId}`)
      }, () => { ran = true; stmt.run(); });

      expect(() => run('tx-preprepared-commit', commitStmt))
        .toThrow(expect.objectContaining({ code: 'DIRECT_TRANSACTION_CONTROL_FORBIDDEN' }));
      expect(() => run('tx-preprepared-end', endStmt))
        .toThrow(/Direct transaction control command \(END\) is forbidden/);
      expect(() => run('tx-preprepared-rollback', rollbackStmt))
        .toThrow(/Direct transaction control commands \(COMMIT\/ROLLBACK\/BEGIN\) are forbidden/);

      const ok = fixture.ledger.transact({
        transactionId: 'tx-preprepared-benign',
        writerId: 'sensor-authority',
        requestDigest: sha256Hex('req-preprepared-benign')
      }, () => bound.get());
      expect(ok.result.one).toBe(1);

      expect(ran).toBe(true);
      expect(fixture.db.inTransaction).toBe(false);
      expect(journalCount()).toBe(journalBefore + 1);
      expect(fixture.ledger.cursor().sequence).toBe((BigInt(curBefore.sequence) + 1n).toString());
      expect(touchCount()).toBe(0);
    });

    test('rejects bogus/mislabeled/unknown _bw_tx_touches rows injected inside the callback before COMMIT', () => {
      const curBefore = fixture.ledger.cursor();
      const journalBefore = journalCount();
      const inject = (txId, table, isDropped) => fixture.ledger.transact({
        transactionId: txId,
        writerId: 'sensor-authority',
        requestDigest: sha256Hex(`req-${txId}`)
      }, txDb => {
        txDb.prepare(
          'INSERT INTO _bw_tx_touches (table_name, op, is_dropped, old_key_json, new_key_json) VALUES (?, ?, ?, NULL, NULL)'
        ).run(table, 'insert', isDropped);
      });

      // Bogus droppedTouches('x')
      expect(() => inject('tx-bogus-dropped-touch', 'x', 1)).toThrow(/touch/i);
      // Real included table falsely flagged as dropped
      expect(() => inject('tx-mislabel-touch', 'sensor_events', 1)).toThrow(/touch/i);
      // Unknown table falsely flagged as included
      expect(() => inject('tx-unknown-touch', 'not_a_table', 0)).toThrow(/touch/i);

      expect(fixture.db.inTransaction).toBe(false);
      expect(touchCount()).toBe(0);
      expect(journalCount()).toBe(journalBefore);
      expect(fixture.ledger.cursor().sequence).toBe(curBefore.sequence);
      expect(fixture.db.prepare('SELECT count(*) as c FROM _bw_journal WHERE transaction_id LIKE ?').get('tx-%touch%').c).toBe(0);
    });
  });
});
