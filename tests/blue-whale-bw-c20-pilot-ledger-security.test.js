'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

const {
  createPilotDbFixture,
  sha256Hex
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-db-fixtures');
const {
  exercisePilotProcessSigkillBeforeCommit
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-db-process');
const {
  assertPilotSqlAllowed,
  tokenizeSqlStatements
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-ledger-sql');

describe('BW-C20 Pilot Ledger Security: Lexical SQL Guards, Touch Residue & Witness Invariants', () => {
  let tmpDir;
  let fixture;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-pilot-sec-test-'));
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

  describe('1. Lexical Tokenization & Statement Splitting', () => {
    test('bogus dropped touches are rejected before source or witness commit', () => {
      const before = fixture.ledger.cursor();
      expect(() => fixture.ledger.transact({ transactionId: 'bogus-touch', writerId: 'sensor-authority',
        requestDigest: sha256Hex('public-bogus-touch') }, db => {
        db.prepare("INSERT INTO _bw_tx_touches(table_name,op,is_dropped,old_key_json,new_key_json) VALUES('x','insert',1,NULL,NULL)").run();
      })).toThrow('touch');
      expect(fixture.ledger.cursor()).toEqual(before);
      expect(fixture.db.prepare('SELECT count(*) AS count FROM _bw_tx_touches').get().count).toBe(0);
      expect(fixture.db.inTransaction).toBe(false);
    });

    test('tokenizes statements ignoring semicolons inside strings and quoted identifiers', () => {
      const sql = "SELECT 'hello;world', \"col;name\", `back;tick`, [bracket;id]; SELECT 2;";
      const stmts = tokenizeSqlStatements(sql);
      expect(stmts.length).toBe(2);
      expect(stmts[0][0].upper).toBe('SELECT');
      expect(stmts[1][0].upper).toBe('SELECT');
    });

    test('ignores keywords inside comments and strings', () => {
      const sql = "/* COMMIT; END; */ SELECT 'ROLLBACK TO nowhere'; -- BEGIN;\nSELECT 1;";
      const stmts = tokenizeSqlStatements(sql);
      expect(stmts.length).toBe(2);
      expect(stmts[0][0].upper).toBe('SELECT');
      expect(stmts[0][1].type).toBe('STRING');
      expect(stmts[0][1].value).toBe('ROLLBACK TO nowhere');
      expect(stmts[1][0].upper).toBe('SELECT');
    });
  });

  describe('2. Security MUSTFIX 1: Direct Transaction Control & SQL Escapes', () => {
    test('rejects bare END command inside transact callback', () => {
      expect(() => {
        fixture.ledger.transact({
          transactionId: 'tx-sec-end',
          writerId: 'sensor-authority',
          requestDigest: sha256Hex('req-sec-end')
        }, txDb => {
          txDb.exec('END');
        });
      }).toThrow(/Direct transaction control command \(END\) is forbidden/);
      expect(fixture.db.inTransaction).toBe(false);
    });

    test('rejects mixed-case and commented END TRANSACTION', () => {
      expect(() => {
        fixture.ledger.transact({
          transactionId: 'tx-sec-end-comment',
          writerId: 'sensor-authority',
          requestDigest: sha256Hex('req-sec-end-comment')
        }, txDb => {
          txDb.exec('/* bypass */ eNd TrAnSaCtIoN;');
        });
      }).toThrow(/Direct transaction control command \(END\) is forbidden/);
      expect(fixture.db.inTransaction).toBe(false);
    });

    test('rejects multistatement sequence END; SAVEPOINT sp1;', () => {
      expect(() => {
        fixture.ledger.transact({
          transactionId: 'tx-sec-end-sp',
          writerId: 'sensor-authority',
          requestDigest: sha256Hex('req-sec-end-sp')
        }, txDb => {
          txDb.exec('END; SAVEPOINT sp_fool;');
        });
      }).toThrow(/Direct transaction control command \(END\) is forbidden/);
      expect(fixture.db.inTransaction).toBe(false);
    });

    test('rejects ROLLBACK; SELECT "ROLLBACK TO" that defeated old global regex', () => {
      expect(() => {
        fixture.ledger.transact({
          transactionId: 'tx-sec-rollback-regex-defeat',
          writerId: 'sensor-authority',
          requestDigest: sha256Hex('req-sec-rollback')
        }, txDb => {
          txDb.exec("ROLLBACK; SELECT 'ROLLBACK TO';");
        });
      }).toThrow(/Direct transaction control commands \(COMMIT\/ROLLBACK\/BEGIN\) are forbidden/);
      expect(fixture.db.inTransaction).toBe(false);
    });

    test('allows legitimate nested SAVEPOINT and ROLLBACK TO savepoint', () => {
      const tx = fixture.ledger.transact({
        transactionId: 'tx-sec-savepoint-valid',
        writerId: 'sensor-authority',
        requestDigest: sha256Hex('req-sec-sp-valid')
      }, txDb => {
        txDb.exec('SAVEPOINT sp_ok;');
        txDb.exec('ROLLBACK TO sp_ok;');
        txDb.exec('ROLLBACK TO SAVEPOINT sp_ok;');
        txDb.exec('RELEASE SAVEPOINT sp_ok;');
      });
      expect(tx.sequence).toBeDefined();
      expect(fixture.db.inTransaction).toBe(false);
    });

    test('allows string literals containing transaction keywords', () => {
      const tx = fixture.ledger.transact({
        transactionId: 'tx-sec-literal-strings',
        writerId: 'sensor-authority',
        requestDigest: sha256Hex('req-sec-lit')
      }, txDb => {
        txDb.prepare("SELECT 'COMMIT', 'ROLLBACK', 'BEGIN', 'END'").get();
      });
      expect(tx.sequence).toBeDefined();
      expect(fixture.db.inTransaction).toBe(false);
    });

    test('allows built-in REPLACE() scalar function in SELECT while forbidding REPLACE DML', () => {
      const tx = fixture.ledger.transact({
        transactionId: 'tx-sec-func-replace',
        writerId: 'sensor-authority',
        requestDigest: sha256Hex('req-sec-fn-rep')
      }, txDb => {
        const row = txDb.prepare("SELECT REPLACE('abcdef', 'cd', 'XX') AS val").get();
        expect(row.val).toBe('abXXef');
      });
      expect(tx.sequence).toBeDefined();

      expect(() => {
        fixture.ledger.transact({
          transactionId: 'tx-sec-dml-replace',
          writerId: 'sensor-authority',
          requestDigest: sha256Hex('req-sec-dml-rep')
        }, txDb => {
          txDb.exec("REPLACE INTO sensor_producers VALUES ('p-rep', 'n-rep', 'forest-1', 'temp', 1)");
        });
      }).toThrow(/REPLACE is forbidden in supported writer contract/);
    });

    test('prevents ending transaction via pre-prepared Statement.run() inside callback', () => {
      const endStmt = fixture.db.prepare('END');
      expect(() => {
        fixture.ledger.transact({
          transactionId: 'tx-sec-pre-stmt-end',
          writerId: 'sensor-authority',
          requestDigest: sha256Hex('req-sec-pre-end')
        }, () => {
          endStmt.run();
        });
      }).toThrow(/Direct transaction control command \(END\) is forbidden/);
      expect(fixture.db.inTransaction).toBe(false);
    });
  });

  describe('3. Pre-existing Touch Residue Invariant', () => {
    test('fails closed immediately after BEGIN IMMEDIATE if _bw_tx_touches is non-empty and preserves residue', () => {
      // Infiltrate touch residue directly
      fixture.db.function('_bw_check_write', (table, op) => 1);
      fixture.db.prepare("INSERT INTO _bw_tx_touches (table_name, op, is_dropped, old_key_json, new_key_json) VALUES ('sensor_events', 'insert', 0, NULL, NULL)").run();
      fixture.db.function('_bw_check_write', (table, op) => 0);

      const residueCount = fixture.db.prepare('SELECT count(*) as c FROM _bw_tx_touches').get().c;
      expect(residueCount).toBeGreaterThan(0);

      expect(() => {
        fixture.ledger.transact({
          transactionId: 'tx-sec-residue-fail',
          writerId: 'sensor-authority',
          requestDigest: sha256Hex('req-sec-residue')
        }, () => {});
      }).toThrow(/(?:Unexpected pre-existing touch residue|Stale uncommitted residue detected) in _bw_tx_touches/);

      // Verify residue is preserved and NOT wiped or coalesced
      const countAfter = fixture.db.prepare('SELECT count(*) as c FROM _bw_tx_touches').get().c;
      expect(countAfter).toBe(residueCount);
      expect(fixture.db.inTransaction).toBe(false);
    });
  });

  describe('4. Security MUSTFIX 5: Pre-Commit SIGKILL Rollback & Verification', () => {
    test('pre-commit SIGKILL advances neither source nor witness in separate process', () => {
      const result = exercisePilotProcessSigkillBeforeCommit({ dbPath: fixture.dbPath });
      expect(result.status).toBe('PASSED');
      expect(result.signal).toBe('SIGKILL');
      expect(result.retainedSequence).toBeNull();
    });
  });
});
