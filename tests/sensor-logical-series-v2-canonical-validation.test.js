'use strict';

const crypto = require('crypto');
const v1Canonical = require('../lib/sensor-logical-series-canonical');
const {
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
} = require('../lib/sensor-logical-series-v2-canonical');

describe('Sensor Logical Series V2 Canonical', () => {
  const sid1 = 'series-11111111-1111-4111-8111-111111111111';
  const sid2 = 'series-22222222-2222-4222-8222-222222222222';
  const sid3 = 'series-33333333-3333-4333-8333-333333333333';
  const opId1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const opId2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const opId3 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const opId4 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

  function buildSeriesEntry(overrides = {}) {
    const base = {
      series_id: sid1, terrarium_id: 'enclosure-a', recorded_label: 'temp-main',
      name: 'Temperature Main', purpose: 'temperature', name_version: 1,
      purpose_version: 1, status: 'active', created_at_ms: 1700000000000,
      ...overrides
    };
    delete base.entry_sha256;
    const hash = sha256(canonicalBytes(base));
    return { ...base, entry_sha256: overrides.entry_sha256 || hash };
  }

  function buildNameEvent(overrides = {}) {
    const base = {
      event_id: 'nevt-11111111', operation_id: opId1, series_id: sid1,
      prior_name: 'Temperature Main', new_name: 'Temperature Primary',
      prior_version: 1, new_version: 2, request_sha256: 'a'.repeat(64),
      created_at_ms: 1700000001000, ...overrides
    };
    delete base.entry_sha256;
    const hash = sha256(canonicalBytes(base));
    return { ...base, entry_sha256: overrides.entry_sha256 || hash };
  }

  function buildRenameRequest(overrides = {}) {
    const base = {
      operation_id: opId1, series_id: sid1, request_sha256: 'a'.repeat(64),
      result: 'renamed', name: 'Temperature Primary', name_version: 2,
      created_at_ms: 1700000001000, ...overrides
    };
    delete base.entry_sha256;
    const hash = sha256(canonicalBytes(base));
    return { ...base, entry_sha256: overrides.entry_sha256 || hash };
  }

  function buildPurposeEvent(overrides = {}) {
    const op = overrides.operation_id || opId2;
    const sId = overrides.series_id || sid1;
    const priorVer = overrides.prior_version !== undefined ? overrides.prior_version : 1;
    const newPurp = overrides.new_purpose || 'ambient-temp';
    const reqReq = canonicalPurposeRequest({
      contract_version: 'sensor-logical-purpose-update-v1', operation_id: op,
      series_id: sId, base_purpose_version: priorVer, purpose: newPurp
    });
    const base = {
      event_id: 'pevt-11111111', operation_id: op, series_id: sId,
      prior_purpose: 'temperature', new_purpose: newPurp, prior_version: priorVer,
      new_version: priorVer + 1, request_sha256: reqReq.sha256,
      created_at_ms: 1700000002000, ...overrides
    };
    delete base.entry_sha256;
    const hash = sha256(canonicalBytes(base));
    return { ...base, entry_sha256: overrides.entry_sha256 || hash };
  }

  function buildPurposeRequest(overrides = {}) {
    const op = overrides.operation_id || opId2;
    const sId = overrides.series_id || sid1;
    const baseVer = overrides.base_purpose_version !== undefined ? overrides.base_purpose_version : 1;
    const purp = overrides.purpose || 'ambient-temp';
    const reqReq = canonicalPurposeRequest({
      contract_version: 'sensor-logical-purpose-update-v1', operation_id: op,
      series_id: sId, base_purpose_version: baseVer, purpose: purp
    });
    const base = {
      operation_id: op, series_id: sId, base_purpose_version: baseVer,
      purpose: purp, request_sha256: reqReq.sha256, result: 'updated',
      purpose_version: baseVer + 1, created_at_ms: 1700000002000, ...overrides
    };
    delete base.entry_sha256;
    const hash = sha256(canonicalBytes(base));
    return { ...base, entry_sha256: overrides.entry_sha256 || hash };
  }

  function buildReservation(overrides = {}) {
    const base = {
      terrarium_id: 'enclosure-a', name: 'Temperature Main', series_id: sid1,
      reserved_at_ms: 1700000000000, ...overrides
    };
    delete base.entry_sha256;
    const hash = sha256(canonicalBytes(base));
    return { ...base, entry_sha256: overrides.entry_sha256 || hash };
  }

  function buildMembership(overrides = {}) {
    const base = {
      series_id: sid1, producer_id: 'prod-sensor-1', terrarium_id: 'enclosure-a',
      recorded_label: 'temp-main', reason: 'restore', linked_at_ms: 1700000000000,
      ...overrides
    };
    delete base.entry_sha256;
    const hash = sha256(canonicalBytes(base));
    return { ...base, entry_sha256: overrides.entry_sha256 || hash };
  }

  function buildArchiveV2(overrides = {}) {
    const series = overrides.series || [buildSeriesEntry()];
    const name_events = overrides.name_events || [];
    const rename_requests = overrides.rename_requests || [];
    const purpose_events = overrides.purpose_events || [];
    const purpose_requests = overrides.purpose_requests || [];
    const name_reservations = overrides.name_reservations || [buildReservation()];
    const memberships = overrides.memberships || [buildMembership()];

    const payload = {
      format: 'gaia-sensor-logical-series', version: 2, generated_at: '2026-08-31T12:00:00.000Z',
      source_schema: 10, series, name_events, rename_requests, purpose_events,
      purpose_requests, name_reservations, memberships, ...overrides
    };
    delete payload.document_sha256;
    const docSha = sha256(canonicalBytes(payload));
    return {
      ...payload,
      document_sha256: overrides.document_sha256 !== undefined ? overrides.document_sha256 : docSha
    };
  }


  describe('Purpose closure and cross-table validation', () => {
    test('full valid purpose event and request chain resolves cleanly', () => {
      const pe1 = buildPurposeEvent({ event_id: 'pevt-1', series_id: sid1, prior_purpose: 'temperature', new_purpose: 'temp-a', prior_version: 1, new_version: 2, operation_id: opId1, created_at_ms: 100 });
      const pe2 = buildPurposeEvent({ event_id: 'pevt-2', series_id: sid1, prior_purpose: 'temp-a', new_purpose: 'temp-b', prior_version: 2, new_version: 3, operation_id: opId2, created_at_ms: 200 });
      const pr1 = buildPurposeRequest({ operation_id: opId1, series_id: sid1, base_purpose_version: 1, purpose_version: 2, purpose: 'temp-a', created_at_ms: 100 });
      const pr2 = buildPurposeRequest({ operation_id: opId2, series_id: sid1, base_purpose_version: 2, purpose_version: 3, purpose: 'temp-b', created_at_ms: 200 });
      const prNoChangeV1 = buildPurposeRequest({ operation_id: opId3, series_id: sid1, base_purpose_version: 1, purpose_version: 1, purpose: 'temperature', result: 'no_change', created_at_ms: 150 });
      const prNoChangeV2 = buildPurposeRequest({ operation_id: opId4, series_id: sid1, base_purpose_version: 2, purpose_version: 2, purpose: 'temp-a', result: 'no_change', created_at_ms: 250 });

      const s = buildSeriesEntry({ purpose: 'temp-b', purpose_version: 3 });
      const archive = buildArchiveV2({
        series: [s], purpose_events: [pe1, pe2],
        purpose_requests: [pr1, pr2, prNoChangeV1, prNoChangeV2].sort((a, b) => Buffer.compare(Buffer.from(a.operation_id), Buffer.from(b.operation_id)))
      });

      const validated = canonicalCompanionArchiveV2(archive);
      expect(validated.sha256).toBe(archive.document_sha256);
    });

    test('rejects orphan purpose event referencing series outside closure', () => {
      const pe = buildPurposeEvent({ series_id: sid2 });
      const pr = buildPurposeRequest({ series_id: sid2 });
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({ purpose_events: [pe], purpose_requests: [pr] }))).toThrow(/purpose_event references a series outside the document closure/);
    });

    test('rejects orphan purpose request referencing series outside closure', () => {
      const pr = buildPurposeRequest({ series_id: sid2 });
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({ purpose_requests: [pr] }))).toThrow(/purpose_request references a series outside the document closure/);
    });

    test('rejects duplicate purpose event id or duplicate operation id in events', () => {
      const pe1 = buildPurposeEvent({ event_id: 'pevt-1', operation_id: opId1, prior_version: 1, new_version: 2 });
      const pe2 = buildPurposeEvent({ event_id: 'pevt-1', operation_id: opId2, prior_version: 2, new_version: 3, series_id: sid2 });
      const pe3 = buildPurposeEvent({ event_id: 'pevt-3', operation_id: opId1, prior_version: 2, new_version: 3, series_id: sid2 });
      const s1 = buildSeriesEntry({ series_id: sid1, recorded_label: 'l1', purpose_version: 2, purpose: pe1.new_purpose });
      const s2 = buildSeriesEntry({ series_id: sid2, recorded_label: 'l2', purpose_version: 3, purpose: pe2.new_purpose });
      const res1 = buildReservation({ series_id: sid1 });
      const res2 = buildReservation({ series_id: sid2 });

      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({ series: [s1, s2], purpose_events: [pe1, pe2], name_reservations: [res1, res2] }))).toThrow(/purpose event identifiers must be globally unique/);
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({ series: [s1, s2], purpose_events: [pe1, pe3], name_reservations: [res1, res2] }))).toThrow(/purpose event identifiers must be globally unique/);
    });

    test('rejects updated request mismatching purpose event or missing event', () => {
      const pe = buildPurposeEvent({ event_id: 'pevt-1', operation_id: opId1, prior_purpose: 'temperature', new_purpose: 'temp-a', prior_version: 1, new_version: 2, created_at_ms: 100 });
      const s = buildSeriesEntry({ purpose: 'temp-a', purpose_version: 2 });

      const prMissing = buildPurposeRequest({ operation_id: opId2, series_id: sid1, base_purpose_version: 1, purpose_version: 2, purpose: 'temp-a', created_at_ms: 100 });
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({ series: [s], purpose_events: [pe], purpose_requests: [prMissing] }))).toThrow(/updated purpose request does not match its purpose event/);

      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({ series: [s], purpose_events: [pe], purpose_requests: [] }))).toThrow(/purpose event does not have an exact updated request/);

      const prTimeMismatch = buildPurposeRequest({ operation_id: opId1, series_id: sid1, base_purpose_version: 1, purpose_version: 2, purpose: 'temp-a', created_at_ms: 999 });
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({ series: [s], purpose_events: [pe], purpose_requests: [prTimeMismatch] }))).toThrow(/updated purpose request does not match its purpose event/);

      const reqReqDiff = canonicalPurposeRequest({ contract_version: 'sensor-logical-purpose-update-v1', operation_id: opId1, series_id: sid2, base_purpose_version: 1, purpose: 'temp-a' });
      const prDiffSeries = {
        operation_id: opId1, series_id: sid2, base_purpose_version: 1, purpose: 'temp-a',
        request_sha256: reqReqDiff.sha256, result: 'updated', purpose_version: 2, created_at_ms: 100
      };
      prDiffSeries.entry_sha256 = sha256(canonicalBytes(prDiffSeries));
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: [s, buildSeriesEntry({ series_id: sid2, recorded_label: 'l2' })],
        purpose_events: [pe], purpose_requests: [prDiffSeries],
        name_reservations: [buildReservation({ series_id: sid1 }), buildReservation({ series_id: sid2 })]
      }))).toThrow(/updated purpose request does not match its purpose event/);
    });

    test('rejects no_change purpose request that has a purpose event', () => {
      const pe = buildPurposeEvent({ event_id: 'pevt-1', operation_id: opId1, prior_purpose: 'temperature', new_purpose: 'temp-a', prior_version: 1, new_version: 2 });
      const prNoChangeWithEvent = buildPurposeRequest({ operation_id: opId1, series_id: sid1, base_purpose_version: 1, purpose_version: 1, purpose: 'temperature', result: 'no_change' });
      const s = buildSeriesEntry({ purpose: 'temp-a', purpose_version: 2 });

      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: [s], purpose_events: [pe], purpose_requests: [prNoChangeWithEvent]
      }))).toThrow(/no_change purpose request cannot have a purpose event/);
    });

    test('rejects false no_change purpose request or base_purpose_version beyond history', () => {
      const pe = buildPurposeEvent({ event_id: 'pevt-1', operation_id: opId1, prior_purpose: 'temperature', new_purpose: 'temp-a', prior_version: 1, new_version: 2 });
      const prUpdated = buildPurposeRequest({ operation_id: opId1, series_id: sid1, base_purpose_version: 1, purpose_version: 2, purpose: 'temp-a' });
      const s = buildSeriesEntry({ purpose: 'temp-a', purpose_version: 2 });

      const falseNoChangeV1 = buildPurposeRequest({ operation_id: opId2, series_id: sid1, base_purpose_version: 1, purpose_version: 1, purpose: 'wrong-purpose', result: 'no_change' });
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: [s], purpose_events: [pe],
        purpose_requests: [prUpdated, falseNoChangeV1].sort((a, b) => Buffer.compare(Buffer.from(a.operation_id), Buffer.from(b.operation_id)))
      }))).toThrow(/no_change purpose request purpose does not match historical purpose at base_purpose_version/);

      const sNoEvents = buildSeriesEntry();
      const falseNoChangeNoEvents = buildPurposeRequest({ operation_id: opId2, series_id: sid1, base_purpose_version: 1, purpose_version: 1, purpose: 'wrong-purpose', result: 'no_change' });
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: [sNoEvents], purpose_requests: [falseNoChangeNoEvents]
      }))).toThrow(/no_change purpose request purpose does not match historical purpose at base_purpose_version/);

      const futureBaseVer = buildPurposeRequest({ operation_id: opId3, series_id: sid1, base_purpose_version: 5, purpose_version: 5, purpose: 'temp-a', result: 'no_change' });
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: [s], purpose_events: [pe],
        purpose_requests: [prUpdated, futureBaseVer].sort((a, b) => Buffer.compare(Buffer.from(a.operation_id), Buffer.from(b.operation_id)))
      }))).toThrow(/no_change purpose request base_purpose_version exceeds current series purpose version/);
    });

    test('rejects purpose chain gaps, non-version 1 start, and tip mismatches', () => {
      const peStart2 = buildPurposeEvent({ prior_version: 2, new_version: 3 });
      const prStart2 = buildPurposeRequest({ base_purpose_version: 2, purpose_version: 3 });
      const sTip = buildSeriesEntry({ purpose: peStart2.new_purpose, purpose_version: 3 });

      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: [sTip], purpose_events: [peStart2], purpose_requests: [prStart2]
      }))).toThrow(/purpose event chain must begin at version 1/);

      const pe1 = buildPurposeEvent({ event_id: 'pevt-1', operation_id: opId1, prior_purpose: 'temperature', new_purpose: 'temp-a', prior_version: 1, new_version: 2 });
      const pe2Gap = buildPurposeEvent({ event_id: 'pevt-2', operation_id: opId2, prior_purpose: 'temp-a', new_purpose: 'temp-b', prior_version: 3, new_version: 4 });
      const pr1 = buildPurposeRequest({ operation_id: opId1, series_id: sid1, base_purpose_version: 1, purpose_version: 2, purpose: 'temp-a' });
      const pr2Gap = buildPurposeRequest({ operation_id: opId2, series_id: sid1, base_purpose_version: 3, purpose_version: 4, purpose: 'temp-b' });

      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: [buildSeriesEntry({ purpose: 'temp-b', purpose_version: 4 })],
        purpose_events: [pe1, pe2Gap], purpose_requests: [pr1, pr2Gap]
      }))).toThrow(/purpose event chain is not contiguous/);

      const pe2PurpMismatch = buildPurposeEvent({ event_id: 'pevt-2', operation_id: opId2, prior_purpose: 'different-prior', new_purpose: 'temp-b', prior_version: 2, new_version: 3 });
      const pr2PurpMismatch = buildPurposeRequest({ operation_id: opId2, series_id: sid1, base_purpose_version: 2, purpose_version: 3, purpose: 'temp-b' });

      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: [buildSeriesEntry({ purpose: 'temp-b', purpose_version: 3 })],
        purpose_events: [pe1, pe2PurpMismatch], purpose_requests: [pr1, pr2PurpMismatch]
      }))).toThrow(/purpose event chain is not contiguous/);

      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: [buildSeriesEntry({ purpose: 'mismatch-tip', purpose_version: 2 })],
        purpose_events: [pe1], purpose_requests: [pr1]
      }))).toThrow(/series state does not match its purpose event chain/);

      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: [buildSeriesEntry({ purpose: 'temp-a', purpose_version: 3 })],
        purpose_events: [pe1], purpose_requests: [pr1]
      }))).toThrow(/series state does not match its purpose event chain/);

      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: [buildSeriesEntry({ purpose_version: 2 })], purpose_events: [], purpose_requests: []
      }))).toThrow(/series without purpose events must remain at version 1/);
    });

    test('Purpose operation IDs are a separate namespace from Rename operation IDs', () => {
      const sharedOpId = opId1;
      const ne = buildNameEvent({ operation_id: sharedOpId, prior_name: 'Temperature Main', new_name: 'Temperature Primary', prior_version: 1, new_version: 2 });
      const rr = buildRenameRequest({ operation_id: sharedOpId, name: 'Temperature Primary', name_version: 2 });
      const pe = buildPurposeEvent({ operation_id: sharedOpId, prior_purpose: 'temperature', new_purpose: 'temp-a', prior_version: 1, new_version: 2 });
      const pr = buildPurposeRequest({ operation_id: sharedOpId, base_purpose_version: 1, purpose_version: 2, purpose: 'temp-a' });

      const s = buildSeriesEntry({
        name: 'Temperature Primary', name_version: 2,
        purpose: 'temp-a', purpose_version: 2
      });
      const res = [
        buildReservation({ name: 'Temperature Main' }),
        buildReservation({ name: 'Temperature Primary' })
      ];

      const archive = buildArchiveV2({
        series: [s], name_events: [ne], rename_requests: [rr],
        purpose_events: [pe], purpose_requests: [pr], name_reservations: res
      });

      expect(() => canonicalCompanionArchiveV2(archive)).not.toThrow();
    });
  });

  describe('Name history, reservation, and membership closure retained from V1', () => {
    test('validates name event closure, contiguity, and exact reservations matching history', () => {
      const ne = buildNameEvent();
      const rr = buildRenameRequest();
      const s = buildSeriesEntry({ name: 'Temperature Primary', name_version: 2 });

      const rrNoChange = buildRenameRequest({ operation_id: opId2, result: 'no_change' });
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: [s], name_events: [ne],
        rename_requests: [rr, rrNoChange].sort((a, b) => Buffer.compare(Buffer.from(a.operation_id), Buffer.from(b.operation_id))),
        name_reservations: [buildReservation({ name: 'Temperature Main' }), buildReservation({ name: 'Temperature Primary' })]
      }))).not.toThrow();

      const incompleteRes = [buildReservation({ name: 'Temperature Primary' })];
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: [s], name_events: [ne], rename_requests: [rr], name_reservations: incompleteRes
      }))).toThrow(/name reservations do not exactly close the series history/);

      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: [s], name_events: [ne], rename_requests: [rr], name_reservations: []
      }))).toThrow(/name reservations do not exactly close the series history/);

      const extraRes = [
        buildReservation({ name: 'Temperature Main' }),
        buildReservation({ name: 'Temperature Primary' }),
        buildReservation({ name: 'Unrelated Name' })
      ];
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: [s], name_events: [ne], rename_requests: [rr],
        name_reservations: extraRes.sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)))
      }))).toThrow(/name reservations do not exactly close the series history/);

      const neGap = buildNameEvent({ prior_version: 2, new_version: 3 });
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: [buildSeriesEntry({ name_version: 3 })],
        name_events: [neGap], rename_requests: [buildRenameRequest({ name_version: 3 })],
        name_reservations: [buildReservation()]
      }))).toThrow(/name event chain must begin at version 1/);

      const ne1 = buildNameEvent({ event_id: 'nevt-1', operation_id: opId1, prior_name: 'Temperature Main', new_name: 'Name A', prior_version: 1, new_version: 2 });
      const ne2DiscontiguousVer = buildNameEvent({ event_id: 'nevt-2', operation_id: opId2, prior_name: 'Name A', new_name: 'Name B', prior_version: 3, new_version: 4 });
      const rr1 = buildRenameRequest({ operation_id: opId1, name: 'Name A', name_version: 2 });
      const rr2Ver = buildRenameRequest({ operation_id: opId2, name: 'Name B', name_version: 4 });
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: [buildSeriesEntry({ name: 'Name B', name_version: 4 })],
        name_events: [ne1, ne2DiscontiguousVer], rename_requests: [rr1, rr2Ver],
        name_reservations: [buildReservation({ name: 'Name B' }), buildReservation({ name: 'Temperature Main' })]
      }))).toThrow(/name event chain is not contiguous/);

      const ne2Discontiguous = buildNameEvent({ event_id: 'nevt-2', operation_id: opId2, prior_name: 'Name Wrong', new_name: 'Name B', prior_version: 2, new_version: 3 });
      const rr2 = buildRenameRequest({ operation_id: opId2, name: 'Name B', name_version: 3 });
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: [buildSeriesEntry({ name: 'Name B', name_version: 3 })],
        name_events: [ne1, ne2Discontiguous], rename_requests: [rr1, rr2],
        name_reservations: [buildReservation({ name: 'Name B' }), buildReservation({ name: 'Temperature Main' })]
      }))).toThrow(/name event chain is not contiguous/);

      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: [buildSeriesEntry({ name: 'Wrong Name', name_version: 2 })],
        name_events: [ne], rename_requests: [rr],
        name_reservations: [buildReservation({ name: 'Temperature Main' }), buildReservation({ name: 'Temperature Primary' })]
      }))).toThrow(/series state does not match its name event chain/);

      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: [buildSeriesEntry({ name: 'Temperature Primary', name_version: 3 })],
        name_events: [ne], rename_requests: [rr],
        name_reservations: [buildReservation({ name: 'Temperature Main' }), buildReservation({ name: 'Temperature Primary' })]
      }))).toThrow(/series state does not match its name event chain/);

      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: [buildSeriesEntry({ name_version: 2 })]
      }))).toThrow(/series without name events must remain at version 1/);

      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        name_events: [buildNameEvent({ series_id: sid2 })]
      }))).toThrow(/name_event references a series outside the document closure/);

      const neDup1 = buildNameEvent({ event_id: 'nevt-1', operation_id: opId1 });
      const neDup2 = buildNameEvent({ event_id: 'nevt-1', operation_id: opId2, series_id: sid2 });
      const s1 = buildSeriesEntry({ series_id: sid1, recorded_label: 'l1', name_version: 2, name: 'Temperature Primary' });
      const s2 = buildSeriesEntry({ series_id: sid2, recorded_label: 'l2', name_version: 2, name: 'Temperature Primary' });
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: [s1, s2], name_events: [neDup1, neDup2],
        name_reservations: [buildReservation({ series_id: sid1 }), buildReservation({ series_id: sid2 })]
      }))).toThrow(/name event identifiers must be globally unique/);

      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        rename_requests: [buildRenameRequest({ series_id: sid2 })]
      }))).toThrow(/rename_request references a series outside the document closure/);

      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: [s], name_events: [ne], rename_requests: [buildRenameRequest({ operation_id: opId2 })],
        name_reservations: [buildReservation({ name: 'Temperature Main' }), buildReservation({ name: 'Temperature Primary' })]
      }))).toThrow(/renamed request does not match its name event/);

      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: [s], name_events: [ne], rename_requests: [buildRenameRequest({ result: 'no_change' })],
        name_reservations: [buildReservation({ name: 'Temperature Main' }), buildReservation({ name: 'Temperature Primary' })]
      }))).toThrow(/no_change rename request cannot have a name event/);

      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: [s], name_events: [ne], rename_requests: [],
        name_reservations: [buildReservation({ name: 'Temperature Main' }), buildReservation({ name: 'Temperature Primary' })]
      }))).toThrow(/name event does not have an exact renamed request/);
    });

    test('validates reservation and membership closure and uniqueness', () => {
      const s1 = buildSeriesEntry({ series_id: sid1, recorded_label: 'l1' });
      const s2 = buildSeriesEntry({ series_id: sid2, recorded_label: 'l2' });
      const res1 = buildReservation({ series_id: sid1, terrarium_id: 'enclosure-a', name: 'A' });
      const res2 = buildReservation({ series_id: sid2, terrarium_id: 'enclosure-a', name: 'B' });

      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: [s1], name_reservations: [buildReservation({ series_id: sid2 })]
      }))).toThrow(/name_reservation references a series outside the document closure/);

      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: [s1], name_reservations: [buildReservation({ terrarium_id: 'other-enclosure' })]
      }))).toThrow(/name_reservation terrarium does not match its series/);

      const mem1 = buildMembership({ series_id: sid1, producer_id: 'prod-1', recorded_label: 'l1' });
      const mem2 = buildMembership({ series_id: sid2, producer_id: 'prod-1', recorded_label: 'l2' });
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: [s1, s2], name_reservations: [res1, res2], memberships: [mem1, mem2]
      }))).toThrow(/membership producer_id must be globally unique/);

      const orphanMem = buildMembership({ series_id: sid3 });
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: [s1], name_reservations: [res1], memberships: [orphanMem]
      }))).toThrow(/membership references a series outside the document closure/);

      const scopeMismatchMem = buildMembership({ series_id: sid1, terrarium_id: 'other-enclosure', recorded_label: 'l1' });
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: [s1], name_reservations: [res1], memberships: [scopeMismatchMem]
      }))).toThrow(/membership scope does not match its series/);
    });
  });

  describe('Negotiated parser parseBoundedCompanionDocumentV10', () => {
    test('negotiates V1 archives correctly with identical canonical output and byte parity', () => {
      const v1Series = {
        series_id: sid1, terrarium_id: 'enclosure-a', recorded_label: 'temp-main',
        name: 'Temperature Main', purpose: 'temperature', name_version: 1,
        status: 'active', created_at_ms: 1700000000000
      };
      const v1Res = {
        terrarium_id: 'enclosure-a', name: 'Temperature Main', series_id: sid1,
        reserved_at_ms: 1700000000000
      };
      const v1Mem = {
        series_id: sid1, producer_id: 'prod-1', terrarium_id: 'enclosure-a',
        recorded_label: 'temp-main', reason: 'restore', linked_at_ms: 1700000000000
      };
      const v1DocPayload = {
        format: 'gaia-sensor-logical-series', version: 1, generated_at: '2026-08-31T12:00:00.000Z',
        source_schema: 9,
        series: [{ ...v1Series, entry_sha256: v1Canonical.sha256(v1Canonical.canonicalBytes(v1Series)) }],
        name_events: [], rename_requests: [],
        name_reservations: [{ ...v1Res, entry_sha256: v1Canonical.sha256(v1Canonical.canonicalBytes(v1Res)) }],
        memberships: [{ ...v1Mem, entry_sha256: v1Canonical.sha256(v1Canonical.canonicalBytes(v1Mem)) }]
      };
      const v1DocSha = v1Canonical.sha256(v1Canonical.canonicalBytes(v1DocPayload));
      const v1Archive = { ...v1DocPayload, document_sha256: v1DocSha };

      const parsedObj = parseBoundedCompanionDocumentV10(v1Archive);
      expect(parsedObj.value.version).toBe(1);
      expect(parsedObj.sha256).toBe(v1DocSha);

      const v1Bytes = v1Canonical.canonicalBytes(v1Archive);
      const parsedBuf = parseBoundedCompanionDocumentV10(v1Bytes);
      expect(parsedBuf.value.version).toBe(1);
      expect(parsedBuf.sha256).toBe(v1DocSha);

      const parsedStr = parseBoundedCompanionDocumentV10(v1Bytes.toString('utf8'));
      expect(parsedStr.value.version).toBe(1);
      expect(parsedStr.sha256).toBe(v1DocSha);

      const invalidV1 = { ...v1Archive, series: [{ ...v1Archive.series[0], entry_sha256: '0'.repeat(64) }] };
      expect(() => parseBoundedCompanionDocumentV10(invalidV1)).toThrow(
        expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_INVALID' })
      );
      expect(() => parseBoundedCompanionDocumentV10(v1Canonical.canonicalBytes(invalidV1))).toThrow(
        expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_INVALID' })
      );

      expect(() => parseBoundedCompanionDocumentV10(v1Bytes, 10)).toThrow(
        expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_SIZE_EXCEEDED' })
      );
      expect(() => parseBoundedCompanionDocumentV10(v1Archive, 10)).toThrow(
        expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_SIZE_EXCEEDED' })
      );
    });

    test('negotiates V2 archives correctly from Buffer, String, and Object', () => {
      const v2Archive = buildArchiveV2();
      const v2Bytes = canonicalBytes(v2Archive);

      const parsedBuf = parseBoundedCompanionDocumentV10(v2Bytes);
      expect(parsedBuf.value.version).toBe(2);
      expect(parsedBuf.sha256).toBe(v2Archive.document_sha256);
      expect(parsedBuf.bytes.equals(v2Bytes)).toBe(true);

      const parsedStr = parseBoundedCompanionDocumentV10(v2Bytes.toString('utf8'));
      expect(parsedStr.value.version).toBe(2);
      expect(parsedStr.sha256).toBe(v2Archive.document_sha256);

      const parsedObj = parseBoundedCompanionDocumentV10(v2Archive);
      expect(parsedObj.value.version).toBe(2);
      expect(parsedObj.sha256).toBe(v2Archive.document_sha256);
    });

    test('rejects unsupported versions with SENSOR_LOGICAL_IMPORT_UNSUPPORTED_VERSION', () => {
      const unsupportedDoc = buildArchiveV2({ version: 3 });
      expect(() => parseBoundedCompanionDocumentV10(unsupportedDoc)).toThrow(
        expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_UNSUPPORTED_VERSION' })
      );
      expect(() => parseBoundedCompanionDocumentV10(JSON.stringify(unsupportedDoc))).toThrow(
        expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_UNSUPPORTED_VERSION' })
      );
      expect(() => parseBoundedCompanionDocumentV10(buildArchiveV2({ version: 0 }))).toThrow(
        expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_UNSUPPORTED_VERSION' })
      );
    });

    test('rejects size exceeded with SENSOR_LOGICAL_IMPORT_SIZE_EXCEEDED before parsing', () => {
      const oversizedBuf = Buffer.alloc(1048577);
      expect(() => parseBoundedCompanionDocumentV10(oversizedBuf)).toThrow(
        expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_SIZE_EXCEEDED' })
      );

      const v2Archive = buildArchiveV2();
      expect(() => parseBoundedCompanionDocumentV10(v2Archive, 10)).toThrow(
        expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_SIZE_EXCEEDED' })
      );
      expect(() => parseBoundedCompanionDocumentV10(canonicalBytes(v2Archive), 10)).toThrow(
        expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_SIZE_EXCEEDED' })
      );
    });

    test('rejects malformed json, non-canonical whitespace and duplicate keys with SENSOR_LOGICAL_IMPORT_INVALID', () => {
      expect(() => parseBoundedCompanionDocumentV10(null)).toThrow(
        expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_INVALID' })
      );
      expect(() => parseBoundedCompanionDocumentV10(undefined)).toThrow(
        expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_INVALID' })
      );
      expect(() => parseBoundedCompanionDocumentV10(12345)).toThrow(
        expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_INVALID' })
      );

      expect(() => parseBoundedCompanionDocumentV10('not valid json {')).toThrow(
        expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_INVALID' })
      );

      expect(() => parseBoundedCompanionDocumentV10('[]')).toThrow(
        expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_INVALID' })
      );

      expect(() => parseBoundedCompanionDocumentV10({ format: 'other-format', version: 2 })).toThrow(
        expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_INVALID' })
      );
      expect(() => parseBoundedCompanionDocumentV10(JSON.stringify({ format: 'other-format', version: 2 }))).toThrow(
        expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_INVALID' })
      );

      const v2Archive = buildArchiveV2();
      const prettyJson = JSON.stringify(v2Archive, null, 2);
      expect(() => parseBoundedCompanionDocumentV10(prettyJson)).toThrow(
        expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_INVALID' })
      );

      const rawCanonical = canonicalBytes(v2Archive).toString('utf8');
      const withDupKey = rawCanonical.replace('"format":', '"format":"gaia-sensor-logical-series","format":');
      expect(() => parseBoundedCompanionDocumentV10(withDupKey)).toThrow(
        expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_INVALID' })
      );

      const invalidV2 = buildArchiveV2({ document_sha256: '0'.repeat(64) });
      expect(() => parseBoundedCompanionDocumentV10(invalidV2)).toThrow(
        expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_INVALID' })
      );
      expect(() => parseBoundedCompanionDocumentV10(JSON.stringify(invalidV2))).toThrow(
        expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_INVALID' })
      );
    });
  });

  describe('Surrogates, control characters, and string sanitization edge cases', () => {
    test('validString handles surrogates and controls correctly', () => {
      const validSurrogate = '\uD83D\uDE00';
      const s = buildSeriesEntry();
      const payloadWithSurrogate = { ...s, name: validSurrogate };
      delete payloadWithSurrogate.entry_sha256;
      const hash = sha256(canonicalBytes(payloadWithSurrogate));
      expect(canonicalSeriesEntryV2({ ...payloadWithSurrogate, entry_sha256: hash }).name).toBe(validSurrogate);

      expect(() => canonicalSeriesEntryV2({ ...s, name: 'abc\uD83D' })).toThrow(/unpaired surrogate/);
      expect(() => canonicalSeriesEntryV2({ ...s, name: 'abc\uD83Dx' })).toThrow(/unpaired surrogate/);
      expect(() => canonicalSeriesEntryV2({ ...s, name: 'abc\uD83D\uE000' })).toThrow(/unpaired surrogate/);
      expect(() => canonicalSeriesEntryV2({ ...s, name: 'abc\uDC00' })).toThrow(/unpaired surrogate/);
      expect(() => canonicalSeriesEntryV2({ ...s, name: 'abc\uDC00x' })).toThrow(/unpaired surrogate/);
      expect(() => canonicalSeriesEntryV2({ ...s, name: 'abc\x07' })).toThrow(/forbidden control/);
      expect(() => canonicalSeriesEntryV2({ ...s, name: 'abc\x07x' })).toThrow(/forbidden control/);
      expect(() => canonicalSeriesEntryV2({ ...s, name: 'abc\x7f' })).toThrow(/forbidden control/);
      expect(() => canonicalSeriesEntryV2({ ...s, name: 'abc\x7fx' })).toThrow(/forbidden control/);
      expect(() => canonicalSeriesEntryV2({ ...s, name: 'abc\x85' })).toThrow(/forbidden control/);
      expect(() => canonicalSeriesEntryV2({ ...s, name: 'abc\x85x' })).toThrow(/forbidden control/);
      expect(() => canonicalSeriesEntryV2({ ...s, name: 'abc\x9f' })).toThrow(/forbidden control/);
      expect(() => canonicalSeriesEntryV2({ ...s, name: 'abc\x9fx' })).toThrow(/forbidden control/);
      expect(() => canonicalSeriesEntryV2({ ...s, name: 'a'.repeat(65) })).toThrow(/Unicode scalar values/);
      expect(() => canonicalSeriesEntryV2({ ...s, name: 12345 })).toThrow(/must be a string/);
    });

    test('normalizeSafeInt handles -0 and non-integers', () => {
      const s = buildSeriesEntry();
      expect(() => canonicalSeriesEntryV2({ ...s, created_at_ms: -0 })).toThrow(/safe integer/);
      expect(() => canonicalSeriesEntryV2({ ...s, created_at_ms: 1.5 })).toThrow(/safe integer/);
      expect(() => canonicalSeriesEntryV2({ ...s, created_at_ms: NaN })).toThrow(/safe integer/);
      expect(() => canonicalSeriesEntryV2({ ...s, created_at_ms: '100' })).toThrow(/safe integer/);
    });
  });
});
