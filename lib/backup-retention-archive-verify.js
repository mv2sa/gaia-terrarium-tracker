'use strict';

const defaultFs = require('node:fs');
const defaultPath = require('node:path');
const { spawn: defaultSpawn } = require('node:child_process');
const {
  MAX_TOTAL_ENTRIES,
  MAX_FILE_BYTES,
  MAX_TOTAL_BYTES
} = require('./backup-manifest-v2-validation');
const { retentionError } = require('./backup-retention-preview');
const {
  DEFAULT_MAX_DLA_ROWS,
  DEFAULT_MAX_DLA_PAGES,
  MAX_SPEC_BYTES,
  runManifestRegistryAndCareValidation,
  runDlaValidation,
  runArchiveHeavyValidation
} = require('./backup-retention-verify-worker');

const WORKER_SCRIPT_PATH = defaultPath.join(__dirname, 'backup-retention-verify-worker.js');
const MAX_CHILD_STDOUT_BYTES = 16 * 1024;
const DEFAULT_LIMITS = Object.freeze({
  maxEntries: MAX_TOTAL_ENTRIES,
  maxEntryBytes: MAX_FILE_BYTES,
  maxTotalBytes: MAX_TOTAL_BYTES
});

function checkSignal(signal) {
  if (signal?.aborted) throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
}

function isEncryptedArchiveReceipt(source) {
  if (!source || typeof source !== 'object') return false;
  return source.kind === 'managed' ||
    source.encryption === 'managed' ||
    source.encryption === 'aes-256-zip';
}

function runBoundedVerificationChild({
  archiveFd,
  spec,
  signal,
  deadlineMs,
  nowFn = Date.now,
  maxSpecBytes = MAX_SPEC_BYTES,
  spawnImpl = defaultSpawn
}) {
  checkSignal(signal);
  if (Number.isFinite(deadlineMs) && nowFn() >= deadlineMs) {
    return Promise.reject(retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503));
  }
  const specPayload = JSON.stringify(spec);
  if (Buffer.byteLength(specPayload, 'utf8') > maxSpecBytes) {
    return Promise.reject(retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503));
  }
  const remainingMs = Number.isFinite(deadlineMs) ? Math.max(1, deadlineMs - nowFn()) : 10 * 60 * 1000;
  return new Promise((resolve, reject) => {
    let settled = false;
    let pendingErr = null;
    let killed = false;
    let child;
    try {
      child = spawnImpl(process.execPath, ['--max-old-space-size=256', WORKER_SCRIPT_PATH], {
        stdio: ['pipe', 'pipe', 'ignore', archiveFd],
        env: { LC_ALL: 'C' },
        shell: false
      });
    } catch (_) {
      reject(retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503));
      return;
    }
    const killChild = () => {
      if (killed) return;
      killed = true;
      try { child.kill('SIGKILL'); } catch (_) { /* best effort */ }
    };
    const cleanup = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const settle = (err, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(value);
    };
    const requestFailure = (err = retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503)) => {
      if (!pendingErr) pendingErr = err;
      killChild();
      if (typeof child.pid !== 'number' || child.pid <= 0) settle(pendingErr);
    };
    const onAbort = () => requestFailure();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => requestFailure(), remainingMs);
    if (typeof timer.unref === 'function') timer.unref();

    const chunks = [];
    let outSize = 0;
    child.stdout.on('error', () => requestFailure());
    child.stdout.on('data', chunk => {
      if (pendingErr) return;
      outSize += chunk.length;
      if (outSize > MAX_CHILD_STDOUT_BYTES) {
        requestFailure();
        return;
      }
      chunks.push(chunk);
    });
    child.stdin.on('error', () => {
      // Child may close stdin early on normal/error exit; do not tear down prematurely before 'close'.
    });
    child.once('error', () => {
      if (typeof child.pid === 'number' && child.pid > 0) {
        requestFailure();
        return;
      }
      settle(pendingErr || retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503));
    });
    child.once('close', (code, termSignal) => {
      if (settled) return;
      if (pendingErr) return settle(pendingErr);
      if (termSignal) {
        return settle(retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503));
      }
      let parsed = null;
      try {
        parsed = JSON.parse(Buffer.concat(chunks, outSize).toString('utf8').trim());
      } catch (_) {
        parsed = null;
      }
      if (code === 0 && parsed?.ok === true) {
        return settle(null, parsed.result);
      }
      if (parsed?.ok === false && parsed.code === 'ENCRYPTED_ARCHIVE') {
        return settle(retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409));
      }
      if (parsed?.ok === false && parsed.code !== 'INVENTORY_BUDGET_EXCEEDED') {
        return settle(retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409));
      }
      return settle(retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503));
    });
    try {
      child.stdin.end(specPayload);
    } catch (_) {
      requestFailure();
    }
  });
}

async function verifySurvivingArchiveRestoreEquivalentAsync({
  archiveFdPath,
  archiveFd = null,
  receiptSource,
  fs = defaultFs,
  signal = null,
  deadlineMs,
  nowFn = Date.now,
  limits = DEFAULT_LIMITS,
  maxRows = DEFAULT_MAX_DLA_ROWS,
  maxPages = DEFAULT_MAX_DLA_PAGES,
  maxSpecBytes = MAX_SPEC_BYTES,
  authorityEnabled = true,
  installationTimezone = 'Etc/UTC',
  spawnImpl = defaultSpawn,
  runChildFn = opts => runBoundedVerificationChild({ ...opts, spawnImpl })
}) {
  checkSignal(signal);
  if (isEncryptedArchiveReceipt(receiptSource)) {
    throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
  }
  const effectiveDeadlineMs = Number.isFinite(deadlineMs) ? deadlineMs : nowFn() + 10 * 60 * 1000;
  let ownedFd = null;
  try {
    let fd;
    if (Number.isSafeInteger(archiveFd)) {
      fd = archiveFd;
    } else {
      try {
        fd = ownedFd = fs.openSync(archiveFdPath, fs.constants.O_RDONLY | fs.constants.O_CLOEXEC);
      } catch (_) {
        throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
      }
    }
    return await runChildFn({
      archiveFd: fd,
      spec: {
        limits,
        maxRows,
        maxBytes: limits.maxTotalBytes * 2,
        maxPages,
        maxSpecBytes,
        authorityEnabled,
        installationTimezone
      },
      maxSpecBytes,
      signal,
      deadlineMs: effectiveDeadlineMs,
      nowFn
    });
  } finally {
    if (ownedFd !== null) {
      try { fs.closeSync(ownedFd); } catch (_) { /* best effort */ }
    }
  }
}

module.exports = Object.freeze({
  isEncryptedArchiveReceipt,
  runBoundedVerificationChild,
  runManifestRegistryAndCareValidation,
  runDlaValidation,
  runArchiveHeavyValidation,
  verifySurvivingArchiveRestoreEquivalentAsync
});
