'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { resolveGateToolset } = require('./toolchain-inputs');
const { assertLinuxProfile, systemTool, execute, defaultToolRoot, preparedTools } = require('./toolset-profile');
const { resolveGithubCli: defaultGithubCli } = require('../delivery/source-tools');
const { validateHookReadiness } = require('../delivery/hook-readiness');
const { HEADROOM_BYTES, assessResourceReadiness, resourceReadinessRefusal } = require('./resource-readiness');
const { DOCKER_ACTION, COMPOSE_ACTION, checkDockerClient, checkComposePlugin, checkComposeRender } = require('./compose-readiness');
const { hookEnvironment } = require('./hook-environment');

const SETUP = 'node scripts/local-ci/toolset-prepare.js --help';

const ALLOWED_HOOK_CODES = new Set([
  'HOOK_MODE_UNSAFE',
  'HOOK_MISSING',
  'HOOK_DISABLED',
  'HOOK_WIRING_INVALID',
  'HOOK_ANCESTRY_UNSAFE'
]);

// Inspection only: no receipt store, locks, temporary directories, hook execution,
// configuration edits or provisioning. Never return subprocess text or environment values.
function inspectDoctor({ cwd = process.cwd(), scratchParent = os.tmpdir(), fsImpl: io = fs,
  run = execute, resolveToolset = resolveGateToolset, lookup = systemTool, resolveGithubCli = defaultGithubCli,
  inspectDockerClient = checkDockerClient, inspectComposePlugin = checkComposePlugin, inspectComposeRender = checkComposeRender,
  platform = process.platform, arch = process.arch, env = process.env,
  resourceObservers = {},
  glibc = Boolean(process.report?.getReport().header.glibcVersionRuntime) } = {}) {
  const checks = [];
  const check = (id, inspect, action) => {
    try {
      inspect();
      checks.push({ id, status: 'ready' });
    } catch (error) {
      const record = { id, status: 'blocked', action };
      if (id === 'hooks' && error && typeof error.code === 'string' && ALLOWED_HOOK_CODES.has(error.code)) {
        record.code = error.code;
        if (error.code === 'HOOK_MISSING') {
          record.action = 'Repository hook wrappers (.husky/_) or hook files are missing (common in fresh linked worktrees). Run npm run delivery -- checkout prepare after preparing the private toolset. Doctor never executes user hook configuration or changes it.';
        } else if (['HOOK_ANCESTRY_UNSAFE', 'HOOK_MODE_UNSAFE'].includes(error.code)) {
          record.action = 'Checkout, hook, or toolset directory ancestry has unsafe or group/other-writable permissions. Create worktrees with umask 022, tighten permissions (chmod -R go-w), and run npm run delivery -- checkout prepare. Doctor never executes user hook configuration or changes it.';
        }
      }
      checks.push(record);
    }
  };
  check('platform', () => { assertLinuxProfile(platform, arch); if (!glibc) throw new Error('libc'); }, 'Use qualified Linux x86_64 with glibc; CPython 3.14 and pinned Node are required.');
  let root;
  check('repository', () => { cwd = io.realpathSync(cwd); root = defaultToolRoot(cwd, run); }, 'Run from the repository checkout root.');
  for (const name of ['git', 'python3', 'tar', 'readelf', 'shellcheck', 'hadolint']) {
    check(`prerequisite:${name}`, () => {
      if (root && ['shellcheck', 'hadolint'].includes(name) && Object.hasOwn(preparedTools(root, io), name)) return;
      lookup(name, io);
    }, `Provide trusted ${name} explicitly. For isolated optional binaries see: ${SETUP}`);
  }
  check('prerequisite:docker', () => inspectDockerClient(io), DOCKER_ACTION);
  const dockerReady = checks.at(-1).status === 'ready';
  check('prerequisite:compose', () => dockerReady ?
    inspectComposeRender({ fsImpl: io, run }) : inspectComposePlugin(io), COMPOSE_ACTION);
  check('git-identity', () => {
    const executable = lookup('git', io);
    const gitEnv = hookEnvironment(env);
    for (const key of ['XDG_CONFIG_HOME', 'EMAIL', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL']) {
      if (env[key] !== undefined) gitEnv[key] = env[key];
    }
    for (const variable of ['GIT_AUTHOR_IDENT', 'GIT_COMMITTER_IDENT']) {
      if (!run(executable, ['var', variable], { cwd, env: gitEnv, stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000 }).trim()) {
        throw new Error('identity');
      }
    }
  }, 'Configure Git user.name and user.email for this checkout before committing.');
  check('prerequisite:gh', () => resolveGithubCli({ fsImpl: io }).verify(),
    'Provide root-owned GitHub CLI at /usr/bin/gh, /usr/local/bin/gh or /snap/bin/gh with trusted non-writable ancestry. Doctor never installs tools, executes user scripts, or changes authentication.');
  check('python-profile', () => {
    const executable = lookup('python3', io);
    const result = run(executable, ['-I', '-S', '-B', '-c',
      'import sys,sysconfig,json; print(json.dumps([sys.implementation.name,list(sys.version_info[:2]),bool(sysconfig.get_config_var("Py_GIL_DISABLED"))]))'],
    { env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } });
    if (JSON.stringify(JSON.parse(result)) !== JSON.stringify(['cpython', [3, 14], false])) throw new Error('profile');
  }, 'Provide non-free-threaded CPython 3.14 from the trusted system tool locations; no user Python startup configuration is executed.');
  check('hooks', () => {
    const preparedNode = root && path.join(root, 'node/bin/node');
    validateHookReadiness({ cwd, fsImpl: io, run, env,
      ...(preparedNode && io.existsSync(preparedNode) ? { nodePath: preparedNode } : {}) });
  }, 'Check checkout, hook and toolset paths for group/other-writable modes and unsafe ancestry. Review any user Husky initializer and run npm run delivery -- checkout prepare. Doctor never executes user hook configuration or changes it.');
  check('scratch', () => {
    if (!path.isAbsolute(scratchParent) || io.realpathSync(scratchParent) !== scratchParent ||
        !io.lstatSync(scratchParent).isDirectory() || scratchParent.split(path.sep).includes('.slim') ||
        scratchParent === cwd || scratchParent.startsWith(cwd + path.sep) ||
        (root && (scratchParent === root || scratchParent.startsWith(root + path.sep)))) throw new Error('unsafe');
    for (let ancestor = scratchParent; ; ancestor = path.dirname(ancestor)) {
      const stat = io.lstatSync(ancestor);
      if ((stat.mode & 0o022) && !(stat.mode & 0o1000)) throw new Error('writable');
      if (io.existsSync(path.join(ancestor, 'node_modules'))) throw new Error('dependencies');
      if (ancestor === path.dirname(ancestor)) break;
    }
    io.accessSync(scratchParent, fs.constants.W_OK | fs.constants.X_OK);
  }, 'Choose a canonical writable scratch parent outside checkout/toolset and npm ancestors, with safe ancestry and at least 512 MiB free (actual snapshot may need more).');
  const scratchCheck = checks.find(item => item.id === 'scratch');
  if (scratchCheck?.status === 'ready') {
    const readiness = assessResourceReadiness({ target: scratchParent, requiredBytes: 0, requiredInodes: 1,
      headroomBytes: HEADROOM_BYTES, fsImpl: io, observers: resourceObservers });
    const refusal = resourceReadinessRefusal(readiness);
    const resourceCheck = { id: 'resource-readiness', status: refusal ? 'blocked' : readiness.status, readiness };
    if (refusal?.category === 'scratch-storage-unqualified') {
      resourceCheck.action = 'Choose scratch on SSD storage that Linux can identify as nonrotational.';
    } else if (refusal) {
      resourceCheck.action = 'Choose scratch storage with known free blocks and inodes, and wait until no local-CI heavy run is active or uncertain.';
    } else if (readiness.status === 'conditional') {
      resourceCheck.action = 'Quota status is not fully observable. Review any user or project limits before starting the gate.';
    }
    checks.push(resourceCheck);
  }
  check('toolset', () => resolveToolset({ cwd, fsImpl: io, run, platform, arch, readOnly: true }),
    `Toolset is missing, stale, unsupported or unsafe. Inspect prerequisites, then prepare explicitly: ${SETUP}. No automatic repair was attempted.`);
  return { version: 1, readOnly: true, success: checks.every(item => item.status !== 'blocked'), checks };
}

module.exports = { inspectDoctor };
