const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const multer = require('multer');
const { pipeline } = require('node:stream');
const { parseMultipart, retainMultipartFile, createMultipartCleanup } = require('./runtime-multipart');
const { sameUploadFile } = require('./upload-file-identity');

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

// Helpers
function getLocalDateStr(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const year = date.getFullYear();
  const month = pad(date.getMonth() + 1);
  const day = pad(date.getDate());
  return `${year}-${month}-${day}`;
}

// Multer Storage Configuration
function createUploadMiddleware(UPLOAD_DIR, { runtimeLifecycle } = {}) {
  const cleanup = createMultipartCleanup(target => {
    if (typeof target === 'string') fs.unlinkSync(target);
    else if (sameUploadFile(fs, target.path, target.identity)) fs.unlinkSync(target.path);
  }, 'upload:staging-cleanup');
  cleanup.register(runtimeLifecycle);
  const storageOptions = {
    destination: (req, file, cb) => {
      const workspaceKey = req?.tPaths?.demo === true ? req.tPaths.workspaceKey : null;
      const destination = workspaceKey
        ? path.join(UPLOAD_DIR, 'demo', workspaceKey)
        : UPLOAD_DIR;
      try {
        fs.mkdirSync(destination, { recursive: true });
        // _handleFile always receives Multer's request object; filename runs
        // only after this destination callback succeeds for that same request.
        req.uploadStagingDir = destination;
        cb(null, destination);
      } catch (err) {
        cb(err);
      }
    },
    filename: (req, file, cb) => {
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      const filename = `uploaded_${timestamp}-${crypto.randomUUID()}.jpg`;
      cb(null, filename);
    }
  };
  const storage = {
    _handleFile(req, file, callback) {
      storageOptions.destination(req, file, (error, destination) => {
        if (error) return callback(error);
        storageOptions.filename(req, file, (error, filename) => {
          const target = path.join(destination, filename);
          const output = fs.createWriteStream(target, { flags: 'wx' });
          output.once('open', fd => {
            try {
              req.uploadOwner = { path: target, identity: fs.fstatSync(fd, { bigint: true }) };
              req.tempUploadPath = target;
            } catch (err) { output.destroy(err); }
          });
          // pipeline waits for the actual file descriptor close on abort/error.
          retainMultipartFile(req, new Promise(resolve => {
            pipeline(file.stream, output, error => {
              callback(error, { destination, filename, path: target, size: output.bytesWritten });
              resolve();
            });
          }));
        });
      });
    },
    _removeFile(req, file, callback) { callback(cleanup.cleanup(req.uploadOwner || file.path)); }
  };

  const upload = multer({
    storage,
    limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 },
    fileFilter: (req, file, cb) => {
      if (file.mimetype !== 'image/jpeg') {
        req.uploadValidationError = 'Only JPEG photo uploads are supported.';
        return cb(null, false);
      }
      return cb(null, true);
    }
  });

  function parse(req, res, next) {
    const runtime = runtimeLifecycle || req.runtimeLifecycle;
    cleanup.register(runtime);
    let parsed = req;
    req.ownsTempUpload = target => parsed.uploadOwner?.path === target && sameUploadFile(fs, target, parsed.uploadOwner.identity);
    req.cleanupTempUpload = () => {
      const error = cleanup.cleanup(parsed.uploadOwner || req.tempUploadPath);
      if (error) console.error(`[upload] Failed to clean up staging file: ${error.message}`);
    };
    const work = () => parseMultipart((input, response, done) => {
      parsed = input;
      upload.single('photo')(input, response, done);
    }, req, res, (err) => {
      if (err) {
        req.cleanupTempUpload();
        if (err.code === 'LIMIT_FILE_SIZE') {
          return res.status(413).json({ code: 'UPLOAD_TOO_LARGE', error: 'Choose a JPEG up to 25 MiB.' });
        }
        return next(err);
      }
      if (!runtime) {
        res.on('finish', req.cleanupTempUpload);
        res.on('close', req.cleanupTempUpload);
      }
      return next();
    });
    return runtime ? runtime.run('multipart-photo', work) : work();
  }
  return parse;
}

module.exports = {
  getLocalDateStr,
  createUploadMiddleware
};
