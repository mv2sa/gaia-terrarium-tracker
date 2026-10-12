'use strict';

const express = require('express');
const { resolveUploadTerrariumScope } = require('../lib/resolve-upload-terrarium-scope');
const { withFileMutationLock } = require('../lib/fs-mutation-lock');

function captureFileGeneration(fs, filePath) {
  try {
    const stat = fs.statSync(filePath, { bigint: true });
    return { dev: String(stat.dev), ino: String(stat.ino), ctimeNs: String(stat.ctimeNs), size: String(stat.size) };
  } catch (_) {
    return null;
  }
}

function fileGenerationMatches(fs, filePath, generation) {
  if (!generation) return false;
  const current = captureFileGeneration(fs, filePath);
  return !!current && current.dev === generation.dev && current.ino === generation.ino && current.ctimeNs === generation.ctimeNs && current.size === generation.size;
}

function createResidentsRouter(deps) {
  const {
    fs,
    path,
    crypto,
    uploadSinglePhoto,
    rejectUnresolvedTerrariumUpload,
    safeResidentId,
    isLikelyJpeg,
    requestedResidentPhotoSlot,
    pathInsideDir,
    ensureSafeResidentPhotoDir,
    clearBaselineResidentPhotoQuality,
    residentPhotoRelativePath,
    residentPhotoFingerprint,
    existingSafeResidentPhotoDir,
    clearBaselineResidentPhotoReference,
    // Defaults to "never demo" so a caller that never wires the Arcadia demo adapter (e.g. an
    // existing non-demo test suite that predates this dependency) keeps its original real
    // behavior unchanged instead of throwing on an undefined function call.
    isDemoTerrariumId = () => false,
    resolveDemoScope,
    explicitTerrariumId,
    invalidTerrariumId,
    commitWorkspaceUpload = ({ commitUpload }) => commitUpload(),
    createResidentUploadArtifact,
    withBaselineMutationLock = withFileMutationLock,
    logger = console,
    lifecycleRepairFence = async () => true,
    resolveUploadTakenDate
  } = deps;
  const router = (deps.createRouter || express.Router)();
  const runtimeCallback = deps.runtimeCallback || (handler => handler);

  router.post('/api/residents/:residentId/photo', runtimeCallback(uploadSinglePhoto), async (req, res) => {
    try { return await storeResidentPhoto(req, res); }
    finally { await req.cleanupTempUpload?.(); }
  });
  async function storeResidentPhoto(req, res) {
    // Multer has parsed req.body by now, so the terrarium scope must be re-resolved here (see
    // routes/uploads.js's identical /api/upload handler for the full rationale).
    if (resolveUploadTerrariumScope(req, res, { explicitTerrariumId, invalidTerrariumId, isDemoTerrariumId, resolveDemoScope, rejectUnresolvedTerrariumUpload })) {
      req.cleanupTempUpload?.();
      return;
    }
    const residentId = safeResidentId(req.params.residentId);
    if (!residentId) {
      if (req.file?.path && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
      return res.status(400).json({ error: 'Invalid resident id' });
    }
    if (!req.file) {
      return res.status(400).json({ error: req.uploadValidationError || 'No file uploaded' });
    }
    if (!isLikelyJpeg(req.file.path)) {
      try {
        if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
      } catch (err) {
        logger.error('[resident photo] Failed to clean up rejected non-JPEG file:', err);
      }
      return res.status(400).json({ error: 'Uploaded file is not a valid JPEG image.' });
    }

    const slot = requestedResidentPhotoSlot(req);
    if (!slot) {
      try {
        if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
      } catch (_) {}
      return res.status(400).json({ error: 'Invalid resident photo slot' });
    }
    const targetDir = path.join(req.tPaths.notesDir, 'residents', residentId);
    const targetPath = path.join(targetDir, `${slot}.jpg`);
    if (!pathInsideDir(targetPath, req.tPaths.notesDir)) {
      try {
        if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
      } catch (_) {}
      return res.status(400).json({ error: 'Invalid resident photo path' });
    }

    let tmpPath = null;
    try {
      let stored;
      await withBaselineMutationLock(`${req.tPaths.baselineJsonFile}.mutation-lock`, async () => {
      await lifecycleRepairFence(req.tPaths);
      stored = await commitWorkspaceUpload({
        tPaths: req.tPaths,
        stagedPath: req.file.path,
        commitUpload: async () => {
          const safeDir = ensureSafeResidentPhotoDir(req.tPaths, residentId);
          if (!safeDir) {
            throw new Error('Invalid resident photo directory');
          }
          if (fs.existsSync(targetPath) && fs.lstatSync(targetPath).isSymbolicLink()) {
            throw new Error('Invalid resident photo path');
          }
          tmpPath = path.join(targetDir, `.${slot}.${process.pid}.${Date.now()}.${crypto.randomBytes(8).toString('hex')}.tmp`);
          if (!pathInsideDir(tmpPath, targetDir)) {
            throw new Error('Invalid resident photo temp path');
          }
          const flags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW || 0);
          const fd = fs.openSync(tmpPath, flags, 0o600);
          try {
            const data = fs.readFileSync(req.file.path);
            fs.writeFileSync(fd, data);
          } finally {
            fs.closeSync(fd);
          }
          // Resolve the artifact capture time using the same precedence as /api/upload.
          const takenDate = await resolveUploadTakenDate({
            filePath: req.file.path,
            lastModifiedMs: req.body?.lastModified,
            demo: req.tPaths.demo === true
          });
          // Preserve the existing reference photo so a later failure can restore it rather than
          // leaving the slot empty. The backup lives in the same safe directory.
          let backupPath = null;
          if (fs.existsSync(targetPath)) {
            backupPath = path.join(targetDir, `.${slot}.${process.pid}.${Date.now()}.${crypto.randomBytes(8).toString('hex')}.prev.bak`);
            /* istanbul ignore if -- defensive: backupPath is always path.join(targetDir, <literal>), so it can never escape targetDir; the guard is depth-in-defense only. */
            if (!pathInsideDir(backupPath, targetDir)) {
              throw new Error('Invalid resident photo backup path');
            }
            fs.renameSync(targetPath, backupPath);
          }
          // Issue #279: every successful resident reference photo also becomes a normal Uploads
          // artifact. Create the artifact first so a failure here leaves no resident photo behind;
          // both files roll back together under the same workspace commit.
          let artifact = null;
          let artifactGeneration = null;
          let targetGeneration = null;
          try {
            artifact = createResidentUploadArtifact({ tPaths: req.tPaths, residentPhotoPath: req.file.path, takenDate });
            artifactGeneration = artifact?.path ? captureFileGeneration(fs, artifact.path) : null;
            fs.renameSync(tmpPath, targetPath);
            targetGeneration = captureFileGeneration(fs, targetPath);
            fs.unlinkSync(req.file.path);
          } catch (err) {
            // Atomic rollback: remove the artifact, drop any partially-created target, and restore
            // the previous reference photo so the caller never observes a half-finished upload.
            if (artifact?.path && fileGenerationMatches(fs, artifact.path, artifactGeneration)) {
              fs.unlinkSync(artifact.path);
            }
            if (fileGenerationMatches(fs, targetPath, targetGeneration)) {
              const targetStat = fs.lstatSync(targetPath);
              /* istanbul ignore if -- defensive: targetPath was just created via O_CREAT|O_EXCL|O_NOFOLLOW and renamed atomically; a symlink here implies a mid-operation swap by another process. */
              if (targetStat.isSymbolicLink()) {
                throw new Error('Invalid resident photo path');
              }
              fs.unlinkSync(targetPath);
            }
            if (backupPath && fs.existsSync(backupPath)) {
              if (!fs.existsSync(targetPath)) fs.renameSync(backupPath, targetPath);
              else fs.unlinkSync(backupPath);
            }
            if (tmpPath && fs.existsSync(tmpPath)) {
              fs.unlinkSync(tmpPath);
            }
            throw err;
          }
          return { path: targetPath, artifact, backupPath, targetGeneration, artifactGeneration };
        },
        rollbackUpload: stored => {
          if (stored?.artifact?.path && fileGenerationMatches(fs, stored.artifact.path, stored.artifactGeneration)) fs.unlinkSync(stored.artifact.path);
          if (stored?.backupPath && fs.existsSync(stored.backupPath)) {
            if (stored?.path && fileGenerationMatches(fs, stored.path, stored.targetGeneration)) {
              fs.unlinkSync(stored.path);
              fs.renameSync(stored.backupPath, stored.path);
            } else fs.unlinkSync(stored.backupPath);
          } else if (stored?.path && fileGenerationMatches(fs, stored.path, stored.targetGeneration)) {
            fs.unlinkSync(stored.path);
          }
        }
      });
      try {
        await clearBaselineResidentPhotoQuality(req.tPaths, residentId, slot, { lockHeld: true });
      } catch (baselineErr) {
        if (baselineErr.authoritativeCommitted !== true) {
          if (stored?.artifact?.path && fileGenerationMatches(fs, stored.artifact.path, stored.artifactGeneration)) fs.unlinkSync(stored.artifact.path);
          if (stored?.path && fileGenerationMatches(fs, stored.path, stored.targetGeneration)) {
            fs.unlinkSync(stored.path);
            if (stored?.backupPath && fs.existsSync(stored.backupPath)) fs.renameSync(stored.backupPath, stored.path);
          } else if (stored?.backupPath && fs.existsSync(stored.backupPath)) fs.unlinkSync(stored.backupPath);
          throw baselineErr;
        }
        logger.error('[resident photo] Baseline Markdown regeneration is required:', baselineErr);
      }
      // Both media and baseline metadata committed; the previous photo backup is no longer needed.
      if (stored?.backupPath && fs.existsSync(stored.backupPath)) fs.unlinkSync(stored.backupPath);
      });
      const fingerprint = residentPhotoFingerprint(targetPath);
      res.json({
        ok: true,
        resident_id: residentId,
        slot,
        photo: slot === 'profile' ? residentPhotoRelativePath(residentId, 'profile') : '',
        reference_photo: residentPhotoRelativePath(residentId, slot),
        photo_fingerprint: fingerprint,
        upload_image: stored?.artifact ? {
          filename: stored.artifact.filename,
          image_url: stored.artifact.image_url,
          image_time: stored.artifact.image_time,
          date: stored.artifact.date
        } : null
      });
    } catch (err) {
      logger.error('[resident photo] Failed to store profile photo:', err);
      try {
        if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
        if (tmpPath && fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch (_) {}
      if (/Invalid resident photo/.test(err.message)) {
        return res.status(400).json({ error: err.message });
      }
      const status = err.code === 'DEMO_WORKSPACE_OVERSIZED'
        ? 413
        : err.code === 'DEMO_WORKSPACE_STALE' ? 409 : 500;
      res.status(status).json({ error: 'Failed to store resident photo: ' + err.message });
    }
  }

  router.delete('/api/residents/:residentId/photo', async (req, res) => {
    const residentId = safeResidentId(req.params.residentId);
    if (!residentId) {
      return res.status(400).json({ error: 'Invalid resident id' });
    }
    const slot = requestedResidentPhotoSlot(req);
    if (!slot) {
      return res.status(400).json({ error: 'Invalid resident photo slot' });
    }
    const targetPath = path.join(req.tPaths.notesDir, 'residents', residentId, `${slot}.jpg`);
    if (!pathInsideDir(targetPath, req.tPaths.notesDir)) {
      return res.status(400).json({ error: 'Invalid resident photo path' });
    }

    try {
      const result = await withBaselineMutationLock(`${req.tPaths.baselineJsonFile}.mutation-lock`, async () => {
      await lifecycleRepairFence(req.tPaths);
      let deleted = false;
      let deletedIdentity = null;
      const safeDir = existingSafeResidentPhotoDir(req.tPaths, residentId);
      if (!safeDir) {
        try {
          await clearBaselineResidentPhotoReference(req.tPaths, residentId, slot, { lockHeld: true });
        } catch (_) {}
        return { invalid: true };
      }
      let deletionBackup = null;
      if (safeDir.exists && fs.existsSync(targetPath)) {
        const stat = fs.lstatSync(targetPath);
        if (!stat.isFile() && !stat.isSymbolicLink()) {
          return { invalid: true };
        }
        deletionBackup = `${targetPath}.delete-${process.pid}-${Date.now()}.bak`;
        fs.renameSync(targetPath, deletionBackup);
        deletedIdentity = captureFileGeneration(fs, deletionBackup);
        deleted = true;
      }
      try {
        await clearBaselineResidentPhotoReference(req.tPaths, residentId, slot, { lockHeld: true });
      } catch (baselineErr) {
        if (baselineErr.authoritativeCommitted !== true) {
          if (deletionBackup && fs.existsSync(deletionBackup)) {
            if (!fs.existsSync(targetPath) && fileGenerationMatches(fs, deletionBackup, deletedIdentity)) fs.renameSync(deletionBackup, targetPath);
            else fs.unlinkSync(deletionBackup);
          }
          throw baselineErr;
        }
        logger.error('[resident photo] Baseline Markdown regeneration is required:', baselineErr);
      }
      if (deletionBackup && fs.existsSync(deletionBackup)) fs.unlinkSync(deletionBackup);
      return { deleted };
      });
      if (result.invalid) return res.status(400).json({ error: 'Invalid resident photo path' });
      res.json({ ok: true, resident_id: residentId, slot, deleted: result.deleted });
    } catch (err) {
      logger.error('[resident photo] Failed to delete profile photo:', err);
      res.status(500).json({ error: 'Failed to delete resident photo: ' + err.message });
    }
  });

  return router;
}

module.exports = { createResidentsRouter };
