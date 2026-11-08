'use strict';

const path = require('path');
const { listZipEntries, ArchiveValidationError } = require('./archive-helper');
const { openEncryptedRestoreDataset, isEncryptedRestoreDataset } = require('./restore-encrypted-dataset');
const { datasetFailure, projectDatasetFailure } = require('./restore-encrypted-dataset-io');
const { writeRestoreAttemptOwner, removeRestoreAttemptOwner } = require('./restore-job-attempts');
const { getAtomicStreamCleanup } = require('./atomic-write');
const { getRestoreStreamComparisonCleanup } = require('./restore-stream-comparison');

const LIMITS = Object.freeze({ maxEntries: 5000, maxEntryBytes: 50 * 1024 * 1024, maxTotalBytes: 512 * 1024 * 1024 });

function stagedResponse() {
  let status = 200, body;
  return { status(value) { status = value; return this; }, json(value) { body = value; return this; },
    send(res, cleanupWarning, job) {
      if (body === undefined) { status = 500; body = { error: 'Restore operation did not complete.', code: 'RESTORE_DATASET_IO_FAILED' }; }
      try { return res.status(status).json(cleanupWarning ? { ...body, cleanup_warning: { code: cleanupWarning } } : body); }
      catch (_) {
        if (res.headersSent) return res;
        const applied = job.status === 'applied';
        const fallback = applied ? { ...(job.result || { success: true, job_id: job.id, mode: job.mode }),
          persistence_warning: { code: 'RESTORE_APPLY_PERSIST_FAILED' } }
          : { error: 'Restore response could not be completed.', code: 'RESTORE_DATASET_IO_FAILED' };
        try { return res.status(applied ? 200 : 500).json(cleanupWarning ? { ...fallback, cleanup_warning: { code: cleanupWarning } } : fallback); }
        catch (error) { throw projectDatasetFailure(error); }
      }
    } };
}

function createRestoreJobOperations({ fs, restoreStagingDir, restoreJobPaths, hashFileAtPath,
  active, logger, persistJobSafely, manifestOptions, restoreJobs }) {
  const pending = new Map();
  const rehydratedGuards = new Set();
  let reconciliation;
  function clearGoneWarning(job) {
    if (job.externalAtomicHold) return false;
    const attempts = job.encryptedCleanupPending?.attempts;
    if (!Array.isArray(attempts) || !attempts.length) return false;
    const gone = attempts.every(item => {
      if (!item || !/^restore-attempt-[1-9]\d*-[A-Za-z0-9]{6}$/.test(item.name)) return false;
      try { fs.lstatSync(path.join(restoreStagingDir, item.name)); return false; }
      catch (error) { return error.code === 'ENOENT'; }
    });
    if (!gone) return false;
    delete job.encryptedCleanupPending;
    if (rehydratedGuards.delete(job.id)) active.delete(job.id);
    persistJobSafely(job, 'reconciling orphaned operation cleanup');
    return true;
  }
  function remember(job, attempt) {
    const record = pending.get(job.id) || { attempts: [] };
    // Called once from run()'s finally for each newly allocated attempt.
    record.attempts.push(attempt);
    record.root = attempt.root;
    record.quiescent = record.attempts.every(item => item.quiescent);
    pending.set(job.id, record);
    job.encryptedCleanupPending = { code: record.quiescent ? 'RESTORE_DATASET_CLEANUP_FAILED' : 'RESTORE_DATASET_UNSETTLED',
      attempts: record.attempts.map(item => ({ name: path.basename(item.root), quiescent: item.quiescent })) };
    persistJobSafely(job, 'recording encrypted operation cleanup');
  }
  function outputState(attempt) {
    const outputs = attempt.outputOutcomes;
    return {
      quiescent: outputs.every(outcome => outcome.quiescent === true),
      cleanupComplete: outputs.every(outcome => outcome.quiescent === true && outcome.cleanupComplete === true)
    };
  }
  function setExternalHoldWarning(job, attempt, code) {
    job.encryptedCleanupPending = {
      code,
      attempts: [{ name: job.externalAtomicHold.attempt, quiescent: code !== 'RESTORE_DATASET_UNSETTLED' }]
    };
    persistJobSafely(job, 'recording external atomic cleanup warning');
  }
  function clearExternalHoldAfterSettlement(job, attempt) {
    const hold = job.externalAtomicHold;
    // settle() calls this only in its matching holdBelongsToAttempt branch.
    delete job.externalAtomicHold;
    delete job.encryptedCleanupPending;
    const persistenceError = persistJobSafely(job, 'clearing external atomic hold');
    if (!persistenceError) {
      attempt.externalHoldClearPersisted = true;
      return true;
    }
    job.externalAtomicHold = hold;
    job.encryptedCleanupPending = {
      code: 'RESTORE_DATASET_CLEANUP_FAILED',
      attempts: [{ name: hold.attempt, quiescent: true }]
    };
    persistJobSafely(job, 'retaining external atomic hold after persistence failure');
    attempt.externalHoldClearPersisted = false;
    return false;
  }
  function cleanupAttemptRoot(attempt) {
    if (!attempt.root) return true;
    let stat;
    try { stat = fs.lstatSync(attempt.root); }
    catch (error) { return error.code === 'ENOENT'; }
    try {
      if (!attempt.rootStat || stat.ino !== attempt.rootStat.ino || stat.dev !== attempt.rootStat.dev || !stat.isDirectory() || stat.isSymbolicLink()) {
        throw datasetFailure('RESTORE_DATASET_CLEANUP_FAILED');
      }
      removeRestoreAttemptOwner(attempt.root, attempt.ownerStat, fs);
      try { fs.rmdirSync(attempt.root); return true; }
      catch (error) {
        if (error.code === 'ENOENT') return true;
        // Keep proof of the allocated namespace if removing the empty parent
        // fails; a later retry or dead-owner sweep must not lose its marker.
        const current = fs.lstatSync(attempt.root);
        if (!current.isDirectory() || current.isSymbolicLink() || current.dev !== attempt.rootStat.dev || current.ino !== attempt.rootStat.ino) {
          throw datasetFailure('RESTORE_DATASET_CLEANUP_FAILED');
        }
        attempt.ownerStat = writeRestoreAttemptOwner(attempt.root, fs);
        return false;
      }
    } catch (_) { return false; }
  }
  async function settle(attempt, job) {
    let resourceQuiescent = attempt.openingOutcome?.quiescent !== false;
    let resourceCleanupComplete = attempt.openingOutcome?.cleanupComplete !== false;
    for (const resource of attempt.resources) {
      try {
        const outcome = await resource.close();
        resourceQuiescent = resourceQuiescent && outcome?.quiescent === true;
        resourceCleanupComplete = resourceCleanupComplete && outcome?.cleanupComplete === true;
      } catch (_) { resourceQuiescent = false; resourceCleanupComplete = false; }
    }
    const outputs = outputState(attempt);
    const holdBelongsToAttempt = job?.externalAtomicHold && attempt.root &&
      job.externalAtomicHold.attempt === path.basename(attempt.root);
    let rootCleanupComplete = !attempt.root;
    if (holdBelongsToAttempt) {
      if (resourceQuiescent && resourceCleanupComplete && outputs.quiescent && outputs.cleanupComplete) {
        const holdCleared = clearExternalHoldAfterSettlement(job, attempt);
        if (holdCleared) {
          rootCleanupComplete = cleanupAttemptRoot(attempt);
        } else {
          // Keep the owner marker until the durable hold-clear checkpoint succeeds.
          rootCleanupComplete = false;
        }
      } else {
        if (resourceQuiescent && resourceCleanupComplete) rootCleanupComplete = cleanupAttemptRoot(attempt);
        const code = !resourceQuiescent || !outputs.quiescent
          ? 'RESTORE_DATASET_UNSETTLED'
          : 'RESTORE_DATASET_CLEANUP_FAILED';
        setExternalHoldWarning(job, attempt, code);
      }
    } else if (resourceQuiescent && resourceCleanupComplete) {
      rootCleanupComplete = cleanupAttemptRoot(attempt);
    }
    attempt.quiescent = resourceQuiescent && outputs.quiescent;
    attempt.cleanupComplete = resourceCleanupComplete && rootCleanupComplete && outputs.cleanupComplete &&
      (!holdBelongsToAttempt || attempt.externalHoldClearPersisted === true);
  }
  function reconcile() {
    if (reconciliation) return reconciliation;
    reconciliation = (async () => {
      for (const [id, record] of pending) {
        for (const attempt of record.attempts) await settle(attempt, restoreJobs?.get(id));
        record.attempts = record.attempts.filter(attempt => !attempt.cleanupComplete || !attempt.quiescent);
        if (record.attempts.length) continue;
        pending.delete(id);
        const job = restoreJobs?.get(id);
        if (job && !job.externalAtomicHold) {
          delete job.encryptedCleanupPending;
          persistJobSafely(job, 'reconciling encrypted operation cleanup');
        }
      }
      // Startup already removed only proven-dead attempt namespaces. Missing
      // roots can now clear their durable warning; an extant root stays held.
      for (const job of restoreJobs?.values() || []) {
        if (!job.encryptedCleanupPending || pending.has(job.id)) continue;
        clearGoneWarning(job);
      }
    })().finally(() => { reconciliation = undefined; });
    return reconciliation;
  }
  function uploadFailure(job, code, message) {
    if (job.status === 'interrupted' || job.status === 'applied') return;
    job.status = 'failed'; job.error = { code, message };
    persistJobSafely(job, 'recording an upload identity failure');
  }
  async function run(req, res, job, applying, callback) {
    if (active.has(job.id)) return res.status(409).json({ error: 'This restore job has an active operation.',
      code: 'RESTORE_JOB_APPLY_IN_PROGRESS' });
    active.add(job.id);
    const response = stagedResponse(), controller = new AbortController();
    const abort = () => controller.abort();
    const disconnected = () => { if (!res.writableEnded) abort(); };
    req.once?.('aborted', abort); res.once?.('close', disconnected);
    let source, preparedStore, comparisonStore, encrypted = false, listing = false;
    const attempt = {
      resources: [],
      outputOutcomes: [],
      openingOutcome: { quiescent: true, cleanupComplete: true },
      quiescent: true,
      cleanupComplete: true
    };
    let externalHoldPersisted = false;
    let secret = req.body?.passphrase;
    if (req.body) delete req.body.passphrase;
    try {
      await reconcile();
      if (pending.has(job.id) || job.encryptedCleanupPending || job.externalAtomicHold) {
        response.status(409).json({ error: 'Prior restore operation cleanup still requires recovery.',
          code: job.encryptedCleanupPending?.code || 'RESTORE_DATASET_UNSETTLED' });
        return;
      }
      const { uploadPath } = restoreJobPaths(restoreStagingDir, job.id);
      let actualHash;
      try { actualHash = await hashFileAtPath(uploadPath); }
      catch (_) {
        uploadFailure(job, 'RESTORE_JOB_UPLOAD_MISSING', 'Staged restore upload is missing or unreadable.');
        response.status(410).json({ error: 'Staged restore upload is missing or unreadable.', code: 'RESTORE_JOB_UPLOAD_MISSING' });
        return;
      }
      if (actualHash !== job.sha256) {
        uploadFailure(job, 'RESTORE_JOB_HASH_MISMATCH', 'Staged restore upload no longer matches its recorded hash.');
        response.status(409).json({ error: 'Staged restore upload no longer matches its recorded hash.', code: 'RESTORE_JOB_HASH_MISMATCH' });
        return;
      }
      listing = true;
      const entries = await listZipEntries(uploadPath, { limits: LIMITS });
      listing = false;
      encrypted = entries.some(entry => entry.isEncrypted);
      if (!encrypted && job.encryption) throw datasetFailure('RESTORE_ARCHIVE_INVALID');
      if (encrypted) {
        attempt.root = fs.mkdtempSync(path.join(restoreStagingDir, `restore-attempt-${process.pid}-`));
        attempt.rootStat = fs.lstatSync(attempt.root);
        attempt.ownerStat = writeRestoreAttemptOwner(attempt.root, fs);
        try {
          source = await openEncryptedRestoreDataset({ archivePath: uploadPath, expectedSha256: job.sha256,
            expectedSize: job.size, passphrase: secret, scratchParent: attempt.root, signal: controller.signal, manifestOptions });
        } catch (error) {
          if (error.cleanup) attempt.openingOutcome = {
            quiescent: Boolean(error.cleanup.quiescent),
            cleanupComplete: Boolean(error.cleanup.cleanupComplete)
          };
          throw error;
        } finally { secret = undefined; }
        const binding = { mode: 'aes-256-zip', manifest_sha256: source.manifestSha256, inventory_sha256: source.inventorySha256 };
        if (job.encryption && JSON.stringify(job.encryption) !== JSON.stringify(binding)) throw datasetFailure('RESTORE_ARCHIVE_INVALID');
        job.encryption = binding;
        if (applying) {
          try {
            const { createPreparedRestoreDataset } = require('./restore-prepared-dataset');
            preparedStore = await createPreparedRestoreDataset({ scratchParent: attempt.root, signal: controller.signal });
            if (job.status === 'interrupted') comparisonStore = await createPreparedRestoreDataset({ scratchParent: attempt.root, signal: controller.signal });
          } catch (error) {
            if (error.cleanup) attempt.openingOutcome = {
              quiescent: Boolean(error.cleanup.quiescent),
              cleanupComplete: Boolean(error.cleanup.cleanupComplete)
            };
            throw error;
          }
        }
      } else source = uploadPath;
      const runAtomicWrite = async fn => {
        if (!externalHoldPersisted) {
          if (attempt.root) {
            job.externalAtomicHold = { attempt: path.basename(attempt.root) };
            const persistErr = persistJobSafely(job, 'recording external atomic hold');
            if (persistErr) {
              delete job.externalAtomicHold;
              throw datasetFailure('RESTORE_DATASET_IO_FAILED');
            }
            externalHoldPersisted = true;
          }
        }
        try {
          const res = await fn();
          attempt.outputOutcomes.push(Object.freeze({ quiescent: true, cleanupComplete: true }));
          return res;
        } catch (originalError) {
          const trusted = getAtomicStreamCleanup(originalError) || getRestoreStreamComparisonCleanup(originalError);
          const outcome = trusted || { quiescent: false, cleanupComplete: false, retainedPaths: [] };
          attempt.outputOutcomes.push(Object.freeze({
            quiescent: outcome.quiescent === true,
            cleanupComplete: outcome.cleanupComplete === true,
            published: outcome.published === true,
            retainedPaths: Object.freeze([...outcome.retainedPaths])
          }));
          throw originalError;
        }
      };
      await callback(source, response, { preparedStore, comparisonStore, encrypted, signal: controller.signal, runAtomicWrite });
    } catch (error) {
      if (error instanceof ArchiveValidationError) {
        uploadFailure(job, error.code, error.message);
        response.status(error.status || 400).json({ error: error.message, code: error.code });
        return;
      }
      if (listing && /not a zip|central directory|invalid zip/i.test(error.message)) {
        uploadFailure(job, 'RESTORE_ARCHIVE_INVALID', 'Backup archive is invalid.');
        response.status(400).json({ error: 'Backup archive is invalid.', code: 'RESTORE_ARCHIVE_INVALID' });
        return;
      }
      const safe = projectDatasetFailure(error);
      logger.error(`[backup/restore/jobs] Restore operation failed (${safe.code}).`);
      const status = safe.code === 'RESTORE_LIMIT_EXCEEDED' ? 413
        : ['RESTORE_DATASET_IO_FAILED', 'RESTORE_DISK_FULL', 'RESTORE_DATASET_UNSETTLED'].includes(safe.code) ? 500 : 400;
      response.status(status).json({ error: safe.message, code: safe.code, job_id: job.id });
    } finally {
      secret = undefined;
      req.removeListener?.('aborted', abort); res.removeListener?.('close', disconnected);
      attempt.resources = [comparisonStore, preparedStore, isEncryptedRestoreDataset(source) ? source : null].filter(Boolean);
      await settle(attempt, job);

      if (!attempt.cleanupComplete || !attempt.quiescent) remember(job, attempt);
      if (attempt.quiescent) active.delete(job.id);
      response.send(res, !attempt.cleanupComplete || !attempt.quiescent ? job.encryptedCleanupPending?.code : null, job);
    }
  }
  for (const job of restoreJobs?.values() || []) {
    if (job.externalAtomicHold) {
      if (!job.encryptedCleanupPending) {
        job.encryptedCleanupPending = {
          code: 'RESTORE_DATASET_UNSETTLED',
          attempts: [{ name: job.externalAtomicHold.attempt, quiescent: false }]
        };
      }
      active.add(job.id); rehydratedGuards.add(job.id);
      continue;
    }
    if (!job.encryptedCleanupPending || clearGoneWarning(job)) continue;
    if (job.encryptedCleanupPending.code === 'RESTORE_DATASET_UNSETTLED') {
      active.add(job.id); rehydratedGuards.add(job.id);
    }
  }
  return { run, pending, reconcile, hasPending: id => pending.has(id) || Boolean(restoreJobs?.get(id)?.encryptedCleanupPending) || Boolean(restoreJobs?.get(id)?.externalAtomicHold) };
}

function classifyRestoreJobSource(source, classifyPlain) {
  return isEncryptedRestoreDataset(source)
    ? Promise.resolve({ kind: 'selective', manifest: source.manifest, entries: source.entries })
    : classifyPlain(source);
}

module.exports = { createRestoreJobOperations, classifyRestoreJobSource };
