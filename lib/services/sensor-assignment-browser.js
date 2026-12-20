'use strict';

const canonical = require('../sensor-assignment-canonical');
let canaryRequestInFlight = false;

function error(code, status = 400, retryable = false) { throw Object.assign(new Error(code), { code, status, retryable }); }
function canaryInvalid(message) { throw Object.assign(new Error(message), { code: 'SENSOR_ASSIGNMENT_CANARY_INVALID', status: 400 }); }
function scopeKey(scope) { return `${scope.terrarium}\0${scope.label}`; }
function sameProbe(a, b) { return a.channel === b.channel && a.terrarium === b.terrarium && a.label === b.label; }

function registered(id, validateTerrarium, referenceZoneId) {
  if (id === referenceZoneId) return true;
  try { return Boolean(validateTerrarium(id)); }
  catch { error('SENSOR_TERRARIUM_VALIDATOR_UNAVAILABLE', 503, true); }
}

function checkMoveCapacity(maps, nodeId, removed, validateTerrarium, referenceZoneId) {
  const others = maps.filter(m => m.node_id !== nodeId);
  if (new Set(maps.map(m => m.node_id)).size !== maps.length ||
      others.some(m => !Array.isArray(m.probes) || m.probes.some(p => !p || scopeKey(p) === scopeKey(removed)))) error('SENSOR_ASSIGNMENT_MOVE_BLOCKED', 409);
  const eligible = others.some(map => {
    let probes;
    try { probes = canonical.normalizeProbes(map.probes); } catch { return false; }
    return map.node_id && /^[a-f0-9]{64}$/.test(map.node_version) && probes.length < 8 &&
      probes.every(p => registered(p.terrarium, validateTerrarium, referenceZoneId));
  });
  if (!eligible) error('SENSOR_ASSIGNMENT_MOVE_BLOCKED', 409);
}

function checkFleetOperations(maps, request) {
  for (const map of maps) {
    const pending = map?.unresolved_operation;
    // Only the matching node can submit an exact replay. The domain still
    // verifies the full intent hash, not just the operation ID.
    if (pending && (!request.operation_id || pending.operation_id !== request.operation_id || map.node_id !== request.node_id)) {
      error('SENSOR_ASSIGNMENT_OPERATION_CONFLICT', 409);
    }
  }
}

function validateParity(domain, normalized, validateTerrarium, referenceZoneId, moveSource, moveSeries) {
  const maps = domain.listNodeMaps();
  if (!Array.isArray(maps)) canaryInvalid('Active assignment maps are unavailable.');
  const map = maps.find(item => item && item.node_id === normalized.node_id);
  if (!map || !Array.isArray(map.probes)) canaryInvalid('The requested node is unavailable.');
  let active;
  try { active = canonical.normalizeProbes(map.probes); } catch (_) { canaryInvalid('The active assignment map is invalid.'); }
  const desired = [...normalized.probes].sort((a, b) => a.channel - b.channel);
  const orderedActive = [...active].sort((a, b) => a.channel - b.channel);
  // Correlate a move with the actual removed row before releasing its scope.
  // Ordinary Remove must still be able to clear an orphaned assignment.
  const checked = [...desired];
  let moving;
  if (moveSource !== undefined) {
    const removed = active.filter(row => !desired.some(probe => sameProbe(probe, row)));
    if (normalized.intent !== 'save' || removed.length !== 1 || active.length !== desired.length + 1 || removed[0].terrarium !== moveSource) {
      canaryInvalid('The move no longer matches the source assignment.');
    }
    moving = removed[0];
    checked.push(moving);
  }
  for (const probe of checked) {
    if (!registered(probe.terrarium, validateTerrarium, referenceZoneId)) error('SENSOR_TERRARIUM_UNKNOWN', 400);
  }
  if (normalized.intent === 'start_fresh') {
    if (normalized.reset_scopes.length !== 1) canaryInvalid('Exactly one start-fresh scope is required.');
    if (normalized.reset_scopes[0].label === 'heater') canaryInvalid('The heater scope is not permitted.');
    if (orderedActive.length !== desired.length || orderedActive.some((probe, index) => !sameProbe(probe, desired[index]))) canaryInvalid('start_fresh desired map must equal the active map.');
    if (!active.some(probe => scopeKey(probe) === scopeKey(normalized.reset_scopes[0]))) canaryInvalid('start_fresh reset scope must be active.');
  }
  const activeHeaters = active.filter(probe => probe.label === 'heater');
  if (normalized.intent === 'save') {
    for (const heater of activeHeaters) {
      const replacement = desired.find(probe => scopeKey(probe) === scopeKey(heater));
      if (!replacement || !sameProbe(heater, replacement)) canaryInvalid('The heater assignment is immutable.');
    }
    if (desired.some(probe => probe.label === 'heater' && !active.some(item => scopeKey(item) === scopeKey(probe)))) canaryInvalid('New heater assignments are not permitted.');
  }
  checkFleetOperations(maps, normalized);
  if (moving) {
    checkMoveCapacity(maps, normalized.node_id, moving, validateTerrarium, referenceZoneId);
    const matches = domain.listLogicalSeries().series.filter(row => row.status === 'active' &&
      row.terrarium_id === moving.terrarium && row.recorded_label === moving.label);
    if (matches.length !== 1 || !moveSeries || matches[0].series_id !== moveSeries) error('SENSOR_ASSIGNMENT_MOVE_BLOCKED', 409);
  }
  return { active };
}

function createSensorAssignmentBrowserService({ withAssignmentRequest, withAssignmentReadOnlyRequest, withLogicalImportMaintenance, runtimeSchema = 'v10', controlsEnabled, purposeEditEnabled = false, referenceZoneId, ensureReferenceZone, validateTerrarium, audit, onAuditError }) {
  const unavailable = () => error('SENSOR_ASSIGNMENT_V8_UNAVAILABLE', 503, true);

  function list() {
    return withAssignmentRequest(domain => domain.listNodeMaps());
  }

  function operationStatus(id) {
    const operation_id = canonical.normalizeUuid(id);
    return withAssignmentRequest(domain => {
      const row = domain.getOperation(operation_id);
      return row ? { operation_id, node_id: row.node_id, phase: row.phase,
        ...(row.blocked_code != null ? { blocked_code: row.blocked_code } : {}) } : { operation_id, phase: 'unknown' };
    });
  }

  function request(body, actorUserId, moveSource, moveSeries) {
    if (!controlsEnabled) return unavailable();
    let normalized;
    try { normalized = canonical.normalizeRequest(body); }
    catch (caught) { throw Object.assign(caught, { status: caught.status || 400 }); }

    const requestDocument = canonical.canonicalRequest(normalized);
    if (canaryRequestInFlight) error('SENSOR_ASSIGNMENT_OPERATION_CONFLICT', 409);
    canaryRequestInFlight = true;
    try {
      let result;
      try {
        result = withAssignmentRequest((domain, authorityService) => {
          if (typeof domain.checkReplay === 'function') {
            const replayed = domain.checkReplay(normalized, requestDocument);
            if (replayed) return replayed;
          }
          const { active } = validateParity(domain, normalized, validateTerrarium, referenceZoneId, moveSource, moveSeries);
          const activeScopes = new Set(active.map(scopeKey));
          const added = normalized.probes.filter(probe => !activeScopes.has(scopeKey(probe)));
          if (added.length) {
            if (!authorityService || typeof authorityService.historyPresence !== 'function') error('SENSOR_HISTORY_PRESENCE_UNAVAILABLE', 503, true);
            let presence;
            try {
              presence = authorityService.historyPresence({ probes: added });
            } catch (_caught) {
              error('SENSOR_HISTORY_PRESENCE_UNAVAILABLE', 503, true);
            }
            const returned = presence && presence.probes;
            const validLast = value => value === null || (typeof value === 'string' && !Number.isNaN(Date.parse(value)));
            const exactPresenceKeys = item => item && typeof item === 'object' && !Array.isArray(item) && Object.keys(item).length === 5 && ['channel', 'terrarium', 'label', 'has_history', 'last'].every(key => Object.hasOwn(item, key));
            if (!Array.isArray(returned) || returned.length !== added.length || returned.some((item, index) => !exactPresenceKeys(item) || item.channel !== added[index].channel || item.terrarium !== added[index].terrarium || item.label !== added[index].label || typeof item.has_history !== 'boolean' || !validLast(item.last)) || new Set(returned.map(item => `${item.channel}\0${item.terrarium}\0${item.label}`)).size !== returned.length) error('SENSOR_HISTORY_PRESENCE_UNAVAILABLE', 503, true);
          }
          if (referenceZoneId && normalized.probes.some(probe => probe.terrarium === referenceZoneId)) ensureReferenceZone?.();
          return domain.request(normalized);
        }, { admission: true });
      } catch (err) {
        const message = String(err && err.message || '');
        if (/one_unresolved_node|UNIQUE constraint failed: sensor_assignment_operations\.node_id/i.test(message)) throw Object.assign(err, { code: 'SENSOR_ASSIGNMENT_OPERATION_CONFLICT', status: 409 });
        if (/already reserved|sensor_assignment_scope_reservations/i.test(message)) throw Object.assign(err, { code: 'SENSOR_ASSIGNMENT_SCOPE_CONFLICT', status: 409 });
        throw err;
      }
      const fields = { event: 'sensor_assignment_requested', actorUserId, outcome: 'success', operationId: normalized.operation_id, nodeId: normalized.node_id, requestHash: requestDocument.sha256 };
      try { audit?.(fields); } catch (err) { onAuditError?.(err, fields); }
      return result;
    } finally { canaryRequestInFlight = false; }
  }

  function cancel(body, actorUserId) {
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).join('\0') !== 'operation_id') error('SENSOR_ASSIGNMENT_INVALID');
    const operationId = canonical.normalizeUuid(body.operation_id);
    const result = withAssignmentRequest(domain => domain.cancel(operationId));
    const fields = { event: 'sensor_assignment_cancelled', actorUserId, outcome: 'success', operationId };
    try { audit?.(fields); } catch (err) { onAuditError?.(err, fields); }
    return result;
  }

  function listLogicalSeries(version) {
    return withAssignmentRequest(domain => {
      if (typeof domain.listLogicalSeries !== 'function') throw unavailable();
      return domain.listLogicalSeries(version === undefined ? undefined : { version });
    });
  }

  function updatePurpose(seriesId, body, actorUserId) {
    if (runtimeSchema !== 'v10') error('SENSOR_LOGICAL_SERIES_V10_REQUIRED', 409);
    if (!purposeEditEnabled) error('SENSOR_LOGICAL_PURPOSE_DISABLED', 503, true);
    const purposeKeys = ['operation_id', 'base_purpose_version', 'purpose'];
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== purposeKeys.length || purposeKeys.some(key => !Object.hasOwn(body, key))) error('SENSOR_LOGICAL_SERIES_INVALID');
    const input = {
      contract_version: 'sensor-logical-purpose-update-v1',
      operation_id: body.operation_id,
      series_id: seriesId,
      base_purpose_version: body.base_purpose_version,
      purpose: body.purpose
    };
    const result = withAssignmentRequest(domain => {
      if (typeof domain.updatePurpose !== 'function') error('SENSOR_LOGICAL_SERIES_V10_REQUIRED', 409);
      return domain.updatePurpose(input);
    });
    const requestHash = require('../sensor-authority-schema-v10').canonicalPurposeRequest(input).sha256;
    const fields = { event: 'sensor_logical_series_purpose_updated', actorUserId, outcome: 'success', operationId: input.operation_id, seriesId, requestHash };
    try { audit?.(fields); } catch (err) { onAuditError?.(err, fields); }
    return result;
  }

  function renameLogicalSeries(seriesId, body, actorUserId) {
    if (!controlsEnabled) return unavailable();
    if (!body || typeof body !== 'object' || Array.isArray(body)) error('SENSOR_LOGICAL_SERIES_INVALID');
    const input = {
      operation_id: body.operation_id,
      series_id: seriesId,
      base_name_version: body.base_name_version,
      name: body.name
    };
    const result = withAssignmentRequest(domain => {
      if (typeof domain.renameLogicalSeries !== 'function') throw unavailable();
      return domain.renameLogicalSeries(input);
    });
    const fields = { event: 'sensor_logical_series_renamed', actorUserId, outcome: 'success', operationId: input.operation_id, seriesId };
    try { audit?.(fields); } catch (err) { onAuditError?.(err, fields); }
    return result;
  }

  function submitConnection(method, body, actorUserId, event) {
    if (!controlsEnabled) return unavailable();
    if (!body || typeof body !== 'object' || Array.isArray(body)) error('SENSOR_ASSIGNMENT_INVALID');
    const destination = method === 'moveDestination' ? body : body.destination;
    if (!destination || typeof destination !== 'object') error('SENSOR_ASSIGNMENT_INVALID');
    const result = withAssignmentRequest(domain => {
      // The domain verifies the exact logical intent on replay, before any new side effects.
      if (body.operation_id && domain.getOperation?.(body.operation_id)) return domain[method](body);
      if (!registered(destination.terrarium, validateTerrarium, referenceZoneId)) error('SENSOR_TERRARIUM_UNKNOWN', 400);
      if (typeof domain[method] !== 'function') return unavailable();
      const maps = domain.listNodeMaps?.();
      const target = Array.isArray(maps) && maps.find(map => map?.node_id === body.node_id);
      if (!Array.isArray(target?.probes)) return unavailable();
      checkFleetOperations(maps, body);
      if (method === 'moveDestination') {
        for (const probe of canonical.normalizeProbes(target.probes)) {
          if (!registered(probe.terrarium, validateTerrarium, referenceZoneId)) error('SENSOR_TERRARIUM_UNKNOWN', 400);
          if (probe.channel === body.channel) error('SENSOR_ASSIGNMENT_CHANNEL_CONFLICT', 409);
        }
      }
      if (referenceZoneId && destination.terrarium === referenceZoneId) ensureReferenceZone?.();
      return domain[method](body);
    }, { admission: true });
    const fields = { event, actorUserId, outcome: 'success', operationId: body.operation_id, nodeId: body.node_id };
    try { audit?.(fields); } catch (err) { onAuditError?.(err, fields); }
    return result;
  }

  function assign(body, actorUserId) {
    return submitConnection('assign', body, actorUserId, 'sensor_logical_series_assigned');
  }

  function reassign(body, actorUserId) {
    return submitConnection('reassign', body, actorUserId, 'sensor_logical_series_reassigned');
  }

  function moveDestination(body, actorUserId) {
    return submitConnection('moveDestination', body, actorUserId, 'sensor_logical_series_moved');
  }

  function exportLogicalMetadata(format) {
    if (format === undefined) error('SENSOR_LOGICAL_EXPORT_FORMAT_REQUIRED', 400);
    if (format !== 'v2') error('SENSOR_LOGICAL_EXPORT_FORMAT_UNSUPPORTED', 400);
    if (runtimeSchema !== 'v10') error('SENSOR_LOGICAL_SERIES_V10_REQUIRED', 409);
    return withAssignmentRequest(domain => {
      if (typeof domain.exportLogicalSeriesMetadataV2 !== 'function') error('SENSOR_LOGICAL_SERIES_V10_REQUIRED', 409);
      return domain.exportLogicalSeriesMetadataV2();
    });
  }

  function previewLogicalMetadata(document) {
    if (!controlsEnabled) return unavailable();
    const canonicalV2 = require('../sensor-logical-series-v2-canonical');
    const parsed = canonicalV2.parseBoundedCompanionDocumentV10(document);
    const operationId = canonicalV2.importOperationId(parsed.sha256);
    if (typeof withLogicalImportMaintenance !== 'function') error('SENSOR_COORDINATOR_UNAVAILABLE', 503, true);
    return withLogicalImportMaintenance({ operationId, documentSha256: parsed.sha256, archiveVersion: parsed.value.version }, () => withAssignmentRequest(domain => {
      if (typeof domain.previewLogicalSeriesMetadataV10 !== 'function') error('SENSOR_LOGICAL_SERIES_V10_REQUIRED', 409);
      return domain.previewLogicalSeriesMetadataV10(parsed.bytes, validateTerrarium);
    }));
  }

  function applyLogicalMetadata(body, actorUserId) {
    if (!controlsEnabled) return unavailable();
    const canonicalV2 = require('../sensor-logical-series-v2-canonical');
    const parsed = canonicalV2.parseBoundedCompanionDocumentV10(body?.document);
    const operationId = canonicalV2.importOperationId(parsed.sha256);
    if (typeof withLogicalImportMaintenance !== 'function') error('SENSOR_COORDINATOR_UNAVAILABLE', 503, true);
    const result = withLogicalImportMaintenance({ operationId, documentSha256: parsed.sha256, archiveVersion: parsed.value.version }, () => withAssignmentRequest(domain => {
      if (typeof domain.applyLogicalSeriesMetadataV10 !== 'function') error('SENSOR_LOGICAL_SERIES_V10_REQUIRED', 409);
      return domain.applyLogicalSeriesMetadataV10(body, validateTerrarium);
    }));
    const fields = { event: 'sensor_logical_series_imported', actorUserId, outcome: 'success', operationId, documentSha256: parsed.sha256 };
    try { audit?.(fields); } catch (err) { onAuditError?.(err, fields); }
    return result;
  }

  return Object.freeze({
    list,
    operationStatus,
    request,
    cancel,
    unavailable,
    listLogicalSeries,
    updatePurpose,
    renameLogicalSeries,
    assign,
    reassign,
    moveDestination,
    exportLogicalMetadata,
    previewLogicalMetadata,
    applyLogicalMetadata
  });
}

module.exports = { createSensorAssignmentBrowserService };
