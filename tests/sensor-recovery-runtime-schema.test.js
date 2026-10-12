'use strict';

const Database = require('better-sqlite3');
const { expectedV10Objects } = require('../lib/sensor-authority-schema-v10');
const {
  RECOVERY_R1_APPLICATION_ID,
  RECOVERY_R1_USER_VERSION,
  RECOVERY_EPOCH_PHASES,
  R1_ADDITIVE_TABLE_NAMES,
  expectedRecoveryRuntimeObjects,
  createRecoveryRuntimeSchema,
  validateRecoveryRuntimeSchema,
  isRecoveryRuntime,
  normalizeSql
} = require('../lib/sensor-recovery-runtime/schema');

describe('Recovery Runtime Schema', () => {
  let db;

  beforeEach(() => {
    db = new Database(':memory:');
    createRecoveryRuntimeSchema(db);
  });

  afterEach(() => {
    if (db) db.close();
  });

  test('constants are correctly configured', () => {
    expect(RECOVERY_R1_APPLICATION_ID).toBe(0x47523031); // 'GR01'
    expect(RECOVERY_R1_USER_VERSION).toBe(1);
    expect(RECOVERY_EPOCH_PHASES).toEqual([
      'materialized',
      'prepared',
      'staged',
      'activated',
      'ready'
    ]);
  });

  test('createRecoveryRuntimeSchema sets application_id and user_version', () => {
    expect(db.pragma('application_id', { simple: true })).toBe(RECOVERY_R1_APPLICATION_ID);
    expect(db.pragma('user_version', { simple: true })).toBe(RECOVERY_R1_USER_VERSION);
    expect(isRecoveryRuntime(db)).toBe(true);
    expect(validateRecoveryRuntimeSchema(db)).toBe(true);
  });

  test('createRecoveryRuntimeSchema validates db input', () => {
    expect(() => createRecoveryRuntimeSchema(null)).toThrow(TypeError);
    expect(() => createRecoveryRuntimeSchema({})).toThrow(TypeError);

    const badDb = {
      pragma: () => {},
      exec: () => { throw new Error('Simulated DDL failure'); }
    };
    expect(() => createRecoveryRuntimeSchema(badDb)).toThrow(/Failed to create Recovery Runtime object/);
  });

  test('R1 schema diff against V10 asserts exactly the deliberate view diff and additive tables', () => {
    const v10Expected = expectedV10Objects();
    const r1Expected = expectedRecoveryRuntimeObjects();

    // 1. Deliberate view difference: sensor_canonical_events is the ONLY view difference
    expect(v10Expected.has('sensor_canonical_events')).toBe(true);
    expect(r1Expected.has('sensor_canonical_events')).toBe(true);
    const v10View = v10Expected.get('sensor_canonical_events');
    const r1View = r1Expected.get('sensor_canonical_events');
    expect(r1View).not.toBe(v10View);
    expect(r1View).toContain('NOT EXISTS (SELECT 1 FROM sensor_recovery_event_exclusions rx');
    expect(r1View).toContain('NOT EXISTS (SELECT 1 FROM sensor_migration_premap_exclusions x');

    // 2. Additive tables: exactly the 7 specified additive tables
    const r1Tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r => r.name);
    const v10Tables = [];
    for (const [name, sql] of v10Expected) {
      if (/^CREATE TABLE\b/i.test(sql)) {
        v10Tables.push(name);
      }
    }

    const addedTables = r1Tables.filter(t => !v10Tables.includes(t)).sort();
    expect(addedTables).toEqual([...R1_ADDITIVE_TABLE_NAMES].sort());

    // 3. All non-modified V10 objects must be verbatim identical in R1
    for (const [name, v10Sql] of v10Expected) {
      if (name === 'sensor_canonical_events') continue;
      expect(r1Expected.get(name)).toBe(v10Sql);
    }

    // 4. No unexpected objects beyond V10 objects + R1 additives
    for (const [name] of r1Expected) {
      if (name === 'sensor_canonical_events') continue;
      if (R1_ADDITIVE_TABLE_NAMES.includes(name)) continue;
      if (name.startsWith('sensor_recovery_')) continue;
      expect(v10Expected.has(name)).toBe(true);
    }
  });

  test('validateRecoveryRuntimeSchema enforces application_id, user_version, and object fidelity', () => {
    expect(() => validateRecoveryRuntimeSchema(null)).toThrow(TypeError);

    // Bad application_id
    db.pragma('application_id = 0');
    expect(() => validateRecoveryRuntimeSchema(db)).toThrow(/Invalid Recovery Runtime application_id/);
    db.pragma(`application_id = ${RECOVERY_R1_APPLICATION_ID}`);

    // Bad user_version
    db.pragma('user_version = 10');
    expect(() => validateRecoveryRuntimeSchema(db)).toThrow(/Invalid Recovery Runtime user_version/);
    db.pragma(`user_version = ${RECOVERY_R1_USER_VERSION}`);

    // Unexpected object
    db.exec('CREATE TABLE unexpected_test_table (id INT)');
    expect(() => validateRecoveryRuntimeSchema(db)).toThrow(/unexpected object: unexpected_test_table/);
    db.exec('DROP TABLE unexpected_test_table');

    // Missing object
    db.exec('DROP TRIGGER sensor_recovery_epoch_no_delete');
    expect(() => validateRecoveryRuntimeSchema(db)).toThrow(/missing expected object: sensor_recovery_epoch_no_delete/);

    // Modified object SQL definition
    db.exec('CREATE TRIGGER sensor_recovery_epoch_no_delete BEFORE DELETE ON sensor_recovery_epoch BEGIN SELECT 1; END');
    expect(() => validateRecoveryRuntimeSchema(db)).toThrow(/does not match code-owned SQL/);
  });

  test('validateRecoveryRuntimeSchema checks integrity and foreign keys', () => {
    const mockDb = {
      pragma: (p) => {
        if (p === 'application_id') return RECOVERY_R1_APPLICATION_ID;
        if (p === 'user_version') return RECOVERY_R1_USER_VERSION;
        return null;
      },
      prepare: (sql) => {
        if (sql.includes('sqlite_master')) {
          const expected = expectedRecoveryRuntimeObjects();
          return {
            all: () => Array.from(expected.entries()).map(([name, s]) => ({
              name,
              type: s.startsWith('CREATE TABLE') ? 'table' : (s.startsWith('CREATE VIEW') ? 'view' : 'trigger'),
              sql: s
            }))
          };
        }
        if (sql.includes('PRAGMA integrity_check')) {
          return { all: () => [{ integrity_check: 'corrupt' }] };
        }
        if (sql.includes('PRAGMA foreign_key_check')) {
          return { all: () => [{ table: 'test', rowid: 1, parent: 'p', fkid: 0 }] };
        }
        return { all: () => [] };
      }
    };

    expect(() => validateRecoveryRuntimeSchema(mockDb, { checkIntegrity: true, checkForeignKeys: false })).toThrow(/integrity check failed/);

    mockDb.prepare = (sql) => {
      if (sql.includes('sqlite_master')) {
        const expected = expectedRecoveryRuntimeObjects();
        return {
          all: () => Array.from(expected.entries()).map(([name, s]) => ({
            name,
            type: 'table',
            sql: s
          }))
        };
      }
      if (sql.includes('PRAGMA integrity_check')) {
        return { all: () => [{ integrity_check: 'ok' }] };
      }
      if (sql.includes('PRAGMA foreign_key_check')) {
        return { all: () => [{ table: 'test', rowid: 1, parent: 'p', fkid: 0 }] };
      }
      return { all: () => [] };
    };

    expect(() => validateRecoveryRuntimeSchema(mockDb, { checkIntegrity: true, checkForeignKeys: true })).toThrow(/foreign key check failed/);
  });

  test('isRecoveryRuntime handles invalid handles and pragma errors gracefully', () => {
    expect(isRecoveryRuntime(null)).toBe(false);
    expect(isRecoveryRuntime({})).toBe(false);
    expect(isRecoveryRuntime({ pragma: () => { throw new Error('Pragma failure'); } })).toBe(false);

    const wrongAppIdDb = {
      pragma: (name) => (name === 'application_id' ? 999 : RECOVERY_R1_USER_VERSION)
    };
    expect(isRecoveryRuntime(wrongAppIdDb)).toBe(false);
  });

  describe('Additive table lifecycle and triggers', () => {
    test('sensor_recovery_epoch enforces forward-only transitions and immutability', () => {
      // 1. Initial insert
      db.prepare('INSERT INTO sensor_recovery_epoch (epoch_id, phase, updated_at_ms) VALUES (1, ?, ?)').run('materialized', 100);
      let epoch = db.prepare('SELECT * FROM sensor_recovery_epoch').get();
      expect(epoch.phase).toBe('materialized');

      // 2. Reject inserting second epoch row
      expect(() => {
        db.prepare('INSERT INTO sensor_recovery_epoch (epoch_id, phase, updated_at_ms) VALUES (2, ?, ?)').run('materialized', 100);
      }).toThrow(/CHECK constraint failed/);

      // 3. Reject invalid phase
      expect(() => {
        db.prepare('INSERT INTO sensor_recovery_epoch (epoch_id, phase, updated_at_ms) VALUES (1, ?, ?)').run('invalid_phase', 100);
      }).toThrow(/CHECK constraint failed/);

      // 4. Reject skipping transition (materialized -> staged)
      expect(() => {
        db.prepare('UPDATE sensor_recovery_epoch SET phase = ? WHERE epoch_id = 1').run('staged');
      }).toThrow(/sensor_recovery_epoch phase transition must be forward-only/);

      // 5. Valid forward transitions
      db.prepare('UPDATE sensor_recovery_epoch SET phase = ? WHERE epoch_id = 1').run('prepared');
      epoch = db.prepare('SELECT * FROM sensor_recovery_epoch').get();
      expect(epoch.phase).toBe('prepared');

      // Reject backward transition (prepared -> materialized)
      expect(() => {
        db.prepare('UPDATE sensor_recovery_epoch SET phase = ? WHERE epoch_id = 1').run('materialized');
      }).toThrow(/sensor_recovery_epoch phase transition must be forward-only/);

      db.prepare('UPDATE sensor_recovery_epoch SET phase = ? WHERE epoch_id = 1').run('staged');
      db.prepare('UPDATE sensor_recovery_epoch SET phase = ? WHERE epoch_id = 1').run('activated');
      expect(() => db.prepare('UPDATE sensor_recovery_epoch SET phase = ? WHERE epoch_id = 1').run('ready'))
        .toThrow(/sensor_recovery_epoch READY proofs are incomplete/);

      epoch = db.prepare('SELECT * FROM sensor_recovery_epoch').get();
      expect(epoch.phase).toBe('activated');

      // READY cannot be skipped by trying another backward transition.
      expect(() => {
        db.prepare('UPDATE sensor_recovery_epoch SET phase = ? WHERE epoch_id = 1').run('staged');
      }).toThrow(/sensor_recovery_epoch phase transition must be forward-only/);

      // 6. Delete rejected
      expect(() => {
        db.prepare('DELETE FROM sensor_recovery_epoch').run();
      }).toThrow(/sensor_recovery_epoch cannot be deleted/);

      // 7. Update of epoch_id rejected
      expect(() => {
        db.prepare('UPDATE sensor_recovery_epoch SET epoch_id = 2 WHERE epoch_id = 1').run();
      }).toThrow(/sensor_recovery_epoch id is immutable/);
    });

    test('sensor_recovery_event_exclusions enforces FK, CHECKS, and phase guard', () => {
      const hex64 = 'a'.repeat(64);

      // Seed parent producer, generation, revisions, and event
      db.prepare('INSERT INTO sensor_producers VALUES (?, ?, ?, ?, ?)').run('p1', 'node-1', 'terra-1', 'temp', 1);
      db.prepare('INSERT INTO sensor_config_revisions VALUES (?, ?, ?, ?, ?, ?)').run('cfg-1', 'terra-1', 'temp', '{}', hex64, 100);
      db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?, ?, ?, ?, ?, ?)').run('cal-1', 'terra-1', 'temp', '{}', hex64, 100);
      db.prepare('INSERT INTO sensor_generations VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('p1', 'gen-1', 'terra-1', 'temp', 1, 'active', 'capture', 100);
      db.prepare('INSERT INTO sensor_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        'p1', 'gen-1', 1, hex64, 'reading', 'terra-1', 'temp', 'cfg-1', 'cal-1',
        '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z', 'UTC', '2026-10-01T00:00:00Z',
        22.5, 'C', 22.5, 'C', null, null
      );

      // Before epoch is initialized, exclusion insert must fail
      expect(() => {
        db.prepare('INSERT INTO sensor_recovery_event_exclusions VALUES (?, ?, ?, ?, ?)').run('p1', 'gen-1', 1, hex64, 'reading');
      }).toThrow(/sensor_recovery_event_exclusions is insertable only during materialized phase/);

      // Initialize epoch in materialized phase
      db.prepare('INSERT INTO sensor_recovery_epoch VALUES (1, ?, ?)').run('materialized', 100);

      // Successful insertion
      db.prepare('INSERT INTO sensor_recovery_event_exclusions VALUES (?, ?, ?, ?, ?)').run('p1', 'gen-1', 1, hex64, 'reading');
      expect(db.prepare('SELECT count(*) c FROM sensor_recovery_event_exclusions').get().c).toBe(1);

      // Immutable: update and delete rejected
      expect(() => {
        db.prepare("UPDATE sensor_recovery_event_exclusions SET event_type = 'reading'").run();
      }).toThrow(/sensor_recovery_event_exclusions is append-only/);

      expect(() => {
        db.prepare('DELETE FROM sensor_recovery_event_exclusions').run();
      }).toThrow(/sensor_recovery_event_exclusions cannot be deleted/);

      // Check constraints: sequence 1..62
      expect(() => {
        db.prepare('INSERT INTO sensor_recovery_event_exclusions VALUES (?, ?, ?, ?, ?)').run('p1', 'gen-1', 0, hex64, 'reading');
      }).toThrow(/CHECK constraint failed/);

      expect(() => {
        db.prepare('INSERT INTO sensor_recovery_event_exclusions VALUES (?, ?, ?, ?, ?)').run('p1', 'gen-1', 63, hex64, 'reading');
      }).toThrow(/CHECK constraint failed/);

      // Check constraint: event_type = reading
      expect(() => {
        db.prepare('INSERT INTO sensor_recovery_event_exclusions VALUES (?, ?, ?, ?, ?)').run('p1', 'gen-1', 2, hex64, 'gap_marker');
      }).toThrow(/CHECK constraint failed/);

      // Transition to prepared phase -> insertions now rejected
      db.prepare('UPDATE sensor_recovery_epoch SET phase = ? WHERE epoch_id = 1').run('prepared');
      db.prepare('INSERT INTO sensor_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        'p1', 'gen-1', 2, hex64, 'reading', 'terra-1', 'temp', 'cfg-1', 'cal-1',
        '2026-10-01T00:00:01Z', '2026-10-01T00:00:01Z', 'UTC', '2026-10-01T00:00:01Z',
        22.5, 'C', 22.5, 'C', null, null
      );

      expect(() => {
        db.prepare('INSERT INTO sensor_recovery_event_exclusions VALUES (?, ?, ?, ?, ?)').run('p1', 'gen-1', 2, hex64, 'reading');
      }).toThrow(/sensor_recovery_event_exclusions is insertable only during materialized phase/);
    });

    test('other additive tables enforce append-only immutability', () => {
      const hex64 = 'b'.repeat(64);

      // 1. sensor_recovery_nodes
      db.prepare('INSERT INTO sensor_recovery_nodes VALUES (?, ?, ?, ?, ?)').run('node-1', 'cred-1', 'op-1', '[]', 100);
      expect(() => {
        db.prepare('DELETE FROM sensor_recovery_nodes').run();
      }).toThrow(/sensor_recovery_nodes cannot be deleted/);
      expect(() => {
        db.prepare("UPDATE sensor_recovery_nodes SET node_id = 'node-2'").run();
      }).toThrow(/sensor_recovery_nodes fields are immutable/);
      expect(() => db.prepare("UPDATE sensor_recovery_nodes SET fresh_credential_id = 'cred-2' WHERE node_id = 'node-1'").run())
        .toThrow(/sensor_recovery_nodes fields are immutable/);
      expect(db.prepare('SELECT fresh_credential_id FROM sensor_recovery_nodes').get().fresh_credential_id).toBe('cred-1');

      // 2. sensor_recovery_attestations
      db.prepare('INSERT INTO sensor_recovery_attestations VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
        'att-1', 'node-1', 'op-1', 'nonce-1', hex64, 'blob', hex64, 100
      );
      expect(() => {
        db.prepare('UPDATE sensor_recovery_attestations SET nonce = ?').run('nonce-2');
      }).toThrow(/sensor_recovery_attestations is append-only/);
      expect(() => {
        db.prepare('DELETE FROM sensor_recovery_attestations').run();
      }).toThrow(/sensor_recovery_attestations cannot be deleted/);

      // 3. sensor_recovery_authorizations
      db.prepare('INSERT INTO sensor_recovery_authorizations VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        'auth-1', 'node-1', 'op-1', 'nonce-1', hex64, hex64, 'blob', hex64, 100, 200, 100
      );
      expect(() => {
        db.prepare('UPDATE sensor_recovery_authorizations SET nonce = ?').run('nonce-2');
      }).toThrow(/sensor_recovery_authorizations is append-only/);
      expect(() => {
        db.prepare('DELETE FROM sensor_recovery_authorizations').run();
      }).toThrow(/sensor_recovery_authorizations cannot be deleted/);

      // 4. sensor_recovery_activations
      db.prepare('INSERT INTO sensor_recovery_activations VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
        'act-1', 'node-1', 'op-1', hex64, 'blob', hex64, hex64, 100
      );
      expect(() => {
        db.prepare('UPDATE sensor_recovery_activations SET receipt_blob = ?').run('blob2');
      }).toThrow(/sensor_recovery_activations is append-only/);
      expect(() => {
        db.prepare('DELETE FROM sensor_recovery_activations').run();
      }).toThrow(/sensor_recovery_activations cannot be deleted/);

      // 5. sensor_recovery_tail_seals
      db.prepare('INSERT INTO sensor_producers VALUES (?, ?, ?, ?, ?)').run('p-seal', 'node-1', 'terra-1', 'temp', 1);
      db.prepare('INSERT INTO sensor_generations VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('p-seal', 'gen-seal', 'terra-1', 'temp', 1, 'active', 'capture', 100);
      db.prepare('INSERT INTO sensor_recovery_tail_seals VALUES (?, ?, ?, ?, ?, ?)').run(
        'p-seal', 'gen-seal', 'terra-1', 'temp', 42, 100
      );
      expect(() => {
        db.prepare('UPDATE sensor_recovery_tail_seals SET final_sequence = 43').run();
      }).toThrow(/sensor_recovery_tail_seals is append-only/);
      expect(() => {
        db.prepare('DELETE FROM sensor_recovery_tail_seals').run();
      }).toThrow(/sensor_recovery_tail_seals cannot be deleted/);
    });
  });
});
