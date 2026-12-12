'use strict';

// This executable is loaded FROM the verified snapshot, in a fresh Node process.
// Neither CLI main nor ensureFullGate is called here: no recursion/skip flag.
const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const SNAPSHOT_CHILD_UMASK = 0o022;
const PROJECT_CLOSEOUT_V2_MODE = 'admin-project-closeout-v2';

function resolveLaneTmpRoot(cwd, baseEnv, fallbackTmpRoot) {
  const dir = baseEnv.TMPDIR;
  if (typeof dir !== 'string' || !path.isAbsolute(dir) || dir === cwd || dir.startsWith(cwd + path.sep)) return fallbackTmpRoot;
  try {
    const stat = fs.lstatSync(dir);
    if (stat.isDirectory() && !stat.isSymbolicLink() && fs.realpathSync(dir) === dir &&
        stat.uid === process.getuid() && (stat.mode & 0o077) === 0) return dir;
  } catch (_) { /* Fall back to the existing scratch policy. */ }
  return fallbackTmpRoot;
}

async function execute(mode) {
  const callerUmask = process.umask();
  process.umask(SNAPSHOT_CHILD_UMASK);
  try { return await executeWithMode(mode); }
  finally { process.umask(callerUmask); }
}

async function executeWithMode(mode) {
  const adminMode = ['admin-release-reservation-v1', 'admin-project-closeout-v1'].includes(mode);
  const projectCloseoutV2Mode = mode === PROJECT_CLOSEOUT_V2_MODE;
  const diagnosticMode = ['diagnostic-native-closeout-v2', 'diagnostic-native-cohort-v1', 'diagnostic-native-companions-v1'].includes(mode);
  if (!['inspect', 'run', 'delivery-preflight', 'delivery-ready'].includes(mode) && !adminMode && !projectCloseoutV2Mode && !diagnosticMode) {
    throw new Error('Invalid snapshot runner mode.');
  }
  const { STAGE_ORDER, ALL_STAGE_COMMANDS, commandIdentity } = require('./command-manifest');
  const commands = ALL_STAGE_COMMANDS.map(commandIdentity);
  if (mode === 'inspect') return { commands };
  const cwd = process.cwd(), scratchOpts = { root: cwd };
  const bindingPath = path.join(path.dirname(cwd), 'python-source.json');
  const binding = JSON.parse(fs.readFileSync(bindingPath, 'utf8'));
  if (process.env.EX02_PYTHON_SNAPSHOT !== bindingPath || binding.root !== cwd || binding.version !== 1) {
    throw new Error('Missing coordinator Python source binding.');
  }
  if (diagnosticMode) {
    if (process.env.EX02_ADMIN_PROFILE_BINDING !== undefined || process.env.EX02_PROJECT_CLOSEOUT_V2_BINDING !== undefined) {
      throw new Error('Administrative binding in diagnostic runner is forbidden.');
    }
    const { executeNativeQualificationDiagnostic } = require('./native-qualification-profile');
    return executeNativeQualificationDiagnostic({ cwd, baseEnv: { ...process.env }, mode,
      internalTerminal: mode === 'diagnostic-native-closeout-v2' });
  }
  if (mode === 'delivery-preflight') {
    const { executeDeliveryPreflight } = require('./delivery-preflight-profile');
    return executeDeliveryPreflight({ cwd, baseEnv: { ...process.env } });
  }
  if (mode === 'delivery-ready') {
    const { executeDeliveryReady } = require('./delivery-ready-profile');
    return executeDeliveryReady({ cwd, baseEnv: { ...process.env }, bindingPath: path.join(cwd, '.local-ci-tmp/delivery-ready-binding.json') });
  }
  if (adminMode) {
    const { readAdminProfileBinding, executeAdminProfile } = require('./admin-profile');
    const profilePath = path.join(path.dirname(cwd), 'admin-profile-binding.json');
    if (process.env.EX02_ADMIN_PROFILE_BINDING !== profilePath) throw new Error('Missing administrative snapshot binding.');
    const profile = readAdminProfileBinding({ cwd, mode, file: profilePath });
    const { sourceIdentity, git } = require('./candidate-inputs');
    const actual = sourceIdentity(cwd);
    if (actual.candidateTree !== profile.tree || actual.sourceDigest !== profile.componentDigests.sourceDigest ||
        git(cwd, ['rev-parse', '--verify', 'origin/master']).trim() !== profile.comparisonBase ||
        git(cwd, ['rev-parse', '--verify', 'HEAD']).trim() !== profile.comparisonBase) {
      throw new Error('Administrative snapshot source or comparison base changed.');
    }
    return executeAdminProfile({ binding: profile, cwd, baseEnv: { ...process.env } });
  }
  if (projectCloseoutV2Mode) {
    const bindingPath = path.join(path.dirname(cwd), 'project-closeout-v2-binding.json');
    if (process.env.EX02_PROJECT_CLOSEOUT_V2_BINDING !== bindingPath) {
      throw new Error('Missing project closeout v2 snapshot binding.');
    }
    const { readProjectCloseoutBinding, executeProjectCloseoutProfile } = require('../delivery/project-closeout-profile');
    const { sourceIdentity, git } = require('./candidate-inputs');
    const binding = readProjectCloseoutBinding({ cwd, mode, file: bindingPath });
    const actual = sourceIdentity(cwd);
    if (actual.candidateTree !== binding.tree || actual.sourceDigest !== binding.componentDigests.sourceDigest ||
        git(cwd, ['rev-parse', '--verify', 'origin/master']).trim() !== binding.comparisonBase ||
        git(cwd, ['rev-parse', '--verify', 'HEAD']).trim() !== binding.comparisonBase) {
      throw new Error('Project closeout v2 snapshot source or comparison base changed.');
    }
    return executeProjectCloseoutProfile({ binding, cwd, baseEnv: { ...process.env } });
  }
  const { runLanes, laneTmpDir } = require('./lane-runner');
  const { prepareScratch, cleanVisionBasetemp, buildCommandEnv, tmpScratchDir } = require('./scratch-env');
  const { runTier1Checks, describeTier1Failure } = require('./preflight');
  const { browserEvidenceCapture } = require('./gate-evidence');
  prepareScratch({ opts: scratchOpts });
  fs.mkdirSync(process.env.HOME, { recursive: true, mode: 0o700 });
  const baseEnv = { ...process.env };
  const preflight = runTier1Checks(STAGE_ORDER, { root: cwd,
    execImpl: () => execFileSync('git', ['rev-parse', '--is-shallow-repository'], { cwd, env: baseEnv, encoding: 'utf8' }),
    spawnImpl: (command, args, options) => spawnSync(command, args, { ...options, cwd, env: baseEnv })
  });
  if (!preflight.ok) throw new Error(describeTier1Failure(preflight.findings));
  const identities = new Map(ALL_STAGE_COMMANDS.map(command => [command.id, commandIdentity(command)]));
  const progressFile = path.join(cwd, '.local-ci-tmp/gate-progress.json');
  const recorded = [];
  const captureBrowser = browserEvidenceCapture(cwd);
  const serialize = command => ({ id: identities.get(command.id), status: command.status,
    exitCode: Number.isSafeInteger(command.exitCode) ? command.exitCode : null,
    signal: command.signal || null, durationMs: command.durationMs });
  const progress = command => {
    if (!identities.has(command.id)) throw new Error('Unregistered snapshot command result.');
    recorded.push(serialize(command));
    // Replace atomically: concurrent lanes report here, and an interrupted write must never
    // leave truncated diagnostics for evidence retention.
    const temporary = `${progressFile}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(recorded));
    fs.renameSync(temporary, progressFile);
    if (command.id === 'test' || command.id === 'test-coverage-js') {
      const target = path.join(cwd, '.local-ci-tmp/gate-node-evidence');
      fs.mkdirSync(target, { recursive: true, mode: 0o700 });
      let bytes = 0;
      for (const name of ['coverage-final.json', 'coverage-summary.json', 'node-policy.json']) {
        const file = path.join(cwd, 'coverage', name);
        if (fs.existsSync(file)) {
          if (!fs.lstatSync(file).isFile() || fs.realpathSync(file) !== file) throw new Error('Unsafe Node evidence.');
          bytes += fs.statSync(file).size;
          if (bytes > 256 * 1024 ** 2) throw new Error('Node evidence exceeds retention limit.');
          fs.copyFileSync(file, path.join(target, name));
        }
      }
    }
  };
  const cleanup = command => { if (command.id === 'test-vision-pytest') cleanVisionBasetemp({ root: cwd }); };
  const tmpRoot = resolveLaneTmpRoot(cwd, baseEnv, tmpScratchDir(scratchOpts));
  const envFor = (command, stage, lane) => {
    try {
      // Python imports deliberately resolve candidate modules, never the origin or
      // an inherited PYTHONPATH. Per-command sensor settings retain this same cwd.
      const env = buildCommandEnv(command, { baseEnv: stage === 'python' ? { ...baseEnv, PYTHONPATH: cwd } : baseEnv, opts: scratchOpts });
      // Concurrent lanes never share a temporary directory.
      env.TMPDIR = laneTmpDir(tmpRoot, lane);
      fs.mkdirSync(env.TMPDIR, { recursive: true, mode: 0o700 });
      return env;
    } catch (_) {
      terminateGroup();
    }
  };
  const run = await runLanes({ stageOrder: STAGE_ORDER, allCommands: ALL_STAGE_COMMANDS, cwd, envFor,
    onCommandStart: command => {
      try { cleanup(command); } catch (_) { terminateGroup(); }
    },
    onCommandEnd: (command, stage) => {
      try {
        progress(command);
        if (stage === 'browser' || stage === 'visual') captureBrowser(command.id);
        cleanup(command);
      } catch (_) {
        terminateGroup();
      }
    } });
  return { commands, results: run.results.map(serialize), wallTimeMs: run.wallTimeMs };
}

// The runner leads its own process group (runSnapshotProcess spawns it detached). Concurrent
// lanes mean an internal failure can leave sibling commands running, so every failure path ends
// by killing the whole group, this process included. A signalled runner is never accepted.
function ownsProcessGroup() {
  try {
    const stat = fs.readFileSync('/proc/self/stat', 'utf8');
    return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2]) === process.pid;
  } catch (_) { return false; }
}

function terminateGroup() {
  if (ownsProcessGroup()) process.kill(-process.pid, 'SIGKILL');
  process.exit(1);
}

if (require.main === module) {
  let executionStart;
  const fail = () => {
    // Detailed command output is already inherited; protocol diagnostics do not
    // serialize exception paths or arbitrary provider/environment content.
    process.exitCode = 1;
      if (['run', 'delivery-preflight', 'delivery-ready',
        'diagnostic-native-closeout-v2', 'diagnostic-native-cohort-v1', 'diagnostic-native-companions-v1',
        'admin-release-reservation-v1', 'admin-project-closeout-v1', PROJECT_CLOSEOUT_V2_MODE].includes(process.argv[2])) terminateGroup();
  };
  process.stdout.on('error', fail);
  process.stderr.on('error', fail);
  Promise.resolve().then(() => {
    if (process.argv.length !== 3 || path.resolve(__dirname, '../..') !== process.cwd()) throw new Error('Invalid snapshot runner invocation.');
    // The coordinator admits this detached group before either inspection or stages.
    // No capability enters the snapshot environment or candidate stage commands.
    return new Promise((resolve, reject) => {
      const startup = fs.createReadStream(null, { fd: 4, autoClose: true });
      let admission = '';
      startup.on('data', data => { admission += data; if (admission.length > 32) startup.destroy(new Error('Invalid admission.')); });
      startup.on('error', reject);
      startup.on('end', () => {
        if (admission === 'admitted\n') return resolve();
        if (admission === 'admitted ae05\n' && process.argv[2] === 'run') {
          executionStart = require('./ae05/snapshot-timing').monotonicMs();
          return resolve();
        }
        reject(new Error('Admission refused.'));
      });
    }).then(() => execute(process.argv[2]));
  }).then(result => {
    if (executionStart !== undefined) result.executionTiming = {
      startAt: executionStart, executionEndAt: require('./ae05/snapshot-timing').monotonicMs()
    };
    fs.writeFileSync(3, JSON.stringify(result));
    if (process.argv[2] === 'diagnostic-native-closeout-v2' &&
        require('./native-diagnostic-terminal').isTerminalFrame(result)) process.exitCode = 1;
  }).catch(fail);
}

module.exports = { execute, SNAPSHOT_CHILD_UMASK, PROJECT_CLOSEOUT_V2_MODE };
