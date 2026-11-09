'use strict';

const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const { contextEpoch } = require('../../lib/occupancy-authority');
const { canonicalizeBaseline } = require('../../lib/legacy-baseline-classifier');
const { createCurrentSensorAuthoritySchema } = require('../../lib/sensor-authority-current-schema');

const FIXTURE_SCOPE = 'disposable-offline-fixture-contract-only';
const MIGRATION_INSTANT = '2026-01-01T00:00:00.000Z';
const MAX_FIXTURE_FILE_BYTES = 8 * 1024 * 1024;
const AUTH_SCHEMA = [
  'CREATE TABLE user (id TEXT NOT NULL PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, emailVerified INTEGER NOT NULL, image TEXT, createdAt date NOT NULL, updatedAt date NOT NULL)',
  'CREATE TABLE session (id TEXT NOT NULL PRIMARY KEY, expiresAt date NOT NULL, token TEXT NOT NULL UNIQUE, createdAt date NOT NULL, updatedAt date NOT NULL, ipAddress TEXT, userAgent TEXT, userId TEXT NOT NULL, FOREIGN KEY (userId) REFERENCES user(id) ON DELETE CASCADE)',
  'CREATE INDEX session_userId_idx ON session(userId)',
  'CREATE TABLE account (id TEXT NOT NULL PRIMARY KEY, accountId TEXT NOT NULL, providerId TEXT NOT NULL, userId TEXT NOT NULL, accessToken TEXT, refreshToken TEXT, idToken TEXT, accessTokenExpiresAt date, refreshTokenExpiresAt date, scope TEXT, password TEXT, createdAt date NOT NULL, updatedAt date NOT NULL, FOREIGN KEY (userId) REFERENCES user(id) ON DELETE CASCADE)',
  'CREATE INDEX account_userId_idx ON account(userId)',
  'CREATE TABLE verification (id TEXT NOT NULL PRIMARY KEY, identifier TEXT NOT NULL, value TEXT NOT NULL, expiresAt date NOT NULL, createdAt date NOT NULL, updatedAt date NOT NULL)',
  'CREATE INDEX verification_identifier_idx ON verification(identifier)',
  'CREATE TABLE passkey (id TEXT NOT NULL PRIMARY KEY, name TEXT, publicKey TEXT NOT NULL, userId TEXT NOT NULL, credentialID TEXT NOT NULL, counter INTEGER NOT NULL, deviceType TEXT NOT NULL, backedUp INTEGER NOT NULL, transports TEXT, createdAt date, aaguid TEXT, FOREIGN KEY (userId) REFERENCES user(id) ON DELETE CASCADE)',
  'CREATE INDEX passkey_credentialID_idx ON passkey(credentialID)',
  'CREATE INDEX passkey_userId_idx ON passkey(userId)'
].join(';');

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function identity(stat) {
  return Object.fromEntries(['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'mode', 'uid', 'gid', 'nlink']
    .map(field => [field, String(stat[field])]));
}

function sameIdentity(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function readBoundedFile(file) {
  const noFollow = fs.constants.O_NOFOLLOW;
  if (!Number.isInteger(noFollow) || noFollow === 0) throw new Error('Fixture requires native no-follow file opens.');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | noFollow);
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size > BigInt(MAX_FIXTURE_FILE_BYTES)) {
      throw new Error('Fixture input exceeds its bounded regular-file contract.');
    }
    const bytes = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < bytes.length;) {
      const count = fs.readSync(fd, bytes, offset, Math.min(64 * 1024, bytes.length - offset), offset);
      if (!Number.isInteger(count) || count <= 0) throw new Error('Fixture input ended during bounded read.');
      offset += count;
    }
    const sentinel = Buffer.alloc(1);
    if (fs.readSync(fd, sentinel, 0, 1, bytes.length) !== 0) throw new Error('Fixture input grew during bounded read.');
    const after = fs.fstatSync(fd, { bigint: true });
    const byPath = fs.lstatSync(file, { bigint: true });
    if (!sameIdentity(identity(before), identity(after)) || !sameIdentity(identity(before), identity(byPath))) {
      throw new Error('Fixture input changed during bounded read.');
    }
    return bytes;
  } finally {
    fs.closeSync(fd);
  }
}

function renderJsonGeneration(fixture, epoch) {
  const terrariumId = fixture.terrariumId;
  const legacyBaseline = {
    schema_version: 1,
    primary_resident_id: 'fixture-resident',
    resident: { id: 'fixture-resident', name: 'Synthetic resident', active: true },
    residents: [{ id: 'fixture-resident', name: 'Synthetic resident', active: true }],
    periods: [{ resident_id: 'fixture-resident', start_at: MIGRATION_INSTANT, end_at: null, primary: true }],
    installation_timezone: 'Etc/UTC',
    provenance: { source: `disposable offline generation ${epoch}` }
  };
  legacyBaseline.context_epoch = contextEpoch(legacyBaseline);
  const baseline = canonicalizeBaseline(legacyBaseline, {
    installationTimezone: 'Etc/UTC', migrationInstant: MIGRATION_INSTANT, targetSchemaVersion: 2
  });
  const registry = {
    default_terrarium: terrariumId,
    terrariums: [{ id: terrariumId, role: 'animal' }],
    fixture_epoch: epoch
  };
  const marker = {
    schema_version: 1,
    app_data_format_version: 2,
    initialized_from: 'supervised_occupancy_schema_v2',
    initialized_at: MIGRATION_INSTANT,
    migration_operation_id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    migration_plan_sha256: sha256(Buffer.from(epoch))
  };
  return {
    epoch,
    marker,
    registry,
    baseline,
    files: {
      marker: { path: fixture.markerFile, bytes: Buffer.from(`${JSON.stringify(marker)}\n`) },
      registry: { path: fixture.registryFile, bytes: Buffer.from(`${JSON.stringify(registry)}\n`) },
      baseline: { path: fixture.baselineFile, bytes: Buffer.from(`${JSON.stringify(baseline)}\n`) }
    }
  };
}

function writeJsonGeneration(fixture, epoch) {
  const generation = renderJsonGeneration(fixture, epoch);
  for (const file of Object.values(generation.files)) {
    fs.writeFileSync(file.path, file.bytes, { mode: 0o600 });
    fs.chmodSync(file.path, 0o600);
  }
  fixture.jsonGeneration = generation;
  return generation;
}

function generationRows(epoch) {
  const authId = `generation-${epoch}`;
  const credentialId = `generation-${epoch}`;
  const nodeId = `fixture-node-${epoch}`;
  return {
    auth: { id: authId, name: 'Synthetic fixture keeper', email: `${authId}@example.test`,
      emailVerified: 0, createdAt: MIGRATION_INSTANT, updatedAt: MIGRATION_INSTANT },
    authority: { credentialId, nodeId, state: 'revoked', createdAtMs: 1, revokedAtMs: 2, nonce: `nonce-${epoch}` }
  };
}

function openReader(fixture, file, query) {
  const reader = new Database(file, { readonly: true, fileMustExist: true });
  reader.exec('BEGIN');
  reader.prepare(query).get();
  fixture.databases.push(reader);
}

function settleOfflineWriters(fixture) {
  for (const writer of fixture.writers.splice(0)) {
    if (writer.inTransaction) throw new Error('Disposable generation writer did not settle.');
    writer.close();
  }
  fixture.coordinator.settled = [...fixture.coordinator.participants];
  fixture.coordinator.state = 'settled';
}

function createOfflineFixture({ epoch = 'cut-00000001', journalMode = 'WAL' } = {}) {
  if (typeof epoch !== 'string' || !/^cut-[0-9]{8}$/.test(epoch) || !['WAL', 'DELETE'].includes(journalMode)) {
    throw new TypeError('Fixture generation identity or journal mode is invalid.');
  }
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-common-cut-'));
  fs.chmodSync(base, 0o700);
  const notesDir = path.join(base, 'notes'), stateDir = path.join(base, 'state');
  const authorityDir = path.join(base, 'authority'), terrariumId = 'fixture-habitat';
  const terrariumDir = path.join(notesDir, terrariumId), authDir = path.join(notesDir, 'auth');
  for (const directory of [notesDir, stateDir, authorityDir, terrariumDir, authDir]) {
    fs.mkdirSync(directory, { mode: 0o700 });
    fs.chmodSync(directory, 0o700);
  }
  const authDb = path.join(authDir, 'auth.db');
  const sensorAuthorityDb = path.join(authorityDir, 'sensor-authority.db');
  const fixture = {
    base, notesDir, stateDir, authorityDir, authDir, terrariumId, terrariumDir,
    authDb, sensorAuthorityDb, markerFile: path.join(stateDir, 'app-data-format.json'),
    registryFile: path.join(notesDir, 'terrariums.json'),
    baselineFile: path.join(terrariumDir, 'enclosure_baseline.json'),
    optionalBaselineMarkdown: path.join(terrariumDir, 'enclosure_baseline.txt'),
    optionalTerrariumManifest: path.join(terrariumDir, 'terrarium.json'),
    migrationInstant: MIGRATION_INSTANT, journalMode, databases: [], writers: [],
    config: {
      notesDir, stateDir, authorityState: 'enabled', sensorAuthorityDb,
      installationTimezone: 'Etc/UTC', migrationInstant: MIGRATION_INSTANT, persistentRoots: []
    },
    coordinator: {
      // Synthetic bookkeeping for fixture-owned inputs only; this does not arbitrate host writers.
      scope: FIXTURE_SCOPE, state: 'writing', epoch,
      participants: ['marker-json', 'registry-json', 'baseline-json', 'auth-sqlite-writer', 'authority-sqlite-writer',
        'pending-state-absence', 'fixed-probe-config'], settled: []
    }
  };
  const track = database => { fixture.databases.push(database); return database; };
  try {
    const authWriter = track(new Database(authDb));
    fixture.writers.push(authWriter);
    authWriter.exec(AUTH_SCHEMA);
    const authorityWriter = track(new Database(sensorAuthorityDb));
    fixture.writers.push(authorityWriter);
    createCurrentSensorAuthoritySchema(authorityWriter);
    authorityWriter.pragma('foreign_keys = ON');
    for (const writer of [authWriter, authorityWriter]) {
      if (journalMode === 'WAL') {
        writer.pragma('journal_mode = WAL');
        writer.pragma('wal_autocheckpoint = 0');
        writer.pragma('wal_checkpoint(TRUNCATE)');
      }
    }
    if (journalMode === 'WAL') {
      openReader(fixture, authDb, 'SELECT count(*) FROM user');
      openReader(fixture, sensorAuthorityDb, 'SELECT count(*) FROM sensor_node_credentials');
    }

    writeJsonGeneration(fixture, epoch);
    const rows = generationRows(epoch);
    authWriter.prepare('INSERT INTO user(id,name,email,emailVerified,createdAt,updatedAt) VALUES(?,?,?,?,?,?)')
      .run(rows.auth.id, rows.auth.name, rows.auth.email, rows.auth.emailVerified, rows.auth.createdAt, rows.auth.updatedAt);
    authorityWriter.transaction(() => {
      authorityWriter.prepare('INSERT INTO sensor_node_credentials(credential_id,node_id,state,created_at_ms,revoked_at_ms) VALUES(?,?,?,?,?)')
        .run(rows.authority.credentialId, rows.authority.nodeId, rows.authority.state,
          rows.authority.createdAtMs, rows.authority.revokedAtMs);
      authorityWriter.prepare('INSERT INTO sensor_credential_nonces(credential_id,nonce,expires_at_ms) VALUES(?,?,?)')
        .run(rows.authority.credentialId, rows.authority.nonce, 3);
    })();
    fixture.generation = { epoch, rows };
    settleOfflineWriters(fixture);
    return fixture;
  } catch (error) {
    closeFixture(fixture);
    fs.rmSync(base, { recursive: true, force: true });
    throw error;
  }
}

function readRows(file, table) {
  const database = new Database(file, { readonly: true, fileMustExist: true });
  try {
    if (table === 'auth') {
      return Array.from(database.prepare('SELECT id,name,email,emailVerified,createdAt,updatedAt FROM user ORDER BY id').all(),
        row => ({ id: row.id, name: row.name, email: row.email, emailVerified: row.emailVerified,
          createdAt: row.createdAt, updatedAt: row.updatedAt }));
    }
    return {
      credentials: Array.from(database.prepare('SELECT credential_id,node_id,state,created_at_ms,revoked_at_ms FROM sensor_node_credentials ORDER BY credential_id').all(),
        row => ({ credentialId: row.credential_id, nodeId: row.node_id, state: row.state,
          createdAtMs: row.created_at_ms, revokedAtMs: row.revoked_at_ms })),
      nonces: Array.from(database.prepare('SELECT credential_id,nonce FROM sensor_credential_nonces ORDER BY credential_id,nonce').all(),
        row => ({ credentialId: row.credential_id, nonce: row.nonce }))
    };
  } finally {
    database.close();
  }
}

function pendingPaths(fixture) {
  const pending = [];
  for (const relative of ['terrariums.json.publication-journal', 'auth/recovery-transaction.json']) {
    if (fs.existsSync(path.join(fixture.notesDir, relative))) pending.push(relative);
  }
  for (const terrarium of [fixture.terrariumId]) {
    for (const suffix of ['enclosure_baseline.json.lifecycle-journals', 'enclosure_baseline.json.restore-repair-journals']) {
      const candidate = path.join(fixture.notesDir, terrarium, suffix);
      if (fs.existsSync(candidate) && fs.readdirSync(candidate).length) pending.push(`${terrarium}/${suffix}`);
    }
  }
  return pending.sort();
}

function fileRecord(file, includeHash) {
  let stat;
  try { stat = fs.lstatSync(file, { bigint: true }); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Fixture source is not a regular file.');
  return { identity: identity(stat), sha256: includeHash ? sha256(readBoundedFile(file)) : null };
}

function sourceState(fixture) {
  const files = [
    [fixture.markerFile, true], [fixture.registryFile, true], [fixture.baselineFile, true],
    [fixture.optionalBaselineMarkdown, true], [fixture.optionalTerrariumManifest, true],
    [fixture.authDb, true], [`${fixture.authDb}-wal`, true], [`${fixture.authDb}-shm`, false], [`${fixture.authDb}-journal`, false],
    [fixture.sensorAuthorityDb, true], [`${fixture.sensorAuthorityDb}-wal`, true],
    [`${fixture.sensorAuthorityDb}-shm`, false], [`${fixture.sensorAuthorityDb}-journal`, false]
  ];
  return files.map(([file, includeHash]) => [file, fileRecord(file, includeHash)]);
}

function bindExpectedGeneration(fixture) {
  // The shared epoch is supplied by the known offline generator; file fingerprints only detect drift.
  if (fixture.coordinator.state !== 'settled' || fixture.writers.length !== 0 ||
      fixture.coordinator.epoch !== fixture.generation.epoch ||
      fixture.jsonGeneration.epoch !== fixture.generation.epoch ||
      JSON.stringify([...fixture.coordinator.settled].sort()) !== JSON.stringify([...fixture.coordinator.participants].sort())) {
    throw new Error('Only a fully settled disposable generation can bind expected values.');
  }
  for (const file of Object.values(fixture.jsonGeneration.files)) {
    assert.deepEqual(readBoundedFile(file.path), file.bytes);
  }
  const rows = {
    auth: readRows(fixture.authDb, 'auth'),
    authority: readRows(fixture.sensorAuthorityDb, 'authority')
  };
  assert.deepEqual(rows.auth, [fixture.generation.rows.auth]);
  assert.deepEqual(rows.authority.credentials, [{
    credentialId: fixture.generation.rows.authority.credentialId,
    nodeId: fixture.generation.rows.authority.nodeId,
    state: fixture.generation.rows.authority.state,
    createdAtMs: fixture.generation.rows.authority.createdAtMs,
    revokedAtMs: fixture.generation.rows.authority.revokedAtMs
  }]);
  assert.deepEqual(rows.authority.nonces, [{
    credentialId: fixture.generation.rows.authority.credentialId,
    nonce: fixture.generation.rows.authority.nonce
  }]);
  const expected = {
    scope: FIXTURE_SCOPE,
    epoch: fixture.generation.epoch,
    json: {
      ...Object.fromEntries(Object.entries(fixture.jsonGeneration.files).map(([name, file]) => [name, Buffer.from(file.bytes)])),
      optionalBaselineMarkdown: null,
      optionalTerrariumManifest: null
    },
    configJson: JSON.stringify(fixture.config),
    rows,
    pending: [],
    participants: [...fixture.coordinator.participants],
    source: sourceState(fixture)
  };
  if (fixture.journalMode === 'WAL') {
    for (const file of [fixture.authDb, fixture.sensorAuthorityDb]) {
      if (!fs.existsSync(`${file}-wal`)) throw new Error('Settled committed fixture WAL is unexpectedly absent.');
    }
  }
  return expected;
}

function assertExpectedGeneration(fixture, expected, { sqliteInputs = true } = {}) {
  if (!expected || expected.scope !== FIXTURE_SCOPE || fixture.coordinator.scope !== FIXTURE_SCOPE ||
      fixture.coordinator.state !== 'settled' || fixture.writers.length !== 0 || fixture.coordinator.epoch !== expected.epoch ||
      JSON.stringify([...fixture.coordinator.settled].sort()) !== JSON.stringify([...expected.participants].sort()) ||
      JSON.stringify([...fixture.coordinator.participants].sort()) !== JSON.stringify([...expected.participants].sort()) ||
      JSON.stringify(fixture.config) !== expected.configJson || JSON.stringify(pendingPaths(fixture)) !== JSON.stringify(expected.pending)) {
    throw new Error('Disposable generation is unknown, unsettled, or outside the bound probe scope.');
  }
  for (const [name, bytes] of Object.entries(expected.json)) {
    const file = fixture.jsonGeneration.files[name]?.path || fixture[name];
    if (bytes === null) {
      if (fs.existsSync(file)) throw new Error('Optional consumed JSON appeared after the fixture generation was bound.');
      continue;
    }
    if (!readBoundedFile(file).equals(bytes)) throw new Error('Consumed JSON drifted from the pre-bound fixture generation.');
  }
  if (sqliteInputs) assert.deepEqual(sourceState(fixture), expected.source);
}

function closeFixture(fixture) {
  if (!fixture) return;
  for (const database of fixture.databases.splice(0).reverse()) {
    if (!database.open) continue;
    try { if (database.inTransaction) database.exec('ROLLBACK'); } catch (_) { /* Test-owned cleanup continues. */ }
    try { database.close(); } catch (_) { /* Test-owned cleanup continues. */ }
  }
}

function removeFixture(fixture) {
  if (!fixture) return;
  closeFixture(fixture);
  fs.rmSync(fixture.base, { recursive: true, force: true });
}

module.exports = {
  FIXTURE_SCOPE,
  bindExpectedGeneration,
  assertExpectedGeneration,
  createOfflineFixture,
  pendingPaths,
  readBoundedFile,
  removeFixture,
  sha256,
  sourceState,
  writeJsonGeneration
};
