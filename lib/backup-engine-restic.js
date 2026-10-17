'use strict';

const defaultFs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn: defaultSpawn } = require('node:child_process');
const { createResticInspection } = require('./backup-engine-restic-inspection');

const RESTIC_PINNED_SHA256 = '20d4142678d0d95ec11a4759def1b73fd9190abc9ca19e4b62d067c0b387e639';
const DEFAULT_TIMEOUT_MS = 60000;
const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 300000;
const DEFAULT_FORCE_KILL_DELAY_MS = 2000;
const MIN_FORCE_KILL_DELAY_MS = 10;
const MAX_FORCE_KILL_DELAY_MS = 30000;
const DEFAULT_MAX_OUTPUT_BYTES = 10 * 1024 * 1024; // 10 MiB
const MIN_MAX_OUTPUT_BYTES = 1024;
const MAX_MAX_OUTPUT_BYTES = 100 * 1024 * 1024; // 100 MiB cap
const MAX_TAG_LENGTH = 256;
const MAX_BINARY_SIZE_BYTES = 100 * 1024 * 1024;

const NUMERIC_INT_METRICS = new Set([
  'files_new', 'files_changed', 'files_unmodified',
  'dirs_new', 'dirs_changed', 'dirs_unmodified',
  'data_blobs', 'tree_blobs', 'data_added', 'data_added_packed',
  'total_files_processed', 'total_bytes_processed'
]);

const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

function createError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function assertNonEmptyPath(target, errorCode, label) {
  if (typeof target !== 'string' || !target.trim()) {
    throw createError(errorCode, `${label} must be a non-empty string`);
  }
  if (target.includes('\0')) {
    throw createError(errorCode, `${label} contains null byte`);
  }
}

function isPathOverlap(pathA, pathB) {
  const normA = path.resolve(pathA);
  const normB = path.resolve(pathB);
  if (normA === normB) return true;
  const prefixA = normA.endsWith(path.sep) ? normA : normA + path.sep;
  const prefixB = normB.endsWith(path.sep) ? normB : normB + path.sep;
  return normB.startsWith(prefixA) || normA.startsWith(prefixB);
}

function assertNoOverlap(pathA, labelA, pathB, labelB) {
  if (isPathOverlap(pathA, pathB)) {
    throw createError('ERR_RESTIC_PATH_OVERLAP', `${labelA} (${pathA}) overlaps with ${labelB} (${pathB})`);
  }
}

function checkCallerOwner(stat, label, targetPath) {
  if (stat.uid !== process.getuid()) {
    const codeSegment = label.toUpperCase().replace(/\s+/g, '_');
    throw createError(
      `ERR_RESTIC_${codeSegment}_OWNER`,
      `${label} owner UID (${stat.uid}) does not match current process UID (${process.getuid()}): ${targetPath}`
    );
  }
}

function assertCanonicalPath(targetPath, fsMod, errorCode, label) {
  let real;
  try {
    real = fsMod.realpathSync(targetPath);
  } catch (e) {
    throw createError(errorCode, `${label} path resolution failed: ${e.message}`);
  }
  if (real !== targetPath) {
    throw createError(errorCode, `${label} path must be canonical: ${targetPath}`);
  }
  return real;
}

function assertSafeParent(childPath, fsMod, errorCode, label) {
  const parent = path.dirname(childPath);
  if (!fsMod.existsSync(parent)) {
    throw createError(errorCode, `${label} parent directory does not exist: ${parent}`);
  }
  const stat = fsMod.lstatSync(parent);
  if (stat.isSymbolicLink()) {
    throw createError(errorCode, `${label} parent is a forbidden symlink: ${parent}`);
  }
  if (!stat.isDirectory()) {
    throw createError(errorCode, `${label} parent is not a directory: ${parent}`);
  }
  const isWritableByOthers = (stat.mode & 0o022) !== 0;
  const isSticky = (stat.mode & 0o1000) !== 0;
  if (isWritableByOthers && !isSticky) {
    throw createError(errorCode, `${label} parent directory has insecure writable permissions: ${parent}`);
  }
  assertCanonicalPath(parent, fsMod, errorCode, `${label} parent`);
  return parent;
}

function validateBinaryPath(binaryPath, fsMod) {
  assertNonEmptyPath(binaryPath, 'ERR_RESTIC_BINARY_INVALID', 'Binary path');
  const resolved = path.resolve(binaryPath);
  if (!fsMod.existsSync(resolved)) {
    throw createError('ERR_RESTIC_BINARY_NOT_FOUND', `Binary not found at: ${resolved}`);
  }
  const stat = fsMod.lstatSync(resolved);
  if (stat.isSymbolicLink()) {
    throw createError('ERR_RESTIC_BINARY_SYMLINK', `Binary path is a forbidden symlink: ${resolved}`);
  }
  if (!stat.isFile()) {
    throw createError('ERR_RESTIC_BINARY_INVALID', `Binary is not a regular file: ${resolved}`);
  }
  if (stat.nlink !== 1) {
    throw createError('ERR_RESTIC_BINARY_NON_CANONICAL', `Binary must be single-link: ${resolved}`);
  }
  assertCanonicalPath(resolved, fsMod, 'ERR_RESTIC_BINARY_NON_CANONICAL', 'Binary');
  checkCallerOwner(stat, 'Binary', resolved);
  if ((stat.mode & 0o111) === 0) {
    throw createError('ERR_RESTIC_BINARY_PERMISSIONS', `Binary is not executable: ${resolved}`);
  }
  if ((stat.mode & 0o022) !== 0) {
    throw createError('ERR_RESTIC_BINARY_PERMISSIONS', `Binary must not be group- or world-writable: ${resolved}`);
  }
  if (stat.size <= 0 || stat.size > MAX_BINARY_SIZE_BYTES) {
    throw createError('ERR_RESTIC_BINARY_INVALID', `Binary size (${stat.size}) is outside allowed bounds: ${resolved}`);
  }
  const content = fsMod.readFileSync(resolved);
  const actualSha = crypto.createHash('sha256').update(content).digest('hex');
  if (actualSha !== RESTIC_PINNED_SHA256) {
    throw createError(
      'ERR_RESTIC_BINARY_CHECKSUM_MISMATCH',
      `Binary SHA-256 (${actualSha}) does not match pinned restic 0.19.1 checksum (${RESTIC_PINNED_SHA256})`
    );
  }
  return resolved;
}

function validatePasswordFile(passwordFile, fsMod) {
  assertNonEmptyPath(passwordFile, 'ERR_RESTIC_PASSWORD_INVALID', 'Password file path');
  const resolved = path.resolve(passwordFile);
  assertSafeParent(resolved, fsMod, 'ERR_RESTIC_PASSWORD_INVALID', 'Password file');
  if (!fsMod.existsSync(resolved)) {
    throw createError('ERR_RESTIC_PASSWORD_NOT_FOUND', `Password file not found at: ${resolved}`);
  }
  const stat = fsMod.lstatSync(resolved);
  if (stat.isSymbolicLink()) {
    throw createError('ERR_RESTIC_PASSWORD_SYMLINK', `Password file is a forbidden symlink: ${resolved}`);
  }
  if (!stat.isFile()) {
    throw createError('ERR_RESTIC_PASSWORD_INVALID', `Password file is not a regular file: ${resolved}`);
  }
  if (stat.nlink !== 1) {
    throw createError('ERR_RESTIC_PASSWORD_NON_CANONICAL', `Password file must be single-link: ${resolved}`);
  }
  assertCanonicalPath(resolved, fsMod, 'ERR_RESTIC_PASSWORD_NON_CANONICAL', 'Password file');
  checkCallerOwner(stat, 'Password file', resolved);
  if ((stat.mode & 0o777) !== 0o600) {
    throw createError(
      'ERR_RESTIC_PASSWORD_PERMISSIONS',
      `Password file permissions must be 0600 (got ${stat.mode.toString(8)}): ${resolved}`
    );
  }
  return resolved;
}

function validateScratchDir(scratchDir, fsMod) {
  assertNonEmptyPath(scratchDir, 'ERR_RESTIC_SCRATCH_INVALID', 'Scratch directory path');
  const resolved = path.resolve(scratchDir);
  assertSafeParent(resolved, fsMod, 'ERR_RESTIC_SCRATCH_INVALID', 'Scratch');
  if (!fsMod.existsSync(resolved)) {
    throw createError('ERR_RESTIC_SCRATCH_NOT_FOUND', `Scratch directory not found at: ${resolved}`);
  }
  const stat = fsMod.lstatSync(resolved);
  if (stat.isSymbolicLink()) {
    throw createError('ERR_RESTIC_SCRATCH_SYMLINK', `Scratch directory is a forbidden symlink: ${resolved}`);
  }
  if (!stat.isDirectory()) {
    throw createError('ERR_RESTIC_SCRATCH_INVALID', `Scratch path is not a directory: ${resolved}`);
  }
  assertCanonicalPath(resolved, fsMod, 'ERR_RESTIC_SCRATCH_NON_CANONICAL', 'Scratch directory');
  checkCallerOwner(stat, 'Scratch directory', resolved);
  if ((stat.mode & 0o777) !== 0o700) {
    throw createError(
      'ERR_RESTIC_SCRATCH_PERMISSIONS',
      `Scratch directory permissions must be 0700: ${resolved}`
    );
  }
  return resolved;
}

function ensureScratchSubdir(scratchDir, subName, fsMod) {
  const target = path.join(scratchDir, subName);
  if (fsMod.existsSync(target)) {
    const stat = fsMod.lstatSync(target);
    if (stat.isSymbolicLink()) {
      throw createError('ERR_RESTIC_SCRATCH_SYMLINK', `Scratch ${subName} directory is a forbidden symlink: ${target}`);
    }
    if (!stat.isDirectory()) {
      throw createError('ERR_RESTIC_SCRATCH_INVALID', `Scratch ${subName} path is not a directory: ${target}`);
    }
    checkCallerOwner(stat, `Scratch ${subName}`, target);
    if ((stat.mode & 0o777) !== 0o700) {
      throw createError('ERR_RESTIC_SCRATCH_PERMISSIONS', `Scratch ${subName} directory permissions must be 0700: ${target}`);
    }
    assertCanonicalPath(target, fsMod, 'ERR_RESTIC_SCRATCH_NON_CANONICAL', `Scratch ${subName}`);
  } else {
    fsMod.mkdirSync(target, { mode: 0o700 });
  }
  return target;
}

function validateScratchWorkdirs(scratchDir, fsMod) {
  const home = ensureScratchSubdir(scratchDir, 'home', fsMod);
  const tmp = ensureScratchSubdir(scratchDir, 'tmp', fsMod);
  const cache = ensureScratchSubdir(scratchDir, 'cache', fsMod);
  return { home, tmp, cache };
}

function validateRepositoryDir(repositoryDir, fsMod) {
  assertNonEmptyPath(repositoryDir, 'ERR_RESTIC_REPO_INVALID', 'Repository directory path');
  if (
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(repositoryDir) ||
    repositoryDir.startsWith('//') ||
    repositoryDir.startsWith('\\\\')
  ) {
    throw createError('ERR_RESTIC_REPO_INVALID', `Network or URL repository paths are forbidden: ${repositoryDir}`);
  }
  if (!path.isAbsolute(repositoryDir)) {
    throw createError('ERR_RESTIC_REPO_INVALID', `Repository path must be absolute: ${repositoryDir}`);
  }
  const resolved = path.resolve(repositoryDir);
  assertSafeParent(resolved, fsMod, 'ERR_RESTIC_REPO_INVALID', 'Repository');

  if (fsMod.existsSync(resolved)) {
    const stat = fsMod.lstatSync(resolved);
    if (stat.isSymbolicLink()) {
      throw createError('ERR_RESTIC_REPO_PERMISSIONS', `Repository directory is a forbidden symlink: ${resolved}`);
    }
    if (!stat.isDirectory()) {
      throw createError('ERR_RESTIC_REPO_INVALID', `Repository path is not a directory: ${resolved}`);
    }
    checkCallerOwner(stat, 'Repository', resolved);
    if ((stat.mode & 0o077) !== 0) {
      throw createError(
        'ERR_RESTIC_REPO_PERMISSIONS',
        `Repository directory permissions must be private (got ${stat.mode.toString(8)}): ${resolved}`
      );
    }
    assertCanonicalPath(resolved, fsMod, 'ERR_RESTIC_REPO_NON_CANONICAL', 'Repository');

    const entries = fsMod.readdirSync(resolved);
    if (entries.length > 0) {
      const configFile = path.join(resolved, 'config');
      if (!fsMod.existsSync(configFile)) {
        throw createError(
          'ERR_RESTIC_REPO_NOT_FRESH',
          `Repository directory must be empty or an existing restic repository: ${resolved}`
        );
      }
      const cfgStat = fsMod.lstatSync(configFile);
      if (cfgStat.isSymbolicLink() || !cfgStat.isFile() || cfgStat.size === 0) {
        throw createError('ERR_RESTIC_REPO_NOT_FRESH', `Repository config file is invalid or malformed: ${configFile}`);
      }
      checkCallerOwner(cfgStat, 'Repository config', configFile);
      if ((cfgStat.mode & 0o022) !== 0) {
        throw createError('ERR_RESTIC_REPO_NOT_FRESH', `Repository config must not be group/world writable: ${configFile}`);
      }
    }
  }
  return resolved;
}

function validateInputDir(inputDir, fsMod, { repositoryDir, scratchDir, passwordFile }) {
  assertNonEmptyPath(inputDir, 'ERR_RESTIC_INPUT_INVALID', 'Backup inputDir');
  if (!path.isAbsolute(inputDir)) {
    throw createError('ERR_RESTIC_INPUT_INVALID', `Backup inputDir must be absolute: ${inputDir}`);
  }
  const resolved = path.resolve(inputDir);
  assertSafeParent(resolved, fsMod, 'ERR_RESTIC_INPUT_INVALID', 'Backup input');
  if (!fsMod.existsSync(resolved)) {
    throw createError('ERR_RESTIC_INPUT_INVALID', `Backup input directory does not exist: ${resolved}`);
  }
  const stat = fsMod.lstatSync(resolved);
  if (stat.isSymbolicLink()) {
    throw createError('ERR_RESTIC_INPUT_INVALID', `Backup input directory is a symlink: ${resolved}`);
  }
  if (!stat.isDirectory()) {
    throw createError('ERR_RESTIC_INPUT_INVALID', `Backup input directory is not a directory: ${resolved}`);
  }
  checkCallerOwner(stat, 'Backup input directory', resolved);
  if ((stat.mode & 0o077) !== 0) {
    throw createError(
      'ERR_RESTIC_INPUT_INVALID',
      `Backup input directory permissions must be private (got ${stat.mode.toString(8)}): ${resolved}`
    );
  }
  assertCanonicalPath(resolved, fsMod, 'ERR_RESTIC_INPUT_INVALID', 'Backup input directory');
  assertNoOverlap(resolved, 'inputDir', repositoryDir, 'repositoryDir');
  assertNoOverlap(resolved, 'inputDir', scratchDir, 'scratchDir');
  assertNoOverlap(resolved, 'inputDir', passwordFile, 'passwordFile');
  return resolved;
}

function validateTargetDir(targetDir, fsMod, { repositoryDir, scratchDir, passwordFile }) {
  assertNonEmptyPath(targetDir, 'ERR_RESTIC_TARGET_INVALID', 'Restore targetDir');
  if (!path.isAbsolute(targetDir)) {
    throw createError('ERR_RESTIC_TARGET_INVALID', `Restore targetDir must be absolute: ${targetDir}`);
  }
  const resolved = path.resolve(targetDir);
  assertSafeParent(resolved, fsMod, 'ERR_RESTIC_TARGET_INVALID', 'Restore target');
  assertNoOverlap(resolved, 'targetDir', repositoryDir, 'repositoryDir');
  assertNoOverlap(resolved, 'targetDir', scratchDir, 'scratchDir');
  assertNoOverlap(resolved, 'targetDir', passwordFile, 'passwordFile');

  if (fsMod.existsSync(resolved)) {
    const stat = fsMod.lstatSync(resolved);
    if (stat.isSymbolicLink()) {
      throw createError('ERR_RESTIC_TARGET_INVALID', `Restore target directory is a symlink: ${resolved}`);
    }
    if (!stat.isDirectory()) {
      throw createError('ERR_RESTIC_TARGET_INVALID', `Restore target directory is not a directory: ${resolved}`);
    }
    checkCallerOwner(stat, 'Restore target directory', resolved);
    assertCanonicalPath(resolved, fsMod, 'ERR_RESTIC_TARGET_INVALID', 'Restore target directory');
    if ((stat.mode & 0o777) !== 0o700) {
      throw createError(
        'ERR_RESTIC_TARGET_INVALID',
        `Restore target directory permissions must be 0700: ${resolved}`
      );
    }
    const entries = fsMod.readdirSync(resolved);
    if (entries.length > 0) {
      throw createError(
        'ERR_RESTIC_TARGET_NOT_FRESH',
        `Restore target directory must be fresh (empty): ${resolved}`
      );
    }
  } else {
    fsMod.mkdirSync(resolved, { mode: 0o700 });
  }
  return resolved;
}

function validateNativeId(nativeId) {
  if (typeof nativeId !== 'string' || !/^[0-9a-f]{64}$/.test(nativeId)) {
    throw createError('ERR_RESTIC_ID_INVALID', 'Invalid native ID: must be 64-character lowercase hex');
  }
}

function validateTag(tag) {
  if (typeof tag !== 'string' || !tag.trim()) {
    throw createError('ERR_RESTIC_TAG_INVALID', 'Tag must be a non-empty string');
  }
  if (tag.length > MAX_TAG_LENGTH) {
    throw createError('ERR_RESTIC_TAG_INVALID', `Tag exceeds maximum allowed length of ${MAX_TAG_LENGTH} characters`);
  }
  if (/[\x00-\x1f\x7f,]/.test(tag)) {
    throw createError('ERR_RESTIC_TAG_INVALID', 'Tag contains forbidden control characters or commas');
  }
}

function sanitizeSummary(rawSummary) {
  if (!rawSummary || typeof rawSummary !== 'object' || Array.isArray(rawSummary)) {
    return {};
  }
  const summary = {};
  for (const [key, value] of Object.entries(rawSummary)) {
    if (NUMERIC_INT_METRICS.has(key)) {
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        throw createError('ERR_RESTIC_MALFORMED_JSON', `Invalid non-negative integer for summary metric: ${key}`);
      }
      summary[key] = value;
    } else if (key === 'total_duration') {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        throw createError('ERR_RESTIC_MALFORMED_JSON', 'Invalid non-negative number for total_duration');
      }
      summary[key] = value;
    } else if (key === 'backup_start' || key === 'backup_end') {
      if (typeof value !== 'string' || !ISO_DATE_REGEX.test(value) || Number.isNaN(Date.parse(value))) {
        throw createError('ERR_RESTIC_MALFORMED_JSON', `Invalid ISO timestamp for summary metric: ${key}`);
      }
      summary[key] = value;
    }
  }
  return summary;
}

function runBoundedCommand({
  binaryPath,
  args,
  cwd,
  env,
  timeoutMs,
  maxOutputBytes,
  signal,
  spawnFunc,
  forceKillDelayMs
}) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      return reject(createError('ERR_RESTIC_ABORTED', 'Restic command was aborted'));
    }

    let child;
    let timeoutTimer = null;
    let forceKillTimer = null;
    const stdoutChunks = [];
    let stdoutByteCount = 0;
    let stderrByteCount = 0;
    let terminationInitiated = false;
    let terminationReason = null;
    let abortListener = null;

    function cleanup() {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (forceKillTimer) {
        clearTimeout(forceKillTimer);
        forceKillTimer = null;
      }
      if (signal && abortListener) {
        signal.removeEventListener('abort', abortListener);
        abortListener = null;
      }
    }

    function killChild(sig) {
      try {
        child.kill(sig);
      } catch (_) {}
    }

    function initiateTermination(reasonCode, reasonMessage) {
      if (terminationInitiated) return;
      terminationInitiated = true;
      terminationReason = { code: reasonCode, message: reasonMessage };

      killChild('SIGTERM');
      forceKillTimer = setTimeout(() => {
        killChild('SIGKILL');
      }, forceKillDelayMs);
      forceKillTimer.unref();
    }

    if (signal) {
      abortListener = () => {
        initiateTermination('ERR_RESTIC_ABORTED', 'Restic command was aborted');
      };
      signal.addEventListener('abort', abortListener, { once: true });
    }

    try {
      child = spawnFunc(binaryPath, args, {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch {
      cleanup();
      return reject(createError('ERR_RESTIC_SPAWN', 'Failed to spawn restic process'));
    }

    if (signal && signal.aborted) {
      initiateTermination('ERR_RESTIC_ABORTED', 'Restic command was aborted');
    }

    timeoutTimer = setTimeout(() => {
      initiateTermination('ERR_RESTIC_TIMEOUT', `Restic command timed out after ${timeoutMs}ms`);
    }, timeoutMs);

    child.stdout.on('data', chunk => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stdoutByteCount += buf.length;
      if (stdoutByteCount <= maxOutputBytes) {
        stdoutChunks.push(buf);
      } else {
        initiateTermination('ERR_RESTIC_OUTPUT_TRUNCATED', 'Restic command output exceeded buffer limit');
      }
    });

    child.stderr.on('data', chunk => {
      const bytes = Buffer.byteLength(chunk);
      stderrByteCount += bytes;
      if (stderrByteCount > maxOutputBytes) {
        initiateTermination('ERR_RESTIC_OUTPUT_TRUNCATED', 'Restic command output exceeded buffer limit');
      }
    });

    const onStreamError = () => {
      initiateTermination('ERR_RESTIC_STREAM_ERROR', 'Stream error encountered during command execution');
    };
    child.stdout.on('error', onStreamError);
    child.stderr.on('error', onStreamError);

    child.on('error', () => {
      initiateTermination('ERR_RESTIC_PROCESS_ERROR', 'Restic process encountered an error');
    });

    child.on('close', (code, termSignal) => {
      cleanup();

      if (terminationReason) {
        return reject(createError(terminationReason.code, terminationReason.message));
      }

      if (termSignal !== null) {
        const err = createError('ERR_RESTIC_SIGNAL', `Restic command terminated by signal ${termSignal}`);
        err.signal = termSignal;
        return reject(err);
      }

      if (code !== 0) {
        let message = `Restic command failed with exit code ${code}`;
        let errorCode = 'ERR_RESTIC_EXIT_NONZERO';
        if (code === 12) {
          message = 'Restic authentication failed: incorrect password';
          errorCode = 'ERR_RESTIC_AUTH_FAILED';
        } else if (code === 10) {
          message = 'Restic repository does not exist';
          errorCode = 'ERR_RESTIC_REPO_NOT_FOUND';
        } else if (code === 11) {
          message = 'Restic repository is locked';
          errorCode = 'ERR_RESTIC_REPO_LOCKED';
        }
        const err = createError(errorCode, message);
        err.exitCode = code;
        return reject(err);
      }

      const stdoutBuffer = Buffer.concat(stdoutChunks);
      resolve({ stdoutBuffer, stdout: stdoutBuffer.toString('utf8') });
    });
  });
}

async function resolveTaggedSnapshot({
  runCmd,
  repositoryDir,
  scratchDir,
  tag,
  signal
}) {
  const result = await runCmd({
    args: ['snapshots', '--json', '--repo', repositoryDir, '--tag', tag],
    cwd: scratchDir,
    signal
  });

  let snapshots;
  try {
    snapshots = JSON.parse(result.stdout);
  } catch (_) {
    throw createError('ERR_RESTIC_MALFORMED_JSON', 'Failed to parse restic snapshots output as JSON');
  }

  if (!Array.isArray(snapshots)) {
    throw createError('ERR_RESTIC_MALFORMED_JSON', 'Restic snapshots response is not an array');
  }

  const matches = snapshots.filter(snap => {
    if (!snap || typeof snap !== 'object') return false;
    if (Array.isArray(snap.tags)) return snap.tags.includes(tag);
    return false;
  });

  if (matches.length === 0) {
    throw createError('ERR_RESTIC_SNAPSHOT_MISSING', `Snapshot tag not found: ${tag}`);
  }
  if (matches.length > 1) {
    throw createError('ERR_RESTIC_SNAPSHOT_AMBIGUOUS', `Ambiguous snapshot tag: found ${matches.length} matching snapshots`);
  }

  const snap = matches[0];
  const nativeId = snap && typeof snap.id === 'string' ? snap.id : null;
  if (!nativeId || !/^[0-9a-f]{64}$/.test(nativeId)) {
    throw createError('ERR_RESTIC_ID_INVALID', 'Invalid snapshot ID returned by restic snapshots');
  }

  return nativeId;
}

function validateIntegerOption(val, min, max, name, def) {
  if (val === undefined) return def;
  if (typeof val !== 'number' || !Number.isInteger(val) || val < min || val > max) {
    throw createError('ERR_RESTIC_CONFIG', `${name} must be an integer between ${min} and ${max}`);
  }
  return val;
}

function createResticRepository(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw createError('ERR_RESTIC_CONFIG', 'Repository options must be a non-null object');
  }

  const {
    binaryPath,
    repositoryDir,
    passwordFile,
    scratchDir,
    spawn: injectedSpawn,
    fs: injectedFs,
    timeoutMs: rawTimeoutMs,
    maxOutputBytes: rawMaxOutputBytes,
    forceKillDelayMs: rawForceKillDelayMs
  } = options;

  const timeoutMs = validateIntegerOption(rawTimeoutMs, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS, 'timeoutMs', DEFAULT_TIMEOUT_MS);
  const maxOutputBytes = validateIntegerOption(rawMaxOutputBytes, MIN_MAX_OUTPUT_BYTES, MAX_MAX_OUTPUT_BYTES, 'maxOutputBytes', DEFAULT_MAX_OUTPUT_BYTES);
  const forceKillDelayMs = validateIntegerOption(rawForceKillDelayMs, MIN_FORCE_KILL_DELAY_MS, MAX_FORCE_KILL_DELAY_MS, 'forceKillDelayMs', DEFAULT_FORCE_KILL_DELAY_MS);

  const fsMod = injectedFs || defaultFs;
  const spawnFunc = injectedSpawn || defaultSpawn;

  const resolvedBinary = validateBinaryPath(binaryPath, fsMod);
  const resolvedPassword = validatePasswordFile(passwordFile, fsMod);
  const resolvedScratch = validateScratchDir(scratchDir, fsMod);
  const resolvedRepo = validateRepositoryDir(repositoryDir, fsMod);

  assertNoOverlap(resolvedRepo, 'repositoryDir', resolvedPassword, 'passwordFile');
  assertNoOverlap(resolvedRepo, 'repositoryDir', resolvedScratch, 'scratchDir');
  assertNoOverlap(resolvedScratch, 'scratchDir', resolvedPassword, 'passwordFile');

  validateScratchWorkdirs(resolvedScratch, fsMod);

  const homeDir = path.join(resolvedScratch, 'home');
  const tmpDir = path.join(resolvedScratch, 'tmp');
  const cacheDir = path.join(resolvedScratch, 'cache');

  const childEnv = {
    HOME: homeDir,
    TMPDIR: tmpDir,
    RESTIC_CACHE_DIR: cacheDir,
    RESTIC_PASSWORD_FILE: resolvedPassword,
    PATH: '/usr/bin:/bin',
    LC_ALL: 'C',
    LANG: 'C'
  };

  function runCmd({ args, cwd, signal, maxOutputBytesOverride }) {
    validateScratchWorkdirs(resolvedScratch, fsMod);
    return runBoundedCommand({
      binaryPath: resolvedBinary,
      args,
      cwd,
      env: childEnv,
      timeoutMs,
      maxOutputBytes: maxOutputBytesOverride !== undefined ? maxOutputBytesOverride : maxOutputBytes,
      signal,
      spawnFunc,
      forceKillDelayMs
    });
  }

  async function initialize({ signal } = {}) {
    await runCmd({
      args: ['init', '--repo', resolvedRepo, '--json'],
      cwd: resolvedScratch,
      signal
    });
    return { initialized: true };
  }

  async function backup({ inputDir, tag, signal } = {}) {
    const resolvedInputDir = validateInputDir(inputDir, fsMod, {
      repositoryDir: resolvedRepo,
      scratchDir: resolvedScratch,
      passwordFile: resolvedPassword
    });
    validateTag(tag);

    const execResult = await runCmd({
      args: ['backup', '--repo', resolvedRepo, '--tag', tag, '--json', '--force', '.'],
      cwd: resolvedInputDir,
      signal
    });

    const lines = execResult.stdout.split('\n');
    let rawSummary = null;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch (_) {
        throw createError('ERR_RESTIC_MALFORMED_JSON', 'Failed to parse restic backup output as JSON');
      }
      if (parsed && typeof parsed === 'object' && parsed.message_type === 'summary') {
        rawSummary = parsed;
      }
    }

    let nativeId = null;
    if (rawSummary && typeof rawSummary.snapshot_id === 'string' && /^[0-9a-f]{64}$/.test(rawSummary.snapshot_id)) {
      nativeId = rawSummary.snapshot_id;
    } else {
      nativeId = await resolveTaggedSnapshot({
        runCmd,
        repositoryDir: resolvedRepo,
        scratchDir: resolvedScratch,
        tag,
        signal
      });
    }

    const summary = sanitizeSummary(rawSummary);

    return {
      nativeId,
      tag,
      summary
    };
  }

  async function restore({ nativeId, targetDir, signal } = {}) {
    validateNativeId(nativeId);
    const resolvedTarget = validateTargetDir(targetDir, fsMod, {
      repositoryDir: resolvedRepo,
      scratchDir: resolvedScratch,
      passwordFile: resolvedPassword
    });

    await runCmd({
      args: ['restore', nativeId, '--repo', resolvedRepo, '--target', resolvedTarget],
      cwd: resolvedTarget,
      signal
    });

    return {
      restored: true,
      nativeId,
      targetDir: resolvedTarget
    };
  }

  async function verify({ signal } = {}) {
    await runCmd({
      args: ['check', '--repo', resolvedRepo],
      cwd: resolvedScratch,
      signal
    });
    return { verified: true };
  }

  const inspection = createResticInspection({
    runCmd,
    repositoryDir: resolvedRepo,
    scratchDir: resolvedScratch,
    validateNativeId
  });

  return {
    initialize,
    backup,
    restore,
    verify,
    inspectSnapshot: inspection.inspectSnapshot,
    readAppManifest: inspection.readAppManifest
  };
}

createResticRepository.createResticRepository = createResticRepository;
createResticRepository.RESTIC_PINNED_SHA256 = RESTIC_PINNED_SHA256;

module.exports = {
  createResticRepository,
  RESTIC_PINNED_SHA256
};
