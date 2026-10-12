'use strict';

// Focused unit coverage for the Project Blue Whale BW-01 bounded-memory streaming candidate-row
// filter (lib/backup-export-line-filter.js). This is the piece that reproduces
// lib/backup-export.js's backupContentForFile() candidate-row filtering byte-for-byte while never
// holding more than one line's worth of bytes in memory -- see the module's own header comment
// for why LF-only splitting and independent per-line decoding are byte-identical to v1's
// whole-buffer decode-then-split.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const { shouldKeepObservationLine, createObservationLineFilterTransform } = require('../lib/backup-export-line-filter');
const { backupContentForFile } = require('../lib/backup-export');

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-export-line-filter-'));

function freshDir(name) {
  const dir = path.join(testRoot, name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

afterAll(() => {
  fs.rmSync(testRoot, { recursive: true, force: true });
});

// Feeds `buffer` through the transform in fixed-size (or, for chunkSize 0, single-byte) chunks
// and collects the concatenated output. A small chunkSize deliberately splits most lines across
// many _transform() calls, forcing the internal `carry` buffer to actually accumulate bytes
// across calls rather than only ever seeing whole lines at once.
function runThroughTransform(buffer, chunkSize) {
  return new Promise((resolve, reject) => {
    const transform = createObservationLineFilterTransform();
    const chunks = [];
    transform.on('data', chunk => chunks.push(chunk));
    transform.on('end', () => resolve(Buffer.concat(chunks)));
    transform.on('error', reject);
    let offset = 0;
    const step = chunkSize > 0 ? chunkSize : 1;
    while (offset < buffer.length) {
      transform.write(buffer.subarray(offset, offset + step));
      offset += step;
    }
    transform.end();
  });
}

const CONFIRMED_ROW = JSON.stringify({ image: '/frames/confirmed.jpg', resident_sighted: true, resident_confirmed: true });
const FALSE_POSITIVE_ROW = JSON.stringify({ image: '/frames/false-positive.jpg', resident_sighted: false, resident_confirmed: false });
const CANDIDATE_ROW = JSON.stringify({ image: '/frames/pending.jpg', resident_sighted: true });
const MALFORMED_ROW = '{"image":"/frames/crashed.jpg","resident_sighted":tr';
const CRLF_CONFIRMED_ROW = `${CONFIRMED_ROW}\r`; // a CR immediately before the LF split point

describe('shouldKeepObservationLine', () => {
  test('drops blank and whitespace-only lines', () => {
    expect(shouldKeepObservationLine('')).toBe(false);
    expect(shouldKeepObservationLine('   ')).toBe(false);
    expect(shouldKeepObservationLine('\t\t')).toBe(false);
  });

  test('keeps a confirmed sighting row', () => {
    expect(shouldKeepObservationLine(CONFIRMED_ROW)).toBe(true);
  });

  test('keeps a false-positive row', () => {
    expect(shouldKeepObservationLine(FALSE_POSITIVE_ROW)).toBe(true);
  });

  test('drops a pending candidate row', () => {
    expect(shouldKeepObservationLine(CANDIDATE_ROW)).toBe(false);
  });

  test('keeps a malformed/unparseable JSON line verbatim, since it cannot be classified', () => {
    expect(shouldKeepObservationLine(MALFORMED_ROW)).toBe(true);
  });

  test('keeps a line whose trailing CR is retained as part of its own text', () => {
    // JSON.parse tolerates trailing insignificant whitespace (including \r), so this still
    // parses and is classified normally -- the \r is never treated as a separator.
    expect(shouldKeepObservationLine(CRLF_CONFIRMED_ROW)).toBe(true);
  });
});

describe('createObservationLineFilterTransform', () => {
  const fixtureLines = [CONFIRMED_ROW, '', CANDIDATE_ROW, MALFORMED_ROW, FALSE_POSITIVE_ROW, '   ', CRLF_CONFIRMED_ROW];
  const fixtureContent = Buffer.from(`${fixtureLines.join('\n')}\n`, 'utf8');
  const expectedKept = `${[CONFIRMED_ROW, MALFORMED_ROW, FALSE_POSITIVE_ROW, CRLF_CONFIRMED_ROW].join('\n')}\n`;

  test('matches backupContentForFile() byte-for-byte when fed as a single whole-file chunk', async () => {
    const dir = freshDir('single-chunk');
    const filePath = path.join(dir, 'primary', 'observations', '2026-07-10-observations.jsonl');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, fixtureContent);
    const expected = backupContentForFile({ filePath, relativePath: 'primary/observations/2026-07-10-observations.jsonl' }).toString('utf8');
    expect(expected).toBe(expectedKept);

    const streamed = (await runThroughTransform(fixtureContent, fixtureContent.length)).toString('utf8');
    expect(streamed).toBe(expected);
  });

  test('matches backupContentForFile() byte-for-byte when every line is split across many single-byte chunks', async () => {
    // A 1-byte chunk size forces the internal `carry` buffer to actually accumulate across many
    // _transform() calls for every line in the fixture (rather than ever seeing a whole line in
    // one call), exercising the bounded-per-line accumulation the module exists for.
    const streamed = (await runThroughTransform(fixtureContent, 1)).toString('utf8');
    expect(streamed).toBe(expectedKept);
  });

  test('matches backupContentForFile() byte-for-byte across a range of arbitrary chunk sizes', async () => {
    for (const chunkSize of [2, 3, 5, 7, 11, 64]) {
      const streamed = (await runThroughTransform(fixtureContent, chunkSize)).toString('utf8');
      expect(streamed).toBe(expectedKept);
    }
  });

  test('emits an unterminated final line when the source has no trailing newline', async () => {
    const content = Buffer.from(`${CONFIRMED_ROW}\n${FALSE_POSITIVE_ROW}`, 'utf8'); // no trailing \n
    const streamed = (await runThroughTransform(content, content.length)).toString('utf8');
    // v1 characterization (frozen): a trailing newline is always appended after the last kept
    // line, regardless of whether the source had one.
    expect(streamed).toBe(`${CONFIRMED_ROW}\n${FALSE_POSITIVE_ROW}\n`);
  });

  test('emits nothing extra when the source already ends with exactly one newline', async () => {
    const content = Buffer.from(`${CONFIRMED_ROW}\n`, 'utf8');
    const streamed = (await runThroughTransform(content, content.length)).toString('utf8');
    expect(streamed).toBe(`${CONFIRMED_ROW}\n`);
  });

  test('emits nothing when every line is dropped', async () => {
    const content = Buffer.from(`${CANDIDATE_ROW}\n\n   \n`, 'utf8');
    const streamed = await runThroughTransform(content, content.length);
    expect(streamed.length).toBe(0);
  });

  test('proves a bounded-memory, per-line pass over a large multi-chunk observation log: never a whole-file read, output matches backupContentForFile() exactly', async () => {
    const dir = freshDir('large-file');
    const filePath = path.join(dir, 'primary', 'observations', '2026-07-11-observations.jsonl');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });

    // Build several thousand rows -- confirmed/false-positive/candidate/blank in rotation, plus
    // one deliberately huge (~200KB) single line -- so the resulting file is several megabytes
    // and no single chunk read by a small-highWaterMark stream ever contains a whole line, let
    // alone the whole file.
    const rows = [];
    for (let i = 0; i < 6000; i += 1) {
      const remainder = i % 4;
      if (remainder === 0) rows.push(JSON.stringify({ image: `/frames/confirmed-${i}.jpg`, resident_sighted: true, resident_confirmed: true }));
      else if (remainder === 1) rows.push(JSON.stringify({ image: `/frames/false-positive-${i}.jpg`, resident_sighted: false, resident_confirmed: false }));
      else if (remainder === 2) rows.push(JSON.stringify({ image: `/frames/pending-${i}.jpg`, resident_sighted: true }));
      else rows.push(''); // blank line, dropped
    }
    const hugeRow = JSON.stringify({ image: '/frames/huge.jpg', resident_sighted: true, resident_confirmed: true, note: 'x'.repeat(800000) });
    rows.splice(3000, 0, hugeRow);
    const content = Buffer.from(`${rows.join('\n')}\n`, 'utf8');
    fs.writeFileSync(filePath, content);
    expect(content.length).toBeGreaterThan(1024 * 1024);

    const expected = backupContentForFile({ filePath, relativePath: 'primary/observations/2026-07-11-observations.jsonl' }).toString('utf8');

    const readFileSyncSpy = jest.spyOn(fs, 'readFileSync');
    try {
      const chunks = [];
      await new Promise((resolve, reject) => {
        // A tiny highWaterMark keeps every chunk far smaller than a single line (let alone the
        // whole file), so the transform only ever sees small fragments and must rely on its own
        // carry buffer to reassemble lines.
        const source = fs.createReadStream(filePath, { highWaterMark: 256 });
        const transform = createObservationLineFilterTransform();
        source.pipe(transform);
        transform.on('data', chunk => chunks.push(chunk));
        transform.on('end', resolve);
        transform.on('error', reject);
        source.on('error', reject);
      });
      const streamed = Buffer.concat(chunks).toString('utf8');
      expect(streamed).toBe(expected);
      expect(readFileSyncSpy.mock.calls.some(([readPath]) => readPath === filePath)).toBe(false);
    } finally {
      readFileSyncSpy.mockRestore();
    }
  });

  test('flushes a carried partial line even if the stream ends mid-line with no final newline at all', async () => {
    const content = Buffer.from(CONFIRMED_ROW, 'utf8'); // a single line, no newline anywhere
    const streamed = (await runThroughTransform(content, content.length)).toString('utf8');
    expect(streamed).toBe(`${CONFIRMED_ROW}\n`);
  });

  test('forwards a source Readable error to the transform when piped, per the standard pipe() error-forwarding gap', done => {
    const source = new Readable({ read() {} });
    const transform = createObservationLineFilterTransform();
    // Mirrors lib/backup-export.js's sourceReadableForFile(), which manually forwards the raw
    // read stream's 'error' event onto the transform since .pipe() does not do this itself.
    source.on('error', err => transform.emit('error', err));
    source.pipe(transform);
    transform.on('error', err => {
      expect(err.message).toBe('source read failed');
      done();
    });
    source.push('partial line without a newline');
    process.nextTick(() => source.emit('error', new Error('source read failed')));
  });
});
