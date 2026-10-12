'use strict';

const crypto = require('crypto');
const canonical = require('./sensor-assignment-canonical');
const {
  normalizeSeriesId,
  canonicalBytes,
  sha256,
  parseBoundedCompanionDocument
} = require('./sensor-logical-series-canonical');
const { canonicalPurposeRequest } = require('./sensor-authority-schema-v10');

const MAX_DOCUMENT_BYTES = 1048576; // 1 MiB
const MAX_SERIES_COUNT = 4096;
const MAX_NAME_EVENTS_COUNT = 16384;
const MAX_NAME_RESERVATIONS_COUNT = 16384;
const MAX_MEMBERSHIPS_COUNT = 16384;
const MAX_RENAME_REQUESTS_COUNT = 16384;
const MAX_PURPOSE_EVENTS_COUNT = 16384;
const MAX_PURPOSE_REQUESTS_COUNT = 16384;

const EXPORTED_STATUSES = new Set(['active', 'retired', 'detached']);
const VALID_MEMBERSHIP_REASONS = new Set(['v9_seed', 'assignment', 'restore']);
const VALID_RENAME_RESULTS = new Set(['renamed', 'no_change']);
const VALID_PURPOSE_RESULTS = new Set(['updated', 'no_change']);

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

function normalizeName(value) {
  const name = validString(value, 'name');
  if (name.toLowerCase() === 'heater') fail('The heater scope is not permitted as a logical sensor name.');
  return name;
}

function normalizePurpose(value) {
  return validString(value, 'purpose');
}

function normalizeSafeInt(value, name, min = 0) {
  if (!Number.isSafeInteger(value) || Object.is(value, -0) || value < min) {
    fail(`${name} must be a safe integer >= ${min}.`);
  }
  return value;
}

function utf8Compare(a, b) {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function isValidIsoTimestamp(value) {
  if (typeof value !== 'string') return false;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return false;
  return new Date(parsed).toISOString() === value;
}

function canonicalSeriesEntryV2(input) {
  exact(input, ['series_id', 'terrarium_id', 'recorded_label', 'name', 'purpose', 'name_version', 'purpose_version', 'status', 'created_at_ms', 'entry_sha256'], 'series_entry');
  const series_id = normalizeSeriesId(input.series_id);
  const terrarium_id = normalizeTerrarium(input.terrarium_id);
  const recorded_label = normalizeRecordedLabel(input.recorded_label);
  const name = normalizeName(input.name);
  const purpose = normalizePurpose(input.purpose);
  const name_version = normalizeSafeInt(input.name_version, 'name_version', 1);
  const purpose_version = normalizeSafeInt(input.purpose_version, 'purpose_version', 1);
  if (!EXPORTED_STATUSES.has(input.status)) fail('Exported series status must be active, retired, or detached.');
  const created_at_ms = normalizeSafeInt(input.created_at_ms, 'created_at_ms');
  const canonicalPayload = {
    series_id,
    terrarium_id,
    recorded_label,
    name,
    purpose,
    name_version,
    purpose_version,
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
  const operation_id = canonical.normalizeUuid(input.operation_id);
  const series_id = normalizeSeriesId(input.series_id);
  const request_sha256 = canonical.normalizeHash(input.request_sha256, 'request_sha256');
  if (!VALID_RENAME_RESULTS.has(input.result)) fail('rename request result is invalid.');
  const name = normalizeName(input.name);
  const name_version = normalizeSafeInt(input.name_version, 'name_version', 1);
  const created_at_ms = normalizeSafeInt(input.created_at_ms, 'created_at_ms');
  const canonicalPayload = {
    operation_id,
    series_id,
    request_sha256,
    result: input.result,
    name,
    name_version,
    created_at_ms
  };
  const expectedHash = sha256(canonicalBytes(canonicalPayload));
  if (input.entry_sha256 !== expectedHash) fail('rename_request entry_sha256 mismatch.');
  return { ...canonicalPayload, entry_sha256: expectedHash };
}

function canonicalPurposeEventEntry(input) {
  exact(input, ['event_id', 'operation_id', 'series_id', 'prior_purpose', 'new_purpose', 'prior_version', 'new_version', 'request_sha256', 'created_at_ms', 'entry_sha256'], 'purpose_event');
  const event_id = canonical.normalizeId(input.event_id, 'event_id');
  const operation_id = canonical.normalizeUuid(input.operation_id);
  const series_id = normalizeSeriesId(input.series_id);
  const prior_purpose = normalizePurpose(input.prior_purpose);
  const new_purpose = normalizePurpose(input.new_purpose);
  if (prior_purpose === new_purpose) fail('purpose_event prior_purpose and new_purpose must differ.');
  const prior_version = normalizeSafeInt(input.prior_version, 'prior_version', 1);
  const new_version = normalizeSafeInt(input.new_version, 'new_version', prior_version + 1);
  if (new_version !== prior_version + 1) fail('new_version must equal prior_version + 1.');
  const request_sha256 = canonical.normalizeHash(input.request_sha256, 'request_sha256');
  const created_at_ms = normalizeSafeInt(input.created_at_ms, 'created_at_ms');
  const canonicalPayload = {
    event_id,
    operation_id,
    series_id,
    prior_purpose,
    new_purpose,
    prior_version,
    new_version,
    request_sha256,
    created_at_ms
  };
  const expectedHash = sha256(canonicalBytes(canonicalPayload));
  if (input.entry_sha256 !== expectedHash) fail('purpose_event entry_sha256 mismatch.');
  return { ...canonicalPayload, entry_sha256: expectedHash };
}

function canonicalPurposeRequestEntry(input) {
  exact(input, ['operation_id', 'series_id', 'base_purpose_version', 'purpose', 'request_sha256', 'result', 'purpose_version', 'created_at_ms', 'entry_sha256'], 'purpose_request');
  const operation_id = canonical.normalizeUuid(input.operation_id);
  const series_id = normalizeSeriesId(input.series_id);
  const base_purpose_version = normalizeSafeInt(input.base_purpose_version, 'base_purpose_version', 1);
  const purpose = normalizePurpose(input.purpose);
  const request_sha256 = canonical.normalizeHash(input.request_sha256, 'request_sha256');
  if (!VALID_PURPOSE_RESULTS.has(input.result)) fail('purpose request result is invalid.');
  const purpose_version = normalizeSafeInt(input.purpose_version, 'purpose_version', 1);
  if (input.result === 'updated' && purpose_version !== base_purpose_version + 1) {
    fail('updated purpose request purpose_version must equal base_purpose_version + 1.');
  }
  if (input.result === 'no_change' && purpose_version !== base_purpose_version) {
    fail('no_change purpose request purpose_version must equal base_purpose_version.');
  }
  const created_at_ms = normalizeSafeInt(input.created_at_ms, 'created_at_ms');

  const reconstructed = canonicalPurposeRequest({
    contract_version: 'sensor-logical-purpose-update-v1',
    operation_id,
    series_id,
    base_purpose_version,
    purpose
  }, { allowWhitespaceOnly: true });
  if (reconstructed.sha256 !== request_sha256) fail('purpose request request_sha256 mismatch.');

  const canonicalPayload = {
    operation_id,
    series_id,
    base_purpose_version,
    purpose,
    request_sha256,
    result: input.result,
    purpose_version,
    created_at_ms
  };
  const expectedHash = sha256(canonicalBytes(canonicalPayload));
  if (input.entry_sha256 !== expectedHash) fail('purpose_request entry_sha256 mismatch.');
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
  if (!VALID_MEMBERSHIP_REASONS.has(input.reason)) fail('membership reason is invalid.');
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

function validateCompanionHeaderV2(input) {
  exact(input, [
    'format',
    'version',
    'generated_at',
    'source_schema',
    'series',
    'name_events',
    'rename_requests',
    'purpose_events',
    'purpose_requests',
    'name_reservations',
    'memberships',
    'document_sha256'
  ], 'companion_archive_v2');
  if (input.format !== 'gaia-sensor-logical-series') fail('format must be gaia-sensor-logical-series.');
  if (input.version !== 2) fail('version must be 2.');
  if (!isValidIsoTimestamp(input.generated_at)) fail('generated_at must be an exact ISO timestamp in UTC millisecond format.');
  if (input.source_schema !== 10) fail('source_schema must be 10.');
  if (!Array.isArray(input.series) || input.series.length > MAX_SERIES_COUNT) fail(`series array must have <= ${MAX_SERIES_COUNT} entries.`);
  if (!Array.isArray(input.name_events) || input.name_events.length > MAX_NAME_EVENTS_COUNT) fail(`name_events array must have <= ${MAX_NAME_EVENTS_COUNT} entries.`);
  if (!Array.isArray(input.rename_requests) || input.rename_requests.length > MAX_RENAME_REQUESTS_COUNT) fail(`rename_requests array must have <= ${MAX_RENAME_REQUESTS_COUNT} entries.`);
  if (!Array.isArray(input.purpose_events) || input.purpose_events.length > MAX_PURPOSE_EVENTS_COUNT) fail(`purpose_events array must have <= ${MAX_PURPOSE_EVENTS_COUNT} entries.`);
  if (!Array.isArray(input.purpose_requests) || input.purpose_requests.length > MAX_PURPOSE_REQUESTS_COUNT) fail(`purpose_requests array must have <= ${MAX_PURPOSE_REQUESTS_COUNT} entries.`);
  if (!Array.isArray(input.name_reservations) || input.name_reservations.length > MAX_NAME_RESERVATIONS_COUNT) fail(`name_reservations array must have <= ${MAX_NAME_RESERVATIONS_COUNT} entries.`);
  if (!Array.isArray(input.memberships) || input.memberships.length > MAX_MEMBERSHIPS_COUNT) fail(`memberships array must have <= ${MAX_MEMBERSHIPS_COUNT} entries.`);
}

function validateCompanionSeriesV2(rawSeries) {
  const series = rawSeries.map(canonicalSeriesEntryV2);
  const seriesIds = new Set();
  const seriesScopes = new Set();
  for (let i = 1; i < series.length; i += 1) {
    if (utf8Compare(series[i - 1].series_id, series[i].series_id) >= 0) {
      fail('series must be sorted strictly by series_id.');
    }
  }
  for (const item of series) {
    const scope = `${item.terrarium_id}\0${item.recorded_label}`;
    if (seriesScopes.has(scope)) {
      fail('series identities and scopes must be unique.');
    }
    seriesIds.add(item.series_id);
    seriesScopes.add(scope);
  }
  const seriesById = new Map(series.map(item => [item.series_id, item]));
  return { series, seriesIds, seriesScopes, seriesById };
}

function validateCompanionNameEventsV2(rawNameEvents, seriesIds) {
  const nameEvents = rawNameEvents.map(canonicalNameEventEntry);
  for (let i = 1; i < nameEvents.length; i += 1) {
    const prev = nameEvents[i - 1];
    const curr = nameEvents[i];
    const cmp = utf8Compare(prev.series_id, curr.series_id) || (prev.new_version - curr.new_version) || utf8Compare(prev.event_id, curr.event_id);
    if (cmp >= 0) fail('name_events must be sorted strictly by series_id, new_version, event_id.');
  }
  const nameEventsBySeries = new Map();
  const eventIds = new Set();
  const eventOperationIds = new Set();
  for (const event of nameEvents) {
    if (!seriesIds.has(event.series_id)) fail('name_event references a series outside the document closure.');
    if (eventIds.has(event.event_id) || eventOperationIds.has(event.operation_id)) {
      fail('name event identifiers must be globally unique.');
    }
    eventIds.add(event.event_id);
    eventOperationIds.add(event.operation_id);
    if (!nameEventsBySeries.has(event.series_id)) nameEventsBySeries.set(event.series_id, []);
    nameEventsBySeries.get(event.series_id).push(event);
  }
  return { nameEvents, nameEventsBySeries };
}

function validateCompanionRenameRequestsV2(rawRenameRequests, seriesIds, nameEvents) {
  const renameRequests = rawRenameRequests.map(canonicalRenameRequestEntry);
  for (let index = 1; index < renameRequests.length; index += 1) {
    if (utf8Compare(renameRequests[index - 1].operation_id, renameRequests[index].operation_id) >= 0) {
      fail('rename_requests must be sorted strictly by operation_id.');
    }
  }
  for (const request of renameRequests) {
    if (!seriesIds.has(request.series_id)) fail('rename_request references a series outside the document closure.');
  }
  const nameEventByOp = new Map(nameEvents.map(item => [item.operation_id, item]));
  for (const request of renameRequests) {
    const event = nameEventByOp.get(request.operation_id);
    if (request.result === 'renamed') {
      if (!event || event.series_id !== request.series_id || event.request_sha256 !== request.request_sha256 || event.new_name !== request.name || event.new_version !== request.name_version) {
        fail('renamed request does not match its name event.');
      }
    } else {
      if (event) fail('no_change rename request cannot have a name event.');
    }
  }
  const renameRequestByOp = new Map(renameRequests.map(request => [request.operation_id, request]));
  for (const event of nameEvents) {
    const request = renameRequestByOp.get(event.operation_id);
    if (!request) {
      fail('name event does not have an exact renamed request.');
    }
  }
  return renameRequests;
}

function validateCompanionPurposeEventsV2(rawPurposeEvents, seriesIds) {
  const purposeEvents = rawPurposeEvents.map(canonicalPurposeEventEntry);
  for (let i = 1; i < purposeEvents.length; i += 1) {
    const prev = purposeEvents[i - 1];
    const curr = purposeEvents[i];
    const cmp = utf8Compare(prev.series_id, curr.series_id) || (prev.new_version - curr.new_version) || utf8Compare(prev.event_id, curr.event_id);
    if (cmp >= 0) fail('purpose_events must be sorted strictly by series_id, new_version, event_id.');
  }
  const purposeEventsBySeries = new Map();
  const eventIds = new Set();
  const eventOperationIds = new Set();
  for (const event of purposeEvents) {
    if (!seriesIds.has(event.series_id)) fail('purpose_event references a series outside the document closure.');
    if (eventIds.has(event.event_id) || eventOperationIds.has(event.operation_id)) {
      fail('purpose event identifiers must be globally unique.');
    }
    eventIds.add(event.event_id);
    eventOperationIds.add(event.operation_id);
    if (!purposeEventsBySeries.has(event.series_id)) purposeEventsBySeries.set(event.series_id, []);
    purposeEventsBySeries.get(event.series_id).push(event);
  }
  return { purposeEvents, purposeEventsBySeries };
}

function validateCompanionPurposeRequestsV2(rawPurposeRequests, seriesIds, purposeEvents) {
  const purposeRequests = rawPurposeRequests.map(canonicalPurposeRequestEntry);
  for (let index = 1; index < purposeRequests.length; index += 1) {
    if (utf8Compare(purposeRequests[index - 1].operation_id, purposeRequests[index].operation_id) >= 0) {
      fail('purpose_requests must be sorted strictly by operation_id.');
    }
  }
  for (const request of purposeRequests) {
    if (!seriesIds.has(request.series_id)) fail('purpose_request references a series outside the document closure.');
  }
  const purposeEventByOp = new Map(purposeEvents.map(item => [item.operation_id, item]));
  for (const request of purposeRequests) {
    const event = purposeEventByOp.get(request.operation_id);
    if (request.result === 'updated') {
      if (!event ||
          event.series_id !== request.series_id ||
          event.request_sha256 !== request.request_sha256 ||
          event.new_purpose !== request.purpose ||
          event.prior_version !== request.base_purpose_version ||
          event.new_version !== request.purpose_version ||
          event.created_at_ms !== request.created_at_ms) {
        fail('updated purpose request does not match its purpose event.');
      }
    } else {
      if (event) fail('no_change purpose request cannot have a purpose event.');
    }
  }
  const purposeRequestByOp = new Map(purposeRequests.map(request => [request.operation_id, request]));
  for (const event of purposeEvents) {
    const request = purposeRequestByOp.get(event.operation_id);
    if (!request) {
      fail('purpose event does not have an exact updated request.');
    }
  }
  return purposeRequests;
}

function validateCompanionPurposeHistoryClosure(series, seriesById, purposeEventsBySeries, purposeRequests) {
  for (const item of series) {
    const events = purposeEventsBySeries.get(item.series_id) || [];
    if (events.length) {
      if (events[0].prior_version !== 1) fail('purpose event chain must begin at version 1.');
      for (let index = 0; index < events.length; index += 1) {
        const event = events[index];
        if (index && (event.prior_version !== events[index - 1].new_version || event.prior_purpose !== events[index - 1].new_purpose)) {
          fail('purpose event chain is not contiguous.');
        }
      }
      const tip = events[events.length - 1];
      if (item.purpose !== tip.new_purpose || item.purpose_version !== tip.new_version) {
        fail('series state does not match its purpose event chain.');
      }
    } else {
      if (item.purpose_version !== 1) fail('series without purpose events must remain at version 1.');
    }
  }

  for (const request of purposeRequests) {
    if (request.result === 'no_change') {
      const item = seriesById.get(request.series_id);
      const events = purposeEventsBySeries.get(request.series_id) || [];
      if (request.base_purpose_version > item.purpose_version) {
        fail('no_change purpose request base_purpose_version exceeds current series purpose version.');
      }
      let historicalPurpose;
      if (request.base_purpose_version === 1) {
        historicalPurpose = events.length > 0 ? events[0].prior_purpose : item.purpose;
      } else {
        const matching = events.find(e => e.new_version === request.base_purpose_version);
        historicalPurpose = matching.new_purpose;
      }
      if (request.purpose !== historicalPurpose) {
        fail('no_change purpose request purpose does not match historical purpose at base_purpose_version.');
      }
    }
  }
}

function validateCompanionReservationsV2(rawReservations, seriesById) {
  const nameReservations = rawReservations.map(canonicalNameReservationEntry);
  for (let i = 1; i < nameReservations.length; i += 1) {
    const prev = nameReservations[i - 1];
    const curr = nameReservations[i];
    const cmp = utf8Compare(prev.terrarium_id, curr.terrarium_id) || utf8Compare(prev.name, curr.name);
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

function validateCompanionMembershipsV2(rawMemberships, seriesById) {
  const memberships = rawMemberships.map(canonicalMembershipEntry);
  for (let i = 1; i < memberships.length; i += 1) {
    const prev = memberships[i - 1];
    const curr = memberships[i];
    const cmp = utf8Compare(prev.series_id, curr.series_id) || utf8Compare(prev.producer_id, curr.producer_id);
    if (cmp >= 0) fail('memberships must be sorted strictly by series_id, producer_id.');
  }
  const membershipProducers = new Set();
  for (const membership of memberships) {
    const owner = seriesById.get(membership.series_id);
    if (!owner) fail('membership references a series outside the document closure.');
    if (membershipProducers.has(membership.producer_id)) fail('membership producer_id must be globally unique.');
    if (owner.terrarium_id !== membership.terrarium_id || owner.recorded_label !== membership.recorded_label) {
      fail('membership scope does not match its series.');
    }
    membershipProducers.add(membership.producer_id);
  }
  return memberships;
}

function validateCompanionNameHistoryClosure(series, nameEventsBySeries, reservationNamesBySeries) {
  for (const item of series) {
    const events = nameEventsBySeries.get(item.series_id) || [];
    const requiredNames = new Set();
    if (events.length) {
      if (events[0].prior_version !== 1) fail('name event chain must begin at version 1.');
      requiredNames.add(events[0].prior_name);
      for (let index = 0; index < events.length; index += 1) {
        const event = events[index];
        if (index && (event.prior_version !== events[index - 1].new_version || event.prior_name !== events[index - 1].new_name)) {
          fail('name event chain is not contiguous.');
        }
        requiredNames.add(event.new_name);
      }
      const tip = events[events.length - 1];
      if (item.name !== tip.new_name || item.name_version !== tip.new_version) {
        fail('series state does not match its name event chain.');
      }
    } else {
      if (item.name_version !== 1) fail('series without name events must remain at version 1.');
      requiredNames.add(item.name);
    }
    const reserved = reservationNamesBySeries.get(item.series_id) || new Set();
    if (reserved.size !== requiredNames.size || [...requiredNames].some(name => !reserved.has(name))) {
      fail('name reservations do not exactly close the series history.');
    }
  }
}

function canonicalCompanionArchiveV2(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('Invalid companion archive input.');
  validateCompanionHeaderV2(input);
  const { series, seriesIds, seriesById } = validateCompanionSeriesV2(input.series);
  const { nameEvents, nameEventsBySeries } = validateCompanionNameEventsV2(input.name_events, seriesIds);
  const renameRequests = validateCompanionRenameRequestsV2(input.rename_requests, seriesIds, nameEvents);
  const { purposeEvents, purposeEventsBySeries } = validateCompanionPurposeEventsV2(input.purpose_events, seriesIds);
  const purposeRequests = validateCompanionPurposeRequestsV2(input.purpose_requests, seriesIds, purposeEvents);
  validateCompanionPurposeHistoryClosure(series, seriesById, purposeEventsBySeries, purposeRequests);
  const { nameReservations, reservationNamesBySeries } = validateCompanionReservationsV2(input.name_reservations, seriesById);
  const memberships = validateCompanionMembershipsV2(input.memberships, seriesById);
  validateCompanionNameHistoryClosure(series, nameEventsBySeries, reservationNamesBySeries);

  const canonicalDocumentPayload = {
    format: 'gaia-sensor-logical-series',
    version: 2,
    generated_at: input.generated_at,
    source_schema: 10,
    series,
    name_events: nameEvents,
    rename_requests: renameRequests,
    purpose_events: purposeEvents,
    purpose_requests: purposeRequests,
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
  if (completeRaw.length > MAX_DOCUMENT_BYTES) {
    fail(`Document exceeds maximum size of ${MAX_DOCUMENT_BYTES} bytes.`, 'SENSOR_LOGICAL_IMPORT_SIZE_EXCEEDED');
  }

  return { value: completeValue, bytes: completeRaw, sha256: expectedDocHash };
}

function importOperationId(documentSha256) {
  if (typeof documentSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(documentSha256)) {
    fail('document_sha256 must be lowercase SHA-256.');
  }
  const raw = Buffer.concat([
    Buffer.from('sensor-logical-series-import-operation-v2\0', 'utf8'),
    Buffer.from(documentSha256, 'ascii')
  ]);
  const digest = crypto.createHash('sha256').update(raw).digest();
  const bytes = Buffer.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function importConfirmationCodeV2(documentSha256) {
  if (typeof documentSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(documentSha256)) {
    fail('document_sha256 must be lowercase SHA-256.');
  }
  const raw = Buffer.concat([
    Buffer.from('sensor-logical-series-import-confirm-v2\0', 'utf8'),
    Buffer.from(documentSha256, 'ascii')
  ]);
  return sha256(raw).slice(0, 12);
}

function canonicalImportRecoveryMetadata(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('Invalid recovery metadata input.');
  exact(input, ['contract_version', 'operation_id', 'document_sha256', 'archive_version'], 'recovery_metadata');
  if (input.contract_version !== 'sensor-logical-series-companion-import-coordinator-v1') {
    fail('contract_version must be sensor-logical-series-companion-import-coordinator-v1.');
  }
  if (typeof input.document_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(input.document_sha256)) {
    fail('document_sha256 must be lowercase SHA-256.');
  }
  if (!Number.isSafeInteger(input.archive_version) || Object.is(input.archive_version, -0) || (input.archive_version !== 1 && input.archive_version !== 2)) {
    fail('archive_version must be 1 or 2.');
  }
  const expectedOpId = importOperationId(input.document_sha256);
  if (input.operation_id !== expectedOpId) {
    fail('operation_id does not match deterministic document import operation.');
  }
  const value = {
    contract_version: 'sensor-logical-series-companion-import-coordinator-v1',
    operation_id: expectedOpId,
    document_sha256: input.document_sha256,
    archive_version: input.archive_version
  };
  const raw = canonicalBytes(value);
  return { value, bytes: raw, sha256: sha256(raw) };
}

function parseBoundedCompanionDocumentV10(raw, maxBytes = MAX_DOCUMENT_BYTES) {
  if (raw === null || raw === undefined) {
    fail('Input is required.', 'SENSOR_LOGICAL_IMPORT_INVALID');
  }
  let buffer = null;
  if (Buffer.isBuffer(raw)) {
    buffer = raw;
  } else if (typeof raw === 'string') {
    buffer = Buffer.from(raw, 'utf8');
  } else if (typeof raw !== 'object') {
    fail('Input must be a buffer, string, or object.', 'SENSOR_LOGICAL_IMPORT_INVALID');
  }

  if (buffer) {
    if (buffer.length > maxBytes) {
      fail(`Document exceeds maximum size of ${maxBytes} bytes.`, 'SENSOR_LOGICAL_IMPORT_SIZE_EXCEEDED');
    }
    let parsed;
    try {
      parsed = JSON.parse(buffer.toString('utf8'));
    } catch (_) {
      fail('Document is not valid JSON.', 'SENSOR_LOGICAL_IMPORT_INVALID');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      fail('Document must be a JSON object.', 'SENSOR_LOGICAL_IMPORT_INVALID');
    }
    if (parsed.format !== 'gaia-sensor-logical-series') {
      fail('format must be gaia-sensor-logical-series.', 'SENSOR_LOGICAL_IMPORT_INVALID');
    }
    if (parsed.version === 1) {
      try {
        return parseBoundedCompanionDocument(buffer, maxBytes);
      } catch (err) {
        fail(err.message, 'SENSOR_LOGICAL_IMPORT_INVALID');
      }
    }
    if (parsed.version === 2) {
      let document;
      try {
        document = canonicalCompanionArchiveV2(parsed);
      } catch (err) {
        fail(err.message, 'SENSOR_LOGICAL_IMPORT_INVALID');
      }
      if (!buffer.equals(document.bytes)) {
        fail('Document bytes are not canonical compact JSON.', 'SENSOR_LOGICAL_IMPORT_INVALID');
      }
      return document;
    }
    fail(`Unsupported companion archive version: ${parsed.version}.`, 'SENSOR_LOGICAL_IMPORT_UNSUPPORTED_VERSION');
  }

  if (raw.format !== 'gaia-sensor-logical-series') {
    fail('format must be gaia-sensor-logical-series.', 'SENSOR_LOGICAL_IMPORT_INVALID');
  }
  if (raw.version === 1) {
    try {
      return parseBoundedCompanionDocument(raw, maxBytes);
    } catch (err) {
      if (err.code === 'SENSOR_LOGICAL_IMPORT_SIZE_EXCEEDED') throw err;
      fail(err.message, 'SENSOR_LOGICAL_IMPORT_INVALID');
    }
  }
  if (raw.version === 2) {
    const rawBytes = canonicalBytes(raw);
    if (rawBytes.length > maxBytes) {
      fail(`Document exceeds maximum size of ${maxBytes} bytes.`, 'SENSOR_LOGICAL_IMPORT_SIZE_EXCEEDED');
    }
    try {
      return canonicalCompanionArchiveV2(raw);
    } catch (err) {
      fail(err.message, 'SENSOR_LOGICAL_IMPORT_INVALID');
    }
  }
  fail(`Unsupported companion archive version: ${raw.version}.`, 'SENSOR_LOGICAL_IMPORT_UNSUPPORTED_VERSION');
}

module.exports = {
  MAX_DOCUMENT_BYTES,
  MAX_SERIES_COUNT,
  MAX_NAME_EVENTS_COUNT,
  MAX_RENAME_REQUESTS_COUNT,
  MAX_PURPOSE_EVENTS_COUNT,
  MAX_PURPOSE_REQUESTS_COUNT,
  MAX_NAME_RESERVATIONS_COUNT,
  MAX_MEMBERSHIPS_COUNT,
  canonicalCompanionArchiveV2,
  parseBoundedCompanionDocumentV10,
  importOperationId,
  importConfirmationCodeV2,
  canonicalImportRecoveryMetadata,
  canonicalSeriesEntryV2,
  canonicalPurposeEventEntry,
  canonicalPurposeRequestEntry,
  canonicalNameEventEntry,
  canonicalRenameRequestEntry,
  canonicalNameReservationEntry,
  canonicalMembershipEntry,
  canonicalBytes,
  sha256,
  normalizeSeriesId,
  canonicalPurposeRequest
};
