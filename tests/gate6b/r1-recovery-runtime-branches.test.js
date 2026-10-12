'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');

const { createSensorRecoveryReadinessMiddleware } = require('../../lib/sensor-recovery-runtime');
const { findMaxArchivedFence } = require('../../lib/sensor-recovery-runtime/stage');
const {
  prepareRecovery: prepareRuntime,
  intakeAttestation,
  stageRecovery,
  activateRecovery,
  admitRecoveryReplay,
  consumeRecoveryReplayNonce,
  markReady,
  recoveryReadiness,
  recoveryTailReport,
  openSensorRecoveryRuntime,
  materializeR1,
  createRecoveryRuntimeSchema
} = require('../../lib/sensor-recovery-runtime');
const { createDlaSchema } = require('../../lib/sensor-authority-dla/schema');
const { createBoundDlaFixture } = require('../helpers/bw07-two-server-dla');
const {
  canonicalRecoveryArtifact,
  recoverySwitchDigests
} = require('../../lib/sensor-recovery-canonical-artifacts');
const {
  signRecoveryEnvelope
} = require('../../lib/sensor-recovery-canonical-transport');
const {
  loadSecretKey,
  verifyAttestationAgainstR1Maps
} = require('../../lib/sensor-recovery-runtime/attest');
const { recordTailSeals, storedEnvelopeText } = require('../../lib/sensor-recovery-runtime/activate');
const { hashSensorPayload } = require('../../lib/sensor-authority-canonical');
const { resolveProducerIdForScope, buildNewPointerForScope } = require('../../lib/sensor-recovery-runtime/stage');
const { recoveryReadiness: readinessFn } = require('../../lib/sensor-recovery-runtime/readiness');
const { resolveHistoricalSeal } = require('../../lib/sensor-recovery-runtime/seals');
const { signSignedRequest, RECOVERY_REPLAY_PATH } = require('../../lib/sensor-authority-auth');
const {
  committedThroughSequenceForBatch,
  resolveReplayRequestBytes,
  ingestReplayEvents,
  assertNoConflictingReplayIdentity,
  assertReplayReceiptBinding,
  assertRequestArtifactBindings,
  validateReplayRequestEnvelope,
  verifySignedReplayRequest
} = require('../../lib/sensor-recovery-runtime/replay');

function sha256Hex(data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  return crypto.createHash('sha256').update(buf).digest('hex');
}

const CFG_PAYLOAD = '{"channel":0,"terrarium":"terra-1","label":"temp"}';
const CAL_PAYLOAD = '{"temp_offset_c":0,"humidity_offset_pct":0}';
const CFG_REV = { id: 'cfg-1', sha256: sha256Hex(CFG_PAYLOAD), payload_hex: Buffer.from(CFG_PAYLOAD, 'utf8').toString('hex') };
const CAL_REV = { id: 'cal-1', sha256: sha256Hex(CAL_PAYLOAD), payload_hex: Buffer.from(CAL_PAYLOAD, 'utf8').toString('hex') };

function makeScope() {
  return { terrarium_id: 'terra-1', label: 'temp', max_archived_fence: 7, config_revision: CFG_REV, calibration_revision: CAL_REV };
}

function ownerInputDoc() {
  return {
    contract_version: 'bw07-recovery-owner-input-v1',
    recovery_id: sourceIdentity ? sourceIdentity.recoveryId : 'a'.repeat(32),
    recovery_root_id: '11111111-1111-4111-8111-111111111111',
    installation_id: '22222222-2222-4222-8222-222222222222',
    archive_sha256: sourceIdentity ? sourceIdentity.archiveSha256 : 'a'.repeat(64),
    dla_root_sha256: sourceIdentity ? sourceIdentity.dlaRootSha256 : 'b'.repeat(64),
    endpoint: 'https://recovery.invalid',
    nodes: [{
      node_id: 'node-1',
      fresh_credential_id: 'cred-fresh-1',
      operation_id: '33333333-3333-4333-8333-333333333333',
      scopes: [makeScope()]
    }]
  };
}

let sourceIdentity = null;
let currentDla = null;

function prepareRecovery(options = {}) {
  return prepareRuntime({ ...options, dla: options.dla || currentDla });
}

function tempDir() {
  let d;
  try {
    d = fs.mkdtempSync(path.join(os.tmpdir(), 'r1-branch-'));
    fs.chmodSync(d, 0o700);
    return d;
  } catch (error) {
    if (d) fs.rmSync(d, { recursive: true, force: true });
    throw error;
  }
}

describe('gate6b R1 recovery runtime branch and guard coverage', () => {
  let dir;
  let authDir;
  let boundDlas;

  beforeEach(() => {
    sourceIdentity = null;
    currentDla = null;
    boundDlas = [];
    dir = null;
    authDir = null;
    dir = tempDir();
    authDir = path.join(dir, 'auth');
    fs.mkdirSync(authDir, { mode: 0o700 });
  });

  afterEach(() => {
    for (const bound of boundDlas) bound.close();
    currentDla = null;
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    dir = null;
    authDir = null;
    boundDlas = [];
  });

  test('temporary fixture allocation uses the configured system tmpdir privately', () => {
    const allocated = tempDir();
    try {
      expect(path.dirname(allocated)).toBe(os.tmpdir());
      expect(fs.statSync(allocated).mode & 0o777).toBe(0o700);
    } finally {
      if (fs.existsSync(allocated)) fs.rmSync(allocated, { recursive: true, force: true });
    }
  });

  function materializeTestDla(db) {
    const dla = new Database(':memory:');
    createDlaSchema(dla);
    dla.prepare('INSERT INTO sensor_producers VALUES (?,?,?,?,?)').run('p1', 'node-1', 'terra-1', 'temp', 1);
    dla.prepare('INSERT INTO sensor_config_revisions VALUES (?,?,?,?,?,?)').run('cfg-1', 'terra-1', 'temp', CFG_PAYLOAD, CFG_REV.sha256, 1);
    dla.prepare('INSERT INTO sensor_calibration_revisions VALUES (?,?,?,?,?,?)').run('cal-1', 'terra-1', 'temp', CAL_PAYLOAD, CAL_REV.sha256, 1);
    dla.prepare('INSERT INTO sensor_generations VALUES (?,?,?,?,?,?,?,?)').run('p1', 'gen-1', 'terra-1', 'temp', 7, 'active', 'capture', 1);
    dla.prepare('INSERT INTO sensor_generation_revisions VALUES (?,?,?,?,?)').run('p1', 'gen-1', 'cfg-1', 'cal-1', 1);
    const bound = createBoundDlaFixture(dla, dir);
    boundDlas.push(bound);
    sourceIdentity = bound.sourceIdentity;
    currentDla = bound.dla;
    materializeR1({ dla: bound.dla, dlaPath: bound.dlaPath, sourceIdentity: bound.sourceIdentity, target: db, Database, fs });
    dla.close();
  }

  test('prepareRecovery guard branches: missing r1, wrong epoch, insecure authDir variants', () => {
    expect(() => prepareRecovery()).toThrow(/Database handle must be provided to prepareRecovery/);
    expect(() => prepareRecovery({})).toThrow(/Database handle must be provided to prepareRecovery/);

    const db = new Database(':memory:');
    createRecoveryRuntimeSchema(db);
    // Wrong epoch: uninitialized.
    expect(() => prepareRecovery({ r1: db, ownerInput: ownerInputDoc(), authDir })).toThrow(/must be 'materialized'/);

    // Initialize to materialized, then exercise authDir guards.
    db.prepare('INSERT INTO sensor_recovery_epoch (epoch_id, phase, updated_at_ms) VALUES (1, ?, ?)').run('materialized', 100);
    expect(() => prepareRecovery({ r1: db, ownerInput: ownerInputDoc(), authDir: 123 })).toThrow(/authDir must be provided as a string/);
    expect(() => prepareRecovery({ r1: db, ownerInput: ownerInputDoc(), authDir: path.join(dir, 'does-not-exist') })).toThrow(/authDir inaccessible/);

    // A non-0700 directory is refused.
    const looseDir = path.join(dir, 'loose');
    fs.mkdirSync(looseDir, { mode: 0o755 });
    expect(() => prepareRecovery({ r1: db, ownerInput: ownerInputDoc(), authDir: looseDir })).toThrow(/private 0700 permissions/);

    // A symlink masquerading as the auth dir is refused.
    const linkDir = path.join(dir, 'auth-link');
    fs.symlinkSync(authDir, linkDir);
    expect(() => prepareRecovery({ r1: db, ownerInput: ownerInputDoc(), authDir: linkDir })).toThrow(/must be a real directory, not a symlink/);

    db.close();
  });

  test('prepareRecovery rewrites an existing key file idempotently (EEXIST branch)', () => {
    const db = new Database(':memory:');
    createRecoveryRuntimeSchema(db);
    db.prepare('INSERT INTO sensor_recovery_epoch (epoch_id, phase, updated_at_ms) VALUES (1, ?, ?)').run('materialized', 100);
    materializeTestDla(db);
    const key = crypto.randomBytes(32);
    // Pre-create the exact private key to exercise safe idempotent EEXIST verification.
    fs.writeFileSync(path.join(authDir, 'cred-fresh-1.key'), key, { mode: 0o600 });
    const out = prepareRecovery({ r1: db, ownerInput: ownerInputDoc(), authDir, fs, randomBytes: () => key });
    expect(out.epoch.phase).toBe('prepared');
    expect(fs.readFileSync(path.join(authDir, 'cred-fresh-1.key'))).toEqual(key);
    db.close();
  });

  test('prepareRecovery rejects wrong auth-directory ownership and non-EEXIST key writes', () => {
    const db = new Database(':memory:');
    createRecoveryRuntimeSchema(db);
    db.prepare('INSERT INTO sensor_recovery_epoch (epoch_id, phase, updated_at_ms) VALUES (1, ?, ?)').run('materialized', 100);
    materializeTestDla(db);
    const wrongUidFs = {
      ...fs,
      lstatSync: (target) => {
        const stat = fs.lstatSync(target);
        if (stat.isDirectory()) {
          const clone = Object.create(Object.getPrototypeOf(stat));
          Object.assign(clone, stat);
          clone.uid = stat.uid + 1;
          return clone;
        }
        return stat;
      }
    };
    expect(() => prepareRecovery({ r1: db, ownerInput: ownerInputDoc(), authDir, fs: wrongUidFs }))
      .toThrow(/owned by current user/);

    const failedWriteFs = {
      ...fs,
      writeFileSync: () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); }
    };
    expect(() => prepareRecovery({ r1: db, ownerInput: ownerInputDoc(), authDir, fs: failedWriteFs }))
      .toThrow(/Failed to write key file/);
    db.close();
  });

  test('prepareRecovery fails closed when an existing credential key cannot be inspected or read', () => {
    const db = new Database(':memory:');
    createRecoveryRuntimeSchema(db);
    db.prepare('INSERT INTO sensor_recovery_epoch (epoch_id, phase, updated_at_ms) VALUES (1, ?, ?)').run('materialized', 100);
    materializeTestDla(db);
    const keyPath = path.join(authDir, 'cred-fresh-1.key');
    const inaccessibleLstat = {
      ...fs,
      writeFileSync: () => { throw Object.assign(new Error('already exists'), { code: 'EEXIST' }); },
      lstatSync: target => {
        if (target === keyPath) throw Object.assign(new Error('lstat denied'), { code: 'EACCES' });
        return fs.lstatSync(target);
      }
    };
    expect(() => prepareRecovery({ r1: db, ownerInput: ownerInputDoc(), authDir, fs: inaccessibleLstat }))
      .toThrow(/Existing key file is not a fresh private secret: lstat denied/);

    fs.writeFileSync(keyPath, Buffer.alloc(32, 7), { mode: 0o600 });
    const unreadableKey = {
      ...fs,
      writeFileSync: () => { throw Object.assign(new Error('already exists'), { code: 'EEXIST' }); },
      readFileSync: target => {
        if (typeof target === 'number' || target === keyPath) throw Object.assign(new Error('read denied'), { code: 'EACCES' });
        return fs.readFileSync(target);
      }
    };
    expect(() => prepareRecovery({ r1: db, ownerInput: ownerInputDoc(), authDir, fs: unreadableKey }))
      .toThrow(/Existing key file is not a fresh private secret: read denied/);
    fs.unlinkSync(keyPath);
    db.close();
  });

  test('prepareRecovery refuses divergent, symlinked, and hard-linked pre-existing key files', () => {
    const makeDb = () => {
      const db = new Database(':memory:');
      createRecoveryRuntimeSchema(db);
      db.prepare('INSERT INTO sensor_recovery_epoch (epoch_id, phase, updated_at_ms) VALUES (1, ?, ?)').run('materialized', 100);
      materializeTestDla(db);
      return db;
    };
    const candidate = crypto.randomBytes(32);

    const divergentDb = makeDb();
    const divergentPath = path.join(authDir, 'cred-fresh-1.key');
    fs.writeFileSync(divergentPath, crypto.randomBytes(32), { mode: 0o600 });
    expect(() => prepareRecovery({ r1: divergentDb, ownerInput: ownerInputDoc(), authDir, fs, randomBytes: () => candidate }))
      .toThrow(/Existing key file differs from the candidate; refusing to overwrite/);
    expect(fs.readFileSync(divergentPath)).not.toEqual(candidate);
    divergentDb.close();
    fs.unlinkSync(divergentPath);

    const symlinkDb = makeDb();
    const targetPath = path.join(dir, 'outside-key');
    const symlinkPath = path.join(authDir, 'cred-fresh-1.key');
    fs.writeFileSync(targetPath, Buffer.alloc(32), { mode: 0o600 });
    fs.symlinkSync(targetPath, symlinkPath);
    expect(() => prepareRecovery({ r1: symlinkDb, ownerInput: ownerInputDoc(), authDir, fs, randomBytes: () => candidate }))
      .toThrow(/Existing key file is not a fresh private secret/);
    expect(fs.readFileSync(targetPath)).toEqual(Buffer.alloc(32));
    symlinkDb.close();
    fs.unlinkSync(symlinkPath);

    const hardlinkDb = makeDb();
    fs.writeFileSync(symlinkPath, candidate, { mode: 0o600 });
    const aliasPath = path.join(dir, 'hardlink-alias');
    fs.linkSync(symlinkPath, aliasPath);
    expect(() => prepareRecovery({ r1: hardlinkDb, ownerInput: ownerInputDoc(), authDir, fs, randomBytes: () => candidate }))
      .toThrow(/Existing key file is not a fresh private secret/);
    hardlinkDb.close();
    fs.unlinkSync(aliasPath);
    fs.unlinkSync(symlinkPath);
  });

  test('loadSecretKey rejects a missing and a wrong-length key file', () => {
    expect(() => loadSecretKey(authDir, 'absent-cred', fs)).toThrow(/Key file inaccessible/);
    fs.writeFileSync(path.join(authDir, 'short.key'), Buffer.alloc(5), { mode: 0o600 });
    expect(() => loadSecretKey(authDir, 'short', fs)).toThrow(/must be exactly 32 bytes/);
  });

  test('verifyAttestationAgainstR1Maps rejects an active pointer absent from R1', () => {
    const db = new Database(':memory:');
    createRecoveryRuntimeSchema(db);
    expect(() => verifyAttestationAgainstR1Maps(db, {
      historical_seals: [],
      active_assignments: [{ pointer: { producer_id: 'missing', generation_id: 'missing-gen' } }]
    })).toThrow(/not owned by the attesting node/);
    db.close();
  });

  test('intakeAttestation guard branches: missing r1 and wrong epoch', () => {
    expect(() => intakeAttestation()).toThrow(/Database handle must be provided to intakeAttestation/);
    expect(() => intakeAttestation({})).toThrow(/Database handle must be provided to intakeAttestation/);
    const db = new Database(':memory:');
    createRecoveryRuntimeSchema(db);
    expect(() => intakeAttestation({ r1: db, authDir, attestationEnvelope: { artifact: '{}', signature: 'x' } })).toThrow(/must be 'prepared' or 'staged'/);
    db.prepare('INSERT INTO sensor_recovery_epoch (epoch_id, phase, updated_at_ms) VALUES (1, ?, ?)').run('materialized', 100);
    expect(() => intakeAttestation({ r1: db, authDir, attestationEnvelope: { artifact: '{}', signature: 'x' } }))
      .toThrow(/epoch phase 'materialized'/);
    db.close();
  });

  test('stageRecovery guard branches: missing r1, wrong epoch, no nodes, and missing key', () => {
    expect(() => stageRecovery()).toThrow(/Database handle must be provided to stageRecovery/);
    expect(() => stageRecovery({})).toThrow(/Database handle must be provided to stageRecovery/);
    const db = new Database(':memory:');
    createRecoveryRuntimeSchema(db);
    expect(() => stageRecovery({ r1: db, authDir })).toThrow(/must be 'prepared'/);
    db.prepare('INSERT INTO sensor_recovery_epoch (epoch_id, phase, updated_at_ms) VALUES (1, ?, ?)').run('materialized', 100);
    expect(() => stageRecovery({ r1: db, authDir })).toThrow(/must be 'prepared'/);

    db.prepare("UPDATE sensor_recovery_epoch SET phase = 'prepared' WHERE epoch_id = 1").run();
    // No nodes registered.
    expect(() => stageRecovery({ r1: db, authDir })).toThrow(/No recovery nodes registered to stage/);
    db.close();
  });

  test('stageRecovery accepts direct artifact inputs and literal timestamps', () => {
    const db = new Database(':memory:');
    createRecoveryRuntimeSchema(db);
    db.prepare('INSERT INTO sensor_recovery_epoch (epoch_id, phase, updated_at_ms) VALUES (1, ?, ?)').run('materialized', 100);
    materializeTestDla(db);
    const key = crypto.randomBytes(32);
    const prepared = prepareRecovery({ r1: db, ownerInput: ownerInputDoc(), authDir, fs, randomBytes: () => key, now: 100 });
    const pair = prepared.pairArtifacts['node-1'];

    // Missing node-specific entries take the fail-closed null-input branches before a valid direct
    // artifact input is accepted below.
    expect(() => stageRecovery({ r1: db, authDir, pairArtifacts: {}, attestations: {}, fs }))
      .toThrow(/prerequisite is missing/);

    const pointer = {
      terrarium_id: 'terra-1', label: 'temp', producer_id: 'p1', generation_id: 'gen-1', fence: 7,
      config_revision: CFG_REV, calibration_revision: CAL_REV
    };
    const attestation = canonicalRecoveryArtifact({
      contract_version: 'bw07-recovery-attestation-v1',
      recovery_id: pair.value.recovery_id, recovery_root_id: pair.value.recovery_root_id,
      installation_id: pair.value.installation_id, archive_sha256: pair.value.archive_sha256,
      dla_root_sha256: pair.value.dla_root_sha256, owner_input_sha256: pair.value.owner_input_sha256,
      endpoint: pair.value.endpoint, node_id: pair.value.node_id,
      fresh_credential_id: pair.value.fresh_credential_id, operation_id: pair.value.operation_id,
      state: 'attested', nonce: 'a'.repeat(64), pair_sha256: pair.sha256, challenge_nonce: pair.value.nonce,
      active_assignments: [{ pointer, counter_at_attestation: 0 }], historical_seals: [],
      max_known_fences: [{ terrarium_id: 'terra-1', label: 'temp', max_known_fence: 7 }],
      local_sample_high_water: 0
    });
    const attestationEnvelope = signRecoveryEnvelope({ artifact: attestation, signingCredentialId: 'cred-fresh-1', secretKey: key });
    intakeAttestation({ r1: db, dla: currentDla, authDir, pairArtifact: pair,
      attestationEnvelope, fs, now: 101 });
    const staged = stageRecovery({ r1: db, authDir, pairArtifacts: pair, attestations: attestationEnvelope.value, fs, now: 1000 });
    expect(staged.epoch.phase).toBe('staged');
    expect(staged.authorizations['node-1'].value.new_assignments[0].fence).toBe(8);
    db.close();
  });

  test('activateRecovery guard branches: missing r1, wrong epoch, no nodes', () => {
    expect(() => activateRecovery({})).toThrow(/Database handle must be provided to activateRecovery/);
    expect(() => activateRecovery()).toThrow(/Database handle must be provided to activateRecovery/);
    const db = new Database(':memory:');
    createRecoveryRuntimeSchema(db);
    expect(() => activateRecovery({ r1: db, authDir })).toThrow(/must be 'staged' or 'activated'/);
    db.prepare('INSERT INTO sensor_recovery_epoch (epoch_id, phase, updated_at_ms) VALUES (1, ?, ?)').run('materialized', 99);
    expect(() => activateRecovery({ r1: db, authDir })).toThrow(/must be 'staged' or 'activated'/);
    db.close();

    const emptyStage = new Database(':memory:');
    createRecoveryRuntimeSchema(emptyStage);
    emptyStage.prepare('INSERT INTO sensor_recovery_epoch (epoch_id, phase, updated_at_ms) VALUES (1, ?, ?)').run('staged', 100);
    expect(() => activateRecovery({ r1: emptyStage, authDir })).toThrow(/No recovery nodes registered to activate/);
    emptyStage.close();
  });

  test('recoveryReadiness reports uninitialized and non-ready phases', () => {
    const db = new Database(':memory:');
    createRecoveryRuntimeSchema(db);
    expect(readinessFn(db).phase).toBe('uninitialized');
    expect(readinessFn(db).status).toBe(503);
    db.prepare('INSERT INTO sensor_recovery_epoch (epoch_id, phase, updated_at_ms) VALUES (1, ?, ?)').run('staged', 100);
    expect(readinessFn(db).ready).toBe(false);
    expect(readinessFn(db).phase).toBe('staged');
    const unavailable = responseDouble();
    const noHandle = createSensorRecoveryReadinessMiddleware({ enabled: true, r1: {} });
    noHandle({}, unavailable, () => { throw new Error('must not pass without a database handle'); });
    expect(unavailable.statusCode).toBe(503);
    createSensorRecoveryReadinessMiddleware()({}, responseDouble(), () => { throw new Error('disabled middleware passed'); });
    db.close();
  });

  test('recoveryTailReport handles a missing tail-seal table and resolveHistoricalSeal valueOf', () => {
    const bare = new Database(':memory:');
    expect(recoveryTailReport(bare).complete).toBe(false);
    expect(recoveryTailReport(bare).seals.length).toBe(0);
    bare.close();

    const db = new Database(':memory:');
    createRecoveryRuntimeSchema(db);
    db.pragma('foreign_keys = OFF');
    db.exec('DROP TRIGGER IF EXISTS sensor_assignment_watermark_lineage_guard');
    db.prepare('INSERT INTO sensor_activation_old_watermarks VALUES (?, ?, ?, ?)').run('act-1', 'p1', 'gen-1', 42);
    const seal = resolveHistoricalSeal(db, { producer_id: 'p1', generation_id: 'gen-1' });
    expect(seal.valueOf()).toBe(42);
    expect(seal.source).toBe('sensor_activation_old_watermarks');
    // A bare DB with no watermark tables fails closed.
    expect(() => resolveHistoricalSeal(new Database(':memory:'), { producer_id: 'p1', generation_id: 'gen-1' })).toThrow(/Historical seal not found/);
    db.close();
  });

  test('committedThroughSequenceForBatch covers gap range ends and event sequences', () => {
    expect(committedThroughSequenceForBatch({ cursor_after: 5 }, { events: [{ sequence: 3, range_end: 9 }] })).toBe(9);
    expect(committedThroughSequenceForBatch({ cursor_after: 5 }, { events: [{ sequence: 7 }] })).toBe(7);
    expect(committedThroughSequenceForBatch({ cursor_after: 5 }, { events: [] })).toBe(5);
  });

  test('resolveReplayRequestBytes resolves buffers, strings, .bytes, .text and bare objects', () => {
    const buf = Buffer.from('A');
    expect(resolveReplayRequestBytes(buf)).toEqual(buf);
    expect(resolveReplayRequestBytes('B')).toEqual(Buffer.from('B', 'utf8'));
    expect(resolveReplayRequestBytes({ bytes: buf })).toEqual(buf);
    expect(resolveReplayRequestBytes({ text: 'C' })).toEqual(Buffer.from('C', 'utf8'));
    expect(resolveReplayRequestBytes({ x: 1 })).toEqual(Buffer.from('{"x":1}', 'utf8'));
    expect(resolveReplayRequestBytes(null)).toEqual(Buffer.from('null', 'utf8'));
    expect(() => verifySignedReplayRequest({}, 'not exact bytes', null, Buffer.alloc(32), () => 1000))
      .toThrow(/Exact signed replay request bytes and headers are required/);
    expect(() => verifySignedReplayRequest({}, Buffer.from('exact bytes'), null, Buffer.alloc(32), () => 1000))
      .toThrow(/Exact signed replay request bytes and headers are required/);
    expect(() => assertRequestArtifactBindings(
      { fresh_credential_id: 'new', node_id: 'node-1', nonce: 'a'.repeat(64), sent_at_ms: 1000 },
      { credential_id: 'old', node_id: 'node-1', nonce: 'a'.repeat(64), timestamp: '1' }
    )).toThrow(/does not match the replay artifact/);
  });

  test('assertNoConflictingReplayIdentity returns false for a new identity', () => {
    const db = new Database(':memory:');
    createRecoveryRuntimeSchema(db);
    expect(assertNoConflictingReplayIdentity(db, 'p1', 'gen-1', { sequence: 1, payload_hash: 'a'.repeat(64) })).toBe(false);
    db.prepare('INSERT INTO sensor_producers VALUES (?, ?, ?, ?, ?)').run('p1', 'node-1', 'terra-1', 'temp', 100);
    db.prepare('INSERT INTO sensor_config_revisions VALUES (?, ?, ?, ?, ?, ?)').run('cfg-1', 'terra-1', 'temp', CFG_PAYLOAD, CFG_REV.sha256, 100);
    db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?, ?, ?, ?, ?, ?)').run('cal-1', 'terra-1', 'temp', CAL_PAYLOAD, CAL_REV.sha256, 100);
    db.prepare('INSERT INTO sensor_generations VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('p1', 'gen-1', 'terra-1', 'temp', 1, 'active', 'capture', 100);
    db.prepare('INSERT INTO sensor_events (producer_id, generation_id, sequence, payload_hash, event_type, terrarium_id, label, config_revision_id, calibration_revision_id, observed_at_utc, original_timestamp, source_timezone, received_at_utc, raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('p1', 'gen-1', 1, 'a'.repeat(64), 'reading', 'terra-1', 'temp', 'cfg-1', 'cal-1', 'x', 'x', 'UTC', 'x', 20, 'C', 20, 'C', null, null);
    expect(assertNoConflictingReplayIdentity(db, 'p1', 'gen-1', { sequence: 1, payload_hash: 'a'.repeat(64) })).toBe(true);
    expect(() => assertNoConflictingReplayIdentity(db, 'p1', 'gen-1', { sequence: 1 })).toThrow(/conflicts with an existing physical identity/);
    db.close();
  });

  test('gap dedup requires the stored marker to match the attested interval and reason', () => {
    const db = new Database(':memory:');
    createRecoveryRuntimeSchema(db);
    db.prepare('INSERT INTO sensor_producers VALUES (?, ?, ?, ?, ?)').run('p1', 'node-1', 'terra-1', 'temp', 100);
    db.prepare('INSERT INTO sensor_config_revisions VALUES (?, ?, ?, ?, ?, ?)').run('cfg-1', 'terra-1', 'temp', CFG_PAYLOAD, CFG_REV.sha256, 100);
    db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?, ?, ?, ?, ?, ?)').run('cal-1', 'terra-1', 'temp', CAL_PAYLOAD, CAL_REV.sha256, 100);
    db.prepare('INSERT INTO sensor_generations VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('p1', 'gen-gap', 'terra-1', 'temp', 1, 'retired', 'capture', 100);
    db.prepare('INSERT INTO sensor_generation_revisions VALUES (?, ?, ?, ?, ?)').run('p1', 'gen-gap', 'cfg-1', 'cal-1', 100);
    db.prepare('INSERT INTO sensor_events (producer_id, generation_id, sequence, payload_hash, event_type, terrarium_id, label, config_revision_id, calibration_revision_id, observed_at_utc, original_timestamp, source_timezone, received_at_utc, raw_value, raw_unit, calibrated_value, calibrated_unit, heater_state, heater_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('p1', 'gen-gap', 1, 'a'.repeat(64), 'gap_marker', 'terra-1', 'temp', 'cfg-1', 'cal-1', 'x', 'x', 'UTC', 'x', null, null, null, null, null, null);
    const event = { sequence: 1, event_type: 'gap_marker', payload_hash: 'a'.repeat(64), rangeEnd: 4, gap_range_end: 4, gap_reason: 'reviewed_v1' };
    expect(() => assertNoConflictingReplayIdentity(db, 'p1', 'gen-gap', event)).toThrow(/stored gap interval/);
    db.prepare('INSERT INTO sensor_gap_markers VALUES (?, ?, ?, ?, ?)').run('p1', 'gen-gap', 1, 4, 'reviewed_v1');
    expect(assertNoConflictingReplayIdentity(db, 'p1', 'gen-gap', event)).toBe(true);
    expect(() => assertNoConflictingReplayIdentity(db, 'p1', 'gen-gap', { ...event, rangeEnd: 5 }))
      .toThrow(/stored gap interval/);
    expect(() => assertNoConflictingReplayIdentity(db, 'p1', 'gen-gap', { ...event, gap_reason: 'different' }))
      .toThrow(/stored gap interval/);
    expect(assertNoConflictingReplayIdentity(db, 'p1', 'gen-gap', { ...event, rangeEnd: undefined })).toBe(true);
    db.close();
  });

  test('replay rows cannot substitute another revision pair for the generation', () => {
    const db = new Database(':memory:');
    createRecoveryRuntimeSchema(db);
    db.prepare('INSERT INTO sensor_producers VALUES (?, ?, ?, ?, ?)').run('p1', 'node-1', 'terra-1', 'temp', 100);
    db.prepare('INSERT INTO sensor_config_revisions VALUES (?, ?, ?, ?, ?, ?)').run('cfg-1', 'terra-1', 'temp', CFG_PAYLOAD, CFG_REV.sha256, 100);
    db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?, ?, ?, ?, ?, ?)').run('cal-1', 'terra-1', 'temp', CAL_PAYLOAD, CAL_REV.sha256, 100);
    db.prepare('INSERT INTO sensor_generations VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('p1', 'gen-1', 'terra-1', 'temp', 7, 'retired', 'capture', 100);
    db.prepare('INSERT INTO sensor_generation_revisions VALUES (?, ?, ?, ?, ?)').run('p1', 'gen-1', 'cfg-1', 'cal-1', 100);
    const event = {
      producer_id: 'p1', generation_id: 'gen-1', sequence: 6, event_type: 'reading',
      terrarium_id: 'terra-1', label: 'temp', config_revision_id: 'cfg-other',
      calibration_revision_id: 'cal-1', observed_at_utc: '2026-10-01T00:00:00.000Z',
      original_timestamp: '2026-10-01T00:00:00.000Z', source_timezone: 'UTC',
      raw_value: 20, raw_unit: 'C', calibrated_value: 20, calibrated_unit: 'C'
    };
    event.payload_hash = hashSensorPayload(event);
    expect(() => ingestReplayEvents(db, {
      producer_id: 'p1', generation_id: 'gen-1', terrarium_id: 'terra-1', label: 'temp',
      events: [event]
    })).toThrow(/revision IDs do not match the materialized generation binding/);
    db.close();
  });

  test('ingestReplayEvents fills only absent optional event fields from generation context', () => {
    const db = new Database(':memory:');
    createRecoveryRuntimeSchema(db);
    db.prepare('INSERT INTO sensor_producers VALUES (?, ?, ?, ?, ?)').run('p1', 'node-1', 'terra-1', 'temp', 100);
    db.prepare('INSERT INTO sensor_config_revisions VALUES (?, ?, ?, ?, ?, ?)').run('cfg-1', 'terra-1', 'temp', CFG_PAYLOAD, CFG_REV.sha256, 100);
    db.prepare('INSERT INTO sensor_calibration_revisions VALUES (?, ?, ?, ?, ?, ?)').run('cal-1', 'terra-1', 'temp', CAL_PAYLOAD, CAL_REV.sha256, 100);
    db.prepare('INSERT INTO sensor_generations VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('p1', 'g1', 'terra-1', 'temp', 1, 'retired', 'capture', 100);
    db.prepare('INSERT INTO sensor_generation_revisions VALUES (?, ?, ?, ?, ?)').run('p1', 'g1', 'cfg-1', 'cal-1', 100);
    const result = ingestReplayEvents(db, {
      producer_id: 'p1', generation_id: 'g1', events: [{ sequence: 1, payload_hash: 'e'.repeat(64), config_revision_id: 'cfg-1', calibration_revision_id: 'cal-1' }]
    });
    expect(result.newPhysicalRows).toBe(1);
    const event = db.prepare('SELECT terrarium_id, label, event_type, config_revision_id, calibration_revision_id FROM sensor_events').get();
    expect(event).toEqual({ terrarium_id: 'terra-1', label: 'temp', event_type: 'reading', config_revision_id: 'cfg-1', calibration_revision_id: 'cal-1' });
    db.close();
  });

  test('parseAndValidateReplayBatch rejects the decoded one-megabyte quota', () => {
    const { parseAndValidateReplayBatch } = require('../../lib/sensor-recovery-runtime/replay');
    const oversized = Buffer.alloc(1024 * 1024 + 1, 0x20).toString('hex');
    expect(() => parseAndValidateReplayBatch({ batch_hex: oversized })).toThrow(/exceeds quota/);
  });

  test('parseAndValidateReplayBatch preserves a typed validator status', () => {
    const { parseAndValidateReplayBatch } = require('../../lib/sensor-recovery-runtime/replay');
    const event = {
      producer_id: 'p1', generation_id: 'g1', sequence: 1, event_type: 'reading',
      terrarium_id: 'terra-1', label: 'temp', config_revision_id: 'cfg-1', calibration_revision_id: 'cal-1',
      observed_at_utc: '2026-10-01T00:00:00.000Z', original_timestamp: '2026-10-01T00:00:00.000Z',
      source_timezone: 'UTC', raw_value: 20, raw_unit: 'C', calibrated_value: 20, calibrated_unit: 'C'
    };
    event.payload_hash = hashSensorPayload(event);
    const batch = { batch_id: 'b', node_id: 'node-1', producer_id: 'p1', generation_id: 'g1', fence: 1, terrarium_id: 'terra-1', label: 'temp', events: [event] };
    const request = { node_id: 'node-1', batch_hex: Buffer.from(JSON.stringify(batch)).toString('hex') };
    expect(() => parseAndValidateReplayBatch(request, () => {
      throw Object.assign(new Error('typed batch failure'), { status: 413 });
    })).toThrow(/typed batch failure/);
  });

  test('parseAndValidateReplayBatch rejects malformed batches (quota, JSON, events, ids)', () => {
    const { parseAndValidateReplayBatch } = require('../../lib/sensor-recovery-runtime/replay');
    const node = 'node-1';
    // Invalid JSON.
    expect(() => parseAndValidateReplayBatch({ node_id: node, batch_hex: Buffer.from('not json', 'utf8').toString('hex') })).toThrow(/not valid JSON/);
    // Not an events array.
    expect(() => parseAndValidateReplayBatch({ node_id: node, batch_hex: Buffer.from(JSON.stringify({ batch_id: 'b' }), 'utf8').toString('hex') })).toThrow(/events array/);
    // Missing batch_id.
    expect(() => parseAndValidateReplayBatch({ node_id: node, batch_hex: Buffer.from(JSON.stringify({ events: [] }), 'utf8').toString('hex') })).toThrow(/must declare a batch_id/);
    // node_id mismatch.
    expect(() => parseAndValidateReplayBatch({ node_id: node, batch_hex: Buffer.from(JSON.stringify({ batch_id: 'b', node_id: 'other', events: [] }), 'utf8').toString('hex') })).toThrow(/node_id does not match/);
    // Missing producer/generation.
    expect(() => parseAndValidateReplayBatch({ node_id: node, batch_hex: Buffer.from(JSON.stringify({ batch_id: 'b', node_id: node, events: [] }), 'utf8').toString('hex') })).toThrow(/must declare producer_id and generation_id/);
    // Too many events.
    const manyEvents = Array.from({ length: 257 }, (_, i) => ({ sequence: i + 1 }));
    expect(() => parseAndValidateReplayBatch({ node_id: node, batch_hex: Buffer.from(JSON.stringify({ batch_id: 'b', node_id: node, producer_id: 'p1', generation_id: 'g1', events: manyEvents }), 'utf8').toString('hex') })).toThrow(/exceeds limit/);
  });

  test('resolveProducerIdForScope creates a fresh producer when none exists', () => {
    const db = new Database(':memory:');
    createRecoveryRuntimeSchema(db);
    const pid = resolveProducerIdForScope(db, 'node-x', 'terra-x', 'temp-x', 100);
    expect(pid).toBe('prod-node-x-terra-x-temp-x');
    // Second call returns the same existing producer.
    expect(resolveProducerIdForScope(db, 'node-x', 'terra-x', 'temp-x', 100)).toBe(pid);
    // Reusing an existing matching producer from a prior insert.
    db.prepare('INSERT INTO sensor_producers VALUES (?, ?, ?, ?, ?)').run('prod-explicit', 'node-y', 'terra-y', 'temp-y', 100);
    expect(resolveProducerIdForScope(db, 'node-y', 'terra-y', 'temp-y', 100)).toBe('prod-explicit');
    db.close();
  });

  test('buildNewPointerForScope blocks safe-integer fence exhaustion', () => {
    const db = new Database(':memory:');
    createRecoveryRuntimeSchema(db);
    db.prepare('INSERT INTO sensor_producers VALUES (?, ?, ?, ?, ?)').run('p1', 'node-1', 'terra-1', 'temp', 100);
    db.prepare('INSERT INTO sensor_generations VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('p1', 'gen-max', 'terra-1', 'temp', 9007199254740991, 'active', 'capture', 100);
    const scopeQ = { ...makeScope(), max_archived_fence: 1 };
    expect(() => buildNewPointerForScope(db, 'node-1', scopeQ, [], [], 100)).toThrow(/exceeds safe integer limit/);
    db.close();
  });

  test('stage helper resolves an absent archived-fence row to zero and recordTailSeals blocks mismatch', () => {
    const db = new Database(':memory:');
    createRecoveryRuntimeSchema(db);
    expect(findMaxArchivedFence(db, 'missing', 'temp')).toBe(0);

    db.pragma('foreign_keys = OFF');
    db.exec('DROP TRIGGER IF EXISTS sensor_assignment_watermark_lineage_guard');
    db.prepare('INSERT INTO sensor_activation_old_watermarks VALUES (?, ?, ?, ?)').run('act-1', 'p1', 'gen-hist', 1);
    db.pragma('foreign_keys = ON');
    const oldSeal = {
      pointer: { producer_id: 'p1', generation_id: 'gen-hist', terrarium_id: 'terra-1', label: 'temp' },
      final_sequence: 2
    };
    expect(() => recordTailSeals(db, [oldSeal], {
      historical_seals: [{ pointer: oldSeal.pointer, final_sequence: 1 }]
    }, 100)).toThrow(/does not match R1 resolution/);
    db.close();
  });

  test('markReady and admitRecoveryReplay guard on missing handles', () => {
    expect(() => markReady()).toThrow(/Database handle must be provided to markReady/);
    expect(() => markReady({})).toThrow(/Database handle must be provided to markReady/);
    expect(() => admitRecoveryReplay()).toThrow(/Database handle must be provided to admitRecoveryReplay/);
    expect(() => admitRecoveryReplay({})).toThrow(/Database handle must be provided to admitRecoveryReplay/);
  });

  test('openSensorRecoveryRuntime validates constructor and path arguments', () => {
    expect(() => openSensorRecoveryRuntime({ dbPath: ':memory:' })).toThrow(/Database constructor must be provided/);
    expect(() => openSensorRecoveryRuntime({ dbPath: null, Database })).toThrow(/valid file path must be provided/);
  });

  test('storedEnvelopeText preserves exact envelope bytes across supported input forms', () => {
    const bytes = Buffer.from('{"artifact":"a"}', 'utf8');
    expect(storedEnvelopeText('raw')).toBe('raw');
    expect(storedEnvelopeText(bytes)).toBe(bytes.toString('utf8'));
    expect(storedEnvelopeText({ bytes })).toBe(bytes.toString('utf8'));
    expect(storedEnvelopeText({ text: 'wire-text' })).toBe('wire-text');
    expect(storedEnvelopeText({ value: { artifact: 'artifact', signature: 'signature' } }))
      .toBe(JSON.stringify({ artifact: 'artifact', signature: 'signature' }));
    expect(storedEnvelopeText({ arbitrary: true })).toBe('{"arbitrary":true}');
  });
});

function responseDouble() {
  return {
    statusCode: null,
    headers: {},
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; return this; },
    set(headers) { this.headers = headers; return this; },
    type() { return this; },
    send(body) { this.body = body; return this; }
  };
}
