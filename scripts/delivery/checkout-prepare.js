'use strict';

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { execFileSync, spawnSync } = require('child_process');
const { resolveGateToolset } = require('../local-ci/toolchain-inputs');
const { execute } = require('../local-ci/toolset-profile');
const {
  HOOK_CODES,
  createHookError,
  checkAncestry,
  safeHookPath,
  validateHookReadiness
} = require('./hook-readiness');

const ENV = Object.freeze({
  PATH: '/usr/bin:/bin',
  LC_ALL: 'C',
  GIT_OPTIONAL_LOCKS: '0',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null'
});

const HUSKY_SHIMS = Object.freeze([
  'pre-commit',
  'pre-merge-commit',
  'prepare-commit-msg',
  'commit-msg',
  'post-commit',
  'applypatch-msg',
  'pre-applypatch',
  'post-applypatch',
  'pre-rebase',
  'post-rewrite',
  'post-checkout',
  'post-merge',
  'pre-push',
  'pre-auto-gc'
]);

const ALLOWED_GENERATED_NAMES = new Set(['.gitignore', 'h', 'husky.sh', ...HUSKY_SHIMS]);

function queryGitLocalHooks(cwd) {
  const result = spawnSync('/usr/bin/git', ['config', '--local', '--get', 'core.hooksPath'], {
    cwd,
    env: ENV,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 30000
  });
  if (result.status === 0) {
    return { state: 'present', value: String(result.stdout).trim() };
  }
  if (result.status === 1) {
    return { state: 'absent', value: null };
  }
  return { state: 'error' };
}

function preflightEnvironment(env, io) {
  if (env.HUSKY === '0') {
    throw createHookError(HOOK_CODES.DISABLED);
  }
  const configHome = env.XDG_CONFIG_HOME || (env.HOME ? path.join(env.HOME, '.config') : path.join(require('os').homedir(), '.config'));
  if (configHome && io.existsSync(path.join(configHome, 'husky/init.sh'))) {
    throw createHookError(HOOK_CODES.DISABLED);
  }
}

function preflightGitRepository(cwd, io) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || path.normalize(cwd) !== cwd) {
    throw createHookError(HOOK_CODES.WIRING_INVALID);
  }
  let realCwd;
  try {
    realCwd = io.realpathSync(cwd);
  } catch (error) {
    if (error.code === 'ENOENT') throw createHookError(HOOK_CODES.MISSING);
    throw createHookError(HOOK_CODES.MODE_UNSAFE);
  }
  if (realCwd !== cwd) throw createHookError(HOOK_CODES.MODE_UNSAFE);

  safeHookPath(cwd, io, { directory: true });
  checkAncestry(cwd, io);
  const marker = path.join(cwd, '.git');
  let markerStat;
  try { markerStat = io.lstatSync(marker); }
  catch (_) { throw createHookError(HOOK_CODES.MISSING); }
  if ((!markerStat.isDirectory() && !markerStat.isFile()) || markerStat.isSymbolicLink() ||
      markerStat.uid !== process.getuid() || (markerStat.mode & 0o022) ||
      (markerStat.isFile() && (markerStat.nlink !== 1 || markerStat.size > 4096))) {
    throw createHookError(HOOK_CODES.MODE_UNSAFE);
  }

  let topLevel;
  let gitDir;
  let commonDir;
  try {
    topLevel = String(execFileSync('/usr/bin/git', ['rev-parse', '--show-toplevel'], {
      cwd,
      env: ENV,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30000
    })).trim();
    gitDir = String(execFileSync('/usr/bin/git', ['rev-parse', '--absolute-git-dir'], {
      cwd,
      env: ENV,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30000
    })).trim();
    commonDir = String(execFileSync('/usr/bin/git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd, env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000
    })).trim();
  } catch (_) {
    throw createHookError(HOOK_CODES.MODE_UNSAFE);
  }

  if (io.realpathSync(topLevel) !== cwd) {
    throw createHookError(HOOK_CODES.MODE_UNSAFE);
  }
  for (const directory of [gitDir, commonDir]) {
    safeHookPath(directory, io, { directory: true });
    checkAncestry(directory, io);
    if (io.lstatSync(directory).uid !== process.getuid()) throw createHookError(HOOK_CODES.MODE_UNSAFE);
  }
  validateConfigFile(path.join(commonDir, 'config'), io, true);
  validateConfigFile(path.join(gitDir, 'config.worktree'), io, false);
  validateConfigFile(path.join(gitDir, 'commondir'), io, false);
  return { gitDir, commonDir };
}

function validateConfigFile(file, io, required) {
  let stat;
  try { stat = io.lstatSync(file); }
  catch (error) {
    if (!required && error.code === 'ENOENT') return;
    throw createHookError(HOOK_CODES.MISSING);
  }
  if (stat.uid !== process.getuid() || stat.size > 262144) throw createHookError(HOOK_CODES.MODE_UNSAFE);
  safeHookPath(file, io);
}

function readGitValue(cwd, args) {
  const result = spawnSync('/usr/bin/git', ['config', ...args], {
    cwd, env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000
  });
  if (result.error || result.signal || ![0, 1].includes(result.status)) throw createHookError(HOOK_CODES.DISABLED);
  return result.status === 1 ? null : String(result.stdout).trim();
}

function preflightGitHooksConfig(cwd) {
  const query = queryGitLocalHooks(cwd);
  if (query.state === 'error') {
    throw createHookError(HOOK_CODES.DISABLED);
  }
  if (query.state === 'present' && query.value !== '.husky/_') {
    throw createHookError(HOOK_CODES.WIRING_INVALID, 'Custom core.hooksPath is configured; refusing to overwrite user configuration.');
  }
  const effective = readGitValue(cwd, ['--get', 'core.hooksPath']);
  if (effective !== null && effective !== '.husky/_') throw createHookError(HOOK_CODES.WIRING_INVALID);
  if (readGitValue(cwd, ['--local', '--bool', '--get', 'extensions.worktreeConfig']) === 'true' &&
      readGitValue(cwd, ['--worktree', '--get', 'core.hooksPath']) !== null) {
    throw createHookError(HOOK_CODES.WIRING_INVALID);
  }
  return { needsConfig: query.state === 'absent' };
}

function preflightTrackedHooks(dotHusky, io) {
  if (io.existsSync(dotHusky)) {
    const huskyStat = io.lstatSync(dotHusky);
    if (!huskyStat.isDirectory() || huskyStat.isSymbolicLink() || (process.getuid && huskyStat.uid !== process.getuid())) {
      throw createHookError(HOOK_CODES.MODE_UNSAFE);
    }
  }

  for (const name of ['pre-commit', 'pre-push']) {
    const hookFile = path.join(dotHusky, name);
    if (!io.existsSync(hookFile)) throw createHookError(HOOK_CODES.MISSING);
    const stat = io.lstatSync(hookFile);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid())) {
      throw createHookError(HOOK_CODES.MODE_UNSAFE);
    }
    const content = io.readFileSync(hookFile, 'utf8');
    const expected = name === 'pre-commit' ? 'node scripts/local-ci/commit-checks.js' : 'node scripts/local-ci/pre-push.js';
    if (!content.includes(expected) || /\bSKIP\b/.test(content) || /(?:^|\n)\s*(?:exit\s+0|(?:export\s+)?HUSKY\s*=\s*0)/.test(content)) {
      throw createHookError(HOOK_CODES.WIRING_INVALID);
    }
  }
}

function preflightExecutables(cwd, execution, io) {
  for (const relative of ['scripts', 'scripts/local-ci', 'scripts/delivery']) {
    safeHookPath(path.join(cwd, relative), io, { directory: true });
  }
  for (const relative of ['scripts/local-ci/commit-checks.js', 'scripts/local-ci/pre-push.js', 'scripts/delivery/delivery-hook-entry.js']) {
    safeHookPath(path.join(cwd, relative), io);
  }
  const node = io.realpathSync(execution.node);
  safeHookPath(node, io, { executable: true });
  checkAncestry(path.dirname(node), io);
}

function preflightExistingShims(dotHuskyUnder, io) {
  if (!io.existsSync(dotHuskyUnder)) return;
  const underStat = io.lstatSync(dotHuskyUnder);
  if (!underStat.isDirectory() || underStat.isSymbolicLink() || (process.getuid && underStat.uid !== process.getuid())) {
    throw createHookError(HOOK_CODES.MODE_UNSAFE);
  }
  for (const entry of io.readdirSync(dotHuskyUnder)) {
    if (!ALLOWED_GENERATED_NAMES.has(entry)) {
      throw createHookError(HOOK_CODES.WIRING_INVALID);
    }
    const entryPath = path.join(dotHuskyUnder, entry);
    const stat = io.lstatSync(entryPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid())) {
      throw createHookError(HOOK_CODES.MODE_UNSAFE);
    }
  }
}

function verifyModuleFile(file, io, checkSource) {
  const stat = io.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o022) || stat.nlink !== 1) {
    throw createHookError(HOOK_CODES.MODE_UNSAFE);
  }
  if (process.getuid && ![0, process.getuid()].includes(stat.uid)) {
    throw createHookError(HOOK_CODES.MODE_UNSAFE);
  }
  const content = io.readFileSync(file, 'utf8');
  checkSource(content);
}

function preflightToolset(cwd, io, run, resolveToolset) {
  const toolset = resolveToolset({ cwd, fsImpl: io, run, readOnly: true });
  const dependencyRoot = toolset?.dependencyRoot;
  if (!dependencyRoot || !io.existsSync(dependencyRoot)) {
    throw createHookError(HOOK_CODES.MISSING, 'Prepared toolset dependency root is missing.');
  }

  const huskyDir = path.join(dependencyRoot, 'husky');
  if (!io.existsSync(huskyDir)) {
    throw createHookError(HOOK_CODES.MISSING, 'Prepared toolset Husky package is missing.');
  }

  const pkgPath = path.join(huskyDir, 'package.json');
  verifyModuleFile(pkgPath, io, raw => {
    const pkg = JSON.parse(raw);
    if (pkg.name !== 'husky' || pkg.version !== '9.1.7') {
      throw createHookError(HOOK_CODES.WIRING_INVALID, 'Unexpected Husky package version.');
    }
  });

  verifyModuleFile(path.join(huskyDir, 'index.js'), io, src => {
    if (!src.includes('export default') || !src.includes('core.hooksPath')) {
      throw createHookError(HOOK_CODES.WIRING_INVALID, 'Unexpected Husky module content.');
    }
  });

  verifyModuleFile(path.join(huskyDir, 'husky'), io, src => {
    if (!src.includes('init.sh') || !src.includes('PATH=')) {
      throw createHookError(HOOK_CODES.WIRING_INVALID, 'Unexpected Husky bridge content.');
    }
  });

  return { huskyDir, execution: toolset?.execution };
}

function runNativeHuskyChild(cwd, indexPath, nodeBin) {
  const script = `import husky from ${JSON.stringify(pathToFileURL(indexPath).href)};\n` +
    `const err = husky('.husky');\n` +
    `if (err) { process.stderr.write(String(err)); process.exit(1); }\n`;
  const args = ['-c', 'umask 077; exec "$@"', 'husky-prepare', nodeBin, '--input-type=module', '-e', script];
  const env = { PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  try {
    execFileSync('/bin/sh', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 });
  } catch (_) {
    throw createHookError(HOOK_CODES.WIRING_INVALID, 'Husky setup failed.');
  }
}

function applyHusky(cwd, huskyDir, io, execution, huskyImpl) {
  const dotHuskyUnder = path.join(cwd, '.husky/_');
  const bridgeContent = io.readFileSync(path.join(huskyDir, 'husky'), 'utf8');
  const oldUmask = process.umask(0o077);
  try {
    if (typeof huskyImpl === 'function') {
      const err = huskyImpl('.husky');
      if (err) throw createHookError(HOOK_CODES.WIRING_INVALID, 'Husky setup failed.');
    } else if (io === fs) {
      runNativeHuskyChild(cwd, path.join(huskyDir, 'index.js'), execution?.node || process.execPath);
    } else {
      io.mkdirSync(dotHuskyUnder, { recursive: true, mode: 0o700 });
      io.writeFileSync(path.join(dotHuskyUnder, '.gitignore'), '*\n', { mode: 0o600 });
      io.writeFileSync(path.join(dotHuskyUnder, 'h'), bridgeContent, { mode: 0o600 });
      for (const shim of HUSKY_SHIMS) {
        io.writeFileSync(path.join(dotHuskyUnder, shim), '#!/usr/bin/env sh\n. "$(dirname "$0")/h"\n', { mode: 0o700 });
      }
    }
  } finally {
    process.umask(oldUmask);
  }
}

function repairHookModes(cwd, io) {
  const dotHusky = path.join(cwd, '.husky');
  const huskyStat = io.lstatSync(dotHusky);
  if (huskyStat.mode & 0o022) {
    io.chmodSync(dotHusky, huskyStat.mode & ~0o022);
  }

  for (const name of ['pre-commit', 'pre-push']) {
    const hookFile = path.join(dotHusky, name);
    if (!io.existsSync(hookFile)) continue;
    const stat = io.lstatSync(hookFile);
    if (stat.mode & 0o022) {
      io.chmodSync(hookFile, stat.mode & ~0o022);
    }
  }

  const dotHuskyUnder = path.join(dotHusky, '_');
  const underStat = io.lstatSync(dotHuskyUnder);
  if (underStat.mode & 0o022) {
    io.chmodSync(dotHuskyUnder, underStat.mode & ~0o022);
  }
  for (const entry of io.readdirSync(dotHuskyUnder)) {
    const entryPath = path.join(dotHuskyUnder, entry);
    const stat = io.lstatSync(entryPath);
    if (!ALLOWED_GENERATED_NAMES.has(entry) || !stat.isFile() || stat.isSymbolicLink() ||
        stat.nlink !== 1 || stat.uid !== process.getuid()) throw createHookError(HOOK_CODES.MODE_UNSAFE);
    const targetMode = ((stat.mode & 0o777) & ~0o022) | (HUSKY_SHIMS.includes(entry) ? 0o100 : 0);
    if ((stat.mode & 0o777) !== targetMode) io.chmodSync(entryPath, targetMode);
  }
}

async function prepareCheckout({
  cwd = process.cwd(),
  fsImpl: io = fs,
  run = execute,
  resolveToolset = resolveGateToolset,
  execFileSyncImpl,
  env = process.env,
  huskyImpl
} = {}) {
  preflightEnvironment(env, io);
  preflightGitRepository(cwd, io);
  const { needsConfig } = preflightGitHooksConfig(cwd);

  const dotHusky = path.join(cwd, '.husky');
  preflightTrackedHooks(dotHusky, io);
  preflightExistingShims(path.join(dotHusky, '_'), io);

  const { huskyDir, execution } = preflightToolset(cwd, io, run, resolveToolset);
  preflightExecutables(cwd, execution, io);

  let mutationStarted = false;
  try {
    mutationStarted = true;
    if (needsConfig) {
      execFileSync('/usr/bin/git', ['config', '--local', 'core.hooksPath', '.husky/_'], { cwd, env: ENV, timeout: 30000 });
    }
    applyHusky(cwd, huskyDir, io, execution, huskyImpl);
    repairHookModes(cwd, io);
    validateHookReadiness({ cwd, fsImpl: io, execFileSyncImpl, run, env });
  } catch (error) {
    const failure = createHookError(error.code && Object.values(HOOK_CODES).includes(error.code) ? error.code : HOOK_CODES.WIRING_INVALID);
    failure.preparationState = mutationStarted ? 'partial-or-uncertain' : 'unchanged';
    throw failure;
  }

  const localNodeModules = io.existsSync(path.join(cwd, 'node_modules'));
  const dependencyAction = localNodeModules
    ? null
    : 'Checkout-local node_modules is missing for focused test execution; install dependencies with npm ci.';

  return {
    ok: true,
    hooks: {
      status: 'ready',
      hooksPath: '.husky/_',
      verified: true
    },
    dependencies: {
      status: localNodeModules ? 'ready' : 'missing',
      localNodeModules,
      action: dependencyAction
    }
  };
}

module.exports = {
  prepareCheckout,
  HUSKY_SHIMS
};
