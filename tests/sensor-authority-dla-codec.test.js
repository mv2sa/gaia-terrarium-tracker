'use strict';

const Database = require('better-sqlite3');
const {
  MIN_INT64,
  MAX_INT64,
  encodeCell,
  decodeCell,
  encodeRow,
  decodeRow,
  isCanonicalBase64,
  hasLoneSurrogates
} = require('../lib/sensor-authority-dla/codec');
const { SAMPLE_CELLS } = require('./helpers/dla-fixture');

describe('sensor-authority-dla-codec', () => {
  describe('NULL and undefined handling', () => {
    test('encodes null to [N] across all types', () => {
      expect(encodeCell(null, 'INTEGER')).toEqual(['N']);
      expect(encodeCell(null, 'TEXT')).toEqual(['N']);
      expect(encodeCell(null, 'REAL')).toEqual(['N']);
      expect(encodeCell(null, 'BLOB')).toEqual(['N']);
    });

    test('rejects undefined with explicit error', () => {
      expect(() => encodeCell(undefined, 'INTEGER')).toThrow(/Undefined is not allowed/);
      expect(() => encodeCell(undefined, 'TEXT')).toThrow(/Undefined is not allowed/);
      expect(() => encodeCell(undefined, 'REAL')).toThrow(/Undefined is not allowed/);
      expect(() => encodeCell(undefined, 'BLOB')).toThrow(/Undefined is not allowed/);
    });

    test('decodes [N] to null', () => {
      expect(decodeCell(['N'])).toBeNull();
      expect(decodeCell(['N'], 'INTEGER')).toBeNull();
      expect(decodeCell(['N'], 'TEXT')).toBeNull();
      expect(decodeCell(['N'], 'REAL')).toBeNull();
      expect(decodeCell(['N'], 'BLOB')).toBeNull();
    });

    test('rejects non-canonical [N] shapes', () => {
      expect(() => decodeCell(['N', null])).toThrow(/NULL cell must have length 1/);
      expect(() => decodeCell(['N', ''])).toThrow(/NULL cell must have length 1/);
      expect(() => decodeCell(['N', 0])).toThrow(/NULL cell must have length 1/);
    });
  });

  describe('INTEGER cell codec', () => {
    test('encodes and decodes valid integers and bigints', () => {
      for (const item of SAMPLE_CELLS.validIntegers) {
        const encoded = encodeCell(item.input, 'INTEGER');
        expect(encoded).toEqual(item.cell);
        const decoded = decodeCell(encoded, 'INTEGER');
        expect(decoded).toBe(item.bigint);
      }
    });

    test('preserves 64-bit signed boundaries', () => {
      const encMax = encodeCell(MAX_INT64, 'INTEGER');
      expect(encMax).toEqual(['I', '9223372036854775807']);
      expect(decodeCell(encMax, 'INTEGER')).toBe(MAX_INT64);

      const encMin = encodeCell(MIN_INT64, 'INTEGER');
      expect(encMin).toEqual(['I', '-9223372036854775808']);
      expect(decodeCell(encMin, 'INTEGER')).toBe(MIN_INT64);
    });

    test('accepts canonical string representation on encode', () => {
      expect(encodeCell('12345', 'INTEGER')).toEqual(['I', '12345']);
      expect(encodeCell('-99', 'INTEGER')).toEqual(['I', '-99']);
    });

    test('rejects invalid or unsafe integer inputs on encode', () => {
      for (const invalid of SAMPLE_CELLS.invalidIntegers) {
        expect(() => encodeCell(invalid, 'INTEGER')).toThrow();
      }
      expect(() => encodeCell(true, 'INTEGER')).toThrow(/Expected integer/);
      expect(() => encodeCell({}, 'INTEGER')).toThrow(/Expected integer/);
      expect(() => encodeCell(9007199254740992, 'INTEGER')).toThrow(/exceeds safe range/);
      expect(() => encodeCell(-9007199254740992, 'INTEGER')).toThrow(/exceeds safe range/);
    });

    test('rejects non-canonical decimal strings on decode', () => {
      const nonCanonical = ['01', '00', '+5', '-0', ' 10', '10 ', '1.0', '1e5', '--5'];
      for (const str of nonCanonical) {
        expect(() => decodeCell(['I', str], 'INTEGER')).toThrow();
      }
      expect(() => decodeCell(['I', 123], 'INTEGER')).toThrow(/Invalid INTEGER cell shape/);
      expect(() => decodeCell(['I'], 'INTEGER')).toThrow(/Invalid INTEGER cell shape/);
    });

    test('rejects out of bounds integers on decode', () => {
      expect(() => decodeCell(['I', '9223372036854775808'], 'INTEGER')).toThrow(/out of 64-bit signed bounds/);
      expect(() => decodeCell(['I', '-9223372036854775809'], 'INTEGER')).toThrow(/out of 64-bit signed bounds/);
    });
  });

  describe('REAL cell codec', () => {
    test('encodes and decodes valid binary64 floats', () => {
      for (const item of SAMPLE_CELLS.validReals) {
        const encoded = encodeCell(item.input, 'REAL');
        expect(encoded).toEqual(['R', item.hex]);
        const decoded = decodeCell(encoded, 'REAL');
        if (Object.is(item.input, -0.0)) {
          expect(Object.is(decoded, -0.0)).toBe(true);
        } else {
          expect(decoded).toBe(item.input);
        }
      }
    });

    test('preserves finite integral REAL distinctly from INTEGER', () => {
      const realOne = encodeCell(1.0, 'REAL');
      expect(realOne[0]).toBe('R');
      expect(realOne[1]).toBe('3ff0000000000000');
      const decoded = decodeCell(realOne, 'REAL');
      expect(typeof decoded).toBe('number');
      expect(decoded).toBe(1.0);
    });

    test('preserves subnormal and extreme doubles', () => {
      const extremeVals = [Number.MAX_VALUE, Number.MIN_VALUE, Number.EPSILON, 5e-324];
      for (const val of extremeVals) {
        const encoded = encodeCell(val, 'REAL');
        expect(encoded[0]).toBe('R');
        expect(encoded[1]).toMatch(/^[0-9a-f]{16}$/);
        expect(decodeCell(encoded, 'REAL')).toBe(val);
      }
    });

    test('rejects NaN and +/-Infinity on encode', () => {
      for (const invalid of SAMPLE_CELLS.invalidReals) {
        expect(() => encodeCell(invalid, 'REAL')).toThrow();
      }
      expect(() => encodeCell('not-number', 'REAL')).toThrow(/Expected number for REAL/);
      expect(() => encodeCell(100n, 'REAL')).toThrow(/Expected number for REAL/);
    });

    test('rejects non-canonical REAL hex on decode', () => {
      const invalidHexes = [
        '3FF0000000000000', // uppercase hex
        '3ff00000000000',   // 14 chars
        '3ff000000000000000', // 18 chars
        '3ff000000000000g', // non-hex
        '7ff0000000000000', // +Infinity
        'fff0000000000000', // -Infinity
        '7ff8000000000001'  // NaN
      ];
      for (const hex of invalidHexes) {
        expect(() => decodeCell(['R', hex], 'REAL')).toThrow();
      }
      expect(() => decodeCell(['R', 123], 'REAL')).toThrow(/Invalid REAL cell shape/);
      expect(() => decodeCell(['R'], 'REAL')).toThrow(/Invalid REAL cell shape/);
    });
  });

  describe('TEXT cell codec and BOM fidelity', () => {
    test('preserves exact BOM byte-fidelity', () => {
      const bomText = '\ufeff{"a":1}';
      const encoded = encodeCell(bomText, 'TEXT');
      const decoded = decodeCell(encoded, 'TEXT');
      expect(decoded).toBe(bomText);
      expect(decoded.charCodeAt(0)).toBe(0xfeff);
    });

    test('encodes and decodes valid UTF-8 strings and cast bytes', () => {
      for (const text of SAMPLE_CELLS.validTexts) {
        const encoded = encodeCell(text, 'TEXT');
        expect(encoded[0]).toBe('T');
        expect(isCanonicalBase64(encoded[1])).toBe(true);
        const decoded = decodeCell(encoded, 'TEXT');
        expect(decoded).toBe(text);

        // Test Buffer input (simulating CAST(... AS BLOB))
        const bufInput = Buffer.from(text, 'utf8');
        const encodedBuf = encodeCell(bufInput, 'TEXT');
        expect(encodedBuf).toEqual(encoded);
        expect(decodeCell(encodedBuf, 'TEXT')).toBe(text);
      }
    });

    test('accepts Uint8Array for TEXT encode', () => {
      const u8 = new Uint8Array([104, 101, 108, 108, 111]); // 'hello'
      const encoded = encodeCell(u8, 'TEXT');
      expect(encoded[0]).toBe('T');
      expect(decodeCell(encoded, 'TEXT')).toBe('hello');
    });

    test('rejects non-string non-buffer on TEXT encode', () => {
      expect(() => encodeCell(12345, 'TEXT')).toThrow(/Expected string or UTF-8 buffer/);
      expect(() => encodeCell({}, 'TEXT')).toThrow(/Expected string or UTF-8 buffer/);
    });

    test('rejects lone surrogates on string encode', () => {
      for (const invalid of SAMPLE_CELLS.invalidTexts) {
        expect(hasLoneSurrogates(invalid)).toBe(true);
        expect(() => encodeCell(invalid, 'TEXT')).toThrow(/surrogates/);
      }
    });

    test('rejects invalid UTF-8 bytes on buffer TEXT encode', () => {
      const invalidUtf8 = Buffer.from([0xff, 0xfe]);
      expect(() => encodeCell(invalidUtf8, 'TEXT')).toThrow(/TEXT bytes are not valid UTF-8/);
    });

    test('rejects non-canonical base64 in TEXT cell on decode', () => {
      expect(() => decodeCell(['T', 'QR=='], 'TEXT')).toThrow(/Non-canonical base64/);
      expect(() => decodeCell(['T', 'QQ='], 'TEXT')).toThrow(/Non-canonical base64/);
      expect(() => decodeCell(['T', 'QQ==\n'], 'TEXT')).toThrow(/Non-canonical base64/);
      expect(() => decodeCell(['T', 'QQ'], 'TEXT')).toThrow(/Non-canonical base64/);
      expect(() => decodeCell(['T', 123], 'TEXT')).toThrow(/Invalid TEXT cell shape/);
      expect(() => decodeCell(['T'], 'TEXT')).toThrow(/Invalid TEXT cell shape/);
    });

    test('rejects invalid UTF-8 bytes in TEXT cell on decode', () => {
      const invalidUtf8B64 = Buffer.from([0xff, 0xff]).toString('base64');
      expect(() => decodeCell(['T', invalidUtf8B64], 'TEXT')).toThrow(/Invalid UTF-8/);
    });

    test('demonstrates SQLite stored text CAST AS BLOB with BOM and invalid bytes', () => {
      const db = new Database(':memory:');
      db.exec('CREATE TABLE test_text (id INTEGER PRIMARY KEY, content TEXT)');

      // Insert valid text with BOM
      const bomText = '\ufeff{"hello":"world"}';
      db.prepare('INSERT INTO test_text (id, content) VALUES (?, ?)').run(1, bomText);

      // Select as direct TEXT vs CAST AS BLOB
      const rowDirect = db.prepare('SELECT content FROM test_text WHERE id=1').get();
      const rowCast = db.prepare('SELECT CAST(content AS BLOB) AS content FROM test_text WHERE id=1').get();

      expect(typeof rowDirect.content).toBe('string');
      expect(Buffer.isBuffer(rowCast.content)).toBe(true);

      const encodedCast = encodeCell(rowCast.content, 'TEXT');
      const decodedCast = decodeCell(encodedCast, 'TEXT');
      expect(decodedCast).toBe(bomText);

      db.close();
    });
  });

  describe('BLOB cell codec', () => {
    test('encodes and decodes valid binary Buffers and Uint8Arrays', () => {
      for (const buf of SAMPLE_CELLS.validBlobs) {
        const encoded = encodeCell(buf, 'BLOB');
        expect(encoded[0]).toBe('B');
        expect(isCanonicalBase64(encoded[1])).toBe(true);
        const decoded = decodeCell(encoded, 'BLOB');
        expect(Buffer.isBuffer(decoded)).toBe(true);
        expect(decoded.equals(buf)).toBe(true);

        // Test Uint8Array input
        const u8 = new Uint8Array(buf);
        const encodedU8 = encodeCell(u8, 'BLOB');
        expect(encodedU8).toEqual(encoded);
      }
    });

    test('rejects non-buffer types on BLOB encode', () => {
      expect(() => encodeCell('string-not-blob', 'BLOB')).toThrow(/Expected Buffer/);
      expect(() => encodeCell(12345, 'BLOB')).toThrow(/Expected Buffer/);
      expect(() => encodeCell({ a: 1 }, 'BLOB')).toThrow(/Expected Buffer/);
    });

    test('rejects non-canonical base64 in BLOB cell on decode', () => {
      expect(() => decodeCell(['B', 'QR=='], 'BLOB')).toThrow(/Non-canonical base64/);
      expect(() => decodeCell(['B', 'AAEC/w='], 'BLOB')).toThrow(/Non-canonical base64/);
      expect(() => decodeCell(['B', 123], 'BLOB')).toThrow(/Invalid BLOB cell shape/);
      expect(() => decodeCell(['B'], 'BLOB')).toThrow(/Invalid BLOB cell shape/);
    });
  });

  describe('cell type mismatch and malformed shapes', () => {
    test('rejects cell decoding when type does not match expected type', () => {
      expect(() => decodeCell(['I', '42'], 'TEXT')).toThrow(/Expected type TEXT but cell is INTEGER/);
      expect(() => decodeCell(['T', 'aGVsbG8='], 'INTEGER')).toThrow(/Expected type INTEGER but cell is TEXT/);
      expect(() => decodeCell(['R', '3ff0000000000000'], 'BLOB')).toThrow(/Expected type BLOB but cell is REAL/);
      expect(() => decodeCell(['B', 'AA=='], 'REAL')).toThrow(/Expected type REAL but cell is BLOB/);
    });

    test('rejects non-array or malformed cells', () => {
      expect(() => decodeCell('not-an-array')).toThrow(/Cell must be a non-empty array/);
      expect(() => decodeCell([])).toThrow(/Cell must be a non-empty array/);
      expect(() => decodeCell(['Z', 'val'])).toThrow(/Unknown cell marker: Z/);
    });

    test('rejects unknown column type on encodeCell', () => {
      expect(() => encodeCell('val', 'UNKNOWN_TYPE')).toThrow(/Unsupported column type: UNKNOWN_TYPE/);
      expect(() => encodeCell('val', '')).toThrow(/Unsupported column type:/);
      expect(() => encodeCell('val', null)).toThrow(/Unsupported column type: null/);
    });
  });

  describe('strict row encode and decode', () => {
    const columnDefs = [
      { name: 'id', type: 'TEXT', notnull: true },
      { name: 'seq', type: 'INTEGER', notnull: true },
      { name: 'reading', type: 'REAL', notnull: false },
      { name: 'notes', type: 'TEXT', notnull: false },
      { name: 'data', type: 'BLOB', notnull: false }
    ];

    test('encodes and decodes a full row with diverse types', () => {
      const originalRow = {
        id: 'row-1',
        seq: 100n,
        reading: 24.5,
        notes: 'basking zone 🦎',
        data: Buffer.from([1, 2, 3])
      };

      const cells = encodeRow(originalRow, columnDefs);
      expect(cells.length).toBe(5);
      expect(cells[0][0]).toBe('T');
      expect(cells[1][0]).toBe('I');
      expect(cells[2][0]).toBe('R');
      expect(cells[3][0]).toBe('T');
      expect(cells[4][0]).toBe('B');

      const decodedRow = decodeRow(cells, columnDefs);
      expect(decodedRow.id).toBe(originalRow.id);
      expect(decodedRow.seq).toBe(100n);
      expect(decodedRow.reading).toBe(24.5);
      expect(decodedRow.notes).toBe(originalRow.notes);
      expect(decodedRow.data.equals(originalRow.data)).toBe(true);
    });

    test('strictly rejects row with missing properties (even if nullable)', () => {
      const missingNullable = {
        id: 'row-2',
        seq: 200
        // reading, notes, data omitted!
      };
      expect(() => encodeRow(missingNullable, columnDefs)).toThrow(/Row is missing required property: reading/);
    });

    test('strictly rejects row with unknown extra properties', () => {
      const extraPropRow = {
        id: 'row-3',
        seq: 300,
        reading: null,
        notes: null,
        data: null,
        extra_unknown: 'bad'
      };
      expect(() => encodeRow(extraPropRow, columnDefs)).toThrow(/Row contains unknown property: extra_unknown/);
    });

    test('encodes and decodes row with explicit nulls in nullable columns', () => {
      const explicitNullRow = {
        id: 'row-2',
        seq: 200,
        reading: null,
        notes: null,
        data: null
      };

      const cells = encodeRow(explicitNullRow, columnDefs);
      expect(cells[2]).toEqual(['N']);
      expect(cells[3]).toEqual(['N']);
      expect(cells[4]).toEqual(['N']);

      const decodedRow = decodeRow(cells, columnDefs);
      expect(decodedRow.id).toBe('row-2');
      expect(decodedRow.seq).toBe(200n);
      expect(decodedRow.reading).toBeNull();
      expect(decodedRow.notes).toBeNull();
      expect(decodedRow.data).toBeNull();
    });

    test('rejects null for notnull column during encodeRow and decodeRow', () => {
      expect(() => encodeRow({ id: null, seq: 1, reading: null, notes: null, data: null }, columnDefs))
        .toThrow(/Column id cannot be null/);

      const invalidCells = [['N'], ['I', '1'], ['N'], ['N'], ['N']];
      expect(() => decodeRow(invalidCells, columnDefs)).toThrow(/Column id cannot be null/);
    });

    test('rejects invalid inputs to encodeRow and decodeRow', () => {
      expect(() => encodeRow('not-object', columnDefs)).toThrow(/Row must be a non-array object/);
      expect(() => encodeRow([], columnDefs)).toThrow(/Row must be a non-array object/);
      expect(() => encodeRow({}, 'not-array')).toThrow(/Column definitions must be an array/);

      expect(() => decodeRow('not-array', columnDefs)).toThrow(/Encoded row must be an array of cells/);
      expect(() => decodeRow([], 'not-array')).toThrow(/Column definitions must be an array/);
      expect(() => decodeRow([['T', 'id']], columnDefs)).toThrow(/Cell count mismatch/);
    });
  });

  describe('helper validators', () => {
    test('hasLoneSurrogates handles edge cases', () => {
      expect(hasLoneSurrogates(null)).toBe(false);
      expect(hasLoneSurrogates(123)).toBe(false);
      expect(hasLoneSurrogates('')).toBe(false);
      expect(hasLoneSurrogates('abc 🦎 def')).toBe(false);
      expect(hasLoneSurrogates('abc\ud800')).toBe(true);
      expect(hasLoneSurrogates('\ud800def')).toBe(true);
      expect(hasLoneSurrogates('abc\udc00def')).toBe(true);
    });

    test('isCanonicalBase64 handles edge cases', () => {
      expect(isCanonicalBase64(null)).toBe(false);
      expect(isCanonicalBase64(123)).toBe(false);
      expect(isCanonicalBase64('')).toBe(true);
      expect(isCanonicalBase64('aGVsbG8=')).toBe(true);
      expect(isCanonicalBase64('aGVsbG8')).toBe(false);
      expect(isCanonicalBase64('QR==')).toBe(false);
    });
  });
});
