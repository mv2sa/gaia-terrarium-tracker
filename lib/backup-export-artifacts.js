'use strict';

const { manifestMembership } = require('./backup-archive-coverage');

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  assertExportStagingDirSafe,
  resolveExportStagingDir,
  sweepExportStagingDir,
  exportJobFilePaths
} = require('./backup-export-jobs');
const { createBackupManagedExportStaging, openPrivateStagingRoot, assertRootPlacement } =
  require('./backup-managed-export-staging');
const { createBackupDestinationJournal } = require('./backup-destination-journal');
const { sourceFamilyLeaves, inspectSourceFamily, verifyBoundPrivateReceipt } =
  require('./backup-destination-source-fences');

const { createBackupExportSourceRelease } = require('./backup-export-source-release');

const SHA256 = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const READ_FLAGS = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW |
  fs.constants.O_CLOEXEC | fs.constants.O_NONBLOCK;
const READ_CHUNK_BYTES = 128 * 1024;
const TERMINAL_ATTEMPTS = new Set(['verified', 'failed', 'cancelled']);
const ACTIVE_EXPORT_PHASES = new Set(['queued', 'scanning', 'hashing', 'archiving']);

function artifactError(code = 'BACKUP_DELIVERY_SOURCE_UNAVAILABLE') {
  return Object.assign(new Error('The settled portable backup is unavailable for delivery.'), { code });
}

function fileIdentity(stat) {
  return Object.freeze({ dev: stat.dev, ino: stat.ino, uid: stat.uid, mode: stat.mode & 0o7777,
    nlink: stat.nlink, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs });
}

function sameFileIdentity(left, right) {
  return Boolean(left && right && left.dev === right.dev && left.ino === right.ino &&
    left.uid === right.uid && left.mode === right.mode && left.nlink === right.nlink &&
    left.size === right.size && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs);
}

function validArtifactIdentity(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === 8 && ['dev', 'ino', 'uid', 'mode', 'nlink', 'size', 'mtimeMs', 'ctimeMs']
      .every(key => Object.hasOwn(value, key)) &&
    ['dev', 'ino', 'uid', 'mode', 'nlink', 'size'].every(key => Number.isSafeInteger(value[key]) && value[key] >= 0) &&
    value.ino > 0 && value.uid === process.getuid() && value.mode === 0o600 && value.nlink === 1 && value.size > 0 &&
    Number.isFinite(value.mtimeMs) && value.mtimeMs >= 0 && Number.isFinite(value.ctimeMs) && value.ctimeMs >= 0);
}

function hashBoundedDescriptor(fsImpl, fd, size) {
  const buffer = Buffer.alloc(READ_CHUNK_BYTES);
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  try {
    while (bytes < size) {
      const count = fsImpl.readSync(fd, buffer, 0, Math.min(buffer.length, size - bytes), bytes);
      if (!Number.isInteger(count) || count <= 0 || count > size - bytes) {
        throw artifactError('BACKUP_DELIVERY_SOURCE_UNCERTAIN');
      }
      hash.update(buffer.subarray(0, count));
      bytes += count;
    }
    return Object.freeze({ bytes, sha256: hash.digest('hex') });
  } finally { buffer.fill(0); }
}

function privateArchiveStat(stat) {
  return Boolean(stat?.isFile() && stat.uid === process.getuid() &&
    (stat.mode & 0o7777) === 0o600 && stat.nlink === 1 && Number.isSafeInteger(stat.size) && stat.size > 0);
}

function evidenceForJob(job) {
  const evidence = job?.exportArtifactEvidence;
  if (!evidence || evidence.archiveVersion !== 2 || evidence.archiveScope !== 'selective' ||
      !UUID.test(evidence.jobId || '') || !SHA256.test(evidence.sha256 || '') ||
      !Number.isSafeInteger(evidence.bytes) || evidence.bytes <= 0 ||
      !['plain', 'managed'].includes(evidence.kind) ||
      (evidence.kind === 'managed') !== Boolean(evidence.selection) || !validArtifactIdentity(evidence.identity)) return null;
  return evidence;
}

function sameManagedIdentity(left, right) {
  return Boolean(left && right && left.dev === right.dev && left.ino === right.ino &&
    left.uid === right.uid && left.mode === right.mode && left.nlink === right.nlink && left.size === right.size);
}

function sameRootIdentity(left, right) {
  return Boolean(left && right && left.dev === right.dev && left.ino === right.ino &&
    left.uid === right.uid && left.mode === right.mode);
}

function closeDescriptor(fsImpl, fd) {
  try { fsImpl.closeSync(fd); }
  catch (_) { throw artifactError('BACKUP_DELIVERY_SOURCE_UNCERTAIN'); }
}

function closeOwnedDescriptors(fsImpl, descriptors) {
  let uncertain = false;
  for (const owner of descriptors) {
    if (!owner || owner.fd === undefined) continue;
    const closing = owner.fd;
    owner.fd = undefined;
    try { closeDescriptor(fsImpl, closing); } catch (_) { uncertain = true; }
  }
  if (uncertain) throw artifactError('BACKUP_DELIVERY_SOURCE_UNCERTAIN');
}

function closeReaderDescriptor(fsImpl, owner, requestedFd) {
  if (owner.closePromise) return owner.closePromise;
  if (owner.fd === undefined || owner.fd !== requestedFd) return Promise.resolve(Object.freeze({ closed: false }));
  const fd = owner.fd;
  // Consume ownership before close: an error can leave this number open or already reused.
  owner.fd = undefined;
  owner.closePromise = new Promise(resolve => {
    let callbackUsed = false;
    const completeClose = error => {
      if (callbackUsed) return;
      callbackUsed = true;
      resolve(Object.freeze({ closed: !error }));
    };
    try { fsImpl.close(fd, completeClose); }
    catch (error) { completeClose(error); }
  });
  return owner.closePromise;
}

function createBackupExportArtifacts({ env = {}, notesDir, fs: fsImpl = fs, path: pathImpl = path,
  nowFn = Date.now, backupExportJobs = new Map(), managedExportStagingFactory = createBackupManagedExportStaging,
  destinationJournal = null, archiveCoverage = null } = {}) {
  if (typeof notesDir !== 'string' || typeof nowFn !== 'function' || !(backupExportJobs instanceof Map) ||
      typeof managedExportStagingFactory !== 'function') throw artifactError('BACKUP_EXPORT_STAGING_UNSAFE');
  const exportStagingDir = resolveExportStagingDir({ env, notesDir });
  assertExportStagingDirSafe(exportStagingDir, notesDir);
  const ttlValue = Number(env?.BACKUP_EXPORT_JOB_TTL_MS);
  const ttlMs = Number.isFinite(ttlValue) && ttlValue >= 0 ? ttlValue : 15 * 60 * 1000;
  const journal = destinationJournal || createBackupDestinationJournal({ stagingDir: exportStagingDir, fs: fsImpl, path: pathImpl, nowFn });
  if (!journal || ['loadBeforeCleanup', 'holdsSourceJob', 'status', 'bindStagingIdentity', 'getAttempt',
    'listPending', 'reconcileAttempt', 'sourceForConsumer']
    .some(method => typeof journal[method] !== 'function')) throw artifactError('BACKUP_EXPORT_STAGING_UNSAFE');
  journal.loadBeforeCleanup();
  const runtimeHolds = new Map();
  const memberships = new WeakMap();
  const runtimeSourceReleaseBarriers = new Set();
  const sourceReleaseApprovals = new Map(); // One entry per bounded journal attempt; approvals are process-local.
  let initialized = false;
  let blocked = false;

  function isSourcePreserved(jobId) {
    if (blocked || runtimeSourceReleaseBarriers.has(jobId)) return true;
    try {
      if (journal.holdsSourceJob(jobId) !== false) return true;
    } catch (_) { blocked = true; return true; }
    return (runtimeHolds.get(jobId) || 0) > 0;
  }

  function isIndexedTerminalManagedSource(jobId, receipt) {
    try {
      const current = journal.status();
      if (typeof journal._listSourceReleaseAttempts !== 'function') return false;
      if (current.blocked || current.preserveAll || !sameRootIdentity(current.stagingIdentity, receipt.root) ||
          receipt.jobId !== jobId || !receipt.selection || !receipt.archive ||
          typeof receipt.archive.sha256 !== 'string') return false;
      const managedAttempts = journal._listSourceReleaseAttempts(jobId)
        .filter(attempt => attempt.sourceKind === 'managed');
      if (!managedAttempts.length || managedAttempts.some(attempt => !TERMINAL_ATTEMPTS.has(attempt.status))) return false;
      return managedAttempts.every(attempt => JSON.stringify(attempt.sourceSelection) === JSON.stringify(receipt.selection) &&
        attempt.sourceSha256 === receipt.archive.sha256 && attempt.sourceBytes === receipt.archive.size &&
        sameManagedIdentity(attempt.sourceIdentity, receipt.archive));
    } catch (_) { return false; }
  }

  const managedExportStaging = managedExportStagingFactory({ stagingDir: exportStagingDir,
    fs: fsImpl, path: pathImpl, nowFn, ttlMs, isSourcePreserved, isIndexedTerminalManagedSource });

  const { reconcileSourceRelease } = createBackupExportSourceRelease({ journal, managedExportStaging,
    exportStagingDir, fsImpl, pathImpl, nowFn, ttlMs, backupExportJobs, runtimeHolds,
    runtimeSourceReleaseBarriers, sourceReleaseApprovals, TERMINAL_ATTEMPTS, ACTIVE_EXPORT_PHASES,
    sameRootIdentity, sameManagedIdentity, closeOwnedDescriptors, artifactError,
    isInitialized: () => initialized, isBlocked: () => blocked, setBlocked: () => { blocked = true; } });

  function initialize() {
    if (initialized) return state();
    try { journal.loadBeforeCleanup(); }
    catch (_) { blocked = true; }
    managedExportStaging.initialize();
    try { journal.bindStagingIdentity(managedExportStaging.getRootIdentity()); }
    catch (_) { blocked = true; }
    assertExportStagingDirSafe(exportStagingDir, notesDir);
    let skipLegacySweep = blocked || runtimeHolds.size > 0;
    try {
      const journalState = journal.status();
      const stagingState = managedExportStaging.state();
      if (journalState.hasSourceHolds !== false || journalState.blocked !== false ||
          journalState.preserveAll === true || stagingState.blocked === true) skipLegacySweep = true;
    } catch (_) {
      blocked = true;
      skipLegacySweep = true;
    }
    if (!skipLegacySweep) sweepExportStagingDir(exportStagingDir);
    initialized = true;
    return state();
  }

  function state() {
    return Object.freeze({ initialized, blocked: blocked || journal.status().blocked,
      sourceConsumers: runtimeHolds.size, sourceReleaseBarriers: runtimeSourceReleaseBarriers.size,
      staging: managedExportStaging.state(), journal: journal.status() });
  }

  function openArtifact(identity, leaf) {
    let root;
    const file = { fd: undefined };
    let transferred = false;
    try {
      root = openPrivateStagingRoot(fsImpl, pathImpl, exportStagingDir, false);
      const expectedRoot = managedExportStaging.getRootIdentity();
      if (!sameRootIdentity(root.identity, expectedRoot)) throw artifactError('BACKUP_DELIVERY_SOURCE_UNCERTAIN');
      const anchoredPath = `/proc/self/fd/${root.fd}/${leaf}`;
      file.fd = fsImpl.openSync(anchoredPath, READ_FLAGS);
      const stat = fsImpl.fstatSync(file.fd);
      const pathStat = fsImpl.lstatSync(anchoredPath);
      const actual = fileIdentity(stat);
      if (!privateArchiveStat(stat) || !privateArchiveStat(pathStat) || !sameFileIdentity(actual, fileIdentity(pathStat)) ||
          !sameFileIdentity(actual, identity) || fsImpl.realpathSync(`/proc/self/fd/${file.fd}`) !== pathImpl.join(exportStagingDir, leaf)) {
        throw artifactError('BACKUP_DELIVERY_SOURCE_UNCERTAIN');
      }
      const reader = { fd: file.fd, closePromise: null };
      const readerFs = Object.create(fsImpl);
      // ReadStream's `close` event is not the descriptor-close result; keep the callback evidence.
      readerFs.close = (fd, callback) => {
        closeReaderDescriptor(fsImpl, reader, fd).then(observation => {
          callback(observation.closed ? null : artifactError('BACKUP_DELIVERY_SOURCE_UNCERTAIN'));
        });
      };
      const stream = fsImpl.createReadStream(null, { fd: file.fd, autoClose: true,
        highWaterMark: READ_CHUNK_BYTES, fs: readerFs });
      file.fd = undefined;
      transferred = true;
      return { stream, root, reader, identity };
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        blocked = true;
        throw artifactError('BACKUP_DELIVERY_SOURCE_UNCERTAIN');
      }
      throw artifactError();
    } finally {
      if (!transferred) {
        try { closeOwnedDescriptors(fsImpl, [file, root]); }
        catch (_) {
          blocked = true;
          const error = artifactError('BACKUP_DELIVERY_SOURCE_UNCERTAIN');
          error.holdUncertain = true;
          throw error;
        }
      }
    }
  }

  function captureIdentity(jobId, archive, kind, selection) {
    if (!UUID.test(jobId || '') || !Number.isSafeInteger(archive?.size) || archive.size <= 0 ||
        !SHA256.test(archive?.sha256 || '')) return null;
    const managedPaths = kind === 'managed' ? managedExportStaging.filePaths(jobId) : null;
    const expectedPath = managedPaths?.archivePath || exportJobFilePaths(exportStagingDir, jobId).readyPath;
    const leaf = managedPaths?.archiveLeaf || pathImpl.basename(exportJobFilePaths(exportStagingDir, jobId).readyPath);
    if (archive?.path !== expectedPath) return null;
    let root;
    const file = { fd: undefined };
    try {
      root = openPrivateStagingRoot(fsImpl, pathImpl, exportStagingDir, false);
      if (!sameRootIdentity(root.identity, managedExportStaging.getRootIdentity())) return null;
      const pathName = `/proc/self/fd/${root.fd}/${leaf}`;
      file.fd = fsImpl.openSync(pathName, READ_FLAGS);
      const stat = fsImpl.fstatSync(file.fd);
      const pathStat = fsImpl.lstatSync(pathName);
      const identity = fileIdentity(stat);
      if (!privateArchiveStat(stat) || !privateArchiveStat(pathStat) || stat.size !== archive.size ||
          !sameFileIdentity(identity, fileIdentity(pathStat)) ||
          fsImpl.realpathSync(`/proc/self/fd/${file.fd}`) !== expectedPath) return null;
      if (kind === 'managed') {
        const managed = managedExportStaging.getSettledArtifact(jobId, selection);
        if (!managed || managed.identity.sha256 !== archive.sha256 || managed.identity.size !== archive.size ||
            !sameManagedIdentity(managed.identity, identity)) return null;
      } else {
        const producerHash = hashBoundedDescriptor(fsImpl, file.fd, stat.size);
        const stableStat = fsImpl.fstatSync(file.fd);
        const stablePathStat = fsImpl.lstatSync(pathName);
        if (producerHash.bytes !== archive.size || producerHash.sha256 !== archive.sha256 ||
            !sameFileIdentity(identity, fileIdentity(stableStat)) ||
            !sameFileIdentity(identity, fileIdentity(stablePathStat))) return null;
      }
      return identity;
    } finally {
      try { closeOwnedDescriptors(fsImpl, [file, root]); }
      catch (_) { blocked = true; throw artifactError('BACKUP_DELIVERY_SOURCE_UNCERTAIN'); }
    }
  }

  function producerSelectionMatches(jobSelection, manifestSelection) {
    return Boolean(jobSelection && manifestSelection && !Array.isArray(jobSelection) && !Array.isArray(manifestSelection) &&
      Object.keys(jobSelection).length === 2 && Object.keys(manifestSelection).length === 2 &&
      Array.isArray(jobSelection.terrariums) && Array.isArray(jobSelection.categories) &&
      Array.isArray(manifestSelection.terrariums) && Array.isArray(manifestSelection.categories) &&
      JSON.stringify(jobSelection) === JSON.stringify(manifestSelection));
  }

  function registerSettled(job, archive) {
    if (job) job.exportArtifactEvidence = null;
    const archiveVersion = archive?.manifest?.version;
    if (job && Number.isSafeInteger(archiveVersion)) job.archiveFormatVersion = archiveVersion;
    const kind = job?.managedExport === true ? 'managed' : 'plain';
    const selection = kind === 'managed' ? job.encryption : null;
    if (!job || job.archiveScope !== 'selective' || archive?.manifest?.format !== 'terrarium-tracker-backup' ||
        archive?.manifest?.archive_scope !== 'selective' || archiveVersion !== 2 ||
        !producerSelectionMatches(job.selection, archive?.manifest?.selection) ||
        (kind === 'managed' && !selection) || (kind === 'plain' && job.encryption != null)) return null;
    try {
      const identity = captureIdentity(job.id, archive, kind, selection);
      if (!identity) return null;
      const evidence = Object.freeze({ jobId: job.id, archiveScope: 'selective', archiveVersion: 2,
        kind, selection: selection ? Object.freeze({ ...selection }) : null,
        sha256: archive.sha256, bytes: archive.size, identity });
      if (kind === 'plain' && archiveCoverage) memberships.set(evidence, manifestMembership(archive.manifest, job.selection));
      job.exportArtifactEvidence = evidence;
      return evidence;
    } catch (_) {
      return null;
    }
  }

  function recoveryEvidence(consumerId, jobId, expectedSha256, expectedBytes) {
    const attempt = journal.sourceForConsumer(consumerId);
    if (!attempt || attempt.sourceJobId !== jobId || attempt.sourceSha256 !== expectedSha256 ||
        attempt.sourceBytes !== expectedBytes || attempt.sourceFormatVersion !== 2) return null;
    return Object.freeze({ jobId, archiveScope: 'selective', archiveVersion: 2,
      kind: attempt.sourceKind, selection: attempt.sourceSelection ? Object.freeze({ ...attempt.sourceSelection }) : null,
      sha256: attempt.sourceSha256, bytes: attempt.sourceBytes,
      identity: Object.freeze({ ...attempt.sourceIdentity }) });
  }

  function freshEvidence(jobId, expectedSha256, expectedBytes) {
    const job = backupExportJobs.get(jobId);
    const evidence = evidenceForJob(job);
    const expectedPath = evidence?.kind === 'managed'
      ? managedExportStaging.filePaths(jobId).archivePath
      : exportJobFilePaths(exportStagingDir, jobId).readyPath;
    if (!job || !evidence || job.archiveScope !== 'selective' ||
        (evidence.kind === 'managed') !== (job.managedExport === true) ||
        (evidence.kind === 'plain' && job.encryption != null) ||
        (evidence.kind === 'managed' && JSON.stringify(job.encryption) !== JSON.stringify(evidence.selection)) ||
        !['ready', 'downloaded'].includes(job.status) ||
        job.phase !== job.status || evidence.jobId !== jobId || evidence.sha256 !== expectedSha256 ||
        evidence.bytes !== expectedBytes || job.path !== expectedPath ||
        job.sha256 !== expectedSha256 || job.bytes?.archive !== expectedBytes) return null;
    return evidence;
  }

  function canRetainSourceAtShutdown(jobId) {
    let root;
    let retain = false;
    try {
      if (!initialized || blocked || runtimeHolds.size > 0 || runtimeSourceReleaseBarriers.size > 0 ||
          !UUID.test(jobId || '') || !backupExportJobs.has(jobId)) return false;
      const job = backupExportJobs.get(jobId);
      if (!job || job.id !== jobId || job.downloadStream || job.preserveArtifactEvidence ||
          !['ready', 'downloaded'].includes(job.status) || job.phase !== job.status ||
          !Number.isSafeInteger(job.finishedAt) || job.finishedAt < 0 ||
          !Array.isArray(job.pendingCleanupPaths) || job.pendingCleanupPaths.length !== 0) return false;
      const evidence = evidenceForJob(job);
      if (!evidence || evidence.jobId !== jobId ||
          freshEvidence(jobId, evidence.sha256, evidence.bytes) !== evidence) return false;

      const journalState = journal.status();
      if (journalState.loaded !== true || journalState.blocked !== false || journalState.preserveAll !== false ||
          journalState.hasSourceHolds !== true || journal.holdsSourceJob(jobId) !== true) return false;
      const stagingState = managedExportStaging.state();
      if (stagingState.initialized !== true || stagingState.blocked !== false ||
          stagingState.activeJobs !== 0 || stagingState.downloadHolds !== 0 ||
          typeof managedExportStaging.hasIndependentCleanupHold !== 'function' ||
          managedExportStaging.hasIndependentCleanupHold(jobId) !== false) return false;

      const attempts = journal._listSourceReleaseAttempts(jobId);
      if (!Array.isArray(attempts) || attempts.length === 0 ||
          attempts.some(attempt => !TERMINAL_ATTEMPTS.has(attempt.status) || typeof attempt.sourceHold !== 'boolean' ||
            attempt.sourceKind !== evidence.kind || attempt.sourceFormatVersion !== evidence.archiveVersion ||
            attempt.sourceSha256 !== evidence.sha256 || attempt.sourceBytes !== evidence.bytes ||
            !sameFileIdentity(attempt.sourceIdentity, evidence.identity) ||
            JSON.stringify(attempt.sourceSelection) !== JSON.stringify(evidence.selection) ||
            journal.needsSourceReleaseReconciliation(attempt.attemptId) !== true)) return false;

      if (evidence.kind === 'managed') {
        const settled = managedExportStaging.getSettledArtifact(jobId, evidence.selection);
        if (!settled || !sameManagedIdentity(settled.identity, evidence.identity) ||
            JSON.stringify(settled.selection) !== JSON.stringify(evidence.selection)) return false;
      }
      root = openPrivateStagingRoot(fsImpl, pathImpl, exportStagingDir, false);
      const rootIdentity = journalState.stagingIdentity;
      if (!sameRootIdentity(root.identity, rootIdentity) ||
          !sameRootIdentity(root.identity, managedExportStaging.getRootIdentity())) return false;
      const family = inspectSourceFamily({ fs: fsImpl, path: pathImpl,
        stagingDir: exportStagingDir, root, attempt: attempts[0] });
      if (!family.present || family.unknown) return false;
      const leaves = sourceFamilyLeaves(exportStagingDir, attempts[0], pathImpl);
      if (!leaves) return false;
      const sourcePath = `/proc/self/fd/${root.fd}/${leaves.source}`;
      const sourceStat = fsImpl.lstatSync(sourcePath);
      if (!privateArchiveStat(sourceStat) || !sameFileIdentity(fileIdentity(sourceStat), evidence.identity) ||
          !sameFileIdentity(fileIdentity(sourceStat), fileIdentity(fsImpl.lstatSync(sourcePath)))) return false;
      for (const leaf of leaves.family) {
        if (leaf === leaves.source || (evidence.kind === 'managed' && leaf.endsWith('.receipt.json'))) continue;
        try { fsImpl.lstatSync(`/proc/self/fd/${root.fd}/${leaf}`); return false; }
        catch (error) { if (error?.code !== 'ENOENT') return false; }
      }
      if (evidence.kind === 'managed') {
        const settled = managedExportStaging.getSettledArtifact(jobId, evidence.selection);
        const receiptLeaf = pathImpl.basename(managedExportStaging.filePaths(jobId).receiptPath);
        if (!verifyBoundPrivateReceipt({ fs: fsImpl, root, leaf: receiptLeaf,
          expectedIdentity: settled.receiptIdentity, expectedDigest: settled.receiptDigest })) return false;
      }
      assertRootPlacement(fsImpl, root);
      retain = true;
    } catch (_) {
      retain = false;
    } finally {
      if (root?.fd !== undefined) {
        const closing = root.fd;
        root.fd = undefined;
        try { fsImpl.closeSync(closing); } catch (_) { retain = false; }
      }
    }
    return retain;
  }

  function acquire({ jobId, expectedSha256, expectedBytes, consumerId } = {}) {
    if (!initialized || blocked || journal.status().blocked || !UUID.test(jobId || '') ||
        !UUID.test(consumerId || '') || !SHA256.test(expectedSha256 || '') ||
        !Number.isSafeInteger(expectedBytes) || expectedBytes <= 0) throw artifactError();
    const recordedAttempt = journal.getAttempt(consumerId);
    const evidence = recordedAttempt
      ? recoveryEvidence(consumerId, jobId, expectedSha256, expectedBytes)
      : freshEvidence(jobId, expectedSha256, expectedBytes);
    if (!evidence || evidence.archiveVersion !== 2 || evidence.archiveScope !== 'selective') throw artifactError();
    const leaf = evidence.kind === 'managed'
      ? managedExportStaging.filePaths(jobId).archiveLeaf
      : pathImpl.basename(exportJobFilePaths(exportStagingDir, jobId).readyPath);
    if (evidence.kind === 'managed') managedExportStaging.acquireConsumer(jobId, evidence.selection);
    runtimeHolds.set(jobId, (runtimeHolds.get(jobId) || 0) + 1);
    let opened;
    try { opened = openArtifact(evidence.identity, leaf); }
    catch (error) {
      if (error?.holdUncertain !== true) {
        releaseRuntimeHold(jobId);
        if (evidence.kind === 'managed') managedExportStaging.releaseConsumer(jobId);
      }
      throw error;
    }
    const { stream, root, reader } = opened;
    let closeObserved = false;
    let releasePromise = null;
    let resolveClosed;
    const closed = new Promise(resolve => { resolveClosed = resolve; });
    stream.once('close', () => {
      closeObserved = true;
      (reader.closePromise || Promise.resolve(Object.freeze({ closed: false }))).then(observation => {
        if (observation.closed !== true) blocked = true;
        resolveClosed(observation);
      });
    });
    stream.once('error', () => { /* The service retains the source error classification. */ });

    function release() {
      if (releasePromise) return releasePromise;
      if (!stream.destroyed && !closeObserved) stream.destroy();
      releasePromise = closed.then(observation => {
        try { closeOwnedDescriptors(fsImpl, [root]); }
        catch (_) { blocked = true; throw artifactError('BACKUP_DELIVERY_SOURCE_UNCERTAIN'); }
        if (observation.closed !== true) return Object.freeze({ closed: false, released: false });
        if (evidence.kind === 'managed') {
          try {
            if (managedExportStaging.releaseConsumer(jobId) !== true) throw artifactError('BACKUP_DELIVERY_SOURCE_UNCERTAIN');
          } catch (_) {
            blocked = true;
            throw artifactError('BACKUP_DELIVERY_SOURCE_UNCERTAIN');
          }
        }
        releaseRuntimeHold(jobId);
        return Object.freeze({ closed: true, released: true });
      });
      return releasePromise;
    }

    const membership = memberships.get(evidence);
    return Object.freeze({ ...(membership ? { recordCoverage: receipt => archiveCoverage.record(receipt, membership) } : {}),
      metadata: Object.freeze({ jobId, sha256: evidence.sha256, bytes: evidence.bytes,
      kind: evidence.kind, selection: evidence.selection ? Object.freeze({ ...evidence.selection }) : null,
      archiveVersion: evidence.archiveVersion,
      identity: Object.freeze({ ...evidence.identity }) }),
    stream, closed, release });
  }

  function releaseRuntimeHold(jobId) {
    const count = runtimeHolds.get(jobId);
    if (count <= 1) runtimeHolds.delete(jobId);
    else runtimeHolds.set(jobId, count - 1);
  }

  return Object.freeze({ exportStagingDir, destinationJournal: journal, managedExportStaging,
    initialize, state, isSourcePreserved, canRetainSourceAtShutdown, registerSettled, acquire, reconcileSourceRelease });
}

module.exports = Object.freeze({ READ_CHUNK_BYTES, createBackupExportArtifacts });
