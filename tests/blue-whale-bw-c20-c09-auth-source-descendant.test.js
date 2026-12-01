'use strict';

const { installBabylonPredecessorView } = require('./helpers/blue-whale-c20-babylon-predecessor-view');

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { auditWriterDispositions } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions');
const { REVIEWED_SELECTION_FLAGS } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-data');
const { REVIEWED_AUTH_SOURCE_DESCENDANT } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-c07-source-descendant');
const { C09_AUTH_SOURCE_DESCENDANT } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-c09-source-descendant');

const REPO_ROOT = path.resolve(__dirname, '..');
const C07 = JSON.parse(fs.readFileSync(path.resolve(__dirname, 'fixtures/bw-c20-c07-authorization-source-descendant.json'), 'utf8'));
const C09 = JSON.parse(fs.readFileSync(path.resolve(__dirname, 'fixtures/bw-c20-c09-authorization-source-descendant.json'), 'utf8'));
const GIT_ENV = { PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0' };
const AUTH_FILE = path.resolve(REPO_ROOT, 'lib/authorization.js');
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const C09_BYTES = execFileSync('/usr/bin/git', ['cat-file', 'blob', C09.reviewScope.currentGitBlob], {
  cwd: REPO_ROOT, encoding: null, maxBuffer: 4 * 1024 * 1024,
  stdio: ['ignore', 'pipe', 'pipe'], env: GIT_ENV
});

function v6Options(key = 'v6') {
  return Object.fromEntries(REVIEWED_SELECTION_FLAGS[key].map(flag => [flag, true]));
}

function gitShow(commit, file) {
  return execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', 'show', `${commit}:${file}`], {
    cwd: REPO_ROOT, encoding: null, maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], env: GIT_ENV
  });
}

function gitBlob(bytes) {
  return execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', 'hash-object', '--stdin'], {
    cwd: REPO_ROOT, input: bytes, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], env: GIT_ENV
  }).trim();
}

function auditWithAuthBytes(options, bytes, audit = auditWriterDispositions) {
  const originalRead = fs.readFileSync.bind(fs);
  const spy = jest.spyOn(fs, 'readFileSync').mockImplementation((target, ...args) =>
    typeof target === 'string' && path.resolve(target) === AUTH_FILE ? bytes : originalRead(target, ...args));
  try { return audit({ options }); }
  finally { spy.mockRestore(); }
}

function auditWithC09Tuple(candidate) {
  const mocked = { ...C09_AUTH_SOURCE_DESCENDANT,
    affectedSelections: { ...C09_AUTH_SOURCE_DESCENDANT.affectedSelections, v6: candidate } };
  jest.resetModules();
  jest.doMock('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-c09-source-descendant',
    () => ({ C09_AUTH_SOURCE_DESCENDANT: mocked }));
  try {
    const audit = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions').auditWriterDispositions;
    return auditWithAuthBytes(v6Options(), C09_BYTES, audit);
  } finally {
    jest.dontMock('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-c09-source-descendant');
    jest.resetModules();
  }
}

describe('BW-C20 C09 authorization static source descendant', () => {
  let restorePredecessorView;
  beforeEach(() => { restorePredecessorView = installBabylonPredecessorView(); });
  afterEach(() => { restorePredecessorView(); });
  test('fixture binds the immutable source-only record, full tuples, and completed review status', () => {
    expect(C09.reviewId).toBe(C09_AUTH_SOURCE_DESCENDANT.reviewId);
    expect(C09.evidenceLevel).toBe('static-source-audit');
    expect(C09.reviewScope.kind).toBe('source-only-descendant');
    expect(C09.reviewScope.reviewStatus).toBe('independently-reviewed-source-only');
    expect(C09.reviewScope.reviewStatus).toBe(C09_AUTH_SOURCE_DESCENDANT.reviewStatus);
    expect(C09.affectedSelections).toEqual(C09_AUTH_SOURCE_DESCENDANT.affectedSelections);
    expect(C09.affectedTupleFields).toEqual(C09_AUTH_SOURCE_DESCENDANT.affectedTupleFields);
    expect(C09.unaffectedSelections).toEqual(C09_AUTH_SOURCE_DESCENDANT.unaffectedSelections);
    expect(C09.authorizedPolicyAddition).toEqual(C09_AUTH_SOURCE_DESCENDANT.authorizedPolicyAddition);
    expect(C09.limitations).toEqual(C09_AUTH_SOURCE_DESCENDANT.limitations);
    expect(Object.keys(C09.affectedSelections)).toHaveLength(7);
    expect(C09.unaffectedSelections).toHaveLength(8);
    expect(Object.isFrozen(C09_AUTH_SOURCE_DESCENDANT)).toBe(true);
    expect(Object.isFrozen(C09_AUTH_SOURCE_DESCENDANT.sourceProvenance)).toBe(true);
    expect(Object.isFrozen(C09_AUTH_SOURCE_DESCENDANT.affectedSelections.v6)).toBe(true);
    expect(C09.limitations).toContain(
      'Independently reviewed static source evidence only; not operational or integrated C09 acceptance.');
    expect(C09.limitations).toContain(
      'This record itself is not an independent approval source and grants no operational authority, live authorization, native workflow, or resource qualification.');
    expect(C09.limitations).toContain(
      'Does not approve Source R2/R3 shared-hold work, C07 recovery, or backend C1 lifecycle work.');
  });

  test('only the exact C09 Owner route insertion separates the pinned e04 baseline and descendant', () => {
    const provenance = C09_AUTH_SOURCE_DESCENDANT.sourceProvenance;
    const baseline = gitShow(provenance.baseline.commit, provenance.baseline.file);
    const current = C09_BYTES;
    const insertion = Buffer.from(C09.authorizedPolicyAddition.exactSourceInsertion, 'utf8');
    const offset = current.indexOf(insertion);
    const c07Anchor = Buffer.from("  { id: 'owner_backup_keys'", 'utf8');

    expect(provenance.baseline).toEqual({
      commit: C09.reviewScope.baselineCommit,
      file: C09.reviewScope.baselineFile,
      gitBlob: C09.reviewScope.baselineGitBlob,
      sourceSha256: C09.reviewScope.baselineSourceSha256,
      size: C09.reviewScope.baselineSize
    });
    expect({
      file: provenance.descendant.file,
      gitBlob: provenance.descendant.gitBlob,
      sourceSha256: provenance.descendant.sourceSha256,
      size: provenance.descendant.size
    }).toEqual({
      file: C09.reviewScope.currentFile,
      gitBlob: C09.reviewScope.currentGitBlob,
      sourceSha256: C09.reviewScope.currentSourceSha256,
      size: C09.reviewScope.currentSize
    });
    expect(baseline.length).toBe(provenance.baseline.size);
    expect(sha256(baseline)).toBe(provenance.baseline.sourceSha256);
    expect(gitBlob(baseline)).toBe(provenance.baseline.gitBlob);
    expect(current.length).toBe(provenance.descendant.size);
    expect(sha256(current)).toBe(provenance.descendant.sourceSha256);
    expect(gitBlob(current)).toBe(provenance.descendant.gitBlob);
    expect(offset).toBeGreaterThanOrEqual(0);
    expect(current.indexOf(insertion, offset + 1)).toBe(-1);
    expect(current.indexOf(c07Anchor, offset + insertion.length)).toBe(offset + insertion.length);
    expect(Buffer.concat([current.subarray(0, offset), current.subarray(offset + insertion.length)]))
      .toEqual(baseline);
    expect(C09.authorizedPolicyAddition.routes).toEqual([
      'GET /api/backup/destinations',
      'POST /api/backup/deliveries',
      'GET /api/backup/deliveries/:id',
      'POST /api/backup/deliveries/:id/cancel'
    ]);
  });

  test('pinned C09 bytes match the fixed C09 basis, while pinned historical C07 bytes remain C07', () => {
    const current = auditWithAuthBytes(v6Options(), C09_BYTES);
    const currentBirth = auditWithAuthBytes(v6Options('v6_birth'), C09_BYTES);
    const c07Bytes = execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', 'cat-file', 'blob',
      C07.reviewScope.currentGitBlob], {
      cwd: REPO_ROOT, encoding: null, maxBuffer: 4 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'], env: GIT_ENV
    });
    const historicalC07 = auditWithAuthBytes(v6Options(), c07Bytes);

    expect(current.valid).toBe(true);
    expect(current.selection.matchedReviewBasis).toEqual({
      label: 'reviewed-source-descendant', reviewId: C09_AUTH_SOURCE_DESCENDANT.reviewId
    });
    expect(current.selection.contractDigests.authContractDigest)
      .toBe(C09_AUTH_SOURCE_DESCENDANT.affectedSelections.v6.authContractDigest);
    expect(currentBirth.valid).toBe(true);
    expect(currentBirth.selection.matchedReviewBasis).toEqual({
      label: 'reviewed-source-descendant', reviewId: C09_AUTH_SOURCE_DESCENDANT.reviewId
    });
    expect(sha256(c07Bytes)).toBe(C07.reviewScope.currentSourceSha256);
    expect(gitBlob(c07Bytes)).toBe(C07.reviewScope.currentGitBlob);
    expect(historicalC07.valid).toBe(true);
    expect(historicalC07.selection.matchedReviewBasis).toEqual({
      label: 'reviewed-source-descendant', reviewId: REVIEWED_AUTH_SOURCE_DESCENDANT.reviewId
    });
    expect(historicalC07.selection.contractDigests.authContractDigest)
      .toBe(REVIEWED_AUTH_SOURCE_DESCENDANT.affectedSelections.v6.authContractDigest);
  });

  test.each([
    ['unknown auth byte', current => Buffer.concat([current, Buffer.from('\n// unreviewed C09 byte\n')])],
    ['Owner-to-Keeper weakening', current => Buffer.from(current.toString('utf8').replace(
      "id: 'owner_backup_destinations', classification: CLASSIFICATIONS.OWNER",
      "id: 'owner_backup_destinations', classification: CLASSIFICATIONS.KEEPER"))],
    ['extra C09 route', current => Buffer.from(current.toString('utf8').replace(
      "    'POST /api/backup/deliveries/:id/cancel'\n  ] },\n  { id: 'owner_backup_keys'",
      "    'POST /api/backup/deliveries/:id/cancel',\n    'GET /api/backup/deliveries/extra'\n  ] },\n  { id: 'owner_backup_keys'"))],
    ['wildcard substitution', current => Buffer.from(current.toString('utf8').replace(
      '/api/backup/deliveries/:id/cancel', '/api/backup/deliveries/*/cancel'))],
    ['route method substitution', current => Buffer.from(current.toString('utf8').replace(
      "'GET /api/backup/destinations'", "'POST /api/backup/destinations'"))]
  ])('does not recognize %s as the current C09 tuple', (_label, transform) => {
    const source = C09_BYTES;
    const changed = transform(source);
    expect(changed).not.toEqual(source);
    const report = auditWithAuthBytes(v6Options(), changed);
    expect(report.valid).toBe(false);
    expect(report.selection.reviewed).toBe(false);
    expect(report.selection.matchedReviewBasis).toBeNull();
  });

  test('removing the exact C09 insertion restores the separate historical C07 basis', () => {
    const source = C09_BYTES;
    const insertion = Buffer.from(C09.authorizedPolicyAddition.exactSourceInsertion);
    const offset = source.indexOf(insertion);
    const restored = Buffer.concat([source.subarray(0, offset), source.subarray(offset + insertion.length)]);
    const baseline = gitShow(C09_AUTH_SOURCE_DESCENDANT.sourceProvenance.baseline.commit,
      C09_AUTH_SOURCE_DESCENDANT.sourceProvenance.baseline.file);
    const report = auditWithAuthBytes(v6Options(), restored);

    expect(offset).toBeGreaterThanOrEqual(0);
    expect(source.indexOf(insertion, offset + 1)).toBe(-1);
    expect(restored).toEqual(baseline);
    expect(report.valid).toBe(true);
    expect(report.selection.matchedReviewBasis).toEqual({
      label: 'reviewed-source-descendant', reviewId: REVIEWED_AUTH_SOURCE_DESCENDANT.reviewId
    });
  });

  test.each([
    ['missing field', tuple => Object.fromEntries(Object.entries(tuple).filter(([field]) => field !== 'authContractDigest'))],
    ['extra field', tuple => ({ ...tuple, unexpectedDigest: 'a'.repeat(64) })],
    ['altered field', tuple => ({ ...tuple, authContractDigest: 'a'.repeat(64) })],
    ['wrong version', tuple => ({ ...tuple, contractVersion: 7 })],
    ['v6_birth cross-variant tuple', () => C09_AUTH_SOURCE_DESCENDANT.affectedSelections.v6_birth],
    ['care cross-variant tuple', () => C09_AUTH_SOURCE_DESCENDANT.affectedSelections.v7]
  ])('refuses a %s C09 tuple instead of treating fields as mix-and-match', (_label, changeTuple) => {
    const tuple = changeTuple(C09_AUTH_SOURCE_DESCENDANT.affectedSelections.v6);
    const report = auditWithC09Tuple(tuple);
    expect(report.valid).toBe(false);
    expect(report.selection.reviewed).toBe(false);
    expect(report.selection.matchedReviewBasis).toBeNull();
  });

  test('caller-supplied review identifiers cannot choose the C09 source basis', () => {
    expect(auditWriterDispositions({ options: { ...v6Options(), c09ReviewId: C09.reviewId } }).valid).toBe(false);
  });
});
