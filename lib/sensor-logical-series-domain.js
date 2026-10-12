'use strict';

const crypto = require('crypto');
const canonical = require('./sensor-assignment-canonical');
const {
  canonicalRenameRequest,
  importConfirmationCode,
  normalizeSeriesId,
  sha256,
  canonicalBytes,
  parseBoundedCompanionDocument
} = require('./sensor-logical-series-canonical');
const { validateV9 } = require('./sensor-authority-schema-v9');

function domainError(code, message, status = 400, retryable = false) {
  return Object.assign(new Error(message), { code, status, retryable });
}

function createSensorLogicalSeriesDomain({
  database,
  now = Date.now,
  randomUUID = crypto.randomUUID
}) {
  if (!database || typeof database.prepare !== 'function' || typeof database.transaction !== 'function') {
    throw new TypeError('A sensor authority database is required.');
  }

  const transact = callback => database.transaction(callback).immediate();
  const fail = (code, message, status) => { throw domainError(code, message, status); };

  function listLogicalSeries() {
    const rows = database.prepare(`
      SELECT series_id, terrarium_id, recorded_label, name, purpose, name_version, status
      FROM sensor_logical_series
      ORDER BY terrarium_id, name, series_id
    `).all();
    return {
      contract_version: 'sensor-logical-series-browser-v1',
      series: rows
    };
  }

  function getLogicalSeries(seriesId) {
    const row = database.prepare(`
      SELECT series_id, terrarium_id, recorded_label, name, purpose, name_version, status, created_at_ms, updated_at_ms
      FROM sensor_logical_series
      WHERE series_id=?
    `).get(normalizeSeriesId(seriesId));
    return row || null;
  }

  function renameLogicalSeries(input) {
    const normalized = canonicalRenameRequest(input);
    const { operation_id, series_id, base_name_version, name } = normalized.value;

    return transact(() => {
      // Check replay by operation_id in rename requests ledger
      const existingReq = database.prepare(`
        SELECT operation_id, series_id, request_sha256, result, name, name_version
        FROM sensor_logical_rename_requests
        WHERE operation_id=?
      `).get(operation_id);

      if (existingReq) {
        if (existingReq.request_sha256 === normalized.sha256 && existingReq.series_id === series_id) {
          const series = database.prepare('SELECT purpose FROM sensor_logical_series WHERE series_id=?').get(series_id);
          const result = existingReq.result === 'renamed' ? 'replay' : existingReq.result;
          return {
            operation_id,
            series_id,
            name: existingReq.name,
            purpose: series.purpose,
            name_version: existingReq.name_version,
            result
          };
        }
        fail('SENSOR_LOGICAL_RENAME_CONFLICT', 'Operation id was already used for different content.', 409);
      }

      const series = database.prepare(`
        SELECT series_id, terrarium_id, recorded_label, name, purpose, name_version, status
        FROM sensor_logical_series
        WHERE series_id=?
      `).get(series_id);

      if (!series) fail('SENSOR_LOGICAL_SERIES_NOT_FOUND', 'Logical series not found.', 404);
      if (series.status === 'staged') fail('SENSOR_LOGICAL_SERIES_STAGED', 'Staged series cannot be renamed.', 409);
      if (series.name_version !== base_name_version) fail('SENSOR_LOGICAL_STALE_VERSION', 'Series name version has changed.', 409);

      if (series.name === name) {
        const createdAt = now();
        database.prepare('INSERT INTO sensor_logical_rename_requests VALUES (?,?,?,?,?,?,?)').run(
          operation_id, series_id, normalized.sha256, 'no_change', series.name, series.name_version, createdAt
        );
        return {
          operation_id,
          series_id,
          name: series.name,
          purpose: series.purpose,
          name_version: series.name_version,
          result: 'no_change'
        };
      }

      // Check if name is already reserved in this terrarium
      const reservation = database.prepare(`
        SELECT series_id FROM sensor_logical_name_reservations WHERE terrarium_id=? AND name=?
      `).get(series.terrarium_id, name);

      if (reservation && reservation.series_id !== series.series_id) {
        fail('SENSOR_LOGICAL_NAME_RESERVED', 'The requested name is already reserved in this terrarium.', 409);
      }

      const createdAt = now();
      const nextVersion = series.name_version + 1;
      const eventId = canonical.normalizeId(randomUUID(), 'event_id');

      const eventPayload = {
        event_id: eventId,
        operation_id,
        series_id,
        prior_name: series.name,
        new_name: name,
        prior_version: series.name_version,
        new_version: nextVersion,
        request_sha256: normalized.sha256,
        created_at_ms: createdAt
      };
      const entryHash = sha256(canonicalBytes(eventPayload));

      if (!reservation) {
        database.prepare('INSERT INTO sensor_logical_name_reservations VALUES (?,?,?,?)').run(series.terrarium_id, name, series_id, createdAt);
      }
      database.prepare('UPDATE sensor_logical_series SET name=?, name_version=?, updated_at_ms=? WHERE series_id=?').run(name, nextVersion, createdAt, series_id);
      database.prepare('INSERT INTO sensor_logical_name_events VALUES (?,?,?,?,?,?,?,?,?,?)').run(
        eventId, operation_id, series_id, series.name, name, series.name_version, nextVersion, normalized.sha256, createdAt, entryHash
      );
      database.prepare('INSERT INTO sensor_logical_rename_requests VALUES (?,?,?,?,?,?,?)').run(
        operation_id, series_id, normalized.sha256, 'renamed', name, nextVersion, createdAt
      );

      return {
        operation_id,
        series_id,
        name,
        purpose: series.purpose,
        name_version: nextVersion,
        result: 'renamed'
      };
    });
  }

  function exportLogicalSeriesMetadata() {
    return transact(() => {
      const seriesRows = database.prepare(`
        SELECT series_id, terrarium_id, recorded_label, name, purpose, name_version, status, created_at_ms
        FROM sensor_logical_series
        WHERE status IN ('active', 'retired', 'detached')
        ORDER BY series_id
      `).all();

      const series = seriesRows.map(row => {
        const payload = {
          series_id: row.series_id,
          terrarium_id: row.terrarium_id,
          recorded_label: row.recorded_label,
          name: row.name,
          purpose: row.purpose,
          name_version: row.name_version,
          status: row.status,
          created_at_ms: row.created_at_ms
        };
        const entry_sha256 = sha256(canonicalBytes(payload));
        return { ...payload, entry_sha256 };
      });
      const exportedSeriesIds = new Set(series.map(row => row.series_id));

      const eventRows = database.prepare(`
        SELECT event_id, operation_id, series_id, prior_name, new_name, prior_version, new_version, request_sha256, created_at_ms
        FROM sensor_logical_name_events
        ORDER BY series_id, new_version, event_id
      `).all();

      const name_events = eventRows.filter(row => exportedSeriesIds.has(row.series_id)).map(row => {
        const payload = {
          event_id: row.event_id,
          operation_id: row.operation_id,
          series_id: row.series_id,
          prior_name: row.prior_name,
          new_name: row.new_name,
          prior_version: row.prior_version,
          new_version: row.new_version,
          request_sha256: row.request_sha256,
          created_at_ms: row.created_at_ms
        };
        const entry_sha256 = sha256(canonicalBytes(payload));
        return { ...payload, entry_sha256 };
      });

      const resRows = database.prepare(`
        SELECT terrarium_id, name, series_id, reserved_at_ms
        FROM sensor_logical_name_reservations
        ORDER BY terrarium_id, name
      `).all();

      const name_reservations = resRows.filter(row => exportedSeriesIds.has(row.series_id)).map(row => {
        const payload = {
          terrarium_id: row.terrarium_id,
          name: row.name,
          series_id: row.series_id,
          reserved_at_ms: row.reserved_at_ms
        };
        const entry_sha256 = sha256(canonicalBytes(payload));
        return { ...payload, entry_sha256 };
      }).sort((a, b) => a.terrarium_id.localeCompare(b.terrarium_id) || a.name.localeCompare(b.name));

      const memRows = database.prepare(`
        SELECT m.series_id,m.producer_id,m.terrarium_id,m.recorded_label,m.reason,m.linked_at_ms
        FROM sensor_logical_memberships m
        WHERE m.series_id IN (SELECT series_id FROM sensor_logical_series WHERE status IN ('active','retired','detached'))
          AND (m.reason<>'assignment'
            OR NOT EXISTS(SELECT 1 FROM sensor_assignment_entries e WHERE e.new_producer_id=m.producer_id)
            OR EXISTS(SELECT 1 FROM sensor_assignment_entries e JOIN sensor_assignment_operations o USING(operation_id)
              WHERE e.new_producer_id=m.producer_id AND o.phase='committed'))
        ORDER BY m.series_id,m.producer_id
      `).all();

      const memberships = memRows.map(row => {
        const payload = {
          series_id: row.series_id,
          producer_id: row.producer_id,
          terrarium_id: row.terrarium_id,
          recorded_label: row.recorded_label,
          reason: row.reason,
          linked_at_ms: row.linked_at_ms
        };
        const entry_sha256 = sha256(canonicalBytes(payload));
        return { ...payload, entry_sha256 };
      });

      const renameRows = database.prepare(`
        SELECT operation_id,series_id,request_sha256,result,name,name_version,created_at_ms
        FROM sensor_logical_rename_requests ORDER BY operation_id
      `).all();
      const rename_requests = renameRows.filter(row => exportedSeriesIds.has(row.series_id)).map(row => {
        const entry_sha256 = sha256(canonicalBytes(row));
        return { ...row, entry_sha256 };
      });

      const canonicalPayload = {
        format: 'gaia-sensor-logical-series',
        version: 1,
        generated_at: new Date(now()).toISOString(),
        source_schema: 9,
        series,
        name_events,
        rename_requests,
        name_reservations,
        memberships
      };

      const docSha = sha256(canonicalBytes(canonicalPayload));
      const document = { ...canonicalPayload, document_sha256: docSha };
      return document;
    });
  }

  function validateImportDocument(document, validateTerrarium) {
    const validated = parseBoundedCompanionDocument(document);
    const { series, name_events, rename_requests, name_reservations, memberships } = validated.value;

    // Check unknown terrariums
    if (typeof validateTerrarium === 'function') {
      const terrariums = new Set([
        ...series.map(s => s.terrarium_id),
        ...name_reservations.map(r => r.terrarium_id),
        ...memberships.map(m => m.terrarium_id)
      ]);
      for (const t of terrariums) {
        let valid;
        try { valid = validateTerrarium(t); } catch (_) { fail('SENSOR_TERRARIUM_VALIDATOR_UNAVAILABLE', 'Strict terrarium validator unavailable.', 503); }
        if (!valid) fail('SENSOR_LOGICAL_TERRARIUM_UNKNOWN', `Unknown terrarium in import: ${t}.`, 400);
      }
    }

    const importEventsBySeries = new Map();
    for (const e of name_events) {
      if (!importEventsBySeries.has(e.series_id)) importEventsBySeries.set(e.series_id, []);
      importEventsBySeries.get(e.series_id).push(e);
    }

    // 1. Check existing immutable rows byte-for-byte & validate series event chains and tips
    for (const s of series) {
      const existing = database.prepare('SELECT series_id, terrarium_id, recorded_label, name, purpose, name_version, status, created_at_ms FROM sensor_logical_series WHERE series_id=?').get(s.series_id);
      const scopeOwner = database.prepare('SELECT series_id FROM sensor_logical_series WHERE terrarium_id=? AND recorded_label=?').get(s.terrarium_id, s.recorded_label);
      if (scopeOwner && scopeOwner.series_id !== s.series_id) fail('SENSOR_LOGICAL_IMPORT_CONFLICT', `Series scope ${s.terrarium_id}/${s.recorded_label} already belongs to another series.`, 409);
      const impEvents = importEventsBySeries.get(s.series_id) || [];
      if (existing) {
        // Compare all immutable fields byte-for-byte
        if (existing.terrarium_id !== s.terrarium_id || existing.recorded_label !== s.recorded_label || existing.purpose !== s.purpose || existing.created_at_ms !== s.created_at_ms) {
          fail('SENSOR_LOGICAL_IMPORT_CONFLICT', `Series ${s.series_id} conflicts with local series definition.`, 409);
        }
        const localEvents = database.prepare('SELECT event_id, operation_id, series_id, prior_name, new_name, prior_version, new_version, request_sha256, created_at_ms, entry_sha256 FROM sensor_logical_name_events WHERE series_id=? ORDER BY new_version, event_id').all(s.series_id);
        const minLen = Math.min(localEvents.length, impEvents.length);
        for (let i = 0; i < minLen; i += 1) {
          if (localEvents[i].entry_sha256 !== impEvents[i].entry_sha256 || localEvents[i].event_id !== impEvents[i].event_id || localEvents[i].operation_id !== impEvents[i].operation_id || localEvents[i].prior_name !== impEvents[i].prior_name || localEvents[i].new_name !== impEvents[i].new_name || localEvents[i].prior_version !== impEvents[i].prior_version || localEvents[i].new_version !== impEvents[i].new_version || localEvents[i].request_sha256 !== impEvents[i].request_sha256 || localEvents[i].created_at_ms !== impEvents[i].created_at_ms) {
            fail('SENSOR_LOGICAL_IMPORT_CONFLICT', `Name event chain diverges for series ${s.series_id}.`, 409);
          }
        }
        if (impEvents.length > localEvents.length) {
          // Import extends local: verify imported chain links to local state and imported series tip matches end of chain
          const extension = impEvents[localEvents.length];
          if (!extension || extension.prior_name !== existing.name || extension.prior_version !== existing.name_version) {
            fail('SENSOR_LOGICAL_IMPORT_CONFLICT', `Imported event chain does not link to existing series state for ${s.series_id}.`, 409);
          }
        } else if (localEvents.length === impEvents.length) {
          // Exact match
          if (s.name !== existing.name || s.name_version !== existing.name_version) {
            fail('SENSOR_LOGICAL_IMPORT_CONFLICT', `Series ${s.series_id} has conflicting name or version without event chain.`, 409);
          }
        }
      }
    }

    // 2. Validate exact reservation closure & byte-for-byte matching
    for (const r of name_reservations) {
      const existing = database.prepare('SELECT series_id, terrarium_id, name, reserved_at_ms FROM sensor_logical_name_reservations WHERE terrarium_id=? AND name=?').get(r.terrarium_id, r.name);
      if (existing) {
        if (existing.series_id !== r.series_id || existing.reserved_at_ms !== r.reserved_at_ms) {
          fail('SENSOR_LOGICAL_NAME_CONFLICT', `Name reservation ${r.name} in terrarium ${r.terrarium_id} conflicts with existing reservation.`, 409);
        }
      }
    }

    // 3. Validate exact membership closure & byte-for-byte matching
    for (const m of memberships) {
      const localProducer = database.prepare('SELECT producer_id, terrarium_id, label FROM sensor_producers WHERE producer_id=?').get(m.producer_id);
      if (localProducer) {
        if (localProducer.terrarium_id !== m.terrarium_id || localProducer.label !== m.recorded_label) {
          fail('SENSOR_LOGICAL_IMPORT_CONFLICT', `Producer ${m.producer_id} scope in import disagrees with local producer scope.`, 409);
        }
      }
      const existingMem = database.prepare('SELECT series_id, producer_id, terrarium_id, recorded_label, reason, linked_at_ms FROM sensor_logical_memberships WHERE producer_id=?').get(m.producer_id);
      if (existingMem) {
        if (existingMem.series_id !== m.series_id || existingMem.terrarium_id !== m.terrarium_id || existingMem.recorded_label !== m.recorded_label || existingMem.reason !== m.reason || existingMem.linked_at_ms !== m.linked_at_ms) {
          fail('SENSOR_LOGICAL_IMPORT_CONFLICT', `Producer ${m.producer_id} conflicts with local membership.`, 409);
        }
      }
    }

    for (const event of name_events) {
      const existing = database.prepare('SELECT event_id,operation_id,series_id,prior_name,new_name,prior_version,new_version,request_sha256,created_at_ms,entry_sha256 FROM sensor_logical_name_events WHERE event_id=?').get(event.event_id);
      if (existing && Object.keys(existing).some(key => existing[key] !== event[key])) fail('SENSOR_LOGICAL_IMPORT_CONFLICT', `Name event ${event.event_id} conflicts with local immutable content.`, 409);
      const operationCollision = database.prepare('SELECT event_id,operation_id,series_id,prior_name,new_name,prior_version,new_version,request_sha256,created_at_ms,entry_sha256 FROM sensor_logical_name_events WHERE operation_id=?').get(event.operation_id);
      if (operationCollision && Object.keys(operationCollision).some(key => operationCollision[key] !== event[key])) fail('SENSOR_LOGICAL_IMPORT_CONFLICT', `Name event operation ${event.operation_id} conflicts with local immutable content.`, 409);
    }
    for (const request of rename_requests) {
      const existing = database.prepare('SELECT operation_id,series_id,request_sha256,result,name,name_version,created_at_ms FROM sensor_logical_rename_requests WHERE operation_id=?').get(request.operation_id);
      if (existing && Object.keys(existing).some(key => existing[key] !== request[key])) fail('SENSOR_LOGICAL_IMPORT_CONFLICT', `Rename request ${request.operation_id} conflicts with local immutable content.`, 409);
    }

    return validated;
  }

  function previewLogicalSeriesMetadata(document, validateTerrarium) {
    const validated = validateImportDocument(document, validateTerrarium);
    const { series, name_events, rename_requests, name_reservations, memberships } = validated.value;

    let series_add = 0;
    for (const s of series) {
      if (!database.prepare('SELECT 1 FROM sensor_logical_series WHERE series_id=?').get(s.series_id)) series_add += 1;
    }

    let events_add = 0;
    for (const e of name_events) {
      if (!database.prepare('SELECT 1 FROM sensor_logical_name_events WHERE event_id=?').get(e.event_id)) events_add += 1;
    }
    let rename_requests_add = 0;
    for (const request of rename_requests) if (!database.prepare('SELECT 1 FROM sensor_logical_rename_requests WHERE operation_id=?').get(request.operation_id)) rename_requests_add += 1;

    let reservations_add = 0;
    for (const r of name_reservations) {
      if (!database.prepare('SELECT 1 FROM sensor_logical_name_reservations WHERE terrarium_id=? AND name=?').get(r.terrarium_id, r.name)) reservations_add += 1;
    }

    let memberships_add = 0;
    let detached_memberships = 0;
    for (const m of memberships) {
      if (!database.prepare('SELECT 1 FROM sensor_logical_memberships WHERE series_id=? AND producer_id=?').get(m.series_id, m.producer_id)) memberships_add += 1;
      if (!database.prepare('SELECT 1 FROM sensor_producers WHERE producer_id=?').get(m.producer_id)) detached_memberships += 1;
    }

    const confirmation_code = importConfirmationCode(validated.sha256);

    return {
      contract_version: 'sensor-logical-series-import-v1',
      document_sha256: validated.sha256,
      series_add,
      events_add,
      rename_requests_add,
      reservations_add,
      memberships_add,
      detached_memberships,
      confirmation_code
    };
  }

  function applyLogicalSeriesMetadata(input, validateTerrarium) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) fail('SENSOR_LOGICAL_IMPORT_INVALID', 'Input must be an object.');
    const { document, document_sha256, confirmation_code } = input;
    if (!document || !document_sha256 || !confirmation_code) fail('SENSOR_LOGICAL_IMPORT_INVALID', 'Missing required fields.');

    const validated = validateImportDocument(document, validateTerrarium);
    if (validated.sha256 !== document_sha256) fail('SENSOR_LOGICAL_IMPORT_INVALID', 'document_sha256 mismatch.');
    const expectedCode = importConfirmationCode(validated.sha256);
    if (confirmation_code !== expectedCode) fail('SENSOR_LOGICAL_IMPORT_INVALID', 'confirmation_code mismatch.', 400);

    const { series, name_events, rename_requests, name_reservations, memberships } = validated.value;

    const importEventsBySeries = new Map();
    for (const e of name_events) {
      if (!importEventsBySeries.has(e.series_id)) importEventsBySeries.set(e.series_id, []);
      importEventsBySeries.get(e.series_id).push(e);
    }

    return transact(() => {
      validateImportDocument(validated.bytes, validateTerrarium);
      let series_added = 0;
      let events_added = 0;
      let reservations_added = 0;
      let memberships_added = 0;
      let rename_requests_added = 0;
      let detached_memberships = 0;

      // 1. Insert new series at initial name/version (version 1)
      const insertSeries = database.prepare('INSERT INTO sensor_logical_series (series_id,terrarium_id,recorded_label,name,purpose,name_version,status,created_at_ms,updated_at_ms) VALUES (?,?,?,?,?,?,?,?,?)');
      for (const s of series) {
        const existing = database.prepare('SELECT series_id, status, name_version FROM sensor_logical_series WHERE series_id=?').get(s.series_id);
        if (!existing) {
          const impEvents = importEventsBySeries.get(s.series_id) || [];
          const initialName = impEvents.length > 0 ? impEvents[0].prior_name : s.name;
          const activeGen = database.prepare("SELECT 1 FROM sensor_generations WHERE terrarium_id=? AND label=? AND state='active' AND purpose='capture'").get(s.terrarium_id, s.recorded_label);
          const hasProducers = database.prepare('SELECT 1 FROM sensor_producers WHERE terrarium_id=? AND label=?').get(s.terrarium_id, s.recorded_label);
          const localStatus = activeGen ? 'active' : (hasProducers ? 'retired' : 'detached');
          insertSeries.run(s.series_id, s.terrarium_id, s.recorded_label, initialName, s.purpose, 1, localStatus, s.created_at_ms, s.created_at_ms);
          series_added += 1;
        }
      }

      // 2. Insert new name reservations
      const insertRes = database.prepare('INSERT INTO sensor_logical_name_reservations VALUES (?,?,?,?)');
      for (const r of name_reservations) {
        if (!database.prepare('SELECT 1 FROM sensor_logical_name_reservations WHERE terrarium_id=? AND name=?').get(r.terrarium_id, r.name)) {
          insertRes.run(r.terrarium_id, r.name, r.series_id, r.reserved_at_ms);
          reservations_added += 1;
        }
      }

      // 3. Insert new name events in order
      const insertEvent = database.prepare('INSERT INTO sensor_logical_name_events VALUES (?,?,?,?,?,?,?,?,?,?)');
      for (const e of name_events) {
        if (!database.prepare('SELECT 1 FROM sensor_logical_name_events WHERE event_id=?').get(e.event_id)) {
          insertEvent.run(e.event_id, e.operation_id, e.series_id, e.prior_name, e.new_name, e.prior_version, e.new_version, e.request_sha256, e.created_at_ms, e.entry_sha256);
          events_added += 1;
        }
      }

      const insertRename = database.prepare('INSERT INTO sensor_logical_rename_requests VALUES (?,?,?,?,?,?,?)');
      for (const request of rename_requests) {
        if (!database.prepare('SELECT 1 FROM sensor_logical_rename_requests WHERE operation_id=?').get(request.operation_id)) {
          insertRename.run(request.operation_id, request.series_id, request.request_sha256, request.result, request.name, request.name_version, request.created_at_ms);
          rename_requests_added += 1;
        }
      }

      // 4. Insert new memberships
      const insertMem = database.prepare('INSERT INTO sensor_logical_memberships VALUES (?,?,?,?,?,?)');
      for (const m of memberships) {
        if (!database.prepare('SELECT 1 FROM sensor_logical_memberships WHERE series_id=? AND producer_id=?').get(m.series_id, m.producer_id)) {
          insertMem.run(m.series_id, m.producer_id, m.terrarium_id, m.recorded_label, m.reason, m.linked_at_ms);
          memberships_added += 1;
        }
        if (!database.prepare('SELECT 1 FROM sensor_producers WHERE producer_id=?').get(m.producer_id)) {
          detached_memberships += 1;
        }
      }

      // 5. Advance series tip (name and name_version) ONLY AFTER events and reservations are inserted
      for (const s of series) {
        const cur = database.prepare('SELECT name, name_version FROM sensor_logical_series WHERE series_id=?').get(s.series_id);
        if (cur && s.name_version > cur.name_version) {
          database.prepare('UPDATE sensor_logical_series SET name=?, name_version=?, updated_at_ms=? WHERE series_id=?').run(s.name, s.name_version, now(), s.series_id);
        }
      }

      // 6. Recompute status for all series
      const allSeries = database.prepare('SELECT series_id, terrarium_id, recorded_label, status FROM sensor_logical_series').all();
      for (const item of allSeries) {
        if (item.status === 'staged') continue;
        const activeGen = database.prepare("SELECT 1 FROM sensor_generations WHERE terrarium_id=? AND label=? AND state='active' AND purpose='capture'").get(item.terrarium_id, item.recorded_label);
        const hasProducers = database.prepare('SELECT 1 FROM sensor_producers WHERE terrarium_id=? AND label=?').get(item.terrarium_id, item.recorded_label);
        const intendedStatus = activeGen ? 'active' : (hasProducers ? 'retired' : 'detached');
        if (item.status !== intendedStatus) {
          database.prepare('UPDATE sensor_logical_series SET status=?, updated_at_ms=? WHERE series_id=?').run(intendedStatus, now(), item.series_id);
        }
      }

      // 7. Validate before commit
      validateV9(database, msg => {
        throw domainError('SENSOR_LOGICAL_IMPORT_INVALID', msg, 400);
      });

      const result = (series_added === 0 && events_added === 0 && rename_requests_added === 0 && reservations_added === 0 && memberships_added === 0) ? 'no_change' : 'applied';

      return {
        contract_version: 'sensor-logical-series-import-v1',
        document_sha256: validated.sha256,
        result,
        series_added,
        events_added,
        rename_requests_added,
        reservations_added,
        memberships_added,
        detached_memberships
      };
    });
  }

  return Object.freeze({
    listLogicalSeries,
    getLogicalSeries,
    renameLogicalSeries,
    exportLogicalSeriesMetadata,
    previewLogicalSeriesMetadata,
    applyLogicalSeriesMetadata
  });
}

module.exports = {
  createSensorLogicalSeriesDomain
};
