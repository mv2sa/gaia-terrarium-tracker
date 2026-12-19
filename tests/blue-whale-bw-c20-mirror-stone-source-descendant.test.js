'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { installMirrorStonePredecessorView } = require('./helpers/blue-whale-c20-babylon-predecessor-view');
const { sourceContractInventory } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-contract');
const { auditWriterDispositions } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions');
const { REVIEWED_SELECTION_FLAGS } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-data');
const { BABYLON_SOURCE_DESCENDANT: babylon } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-babylon-source-descendant');
const { DEPENDABOT_WAVE3B_CARE_SOURCE_DESCENDANT: previous } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-dependabot-wave3b-source-descendant');
const { MIRROR_STONE_SOURCE_DESCENDANT: current } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-mirror-stone-source-descendant');

const root = path.resolve(__dirname, '..');
const durable = path.join(root, 'tools/blue-whale/bw-c20-durable-admission');
const base = '44890e313f778101575b43eb6cbc54677047d775';
const optionsFor = key => Object.fromEntries(REVIEWED_SELECTION_FLAGS[key].map(flag => [flag, true]));
const affected = ['v7', 'v8', 'v9', 'v10', 'v11_weight_preference'];
const helpers = ['lib/registry-occupied-creation.js', 'lib/upload-file-identity.js'];
const writers = ['lib/occupancy-persistence.js', 'lib/registry-publication.js', 'lib/services/config.js',
  'lib/services/registry.js', 'lib/services/uploads.js'];
const blob = bytes => crypto.createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function readBaseTree() {
  const rows = execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', 'ls-tree', '-r', '-z', base], {
    cwd: root, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024,
    env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0' }
  });
  return new Map(rows.split('\0').filter(Boolean).map(row => {
    const [info, file] = row.split('\t');
    return [file, info.split(' ')[2]];
  }));
}

test('only the declared writer inputs differ; helper pins do not add workflows or expand the contract inventory', () => {
  expect(current).toMatchObject({ reviewId: 'BW-C20-MIRROR-STONE-SOURCE-01', predecessorReviewId: previous.reviewId,
    sourceProvenance: { base }, authority: false, evidenceLevel: 'static-source-audit' });
  const tree = readBaseTree();
  const pins = Object.keys(babylon.sourcePins);
  expect(pins).toHaveLength(32);
  expect(Object.keys(current.sourcePins).sort()).toEqual([...pins, ...helpers].sort());
  expect(pins.filter(file => current.sourcePins[file] !== babylon.sourcePins[file]).sort()).toEqual(writers);
  expect(Object.keys(current.sourceProvenance.changes).sort()).toEqual(writers);
  for (const file of [...pins, ...helpers]) {
    const bytes = fs.readFileSync(path.join(root, file));
    expect(sha256(bytes)).toBe(current.sourcePins[file]);
    expect(blob(bytes) === tree.get(file)).toBe(!writers.includes(file) && !helpers.includes(file));
  }
  for (const file of writers) {
    const bytes = fs.readFileSync(path.join(root, file));
    expect(current.sourceProvenance.changes[file]).toEqual({ gitBlob: blob(bytes), sha256: sha256(bytes), size: bytes.length });
  }
  const files = new Set(Object.keys(REVIEWED_SELECTION_FLAGS).flatMap(key =>
    Object.values(sourceContractInventory(optionsFor(key))).flat().map(name => path.relative(root, path.resolve(durable, name)))));
  expect(files.size).toBe(334);
  expect([...files].filter(file => tree.get(file) !== blob(fs.readFileSync(path.join(root, file)))))
    .toEqual(['lib/occupancy-persistence.js']);
});

test.each(Object.keys(REVIEWED_SELECTION_FLAGS))('current and predecessor %s match complete distinct evidence bases', key => {
  const options = optionsFor(key);
  const restore = installMirrorStonePredecessorView();
  let before;
  try { before = auditWriterDispositions({ options }); } finally { restore(); }
  const after = auditWriterDispositions({ options });
  expect(before.valid).toBe(true);
  expect(before.source.hashes).toEqual(babylon.sourcePins);
  expect(before.selection.matchedReviewBasis.reviewId).toBe(affected.includes(key) ? previous.reviewId : babylon.reviewId);
  expect(after.issues).toEqual([]);
  expect(after.valid).toBe(true);
  expect(after.source.hashes).toEqual(current.sourcePins);
  expect(after.selection.matchedReviewBasis).toEqual({ label: 'source-only-descendant', reviewId: current.reviewId });
  const tuple = report => ({ contractVersion: report.selection.contractVersion, ...report.selection.contractDigests });
  expect(tuple(after)).toEqual(current.selections[key]);
  expect(Object.isFrozen(current.selections[key])).toBe(true);
  expect(Object.keys(tuple(after)).sort()).toEqual(Object.keys(tuple(before)).sort());
  expect(Object.keys(tuple(after)).filter(field => tuple(after)[field] !== tuple(before)[field]))
    .toEqual(affected.includes(key) ? ['careContractDigest'] : []);
  const classes = report => report.rows.map(row => [row.pattern, row.root, row.facets.map(f => [f.operation, f.status, f.evidenceRefs])]);
  expect(after.rows).toHaveLength(21);
  expect(classes(after)).toEqual(classes(before));
});

test.each([...writers, ...helpers])('a drifted %s cannot qualify through an injected reader', file => {
  const report = auditWriterDispositions({ readText: name => fs.readFileSync(path.join(root, name), 'utf8') + (name === file ? ' ' : '') });
  expect(report.valid).toBe(false);
  expect(report.issues).toContainEqual(expect.stringContaining(`Source hash mismatch for ${file}`));
});

function auditWithRecord(record) {
  const modulePath = '../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-mirror-stone-source-descendant';
  let result;
  try {
    jest.isolateModules(() => {
      jest.doMock(modulePath, () => ({ MIRROR_STONE_SOURCE_DESCENDANT: record }));
      const audit = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions').auditWriterDispositions;
      result = audit({ options: optionsFor('v7') });
    });
  } finally { jest.dontMock(modulePath); }
  return result;
}

test.each(['mixed', 'extra', 'missing', 'wrong digest', 'missing field', 'old tuple', 'other selection'])(
  'refuses %s without falling back to a historical match', variant => {
    const record = JSON.parse(JSON.stringify(current));
    if (variant === 'mixed') record.sourcePins[writers[0]] = babylon.sourcePins[writers[0]];
    if (variant === 'extra') record.sourcePins['lib/unreviewed.js'] = 'a'.repeat(64);
    if (variant === 'missing') delete record.sourcePins[helpers[0]];
    if (variant === 'wrong digest') record.selections.v7.careContractDigest = 'a'.repeat(64);
    if (variant === 'missing field') delete record.selections.v7.ledgerContractDigest;
    if (variant === 'old tuple') record.selections.v7 = previous.affectedSelections.v7;
    if (variant === 'other selection') record.selections.v7 = current.selections.v8;
    const report = auditWithRecord(record);
    expect(report.valid).toBe(false);
    expect(report.selection.matchedReviewBasis).toBeNull();
  });

test('no caller-controlled review or operational authority', () => {
  expect(auditWriterDispositions({ reviewId: current.reviewId }).valid).toBe(false);
  expect(auditWriterDispositions({ options: { authority: true } }).valid).toBe(false);
  expect(auditWriterDispositions({ options: { mirrorStoneReviewId: current.reviewId } }).valid).toBe(false);
});
