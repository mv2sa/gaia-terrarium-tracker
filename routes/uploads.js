'use strict';

const express = require('express');
const { createUploadsService } = require('../lib/services/uploads');
const { resolveUploadTerrariumScope } = require('../lib/resolve-upload-terrarium-scope');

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
    if (!isLikelyJpeg(req.file.path)) {
      try { if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path); }
      catch (err) { logger.error('[upload] Failed to clean up rejected non-JPEG file:', err); }
      return res.status(400).json({ error: 'Uploaded file is not a valid JPEG image.' });
    }
    let imagePath = req.file.path;
    const takenDate = await resolveUploadTakenDate({ filePath: imagePath, lastModifiedMs: req.body?.lastModified, demo: req.tPaths.demo === true });
    const filename = `uploaded_${takenDate.toISOString().replace(/[:.]/g, '-')}.jpg`;
    const targetDir = req.tPaths.photosDir;
    try {
      if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });
      const moved = await commitWorkspaceUpload({ tPaths: req.tPaths, stagedPath: imagePath,
        commitUpload: () => moveUploadWithoutOverwrite(imagePath, targetDir, filename),
        rollbackUpload: movedUpload => { if (movedUpload?.path && fs.existsSync(movedUpload.path)) fs.unlinkSync(movedUpload.path); }
      });
      imagePath = moved.path;
      req.file.path = moved.path;
      req.file.filename = moved.filename;
    } catch (err) {
      logger.error('[upload] Failed to rename/move uploaded file:', err);
      try { if (fs.existsSync(imagePath)) fs.unlinkSync(imagePath); }
      catch (cleanupErr) { logger.error('[upload] Failed to clean up staging file after move failure:', cleanupErr); }
      const status = err.code === 'DEMO_WORKSPACE_OVERSIZED' ? 413 : err.code === 'DEMO_WORKSPACE_STALE' ? 409 : 500;
      return res.status(status).json({ error: 'Failed to store uploaded photo safely: ' + err.message });
    }
    try { fs.utimesSync(imagePath, takenDate, takenDate); }
    catch (err) { logger.error('[upload] Failed to set utimes on file:', err); }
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
