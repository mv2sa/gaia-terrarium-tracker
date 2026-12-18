'use strict';

require('./helpers/blue-whale-c20-babylon-predecessor-view').usePreMirrorStoneWriters();

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { auditWriterDispositions } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions');
const { computeSourceContractBindings } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-contract');
const { REVIEWED_HASHES, REVIEWED_SELECTION_FLAGS, EXPECTED_REVIEWED_DIGEST_TUPLES } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-data');
const { BABYLON_SOURCE_DESCENDANT: basis } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-babylon-source-descendant');

const modulePath = '../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-babylon-source-descendant';
const auditPath = '../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions';
const root = path.resolve(__dirname, '..');
const optionsFor = key => Object.fromEntries(REVIEWED_SELECTION_FLAGS[key].map(flag => [flag, true]));
const reader = file => fs.readFileSync(path.join(root, file), 'utf8');

function auditWithBasis(replacement, options = {}) {
  let audit;
  jest.isolateModules(() => {
    jest.doMock(modulePath, () => ({ BABYLON_SOURCE_DESCENDANT: replacement }));
    audit = require(auditPath).auditWriterDispositions;
  });
  jest.dontMock(modulePath);
  return audit({ options });
}

test('candidate metadata is static-only and tied to the frozen source input', () => {
  expect(basis).toMatchObject({ reviewId: 'BW-C20-BABYLON-SOURCE-01', evidenceLevel: 'static-source-audit',
    authority: false, sourceProvenance: { base: '712d4ec6a2fe1c7d55bffc9f397a5b9d4a27d390',
      sourceInputTree: '44e42bc845e80d1b34d70b3f895d86fe19afd0df' } });
  expect(Object.isFrozen(basis)).toBe(true);
  expect(Object.keys(basis.sourcePins).sort()).toEqual(Object.keys(REVIEWED_HASHES).sort());
  expect(Object.keys(basis.selections).sort()).toEqual(Object.keys(REVIEWED_SELECTION_FLAGS).sort());
});

const GIT_ENV = { PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0' };

test.each(Object.keys(REVIEWED_SELECTION_FLAGS))('historical canonical source selects the complete Babylon %s tuple', key => {
  const pkgBytes = execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', 'cat-file', 'blob',
    'f08837ba3b946e2ee2a8025032cf235eeedb7b16'], {
    cwd: root, env: GIT_ENV, encoding: null, maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe']
  });
  expect(pkgBytes.length).toBe(10166);
  expect(crypto.createHash('sha256').update(pkgBytes).digest('hex'))
    .toBe('aacd85219d2163bae5aacb2bbc1c26945cc3257c33d77fbd8257d48f4e172958');
  const arcadiaBytes = execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', 'cat-file', 'blob',
    'a8ecf2956060b1e68fcc4d4bcb94ff7af8f23beb'], {
    cwd: root, env: GIT_ENV, encoding: null, maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe']
  });
  expect(arcadiaBytes.length).toBe(12665);
  expect(crypto.createHash('sha256').update(arcadiaBytes).digest('hex'))
    .toBe('67f5a6ee7bf061cf8a9e7a32ee79a28a22e2bc204ba4e0e3fa57aad6dd52e907');
  const historical = new Map([
    [path.resolve(root, 'package.json'), pkgBytes],
    [path.resolve(root, 'lib/arcadia-contract.json'), arcadiaBytes]
  ]);
  const originalRead = fs.readFileSync.bind(fs);
  const spy = jest.spyOn(fs, 'readFileSync').mockImplementation((target, ...args) => {
    const pinned = typeof target === 'string' && historical.get(path.resolve(target));
    if (!pinned) return originalRead(target, ...args);
    const encoding = typeof args[0] === 'string' ? args[0] : args[0]?.encoding;
    return encoding ? pinned.toString(encoding) : Buffer.from(pinned);
  });
  try {
    const options = optionsFor(key);
    const report = auditWriterDispositions({ options });
    const actual = computeSourceContractBindings(options);
    expect(report.issues).toEqual([]);
    expect(report.valid).toBe(true);
    expect(report.evidenceLevel).toBe('static-source-audit');
    expect(report.selection).toMatchObject({ selectionKey: key, reviewed: true,
      matchedReviewBasis: { reviewId: basis.reviewId } });
    expect({ contractVersion: actual.contractVersion, ...report.selection.contractDigests }).toEqual(basis.selections[key]);
    expect(report.source.hashes).toEqual(basis.sourcePins);
    expect(report.rows).toHaveLength(21);
  } finally { spy.mockRestore(); }
});

test('injected drift does not select a basis or erase unrelated pinned evidence', () => {
  const file = 'lib/services/resident-weights.js';
  const report = auditWriterDispositions({ readText: name => name === file ? `${reader(name)}\n// drift\n` : reader(name) });
  expect(report.valid).toBe(false);
  expect(report.selection.matchedReviewBasis.reviewId).toBe(basis.reviewId);
  expect(report.issues).toContainEqual(expect.stringContaining(`Source hash mismatch for ${file}`));
  expect(report.rows.find(row => row.root === 'R').facets.some(facet => facet.status === 'native-fixture-reference')).toBe(true);
});

test.each(['mixed', 'foreign', 'incomplete', 'extra'])('refuses a %s canonical pin basis', variant => {
  const changed = Object.keys(REVIEWED_HASHES).find(key => REVIEWED_HASHES[key] !== basis.sourcePins[key]);
  expect(changed).toBeDefined();
  const pins = { ...basis.sourcePins };
  if (variant === 'mixed') pins[changed] = REVIEWED_HASHES[changed];
  if (variant === 'foreign') pins[changed] = 'f'.repeat(64);
  if (variant === 'incomplete') delete pins[changed];
  if (variant === 'extra') pins['unapproved/source.js'] = 'a'.repeat(64);
  expect(auditWithBasis({ ...basis, sourcePins: pins }).valid).toBe(false);
});

test.each(['missing', 'extra', 'wrong-slot', 'foreign', 'historic-fallback'])('refuses %s Babylon tuple even when another basis could match', variant => {
  const key = 'v1', tuple = { ...basis.selections[key] };
  const digestKeys = Object.keys(tuple).filter(name => name.endsWith('ContractDigest'));
  expect(digestKeys.length).toBeGreaterThan(0);
  expect(basis.selections[key]).toEqual(EXPECTED_REVIEWED_DIGEST_TUPLES[key]);
  if (variant === 'missing') delete tuple[digestKeys[0]];
  if (variant === 'extra') tuple.extra = 'a'.repeat(64);
  if (variant === 'wrong-slot') tuple[digestKeys[0]] = tuple[digestKeys[1]];
  if (variant === 'foreign' || variant === 'historic-fallback') tuple[digestKeys[0]] = 'f'.repeat(64);
  const report = auditWithBasis({ ...basis, selections: { ...basis.selections, [key]: tuple } }, optionsFor(key));
  expect(report.valid).toBe(false);
  expect(report.selection.reviewed).toBe(false);
});

test('caller cannot choose or assert a review identity', () => {
  expect(auditWriterDispositions({ reviewId: basis.reviewId }).valid).toBe(false);
  expect(auditWriterDispositions({ options: { reviewId: basis.reviewId } }).valid).toBe(false);
});
