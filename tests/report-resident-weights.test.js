'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');
const { createResidentWeightsMarkdown } = require('../lib/report-resident-weights');

const period = { startDate: '2026-10-10', endDate: '2026-10-11' };
function event(id, changes = {}) {
  return {
    version: 2, type: 'resident_weight', resident_id: 'fern', terrarium_id: 'habitat',
    record_id: `${id.repeat(8)}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`, corrects: null,
    context_epoch: 'a'.repeat(64), request_hash: 'b'.repeat(64), entered_at: '2026-10-12T12:00:00.000Z',
    measured_date: period.startDate, source_value: '12.00', source_unit: 'g', grams: '12',
    note: id, actor: { kind: 'keeper', label: 'Private' }, ...changes
  };
}
const original = event('a');
const second = event('b', { corrects: original.record_id });
const last = event('c', { corrects: second.record_id, measured_date: period.endDate });
const other = event('d', { resident_id: 'moss', note: 'precision | value' });

let root, care, file;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'report-weights-'));
  care = path.join(root, 'care');
  fs.mkdirSync(care);
  file = path.join(care, 'resident-weights.jsonl');
});
afterEach(() => fs.rmSync(root, { recursive: true }));

function report(rows, range = period) {
  const bytes = Buffer.from(['bad json', ...rows.map(row => JSON.stringify(row))].join('\r\n'));
  fs.writeFileSync(file, bytes);
  const render = createResidentWeightsMarkdown({ fs, path, logger: { error: jest.fn() } });
  const section = { records: [] };
  expect(render(care, 'habitat', range, section)).toBe(section.markdown);
  expect(render(care, 'habitat', range)).toBe(section.markdown);
  expect(fs.readFileSync(file)).toEqual(bytes);
  return section;
}

test('projects interleaved histories in ledger order and renders newest dates first', () => {
  const { records, markdown } = report([original, other, second, last]);
  expect(records.map(row => [row.record_id, row.status])).toEqual([
    [original.record_id, 'superseded'], [other.record_id, 'current'],
    [second.record_id, 'superseded'], [last.record_id, 'correction']
  ]);
  expect(records[0]).not.toHaveProperty('actor');
  expect(records[0]).not.toHaveProperty('root_record_id');
  expect(markdown).toContain('| 12.00 g | 12 g | precision \\| value | Current |');
  expect(markdown).toContain('1 line was skipped');
  expect(markdown).toMatch(/\| c \| Correction \|[\s\S]*\| b \| Superseded \|[\s\S]*\| a \| Superseded \|/);
});

test('discloses missing evidence when the entire ledger is unreadable or outside the window', () => {
  const empty = report([null]);
  expect(empty.records).toEqual([]);
  expect(empty.markdown).toContain('2 lines were skipped');
  expect(empty.markdown).not.toContain('No weight measurements recorded');
  const outside = report([original], { ...period, startDate: period.endDate });
  expect(outside.markdown).toContain('1 line was skipped');
  expect(outside.records).toEqual([]);
});

test('supersession is independent of the date window in both directions', () => {
  const rows = [original, second, last];
  expect(report(rows, { ...period, endDate: period.startDate }).records.map(row => row.status))
    .toEqual(['superseded', 'superseded']);
  expect(report(rows, { ...period, startDate: period.endDate }).records.map(row => row.status)).toEqual(['correction']);
});

test.each([
  ['duplicate across residents', { ...other, record_id: original.record_id }],
  ['wrong enclosure', { ...other, terrarium_id: 'another' }],
  ['missing parent', { ...last, corrects: other.record_id }],
  ['cross-resident', { ...other, corrects: second.record_id }],
  ['fork', { ...last, corrects: original.record_id }],
  ['invalid event', { ...last, grams: '0' }]
])('rejects %s without partial evidence', (_, invalid) => {
  expect(report([original, second, invalid])).toMatchObject({
    unavailable: true, reason: 'source_unavailable', records: [], markdown: expect.stringContaining('could not be loaded')
  });
});

test.each([['missing', null], ['symlink', 'WEIGHT_PATH_UNSAFE'], ['oversized', 'WEIGHT_READ_LIMIT'],
  ['unknown', 'source_unavailable']])('checks the ledger before reading: %s', (kind, expected) => {
  if (kind === 'symlink') {
    const target = path.join(root, 'elsewhere');
    fs.writeFileSync(target, JSON.stringify(original));
    fs.symlinkSync(target, file);
  } else if (kind === 'oversized') {
    fs.writeFileSync(file, '');
    fs.truncateSync(file, 50 * 1024 * 1024 + 1);
  }
  const readSync = jest.fn(fs.readSync);
  const logger = { error: jest.fn() };
  const io = { ...fs, readSync };
  if (kind === 'unknown') io.openSync = (name, flags) => {
    if (name.endsWith('/resident-weights.jsonl')) throw Object.assign(new Error('private'), { code: 'private' });
    return fs.openSync(name, flags);
  };
  const render = createResidentWeightsMarkdown({ fs: io, path, logger });
  const section = {};
  const markdown = render(care, 'habitat', period, section);
  expect(markdown).toContain(kind === 'missing' ? 'No weight measurements' : 'could not be loaded');
  expect(readSync).not.toHaveBeenCalled();
  expect(logger.error.mock.calls).toEqual(expected ? [['Error reading resident weights for report:', expected]] : []);
  expect(section.records).toEqual([]);
  expect(Boolean(section.unavailable)).toBe(kind !== 'missing');
});
