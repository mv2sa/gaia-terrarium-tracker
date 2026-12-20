'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { PIN, PREVIOUS_PIN } = require('../scripts/local-ci/ae02/profile');
const { DEFAULT_COST, BCRYPT_HASH, hashPassword, verifyPassword } = require('../scripts/local-ci/queue/bcrypt');
const { DEFAULT_PORT, DEFAULT_TAILSCALE_PORT, QUEUE_NAME, DAG_NAME, PASSWORD_FILE_NAME,
  LEGACY_PASSWORD_FILE_NAME, TOKEN_SECRET_FILE_NAME, validateProfileSchema, templates, loadProfile,
  renderSystemdUnit, initProfile, migrateProfile, scanProfileProcesses, createQueueTransport,
  probeDaemon } = require('../scripts/local-ci/queue/profile');

const QUEUE_SRC_DIR = path.resolve(__dirname, '../scripts/local-ci/queue');
let root, store, options;

function unlockDirTree(dir) {
  if (!fs.existsSync(dir)) return;
  const st = fs.lstatSync(dir);
  if (!st.isDirectory()) return;
  fs.chmodSync(dir, 0o700);
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const child = fs.lstatSync(full);
    if (child.isDirectory()) unlockDirTree(full);
    else if (child.isFile()) fs.chmodSync(full, 0o600);
  }
}

async function freeEphemeralPort() {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

function writeLegacyBasicProfile(dir, { checkout, scratch, username = 'user_0123456789abcdef',
  password = 'secret_0123456789abcdefghijklmnop', port = 19870 } = {}) {
  fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const sub of ['dags', 'data', 'logs', 'proc', 'queue']) fs.mkdirSync(path.join(dir, sub), { mode: 0o700 });
  const passwordFile = path.join(dir, LEGACY_PASSWORD_FILE_NAME);
  const profile = { binary: '/usr/bin/dagu', passwordFile, port, scratchParent: scratch,
    serviceCheckout: checkout, sha256: PIN, username };
  const q = JSON.stringify;
  const paths = [['dags_dir', 'dags'], ['data_dir', 'data'], ['log_dir', 'logs'],
    ['base_config', 'base.yaml'], ['proc_dir', 'proc'], ['queue_dir', 'queue']];
  const config = `host: 127.0.0.1\nport: ${port}\ncheck_updates: false\nallow_web_upgrade: false\n` +
    'cors_allowed_origins: []\nterminal:\n  enabled: false\ncoordinator:\n  enabled: false\n  health_port: 0\n' +
    'scheduler:\n  port: 0\n  failover_recovery_window: "0s"\npaths:\n' +
    paths.map(([key, name]) => `  ${key}: ${q(`${dir}/${name}`)}\n`).join('') +
    `auth:\n  mode: basic\n  basic:\n    username: ${q(username)}\n` +
    `    password_file: ${q(passwordFile)}\npermissions:\n  write_dags: false\n  run_dags: false\n` +
    `queues:\n  enabled: true\n  config:\n    - name: ${QUEUE_NAME}\n      max_concurrency: 1\n`;
  const workflow = `queue: ${QUEUE_NAME}\nmax_clean_up_time_sec: 180\nretry_policy:\n  limit: 0\nsteps:\n` +
    `  - id: ci_all\n    run: ${q(`/usr/bin/node ${checkout}/scripts/local-ci/queue/cli.js worker`)}\n`;
  fs.writeFileSync(passwordFile, password, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'profile.json'), `${JSON.stringify(profile)}\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'base.yaml'), '{}\n', { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'config.yaml'), config, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'dags', `${DAG_NAME}.yaml`), workflow, { mode: 0o600 });
  return { profile, passwordFile };
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'gaia-queue-'));
  const checkout = path.join(root, 'checkout'), scratch = path.join(root, 'scratch');
  const queueDir = path.join(checkout, 'scripts/local-ci/queue');
  fs.mkdirSync(queueDir, { recursive: true, mode: 0o700 });
  for (const name of ['cli.js', 'profile.js', 'bcrypt.js', 'pin-upgrade.js']) {
    fs.writeFileSync(path.join(queueDir, name), fs.readFileSync(path.join(QUEUE_SRC_DIR, name)), { mode: 0o600 });
  }
  fs.mkdirSync(path.join(checkout, 'scripts/local-ci/ae02'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(checkout, 'scripts/local-ci/ae02/profile.js'),
    fs.readFileSync(path.join(QUEUE_SRC_DIR, '../ae02/profile.js')), { mode: 0o600 });
  fs.mkdirSync(scratch, { mode: 0o700 });
  store = { directory: path.join(root, 'store'), commonDir: root,
    status: () => ({ active: null, blocked: null, requests: [] }) };
  options = { store, binary: '/usr/bin/dagu', serviceCheckout: checkout, scratchParent: scratch,
    homeDir: root, verifyBinary: jest.fn(), resolveCommonDir: () => root };
});
afterEach(() => {
  const profileDir = path.join(store.directory, 'profile');
  const configPath = path.join(profileDir, 'config.yaml');
  if (fs.existsSync(configPath)) fs.chmodSync(configPath, 0o600);
  unlockDirTree(path.join(profileDir, 'users'));
  unlockDirTree(path.join(profileDir, '.init-users-staging'));
  unlockDirTree(path.join(profileDir, '.migrate-users-staging'));
  fs.rmSync(root, { recursive: true, force: true });
});

test('pin upgrade revalidates under lock and inhibits racing startup', async () => {
  const result = initProfile({ ...options, port: await freeEphemeralPort() });
  const profilePath = path.join(result.profileDir, 'profile.json'), configPath = result.config;
  const prior = { ...JSON.parse(fs.readFileSync(profilePath, 'utf8')), sha256: PREVIOUS_PIN };
  fs.writeFileSync(profilePath, `${JSON.stringify(prior)}\n`);
  const originalConfig = fs.readFileSync(configPath, 'utf8');
  const opts = { store, verifyBinary: options.verifyBinary, resolveCommonDir: options.resolveCommonDir,
    probeDaemon: async () => false, scanProcesses: () => ({ status: 'clear' }), apply: true };
  await expect(migrateProfile({ ...opts, acquirePortGuard: async () => {
    fs.appendFileSync(configPath, 'tampered: true\n');
    return async () => {};
  } })).rejects.toThrow('GAIA_QUEUE_PROFILE_TEMPLATE');
  expect(JSON.parse(fs.readFileSync(profilePath, 'utf8'))).toEqual(prior);
  fs.writeFileSync(configPath, originalConfig);
  let racing = false;
  await expect(migrateProfile({ ...opts, scanProcesses: () => ({ status: racing ? 'active' : 'clear' }),
    onMigrationStep: step => { if (step === 'after-pin-config-inhibit') racing = true; }
  })).rejects.toThrow('GAIA_QUEUE_MIGRATE_REFUSED');
  expect(fs.statSync(configPath).mode & 0o777).toBe(0o600);
  expect(JSON.parse(fs.readFileSync(profilePath, 'utf8'))).toEqual(prior);
  expect(fs.existsSync(path.join(result.profileDir, '.migrate-pin.json'))).toBe(false);
});

test.each(['after-pin-config-inhibit', 'after-pin-profile-commit', 'after-pin-config-restore'])(
  'interrupted pin upgrade at %s fails loadProfile closed and recovers cleanly on retry', async crashStep => {
    const result = initProfile({ ...options, port: await freeEphemeralPort() });
    const profilePath = path.join(result.profileDir, 'profile.json'), configPath = result.config;
    const journalPath = path.join(result.profileDir, '.migrate-pin.json');
    const prior = { ...JSON.parse(fs.readFileSync(profilePath, 'utf8')), sha256: PREVIOUS_PIN };
    fs.writeFileSync(profilePath, `${JSON.stringify(prior)}\n`);
    const opts = { store, verifyBinary: options.verifyBinary, resolveCommonDir: options.resolveCommonDir,
      probeDaemon: async () => false, scanProcesses: () => ({ status: 'clear' }) };
    await expect(migrateProfile({ ...opts, apply: true, onMigrationStep: step => {
      if (step === crashStep) throw new Error('SIMULATED_CRASH');
    } })).rejects.toThrow('SIMULATED_CRASH');
    expect(fs.existsSync(journalPath)).toBe(true);
    expect(fs.statSync(configPath).mode & 0o777).toBe(crashStep === 'after-pin-config-restore' ? 0o600 : 0o000);
    expect(JSON.parse(fs.readFileSync(profilePath, 'utf8')).sha256).toBe(crashStep === 'after-pin-config-inhibit' ? PREVIOUS_PIN : PIN);
    expect(() => loadProfile(store, options)).toThrow('GAIA_QUEUE_PROFILE_MIGRATION_INCOMPLETE');
    expect(await migrateProfile(opts)).toMatchObject({ dryRun: true, resumable: true, canMigrate: true, pinUpgrade: true });
    expect(fs.statSync(configPath).mode & 0o777).toBe(crashStep === 'after-pin-config-restore' ? 0o600 : 0o000);
    const recovered = await migrateProfile({ ...opts, apply: true });
    expect(recovered).toMatchObject({ migrated: true, resumable: true, pinUpgrade: true });
    expect(fs.existsSync(journalPath)).toBe(false);
    expect(fs.statSync(configPath).mode & 0o777).toBe(0o600);
    expect(loadProfile(store, options).sha256).toBe(PIN);
  }
);

test('pin upgrade recovery keeps a tampered inhibited config off config.yaml and retries from staged inspect', async () => {
  const result = initProfile({ ...options, port: await freeEphemeralPort() });
  const profilePath = path.join(result.profileDir, 'profile.json'), configPath = result.config;
  const journalPath = path.join(result.profileDir, '.migrate-pin.json');
  const inspectPath = path.join(result.profileDir, '.migrate-pin-config.inspect');
  const originalConfig = fs.readFileSync(configPath, 'utf8');
  const prior = { ...JSON.parse(fs.readFileSync(profilePath, 'utf8')), sha256: PREVIOUS_PIN };
  fs.writeFileSync(profilePath, `${JSON.stringify(prior)}\n`);
  const opts = { store, verifyBinary: options.verifyBinary, resolveCommonDir: options.resolveCommonDir,
    probeDaemon: async () => false, scanProcesses: () => ({ status: 'clear' }) };
  await expect(migrateProfile({ ...opts, apply: true, onMigrationStep: step => {
    if (step === 'after-pin-config-inhibit') throw new Error('SIMULATED_CRASH');
  } })).rejects.toThrow('SIMULATED_CRASH');
  fs.chmodSync(configPath, 0o600);
  fs.appendFileSync(configPath, 'tampered: true\n');
  fs.chmodSync(configPath, 0o000);
  await expect(migrateProfile({ ...opts, apply: true })).rejects.toThrow('GAIA_QUEUE_PROFILE_TEMPLATE');
  expect(fs.existsSync(configPath)).toBe(false);
  expect(fs.statSync(inspectPath).mode & 0o777).toBe(0o000);
  expect(fs.existsSync(journalPath)).toBe(true);
  expect(JSON.parse(fs.readFileSync(profilePath, 'utf8')).sha256).toBe(PREVIOUS_PIN);
  await expect(migrateProfile({ ...opts, apply: true })).rejects.toThrow('GAIA_QUEUE_PROFILE_TEMPLATE');
  fs.chmodSync(inspectPath, 0o600);
  fs.writeFileSync(inspectPath, originalConfig);
  fs.chmodSync(inspectPath, 0o000);
  expect(await migrateProfile({ ...opts, apply: true })).toMatchObject({ migrated: true, resumable: true, pinUpgrade: true });
  expect(fs.existsSync(inspectPath)).toBe(false);
  expect(fs.existsSync(journalPath)).toBe(false);
  expect(fs.statSync(configPath).mode & 0o777).toBe(0o600);
  expect(loadProfile(store, options).sha256).toBe(PIN);
});

test('init and load reject an outdated ae02 profile in the service checkout', () => {
  const file = path.join(options.serviceCheckout, 'scripts/local-ci/ae02/profile.js');
  const original = fs.readFileSync(file, 'utf8');
  const stale = original.replace(PIN, PREVIOUS_PIN);
  fs.writeFileSync(file, stale);
  expect(() => initProfile(options)).toThrow('GAIA_QUEUE_SERVICE_CHECKOUT_OUTDATED');
  fs.writeFileSync(file, original);
  initProfile(options);
  fs.writeFileSync(file, stale);
  expect(() => loadProfile(store, options)).toThrow('GAIA_QUEUE_SERVICE_CHECKOUT_OUTDATED');
});

test('upgrades the previous builtin pin only when the profile and environment are safe', async () => {
  const result = initProfile({ ...options, port: await freeEphemeralPort() });
  const profilePath = path.join(result.profileDir, 'profile.json');
  const profile = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
  const writeProfile = value => fs.writeFileSync(profilePath, `${JSON.stringify(value)}\n`);
  writeProfile({ ...profile, sha256: PREVIOUS_PIN });
  const opts = { store, verifyBinary: options.verifyBinary, resolveCommonDir: options.resolveCommonDir,
    probeDaemon: async () => false, scanProcesses: () => ({ status: 'clear' }) };
  expect(await migrateProfile(opts)).toMatchObject({ pinUpgrade: true, canMigrate: true, fromSha256: PREVIOUS_PIN, toSha256: PIN });
  await expect(migrateProfile({ ...opts, verifyBinary: () => { throw new Error('AE02_BINARY_DIGEST'); } })).rejects.toThrow('AE02_BINARY_DIGEST');
  for (const override of [
    { probeDaemon: async () => true },
    { scanProcesses: () => ({ status: 'unknown' }) },
    { store: { ...store, status: () => ({ active: {}, requests: [] }) } },
  ]) await expect(migrateProfile({ ...opts, ...override, apply: true })).rejects.toThrow('GAIA_QUEUE_MIGRATE_REFUSED');
  for (const file of ['scripts/local-ci/ae02/profile.js', 'scripts/local-ci/queue/pin-upgrade.js']) {
    const target = path.join(options.serviceCheckout, file), contents = fs.readFileSync(target);
    if (file.includes('ae02')) fs.writeFileSync(target, 'old'); else fs.unlinkSync(target);
    expect(await migrateProfile(opts)).toMatchObject({ serviceCheckoutReady: false, canMigrate: false });
    await expect(migrateProfile({ ...opts, apply: true })).rejects.toThrow('GAIA_QUEUE_SERVICE_CHECKOUT_OUTDATED');
    fs.writeFileSync(target, contents, { mode: 0o600 });
  }
  const files = ['config.yaml', 'base.yaml', 'dags/ci-all.yaml', 'builtin-auth.password', 'builtin-auth.token-secret',
    `users/${profile.userId}.json`];
  const before = files.map(file => fs.readFileSync(path.join(result.profileDir, file), 'utf8'));
  expect(await migrateProfile({ ...opts, apply: true })).toMatchObject({ migrated: true, pinUpgrade: true });
  expect(files.map(file => fs.readFileSync(path.join(result.profileDir, file), 'utf8'))).toEqual(before);
  expect(loadProfile(store, options).sha256).toBe(PIN);
  expect(await migrateProfile(opts)).toMatchObject({ alreadyMigrated: true });
  writeProfile({ ...profile, sha256: '0'.repeat(64) });
  await expect(migrateProfile(opts)).rejects.toThrow('GAIA_QUEUE_PROFILE_SCHEMA');
});

test('refuses retired v2.27.0 profiles and unfinished v2.27.0 -> v2.28.1 journals', async () => {
  const retiredV227Pin = 'd8e319e15d3afde8bc7759a19192aba924ff3e23203fc29ce61f92f505fdf9bc';
  const result = initProfile({ ...options, port: await freeEphemeralPort() });
  const profilePath = path.join(result.profileDir, 'profile.json');
  const journalPath = path.join(result.profileDir, '.migrate-pin.json');
  const profile = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
  const writeProfile = value => fs.writeFileSync(profilePath, `${JSON.stringify(value)}\n`);
  const opts = { store, verifyBinary: options.verifyBinary, resolveCommonDir: options.resolveCommonDir,
    probeDaemon: async () => false, scanProcesses: () => ({ status: 'clear' }) };

  // 1. Retired v2.27.0 builtin profile is rejected by both loadProfile and migrateProfile.
  writeProfile({ ...profile, sha256: retiredV227Pin });
  expect(() => loadProfile(store, options)).toThrow('GAIA_QUEUE_PROFILE_SCHEMA');
  await expect(migrateProfile(opts)).rejects.toThrow('GAIA_QUEUE_PROFILE_SCHEMA');

  // 2. Unfinished v2.27.0 -> v2.28.1 pin-upgrade journal is rejected solely for
  // its retired digest pair (profile is valid PREVIOUS_PIN and journal is 0600).
  writeProfile({ ...profile, sha256: PREVIOUS_PIN });
  expect(await migrateProfile(opts)).toMatchObject({ pinUpgrade: true, canMigrate: true });
  fs.writeFileSync(
    journalPath,
    `${JSON.stringify({ version: 1, fromSha256: retiredV227Pin, toSha256: PREVIOUS_PIN })}\n`,
    { mode: 0o600 }
  );
  fs.chmodSync(journalPath, 0o600);
  await expect(migrateProfile(opts)).rejects.toThrow('GAIA_QUEUE_PROFILE_MIGRATION_INCOMPLETE');
  fs.unlinkSync(journalPath);

  // 3. Retired v2.27.0 legacy Basic Auth profile is rejected instead of migrating directly.
  const legacy = { ...profile, passwordFile: path.join(result.profileDir, 'basic-auth.password'), sha256: retiredV227Pin };
  delete legacy.authMode;
  delete legacy.tokenSecretFile;
  delete legacy.userId;
  writeProfile(legacy);
  await expect(migrateProfile(opts)).rejects.toThrow('GAIA_QUEUE_PROFILE_SCHEMA');
});

test('bcrypt matches standard OpenBSD vectors and enforces cost and 72-byte bounds', () => {
  const vectors = [
    ['', '$2a$06$DCq7YPn5Rq63x1Lad4cll.TV4S6ytwfsfvkgY8jIucDrjc8deX1s.'],
    ['a', '$2a$06$m0CrhHm10qJ3lXRY.5zDGO3rS2KdeeWLuGmsfGlMfOxih58VYVfxe'],
    ['abc', '$2a$06$If6bvum7DFjUnE9p2uDeDu0YHzrHM6tf.iqN8.yx.jNN1ILEf7h0i'],
    ['abcdefghijklmnopqrstuvwxyz', '$2a$06$.rCVZVOThsIa97pEDOxvGuRRgzG64bvtJ0938xuqzv18d3ZpQhstC'],
    ['abcdefghijklmnopqrstuvwxyz', '$2a$10$fVH8e28OQRj9tqiDXs1e1uxpsjN0c7II7YPKXua2NAKYvM6iQk7dq'],
    ['~!@#$%^&*()      ~!@#$%^&*()PNBFRD', '$2a$06$fPIsBO8qRqkjj273rfaOI.HtSV9jLDpTbZn782DC6/t7qT67P6FfO'],
  ];
  for (const [password, expected] of vectors) {
    expect(verifyPassword(password, expected)).toBe(true);
    expect(verifyPassword(`${password}x`, expected)).toBe(false);
  }
  expect(verifyPassword('abc', '$2b$06$If6bvum7DFjUnE9p2uDeDu0YHzrHM6tf.iqN8.yx.jNN1ILEf7h0i')).toBe(true);
  const pw72 = `${'A'.repeat(71)}Z`;
  const h72 = hashPassword(pw72, { cost: 6 });
  expect(BCRYPT_HASH.test(h72)).toBe(true);
  expect(DEFAULT_COST).toBe(12);
  expect(verifyPassword(pw72, h72)).toBe(true);
  expect(verifyPassword(`${'A'.repeat(71)}Y`, h72)).toBe(false);
  expect(() => hashPassword('a'.repeat(73), { cost: 6 })).toThrow('GAIA_QUEUE_BCRYPT_PASSWORD');
  expect(() => hashPassword('abc', { cost: 3 })).toThrow('GAIA_QUEUE_BCRYPT_COST');
  expect(() => hashPassword('abc', { cost: 31 })).toThrow('GAIA_QUEUE_BCRYPT_COST');
  expect(() => hashPassword('abc', { cost: 6, salt: Buffer.alloc(8) })).toThrow('GAIA_QUEUE_BCRYPT_SALT');
  expect(verifyPassword('a'.repeat(73), h72)).toBe(false);
  expect(verifyPassword('abc', `$2a$31$${'a'.repeat(53)}`)).toBe(false);
  expect(verifyPassword('abc', 'not-a-hash')).toBe(false);
});

test('initializes and verifies builtin viewer templates without exposing credentials', () => {
  const tokenSecret = 't'.repeat(64);
  const result = initProfile({ ...options, username: 'user_0123456789abcdef',
    password: 'secret_0123456789abcdefghijklmnop', tokenSecret });
  expect(result.port).toBe(DEFAULT_PORT);
  expect(result.tailscalePort).toBe(DEFAULT_TAILSCALE_PORT);
  expect(JSON.stringify(result)).not.toMatch(/user_0123456789abcdef|secret_0123456789abcdefghijklmnop|tttttttt/);
  expect(result.tailscaleServeCommand).toBe('tailscale serve --bg --https=8445 http://127.0.0.1:8845');
  const loaded = loadProfile(store, options);
  expect(loaded.identity).toBe(result.identity);
  expect(loaded.authMode).toBe('builtin');
  expect(loaded.sha256).toBe(PIN);
  expect(loaded.passwordFile).toBe(path.join(result.profileDir, PASSWORD_FILE_NAME));
  expect(loaded.tokenSecretFile).toBe(path.join(result.profileDir, TOKEN_SECRET_FILE_NAME));
  expect(fs.statSync(loaded.passwordFile).mode & 0o777).toBe(0o600);
  expect(fs.statSync(loaded.tokenSecretFile).mode & 0o777).toBe(0o600);
  expect(fs.statSync(path.join(result.profileDir, 'users')).mode & 0o777).toBe(0o500);
  expect(fs.statSync(loaded.userFile).mode & 0o777).toBe(0o400);
  const user = JSON.parse(fs.readFileSync(loaded.userFile, 'utf8'));
  expect(user).toMatchObject({ id: loaded.userId, username: 'user_0123456789abcdef',
    role: 'viewer', workspace_access: { all: true } });
  expect(verifyPassword('secret_0123456789abcdefghijklmnop', user.password_hash)).toBe(true);
  const configText = fs.readFileSync(loaded.config, 'utf8');
  expect(configText).toContain('mode: builtin\n');
  expect(configText).toContain('access_log_mode: none\n');
  expect(configText).toContain('metrics: private\n');
  expect(configText).toContain('write_dags: false\n');
  expect(configText).toContain('run_dags: false\n');
  expect(configText).not.toMatch(/initial_admin|mode: basic/);
  expect(fs.readFileSync(loaded.workflow, 'utf8')).toContain(`queue: ${QUEUE_NAME}\n`);
  expect(fs.readFileSync(loaded.workflow, 'utf8')).not.toMatch(/^name:/m);
  expect(path.basename(loaded.workflow)).toBe(`${DAG_NAME}.yaml`);
  expect(result.systemdUnit).toContain('KillMode=control-group');
  expect(result.systemdUnit).toContain('ConditionUser=!root');
  expect(() => renderSystemdUnit({ binary: '/bin/dagu', configPath: '/config',
    profileDir: '/profile', homeDir: '/root' })).toThrow('GAIA_QUEUE_PROFILE_OWNER');
  expect(result.systemdUnit).not.toMatch(/PrivateTmp|MemoryDenyWriteExecute|Delegate=yes/);
  expect(() => initProfile(options)).toThrow('GAIA_QUEUE_PROFILE_EXISTS');
});

test('initProfile recovers cleanly after a failed first credential write and refuses unknown users dir', async () => {
  const profileDir = path.join(store.directory, 'profile');
  const { writeFileAtomicDurable } = require('../lib/atomic-write');
  // 1. Fail on the very first credential write (builtin-auth.password): users/ is not finalized yet and retry succeeds.
  expect(() => initProfile({
    ...options,
    writeFile: (fsImpl, file, contents, opts) => {
      if (path.basename(file) === PASSWORD_FILE_NAME) throw new Error('EIO_CREDENTIAL_WRITE');
      return writeFileAtomicDurable(fsImpl, file, contents, opts);
    }
  })).toThrow('EIO_CREDENTIAL_WRITE');
  expect(fs.existsSync(path.join(profileDir, 'users'))).toBe(false);
  expect(fs.existsSync(path.join(profileDir, '.init-builtin.json'))).toBe(true);
  expect(() => loadProfile(store, options)).toThrow('GAIA_QUEUE_PROFILE_INIT_INCOMPLETE');
  await expect(migrateProfile({ store, verifyBinary: options.verifyBinary, resolveCommonDir: options.resolveCommonDir,
    probeDaemon: async () => false })).rejects.toThrow('GAIA_QUEUE_PROFILE_INIT_INCOMPLETE');
  const recovered = initProfile(options);
  expect(fs.existsSync(path.join(profileDir, '.init-builtin.json'))).toBe(false);
  expect(fs.existsSync(path.join(profileDir, '.init-users-staging'))).toBe(false);
  expect(loadProfile(store, options).identity).toBe(recovered.identity);
});

test.each(['after-journal', 'after-files', 'after-users-staged', 'after-users-rename', 'after-config-write', 'after-profile-commit'])(
  'interrupted initProfile at %s never exposes config.yaml without users/ and recovers cleanly on retry', crashStep => {
    const profileDir = path.join(store.directory, 'profile');
    expect(() => initProfile({
      ...options,
      onInitStep: step => { if (step === crashStep) throw new Error('SIMULATED_INIT_CRASH'); }
    })).toThrow('SIMULATED_INIT_CRASH');
    const configExists = fs.existsSync(path.join(profileDir, 'config.yaml'));
    const usersExists = fs.existsSync(path.join(profileDir, 'users'));
    expect(configExists).toBe(['after-config-write', 'after-profile-commit'].includes(crashStep));
    expect(usersExists).toBe(['after-users-rename', 'after-config-write', 'after-profile-commit'].includes(crashStep));
    expect(() => loadProfile(store, options)).toThrow('GAIA_QUEUE_PROFILE_INIT_INCOMPLETE');
    const orphanTmp = path.join(profileDir, `${PASSWORD_FILE_NAME}.99999.1.0123456789abcdef.tmp`);
    fs.writeFileSync(orphanTmp, 'partial', { mode: 0o600 });
    const recovered = initProfile(options);
    expect(fs.existsSync(orphanTmp)).toBe(false);
    expect(fs.existsSync(path.join(profileDir, '.init-builtin.json'))).toBe(false);
    expect(fs.existsSync(path.join(profileDir, '.init-users-staging'))).toBe(false);
    expect(loadProfile(store, options).identity).toBe(recovered.identity);
  }
);

test('initProfile recovery removes config.yaml before moving users/ to staging and recovers if interrupted mid-cleanup', () => {
  const profileDir = path.join(store.directory, 'profile');
  expect(() => initProfile({
    ...options,
    onInitStep: step => { if (step === 'after-config-write') throw new Error('SIMULATED_INIT_CRASH'); }
  })).toThrow('SIMULATED_INIT_CRASH');
  // Interrupt recovery right after owned users/ is atomically moved to .init-users-staging/.
  expect(() => initProfile({
    ...options,
    onInitStep: step => { if (step === 'after-recovery-users-staged') throw new Error('SIMULATED_RECOVERY_CRASH'); }
  })).toThrow('SIMULATED_RECOVERY_CRASH');
  expect(fs.existsSync(path.join(profileDir, 'config.yaml'))).toBe(false);
  expect(fs.existsSync(path.join(profileDir, 'users'))).toBe(false);
  expect(fs.existsSync(path.join(profileDir, '.init-users-staging'))).toBe(true);
  // Simulate partial removal inside .init-users-staging/ (chmod 0700 + user file already unlinked).
  const staging = path.join(profileDir, '.init-users-staging');
  fs.chmodSync(staging, 0o700);
  const userJson = fs.readdirSync(staging).find(name => name.endsWith('.json'));
  fs.chmodSync(path.join(staging, userJson), 0o600);
  fs.unlinkSync(path.join(staging, userJson));
  const recovered = initProfile(options);
  expect(fs.existsSync(staging)).toBe(false);
  expect(fs.existsSync(path.join(profileDir, '.init-builtin.json'))).toBe(false);
  expect(loadProfile(store, options).identity).toBe(recovered.identity);
});

test('initProfile recovery refuses symlinked profile/dags without modifying external target files', () => {
  const profileDir = path.join(store.directory, 'profile');
  expect(() => initProfile({
    ...options,
    onInitStep: step => { if (step === 'after-files') throw new Error('SIMULATED_INIT_CRASH'); }
  })).toThrow('SIMULATED_INIT_CRASH');
  const externalDir = path.join(root, 'external-dags');
  fs.mkdirSync(externalDir, { mode: 0o700 });
  const externalWorkflow = path.join(externalDir, `${DAG_NAME}.yaml`);
  const externalTmp = path.join(externalDir, `${DAG_NAME}.yaml.99999.1.0123456789abcdef.tmp`);
  fs.writeFileSync(externalWorkflow, 'external: true\n', { mode: 0o600 });
  fs.writeFileSync(externalTmp, 'external-tmp\n', { mode: 0o600 });
  fs.rmSync(path.join(profileDir, 'dags'), { recursive: true, force: true });
  fs.symlinkSync(externalDir, path.join(profileDir, 'dags'));
  expect(() => initProfile(options)).toThrow('GAIA_QUEUE_PROFILE_INIT_INCOMPLETE');
  expect(fs.existsSync(externalWorkflow)).toBe(true);
  expect(fs.existsSync(externalTmp)).toBe(true);
});

test('initProfile recovery inhibits config.yaml, refuses live profile process leaving users/ intact, then recovers once stopped', () => {
  const profileDir = path.join(store.directory, 'profile');
  expect(() => initProfile({
    ...options,
    onInitStep: step => { if (step === 'after-config-write') throw new Error('SIMULATED_INIT_CRASH'); }
  })).toThrow('SIMULATED_INIT_CRASH');
  const usersDir = path.join(profileDir, 'users');
  const configPath = path.join(profileDir, 'config.yaml');
  const viewerFile = fs.readdirSync(usersDir).find(name => name.endsWith('.json'));
  const viewerPath = path.join(usersDir, viewerFile);
  // A live daemon process referencing profileDir (e.g. already read config.yaml before opening users/) blocks recovery.
  let configModeAtFence = null;
  expect(() => initProfile({
    ...options,
    onInitStep: step => { if (step === 'after-recovery-config-inhibit') configModeAtFence = fs.lstatSync(configPath).mode & 0o777; },
    scanProcesses: () => ({ status: 'active', matchedPids: [42424] })
  })).toThrow('GAIA_QUEUE_PROFILE_ACTIVE_PROCESS');
  expect(configModeAtFence).toBe(0o000);
  expect(fs.lstatSync(configPath).mode & 0o777).toBe(0o000);
  expect(fs.lstatSync(usersDir).mode & 0o777).toBe(0o500);
  expect(fs.existsSync(viewerPath)).toBe(true);
  // Once the live process exits, retrying initProfile cleanly handles the 0000 config.yaml and finishes initialization.
  const recovered = initProfile({ ...options, scanProcesses: () => ({ status: 'clear', matchedPids: [] }) });
  expect(fs.lstatSync(configPath).mode & 0o777).toBe(0o600);
  expect(fs.existsSync(path.join(profileDir, '.init-builtin.json'))).toBe(false);
  expect(loadProfile(store, options).identity).toBe(recovered.identity);
});

test('initProfile recovery refuses hard-linked config.yaml without altering the other link mode', () => {
  const profileDir = path.join(store.directory, 'profile');
  expect(() => initProfile({
    ...options,
    onInitStep: step => { if (step === 'after-config-write') throw new Error('SIMULATED_INIT_CRASH'); }
  })).toThrow('SIMULATED_INIT_CRASH');
  const configPath = path.join(profileDir, 'config.yaml');
  const outside = path.join(root, 'outside-link.yaml');
  fs.writeFileSync(outside, 'external: true\n', { mode: 0o600 });
  fs.unlinkSync(configPath);
  fs.linkSync(outside, configPath);
  expect(() => initProfile({ ...options, scanProcesses: () => ({ status: 'clear', matchedPids: [] }) }))
    .toThrow('GAIA_QUEUE_PROFILE_INIT_INCOMPLETE');
  expect(fs.lstatSync(outside).mode & 0o777).toBe(0o600);
});

test('initProfile never deletes an unknown or unjournaled users directory', () => {
  const profileDir = path.join(store.directory, 'profile');
  const foreignUsers = path.join(profileDir, 'users');
  const sentinel = path.join(foreignUsers, 'foreign.json');
  fs.mkdirSync(foreignUsers, { recursive: true, mode: 0o700 });
  fs.writeFileSync(sentinel, '{"foreign":true}\n', { mode: 0o600 });
  expect(() => initProfile(options)).toThrow('GAIA_QUEUE_PROFILE_USERS');
  expect(fs.existsSync(sentinel)).toBe(true);
  // Even with a stray init journal pointing to a different userId, foreign users/ is never deleted.
  fs.writeFileSync(path.join(profileDir, '.init-builtin.json'),
    `${JSON.stringify({ version: 1, userId: '11111111-2222-4333-8444-555555555555' })}\n`, { mode: 0o600 });
  expect(() => initProfile(options)).toThrow('GAIA_QUEUE_PROFILE_USERS');
  expect(fs.existsSync(sentinel)).toBe(true);
});

test('schema rejects malformed and unsafe values', () => {
  initProfile(options);
  const profile = JSON.parse(fs.readFileSync(path.join(store.directory, 'profile/profile.json')));
  expect(() => validateProfileSchema(profile)).not.toThrow();
  for (const update of [{ authMode: 'basic' }, { port: 1023 }, { username: 'short' }, { sha256: 'wrong' },
    { userId: 'not-a-uuid' }, { binary: '/tmp/unsafe path' }, { tokenSecretFile: '/tmp/unsafe path' }, { extra: true }]) {
    expect(() => validateProfileSchema({ ...profile, ...update })).toThrow('GAIA_QUEUE_PROFILE_SCHEMA');
  }
  expect(() => templates('/unsafe path', profile)).toThrow();
  expect(() => renderSystemdUnit({ binary: '/unsafe path' })).toThrow();
});

test('rejects tampering across config, dags, and locked viewer user store', () => {
  const result = initProfile(options);
  const loaded = loadProfile(store, options);
  expect(() => loadProfile(store, { ...options, resolveCommonDir: () => '/other' })).toThrow('GAIA_QUEUE_PROFILE_SCOPE');
  const wiki = path.join(result.profileDir, 'dags/wiki');
  fs.mkdirSync(wiki, { mode: 0o700 });
  expect(() => loadProfile(store, options)).not.toThrow();
  fs.writeFileSync(path.join(wiki, 'bad'), '');
  expect(() => loadProfile(store, options)).toThrow('GAIA_QUEUE_PROFILE_TEMPLATE');
  fs.rmSync(wiki, { recursive: true });
  // .dagu_record_locks must remain read-only (0500) and empty.
  const locksDir = path.join(result.profileDir, 'users/.dagu_record_locks');
  fs.chmodSync(locksDir, 0o700);
  expect(() => loadProfile(store, options)).toThrow('GAIA_QUEUE_PROFILE_USERS');
  const strayLock = path.join(locksDir, 'stray.json');
  fs.writeFileSync(strayLock, '{}', { mode: 0o600 });
  fs.chmodSync(locksDir, 0o500);
  expect(() => loadProfile(store, options)).toThrow('GAIA_QUEUE_PROFILE_USERS');
  fs.chmodSync(locksDir, 0o700);
  fs.unlinkSync(strayLock);
  fs.chmodSync(locksDir, 0o500);
  expect(() => loadProfile(store, options)).not.toThrow();
  // Writable users/ directory or elevated admin role fails closed.
  const usersDir = path.join(result.profileDir, 'users');
  fs.chmodSync(usersDir, 0o700);
  expect(() => loadProfile(store, options)).toThrow('GAIA_QUEUE_PROFILE_USERS');
  fs.chmodSync(loaded.userFile, 0o600);
  const originalUser = fs.readFileSync(loaded.userFile, 'utf8');
  const elevated = { ...JSON.parse(originalUser), role: 'admin' };
  fs.writeFileSync(loaded.userFile, `${JSON.stringify(elevated)}\n`, { mode: 0o400 });
  fs.chmodSync(loaded.userFile, 0o400);
  fs.chmodSync(usersDir, 0o500);
  expect(() => loadProfile(store, options)).toThrow('GAIA_QUEUE_PROFILE_USERS');
  // Out-of-range bcrypt cost fails closed without CPU burn.
  fs.chmodSync(usersDir, 0o700);
  fs.chmodSync(loaded.userFile, 0o600);
  const highCost = { ...JSON.parse(originalUser), password_hash: `$2a$31$${'a'.repeat(53)}` };
  fs.writeFileSync(loaded.userFile, `${JSON.stringify(highCost)}\n`, { mode: 0o400 });
  fs.chmodSync(loaded.userFile, 0o400);
  fs.chmodSync(usersDir, 0o500);
  expect(() => loadProfile(store, options)).toThrow('GAIA_QUEUE_PROFILE_USERS');
  // Restore user file and test config tampering.
  fs.chmodSync(usersDir, 0o700);
  fs.chmodSync(loaded.userFile, 0o600);
  fs.writeFileSync(loaded.userFile, originalUser, { mode: 0o400 });
  fs.chmodSync(loaded.userFile, 0o400);
  fs.chmodSync(usersDir, 0o500);
  fs.appendFileSync(result.config, 'unexpected: true\n');
  expect(() => loadProfile(store, options)).toThrow('GAIA_QUEUE_PROFILE_TEMPLATE');
});

test('rejects invalid credentials, overlong passwords, bad token secrets, and invalid tailscale port', () => {
  expect(() => initProfile({ ...options, password: 'bad_secret' })).toThrow('GAIA_QUEUE_PROFILE_PASSWORD');
  expect(() => initProfile({ ...options, password: 'a'.repeat(73) })).toThrow('GAIA_QUEUE_PROFILE_PASSWORD');
  expect(() => initProfile({ ...options, tokenSecret: 'too_short' })).toThrow('GAIA_QUEUE_PROFILE_TOKEN_SECRET');
  expect(() => initProfile({ ...options, tailscalePort: 80 })).toThrow('GAIA_QUEUE_PROFILE_SCHEMA');
  const result = initProfile(options);
  const passPath = path.join(result.profileDir, PASSWORD_FILE_NAME);
  const tokenPath = path.join(result.profileDir, TOKEN_SECRET_FILE_NAME);
  const originalPassword = fs.readFileSync(passPath, 'utf8');
  fs.writeFileSync(passPath, 'different_valid_password_0123456789');
  expect(() => loadProfile(store, options)).toThrow('GAIA_QUEUE_PROFILE_USERS');
  fs.writeFileSync(passPath, 'bad');
  expect(() => loadProfile(store, options)).toThrow('GAIA_QUEUE_PROFILE_PASSWORD');
  fs.writeFileSync(passPath, originalPassword, { mode: 0o600 });
  fs.writeFileSync(tokenPath, 'bad', { mode: 0o600 });
  expect(() => loadProfile(store, options)).toThrow('GAIA_QUEUE_PROFILE_TOKEN_SECRET');
});

test('migrates legacy basic profile safely with dry-run default, pending-work/live guards, and idempotency', async () => {
  const dir = path.join(store.directory, 'profile');
  const port = await freeEphemeralPort();
  const username = 'gaia_q_0123456789abcdef012345';
  const password = 'LegacyPassword_0123456789abcdefghijklmnop';
  const { passwordFile: legacyPasswordFile } = writeLegacyBasicProfile(dir, {
    checkout: options.serviceCheckout, scratch: options.scratchParent, username, password, port
  });
  const legacyPath = path.join(dir, 'profile.json');
  const legacy = JSON.parse(fs.readFileSync(legacyPath, 'utf8'));
  fs.writeFileSync(legacyPath, `${JSON.stringify({ ...legacy, sha256: PREVIOUS_PIN })}\n`);
  const migrateOpts = { store, verifyBinary: options.verifyBinary, resolveCommonDir: options.resolveCommonDir,
    probeDaemon: async () => false };
  // Dry-run when daemon is running reports cannot migrate and apply refuses without disk changes.
  const liveDry = await migrateProfile({ ...migrateOpts, probeDaemon: async () => true });
  expect(liveDry).toMatchObject({ ok: true, dryRun: true, alreadyMigrated: false, canMigrate: false, daemonReachable: true });
  await expect(migrateProfile({ ...migrateOpts, apply: true, probeDaemon: async () => true })).rejects.toThrow('GAIA_QUEUE_MIGRATE_REFUSED');
  // Pending (submitting / queued) and active or blocked store requests all refuse migration.
  for (const status of [
    { active: null, blocked: null, requests: [{ id: 'a'.repeat(32), phase: 'submitting' }] },
    { active: null, blocked: null, requests: [{ id: 'a'.repeat(32), phase: 'queued' }] },
    { active: { id: 'a'.repeat(32) }, blocked: null, requests: [{ id: 'a'.repeat(32), phase: 'running' }] },
    { active: null, blocked: { requestId: 'a'.repeat(32) }, requests: [] },
  ]) {
    const busyStore = { ...store, status: () => status };
    expect((await migrateProfile({ ...migrateOpts, store: busyStore })).canMigrate).toBe(false);
    await expect(migrateProfile({ ...migrateOpts, store: busyStore, apply: true })).rejects.toThrow('GAIA_QUEUE_MIGRATE_REFUSED');
  }
  // Dry-run when idle and stopped leaves legacy profile intact and leaks no credentials.
  const dry = await migrateProfile(migrateOpts);
  expect(dry).toMatchObject({ ok: true, dryRun: true, alreadyMigrated: false, migrated: false,
    canMigrate: true, fromAuthMode: 'basic', toAuthMode: 'builtin', serviceCheckoutReady: true, passwordTooLong: false });
  expect(JSON.stringify(dry)).not.toMatch(new RegExp(`${username}|${password}`));
  expect(fs.existsSync(legacyPasswordFile)).toBe(true);
  expect(fs.existsSync(path.join(dir, 'users'))).toBe(false);
  // Apply holds real exclusive port guard, migrates atomically, leaves unchanged base/workflow untouched, preserves credentials.
  const baseBefore = fs.lstatSync(path.join(dir, 'base.yaml'));
  const workflowBefore = fs.lstatSync(path.join(dir, 'dags', `${DAG_NAME}.yaml`));
  let boundDuringCutover = null;
  const applied = await migrateProfile({
    ...migrateOpts, apply: true,
    onMigrationStep: step => {
      if (step === 'after-prepared') boundDuringCutover = step;
    }
  });
  expect(boundDuringCutover).toBe('after-prepared');
  expect(fs.lstatSync(path.join(dir, 'base.yaml')).ino).toBe(baseBefore.ino);
  expect(fs.lstatSync(path.join(dir, 'dags', `${DAG_NAME}.yaml`)).ino).toBe(workflowBefore.ino);
  expect(applied).toMatchObject({ ok: true, dryRun: false, alreadyMigrated: false, migrated: true,
    fromAuthMode: 'basic', toAuthMode: 'builtin' });
  expect(JSON.stringify(applied)).not.toMatch(new RegExp(`${username}|${password}`));
  expect(fs.existsSync(legacyPasswordFile)).toBe(false);
  const loaded = loadProfile(store, options);
  expect(loaded.sha256).toBe(PIN);
  expect(loaded.username).toBe(username);
  expect(fs.readFileSync(loaded.passwordFile, 'utf8')).toBe(password);
  expect(verifyPassword(password, JSON.parse(fs.readFileSync(loaded.userFile, 'utf8')).password_hash)).toBe(true);
  // Re-running dry-run and apply after migration is idempotent.
  const againDry = await migrateProfile(migrateOpts);
  const againApply = await migrateProfile({ ...migrateOpts, apply: true });
  expect(againDry).toMatchObject({ ok: true, dryRun: true, alreadyMigrated: true, migrated: false, identity: loaded.identity });
  expect(againApply).toMatchObject({ ok: true, dryRun: false, alreadyMigrated: true, migrated: false, identity: loaded.identity });
});

test('migration excludes daemon startup race, destroys stray guard connections, and rolls back on racing process', async () => {
  const dir = path.join(store.directory, 'profile');
  const listener = net.createServer();
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;
  writeLegacyBasicProfile(dir, { checkout: options.serviceCheckout, scratch: options.scratchParent, port });
  try {
    // Even if probeDaemon raced and reported false before daemon bound, the real exclusive port guard refuses apply.
    await expect(migrateProfile({
      store, apply: true, verifyBinary: options.verifyBinary, resolveCommonDir: options.resolveCommonDir,
      probeDaemon: async () => false
    })).rejects.toThrow('GAIA_QUEUE_MIGRATE_REFUSED');
    expect(fs.existsSync(path.join(dir, 'users'))).toBe(false);
  } finally {
    await new Promise(resolve => listener.close(resolve));
  }
  // Dekker startup-inhibition barrier: if a racing process appears after config.yaml is chmod 0000, restore legacy 0600 and refuse.
  let scanCount = 0;
  await expect(migrateProfile({
    store, apply: true, verifyBinary: options.verifyBinary, resolveCommonDir: options.resolveCommonDir,
    probeDaemon: async () => false,
    scanProcesses: () => (++scanCount <= 2 ? { status: 'clear', matchedPids: [] } : { status: 'active', matchedPids: [99999] })
  })).rejects.toThrow('GAIA_QUEUE_MIGRATE_REFUSED');
  expect(fs.lstatSync(path.join(dir, 'config.yaml')).mode & 0o777).toBe(0o600);
  expect(fs.existsSync(path.join(dir, '.migrate-builtin.json'))).toBe(false);
  expect(fs.existsSync(path.join(dir, '.migrate-users-staging'))).toBe(false);
  expect(fs.existsSync(path.join(dir, PASSWORD_FILE_NAME))).toBe(false);
  expect(fs.existsSync(path.join(dir, TOKEN_SECRET_FILE_NAME))).toBe(false);
  // Pre-journal plaintext credential temp orphans from a SIGKILL before rename are swept during migration.
  const passOrphan = path.join(dir, `${PASSWORD_FILE_NAME}.99999.1.0123456789abcdef.tmp`);
  const tokenOrphan = path.join(dir, `${TOKEN_SECRET_FILE_NAME}.99999.2.fedcba9876543210.tmp`);
  fs.writeFileSync(passOrphan, 'orphaned-plaintext-secret', { mode: 0o600 });
  fs.writeFileSync(tokenOrphan, 'orphaned-token-secret', { mode: 0o600 });
  // Once stopped, the real guard holds 127.0.0.1:<port> in LISTEN state, destroys incoming client connections without hanging, and releases after.
  const hexPort = port.toString(16).toUpperCase().padStart(4, '0');
  const isListening = () => fs.readFileSync('/proc/net/tcp', 'utf8')
    .split('\n').some(line => line.includes(`0100007F:${hexPort} 00000000:0000 0A`));
  let listeningDuringCutover = false;
  const strayClients = [];
  await migrateProfile({
    store, apply: true, verifyBinary: options.verifyBinary, resolveCommonDir: options.resolveCommonDir,
    probeDaemon: async () => false,
    onMigrationStep: step => {
      if (step === 'after-config-write') {
        listeningDuringCutover = isListening();
        const client = net.createConnection({ host: '127.0.0.1', port });
        client.on('error', () => {});
        strayClients.push(client);
      }
    }
  });
  for (const client of strayClients) client.destroy();
  expect(listeningDuringCutover).toBe(true);
  expect(isListening()).toBe(false);
  expect(fs.existsSync(passOrphan)).toBe(false);
  expect(fs.existsSync(tokenOrphan)).toBe(false);
});

test('scanProfileProcesses detects profile references, skips non-dagu EACCES daemons, and fails closed on unreadable dagu', () => {
  const procDir = path.join(root, 'fake-proc'), targetDir = path.join(root, 'store/profile');
  const idFn = pid => ({ pid, parent: 1, group: pid, start: '10', state: 'S' });
  const seedProc = (pid, { comm, cmdline, cwd = '/elsewhere', exe = '/usr/bin/true', environ = 'PATH=/usr/bin', envMode = 0o600 }) => {
    const pDir = path.join(procDir, String(pid));
    fs.mkdirSync(pDir, { recursive: true });
    fs.writeFileSync(path.join(pDir, 'comm'), `${comm}\n`);
    fs.writeFileSync(path.join(pDir, 'cmdline'), cmdline);
    fs.symlinkSync(cwd, path.join(pDir, 'cwd'));
    fs.symlinkSync(exe, path.join(pDir, 'exe'));
    fs.writeFileSync(path.join(pDir, 'environ'), environ, { mode: envMode });
  };
  // Non-dagu dumpable=0 daemon (e.g. ssh-agent) with unreadable environ is safely skipped.
  seedProc(101, { comm: 'ssh-agent', cmdline: '/usr/bin/ssh-agent\0-D\0', envMode: 0o000 });
  try {
    expect(scanProfileProcesses(targetDir, { procRoot: procDir, currentPid: 99999, idFn })).toEqual({ status: 'clear', matchedPids: [] });
    // Process referencing profileDir via DAGU_HOME environ is detected.
    seedProc(102, { comm: 'dagu', cmdline: '/tools/dagu\0start-all\0', environ: `DAGU_HOME=${targetDir}\0` });
    expect(scanProfileProcesses(targetDir, { procRoot: procDir, currentPid: 99999, idFn })).toEqual({ status: 'active', matchedPids: [102] });
    fs.rmSync(path.join(procDir, '102'), { recursive: true, force: true });
    // Process referencing profileDir via cmdline --config is detected.
    seedProc(103, { comm: 'dagu', cmdline: `/tools/dagu\0start-all\0--config\0${targetDir}/config.yaml\0` });
    expect(scanProfileProcesses(targetDir, { procRoot: procDir, currentPid: 99999, idFn })).toEqual({ status: 'active', matchedPids: [103] });
    fs.rmSync(path.join(procDir, '103'), { recursive: true, force: true });
    // Unreadable dagu environ fails closed to unknown.
    seedProc(104, { comm: 'dagu', cmdline: '/tools/dagu\0start-all\0', envMode: 0o000 });
    expect(scanProfileProcesses(targetDir, { procRoot: procDir, currentPid: 99999, idFn })).toEqual({ status: 'unknown', matchedPids: [] });
  } finally {
    for (const p of ['101', '104']) {
      const envFile = path.join(procDir, p, 'environ');
      if (fs.existsSync(envFile)) fs.chmodSync(envFile, 0o600);
    }
  }
});

test.each(['after-prepared', 'after-config-inhibit', 'after-journal-committing', 'after-users-rename', 'after-config-write', 'after-profile-commit', 'after-legacy-unlink'])(
  'interrupted migration at %s fails loadProfile closed and recovers cleanly on retry', async crashStep => {
    const dir = path.join(store.directory, 'profile');
    const port = await freeEphemeralPort();
    const password = 'CrashSafePassword_0123456789abcdefghij';
    const { passwordFile: legacyPasswordFile } = writeLegacyBasicProfile(dir, {
      checkout: options.serviceCheckout, scratch: options.scratchParent, password, port
    });
    const baseOpts = { store, verifyBinary: options.verifyBinary, resolveCommonDir: options.resolveCommonDir,
      probeDaemon: async () => false };
    await expect(migrateProfile({
      ...baseOpts, apply: true,
      onMigrationStep: step => { if (step === crashStep) throw new Error('SIMULATED_CRASH'); }
    })).rejects.toThrow('SIMULATED_CRASH');
    if (crashStep === 'after-journal-committing') {
      const journalPath = path.join(dir, '.migrate-builtin.json');
      const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
      journal.next.sha256 = PREVIOUS_PIN;
      fs.writeFileSync(journalPath, `${JSON.stringify(journal)}\n`);
    }
    const expectedMode = ['after-config-inhibit', 'after-journal-committing', 'after-users-rename'].includes(crashStep) ? 0o000 : 0o600;
    expect(fs.lstatSync(path.join(dir, 'config.yaml')).mode & 0o777).toBe(expectedMode);
    // Simulate a SIGKILL mid-write leaving an orphaned config.yaml.*.tmp artifact on disk.
    const orphanTmp = path.join(dir, 'config.yaml.99999.1.0123456789abcdef.tmp');
    fs.writeFileSync(orphanTmp, 'partial', { mode: 0o600 });
    expect(() => loadProfile(store, options)).toThrow('GAIA_QUEUE_PROFILE_MIGRATION_INCOMPLETE');
    const dry = await migrateProfile(baseOpts);
    expect(dry).toMatchObject({ ok: true, dryRun: true, resumable: true, canMigrate: true });
    const resumed = await migrateProfile({ ...baseOpts, apply: true });
    expect(resumed).toMatchObject({ ok: true, dryRun: false, migrated: true, resumable: true });
    expect(fs.existsSync(orphanTmp)).toBe(false);
    expect(fs.existsSync(legacyPasswordFile)).toBe(false);
    expect(fs.existsSync(path.join(dir, '.migrate-builtin.json'))).toBe(false);
    expect(fs.existsSync(path.join(dir, '.migrate-users-staging'))).toBe(false);
    const loaded = loadProfile(store, options);
    expect(loaded.sha256).toBe(PIN);
    expect(fs.readFileSync(loaded.passwordFile, 'utf8')).toBe(password);
  }
);

test('already-migrated profile cleans up a leftover legacy password file on apply', async () => {
  const result = initProfile({ ...options, port: await freeEphemeralPort() });
  const legacyPass = path.join(result.profileDir, LEGACY_PASSWORD_FILE_NAME);
  fs.writeFileSync(legacyPass, 'stale_plaintext_password_0123456789', { mode: 0o600 });
  const migrateOpts = { store, verifyBinary: options.verifyBinary, resolveCommonDir: options.resolveCommonDir,
    probeDaemon: async () => false };
  expect(await migrateProfile(migrateOpts)).toMatchObject({ ok: true, alreadyMigrated: true, legacyPasswordPresent: true, canMigrate: true });
  expect(await migrateProfile({ ...migrateOpts, apply: true })).toMatchObject({ ok: true, alreadyMigrated: true, cleanedLegacyPassword: true, legacyPasswordPresent: false });
  expect(fs.existsSync(legacyPass)).toBe(false);
  expect(await migrateProfile({ ...migrateOpts, apply: true })).toMatchObject({ ok: true, alreadyMigrated: true, cleanedLegacyPassword: false, legacyPasswordPresent: false });
});

test('migration fails closed on outdated serviceCheckout, >72-byte password, tampered legacy config, or stray users dir', async () => {
  const dir = path.join(store.directory, 'profile');
  const port = await freeEphemeralPort();
  const migrateOpts = { store, verifyBinary: options.verifyBinary, resolveCommonDir: options.resolveCommonDir,
    probeDaemon: async () => false };
  writeLegacyBasicProfile(dir, { checkout: options.serviceCheckout, scratch: options.scratchParent, port });
  // Outdated serviceCheckout (missing bcrypt.js / old basic-only profile.js) is refused before cutover.
  const checkoutBcrypt = path.join(options.serviceCheckout, 'scripts/local-ci/queue/bcrypt.js');
  const savedBcrypt = fs.readFileSync(checkoutBcrypt);
  fs.unlinkSync(checkoutBcrypt);
  expect(await migrateProfile(migrateOpts)).toMatchObject({ ok: true, dryRun: true, canMigrate: false, serviceCheckoutReady: false });
  await expect(migrateProfile({ ...migrateOpts, apply: true })).rejects.toThrow('GAIA_QUEUE_SERVICE_CHECKOUT_OUTDATED');
  fs.writeFileSync(checkoutBcrypt, savedBcrypt, { mode: 0o600 });
  // Stray users/ dir without journal fails closed.
  fs.mkdirSync(path.join(dir, 'users'), { mode: 0o700 });
  expect((await migrateProfile(migrateOpts)).canMigrate).toBe(false);
  await expect(migrateProfile({ ...migrateOpts, apply: true })).rejects.toThrow('GAIA_QUEUE_MIGRATE_USERS_EXISTS');
  fs.rmdirSync(path.join(dir, 'users'));
  // Valid legacy 73-byte password reports actionable passwordTooLong in dry-run and explicit error on apply (never truncated).
  fs.writeFileSync(path.join(dir, LEGACY_PASSWORD_FILE_NAME), 'x'.repeat(73), { mode: 0o600 });
  expect(await migrateProfile(migrateOpts)).toMatchObject({ ok: true, dryRun: true, canMigrate: false, passwordTooLong: true });
  await expect(migrateProfile({ ...migrateOpts, apply: true })).rejects.toThrow('GAIA_QUEUE_LEGACY_PASSWORD_TOO_LONG');
  // Tampered legacy config.yaml fails closed.
  fs.writeFileSync(path.join(dir, LEGACY_PASSWORD_FILE_NAME), 'secret_0123456789abcdefghijklmnop', { mode: 0o600 });
  fs.appendFileSync(path.join(dir, 'config.yaml'), 'tampered: true\n');
  await expect(migrateProfile(migrateOpts)).rejects.toThrow('GAIA_QUEUE_PROFILE_TEMPLATE');
});

test('transports restrict mutations while allowing status in any existing phase', async () => {
  const id = 'a'.repeat(32), calls = [];
  let phase = 'submitting';
  const transport = createQueueTransport({ store: { getRequest: () => phase ? { phase } : null },
    profile: { binary: '/bin/dagu', dir: root, config: '/config', workflow: '/workflow' },
    execute: (binary, args, opts, callback) => { calls.push(args[0]); callback(null); } });
  expect(await transport.submit(id)).toEqual({ ok: true });
  expect(calls).toEqual(['enqueue', 'status']);
  phase = 'queued';
  expect(await transport.status(id)).toEqual({ ok: true });
  await expect(transport.submit(id)).rejects.toThrow('GAIA_QUEUE_TRANSPORT_PHASE');
  phase = 'stale-base';
  expect(await transport.dequeue(id)).toEqual({ ok: true });
  phase = 'running';
  expect(await transport.stop(id)).toEqual({ ok: true });
  phase = null;
  await expect(transport.status(id)).rejects.toThrow('GAIA_QUEUE_TRANSPORT_PHASE');
});

test('daemon probe handles connection and refusal', async () => {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  expect(await probeDaemon({ port })).toBe(true);
  await new Promise(resolve => server.close(resolve));
  expect(await probeDaemon({ port })).toBe(false);
});
