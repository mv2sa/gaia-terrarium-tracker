'use strict';

// BW-C20:F focused regressions for the Oracle Gate1 care-wire findings.
//
// Each block reproduces one structural care bug and asserts the specific refusal
// code plus an unchanged predecessor/output residue. Publications are built with
// the real buildPublicationRecord helper and an independently recomputed digest
// for every altered envelope; the care projection is the real approved module.
// This is a unit wire contract: it asserts nothing about native custody, source
// authority, cold-worker execution, the engines or the local gate.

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
  canonicalJson,
  sha256Hex
} = require('../tools/blue-whale/bw-c20-durable-admission/contracts');
const {
  CARE_APPEND_KIND,
  CARE_APPEND_OPERATION
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-care-policy');

const TID = 'terra-1';
const CARE_REL = `${TID}/care/resident-weights.jsonl`;
const CARE_KEY = `N:${CARE_REL}`;
const SEAL = 'seal-care-regress';
const ZERO = '0'.repeat(64);
const INCARNATION = 'source-inc-care-regress';
const INTEGRITY = 'INTEGRITY_VIOLATION';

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
    transactionId: `tx-care-regress-${sequence}`,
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
    requestDigest: sha256Hex(`care-regress-request-${sequence}`),
    projectedBytes: b64(projection.projectedBytes),
    hash: sha256Hex(projection.projectedBytes)
  });
}

// Recompute the native digest for an altered envelope so only the mutated field
// is under test.
function withDigest(record) {
  const { digest: _d, ...body } = record;
  return { ...record, digest: sha256Hex(canonicalJson(body)) };
}

// A care_append envelope with explicit fragments/range plus any extra (creation)
// metadata, always carrying a recomputed digest.
function careEnvelope({ sequence = '1', parentDigest = ZERO, path = CARE_REL, root = 'N',
  sourceRange, projectedOperation, projectedBytes, hash, ...extra }) {
  const record = buildPublicationRecord({
    sequence,
    parentDigest,
    transactionId: `tx-care-envelope-${sequence}`,
    kind: CARE_APPEND_KIND,
    root,
    path,
    sourceIncarnation: INCARNATION,
    sourceRange,
    projectedOperation,
    requestDigest: sha256Hex(`care-envelope-request-${sequence}`),
    projectedBytes,
    hash
  });
  return withDigest({ ...record, ...extra });
}

// A real seed + one-append care chain through the actual control converter.
function careChain() {
  const raw = buf('a\nold');
  const projection = seedCareProjection({ sourceBuf: raw });
  const fileState = new Map();
  const seedConv = convertSeedFileToLegacy(careSeedFile(raw, projection), SEAL, '1', ZERO, fileState);
  const appended = buf('\nnew\n');
  const appendProjection = appendCareProjection({
    priorState: projection.state, priorEofBytes: projection.eofBytes, appendedBytes: appended
  });
  const pub = buildCareAppendPub({ sequence: 2, parentDigest: seedConv.legacyRow.digest, projection: appendProjection });
  return { raw, projection, fileState, seedConv, appended, appendProjection, pub };
}

describe('BW-C20 care wire regression: predecessor completed-prefix integrity', () => {
  test('refuses a predecessor whose completed prefix is not the exact bytes prefix', () => {
    const chain = careChain();
    const stored = chain.fileState.get(CARE_KEY);
    expect(stored.completeBytes.equals(buf('a\n'))).toBe(true);
    expect(stored.bytes.equals(buf('a\nold'))).toBe(true);
    // Same-LF-size replacement of the completed prefix only: bytes and raw size
    // are untouched, so only strict prefix equality can catch it.
    chain.fileState.set(CARE_KEY, { ...stored, completeBytes: buf('z\n') });
    const before = snapshot(chain.fileState);
    expect(codeOf(() => convertNativeFilePubToLegacy(
      chain.pub, chain.fileState, SEAL, '2', chain.seedConv.legacyRow.digest
    ))).toBe('CARE_PREDECESSOR_STATE');
    expect(snapshot(chain.fileState)).toBe(before);
  });

  test('refuses a predecessor whose completed prefix does not end at the last LF', () => {
    const raw = buf('a\nold\nmore');
    const projection = seedCareProjection({ sourceBuf: raw });
    const fileState = new Map();
    const seedConv = convertSeedFileToLegacy(careSeedFile(raw, projection), SEAL, '1', ZERO, fileState);
    const stored = fileState.get(CARE_KEY);
    // A genuine bytes prefix, but not the last-LF split: the saved EOF would then
    // contain an LF.
    fileState.set(CARE_KEY, { ...stored, completeBytes: buf('a\n') });
    const appendProjection = appendCareProjection({
      priorState: projection.state, priorEofBytes: projection.eofBytes, appendedBytes: buf('}')
    });
    const pub = buildCareAppendPub({ sequence: 2, parentDigest: seedConv.legacyRow.digest, projection: appendProjection });
    const before = snapshot(fileState);
    expect(codeOf(() => convertNativeFilePubToLegacy(pub, fileState, SEAL, '2', seedConv.legacyRow.digest)))
      .toBe('CARE_PREDECESSOR_STATE');
    expect(snapshot(fileState)).toBe(before);
  });

  test('refuses an empty predecessor EOF that still declares a non-null hash', () => {
    const raw = buf('a\n');
    const projection = seedCareProjection({ sourceBuf: raw });
    const fileState = new Map();
    const seedConv = convertSeedFileToLegacy(careSeedFile(raw, projection), SEAL, '1', ZERO, fileState);
    const stored = fileState.get(CARE_KEY);
    expect(stored.eofHash).toBeNull();
    fileState.set(CARE_KEY, { ...stored, eofHash: 'f'.repeat(64) });
    const appendProjection = appendCareProjection({
      priorState: projection.state, priorEofBytes: projection.eofBytes, appendedBytes: buf('b\n')
    });
    const pub = buildCareAppendPub({ sequence: 2, parentDigest: seedConv.legacyRow.digest, projection: appendProjection });
    const before = snapshot(fileState);
    expect(codeOf(() => convertNativeFilePubToLegacy(pub, fileState, SEAL, '2', seedConv.legacyRow.digest)))
      .toBe('CARE_PREDECESSOR_EOF');
    expect(snapshot(fileState)).toBe(before);
  });

  test('refuses an empty predecessor missing its required byte buffers', () => {
    const fileState = new Map();
    fileState.set(CARE_KEY, { root: 'N', path: CARE_REL, version: '1', rawSize: '0' });
    const body = buf('b\n');
    const pub = careEnvelope({
      sequence: '2',
      parentDigest: ZERO,
      sourceRange: { from: '0', to: '2', completedLfOffset: '2', supersedesEof: null },
      projectedOperation: { kind: CARE_APPEND_OPERATION, supersedesEof: null, completeBytes: b64(body), eofBytes: '', eofHash: null },
      projectedBytes: b64(body),
      hash: sha256Hex(body)
    });
    const before = snapshot(fileState);
    expect(codeOf(() => convertNativeFilePubToLegacy(pub, fileState, SEAL, '2', ZERO)))
      .toBe('CARE_PREDECESSOR_STATE');
    expect(snapshot(fileState)).toBe(before);
  });

  test('refuses a predecessor whose root or path does not match its key', () => {
    const chain = careChain();
    const stored = chain.fileState.get(CARE_KEY);
    for (const tampered of [{ ...stored, root: 'T' }, { ...stored, path: `${TID}/care/other.jsonl` }]) {
      chain.fileState.set(CARE_KEY, tampered);
      const before = snapshot(chain.fileState);
      expect(codeOf(() => convertNativeFilePubToLegacy(
        chain.pub, chain.fileState, SEAL, '2', chain.seedConv.legacyRow.digest
      ))).toBe('CARE_PREDECESSOR_STATE');
      expect(snapshot(chain.fileState)).toBe(before);
    }
  });
});

describe('BW-C20 care wire regression: care seed declaration strictness', () => {
  function seedRefusal(projection, bytes, code) {
    const fileState = new Map();
    const before = snapshot(fileState);
    expect(codeOf(() => convertSeedFileToLegacy(
      { root: 'N', path: CARE_REL, category: 'care', bytes, projection },
      SEAL, '1', ZERO, fileState
    ))).toBe(code);
    expect(snapshot(fileState)).toBe(before);
  }

  test('refuses a supplied raw size that disagrees with the retained bytes', () => {
    seedRefusal(
      { completeBytes: 'Ygo=', eofBytes: '', completedLfOffset: '2', eofHash: null, to: '999' },
      buf('b\n'), 'CARE_SEED_RAW_SIZE'
    );
  });

  test('refuses a supplied false EOF hash instead of silently recomputing it', () => {
    seedRefusal(
      { completeBytes: 'Ygo=', eofBytes: '', completedLfOffset: '2', eofHash: false, to: '2' },
      buf('b\n'), 'CARE_SEED_EOF_HASH'
    );
  });

  test.each(['projection', 'state', 'seed'])('refuses a null %s EOF hash when the tail is nonempty', location => {
    const bytes = buf('a\ntail');
    const projection = seedCareProjection({ sourceBuf: bytes });
    const seed = { root: 'N', path: CARE_REL, category: 'care', bytes, projection };
    if (location === 'projection') projection.eofHash = null;
    if (location === 'state') projection.state.lastEofFragmentHash = null;
    if (location === 'seed') seed.eofHash = null;
    const fileState = new Map();
    const before = snapshot(fileState);
    expect(codeOf(() => convertSeedFileToLegacy(seed, SEAL, '1', ZERO, fileState)))
      .toBe('CARE_SEED_EOF_HASH');
    expect(snapshot(fileState)).toBe(before);
  });

  test('refuses a non-canonical completed LF offset string without Number coercion', () => {
    seedRefusal(
      { completeBytes: 'Ygo=', eofBytes: '', completedLfOffset: '02', to: '2' },
      buf('b\n'), 'CARE_SEED_OFFSET'
    );
  });

  test('refuses a supplied start offset or predecessor on a care seed', () => {
    seedRefusal(
      { completeBytes: 'Ygo=', eofBytes: '', completedLfOffset: '2', to: '2', from: '1' },
      buf('b\n'), 'CARE_SEED_PREDECESSOR'
    );
    seedRefusal(
      { completeBytes: 'Ygo=', eofBytes: '', completedLfOffset: '2', to: '2', supersedesEof: 'a'.repeat(64) },
      buf('b\n'), 'CARE_SEED_PREDECESSOR'
    );
  });

  test('refuses a non-canonical seed fragment encoding', () => {
    seedRefusal(
      { completeBytes: 'Ygp=', eofBytes: '', completedLfOffset: '2', to: '2' },
      buf('b\n'), 'CARE_SEED_FRAGMENT'
    );
  });
});

describe('BW-C20 care wire regression: canonical care fragment encoding', () => {
  // "Ygp=" and "Ygo=" both decode to "b\n"; only the latter is canonical.
  function bodyEnvelope(overrides) {
    const body = buf('b\n');
    return careEnvelope({
      sourceRange: { from: '0', to: '2', completedLfOffset: '2', supersedesEof: null },
      projectedOperation: {
        kind: CARE_APPEND_OPERATION, supersedesEof: null, completeBytes: b64(body), eofBytes: '', eofHash: null
      },
      projectedBytes: b64(body),
      hash: sha256Hex(body),
      ...overrides
    });
  }

  test('rejects a completed fragment with unused padding bits through every validator', () => {
    const pub = bodyEnvelope({ projectedOperation: {
      kind: CARE_APPEND_OPERATION, supersedesEof: null, completeBytes: 'Ygp=', eofBytes: '', eofHash: null
    } });
    expect(codeOf(() => validatePublication(pub))).toBe(INTEGRITY);
    expect(codeOf(() => validateNativeFilePub(pub, pub.sequence, pub.parentDigest))).toBe(INTEGRITY);
    const fileState = new Map();
    const before = snapshot(fileState);
    expect(codeOf(() => convertNativeFilePubToLegacy(pub, fileState, SEAL, '1', ZERO))).toBe(INTEGRITY);
    expect(snapshot(fileState)).toBe(before);
  });

  test('rejects projected bytes with unused padding bits', () => {
    const pub = bodyEnvelope({ projectedBytes: 'Ygp=' });
    expect(codeOf(() => validatePublication(pub))).toBe(INTEGRITY);
    expect(codeOf(() => validateNativeFilePub(pub, pub.sequence, pub.parentDigest))).toBe(INTEGRITY);
  });

  test('rejects a whitespace-mutated care fragment encoding', () => {
    const pub = bodyEnvelope({ projectedOperation: {
      kind: CARE_APPEND_OPERATION, supersedesEof: null, completeBytes: 'Ygo =', eofBytes: '', eofHash: null
    } });
    expect(codeOf(() => validatePublication(pub))).toBe(INTEGRITY);
    expect(codeOf(() => validateNativeFilePub(pub, pub.sequence, pub.parentDigest))).toBe(INTEGRITY);
  });

  test('rejects a non-canonical care seed fragment encoding', () => {
    const fileState = new Map();
    const before = snapshot(fileState);
    expect(codeOf(() => convertSeedFileToLegacy(
      { root: 'N', path: CARE_REL, category: 'care', bytes: buf('b\n'),
        projection: { completeBytes: 'Ygp=', eofBytes: '', completedLfOffset: '2', to: '2' } },
      SEAL, '1', ZERO, fileState
    ))).toBe('CARE_SEED_FRAGMENT');
    expect(snapshot(fileState)).toBe(before);
  });
});

describe('BW-C20 care wire regression: creation metadata refusal', () => {
  test('rejects seed/creation metadata on a care append before any effect, even when false', () => {
    for (const extra of [{ seed: true }, { seed: false }, { creation: true }, { creation: false }]) {
      const chain = careChain();
      const pub = withDigest({ ...chain.pub, ...extra });
      expect(codeOf(() => validatePublication(pub))).toBe(INTEGRITY);
      expect(codeOf(() => validateNativeFilePub(pub, pub.sequence, pub.parentDigest))).toBe(INTEGRITY);
      const before = snapshot(chain.fileState);
      expect(codeOf(() => convertNativeFilePubToLegacy(
        pub, chain.fileState, SEAL, '2', chain.seedConv.legacyRow.digest
      ))).toBe(INTEGRITY);
      expect(snapshot(chain.fileState)).toBe(before);
    }
  });

  test('preserves a genuine care seed legacy row and folds it byte-exactly', () => {
    const chain = careChain();
    expect(chain.seedConv.legacyRow.seed).toBe(true);
    const artifacts = artifactDictionary([chain.seedConv.payloadBuffers]);
    const folded = foldFiles({ artifacts, publications: [chain.seedConv.legacyRow] });
    expect(folded.get(CARE_KEY).bytes.equals(chain.raw)).toBe(true);
    expect(folded.get(CARE_KEY).rawSize).toBe(String(chain.raw.length));
  });
});
