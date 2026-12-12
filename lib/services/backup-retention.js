'use strict';

const defaultFs = require('node:fs');
const defaultPath = require('node:path');
const defaultCrypto = require('node:crypto');
const { retentionError, validatePreviewRequest, evaluateRetentionPreview } = require('../backup-retention-preview');
const { inspectArchiveDestinationReadOnly, inspectRawCameraDestReadOnly, inspectActiveRestoreAnchorsReadOnly,
  inspectScheduleAndDeliveryAnchorsReadOnly } = require('../backup-retention-inventory');

function emptyScope({ id, category, label, status, reason = null, restoreAnchorsInspected = false }) {
  return { scope_id: category === 'application_archives' ? `dest:${id || 'none'}` : 'camera:default',
    category, destination_id: id, destination_label: label, status, fail_closed_reason: reason,
    byte_accounting_mode: category === 'application_archives' ? 'exact_file_size' : 'hardlink_exclusive_inodes',
    points: [], unverified_entries: [], pinned_ids: [], active_anchors: [], required_latest_point_id: null,
    inode_sizes: null, restore_anchors_inspected: restoreAnchorsInspected };
}

function archiveScope(id, status, reason = null, label = id || 'Application Archives', restoreAnchorsInspected = false) {
  return emptyScope({ id, category: 'application_archives', label, status, reason, restoreAnchorsInspected });
}

function overlay(scope, reason) {
  if (!reason || scope.fail_closed_reason || (Array.isArray(scope.unverified_entries) && scope.unverified_entries.length > 0)) {
    return scope;
  }
  return { ...scope, status: reason, fail_closed_reason: reason };
}

function createBackupRetentionService(deps = {}) {
  const fs = deps.fs || defaultFs, path = deps.path || defaultPath, crypto = deps.crypto || defaultCrypto;
  const now = deps.now || Date.now, effectiveUid = deps.effectiveUid || (() => process.getuid());
  const { getOwner, isOwnerLive, destinationConfig, destinationJournal, inspectScheduleStatus,
    getCameraDestRoot, getCameraConfigState, restoreStagingDir, cameraScratchDirs } = deps;
  const inspectArchive = deps.inspectArchiveDestinationFn || inspectArchiveDestinationReadOnly;
  const inspectCamera = deps.inspectRawCameraDestFn || inspectRawCameraDestReadOnly;
  const inspectRestore = deps.inspectActiveRestoreAnchorsFn || inspectActiveRestoreAnchorsReadOnly;
  const inspectJournals = deps.inspectScheduleAndDeliveryAnchorsFn || inspectScheduleAndDeliveryAnchorsReadOnly;
  if (typeof getOwner !== 'function' || typeof isOwnerLive !== 'function') {
    throw new TypeError('Backup retention owner authority is required.');
  }
  let inFlight = false;

  function currentTime() {
    let value;
    try { value = now(); } catch (_) { value = NaN; }
    if (!Number.isSafeInteger(value) || value < 0) throw retentionError('BACKUP_RETENTION_PREVIEW_UNAVAILABLE', 503);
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
    if (!live) throw retentionError('BACKUP_RETENTION_AUTHORITY_REQUIRED', 403);
    return actor;
  }

  function archiveScopes(request, restoreAnchors, journalAnchors) {
    let snapshot;
    try { snapshot = destinationConfig?.snapshot?.(); }
    catch (_) { snapshot = { state: 'invalid-configuration' }; }
    if (snapshot?.state === 'invalid-configuration') {
      return [archiveScope(null, 'inventory_unreadable', 'destination_config_invalid', undefined, Boolean(restoreStagingDir))];
    }
    if (snapshot?.enabled === true && (snapshot.state !== 'available' || !Array.isArray(snapshot.destinations))) {
      return [archiveScope(null, 'inventory_unreadable', 'destination_config_invalid', undefined, Boolean(restoreStagingDir))];
    }
    const destinations = snapshot?.enabled === true && snapshot.state === 'available' &&
      Array.isArray(snapshot.destinations) ? snapshot.destinations : [];
    const selected = request.destination_ids ? request.destination_ids.map(id =>
      destinations.find(destination => destination.id === id) || { id, state: 'unavailable' }) : destinations;
    if (!selected.length && !request.destination_ids) return [archiveScope(null, 'not_configured', null, undefined, Boolean(restoreStagingDir))];
    return selected.map(destination => inspectArchiveScope({ destination, restoreAnchors, journalAnchors }));
  }

  function inspectArchiveScope({ destination, restoreAnchors, journalAnchors }) {
    if (destination.state !== 'available') {
      return archiveScope(destination.id, 'destination_unavailable', 'destination_unavailable', destination.label, Boolean(restoreStagingDir));
    }
    const scope = inspectArchive({ destination, openDestination: destinationConfig?.openDestination, fs, path, effectiveUid,
      latestScheduledAttemptId: journalAnchors.latestScheduledDestinationId === destination.id ?
        journalAnchors.latestScheduledAttemptId : null,
      activeAnchors: [...(restoreAnchors.appAnchors || []), ...(journalAnchors.deliveryAnchors || []),
        ...(journalAnchors.scheduleAppAnchors || [])], pinnedIds: [] });
    return overlay({ ...scope, restore_anchors_inspected: Boolean(restoreStagingDir) }, restoreAnchors.appFailClosedReason ||
      (journalAnchors.destinationJournalUnavailable && 'journal_unavailable') ||
      (journalAnchors.scheduleUnavailable && 'schedule_journal_unavailable') ||
      (journalAnchors.scheduleActiveRunUnresolved && 'active_scheduled_run_in_progress'));
  }

  function cameraScope(restoreAnchors, journalAnchors, cameraAnchorsInspected) {
    let configState = null;
    try { configState = getCameraConfigState?.() ?? null; } catch (_) { configState = 'invalid_configuration'; }
    if (configState === 'invalid_configuration') {
      return emptyScope({ id: null, category: 'raw_camera_media', label: 'Raw Camera Repository',
        status: 'inventory_unreadable', reason: 'camera_config_invalid', restoreAnchorsInspected: cameraAnchorsInspected });
    }
    let destRoot;
    try { destRoot = getCameraDestRoot?.() ?? null; }
    catch (_) {
      return emptyScope({ id: null, category: 'raw_camera_media', label: 'Raw Camera Repository',
        status: 'inventory_unreadable', reason: 'inventory_unreadable', restoreAnchorsInspected: cameraAnchorsInspected });
    }
    const scope = inspectCamera({ destRoot, scopeId: 'camera:default', destinationLabel: 'Raw Camera Repository',
      fs, path, crypto, effectiveUid, latestScheduledRunId: journalAnchors.latestScheduledRunId,
      activeAnchors: [...(restoreAnchors.cameraAnchors || []), ...(journalAnchors.scheduleCameraAnchors || [])],
      pinnedIds: [], maxDurationMs: deps.maxDurationMs ?? 2500, nowFn: currentTime });
    const disclosedScope = { ...scope, restore_anchors_inspected: cameraAnchorsInspected };
    if (scope.status === 'not_configured') return disclosedScope;
    return overlay(disclosedScope, restoreAnchors.cameraFailClosedReason ||
      (journalAnchors.scheduleUnavailable && 'schedule_journal_unavailable') ||
      (journalAnchors.scheduleActiveRunUnresolved && 'active_scheduled_run_in_progress'));
  }

  function previewDirect(body) {
    const nowMs = currentTime();
    const request = validatePreviewRequest(body, nowMs);
    let resolvedScratchDirs, scratchResolveFailed = false;
    try { resolvedScratchDirs = (typeof cameraScratchDirs === 'function' ? cameraScratchDirs() : cameraScratchDirs) ?? []; }
    catch (_) { resolvedScratchDirs = []; scratchResolveFailed = true; }
    if (!Array.isArray(resolvedScratchDirs)) { resolvedScratchDirs = []; scratchResolveFailed = true; }
    const cameraAnchorsInspected = !scratchResolveFailed && resolvedScratchDirs.length > 0;
    const inspected = inspectRestore({ restoreStagingDir, cameraScratchDirs: resolvedScratchDirs, fs, path, effectiveUid });
    const restoreAnchors = { ...inspected, cameraFailClosedReason: inspected.cameraFailClosedReason ||
      (scratchResolveFailed ? 'active_restore_state_unreadable' : null) };
    const journalAnchors = inspectJournals({ destinationJournal, inspectScheduleStatus });
    const scopes = [];
    if (request.categories.includes('application_archives')) scopes.push(...archiveScopes(request, restoreAnchors, journalAnchors));
    if (request.categories.includes('raw_camera_media')) scopes.push(cameraScope(restoreAnchors, journalAnchors, cameraAnchorsInspected));
    return evaluateRetentionPreview({ request, scopes, nowMs, crypto });
  }

  async function preview(req, body) {
    const actor = assertOwner(req);
    if (inFlight) throw retentionError('BACKUP_RETENTION_PREVIEW_UNAVAILABLE', 503);
    inFlight = true;
    try {
      const result = await previewDirect(body);
      await new Promise(resolve => setImmediate(resolve));
      assertOwner(req, actor);
      return Object.freeze(result);
    } finally { inFlight = false; }
  }

  return Object.freeze({ previewDirect, preview });
}

module.exports = Object.freeze({ createBackupRetentionService });
