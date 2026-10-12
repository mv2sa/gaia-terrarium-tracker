'use strict';

const {
  LENGTH_RECORD_ID,
  LENGTH_SUBJECT_ID,
  validateLengthEvent,
  readLengthEvents,
  projectResidentLengths,
  residentLengthsCsv
} = require('../lib/resident-length-ledger');

const id = n => `123e4567-e89b-42d3-a456-${String(n).padStart(12, '0')}`;

const event = (n, extra = {}) => ({
  version: 1,
  type: 'resident_length',
  record_id: id(n),
  corrects: null,
  terrarium_id: 'habitat',
  resident_id: 'resident',
  context_epoch: 'a'.repeat(64),
  request_hash: 'b'.repeat(64),
  measurement_type: 'svl',
  measurement_label: null,
  series_key: 'svl',
  source_value: '120.50',
  source_unit: 'mm',
  millimetres: '120.5',
  measured_date: '2026-10-02',
  entered_at: '2026-10-02T12:00:00.000Z',
  note: '',
  actor: { kind: 'keeper', label: 'Keeper' },
  ...extra
});

describe('resident-length-ledger', () => {
  describe('validateLengthEvent', () => {
    test('accepts valid svl, total and other events', () => {
      expect(validateLengthEvent(event(1))).toBe(true);
      expect(validateLengthEvent(event(2, {
        measurement_type: 'total',
        measurement_label: null,
        series_key: 'total'
      }))).toBe(true);
      expect(validateLengthEvent(event(3, {
        measurement_type: 'other',
        measurement_label: 'Tail Length',
        series_key: 'other:Tail Length'
      }))).toBe(true);
    });

    test('rejects events with forbidden legacy timestamp/timezone properties', () => {
      for (const field of ['measured_time', 'measured_at', 'timezone']) {
        expect(validateLengthEvent(event(1, { [field]: 'forbidden' }))).toBe(false);
      }
    });

    test('rejects events with wrong version or type', () => {
      expect(validateLengthEvent(event(1, { version: 2 }))).toBe(false);
      expect(validateLengthEvent(event(1, { type: 'resident_weight' }))).toBe(false);
    });

    test('rejects non-object or array events', () => {
      expect(validateLengthEvent(null)).toBe(false);
      expect(validateLengthEvent([])).toBe(false);
      expect(validateLengthEvent('string')).toBe(false);
    });

    test('rejects mismatched measurement types, labels, or series keys', () => {
      // SVL with label
      expect(validateLengthEvent(event(1, { measurement_label: 'Custom' }))).toBe(false);
      // Total with wrong series key
      expect(validateLengthEvent(event(1, { measurement_type: 'total', series_key: 'wrong' }))).toBe(false);
      // Other without label or structural label violation
      expect(validateLengthEvent(event(1, { measurement_type: 'other', measurement_label: null }))).toBe(false);
      expect(validateLengthEvent(event(1, {
        measurement_type: 'other',
        measurement_label: 'a'.repeat(45),
        series_key: `other:${'a'.repeat(45)}`
      }))).toBe(false);
      expect(validateLengthEvent(event(1, {
        measurement_type: 'other',
        measurement_label: 'Tail\u0000',
        series_key: 'other:Tail\u0000'
      }))).toBe(false);
      expect(validateLengthEvent(event(1, {
        measurement_type: 'other',
        measurement_label: 'Tail',
        series_key: 'wrong_key'
      }))).toBe(false);
      // Unknown type
      expect(validateLengthEvent(event(1, { measurement_type: 'unknown' }))).toBe(false);
    });

    test('rejects value, unit, date, and timestamp mismatches', () => {
      expect(validateLengthEvent(event(1, { millimetres: 'wrong' }))).toBe(false);
      expect(validateLengthEvent(event(1, { source_unit: 'kg' }))).toBe(false);
      expect(validateLengthEvent(event(1, { measured_date: 'invalid-date' }))).toBe(false);
      expect(validateLengthEvent(event(1, { entered_at: 'not-iso' }))).toBe(false);
      expect(validateLengthEvent(event(1, { note: 'x'.repeat(4001) }))).toBe(false);
      expect(validateLengthEvent(event(1, { note: 'ctrl\u0000' }))).toBe(false);
      expect(validateLengthEvent(event(1, { actor: null }))).toBe(false);
      expect(validateLengthEvent(event(1, { actor: { kind: 'bad', label: 'Keeper' } }))).toBe(false);
      expect(validateLengthEvent(event(1, { corrects: 'not-a-uuid' }))).toBe(false);
      // strKeys non-string
      expect(validateLengthEvent(event(1, { record_id: 123 }))).toBe(false);
      // invalid UUID
      expect(validateLengthEvent(event(1, { record_id: 'bad-uuid' }))).toBe(false);
      // invalid resident_id
      expect(validateLengthEvent(event(1, { resident_id: 'CAPS_RESIDENT' }))).toBe(false);
      // invalid terrarium_id
      expect(validateLengthEvent(event(1, { terrarium_id: '..bad' }))).toBe(false);
      // invalid context_epoch
      expect(validateLengthEvent(event(1, { context_epoch: 'short' }))).toBe(false);
      // invalid request_hash
      expect(validateLengthEvent(event(1, { request_hash: 'short' }))).toBe(false);
    });
  });

  describe('readLengthEvents', () => {
    test('skips malformed or non-length lines', () => {
      const row = event(1);
      const content = `\nnot json\nnull\n{"type":"other"}\n${JSON.stringify(row)}\n`;
      const result = readLengthEvents(Buffer.from(content));
      expect(result).toEqual({ events: [row], skippedLines: 3 });
    });

    test('rejects files exceeding read limit', () => {
      const huge = Buffer.alloc(50 * 1024 * 1024 + 1);
      expect(() => readLengthEvents(huge)).toThrow('LENGTH_READ_LIMIT');
    });

    test('rejects lines exceeding line limit', () => {
      const longLine = Buffer.alloc(64 * 1024 + 1, 32);
      expect(() => readLengthEvents(longLine)).toThrow('LENGTH_LINE_LIMIT');
    });

    test('skips invalid UTF-8 lines safely without failing remaining rows', () => {
      const row1 = event(1, { note: 'BADBYTE' });
      const [before, after] = JSON.stringify(row1).split('BADBYTE');
      const invalid = Buffer.concat([Buffer.from(before), Buffer.from([255]), Buffer.from(after), Buffer.from('\n')]);
      const valid = event(2);
      const combined = Buffer.concat([invalid, Buffer.from(JSON.stringify(valid) + '\n')]);
      const result = readLengthEvents(combined);
      expect(result.events).toEqual([valid]);
      expect(result.skippedLines).toBe(1);
    });

    test('fails closed with version unsupported on known future/other ledger versions', () => {
      const v2Row = event(1, { version: 2 });
      expect(() => readLengthEvents(Buffer.from(JSON.stringify(v2Row) + '\n'))).toThrow('LENGTH_LEDGER_VERSION_UNSUPPORTED');
    });

    test('always accepts valid v1 regardless of legacy options argument', () => {
      const row = event(1);
      const bytes = Buffer.from(JSON.stringify(row) + '\n');
      expect(readLengthEvents(bytes, { rejectLegacy: true })).toEqual({
        events: [row],
        skippedLines: 0
      });
    });

    test('fails closed with ledger unavailable on corrupt events', () => {
      const corrupt = event(1, { millimetres: '999' });
      expect(() => readLengthEvents(Buffer.from(JSON.stringify(corrupt) + '\n'))).toThrow('LENGTH_LEDGER_UNAVAILABLE');
    });
  });

  describe('projectResidentLengths', () => {
    test('projects amendment chains and retains old series records while isolating effective items', () => {
      const row1 = event(1, { measured_date: '2026-06-01', measurement_type: 'svl', series_key: 'svl' });
      // Correction moving measurement_type from svl to total
      const row2 = event(2, {
        corrects: id(1),
        measured_date: '2026-06-01',
        measurement_type: 'total',
        measurement_label: null,
        series_key: 'total',
        source_value: '250',
        source_unit: 'mm',
        millimetres: '250'
      });
      // Separate measurement in custom series
      const row3 = event(3, {
        measured_date: '2026-07-01',
        measurement_type: 'other',
        measurement_label: 'Tail',
        series_key: 'other:Tail'
      });
      // Measurement for different resident
      const row4 = event(4, { resident_id: 'other_resident' });

      const result = projectResidentLengths([row1, row2, row3, row4], 'habitat', 'resident');
      expect(result.records).toHaveLength(3);
      expect(result.items).toHaveLength(2); // row2 and row3
      expect(result.records[0]).toMatchObject({ record_id: id(1), effective: false, root_record_id: id(1) });
      expect(result.records[1]).toMatchObject({ record_id: id(2), effective: true, root_record_id: id(1) });
      expect(result.items.map(r => r.record_id)).toEqual([id(2), id(3)]);
    });

    test('validates whole ledger when residentId is null', () => {
      const row1 = event(1);
      const result = projectResidentLengths([row1], 'habitat', null);
      expect(result).toEqual({ records: [], items: [] });
    });

    test('fails closed on terrarium mismatch or duplicate record_id', () => {
      expect(() => projectResidentLengths([event(1, { terrarium_id: 'other' })], 'habitat', 'resident'))
        .toThrow('LENGTH_LEDGER_UNAVAILABLE');
      expect(() => projectResidentLengths([event(1), event(1)], 'habitat', 'resident'))
        .toThrow('LENGTH_LEDGER_UNAVAILABLE');
    });

    test('fails closed on invalid corrections: unknown target, wrong resident, or forked amendment', () => {
      // unknown target
      expect(() => projectResidentLengths([event(2, { corrects: id(99) })], 'habitat', 'resident'))
        .toThrow('LENGTH_LEDGER_UNAVAILABLE');
      // cross resident correction
      expect(() => projectResidentLengths([
        event(1, { resident_id: 'res_a' }),
        event(2, { resident_id: 'res_b', corrects: id(1) })
      ], 'habitat', 'res_a')).toThrow('LENGTH_LEDGER_UNAVAILABLE');
      // forked amendment (both correcting id(1))
      expect(() => projectResidentLengths([
        event(1),
        event(2, { corrects: id(1) }),
        event(3, { corrects: id(1) })
      ], 'habitat', 'resident')).toThrow('LENGTH_LEDGER_UNAVAILABLE');
    });

    test('fails closed on date collision within the same series', () => {
      const row1 = event(1, { measured_date: '2026-06-01', series_key: 'svl' });
      const row2 = event(2, { measured_date: '2026-06-01', series_key: 'svl' });
      expect(() => projectResidentLengths([row1, row2], 'habitat', 'resident'))
        .toThrow('LENGTH_LEDGER_UNAVAILABLE');
    });

    test('retains persisted Other labels with different case as distinct series and accepts structural non-NFC historic labels', () => {
      const nonNfcLabel = 'e\u0301'; // Decomposed NFD 'é' - structurally valid 1-40 codepoints, no controls
      const row1 = event(1, {
        measurement_type: 'other',
        measurement_label: 'Tail',
        series_key: 'other:Tail',
        measured_date: '2026-06-01'
      });
      const row2 = event(2, {
        measurement_type: 'other',
        measurement_label: 'tail',
        series_key: 'other:tail',
        measured_date: '2026-06-01' // same day, distinct series!
      });
      const row3 = event(3, {
        measurement_type: 'other',
        measurement_label: nonNfcLabel,
        series_key: `other:${nonNfcLabel}`,
        measured_date: '2026-06-02'
      });

      const parsed = readLengthEvents(Buffer.from([row1, row2, row3].map(r => JSON.stringify(r)).join('\n') + '\n'));
      expect(parsed.events).toHaveLength(3);

      const result = projectResidentLengths(parsed.events, 'habitat', 'resident');
      expect(result.items).toHaveLength(3);
      expect(result.items.map(r => r.series_key)).toEqual(['other:Tail', 'other:tail', `other:${nonNfcLabel}`]);

      const csv = residentLengthsCsv(result.records);
      expect(csv).toContain('"Tail"');
      expect(csv).toContain('"tail"');
      expect(csv).toContain(`"${nonNfcLabel}"`);
    });
  });

  describe('residentLengthsCsv', () => {
    test('escapes control prefixes, formula injections and quotes values safely', () => {
      const records = [
        event(1, { note: '=SUM(1,2)', measurement_type: 'other', measurement_label: '@Tail', series_key: 'other:@Tail' }),
        event(2, { note: ' +cmd\tline\r\n"quote"', corrects: id(1) })
      ];
      const csv = residentLengthsCsv(records);
      expect(csv).toContain('record_id,root_record_id,corrects,effective,terrarium_id,resident_id');
      expect(csv).toContain('"\'=SUM(1,2)"');
      expect(csv).toContain('"\'@Tail"');
      expect(csv).toContain('"\' +cmd\tline\r\n""quote"""');
    });
  });
});
