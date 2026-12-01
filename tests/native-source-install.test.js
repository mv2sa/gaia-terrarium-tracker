'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { FILE, readMarker } = require('../lib/app-data-format-marker-core');
const { run } = require('../scripts/initialize-source-install-marker');
const { launchServer, stopServer, assertLoopbackListener, makeServerFixtureRoot } = require('./helpers/gaia-http-process');
const { createResidentLifecycleService } = require('../lib/services/resident-lifecycle');
const { registryPlanSha256, registryRepairSetSha256 } = require('../lib/restore-job/registry-publication-proof');
const registryRestoreProof = require('../lib/restore-job/registry-publication-proof');
const { createRegistryRestoreRecovery } = require('../lib/restore-job/registry-recovery');
const { restoreJobPaths, restoreLockPath } = require('../lib/restore-jobs');

let root, environment, options;

beforeEach(() => {
  root = makeServerFixtureRoot('gaia-native-install-');
  const data = path.join(root, 'state');
  fs.mkdirSync(data, { mode: 0o700 });
  const dirs = {
    NOTES_DIR: 'notes',
    RESIDENT_PROFILE_AUTHORITY_DIR: 'resident-profile-authority',
    DEMO_NOTES_DIR: 'demo-notes',
    TIMELAPSE_DIR: 'timelapse',
    SENSOR_AUTHORITY_DIR: 'sensor-authority',
    EVERGREEN_INSTALLATION_STATE_DIR: 'evergreen-installation-state',
    MEDIA_QUALITY_CACHE_DIR: 'media-quality-cache',
    BACKUP_EXPORT_STAGING_DIR: 'backup-export-staging',
    BACKUP_RESTORE_STAGING_DIR: 'backup-restore-staging',
    UPLOAD_STAGING_DIR: 'upload-staging',
    TMPDIR: 'tmp'
  };
  environment = { PATH: '', NODE_ENV: 'production', PI_API_URL: '', TZ: 'Etc/UTC',
    PORT: '0', BIND_HOST: '127.0.0.1' };
  for (const [key, name] of Object.entries(dirs)) {
    environment[key] = path.join(data, name);
    fs.mkdirSync(environment[key], { mode: 0o700 });
  }
  options = { argv: ['--native', '--apply'], cwd: root, environment };
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

test.each([['--native'], ['--native --apply'], ['--native', '--apply', '--other']].map(argv => [argv]))(
  'refuses native initialization without the exact write flags (%p)', argv => {
    expect(() => run({ ...options, argv })).toThrow('Fresh source initialization refused');
    expect(fs.readdirSync(environment.EVERGREEN_INSTALLATION_STATE_DIR)).toEqual([]);
  }
);

test.each([
  ['GAIA_RESTORED_JOB', 'restored-job.json'],
  ['PI_API_URL', 'http://pi.example.test'],
  ['NODE_ENV', 'test'],
  ['NOTES_DIR', 'state/notes'],
  ['DEMO_NOTES_DIR', undefined],
  ['UPLOAD_STAGING_DIR', '/tmp'],
  ['PUBLIC_DIR', 'unexpected-public']
])('refuses unsupported manual-only configuration for %s', (key, value) => {
  expect(() => run({ ...options, environment: { ...environment, [key]: value } })).toThrow();
  expect(fs.readdirSync(environment.EVERGREEN_INSTALLATION_STATE_DIR)).toEqual([]);
});

test('refuses aliased configuration paths', () => {
  environment.DEMO_NOTES_DIR = environment.NOTES_DIR;
  expect(() => run(options)).toThrow();
  expect(fs.readdirSync(environment.EVERGREEN_INSTALLATION_STATE_DIR)).toEqual([]);
});

test('refuses a symlinked parent even when all roots otherwise match', () => {
  const parent = path.dirname(environment.NOTES_DIR);
  const alias = path.join(root, 'alias');
  fs.symlinkSync(parent, alias);
  const aliased = Object.fromEntries(Object.entries(environment).map(([key, value]) =>
    [key, value.replace(`${parent}/`, `${alias}/`)]));
  expect(() => run({ ...options, environment: aliased })).toThrow();
  expect(fs.readdirSync(environment.EVERGREEN_INSTALLATION_STATE_DIR)).toEqual([]);
});

test('refuses a nonprivate native root', () => {
  fs.chmodSync(environment.BACKUP_EXPORT_STAGING_DIR, 0o750);
  expect(() => run(options)).toThrow();
  expect(fs.readdirSync(environment.EVERGREEN_INSTALLATION_STATE_DIR)).toEqual([]);
});

test('refuses a writable staging ancestor before installing the marker', () => {
  fs.chmodSync(root, 0o770);
  expect(() => run(options)).toThrow(expect.objectContaining({ code: 'BACKUP_EXPORT_STAGING_UNSAFE' }));
  expect(fs.readdirSync(environment.EVERGREEN_INSTALLATION_STATE_DIR)).toEqual([]);
});

test('refuses unexpected entries beside the native roots', () => {
  fs.mkdirSync(path.join(root, 'state', 'old-install'));
  expect(() => run(options)).toThrow();
  expect(fs.readdirSync(environment.EVERGREEN_INSTALLATION_STATE_DIR)).toEqual([]);
});

test.each([
  ['NOTES_DIR', 'terrariums.json'],
  ['EVERGREEN_INSTALLATION_STATE_DIR', FILE],
  ['TMPDIR', '.leftover']
])('preserves preexisting %s data (%s)', (key, name) => {
  const file = path.join(environment[key], name);
  fs.writeFileSync(file, 'preexisting');
  expect(() => run(options)).toThrow();
  expect(fs.readFileSync(file, 'utf8')).toBe('preexisting');
  expect(fs.existsSync(path.join(environment.EVERGREEN_INSTALLATION_STATE_DIR, FILE)))
    .toBe(key === 'EVERGREEN_INSTALLATION_STATE_DIR');
});

function request(port, route, { body, cookie } = {}) {
  return fetch(`http://127.0.0.1:${port}${route}`, {
    method: body ? 'POST' : 'GET',
    signal: AbortSignal.timeout(5000),
    headers: { ...(body && { 'Content-Type': 'application/json' }), ...(cookie && { Cookie: cookie }) },
    body: body && JSON.stringify(body)
  });
}

function pendingRestoreFixture(phase) {
    // Native initialization only accepts an empty synthetic installation.
    run(options);
    const notesDir = environment.NOTES_DIR;
    const stage = environment.BACKUP_RESTORE_STAGING_DIR;
    const id = '12345678-1234-4123-8123-123456789abc';
    const token = 'b'.repeat(48);
    const archive = Buffer.from('synthetic staged archive');
    const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
    const sourceEntry = { id: 'alpha', name: 'Before', has_camera: false, has_sensors: false };
    const targetEntry = { ...sourceEntry, name: 'After' };
    const source = { default_terrarium: 'alpha', terrariums: [sourceEntry] };
    const target = { default_terrarium: 'alpha', terrariums: [targetEntry] };
    const sourceBytes = Buffer.from(JSON.stringify(source, null, 2));
    const targetBytes = Buffer.from(JSON.stringify(target, null, 2));
    const registryFile = path.join(notesDir, 'terrariums.json');
    fs.writeFileSync(registryFile, phase === 'pending WAL target' ? targetBytes : sourceBytes, { mode: 0o600 });
    const plan = { repairIds: ['alpha'], expected: { alpha: sourceEntry }, target: { alpha: targetEntry },
      targetRegistry: target, publication: { completed: false },
      topLevel: { default_terrarium: { exists: true, value: 'alpha' },
        target: { default_terrarium: { exists: true, value: 'alpha' } } } };
    const binding = { jobId: id, archiveSha256: hash(archive), mode: 'overwrite',
      lockToken: token, planSha256: registryPlanSha256(plan) };
    const tankDir = path.join(notesDir, 'alpha');
    fs.mkdirSync(tankDir, { mode: 0o700 });
    const p = { terrariumId: 'alpha', terrarium: sourceEntry, notesDir: tankDir,
      baselineJsonFile: path.join(tankDir, 'enclosure_baseline.json'),
      baselineFile: path.join(tankDir, 'enclosure_baseline.txt') };
    const epoch = 'a'.repeat(64);
    const baseline = Buffer.from(JSON.stringify({ schema_version: 2, context_epoch: epoch,
      residents: [], primary_resident_id: null }));
    fs.writeFileSync(p.baselineJsonFile, baseline, { mode: 0o600 });
    const lifecycle = createResidentLifecycleService({ fs, registryRestoreProof });
    lifecycle.prepareRestoreRepairLocked(p, { targetBytes: baseline, expectedRegistry: source,
      targetRegistry: target, registryRestoreBinding: binding });
    const intent = lifecycle.inspectRegistryRestoreRepairIntentLocked(p, binding);
    const repairIntents = [intent];
    const roster = phase !== 'partially prepared without roster';
    const repairSha256 = registryRepairSetSha256(repairIntents);
    const participant = { ...binding, repairSha256, preimageSha256: hash(sourceBytes),
      targetSha256: hash(targetBytes) };
    const job = { id, sha256: binding.archiveSha256, size: archive.length, status: 'interrupted',
      mode: binding.mode, createdAt: Date.now(), filesWritten: [], restoredEpochs: { alpha: epoch },
      registryPlan: plan, registryRestoreAuth: { version: 1, lockToken: token, mode: binding.mode },
      registryRestoreState: { planSha256: binding.planSha256,
        ...(roster ? { repairIntents, repairSha256, participant } : {}) } };
    const paths = restoreJobPaths(stage, id);
    const lockPath = restoreLockPath(stage);
    const walPath = `${registryFile}.publication-journal`;
    const journalPath = path.join(`${p.baselineJsonFile}.restore-repair-journals`, 'alpha.json');
    fs.writeFileSync(paths.uploadPath, archive, { mode: 0o600 });
    fs.writeFileSync(paths.recordPath, JSON.stringify(job), { mode: 0o600 });
    fs.writeFileSync(lockPath, JSON.stringify({ jobId: id, pid: 100, token, startedAt: 1 }), { mode: 0o600 });
    if (roster) fs.writeFileSync(walPath, JSON.stringify({ version: 2,
      registry: targetBytes.toString('base64'), restoreParticipant: participant }), { mode: 0o600 });
    const evidence = [registryFile, paths.uploadPath, paths.recordPath, lockPath, journalPath, ...(roster ? [walPath] : [])];
    const before = evidence.map(file => fs.readFileSync(file));
    return { notesDir, stage, id, hash, source, registryFile, binding, p, lifecycle, participant,
      walPath, journalPath, evidence, before, roster };
}

async function assertPendingRestoreStarts(fixture) {
    const { stage, id, walPath, evidence, before, roster } = fixture;
    let server;
    try {
      server = await launchServer(environment);
      assertLoopbackListener(server.child, server.port);
      const status = await request(server.port, '/api/auth/status');
      expect(status.status).toBe(200);
      expect(await status.json()).toMatchObject({ configured: false, authenticated: false });
      expect(evidence.map(file => fs.readFileSync(file))).toEqual(before);
      expect(fs.existsSync(path.join(stage, `restore-job-${id}.registry-receipt.json`))).toBe(false);
      expect(fs.existsSync(walPath)).toBe(roster);
    } finally {
      await stopServer(server?.child);
    }
}

test.each(['pending WAL preimage', 'pending WAL target', 'partially prepared without roster'])(
  'typed restore pending preserves owned evidence at startup: %s', async phase => {
    await assertPendingRestoreStarts(pendingRestoreFixture(phase));
  }, 45000);

test('typed restore pending rejects a foreign intent after a successful control startup', async () => {
  const fixture = pendingRestoreFixture('foreign intent');
  await assertPendingRestoreStarts(fixture);
  const { journalPath, lifecycle, p, binding, evidence } = fixture;
  const record = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
  record.registry_restore_binding.lockToken = 'c'.repeat(48);
  fs.writeFileSync(journalPath, JSON.stringify(record));
  expect(() => lifecycle.inspectRegistryRestoreRepairIntentLocked(p, binding))
    .toThrow(expect.objectContaining({ code: 'RESTORE_REGISTRY_PROOF_REQUIRED' }));
  const negativeEvidence = evidence.map(file => fs.readFileSync(file));
  await expect(launchServer(environment)).rejects.toThrow();
  expect(evidence.map(file => fs.readFileSync(file))).toEqual(negativeEvidence);
}, 45000);

test('typed restore pending rejects a third registry state after a successful control startup', async () => {
  const fixture = pendingRestoreFixture('third registry state');
  await assertPendingRestoreStarts(fixture);
  const { registryFile, source, stage, notesDir, participant, hash, evidence } = fixture;
  fs.writeFileSync(registryFile, JSON.stringify({ ...source, extra: 'third state' }));
  const recovery = createRegistryRestoreRecovery({ stagingDir: stage, notesDir,
    readRegistryPublicationState: () => ({ kind: 'restore', participant }),
    readRegistrySnapshot: () => {
      const bytes = fs.readFileSync(registryFile);
      return { registry: JSON.parse(bytes), sha256: hash(bytes) };
    } });
  expect(() => recovery.probe()).toThrow(expect.objectContaining({ code: 'RESTORE_REGISTRY_PROOF_REQUIRED' }));
  const negativeEvidence = evidence.map(file => fs.readFileSync(file));
  await expect(launchServer(environment)).rejects.toThrow();
  expect(evidence.map(file => fs.readFileSync(file))).toEqual(negativeEvidence);
}, 45000);

test('native command, Owner setup, and manual enclosure survive a loopback-only restart', async () => {
  const script = path.resolve(__dirname, '../scripts/initialize-source-install-marker.js');
  const initialized = spawnSync(process.execPath, [script, '--native', '--apply'], {
    cwd: root, env: environment, encoding: 'utf8', timeout: 5000
  });
  expect(initialized.error).toBeUndefined();
  expect(initialized.stderr).toBe('');
  expect(initialized.status).toBe(0);
  const stateDir = environment.EVERGREEN_INSTALLATION_STATE_DIR;
  const marker = readMarker({ stateDir });
  expect(marker).toMatchObject({ app_data_format_version: 2, initialized_from: 'fresh_source_install' });
  expect(fs.statSync(path.join(stateDir, FILE)).mode & 0o777).toBe(0o600);

  let server;
  try {
    server = await launchServer(environment);
    assertLoopbackListener(server.child, server.port);

    const status = await request(server.port, '/api/auth/status');
    expect(await status.json()).toMatchObject({ configured: false, authenticated: false });
    const setupToken = fs.readFileSync(path.join(environment.NOTES_DIR, 'setup-token.txt'), 'utf8').trim();
    const password = 'Synthetic-Owner-Password-123!';
    const setup = await request(server.port, '/api/auth/setup', { body: {
      setupToken, email: 'native-owner@example.test', username: 'NativeOwner', password, confirmPassword: password
    } });
    expect(setup.status).toBe(200);
    expect(await setup.json()).toMatchObject({ configured: true, user: { role: 'owner' } });
    const cookie = setup.headers.getSetCookie()[0].split(';')[0];

    const created = await request(server.port, '/api/terrariums', { cookie, body: {
      name: 'Native enclosure', species: 'Synthetic species', has_camera: false, has_sensors: false
    } });
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({ created: 'native-enclosure' });

    expect(await stopServer(server.child)).toEqual([0, null]);
    server = await launchServer(environment);
    assertLoopbackListener(server.child, server.port);
    const login = await request(server.port, '/api/auth/login', {
      body: { email: 'native-owner@example.test', password }
    });
    expect(login.status).toBe(200);
    const restartedCookie = login.headers.getSetCookie()[0].split(';')[0];
    const registry = await request(server.port, '/api/terrariums', { cookie: restartedCookie });
    expect(registry.status).toBe(200);
    expect(await registry.json()).toMatchObject({
      needs_setup: false,
      default_terrarium: 'native-enclosure',
      terrariums: [{ id: 'native-enclosure', name: 'Native enclosure', has_camera: false, has_sensors: false }]
    });
    expect(readMarker({ stateDir })).toEqual(marker);
    expect(await stopServer(server.child)).toEqual([0, null]);
  } finally {
    await stopServer(server?.child);
  }
}, 45000);
