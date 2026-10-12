'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { residentLengthsReport, residentLengthsMarkdown } = require('../lib/resident-length-report');
const { buildLengthSection } = require('../lib/report-lengths');

const TERRARIUM = 'report-tank';
const PERIOD = { startDate: '2026-10-09', endDate: '2026-10-10' };

function setup() {
  const notesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'report-lengths-'));
  const terrariumDir = path.join(notesDir, TERRARIUM);
  const careDir = path.join(terrariumDir, 'care');
  fs.mkdirSync(careDir, { recursive: true });
  return { notesDir, terrariumDir, careDir, ledgerPath: path.join(careDir, 'resident-lengths.jsonl') };
}

function event(overrides = {}) {
  return {
    version: 1,
    type: 'resident_length',
    record_id: '550e8400-e29b-41d4-a716-446655440099',
    corrects: null,
    terrarium_id: TERRARIUM,
    resident_id: 'gecko-a',
    context_epoch: 'a'.repeat(64),
    measurement_type: 'svl',
    measurement_label: null,
    series_key: 'svl',
    source_value: '110',
    source_unit: 'mm',
    millimetres: '110',
    measured_date: '2026-10-10',
    entered_at: '2026-10-10T12:00:00.000Z',
    note: 'Keeper measurement',
    actor: { kind: 'keeper', label: 'Keeper' },
    request_hash: 'b'.repeat(64),
    ...overrides
  };
}

function report(careDir, options = {}) {
  return residentLengthsReport(careDir, TERRARIUM, PERIOD, { fs, ...options });
}

function remove(root) {
  fs.rmSync(root, { recursive: true, force: true });
}

test('one anchored source load produces complete records and the exact compatibility Markdown', () => {
  const { notesDir, careDir, ledgerPath } = setup();
  try {
    const later = event();
    const earlier = event({
      record_id: '650e8400-e29b-41d4-a716-446655440099',
      measured_date: '2026-10-09', entered_at: '2026-10-09T12:00:00.000Z', note: 'Earlier record'
    });
    const bytes = Buffer.from(`${JSON.stringify(earlier)}\n${JSON.stringify(later)}\n`);
    fs.writeFileSync(ledgerPath, bytes);
    const leafReads = [];
    const readFile = new Proxy(fs, {
      get(target, property) {
        if (property === 'openSync') return (...args) => {
          const fd = target.openSync(...args);
          if (String(args[0]).endsWith('/resident-lengths.jsonl')) leafReads.push(fd);
          return fd;
        };
        const value = target[property];
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
    const result = residentLengthsReport(careDir, TERRARIUM, PERIOD, { fs: readFile });
    expect(leafReads).toHaveLength(1);
    expect(result).toMatchObject({ unavailable: false, skipped_lines: 0 });
    expect(result.records).toEqual([
      expect.objectContaining({ record_id: later.record_id, measured_date: '2026-10-10', resident_id: 'gecko-a', note: 'Keeper measurement', status: 'recorded' }),
      expect.objectContaining({ record_id: earlier.record_id, measured_date: '2026-10-09', note: 'Earlier record' })
    ]);
    expect(result.markdown).toBe(residentLengthsMarkdown(careDir, TERRARIUM, PERIOD, { fs }));
    expect(buildLengthSection({ fs, path, careDir, terrariumId: TERRARIUM, period: PERIOD }).records).toEqual(result.records);
    expect(fs.readFileSync(ledgerPath)).toEqual(bytes);
  } finally {
    remove(notesDir);
  }
});

test('corrections and skip counts are derived from the same validated event projection', () => {
  const { notesDir, careDir, ledgerPath } = setup();
  try {
    const original = event({ note: '' });
    const correction = event({
      record_id: '650e8400-e29b-41d4-a716-446655440099', corrects: original.record_id,
      source_value: '112', millimetres: '112', entered_at: '2026-10-10T13:00:00.000Z', note: 'Corrected entry'
    });
    const bytes = Buffer.from(`${JSON.stringify(original)}\n${JSON.stringify(correction)}\nnot-json\n`);
    fs.writeFileSync(ledgerPath, bytes);
    const result = report(careDir);
    expect(result.records.map(row => ({ status: row.status, note: row.note }))).toEqual([
      { status: 'correction', note: 'Corrected entry' }, { status: 'superseded', note: '' }
    ]);
    expect(result.skipped_lines).toBe(1);
    expect(result.markdown).toContain('1 unparseable line was skipped in the length ledger');
    expect(result.markdown).toBe(residentLengthsMarkdown(careDir, TERRARIUM, PERIOD, { fs }));
    expect(fs.readFileSync(ledgerPath)).toEqual(bytes);
  } finally {
    remove(notesDir);
  }
});

test('ENOENT remains an empty source and parse or identity failures remain unavailable', () => {
  const { notesDir, careDir, ledgerPath } = setup();
  try {
    expect(report(careDir)).toMatchObject({ records: [], skipped_lines: 0, unavailable: false, reason: null });
    expect(residentLengthsReport(careDir, TERRARIUM, PERIOD)).toMatchObject({ records: [], unavailable: false, reason: null });
    fs.writeFileSync(ledgerPath, `${JSON.stringify(event({ terrarium_id: 'other-enclosure' }))}\n`);
    expect(report(careDir)).toMatchObject({ records: [], unavailable: true, reason: 'source_unavailable' });
    fs.writeFileSync(ledgerPath, `${JSON.stringify(event({ version: 2 }))}\n`);
    expect(report(careDir)).toMatchObject({ records: [], unavailable: true, reason: 'source_unavailable' });
  } finally {
    remove(notesDir);
  }
});
