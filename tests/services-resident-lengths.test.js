'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createResidentLengthsService } = require('../lib/services/resident-lengths');
const { createResidentLifecycleService } = require('../lib/services/resident-lifecycle');
const { contextEpoch } = require('../lib/occupancy-authority');
const { readLengthEvents, projectResidentLengths } = require('../lib/resident-length-ledger');

const roots = [];
afterEach(() => {
  jest.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const id = n => `123e4567-e89b-42d3-a456-${String(n).padStart(12, '0')}`;

function setup(overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lengths-'));
  roots.push(root);
  const p = {
    terrariumId: 'Habitat_1',
    notesDir: root,
    baselineJsonFile: path.join(root, 'enclosure_baseline.json')
  };
  const authority = {
    schema_version: 1,
    installation_timezone: 'UTC',
    residents: [
      { id: 'resident', name: 'Resident', species: 'Example', active: true },
      { id: 'archived', name: 'Former resident', species: 'Example', active: false }
    ],
    primary_resident_id: 'resident',
    periods: [
      { resident_id: 'archived', start_at: '2025-01-01T00:00:00Z', end_at: '2026-01-01T00:00:00Z' },
      { resident_id: 'resident', start_at: '2026-01-01T00:00:00Z', end_at: null }
    ],
    provenance: { source: 'test' }
  };
  authority.context_epoch = contextEpoch(authority);
  fs.writeFileSync(p.baselineJsonFile, JSON.stringify(authority));
  const lifecycle = createResidentLifecycleService({ fs });
  const deps = {
    fs,
    path,
    crypto,
    now: () => new Date('2026-10-02T12:00:00Z'),
    loadAuthority: lifecycle.load,
    assertRepairClearLocked: lifecycle.assertRepairClearLocked,
    resolveScope: () => p,
    authorize: () => ({ kind: 'keeper', label: 'Keeper' }),
    restoreBlocked: () => false,
    installationTimezone: 'UTC',
    withDemoFence: (_p, work) => work(),
    ...overrides
  };
  const service = createResidentLengthsService(deps);
  const body = {
    operation_id: id(1),
    context_epoch: authority.context_epoch,
    measurement_type: 'svl',
    measurement_label: null,
    source_value: '120.50',
    source_unit: 'mm',
    measured_date: '2026-06-01'
  };
  const input = { request: {}, query: { terrarium: p.terrariumId, resident_id: 'resident' }, body };
  const ledger = path.join(root, 'care/resident-lengths.jsonl');
  return { root, p, authority, lifecycle, service, input, body, ledger, deps };
}

describe('resident-lengths service', () => {
  test('absent ledger returns metadata-only with series list; preference defaults to mm and leaves baseline untouched', async () => {
    const s = setup();
    const baseline = fs.readFileSync(s.p.baselineJsonFile);
    const meta = await s.service.history(s.input);
    expect(meta).toMatchObject({
      items: [],
      records: [],
      total: 0,
      bounds: null,
      preferred_unit: 'mm',
      series_key: null,
      series: []
    });

    await s.service.preference({ ...s.input, body: { context_epoch: s.body.context_epoch, unit: 'in' } });
    expect((await s.service.history(s.input)).preferred_unit).toBe('in');
    expect(fs.existsSync(s.ledger)).toBe(false);
    expect(fs.readFileSync(s.p.baselineJsonFile)).toEqual(baseline);
  });

  test('exact hash snapshot caching isolates namespaces and serves detached DTOs', async () => {
    const parseEvents = jest.fn(readLengthEvents);
    const projectEvents = jest.fn(projectResidentLengths);
    const s = setup({ parseEvents, projectEvents });
    await s.service.record(s.input);
    parseEvents.mockClear();
    projectEvents.mockClear();

    const read = jest.spyOn(fs, 'readSync');
    const first = await s.service.history({ ...s.input, query: { ...s.input.query, series: 'svl' } });
    first.items[0].actor.label = 'tampered';
    first.records[0].source_value = '999';
    const calls = read.mock.calls.length;

    const second = await s.service.history({ ...s.input, query: { ...s.input.query, series: 'svl' } });
    expect(read.mock.calls.length).toBeGreaterThan(calls);
    expect(second.items[0].actor.label).toBe('Keeper');
    expect(second.records[0].source_value).toBe('120.50');

    expect(parseEvents).toHaveBeenCalledTimes(1);
    expect(projectEvents).toHaveBeenCalledTimes(1);

    // Invalidate on record
    await s.service.record({
      ...s.input,
      body: { ...s.body, operation_id: id(2), measured_date: '2026-06-02' }
    });
    const updated = await s.service.history({ ...s.input, query: { ...s.input.query, series: 'svl' } });
    expect(updated.total).toBe(2);
    expect(parseEvents).toHaveBeenCalledTimes(2);
  });

  test('external file mutation rejects stale requested revision with 409', async () => {
    const s = setup();
    await s.service.record(s.input);
    const first = await s.service.history(s.input);
    const before = fs.readFileSync(s.ledger);
    const stat = fs.statSync(s.ledger);

    const changed = before.toString().replace('120.50', '130.50').replace('"millimetres":"120.5"', '"millimetres":"130.5"');
    fs.writeFileSync(s.ledger, changed);
    fs.utimesSync(s.ledger, stat.atime, stat.mtime);

    await expect(s.service.history({
      ...s.input,
      query: { ...s.input.query, series: 'svl', revision: first.revision }
    })).rejects.toMatchObject({ code: 'LENGTH_HISTORY_CHANGED', status: 409 });
  });

  test('exact idempotent UUID replay succeeds at capacity, while new append fails with 413', async () => {
    const s = setup();
    await s.service.record(s.input);
    const record = fs.readFileSync(s.ledger);
    const max = 45 * 1024 * 1024;
    const padding = Buffer.alloc(max - record.length, 32);
    for (let i = 64000; i < padding.length; i += 64000) padding[i] = 10;
    padding[padding.length - 1] = 10;
    fs.writeFileSync(s.ledger, Buffer.concat([padding, record]));

    const before = fs.readFileSync(s.ledger);
    const replay = await s.service.record(s.input);
    expect(replay.replayed).toBe(true);

    await expect(s.service.record({
      ...s.input,
      body: { ...s.body, operation_id: id(2), measured_date: '2026-06-02' }
    })).rejects.toMatchObject({ code: 'LENGTH_LEDGER_CAPACITY', status: 413 });
    expect(fs.readFileSync(s.ledger).equals(before)).toBe(true);
  });

  test('payload modification with reused UUID returns 409 operation conflict', async () => {
    const s = setup();
    await s.service.record(s.input);
    // Modified value
    await expect(s.service.record({
      ...s.input,
      body: { ...s.body, source_value: '120.60' }
    })).rejects.toMatchObject({ code: 'LENGTH_OPERATION_CONFLICT', status: 409 });
    // Modified unit
    await expect(s.service.record({
      ...s.input,
      body: { ...s.body, source_unit: 'cm' }
    })).rejects.toMatchObject({ code: 'LENGTH_OPERATION_CONFLICT', status: 409 });
    // Modified note
    await expect(s.service.record({
      ...s.input,
      body: { ...s.body, note: 'different note' }
    })).rejects.toMatchObject({ code: 'LENGTH_OPERATION_CONFLICT', status: 409 });
  });

  test('stale context epoch returns 409 epoch conflict before replay', async () => {
    const s = setup();
    await s.service.record(s.input);
    await expect(s.service.record({
      ...s.input,
      body: { ...s.body, context_epoch: '0'.repeat(64) }
    })).rejects.toMatchObject({ code: 'LENGTH_EPOCH_CONFLICT', status: 409 });
  });

  test('date conflict on same resident, date and series returns 409; different series on same date succeeds', async () => {
    const s = setup();
    await s.service.record(s.input);

    // Same series and date with different operation ID -> conflict
    await expect(s.service.record({
      ...s.input,
      body: { ...s.body, operation_id: id(2) }
    })).rejects.toMatchObject({ code: 'LENGTH_DATE_CONFLICT', status: 409 });

    // Different series ('total') on same date -> succeeds!
    const totalRec = await s.service.record({
      ...s.input,
      body: {
        ...s.body,
        operation_id: id(3),
        measurement_type: 'total',
        measurement_label: null
      }
    });
    expect(totalRec.record.series_key).toBe('total');
  });

  test('label conflict rule rejects case collisions for other series on active leaves', async () => {
    const s = setup();
    await s.service.record({
      ...s.input,
      body: {
        ...s.body,
        operation_id: id(1),
        measurement_type: 'other',
        measurement_label: 'Tail',
        measured_date: '2026-06-01'
      }
    });

    // Submitting 'tail' with different case -> 409 conflict
    await expect(s.service.record({
      ...s.input,
      body: {
        ...s.body,
        operation_id: id(2),
        measurement_type: 'other',
        measurement_label: 'tail',
        measured_date: '2026-06-02'
      }
    })).rejects.toMatchObject({ code: 'LENGTH_LABEL_CONFLICT', status: 409 });
  });

  test('correction allows series transition and preserves full amendment chain in history and export', async () => {
    const s = setup();
    // 1. Initial SVL measurement
    await s.service.record(s.input);

    // 2. Correction changing measurement type from svl to other
    const correction = await s.service.record({
      ...s.input,
      recordId: id(1),
      body: {
        operation_id: id(2),
        context_epoch: s.authority.context_epoch,
        measurement_type: 'other',
        measurement_label: 'Tail',
        source_value: '50.00',
        source_unit: 'mm',
        measured_date: '2026-06-01',
        note: 'Corrected to tail measurement'
      }
    });
    expect(correction.record.corrects).toBe(id(1));
    expect(correction.record.series_key).toBe('other:Tail');

    // Querying series 'other:Tail' includes row 2 as item, and both row 1 and row 2 in records!
    const hist = await s.service.history({
      ...s.input,
      query: { ...s.input.query, series: 'other:Tail' }
    });
    expect(hist.items).toHaveLength(1);
    expect(hist.items[0].record_id).toBe(id(2));
    expect(hist.records).toHaveLength(2);
    expect(hist.records[0]).toMatchObject({ record_id: id(1), measurement_type: 'svl', effective: false });
    expect(hist.records[1]).toMatchObject({ record_id: id(2), measurement_type: 'other', effective: true });

    // SVL series is now empty
    const svlHist = await s.service.history({
      ...s.input,
      query: { ...s.input.query, series: 'svl' }
    });
    expect(svlHist.items).toHaveLength(0);
    expect(svlHist.total).toBe(0);

    // Old SVL date is now free to receive a new create
    await s.service.record({
      ...s.input,
      body: {
        ...s.body,
        operation_id: id(3),
        measurement_type: 'svl',
        measurement_label: null,
        measured_date: '2026-06-01'
      }
    });

    // Complete export includes all series and records
    const exp = await s.service.exportHistory(s.input);
    expect(exp.body.items).toHaveLength(2); // row 2 (other:Tail) and row 3 (svl)
    expect(exp.body.records).toHaveLength(3);
    expect(exp.body.series).toHaveLength(2);
    // Series sorting: svl first, other second
    expect(exp.body.series[0].series_key).toBe('svl');
    expect(exp.body.series[1].series_key).toBe('other:Tail');
  });

  test('pagination and date lookup semantics', async () => {
    const s = setup();
    await s.service.record(s.input);
    await s.service.record({
      ...s.input,
      body: { ...s.body, operation_id: id(2), measured_date: '2026-06-02' }
    });

    // offset without series fails with 400
    await expect(s.service.history({
      ...s.input,
      query: { ...s.input.query, offset: '1' }
    })).rejects.toMatchObject({ code: 'LENGTH_INVALID_PAGE', status: 400 });

    // measured_date without series fails with 400
    await expect(s.service.history({
      ...s.input,
      query: { ...s.input.query, measured_date: '2026-06-01' }
    })).rejects.toMatchObject({ code: 'LENGTH_INVALID_PAGE', status: 400 });

    // Page 1 with series
    const page1 = await s.service.history({
      ...s.input,
      query: { ...s.input.query, series: 'svl', limit: '1' }
    });
    expect(page1.items).toHaveLength(1);
    expect(page1.next_offset).toBe(1);

    // Page 2 requires revision
    await expect(s.service.history({
      ...s.input,
      query: { ...s.input.query, series: 'svl', limit: '1', offset: '1' }
    })).rejects.toMatchObject({ code: 'LENGTH_REVISION_REQUIRED', status: 400 });

    const page2 = await s.service.history({
      ...s.input,
      query: { ...s.input.query, series: 'svl', limit: '1', offset: '1', revision: page1.revision }
    });
    expect(page2.items).toHaveLength(1);
    expect(page2.next_offset).toBeNull();

    // Direct date lookup
    const lookup = await s.service.history({
      ...s.input,
      query: { ...s.input.query, series: 'svl', measured_date: '2026-06-02' }
    });
    expect(lookup.items).toHaveLength(1);
    expect(lookup.items[0].measured_date).toBe('2026-06-02');
    expect(lookup.limit).toBe(1);

    // Date lookup combined with limit or offset throws 400
    await expect(s.service.history({
      ...s.input,
      query: { ...s.input.query, series: 'svl', measured_date: '2026-06-02', limit: '1' }
    })).rejects.toMatchObject({ code: 'LENGTH_INVALID_PAGE' });
  });

  test('occupancy check rejects dates outside residency; future dates rejected', async () => {
    const s = setup();
    // Future date
    await expect(s.service.record({
      ...s.input,
      body: { ...s.body, measured_date: '2026-11-01' }
    })).rejects.toMatchObject({ code: 'LENGTH_FUTURE_DATE', status: 400 });

    // Date before occupancy start
    await expect(s.service.record({
      ...s.input,
      body: { ...s.body, measured_date: '2025-06-01' }
    })).rejects.toMatchObject({ code: 'LENGTH_OUTSIDE_RESIDENCY', status: 409 });

    // Archived resident occupied in 2025
    const archivedInput = {
      ...s.input,
      query: { ...s.input.query, resident_id: 'archived' },
      body: { ...s.body, measured_date: '2025-06-01' }
    };
    const rec = await s.service.record(archivedInput);
    expect(rec.record.resident_id).toBe('archived');
  });

  test('concurrent amendments have exactly one winner', async () => {
    const s = setup();
    await s.service.record(s.input);
    const amend = n => ({
      ...s.input,
      recordId: id(1),
      body: { ...s.body, operation_id: id(n), source_value: String(120 + n) }
    });
    const results = await Promise.allSettled([s.service.record(amend(2)), s.service.record(amend(3))]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find(r => r.status === 'rejected').reason.status).toBe(409);
  });

  test('CSV export generates correct header, escaped cells and formatting', async () => {
    const s = setup();
    await s.service.record({
      ...s.input,
      body: { ...s.body, note: '=2+2' }
    });
    const csv = await s.service.exportHistory({
      ...s.input,
      query: { ...s.input.query, format: 'csv' }
    });
    expect(csv.format).toBe('csv');
    expect(csv.body).toContain('record_id,root_record_id,corrects');
    expect(csv.body).toContain('"\'=2+2"');
  });

  test('sorts series list with svl, total and alphabetical other series', async () => {
    const s = setup();
    // Record svl
    await s.service.record(s.input);
    // Record total
    await s.service.record({
      ...s.input,
      body: { ...s.body, operation_id: id(2), measurement_type: 'total', measurement_label: null }
    });
    // Record other:Alpha first
    await s.service.record({
      ...s.input,
      body: { ...s.body, operation_id: id(3), measurement_type: 'other', measurement_label: 'Alpha' }
    });
    // Record other:Zebra second
    await s.service.record({
      ...s.input,
      body: { ...s.body, operation_id: id(4), measurement_type: 'other', measurement_label: 'Zebra' }
    });

    const meta = await s.service.history(s.input);
    const keys = meta.series.map(row => row.series_key);
    expect(keys).toEqual(['svl', 'total', 'other:Alpha', 'other:Zebra']);

    // Also test another resident with other:Zebra recorded first then other:Alpha
    const r2Input = { ...s.input, query: { ...s.input.query, resident_id: 'archived' } };
    await s.service.record({
      ...r2Input,
      body: { ...s.body, operation_id: id(5), measured_date: '2025-06-01', measurement_type: 'other', measurement_label: 'Zebra' }
    });
    await s.service.record({
      ...r2Input,
      body: { ...s.body, operation_id: id(6), measured_date: '2025-06-02', measurement_type: 'other', measurement_label: 'Alpha' }
    });
    const r2Meta = await s.service.history(r2Input);
    expect(r2Meta.series.map(row => row.series_key)).toEqual(['other:Alpha', 'other:Zebra']);

    // Calling history with undefined query exercises fallback
    await expect(s.service.history({ ...s.input, query: undefined }))
      .rejects.toMatchObject({ code: 'LENGTH_SCOPE_REQUIRED', status: 400 });
  });

  test('rejects invalid page options and query arguments', async () => {
    const s = setup();
    await expect(s.service.history({
      ...s.input,
      query: { ...s.input.query, series: '' }
    })).rejects.toMatchObject({ code: 'LENGTH_INVALID_PAGE', status: 400 });

    await expect(s.service.history({
      ...s.input,
      query: { ...s.input.query, series: ['svl'] }
    })).rejects.toMatchObject({ code: 'LENGTH_INVALID_PAGE', status: 400 });

    await expect(s.service.history({
      ...s.input,
      query: { ...s.input.query, series: 'svl', limit: '0' }
    })).rejects.toMatchObject({ code: 'LENGTH_INVALID_PAGE', status: 400 });

    await expect(s.service.history({
      ...s.input,
      query: { ...s.input.query, series: 'svl', limit: 'abc' }
    })).rejects.toMatchObject({ code: 'LENGTH_INVALID_PAGE', status: 400 });

    await expect(s.service.history({
      ...s.input,
      query: { ...s.input.query, series: 'svl', limit: '99999' }
    })).rejects.toMatchObject({ code: 'LENGTH_INVALID_PAGE', status: 400 });

    await expect(s.service.history({
      ...s.input,
      query: { ...s.input.query, series: 'svl', revision: 'invalid-hex' }
    })).rejects.toMatchObject({ code: 'LENGTH_INVALID_PAGE', status: 400 });

    // Unknown or malformed series keys return 400 LENGTH_INVALID_PAGE
    await expect(s.service.history({
      ...s.input,
      query: { ...s.input.query, series: 'banana' }
    })).rejects.toMatchObject({ code: 'LENGTH_INVALID_PAGE', status: 400 });

    await expect(s.service.history({
      ...s.input,
      query: { ...s.input.query, series: 'other:\tbad' }
    })).rejects.toMatchObject({ code: 'LENGTH_INVALID_PAGE', status: 400 });

    // Valid read series key with empty history returns 200 and empty projection
    const emptySeries = await s.service.history({
      ...s.input,
      query: { ...s.input.query, series: 'other:Tail' }
    });
    expect(emptySeries).toMatchObject({
      series_key: 'other:Tail',
      items: [],
      records: [],
      total: 0,
      bounds: null
    });

    // Absent series with any offset (even '0' or 0) returns 400 LENGTH_INVALID_PAGE
    await expect(s.service.history({
      ...s.input,
      query: { ...s.input.query, offset: '0' }
    })).rejects.toMatchObject({ code: 'LENGTH_INVALID_PAGE', status: 400 });

    await expect(s.service.history({
      ...s.input,
      query: { ...s.input.query, offset: 0 }
    })).rejects.toMatchObject({ code: 'LENGTH_INVALID_PAGE', status: 400 });
  });

  test('rejects invalid request body shapes, extra keys, and invalid note content', async () => {
    const s = setup();
    // null body
    await expect(s.service.record({ ...s.input, body: null }))
      .rejects.toMatchObject({ code: 'LENGTH_INVALID_REQUEST', status: 400 });

    // array body
    await expect(s.service.record({ ...s.input, body: [] }))
      .rejects.toMatchObject({ code: 'LENGTH_INVALID_REQUEST', status: 400 });

    // missing required field
    const missingField = { ...s.body };
    delete missingField.source_value;
    await expect(s.service.record({ ...s.input, body: missingField }))
      .rejects.toMatchObject({ code: 'LENGTH_INVALID_REQUEST', status: 400 });

    // extra unrecognized field
    await expect(s.service.record({ ...s.input, body: { ...s.body, extra_prop: 123 } }))
      .rejects.toMatchObject({ code: 'LENGTH_INVALID_REQUEST', status: 400 });

    // invalid operation_id
    await expect(s.service.record({ ...s.input, body: { ...s.body, operation_id: 'bad-uuid' } }))
      .rejects.toMatchObject({ code: 'LENGTH_INVALID_REQUEST', status: 400 });

    // invalid correction ID
    await expect(s.service.record({ ...s.input, recordId: 'bad-uuid', body: { ...s.body, operation_id: id(2) } }))
      .rejects.toMatchObject({ code: 'LENGTH_INVALID_REQUEST', status: 400 });

    // invalid note (controls or >4000 bytes)
    await expect(s.service.record({ ...s.input, body: { ...s.body, note: 'control\u0000' } }))
      .rejects.toMatchObject({ code: 'LENGTH_INVALID_NOTE', status: 400 });
    await expect(s.service.record({ ...s.input, body: { ...s.body, note: 'a'.repeat(4001) } }))
      .rejects.toMatchObject({ code: 'LENGTH_INVALID_NOTE', status: 400 });
    await expect(s.service.record({ ...s.input, body: { ...s.body, note: 123 } }))
      .rejects.toMatchObject({ code: 'LENGTH_INVALID_NOTE', status: 400 });

    // correction target not found in effective items
    await expect(s.service.record({ ...s.input, recordId: id(99), body: { ...s.body, operation_id: id(2) } }))
      .rejects.toMatchObject({ code: 'LENGTH_CORRECTION_CONFLICT', status: 409 });

    // invalid measurement type returns LENGTH_INVALID_TYPE (400)
    await expect(s.service.record({
      ...s.input,
      body: { ...s.body, operation_id: id(2), measurement_type: 'invalid' }
    })).rejects.toMatchObject({ code: 'LENGTH_INVALID_TYPE', status: 400 });
  });

  test('exact replay of structurally valid historic label survives write policy drift and operates across lifecycle', async () => {
    const s = setup();
    const nonNfcLabel = 'e\u0301'; // Decomposed NFD 'é' - structurally valid 1-40 codepoints, no controls, but write-invalid
    const seededBody = {
      operation_id: id(50),
      context_epoch: s.authority.context_epoch,
      measurement_type: 'other',
      measurement_label: nonNfcLabel,
      source_value: '100.00',
      source_unit: 'mm',
      measured_date: '2026-06-05'
    };
    const { stableLengthPayload } = require('../lib/resident-length-values');
    const fingerprint = s.deps.crypto.createHash('sha256').update(
      stableLengthPayload({ body: seededBody, corrects: null, resident_id: 'resident', terrarium_id: s.p.terrariumId })
    ).digest('hex');

    const seededRow = {
      version: 1,
      type: 'resident_length',
      record_id: id(50),
      corrects: null,
      terrarium_id: s.p.terrariumId,
      resident_id: 'resident',
      context_epoch: s.authority.context_epoch,
      measurement_type: 'other',
      measurement_label: nonNfcLabel,
      series_key: `other:${nonNfcLabel}`,
      source_value: '100.00',
      source_unit: 'mm',
      millimetres: '100',
      measured_date: '2026-06-05',
      entered_at: '2026-06-05T12:00:00.000Z',
      note: '',
      actor: { kind: 'keeper', label: 'Keeper' },
      request_hash: fingerprint
    };

    fs.mkdirSync(path.dirname(s.ledger), { recursive: true });
    fs.writeFileSync(s.ledger, JSON.stringify(seededRow) + '\n');

    // 1. Same UUID and epoch exactly REPLAYS with 200 without failing write-time NFC validation
    const replay = await s.service.record({ ...s.input, body: seededBody });
    expect(replay).toEqual({ record: seededRow, replayed: true });

    // 2. Same UUID with changed body returns 409 LENGTH_OPERATION_CONFLICT
    await expect(s.service.record({ ...s.input, body: { ...seededBody, note: 'modified note' } }))
      .rejects.toMatchObject({ code: 'LENGTH_OPERATION_CONFLICT', status: 409 });

    // 3. Stale epoch returns 409 LENGTH_EPOCH_CONFLICT before replay
    await expect(s.service.record({ ...s.input, body: { ...seededBody, context_epoch: '0'.repeat(64) } }))
      .rejects.toMatchObject({ code: 'LENGTH_EPOCH_CONFLICT', status: 409 });

    // 4. NEW submission with the same now-write-invalid non-NFC label returns 400 LENGTH_INVALID_LABEL
    await expect(s.service.record({ ...s.input, body: { ...seededBody, operation_id: id(51) } }))
      .rejects.toMatchObject({ code: 'LENGTH_INVALID_LABEL', status: 400 });

    // 5. Supersede seeded row with a valid correction
    await s.service.record({
      ...s.input,
      recordId: id(50),
      body: {
        operation_id: id(52),
        context_epoch: s.authority.context_epoch,
        measurement_type: 'svl',
        measurement_label: null,
        source_value: '110',
        source_unit: 'mm',
        measured_date: '2026-06-05'
      }
    });

    // 6. Exact replay of superseded leaf id(50) still succeeds with 200 before current-leaf check
    const replaySuperseded = await s.service.record({ ...s.input, body: seededBody });
    expect(replaySuperseded).toEqual({ record: seededRow, replayed: true });
  });

  test('handles corrupt preference files and validates preference mutation payload', async () => {
    const s = setup();
    const prefFile = path.join(s.root, 'care/resident-length-preferences.json');
    fs.mkdirSync(path.dirname(prefFile), { recursive: true });

    // unparseable JSON on disk
    fs.writeFileSync(prefFile, 'invalid json');
    await expect(s.service.history(s.input))
      .rejects.toMatchObject({ code: 'LENGTH_PREFERENCE_UNAVAILABLE', status: 503 });

    // invalid preference schema on disk
    fs.writeFileSync(prefFile, JSON.stringify({ version: 2, residents: {} }));
    await expect(s.service.history(s.input))
      .rejects.toMatchObject({ code: 'LENGTH_PREFERENCE_UNAVAILABLE', status: 503 });

    fs.unlinkSync(prefFile);

    // invalid PUT preference body
    await expect(s.service.preference({ ...s.input, body: null }))
      .rejects.toMatchObject({ code: 'LENGTH_INVALID_PREFERENCE', status: 400 });

    await expect(s.service.preference({ ...s.input, body: { context_epoch: s.body.context_epoch, unit: 'bad' } }))
      .rejects.toMatchObject({ code: 'LENGTH_INVALID_PREFERENCE', status: 400 });

    await expect(s.service.preference({ ...s.input, body: { context_epoch: s.body.context_epoch, unit: 'cm', extra: 1 } }))
      .rejects.toMatchObject({ code: 'LENGTH_INVALID_PREFERENCE', status: 400 });
  });

  test('exportHistory rejects invalid format', async () => {
    const s = setup();
    await expect(s.service.exportHistory({
      ...s.input,
      query: { ...s.input.query, format: 'unsupported' }
    })).rejects.toMatchObject({ code: 'LENGTH_INVALID_FORMAT', status: 400 });
  });
});
