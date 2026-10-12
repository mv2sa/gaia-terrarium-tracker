'use strict';
const { parseMultipart } = require('../runtime-multipart');
const { MAX_BACKUP_UPLOAD_BYTES } = require('../backup-upload-limit');

function createBackupService(deps) {
  const {
    multer
  } = deps;

  const restoreArchiveUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_BACKUP_UPLOAD_BYTES, files: 1 }
  }).single('archive');

  function parseRestoreArchiveUpload(req, res, next) {
    if (!req.is('multipart/form-data')) return next();
    return parseMultipart(restoreArchiveUpload, req, res, err => {
      if (err) {
        return res.status(400).json({
          error: err.code === 'LIMIT_FILE_SIZE'
            ? 'Backup archive is too large for restore preview/apply.'
            : 'Failed to read backup archive upload.',
          code: err.code || 'RESTORE_ARCHIVE_UPLOAD_FAILED'
        });
      }
      return next();
    });
  }

  return {
    parseRestoreArchiveUpload
  };
}

module.exports = { createBackupService };
