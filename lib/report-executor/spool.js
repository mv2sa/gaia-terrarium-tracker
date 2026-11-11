'use strict';

const crypto = require('crypto');

const ALLOWED_FILE_NAMES = new Set([
  'artifact.bin',
  'wire.json',
  'projection.json',
  'manifest.json'
]);

function validateJobId(jobId) {
  if (typeof jobId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(jobId)) {
    throw Object.assign(new Error('Invalid jobId for spooling'), { code: 'REPORT_SAVE_FAILED' });
  }
}

function validateFileName(fileName) {
  if (typeof fileName !== 'string' || !ALLOWED_FILE_NAMES.has(fileName)) {
    throw Object.assign(new Error(`Invalid spool fileName: ${fileName}`), { code: 'REPORT_SAVE_FAILED' });
  }
}

function createJobSpool({ spoolRoot, jobId, fs, path }) {
  validateJobId(jobId);
  if (typeof spoolRoot !== 'string' || !spoolRoot.trim()) {
    throw Object.assign(new Error('Invalid spoolRoot'), { code: 'REPORT_SAVE_FAILED' });
  }
  const jobDir = path.join(spoolRoot, jobId);
  fs.mkdirSync(jobDir, { mode: 0o700 });
  const stat = fs.lstatSync(jobDir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o700 ||
      stat.uid !== process.getuid() || fs.realpathSync(jobDir) !== jobDir) {
    throw Object.assign(new Error('Report spool allocation is unsafe.'), { code: 'REPORT_SAVE_FAILED' });
  }
  return {
    jobDir,
    dev: stat.dev,
    ino: stat.ino
  };
}

function createExclusiveSpoolFile({ jobDir, fileName, fs, path }) {
  validateFileName(fileName);
  const filePath = path.join(jobDir, fileName);
  return fs.openSync(
    filePath,
    fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY |
    fs.constants.O_NOFOLLOW | (fs.constants.O_NONBLOCK || 0),
    0o600
  );
}

function writeSpoolFileWithHash({ jobDir, fileName, buffer, fs, path, cryptoImpl = crypto }) {
  validateFileName(fileName);
  if (!Buffer.isBuffer(buffer)) {
    throw Object.assign(new Error('Buffer required for spool file write'), { code: 'REPORT_SAVE_FAILED' });
  }
  const filePath = path.join(jobDir, fileName);
  const fd = createExclusiveSpoolFile({ jobDir, fileName, fs, path });
  const hasher = cryptoImpl.createHash('sha256');

  try {
    let offset = 0;
    while (offset < buffer.length) {
      const written = fs.writeSync(fd, buffer, offset, buffer.length - offset);
      if (!Number.isSafeInteger(written) || written <= 0) {
        throw Object.assign(new Error('Failed writing buffer to spool file'), { code: 'REPORT_SAVE_FAILED' });
      }
      offset += written;
    }
    hasher.update(buffer);
    fs.fsyncSync(fd);
    return {
      name: fileName,
      size: buffer.length,
      sha256: hasher.digest('hex'),
      filePath
    };
  } finally {
    try { fs.closeSync(fd); } catch (_) {}
  }
}

function cleanupJobSpool({ jobDir, expectedDev, expectedIno, createdFiles, fs, path }) {
  if (!jobDir || typeof jobDir !== 'string') return;
  try {
    const stat = fs.lstatSync(jobDir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return;
    if (expectedDev !== undefined && expectedIno !== undefined) {
      if (stat.dev !== expectedDev || stat.ino !== expectedIno) {
        return;
      }
    }
  } catch (_) {
    return;
  }

  const filesToRemove = Array.isArray(createdFiles) && createdFiles.length > 0
    ? createdFiles
    : Array.from(ALLOWED_FILE_NAMES);

  for (const fileName of filesToRemove) {
    try {
      const filePath = path.join(jobDir, fileName);
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    } catch (_) {}
  }
  try {
    if (fs.existsSync(jobDir)) {
      fs.rmdirSync(jobDir);
    }
  } catch (_) {}
}

module.exports = {
  createJobSpool,
  createExclusiveSpoolFile,
  writeSpoolFileWithHash,
  cleanupJobSpool
};
