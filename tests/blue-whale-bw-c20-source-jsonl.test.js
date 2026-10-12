'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const {
  DEFAULT_MAX_FRAGMENT_BYTES,
  DEFAULT_MAX_TAIL_BYTES,
  sha256,
  seedJsonlState,
  captureJsonlDelta
} = require('../tools/blue-whale/bw-c20-source-proof/jsonl');

describe('BW-C20 JSONL Incremental Capture (Lane B)', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-jsonl-test-'));
  });

  afterEach(() => {
    if (fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('care logs capture verbatim append range with strict offset guard', () => {
    const careFile = path.join(tmpDir, 'resident-weights.jsonl');
    const initialLines = [
      JSON.stringify({ date: '2026-10-01', weight_g: 45.2, keeper: 'k1' }),
      JSON.stringify({ date: '2026-10-02', weight_g: 45.4, keeper: 'k1' })
    ].join('\n') + '\n';

    fs.writeFileSync(careFile, Buffer.from(initialLines, 'utf8'), { mode: 0o600 });

    const seedRes = seedJsonlState({
      sourceFile: careFile,
      category: 'care',
      context: { specDigest: 'spec-a' },
      incarnation: 'inc-1'
    });

    expect(seedRes.state.category).toBe('care');
    expect(seedRes.state.capturedSize).toBe(Buffer.byteLength(initialLines));
    expect(seedRes.fragments.length).toBeGreaterThan(0);
    expect(seedRes.accounting.readBytes).toBe(Buffer.byteLength(initialLines));

    const appendLines = [
      JSON.stringify({ date: '2026-10-03', weight_g: 45.5, keeper: 'k2' }),
      JSON.stringify({ date: '2026-10-04', weight_g: 45.8, keeper: 'k2' })
    ].join('\n') + '\n';

    fs.appendFileSync(careFile, Buffer.from(appendLines, 'utf8'));

    const deltaRes = captureJsonlDelta({
      sourceFile: careFile,
      state: seedRes.state
    });

    expect(deltaRes.supersedesEOF).toBeNull();
    expect(deltaRes.accounting.readBytes).toBe(Buffer.byteLength(appendLines));
    expect(deltaRes.nextState.capturedSize).toBe(
      Buffer.byteLength(initialLines) + Buffer.byteLength(appendLines)
    );

    const reassembledAppend = Buffer.concat(deltaRes.fragments.map(f => f.bytes)).toString('utf8');
    expect(reassembledAppend).toBe(appendLines);

    // Replay with no changes
    const replayRes = captureJsonlDelta({
      sourceFile: careFile,
      state: deltaRes.nextState
    });
    expect(replayRes.accounting.replayed).toBe(true);
    expect(replayRes.fragments.length).toBe(0);
    expect(replayRes.accounting.readBytes).toBe(0);
  });

  test('care logs reject truncated source, replaced source, and context mismatch', () => {
    const careFile = path.join(tmpDir, 'resident-lengths.jsonl');
    fs.writeFileSync(careFile, 'line1\nline2\n', { mode: 0o600 });

    const seedRes = seedJsonlState({
      sourceFile: careFile,
      category: 'care',
      context: { marker: 'ctx-1' },
      incarnation: 'inc-1'
    });

    // 1. Truncation reject
    fs.writeFileSync(careFile, 'trunc\n', { mode: 0o600 });
    expect(() => {
      captureJsonlDelta({ sourceFile: careFile, state: seedRes.state });
    }).toThrow(expect.objectContaining({ code: 'TRUNCATED_SOURCE' }));

    // Restore size
    fs.writeFileSync(careFile, 'line1\nline2\nline3\n', { mode: 0o600 });

    // 2. Context mismatch reject
    expect(() => {
      captureJsonlDelta({
        sourceFile: careFile,
        state: seedRes.state,
        incarnation: 'different-incarnation'
      });
    }).toThrow(expect.objectContaining({ code: 'CONTEXT_MISMATCH' }));

    expect(() => {
      captureJsonlDelta({
        sourceFile: careFile,
        state: seedRes.state,
        context: { marker: 'ctx-diverged' }
      });
    }).toThrow(expect.objectContaining({ code: 'CONTEXT_MISMATCH' }));

    // 3. Source file replaced (rename & recreate with new inode)
    fs.renameSync(careFile, careFile + '.previous');
    fs.writeFileSync(careFile, 'line1\nline2\nline3\nline4\n', { mode: 0o600 });
    const oldStat = fs.statSync(careFile + '.previous');
    const repStat = fs.statSync(careFile);
    expect(repStat.dev !== oldStat.dev || repStat.ino !== oldStat.ino).toBe(true);

    expect(() => {
      captureJsonlDelta({ sourceFile: careFile, state: seedRes.state });
    }).toThrow(expect.objectContaining({ code: 'SOURCE_REPLACED' }));
  });

  test('incomplete JSON at EOF becomes candidate upon completion and is dropped', () => {
    const obsFile = path.join(tmpDir, 'observations.jsonl');
    const line1 = JSON.stringify({
      resident_sighted: true,
      resident_confirmed: true,
      timestamp: '2026-10-01T08:00:00.000Z'
    }) + '\n';
    const incompleteLine = '{"resident_sighted": true, "resident_notes": "unconfirmed blur'; // incomplete, NO \n

    fs.writeFileSync(obsFile, Buffer.from(line1 + incompleteLine, 'utf8'), { mode: 0o600 });

    const seedRes = seedJsonlState({
      sourceFile: obsFile,
      category: 'observations'
    });

    // Incomplete JSON at EOF was unparseable, kept under v2 filter, marked as EOF fragment
    expect(seedRes.fragments.length).toBe(2);
    const eofFrag = seedRes.fragments[1];
    expect(eofFrag.isEof).toBe(true);
    expect(eofFrag.bytes.toString('utf8')).toBe(incompleteLine);
    expect(seedRes.state.lastEofFragmentHash).toBe(eofFrag.hash);
    expect(seedRes.state.rawCarry.toString('utf8')).toBe(incompleteLine);

    // Delta: line is completed as unconfirmed candidate sighting
    const completion = '", "timestamp": "2026-10-01T08:05:00.000Z"}\n';
    fs.appendFileSync(obsFile, Buffer.from(completion, 'utf8'));

    const deltaRes = captureJsonlDelta({
      sourceFile: obsFile,
      state: seedRes.state
    });

    // The previously emitted EOF fragment must be superseded
    expect(deltaRes.supersedesEOF).toBe(eofFrag.hash);
    // Because the completed line is a candidate (unconfirmed), it is dropped under v2 rules
    expect(deltaRes.fragments.length).toBe(0);
    expect(deltaRes.nextState.lastEofFragmentHash).toBeNull();
    expect(deltaRes.nextState.rawCarry.length).toBe(0);
  });

  test('kept EOF line later receiving terminating LF supersedes EOF and emits line', () => {
    const obsFile = path.join(tmpDir, 'observations.jsonl');
    const keptRecord = JSON.stringify({
      resident_sighted: true,
      resident_confirmed: true,
      resident_notes: 'active basking',
      timestamp: '2026-10-01T08:00:00.000Z'
    }); // NO \n at EOF

    fs.writeFileSync(obsFile, Buffer.from(keptRecord, 'utf8'), { mode: 0o600 });

    const seedRes = seedJsonlState({
      sourceFile: obsFile,
      category: 'observations'
    });

    expect(seedRes.fragments.length).toBe(1);
    const initialEof = seedRes.fragments[0];
    expect(initialEof.isEof).toBe(true);
    expect(initialEof.bytes.toString('utf8')).toBe(keptRecord);

    // Delta: append LF to complete the line, plus another complete line
    const secondRecord = JSON.stringify({
      resident_sighted: false,
      timestamp: '2026-10-01T09:00:00.000Z'
    }) + '\n';
    fs.appendFileSync(obsFile, Buffer.from('\n' + secondRecord, 'utf8'));

    const deltaRes = captureJsonlDelta({
      sourceFile: obsFile,
      state: seedRes.state
    });

    expect(deltaRes.supersedesEOF).toBe(initialEof.hash);
    expect(deltaRes.fragments.length).toBeGreaterThan(0);

    const reassembled = Buffer.concat(deltaRes.fragments.map(f => f.bytes)).toString('utf8');
    expect(reassembled).toBe(keptRecord + '\n' + secondRecord);
    expect(deltaRes.nextState.lastEofFragmentHash).toBeNull();
  });

  test('split CRLF across delta boundaries is preserved verbatim', () => {
    const obsFile = path.join(tmpDir, 'split-crlf.jsonl');
    const line1 = JSON.stringify({ resident_sighted: false, timestamp: '2026-10-01T08:00:00.000Z' });
    // Write line 1 ending in \r without \n
    fs.writeFileSync(obsFile, Buffer.from(line1 + '\r', 'utf8'), { mode: 0o600 });

    const seedRes = seedJsonlState({
      sourceFile: obsFile,
      category: 'observations'
    });

    // The unterminated tail in seed is line1 + '\r'
    expect(seedRes.state.rawCarry.toString('utf8')).toBe(line1 + '\r');

    // Delta: write \n followed by line 2 with CRLF
    const line2 = JSON.stringify({ resident_sighted: false, timestamp: '2026-10-01T09:00:00.000Z' });
    fs.appendFileSync(obsFile, Buffer.from('\n' + line2 + '\r\n', 'utf8'));

    const deltaRes = captureJsonlDelta({
      sourceFile: obsFile,
      state: seedRes.state
    });

    const reassembled = Buffer.concat(deltaRes.fragments.map(f => f.bytes)).toString('utf8');
    expect(reassembled).toBe(line1 + '\r\n' + line2 + '\r\n');
  });

  test('split multi-byte UTF-8 across delta boundaries reassembles cleanly', () => {
    const obsFile = path.join(tmpDir, 'split-utf8.jsonl');
    // '€' is 3 bytes: 0xe2, 0x82, 0xac
    const prefix = '{"notes":"price: ';
    const euroBytes = Buffer.from('€', 'utf8');

    // Write prefix + first 2 bytes of euro
    const seedBytes = Buffer.concat([Buffer.from(prefix, 'utf8'), euroBytes.subarray(0, 2)]);
    fs.writeFileSync(obsFile, seedBytes, { mode: 0o600 });

    const seedRes = seedJsonlState({
      sourceFile: obsFile,
      category: 'observations'
    });

    // Raw carry holds partial bytes outside backup payload
    expect(seedRes.state.rawCarry.length).toBe(seedBytes.length);

    // Delta: write remaining 1 byte of euro + rest of JSON + newline
    const suffix = '10"}\n';
    const deltaAppend = Buffer.concat([euroBytes.subarray(2), Buffer.from(suffix, 'utf8')]);
    fs.appendFileSync(obsFile, deltaAppend);

    const deltaRes = captureJsonlDelta({
      sourceFile: obsFile,
      state: seedRes.state
    });

    const reassembled = Buffer.concat(deltaRes.fragments.map(f => f.bytes)).toString('utf8');
    expect(reassembled).toBe('{"notes":"price: €10"}\n');
  });

  test('malformed, invalid UTF-8, and blank lines are preserved per v2 rules', () => {
    const obsFile = path.join(tmpDir, 'malformed.jsonl');
    const blankLine = '   \r\n';
    const invalidUtf8 = Buffer.from([0x68, 0x65, 0x6c, 0x6c, 0x6f, 0xff, 0xfe, 0x0a]);
    const malformedJson = '{ bad json syntax\n';

    const fullContent = Buffer.concat([
      Buffer.from(blankLine, 'utf8'),
      invalidUtf8,
      Buffer.from(malformedJson, 'utf8')
    ]);

    fs.writeFileSync(obsFile, fullContent, { mode: 0o600 });

    const seedRes = seedJsonlState({
      sourceFile: obsFile,
      category: 'observations'
    });

    const reassembled = Buffer.concat(seedRes.fragments.map(f => f.bytes));
    expect(reassembled.equals(fullContent)).toBe(true);
  });

  test('oversize unfinished line transition fails closed with NOT_EVALUATED', () => {
    const obsFile = path.join(tmpDir, 'oversize.jsonl');
    const smallCap = 32;

    // Line longer than smallCap without trailing \n
    const longUnfinished = 'x'.repeat(40);
    fs.writeFileSync(obsFile, Buffer.from(longUnfinished, 'utf8'), { mode: 0o600 });

    expect(() => {
      seedJsonlState({
        sourceFile: obsFile,
        category: 'observations',
        maxTailBytes: smallCap
      });
    }).toThrow(expect.objectContaining({ code: 'NOT_EVALUATED' }));

    // In delta: start with small tail, then append past maxTailBytes without LF
    fs.writeFileSync(obsFile, 'hello\nshort', { mode: 0o600 });
    const seedRes = seedJsonlState({
      sourceFile: obsFile,
      category: 'observations',
      maxTailBytes: smallCap
    });

    fs.appendFileSync(obsFile, 'y'.repeat(50));
    expect(() => {
      captureJsonlDelta({
        sourceFile: obsFile,
        state: seedRes.state
      });
    }).toThrow(expect.objectContaining({ code: 'NOT_EVALUATED' }));
  });
});
