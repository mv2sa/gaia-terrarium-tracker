'use strict';

const crypto = require('crypto');
const {
  noteError,
  canonicalJson,
  computeRequestHash,
  validateGregorianDate,
  validateNoteText,
  isRowTextValid,
  validateCreateBody,
  validateReviseBody,
  validateLinkBody,
  isValidLinkedSource,
  parseCandidateLine,
  projectLedger,
  projectResidentView,
  projectDateView,
  committedRevisionReplay
} = require('../lib/resident-note-ledger');

const id = n => `123e4567-e89b-42d3-a456-${String(n).padStart(12, '0')}`;

describe('resident-note-ledger', () => {
  describe('noteError', () => {
    test('creates error with default status, message and code', () => {
      const err = noteError('NOTE_SCOPE_REQUIRED');
      expect(err.code).toBe('NOTE_SCOPE_REQUIRED');
      expect(err.status).toBe(400);
      expect(err.message).toBe('NOTE_SCOPE_REQUIRED');
    });

    test('accepts custom status and message', () => {
      const err = noteError('NOTE_CUSTOM', 500, 'Custom error message');
      expect(err.code).toBe('NOTE_CUSTOM');
      expect(err.status).toBe(500);
      expect(err.message).toBe('Custom error message');
    });

    test('defaults message to code if message is omitted', () => {
      const err = noteError('UNKNOWN_CODE');
      expect(err.message).toBe('UNKNOWN_CODE');
    });
  });

  describe('canonicalJson and computeRequestHash', () => {
    test('serializes primitive values, arrays, and sorts keys recursively', () => {
      expect(canonicalJson(null)).toBe('null');
      expect(canonicalJson('hello')).toBe('"hello"');
      expect(canonicalJson(123)).toBe('123');
      expect(canonicalJson([3, 2, 1])).toBe('[3,2,1]');
      expect(canonicalJson({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');
      expect(canonicalJson({ z: { b: 2, a: 1 }, y: [1, 2] })).toBe('{"y":[1,2],"z":{"a":1,"b":2}}');
    });

    test('computes sha256 hash across canonical representation', () => {
      const hash1 = computeRequestHash(crypto, {
        operation: 'create',
        body: { note: 'test', date: '2026-08-01' },
        terrarium_id: 'habitat',
        resident_id: 'res-1',
        note_id: null
      });
      const hash2 = computeRequestHash(crypto, {
        operation: 'create',
        body: { date: '2026-08-01', note: 'test' },
        terrarium_id: 'habitat',
        resident_id: 'res-1',
        note_id: null
      });
      expect(hash1).toBe(hash2);
      expect(hash1).toMatch(/^[a-f0-9]{64}$/);
    });
  });

  describe('validateGregorianDate', () => {
    test('accepts valid Gregorian dates', () => {
      expect(() => validateGregorianDate('2026-08-01')).not.toThrow();
      expect(() => validateGregorianDate('2024-02-29')).not.toThrow(); // Leap year
    });

    test('rejects non-strings, malformed strings, and impossible dates', () => {
      expect(() => validateGregorianDate(null)).toThrow('NOTE_INVALID_DATE');
      expect(() => validateGregorianDate('2026-8-1')).toThrow('NOTE_INVALID_DATE');
      expect(() => validateGregorianDate('0000-01-01')).toThrow('NOTE_INVALID_DATE');
      expect(() => validateGregorianDate('2026-02-29')).toThrow('NOTE_INVALID_DATE'); // Not leap year
      expect(() => validateGregorianDate('2026-04-31')).toThrow('NOTE_INVALID_DATE'); // April has 30 days
      expect(() => validateGregorianDate('2026-13-01')).toThrow('NOTE_INVALID_DATE');
    });
  });

  describe('validateNoteText', () => {
    test('accepts valid text within bounds', () => {
      expect(() => validateNoteText('Valid note text')).not.toThrow();
      expect(() => validateNoteText('Line 1\nLine 2\twith tabs\r\n')).not.toThrow();
    });

    test('rejects non-string, empty, whitespace-only, control characters, and lone surrogates', () => {
      expect(() => validateNoteText(null)).toThrow('NOTE_INVALID_NOTE');
      expect(() => validateNoteText('')).toThrow('NOTE_INVALID_NOTE');
      expect(() => validateNoteText('   \n\t  ')).toThrow('NOTE_INVALID_NOTE');
      expect(() => validateNoteText('Bad\u0000null')).toThrow('NOTE_INVALID_NOTE');
      expect(() => validateNoteText('Bad\u0007bell')).toThrow('NOTE_INVALID_NOTE');
      expect(() => validateNoteText('Bad\u001funit')).toThrow('NOTE_INVALID_NOTE');
      expect(() => validateNoteText('Bad\u007fdel')).toThrow('NOTE_INVALID_NOTE');
      expect(() => validateNoteText('Bad\uD800surrogate')).toThrow('NOTE_INVALID_NOTE');
      expect(() => validateNoteText('Bad\uDFFFsurrogate')).toThrow('NOTE_INVALID_NOTE');
      expect(() => validateNoteText('\uD800')).toThrow('NOTE_INVALID_NOTE');
      expect(() => validateNoteText('\uDC00')).toThrow('NOTE_INVALID_NOTE');
      expect(isRowTextValid('Bad\uD800surrogate', 4000)).toBe(false);
      expect(isRowTextValid('Bad\uDFFFsurrogate', 4000)).toBe(false);
      expect(isRowTextValid('\uD800', 4000)).toBe(false);
      expect(isRowTextValid('\uDC00', 4000)).toBe(false);
    });

    test('enforces character limits (code points) at 4000/4001 and 16000/16001 boundaries across ASCII, 2-byte, 3-byte and 4-byte characters', () => {
      const sampleChars = [
        { name: '1-byte ASCII', char: 'a', bytesPerChar: 1 },
        { name: '2-byte UTF-8', char: 'é', bytesPerChar: 2 },
        { name: '3-byte UTF-8', char: '€', bytesPerChar: 3 },
        { name: '4-byte emoji', char: '🦎', bytesPerChar: 4 }
      ];

      for (const { char, bytesPerChar } of sampleChars) {
        // 4000 / 4001 boundary
        const text4000 = char.repeat(4000);
        const text4001 = char.repeat(4001);
        expect([...text4000].length).toBe(4000);
        expect(Buffer.byteLength(text4000, 'utf8')).toBe(4000 * bytesPerChar);
        expect(isRowTextValid(text4000, 4000)).toBe(true);
        expect(() => validateNoteText(text4000, 4000)).not.toThrow();

        expect([...text4001].length).toBe(4001);
        expect(isRowTextValid(text4001, 4000)).toBe(false);
        expect(() => validateNoteText(text4001, 4000)).toThrow(expect.objectContaining({
          code: 'NOTE_INVALID_NOTE',
          message: 'Notes can be at most 4000 characters.'
        }));

        // 16000 / 16001 boundary
        const text16000 = char.repeat(16000);
        const text16001 = char.repeat(16001);
        expect([...text16000].length).toBe(16000);
        expect(Buffer.byteLength(text16000, 'utf8')).toBe(16000 * bytesPerChar);
        expect(isRowTextValid(text16000, 16000)).toBe(true);
        expect(() => validateNoteText(text16000, 16000)).not.toThrow();

        expect([...text16001].length).toBe(16001);
        expect(isRowTextValid(text16001, 16000)).toBe(false);
        expect(() => validateNoteText(text16001, 16000)).toThrow(expect.objectContaining({
          code: 'NOTE_INVALID_NOTE',
          message: 'Notes can be at most 16000 characters.'
        }));
      }
    });
  });

  describe('validateCreateBody and validateReviseBody', () => {
    test('validateCreateBody accepts valid body with or without context_epoch', () => {
      expect(() => validateCreateBody({
        operation_id: id(1),
        context_epoch: 'epoch-1',
        date: '2026-08-01',
        note: 'Keeper text'
      })).not.toThrow();

      expect(() => validateCreateBody({
        operation_id: id(1),
        date: '2026-08-01',
        note: 'Keeper text'
      })).not.toThrow();
    });

    test('validateCreateBody rejects missing/extra keys and invalid values', () => {
      expect(() => validateCreateBody(null)).toThrow('NOTE_INVALID_REQUEST');
      expect(() => validateCreateBody([])).toThrow('NOTE_INVALID_REQUEST');
      expect(() => validateCreateBody({
        operation_id: id(1),
        date: '2026-08-01',
        note: 'text',
        extra: 'bad'
      })).toThrow('NOTE_INVALID_REQUEST');
      expect(() => validateCreateBody({
        operation_id: id(1),
        date: '2026-08-01'
      })).toThrow('NOTE_INVALID_REQUEST');
      expect(() => validateCreateBody({
        operation_id: 'not-a-uuid',
        date: '2026-08-01',
        note: 'text'
      })).toThrow('NOTE_INVALID_REQUEST');
      expect(() => validateCreateBody({
        operation_id: id(1).toUpperCase(),
        date: '2026-08-01',
        note: 'text'
      })).toThrow('NOTE_INVALID_REQUEST');
      expect(() => validateCreateBody({
        operation_id: id(1),
        context_epoch: '  ',
        date: '2026-08-01',
        note: 'text'
      })).toThrow('NOTE_INVALID_REQUEST');
      expect(() => validateCreateBody({
        operation_id: id(1),
        context_epoch: 123,
        date: '2026-08-01',
        note: 'text'
      })).toThrow('NOTE_INVALID_REQUEST');
    });

    test('validateReviseBody accepts valid body with or without legacy fields', () => {
      // Modern body: { operation_id, note }
      expect(() => validateReviseBody({
        operation_id: id(2),
        note: 'Updated text'
      }, id(1))).not.toThrow();

      // Legacy with revises
      expect(() => validateReviseBody({
        operation_id: id(2),
        revises: id(1),
        note: 'Updated text'
      }, id(1))).not.toThrow();

      // Legacy with context_epoch
      expect(() => validateReviseBody({
        operation_id: id(2),
        context_epoch: 'epoch-1',
        note: 'Updated text'
      }, id(1))).not.toThrow();

      // Legacy with both revises and context_epoch
      expect(() => validateReviseBody({
        operation_id: id(2),
        context_epoch: 'epoch-1',
        revises: id(1),
        note: 'Updated text'
      }, id(1))).not.toThrow();
    });

    test('validateReviseBody rejects invalid noteId and body keys/types', () => {
      expect(() => validateReviseBody({}, 'invalid-id')).toThrow('NOTE_INVALID_REQUEST');
      expect(() => validateReviseBody(null, id(1))).toThrow('NOTE_INVALID_REQUEST');
      expect(() => validateReviseBody({
        operation_id: id(2)
      }, id(1))).toThrow('NOTE_INVALID_REQUEST');
      expect(() => validateReviseBody({
        note: 'text'
      }, id(1))).toThrow('NOTE_INVALID_REQUEST');
      expect(() => validateReviseBody({
        operation_id: id(2),
        note: 'text',
        extra: true
      }, id(1))).toThrow('NOTE_INVALID_REQUEST');
      expect(() => validateReviseBody({
        operation_id: id(2),
        note: 'text',
        date: '2026-08-01'
      }, id(1))).toThrow('NOTE_INVALID_REQUEST');
      expect(() => validateReviseBody({
        operation_id: 'bad',
        note: 'text'
      }, id(1))).toThrow('NOTE_INVALID_REQUEST');
      expect(() => validateReviseBody({
        operation_id: id(2),
        revises: 'bad',
        note: 'text'
      }, id(1))).toThrow('NOTE_INVALID_REQUEST');
      expect(() => validateReviseBody({
        operation_id: id(2),
        revises: 123,
        note: 'text'
      }, id(1))).toThrow('NOTE_INVALID_REQUEST');
      expect(() => validateReviseBody({
        operation_id: id(2),
        context_epoch: '',
        note: 'text'
      }, id(1))).toThrow('NOTE_INVALID_REQUEST');
      expect(() => validateReviseBody({
        operation_id: id(2),
        context_epoch: '   ',
        note: 'text'
      }, id(1))).toThrow('NOTE_INVALID_REQUEST');
      expect(() => validateReviseBody({
        operation_id: id(2),
        context_epoch: 123,
        note: 'text'
      }, id(1))).toThrow('NOTE_INVALID_REQUEST');
    });
  });

  describe('validateLinkBody', () => {
    const validLink = {
      operation_id: id(1),
      context_epoch: 'epoch-1',
      date: '2026-08-01',
      source_timestamp: '2026-08-01T10:00:00.000Z',
      source_line_sha256: 'a'.repeat(64)
    };

    test('accepts valid link body with or without context_epoch', () => {
      expect(() => validateLinkBody(validLink)).not.toThrow();
      const withoutEpoch = { ...validLink };
      delete withoutEpoch.context_epoch;
      expect(() => validateLinkBody(withoutEpoch)).not.toThrow();
    });

    test('rejects non-object, missing keys, or extra keys', () => {
      expect(() => validateLinkBody(null)).toThrow('NOTE_INVALID_REQUEST');
      expect(() => validateLinkBody([])).toThrow('NOTE_INVALID_REQUEST');
      expect(() => validateLinkBody({ ...validLink, extra: 'bad' })).toThrow('NOTE_INVALID_REQUEST');
      const missingOne = { ...validLink };
      delete missingOne.source_timestamp;
      expect(() => validateLinkBody(missingOne)).toThrow('NOTE_INVALID_REQUEST');
    });

    test('rejects invalid field types and values', () => {
      expect(() => validateLinkBody({ ...validLink, operation_id: 'bad-uuid' })).toThrow('NOTE_INVALID_REQUEST');
      expect(() => validateLinkBody({ ...validLink, context_epoch: '' })).toThrow('NOTE_INVALID_REQUEST');
      expect(() => validateLinkBody({ ...validLink, context_epoch: '   ' })).toThrow('NOTE_INVALID_REQUEST');
      expect(() => validateLinkBody({ ...validLink, context_epoch: 123 })).toThrow('NOTE_INVALID_REQUEST');
      expect(() => validateLinkBody({ ...validLink, date: '2026-02-30' })).toThrow('NOTE_INVALID_DATE');
      expect(() => validateLinkBody({ ...validLink, source_timestamp: '   ' })).toThrow('NOTE_INVALID_REQUEST');
      expect(() => validateLinkBody({ ...validLink, source_line_sha256: 'short' })).toThrow('NOTE_INVALID_REQUEST');
      expect(() => validateLinkBody({ ...validLink, source_line_sha256: 'A'.repeat(64) })).toThrow('NOTE_INVALID_REQUEST');
    });
  });

  describe('isValidLinkedSource', () => {
    test('accepts valid linked source object', () => {
      expect(isValidLinkedSource({
        type: 'caretaker_note',
        date: '2026-08-01',
        timestamp: '2026-08-01T12:00:00.000Z',
        line_sha256: 'a'.repeat(64)
      })).toBe(true);
    });

    test('rejects non-object, missing or invalid properties', () => {
      expect(isValidLinkedSource(null)).toBe(false);
      expect(isValidLinkedSource([])).toBe(false);
      expect(isValidLinkedSource({ type: 'other' })).toBe(false);
      expect(isValidLinkedSource({ type: 'caretaker_note', date: 'bad' })).toBe(false);
      expect(isValidLinkedSource({ type: 'caretaker_note', date: '2026-08-01', timestamp: '' })).toBe(false);
      expect(isValidLinkedSource({ type: 'caretaker_note', date: '2026-08-01', timestamp: '2026-08-01', line_sha256: 'short' })).toBe(false);
    });
  });

  describe('parseCandidateLine', () => {
    test('returns null for non-candidate lines', () => {
      expect(parseCandidateLine(Buffer.from('plain line'))).toBeNull();
      expect(parseCandidateLine(Buffer.from('{"type":"caretaker_note","note":"hello"}'))).toBeNull();
    });

    test('returns error for prefilter-positive decode or parse failures', () => {
      // Contains resident_note but invalid UTF-8
      const badUtf8 = Buffer.concat([Buffer.from('resident_note '), Buffer.from([0xff, 0xff])]);
      expect(parseCandidateLine(badUtf8)).toEqual({ error: 'DECODE_ERROR' });

      // Contains resident_note but invalid JSON
      const badJson = Buffer.from('resident_note {not valid json');
      expect(parseCandidateLine(badJson)).toEqual({ error: 'PARSE_ERROR' });
    });

    test('returns null for non-resident_note objects matching prefilter', () => {
      const line = Buffer.from('{"type":"other","message":"resident_note"}');
      expect(parseCandidateLine(line)).toBeNull();
      const nonObj = Buffer.from('["resident_note"]');
      expect(parseCandidateLine(nonObj)).toBeNull();
    });

    test('returns UNASSIGNABLE_ROW for resident_note rows with missing/empty note_id', () => {
      const line1 = Buffer.from('{"type":"resident_note","version":1}');
      expect(parseCandidateLine(line1)).toEqual({
        error: 'UNASSIGNABLE_ROW',
        parsed: { type: 'resident_note', version: 1 }
      });
      const line2 = Buffer.from('{"type":"resident_note","note_id":123}');
      expect(parseCandidateLine(line2)).toEqual({
        error: 'UNASSIGNABLE_ROW',
        parsed: { type: 'resident_note', note_id: 123 }
      });
    });

    test('recognizes standard and \\u-escaped resident_note rows', () => {
      const standard = Buffer.from(JSON.stringify({
        type: 'resident_note',
        version: 1,
        note_id: id(1)
      }));
      expect(parseCandidateLine(standard)).toEqual({
        ok: true,
        row: { type: 'resident_note', version: 1, note_id: id(1) }
      });

      const escaped = Buffer.from('{"type":"\\u0072esident_note","version":1,"note_id":"' + id(1) + '"}');
      expect(parseCandidateLine(escaped)).toEqual({
        ok: true,
        row: { type: 'resident_note', version: 1, note_id: id(1) }
      });
    });
  });

  describe('projectLedger and view projections', () => {
    const validRoot = (noteNum, resId = 'res-1', date = '2026-08-01', source = null) => ({
      type: 'resident_note',
      version: 1,
      note_id: id(noteNum),
      revision_id: id(noteNum),
      revises: null,
      terrarium_id: 'habitat',
      resident_id: resId,
      date,
      note: `Root note ${noteNum}`,
      source,
      context_epoch: 'epoch-1',
      entered_at: '2026-08-01T10:00:00.000Z',
      actor: { kind: 'keeper', label: 'Keeper' },
      request_hash: 'a'.repeat(64),
      _fileDate: date
    });

    const validEdit = (noteNum, revNum, revisesNum, text = 'Edited text', resId = 'res-1', date = '2026-08-01') => ({
      type: 'resident_note',
      version: 1,
      note_id: id(noteNum),
      revision_id: id(revNum),
      revises: id(revisesNum),
      terrarium_id: 'habitat',
      resident_id: resId,
      date,
      note: text,
      source: null,
      context_epoch: 'epoch-1',
      entered_at: '2026-08-01T12:00:00.000Z',
      actor: { kind: 'keeper', label: 'Keeper 2' },
      request_hash: 'b'.repeat(64),
      _fileDate: date
    });

    test('projects valid chains and edits properly for resident and date views', () => {
      const rows = [
        validRoot(1, 'res-1', '2026-08-01'),
        validEdit(1, 2, 1, 'Rev 2 of note 1', 'res-1', '2026-08-01'),
        validRoot(3, 'res-1', '2026-08-02'),
        validRoot(4, 'res-2', '2026-08-01')
      ];

      const resView = projectResidentView(rows, { terrariumId: 'habitat', residentId: 'res-1', skippedLines: 1 });
      expect(resView.skipped_lines).toBe(1);
      expect(resView.unavailable).toEqual([]);
      expect(resView.items).toHaveLength(2);
      // Newest date first: 2026-08-02 (note 3), then 2026-08-01 (note 1)
      expect(resView.items[0].note_id).toBe(id(3));
      expect(resView.items[1].note_id).toBe(id(1));
      expect(resView.items[1].note).toBe('Rev 2 of note 1');
      expect(resView.items[1].revisions).toHaveLength(2);
      expect(resView.items[1].revisions[0].revision_id).toBe(id(1));
      expect(resView.items[1].revisions[1].revision_id).toBe(id(2));
      // Resident view does not carry resident_id on items
      expect(resView.items[0].resident_id).toBeUndefined();

      const dateView = projectDateView(rows, { terrariumId: 'habitat', date: '2026-08-01', skippedLines: 1 });
      expect(dateView.skipped_lines).toBe(1);
      expect(dateView.unavailable).toEqual([]);
      expect(dateView.items).toHaveLength(2);
      // Date view carries resident_id on items
      expect(dateView.items.map(it => it.resident_id).sort()).toEqual(['res-1', 'res-2']);
    });

    test('accepts linked chain with source and 16000-byte text', () => {
      const source = {
        type: 'caretaker_note',
        date: '2026-08-01',
        timestamp: '2026-08-01T09:00:00.000Z',
        line_sha256: 'a'.repeat(64)
      };
      const longText = 'x'.repeat(10000);
      const rows = [
        { ...validRoot(10, 'res-1', '2026-08-01', source), note: longText },
        validEdit(10, 11, 10, longText + ' revised', 'res-1', '2026-08-01')
      ];

      const resView = projectResidentView(rows, { terrariumId: 'habitat', residentId: 'res-1' });
      expect(resView.unavailable).toEqual([]);
      expect(resView.items).toHaveLength(1);
      expect(resView.items[0].source).toEqual(source);
      expect(resView.items[0].note).toBe(longText + ' revised');
    });

    test('quarantines forked chain and duplicate revises', () => {
      const rows = [
        validRoot(1, 'res-1', '2026-08-01'),
        validEdit(1, 2, 1, 'Rev 2a', 'res-1', '2026-08-01'),
        validEdit(1, 3, 1, 'Rev 2b fork', 'res-1', '2026-08-01') // Fork: revises 1 again
      ];

      const resView = projectResidentView(rows, { terrariumId: 'habitat', residentId: 'res-1' });
      expect(resView.items).toHaveLength(0);
      expect(resView.unavailable).toEqual([{ note_id: id(1), date: '2026-08-01' }]);
    });

    test('quarantines duplicate revision_id across different notes', () => {
      const dupRevId = id(99);
      const rows = [
        validRoot(1, 'res-1', '2026-08-01'),
        { ...validEdit(1, 2, 1, 'Edit 1', 'res-1', '2026-08-01'), revision_id: dupRevId },
        validRoot(5, 'res-2', '2026-08-01'),
        { ...validEdit(5, 6, 5, 'Edit 2', 'res-2', '2026-08-01'), revision_id: dupRevId } // Duplicate revision_id
      ];

      const ledger = projectLedger(rows, { terrariumId: 'habitat' });
      expect(ledger.quarantinedNoteIds.has(id(1))).toBe(true);
      expect(ledger.quarantinedNoteIds.has(id(5))).toBe(true);
    });

    test('quarantines cross-note revises link', () => {
      const rows = [
        validRoot(1, 'res-1', '2026-08-01'),
        validRoot(2, 'res-2', '2026-08-01'),
        validEdit(2, 3, 1, 'Cross-link revises note 1', 'res-2', '2026-08-01')
      ];

      const ledger = projectLedger(rows, { terrariumId: 'habitat' });
      expect(ledger.quarantinedNoteIds.has(id(1))).toBe(true);
      expect(ledger.quarantinedNoteIds.has(id(2))).toBe(true);
    });

    test('quarantines cross-resident revises within same note_id', () => {
      const rows = [
        validRoot(1, 'res-1', '2026-08-01'),
        validEdit(1, 2, 1, 'Revise by different resident', 'res-2', '2026-08-01')
      ];

      const resView = projectResidentView(rows, { terrariumId: 'habitat', residentId: 'res-1' });
      expect(resView.items).toHaveLength(0);
      expect(resView.unavailable).toEqual([{ note_id: id(1), date: '2026-08-01' }]);
    });

    test('quarantines date mismatch vs filename date', () => {
      const badRow = { ...validRoot(1, 'res-1', '2026-08-01'), _fileDate: '2026-08-02' };
      const resView = projectResidentView([badRow], { terrariumId: 'habitat', residentId: 'res-1' });
      expect(resView.items).toHaveLength(0);
      expect(resView.unavailable).toEqual([{ note_id: id(1), date: '2026-08-01' }]);
    });

    test('quarantines date mismatch between revisions of the same chain', () => {
      const rows = [
        validRoot(1, 'res-1', '2026-08-01'),
        { ...validEdit(1, 2, 1, 'Moved date', 'res-1', '2026-08-02'), _fileDate: '2026-08-02' }
      ];
      const resView = projectResidentView(rows, { terrariumId: 'habitat', residentId: 'res-1' });
      expect(resView.items).toHaveLength(0);
      expect(resView.unavailable).toEqual([{ note_id: id(1), date: '2026-08-01' }]);
    });

    test('quarantines unknown version on root or edit', () => {
      const badRoot = { ...validRoot(1, 'res-1', '2026-08-01'), version: 2 };
      expect(projectResidentView([badRoot], { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);

      const rows = [
        validRoot(2, 'res-1', '2026-08-01'),
        { ...validEdit(2, 3, 2, 'bad version', 'res-1', '2026-08-01'), version: 99 }
      ];
      expect(projectResidentView(rows, { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);
    });

    test('quarantines root with revises !== null or revision_id !== note_id', () => {
      const badRevises = { ...validRoot(1, 'res-1', '2026-08-01'), revises: id(9) };
      expect(projectResidentView([badRevises], { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);

      const badRevId = { ...validRoot(2, 'res-1', '2026-08-01'), revision_id: id(99) };
      expect(projectResidentView([badRevId], { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);
    });

    test('quarantines terrarium mismatch', () => {
      const badTerra = { ...validRoot(1, 'res-1', '2026-08-01'), terrarium_id: 'other-hab' };
      expect(projectResidentView([badTerra], { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);
    });

    test('quarantines invalid text, empty note, control characters, lone surrogates, and >4000 chars in persisted row; accepts 4000-emoji note (16000 bytes)', () => {
      const emptyNote = { ...validRoot(1, 'res-1', '2026-08-01'), note: '   ' };
      expect(projectResidentView([emptyNote], { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);

      const ctrlNote = { ...validRoot(2, 'res-1', '2026-08-01'), note: 'bad\u0000text' };
      expect(projectResidentView([ctrlNote], { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);

      const surrogateNote = { ...validRoot(3, 'res-1', '2026-08-01'), note: 'bad\uD800surrogate' };
      expect(projectResidentView([surrogateNote], { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);

      const tooLongAscii = { ...validRoot(4, 'res-1', '2026-08-01'), note: 'a'.repeat(4001) };
      expect(projectResidentView([tooLongAscii], { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);

      const tooLongEmoji = { ...validRoot(5, 'res-1', '2026-08-01'), note: '🦎'.repeat(4001) };
      expect(projectResidentView([tooLongEmoji], { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);

      // 4000 emoji is 4000 code points but 16000 UTF-8 bytes: valid for v1 reader
      const emoji4000Text = '🦎'.repeat(4000);
      expect(Buffer.byteLength(emoji4000Text, 'utf8')).toBe(16000);
      const validEmojiRoot = { ...validRoot(6, 'res-1', '2026-08-01'), note: emoji4000Text };
      const resView = projectResidentView([validEmojiRoot], { terrariumId: 'habitat', residentId: 'res-1' });
      expect(resView.items).toHaveLength(1);
      expect(resView.unavailable).toHaveLength(0);
      expect(resView.items[0].note).toBe(emoji4000Text);
    });

    test('quarantines invalid entered_at, actor, or resident_id on root and edit', () => {
      const badTime = { ...validRoot(1, 'res-1', '2026-08-01'), entered_at: 'not-iso' };
      expect(projectResidentView([badTime], { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);

      const badActor = { ...validRoot(2, 'res-1', '2026-08-01'), actor: 'not-an-object' };
      expect(projectResidentView([badActor], { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);

      const badRes = { ...validRoot(3, 'res-1', '2026-08-01'), resident_id: '' };
      expect(projectResidentView([badRes], { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);

      const rows = [
        validRoot(4, 'res-1', '2026-08-01'),
        { ...validEdit(4, 5, 4, 'ok', 'res-1', '2026-08-01'), actor: null }
      ];
      expect(projectResidentView(rows, { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);
    });

    test('quarantines edit revision with non-null source or null revises (second root)', () => {
      const rows1 = [
        validRoot(1, 'res-1', '2026-08-01'),
        { ...validEdit(1, 2, 1, 'bad source', 'res-1', '2026-08-01'), source: { type: 'caretaker_note' } }
      ];
      expect(projectResidentView(rows1, { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);

      const rows2 = [
        validRoot(2, 'res-1', '2026-08-01'),
        { ...validEdit(2, 3, 2, 'second root', 'res-1', '2026-08-01'), revises: null }
      ];
      expect(projectResidentView(rows2, { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);
    });

    test('date view carries resident_id on unavailable entries', () => {
      const rows = [
        validRoot(1, 'res-1', '2026-08-01'),
        { ...validRoot(2, 'res-2', '2026-08-01'), version: 99 } // Quarantined
      ];

      const dateView = projectDateView(rows, { terrariumId: 'habitat', date: '2026-08-01' });
      expect(dateView.items).toHaveLength(1);
      expect(dateView.unavailable).toEqual([{
        note_id: id(2),
        date: '2026-08-01',
        resident_id: 'res-2'
      }]);
    });

    test('quarantines invalid note_id, invalid root source, and invalid edit rows', () => {
      // 1. non-UUIDv4 note_id
      const badNoteId = { ...validRoot(1, 'res-1', '2026-08-01'), note_id: 'bad-uuid', revision_id: 'bad-uuid' };
      expect(projectResidentView([badNoteId], { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);

      // 2. root source !== null but invalid source
      const badSourceRoot = { ...validRoot(2, 'res-1', '2026-08-01'), source: { type: 'unknown' } };
      expect(projectResidentView([badSourceRoot], { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);

      // 3. edit terrarium_id mismatch
      const editTerraMismatch = [
        validRoot(3, 'res-1', '2026-08-01'),
        { ...validEdit(3, 4, 3, 'Edit', 'res-1', '2026-08-01'), terrarium_id: 'other-terrarium' }
      ];
      expect(projectResidentView(editTerraMismatch, { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);

      // 4. edit date !== _fileDate
      const editFileDateMismatch = [
        validRoot(5, 'res-1', '2026-08-01'),
        { ...validEdit(5, 6, 5, 'Edit', 'res-1', '2026-08-01'), _fileDate: '2026-08-02' }
      ];
      expect(projectResidentView(editFileDateMismatch, { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);

      // 5. edit invalid revision_id
      const editBadRevId = [
        validRoot(7, 'res-1', '2026-08-01'),
        { ...validEdit(7, 8, 7, 'Edit', 'res-1', '2026-08-01'), revision_id: 'not-a-uuid' }
      ];
      expect(projectResidentView(editBadRevId, { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);

      // 6. edit invalid text
      const editBadText = [
        validRoot(9, 'res-1', '2026-08-01'),
        { ...validEdit(9, 10, 9, 'bad\u0000text', 'res-1', '2026-08-01') }
      ];
      expect(projectResidentView(editBadText, { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);

      // 7. edit invalid entered_at
      const editBadEnteredAt = [
        validRoot(11, 'res-1', '2026-08-01'),
        { ...validEdit(11, 12, 11, 'Edit', 'res-1', '2026-08-01'), entered_at: 'bad-time' }
      ];
      expect(projectResidentView(editBadEnteredAt, { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);
    });

    test('deterministic tiebreaking in resident view items and unavailable lists', () => {
      // Tied date and tied root created_at
      const itemA = { ...validRoot(1, 'res-1', '2026-08-01'), note_id: id(1), revision_id: id(1), entered_at: '2026-08-01T12:00:00.000Z' };
      const itemB = { ...validRoot(2, 'res-1', '2026-08-01'), note_id: id(2), revision_id: id(2), entered_at: '2026-08-01T12:00:00.000Z' };
      const resView = projectResidentView([itemA, itemB], { terrariumId: 'habitat', residentId: 'res-1' });
      expect(resView.items).toHaveLength(2);
      expect(resView.items[0].note_id).toBe(id(2)); // b > a
      expect(resView.items[1].note_id).toBe(id(1));

      // Tied date in unavailable list
      const unavailA = { ...validRoot(3, 'res-1', '2026-08-01'), version: 99 };
      const unavailB = { ...validRoot(4, 'res-1', '2026-08-01'), version: 99 };
      const unavailC = { ...validRoot(5, 'res-1', '2026-08-02'), version: 99 };
      const resViewUnavail = projectResidentView([unavailA, unavailB, unavailC], { terrariumId: 'habitat', residentId: 'res-1' });
      expect(resViewUnavail.unavailable).toHaveLength(3);
      expect(resViewUnavail.unavailable[0].note_id).toBe(id(5)); // Newest date first
      expect(resViewUnavail.unavailable[1].note_id).toBe(id(4)); // b > a on same date
      expect(resViewUnavail.unavailable[2].note_id).toBe(id(3));
    });

    test('deterministic tiebreaking in date view and handles non-string revision_id / text', () => {
      // Tied created_at in date view
      const itemA = { ...validRoot(1, 'res-1', '2026-08-01'), note_id: id(1), revision_id: id(1), entered_at: '2026-08-01T12:00:00.000Z' };
      const itemB = { ...validRoot(2, 'res-2', '2026-08-01'), note_id: id(2), revision_id: id(2), entered_at: '2026-08-01T12:00:00.000Z' };
      const itemC = { ...validRoot(3, 'res-1', '2026-08-01'), note_id: id(3), revision_id: id(3), entered_at: '2026-08-01T15:00:00.000Z' };
      const dateView = projectDateView([itemA, itemB, itemC], { terrariumId: 'habitat', date: '2026-08-01' });
      expect(dateView.items).toHaveLength(3);
      expect(dateView.items[0].note_id).toBe(id(3)); // 15:00 > 12:00
      expect(dateView.items[1].note_id).toBe(id(2)); // tiebreak b > a
      expect(dateView.items[2].note_id).toBe(id(1));

      // Same date, different created_at in projectResidentView
      const resViewDiffTime = projectResidentView([itemA, itemC], { terrariumId: 'habitat', residentId: 'res-1' });
      expect(resViewDiffTime.items[0].note_id).toBe(id(3));
      expect(resViewDiffTime.items[1].note_id).toBe(id(1));

      // Non-string note text in row
      const nonStringText = { ...validRoot(4, 'res-1', '2026-08-01'), note: null };
      expect(projectResidentView([nonStringText], { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);

      // Non-string revision_id in row
      const nonStringRevId = { ...validRoot(5, 'res-1', '2026-08-01'), revision_id: 123 };
      expect(projectResidentView([nonStringRevId], { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);

      // Quarantined row with missing resident_id and an unavailable item with a different date in date view
      const missingResId = { ...validRoot(6, '', '2026-08-01'), resident_id: '', version: 99 };
      const missingResId2 = { ...validRoot(7, 'res-2', '2026-08-01'), version: 99 };
      const otherDateUnavail = { ...validRoot(8, 'res-1', '2026-08-02'), version: 99 };
      const dateView2 = projectDateView([missingResId, missingResId2, otherDateUnavail], { terrariumId: 'habitat', date: '2026-08-01' });
      expect(dateView2.unavailable).toHaveLength(2);
      expect(dateView2.unavailable[0].note_id).toBe(id(7)); // b > a (7 > 6)
      expect(dateView2.unavailable[1].note_id).toBe(id(6));
      expect(dateView2.unavailable[1].resident_id).toBeNull();

      // Root without date taking _fileDate and empty date in unavailable sorting with multiple items
      const unavailEmptyDate = { ...validRoot(8, 'res-1', ''), date: '', _fileDate: '', version: 99 };
      const unavailHasDate = { ...validRoot(9, 'res-1', '2026-08-01'), version: 99 };
      const resViewEmptyDate = projectResidentView([unavailEmptyDate, unavailHasDate], { terrariumId: 'habitat', residentId: 'res-1' });
      expect(resViewEmptyDate.unavailable).toHaveLength(2);
      expect(resViewEmptyDate.unavailable[0].note_id).toBe(id(9)); // 2026-08-01 > empty string
      expect(resViewEmptyDate.unavailable[1].note_id).toBe(id(8));
    });

    test('committedRevisionReplay builds committed representation with unavailable: true', () => {
      const root = validRoot(1, 'res-1', '2026-08-01');
      const replay = committedRevisionReplay({ row: root });
      expect(replay).toEqual({
        note_id: id(1),
        date: '2026-08-01',
        note: 'Root note 1',
        revision_id: id(1),
        source: null,
        created_at: '2026-08-01T10:00:00.000Z',
        updated_at: '2026-08-01T10:00:00.000Z',
        actor: { kind: 'keeper', label: 'Keeper' },
        revisions: [{
          revision_id: id(1),
          note: 'Root note 1',
          entered_at: '2026-08-01T10:00:00.000Z',
          actor: { kind: 'keeper', label: 'Keeper' }
        }],
        unavailable: true
      });
    });

    test('retains identifiers from malformed edit targeting valid root, quarantines chain and does not count in skipped_lines', () => {
      const root = validRoot(1, 'res-1', '2026-08-01');
      const malformedEdit = {
        type: 'resident_note',
        version: 1,
        note_id: 'bad-note-id', // bad note_id!
        revision_id: id(2),
        revises: id(1), // valid revises identifying root chain
        terrarium_id: 'habitat',
        resident_id: 'res-1',
        date: '2026-08-01',
        note: 'Valid text',
        source: null,
        context_epoch: 'epoch-1',
        entered_at: '2026-08-01T12:00:00.000Z',
        actor: { kind: 'keeper', label: 'Keeper' },
        request_hash: 'c'.repeat(64),
        _fileDate: '2026-08-01'
      };

      const resView = projectResidentView([root, malformedEdit], { terrariumId: 'habitat', residentId: 'res-1', skippedLines: 0 });
      expect(resView.items).toEqual([]); // no item
      expect(resView.unavailable).toEqual([{ note_id: id(1), date: '2026-08-01' }]); // that chain in unavailable
      expect(resView.skipped_lines).toBe(0); // not counted in skipped_lines because it was assignable!
    });

    test('complete v1 row validation: rejects impossible Gregorian date, invalid entered_at, actor, request_hash, context_epoch, and non-UUIDv4 ids', () => {
      // 1. Gregorian date: reject 2026-02-30
      const badDateRow = { ...validRoot(1, 'res-1', '2026-02-30'), _fileDate: '2026-02-30' };
      const resBadDate = projectResidentView([badDateRow], { terrariumId: 'habitat', residentId: 'res-1' });
      expect(resBadDate.items).toHaveLength(0);
      expect(resBadDate.unavailable).toHaveLength(1);

      // 2. entered_at ISO string
      const badEnteredAt = { ...validRoot(2, 'res-1', '2026-08-01'), entered_at: '2026-08-01 10:00:00' };
      const resBadEnteredAt = projectResidentView([badEnteredAt], { terrariumId: 'habitat', residentId: 'res-1' });
      expect(resBadEnteredAt.items).toHaveLength(0);
      expect(resBadEnteredAt.unavailable).toHaveLength(1);

      // 3. actor.kind must be in {keeper, demo, local} with string label
      const badActorKind = { ...validRoot(3, 'res-1', '2026-08-01'), actor: { kind: 'system', label: 'System' } };
      expect(projectResidentView([badActorKind], { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);

      const badActorLabel = { ...validRoot(4, 'res-1', '2026-08-01'), actor: { kind: 'keeper', label: 123 } };
      expect(projectResidentView([badActorLabel], { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);

      // 4. request_hash must be 64 lowercase hex
      const shortHash = { ...validRoot(5, 'res-1', '2026-08-01'), request_hash: 'a'.repeat(63) };
      expect(projectResidentView([shortHash], { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);

      const upperHash = { ...validRoot(6, 'res-1', '2026-08-01'), request_hash: 'A'.repeat(64) };
      expect(projectResidentView([upperHash], { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);

      // 5. context_epoch must be a non-empty string
      const emptyEpoch = { ...validRoot(7, 'res-1', '2026-08-01'), context_epoch: '' };
      expect(projectResidentView([emptyEpoch], { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);

      // 6. ids must be lowercase UUIDv4
      const nonUuidNoteId = { ...validRoot(8, 'res-1', '2026-08-01'), note_id: 'not-a-uuid', revision_id: 'not-a-uuid' };
      expect(projectResidentView([nonUuidNoteId], { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);

      const upperUuid = { ...validRoot(9, 'res-1', '2026-08-01'), note_id: id(9).toUpperCase(), revision_id: id(9).toUpperCase() };
      expect(projectResidentView([upperUuid], { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);

      // 7. Unassignable row: no note_id, no revision_id, no revises -> counted in skipped_lines
      const unassignable = {
        type: 'resident_note',
        version: 1,
        note: 'unassignable row without ids',
        _fileDate: '2026-08-01'
      };
      const resUnassignable = projectResidentView([unassignable], { terrariumId: 'habitat', residentId: 'res-1', skippedLines: 0 });
      expect(resUnassignable.skipped_lines).toBe(1);
      expect(resUnassignable.unavailable).toHaveLength(0);
      expect(resUnassignable.items).toHaveLength(0);

      // 8. Row where note_id is invalid and revises is null, but revision_id was known -> falls back to implicated[0]
      const rootRow = validRoot(10, 'res-1', '2026-08-01');
      const rowFallback = {
        type: 'resident_note',
        version: 1,
        note_id: 'bad-id',
        revision_id: id(10), // matches rootRow's revision_id in revToNote
        revises: null,
        _fileDate: '2026-08-01'
      };
      const resFallback = projectResidentView([rootRow, rowFallback], { terrariumId: 'habitat', residentId: 'res-1' });
      expect(resFallback.unavailable).toHaveLength(1);
    });

    test('isRowValidV1 and parseCandidateLine branch coverage for edge cases', () => {
      expect(projectResidentView([null, [], 'not-an-object', { type: 'other', version: 1 }], { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);
      expect(projectResidentView([{ type: 'resident_note', version: 2, note_id: id(1), revision_id: id(1), revises: null, _fileDate: '2026-08-01' }], { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);

      const baseValid = validRoot(1, 'res-1', '2026-08-01');
      // Root with invalid source
      expect(projectResidentView([{ ...baseValid, source: { type: 'invalid' } }], { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);

      // Edit with non-string revises
      const editNonStringRevises = {
        ...validEdit(1, 2, 1, 'text', 'res-1', '2026-08-01'),
        revises: 123
      };
      expect(projectResidentView([baseValid, editNonStringRevises], { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);

      // Edit with invalid UUID revises
      const editBadRevises = {
        ...validEdit(1, 2, 1, 'text', 'res-1', '2026-08-01'),
        revises: 'not-a-uuid'
      };
      expect(projectResidentView([baseValid, editBadRevises], { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);

      // Edit with non-null source
      const editNonNullSource = {
        ...validEdit(1, 2, 1, 'text', 'res-1', '2026-08-01'),
        source: { type: 'caretaker_note' }
      };
      expect(projectResidentView([baseValid, editNonNullSource], { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);

      // parseCandidateLine hasIdentifier branches
      const lineWithOnlyRevId = Buffer.from(JSON.stringify({
        type: 'resident_note',
        note_id: '',
        revision_id: id(1)
      }));
      expect(parseCandidateLine(lineWithOnlyRevId)).toEqual({
        ok: true,
        row: { type: 'resident_note', note_id: '', revision_id: id(1) }
      });

      const lineWithOnlyRevises = Buffer.from(JSON.stringify({
        type: 'resident_note',
        note_id: 123,
        revision_id: null,
        revises: id(1)
      }));
      expect(parseCandidateLine(lineWithOnlyRevises)).toEqual({
        ok: true,
        row: { type: 'resident_note', note_id: 123, revision_id: null, revises: id(1) }
      });
    });

    test('buildRevisionMap resolves reversed anonymous revision chain in bounded O(n) visits', () => {
      const rows = [];
      const N = 500;
      for (let i = N; i >= 2; i--) {
        rows.push({
          type: 'resident_note',
          version: 1,
          note_id: null, // anonymous
          revision_id: id(i),
          revises: id(i - 1),
          _fileDate: '2026-08-01'
        });
      }
      rows.push({
        type: 'resident_note',
        version: 1,
        note_id: id(1),
        revision_id: id(1),
        revises: null,
        _fileDate: '2026-08-01'
      });

      let rowVisits = 0;
      let queueSteps = 0;
      const options = {
        onRowVisit: () => { rowVisits++; },
        onQueueStep: () => { queueSteps++; }
      };

      const ledger = projectLedger(rows, { terrariumId: 'habitat', options });
      expect(rowVisits).toBe(N);
      expect(queueSteps).toBeLessThanOrEqual(N);
      expect(rowVisits + queueSteps).toBeLessThan(N * 3);

      for (let i = 1; i <= N; i++) {
        expect(ledger.allRevisions.has(id(i))).toBe(true);
      }
      expect(ledger.quarantinedNoteIds.has(id(1))).toBe(true);
    });

    test('isIsoDateValid strict canonical round-trip rejects impossible dates and non-canonical forms', () => {
      const base = validRoot(1, 'res-1', '2026-08-01');

      // Valid canonical ISO
      expect(projectResidentView([{ ...base, entered_at: '2026-08-01T12:00:00.000Z' }], { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(1);

      // Impossible dates that Date.parse normalizes but round-trip rejects
      expect(projectResidentView([{ ...base, entered_at: '2026-02-30T12:00:00.000Z' }], { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);
      expect(projectResidentView([{ ...base, entered_at: '2026-04-31T12:00:00.000Z' }], { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);
      expect(projectResidentView([{ ...base, entered_at: '2026-13-01T12:00:00.000Z' }], { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);
      expect(projectResidentView([{ ...base, entered_at: '0000-01-01T00:00:00.000Z' }], { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);

      // Non-canonical formats (missing milliseconds, too many digits, not UTC Z)
      expect(projectResidentView([{ ...base, entered_at: '2026-08-01T12:00:00Z' }], { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);
      expect(projectResidentView([{ ...base, entered_at: '2026-08-01T12:00:00.00Z' }], { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);
      expect(projectResidentView([{ ...base, entered_at: '2026-08-01T12:00:00.0000Z' }], { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);
      expect(projectResidentView([{ ...base, entered_at: '2026-08-01T12:00:00.000+00:00' }], { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);
      expect(projectResidentView([{ ...base, entered_at: null }], { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);
      expect(projectResidentView([{ ...base, entered_at: '' }], { terrariumId: 'habitat', residentId: 'res-1' }).items).toHaveLength(0);
    });
  });
});
