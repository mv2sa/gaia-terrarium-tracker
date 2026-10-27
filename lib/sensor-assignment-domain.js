'use strict';

const crypto = require('crypto');
const canonical = require('./sensor-assignment-canonical');
const stored = require('./sensor-assignment-stored-canonical');
const {
  canonicalLogicalAssignment,
  canonicalLogicalReassignment,
  canonicalLogicalMoveDestination
} = require('./sensor-logical-series-canonical');
const { createSensorLogicalSeriesDomain } = require('./sensor-logical-series-domain');
const { createSensorLogicalSeriesV2Domain } = require('./sensor-logical-series-v2-domain');
const { createSensorAssignmentQueries } = require('./sensor-assignment-domain-queries');

function assignmentError(code, message, retryable = false, status = 400) {
  return Object.assign(new Error(message), { code, retryable, status });
}

function createSensorAssignmentDomain({ database, now = Date.now, hash = canonical.hashBytes, randomUUID = crypto.randomUUID }) {
  if (!database || typeof database.prepare !== 'function' || typeof database.transaction !== 'function') throw new TypeError('A sensor authority database is required.');
  const transact = callback => database.transaction(callback).immediate();
  const machineId = () => canonical.normalizeId(randomUUID(), 'generated id');
  const fail = (code, message, retryable, status) => { throw assignmentError(code, message, retryable, status); };
  const scopeKey = value => `${value.terrarium || value.terrarium_id}\0${value.label}`;
  const validSignature = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
  const desiredPointersFrom = set => [...set.retained.map(entry => entry.new), ...set.replaced.map(entry => entry.new), ...set.added.map(entry => entry.new)];

  const logicalDomain = createSensorLogicalSeriesDomain({ database, now, randomUUID });
  const logicalV2Domain = createSensorLogicalSeriesV2Domain({ database, now });
  const {
    getOperation, getAcknowledgment, credentialPins, activeSigner, transition, operationSets
  } = createSensorAssignmentQueries({ database, hash, stored, fail });

  function hasLogicalTables() {
    return Boolean(database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sensor_logical_series'").get());
  }

  function readNodeMap(nodeId) {
    const row = database.prepare('SELECT node_id,map_blob,map_hash,node_version,updated_at_ms FROM sensor_assignment_node_maps WHERE node_id=?').get(canonical.normalizeId(nodeId, 'node_id'));
    if (!row) fail('SENSOR_ASSIGNMENT_NODE_UNKNOWN', 'Node assignment map is unavailable.');
    if (!Buffer.isBuffer(row.map_blob) || hash(row.map_blob) !== row.map_hash || row.map_hash !== row.node_version) fail('SENSOR_ASSIGNMENT_ARTIFACT_TAMPERED', 'Stored node map hash is invalid.');
    let decoded;
    try { decoded = JSON.parse(row.map_blob.toString('utf8')); } catch (_) { fail('SENSOR_ASSIGNMENT_ARTIFACT_TAMPERED', 'Stored node map is not JSON.'); }
    let document;
    try { document = stored.canonicalStoredNodeMap(row.node_id, decoded.probes); } catch (_) { fail('SENSOR_ASSIGNMENT_ARTIFACT_TAMPERED', 'Stored node map is invalid.'); }
    if (!document.bytes.equals(row.map_blob) || document.sha256 !== row.map_hash) fail('SENSOR_ASSIGNMENT_ARTIFACT_TAMPERED', 'Stored node map is not canonical.');
    return { ...document.value, node_version: row.node_version, updated_at_ms: row.updated_at_ms };
  }

  function channelOf(pointer) {
    try {
      const value = JSON.parse(pointer.config_revision.payload);
      if (!Number.isInteger(value.channel)) throw new Error('channel');
      return value.channel;
    } catch (_) { fail('SENSOR_ASSIGNMENT_ARTIFACT_TAMPERED', 'Stored configuration is invalid.'); }
  }

  function activeProbes(nodeMap) {
    return nodeMap.probes.map(pointer => ({ channel: channelOf(pointer), terrarium: pointer.terrarium_id, label: pointer.label })).sort((a, b) => a.channel - b.channel);
  }

  function insertRequest(request, document, result, createdAt) {
    database.prepare('INSERT INTO sensor_assignment_requests VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run(request.operation_id, request.node_id, request.base_version, request.intent, request.history_policy, request.confirm_remove_all ? 1 : 0, document.bytes, document.sha256, result, result === 'no_change' ? request.base_version : null, result === 'transition' ? request.operation_id : null, createdAt);
    const insertProbe = database.prepare('INSERT INTO sensor_assignment_request_probes VALUES (?,?,?,?)');
    for (const probe of request.probes) insertProbe.run(request.operation_id, probe.channel, probe.terrarium, probe.label);
    const insertReset = database.prepare('INSERT INTO sensor_assignment_request_resets VALUES (?,?,?)');
    for (const reset of request.reset_scopes) insertReset.run(request.operation_id, reset.terrarium, reset.label);
  }

  function replay(request, requestDocument) {
    const row = database.prepare('SELECT operation_id,node_id,request_hash,result,result_node_version,transition_operation_id FROM sensor_assignment_requests WHERE operation_id=?').get(request.operation_id);
    if (!row) return null;
    if (row.node_id !== request.node_id || row.request_hash !== requestDocument.sha256) fail('SENSOR_ASSIGNMENT_OPERATION_CONFLICT', 'Operation id was already used for different content.', false, 409);
    return { operation_id: row.operation_id, result: row.result, node_version: row.result_node_version, transition_operation_id: row.transition_operation_id, replay: true };
  }

  function strictRevision(kind, payload, id, createdAt, terrarium, label) {
    const table = kind === 'config' ? 'sensor_config_revisions' : 'sensor_calibration_revisions';
    const revision = { id, sha256: hash(payload), payload: payload.toString('utf8') };
    database.prepare(`INSERT INTO ${table}(revision_id,terrarium_id,label,payload_json,payload_hash,created_at_ms) VALUES (?,?,?,?,?,?)`).run(id, terrarium, label, revision.payload, revision.sha256, createdAt);
    return revision;
  }

  function stagePointer({ probe, old, reset, createdAt, nodeId, calibrationOffsets }) {
    if (!old) {
      const producerId = machineId();
      const calBytes = calibrationOffsets ? canonical.canonicalCalibration(calibrationOffsets) : canonical.canonicalCalibration();
      const pointer = {
        terrarium_id: probe.terrarium, label: probe.label, producer_id: producerId,
        generation_id: machineId(), fence: 1,
        config_revision: strictRevision('config', canonical.canonicalConfig(probe.channel, probe.terrarium, probe.label), machineId(), createdAt, probe.terrarium, probe.label),
        calibration_revision: strictRevision('calibration', calBytes, machineId(), createdAt, probe.terrarium, probe.label)
      };
      database.prepare('INSERT INTO sensor_producers(producer_id,node_id,terrarium_id,label,created_at_ms) VALUES (?,?,?,?,?)').run(producerId, nodeId, probe.terrarium, probe.label, createdAt);
      insertGeneration(pointer, createdAt);
      return pointer;
    }
    const channelChanged = channelOf(old) !== probe.channel;
    let calibrationRevision = old.calibration_revision;
    if (channelChanged) {
      let profile;
      try { profile = stored.classifyStoredRevisionPair(old.config_revision, old.calibration_revision, { channel: channelOf(old), terrarium: old.terrarium_id, label: old.label }); }
      catch (_) { fail('SENSOR_ASSIGNMENT_ARTIFACT_TAMPERED', 'Stored revision pair is invalid.'); }
      if (profile === 'legacy') {
        const offsets = JSON.parse(old.calibration_revision.payload);
        calibrationRevision = strictRevision('calibration', canonical.canonicalCalibration(offsets), machineId(), createdAt, probe.terrarium, probe.label);
      }
    }
    const pointer = {
      ...old,
      generation_id: machineId(),
      fence: database.prepare("SELECT COALESCE(MAX(fence),0)+1 next_fence FROM sensor_generations WHERE producer_id=? AND purpose='capture'").get(old.producer_id).next_fence,
      config_revision: reset ? old.config_revision : strictRevision('config', canonical.canonicalConfig(probe.channel, probe.terrarium, probe.label), machineId(), createdAt, probe.terrarium, probe.label),
      calibration_revision: calibrationRevision
    };
    insertGeneration(pointer, createdAt);
    return pointer;
  }

  function insertGeneration(pointer, createdAt) {
    database.prepare("INSERT INTO sensor_generations(producer_id,generation_id,terrarium_id,label,fence,state,purpose,created_at_ms) VALUES (?,?,?,?,?,'staged','capture',?)").run(pointer.producer_id, pointer.generation_id, pointer.terrarium_id, pointer.label, pointer.fence, createdAt);
    database.prepare('INSERT INTO sensor_generation_revisions(producer_id,generation_id,config_revision_id,calibration_revision_id,created_at_ms) VALUES (?,?,?,?,?)').run(pointer.producer_id, pointer.generation_id, pointer.config_revision.id, pointer.calibration_revision.id, createdAt);
  }

  function ensureAddedScopeAvailable(nodeId, probe) {
    const owner = database.prepare("SELECT p.node_id FROM sensor_generations g JOIN sensor_producers p ON p.producer_id=g.producer_id WHERE g.state='active' AND g.purpose='capture' AND g.terrarium_id=? AND g.label=?").get(probe.terrarium, probe.label);
    if (owner && owner.node_id !== nodeId) fail('SENSOR_ASSIGNMENT_SCOPE_CONFLICT', 'Assignment scope is active on another node.', false, 409);
  }

  function composeSet(request, oldPointers, createdAt, customCalibration) {
    const oldByScope = new Map(oldPointers.map(pointer => [scopeKey(pointer), pointer]));
    const desiredByScope = new Map(request.probes.map(probe => [scopeKey(probe), probe]));
    const resets = new Set(request.reset_scopes.map(scopeKey));
    const set = { intent: request.intent, retained: [], replaced: [], added: [], removed: [] };
    for (const old of oldPointers) {
      const probe = desiredByScope.get(scopeKey(old));
      if (!probe) { set.removed.push({ terrarium_id: old.terrarium_id, label: old.label, old, new: null }); continue; }
      const reset = resets.has(scopeKey(old));
      if (!reset && channelOf(old) === probe.channel) set.retained.push({ terrarium_id: old.terrarium_id, label: old.label, old, new: old });
      else {
        const next = stagePointer({ probe, old, reset, createdAt, nodeId: request.node_id });
        set.replaced.push({ terrarium_id: old.terrarium_id, label: old.label, old, new: next });
      }
    }
    for (const probe of request.probes) if (!oldByScope.has(scopeKey(probe))) {
      ensureAddedScopeAvailable(request.node_id, probe);
      const next = stagePointer({ probe, old: null, reset: false, createdAt, nodeId: request.node_id, calibrationOffsets: customCalibration });
      set.added.push({ terrarium_id: probe.terrarium, label: probe.label, old: null, new: next });
    }
    return set;
  }

  function insertEntry(operationId, ordinal, kind, entry) {
    const old = entry.old; const next = entry.new;
    database.prepare(`INSERT INTO sensor_assignment_entries(operation_id,ordinal,kind,terrarium,label,old_producer_id,old_generation_id,old_fence,old_purpose,old_config_revision_id,old_config_hash,old_calibration_revision_id,old_calibration_hash,new_producer_id,new_generation_id,new_fence,new_purpose,new_config_revision_id,new_config_hash,new_calibration_revision_id,new_calibration_hash) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      operationId, ordinal, kind, entry.terrarium_id, entry.label,
      old?.producer_id ?? null, old?.generation_id ?? null, old?.fence ?? null, old ? 'capture' : null, old?.config_revision.id ?? null, old?.config_revision.sha256 ?? null, old?.calibration_revision.id ?? null, old?.calibration_revision.sha256 ?? null,
      next?.producer_id ?? null, next?.generation_id ?? null, next?.fence ?? null, next ? 'capture' : null, next?.config_revision.id ?? null, next?.config_revision.sha256 ?? null, next?.calibration_revision.id ?? null, next?.calibration_revision.sha256 ?? null
    );
  }

  function request(input) {
    const normalized = canonical.normalizeRequest(input);
    const requestDocument = canonical.canonicalRequest(normalized);
    return transact(() => {
      const repeated = replay(normalized, requestDocument);
      if (repeated) return repeated;
      const current = readNodeMap(normalized.node_id);
      if (current.node_version !== normalized.base_version) fail('SENSOR_ASSIGNMENT_STALE_VERSION', 'Assignment map has changed.', false, 409);
      canonical.validateRequestAgainstActive(normalized, activeProbes(current));

      // Under V9: generic save rejects adding any new sensor scopes or relabeling existing scopes
      if (hasLogicalTables() && normalized.intent === 'save') {
        const activeList = activeProbes(current);
        const activeScopes = new Set(activeList.map(scopeKey));
        const added = normalized.probes.filter(p => !activeScopes.has(scopeKey(p)));
        if (added.length > 0) {
          fail('SENSOR_ASSIGNMENT_V9_ADD_FORBIDDEN', 'First-time sensor addition must use /api/sensors/assign.', false, 400);
        }
      }

      const createdAt = now();
      const sameLogicalMap = normalized.intent === 'save' && normalized.probes.length === current.probes.length && normalized.probes.every(probe => current.probes.some(pointer => pointer.terrarium_id === probe.terrarium && pointer.label === probe.label && channelOf(pointer) === probe.channel));
      if (sameLogicalMap) {
        insertRequest(normalized, requestDocument, 'no_change', createdAt);
        return { operation_id: normalized.operation_id, result: 'no_change', node_version: normalized.base_version, transition_operation_id: null, replay: false };
      }
      const set = composeSet(normalized, current.probes, createdAt);
      const setDocument = stored.canonicalStoredOperationSet(set);
      const desiredPointers = desiredPointersFrom(set);
      const desiredDocument = stored.canonicalStoredNodeMap(normalized.node_id, desiredPointers);
      insertRequest(normalized, requestDocument, 'transition', createdAt);
      let ordinal = 0;
      for (const kind of ['retained', 'replaced', 'added', 'removed']) for (const entry of setDocument.value[kind]) {
        insertEntry(normalized.operation_id, ordinal++, kind, entry);
        if (kind === 'added') database.prepare('INSERT INTO sensor_assignment_scope_reservations VALUES (?,?,?,?)').run(entry.terrarium_id, entry.label, normalized.operation_id, createdAt);
      }
      database.prepare("INSERT INTO sensor_assignment_operations(operation_id,node_id,desired_blob,desired_hash,operation_set_blob,operation_set_hash,phase,requested_at_ms,state_changed_at_ms) VALUES (?,?,?,?,?,?,'requested',?,?)").run(normalized.operation_id, normalized.node_id, desiredDocument.bytes, desiredDocument.sha256, setDocument.bytes, setDocument.sha256, createdAt, createdAt);
      return { operation_id: normalized.operation_id, result: 'transition', node_version: null, transition_operation_id: normalized.operation_id, phase: 'requested', replay: false };
    });
  }

  function assign(input) {
    const logicalDoc = canonicalLogicalAssignment(input);
    const { operation_id, node_id, base_version, destination, series_id, recorded_label } = logicalDoc.value;

    return transact(() => {
      // Replay check
      const existingIntent = database.prepare('SELECT intent_hash FROM sensor_logical_intents WHERE operation_id=?').get(operation_id);
      const existingReq = database.prepare('SELECT operation_id, node_id, request_hash, result, result_node_version, transition_operation_id FROM sensor_assignment_requests WHERE operation_id=?').get(operation_id);
      if (existingReq || existingIntent) {
        if (existingIntent && existingIntent.intent_hash === logicalDoc.sha256 && existingReq && existingReq.node_id === node_id) {
          const op = database.prepare('SELECT phase FROM sensor_assignment_operations WHERE operation_id=?').get(operation_id);
          const series = database.prepare('SELECT name, purpose FROM sensor_logical_series WHERE series_id=?').get(series_id);
          return {
            operation_id,
            result: existingReq.result,
            node_version: existingReq.result_node_version,
            transition_operation_id: existingReq.transition_operation_id,
            phase: op.phase,
            series_id,
            name: series ? series.name : destination.name,
            purpose: series ? series.purpose : destination.purpose,
            replay: true
          };
        }
        fail('SENSOR_ASSIGNMENT_OPERATION_CONFLICT', 'Operation id was already used for different content.', false, 409);
      }

      const current = readNodeMap(node_id);
      if (current.node_version !== base_version) fail('SENSOR_ASSIGNMENT_STALE_VERSION', 'Assignment map has changed.', false, 409);

      // Name reservation check
      const reserved = database.prepare('SELECT series_id FROM sensor_logical_name_reservations WHERE terrarium_id=? AND name=?').get(destination.terrarium, destination.name);
      if (reserved) fail('SENSOR_ASSIGNMENT_NAME_CONFLICT', 'Sensor name is already reserved in this terrarium.', false, 409);

      // Channel check
      if (current.probes.some(p => channelOf(p) === destination.channel)) {
        fail('SENSOR_ASSIGNMENT_CHANNEL_CONFLICT', 'Destination channel is already in use on this node.', false, 409);
      }

      const createdAt = now();
      // Insert staged logical series and reservation
      database.prepare('INSERT INTO sensor_logical_series (series_id,terrarium_id,recorded_label,name,purpose,name_version,status,created_at_ms,updated_at_ms) VALUES (?,?,?,?,?,?,?,?,?)').run(
        series_id, destination.terrarium, recorded_label, destination.name, destination.purpose, 1, 'staged', createdAt, createdAt
      );
      database.prepare('INSERT INTO sensor_logical_name_reservations VALUES (?,?,?,?)').run(
        destination.terrarium, destination.name, series_id, createdAt
      );

      // Compose assignment request with added probe
      const newProbes = [...activeProbes(current), { channel: destination.channel, terrarium: destination.terrarium, label: recorded_label }].sort((a, b) => a.channel - b.channel);
      const reqInput = {
        operation_id,
        node_id,
        base_version,
        intent: 'save',
        history_policy: 'preserve',
        probes: newProbes,
        reset_scopes: [],
        confirm_remove_all: false
      };
      const reqDoc = canonical.canonicalRequest(canonical.normalizeRequest(reqInput));
      const set = composeSet(reqDoc.value, current.probes, createdAt);
      const setDocument = stored.canonicalStoredOperationSet(set);
      const desiredPointers = desiredPointersFrom(set);
      const desiredDocument = stored.canonicalStoredNodeMap(node_id, desiredPointers);

      insertRequest(reqDoc.value, reqDoc, 'transition', createdAt);
      let ordinal = 0;
      for (const kind of ['retained', 'replaced', 'added', 'removed']) for (const entry of setDocument.value[kind]) {
        insertEntry(operation_id, ordinal++, kind, entry);
        if (kind === 'added') database.prepare('INSERT INTO sensor_assignment_scope_reservations VALUES (?,?,?,?)').run(entry.terrarium_id, entry.label, operation_id, createdAt);
      }
      database.prepare("INSERT INTO sensor_assignment_operations(operation_id,node_id,desired_blob,desired_hash,operation_set_blob,operation_set_hash,phase,requested_at_ms,state_changed_at_ms) VALUES (?,?,?,?,?,?,'requested',?,?)").run(operation_id, node_id, desiredDocument.bytes, desiredDocument.sha256, setDocument.bytes, setDocument.sha256, createdAt, createdAt);

      // Staged membership
      const addedEntry = database.prepare("SELECT new_producer_id FROM sensor_assignment_entries WHERE operation_id=? AND kind='added'").get(operation_id);
      database.prepare('INSERT INTO sensor_logical_memberships VALUES (?,?,?,?,?,?)').run(
        series_id, addedEntry.new_producer_id, destination.terrarium, recorded_label, 'assignment', createdAt
      );

      // Staged logical intent
      database.prepare('INSERT INTO sensor_logical_intents VALUES (?,?,?,?,?,?)').run(
        operation_id, 'sensor-logical-assignment-v1', logicalDoc.bytes, logicalDoc.sha256, series_id, createdAt
      );

      return {
        operation_id,
        result: 'transition',
        node_version: null,
        transition_operation_id: operation_id,
        phase: 'requested',
        series_id,
        name: destination.name,
        purpose: destination.purpose,
        replay: false
      };
    });
  }

  function reassign(input) {
    const logicalDoc = canonicalLogicalReassignment(input);
    const { operation_id, node_id, base_version, source, destination, series_id, recorded_label } = logicalDoc.value;

    return transact(() => {
      // Replay check
      const existingIntent = database.prepare('SELECT intent_hash FROM sensor_logical_intents WHERE operation_id=?').get(operation_id);
      const existingReq = database.prepare('SELECT operation_id, node_id, request_hash, result, result_node_version, transition_operation_id FROM sensor_assignment_requests WHERE operation_id=?').get(operation_id);
      if (existingReq || existingIntent) {
        if (existingIntent && existingIntent.intent_hash === logicalDoc.sha256 && existingReq && existingReq.node_id === node_id) {
          const op = database.prepare('SELECT phase FROM sensor_assignment_operations WHERE operation_id=?').get(operation_id);
          const series = database.prepare('SELECT name, purpose FROM sensor_logical_series WHERE series_id=?').get(series_id);
          return {
            operation_id,
            result: existingReq.result,
            node_version: existingReq.result_node_version,
            transition_operation_id: existingReq.transition_operation_id,
            phase: op.phase,
            series_id,
            name: series ? series.name : destination.name,
            purpose: series ? series.purpose : destination.purpose,
            replay: true
          };
        }
        fail('SENSOR_ASSIGNMENT_OPERATION_CONFLICT', 'Operation id was already used for different content.', false, 409);
      }

      const current = readNodeMap(node_id);
      if (current.node_version !== base_version) fail('SENSOR_ASSIGNMENT_STALE_VERSION', 'Assignment map has changed.', false, 409);

      // Source probe must be active on this node
      const sourcePointer = current.probes.find(p => p.terrarium_id === source.terrarium && p.label === source.label);
      if (!sourcePointer) fail('SENSOR_ASSIGNMENT_SOURCE_UNKNOWN', 'Source probe is not active on this node.', false, 404);

      // Destination name reservation check
      const reserved = database.prepare('SELECT series_id FROM sensor_logical_name_reservations WHERE terrarium_id=? AND name=?').get(destination.terrarium, destination.name);
      if (reserved) fail('SENSOR_ASSIGNMENT_NAME_CONFLICT', 'Sensor name is already reserved in this terrarium.', false, 409);

      // Channel check
      const channelOccupant = current.probes.find(p => channelOf(p) === destination.channel);
      if (channelOccupant && (channelOccupant.terrarium_id !== source.terrarium || channelOccupant.label !== source.label)) {
        fail('SENSOR_ASSIGNMENT_CHANNEL_CONFLICT', 'Destination channel is already in use by another probe on this node.', false, 409);
      }

      const createdAt = now();
      // Insert staged logical series and reservation
      database.prepare('INSERT INTO sensor_logical_series (series_id,terrarium_id,recorded_label,name,purpose,name_version,status,created_at_ms,updated_at_ms) VALUES (?,?,?,?,?,?,?,?,?)').run(
        series_id, destination.terrarium, recorded_label, destination.name, destination.purpose, 1, 'staged', createdAt, createdAt
      );
      database.prepare('INSERT INTO sensor_logical_name_reservations VALUES (?,?,?,?)').run(
        destination.terrarium, destination.name, series_id, createdAt
      );

      // Compose assignment request: remove source probe, add destination probe
      const remainingProbes = activeProbes(current).filter(p => !(p.terrarium === source.terrarium && p.label === source.label));
      const newProbes = [...remainingProbes, { channel: destination.channel, terrarium: destination.terrarium, label: recorded_label }].sort((a, b) => a.channel - b.channel);
      const reqInput = {
        operation_id,
        node_id,
        base_version,
        intent: 'save',
        history_policy: 'preserve',
        probes: newProbes,
        reset_scopes: [],
        confirm_remove_all: false
      };
      const reqDoc = canonical.canonicalRequest(canonical.normalizeRequest(reqInput));
      const set = composeSet(reqDoc.value, current.probes, createdAt);
      const setDocument = stored.canonicalStoredOperationSet(set);
      const desiredPointers = desiredPointersFrom(set);
      const desiredDocument = stored.canonicalStoredNodeMap(node_id, desiredPointers);

      insertRequest(reqDoc.value, reqDoc, 'transition', createdAt);
      let ordinal = 0;
      for (const kind of ['retained', 'replaced', 'added', 'removed']) for (const entry of setDocument.value[kind]) {
        insertEntry(operation_id, ordinal++, kind, entry);
        if (kind === 'added') database.prepare('INSERT INTO sensor_assignment_scope_reservations VALUES (?,?,?,?)').run(entry.terrarium_id, entry.label, operation_id, createdAt);
      }
      database.prepare("INSERT INTO sensor_assignment_operations(operation_id,node_id,desired_blob,desired_hash,operation_set_blob,operation_set_hash,phase,requested_at_ms,state_changed_at_ms) VALUES (?,?,?,?,?,?,'requested',?,?)").run(operation_id, node_id, desiredDocument.bytes, desiredDocument.sha256, setDocument.bytes, setDocument.sha256, createdAt, createdAt);

      // Staged membership
      const addedEntry = database.prepare("SELECT new_producer_id FROM sensor_assignment_entries WHERE operation_id=? AND kind='added'").get(operation_id);
      database.prepare('INSERT INTO sensor_logical_memberships VALUES (?,?,?,?,?,?)').run(
        series_id, addedEntry.new_producer_id, destination.terrarium, recorded_label, 'assignment', createdAt
      );

      // Staged logical intent
      database.prepare('INSERT INTO sensor_logical_intents VALUES (?,?,?,?,?,?)').run(
        operation_id, 'sensor-logical-reassignment-v1', logicalDoc.bytes, logicalDoc.sha256, series_id, createdAt
      );

      return {
        operation_id,
        result: 'transition',
        node_version: null,
        transition_operation_id: operation_id,
        phase: 'requested',
        series_id,
        name: destination.name,
        purpose: destination.purpose,
        replay: false
      };
    });
  }

  function moveDestination(input) {
    const logicalDoc = canonicalLogicalMoveDestination(input);
    const { operation_id, node_id, base_version, series_id, terrarium, channel } = logicalDoc.value;

    return transact(() => {
      // Replay check
      const existingIntent = database.prepare('SELECT intent_hash FROM sensor_logical_intents WHERE operation_id=?').get(operation_id);
      const existingReq = database.prepare('SELECT operation_id, node_id, request_hash, result, result_node_version, transition_operation_id FROM sensor_assignment_requests WHERE operation_id=?').get(operation_id);
      if (existingReq || existingIntent) {
        if (existingIntent && existingIntent.intent_hash === logicalDoc.sha256 && existingReq && existingReq.node_id === node_id) {
          const op = database.prepare('SELECT phase FROM sensor_assignment_operations WHERE operation_id=?').get(operation_id);
          const series = database.prepare('SELECT series_id, name, purpose FROM sensor_logical_series WHERE series_id=?').get(series_id);
          return {
            operation_id,
            result: existingReq.result,
            node_version: existingReq.result_node_version,
            transition_operation_id: existingReq.transition_operation_id,
            phase: op.phase,
            series_id,
            name: series.name,
            purpose: series.purpose,
            replay: true
          };
        }
        fail('SENSOR_ASSIGNMENT_OPERATION_CONFLICT', 'Operation id was already used for different content.', false, 409);
      }

      const series = database.prepare('SELECT series_id, terrarium_id, recorded_label, name, purpose FROM sensor_logical_series WHERE series_id=?').get(series_id);
      if (!series) fail('SENSOR_LOGICAL_SERIES_NOT_FOUND', 'Logical series not found.', false, 404);
      if (terrarium !== series.terrarium_id) fail('SENSOR_ASSIGNMENT_MOVE_TERRARIUM_MISMATCH', 'Destination terrarium must match series terrarium for Move.', false, 400);

      // Prove source was removed (no active capture generation for this series)
      const activeGen = database.prepare(`
        SELECT 1 FROM sensor_logical_memberships m
        JOIN sensor_generations g ON g.producer_id=m.producer_id
        WHERE m.series_id=? AND g.state='active' AND g.purpose='capture'
      `).get(series_id);
      if (activeGen) fail('SENSOR_ASSIGNMENT_MOVE_BLOCKED', 'Source assignment is still active. Remove source probe first.', false, 409);

      // Carry forward calibration offsets from most recent calibration revision for this series
      const prevCal = database.prepare(`
        SELECT ca.payload_json
        FROM sensor_logical_memberships m
        JOIN sensor_generations g ON g.producer_id=m.producer_id
        JOIN sensor_generation_revisions gr ON gr.producer_id=g.producer_id AND gr.generation_id=g.generation_id
        JOIN sensor_calibration_revisions ca ON ca.revision_id=gr.calibration_revision_id
        WHERE m.series_id=?
        ORDER BY g.created_at_ms DESC LIMIT 1
      `).get(series_id);

      let calibrationOffsets;
      if (prevCal) {
        try { calibrationOffsets = JSON.parse(prevCal.payload_json); } catch (_) {}
      }

      const current = readNodeMap(node_id);
      if (current.node_version !== base_version) fail('SENSOR_ASSIGNMENT_STALE_VERSION', 'Assignment map has changed.', false, 409);
      if (current.probes.some(p => channelOf(p) === channel)) fail('SENSOR_ASSIGNMENT_CHANNEL_CONFLICT', 'Destination channel is already in use.', false, 409);

      const createdAt = now();
      const newProbes = [...activeProbes(current), { channel, terrarium: series.terrarium_id, label: series.recorded_label }].sort((a, b) => a.channel - b.channel);
      const reqInput = {
        operation_id,
        node_id,
        base_version,
        intent: 'save',
        history_policy: 'preserve',
        probes: newProbes,
        reset_scopes: [],
        confirm_remove_all: false
      };
      const reqDoc = canonical.canonicalRequest(canonical.normalizeRequest(reqInput));
      const set = composeSet(reqDoc.value, current.probes, createdAt, calibrationOffsets);
      const setDocument = stored.canonicalStoredOperationSet(set);
      const desiredPointers = desiredPointersFrom(set);
      const desiredDocument = stored.canonicalStoredNodeMap(node_id, desiredPointers);

      insertRequest(reqDoc.value, reqDoc, 'transition', createdAt);
      let ordinal = 0;
      for (const kind of ['retained', 'replaced', 'added', 'removed']) for (const entry of setDocument.value[kind]) {
        insertEntry(operation_id, ordinal++, kind, entry);
        if (kind === 'added') database.prepare('INSERT INTO sensor_assignment_scope_reservations VALUES (?,?,?,?)').run(entry.terrarium_id, entry.label, operation_id, createdAt);
      }
      database.prepare("INSERT INTO sensor_assignment_operations(operation_id,node_id,desired_blob,desired_hash,operation_set_blob,operation_set_hash,phase,requested_at_ms,state_changed_at_ms) VALUES (?,?,?,?,?,?,'requested',?,?)").run(operation_id, node_id, desiredDocument.bytes, desiredDocument.sha256, setDocument.bytes, setDocument.sha256, createdAt, createdAt);

      // Staged membership for the new producer
      const addedEntry = database.prepare("SELECT new_producer_id FROM sensor_assignment_entries WHERE operation_id=? AND kind='added'").get(operation_id);
      database.prepare('INSERT INTO sensor_logical_memberships VALUES (?,?,?,?,?,?)').run(
        series.series_id, addedEntry.new_producer_id, series.terrarium_id, series.recorded_label, 'assignment', createdAt
      );

      // Staged logical intent
      database.prepare('INSERT INTO sensor_logical_intents VALUES (?,?,?,?,?,?)').run(
        operation_id, 'sensor-logical-move-destination-v1', logicalDoc.bytes, logicalDoc.sha256, series_id, createdAt
      );

      return {
        operation_id,
        result: 'transition',
        node_version: null,
        transition_operation_id: operation_id,
        phase: 'requested',
        series_id: series.series_id,
        name: series.name,
        purpose: series.purpose,
        replay: false
      };
    });
  }

  function cancel(operationId) {
    canonical.normalizeUuid(operationId);
    return transact(() => {
      const operation = database.prepare("SELECT phase,blocked_code FROM sensor_assignment_operations WHERE operation_id=?").get(operationId);
      if (!operation || operation.phase !== 'requested' || operation.blocked_code !== null) fail('SENSOR_ASSIGNMENT_OPERATION_UNAVAILABLE', 'Operation is not cancellable.');
      const changedAt = now();
      database.prepare("UPDATE sensor_generations SET state='retired' WHERE state='staged' AND (producer_id,generation_id) IN (SELECT new_producer_id,new_generation_id FROM sensor_assignment_entries WHERE operation_id=? AND kind IN ('replaced','added'))").run(operationId);
      database.prepare("UPDATE sensor_assignment_operations SET phase='cancelled',cancelled_at_ms=?,state_changed_at_ms=? WHERE operation_id=?").run(changedAt, changedAt, operationId);

      if (hasLogicalTables()) {
        const stagedSeriesId = `series-${operationId}`;
        database.prepare("DELETE FROM sensor_logical_memberships WHERE producer_id IN (SELECT new_producer_id FROM sensor_assignment_entries WHERE operation_id=? AND kind='added')").run(operationId);
        database.prepare('DELETE FROM sensor_logical_name_reservations WHERE series_id=?').run(stagedSeriesId);
        database.prepare("DELETE FROM sensor_logical_series WHERE series_id=? AND status='staged'").run(stagedSeriesId);
      }

      return { operation_id: operationId, phase: 'cancelled' };
    });
  }

  function block(operationId, code) {
    canonical.normalizeUuid(operationId);
    if (typeof code !== 'string' || !code.length || code.length > 128) fail('SENSOR_ASSIGNMENT_BLOCK_INVALID', 'Block code is invalid.');
    return transact(() => {
      const operation = database.prepare("SELECT phase,blocked_code FROM sensor_assignment_operations WHERE operation_id=? AND phase NOT IN ('committed','cancelled')").get(operationId);
      if (!operation || operation.blocked_code !== null) fail('SENSOR_ASSIGNMENT_OPERATION_UNAVAILABLE', 'Operation cannot be blocked.');
      const changedAt = now();
      database.prepare('UPDATE sensor_assignment_operations SET blocked_code=?,blocked_from_phase=phase,blocked_at_ms=?,state_changed_at_ms=? WHERE operation_id=?').run(code, changedAt, changedAt, operationId);
      return { operation_id: operationId, phase: operation.phase, blocked_code: code };
    });
  }

  function clearBlock(operationId) {
    canonical.normalizeUuid(operationId);
    return transact(() => {
      const operation = database.prepare('SELECT phase,blocked_code FROM sensor_assignment_operations WHERE operation_id=?').get(operationId);
      if (!operation || operation.blocked_code === null) fail('SENSOR_ASSIGNMENT_NOT_BLOCKED', 'Operation is not blocked.');
      const changedAt = now();
      database.prepare('UPDATE sensor_assignment_operations SET blocked_code=NULL,blocked_from_phase=NULL,blocked_at_ms=NULL,state_changed_at_ms=? WHERE operation_id=?').run(changedAt, operationId);
      return { operation_id: operationId, phase: operation.phase, cleared: true };
    });
  }

  function publicMap(row) {
    const map = readNodeMap(row.node_id);
    const unresolved = database.prepare("SELECT o.operation_id,o.desired_blob,o.desired_hash,o.phase,o.blocked_code,r.intent FROM sensor_assignment_operations o JOIN sensor_assignment_requests r ON r.operation_id=o.operation_id WHERE o.node_id=? AND o.phase IN ('requested','published','acknowledged','switched')").get(row.node_id);
    const result = { node_id: map.node_id, node_version: map.node_version,
      probes: map.probes.map(pointer => ({ channel: channelOf(pointer), terrarium: pointer.terrarium_id, label: pointer.label })) };
    if (unresolved) {
      if (!Buffer.isBuffer(unresolved.desired_blob) || hash(unresolved.desired_blob) !== unresolved.desired_hash) fail('SENSOR_ASSIGNMENT_ARTIFACT_TAMPERED', 'Stored desired map hash is invalid.');
      let desired;
      try { desired = JSON.parse(unresolved.desired_blob.toString('utf8')); const document = stored.canonicalStoredNodeMap(row.node_id, desired.probes); if (!document.bytes.equals(unresolved.desired_blob) || document.sha256 !== unresolved.desired_hash) throw new Error('canonical'); }
      catch (_) { fail('SENSOR_ASSIGNMENT_ARTIFACT_TAMPERED', 'Stored desired map is not canonical.'); }
      result.unresolved_operation = { operation_id: unresolved.operation_id, intent: unresolved.intent, phase: unresolved.phase,
        blocked_code: unresolved.blocked_code, desired_probes: desired.probes.map(pointer => ({ channel: channelOf(pointer), terrarium: pointer.terrarium_id, label: pointer.label })) };
    } else result.unresolved_operation = null;
    return result;
  }
  function listNodeMaps() {
    return database.prepare('SELECT node_id,map_blob,node_version FROM sensor_assignment_node_maps ORDER BY node_id').all().map(publicMap);
  }
  function fetchTransition({ nodeId, allowPublish = false, publicationEnabled = false, signingCredentialId, publicationBlob, publicationHash, signature, createPublication } = {}) {
    canonical.normalizeId(nodeId, 'node_id');
    return transact(() => {
      const row = database.prepare("SELECT * FROM sensor_assignment_operations WHERE node_id=? AND phase IN ('requested','published','acknowledged','switched') ORDER BY requested_at_ms LIMIT 1").get(nodeId);
      if (!row) return null;
      if (row.phase === 'requested' && (!allowPublish || !publicationEnabled)) return null;
      if (row.phase === 'requested' && allowPublish && publicationEnabled) {
        if (typeof createPublication === 'function') {
          const request = database.prepare('SELECT operation_id,node_id,base_version,request_hash,created_at_ms,intent FROM sensor_assignment_requests WHERE operation_id=?').get(row.operation_id);
          const set = JSON.parse(row.operation_set_blob.toString('utf8'));
          const publication = Object.freeze({
            operation_id: row.operation_id, node_id: row.node_id, intent: request.intent,
            base_version: request.base_version, desired_version: row.desired_hash,
            request_sha256: request.request_hash,
            created_at: Math.floor(request.created_at_ms / 1000),
            published_at: Math.floor(now() / 1000),
            retained:Object.freeze(set.retained),replaced:Object.freeze(set.replaced),
            added:Object.freeze(set.added),removed:Object.freeze(set.removed),
            operation_set_sha256: row.operation_set_hash
          });
          const generated = createPublication(publication);
          if (!generated || typeof generated !== 'object' || typeof generated.signingCredentialId !== 'string' ||
              !Buffer.isBuffer(generated.publicationBlob) || typeof generated.publicationHash !== 'string' ||
              !validSignature(generated.signature) || hash(generated.publicationBlob) !== generated.publicationHash) {
            fail('SENSOR_ASSIGNMENT_PUBLICATION_INVALID', 'Publication artifact is invalid.');
          }
          signingCredentialId = generated.signingCredentialId;
          publicationBlob = generated.publicationBlob;
          publicationHash = generated.publicationHash;
          signature = generated.signature;
        }
        if (!signingCredentialId || !Buffer.isBuffer(publicationBlob) || !publicationHash || !validSignature(signature) || hash(publicationBlob) !== publicationHash) fail('SENSOR_ASSIGNMENT_PUBLICATION_INVALID', 'Publication artifact is invalid.');
        const signer = database.prepare("SELECT credential_id FROM sensor_node_credentials WHERE credential_id=? AND node_id=? AND state='active'").get(signingCredentialId, nodeId);
        if (!signer) fail('SENSOR_ASSIGNMENT_PUBLICATION_INVALID', 'Publication signer is not active for this node.');
        try { database.prepare('INSERT INTO sensor_assignment_publications VALUES (?,?,?,?,?,?)').run(row.operation_id, publicationBlob, publicationHash, signature, signingCredentialId, now()); }
        catch (error) { if (error.code && error.code.startsWith('SQLITE_CONSTRAINT')) fail('SENSOR_ASSIGNMENT_PUBLICATION_INVALID', 'Publication is not authorized.'); throw error; }
      }
      const current = transition(row.operation_id);
      const request = database.prepare('SELECT base_version,request_hash,created_at_ms,intent FROM sensor_assignment_requests WHERE operation_id=?').get(current.operation_id);
      const publication=database.prepare('SELECT publication_blob,publication_hash,signature,signing_credential_id FROM sensor_assignment_publications WHERE operation_id=?').get(current.operation_id);
      return { operation_id: current.operation_id, node_id: current.node_id, phase: current.phase, desired_version: current.desired_hash, operation_set_sha256: current.operation_set_hash, pinned_credential_id: current.pinned_credential_id, intent: request.intent, base_version: request.base_version, request_sha256: request.request_hash, created_at: Math.floor(request.created_at_ms / 1000), published_at: Math.floor(current.published_at_ms / 1000), desired_blob: current.desired_blob, operation_set_blob: current.operation_set_blob, publication_blob:publication.publication_blob,publication_hash:publication.publication_hash,publication_signature:publication.signature,publication_signer:publication.signing_credential_id };
    });
  }
  function acknowledgeTransition({ operationId, requestSha256, operationSetSha256, staged, authorizationBlob, authorizationHash, authorizationSignature, grantBlob, grantHash, grantSignature, signingCredentialId } = {}) {
    return transact(() => {
      const row = transition(operationId);
      const request = database.prepare('SELECT request_hash,node_id,intent FROM sensor_assignment_requests WHERE operation_id=?').get(row.operation_id);const sets=operationSets(row.operation_id);
      if (!request || request.request_hash!==requestSha256 || row.operation_set_hash!==operationSetSha256 || JSON.stringify(staged)!==JSON.stringify(sets.staged) || row.node_id!==request.node_id || !Buffer.isBuffer(authorizationBlob) || !Buffer.isBuffer(grantBlob) || hash(authorizationBlob)!==authorizationHash || hash(grantBlob)!==grantHash || !validSignature(authorizationSignature) || !validSignature(grantSignature) || signingCredentialId!==row.pinned_credential_id) fail('SENSOR_ASSIGNMENT_ACK_CONFLICT', 'Acknowledgment does not match the published operation.');
      for (const [blob, document, label] of [[authorizationBlob, stored.canonicalStoredAuthorization, 'Authorization'], [grantBlob, stored.canonicalStoredGrant, 'Grant']]) {
        try { if (blob.at(-1)!==10 || !document(JSON.parse(blob.subarray(0,-1).toString('utf8'))).bytes.equals(blob)) throw new Error('canonical'); } catch (_) { fail('SENSOR_ASSIGNMENT_ACK_CONFLICT', `${label} artifact is not canonical.`); }
      }
      const authorization=JSON.parse(authorizationBlob.subarray(0,-1)),grant=JSON.parse(grantBlob.subarray(0,-1));
      if (authorization.operation_id!==row.operation_id || authorization.node_id!==row.node_id || authorization.intent!==request.intent || authorization.request_sha256!==request.request_hash || authorization.operation_set_sha256!==row.operation_set_hash || grant.operation_id!==row.operation_id || grant.node_id!==row.node_id || grant.operation_set_sha256!==row.operation_set_hash || grant.authorization_sha256!==authorizationHash || JSON.stringify(authorization.old_set)!==JSON.stringify(sets.old) || JSON.stringify(authorization.new_set)!==JSON.stringify(sets.next) || JSON.stringify(grant.old_set)!==JSON.stringify(sets.old) || JSON.stringify(grant.new_set)!==JSON.stringify(sets.next)) fail('SENSOR_ASSIGNMENT_ACK_CONFLICT', 'Acknowledgment artifacts do not match the operation.');
      if (row.phase === 'acknowledged' || row.phase === 'switched' || row.phase === 'committed') {
        const existing = database.prepare('SELECT * FROM sensor_assignment_artifacts WHERE operation_id=?').get(row.operation_id);
        if (!existing || existing.authorization_blob.compare(authorizationBlob)!==0 || existing.authorization_hash!==authorizationHash || existing.authorization_signature!==authorizationSignature || existing.grant_blob.compare(grantBlob)!==0 || existing.grant_hash!==grantHash || existing.grant_signature!==grantSignature || existing.signing_credential_id!==signingCredentialId) fail('SENSOR_ASSIGNMENT_ACK_CONFLICT', 'Acknowledgment conflicts with durable state.');
        return { operation_id: row.operation_id, acknowledged: true, replay: true };
      }
      database.prepare('INSERT INTO sensor_assignment_artifacts VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(row.operation_id, authorizationBlob, authorizationHash, authorizationSignature, Number.MAX_SAFE_INTEGER, grantBlob, grantHash, grantSignature, Number.MAX_SAFE_INTEGER, signingCredentialId, now());
      return { operation_id: row.operation_id, acknowledged: true, replay: false };
    });
  }
  function acceptReceipt({ operationId, receiptBlob, receiptHash, acceptedTransportSigner, signature } = {}) {
    return transact(() => {
      const row = transition(operationId); const existing = database.prepare('SELECT * FROM sensor_assignment_receipts WHERE operation_id=?').get(row.operation_id);
      if (!Buffer.isBuffer(receiptBlob) || hash(receiptBlob) !== receiptHash || !validSignature(signature)) fail('SENSOR_ASSIGNMENT_RECEIPT_CONFLICT', 'Receipt artifact is invalid.');
      const signer = database.prepare("SELECT credential_id FROM sensor_node_credentials WHERE credential_id=? AND node_id=? AND state IN ('active','overlap')").get(acceptedTransportSigner, row.node_id);
      if (!signer) fail('SENSOR_ASSIGNMENT_RECEIPT_CONFLICT', 'Receipt signer is invalid.');
      if (existing) { if (!existing.receipt_blob.equals(receiptBlob) || existing.receipt_hash !== receiptHash) fail('SENSOR_ASSIGNMENT_RECEIPT_CONFLICT', 'Receipt conflicts with durable state.'); return { operation_id: row.operation_id, switched: true, replay: true }; }
      if (row.phase !== 'acknowledged') fail('SENSOR_ASSIGNMENT_RECEIPT_CONFLICT', 'Receipt phase is invalid.');
      try { if (receiptBlob.at(-1) !== 10 || !stored.canonicalStoredReceipt(JSON.parse(receiptBlob.subarray(0, -1).toString('utf8'))).bytes.equals(receiptBlob)) throw new Error('canonical'); } catch (_) { fail('SENSOR_ASSIGNMENT_RECEIPT_CONFLICT', 'Receipt artifact is not canonical.'); }
      const receipt = JSON.parse(receiptBlob.subarray(0, -1)); const request = database.prepare('SELECT request_hash FROM sensor_assignment_requests WHERE operation_id=?').get(row.operation_id); const artifacts = database.prepare('SELECT authorization_hash,grant_hash FROM sensor_assignment_artifacts WHERE operation_id=?').get(row.operation_id);
      const sets=operationSets(row.operation_id),expectedNew=sets.next.filter(pointer=>!sets.retained.some(item=>item.producer_id===pointer.producer_id&&item.generation_id===pointer.generation_id));
      if (!request || !artifacts || receipt.operation_id !== row.operation_id || receipt.request_sha256 !== request.request_hash || receipt.operation_set_sha256 !== row.operation_set_hash || receipt.authorization_sha256 !== artifacts.authorization_hash || receipt.grant_sha256 !== artifacts.grant_hash || JSON.stringify(receipt.retained)!==JSON.stringify(sets.retained) || JSON.stringify(receipt.new)!==JSON.stringify(expectedNew)) fail('SENSOR_ASSIGNMENT_RECEIPT_CONFLICT', 'Receipt does not match the operation.');
      database.prepare('INSERT INTO sensor_assignment_receipts VALUES (?,?,?,?,?,?)').run(row.operation_id, receiptBlob, receiptHash, acceptedTransportSigner, signature, now());
      return { operation_id: row.operation_id, switched: true, replay: false };
    });
  }
  function commitAcceptedReceipt({ operationId } = {}) {
    return transact(() => {
      const row = transition(operationId);
      if (row.phase === 'committed') return { operation_id: row.operation_id, committed: true, replay: true };
      if (row.phase !== 'switched') fail('SENSOR_ASSIGNMENT_RECEIPT_COMMIT_BLOCKED', 'Receipt is not ready to commit.');
      const receipt = database.prepare('SELECT receipt_blob FROM sensor_assignment_receipts WHERE operation_id=?').get(row.operation_id);
      const receiptValue = JSON.parse(receipt.receipt_blob.subarray(0, -1).toString('utf8'));
      const closingEntries = database.prepare("SELECT ordinal,terrarium,label,old_producer_id producer_id,old_generation_id generation_id,old_fence fence,old_config_revision_id config_revision_id,old_config_hash config_hash,old_calibration_revision_id calibration_revision_id,old_calibration_hash calibration_hash FROM sensor_assignment_entries WHERE operation_id=? AND kind IN ('replaced','removed') ORDER BY old_producer_id,old_generation_id").all(row.operation_id);
      if (receiptValue.old_seals.length !== closingEntries.length) fail('SENSOR_ASSIGNMENT_RECEIPT_COMMIT_BLOCKED', 'Closing seal set is incomplete.');
      const expectedWatermarks = receiptValue.old_seals.map(seal => {
        const entry = closingEntries.find(item => item.producer_id === seal.producer_id && item.generation_id === seal.generation_id && item.terrarium === seal.terrarium_id && item.label === seal.label);
        if (!entry) fail('SENSOR_ASSIGNMENT_RECEIPT_COMMIT_BLOCKED', 'Closing seal lineage is invalid.');
        return { ...entry, final_sequence: seal.final_sequence };
      });
      for (const watermark of expectedWatermarks) {
        const max = Math.max(database.prepare('SELECT COALESCE(MAX(sequence),0) value FROM sensor_events WHERE producer_id=? AND generation_id=?').get(watermark.producer_id, watermark.generation_id).value, database.prepare('SELECT COALESCE(MAX(range_end),0) value FROM sensor_gap_markers WHERE producer_id=? AND generation_id=?').get(watermark.producer_id, watermark.generation_id).value);
        if (!Number.isSafeInteger(watermark.final_sequence) || watermark.final_sequence < max) fail('SENSOR_ASSIGNMENT_RECEIPT_COMMIT_BLOCKED', 'Closing watermark is below server maximum.');
        database.prepare('INSERT INTO sensor_assignment_closing_watermarks VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(row.operation_id, watermark.ordinal, watermark.producer_id, watermark.generation_id, watermark.terrarium, watermark.label, watermark.fence, 'capture', watermark.config_revision_id, watermark.config_hash, watermark.calibration_revision_id, watermark.calibration_hash, max, watermark.final_sequence, now());
      }
      database.prepare("UPDATE sensor_generations SET state='retired' WHERE (producer_id,generation_id) IN (SELECT old_producer_id,old_generation_id FROM sensor_assignment_entries WHERE operation_id=? AND kind IN ('replaced','removed'))").run(row.operation_id);
      database.prepare("UPDATE sensor_generations SET state='active' WHERE (producer_id,generation_id) IN (SELECT new_producer_id,new_generation_id FROM sensor_assignment_entries WHERE operation_id=? AND kind IN ('replaced','added'))").run(row.operation_id);
      database.prepare('UPDATE sensor_assignment_node_maps SET map_blob=?,map_hash=?,node_version=?,updated_at_ms=? WHERE node_id=?').run(row.desired_blob, row.desired_hash, row.desired_hash, now(), row.node_id);

      if (hasLogicalTables()) {
        const stagedSeriesId = `series-${operationId}`;
        database.prepare("UPDATE sensor_logical_series SET status='active', updated_at_ms=? WHERE series_id=? AND status='staged'").run(now(), stagedSeriesId);

        // Recompute status for all series associated with old or new members from this operation
        const affectedSeries = database.prepare(`
          SELECT DISTINCT series_id FROM sensor_logical_memberships
          WHERE producer_id IN (
            SELECT old_producer_id FROM sensor_assignment_entries WHERE operation_id=? AND old_producer_id IS NOT NULL
            UNION
            SELECT new_producer_id FROM sensor_assignment_entries WHERE operation_id=? AND new_producer_id IS NOT NULL
          )
          UNION
          SELECT series_id FROM sensor_logical_intents WHERE operation_id=?
        `).all(operationId, operationId, operationId);

        for (const { series_id } of affectedSeries) {
          const activeGens = database.prepare(`
            SELECT COUNT(*) count FROM sensor_logical_memberships m
            JOIN sensor_generations g ON g.producer_id=m.producer_id
            WHERE m.series_id=? AND g.state='active' AND g.purpose='capture'
          `).get(series_id).count;
          const targetStatus = activeGens > 0 ? 'active' : 'retired';
          database.prepare("UPDATE sensor_logical_series SET status=?, updated_at_ms=? WHERE series_id=? AND status != ?").run(targetStatus, now(), series_id, targetStatus);
        }
      }

      return { operation_id: row.operation_id, committed: true, replay: false };
    });
  }
  function blockReceiptCommit(operationId, code = 'SENSOR_ASSIGNMENT_RECEIPT_COMMIT_BLOCKED') {
    const row = transition(operationId);
    if (row.phase !== 'switched' || row.blocked_code !== null) fail('SENSOR_ASSIGNMENT_OPERATION_UNAVAILABLE', 'Receipt commit cannot be blocked.');
    return block(operationId, code);
  }
  function authorizeIngestInTransaction(input) {
    const row = database.prepare("SELECT g.fence,g.state,p.node_id,p.terrarium_id,p.label,r.config_revision_id,r.calibration_revision_id,cr.payload_hash config_hash,ca.payload_hash calibration_hash,(EXISTS(SELECT 1 FROM sensor_provisioning_acknowledgments a WHERE a.producer_id=g.producer_id AND a.generation_id=g.generation_id AND a.node_id=p.node_id AND a.terrarium_id=g.terrarium_id AND a.label=g.label AND a.fence=g.fence AND a.config_revision_id=r.config_revision_id AND a.calibration_revision_id=r.calibration_revision_id) OR EXISTS(SELECT 1 FROM sensor_assignment_entries e JOIN sensor_assignment_operations o ON o.operation_id=e.operation_id JOIN sensor_assignment_artifacts a ON a.operation_id=o.operation_id WHERE o.phase='committed' AND o.node_id=p.node_id AND e.new_producer_id=g.producer_id AND e.new_generation_id=g.generation_id AND e.new_fence=g.fence AND e.terrarium=g.terrarium_id AND e.label=g.label AND e.new_config_revision_id=r.config_revision_id AND e.new_calibration_revision_id=r.calibration_revision_id)) acknowledged FROM sensor_generations g JOIN sensor_producers p ON p.producer_id=g.producer_id JOIN sensor_generation_revisions r ON r.producer_id=g.producer_id AND r.generation_id=g.generation_id JOIN sensor_config_revisions cr ON cr.revision_id=r.config_revision_id JOIN sensor_calibration_revisions ca ON ca.revision_id=r.calibration_revision_id WHERE g.producer_id=? AND g.generation_id=? AND g.purpose='capture'").get(input.producerId, input.generationId);
    if (!row || !row.acknowledged || row.node_id !== input.nodeId || row.terrarium_id !== input.terrariumId || row.label !== input.label || row.fence !== input.fence) fail('SENSOR_BATCH_UNAUTHORIZED', 'Batch generation is not authorized.');
    if (input.events.some(event => event.config_revision_id !== row.config_revision_id || event.calibration_revision_id !== row.calibration_revision_id)) fail('SENSOR_BATCH_REVISION_LINEAGE', 'Event revisions do not match generation lineage.');
    if (hasLogicalTables() && input.label !== 'heater') {
      const membership = database.prepare('SELECT 1 FROM sensor_logical_memberships WHERE producer_id=? AND terrarium_id=? AND recorded_label=?').get(input.producerId, input.terrariumId, input.label);
      if (!membership) fail('SENSOR_BATCH_UNAUTHORIZED', 'Producer has no logical series membership.');
    }
    if (row.state === 'active') return row;
    const seal = database.prepare('SELECT final_sequence FROM sensor_assignment_closing_watermarks WHERE producer_id=? AND generation_id=? AND terrarium=? AND label=? AND fence=? AND config_revision_id=? AND config_hash=? AND calibration_revision_id=? AND calibration_hash=?').get(input.producerId, input.generationId, input.terrariumId, input.label, input.fence, row.config_revision_id, row.config_hash, row.calibration_revision_id, row.calibration_hash);
    if (!seal || input.events.some(event => event.sequence > seal.final_sequence || event.rangeEnd > seal.final_sequence)) fail('SENSOR_ASSIGNMENT_CLOSING_WATERMARK_EXCEEDED', 'Batch exceeds its closing watermark.');
    return row;
  }

  function checkReplay(normalizedInput, requestDocument) {
    return replay(normalizedInput, requestDocument);
  }

  return Object.freeze({
    getNodeMap: readNodeMap,
    listNodeMap: readNodeMap,
    listNodeMaps,
    activeSigner,
    request,
    checkReplay,
    cancel,
    block,
    clearBlock,
    getOperation,
    getAcknowledgment,
    fetchTransition,
    acknowledgeTransition,
    acceptReceipt,
    commitAcceptedReceipt,
    blockReceiptCommit,
    authorizeIngestInTransaction,
    credentialPins,
    isCredentialPinned: credentialId => credentialPins(credentialId).length > 0,
    assign,
    reassign,
    moveDestination,
    listLogicalSeries: logicalDomain.listLogicalSeries,
    getLogicalSeries: logicalDomain.getLogicalSeries,
    renameLogicalSeries: logicalDomain.renameLogicalSeries,
    exportLogicalSeriesMetadata: logicalV2Domain.exportLogicalSeriesMetadataV2,
    previewLogicalSeriesMetadata: logicalV2Domain.previewLogicalSeriesMetadataV10,
    applyLogicalSeriesMetadata: logicalV2Domain.applyLogicalSeriesMetadataV10,
    ...logicalV2Domain
  });
}

module.exports = { createSensorAssignmentDomain };
