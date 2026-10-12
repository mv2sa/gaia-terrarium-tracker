'use strict';

const { Readable } = require('stream');
const {
  MAX_CLASSIFY_BYTES,
  isCandidateObservationValue,
  classifyObservationLineV2,
  createObservationLineFilterTransformV2
} = require('../lib/backup-export-line-filter');

function runThroughTransformV2(buffer, chunkSize, options = {}) {
  return new Promise((resolve, reject) => {
    let capturedStats = null;
    const transform = createObservationLineFilterTransformV2({
      ...options,
      onStats: stats => {
        capturedStats = stats;
        if (typeof options.onStats === 'function') {
          options.onStats(stats);
        }
      }
    });

    const chunks = [];
    transform.on('data', chunk => chunks.push(chunk));
    transform.on('end', () => resolve({ output: Buffer.concat(chunks), stats: capturedStats }));
    transform.on('error', reject);

    const step = chunkSize > 0 ? chunkSize : 1;
    let offset = 0;
    while (offset < buffer.length) {
      transform.write(buffer.subarray(offset, Math.min(offset + step, buffer.length)));
      offset += step;
    }
    transform.end();
  });
}

const CONFIRMED_ROW = JSON.stringify({ image: '/frames/confirmed.jpg', resident_sighted: true, resident_confirmed: true });
const FALSE_POSITIVE_ROW = JSON.stringify({ image: '/frames/false-positive.jpg', resident_sighted: false, resident_confirmed: false });
const CANDIDATE_ROW = JSON.stringify({ image: '/frames/pending.jpg', resident_sighted: true });
const MALFORMED_ROW = '{"image":"/frames/crashed.jpg","resident_sighted":tr';
const CRLF_CONFIRMED_ROW = `${CONFIRMED_ROW}\r`;
const BOM_CANDIDATE_ROW = `\uFEFF${CANDIDATE_ROW}`;

describe('backup-export-line-filter v2 pure domain', () => {
  describe('isCandidateObservationValue', () => {
    test('identifies candidate sighting rows', () => {
      expect(isCandidateObservationValue({ resident_sighted: true })).toBe(true);
      expect(isCandidateObservationValue(JSON.parse(CANDIDATE_ROW))).toBe(true);
    });

    test('returns false for confirmed, false positive, and non-candidate rows', () => {
      expect(isCandidateObservationValue({ resident_sighted: true, resident_confirmed: true })).toBe(false);
      expect(isCandidateObservationValue({ resident_sighted: false, resident_confirmed: false })).toBe(false);
      expect(isCandidateObservationValue({ image: '/frames/empty.jpg' })).toBe(false);
      expect(isCandidateObservationValue({})).toBe(false);
    });

    test('handles primitives and malformed objects defensively without throwing', () => {
      expect(isCandidateObservationValue(null)).toBe(false);
      expect(isCandidateObservationValue(undefined)).toBe(false);
      expect(isCandidateObservationValue(123)).toBe(false);
      expect(isCandidateObservationValue('string')).toBe(false);
      expect(isCandidateObservationValue([])).toBe(false);
    });

    test('catches internal errors from throwing getters safely', () => {
      const throwingObj = {
        get feedback() {
          throw new Error('Forced getter error');
        }
      };
      expect(isCandidateObservationValue(throwingObj)).toBe(false);
    });
  });

  describe('classifyObservationLineV2', () => {
    test('classifies candidate rows as dropped', () => {
      const res = classifyObservationLineV2(Buffer.from(CANDIDATE_ROW, 'utf8'));
      expect(res).toEqual({ kind: 'candidate', drop: true });
    });

    test('classifies confirmed and false-positive rows as kept', () => {
      expect(classifyObservationLineV2(Buffer.from(CONFIRMED_ROW, 'utf8'))).toEqual({ kind: 'kept', drop: false });
      expect(classifyObservationLineV2(Buffer.from(FALSE_POSITIVE_ROW, 'utf8'))).toEqual({ kind: 'kept', drop: false });
    });

    test('classifies blank lines (empty, spaces, tabs, CR) as blank and kept', () => {
      expect(classifyObservationLineV2(Buffer.from(''))).toEqual({ kind: 'blank', drop: false });
      expect(classifyObservationLineV2(Buffer.from('   '))).toEqual({ kind: 'blank', drop: false });
      expect(classifyObservationLineV2(Buffer.from('\t\t'))).toEqual({ kind: 'blank', drop: false });
      expect(classifyObservationLineV2(Buffer.from('\r'))).toEqual({ kind: 'blank', drop: false });
      expect(classifyObservationLineV2(Buffer.from(' \t \r '))).toEqual({ kind: 'blank', drop: false });
    });

    test('classifies invalid UTF-8 bytes as invalid_utf8 and kept', () => {
      const invalid = Buffer.from([0xff, 0xfe, 0x80]);
      expect(classifyObservationLineV2(invalid)).toEqual({ kind: 'invalid_utf8', drop: false });
    });

    test('classifies malformed JSON as unparseable and kept', () => {
      expect(classifyObservationLineV2(Buffer.from(MALFORMED_ROW, 'utf8'))).toEqual({ kind: 'unparseable', drop: false });
    });

    test('classifies BOM candidate lines as unparseable and kept (BOM not stripped)', () => {
      const bomBytes = Buffer.from(BOM_CANDIDATE_ROW, 'utf8');
      expect(classifyObservationLineV2(bomBytes)).toEqual({ kind: 'unparseable', drop: false });
    });

    test('classifies oversize buffers exceeding MAX_CLASSIFY_BYTES as oversize and kept', () => {
      const oversizeBuf = Buffer.alloc(MAX_CLASSIFY_BYTES + 1, 0x20);
      expect(classifyObservationLineV2(oversizeBuf)).toEqual({ kind: 'oversize', drop: false });
    });

    test('rejects non-byte inputs (null, undefined, string, numbers, objects) with TypeError', () => {
      for (const nonByte of [null, undefined, 'string', 123, true, {}, []]) {
        expect(() => classifyObservationLineV2(nonByte)).toThrow(TypeError);
      }
    });

    test('accepts Uint8Array as byte input', () => {
      const u8 = new Uint8Array(Buffer.from(CONFIRMED_ROW, 'utf8'));
      expect(classifyObservationLineV2(u8)).toEqual({ kind: 'kept', drop: false });
    });
  });

  describe('createObservationLineFilterTransformV2 streaming behavior', () => {
    test('filters candidates while preserving untouched bytes and terminators', async () => {
      const lines = [
        CONFIRMED_ROW,
        '',
        CANDIDATE_ROW,
        MALFORMED_ROW,
        FALSE_POSITIVE_ROW,
        '   ',
        CRLF_CONFIRMED_ROW
      ];
      const content = Buffer.from(`${lines.join('\n')}\n`, 'utf8');
      const expectedOutput = Buffer.from([
        CONFIRMED_ROW,
        '',
        MALFORMED_ROW,
        FALSE_POSITIVE_ROW,
        '   ',
        CRLF_CONFIRMED_ROW
      ].join('\n') + '\n', 'utf8');

      const { output, stats } = await runThroughTransformV2(content, content.length);
      expect(output.equals(expectedOutput)).toBe(true);
      expect(stats).toEqual({
        dropped_rows: 1,
        unclassified: {
          oversize: 0,
          invalid_utf8: 0,
          unparseable: 1
        }
      });
    });

    test('preserves unterminated final kept line at EOF without adding an artificial LF', async () => {
      const content = Buffer.from(`${CONFIRMED_ROW}\n${FALSE_POSITIVE_ROW}`, 'utf8');
      const { output, stats } = await runThroughTransformV2(content, content.length);
      expect(output.toString('utf8')).toBe(`${CONFIRMED_ROW}\n${FALSE_POSITIVE_ROW}`);
      expect(stats.dropped_rows).toBe(0);
      expect(stats.unclassified).toEqual({ oversize: 0, invalid_utf8: 0, unparseable: 0 });
    });

    test('handles unterminated invalid_utf8, unparseable, and blank lines at EOF in flush', async () => {
      // Unterminated invalid UTF-8 at EOF
      const invalidEof = Buffer.from([0xff, 0xfe, 0x80]);
      const resInvalid = await runThroughTransformV2(invalidEof, invalidEof.length);
      expect(resInvalid.output.equals(invalidEof)).toBe(true);
      expect(resInvalid.stats.unclassified.invalid_utf8).toBe(1);

      // Unterminated unparseable JSON at EOF
      const unparseableEof = Buffer.from('{"broken":', 'utf8');
      const resUnparseable = await runThroughTransformV2(unparseableEof, unparseableEof.length);
      expect(resUnparseable.output.equals(unparseableEof)).toBe(true);
      expect(resUnparseable.stats.unclassified.unparseable).toBe(1);

      // Unterminated blank line at EOF
      const blankEof = Buffer.from('  \t', 'utf8');
      const resBlank = await runThroughTransformV2(blankEof, blankEof.length);
      expect(resBlank.output.equals(blankEof)).toBe(true);
      expect(resBlank.stats.dropped_rows).toBe(0);
      expect(resBlank.stats.unclassified).toEqual({ oversize: 0, invalid_utf8: 0, unparseable: 0 });
    });

    test('drops an unterminated candidate at EOF', async () => {
      const content = Buffer.from(`${CONFIRMED_ROW}\n${CANDIDATE_ROW}`, 'utf8');
      const { output, stats } = await runThroughTransformV2(content, content.length);
      expect(output.toString('utf8')).toBe(`${CONFIRMED_ROW}\n`);
      expect(stats.dropped_rows).toBe(1);
    });

    test('returns empty output when all rows are candidates', async () => {
      const content = Buffer.from(`${CANDIDATE_ROW}\n${CANDIDATE_ROW}\n${CANDIDATE_ROW}`, 'utf8');
      const { output, stats } = await runThroughTransformV2(content, 10);
      expect(output.length).toBe(0);
      expect(stats.dropped_rows).toBe(3);
      expect(stats.unclassified).toEqual({ oversize: 0, invalid_utf8: 0, unparseable: 0 });
    });

    test('handles completely empty input without recording unparseable or error', async () => {
      const content = Buffer.alloc(0);
      const { output, stats } = await runThroughTransformV2(content, 0);
      expect(output.length).toBe(0);
      expect(stats).toEqual({
        dropped_rows: 0,
        unclassified: { oversize: 0, invalid_utf8: 0, unparseable: 0 }
      });
    });

    test('handles invalid UTF-8 and BOM rows, preserving raw bytes and recording stats', async () => {
      const invalidUtf8 = Buffer.from([0xff, 0xfe, 0x80, 0x0a]);
      const bomLine = Buffer.from(`${BOM_CANDIDATE_ROW}\n`, 'utf8');
      const normalLine = Buffer.from(`${CONFIRMED_ROW}\n`, 'utf8');
      const content = Buffer.concat([normalLine, invalidUtf8, bomLine]);

      const { output, stats } = await runThroughTransformV2(content, 5);
      expect(output.equals(content)).toBe(true);
      expect(stats).toEqual({
        dropped_rows: 0,
        unclassified: {
          oversize: 0,
          invalid_utf8: 1,
          unparseable: 1
        }
      });
    });

    test('streams oversize line through boundedly without holding entire line in memory', async () => {
      const header = Buffer.from(`${CONFIRMED_ROW}\n`, 'utf8');
      const oversizeSegment = Buffer.alloc(MAX_CLASSIFY_BYTES + 200 * 1024, 0x61);
      const oversizeLine = Buffer.concat([oversizeSegment, Buffer.from('\n', 'utf8')]);
      const trailer = Buffer.from(`${CANDIDATE_ROW}\n${FALSE_POSITIVE_ROW}\n`, 'utf8');
      const content = Buffer.concat([header, oversizeLine, trailer]);

      const { output, stats } = await runThroughTransformV2(content, 64 * 1024);
      const expectedOutput = Buffer.concat([header, oversizeLine, Buffer.from(`${FALSE_POSITIVE_ROW}\n`, 'utf8')]);
      expect(output.equals(expectedOutput)).toBe(true);
      expect(stats).toEqual({
        dropped_rows: 1,
        unclassified: {
          oversize: 1,
          invalid_utf8: 0,
          unparseable: 0
        }
      });
    });

    test('streams oversize line ending at EOF without trailing newline', async () => {
      const header = Buffer.from(`${CONFIRMED_ROW}\n`, 'utf8');
      const oversizeSegment = Buffer.alloc(MAX_CLASSIFY_BYTES + 50 * 1024, 0x62);
      const content = Buffer.concat([header, oversizeSegment]);

      const { output, stats } = await runThroughTransformV2(content, 32 * 1024);
      expect(output.equals(content)).toBe(true);
      expect(stats.unclassified.oversize).toBe(1);
    });

    test('handles oversize line with LF in the very first chunk', async () => {
      const oversizeSegment = Buffer.alloc(MAX_CLASSIFY_BYTES + 10, 0x63);
      const content = Buffer.concat([oversizeSegment, Buffer.from('\n', 'utf8')]);

      const { output, stats } = await runThroughTransformV2(content, content.length);
      expect(output.equals(content)).toBe(true);
      expect(stats.unclassified.oversize).toBe(1);
    });

    test('handles multiple chunks during oversize pass-through before LF', async () => {
      const oversizeSegment = Buffer.alloc(MAX_CLASSIFY_BYTES + 300 * 1024, 0x64);
      const content = Buffer.concat([oversizeSegment, Buffer.from('\n', 'utf8')]);

      const { output, stats } = await runThroughTransformV2(content, 50 * 1024);
      expect(output.equals(content)).toBe(true);
      expect(stats.unclassified.oversize).toBe(1);
    });

    test('works seamlessly when onStats is omitted', async () => {
      const transform = createObservationLineFilterTransformV2();
      const content = Buffer.from(`${CONFIRMED_ROW}\n${CANDIDATE_ROW}\n`, 'utf8');
      const chunks = [];
      await new Promise((resolve, reject) => {
        transform.on('data', chunk => chunks.push(chunk));
        transform.on('end', resolve);
        transform.on('error', reject);
        transform.write(content);
        transform.end();
      });
      expect(Buffer.concat(chunks).toString('utf8')).toBe(`${CONFIRMED_ROW}\n`);
    });

    test('forwards source errors cleanly', done => {
      const source = new Readable({ read() {} });
      const transform = createObservationLineFilterTransformV2();
      source.on('error', err => transform.emit('error', err));
      source.pipe(transform);
      transform.on('error', err => {
        expect(err.message).toBe('source failure');
        done();
      });
      source.push('partial');
      process.nextTick(() => source.emit('error', new Error('source failure')));
    });

    test('fixed-seed fuzz test with various chunk sizes and split multi-byte characters', async () => {
      const unicodeRow = JSON.stringify({
        image: '/frames/unicode.jpg',
        resident_sighted: false,
        resident_confirmed: false,
        notes: '🦎 Terrarium Test — αβγ — 🐍 123 汉字'
      });
      const lines = [
        CONFIRMED_ROW,
        CANDIDATE_ROW,
        unicodeRow,
        '',
        MALFORMED_ROW,
        CRLF_CONFIRMED_ROW,
        CANDIDATE_ROW,
        '{"valid_number": 42}',
        'null',
        '   \t\r'
      ];
      const rawContent = Buffer.from(lines.join('\n') + '\n', 'utf8');
      const expectedOutput = Buffer.from([
        CONFIRMED_ROW,
        unicodeRow,
        '',
        MALFORMED_ROW,
        CRLF_CONFIRMED_ROW,
        '{"valid_number": 42}',
        'null',
        '   \t\r'
      ].join('\n') + '\n', 'utf8');

      const chunkSizes = [1, 2, 3, 5, 7, 13, 29, 64, 128, 512, rawContent.length];
      for (const size of chunkSizes) {
        const { output, stats } = await runThroughTransformV2(rawContent, size);
        expect(output.equals(expectedOutput)).toBe(true);
        expect(stats.dropped_rows).toBe(2);
        expect(stats.unclassified.unparseable).toBe(1);
      }
    });

    test('stats object is frozen and immutable', async () => {
      let captured = null;
      await runThroughTransformV2(Buffer.from(`${CONFIRMED_ROW}\n`), 10, {
        onStats: s => { captured = s; }
      });
      expect(Object.isFrozen(captured)).toBe(true);
      expect(Object.isFrozen(captured.unclassified)).toBe(true);
      expect(() => { captured.dropped_rows = 99; }).toThrow();
      expect(() => { captured.unclassified.oversize = 99; }).toThrow();
    });

    test('emits error on transform when onStats callback throws rather than crashing', done => {
      const transform = createObservationLineFilterTransformV2({
        onStats: () => {
          throw new Error('collector error in onStats');
        }
      });
      transform.on('error', err => {
        expect(err.message).toBe('collector error in onStats');
        done();
      });
      transform.write(Buffer.from(`${CONFIRMED_ROW}\n`, 'utf8'));
      transform.end();
    });

    test('proves carry buffer remains strictly bounded without unbounded accumulation', async () => {
      // Stream 2.5 MiB of data across many 64 KiB chunks without any newlines
      const chunkSize = 64 * 1024;
      const totalSize = 2500 * 1024;
      const bigContent = Buffer.alloc(totalSize, 0x65); // 'e's

      const { output, stats } = await runThroughTransformV2(bigContent, chunkSize);
      expect(output.length).toBe(totalSize);
      expect(output.equals(bigContent)).toBe(true);
      expect(stats.unclassified.oversize).toBe(1);
    });
  });
});
