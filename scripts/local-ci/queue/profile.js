'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const os = require('node:os');
const { PIN, PREVIOUS_PIN, validateBinary, checkEntry, readChecked, safeArgument } = require('../ae02/profile');
const { PIN_UPGRADE_JOURNAL_NAME, upgradeBuiltinProfilePin } = require('./pin-upgrade');
const { trustedDirectory } = require('../../delivery/admin-store-private');
const { withSourceDirectoryLock } = require('../../delivery/source-native-directory-lock');
const { writeFileAtomicDurable, fsyncDirectory } = require('../../../lib/atomic-write');
const { createTransport } = require('../ae03/transport');
const { identity } = require('../delivery-supervision');
const { TERMINAL } = require('./state');
const { hashPassword, verifyPassword } = require('./bcrypt');

const DEFAULT_PORT = 8845, DEFAULT_TAILSCALE_PORT = 8445;
const QUEUE_NAME = 'ae-pilot', DAG_NAME = 'ci-all', AUTH_MODE = 'builtin', VIEWER_ROLE = 'viewer';
const PASSWORD_FILE_NAME = 'builtin-auth.password', LEGACY_PASSWORD_FILE_NAME = 'basic-auth.password';
const TOKEN_SECRET_FILE_NAME = 'builtin-auth.token-secret', TOKEN_TTL = '24h';
const USERS_DIR_NAME = 'users', USER_LOCKS_DIR_NAME = '.dagu_record_locks';
const INIT_JOURNAL_NAME = '.init-builtin.json', INIT_USERS_STAGING_NAME = '.init-users-staging';
const MIGRATION_JOURNAL_NAME = '.migrate-builtin.json', MIGRATION_USERS_STAGING_NAME = '.migrate-users-staging';
const SUBDIRS = ['dags', 'data', 'logs', 'proc', 'queue'];
const BUILTIN_CHECKOUT_FILES = ['scripts/local-ci/queue/cli.js', 'scripts/local-ci/queue/profile.js', 'scripts/local-ci/queue/bcrypt.js', 'scripts/local-ci/queue/pin-upgrade.js', 'scripts/local-ci/ae02/profile.js'];
const USERNAME_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const PASSWORD_PATTERN = /^[A-Za-z0-9_-]{24,72}\n?$/;
const LEGACY_PASSWORD_PATTERN = /^[A-Za-z0-9_-]{24,128}\n?$/;
const TOKEN_SECRET_PATTERN = /^[A-Za-z0-9_-]{32,128}\n?$/;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const PROFILE_BCRYPT_HASH = /^\$2[ab]\$(?:1[0-4])\$[./A-Za-z0-9]{53}$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const MIGRATION_TMP_PATTERN = /^(?:config\.yaml|profile\.json|\.migrate-builtin\.json|builtin-auth\.password|builtin-auth\.token-secret)\.\d+\.\d+\.[a-f0-9]{16}\.tmp$/;
const INIT_TMP_PATTERN = /^(?:config\.yaml|base\.yaml|profile\.json|\.init-builtin\.json|builtin-auth\.password|builtin-auth\.token-secret)\.\d+\.\d+\.[a-f0-9]{16}\.tmp$/;
const INIT_JOURNAL_TMP_PATTERN = /^\.init-builtin\.json\.\d+\.\d+\.[a-f0-9]{16}\.tmp$/;
const INIT_DAG_TMP_PATTERN = /^ci-all\.yaml\.\d+\.\d+\.[a-f0-9]{16}\.tmp$/;
const validPort = port => Number.isInteger(port) && port >= 1024 && port <= 65535;
const pathExists = name => {
  try { fs.lstatSync(name); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
};

function validateProfileSchema(profile) {
  try {
    const expectedKeys = 'authMode,binary,passwordFile,port,scratchParent,serviceCheckout,sha256,tokenSecretFile,userId,username';
    if (!profile || typeof profile !== 'object' || Array.isArray(profile) ||
        Object.keys(profile).sort().join(',') !== expectedKeys ||
        profile.authMode !== AUTH_MODE || profile.sha256 !== PIN || !validPort(profile.port) ||
        typeof profile.username !== 'string' || !USERNAME_PATTERN.test(profile.username) ||
        typeof profile.userId !== 'string' || !UUID_V4.test(profile.userId)) throw new Error();
    for (const key of ['binary', 'passwordFile', 'scratchParent', 'serviceCheckout', 'tokenSecretFile']) safeArgument(profile[key]);
  } catch (_) { throw new Error('GAIA_QUEUE_PROFILE_SCHEMA'); }
}

function validateLegacyBasicSchema(profile) {
  try {
    if (!profile || typeof profile !== 'object' || Array.isArray(profile) ||
        Object.keys(profile).sort().join(',') !== 'binary,passwordFile,port,scratchParent,serviceCheckout,sha256,username' ||
        ![PIN, PREVIOUS_PIN].includes(profile.sha256) || !validPort(profile.port) || typeof profile.username !== 'string' ||
        !USERNAME_PATTERN.test(profile.username)) throw new Error();
    for (const key of ['binary', 'passwordFile', 'scratchParent', 'serviceCheckout']) safeArgument(profile[key]);
  } catch (_) { throw new Error('GAIA_QUEUE_PROFILE_SCHEMA'); }
}

function workflowTemplate(serviceCheckout) {
  return `queue: ${QUEUE_NAME}\nmax_clean_up_time_sec: 180\nretry_policy:\n  limit: 0\nsteps:\n` +
    `  - id: ci_all\n    run: ${JSON.stringify(`/usr/bin/node ${serviceCheckout}/scripts/local-ci/queue/cli.js worker`)}\n`;
}

function templates(profileDir, profile) {
  safeArgument(profileDir); validateProfileSchema(profile);
  const q = JSON.stringify;
  const paths = [['dags_dir', 'dags'], ['data_dir', 'data'], ['log_dir', 'logs'],
    ['base_config', 'base.yaml'], ['proc_dir', 'proc'], ['queue_dir', 'queue'], ['users_dir', USERS_DIR_NAME]];
  return {
    base: '{}\n',
    config: `host: 127.0.0.1\nport: ${profile.port}\naccess_log_mode: none\nmetrics: private\n` +
      'check_updates: false\nallow_web_upgrade: false\ncors_allowed_origins: []\nterminal:\n  enabled: false\n' +
      'coordinator:\n  enabled: false\n  health_port: 0\nscheduler:\n  port: 0\n  failover_recovery_window: "0s"\npaths:\n' +
      paths.map(([key, name]) => `  ${key}: ${q(`${profileDir}/${name}`)}\n`).join('') +
      `auth:\n  mode: ${AUTH_MODE}\n  builtin:\n    token:\n      secret_file: ${q(profile.tokenSecretFile)}\n` +
      `      ttl: ${q(TOKEN_TTL)}\npermissions:\n  write_dags: false\n  run_dags: false\n` +
      `queues:\n  enabled: true\n  config:\n    - name: ${QUEUE_NAME}\n      max_concurrency: 1\n`,
    workflow: workflowTemplate(profile.serviceCheckout),
  };
}

function legacyBasicTemplates(profileDir, profile) {
  safeArgument(profileDir); validateLegacyBasicSchema(profile);
  const q = JSON.stringify;
  const paths = [['dags_dir', 'dags'], ['data_dir', 'data'], ['log_dir', 'logs'],
    ['base_config', 'base.yaml'], ['proc_dir', 'proc'], ['queue_dir', 'queue']];
  return {
    base: '{}\n',
    config: `host: 127.0.0.1\nport: ${profile.port}\ncheck_updates: false\nallow_web_upgrade: false\n` +
      'cors_allowed_origins: []\nterminal:\n  enabled: false\ncoordinator:\n  enabled: false\n  health_port: 0\n' +
      'scheduler:\n  port: 0\n  failover_recovery_window: "0s"\npaths:\n' +
      paths.map(([key, name]) => `  ${key}: ${q(`${profileDir}/${name}`)}\n`).join('') +
      `auth:\n  mode: basic\n  basic:\n    username: ${q(profile.username)}\n` +
      `    password_file: ${q(profile.passwordFile)}\npermissions:\n  write_dags: false\n  run_dags: false\n` +
      `queues:\n  enabled: true\n  config:\n    - name: ${QUEUE_NAME}\n      max_concurrency: 1\n`,
    workflow: workflowTemplate(profile.serviceCheckout),
  };
}

function checkoutIdentity(profile, store, resolveCommonDir, identities, { requireBuiltin = true } = {}) {
  for (const [directory, options] of [[profile.serviceCheckout, {}], [profile.scratchParent, { privateMode: true }]]) {
    const st = trustedDirectory(directory, options);
    if (st.uid !== process.getuid()) throw new Error('GAIA_QUEUE_PROFILE_OWNER');
    identities.push([st.dev, st.ino, st.mode, st.uid]);
  }
  const common = resolveCommonDir ? resolveCommonDir(profile.serviceCheckout) :
    path.dirname(require('../ae02/store').createAdmissionStore({ cwd: profile.serviceCheckout }).directory);
  if (common !== (store.commonDir || path.dirname(store.directory))) throw new Error('GAIA_QUEUE_PROFILE_SCOPE');
  const files = requireBuiltin ? BUILTIN_CHECKOUT_FILES : ['scripts/local-ci/queue/cli.js'];
  for (const part of ['scripts', 'scripts/local-ci', 'scripts/local-ci/queue', ...(requireBuiltin ? ['scripts/local-ci/ae02'] : []), ...files]) {
    const st = checkEntry(path.join(profile.serviceCheckout, part), !part.endsWith('.js'), false);
    if (st.uid !== process.getuid()) throw new Error('GAIA_QUEUE_PROFILE_OWNER');
    identities.push([st.dev, st.ino, st.mode, st.uid]);
  }
  if (requireBuiltin && readChecked(path.join(profile.serviceCheckout, 'scripts/local-ci/ae02/profile.js'), 256 * 1024, false) !==
      crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, '../ae02/profile.js'))).digest('hex')) throw new Error('GAIA_QUEUE_SERVICE_CHECKOUT_OUTDATED');
}

function serviceCheckoutSupportsBuiltin(serviceCheckout) {
  try {
    for (const part of ['scripts', 'scripts/local-ci', 'scripts/local-ci/ae02', 'scripts/local-ci/queue', ...BUILTIN_CHECKOUT_FILES]) {
      const st = checkEntry(path.join(serviceCheckout, part), !part.endsWith('.js'), false);
      if (st.uid !== process.getuid()) return false;
    }
    for (const name of ['queue/profile.js', 'queue/bcrypt.js', 'queue/pin-upgrade.js', 'ae02/profile.js']) {
      const expectedDigest = crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname, '..', name))).digest('hex');
      const actualDigest = readChecked(path.join(serviceCheckout, 'scripts/local-ci', name), 256 * 1024, false);
      if (actualDigest !== expectedDigest) return false;
    }
    return true;
  } catch (_) { return false; }
}

function checkDags(dir, identities) {
  const dags = path.join(dir, 'dags');
  const entries = fs.readdirSync(dags).sort().join(',');
  if (entries === `${DAG_NAME}.yaml,wiki`) {
    const wiki = path.join(dags, 'wiki'), st = checkEntry(wiki, true, false);
    if (fs.readdirSync(wiki).length) throw new Error('GAIA_QUEUE_PROFILE_TEMPLATE');
    identities.push([st.dev, st.ino, st.mode, st.uid]);
  } else if (entries !== `${DAG_NAME}.yaml`) throw new Error('GAIA_QUEUE_PROFILE_TEMPLATE');
}

function checkUsers(dir, profile, password, identities, dirName = USERS_DIR_NAME) {
  try {
    const usersDir = path.join(dir, dirName);
    const usersStat = checkEntry(usersDir, true);
    if ((usersStat.mode & 0o777) !== 0o500) throw new Error();
    const userFileName = `${profile.userId}.json`;
    if (fs.readdirSync(usersDir).sort().join(',') !== `${USER_LOCKS_DIR_NAME},${userFileName}`) throw new Error();
    const locksDir = path.join(usersDir, USER_LOCKS_DIR_NAME);
    const locksStat = checkEntry(locksDir, true);
    if ((locksStat.mode & 0o777) !== 0o500 || fs.readdirSync(locksDir).length) throw new Error();
    const userFile = path.join(usersDir, userFileName);
    const userStat = checkEntry(userFile, false);
    if ((userStat.mode & 0o777) !== 0o400) throw new Error();
    const userRaw = readChecked(userFile, 4096);
    const user = JSON.parse(userRaw);
    const keys = 'created_at,id,password_hash,role,updated_at,username,workspace_access';
    if (!user || typeof user !== 'object' || Array.isArray(user) || Object.keys(user).sort().join(',') !== keys ||
        user.id !== profile.userId || user.username !== profile.username || user.role !== VIEWER_ROLE ||
        !user.workspace_access || typeof user.workspace_access !== 'object' || Array.isArray(user.workspace_access) ||
        Object.keys(user.workspace_access).join(',') !== 'all' || user.workspace_access.all !== true ||
        typeof user.created_at !== 'string' || !ISO_UTC.test(user.created_at) ||
        typeof user.updated_at !== 'string' || !ISO_UTC.test(user.updated_at) ||
        typeof user.password_hash !== 'string' || !PROFILE_BCRYPT_HASH.test(user.password_hash) ||
        !verifyPassword(password, user.password_hash)) throw new Error();
    for (const st of [usersStat, locksStat, userStat]) identities.push([st.dev, st.ino, st.mode, st.uid]);
    return { userFile, userRaw };
  } catch (_) { throw new Error('GAIA_QUEUE_PROFILE_USERS'); }
}

function loadProfile(store, { verifyBinary = validateBinary, resolveCommonDir, allowMigrationJournal = false } = {}) {
  const dir = path.join(store.directory, 'profile'), identities = [];
  checkEntry(store.directory, true); checkEntry(dir, true);
  if (pathExists(path.join(dir, INIT_JOURNAL_NAME)) || pathExists(path.join(dir, INIT_USERS_STAGING_NAME))) {
    throw new Error('GAIA_QUEUE_PROFILE_INIT_INCOMPLETE');
  }
  if (!allowMigrationJournal && (pathExists(path.join(dir, MIGRATION_JOURNAL_NAME)) ||
      pathExists(path.join(dir, MIGRATION_USERS_STAGING_NAME)) || pathExists(path.join(dir, PIN_UPGRADE_JOURNAL_NAME)))) {
    throw new Error('GAIA_QUEUE_PROFILE_MIGRATION_INCOMPLETE');
  }
  const raw = readChecked(path.join(dir, 'profile.json'), 4096);
  let profile;
  try { profile = JSON.parse(raw); } catch (_) { throw new Error('GAIA_QUEUE_PROFILE_SCHEMA'); }
  validateProfileSchema(profile);
  let password;
  try {
    const rawPassword = profile.passwordFile === path.join(dir, PASSWORD_FILE_NAME) ? readChecked(profile.passwordFile, 256) : '';
    if (!PASSWORD_PATTERN.test(rawPassword)) throw new Error();
    password = rawPassword.trim();
  } catch (_) { throw new Error('GAIA_QUEUE_PROFILE_PASSWORD'); }
  try {
    const rawSecret = profile.tokenSecretFile === path.join(dir, TOKEN_SECRET_FILE_NAME) ? readChecked(profile.tokenSecretFile, 256) : '';
    if (!TOKEN_SECRET_PATTERN.test(rawSecret)) throw new Error();
  } catch (_) { throw new Error('GAIA_QUEUE_PROFILE_TOKEN_SECRET'); }
  checkoutIdentity(profile, store, resolveCommonDir, identities, { requireBuiltin: true });
  verifyBinary(profile.binary);
  const expected = templates(dir, profile);
  for (const subdir of SUBDIRS) {
    const st = checkEntry(path.join(dir, subdir), true);
    identities.push([st.dev, st.ino, st.mode, st.uid]);
  }
  checkDags(dir, identities);
  const { userFile, userRaw } = checkUsers(dir, profile, password, identities);
  const config = path.join(dir, 'config.yaml'), workflow = path.join(dir, 'dags', `${DAG_NAME}.yaml`);
  const base = path.join(dir, 'base.yaml');
  if (readChecked(config, 16384) !== expected.config || readChecked(base, 4096) !== expected.base ||
      readChecked(workflow, 16384) !== expected.workflow) throw new Error('GAIA_QUEUE_PROFILE_TEMPLATE');
  for (const filename of [dir, path.join(dir, 'profile.json'), profile.passwordFile, profile.tokenSecretFile, config, base, workflow]) {
    const st = fs.lstatSync(filename);
    identities.push([st.dev, st.ino, st.mode, st.uid]);
  }
  const identity = crypto.createHash('sha256').update(JSON.stringify({ raw, expected, userRaw, identities })).digest('hex');
  return { ...profile, dir, config, workflow, userFile, identity };
}

function renderSystemdUnit({ binary, configPath, profileDir, homeDir }) {
  for (const value of [binary, configPath, profileDir, homeDir]) safeArgument(value);
  if (homeDir === '/root') throw new Error('GAIA_QUEUE_PROFILE_OWNER');
  return '[Unit]\nDescription=Gaia local CI queue\nAfter=network-online.target\nWants=network-online.target\n' +
    'ConditionUser=!root\n\n' +
    `[Service]\nType=simple\nEnvironment=HOME=${homeDir}\nEnvironment=DAGU_HOME=${profileDir}\n` +
    `ExecStart=${binary} start-all --config ${configPath}\nUMask=0022\nKillMode=control-group\n` +
    'TimeoutStopSec=200\nRestart=on-failure\nRestartSec=5\nStandardOutput=journal\nStandardError=journal\n\n' +
    '[Install]\nWantedBy=default.target\n';
}

function ensureDir(directory) {
  try { fs.mkdirSync(directory, { mode: 0o700 }); fsyncDirectory(fs, path.dirname(directory)); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  checkEntry(directory, true);
}

function removePrivateTree(target) {
  if (!pathExists(target)) return;
  const st = checkEntry(target, true);
  if ((st.mode & 0o777) !== 0o700) fs.chmodSync(target, 0o700);
  for (const entry of fs.readdirSync(target)) {
    const full = path.join(target, entry);
    const child = fs.lstatSync(full);
    if (child.isSymbolicLink() || child.uid !== process.getuid()) throw new Error('GAIA_QUEUE_PROFILE_USERS');
    if (child.isDirectory()) removePrivateTree(full);
    else { fs.chmodSync(full, 0o600); fs.unlinkSync(full); }
  }
  fs.rmdirSync(target);
}

function writeViewerStore(dir, { userId, username, passwordHash }, dirName = USERS_DIR_NAME) {
  const usersDir = path.join(dir, dirName);
  if (pathExists(usersDir)) throw new Error('GAIA_QUEUE_PROFILE_USERS');
  const locksDir = path.join(usersDir, USER_LOCKS_DIR_NAME);
  fs.mkdirSync(usersDir, { mode: 0o700 });
  fs.mkdirSync(locksDir, { mode: 0o700 });
  const timestamp = new Date().toISOString();
  const payload = `${JSON.stringify({ id: userId, username, password_hash: passwordHash,
    role: VIEWER_ROLE, workspace_access: { all: true }, created_at: timestamp, updated_at: timestamp })}\n`;
  const userFile = path.join(usersDir, `${userId}.json`);
  writeFileAtomicDurable(fs, userFile, payload, { mode: 0o400 });
  fs.chmodSync(userFile, 0o400);
  fs.chmodSync(locksDir, 0o500);
  fsyncDirectory(fs, usersDir);
  fs.chmodSync(usersDir, 0o500);
  fsyncDirectory(fs, dir);
}

function sweepMatchingTmpFiles(directory, pattern) {
  if (!pathExists(directory)) return;
  for (const name of fs.readdirSync(directory)) {
    if (!pattern.test(name)) continue;
    const full = path.join(directory, name);
    const st = fs.lstatSync(full);
    if (!st.isSymbolicLink() && st.isFile() && st.uid === process.getuid()) {
      fs.unlinkSync(full);
      fsyncDirectory(fs, directory);
    }
  }
}

function readInitJournal(dir) {
  try {
    const raw = JSON.parse(readChecked(path.join(dir, INIT_JOURNAL_NAME), 1024));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
        Object.keys(raw).sort().join(',') !== 'userId,version' ||
        raw.version !== 1 || typeof raw.userId !== 'string' || !UUID_V4.test(raw.userId)) throw new Error();
    return raw;
  } catch (_) { throw new Error('GAIA_QUEUE_PROFILE_INIT_INCOMPLETE'); }
}

function isOwnedInitUsersDir(dir, userId) {
  try {
    const usersDir = path.join(dir, USERS_DIR_NAME);
    const usersStat = checkEntry(usersDir, true);
    if ((usersStat.mode & 0o777) !== 0o500) return false;
    const userFileName = `${userId}.json`;
    if (fs.readdirSync(usersDir).sort().join(',') !== `${USER_LOCKS_DIR_NAME},${userFileName}`) return false;
    const locksDir = path.join(usersDir, USER_LOCKS_DIR_NAME);
    const locksStat = checkEntry(locksDir, true);
    if ((locksStat.mode & 0o777) !== 0o500 || fs.readdirSync(locksDir).length) return false;
    const userFile = path.join(usersDir, userFileName);
    const userStat = checkEntry(userFile, false);
    if ((userStat.mode & 0o777) !== 0o400) return false;
    const user = JSON.parse(readChecked(userFile, 4096));
    return Boolean(user && typeof user === 'object' && !Array.isArray(user) &&
      user.id === userId && user.role === VIEWER_ROLE);
  } catch (_) { return false; }
}

function unlinkOwnedRegularFile(file) {
  if (!pathExists(file)) return;
  const st = fs.lstatSync(file);
  if (st.isSymbolicLink() || !st.isFile() || st.uid !== process.getuid()) throw new Error('GAIA_QUEUE_PROFILE_INIT_INCOMPLETE');
  fs.unlinkSync(file);
}

function prepareInitDirectory(dir, { onInitStep, scanProcesses = defaultScanProfileProcesses } = {}) {
  const journalPath = path.join(dir, INIT_JOURNAL_NAME);
  const stagingDir = path.join(dir, INIT_USERS_STAGING_NAME);
  const usersDir = path.join(dir, USERS_DIR_NAME);
  const dagsDir = path.join(dir, 'dags');
  const profilePath = path.join(dir, 'profile.json');
  const configPath = path.join(dir, 'config.yaml');
  if (!pathExists(journalPath)) {
    if (pathExists(profilePath)) throw new Error('GAIA_QUEUE_PROFILE_EXISTS');
    if (pathExists(usersDir)) throw new Error('GAIA_QUEUE_PROFILE_USERS');
    sweepMatchingTmpFiles(dir, INIT_JOURNAL_TMP_PATTERN);
    for (const entry of fs.readdirSync(dir)) {
      if (!SUBDIRS.includes(entry)) throw new Error('GAIA_QUEUE_PROFILE_EXISTS');
      const sub = path.join(dir, entry);
      checkEntry(sub, true);
      if (fs.readdirSync(sub).length) throw new Error('GAIA_QUEUE_PROFILE_EXISTS');
    }
    return;
  }
  const prior = readInitJournal(dir);
  if (pathExists(usersDir) && !isOwnedInitUsersDir(dir, prior.userId)) throw new Error('GAIA_QUEUE_PROFILE_USERS');
  if (pathExists(profilePath)) {
    let existing;
    try { existing = JSON.parse(readChecked(profilePath, 4096)); } catch (_) { throw new Error('GAIA_QUEUE_PROFILE_EXISTS'); }
    if (!existing || existing.userId !== prior.userId) throw new Error('GAIA_QUEUE_PROFILE_EXISTS');
  }
  if (pathExists(dagsDir)) {
    try { checkEntry(dagsDir, true); } catch (_) { throw new Error('GAIA_QUEUE_PROFILE_INIT_INCOMPLETE'); }
  }
  if (pathExists(configPath) || pathExists(usersDir)) {
    if (process.getuid?.() === 0) throw new Error('GAIA_QUEUE_PROFILE_OWNER');
    if (pathExists(configPath)) {
      let st;
      try { st = checkEntry(configPath, false); } catch (_) { throw new Error('GAIA_QUEUE_PROFILE_INIT_INCOMPLETE'); }
      if ((st.mode & 0o777) !== 0o000) { fs.chmodSync(configPath, 0o000); fsyncDirectory(fs, dir); }
    }
    onInitStep?.('after-recovery-config-inhibit');
    if (scanProfileProcesses(dir, scanProcesses).status !== 'clear') throw new Error('GAIA_QUEUE_PROFILE_ACTIVE_PROCESS');
  }
  unlinkOwnedRegularFile(configPath);
  unlinkOwnedRegularFile(profilePath);
  fsyncDirectory(fs, dir);
  removePrivateTree(stagingDir);
  if (pathExists(usersDir)) {
    fs.renameSync(usersDir, stagingDir);
    fsyncDirectory(fs, dir);
    onInitStep?.('after-recovery-users-staged');
    removePrivateTree(stagingDir);
  }
  sweepMatchingTmpFiles(dir, INIT_TMP_PATTERN);
  if (pathExists(dagsDir)) sweepMatchingTmpFiles(dagsDir, INIT_DAG_TMP_PATTERN);
  for (const file of [path.join(dir, 'base.yaml'), path.join(dagsDir, `${DAG_NAME}.yaml`),
    path.join(dir, PASSWORD_FILE_NAME), path.join(dir, TOKEN_SECRET_FILE_NAME), journalPath]) {
    unlinkOwnedRegularFile(file);
  }
  if (pathExists(dagsDir)) fsyncDirectory(fs, dagsDir);
  fsyncDirectory(fs, dir);
}

function initProfile({ store, binary, serviceCheckout, scratchParent, port = DEFAULT_PORT,
  tailscalePort = DEFAULT_TAILSCALE_PORT, username, password, tokenSecret, homeDir = os.homedir(),
  verifyBinary = validateBinary, resolveCommonDir, writeFile = writeFileAtomicDurable,
  scanProcesses = defaultScanProfileProcesses, onInitStep } = {}) {
  const dir = path.join(store.directory, 'profile'), profilePath = path.join(dir, 'profile.json');
  const journalPath = path.join(dir, INIT_JOURNAL_NAME), stagingDir = path.join(dir, INIT_USERS_STAGING_NAME);
  if (pathExists(profilePath) && !pathExists(journalPath)) throw new Error('GAIA_QUEUE_PROFILE_EXISTS');
  if (!validPort(tailscalePort)) throw new Error('GAIA_QUEUE_PROFILE_SCHEMA');
  const profile = { authMode: AUTH_MODE, binary, passwordFile: path.join(dir, PASSWORD_FILE_NAME), port,
    scratchParent, serviceCheckout, sha256: PIN, tokenSecretFile: path.join(dir, TOKEN_SECRET_FILE_NAME),
    userId: crypto.randomUUID(),
    username: username === undefined ? `gaia_q_${crypto.randomBytes(12).toString('hex')}` : username };
  const secret = password === undefined ? crypto.randomBytes(36).toString('base64url') : password;
  const signingSecret = tokenSecret === undefined ? crypto.randomBytes(32).toString('hex') : tokenSecret;
  validateProfileSchema(profile);
  if (typeof secret !== 'string' || !PASSWORD_PATTERN.test(secret)) throw new Error('GAIA_QUEUE_PROFILE_PASSWORD');
  if (typeof signingSecret !== 'string' || !TOKEN_SECRET_PATTERN.test(signingSecret)) throw new Error('GAIA_QUEUE_PROFILE_TOKEN_SECRET');
  safeArgument(homeDir);
  checkoutIdentity(profile, store, resolveCommonDir, [], { requireBuiltin: true });
  verifyBinary(profile.binary);
  const trimmedSecret = secret.trim(), trimmedTokenSecret = signingSecret.trim();
  const expected = templates(dir, profile), passwordHash = hashPassword(trimmedSecret);
  const common = store.commonDir || path.dirname(store.directory);
  const loaded = withSourceDirectoryLock(common, () => {
    ensureDir(store.directory); ensureDir(dir);
    prepareInitDirectory(dir, { onInitStep, scanProcesses });
    for (const subdir of SUBDIRS) ensureDir(path.join(dir, subdir));
    writeFile(fs, journalPath, `${JSON.stringify({ version: 1, userId: profile.userId })}\n`);
    onInitStep?.('after-journal');
    for (const [file, contents] of [[profile.passwordFile, trimmedSecret], [profile.tokenSecretFile, trimmedTokenSecret],
      [path.join(dir, 'base.yaml'), expected.base],
      [path.join(dir, 'dags', `${DAG_NAME}.yaml`), expected.workflow]]) writeFile(fs, file, contents);
    onInitStep?.('after-files');
    writeViewerStore(dir, { userId: profile.userId, username: profile.username, passwordHash }, INIT_USERS_STAGING_NAME);
    onInitStep?.('after-users-staged');
    fs.renameSync(stagingDir, path.join(dir, USERS_DIR_NAME));
    fsyncDirectory(fs, dir);
    onInitStep?.('after-users-rename');
    writeFile(fs, path.join(dir, 'config.yaml'), expected.config);
    onInitStep?.('after-config-write');
    writeFile(fs, profilePath, `${JSON.stringify(profile)}\n`);
    onInitStep?.('after-profile-commit');
    fs.unlinkSync(journalPath);
    fsyncDirectory(fs, dir);
    return loadProfile(store, { verifyBinary, resolveCommonDir });
  });
  const systemdUnit = renderSystemdUnit({ binary: loaded.binary, configPath: loaded.config, profileDir: dir, homeDir });
  return { profileDir: loaded.dir, config: loaded.config, workflow: loaded.workflow, port: loaded.port, tailscalePort,
    identity: loaded.identity, systemdUnit,
    tailscaleServeCommand: `tailscale serve --bg --https=${tailscalePort} http://127.0.0.1:${loaded.port}` };
}

function checkStoreIdle(store) {
  const view = store.status();
  const pendingRuns = (view.requests || []).filter(r => !TERMINAL.has(r.phase)).length;
  const activeRun = Boolean(view.active);
  const blocked = Boolean(view.blocked);
  return { pendingRuns, activeRun, blocked, idle: pendingRuns === 0 && !activeRun && !blocked };
}

function acquirePortGuard({ host = '127.0.0.1', port } = {}) {
  return new Promise((resolve, reject) => {
    const server = net.createServer(socket => socket.destroy());
    server.once('error', () => reject(new Error('GAIA_QUEUE_MIGRATE_REFUSED')));
    server.listen({ host, port, exclusive: true }, () => {
      resolve(() => new Promise(done => {
        server.closeAllConnections?.();
        server.close(() => done());
      }));
    });
  });
}

function referencesProfileDir(text, dir) {
  return Boolean(text && (text === dir || text.includes(`${dir}/`) || text.includes(`${dir}\0`) || text.endsWith(dir)));
}

function ancestorPids(startPid, idFn) {
  const set = new Set();
  let pid = startPid;
  for (let i = 0; i < 64 && Number.isSafeInteger(pid) && pid >= 2 && !set.has(pid); i++) {
    set.add(pid);
    try { pid = idFn(pid).parent; } catch (_) { break; }
  }
  return set;
}

function defaultScanProfileProcesses(dir, { procRoot = '/proc', uid = process.getuid(), currentPid = process.pid, idFn = identity } = {}) {
  const ignored = ancestorPids(currentPid, idFn), matchedPids = [];
  const gone = err => err?.code === 'ENOENT' || err?.code === 'ESRCH';
  let entries;
  try { entries = fs.readdirSync(procRoot); } catch (_) { return { status: 'unknown', matchedPids }; }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid < 2 || ignored.has(pid)) continue;
    let stat, info, cmdline, comm;
    try { stat = fs.lstatSync(path.join(procRoot, entry)); }
    catch (err) { if (gone(err)) continue; return { status: 'unknown', matchedPids }; }
    if (stat.uid !== uid) continue;
    try { info = idFn(pid); }
    catch (err) { if (gone(err)) continue; return { status: 'unknown', matchedPids }; }
    if (['Z', 'X'].includes(info.state)) continue;
    try {
      cmdline = fs.readFileSync(path.join(procRoot, entry, 'cmdline'), 'utf8');
      comm = fs.readFileSync(path.join(procRoot, entry, 'comm'), 'utf8').trim();
    } catch (err) { if (gone(err)) continue; return { status: 'unknown', matchedPids }; }
    if (referencesProfileDir(cmdline, dir)) { matchedPids.push(pid); continue; }
    const maybeDagu = comm === 'dagu' || cmdline.includes('dagu');
    for (const reader of [() => fs.readlinkSync(path.join(procRoot, entry, 'cwd')),
      () => fs.readlinkSync(path.join(procRoot, entry, 'exe')),
      () => fs.readFileSync(path.join(procRoot, entry, 'environ'), 'utf8')]) {
      try { if (referencesProfileDir(reader(), dir)) { matchedPids.push(pid); break; } }
      catch (err) {
        if (gone(err)) break;
        if (err.code === 'EACCES' && !maybeDagu) continue;
        return { status: 'unknown', matchedPids };
      }
    }
  }
  return { status: matchedPids.length ? 'active' : 'clear', matchedPids };
}

function scanProfileProcesses(dir, scan = defaultScanProfileProcesses) {
  try { return scan(dir); } catch (_) { return { status: 'unknown', matchedPids: [] }; }
}

function sweepMigrationTmpFiles(dir) {
  sweepMatchingTmpFiles(dir, MIGRATION_TMP_PATTERN);
}

async function withPortAndLock({ port, common, guardPort }, action) {
  const releasePort = await guardPort({ port });
  try { return withSourceDirectoryLock(common, action); }
  finally { await releasePort(); }
}

function validateLegacyBasicProfile(store, dir, legacy, { verifyBinary, resolveCommonDir }) {
  validateLegacyBasicSchema(legacy);
  let password;
  try {
    const rawPassword = legacy.passwordFile === path.join(dir, LEGACY_PASSWORD_FILE_NAME) ? readChecked(legacy.passwordFile, 256) : '';
    if (!LEGACY_PASSWORD_PATTERN.test(rawPassword)) throw new Error();
    password = rawPassword.trim();
  } catch (_) { throw new Error('GAIA_QUEUE_PROFILE_PASSWORD'); }
  const passwordTooLong = Buffer.byteLength(password, 'utf8') > 72;
  checkoutIdentity(legacy, store, resolveCommonDir, [], { requireBuiltin: false });
  verifyBinary(legacy.binary);
  for (const subdir of SUBDIRS) checkEntry(path.join(dir, subdir), true);
  checkDags(dir, []);
  const expected = legacyBasicTemplates(dir, legacy);
  const config = path.join(dir, 'config.yaml'), workflow = path.join(dir, 'dags', `${DAG_NAME}.yaml`), base = path.join(dir, 'base.yaml');
  if (readChecked(config, 16384) !== expected.config || readChecked(base, 4096) !== expected.base ||
      readChecked(workflow, 16384) !== expected.workflow) throw new Error('GAIA_QUEUE_PROFILE_TEMPLATE');
  return { password, passwordTooLong };
}

function readMigrationJournal(dir) {
  try {
    const raw = JSON.parse(readChecked(path.join(dir, MIGRATION_JOURNAL_NAME), 8192));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
        Object.keys(raw).sort().join(',') !== 'next,phase,version' ||
        raw.version !== 1 || !['prepared', 'committing'].includes(raw.phase)) throw new Error();
    if (raw.next && typeof raw.next === 'object' && !Array.isArray(raw.next) && raw.next.sha256 === PREVIOUS_PIN) raw.next = { ...raw.next, sha256: PIN };
    validateProfileSchema(raw.next);
    if (raw.next.passwordFile !== path.join(dir, PASSWORD_FILE_NAME) ||
        raw.next.tokenSecretFile !== path.join(dir, TOKEN_SECRET_FILE_NAME)) throw new Error();
    return raw;
  } catch (_) { throw new Error('GAIA_QUEUE_PROFILE_MIGRATION_INCOMPLETE'); }
}

function validateResumableCommit(store, dir, next, { verifyBinary, resolveCommonDir }) {
  let password;
  try {
    const rawPassword = readChecked(next.passwordFile, 256);
    if (!PASSWORD_PATTERN.test(rawPassword)) throw new Error();
    password = rawPassword.trim();
    const rawSecret = readChecked(next.tokenSecretFile, 256);
    if (!TOKEN_SECRET_PATTERN.test(rawSecret)) throw new Error();
  } catch (_) { throw new Error('GAIA_QUEUE_PROFILE_MIGRATION_INCOMPLETE'); }
  checkoutIdentity(next, store, resolveCommonDir, [], { requireBuiltin: true });
  verifyBinary(next.binary);
  for (const subdir of SUBDIRS) checkEntry(path.join(dir, subdir), true);
  checkDags(dir, []);
  const expected = templates(dir, next);
  if (readChecked(path.join(dir, 'base.yaml'), 4096) !== expected.base ||
      readChecked(path.join(dir, 'dags', `${DAG_NAME}.yaml`), 16384) !== expected.workflow) {
    throw new Error('GAIA_QUEUE_PROFILE_TEMPLATE');
  }
  const hasUsers = pathExists(path.join(dir, USERS_DIR_NAME));
  const hasStaging = pathExists(path.join(dir, MIGRATION_USERS_STAGING_NAME));
  if (hasUsers === hasStaging) throw new Error('GAIA_QUEUE_PROFILE_MIGRATION_INCOMPLETE');
  checkUsers(dir, next, password, [], hasUsers ? USERS_DIR_NAME : MIGRATION_USERS_STAGING_NAME);
  return { password };
}

function commitBuiltIn({ dir, store, next, verifyBinary, resolveCommonDir, onMigrationStep, scanProcesses }) {
  const journalPath = path.join(dir, MIGRATION_JOURNAL_NAME);
  const stagingDir = path.join(dir, MIGRATION_USERS_STAGING_NAME);
  const usersDir = path.join(dir, USERS_DIR_NAME);
  const configPath = path.join(dir, 'config.yaml');
  const legacyPasswordFile = path.join(dir, LEGACY_PASSWORD_FILE_NAME);
  const profilePath = path.join(dir, 'profile.json');
  const expected = templates(dir, next);
  sweepMigrationTmpFiles(dir);
  writeFileAtomicDurable(fs, journalPath, `${JSON.stringify({ version: 1, phase: 'committing', next })}\n`);
  onMigrationStep?.('after-journal-committing');
  if ((fs.lstatSync(configPath).mode & 0o777) !== 0o000 && readChecked(configPath, 16384) !== expected.config) {
    fs.chmodSync(configPath, 0o000);
    onMigrationStep?.('after-config-inhibit');
    if (scanProfileProcesses(dir, scanProcesses).status !== 'clear') throw new Error('GAIA_QUEUE_MIGRATE_REFUSED');
  }
  if (!pathExists(usersDir)) {
    fs.renameSync(stagingDir, usersDir);
    fsyncDirectory(fs, dir);
  }
  onMigrationStep?.('after-users-rename');
  writeFileAtomicDurable(fs, configPath, expected.config);
  onMigrationStep?.('after-config-write');
  writeFileAtomicDurable(fs, profilePath, `${JSON.stringify(next)}\n`);
  onMigrationStep?.('after-profile-commit');
  loadProfile(store, { verifyBinary, resolveCommonDir, allowMigrationJournal: true });
  if (pathExists(legacyPasswordFile)) {
    fs.unlinkSync(legacyPasswordFile);
    fsyncDirectory(fs, dir);
  }
  onMigrationStep?.('after-legacy-unlink');
  if (pathExists(journalPath)) {
    fs.unlinkSync(journalPath);
    fsyncDirectory(fs, dir);
  }
  return loadProfile(store, { verifyBinary, resolveCommonDir });
}

async function resumeCommittingMigration({ store, dir, journal, apply, common, verifyBinary, resolveCommonDir,
  probe, guardPort, onMigrationStep, scanProcesses }) {
  const next = journal.next;
  const serviceCheckoutReady = serviceCheckoutSupportsBuiltin(next.serviceCheckout);
  if (serviceCheckoutReady) validateResumableCommit(store, dir, next, { verifyBinary, resolveCommonDir });
  const daemonReachable = await probe({ port: next.port }), idleState = checkStoreIdle(store);
  const processesClear = scanProfileProcesses(dir, scanProcesses).status === 'clear';
  const canMigrate = !daemonReachable && idleState.idle && serviceCheckoutReady && processesClear;
  if (!apply) {
    return { ok: true, dryRun: true, alreadyMigrated: false, migrated: false, resumable: true, canMigrate,
      fromAuthMode: 'basic', toAuthMode: AUTH_MODE, profileDir: dir, config: path.join(dir, 'config.yaml'),
      port: next.port, daemonReachable, processesClear, ...idleState, serviceCheckoutReady };
  }
  if (!serviceCheckoutReady) throw new Error('GAIA_QUEUE_SERVICE_CHECKOUT_OUTDATED');
  if (daemonReachable || !idleState.idle || !processesClear) throw new Error('GAIA_QUEUE_MIGRATE_REFUSED');
  const loaded = await withPortAndLock({ port: next.port, common, guardPort }, () => {
    if (!checkStoreIdle(store).idle || scanProfileProcesses(dir, scanProcesses).status !== 'clear') {
      throw new Error('GAIA_QUEUE_MIGRATE_REFUSED');
    }
    if (!serviceCheckoutSupportsBuiltin(next.serviceCheckout)) throw new Error('GAIA_QUEUE_SERVICE_CHECKOUT_OUTDATED');
    validateResumableCommit(store, dir, next, { verifyBinary, resolveCommonDir });
    return commitBuiltIn({ dir, store, next, verifyBinary, resolveCommonDir, onMigrationStep, scanProcesses });
  });
  return { ok: true, dryRun: false, alreadyMigrated: false, migrated: true, resumable: true, canMigrate: true,
    fromAuthMode: 'basic', toAuthMode: AUTH_MODE, profileDir: loaded.dir, config: loaded.config, port: loaded.port,
    identity: loaded.identity, daemonReachable: false, processesClear: true, pendingRuns: 0, activeRun: false,
    blocked: false, serviceCheckoutReady: true };
}

async function handleAlreadyMigrated({ store, dir, apply, common, verifyBinary, resolveCommonDir, probe, guardPort, scanProcesses }) {
  const loaded = loadProfile(store, { verifyBinary, resolveCommonDir });
  const legacyPasswordFile = path.join(dir, LEGACY_PASSWORD_FILE_NAME);
  const legacyPasswordPresent = pathExists(legacyPasswordFile);
  const daemonReachable = await probe({ port: loaded.port }), idleState = checkStoreIdle(store);
  const processesClear = scanProfileProcesses(dir, scanProcesses).status === 'clear';
  if (!apply || !legacyPasswordPresent) {
    return { ok: true, dryRun: !apply, alreadyMigrated: true, migrated: false,
      canMigrate: legacyPasswordPresent && !daemonReachable && idleState.idle && processesClear,
      cleanedLegacyPassword: false, legacyPasswordPresent, fromAuthMode: AUTH_MODE, toAuthMode: AUTH_MODE,
      profileDir: loaded.dir, config: loaded.config, port: loaded.port, identity: loaded.identity,
      daemonReachable, processesClear, ...idleState };
  }
  if (daemonReachable || !idleState.idle || !processesClear) throw new Error('GAIA_QUEUE_MIGRATE_REFUSED');
  const verified = await withPortAndLock({ port: loaded.port, common, guardPort }, () => {
    if (!checkStoreIdle(store).idle || scanProfileProcesses(dir, scanProcesses).status !== 'clear') {
      throw new Error('GAIA_QUEUE_MIGRATE_REFUSED');
    }
    if (pathExists(legacyPasswordFile)) { fs.unlinkSync(legacyPasswordFile); fsyncDirectory(fs, dir); }
    return loadProfile(store, { verifyBinary, resolveCommonDir });
  });
  return { ok: true, dryRun: false, alreadyMigrated: true, migrated: false, canMigrate: false,
    cleanedLegacyPassword: true, legacyPasswordPresent: false, fromAuthMode: AUTH_MODE, toAuthMode: AUTH_MODE,
    profileDir: verified.dir, config: verified.config, port: verified.port, identity: verified.identity,
    daemonReachable: false, processesClear: true, pendingRuns: 0, activeRun: false, blocked: false };
}

async function migrateProfile({ store, apply = false, verifyBinary = validateBinary, resolveCommonDir,
  probeDaemon: probe = probeDaemon, acquirePortGuard: guardPort = acquirePortGuard,
  scanProcesses = defaultScanProfileProcesses, onMigrationStep } = {}) {
  if (typeof store?.status !== 'function') throw new Error('GAIA_QUEUE_STORE_REQUIRED');
  if (process.getuid?.() === 0) throw new Error('GAIA_QUEUE_PROFILE_OWNER');
  const dir = path.join(store.directory, 'profile'), profilePath = path.join(dir, 'profile.json');
  const configPath = path.join(dir, 'config.yaml');
  const journalPath = path.join(dir, MIGRATION_JOURNAL_NAME), stagingDir = path.join(dir, MIGRATION_USERS_STAGING_NAME);
  const common = store.commonDir || path.dirname(store.directory);
  checkEntry(store.directory, true); checkEntry(dir, true);
  if (pathExists(path.join(dir, INIT_JOURNAL_NAME)) || pathExists(path.join(dir, INIT_USERS_STAGING_NAME))) {
    throw new Error('GAIA_QUEUE_PROFILE_INIT_INCOMPLETE');
  }
  const hasJournal = pathExists(journalPath);
  const journal = hasJournal ? readMigrationJournal(dir) : null;
  const configInhibited = pathExists(configPath) && (fs.lstatSync(configPath).mode & 0o777) === 0o000;
  if (journal?.phase === 'committing' || (journal?.phase === 'prepared' && configInhibited)) {
    return resumeCommittingMigration({ store, dir, journal, apply, common, verifyBinary, resolveCommonDir,
      probe, guardPort, onMigrationStep, scanProcesses });
  }
  let raw;
  try { raw = JSON.parse(readChecked(profilePath, 4096)); } catch (_) { throw new Error('GAIA_QUEUE_PROFILE_SCHEMA'); }
  if (!hasJournal && raw && typeof raw === 'object' && !Array.isArray(raw) && Object.hasOwn(raw, 'authMode')) {
    if (pathExists(path.join(dir, PIN_UPGRADE_JOURNAL_NAME)) || (raw.authMode === AUTH_MODE && raw.sha256 === PREVIOUS_PIN)) {
      return upgradeBuiltinProfilePin(
        { raw, store, dir, configPath, profilePath, apply, common, verifyBinary, resolveCommonDir, probe, guardPort, scanProcesses, onMigrationStep },
        { validateProfileSchema, checkoutIdentity, serviceCheckoutSupportsBuiltin, checkDags, checkUsers, templates,
          checkStoreIdle, scanProfileProcesses, withPortAndLock, loadProfile, SUBDIRS });
    }
    return handleAlreadyMigrated({ store, dir, apply, common, verifyBinary, resolveCommonDir, probe, guardPort, scanProcesses });
  }
  const { password, passwordTooLong } = validateLegacyBasicProfile(store, dir, raw, { verifyBinary, resolveCommonDir });
  const serviceCheckoutReady = serviceCheckoutSupportsBuiltin(raw.serviceCheckout);
  const usersExists = pathExists(path.join(dir, USERS_DIR_NAME));
  const daemonReachable = await probe({ port: raw.port }), idleState = checkStoreIdle(store);
  const processesClear = scanProfileProcesses(dir, scanProcesses).status === 'clear';
  const resumable = hasJournal || pathExists(stagingDir);
  const canMigrate = !daemonReachable && idleState.idle && processesClear && !usersExists && !passwordTooLong && serviceCheckoutReady;
  if (!apply) {
    return { ok: true, dryRun: true, alreadyMigrated: false, migrated: false, resumable, canMigrate,
      fromAuthMode: 'basic', toAuthMode: AUTH_MODE, profileDir: dir, config: configPath,
      port: raw.port, daemonReachable, processesClear, ...idleState, usersExists, serviceCheckoutReady, passwordTooLong };
  }
  if (passwordTooLong) throw new Error('GAIA_QUEUE_LEGACY_PASSWORD_TOO_LONG');
  if (!serviceCheckoutReady) throw new Error('GAIA_QUEUE_SERVICE_CHECKOUT_OUTDATED');
  if (usersExists) throw new Error('GAIA_QUEUE_MIGRATE_USERS_EXISTS');
  if (daemonReachable || !idleState.idle || !processesClear) throw new Error('GAIA_QUEUE_MIGRATE_REFUSED');
  const next = { authMode: AUTH_MODE, binary: raw.binary, passwordFile: path.join(dir, PASSWORD_FILE_NAME), port: raw.port,
    scratchParent: raw.scratchParent, serviceCheckout: raw.serviceCheckout, sha256: PIN,
    tokenSecretFile: path.join(dir, TOKEN_SECRET_FILE_NAME), userId: crypto.randomUUID(), username: raw.username };
  const tokenSecret = crypto.randomBytes(32).toString('hex');
  validateProfileSchema(next);
  const passwordHash = hashPassword(password);
  const committed = await withPortAndLock({ port: raw.port, common, guardPort }, () => {
    const current = JSON.parse(readChecked(profilePath, 4096));
    if (!pathExists(journalPath) && current && typeof current === 'object' && !Array.isArray(current) && Object.hasOwn(current, 'authMode')) {
      return { alreadyMigrated: true, loaded: loadProfile(store, { verifyBinary, resolveCommonDir }) };
    }
    if (!checkStoreIdle(store).idle || scanProfileProcesses(dir, scanProcesses).status !== 'clear') {
      throw new Error('GAIA_QUEUE_MIGRATE_REFUSED');
    }
    if (pathExists(path.join(dir, USERS_DIR_NAME))) throw new Error('GAIA_QUEUE_MIGRATE_USERS_EXISTS');
    if (!serviceCheckoutSupportsBuiltin(current.serviceCheckout)) throw new Error('GAIA_QUEUE_SERVICE_CHECKOUT_OUTDATED');
    const recheck = validateLegacyBasicProfile(store, dir, current, { verifyBinary, resolveCommonDir });
    if (recheck.passwordTooLong) throw new Error('GAIA_QUEUE_LEGACY_PASSWORD_TOO_LONG');
    if (recheck.password !== password || JSON.stringify(current) !== JSON.stringify(raw)) throw new Error('GAIA_QUEUE_MIGRATE_REFUSED');
    sweepMigrationTmpFiles(dir);
    removePrivateTree(stagingDir);
    if (pathExists(journalPath)) { fs.unlinkSync(journalPath); fsyncDirectory(fs, dir); }
    writeFileAtomicDurable(fs, next.passwordFile, password);
    writeFileAtomicDurable(fs, next.tokenSecretFile, tokenSecret);
    writeViewerStore(dir, { userId: next.userId, username: next.username, passwordHash }, MIGRATION_USERS_STAGING_NAME);
    writeFileAtomicDurable(fs, journalPath, `${JSON.stringify({ version: 1, phase: 'prepared', next })}\n`);
    onMigrationStep?.('after-prepared');
    // Dekker startup-inhibition barrier: revoke config.yaml readability before re-scanning /proc.
    fs.chmodSync(configPath, 0o000);
    onMigrationStep?.('after-config-inhibit');
    if (scanProfileProcesses(dir, scanProcesses).status !== 'clear') {
      fs.chmodSync(configPath, 0o600);
      removePrivateTree(stagingDir);
      for (const file of [journalPath, next.passwordFile, next.tokenSecretFile]) {
        if (pathExists(file)) fs.unlinkSync(file);
      }
      fsyncDirectory(fs, dir);
      throw new Error('GAIA_QUEUE_MIGRATE_REFUSED');
    }
    return { alreadyMigrated: false, loaded: commitBuiltIn({ dir, store, next, verifyBinary, resolveCommonDir, onMigrationStep, scanProcesses }) };
  });
  return { ok: true, dryRun: false, alreadyMigrated: committed.alreadyMigrated, migrated: !committed.alreadyMigrated,
    resumable, canMigrate: !committed.alreadyMigrated, fromAuthMode: committed.alreadyMigrated ? AUTH_MODE : 'basic',
    toAuthMode: AUTH_MODE, profileDir: committed.loaded.dir, config: committed.loaded.config, port: committed.loaded.port,
    identity: committed.loaded.identity, daemonReachable: false, processesClear: true, pendingRuns: 0,
    activeRun: false, blocked: false, serviceCheckoutReady: true };
}

function createQueueTransport({ store, profile, execute } = {}) {
  const selected = { binary: profile.binary, dir: profile.dir, config: profile.config, workflow: profile.workflow };
  const mutatingTransport = createTransport({ execute, store: { transportProfile(id, phase) {
    const req = store.getRequest(id);
    const allowed = { submitting: ['submitting'], cancelled: ['cancelled', 'stale-base'],
      claimed: ['preparing-toolset', 'running'] };
    if (!req || !allowed[phase]?.includes(req.phase)) throw new Error('GAIA_QUEUE_TRANSPORT_PHASE');
    return selected;
  } } });
  const statusTransport = createTransport({ execute, store: { transportProfile(id) {
    if (!store.getRequest(id)) throw new Error('GAIA_QUEUE_TRANSPORT_PHASE');
    return selected;
  } } });
  return { submit: id => mutatingTransport.submit(id), dequeue: id => mutatingTransport.dequeue(id),
    stop: id => mutatingTransport.stop(id), status: id => statusTransport.status(id) };
}

function probeDaemon({ host = '127.0.0.1', port, timeoutMs = 1500 } = {}) {
  return new Promise(resolve => {
    const socket = net.createConnection({ host, port });
    const finish = result => { socket.destroy(); resolve(result); };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.once('timeout', () => finish(false));
  });
}

module.exports = { DEFAULT_PORT, DEFAULT_TAILSCALE_PORT, QUEUE_NAME, DAG_NAME, PASSWORD_FILE_NAME,
  LEGACY_PASSWORD_FILE_NAME, TOKEN_SECRET_FILE_NAME, validateProfileSchema, templates, loadProfile,
  renderSystemdUnit, initProfile, migrateProfile, scanProfileProcesses: defaultScanProfileProcesses,
  createQueueTransport, probeDaemon };
