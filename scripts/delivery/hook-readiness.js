'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const HOOK_CODES = Object.freeze({
  MODE_UNSAFE: 'HOOK_MODE_UNSAFE',
  MISSING: 'HOOK_MISSING',
  DISABLED: 'HOOK_DISABLED',
  WIRING_INVALID: 'HOOK_WIRING_INVALID',
  ANCESTRY_UNSAFE: 'HOOK_ANCESTRY_UNSAFE'
});

const HOOK_MESSAGES = Object.freeze({
  [HOOK_CODES.MODE_UNSAFE]: 'Repository hook file or directory mode is unsafe.',
  [HOOK_CODES.MISSING]: 'Repository hook component is missing.',
  [HOOK_CODES.DISABLED]: 'Repository hook is disabled.',
  [HOOK_CODES.WIRING_INVALID]: 'Repository hook wiring or configuration is invalid.',
  [HOOK_CODES.ANCESTRY_UNSAFE]: 'Repository hook directory ancestry is unsafe.'
});

const ENV = Object.freeze({
  PATH: '/usr/bin:/bin',
  LC_ALL: 'C',
  GIT_OPTIONAL_LOCKS: '0',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null'
});

// Qualified Husky 9.1.7 payload, pinned by package-lock.json and the private toolset.
// Inspection never executes installed hooks or loads checkout-local Husky code.
const BRIDGE_SHA256 = '70200b200ca709b0622784f93839a5b2872333a917a09afddefd7dc2d8cdc680';
const SHIM = '#!/usr/bin/env sh\n. "$(dirname "$0")/h"';

function readHookPayload(file, io) {
  const before = safeHookPath(file, io);
  if (before.size > 16384) throw createHookError(HOOK_CODES.WIRING_INVALID);
  const fd = io.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const opened = io.fstatSync(fd);
    if (opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size ||
        opened.mode !== before.mode || opened.uid !== before.uid || opened.nlink !== 1) {
      throw createHookError(HOOK_CODES.MODE_UNSAFE);
    }
    const bytes = io.readFileSync(fd);
    const after = io.fstatSync(fd);
    if (bytes.length !== opened.size || after.size !== opened.size ||
        after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs) {
      throw createHookError(HOOK_CODES.MODE_UNSAFE);
    }
    return bytes;
  } finally { io.closeSync(fd); }
}

function verifyGeneratedHooks(directory, io) {
  const bridge = readHookPayload(path.join(directory, 'h'), io);
  if (crypto.createHash('sha256').update(bridge).digest('hex') !== BRIDGE_SHA256) {
    throw createHookError(HOOK_CODES.WIRING_INVALID);
  }
  for (const name of ['pre-push', 'pre-commit']) {
    const text = readHookPayload(path.join(directory, name), io).toString('utf8');
    if (text !== SHIM && text !== `${SHIM}\n`) throw createHookError(HOOK_CODES.WIRING_INVALID);
  }
}

function createHookError(code, customMessage) {
  const message = customMessage || HOOK_MESSAGES[code] || 'Repository hook verification failed.';
  const err = new Error(message);
  err.code = code;
  err.sourceCategory = 'local-state';
  return err;
}

function gitCall(cwd, args, { run, execFileSyncImpl } = {}) {
  if (execFileSyncImpl) {
    return String(execFileSyncImpl('/usr/bin/git', args, {
      cwd,
      env: ENV,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30000
    })).trim();
  }
  if (run) {
    return String(run('/usr/bin/git', args, {
      cwd,
      env: ENV
    })).trim();
  }
  return String(execFileSync('/usr/bin/git', args, {
    cwd,
    env: ENV,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 30000
  })).trim();
}

function checkAncestry(targetPath, io = fs) {
  let current = targetPath;
  while (true) {
    let stat;
    try {
      stat = io.lstatSync(current);
    } catch (_) {
      throw Object.assign(createHookError(HOOK_CODES.ANCESTRY_UNSAFE), { offendingPath: current, reason: 'stat', actualMode: null });
    }
    const isQualifiedTempRoot = stat.uid === 0 && (stat.mode & 0o1000) && (current === '/tmp' || current === '/var/tmp');
    const reason = stat.isSymbolicLink() ? 'symlink' : !stat.isDirectory() ? 'type' :
      process.getuid && ![0, process.getuid()].includes(stat.uid) ? 'owner' :
        (stat.mode & 0o022) && !isQualifiedTempRoot ? 'mode' : null;
    if (reason) {
      throw Object.assign(createHookError(HOOK_CODES.ANCESTRY_UNSAFE),
        { offendingPath: current, reason, actualMode: stat.mode & 0o7777 });
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

function safeHookPath(file, io = fs, { directory = false, executable = false } = {}) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || path.normalize(file) !== file) {
    throw createHookError(HOOK_CODES.WIRING_INVALID);
  }
  let real;
  try {
    real = io.realpathSync(file);
  } catch (error) {
    if (error.code === 'ENOENT') throw createHookError(HOOK_CODES.MISSING);
    throw createHookError(HOOK_CODES.MODE_UNSAFE);
  }
  if (real !== file) throw createHookError(HOOK_CODES.MODE_UNSAFE);

  let stat;
  try {
    stat = io.lstatSync(file);
  } catch (error) {
    if (error.code === 'ENOENT') throw createHookError(HOOK_CODES.MISSING);
    throw createHookError(HOOK_CODES.MODE_UNSAFE);
  }

  if (stat.isSymbolicLink()) throw createHookError(HOOK_CODES.MODE_UNSAFE);
  if (directory ? !stat.isDirectory() : !stat.isFile()) throw createHookError(HOOK_CODES.MODE_UNSAFE);
  if (process.getuid && ![0, process.getuid()].includes(stat.uid)) throw createHookError(HOOK_CODES.MODE_UNSAFE);
  if (stat.mode & 0o022) throw createHookError(HOOK_CODES.MODE_UNSAFE);
  if (!directory && stat.nlink !== 1) throw createHookError(HOOK_CODES.MODE_UNSAFE);
  if (executable) {
    if (!(stat.mode & 0o111)) throw createHookError(HOOK_CODES.MODE_UNSAFE);
    try {
      io.accessSync(file, fs.constants.X_OK);
    } catch (_) {
      throw createHookError(HOOK_CODES.MODE_UNSAFE);
    }
  }

  return stat;
}

function verifyHookContents(bodyPath, expectedScript, io) {
  const content = io.readFileSync(bodyPath, 'utf8');
  if (!content.includes(expectedScript) ||
      /\bSKIP\b/.test(content) ||
      /(?:^|\n)\s*(?:exit\s+0|(?:export\s+)?HUSKY\s*=\s*0)/.test(content)) {
    throw createHookError(HOOK_CODES.WIRING_INVALID);
  }
}

function validateHookReadiness({
  cwd = process.cwd(),
  fsImpl: io = fs,
  execFileSyncImpl,
  run,
  env = process.env,
  nodePath = process.execPath
} = {}) {
  if (env.HUSKY === '0') {
    throw createHookError(HOOK_CODES.DISABLED);
  }
  const configHome = env.XDG_CONFIG_HOME || (env.HOME ? path.join(env.HOME, '.config') : path.join(os.homedir(), '.config'));
  if (configHome && io.existsSync(path.join(configHome, 'husky/init.sh'))) {
    throw createHookError(HOOK_CODES.DISABLED);
  }

  safeHookPath(cwd, io, { directory: true });
  checkAncestry(cwd, io);

  let configured;
  try {
    configured = gitCall(cwd, ['config', '--get', 'core.hooksPath'], { run, execFileSyncImpl });
  } catch (_) {
    throw createHookError(HOOK_CODES.DISABLED);
  }
  if (!configured) throw createHookError(HOOK_CODES.DISABLED);
  if (configured !== '.husky/_') throw createHookError(HOOK_CODES.WIRING_INVALID);

  for (const relDir of ['.husky', '.husky/_', 'scripts', 'scripts/local-ci', 'scripts/delivery']) {
    safeHookPath(path.join(cwd, relDir), io, { directory: true });
  }

  const shimH = path.join(cwd, '.husky/_/h');
  const shimPush = path.join(cwd, '.husky/_/pre-push');
  const shimCommit = path.join(cwd, '.husky/_/pre-commit');
  safeHookPath(shimH, io, { executable: false });
  safeHookPath(shimPush, io, { executable: true });
  safeHookPath(shimCommit, io, { executable: true });

  const bodyPush = path.join(cwd, '.husky/pre-push');
  const bodyCommit = path.join(cwd, '.husky/pre-commit');
  safeHookPath(bodyPush, io);
  safeHookPath(bodyCommit, io);

  safeHookPath(path.join(cwd, 'scripts/local-ci/pre-push.js'), io);
  safeHookPath(path.join(cwd, 'scripts/local-ci/commit-checks.js'), io);
  safeHookPath(path.join(cwd, 'scripts/delivery/delivery-hook-entry.js'), io);

  let realNode;
  try {
    realNode = io.realpathSync(nodePath);
  } catch (error) {
    if (error.code === 'ENOENT') throw createHookError(HOOK_CODES.MISSING);
    throw createHookError(HOOK_CODES.MODE_UNSAFE);
  }
  safeHookPath(realNode, io, { executable: true });
  checkAncestry(path.dirname(realNode), io);

  verifyGeneratedHooks(path.join(cwd, '.husky/_'), io);

  verifyHookContents(bodyPush, 'node scripts/local-ci/pre-push.js', io);
  verifyHookContents(bodyCommit, 'node scripts/local-ci/commit-checks.js', io);

  return { verified: true, hookPath: bodyPush, preCommitPath: bodyCommit };
}

function inspectHookReadiness(options = {}) {
  try {
    const result = validateHookReadiness(options);
    return { ok: true, code: null, ...result };
  } catch (error) {
    const code = Object.values(HOOK_CODES).includes(error.code) ? error.code : HOOK_CODES.WIRING_INVALID;
    return {
      ok: false,
      code,
      reason: HOOK_MESSAGES[code]
    };
  }
}

module.exports = {
  HOOK_CODES,
  HOOK_MESSAGES,
  createHookError,
  checkAncestry,
  safeHookPath,
  validateHookReadiness,
  inspectHookReadiness
};
