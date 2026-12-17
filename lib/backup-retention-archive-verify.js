'use strict';

const defaultFs = require('node:fs');
const defaultPath = require('node:path');
const defaultCrypto = require('node:crypto');
const { spawn: defaultSpawn } = require('node:child_process');
const { iterateZipEntries } = require('./archive-helper');
const {
  parseSelectiveManifestBytes,
  validateSelectiveManifest,
  MAX_TOTAL_ENTRIES,
  MAX_FILE_BYTES,
  MAX_TOTAL_BYTES
} = require('./backup-manifest-v2-validation');
const {
  validateRestoreTerrariumIds,
  assertRestoreManifestPathAllowed
} = require('./restore-preview');
const { readSelectiveArchivedRegistry } = require('./restore-selective-registry');
const { residentCareTerrarium } = require('./resident-care-backup');
const { validateAuthorityScope } = require('./backup-sensor-authority-restore');
const { validateDlaManifest, manifestBytes } = require('./sensor-authority-dla/archive-manifest');
const { COMPANION_PATH, MANIFEST_PATH } = require('./sensor-authority-dla/archive-contract');
const { createProofBudget, createYieldController } = require('./backup-sensor-retention-proof');
const { retentionError } = require('./backup-retention-preview');
const {
  DEFAULT_MAX_DLA_ROWS,
  DEFAULT_MAX_DLA_PAGES,
  runBaselineValidationFromArchive,
  runCareValidationFromArchive,
  runDlaValidation,
  runArchiveHeavyValidation
} = require('./backup-retention-verify-worker');

const WORKER_SCRIPT_PATH = defaultPath.join(__dirname, 'backup-retention-verify-worker.js');
const MAX_CHILD_STDOUT_BYTES = 16 * 1024;
const BASELINE_JOURNAL_SEGMENT_RE = /^(?:enclosure_baseline\.json)\.(?:lifecycle-(?:journals|replays)|restore-repair-journals)$/i;
const BASELINE_JSON_PATH_RE = /^notes\/([^/]+)\/enclosure_baseline\.json$/;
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
  spawnImpl = defaultSpawn
}) {
  checkSignal(signal);
  if (Number.isFinite(deadlineMs) && nowFn() >= deadlineMs) {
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
      child.stdin.end(JSON.stringify(spec));
    } catch (_) {
      abortChild();
    }
  });
}

async function consumeEntryStream({ readStream, maxBytes, capture, crypto, budget, yieldCtrl, signal }) {
  const hash = crypto.createHash('sha256');
  const chunks = capture ? [] : null;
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
    if (chunks) chunks.push(chunk);
    await yieldCtrl.step(budget);
  }
  return {
    size,
    sha256: hash.digest('hex'),
    buffer: chunks ? Buffer.concat(chunks, size) : null
  };
}

function shouldCaptureMetadataBuffer(name) {
  return name === 'backup-manifest.json' ||
    name === MANIFEST_PATH ||
    name === 'notes/terrariums.json';
}

async function scanArchiveEntries({ archiveSource, limits, crypto, budget, yieldCtrl, signal }) {
  const entryNames = [];
  const seenNames = new Set();
  const entryDigests = new Map();
  const controlBuffers = new Map();
  const authorityEntries = [];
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
      seenNames.add(entry.name);
      entryNames.push(entry.name);
      const capture = shouldCaptureMetadataBuffer(entry.name);
      const streamed = await consumeEntryStream({
        readStream: await entry.openReadStream(),
        maxBytes: limits.maxEntryBytes,
        capture,
        crypto,
        budget,
        yieldCtrl,
        signal
      });
      entryDigests.set(entry.name, { size: streamed.size, sha256: streamed.sha256 });
      if (capture) controlBuffers.set(entry.name, streamed.buffer);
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
  return { entryNames, entryDigests, controlBuffers, authorityEntries };
}

function collectCareValidationPlan(manifestFiles, entryDigests) {
  const careEntries = [];
  const baselinePaths = {};
  for (const name of entryDigests.keys()) {
    const match = BASELINE_JSON_PATH_RE.exec(name);
    if (match) baselinePaths[match[1]] = name;
  }
  for (const file of manifestFiles) {
    const careId = residentCareTerrarium(file.path);
    if (!careId) continue;
    const digest = entryDigests.get(file.path);
    if (!digest) continue;
    if (file.path.endsWith('/resident-weight-preferences.json')) {
      careEntries.push({ kind: 'weight_pref', terrariumId: careId, path: file.path });
    } else if (file.path.endsWith('/resident-length-preferences.json')) {
      careEntries.push({ kind: 'length_pref', terrariumId: careId, path: file.path });
    } else if (file.path.endsWith('/resident-weights.jsonl') && digest.size > 0) {
      careEntries.push({ kind: 'weight_ledger', terrariumId: careId, path: file.path });
    } else if (file.path.endsWith('/resident-lengths.jsonl') && digest.size > 0) {
      careEntries.push({ kind: 'length_ledger', terrariumId: careId, path: file.path });
    }
  }
  return { careEntries, baselinePaths };
}

async function validateManifestRegistryAndBaselines({
  archiveSource, entryNames, entryDigests, controlBuffers, limits, signal
}) {
  checkSignal(signal);
  const outerManifestBuf = controlBuffers.get('backup-manifest.json');
  if (!outerManifestBuf) {
    throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
  }
  let manifest;
  try {
    manifest = parseSelectiveManifestBytes(outerManifestBuf);
  } catch (_) {
    throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
  }
  const sensorAuthCat = Array.isArray(manifest?.categories)
    ? manifest.categories.find(c => c?.id === 'sensor_authority') : null;
  const sensorAuthorityArchiveEnabled = manifest?.sensor_authority !== null ||
    Boolean(sensorAuthCat && (sensorAuthCat.status !== 'unavailable' || sensorAuthCat.reason !== undefined));
  const validated = validateSelectiveManifest(manifest, entryNames, outerManifestBuf.length, {
    sensorAuthorityArchiveEnabled
  });
  if (!validated.valid) {
    throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
  }
  const val = validated.value;
  try {
    validateRestoreTerrariumIds(val);
    for (const file of val.files) {
      checkSignal(signal);
      assertRestoreManifestPathAllowed(file.path, val);
      const actual = entryDigests.get(file.path);
      if (!actual || actual.size !== file.size || actual.sha256 !== file.sha256) {
        throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
      }
    }
    const includesCore = Array.isArray(val.selection?.categories) && val.selection.categories.includes('core');
    if (includesCore || val.files.some(f => f.path === 'notes/terrariums.json')) {
      await readSelectiveArchivedRegistry(archiveSource, val, { limits });
    }
  } catch (error) {
    if (error?.code?.startsWith('BACKUP_RETENTION_')) throw error;
    throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
  }
  return val;
}

function prepareDlaVerificationSpec({ manifest, controlBuffers, entryDigests, authorityEntries, limits }) {
  if (manifest.sensor_authority === null || manifest.sensor_authority === undefined) return null;
  try {
    validateAuthorityScope(manifest);
    const dlaManifest = manifest.sensor_authority;
    const innerManifestBuf = controlBuffers.get(MANIFEST_PATH);
    if (!innerManifestBuf || !innerManifestBuf.equals(manifestBytes(dlaManifest))) {
      throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
    }
    validateDlaManifest(dlaManifest, { limits, entries: authorityEntries });
    if (!entryDigests.has(COMPANION_PATH)) {
      throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
    }
    return { dlaManifest, companionPath: COMPANION_PATH };
  } catch (error) {
    if (error?.code?.startsWith('BACKUP_RETENTION_')) throw error;
    throw retentionError('BACKUP_RETENTION_SURVIVING_ARCHIVE_CORRUPT', 409);
  }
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
  const scanned = await scanArchiveEntries({ archiveSource: archiveFdPath, limits, crypto, budget, yieldCtrl, signal });
  const manifest = await validateManifestRegistryAndBaselines({
    archiveSource: archiveFdPath,
    entryNames: scanned.entryNames,
    entryDigests: scanned.entryDigests,
    controlBuffers: scanned.controlBuffers,
    limits,
    signal
  });
  const carePlan = collectCareValidationPlan(manifest.files, scanned.entryDigests);
  const dlaSpec = prepareDlaVerificationSpec({
    manifest,
    controlBuffers: scanned.controlBuffers,
    entryDigests: scanned.entryDigests,
    authorityEntries: scanned.authorityEntries,
    limits
  });

  const hasBaselines = Object.keys(carePlan.baselinePaths).length > 0;
  if (hasBaselines || carePlan.careEntries.length > 0 || dlaSpec !== null) {
    let ownedFd = null;
    try {
      const fd = Number.isSafeInteger(archiveFd)
        ? archiveFd
        : (ownedFd = fs.openSync(archiveFdPath, fs.constants.O_RDONLY | fs.constants.O_CLOEXEC));
      await runChildFn({
        archiveFd: fd,
        spec: {
          careEntries: carePlan.careEntries,
          baselinePaths: carePlan.baselinePaths,
          dlaManifest: dlaSpec ? dlaSpec.dlaManifest : null,
          companionPath: dlaSpec ? dlaSpec.companionPath : null,
          limits,
          maxRows,
          maxBytes: limits.maxTotalBytes * 2,
          maxPages
        },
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
  return { verified: true, manifest_version: manifest.version, files_verified: manifest.files.length };
}

module.exports = Object.freeze({
  isEncryptedArchiveReceipt,
  runBoundedVerificationChild,
  runBaselineValidationFromArchive,
  runCareValidationFromArchive,
  runDlaValidation,
  runArchiveHeavyValidation,
  verifySurvivingArchiveRestoreEquivalentAsync
});
