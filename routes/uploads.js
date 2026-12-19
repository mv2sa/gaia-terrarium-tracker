'use strict';

const express = require('express');
const { createUploadsService } = require('../lib/services/uploads');
const { resolveUploadTerrariumScope, ensureUploadDirectory } = require('../lib/resolve-upload-terrarium-scope');

function createUploadsRouter(deps) {
  const router = (deps.createRouter || express.Router)();
  const service = deps.service || createUploadsService(deps);
  const {
    fs, path, uploadSinglePhoto, rejectUnresolvedTerrariumUpload,
    isDemoTerrariumId = () => false, resolveDemoScope, explicitTerrariumId, invalidTerrariumId,
    commitWorkspaceUpload = ({ commitUpload }) => commitUpload(), logger,
    isLikelyJpeg = service.isLikelyJpeg,
    moveUploadWithoutOverwrite = service.moveUploadWithoutOverwrite,
    resolveUploadTakenDate = service.resolveUploadTakenDate,
    dateFactory = () => new Date()
  } = deps;
  const routes = new Set(deps.routes || ['upload', 'uploads-list']);

  async function storeUpload(req, res) {
    if (resolveUploadTerrariumScope(req, res, { explicitTerrariumId, invalidTerrariumId, isDemoTerrariumId, resolveDemoScope, rejectUnresolvedTerrariumUpload })) {
      req.cleanupTempUpload?.();
      return;
    }
    if (!req.file) return res.status(400).json({ error: req.uploadValidationError || 'No file uploaded' });
    const sourcePath = req.file.path;
    const cleanupSource = req.cleanupTempUpload || (() => { if (fs.existsSync(sourcePath)) fs.unlinkSync(sourcePath); });
    if (!isLikelyJpeg(sourcePath)) {
      try { cleanupSource(); }
      catch (err) { logger.error('[upload] Failed to clean up rejected non-JPEG file:', err); }
      return res.status(400).json({ code: 'INVALID_JPEG', error: 'Uploaded file is not a valid JPEG image.' });
    }
    let imagePath = req.file.path;
    const takenDate = await resolveUploadTakenDate({ filePath: imagePath, lastModifiedMs: req.body?.lastModified, demo: req.tPaths.demo === true });
    const filename = `uploaded_${takenDate.toISOString().replace(/[:.]/g, '-')}.jpg`;
    let staged, published;
    let publicationPossible = false;
    function publishUpload(approved, verifyGeneration) {
      publicationPossible = true;
      published = approved.publish ? approved.publish(verifyGeneration) : approved;
      try { fs.utimesSync(published.path, takenDate, takenDate); }
      catch (err) { logger.error('[upload] Failed to set utimes on file:', err); }
      return published;
    }
    try {
      // A replaceable workspace must not be recreated before its lifecycle fence.
      const workspace = req.tPaths.demo && req.tPaths.workspaceRoot;
      const preparedDir = workspace ? null : ensureUploadDirectory(req.tPaths, deps);
      const approved = await commitWorkspaceUpload({ tPaths: req.tPaths, stagedPath: imagePath,
        commitUpload: () => {
          const targetDir = preparedDir || ensureUploadDirectory(req.tPaths, deps);
          publicationPossible = true;
          staged = moveUploadWithoutOverwrite(sourcePath, targetDir, filename, {
            deferPublication: true, cleanupSource, ownsSource: req.ownsTempUpload
          });
          publicationPossible = !staged.publish;
          return staged;
        },
        rollbackUpload: candidate => { if (candidate === staged) staged?.cleanup?.(); },
        publishUpload
      });
      if (workspace && !published) throw new Error('Workspace publication was not confirmed');
      const moved = published || publishUpload(approved);
      imagePath = moved.path;
      req.file.path = moved.path;
      req.file.filename = moved.filename;
    } catch (err) {
      logger.error('[upload] Failed to rename/move uploaded file:', err);
      try { cleanupSource(); }
      catch (cleanupErr) { logger.error('[upload] Failed to clean up staging file after move failure:', cleanupErr); }
      if (err.code === 'UPLOAD_HARD_LINK_UNAVAILABLE' && err.uploadNotStored === true) {
        return res.status(500).json({ code: err.code, error: err.message, retryable: false });
      }
      const status = err.code === 'DEMO_WORKSPACE_OVERSIZED' ? 413 : err.code === 'DEMO_WORKSPACE_STALE' ? 409 : 500;
      const retryable = status === 500 && (!publicationPossible || err.uploadNotStored === true);
      return res.status(status).json({ error: 'Failed to store uploaded photo safely: ' + err.message,
        ...(retryable ? { code: 'UPLOAD_NOT_STORED', retryable: true } : {}) });
    } finally { staged?.cleanup?.(); }
    const basename = path.basename(imagePath);
    return res.json({ success: true, filename: basename,
      url: `/api/images/uploaded/${encodeURIComponent(basename)}?terrarium=${encodeURIComponent(req.tPaths.terrariumId)}`,
      taken_at: takenDate.toISOString(), uploaded_at: dateFactory().toISOString() });
  }
  if (routes.has('upload')) {
    if (!deps.runtimeLifecycle) router.post('/api/upload', uploadSinglePhoto, storeUpload);
    else router.post('/api/upload', uploadSinglePhoto, (req, res, next) => {
      try {
        const operation = deps.runtimeLifecycle.run('upload', async () => {
          // Multer has finished writing. Its response cleanup must not unlink the
          // staged original while EXIF or the accepted commit still consumes it.
          if (req.cleanupTempUpload) {
            res.removeListener('finish', req.cleanupTempUpload);
            res.removeListener('close', req.cleanupTempUpload);
          }
          try { return await storeUpload(req, res); }
          finally { await req.cleanupTempUpload?.(); }
        });
        return operation.catch(next);
      } catch (error) { next(error); }
    });
  }

  if (routes.has('uploads-list')) router.get('/api/uploads', (req, res) => {
    try { return res.json(service.listUploads(req.tPaths)); }
    catch (err) {
      logger.error('Error listing uploads:', err);
      return res.status(500).json({ error: 'Failed to list uploads: ' + err.message });
    }
  });
  return router;
}

module.exports = { createUploadsRouter };
