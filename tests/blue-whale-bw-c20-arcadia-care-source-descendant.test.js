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
const { ARCADIA_CARE_SOURCE_DESCENDANT: arcadia } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-arcadia-source-descendant');

const root = path.resolve(__dirname, '..');
const contractPath = path.resolve(root, 'lib/arcadia-contract.json');
const manifestPath = path.resolve(root, 'package.json');
const modulePath = '../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-arcadia-source-descendant';
const auditPath = '../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions';
const optionsFor = key => Object.fromEntries(REVIEWED_SELECTION_FLAGS[key].map(flag => [flag, true]));
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const GIT_ENV = { PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0' };
const git = (args, input) => execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args], {
  cwd: root, env: GIT_ENV, input, encoding: null, maxBuffer: 1024 * 1024,
  stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe']
});
const baseline = () => git(['cat-file', 'blob', arcadia.sourceProvenance.baseline.gitBlob]);
const manifestDescendant = () => git(['cat-file', 'blob', manifest.sourceProvenance.descendant.gitBlob]);

function expectFrozen(value) {
  if (!value || typeof value !== 'object') return;
  expect(Object.isFrozen(value)).toBe(true);
  Object.values(value).forEach(expectFrozen);
}

function auditWithBytes(key, bytes, audit = auditWriterDispositions) {
  const historicalManifest = manifestDescendant();
  const originalRead = fs.readFileSync.bind(fs);
  const spy = jest.spyOn(fs, 'readFileSync').mockImplementation((target, ...args) => {
    if (typeof target !== 'string') return originalRead(target, ...args);
    const resolved = path.resolve(target);
    const override = resolved === contractPath ? bytes : resolved === manifestPath ? historicalManifest : null;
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

test('static record is deeply frozen and binds exact baseline and live arcadia-contract bytes', () => {
  expectFrozen(arcadia);
  expect(arcadia).toMatchObject({ reviewId: 'BW-C20-ARCADIA-CARE-SOURCE-01',
    predecessorReviewId: 'BW-C20-MANIFEST-CARE-SOURCE-01', authority: false, evidenceLevel: 'static-source-audit' });
  expect(arcadia.sourceProvenance.baseline.commit).toBe('6627a9a3c52f48e7e879b3981051f378a6378a20');
  expect(git(['cat-file', '-t', arcadia.sourceProvenance.baseline.gitBlob]).toString().trim()).toBe('blob');
  for (const [record, bytes] of [[arcadia.sourceProvenance.baseline, baseline()],
    [arcadia.sourceProvenance.descendant, fs.readFileSync(contractPath)]]) {
    expect(record.file).toBe('lib/arcadia-contract.json');
    expect(bytes.length).toBe(record.size);
    expect(sha256(bytes)).toBe(record.sourceSha256);
    expect(git(['hash-object', '--stdin'], bytes).toString().trim()).toBe(record.gitBlob);
  }
  expect(arcadia.affectedTupleFields).toEqual(Object.keys(arcadia.affectedSelections).map(key => `${key}.careContractDigest`));
  expect(arcadia.unaffectedSelections).toHaveLength(10);
  expect(Object.keys(arcadia.affectedSelections)).toHaveLength(5);
  for (const [key, tuple] of Object.entries(arcadia.affectedSelections)) {
    expect({ ...tuple, careContractDigest: manifest.affectedSelections[key].careContractDigest })
      .toEqual(manifest.affectedSelections[key]);
    expect(tuple.careContractDigest).not.toBe(manifest.affectedSelections[key].careContractDigest);
  }
});

test.each(arcadia.unaffectedSelections)('live unaffected %s retains Babylon basis', key => {
  expectBasis(auditWriterDispositions({ options: optionsFor(key) }), babylon.reviewId);
});

test.each(Object.keys(arcadia.affectedSelections))('live affected %s selects Arcadia descendant and historical bytes select Manifest', key => {
  expectBasis(auditWithBytes(key, fs.readFileSync(contractPath)), arcadia.reviewId);
  expectBasis(auditWithBytes(key, baseline()), manifest.reviewId);
});

test('unapproved arcadia-contract byte is refused', () => {
  const report = auditWithBytes('v7', Buffer.concat([fs.readFileSync(contractPath), Buffer.from(' ')]));
  expect(report.valid).toBe(false);
  expect(report.selection.reviewed).toBe(false);
  expect(report.selection.matchedReviewBasis).toBeNull();
});

test.each([
  ['missing field', tuple => Object.fromEntries(Object.entries(tuple).filter(([key]) => key !== 'careContractDigest'))],
  ['extra field', tuple => ({ ...tuple, extra: 'a'.repeat(64) })],
  ['altered digest', tuple => ({ ...tuple, careContractDigest: 'a'.repeat(64) })],
  ['wrong version', tuple => ({ ...tuple, contractVersion: 8 })],
  ['cross-variant tuple', () => arcadia.affectedSelections.v8]
])('refuses %s in arcadia descendant tuple', (_label, change) => {
  const replacement = { ...arcadia, affectedSelections: { ...arcadia.affectedSelections,
    v7: change(arcadia.affectedSelections.v7) } };
  let audit;
  try {
    jest.isolateModules(() => {
      jest.doMock(modulePath, () => ({ ARCADIA_CARE_SOURCE_DESCENDANT: replacement }));
      audit = require(auditPath).auditWriterDispositions;
      const report = auditWithBytes('v7', fs.readFileSync(contractPath), audit);
      expect(report.valid).toBe(false);
      expect(report.selection.reviewed).toBe(false);
      expect(report.selection.matchedReviewBasis).toBeNull();
    });
  } finally { jest.dontMock(modulePath); }
});

test.each(['reviewId', 'arcadiaReviewId'])('caller cannot supply %s', field => {
  expect(auditWriterDispositions({ [field]: arcadia.reviewId }).valid).toBe(false);
  expect(auditWriterDispositions({ options: { ...optionsFor('v7'), [field]: arcadia.reviewId } }).valid).toBe(false);
});
