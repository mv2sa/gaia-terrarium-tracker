'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, execFileSync } = require('child_process');
const { promisify } = require('util');
const Database = require('better-sqlite3');
const { createCurrentSensorAuthoritySchema } = require('../lib/sensor-authority-current-schema');
const { contextEpoch } = require('../lib/occupancy-authority');
const { canonicalizeBaseline } = require('../lib/legacy-baseline-classifier');
const { readMarker } = require('../lib/app-data-format-marker-core');
const { createBaselineMarkdownRenderer } = require('../scripts/evergreen/baseline-markdown-renderer');
const { probeStartup } = require('../scripts/evergreen/startup-probe');
const { beginCommonSnapshot } = require('../scripts/delivery/deploy-sqlite-snapshot');
const { createSemanticEvidence } = require('../scripts/delivery/deploy-probe-semantics');
const { createProbe } = require('../scripts/delivery/deploy-probe');
const { SQLITE_FAILURE_PREFIX } = require('../scripts/delivery/failure-diagnostic');
const { safeResult } = require('../scripts/delivery/cli-results');

const roots = [];
const databases = [];
const migrationInstant = '2026-01-01T00:00:00.000Z';
const tempOs = { tmpdir: () => '/tmp' };
const authSql = [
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

afterEach(() => {
  databases.splice(0).forEach(database => { if (database.open) database.close(); });
  roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true }));
});

function track(database) { databases.push(database); return database; }

function fixture({ auth = false, authority = true, authorityWal = false, persistentRoot = false } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-deploy-probe-'));
  roots.push(base); fs.chmodSync(base, 0o700);
  const notesDir = path.join(base, 'notes'), stateDir = path.join(base, 'state'), authorityDir = path.join(base, 'authority');
  for (const directory of [notesDir, stateDir, authorityDir]) fs.mkdirSync(directory, { mode: 0o700 });
  const terrariumId = 'synthetic-habitat';
  const terrariumDir = path.join(notesDir, terrariumId);
  fs.mkdirSync(terrariumDir, { mode: 0o700 });
  const legacyBaseline = {
    schema_version: 1,
    primary_resident_id: 'resident-1',
    resident: { id: 'resident-1', name: 'Synthetic resident', active: true },
    residents: [{ id: 'resident-1', name: 'Synthetic resident', active: true }],
    periods: [{ resident_id: 'resident-1', start_at: migrationInstant, end_at: null, primary: true }],
    installation_timezone: 'Etc/UTC',
    provenance: { source: 'synthetic deployment probe fixture' }
  };
  legacyBaseline.context_epoch = contextEpoch(legacyBaseline);
  const baseline = canonicalizeBaseline(legacyBaseline, {
    installationTimezone: 'Etc/UTC', migrationInstant, targetSchemaVersion: 2
  });
  const registry = { default_terrarium: terrariumId, terrariums: [{ id: terrariumId, role: 'animal' }] };
  const registryFile = path.join(notesDir, 'terrariums.json');
  const baselineFile = path.join(terrariumDir, 'enclosure_baseline.json');
  fs.writeFileSync(registryFile, JSON.stringify(registry));
  fs.writeFileSync(baselineFile, JSON.stringify(baseline));
  const markerFile = path.join(stateDir, 'app-data-format.json');
  const marker = { schema_version: 1, app_data_format_version: 2, initialized_from: 'supervised_occupancy_schema_v2',
    initialized_at: migrationInstant, migration_operation_id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    migration_plan_sha256: 'a'.repeat(64) };
  writeMarker(markerFile, marker);

  const authDir = path.join(notesDir, 'auth'), authDb = path.join(authDir, 'auth.db');
  let authWriter = null;
  if (auth) {
    fs.mkdirSync(authDir, { mode: 0o700 });
    authWriter = track(new Database(authDb)); authWriter.exec(authSql); authWriter.pragma('journal_mode = WAL');
    authWriter.pragma('wal_checkpoint(TRUNCATE)');
  }
  const sensorAuthorityDb = path.join(authorityDir, 'sensor-authority.db');
  let authorityWriter = null;
  if (authority) {
    authorityWriter = track(new Database(sensorAuthorityDb));
    createCurrentSensorAuthoritySchema(authorityWriter);
    if (authorityWal) {
      authorityWriter.pragma('journal_mode = WAL');
      authorityWriter.pragma('wal_checkpoint(TRUNCATE)');
    }
  }
  const persistent = persistentRoot ? path.join(base, 'persistent-root') : null;
  if (persistent) fs.mkdirSync(persistent, { mode: 0o700 });
  const config = {
    notesDir, stateDir, authorityState: authority ? 'enabled' : 'disabled', sensorAuthorityDb,
    installationTimezone: 'Etc/UTC', migrationInstant, persistentRoots: persistent ? [{ name: 'synthetic-root', path: persistent }] : []
  };
  return { base, notesDir, stateDir, authorityDir, authDir, authDb, sensorAuthorityDb, registryFile,
    terrariumDir, baselineFile, baseline, legacyBaseline, markerFile, marker, authWriter, authorityWriter,
    persistent, config };
}

function writeMarker(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

function liveRecord(file) {
  let stat;
  try { stat = fs.lstatSync(file, { bigint: true }); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  return { bytes: fs.readFileSync(file), dev: stat.dev, ino: stat.ino, size: stat.size, mtimeNs: stat.mtimeNs,
    ctimeNs: stat.ctimeNs, mode: stat.mode, uid: stat.uid, gid: stat.gid, nlink: stat.nlink };
}

function liveDatabaseState(value) {
  return [value.authDb, `${value.authDb}-wal`, `${value.authDb}-shm`, `${value.authDb}-journal`,
    value.sensorAuthorityDb, `${value.sensorAuthorityDb}-wal`, `${value.sensorAuthorityDb}-shm`,
    `${value.sensorAuthorityDb}-journal`].map(file => [file, liveRecord(file)]);
}

function runStartup(value, overrides = {}) {
  const config = { ...value.config, ...overrides.config };
  const previousTmpdir = process.env.TMPDIR;
  const previousTmpdirFunction = os.tmpdir;
  process.env.TMPDIR = '/tmp';
  os.tmpdir = tempOs.tmpdir;
  let snapshot;
  try {
    snapshot = beginCommonSnapshot({ config, osImpl: tempOs });
    const marker = readMarker({ stateDir: config.stateDir });
    const result = probeStartup({ ...config, requireMarker: true, markerReader: () => marker,
      renderMarkdown: overrides.renderMarkdown || createBaselineMarkdownRenderer(),
      DatabaseImpl: overrides.DatabaseImpl, fsImpl: snapshot.fsImpl });
    const semantic = createSemanticEvidence(result, marker);
    snapshot.finish();
    return { result, marker, semantic };
  } finally {
    try { snapshot?.close(); }
    finally {
      os.tmpdir = previousTmpdirFunction;
      if (previousTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmpdir;
    }
  }
}

function renderFor(value) {
  const environment = {
    NOTES_DIR: value.notesDir,
    EVERGREEN_INSTALLATION_STATE_DIR: value.stateDir,
    SENSOR_AUTHORITY_DIR: value.authorityDir,
    SENSOR_AUTHORITY_ENABLED: value.config.authorityState === 'enabled' ? '1' : '0',
    TZ: 'Etc/UTC'
  };
  return { services: { app: { user: '10001:10001', environment, volumes: [
    { type: 'bind', source: value.notesDir, target: value.notesDir },
    { type: 'bind', source: value.stateDir, target: value.stateDir },
    { type: 'bind', source: value.authorityDir, target: value.authorityDir }
  ] } } };
}

async function runInlineProbe(value, configId = '1', runId, childEnv = {}) {
  let argsSeen;
  const probe = createProbe({ docker: async args => {
    argsSeen = args;
    const position = args.indexOf('-e'), code = args[position + 1];
    return execFileSync(process.execPath, ['-e', code, ...args.slice(position + 2)], {
      cwd: path.resolve('.'), encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { HOME: os.homedir(), LANG: 'C.UTF-8', PATH: process.env.PATH, ...childEnv }
    }).trim();
  }, ...(runId ? { failureContext: { runId } } : {}) });
  const proof = await probe({}, renderFor(value), { config: `sha256:${configId.repeat(64)}`, platform: 'linux/amd64', dataFormat: 2 });
  return { proof, argsSeen };
}

test('fixed inline probe emits explicit domain-bound v3 proof and keeps image config separate', async () => {
  const value = fixture({ auth: true, authorityWal: true });
  const before = liveDatabaseState(value);
  const runId = '11111111-1111-4111-8111-111111111111';
  const first = await runInlineProbe(value, '1', runId);
  const afterFirst = liveDatabaseState(value);
  const second = await runInlineProbe(value, '2');
  const afterSecond = liveDatabaseState(value);
  expect(first.proof).toMatchObject({ proofVersion: 3, readOnly: true, compatible: true,
    migrationRequired: false, pending: false, marker: 'compatible', baseline: 'compatible', database: 'compatible', dataFormat: 2 });
  expect(first.proof.semanticHash).toMatch(/^[a-f0-9]{64}$/);
  expect(first.proof.semanticHash).toBe(second.proof.semanticHash);
  expect(first.proof.imageConfig).not.toBe(second.proof.imageConfig);
  expect(afterFirst).toEqual(before);
  expect(afterSecond).toEqual(before);
  expect(first.argsSeen).toEqual(expect.arrayContaining(['--read-only', '--network', 'none', '--pull', 'never']));
  expect(first.argsSeen).toContain('--tmpfs');
  expect(first.argsSeen[first.argsSeen.indexOf('--tmpfs') + 1]).toBe('/tmp:rw,nosuid,nodev,noexec,size=268435456,mode=1777');
  expect(first.argsSeen.at(-1)).toBe(runId);
  expect(JSON.stringify(first.proof)).not.toContain('stateHash');
});

test('only the bounded fixed-child final-revalidation marker propagates SQLite cause', async () => {
  const value = fixture(), runId = '22222222-2222-4222-8222-222222222222';
  const childDiagnostic = {
    version: 1,
    domain: 'image-deployment',
    stage: 'sqlite-final-verification',
    cause: 'final-revalidation-failed',
    runId,
    outcome: 'failed',
    exitCode: null,
    signal: null,
    cleanupCertain: false
  };
  const primary = Object.assign(new Error('PRIVATE_ERROR_SENTINEL'), {
    code: 1,
    signal: null,
    stdout: Buffer.from(`${SQLITE_FAILURE_PREFIX}${JSON.stringify(childDiagnostic)}`),
    stderr: 'PRIVATE_STDERR_SENTINEL'
  });
  const originalError = primary, originalStdout = primary.stdout, originalStderr = primary.stderr;
  const identity = { config: `sha256:${'1'.repeat(64)}`, platform: 'linux/amd64', dataFormat: 2 };
  const render = renderFor(value);
  const probe = createProbe({ docker: async () => { throw primary; }, failureContext: { runId } });
  await expect(probe({}, render, identity)).rejects.toBe(primary);
  expect(primary).toBe(originalError);
  expect(primary.stdout).toBe(originalStdout);
  expect(primary.stderr).toBe(originalStderr);
  expect(primary.failureDiagnostic).toEqual({ ...childDiagnostic, outcome: 'nonzero', exitCode: 1, cleanupCertain: false,
    probeLeg: 'unknown', sqliteReason: 'unknown', inputRole: 'unknown' });
  const publicResult = safeResult({ ok: false, code: 'DEPLOY_FAILED', failureDiagnostic: primary.failureDiagnostic,
    stdout: primary.stdout, stderr: primary.stderr }, 'deploy plan');
  expect(JSON.stringify(publicResult)).not.toMatch(/PRIVATE_(?:ERROR|STDERR)_SENTINEL/);

  const generic = Object.assign(new Error('final verify failed'), { code: 1, signal: null, stdout: 'PRIVATE_OUTPUT_SENTINEL' });
  const genericProbe = createProbe({ docker: async () => { throw generic; }, failureContext: { runId } });
  await expect(genericProbe({}, render, identity)).rejects.toBe(generic);
  expect(generic.failureDiagnostic).toBeUndefined();
});

test('host probe rejects proxy child errors without inspecting their properties', async () => {
  const value = fixture({ auth: false, authority: false });
  const runId = '22222222-2222-4222-8222-222222222222';
  let traps = 0;
  const primary = new Proxy({}, {
    get() { traps++; throw new Error('proxy get trap'); },
    ownKeys() { traps++; throw new Error('proxy keys trap'); },
    getOwnPropertyDescriptor() { traps++; throw new Error('proxy descriptor trap'); },
    defineProperty() { traps++; throw new Error('proxy define trap'); }
  });
  const probe = createProbe({ docker: async () => { throw primary; }, failureContext: { runId } });
  let failure;
  try { await probe({}, renderFor(value), { config: `sha256:${'1'.repeat(64)}`, platform: 'linux/amd64', dataFormat: 2 }, 'source'); }
  catch (error) { failure = error; }
  expect(failure).toBe(primary);
  expect(traps).toBe(0);
});

test('host probe ignores a proxy child-output buffer without invoking its traps', async () => {
  const value = fixture({ auth: false, authority: false });
  const runId = '22222222-2222-4222-8222-222222222222';
  let traps = 0;
  const output = new Proxy(Buffer.from(`${SQLITE_FAILURE_PREFIX}synthetic`), {
    get() { traps++; throw new Error('proxy buffer get trap'); },
    getOwnPropertyDescriptor() { traps++; throw new Error('proxy buffer descriptor trap'); }
  });
  const primary = Object.assign(new Error('synthetic child failure'), { code: 1, signal: null, stdout: output });
  const probe = createProbe({ docker: async () => { throw primary; }, failureContext: { runId } });
  let failure;
  try {
    await probe({}, renderFor(value), { config: `sha256:${'1'.repeat(64)}`, platform: 'linux/amd64', dataFormat: 2 }, 'source');
  } catch (error) {
    failure = error;
  }
  expect(failure).toBe(primary);
  expect(traps).toBe(0);
});

test('host probe ignores accessor-backed child stdout without invoking its getter', async () => {
  const value = fixture({ auth: false, authority: false });
  const runId = '22222222-2222-4222-8222-222222222222';
  let getterCalls = 0;
  const primary = Object.assign(new Error('synthetic child failure'), { code: 1, signal: null });
  Object.defineProperty(primary, 'stdout', { enumerable: true, get() { getterCalls++; throw new Error('stdout getter'); } });
  const probe = createProbe({ docker: async () => { throw primary; }, failureContext: { runId } });
  let failure;
  try {
    await probe({}, renderFor(value), { config: `sha256:${'1'.repeat(64)}`, platform: 'linux/amd64', dataFormat: 2 }, 'source');
  } catch (error) {
    failure = error;
  }
  expect(failure).toBe(primary);
  expect(getterCalls).toBe(0);
});

test.each(['Uint8Array', 'Buffer'])('host probe avoids backing ArrayBuffer getters for %s stdout', async kind => {
  const value = fixture(), runId = '55555555-5555-4555-8555-555555555555';
  const diagnostic = {
    version: 1, domain: 'image-deployment', stage: 'sqlite-final-verification',
    cause: 'final-revalidation-failed', runId, outcome: 'failed', exitCode: null,
    signal: null, cleanupCertain: false, probeLeg: 'source',
    sqliteReason: 'metadata-size-mismatch', inputRole: 'auth-main'
  };
  const encoded = Buffer.from(`${SQLITE_FAILURE_PREFIX}${JSON.stringify(diagnostic)}`);
  const backing = new ArrayBuffer(encoded.length);
  // Construct and fill the genuine, unpooled view before installing the hostile getter.
  const output = kind === 'Buffer' ? Buffer.from(backing) : new Uint8Array(backing);
  output.set(encoded);
  const originalLength = backing.byteLength;
  let getterCalls = 0;
  Object.defineProperty(backing, 'byteLength', {
    configurable: true,
    get() { getterCalls++; return originalLength; }
  });
  const primary = Object.assign(new Error('synthetic child failure'), { code: 1, signal: null, stdout: output });
  const probe = createProbe({ docker: async () => { throw primary; }, failureContext: { runId } });
  const identity = { config: `sha256:${'1'.repeat(64)}`, platform: 'linux/amd64', dataFormat: 2 };

  await expect(probe({}, renderFor(value), identity, 'source')).rejects.toBe(primary);
  expect(getterCalls).toBe(0);
  expect(primary.stdout).toBe(output);
  expect(primary.failureDiagnostic).toEqual({ ...diagnostic, outcome: 'nonzero', exitCode: 1 });
});

test.each([
  ['final revalidation', false, false, true],
  ['marker emission fault', true, false, false],
  ['snapshot cleanup fault', false, true, true]
])('real fixed child preserves its primary failure with %s', async (_label, failMarker, failCleanup, markerExpected) => {
  const value = fixture();
  value.authorityWriter?.close();
  value.authorityWriter = null;
  const runId = '33333333-3333-4333-8333-333333333333';
  const preload = path.join(value.base, 'mutate-final-snapshot.js');
  fs.writeFileSync(preload, [
    `'use strict';`,
    `const realFs = require('fs');`,
    `const Module = require('module');`,
    `const databasePath = ${JSON.stringify(value.sensorAuthorityDb)};`,
    `let cleanupStarted = false, mutated = false, cleanupFaulted = false;`,
    `const hookedFs = new Proxy(realFs, { get(target, key) {`,
    `  if (key === 'rmSync') return (file, ...args) => { const result = Reflect.apply(target.rmSync, target, [file, ...args]); cleanupStarted = true; return result; };`,
    `  if (key === 'lstatSync') return (file, ...args) => {`,
      `    if (cleanupStarted && !mutated && file === databasePath) { mutated = true; const replacement = databasePath + '.replacement'; realFs.copyFileSync(databasePath, replacement); realFs.renameSync(replacement, databasePath); }`,
    `    return Reflect.apply(target.lstatSync, target, [file, ...args]);`,
    `  };`,
    `  if (key === 'writeSync') return (descriptor, ...args) => {`,
    `    if (descriptor === 1 && process.env.FAIL_MARKER === '1') throw new Error('controlled marker emit fault');`,
    `    return Reflect.apply(target.writeSync, target, [descriptor, ...args]);`,
    `  };`,
    `  if (key === 'closeSync') return (descriptor, ...args) => {`,
    `    const result = Reflect.apply(target.closeSync, target, [descriptor, ...args]);`,
    `    if (mutated && process.env.FAIL_CLEANUP === '1' && !cleanupFaulted) { cleanupFaulted = true; throw new Error('controlled cleanup fault'); }`,
    `    return result;`,
    `  };`,
    `  const result = Reflect.get(target, key, target); return typeof result === 'function' ? result.bind(target) : result;`,
    `} });`,
    `const load = Module._load;`,
    `Module._load = function(request, parent, isMain) { const result = Reflect.apply(load, this, arguments); return request === 'fs' ? hookedFs : result; };`
  ].join('\n'), { mode: 0o600 });

  const identity = { config: `sha256:${'1'.repeat(64)}`, platform: 'linux/amd64', dataFormat: 2 };
  let transportError, originalStdout, originalStderr;
  const execFileAsync = promisify(execFile);
  const probe = createProbe({ failureContext: { runId }, docker: async args => {
    const position = args.indexOf('-e');
    try {
      const { stdout } = await execFileAsync(process.execPath, ['-e', args[position + 1], ...args.slice(position + 2)], {
        cwd: path.resolve('.'),
        encoding: 'utf8',
        maxBuffer: 8 * 1024 * 1024,
        timeout: 30000,
        shell: false,
        env: {
          PATH: process.env.PATH,
          HOME: os.homedir(),
          LANG: 'C.UTF-8',
          TMPDIR: '/tmp',
          NODE_OPTIONS: `--require=${preload}`,
          FAIL_MARKER: failMarker ? '1' : '0',
          FAIL_CLEANUP: failCleanup ? '1' : '0'
        }
      });
      return stdout;
    } catch (error) {
      transportError = error;
      originalStdout = error.stdout;
      originalStderr = error.stderr;
      throw error;
    }
  } });

  let caught;
  try { await probe({}, renderFor(value), identity, 'source'); }
  catch (error) { caught = error; }
  expect(caught).toBe(transportError);
  expect(caught.code).toBe(1);
  expect(caught.signal).toBeNull();
  expect(caught.stdout).toBe(originalStdout);
  expect(caught.stderr).toBe(originalStderr);
  expect(caught.stderr).toContain('SQLite snapshot refused.');
  expect(caught.stdout.startsWith(SQLITE_FAILURE_PREFIX)).toBe(markerExpected);
  if (markerExpected) {
    expect(Buffer.byteLength(caught.stdout)).toBeLessThan(2048);
    const marker = JSON.parse(caught.stdout.slice(SQLITE_FAILURE_PREFIX.length));
    expect(Object.keys(marker)).toEqual(['version', 'domain', 'stage', 'cause', 'runId', 'outcome', 'exitCode', 'signal', 'cleanupCertain',
      'probeLeg', 'sqliteReason', 'inputRole']);
    expect(marker).toMatchObject({ version: 1, domain: 'image-deployment', stage: 'sqlite-final-verification',
      cause: 'final-revalidation-failed', runId, outcome: 'failed', exitCode: null, signal: null,
      cleanupCertain: false, probeLeg: 'source', sqliteReason: 'metadata-ino-mismatch', inputRole: 'authority-main' });
    expect(caught.failureDiagnostic).toMatchObject({ cause: 'final-revalidation-failed', runId,
      outcome: 'nonzero', exitCode: 1, cleanupCertain: false, probeLeg: 'source',
      sqliteReason: 'metadata-ino-mismatch', inputRole: 'authority-main' });
    expect(caught.stdout).not.toContain('"compatible":true');
    const publicResult = safeResult({ ok: false, code: 'DEPLOY_FAILED', failureDiagnostic: caught.failureDiagnostic }, 'deploy plan');
    expect(publicResult.failureDiagnostic).toEqual(caught.failureDiagnostic);
  } else {
    expect(caught.stdout).toBe('');
    expect(caught.failureDiagnostic).toBeUndefined();
  }
});

test('native WAL commit during fixed inline acquisition retains bounded seal diagnostics', async () => {
  const value = fixture({ auth: false, authorityWal: true });
  const runId = '44444444-4444-4444-8444-444444444444';
  const preload = path.join(value.base, 'commit-during-snapshot.js');
  const marker = path.join(value.base, 'acquisition-commit.marker');
  fs.writeFileSync(preload, [
    `'use strict';`,
    `const realFs = require('fs');`,
    `const Module = require('module');`,
    `const Database = require(${JSON.stringify(path.resolve('node_modules/better-sqlite3'))});`,
    `const databasePath = ${JSON.stringify(value.sensorAuthorityDb)};`,
    `const markerPath = ${JSON.stringify(marker)};`,
    `let committed = false;`,
    `const hookedFs = new Proxy(realFs, { get(target, key) {`,
    `  if (key === 'mkdtempSync') return (prefix, ...args) => {`,
    `    const directory = Reflect.apply(target.mkdtempSync, target, [prefix, ...args]);`,
    `    if (!committed && prefix === '/tmp/evergreen-sqlite-probe-') {`,
    `      committed = true; const writer = new Database(databasePath);`,
    `      writer.prepare('INSERT INTO sensor_node_credentials(credential_id,node_id,state,created_at_ms,revoked_at_ms) VALUES(?,?,?,?,?)')`,
    `        .run('during-seal-regression', 'during-seal-node', 'revoked', 1, 2);`,
    `      writer.close(); realFs.writeFileSync(markerPath, 'committed', { mode: 0o600 });`,
    `    }`,
    `    return directory;`,
    `  };`,
    `  const result = Reflect.get(target, key, target); return typeof result === 'function' ? result.bind(target) : result;`,
    `} });`,
    `const load = Module._load;`,
    `Module._load = function(request, parent, isMain) { const result = Reflect.apply(load, this, arguments); return request === 'fs' ? hookedFs : result; };`
  ].join('\n'), { mode: 0o600 });

  let failure;
  try {
    await runInlineProbe(value, '1', runId, { NODE_OPTIONS: `--require=${preload}` });
  } catch (error) { failure = error; }
  if (!fs.existsSync(marker)) throw new Error(`Native acquisition hook did not complete: ${String(failure?.stderr || failure?.message || 'no child failure').slice(0, 1000)}`);
  expect(failure).toBeDefined();
  expect(failure.stderr).toContain('SQLite snapshot refused.');
  expect(failure.stdout.startsWith(SQLITE_FAILURE_PREFIX)).toBe(true);
  const detail = JSON.parse(failure.stdout.slice(SQLITE_FAILURE_PREFIX.length));
  expect(detail).toMatchObject({ stage: 'sqlite-final-verification', cause: 'final-revalidation-failed',
    runId, outcome: 'failed', sqliteReason: 'metadata-size-mismatch', inputRole: 'authority-wal' });
  expect(failure.failureDiagnostic).toMatchObject({ cause: 'final-revalidation-failed', runId,
    probeLeg: 'unknown', sqliteReason: 'metadata-size-mismatch', inputRole: 'authority-wal' });
  expect(failure.stdout).not.toContain('"compatible":true');
});

test('fixed helper source is bounded, no-follow and revalidated across each inline probe', async () => {
  const shortRead = Object.create(fs);
  let closed = 0;
  shortRead.readSync = (fd, buffer, offset, length, position) => {
    return fs.readSync(fd, buffer, offset, Math.min(length, 17), position);
  };
  shortRead.closeSync = fd => { closed++; return fs.closeSync(fd); };
  const shortReadProbe = createProbe({ docker: async () => '{}', fsImpl: shortRead });
  expect(typeof shortReadProbe).toBe('function');
  expect(closed).toBe(2);

  const earlyEof = Object.create(fs);
  earlyEof.readSync = () => 0;
  expect(() => createProbe({ docker: async () => '{}', fsImpl: earlyEof })).toThrow(expect.objectContaining({ deployCode: 'DEPLOY_DRIFT' }));

  const helperPath = path.resolve('scripts/delivery/deploy-sqlite-snapshot.js');
  const baselineBytes = fs.readFileSync(helperPath), grownBytes = Buffer.concat([baselineBytes, Buffer.from('virtual growth')]);
  const growing = Object.create(fs);
  let helperFd = null, armed = false, readBytes = 0;
  growing.openSync = (file, flags, ...args) => {
    const fd = fs.openSync(file, flags, ...args);
    if (file === helperPath) helperFd = fd;
    return fd;
  };
  growing.fstatSync = (fd, options) => {
    const stat = fs.fstatSync(fd, options);
    if (fd !== helperFd) return stat;
    if (!armed) { armed = true; return stat; }
    return new Proxy(stat, { get(target, key) {
      if (key === 'size') return target.size + BigInt(grownBytes.length - baselineBytes.length);
      if (key === 'mtimeNs' || key === 'ctimeNs') return target[key] + 1n;
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
  };
  growing.lstatSync = (file, options) => {
    const stat = fs.lstatSync(file, options);
    if (armed && file === helperPath) return new Proxy(stat, { get(target, key) {
      if (key === 'size') return target.size + BigInt(grownBytes.length - baselineBytes.length);
      if (key === 'mtimeNs' || key === 'ctimeNs') return target[key] + 1n;
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    return stat;
  };
  growing.readFileSync = (file, ...args) => {
    if (file === helperFd) throw new Error('helper FD must use bounded readSync');
    return fs.readFileSync(file, ...args);
  };
  growing.readSync = (fd, buffer, offset, length, position) => {
    if (fd !== helperFd) return fs.readSync(fd, buffer, offset, length, position);
    const count = Math.min(length, grownBytes.length - position);
    grownBytes.copy(buffer, offset, position, position + count);
    readBytes += count;
    return count;
  };
  expect(() => createProbe({ docker: async () => '{}', fsImpl: growing })).toThrow(expect.objectContaining({ deployCode: 'DEPLOY_DRIFT' }));
  expect(readBytes).toBe(baselineBytes.length + 1);
  expect(readBytes).toBeLessThanOrEqual(baselineBytes.length + 1);

  const inaccessible = Object.create(fs);
  inaccessible.realpathSync = file => {
    if (String(file).endsWith('deploy-sqlite-snapshot.js')) throw Object.assign(new Error('synthetic source read denial'), { code: 'EACCES' });
    return fs.realpathSync(file);
  };
  expect(() => createProbe({ docker: async () => '{}', fsImpl: inaccessible })).toThrow(expect.objectContaining({ deployCode: 'DEPLOY_DRIFT' }));

  const tooLarge = Object.create(fs);
  tooLarge.lstatSync = (file, options) => {
    const stat = fs.lstatSync(file, options);
    if (typeof file === 'string' && file.endsWith('deploy-sqlite-snapshot.js')) {
      return new Proxy(stat, { get(target, key) {
        if (key === 'size') return BigInt(256 * 1024 + 1);
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      } });
    }
    return stat;
  };
  expect(() => createProbe({ docker: async () => '{}', fsImpl: tooLarge })).toThrow(expect.objectContaining({ deployCode: 'DEPLOY_DRIFT' }));

  const drift = { active: false }, changing = Object.create(fs);
  changing.lstatSync = (file, options) => {
    const stat = fs.lstatSync(file, options);
    if (drift.active && typeof file === 'string' && /deploy-(?:sqlite-snapshot|probe-semantics)\.js$/.test(file)) {
      return new Proxy(stat, { get(target, key) {
        if (key === 'mtimeNs') return target.mtimeNs + 1n;
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      } });
    }
    return stat;
  };
  const probe = createProbe({ fsImpl: changing, docker: async () => {
    drift.active = true;
    return '{}';
  } });
  const value = fixture();
  await expect(probe({}, renderFor(value), { config: `sha256:${'1'.repeat(64)}`, platform: 'linux/amd64', dataFormat: 2 }))
    .rejects.toMatchObject({ deployCode: 'DEPLOY_DRIFT' });
});

test('inline probe input admission rejects missing or invalid explicit authority environment before Docker', async () => {
  const value = fixture(), docker = jest.fn(async () => '{}');
  const probe = createProbe({ docker });
  const identity = { config: `sha256:${'1'.repeat(64)}`, platform: 'linux/amd64', dataFormat: 2 };
  const missing = { services: { app: { environment: {}, volumes: [] } } };
  await expect(probe({}, missing, identity)).rejects.toMatchObject({ deployCode: 'DEPLOY_COMPATIBILITY' });
  const invalid = renderFor(value);
  invalid.services.app.environment.SENSOR_AUTHORITY_ENABLED = 'yes';
  await expect(probe({}, invalid, identity)).rejects.toMatchObject({ deployCode: 'DEPLOY_COMPATIBILITY' });
  expect(docker).not.toHaveBeenCalled();
});

test('committed auth and authority page growth between plan/review/apply probes preserves the semantic proof', async () => {
  const value = fixture({ auth: true, authorityWal: true });
  const auth = value.authWriter, authority = value.authorityWriter;
  const beforePages = { auth: auth.pragma('page_count', { simple: true }), authority: authority.pragma('page_count', { simple: true }) };
  const beforeBytes = liveDatabaseState(value);
  const planSource = await runInlineProbe(value, '1');
  const planTarget = await runInlineProbe(value, '2');
  expect(planSource.proof.semanticHash).toBe(planTarget.proof.semanticHash);
  expect(liveDatabaseState(value)).toEqual(beforeBytes);

  const addUsers = auth.prepare('INSERT INTO user(id,name,email,emailVerified,createdAt,updatedAt) VALUES(?,?,?,0,?,?)');
  auth.transaction(() => {
    for (let index = 0; index < 1400; index++) {
      addUsers.run(`growth-user-${index}`, `Synthetic keeper ${'x'.repeat(70)}`,
        `growth-${index}@example.test`, migrationInstant, migrationInstant);
    }
  })();
  const addCredentials = authority.prepare('INSERT INTO sensor_node_credentials(credential_id,node_id,state,created_at_ms,revoked_at_ms) VALUES(?,?,?,?,NULL)');
  authority.transaction(() => {
    for (let index = 0; index < 2600; index++) {
      addCredentials.run(`growth-credential-${index}`, `growth-node-${index}`, 'revoked', index);
    }
  })();
  const afterPages = { auth: auth.pragma('page_count', { simple: true }), authority: authority.pragma('page_count', { simple: true }) };
  expect(afterPages.auth).toBeGreaterThan(beforePages.auth);
  expect(afterPages.authority).toBeGreaterThan(beforePages.authority);
  const afterGrowthBeforeProbe = liveDatabaseState(value);
  const reviewBackward = await runInlineProbe(value, '3');
  const applySource = await runInlineProbe(value, '4');
  const applyTarget = await runInlineProbe(value, '5');
  expect(reviewBackward.proof.semanticHash).toBe(planSource.proof.semanticHash);
  expect(applySource.proof.semanticHash).toBe(planSource.proof.semanticHash);
  expect(applyTarget.proof.semanticHash).toBe(planSource.proof.semanticHash);
  expect(liveDatabaseState(value)).toEqual(afterGrowthBeforeProbe);
});

test('the explicit projection excludes only auth/authority page_count and retains every other startup field', () => {
  const value = fixture({ auth: true, authority: true, persistentRoot: true });
  const { result, marker, semantic } = runStartup(value);
  const pageOnly = structuredClone(result);
  pageOnly.auth.page_count += 5;
  pageOnly.authority.page_count += 9;
  expect(createSemanticEvidence(pageOnly, marker)).toEqual(semantic);

  const variants = [
    ['migration instant', current => { current.migration_instant = '2026-01-02T00:00:00.000Z'; }],
    ['migration plan hash', current => { current.migration_plan_sha256 = 'b'.repeat(64); }],
    ['preimage hash', current => { current.migration_preimage_sha256 = 'c'.repeat(64); }],
    ['output hash', current => { current.migration_output_sha256 = 'd'.repeat(64); }],
    ['file record source hash', current => { current.migration_files[0].source_sha256 = 'e'.repeat(64); }],
    ['file record output hash', current => { current.migration_files[0].output_sha256 = 'f'.repeat(64); }],
    ['registry default', current => { current.registry.default_terrarium = 'different-habitat'; }],
    ['auth presence', current => { current.auth = { enabled: false }; }],
    ['authority presence', current => { current.authority = null; }],
    ['auth schema version', current => { current.auth.user_version++; }],
    ['authority schema version', current => { current.authority.user_version++; }],
    ['persistent root identity', current => { current.roots[0].path += '-changed'; }]
  ];
  for (const [, change] of variants) {
    const changed = structuredClone(result); change(changed);
    expect(createSemanticEvidence(changed, marker).semanticHash).not.toBe(semantic.semanticHash);
  }
  const invalid = [
    current => { current.migration_kind = 'unknown'; },
    current => { current.migration_plan_sha256 = 'not-a-digest'; },
    current => { current.migration_files = []; },
    current => { current.migration_files[0].output_sha256 = 'not-a-digest'; },
    current => { current.registry.terrariums = -1; },
    current => { current.auth.user_version = -1; },
    current => { current.authority.page_count = 'volatile'; },
    current => { current.roots = [{ name: 'missing-path' }]; }
  ];
  for (const change of invalid) {
    const changed = structuredClone(result); change(changed);
    expect(() => createSemanticEvidence(changed, marker)).toThrow();
  }
  const changedMarker = { ...marker, migration_operation_id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', migration_plan_sha256: 'b'.repeat(64) };
  expect(createSemanticEvidence(result, changedMarker).semanticHash).not.toBe(semantic.semanticHash);
  expect(() => createSemanticEvidence({ ...result, unreviewedField: true }, marker)).toThrow();
});

test('actual baseline bytes and renderer-derived migration output invalidate semantic evidence', () => {
  const value = fixture({ authority: false });
  const before = runStartup(value);
  const nextBaseline = structuredClone(value.baseline);
  nextBaseline.provenance.source = 'changed synthetic provenance';
  nextBaseline.context_epoch = contextEpoch(nextBaseline);
  fs.writeFileSync(value.baselineFile, JSON.stringify(nextBaseline));
  const baselineChanged = runStartup(value);
  expect(baselineChanged.semantic.semanticHash).not.toBe(before.semantic.semanticHash);
  const rendererChanged = runStartup(value, { renderMarkdown: () => '# alternate renderer\n' });
  expect(rendererChanged.semantic.semanticHash).not.toBe(baselineChanged.semantic.semanticHash);
});

test.each(['authority-schema', 'foreign-key', 'quick-check', 'auth-schema', 'pending-state', 'legacy-baseline'])('%s drift refuses a fresh inline proof', async kind => {
  const value = fixture({ auth: kind === 'auth-schema', authority: true });
  if (kind === 'authority-schema') {
    value.authorityWriter.close(); value.authorityWriter = null;
    const db = track(new Database(value.sensorAuthorityDb)); db.pragma('user_version = 9'); db.close();
  }
  if (kind === 'foreign-key') {
    value.authorityWriter.pragma('foreign_keys = OFF');
    value.authorityWriter.prepare('INSERT INTO sensor_credential_nonces(credential_id,nonce,expires_at_ms) VALUES(?,?,?)').run('missing-credential', 'orphan', 1);
    value.authorityWriter.close(); value.authorityWriter = null;
  }
  if (kind === 'quick-check') {
    value.authorityWriter.prepare('INSERT INTO sensor_node_credentials(credential_id,node_id,state,created_at_ms,revoked_at_ms) VALUES(?,?,?,?,NULL)')
      .run('corrupt-target', 'corrupt-node', 'revoked', 1);
    const rootPage = value.authorityWriter.prepare("SELECT rootpage FROM sqlite_master WHERE name='sensor_node_credentials'").get().rootpage;
    const pageSize = value.authorityWriter.pragma('page_size', { simple: true });
    value.authorityWriter.close(); value.authorityWriter = null;
    const fd = fs.openSync(value.sensorAuthorityDb, 'r+');
    try { fs.writeSync(fd, Buffer.from([0]), 0, 1, (rootPage - 1) * pageSize); } finally { fs.closeSync(fd); }
  }
  if (kind === 'auth-schema') {
    value.authWriter.close(); value.authWriter = null;
    const db = track(new Database(value.authDb)); db.exec('DROP TABLE passkey'); db.close();
  }
  if (kind === 'pending-state') fs.writeFileSync(path.join(value.notesDir, 'terrariums.json.publication-journal'), '{}');
  if (kind === 'legacy-baseline') fs.writeFileSync(value.baselineFile, JSON.stringify(value.legacyBaseline));
  await expect(runInlineProbe(value)).rejects.toThrow();
});

test('marker provenance drift changes proof; malformed marker refuses before any authority is emitted', async () => {
  const value = fixture();
  const before = await runInlineProbe(value);
  const changed = { ...value.marker, migration_operation_id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', migration_plan_sha256: 'b'.repeat(64) };
  writeMarker(value.markerFile, changed);
  const after = await runInlineProbe(value);
  expect(after.proof.semanticHash).not.toBe(before.proof.semanticHash);
  const restoredMarker = { schema_version: 1, app_data_format_version: 2,
    initialized_from: 'verified_isolated_backup_restore', initialized_at: migrationInstant,
    restore_operation_id: 'cccccccc-cccc-cccc-cccc-cccccccccccc', restore_point_binding: 'c'.repeat(64) };
  writeMarker(value.markerFile, restoredMarker);
  const restored = await runInlineProbe(value);
  expect(restored.proof.semanticHash).not.toBe(after.proof.semanticHash);
  fs.writeFileSync(value.markerFile, '{broken marker');
  await expect(runInlineProbe(value)).rejects.toThrow();
});
