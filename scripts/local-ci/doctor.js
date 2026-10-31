'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { resolveGateToolset } = require('./toolchain-inputs');
const { assertLinuxProfile, systemTool, execute, defaultToolRoot, preparedTools } = require('./toolset-profile');
const { resolveGithubCli: defaultGithubCli } = require('../delivery/source-tools');

const SETUP = 'node scripts/local-ci/toolset-prepare.js --help';

// Inspection only: no receipt store, locks, temporary directories, hook execution,
// configuration edits or provisioning. Never return subprocess text or environment values.
function inspectDoctor({ cwd = process.cwd(), scratchParent = os.tmpdir(), fsImpl: io = fs,
  run = execute, resolveToolset = resolveGateToolset, lookup = systemTool, resolveGithubCli = defaultGithubCli,
  platform = process.platform, arch = process.arch, env = process.env,
  glibc = Boolean(process.report?.getReport().header.glibcVersionRuntime) } = {}) {
  const checks = [];
  const check = (id, inspect, action) => {
    try { inspect(); checks.push({ id, status: 'ready' }); }
    catch (_) { checks.push({ id, status: 'blocked', action }); }
  };
  check('platform', () => { assertLinuxProfile(platform, arch); if (!glibc) throw new Error('libc'); }, 'Use qualified Linux x86_64 with glibc; CPython 3.14 and pinned Node are required.');
  let root;
  check('repository', () => { cwd = io.realpathSync(cwd); root = defaultToolRoot(cwd, run); }, 'Run from the repository checkout root.');
  for (const name of ['git', 'python3', 'tar', 'readelf', 'docker', 'shellcheck', 'hadolint']) {
    check(`prerequisite:${name}`, () => {
      if (root && ['shellcheck', 'hadolint'].includes(name) && Object.hasOwn(preparedTools(root, io), name)) return;
      lookup(name, io);
    }, `Provide trusted ${name} explicitly. For isolated optional binaries see: ${SETUP}`);
  }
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
    const configHome = env.XDG_CONFIG_HOME || (env.HOME && path.join(env.HOME, '.config'));
    if (configHome && io.existsSync(path.join(configHome, 'husky/init.sh'))) throw new Error('uninspected hook initializer');
    const hooks = run('/usr/bin/git', ['config', '--get', 'core.hooksPath'], { cwd,
      env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }).trim();
    if (hooks !== '.husky/_' || env.HUSKY === '0') throw new Error('disabled');
    for (const name of ['pre-commit', 'pre-push']) {
      const shim = path.join(cwd, hooks, name), body = path.join(cwd, '.husky', name);
      if (!io.lstatSync(shim).isFile() || !io.lstatSync(body).isFile()) throw new Error('missing');
      io.accessSync(shim, fs.constants.X_OK);
      if (!io.readFileSync(body, 'utf8').includes(`node scripts/local-ci/${name === 'pre-commit' ? 'commit-checks' : 'pre-push'}.js`)) throw new Error('unwired');
    }
  }, 'Enable repository Husky hooks explicitly using the repository installer; inspect any user Husky initializer and remove hook-disabling overrides. Doctor never executes user hook configuration or changes it.');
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
    const space = io.statfsSync(scratchParent);
    if (space.bavail * space.bsize < 512 * 1024 ** 2) throw new Error('space');
  }, 'Choose a canonical writable scratch parent outside checkout/toolset and npm ancestors, with safe ancestry and at least 512 MiB free (actual snapshot may need more).');
  check('toolset', () => resolveToolset({ cwd, fsImpl: io, run, platform, arch, readOnly: true }),
    `Toolset is missing, stale, unsupported or unsafe. Inspect prerequisites, then prepare explicitly: ${SETUP}. No automatic repair was attempted.`);
  return { version: 1, readOnly: true, success: checks.every(item => item.status === 'ready'), checks };
}

module.exports = { inspectDoctor };
