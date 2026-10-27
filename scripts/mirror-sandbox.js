'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync, spawn } = require('child_process');
const { assertPlainAncestors, safeCopyFileWithNoFollow } = require('./mirror-snapshot');

function minimalEnvironment(socketPath, token) {
  if (typeof socketPath !== 'string' || !socketPath.startsWith('/')) throw new Error('ABSOLUTE_UNIX_SOCKET_REQUIRED');
  return { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', HOME: '/nonexistent',
    PORT: socketPath, MIRROR_PROCESS_TOKEN: token, NODE_ENV: 'production' };
}

// Runtime-only probe. Never bind host /, /home, credentials, or host sockets.
// Application bind policy is intentionally not implemented/qualified here.
function baseSandboxArgs() {
  const args = ['--unshare-all', '--die-with-parent', '--new-session', '--clearenv'];
  for (const directory of ['/usr', '/lib', '/lib64']) {
    if (fs.existsSync(directory)) args.push('--ro-bind', directory, directory);
  }
  return [...args, '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--dir', '/work', '--chdir', '/work'];
}

function probe(command, args, run) {
  const result = run(command, args, { encoding: 'utf8', timeout: 3000,
    env: { PATH: '/usr/bin:/bin', LANG: 'C' }, stdio: ['ignore', 'pipe', 'pipe'] });
  return { available: !result.error || result.error.code !== 'ENOENT',
    usable: !result.error && result.status === 0,
    reason: result.error ? result.error.code : result.status === 0 ? 'probe-passed' : 'unprivileged-probe-denied' };
}

function inspectSandboxCapabilities({ run = spawnSync } = {}) {
  const bwrap = probe('/usr/bin/bwrap', [...baseSandboxArgs(), '/usr/bin/true'], run);
  const unshare = probe('/usr/bin/unshare', ['--user', '--map-root-user', '--net', '--mount', '--fork', 'true'], run);
  // Presence only; never access a privileged daemon or pass host sockets.
  const docker = { available: fs.existsSync('/usr/bin/docker'), usable: false,
    reason: 'daemon-access-not-qualified; host socket never passed to child' };
  return { mechanism: bwrap.usable ? 'bwrap' : null, bwrap, unshare, docker,
    applicationMountPolicyQualified: false, complete: false };
}

function appEnvironment(token) {
  return { ...minimalEnvironment('/state/app.sock', token), TZ: 'Etc/UTC', IMAGE_REVISION: token,
    NOTES_DIR: '/state/notes', DEMO_NOTES_DIR: '/state/demo-notes', TIMELAPSE_DIR: '/state/timelapse',
    PUBLIC_DIR: '/app/public', RESIDENT_PROFILE_AUTHORITY_DIR: '/state/resident-profiles',
    SENSOR_AUTHORITY_DIR: '/state/sensor-authority', EVERGREEN_INSTALLATION_STATE_DIR: '/state/installation',
    UPLOAD_STAGING_DIR: '/state/uploads', BACKUP_EXPORT_STAGING_DIR: '/state/exports',
    BACKUP_RESTORE_STAGING_DIR: '/state/restores', TMPDIR: '/state/tmp',
    LOCAL_AUTH_ENABLED: '0', AUTH_V2_ENABLED: '0', SENSOR_AUTHORITY_ENABLED: '0',
    SENSOR_HISTORY_SOURCE: 'pi', PI_API_URL: '', KEEPER_AI_ENABLED: '0', LIVE_MONITOR_MODE: '0' };
}

function copyCodeTree(source, destination, root) {
  assertPlainAncestors(source);
  fs.mkdirSync(destination, { mode: 0o700 });
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    if (entry.isSymbolicLink()) throw new Error('CODE_SYMLINK_REJECTED');
    if (entry.isDirectory()) copyCodeTree(from, path.join(destination, entry.name), root);
    else if (/\.(?:js|mjs|json|html|css|svg|woff2|ico)$/.test(entry.name) && !entry.name.startsWith('.')) {
      safeCopyFileWithNoFollow(from, path.join(destination, entry.name), { sourceRoot: root });
    }
  }
}

function checkDependencies(root) {
  assertPlainAncestors(root);
  function walk(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const filename = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        const resolved = fs.realpathSync(filename);
        if (!resolved.startsWith(`${root}/`)) throw new Error('DEPENDENCY_LINK_OUTSIDE_CLOSURE');
      } else if (entry.isDirectory()) walk(filename);
      else if (!entry.isFile()) throw new Error('DEPENDENCY_SPECIAL_FILE_REJECTED');
      else if (/^(?:\.env(?:\.|$)|\.npmrc$|\.netrc$)/i.test(entry.name)) throw new Error('DEPENDENCY_SECRET_REJECTED');
    }
  }
  walk(root);
}

function prepareApplication(repoRoot, code) {
  assertPlainAncestors(repoRoot);
  fs.mkdirSync(code, { mode: 0o700 });
  for (const directory of ['lib', 'routes', 'public']) copyCodeTree(path.join(repoRoot, directory), path.join(code, directory), repoRoot);
  fs.mkdirSync(path.join(code, 'scripts'), { mode: 0o700 });
  copyCodeTree(path.join(repoRoot, 'scripts/evergreen'), path.join(code, 'scripts/evergreen'), repoRoot);
  for (const filename of ['server.js', 'package.json']) {
    safeCopyFileWithNoFollow(path.join(repoRoot, filename), path.join(code, filename), { sourceRoot: repoRoot });
  }
  const dependencies = path.join(repoRoot, 'node_modules');
  checkDependencies(dependencies);
  fs.mkdirSync(path.join(code, 'node_modules'), { mode: 0o700 });
  return dependencies;
}

function runtimeMounts(dependencies) {
  const binaries = [process.execPath, path.join(dependencies, 'better-sqlite3/build/Release/better_sqlite3.node')];
  const renderer = path.join(dependencies, `@resvg/resvg-js-linux-${process.arch}-gnu/resvgjs.linux-${process.arch}-gnu.node`);
  if (fs.existsSync(renderer)) binaries.push(renderer);
  const files = [];
  for (const binary of binaries) {
    const result = spawnSync('/usr/bin/ldd', [binary], { encoding: 'utf8', timeout: 3000,
      env: { PATH: '/usr/bin:/bin' } });
    if (result.status !== 0 || result.error || result.stdout.includes('not found')) throw new Error('RUNTIME_CLOSURE_UNAVAILABLE');
    files.push(...(result.stdout.match(/\/(?:[^\s()]+)\/[^\s()]+/g) || []));
  }
  if (!files.length) throw new Error('RUNTIME_CLOSURE_EMPTY');
  // Debian/Ubuntu dynamically linked Node externalizes these bundled builtins.
  // Bind only the known runtime files, never all of /usr or host configuration.
  for (const name of ['acorn/dist/acorn.js', 'acorn-walk/dist/walk.js', 'cjs-module-lexer/dist/lexer.js',
    'cjs-module-lexer/lexer.js', 'minimatch/dist/cjs/index.bundle.js', 'undici/undici-fetch.js']) {
    const filename = path.join('/usr/share/nodejs', name);
    if (fs.existsSync(filename)) files.push(filename);
  }
  return [...new Set(files)].flatMap(filename => {
    const canonical = fs.realpathSync(filename);
    const allowed = /^\/(?:usr\/lib|lib|lib64|usr\/share\/nodejs)\//;
    if (!allowed.test(filename) || !allowed.test(canonical)) throw new Error('RUNTIME_LIBRARY_OUTSIDE_ALLOWLIST');
    return ['--ro-bind', canonical, filename];
  });
}

function launchApplication({ code, state, dependencies, token }) {
  const args = ['--unshare-all', '--as-pid-1', '--die-with-parent', '--new-session', '--clearenv',
    '--cap-drop', 'ALL', '--proc', '/proc', '--dev', '/dev', '--dir', '/tmp',
    ...runtimeMounts(dependencies), '--ro-bind', process.execPath, '/runtime/node',
    '--ro-bind', code, '/app', '--ro-bind', dependencies, '/app/node_modules',
    '--bind', state, '/state', '--chdir', '/app', '--info-fd', '3'];
  for (const [key, value] of Object.entries(appEnvironment(token))) args.push('--setenv', key, value);
  // Make the empty namespace root read-only: only /state is host-writable.
  args.push('--remount-ro', '/', '/runtime/node', '/app/server.js');
  const log = fs.openSync(path.join(state, 'server.log'), 'wx', 0o600);
  let child;
  try {
    child = spawn('/usr/bin/bwrap', args, { env: { MIRROR_PROCESS_TOKEN: token },
      stdio: ['ignore', log, log, 'pipe'] });
  } finally { fs.closeSync(log); }
  return child;
}

module.exports = { minimalEnvironment, baseSandboxArgs, inspectSandboxCapabilities,
  appEnvironment, prepareApplication, launchApplication };
