'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { auditWriterDispositions } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions');
const { assertSourceContractBindings, computeSourceContractBindings } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-contract');
const { AUDIT_LIMITS, EXPECTED_REVIEWED_DIGEST_TUPLES, REVIEWED_SELECTION_FLAGS } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-data');
const { REVIEWED_AUTH_SOURCE_DESCENDANT } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-c07-source-descendant');

const REPO_ROOT = path.resolve(__dirname, '..');
const C07 = JSON.parse(fs.readFileSync(path.resolve(__dirname, 'fixtures/bw-c20-c07-authorization-source-descendant.json'), 'utf8'));
const sha256Json = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');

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
  jest.resetModules();
  jest.doMock('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-c07-source-descendant',
    () => ({ REVIEWED_AUTH_SOURCE_DESCENDANT: mocked }));
  try {
    return require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions')
      .auditWriterDispositions({ options: v6Options() });
  } finally {
    jest.dontMock('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-c07-source-descendant');
    jest.resetModules();
  }
}

describe('BW-C20 C07 authorization static source descendant', () => {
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

  test('all 15 public selections use only a complete retained tuple or exact reviewed descendant tuple', () => {
    const selectionKeys = Object.keys(REVIEWED_SELECTION_FLAGS);
    expect(selectionKeys).toHaveLength(15);
    expect(Object.keys(C07.affectedSelections)).toHaveLength(7);
    expect(C07.unaffectedSelections).toHaveLength(8);

    for (const [selectionKey, flags] of Object.entries(REVIEWED_SELECTION_FLAGS)) {
      const options = Object.fromEntries(flags.map(flag => [flag, true]));
      const audit = auditWriterDispositions({ options });
      const tuple = C07.affectedSelections[selectionKey] || EXPECTED_REVIEWED_DIGEST_TUPLES[selectionKey];
      const basis = C07.affectedSelections[selectionKey]
        ? { label: 'reviewed-source-descendant', reviewId: C07.reviewId }
        : { label: 'retained-reviewed-baseline', reviewId: 'd51541525ffacb99e16b13dbe84ae42ea1b38dac' };
      expect(audit.valid).toBe(true);
      expect(audit.selection.reviewed).toBe(true);
      expect(audit.selection.selectionKey).toBe(selectionKey);
      expect(audit.selection.matchedReviewBasis).toEqual(basis);
      expect({ contractVersion: audit.selection.contractVersion, ...audit.selection.contractDigests }).toEqual(tuple);
      expect(audit.evidenceLevel).toBe('static-source-audit');
      expect(audit.issues).toEqual([]);
      expect(audit.unknownClaims).toEqual([]);
      expect(audit.limits).toEqual(AUDIT_LIMITS);
      expect(audit.rows.flatMap(row => row.facets).every(facet =>
        !['native-admitted', 'native-supported', 'adopted', 'qualified'].includes(facet.status))).toBe(true);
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
