'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const Database = require('better-sqlite3');
const { createDbRecorder } = require('../tools/blue-whale/bw-c20-durable-admission/db-recorder');
const { createDbFixture, sha256Hex, BASE_ROWID } = require('../tools/blue-whale/bw-c20-durable-admission/db-fixtures');

describe('BW-C20 Database Lane: Subprocess Process Interruption and Concurrency Proof', () => {
  let tmpDir;
  let fixture;
  let dbPath;
  let incarnation;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-proc-test-'));
    fixture = createDbFixture({ scratchRoot: tmpDir, scale: 4 });
    dbPath = fixture.dbPath;
    incarnation = fixture.incarnation;
    fixture.close();
  });

  afterEach(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('SUBPROCESS CRASH: transaction interrupted by SIGKILL before COMMIT leaves zero partial data or evidence', done => {
    const payloadHash = sha256Hex('killed-before-commit-9999');
    const childScript = `
      const Database = require('better-sqlite3');
      const { createDbRecorder } = require(${JSON.stringify(path.resolve(__dirname, '../tools/blue-whale/bw-c20-durable-admission/db-recorder'))});
      const db = new Database(${JSON.stringify(dbPath)});
      db.pragma('foreign_keys = ON');
      const recorder = createDbRecorder({
        db,
        incarnation: ${JSON.stringify(incarnation)},
        writers: ['sensor-authority'],
        install: false
      });

      try {
        recorder.transact({
          transactionId: 'tx-sigkill-before',
          writerId: 'sensor-authority',
          requestDigest: '${sha256Hex('req-sigkill-before')}'
        }, txDb => {
          txDb.prepare(\`
            INSERT INTO sensor_events (
              rowid, producer_id, generation_id, sequence, payload_hash, event_type,
              terrarium_id, label, config_revision_id, calibration_revision_id,
              observed_at_utc, original_timestamp, source_timezone, received_at_utc,
              raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          \`).run(
            ${BASE_ROWID + 9999n}, 'producer-a', 'generation-a', 9999, '${payloadHash}', 'reading',
            'terra', 'temp', 'config-a', 'calibration-a', '2026-10-01T00:00:00.000Z',
            '2026-10-01T00:00:00.000Z', 'UTC', '2026-10-01T00:00:00.000Z',
            25.0, 'C', 25.0, 'C', null, null
          );
          process.stdout.write('READY_FOR_KILL\\n');
          // Block synchronously until killed
          const start = Date.now();
          while (Date.now() - start < 30000) {}
        });
      } catch (err) {
        process.stderr.write(err.message);
      }
    `;

    const child = spawn(process.execPath, ['-e', childScript], { stdio: ['pipe', 'pipe', 'pipe'] });
    let killed = false;

    child.stdout.on('data', data => {
      if (data.toString().includes('READY_FOR_KILL') && !killed) {
        killed = true;
        child.kill('SIGKILL');
      }
    });

    child.on('close', (code, signal) => {
      try {
        expect(signal).toBe('SIGKILL');

        // Reopen database and verify clean state
        const db = new Database(dbPath);
        db.pragma('foreign_keys = ON');
        const recorder = createDbRecorder({
          db,
          incarnation,
          writers: ['sensor-authority'],
          install: false
        });

        // Sequence 9999 must not exist
        const row = db.prepare('SELECT * FROM sensor_events WHERE sequence = 9999').get();
        expect(row).toBeUndefined();

        // Cursor must remain at sequence 0
        const cur = recorder.cursor();
        expect(cur.sequence).toBe('0');

        // Journal must have 0 entries
        const journalCount = db.prepare('SELECT count(*) as c FROM _bw_journal').get().c;
        expect(journalCount).toBe(0);

        // Subsequent transaction can commit cleanly
        const nextTx = recorder.transact({
          transactionId: 'tx-post-crash-success',
          writerId: 'sensor-authority',
          requestDigest: sha256Hex('req-post-crash')
        }, txDb => {
          txDb.prepare(`
            INSERT INTO sensor_events (
              rowid, producer_id, generation_id, sequence, payload_hash, event_type,
              terrarium_id, label, config_revision_id, calibration_revision_id,
              observed_at_utc, original_timestamp, source_timezone, received_at_utc,
              raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            BASE_ROWID + 1001n, 'producer-a', 'generation-a', 1001, sha256Hex('post-crash-1001'), 'reading',
            'terra', 'temp', 'config-a', 'calibration-a', '2026-10-01T00:00:00.000Z',
            '2026-10-01T00:00:00.000Z', 'UTC', '2026-10-01T00:00:00.000Z',
            26.0, 'C', 26.0, 'C', null, null
          );
        });

        expect(nextTx.sequence).toBe('1');
        expect(recorder.cursor().sequence).toBe('1');

        db.close();
        done();
      } catch (err) {
        done(err);
      }
    });
  });

  test('SUBPROCESS COMMIT: transaction committed before SIGKILL survives reopen with valid evidence', done => {
    const payloadHash = sha256Hex('committed-before-kill-9998');
    const childScript = `
      const Database = require('better-sqlite3');
      const { createDbRecorder } = require(${JSON.stringify(path.resolve(__dirname, '../tools/blue-whale/bw-c20-durable-admission/db-recorder'))});
      const db = new Database(${JSON.stringify(dbPath)});
      db.pragma('foreign_keys = ON');
      const recorder = createDbRecorder({
        db,
        incarnation: ${JSON.stringify(incarnation)},
        writers: ['sensor-authority'],
        install: false
      });

      recorder.transact({
        transactionId: 'tx-sigkill-after',
        writerId: 'sensor-authority',
        requestDigest: '${sha256Hex('req-sigkill-after')}'
      }, txDb => {
        txDb.prepare(\`
          INSERT INTO sensor_events (
            rowid, producer_id, generation_id, sequence, payload_hash, event_type,
            terrarium_id, label, config_revision_id, calibration_revision_id,
            observed_at_utc, original_timestamp, source_timezone, received_at_utc,
            raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        \`).run(
          ${BASE_ROWID + 9998n}, 'producer-a', 'generation-a', 9998, '${payloadHash}', 'reading',
          'terra', 'temp', 'config-a', 'calibration-a', '2026-10-01T00:00:00.000Z',
          '2026-10-01T00:00:00.000Z', 'UTC', '2026-10-01T00:00:00.000Z',
          27.0, 'C', 27.0, 'C', null, null
        );
      });

      process.stdout.write('COMMITTED\\n');
      process.kill(process.pid, 'SIGKILL');
    `;

    const child = spawn(process.execPath, ['-e', childScript], { stdio: ['pipe', 'pipe', 'pipe'] });

    child.on('close', (code, signal) => {
      try {
        expect(signal).toBe('SIGKILL');

        // Reopen database
        const db = new Database(dbPath);
        db.pragma('foreign_keys = ON');
        const recorder = createDbRecorder({
          db,
          incarnation,
          writers: ['sensor-authority'],
          install: false
        });

        // Sequence 9998 must exist
        const row = db.prepare('SELECT * FROM sensor_events WHERE sequence = 9998').get();
        expect(row).toBeDefined();

        // Cursor must be sequence 1
        const cur = recorder.cursor();
        expect(cur.sequence).toBe('1');

        // readRange must verify transaction
        const txs = recorder.readRange({ after: null, through: cur });
        expect(txs.length).toBe(1);
        expect(txs[0].transactionId).toBe('tx-sigkill-after');
        expect(txs[0].sequence).toBe('1');

        db.close();
        done();
      } catch (err) {
        done(err);
      }
    });
  });

  test('CONCURRENCY & BUSY BEHAVIOR: simultaneous writer connections observe SQLite lock contention and sequence cleanly', () => {
    const db1 = new Database(dbPath);
    db1.pragma('foreign_keys = ON');
    db1.pragma('busy_timeout = 100'); // Short timeout to trigger busy error quickly

    const db2 = new Database(dbPath);
    db2.pragma('foreign_keys = ON');
    db2.pragma('busy_timeout = 100');

    const rec1 = createDbRecorder({ db: db1, incarnation, writers: ['sensor-authority'], install: false });
    const rec2 = createDbRecorder({ db: db2, incarnation, writers: ['sensor-authority'], install: false });

    try {
      // Connection 1 holds immediate lock
      db1.exec('BEGIN IMMEDIATE');

      // Connection 2 attempts immediate transaction while db1 holds lock -> must observe busy/lock error
      expect(() => {
        rec2.transact({
          transactionId: 'tx-conn-2-blocked',
          writerId: 'sensor-authority',
          requestDigest: sha256Hex('req-conn-2-blocked')
        }, () => {});
      }).toThrow(/database is locked|busy/i);

      // Connection 1 commits its transaction
      db1.exec('COMMIT');

      // Now Connection 2 can transact normally
      const tx2 = rec2.transact({
        transactionId: 'tx-conn-2-success',
        writerId: 'sensor-authority',
        requestDigest: sha256Hex('req-conn-2-success')
      }, txDb => {
        txDb.prepare(`
          INSERT INTO sensor_events (
            rowid, producer_id, generation_id, sequence, payload_hash, event_type,
            terrarium_id, label, config_revision_id, calibration_revision_id,
            observed_at_utc, original_timestamp, source_timezone, received_at_utc,
            raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          BASE_ROWID + 7001n, 'producer-a', 'generation-a', 7001, sha256Hex('e-7001'), 'reading',
          'terra', 'temp', 'config-a', 'calibration-a', '2026-10-01T00:00:00.000Z',
          '2026-10-01T00:00:00.000Z', 'UTC', '2026-10-01T00:00:00.000Z',
          25.0, 'C', 25.0, 'C', null, null
        );
      });

      expect(tx2.sequence).toBe('1');
      expect(rec2.cursor().sequence).toBe('1');
    } finally {
      db1.close();
      db2.close();
    }
  });

  test('UNREGISTERED PROCESS DML REJECTION: subprocess opening raw connection without recorder fails DML', done => {
    const rawChildScript = `
      const Database = require('better-sqlite3');
      const db = new Database(${JSON.stringify(dbPath)});
      try {
        db.prepare("INSERT INTO sensor_producers VALUES ('p-sub', 'n-sub', 't', 'l', 1)").run();
        process.stdout.write('MUTATION_UNEXPECTEDLY_SUCCEEDED\\n');
      } catch (err) {
        process.stdout.write('MUTATION_BLOCKED: ' + err.message + '\\n');
      } finally {
        db.close();
      }
    `;

    const child = spawn(process.execPath, ['-e', rawChildScript], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdoutData = '';

    child.stdout.on('data', data => {
      stdoutData += data.toString();
    });

    child.on('close', code => {
      try {
        expect(stdoutData).toContain('MUTATION_BLOCKED');
        expect(stdoutData).toMatch(/no such function|unauthorized/i);
        done();
      } catch (err) {
        done(err);
      }
    });
  });
});
