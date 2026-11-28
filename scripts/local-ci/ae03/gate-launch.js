'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { trustedDirectory } = require('../../delivery/admin-store-private');
const { defaultToolRoot } = require('../toolset-profile');

function requireAbsent(filename) {
  try { fs.lstatSync(filename); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  throw new Error('AE03_UNSAFE_NPM_CONTEXT');
}

function verifyNpmContext(cwd, candidate) {
  requireAbsent(path.join(cwd, '.npmrc'));
  const manifest = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'));
  if (Object.hasOwn(manifest, 'workspaces') || manifest.scripts?.['ci:all'] !== 'node scripts/local-ci.js all' ||
      Object.hasOwn(manifest.scripts, 'preci:all') || Object.hasOwn(manifest.scripts, 'postci:all')) {
    throw new Error('AE03_UNSAFE_NPM_CONTEXT');
  }
  // npm itself prepends .bin directories from the project and its ancestors.
  for (let directory = cwd; ; directory = path.dirname(directory)) {
    requireAbsent(path.join(directory, 'node_modules'));
    if (directory === path.dirname(directory)) break;
  }
  const root = defaultToolRoot(cwd);
  trustedDirectory(root, { privateMode: true });
  const bin = path.join(root, 'node/bin');
  const npm = path.join(bin, 'npm');
  if (candidate.execution?.npm !== npm || candidate.execution?.node !== path.join(bin, 'node') ||
      fs.realpathSync(npm) !== path.join(root, 'node/lib/node_modules/npm/bin/npm-cli.js')) {
    throw new Error('AE03_UNSAFE_NPM_CONTEXT');
  }
  return { bin, npm };
}

function gateLaunch({ cwd, scratchParent, candidate }) {
  if (process.umask() !== 0o022) throw new Error('AE03_WORKER_UMASK');
  const { bin, npm } = verifyNpmContext(cwd, candidate);
  const directory = fs.mkdtempSync(path.join(scratchParent, 'ae03-launch-'));
  const handle = trustedDirectory(directory, { privateMode: true });
  function cleanup() {
    const actual = trustedDirectory(directory, { privateMode: true });
    if (actual.dev !== handle.dev || actual.ino !== handle.ino) throw new Error('AE03_LAUNCH_PATH_CHANGED');
    fs.rmSync(directory, { recursive: true });
  }
  try {
    const user = path.join(directory, 'user.npmrc'), global = path.join(directory, 'global.npmrc');
    for (const file of [user, global]) fs.writeFileSync(file, '', { mode: 0o600, flag: 'wx' });
    return { npm, cleanup, env: { PATH: `${bin}:/usr/bin:/bin`, HOME: directory, XDG_CONFIG_HOME: directory,
      XDG_CACHE_HOME: directory, XDG_DATA_HOME: directory, TMPDIR: directory, LANG: 'C.UTF-8', CI: '1',
      npm_config_userconfig: user, npm_config_globalconfig: global, npm_config_cache: path.join(directory, 'cache'),
      npm_config_script_shell: '/bin/sh', npm_config_update_notifier: 'false',
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } };
  } catch (error) {
    cleanup();
    throw error;
  }
}

module.exports = { gateLaunch, verifyNpmContext };
