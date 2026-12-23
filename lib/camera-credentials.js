'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const TERRARIUM_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;

function cameraCredentialError(code, message, cause) {
  const err = new Error(message);
  err.code = code;
  if (cause) err.cause = cause;
  return err;
}

function normalizeFingerprint(fp) {
  if (typeof fp !== 'string') return '';
  return fp.replace(/[:\s-]/g, '').toLowerCase();
}

function validateTerrariumId(terrariumId) {
  if (typeof terrariumId !== 'string' || !terrariumId || terrariumId.length > 64 || !TERRARIUM_ID_PATTERN.test(terrariumId)) {
    throw cameraCredentialError('CAMERA_CREDENTIAL_INVALID', 'Terrarium id is invalid.');
  }
}

function validateAuthDir(authDir) {
  if (typeof authDir !== 'string' || !authDir.trim()) {
    throw cameraCredentialError('CAMERA_CREDENTIAL_INVALID', 'authDir is required.');
  }
}

function validateCredentialString(value, name, code = 'CAMERA_CREDENTIAL_INVALID') {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) {
    throw cameraCredentialError(code, `${name} must be a non-empty string with length <= 256.`);
  }
  if (/[\x00-\x1F\x7F]/.test(value)) {
    throw cameraCredentialError(code, `${name} must not contain control characters.`);
  }
}

function validatePort(port) {
  const val = port === undefined || port === null ? 443 : Number(port);
  if (!Number.isInteger(val) || val < 1 || val > 65535) {
    throw cameraCredentialError('CAMERA_CREDENTIAL_INVALID', 'port must be an integer between 1 and 65535.');
  }
  return val;
}

function validateChannel(channel) {
  const val = channel === undefined || channel === null ? 0 : Number(channel);
  if (!Number.isInteger(val) || val < 0) {
    throw cameraCredentialError('CAMERA_CREDENTIAL_INVALID', 'channel must be an integer >= 0.');
  }
  return val;
}

function validateFingerprint(pinnedFingerprint) {
  if (pinnedFingerprint === undefined || pinnedFingerprint === null || pinnedFingerprint === '') {
    return '';
  }
  if (typeof pinnedFingerprint !== 'string') {
    throw cameraCredentialError('CAMERA_CREDENTIAL_INVALID', 'pinnedFingerprint must be a string or empty.');
  }
  const normalized = normalizeFingerprint(pinnedFingerprint);
  if (normalized.length !== 0 && !/^[0-9a-f]{64}$/.test(normalized)) {
    throw cameraCredentialError('CAMERA_CREDENTIAL_INVALID', 'pinnedFingerprint must be a 64-character hex SHA-256 string or empty.');
  }
  return normalized;
}

const ALLOWED_SNAPSHOT_QUALITIES = new Set(['720p', '1080p', '4k']);
const DEFAULT_SNAPSHOT_QUALITY = '720p';

function validateSnapshotQuality(snapshotQuality) {
  if (snapshotQuality === undefined || snapshotQuality === null || snapshotQuality === '') {
    return DEFAULT_SNAPSHOT_QUALITY;
  }
  if (typeof snapshotQuality !== 'string' || !ALLOWED_SNAPSHOT_QUALITIES.has(snapshotQuality.trim())) {
    throw cameraCredentialError('CAMERA_CREDENTIAL_INVALID', 'snapshotQuality must be one of: 720p, 1080p, 4k.');
  }
  return snapshotQuality.trim();
}

function cameraCredentialFile(authDir, terrariumId, pathImpl = path) {
  validateAuthDir(authDir);
  validateTerrariumId(terrariumId);
  return pathImpl.join(authDir, 'camera-credentials', `${terrariumId}.json`);
}

function writeCameraLiveConfig({
  authDir,
  terrariumId,
  host,
  port = 443,
  channel = 0,
  username,
  password,
  pinnedFingerprint = '',
  snapshotQuality = '720p',
  fs: fsImpl = fs,
  path: pathImpl = path
}) {
  validateAuthDir(authDir);
  validateTerrariumId(terrariumId);

  if (host !== undefined) {
    validateCredentialString(host, 'host');
  } else {
    throw cameraCredentialError('CAMERA_CREDENTIAL_INVALID', 'host must be a non-empty string with length <= 256.');
  }

  const validPort = validatePort(port);
  const validChannel = validateChannel(channel);
  validateCredentialString(username, 'username');
  validateCredentialString(password, 'password');
  const validFingerprint = validateFingerprint(pinnedFingerprint);
  const validQuality = validateSnapshotQuality(snapshotQuality);

  const dir = pathImpl.join(authDir, 'camera-credentials');
  let existing;
  try {
    existing = fsImpl.lstatSync(dir);
  } catch (error) {
    if (error.code === 'ENOENT') {
      existing = null;
    } else {
      throw cameraCredentialError('CAMERA_CREDENTIAL_STORAGE_INSECURE', 'Credential directory inspection failed.', error);
    }
  }

  if (existing && (existing.isSymbolicLink() || !existing.isDirectory())) {
    throw cameraCredentialError('CAMERA_CREDENTIAL_STORAGE_INSECURE', 'Credential directory is unsafe.');
  }
  if (!existing) {
    fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  fsImpl.chmodSync(dir, 0o700);

  const target = cameraCredentialFile(authDir, terrariumId, pathImpl);

  let targetExisting;
  try {
    targetExisting = fsImpl.lstatSync(target);
  } catch (error) {
    if (error.code === 'ENOENT') {
      targetExisting = null;
    } else {
      throw cameraCredentialError('CAMERA_CREDENTIAL_STORAGE_INSECURE', 'Camera credential target inspection failed.', error);
    }
  }
  if (targetExisting && (targetExisting.isSymbolicLink() || !targetExisting.isFile())) {
    throw cameraCredentialError('CAMERA_CREDENTIAL_STORAGE_INSECURE', 'Camera credential file is unsafe.');
  }

  const payload = JSON.stringify({
    host: host.trim(),
    port: validPort,
    channel: validChannel,
    username: username.trim(),
    password,
    pinnedFingerprint: validFingerprint,
    snapshotQuality: validQuality
  });
  const nonce = crypto.randomBytes(8).toString('hex');
  const tempFile = pathImpl.join(dir, `.${terrariumId}.${nonce}.tmp`);

  try {
    fsImpl.writeFileSync(tempFile, payload, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    fsImpl.chmodSync(tempFile, 0o600);
    const tempStat = fsImpl.lstatSync(tempFile);
    if (tempStat.isSymbolicLink() || !tempStat.isFile() || (tempStat.mode & 0o777) !== 0o600) {
      throw cameraCredentialError('CAMERA_CREDENTIAL_STORAGE_INSECURE', 'Camera credential temp file is unsafe.');
    }
    fsImpl.renameSync(tempFile, target);
  } catch (error) {
    try {
      fsImpl.unlinkSync(tempFile);
    } catch (_) {}
    if (error.code === 'CAMERA_CREDENTIAL_STORAGE_INSECURE') throw error;
    throw cameraCredentialError('CAMERA_CREDENTIAL_STORAGE_INSECURE', 'Camera credential write failed.', error);
  }

  fsImpl.chmodSync(target, 0o600);
  const stat = fsImpl.lstatSync(target);
  if (stat.isSymbolicLink() || !stat.isFile() || (stat.mode & 0o777) !== 0o600) {
    throw cameraCredentialError('CAMERA_CREDENTIAL_STORAGE_INSECURE', 'Camera credential file is unsafe.');
  }

  return {
    terrariumId,
    path: target,
    config: {
      host: host.trim(),
      port: validPort,
      channel: validChannel,
      username: username.trim(),
      pinnedFingerprint: validFingerprint,
      snapshotQuality: validQuality
    }
  };
}

function readCameraLiveConfig(options) {
  return readCameraFile(options, false);
}

// Cleanup validates the inactive artifact without making its contents
// available through the live configuration reader.
function validateInactiveCamera(options) {
  if (!readCameraFile(options, true)) throw cameraCredentialError('CAMERA_CREDENTIAL_STORAGE_INSECURE', 'Camera file changed.');
}

function readCameraFile({ authDir, terrariumId, fs: fsImpl = fs, path: pathImpl = path }, inactive) {
  cameraCredentialFile(authDir, terrariumId, pathImpl);
  const dir = pathImpl.join(authDir, 'camera-credentials');
  let dirFd;
  let fd;
  let content;
  const constants = fsImpl.constants || fs.constants;

  try {
    dirFd = fsImpl.openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const dirStat = fsImpl.fstatSync(dirFd);
    if (!dirStat.isDirectory() || (dirStat.mode & 0o777) !== 0o700) {
      throw cameraCredentialError('CAMERA_CREDENTIAL_STORAGE_INSECURE', 'Camera credential directory is unsafe.');
    }
    const name = inactive ? `.${terrariumId}.json.disconnecting` : `${terrariumId}.json`;
    const boundTarget = `/proc/self/fd/${dirFd}/${name}`;
    fd = fsImpl.openSync(boundTarget, constants.O_RDONLY | constants.O_NOFOLLOW);
    const value = fsImpl.fstatSync(fd);
    if (!value.isFile() || (value.mode & 0o777) !== 0o600) {
      throw cameraCredentialError('CAMERA_CREDENTIAL_STORAGE_INSECURE', 'Camera credential file is unsafe.');
    }
    if (value.size === 0 || value.size > 8192) {
      throw cameraCredentialError('CAMERA_CREDENTIAL_STORAGE_INSECURE', 'Camera credential file size is invalid.');
    }
    content = fsImpl.readFileSync(fd, 'utf8');
  } catch (error) {
    if (error.code === 'CAMERA_CREDENTIAL_STORAGE_INSECURE') throw error;
    if (error.code === 'ENOENT') return null;
    if (error.code === 'ELOOP') {
      throw cameraCredentialError('CAMERA_CREDENTIAL_STORAGE_INSECURE', 'Camera credential file or directory is unsafe.', error);
    }
    throw cameraCredentialError('CAMERA_CREDENTIAL_STORAGE_INSECURE', 'Camera credential read failed.', error);
  } finally {
    let closeError;
    if (fd !== undefined) {
      try {
        fsImpl.closeSync(fd);
      } catch (error) {
        if (content !== undefined) {
          closeError = cameraCredentialError('CAMERA_CREDENTIAL_STORAGE_INSECURE', 'Camera credential file close failed.', error);
        }
      }
    }
    if (dirFd !== undefined) {
      try {
        fsImpl.closeSync(dirFd);
      } catch (error) {
        if (content !== undefined && !closeError) {
          closeError = cameraCredentialError('CAMERA_CREDENTIAL_STORAGE_INSECURE', 'Camera credential directory close failed.', error);
        }
      }
    }
    if (closeError) {
      throw closeError;
    }
  }

  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch (err) {
    throw cameraCredentialError('CAMERA_CREDENTIAL_STORAGE_INSECURE', 'Camera credential file content is not valid JSON.', err);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw cameraCredentialError('CAMERA_CREDENTIAL_STORAGE_INSECURE', 'Camera credential file format is invalid.');
  }

  // Safe migration: if this is an IR-01 legacy file with only { username, password },
  // treat missing host as unconfigured rather than crashing.
  validateCredentialString(parsed.username, 'username', 'CAMERA_CREDENTIAL_STORAGE_INSECURE');
  validateCredentialString(parsed.password, 'password', 'CAMERA_CREDENTIAL_STORAGE_INSECURE');

  const host = typeof parsed.host === 'string' ? parsed.host.trim() : '';
  const port = Number.isInteger(parsed.port) && parsed.port >= 1 && parsed.port <= 65535 ? parsed.port : 443;
  const channel = Number.isInteger(parsed.channel) && parsed.channel >= 0 ? parsed.channel : 0;
  const username = parsed.username.trim();
  const password = parsed.password;
  const pinnedFingerprint = typeof parsed.pinnedFingerprint === 'string' ? normalizeFingerprint(parsed.pinnedFingerprint) : '';
  const snapshotQuality = typeof parsed.snapshotQuality === 'string' && ALLOWED_SNAPSHOT_QUALITIES.has(parsed.snapshotQuality.trim())
    ? parsed.snapshotQuality.trim()
    : DEFAULT_SNAPSHOT_QUALITY;

  return {
    host,
    port,
    channel,
    username,
    password,
    pinnedFingerprint,
    snapshotQuality,
    configured: Boolean(host && username && password)
  };
}

function deleteCameraLiveConfig({ authDir, terrariumId, fs: fsImpl = fs, path: pathImpl = path }) {
  const target = cameraCredentialFile(authDir, terrariumId, pathImpl);
  let stat;
  try {
    stat = fsImpl.lstatSync(target);
  } catch (error) {
    if (error.code === 'ENOENT') return { terrariumId, deleted: false };
    throw cameraCredentialError('CAMERA_CREDENTIAL_STORAGE_INSECURE', 'Camera credential inspection failed.', error);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw cameraCredentialError('CAMERA_CREDENTIAL_STORAGE_INSECURE', 'Camera credential file is unsafe.');
  }
  try {
    fsImpl.unlinkSync(target);
  } catch (error) {
    if (error.code === 'ENOENT') return { terrariumId, deleted: false };
    throw cameraCredentialError('CAMERA_CREDENTIAL_STORAGE_INSECURE', 'Camera credential deletion failed.', error);
  }
  return { terrariumId, deleted: true };
}

function cameraLiveConfigExists({ authDir, terrariumId, fs: fsImpl = fs, path: pathImpl = path }) {
  const target = cameraCredentialFile(authDir, terrariumId, pathImpl);
  let stat;
  try {
    stat = fsImpl.lstatSync(target);
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw cameraCredentialError('CAMERA_CREDENTIAL_STORAGE_INSECURE', 'Camera credential inspection failed.', error);
  }
  if (stat.isSymbolicLink() || !stat.isFile() || (stat.mode & 0o777) !== 0o600) {
    throw cameraCredentialError('CAMERA_CREDENTIAL_STORAGE_INSECURE', 'Camera credential file is unsafe.');
  }
  return true;
}

module.exports = {
  cameraCredentialFile,
  cameraConfigFile: cameraCredentialFile,
  writeCameraLiveConfig,
  readCameraLiveConfig,
  validateInactiveCamera,
  deleteCameraLiveConfig,
  cameraLiveConfigExists,
  cameraCredentialError,
  normalizeFingerprint
};
