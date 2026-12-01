'use strict';

const { installBabylonPredecessorView } = require('./helpers/blue-whale-c20-babylon-predecessor-view');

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
const { C09_AUTH_SOURCE_DESCENDANT } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-c09-source-descendant');
const { EXPERIMENTAL_AUTH_SOURCE_DESCENDANT } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-experimental-source-descendant');
const { runWithRetainedSourceView, installRetainedSourceView, loadHistorical } = require('./helpers/blue-whale-c20-retained-source-view');
const FROZEN_E590 = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/bw-c20-source-contract-e590.json'), 'utf8'));
const CURRENT_INVENTORY_FIXTURE = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/bw-c20-care-executable-suffix-current.json'), 'utf8'));
const C07_AUTH_DESCENDANT = JSON.parse(fs.readFileSync(path.resolve(__dirname,
  'fixtures/bw-c20-c07-authorization-source-descendant.json'), 'utf8'));
const C09_AUTH_DESCENDANT = JSON.parse(fs.readFileSync(path.resolve(__dirname,
  'fixtures/bw-c20-c09-authorization-source-descendant.json'), 'utf8'));

const REPO_ROOT = path.resolve(__dirname, '..');
const DURABLE_ROOT = path.resolve(REPO_ROOT, 'tools/blue-whale/bw-c20-durable-admission');
const FROZEN_BYTES_CACHE = new Map();
const GIT_ENV = { PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0' };
const STREAM_RELATIVE = CURRENT_INVENTORY_FIXTURE.approvedDescendant.relativePath;
const STREAM_CONTRACT_FIELD = category => `${category}ContractDigest`;
const sha256Bytes = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const sha256Json = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const C09_BASELINE_COMMIT = C09_AUTH_DESCENDANT.reviewScope.baselineCommit;
const C09_BASELINE_BYTES_CACHE = new Map();
const HISTORICAL_C07_AUTH_BYTES = execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', 'cat-file', 'blob',
  C07_AUTH_DESCENDANT.reviewScope.currentGitBlob], {
  cwd: REPO_ROOT, encoding: null, maxBuffer: 4 * 1024 * 1024,
  stdio: ['ignore', 'pipe', 'pipe'], env: GIT_ENV
});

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

function readC09BaselineBytes(relative) {
  const repoRelative = inventoryPathToRepoRelative(relative);
  if (!C09_BASELINE_BYTES_CACHE.has(repoRelative)) {
    const bytes = execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', 'show',
      `${C09_BASELINE_COMMIT}:${repoRelative}`], {
      cwd: REPO_ROOT, encoding: null, maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'], env: GIT_ENV
    });
    C09_BASELINE_BYTES_CACHE.set(repoRelative, bytes);
  }
  return C09_BASELINE_BYTES_CACHE.get(repoRelative);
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

function computeTupleWithSourceReader(options, readBytes) {
  const bindings = computeSourceContractBindings(options, {
    readSourceBytes: relative => readBytes(relative)
  });
  return {
    contractVersion: bindings.contractVersion,
    ...Object.fromEntries(Object.entries(bindings).filter(([field]) => field.endsWith('ContractDigest')))
  };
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

describe('BW-C20 retained Keeper source bindings canary verification', () => {
  let restoreSourceView, restorePredecessorView;
  beforeEach(() => { restorePredecessorView = installBabylonPredecessorView(); restoreSourceView = installRetainedSourceView(); });
  afterEach(() => { restoreSourceView(); restorePredecessorView(); });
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

  test('all 15 historical and C09 source tuples match the independent frozen-inventory oracle', () => {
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
    expect(C09_AUTH_DESCENDANT.reviewId).toBe(C09_AUTH_SOURCE_DESCENDANT.reviewId);
    expect(C09_AUTH_DESCENDANT.affectedSelections).toEqual(C09_AUTH_SOURCE_DESCENDANT.affectedSelections);
    expect(C09_AUTH_DESCENDANT.affectedTupleFields).toEqual(C09_AUTH_SOURCE_DESCENDANT.affectedTupleFields);
    expect(C09_AUTH_DESCENDANT.unaffectedSelections).toEqual(C09_AUTH_SOURCE_DESCENDANT.unaffectedSelections);

    const c07Source = C07_AUTH_DESCENDANT.reviewScope;
    const preC07AuthBytes = execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', 'show',
      `${c07Source.baselineCommit}:${c07Source.baselineFile}`], {
      cwd: REPO_ROOT, encoding: null, maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], env: GIT_ENV
    });
    const c07AuthBytes = HISTORICAL_C07_AUTH_BYTES;
    const c09AuthBytes = execFileSync('/usr/bin/git', ['cat-file', 'blob', C09_AUTH_DESCENDANT.reviewScope.currentGitBlob], {
      cwd: REPO_ROOT, encoding: null, maxBuffer: 4 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'], env: GIT_ENV
    });
    const c09BaselineAuthBytes = readC09BaselineBytes(AUTH_SOURCE_RELATIVE);
    const gitBlob = bytes => execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', 'hash-object', '--stdin'], {
      cwd: REPO_ROOT, input: bytes, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], env: GIT_ENV
    }).trim();
    expect(preC07AuthBytes.length).toBe(c07Source.baselineSize);
    expect(sha256Bytes(preC07AuthBytes)).toBe(c07Source.baselineSourceSha256);
    expect(gitBlob(preC07AuthBytes)).toBe(c07Source.baselineGitBlob);
    expect(c07AuthBytes.length).toBe(c07Source.currentSize);
    expect(sha256Bytes(c07AuthBytes)).toBe(c07Source.currentSourceSha256);
    expect(gitBlob(c07AuthBytes)).toBe(c07Source.currentGitBlob);
    const c07Insertion = Buffer.from(C07_AUTH_DESCENDANT.authorizedPolicyAddition.exactSourceInsertion);
    const c07InsertionOffset = c07AuthBytes.indexOf(c07Insertion);
    expect(c07InsertionOffset).toBeGreaterThanOrEqual(0);
    expect(c07AuthBytes.indexOf(c07Insertion, c07InsertionOffset + 1)).toBe(-1);
    expect(Buffer.concat([c07AuthBytes.subarray(0, c07InsertionOffset),
      c07AuthBytes.subarray(c07InsertionOffset + c07Insertion.length)])).toEqual(preC07AuthBytes);

    const c09Source = C09_AUTH_DESCENDANT.reviewScope;
    expect(c09BaselineAuthBytes.length).toBe(c09Source.baselineSize);
    expect(sha256Bytes(c09BaselineAuthBytes)).toBe(c09Source.baselineSourceSha256);
    expect(gitBlob(c09BaselineAuthBytes)).toBe(c09Source.baselineGitBlob);
    expect(c09AuthBytes.length).toBe(c09Source.currentSize);
    expect(sha256Bytes(c09AuthBytes)).toBe(c09Source.currentSourceSha256);
    expect(gitBlob(c09AuthBytes)).toBe(c09Source.currentGitBlob);
    expect(c09BaselineAuthBytes).toEqual(c07AuthBytes);
    const c09Insertion = Buffer.from(C09_AUTH_DESCENDANT.authorizedPolicyAddition.exactSourceInsertion);
    const c09InsertionOffset = c09AuthBytes.indexOf(c09Insertion);
    expect(c09InsertionOffset).toBeGreaterThanOrEqual(0);
    expect(c09AuthBytes.indexOf(c09Insertion, c09InsertionOffset + 1)).toBe(-1);
    expect(Buffer.concat([c09AuthBytes.subarray(0, c09InsertionOffset),
      c09AuthBytes.subarray(c09InsertionOffset + c09Insertion.length)])).toEqual(c09BaselineAuthBytes);

    const changedTupleFields = [], changedC09TupleFields = [], historicalStreamFields = [], distinctInputs = new Set();
    for (const [key, flags] of Object.entries(REVIEWED_SELECTION_FLAGS)) {
      const options = Object.fromEntries(flags.map(flag => [flag, true]));
      const expectedInventory = frozenCurrentInventory(key);
      expect(sourceContractInventory(options)).toEqual(expectedInventory);
      Object.values(expectedInventory).flat().forEach(relative => distinctInputs.add(relative));
      const readPreC07 = relative => relative === AUTH_SOURCE_RELATIVE ? preC07AuthBytes : readC09BaselineBytes(relative);
      const readHistoricalC07 = relative => relative === AUTH_SOURCE_RELATIVE ? c07AuthBytes : readC09BaselineBytes(relative);
      const readCurrentC09 = relative => relative === AUTH_SOURCE_RELATIVE ? c09AuthBytes : readC09BaselineBytes(relative);
      const preC07Digests = contractDigestsFromInventory(expectedInventory, readPreC07);
      const preC07Tuple = { contractVersion: FROZEN_E590.selections[key].tuple.contractVersion, ...preC07Digests };
      expect(preC07Tuple).toEqual(EXPECTED_REVIEWED_DIGEST_TUPLES[key]);
      expect(computeTupleWithSourceReader(options, readPreC07)).toEqual(preC07Tuple);
      for (const field of Object.keys(preC07Tuple).filter(name => name !== 'contractVersion')) {
        if (preC07Tuple[field] !== FROZEN_E590.selections[key].tuple[field]) historicalStreamFields.push(`${key}.${field}`);
      }
      const c07Digests = contractDigestsFromInventory(expectedInventory, readHistoricalC07);
      const c07Tuple = { contractVersion: FROZEN_E590.selections[key].tuple.contractVersion, ...c07Digests };
      const expectedC07Tuple = C07_AUTH_DESCENDANT.affectedSelections[key] || EXPECTED_REVIEWED_DIGEST_TUPLES[key];
      expect(c07Tuple).toEqual(expectedC07Tuple);
      expect(computeTupleWithSourceReader(options, readHistoricalC07)).toEqual(c07Tuple);
      for (const field of Object.keys(c07Tuple).filter(name => name !== 'contractVersion')) {
        if (c07Tuple[field] !== preC07Tuple[field]) changedTupleFields.push(`${key}.${field}`);
      }

      const c09Digests = contractDigestsFromInventory(expectedInventory, readCurrentC09);
      const c09Tuple = { contractVersion: FROZEN_E590.selections[key].tuple.contractVersion, ...c09Digests };
      const expectedC09Tuple = C09_AUTH_DESCENDANT.affectedSelections[key] || expectedC07Tuple;
      expect(c09Tuple).toEqual(expectedC09Tuple);
      for (const field of Object.keys(c09Tuple).filter(name => name !== 'contractVersion')) {
        if (c09Tuple[field] !== c07Tuple[field]) changedC09TupleFields.push(`${key}.${field}`);
      }

      const testIo = { readSourceBytes: relative => readCurrentC09(relative) };
      const computed = computeSourceContractBindings(options, testIo);
      const computedTuple = {
        contractVersion: computed.contractVersion,
        ...Object.fromEntries(Object.entries(computed).filter(([field]) => field.endsWith('ContractDigest')))
      };
      expect(computedTuple).toEqual(c09Tuple);
    }

    const retainedStreamFields = Object.entries(CURRENT_INVENTORY_FIXTURE.selectionCategories).flatMap(([key, categories]) =>
      Object.keys(categories).map(category => `${key}.${STREAM_CONTRACT_FIELD(category)}`));
    expect(historicalStreamFields.sort()).toEqual(retainedStreamFields.sort());
    expect(changedTupleFields.sort()).toEqual(C07_AUTH_DESCENDANT.affectedTupleFields.slice().sort());
    expect(changedC09TupleFields.sort()).toEqual(C09_AUTH_DESCENDANT.affectedTupleFields.slice().sort());
    expect(distinctInputs.size).toBe(334);
  });

  test.each(Object.entries(REVIEWED_SELECTION_FLAGS))('retained %s matcher uses its exact experimental auth or retained full tuple', (key, flags) => {
    const options = Object.fromEntries(flags.map(flag => [flag, true]));
    const audit = runWithRetainedSourceView(() => auditWriterDispositions({ options }));
    const expectedTuple = EXPERIMENTAL_AUTH_SOURCE_DESCENDANT.affectedSelections[key] || EXPECTED_REVIEWED_DIGEST_TUPLES[key];

    expect(audit.valid).toBe(true);
    expect(audit.selection.reviewed).toBe(true);
    expect(audit.selection.selectionKey).toBe(key);
    expect(audit.selection.contractDigests).toEqual(Object.fromEntries(
      Object.entries(expectedTuple).filter(([field]) => field.endsWith('ContractDigest'))
    ));
    expect(audit.selection.matchedReviewBasis).toEqual(EXPERIMENTAL_AUTH_SOURCE_DESCENDANT.affectedSelections[key]
      ? { label: 'reviewed-source-descendant', reviewId: EXPERIMENTAL_AUTH_SOURCE_DESCENDANT.reviewId }
      : { label: 'retained-reviewed-baseline', reviewId: 'd51541525ffacb99e16b13dbe84ae42ea1b38dac' });
    expect(audit.issues).toEqual([]);
    expect(audit.unknownClaims).toEqual([]);
    expect(audit.evidenceLevel).toBe('static-source-audit');
    expect(audit.limits).toEqual(AUDIT_LIMITS);
    const careFacets = audit.rows.flatMap(row => row.facets).filter(facet => facet.careWorkflow);
    expect(careFacets.every(facet => options.careEnabled || facet.selected === false)).toBe(true);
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
        .toBe(EXPERIMENTAL_AUTH_SOURCE_DESCENDANT.affectedSelections[key].authContractDigest);
      expect(positiveRes.selection.matchedReviewBasis).toEqual({
        label: 'reviewed-source-descendant', reviewId: EXPERIMENTAL_AUTH_SOURCE_DESCENDANT.reviewId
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
      const positiveRes = runWithRetainedSourceView(() => auditWriterDispositions({ options: sel.options }));
      expect(positiveRes.valid).toBe(true);
      expect(positiveRes.selection.reviewed).toBe(true);
      expect(positiveRes.issues).toHaveLength(0);
      expect(positiveRes.selection.contractDigests.careContractDigest)
        .toBe(EXPERIMENTAL_AUTH_SOURCE_DESCENDANT.affectedSelections[sel.key].careContractDigest);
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

describe('current unreviewed Keeper integration is not a new C20 source descendant', () => {
  const care = new Set(['v7', 'v8', 'v9', 'v10', 'v11_weight_preference']);
  const auth = new Set(['v6', 'v6_birth']);
  describe('frozen predecessor comparison', () => {
  let restorePredecessorView;
  beforeEach(() => { restorePredecessorView = installBabylonPredecessorView(); });
  afterEach(() => { restorePredecessorView(); });
  test.each(Object.entries(REVIEWED_SELECTION_FLAGS))('%s preserves the complete-tuple boundary', (key, flags) => {
    const options = Object.fromEntries(flags.map(flag => [flag, true]));
    const audit = auditWriterDispositions({ options });
    const expected = EXPERIMENTAL_AUTH_SOURCE_DESCENDANT.affectedSelections[key] || EXPECTED_REVIEWED_DIGEST_TUPLES[key];
    const retained = runWithRetainedSourceView(() => computeSourceContractBindings(options));
    const current = computeSourceContractBindings(options);
    const changed = Object.keys(expected).filter(field => current[field] !== retained[field]);
    const expectedReviewed = !care.has(key) && !auth.has(key);
    const expectedBasis = expectedReviewed && Object.hasOwn(EXPERIMENTAL_AUTH_SOURCE_DESCENDANT.affectedSelections, key)
      ? { label: 'reviewed-source-descendant', reviewId: EXPERIMENTAL_AUTH_SOURCE_DESCENDANT.reviewId }
      : expectedReviewed ? { label: 'retained-reviewed-baseline', reviewId: 'd51541525ffacb99e16b13dbe84ae42ea1b38dac' } : null;

    expect(audit.valid).toBe(expectedReviewed);
    expect(audit.selection.reviewed).toBe(expectedReviewed);
    expect(audit.selection.matchedReviewBasis).toEqual(expectedBasis);
    expect(changed).toEqual(care.has(key) ? ['careContractDigest'] : auth.has(key) ? ['authContractDigest'] : []);
    expect(Object.fromEntries(Object.keys(expected).map(field => [field, retained[field]]))).toEqual(expected);
    expect(audit.selection.contractDigests).toEqual(Object.fromEntries(Object.entries(current)
      .filter(([field]) => field.endsWith('ContractDigest'))));
    expect(audit.rows.flatMap(row => row.facets).filter(facet =>
      facet.careWorkflow && facet.status === 'native-fixture-reference')).toEqual([]);
  });

  test('only three declared inventory inputs differ from the reviewed predecessor', () => {
    const inventory = new Set(Object.values(REVIEWED_SELECTION_FLAGS).flatMap(flags => Object.values(
      sourceContractInventory(Object.fromEntries(flags.map(flag => [flag, true])))).flat())
      .map(inventoryPathToRepoRelative));
    const changed = execFileSync('/usr/bin/git', ['diff', '--name-only',
      'b455b2adeb52d40c19c7d5516b193e2144fd1775', '712d4ec6a2fe1c7d55bffc9f397a5b9d4a27d390', '--'], {
      cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'], env: GIT_ENV
    }).trim().split('\n').filter(file => inventory.has(file)).sort();
    expect(changed).toEqual(['lib/authorization.js', 'lib/source-ownership.js', 'package.json']);
  });
  });

  test('retained views restore the actual reader after success, errors and asynchronous completion', async () => {
    const actualReader = fs.readFileSync;
    const filename = path.join(REPO_ROOT, 'package.json');
    const current = actualReader(filename);
    const retained = loadHistorical('package.json');
    expect(current).not.toEqual(retained);
    expect(runWithRetainedSourceView(() => fs.readFileSync(filename))).toEqual(retained);
    expect(fs.readFileSync).toBe(actualReader);
    expect(() => runWithRetainedSourceView(() => { throw new Error('retained fixture error'); }))
      .toThrow('retained fixture error');
    expect(fs.readFileSync).toBe(actualReader);
    await expect(runWithRetainedSourceView(async () => {
      await Promise.resolve();
      return fs.readFileSync(filename);
    })).resolves.toEqual(retained);
    expect(fs.readFileSync).toBe(actualReader);
    expect(fs.readFileSync(filename)).toEqual(current);
  });

  test('a caller cannot mutate the verified historical-byte cache', () => {
    const bytes = loadHistorical('package.json');
    bytes.fill(0);
    const fresh = loadHistorical('package.json');
    expect(fresh).toHaveLength(9900);
    expect(sha256Bytes(fresh)).toBe('db1be4015cd2f6b24a16bb28b37672c66430e2f1f35255607f8dcb81eb2301cd');
    expect(() => loadHistorical('constructor')).toThrow('Unpinned retained source path');
  });
});
