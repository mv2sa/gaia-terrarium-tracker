'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const os = require('node:os');
const { PIN, validateBinary, checkEntry, readChecked, safeArgument } = require('../ae02/profile');
const { trustedDirectory } = require('../../delivery/admin-store-private');
const { writeFileAtomicDurable, fsyncDirectory } = require('../../../lib/atomic-write');
const { createTransport } = require('../ae03/transport');

const DEFAULT_PORT = 8845, DEFAULT_TAILSCALE_PORT = 8445;
const QUEUE_NAME = 'ae-pilot', DAG_NAME = 'ci-all', PASSWORD_FILE_NAME = 'basic-auth.password';
const SUBDIRS = ['dags', 'data', 'logs', 'proc', 'queue'];
const validPort = port => Number.isInteger(port) && port >= 1024 && port <= 65535;

function validateProfileSchema(profile) {
  try {
    if (!profile || typeof profile !== 'object' || Array.isArray(profile) ||
        Object.keys(profile).sort().join(',') !== 'binary,passwordFile,port,scratchParent,serviceCheckout,sha256,username' ||
        profile.sha256 !== PIN || !validPort(profile.port) || typeof profile.username !== 'string' ||
        !/^[A-Za-z0-9_-]{16,128}$/.test(profile.username)) throw new Error();
    for (const key of ['binary', 'passwordFile', 'scratchParent', 'serviceCheckout']) safeArgument(profile[key]);
  } catch (_) { throw new Error('GAIA_QUEUE_PROFILE_SCHEMA'); }
}

function templates(profileDir, profile) {
  safeArgument(profileDir); validateProfileSchema(profile);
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
    workflow: `queue: ${QUEUE_NAME}\nmax_clean_up_time_sec: 180\nretry_policy:\n  limit: 0\nsteps:\n` +
      `  - id: ci_all\n    run: ${q(`/usr/bin/node ${profile.serviceCheckout}/scripts/local-ci/queue/cli.js worker`)}\n`,
  };
}

function checkoutIdentity(profile, store, resolveCommonDir, identities) {
  for (const [directory, options] of [[profile.serviceCheckout, {}], [profile.scratchParent, { privateMode: true }]]) {
    const st = trustedDirectory(directory, options);
    if (st.uid !== process.getuid()) throw new Error('GAIA_QUEUE_PROFILE_OWNER');
    identities.push([st.dev, st.ino, st.mode, st.uid]);
  }
  const common = resolveCommonDir ? resolveCommonDir(profile.serviceCheckout) :
    path.dirname(require('../ae02/store').createAdmissionStore({ cwd: profile.serviceCheckout }).directory);
  if (common !== (store.commonDir || path.dirname(store.directory))) throw new Error('GAIA_QUEUE_PROFILE_SCOPE');
  for (const part of ['scripts', 'scripts/local-ci', 'scripts/local-ci/queue', 'scripts/local-ci/queue/cli.js']) {
    const st = checkEntry(path.join(profile.serviceCheckout, part), !part.endsWith('.js'), false);
    if (st.uid !== process.getuid()) throw new Error('GAIA_QUEUE_PROFILE_OWNER');
    identities.push([st.dev, st.ino, st.mode, st.uid]);
  }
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

function loadProfile(store, { verifyBinary = validateBinary, resolveCommonDir } = {}) {
  const dir = path.join(store.directory, 'profile'), identities = [];
  checkEntry(store.directory, true); checkEntry(dir, true);
  const raw = readChecked(path.join(dir, 'profile.json'), 4096);
  let profile;
  try { profile = JSON.parse(raw); } catch (_) { throw new Error('GAIA_QUEUE_PROFILE_SCHEMA'); }
  validateProfileSchema(profile);
  if (profile.passwordFile !== path.join(dir, PASSWORD_FILE_NAME) ||
      !/^[A-Za-z0-9_-]{24,128}\n?$/.test(readChecked(profile.passwordFile, 256))) {
    throw new Error('GAIA_QUEUE_PROFILE_PASSWORD');
  }
  checkoutIdentity(profile, store, resolveCommonDir, identities);
  verifyBinary(profile.binary);
  const expected = templates(dir, profile);
  for (const subdir of SUBDIRS) {
    const st = checkEntry(path.join(dir, subdir), true);
    identities.push([st.dev, st.ino, st.mode, st.uid]);
  }
  checkDags(dir, identities);
  const config = path.join(dir, 'config.yaml'), workflow = path.join(dir, 'dags', `${DAG_NAME}.yaml`);
  const base = path.join(dir, 'base.yaml');
  if (readChecked(config, 16384) !== expected.config || readChecked(base, 4096) !== expected.base ||
      readChecked(workflow, 16384) !== expected.workflow) throw new Error('GAIA_QUEUE_PROFILE_TEMPLATE');
  for (const filename of [dir, path.join(dir, 'profile.json'), profile.passwordFile, config, base, workflow]) {
    const st = fs.lstatSync(filename);
    identities.push([st.dev, st.ino, st.mode, st.uid]);
  }
  const identity = crypto.createHash('sha256').update(JSON.stringify({ raw, expected, identities })).digest('hex');
  return { ...profile, dir, config, workflow, identity };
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

function initProfile({ store, binary, serviceCheckout, scratchParent, port = DEFAULT_PORT,
  tailscalePort = DEFAULT_TAILSCALE_PORT, username, password, homeDir = os.homedir(),
  verifyBinary = validateBinary, resolveCommonDir } = {}) {
  const dir = path.join(store.directory, 'profile'), profilePath = path.join(dir, 'profile.json');
  try { fs.lstatSync(profilePath); throw new Error('GAIA_QUEUE_PROFILE_EXISTS'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (!validPort(tailscalePort)) throw new Error('GAIA_QUEUE_PROFILE_SCHEMA');
  const profile = { binary, passwordFile: path.join(dir, PASSWORD_FILE_NAME), port, scratchParent, serviceCheckout,
    sha256: PIN, username: username === undefined ? `gaia_q_${crypto.randomBytes(12).toString('hex')}` : username };
  const secret = password === undefined ? crypto.randomBytes(36).toString('base64url') : password;
  validateProfileSchema(profile);
  if (typeof secret !== 'string' || !/^[A-Za-z0-9_-]{24,128}\n?$/.test(secret)) {
    throw new Error('GAIA_QUEUE_PROFILE_PASSWORD');
  }
  safeArgument(homeDir);
  checkoutIdentity(profile, store, resolveCommonDir, []);
  verifyBinary(profile.binary);
  ensureDir(store.directory); ensureDir(dir);
  for (const subdir of SUBDIRS) ensureDir(path.join(dir, subdir));
  const expected = templates(dir, profile);
  for (const [file, contents] of [[profile.passwordFile, secret], [profilePath, `${JSON.stringify(profile)}\n`],
    [path.join(dir, 'base.yaml'), expected.base], [path.join(dir, 'config.yaml'), expected.config],
    [path.join(dir, 'dags', `${DAG_NAME}.yaml`), expected.workflow]]) writeFileAtomicDurable(fs, file, contents);
  const loaded = loadProfile(store, { verifyBinary, resolveCommonDir });
  const systemdUnit = renderSystemdUnit({ binary: loaded.binary, configPath: loaded.config, profileDir: dir, homeDir });
  return { profileDir: loaded.dir, config: loaded.config, workflow: loaded.workflow, port: loaded.port, tailscalePort,
    identity: loaded.identity, systemdUnit,
    tailscaleServeCommand: `tailscale serve --bg --https=${tailscalePort} http://127.0.0.1:${loaded.port}` };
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
  validateProfileSchema, templates, loadProfile, renderSystemdUnit, initProfile, createQueueTransport, probeDaemon };
