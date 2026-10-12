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

  describe('Golden Vectors and Deterministic IDs', () => {
    test('exported constants and utilities expose correct bounds and normalized helpers', () => {
      expect(MAX_DOCUMENT_BYTES).toBe(1048576);
      expect(MAX_SERIES_COUNT).toBe(4096);
      expect(MAX_NAME_EVENTS_COUNT).toBe(16384);
      expect(MAX_RENAME_REQUESTS_COUNT).toBe(16384);
      expect(MAX_PURPOSE_EVENTS_COUNT).toBe(16384);
      expect(MAX_PURPOSE_REQUESTS_COUNT).toBe(16384);
      expect(MAX_NAME_RESERVATIONS_COUNT).toBe(16384);
      expect(MAX_MEMBERSHIPS_COUNT).toBe(16384);
      expect(normalizeSeriesId(sid1)).toBe(sid1);
      expect(normalizeSeriesId('a'.repeat(64))).toBe('a'.repeat(64));
    });

    test('deterministic importOperationId conforms to RFC4122 v4 UUID and matches golden vector', () => {
      const docHash = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
      const opId = importOperationId(docHash);
      expect(opId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(importOperationId(docHash)).toBe(opId);

      const raw = Buffer.concat([
        Buffer.from('sensor-logical-series-import-operation-v2\0', 'utf8'),
        Buffer.from(docHash, 'ascii')
      ]);
      const digest = crypto.createHash('sha256').update(raw).digest();
      const b = Buffer.from(digest.subarray(0, 16));
      b[6] = (b[6] & 0x0f) | 0x40;
      b[8] = (b[8] & 0x3f) | 0x80;
      const hex = b.toString('hex');
      const expectedUuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
      expect(opId).toBe(expectedUuid);

      expect(() => importOperationId(null)).toThrow(/document_sha256 must be lowercase SHA-256/);
      expect(() => importOperationId('not-a-hash')).toThrow(/document_sha256/);
      expect(() => importOperationId(docHash.toUpperCase())).toThrow(/document_sha256/);
      expect(() => importOperationId(12345)).toThrow(/document_sha256/);
    });

    test('deterministic importConfirmationCodeV2 matches golden vector and differs from v1', () => {
      const docHash = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
      const codeV2 = importConfirmationCodeV2(docHash);
      const codeV1 = v1Canonical.importConfirmationCode(docHash);
      expect(codeV2).toHaveLength(12);
      expect(codeV2).toMatch(/^[0-9a-f]{12}$/);
      expect(codeV2).not.toBe(codeV1);

      const raw = Buffer.concat([
        Buffer.from('sensor-logical-series-import-confirm-v2\0', 'utf8'),
        Buffer.from(docHash, 'ascii')
      ]);
      const expectedCode = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 12);
      expect(codeV2).toBe(expectedCode);

      expect(() => importConfirmationCodeV2(null)).toThrow(/document_sha256/);
      expect(() => importConfirmationCodeV2('short')).toThrow(/document_sha256/);
      expect(() => importConfirmationCodeV2(docHash.toUpperCase())).toThrow(/document_sha256/);
    });

    test('canonicalImportRecoveryMetadata generates exact golden recovery document and validates strictly', () => {
      const docHash = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
      const opId = importOperationId(docHash);
      const metaInput = {
        contract_version: 'sensor-logical-series-companion-import-coordinator-v1',
        operation_id: opId, document_sha256: docHash, archive_version: 2
      };
      const canonicalMeta = canonicalImportRecoveryMetadata(metaInput);
      expect(canonicalMeta.value).toEqual(metaInput);
      expect(Object.keys(canonicalMeta.value)).toEqual(['contract_version', 'operation_id', 'document_sha256', 'archive_version']);
      expect(canonicalMeta.bytes).toBeInstanceOf(Buffer);
      expect(canonicalMeta.sha256).toBe(sha256(canonicalMeta.bytes));

      const metaV1 = canonicalImportRecoveryMetadata({ ...metaInput, archive_version: 1 });
      expect(metaV1.value.archive_version).toBe(1);

      expect(() => canonicalImportRecoveryMetadata(null)).toThrow(/Invalid recovery metadata input/);
      expect(() => canonicalImportRecoveryMetadata([])).toThrow(/Invalid recovery metadata input/);
      expect(() => canonicalImportRecoveryMetadata({ ...metaInput, extra: true })).toThrow(/unexpected keys/);
      expect(() => canonicalImportRecoveryMetadata({ contract_version: 'sensor-logical-series-companion-import-coordinator-v1', operation_id: opId, document_sha256: docHash, wrong_version_key: 2 })).toThrow(/unexpected keys/);
      expect(() => canonicalImportRecoveryMetadata({ ...metaInput, contract_version: 'invalid-contract' })).toThrow(/contract_version must be/);
      expect(() => canonicalImportRecoveryMetadata({ ...metaInput, document_sha256: 'bad-hash' })).toThrow(/document_sha256 must be/);
      expect(() => canonicalImportRecoveryMetadata({ ...metaInput, archive_version: 0 })).toThrow(/archive_version must be 1 or 2/);
      expect(() => canonicalImportRecoveryMetadata({ ...metaInput, archive_version: 3 })).toThrow(/archive_version must be 1 or 2/);
      expect(() => canonicalImportRecoveryMetadata({ ...metaInput, archive_version: 1.5 })).toThrow(/archive_version must be 1 or 2/);
      expect(() => canonicalImportRecoveryMetadata({ ...metaInput, archive_version: -0 })).toThrow(/archive_version must be 1 or 2/);
      expect(() => canonicalImportRecoveryMetadata({ ...metaInput, operation_id: '00000000-0000-4000-8000-000000000000' })).toThrow(/operation_id does not match/);
    });

    test('generated documents and metadata contain no private path fields or unexpected keys', () => {
      const doc = buildArchiveV2();
      const canonicalDoc = canonicalCompanionArchiveV2(doc);
      const str = canonicalDoc.bytes.toString('utf8');
      expect(str).not.toContain('/home/');
      expect(str).not.toContain('marcos');
      expect(str).not.toContain('.git');
      expect(Object.keys(canonicalDoc.value)).toEqual([
        'format', 'version', 'generated_at', 'source_schema',
        'series', 'name_events', 'rename_requests', 'purpose_events',
        'purpose_requests', 'name_reservations', 'memberships', 'document_sha256'
      ]);
    });
  });

  describe('Entry validators and hashing', () => {
    test('series entry v2 validates fields, includes purpose_version, and differs from v1 entry hash', () => {
      const s = buildSeriesEntry();
      const canonicalEntry = canonicalSeriesEntryV2(s);
      expect(canonicalEntry.purpose_version).toBe(1);
      expect(canonicalEntry.entry_sha256).toBe(s.entry_sha256);

      const v1Equivalent = {
        series_id: s.series_id, terrarium_id: s.terrarium_id, recorded_label: s.recorded_label,
        name: s.name, purpose: s.purpose, name_version: s.name_version,
        status: s.status, created_at_ms: s.created_at_ms
      };
      const v1Hash = sha256(canonicalBytes(v1Equivalent));
      expect(s.entry_sha256).not.toBe(v1Hash);

      expect(canonicalSeriesEntryV2(buildSeriesEntry({ status: 'retired' })).status).toBe('retired');
      expect(canonicalSeriesEntryV2(buildSeriesEntry({ status: 'detached' })).status).toBe('detached');

      expect(() => canonicalSeriesEntryV2(null)).toThrow(/unexpected keys/);
      expect(() => canonicalSeriesEntryV2('string-not-object')).toThrow(/unexpected keys/);
      expect(() => canonicalSeriesEntryV2([])).toThrow(/unexpected keys/);
      expect(() => canonicalSeriesEntryV2({ ...s, extra: true })).toThrow(/unexpected keys/);
      const sSameLengthBadKey = { ...s }; delete sSameLengthBadKey.name; sSameLengthBadKey.wrong_field = 'Name';
      expect(() => canonicalSeriesEntryV2(sSameLengthBadKey)).toThrow(/unexpected keys/);
      expect(() => canonicalSeriesEntryV2({ ...s, series_id: 'bad-id' })).toThrow(/series_id/);
      expect(() => canonicalSeriesEntryV2({ ...s, terrarium_id: 'INVALID_SLUG!' })).toThrow(/terrarium|slug/);
      expect(() => canonicalSeriesEntryV2({ ...s, recorded_label: '  untrimmed  ' })).toThrow(/trimmed/);
      expect(() => canonicalSeriesEntryV2({ ...s, name: 'heater' })).toThrow(/heater scope is not permitted/);
      expect(() => canonicalSeriesEntryV2({ ...s, name: 'HEATER' })).toThrow(/heater scope is not permitted/);
      expect(() => canonicalSeriesEntryV2({ ...s, purpose: '' })).toThrow(/purpose must contain 1-64/);
      expect(() => canonicalSeriesEntryV2({ ...s, name_version: 0 })).toThrow(/name_version/);
      expect(() => canonicalSeriesEntryV2({ ...s, purpose_version: 0 })).toThrow(/purpose_version/);
      expect(() => canonicalSeriesEntryV2({ ...s, status: 'staged' })).toThrow(/Exported series status/);
      expect(() => canonicalSeriesEntryV2({ ...s, created_at_ms: -1 })).toThrow(/created_at_ms/);
      expect(() => canonicalSeriesEntryV2({ ...s, entry_sha256: '0'.repeat(64) })).toThrow(/series entry_sha256 mismatch/);
    });

    test('purpose event entry validates fields and rejects identical prior/new purpose', () => {
      const pe = buildPurposeEvent();
      const canonicalEntry = canonicalPurposeEventEntry(pe);
      expect(canonicalEntry.entry_sha256).toBe(pe.entry_sha256);

      expect(() => canonicalPurposeEventEntry({ ...pe, extra: true })).toThrow(/unexpected keys/);
      expect(() => canonicalPurposeEventEntry({ ...pe, event_id: 'invalid-id!' })).toThrow(/event_id/);
      expect(() => canonicalPurposeEventEntry({ ...pe, operation_id: 'bad-uuid' })).toThrow(/operation_id/);
      expect(() => canonicalPurposeEventEntry({ ...pe, series_id: 'bad-id' })).toThrow(/series_id/);
      expect(() => canonicalPurposeEventEntry({ ...pe, prior_purpose: 'temp', new_purpose: 'temp' })).toThrow(/must differ/);
      expect(() => canonicalPurposeEventEntry({ ...pe, prior_version: 0 })).toThrow(/prior_version/);
      expect(() => canonicalPurposeEventEntry({ ...pe, prior_version: 1, new_version: 3 })).toThrow(/new_version must equal prior_version \+ 1/);
      expect(() => canonicalPurposeEventEntry({ ...pe, request_sha256: 'short' })).toThrow(/request_sha256/);
      expect(() => canonicalPurposeEventEntry({ ...pe, created_at_ms: -1 })).toThrow(/created_at_ms/);
      expect(() => canonicalPurposeEventEntry({ ...pe, entry_sha256: '0'.repeat(64) })).toThrow(/purpose_event entry_sha256 mismatch/);
    });

    test('purpose request entry validates Stage A reconstruction and version rules', () => {
      const prUpdated = buildPurposeRequest({ result: 'updated', base_purpose_version: 1, purpose_version: 2 });
      expect(canonicalPurposeRequestEntry(prUpdated).result).toBe('updated');

      const prNoChange = buildPurposeRequest({ result: 'no_change', base_purpose_version: 1, purpose_version: 1, purpose: 'ambient-temp' });
      expect(canonicalPurposeRequestEntry(prNoChange).result).toBe('no_change');

      expect(() => canonicalPurposeRequestEntry({ ...prUpdated, extra: true })).toThrow(/unexpected keys/);
      expect(() => canonicalPurposeRequestEntry({ ...prUpdated, result: 'bogus' })).toThrow(/purpose request result is invalid/);
      expect(() => canonicalPurposeRequestEntry({ ...prUpdated, result: 'updated', base_purpose_version: 1, purpose_version: 1 })).toThrow(/updated purpose request purpose_version must equal/);
      expect(() => canonicalPurposeRequestEntry({ ...prNoChange, result: 'no_change', base_purpose_version: 1, purpose_version: 2 })).toThrow(/no_change purpose request purpose_version must equal/);
      expect(() => canonicalPurposeRequestEntry({ ...prUpdated, request_sha256: '0'.repeat(64) })).toThrow(/purpose request request_sha256 mismatch/);
      expect(() => canonicalPurposeRequestEntry({ ...prUpdated, entry_sha256: '0'.repeat(64) })).toThrow(/purpose_request entry_sha256 mismatch/);
    });

    test('name events, rename requests, reservations, and memberships entry validators', () => {
      const ne = buildNameEvent();
      expect(canonicalNameEventEntry(ne).entry_sha256).toBe(ne.entry_sha256);
      expect(() => canonicalNameEventEntry({ ...ne, extra: true })).toThrow(/unexpected keys/);
      expect(() => canonicalNameEventEntry({ ...ne, prior_version: 1, new_version: 3 })).toThrow(/new_version must equal prior_version \+ 1/);
      expect(() => canonicalNameEventEntry({ ...ne, entry_sha256: '0'.repeat(64) })).toThrow(/name_event entry_sha256 mismatch/);

      const rr = buildRenameRequest();
      expect(canonicalRenameRequestEntry(rr).result).toBe('renamed');
      expect(canonicalRenameRequestEntry({ ...rr, result: 'no_change', entry_sha256: sha256(canonicalBytes({ operation_id: rr.operation_id, series_id: rr.series_id, request_sha256: rr.request_sha256, result: 'no_change', name: rr.name, name_version: rr.name_version, created_at_ms: rr.created_at_ms })) }).result).toBe('no_change');
      expect(() => canonicalRenameRequestEntry({ ...rr, extra: true })).toThrow(/unexpected keys/);
      expect(() => canonicalRenameRequestEntry({ ...rr, result: 'bogus' })).toThrow(/rename request result is invalid/);
      expect(() => canonicalRenameRequestEntry({ ...rr, entry_sha256: '0'.repeat(64) })).toThrow(/rename_request entry_sha256 mismatch/);

      const res = buildReservation();
      expect(canonicalNameReservationEntry(res).entry_sha256).toBe(res.entry_sha256);
      expect(() => canonicalNameReservationEntry({ ...res, extra: true })).toThrow(/unexpected keys/);
      expect(() => canonicalNameReservationEntry({ ...res, entry_sha256: '0'.repeat(64) })).toThrow(/name_reservation entry_sha256 mismatch/);

      const mem = buildMembership();
      expect(canonicalMembershipEntry(mem).reason).toBe('restore');
      expect(canonicalMembershipEntry(buildMembership({ reason: 'v9_seed' })).reason).toBe('v9_seed');
      expect(canonicalMembershipEntry(buildMembership({ reason: 'assignment' })).reason).toBe('assignment');
      expect(() => canonicalMembershipEntry({ ...mem, extra: true })).toThrow(/unexpected keys/);
      expect(() => canonicalMembershipEntry({ ...mem, reason: 'invalid_reason' })).toThrow(/membership reason is invalid/);
      expect(() => canonicalMembershipEntry({ ...mem, entry_sha256: '0'.repeat(64) })).toThrow(/membership entry_sha256 mismatch/);
    });
  });

  describe('Document header, schema, bounds and timestamp validation', () => {
    test('validates format, version, source_schema and timestamp format', () => {
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({ format: 'wrong-format' }))).toThrow(/format must be gaia-sensor-logical-series/);
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({ version: 1 }))).toThrow(/version must be 2/);
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({ source_schema: 9 }))).toThrow(/source_schema must be 10/);
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({ generated_at: '2026-08-31T12:00:00Z' }))).toThrow(/exact ISO timestamp in UTC millisecond format/);
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({ generated_at: '2026-02-30T12:00:00.000Z' }))).toThrow(/exact ISO timestamp/);
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({ generated_at: '2026-99-99T99:99:99.999Z' }))).toThrow(/exact ISO timestamp/);
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({ generated_at: 12345 }))).toThrow(/exact ISO timestamp/);
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({ document_sha256: '0'.repeat(64) }))).toThrow(/document_sha256 mismatch/);
    });

    test('validates array bounds for all sections', () => {
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({ series: 'not-array' }))).toThrow(/series array must have/);
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({ name_events: 'not-array' }))).toThrow(/name_events array must have/);
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({ rename_requests: 'not-array' }))).toThrow(/rename_requests array must have/);
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({ purpose_events: 'not-array' }))).toThrow(/purpose_events array must have/);
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({ purpose_requests: 'not-array' }))).toThrow(/purpose_requests array must have/);
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({ name_reservations: 'not-array' }))).toThrow(/name_reservations array must have/);
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({ memberships: 'not-array' }))).toThrow(/memberships array must have/);

      const overSeries = new Array(4097).fill(buildSeriesEntry());
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({ series: overSeries }))).toThrow(/series array must have <= 4096 entries/);
      const overArray = new Array(16385).fill({});
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({ name_events: overArray }))).toThrow(/name_events array must have <= 16384 entries/);
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({ rename_requests: overArray }))).toThrow(/rename_requests array must have <= 16384 entries/);
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({ purpose_events: overArray }))).toThrow(/purpose_events array must have <= 16384 entries/);
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({ purpose_requests: overArray }))).toThrow(/purpose_requests array must have <= 16384 entries/);
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({ name_reservations: overArray }))).toThrow(/name_reservations array must have <= 16384 entries/);
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({ memberships: overArray }))).toThrow(/memberships array must have <= 16384 entries/);
    });

    test('rejects unexpected keys in root and entries', () => {
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({ extra_field: true }))).toThrow(/unexpected keys/);
      expect(() => canonicalCompanionArchiveV2(null)).toThrow(/Invalid companion archive input/);
      expect(() => canonicalCompanionArchiveV2([])).toThrow(/Invalid companion archive input/);
    });

    test('rejects documents exceeding MAX_DOCUMENT_BYTES in canonicalCompanionArchiveV2', () => {
      const largeSeries = [];
      const largeRes = [];
      const largeMem = [];
      for (let i = 0; i < 3500; i += 1) {
        const hex = i.toString(16).padStart(64, '0');
        const s = buildSeriesEntry({
          series_id: hex, recorded_label: `lbl-${i}`,
          name: `Sensor-${i.toString().padStart(6, '0')}`, purpose: `Purp-${i}`
        });
        largeSeries.push(s);
        largeRes.push(buildReservation({ series_id: hex, terrarium_id: 'enclosure-a', name: s.name }));
        largeMem.push(buildMembership({ series_id: hex, producer_id: `prod-${i}`, recorded_label: s.recorded_label }));
      }
      largeRes.sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)));
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: largeSeries, name_reservations: largeRes, memberships: largeMem
      }))).toThrow(expect.objectContaining({ code: 'SENSOR_LOGICAL_IMPORT_SIZE_EXCEEDED' }));
    });
  });

  describe('Sorting and UTF-8 ordering', () => {
    test('enforces strict UTF-8 ordering for series, name_events, rename_requests, purpose_events, purpose_requests, reservations, memberships', () => {
      const s1 = buildSeriesEntry({ series_id: sid1, recorded_label: 'l1', name: 'Temperature Main' });
      const s2 = buildSeriesEntry({ series_id: sid2, recorded_label: 'l2', name: 'Temperature Secondary' });
      const res1 = buildReservation({ series_id: sid1, terrarium_id: 'enclosure-a', name: 'Temperature Main' });
      const res2 = buildReservation({ series_id: sid2, terrarium_id: 'enclosure-a', name: 'Temperature Secondary' });
      const mem1 = buildMembership({ series_id: sid1, producer_id: 'prod-1', recorded_label: 'l1' });
      const mem2 = buildMembership({ series_id: sid2, producer_id: 'prod-2', recorded_label: 'l2' });

      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: [s2, s1], name_reservations: [res1, res2], memberships: [mem1, mem2]
      }))).toThrow(/series must be sorted strictly/);

      const dupScopeS2 = buildSeriesEntry({ series_id: sid2, recorded_label: 'l1' });
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: [s1, dupScopeS2], name_reservations: [res1, res2], memberships: [mem1, mem2]
      }))).toThrow(/series identities and scopes must be unique/);

      const ne1 = buildNameEvent({ event_id: 'nevt-1', series_id: sid1, prior_version: 1, new_version: 2 });
      const ne2 = buildNameEvent({ event_id: 'nevt-2', series_id: sid1, prior_name: 'Temperature Primary', new_name: 'Temperature Final', prior_version: 2, new_version: 3, operation_id: opId2 });
      const rr1 = buildRenameRequest({ operation_id: opId1, series_id: sid1, name: 'Temperature Primary', name_version: 2 });
      const rr2 = buildRenameRequest({ operation_id: opId2, series_id: sid1, name: 'Temperature Final', name_version: 3 });
      const s1Updated = buildSeriesEntry({ name: 'Temperature Final', name_version: 3 });
      const resUpdated = [
        buildReservation({ name: 'Temperature Final' }),
        buildReservation({ name: 'Temperature Main' }),
        buildReservation({ name: 'Temperature Primary' })
      ];

      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: [s1Updated], name_events: [ne2, ne1], rename_requests: [rr1, rr2], name_reservations: resUpdated
      }))).toThrow(/name_events must be sorted/);

      const neSameVerA = buildNameEvent({ event_id: 'nevt-a', new_version: 2 });
      const neSameVerB = buildNameEvent({ event_id: 'nevt-b', new_version: 2 });
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: [s1Updated], name_events: [neSameVerB, neSameVerA], name_reservations: resUpdated
      }))).toThrow(/name_events must be sorted/);

      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: [s1Updated], name_events: [ne1, ne2], rename_requests: [rr2, rr1], name_reservations: resUpdated
      }))).toThrow(/rename_requests must be sorted/);

      const pe1 = buildPurposeEvent({ event_id: 'pevt-1', series_id: sid1, prior_version: 1, new_version: 2, prior_purpose: 'temperature', new_purpose: 'temp-1', operation_id: opId1 });
      const pe2 = buildPurposeEvent({ event_id: 'pevt-2', series_id: sid1, prior_version: 2, new_version: 3, prior_purpose: 'temp-1', new_purpose: 'temp-2', operation_id: opId2 });
      const pr1 = buildPurposeRequest({ operation_id: opId1, series_id: sid1, base_purpose_version: 1, purpose_version: 2, purpose: 'temp-1' });
      const pr2 = buildPurposeRequest({ operation_id: opId2, series_id: sid1, base_purpose_version: 2, purpose_version: 3, purpose: 'temp-2' });
      const s1PurpUpdated = buildSeriesEntry({ purpose: 'temp-2', purpose_version: 3 });

      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: [s1PurpUpdated], purpose_events: [pe2, pe1], purpose_requests: [pr1, pr2]
      }))).toThrow(/purpose_events must be sorted/);

      const peSameVerA = buildPurposeEvent({ event_id: 'pevt-a', new_version: 2 });
      const peSameVerB = buildPurposeEvent({ event_id: 'pevt-b', new_version: 2 });
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: [s1PurpUpdated], purpose_events: [peSameVerB, peSameVerA]
      }))).toThrow(/purpose_events must be sorted/);

      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: [s1PurpUpdated], purpose_events: [pe1, pe2], purpose_requests: [pr2, pr1]
      }))).toThrow(/purpose_requests must be sorted/);

      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: [s1, s2], name_reservations: [res2, res1], memberships: [mem1, mem2]
      }))).toThrow(/name_reservations must be sorted/);

      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: [s1, s2], name_reservations: [res1, res2], memberships: [mem1, mem2]
      }))).not.toThrow();

      const s1Z = buildSeriesEntry({ series_id: sid1, terrarium_id: 'enclosure-a', name: 'Z', recorded_label: 'l1' });
      const resDiffTerra1 = buildReservation({ series_id: sid1, terrarium_id: 'enclosure-a', name: 'Z' });
      const resDiffTerra2 = buildReservation({ series_id: sid2, terrarium_id: 'enclosure-b', name: 'A' });
      const s2DiffTerra = buildSeriesEntry({ series_id: sid2, terrarium_id: 'enclosure-b', name: 'A', recorded_label: 'l2' });
      const mem2DiffTerra = buildMembership({ series_id: sid2, terrarium_id: 'enclosure-b', producer_id: 'prod-2', recorded_label: 'l2' });
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: [s1Z, s2DiffTerra], name_reservations: [resDiffTerra1, resDiffTerra2], memberships: [mem1, mem2DiffTerra]
      }))).not.toThrow();

      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: [s1, s2], name_reservations: [res1, res2], memberships: [mem2, mem1]
      }))).toThrow(/memberships must be sorted/);

      const memSameSid1 = buildMembership({ series_id: sid1, producer_id: 'prod-1', recorded_label: 'l1' });
      const memSameSid2 = buildMembership({ series_id: sid1, producer_id: 'prod-2', recorded_label: 'l1' });
      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: [s1], name_reservations: [res1], memberships: [memSameSid1, memSameSid2]
      }))).not.toThrow();

      expect(() => canonicalCompanionArchiveV2(buildArchiveV2({
        series: [s1], name_reservations: [res1], memberships: [memSameSid2, memSameSid1]
      }))).toThrow(/memberships must be sorted/);
    });
  });

});
