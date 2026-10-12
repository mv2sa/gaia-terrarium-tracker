'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  seedProjection,
  appendProjection,
  sha256,
  DEFAULT_MAX_TAIL_BYTES
} = require('../tools/blue-whale/bw-c20-durable-admission/file-jsonl');
const {
  OversizedTailError,
  TruncatedSourceError
} = require('../tools/blue-whale/bw-c20-durable-admission/file-errors');

describe('BW-C20 File JSONL Incremental Projection and Classifier Contract', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-jsonl-test-'));
  });

  afterEach(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('CARE: seed and append projections preserve bytes verbatim including CRLF and blanks', () => {
    const careFile = path.join(tmpDir, 'resident-weights.jsonl');
    const line1 = '{"resident":"res-1","weight_g":45.2}\n';
    const line2 = '{"resident":"res-1","weight_g":45.5}\r\n';
    const line3 = '\n';
    const initialBytes = Buffer.from(line1 + line2 + line3, 'utf8');

    fs.writeFileSync(careFile, initialBytes, { mode: 0o600 });

    const seed = seedProjection({ sourcePath: careFile, category: 'care' });
    expect(seed.projectedBytes.equals(initialBytes)).toBe(true);
    expect(seed.range.from).toBe('0');
    expect(seed.range.to).toBe(String(initialBytes.length));
    expect(seed.range.completedLfOffset).toBe(String(initialBytes.length));
    expect(seed.state.completedLfOffset).toBe(initialBytes.length);

    // Incremental append without rereading historical prefix
    const line4 = '{"resident":"res-1","weight_g":46.0}\n';
    const appendBytes = Buffer.from(line4, 'utf8');
    fs.appendFileSync(careFile, appendBytes);

    const statAfter = fs.statSync(careFile);
    const appendResult = appendProjection({
      sourcePath: careFile,
      fromOffset: initialBytes.length,
      currentSize: statAfter.size,
      rawCarry: seed.state.rawCarry,
      category: 'care'
    });

    expect(appendResult.projectedBytes.equals(appendBytes)).toBe(true);
    expect(appendResult.range.from).toBe(String(initialBytes.length));
    expect(appendResult.range.to).toBe(String(statAfter.size));
    expect(appendResult.range.completedLfOffset).toBe(String(statAfter.size));
    expect(appendResult.nextState.completedLfOffset).toBe(statAfter.size);
    expect(appendResult.accounting.readBytes).toBe(appendBytes.length);
  });

  test('OBSERVATIONS: preserves CRLF, blanks, malformed JSON, and invalid UTF-8 verbatim while dropping candidate rows', () => {
    const obsFile = path.join(tmpDir, 'observations.jsonl');

    const validRow1 = Buffer.from(JSON.stringify({ timestamp: '2026-10-01T08:00:00.000Z', resident_sighted: true, resident_confirmed: true, notes: 'basking' }) + '\n');
    const candidateRow = Buffer.from(JSON.stringify({ timestamp: '2026-10-01T08:05:00.000Z', resident_sighted: true, notes: 'candidate motion' }) + '\n');
    const commentRow = Buffer.from('# visual inspection routine check\n');
    const blankRow = Buffer.from('\n');
    const crlfRow = Buffer.from(JSON.stringify({ timestamp: '2026-10-01T08:10:00.000Z', resident_sighted: true, resident_confirmed: true }) + '\r\n');
    const unparseableRow = Buffer.from('{ corrupt json line not well formed\n');
    const invalidUtf8Row = Buffer.concat([Buffer.from('corrupt_utf8: '), Buffer.from([0xfe, 0xff, 0x80]), Buffer.from('\n')]);
    const validRow2 = Buffer.from(JSON.stringify({ timestamp: '2026-10-01T08:15:00.000Z', resident_sighted: true, resident_confirmed: true, notes: 'eating' }) + '\n');

    const fullContent = Buffer.concat([
      validRow1,
      candidateRow,
      commentRow,
      blankRow,
      crlfRow,
      unparseableRow,
      invalidUtf8Row,
      validRow2
    ]);

    fs.writeFileSync(obsFile, fullContent, { mode: 0o600 });

    const seed = seedProjection({ sourcePath: obsFile, category: 'observations' });

    // Candidate row was dropped
    expect(seed.projectedBytes.includes(candidateRow)).toBe(false);
    // All other rows preserved verbatim!
    expect(seed.projectedBytes.includes(validRow1)).toBe(true);
    expect(seed.projectedBytes.includes(commentRow)).toBe(true);
    expect(seed.projectedBytes.includes(crlfRow)).toBe(true);
    expect(seed.projectedBytes.includes(unparseableRow)).toBe(true);
    expect(seed.projectedBytes.includes(invalidUtf8Row)).toBe(true);
    expect(seed.projectedBytes.includes(validRow2)).toBe(true);

    expect(seed.range.completedLfOffset).toBe(String(fullContent.length));
    expect(seed.accounting.droppedBytes).toBe(candidateRow.length);
  });

  test('OBSERVATIONS: incremental offset completedLF = newCapturedRawSize - rawCarry.length with bounded private carry', () => {
    const obsFile = path.join(tmpDir, 'incremental-obs.jsonl');

    // Part 1: write line 1 plus an unfinished tail (not terminated with LF)
    const line1 = Buffer.from(JSON.stringify({ timestamp: '2026-10-01T10:00:00.000Z', resident_sighted: true }) + '\n');
    const partialTail = Buffer.from('{"timestamp":"2026-10-01T10:05:00.000Z"'); // unfinished tail without LF

    fs.writeFileSync(obsFile, Buffer.concat([line1, partialTail]), { mode: 0o600 });

    const seed = seedProjection({ sourcePath: obsFile, category: 'observations' });
    expect(seed.state.completedLfOffset).toBe(line1.length);
    expect(seed.state.rawCarry.equals(partialTail)).toBe(true);
    expect(seed.range.completedLfOffset).toBe(String(line1.length));
    expect(seed.state.lastEofFragmentHash).toBe(sha256(partialTail));

    // Part 2: native append completes the tail into a valid full line, plus adds line 2
    const tailCompletion = Buffer.from(',"resident_sighted":true}\n');
    const line2 = Buffer.from(JSON.stringify({ timestamp: '2026-10-01T10:10:00.000Z', resident_sighted: true }) + '\n');
    const newBytes = Buffer.concat([tailCompletion, line2]);

    const initialSize = line1.length + partialTail.length;
    fs.appendFileSync(obsFile, newBytes);
    const newTotalSize = fs.statSync(obsFile).size;

    const append = appendProjection({
      sourcePath: obsFile,
      fromOffset: initialSize,
      currentSize: newTotalSize,
      rawCarry: seed.state.rawCarry,
      category: 'observations',
      lastEofFragmentHash: seed.state.lastEofFragmentHash
    });

    // Completed LF offset formula: completedLF = newCapturedRawSize - rawCarry.length
    // Here newCarry is empty (line2 ends in LF), so completedLfOffset === newTotalSize
    expect(append.nextState.completedLfOffset).toBe(newTotalSize);
    expect(append.range.completedLfOffset).toBe(String(newTotalSize));
    expect(append.nextState.rawCarry.length).toBe(0);
    // Supersedes the prior EOF projection
    expect(append.range.supersedesEof).toBe(seed.state.lastEofFragmentHash);
  });

  test('OBSERVATIONS: candidate EOF transitions only supersede prior EOF projection, not completed prefix', () => {
    const obsFile = path.join(tmpDir, 'eof-obs.jsonl');
    const line1 = Buffer.from(JSON.stringify({ timestamp: '2026-10-01T12:00:00.000Z', resident_sighted: true, resident_confirmed: true }) + '\n');
    const candidateTail = Buffer.from(JSON.stringify({ timestamp: '2026-10-01T12:05:00.000Z', resident_sighted: true }));

    fs.writeFileSync(obsFile, Buffer.concat([line1, candidateTail]), { mode: 0o600 });
    const seed = seedProjection({ sourcePath: obsFile, category: 'observations' });

    // Candidate tail is dropped from staged projected bytes
    expect(seed.projectedBytes.equals(line1)).toBe(true);
    expect(seed.state.completedLfOffset).toBe(line1.length);
    expect(seed.state.lastEofFragmentHash).toBeNull();
  });

  test('OBSERVATIONS: complete oversized line bounded passthrough', () => {
    const obsFile = path.join(tmpDir, 'oversize-line.jsonl');
    // Line exceeding 1 MiB (e.g. 1024 * 1024 + 10 bytes) with terminating LF
    const hugeLine = Buffer.concat([
      Buffer.from('{"notes":"'),
      Buffer.alloc(1024 * 1024 + 10, 0x61),
      Buffer.from('"}\n')
    ]);
    fs.writeFileSync(obsFile, hugeLine, { mode: 0o600 });

    const seed = seedProjection({ sourcePath: obsFile, category: 'observations' });
    expect(seed.projectedBytes.length).toBe(hugeLine.length);
    expect(seed.range.completedLfOffset).toBe(String(hugeLine.length));
  });

  test('OBSERVATIONS: oversized unfinished tail explicitly BLOCKS with OversizedTailError', () => {
    const obsFile = path.join(tmpDir, 'oversize-tail.jsonl');
    const validLine = Buffer.from('{"resident":"res-1"}\n');
    const hugeTail = Buffer.alloc(DEFAULT_MAX_TAIL_BYTES + 500, 0x62); // No trailing newline

    fs.writeFileSync(obsFile, Buffer.concat([validLine, hugeTail]), { mode: 0o600 });

    expect(() => {
      seedProjection({ sourcePath: obsFile, category: 'observations' });
    }).toThrow(OversizedTailError);

    // Also blocks during appendProjection
    expect(() => {
      appendProjection({
        sourcePath: obsFile,
        fromOffset: validLine.length,
        currentSize: validLine.length + hugeTail.length,
        rawCarry: Buffer.alloc(0),
        category: 'observations'
      });
    }).toThrow(OversizedTailError);
  });

  test('TRUNCATION: appendProjection throws TruncatedSourceError if currentSize < fromOffset', () => {
    const obsFile = path.join(tmpDir, 'truncated.jsonl');
    fs.writeFileSync(obsFile, Buffer.from('short\n'), { mode: 0o600 });

    expect(() => {
      appendProjection({
        sourcePath: obsFile,
        fromOffset: 100,
        currentSize: 5,
        category: 'care'
      });
    }).toThrow(TruncatedSourceError);
  });
});
