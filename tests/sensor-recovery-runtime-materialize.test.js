'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const Database = require('better-sqlite3');
const { createDlaSchema, DLA_TRIGGER_STATEMENTS } = require('../lib/sensor-authority-dla/schema');
const {
  RECOVERY_R1_APPLICATION_ID,
  RECOVERY_R1_USER_VERSION
} = require('../lib/sensor-recovery-runtime/schema');
const {
  transitionRecoveryEpoch
} = require('../lib/sensor-recovery-runtime/epoch');
const {
  materializeR1: materializeRuntime
} = require('../lib/sensor-recovery-runtime/materialize');
const { createBoundDlaFixture, addPremapCheckpoint } = require('./helpers/bw07-two-server-dla');

function sha256Hex(data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  return crypto.createHash('sha256').update(buf).digest('hex');
}

describe('Recovery Runtime Materializer', () => {
  let tmpDir;
  let dlaDb;
  let boundFixtures;
  let boundFixtureHandles = [];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r1-mat-test-'));
    expect(path.dirname(tmpDir)).toBe(os.tmpdir());
    fs.chmodSync(tmpDir, 0o700);
    boundFixtures = new WeakMap();
    boundFixtureHandles = [];
    dlaDb = new Database(':memory:');
    createDlaSchema(dlaDb);
  });

  afterEach(() => {
    if (boundFixtures) {
      // The fixture map is weak by design; retain explicit handles for deterministic cleanup.
      for (const bound of boundFixtureHandles) bound.close();
      boundFixtureHandles = [];
    }
    if (dlaDb) dlaDb.close();
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  function populateSyntheticDla(dla) {
    const cfgPayload = JSON.stringify({ terrarium: 'terra-1', label: 'temp', channel: 0 });
    const cfgHash = sha256Hex(cfgPayload);

    const calPayload = JSON.stringify({ temp_offset_c: 0, humidity_offset_pct: 0 });
    const calHash = sha256Hex(calPayload);

    // 1. Topology
    dla.prepare('INSERT INTO sensor_producers VALUES (?, ?, ?, ?, ?)').run('p1', 'node-1', 'terra-1', 'temp', 1);
    dla.prepare('INSERT INTO sensor_producers VALUES (?, ?, ?, ?, ?)').run('p2', 'node-2', 'terra-2', 'humidity', 1);

    dla.prepare('INSERT INTO sensor_config_revisions VALUES (?, ?, ?, ?, ?, ?)').run('cfg-1', 'terra-1', 'temp', cfgPayload, cfgHash, 100);
    dla.prepare('INSERT INTO sensor_config_revisions VALUES (?, ?, ?, ?, ?, ?)').run('cfg-2', 'terra-2', 'humidity', cfgPayload, cfgHash, 100);

    dla.prepare('INSERT INTO sensor_calibration_revisions VALUES (?, ?, ?, ?, ?, ?)').run('cal-1', 'terra-1', 'temp', calPayload, calHash, 100);
    dla.prepare('INSERT INTO sensor_calibration_revisions VALUES (?, ?, ?, ?, ?, ?)').run('cal-2', 'terra-2', 'humidity', calPayload, calHash, 100);

    dla.prepare('INSERT INTO sensor_generations VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('p1', 'gen-1', 'terra-1', 'temp', 1, 'active', 'capture', 100);
    dla.prepare('INSERT INTO sensor_generations VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('p2', 'gen-2', 'terra-2', 'humidity', 1, 'active', 'capture', 100);

    dla.prepare('INSERT INTO sensor_generation_revisions VALUES (?, ?, ?, ?, ?)').run('p1', 'gen-1', 'cfg-1', 'cal-1', 100);
    dla.prepare('INSERT INTO sensor_generation_revisions VALUES (?, ?, ?, ?, ?)').run('p2', 'gen-2', 'cfg-2', 'cal-2', 100);

    dla.prepare('INSERT INTO sensor_provisioning_acknowledgments VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'p1', 'gen-1', 'node-1', 'terra-1', 'temp', 1, 'cfg-1', 'cal-1', 100
    );
    dla.prepare('INSERT INTO sensor_staged_acknowledgments VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'p2', 'gen-2', 'node-2', 'terra-2', 'humidity', 1, 'cfg-2', 'cal-2', 100
    );

    // 2. Physical events across gen-1 and gen-2 with explicit rowids
    for (let s = 1; s <= 10; s++) {
      const rowid = 1000 + s;
      const isGap = s === 4;
      const evType = isGap ? 'gap_marker' : 'reading';
      const evHash = sha256Hex(`event-gen1-${s}`);

      dla.prepare('INSERT INTO sensor_events (event_rowid, producer_id, generation_id, sequence, payload_hash, event_type, terrarium_id, label, config_revision_id, calibration_revision_id, observed_at_utc, original_timestamp, source_timezone, received_at_utc, raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        rowid, 'p1', 'gen-1', s, evHash, evType, 'terra-1', 'temp', 'cfg-1', 'cal-1',
        '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z', 'UTC', '2026-10-01T00:00:00Z',
        isGap ? null : 20.0, isGap ? null : 'C', isGap ? null : 20.0, isGap ? null : 'C', null, null
      );
    }

    for (let s = 1; s <= 5; s++) {
      const rowid = 2000 + s;
      const evHash = sha256Hex(`event-gen2-${s}`);
      dla.prepare('INSERT INTO sensor_events (event_rowid, producer_id, generation_id, sequence, payload_hash, event_type, terrarium_id, label, config_revision_id, calibration_revision_id, observed_at_utc, original_timestamp, source_timezone, received_at_utc, raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        rowid, 'p2', 'gen-2', s, evHash, 'reading', 'terra-2', 'humidity', 'cfg-2', 'cal-2',
        '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z', 'UTC', '2026-10-01T00:00:00Z',
        50.0, '%', 50.0, '%', null, null
      );
    }

    // 3. Gap markers
    dla.prepare('INSERT INTO sensor_gap_markers VALUES (?, ?, ?, ?, ?)').run('p1', 'gen-1', 4, 4, 'gap');

    // 4. Archived premap exclusions (in gen-1: sequences 1 and 2; in gen-2: sequence 3)
    const h1 = sha256Hex('event-gen1-1');
    const h2 = sha256Hex('event-gen1-2');
    const h2_3 = sha256Hex('event-gen2-3');
    const manifestHex = 'f'.repeat(64);

    addPremapCheckpoint(dla, { operationId: 'op-m1', activationId: 'act-m1', now: 100 });
    dla.prepare('INSERT INTO sensor_migration_premap_exclusions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'p1', 'gen-1', 1, h1, 'reading', 'op-m1', 'premap-retired', manifestHex, 100
    );
    dla.prepare('INSERT INTO sensor_migration_premap_exclusions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'p1', 'gen-1', 2, h2, 'reading', 'op-m1', 'premap-retired', manifestHex, 100
    );
    dla.prepare('INSERT INTO sensor_migration_premap_exclusions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'p2', 'gen-2', 3, h2_3, 'reading', 'op-m1', 'premap-retired', manifestHex, 100
    );

    // 5. Logical metadata evidence
    dla.prepare('INSERT INTO sensor_logical_series VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'series-1', 'terra-1', 'temp', 'Main Temp', 'Climate tracking', 1, 'active', 100, 100, 2
    );
    dla.prepare('INSERT INTO sensor_logical_memberships VALUES (?, ?, ?, ?, ?, ?)').run(
      'series-1', 'p1', 'terra-1', 'temp', 'v9_seed', 100
    );
    dla.prepare('INSERT INTO sensor_logical_name_reservations VALUES (?, ?, ?, ?)').run(
      'terra-1', 'Main Temp', 'series-1', 100
    );
    dla.prepare('INSERT INTO sensor_logical_name_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'evt-1', 'op-1', 'series-1', 'Old Temp', 'Main Temp', 1, 2, 'e'.repeat(64), 100, 'e'.repeat(64)
    );
    dla.prepare('INSERT INTO sensor_logical_purpose_requests VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'op-p1', 'series-1', 1, 'Climate tracking', Buffer.from('blob'), 'e'.repeat(64), 'updated', 2, 100
    );
    dla.prepare('INSERT INTO sensor_logical_purpose_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      'evt-p1', 'op-p1', 'series-1', 'Initial Purpose', 'Climate tracking', 1, 2, 'e'.repeat(64), 100, 'e'.repeat(64)
    );
    dla.prepare('INSERT INTO sensor_logical_import_applications VALUES (?, ?, ?, ?, ?, ?)').run(
      'e'.repeat(64), 'op-app1', 2, Buffer.from('res-blob'), 'e'.repeat(64), 100
    );
    dla.prepare('INSERT INTO sensor_logical_rename_requests VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      'op-r1', 'series-1', 'e'.repeat(64), 'renamed', 'Main Temp', 1, 100
    );
  }

  function materializeFixture(options) {
    if (!options.dla) return materializeRuntime(options);
    let bound = boundFixtures.get(options.dla);
    if (!bound) {
      bound = createBoundDlaFixture(options.dla, tmpDir);
      boundFixtures.set(options.dla, bound);
      boundFixtureHandles.push(bound);
    }
    return materializeRuntime({ ...options, dla: bound.dla, dlaPath: bound.dlaPath, sourceIdentity: bound.sourceIdentity });
  }

  test('materializeR1 copies all physical events with rowid, evidence, exclusions and sets epoch', () => {
    populateSyntheticDla(dlaDb);

    const steps = [];
    const r1 = new Database(':memory:');

    const result = materializeFixture({
      dla: dlaDb,
      r1Path: r1,
      Database,
      fs,
      now: () => 5000,
      step: (s) => steps.push(s)
    });

    expect(result.success).toBe(true);
    expect(result.newRows).toBeGreaterThan(0);
    expect(result.epoch.phase).toBe('materialized');

    expect(steps).toContain('r1-handle-resolved');
    expect(steps).toContain('epoch-materialized');
    expect(steps).toContain('revisions-copied');
    expect(steps).toContain('topology-copied');
    expect(steps).toContain('events-copied');
    expect(steps).toContain('exclusions-copied');
    expect(steps).toContain('logical-copied');
    expect(steps).toContain('materialization-audited');

    // 1. Verify all physical events copied with original rowid
    const r1Events = r1.prepare('SELECT rowid, producer_id, generation_id, sequence, payload_hash FROM sensor_events ORDER BY rowid').all();
    expect(r1Events).toHaveLength(15);
    expect(r1Events[0].rowid).toBe(1001);
    expect(r1Events[9].rowid).toBe(1010);
    expect(r1Events[10].rowid).toBe(2001);

    // 2. Verify sensor_recovery_event_exclusions populated from premap exclusions
    const exclusions = r1.prepare('SELECT * FROM sensor_recovery_event_exclusions ORDER BY producer_id, sequence').all();
    expect(exclusions).toHaveLength(3);
    expect(exclusions[0].producer_id).toBe('p1');
    expect(exclusions[0].sequence).toBe(1);
    expect(exclusions[1].producer_id).toBe('p1');
    expect(exclusions[1].sequence).toBe(2);
    expect(exclusions[2].producer_id).toBe('p2');
    expect(exclusions[2].sequence).toBe(3);

    // 3. Verify canonical view anti-joins sensor_recovery_event_exclusions
    // Total physical events: 15. Premap excluded: 3. Canonical events: 12.
    const canonicalEvents = r1.prepare('SELECT event_rowid, * FROM sensor_canonical_events').all();
    expect(canonicalEvents).toHaveLength(12);
    // Excluded sequences (p1, gen-1, 1), (p1, gen-1, 2), (p2, gen-2, 3) must NOT appear in canonical view
    const p1Gen1Seqs = canonicalEvents.filter(e => e.producer_id === 'p1').map(e => e.sequence);
    expect(p1Gen1Seqs).not.toContain(1);
    expect(p1Gen1Seqs).not.toContain(2);
    expect(p1Gen1Seqs).toContain(3);
    expect(p1Gen1Seqs).toContain(4); // gap_marker event is in canonical if not excluded

    const p2Gen2Seqs = canonicalEvents.filter(e => e.producer_id === 'p2').map(e => e.sequence);
    expect(p2Gen2Seqs).not.toContain(3);
    expect(p2Gen2Seqs).toContain(1);
    expect(p2Gen2Seqs).toContain(2);

    // 4. Verify credential tables in R1 remain strictly empty
    expect(r1.prepare('SELECT count(*) c FROM sensor_node_credentials').get().c).toBe(0);
    expect(r1.prepare('SELECT count(*) c FROM sensor_credential_terrariums').get().c).toBe(0);
    expect(r1.prepare('SELECT count(*) c FROM sensor_credential_nonces').get().c).toBe(0);
    expect(r1.prepare('SELECT count(*) c FROM sensor_credential_proofs').get().c).toBe(0);

    // 5. Idempotent rematerialization: second run with same DLA produces 0 new rows
    const remat = materializeFixture({
      dla: dlaDb,
      r1Path: r1,
      Database,
      fs
    });
    expect(remat.success).toBe(true);
    expect(remat.newRows).toBe(0);
  });

  test('materializeR1 works with target handle and file path targets', () => {
    populateSyntheticDla(dlaDb);

    const r1FilePath = path.join(tmpDir, 'r1-file.db');

    // Test with string r1Path on disk
    const res1 = materializeFixture({
      dla: dlaDb,
      r1Path: r1FilePath,
      Database,
      fs
    });
    expect(res1.success).toBe(true);
    res1.r1.close();

    // Test with target handle object { target: { dbPath } }
    const res2 = materializeFixture({
      dla: dlaDb,
      target: { dbPath: r1FilePath },
      Database,
      fs
    });
    expect(res2.success).toBe(true);
    expect(res2.newRows).toBe(0);
    res2.r1.close();
  });

  test('materializeR1 works with :memory: string r1Path', () => {
    populateSyntheticDla(dlaDb);

    const res = materializeFixture({
      dla: dlaDb,
      r1Path: ':memory:',
      Database,
      fs
    });
    expect(res.success).toBe(true);
    expect(res.r1.pragma('application_id', { simple: true })).toBe(RECOVERY_R1_APPLICATION_ID);
    expect(res.r1.pragma('user_version', { simple: true })).toBe(RECOVERY_R1_USER_VERSION);
    res.r1.close();
  });

  test('materializeR1 fails closed on invalid parameters', () => {
    expect(() => materializeFixture({ dla: null })).toThrow(/Valid DLA database handle must be provided/);
    expect(() => materializeFixture({ dla: dlaDb, r1Path: null })).toThrow(/Valid r1Path or target handle must be provided/);
    expect(() => materializeFixture({ dla: dlaDb, r1Path: '/tmp/db', Database: null })).toThrow(/Database constructor must be provided/);
  });

  test('materializeR1 fails closed if epoch is not materialized', () => {
    populateSyntheticDla(dlaDb);
    const r1 = new Database(':memory:');
    materializeFixture({ dla: dlaDb, r1Path: r1, Database, fs });

    // Transition epoch to prepared
    transitionRecoveryEpoch(r1, 'prepared');

    // Attempting rematerialization when not in 'materialized' phase must fail
    expect(() => materializeFixture({ dla: dlaDb, r1Path: r1, Database, fs })).toThrow(
      /Cannot materialize R1 while recovery epoch phase is 'prepared'/
    );
  });

  test('materializeR1 fails closed on revision payload hash mismatch', () => {
    populateSyntheticDla(dlaDb);

    // Corrupt a config revision hash with valid 64-char string that doesn't match payload
    const mismatchedHash = '9'.repeat(64);
    dlaDb.pragma('foreign_keys = OFF');
    dlaDb.exec('DROP TRIGGER IF EXISTS sensor_config_revisions_append_only_update');
    dlaDb.prepare('UPDATE sensor_config_revisions SET payload_hash = ?').run(mismatchedHash);
    dlaDb.exec(DLA_TRIGGER_STATEMENTS.sensor_config_revisions_append_only_update);
    dlaDb.pragma('foreign_keys = ON');

    expect(() => materializeFixture({ dla: dlaDb, r1Path: ':memory:', Database, fs })).toThrow(
      /payload_hash mismatch/
    );

    // Now corrupt a calibration revision hash
    dlaDb.close();
    dlaDb = new Database(':memory:');
    createDlaSchema(dlaDb);
    populateSyntheticDla(dlaDb);
    dlaDb.pragma('foreign_keys = OFF');
    dlaDb.exec('DROP TRIGGER IF EXISTS sensor_calibration_revisions_append_only_update');
    dlaDb.prepare('UPDATE sensor_calibration_revisions SET payload_hash = ?').run(mismatchedHash);
    dlaDb.exec(DLA_TRIGGER_STATEMENTS.sensor_calibration_revisions_append_only_update);
    dlaDb.pragma('foreign_keys = ON');

    expect(() => materializeFixture({ dla: dlaDb, r1Path: ':memory:', Database, fs })).toThrow(
      /payload_hash mismatch/
    );
  });

  test('materializeR1 fails closed on invalid premap exclusion identity', () => {
    populateSyntheticDla(dlaDb);
    const h1 = sha256Hex('event-gen1-1');

    // 1. Bad event_type in premap exclusions
    dlaDb.pragma('foreign_keys = OFF');
    dlaDb.exec('DROP TRIGGER IF EXISTS sensor_migration_premap_exclusions_append_only_update');
    dlaDb.exec('DROP TABLE sensor_migration_premap_exclusions');
    dlaDb.exec('CREATE TABLE sensor_migration_premap_exclusions (producer_id TEXT, generation_id TEXT, sequence INT, payload_hash TEXT, event_type TEXT)');
    dlaDb.prepare('INSERT INTO sensor_migration_premap_exclusions VALUES (?, ?, ?, ?, ?)').run('p1', 'gen-1', 1, h1, 'gap_marker');
    dlaDb.pragma('foreign_keys = ON');

    expect(() => materializeFixture({ dla: dlaDb, r1Path: ':memory:', Database, fs })).toThrow(
      /sensor_migration_premap_exclusions definition does not match code-owned SQL/
    );

    // 2. Bad sequence in premap exclusions (> 62)
    dlaDb.prepare('DELETE FROM sensor_migration_premap_exclusions').run();
    dlaDb.prepare('INSERT INTO sensor_migration_premap_exclusions VALUES (?, ?, ?, ?, ?)').run('p1', 'gen-1', 75, h1, 'reading');

    expect(() => materializeFixture({ dla: dlaDb, r1Path: ':memory:', Database, fs })).toThrow(
      /sensor_migration_premap_exclusions definition does not match code-owned SQL/
    );
  });

  test('auditPostMaterialization fails closed if credentials exist or integrity check fails', () => {
    populateSyntheticDla(dlaDb);
    const r1 = new Database(':memory:');

    // Create R1, but inject a credential before materializer audit
    expect(() => {
      materializeFixture({
        dla: dlaDb,
        r1Path: r1,
        Database,
        fs,
        step: (s, handle) => {
          if (s === 'logical-copied') {
            handle.pragma('foreign_keys = OFF');
            handle.prepare('INSERT INTO sensor_node_credentials VALUES (?, ?, ?, ?, ?)').run('cred-x', 'node-1', 'active', 100, null);
            handle.pragma('foreign_keys = ON');
          }
        }
      });
    }).toThrow(/sensor_node_credentials must remain empty after materialization/);

    // Expect materialization with credential already present on a fresh target to throw audit error
    const r1Bad = new Database(':memory:');
    r1Bad.pragma('foreign_keys = OFF');
    const { createRecoveryRuntimeSchema } = require('../lib/sensor-recovery-runtime/schema');
    createRecoveryRuntimeSchema(r1Bad);
    r1Bad.prepare('INSERT INTO sensor_node_credentials VALUES (?, ?, ?, ?, ?)').run('cred-x', 'node-1', 'active', 100, null);
    r1Bad.pragma('foreign_keys = ON');

    expect(() => materializeFixture({
      dla: dlaDb,
      r1Path: r1Bad,
      Database,
      fs
    })).toThrow(/sensor_node_credentials must remain empty after materialization/);
  });
});
