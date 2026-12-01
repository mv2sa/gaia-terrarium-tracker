'use strict';

const { installBabylonPredecessorView } = require('./helpers/blue-whale-c20-babylon-predecessor-view');

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { auditWriterDispositions } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions');
const { assertSourceContractBindings, computeSourceContractBindings } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-contract');
const { EXPECTED_REVIEWED_DIGEST_TUPLES, REVIEWED_SELECTION_FLAGS } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-data');
const { REVIEWED_AUTH_SOURCE_DESCENDANT } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-c07-source-descendant');

const REPO_ROOT = path.resolve(__dirname, '..');
const C07 = JSON.parse(fs.readFileSync(path.resolve(__dirname, 'fixtures/bw-c20-c07-authorization-source-descendant.json'), 'utf8'));
const GIT_ENV = { PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0' };
const sha256Json = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');

function gitBlob(bytes) {
  return execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', 'hash-object', '--stdin'], {
    cwd: REPO_ROOT, input: bytes, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], env: GIT_ENV
  }).trim();
}

function v6Options(key = 'v6') {
  return Object.fromEntries(REVIEWED_SELECTION_FLAGS[key].map(flag => [flag, true]));
}

function withValidAuthCustody(enrollment) {
  const authSource = { initialAllocation: {} };
  return { ...enrollment, authSource, authSourceDigest: sha256Json(authSource) };
}

function auditWithAuthBytes(options, transform) {
  const authFile = path.resolve(REPO_ROOT, 'lib/authorization.js');
  const originalRead = fs.readFileSync.bind(fs);
  const changedBytes = transform(originalRead(authFile));
  const spy = jest.spyOn(fs, 'readFileSync').mockImplementation((target, ...args) =>
    typeof target === 'string' && path.resolve(target) === authFile ? changedBytes : originalRead(target, ...args));
  try { return auditWriterDispositions({ options }); }
  finally { spy.mockRestore(); }
}

function auditWithReviewTuple(candidate) {
  const saved = REVIEWED_AUTH_SOURCE_DESCENDANT;
  const mocked = { ...saved, affectedSelections: { ...saved.affectedSelections, v6: candidate } };
  const authFile = path.resolve(REPO_ROOT, 'lib/authorization.js');
  const c07AuthBytes = execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', 'cat-file', 'blob',
    C07.reviewScope.currentGitBlob], {
    cwd: REPO_ROOT, encoding: null, maxBuffer: 4 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'], env: GIT_ENV
  });
  const originalRead = fs.readFileSync.bind(fs);
  jest.resetModules();
  jest.doMock('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-c07-source-descendant',
    () => ({ REVIEWED_AUTH_SOURCE_DESCENDANT: mocked }));
  const spy = jest.spyOn(fs, 'readFileSync').mockImplementation((target, ...args) =>
    typeof target === 'string' && path.resolve(target) === authFile ? c07AuthBytes : originalRead(target, ...args));
  try {
    return require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions')
      .auditWriterDispositions({ options: v6Options() });
  } finally {
    spy.mockRestore();
    jest.dontMock('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-c07-source-descendant');
    jest.resetModules();
  }
}

describe('BW-C20 C07 authorization static source descendant', () => {
  let restorePredecessorView;
  beforeEach(() => { restorePredecessorView = installBabylonPredecessorView(); });
  afterEach(() => { restorePredecessorView(); });
  test('fixture binds the immutable static record and states source-only scope', () => {
    expect(C07.reviewId).toBe(REVIEWED_AUTH_SOURCE_DESCENDANT.reviewId);
    expect(C07.evidenceLevel).toBe('static-source-audit');
    expect(C07.affectedSelections).toEqual(REVIEWED_AUTH_SOURCE_DESCENDANT.affectedSelections);
    expect({
      commit: C07.reviewScope.baselineCommit,
      file: C07.reviewScope.baselineFile,
      gitBlob: C07.reviewScope.baselineGitBlob,
      sourceSha256: C07.reviewScope.baselineSourceSha256,
      size: C07.reviewScope.baselineSize
    }).toEqual(REVIEWED_AUTH_SOURCE_DESCENDANT.sourceProvenance.baseline);
    expect({
      file: C07.reviewScope.currentFile,
      gitBlob: C07.reviewScope.currentGitBlob,
      sourceSha256: C07.reviewScope.currentSourceSha256,
      size: C07.reviewScope.currentSize
    }).toEqual(REVIEWED_AUTH_SOURCE_DESCENDANT.sourceProvenance.descendant);
    expect(C07.authorizedPolicyAddition).toMatchObject(REVIEWED_AUTH_SOURCE_DESCENDANT.authorizedPolicyAddition);
    for (const route of C07.authorizedPolicyAddition.routes) {
      expect(C07.authorizedPolicyAddition.exactSourceInsertion).toContain(`'${route}'`);
    }
    expect(Object.isFrozen(REVIEWED_AUTH_SOURCE_DESCENDANT)).toBe(true);
    expect(Object.isFrozen(REVIEWED_AUTH_SOURCE_DESCENDANT.sourceProvenance)).toBe(true);
    expect(Object.isFrozen(REVIEWED_AUTH_SOURCE_DESCENDANT.affectedSelections.v6)).toBe(true);
    expect(C07.reviewScope.kind).toBe('source-only-descendant');
    expect(C07.limitations).toContain('No operational, numerical, resource, live C20, adoption, scheduling, key-policy, deployment, or configuration qualification.');
  });

  test('historical C07 authorization bytes remain pinned and remove to their own baseline', () => {
    const baseline = execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', 'show',
      `${C07.reviewScope.baselineCommit}:${C07.reviewScope.baselineFile}`], {
      cwd: REPO_ROOT, encoding: null, maxBuffer: 4 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'], env: GIT_ENV
    });
    const descendant = execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', 'cat-file', 'blob',
      C07.reviewScope.currentGitBlob], {
      cwd: REPO_ROOT, encoding: null, maxBuffer: 4 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'], env: GIT_ENV
    });
    const insertion = Buffer.from(C07.authorizedPolicyAddition.exactSourceInsertion, 'utf8');
    const offset = descendant.indexOf(insertion);

    expect(baseline.length).toBe(C07.reviewScope.baselineSize);
    expect(crypto.createHash('sha256').update(baseline).digest('hex')).toBe(C07.reviewScope.baselineSourceSha256);
    expect(gitBlob(baseline)).toBe(C07.reviewScope.baselineGitBlob);
    expect(descendant.length).toBe(C07.reviewScope.currentSize);
    expect(crypto.createHash('sha256').update(descendant).digest('hex')).toBe(C07.reviewScope.currentSourceSha256);
    expect(gitBlob(descendant)).toBe(C07.reviewScope.currentGitBlob);
    expect(offset).toBeGreaterThanOrEqual(0);
    expect(descendant.indexOf(insertion, offset + 1)).toBe(-1);
    expect(Buffer.concat([descendant.subarray(0, offset), descendant.subarray(offset + insertion.length)]))
      .toEqual(baseline);
  });

  test('all 15 selections retain distinct historical C07-or-baseline tuple data', () => {
    const selectionKeys = Object.keys(REVIEWED_SELECTION_FLAGS);
    expect(selectionKeys).toHaveLength(15);
    expect(Object.keys(C07.affectedSelections)).toHaveLength(7);
    expect(C07.unaffectedSelections).toHaveLength(8);

    for (const selectionKey of selectionKeys) {
      const tuple = C07.affectedSelections[selectionKey] || EXPECTED_REVIEWED_DIGEST_TUPLES[selectionKey];
      const historicalFields = C07.affectedTupleFields.filter(field => field.startsWith(`${selectionKey}.`))
        .map(field => field.slice(selectionKey.length + 1));
      expect(tuple.contractVersion).toBe(EXPECTED_REVIEWED_DIGEST_TUPLES[selectionKey].contractVersion);
      expect(Object.keys(tuple).sort()).toEqual(Object.keys(EXPECTED_REVIEWED_DIGEST_TUPLES[selectionKey]).sort());
      for (const field of Object.keys(tuple).filter(name => name !== 'contractVersion')) {
        if (historicalFields.includes(field)) {
          expect(tuple[field]).not.toBe(EXPECTED_REVIEWED_DIGEST_TUPLES[selectionKey][field]);
        } else {
          expect(tuple[field]).toBe(EXPECTED_REVIEWED_DIGEST_TUPLES[selectionKey][field]);
        }
      }
    }
  });

  test('legacy complete enrollments still reconstruct, but their old seven-field tuples cannot bind current bytes', () => {
    for (const selectionKey of Object.keys(C07.affectedSelections)) {
      const current = computeSourceContractBindings(v6Options(selectionKey));
      const currentEnrollment = selectionKey.startsWith('v6') ? withValidAuthCustody(current) : current;
      expect(() => assertSourceContractBindings(currentEnrollment)).not.toThrow();

      const oldEnrollment = selectionKey.startsWith('v6')
        ? withValidAuthCustody({ ...current, ...EXPECTED_REVIEWED_DIGEST_TUPLES[selectionKey] })
        : { ...current, ...EXPECTED_REVIEWED_DIGEST_TUPLES[selectionKey] };
      expect(() => assertSourceContractBindings(oldEnrollment)).toThrow(expect.objectContaining({
        code: 'SOURCE_CONTRACT_MISMATCH'
      }));
      expect(() => assertSourceContractBindings(oldEnrollment)).toThrow(/Source contract mismatch: (auth|care)ContractDigest/);

      const c07Enrollment = selectionKey.startsWith('v6')
        ? withValidAuthCustody({ ...current, ...REVIEWED_AUTH_SOURCE_DESCENDANT.affectedSelections[selectionKey] })
        : { ...current, ...REVIEWED_AUTH_SOURCE_DESCENDANT.affectedSelections[selectionKey] };
      expect(() => assertSourceContractBindings(c07Enrollment)).toThrow(expect.objectContaining({
        code: 'SOURCE_CONTRACT_MISMATCH'
      }));
    }
  });

  test.each([
    ['unknown auth comment byte', bytes => Buffer.concat([bytes, Buffer.from('\n// unauthorized source byte\n')])],
    ['Owner-to-Keeper weakening', bytes => Buffer.from(bytes.toString('utf8').replace(
      "classification: CLASSIFICATIONS.OWNER, routes: [\n    'GET /api/backup/keys/status'",
      "classification: CLASSIFICATIONS.KEEPER, routes: [\n    'GET /api/backup/keys/status'"))],
    ['extra route in the approved entry', bytes => Buffer.from(bytes.toString('utf8').replace(
      "    'POST /api/backup/keys/operations',",
      "    'POST /api/backup/keys/operations',\n    'GET /api/backup/keys/extra',"))],
    ['wildcard route substitution', bytes => Buffer.from(bytes.toString('utf8').replace(
      '/api/backup/keys/exports/:exportId/download', '/api/backup/keys/exports/*/download'))],
    ['change to an existing helper', bytes => Buffer.from(bytes.toString('utf8').replace(
      "if (role === '') return ROLES.OWNER;", "if (role === '') return ROLES.KEEPER;"))],
    ['additional policy entry', bytes => Buffer.from(bytes.toString('utf8').replace(
      "  ] },\n  { id: 'keeper_resident_weights'",
      "  ] },\n  { id: 'owner_backup_keys_extra', classification: CLASSIFICATIONS.OWNER, routes: ['GET /api/backup/keys/extra'] },\n  { id: 'keeper_resident_weights'"))]
  ])('refuses %s outside the exact reviewed authorization addition', (_label, transform) => {
    const report = auditWithAuthBytes(v6Options(), transform);
    expect(report.valid).toBe(false);
    expect(report.selection.reviewed).toBe(false);
    expect(report.selection.matchedReviewBasis).toBeNull();
    expect(report.issues).toContainEqual(expect.stringMatching(/complete digest tuple is not the reviewed baseline or authorized source descendant/));
  });

  test.each([
    ['missing field', tuple => Object.fromEntries(Object.entries(tuple).filter(([field]) => field !== 'authContractDigest'))],
    ['extra field', tuple => ({ ...tuple, unexpectedDigest: 'a'.repeat(64) })],
    ['altered field', tuple => ({ ...tuple, authContractDigest: 'a'.repeat(64) })],
    ['wrong version', tuple => ({ ...tuple, contractVersion: 7 })],
    ['v6_birth cross-variant tuple', () => REVIEWED_AUTH_SOURCE_DESCENDANT.affectedSelections.v6_birth],
    ['care cross-variant tuple', () => REVIEWED_AUTH_SOURCE_DESCENDANT.affectedSelections.v7]
  ])('refuses a %s descendant tuple instead of treating fields as mix-and-match', (_label, changeTuple) => {
    const tuple = changeTuple(REVIEWED_AUTH_SOURCE_DESCENDANT.affectedSelections.v6);
    const report = auditWithReviewTuple(tuple);
    expect(report.valid).toBe(false);
    expect(report.selection.reviewed).toBe(false);
    expect(report.selection.matchedReviewBasis).toBeNull();
  });

  test('unknown flags, invalid combinations, and caller-supplied review identifiers cannot select a review case', () => {
    expect(auditWriterDispositions({ options: { c07ReviewId: C07.reviewId } }).valid).toBe(false);
    expect(auditWriterDispositions({ options: { careEnabled: true, continuityEnabled: true } }).valid).toBe(false);
    expect(auditWriterDispositions({ options: { ...v6Options(), reviewId: C07.reviewId } }).valid).toBe(false);
  });
});
