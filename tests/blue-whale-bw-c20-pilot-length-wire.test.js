'use strict';

const crypto = require('crypto');
const lengthPolicy = require('../tools/blue-whale/bw-c20-durable-admission/pilot-length-policy');
const lengthWire = require('../tools/blue-whale/bw-c20-durable-admission/pilot-length-wire');
const { convertCareAppendNative } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-care-wire');

const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const TID = 'terrarium-7';
const LENGTH_PATH = `${TID}/care/resident-lengths.jsonl`;
const WEIGHT_PATH = `${TID}/care/resident-weights.jsonl`;
const sealSha256 = 'a'.repeat(64);
const key = `N:${LENGTH_PATH}`;

function priorState({ complete = 'length,series,value,unit,date\n', eof = 'old-tail', path = LENGTH_PATH } = {}) {
  const completeBytes = Buffer.from(complete);
  const eofBytes = Buffer.from(eof);
  const bytes = Buffer.concat([completeBytes, eofBytes]);
  return {
    root: 'N', path, version: 1,
    completeBytes, eofHash: eofBytes.length ? hash(eofBytes) : null,
    rawSize: String(bytes.length), bytes, media: null
  };
}

function publicationFor(prior, { complete = 'old-tail\nlength,svl,12.5,mm,2026-10-11\n', eof = 'pending' } = {}) {
  const completeBytes = Buffer.from(complete);
  const eofBytes = Buffer.from(eof);
  const projectedBytes = Buffer.concat([completeBytes, eofBytes]);
  const finalSize = prior.completeBytes.length + projectedBytes.length;
  const sourceRange = {
    from: prior.rawSize,
    to: String(finalSize),
    completedLfOffset: String(prior.completeBytes.length + completeBytes.length),
    supersedesEof: prior.eofHash
  };
  return {
    version: lengthPolicy.LENGTH_APPEND_VERSION,
    sequence: '1',
    parentDigest: '0'.repeat(64),
    transactionId: 'length-op-0001',
    kind: lengthPolicy.LENGTH_APPEND_KIND,
    root: 'N',
    path: prior.path,
    relativePath: prior.path,
    sourceIncarnation: 'inc-n-length-1',
    sourceRange,
    projectedOperation: {
      kind: lengthPolicy.LENGTH_APPEND_OPERATION,
      supersedesEof: prior.eofHash,
      completeBytes: completeBytes.toString('base64'),
      eofBytes: eofBytes.toString('base64'),
      eofHash: eofBytes.length ? hash(eofBytes) : null
    },
    requestDigest: 'b'.repeat(64),
    projectedBytes: projectedBytes.toString('base64'),
    hash: hash(projectedBytes),
    postimage: null,
    tombstone: false,
    timestamp: '2026-10-11T18:00:00.000Z',
    digest: 'c'.repeat(64)
  };
}

function clonePublication(pub) {
  return JSON.parse(JSON.stringify(pub));
}

function expectLengthRefusal(publication, code) {
  expect(() => lengthPolicy.validateLengthAppendPublication(publication))
    .toThrow(expect.objectContaining({ code }));
}

describe('BW-C20 pure length append policy and wire', () => {
  test('exports a separately typed, exact length-only policy without widening weight policy', () => {
    expect(lengthPolicy.LENGTH_APPEND_KIND).toBe('care_length_append');
    expect(lengthPolicy.LENGTH_APPEND_OPERATION).toBe('append-eof-patch');
    expect(lengthPolicy.LENGTH_APPEND_VERSION).toBe(1);
    expect(lengthPolicy.LENGTH_WORKFLOWS).toEqual(['length_record']);
    expect(Object.isFrozen(lengthPolicy.LENGTH_WORKFLOWS)).toBe(true);
    expect(lengthPolicy.isLengthFilePath(LENGTH_PATH)).toBe(true);
    expect(lengthPolicy.isLengthFilePath(WEIGHT_PATH)).toBe(false);
    expect(lengthPolicy.isLengthFilePath(`${TID}/care/resident-lengths.jsonl/extra`)).toBe(false);
    expect(require('../tools/blue-whale/bw-c20-durable-admission/pilot-care-policy').isCareFilePath(WEIGHT_PATH)).toBe(true);
    expect(require('../tools/blue-whale/bw-c20-durable-admission/pilot-care-policy').isCareFilePath(LENGTH_PATH)).toBe(false);
  });

  test('strict validator and converter preserve prior complete bytes and superseded EOF exactly', () => {
    const prior = priorState();
    const pub = publicationFor(prior);
    expect(lengthWire.validateLengthAppendPublication(pub)).toBe(true);
    const fileState = new Map([[key, prior]]);
    const result = lengthWire.convertLengthAppendNative(
      pub, fileState, sealSha256, key, LENGTH_PATH, prior, 2
    );

    const expectedBytes = Buffer.concat([
      prior.completeBytes,
      Buffer.from('old-tail\nlength,svl,12.5,mm,2026-10-11\n'),
      Buffer.from('pending')
    ]);
    expect(fileState.get(key).bytes.equals(expectedBytes)).toBe(true);
    expect(fileState.get(key).completeBytes.equals(Buffer.from(
      'length,series,value,unit,date\nold-tail\nlength,svl,12.5,mm,2026-10-11\n'
    ))).toBe(true);
    expect(fileState.get(key).eofHash).toBe(hash(Buffer.from('pending')));
    expect(fileState.get(key).rawSize).toBe(String(expectedBytes.length));
    expect(result).toMatchObject({ operation: 'append', category: 'care', media: null });
    expect(result.range).toEqual(pub.sourceRange);
    expect(result.payloads.map(payload => payload.role)).toEqual(['complete', 'eof']);
    expect(result.payloadBuffers.map(payload => payload.bytes.toString())).toEqual([
      'old-tail\nlength,svl,12.5,mm,2026-10-11\n', 'pending'
    ]);
    expect(result.payloads.every(payload => payload.path.startsWith(`file-payloads/${sealSha256}/`))).toBe(true);
  });

  test('length seed and append fold through the existing raw care category with exact prefix bytes', () => {
    const { foldFiles } = require('../tools/blue-whale/bw-c20-durable-admission/core-file-fold');
    const { convertSeedFileToLegacy } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-control-wire');
    const seedBytes = Buffer.from('length,series,value,unit,date\nprior,svl,11,mm,2026-10-10\nold-tail');
    const artifactsByPath = new Map();
    const artifacts = { get: (_namespace, artifactPath) => artifactsByPath.get(artifactPath) };
    const seedState = new Map();
    const seedConversion = convertSeedFileToLegacy({
      root: 'N', path: LENGTH_PATH, category: 'care', bytes: seedBytes
    }, sealSha256, '1', '0'.repeat(64), seedState);
    for (const payload of seedConversion.payloadBuffers) artifactsByPath.set(payload.path, payload.bytes);
    const seedPublication = seedConversion.legacyRow;
    const seedFold = foldFiles({ artifacts, publications: [seedPublication] });
    const prior = seedFold.get(key);
    expect(prior.bytes.equals(seedBytes)).toBe(true);

    const nativePublication = publicationFor(prior, {
      complete: 'old-tail\nnext,svl,12.5,mm,2026-10-11\n', eof: 'unfinished'
    });
    const state = new Map([[key, prior]]);
    const converted = lengthWire.convertLengthAppendNative(
      nativePublication, state, sealSha256, key, LENGTH_PATH, prior, '2'
    );
    expect(converted.category).toBe('care');
    for (const payload of converted.payloadBuffers) artifactsByPath.set(payload.path, payload.bytes);
    const appendPublication = {
      operation: converted.operation,
      operationId: nativePublication.transactionId,
      root: nativePublication.root,
      path: nativePublication.path,
      beforeVersion: prior.version,
      afterVersion: '2',
      category: converted.category,
      range: converted.range,
      payloads: converted.payloads
    };
    const folded = foldFiles({ artifacts, publications: [seedPublication, appendPublication] });
    const expected = Buffer.concat([
      seedBytes,
      Buffer.from('\nnext,svl,12.5,mm,2026-10-11\nunfinished')
    ]);
    expect(folded.get(key).bytes.equals(expected)).toBe(true);
    expect(folded.get(key).bytes.subarray(0, seedBytes.length).equals(seedBytes)).toBe(true);
    expect(folded.get(key).eofHash).toBe(hash(Buffer.from('unfinished')));
  });

  test('empty EOF has an explicit null hash and produces only a complete payload', () => {
    const prior = priorState({ complete: 'row\n', eof: '' });
    const pub = publicationFor(prior, { complete: 'next-row\n', eof: '' });
    expect(pub.projectedOperation.eofHash).toBeNull();
    const state = new Map([[key, prior]]);
    const result = lengthWire.convertLengthAppendNative(pub, state, sealSha256, key, LENGTH_PATH, prior, 3);
    expect(result.payloads.map(payload => payload.role)).toEqual(['complete']);
    expect(state.get(key).bytes.toString()).toBe('row\nnext-row\n');
    expect(state.get(key).eofHash).toBeNull();
  });

  test.each([
    ['missing publication version', pub => { delete pub.version; }, 'LENGTH_APPEND_SCOPE'],
    ['wrong publication kind', pub => { pub.kind = 'care_append'; }, 'LENGTH_APPEND_SCOPE'],
    ['weight ledger path', pub => { pub.path = WEIGHT_PATH; pub.relativePath = WEIGHT_PATH; }, 'LENGTH_APPEND_SCOPE'],
    ['path relabel', pub => { pub.relativePath = `${TID}/care/other.jsonl`; }, 'LENGTH_APPEND_SCOPE'],
    ['wrong root', pub => { pub.root = 'R'; }, 'LENGTH_APPEND_SCOPE'],
    ['tombstone', pub => { pub.tombstone = true; }, 'LENGTH_APPEND_SCOPE'],
    ['postimage', pub => { pub.postimage = {}; }, 'LENGTH_APPEND_SCOPE'],
    ['seed field', pub => { pub.seed = null; }, 'LENGTH_APPEND_SCOPE'],
    ['creation field', pub => { pub.creation = null; }, 'LENGTH_APPEND_SCOPE'],
    ['birth field', pub => { pub.birth = false; }, 'LENGTH_APPEND_SCOPE'],
    ['birth commitment field', pub => { pub.birthCommitment = null; }, 'LENGTH_APPEND_SCOPE']
  ])('rejects %s without accepting the length facade', (_label, mutate, code) => {
    const pub = clonePublication(publicationFor(priorState()));
    mutate(pub);
    expectLengthRefusal(pub, code);
  });

  test.each([
    ['operation version field', pub => { pub.projectedOperation.version = 1; }, 'LENGTH_APPEND_OPERATION'],
    ['operation kind', pub => { pub.projectedOperation.kind = 'care-append'; }, 'LENGTH_APPEND_OPERATION'],
    ['unexpected operation key', pub => { pub.projectedOperation.unused = true; }, 'LENGTH_APPEND_OPERATION'],
    ['missing exact operation field', pub => { delete pub.projectedOperation.eofHash; }, 'LENGTH_APPEND_OPERATION'],
    ['range extra key', pub => { pub.sourceRange.allocation = 'invented'; }, 'LENGTH_APPEND_RANGE'],
    ['noncanonical from offset', pub => { pub.sourceRange.from = '01'; }, 'LENGTH_APPEND_RANGE'],
    ['noncanonical to offset', pub => { pub.sourceRange.to = '+2'; }, 'LENGTH_APPEND_RANGE'],
    ['unsafe numeric offset', pub => { pub.sourceRange.to = '9007199254740992'; }, 'LENGTH_APPEND_RANGE'],
    ['reversed range', pub => { pub.sourceRange.to = pub.sourceRange.from; }, 'LENGTH_APPEND_RANGE'],
    ['LF offset past end', pub => { pub.sourceRange.completedLfOffset = '999'; }, 'LENGTH_APPEND_RANGE'],
    ['invalid EOF supersession', pub => { pub.sourceRange.supersedesEof = 'not-a-hash'; }, 'LENGTH_APPEND_RANGE'],
    ['projected operation supersession disagreement', pub => { pub.projectedOperation.supersedesEof = null; }, 'LENGTH_APPEND_OPERATION']
  ])('rejects %s', (_label, mutate, code) => {
    const pub = clonePublication(publicationFor(priorState()));
    mutate(pub);
    expectLengthRefusal(pub, code);
  });

  test.each([
    ['noncanonical complete base64 padding bits', pub => { pub.projectedOperation.completeBytes = 'YR=='; }, 'LENGTH_APPEND_BASE64'],
    ['noncanonical EOF base64 padding bits', pub => { pub.projectedOperation.eofBytes = 'YR=='; }, 'LENGTH_APPEND_BASE64'],
    ['complete fragment without LF', pub => { pub.projectedOperation.completeBytes = Buffer.from('tail').toString('base64'); }, 'LENGTH_APPEND_BYTES'],
    ['EOF fragment containing LF', pub => { pub.projectedOperation.eofBytes = Buffer.from('bad\n').toString('base64'); }, 'LENGTH_APPEND_BYTES'],
    ['non-null EOF hash for empty EOF', pub => { pub.projectedOperation.eofBytes = ''; pub.projectedOperation.eofHash = hash(Buffer.alloc(0)); }, 'LENGTH_APPEND_BYTES'],
    ['bad EOF hash', pub => { pub.projectedOperation.eofHash = 'd'.repeat(64); }, 'LENGTH_APPEND_BYTES'],
    ['projected fragment mismatch', pub => { pub.projectedBytes = Buffer.from('else').toString('base64'); }, 'LENGTH_APPEND_BYTES'],
    ['retained byte hash mismatch', pub => { pub.hash = 'e'.repeat(64); }, 'LENGTH_APPEND_BYTES']
  ])('rejects %s', (_label, mutate, code) => {
    const pub = clonePublication(publicationFor(priorState()));
    mutate(pub);
    expectLengthRefusal(pub, code);
  });

  test.each([
    ['invalid sequence', pub => { pub.sequence = '0'; }],
    ['invalid operation id', pub => { pub.transactionId = 'contains space'; }],
    ['invalid request digest', pub => { pub.requestDigest = 'bad'; }],
    ['invalid parent digest', pub => { pub.parentDigest = 'bad'; }],
    ['invalid record digest', pub => { pub.digest = 'bad'; }],
    ['missing source incarnation', pub => { pub.sourceIncarnation = ''; }]
  ])('rejects common-envelope %s', (_label, mutate) => {
    const pub = clonePublication(publicationFor(priorState()));
    mutate(pub);
    expectLengthRefusal(pub, 'LENGTH_APPEND_ENVELOPE');
  });

  test.each(['requestDigest', 'parentDigest', 'digest', 'hash'])(
    'common hash %s must be a primitive string (array/object coercion is rejected)', field => {
      const arrayHash = clonePublication(publicationFor(priorState()));
      arrayHash[field] = Array.from('d'.repeat(64));
      expectLengthRefusal(arrayHash, 'LENGTH_APPEND_ENVELOPE');

      const objectHash = clonePublication(publicationFor(priorState()));
      objectHash[field] = { toString: () => 'd'.repeat(64) };
      expectLengthRefusal(objectHash, 'LENGTH_APPEND_ENVELOPE');
    }
  );

  test('optional predecessor and EOF digests accept only literal null or primitive hash strings', () => {
    const prior = priorState();
    for (const forged of [Array.from('d'.repeat(64)), { toString: () => 'd'.repeat(64) }]) {
      const rangeHash = clonePublication(publicationFor(prior));
      rangeHash.sourceRange.supersedesEof = forged;
      rangeHash.projectedOperation.supersedesEof = forged;
      expectLengthRefusal(rangeHash, 'LENGTH_APPEND_RANGE');

      const operationHash = clonePublication(publicationFor(prior));
      operationHash.projectedOperation.eofHash = forged;
      expectLengthRefusal(operationHash, 'LENGTH_APPEND_OPERATION');
    }
  });

  test('length conversion enforces the exact predecessor, source range, and EOF provenance', () => {
    const prior = priorState();
    const pub = publicationFor(prior);
    const fileState = new Map([[key, prior]]);
    const wrongPathPrior = { ...prior, path: WEIGHT_PATH };
    expect(() => lengthWire.convertLengthAppendNative(pub, fileState, sealSha256, key, LENGTH_PATH, wrongPathPrior, 2))
      .toThrow(expect.objectContaining({ code: 'LENGTH_APPEND_IDENTITY' }));
    const wrongSizePrior = { ...prior, rawSize: '1' };
    expect(() => lengthWire.convertLengthAppendNative(pub, fileState, sealSha256, key, LENGTH_PATH, wrongSizePrior, 2))
      .toThrow(expect.objectContaining({ code: 'LENGTH_PREDECESSOR_STATE' }));
    const wrongPrefixPrior = { ...prior, completeBytes: Buffer.from('not-the-prefix\n') };
    expect(() => lengthWire.convertLengthAppendNative(pub, fileState, sealSha256, key, LENGTH_PATH, wrongPrefixPrior, 2))
      .toThrow(expect.objectContaining({ code: 'LENGTH_PREDECESSOR_STATE' }));
    const twoLinePrior = priorState({ complete: 'row-one\nrow-two\n', eof: 'tail' });
    const wrongLastLfPrior = { ...twoLinePrior, completeBytes: Buffer.from('row-one\n') };
    expect(() => lengthWire.convertLengthAppendNative(
      publicationFor(twoLinePrior), fileState, sealSha256, key, LENGTH_PATH, wrongLastLfPrior, 2
    )).toThrow(expect.objectContaining({ code: 'LENGTH_PREDECESSOR_STATE' }));
    const wrongFrom = clonePublication(pub);
    wrongFrom.sourceRange.from = '0';
    expect(() => lengthWire.convertLengthAppendNative(wrongFrom, fileState, sealSha256, key, LENGTH_PATH, prior, 2))
      .toThrow(expect.objectContaining({ code: 'LENGTH_RANGE_PREDECESSOR_MISMATCH' }));

    const wrongSupersession = clonePublication(pub);
    wrongSupersession.sourceRange.supersedesEof = null;
    wrongSupersession.projectedOperation.supersedesEof = null;
    expect(() => lengthWire.convertLengthAppendNative(wrongSupersession, fileState, sealSha256, key, LENGTH_PATH, prior, 2))
      .toThrow(expect.objectContaining({ code: 'LENGTH_EOF_MISMATCH' }));

    const noCarriedEof = publicationFor(prior, { complete: 'unrelated\n', eof: '' });
    expect(() => lengthWire.convertLengthAppendNative(noCarriedEof, fileState, sealSha256, key, LENGTH_PATH, prior, 2))
      .toThrow(expect.objectContaining({ code: 'LENGTH_EOF_PROVENANCE' }));
    expect(fileState.get(key)).toBe(prior);
  });

  test('conversion refuses cross-terrarium publication, normalized path, key, and predecessor relabels without mutation', () => {
    const pathA = `${TID}/care/resident-lengths.jsonl`;
    const pathB = 'pond_8/care/resident-lengths.jsonl';
    const priorA = priorState({ path: pathA });
    const priorB = priorState({ path: pathB });
    const pubA = publicationFor(priorA);
    const pubB = publicationFor(priorB);
    const mapA = new Map([[`N:${pathA}`, priorA]]);
    const mapB = new Map([[`N:${pathB}`, priorB]]);
    const priorABytes = Buffer.from(priorA.bytes);
    const priorBBytes = Buffer.from(priorB.bytes);

    expect(() => lengthWire.convertLengthAppendNative(
      pubA, mapA, sealSha256, `N:${pathB}`, pathB, priorA, 2
    )).toThrow(expect.objectContaining({ code: 'LENGTH_APPEND_IDENTITY' }));
    expect(() => lengthWire.convertLengthAppendNative(
      pubB, mapB, sealSha256, `N:${pathA}`, pathB, priorB, 2
    )).toThrow(expect.objectContaining({ code: 'LENGTH_APPEND_IDENTITY' }));
    const relabeledPrior = { ...priorB, path: pathA };
    expect(() => lengthWire.convertLengthAppendNative(
      pubB, mapB, sealSha256, `N:${pathB}`, pathB, relabeledPrior, 2
    )).toThrow(expect.objectContaining({ code: 'LENGTH_APPEND_IDENTITY' }));

    expect(mapA.get(`N:${pathA}`)).toBe(priorA);
    expect(mapB.get(`N:${pathB}`)).toBe(priorB);
    expect(priorA.bytes.equals(priorABytes)).toBe(true);
    expect(priorB.bytes.equals(priorBBytes)).toBe(true);
  });

  test('length and weight publication facades reject each other’s kind and path', () => {
    const prior = priorState();
    const lengthPub = publicationFor(prior);
    const weightState = new Map([[`N:${WEIGHT_PATH}`, { ...prior, path: WEIGHT_PATH }]]);
    expect(() => convertCareAppendNative(
      lengthPub, weightState, sealSha256, `N:${WEIGHT_PATH}`, WEIGHT_PATH,
      weightState.get(`N:${WEIGHT_PATH}`), 2
    )).toThrow();

    const weightPub = { ...clonePublication(lengthPub), kind: 'care_append', version: undefined, path: WEIGHT_PATH, relativePath: WEIGHT_PATH };
    const lengthState = new Map([[key, prior]]);
    expect(() => lengthWire.convertLengthAppendNative(weightPub, lengthState, sealSha256, key, LENGTH_PATH, prior, 2))
      .toThrow(expect.objectContaining({ code: 'LENGTH_APPEND_SCOPE' }));
  });

  test('facade rejects a length publication with an independently wrong path before changing state', () => {
    const prior = priorState();
    const state = new Map([[key, prior]]);
    const pub = clonePublication(publicationFor(prior));
    pub.path = WEIGHT_PATH;
    pub.relativePath = WEIGHT_PATH;
    expect(() => lengthWire.convertLengthAppendNative(pub, state, sealSha256, key, LENGTH_PATH, prior, 2))
      .toThrow(expect.objectContaining({ code: 'LENGTH_APPEND_SCOPE' }));
    expect(state.get(key)).toBe(prior);
  });
});
