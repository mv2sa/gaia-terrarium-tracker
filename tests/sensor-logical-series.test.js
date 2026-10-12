'use strict';

const Database = require('better-sqlite3');
const { v7Database } = require('./helpers/sensor-authority-v8-fixture');
const { migrateV7ToV8 } = require('../lib/sensor-authority-schema-v8');
const { migrateV8ToV9 } = require('../lib/sensor-authority-schema-v9');
const logicalCanonical = require('../lib/sensor-logical-series-canonical');
const { createSensorLogicalProjectionResolver } = require('../lib/sensor-logical-series-projection');

function v9Database() {
  const db = v7Database();
  migrateV7ToV8(db);
  migrateV8ToV9(db);
  return db;
}

function buildArchive({ series = [], name_events = [], rename_requests = [], name_reservations = [], memberships = [] } = {}) {
  const eventsBySeries = new Map();
  for (const event of name_events) {
    if (!eventsBySeries.has(event.series_id)) eventsBySeries.set(event.series_id, []);
    eventsBySeries.get(event.series_id).push(event);
  }
  const closedReservations = [...name_reservations];
  for (const item of series) {
    const required = new Set(); const events = eventsBySeries.get(item.series_id) || [];
    if (events.length) { required.add(events[0].prior_name); for (const event of events) required.add(event.new_name); }
    else required.add(item.name);
    for (const name of required) if (!closedReservations.some(res => res.terrarium_id === item.terrarium_id && res.name === name && res.series_id === item.series_id)) closedReservations.push({ terrarium_id: item.terrarium_id, name, series_id: item.series_id, reserved_at_ms: item.created_at_ms });
  }
  closedReservations.sort((a, b) => a.terrarium_id.localeCompare(b.terrarium_id) || a.name.localeCompare(b.name));
  const preparedSeries = series.map(s => {
    const p = { ...s };
    delete p.entry_sha256;
    return { ...p, entry_sha256: logicalCanonical.sha256(logicalCanonical.canonicalBytes(p)) };
  });
  const preparedEvents = name_events.map(e => {
    const p = { ...e };
    delete p.entry_sha256;
    return { ...p, entry_sha256: logicalCanonical.sha256(logicalCanonical.canonicalBytes(p)) };
  });
  const requestInputs = [...rename_requests];
  for (const event of name_events) if (!requestInputs.some(request => request.operation_id === event.operation_id)) requestInputs.push({
    operation_id: event.operation_id, series_id: event.series_id, request_sha256: event.request_sha256,
    result: 'renamed', name: event.new_name, name_version: event.new_version, created_at_ms: event.created_at_ms
  });
  const preparedRenameRequests = requestInputs.map(request => {
    const payload = { ...request }; delete payload.entry_sha256;
    return { ...payload, entry_sha256: logicalCanonical.sha256(logicalCanonical.canonicalBytes(payload)) };
  }).sort((a, b) => a.operation_id.localeCompare(b.operation_id));
  const preparedRes = closedReservations.map(r => {
    const p = { ...r };
    delete p.entry_sha256;
    return { ...p, entry_sha256: logicalCanonical.sha256(logicalCanonical.canonicalBytes(p)) };
  });
  const preparedMem = memberships.map(m => {
    const p = { ...m };
    delete p.entry_sha256;
    return { ...p, entry_sha256: logicalCanonical.sha256(logicalCanonical.canonicalBytes(p)) };
  });
  const docPayload = {
    format: 'gaia-sensor-logical-series',
    version: 1,
    generated_at: new Date(100).toISOString(),
    source_schema: 9,
    series: preparedSeries,
    name_events: preparedEvents,
    rename_requests: preparedRenameRequests,
    name_reservations: preparedRes,
    memberships: preparedMem
  };
  const docSha = logicalCanonical.sha256(logicalCanonical.canonicalBytes(docPayload));
  return { ...docPayload, document_sha256: docSha };
}

describe('Logical series canonical validations', () => {
  test('string validation enforces code points, trimmed strings, and rejects control chars / heater as name', () => {
    const valid = logicalCanonical.canonicalRenameRequest({
      operation_id: '11111111-1111-4111-8111-111111111111',
      series_id: 'series-11111111-1111-4111-8111-111111111111',
      base_name_version: 1,
      name: 'Warm Side'
    });
    expect(valid.value.name).toBe('Warm Side');

    const check = name => logicalCanonical.canonicalRenameRequest({
      operation_id: '11111111-1111-4111-8111-111111111111',
      series_id: 'series-11111111-1111-4111-8111-111111111111',
      base_name_version: 1,
      name
    });

    expect(() => check('  Warm Side  ')).toThrow(/trimmed/);
    expect(() => check('heater')).toThrow(/heater/);
    expect(() => check('Heater')).toThrow(/heater/);
    expect(() => check('')).toThrow(/1-64/);
    expect(() => check('a'.repeat(65))).toThrow(/1-64/);
    expect(() => check('Bad\x00Char')).toThrow(/forbidden control/);
  });

  test('deterministic series ID is exact SHA-256 of namespace, terrarium, and label', () => {
    const id1 = logicalCanonical.deterministicSeriesId('terra', 'temp');
    const id2 = logicalCanonical.deterministicSeriesId('terra', 'temp');
    expect(id1).toBe(id2);
    expect(id1).toMatch(/^[0-9a-f]{64}$/);
    expect(id1).not.toBe(logicalCanonical.deterministicSeriesId('terra', 'humidity'));
  });

  test('legacy series ID has legacy- prefix and deterministic SHA-256', () => {
    const { legacySeriesId } = require('../lib/sensor-series-adapters');
    const legId = legacySeriesId('terra', 'temp');
    expect(legId.startsWith('legacy-')).toBe(true);
    expect(legId.length).toBe(7 + 64);
  });

  test('import confirmation code is 12 hex chars', () => {
    const hash = 'a'.repeat(64);
    const code = logicalCanonical.importConfirmationCode(hash);
    expect(code).toMatch(/^[0-9a-f]{12}$/);
    expect(code).toBe(logicalCanonical.importConfirmationCode(hash));
  });

  test('rejects unpaired surrogates, allows surrogate pairs, and enforces sort order + bounded parser types', () => {
    const check = name => logicalCanonical.canonicalRenameRequest({
      operation_id: '11111111-1111-4111-8111-111111111111',
      series_id: 'series-11111111-1111-4111-8111-111111111111',
      base_name_version: 1,
      name
    });

    // Unpaired high surrogate (dangling) and lone low surrogate are rejected
    expect(() => check('Bad\uD800')).toThrow(/unpaired surrogate/);
    expect(() => check('\uDC00Bad')).toThrow(/unpaired surrogate/);
    // A valid surrogate pair is accepted and canonicalized
    const paired = check('Warm\uD83D\uDE00Side');
    expect(paired.value.name).toBe('Warm\uD83D\uDE00Side');
    expect(logicalCanonical.canonicalBytes(paired.value)).toEqual(
      Buffer.from(JSON.stringify(paired.value), 'utf8')
    );

    // canonicalBytes rejects unpaired surrogates at the JSON layer
    expect(() => logicalCanonical.canonicalBytes({ name: 'bad\uD800' })).toThrow(/Unpaired surrogate/);

    // Sorting errors for reservations and memberships
    const r1 = { terrarium_id: 'terra', name: 'z', series_id: 'series-11111111-1111-4111-8111-111111111111', reserved_at_ms: 100 };
    const r2 = { terrarium_id: 'terra', name: 'a', series_id: 'series-22222222-2222-4222-8222-222222222222', reserved_at_ms: 100 };
    const s1 = { series_id: r1.series_id, terrarium_id: 'terra', recorded_label: 'one', name: 'z', purpose: 'one', name_version: 1, status: 'detached', created_at_ms: 100 };
    const s2 = { series_id: r2.series_id, terrarium_id: 'terra', recorded_label: 'two', name: 'a', purpose: 'two', name_version: 1, status: 'detached', created_at_ms: 100 };
    const unsortedReservations = buildArchive({ series: [s1, s2].sort((a, b) => a.series_id.localeCompare(b.series_id)), name_reservations: [r1, r2] });
    unsortedReservations.name_reservations.reverse();
    const unsortedPayload = { ...unsortedReservations }; delete unsortedPayload.document_sha256;
    unsortedReservations.document_sha256 = logicalCanonical.sha256(logicalCanonical.canonicalBytes(unsortedPayload));
    expect(() => logicalCanonical.canonicalCompanionArchive(unsortedReservations)).toThrow(/name_reservations must be sorted/);

    const m1 = { series_id: 'series-22222222-2222-4222-8222-222222222222', producer_id: 'p-1', terrarium_id: 'terra', recorded_label: 'l', reason: 'restore', linked_at_ms: 100 };
    const m2 = { series_id: 'series-11111111-1111-4111-8111-111111111111', producer_id: 'p-2', terrarium_id: 'terra', recorded_label: 'l', reason: 'restore', linked_at_ms: 100 };
    expect(() => logicalCanonical.canonicalCompanionArchive(buildArchive({ memberships: [m1, m2] }))).toThrow(/memberships must be sorted/);

    // parseBoundedCompanionDocument handles string input and rejects wrong types / oversized objects
    const strDoc = buildArchive({});
    const parsed = logicalCanonical.parseBoundedCompanionDocument(JSON.stringify(strDoc));
    expect(parsed.sha256).toBe(strDoc.document_sha256);
    expect(() => logicalCanonical.parseBoundedCompanionDocument(42)).toThrow(/buffer, string, or object/);
    expect(() => logicalCanonical.parseBoundedCompanionDocument(strDoc, 10)).toThrow(/maximum size/);
  });

  test('canonical entry validators reject invalid fields', () => {
    const sid = 'series-11111111-1111-4111-8111-111111111111';
    const series = () => ({ series_id: sid, terrarium_id: 'terra', recorded_label: 'temp', name: 'Temp', purpose: 'P', name_version: 1, status: 'active', created_at_ms: 100 });
    const goodEvent = () => ({ event_id: 'evt-1', operation_id: '11111111-1111-4111-8111-111111111111', series_id: sid, prior_name: 'Temp', new_name: 'New', prior_version: 1, new_version: 2, request_sha256: 'a'.repeat(64), created_at_ms: 100 });
    const goodRes = () => ({ terrarium_id: 'terra', name: 'Temp', series_id: sid, reserved_at_ms: 100 });
    const goodMem = () => ({ series_id: sid, producer_id: 'p-1', terrarium_id: 'terra', recorded_label: 'temp', reason: 'restore', linked_at_ms: 100 });
    const arch = (s, e = [], r = [], m = []) => logicalCanonical.canonicalCompanionArchive(buildArchive({ series: s, name_events: e, name_reservations: r, memberships: m }));

    // Series entry failures
    expect(() => arch([{ ...series(), series_id: 'bad' }])).toThrow(/series_id/);
    expect(() => arch([{ ...series(), terrarium_id: 'Bad Terr' }])).toThrow(/terrarium|slug/);
    expect(() => arch([{ ...series(), name_version: 0 }])).toThrow(/name_version/);
    expect(() => arch([{ ...series(), status: 'bogus' }])).toThrow(/status/);
    expect(() => arch([{ ...series(), created_at_ms: -1 }])).toThrow(/created_at_ms/);

    // Name event failures
    expect(() => arch([], [{ ...goodEvent(), event_id: 'bad event!' }])).toThrow(/event_id/);
    expect(() => arch([], [{ ...goodEvent(), operation_id: 'not-a-uuid' }])).toThrow(/operation_id/);
    expect(() => arch([], [{ ...goodEvent(), new_version: 1 }])).toThrow(/new_version/);
    expect(() => arch([], [{ ...goodEvent(), request_sha256: 'ZZZ' }])).toThrow(/request_sha256/);

    // Name reservation failures
    expect(() => arch([], [], [{ ...goodRes(), name: '  spaced  ' }])).toThrow(/trimmed/);
    expect(() => arch([], [], [{ ...goodRes(), reserved_at_ms: -1 }])).toThrow(/reserved_at_ms/);

    // Membership failures
    expect(() => arch([], [], [], [{ ...goodMem(), reason: 'bogus' }])).toThrow(/reason/);
    expect(() => arch([], [], [], [{ ...goodMem(), producer_id: 'bad producer!' }])).toThrow(/producer_id/);
  });
});

describe('Logical projection resolver', () => {
  test('resolves known producer / scope as resolved and fails closed on unknown', () => {
    const db = v9Database();
    const resolver = createSensorLogicalProjectionResolver({ database: db });

    const resolved = resolver.resolveDescriptor({ producerId: 'producer-a', terrariumId: 'terra', recordedLabel: 'temp' });
    expect(resolved.metadata_status).toBe('resolved');
    expect(resolved.name).toBe('temp');
    expect(resolved.purpose).toBe('temp');
    expect(resolved.series_id).toBe(logicalCanonical.deterministicSeriesId('terra', 'temp'));

    expect(() => resolver.resolveDescriptor({ terrariumId: 'terra', recordedLabel: 'unknown-scope' })).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_UNRESOLVED' })
    );

    // Fail-closed when unknown producerId is provided
    expect(() => resolver.resolveDescriptor({ producerId: 'unknown-prod', terrariumId: 'terra', recordedLabel: 'temp' })).toThrow(
      expect.objectContaining({ code: 'SENSOR_LOGICAL_SERIES_UNRESOLVED' })
    );

    db.close();
  });

  test('canonical validation exhaustive edge coverage', () => {
    const sid = 'series-11111111-1111-4111-8111-111111111111';
    const sid2 = 'series-22222222-2222-4222-8222-222222222222';
    const baseSeries = (overrides = {}) => ({
      series_id: sid,
      terrarium_id: 'terra',
      recorded_label: 'temp',
      name: 'Temp',
      purpose: 'temp',
      name_version: 1,
      status: 'active',
      created_at_ms: 100,
      ...overrides
    });

    // 1. validString and normalizeSeriesId type checks & C1 controls
    expect(() => logicalCanonical.canonicalRenameRequest({ operation_id: '11111111-1111-4111-8111-111111111111', series_id: 12345, base_name_version: 1, name: 'Valid' })).toThrow(/series_id must be a string/);
    expect(() => logicalCanonical.canonicalRenameRequest({ operation_id: '11111111-1111-4111-8111-111111111111', series_id: sid, base_name_version: 1, name: 12345 })).toThrow(/name must be a string/);
    expect(() => logicalCanonical.canonicalRenameRequest({ operation_id: '11111111-1111-4111-8111-111111111111', series_id: sid, base_name_version: 1, name: 'C1-\x85-Char' })).toThrow(/forbidden control/);
    expect(() => logicalCanonical.canonicalRenameRequest({ operation_id: '11111111-1111-4111-8111-111111111111', series_id: sid, base_name_version: 1, name: 'C1-\x9f-Char' })).toThrow(/forbidden control/);

    // 2. canonicalBytes serialization types and escapes
    expect(logicalCanonical.canonicalBytes(null).toString()).toBe('null');
    expect(logicalCanonical.canonicalBytes(true).toString()).toBe('true');
    expect(logicalCanonical.canonicalBytes(false).toString()).toBe('false');
    expect(logicalCanonical.canonicalBytes(42).toString()).toBe('42');
    expect(() => logicalCanonical.canonicalBytes(-0)).toThrow(/safe integers/);
    expect(() => logicalCanonical.canonicalBytes(1.5)).toThrow(/safe integers/);
    expect(() => logicalCanonical.canonicalBytes(NaN)).toThrow(/safe integers/);

    const escapeTest = { val: 'quote: " backslash: \\ b: \b t: \t n: \n f: \f r: \r ctrl: \x01' };
    const encoded = logicalCanonical.canonicalBytes(escapeTest);
    expect(JSON.parse(encoded.toString('utf8'))).toEqual(escapeTest);

    // 3. parseBoundedCompanionDocument input checks
    expect(() => logicalCanonical.parseBoundedCompanionDocument(null)).toThrow(/Input is required/);
    expect(() => logicalCanonical.parseBoundedCompanionDocument(undefined)).toThrow(/Input is required/);
    expect(() => logicalCanonical.parseBoundedCompanionDocument('not json {')).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_INVALID' }));
    // Non-canonical JSON with extra spaces
    const validArchive = buildArchive({ series: [baseSeries()] });
    const prettyJson = JSON.stringify(validArchive, null, 2);
    expect(() => logicalCanonical.parseBoundedCompanionDocument(prettyJson)).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_INVALID' }));

    // 4. Entry sha256 mismatches
    const goodArchive = buildArchive({ series: [baseSeries()] });

    // series entry_sha256 mismatch
    const badSeriesHash = { ...goodArchive, series: [{ ...goodArchive.series[0], entry_sha256: '0'.repeat(64) }] };
    expect(() => logicalCanonical.canonicalCompanionArchive(badSeriesHash)).toThrow(/series entry_sha256 mismatch/);

    // name_event entry_sha256 mismatch and version jump
    const evt = {
      event_id: 'evt-1',
      operation_id: '11111111-1111-4111-8111-111111111111',
      series_id: sid,
      prior_name: 'Temp',
      new_name: 'New Temp',
      prior_version: 1,
      new_version: 2,
      request_sha256: 'a'.repeat(64),
      created_at_ms: 100
    };
    const sWithEvt = baseSeries({ name: 'New Temp', name_version: 2 });
    const archWithEvt = buildArchive({ series: [sWithEvt], name_events: [evt] });

    const badEvtHash = { ...archWithEvt, name_events: [{ ...archWithEvt.name_events[0], entry_sha256: '0'.repeat(64) }] };
    expect(() => logicalCanonical.canonicalCompanionArchive(badEvtHash)).toThrow(/name_event entry_sha256 mismatch/);

    const badEvtVersion = { ...archWithEvt, name_events: [{ ...archWithEvt.name_events[0], new_version: 3 }] };
    expect(() => logicalCanonical.canonicalCompanionArchive(badEvtVersion)).toThrow(/new_version must equal prior_version \+ 1/);

    // rename_request result invalid & entry_sha256 mismatch
    const req = {
      operation_id: '11111111-1111-4111-8111-111111111111',
      series_id: sid,
      request_sha256: 'a'.repeat(64),
      result: 'renamed',
      name: 'New Temp',
      name_version: 2,
      created_at_ms: 100
    };
    const archWithReq = buildArchive({ series: [sWithEvt], name_events: [evt], rename_requests: [req] });

    const badReqHash = { ...archWithReq, rename_requests: [{ ...archWithReq.rename_requests[0], entry_sha256: '0'.repeat(64) }] };
    expect(() => logicalCanonical.canonicalCompanionArchive(badReqHash)).toThrow(/rename_request entry_sha256 mismatch/);

    const badReqResult = { ...archWithReq, rename_requests: [{ ...archWithReq.rename_requests[0], result: 'invalid_result' }] };
    expect(() => logicalCanonical.canonicalCompanionArchive(badReqResult)).toThrow(/rename request result is invalid/);

    // name_reservation entry_sha256 mismatch
    const badResHash = { ...goodArchive, name_reservations: [{ ...goodArchive.name_reservations[0], entry_sha256: '0'.repeat(64) }] };
    expect(() => logicalCanonical.canonicalCompanionArchive(badResHash)).toThrow(/name_reservation entry_sha256 mismatch/);

    // membership entry_sha256 mismatch
    const mem = { series_id: sid, producer_id: 'p-1', terrarium_id: 'terra', recorded_label: 'temp', reason: 'restore', linked_at_ms: 100 };
    const archWithMem = buildArchive({ series: [baseSeries()], memberships: [mem] });
    const badMemHash = { ...archWithMem, memberships: [{ ...archWithMem.memberships[0], entry_sha256: '0'.repeat(64) }] };
    expect(() => logicalCanonical.canonicalCompanionArchive(badMemHash)).toThrow(/membership entry_sha256 mismatch/);

    // 5. Array type & count limits
    expect(() => logicalCanonical.canonicalCompanionArchive({ ...goodArchive, name_events: 'not an array' })).toThrow(/name_events array must have/);
    expect(() => logicalCanonical.canonicalCompanionArchive({ ...goodArchive, rename_requests: 'not an array' })).toThrow(/rename_requests array must have/);
    expect(() => logicalCanonical.canonicalCompanionArchive({ ...goodArchive, name_reservations: 'not an array' })).toThrow(/name_reservations array must have/);
    expect(() => logicalCanonical.canonicalCompanionArchive({ ...goodArchive, memberships: 'not an array' })).toThrow(/memberships array must have/);

    // 6. Series uniqueness: duplicate scope with distinct series_id
    const dupScope = buildArchive({ series: [baseSeries({ series_id: sid }), baseSeries({ series_id: sid2, recorded_label: 'temp' })] });
    expect(() => logicalCanonical.canonicalCompanionArchive(dupScope)).toThrow(/series identities and scopes must be unique/);

    // 7. Name events validation: unknown series, duplicate id, sort order
    const evtUnknownSeries = { ...evt, series_id: sid2 };
    expect(() => logicalCanonical.canonicalCompanionArchive(buildArchive({ series: [baseSeries()], name_events: [evtUnknownSeries] }))).toThrow(/outside the document closure/);

    const evt2 = { ...evt, event_id: 'evt-2', operation_id: '22222222-2222-4222-8222-222222222222', prior_name: 'New Temp', new_name: 'Final Temp', prior_version: 2, new_version: 3 };
    const sWith2Evts = baseSeries({ name: 'Final Temp', name_version: 3 });
    const dupEvtId = buildArchive({ series: [sWith2Evts], name_events: [evt, { ...evt2, event_id: 'evt-1' }] });
    expect(() => logicalCanonical.canonicalCompanionArchive(dupEvtId)).toThrow(/globally unique/);

    const dupOpId = buildArchive({ series: [sWith2Evts], name_events: [evt, { ...evt2, operation_id: evt.operation_id }] });
    expect(() => logicalCanonical.canonicalCompanionArchive(dupOpId)).toThrow(/globally unique/);

    // Name event sort order violation
    const unsortedEvts = buildArchive({ series: [sWith2Evts], name_events: [evt, evt2] });
    unsortedEvts.name_events.reverse();
    expect(() => logicalCanonical.canonicalCompanionArchive(unsortedEvts)).toThrow(/name_events must be sorted strictly/);

    // 8. Rename requests validation: unknown series, unsorted, mismatched event, no_change with event
    const reqUnknown = { ...req, series_id: sid2 };
    expect(() => logicalCanonical.canonicalCompanionArchive(buildArchive({ series: [sWithEvt], name_events: [evt], rename_requests: [reqUnknown] }))).toThrow(/outside the document closure/);

    const req2 = { ...req, operation_id: '22222222-2222-4222-8222-222222222222', name: 'Final Temp', name_version: 3 };
    const unsortedReqs = buildArchive({ series: [sWith2Evts], name_events: [evt, evt2], rename_requests: [req, req2] });
    unsortedReqs.rename_requests.reverse();
    expect(() => logicalCanonical.canonicalCompanionArchive(unsortedReqs)).toThrow(/rename_requests must be sorted strictly/);

    const reqMismatch = { ...req, name: 'Mismatched Name' };
    expect(() => logicalCanonical.canonicalCompanionArchive(buildArchive({ series: [sWithEvt], name_events: [evt], rename_requests: [reqMismatch] }))).toThrow(/does not match its name event/);

    const reqNoChangeWithEvt = { ...req, result: 'no_change' };
    expect(() => logicalCanonical.canonicalCompanionArchive(buildArchive({ series: [sWithEvt], name_events: [evt], rename_requests: [reqNoChangeWithEvt] }))).toThrow(/no_change rename request cannot have a name event/);

    const orphanEventArchive = buildArchive({ series: [sWithEvt], name_events: [evt] });
    orphanEventArchive.rename_requests = [];
    const orphanPayload = { ...orphanEventArchive }; delete orphanPayload.document_sha256;
    orphanEventArchive.document_sha256 = logicalCanonical.sha256(logicalCanonical.canonicalBytes(orphanPayload));
    expect(() => logicalCanonical.canonicalCompanionArchive(orphanEventArchive)).toThrow(/does not have an exact renamed request/);

    // 9. Name reservation validation: unknown series, terrarium mismatch, incomplete history closure
    const resUnknown = { terrarium_id: 'terra', name: 'Unknown Name', series_id: sid2, reserved_at_ms: 100 };
    expect(() => logicalCanonical.canonicalCompanionArchive(buildArchive({ series: [baseSeries()], name_reservations: [resUnknown] }))).toThrow(/outside the document closure/);

    const resWrongTerra = { terrarium_id: 'other-terra', name: 'Other Name', series_id: sid, reserved_at_ms: 100 };
    expect(() => logicalCanonical.canonicalCompanionArchive(buildArchive({ series: [baseSeries()], name_reservations: [resWrongTerra] }))).toThrow(/terrarium does not match/);

    // Incomplete reservation history closure (e.g. reservation missing a prior name)
    const brokenClosureArchive = buildArchive({ series: [sWithEvt], name_events: [evt] });
    brokenClosureArchive.name_reservations = brokenClosureArchive.name_reservations.filter(r => r.name !== 'Temp');
    expect(() => logicalCanonical.canonicalCompanionArchive(brokenClosureArchive)).toThrow(/do not exactly close the series history/);

    // 10. Memberships validation: unknown series, duplicate producer_id, scope mismatch, unsorted
    const memUnknown = { ...mem, series_id: sid2 };
    expect(() => logicalCanonical.canonicalCompanionArchive(buildArchive({ series: [baseSeries()], memberships: [memUnknown] }))).toThrow(/outside the document closure/);

    const mem2AcrossSeries = { series_id: sid2, producer_id: 'p-1', terrarium_id: 'terra', recorded_label: 'humidity', reason: 'restore', linked_at_ms: 200 };
    const s2ForMem = baseSeries({ series_id: sid2, name: 'Humidity', recorded_label: 'humidity' });
    expect(() => logicalCanonical.canonicalCompanionArchive(buildArchive({ series: [baseSeries(), s2ForMem], memberships: [mem, mem2AcrossSeries] }))).toThrow(/producer_id must be globally unique/);

    const memWrongScope = { ...mem, terrarium_id: 'other-terra' };
    expect(() => logicalCanonical.canonicalCompanionArchive(buildArchive({ series: [baseSeries()], memberships: [memWrongScope] }))).toThrow(/membership scope does not match/);

    // 11. Event chain non-contiguous & series name_version > 1 without events
    const nonContigEvt2 = { ...evt2, prior_name: 'Wrong Prior Name' }; // mismatch in prior_name
    expect(() => logicalCanonical.canonicalCompanionArchive(buildArchive({ series: [sWith2Evts], name_events: [evt, nonContigEvt2] }))).toThrow(/contiguous/);

    const sVersionNoEvt = baseSeries({ name_version: 2 });
    expect(() => logicalCanonical.canonicalCompanionArchive(buildArchive({ series: [sVersionNoEvt] }))).toThrow(/must remain at version 1/);

    // 12. Remaining canonical branches:
    // canonicalBytes with low surrogate \uDC00
    expect(() => logicalCanonical.canonicalBytes({ test: '\uDC00' })).toThrow(/Unpaired surrogate/);

    // name_events sort tie-breaking on series_id and new_version to compare event_id
    const evtSameVer1 = { ...evt, event_id: 'evt-a', new_version: 2 };
    const evtSameVer2 = { ...evt, event_id: 'evt-b', new_version: 2, operation_id: '22222222-2222-4222-8222-222222222222' };
    const unsortedSameVer = buildArchive({ series: [sWithEvt], name_events: [evtSameVer2, evtSameVer1] });
    expect(() => logicalCanonical.canonicalCompanionArchive(unsortedSameVer)).toThrow(/name_events must be sorted strictly/);

    // memberships sort tie-breaking on series_id to compare producer_id
    const memP1 = { series_id: sid, producer_id: 'prod-1', terrarium_id: 'terra', recorded_label: 'temp', reason: 'restore', linked_at_ms: 100 };
    const memP2 = { series_id: sid, producer_id: 'prod-2', terrarium_id: 'terra', recorded_label: 'temp', reason: 'restore', linked_at_ms: 100 };
    const sortedSameSeriesMem = buildArchive({ series: [baseSeries()], memberships: [memP1, memP2] });
    expect(logicalCanonical.canonicalCompanionArchive(sortedSameSeriesMem).value.memberships.length).toBe(2);

    // Series without any name reservations fallback to empty set
    const archiveNoRes = buildArchive({ series: [baseSeries()] });
    archiveNoRes.name_reservations = [];
    expect(() => logicalCanonical.canonicalCompanionArchive(archiveNoRes)).toThrow(/name reservations do not exactly close the series history/);

    // exact with non-object input
    expect(() => logicalCanonical.canonicalRenameRequest(null)).toThrow(/unexpected keys/);

    // MAX_DOCUMENT_BYTES limit on canonicalCompanionArchive
    const hugeEvents = [];
    for (let i = 1; i <= 3500; i++) {
      const hexId = i.toString(16).padStart(12, '0');
      hugeEvents.push({
        event_id: `evt-${hexId}`,
        operation_id: `11111111-1111-4111-8111-${hexId}`,
        series_id: sid,
        prior_name: i === 1 ? 'Temp' : `N${(i - 1).toString().padStart(50, '0')}`,
        new_name: `N${i.toString().padStart(50, '0')}`,
        prior_version: i,
        new_version: i + 1,
        request_sha256: 'a'.repeat(64),
        created_at_ms: 100
      });
    }
    const tipName = `N${(3500).toString().padStart(50, '0')}`;
    const hugeSeriesDoc = baseSeries({ name: tipName, name_version: 3501 });
    const hugeArchive = buildArchive({ series: [hugeSeriesDoc], name_events: hugeEvents });
    expect(() => logicalCanonical.canonicalCompanionArchive(hugeArchive)).toThrow(/Document exceeds maximum size/);
  });
});
