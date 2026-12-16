'use strict';

const defaultFs = require('node:fs');
const defaultOs = require('node:os');
const defaultPath = require('node:path');
const defaultCrypto = require('node:crypto');
const {
  sensorRetentionError,
  validateSensorPreviewRequest,
  evaluateSensorRetentionPreview
} = require('../backup-sensor-retention-preview');
const {
  inspectSensorAuthorityInventoryReadOnlyAsync
} = require('../backup-sensor-retention-inventory');
const {
  inspectSensorBackupProofDestinationAsync
} = require('../backup-sensor-retention-proof');
const {
  inspectActiveRestoreAnchorsReadOnlyAsync,
  inspectScheduleAndDeliveryAnchorsReadOnly
} = require('../backup-retention-inventory');

function unavailableDestSummary(id, label, reason) {
  return {
    destination_id: id ?? null,
    destination_label: label || null,
    status: reason,
    fail_closed_reason: reason,
    verified_proofs: 0,
    unverified_proofs: 0
  };
}

function createBackupSensorRetentionService(deps = {}) {
  const fs = deps.fs || defaultFs;
  const os = deps.os || defaultOs;
  const path = deps.path || defaultPath;
  const crypto = deps.crypto || defaultCrypto;
  const Database = deps.Database;
  const now = deps.now || Date.now;
  const effectiveUid = deps.effectiveUid || (() => process.getuid());
  const {
    getOwner,
    isOwnerLive,
    sensorAuthorityConfig,
    loadRegistry,
    getRegistryTerrariums,
    destinationConfig,
    destinationJournal,
    inspectScheduleStatus,
    restoreStagingDir,
    openReadOnlyDb
  } = deps;

  if (typeof getOwner !== 'function' || typeof isOwnerLive !== 'function') {
    throw new TypeError('Backup sensor retention owner authority is required.');
  }

  const inspectAuthorityAsync = deps.inspectAuthorityFn || inspectSensorAuthorityInventoryReadOnlyAsync;
  const inspectProofDestAsync = deps.inspectProofDestinationFn || inspectSensorBackupProofDestinationAsync;
  const inspectRestoreAsync = deps.inspectActiveRestoreAnchorsFn || inspectActiveRestoreAnchorsReadOnlyAsync;
  const inspectJournals = deps.inspectScheduleAndDeliveryAnchorsFn || inspectScheduleAndDeliveryAnchorsReadOnly;

  const yieldOpts = {};
  if (deps.yieldFn !== undefined) yieldOpts.yieldFn = deps.yieldFn;
  if (deps.yieldEvery !== undefined) yieldOpts.yieldEvery = deps.yieldEvery;
  if (deps.yieldSliceMs !== undefined) yieldOpts.yieldSliceMs = deps.yieldSliceMs;

  let inFlight = false;

  function currentTime() {
    let value;
    try { value = now(); } catch (_) { value = NaN; }
    if (!Number.isSafeInteger(value) || value < 0) {
      throw sensorRetentionError('BACKUP_SENSOR_RETENTION_PREVIEW_UNAVAILABLE', 503);
    }
    return value;
  }

  function assertOwner(req, priorActor = null) {
    let actor;
    let live = false;
    try {
      actor = getOwner(req);
      live = Boolean(actor && isOwnerLive(actor) === true && (!priorActor ||
        (isOwnerLive(priorActor) === true && actor.userId === priorActor.userId &&
          actor.sessionId === priorActor.sessionId && actor.authorityRevision === priorActor.authorityRevision)));
    } catch (_) {}
    if (!live) throw sensorRetentionError('BACKUP_SENSOR_RETENTION_AUTHORITY_REQUIRED', 403);
    return actor;
  }

  function resolveRegisteredTerrariums(request) {
    if (typeof loadRegistry !== 'function' || typeof getRegistryTerrariums !== 'function') {
      throw sensorRetentionError('BACKUP_SENSOR_RETENTION_PREVIEW_UNAVAILABLE', 503);
    }
    let terrariums;
    try {
      const registry = loadRegistry({ strict: true });
      terrariums = getRegistryTerrariums(registry);
    } catch (_) {
      throw sensorRetentionError('BACKUP_SENSOR_RETENTION_PREVIEW_UNAVAILABLE', 503);
    }
    if (!Array.isArray(terrariums)) {
      throw sensorRetentionError('BACKUP_SENSOR_RETENTION_PREVIEW_UNAVAILABLE', 503);
    }
    const registeredIds = [...new Set(terrariums.map(item => item?.id).filter(id => typeof id === 'string' && id.length > 0))];
    const registeredSet = new Set(registeredIds);
    if (request.terrarium_ids) {
      for (const id of request.terrarium_ids) {
        if (!registeredSet.has(id)) {
          throw sensorRetentionError('BACKUP_SENSOR_RETENTION_UNKNOWN_TERRARIUM', 400);
        }
      }
    }
    for (const pinned of request.pinned_series) {
      if (!registeredSet.has(pinned.terrarium_id)) {
        throw sensorRetentionError('BACKUP_SENSOR_RETENTION_UNKNOWN_TERRARIUM', 400);
      }
    }
    return registeredIds;
  }

  function resolveAuthorityConfig() {
    let cfg;
    try {
      cfg = typeof sensorAuthorityConfig === 'function' ? sensorAuthorityConfig() : sensorAuthorityConfig;
    } catch (_) {
      return { configured: true, errorReason: 'authority_db_unreadable', dbPath: null };
    }
    if (!cfg || cfg.enabled !== true) return { configured: false, errorReason: null, dbPath: null };
    if (cfg.runtimeSchema && cfg.runtimeSchema !== 'v10') {
      return { configured: true, errorReason: 'authority_schema_invalid', dbPath: null };
    }
    if (!openReadOnlyDb && (typeof cfg.dbPath !== 'string' || !cfg.dbPath)) {
      return { configured: true, errorReason: 'authority_db_unreadable', dbPath: null };
    }
    return { configured: true, errorReason: null, dbPath: cfg.dbPath || null };
  }

  function resolveProofDestinationSelection(request) {
    let snapshot;
    try { snapshot = destinationConfig?.snapshot?.(); }
    catch (_) { snapshot = { state: 'invalid-configuration' }; }
    if (snapshot?.state === 'invalid-configuration' ||
        (snapshot?.enabled === true && (snapshot.state !== 'available' || !Array.isArray(snapshot.destinations)))) {
      return {
        earlyDestinations: [unavailableDestSummary(null, 'Application Archives', 'destination_config_invalid')],
        earlyFailClosed: 'destination_config_invalid',
        selected: []
      };
    }
    const destinations = snapshot?.enabled === true && snapshot.state === 'available' &&
      Array.isArray(snapshot.destinations) ? snapshot.destinations : [];
    const selected = request.destination_ids
      ? request.destination_ids.map(id => destinations.find(d => d.id === id) || { id, state: 'unavailable' })
      : destinations;
    return { earlyDestinations: null, earlyFailClosed: null, selected };
  }

  async function inspectProofsAsync(request, budgetOpts) {
    const { earlyDestinations, earlyFailClosed, selected } = resolveProofDestinationSelection(request);
    if (earlyDestinations) {
      return {
        proofs: [],
        unverifiedProofs: [],
        proofDestinations: earlyDestinations,
        proofFailClosed: earlyFailClosed
      };
    }
    const proofs = [];
    const unverifiedProofs = [];
    const proofDestinations = [];
    let proofFailClosed = null;

    for (const destination of selected) {
      if (destination.state !== 'available') {
        proofDestinations.push(unavailableDestSummary(destination.id, destination.label, 'destination_unavailable'));
        if (request.destination_ids) proofFailClosed = proofFailClosed || 'proof_inventory_unhealthy';
        continue;
      }
      const res = await inspectProofDestAsync({
        destination,
        openDestination: destinationConfig?.openDestination,
        fs,
        path,
        crypto,
        effectiveUid,
        enforceDestinationId: true,
        maxArchives: deps.maxProofArchives,
        maxBytes: deps.maxProofBytes,
        maxRows: deps.maxRows,
        ...budgetOpts
      });
      proofDestinations.push(res.destination);
      proofs.push(...(res.verifiedProofs || []));
      unverifiedProofs.push(...(res.unverifiedProofs || []));
      if (res.destination?.fail_closed_reason === 'inventory_budget_exceeded') {
        proofFailClosed = 'inventory_budget_exceeded';
      } else if (request.destination_ids && res.destination?.fail_closed_reason) {
        proofFailClosed = proofFailClosed || 'proof_inventory_unhealthy';
      }
    }
    return { proofs, unverifiedProofs, proofDestinations, proofFailClosed };
  }

  async function previewDirect(body) {
    const nowMs = currentTime();
    const request = validateSensorPreviewRequest(body, nowMs);
    const registeredIds = resolveRegisteredTerrariums(request);
    const authCfg = resolveAuthorityConfig();
    const restoreAnchorsInspected = Boolean(restoreStagingDir);

    if (!authCfg.configured) {
      return evaluateSensorRetentionPreview({
        request,
        authority: { status: 'not_configured', series: [] },
        restoreAnchorsInspected,
        nowMs,
        crypto
      });
    }

    const budgetOpts = {
      deadlineMs: nowMs + (deps.maxDurationMs ?? 5000),
      nowFn: currentTime,
      ...yieldOpts
    };
    const restoreAnchors = await inspectRestoreAsync({
      restoreStagingDir,
      cameraScratchDirs: [],
      fs,
      path,
      effectiveUid,
      ...budgetOpts
    });
    const journalAnchors = inspectJournals({ destinationJournal, inspectScheduleStatus });

    let authority;
    if (authCfg.errorReason) {
      authority = {
        status: authCfg.errorReason,
        fail_closed_reason: authCfg.errorReason,
        schema_version: null,
        maintenance_lock_active: false,
        migration_state: 'unknown',
        active_restore_anchors_count: 0,
        series: []
      };
    } else {
      authority = await inspectAuthorityAsync({
        dbPath: authCfg.dbPath,
        Database,
        openReadOnlyDb,
        fs,
        os,
        path,
        effectiveUid,
        allowReadOnlyRoot: false,
        selectedTerrariumIds: request.terrarium_ids,
        registeredTerrariumIds: registeredIds,
        maxRows: deps.maxRows,
        maxDbBytes: deps.maxDbBytes,
        ...budgetOpts
      });
    }

    const activeHostAnchorsCount = Array.isArray(restoreAnchors?.appAnchors) ? restoreAnchors.appAnchors.length : 0;
    const authorityWithAnchors = {
      ...authority,
      active_restore_anchors_count: (authority.active_restore_anchors_count || 0) + activeHostAnchorsCount
    };

    const { proofs, unverifiedProofs, proofDestinations, proofFailClosed } = await inspectProofsAsync(request, budgetOpts);

    const globalFailClosedReason =
      restoreAnchors?.appFailClosedReason ||
      (journalAnchors?.destinationJournalUnavailable && 'journal_unavailable') ||
      (journalAnchors?.scheduleUnavailable && 'schedule_journal_unavailable') ||
      (journalAnchors?.deliveryAnchors?.length > 0 && 'active_delivery_in_progress') ||
      ((journalAnchors?.scheduleActiveRunUnresolved || journalAnchors?.scheduleAppAnchors?.length > 0) && 'active_scheduled_run_in_progress') ||
      proofFailClosed ||
      null;

    return evaluateSensorRetentionPreview({
      request,
      authority: authorityWithAnchors,
      proofs,
      proofDestinations,
      unverifiedProofs,
      restoreAnchorsInspected,
      globalFailClosedReason,
      nowMs,
      crypto
    });
  }

  async function preview(req, body) {
    const actor = assertOwner(req);
    if (inFlight) throw sensorRetentionError('BACKUP_SENSOR_RETENTION_PREVIEW_UNAVAILABLE', 503);
    inFlight = true;
    try {
      const result = await previewDirect(body);
      await new Promise(resolve => setImmediate(resolve));
      assertOwner(req, actor);
      return Object.freeze(result);
    } finally {
      inFlight = false;
    }
  }

  return Object.freeze({ previewDirect, preview });
}

module.exports = Object.freeze({ createBackupSensorRetentionService });
