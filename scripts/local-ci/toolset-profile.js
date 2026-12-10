'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const NODE_VERSION = '22.22.1';
const LIMITS = Object.freeze({ entries: 100000, bytes: 4 * 1024 ** 3, symlinks: 40 });
const SYSTEM_ROOTS = ['/usr/bin', '/usr/local/bin', '/bin', '/usr/lib', '/usr/lib64', '/lib', '/lib64'];
const REQUIREMENTS = ['sensors/requirements.txt', 'sensors/requirements-test.txt', 'vision/requirements.txt'];
const MANIFESTS = ['package.json', 'package-lock.json', '.husky/install.mjs', ...REQUIREMENTS];
const REQUIRED_SYSTEM_TOOLS = Object.freeze(['sh', 'bash', 'git', 'python3', 'tar', 'readelf', 'docker']);
const EXPLICIT_OPTIONAL_TOOLS = Object.freeze(['shellcheck', 'hadolint']);

function inside(file, root) { return file === root || file.startsWith(root + path.sep); }

function controlledEnvironment({ root, nodeRoot = path.join(root, 'node'), browserRoot = path.join(root, 'browsers') }) {
  return { PATH: [path.join(root, 'launchers'), path.join(nodeRoot, 'bin'), path.join(root, 'venv/bin'), '/usr/bin', '/bin'].join(path.delimiter),
    HOME: path.join(root, 'home'), XDG_CONFIG_HOME: path.join(root, 'home/config'), XDG_CACHE_HOME: path.join(root, 'home/cache'),
    XDG_DATA_HOME: path.join(root, 'home/data'), XDG_DATA_DIRS: '/usr/share',
    LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', TZ: 'Etc/UTC', CI: '1',
    PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1', PLAYWRIGHT_BROWSERS_PATH: browserRoot,
    SETUPTOOLS_USE_DISTUTILS: 'local',
    FONTCONFIG_FILE: '/etc/fonts/fonts.conf', FONTCONFIG_PATH: '/etc/fonts',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    npm_config_userconfig: path.join(root, 'npm-user.npmrc'), npm_config_globalconfig: path.join(root, 'npm-global.npmrc'),
    npm_config_cache: path.join(root, 'provision-cache/npm'),
    npm_config_audit: 'false', npm_config_fund: 'false', npm_config_update_notifier: 'false',
    PIP_CONFIG_FILE: '/dev/null', PIP_DISABLE_PIP_VERSION_CHECK: '1', PIP_NO_CACHE_DIR: '1' };
}

function execute(command, args, options = {}) {
  return execFileSync(command, args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, ...options });
}

function defaultToolRoot(cwd, run = execute) {
  const gitPath = run('/usr/bin/git', ['rev-parse', '--git-path', 'ex02-toolset'], {
    cwd, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
  }).trim();
  return path.resolve(cwd, gitPath);
}

function assertPrivateRoot(root, io = fs) {
  if (!path.isAbsolute(root) || io.realpathSync(root) !== root) throw new Error('Toolset root must be an absolute non-symlink directory');
  const stat = io.lstatSync(root);
  if (!stat.isDirectory() || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid())) {
    throw new Error('Toolset root must be owned by the current user with mode 0700');
  }
}

function assertLinuxProfile(platform = process.platform, arch = process.arch) {
  if (platform !== 'linux' || arch !== 'x64') throw new Error('Unsupported toolset profile: Linux x64 is required');
}

function systemTool(name, io = fs) {
  // Never search process.env.PATH, workspace node_modules/.bin or any ancestor's dependencies.
  for (const dir of ['/usr/bin', '/usr/local/bin', '/bin']) {
    const file = path.join(dir, name);
    if (!io.existsSync(file)) continue;
    const real = io.realpathSync(file);
    const stat = io.statSync(real);
    if (!SYSTEM_ROOTS.some(root => inside(real, root)) || !stat.isFile() || !(stat.mode & 0o111) || stat.uid !== 0 || (stat.mode & 0o022)) {
      throw new Error(`Untrusted system tool: ${name}`);
    }
    return real;
  }
  throw Object.assign(new Error(`Required system tool unavailable: ${name}; prepare prerequisites explicitly`), { code: 'TOOL_UNAVAILABLE' });
}

function checkToolsetPrerequisites(supplied = {}, { fsImpl: io = fs, lookup = systemTool } = {}) {
  for (const name of REQUIRED_SYSTEM_TOOLS) lookup(name, io);
  for (const name of EXPLICIT_OPTIONAL_TOOLS) {
    if (!Object.hasOwn(supplied, name)) { lookup(name, io); continue; }
    try { lookup(name, io); }
    catch (error) { if (error.code === 'TOOL_UNAVAILABLE') continue; throw error; }
    throw new Error(`Explicit ${name} is permitted only when the trusted system tool is absent`);
  }
}

function assertToolElf(header) {
  if (header.length < 64 || !header.subarray(0, 4).equals(Buffer.from([127, 69, 76, 70])) ||
      header[4] !== 2 || header[5] !== 1 || header[6] !== 1 || header.readUInt16LE(18) !== 62 ||
      ![2, 3].includes(header.readUInt16LE(16))) throw new Error('Explicit tool must be a Linux x86_64 ELF executable');
}

function preparedTools(root, io = fs) {
  const manifest = path.join(root, 'tools.json');
  if (!io.existsSync(manifest)) return {};
  const stat = io.lstatSync(manifest);
  if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077)) throw new Error('Unsafe private tool manifest');
  const declarations = JSON.parse(io.readFileSync(manifest, 'utf8'));
  if (!declarations || Array.isArray(declarations) || typeof declarations !== 'object') throw new Error('Invalid private tools');
  for (const [name, value] of Object.entries(declarations)) {
    if (!['shellcheck', 'hadolint'].includes(name) || !value || Object.keys(value).sort().join(',') !== 'sha256,size' ||
        !/^[a-f0-9]{64}$/.test(value.sha256) || !Number.isSafeInteger(value.size) || value.size < 64 || value.size > LIMITS.bytes) {
      throw new Error('Invalid private tool declaration');
    }
    const file = path.join(root, 'tools', name), fileStat = io.lstatSync(file);
    if (!fileStat.isFile() || io.realpathSync(file) !== file || fileStat.uid !== process.getuid() || (fileStat.mode & 0o777) !== 0o700) {
      throw new Error('Unsafe prepared tool executable');
    }
    const fd = io.openSync(file, io.constants.O_RDONLY | io.constants.O_NOFOLLOW);
    const hash = crypto.createHash('sha256'), buffer = Buffer.alloc(65536); let bytes = 0, count;
    try {
      while ((count = io.readSync(fd, buffer, 0, buffer.length, null))) {
        if (!bytes) assertToolElf(buffer.subarray(0, count));
        bytes += count;
        if (bytes > value.size) throw new Error('Prepared tool size changed');
        hash.update(buffer.subarray(0, count));
      }
    } finally { io.closeSync(fd); }
    if (bytes !== value.size || hash.digest('hex') !== value.sha256) throw new Error('Prepared tool content changed; prepare explicitly');
  }
  return declarations;
}

function resolveToolPaths(root, io = fs) {
  const tools = preparedTools(root, io);
  return Object.fromEntries(['git', 'shellcheck', 'hadolint', 'docker'].map(name =>
    [name, Object.hasOwn(tools, name) ? path.join(root, 'tools', name) : systemTool(name, io)]));
}

function executionPaths(root, systems) {
  return { node: path.join(root, 'node/bin/node'), npm: path.join(root, 'node/bin/npm'), npx: path.join(root, 'node/bin/npx'),
    python: path.join(root, 'launchers/python'), git: systems.git, ruff: path.join(root, 'venv/bin/ruff'),
    yamllint: path.join(root, 'launchers/yamllint'), shellcheck: systems.shellcheck, hadolint: systems.hadolint,
    docker: systems.docker, browserRoot: path.join(root, 'browsers'), launcherDir: path.join(root, 'launchers') };
}

function sourceInputs(cwd) {
  return MANIFESTS.map((file, index) => ({ id: `source-${index}`, kind: 'file', path: path.join(cwd, file) }));
}

function fingerprint(options) {
  const { fingerprintInputs } = require('./input-fingerprint');
  return fingerprintInputs(options);
}

module.exports = { NODE_VERSION, LIMITS, SYSTEM_ROOTS, REQUIREMENTS, MANIFESTS, inside, controlledEnvironment,
  execute, defaultToolRoot, assertPrivateRoot, assertLinuxProfile, systemTool, executionPaths, sourceInputs, fingerprint,
  assertToolElf, preparedTools, resolveToolPaths, REQUIRED_SYSTEM_TOOLS, EXPLICIT_OPTIONAL_TOOLS, checkToolsetPrerequisites };
