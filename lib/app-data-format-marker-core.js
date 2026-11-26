'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { fsyncDirectory } = require('./atomic-write');

const FILE = 'app-data-format.json';
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const RESTORE_SOURCE = 'verified_isolated_backup_restore';
const FRESH_SOURCE = 'fresh_source_install';

function fail(message, code = 'APP_DATA_FORMAT_MARKER_INVALID') {
  throw Object.assign(new Error(message), { code });
}

function markerPath(stateDir) { return path.join(path.resolve(stateDir), FILE); }

function canonicalUtc(value) {
  if (typeof value !== 'string' || !UTC.test(value)) return false;
  const date = new Date(value);
  return !Number.isNaN(date.valueOf()) && date.toISOString() === value;
}

function validateMarker(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.schema_version !== 1 ||
      ![1, 2].includes(value.app_data_format_version) || !canonicalUtc(value.initialized_at)) {
    fail('App data format marker is malformed or unsupported.');
  }
  if (value.initialized_from === FRESH_SOURCE) {
    const keys = Object.keys(value).sort();
    if (value.app_data_format_version !== 2 ||
        keys.join(',') !== 'app_data_format_version,initialized_at,initialized_from,schema_version') {
      fail('Fresh source marker is malformed.');
    }
    return value;
  }
  if (value.app_data_format_version === 2) {
    if (value.initialized_from === RESTORE_SOURCE) {
      if (typeof value.restore_operation_id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value.restore_operation_id) ||
          typeof value.restore_point_binding !== 'string' || !/^[a-f0-9]{64}$/.test(value.restore_point_binding)) {
        fail('Format-2 marker restore binding is invalid.');
      }
    } else if (typeof value.migration_operation_id !== 'string' ||
      !/^[-a-f0-9]{36}$/.test(value.migration_operation_id) ||
      typeof value.migration_plan_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.migration_plan_sha256)) {
      fail('Format-2 marker migration binding is invalid.');
    }
  }
  return value;
}

function privateRoot(stateDir, fsImpl = fs, requireRuntimeOwner = false) {
  if (typeof stateDir !== 'string' || !stateDir) fail('Marker state directory is unsafe.');
  const root = path.resolve(stateDir);
  const stat = fsImpl.lstatSync(root);
  if (stat.isSymbolicLink() || !stat.isDirectory() || (stat.mode & 0o777) !== 0o700 ||
      fsImpl.realpathSync(root) !== root) fail('Marker state directory is unsafe.');
  if (requireRuntimeOwner && (stat.uid !== 10001 || stat.gid !== 10001)) {
    fail('Marker state directory must belong to runtime UID/GID 10001.');
  }
  return { root, stat };
}

function readRaw(root, fsImpl = fs) {
  const file = markerPath(root);
  const fd = fsImpl.openSync(file, fsImpl.constants.O_RDONLY | (fsImpl.constants.O_NOFOLLOW || 0));
  try {
    const stat = fsImpl.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600 || stat.size > 65536) {
      fail('Marker path is unsafe.');
    }
    const bytes = fsImpl.readFileSync(fd);
    if (bytes.length !== stat.size || bytes.length > 65536) fail('Marker metadata size changed or exceeds its bound.');
    const text = bytes.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(bytes)) fail('Marker is not valid UTF-8.');
    return { bytes, value: validateMarker(JSON.parse(text)) };
  } finally { fsImpl.closeSync(fd); }
}

function readMarker({ stateDir, fsImpl = fs } = {}) {
  const { root } = privateRoot(stateDir, fsImpl);
  try { return readRaw(root, fsImpl).value; }
  catch (error) {
    if (error && error.code === 'ENOENT') fail('App data format marker is missing.', 'APP_DATA_FORMAT_MARKER_MISSING');
    throw error;
  }
}

function writeExclusive(file, bytes, owner, fsImpl = fs) {
  const flags = fsImpl.constants.O_CREAT | fsImpl.constants.O_EXCL | fsImpl.constants.O_WRONLY |
    (fsImpl.constants.O_NOFOLLOW || 0);
  const fd = fsImpl.openSync(file, flags, 0o600);
  try {
    if (typeof fsImpl.fchownSync === 'function') fsImpl.fchownSync(fd, owner.uid, owner.gid);
    fsImpl.fchmodSync(fd, 0o600);
    fsImpl.writeFileSync(fd, bytes);
    fsImpl.fsyncSync(fd);
  } finally { fsImpl.closeSync(fd); }
}

function renderFormat2RestoreMarker({ restoreOperationId, restoreInstant, pointBinding } = {}) {
  if (typeof restoreOperationId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(restoreOperationId)) {
    fail('Marker restore operation ID is invalid.');
  }
  if (!canonicalUtc(restoreInstant)) fail('Marker restore instant is not canonical UTC.');
  if (typeof pointBinding !== 'string' || !/^[a-f0-9]{64}$/.test(pointBinding)) fail('Marker restore point binding is invalid.');
  const value = {
    schema_version: 1,
    app_data_format_version: 2,
    initialized_from: RESTORE_SOURCE,
    initialized_at: restoreInstant,
    restore_operation_id: restoreOperationId,
    restore_point_binding: pointBinding
  };
  const bytes = Buffer.from(`${JSON.stringify(value)}\n`);
  return { value, bytes, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
}

function initializeRestoreMarker({ stateDir, restoreOperationId, pointBinding, restoreInstant, fsImpl = fs } = {}) {
  const markerRoot = privateRoot(stateDir, fsImpl);
  const file = markerPath(markerRoot.root);
  const rendered = renderFormat2RestoreMarker({ restoreOperationId, restoreInstant, pointBinding });
  try { fsImpl.lstatSync(file); fail('Marker state directory already contains a format marker.', 'APP_DATA_FORMAT_MARKER_EXISTS'); }
  catch (error) {
    if (error && error.code !== 'ENOENT') throw error;
  }
  writeExclusive(file, rendered.bytes, markerRoot.stat, fsImpl);
  fsyncDirectory(fsImpl, markerRoot.root);
  const written = readRaw(markerRoot.root, fsImpl);
  if (!written.bytes.equals(rendered.bytes) || crypto.createHash('sha256').update(written.bytes).digest('hex') !== rendered.sha256) {
    fail('Marker write verification failed.');
  }
  return { applied: true, marker: written.value, role: 'app-data-format', output_sha256: rendered.sha256 };
}

module.exports = {
  FILE, RESTORE_SOURCE, FRESH_SOURCE, fail, markerPath, canonicalUtc, validateMarker, privateRoot, readRaw,
  readMarker, writeExclusive, renderFormat2RestoreMarker, initializeRestoreMarker
};
