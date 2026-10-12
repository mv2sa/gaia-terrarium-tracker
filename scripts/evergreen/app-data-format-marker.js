'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { fsyncDirectory } = require('../../lib/atomic-write');
const { authorizeMarkerInitialization } = require('./update-journal');

const FILE = 'app-data-format.json';
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function fail(message, code = 'APP_DATA_FORMAT_MARKER_INVALID') {
  throw Object.assign(new Error(message), { code });
}
function markerPath(stateDir) { return path.join(path.resolve(stateDir), FILE); }
function canonicalUtc(value) {
  return typeof value === 'string' && UTC.test(value) && new Date(value).toISOString() === value;
}
function validateMarker(value) {
  if (!value || value.schema_version !== 1 || ![1, 2].includes(value.app_data_format_version) ||
      !canonicalUtc(value.initialized_at)) fail('App data format marker is malformed or unsupported.');
  if (value.app_data_format_version === 2 &&
      (typeof value.migration_operation_id !== 'string' || !/^[-a-f0-9]{36}$/.test(value.migration_operation_id) ||
       typeof value.migration_plan_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.migration_plan_sha256))) {
    fail('Format-2 marker migration binding is invalid.');
  }
  return value;
}
function privateRoot(stateDir, fsImpl = fs, requireRuntimeOwner = false) {
  const root = path.resolve(stateDir), stat = fsImpl.lstatSync(root);
  if (stat.isSymbolicLink() || !stat.isDirectory() || (stat.mode & 0o777) !== 0o700 ||
      fsImpl.realpathSync(root) !== root) fail('Marker state directory is unsafe.');
  if (requireRuntimeOwner && (stat.uid !== 10001 || stat.gid !== 10001)) {
    fail('Marker state directory must belong to runtime UID/GID 10001.');
  }
  return { root, stat };
}
function readRaw(root, fsImpl = fs) {
  const file = markerPath(root), fd = fsImpl.openSync(file,
    fsImpl.constants.O_RDONLY | (fsImpl.constants.O_NOFOLLOW || 0));
  try {
    const stat = fsImpl.fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o777) !== 0o600) fail('Marker path is unsafe.');
    const bytes = fsImpl.readFileSync(fd);
    return { bytes, value: validateMarker(JSON.parse(bytes.toString('utf8'))) };
  } finally { fsImpl.closeSync(fd); }
}
function readMarker({ stateDir, fsImpl = fs }) {
  const { root } = privateRoot(stateDir, fsImpl);
  try { return readRaw(root, fsImpl).value; }
  catch (error) {
    if (error.code === 'ENOENT') fail('App data format marker is missing.', 'APP_DATA_FORMAT_MARKER_MISSING');
    throw error;
  }
}
function writeExclusive(file, bytes, owner, fsImpl) {
  const fd = fsImpl.openSync(file, fsImpl.constants.O_CREAT | fsImpl.constants.O_EXCL |
    fsImpl.constants.O_WRONLY | (fsImpl.constants.O_NOFOLLOW || 0), 0o600);
  try {
    fsImpl.fchownSync(fd, owner.uid, owner.gid);
    fsImpl.fchmodSync(fd, 0o600);
    fsImpl.writeFileSync(fd, bytes);
    fsImpl.fsyncSync(fd);
  } finally { fsImpl.closeSync(fd); }
}
function withMarkerLock(root, fsImpl, fn) {
  const lock = path.join(root, '.app-data-format.lock');
  try { fsImpl.mkdirSync(lock, { mode: 0o700 }); }
  catch (error) {
    if (error.code === 'EEXIST') fail('Marker migration lock is held.', 'APP_DATA_FORMAT_MARKER_LOCKED');
    throw error;
  }
  try { return fn(); }
  finally { fsImpl.rmdirSync(lock); fsyncDirectory(fsImpl, root); }
}
function renderFormat2Marker({ operationId, migrationInstant, planSha256 }) {
  if (typeof operationId !== 'string' || !/^[-a-f0-9]{36}$/.test(operationId)) {
    fail('Marker migration operation ID is invalid.');
  }
  if (!canonicalUtc(migrationInstant)) {
    fail('Marker migration instant is not canonical UTC.');
  }
  if (typeof planSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(planSha256)) {
    fail('Marker migration plan SHA-256 is invalid.');
  }
  const value = {
    schema_version: 1,
    app_data_format_version: 2,
    initialized_from: 'supervised_occupancy_schema_v2',
    initialized_at: migrationInstant,
    migration_operation_id: operationId,
    migration_plan_sha256: planSha256
  };
  const bytes = Buffer.from(`${JSON.stringify(value)}\n`);
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  return { value, bytes, sha256 };
}
function advanceMarkerToFormat2({ stateDir, markerStateDir = stateDir, token, artifacts,
  operationId, planSha256, apply = false, fsImpl = fs }) {
  const markerRoot = privateRoot(markerStateDir, fsImpl, true);
  const journal = authorizeMarkerInitialization({ stateDir, token, artifacts, fsImpl });
  if (journal.operation_id !== operationId || journal.migration.plan_sha256 !== planSha256) {
    fail('Marker migration identity differs from journal.');
  }
  const rendered = renderFormat2Marker({
    operationId,
    migrationInstant: journal.migration.instant,
    planSha256
  });
  if (!journal.migration.marker_output_sha256) {
    fail('Journal is missing marker output hash.');
  }
  if (journal.migration.marker_output_sha256 !== rendered.sha256) {
    fail('Rendered marker hash differs from journal marker output hash.');
  }
  const file = markerPath(markerRoot.root);
  return withMarkerLock(markerRoot.root, fsImpl, () => {
    let previous = null;
    try { previous = readRaw(markerRoot.root, fsImpl); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    const previousHash = previous ? crypto.createHash('sha256').update(previous.bytes).digest('hex') : null;
    if (previousHash !== journal.migration.marker_preimage_sha256 && previous?.value.app_data_format_version !== 2) {
      fail('Marker preimage differs from the journal.');
    }
    if (previous?.value.app_data_format_version === 2) {
      if (previous.value.migration_operation_id !== operationId ||
          previous.value.migration_plan_sha256 !== planSha256 ||
          previous.value.initialized_at !== journal.migration.instant ||
          previousHash !== rendered.sha256) {
        fail('Existing format-2 marker belongs to another migration.');
      }
      return {
        applied: true,
        resumed: true,
        marker: previous.value,
        role: 'app-data-format',
        preimage_sha256: journal.migration.marker_preimage_sha256,
        output_sha256: rendered.sha256
      };
    }
    if (previous && previous.value.app_data_format_version !== 1) fail('Marker preimage is not format 1.');
    if (!apply) {
      return {
        applied: false,
        marker: rendered.value,
        role: 'app-data-format',
        preimage_sha256: previousHash,
        output_sha256: rendered.sha256
      };
    }
    if (!previous) writeExclusive(file, rendered.bytes, markerRoot.stat, fsImpl);
    else {
      const temporary = `${file}.${crypto.randomBytes(8).toString('hex')}.tmp`;
      writeExclusive(temporary, rendered.bytes, markerRoot.stat, fsImpl);
      fsImpl.renameSync(temporary, file);
    }
    fsyncDirectory(fsImpl, markerRoot.root);
    const written = readRaw(markerRoot.root, fsImpl);
    if (!written.bytes.equals(rendered.bytes) ||
        crypto.createHash('sha256').update(written.bytes).digest('hex') !== rendered.sha256) {
      fail('Marker write verification failed.');
    }
    return {
      applied: true,
      resumed: false,
      marker: written.value,
      role: 'app-data-format',
      preimage_sha256: previousHash,
      output_sha256: rendered.sha256
    };
  });
}

module.exports = { readMarker, advanceMarkerToFormat2, renderFormat2Marker };
