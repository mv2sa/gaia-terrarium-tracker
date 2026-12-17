'use strict';

const defaultFs = require('node:fs');
const defaultPath = require('node:path');
const defaultCrypto = require('node:crypto');
const { spawn: defaultSpawn } = require('node:child_process');
const { iterateZipEntries } = require('./archive-helper');
const {
  MAX_TOTAL_ENTRIES,
  MAX_FILE_BYTES,
  MAX_TOTAL_BYTES
} = require('./backup-manifest-v2-validation');
const { createProofBudget, createYieldController } = require('./backup-sensor-retention-proof');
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
const BASELINE_JOURNAL_SEGMENT_RE = /^(?:enclosure_baseline\.json)\.(?:lifecycle-(?:journals|replays)|restore-repair-journals)$/i;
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

function hasForbiddenJournalSegment(name) {
  return typeof name === 'string' && name.split('/').some(part => BASELINE_JOURNAL_SEGMENT_RE.test(part));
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
    const abortChild = () => {
      killChild();
      settle(retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503));
    };
    const onAbort = () => abortChild();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(abortChild, remainingMs);
    if (typeof timer.unref === 'function') timer.unref();

    const chunks = [];
    let outSize = 0;
    child.stdout.on('data', chunk => {
      outSize += chunk.length;
      if (outSize > MAX_CHILD_STDOUT_BYTES) {
        abortChild();
        return;
      }
      chunks.push(chunk);
    });
    child.stdin.on('error', () => { /* child may exit early on SIGKILL or budget rejection */ });
    child.once('error', () => {
      killChild();
      settle(retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503));
    });
    child.once('close', (code, termSignal) => {
      if (settled) return;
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
      if (parsed?.ok === false && parsed.code !== 'INVENTORY_BUDGET_EXCEEDED') {
        return settle(retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409));
      }
      return settle(retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503));
    });
    try {
      child.stdin.end(specPayload);
    } catch (_) {
      abortChild();
    }
  });
}

async function consumeEntryStream({ readStream, maxBytes, crypto, budget, yieldCtrl, signal }) {
  const hash = crypto.createHash('sha256');
  let size = 0;
  for await (const chunk of readStream) {
    checkSignal(signal);
    size += chunk.length;
    if (size > maxBytes) {
      readStream.destroy();
      throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
    }
    if (budget) budget.bytes += chunk.length;
    hash.update(chunk);
    await yieldCtrl.step(budget);
  }
  return { size, sha256: hash.digest('hex') };
}

async function scanArchiveEntries({ archiveSource, limits, crypto, budget, yieldCtrl, signal,
  maxSpecBytes = MAX_SPEC_BYTES }) {
  const entryNames = [];
  const seenNames = new Set();
  const entryDigests = Object.create(null);
  const authorityEntries = [];
  let specMetadataBytes = 1024;
  try {
    for await (const entry of iterateZipEntries(archiveSource, { limits, rejectSymlinks: true })) {
      checkSignal(signal);
      if (budget) budget.entries++;
      await yieldCtrl.step(budget);
      if (entry.isEncrypted) {
        throw retentionError('BACKUP_RETENTION_SCOPE_FAIL_CLOSED', 409);
      }
      if (entry.isDirectory || seenNames.has(entry.name) || hasForbiddenJournalSegment(entry.name)) {
        throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
      }
      const quotedNameBytes = Buffer.byteLength(JSON.stringify(entry.name), 'utf8');
      specMetadataBytes += (quotedNameBytes + 1) + (quotedNameBytes + 96) +
        (entry.name.startsWith('sensor-authority/') ? (quotedNameBytes + 112) : 0);
      if (specMetadataBytes > maxSpecBytes) {
        throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
      }
      seenNames.add(entry.name);
      entryNames.push(entry.name);
      const streamed = await consumeEntryStream({
        readStream: await entry.openReadStream(),
        maxBytes: limits.maxEntryBytes,
        crypto,
        budget,
        yieldCtrl,
        signal
      });
      entryDigests[entry.name] = { size: streamed.size, sha256: streamed.sha256 };
      if (entry.name.startsWith('sensor-authority/')) {
        authorityEntries.push({ path: entry.name, size: streamed.size, sha256: streamed.sha256 });
      }
    }
  } catch (error) {
    if (error?.code === 'INVENTORY_BUDGET_EXCEEDED') {
      throw retentionError('BACKUP_RETENTION_APPLY_UNAVAILABLE', 503);
    }
    if (error?.code?.startsWith('BACKUP_RETENTION_')) throw error;
    throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
  }
  if (!Object.hasOwn(entryDigests, 'backup-manifest.json')) {
    throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
  }
  return { entryNames, entryDigests, authorityEntries };
}

async function verifySurvivingArchiveRestoreEquivalentAsync({
  archiveFdPath,
  archiveFd = null,
  receiptSource,
  fs = defaultFs,
  crypto = defaultCrypto,
  signal = null,
  deadlineMs,
  nowFn = Date.now,
  yieldFn,
  yieldEvery,
  yieldSliceMs,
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
  const budget = createProofBudget({
    maxEntries: limits.maxEntries * 4,
    maxArchives: 1,
    maxBytes: limits.maxTotalBytes * 2,
    maxRows,
    maxDurationMs: 10 * 60 * 1000,
    deadlineMs,
    nowFn
  });
  const yieldCtrl = createYieldController({
    ...(yieldFn ? { yieldFn } : {}),
    ...(yieldEvery !== undefined ? { yieldEvery } : {}),
    ...(yieldSliceMs !== undefined ? { yieldSliceMs } : {}),
    nowFn
  });
  const scanned = await scanArchiveEntries({
    archiveSource: archiveFdPath, limits, crypto, budget, yieldCtrl, signal, maxSpecBytes
  });

  let ownedFd = null;
  try {
    const fd = Number.isSafeInteger(archiveFd)
      ? archiveFd
      : (ownedFd = fs.openSync(archiveFdPath, fs.constants.O_RDONLY | fs.constants.O_CLOEXEC));
    return await runChildFn({
      archiveFd: fd,
      spec: {
        entryNames: scanned.entryNames,
        entryDigests: scanned.entryDigests,
        authorityEntries: scanned.authorityEntries,
        limits,
        maxRows,
        maxBytes: limits.maxTotalBytes * 2,
        maxPages,
        authorityEnabled,
        installationTimezone
      },
      maxSpecBytes,
      signal,
      deadlineMs: budget.deadlineMs,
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
