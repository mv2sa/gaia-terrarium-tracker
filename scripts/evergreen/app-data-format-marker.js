'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { fsyncDirectory } = require('../../lib/atomic-write');
const { authorizeMarkerInitialization } = require('./update-journal');
const { fail, markerPath, canonicalUtc, privateRoot, readRaw, readMarker,
  writeExclusive, renderFormat2RestoreMarker, initializeRestoreMarker,
  FILE, RESTORE_SOURCE, validateMarker } = require('../../lib/app-data-format-marker-core');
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

module.exports = {
  readMarker,
  advanceMarkerToFormat2,
  renderFormat2Marker,
  renderFormat2RestoreMarker,
  initializeRestoreMarker,
  validateMarker,
  RESTORE_SOURCE,
  FILE
};
