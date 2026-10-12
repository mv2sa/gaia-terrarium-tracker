'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createResidentWeightsService } = require('../lib/services/resident-weights');
const { createResidentLifecycleService } = require('../lib/services/resident-lifecycle');
const { contextEpoch } = require('../lib/occupancy-authority');
const { readWeightEvents, projectResidentWeights } = require('../lib/resident-weight-ledger');

const roots = [];
afterEach(() => { jest.restoreAllMocks(); for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
const id = n => `123e4567-e89b-42d3-a456-${String(n).padStart(12, '0')}`;
function setup(overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weights-')); roots.push(root);
  const p = { terrariumId: 'Habitat_1', notesDir: root, baselineJsonFile: path.join(root, 'enclosure_baseline.json') };
  const authority = { schema_version: 1, installation_timezone: 'UTC', residents: [{ id: 'resident', name: 'Resident', species: 'Example', active: true },
    { id: 'archived', name: 'Former resident', species: 'Example', active: false }], primary_resident_id: 'resident',
    periods: [{ resident_id: 'archived', start_at: '2025-01-01T00:00:00Z', end_at: '2026-01-01T00:00:00Z' },
      { resident_id: 'resident', start_at: '2026-01-01T00:00:00Z', end_at: null }], provenance: { source: 'test' } };
  authority.context_epoch = contextEpoch(authority);
  fs.writeFileSync(p.baselineJsonFile, JSON.stringify(authority));
  const lifecycle = createResidentLifecycleService({ fs });
  const deps = { fs, path, crypto, now: () => new Date('2026-09-01T12:00:00Z'),
    loadAuthority: lifecycle.load, assertRepairClearLocked: lifecycle.assertRepairClearLocked,
    resolveScope: () => p, authorize: () => ({ kind: 'keeper', label: 'Keeper' }), restoreBlocked: () => false,
    installationTimezone: 'UTC', withDemoFence: (_p, work) => work(), ...overrides };
  const service = createResidentWeightsService(deps);
  const body = { operation_id: id(1), context_epoch: authority.context_epoch, source_value: '42.50', source_unit: 'g',
    measured_date: '2026-06-01' };
  const input = { request: {}, query: { terrarium: p.terrariumId, resident_id: 'resident' }, body };
  const ledger = path.join(root, 'care/resident-weights.jsonl');
  return { root, p, authority, lifecycle, service, input, body, ledger, deps };
}
test('absent ledger is empty; preference creates no measurements and never changes baseline', async () => {
  const s = setup(), baseline = fs.readFileSync(s.p.baselineJsonFile);
  expect(await s.service.history(s.input)).toMatchObject({ items: [], records: [], total: 0, preferred_unit: 'g', bounds: null });
  await s.service.preference({ ...s.input, body: { context_epoch: s.body.context_epoch, unit: 'oz' } });
  expect((await s.service.history(s.input)).preferred_unit).toBe('oz');
  expect(fs.existsSync(s.ledger)).toBe(false);
  expect(fs.readFileSync(s.p.baselineJsonFile)).toEqual(baseline);
});
test('exact hash cache parses/projects once, returns detached DTOs, reads every request and keeps preferences fresh', async () => {
  const parseEvents = jest.fn(readWeightEvents), projectEvents = jest.fn(projectResidentWeights);
  const s = setup({ parseEvents, projectEvents }); await s.service.record(s.input);
  parseEvents.mockClear(); projectEvents.mockClear();
  const read = jest.spyOn(fs, 'readSync');
  const first = await s.service.history(s.input);
  first.items[0].actor.label = 'tampered'; first.records[0].source_value = '99';
  const calls = read.mock.calls.length;
  const second = await s.service.history(s.input);
  expect(read.mock.calls.length).toBeGreaterThan(calls);
  expect(second.items[0].actor.label).toBe('Keeper'); expect(second.records[0].source_value).toBe('42.50');
  const exported = await s.service.exportHistory(s.input); exported.body.items[0].note = 'tampered';
  const retry = await s.service.record(s.input); retry.record.actor.label = 'tampered';
  expect((await s.service.record(s.input)).record.actor.label).toBe('Keeper');
  await s.service.preference({ ...s.input, body: { unit: 'kg', context_epoch: s.body.context_epoch } });
  expect((await s.service.history(s.input)).preferred_unit).toBe('kg');
  expect(parseEvents).toHaveBeenCalledTimes(1); expect(projectEvents).toHaveBeenCalledTimes(1);
  await s.service.record({ ...s.input, body: { ...s.body, operation_id: id(2), measured_date: '2026-06-02' } });
  expect((await s.service.history(s.input)).total).toBe(2);
  expect(parseEvents).toHaveBeenCalledTimes(2);
});
test('same-size/mtime external change and delete/recreate cannot reuse stale revisions', async () => {
  const parseEvents = jest.fn(readWeightEvents), projectEvents = jest.fn(projectResidentWeights);
  const s = setup({ parseEvents, projectEvents }); await s.service.record(s.input);
  const first = await s.service.history(s.input); parseEvents.mockClear();
  const before = fs.readFileSync(s.ledger), stat = fs.statSync(s.ledger);
  const changed = before.toString().replace('42.50', '43.50').replace('"grams":"42.5"', '"grams":"43.5"');
  expect(Buffer.byteLength(changed)).toBe(before.length);
  fs.writeFileSync(s.ledger, changed); fs.utimesSync(s.ledger, stat.atime, stat.mtime);
  await expect(s.service.history({ ...s.input, query: { ...s.input.query, revision: first.revision } })).rejects.toMatchObject({ code: 'WEIGHT_HISTORY_CHANGED' });
  expect(parseEvents).not.toHaveBeenCalled();
  expect((await s.service.history(s.input)).items[0].source_value).toBe('43.50');
  fs.unlinkSync(s.ledger); expect((await s.service.history(s.input)).total).toBe(0);
  fs.writeFileSync(s.ledger, before);
  expect((await s.service.history(s.input)).revision).toBe(first.revision);
  expect(parseEvents).toHaveBeenCalledTimes(3);
});
test('cache namespaces isolate roots, demo generations and authority epochs; auth/restore checks precede hits', async () => {
  const parseEvents = jest.fn(readWeightEvents), projectEvents = jest.fn(projectResidentWeights);
  let allowed = true, blocked = false, epoch = 'a'.repeat(64), selected;
  const s = setup({ parseEvents, projectEvents, resolveScope: () => selected,
    authorize: () => { if (!allowed) throw new Error('revoked'); return { kind: 'keeper', label: 'Keeper' }; },
    restoreBlocked: () => blocked, loadAuthority: () => ({ ...s.authority, context_epoch: epoch }) });
  selected = s.p;
  const open = jest.spyOn(fs, 'openSync');
  await s.service.history(s.input); await s.service.history(s.input);
  expect(parseEvents).toHaveBeenCalledTimes(1);
  allowed = false; const ledgerOpens = () => open.mock.calls.filter(([file]) => file === s.ledger).length;
  const calls = ledgerOpens();
  await expect(s.service.history(s.input)).rejects.toThrow('revoked'); expect(ledgerOpens()).toBe(calls);
  allowed = true; blocked = true;
  await expect(s.service.history(s.input)).rejects.toMatchObject({ code: 'WEIGHT_RESTORE_BLOCKED' });
  blocked = false; epoch = 'b'.repeat(64); await s.service.history(s.input);
  selected = { ...s.p, demo: true, workspaceRoot: s.root, workspaceGeneration: 'one' }; await s.service.history(s.input);
  selected.workspaceGeneration = 'two'; await s.service.history(s.input);
  const other = setup(); selected = other.p; await s.service.history(s.input);
  expect(parseEvents).toHaveBeenCalledTimes(5);
  await s.service.history({ ...s.input, query: { ...s.input.query, resident_id: 'archived' } });
  expect(parseEvents).toHaveBeenCalledTimes(5); expect(projectEvents).toHaveBeenCalledTimes(6);
});
test('exact idempotent retry at capacity still succeeds; new append fails without changing bytes', async () => {
  const s = setup(); await s.service.record(s.input);
  const record = fs.readFileSync(s.ledger), max = 45 * 1024 * 1024;
  const padding = Buffer.alloc(max - record.length, 32);
  for (let i = 64000; i < padding.length; i += 64000) padding[i] = 10;
  padding[padding.length - 1] = 10;
  fs.writeFileSync(s.ledger, Buffer.concat([padding, record]));
  const before = fs.readFileSync(s.ledger);
  expect((await s.service.record(s.input)).replayed).toBe(true);
  await expect(s.service.record({ ...s.input, body: { ...s.body, operation_id: id(2), measured_date: '2026-06-02' } })).rejects.toMatchObject({ code: 'WEIGHT_LEDGER_CAPACITY', status: 413 });
  expect(fs.readFileSync(s.ledger).equals(before)).toBe(true);
  expect((await s.service.exportHistory(s.input)).body.records).toHaveLength(1);
});
test('array operation IDs reject twice before file creation or append; array correction targets reject', async () => {
  const s = setup();
  const invalid = { ...s.input, body: { ...s.body, operation_id: [s.body.operation_id] } };
  for (let attempt = 0; attempt < 2; attempt++) {
    await expect(s.service.record(invalid)).rejects.toMatchObject({ code: 'WEIGHT_INVALID_REQUEST', status: 400 });
    expect(fs.existsSync(s.ledger)).toBe(false);
  }
  await s.service.record(s.input);
  const original = fs.readFileSync(s.ledger);
  await expect(s.service.record(invalid)).rejects.toMatchObject({ code: 'WEIGHT_INVALID_REQUEST' });
  await expect(s.service.record({ ...s.input, recordId: [s.body.operation_id], body: { ...s.body, operation_id: id(2) } }))
    .rejects.toMatchObject({ code: 'WEIGHT_INVALID_REQUEST' });
  expect(fs.readFileSync(s.ledger)).toEqual(original);
});
test.each([true, false])('invalid UTF-8 is disclosed and retained bytewise with final newline=%s', async terminated => {
  const s = setup();
  const first = await s.service.record(s.input);
  const [before, after] = JSON.stringify({ ...first.record, note: 'BADBYTE' }).split('BADBYTE');
  const invalid = Buffer.concat([Buffer.from(before), Buffer.from([255]), Buffer.from(after + (terminated ? '\n' : ''))]);
  fs.writeFileSync(s.ledger, invalid);
  expect(await s.service.history(s.input)).toMatchObject({ items: [], records: [], skipped_lines: 1 });
  expect((await s.service.exportHistory(s.input)).body).toMatchObject({ items: [], records: [], skipped_lines: 1 });
  const csv = await s.service.exportHistory({ ...s.input, query: { ...s.input.query, format: 'csv' } });
  expect(csv.body).not.toContain('\ufffd');
  expect(fs.readFileSync(s.ledger)).toEqual(invalid);
  const next = await s.service.record({ ...s.input, body: { ...s.body, operation_id: id(2), note: 'Valid Unicode 🦎' } });
  expect(fs.readFileSync(s.ledger)).toEqual(Buffer.concat([invalid, Buffer.from((terminated ? '' : '\n') + JSON.stringify(next.record) + '\n')]));
  expect(await s.service.history(s.input)).toMatchObject({ items: [{ record_id: id(2), note: 'Valid Unicode 🦎' }], skipped_lines: 1 });
});
test('durable append, exact retries and immutable correction source-pair round trip', async () => {
  const s = setup(); fs.mkdirSync(path.dirname(s.ledger));
  const prefix = Buffer.from('\n  \r\nmalformed\n{"future":true}\n'); fs.writeFileSync(s.ledger, prefix);
  const sync = jest.spyOn(fs, 'fsyncSync');
  const original = await s.service.record(s.input);
  const before = fs.readFileSync(s.ledger);
  expect(before.subarray(0, prefix.length)).toEqual(prefix);
  expect(sync).toHaveBeenCalled();
  expect(await s.service.record(s.input)).toEqual({ record: original.record, replayed: true });
  expect(fs.readFileSync(s.ledger)).toEqual(before);
  await expect(s.service.record({ ...s.input, body: { ...s.body, source_value: '0.04250', source_unit: 'kg' } })).rejects.toMatchObject({ status: 409 });
  const correction = await s.service.record({ ...s.input, recordId: id(1), body: { ...s.body, operation_id: id(2), source_value: '1.000001', source_unit: 'oz', note: '<script>"=test"</script>' } });
  expect(correction.record.grams).toBe('28.349551474523125');
  const history = await s.service.history(s.input);
  expect(history).toMatchObject({ total: 1, skipped_lines: 2, items: [{ record_id: id(2) }], records: [{ source_value: '42.50', effective: false }, { source_unit: 'oz', effective: true }] });
  const json = await s.service.exportHistory(s.input);
  expect(json.body.items).toEqual(history.items); expect(json.body.records).toEqual(history.records);
  const csv = await s.service.exportHistory({ ...s.input, query: { ...s.input.query, format: 'csv' } });
  expect(csv.body).toContain('42.50'); expect(csv.body).toContain('1.000001');
  await s.service.preference({ ...s.input, body: { unit: 'lb', context_epoch: s.body.context_epoch } });
  expect(fs.readFileSync(s.ledger).subarray(0, before.length)).toEqual(before);
});
test('unterminated old bytes gain a separator without replacing any byte', async () => {
  const s = setup(); fs.mkdirSync(path.dirname(s.ledger)); fs.writeFileSync(s.ledger, 'malformed');
  await s.service.record(s.input); expect(fs.readFileSync(s.ledger, 'utf8').startsWith('malformed\n')).toBe(true);
});
test('archived historical attribution is explicit, not primary inference', async () => {
  const s = setup();
  const input = { ...s.input, query: { ...s.input.query, resident_id: 'archived' }, body: { ...s.body, measured_date: '2025-06-01' } };
  expect((await s.service.record(input)).record.resident_id).toBe('archived');
  expect((await s.service.history(s.input)).items).toEqual([]);
  await expect(s.service.record({ ...input, body: { ...s.body, operation_id: id(2) } })).rejects.toMatchObject({ code: 'WEIGHT_OUTSIDE_RESIDENCY' });
  await expect(s.service.record({ ...s.input, recordId: id(1), body: { ...s.body, operation_id: id(3) } })).rejects.toMatchObject({ code: 'WEIGHT_CORRECTION_CONFLICT' });
});
test('concurrent amendments have exactly one winner; stale correction is conflict', async () => {
  const s = setup(); await s.service.record(s.input);
  const amend = n => ({ ...s.input, recordId: id(1), body: { ...s.body, operation_id: id(n), source_value: String(n) } });
  const results = await Promise.allSettled([s.service.record(amend(2)), s.service.record(amend(3))]);
  expect(results.filter(row => row.status === 'fulfilled')).toHaveLength(1);
  expect(results.find(row => row.status === 'rejected').reason.status).toBe(409);
  await expect(s.service.record(amend(4))).rejects.toMatchObject({ code: 'WEIGHT_CORRECTION_CONFLICT' });
});
test('racing creates, date moves and UUID replay after supersession/restart keep one daily leaf', async () => {
  const s = setup();
  const results = await Promise.allSettled([s.service.record(s.input), s.service.record({ ...s.input, body: { ...s.body, operation_id: id(2) } })]);
  expect(results.filter(row => row.status === 'fulfilled')).toHaveLength(1);
  const original = results.find(row => row.status === 'fulfilled').value.record;
  const originalInput = { ...s.input, body: { ...s.body, operation_id: original.record_id } };
  await expect(s.service.record({ ...s.input, body: { ...s.body, operation_id: id(3) } })).rejects.toMatchObject({ code: 'WEIGHT_DATE_CONFLICT', status: 409 });
  const amend = { ...s.input, recordId: original.record_id, body: { ...s.body, operation_id: id(4), measured_date: '2026-06-02' } };
  await s.service.record(amend);
  await s.service.record({ ...s.input, body: { ...s.body, operation_id: id(5) } });
  const before = fs.readFileSync(s.ledger);
  await expect(s.service.record({ ...amend, recordId: id(4), body: { ...s.body, operation_id: id(6) } })).rejects.toMatchObject({ code: 'WEIGHT_DATE_CONFLICT' });
  expect(fs.readFileSync(s.ledger)).toEqual(before);
  await s.service.record({ ...amend, recordId: id(4), body: { ...amend.body, operation_id: id(7), source_value: '43' } });
  const restarted = createResidentWeightsService(s.deps);
  expect((await restarted.record(originalInput)).record).toEqual(original);
  expect((await restarted.record(amend)).replayed).toBe(true);
  await expect(restarted.record({ ...amend, body: { ...amend.body, source_value: '42.5' } })).rejects.toMatchObject({ code: 'WEIGHT_OPERATION_CONFLICT' });
  expect((await restarted.history(s.input)).total).toBe(2);
});
test('date lookup reaches beyond 500 leaves, returns its chain, full bounds and revision fence', async () => {
  const s = setup({ now: () => new Date('2028-01-01T00:00:00Z') });
  for (let n = 0; n < 502; n++) {
    const date = new Date(Date.UTC(2026, 0, 1 + n)).toISOString().slice(0, 10);
    await s.service.record({ ...s.input, body: { ...s.body, operation_id: id(n + 1), measured_date: date } });
  }
  const date = '2027-05-17';
  await s.service.record({ ...s.input, recordId: id(502), body: { ...s.body, operation_id: id(503), measured_date: date } });
  const query = { ...s.input.query, measured_date: date };
  const result = await s.service.history({ ...s.input, query });
  expect(result).toMatchObject({ measured_date: date, total: 502, limit: 1, offset: 0, next_offset: null,
    bounds: { first: '2026-01-01', last: date }, items: [{ record_id: id(503) }], records: [{ record_id: id(502) }, { record_id: id(503) }] });
  expect((await s.service.history({ ...s.input, query: { ...query, measured_date: '2020-01-01' } })).items).toEqual([]);
  expect((await s.service.history({ ...s.input, query: { ...query, revision: result.revision } })).revision).toBe(result.revision);
  for (const extra of [{ limit: '1' }, { offset: '0' }, { measured_date: ['2026-01-01'] }, { measured_date: '2026-02-30' }]) {
    await expect(s.service.history({ ...s.input, query: { ...query, ...extra } })).rejects.toBeTruthy();
  }
  fs.appendFileSync(s.ledger, '\n');
  await expect(s.service.history({ ...s.input, query: { ...query, revision: result.revision } })).rejects.toMatchObject({ code: 'WEIGHT_HISTORY_CHANGED' });
});
test.each([
  ['America/New_York', '2026-03-08', '2026-03-08T07:30:00Z', '2026-03-08T07:31:00Z', true],
  ['America/New_York', '2026-11-01', '2026-11-01T06:30:00Z', '2026-11-01T06:31:00Z', true],
  ['America/New_York', '2026-06-01', null, '2026-06-01T04:00:00Z', false],
  ['America/New_York', '2026-06-01', '2026-06-02T04:00:00Z', null, false],
  ['America/New_York', '2026-06-01', '2026-06-02T03:59:59Z', null, true],
  ['America/Sao_Paulo', '2018-11-04', '2018-11-04T03:00:00Z', '2018-11-04T03:01:00Z', true],
  ['Pacific/Apia', '2011-12-31', null, null, true],
  ['UTC', '2026-06-01', 'invalid', null, false],
  ['UTC', '2026-06-01', null, 'invalid', false]
])('civil-day occupancy %s %s [%s,%s) = %s', async (zone, date, start, end, accepted) => {
  const s = setup({ installationTimezone: zone, now: () => new Date('2027-01-01T00:00:00Z'), loadAuthority: () => ({
    ...s.authority, installation_timezone: zone, periods: [{ resident_id: 'different', start_at: null, end_at: null },
      { resident_id: 'resident', start_at: start, end_at: end }] }) });
  const input = { ...s.input, body: { ...s.body, measured_date: date } };
  if (accepted) expect((await s.service.record(input)).record).toMatchObject({ version: 2, measured_date: date, entered_at: '2027-01-01T00:00:00.000Z' });
  else await expect(s.service.record(input)).rejects.toMatchObject({ code: 'WEIGHT_OUTSIDE_RESIDENCY', status: 409 });
});
test.each(['invalid', '', null, undefined])('invalid installation zone %s is unavailable', async zone => {
  const s = setup({ installationTimezone: zone });
  await expect(s.service.record(s.input)).rejects.toMatchObject({ code: 'WEIGHT_CLOCK_UNAVAILABLE', status: 503 });
  expect(fs.existsSync(s.ledger)).toBe(false);
});
test('invalid server clock is unavailable; today uses installation zone, not UTC or browser', async () => {
  const s = setup({ now: () => new Date(NaN) });
  await expect(s.service.record(s.input)).rejects.toMatchObject({ code: 'WEIGHT_CLOCK_UNAVAILABLE', status: 503 });
  const invalid = setup({ now: () => ({ getTime: () => Number.MAX_VALUE }) });
  await expect(invalid.service.record(invalid.input)).rejects.toMatchObject({ code: 'WEIGHT_CLOCK_UNAVAILABLE', status: 503 });
  const skipped = setup({ installationTimezone: 'Pacific/Apia' });
  await expect(skipped.service.record({ ...skipped.input, body: { ...skipped.body, measured_date: '2011-12-30' } }))
    .rejects.toMatchObject({ code: 'WEIGHT_INVALID_DATE', status: 400 });
  const t = setup({ installationTimezone: 'America/New_York', now: () => new Date('2026-09-01T01:00:00Z') });
  await expect(t.service.record({ ...t.input, body: { ...t.body, measured_date: '2026-09-01' } })).rejects.toMatchObject({ code: 'WEIGHT_FUTURE_DATE' });
  expect((await t.service.record({ ...t.input, body: { ...t.body, measured_date: '2026-08-31' } })).record.entered_at).toBe('2026-09-01T01:00:00.000Z');
});
test('known legacy ledger clears/skips older formats to present an empty state and allows recording new weights', async () => {
  const s = setup();
  const original = await s.service.record(s.input);
  fs.writeFileSync(s.ledger, JSON.stringify({ ...original.record, version: 1 }) + '\n');
  const hist = await s.service.history(s.input);
  expect(hist.items).toEqual([]);
  expect(hist.total).toBe(0);
  const recorded = await s.service.record({ ...s.input, body: { ...s.body, operation_id: id(99) } });
  expect(recorded.record.version).toBe(2);
});
test('pagination has full bounds, mandatory revision, no silent historical cutoff', async () => {
  const s = setup();
  for (let n = 1; n <= 3; n++) await s.service.record({ ...s.input, body: { ...s.body, operation_id: id(n), measured_date: `2026-0${n}-01` } });
  const first = await s.service.history({ ...s.input, query: { ...s.input.query, limit: '1' } });
  expect(first).toMatchObject({ total: 3, next_offset: 1, bounds: { first: '2026-01-01', last: '2026-03-01' } });
  const next = { ...s.input, query: { ...s.input.query, limit: '1', offset: '1', revision: first.revision } };
  expect((await s.service.history(next)).items[0].record_id).toBe(id(2));
  await s.service.record({ ...s.input, body: { ...s.body, operation_id: id(4) } });
  await expect(s.service.history(next)).rejects.toMatchObject({ code: 'WEIGHT_HISTORY_CHANGED' });
});
test.each([{ terrarium: '../escape' }, { terrarium: ['a'] }, { resident_id: '' }, { resident_id: '__proto__' }, { resident_id: 'missing' }])('malicious/missing scope rejected %j', async query => {
  const s = setup(); await expect(s.service.history({ ...s.input, query: { ...s.input.query, ...query } })).rejects.toBeTruthy();
});
test.each([
  { operation_id: 'invalid' }, { source_value: '1e2' }, { source_unit: '__proto__' }, { actor: 'forged' },
  { context_epoch: 'stale' }, { timezone: 'America/New_York' }, { note: 1 }, { note: '\0' }, { note: 'x'.repeat(4001) },
  { measured_date: '2027-01-01' }, { measured_date: '2025-01-01' }, { measured_time: '2026-06-01T00:00:00Z' }, { measured_at: '2026-06-01T00:00:00Z' }
])('rejects invalid mutation %#', async changes => {
  const s = setup(); await expect(s.service.record({ ...s.input, body: { ...s.body, ...changes } })).rejects.toBeTruthy();
  expect(fs.existsSync(s.ledger)).toBe(false);
});
test.each([null, [], {}, { unit: 'invalid', context_epoch: 'a' }, { unit: 'g' }])('rejects invalid preference %j', async body => {
  const s = setup(); await expect(s.service.preference({ ...s.input, body })).rejects.toBeTruthy();
});
test.each([{ limit: '0' }, { limit: '501' }, { limit: '-1' }, { offset: '1' }, { offset: '9007199254740992' }, { revision: 'x' }, { limit: [] }])('rejects invalid pagination %j', async query => {
  const s = setup(); await expect(s.service.history({ ...s.input, query: { ...s.input.query, ...query } })).rejects.toBeTruthy();
});
test('rejects invalid bodies, correction id and export format', async () => {
  const s = setup();
  for (const body of [null, [], {}]) await expect(s.service.record({ ...s.input, body })).rejects.toBeTruthy();
  await expect(s.service.record({ ...s.input, recordId: '../bad' })).rejects.toBeTruthy();
  await expect(s.service.exportHistory({ ...s.input, query: { ...s.input.query, format: 'html' } })).rejects.toBeTruthy();
});
test('restore and role revocation after the recovery await prevent appends', async () => {
  let blocked = false;
  const s = setup({ restoreBlocked: () => blocked, assertRepairClearLocked: async () => { blocked = true; } });
  await expect(s.service.record(s.input)).rejects.toMatchObject({ code: 'WEIGHT_RESTORE_BLOCKED' });
  await expect(s.service.history(s.input)).rejects.toMatchObject({ code: 'WEIGHT_RESTORE_BLOCKED' });
  expect(fs.existsSync(s.ledger)).toBe(false);
  let allowed = true;
  const t = setup({ authorize: () => { if (!allowed) throw new Error('revoked'); }, assertRepairClearLocked: async () => { allowed = false; } });
  await expect(t.service.record(t.input)).rejects.toThrow('revoked');
});
test('lifecycle transition inside recovery exposes the fresh epoch, not captured authority', async () => {
  let s;
  s = setup({ assertRepairClearLocked: async () => {
    const next = { ...s.authority, context_epoch: 'c'.repeat(64) }; fs.writeFileSync(s.p.baselineJsonFile, JSON.stringify(next));
  }, loadAuthority: p => JSON.parse(fs.readFileSync(p.baselineJsonFile)) });
  await expect(s.service.record(s.input)).rejects.toMatchObject({ code: 'WEIGHT_EPOCH_CONFLICT' });
});
test('actual lifecycle mutation and weights contend on one cross-process lock namespace', async () => {
  let release, entered;
  const held = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const s = setup({ assertRepairClearLocked: async () => { entered(); await held; } });
  const pending = s.service.record(s.input);
  await started;
  await expect(s.lifecycle.operate({ tPaths: s.p, operation: 'archive', body: {
    operation_id: id(2), expected_context_epoch: s.body.context_epoch, resident_id: 'resident', reason: 'rehomed'
  } })).rejects.toMatchObject({ code: 'LIFECYCLE_LOCK_BUSY' });
  release(); await pending;
  expect((await s.service.history(s.input)).items).toHaveLength(1);
});
test('scope changes and demo generation fence fail closed', async () => {
  let calls = 0;
  const s = setup({ resolveScope: () => (++calls === 1 ? s.p : { ...s.p, notesDir: '/different' }) });
  await expect(s.service.record(s.input)).rejects.toMatchObject({ code: 'WEIGHT_SCOPE_CHANGED' });
  const t = setup({ withDemoFence: () => { throw new Error('generation changed'); } }); t.p.demo = true;
  await expect(t.service.record(t.input)).rejects.toThrow('generation changed');
  const u = setup(); u.p.demo = true; await u.service.record(u.input);
});
test('preferences preserve additive config fields but reject corrupted documents', async () => {
  const s = setup(); fs.mkdirSync(path.dirname(s.ledger));
  const file = path.join(s.root, 'care/resident-weight-preferences.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, future: true, residents: { resident: { unit: 'kg', future: 1 } } }));
  await s.service.preference({ ...s.input, body: { unit: 'g', context_epoch: s.body.context_epoch } });
  expect(JSON.parse(fs.readFileSync(file))).toMatchObject({ future: true, residents: { resident: { future: 1, unit: 'g' } } });
  for (const value of ['bad', 'null', '{"version":2}', '{"version":1,"residents":[]}', '{"version":1,"residents":{"r":null}}']) {
    fs.writeFileSync(file, value); await expect(s.service.history(s.input)).rejects.toMatchObject({ code: 'WEIGHT_PREFERENCE_UNAVAILABLE' });
  }
});
test('symlink and hardlink care paths fail closed; permission errors are not empty', async () => {
  const s = setup(), other = setup();
  fs.symlinkSync(other.root, path.join(s.root, 'care'));
  await expect(s.service.history(s.input)).rejects.toMatchObject({ code: 'WEIGHT_PATH_UNSAFE' });
  fs.unlinkSync(path.join(s.root, 'care')); fs.mkdirSync(path.join(s.root, 'care'));
  fs.linkSync(s.p.baselineJsonFile, s.ledger);
  await expect(s.service.history(s.input)).rejects.toMatchObject({ code: 'WEIGHT_PATH_UNSAFE' });
  fs.unlinkSync(s.ledger);
  const read = fs.openSync;
  jest.spyOn(fs, 'openSync').mockImplementation((file, ...args) => {
    if (file === s.ledger || (typeof file === 'string' && file.endsWith('/resident-weights.jsonl'))) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return read(file, ...args);
  });
  await expect(s.service.history(s.input)).rejects.toMatchObject({ code: 'EACCES' });
});
test('aliased root and non-cooperative size change fail closed before append', async () => {
  const s = setup(), other = setup();
  const realpath = fs.realpathSync;
  const spy = jest.spyOn(fs, 'realpathSync').mockImplementation((file, ...args) => file === s.root ? other.root : realpath(file, ...args));
  await expect(s.service.history(s.input)).rejects.toMatchObject({ code: 'WEIGHT_PATH_UNSAFE' });
  spy.mockRestore();
  const stat = fs.fstatSync;
  jest.spyOn(fs, 'fstatSync').mockImplementation(fd => {
    const value = stat(fd);
    return { ...value, isFile: () => value.isFile(), isDirectory: () => value.isDirectory(), size: value.size + 1 };
  });
  await expect(s.service.record(s.input)).rejects.toMatchObject({ code: 'WEIGHT_LEDGER_CHANGED' });
  expect(fs.readFileSync(s.ledger)).toHaveLength(0);
});

test('resident weight storage read and write bounds fail closed on unsafe descriptors, size shifts, and capacity', () => {
  const s = setup();
  fs.mkdirSync(path.dirname(s.ledger), { recursive: true });
  fs.writeFileSync(s.ledger, 'test-ledger');

  const { readWeightFile, createResidentWeightStorage } = require('../lib/resident-weight-storage');

  for (const stat of [
    { isFile: () => false, isDirectory: () => true, nlink: 1, size: 0 },
    { isFile: () => true, isDirectory: () => true, nlink: 2, size: 0 },
    { isFile: () => true, isDirectory: () => true, nlink: 1, size: -1 },
    { isFile: () => true, isDirectory: () => true, nlink: 1, size: NaN }
  ]) {
    const spy = jest.spyOn(fs, 'fstatSync').mockReturnValue(stat);
    expect(() => readWeightFile(fs, s.ledger)).toThrow('WEIGHT_PATH_UNSAFE');
    spy.mockRestore();
  }

  const origRead = fs.readSync;
  let spyRead = jest.spyOn(fs, 'readSync').mockImplementation(() => 0);
  expect(() => readWeightFile(fs, s.ledger)).toThrow('WEIGHT_LEDGER_CHANGED');
  spyRead.mockRestore();

  spyRead = jest.spyOn(fs, 'readSync').mockImplementation((fd, buf, off, len, pos) => {
    if (len === 1) return 1;
    return origRead(fd, buf, off, len, pos);
  });
  expect(() => readWeightFile(fs, s.ledger)).toThrow('WEIGHT_LEDGER_CHANGED');
  spyRead.mockRestore();

  const origFstat = fs.fstatSync;
  let fstatCalls = 0;
  const spyFstat = jest.spyOn(fs, 'fstatSync').mockImplementation(fd => {
    const res = origFstat(fd);
    if (++fstatCalls === 4) {
      return Object.assign(Object.create(Object.getPrototypeOf(res)), res, { size: res.size + 1 });
    }
    return res;
  });
  expect(() => readWeightFile(fs, s.ledger)).toThrow('WEIGHT_LEDGER_CHANGED');
  spyFstat.mockRestore();

  const store = createResidentWeightStorage({ fs, path, writePreference: jest.fn() });
  expect(() => store.preference(s.p, { big: 'x'.repeat(1024 * 1024) })).toThrow('WEIGHT_PREFERENCE_CAPACITY');
});

describe('keeper-set resident weight target backend', () => {
  test('set target writes verbatim entered strings, keeps or creates unit default g, returns DTO, and leaves baseline epoch unchanged', async () => {
    const s = setup();
    const baseline = fs.readFileSync(s.p.baselineJsonFile);
    const targetBody = {
      target: { lower: '40.0', upper: '48.50', unit: 'g' },
      context_epoch: s.authority.context_epoch
    };
    const res = await s.service.target({ ...s.input, body: targetBody });
    expect(res).toEqual({
      target: { lower: '40.0', upper: '48.50', unit: 'g' },
      preferred_unit: 'g',
      context_epoch: s.authority.context_epoch
    });
    // Verbatim entered strings preserved in storage
    const prefFile = path.join(s.root, 'care/resident-weight-preferences.json');
    const stored = JSON.parse(fs.readFileSync(prefFile, 'utf8'));
    expect(stored.residents.resident).toEqual({
      unit: 'g',
      target: { lower: '40.0', upper: '48.50', unit: 'g' }
    });
    // Baseline unchanged
    expect(fs.readFileSync(s.p.baselineJsonFile)).toEqual(baseline);
  });

  test('clearing target removes target key, preserves unit and row fields, and returns null target', async () => {
    const s = setup();
    // First set unit to oz and add a target and an additive field
    fs.mkdirSync(path.dirname(s.ledger), { recursive: true });
    const prefFile = path.join(s.root, 'care/resident-weight-preferences.json');
    fs.writeFileSync(prefFile, JSON.stringify({
      version: 1,
      future_doc: 'ok',
      residents: {
        resident: { unit: 'oz', future_row: 'stay', target: { lower: '1', upper: '2', unit: 'oz' } }
      }
    }));

    const clearRes = await s.service.target({
      ...s.input,
      body: { target: null, context_epoch: s.authority.context_epoch }
    });
    expect(clearRes).toEqual({
      target: null,
      preferred_unit: 'oz',
      context_epoch: s.authority.context_epoch
    });

    const stored = JSON.parse(fs.readFileSync(prefFile, 'utf8'));
    expect(stored.future_doc).toBe('ok');
    expect(stored.residents.resident).toEqual({
      unit: 'oz',
      future_row: 'stay'
    });
    expect(stored.residents.resident.target).toBeUndefined();
  });

  test('target rejects invalid bodies, wrong types, missing/extra keys, and invalid bounds', async () => {
    const s = setup();
    const epoch = s.authority.context_epoch;
    const invalidBodies = [
      null,
      [],
      'string',
      123,
      {},
      { target: null }, // missing context_epoch
      { context_epoch: epoch }, // missing target
      { target: null, context_epoch: epoch, extra: 1 }, // extra key on body
      { target: null, context_epoch: 123 }, // non-string context_epoch
      { target: {}, context_epoch: epoch }, // empty target
      { target: { lower: '40', upper: '50' }, context_epoch: epoch }, // missing unit
      { target: { lower: '40', unit: 'g' }, context_epoch: epoch }, // missing upper
      { target: { upper: '50', unit: 'g' }, context_epoch: epoch }, // missing lower
      { target: { lower: '40', upper: '50', unit: 'g', extra: true }, context_epoch: epoch }, // extra key on target
      { target: { lower: '40', upper: '50', unit: 'bad' }, context_epoch: epoch }, // invalid unit
      { target: { lower: 40, upper: 50, unit: 'g' }, context_epoch: epoch }, // non-string lower/upper
      { target: { lower: '50', upper: '40', unit: 'g' }, context_epoch: epoch }, // lower > upper
      { target: { lower: '0', upper: '40', unit: 'g' }, context_epoch: epoch }, // zero bound
      { target: { lower: '-5', upper: '40', unit: 'g' }, context_epoch: epoch }, // negative bound
      { target: { lower: '.5', upper: '40', unit: 'g' }, context_epoch: epoch }, // invalid grammar
      { target: { lower: '40.1234567', upper: '50', unit: 'g' }, context_epoch: epoch } // >6 decimal digits
    ];

    for (const body of invalidBodies) {
      await expect(s.service.target({ ...s.input, body })).rejects.toMatchObject({
        code: 'WEIGHT_INVALID_TARGET',
        status: 400
      });
    }
  });

  test('target rejects stale epoch with 409 WEIGHT_EPOCH_CONFLICT', async () => {
    const s = setup();
    await expect(s.service.target({
      ...s.input,
      body: { target: null, context_epoch: 'stale'.padEnd(64, '0') }
    })).rejects.toMatchObject({
      code: 'WEIGHT_EPOCH_CONFLICT',
      status: 409
    });
  });

  test('target rejects archived resident with 409 WEIGHT_TARGET_ARCHIVED for both set and clear', async () => {
    const s = setup();
    const archivedInput = {
      ...s.input,
      query: { ...s.input.query, resident_id: 'archived' }
    };
    // Set on archived
    await expect(s.service.target({
      ...archivedInput,
      body: { target: { lower: '40', upper: '50', unit: 'g' }, context_epoch: s.authority.context_epoch }
    })).rejects.toMatchObject({
      code: 'WEIGHT_TARGET_ARCHIVED',
      status: 409
    });

    // Clear on archived
    await expect(s.service.target({
      ...archivedInput,
      body: { target: null, context_epoch: s.authority.context_epoch }
    })).rejects.toMatchObject({
      code: 'WEIGHT_TARGET_ARCHIVED',
      status: 409
    });
  });

  test('target rejects unknown resident with 404 WEIGHT_RESIDENT_NOT_FOUND', async () => {
    const s = setup();
    const unknownInput = {
      ...s.input,
      query: { ...s.input.query, resident_id: 'unknown' }
    };
    await expect(s.service.target({
      ...unknownInput,
      body: { target: null, context_epoch: s.authority.context_epoch }
    })).rejects.toMatchObject({
      code: 'WEIGHT_RESIDENT_NOT_FOUND',
      status: 404
    });
  });

  test('existing preference PUT keeps any target on the row', async () => {
    const s = setup();
    // First set target
    await s.service.target({
      ...s.input,
      body: { target: { lower: '10', upper: '20', unit: 'lb' }, context_epoch: s.authority.context_epoch }
    });

    // Now change preference unit
    const prefRes = await s.service.preference({
      ...s.input,
      body: { unit: 'oz', context_epoch: s.authority.context_epoch }
    });
    expect(prefRes).toEqual({
      preferred_unit: 'oz',
      context_epoch: s.authority.context_epoch
    });

    // Stored row keeps the target
    const prefFile = path.join(s.root, 'care/resident-weight-preferences.json');
    const stored = JSON.parse(fs.readFileSync(prefFile, 'utf8'));
    expect(stored.residents.resident).toEqual({
      unit: 'oz',
      target: { lower: '10', upper: '20', unit: 'lb' }
    });

    // History returns both
    const history = await s.service.history(s.input);
    expect(history.preferred_unit).toBe('oz');
    expect(history.target).toEqual({ lower: '10', upper: '20', unit: 'lb' });
  });

  test('history adds target beside preferred_unit for both full history and measured_date lookup, while export remains unchanged', async () => {
    const s = setup();
    // When no target is configured: history target is null
    const initialHistory = await s.service.history(s.input);
    expect(initialHistory.preferred_unit).toBe('g');
    expect(initialHistory.target).toBeNull();

    // Set target and add a measurement
    await s.service.target({
      ...s.input,
      body: { target: { lower: '40', upper: '48.5', unit: 'g' }, context_epoch: s.authority.context_epoch }
    });
    await s.service.record(s.input);

    // Full history includes target
    const fullHistory = await s.service.history(s.input);
    expect(fullHistory.preferred_unit).toBe('g');
    expect(fullHistory.target).toEqual({ lower: '40', upper: '48.5', unit: 'g' });

    // History with measured_date lookup includes target
    const dateHistory = await s.service.history({
      ...s.input,
      query: { ...s.input.query, measured_date: s.body.measured_date }
    });
    expect(dateHistory.preferred_unit).toBe('g');
    expect(dateHistory.target).toEqual({ lower: '40', upper: '48.5', unit: 'g' });

    // Archived resident's existing target remains readable via history
    const prefFile = path.join(s.root, 'care/resident-weight-preferences.json');
    const currentPrefs = JSON.parse(fs.readFileSync(prefFile, 'utf8'));
    currentPrefs.residents.archived = { unit: 'g', target: { lower: '15', upper: '25', unit: 'g' } };
    fs.writeFileSync(prefFile, JSON.stringify(currentPrefs));

    const archivedHistory = await s.service.history({
      ...s.input,
      query: { ...s.input.query, resident_id: 'archived' }
    });
    expect(archivedHistory.preferred_unit).toBe('g');
    expect(archivedHistory.target).toEqual({ lower: '15', upper: '25', unit: 'g' });

    // Export remains unchanged: no target field on exported JSON document
    const jsonExport = await s.service.exportHistory(s.input);
    expect(jsonExport.body.preferred_unit).toBe('g');
    expect(jsonExport.body.target).toBeUndefined();
  });

  test('invalid saved target causes runtime 503 WEIGHT_PREFERENCE_UNAVAILABLE (never no target)', async () => {
    const s = setup();
    fs.mkdirSync(path.dirname(s.ledger), { recursive: true });
    const prefFile = path.join(s.root, 'care/resident-weight-preferences.json');

    // Invalid target (lower > upper)
    fs.writeFileSync(prefFile, JSON.stringify({
      version: 1,
      residents: { resident: { unit: 'g', target: { lower: '50', upper: '40', unit: 'g' } } }
    }));
    await expect(s.service.history(s.input)).rejects.toMatchObject({
      code: 'WEIGHT_PREFERENCE_UNAVAILABLE',
      status: 503
    });

    // Invalid target (null stored value instead of removed key)
    fs.writeFileSync(prefFile, JSON.stringify({
      version: 1,
      residents: { resident: { unit: 'g', target: null } }
    }));
    await expect(s.service.history(s.input)).rejects.toMatchObject({
      code: 'WEIGHT_PREFERENCE_UNAVAILABLE',
      status: 503
    });

    // Invalid target (extra key)
    fs.writeFileSync(prefFile, JSON.stringify({
      version: 1,
      residents: { resident: { unit: 'g', target: { lower: '40', upper: '50', unit: 'g', extra: true } } }
    }));
    await expect(s.service.history(s.input)).rejects.toMatchObject({
      code: 'WEIGHT_PREFERENCE_UNAVAILABLE',
      status: 503
    });
  });

  test('rollback compatibility: document written by target passes OLD 3.6.1 runtime predicate', async () => {
    const s = setup();
    await s.service.target({
      ...s.input,
      body: { target: { lower: '40', upper: '48.5', unit: 'g' }, context_epoch: s.authority.context_epoch }
    });

    const prefFile = path.join(s.root, 'care/resident-weight-preferences.json');
    const written = JSON.parse(fs.readFileSync(prefFile, 'utf8'));

    // Citing bbae1c0a lib/services/resident-weights.js:46-47:
    // Older 3.6.1 runtime predicate requires version === 1, residents object, and validWeightUnit(row.unit) on every row:
    // if (value?.version !== 1 || !value.residents || typeof value.residents !== 'object' || Array.isArray(value.residents) ||
    //     Object.values(value.residents).some(row => !validWeightUnit(row?.unit))) throw weightError('WEIGHT_PREFERENCE_UNAVAILABLE', 503);
    const validWeightUnit361 = unit => typeof unit === 'string' && ['g', 'oz', 'lb', 'kg'].includes(unit);
    const passesOldRuntime = value =>
      value?.version === 1 &&
      Boolean(value.residents) &&
      typeof value.residents === 'object' &&
      !Array.isArray(value.residents) &&
      !Object.values(value.residents).some(row => !validWeightUnit361(row?.unit));

    expect(passesOldRuntime(written)).toBe(true);
    expect(written.residents.resident.unit).toBe('g');
    expect(written.residents.resident.target).toEqual({ lower: '40', upper: '48.5', unit: 'g' });
  });

  test('setting target for resident A preserves resident B with non-default unit/target, additive doc/row fields, A non-default unit, and leaves ledger untouched', async () => {
    const s = setup();
    fs.mkdirSync(path.dirname(s.ledger), { recursive: true });
    fs.writeFileSync(s.ledger, 'existing-ledger-bytes-must-not-change\n');
    const ledgerBefore = fs.readFileSync(s.ledger);

    const prefFile = path.join(s.root, 'care/resident-weight-preferences.json');
    const initialDoc = {
      version: 1,
      unknown_doc_field: { deeply: 'nested', count: 42, tags: ['a', 'b'] },
      residents: {
        resident: { unit: 'oz', custom_resident_field: 'keep-me' },
        residentB: {
          unit: 'lb',
          target: { lower: '2', upper: '3.5', unit: 'lb' },
          unknown_row_field: [1, 2, 'three']
        }
      }
    };
    fs.writeFileSync(prefFile, JSON.stringify(initialDoc));

    const res = await s.service.target({
      ...s.input,
      body: { target: { lower: '40', upper: '48.5', unit: 'g' }, context_epoch: s.authority.context_epoch }
    });

    // Resident A's non-default unit 'oz' is preserved in the response DTO
    expect(res).toEqual({
      target: { lower: '40', upper: '48.5', unit: 'g' },
      preferred_unit: 'oz',
      context_epoch: s.authority.context_epoch
    });

    const parsed = JSON.parse(fs.readFileSync(prefFile, 'utf8'));
    // Document-level unknown field preserved
    expect(parsed.unknown_doc_field).toEqual(initialDoc.unknown_doc_field);
    // Resident B with non-default unit and target and unknown row field preserved byte-for-byte in parsed document
    expect(parsed.residents.residentB).toEqual(initialDoc.residents.residentB);
    // Resident A kept non-default unit, custom field, and received new target
    expect(parsed.residents.resident).toEqual({
      unit: 'oz',
      custom_resident_field: 'keep-me',
      target: { lower: '40', upper: '48.5', unit: 'g' }
    });
    // Ledger bytes unchanged
    expect(fs.readFileSync(s.ledger)).toEqual(ledgerBefore);
  });
});
