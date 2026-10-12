'use strict';

// BW-C20:F bounded independent tests for the tools-only native care-append byte projection.
//
// These tests exercise the Buffer-only, stateless care projection contract:
//   seedCareProjection, appendCareProjection, validateCareProjection.
// They assert byte identity for native care records (no observation-candidate filter and no JSON
// normalization) and strict prior-state refusal. They deliberately do NOT model the native writer,
// the full native workflow, the main witness or the engine proof, and they assert nothing about the
// 39-command local gate or any shared integration path.

const crypto = require('crypto');
const {
  seedCareProjection,
  appendCareProjection,
  validateCareProjection
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-care-projection');

const LF = 0x0a;
const INVALID = 'CARE_PROJECTION_INVALID';
const EMPTY_APPEND = 'CARE_PROJECTION_EMPTY_APPEND';

// Independent hash: a module-supplied digest is never trusted as a receipt here.
function sha256(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function buf(text) {
  return Buffer.from(text, 'utf8');
}

// Run a thunk and return the thrown error code, or a sentinel when it does not throw.
function codeOf(fn) {
  try {
    fn();
  } catch (err) {
    return err && err.code;
  }
  return 'DID_NOT_THROW';
}

// Split a raw byte window the way the contract defines the projection:
// complete = through the last LF inclusive, eof = the trailing fragment after it.
function splitWindow(raw) {
  const lastLf = raw.lastIndexOf(LF);
  if (lastLf === -1) {
    return { complete: Buffer.alloc(0), eof: Buffer.from(raw) };
  }
  return {
    complete: Buffer.from(raw.subarray(0, lastLf + 1)),
    eof: Buffer.from(raw.subarray(lastLf + 1))
  };
}

// Minimal consumer fold: holds the complete prefix and the saved EOF fragment, and replaces the
// saved EOF only when the projection supersedes exactly that fragment. Reconstruction must be the
// exact raw stream with no duplicated old-EOF bytes.
function makeFold(seedResult) {
  return {
    complete: Buffer.from(seedResult.completeBytes),
    eof: Buffer.from(seedResult.eofBytes),
    state: seedResult.state
  };
}

function foldAppend(fold, appendedBytes) {
  const result = appendCareProjection({
    priorState: fold.state,
    priorEofBytes: fold.eof,
    appendedBytes
  });
  const expectedSupersede = fold.eof.length > 0 ? sha256(fold.eof) : null;
  if (result.range.supersedesEof !== expectedSupersede) {
    throw new Error('fold: supersedesEof does not identify the saved EOF fragment');
  }
  fold.complete = Buffer.concat([fold.complete, result.completeBytes]);
  fold.eof = Buffer.from(result.eofBytes);
  fold.state = result.nextState;
  return result;
}

function reconstruct(fold) {
  return Buffer.concat([fold.complete, fold.eof]);
}

function countOccurrences(haystack, needle) {
  return haystack.toString('latin1').split(needle.toString('latin1')).length - 1;
}

describe('BW-C20 native care projection: seed byte identity', () => {
  test('seed: an empty raw buffer yields an empty byte-identical projection', () => {
    const empty = Buffer.alloc(0);
    const result = seedCareProjection({ sourceBuf: empty });

    expect(result.projectedBytes.equals(empty)).toBe(true);
    expect(result.completeBytes.equals(empty)).toBe(true);
    expect(result.eofBytes.equals(empty)).toBe(true);
    expect(result.range).toEqual({
      from: '0',
      to: '0',
      completedLfOffset: '0',
      supersedesEof: null
    });
    expect(result.state).toEqual({
      category: 'care',
      capturedRawSize: 0,
      completedLfOffset: 0,
      lastEofFragmentHash: null
    });
    expect(result.accounting).toEqual({ readBytes: 0, emittedBytes: 0, droppedBytes: 0 });
  });

  test('seed: a source ending in LF has an empty EOF and completed offset at raw size', () => {
    const raw = buf('{"a":1}\n{"b":2}\n');
    const result = seedCareProjection({ sourceBuf: raw });

    expect(result.projectedBytes.equals(raw)).toBe(true);
    expect(result.completeBytes.equals(raw)).toBe(true);
    expect(result.eofBytes.length).toBe(0);
    expect(result.range.to).toBe(String(raw.length));
    expect(result.range.completedLfOffset).toBe(String(raw.length));
    expect(result.state.completedLfOffset).toBe(raw.length);
    expect(result.state.capturedRawSize).toBe(raw.length);
    expect(result.state.lastEofFragmentHash).toBeNull();
    expect(result.accounting.emittedBytes).toBe(raw.length);
  });

  test('seed: a trailing nonempty EOF is split at the last LF, not at raw size', () => {
    const complete = buf('{"a":1}\n');
    const eof = buf('{"b":2');
    const raw = Buffer.concat([complete, eof]);
    const result = seedCareProjection({ sourceBuf: raw });

    expect(result.projectedBytes.equals(raw)).toBe(true);
    expect(result.completeBytes.equals(complete)).toBe(true);
    expect(result.eofBytes.equals(eof)).toBe(true);
    expect(result.range.completedLfOffset).toBe(String(complete.length));
    expect(result.state.completedLfOffset).toBe(complete.length);
    expect(result.state.completedLfOffset).not.toBe(raw.length);
    expect(result.state.capturedRawSize).toBe(raw.length);
    expect(result.state.lastEofFragmentHash).toBe(sha256(eof));
  });

  test('seed: multiple LFs split at the final LF only', () => {
    const raw = buf('{"a":1}\n{"b":2}\n{"c":3}');
    const result = seedCareProjection({ sourceBuf: raw });
    const expected = splitWindow(raw);

    expect(result.projectedBytes.equals(raw)).toBe(true);
    expect(result.completeBytes.equals(expected.complete)).toBe(true);
    expect(result.eofBytes.equals(expected.eof)).toBe(true);
    expect(result.state.completedLfOffset).toBe(expected.complete.length);
    expect(result.state.lastEofFragmentHash).toBe(sha256(expected.eof));
  });

  test('seed: CRLF and multibyte unicode bytes are preserved verbatim', () => {
    const raw = Buffer.from('{"n":"\u00e9\u00e8"}\r\n{"n":"\ud83d\udc0b"}', 'utf8');
    const result = seedCareProjection({ sourceBuf: raw });
    const expected = splitWindow(raw);

    expect(result.projectedBytes.equals(raw)).toBe(true);
    expect(result.completeBytes.equals(expected.complete)).toBe(true);
    expect(result.eofBytes.equals(expected.eof)).toBe(true);
    // the \r bytes stay part of the complete lines, and the multibyte whale stays intact
    expect(result.completeBytes.includes(buf('\r\n'))).toBe(true);
    expect(result.eofBytes.includes(buf('\ud83d\udc0b'))).toBe(true);
  });

  test('seed: blank, malformed, invalid-UTF8 and unknown-field bytes are untouched', () => {
    const raw = Buffer.concat([
      buf('{"kind":"weight","unknown_field":"x"}\n'),
      buf('\n'),
      buf('{malformed json\n'),
      Buffer.from([0xff, 0xfe, 0x00, 0x0a]),
      buf('{"kind":"weight","weight_g":45.2}')
    ]);
    const result = seedCareProjection({ sourceBuf: raw });
    const expected = splitWindow(raw);

    expect(result.projectedBytes.equals(raw)).toBe(true);
    expect(result.completeBytes.equals(expected.complete)).toBe(true);
    expect(result.eofBytes.equals(expected.eof)).toBe(true);
    // no observation-candidate filtering and no JSON normalization: nothing is dropped
    expect(result.accounting.droppedBytes).toBe(0);
    expect(result.accounting.emittedBytes).toBe(raw.length);
    expect(result.accounting.readBytes).toBe(0);
    expect(result.state.lastEofFragmentHash).toBe(sha256(expected.eof));
  });

  test('seed: output buffers are independent of the caller input buffer', () => {
    const original = buf('{"a":1}\n{"b":2');
    const source = Buffer.from(original);
    const result = seedCareProjection({ sourceBuf: source });

    source.fill(0x7a);

    expect(result.projectedBytes.equals(original)).toBe(true);
    expect(result.completeBytes.equals(buf('{"a":1}\n'))).toBe(true);
    expect(result.eofBytes.equals(buf('{"b":2'))).toBe(true);
  });

  test('seed: repeated seeds are deterministic and do not alias result objects', () => {
    const source = buf('{"a":1}\n');
    const first = seedCareProjection({ sourceBuf: source });
    const second = seedCareProjection({ sourceBuf: source });

    expect(first).not.toBe(second);
    expect(first.projectedBytes).not.toBe(second.projectedBytes);
    expect(first.projectedBytes.equals(second.projectedBytes)).toBe(true);
    expect(first.state).toEqual(second.state);
    expect(first.range).toEqual(second.range);

    first.projectedBytes.fill(0x00);
    expect(second.projectedBytes.equals(source)).toBe(true);
  });
});

describe('BW-C20 native care projection: append supersession', () => {
  test('append: completes a saved EOF and supersedes it exactly once', () => {
    const seed = seedCareProjection({ sourceBuf: buf('{"a":1}\n{"b":2') });
    const oldEof = Buffer.from(seed.eofBytes);
    const appended = buf('}\n{"c":3}');
    const result = appendCareProjection({
      priorState: seed.state,
      priorEofBytes: oldEof,
      appendedBytes: appended
    });

    const combined = Buffer.concat([oldEof, appended]);
    const expected = splitWindow(combined);

    expect(result.projectedBytes.equals(combined)).toBe(true);
    expect(result.completeBytes.equals(expected.complete)).toBe(true);
    expect(result.eofBytes.equals(expected.eof)).toBe(true);
    expect(result.range).toEqual({
      from: String(seed.state.capturedRawSize),
      to: String(seed.state.capturedRawSize + appended.length),
      completedLfOffset: String(seed.state.completedLfOffset + expected.complete.length),
      supersedesEof: sha256(oldEof)
    });
    expect(result.nextState).toEqual({
      category: 'care',
      capturedRawSize: seed.state.capturedRawSize + appended.length,
      completedLfOffset: seed.state.completedLfOffset + expected.complete.length,
      lastEofFragmentHash: sha256(expected.eof)
    });
    expect(result.accounting).toEqual({
      readBytes: 0,
      emittedBytes: combined.length,
      droppedBytes: 0
    });
    expect(countOccurrences(result.projectedBytes, oldEof)).toBe(1);
  });

  test('append: a missing separator replaces the saved EOF representation exactly once', () => {
    // Native append adds the missing '\n' separator before the next JSON-native event line.
    const seed = seedCareProjection({ sourceBuf: buf('{"a":1}\n{"b":2}') });
    const oldEof = Buffer.from(seed.eofBytes);
    expect(oldEof.equals(buf('{"b":2}'))).toBe(true);

    const appended = buf('\n{"c":3}\n');
    const result = appendCareProjection({
      priorState: seed.state,
      priorEofBytes: oldEof,
      appendedBytes: appended
    });

    const combined = Buffer.concat([oldEof, appended]);
    expect(result.projectedBytes.equals(combined)).toBe(true);
    expect(result.completeBytes.equals(combined)).toBe(true);
    expect(result.eofBytes.length).toBe(0);
    expect(result.range.supersedesEof).toBe(sha256(oldEof));
    expect(result.range.completedLfOffset).toBe(
      String(seed.state.completedLfOffset + combined.length)
    );
    expect(result.nextState.completedLfOffset).toBe(seed.state.completedLfOffset + combined.length);
    expect(result.nextState.lastEofFragmentHash).toBeNull();
    expect(countOccurrences(result.projectedBytes, oldEof)).toBe(1);
  });

  test('append: appending after a complete LF-terminated file reports supersedesEof null', () => {
    const seed = seedCareProjection({ sourceBuf: buf('{"a":1}\n') });
    expect(seed.eofBytes.length).toBe(0);
    expect(seed.state.lastEofFragmentHash).toBeNull();

    const appended = buf('{"b":2}');
    const result = appendCareProjection({
      priorState: seed.state,
      priorEofBytes: seed.eofBytes,
      appendedBytes: appended
    });

    expect(result.projectedBytes.equals(appended)).toBe(true);
    expect(result.completeBytes.length).toBe(0);
    expect(result.eofBytes.equals(appended)).toBe(true);
    expect(result.range.supersedesEof).toBeNull();
    expect(result.range.completedLfOffset).toBe(String(seed.state.completedLfOffset));
    expect(result.nextState.lastEofFragmentHash).toBe(sha256(appended));
  });

  test('append: a partial append without LF only updates the EOF fragment', () => {
    const seed = seedCareProjection({ sourceBuf: buf('{"a":1}\n{"b":2') });
    const result = appendCareProjection({
      priorState: seed.state,
      priorEofBytes: seed.eofBytes,
      appendedBytes: buf('3')
    });

    const combined = buf('{"b":23');
    expect(result.projectedBytes.equals(combined)).toBe(true);
    expect(result.completeBytes.length).toBe(0);
    expect(result.eofBytes.equals(combined)).toBe(true);
    expect(result.range.supersedesEof).toBe(sha256(buf('{"b":2')));
    expect(result.range.completedLfOffset).toBe(String(seed.state.completedLfOffset));
    expect(result.nextState.completedLfOffset).toBe(seed.state.completedLfOffset);
    expect(result.nextState.lastEofFragmentHash).toBe(sha256(combined));
  });

  test('append: multiple cycles preserve every original byte and the new suffix without duplication', () => {
    const original = buf('{"a":1}\n{"b":2');
    const seed = seedCareProjection({ sourceBuf: original });
    const fold = makeFold(seed);

    const first = buf('}');
    const firstResult = foldAppend(fold, first);
    expect(firstResult.completeBytes.length).toBe(0);
    expect(fold.eof.equals(buf('{"b":2}'))).toBe(true);

    const second = buf('\n{"c":3}');
    const secondResult = foldAppend(fold, second);
    expect(secondResult.completeBytes.equals(buf('{"b":2}\n'))).toBe(true);
    expect(fold.eof.equals(buf('{"c":3}'))).toBe(true);

    const expected = Buffer.concat([original, first, second]);
    expect(reconstruct(fold).equals(expected)).toBe(true);
    expect(countOccurrences(reconstruct(fold), buf('{"a":1}\n'))).toBe(1);
    expect(countOccurrences(reconstruct(fold), buf('{"b":2}'))).toBe(1);
    expect(countOccurrences(reconstruct(fold), buf('{"c":3}'))).toBe(1);
  });

  test('append: output buffers are independent of caller input buffers', () => {
    const seed = seedCareProjection({ sourceBuf: buf('{"a":1}\n{"b":2') });
    const priorEof = Buffer.from(seed.eofBytes);
    const appended = buf('}\n{"c":3}');
    const priorEofCopy = Buffer.from(priorEof);
    const appendedCopy = Buffer.from(appended);

    const result = appendCareProjection({
      priorState: seed.state,
      priorEofBytes: priorEof,
      appendedBytes: appended
    });

    const expectedProjected = Buffer.concat([priorEofCopy, appendedCopy]);
    const expected = splitWindow(expectedProjected);

    priorEof.fill(0x00);
    appended.fill(0x00);

    expect(result.projectedBytes.equals(expectedProjected)).toBe(true);
    expect(result.completeBytes.equals(expected.complete)).toBe(true);
    expect(result.eofBytes.equals(expected.eof)).toBe(true);
  });

  test('append: a JSON-native weight event line is projected as exact care bytes', () => {
    // Example JSON-native weight event only; this makes no claim about real record storage.
    const seed = seedCareProjection({
      sourceBuf: buf(JSON.stringify({ kind: 'weight', resident: 'res-1', weight_g: 45.2 }) + '\n')
    });
    const appended = buf(JSON.stringify({ kind: 'weight', resident: 'res-1', weight_g: 45.4 }) + '\n');
    const result = appendCareProjection({
      priorState: seed.state,
      priorEofBytes: seed.eofBytes,
      appendedBytes: appended
    });

    expect(result.projectedBytes.equals(appended)).toBe(true);
    expect(result.completeBytes.equals(appended)).toBe(true);
    expect(result.eofBytes.length).toBe(0);
    expect(result.range.supersedesEof).toBeNull();
    expect(result.accounting).toEqual({
      readBytes: 0,
      emittedBytes: appended.length,
      droppedBytes: 0
    });
  });

  test('append: refuses an empty appended buffer with CARE_PROJECTION_EMPTY_APPEND', () => {
    const seed = seedCareProjection({ sourceBuf: buf('{"a":1}\n{"b":2') });
    expect(codeOf(() => appendCareProjection({
      priorState: seed.state,
      priorEofBytes: seed.eofBytes,
      appendedBytes: Buffer.alloc(0)
    }))).toBe(EMPTY_APPEND);

    const emptySeed = seedCareProjection({ sourceBuf: Buffer.alloc(0) });
    expect(codeOf(() => appendCareProjection({
      priorState: emptySeed.state,
      priorEofBytes: emptySeed.eofBytes,
      appendedBytes: Buffer.alloc(0)
    }))).toBe(EMPTY_APPEND);
  });

  test('append: refuses an inconsistent prior state with CARE_PROJECTION_INVALID', () => {
    const seed = seedCareProjection({ sourceBuf: buf('{"a":1}\n{"b":2') });

    const wrongHashState = { ...seed.state, lastEofFragmentHash: sha256(buf('wrong')) };
    expect(codeOf(() => appendCareProjection({
      priorState: wrongHashState,
      priorEofBytes: seed.eofBytes,
      appendedBytes: buf('}')
    }))).toBe(INVALID);

    const wrongCategoryState = { ...seed.state, category: 'observations' };
    expect(codeOf(() => appendCareProjection({
      priorState: wrongCategoryState,
      priorEofBytes: seed.eofBytes,
      appendedBytes: buf('}')
    }))).toBe(INVALID);

    expect(codeOf(() => appendCareProjection({
      priorState: seed.state,
      priorEofBytes: undefined,
      appendedBytes: buf('}')
    }))).toBe(INVALID);
  });
});

describe('BW-C20 native care projection: validate prior state', () => {
  const validEof = buf('{"b":'); // 5 bytes

  function validState(overrides = {}) {
    return {
      category: 'care',
      capturedRawSize: 10,
      completedLfOffset: 5,
      lastEofFragmentHash: sha256(validEof),
      ...overrides
    };
  }

  test('validate: accepts a prior state whose hash, length and offsets agree', () => {
    expect(validEof.length).toBe(5);
    expect(() => validateCareProjection({
      state: validState(),
      eofBytes: validEof
    })).not.toThrow();
  });

  test('validate: accepts a matching hash without inspecting the private prefix', () => {
    // The first 5 bytes are private custody and are never supplied or verified.
    const state = {
      category: 'care',
      capturedRawSize: 10,
      completedLfOffset: 5,
      lastEofFragmentHash: sha256(validEof)
    };
    expect(() => validateCareProjection({ state, eofBytes: Buffer.from(validEof) })).not.toThrow();
  });

  test('validate: accepts an empty EOF with a null hash', () => {
    const state = {
      category: 'care',
      capturedRawSize: 8,
      completedLfOffset: 8,
      lastEofFragmentHash: null
    };
    expect(() => validateCareProjection({
      state,
      eofBytes: Buffer.alloc(0)
    })).not.toThrow();
  });

  test('validate: refuses a 2^53 offset even for an empty buffer', () => {
    const unsafe = 2 ** 53;
    expect(Number.isSafeInteger(unsafe)).toBe(false);
    const state = {
      category: 'care',
      capturedRawSize: unsafe,
      completedLfOffset: unsafe,
      lastEofFragmentHash: null
    };
    expect(codeOf(() => validateCareProjection({
      state,
      eofBytes: Buffer.alloc(0)
    }))).toBe(INVALID);
  });

  const invalidCases = [
    ['a non-care category', { state: validState({ category: 'observations' }), eofBytes: validEof }],
    ['a missing category', {
      state: (() => { const s = validState(); delete s.category; return s; })(),
      eofBytes: validEof
    }],
    ['a null state', { state: null, eofBytes: validEof }],
    ['an undefined state', { state: undefined, eofBytes: validEof }],
    ['a missing eofBytes argument', { state: validState() }],
    ['a null eofBytes argument', { state: validState(), eofBytes: null }],
    ['a negative completed offset', { state: validState({ completedLfOffset: -1 }), eofBytes: validEof }],
    ['a fractional completed offset', { state: validState({ completedLfOffset: 5.5 }), eofBytes: validEof }],
    ['a fractional raw size', { state: validState({ capturedRawSize: 10.5 }), eofBytes: validEof }],
    ['an unsafe raw size', { state: validState({ capturedRawSize: 2 ** 53 }), eofBytes: validEof }],
    ['an unsafe completed offset', { state: validState({ completedLfOffset: 2 ** 53 }), eofBytes: validEof }],
    ['a string completed offset', { state: validState({ completedLfOffset: '5' }), eofBytes: validEof }],
    ['a string raw size', { state: validState({ capturedRawSize: '10' }), eofBytes: validEof }],
    ['a completed offset past the raw size', { state: validState({ completedLfOffset: 20 }), eofBytes: validEof }],
    ['a mismatched EOF hash', {
      state: validState({ lastEofFragmentHash: sha256(buf('wrong')) }),
      eofBytes: validEof
    }],
    ['a null hash with a nonempty EOF', {
      state: validState({ lastEofFragmentHash: null }),
      eofBytes: validEof
    }],
    ['a non-null hash with an empty EOF', {
      state: validState({ lastEofFragmentHash: sha256(validEof) }),
      eofBytes: Buffer.alloc(0)
    }],
    ['a tail length that disagrees with the raw size', {
      state: validState({ capturedRawSize: 11 }),
      eofBytes: validEof
    }],
    ['an EOF fragment containing an LF', {
      state: validState({ lastEofFragmentHash: sha256(buf('a\nbbb')) }),
      eofBytes: buf('a\nbbb')
    }]
  ];

  test.each(invalidCases)('validate: refuses %s with CARE_PROJECTION_INVALID', (_label, input) => {
    expect(codeOf(() => validateCareProjection(input))).toBe(INVALID);
  });
});
