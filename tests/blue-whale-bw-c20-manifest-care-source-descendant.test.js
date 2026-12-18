'use strict';

require('./helpers/blue-whale-c20-babylon-predecessor-view').usePreMirrorStoneWriters();

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { auditWriterDispositions } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions');
const { REVIEWED_SELECTION_FLAGS } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-data');
const { BABYLON_SOURCE_DESCENDANT: babylon } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-babylon-source-descendant');
const { MANIFEST_CARE_SOURCE_DESCENDANT: manifest } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-manifest-source-descendant');

const root = path.resolve(__dirname, '..');
const manifestPath = path.resolve(root, 'package.json');
const arcadiaContractPath = path.resolve(root, 'lib/arcadia-contract.json');
const modulePath = '../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-manifest-source-descendant';
const auditPath = '../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions';
const optionsFor = key => Object.fromEntries(REVIEWED_SELECTION_FLAGS[key].map(flag => [flag, true]));
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const GIT_ENV = { PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0' };
const git = (args, input) => execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args], {
  cwd: root, env: GIT_ENV, input, encoding: null, maxBuffer: 1024 * 1024,
  stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe']
});
const baseline = () => git(['cat-file', 'blob', manifest.sourceProvenance.baseline.gitBlob]);
const descendant = () => git(['cat-file', 'blob', manifest.sourceProvenance.descendant.gitBlob]);
const arcadiaBaseline = () => git(['cat-file', 'blob', 'a8ecf2956060b1e68fcc4d4bcb94ff7af8f23beb']);

function expectFrozen(value) {
  if (!value || typeof value !== 'object') return;
  expect(Object.isFrozen(value)).toBe(true);
  Object.values(value).forEach(expectFrozen);
}

function auditWithBytes(key, bytes, audit = auditWriterDispositions) {
  const historicalArcadia = arcadiaBaseline();
  const originalRead = fs.readFileSync.bind(fs);
  const spy = jest.spyOn(fs, 'readFileSync').mockImplementation((target, ...args) => {
    if (typeof target !== 'string') return originalRead(target, ...args);
    const resolved = path.resolve(target);
    const override = resolved === manifestPath ? bytes : resolved === arcadiaContractPath ? historicalArcadia : null;
    if (!override) return originalRead(target, ...args);
    const encoding = typeof args[0] === 'string' ? args[0] : args[0]?.encoding;
    return encoding ? override.toString(encoding) : Buffer.from(override);
  });
  try { return audit({ options: optionsFor(key) }); }
  finally { spy.mockRestore(); }
}

function expectBasis(report, reviewId) {
  expect(report.valid).toBe(true);
  expect(report.issues).toEqual([]);
  expect(report.rows).toHaveLength(21);
  expect(report.selection.matchedReviewBasis).toEqual({ label: 'source-only-descendant', reviewId });
}

test('static record is deeply frozen and binds exact baseline and live manifest bytes', () => {
  expectFrozen(manifest);
  expect(manifest).toMatchObject({ reviewId: 'BW-C20-MANIFEST-CARE-SOURCE-01',
    predecessorReviewId: 'BW-C20-BABYLON-SOURCE-01', authority: false, evidenceLevel: 'static-source-audit' });
  expect(manifest.sourceProvenance.baseline.commit).toBe('e2fc54f2b962af5c6a9837be5bd2aa33a2473c25');
  expect(git(['cat-file', '-t', manifest.sourceProvenance.baseline.gitBlob]).toString().trim()).toBe('blob');
  for (const [record, bytes] of [[manifest.sourceProvenance.baseline, baseline()],
    [manifest.sourceProvenance.descendant, descendant()]]) {
    expect(record.file).toBe('package.json');
    expect(bytes.length).toBe(record.size);
    expect(sha256(bytes)).toBe(record.sourceSha256);
    expect(git(['hash-object', '--stdin'], bytes).toString().trim()).toBe(record.gitBlob);
  }
  expect(manifest.affectedTupleFields).toEqual(Object.keys(manifest.affectedSelections).map(key => `${key}.careContractDigest`));
  expect(manifest.unaffectedSelections).toHaveLength(10);
  expect(Object.keys(manifest.affectedSelections)).toHaveLength(5);
  for (const [key, tuple] of Object.entries(manifest.affectedSelections)) {
    expect({ ...tuple, careContractDigest: babylon.selections[key].careContractDigest }).toEqual(babylon.selections[key]);
    expect(tuple.careContractDigest).not.toBe(babylon.selections[key].careContractDigest);
  }
});

test.each(manifest.unaffectedSelections)('live unaffected %s retains Babylon basis', key => {
  expectBasis(auditWriterDispositions({ options: optionsFor(key) }), babylon.reviewId);
});

test.each(Object.keys(manifest.affectedSelections))('live affected %s selects manifest and historical bytes select Babylon', key => {
  expectBasis(auditWithBytes(key, descendant()), manifest.reviewId);
  expectBasis(auditWithBytes(key, baseline()), babylon.reviewId);
});

test('unapproved manifest byte is refused', () => {
  const report = auditWithBytes('v7', Buffer.concat([descendant(), Buffer.from(' ')]));
  expect(report.valid).toBe(false);
  expect(report.selection.reviewed).toBe(false);
  expect(report.selection.matchedReviewBasis).toBeNull();
});

test.each([
  ['missing field', tuple => Object.fromEntries(Object.entries(tuple).filter(([key]) => key !== 'careContractDigest'))],
  ['extra field', tuple => ({ ...tuple, extra: 'a'.repeat(64) })],
  ['altered digest', tuple => ({ ...tuple, careContractDigest: 'a'.repeat(64) })],
  ['wrong version', tuple => ({ ...tuple, contractVersion: 8 })],
  ['cross-variant tuple', () => manifest.affectedSelections.v8]
])('refuses %s in manifest tuple', (_label, change) => {
  const replacement = { ...manifest, affectedSelections: { ...manifest.affectedSelections,
    v7: change(manifest.affectedSelections.v7) } };
  let audit;
  try {
    jest.isolateModules(() => {
      jest.doMock(modulePath, () => ({ MANIFEST_CARE_SOURCE_DESCENDANT: replacement }));
      audit = require(auditPath).auditWriterDispositions;
      const report = auditWithBytes('v7', descendant(), audit);
      expect(report.valid).toBe(false);
      expect(report.selection.reviewed).toBe(false);
      expect(report.selection.matchedReviewBasis).toBeNull();
    });
  } finally { jest.dontMock(modulePath); }
});

test.each(['reviewId', 'manifestReviewId'])('caller cannot supply %s', field => {
  expect(auditWriterDispositions({ [field]: manifest.reviewId }).valid).toBe(false);
  expect(auditWriterDispositions({ options: { ...optionsFor('v7'), [field]: manifest.reviewId } }).valid).toBe(false);
});
