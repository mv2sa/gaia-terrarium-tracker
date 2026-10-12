'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const {
  DLA_APPLICATION_ID,
  DLA_USER_VERSION,
  DLA_TABLE_NAMES,
  DLA_TRIGGER_NAMES,
  DLA_INDEX_NAMES,
  isDla,
  createDlaSchema,
  validateDlaSchema,
  openDlaReadOnly
} = require('../lib/sensor-authority-dla/schema');
const { DLA_TABLE_STATEMENTS } = require('../lib/sensor-authority-dla/schema-tables');
const { DROPPED_CONSTRAINTS_ALLOWLIST, auditConstraintParity } = require('../lib/sensor-authority-dla/schema-constraints');
const { validateDlaClosure } = require('../lib/sensor-authority-dla/validate');
const { validateV10, expectedV10Objects } = require('../lib/sensor-authority-schema-v10');
const { createRealV10Database } = require('./helpers/dla-fixture');

describe('sensor-authority-dla-schema', () => {
  let db;

  beforeEach(() => {
    db = new Database(':memory:');
    createDlaSchema(db);
  });

  afterEach(() => {
    if (db && db.open) {
      db.close();
    }
  });

  test('has dedicated non-V10 identities', () => {
    expect(DLA_APPLICATION_ID).toBe(0x47444c41);
    expect(DLA_USER_VERSION).toBe(1);
    expect(db.pragma('application_id', { simple: true })).toBe(DLA_APPLICATION_ID);
    expect(db.pragma('user_version', { simple: true })).toBe(DLA_USER_VERSION);
    expect(isDla(db)).toBe(true);
    expect(isDla(null)).toBe(false);
    expect(isDla({})).toBe(false);
    expect(isDla({ pragma: () => { throw new Error('boom'); } })).toBe(false);
  });

  test('creates exactly 41 DLA tables, 18 indexes, and 125 triggers', () => {
    expect(DLA_TABLE_NAMES.length).toBe(41);
    expect(DLA_INDEX_NAMES.length).toBe(18);
    expect(DLA_TRIGGER_NAMES.length).toBe(125);

    const actualTables = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite@_%' ESCAPE '@' ORDER BY name"
    ).all().map(r => r.name);
    expect(actualTables.length).toBe(41);
    expect(actualTables).toEqual([...DLA_TABLE_NAMES].sort());

    const actualTriggers = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND name NOT LIKE 'sqlite@_%' ESCAPE '@' ORDER BY name"
    ).all().map(r => r.name);
    expect(actualTriggers.length).toBe(125);
    expect(actualTriggers).toEqual([...DLA_TRIGGER_NAMES].sort());
  });

  test('validateDlaSchema passes on clean DLA schema', () => {
    expect(validateDlaSchema(db)).toBe(true);
    expect(validateDlaSchema(db, { checkIntegrity: false, checkForeignKeys: false })).toBe(true);
  });

  test('SQLite-prefix lookalikes cannot hide unknown tables or triggers', () => {
    db.exec('CREATE TABLE sqliteXrogue (value TEXT); CREATE TRIGGER sqliteXrogue_trigger BEFORE INSERT ON sqliteXrogue BEGIN SELECT 1; END;');
    expect(() => validateDlaSchema(db)).toThrow(/unknown|unexpected/i);
  });

  test('enforces append-only triggers on UPDATE and DELETE for all tables', () => {
    db.prepare('INSERT INTO sensor_producers (producer_id, node_id, terrarium_id, label, created_at_ms) VALUES (?, ?, ?, ?, ?)')
      .run('prod-1', 'node-1', 'terra-1', 'temp', 100);

    expect(() => {
      db.prepare("UPDATE sensor_producers SET label='humidity' WHERE producer_id='prod-1'").run();
    }).toThrow(/sensor_producers is append-only/);

    expect(() => {
      db.prepare("DELETE FROM sensor_producers WHERE producer_id='prod-1'").run();
    }).toThrow(/sensor_producers is append-only/);

    const row = db.prepare("SELECT label FROM sensor_producers WHERE producer_id='prod-1'").get();
    expect(row.label).toBe('temp');

    db.prepare('INSERT INTO sensor_logical_series (series_id, terrarium_id, recorded_label, name, purpose, name_version, status, created_at_ms, updated_at_ms, purpose_version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('s-1', 't-1', 'temp', 'Main', 'Basking', 1, 'active', 100, 100, 1);

    expect(() => {
      db.prepare("UPDATE sensor_logical_series SET name='New' WHERE series_id='s-1'").run();
    }).toThrow(/sensor_logical_series is append-only/);

    expect(() => {
      db.prepare("DELETE FROM sensor_logical_series WHERE series_id='s-1'").run();
    }).toThrow(/sensor_logical_series is append-only/);
  });

  test('blocks INSERT OR REPLACE and UPSERT across single and composite PKs', () => {
    // Single PK table
    db.prepare('INSERT INTO sensor_producers (producer_id, node_id, terrarium_id, label, created_at_ms) VALUES (?, ?, ?, ?, ?)')
      .run('prod-1', 'node-1', 'terra-1', 'temp', 100);

    expect(() => {
      db.prepare('INSERT OR REPLACE INTO sensor_producers VALUES (?, ?, ?, ?, ?)')
        .run('prod-1', 'node-2', 'terra-1', 'temp', 200);
    }).toThrow(/sensor_producers already exists or invalid PK/);

    expect(() => {
      db.prepare('INSERT INTO sensor_producers VALUES (?, ?, ?, ?, ?) ON CONFLICT(producer_id) DO UPDATE SET node_id=excluded.node_id')
        .run('prod-1', 'node-2', 'terra-1', 'temp', 200);
    }).toThrow(/sensor_producers already exists or invalid PK/);

    // Empty or NULL PK
    expect(() => {
      db.prepare('INSERT INTO sensor_producers VALUES (?, ?, ?, ?, ?)').run('', 'n', 't', 'l', 1);
    }).toThrow(/sensor_producers already exists or invalid PK/);
    expect(() => {
      db.prepare('INSERT INTO sensor_producers VALUES (?, ?, ?, ?, ?)').run(null, 'n', 't', 'l', 1);
    }).toThrow(/sensor_producers already exists or invalid PK/);

    // Composite PK table: sensor_generations (producer_id, generation_id)
    db.prepare('INSERT INTO sensor_generations VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run('prod-1', 'gen-1', 'terra-1', 'temp', 1, 'active', 'capture', 100);

    expect(() => {
      db.prepare('INSERT OR REPLACE INTO sensor_generations VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run('prod-1', 'gen-1', 'terra-1', 'temp', 2, 'active', 'capture', 200);
    }).toThrow(/sensor_generations already exists or invalid PK/);

    // Composite PK table: sensor_events (producer_id, generation_id, sequence)
    const h64 = 'a'.repeat(64);
    db.prepare('INSERT INTO sensor_config_revisions VALUES (?, ?, ?, ?, ?, ?)').run('c1', 'terra-1', 'temp', '{}', h64, 100);
    db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?, ?, ?, ?, ?, ?)').run('ca1', 'terra-1', 'temp', '{}', h64, 100);

    db.prepare(`INSERT INTO sensor_events (
      event_rowid, producer_id, generation_id, sequence, payload_hash, event_type,
      terrarium_id, label, config_revision_id, calibration_revision_id,
      observed_at_utc, original_timestamp, source_timezone, received_at_utc,
      raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        1, 'prod-1', 'gen-1', 1, h64, 'reading',
        'terra-1', 'temp', 'c1', 'ca1',
        '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z', 'UTC', '2026-10-01T00:00:01Z',
        20.0, 'C', 20.0, 'C', null, null
      );

    // Attempting duplicate event PK
    expect(() => {
      db.prepare(`INSERT OR REPLACE INTO sensor_events VALUES (
        2, 'prod-1', 'gen-1', 1, '${h64}', 'reading',
        'terra-1', 'temp', 'c1', 'ca1',
        '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z', 'UTC', '2026-10-01T00:00:01Z',
        20.0, 'C', 20.0, 'C', null, null
      )`).run();
    }).toThrow(/sensor_events already exists or invalid PK/);

    // Attempting duplicate event_rowid
    expect(() => {
      db.prepare(`INSERT INTO sensor_events VALUES (
        1, 'prod-1', 'gen-1', 2, '${h64}', 'reading',
        'terra-1', 'temp', 'c1', 'ca1',
        '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z', 'UTC', '2026-10-01T00:00:01Z',
        20.0, 'C', 20.0, 'C', null, null
      )`).run();
    }).toThrow(/sensor_events event_rowid already exists or invalid/);
  });

  test('checkpoint_rowid uniqueness and duplicate rejection on sensor_migration_checkpoints', () => {
    const h64 = 'b'.repeat(64);
    db.prepare(`INSERT INTO sensor_activation_authorizations VALUES ('act-1', 'node-1', 999999999, '${h64}', 100)`).run();
    db.prepare(`INSERT INTO sensor_migration_checkpoints VALUES (
      1, 'op-1', 'premap-retired', null, 'prefence_rehearsal', '${h64}', '${h64}', '${h64}', 'ns', 'UTC', 'ambiguous-reject_nonexistent-reject',
      '${h64}', '${h64}', '${h64}', '${h64}', '${h64}', '${h64}', 0, 0, '${h64}', 0, '${h64}', 0, null, 'act-1', '${h64}', null, null, 100
    )`).run();

    // Duplicate checkpoint PK (op-1, premap-retired)
    expect(() => {
      db.prepare(`INSERT OR REPLACE INTO sensor_migration_checkpoints VALUES (
        2, 'op-1', 'premap-retired', null, 'prefence_rehearsal', '${h64}', '${h64}', '${h64}', 'ns', 'UTC', 'ambiguous-reject_nonexistent-reject',
        '${h64}', '${h64}', '${h64}', '${h64}', '${h64}', '${h64}', 0, 0, '${h64}', 0, '${h64}', 0, null, 'act-1', '${h64}', null, null, 200
      )`).run();
    }).toThrow(/sensor_migration_checkpoints already exists or invalid PK/);

    // Duplicate checkpoint_rowid
    expect(() => {
      db.prepare(`INSERT INTO sensor_migration_checkpoints VALUES (
        1, 'op-2', 'premap-retired', null, 'prefence_rehearsal', '${h64}', '${h64}', '${h64}', 'ns', 'UTC', 'ambiguous-reject_nonexistent-reject',
        '${h64}', '${h64}', '${h64}', '${h64}', '${h64}', '${h64}', 0, 0, '${h64}', 0, '${h64}', 0, null, 'act-1', '${h64}', null, null, 200
      )`).run();
    }).toThrow(/sensor_migration_checkpoints checkpoint_rowid already exists or invalid/);
  });

  test('retains cancelled operation intent without series_id FK and allows detached membership producer', () => {
    db.pragma('foreign_keys = ON');

    // 1. Insert assignment request
    const opId = '00000000-0000-4000-8000-000000000010';
    const baseVersion = '0'.repeat(64);
    const reqHash = '1'.repeat(64);
    db.prepare(`INSERT INTO sensor_assignment_requests (
      operation_id, node_id, base_version, intent, history_policy, confirm_remove_all, request_hash, result, result_node_version, transition_operation_id, created_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      opId, 'node-1', baseVersion, 'save', 'preserve', 0, reqHash, 'no_change', baseVersion, null, 100
    );

    // 2. Insert logical intent referencing operation_id, but with series_id that is NOT in sensor_logical_series
    // (simulating a cancelled staged series that was deleted while preserving intent evidence)
    const intentBlob = Buffer.from('{"cancelled":true}', 'utf8');
    const intentHash = '2'.repeat(64);
    db.prepare(`INSERT INTO sensor_logical_intents (
      operation_id, contract_version, intent_blob, intent_hash, series_id, created_at_ms
    ) VALUES (?, ?, ?, ?, ?, ?)`).run(
      opId, 'sensor-logical-assignment-v1', intentBlob, intentHash, 'staged-deleted-series-id', 100
    );

    // 3. Insert logical series and companion membership whose producer_id does NOT exist in sensor_producers
    // (e.g. companion metadata import before hardware nodes are configured)
    db.prepare(`INSERT INTO sensor_logical_series VALUES (
      'companion-series-1', 'terra-1', 'temp', 'Companion Series', 'Ambient', 1, 'active', 100, 100, 1
    )`).run();

    db.prepare(`INSERT INTO sensor_logical_memberships VALUES (
      'companion-series-1', 'producer-unprovisioned', 'terra-1', 'temp', 'restore', 100
    )`).run();

    // Verify foreign key checks pass cleanly across the retained graph
    expect(validateDlaSchema(db, { checkForeignKeys: true })).toBe(true);
  });

  test('validateDlaSchema catches tampered trigger definitions (parent regression proof)', () => {
    db.exec('DROP TRIGGER sensor_producers_append_only_update');
    db.exec('CREATE TRIGGER sensor_producers_append_only_update BEFORE UPDATE ON sensor_producers BEGIN SELECT 1; END;');

    expect(() => validateDlaSchema(db)).toThrow(/definition does not match code-owned SQL/);
  });

  test('validateDlaSchema catches missing or unexpected schema objects', () => {
    const missingDb = new Database(':memory:');
    createDlaSchema(missingDb);
    missingDb.exec('DROP TABLE sensor_producers');
    expect(() => validateDlaSchema(missingDb)).toThrow(/missing expected object: sensor_producers/);
    missingDb.close();

    const extraDb = new Database(':memory:');
    createDlaSchema(extraDb);
    extraDb.exec('CREATE TABLE extra_table (id TEXT PRIMARY KEY)');
    expect(() => validateDlaSchema(extraDb)).toThrow(/unexpected object: extra_table/);
    extraDb.close();
  });

  test('validateDlaSchema catches application_id, user_version, integrity, and foreign key errors', () => {
    expect(() => validateDlaSchema(null)).toThrow(/Database handle must be provided/);

    db.pragma('application_id = 9999');
    expect(() => validateDlaSchema(db)).toThrow(/Invalid DLA application_id/);
    db.pragma(`application_id = ${DLA_APPLICATION_ID}`);

    db.pragma('user_version = 9999');
    expect(() => validateDlaSchema(db)).toThrow(/Invalid DLA user_version/);
    db.pragma(`user_version = ${DLA_USER_VERSION}`);

    // FK violation with foreign_keys OFF
    db.pragma('foreign_keys = OFF');
    db.prepare('INSERT INTO sensor_generations VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run('prod-missing', 'gen-1', 't', 'l', 1, 'active', 'capture', 1);
    expect(() => validateDlaSchema(db, { checkForeignKeys: true })).toThrow(/foreign key check failed/);

    // Integrity check failures
    const mockDbIntegrityEmpty = {
      pragma: () => 1,
      prepare: sql => {
        if (sql.includes('sqlite_master')) return db.prepare(sql);
        if (sql.includes('integrity_check')) return { all: () => [] };
        return { all: () => [] };
      }
    };
    mockDbIntegrityEmpty.pragma = (p, opt) => {
      if (p === 'application_id') return DLA_APPLICATION_ID;
      if (p === 'user_version') return DLA_USER_VERSION;
      return 1;
    };
    expect(() => validateDlaSchema(mockDbIntegrityEmpty, { checkIntegrity: true })).toThrow(/DLA integrity check failed/);

    const mockDbIntegrityCorrupt = {
      pragma: (p, opt) => {
        if (p === 'application_id') return DLA_APPLICATION_ID;
        if (p === 'user_version') return DLA_USER_VERSION;
        return 1;
      },
      prepare: sql => {
        if (sql.includes('sqlite_master')) return db.prepare(sql);
        if (sql.includes('integrity_check')) return { all: () => [{ integrity_check: 'corrupt' }] };
        return { all: () => [] };
      }
    };
    expect(() => validateDlaSchema(mockDbIntegrityCorrupt, { checkIntegrity: true })).toThrow(/DLA integrity check failed/);
  });

  test('createDlaSchema handles errors gracefully', () => {
    expect(() => createDlaSchema(null)).toThrow(/Database handle must be provided/);

    // Mirror better-sqlite3's `db.transaction(fn)` contract: returns a callable that
    // runs fn. These handles only exercise per-object error mapping, not real rollback.
    const mockTransaction = fn => () => fn();

    const failingDb = {
      pragma: () => {},
      transaction: mockTransaction,
      exec: sql => {
        if (sql.includes('CREATE TABLE')) throw new Error('disk full');
      }
    };
    expect(() => createDlaSchema(failingDb)).toThrow(/Failed to create DLA table/);

    const failingIndexDb = {
      pragma: () => {},
      transaction: mockTransaction,
      exec: sql => {
        if (sql.includes('CREATE UNIQUE INDEX')) throw new Error('index fail');
      }
    };
    expect(() => createDlaSchema(failingIndexDb)).toThrow(/Failed to create DLA index/);

    const failingTriggerDb = {
      pragma: () => {},
      transaction: mockTransaction,
      exec: sql => {
        if (sql.includes('CREATE TRIGGER')) throw new Error('trigger fail');
      }
    };
    expect(() => createDlaSchema(failingTriggerDb)).toThrow(/Failed to create DLA trigger/);
  });

  test('schema isolation: V10 rejects DLA and DLA rejects V10', () => {
    const v10Db = createRealV10Database();

    // DLA validator rejects V10 database
    expect(isDla(v10Db)).toBe(false);
    expect(() => validateDlaSchema(v10Db)).toThrow(/Invalid DLA application_id/);

    // V10 validator rejects DLA database
    expect(() => validateV10(db, msg => { throw new Error(msg); })).toThrow(/Sensor authority schema is not V10/);

    v10Db.close();
  });

  describe('openDlaReadOnly security and filesystem validation', () => {
    test('rejects missing Database constructor or invalid dbPath', () => {
      expect(() => openDlaReadOnly('/any/path')).toThrow(/Database constructor must be provided/);
      expect(() => openDlaReadOnly('', { Database: null })).toThrow(/Database constructor must be provided/);
      expect(() => openDlaReadOnly('', { Database })).toThrow(/valid file path must be provided/);
      expect(() => openDlaReadOnly('relative/path.db', { Database })).toThrow(/dbPath must be an absolute path/);
      expect(() => openDlaReadOnly('/tmp/foo/../bar.db', { Database })).toThrow(/normalized path/);
    });

    test('rejects insecure directory permissions or symlinks via injected fs', () => {
      const mockFsDirSymlink = {
        lstatSync: p => (p === '/dla/dir' ? { isDirectory: () => true, isSymbolicLink: () => true, mode: 0o700 } : {}),
        realpathSync: p => p
      };
      expect(() => openDlaReadOnly('/dla/dir/test.db', { Database, fs: mockFsDirSymlink }))
        .toThrow(/Directory must be a real directory, not a symlink/);

      const mockFsDirPerms = {
        lstatSync: p => (p === '/dla/dir' ? { isDirectory: () => true, isSymbolicLink: () => false, mode: 0o777 } : {}),
        realpathSync: p => p
      };
      expect(() => openDlaReadOnly('/dla/dir/test.db', { Database, fs: mockFsDirPerms }))
        .toThrow(/Directory must have private 0700 permissions/);

      const mockFsDirUid = {
        lstatSync: p => (p === '/dla/dir' ? { isDirectory: () => true, isSymbolicLink: () => false, mode: 0o700, uid: 999999 } : {}),
        realpathSync: p => p
      };
      expect(() => openDlaReadOnly('/dla/dir/test.db', { Database, fs: mockFsDirUid }))
        .toThrow(/Directory must be owned by current user/);
    });

    test('rejects insecure file permissions, symlinks, or hardlinks via injected fs', () => {
      const mockFsFileSymlink = {
        lstatSync: p => (p === '/dla/dir'
          ? { isDirectory: () => true, isSymbolicLink: () => false, mode: 0o700, uid: process.getuid ? process.getuid() : 0 }
          : { isFile: () => true, isSymbolicLink: () => true, mode: 0o600, nlink: 1, uid: process.getuid ? process.getuid() : 0 }),
        realpathSync: p => p
      };
      expect(() => openDlaReadOnly('/dla/dir/test.db', { Database, fs: mockFsFileSymlink }))
        .toThrow(/Target must be a regular file, not a symlink/);

      const mockFsFileHardlink = {
        lstatSync: p => (p === '/dla/dir'
          ? { isDirectory: () => true, isSymbolicLink: () => false, mode: 0o700, uid: process.getuid ? process.getuid() : 0 }
          : { isFile: () => true, isSymbolicLink: () => false, mode: 0o600, nlink: 2, uid: process.getuid ? process.getuid() : 0 }),
        realpathSync: p => p
      };
      expect(() => openDlaReadOnly('/dla/dir/test.db', { Database, fs: mockFsFileHardlink }))
        .toThrow(/File must have link count 1/);

      const mockFsFilePerms = {
        lstatSync: p => (p === '/dla/dir'
          ? { isDirectory: () => true, isSymbolicLink: () => false, mode: 0o700, uid: process.getuid ? process.getuid() : 0 }
          : { isFile: () => true, isSymbolicLink: () => false, mode: 0o666, nlink: 1, uid: process.getuid ? process.getuid() : 0 }),
        realpathSync: p => p
      };
      expect(() => openDlaReadOnly('/dla/dir/test.db', { Database, fs: mockFsFilePerms }))
        .toThrow(/File must have private 0600 permissions/);

      const mockFsFileUid = {
        lstatSync: p => (p === '/dla/dir'
          ? { isDirectory: () => true, isSymbolicLink: () => false, mode: 0o700, uid: process.getuid ? process.getuid() : 0 }
          : { isFile: () => true, isSymbolicLink: () => false, mode: 0o600, nlink: 1, uid: 999999 }),
        realpathSync: p => p
      };
      expect(() => openDlaReadOnly('/dla/dir/test.db', { Database, fs: mockFsFileUid }))
        .toThrow(/File must be owned by current user/);

      const mockFsRealMismatch = {
        lstatSync: p => (p === '/dla/dir'
          ? { isDirectory: () => true, isSymbolicLink: () => false, mode: 0o700, uid: process.getuid ? process.getuid() : 0 }
          : { isFile: () => true, isSymbolicLink: () => false, mode: 0o600, nlink: 1, uid: process.getuid ? process.getuid() : 0 }),
        realpathSync: () => '/other/real/path.db'
      };
      expect(() => openDlaReadOnly('/dla/dir/test.db', { Database, fs: mockFsRealMismatch }))
        .toThrow(/Path must be canonical without symlinks/);
    });

    test('detects TOCTOU file identity modification between stat and open', () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dla-toctou-'));
      fs.chmodSync(tmpDir, 0o700);
      const filePath = path.join(tmpDir, 'toctou.db');
      const d = new Database(filePath);
      createDlaSchema(d);
      d.close();
      fs.chmodSync(filePath, 0o600);

      const realStat = fs.statSync(filePath);
      const mockFsToctou = {
        lstatSync: p => fs.lstatSync(p),
        realpathSync: p => fs.realpathSync(p),
        statSync: () => ({ ...realStat, ino: realStat.ino + 1 }) // simulate different inode after open
      };

      expect(() => openDlaReadOnly(filePath, { Database, fs: mockFsToctou }))
        .toThrow(/File identity changed during open/);

      // Also cover case where db.close throws during error handling
      const mockDatabaseFailingClose = function(p, opts) {
        const instance = new Database(p, opts);
        instance.close = () => { throw new Error('close failure'); };
        return instance;
      };
      expect(() => openDlaReadOnly(filePath, { Database: mockDatabaseFailingClose, fs: mockFsToctou }))
        .toThrow(/File identity changed during open/);

      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('normalizeSql helper handles falsy inputs', () => {
      const { normalizeSql } = require('../lib/sensor-authority-dla/schema-ddl');
      expect(normalizeSql(null)).toBe('');
      expect(normalizeSql(undefined)).toBe('');
      expect(normalizeSql('')).toBe('');
    });

    test('opens real valid DLA database with query_only and readonly protection', () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dla-realopen-'));
      fs.chmodSync(tmpDir, 0o700);
      const filePath = path.join(tmpDir, 'dla-valid.db');
      const diskDb = new Database(filePath);
      createDlaSchema(diskDb);
      diskDb.close();
      fs.chmodSync(filePath, 0o600);

      const handle = openDlaReadOnly(filePath, { Database });
      expect(handle.readonly).toBe(true);
      expect(handle.pragma('query_only', { simple: true })).toBe(1);
      expect(handle.pragma('foreign_keys', { simple: true })).toBe(1);
      expect(isDla(handle)).toBe(true);

      expect(() => {
        handle.prepare('INSERT INTO sensor_producers VALUES (?, ?, ?, ?, ?)').run('p', 'n', 't', 'l', 1);
      }).toThrow(/attempt to write a readonly database/);

      handle.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });
  });

  describe('constraint parity audit and allowlist', () => {
    test('passes parity audit against expectedV10Objects with explicit named exemptions', () => {
      const v10Objects = expectedV10Objects();
      const result = auditConstraintParity(v10Objects, DLA_TABLE_STATEMENTS);
      expect(result.parity).toBe(true);
      expect(result.totalV10Checks).toBeGreaterThan(0);
      expect(result.totalRetainedChecks).toBeGreaterThan(0);
      expect(result.droppedChecksCount).toBeGreaterThanOrEqual(0);

      // Verify all allowlist entries have required keys
      for (const entry of DROPPED_CONSTRAINTS_ALLOWLIST) {
        expect(entry).toHaveProperty('table');
        expect(entry).toHaveProperty('constraintType');
        expect(entry).toHaveProperty('name');
        expect(entry).toHaveProperty('droppedColumnOrTable');
        expect(entry).toHaveProperty('reason');
      }
    });

    test('auditConstraintParity throws if an applicable V10 check is omitted without exemption', () => {
      const v10Objects = expectedV10Objects();
      const tamperedStatements = { ...DLA_TABLE_STATEMENTS };
      // Tamper by removing the status check from sensor_logical_series
      tamperedStatements.sensor_logical_series = 'CREATE TABLE sensor_logical_series (series_id TEXT PRIMARY KEY);';

      expect(() => auditConstraintParity(v10Objects, tamperedStatements))
        .toThrow(/Unaccounted dropped CHECK constraint in sensor_logical_series/);
    });
  });

  describe('validateDlaClosure comprehensive validation', () => {
    test('rejects non-database handle', () => {
      expect(() => validateDlaClosure(null)).toThrow(/Database handle must be provided/);
      expect(() => validateDlaClosure({})).toThrow(/Database handle must be provided/);
    });

    test('clean DLA database passes closure validation', () => {
      expect(validateDlaClosure(db, { knownTerrariums: [], companionMemberships: [] })).toBe(true);
    });

    test('rejects unresolved or blocked assignment operations', () => {
      const phaseTimestamps = {
        requested: [null, null, null, null, null],
        published: [100, null, null, null, null],
        acknowledged: [100, 100, null, null, null],
        switched: [100, 100, 100, null, null]
      };
      for (const [phase, times] of Object.entries(phaseTimestamps)) {
        const testDb = new Database(':memory:');
        createDlaSchema(testDb);
        const opId = '00000000-0000-4000-8000-000000000001';
        testDb.prepare('INSERT INTO sensor_assignment_requests VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(opId, 'node-1', '0'.repeat(64), 'save', 'preserve', 0, '1'.repeat(64), 'no_change', '0'.repeat(64), null, 100);

        testDb.prepare('INSERT INTO sensor_assignment_operations VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(opId, 'node-1', '2'.repeat(64), '3'.repeat(64), phase, null, null, null, 100, times[0], times[1], times[2], times[3], times[4], 100);

        expect(() => validateDlaClosure(testDb, { knownTerrariums: [], companionMemberships: [] })).toThrow(/Unresolved or blocked assignment operation/);
        testDb.close();
      }

      // Blocked operation
      const blockedDb = new Database(':memory:');
      createDlaSchema(blockedDb);
      const blockedId = '00000000-0000-4000-8000-000000000002';
      blockedDb.prepare('INSERT INTO sensor_assignment_requests VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(blockedId, 'node-1', '0'.repeat(64), 'save', 'preserve', 0, '1'.repeat(64), 'no_change', '0'.repeat(64), null, 100);
      blockedDb.prepare('INSERT INTO sensor_assignment_operations VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(blockedId, 'node-1', '2'.repeat(64), '3'.repeat(64), 'requested', 'NETWORK_TIMEOUT', 'requested', 100, 100, null, null, null, null, null, 100);
      expect(() => validateDlaClosure(blockedDb, { knownTerrariums: [], companionMemberships: [] })).toThrow(/Unresolved or blocked assignment operation/);
      blockedDb.close();
    });

    test('rejects staged capture generations and staged series', () => {
      const testDb = new Database(':memory:');
      createDlaSchema(testDb);
      testDb.prepare('INSERT INTO sensor_producers VALUES (?, ?, ?, ?, ?)').run('prod-1', 'node-1', 'terra-1', 'temp', 100);

      // Staged capture generation
      testDb.prepare('INSERT INTO sensor_generations VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run('prod-1', 'gen-1', 'terra-1', 'temp', 1, 'staged', 'capture', 100);
      expect(() => validateDlaClosure(testDb, { knownTerrariums: ['terra-1'], companionMemberships: [] })).toThrow(/Staged capture generation found/);

      testDb.close();
    });

    test('rejects staged series when generation is retired', () => {
      const testDb = new Database(':memory:');
      createDlaSchema(testDb);
      testDb.prepare('INSERT INTO sensor_logical_series VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('series-staged', 'terra-1', 'temp', 'Staged Series', 'Ambient', 1, 'staged', 100, 100, 1);
      expect(() => validateDlaClosure(testDb, { knownTerrariums: ['terra-1'], companionMemberships: [] })).toThrow(/Staged series found/);
      testDb.close();
    });

    test('rejects multiple active capture generations or multiple active series', () => {
      // 1. Multiple active series
      const seriesDb = new Database(':memory:');
      createDlaSchema(seriesDb);
      seriesDb.exec('DROP INDEX sensor_logical_series_scope');
      seriesDb.prepare('INSERT INTO sensor_logical_series VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('s1', 'terra-1', 'temp', 'S1', 'Amb', 1, 'active', 100, 100, 1);
      seriesDb.prepare('INSERT INTO sensor_logical_series VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('s2', 'terra-1', 'temp', 'S2', 'Amb', 1, 'active', 100, 100, 1);
      expect(() => validateDlaClosure(seriesDb, { knownTerrariums: ['terra-1'], companionMemberships: [] })).toThrow(/Multiple active series/);
      seriesDb.close();

      // 2. Multiple active capture generations
      const genDb = new Database(':memory:');
      createDlaSchema(genDb);
      genDb.pragma('foreign_keys = OFF');
      genDb.exec('DROP INDEX sensor_one_active_generation');
      genDb.prepare('INSERT INTO sensor_generations VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run('p1', 'g1', 'terra-1', 'temp', 1, 'active', 'capture', 100);
      genDb.prepare('INSERT INTO sensor_generations VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run('p2', 'g2', 'terra-1', 'temp', 2, 'active', 'capture', 100);
      expect(() => validateDlaClosure(genDb, { knownTerrariums: ['terra-1'], companionMemberships: [] })).toThrow(/Multiple active capture generations/);
      genDb.close();
    });

    test('enforces explicit knownTerrariums registry', () => {
      db.prepare('INSERT INTO sensor_producers VALUES (?, ?, ?, ?, ?)').run('prod-1', 'node-1', 'terra-known', 'temp', 100);
      db.prepare('INSERT INTO sensor_producers VALUES (?, ?, ?, ?, ?)').run('prod-2', 'node-1', 'terra-alien', 'temp', 100);

      expect(() => validateDlaClosure(db, { knownTerrariums: ['terra-known'], companionMemberships: [] }))
        .toThrow(/Unknown terrarium ID found in sensor_producers/);

      const { rehashMembership } = require('./helpers/dla-closure-fixture');
      const memberships = [];
      for (const [producer, terrarium, series] of [['prod-1', 'terra-known', 'a'.repeat(64)], ['prod-2', 'terra-alien', 'b'.repeat(64)]]) {
        db.prepare('INSERT INTO sensor_logical_series VALUES (?,?,?,?,?,?,?,?,?,?)')
          .run(series, terrarium, 'temp', 'Temperature', 'Ambient', 1, 'detached', 100, 100, 1);
        db.prepare('INSERT INTO sensor_logical_name_reservations VALUES (?,?,?,?)').run(terrarium, 'Temperature', series, 100);
        const row = { series_id: series, producer_id: producer, terrarium_id: terrarium,
          recorded_label: 'temp', reason: 'restore', linked_at_ms: 100 };
        db.prepare('INSERT INTO sensor_logical_memberships VALUES (?,?,?,?,?,?)').run(...Object.values(row));
        memberships.push(rehashMembership(row));
      }
      expect(validateDlaClosure(db, { knownTerrariums: new Set(['terra-known', 'terra-alien']), companionMemberships: memberships })).toBe(true);
    });

    test('validates name events chain continuity', () => {
      // 1. Missing name events when name_version > 1
      const db1 = new Database(':memory:');
      createDlaSchema(db1);
      db1.prepare('INSERT INTO sensor_logical_series VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('series-1', 'terra-1', 'temp', 'Name 2', 'Ambient', 2, 'active', 100, 200, 1);
      expect(() => validateDlaClosure(db1, { knownTerrariums: ['terra-1'], companionMemberships: [] })).toThrow(/has name_version 2 but no name events/);
      db1.close();

      // 2. Broken version jump (1->3)
      const db2 = new Database(':memory:');
      createDlaSchema(db2);
      db2.prepare('INSERT INTO sensor_logical_series VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('series-1', 'terra-1', 'temp', 'Name 2', 'Ambient', 2, 'active', 100, 200, 1);
      db2.prepare('INSERT INTO sensor_logical_name_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('e-1', '00000000-0000-4000-8000-000000000001', 'series-1', 'Name 1', 'Name 3', 1, 3, 'a'.repeat(64), 200, 'b'.repeat(64));
      expect(() => validateDlaClosure(db2, { knownTerrariums: ['terra-1'], companionMemberships: [] })).toThrow(/Name event chain broken/);
      db2.close();

      // 3. Invalid entry_sha256
      const db3 = new Database(':memory:');
      createDlaSchema(db3);
      db3.prepare('INSERT INTO sensor_logical_series VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('series-1', 'terra-1', 'temp', 'Name 2', 'Ambient', 2, 'active', 100, 200, 1);
      db3.prepare('INSERT INTO sensor_logical_name_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('e-1', '00000000-0000-4000-8000-000000000001', 'series-1', 'Name 1', 'Name 2', 1, 2, 'a'.repeat(64), 200, '00'.repeat(32));
      expect(() => validateDlaClosure(db3, { knownTerrariums: ['terra-1'], companionMemberships: [] })).toThrow(/Invalid name event entry_sha256/);
      db3.close();

      // 4. Chain tip version mismatch
      const { canonicalBytes, sha256 } = require('../lib/sensor-logical-series-canonical');
      const validPayload = {
        event_id: 'e-1',
        operation_id: '00000000-0000-4000-8000-000000000001',
        series_id: 'series-1',
        prior_name: 'Name 1',
        new_name: 'Name 2',
        prior_version: 1,
        new_version: 2,
        request_sha256: 'a'.repeat(64),
        created_at_ms: 200
      };
      const validSha = sha256(canonicalBytes(validPayload));
      const db4 = new Database(':memory:');
      createDlaSchema(db4);
      db4.prepare('INSERT INTO sensor_logical_series VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('series-1', 'terra-1', 'temp', 'Name 2', 'Ambient', 4, 'active', 100, 200, 1);
      db4.prepare('INSERT INTO sensor_logical_name_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('e-1', '00000000-0000-4000-8000-000000000001', 'series-1', 'Name 1', 'Name 2', 1, 2, 'a'.repeat(64), 200, validSha);
      expect(() => validateDlaClosure(db4, { knownTerrariums: ['terra-1'], companionMemberships: [] })).toThrow(/Name event chain tip/);
      db4.close();

      // 5. Valid name events chain passing validation
      const db5 = new Database(':memory:');
      createDlaSchema(db5);
      const requestSha = sha256(canonicalBytes({ operation_id: validPayload.operation_id,
        series_id: 'series-1', base_name_version: 1, name: 'Name 2' }));
      const entrySha = sha256(canonicalBytes({ ...validPayload, request_sha256: requestSha }));
      db5.prepare('INSERT INTO sensor_logical_series VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('series-1', 'terra-1', 'temp', 'Name 2', 'Ambient', 2, 'detached', 100, 200, 1);
      db5.prepare('INSERT INTO sensor_logical_name_reservations VALUES (?,?,?,?)').run('terra-1', 'Name 2', 'series-1', 200);
      db5.prepare('INSERT INTO sensor_logical_name_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('e-1', validPayload.operation_id, 'series-1', 'Name 1', 'Name 2', 1, 2, requestSha, 200, entrySha);
      db5.prepare('INSERT INTO sensor_logical_rename_requests VALUES (?,?,?,?,?,?,?)')
        .run(validPayload.operation_id, 'series-1', requestSha, 'renamed', 'Name 2', 2, 200);
      expect(validateDlaClosure(db5, { knownTerrariums: ['terra-1'], companionMemberships: [] })).toBe(true);
      db5.close();
    });

    test('validates purpose events chain continuity', () => {
      // 1. Missing purpose events when purpose_version > 1
      const db1 = new Database(':memory:');
      createDlaSchema(db1);
      db1.prepare('INSERT INTO sensor_logical_series VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('series-1', 'terra-1', 'temp', 'Name 1', 'Purpose 2', 1, 'active', 100, 200, 2);
      expect(() => validateDlaClosure(db1, { knownTerrariums: ['terra-1'], companionMemberships: [] })).toThrow(/has purpose_version 2 but no purpose events/);
      db1.close();

      // 2. Broken version jump
      const db2 = new Database(':memory:');
      createDlaSchema(db2);
      db2.pragma('foreign_keys = OFF');
      db2.prepare('INSERT INTO sensor_logical_series VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('series-1', 'terra-1', 'temp', 'Name 1', 'Purpose 3', 1, 'active', 100, 200, 3);
      db2.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('00000000-0000-4000-8000-000000000001', 'series-1', 2, 'Purpose 3', Buffer.from('req'), 'a'.repeat(64), 'updated', 3, 200);
      db2.prepare('INSERT INTO sensor_logical_purpose_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('pe-1', '00000000-0000-4000-8000-000000000001', 'series-1', 'Purpose 2', 'Purpose 3', 2, 3, 'a'.repeat(64), 200, '00'.repeat(32));
      expect(() => validateDlaClosure(db2, { knownTerrariums: ['terra-1'], companionMemberships: [] })).toThrow(/Purpose event chain broken/);
      db2.close();

      // 3. Invalid entry_sha256
      const db2b = new Database(':memory:');
      createDlaSchema(db2b);
      db2b.prepare('INSERT INTO sensor_logical_series VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('series-1', 'terra-1', 'temp', 'Name 1', 'Purpose 2', 1, 'active', 100, 200, 2);
      db2b.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('00000000-0000-4000-8000-000000000001', 'series-1', 1, 'Purpose 2', Buffer.from('req'), 'a'.repeat(64), 'updated', 2, 200);
      db2b.prepare('INSERT INTO sensor_logical_purpose_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('pe-1', '00000000-0000-4000-8000-000000000001', 'series-1', 'Purpose 1', 'Purpose 2', 1, 2, 'a'.repeat(64), 200, '00'.repeat(32));
      expect(() => validateDlaClosure(db2b, { knownTerrariums: ['terra-1'], companionMemberships: [] })).toThrow(/Invalid purpose event entry_sha256/);
      db2b.close();

      // 3. Chain tip version mismatch
      const { canonicalBytes, sha256 } = require('../lib/sensor-logical-series-canonical');
      const validPurposePayload = {
        event_id: 'pe-1',
        operation_id: '00000000-0000-4000-8000-000000000001',
        series_id: 'series-1',
        prior_purpose: 'Purpose 1',
        new_purpose: 'Purpose 2',
        prior_version: 1,
        new_version: 2,
        request_sha256: 'a'.repeat(64),
        created_at_ms: 200
      };
      const validPurposeSha = sha256(canonicalBytes(validPurposePayload));
      const db3 = new Database(':memory:');
      createDlaSchema(db3);
      db3.prepare('INSERT INTO sensor_logical_series VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('series-1', 'terra-1', 'temp', 'Name 1', 'Purpose 2', 1, 'active', 100, 200, 4);
      db3.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('00000000-0000-4000-8000-000000000001', 'series-1', 1, 'Purpose 2', Buffer.from('req'), 'a'.repeat(64), 'updated', 2, 200);
      db3.prepare('INSERT INTO sensor_logical_purpose_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('pe-1', '00000000-0000-4000-8000-000000000001', 'series-1', 'Purpose 1', 'Purpose 2', 1, 2, 'a'.repeat(64), 200, validPurposeSha);
      expect(() => validateDlaClosure(db3, { knownTerrariums: ['terra-1'], companionMemberships: [] })).toThrow(/Purpose event chain tip/);
      db3.close();

      // 4. Valid purpose events chain passing validation
      const db4 = new Database(':memory:');
      createDlaSchema(db4);
      const validSeriesId = 'a'.repeat(64);
      const reqBlob = require('../lib/sensor-authority-schema-v10').canonicalPurposeRequest({
        contract_version: 'sensor-logical-purpose-update-v1', operation_id: validPurposePayload.operation_id,
        series_id: validSeriesId, base_purpose_version: 1, purpose: 'Purpose 2'
      }).bytes;
      const reqSha = sha256(reqBlob);
      const validPurposePayload4 = {
        event_id: 'pe-1',
        operation_id: '00000000-0000-4000-8000-000000000001',
        series_id: validSeriesId,
        prior_purpose: 'Purpose 1',
        new_purpose: 'Purpose 2',
        prior_version: 1,
        new_version: 2,
        request_sha256: reqSha,
        created_at_ms: 200
      };
      const validPurposeSha4 = sha256(canonicalBytes(validPurposePayload4));
      db4.prepare('INSERT INTO sensor_logical_series VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(validSeriesId, 'terra-1', 'temp', 'Name 1', 'Purpose 2', 1, 'detached', 100, 200, 2);
      db4.prepare('INSERT INTO sensor_logical_name_reservations VALUES (?,?,?,?)').run('terra-1', 'Name 1', validSeriesId, 100);
      db4.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('00000000-0000-4000-8000-000000000001', validSeriesId, 1, 'Purpose 2', reqBlob, reqSha, 'updated', 2, 200);
      db4.prepare('INSERT INTO sensor_logical_purpose_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('pe-1', '00000000-0000-4000-8000-000000000001', validSeriesId, 'Purpose 1', 'Purpose 2', 1, 2, reqSha, 200, validPurposeSha4);
      expect(validateDlaClosure(db4, { knownTerrariums: ['terra-1'], companionMemberships: [] })).toBe(true);
      db4.close();
    });

    test('validates companion memberships residue against cancelled operations', () => {
      const testDb = new Database(':memory:');
      createDlaSchema(testDb);
      const { rehashMembership } = require('./helpers/dla-closure-fixture');
      const seriesId = 'c'.repeat(64);

      testDb.prepare('INSERT INTO sensor_logical_series VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(seriesId, 'terra-1', 'temp', 'Name 1', 'Purpose 1', 1, 'detached', 100, 100, 1);
      testDb.prepare('INSERT INTO sensor_logical_name_reservations VALUES (?,?,?,?)').run('terra-1', 'Name 1', seriesId, 100);

      // Membership that is neither in companion nor in cancelled operation
      testDb.prepare('INSERT INTO sensor_logical_memberships VALUES (?, ?, ?, ?, ?, ?)')
        .run(seriesId, 'prod-unexplained', 'terra-1', 'temp', 'assignment', 100);
      const member = rehashMembership({ series_id: seriesId, producer_id: 'prod-unexplained',
        terrarium_id: 'terra-1', recorded_label: 'temp', reason: 'assignment', linked_at_ms: 100 });

      expect(() => validateDlaClosure(testDb, { knownTerrariums: ['terra-1'], companionMemberships: [] }))
        .toThrow(/does not match the exporter projection/);

      // Companion matches
      expect(validateDlaClosure(testDb, { knownTerrariums: ['terra-1'], companionMemberships: [member] })).toBe(true);

      // Companion matches when provided as object array
      expect(validateDlaClosure(testDb, { knownTerrariums: ['terra-1'], companionMemberships: [{ ...member }] })).toBe(true);

      // Companion matches when provided as Set
      expect(validateDlaClosure(testDb, { knownTerrariums: ['terra-1'], companionMemberships: new Set([member]) })).toBe(true);

      testDb.close();
      // Source-valid residue with real cancelled domain operation and pointers.
      const { createPositiveClosureFixture, addCancelledResidue } = require('./helpers/dla-closure-fixture');
      const fixture = createPositiveClosureFixture();
      try {
        const residue = addCancelledResidue(fixture);
        expect(fixture.dlaDb.prepare('SELECT 1 FROM sensor_logical_memberships WHERE producer_id=?').get(residue.producer_id)).toBeDefined();
        expect(validateDlaClosure(fixture.dlaDb, fixture)).toBe(true);
      } finally {
        fixture.dlaDb.close();
        fixture.v10Db.close();
      }
    });

    test('validates closing watermarks count and sequence bounds for committed operations', () => {
      const testDb = new Database(':memory:');
      createDlaSchema(testDb);
      testDb.pragma('foreign_keys = OFF');

      const opId = '00000000-0000-4000-8000-000000000001';
      testDb.prepare('INSERT INTO sensor_assignment_operations VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(opId, 'node-1', 'a'.repeat(64), 'b'.repeat(64), 'committed', null, null, null, 100, 100, 100, 100, 100, null, 100);

      // 1 replaced entry, but 0 watermarks
      testDb.prepare('INSERT INTO sensor_assignment_entries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(opId, 0, 'replaced', 'terra-1', 'temp', 'p1', 'g1', 1, 'capture', 'c1', 'a'.repeat(64), 'ca1', 'a'.repeat(64), 'p2', 'g2', 2, 'capture', 'c2', 'a'.repeat(64), 'ca2', 'a'.repeat(64));

      expect(() => validateDlaClosure(testDb, { knownTerrariums: ['terra-1'], companionMemberships: [] })).toThrow(/watermark count \(0\) does not match replaced\/removed entries \(1\)/);

      // Sequence mismatch test using scratch table without table check
      testDb.exec('DROP TABLE sensor_assignment_closing_watermarks');
      testDb.exec('CREATE TABLE sensor_assignment_closing_watermarks (operation_id TEXT, entry_ordinal INTEGER, producer_id TEXT, generation_id TEXT, terrarium TEXT, label TEXT, fence INTEGER, purpose TEXT, config_revision_id TEXT, config_hash TEXT, calibration_revision_id TEXT, calibration_hash TEXT, server_max_sequence INTEGER, final_sequence INTEGER);');
      testDb.prepare('INSERT INTO sensor_assignment_closing_watermarks VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(opId, 0, 'p1', 'g1', 'terra-1', 'temp', 1, 'capture', 'c1', 'a'.repeat(64), 'ca1', 'a'.repeat(64), 10, 5);

      expect(() => validateDlaClosure(testDb, { knownTerrariums: ['terra-1'], companionMemberships: [] })).toThrow(/Watermark sequence mismatch/);

      testDb.close();
    });

    test('validates migration checkpoint parent_phase and chunk accounting', () => {
      // 1. Checkpoint with wrong parent_phase using scratch table without table check
      const testDb1 = new Database(':memory:');
      createDlaSchema(testDb1);
      testDb1.pragma('foreign_keys = OFF');
      testDb1.exec('DROP TABLE sensor_migration_checkpoints');
      testDb1.exec('CREATE TABLE sensor_migration_checkpoints (operation_id TEXT, phase TEXT, parent_phase TEXT, committed_at_ms INTEGER);');
      testDb1.prepare('INSERT INTO sensor_migration_checkpoints VALUES (?, ?, ?, ?)')
        .run('op-1', 'epoch-transitioned', 'wrong_parent', 100);

      expect(() => validateDlaClosure(testDb1, { knownTerrariums: [], companionMemberships: [] })).toThrow(/Invalid parent_phase wrong_parent for checkpoint phase epoch-transitioned/);
      testDb1.close();

      // 1b. Checkpoint with valid parent_phase and checkpoint with unrecognized phase
      const testDb1b = new Database(':memory:');
      createDlaSchema(testDb1b);
      testDb1b.pragma('foreign_keys = OFF');
      testDb1b.exec('DROP TABLE sensor_migration_checkpoints');
      testDb1b.exec('CREATE TABLE sensor_migration_checkpoints (operation_id TEXT, phase TEXT, parent_phase TEXT, committed_at_ms INTEGER);');
      testDb1b.prepare('INSERT INTO sensor_migration_checkpoints VALUES (?, ?, ?, ?)')
        .run('op-1', 'epoch-transitioned', 'premap-retired', 100);
      testDb1b.prepare('INSERT INTO sensor_migration_checkpoints VALUES (?, ?, ?, ?)')
        .run('op-1', 'other-phase', null, 150);
      expect(validateDlaClosure(testDb1b, { knownTerrariums: [], companionMemberships: [] })).toBe(true);
      testDb1b.close();

      // 2. Chunk with accounting mismatch
      const testDb2 = new Database(':memory:');
      createDlaSchema(testDb2);
      testDb2.pragma('foreign_keys = OFF');
      testDb2.exec('DROP TABLE sensor_migration_chunk_checkpoints');
      testDb2.exec('CREATE TABLE sensor_migration_chunk_checkpoints (chunk_ordinal INTEGER, entry_count INTEGER, legacy_entry_count INTEGER, mapped_entry_count INTEGER);');
      testDb2.prepare('INSERT INTO sensor_migration_chunk_checkpoints VALUES (?, ?, ?, ?)')
        .run(1, 10, 5, 4); // 5 + 4 = 9 != 10

      expect(() => validateDlaClosure(testDb2, { knownTerrariums: [], companionMemberships: [] })).toThrow(/Chunk checkpoint 1 entry count accounting mismatch/);
      testDb2.close();
    });
  });
});
