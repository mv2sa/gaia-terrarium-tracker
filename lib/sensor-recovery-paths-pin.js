'use strict';

const { recoveryError, matchesPrivateFile } = require('./sensor-recovery-paths-guards');

function pinnedStat(fsImpl, fd) {
  let stat;
  try {
    stat = fsImpl.fstatSync(fd);
  } catch (_) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', 'Pinned recovery file descriptor is inaccessible.', 409);
  }
  return stat;
}

function assertPrivateDescriptor(fsImpl, fd, expectedDev, expectedIno, links, label) {
  const stat = pinnedStat(fsImpl, fd);
  if (!matchesPrivateFile(stat, expectedDev, expectedIno, links)) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', `${label} descriptor is unsafe or changed.`, 409);
  }
  return stat;
}

function pinPrivateFile(fsImpl, filePath, expectedDev, expectedIno, links, label) {
  let fd;
  try {
    fd = fsImpl.openSync(filePath, fsImpl.constants.O_RDONLY | fsImpl.constants.O_NOFOLLOW);
  } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'ENOENT')) {
      throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', `${label} path changed or is unsafe.`, 409);
    }
    throw err;
  }

  try {
    const stat = assertPrivateDescriptor(fsImpl, fd, expectedDev, expectedIno, links, label);
    assertPinnedPath(fsImpl, filePath, { fd, stat, label }, links);
    return { fd, stat, label };
  } catch (err) {
    fsImpl.closeSync(fd);
    throw err;
  }
}

function assertPinnedPath(fsImpl, filePath, pin, links) {
  const stat = pinnedStat(fsImpl, pin.fd);
  const current = fsImpl.lstatSync(filePath);
  if (!matchesPrivateFile(stat, stat.dev, stat.ino, links) ||
      !matchesPrivateFile(current, stat.dev, stat.ino, links)) {
    const context = pin.label === 'Database'
      ? 'Database file identity changed before validation or Database file was replaced during validation'
      : pin.label === 'Partial'
        ? 'Partial recovery database inode mismatch before validation or Partial recovery database was replaced during validation'
        : 'Allocation sidecar identity mismatch before validation or Allocation sidecar was replaced during validation';
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', `${context}; ${pin.label.toLowerCase()} path no longer names its pinned file.`, 409);
  }
  return current;
}

function closePin(fsImpl, pin) {
  if (!pin) return;
  const fd = pin.fd;
  pin.fd = null;
  if (fd !== null) fsImpl.closeSync(fd);
}

function closePins(fsImpl, pins) {
  let failure = null;
  for (const pin of pins) {
    try {
      closePin(fsImpl, pin);
    } catch (err) {
      if (!failure) failure = err;
    }
  }
  if (failure) throw failure;
}

function captureFileSeal(fsImpl, filePath, expectedDev, expectedIno, links) {
  let stat;
  try {
    stat = fsImpl.lstatSync(filePath, { bigint: true });
  } catch (_) {
    return null;
  }
  const numeric = value => typeof value === 'bigint' ? value : BigInt(value);
  if (stat.isSymbolicLink() || !stat.isFile() || (numeric(stat.mode) & 0o777n) !== 0o600n ||
      numeric(stat.uid) !== BigInt(process.getuid()) || numeric(stat.dev) !== BigInt(expectedDev) ||
      numeric(stat.ino) !== BigInt(expectedIno) || numeric(stat.nlink) !== BigInt(links)) return null;
  const field = value => value === undefined ? null : String(value);
  return Object.freeze({
    dev: field(stat.dev), ino: field(stat.ino), mode: field(stat.mode), uid: field(stat.uid),
    nlink: field(stat.nlink), size: field(stat.size), mtimeNs: field(stat.mtimeNs),
    ctimeNs: field(stat.ctimeNs), birthtimeNs: field(stat.birthtimeNs),
    mtimeMs: field(stat.mtimeMs), ctimeMs: field(stat.ctimeMs), birthtimeMs: field(stat.birthtimeMs)
  });
}

function matchesFileSeal(fsImpl, filePath, seal) {
  if (!seal) return false;
  let stat;
  try {
    stat = fsImpl.lstatSync(filePath, { bigint: true });
  } catch (_) {
    return false;
  }
  const numeric = value => typeof value === 'bigint' ? value : BigInt(value);
  if (stat.isSymbolicLink() || !stat.isFile() || (numeric(stat.mode) & 0o777n) !== 0o600n ||
      numeric(stat.uid) !== BigInt(process.getuid()) || numeric(stat.dev) !== BigInt(seal.dev) ||
      numeric(stat.ino) !== BigInt(seal.ino) || numeric(stat.nlink) !== BigInt(seal.nlink)) return false;
  const field = value => value === undefined ? null : String(value);
  return ['dev', 'ino', 'mode', 'uid', 'nlink', 'size', 'mtimeNs', 'ctimeNs', 'birthtimeNs', 'mtimeMs', 'ctimeMs', 'birthtimeMs']
    .every(key => field(stat[key]) === seal[key]);
}

function captureDataFingerprint(fsImpl, fd) {
  const stat = fsImpl.fstatSync(fd, { bigint: true });
  const field = value => value === undefined ? null : String(value);
  return Object.freeze({
    size: field(stat.size),
    mtimeNs: field(stat.mtimeNs),
    mtimeMs: field(stat.mtimeMs),
    mode: field(stat.mode),
    uid: field(stat.uid)
  });
}

function assertDataFingerprint(fsImpl, pin, fingerprint) {
  const current = captureDataFingerprint(fsImpl, pin.fd);
  if (Object.keys(fingerprint).some(key => current[key] !== fingerprint[key])) {
    throw recoveryError('SENSOR_RECOVERY_STORAGE_INSECURE', `${pin.label} contents changed after validation.`, 409);
  }
}

module.exports = {
  pinPrivateFile,
  assertPinnedPath,
  assertPrivateDescriptor,
  closePin,
  closePins,
  captureFileSeal,
  matchesFileSeal,
  captureDataFingerprint,
  assertDataFingerprint
};
