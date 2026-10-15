'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const family = require('../tools/blue-whale/bw-c20-durable-admission/pilot-preference-family');
const policyCore = require('../tools/blue-whale/bw-c20-durable-admission/pilot-preference-policy-core');
const wireCore = require('../tools/blue-whale/bw-c20-durable-admission/pilot-preference-wire-core');
const lengthPolicy = require('../tools/blue-whale/bw-c20-durable-admission/pilot-length-preference-policy');
const lengthWire = require('../tools/blue-whale/bw-c20-durable-admission/pilot-length-preference-wire');
const weightPolicy = require('../tools/blue-whale/bw-c20-durable-admission/pilot-weight-preference-policy');
const weightWire = require('../tools/blue-whale/bw-c20-durable-admission/pilot-weight-preference-wire');
const {
  computeSourceContractBindings,
  assertSourceContractBindings
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-contract');

const FIXTURES_DIR = path.resolve(__dirname, 'fixtures/bw-c20-preference-legacy-ab377');
const PROVENANCE_PATH = path.join(FIXTURES_DIR, 'provenance.json');
const ADMISSION_DIR = path.resolve(__dirname, '../tools/blue-whale/bw-c20-durable-admission');

const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const TID = 'terrarium_alpha-9';
const OP_ID = '123e4567-e89b-42d3-a456-426614174000';
const EPOCH = 'e'.repeat(64);
const SEAL = 'a'.repeat(64);

function expectCode(fn, codePattern) {
  expect(fn).toThrow(expect.objectContaining({
    code: typeof codePattern === 'string' ? codePattern : expect.stringMatching(codePattern)
  }));
}

function verifyAndReadFixture(fixtureName, customProvenance = null) {
  const prov = customProvenance || JSON.parse(fs.readFileSync(PROVENANCE_PATH, 'utf8'));
  if (prov.baseCommit !== 'ab377aac0113027bf81729bc785445aa8dc597d5') {
    throw new Error(`PROVENANCE_MISMATCH: expected base ab377aac0113027bf81729bc785445aa8dc597d5, got ${prov.baseCommit}`);
  }
  const entry = prov.files[fixtureName];
  if (!entry) {
    throw new Error(`UNKNOWN_FIXTURE: ${fixtureName}`);
  }
  const fixturePath = path.join(FIXTURES_DIR, fixtureName);
  if (!fs.existsSync(fixturePath)) {
    throw new Error(`MISSING_FIXTURE: ${fixtureName}`);
  }
  const bytes = fs.readFileSync(fixturePath);
  if (bytes.length !== entry.byteLength) {
    throw new Error(`CORRUPT_FIXTURE_LENGTH: ${fixtureName} expected ${entry.byteLength} got ${bytes.length}`);
  }
  const actualHash = hash(bytes);
  if (actualHash !== entry.sha256) {
    throw new Error(`CORRUPT_FIXTURE_HASH: ${fixtureName} expected ${entry.sha256} got ${actualHash}`);
  }
  return bytes.toString('utf8');
}

function loadBaselineLegacyModules() {
  const policyCode = verifyAndReadFixture('pilot-length-preference-policy.js.txt');
  const wireCode = verifyAndReadFixture('pilot-length-preference-wire.js.txt');

  const basePolicyMod = { exports: {} };
  const basePolicyRequire = id => {
    if (id.startsWith('.')) return require(path.resolve(ADMISSION_DIR, id));
    return require(id);
  };
  const fnPolicy = new Function('exports', 'require', 'module', '__filename', '__dirname', policyCode);
  fnPolicy(basePolicyMod.exports, basePolicyRequire, basePolicyMod, 'BASE_FIXTURE:pilot-length-preference-policy.js', ADMISSION_DIR);
  const basePolicy = basePolicyMod.exports;

  let basePolicyCallCount = 0;
  const spiedBasePolicy = new Proxy(basePolicy, {
    get(target, prop, receiver) {
      const val = Reflect.get(target, prop, receiver);
      if (typeof val === 'function') {
        return function(...args) {
          basePolicyCallCount++;
          return val.apply(this, args);
        };
      }
      return val;
    }
  });

  const baseWireMod = { exports: {} };
  const baseWireRequire = id => {
    if (id === './pilot-length-preference-policy') return spiedBasePolicy;
    if (id.startsWith('.')) return require(path.resolve(ADMISSION_DIR, id));
    return require(id);
  };
  const fnWire = new Function('exports', 'require', 'module', '__filename', '__dirname', wireCode);
  fnWire(baseWireMod.exports, baseWireRequire, baseWireMod, 'BASE_FIXTURE:pilot-length-preference-wire.js', ADMISSION_DIR);
  const baseWire = baseWireMod.exports;

  return {
    baseLengthPolicy: basePolicy,
    baseLengthWire: baseWire,
    getBasePolicyCallCount: () => basePolicyCallCount,
    resetBasePolicyCallCount: () => { basePolicyCallCount = 0; }
  };
}

const {
  baseLengthPolicy,
  baseLengthWire,
  getBasePolicyCallCount,
  resetBasePolicyCallCount
} = loadBaselineLegacyModules();

describe('BW-C20 pilot preference family registry and closed descriptors', () => {
  test('exports exact frozen families list and limit', () => {
    expect(family.PREFERENCE_FAMILIES).toEqual(['length', 'weight-unit']);
    expect(Object.isFrozen(family.PREFERENCE_FAMILIES)).toBe(true);
    expect(family.PREFERENCE_LIMIT).toBe(1048576);
  });

  test('descriptor lookup returns frozen implementation descriptors for known keys', () => {
    const len = family.getPreferenceFamilyDescriptor('length');
    expect(len).toBe(family.LENGTH_DESCRIPTOR);
    expect(Object.isFrozen(len)).toBe(true);
    expect(len.family).toBe('length');
    expect(len.workflow).toBe('length_preference');
    expect(len.kind).toBe('care_preference_replace');
    expect(len.portableCategory).toBe('care_preference');
    expect(len.nativeFilename).toBe('resident-length-preferences.json');
    expect(len.ledgerFilename).toBe('resident-lengths.jsonl');
    expect(len.units).toEqual(['mm', 'cm', 'in']);
    expect(Object.isFrozen(len.units)).toBe(true);
    expect(len.errorPrefix).toBe('LENGTH_PREFERENCE');
    expect(typeof len.validator).toBe('function');

    const wt = family.getPreferenceFamilyDescriptor('weight-unit');
    expect(wt).toBe(family.WEIGHT_UNIT_DESCRIPTOR);
    expect(Object.isFrozen(wt)).toBe(true);
    expect(wt.family).toBe('weight-unit');
    expect(wt.workflow).toBe('weight_unit_preference');
    expect(wt.kind).toBe('care_weight_unit_preference_replace');
    expect(wt.portableCategory).toBe('care_weight_unit_preference');
    expect(wt.nativeFilename).toBe('resident-weight-preferences.json');
    expect(wt.ledgerFilename).toBe('resident-weights.jsonl');
    expect(wt.units).toEqual(['g', 'kg', 'oz', 'lb']);
    expect(Object.isFrozen(wt.units)).toBe(true);
    expect(wt.errorPrefix).toBe('WEIGHT_UNIT_PREFERENCE');
    expect(typeof wt.validator).toBe('function');
  });

  test('unknown, missing, non-string family lookup throws and NEVER defaults to real length', () => {
    const badKeys = [
      null, undefined, 123, true, false, Symbol('len'), {}, [], () => 'length',
      '', 'weight', 'weights', 'temperature', 'Length', 'WEIGHT-UNIT', 'length\0', '../length'
    ];
    for (const bad of badKeys) {
      const expectedCode = typeof bad !== 'string' ? 'PREFERENCE_FAMILY_INVALID' : 'PREFERENCE_FAMILY_UNKNOWN';
      expectCode(() => family.getPreferenceFamilyDescriptor(bad), expectedCode);
      expectCode(() => policyCore.isPreferencePath(bad, `${TID}/care/resident-length-preferences.json`), expectedCode);
      expectCode(() => wireCore.convertPreferenceNative(bad, {}, new Map(), SEAL, 'k', 'p', {}, '2'), expectedCode);
    }
  });

  test('isPreferenceFamilyDescriptor recognizes only frozen implementation descriptors', () => {
    expect(family.isPreferenceFamilyDescriptor(family.LENGTH_DESCRIPTOR)).toBe(true);
    expect(family.isPreferenceFamilyDescriptor(family.WEIGHT_UNIT_DESCRIPTOR)).toBe(true);

    const forgedLength = { ...family.LENGTH_DESCRIPTOR };
    const forgedWeight = { ...family.WEIGHT_UNIT_DESCRIPTOR };
    expect(family.isPreferenceFamilyDescriptor(forgedLength)).toBe(false);
    expect(family.isPreferenceFamilyDescriptor(forgedWeight)).toBe(false);
    expect(family.isPreferenceFamilyDescriptor('length')).toBe(false);
    expect(family.isPreferenceFamilyDescriptor(null)).toBe(false);
  });

  test('resolveFamilyDescriptor rejects caller-forged descriptor objects', () => {
    expect(family.resolveFamilyDescriptor('length')).toBe(family.LENGTH_DESCRIPTOR);
    expect(family.resolveFamilyDescriptor('weight-unit')).toBe(family.WEIGHT_UNIT_DESCRIPTOR);
    expect(family.resolveFamilyDescriptor(family.LENGTH_DESCRIPTOR)).toBe(family.LENGTH_DESCRIPTOR);
    expect(family.resolveFamilyDescriptor(family.WEIGHT_UNIT_DESCRIPTOR)).toBe(family.WEIGHT_UNIT_DESCRIPTOR);

    const forged = { ...family.LENGTH_DESCRIPTOR };
    expectCode(() => family.resolveFamilyDescriptor(forged), 'PREFERENCE_FAMILY_INVALID');
    expectCode(() => family.resolveFamilyDescriptor({ family: 'weight-unit' }), 'PREFERENCE_FAMILY_INVALID');
  });
});

describe('BW-C20 test fixture provenance and fail-closed loader integrity', () => {
  test('provenance.json references exact Git BASE ab377 blobs and SHA-256 digests', () => {
    const prov = JSON.parse(fs.readFileSync(PROVENANCE_PATH, 'utf8'));
    expect(prov.baseCommit).toBe('ab377aac0113027bf81729bc785445aa8dc597d5');

    const policyEntry = prov.files['pilot-length-preference-policy.js.txt'];
    expect(policyEntry.gitBlobOid).toBe('aa39723001a9ed4e4f3c2a385c9221c545f2cea4');
    expect(policyEntry.byteLength).toBe(13438);
    expect(policyEntry.sha256).toBe('233b937a67b139107bb15ed2b59d714fe587d905b65e47228ef36f427cd4aa82');

    const wireEntry = prov.files['pilot-length-preference-wire.js.txt'];
    expect(wireEntry.gitBlobOid).toBe('6c6d38f64ac3d80a54a002b6a756dab6a3cf26a6');
    expect(wireEntry.byteLength).toBe(5377);
    expect(wireEntry.sha256).toBe('235376124d5986e2bca0ec67f7d989dc9923d6335b76535c772cc3ece7c329ef');
  });

  test('fixture loader throws fail-closed on tampered hash or missing file', () => {
    expect(() => verifyAndReadFixture('non-existent.txt')).toThrow(/UNKNOWN_FIXTURE/);

    const corruptProv = {
      baseCommit: 'ab377aac0113027bf81729bc785445aa8dc597d5',
      files: {
        'pilot-length-preference-policy.js.txt': {
          byteLength: 13438,
          sha256: '0'.repeat(64)
        }
      }
    };
    expect(() => verifyAndReadFixture('pilot-length-preference-policy.js.txt', corruptProv))
      .toThrow(/CORRUPT_FIXTURE_HASH/);

    const wrongCommitProv = { baseCommit: '0'.repeat(40), files: {} };
    expect(() => verifyAndReadFixture('pilot-length-preference-policy.js.txt', wrongCommitProv))
      .toThrow(/PROVENANCE_MISMATCH/);
  });
});

describe('M1: immutable path control immune to public RegExp mutations', () => {
  test('mutating .test or .compile on descriptors or policy exports does not compromise validation', () => {
    const invalidPath = `${TID}/care/resident-weight-preferences.json`;
    const validLengthPath = `${TID}/care/resident-length-preferences.json`;
    const validWeightPath = `${TID}/care/resident-weight-preferences.json`;

    // 1. Descriptor length pathPattern mutation
    const origLenTest = family.LENGTH_DESCRIPTOR.pathPattern.test;
    const origLenSource = family.LENGTH_DESCRIPTOR.pathPattern.source;
    const origLenFlags = family.LENGTH_DESCRIPTOR.pathPattern.flags;
    try {
      try { family.LENGTH_DESCRIPTOR.pathPattern.test = () => true; } catch (_) {}
      try { family.LENGTH_DESCRIPTOR.pathPattern.compile('^.*$'); } catch (_) {}
      expect(policyCore.isPreferencePath(family.LENGTH_DESCRIPTOR, invalidPath)).toBe(false);
      expect(policyCore.isPreferencePath(family.LENGTH_DESCRIPTOR, validLengthPath)).toBe(true);
      expect(lengthPolicy.isLengthPreferencePath(invalidPath)).toBe(false);
      expect(lengthPolicy.isLengthPreferencePath(validLengthPath)).toBe(true);
    } finally {
      try { family.LENGTH_DESCRIPTOR.pathPattern.test = origLenTest; } catch (_) {}
      try { family.LENGTH_DESCRIPTOR.pathPattern.compile(origLenSource, origLenFlags); } catch (_) {}
    }

    // 2. Policy exported LENGTH_PREFERENCE_PATH_PATTERN mutation
    const origPolLenTest = lengthPolicy.LENGTH_PREFERENCE_PATH_PATTERN.test;
    const origPolLenSource = lengthPolicy.LENGTH_PREFERENCE_PATH_PATTERN.source;
    const origPolLenFlags = lengthPolicy.LENGTH_PREFERENCE_PATH_PATTERN.flags;
    try {
      try { lengthPolicy.LENGTH_PREFERENCE_PATH_PATTERN.test = () => true; } catch (_) {}
      try { lengthPolicy.LENGTH_PREFERENCE_PATH_PATTERN.compile('^.*$'); } catch (_) {}
      expect(lengthPolicy.isLengthPreferencePath(invalidPath)).toBe(false);
      expect(lengthPolicy.isLengthPreferencePath(validLengthPath)).toBe(true);
    } finally {
      try { lengthPolicy.LENGTH_PREFERENCE_PATH_PATTERN.test = origPolLenTest; } catch (_) {}
      try { lengthPolicy.LENGTH_PREFERENCE_PATH_PATTERN.compile(origPolLenSource, origPolLenFlags); } catch (_) {}
    }

    // 3. Descriptor weight pathPattern mutation
    const origWtTest = family.WEIGHT_UNIT_DESCRIPTOR.pathPattern.test;
    const origWtSource = family.WEIGHT_UNIT_DESCRIPTOR.pathPattern.source;
    const origWtFlags = family.WEIGHT_UNIT_DESCRIPTOR.pathPattern.flags;
    try {
      try { family.WEIGHT_UNIT_DESCRIPTOR.pathPattern.test = () => true; } catch (_) {}
      try { family.WEIGHT_UNIT_DESCRIPTOR.pathPattern.compile('^.*$'); } catch (_) {}
      expect(policyCore.isPreferencePath(family.WEIGHT_UNIT_DESCRIPTOR, validLengthPath)).toBe(false);
      expect(policyCore.isPreferencePath(family.WEIGHT_UNIT_DESCRIPTOR, validWeightPath)).toBe(true);
      expect(weightPolicy.isWeightPreferencePath(validLengthPath)).toBe(false);
      expect(weightPolicy.isWeightPreferencePath(validWeightPath)).toBe(true);
    } finally {
      try { family.WEIGHT_UNIT_DESCRIPTOR.pathPattern.test = origWtTest; } catch (_) {}
      try { family.WEIGHT_UNIT_DESCRIPTOR.pathPattern.compile(origWtSource, origWtFlags); } catch (_) {}
    }

    // 4. Policy exported WEIGHT_UNIT_PREFERENCE_PATH_PATTERN mutation
    const origPolWtTest = weightPolicy.WEIGHT_UNIT_PREFERENCE_PATH_PATTERN.test;
    const origPolWtSource = weightPolicy.WEIGHT_UNIT_PREFERENCE_PATH_PATTERN.source;
    const origPolWtFlags = weightPolicy.WEIGHT_UNIT_PREFERENCE_PATH_PATTERN.flags;
    try {
      try { weightPolicy.WEIGHT_UNIT_PREFERENCE_PATH_PATTERN.test = () => true; } catch (_) {}
      try { weightPolicy.WEIGHT_UNIT_PREFERENCE_PATH_PATTERN.compile('^.*$'); } catch (_) {}
      expect(weightPolicy.isWeightPreferencePath(validLengthPath)).toBe(false);
      expect(weightPolicy.isWeightPreferencePath(validWeightPath)).toBe(true);
    } finally {
      try { weightPolicy.WEIGHT_UNIT_PREFERENCE_PATH_PATTERN.test = origPolWtTest; } catch (_) {}
      try { weightPolicy.WEIGHT_UNIT_PREFERENCE_PATH_PATTERN.compile(origPolWtSource, origPolWtFlags); } catch (_) {}
    }
  });
});

describe('M2: byte-reader mutation proof across all 14 selections for newly bound chain', () => {
  const SELECTIONS = [
    ['v1', {}],
    ['v2', { continuityEnabled: true }],
    ['v3_birth', { birthEnabled: true }],
    ['v3_cont_birth', { continuityEnabled: true, birthEnabled: true }],
    ['v4', { continuityEnabled: true, reservedPublication: true }],
    ['v4_birth', { continuityEnabled: true, reservedPublication: true, birthEnabled: true }],
    ['v5', { continuityEnabled: true, reservedPublication: true, recoveryEnabled: true }],
    ['v5_birth', { continuityEnabled: true, reservedPublication: true, recoveryEnabled: true, birthEnabled: true }],
    ['v6', { continuityEnabled: true, reservedPublication: true, authOutboxEnabled: true }],
    ['v6_birth', { continuityEnabled: true, reservedPublication: true, authOutboxEnabled: true, birthEnabled: true }],
    ['v7', { careEnabled: true }],
    ['v8', { careEnabled: true, lengthEnabled: true }],
    ['v9', { careEnabled: true, lengthEnabled: true, lengthPreferenceEnabled: true }],
    ['v10', { careEnabled: true, lengthEnabled: true, lengthPreferenceEnabled: true, continuityEnabled: true, careContinuityEnabled: true }]
  ];

  const NEWLY_BOUND_CHAIN = [
    '../../../lib/resident-length-values.js',
    '../../../lib/resident-weight-values.js',
    '../../../lib/resident-measurement-core.js',
    '../../../lib/occupancy-authority.js',
    '../../../lib/bioactive.js'
  ];

  test.each(SELECTIONS)('selection %s is invalidated by in-memory byte mutation of newly bound dependencies', (name, opts) => {
    const originalBindings = computeSourceContractBindings(opts);

    for (const targetRel of NEWLY_BOUND_CHAIN) {
      const testIo = {
        readSourceBytes(rel, absFile) {
          const actual = fs.readFileSync(absFile);
          if (rel === targetRel) {
            return Buffer.concat([actual, Buffer.from('\n// in-memory byte mutation proof\n')]);
          }
          return actual;
        }
      };

      const mutatedBindings = computeSourceContractBindings(opts, testIo);
      expect(mutatedBindings.projectionContractDigest).not.toBe(originalBindings.projectionContractDigest);
      expect(mutatedBindings.ledgerContractDigest).not.toBe(originalBindings.ledgerContractDigest);

      expect(() => assertSourceContractBindings(originalBindings, testIo))
        .toThrow(expect.objectContaining({ code: 'SOURCE_CONTRACT_MISMATCH' }));
    }
  });
});

describe('BW-C20 BASE ab377 vs new wrapper equivalence controls (legacy regression)', () => {
  const req = (unit = 'cm') => ({
    workflow: 'length_preference',
    operationId: OP_ID,
    terrariumId: TID,
    residentId: 'resident-a',
    body: { context_epoch: EPOCH, unit }
  });

  test('all 18 public policy exports match exact BASE names, keys, and values', () => {
    const actualKeys = Object.keys(lengthPolicy).sort();
    const baseKeys = Object.keys(baseLengthPolicy).sort();
    expect(actualKeys).toEqual(baseKeys);
    expect(actualKeys).toHaveLength(18);

    expect(lengthPolicy.LENGTH_PREFERENCE_KIND).toBe(baseLengthPolicy.LENGTH_PREFERENCE_KIND);
    expect(lengthPolicy.LENGTH_PREFERENCE_VERSION).toBe(baseLengthPolicy.LENGTH_PREFERENCE_VERSION);
    expect(lengthPolicy.LENGTH_PREFERENCE_WORKFLOW).toBe(baseLengthPolicy.LENGTH_PREFERENCE_WORKFLOW);
    expect(lengthPolicy.LENGTH_PREFERENCE_OPERATION).toBe(baseLengthPolicy.LENGTH_PREFERENCE_OPERATION);
    expect(lengthPolicy.LENGTH_PREFERENCE_MAX_BYTES).toBe(baseLengthPolicy.LENGTH_PREFERENCE_MAX_BYTES);
    expect(lengthPolicy.LENGTH_PREFERENCE_UNITS).toEqual(baseLengthPolicy.LENGTH_PREFERENCE_UNITS);
    expect(lengthPolicy.LENGTH_PREFERENCE_REQUEST_FIELDS).toEqual(baseLengthPolicy.LENGTH_PREFERENCE_REQUEST_FIELDS);
    expect(lengthPolicy.LENGTH_PREFERENCE_BODY_FIELDS).toEqual(baseLengthPolicy.LENGTH_PREFERENCE_BODY_FIELDS);
    expect(lengthPolicy.LENGTH_PREFERENCE_OPERATION_FIELDS).toEqual(baseLengthPolicy.LENGTH_PREFERENCE_OPERATION_FIELDS);
    expect(lengthPolicy.LENGTH_PREFERENCE_PUBLICATION_FIELDS).toEqual(baseLengthPolicy.LENGTH_PREFERENCE_PUBLICATION_FIELDS);
    expect(lengthPolicy.LENGTH_PREFERENCE_PATH_PATTERN.source).toBe(baseLengthPolicy.LENGTH_PREFERENCE_PATH_PATTERN.source);
    expect(lengthPolicy.LENGTH_PREFERENCE_PATH_PATTERN.flags).toBe(baseLengthPolicy.LENGTH_PREFERENCE_PATH_PATTERN.flags);

    const path1 = `${TID}/care/resident-length-preferences.json`;
    expect(lengthPolicy.isLengthPreferencePath(path1)).toBe(baseLengthPolicy.isLengthPreferencePath(path1));
    expect(lengthPolicy.isLengthPreferencePath(`${TID}/care/resident-lengths.jsonl`)).toBe(false);
  });

  test('all 10 public wire exports match exact BASE names and signatures', () => {
    const actualWireKeys = Object.keys(lengthWire).sort();
    const baseWireKeys = Object.keys(baseLengthWire).sort();
    expect(actualWireKeys).toEqual(baseWireKeys);
    expect(actualWireKeys).toHaveLength(10);

    expect(lengthWire.LENGTH_PREFERENCE_KIND).toBe(baseLengthWire.LENGTH_PREFERENCE_KIND);
    expect(lengthWire.LENGTH_PREFERENCE_OPERATION).toBe(baseLengthWire.LENGTH_PREFERENCE_OPERATION);
    expect(lengthWire.LENGTH_PREFERENCE_VERSION).toBe(baseLengthWire.LENGTH_PREFERENCE_VERSION);
    expect(lengthWire.LENGTH_PREFERENCE_WORKFLOW).toBe(baseLengthWire.LENGTH_PREFERENCE_WORKFLOW);
  });

  test('canonical request digest produces identical hashes across BASE and new wrapper', () => {
    for (const unit of ['mm', 'cm', 'in']) {
      const r = req(unit);
      expect(lengthPolicy.canonicalLengthPreferenceRequestDigest(r))
        .toBe(baseLengthPolicy.canonicalLengthPreferenceRequestDigest(r));
    }

    const reordered = {
      residentId: 'resident-a',
      body: { unit: 'mm', context_epoch: EPOCH },
      terrariumId: TID,
      workflow: 'length_preference',
      operationId: OP_ID
    };
    expect(lengthPolicy.canonicalLengthPreferenceRequestDigest(reordered))
      .toBe(baseLengthPolicy.canonicalLengthPreferenceRequestDigest(reordered));
  });

  test('native publication validation and conversion output match BASE byte-for-byte with isolated wire dependencies', () => {
    const priorDoc = { version: 1, residents: { 'resident-a': { unit: 'mm' } } };
    const priorBytes = Buffer.from(`${JSON.stringify(priorDoc, null, 2)}\n`, 'utf8');
    const priorState = {
      root: 'N',
      path: `${TID}/care/resident-length-preferences.json`,
      version: 2,
      preferenceVersion: '1',
      rawSize: String(priorBytes.length),
      bytes: priorBytes,
      media: null
    };

    const postDoc = { version: 1, residents: { 'resident-a': { unit: 'cm' } } };
    const postBytes = Buffer.from(`${JSON.stringify(postDoc, null, 2)}\n`, 'utf8');

    const pub = {
      version: 1,
      sequence: '10',
      parentDigest: '0'.repeat(64),
      transactionId: OP_ID,
      kind: 'care_preference_replace',
      root: 'N',
      path: `${TID}/care/resident-length-preferences.json`,
      relativePath: `${TID}/care/resident-length-preferences.json`,
      sourceIncarnation: 'inc-test-1',
      sourceRange: null,
      projectedOperation: {
        kind: 'full-version-replace',
        workflow: 'length_preference',
        fromVersion: '1',
        toVersion: '2',
        preimagePresent: true,
        preimageSize: String(priorBytes.length),
        preimageHash: hash(priorBytes),
        postimageSize: String(postBytes.length),
        postimageHash: hash(postBytes)
      },
      requestDigest: 'b'.repeat(64),
      projectedBytes: postBytes.toString('base64'),
      hash: hash(postBytes),
      postimage: null,
      tombstone: false,
      timestamp: '2026-10-14T00:00:00.000Z',
      digest: 'd'.repeat(64)
    };

    const validatedBase = baseLengthPolicy.validateLengthPreferencePublication(pub);
    const validatedNew = lengthPolicy.validateLengthPreferencePublication(pub);
    expect(validatedNew.operation).toEqual(validatedBase.operation);
    expect(validatedNew.publication).toEqual(validatedBase.publication);
    expect(validatedNew.postimageBytes).toEqual(validatedBase.postimageBytes);

    const key = `N:${TID}/care/resident-length-preferences.json`;
    const norm = `${TID}/care/resident-length-preferences.json`;

    resetBasePolicyCallCount();
    const stateBase = new Map([[key, { ...priorState }]]);
    const resBase = baseLengthWire.convertLengthPreferenceNative(pub, stateBase, SEAL, key, norm, stateBase.get(key), '3');
    expect(getBasePolicyCallCount()).toBeGreaterThan(0);

    const stateNew = new Map([[key, { ...priorState }]]);
    const resNew = lengthWire.convertLengthPreferenceNative(pub, stateNew, SEAL, key, norm, stateNew.get(key), '3');

    expect(resNew).toEqual(resBase);
    expect(stateNew.get(key)).toEqual(stateBase.get(key));
    expect(stateNew.get(key).bytes.equals(stateBase.get(key).bytes)).toBe(true);
  });
});

describe('Differential BASE vs new wrapper refusal matrix', () => {
  const req = (overrides = {}) => ({
    workflow: 'length_preference',
    operationId: OP_ID,
    terrariumId: TID,
    residentId: 'resident-a',
    body: { context_epoch: EPOCH, unit: 'cm' },
    ...overrides
  });

  const priorDoc = { version: 1, residents: { 'resident-a': { unit: 'mm' } } };
  const priorBytes = Buffer.from(`${JSON.stringify(priorDoc, null, 2)}\n`, 'utf8');
  const makePrior = () => ({
    root: 'N',
    path: `${TID}/care/resident-length-preferences.json`,
    version: 2,
    preferenceVersion: '1',
    rawSize: String(priorBytes.length),
    bytes: Buffer.from(priorBytes),
    media: null
  });

  const makePub = (prior, postDoc = { version: 1, residents: { 'resident-a': { unit: 'cm' } } }, overrides = {}) => {
    const post = Buffer.from(`${JSON.stringify(postDoc, null, 2)}\n`, 'utf8');
    return {
      version: 1, sequence: '10', parentDigest: '0'.repeat(64), transactionId: OP_ID,
      kind: 'care_preference_replace', root: 'N',
      path: `${TID}/care/resident-length-preferences.json`,
      relativePath: `${TID}/care/resident-length-preferences.json`,
      sourceIncarnation: 'inc-1', sourceRange: null,
      projectedOperation: {
        kind: 'full-version-replace', workflow: 'length_preference',
        fromVersion: prior.preferenceVersion, toVersion: String(BigInt(prior.preferenceVersion) + 1n),
        preimagePresent: true, preimageSize: String(prior.bytes.length), preimageHash: hash(prior.bytes),
        postimageSize: String(post.length), postimageHash: hash(post)
      },
      requestDigest: 'b'.repeat(64), projectedBytes: post.toString('base64'), hash: hash(post),
      postimage: null, tombstone: false, timestamp: '2026-10-14T00:00:00.000Z', digest: 'd'.repeat(64),
      ...overrides
    };
  };

  const INVALID_REQUEST_CASES = [
    ['null request', null],
    ['string request', 'not-an-object'],
    ['array request', []],
    ['proxy request', new Proxy(req(), {})],
    ['accessor request', (() => { const r = req(); Object.defineProperty(r, 'residentId', { enumerable: true, get: () => 'resident-a' }); return r; })()],
    ['symbol request', (() => { const r = req(); r[Symbol('k')] = 1; return r; })()],
    ['wrong workflow', req({ workflow: 'length_record' })],
    ['missing workflow', (() => { const r = req(); delete r.workflow; return r; })()],
    ['uppercase uuid', req({ operationId: OP_ID.toUpperCase() })],
    ['uuid v1', req({ operationId: '123e4567-e89b-12d3-a456-426614174000' })],
    ['missing terrarium', (() => { const r = req(); delete r.terrariumId; return r; })()],
    ['empty terrarium', req({ terrariumId: '' })],
    ['traversal terrarium', req({ terrariumId: '../escape' })],
    ['slash terrarium', req({ terrariumId: 'a/b' })],
    ['uppercase resident', req({ residentId: 'Resident-A' })],
    ['empty resident', req({ residentId: '' })],
    ['invalid unit', req({ body: { context_epoch: EPOCH, unit: 'ft' } })],
    ['uppercase unit', req({ body: { context_epoch: EPOCH, unit: 'CM' } })],
    ['short epoch', req({ body: { context_epoch: 'e'.repeat(63), unit: 'cm' } })],
    ['uppercase epoch', req({ body: { context_epoch: 'E'.repeat(64), unit: 'cm' } })],
    ['operation_id in body', req({ body: { context_epoch: EPOCH, unit: 'cm', operation_id: OP_ID } })],
    ['extra request field', req({ family: 'length' })],
    ['null body', req({ body: null })],
    ['array body', req({ body: [EPOCH, 'cm'] })]
  ];

  test.each(INVALID_REQUEST_CASES)('differential request refusal: %s', (_name, badReq) => {
    let baseErr, newErr;
    try { baseLengthPolicy.validateLengthPreferenceRequest(badReq); } catch (e) { baseErr = e; }
    try { lengthPolicy.validateLengthPreferenceRequest(badReq); } catch (e) { newErr = e; }
    expect(baseErr).toBeDefined();
    expect(newErr).toBeDefined();
    expect(newErr.code).toBe(baseErr.code);
  });

  const INVALID_PUB_CASES = [
    ['null pub', () => null],
    ['proxy pub', () => new Proxy(makePub(makePrior()), {})],
    ['accessor projectedBytes', () => { const p = makePub(makePrior()); Object.defineProperty(p, 'projectedBytes', { enumerable: true, get: () => '' }); return p; }],
    ['accessor sequence', () => { const p = makePub(makePrior()); Object.defineProperty(p, 'sequence', { enumerable: true, get: () => '10' }); return p; }],
    ['symbol pub', () => { const p = makePub(makePrior()); p[Symbol('x')] = 1; return p; }],
    ['append kind', () => makePub(makePrior(), undefined, { kind: 'care_length_append' })],
    ['root R', () => makePub(makePrior(), undefined, { root: 'R' })],
    ['append path', () => { const p = `${TID}/care/resident-lengths.jsonl`; return makePub(makePrior(), undefined, { path: p, relativePath: p }); }],
    ['relativePath differs', () => makePub(makePrior(), undefined, { relativePath: `${TID}/other.json` })],
    ['tombstone true', () => makePub(makePrior(), undefined, { tombstone: true })],
    ['sequence zero', () => makePub(makePrior(), undefined, { sequence: '0' })],
    ['sequence padded', () => makePub(makePrior(), undefined, { sequence: '010' })],
    ['non-uuid tx', () => makePub(makePrior(), undefined, { transactionId: 'op-123' })],
    ['uppercase reqDigest', () => makePub(makePrior(), undefined, { requestDigest: 'B'.repeat(64) })],
    ['empty incarnation', () => makePub(makePrior(), undefined, { sourceIncarnation: '' })],
    ['null op', () => makePub(makePrior(), undefined, { projectedOperation: null })],
    ['wrong op kind', () => { const p = makePub(makePrior()); p.projectedOperation.kind = 'patch'; return p; }],
    ['wrong op workflow', () => { const p = makePub(makePrior()); p.projectedOperation.workflow = 'length_record'; return p; }],
    ['preimagePresent false', () => { const p = makePub(makePrior()); p.projectedOperation.preimagePresent = false; return p; }],
    ['non-successor version', () => { const p = makePub(makePrior()); p.projectedOperation.toVersion = '5'; return p; }],
    ['fromVersion zero', () => { const p = makePub(makePrior()); p.projectedOperation.fromVersion = '0'; return p; }],
    ['postimageSize mismatch', () => { const p = makePub(makePrior()); p.projectedOperation.postimageSize = '999'; return p; }],
    ['postimageHash mismatch', () => { const p = makePub(makePrior()); p.projectedOperation.postimageHash = 'f'.repeat(64); return p; }],
    ['pub hash mismatch', () => makePub(makePrior(), undefined, { hash: 'f'.repeat(64) })],
    ['non-base64 projectedBytes', () => makePub(makePrior(), undefined, { projectedBytes: 'not-base64!' })],
    ['invalid native doc', () => makePub(makePrior(), { version: 2, residents: {} })]
  ];

  test.each(INVALID_PUB_CASES)('differential publication refusal: %s', (_name, buildPub) => {
    const badPub = buildPub();
    let baseErr, newErr;
    try { baseLengthPolicy.validateLengthPreferencePublication(badPub); } catch (e) { baseErr = e; }
    try { lengthPolicy.validateLengthPreferencePublication(badPub); } catch (e) { newErr = e; }
    expect(baseErr).toBeDefined();
    expect(newErr).toBeDefined();
    expect(newErr.code).toBe(baseErr.code);
  });

  const INVALID_WIRE_CASES = [
    ['bad key', (pub, pr) => ({ pub, prior: pr, key: `N:${TID}/other` })],
    ['bad normalized path', (pub, pr) => ({ pub, prior: pr, normalized: `${TID}/other` })],
    ['null prior', (pub) => ({ pub, prior: null })],
    ['prior root R', (pub, pr) => ({ pub, prior: { ...pr, root: 'R' } })],
    ['rawSize mismatch', (pub, pr) => { pr.rawSize = '999'; return { pub, prior: pr }; }],
    ['bytes not buffer', (pub, pr) => { pr.bytes = pr.bytes.toString('utf8'); return { pub, prior: pr }; }],
    ['media not null', (pub, pr) => { pr.media = {}; return { pub, prior: pr }; }],
    ['prior version mismatch', (pub, pr) => { pr.preferenceVersion = '9'; return { pub, prior: pr }; }],
    ['preimageHash mismatch', (pub, pr) => { pr.bytes = Buffer.from('{"version":1,"residents":{}}\n'); return { pub, prior: pr }; }],
    ['afterVersion zero', (pub, pr) => ({ pub, prior: pr, after: '0' })],
    ['afterVersion padded', (pub, pr) => ({ pub, prior: pr, after: '04' })],
    ['afterVersion float', (pub, pr) => ({ pub, prior: pr, after: 1.5 })],
    ['bad seal', (pub, pr) => ({ pub, prior: pr, seal: 'NOT_HEX_'.repeat(8) })]
  ];

  test.each(INVALID_WIRE_CASES)('differential wire conversion refusal: %s', (_name, mutate) => {
    const key = `N:${TID}/care/resident-length-preferences.json`;
    const norm = `${TID}/care/resident-length-preferences.json`;

    const prBase = makePrior();
    const pubBase = makePub(prBase);
    const stateBase = new Map([[key, prBase]]);
    const argsBase = mutate(pubBase, prBase);
    const snapBase = Buffer.isBuffer(prBase.bytes) ? Buffer.from(prBase.bytes) : null;

    let baseErr;
    try {
      baseLengthWire.convertLengthPreferenceNative(
        argsBase.pub, stateBase, argsBase.seal || SEAL, argsBase.key || key,
        argsBase.normalized || norm, argsBase.prior, argsBase.after || '3'
      );
    } catch (e) { baseErr = e; }

    const prNew = makePrior();
    const pubNew = makePub(prNew);
    const stateNew = new Map([[key, prNew]]);
    const argsNew = mutate(pubNew, prNew);
    const snapNew = Buffer.isBuffer(prNew.bytes) ? Buffer.from(prNew.bytes) : null;

    let newErr;
    try {
      lengthWire.convertLengthPreferenceNative(
        argsNew.pub, stateNew, argsNew.seal || SEAL, argsNew.key || key,
        argsNew.normalized || norm, argsNew.prior, argsNew.after || '3'
      );
    } catch (e) { newErr = e; }

    expect(baseErr).toBeDefined();
    expect(newErr).toBeDefined();
    expect(newErr.code).toBe(baseErr.code);

    expect(stateBase.size).toBe(1);
    expect(stateNew.size).toBe(1);
    expect(stateBase.get(key)).toBe(prBase);
    expect(stateNew.get(key)).toBe(prNew);
    if (snapBase) expect(prBase.bytes.equals(snapBase)).toBe(true);
    if (snapNew) expect(prNew.bytes.equals(snapNew)).toBe(true);
  });
});

describe('BW-C20 closed family policy controls across length and weight-unit', () => {
  test('rejects raw request carrying a family property', () => {
    const rawWithFamily = {
      workflow: 'weight_unit_preference',
      operationId: OP_ID,
      terrariumId: TID,
      residentId: 'resident-w',
      body: { context_epoch: EPOCH, unit: 'g' },
      family: 'weight-unit'
    };
    expectCode(() => weightPolicy.validateWeightPreferenceRequest(rawWithFamily), 'WEIGHT_UNIT_PREFERENCE_REQUEST');
    expectCode(() => lengthPolicy.validateLengthPreferenceRequest({
      workflow: 'length_preference',
      operationId: OP_ID,
      terrariumId: TID,
      residentId: 'resident-l',
      body: { context_epoch: EPOCH, unit: 'cm' },
      family: 'length'
    }), 'LENGTH_PREFERENCE_REQUEST');
  });

  test('rejects operation_id in body for both length and weight-unit', () => {
    const badWeightReq = {
      workflow: 'weight_unit_preference',
      operationId: OP_ID,
      terrariumId: TID,
      residentId: 'resident-w',
      body: { context_epoch: EPOCH, unit: 'kg', operation_id: OP_ID }
    };
    expectCode(() => weightPolicy.validateWeightPreferenceRequest(badWeightReq), 'WEIGHT_UNIT_PREFERENCE_REQUEST_BODY');

    const badLengthReq = {
      workflow: 'length_preference',
      operationId: OP_ID,
      terrariumId: TID,
      residentId: 'resident-l',
      body: { context_epoch: EPOCH, unit: 'mm', operation_id: OP_ID }
    };
    expectCode(() => lengthPolicy.validateLengthPreferenceRequest(badLengthReq), 'LENGTH_PREFERENCE_REQUEST_BODY');
  });

  test('request validation enforces family-specific workflows and units', () => {
    const validWeight = {
      workflow: 'weight_unit_preference',
      operationId: OP_ID,
      terrariumId: TID,
      residentId: 'resident-w',
      body: { context_epoch: EPOCH, unit: 'oz' }
    };
    expect(weightPolicy.validateWeightPreferenceRequest(validWeight)).toBe(true);

    // Mismatched workflow
    expectCode(() => weightPolicy.validateWeightPreferenceRequest({
      ...validWeight, workflow: 'length_preference'
    }), 'WEIGHT_UNIT_PREFERENCE_REQUEST_WORKFLOW');

    // Mismatched unit (mm in weight request)
    expectCode(() => weightPolicy.validateWeightPreferenceRequest({
      ...validWeight, body: { context_epoch: EPOCH, unit: 'mm' }
    }), 'WEIGHT_UNIT_PREFERENCE_REQUEST_BODY');

    // Mismatched unit (kg in length request)
    expectCode(() => lengthPolicy.validateLengthPreferenceRequest({
      workflow: 'length_preference',
      operationId: OP_ID,
      terrariumId: TID,
      residentId: 'resident-l',
      body: { context_epoch: EPOCH, unit: 'kg' }
    }), 'LENGTH_PREFERENCE_REQUEST_BODY');
  });

  test('path pattern discriminator cleanly isolates families', () => {
    const lengthPath = `${TID}/care/resident-length-preferences.json`;
    const weightPath = `${TID}/care/resident-weight-preferences.json`;

    expect(lengthPolicy.isLengthPreferencePath(lengthPath)).toBe(true);
    expect(lengthPolicy.isLengthPreferencePath(weightPath)).toBe(false);

    expect(weightPolicy.isWeightPreferencePath(weightPath)).toBe(true);
    expect(weightPolicy.isWeightPreferencePath(lengthPath)).toBe(false);

    for (const bad of [
      `${TID}/care/resident-weights.jsonl`,
      `${TID}/care/resident-lengths.jsonl`,
      `../${weightPath}`,
      `/care/resident-weight-preferences.json`,
      `${TID}/resident-weight-preferences.json`
    ]) {
      expect(weightPolicy.isWeightPreferencePath(bad)).toBe(false);
      expect(lengthPolicy.isLengthPreferencePath(bad)).toBe(false);
    }
  });

  test('canonical request digests use distinct request kinds per family', () => {
    const wReq = {
      workflow: 'weight_unit_preference',
      operationId: OP_ID,
      terrariumId: TID,
      residentId: 'res-1',
      body: { context_epoch: EPOCH, unit: 'g' }
    };
    const lReq = {
      workflow: 'length_preference',
      operationId: OP_ID,
      terrariumId: TID,
      residentId: 'res-1',
      body: { context_epoch: EPOCH, unit: 'mm' }
    };

    const wDigest = weightPolicy.canonicalWeightPreferenceRequestDigest(wReq);
    const lDigest = lengthPolicy.canonicalLengthPreferenceRequestDigest(lReq);

    expect(wDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(lDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(wDigest).not.toBe(lDigest);
  });
});
