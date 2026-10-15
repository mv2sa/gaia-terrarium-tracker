'use strict';

const crypto = require('crypto');
const policy = require('../tools/blue-whale/bw-c20-durable-admission/pilot-weight-preference-policy');
const wire = require('../tools/blue-whale/bw-c20-durable-admission/pilot-weight-preference-wire');
const lengthPolicy = require('../tools/blue-whale/bw-c20-durable-admission/pilot-length-preference-policy');
const lengthWire = require('../tools/blue-whale/bw-c20-durable-admission/pilot-length-preference-wire');

const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const TID = 'terrarium_beta-4';
const PATH = `${TID}/care/resident-weight-preferences.json`;
const KEY = `N:${PATH}`;
const SEAL = 'a'.repeat(64);
const OP_ID = '123e4567-e89b-42d3-a456-426614174000';
const EPOCH = 'e'.repeat(64);

function request(overrides = {}) {
  return {
    workflow: 'weight_unit_preference',
    operationId: OP_ID,
    terrariumId: TID,
    residentId: 'resident-w1',
    body: { context_epoch: EPOCH, unit: 'g' },
    ...overrides
  };
}

function priorState(doc = { version: 1, residents: { 'resident-w1': { unit: 'g' } } }, preferenceVersion = '1') {
  const bytes = Buffer.from(`${JSON.stringify(doc, null, 2)}\n`, 'utf8');
  return {
    root: 'N',
    path: PATH,
    version: 3,
    preferenceVersion,
    rawSize: String(bytes.length),
    bytes,
    media: null
  };
}

function publicationFor(prior, postDoc, overrides = {}) {
  const post = Buffer.isBuffer(postDoc) ? postDoc : Buffer.from(`${JSON.stringify(postDoc, null, 2)}\n`, 'utf8');
  const from = prior.preferenceVersion;
  return {
    version: 1,
    sequence: '15',
    parentDigest: '0'.repeat(64),
    transactionId: OP_ID,
    kind: 'care_weight_unit_preference_replace',
    root: 'N',
    path: PATH,
    relativePath: PATH,
    sourceIncarnation: 'inc-weight-1',
    sourceRange: null,
    projectedOperation: {
      kind: 'full-version-replace',
      workflow: 'weight_unit_preference',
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
    timestamp: '2026-10-14T12:00:00.000Z',
    digest: 'c'.repeat(64),
    ...overrides
  };
}

function convert(pub, prior, { state, key = KEY, normalized = PATH, after = '4' } = {}) {
  const fileState = state || new Map([[KEY, prior]]);
  return { fileState, result: wire.convertWeightPreferenceNative(pub, fileState, SEAL, key, normalized, prior, after) };
}

function expectCode(fn, code) {
  expect(fn).toThrow(expect.objectContaining({
    code: typeof code === 'string' ? code : expect.stringMatching(code)
  }));
}

describe('BW-C20 weight-unit preference policy and request validation', () => {
  test('exports frozen constants and no authority surface', () => {
    expect(policy.WEIGHT_UNIT_PREFERENCE_KIND).toBe('care_weight_unit_preference_replace');
    expect(policy.WEIGHT_UNIT_PREFERENCE_VERSION).toBe(1);
    expect(policy.WEIGHT_UNIT_PREFERENCE_WORKFLOW).toBe('weight_unit_preference');
    expect(policy.WEIGHT_UNIT_PREFERENCE_OPERATION).toBe('full-version-replace');
    expect(policy.WEIGHT_UNIT_PREFERENCE_MAX_BYTES).toBe(1048576);
    expect(policy.WEIGHT_UNIT_PREFERENCE_UNITS).toEqual(['g', 'kg', 'oz', 'lb']);
    expect(policy.WEIGHT_UNIT_PREFERENCE_REQUEST_FIELDS).toEqual(['workflow', 'operationId', 'terrariumId', 'residentId', 'body']);
    expect(policy.WEIGHT_UNIT_PREFERENCE_BODY_FIELDS).toEqual(['context_epoch', 'unit']);
    expect(policy.WEIGHT_UNIT_PREFERENCE_OPERATION_FIELDS).toHaveLength(9);
    expect(policy.isWeightPreferencePath(PATH)).toBe(true);

    for (const bad of [
      `${TID}/care/resident-weights.jsonl`,
      `${TID}/care/resident-length-preferences.json`,
      `${TID}/care/resident-weight-preferences.json/x`,
      `/care/resident-weight-preferences.json`,
      `${TID}/resident-weight-preferences.json`,
      null
    ]) {
      expect(policy.isWeightPreferencePath(bad)).toBe(false);
    }
    expect(Object.keys(policy).some(name => /issuer|descriptor|authority/i.test(name))).toBe(false);
  });

  test('accepts the exact frozen request for each of the 4 valid units', () => {
    for (const unit of ['g', 'kg', 'oz', 'lb']) {
      expect(policy.validateWeightPreferenceRequest(request({ body: { context_epoch: EPOCH, unit } }))).toBe(true);
    }
    expect(policy.validateWeightPreferenceRequest(request({ terrariumId: 'Terrarium_custom-99' }))).toBe(true);
  });

  test.each([
    ['wrong workflow', { workflow: 'weight_record' }],
    ['length workflow', { workflow: 'length_preference' }],
    ['missing workflow', { workflow: undefined }],
    ['uppercase uuid', { operationId: OP_ID.toUpperCase() }],
    ['uuid v1', { operationId: '123e4567-e89b-12d3-a456-426614174000' }],
    ['non-string id', { operationId: 42 }],
    ['missing terrarium', { terrariumId: undefined }],
    ['empty terrarium', { terrariumId: '' }],
    ['path traversal terrarium', { terrariumId: '../escape' }],
    ['slash terrarium', { terrariumId: 'a/b' }],
    ['uppercase resident', { residentId: 'Resident-W1' }],
    ['empty resident', { residentId: '' }],
    ['length unit mm', { body: { context_epoch: EPOCH, unit: 'mm' } }],
    ['length unit cm', { body: { context_epoch: EPOCH, unit: 'cm' } }],
    ['length unit in', { body: { context_epoch: EPOCH, unit: 'in' } }],
    ['bad unit grams', { body: { context_epoch: EPOCH, unit: 'grams' } }],
    ['uppercase unit', { body: { context_epoch: EPOCH, unit: 'G' } }],
    ['short epoch', { body: { context_epoch: 'e'.repeat(63), unit: 'g' } }],
    ['uppercase epoch', { body: { context_epoch: 'E'.repeat(64), unit: 'g' } }],
    ['operation_id in body', { body: { context_epoch: EPOCH, unit: 'g', operation_id: OP_ID } }],
    ['target in body', { body: { context_epoch: EPOCH, unit: 'g', target: { lower: '1', unit: 'g', upper: '2' } } }],
    ['extra request field', { family: 'weight-unit' }],
    ['null body', { body: null }],
    ['array body', { body: [EPOCH, 'g'] }]
  ])('refuses %s', (_name, overrides) => {
    const bad = request(overrides);
    for (const key of Object.keys(bad)) if (bad[key] === undefined) delete bad[key];
    expectCode(() => policy.validateWeightPreferenceRequest(bad), /^WEIGHT_UNIT_PREFERENCE_REQUEST/);
    expectCode(() => policy.canonicalWeightPreferenceRequestDigest(bad), /^WEIGHT_UNIT_PREFERENCE_REQUEST/);
  });

  test('refuses non-plain request containers and accessors', () => {
    for (const bad of [null, undefined, 'string', 99, [], new Proxy(request(), {})]) {
      expectCode(() => policy.validateWeightPreferenceRequest(bad), 'WEIGHT_UNIT_PREFERENCE_REQUEST');
    }
    const withAccessor = request();
    Object.defineProperty(withAccessor, 'residentId', { enumerable: true, get: () => 'resident-w1' });
    expectCode(() => policy.validateWeightPreferenceRequest(withAccessor), 'WEIGHT_UNIT_PREFERENCE_REQUEST');

    const withSymbol = request();
    withSymbol[Symbol('forged')] = 1;
    expectCode(() => policy.validateWeightPreferenceRequest(withSymbol), 'WEIGHT_UNIT_PREFERENCE_REQUEST');

    expectCode(
      () => policy.validateWeightPreferenceRequest(request({ body: new Proxy({ context_epoch: EPOCH, unit: 'g' }, {}) })),
      'WEIGHT_UNIT_PREFERENCE_REQUEST_BODY'
    );
  });

  test('canonical request digest is deterministic, binds all fields, and is distinct from length', () => {
    const base = policy.canonicalWeightPreferenceRequestDigest(request());
    expect(base).toMatch(/^[0-9a-f]{64}$/);

    const reordered = {
      body: { unit: 'g', context_epoch: EPOCH },
      residentId: 'resident-w1',
      terrariumId: TID,
      operationId: OP_ID,
      workflow: 'weight_unit_preference'
    };
    expect(policy.canonicalWeightPreferenceRequestDigest(reordered)).toBe(base);

    const variants = [
      request({ operationId: '123e4567-e89b-42d3-a456-426614174001' }),
      request({ terrariumId: 'terrarium_other' }),
      request({ residentId: 'resident-w2' }),
      request({ body: { context_epoch: 'f'.repeat(64), unit: 'g' } }),
      request({ body: { context_epoch: EPOCH, unit: 'kg' } }),
      request({ body: { context_epoch: EPOCH, unit: 'oz' } }),
      request({ body: { context_epoch: EPOCH, unit: 'lb' } })
    ];
    const digests = new Set([base, ...variants.map(policy.canonicalWeightPreferenceRequestDigest)]);
    expect(digests.size).toBe(variants.length + 1);

    // Cross-family digest distinction
    const lengthReq = {
      workflow: 'length_preference',
      operationId: OP_ID,
      terrariumId: TID,
      residentId: 'resident-w1',
      body: { context_epoch: EPOCH, unit: 'cm' }
    };
    expect(policy.canonicalWeightPreferenceRequestDigest(request()))
      .not.toBe(lengthPolicy.canonicalLengthPreferenceRequestDigest(lengthReq));
  });
});

describe('BW-C20 weight-unit publication policy and target preservation', () => {
  const POST_DOC_WITH_TARGET = {
    version: 1,
    unrelated_meta: { captured_by: 'sensor_daemon', active: true },
    residents: {
      'resident-w1': {
        unit: 'kg',
        target: { lower: '250', unit: 'g', upper: '500' },
        note: 'healthy adult'
      },
      'resident-w2': {
        unit: 'oz',
        extra: [1, 2, 3]
      }
    }
  };

  test('accepts native envelope and preserves targets and unrelated fields verbatim', () => {
    const prior = priorState();
    const pub = publicationFor(prior, POST_DOC_WITH_TARGET);
    const checked = policy.validateWeightPreferencePublication(pub);

    expect(checked.postimageBytes.equals(Buffer.from(pub.projectedBytes, 'base64'))).toBe(true);
    expect(checked.operation).not.toBe(pub.projectedOperation);
    expect(checked.operation).toEqual(pub.projectedOperation);
    expect(Object.isFrozen(checked.operation)).toBe(true);
    expect(Object.isFrozen(checked.publication)).toBe(true);

    const decoded = JSON.parse(checked.postimageBytes.toString('utf8'));
    expect(decoded.unrelated_meta).toEqual({ captured_by: 'sensor_daemon', active: true });
    expect(decoded.residents['resident-w1'].target).toEqual({ lower: '250', unit: 'g', upper: '500' });
    expect(decoded.residents['resident-w1'].unit).toBe('kg');
    expect(decoded.residents['resident-w2'].unit).toBe('oz');
  });

  test('same-byte replacement with advanced version is valid', () => {
    const prior = priorState({ version: 1, residents: { 'resident-w1': { unit: 'g' } } });
    const pub = publicationFor(prior, prior.bytes);
    expect(pub.projectedOperation.preimageHash).toBe(pub.projectedOperation.postimageHash);
    expect(policy.validateWeightPreferencePublication(pub).postimageBytes.equals(prior.bytes)).toBe(true);

    const { fileState, result } = convert(pub, prior);
    expect(fileState.get(KEY).bytes.equals(prior.bytes)).toBe(true);
    expect(fileState.get(KEY).preferenceVersion).toBe('2');
    expect(result.preferenceTransition).toEqual({ fromVersion: '1', toVersion: '2' });
  });

  test('refuses invalid targets where lower > upper in grams', () => {
    const prior = priorState();
    const badTargetDoc = {
      version: 1,
      residents: {
        'resident-w1': {
          unit: 'g',
          // 500g > 250g, invalid under isValidWeightTarget
          target: { lower: '500', unit: 'g', upper: '250' }
        }
      }
    };
    expectCode(
      () => policy.validateWeightPreferencePublication(publicationFor(prior, badTargetDoc)),
      'WEIGHT_UNIT_PREFERENCE_NATIVE'
    );
  });

  test('refuses publications with non-weight kinds, workflows, and append fields', () => {
    const prior = priorState();
    const pub = publicationFor(prior, { version: 1, residents: { 'resident-w1': { unit: 'lb' } } });

    expectCode(() => policy.validateWeightPreferencePublication({
      ...pub, kind: 'care_preference_replace'
    }), 'WEIGHT_UNIT_PREFERENCE_SCOPE');

    expectCode(() => policy.validateWeightPreferencePublication({
      ...pub, kind: 'care_append'
    }), 'WEIGHT_UNIT_PREFERENCE_SCOPE');

    expectCode(() => policy.validateWeightPreferencePublication({
      ...pub, path: `${TID}/care/resident-length-preferences.json`
    }), 'WEIGHT_UNIT_PREFERENCE_SCOPE');

    expectCode(() => policy.validateWeightPreferencePublication({
      ...pub, projectedOperation: { ...pub.projectedOperation, workflow: 'weight_record' }
    }), 'WEIGHT_UNIT_PREFERENCE_OPERATION');

    expectCode(() => policy.validateWeightPreferencePublication({
      ...pub, projectedOperation: { ...pub.projectedOperation, workflow: 'length_preference' }
    }), 'WEIGHT_UNIT_PREFERENCE_OPERATION');

    expectCode(() => policy.validateWeightPreferencePublication({
      ...pub, append: 'not-allowed'
    }), 'WEIGHT_UNIT_PREFERENCE_SCOPE');

    expectCode(() => policy.validateWeightPreferencePublication({
      ...pub, seed: {}
    }), 'WEIGHT_UNIT_PREFERENCE_SCOPE');
  });

  test('identity helper requires exact path, key, and predecessor', () => {
    const prior = priorState();
    const pub = publicationFor(prior, { version: 1, residents: { 'resident-w1': { unit: 'kg' } } });

    expect(policy.validateWeightPreferenceIdentity(pub, KEY, PATH, prior)).toBe(true);
    expectCode(() => policy.validateWeightPreferenceIdentity(pub, `N:${PATH}x`, PATH, prior), 'WEIGHT_UNIT_PREFERENCE_IDENTITY');
    expectCode(() => policy.validateWeightPreferenceIdentity(pub, KEY, PATH, null), 'WEIGHT_UNIT_PREFERENCE_IDENTITY');
    expectCode(() => policy.validateWeightPreferenceIdentity(pub, KEY, PATH, { ...prior, root: 'R' }), 'WEIGHT_UNIT_PREFERENCE_IDENTITY');
  });
});

describe('BW-C20 weight-unit portable full-replace conversion and unit cycling', () => {
  test('converts to one postimage payload with category care_weight_unit_preference', () => {
    const prior = priorState();
    const priorBytes = Buffer.from(prior.bytes);
    const postDoc = { version: 1, residents: { 'resident-w1': { unit: 'kg' } } };
    const pub = publicationFor(prior, postDoc);
    const { fileState, result } = convert(pub, prior);
    const post = Buffer.from(pub.projectedBytes, 'base64');

    expect(result).toEqual({
      operation: 'replace',
      category: 'care_weight_unit_preference',
      payloads: [{ path: `file-payloads/${SEAL}/15-postimage.bin`, size: post.length, sha256: hash(post), role: 'postimage' }],
      payloadBuffers: [{ path: `file-payloads/${SEAL}/15-postimage.bin`, bytes: post, root: 'N' }],
      range: null,
      media: null,
      preferenceTransition: { fromVersion: '1', toVersion: '2' }
    });

    const next = fileState.get(KEY);
    expect(next).toEqual({
      root: 'N',
      path: PATH,
      version: '4',
      preferenceVersion: '2',
      rawSize: String(post.length),
      bytes: post,
      media: null
    });
    expect(prior.bytes.equals(priorBytes)).toBe(true);
    expect(result.payloadBuffers[0].bytes).not.toBe(next.bytes);
  });

  test('unit cycling: g -> kg -> oz -> lb -> g type proof advances preferenceVersion (not measurement conversion or writer admission)', () => {
    const units = ['kg', 'oz', 'lb', 'g'];
    let current = priorState({ version: 1, residents: { 'resident-w1': { unit: 'g' } } }, '1');
    const fileState = new Map([[KEY, current]]);

    let expectedVer = 1;
    for (let i = 0; i < units.length; i++) {
      const targetUnit = units[i];
      const fromVer = String(expectedVer);
      const toVer = String(expectedVer + 1);
      const seq = String(20 + i);
      const fileVer = String(10 + i);

      const postDoc = { version: 1, residents: { 'resident-w1': { unit: targetUnit } } };
      const pub = publicationFor(current, postDoc, { sequence: seq });
      pub.projectedOperation.fromVersion = fromVer;
      pub.projectedOperation.toVersion = toVer;

      const res = wire.convertWeightPreferenceNative(pub, fileState, SEAL, KEY, PATH, current, fileVer);
      expect(res.category).toBe('care_weight_unit_preference');
      expect(res.preferenceTransition).toEqual({ fromVersion: fromVer, toVersion: toVer });

      current = fileState.get(KEY);
      expect(current.preferenceVersion).toBe(toVer);
      expect(current.version).toBe(fileVer);
      expect(JSON.parse(current.bytes.toString('utf8')).residents['resident-w1'].unit).toBe(targetUnit);

      expectedVer++;
    }
  });

  test('carriage of supplied native-schema-valid postimage with targets and unrelated fields (unit-delta enforcement deferred to phase 2)', () => {
    const initialDoc = {
      version: 1,
      enclosure_note: 'preserve me',
      residents: {
        'resident-w1': {
          unit: 'g',
          target: { lower: '100', unit: 'g', upper: '200' },
          custom_tag: 'tag-1'
        },
        'resident-w2': {
          unit: 'lb',
          note: 'do not touch'
        }
      }
    };
    const prior = priorState(initialDoc, '1');
    const nextDoc = {
      ...initialDoc,
      residents: {
        ...initialDoc.residents,
        'resident-w1': {
          ...initialDoc.residents['resident-w1'],
          unit: 'oz'
        }
      }
    };

    const pub = publicationFor(prior, nextDoc);
    const { fileState } = convert(pub, prior);
    const resultDoc = JSON.parse(fileState.get(KEY).bytes.toString('utf8'));

    expect(resultDoc.enclosure_note).toBe('preserve me');
    expect(resultDoc.residents['resident-w1'].target).toEqual({ lower: '100', unit: 'g', upper: '200' });
    expect(resultDoc.residents['resident-w1'].custom_tag).toBe('tag-1');
    expect(resultDoc.residents['resident-w1'].unit).toBe('oz');
    expect(resultDoc.residents['resident-w2']).toEqual(initialDoc.residents['resident-w2']);
  });

  test('boundary: wire converter transports valid supplied postimage even if another allowed field changes (only-unit-delta enforcement deferred to phase 2)', () => {
    // Phase 1 is a pure wire converter transporting native-schema-valid postimages;
    // it does NOT execute the native setter or enforce that only the selected resident's
    // unit was modified relative to the predecessor. That semantic check is deferred to Phase 2.
    const initialDoc = {
      version: 1,
      residents: {
        'resident-w1': { unit: 'g' },
        'resident-w2': { unit: 'kg', note: 'initial' }
      }
    };
    const prior = priorState(initialDoc, '1');
    const suppliedPostimage = {
      version: 1,
      residents: {
        'resident-w1': { unit: 'kg' },
        'resident-w2': { unit: 'oz', note: 'allowed change in valid schema' }
      }
    };
    const pub = publicationFor(prior, suppliedPostimage);
    const { fileState, result } = convert(pub, prior);

    // Wire converter carries the valid supplied postimage bytes exactly
    expect(result.category).toBe('care_weight_unit_preference');
    const resultDoc = JSON.parse(fileState.get(KEY).bytes.toString('utf8'));
    expect(resultDoc.residents['resident-w1'].unit).toBe('kg');
    expect(resultDoc.residents['resident-w2'].unit).toBe('oz');
    expect(resultDoc.residents['resident-w2'].note).toBe('allowed change in valid schema');
  });

  test('refusals leave state Map and predecessor bytes completely untouched', () => {
    const badCases = [
      ['bad path', (p, pr) => ({ pub: p, prior: pr, normalized: `${TID}/care/resident-lengths.jsonl` }), /^WEIGHT_UNIT_PREFERENCE_IDENTITY/],
      ['bad key', (p, pr) => ({ pub: p, prior: pr, key: `N:${TID}/other` }), /^WEIGHT_UNIT_PREFERENCE_IDENTITY/],
      ['null predecessor', (p) => ({ pub: p, prior: null }), /^WEIGHT_UNIT_PREFERENCE_IDENTITY/],
      ['predecessor root R', (p, pr) => ({ pub: p, prior: { ...pr, root: 'R' } }), /^WEIGHT_UNIT_PREFERENCE_IDENTITY/],
      ['rawSize mismatch', (p, pr) => { pr.rawSize = '999'; return { pub: p, prior: pr }; }, /^WEIGHT_UNIT_PREFERENCE_PREDECESSOR_STATE/],
      ['bytes not buffer', (p, pr) => { pr.bytes = pr.bytes.toString('utf8'); return { pub: p, prior: pr }; }, /^WEIGHT_UNIT_PREFERENCE_PREDECESSOR_STATE/],
      ['media not null', (p, pr) => { pr.media = {}; return { pub: p, prior: pr }; }, /^WEIGHT_UNIT_PREFERENCE_PREDECESSOR_STATE/],
      ['fromVersion mismatch', (p, pr) => { pr.preferenceVersion = '9'; return { pub: p, prior: pr }; }, /^WEIGHT_UNIT_PREFERENCE_PREDECESSOR_VERSION/],
      ['preimageHash mismatch', (p, pr) => {
        pr.bytes = Buffer.from(pr.bytes.toString('utf8').replace('resident-w1', 'resident-w9'));
        return { pub: p, prior: pr };
      }, /^WEIGHT_UNIT_PREFERENCE_PREDECESSOR_HASH/],
      ['bad seal', (p, pr) => ({ pub: p, prior: pr, seal: 'NOT_HEX_'.repeat(8) }), /^WEIGHT_UNIT_PREFERENCE_SEAL/],
      ['afterVersion zero', (p, pr) => ({ pub: p, prior: pr, after: '0' }), /^WEIGHT_UNIT_PREFERENCE_AFTER_VERSION/],
      ['afterVersion negative', (p, pr) => ({ pub: p, prior: pr, after: -1 }), /^WEIGHT_UNIT_PREFERENCE_AFTER_VERSION/]
    ];

    for (const [name, mutate, code] of badCases) {
      const prior = priorState();
      const postDoc = { version: 1, residents: { 'resident-w1': { unit: 'kg' } } };
      const pub = publicationFor(prior, postDoc);
      const state = new Map([[KEY, prior]]);
      const c = mutate(pub, prior);
      const snapshot = Buffer.isBuffer(prior.bytes) ? Buffer.from(prior.bytes) : null;
      expectCode(
        () => wire.convertWeightPreferenceNative(
          c.pub, state, c.seal || SEAL, c.key || KEY, c.normalized || PATH, c.prior, c.after === undefined ? '4' : c.after
        ),
        code
      );
      expect(state.size).toBe(1);
      expect(state.get(KEY)).toBe(prior);
      if (snapshot) expect(prior.bytes.equals(snapshot)).toBe(true);
    }
  });

  test('cross-family refusal: length publication rejected by weight converter and vice versa', () => {
    const priorWeight = priorState();
    const weightPub = publicationFor(priorWeight, { version: 1, residents: { 'resident-w1': { unit: 'kg' } } });

    const priorLength = {
      root: 'N',
      path: `${TID}/care/resident-length-preferences.json`,
      version: 2,
      preferenceVersion: '1',
      rawSize: '50',
      bytes: Buffer.from('{"version":1,"residents":{"r1":{"unit":"mm"}}}\n'),
      media: null
    };
    const lengthPub = {
      ...weightPub,
      kind: 'care_preference_replace',
      path: `${TID}/care/resident-length-preferences.json`,
      relativePath: `${TID}/care/resident-length-preferences.json`,
      projectedOperation: {
        ...weightPub.projectedOperation,
        workflow: 'length_preference'
      }
    };

    // Passing length publication to weight converter throws WEIGHT_UNIT_PREFERENCE_SCOPE
    const weightMap = new Map([[KEY, priorWeight]]);
    expectCode(
      () => wire.convertWeightPreferenceNative(lengthPub, weightMap, SEAL, KEY, PATH, priorWeight, '4'),
      'WEIGHT_UNIT_PREFERENCE_SCOPE'
    );
    expect(weightMap.get(KEY)).toBe(priorWeight);

    // Passing weight publication to length converter throws LENGTH_PREFERENCE_SCOPE
    const lengthKey = `N:${TID}/care/resident-length-preferences.json`;
    const lengthMap = new Map([[lengthKey, priorLength]]);
    expectCode(
      () => lengthWire.convertLengthPreferenceNative(weightPub, lengthMap, SEAL, lengthKey, priorLength.path, priorLength, '4'),
      'LENGTH_PREFERENCE_SCOPE'
    );
    expect(lengthMap.get(lengthKey)).toBe(priorLength);
  });

  test('predecessor and envelope accessors/proxies are strictly refused without trap execution', () => {
    const prior = priorState();
    const pub = publicationFor(prior, { version: 1, residents: { 'resident-w1': { unit: 'oz' } } });

    let trapCalls = 0;
    const proxyHandler = {
      get() { trapCalls++; return undefined; }
    };

    const state = new Map([[KEY, prior]]);
    expectCode(
      () => wire.convertWeightPreferenceNative(new Proxy(pub, proxyHandler), state, SEAL, KEY, PATH, prior, '4'),
      'WEIGHT_UNIT_PREFERENCE_PUBLICATION'
    );
    expect(trapCalls).toBe(0);

    const proxyPrior = new Proxy({ ...prior }, proxyHandler);
    const state2 = new Map([[KEY, proxyPrior]]);
    expectCode(
      () => wire.convertWeightPreferenceNative(pub, state2, SEAL, KEY, PATH, proxyPrior, '4'),
      'WEIGHT_UNIT_PREFERENCE_PREDECESSOR_STATE'
    );
    expect(trapCalls).toBe(0);
  });
});
