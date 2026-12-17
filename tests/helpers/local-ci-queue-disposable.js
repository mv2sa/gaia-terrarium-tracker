'use strict';

// Manual qualification only: requires the disposable namespace described by the caller.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { setInterval: ticks } = require('node:timers/promises');

const repo = path.resolve(__dirname, '../..'), evidencePath = '/tmp/queue-evidence';
const env = { PATH: '/usr/bin:/bin', LANG: 'C', HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1' };
const mkdir = dir => fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
const write = (file, data) => fs.writeFileSync(file, data, { mode: 0o600 });
let stage = 'confinement', evidenceReady = false, cliExit = null, cliCode = null, httpCode = null, stopTransport = null, requestPhase = null;

function confined() {
  assert.equal(process.platform, 'linux');
  assert.equal(process.env.QUEUE_DISPOSABLE_OPT_IN, 'yes');
  assert.deepEqual(os.networkInterfaces() && Object.keys(os.networkInterfaces()), ['lo']);
  const mounts = fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n');
  assert(mounts.some(line => / \/tmp .* - tmpfs /.test(line)));
  assert(mounts.some(line => / \/ .* ro[, ]/.test(line)));
  const init = fs.readFileSync('/proc/1/comm', 'utf8').trim();
  assert(['bwrap', 'node'].includes(init), 'private PID namespace required');
  const evidence = fs.lstatSync(evidencePath);
  assert(evidence.isDirectory() && !evidence.isSymbolicLink());
  assert.equal(fs.realpathSync(evidencePath), evidencePath);
  assert.equal(evidence.uid, process.getuid());
  assert.equal(evidence.mode & 0o7777, 0o700);
  assert.deepEqual(fs.readdirSync(evidencePath), []);
  const mount = mounts.find(line => line.split(' ')[4] === evidencePath);
  assert(mount, 'dedicated evidence mount required');
  const filesystem = mount.split(' - ')[1]?.split(' ')[0];
  assert(['ext4', 'xfs', 'btrfs', 'tmpfs'].includes(filesystem), 'local evidence filesystem required');
  evidenceReady = true;
}

function command(bin, args, cwd, timeout = 30000) {
  const result = spawnSync(bin, args, { cwd, env, encoding: 'utf8', timeout, maxBuffer: 1024 * 1024 });
  if (result.error) throw result.error;
  return result;
}

function copyClosure(checkout, scratch, mode) {
  const seen = new Set();
  const seams = {
    '.github/local-merge-policy.json': JSON.stringify({ version: 1, repo: 'example/fixture', base: 'master',
      owner: 'example', assurance: 'no-required-github-approvals-or-codeowners', requiredChecks: [] }),
    'scripts/delivery/readonly-remote.js': `'use strict';
const fs = require('fs');
exports.createReadonlyRemote = () => async () => ({ref:'refs/heads/master',
  object:{type:'commit',sha:fs.readFileSync(${JSON.stringify(path.join(scratch, 'remote-master.txt'))},'utf8').trim()}});
`,
    'scripts/local-ci/toolset-profile-real.js': fs.readFileSync(path.join(repo, 'scripts/local-ci/toolset-profile.js'), 'utf8'),
    'scripts/local-ci/toolset-profile.js': `'use strict';
const real = require('./toolset-profile-real');
module.exports = { ...real, systemTool(name) {
  if (real.REQUIRED_SYSTEM_TOOLS.includes(name)) return '/usr/bin/' + name;
  if (real.EXPLICIT_OPTIONAL_TOOLS.includes(name)) {
    throw Object.assign(new Error('Disposable fixture optional tool unavailable: ' + name), { code: 'TOOL_UNAVAILABLE' });
  }
  throw new Error('Unexpected tool in disposable fixture: ' + name);
} };
`,
    'scripts/local-ci/toolchain-inputs.js': `'use strict';
const fs = require('fs'), path = require('path');
const { defaultToolRoot } = require('./toolset-profile');
exports.resolveGateToolset = ({cwd}) => {
  if (!fs.existsSync(path.join(defaultToolRoot(cwd),'ready.json'))) throw new Error('not ready');
  return {dependencyDigest:'d'.repeat(64),toolchainDigest:'e'.repeat(64),environment:{PATH:'/usr/bin:/bin'}};
};
`,
    'scripts/local-ci/toolset-prepare.js': `'use strict';
const fs = require('fs'), path = require('path');
const { defaultToolRoot } = require('./toolset-profile');
exports.prepareToolset = async ({cwd}) => {
  fs.appendFileSync(${JSON.stringify(path.join(scratch, 'events.jsonl'))},JSON.stringify({event:'prepare',umaskOk:process.umask()===0o077})+'\\n');
  const root=defaultToolRoot(cwd); fs.mkdirSync(root,{recursive:true,mode:0o700});
  fs.writeFileSync(path.join(root,'ready.json'),'{}',{mode:0o600});
};
`,
    'scripts/local-ci/full-gate.js': `'use strict';
const fs = require('fs'), crypto = require('crypto');
const { acquireHeavyRunLease } = require('./resource-readiness');
const { observeCommittedCandidate } = require('./candidate-inputs');
const { receiptStore, bootId } = require('./gate-receipt');
const { ALL_STAGE_COMMANDS, commandIdentity } = require('./command-manifest');
exports.ensureFullGate = async ({cwd,signal}) => {
  const release=acquireHeavyRunLease(), event=${JSON.stringify(path.join(scratch, 'events.jsonl'))};
  const emit=eventName=>fs.appendFileSync(event,JSON.stringify({event:eventName,cwd})+'\\n');
  try {
    emit('start');
    await new Promise(resolve => {
      if (signal.aborted) return resolve();
      const timer=setTimeout(resolve,${mode === 'cancel-stop' ? 60000 : 3500});
      signal.addEventListener('abort',()=>{clearTimeout(timer);resolve();},{once:true});
    });
    emit('end');
    if (signal.aborted) return {success:false};
    const candidate=observeCommittedCandidate({cwd,env:{PATH:'/usr/bin:/bin'}}), store=receiptStore(cwd);
    const unlock=store.lock(), runId=crypto.randomUUID(), now=Date.now();
    try {
      unlock.recordRun({runId,phase:'terminal',status:'passed',startedAt:now,endedAt:now,terminal:true,
        candidate:{fingerprint:candidate.fingerprint,candidateTree:candidate.candidateTree},cleanupState:'clean'});
      store.publish({...candidate,version:1,status:'passed',runId,bootId:bootId(),startedAt:now,endedAt:now,
        commands:ALL_STAGE_COMMANDS.map(commandIdentity).map(id=>({id,status:'pass'}))});
    } finally { unlock(); }
    return {success:true,reused:false,runId};
  } finally { release(); }
};
`
  };
  function copy(relative) {
    if (seen.has(relative)) return;
    seen.add(relative);
    stage = `copy:${relative}`;
    const text = seams[relative] || fs.readFileSync(path.join(repo, relative), 'utf8');
    const target = path.join(checkout, relative);
    mkdir(path.dirname(target)); write(target, text);
    for (const match of text.matchAll(/require\(['"](\.[^'"]+)['"]\)/g)) {
      let dependency = path.normalize(path.join(path.dirname(relative), match[1]));
      assert(!dependency.startsWith('../'));
      if (!path.extname(dependency)) dependency += '.js';
      if (fs.existsSync(path.join(repo, dependency)) || seams[dependency]) copy(dependency);
    }
  }
  copy('scripts/local-ci/queue/cli.js');
  copy('.github/local-merge-policy.json');
  // Parity includes coordinator modules that are not necessarily in the closure.
  require('../../scripts/local-ci/queue/reconcile').COORDINATOR_FILES.forEach(copy);
}

async function waitFor(fn, label, timeout = 30000) {
  const signal = AbortSignal.timeout(timeout);
  try {
    for await (const _ of ticks(100, undefined, { signal })) {
      const value = await fn();
      if (value) return value;
    }
  } catch (error) { if (error.name !== 'AbortError') throw error; }
  throw new Error(`timeout: ${label}`);
}

function setup(root, mode) {
  const checkout = path.join(root, 'checkout'), scratch = path.join(root, 'scratch');
  const wtA = path.join(root, 'wt-a'), wtB = path.join(root, 'wt-b');
  mkdir(checkout); mkdir(scratch);
  const git = (cwd, ...args) => {
    stage = `git:${args[0]}`;
    const r = command('/usr/bin/git', args, cwd);
    assert.equal(r.status, 0, 'fixture git'); return r.stdout.trim();
  };
  git(checkout, 'init', '-q');
  git(checkout, 'config', 'user.name', 'Fixture');
  git(checkout, 'config', 'user.email', 'fixture@example.invalid');
  copyClosure(checkout, scratch, mode);
  stage = 'fixture-commit';
  git(checkout, 'add', '.'); git(checkout, 'commit', '-qm', 'fixture');
  const sha = git(checkout, 'rev-parse', 'HEAD');
  git(checkout, 'remote', 'add', 'origin', 'https://github.com/example/fixture.git');
  git(checkout, 'update-ref', 'refs/remotes/origin/master', sha);
  git(checkout, 'worktree', 'add', '-q', '--detach', wtA);
  git(checkout, 'worktree', 'add', '-q', '--detach', wtB);
  write(path.join(scratch, 'remote-master.txt'), sha);
  write(path.join(scratch, 'archive'), 'inert fixture');
  const ready = cwd => {
    const dir = path.join(git(cwd, 'rev-parse', '--absolute-git-dir'), 'ex02-toolset');
    mkdir(dir); write(path.join(dir, 'ready.json'), '{}');
  };
  ready(wtA);
  if (mode !== 'fifo') ready(wtB);
  return { checkout, scratch, wtA, wtB, sha, git };
}

async function api(port, token, method, route, body) {
  try {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(`http://127.0.0.1:${port}${route}`, {
      method, headers, body: body !== undefined ? JSON.stringify(body) : undefined,
      redirect: 'manual', signal: AbortSignal.timeout(3000)
    });
    httpCode = String(response.status);
    const text = route.startsWith('/api/v1/events/stream') ? (await response.body?.cancel(), '') : await response.text();
    return { status: httpCode, body: text };
  } catch (_) {
    httpCode = null;
    return { status: null, body: '' };
  }
}

async function login(port, username, password) {
  const res = await api(port, null, 'POST', '/api/v1/auth/login', { username, password });
  if (res.status !== '200') return { status: res.status, token: null, role: null };
  const parsed = JSON.parse(res.body);
  return { status: res.status, token: parsed.token || null, role: parsed.user?.role || null };
}

async function verifyMigrationStartupInhibition(binary, f) {
  stage = 'fifo-migration-inhibit';
  const profileMod = require(path.join(f.checkout, 'scripts/local-ci/queue/profile'));
  const { PIN, PREVIOUS_PIN } = require(path.join(f.checkout, 'scripts/local-ci/ae02/profile'));
  const migCommon = path.join(f.scratch, 'mig-common'), migStoreDir = path.join(migCommon, 'gaia-ci-queue-v1');
  const dir = path.join(migStoreDir, 'profile'), port = 19873, q = JSON.stringify;
  mkdir(migCommon); mkdir(migStoreDir); mkdir(dir);
  for (const sub of ['dags', 'data', 'logs', 'proc', 'queue']) mkdir(path.join(dir, sub));
  const username = 'gaia_q_0123456789abcdef012345', password = 'MigrateRacePass_0123456789abcdef';
  const legacyPass = path.join(dir, profileMod.LEGACY_PASSWORD_FILE_NAME), configPath = path.join(dir, 'config.yaml');
  const legacyProfile = { binary, passwordFile: legacyPass, port, scratchParent: f.scratch,
    serviceCheckout: f.checkout, sha256: PREVIOUS_PIN, username };
  const paths = [['dags_dir', 'dags'], ['data_dir', 'data'], ['log_dir', 'logs'],
    ['base_config', 'base.yaml'], ['proc_dir', 'proc'], ['queue_dir', 'queue']];
  const legacyConfig = `host: 127.0.0.1\nport: ${port}\ncheck_updates: false\nallow_web_upgrade: false\n` +
    'cors_allowed_origins: []\nterminal:\n  enabled: false\ncoordinator:\n  enabled: false\n  health_port: 0\n' +
    'scheduler:\n  port: 0\n  failover_recovery_window: "0s"\npaths:\n' +
    paths.map(([k, n]) => `  ${k}: ${q(`${dir}/${n}`)}\n`).join('') +
    `auth:\n  mode: basic\n  basic:\n    username: ${q(username)}\n    password_file: ${q(legacyPass)}\n` +
    `permissions:\n  write_dags: false\n  run_dags: false\nqueues:\n  enabled: true\n  config:\n    - name: ${profileMod.QUEUE_NAME}\n      max_concurrency: 1\n`;
  const workflow = `queue: ${profileMod.QUEUE_NAME}\nmax_clean_up_time_sec: 180\nretry_policy:\n  limit: 0\nsteps:\n` +
    `  - id: ci_all\n    run: ${q(`/usr/bin/node ${f.checkout}/scripts/local-ci/queue/cli.js worker`)}\n`;
  write(legacyPass, password); write(path.join(dir, 'profile.json'), `${JSON.stringify(legacyProfile)}\n`);
  write(path.join(dir, 'base.yaml'), '{}\n'); write(configPath, legacyConfig);
  write(path.join(dir, 'dags', `${profileMod.DAG_NAME}.yaml`), workflow);
  const migStore = { directory: migStoreDir, commonDir: migCommon, status: () => ({ active: null, blocked: null, requests: [] }) };
  // 1. Live pinned Dagu process running on legacy profile blocks migration even if probeDaemon races false.
  const liveLegacy = spawn(binary, ['start-all', '--config', configPath, '--context', 'local'],
    { cwd: dir, env: { ...env, HOME: dir, DAGU_HOME: dir }, stdio: 'ignore', detached: true });
  let liveExited = false;
  liveLegacy.on('close', () => { liveExited = true; });
  try {
    await waitFor(async () => (await api(port, null, 'GET', '/api/v1/health')).status === '200', 'legacy startup');
    await assert.rejects(() => profileMod.migrateProfile({ store: migStore, apply: true,
      resolveCommonDir: () => migCommon, probeDaemon: async () => false }), /GAIA_QUEUE_MIGRATE_REFUSED/);
  } finally {
    if (!liveExited && liveLegacy.pid) {
      try { process.kill(-liveLegacy.pid, 'SIGTERM'); } catch (_) { /* gone */ }
      await waitFor(() => liveExited, 'legacy shutdown', 5000);
    }
  }
  // 2. Concurrent pinned Dagu startup during cutover fails immediately on 0000 config.yaml inhibition (before scheduler start).
  let racingStartExit = null, racingStartOutput = '';
  const migrated = await profileMod.migrateProfile({
    store: migStore, apply: true, resolveCommonDir: () => migCommon,
    onMigrationStep: step => {
      if (step === 'after-config-inhibit') {
        const raced = spawnSync(binary, ['start-all', '--config', configPath, '--context', 'local'],
          { cwd: dir, env: { ...env, HOME: dir, DAGU_HOME: dir }, encoding: 'utf8', timeout: 5000 });
        racingStartExit = raced.status;
        racingStartOutput = `${raced.stdout || ''}\n${raced.stderr || ''}`;
      }
    }
  });
  assert.equal(migrated.migrated, true);
  assert.notEqual(racingStartExit, 0);
  assert.notEqual(racingStartExit, null);
  assert(racingStartOutput.includes('failed to read config') && racingStartOutput.includes('permission denied'));
  assert(!racingStartOutput.includes('Scheduler started'));
  // 3. Migrated profile boots cleanly under pinned Dagu with builtin viewer auth and preserved credentials.
  const liveBuiltin = spawn(binary, ['start-all', '--config', configPath, '--context', 'local'],
    { cwd: dir, env: { ...env, HOME: dir, DAGU_HOME: dir }, stdio: 'ignore', detached: true });
  let builtinExited = false;
  liveBuiltin.on('close', () => { builtinExited = true; });
  try {
    let auth = null;
    await waitFor(async () => {
      auth = await login(port, username, password);
      return auth.status === '200' && Boolean(auth.token);
    }, 'migrated startup');
    assert.equal(auth.role, 'viewer');
    assert.equal((await api(port, null, 'GET', '/api/v1/dags')).status, '401');
    assert.equal((await api(port, auth.token, 'POST', '/api/v1/remote-nodes',
      { name: 'rn', apiBaseUrl: 'http://127.0.0.1:9', authType: 'none' })).status, '403');
  } finally {
    if (!builtinExited && liveBuiltin.pid) {
      try { process.kill(-liveBuiltin.pid, 'SIGTERM'); } catch (_) { /* gone */ }
      await waitFor(() => builtinExited, 'migrated shutdown', 5000);
    }
  }
  const profilePath = path.join(dir, 'profile.json');
  const prior = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
  write(profilePath, `${JSON.stringify({ ...prior, sha256: PREVIOUS_PIN })}\n`);
  const migrationOptions = { store: migStore, resolveCommonDir: () => migCommon };
  assert.equal((await profileMod.migrateProfile(migrationOptions)).canMigrate, true);
  let pinRace;
  const upgraded = await profileMod.migrateProfile({ ...migrationOptions, apply: true, onMigrationStep: step => {
    if (step !== 'after-pin-config-inhibit') return;
    pinRace = spawnSync(binary, ['start-all', '--config', configPath, '--context', 'local'],
      { cwd: dir, env: { ...env, HOME: dir, DAGU_HOME: dir }, encoding: 'utf8', timeout: 5000 });
  } });
  assert(pinRace);
  assert.notEqual(pinRace.status, 0);
  assert.notEqual(pinRace.status, null);
  const pinRaceOutput = `${pinRace.stdout || ''}\n${pinRace.stderr || ''}`;
  assert(pinRaceOutput.includes('failed to read config') && pinRaceOutput.includes('permission denied'));
  assert(!pinRaceOutput.includes('Scheduler started'));
  assert.equal(upgraded.migrated, true);
  assert.equal(upgraded.pinUpgrade, true);
  assert.equal(profileMod.loadProfile(migStore, { resolveCommonDir: () => migCommon }).sha256, PIN);
}

async function scenario(binary, root, mode) {
  stage = 'fixture';
  const f = setup(root, mode), port = 19872;
  const cli = (...args) => command('/usr/bin/node', [path.join(f.checkout, 'scripts/local-ci/queue/cli.js'), ...args], f.checkout);
  const parsed = (result, expected = 0) => {
    cliExit = result.status;
    try { const value = JSON.parse(result.stderr); cliCode = /^GAIA_QUEUE_[A-Z_]+$/.test(value.code) ? value.code : null; }
    catch (_) { cliCode = null; }
    try {
      const value = JSON.parse(result.stdout);
      stopTransport = ['requested', 'already-settled', 'unknown'].includes(value.stopTransport) ? value.stopTransport : null;
      requestPhase = ['running', 'aborted', 'unknown'].includes(value.requests?.[0]?.phase) ? value.requests[0].phase : null;
    }
    catch (_) { stopTransport = null; }
    assert.equal(result.status, expected, 'CLI exit'); return JSON.parse(result.stdout);
  };
  stage = 'profile-init';
  const initialized = parsed(cli('profile-init', '--binary', binary, '--service-checkout', f.checkout,
    '--scratch-parent', f.scratch, '--port', String(port)));
  const profile = JSON.parse(fs.readFileSync(path.join(initialized.profileDir, 'profile.json'), 'utf8'));
  const password = fs.readFileSync(profile.passwordFile, 'utf8').trim();
  const tokenSecret = fs.readFileSync(profile.tokenSecretFile, 'utf8').trim();
  const initJson = JSON.stringify(initialized);
  assert(!initJson.includes(password) && !initJson.includes(profile.username) && !initJson.includes(tokenSecret));
  assert(initialized.systemdUnit.includes('KillMode=control-group') && initialized.systemdUnit.includes('TimeoutStopSec=200'));
  const log = fs.openSync(path.join(f.scratch, 'dagu.log'), 'wx', 0o600);
  const daemon = spawn(binary, ['start-all', '--config', initialized.config, '--context', 'local'],
    { cwd: initialized.profileDir, env: { ...env, HOME: initialized.profileDir, DAGU_HOME: initialized.profileDir },
      stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  let exited = false, bytes = 0, overflow = false;
  for (const stream of [daemon.stdout, daemon.stderr]) stream.on('data', chunk => {
    const remaining = Math.max(0, 1024 * 1024 - bytes);
    if (remaining) fs.writeSync(log, chunk.subarray(0, remaining));
    bytes += chunk.length;
    if (bytes > 1024 * 1024) { overflow = true; try { process.kill(-daemon.pid, 'SIGKILL'); } catch (_) { /* gone */ } }
  });
  daemon.on('close', () => { exited = true; });
  daemon.on('error', () => { exited = true; });
  const status = id => parsed(cli('status', id)).requests[0];
  const submit = (cwd, ...options) => parsed(cli('submit', '--cwd', cwd, ...options)).id;
  const lease = require(path.join(f.checkout, 'scripts/local-ci/resource-readiness')).defaultLeasePath();
  try {
    stage = 'startup';
    let session = null;
    await waitFor(async () => {
      if (exited) throw new Error('daemon exited');
      const auth = await login(port, profile.username, password);
      if (auth.status === '200' && auth.token) { session = auth; return true; }
      return false;
    }, 'startup');
    assert.equal(session.role, 'viewer');
    const token = session.token;
    assert.equal((await api(port, token, 'GET', '/api/v1/dags')).status, '200');
    assert.equal(parsed(cli('profile-verify')).daemonReachable, true);
    assert.equal(parsed(cli('profile-migrate')).alreadyMigrated, true);
    if (mode === 'fifo') {
      stage = 'fifo-http-unauthenticated';
      assert.equal((await api(port, null, 'GET', '/api/v1/dags')).status, '401');
      assert.equal((await api(port, null, 'GET', '/api/v1/dag-runs')).status, '401');
      assert.equal((await api(port, null, 'GET', '/api/v1/metrics')).status, '401');
      assert.equal((await api(port, null, 'GET', '/api/v1/events/stream')).status, '401');
      assert(['403', '500'].includes((await api(port, null, 'POST', '/api/v1/auth/setup',
        { username: 'attacker_01234567', password: 'AttackerPassword_0123456789' })).status));
      assert.equal((await login(port, 'attacker_01234567', 'AttackerPassword_0123456789')).status, '401');
      stage = 'fifo-http-wrong-password';
      assert.equal((await login(port, profile.username, 'wrong_password_value_0000')).status, '401');
      stage = 'fifo-http-viewer-reads';
      assert.equal((await api(port, token, 'GET', '/api/v1/dag-runs')).status, '200');
      assert.equal((await api(port, token, 'GET', '/api/v1/queues')).status, '200');
      assert.equal((await api(port, null, 'GET', `/api/v1/events/stream?token=${encodeURIComponent(token)}`)).status, '200');
      stage = 'fifo-submit';
      const id1 = submit(f.wtA, '--kind', 'validate', '--base-mode', 'live-master', '--pr', '42', '--label', 'wt-a');
      assert(/^pr42-wt-a-[a-f0-9]{12}$/.test(id1), `expected readable PR run ID, got ${id1}`);
      stage = 'fifo-submit-second';
      const { systemTool } = require(path.join(f.checkout, 'scripts/local-ci/toolset-profile'));
      const optionalTools = [];
      for (const name of ['shellcheck', 'hadolint']) {
        try { systemTool(name); } catch (error) {
          if (error.code !== 'TOOL_UNAVAILABLE') throw error;
          const fixture = path.join(f.scratch, `fixture-${name}`);
          write(fixture, 'fixture'); optionalTools.push(`--${name}`, fixture);
        }
      }
      const id2 = submit(f.wtB, '--kind', 'prepare-and-validate', '--base-mode', 'pinned-base',
        '--expected-base', f.sha, '--node-distribution', path.join(f.scratch, 'archive'), '--label', 'wt-b', ...optionalTools);
      assert(/^wt-b-[a-f0-9]{12}$/.test(id2), `expected readable label run ID, got ${id2}`);
      stage = 'fifo-http-dequeue';
      assert.equal((await api(port, token, 'GET', `/api/v1/dag-runs/ci-all/${id2}/dequeue`)).status, '403');
      stage = 'fifo-http-create';
      assert.equal((await api(port, token, 'POST', '/api/v1/dags', { name: 'probe' })).status, '403');
      stage = 'fifo-http-start';
      assert.equal((await api(port, token, 'POST', '/api/v1/dags/ci-all/start', {})).status, '403');
      stage = 'fifo-http-enqueue';
      assert.equal((await api(port, token, 'POST', '/api/v1/dags/ci-all/enqueue', {})).status, '403');
      stage = 'fifo-http-admin-denied';
      assert.equal((await api(port, token, 'POST', '/api/v1/remote-nodes',
        { name: 'rn', apiBaseUrl: 'http://127.0.0.1:9', authType: 'none' })).status, '403');
      assert.equal((await api(port, token, 'GET', '/api/v1/users')).status, '403');
      assert.equal((await api(port, token, 'POST', '/api/v1/users',
        { username: 'evil_user_01234567', password: 'EvilPassword_0123456789', role: 'admin' })).status, '403');
      assert.equal((await api(port, token, 'POST', '/api/v1/terminal/sessions', {})).status, '404');
      stage = 'fifo-http-password-immutable';
      assert.notEqual((await api(port, token, 'POST', '/api/v1/auth/change-password',
        { currentPassword: password, newPassword: 'RotatedPassword_0123456789abcdef' })).status, '200');
      assert.equal((await login(port, profile.username, password)).status, '200');
      stage = 'fifo-wait';
      parsed(cli('wait', id1, '--poll-sec', '1'));
      parsed(cli('wait', id2, '--poll-sec', '1'));
      const a = status(id1), b = status(id2);
      assert.equal(a.phase, 'completed'); assert.equal(a.result.deliveryAuthoritative, true);
      assert.equal(a.result.liveBaseMatchedAtEnd, true); assert.equal(a.result.reused, false);
      assert.equal(a.result.cleanup, 'confirmed'); assert.equal(b.phase, 'completed');
      assert.equal(b.result.toolsetPrepared, true); assert.equal(b.result.deliveryAuthoritative, false);
      assert.equal(b.result.cleanup, 'confirmed');
      const events = fs.readFileSync(path.join(f.scratch, 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
      assert.deepEqual(events.filter(e => e.event !== 'prepare').map(e => [e.event, e.cwd]),
        [['start', f.wtA], ['end', f.wtA], ['start', f.wtB], ['end', f.wtB]]);
      assert(events.some(e => e.event === 'prepare' && e.umaskOk));
      stage = 'fifo-http-readable-ids-and-labels';
      const runsRes = await api(port, token, 'GET', '/api/v1/dag-runs');
      assert.equal(runsRes.status, '200');
      const runs = JSON.parse(runsRes.body).dagRuns || [];
      const run1 = runs.find(r => r.dagRunId === id1);
      const run2 = runs.find(r => r.dagRunId === id2);
      assert(run1 && Array.isArray(run1.labels) && run1.labels.includes('pr=42') && run1.labels.includes('label=pr42-wt-a'));
      assert(run2 && Array.isArray(run2.labels) && run2.labels.includes('label=wt-b'));
      await verifyMigrationStartupInhibition(binary, f);
    } else if (mode === 'cancel-stop') {
      stage = 'cancel-submit';
      const id1 = submit(f.wtA, '--kind', 'validate', '--pr', '77', '--label', 'stop-me');
      assert(/^pr77-stop-me-[a-f0-9]{12}$/.test(id1));
      await waitFor(() => status(id1).phase === 'running' && fs.existsSync(lease), 'active lease');
      const id2 = submit(f.wtB, '--kind', 'validate', '--label', 'cancel-me');
      const id3 = submit(f.wtB, '--kind', 'validate');
      assert(/^cancel-me-[a-f0-9]{12}$/.test(id2));
      assert(/^[a-f0-9]{32}$/.test(id3));
      const cancelled = parsed(cli('cancel', id2)).requests[0];
      assert.equal(cancelled.phase, 'cancelled'); assert.equal(cancelled.dequeue, 'confirmed');
      write(path.join(f.scratch, 'remote-master.txt'), 'b'.repeat(40));
      const stale = parsed(cli('wait', id3, '--poll-sec', '1', '--check-base-sec', '1'), 1).requests[0];
      assert.equal(stale.phase, 'stale-base'); assert.equal(stale.dequeue, 'confirmed');
      assert.equal(stale.result.observedRemoteMaster, 'b'.repeat(40));
      stage = 'stop';
      assert(['requested', 'already-settled'].includes(parsed(cli('stop', id1)).stopTransport));
      const stopped = await waitFor(() => { const r = status(id1); return r.phase === 'aborted' && r; }, 'stop');
      assert.equal(stopped.result.cleanup, 'confirmed');
    } else {
      stage = 'crash-seed';
      const store = require(path.join(f.checkout, 'scripts/local-ci/queue/store')).createQueueStore({ cwd: f.checkout });
      const reconcile = require(path.join(f.checkout, 'scripts/local-ci/queue/reconcile'));
      stage = 'crash-inspect';
      const inspected = await reconcile.inspectCandidateForSubmit({ checkout: f.wtA, serviceCheckout: f.checkout,
        commonDir: store.commonDir }, { home: '/nonexistent' });
      const id0 = '0'.repeat(32), boot = require(path.join(f.checkout, 'scripts/local-ci/gate-receipt')).bootId();
      stage = 'crash-reserve';
      store.reserve({ id: id0, kind: 'prepare-and-validate', checkout: f.wtA, expectedBase: inspected.expectedBase,
        sourcePin: inspected.sourcePin, candidatePin: null,
        toolset: { nodeDistribution: path.join(f.scratch, 'archive'),
          nodeDistributionSha256: require('node:crypto').createHash('sha256').update('inert fixture').digest('hex'),
          shellcheck: null, hadolint: null } });
      store.confirm(id0);
      stage = 'crash-activate';
      store.beginExecution(id0, { phase: 'preparing-toolset', worker: { pid: 999999, pgid: 999999, startTicks: '1', bootId: boot } });
      mkdir(lease); write(path.join(lease, 'owner.json'), JSON.stringify({ version: 1, pid: 999999, startTicks: '1', token: crypto.randomUUID() }));
      // Spawn a surviving detached preparation descendant unrecognized by legacy scanHeavyProcesses().
      const survivor = spawn('/bin/sh', ['-c', 'sleep 30'], { cwd: f.wtA, detached: true, stdio: 'ignore' });
      try {
        stage = 'crash-submit';
        const id1 = submit(f.wtA, '--kind', 'validate');
        stage = 'crash-hold';
        await waitFor(() => parsed(cli('status')).blocked?.requestId === id0, 'crash block');
        assert.equal(status(id1).phase, 'queued');
        stage = 'crash-survivor-blocks';
        const blockedDry = parsed(cli('reconcile'));
        assert.equal(blockedDry.canReconcile, false);
        assert.equal(blockedDry.checks.prepProcesses.status, 'active');
        assert.notEqual(cli('reconcile', '--apply', '--quarantine-lease', '--confirm-no-prep-descendants').status, 0);
        assert(fs.existsSync(lease));
        process.kill(-survivor.pid, 'SIGKILL');
        await waitFor(() => { try { process.kill(survivor.pid, 0); return false; } catch (_) { return true; } }, 'survivor exit');
        const dry = parsed(cli('reconcile'));
        assert.equal(dry.dryRun, true); assert.equal(dry.canReconcile, true);
        assert.equal(dry.needsQuarantineLease, true); assert.equal(dry.needsConfirmNoPrepDescendants, true);
        assert.notEqual(cli('reconcile', '--apply').status, 0); assert(fs.existsSync(lease));
        assert.notEqual(cli('reconcile', '--apply', '--quarantine-lease').status, 0); assert(fs.existsSync(lease));
        const applied = parsed(cli('reconcile', '--apply', '--quarantine-lease', '--confirm-no-prep-descendants'));
        assert.equal(applied.reconciled, true); assert(fs.existsSync(path.join(applied.quarantinedTo, 'archived-lease')));
        parsed(cli('wait', id1, '--poll-sec', '1'));
        assert.equal(status(id1).result.cleanup, 'confirmed');
      } finally {
        try { process.kill(-survivor.pid, 'SIGKILL'); } catch (_) { /* already exited */ }
      }
      stage = 'reboot-fence';
      const stateFile = path.join(store.directory, 'state.json'), state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      const old = structuredClone(state.requests.find(r => r.id !== id0)), idOld = 'f'.repeat(32);
      Object.assign(old, { id: idOld, sequence: state.next++, phase: 'queued', consumed: false, boot: 'prior-boot-id',
        claimedAt: null, worker: null, terminalAt: null, reason: null, result: null });
      state.boot = 'prior-boot-id'; state.requests.push(old); write(stateFile, JSON.stringify(state));
      assert.equal(status(idOld).phase, 'fenced-reboot');
      const id2 = submit(f.wtB, '--kind', 'validate', '--pr', '88', '--label', 'pre-cutover');
      assert(/^[a-f0-9]{32}$/.test(id2), `expected legacy 32-hex before cutover, got ${id2}`);
      parsed(cli('wait', id2, '--poll-sec', '1'));
      assert.equal(status(id2).phase, 'completed');
      assert.equal(status(idOld).phase, 'fenced-reboot');
      stage = 'readable-ids-cutover';
      const cutoverDry = parsed(cli('readable-ids-enable'));
      assert.equal(cutoverDry.dryRun, true); assert.equal(cutoverDry.canEnable, true);
      const cutoverApply = parsed(cli('readable-ids-enable', '--apply'));
      assert.equal(cutoverApply.enabled, true); assert.equal(cutoverApply.alreadyEnabled, false);
      const cutoverAgain = parsed(cli('readable-ids-enable', '--apply'));
      assert.equal(cutoverAgain.enabled, true); assert.equal(cutoverAgain.alreadyEnabled, true);
      const id3 = submit(f.wtB, '--kind', 'validate', '--pr', '88', '--label', 'post-cutover');
      assert(/^pr88-post-cutover-[a-f0-9]{12}$/.test(id3), `expected readable ID after cutover, got ${id3}`);
      parsed(cli('wait', id3, '--poll-sec', '1'));
      assert.equal(status(id3).phase, 'completed');
    }
    assert.equal(fs.existsSync(lease), false);
    assert.equal(overflow, false);
    const daguLog = fs.readFileSync(path.join(f.scratch, 'dagu.log'), 'utf8');
    assert(!daguLog.includes(password) && !daguLog.includes(tokenSecret) && !daguLog.includes(token));
  } finally {
    if (!exited && daemon.pid) {
      try { process.kill(-daemon.pid, 'SIGTERM'); } catch (_) { /* gone */ }
      await waitFor(() => exited, 'daemon shutdown', 5000).catch(async () => {
        try { process.kill(-daemon.pid, 'SIGKILL'); } catch (_) { /* gone */ }
        await waitFor(() => exited, 'daemon shutdown confirmation', 2000);
      });
    }
    fs.closeSync(log);
  }
}

async function main() {
  confined();
  stage = 'arguments';
  assert.equal(process.argv.length, 5);
  assert.equal(process.argv[2], '--inside');
  const binary = process.argv[3], mode = process.argv[4];
  assert(['fifo', 'cancel-stop', 'crash-reboot'].includes(mode));
  require('../../scripts/local-ci/ae02/profile').validateBinary(binary);
  const root = fs.mkdtempSync('/tmp/queue-disposable-');
  await scenario(binary, root, mode);
  write(path.join(evidencePath, 'result.json'), JSON.stringify({ scenario: mode, outcome: 'passed', realGate: false }) + '\n');
  process.stdout.write(`Queue disposable: ${mode} passed; no real gate ran.\n`);
}

if (require.main === module) main().catch(error => {
  if (evidenceReady) {
    const errorCode = /^GAIA_QUEUE_[A-Z_]+$/.test(error?.message || '') ? error.message : null;
    try { write(path.join(evidencePath, 'failure.json'), JSON.stringify({ stage, cliExit, cliCode, httpCode, errorCode, stopTransport, requestPhase }) + '\n'); }
    catch (_) { /* Never emit unsafe diagnostics. */ }
  }
  process.stderr.write(`Queue disposable failed at ${stage}.\n`);
  process.exitCode = 1;
});
