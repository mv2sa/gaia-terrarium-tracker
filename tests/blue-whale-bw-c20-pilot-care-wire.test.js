'use strict';

// BW-C20:F bounded independent tests for the care-append wire unit.
//
// These tests cover only the foundation wire contract for a native care append:
//   - the exact care_append publication envelope (pilot-file-records / control-wire),
//   - seed + append conversion through the real control converter (pilot-control-wire),
//   - exact raw-byte reconstruction through the real core fold (core-file-fold),
//   - the default-off v7 policy inventory and its v1-v6 non-regression shape
//     (pilot-component-authority-contract).
//
// The care projection (pilot-care-projection) is treated as an approved read-only
// dependency: the tests feed its pure output into the wire, never re-implement it.
// Publications are built with the real buildPublicationRecord helper. This is a
// unit wire contract: it asserts nothing about native custody, allocation,
// cold-worker execution, the engines or the 39-command local gate.

const crypto = require('crypto');

const {
  seedCareProjection,
  appendCareProjection
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-care-projection');
const {
  buildPublicationRecord
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-journal');
const {
  validatePublication
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-records');
const {
  convertSeedFileToLegacy,
  convertNativeFilePubToLegacy,
  validateNativeFilePub
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-control-wire');
const {
  foldFiles
} = require('../tools/blue-whale/bw-c20-durable-admission/core-file-fold');
const {
  computeSourceContractBindings,
  assertSourceContractBindings
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-contract');
const {
  CARE_APPEND_KIND,
  CARE_APPEND_OPERATION,
  CARE_WEIGHT_WORKFLOWS,
  CARE_OPERATION_FIELDS,
  isCareFilePath
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-care-policy');

const TID = 'terra-1';
const CARE_REL = `${TID}/care/resident-weights.jsonl`;
const CARE_KEY = `N:${CARE_REL}`;
const SEAL = 'seal-care-wire';
const ZERO = '0'.repeat(64);
const INCARNATION = 'source-inc-care-1';
const INTEGRITY = 'INTEGRITY_VIOLATION';

const sha256Hex = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const b64 = bytes => bytes.toString('base64');
const buf = text => Buffer.from(text, 'utf8');

function codeOf(fn) {
  try {
    fn();
  } catch (err) {
    return err && err.code;
  }
  return 'DID_NOT_THROW';
}

// Full structural snapshot of the portable fileState so a refusal can be proven
// to leave the predecessor and any portable outputs byte-for-byte unchanged.
function snapshot(fileState) {
  return JSON.stringify([...fileState.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([key, value]) => ({
      key,
      root: value.root,
      path: value.path,
      version: value.version,
      rawSize: value.rawSize,
      eofHash: value.eofHash || null,
      completeBytes: value.completeBytes ? b64(value.completeBytes) : null,
      bytes: value.bytes ? b64(value.bytes) : null
    })));
}

function artifactDictionary(payloadBufferLists) {
  const map = new Map();
  for (const list of payloadBufferLists) {
    for (const payload of list) map.set(payload.path, payload.bytes);
  }
  return { get: (_namespace, relative) => map.get(relative), map };
}

function careSeedFile(raw, projection) {
  return {
    root: 'N',
    path: CARE_REL,
    category: 'care',
    bytes: raw,
    projection: projection || seedCareProjection({ sourceBuf: raw })
  };
}

function buildCareAppendPub({ sequence, parentDigest, projection, path = CARE_REL, root = 'N' }) {
  const op = {
    kind: CARE_APPEND_OPERATION,
    supersedesEof: projection.range.supersedesEof,
    completeBytes: b64(projection.completeBytes),
    eofBytes: b64(projection.eofBytes),
    eofHash: projection.nextState.lastEofFragmentHash
  };
  return buildPublicationRecord({
    sequence: String(sequence),
    parentDigest,
    transactionId: `tx-care-${sequence}`,
    kind: CARE_APPEND_KIND,
    root,
    path,
    sourceIncarnation: INCARNATION,
    sourceRange: {
      from: projection.range.from,
      to: projection.range.to,
      completedLfOffset: projection.range.completedLfOffset,
      supersedesEof: projection.range.supersedesEof
    },
    projectedOperation: op,
    requestDigest: sha256Hex(`care-request-${sequence}`),
    projectedBytes: b64(projection.projectedBytes),
    hash: sha256Hex(projection.projectedBytes)
  });
}

// Seed fixture: one care seed already enrolled in fileState.
function seedFixture(raw = buf('{"kind":"weight","weight_g":45.2}\n{"kind":"weight","weight_g":45.4')) {
  const projection = seedCareProjection({ sourceBuf: raw });
  const fileState = new Map();
  const seedConv = convertSeedFileToLegacy(careSeedFile(raw, projection), SEAL, '1', ZERO, fileState);
  return { raw, projection, fileState, seedConv };
}

function foldChain(artifacts, publications) {
  return foldFiles({ artifacts, publications });
}

// A full seed + two-append chain converted through the real control wire.
function buildCareChain() {
  const raw = buf('{"kind":"weight","weight_g":45.2}\n{"kind":"weight","weight_g":45.4');
  const projection = seedCareProjection({ sourceBuf: raw });
  const fileState = new Map();
  const seedConv = convertSeedFileToLegacy(careSeedFile(raw, projection), SEAL, '1', ZERO, fileState);

  const append1 = buf('}\n');
  const projection1 = appendCareProjection({
    priorState: projection.state, priorEofBytes: projection.eofBytes, appendedBytes: append1
  });
  const pub1 = buildCareAppendPub({ sequence: 2, parentDigest: seedConv.legacyRow.digest, projection: projection1 });
  expect(validateNativeFilePub(pub1, pub1.sequence, pub1.parentDigest)).toBe(true);
  const conv1 = convertNativeFilePubToLegacy(pub1, fileState, SEAL, '2', seedConv.legacyRow.digest);

  const append2 = buf('{"kind":"weight","weight_g":45.6}\n');
  const projection2 = appendCareProjection({
    priorState: projection1.nextState, priorEofBytes: projection1.eofBytes, appendedBytes: append2
  });
  const pub2 = buildCareAppendPub({ sequence: 3, parentDigest: conv1.legacyRow.digest, projection: projection2 });
  expect(validateNativeFilePub(pub2, pub2.sequence, pub2.parentDigest)).toBe(true);
  const conv2 = convertNativeFilePubToLegacy(pub2, fileState, SEAL, '3', conv1.legacyRow.digest);

  return {
    raw, projection, seedConv, append1, projection1, pub1, conv1, append2, projection2, pub2, conv2, fileState,
    artifacts: artifactDictionary([seedConv.payloadBuffers, conv1.payloadBuffers, conv2.payloadBuffers])
  };
}

describe('BW-C20 care wire: strict care_append publication envelope', () => {
  test('accepts the exact care append envelope and rejects the observation/legacy kinds unchanged', () => {
    const fixture = seedFixture();
    const projection = appendCareProjection({
      priorState: fixture.projection.state, priorEofBytes: fixture.projection.eofBytes, appendedBytes: buf('}\n')
    });
    const pub = buildCareAppendPub({ sequence: 2, parentDigest: fixture.seedConv.legacyRow.digest, projection });

    expect(() => validatePublication(pub)).not.toThrow();
    expect(validateNativeFilePub(pub, pub.sequence, pub.parentDigest)).toBe(true);
    expect(CARE_OPERATION_FIELDS).toEqual(['kind', 'supersedesEof', 'completeBytes', 'eofBytes', 'eofHash']);
    expect(Object.keys(pub.projectedOperation).sort()).toEqual([...CARE_OPERATION_FIELDS].sort());
    expect(isCareFilePath(pub.path)).toBe(true);
  });

  const envelopeRefusals = [
    ['a non-care file path', pub => { pub.path = `${TID}/care/preferences.jsonl`; pub.relativePath = pub.path; }],
    ['an observation file path', pub => {
      pub.path = `${TID}/observations/2026-01-01-observations.jsonl`; pub.relativePath = pub.path;
    }],
    ['a non-N root', pub => { pub.root = 'T'; }],
    ['a tombstone', pub => { pub.tombstone = true; }],
    ['a postimage', pub => { pub.postimage = { fake: true }; }],
    ['a birth flag', pub => { pub.birth = true; }],
    ['a birth commitment', pub => { pub.birthCommitment = { presence: true, commitmentHash: 'a'.repeat(64) }; }],
    ['a non-decimal range offset', pub => { pub.sourceRange.from = '01'; }],
    ['a replayed or dropped range', pub => { pub.sourceRange.from = pub.sourceRange.to; }],
    ['an unsafe range offset', pub => { pub.sourceRange.to = String(2 ** 53); }],
    ['a completed LF offset past the range end', pub => { pub.sourceRange.completedLfOffset = String(Number(pub.sourceRange.to) + 1); }],
    ['a wrong operation kind', pub => { pub.projectedOperation.kind = 'append'; }],
    ['an extra operation field', pub => { pub.projectedOperation.extra = 'x'; }],
    ['a missing operation field', pub => { delete pub.projectedOperation.eofHash; }],
    ['a supersession that disagrees with the range', pub => { pub.projectedOperation.supersedesEof = 'b'.repeat(64); }],
    ['a noncanonical completed fragment encoding', pub => { pub.projectedOperation.completeBytes = '!!!!'; }],
    ['a noncanonical projected bytes encoding', pub => { pub.projectedBytes = '!!!!'; }],
    ['a completed fragment that does not end at an LF', pub => {
      pub.projectedOperation.completeBytes = b64(buf('{"a":1}'));
      pub.projectedOperation.eofBytes = b64(Buffer.alloc(0));
      pub.projectedOperation.eofHash = null;
    }],
    ['an EOF fragment that contains an LF', pub => { pub.projectedOperation.eofBytes = b64(buf('a\nb')); }],
    ['an EOF hash that disagrees with the EOF bytes', pub => { pub.projectedOperation.eofHash = 'c'.repeat(64); }],
    ['projected bytes that do not equal complete + EOF', pub => { pub.projectedBytes = b64(buf('different')); }],
    ['a publication hash that disagrees with the projected bytes', pub => { pub.hash = 'd'.repeat(64); }]
  ];

  test.each(envelopeRefusals)('rejects %s with INTEGRITY_VIOLATION', (_label, mutate) => {
    const fixture = seedFixture();
    const projection = appendCareProjection({
      priorState: fixture.projection.state, priorEofBytes: fixture.projection.eofBytes, appendedBytes: buf('}\n')
    });
    const pub = buildCareAppendPub({ sequence: 2, parentDigest: fixture.seedConv.legacyRow.digest, projection });
    mutate(pub);
    expect(codeOf(() => validatePublication(pub))).toBe(INTEGRITY);
  });

  test('rejects a care append on an auth-protected path before any conversion', () => {
    const fixture = seedFixture();
    const projection = appendCareProjection({
      priorState: fixture.projection.state, priorEofBytes: fixture.projection.eofBytes, appendedBytes: buf('}\n')
    });
    const pub = buildCareAppendPub({
      sequence: 2, parentDigest: fixture.seedConv.legacyRow.digest, projection,
      path: 'auth/care/resident-weights.jsonl'
    });
    // The pattern admits the tid, but the private auth boundary excludes it.
    expect(isCareFilePath(pub.path)).toBe(true);
    expect(codeOf(() => validateNativeFilePub(pub, pub.sequence, pub.parentDigest))).toBe('SECRET_EXCLUDED');
  });
});

describe('BW-C20 care wire: seed conversion', () => {
  test('converts a seed with a trailing EOF into an exact raw byte identity', () => {
    const raw = buf('{"kind":"weight","weight_g":45.2}\n{"kind":"weight","weight_g":45.4');
    const fixture = seedFixture(raw);
    const { legacyRow, payloadBuffers } = fixture.seedConv;

    expect(legacyRow.category).toBe('care');
    expect(legacyRow.operation).toBe('append');
    expect(legacyRow.root).toBe('N');
    expect(legacyRow.path).toBe(CARE_REL);
    expect(legacyRow.range).toEqual({
      from: '0', to: String(raw.length),
      completedLfOffset: String(fixture.projection.state.completedLfOffset), supersedesEof: null
    });
    expect(legacyRow.seed).toBe(true);
    expect(legacyRow.payloads.map(p => p.role).sort()).toEqual(['complete', 'eof']);

    const complete = payloadBuffers.find(p => p.path === legacyRow.payloads.find(x => x.role === 'complete').path);
    const eof = payloadBuffers.find(p => p.path === legacyRow.payloads.find(x => x.role === 'eof').path);
    expect(complete.bytes.equals(fixture.projection.completeBytes)).toBe(true);
    expect(eof.bytes.equals(fixture.projection.eofBytes)).toBe(true);
    expect(Buffer.concat([complete.bytes, eof.bytes]).equals(raw)).toBe(true);

    const stored = fixture.fileState.get(CARE_KEY);
    expect(stored.bytes.equals(raw)).toBe(true);
    expect(stored.rawSize).toBe(String(raw.length));
    expect(stored.eofHash).toBe(sha256Hex(fixture.projection.eofBytes));
  });

  test('converts an LF-terminated seed with an empty EOF to a single complete payload', () => {
    const raw = buf('{"kind":"weight","weight_g":45.2}\n');
    const fixture = seedFixture(raw);
    expect(fixture.seedConv.legacyRow.payloads.map(p => p.role)).toEqual(['complete']);
    expect(fixture.seedConv.legacyRow.range.completedLfOffset).toBe(String(raw.length));
    expect(fixture.fileState.get(CARE_KEY).eofHash).toBeNull();
    expect(fixture.fileState.get(CARE_KEY).bytes.equals(raw)).toBe(true);
  });

  test('preserves blank, malformed, invalid-UTF8 and unknown-field care bytes verbatim', () => {
    const raw = Buffer.concat([
      buf('{"kind":"weight","unknown_field":"x"}\n'),
      buf('\n'),
      buf('{malformed json\n'),
      Buffer.from([0xff, 0xfe, 0x00, 0x0a]),
      buf('{"kind":"weight","weight_g":45.2}')
    ]);
    const fixture = seedFixture(raw);
    const { legacyRow, payloadBuffers } = fixture.seedConv;
    const rebuilt = Buffer.concat(payloadBuffers.map(p => p.bytes));
    expect(rebuilt.equals(raw)).toBe(true);
    expect(fixture.fileState.get(CARE_KEY).bytes.equals(raw)).toBe(true);
    expect(legacyRow.range.to).toBe(String(raw.length));
    expect(legacyRow.range.completedLfOffset).toBe(String(fixture.projection.state.completedLfOffset));
  });

  const seedRefusals = [
    ['a completed fragment that does not end at an LF', {
      completeBytes: buf('{"a":1}'), eofBytes: Buffer.alloc(0), completedLfOffset: 7
    }, 'CARE_COMPLETE_FRAGMENT'],
    ['an EOF fragment that contains an LF', {
      completeBytes: buf('{"a":1}\n'), eofBytes: buf('a\nb'), completedLfOffset: 8
    }, 'CARE_EOF_FRAGMENT'],
    ['a completed LF offset that disagrees with the fragment', {
      completeBytes: buf('{"a":1}\n'), eofBytes: Buffer.alloc(0), completedLfOffset: 7
    }, 'CARE_LF_OFFSET']
  ];

  test.each(seedRefusals)('rejects a care seed with %s and leaves fileState unchanged', (_label, projection, code) => {
    const raw = buf('{"a":1}\n{"b":2');
    const fileState = new Map();
    const before = snapshot(fileState);
    expect(codeOf(() => convertSeedFileToLegacy(
      { root: 'N', path: CARE_REL, category: 'care', bytes: raw, projection },
      SEAL, '1', ZERO, fileState
    ))).toBe(code);
    expect(snapshot(fileState)).toBe(before);
  });

  test('rejects a care seed whose raw bytes disagree with the retained split', () => {
    const raw = buf('{"a":1}\n');
    const fileState = new Map();
    const before = snapshot(fileState);
    expect(codeOf(() => convertSeedFileToLegacy(
      { root: 'N', path: CARE_REL, category: 'care', bytes: buf('{"other":1}\n'),
        projection: seedCareProjection({ sourceBuf: raw }) },
      SEAL, '1', ZERO, fileState
    ))).toBe('CARE_SEED_BYTES');
    expect(snapshot(fileState)).toBe(before);
  });
});

describe('BW-C20 care wire: append conversion', () => {
  test('converts an append that completes the saved EOF and supersedes it exactly once', () => {
    const fixture = seedFixture();
    const appended = buf('}\n');
    const projection = appendCareProjection({
      priorState: fixture.projection.state, priorEofBytes: fixture.projection.eofBytes, appendedBytes: appended
    });
    const pub = buildCareAppendPub({ sequence: 2, parentDigest: fixture.seedConv.legacyRow.digest, projection });
    const { legacyRow, payloadBuffers } = convertNativeFilePubToLegacy(
      pub, fixture.fileState, SEAL, '2', fixture.seedConv.legacyRow.digest
    );

    expect(legacyRow.category).toBe('care');
    expect(legacyRow.operation).toBe('append');
    expect(legacyRow.range.supersedesEof).toBe(sha256Hex(fixture.projection.eofBytes));
    expect(legacyRow.range.from).toBe(fixture.seedConv.legacyRow.range.to);
    expect(legacyRow.range.to).toBe(String(fixture.raw.length + appended.length));

    const stored = fixture.fileState.get(CARE_KEY);
    expect(stored.bytes.equals(Buffer.concat([fixture.raw, appended]))).toBe(true);
    expect(stored.rawSize).toBe(String(fixture.raw.length + appended.length));
    expect(payloadBuffers.length).toBe(legacyRow.payloads.length);
  });

  test('converts an append after an LF-terminated file with no supersession', () => {
    const fixture = seedFixture(buf('{"a":1}\n'));
    const appended = buf('{"b":2}');
    const projection = appendCareProjection({
      priorState: fixture.projection.state, priorEofBytes: fixture.projection.eofBytes, appendedBytes: appended
    });
    expect(projection.range.supersedesEof).toBeNull();
    const pub = buildCareAppendPub({ sequence: 2, parentDigest: fixture.seedConv.legacyRow.digest, projection });
    const { legacyRow } = convertNativeFilePubToLegacy(pub, fixture.fileState, SEAL, '2', fixture.seedConv.legacyRow.digest);
    expect(legacyRow.range.supersedesEof).toBeNull();
    expect(fixture.fileState.get(CARE_KEY).bytes.equals(Buffer.concat([buf('{"a":1}\n'), appended]))).toBe(true);
  });

  test('refuses a care append with no enrolled predecessor and leaves fileState empty', () => {
    const fixture = seedFixture();
    const projection = appendCareProjection({
      priorState: fixture.projection.state, priorEofBytes: fixture.projection.eofBytes, appendedBytes: buf('}\n')
    });
    const pub = buildCareAppendPub({ sequence: 2, parentDigest: fixture.seedConv.legacyRow.digest, projection });
    const empty = new Map();
    const before = snapshot(empty);
    expect(codeOf(() => convertNativeFilePubToLegacy(pub, empty, SEAL, '2', ZERO))).toBe('MISSING_CARE_PREDECESSOR');
    expect(snapshot(empty)).toBe(before);
  });

  // Each refusal drives a genuinely built publication through the real converter;
  // the converter must reject before touching the predecessor or emitting output.
  function appendContext(appended = buf('}\n')) {
    const fixture = seedFixture();
    const projection = appendCareProjection({
      priorState: fixture.projection.state, priorEofBytes: fixture.projection.eofBytes, appendedBytes: appended
    });
    const pub = buildCareAppendPub({ sequence: 2, parentDigest: fixture.seedConv.legacyRow.digest, projection });
    return { fixture, projection, pub };
  }

  test('refuses a range that does not follow the predecessor size and leaves residue unchanged', () => {
    const { fixture, pub } = appendContext();
    pub.sourceRange.from = String(Number(pub.sourceRange.from) + 1);
    const before = snapshot(fixture.fileState);
    expect(codeOf(() => convertNativeFilePubToLegacy(pub, fixture.fileState, SEAL, '2', fixture.seedConv.legacyRow.digest)))
      .toBe('RANGE_PREDECESSOR_MISMATCH');
    expect(snapshot(fixture.fileState)).toBe(before);
  });

  test('refuses a supersession that differs from the predecessor EOF identity and leaves residue unchanged', () => {
    const { fixture, pub } = appendContext();
    pub.sourceRange.supersedesEof = 'e'.repeat(64);
    pub.projectedOperation.supersedesEof = 'e'.repeat(64);
    const before = snapshot(fixture.fileState);
    expect(codeOf(() => convertNativeFilePubToLegacy(pub, fixture.fileState, SEAL, '2', fixture.seedConv.legacyRow.digest)))
      .toBe('EOF_MISMATCH');
    expect(snapshot(fixture.fileState)).toBe(before);
  });

  test('refuses a projection that does not carry the exact superseded EOF prefix and leaves residue unchanged', () => {
    const { fixture, pub } = appendContext();
    // The carried prefix must equal the saved EOF; a same-length replacement of
    // different bytes must not be able to launder the predecessor tail.
    const prefixLen = fixture.projection.completeBytes.length;
    const complete = buf('Y\n');
    const eof = Buffer.alloc(prefixLen, 0x5a);
    const projected = Buffer.concat([complete, eof]);
    pub.projectedOperation.completeBytes = b64(complete);
    pub.projectedOperation.eofBytes = b64(eof);
    pub.projectedOperation.eofHash = sha256Hex(eof);
    pub.projectedBytes = b64(projected);
    pub.hash = sha256Hex(projected);
    pub.sourceRange.completedLfOffset = String(prefixLen + complete.length);
    pub.sourceRange.to = String(prefixLen + projected.length);
    const before = snapshot(fixture.fileState);
    expect(codeOf(() => convertNativeFilePubToLegacy(pub, fixture.fileState, SEAL, '2', fixture.seedConv.legacyRow.digest)))
      .toBe('CARE_EOF_PROVENANCE');
    expect(snapshot(fixture.fileState)).toBe(before);
  });

  test('refuses a completed LF offset that disagrees with the carried prefix and leaves residue unchanged', () => {
    const { fixture, pub } = appendContext(buf('}'));
    pub.sourceRange.completedLfOffset = String(Number(pub.sourceRange.completedLfOffset) + 1);
    const before = snapshot(fixture.fileState);
    expect(codeOf(() => convertNativeFilePubToLegacy(pub, fixture.fileState, SEAL, '2', fixture.seedConv.legacyRow.digest)))
      .toBe('CARE_LF_OFFSET');
    expect(snapshot(fixture.fileState)).toBe(before);
  });

  test('refuses a raw size that disagrees with the reconstructed bytes and leaves residue unchanged', () => {
    const { fixture, pub } = appendContext();
    pub.sourceRange.to = String(Number(pub.sourceRange.to) + 1);
    const before = snapshot(fixture.fileState);
    expect(codeOf(() => convertNativeFilePubToLegacy(pub, fixture.fileState, SEAL, '2', fixture.seedConv.legacyRow.digest)))
      .toBe('CARE_RAW_SIZE');
    expect(snapshot(fixture.fileState)).toBe(before);
  });

  test('a mutated predecessor is refused before any fileState mutation', () => {
    const { fixture, pub } = appendContext();
    // Tamper the predecessor's stored EOF bytes at the same raw size while keeping
    // its declared hash: the tail identity check must reject it.
    const stored = fixture.fileState.get(CARE_KEY);
    const tamperedBytes = Buffer.concat([
      stored.completeBytes,
      Buffer.alloc(stored.bytes.length - stored.completeBytes.length, 0x5a)
    ]);
    fixture.fileState.set(CARE_KEY, { ...stored, bytes: tamperedBytes });
    const before = snapshot(fixture.fileState);
    expect(codeOf(() => convertNativeFilePubToLegacy(pub, fixture.fileState, SEAL, '2', fixture.seedConv.legacyRow.digest)))
      .toBe('CARE_PREDECESSOR_EOF');
    expect(snapshot(fixture.fileState)).toBe(before);
  });

  test('a predecessor with inconsistent bytes/complete/raw-size state is refused before mutation', () => {
    const rawSizeMismatch = appendContext();
    const rawSizeStored = rawSizeMismatch.fixture.fileState.get(CARE_KEY);
    rawSizeMismatch.fixture.fileState.set(CARE_KEY, {
      ...rawSizeStored, rawSize: String(Number(rawSizeStored.rawSize) + 1)
    });
    const rawSizeBefore = snapshot(rawSizeMismatch.fixture.fileState);
    expect(codeOf(() => convertNativeFilePubToLegacy(
      rawSizeMismatch.pub, rawSizeMismatch.fixture.fileState, SEAL, '2', rawSizeMismatch.fixture.seedConv.legacyRow.digest
    ))).toBe('CARE_PREDECESSOR_STATE');
    expect(snapshot(rawSizeMismatch.fixture.fileState)).toBe(rawSizeBefore);

    const badComplete = appendContext();
    const completeStored = badComplete.fixture.fileState.get(CARE_KEY);
    const replacementComplete = buf('X');
    badComplete.fixture.fileState.set(CARE_KEY, {
      ...completeStored,
      completeBytes: replacementComplete,
      bytes: Buffer.concat([replacementComplete, completeStored.bytes.subarray(completeStored.completeBytes.length)])
    });
    const completeBefore = snapshot(badComplete.fixture.fileState);
    expect(codeOf(() => convertNativeFilePubToLegacy(
      badComplete.pub, badComplete.fixture.fileState, SEAL, '2', badComplete.fixture.seedConv.legacyRow.digest
    ))).toBe('CARE_PREDECESSOR_STATE');
    expect(snapshot(badComplete.fixture.fileState)).toBe(completeBefore);
  });
});

describe('BW-C20 care wire: core fold reconstruction', () => {
  // Explicit seed + append rows for the fold's own care byte checks, independent
  // of the converter so each guard is exercised directly.
  function careFoldRows() {
    const seedRaw = buf('{"a":1}\n{"b":2');
    const seedComplete = buf('{"a":1}\n');
    const seedEof = buf('{"b":2');
    const appendComplete = Buffer.concat([seedEof, buf('}\n{"c":3}\n')]);
    const seedCompletePath = 'fold/care-seed-complete.bin';
    const seedEofPath = 'fold/care-seed-eof.bin';
    const appendCompletePath = 'fold/care-append-complete.bin';
    const payloads = new Map([
      [seedCompletePath, seedComplete], [seedEofPath, seedEof], [appendCompletePath, appendComplete]
    ]);
    const seedRow = {
      root: 'N', path: CARE_REL, operation: 'append', operationId: 'fold-care-seed',
      beforeVersion: '0', afterVersion: '1', category: 'care', seed: true,
      payloads: [
        { path: seedCompletePath, size: seedComplete.length, sha256: sha256Hex(seedComplete), role: 'complete' },
        { path: seedEofPath, size: seedEof.length, sha256: sha256Hex(seedEof), role: 'eof' }
      ],
      range: { from: '0', to: String(seedRaw.length), completedLfOffset: String(seedComplete.length), supersedesEof: null },
      originalPubDigest: sha256Hex('seed')
    };
    const appendRow = {
      root: 'N', path: CARE_REL, operation: 'append', operationId: 'fold-care-append',
      beforeVersion: '1', afterVersion: '2', category: 'care',
      payloads: [{ path: appendCompletePath, size: appendComplete.length, sha256: sha256Hex(appendComplete), role: 'complete' }],
      range: {
        from: String(seedRaw.length), to: String(seedComplete.length + appendComplete.length),
        completedLfOffset: String(seedComplete.length + appendComplete.length), supersedesEof: sha256Hex(seedEof)
      },
      originalPubDigest: sha256Hex('append')
    };
    return {
      seedRaw, seedComplete, seedEof, appendComplete, seedRow, appendRow, payloads,
      appendCompletePath, artifacts: { get: (_namespace, relative) => payloads.get(relative) }
    };
  }

  test('folds the exact initial raw plus multiple appends into the original byte stream', () => {
    const chain = buildCareChain();
    const folded = foldChain(chain.artifacts, [chain.seedConv.legacyRow, chain.conv1.legacyRow, chain.conv2.legacyRow]);
    const file = folded.get(CARE_KEY);
    const expected = Buffer.concat([chain.raw, chain.append1, chain.append2]);

    expect(file).toBeDefined();
    expect(file.root).toBe('N');
    expect(file.path).toBe(CARE_REL);
    expect(file.bytes.equals(expected)).toBe(true);
    expect(file.rawSize).toBe(String(expected.length));
    const expectedComplete = Buffer.concat([
      chain.projection.completeBytes, chain.projection1.completeBytes, chain.projection2.completeBytes
    ]);
    expect(file.completeBytes.equals(expectedComplete)).toBe(true);
  });

  test('supersedes the old EOF tail exactly once with no duplication', () => {
    const chain = buildCareChain();
    const folded = foldChain(chain.artifacts, [chain.seedConv.legacyRow, chain.conv1.legacyRow, chain.conv2.legacyRow]);
    const bytes = folded.get(CARE_KEY).bytes;
    const oldTail = chain.projection.eofBytes;
    const occurrences = bytes.toString('latin1').split(oldTail.toString('latin1')).length - 1;
    expect(occurrences).toBe(1);
    // The completed old line appears once, with the separator folded into the prefix.
    expect(bytes.toString('utf8').split('{"kind":"weight","weight_g":45.4}').length - 1).toBe(1);
  });

  test('reconstructs the original C1 after a later C2 from unchanged original refs', () => {
    const chain = buildCareChain();
    const c1Expected = Buffer.concat([chain.raw, chain.append1]);
    const c1First = foldChain(chain.artifacts, [chain.seedConv.legacyRow, chain.conv1.legacyRow]).get(CARE_KEY);
    const c2 = foldChain(chain.artifacts, [chain.seedConv.legacyRow, chain.conv1.legacyRow, chain.conv2.legacyRow]).get(CARE_KEY);

    expect(c1First.bytes.equals(c1Expected)).toBe(true);
    expect(c2.bytes.subarray(0, c1First.bytes.length).equals(c1First.bytes)).toBe(true);

    // Re-fold the SAME original publication refs after C2: no mutation residue.
    const c1Again = foldChain(chain.artifacts, [chain.seedConv.legacyRow, chain.conv1.legacyRow]).get(CARE_KEY);
    expect(c1Again.bytes.equals(c1First.bytes)).toBe(true);
    expect(c1Again.eofHash).toBe(c1First.eofHash);
    expect(c1Again.rawSize).toBe(c1First.rawSize);
  });

  test('rejects a care-category publication on a non-care path or non-N root', () => {
    const raw = buf('{"a":1}\n');
    const artifacts = artifactDictionary([[{ path: 'p/complete.bin', bytes: raw, root: 'N' }]]);
    const row = {
      root: 'N', path: `${TID}/observations/2026-01-01-observations.jsonl`, operation: 'append',
      operationId: 'op-care-path', beforeVersion: '0', afterVersion: '1', category: 'care',
      payloads: [{ path: 'p/complete.bin', size: raw.length, sha256: sha256Hex(raw), role: 'complete' }],
      range: { from: '0', to: String(raw.length), completedLfOffset: String(raw.length), supersedesEof: null },
      seed: true, originalPubDigest: sha256Hex('x')
    };
    expect(() => foldChain(artifacts, [row])).toThrow(/Invalid care artifact path or root/);

    const rootRow = { ...row, root: 'T', path: CARE_REL };
    expect(() => foldChain(artifacts, [rootRow])).toThrow(/Invalid care artifact path or root/);
  });

  test('keeps the legacy care ledger scope and private-path exclusion intact', () => {
    const raw = buf('{"type":"resident_length","version":1}\n');
    const artifacts = artifactDictionary([[{ path: 'p/complete.bin', bytes: raw, root: 'N' }]]);
    const legacyRow = {
      root: 'N', path: `${TID}/care/resident-lengths.jsonl`, operation: 'append',
      operationId: 'op-care-lengths', beforeVersion: '0', afterVersion: '1', category: 'care',
      payloads: [{ path: 'p/complete.bin', size: raw.length, sha256: sha256Hex(raw), role: 'complete' }],
      range: { from: '0', to: String(raw.length), completedLfOffset: String(raw.length), supersedesEof: null },
      seed: true, originalPubDigest: sha256Hex('x')
    };
    // The legacy lane folds both native care ledgers unchanged.
    expect(foldChain(artifacts, [legacyRow]).get(`N:${TID}/care/resident-lengths.jsonl`).bytes.equals(raw)).toBe(true);

    const privateRow = { ...legacyRow, path: 'auth/care/resident-weights.jsonl' };
    expect(() => foldChain(artifacts, [privateRow])).toThrow(/Local Auth protected authority is excluded/);
  });

  test('preserves the old EOF, raw size and completed LF checks in the fold', () => {
    const base = careFoldRows();

    const wrongSupersession = careFoldRows();
    wrongSupersession.appendRow.range.supersedesEof = 'a'.repeat(64);
    expect(() => foldChain(wrongSupersession.artifacts, [wrongSupersession.seedRow, wrongSupersession.appendRow]))
      .toThrow(/EOF supersession differs from the exact previous EOF identity/);

    const wrongLf = careFoldRows();
    wrongLf.appendRow.range.completedLfOffset = String(Number(wrongLf.appendRow.range.completedLfOffset) - 1);
    expect(() => foldChain(wrongLf.artifacts, [wrongLf.seedRow, wrongLf.appendRow]))
      .toThrow(/Care completed LF offset does not match the carried prefix/);

    const wrongRawSize = careFoldRows();
    wrongRawSize.appendRow.range.to = String(Number(wrongRawSize.appendRow.range.to) + 1);
    expect(() => foldChain(wrongRawSize.artifacts, [wrongRawSize.seedRow, wrongRawSize.appendRow]))
      .toThrow(/Care raw size does not match the reconstructed bytes/);

    const wrongProvenance = careFoldRows();
    const tampered = Buffer.concat([Buffer.alloc(base.seedEof.length, 0x5a), buf('\n')]);
    wrongProvenance.payloads.set(wrongProvenance.appendCompletePath, tampered);
    wrongProvenance.appendRow.payloads = [{
      path: wrongProvenance.appendCompletePath, size: tampered.length, sha256: sha256Hex(tampered), role: 'complete'
    }];
    wrongProvenance.appendRow.range.completedLfOffset = String(base.seedComplete.length + tampered.length);
    wrongProvenance.appendRow.range.to = String(base.seedComplete.length + tampered.length);
    expect(() => foldChain(wrongProvenance.artifacts, [wrongProvenance.seedRow, wrongProvenance.appendRow]))
      .toThrow(/Care projection does not carry the exact superseded EOF prefix/);
  });

  test('rejects a care publication with an invalid completed/EOF fragment layout', () => {
    const raw = buf('{"a":1}\n');
    const artifacts = artifactDictionary([[{ path: 'p/eof.bin', bytes: raw, root: 'N' }]]);
    const row = {
      root: 'N', path: CARE_REL, operation: 'append', operationId: 'op-care-layout',
      beforeVersion: '0', afterVersion: '1', category: 'care',
      payloads: [{ path: 'p/eof.bin', size: raw.length, sha256: sha256Hex(raw), role: 'eof' }],
      range: { from: '0', to: String(raw.length), completedLfOffset: String(raw.length), supersedesEof: null },
      seed: true, originalPubDigest: sha256Hex('x')
    };
    expect(() => foldChain(artifacts, [row])).toThrow(/Invalid completed\/EOF fragment layout/);
  });

  test('does not relax the observation EOF layout while accepting care', () => {
    const raw = buf('{"a":1}\n');
    const artifacts = artifactDictionary([[{ path: 'p/obs.bin', bytes: raw, root: 'N' }]]);
    const row = {
      root: 'N', path: `${TID}/observations/2026-01-01-observations.jsonl`, operation: 'append',
      operationId: 'op-obs-two-eof', beforeVersion: '0', afterVersion: '1', category: 'obs',
      payloads: [
        { path: 'p/obs.bin', size: raw.length, sha256: sha256Hex(raw), role: 'complete' },
        { path: 'p/obs.bin', size: raw.length, sha256: sha256Hex(raw), role: 'eof' },
        { path: 'p/obs.bin', size: raw.length, sha256: sha256Hex(raw), role: 'eof' }
      ],
      range: { from: '0', to: String(raw.length), completedLfOffset: String(raw.length), supersedesEof: null },
      seed: true, originalPubDigest: sha256Hex('x')
    };
    expect(() => foldChain(artifacts, [row])).toThrow(/Invalid completed\/EOF fragment layout/);
  });
});

describe('BW-C20 care policy: v7 inventory and v1-v6 non-regression', () => {
  test('careEnabled yields the exact v7 inventory and cohort set', () => {
    const bindings = computeSourceContractBindings({ careEnabled: true });
    expect(bindings.contractVersion).toBe(7);
    expect(bindings.writerEnvelope).toBe('native-research-component-observation-profile-care-v7');
    expect(bindings.enabledCohorts).toEqual(['observation_append', 'profile_put', 'profile_delete', 'care_append']);
    expect(bindings.careWorkflows).toEqual(['weight_record']);
    expect(bindings.careWorkflows).toEqual([...CARE_WEIGHT_WORKFLOWS]);
    expect(bindings.careContractDigest).toMatch(/^[0-9a-f]{64}$/);
  });

  test('care cannot combine with continuity, birth, reserved, recovery or auth', () => {
    const combos = [
      { careEnabled: true, continuityEnabled: true },
      { careEnabled: true, birthEnabled: true },
      { careEnabled: true, continuityEnabled: true, reservedPublication: true },
      { careEnabled: true, continuityEnabled: true, reservedPublication: true, recoveryEnabled: true },
      { careEnabled: true, continuityEnabled: true, reservedPublication: true, authOutboxEnabled: true }
    ];
    for (const combo of combos) {
      expect(codeOf(() => computeSourceContractBindings(combo))).toBe('SOURCE_CONTRACT_MISMATCH');
    }
  });

  test('v1-v6 keep their exact byte-shape with no care workflow inventory', () => {
    const expectations = [
      [{}, 1, 'native-research-sensor-authority-observation-profile-v1'],
      [{ continuityEnabled: true }, 2, 'native-research-component-continuity-v2'],
      [{ birthEnabled: true }, 3, 'native-research-component-birth-v3'],
      [{ continuityEnabled: true, reservedPublication: true }, 4, 'native-research-component-continuity-reserved-v4'],
      [{ continuityEnabled: true, reservedPublication: true, recoveryEnabled: true }, 5,
        'native-research-component-continuity-reserved-recovery-v5'],
      [{ continuityEnabled: true, reservedPublication: true, authOutboxEnabled: true }, 6,
        'native-research-component-continuity-auth-outbox-v6']
    ];
    for (const [options, version, envelope] of expectations) {
      const bindings = computeSourceContractBindings(options);
      expect(bindings.contractVersion).toBe(version);
      expect(bindings.writerEnvelope).toBe(envelope);
      expect(Object.prototype.hasOwnProperty.call(bindings, 'careWorkflows')).toBe(false);
      expect(Object.keys(bindings).filter(k => k.endsWith('Digest')).length).toBeGreaterThan(0);
    }
  });

  test('assertSourceContractBindings round-trips the exact v7 enrollment', () => {
    const bindings = computeSourceContractBindings({ careEnabled: true });
    const enrollment = { ...bindings };
    expect(() => assertSourceContractBindings(enrollment)).not.toThrow();
  });

  test('a v7 enrollment missing or misstating the care inventory contradicts the source contract', () => {
    const bindings = computeSourceContractBindings({ careEnabled: true });

    const missing = { ...bindings };
    delete missing.careWorkflows;
    expect(codeOf(() => assertSourceContractBindings(missing))).toBe('SOURCE_CONTRACT_MISMATCH');

    const wrongInventory = { ...bindings, careWorkflows: ['weight_record', 'weight_delete'] };
    expect(codeOf(() => assertSourceContractBindings(wrongInventory))).toBe('SOURCE_CONTRACT_MISMATCH');
  });

  test('a stray care inventory or cohort on an old version contradicts the source contract', () => {
    const v1 = computeSourceContractBindings({});
    expect(codeOf(() => assertSourceContractBindings({ ...v1, careWorkflows: ['weight_record'] })))
      .toBe('SOURCE_CONTRACT_MISMATCH');

    const v7 = computeSourceContractBindings({ careEnabled: true });
    expect(codeOf(() => assertSourceContractBindings({
      ...v7, enabledCohorts: [...v7.enabledCohorts, 'continuity_merge']
    }))).toBe('SOURCE_CONTRACT_MISMATCH');
  });
});
