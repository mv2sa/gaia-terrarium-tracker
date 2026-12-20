'use strict';

const defaultFs = require('node:fs');
const defaultPath = require('node:path');
const defaultCrypto = require('node:crypto');
const { openDestinationRoot } = require('./backup-destination-config');
const { acquireDestinationSharedFenceAsync } = require('./backup-retention-fences');
const { assessFutureAllocations } = require('./backup-capacity-preflight');
const { MAX_BACKUP_UPLOAD_BYTES, exactRecord, validUuid, validSha256, validBytes,
  destinationJournalIdentity, riskCondition, isoInstant, safeCapacity, deliveryError } = require('./backup-destination-contract');
const { MAX_RECEIPT_BYTES, identityFromStat, sameState, writeAll, syncAndClose, readOwnedFile,
  inspectOwnedLeaf, publishHardLink, removeOwnedLink, syncDirectory, publicationError, mapFsError } = require('./backup-destination-publication');

function scheduledFileNames(attemptId) {
  if (!validUuid(attemptId)) throw publicationError('BACKUP_DELIVERY_INVALID_INPUT');
  const base = `scheduled-backup-${attemptId}`;
  return Object.freeze({ archive: `${base}.zip`, archiveTemp: `${base}.tmp`,
    receipt: `${base}.receipt.json`, receiptTemp: `${base}.receipt.tmp` });
}

function scheduledReceiptDocument({ cycleId, attemptId, scheduleDay, destination, configRevision,
  destinationIdentity, sourceSha256, sourceBytes, categories, generatedAt, sensorSnapshotTime = null,
  riskCondition: risk, verifiedAt }) {
  return { version: 1, kind: 'scheduled_backup_app_archive', cycle_id: cycleId, attempt_id: attemptId,
    schedule_day: scheduleDay, source: { sha256: sourceSha256, bytes: sourceBytes, archive_version: 2,
      encryption: 'plain', capture_mode: 'full-selective-v2-dla', categories: [...categories],
      generated_at: generatedAt, sensor_authority_snapshot_time: sensorSnapshotTime },
    destination: { id: destination.id, kind: destination.kind, config_revision: configRevision,
      root_identity: { dev: String(destinationIdentity.dev), ino: String(destinationIdentity.ino),
        uid: String(destinationIdentity.uid), mode: destinationIdentity.mode },
      mount_fingerprint: destinationIdentity.mountFingerprint || null, risk_condition: risk, independence: 'unverified' },
    verification: { outcome: 'verified', verified_at: verifiedAt } };
}

function sameReceiptValue(actual, expected) {
  if (Array.isArray(expected)) return JSON.stringify(actual) === JSON.stringify(expected);
  if (expected !== null && typeof expected === 'object') {
    return exactRecord(actual, Object.keys(expected)) &&
      Object.keys(expected).every(key => sameReceiptValue(actual[key], expected[key]));
  }
  return actual === expected;
}

function validateScheduledReceiptBytes(bytes, expected) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_RECEIPT_BYTES) return null;
  let parsed;
  try { parsed = JSON.parse(bytes.toString('utf8')); } catch (_) { return null; }
  if (!exactRecord(parsed, ['version', 'kind', 'cycle_id', 'attempt_id', 'schedule_day', 'source', 'destination', 'verification']) ||
      !exactRecord(parsed.source, ['sha256', 'bytes', 'archive_version', 'encryption', 'capture_mode',
        'categories', 'generated_at', 'sensor_authority_snapshot_time']) ||
      !exactRecord(parsed.destination, ['id', 'kind', 'config_revision', 'root_identity', 'mount_fingerprint',
        'risk_condition', 'independence']) ||
      !exactRecord(parsed.destination.root_identity, ['dev', 'ino', 'uid', 'mode']) ||
      !exactRecord(parsed.verification, ['outcome', 'verified_at']) ||
      typeof parsed.verification.verified_at !== 'string' ||
      isoInstant(parsed.verification.verified_at) !== parsed.verification.verified_at ||
      `${JSON.stringify(parsed)}\n` !== bytes.toString('utf8')) return null;
  const canonical = scheduledReceiptDocument({ ...expected, verifiedAt: parsed.verification.verified_at });
  if (!sameReceiptValue(parsed, canonical)) return null;
  return Object.freeze({ version: 1, attempt_id: expected.attemptId, cycle_id: expected.cycleId,
    sha256: expected.sourceSha256, bytes: expected.sourceBytes, verified_at: parsed.verification.verified_at });
}

function validateOptions(o) {
  if (!validUuid(o.cycleId) || !validUuid(o.attemptId) || typeof o.scheduleDay !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(o.scheduleDay) || !validSha256(o.configRevision) ||
      !validSha256(o.sourceSha256) || !validBytes(o.sourceBytes) || !Array.isArray(o.categories) ||
      !o.categories.length || isoInstant(o.generatedAt) !== o.generatedAt ||
      (o.sensorSnapshotTime !== null && isoInstant(o.sensorSnapshotTime) !== o.sensorSnapshotTime) ||
      typeof o.sourcePath !== 'string' || !o.sourcePath.length) throw deliveryError('BACKUP_DELIVERY_INVALID_INPUT', 400);
}

function checkActive(o) {
  if (o.signal?.aborted) throw deliveryError('BACKUP_DELIVERY_CANCELLED', 409);
  if (Number.isSafeInteger(o.deadlineMs) && o.nowFn() >= o.deadlineMs) {
    throw Object.assign(new Error('Scheduled app backup phase exceeded timeout.'), { code: 'BACKUP_SCHEDULE_APP_TIMEOUT', status: 504 });
  }
  o.checkFence();
}

function nextTurn() {
  return new Promise(resolve => setImmediate(resolve));
}

function createTemp(ctx, leaf) {
  const { fs, session, uid } = ctx;
  const target = `/proc/self/fd/${session.fd}/${leaf}`;
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL |
    fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC;
  const fd = fs.openSync(target, flags, 0o600);
  try {
    const stat = fs.fstatSync(fd);
    const identity = identityFromStat(stat);
    if (!stat.isFile() || identity.uid !== uid || identity.mode !== 0o600 || identity.nlink !== 1 ||
        identity.size !== 0 || !sameState(identity, identityFromStat(fs.lstatSync(target)))) {
      throw publicationError('BACKUP_DELIVERY_COMPLETION_UNCERTAIN', true);
    }
    return { fd, identity };
  } catch (error) {
    try { fs.closeSync(fd); } catch (_) { throw publicationError('BACKUP_DELIVERY_CLOSE_UNCERTAIN', true); }
    throw mapFsError(error, true);
  }
}

function readOwned(ctx, leaf, identity, links, maxBytes, includeBytes = false) {
  return readOwnedFile({ fs: ctx.fs, rootFd: ctx.session.fd, uid: ctx.uid, crypto: ctx.crypto,
    leaf, expectedIdentity: identity, expectedLinks: links, maxBytes, includeBytes });
}

async function readOwnedArchiveAsync(ctx, leaf, expectedIdentity, expectedLinks, maxBytes, o) {
  const { fs, crypto, session, uid } = ctx;
  const target = `/proc/self/fd/${session.fd}/${leaf}`;
  const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_CLOEXEC | fs.constants.O_NONBLOCK;
  let fd;
  try {
    fd = fs.openSync(target, flags);
    const initialStat = fs.fstatSync(fd);
    const initial = identityFromStat(initialStat);
    const pathIdentity = identityFromStat(fs.lstatSync(target));
    if (!initialStat.isFile() || initial.uid !== uid || initial.mode !== 0o600 ||
        !expectedLinks.includes(initial.nlink) || initial.size > maxBytes ||
        !sameState(initial, pathIdentity) || initial.dev !== expectedIdentity.dev ||
        initial.ino !== expectedIdentity.ino || initial.size !== expectedIdentity.size) {
      throw publicationError('BACKUP_DELIVERY_OWNERSHIP_UNCERTAIN', true);
    }
    const chunk = Buffer.alloc(256 * 1024);
    const hash = crypto.createHash('sha256');
    let count = 0;
    while (count < initial.size) {
      checkActive(o);
      const length = Math.min(chunk.length, initial.size - count);
      const read = fs.readSync(fd, chunk, 0, length, count);
      if (!Number.isSafeInteger(read) || read <= 0 || read > length) {
        throw publicationError('BACKUP_DELIVERY_READBACK_UNCERTAIN', true);
      }
      hash.update(chunk.subarray(0, read));
      count += read;
      if (count < initial.size) await nextTurn();
    }
    const digest = hash.digest('hex');
    const final = identityFromStat(fs.fstatSync(fd));
    const finalPath = identityFromStat(fs.lstatSync(target));
    if (!sameState(initial, final) || !sameState(initial, finalPath)) {
      throw publicationError('BACKUP_DELIVERY_OWNERSHIP_UNCERTAIN', true);
    }
    const closing = fd; fd = undefined;
    try { fs.closeSync(closing); } catch (_) { throw publicationError('BACKUP_DELIVERY_CLOSE_UNCERTAIN', true); }
    return Object.freeze({ identity: final, bytes: count, sha256: digest });
  } finally {
    if (fd !== undefined) {
      const closing = fd; fd = undefined;
      try { fs.closeSync(closing); } catch (_) { throw publicationError('BACKUP_DELIVERY_CLOSE_UNCERTAIN', true); }
    }
  }
}

async function linkAndVerifyArchive(ctx, temp, final, identity, maxBytes, o) {
  const result = publishHardLink({ fs: ctx.fs, rootFd: ctx.session.fd, uid: ctx.uid,
    sourceLeaf: temp, finalLeaf: final, expectedIdentity: identity });
  if (!result.published) throw publicationError('BACKUP_DELIVERY_CONFLICT', true);
  return o.readArchiveFn(ctx, final, identity, [2], maxBytes, o);
}

function linkAndVerifyReceipt(ctx, temp, final, identity) {
  const result = publishHardLink({ fs: ctx.fs, rootFd: ctx.session.fd, uid: ctx.uid,
    sourceLeaf: temp, finalLeaf: final, expectedIdentity: identity });
  if (!result.published) throw publicationError('BACKUP_DELIVERY_CONFLICT', true);
  return readOwned(ctx, final, identity, [2], MAX_RECEIPT_BYTES, true);
}

function finishLink(ctx, temp, final, identity, maxBytes) {
  removeOwnedLink({ fs: ctx.fs, rootFd: ctx.session.fd, leaf: temp, expectedIdentity: identity,
    uid: ctx.uid, allowedLinks: [2] });
  syncDirectory({ fs: ctx.fs, rootFd: ctx.session.fd });
  const found = inspectOwnedLeaf({ fs: ctx.fs, rootFd: ctx.session.fd, leaf: final,
    expectedIdentity: identity, uid: ctx.uid, allowedLinks: [1], maxBytes });
  if (!found.present || !found.owned) throw publicationError('BACKUP_DELIVERY_OWNERSHIP_UNCERTAIN', true);
  return found.identity;
}

async function copySource(ctx, sourceFd, writerFd, o) {
  const hash = ctx.crypto.createHash('sha256');
  const buffer = Buffer.alloc(1024 * 1024);
  let copied = 0;
  while (copied < o.sourceBytes) {
    checkActive(o);
    const count = ctx.fs.readSync(sourceFd, buffer, 0, Math.min(buffer.length, o.sourceBytes - copied), copied);
    if (!Number.isSafeInteger(count) || count <= 0 || count > o.sourceBytes - copied) {
      throw deliveryError('BACKUP_DELIVERY_SOURCE_MISMATCH', 409);
    }
    const chunk = buffer.subarray(0, count);
    hash.update(chunk);
    writeAll({ fs: ctx.fs, fd: writerFd, bytes: chunk });
    copied += count;
    if (copied < o.sourceBytes) await nextTurn();
  }
  if (copied !== o.sourceBytes || hash.digest('hex') !== o.sourceSha256) {
    throw deliveryError('BACKUP_DELIVERY_SOURCE_MISMATCH', 409);
  }
}

function verifyArchive(read, o) {
  if (read.bytes !== o.sourceBytes || read.sha256 !== o.sourceSha256) {
    throw deliveryError('BACKUP_DELIVERY_READBACK_UNCERTAIN', 503, true);
  }
}

async function publishReceipt(ctx, names, receiptExpected, o) {
  const receiptBytes = Buffer.from(`${JSON.stringify(scheduledReceiptDocument(receiptExpected))}\n`);
  if (receiptBytes.length > MAX_RECEIPT_BYTES) throw publicationError('BACKUP_DELIVERY_FILESYSTEM_UNSUPPORTED', true);
  let receiptFd;
  try {
    const receipt = createTemp(ctx, names.receiptTemp);
    receiptFd = receipt.fd;
    writeAll({ fs: o.fs, fd: receiptFd, bytes: receiptBytes });
    const closingReceipt = receiptFd; receiptFd = undefined;
    syncAndClose({ fs: o.fs, fd: closingReceipt });
    const receiptTempIdentity = { ...receipt.identity, size: receiptBytes.length };
    await nextTurn();
    checkActive(o);
    const receiptRead = readOwned(ctx, names.receiptTemp, receiptTempIdentity, [1], MAX_RECEIPT_BYTES, true);
    if (!validateScheduledReceiptBytes(receiptRead.content, receiptExpected)) {
      throw publicationError('BACKUP_DELIVERY_READBACK_UNCERTAIN', true);
    }
    checkActive(o);
    ctx.session.assertPlacement();
    const publishedReceipt = linkAndVerifyReceipt(ctx, names.receiptTemp, names.receipt, receiptRead.identity);
    if (!validateScheduledReceiptBytes(publishedReceipt.content, receiptExpected)) {
      throw publicationError('BACKUP_DELIVERY_READBACK_UNCERTAIN', true);
    }
    const receiptIdentity = finishLink(ctx, names.receiptTemp, names.receipt, receiptRead.identity, MAX_RECEIPT_BYTES);
    ctx.session.assertPlacement();
    checkActive(o);
    o.recordCoverage?.(receiptBytes);
    return receiptIdentity;
  } finally {
    if (receiptFd !== undefined) {
      try { o.fs.closeSync(receiptFd); } catch (_) { throw publicationError('BACKUP_DELIVERY_CLOSE_UNCERTAIN', true); }
    }
  }
}

async function publishScheduledAppArchive(options) {
  const o = { sensorSnapshotTime: null, onIntent: () => {}, checkFence: () => {}, signal: null, deadlineMs: null,
    fs: defaultFs, path: defaultPath, crypto: defaultCrypto, nowFn: Date.now,
    effectiveUid: () => process.getuid(), readArchiveFn: readOwnedArchiveAsync, ...options };
  validateOptions(o);
  const names = scheduledFileNames(o.attemptId);
  let session, sourceFd, writerFd, tempIdentity, publicationPossible = false, writerCloseUncertain = false;
  try {
    session = openDestinationRoot({ destination: o.destination, fs: o.fs, path: o.path,
      effectiveUid: o.effectiveUid, readMountInfo: o.readMountInfo });
    session.assertPlacement();
    const fenceFn = typeof o.acquireSharedFenceFn === 'function'
      ? o.acquireSharedFenceFn : acquireDestinationSharedFenceAsync;
    await fenceFn({ fd: session.fd, spawn: o.spawn, spawnSync: o.spawnSync });
    session.assertPlacement();
    const uid = o.effectiveUid();
    const ctx = { fs: o.fs, crypto: o.crypto, session, uid };
    try {
      sourceFd = o.fs.openSync(o.sourcePath, o.fs.constants.O_RDONLY | o.fs.constants.O_NOFOLLOW | o.fs.constants.O_CLOEXEC);
    } catch (_) { throw deliveryError('BACKUP_DELIVERY_SOURCE_UNAVAILABLE', 409); }
    const stat = o.fs.fstatSync(sourceFd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== uid || stat.size !== o.sourceBytes) {
      throw deliveryError('BACKUP_DELIVERY_SOURCE_UNAVAILABLE', 409);
    }
    const destinationIdentity = destinationJournalIdentity({ ...o.destination, identity: session.identity }, o.crypto);
    const risk = riskCondition(stat, destinationIdentity);
    const capacity = safeCapacity(assessFutureAllocations([{ id: 'backup-schedule-delivery',
      targetPath: o.destination.root, phases: { copy: { kind: 'exact', bytes: o.sourceBytes },
        receipt: { kind: 'estimate', bytes: MAX_RECEIPT_BYTES } } }],
    { fs: o.fs, path: o.path, clock: () => new Date(o.nowFn()).toISOString(), effectiveUid: o.effectiveUid }));
    if (capacity.status === 'insufficient') throw deliveryError('BACKUP_DELIVERY_CAPACITY_INSUFFICIENT', 507);
    checkActive(o);
    o.onIntent({ phase: 'temp-create-intent', archiveLeaf: names.archive, archiveTempLeaf: names.archiveTemp });
    const temp = createTemp(ctx, names.archiveTemp);
    writerFd = temp.fd; tempIdentity = temp.identity;
    o.onIntent({ phase: 'temp-owned', tempIdentity });
    await copySource(ctx, sourceFd, writerFd, o);
    const closingWriter = writerFd; writerFd = undefined;
    try { syncAndClose({ fs: o.fs, fd: closingWriter }); }
    catch (closeErr) {
      if (closeErr?.code === 'BACKUP_DELIVERY_CLOSE_UNCERTAIN') writerCloseUncertain = true;
      throw closeErr;
    }
    tempIdentity = { ...tempIdentity, size: o.sourceBytes };
    await nextTurn();
    checkActive(o);
    const read = await o.readArchiveFn(ctx, names.archiveTemp, tempIdentity, [1], MAX_BACKUP_UPLOAD_BYTES, o);
    verifyArchive(read, o);
    await nextTurn();
    checkActive(o); session.assertPlacement();
    o.onIntent({ phase: 'publication-intent', tempIdentity: read.identity });
    publicationPossible = true;
    const published = await linkAndVerifyArchive(ctx, names.archiveTemp, names.archive, read.identity, MAX_BACKUP_UPLOAD_BYTES, o);
    verifyArchive(published, o);
    const publishedIdentity = finishLink(ctx, names.archiveTemp, names.archive, read.identity, MAX_BACKUP_UPLOAD_BYTES);
    const verifiedAt = new Date(o.nowFn()).toISOString();
    const receiptExpected = { ...o, destinationIdentity, riskCondition: risk, verifiedAt };
    const receiptIdentity = await publishReceipt(ctx, names, receiptExpected, o);
    return Object.freeze({ attemptId: o.attemptId, cycleId: o.cycleId, scheduleDay: o.scheduleDay,
      destinationId: o.destination.id, destinationKind: o.destination.kind, configRevision: o.configRevision,
      archiveLeaf: names.archive, receiptLeaf: names.receipt, sha256: o.sourceSha256, bytes: o.sourceBytes,
      encryption: 'plain', riskCondition: risk, independence: 'unverified', capacity, verifiedAt,
      publishedIdentity, receiptIdentity });
  } catch (error) {
    if (writerFd !== undefined) {
      const closingWriter = writerFd; writerFd = undefined;
      try { o.fs.closeSync(closingWriter); }
      catch (_) { throw publicationError('BACKUP_DELIVERY_CLOSE_UNCERTAIN', true); }
    }
    if (!publicationPossible && !writerCloseUncertain && tempIdentity && session) {
      try {
        removeOwnedLink({ fs: o.fs, rootFd: session.fd, leaf: names.archiveTemp,
          expectedIdentity: tempIdentity, uid: o.effectiveUid(), allowedLinks: [1] });
        syncDirectory({ fs: o.fs, rootFd: session.fd });
      } catch (cleanupError) { throw mapFsError(cleanupError, true); }
    }
    if (publicationPossible) {
      const code = error?.code;
      if (['BACKUP_DELIVERY_READBACK_UNCERTAIN', 'BACKUP_DELIVERY_OWNERSHIP_UNCERTAIN',
        'BACKUP_DELIVERY_CONFLICT', 'BACKUP_DELIVERY_FILESYSTEM_UNSUPPORTED',
        'BACKUP_DELIVERY_CLOSE_UNCERTAIN'].includes(code)) throw mapFsError(error, true);
      // Once the final archive hardlink may have landed, timeout/cancellation/fence MUST NOT
      // downgrade into a retryable error; always surface completion uncertainty for latching.
      throw publicationError('BACKUP_DELIVERY_COMPLETION_UNCERTAIN', true);
    }
    if (typeof error?.code === 'string' && error.code.startsWith('BACKUP_SCHEDULE_')) throw error;
    throw mapFsError(error, writerCloseUncertain);
  } finally {
    let closeFailed = false;
    for (const fd of [sourceFd, writerFd]) {
      if (fd !== undefined) {
        try { o.fs.closeSync(fd); } catch (_) { closeFailed = true; }
      }
    }
    if (session) {
      try { session.close(); } catch (_) { closeFailed = true; }
    }
    if (closeFailed) throw publicationError('BACKUP_DELIVERY_CLOSE_UNCERTAIN', true);
  }
}

module.exports = Object.freeze({ scheduledFileNames, scheduledReceiptDocument,
  validateScheduledReceiptBytes, publishScheduledAppArchive });
