'use strict';

const canonical = require('../sensor-assignment-canonical');
let canaryRequestInFlight = false;

function error(code, status = 400, retryable = false) { throw Object.assign(new Error(code), { code, status, retryable }); }
function canaryInvalid(message) { throw Object.assign(new Error(message), { code: 'SENSOR_ASSIGNMENT_CANARY_INVALID', status: 400 }); }
function scopeKey(scope) { return `${scope.terrarium}\0${scope.label}`; }
function sameProbe(a, b) { return a.channel === b.channel && a.terrarium === b.terrarium && a.label === b.label; }

function validateParity(domain, normalized, validateTerrarium, referenceZoneId) {
  const maps = domain.listNodeMaps();
  if (!Array.isArray(maps)) canaryInvalid('Active assignment maps are unavailable.');
  const map = maps.find(item => item && item.node_id === normalized.node_id);
  if (!map || !Array.isArray(map.probes)) canaryInvalid('The requested node is unavailable.');
  let active;
  try { active = canonical.normalizeProbes(map.probes); } catch (_) { canaryInvalid('The active assignment map is invalid.'); }
  const desired = [...normalized.probes].sort((a, b) => a.channel - b.channel);
  const orderedActive = [...active].sort((a, b) => a.channel - b.channel);
  for (const probe of desired) {
    if (probe.terrarium !== referenceZoneId && typeof validateTerrarium !== 'function') error('SENSOR_TERRARIUM_VALIDATOR_UNAVAILABLE', 503, true);
    if (probe.terrarium !== referenceZoneId) {
      let valid;
      try { valid = validateTerrarium(probe.terrarium); } catch (_caught) { error('SENSOR_TERRARIUM_VALIDATOR_UNAVAILABLE', 503, true); }
      if (!valid) error('SENSOR_TERRARIUM_UNKNOWN', 400);
    }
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
  const unresolved = maps.filter(item => item && item.unresolved_operation && item.unresolved_operation.operation_id !== normalized.operation_id);
  if (unresolved.length) error('SENSOR_ASSIGNMENT_OPERATION_CONFLICT', 409);
  return { active };
}

function createSensorAssignmentBrowserService({ withAssignmentRequest, withAssignmentReadOnlyRequest, withLogicalImportMaintenance, authorityService, authorityDir, fs, path, runtimeSchema = 'v7', controlsEnabled, purposeEditEnabled = false, referenceZoneId, ensureReferenceZone, validateTerrarium, audit, onAuditError }) {
  const unavailable = () => error('SENSOR_ASSIGNMENT_V8_UNAVAILABLE', 503, true);

  function withMaintenance(owner, callback) {
    if (!authorityService || typeof authorityService.beginMaintenance !== 'function' || typeof authorityService.holdMaintenance !== 'function' || typeof authorityService.releaseMaintenance !== 'function') error('SENSOR_COORDINATOR_UNAVAILABLE', 503, true);
    const operationId = canonical.normalizeId(require('crypto').randomUUID(), 'operation_id');
    authorityService.beginMaintenance({ operationId, owner, type: 'import', scope: 'all' });
    try {
      authorityService.holdMaintenance(operationId);
      return callback();
    } finally {
      authorityService.releaseMaintenance(operationId);
    }
  }

  function list() {
    return withAssignmentRequest(domain => domain.listNodeMaps());
  }

  function request(body, actorUserId) {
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
          const { active } = validateParity(domain, normalized, validateTerrarium, referenceZoneId);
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
        });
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

  function assign(body, actorUserId) {
    if (!controlsEnabled) return unavailable();
    if (!body || typeof body !== 'object' || Array.isArray(body)) error('SENSOR_ASSIGNMENT_INVALID');
    const destination = body.destination;
    if (!destination || typeof destination !== 'object') error('SENSOR_ASSIGNMENT_INVALID');
    if (destination.terrarium !== referenceZoneId && typeof validateTerrarium === 'function') {
      let valid;
      try { valid = validateTerrarium(destination.terrarium); } catch (_) { error('SENSOR_TERRARIUM_VALIDATOR_UNAVAILABLE', 503, true); }
      if (!valid) error('SENSOR_TERRARIUM_UNKNOWN', 400);
    }
    if (referenceZoneId && destination.terrarium === referenceZoneId) ensureReferenceZone?.();

    const result = withAssignmentRequest(domain => {
      if (typeof domain.assign !== 'function') throw unavailable();
      return domain.assign(body);
    });
    const fields = { event: 'sensor_logical_series_assigned', actorUserId, outcome: 'success', operationId: body.operation_id, nodeId: body.node_id };
    try { audit?.(fields); } catch (err) { onAuditError?.(err, fields); }
    return result;
  }

  function reassign(body, actorUserId) {
    if (!controlsEnabled) return unavailable();
    if (!body || typeof body !== 'object' || Array.isArray(body)) error('SENSOR_ASSIGNMENT_INVALID');
    const destination = body.destination;
    if (!destination || typeof destination !== 'object') error('SENSOR_ASSIGNMENT_INVALID');
    if (destination.terrarium !== referenceZoneId && typeof validateTerrarium === 'function') {
      let valid;
      try { valid = validateTerrarium(destination.terrarium); } catch (_) { error('SENSOR_TERRARIUM_VALIDATOR_UNAVAILABLE', 503, true); }
      if (!valid) error('SENSOR_TERRARIUM_UNKNOWN', 400);
    }
    if (referenceZoneId && destination.terrarium === referenceZoneId) ensureReferenceZone?.();

    const result = withAssignmentRequest(domain => {
      if (typeof domain.reassign !== 'function') throw unavailable();
      return domain.reassign(body);
    });
    const fields = { event: 'sensor_logical_series_reassigned', actorUserId, outcome: 'success', operationId: body.operation_id, nodeId: body.node_id };
    try { audit?.(fields); } catch (err) { onAuditError?.(err, fields); }
    return result;
  }

  function moveDestination(body, actorUserId) {
    if (!controlsEnabled) return unavailable();
    if (!body || typeof body !== 'object' || Array.isArray(body)) error('SENSOR_ASSIGNMENT_INVALID');
    if (body.terrarium !== referenceZoneId && typeof validateTerrarium === 'function') {
      let valid;
      try { valid = validateTerrarium(body.terrarium); } catch (_) { error('SENSOR_TERRARIUM_VALIDATOR_UNAVAILABLE', 503, true); }
      if (!valid) error('SENSOR_TERRARIUM_UNKNOWN', 400);
    }
    if (referenceZoneId && body.terrarium === referenceZoneId) ensureReferenceZone?.();

    const result = withAssignmentRequest(domain => {
      if (typeof domain.moveDestination !== 'function') throw unavailable();
      return domain.moveDestination(body);
    });
    const fields = { event: 'sensor_logical_series_moved', actorUserId, outcome: 'success', operationId: body.operation_id, nodeId: body.node_id };
    try { audit?.(fields); } catch (err) { onAuditError?.(err, fields); }
    return result;
  }

  function exportLogicalMetadata(format) {
    if (runtimeSchema === 'v10' && format === undefined) error('SENSOR_LOGICAL_EXPORT_FORMAT_REQUIRED', 400);
    if (runtimeSchema === 'v10' && format !== 'v2') error('SENSOR_LOGICAL_EXPORT_FORMAT_UNSUPPORTED', 400);
    if (runtimeSchema !== 'v10' && format === 'v2') error('SENSOR_LOGICAL_SERIES_V10_REQUIRED', 409);
    if (runtimeSchema !== 'v10' && format !== undefined && format !== 'v1') error('SENSOR_LOGICAL_EXPORT_FORMAT_UNSUPPORTED', 400);
    return withAssignmentRequest(domain => {
      if (runtimeSchema === 'v10') {
        if (typeof domain.exportLogicalSeriesMetadataV2 !== 'function') error('SENSOR_LOGICAL_SERIES_V10_REQUIRED', 409);
        return domain.exportLogicalSeriesMetadataV2();
      }
      if (typeof domain.exportLogicalSeriesMetadata !== 'function') throw unavailable();
      return domain.exportLogicalSeriesMetadata();
    });
  }

  function previewLogicalMetadata(document) {
    if (!controlsEnabled) return unavailable();
    if (runtimeSchema === 'v10') {
      const canonicalV2 = require('../sensor-logical-series-v2-canonical');
      const parsed = canonicalV2.parseBoundedCompanionDocumentV10(document);
      const operationId = canonicalV2.importOperationId(parsed.sha256);
      if (typeof withLogicalImportMaintenance !== 'function') error('SENSOR_COORDINATOR_UNAVAILABLE', 503, true);
      return withLogicalImportMaintenance({ operationId, documentSha256: parsed.sha256, archiveVersion: parsed.value.version }, () => withAssignmentRequest(domain => {
        if (typeof domain.previewLogicalSeriesMetadataV10 !== 'function') error('SENSOR_LOGICAL_SERIES_V10_REQUIRED', 409);
        return domain.previewLogicalSeriesMetadataV10(parsed.bytes, validateTerrarium);
      }));
    }
    return withMaintenance('logical-series-preview', () => {
      const { importConfirmationCode, parseBoundedCompanionDocument } = require('../sensor-logical-series-canonical');
      const parsed = parseBoundedCompanionDocument(document);
      if (runtimeSchema === 'v8') {
        const terrariumIds = [];
        for (const item of parsed.value.series) terrariumIds.push(item.terrarium_id);
        for (const item of parsed.value.memberships) terrariumIds.push(item.terrarium_id);
        for (const terrariumId of new Set(terrariumIds)) if (!validateTerrarium?.(terrariumId)) error('SENSOR_LOGICAL_TERRARIUM_UNKNOWN', 400);
        return {
          contract_version: 'sensor-logical-series-import-v1', document_sha256: parsed.sha256,
          series_add: parsed.value.series.length, events_add: parsed.value.name_events.length,
          rename_requests_add: parsed.value.rename_requests.length, reservations_add: parsed.value.name_reservations.length,
          memberships_add: parsed.value.memberships.length, detached_memberships: 0,
          confirmation_code: importConfirmationCode(parsed.sha256)
        };
      }
      return withAssignmentRequest(domain => {
        if (typeof domain.previewLogicalSeriesMetadata !== 'function') throw unavailable();
        return domain.previewLogicalSeriesMetadata(parsed.bytes, validateTerrarium);
      });
    });
  }

  function stagePendingLogicalMetadata(document) {
    if (!authorityDir || !fs || !path) error('SENSOR_ASSIGNMENT_V8_UNAVAILABLE', 503, true);
    const { parseBoundedCompanionDocument } = require('../sensor-logical-series-canonical');
    const parsed = parseBoundedCompanionDocument(document);
    for (const terrariumId of new Set([...parsed.value.series.map(item => item.terrarium_id), ...parsed.value.memberships.map(item => item.terrarium_id)])) {
      if (!validateTerrarium?.(terrariumId)) error('SENSOR_LOGICAL_TERRARIUM_UNKNOWN', 400);
    }
    const pendingFile = path.join(authorityDir, 'pending-logical-series-import-v1.json');
    if (fs.existsSync(pendingFile)) {
      const existing = parseBoundedCompanionDocument(fs.readFileSync(pendingFile));
      if (existing.sha256 !== parsed.sha256) error('SENSOR_LOGICAL_IMPORT_CONFLICT', 409);
      return { contract_version: 'sensor-logical-series-import-v1', status: 'pending_staged', document_sha256: parsed.sha256, series_count: parsed.value.series.length };
    }
    const tempFile = path.join(authorityDir, `pending-logical-series-import-v1.json.tmp.${canonical.normalizeId(require('crypto').randomUUID(), 'temp')}`);

    const fd = fs.openSync(tempFile, 'w', 0o600);
    try {
      fs.writeSync(fd, parsed.bytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.chmodSync(tempFile, 0o600);
    fs.renameSync(tempFile, pendingFile);
    fs.chmodSync(pendingFile, 0o600);
    try {
      const dirFd = fs.openSync(authorityDir, 'r');
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    } catch (_) {}

    return {
      contract_version: 'sensor-logical-series-import-v1',
      status: 'pending_staged',
      document_sha256: parsed.sha256,
      series_count: parsed.value.series.length
    };
  }

  function applyLogicalMetadata(body, actorUserId) {
    if (!controlsEnabled) return unavailable();
    if (runtimeSchema === 'v10') {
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
    const { canonicalBytes, parseBoundedCompanionDocument } = require('../sensor-logical-series-canonical');
    const parsedDocument = parseBoundedCompanionDocument(body?.document);
    if (!body?.document || !canonicalBytes(body.document).equals(parsedDocument.bytes)) error('SENSOR_LOGICAL_IMPORT_INVALID', 400);
    if (runtimeSchema === 'v8') {
      const { importConfirmationCode } = require('../sensor-logical-series-canonical');
      if (body?.document_sha256 !== parsedDocument.sha256 || body?.confirmation_code !== importConfirmationCode(parsedDocument.sha256)) error('SENSOR_LOGICAL_IMPORT_INVALID', 400);
      return withMaintenance('logical-series-stage', () => stagePendingLogicalMetadata(parsedDocument.bytes));
    }
    const result = withMaintenance('logical-series-apply', () => withAssignmentRequest(domain => {
        if (typeof domain.applyLogicalSeriesMetadata !== 'function') throw unavailable();
        return domain.applyLogicalSeriesMetadata(body, validateTerrarium);
      }));
    const fields = { event: 'sensor_logical_series_imported', actorUserId, outcome: 'success', documentSha256: body?.document_sha256 };
    try { audit?.(fields); } catch (err) { onAuditError?.(err, fields); }
    return result;
  }

  return Object.freeze({
    list,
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
