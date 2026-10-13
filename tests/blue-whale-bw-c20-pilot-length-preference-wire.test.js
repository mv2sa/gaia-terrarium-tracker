'use strict';

const crypto = require('crypto');
const policy = require('../tools/blue-whale/bw-c20-durable-admission/pilot-length-preference-policy');
const wire = require('../tools/blue-whale/bw-c20-durable-admission/pilot-length-preference-wire');
const { convertLengthAppendNative } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-length-wire');
const { validatePublication } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-records');

const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const TID = 'terrarium_7-A';
const PATH = `${TID}/care/resident-length-preferences.json`;
const KEY = `N:${PATH}`;
const SEAL = 'a'.repeat(64);
const OP_ID = '123e4567-e89b-42d3-a456-426614174000';
const EPOCH = 'e'.repeat(64);

function request(overrides = {}) {
  return {
    workflow: 'length_preference',
    operationId: OP_ID,
    terrariumId: TID,
    residentId: 'resident-1',
    body: { context_epoch: EPOCH, unit: 'cm' },
    ...overrides
  };
}

function priorState(doc = { version: 1, residents: { 'resident-1': { unit: 'mm' } } }, preferenceVersion = '1') {
  const bytes = Buffer.from(`${JSON.stringify(doc, null, 2)}\n`, 'utf8');
  return {
    root: 'N', path: PATH, version: 3, preferenceVersion,
    rawSize: String(bytes.length), bytes, media: null
  };
}

function publicationFor(prior, postDoc, overrides = {}) {
  const post = Buffer.isBuffer(postDoc) ? postDoc : Buffer.from(`${JSON.stringify(postDoc, null, 2)}\n`, 'utf8');
  const from = prior.preferenceVersion;
  return {
    version: 1,
    sequence: '7',
    parentDigest: '0'.repeat(64),
    transactionId: OP_ID,
    kind: 'care_preference_replace',
    root: 'N',
    path: PATH,
    relativePath: PATH,
    sourceIncarnation: 'inc-pref-1',
    sourceRange: null,
    projectedOperation: {
      kind: 'full-version-replace',
      workflow: 'length_preference',
      fromVersion: from,
      toVersion: String(BigInt(from) + 1n),
      preimagePresent: true,
      preimageSize: String(prior.bytes.length),
      preimageHash: hash(prior.bytes),
      postimageSize: String(post.length),
      postimageHash: hash(post)
    },
    requestDigest: 'b'.repeat(64),
    projectedBytes: post.toString('base64'),
    hash: hash(post),
    postimage: null,
    tombstone: false,
    timestamp: '2026-10-12T00:00:00.000Z',
    digest: 'c'.repeat(64),
    ...overrides
  };
}

const POST_DOC = { version: 1, residents: { 'resident-1': { unit: 'cm' } } };

function convert(pub, prior, { state, key = KEY, normalized = PATH, after = '4' } = {}) {
  const fileState = state || new Map([[KEY, prior]]);
  return { fileState, result: wire.convertLengthPreferenceNative(pub, fileState, SEAL, key, normalized, prior, after) };
}

function expectCode(fn, code) {
  expect(fn).toThrow(expect.objectContaining({ code }));
}

describe('BW-C20 length-preference request policy', () => {
  test('exports frozen constants and no authority surface', () => {
    expect(policy.LENGTH_PREFERENCE_KIND).toBe('care_preference_replace');
    expect(policy.LENGTH_PREFERENCE_VERSION).toBe(1);
    expect(policy.LENGTH_PREFERENCE_WORKFLOW).toBe('length_preference');
    expect(policy.LENGTH_PREFERENCE_OPERATION).toBe('full-version-replace');
    expect(policy.LENGTH_PREFERENCE_MAX_BYTES).toBe(1048576);
    expect(policy.LENGTH_PREFERENCE_UNITS).toEqual(['mm', 'cm', 'in']);
    expect(policy.LENGTH_PREFERENCE_REQUEST_FIELDS).toEqual(['workflow', 'operationId', 'terrariumId', 'residentId', 'body']);
    expect(policy.LENGTH_PREFERENCE_BODY_FIELDS).toEqual(['context_epoch', 'unit']);
    expect(policy.LENGTH_PREFERENCE_OPERATION_FIELDS).toHaveLength(9);
    expect(policy.isLengthPreferencePath(PATH)).toBe(true);
    for (const bad of [`${TID}/care/resident-lengths.jsonl`, `${TID}/care/resident-length-preferences.json/x`,
      `a/b/care/resident-length-preferences.json`, `/care/resident-length-preferences.json`, `${TID}/resident-length-preferences.json`, null]) {
      expect(policy.isLengthPreferencePath(bad)).toBe(false);
    }
    expect(Object.keys(policy).some(name => /issuer|descriptor|authority/i.test(name))).toBe(false);
  });

  test('accepts the exact frozen request for each unit and arbitrary terrarium', () => {
    for (const unit of ['mm', 'cm', 'in']) {
      expect(policy.validateLengthPreferenceRequest(request({ body: { context_epoch: EPOCH, unit } }))).toBe(true);
    }
    expect(policy.validateLengthPreferenceRequest(request({ terrariumId: 'Any_new-terrarium9' }))).toBe(true);
  });

  test.each([
    ['wrong workflow', { workflow: 'length_record' }],
    ['missing workflow', { workflow: undefined }],
    ['uppercase uuid', { operationId: OP_ID.toUpperCase() }],
    ['uuid v1', { operationId: '123e4567-e89b-12d3-a456-426614174000' }],
    ['uuid bad variant', { operationId: '123e4567-e89b-42d3-c456-426614174000' }],
    ['non-string id', { operationId: 7 }],
    ['missing terrarium', { terrariumId: undefined }],
    ['empty terrarium', { terrariumId: '' }],
    ['path terrarium', { terrariumId: '../x' }],
    ['slash terrarium', { terrariumId: 'a/b' }],
    ['uppercase resident', { residentId: 'Resident-1' }],
    ['empty resident', { residentId: '' }],
    ['bad unit', { body: { context_epoch: EPOCH, unit: 'ft' } }],
    ['uppercase unit', { body: { context_epoch: EPOCH, unit: 'MM' } }],
    ['short epoch', { body: { context_epoch: 'e'.repeat(63), unit: 'mm' } }],
    ['uppercase epoch', { body: { context_epoch: 'E'.repeat(64), unit: 'mm' } }],
    ['native operation_id in body', { body: { context_epoch: EPOCH, unit: 'mm', operation_id: OP_ID } }],
    ['extra body field', { body: { context_epoch: EPOCH, unit: 'mm', note: 'x' } }],
    ['missing unit', { body: { context_epoch: EPOCH } }],
    ['null body', { body: null }],
    ['array body', { body: [EPOCH, 'mm'] }],
    ['extra request field', { recordId: null }]
  ])('refuses %s', (_name, overrides) => {
    const bad = request(overrides);
    for (const key of Object.keys(bad)) if (bad[key] === undefined) delete bad[key];
    expect(() => policy.validateLengthPreferenceRequest(bad)).toThrow(expect.objectContaining({ code: expect.stringMatching(/^LENGTH_PREFERENCE_REQUEST/) }));
    expect(() => policy.canonicalLengthPreferenceRequestDigest(bad)).toThrow(
      expect.objectContaining({ code: expect.stringMatching(/^LENGTH_PREFERENCE_REQUEST/) })
    );
  });

  test('refuses non-plain request containers', () => {
    for (const bad of [null, undefined, 'x', [], new Proxy(request(), {})]) {
      expect(() => policy.validateLengthPreferenceRequest(bad)).toThrow(expect.objectContaining({ code: 'LENGTH_PREFERENCE_REQUEST' }));
    }
    const withAccessor = request();
    Object.defineProperty(withAccessor, 'residentId', { enumerable: true, get: () => 'resident-1' });
    expect(() => policy.validateLengthPreferenceRequest(withAccessor)).toThrow(expect.objectContaining({ code: 'LENGTH_PREFERENCE_REQUEST' }));
    const withSymbol = request();
    withSymbol[Symbol('x')] = 1;
    expect(() => policy.validateLengthPreferenceRequest(withSymbol)).toThrow(expect.objectContaining({ code: 'LENGTH_PREFERENCE_REQUEST' }));
    expect(() => policy.validateLengthPreferenceRequest(request({ body: new Proxy({ context_epoch: EPOCH, unit: 'mm' }, {}) })))
      .toThrow(expect.objectContaining({ code: 'LENGTH_PREFERENCE_REQUEST_BODY' }));
  });

  test('digest is deterministic, key-order independent and binds every field', () => {
    const base = policy.canonicalLengthPreferenceRequestDigest(request());
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    const reordered = {
      body: { unit: 'cm', context_epoch: EPOCH }, residentId: 'resident-1', terrariumId: TID,
      operationId: OP_ID, workflow: 'length_preference'
    };
    expect(policy.canonicalLengthPreferenceRequestDigest(reordered)).toBe(base);
    const variants = [
      request({ operationId: '123e4567-e89b-42d3-a456-426614174001' }),
      request({ terrariumId: 'other' }),
      request({ residentId: 'resident-2' }),
      request({ body: { context_epoch: 'f'.repeat(64), unit: 'cm' } }),
      request({ body: { context_epoch: EPOCH, unit: 'in' } })
    ];
    const digests = new Set([base, ...variants.map(policy.canonicalLengthPreferenceRequestDigest)]);
    expect(digests.size).toBe(variants.length + 1);
  });
});
describe('BW-C20 length-preference publication policy', () => {
  test('accepts the exact native envelope and preserves native unknown fields', () => {
    const prior = priorState();
    const pub = publicationFor(prior, {
      version: 1, future: { keep: true },
      residents: { 'resident-1': { unit: 'cm', note: 'retained' }, other: { unit: 'in', extra: [1] } }
    });
    const checked = policy.validateLengthPreferencePublication(pub);
    expect(checked.postimageBytes.equals(Buffer.from(pub.projectedBytes, 'base64'))).toBe(true);
    expect(checked.operation).not.toBe(pub.projectedOperation);
    expect(checked.operation).toEqual(pub.projectedOperation);
    expect(Object.isFrozen(checked.operation)).toBe(true);
    expect(Object.isFrozen(checked.publication)).toBe(true);
    expect(checked.publication.projectedOperation).toBe(checked.operation);
    expect(JSON.parse(checked.postimageBytes.toString('utf8')).future).toEqual({ keep: true });
  });

  test('same-byte replacement with a new version is allowed', () => {
    const prior = priorState({ version: 1, residents: { 'resident-1': { unit: 'cm' } } });
    const pub = publicationFor(prior, prior.bytes);
    expect(pub.projectedOperation.preimageHash).toBe(pub.projectedOperation.postimageHash);
    expect(policy.validateLengthPreferencePublication(pub).postimageBytes.equals(prior.bytes)).toBe(true);
    const { fileState, result } = convert(pub, prior);
    expect(fileState.get(KEY).bytes.equals(prior.bytes)).toBe(true);
    expect(fileState.get(KEY).preferenceVersion).toBe('2');
    expect(result.preferenceTransition).toEqual({ fromVersion: '1', toVersion: '2' });
  });

  const pubCases = [
    ['append kind', pub => { pub.kind = 'care_length_append'; }, 'LENGTH_PREFERENCE_SCOPE'],
    ['care append kind', pub => { pub.kind = 'care_append'; }, 'LENGTH_PREFERENCE_SCOPE'],
    ['version 2', pub => { pub.version = 2; }, 'LENGTH_PREFERENCE_SCOPE'],
    ['root R', pub => { pub.root = 'R'; }, 'LENGTH_PREFERENCE_SCOPE'],
    ['append path', pub => { pub.path = pub.relativePath = `${TID}/care/resident-lengths.jsonl`; }, 'LENGTH_PREFERENCE_SCOPE'],
    ['relative path differs', pub => { pub.relativePath = `${TID}x/care/resident-length-preferences.json`; }, 'LENGTH_PREFERENCE_SCOPE'],
    ['tombstone', pub => { pub.tombstone = true; }, 'LENGTH_PREFERENCE_SCOPE'],
    ['postimage object', pub => { pub.postimage = {}; }, 'LENGTH_PREFERENCE_SCOPE'],
    ['source range', pub => { pub.sourceRange = { from: '0', to: '1', completedLfOffset: '0', supersedesEof: null }; }, 'LENGTH_PREFERENCE_SCOPE'],
    ['seed field', pub => { pub.seed = {}; }, 'LENGTH_PREFERENCE_SCOPE'],
    ['creation field', pub => { pub.creation = true; }, 'LENGTH_PREFERENCE_SCOPE'],
    ['birth field', pub => { pub.birth = true; }, 'LENGTH_PREFERENCE_SCOPE'],
    ['delete field', pub => { pub.delete = true; }, 'LENGTH_PREFERENCE_SCOPE'],
    ['append field', pub => { pub.append = 'x'; }, 'LENGTH_PREFERENCE_SCOPE'],
    ['eof field', pub => { pub.eof = 'x'; }, 'LENGTH_PREFERENCE_SCOPE'],
    ['sequence zero', pub => { pub.sequence = '0'; }, 'LENGTH_PREFERENCE_ENVELOPE'],
    ['sequence padded', pub => { pub.sequence = '07'; }, 'LENGTH_PREFERENCE_ENVELOPE'],
    ['sequence number', pub => { pub.sequence = 7; }, 'LENGTH_PREFERENCE_ENVELOPE'],
    ['transaction not uuid', pub => { pub.transactionId = 'op-1'; }, 'LENGTH_PREFERENCE_ENVELOPE'],
    ['request digest uppercase', pub => { pub.requestDigest = 'B'.repeat(64); }, 'LENGTH_PREFERENCE_ENVELOPE'],
    ['parent digest array', pub => { pub.parentDigest = ['0'.repeat(64)]; }, 'LENGTH_PREFERENCE_ENVELOPE'],
    ['digest object', pub => { pub.digest = { toString: () => 'c'.repeat(64) }; }, 'LENGTH_PREFERENCE_ENVELOPE'],
    ['empty incarnation', pub => { pub.sourceIncarnation = ''; }, 'LENGTH_PREFERENCE_ENVELOPE'],
    ['null operation', pub => { pub.projectedOperation = null; }, 'LENGTH_PREFERENCE_OPERATION'],
    ['wrong op kind', pub => { pub.projectedOperation.kind = 'append-eof-patch'; }, 'LENGTH_PREFERENCE_OPERATION'],
    ['wrong workflow', pub => { pub.projectedOperation.workflow = 'length_record'; }, 'LENGTH_PREFERENCE_OPERATION'],
    ['preimage absent', pub => { pub.projectedOperation.preimagePresent = false; }, 'LENGTH_PREFERENCE_OPERATION'],
    ['version not successor', pub => { pub.projectedOperation.toVersion = '3'; }, 'LENGTH_PREFERENCE_OPERATION'],
    ['version zero from', pub => { pub.projectedOperation.fromVersion = '0'; pub.projectedOperation.toVersion = '1'; }, 'LENGTH_PREFERENCE_OPERATION'],
    ['version number', pub => { pub.projectedOperation.fromVersion = 1; }, 'LENGTH_PREFERENCE_OPERATION'],
    ['padded version', pub => { pub.projectedOperation.toVersion = '02'; }, 'LENGTH_PREFERENCE_OPERATION'],
    ['extra op field', pub => { pub.projectedOperation.completeBytes = ''; }, 'LENGTH_PREFERENCE_OPERATION'],
    ['missing op field', pub => { delete pub.projectedOperation.preimageHash; }, 'LENGTH_PREFERENCE_OPERATION'],
    ['preimage size zero', pub => { pub.projectedOperation.preimageSize = '0'; }, 'LENGTH_PREFERENCE_OPERATION'],
    ['preimage size number', pub => { pub.projectedOperation.preimageSize = 10; }, 'LENGTH_PREFERENCE_OPERATION'],
    ['preimage size over cap', pub => { pub.projectedOperation.preimageSize = '1048577'; }, 'LENGTH_PREFERENCE_OPERATION'],
    ['preimage size padded', pub => { pub.projectedOperation.preimageSize = '010'; }, 'LENGTH_PREFERENCE_OPERATION'],
    ['postimage size unsafe', pub => { pub.projectedOperation.postimageSize = '9007199254740993'; }, 'LENGTH_PREFERENCE_OPERATION'],
    ['preimage hash uppercase', pub => { pub.projectedOperation.preimageHash = 'A'.repeat(64); }, 'LENGTH_PREFERENCE_OPERATION'],
    ['postimage hash array', pub => { pub.projectedOperation.postimageHash = [hash(Buffer.from('x'))]; }, 'LENGTH_PREFERENCE_OPERATION'],
    ['postimage size mismatch', pub => { pub.projectedOperation.postimageSize = '999'; }, 'LENGTH_PREFERENCE_BYTES'],
    ['postimage hash mismatch', pub => { pub.projectedOperation.postimageHash = 'd'.repeat(64); }, 'LENGTH_PREFERENCE_BYTES'],
    ['publication hash mismatch', pub => { pub.hash = 'd'.repeat(64); }, 'LENGTH_PREFERENCE_BYTES'],
    ['non-string projected bytes', pub => { pub.projectedBytes = Buffer.from('x'); }, 'LENGTH_PREFERENCE_BASE64'],
    ['null projected bytes', pub => { pub.projectedBytes = null; }, 'LENGTH_PREFERENCE_BASE64'],
    ['whitespace base64', pub => { pub.projectedBytes = `${pub.projectedBytes}\n`; }, 'LENGTH_PREFERENCE_BASE64'],
    ['unpadded base64', pub => { pub.projectedBytes = pub.projectedBytes.replace(/=+$/, ''); }, 'LENGTH_PREFERENCE_BASE64']
  ];

  test.each(pubCases)('refuses %s', (_name, mutate, code) => {
    const prior = priorState();
    const pub = publicationFor(prior, POST_DOC);
    if (_name === 'unpadded base64' && !pub.projectedBytes.endsWith('=')) {
      pub.projectedBytes = `${pub.projectedBytes}A`;
    } else {
      mutate(pub);
    }
    expectCode(() => policy.validateLengthPreferencePublication(pub), code);
  });

  test('refuses padding-bit and noncanonical base64 aliases', () => {
    const prior = priorState();
    const bytes = Buffer.from('a');
    expect(bytes.toString('base64')).toBe('YQ==');
    const pub = publicationFor(prior, POST_DOC);
    pub.projectedBytes = 'YR==';
    expectCode(() => policy.validateLengthPreferencePublication(pub), 'LENGTH_PREFERENCE_BASE64');
  });

  test('refuses empty, oversize and non-native postimages', () => {
    const prior = priorState();
    const emptyPub = publicationFor(prior, Buffer.alloc(0));
    expectCode(() => policy.validateLengthPreferencePublication(emptyPub), 'LENGTH_PREFERENCE_OPERATION');
    const nativeBad = [
      Buffer.from('not json'),
      Buffer.from(JSON.stringify({ version: 2, residents: {} })),
      Buffer.from(JSON.stringify({ version: 1, residents: [] })),
      Buffer.from(JSON.stringify({ version: 1, residents: { r: { unit: 'ft' } } })),
      Buffer.from(JSON.stringify({ version: 1, residents: { r: null } })),
      Buffer.from(JSON.stringify([])),
      Buffer.from([0xc3, 0x28])
    ];
    for (const bytes of nativeBad) {
      expectCode(() => policy.validateLengthPreferencePublication(publicationFor(prior, bytes)), 'LENGTH_PREFERENCE_NATIVE');
    }
    const huge = Buffer.alloc(policy.LENGTH_PREFERENCE_MAX_BYTES + 1, 32);
    const hugePub = publicationFor(prior, huge);
    expectCode(() => policy.validateLengthPreferencePublication(hugePub), 'LENGTH_PREFERENCE_OPERATION');
    hugePub.projectedOperation.postimageSize = String(policy.LENGTH_PREFERENCE_MAX_BYTES);
    expectCode(() => policy.validateLengthPreferencePublication(hugePub), 'LENGTH_PREFERENCE_BYTES');
  });

  test('identity helper requires one exact path, key and predecessor', () => {
    const prior = priorState();
    const pub = publicationFor(prior, POST_DOC);
    expect(policy.validateLengthPreferenceIdentity(pub, KEY, PATH, prior)).toBe(true);
    expectCode(() => policy.validateLengthPreferenceIdentity(pub, `N:${PATH}x`, PATH, prior), 'LENGTH_PREFERENCE_IDENTITY');
    expectCode(() => policy.validateLengthPreferenceIdentity(pub, KEY, PATH, null), 'LENGTH_PREFERENCE_IDENTITY');
    expectCode(() => policy.validateLengthPreferenceIdentity(pub, KEY, PATH, { ...prior, root: 'R' }), 'LENGTH_PREFERENCE_IDENTITY');
    expectCode(() => policy.validateLengthPreferenceIdentity(pub, KEY, PATH, { ...prior, path: 'x/care/resident-length-preferences.json' }), 'LENGTH_PREFERENCE_IDENTITY');
  });
});

describe('BW-C20 length-preference portable full-replace conversion', () => {
  test('converts to one full postimage payload with exact actual bytes and independent hashes', () => {
    const prior = priorState();
    const priorBytes = Buffer.from(prior.bytes);
    const pub = publicationFor(prior, POST_DOC);
    const { fileState, result } = convert(pub, prior);
    const post = Buffer.from(pub.projectedBytes, 'base64');

    expect(result).toEqual({
      operation: 'replace',
      category: 'care_preference',
      payloads: [{ path: `file-payloads/${SEAL}/7-postimage.bin`, size: post.length, sha256: hash(post), role: 'postimage' }],
      payloadBuffers: [{ path: `file-payloads/${SEAL}/7-postimage.bin`, bytes: post, root: 'N' }],
      range: null,
      media: null,
      preferenceTransition: { fromVersion: '1', toVersion: '2' }
    });
    expect(result.payloadBuffers[0].bytes).not.toBe(fileState.get(KEY).bytes);
    expect(result).not.toHaveProperty('nextState');

    const next = fileState.get(KEY);
    expect(next).toEqual({
      root: 'N', path: PATH, version: '4', preferenceVersion: '2',
      rawSize: String(post.length), bytes: post, media: null
    });
    expect(hash(next.bytes)).toBe(pub.projectedOperation.postimageHash);
    expect(prior.bytes.equals(priorBytes)).toBe(true);
    expect(JSON.parse(next.bytes.toString('utf8')).residents['resident-1'].unit).toBe('cm');
  });

  test('chains successor versions exactly +1 and keeps file version separate', () => {
    const first = priorState();
    const { fileState, result } = convert(publicationFor(first, POST_DOC), first, { after: '4' });
    expect(result.preferenceTransition.toVersion).toBe('2');
    const second = fileState.get(KEY);
    const pub2 = publicationFor(second, { version: 1, residents: { 'resident-1': { unit: 'in' } } }, { sequence: '8' });
    wire.convertLengthPreferenceNative(pub2, fileState, SEAL, KEY, PATH, second, 5);
    expect(fileState.get(KEY)).toMatchObject({ version: 5, preferenceVersion: '3' });
    expect(pub2.projectedOperation.fromVersion).toBe('2');
  });

  test('preserves native unknown fields per-root and per-resident verbatim in the postimage', () => {
    const prior = priorState({ version: 1, root_extra: 1, residents: { a: { unit: 'mm', keep: 'a' }, b: { unit: 'in' } } });
    const post = { version: 1, root_extra: 1, residents: { a: { unit: 'cm', keep: 'a' }, b: { unit: 'in', other: [1, 2] } } };
    const { fileState } = convert(publicationFor(prior, post), prior);
    expect(JSON.parse(fileState.get(KEY).bytes.toString('utf8'))).toEqual(post);
  });

  test('refusals leave the state Map, predecessor and payloads untouched', () => {
    const cases = [
      ['bad path', (pub, prior) => ({ pub, prior, normalized: `${TID}/care/resident-lengths.jsonl` }), 'LENGTH_PREFERENCE_IDENTITY'],
      ['bad key', (pub, prior) => ({ pub, prior, key: `N:${TID}/x` }), 'LENGTH_PREFERENCE_IDENTITY'],
      ['null predecessor', pub => ({ pub, prior: null }), 'LENGTH_PREFERENCE_IDENTITY'],
      ['predecessor root R', (pub, prior) => ({ pub, prior: { ...prior, root: 'R' } }), 'LENGTH_PREFERENCE_IDENTITY'],
      ['predecessor path', (pub, prior) => ({ pub, prior: { ...prior, path: 'z/care/resident-length-preferences.json' } }), 'LENGTH_PREFERENCE_IDENTITY'],
      ['stale predecessor object', (pub, prior) => ({ pub, prior: { ...prior } }), 'LENGTH_PREFERENCE_PREDECESSOR_STATE'],
      ['rawSize mismatch', (pub, prior) => { prior.rawSize = '1'; return { pub, prior }; }, 'LENGTH_PREFERENCE_PREDECESSOR_STATE'],
      ['rawSize number', (pub, prior) => { prior.rawSize = prior.bytes.length; return { pub, prior }; }, 'LENGTH_PREFERENCE_PREDECESSOR_STATE'],
      ['bytes not buffer', (pub, prior) => { prior.bytes = prior.bytes.toString('utf8'); return { pub, prior }; }, 'LENGTH_PREFERENCE_PREDECESSOR_STATE'],
      ['predecessor media', (pub, prior) => { prior.media = {}; return { pub, prior }; }, 'LENGTH_PREFERENCE_PREDECESSOR_STATE'],
      ['predecessor version missing', (pub, prior) => { delete prior.preferenceVersion; return { pub, prior }; }, 'LENGTH_PREFERENCE_PREDECESSOR_VERSION'],
      ['predecessor version number', (pub, prior) => { prior.preferenceVersion = 1; return { pub, prior }; }, 'LENGTH_PREFERENCE_PREDECESSOR_VERSION'],
      ['predecessor version differs', (pub, prior) => { prior.preferenceVersion = '2'; return { pub, prior }; }, 'LENGTH_PREFERENCE_PREDECESSOR_VERSION'],
      ['preimage hash differs', (pub, prior) => {
        prior.bytes = Buffer.from(prior.bytes.toString('utf8').replace('mm', 'in')); return { pub, prior };
      }, 'LENGTH_PREFERENCE_PREDECESSOR_HASH'],
      ['preimage size differs', pub => { pub.projectedOperation.preimageSize = '5'; return { pub }; }, 'LENGTH_PREFERENCE_PREDECESSOR_HASH'],
      ['after version zero', (pub) => ({ pub, after: '0' }), 'LENGTH_PREFERENCE_AFTER_VERSION'],
      ['after version padded', (pub) => ({ pub, after: '04' }), 'LENGTH_PREFERENCE_AFTER_VERSION'],
      ['after version float', (pub) => ({ pub, after: 1.5 }), 'LENGTH_PREFERENCE_AFTER_VERSION'],
      ['append publication', (pub, prior) => ({ pub: { ...pub, kind: 'care_length_append' }, prior }), 'LENGTH_PREFERENCE_SCOPE'],
      ['coerced post hash', (pub) => {
        pub.projectedOperation.postimageHash = [pub.projectedOperation.postimageHash]; return { pub };
      }, 'LENGTH_PREFERENCE_OPERATION']
    ];
    for (const [name, build, code] of cases) {
      const prior = priorState();
      const pub = publicationFor(prior, POST_DOC);
      const state = new Map([[KEY, prior]]);
      const args = { pub, prior, state, ...build(pub, prior) };
      const snapshot = Buffer.isBuffer(prior.bytes) ? Buffer.from(prior.bytes) : null;
      expect(() => wire.convertLengthPreferenceNative(
        args.pub, args.state, SEAL, args.key || KEY, args.normalized || PATH, args.prior, args.after === undefined ? '4' : args.after
      )).toThrow(expect.objectContaining({ code }));
      expect([name, state.size]).toEqual([name, 1]);
      expect(state.get(KEY)).toBe(prior);
      if (snapshot) expect(prior.bytes.equals(snapshot)).toBe(true);
    }
  });

  test('refuses a bad seal, a non-Map state and a prior missing from the Map', () => {
    const prior = priorState();
    const pub = publicationFor(prior, POST_DOC);
    expectCode(() => wire.convertLengthPreferenceNative(pub, new Map([[KEY, prior]]), 'A'.repeat(64), KEY, PATH, prior, '4'), 'LENGTH_PREFERENCE_SEAL');
    expectCode(() => wire.convertLengthPreferenceNative(pub, {}, SEAL, KEY, PATH, prior, '4'), 'LENGTH_PREFERENCE_STATE');
    const empty = new Map();
    expectCode(() => wire.convertLengthPreferenceNative(pub, empty, SEAL, KEY, PATH, prior, '4'), 'LENGTH_PREFERENCE_PREDECESSOR_STATE');
    expect(empty.size).toBe(0);
  });

  test('refuses a replayed (already advanced) publication against the new predecessor', () => {
    const prior = priorState();
    const pub = publicationFor(prior, POST_DOC);
    const { fileState } = convert(pub, prior);
    const advanced = fileState.get(KEY);
    expectCode(() => wire.convertLengthPreferenceNative(pub, fileState, SEAL, KEY, PATH, advanced, '5'), 'LENGTH_PREFERENCE_PREDECESSOR_VERSION');
    expect(fileState.get(KEY)).toBe(advanced);
  });

  test('append and preference publications are not interchangeable', () => {
    const prior = priorState();
    const pub = publicationFor(prior, POST_DOC);
    expect(() => validatePublication(pub, { allowLengthAppend: true }))
      .toThrow(expect.objectContaining({ code: 'INTEGRITY_VIOLATION' }));
    expect(() => validatePublication(pub)).toThrow(expect.objectContaining({ code: 'INTEGRITY_VIOLATION' }));
    const appendPath = `${TID}/care/resident-lengths.jsonl`;
    const appendKey = `N:${appendPath}`;
    const state = new Map();
    expect(() => convertLengthAppendNative(pub, state, SEAL, appendKey, appendPath, { root: 'N', path: appendPath }, '2'))
      .toThrow(expect.objectContaining({ code: 'LENGTH_APPEND_SCOPE' }));
    const appendPub = {
      ...pub, kind: 'care_length_append', path: appendPath, relativePath: appendPath,
      sourceRange: { from: '0', to: '1', completedLfOffset: '0', supersedesEof: null }
    };
    expectCode(() => policy.validateLengthPreferencePublication(appendPub), 'LENGTH_PREFERENCE_SCOPE');
    expect(state.size).toBe(0);
  });

  test('wire module exports no authority surface and a pure converter only', () => {
    expect(Object.keys(wire).sort()).toEqual([
      'LENGTH_PREFERENCE_KIND', 'LENGTH_PREFERENCE_OPERATION', 'LENGTH_PREFERENCE_VERSION', 'LENGTH_PREFERENCE_WORKFLOW',
      'canonicalLengthPreferenceRequestDigest', 'convertLengthPreferenceNative', 'isLengthPreferencePath',
      'validateLengthPreferenceIdentity', 'validateLengthPreferencePublication', 'validateLengthPreferenceRequest'
    ]);
  });
});

describe('BW-C20 length-preference outer publication plain-data and snapshot custody', () => {
  const getterPublication = (field, getter, counter) => {
    const prior = priorState();
    const pub = publicationFor(prior, POST_DOC);
    const original = pub[field];
    delete pub[field];
    Object.defineProperty(pub, field, {
      enumerable: true, configurable: true,
      get() { counter.count += 1; return getter(original); }
    });
    return { prior, pub };
  };

  function expectUnchangedRefusal(prior, pub, code) {
    const state = new Map([[KEY, prior]]);
    const before = Buffer.from(prior.bytes);
    const priorCopy = { ...prior };
    expect(() => wire.convertLengthPreferenceNative(pub, state, SEAL, KEY, PATH, prior, '4'))
      .toThrow(expect.objectContaining({ code }));
    expect(state.size).toBe(1);
    expect(state.get(KEY)).toBe(prior);
    expect(prior.bytes.equals(before)).toBe(true);
    expect(prior).toEqual(priorCopy);
  }

  test.each([
    ['projectedBytes', original => original, 'LENGTH_PREFERENCE_SCOPE'],
    ['sequence', () => '7', 'LENGTH_PREFERENCE_SCOPE'],
    ['root', () => 'N', 'LENGTH_PREFERENCE_SCOPE'],
    ['path', original => original, 'LENGTH_PREFERENCE_SCOPE'],
    ['projectedOperation', original => original, 'LENGTH_PREFERENCE_SCOPE']
  ])('own accessor %s is refused before any getter runs', (field, getter) => {
    const counter = { count: 0 };
    const { prior, pub } = getterPublication(field, getter, counter);
    expectUnchangedRefusal(prior, pub, 'LENGTH_PREFERENCE_PUBLICATION');
    expect(counter.count).toBe(0);
    expect(() => policy.validateLengthPreferencePublication(pub)).toThrow(expect.objectContaining({ code: 'LENGTH_PREFERENCE_PUBLICATION' }));
    expect(counter.count).toBe(0);
  });

  test('parent exploit: projectedBytes getter altering the validated toVersion is refused', () => {
    const prior = priorState();
    const pub = publicationFor(prior, POST_DOC);
    const counter = { count: 0 };
    const bytes = pub.projectedBytes;
    delete pub.projectedBytes;
    Object.defineProperty(pub, 'projectedBytes', {
      enumerable: true, configurable: true,
      get() { counter.count += 1; pub.projectedOperation.toVersion = '999'; return bytes; }
    });
    expectUnchangedRefusal(prior, pub, 'LENGTH_PREFERENCE_PUBLICATION');
    expect(counter.count).toBe(0);
    expect(pub.projectedOperation.toVersion).toBe('2');
  });

  test('parent exploit: sequence getter returning a traversal path is refused', () => {
    const prior = priorState();
    const pub = publicationFor(prior, POST_DOC);
    const counter = { count: 0 };
    let calls = 0;
    delete pub.sequence;
    Object.defineProperty(pub, 'sequence', {
      enumerable: true, configurable: true,
      get() { counter.count += 1; calls += 1; return calls === 1 ? '7' : '../../escape'; }
    });
    expectUnchangedRefusal(prior, pub, 'LENGTH_PREFERENCE_PUBLICATION');
    expect(counter.count).toBe(0);
  });

  test('parent exploit: root getter flipping N then R is refused', () => {
    const prior = priorState();
    const pub = publicationFor(prior, POST_DOC);
    const counter = { count: 0 };
    delete pub.root;
    Object.defineProperty(pub, 'root', {
      enumerable: true, configurable: true,
      get() { counter.count += 1; return counter.count === 1 ? 'N' : 'R'; }
    });
    expectUnchangedRefusal(prior, pub, 'LENGTH_PREFERENCE_PUBLICATION');
    expect(counter.count).toBe(0);
  });

  test('proxy publications and operations are refused without invoking any trap', () => {
    const prior = priorState();
    const traps = { count: 0 };
    const handler = new Proxy({}, { get() { traps.count += 1; return undefined; } });
    const plain = publicationFor(prior, POST_DOC);
    expectUnchangedRefusal(prior, new Proxy(plain, handler), 'LENGTH_PREFERENCE_PUBLICATION');
    const withProxyOp = publicationFor(prior, POST_DOC);
    withProxyOp.projectedOperation = new Proxy({ ...withProxyOp.projectedOperation }, handler);
    expectUnchangedRefusal(prior, withProxyOp, 'LENGTH_PREFERENCE_OPERATION');
    expect(traps.count).toBe(0);
  });

  test('inherited, non-enumerable, symbol-keyed and nonplain-prototype envelopes are refused', () => {
    const prior = priorState();
    const base = publicationFor(prior, POST_DOC);

    const inherited = Object.create(base);
    expectUnchangedRefusal(prior, inherited, 'LENGTH_PREFERENCE_PUBLICATION');

    const partiallyInherited = Object.create({ kind: base.kind });
    for (const key of Object.keys(base)) if (key !== 'kind') partiallyInherited[key] = base[key];
    expectUnchangedRefusal(prior, partiallyInherited, 'LENGTH_PREFERENCE_PUBLICATION');

    const hidden = { ...base };
    Object.defineProperty(hidden, 'sequence', { value: '7', enumerable: false });
    expectUnchangedRefusal(prior, hidden, 'LENGTH_PREFERENCE_PUBLICATION');

    const symbolic = { ...base, [Symbol('extra')]: 1 };
    expectUnchangedRefusal(prior, symbolic, 'LENGTH_PREFERENCE_PUBLICATION');

    class Envelope {}
    const nonPlain = Object.assign(new Envelope(), base);
    expectUnchangedRefusal(prior, nonPlain, 'LENGTH_PREFERENCE_PUBLICATION');

    for (const bad of [null, undefined, 'x', 7, []]) {
      expect(() => policy.validateLengthPreferencePublication(bad)).toThrow(expect.objectContaining({ code: 'LENGTH_PREFERENCE_PUBLICATION' }));
    }
  });

  test('unsupported or missing top-level fields are refused; the exact set is frozen', () => {
    const prior = priorState();
    const base = publicationFor(prior, POST_DOC);
    expect(Object.keys(base).sort()).toEqual([...policy.LENGTH_PREFERENCE_PUBLICATION_FIELDS].sort());
    for (const extra of ['authority', 'capability', 'resident_sighted', 'birth', 'seed', 'eofBytes']) {
      expectUnchangedRefusal(prior, { ...base, [extra]: 'x' }, 'LENGTH_PREFERENCE_SCOPE');
    }
    for (const field of policy.LENGTH_PREFERENCE_PUBLICATION_FIELDS) {
      const missing = { ...base };
      delete missing[field];
      expectUnchangedRefusal(prior, missing, 'LENGTH_PREFERENCE_ENVELOPE');
    }
    expectUnchangedRefusal(prior, { ...base, timestamp: '' }, 'LENGTH_PREFERENCE_ENVELOPE');
    expectUnchangedRefusal(prior, { ...base, timestamp: 5 }, 'LENGTH_PREFERENCE_ENVELOPE');
  });

  test('a null-prototype publication is accepted as plain data', () => {
    const prior = priorState();
    const pub = Object.assign(Object.create(null), publicationFor(prior, POST_DOC));
    expect(policy.validateLengthPreferencePublication(pub).publication.sequence).toBe('7');
  });

  test('predecessor accessors, proxies and nonplain objects are refused untouched', () => {
    const base = priorState();
    const pub = publicationFor(base, POST_DOC);
    const counter = { count: 0 };
    const accessor = { ...base };
    delete accessor.preferenceVersion;
    Object.defineProperty(accessor, 'preferenceVersion', { enumerable: true, get() { counter.count += 1; return '1'; } });
    for (const prior of [accessor, new Proxy({ ...base }, {})]) {
      const state = new Map([[KEY, prior]]);
      expect(() => wire.convertLengthPreferenceNative(pub, state, SEAL, KEY, PATH, prior, '4'))
        .toThrow(expect.objectContaining({ code: expect.stringMatching(/^LENGTH_PREFERENCE_(IDENTITY|PREDECESSOR_STATE)$/) }));
      expect(state.get(KEY)).toBe(prior);
    }
    expect(counter.count).toBe(0);
  });

  test('returned operation and publication are detached frozen copies unaffected by later caller mutation', () => {
    const prior = priorState();
    const pub = publicationFor(prior, POST_DOC);
    const checked = policy.validateLengthPreferencePublication(pub);
    expect(checked.operation).not.toBe(pub.projectedOperation);
    expect(checked.publication).not.toBe(pub);
    const frozen = { ...checked.operation };
    pub.projectedOperation.toVersion = '999';
    pub.projectedOperation.postimageHash = 'f'.repeat(64);
    pub.sequence = '../../escape';
    pub.root = 'R';
    pub.path = 'elsewhere';
    expect({ ...checked.operation }).toEqual(frozen);
    expect(checked.publication.sequence).toBe('7');
    expect(checked.publication.root).toBe('N');
    expect(checked.publication.path).toBe(PATH);
    expect(() => { checked.operation.toVersion = '999'; }).toThrow(TypeError);
    expect(checked.operation.toVersion).toBe('2');
    const bytes = Buffer.from(checked.postimageBytes);
    expect(checked.postimageBytes).not.toBe(checked.postimageBytes.buffer);
    expect(checked.postimageBytes.equals(bytes)).toBe(true);
    expect(checked.publication.projectedBytes).toBe(Buffer.from(bytes).toString('base64'));
  });

  test('converter output derives only from the validated snapshot and separate buffers', () => {
    const prior = priorState();
    const pub = publicationFor(prior, POST_DOC);
    const { fileState, result } = convert(pub, prior);
    expect(result.payloads[0].path).toBe(`file-payloads/${SEAL}/7-postimage.bin`);
    expect(result.payloadBuffers[0].root).toBe('N');
    expect(result.payloadBuffers[0].bytes).not.toBe(fileState.get(KEY).bytes);
    result.payloadBuffers[0].bytes[0] ^= 0xff;
    expect(fileState.get(KEY).bytes.equals(Buffer.from(pub.projectedBytes, 'base64'))).toBe(true);
    expect(result.preferenceTransition).toEqual({ fromVersion: '1', toVersion: '2' });
    expect(Object.keys(fileState.get(KEY)).sort()).toEqual(['bytes', 'media', 'path', 'preferenceVersion', 'rawSize', 'root', 'version']);
  });

  test('decoded postimage bytes are a fresh copy, never aliasing caller-visible buffers', () => {
    const prior = priorState();
    const pub = publicationFor(prior, POST_DOC);
    const a = policy.validateLengthPreferencePublication(pub).postimageBytes;
    const b = policy.validateLengthPreferencePublication(pub).postimageBytes;
    expect(a).not.toBe(b);
    a[0] = 0;
    expect(b[0]).toBe(123);
  });

  test('request containers still refuse getters and expose no operation_id', () => {
    const counter = { count: 0 };
    const req = request();
    delete req.residentId;
    Object.defineProperty(req, 'residentId', { enumerable: true, get() { counter.count += 1; return 'resident-1'; } });
    expect(() => policy.canonicalLengthPreferenceRequestDigest(req)).toThrow(expect.objectContaining({ code: 'LENGTH_PREFERENCE_REQUEST' }));
    expect(counter.count).toBe(0);
    const body = { context_epoch: EPOCH, unit: 'cm' };
    expect(policy.canonicalLengthPreferenceRequestDigest(request({ body }))).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.keys(body)).toEqual(['context_epoch', 'unit']);
  });
});
