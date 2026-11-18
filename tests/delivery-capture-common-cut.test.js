'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const Database = require('better-sqlite3');
const sqliteVersion = require('better-sqlite3/package.json').version;
const { beginCommonSnapshot } = require('../scripts/delivery/deploy-sqlite-snapshot');
const { createSemanticEvidence } = require('../scripts/delivery/deploy-probe-semantics');
const { createProbe } = require('../scripts/delivery/deploy-probe');
const { createBaselineMarkdownRenderer } = require('../scripts/evergreen/baseline-markdown-renderer');
const { probeStartup } = require('../scripts/evergreen/startup-probe');
const { readMarker } = require('../lib/app-data-format-marker-core');
const {
  FIXTURE_SCOPE, assertExpectedGeneration, bindExpectedGeneration, createOfflineFixture,
  pendingPaths, readBoundedFile, removeFixture, sha256, sourceState, writeJsonGeneration
} = require('./helpers/delivery-capture-common-cut-fixture');

const tempRoot = '/tmp';
const tempPrefix = path.join(tempRoot, 'evergreen-sqlite-probe-');
const tempOs = { tmpdir: () => tempRoot };
const fixtures = [];

afterEach(() => fixtures.splice(0).forEach(removeFixture));

function fixture(options) {
  const value = createOfflineFixture(options);
  fixtures.push(value);
  return value;
}

function boundedRefusal(reason, cause) {
  const causeCode = cause?.fixtureReason || cause?.code || null;
  const detail = causeCode ? `: ${causeCode}` : '';
  return Object.assign(new Error(`Disposable common-cut fixture refused (${reason}${detail}); no evidence was emitted.`), {
    code: 'DELIVERY_CAPTURE_REFUSED', reason, fixtureCauseCode: causeCode
  });
}

function trackedFs() {
  const createdDirectories = [];
  const fsImpl = Object.create(fs);
  fsImpl.mkdtempSync = (prefix, ...args) => {
    const directory = fs.mkdtempSync(prefix, ...args);
    createdDirectories.push(directory);
    return directory;
  };
  return { fsImpl, createdDirectories };
}

function withProbeTempRoot(operation) {
  const priorTmpdir = process.env.TMPDIR;
  const priorTmpdirFunction = os.tmpdir;
  process.env.TMPDIR = tempRoot;
  os.tmpdir = tempOs.tmpdir;
  try { return operation(); }
  finally {
    os.tmpdir = priorTmpdirFunction;
    if (priorTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = priorTmpdir;
  }
}

function privateDatabaseCopy(snapshot, source, authSource) {
  if (authSource) {
    const authDirectory = snapshot.fsImpl.mkdtempSync(tempPrefix);
    const authCopy = path.join(authDirectory, 'authority.db');
    snapshot.fsImpl.copyFileSync(authSource, authCopy);
    const authWal = `${authSource}-wal`;
    if (snapshot.fsImpl.lstatSync(authWal)) snapshot.fsImpl.copyFileSync(authWal, `${authCopy}-wal`);
    const authReader = new Database(authCopy, { readonly: true, fileMustExist: true });
    try {
      if (authReader.pragma('quick_check', { simple: true }) !== 'ok' || authReader.pragma('foreign_key_check').length) {
        throw new Error('Auth private fixture copy failed native validation.');
      }
    } finally {
      authReader.close();
      snapshot.fsImpl.rmSync(authDirectory, { recursive: true, force: true });
    }
  }
  const directory = snapshot.fsImpl.mkdtempSync(tempPrefix);
  const destination = path.join(directory, 'authority.db');
  snapshot.fsImpl.copyFileSync(source, destination);
  const sourceWal = `${source}-wal`;
  if (snapshot.fsImpl.lstatSync(sourceWal)) snapshot.fsImpl.copyFileSync(sourceWal, `${destination}-wal`);
  if (fs.existsSync(`${destination}-shm`)) throw new Error('Live SHM was unexpectedly imported into the private fixture copy.');
  const directoryStat = fs.lstatSync(directory, { bigint: true });
  const fileStat = fs.lstatSync(destination, { bigint: true });
  if ((directoryStat.mode & 0o777n) !== 0o700n || (fileStat.mode & 0o777n) !== 0o600n || fileStat.nlink !== 1n) {
    throw new Error('Private fixture copy did not retain the helper permission contract.');
  }
  return { directory, destination, walPresent: fs.existsSync(`${destination}-wal`) };
}

function fixtureFailure(reason) {
  return Object.assign(new Error('Disposable native SQLite fixture validation refused.'), { fixtureReason: reason });
}

function observeNativeCopy(value, expected, observations, file, options) {
  if (options?.readonly !== true || options?.fileMustExist !== true) throw fixtureFailure('PRIVATE_OPEN_REFUSED');
  const directory = path.dirname(file);
  const directoryStat = fs.lstatSync(directory, { bigint: true });
  const fileStat = fs.lstatSync(file, { bigint: true });
  const walPresent = fs.existsSync(`${file}-wal`);
  if ((directoryStat.mode & 0o777n) !== 0o700n || (fileStat.mode & 0o777n) !== 0o600n ||
      fileStat.nlink !== 1n || !walPresent || fs.existsSync(`${file}-shm`)) {
    throw fixtureFailure('PRIVATE_COPY_REFUSED');
  }
  let database;
  try {
    database = new Database(file, options);
    const version = database.pragma('user_version', { simple: true });
    const kind = version === 10 ? 'authority' : version === 0 ? 'auth' : null;
    if (!kind || observations[kind]) throw fixtureFailure('PRIVATE_SQLITE_REFUSED');
    const integrity = database.pragma('quick_check', { simple: true });
    const foreignKeys = database.pragma('foreign_key_check');
    let rows;
    if (kind === 'auth') {
      rows = Array.from(database.prepare('SELECT id,name,email,emailVerified,createdAt,updatedAt FROM user ORDER BY id').all(),
        row => ({ id: row.id, name: row.name, email: row.email, emailVerified: row.emailVerified,
          createdAt: row.createdAt, updatedAt: row.updatedAt }));
      if (JSON.stringify(rows) !== JSON.stringify(expected.rows.auth)) throw fixtureFailure('PRIVATE_SQLITE_REFUSED');
    } else {
      const credentials = Array.from(database.prepare('SELECT credential_id,node_id,state,created_at_ms,revoked_at_ms FROM sensor_node_credentials ORDER BY credential_id').all(),
        row => ({ credentialId: row.credential_id, nodeId: row.node_id, state: row.state,
          createdAtMs: row.created_at_ms, revokedAtMs: row.revoked_at_ms }));
      const nonces = Array.from(database.prepare('SELECT credential_id,nonce FROM sensor_credential_nonces ORDER BY credential_id,nonce').all(),
        row => ({ credentialId: row.credential_id, nonce: row.nonce }));
      rows = { credentials, nonces };
      if (JSON.stringify(credentials) !== JSON.stringify(expected.rows.authority.credentials) ||
          JSON.stringify(nonces) !== JSON.stringify(expected.rows.authority.nonces)) throw fixtureFailure('PRIVATE_SQLITE_REFUSED');
    }
    if (integrity !== 'ok' || foreignKeys.length !== 0) throw fixtureFailure('PRIVATE_SQLITE_REFUSED');
    observations[kind] = { integrity, foreignKeysClear: true, walPresent, rows };
    return database;
  } catch (error) {
    try { database?.close(); } catch (_) { /* Probe startup still refuses. */ }
    throw error?.fixtureReason ? error : fixtureFailure('PRIVATE_SQLITE_REFUSED');
  }
}

function sourceMatchesExpected(value, expected) {
  try { return JSON.stringify(sourceState(value)) === JSON.stringify(expected.source); }
  catch (_) { return false; }
}

function runBoundedCapture(value, expected, { hooks = {} } = {}) {
  // This guard is test-only: it closes a known, disposable generation and is not a production acquisition adapter.
  let stage = 'precondition';
  let snapshot;
  let createdDirectories = [];
  try {
    assertExpectedGeneration(value, expected);
    const tracked = trackedFs();
    createdDirectories = tracked.createdDirectories;
    stage = 'snapshot-open';
    snapshot = beginCommonSnapshot({ config: value.config, fsImpl: tracked.fsImpl, osImpl: tempOs, hooks });
    stage = 'postcondition';
    assertExpectedGeneration(value, expected, { sqliteInputs: false });
    stage = 'startup-probe';
    const marker = readMarker({ stateDir: value.stateDir, fsImpl: snapshot.fsImpl });
    const observations = Object.create(null);
    function DatabaseImpl(file, options) {
      return observeNativeCopy(value, expected, observations, file, options);
    }
    const result = withProbeTempRoot(() => probeStartup({ ...value.config, requireMarker: true, markerReader: () => marker,
      renderMarkdown: createBaselineMarkdownRenderer(), DatabaseImpl, fsImpl: snapshot.fsImpl }));
    if (!observations.auth || !observations.authority) throw fixtureFailure('PRIVATE_SQLITE_REFUSED');
    const sqlite = {
      committedRowsVisible: true,
      integrity: [observations.auth.integrity, observations.authority.integrity],
      foreignKeysClear: observations.auth.foreignKeysClear && observations.authority.foreignKeysClear,
      walGroups: [observations.auth.walPresent, observations.authority.walPresent]
    };
    stage = 'snapshot-finish';
    snapshot.finish();
    stage = 'postcondition';
    assertExpectedGeneration(value, expected);
    if (createdDirectories.some(directory => fs.existsSync(directory))) throw boundedRefusal('OWNED_PRIVATE_CLEANUP_UNCERTAIN');
    const semantic = createSemanticEvidence(result, marker);
    const configSha256 = sha256(Buffer.from(expected.configJson));
    const sourceHashes = Object.fromEntries(expected.source
      .filter(([file]) => file === value.authDb || file === `${value.authDb}-wal` ||
        file === value.sensorAuthorityDb || file === `${value.sensorAuthorityDb}-wal`)
      .map(([file, record]) => [file, record?.sha256 || null]));
    return {
      scope: FIXTURE_SCOPE,
      productionAvailabilityClaim: false,
      epoch: expected.epoch,
      coordinator: { participants: expected.participants, settled: expected.participants },
      cut: {
        markerSha256: sha256(expected.json.marker),
        registrySha256: sha256(expected.json.registry),
        baselineSha256: sha256(expected.json.baseline),
        optionalJson: { baselineMarkdown: expected.json.optionalBaselineMarkdown === null ? 'absent' : 'present',
          terrariumManifest: expected.json.optionalTerrariumManifest === null ? 'absent' : 'present' },
        pending: expected.pending,
        configuration: { fixtureEpoch: expected.epoch, sha256: configSha256 },
        configSha256,
        sqliteSourceSha256: sourceHashes
      },
      pending: pendingPaths(value),
      database: sqlite,
      semantic
    };
  } catch (error) {
    try { snapshot?.close(); } catch (_) { /* A failed cleanup stays a bounded refusal. */ }
    if (createdDirectories.some(directory => fs.existsSync(directory))) throw boundedRefusal('OWNED_PRIVATE_CLEANUP_UNCERTAIN');
    if (error?.code === 'DELIVERY_CAPTURE_REFUSED') throw error;
    const reason = stage === 'precondition' ? 'PREBOUND_SCOPE_MISMATCH'
      : stage === 'postcondition' ? 'POST_COPY_SCOPE_MISMATCH'
        : stage === 'snapshot-finish'
          ? (sourceMatchesExpected(value, expected) ? 'SNAPSHOT_FINISH_REFUSED' : 'SQLITE_INTERVAL_REFUSED')
          : stage === 'snapshot-open' ? 'SQLITE_INPUT_REFUSED'
            : stage === 'startup-probe'
              ? (sourceMatchesExpected(value, expected) ? error?.fixtureReason || 'STARTUP_REFUSED' : 'SQLITE_INTERVAL_REFUSED')
              : 'CAPTURE_REFUSED';
    throw boundedRefusal(reason, stage === 'startup-probe' ? error : null);
  }
}

function probeRender(value) {
  const environment = {
    NOTES_DIR: value.notesDir,
    EVERGREEN_INSTALLATION_STATE_DIR: value.stateDir,
    SENSOR_AUTHORITY_DIR: value.authorityDir,
    SENSOR_AUTHORITY_ENABLED: '1',
    TZ: 'Etc/UTC'
  };
  return { services: { app: { user: '10001:10001', environment, volumes: [
    { type: 'bind', source: value.notesDir, target: value.notesDir },
    { type: 'bind', source: value.stateDir, target: value.stateDir },
    { type: 'bind', source: value.authorityDir, target: value.authorityDir }
  ] } } };
}

async function runCurrentInlineProbe(value) {
  // Execute the current fixed inline probe on the host; the Docker seam does not launch an image.
  const probe = createProbe({ docker: async args => {
    const position = args.indexOf('-e');
    if (position < 0) throw new Error('Missing fixed inline probe entry');
    return execFileSync(process.execPath, args.slice(position), {
      cwd: path.resolve('.'), encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
      env: { HOME: os.homedir(), LANG: 'C.UTF-8', PATH: process.env.PATH }
    }).trim();
  } });
  return probe({}, probeRender(value), {
    config: `sha256:${'a'.repeat(64)}`, platform: 'linux/amd64', dataFormat: 2
  });
}

function runUnqualifiedObservation(value, hooks) {
  let snapshot;
  try {
    snapshot = beginCommonSnapshot({ config: value.config, osImpl: tempOs, hooks });
    const marker = readMarker({ stateDir: value.stateDir, fsImpl: snapshot.fsImpl });
    const result = withProbeTempRoot(() => probeStartup({ ...value.config, requireMarker: true, markerReader: () => marker,
      renderMarkdown: createBaselineMarkdownRenderer(), fsImpl: snapshot.fsImpl }));
    snapshot.finish();
    return { result, semanticEvidence: null };
  } finally {
    snapshot?.close();
  }
}

function closeReaders(value) {
  for (const reader of value.databases) {
    if (!reader.open || !reader.inTransaction) continue;
    reader.exec('ROLLBACK');
    reader.close();
  }
}

function copyAndCorruptPrivateAuthority(value) {
  const tracked = trackedFs();
  let snapshot;
  let reader;
  try {
    snapshot = beginCommonSnapshot({ config: value.config, fsImpl: tracked.fsImpl, osImpl: tempOs });
    const copy = privateDatabaseCopy(snapshot, value.sensorAuthorityDb, value.authDb);
    if (copy.walPresent) throw new Error('Corruption control requires a main-only private SQLite copy.');
    reader = new Database(copy.destination, { readonly: true, fileMustExist: true });
    const rootPage = reader.prepare("SELECT rootpage FROM sqlite_master WHERE name='sensor_node_credentials'").get().rootpage;
    const pageSize = reader.pragma('page_size', { simple: true });
    reader.close();
    reader = null;
    const fd = fs.openSync(copy.destination, 'r+');
    try { fs.writeSync(fd, Buffer.from([0]), 0, 1, (rootPage - 1) * pageSize); } finally { fs.closeSync(fd); }
    let corruptionRejected = false;
    try {
      reader = new Database(copy.destination, { readonly: true, fileMustExist: true });
      corruptionRejected = reader.pragma('quick_check', { simple: true }) !== 'ok';
    } catch (_) { corruptionRejected = true; }
    finally { reader?.close(); reader = null; }
    if (!corruptionRejected) throw new Error('Corrupt private SQLite copy passed quick_check.');
    snapshot.finish();
    if (tracked.createdDirectories.some(directory => fs.existsSync(directory))) throw new Error('Owned private copy remained after finish.');
    return { corruptionRejected: true, sourcePreserved: true };
  } catch (_) {
    try { reader?.close(); } catch (_) { /* The fixture owns the handle. */ }
    try { snapshot?.close(); } catch (_) { /* Keep uncertain cleanup out of evidence. */ }
    throw boundedRefusal('CORRUPT_PRIVATE_COPY');
  }
}

test('real SQLite offline fixture binds both WAL databases and every consumed input to one disposable epoch', async () => {
  expect(sqliteVersion).toBe('12.11.1');
  const value = fixture();
  const expected = bindExpectedGeneration(value);
  const before = sourceState(value);
  const capture = runBoundedCapture(value, expected);
  expect(capture).toMatchObject({ scope: FIXTURE_SCOPE, productionAvailabilityClaim: false,
    epoch: expected.epoch, coordinator: { participants: expected.participants, settled: expected.participants },
    pending: [], cut: { pending: [], optionalJson: { baselineMarkdown: 'absent', terrariumManifest: 'absent' },
      configuration: { fixtureEpoch: expected.epoch, sha256: expect.stringMatching(/^[a-f0-9]{64}$/) },
      sqliteSourceSha256: { [value.authDb]: expect.stringMatching(/^[a-f0-9]{64}$/),
        [`${value.authDb}-wal`]: expect.stringMatching(/^[a-f0-9]{64}$/),
        [value.sensorAuthorityDb]: expect.stringMatching(/^[a-f0-9]{64}$/),
        [`${value.sensorAuthorityDb}-wal`]: expect.stringMatching(/^[a-f0-9]{64}$/) } },
    database: { committedRowsVisible: true,
      integrity: ['ok', 'ok'], foreignKeysClear: true, walGroups: [true, true] } });
  expect(capture.cut.configSha256).toBe(sha256(Buffer.from(expected.configJson)));
  expect(capture.semantic).toMatchObject({ proofVersion: 3 });
  expect(capture.semantic.semanticHash).toMatch(/^[a-f0-9]{64}$/);
  const fixedProbe = await runCurrentInlineProbe(value);
  expect(fixedProbe).toMatchObject({ proofVersion: 3, readOnly: true, compatible: true,
    migrationRequired: false, pending: false, marker: 'compatible', baseline: 'compatible', database: 'compatible' });
  expect(sourceState(value)).toEqual(before);
});

test('mixed JSON and database generations refuse before a disposable capture can emit proof', () => {
  const value = fixture();
  const expected = bindExpectedGeneration(value);
  writeJsonGeneration(value, 'cut-00000002');
  expect(JSON.parse(readBoundedFile(value.registryFile).toString('utf8')).fixture_epoch).toBe('cut-00000002');
  expect(value.generation.epoch).toBe('cut-00000001');
  expect(() => runBoundedCapture(value, expected)).toThrow(expect.objectContaining({
    code: 'DELIVERY_CAPTURE_REFUSED', reason: 'PREBOUND_SCOPE_MISMATCH'
  }));
});

test.each([
  ['pending journal appearance', value => {
    fs.writeFileSync(path.join(value.notesDir, 'terrariums.json.publication-journal'), '{}');
  }],
  ['consumed probe configuration mutation', value => {
    value.config.installationTimezone = 'Etc/GMT';
  }]
])('%s at the deterministic SQLite-copy boundary refuses without proof', (_name, mutate) => {
  const value = fixture();
  const expected = bindExpectedGeneration(value);
  let fired = false;
  expect(() => runBoundedCapture(value, expected, { hooks: {
    onCopyChunk({ group, kind }) {
      if (fired || group !== 'auth' || kind !== 'main') return;
      fired = true;
      mutate(value);
    }
  } })).toThrow(expect.objectContaining({ code: 'DELIVERY_CAPTURE_REFUSED', reason: 'POST_COPY_SCOPE_MISMATCH' }));
  expect(fired).toBe(true);
});

test('same-size restored-mtime JSON mutation at a named SQLite-copy boundary refuses without proof', () => {
  const value = fixture();
  const registry = value.registryFile;
  const fixedTimestampSeconds = 1_700_000_000;
  fs.utimesSync(registry, fixedTimestampSeconds, fixedTimestampSeconds);
  const expected = bindExpectedGeneration(value);
  const before = fs.statSync(registry);
  expect(Number.isInteger(before.mtimeMs)).toBe(true);
  const nextBytes = Buffer.from(expected.json.registry);
  const epochStart = nextBytes.indexOf(Buffer.from(expected.epoch));
  nextBytes[epochStart + expected.epoch.length - 1] = '2'.charCodeAt(0);
  let fired = false;
  expect(() => runBoundedCapture(value, expected, { hooks: {
    onCopyChunk({ group, kind }) {
      if (fired || group !== 'auth' || kind !== 'main') return;
      fired = true;
      fs.writeFileSync(registry, nextBytes);
      fs.utimesSync(registry, fixedTimestampSeconds, fixedTimestampSeconds);
    }
  } })).toThrow(expect.objectContaining({ code: 'DELIVERY_CAPTURE_REFUSED', reason: 'POST_COPY_SCOPE_MISMATCH' }));
  const after = fs.statSync(registry);
  expect(fired).toBe(true);
  expect(after.size).toBe(before.size);
  expect(after.mtimeMs).toBe(before.mtimeMs);
  expect(readBoundedFile(registry)).not.toEqual(expected.json.registry);
});

test('a known SQLite commit by an uncoordinated writer during copy is a bounded refusal', () => {
  const value = fixture();
  const expected = bindExpectedGeneration(value);
  const uncoordinatedWriter = 'uncoordinated-copy-boundary-writer';
  expect(value.coordinator.participants).not.toContain(uncoordinatedWriter);
  let fired = false;
  expect(() => runBoundedCapture(value, expected, { hooks: {
    onCopyChunk({ group, kind }) {
      if (fired || group !== 'auth' || kind !== 'main') return;
      fired = true;
      const writer = new Database(value.authDb);
      writer.pragma('wal_autocheckpoint = 0');
      writer.prepare('INSERT INTO user(id,name,email,emailVerified,createdAt,updatedAt) VALUES(?,?,?,?,?,?)')
        .run('uncoordinated-row', 'Uncoordinated synthetic writer', 'uncoordinated@example.test', 0,
          value.migrationInstant, value.migrationInstant);
      writer.close();
    }
  } })).toThrow(expect.objectContaining({ code: 'DELIVERY_CAPTURE_REFUSED', reason: 'SQLITE_INTERVAL_REFUSED' }));
  expect(fired).toBe(true);
});

test('checkpoint and main-file replacement at named copy cuts refuse under the existing SQLite interval helper', () => {
  const checkpointFixture = fixture();
  closeReaders(checkpointFixture);
  const checkpointWriter = new Database(checkpointFixture.sensorAuthorityDb);
  checkpointWriter.pragma('wal_autocheckpoint = 0');
  checkpointWriter.prepare('UPDATE sensor_node_credentials SET revoked_at_ms=3 WHERE credential_id=?')
    .run(checkpointFixture.generation.rows.authority.credentialId);
  checkpointFixture.generation.rows.authority.revokedAtMs = 3;
  checkpointFixture.databases.push(checkpointWriter);
  checkpointFixture.coordinator.participants.push('checkpoint-control-writer');
  checkpointFixture.coordinator.settled.push('checkpoint-control-writer');
  const checkpointExpected = bindExpectedGeneration(checkpointFixture);
  let checkpointed = false;
  expect(() => runBoundedCapture(checkpointFixture, checkpointExpected, { hooks: {
    onCopyStart({ group, kind }) {
      if (checkpointed || group !== 'authority' || kind !== 'main') return;
      checkpointWriter.pragma('wal_checkpoint(TRUNCATE)');
      checkpointed = true;
    }
  } })).toThrow(expect.objectContaining({ code: 'DELIVERY_CAPTURE_REFUSED', reason: 'SQLITE_INTERVAL_REFUSED' }));
  expect(checkpointed).toBe(true);

  const replacementFixture = fixture();
  const replacementExpected = bindExpectedGeneration(replacementFixture);
  let replaced = false;
  expect(() => runBoundedCapture(replacementFixture, replacementExpected, { hooks: {
    onCopyStart({ source, group, kind }) {
      if (replaced || group !== 'authority' || kind !== 'main') return;
      const replacement = `${source}.replacement`;
      fs.copyFileSync(source, replacement);
      fs.renameSync(replacement, source);
      replaced = true;
    }
  } })).toThrow(expect.objectContaining({ code: 'DELIVERY_CAPTURE_REFUSED', reason: 'SQLITE_INTERVAL_REFUSED' }));
  expect(replaced).toBe(true);
});

test('a real active WAL writer control exposes committed rows and hides its uncommitted tail on the private copy', () => {
  // This is a separate SQLite-only control after the offline generation writers have settled; it emits no cross-root proof.
  const value = fixture();
  const expected = bindExpectedGeneration(value);
  const writer = new Database(value.sensorAuthorityDb);
  writer.pragma('cache_size = 1');
  writer.pragma('cache_spill = ON');
  writer.pragma('temp_store = MEMORY');
  writer.pragma('wal_autocheckpoint = 0');
  const insert = writer.prepare('INSERT INTO sensor_node_credentials(credential_id,node_id,state,created_at_ms,revoked_at_ms) VALUES(?,?,?,?,NULL)');
  const walBefore = fs.readFileSync(`${value.sensorAuthorityDb}-wal`);
  writer.exec('BEGIN IMMEDIATE');
  const payload = 'x'.repeat(2048);
  for (let index = 0; index < 400; index++) {
    insert.run(`tail-${index}`, `tail-node-${index}:${payload}`, 'revoked', index);
  }
  expect(writer.inTransaction).toBe(true);
  expect(writer.prepare("SELECT count(*) AS count FROM sensor_node_credentials WHERE credential_id GLOB 'tail-*'").get().count)
    .toBe(400);
  expect(fs.readFileSync(`${value.sensorAuthorityDb}-wal`).length).toBeGreaterThan(walBefore.length);
  const before = sourceState(value);
  let snapshot;
  let copy;
  let reader;
  try {
    snapshot = beginCommonSnapshot({ config: value.config, osImpl: tempOs });
    copy = privateDatabaseCopy(snapshot, value.sensorAuthorityDb, value.authDb);
    reader = new Database(copy.destination, { readonly: true, fileMustExist: true });
    const committed = reader.prepare('SELECT credential_id FROM sensor_node_credentials WHERE credential_id=?')
      .get(expected.rows.authority.credentials[0].credentialId);
    const tails = reader.prepare("SELECT credential_id FROM sensor_node_credentials WHERE credential_id GLOB 'tail-*'").all();
    expect(committed).toBeDefined();
    expect(tails).toEqual([]);
    expect(reader.pragma('quick_check', { simple: true })).toBe('ok');
    expect(reader.pragma('foreign_key_check')).toEqual([]);
    reader.close(); reader = null;
    snapshot.finish();
    expect(writer.inTransaction).toBe(true);
    expect(sourceState(value)).toEqual(before);
  } finally {
    reader?.close();
    snapshot?.close();
    if (writer.inTransaction) writer.exec('ROLLBACK');
    writer.close();
  }
});

test('corruption in a private main-only copy fails native quick_check and preserves its disposable source', () => {
  const value = fixture({ journalMode: 'DELETE' });
  const expected = bindExpectedGeneration(value);
  expect(expected.epoch).toBe(value.generation.epoch);
  const before = sourceState(value);
  expect(copyAndCorruptPrivateAuthority(value)).toEqual({ corruptionRejected: true, sourcePreserved: true });
  expect(sourceState(value)).toEqual(before);
});

test('unknown private cleanup replacement refuses and never deletes the foreign sentinel', () => {
  const value = fixture({ journalMode: 'DELETE' });
  bindExpectedGeneration(value);
  const tracked = trackedFs();
  let snapshot, cleanupArmed = false, cleanupChecks = 0, deleteAttempted = false;
  tracked.fsImpl.lstatSync = (file, ...args) => {
    if (cleanupArmed && file === ownedDirectory) cleanupChecks++;
    return fs.lstatSync(file, ...args);
  };
  tracked.fsImpl.rmSync = (file, ...args) => {
    if (file === ownedDirectory) deleteAttempted = true;
    return fs.rmSync(file, ...args);
  };
  let ownedDirectory;
  let movedDirectory;
  let foreignSentinel;
  let refusal;
  try {
    snapshot = beginCommonSnapshot({ config: value.config, fsImpl: tracked.fsImpl, osImpl: tempOs });
    const privateCopy = privateDatabaseCopy(snapshot, value.sensorAuthorityDb, value.authDb);
    const authorityReader = new Database(privateCopy.destination, { readonly: true, fileMustExist: true });
    try {
      if (authorityReader.pragma('quick_check', { simple: true }) !== 'ok' || authorityReader.pragma('foreign_key_check').length) {
        throw new Error('Authority private fixture copy failed native validation.');
      }
    } finally { authorityReader.close(); }
    ownedDirectory = privateCopy.directory;
    movedDirectory = `${ownedDirectory}.moved`;
    fs.renameSync(ownedDirectory, movedDirectory);
    fs.mkdirSync(ownedDirectory, { mode: 0o700 });
    foreignSentinel = path.join(ownedDirectory, 'foreign-sentinel');
    fs.writeFileSync(foreignSentinel, 'not-owned-by-the-capture');
    cleanupArmed = true;
    const checksBeforeFinish = cleanupChecks;
    try { snapshot.finish(); } catch (error) { refusal = error; }
    expect(refusal).toBeInstanceOf(Error);
    expect(refusal.message).toBe('SQLite snapshot refused.');
    expect(cleanupChecks).toBeGreaterThan(checksBeforeFinish);
    expect(deleteAttempted).toBe(false);
    try { snapshot.close(); } catch (_) { /* Cleanup uncertainty remains visible; test-owned cleanup follows. */ }
    expect(fs.readFileSync(foreignSentinel, 'utf8')).toBe('not-owned-by-the-capture');
    expect(fs.existsSync(movedDirectory)).toBe(true);
  } finally {
    try { snapshot?.close(); } catch (_) { /* Test-owned paths are cleaned below. */ }
    if (ownedDirectory) fs.rmSync(ownedDirectory, { recursive: true, force: true });
    if (movedDirectory) fs.rmSync(movedDirectory, { recursive: true, force: true });
  }
});

test('production observational helper succeeds across a JSON-only change but emits no cross-root proof', () => {
  const value = fixture();
  const expected = bindExpectedGeneration(value);
  const databaseInputsBefore = sourceState(value).filter(([file]) => file === value.authDb ||
    file.startsWith(`${value.authDb}-`) || file === value.sensorAuthorityDb || file.startsWith(`${value.sensorAuthorityDb}-`));
  const registry = value.registryFile;
  let changed = false;
  const observation = runUnqualifiedObservation(value, { onCopyChunk({ group, kind }) {
    if (changed || group !== 'auth' || kind !== 'main') return;
    const bytes = Buffer.from(readBoundedFile(registry));
    const index = bytes.indexOf(Buffer.from(expected.epoch));
    bytes[index + expected.epoch.length - 1] = '2'.charCodeAt(0);
    fs.writeFileSync(registry, bytes);
    changed = true;
  } });
  const currentRegistry = JSON.parse(readBoundedFile(registry).toString('utf8'));
  expect(changed).toBe(true);
  expect(currentRegistry.fixture_epoch).toBe('cut-00000002');
  expect(value.generation.epoch).toBe('cut-00000001');
  expect(observation.result.registry.default_terrarium).toBe(value.terrariumId);
  expect(observation.semanticEvidence).toBeNull();
  const databaseInputsAfter = sourceState(value).filter(([file]) => file === value.authDb ||
    file.startsWith(`${value.authDb}-`) || file === value.sensorAuthorityDb || file.startsWith(`${value.sensorAuthorityDb}-`));
  expect(databaseInputsAfter).toEqual(databaseInputsBefore);
});
