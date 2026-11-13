'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { auditWriterDispositions } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions');
const {
  sourceContractInventory,
  computeSourceContractBindings,
  assertSourceContractBindings
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-contract');
const {
  AUDIT_LIMITS,
  EXPECTED_REVIEWED_DIGEST_TUPLES,
  REVIEWED_SELECTION_FLAGS
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-data');
const { REVIEWED_AUTH_SOURCE_DESCENDANT } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-c07-source-descendant');
const FROZEN_E590 = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/bw-c20-source-contract-e590.json'), 'utf8'));
const CURRENT_INVENTORY_FIXTURE = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/bw-c20-care-executable-suffix-current.json'), 'utf8'));

const REPO_ROOT = path.resolve(__dirname, '..');
const DURABLE_ROOT = path.resolve(REPO_ROOT, 'tools/blue-whale/bw-c20-durable-admission');
const FROZEN_BYTES_CACHE = new Map();
const GIT_ENV = { PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0' };
const STREAM_RELATIVE = CURRENT_INVENTORY_FIXTURE.approvedDescendant.relativePath;
const STREAM_CONTRACT_FIELD = category => `${category}ContractDigest`;
const sha256Bytes = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const sha256Json = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');

function inventoryPathToRepoRelative(relative) {
  const absolute = path.resolve(DURABLE_ROOT, relative);
  const repoRelative = path.relative(REPO_ROOT, absolute).split(path.sep).join('/');
  if (!repoRelative || repoRelative === '..' || repoRelative.startsWith('../') || path.isAbsolute(repoRelative)) {
    throw new Error(`Frozen inventory path escapes repository: ${relative}`);
  }
  return repoRelative;
}

function readFrozenBytes(relative, expected) {
  if (!expected || !/^[a-f0-9]{64}$/.test(expected.sha256) || !Number.isSafeInteger(expected.size) || expected.size < 0) {
    throw new Error(`Missing or malformed frozen byte metadata for ${relative}`);
  }
  const cacheKey = `${relative}\0${expected.sha256}\0${expected.size}`;
  if (FROZEN_BYTES_CACHE.has(cacheKey)) return FROZEN_BYTES_CACHE.get(cacheKey);

  const absolute = path.resolve(REPO_ROOT, relative);
  const repoRelative = path.relative(REPO_ROOT, absolute).split(path.sep).join('/');
  if (!repoRelative || repoRelative === '..' || repoRelative.startsWith('../') || path.isAbsolute(repoRelative)) {
    throw new Error(`Frozen source path escapes repository: ${relative}`);
  }
  let current = null;
  try {
    const stat = fs.lstatSync(absolute);
    if (stat.isFile() && !stat.isSymbolicLink()) current = fs.readFileSync(absolute);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const matches = bytes => Buffer.isBuffer(bytes) && bytes.length === expected.size && sha256Bytes(bytes) === expected.sha256;
  if (matches(current)) {
    FROZEN_BYTES_CACHE.set(cacheKey, current);
    return current;
  }

  const historical = execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', 'show', `${FROZEN_E590.historicalCommit}:${repoRelative}`], {
    cwd: REPO_ROOT, encoding: null, maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], env: GIT_ENV
  });
  if (!matches(historical)) throw new Error(`Historical Git blob does not match frozen bytes for ${repoRelative}`);
  FROZEN_BYTES_CACHE.set(cacheKey, historical);
  return historical;
}

function readFrozenContractBytes(relative) {
  const repoRelative = inventoryPathToRepoRelative(relative);
  const metadata = FROZEN_E590.inputs[repoRelative];
  if (!metadata) throw new Error(`Source-contract input is not in the frozen e590 inventory: ${repoRelative}`);
  return readFrozenBytes(repoRelative, metadata);
}

function readFrozenSourceBytes(relative) {
  const metadata = FROZEN_E590.sourceFiles[relative];
  if (!metadata) throw new Error(`Historical source file is not frozen: ${relative}`);
  return readFrozenBytes(relative, metadata);
}

function contractDigestsFromInventory(inventory, readBytes = readFrozenContractBytes) {
  const digests = {};
  for (const [kind, listed] of Object.entries(inventory)) {
    if (!Array.isArray(listed)) throw new Error(`Invalid frozen source inventory for ${kind}`);
    const hash = crypto.createHash('sha256');
    hash.update(`bw-c20-source-contract:${kind}:v1\n`);
    for (const relative of [...new Set(listed)]) {
      const bytes = readBytes(relative);
      if (!Buffer.isBuffer(bytes)) throw new Error(`Frozen source reader did not return bytes for ${relative}`);
      // Canonical JSON sorts the record keys as `path`, `size`.
      const record = Buffer.from(`{"path":${JSON.stringify(relative)},"size":${bytes.length}}`, 'utf8');
      const length = Buffer.alloc(8);
      length.writeBigUInt64BE(BigInt(record.length));
      hash.update(length).update(record).update(bytes);
    }
    digests[`${kind}ContractDigest`] = hash.digest('hex');
  }
  return digests;
}

function frozenCurrentInventory(selectionKey) {
  const historical = FROZEN_E590.selections[selectionKey];
  const additions = CURRENT_INVENTORY_FIXTURE.selectionCategories[selectionKey];
  if (!historical || !additions) throw new Error(`Missing frozen current-selection inventory: ${selectionKey}`);
  const inventory = Object.fromEntries(Object.entries(historical.inventory).map(([category, files]) => [category, [...files]]));
  for (const [category, transition] of Object.entries(additions)) {
    const files = inventory[category];
    if (!files || files.length !== transition.historicalCount ||
        transition.index < 0 || transition.index > files.length || files[transition.index - 1] !== transition.insertAfter) {
      throw new Error(`Frozen insertion position does not match historical ${selectionKey}.${category}`);
    }
    files.splice(transition.index, 0, STREAM_RELATIVE);
    if (files.length !== transition.currentCount || sha256Json(files) !== transition.currentSha256) {
      throw new Error(`Frozen current inventory digest mismatch for ${selectionKey}.${category}`);
    }
  }
  return inventory;
}

const PREVIOUS_REVIEWED_DIGESTS = Object.freeze({
  v6: { authContractDigest: '4ccd91c544068eb7185d9075d3d7f9f28ce24ccad072c0cd4bc99b5f47df0dc6' },
  v6_birth: { authContractDigest: '4ccd91c544068eb7185d9075d3d7f9f28ce24ccad072c0cd4bc99b5f47df0dc6' },
  v7: { careContractDigest: '9c5d566f4fabdf3ef96ef6e937d6f12be3adc1cb5207ec97292cc40906d4bcba' },
  v8: { careContractDigest: '3b1caba991623b74d8b61b176d4df6877be1db4a782c9d8f65156a3f677b1735' },
  v9: { careContractDigest: '689f5e2b9466c6a74665d9b81a2c88e04632843b4a9687dcc6d8f1dac625cd3c' },
  v10: { careContractDigest: '8c4bfa3e818ca3da6e8e396e7d8a5b3b53e52f4ca727f4ffdc6544fd9da022a9' },
  v11_weight_preference: { careContractDigest: 'afca210ca6bd0c98b2cbb76a27206c213f0a186f6ee87c623481e8b4846174ea' }
});

const HISTORICAL_9152_SOURCE_HASHES = Object.freeze({
  'lib/source-ownership.js': 'b7b46b296f8e14c1ef94c92f006b701e4bfed82235351821463c8ae44eeedb85',
  'package.json': 'd44e7250f3ccf7d352fc3040397a842d70f8a7c07f7303e97105673bb7b32ed7',
  'lib/authorization.js': '608835889404b3bc04c958aa724abbe67c0be7be80a8df22a0a4bc8ade424063',
  'lib/arcadia-contract.json': '38e7a0fdb3b129e0ba3b2b2431b81a90bd2d6122adb94486e57256b48d3c6069'
});

const PREVIOUS_8614_SOURCE_HASHES = Object.freeze({
  'lib/source-ownership.js': 'ce0c401a78619a26508ce4d0bb3fba8133f86d4ef50d2e691b134a59ae8900e5',
  'package.json': 'd44e7250f3ccf7d352fc3040397a842d70f8a7c07f7303e97105673bb7b32ed7',
  'lib/authorization.js': '608835889404b3bc04c958aa724abbe67c0be7be80a8df22a0a4bc8ade424063',
  'lib/arcadia-contract.json': '38e7a0fdb3b129e0ba3b2b2431b81a90bd2d6122adb94486e57256b48d3c6069'
});

const C07_AUTH_DESCENDANT = JSON.parse(fs.readFileSync(path.resolve(__dirname,
  'fixtures/bw-c20-c07-authorization-source-descendant.json'), 'utf8'));
const AUTH_SOURCE_RELATIVE = '../../../lib/authorization.js';

const PRIOR_CARE_DIGESTS = Object.freeze({
  v7: '755f6477d7bf604dca3d503b872b792b99508d6f370705560ee13a1e0072b8cd',
  v8: '4bd8d8a2ba57e91aea201d967e9aaf54a357ce9808e344ec3492c7e8652f6ded',
  v9: 'd73c332b63f47a82f374a6bb3216710afbb8a3b7a244fb45616606af8c793e0d',
  v10: 'a2038e9130208011a1857fb3a794c3486faea543a265c29129a23dff0d5f7e7d',
  v11_weight_preference: '1d4e5ef34d571813fa2819a120d132b649739eb263d4ff47ec71511f88d6786a'
});

function reviewedRevisionSourceBytes(revision, expectedHashes) {
  const bytes = new Map();
  for (const [file, digest] of Object.entries(expectedHashes)) {
    const blob = execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', 'show', `${revision}:${file}`], {
      cwd: REPO_ROOT, encoding: null, maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
      env: GIT_ENV
    });
    expect(sha256Bytes(blob)).toBe(digest);
    bytes.set(path.resolve(REPO_ROOT, file), blob);
  }
  return bytes;
}

describe('BW-C20 Keeper source bindings canary verification', () => {
  test('e590 historical inventories, source bytes, and complete tuples remain frozen', () => {
    expect(FROZEN_E590.historicalCommit).toBe('e590b9e4b061ef378355cd64ed11f216f401648f');
    expect(CURRENT_INVENTORY_FIXTURE.historicalCommit).toBe(FROZEN_E590.historicalCommit);
    expect(Object.keys(FROZEN_E590.selections)).toEqual(Object.keys(REVIEWED_SELECTION_FLAGS));

    for (const [file, metadata] of Object.entries(FROZEN_E590.sourceFiles)) {
      const bytes = readFrozenSourceBytes(file);
      expect(bytes.length).toBe(metadata.size);
      expect(sha256Bytes(bytes)).toBe(metadata.sha256);
    }

    for (const [key, flags] of Object.entries(REVIEWED_SELECTION_FLAGS)) {
      const historical = FROZEN_E590.selections[key];
      expect(historical.flags).toEqual(flags);
      const digests = contractDigestsFromInventory(historical.inventory);
      expect({ contractVersion: historical.tuple.contractVersion, ...digests }).toEqual(historical.tuple);
    }
    expect(() => readFrozenContractBytes('../../../lib/unlisted-source-contract-input.js'))
      .toThrow(/not in the frozen e590 inventory/);
  });

  test('9152 and 8614 UI overlays retain their reviewed historical seven-field transition on e590 inventories', () => {
    const historical9152 = reviewedRevisionSourceBytes('9152f2692a90eaa13186067bdc47504f748ba0cc', HISTORICAL_9152_SOURCE_HASHES);
    const previous8614 = reviewedRevisionSourceBytes('8614c0b0c3c653dba3f6e95b94b30a084615dae6', PREVIOUS_8614_SOURCE_HASHES);
    const readWith = sourceBytes => relative => sourceBytes.get(path.resolve(REPO_ROOT, inventoryPathToRepoRelative(relative))) ||
      readFrozenContractBytes(relative);
    const changedFrom8614 = [];
    const changedFrom9152 = [];

    for (const [key, flags] of Object.entries(REVIEWED_SELECTION_FLAGS)) {
      const frozen = FROZEN_E590.selections[key];
      expect(frozen.flags).toEqual(flags);
      const previousTuple = { ...frozen.tuple, ...(PREVIOUS_REVIEWED_DIGESTS[key] || {}) };
      const historicalTuple = { ...previousTuple, ...(PRIOR_CARE_DIGESTS[key] ? { careContractDigest: PRIOR_CARE_DIGESTS[key] } : {}) };
      const previousDigests = contractDigestsFromInventory(frozen.inventory, readWith(previous8614));
      const historicalDigests = contractDigestsFromInventory(frozen.inventory, readWith(historical9152));
      const computedPrevious = { contractVersion: frozen.tuple.contractVersion, ...previousDigests };
      const computedHistorical = { contractVersion: frozen.tuple.contractVersion, ...historicalDigests };
      expect(computedPrevious).toEqual(previousTuple);
      expect(computedHistorical).toEqual(historicalTuple);

      for (const field of Object.keys(frozen.tuple).filter(name => name !== 'contractVersion')) {
        if (previousTuple[field] !== frozen.tuple[field]) changedFrom8614.push(`${key}.${field}`);
        if (historicalTuple[field] !== previousTuple[field]) changedFrom9152.push(`${key}.${field}`);
      }
    }

    expect(changedFrom8614.sort()).toEqual([
      'v6.authContractDigest',
      'v6_birth.authContractDigest',
      'v7.careContractDigest',
      'v8.careContractDigest',
      'v9.careContractDigest',
      'v10.careContractDigest',
      'v11_weight_preference.careContractDigest'
    ].sort());
    expect(changedFrom9152.sort()).toEqual([
      'v7.careContractDigest',
      'v8.careContractDigest',
      'v9.careContractDigest',
      'v10.careContractDigest',
      'v11_weight_preference.careContractDigest'
    ].sort());
  });

  test('current 15 source tuples match an independent e590-graph plus one-descendant digest oracle', () => {
    expect(Object.keys(CURRENT_INVENTORY_FIXTURE.selectionCategories)).toEqual(Object.keys(REVIEWED_SELECTION_FLAGS));
    expect(CURRENT_INVENTORY_FIXTURE.historicalSuffix.entries).toEqual(FROZEN_E590.historicalCareSuffix.entries);
    expect(CURRENT_INVENTORY_FIXTURE.historicalSuffix.moduleSha256).toBe(FROZEN_E590.historicalCareSuffix.moduleSha256);
    expect(CURRENT_INVENTORY_FIXTURE.currentCareSuffix.entries).toEqual([
      ...FROZEN_E590.historicalCareSuffix.entries,
      CURRENT_INVENTORY_FIXTURE.approvedDescendant.relativePath
    ]);

    expect(C07_AUTH_DESCENDANT.reviewId).toBe(REVIEWED_AUTH_SOURCE_DESCENDANT.reviewId);
    expect(C07_AUTH_DESCENDANT.affectedSelections).toEqual(REVIEWED_AUTH_SOURCE_DESCENDANT.affectedSelections);
    expect(C07_AUTH_DESCENDANT.affectedTupleFields).toEqual([
      'v6.authContractDigest', 'v6_birth.authContractDigest',
      'v7.careContractDigest', 'v8.careContractDigest', 'v9.careContractDigest',
      'v10.careContractDigest', 'v11_weight_preference.careContractDigest'
    ]);
    const baselineSource = C07_AUTH_DESCENDANT.reviewScope;
    const baselineAuthBytes = execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', 'show',
      `${baselineSource.baselineCommit}:${baselineSource.baselineFile}`], {
      cwd: REPO_ROOT, encoding: null, maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], env: GIT_ENV
    });
    const currentAuthBytes = fs.readFileSync(path.resolve(REPO_ROOT, baselineSource.currentFile));
    const gitBlob = bytes => execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', 'hash-object', '--stdin'], {
      cwd: REPO_ROOT, input: bytes, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], env: GIT_ENV
    }).trim();
    expect(baselineAuthBytes.length).toBe(baselineSource.baselineSize);
    expect(sha256Bytes(baselineAuthBytes)).toBe(baselineSource.baselineSourceSha256);
    expect(gitBlob(baselineAuthBytes)).toBe(baselineSource.baselineGitBlob);
    expect(currentAuthBytes.length).toBe(baselineSource.currentSize);
    expect(sha256Bytes(currentAuthBytes)).toBe(baselineSource.currentSourceSha256);
    expect(gitBlob(currentAuthBytes)).toBe(baselineSource.currentGitBlob);
    const insertion = C07_AUTH_DESCENDANT.authorizedPolicyAddition.exactSourceInsertion;
    const insertionOffset = currentAuthBytes.indexOf(Buffer.from(insertion));
    expect(insertionOffset).toBeGreaterThanOrEqual(0);
    expect(currentAuthBytes.indexOf(Buffer.from(insertion), insertionOffset + 1)).toBe(-1);
    expect(Buffer.concat([currentAuthBytes.subarray(0, insertionOffset),
      currentAuthBytes.subarray(insertionOffset + Buffer.byteLength(insertion))])).toEqual(baselineAuthBytes);

    const changedTupleFields = [], historicalStreamFields = [], distinctInputs = new Set();
    for (const [key, flags] of Object.entries(REVIEWED_SELECTION_FLAGS)) {
      const options = Object.fromEntries(flags.map(flag => [flag, true]));
      const expectedInventory = frozenCurrentInventory(key);
      expect(sourceContractInventory(options)).toEqual(expectedInventory);
      Object.values(expectedInventory).flat().forEach(relative => distinctInputs.add(relative));
      const preC07Digests = contractDigestsFromInventory(expectedInventory, relative => relative === AUTH_SOURCE_RELATIVE
        ? baselineAuthBytes
        : fs.readFileSync(path.resolve(REPO_ROOT, inventoryPathToRepoRelative(relative))));
      const preC07Tuple = { contractVersion: FROZEN_E590.selections[key].tuple.contractVersion, ...preC07Digests };
      expect(preC07Tuple).toEqual(EXPECTED_REVIEWED_DIGEST_TUPLES[key]);
      for (const field of Object.keys(preC07Tuple).filter(name => name !== 'contractVersion')) {
        if (preC07Tuple[field] !== FROZEN_E590.selections[key].tuple[field]) historicalStreamFields.push(`${key}.${field}`);
      }
      const currentDigests = contractDigestsFromInventory(expectedInventory, relative =>
        fs.readFileSync(path.resolve(REPO_ROOT, inventoryPathToRepoRelative(relative))));
      const expectedTuple = C07_AUTH_DESCENDANT.affectedSelections[key] || EXPECTED_REVIEWED_DIGEST_TUPLES[key];
      const oracleTuple = { contractVersion: FROZEN_E590.selections[key].tuple.contractVersion, ...currentDigests };
      expect(oracleTuple).toEqual(expectedTuple);

      const testIo = { readSourceBytes: (_relative, absolute) => fs.readFileSync(absolute) };
      const computed = computeSourceContractBindings(options, testIo);
      const computedTuple = {
        contractVersion: computed.contractVersion,
        ...Object.fromEntries(Object.entries(computed).filter(([field]) => field.endsWith('ContractDigest')))
      };
      expect(computedTuple).toEqual(oracleTuple);

      for (const field of Object.keys(oracleTuple).filter(name => name !== 'contractVersion')) {
        if (oracleTuple[field] !== preC07Tuple[field]) changedTupleFields.push(`${key}.${field}`);
      }

      const audit = auditWriterDispositions({ options });
      expect(audit.valid).toBe(true);
      expect(audit.selection.reviewed).toBe(true);
      expect(audit.selection.contractDigests).toEqual(Object.fromEntries(
        Object.entries(expectedTuple).filter(([field]) => field.endsWith('ContractDigest'))
      ));
      expect(audit.selection.matchedReviewBasis).toEqual(C07_AUTH_DESCENDANT.affectedSelections[key]
        ? { label: 'reviewed-source-descendant', reviewId: C07_AUTH_DESCENDANT.reviewId }
        : { label: 'retained-reviewed-baseline', reviewId: 'd51541525ffacb99e16b13dbe84ae42ea1b38dac' });
      expect(audit.issues).toEqual([]);
      expect(audit.unknownClaims).toEqual([]);
      expect(audit.evidenceLevel).toBe('static-source-audit');
      expect(audit.limits).toEqual(AUDIT_LIMITS);
      expect(audit.selection.careWorkflows).toEqual(computed.careWorkflows || null);
      const careFacets = audit.rows.flatMap(row => row.facets).filter(facet => facet.careWorkflow);
      expect(careFacets.every(facet => options.careEnabled || facet.selected === false)).toBe(true);
    }

    const retainedStreamFields = Object.entries(CURRENT_INVENTORY_FIXTURE.selectionCategories).flatMap(([key, categories]) =>
      Object.keys(categories).map(category => `${key}.${STREAM_CONTRACT_FIELD(category)}`));
    expect(historicalStreamFields.sort()).toEqual(retainedStreamFields.sort());
    expect(changedTupleFields.sort()).toEqual(C07_AUTH_DESCENDANT.affectedTupleFields.slice().sort());
    expect(distinctInputs.size).toBe(334);
  });

  test('stream-byte tampering mismatches each selected current category binding and no unrelated digest', () => {
    for (const [key, flags] of Object.entries(REVIEWED_SELECTION_FLAGS)) {
      const affectedCategories = Object.keys(CURRENT_INVENTORY_FIXTURE.selectionCategories[key]);
      if (!affectedCategories.length) continue;
      const options = Object.fromEntries(flags.map(flag => [flag, true]));
      const readCurrent = { readSourceBytes: (_relative, absolute) => fs.readFileSync(absolute) };
      const readTampered = { readSourceBytes: (relative, absolute) => {
        const bytes = fs.readFileSync(absolute);
        return relative === STREAM_RELATIVE ? Buffer.concat([bytes, Buffer.from('\n// controlled stream byte tamper\n')]) : bytes;
      } };
      const current = computeSourceContractBindings(options, readCurrent);
      const tampered = computeSourceContractBindings(options, readTampered);
      const affectedFields = new Set(affectedCategories.map(STREAM_CONTRACT_FIELD));
      for (const field of Object.keys(current).filter(name => name.endsWith('ContractDigest'))) {
        if (affectedFields.has(field)) expect(tampered[field]).not.toBe(current[field]);
        else expect(tampered[field]).toBe(current[field]);
      }
      expect(() => assertSourceContractBindings(current, readTampered))
        .toThrow(expect.objectContaining({ code: 'SOURCE_CONTRACT_MISMATCH' }));
      expect(tampered.contractVersion).toBe(current.contractVersion);
      expect(tampered.enabledCohorts).toEqual(current.enabledCohorts);
    }
  });

  test.each(Object.entries(PRIOR_CARE_DIGESTS))('refreshed synthetic %s tuple passes while its prior care digest remains rejected', (key, priorCareDigest) => {
    const options = Object.fromEntries(REVIEWED_SELECTION_FLAGS[key].map(flag => [flag, true]));
    const current = computeSourceContractBindings(options);
    expect(assertSourceContractBindings(current)).toEqual(current);
    expect(() => assertSourceContractBindings({ ...current, careContractDigest: priorCareDigest }))
      .toThrow(expect.objectContaining({ code: 'SOURCE_CONTRACT_MISMATCH' }));
  });

  test('negative canary: otherwise valid v6 and v6_birth bindings remain invalid when only auth digest is altered', () => {
    const v6Options = [
      { continuityEnabled: true, reservedPublication: true, authOutboxEnabled: true },
      { continuityEnabled: true, reservedPublication: true, authOutboxEnabled: true, birthEnabled: true }
    ];
    const originalDigests = new Map();
    for (const options of v6Options) {
      const positiveRes = auditWriterDispositions({ options });
      expect(positiveRes.valid).toBe(true);
      expect(positiveRes.selection.reviewed).toBe(true);
      expect(positiveRes.issues).toHaveLength(0);
      const key = options.birthEnabled ? 'v6_birth' : 'v6';
      expect(positiveRes.selection.contractDigests.authContractDigest)
        .toBe(C07_AUTH_DESCENDANT.affectedSelections[key].authContractDigest);
      expect(positiveRes.selection.matchedReviewBasis).toEqual({
        label: 'reviewed-source-descendant', reviewId: C07_AUTH_DESCENDANT.reviewId
      });
      originalDigests.set(key, positiveRes.selection.contractDigests);
    }
    const originalReadFileSync = fs.readFileSync.bind(fs);
    const readSpy = jest.spyOn(fs, 'readFileSync').mockImplementation((targetPath, ...args) => {
      if (typeof targetPath === 'string' && targetPath.endsWith('lib/authorization.js')) {
        const content = originalReadFileSync(targetPath, ...args);
        return Buffer.concat([Buffer.from(content), Buffer.from('\n// tampered auth digest canary\n')]);
      }
      return originalReadFileSync(targetPath, ...args);
    });

    try {
      for (const options of v6Options) {
        const res = auditWriterDispositions({ options });
        expect(res.valid).toBe(false);
        expect(res.selection.reviewed).toBe(false);
        expect(res.issues).toContainEqual(expect.stringMatching(/Contract selection or complete digest tuple is not the reviewed baseline/));
        const bindings = computeSourceContractBindings(options);
        const key = options.birthEnabled ? 'v6_birth' : 'v6';
        expect(res.selection.contractDigests.authContractDigest).toBe(bindings.authContractDigest);
        expect(res.selection.contractDigests.authContractDigest)
          .not.toBe(originalDigests.get(key).authContractDigest);
        expect(res.selection.contractDigests.projectionContractDigest).toBe(bindings.projectionContractDigest);
        expect(res.selection.contractDigests.ledgerContractDigest).toBe(bindings.ledgerContractDigest);
        expect(res.selection.contractDigests.writersContractDigest).toBe(bindings.writersContractDigest);
        expect(res.selection.contractDigests.continuityContractDigest).toBe(bindings.continuityContractDigest);
        expect(res.selection.contractDigests.reservedContractDigest).toBe(bindings.reservedContractDigest);
        if (options.birthEnabled) {
          expect(res.selection.contractDigests.birthContractDigest).toBe(bindings.birthContractDigest);
        } else {
          expect(res.selection.contractDigests.birthContractDigest).toBeUndefined();
          expect(bindings.birthContractDigest).toBeUndefined();
        }
      }
    } finally {
      readSpy.mockRestore();
    }
  });

  test('negative canaries: all five care selections remain invalid when auth or arcadia source inputs drift', () => {
    const careSelections = [
      { key: 'v7', options: { careEnabled: true } },
      { key: 'v8', options: { careEnabled: true, lengthEnabled: true } },
      { key: 'v9', options: { careEnabled: true, lengthEnabled: true, lengthPreferenceEnabled: true } },
      { key: 'v10', options: { careEnabled: true, lengthEnabled: true, lengthPreferenceEnabled: true, continuityEnabled: true, careContinuityEnabled: true } },
      { key: 'v11_weight_preference', options: { careEnabled: true, weightPreferenceEnabled: true } }
    ];

    const originalDigests = new Map();
    for (const sel of careSelections) {
      const positiveRes = auditWriterDispositions({ options: sel.options });
      expect(positiveRes.valid).toBe(true);
      expect(positiveRes.selection.reviewed).toBe(true);
      expect(positiveRes.issues).toHaveLength(0);
      expect(positiveRes.selection.contractDigests.careContractDigest)
        .toBe(C07_AUTH_DESCENDANT.affectedSelections[sel.key].careContractDigest);
      originalDigests.set(sel.key, positiveRes.selection.contractDigests);
    }

    const driftTargets = [
      { fileSuffix: 'lib/authorization.js', tamperedBytes: Buffer.from('\n// tampered auth care canary\n') },
      { fileSuffix: 'lib/arcadia-contract.json', tamperedBytes: Buffer.from('\n// tampered arcadia care canary\n') }
    ];

    for (const target of driftTargets) {
      const originalReadFileSync = fs.readFileSync.bind(fs);
      const readSpy = jest.spyOn(fs, 'readFileSync').mockImplementation((targetPath, ...args) => {
        if (typeof targetPath === 'string' && targetPath.endsWith(target.fileSuffix)) {
          const content = originalReadFileSync(targetPath, ...args);
          return Buffer.concat([Buffer.from(content), target.tamperedBytes]);
        }
        return originalReadFileSync(targetPath, ...args);
      });

      try {
        for (const sel of careSelections) {
          const res = auditWriterDispositions({ options: sel.options });
          expect(res.valid).toBe(false);
          expect(res.selection.reviewed).toBe(false);
          expect(res.issues).toContainEqual(expect.stringMatching(/Contract selection or complete digest tuple is not the reviewed baseline/));
          const bindings = computeSourceContractBindings(sel.options);
          expect(res.selection.contractDigests.careContractDigest).toBe(bindings.careContractDigest);
          expect(res.selection.contractDigests.careContractDigest)
            .not.toBe(originalDigests.get(sel.key).careContractDigest);
          for (const [field, digest] of Object.entries(originalDigests.get(sel.key)).filter(([field]) => field !== 'careContractDigest')) {
            expect(res.selection.contractDigests[field]).toBe(digest);
          }
          expect(res.selection.contractDigests.projectionContractDigest).toBe(bindings.projectionContractDigest);
          expect(res.selection.contractDigests.ledgerContractDigest).toBe(bindings.ledgerContractDigest);
          expect(res.selection.contractDigests.writersContractDigest).toBe(bindings.writersContractDigest);
          if (sel.options.continuityEnabled) {
            expect(res.selection.contractDigests.continuityContractDigest).toBe(bindings.continuityContractDigest);
          } else {
            expect(res.selection.contractDigests.continuityContractDigest).toBeUndefined();
            expect(bindings.continuityContractDigest).toBeUndefined();
          }
        }
      } finally {
        readSpy.mockRestore();
      }
    }
  });
});
