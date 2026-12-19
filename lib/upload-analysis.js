'use strict';

const crypto = require('crypto');
const { ensureUploadDirectory } = require('./resolve-upload-terrarium-scope');

// Retained raw artifact copy only. No analyzer, provider, observation writes,
// background scheduler, or processing-state registry is constructed here.
function createResidentUploadArtifact(deps) {
  const { fs, path, getLocalDateStr, moveUploadWithoutOverwrite, logger = console } = deps;
  return function createArtifact({ tPaths, residentPhotoPath, takenDate }) {
    const artifactDate = takenDate || new Date();
    const newFilename = `uploaded_${artifactDate.toISOString().replace(/[:.]/g, '-')}.jpg`;
    const targetDir = ensureUploadDirectory(tPaths, deps);
    const tmpCopy = path.join(targetDir, `.resident-upload-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.tmp`);
    fs.copyFileSync(residentPhotoPath, tmpCopy);
    let moved;
    try {
      moved = moveUploadWithoutOverwrite(tmpCopy, targetDir, newFilename);
    } finally {
      try {
        if (fs.existsSync(tmpCopy)) fs.unlinkSync(tmpCopy);
      } catch (_) {}
    }
    try {
      fs.utimesSync(moved.path, artifactDate, artifactDate);
    } catch (err) {
      logger.error('[resident upload artifact] Failed to set utimes on file:', err);
    }
    return {
      filename: moved.filename, path: moved.path, image_time: artifactDate.toISOString(),
      image_url: `/api/images/uploaded/${encodeURIComponent(moved.filename)}?terrarium=${encodeURIComponent(tPaths.terrariumId)}`,
      date: getLocalDateStr(artifactDate)
    };
  };
}

module.exports = { createResidentUploadArtifact };
