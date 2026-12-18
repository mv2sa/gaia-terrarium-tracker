'use strict';

require('./helpers/blue-whale-c20-babylon-predecessor-view').usePreMirrorStoneWriters();

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { auditWriterDispositions } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions');
const { REVIEWED_SELECTION_FLAGS } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-data');
const { BABYLON_SOURCE_DESCENDANT: babylon } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-babylon-source-descendant');
const { DEPENDABOT_WAVE3A_CARE_SOURCE_DESCENDANT: wave3a } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-dependabot-wave3a-source-descendant');
const { DEPENDABOT_WAVE3B_CARE_SOURCE_DESCENDANT: wave3b } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-dependabot-wave3b-source-descendant');

const root = path.resolve(__dirname, '..');
const manifestPath = path.resolve(root, 'package.json');
const modulePath = '../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-dependabot-wave3b-source-descendant';
const auditPath = '../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions';
const optionsFor = key => Object.fromEntries(REVIEWED_SELECTION_FLAGS[key].map(flag => [flag, true]));
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const GIT_ENV = { PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0' };
const git = (args, input) => execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args], {
  cwd: root, env: GIT_ENV, input, encoding: null, maxBuffer: 1024 * 1024,
  stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe']
});
const baseline = () => git(['cat-file', 'blob', wave3b.sourceProvenance.baseline.gitBlob]);

function expectFrozen(value) {
  if (!value || typeof value !== 'object') return;
  expect(Object.isFrozen(value)).toBe(true);
  Object.values(value).forEach(expectFrozen);
}

function auditWithBytes(key, bytes, audit = auditWriterDispositions) {
  const originalRead = fs.readFileSync.bind(fs);
  const spy = jest.spyOn(fs, 'readFileSync').mockImplementation((target, ...args) => {
    if (typeof target !== 'string' || path.resolve(target) !== manifestPath) return originalRead(target, ...args);
    const encoding = typeof args[0] === 'string' ? args[0] : args[0]?.encoding;
    return encoding ? bytes.toString(encoding) : Buffer.from(bytes);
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

test('static record is deeply frozen and binds exact baseline and live package.json bytes', () => {
  expectFrozen(wave3b);
  expect(wave3b).toMatchObject({ reviewId: 'BW-C20-DEPENDABOT-WAVE3B-CARE-SOURCE-01',
    predecessorReviewId: 'BW-C20-DEPENDABOT-WAVE3A-CARE-SOURCE-01', authority: false, evidenceLevel: 'static-source-audit' });
  expect(wave3b.sourceProvenance.baseline.commit).toBe('8868ef198c716879b3ee15ffc46f99369a32cd36');
  expect(git(['cat-file', '-t', wave3b.sourceProvenance.baseline.gitBlob]).toString().trim()).toBe('blob');
  for (const [record, bytes] of [[wave3b.sourceProvenance.baseline, baseline()],
    [wave3b.sourceProvenance.descendant, fs.readFileSync(manifestPath)]]) {
    expect(record.file).toBe('package.json');
    expect(bytes.length).toBe(record.size);
    expect(sha256(bytes)).toBe(record.sourceSha256);
    expect(git(['hash-object', '--stdin'], bytes).toString().trim()).toBe(record.gitBlob);
  }
  expect(wave3b.affectedTupleFields).toEqual(Object.keys(wave3b.affectedSelections).map(key => `${key}.careContractDigest`));
  expect(wave3b.unaffectedSelections).toHaveLength(10);
  expect(Object.keys(wave3b.affectedSelections)).toHaveLength(5);
  for (const [key, tuple] of Object.entries(wave3b.affectedSelections)) {
    expect({ ...tuple, careContractDigest: wave3a.affectedSelections[key].careContractDigest })
      .toEqual(wave3a.affectedSelections[key]);
    expect(tuple.careContractDigest).not.toBe(wave3a.affectedSelections[key].careContractDigest);
  }
});

test.each(wave3b.unaffectedSelections)('live unaffected %s retains Babylon basis', key => {
  expectBasis(auditWriterDispositions({ options: optionsFor(key) }), babylon.reviewId);
});

test.each(Object.keys(wave3b.affectedSelections))('live affected %s selects Dependabot wave3b descendant and historical bytes select wave3a', key => {
  expectBasis(auditWriterDispositions({ options: optionsFor(key) }), wave3b.reviewId);
  expectBasis(auditWithBytes(key, baseline()), wave3a.reviewId);
});

test('unapproved package.json byte is refused', () => {
  const report = auditWithBytes('v7', Buffer.concat([fs.readFileSync(manifestPath), Buffer.from(' ')]));
  expect(report.valid).toBe(false);
  expect(report.selection.reviewed).toBe(false);
  expect(report.selection.matchedReviewBasis).toBeNull();
});

test.each([
  ['missing field', tuple => Object.fromEntries(Object.entries(tuple).filter(([key]) => key !== 'careContractDigest'))],
  ['extra field', tuple => ({ ...tuple, extra: 'a'.repeat(64) })],
  ['altered digest', tuple => ({ ...tuple, careContractDigest: 'a'.repeat(64) })],
  ['wrong version', tuple => ({ ...tuple, contractVersion: 8 })],
  ['cross-variant tuple', () => wave3b.affectedSelections.v8]
])('refuses %s in dependabot wave3b descendant tuple', (_label, change) => {
  const replacement = { ...wave3b, affectedSelections: { ...wave3b.affectedSelections,
    v7: change(wave3b.affectedSelections.v7) } };
  let audit;
  try {
    jest.isolateModules(() => {
      jest.doMock(modulePath, () => ({ DEPENDABOT_WAVE3B_CARE_SOURCE_DESCENDANT: replacement }));
      audit = require(auditPath).auditWriterDispositions;
      const report = audit({ options: optionsFor('v7') });
      expect(report.valid).toBe(false);
      expect(report.selection.reviewed).toBe(false);
      expect(report.selection.matchedReviewBasis).toBeNull();
    });
  } finally { jest.dontMock(modulePath); }
});

test.each(['reviewId', 'dependabotWave3bReviewId'])('caller cannot supply %s', field => {
  expect(auditWriterDispositions({ [field]: wave3b.reviewId }).valid).toBe(false);
  expect(auditWriterDispositions({ options: { ...optionsFor('v7'), [field]: wave3b.reviewId } }).valid).toBe(false);
});
