'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const util = require('util');
const childProcess = require('child_process');

const execFilePromisified = util.promisify(childProcess.execFile);

// Authoritatively measured Docker 29.1.3 qualification scope
const ALLOWED_MAJOR_VERSIONS = Object.freeze(new Set([29]));

const SYSTEM_PLUGIN_DIRS = Object.freeze([
  '/usr/local/lib/docker/cli-plugins',
  '/usr/local/libexec/docker/cli-plugins',
  '/usr/lib/docker/cli-plugins',
  '/usr/libexec/docker/cli-plugins'
]);

const OBSERVATION_LIMITATIONS = Object.freeze([
  'genuinely-passive-docker-inspection-no-active-probes-no-mutations',
  'static-plugin-discovery-without-metadata-subcommand-execution',
  'closed-read-only-docker-command-allowlist'
]);

const FORBIDDEN_SUBCOMMANDS = Object.freeze([
  'info', 'compose', 'config', 'exec', 'start', 'pull', 'run', 'build', 'push', 'stop', 'rm', 'login', 'system'
]);

function validateConfigDirectory(configDir, fsImpl, callerUid) {
  try {
    const dirStat = fsImpl.lstatSync(configDir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
      return { ok: false, reason: 'CONFIG_DIR_NOT_REGULAR_DIRECTORY' };
    }
    if (fsImpl.realpathSync(configDir) !== configDir) {
      return { ok: false, reason: 'CONFIG_DIR_NOT_CANONICAL' };
    }
    if (callerUid !== null && dirStat.uid !== 0 && dirStat.uid !== callerUid) {
      return { ok: false, reason: 'CONFIG_DIR_UNSAFE_OWNER' };
    }
    if ((dirStat.mode & 0o022) !== 0) {
      return { ok: false, reason: 'CONFIG_DIR_WRITABLE' };
    }
    return { ok: true };
  } catch (_) {
    return { ok: false, reason: 'CONFIG_DIR_MISSING' };
  }
}

function readConfigFileBounded(configFile, fsImpl, callerUid) {
  let lstat;
  try {
    lstat = fsImpl.lstatSync(configFile);
    if (!lstat.isFile() || lstat.isSymbolicLink() || lstat.nlink !== 1) {
      return { ok: false, reason: 'CONFIG_FILE_NOT_REGULAR' };
    }
    if (fsImpl.realpathSync(configFile) !== configFile) {
      return { ok: false, reason: 'CONFIG_FILE_NOT_CANONICAL' };
    }
  } catch (_) {
    return { ok: false, reason: 'CONFIG_FILE_MISSING' };
  }

  const O_NOFOLLOW = fs.constants.O_NOFOLLOW !== undefined ? fs.constants.O_NOFOLLOW : 0x20000;
  const O_RDONLY = fs.constants.O_RDONLY !== undefined ? fs.constants.O_RDONLY : 0;
  let fd;
  try {
    fd = fsImpl.openSync(configFile, O_RDONLY | O_NOFOLLOW);
    const fstat = fsImpl.fstatSync(fd);
    if (!fstat.isFile() || fstat.nlink !== 1) {
      return { ok: false, reason: 'CONFIG_FILE_NOT_REGULAR' };
    }
    if (fstat.dev !== lstat.dev || fstat.ino !== lstat.ino) {
      return { ok: false, reason: 'CONFIG_FILE_INODE_MISMATCH' };
    }
    if (callerUid !== null && fstat.uid !== 0 && fstat.uid !== callerUid) {
      return { ok: false, reason: 'CONFIG_FILE_UNSAFE_OWNER' };
    }
    if ((fstat.mode & 0o022) !== 0) {
      return { ok: false, reason: 'CONFIG_FILE_WRITABLE' };
    }
    if (fstat.size > 64 * 1024) {
      return { ok: false, reason: 'CONFIG_FILE_TOO_LARGE' };
    }
    const buf = Buffer.alloc(fstat.size);
    const bytesRead = fstat.size > 0 ? fsImpl.readSync(fd, buf, 0, fstat.size, 0) : 0;
    if (bytesRead !== fstat.size) {
      return { ok: false, reason: 'CONFIG_FILE_READ_INCOMPLETE' };
    }
    return { ok: true, raw: buf.toString('utf8') };
  } catch (_) {
    return { ok: false, reason: 'CONFIG_FILE_OPEN_FAILED' };
  } finally {
    if (fd !== undefined) {
      try {
        fsImpl.closeSync(fd);
      } catch (_) {}
    }
  }
}

function parseDockerConfigExtraDirs(raw, fsImpl) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (_) {
    return { ok: false, reason: 'CONFIG_JSON_INVALID' };
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'CONFIG_JSON_INVALID' };
  }

  let extraDirs = [];
  if (parsed.cliPluginsExtraDirs !== undefined) {
    if (!Array.isArray(parsed.cliPluginsExtraDirs)) {
      return { ok: false, reason: 'CLI_PLUGINS_EXTRA_DIRS_INVALID' };
    }
    if (parsed.cliPluginsExtraDirs.length > 32) {
      return { ok: false, reason: 'CLI_PLUGINS_EXTRA_DIRS_BOUND_EXCEEDED' };
    }
    for (const dir of parsed.cliPluginsExtraDirs) {
      if (
        typeof dir !== 'string' ||
        !path.isAbsolute(dir) ||
        dir.includes('\0') ||
        /[\x00-\x1f\x7f]/.test(dir)
      ) {
        return { ok: false, reason: 'CLI_PLUGINS_EXTRA_DIRS_INVALID' };
      }
      try {
        if (fsImpl.realpathSync(dir) !== dir) {
          return { ok: false, reason: 'CLI_PLUGINS_EXTRA_DIRS_NOT_CANONICAL' };
        }
      } catch (_) {
        return { ok: false, reason: 'CLI_PLUGINS_EXTRA_DIRS_INVALID' };
      }
    }
    extraDirs = [...parsed.cliPluginsExtraDirs];
  }

  return { ok: true, extraDirs };
}

function inspectDockerConfig({ home, fsImpl = fs }) {
  if (typeof home !== 'string' || !path.isAbsolute(home)) {
    return { ok: false, reason: 'HOME_INVALID' };
  }
  const configDir = path.join(home, '.docker');
  const configFile = path.join(configDir, 'config.json');
  const callerUid = typeof process.getuid === 'function' ? process.getuid() : null;

  const dirResult = validateConfigDirectory(configDir, fsImpl, callerUid);
  if (!dirResult.ok) return dirResult;

  const fileResult = readConfigFileBounded(configFile, fsImpl, callerUid);
  if (!fileResult.ok) return fileResult;

  return parseDockerConfigExtraDirs(fileResult.raw, fsImpl);
}

function findStaticPluginCandidate(name, pluginDirs, fsImpl = fs) {
  const binaryName = `docker-${name}`;
  for (const dir of pluginDirs) {
    if (typeof dir !== 'string' || !dir) continue;
    const candidatePath = path.join(dir, binaryName);
    try {
      const stat = fsImpl.lstatSync(candidatePath);
      if (stat.isFile() || stat.isSymbolicLink()) {
        // First candidate wins even if unsafe; do not fallback
        return candidatePath;
      }
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        continue;
      }
      // Non-ENOENT error (e.g. EACCES): do NOT continue to lower paths!
      const e = new Error(`PLUGIN_CANDIDATE_UNASSESSED: ${err?.code || 'UNKNOWN'}`);
      e.code = 'PLUGIN_CANDIDATE_UNASSESSED';
      e.cause = err;
      throw e;
    }
  }
  return null;
}

function validateDockerCommand(args) {
  if (!Array.isArray(args) || args.length === 0) {
    throw new Error('INVALID_DOCKER_ARGS');
  }
  for (const arg of args) {
    if (typeof arg !== 'string' || arg.includes('\0')) {
      throw new Error('INVALID_DOCKER_ARG_TYPE');
    }
    if (FORBIDDEN_SUBCOMMANDS.includes(arg)) {
      throw new Error(`FORBIDDEN_DOCKER_SUBCOMMAND: ${arg}`);
    }
  }

  // 1. Version template: ['--version']
  if (args.length === 1 && args[0] === '--version') {
    return 'version';
  }

  // 2. Context inspect template
  if (
    args.length === 7 &&
    args[0] === '--context' &&
    typeof args[1] === 'string' &&
    /^[A-Za-z0-9_.-]+$/.test(args[1]) &&
    args[1].length <= 128 &&
    args[2] === 'context' &&
    args[3] === 'inspect' &&
    args[4] === '--format' &&
    args[5] === '{{(index .Endpoints "docker").Host}}' &&
    args[6] === args[1]
  ) {
    return 'context-inspect';
  }

  // 3. ps template
  if (
    args.length === 11 &&
    args[0] === '--context' &&
    typeof args[1] === 'string' &&
    /^[A-Za-z0-9_.-]+$/.test(args[1]) &&
    args[1].length <= 128 &&
    args[2] === 'ps' &&
    args[3] === '-a' &&
    args[4] === '--no-trunc' &&
    args[5] === '--filter' &&
    args[6].startsWith('label=com.docker.compose.project=') &&
    /^[A-Za-z0-9_.-]+$/.test(args[6].slice('label=com.docker.compose.project='.length)) &&
    args[7] === '--filter' &&
    args[8] === 'label=com.docker.compose.service=app' &&
    args[9] === '--format' &&
    args[10] === '{{.ID}}'
  ) {
    return 'ps';
  }

  // 4. container inspect template
  if (
    args.length === 7 &&
    args[0] === '--context' &&
    typeof args[1] === 'string' &&
    /^[A-Za-z0-9_.-]+$/.test(args[1]) &&
    args[1].length <= 128 &&
    args[2] === 'container' &&
    args[3] === 'inspect' &&
    args[4] === '--format' &&
    args[5] === '{{.Id}}{{"\\t"}}{{range .Config.Env}}{{if eq (index (split . "=") 0) "TZ"}}{{println .}}{{end}}{{end}}' &&
    typeof args[6] === 'string' &&
    /^[0-9a-fA-F]{12,64}$/.test(args[6])
  ) {
    return 'container-inspect';
  }

  throw new Error('COMMAND_TEMPLATE_NOT_PERMITTED');
}

async function inspectDockerEndpoint({ execute, ctx }) {
  const versionOut = await execute(['--version']);
  const versionMatch = /Docker version (\d+)\.(\d+)\.(\d+)/.exec(versionOut);
  if (!versionMatch || !ALLOWED_MAJOR_VERSIONS.has(parseInt(versionMatch[1], 10))) {
    return false;
  }
  const endpointOut = await execute([
    '--context', ctx,
    'context', 'inspect',
    '--format', '{{(index .Endpoints "docker").Host}}',
    ctx
  ]);
  const endpoint = endpointOut.trim();
  return (
    endpoint.startsWith('unix:///') &&
    !endpoint.includes('tcp://') &&
    !endpoint.includes('ssh://') &&
    !endpoint.includes('\n') &&
    !endpoint.includes('\r') &&
    !endpoint.includes('\0')
  );
}

async function queryContainerTz({ execute, ctx, project }) {
  const psOut = await execute([
    '--context', ctx,
    'ps', '-a', '--no-trunc',
    '--filter', `label=com.docker.compose.project=${project}`,
    '--filter', 'label=com.docker.compose.service=app',
    '--format', '{{.ID}}'
  ]);

  const psLines = psOut.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (psLines.length !== 1 || !/^[0-9a-fA-F]{12,64}$/.test(psLines[0])) {
    return null;
  }
  const containerId = psLines[0];

  const inspectOut = await execute([
    '--context', ctx,
    'container', 'inspect',
    '--format', '{{.Id}}{{"\\t"}}{{range .Config.Env}}{{if eq (index (split . "=") 0) "TZ"}}{{println .}}{{end}}{{end}}',
    containerId
  ]);

  const trimmedOut = inspectOut.replace(/\r?\n$/, '');
  if (trimmedOut.includes('\n') || trimmedOut.includes('\r')) {
    return null;
  }
  const tabParts = trimmedOut.split('\t');
  if (tabParts.length === 2 && tabParts[0] === containerId && tabParts[1].startsWith('TZ=')) {
    const val = tabParts[1].slice(3);
    if (val && !/[\x00-\x1f\x7f]/.test(val)) {
      return val;
    }
  }
  return null;
}

async function collectDeployReadinessObservations({
  request = {},
  home = os.homedir(),
  fsImpl = fs,
  runImpl
} = {}) {
  try {
    const configResult = inspectDockerConfig({ home, fsImpl });
    let composePluginPath = null;
    let buildxPluginPath = null;

    if (configResult.ok) {
      const pluginDirs = [
        ...configResult.extraDirs,
        path.join(home, '.docker', 'cli-plugins'),
        ...SYSTEM_PLUGIN_DIRS
      ];
      try {
        composePluginPath = findStaticPluginCandidate('compose', pluginDirs, fsImpl);
      } catch (_) {
        composePluginPath = null;
      }
      try {
        buildxPluginPath = findStaticPluginCandidate('buildx', pluginDirs, fsImpl);
      } catch (_) {
        buildxPluginPath = null;
      }
    }

    let observedTz = null;

    // Strict validation of context: never fall back to 'default' if absent or invalid!
    const ctx = request?.context;
    const isContextValid = typeof ctx === 'string' && /^[A-Za-z0-9_.-]+$/.test(ctx) && ctx.length <= 128;

    const dockerBin = '/usr/bin/docker';
    const { verifyExecutableSecurity } = require('./deploy-readiness');
    const isDockerSecure = verifyExecutableSecurity(dockerBin, fsImpl);

    if (isDockerSecure && configResult.ok && isContextValid) {
      const childEnv = {
        PATH: '/usr/bin:/bin',
        HOME: home,
        DOCKER_CONFIG: path.join(home, '.docker'),
        LC_ALL: 'C'
      };

      const execOptions = {
        env: childEnv,
        encoding: 'utf8',
        timeout: 5000,
        maxBuffer: 64 * 1024,
        shell: false,
        windowsHide: true
      };

      const execute = async (args) => {
        validateDockerCommand(args);
        if (typeof runImpl === 'function') {
          const res = await runImpl(dockerBin, args, execOptions);
          if (typeof res === 'string') return res;
          if (res && typeof res.stdout === 'string') return res.stdout;
          if (Buffer.isBuffer(res?.stdout)) return res.stdout.toString('utf8');
          return (res || '').toString();
        }
        const res = await execFilePromisified(dockerBin, args, execOptions);
        return (res.stdout || '').toString();
      };

      try {
        const isEndpointValid = await inspectDockerEndpoint({ execute, ctx });
        const project = request?.projectName;
        if (
          isEndpointValid &&
          typeof project === 'string' &&
          /^[A-Za-z0-9_.-]+$/.test(project) &&
          project.length <= 128
        ) {
          observedTz = await queryContainerTz({ execute, ctx, project });
        }
      } catch (_) {
        observedTz = null;
      }
    }

    return {
      observedTz: observedTz || null,
      composePluginPath: composePluginPath || null,
      buildxPluginPath: buildxPluginPath || null,
      limitations: OBSERVATION_LIMITATIONS
    };
  } catch (_) {
    return {
      observedTz: null,
      composePluginPath: null,
      buildxPluginPath: null,
      limitations: OBSERVATION_LIMITATIONS
    };
  }
}

module.exports = {
  collectDeployReadinessObservations,
  inspectDockerConfig,
  findStaticPluginCandidate,
  validateDockerCommand,
  ALLOWED_MAJOR_VERSIONS,
  SYSTEM_PLUGIN_DIRS,
  OBSERVATION_LIMITATIONS
};
