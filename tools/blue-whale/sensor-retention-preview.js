'use strict';

const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const {
  validateSensorPreviewRequest,
  evaluateSensorRetentionPreview,
  canonicalJson,
  sensorRetentionError
} = require('../../lib/backup-sensor-retention-preview');
const {
  inspectSensorAuthorityInventoryReadOnlyAsync
} = require('../../lib/backup-sensor-retention-inventory');
const {
  inspectSensorBackupProofDestinationAsync
} = require('../../lib/backup-sensor-retention-proof');
const {
  inspectActiveRestoreAnchorsReadOnlyAsync
} = require('../../lib/backup-retention-inventory');

function cliError(code) {
  return Object.assign(new Error(code), { code });
}

function parsePinSeries(value) {
  const idx = value.indexOf(':');
  if (idx <= 0 || idx === value.length - 1) throw cliError('INVALID_ARGUMENT');
  return { terrarium_id: value.slice(0, idx), label: value.slice(idx + 1) };
}

function parseSensorCliArgs(args) {
  const result = {
    dbPath: null,
    archiveDestinations: [],
    terrariums: [],
    registryFile: null,
    restoreStagingDir: null,
    pinnedSeries: [],
    anchors: [],
    policy: {},
    now: undefined
  };
  const forbidden = new Set(['--apply', '--delete', '--prune', '--force', '--vacuum']);
  const repeated = {
    '--archive-dest': 'archiveDestinations',
    '--terrarium': 'terrariums',
    '--active-anchor': 'anchors'
  };
  const singular = {
    '--db': 'dbPath',
    '--registry-file': 'registryFile',
    '--restore-staging-dir': 'restoreStagingDir',
    '--now': 'now'
  };
  const intPolicies = {
    '--keep-days': 'keep_days',
    '--protected-tail-hours': 'protected_tail_hours',
    '--protected-tail-events': 'protected_tail_events'
  };
  const seen = new Set();

  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (typeof flag !== 'string') throw cliError('INVALID_ARGUMENT');
    if (forbidden.has(flag.split('=')[0])) throw cliError('APPLY_NOT_SUPPORTED');
    const isPin = flag === '--pin-series';
    const isOlder = flag === '--older-than';
    if (!isPin && !isOlder && !Object.hasOwn(repeated, flag) &&
        !Object.hasOwn(singular, flag) && !Object.hasOwn(intPolicies, flag)) {
      throw cliError('INVALID_ARGUMENT');
    }
    const value = args[++index];
    if (!value || value.startsWith('--')) throw cliError('INVALID_ARGUMENT');
    if (!isPin && !Object.hasOwn(repeated, flag) && seen.has(flag)) throw cliError('INVALID_ARGUMENT');
    seen.add(flag);

    if (isPin) result.pinnedSeries.push(parsePinSeries(value));
    else if (isOlder) result.policy.older_than_iso = value;
    else if (Object.hasOwn(repeated, flag)) result[repeated[flag]].push(value);
    else if (Object.hasOwn(singular, flag)) result[singular[flag]] = value;
    else {
      if (!/^[1-9][0-9]*$/.test(value)) throw cliError('INVALID_ARGUMENT');
      result.policy[intPolicies[flag]] = Number(value);
    }
  }

  if (!result.dbPath) throw cliError('INVALID_ARGUMENT');
  for (const p of [result.dbPath, result.registryFile, result.restoreStagingDir, ...result.archiveDestinations].filter(Boolean)) {
    if (!path.isAbsolute(p) || path.resolve(p) !== p) throw cliError('INVALID_ARGUMENT');
  }
  if (new Set(result.archiveDestinations).size !== result.archiveDestinations.length) {
    throw cliError('INVALID_ARGUMENT');
  }
  return result;
}

function readRegistryTerrariumIds(registryFile, fsImpl) {
  let raw;
  try {
    const st = fsImpl.lstatSync(registryFile);
    if (!st.isFile() || st.isSymbolicLink() || st.size > 1024 * 1024) throw new Error('unsafe registry');
    raw = JSON.parse(fsImpl.readFileSync(registryFile, 'utf8'));
  } catch (_) {
    throw sensorRetentionError('BACKUP_SENSOR_RETENTION_PREVIEW_UNAVAILABLE', 503);
  }
  const list = Array.isArray(raw?.terrariums) ? raw.terrariums : null;
  if (!list) throw sensorRetentionError('BACKUP_SENSOR_RETENTION_PREVIEW_UNAVAILABLE', 503);
  return [...new Set(list.map(t => t?.id).filter(id => typeof id === 'string' && id.length > 0))];
}

async function runSensorRetentionPreviewCli({
  args = process.argv.slice(2),
  stdout = process.stdout,
  stderr = process.stderr,
  now = Date.now,
  fs: fsImpl = fs,
  Database: DatabaseImpl = Database
} = {}) {
  try {
    const options = parseSensorCliArgs(args);
    const nowMs = options.now === undefined ? now() : Date.parse(options.now);
    if (!Number.isSafeInteger(nowMs) || nowMs < 0 ||
        (options.now !== undefined && new Date(nowMs).toISOString() !== options.now)) {
      throw cliError(options.now !== undefined ? 'INVALID_ARGUMENT' : 'BACKUP_SENSOR_RETENTION_PREVIEW_UNAVAILABLE');
    }

    const requestInput = {
      policy: options.policy,
      pinned_series: options.pinnedSeries,
      active_restore_anchors: options.anchors
    };
    if (options.terrariums.length > 0) requestInput.terrarium_ids = options.terrariums;
    const request = validateSensorPreviewRequest(requestInput, nowMs);

    let registeredTerrariumIds = null;
    if (options.registryFile) {
      registeredTerrariumIds = readRegistryTerrariumIds(options.registryFile, fsImpl);
      const regSet = new Set(registeredTerrariumIds);
      for (const id of request.terrarium_ids || []) {
        if (!regSet.has(id)) throw sensorRetentionError('BACKUP_SENSOR_RETENTION_UNKNOWN_TERRARIUM', 400);
      }
      for (const pin of request.pinned_series) {
        if (!regSet.has(pin.terrarium_id)) throw sensorRetentionError('BACKUP_SENSOR_RETENTION_UNKNOWN_TERRARIUM', 400);
      }
    }

    const wallNow = Date.now;
    const deadlineMs = wallNow() + 30000;
    const restore = await inspectActiveRestoreAnchorsReadOnlyAsync({
      restoreStagingDir: options.restoreStagingDir,
      cameraScratchDirs: [],
      fs: fsImpl,
      deadlineMs,
      nowFn: wallNow
    });

    const authority = await inspectSensorAuthorityInventoryReadOnlyAsync({
      dbPath: options.dbPath,
      Database: DatabaseImpl,
      fs: fsImpl,
      allowReadOnlyRoot: true,
      selectedTerrariumIds: options.registryFile ? request.terrarium_ids : null,
      registeredTerrariumIds,
      deadlineMs,
      nowFn: wallNow
    });

    // Without an external registry file, refuse any explicit terrarium absent from the inspected DB.
    if (!options.registryFile && !authority.fail_closed_reason &&
        ((request.terrarium_ids && request.terrarium_ids.length > 0) || request.pinned_series.length > 0)) {
      const dbTerrariums = new Set((authority.series || []).map(s => s.terrarium_id));
      for (const id of request.terrarium_ids || []) {
        if (!dbTerrariums.has(id)) throw sensorRetentionError('BACKUP_SENSOR_RETENTION_UNKNOWN_TERRARIUM', 400);
      }
      for (const pin of request.pinned_series) {
        if (!dbTerrariums.has(pin.terrarium_id)) throw sensorRetentionError('BACKUP_SENSOR_RETENTION_UNKNOWN_TERRARIUM', 400);
      }
      if (request.terrarium_ids) {
        const wanted = new Set(request.terrarium_ids);
        authority.series = authority.series.filter(s => wanted.has(s.terrarium_id));
      }
    }

    const activeHostAnchors = Array.isArray(restore.appAnchors) ? restore.appAnchors.length : 0;
    authority.active_restore_anchors_count = (authority.active_restore_anchors_count || 0) + activeHostAnchors;

    const proofs = [];
    const unverifiedProofs = [];
    const proofDestinations = [];
    let proofFailClosed = null;

    for (let index = 0; index < options.archiveDestinations.length; index++) {
      const root = options.archiveDestinations[index];
      const id = `archive-${index + 1}`;
      const res = await inspectSensorBackupProofDestinationAsync({
        destination: { id, label: id, root },
        allowReadOnlyRoot: true,
        enforceDestinationId: false,
        fs: fsImpl,
        deadlineMs,
        nowFn: wallNow
      });
      proofDestinations.push(res.destination);
      proofs.push(...res.verifiedProofs);
      unverifiedProofs.push(...res.unverifiedProofs);
      if (res.destination.fail_closed_reason === 'inventory_budget_exceeded') {
        proofFailClosed = 'inventory_budget_exceeded';
      } else if (res.destination.fail_closed_reason === 'destination_unavailable') {
        proofFailClosed = proofFailClosed || 'destination_unavailable';
      }
    }

    const preview = evaluateSensorRetentionPreview({
      request,
      authority,
      proofs,
      proofDestinations,
      unverifiedProofs,
      restoreAnchorsInspected: Boolean(options.restoreStagingDir),
      globalFailClosedReason: restore.appFailClosedReason || proofFailClosed || null,
      nowMs
    });
    stdout.write(`${canonicalJson(preview)}\n`);
    return 0;
  } catch (error) {
    const safeCodes = [
      'APPLY_NOT_SUPPORTED',
      'INVALID_ARGUMENT',
      'BACKUP_SENSOR_RETENTION_INVALID_INPUT',
      'BACKUP_SENSOR_RETENTION_INVALID_POLICY',
      'BACKUP_SENSOR_RETENTION_UNKNOWN_TERRARIUM',
      'BACKUP_SENSOR_RETENTION_PREVIEW_UNAVAILABLE'
    ];
    const code = safeCodes.includes(error?.code) ? error.code : 'BACKUP_SENSOR_RETENTION_PREVIEW_UNAVAILABLE';
    stderr.write(`${JSON.stringify({ code, ok: false })}\n`);
    return 1;
  }
}

if (require.main === module) {
  runSensorRetentionPreviewCli().then(code => { process.exitCode = code; });
}

module.exports = { parseSensorCliArgs, runSensorRetentionPreviewCli };
