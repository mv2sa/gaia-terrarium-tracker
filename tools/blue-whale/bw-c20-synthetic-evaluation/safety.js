'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const MIN_TIMEOUT_MS = 1000;
const DEFAULT_TIMEOUT_MS = 60000;
const MAX_TIMEOUT_MS = 120000;
const MAX_SCALE_EVENTS = 2048;
const MAX_OUTPUT_BYTES = 10 * 1024 * 1024; // 10 MiB buffer cap
const ALLOWED_ENGINES = new Set(['restic', 'borg']);
const ALLOWED_ENV_VARS = new Set([
  'PATH',
  'HOME',
  'TMPDIR',
  'LANG',
  'TZ',
  'RESTIC_PASSWORD_FILE',
  'RESTIC_PASSWORD',
  'RESTIC_CACHE_DIR',
  'BORG_PASSPHRASE',
  'BORG_KEYS_DIR',
  'BORG_CACHE_DIR',
  'BORG_SECURITY_DIR',
  'BORG_KEY_FILE',
  'BORG_UNKNOWN_UNENCRYPTED_REPO_ACCESS_IS_OK',
  'BORG_RELOCATED_REPO_ACCESS_IS_OK'
]);

function createSafetyError(code, message) {
  const err = new Error(`[${code}] ${message}`);
  err.code = code;
  return err;
}

function normalizePath(target) {
  return String(target || '').replace(/\\/g, '/').replace(/\/+$/, '');
}

function assertSafeContainedPath(baseDir, relativePath) {
  if (typeof relativePath !== 'string' || !relativePath) {
    throw createSafetyError('SAFETY_PATH_INVALID', 'Contained path must be a non-empty string');
  }
  if (relativePath.includes('\0')) {
    throw createSafetyError('SAFETY_PATH_NULL_BYTE', 'Contained path contains null byte');
  }
  if (path.isAbsolute(relativePath)) {
    throw createSafetyError('SAFETY_PATH_ABSOLUTE', `Contained path must be relative: ${relativePath}`);
  }
  const normBase = normalizePath(path.resolve(baseDir));
  const resolved = normalizePath(path.resolve(normBase, relativePath));
  if (resolved !== normBase && !resolved.startsWith(`${normBase}/`)) {
    throw createSafetyError('SAFETY_PATH_TRAVERSAL', `Contained path traverses outside base directory: ${relativePath}`);
  }

  let check = resolved;
  while (check && check !== normBase && check !== path.dirname(check)) {
    if (fs.existsSync(check)) {
      const stat = fs.lstatSync(check);
      if (stat.isSymbolicLink()) {
        throw createSafetyError('SAFETY_PATH_SYMLINK', `Contained path component is a symlink: ${check}`);
      }
    }
    check = path.dirname(check);
  }
  return resolved;
}

function assertFreshScratchRoot(scratchPath, { repoRoot = process.cwd() } = {}) {
  if (!scratchPath || typeof scratchPath !== 'string') {
    throw createSafetyError('SAFETY_SCRATCH_INVALID', 'Scratch path must be a non-empty string.');
  }

  if (!path.isAbsolute(scratchPath)) {
    throw createSafetyError('SAFETY_SCRATCH_RELATIVE', `Scratch path must be absolute: ${scratchPath}`);
  }

  const normalized = normalizePath(path.resolve(scratchPath));
  const normRepoRoot = normalizePath(path.resolve(repoRoot));

  // Reject existing root before any writes
  let existing;
  try { existing = fs.lstatSync(normalized); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (existing) {
    throw createSafetyError('SAFETY_SCRATCH_EXISTS', `Scratch root already exists: ${normalized}`);
  }

  const basename = path.basename(normalized);
  if (!basename.startsWith('bw-c20-')) {
    throw createSafetyError('SAFETY_SCRATCH_NAME_INVALID', `Scratch root name must start with bw-c20-: ${basename}`);
  }

  // Ensure path is outside repository and worktree checkouts
  if (normalized === normRepoRoot || normalized.startsWith(`${normRepoRoot}/`)) {
    throw createSafetyError('SAFETY_SCRATCH_IN_REPO', `Scratch root must not be inside checkout: ${normalized}`);
  }

  // Check parent directory
  const parentDir = path.dirname(normalized);
  if (!fs.existsSync(parentDir)) {
    throw createSafetyError('SAFETY_SCRATCH_PARENT_MISSING', `Scratch parent directory does not exist: ${parentDir}`);
  }

  const parentStat = fs.lstatSync(parentDir);
  if (parentStat.isSymbolicLink()) {
    throw createSafetyError('SAFETY_ANCESTRY_SYMLINK', `Scratch parent is a symlink: ${parentDir}`);
  }
  if (!parentStat.isDirectory()) {
    throw createSafetyError('SAFETY_SCRATCH_PARENT_INVALID', `Scratch parent is unsafe: ${parentDir}`);
  }

  // Ancestry check: ensure no directory in the path ancestry is a symlink or repo root
  let current = parentDir;
  while (current && current !== path.dirname(current)) {
    const stat = fs.lstatSync(current);
    if (stat.uid !== 0 && stat.uid !== process.getuid()) {
      throw createSafetyError('SAFETY_ANCESTRY_OWNER', 'Scratch ancestor is not owned by root or the caller');
    }
    if (stat.isSymbolicLink()) {
      throw createSafetyError('SAFETY_ANCESTRY_SYMLINK', `Scratch ancestry contains symlink: ${current}`);
    }
    const normCurrent = normalizePath(current);
    if (normCurrent === normRepoRoot || normCurrent.startsWith(`${normRepoRoot}/`)) {
      throw createSafetyError('SAFETY_ANCESTRY_IN_REPO', `Scratch ancestry touches checkout: ${current}`);
    }
    if (fs.existsSync(path.join(current, '.git'))) {
      throw createSafetyError('SAFETY_ANCESTRY_IN_REPO', `Scratch ancestry touches a git checkout root: ${current}`);
    }

    // Security check: non-sticky directories must not be group/world writable
    const mode = stat.mode;
    const isGroupWritable = (mode & 0o020) !== 0;
    const isWorldWritable = (mode & 0o002) !== 0;
    const hasStickyBit = (mode & 0o1000) !== 0;
    if ((isGroupWritable || isWorldWritable) && !hasStickyBit) {
      throw createSafetyError('SAFETY_ANCESTRY_PERMISSIONS_INSECURE', `Scratch ancestor has insecure writable permissions: ${current}`);
    }

    current = path.dirname(current);
  }

  // Allowed prefix: must be under /tmp/opencode or approved tmp directory
  const approvedPrefixes = ['/tmp/opencode'];
  const systemTmp = fs.lstatSync('/tmp');
  if (systemTmp.uid === 0 && systemTmp.isDirectory() && (systemTmp.mode & 0o1000)) approvedPrefixes.push('/tmp');

  const hasApprovedPrefix = approvedPrefixes.some(prefix =>
    normalized === prefix || normalized.startsWith(`${prefix}/`)
  );

  if (!hasApprovedPrefix) {
    throw createSafetyError(
      'SAFETY_SCRATCH_PREFIX_DISALLOWED',
      `Scratch root must reside under approved temporary directory (/tmp/opencode or os.tmpdir()): ${normalized}`
    );
  }

  // Create exclusive directory with mode 0700
  fs.mkdirSync(normalized, { mode: 0o700 });
  const createdStat = fs.lstatSync(normalized);
  if (createdStat.isSymbolicLink() || !createdStat.isDirectory()) {
    throw createSafetyError('SAFETY_SCRATCH_ALLOC_FAILED', `Failed to allocate clean directory at: ${normalized}`);
  }

  fs.chmodSync(normalized, 0o700);
  return normalized;
}

function sanitizeEnv(overrides = {}) {
  const sanitized = {};
  for (const [key, value] of Object.entries(overrides)) {
    if (ALLOWED_ENV_VARS.has(key) && value !== undefined && value !== null) {
      sanitized[key] = String(value);
    }
  }

  if (!sanitized.PATH) sanitized.PATH = '/usr/bin:/bin';
  if (!sanitized.LANG) sanitized.LANG = 'C.UTF-8';
  if (!sanitized.TZ) sanitized.TZ = 'UTC';

  return sanitized;
}

function runBoundedCommand({
  command,
  args = [],
  cwd,
  env = {},
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxOutputBytes = MAX_OUTPUT_BYTES
}) {
  return new Promise((resolve, reject) => {
    const timeout = Math.min(Math.max(timeoutMs, MIN_TIMEOUT_MS), MAX_TIMEOUT_MS);
    const childEnv = sanitizeEnv(env);

    let stdoutBuf = '';
    let stderrBuf = '';
    let stdoutByteCount = 0;
    let stderrByteCount = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let timeoutTimer = null;
    let forceKillTimer = null;

    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env: childEnv,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (err) {
      reject(createSafetyError('SAFETY_SPAWN_FAILED', `Failed to spawn ${command}: ${err.message}`));
      return;
    }

    const pid = child.pid;

    function killProcessGroup(signal = 'SIGTERM') {
      try {
        if (pid) process.kill(-pid, signal);
      } catch (_) {
        try {
          if (pid) process.kill(pid, signal);
        } catch (_) {}
      }
    }

    timeoutTimer = setTimeout(() => {
      timedOut = true;
      killProcessGroup('SIGTERM');
      forceKillTimer = setTimeout(() => {
        killProcessGroup('SIGKILL');
      }, 2000);
      if (forceKillTimer.unref) forceKillTimer.unref();
    }, timeout);

    child.stdout.on('data', chunk => {
      const chunkBytes = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk, 'utf8');
      if (stdoutByteCount + chunkBytes <= maxOutputBytes) {
        stdoutBuf += chunk.toString('utf8');
        stdoutByteCount += chunkBytes;
      } else if (!stdoutTruncated) {
        stdoutTruncated = true;
        stdoutBuf += '\n[OUTPUT TRUNCATED BY SAFETY CAP]';
      }
    });

    child.stderr.on('data', chunk => {
      const chunkBytes = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk, 'utf8');
      if (stderrByteCount + chunkBytes <= maxOutputBytes) {
        stderrBuf += chunk.toString('utf8');
        stderrByteCount += chunkBytes;
      } else if (!stderrTruncated) {
        stderrTruncated = true;
        stderrBuf += '\n[OUTPUT TRUNCATED BY SAFETY CAP]';
      }
    });

    child.on('error', err => {
      clearTimeout(timeoutTimer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      reject(createSafetyError('SAFETY_PROCESS_ERROR', `Child process error: ${err.message}`));
    });

    child.on('close', (code, signal) => {
      clearTimeout(timeoutTimer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      if (timedOut) {
        reject(createSafetyError('SAFETY_TIMEOUT', `Command ${command} timed out after ${timeout}ms (killed)`));
        return;
      }
      resolve({
        code,
        signal,
        stdout: stdoutBuf,
        stderr: stderrBuf,
        truncated: stdoutTruncated || stderrTruncated
      });
    });
  });
}

function parseCliArgs(argv = process.argv.slice(2)) {
  const options = {
    toolsDir: null,
    scratchRoot: null,
    engines: ['restic', 'borg'],
    scales: [128],
    execute: false,
    help: false,
    timeoutMs: DEFAULT_TIMEOUT_MS
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--execute') {
      options.execute = true;
    } else if (arg === '--tools-dir') {
      i++;
      if (i >= argv.length || argv[i].startsWith('--')) {
        throw createSafetyError('SAFETY_ARG_MISSING', '--tools-dir requires a directory path');
      }
      options.toolsDir = path.resolve(argv[i]);
    } else if (arg === '--scratch-root') {
      i++;
      if (i >= argv.length || argv[i].startsWith('--')) {
        throw createSafetyError('SAFETY_ARG_MISSING', '--scratch-root requires a directory path');
      }
      options.scratchRoot = path.resolve(argv[i]);
    } else if (arg === '--engines') {
      i++;
      if (i >= argv.length || argv[i].startsWith('--')) {
        throw createSafetyError('SAFETY_ARG_MISSING', '--engines requires a comma-separated list');
      }
      const rawEngines = argv[i].split(',').map(s => s.trim().toLowerCase());
      if (rawEngines.length === 0 || rawEngines.some(e => e.length === 0)) {
        throw createSafetyError('SAFETY_ARG_INVALID', '--engines must not contain empty elements');
      }
      const uniqueEngines = new Set();
      for (const eng of rawEngines) {
        if (!ALLOWED_ENGINES.has(eng)) {
          throw createSafetyError('SAFETY_ARG_INVALID', `Engine "${eng}" is not allowed. Choose from: restic, borg`);
        }
        if (uniqueEngines.has(eng)) {
          throw createSafetyError('SAFETY_ARG_INVALID', `Duplicate engine specified: "${eng}"`);
        }
        uniqueEngines.add(eng);
      }
      options.engines = Array.from(uniqueEngines);
    } else if (arg === '--scales') {
      i++;
      if (i >= argv.length || argv[i].startsWith('--')) {
        throw createSafetyError('SAFETY_ARG_MISSING', '--scales requires a comma-separated list of integers');
      }
      const rawScales = argv[i].split(',').map(s => s.trim());
      if (rawScales.length === 0 || rawScales.some(s => s.length === 0)) {
        throw createSafetyError('SAFETY_ARG_INVALID', '--scales must not contain empty elements');
      }
      const uniqueScales = new Set();
      for (const s of rawScales) {
        if (!/^\d+$/.test(s)) {
          throw createSafetyError('SAFETY_ARG_INVALID', `Scale "${s}" must be a valid non-empty decimal integer string`);
        }
        const val = parseInt(s, 10);
        if (val <= 0 || val > MAX_SCALE_EVENTS) {
          throw createSafetyError('SAFETY_ARG_INVALID', `Scale ${val} exceeds bound (1..${MAX_SCALE_EVENTS})`);
        }
        if (uniqueScales.has(val)) {
          throw createSafetyError('SAFETY_ARG_INVALID', `Duplicate scale specified: ${val}`);
        }
        uniqueScales.add(val);
      }
      options.scales = Array.from(uniqueScales);
    } else if (arg === '--timeout-ms') {
      i++;
      if (i >= argv.length || argv[i].startsWith('--')) {
        throw createSafetyError('SAFETY_ARG_MISSING', '--timeout-ms requires an integer millisecond count');
      }
      const rawMs = argv[i].trim();
      if (!/^\d+$/.test(rawMs)) {
        throw createSafetyError('SAFETY_ARG_INVALID', `--timeout-ms must be a valid decimal integer string: ${rawMs}`);
      }
      const ms = parseInt(rawMs, 10);
      if (ms < MIN_TIMEOUT_MS || ms > MAX_TIMEOUT_MS) {
        throw createSafetyError('SAFETY_ARG_INVALID', `--timeout-ms must be between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}`);
      }
      options.timeoutMs = ms;
    } else {
      throw createSafetyError('SAFETY_UNKNOWN_ARG', `Unknown command-line argument: ${arg}`);
    }
  }

  return options;
}

function redactSecrets(text, secretTokens = []) {
  if (typeof text !== 'string') return text;
  let redacted = text;
  for (const token of secretTokens) {
    if (token && typeof token === 'string' && token.length > 2) {
      redacted = redacted.split(token).join('[REDACTED_SECRET]');
    }
  }
  return redacted;
}

function sanitizeReportForPublic(reportObj, { privateRoots = [] } = {}) {
  const jsonStr = JSON.stringify(reportObj);
  let cleaned = jsonStr;
  for (const root of privateRoots) {
    if (root && typeof root === 'string') {
      cleaned = cleaned.split(root).join('[REDACTED_PATH]');
    }
  }
  return JSON.parse(cleaned);
}

module.exports = {
  MIN_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  MAX_SCALE_EVENTS,
  MAX_OUTPUT_BYTES,
  ALLOWED_ENGINES,
  ALLOWED_ENV_VARS,
  createSafetyError,
  normalizePath,
  assertSafeContainedPath,
  assertFreshScratchRoot,
  sanitizeEnv,
  runBoundedCommand,
  parseCliArgs,
  redactSecrets,
  sanitizeReportForPublic
};
