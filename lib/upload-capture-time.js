'use strict';

// Compatibility helpers shared by the retained gallery and the streaming timeline.
function captureTimestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  const instant = new Date(value);
  const civilDate = new Date(`${value.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(instant.getTime()) || !Number.isFinite(civilDate.getTime()) || civilDate.toISOString().slice(0, 10) !== value.slice(0, 10)) return null;
  return instant.toISOString();
}

function createUploadCaptureTime({ path }) {
  function safeUploadedFilename(filename) {
    const value = String(filename || '');
    if (value !== path.basename(value)) return null;
    return /^uploaded_[A-Za-z0-9_.-]+\.jpe?g$/i.test(value) ? value : null;
  }

  function uploadedIdentity(image, tPaths) {
    if (typeof image !== 'string' || image.includes('\\') || image.split('/').some(part => part === '..' || part === '.')) return null;
    const filename = safeUploadedFilename(path.basename(image));
    if (!filename) return null;
    if (image === filename || image === path.join(tPaths.photosDir, filename)) return filename;
    // A restored old root is compatible only with this enclosure's canonical suffix.
    if (path.isAbsolute(image) && typeof tPaths.terrariumId === 'string' &&
        /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(tPaths.terrariumId) &&
        image.endsWith(`/${tPaths.terrariumId}/photos/${filename}`)) return filename;
    return null;
  }
  return { safeUploadedFilename, uploadedIdentity };
}

function filenameCaptureTime(filename) {
  const match = filename.match(/^uploaded_(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z(?:-\d+)?\.jpe?g$/i);
  return match ? captureTimestamp(`${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`) : null;
}

module.exports = { captureTimestamp, createUploadCaptureTime, filenameCaptureTime };
