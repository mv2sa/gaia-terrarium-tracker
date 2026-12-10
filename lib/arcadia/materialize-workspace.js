'use strict';

// Maps one already-built `buildArcadiaScenario()` result onto the exact on-disk layout that
// normal (non-demo) readers already know how to consume: `lib/services/registry.js`'s registry
// file, `lib/services/config.js`'s configFile, `lib/services/baseline.js`'s baselineJsonFile,
// `lib/services/observations.js`'s `${date}-observations.jsonl`, `lib/services/sensors.js`'s
// `${date}-sensors.jsonl` -- all inside the caller-resolved `paths` (see `lib/demo-workspace.js`'s
// `demoWorkspacePaths()`). This module never resolves its own paths and never imports
// `lib/demo-workspace.js`, so the dependency stays one-directional (workspace -> materializer)
// and there is no require cycle.
//
// The recent high-resolution window gets raw per-day observation JSONL files. Sensor JSONL is
// materialized for the full rolling year so the normal Trends APIs can exercise both the recent
// 15-minute series and older hourly series. This
// combination preserves the contract's 12,000+ sensor rows while staying below its 500-file
// pristine-workspace budget; materializing both raw streams for all 365 days would exceed it.

const fs = require('fs');
const path = require('path');
const { addDays } = require('./scenario-clock');
const { migrateLegacyOccupancy, validateOccupancyAuthority, contextEpoch } = require('./../occupancy-authority');
const { buildDemoAssetUrl, resolveDemoAsset } = require('./asset-resolver');
const { checklistFilePath } = require('../onboarding-checklist');
const { ARCHIVED_RESIDENT_PROFILE } = require('./content-baseline');
const { buildResidentLengthEvents, buildResidentLengthPreferences } = require('./scenario-resident-lengths');
const { verifiedSensorOffsetSuffix } = require('./scenario-sensors');

const ARCADIA_TIMEZONE = 'America/Los_Angeles';
const { zonedWallTimeToInstant, getUtcOffsetMinutes, formatUtcOffset } = require('../trend-window');

function writeJsonFile(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

function writeJsonlFile(filePath, rows) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, rows.map(row => JSON.stringify(row)).join('\n') + '\n', 'utf8');
}

function utcEvidenceRow(row) {
  const copy = JSON.parse(JSON.stringify(row));
  const zoned = value => {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(value)) return value;
    const [date, time] = value.split('T');
    const instant = zonedWallTimeToInstant(date, time, ARCADIA_TIMEZONE, { disambiguation: 'earlier' });
    if (!Number.isFinite(instant)) return value;
    return `${value}${formatUtcOffset(getUtcOffsetMinutes(instant, ARCADIA_TIMEZONE))}`;
  };
  copy.image_time = zoned(copy.image_time);
  copy.analyzed_at = zoned(copy.analyzed_at);
  copy.timestamp = zoned(copy.timestamp);
  if (copy.observation) copy.observation.datetime = zoned(copy.observation.datetime);
  return copy;
}

function utcSensorEvidenceRow(row) {
  const copy = JSON.parse(JSON.stringify(row));
  const value = copy.timestamp;
  if (typeof value !== 'string') throw new Error('Arcadia sensor timestamp must be a string.');
  const explicit = value.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-](\d{2}):(\d{2}))$/);
  if (explicit) {
    const [, yearText, monthText, dayText, hourText, minuteText, secondText, zone, offsetHourText, offsetMinuteText] = explicit;
    const [year, month, day, hour, minute, second] = [yearText, monthText, dayText, hourText, minuteText, secondText].map(Number);
    const civil = new Date(0);
    civil.setUTCFullYear(year, month - 1, day);
    civil.setUTCHours(hour, minute, second, 0);
    const validCivil = civil.getUTCFullYear() === year && civil.getUTCMonth() === month - 1 &&
      civil.getUTCDate() === day && civil.getUTCHours() === hour && civil.getUTCMinutes() === minute &&
      civil.getUTCSeconds() === second;
    const validOffset = zone === 'Z' || (Number(offsetHourText) <= 23 && Number(offsetMinuteText) <= 59);
    if (!validCivil || !validOffset || !Number.isFinite(Date.parse(value))) {
      throw new Error(`Arcadia sensor timestamp is invalid: ${value}`);
    }
    return copy;
  }
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(value)) {
    throw new Error(`Arcadia sensor timestamp is not canonical: ${value}`);
  }
  const verifiedSuffix = verifiedSensorOffsetSuffix(row, ARCADIA_TIMEZONE);
  if (verifiedSuffix !== null) {
    copy.timestamp = `${value}${verifiedSuffix}`;
    return copy;
  }
  const [date, time] = value.split('T');
  const instant = zonedWallTimeToInstant(date, time, ARCADIA_TIMEZONE, { disambiguation: 'earlier' });
  if (!Number.isFinite(instant)) throw new Error(`Arcadia sensor timestamp is not a real ${ARCADIA_TIMEZONE} instant: ${value}`);
  copy.timestamp = `${value}${formatUtcOffset(getUtcOffsetMinutes(instant, ARCADIA_TIMEZONE))}`;
  return copy;
}

function writeBufferFile(filePath, buffer) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, buffer);
}

// The floor (inclusive) of the recent high-resolution window, e.g. anchor 2026-03-15 with the
// contract default of 45 high-resolution days floors at 2026-01-30.
function highResolutionWindowFloor(scenario) {
  const { anchorDate, options } = scenario.meta;
  const highResolutionDays = (options && options.highResolutionDays) || 1;
  return addDays(anchorDate, -(highResolutionDays - 1));
}

function withinWindow(dateStr, floorDate, anchorDate) {
  return dateStr >= floorDate && dateStr <= anchorDate;
}

function groupSensorRowsByDate(rows) {
  const byDate = new Map();
  for (const row of rows) {
    const dateStr = String(row.timestamp).slice(0, 10);
    if (!byDate.has(dateStr)) byDate.set(dateStr, []);
    byDate.get(dateStr).push(row);
  }
  return byDate;
}

function uploadFilename(upload) {
  const timestamp = upload.uploaded_at.replace(/[:.]/g, '-');
  return `uploaded_${timestamp}.jpg`;
}

function materializeUploads(paths, uploads, write) {
  for (const upload of uploads) {
    const resolved = resolveDemoAsset(buildDemoAssetUrl(upload.asset_id));
    if (!resolved.ok) {
      throw new Error(`Unable to materialize Arcadia upload asset "${upload.asset_id}": ${resolved.reason}`);
    }
    const filename = uploadFilename(upload);
    const filePath = path.join(paths.photosDir, filename);
    write(writeBufferFile, filePath, resolved.buffer);
    const takenAt = new Date(upload.uploaded_at);
    fs.utimesSync(filePath, takenAt, takenAt);
  }
}

// Arcadia is generated before the normal pre-serve migration runs.  Materialize the authority
// here rather than relying on that migration (which is intentionally not run against the demo
// workspace).  Keep this projection pure so the scenario fixture and production notes/registry
// remain untouched, and use scenario time rather than the wall clock for repeatable resets.
function occupiedAuthorityForScenario(scenario, validate = validateOccupancyAuthority) {
  const anchorDate = scenario.meta.anchorDate;
  // Keep the open period active for readers using the real clock after a fixed-anchor fixture is
  // provisioned, while retaining deterministic scenario-relative timing.
  const migrationInstant = `${addDays(anchorDate, -365)}T00:00:00.000Z`;
  const authority = migrateLegacyOccupancy({
    baseline: scenario.baseline,
    installationTimezone: ARCADIA_TIMEZONE,
    migrationInstant
  });
  const auroraPeriod = authority.periods.find(p => p.resident_id === ARCHIVED_RESIDENT_PROFILE.id);
  if (auroraPeriod) {
    auroraPeriod.archive_reason = ARCHIVED_RESIDENT_PROFILE.archive_reason;
  }
  const auroraResident = authority.residents.find(r => r.id === ARCHIVED_RESIDENT_PROFILE.id);
  if (auroraResident) {
    auroraResident.archive_reason = ARCHIVED_RESIDENT_PROFILE.archive_reason;
  }
  // `resident` remains a compatibility alias in the normal baseline payload.  The migration
  // helper intentionally removes it before production persistence; demo readers still consume
  // the complete scenario baseline, so restore the derived alias without changing authority.
  authority.resident = scenario.baseline.resident ? { ...scenario.baseline.resident } : undefined;
  if (authority.resident === undefined) delete authority.resident;
  authority.context_epoch = contextEpoch(authority);
  const validation = validate(authority);
  if (!validation.valid) throw new Error(`Arcadia baseline authority is invalid: ${validation.errors.join(', ')}`);
  return authority;
}

const RESIDENT_PHOTO_ASSET_MAP = Object.freeze({
  profile: 'godofredo-profile-right',
  head: 'godofredo-profile-left',
  side: 'godofredo-profile-right'
});

function materializeResidentPhotos(paths, residents, write) {
  for (const resident of residents) {
    const slots = [
      ...(resident.photo ? [['profile', resident.photo]] : []),
      ...Object.entries(resident.reference_photos || {})
    ];
    for (const [slot, relativePath] of slots) {
      const assetId = RESIDENT_PHOTO_ASSET_MAP[slot];
      const resolved = resolveDemoAsset(buildDemoAssetUrl(assetId));
      write(writeBufferFile, path.join(paths.terrariumDir, relativePath), resolved.buffer);
    }
  }
}

// Writes the full materialized workspace for one scenario into `paths` (as returned by
// `lib/demo-workspace.js`'s `demoWorkspacePaths()`) and returns `{ files }`, the absolute paths
// of every file written, in write order.
function materializeArcadiaScenario(paths, scenario) {
  const files = [];
  function write(writeFn, filePath, data) {
    writeFn(filePath, data);
    files.push(filePath);
  }

  const authority = occupiedAuthorityForScenario(scenario);
  write(writeJsonFile, paths.registryFile, scenario.registry);
  write(writeJsonFile, paths.provenanceFile, scenario.provenance);
  write(writeJsonFile, paths.baselineJsonFile, authority);
  write(writeJsonFile, paths.configFile, scenario.config);

  const anchorDate = scenario.meta.anchorDate;
  write(writeJsonFile, checklistFilePath(paths.terrariumDir), {
    acknowledged: []
  });
  const windowFloor = highResolutionWindowFloor(scenario);
  materializeUploads(paths, scenario.uploads, write);
  materializeResidentPhotos(paths, authority.residents, write);

  for (const [dateStr, entries] of Object.entries(scenario.observations)) {
    if (!withinWindow(dateStr, windowFloor, anchorDate)) continue;
    write(writeJsonlFile, path.join(paths.observationsDir, `${dateStr}-observations.jsonl`), entries.map(utcEvidenceRow));
  }

  const sensorRowsByDate = groupSensorRowsByDate(scenario.sensor_history.rows);
  for (const [dateStr, rows] of sensorRowsByDate.entries()) {
    write(writeJsonlFile, path.join(paths.sensorsDir, `${dateStr}-sensors.jsonl`), rows.map(utcSensorEvidenceRow));
  }

  const terrariumId = path.basename(paths.terrariumDir);
  const careDir = path.join(paths.terrariumDir, 'care');
  const lengthEvents = buildResidentLengthEvents(anchorDate, scenario.meta.seed, authority.context_epoch, terrariumId);
  write(writeJsonlFile, path.join(careDir, 'resident-lengths.jsonl'), lengthEvents);
  write(writeJsonFile, path.join(careDir, 'resident-length-preferences.json'), buildResidentLengthPreferences());

  return { files };
}

module.exports = { materializeArcadiaScenario, highResolutionWindowFloor, occupiedAuthorityForScenario };
