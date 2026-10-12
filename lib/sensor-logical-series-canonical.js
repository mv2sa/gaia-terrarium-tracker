'use strict';

const crypto = require('crypto');
const canonical = require('./sensor-assignment-canonical');

const MAX_DOCUMENT_BYTES = 1048576; // 1 MiB
const MAX_SERIES_COUNT = 4096;
const MAX_NAME_EVENTS_COUNT = 16384;
const MAX_NAME_RESERVATIONS_COUNT = 16384;
const MAX_MEMBERSHIPS_COUNT = 16384;
const MAX_RENAME_REQUESTS_COUNT = 16384;

const EXPORTED_STATUSES = new Set(['active', 'retired', 'detached']);
const VALID_REASONS = new Set(['v9_seed', 'assignment', 'restore']);

function logicalSeriesSeedWithinBounds(seriesCount, membershipCount) {
  return Number.isSafeInteger(seriesCount) && seriesCount >= 0 && seriesCount <= MAX_SERIES_COUNT &&
    Number.isSafeInteger(membershipCount) && membershipCount >= 0 && membershipCount <= MAX_MEMBERSHIPS_COUNT;
}

function fail(message, code = 'SENSOR_LOGICAL_SERIES_INVALID') {
  throw Object.assign(new Error(message), { code });
}

function ownKeys(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value) : [];
}

function exact(value, keys, name) {
  const actual = ownKeys(value);
  if (actual.length !== keys.length || keys.some(k => !Object.hasOwn(value, k))) {
    fail(`${name} has unexpected keys.`);
  }
}

function trimAscii(value) {
  return value.replace(/^[\x09\x0a\x0d\x20]+|[\x09\x0a\x0d\x20]+$/g, '');
}

function validString(value, name, trim = true, limit = 64) {
  if (typeof value !== 'string') fail(`${name} must be a string.`);
  if (trim && value !== trimAscii(value)) fail(`${name} must be trimmed without leading or trailing whitespace.`);
  let count = 0;
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      if (i + 1 >= value.length || value.charCodeAt(i + 1) < 0xdc00 || value.charCodeAt(i + 1) > 0xdfff) {
        fail(`${name} contains an unpaired surrogate.`);
      }
      i += 1;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      fail(`${name} contains an unpaired surrogate.`);
    } else if (c < 0x20 || c === 0x7f || (c >= 0x80 && c <= 0x9f)) {
      fail(`${name} contains a forbidden control.`);
    }
    count += 1;
  }
  if (!count || count > limit) fail(`${name} must contain 1-${limit} Unicode scalar values.`);
  return value;
}

function normalizeTerrarium(value) {
  return canonical.normalizeTerrarium(value);
}

function normalizeRecordedLabel(value) {
  return validString(value, 'recorded_label');
}

function normalizeName(value, { requireVisible = false } = {}) {
  const name = validString(value, 'name');
  if (requireVisible && !/\S/u.test(name)) fail('name must contain a non-whitespace Unicode scalar value.');
  if (name.toLowerCase() === 'heater') fail('The heater scope is not permitted as a logical sensor name.');
  return name;
}

function normalizePurpose(value, { requireVisible = false } = {}) {
  const purpose = validString(value, 'purpose');
  if (requireVisible && !/\S/u.test(purpose)) fail('purpose must contain a non-whitespace Unicode scalar value.');
  return purpose;
}

function normalizeSeriesId(value) {
  if (typeof value !== 'string') fail('series_id must be a string.');
  if (/^[0-9a-f]{64}$/.test(value)) return value;
  if (/^series-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)) return value;
  fail('series_id must be 64-char SHA-256 or series-<uuid>.');
}

function normalizeSafeInt(value, name, min = 0) {
  if (!Number.isSafeInteger(value) || Object.is(value, -0) || value < min) {
    fail(`${name} must be a safe integer >= ${min}.`);
  }
  return value;
}

function sha256(raw) {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

function deterministicSeriesId(terrariumId, recordedLabel) {
  const normTerrarium = normalizeTerrarium(terrariumId);
  const normLabel = normalizeRecordedLabel(recordedLabel);
  const raw = Buffer.concat([
    Buffer.from('sensor-logical-series-v1\0', 'utf8'),
    Buffer.from(normTerrarium, 'utf8'),
    Buffer.from('\0', 'utf8'),
    Buffer.from(normLabel, 'utf8')
  ]);
  return sha256(raw);
}

function importConfirmationCode(documentSha256) {
  if (typeof documentSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(documentSha256)) {
    fail('document_sha256 must be lowercase SHA-256.');
  }
  const raw = Buffer.concat([
    Buffer.from('sensor-logical-series-import-confirm-v1\0', 'utf8'),
    Buffer.from(documentSha256, 'ascii')
  ]);
  return sha256(raw).slice(0, 12);
}

function jsonString(value) {
  let out = '"';
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      if (i + 1 >= value.length || value.charCodeAt(i + 1) < 0xdc00 || value.charCodeAt(i + 1) > 0xdfff) {
        fail('Unpaired surrogate.');
      }
      i += 1;
      out += value[i - 1] + value[i];
      continue;
    }
    if (c >= 0xdc00 && c <= 0xdfff) fail('Unpaired surrogate.');
    const ch = value[i];
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (c === 8) out += '\\b';
    else if (c === 9) out += '\\t';
    else if (c === 10) out += '\\n';
    else if (c === 12) out += '\\f';
    else if (c === 13) out += '\\r';
    else if (c < 0x20) out += `\\u00${c.toString(16).padStart(2, '0')}`;
    else out += ch;
  }
  return `${out}"`;
}

function jsonValue(value) {
  if (value === null) return 'null';
  if (typeof value === 'string') return jsonString(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || Object.is(value, -0)) fail('Canonical JSON numbers must be safe integers.');
    return String(value);
  }
  if (Array.isArray(value)) return `[${value.map(jsonValue).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).map(k => `${jsonString(k)}:${jsonValue(value[k])}`).join(',')}}`;
  }
  fail('Unsupported canonical JSON value.');
}

function canonicalBytes(value) {
  return Buffer.from(jsonValue(value), 'utf8');
}

function canonicalLogicalReassignment(input, { allowWhitespaceOnly = false } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('Invalid reassignment input.');
  const hasVersion = Object.hasOwn(input, 'contract_version');
  if (hasVersion) {
    exact(input, ['contract_version', 'operation_id', 'node_id', 'base_version', 'source', 'destination', 'confirm_remove_all', 'series_id', 'recorded_label'], 'reassignment');
    if (input.contract_version !== 'sensor-logical-reassignment-v1') fail('Invalid contract version.');
  } else {
    exact(input, ['operation_id', 'node_id', 'base_version', 'source', 'destination', 'confirm_remove_all'], 'reassignment');
  }
  const operationId = canonical.normalizeUuid(input.operation_id);
  const nodeId = canonical.normalizeId(input.node_id, 'node_id');
  const baseVersion = canonical.normalizeHash(input.base_version, 'base_version');
  if (typeof input.confirm_remove_all !== 'boolean') fail('confirm_remove_all must be boolean.');
  exact(input.source, ['terrarium', 'label'], 'source');
  const source = { terrarium: normalizeTerrarium(input.source.terrarium), label: canonical.normalizeLabel(input.source.label) };
  if (source.label.toLowerCase() === 'heater') fail('Heater scope cannot be reassigned.');
  exact(input.destination, ['channel', 'terrarium', 'name', 'purpose'], 'destination');
  if (!Number.isInteger(input.destination.channel) || input.destination.channel < 0 || input.destination.channel > 7) fail('channel is invalid.');
  const destination = {
    channel: input.destination.channel,
    terrarium: normalizeTerrarium(input.destination.terrarium),
    name: normalizeName(input.destination.name, { requireVisible: !allowWhitespaceOnly }),
    purpose: normalizePurpose(input.destination.purpose, { requireVisible: !allowWhitespaceOnly })
  };
  const expectedSeriesId = `series-${operationId}`;
  if (hasVersion && input.series_id !== expectedSeriesId) fail('series_id mismatch.');
  if (hasVersion && input.recorded_label !== expectedSeriesId) fail('recorded_label mismatch.');
  const value = {
    contract_version: 'sensor-logical-reassignment-v1',
    operation_id: operationId,
    node_id: nodeId,
    base_version: baseVersion,
    source,
    destination,
    confirm_remove_all: input.confirm_remove_all,
    series_id: expectedSeriesId,
    recorded_label: expectedSeriesId
  };
  const raw = canonicalBytes(value);
  return { value, bytes: raw, sha256: sha256(raw) };
}

function canonicalLogicalAssignment(input, { allowWhitespaceOnly = false } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('Invalid assignment input.');
  const hasVersion = Object.hasOwn(input, 'contract_version');
  if (hasVersion) {
    exact(input, ['contract_version', 'operation_id', 'node_id', 'base_version', 'destination', 'series_id', 'recorded_label'], 'assignment');
    if (input.contract_version !== 'sensor-logical-assignment-v1') fail('Invalid contract version.');
  } else {
    exact(input, ['operation_id', 'node_id', 'base_version', 'destination'], 'assignment');
  }
  const operationId = canonical.normalizeUuid(input.operation_id);
  const nodeId = canonical.normalizeId(input.node_id, 'node_id');
  const baseVersion = canonical.normalizeHash(input.base_version, 'base_version');
  exact(input.destination, ['channel', 'terrarium', 'name', 'purpose'], 'destination');
  if (!Number.isInteger(input.destination.channel) || input.destination.channel < 0 || input.destination.channel > 7) fail('channel is invalid.');
  const destination = {
    channel: input.destination.channel,
    terrarium: normalizeTerrarium(input.destination.terrarium),
    name: normalizeName(input.destination.name, { requireVisible: !allowWhitespaceOnly }),
    purpose: normalizePurpose(input.destination.purpose, { requireVisible: !allowWhitespaceOnly })
  };
  const expectedSeriesId = `series-${operationId}`;
  if (hasVersion && input.series_id !== expectedSeriesId) fail('series_id mismatch.');
  if (hasVersion && input.recorded_label !== expectedSeriesId) fail('recorded_label mismatch.');
  const value = {
    contract_version: 'sensor-logical-assignment-v1',
    operation_id: operationId,
    node_id: nodeId,
    base_version: baseVersion,
    destination,
    series_id: expectedSeriesId,
    recorded_label: expectedSeriesId
  };
  const raw = canonicalBytes(value);
  return { value, bytes: raw, sha256: sha256(raw) };
}

function canonicalLogicalMoveDestination(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('Invalid move destination input.');
  const hasVersion = Object.hasOwn(input, 'contract_version');
  if (hasVersion) {
    exact(input, ['contract_version', 'operation_id', 'node_id', 'base_version', 'series_id', 'terrarium', 'channel'], 'move_destination');
    if (input.contract_version !== 'sensor-logical-move-destination-v1') fail('Invalid contract version.');
  } else {
    exact(input, ['operation_id', 'node_id', 'base_version', 'series_id', 'terrarium', 'channel'], 'move_destination');
  }
  const operationId = canonical.normalizeUuid(input.operation_id);
  const nodeId = canonical.normalizeId(input.node_id, 'node_id');
  const baseVersion = canonical.normalizeHash(input.base_version, 'base_version');
  const seriesId = normalizeSeriesId(input.series_id);
  const terrarium = normalizeTerrarium(input.terrarium);
  if (!Number.isInteger(input.channel) || input.channel < 0 || input.channel > 7) fail('channel is invalid.');
  const channel = input.channel;

  const value = {
    contract_version: 'sensor-logical-move-destination-v1',
    operation_id: operationId,
    node_id: nodeId,
    base_version: baseVersion,
    series_id: seriesId,
    terrarium,
    channel
  };
  const raw = canonicalBytes(value);
  return { value, bytes: raw, sha256: sha256(raw) };
}

function canonicalRenameRequest(input) {
  exact(input, ['operation_id', 'series_id', 'base_name_version', 'name'], 'rename_request');
  const operationId = canonical.normalizeUuid(input.operation_id);
  const seriesId = normalizeSeriesId(input.series_id);
  const baseNameVersion = normalizeSafeInt(input.base_name_version, 'base_name_version', 1);
  const name = normalizeName(input.name, { requireVisible: true });
  const value = {
    operation_id: operationId,
    series_id: seriesId,
    base_name_version: baseNameVersion,
    name
  };
  const raw = canonicalBytes(value);
  return { value, bytes: raw, sha256: sha256(raw) };
}

function canonicalSeriesEntry(input) {
  exact(input, ['series_id', 'terrarium_id', 'recorded_label', 'name', 'purpose', 'name_version', 'status', 'created_at_ms', 'entry_sha256'], 'series_entry');
  const series_id = normalizeSeriesId(input.series_id);
  const terrarium_id = normalizeTerrarium(input.terrarium_id);
  const recorded_label = normalizeRecordedLabel(input.recorded_label);
  const name = normalizeName(input.name);
  const purpose = normalizePurpose(input.purpose);
  const name_version = normalizeSafeInt(input.name_version, 'name_version', 1);
  if (!EXPORTED_STATUSES.has(input.status)) fail('Exported series status must be active, retired, or detached.');
  const created_at_ms = normalizeSafeInt(input.created_at_ms, 'created_at_ms');
  const canonicalPayload = {
    series_id,
    terrarium_id,
    recorded_label,
    name,
    purpose,
    name_version,
    status: input.status,
    created_at_ms
  };
  const expectedHash = sha256(canonicalBytes(canonicalPayload));
  if (input.entry_sha256 !== expectedHash) fail('series entry_sha256 mismatch.');
  return { ...canonicalPayload, entry_sha256: expectedHash };
}

function canonicalNameEventEntry(input) {
  exact(input, ['event_id', 'operation_id', 'series_id', 'prior_name', 'new_name', 'prior_version', 'new_version', 'request_sha256', 'created_at_ms', 'entry_sha256'], 'name_event');
  const event_id = canonical.normalizeId(input.event_id, 'event_id');
  const operation_id = canonical.normalizeUuid(input.operation_id);
  const series_id = normalizeSeriesId(input.series_id);
  const prior_name = normalizeName(input.prior_name);
  const new_name = normalizeName(input.new_name);
  const prior_version = normalizeSafeInt(input.prior_version, 'prior_version', 1);
  const new_version = normalizeSafeInt(input.new_version, 'new_version', prior_version + 1);
  if (new_version !== prior_version + 1) fail('new_version must equal prior_version + 1.');
  const request_sha256 = canonical.normalizeHash(input.request_sha256, 'request_sha256');
  const created_at_ms = normalizeSafeInt(input.created_at_ms, 'created_at_ms');
  const canonicalPayload = {
    event_id,
    operation_id,
    series_id,
    prior_name,
    new_name,
    prior_version,
    new_version,
    request_sha256,
    created_at_ms
  };
  const expectedHash = sha256(canonicalBytes(canonicalPayload));
  if (input.entry_sha256 !== expectedHash) fail('name_event entry_sha256 mismatch.');
  return { ...canonicalPayload, entry_sha256: expectedHash };
}

function canonicalRenameRequestEntry(input) {
  exact(input, ['operation_id', 'series_id', 'request_sha256', 'result', 'name', 'name_version', 'created_at_ms', 'entry_sha256'], 'rename_request');
  const canonicalPayload = {
    operation_id: canonical.normalizeUuid(input.operation_id),
    series_id: normalizeSeriesId(input.series_id),
    request_sha256: canonical.normalizeHash(input.request_sha256, 'request_sha256'),
    result: input.result,
    name: normalizeName(input.name),
    name_version: normalizeSafeInt(input.name_version, 'name_version', 1),
    created_at_ms: normalizeSafeInt(input.created_at_ms, 'created_at_ms')
  };
  if (!['renamed', 'no_change'].includes(canonicalPayload.result)) fail('rename request result is invalid.');
  const expectedHash = sha256(canonicalBytes(canonicalPayload));
  if (input.entry_sha256 !== expectedHash) fail('rename_request entry_sha256 mismatch.');
  return { ...canonicalPayload, entry_sha256: expectedHash };
}

function canonicalNameReservationEntry(input) {
  exact(input, ['terrarium_id', 'name', 'series_id', 'reserved_at_ms', 'entry_sha256'], 'name_reservation');
  const terrarium_id = normalizeTerrarium(input.terrarium_id);
  const name = normalizeName(input.name);
  const series_id = normalizeSeriesId(input.series_id);
  const reserved_at_ms = normalizeSafeInt(input.reserved_at_ms, 'reserved_at_ms');
  const canonicalPayload = {
    terrarium_id,
    name,
    series_id,
    reserved_at_ms
  };
  const expectedHash = sha256(canonicalBytes(canonicalPayload));
  if (input.entry_sha256 !== expectedHash) fail('name_reservation entry_sha256 mismatch.');
  return { ...canonicalPayload, entry_sha256: expectedHash };
}

function canonicalMembershipEntry(input) {
  exact(input, ['series_id', 'producer_id', 'terrarium_id', 'recorded_label', 'reason', 'linked_at_ms', 'entry_sha256'], 'membership');
  const series_id = normalizeSeriesId(input.series_id);
  const producer_id = canonical.normalizeId(input.producer_id, 'producer_id');
  const terrarium_id = normalizeTerrarium(input.terrarium_id);
  const recorded_label = normalizeRecordedLabel(input.recorded_label);
  if (!VALID_REASONS.has(input.reason)) fail('membership reason is invalid.');
  const linked_at_ms = normalizeSafeInt(input.linked_at_ms, 'linked_at_ms');
  const canonicalPayload = {
    series_id,
    producer_id,
    terrarium_id,
    recorded_label,
    reason: input.reason,
    linked_at_ms
  };
  const expectedHash = sha256(canonicalBytes(canonicalPayload));
  if (input.entry_sha256 !== expectedHash) fail('membership entry_sha256 mismatch.');
  return { ...canonicalPayload, entry_sha256: expectedHash };
}

function validateCompanionHeader(input) {
  exact(input, ['format', 'version', 'generated_at', 'source_schema', 'series', 'name_events', 'rename_requests', 'name_reservations', 'memberships', 'document_sha256'], 'companion_archive');
  if (input.format !== 'gaia-sensor-logical-series') fail('format must be gaia-sensor-logical-series.');
  if (input.version !== 1) fail('version must be 1.');
  if (typeof input.generated_at !== 'string' || Number.isNaN(Date.parse(input.generated_at))) fail('generated_at must be an ISO string.');
  if (input.source_schema !== 9) fail('source_schema must be 9.');
  if (!Array.isArray(input.series) || input.series.length > MAX_SERIES_COUNT) fail(`series array must have <= ${MAX_SERIES_COUNT} entries.`);
  if (!Array.isArray(input.name_events) || input.name_events.length > MAX_NAME_EVENTS_COUNT) fail(`name_events array must have <= ${MAX_NAME_EVENTS_COUNT} entries.`);
  if (!Array.isArray(input.rename_requests) || input.rename_requests.length > MAX_RENAME_REQUESTS_COUNT) fail(`rename_requests array must have <= ${MAX_RENAME_REQUESTS_COUNT} entries.`);
  if (!Array.isArray(input.name_reservations) || input.name_reservations.length > MAX_NAME_RESERVATIONS_COUNT) fail(`name_reservations array must have <= ${MAX_NAME_RESERVATIONS_COUNT} entries.`);
  if (!Array.isArray(input.memberships) || input.memberships.length > MAX_MEMBERSHIPS_COUNT) fail(`memberships array must have <= ${MAX_MEMBERSHIPS_COUNT} entries.`);
}

function validateCompanionSeries(rawSeries) {
  const series = rawSeries.map(canonicalSeriesEntry);
  const seriesIds = new Set();
  const seriesScopes = new Set();
  for (let i = 1; i < series.length; i += 1) {
    if (series[i - 1].series_id.localeCompare(series[i].series_id) >= 0) fail('series must be sorted strictly by series_id.');
  }
  for (const item of series) {
    const scope = `${item.terrarium_id}\0${item.recorded_label}`;
    if (seriesIds.has(item.series_id) || seriesScopes.has(scope)) fail('series identities and scopes must be unique.');
    seriesIds.add(item.series_id); seriesScopes.add(scope);
  }
  const seriesById = new Map(series.map(item => [item.series_id, item]));
  return { series, seriesIds, seriesScopes, seriesById };
}

function validateCompanionNameEvents(rawNameEvents, seriesIds) {
  const nameEvents = rawNameEvents.map(canonicalNameEventEntry);
  for (let i = 1; i < nameEvents.length; i += 1) {
    const prev = nameEvents[i - 1];
    const curr = nameEvents[i];
    const cmp = prev.series_id.localeCompare(curr.series_id) || (prev.new_version - curr.new_version) || prev.event_id.localeCompare(curr.event_id);
    if (cmp >= 0) fail('name_events must be sorted strictly by series_id, new_version, event_id.');
  }
  const eventsBySeries = new Map(); const eventIds = new Set(); const eventOperationIds = new Set();
  for (const event of nameEvents) {
    if (!seriesIds.has(event.series_id)) fail('name_event references a series outside the document closure.');
    if (eventIds.has(event.event_id) || eventOperationIds.has(event.operation_id)) fail('name event identifiers must be globally unique.');
    eventIds.add(event.event_id); eventOperationIds.add(event.operation_id);
    if (!eventsBySeries.has(event.series_id)) eventsBySeries.set(event.series_id, []);
    eventsBySeries.get(event.series_id).push(event);
  }
  return { nameEvents, eventsBySeries };
}

function validateCompanionRenameRequests(rawRenameRequests, seriesIds, nameEvents) {
  const renameRequests = rawRenameRequests.map(canonicalRenameRequestEntry);
  for (let index = 1; index < renameRequests.length; index += 1) if (renameRequests[index - 1].operation_id.localeCompare(renameRequests[index].operation_id) >= 0) fail('rename_requests must be sorted strictly by operation_id.');
  for (const request of renameRequests) {
    if (!seriesIds.has(request.series_id)) fail('rename_request references a series outside the document closure.');
    const event = nameEvents.find(item => item.operation_id === request.operation_id);
    if (request.result === 'renamed' && (!event || event.series_id !== request.series_id || event.request_sha256 !== request.request_sha256 || event.new_name !== request.name || event.new_version !== request.name_version)) fail('renamed request does not match its name event.');
    if (request.result === 'no_change' && event) fail('no_change rename request cannot have a name event.');
  }
  const renameRequestByOperation = new Map(renameRequests.map(request => [request.operation_id, request]));
  for (const event of nameEvents) {
    const request = renameRequestByOperation.get(event.operation_id);
    if (!request || request.result !== 'renamed' || request.series_id !== event.series_id || request.request_sha256 !== event.request_sha256 || request.name !== event.new_name || request.name_version !== event.new_version) fail('name event does not have an exact renamed request.');
  }
  return renameRequests;
}

function validateCompanionReservations(rawReservations, seriesById) {
  const nameReservations = rawReservations.map(canonicalNameReservationEntry);
  for (let i = 1; i < nameReservations.length; i += 1) {
    const prev = nameReservations[i - 1];
    const curr = nameReservations[i];
    const cmp = prev.terrarium_id.localeCompare(curr.terrarium_id) || prev.name.localeCompare(curr.name);
    if (cmp >= 0) fail('name_reservations must be sorted strictly by terrarium_id, name.');
  }
  const reservationNamesBySeries = new Map();
  for (const reservation of nameReservations) {
    const owner = seriesById.get(reservation.series_id);
    if (!owner) fail('name_reservation references a series outside the document closure.');
    if (owner.terrarium_id !== reservation.terrarium_id) fail('name_reservation terrarium does not match its series.');
    if (!reservationNamesBySeries.has(reservation.series_id)) reservationNamesBySeries.set(reservation.series_id, new Set());
    reservationNamesBySeries.get(reservation.series_id).add(reservation.name);
  }
  return { nameReservations, reservationNamesBySeries };
}

function validateCompanionMemberships(rawMemberships, seriesById) {
  const memberships = rawMemberships.map(canonicalMembershipEntry);
  for (let i = 1; i < memberships.length; i += 1) {
    const prev = memberships[i - 1];
    const curr = memberships[i];
    const cmp = prev.series_id.localeCompare(curr.series_id) || prev.producer_id.localeCompare(curr.producer_id);
    if (cmp >= 0) fail('memberships must be sorted strictly by series_id, producer_id.');
  }
  const membershipProducers = new Set();
  for (const membership of memberships) {
    const owner = seriesById.get(membership.series_id);
    if (!owner) fail('membership references a series outside the document closure.');
    if (membershipProducers.has(membership.producer_id)) fail('membership producer_id must be globally unique.');
    if (owner.terrarium_id !== membership.terrarium_id || owner.recorded_label !== membership.recorded_label) fail('membership scope does not match its series.');
    membershipProducers.add(membership.producer_id);
  }
  return memberships;
}

function validateCompanionSeriesHistoryClosure(series, eventsBySeries, reservationNamesBySeries) {
  for (const item of series) {
    const events = eventsBySeries.get(item.series_id) || [];
    const requiredNames = new Set();
    if (events.length) {
      if (events[0].prior_version !== 1) fail('name event chain must begin at version 1.');
      requiredNames.add(events[0].prior_name);
      for (let index = 0; index < events.length; index += 1) {
        const event = events[index];
        if (index && (event.prior_version !== events[index - 1].new_version || event.prior_name !== events[index - 1].new_name)) fail('name event chain is not contiguous.');
        requiredNames.add(event.new_name);
      }
      const tip = events[events.length - 1];
      if (item.name !== tip.new_name || item.name_version !== tip.new_version) fail('series state does not match its name event chain.');
    } else {
      if (item.name_version !== 1) fail('series without name events must remain at version 1.');
      requiredNames.add(item.name);
    }
    const reserved = reservationNamesBySeries.get(item.series_id) || new Set();
    if (reserved.size !== requiredNames.size || [...requiredNames].some(name => !reserved.has(name))) fail('name reservations do not exactly close the series history.');
  }
}

function canonicalCompanionArchive(input) {
  validateCompanionHeader(input);
  const { series, seriesIds, seriesById } = validateCompanionSeries(input.series);
  const { nameEvents, eventsBySeries } = validateCompanionNameEvents(input.name_events, seriesIds);
  const renameRequests = validateCompanionRenameRequests(input.rename_requests, seriesIds, nameEvents);
  const { nameReservations, reservationNamesBySeries } = validateCompanionReservations(input.name_reservations, seriesById);
  const memberships = validateCompanionMemberships(input.memberships, seriesById);
  validateCompanionSeriesHistoryClosure(series, eventsBySeries, reservationNamesBySeries);

  const canonicalDocumentPayload = {
    format: 'gaia-sensor-logical-series',
    version: 1,
    generated_at: input.generated_at,
    source_schema: 9,
    series,
    name_events: nameEvents,
    rename_requests: renameRequests,
    name_reservations: nameReservations,
    memberships
  };

  const canonicalRaw = canonicalBytes(canonicalDocumentPayload);
  const expectedDocHash = sha256(canonicalRaw);
  if (input.document_sha256 !== expectedDocHash) fail('document_sha256 mismatch.');

  const completeValue = {
    ...canonicalDocumentPayload,
    document_sha256: expectedDocHash
  };
  const completeRaw = canonicalBytes(completeValue);
  if (completeRaw.length > MAX_DOCUMENT_BYTES) fail(`Document exceeds maximum size of ${MAX_DOCUMENT_BYTES} bytes.`);

  return { value: completeValue, bytes: completeRaw, sha256: expectedDocHash };
}

function parseBoundedCompanionDocument(raw, maxBytes = MAX_DOCUMENT_BYTES) {
  if (raw === null || raw === undefined) fail('Input is required.');
  let buffer;
  if (Buffer.isBuffer(raw)) {
    buffer = raw;
  } else if (typeof raw === 'string') {
    buffer = Buffer.from(raw, 'utf8');
  } else if (typeof raw === 'object') {
    const rawBytes = canonicalBytes(raw);
    if (rawBytes.length > maxBytes) {
      fail(`Document exceeds maximum size of ${maxBytes} bytes.`, 'SENSOR_LOGICAL_IMPORT_SIZE_EXCEEDED');
    }
    return canonicalCompanionArchive(raw);
  } else {
    fail('Input must be a buffer, string, or object.');
  }
  if (buffer.length > maxBytes) {
    fail(`Document exceeds maximum size of ${maxBytes} bytes.`, 'SENSOR_LOGICAL_IMPORT_SIZE_EXCEEDED');
  }
  let parsed;
  try {
    parsed = JSON.parse(buffer.toString('utf8'));
  } catch (_) {
    fail('Document is not valid JSON.', 'SENSOR_LOGICAL_IMPORT_INVALID');
  }
  const document = canonicalCompanionArchive(parsed);
  if (!buffer.equals(document.bytes)) fail('Document bytes are not canonical compact JSON.', 'SENSOR_LOGICAL_IMPORT_INVALID');
  return document;
}

module.exports = {
  MAX_SERIES_COUNT,
  MAX_NAME_RESERVATIONS_COUNT,
  MAX_MEMBERSHIPS_COUNT,
  logicalSeriesSeedWithinBounds,
  deterministicSeriesId,
  importConfirmationCode,
  normalizeSeriesId,
  canonicalLogicalReassignment,
  canonicalLogicalAssignment,
  canonicalLogicalMoveDestination,
  canonicalRenameRequest,
  canonicalCompanionArchive,
  parseBoundedCompanionDocument,
  canonicalBytes,
  sha256
};
