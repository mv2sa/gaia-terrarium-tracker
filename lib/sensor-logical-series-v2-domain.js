'use strict';

const {
  importOperationId,
  importConfirmationCodeV2,
  canonicalImportRecoveryMetadata,
  parseBoundedCompanionDocumentV10,
  canonicalBytes,
  sha256,
  canonicalPurposeRequest
} = require('./sensor-logical-series-v2-canonical');
const { validateV10, canonicalImportApplicationResult } = require('./sensor-authority-schema-v10');
const { exportLogicalSeriesMetadataV2: exportLogicalSeriesMetadataV2Helper } = require('./sensor-logical-series-v2-export');

function domainError(code, message, status, retryable) {
  return Object.assign(new Error(message), { code, status, retryable });
}

function exact(value, keys, name) {
  const actual = Object.keys(value);
  if (actual.length !== keys.length || keys.some(k => !Object.hasOwn(value, k))) {
    throw domainError('SENSOR_LOGICAL_IMPORT_INVALID', `${name} has unexpected keys.`, 400, false);
  }
}

function sameFields(left, right, fields) {
  return fields.every(field => left[field] === right[field]);
}

function groupImportItemsBySeries(items) {
  const map = new Map();
  for (const item of items) {
    if (!map.has(item.series_id)) map.set(item.series_id, []);
    map.get(item.series_id).push(item);
  }
  return map;
}

function createSensorLogicalSeriesV2Domain({
  database,
  now = Date.now,
  step = () => {}
}) {
  if (!database || typeof database.prepare !== 'function' || typeof database.transaction !== 'function') {
    throw new TypeError('A sensor authority database is required.');
  }

  const transact = callback => database.transaction(callback).immediate();
  const fail = (code, message, status) => { throw domainError(code, message, status, false); };

  function assertV10Schema() {
    if (database.pragma('user_version', { simple: true }) !== 10) {
      fail('SENSOR_AUTHORITY_SCHEMA_VERSION_INVALID', 'Sensor authority database must be schema version 10.', 500);
    }
  }

  function validateTerrariums(terrariums, validateTerrarium) {
    if (typeof validateTerrarium === 'function') {
      for (const t of terrariums) {
        let valid;
        try {
          valid = validateTerrarium(t);
        } catch (_) {
          fail('SENSOR_TERRARIUM_VALIDATOR_UNAVAILABLE', 'Strict terrarium validator unavailable.', 503);
        }
        if (!valid) {
          fail('SENSOR_LOGICAL_TERRARIUM_UNKNOWN', 'Unknown terrarium in import.', 400);
        }
      }
    }
  }

  function validateCoordinatorHeld(documentSha256, archiveVersion, operationId) {
    const lock = database.prepare('SELECT * FROM sensor_writer_coordinator WHERE singleton=1').get();
    if (!lock ||
        lock.operation_id !== operationId ||
        lock.owner !== 'v10-logical-series-companion-import' ||
        lock.type !== 'import' ||
        lock.scope !== 'all' ||
        lock.phase !== 'held') {
      fail('SENSOR_LOGICAL_IMPORT_RECOVERY_BLOCKED', 'Writer coordinator is not in held import phase for this document.', 503);
    }
    const expectedMeta = canonicalImportRecoveryMetadata({
      contract_version: 'sensor-logical-series-companion-import-coordinator-v1',
      operation_id: operationId,
      document_sha256: documentSha256,
      archive_version: archiveVersion
    });
    if (lock.recovery_metadata !== expectedMeta.bytes.toString('utf8')) {
      fail('SENSOR_LOGICAL_IMPORT_RECOVERY_BLOCKED', 'Writer coordinator recovery metadata mismatch.', 503);
    }
  }

  function exactStoredProof(existingProof, documentSha256, archiveVersion, operationId) {
    if (existingProof.document_sha256 !== documentSha256 ||
        existingProof.operation_id !== operationId ||
        existingProof.archive_version !== archiveVersion) {
      fail('SENSOR_LOGICAL_IMPORT_OPERATION_CONFLICT', 'Import document conflict with stored operation proof.', 409);
    }
    let parsedProof;
    try {
      parsedProof = canonicalImportApplicationResult(JSON.parse(existingProof.result_blob.toString('utf8')));
    } catch (_) {
      fail('SENSOR_LOGICAL_IMPORT_RECOVERY_BLOCKED', 'Stored application proof is corrupt.', 503);
    }
    if (!parsedProof.bytes.equals(existingProof.result_blob)) {
      fail('SENSOR_LOGICAL_IMPORT_RECOVERY_BLOCKED', 'Stored application proof is corrupt.', 503);
    }
    if (parsedProof.sha256 !== existingProof.result_hash) {
      fail('SENSOR_LOGICAL_IMPORT_RECOVERY_BLOCKED', 'Stored application proof is corrupt.', 503);
    }
    if (!sameFields(parsedProof.value, existingProof, ['operation_id', 'document_sha256', 'archive_version', 'applied_at_ms'])) {
      fail('SENSOR_LOGICAL_IMPORT_RECOVERY_BLOCKED', 'Stored application proof is corrupt.', 503);
    }
    return parsedProof;
  }

  function exportLogicalSeriesMetadataV2() {
    return exportLogicalSeriesMetadataV2Helper({
      database,
      assertV10Schema,
      transact,
      fail,
      sha256,
      canonicalBytes,
      now
    });
  }

  function reconcileSeriesNameHistory(s, existing, impEvents) {
    const localEvents = database.prepare('SELECT * FROM sensor_logical_name_events WHERE series_id=? ORDER BY new_version, event_id').all(s.series_id);
    const minLen = Math.min(localEvents.length, impEvents.length);
    for (let i = 0; i < minLen; i += 1) {
      if (!sameFields(localEvents[i], impEvents[i], ['entry_sha256', 'event_id', 'operation_id', 'prior_name', 'new_name', 'prior_version', 'new_version', 'request_sha256', 'created_at_ms'])) {
        fail('SENSOR_LOGICAL_IMPORT_CONFLICT', 'Name event chain diverges.', 409);
      }
    }
    if (impEvents.length > localEvents.length) {
      const extension = impEvents[localEvents.length];
      if (!extension || extension.prior_name !== existing.name || extension.prior_version !== existing.name_version) {
        fail('SENSOR_LOGICAL_IMPORT_CONFLICT', 'Name event chain does not link to existing series state.', 409);
      }
    } else if (impEvents.length === localEvents.length) {
      if (s.name !== existing.name || s.name_version !== existing.name_version) {
        fail('SENSOR_LOGICAL_IMPORT_CONFLICT', 'Series has conflicting name or version without event chain.', 409);
      }
    } else {
      const tipName = impEvents.length > 0 ? impEvents[impEvents.length - 1].new_name : localEvents[0].prior_name;
      const tipVer = impEvents.length > 0 ? impEvents[impEvents.length - 1].new_version : 1;
      if (s.name !== tipName || s.name_version !== tipVer) {
        fail('SENSOR_LOGICAL_IMPORT_CONFLICT', 'Imported series name does not match historical series state.', 409);
      }
    }
  }

  function reconcileSeriesPurposeHistory(s, existing, archiveVersion, impPEvents, impPReqs) {
    if (archiveVersion === 1) {
      if (existing.purpose_version === 1) {
        if (existing.purpose !== s.purpose) {
          fail('SENSOR_LOGICAL_IMPORT_CONFLICT', 'Series purpose conflict.', 409);
        }
      } else {
        const firstEvent = database.prepare('SELECT prior_purpose FROM sensor_logical_purpose_events WHERE series_id=? AND prior_version=1').get(s.series_id);
        const historicalV1Purpose = firstEvent.prior_purpose;
        if (historicalV1Purpose !== s.purpose) {
          fail('SENSOR_LOGICAL_IMPORT_CONFLICT', 'Historical purpose origin mismatch.', 409);
        }
      }
      return;
    }

    const localPEvents = database.prepare('SELECT * FROM sensor_logical_purpose_events WHERE series_id=? ORDER BY new_version, event_id').all(s.series_id);
    const minPLen = Math.min(localPEvents.length, impPEvents.length);
    for (let i = 0; i < minPLen; i += 1) {
      if (!sameFields(localPEvents[i], impPEvents[i], ['entry_sha256', 'event_id', 'operation_id', 'prior_purpose', 'new_purpose', 'prior_version', 'new_version', 'request_sha256', 'created_at_ms'])) {
        fail('SENSOR_LOGICAL_IMPORT_CONFLICT', 'Purpose event chain diverges.', 409);
      }
    }
    if (impPEvents.length > localPEvents.length) {
      const extension = impPEvents[localPEvents.length];
      if (!extension || extension.prior_purpose !== existing.purpose || extension.prior_version !== existing.purpose_version) {
        fail('SENSOR_LOGICAL_IMPORT_CONFLICT', 'Purpose event chain does not link to existing series state.', 409);
      }
    } else if (impPEvents.length === localPEvents.length) {
      if (s.purpose !== existing.purpose || s.purpose_version !== existing.purpose_version) {
        fail('SENSOR_LOGICAL_IMPORT_CONFLICT', 'Series has conflicting purpose or version without event chain.', 409);
      }
    } else {
      const tipPurpose = impPEvents.length > 0 ? impPEvents[impPEvents.length - 1].new_purpose : localPEvents[0].prior_purpose;
      const tipPVer = impPEvents.length > 0 ? impPEvents[impPEvents.length - 1].new_version : 1;
      if (s.purpose !== tipPurpose || s.purpose_version !== tipPVer) {
        fail('SENSOR_LOGICAL_IMPORT_CONFLICT', 'Imported series purpose does not match historical series state.', 409);
      }
    }

    for (const r of impPReqs) {
      if (r.result === 'no_change' && r.base_purpose_version < existing.purpose_version) {
        const localReq = database.prepare('SELECT 1 FROM sensor_logical_purpose_requests WHERE operation_id=?').get(r.operation_id);
        if (!localReq) {
          fail('SENSOR_LOGICAL_IMPORT_CONFLICT', 'Historical purpose request missing behind local tip.', 409);
        }
      }
    }
  }

  function reconcileSeriesDefinitions(series, archiveVersion, importEventsBySeries, importPurposeEventsBySeries, importPurposeRequestsBySeries) {
    for (const s of series) {
      const scopeOwner = database.prepare('SELECT series_id FROM sensor_logical_series WHERE terrarium_id=? AND recorded_label=?').get(s.terrarium_id, s.recorded_label);
      if (scopeOwner && scopeOwner.series_id !== s.series_id) {
        fail('SENSOR_LOGICAL_IMPORT_CONFLICT', 'Series scope conflict.', 409);
      }

      const existing = database.prepare('SELECT * FROM sensor_logical_series WHERE series_id=?').get(s.series_id);
      if (existing) {
        if (existing.terrarium_id !== s.terrarium_id || existing.recorded_label !== s.recorded_label || existing.created_at_ms !== s.created_at_ms) {
          fail('SENSOR_LOGICAL_IMPORT_CONFLICT', 'Series definition conflict.', 409);
        }

        reconcileSeriesNameHistory(s, existing, importEventsBySeries.get(s.series_id) || []);
        reconcileSeriesPurposeHistory(s, existing, archiveVersion, importPurposeEventsBySeries.get(s.series_id) || [], importPurposeRequestsBySeries.get(s.series_id) || []);
      }
    }
  }

  function reconcileReservationsAndMemberships(name_reservations, memberships) {
    for (const r of name_reservations) {
      const existing = database.prepare('SELECT * FROM sensor_logical_name_reservations WHERE terrarium_id=? AND name=?').get(r.terrarium_id, r.name);
      if (existing && !sameFields(existing, r, ['series_id', 'reserved_at_ms'])) {
        fail('SENSOR_LOGICAL_NAME_CONFLICT', 'Name reservation conflict.', 409);
      }
    }

    for (const m of memberships) {
      const localProducer = database.prepare('SELECT * FROM sensor_producers WHERE producer_id=?').get(m.producer_id);
      if (localProducer && !sameFields(localProducer, { terrarium_id: m.terrarium_id, label: m.recorded_label }, ['terrarium_id', 'label'])) {
        fail('SENSOR_LOGICAL_IMPORT_CONFLICT', 'Producer scope conflict.', 409);
      }
      const existingMem = database.prepare('SELECT * FROM sensor_logical_memberships WHERE producer_id=?').get(m.producer_id);
      if (existingMem && !sameFields(existingMem, m, ['series_id', 'terrarium_id', 'recorded_label', 'reason', 'linked_at_ms'])) {
        fail('SENSOR_LOGICAL_IMPORT_CONFLICT', 'Membership conflict.', 409);
      }
    }
  }

  function reconcileImmutableEventsAndRequests(name_events, rename_requests, purpose_events, purpose_requests) {
    for (const event of name_events) {
      const existing = database.prepare('SELECT event_id, operation_id, series_id, prior_name, new_name, prior_version, new_version, request_sha256, created_at_ms, entry_sha256 FROM sensor_logical_name_events WHERE event_id=?').get(event.event_id);
      if (existing && !sameFields(existing, event, Object.keys(existing))) {
        fail('SENSOR_LOGICAL_IMPORT_CONFLICT', 'Name event conflicts with local immutable content.', 409);
      }
      const opCollision = database.prepare('SELECT event_id, operation_id, series_id, prior_name, new_name, prior_version, new_version, request_sha256, created_at_ms, entry_sha256 FROM sensor_logical_name_events WHERE operation_id=?').get(event.operation_id);
      if (opCollision && !sameFields(opCollision, event, Object.keys(opCollision))) {
        fail('SENSOR_LOGICAL_IMPORT_CONFLICT', 'Name event operation conflicts with local immutable content.', 409);
      }
    }

    for (const request of rename_requests) {
      const existing = database.prepare('SELECT operation_id, series_id, request_sha256, result, name, name_version, created_at_ms FROM sensor_logical_rename_requests WHERE operation_id=?').get(request.operation_id);
      if (existing && !sameFields(existing, request, Object.keys(existing))) {
        fail('SENSOR_LOGICAL_IMPORT_CONFLICT', 'Rename request conflicts with local immutable content.', 409);
      }
    }

    for (const event of purpose_events) {
      const existing = database.prepare('SELECT event_id, operation_id, series_id, prior_purpose, new_purpose, prior_version, new_version, request_sha256, created_at_ms, entry_sha256 FROM sensor_logical_purpose_events WHERE event_id=?').get(event.event_id);
      if (existing && !sameFields(existing, event, Object.keys(existing))) {
        fail('SENSOR_LOGICAL_IMPORT_CONFLICT', 'Purpose event conflicts with local immutable content.', 409);
      }
      const opCollision = database.prepare('SELECT event_id, operation_id, series_id, prior_purpose, new_purpose, prior_version, new_version, request_sha256, created_at_ms, entry_sha256 FROM sensor_logical_purpose_events WHERE operation_id=?').get(event.operation_id);
      if (opCollision && !sameFields(opCollision, event, Object.keys(opCollision))) {
        fail('SENSOR_LOGICAL_IMPORT_CONFLICT', 'Purpose event operation conflicts with local immutable content.', 409);
      }
    }

    for (const request of purpose_requests) {
      const existing = database.prepare('SELECT operation_id, series_id, base_purpose_version, purpose, request_sha256, result, purpose_version, created_at_ms FROM sensor_logical_purpose_requests WHERE operation_id=?').get(request.operation_id);
      if (existing && !sameFields(existing, request, Object.keys(existing))) {
        fail('SENSOR_LOGICAL_IMPORT_CONFLICT', 'Purpose request conflicts with local immutable content.', 409);
      }
    }
  }

  function validateAndReconcileDocument(validated, validateTerrarium) {
    const archiveVersion = validated.value.version;
    const {
      series,
      name_events,
      rename_requests,
      name_reservations,
      memberships,
      purpose_events = [],
      purpose_requests = []
    } = validated.value;

    const terrariums = new Set([
      ...series.map(s => s.terrarium_id),
      ...name_reservations.map(r => r.terrarium_id),
      ...memberships.map(m => m.terrarium_id)
    ]);
    validateTerrariums(terrariums, validateTerrarium);

    const importEventsBySeries = groupImportItemsBySeries(name_events);
    const importPurposeEventsBySeries = groupImportItemsBySeries(purpose_events);
    const importPurposeRequestsBySeries = groupImportItemsBySeries(purpose_requests);

    reconcileSeriesDefinitions(series, archiveVersion, importEventsBySeries, importPurposeEventsBySeries, importPurposeRequestsBySeries);
    reconcileReservationsAndMemberships(name_reservations, memberships);
    reconcileImmutableEventsAndRequests(name_events, rename_requests, purpose_events, purpose_requests);

    return {
      importEventsBySeries,
      importPurposeEventsBySeries,
      importPurposeRequestsBySeries
    };
  }

  function previewLogicalSeriesMetadataV10(document, validateTerrarium) {
    assertV10Schema();
    const validated = parseBoundedCompanionDocumentV10(document);
    const archive_version = validated.value.version;
    const document_sha256 = validated.sha256;
    const operation_id = importOperationId(document_sha256);
    const confirmation_code = importConfirmationCodeV2(document_sha256);

    const existingProof = database.prepare('SELECT * FROM sensor_logical_import_applications WHERE document_sha256=? OR operation_id=?').get(document_sha256, operation_id);
    if (existingProof) {
      exactStoredProof(existingProof, document_sha256, archive_version, operation_id);
      return {
        contract_version: 'sensor-logical-series-import-preview-v2',
        operation_id,
        document_sha256,
        archive_version,
        result: 'already_applied',
        series_add: 0,
        name_events_add: 0,
        rename_requests_add: 0,
        purpose_events_add: 0,
        purpose_requests_add: 0,
        reservations_add: 0,
        memberships_add: 0,
        detached_memberships: 0,
        confirmation_code
      };
    }

    validateAndReconcileDocument(validated, validateTerrarium);

    const { series, name_events, rename_requests, name_reservations, memberships } = validated.value;
    const previewPurposeEvents = archive_version === 2 ? validated.value.purpose_events : [];
    const previewPurposeRequests = archive_version === 2 ? validated.value.purpose_requests : [];
    const missing = (items, lookup) => items.filter(item => !lookup(item));
    const missingSeries = missing(series, s => database.prepare('SELECT 1 FROM sensor_logical_series WHERE series_id=?').get(s.series_id));
    const missingNameEvents = missing(name_events, e => database.prepare('SELECT 1 FROM sensor_logical_name_events WHERE event_id=?').get(e.event_id));
    const missingRenameRequests = missing(rename_requests, r => database.prepare('SELECT 1 FROM sensor_logical_rename_requests WHERE operation_id=?').get(r.operation_id));
    const missingPurposeEvents = missing(previewPurposeEvents, e => database.prepare('SELECT 1 FROM sensor_logical_purpose_events WHERE event_id=?').get(e.event_id));
    const missingPurposeRequests = missing(previewPurposeRequests, r => database.prepare('SELECT 1 FROM sensor_logical_purpose_requests WHERE operation_id=?').get(r.operation_id));
    const missingReservations = missing(name_reservations, r => database.prepare('SELECT 1 FROM sensor_logical_name_reservations WHERE terrarium_id=? AND name=?').get(r.terrarium_id, r.name));
    const missingMemberships = missing(memberships, m => database.prepare('SELECT 1 FROM sensor_logical_memberships WHERE series_id=? AND producer_id=?').get(m.series_id, m.producer_id));
    const series_add = missingSeries.length;
    const name_events_add = missingNameEvents.length;
    const rename_requests_add = missingRenameRequests.length;
    const purpose_events_add = missingPurposeEvents.length;
    const purpose_requests_add = missingPurposeRequests.length;
    const reservations_add = missingReservations.length;
    const memberships_add = missingMemberships.length;
    const detached_memberships = missingMemberships.filter(m => !database.prepare('SELECT 1 FROM sensor_producers WHERE producer_id=?').get(m.producer_id)).length;

    let statusCorrection = false;
    const allSeries = database.prepare("SELECT series_id, terrarium_id, recorded_label, status FROM sensor_logical_series WHERE status<>'staged'").all();
    for (const item of allSeries) {
      const activeGen = database.prepare("SELECT 1 FROM sensor_generations WHERE terrarium_id=? AND label=? AND state='active' AND purpose='capture'").get(item.terrarium_id, item.recorded_label);
      const hasProducers = database.prepare('SELECT 1 FROM sensor_producers WHERE terrarium_id=? AND label=?').get(item.terrarium_id, item.recorded_label);
      const intended = activeGen ? 'active' : (hasProducers ? 'retired' : 'detached');
      if (item.status !== intended) statusCorrection = true;
    }

    const totalAdded = series_add + name_events_add + rename_requests_add + purpose_events_add + purpose_requests_add + reservations_add + memberships_add;
    const result = (totalAdded === 0 && !statusCorrection) ? 'no_change' : 'changes';

    return {
      contract_version: 'sensor-logical-series-import-preview-v2',
      operation_id,
      document_sha256,
      archive_version,
      result,
      series_add,
      name_events_add,
      rename_requests_add,
      purpose_events_add,
      purpose_requests_add,
      reservations_add,
      memberships_add,
      detached_memberships,
      confirmation_code
    };
  }

  function applyLogicalSeriesMetadataV10(input, validateTerrarium) {
    assertV10Schema();
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      fail('SENSOR_LOGICAL_IMPORT_INVALID', 'Input must be an object.', 400);
    }
    exact(input, ['document', 'document_sha256', 'confirmation_code'], 'apply_request');

    const validated = parseBoundedCompanionDocumentV10(input.document);
    const archive_version = validated.value.version;
    const document_sha256 = validated.sha256;
    if (input.document_sha256 !== document_sha256) {
      fail('SENSOR_LOGICAL_IMPORT_INVALID', 'document_sha256 mismatch.', 400);
    }
    const expectedCode = importConfirmationCodeV2(document_sha256);
    if (input.confirmation_code !== expectedCode) {
      fail('SENSOR_LOGICAL_IMPORT_INVALID', 'confirmation_code mismatch.', 400);
    }
    const operation_id = importOperationId(document_sha256);

    const {
      series,
      name_events,
      rename_requests,
      name_reservations,
      memberships
    } = validated.value;

    let responseResult;
    transact(() => {
      step('v2-import-transaction-begin', database);
      validateCoordinatorHeld(document_sha256, archive_version, operation_id);

      const existingProof = database.prepare('SELECT * FROM sensor_logical_import_applications WHERE document_sha256=? OR operation_id=?').get(document_sha256, operation_id);
      if (existingProof) {
        const parsedProof = exactStoredProof(existingProof, document_sha256, archive_version, operation_id);
        validateV10(database, () => fail('SENSOR_LOGICAL_IMPORT_INVALID', 'Database validation failed.', 400));
        responseResult = {
          contract_version: 'sensor-logical-series-import-v2',
          operation_id,
          document_sha256,
          archive_version,
          result: parsedProof.value.result,
          replayed: true,
          series_added: parsedProof.value.series_added,
          name_events_added: parsedProof.value.name_events_added,
          rename_requests_added: parsedProof.value.rename_requests_added,
          purpose_events_added: parsedProof.value.purpose_events_added,
          purpose_requests_added: parsedProof.value.purpose_requests_added,
          reservations_added: parsedProof.value.reservations_added,
          memberships_added: parsedProof.value.memberships_added,
          detached_memberships: parsedProof.value.detached_memberships
        };
        return;
      }

      const {
        importEventsBySeries,
        importPurposeEventsBySeries,
        importPurposeRequestsBySeries
      } = validateAndReconcileDocument(validated, validateTerrarium);

      let series_added = 0;
      const insertSeries = database.prepare('INSERT INTO sensor_logical_series (series_id, terrarium_id, recorded_label, name, purpose, name_version, status, created_at_ms, updated_at_ms, purpose_version) VALUES (?,?,?,?,?,1,?,?,?,1)');
      for (const s of series) {
        const existing = database.prepare('SELECT series_id FROM sensor_logical_series WHERE series_id=?').get(s.series_id);
        if (!existing) {
          const impEvents = importEventsBySeries.get(s.series_id) || [];
          const initialName = impEvents.length > 0 ? impEvents[0].prior_name : s.name;
          const impPEvents = importPurposeEventsBySeries.get(s.series_id) || [];
          const initialPurpose = impPEvents.length > 0 ? impPEvents[0].prior_purpose : s.purpose;
          const activeGen = database.prepare("SELECT 1 FROM sensor_generations WHERE terrarium_id=? AND label=? AND state='active' AND purpose='capture'").get(s.terrarium_id, s.recorded_label);
          const hasProducers = database.prepare('SELECT 1 FROM sensor_producers WHERE terrarium_id=? AND label=?').get(s.terrarium_id, s.recorded_label);
          const localStatus = activeGen ? 'active' : (hasProducers ? 'retired' : 'detached');
          insertSeries.run(s.series_id, s.terrarium_id, s.recorded_label, initialName, initialPurpose, localStatus, s.created_at_ms, s.created_at_ms);
          series_added += 1;
        }
      }
      step('v2-import-series', database);

      let reservations_added = 0;
      const insertRes = database.prepare('INSERT INTO sensor_logical_name_reservations (terrarium_id, name, series_id, reserved_at_ms) VALUES (?,?,?,?)');
      for (const r of name_reservations) {
        if (!database.prepare('SELECT 1 FROM sensor_logical_name_reservations WHERE terrarium_id=? AND name=?').get(r.terrarium_id, r.name)) {
          insertRes.run(r.terrarium_id, r.name, r.series_id, r.reserved_at_ms);
          reservations_added += 1;
        }
      }

      let name_events_added = 0;
      const insertEvent = database.prepare('INSERT INTO sensor_logical_name_events (event_id, operation_id, series_id, prior_name, new_name, prior_version, new_version, request_sha256, created_at_ms, entry_sha256) VALUES (?,?,?,?,?,?,?,?,?,?)');
      for (const e of name_events) {
        if (!database.prepare('SELECT 1 FROM sensor_logical_name_events WHERE event_id=?').get(e.event_id)) {
          insertEvent.run(e.event_id, e.operation_id, e.series_id, e.prior_name, e.new_name, e.prior_version, e.new_version, e.request_sha256, e.created_at_ms, e.entry_sha256);
          name_events_added += 1;
        }
      }

      let rename_requests_added = 0;
      const insertRename = database.prepare('INSERT INTO sensor_logical_rename_requests (operation_id, series_id, request_sha256, result, name, name_version, created_at_ms) VALUES (?,?,?,?,?,?,?)');
      for (const r of rename_requests) {
        if (!database.prepare('SELECT 1 FROM sensor_logical_rename_requests WHERE operation_id=?').get(r.operation_id)) {
          insertRename.run(r.operation_id, r.series_id, r.request_sha256, r.result, r.name, r.name_version, r.created_at_ms);
          rename_requests_added += 1;
        }
      }

      for (const s of series) {
        const cur = database.prepare('SELECT name, name_version FROM sensor_logical_series WHERE series_id=?').get(s.series_id);
        if (cur && s.name_version > cur.name_version) {
          database.prepare('UPDATE sensor_logical_series SET name=?, name_version=?, updated_at_ms=? WHERE series_id=?').run(s.name, s.name_version, s.created_at_ms, s.series_id);
        }
      }
      step('v2-import-name', database);

      let purpose_events_added = 0;
      let purpose_requests_added = 0;
      if (archive_version === 2) {
        const insertPurposeReq = database.prepare('INSERT INTO sensor_logical_purpose_requests (operation_id, series_id, base_purpose_version, purpose, request_blob, request_sha256, result, purpose_version, created_at_ms) VALUES (?,?,?,?,?,?,?,?,?)');
        const insertPurposeEvent = database.prepare('INSERT INTO sensor_logical_purpose_events (event_id, operation_id, series_id, prior_purpose, new_purpose, prior_version, new_version, request_sha256, created_at_ms, entry_sha256) VALUES (?,?,?,?,?,?,?,?,?,?)');

        for (const s of series) {
          const cur = database.prepare('SELECT purpose, purpose_version FROM sensor_logical_series WHERE series_id=?').get(s.series_id);
          const impPEvents = importPurposeEventsBySeries.get(s.series_id) || [];
          const impPRequests = importPurposeRequestsBySeries.get(s.series_id) || [];

          for (let v = cur.purpose_version; v <= s.purpose_version; v += 1) {
            const noChangeReqs = impPRequests.filter(r => r.result === 'no_change' && r.base_purpose_version === v &&
              !database.prepare('SELECT 1 FROM sensor_logical_purpose_requests WHERE operation_id=?').get(r.operation_id));
            for (const r of noChangeReqs) {
              const reqDoc = canonicalPurposeRequest({
                contract_version: 'sensor-logical-purpose-update-v1',
                operation_id: r.operation_id,
                series_id: r.series_id,
                base_purpose_version: r.base_purpose_version,
                purpose: r.purpose
              }, { allowWhitespaceOnly: true });
              insertPurposeReq.run(r.operation_id, r.series_id, r.base_purpose_version, r.purpose, reqDoc.bytes, r.request_sha256, r.result, r.purpose_version, r.created_at_ms);
              purpose_requests_added += 1;
            }

            if (v < s.purpose_version) {
              const event = impPEvents.find(e => e.prior_version === v && e.new_version === v + 1);
              const req = impPRequests.find(r => r.operation_id === event.operation_id);
              const reqDoc = canonicalPurposeRequest({
                contract_version: 'sensor-logical-purpose-update-v1',
                operation_id: req.operation_id,
                series_id: req.series_id,
                base_purpose_version: req.base_purpose_version,
                purpose: req.purpose
              }, { allowWhitespaceOnly: true });
              insertPurposeReq.run(req.operation_id, req.series_id, req.base_purpose_version, req.purpose, reqDoc.bytes, req.request_sha256, req.result, req.purpose_version, req.created_at_ms);
              purpose_requests_added += 1;
              insertPurposeEvent.run(event.event_id, event.operation_id, event.series_id, event.prior_purpose, event.new_purpose, event.prior_version, event.new_version, event.request_sha256, event.created_at_ms, event.entry_sha256);
              purpose_events_added += 1;
              database.prepare('UPDATE sensor_logical_series SET purpose=?, purpose_version=?, updated_at_ms=? WHERE series_id=?').run(event.new_purpose, v + 1, event.created_at_ms, s.series_id);
            }
          }
        }
      }
      step('v2-import-purpose', database);

      let memberships_added = 0;
      let detached_memberships = 0;
      const insertMem = database.prepare('INSERT INTO sensor_logical_memberships (series_id, producer_id, terrarium_id, recorded_label, reason, linked_at_ms) VALUES (?,?,?,?,?,?)');
      for (const m of memberships) {
        if (!database.prepare('SELECT 1 FROM sensor_logical_memberships WHERE series_id=? AND producer_id=?').get(m.series_id, m.producer_id)) {
          insertMem.run(m.series_id, m.producer_id, m.terrarium_id, m.recorded_label, m.reason, m.linked_at_ms);
          memberships_added += 1;
          if (!database.prepare('SELECT 1 FROM sensor_producers WHERE producer_id=?').get(m.producer_id)) {
            detached_memberships += 1;
          }
        }
      }

      let statusUpdated = false;
      const allSeries = database.prepare("SELECT series_id, terrarium_id, recorded_label, status FROM sensor_logical_series WHERE status<>'staged'").all();
      for (const item of allSeries) {
        const activeGen = database.prepare("SELECT 1 FROM sensor_generations WHERE terrarium_id=? AND label=? AND state='active' AND purpose='capture'").get(item.terrarium_id, item.recorded_label);
        const hasProducers = database.prepare('SELECT 1 FROM sensor_producers WHERE terrarium_id=? AND label=?').get(item.terrarium_id, item.recorded_label);
        const intendedStatus = activeGen ? 'active' : (hasProducers ? 'retired' : 'detached');
        if (item.status !== intendedStatus) {
          database.prepare('UPDATE sensor_logical_series SET status=?, updated_at_ms=? WHERE series_id=?').run(intendedStatus, now(), item.series_id);
          statusUpdated = true;
        }
      }
      step('v2-import-memberships-status', database);

      step('v2-import-before-proof', database);
      const totalAdded = series_added + name_events_added + rename_requests_added + purpose_events_added + purpose_requests_added + reservations_added + memberships_added;
      const result = (totalAdded === 0 && !statusUpdated) ? 'no_change' : 'applied';

      const proofPayload = {
        contract_version: 'sensor-logical-series-import-application-v1',
        operation_id,
        document_sha256,
        archive_version,
        result,
        series_added,
        name_events_added,
        rename_requests_added,
        purpose_events_added,
        purpose_requests_added,
        reservations_added,
        memberships_added,
        detached_memberships,
        applied_at_ms: now()
      };
      const canonicalProof = canonicalImportApplicationResult(proofPayload);
      database.prepare('INSERT INTO sensor_logical_import_applications (document_sha256, operation_id, archive_version, result_blob, result_hash, applied_at_ms) VALUES (?,?,?,?,?,?)').run(
        document_sha256,
        operation_id,
        archive_version,
        canonicalProof.bytes,
        canonicalProof.sha256,
        canonicalProof.value.applied_at_ms
      );
      step('v2-import-after-proof', database);

      step('v2-import-before-commit', database);
      validateV10(database, () => fail('SENSOR_LOGICAL_IMPORT_INVALID', 'Database validation failed after import mutations.', 400));

      responseResult = {
        contract_version: 'sensor-logical-series-import-v2',
        operation_id,
        document_sha256,
        archive_version,
        result,
        replayed: false,
        series_added,
        name_events_added,
        rename_requests_added,
        purpose_events_added,
        purpose_requests_added,
        reservations_added,
        memberships_added,
        detached_memberships
      };
    });

    step('v2-import-after-commit', database);
    return responseResult;
  }

  return Object.freeze({
    exportLogicalSeriesMetadataV2,
    previewLogicalSeriesMetadataV10,
    applyLogicalSeriesMetadataV10
  });
}

module.exports = {
  createSensorLogicalSeriesV2Domain
};
