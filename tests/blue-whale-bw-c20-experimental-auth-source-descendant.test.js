'use strict';

const { installBabylonPredecessorView } = require('./helpers/blue-whale-c20-babylon-predecessor-view');

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { auditWriterDispositions } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions');
const { computeSourceContractBindings, sourceContractInventory } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-contract');
const { REVIEWED_SELECTION_FLAGS, EXPECTED_REVIEWED_DIGEST_TUPLES } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-data');
const { C09_AUTH_SOURCE_DESCENDANT: C09 } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-c09-source-descendant');
const { EXPERIMENTAL_AUTH_SOURCE_DESCENDANT: EXP } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-experimental-source-descendant');
const { installRetainedSourceView } = require('./helpers/blue-whale-c20-retained-source-view');

const ROOT = path.resolve(__dirname, '..');
const AUTH_FILE = path.join(ROOT, 'lib/authorization.js');
const GIT_ENV = { PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0' };
const BASELINE = execFileSync('/usr/bin/git', ['cat-file', 'blob', 'b6df102229ea9251deb5d04dd3bcdd2f2f7b4b56'], {
  cwd: ROOT, encoding: null, maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], env: GIT_ENV
});
const EXPECTED_CHANGED_DIGESTS = {
  v6: '6d82642f865ffc6ad6108b8a6dbcc5aefa69beec3e6af7b9d0efddae1370029d',
  v6_birth: '6d82642f865ffc6ad6108b8a6dbcc5aefa69beec3e6af7b9d0efddae1370029d',
  v7: '01c33310bf712893c2cfa6149e27f15f2901e35c13e88130a02a3d4edc73e309',
  v8: 'b552b4de9ec79d0a9d4510d68998eb9aeb1b4c9f100bb055cd8685ce4b638de3',
  v9: '2e77c8afe8c9eb1af0e906b73054c193672eecd33ccddb4ed32b303fa11813ef',
  v10: '026166aab946e26dee01a2ce274a2d4c6370ef4d8ab34437e279e14a655193cf',
  v11_weight_preference: '99b2ef8d17756f53d4c4f41043563cab3f1363b8866af0107e837ca1e0d943ff'
};
const optionsFor = key => Object.fromEntries(REVIEWED_SELECTION_FLAGS[key].map(flag => [flag, true]));
const tupleOf = bindings => ({ contractVersion: bindings.contractVersion,
  ...Object.fromEntries(Object.entries(bindings).filter(([field]) => field.endsWith('ContractDigest'))) });
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function auditWithBytes(bytes, audit = auditWriterDispositions) {
  const read = fs.readFileSync.bind(fs);
  const spy = jest.spyOn(fs, 'readFileSync').mockImplementation((target, ...args) =>
    typeof target === 'string' && path.resolve(target) === AUTH_FILE ? bytes : read(target, ...args));
  try { return audit({ options: optionsFor('v6') }); }
  finally { spy.mockRestore(); }
}

function auditWithTuple(tuple) {
  jest.resetModules();
  const record = { ...EXP, affectedSelections: { ...EXP.affectedSelections, v6: tuple } };
  jest.doMock('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-experimental-source-descendant',
    () => ({ EXPERIMENTAL_AUTH_SOURCE_DESCENDANT: record }));
  try {
    return require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions')
      .auditWriterDispositions({ options: optionsFor('v6') });
  } finally {
    jest.dontMock('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions-experimental-source-descendant');
    jest.resetModules();
  }
}

describe('BW-C20 retained Experimental Features exact authorization source descendant', () => {
  let restoreSourceView, restorePredecessorView;
  beforeEach(() => { restorePredecessorView = installBabylonPredecessorView(); restoreSourceView = installRetainedSourceView(); });
  afterEach(() => { restoreSourceView(); restorePredecessorView(); });
  test('the two exact policy additions are the only bytes separating C09 and this descendant', () => {
    const current = fs.readFileSync(AUTH_FILE);
    const insertion = Buffer.from(EXP.exactSourceInsertion);
    const offset = current.indexOf(insertion);
    const blob = execFileSync('/usr/bin/git', ['hash-object', '--stdin'], {
      cwd: ROOT, input: current, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], env: GIT_ENV
    }).trim();
    expect(EXP.sourceProvenance.baseline.gitBlob).toBe('b6df102229ea9251deb5d04dd3bcdd2f2f7b4b56');
    expect(execFileSync('/usr/bin/git', ['show', `${EXP.sourceProvenance.baseline.commit}:${EXP.sourceProvenance.baseline.file}`], {
      cwd: ROOT, encoding: null, maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], env: GIT_ENV
    })).toEqual(BASELINE);
    expect(BASELINE.length).toBe(21912);
    expect(EXP.sourceProvenance.baseline.size).toBe(BASELINE.length);
    expect(sha256(BASELINE)).toBe('789767647eeece4faa0c31b9e47837b3c46aecec78edb70602407b8d1254f2f8');
    expect(EXP.sourceProvenance.baseline.sourceSha256).toBe(sha256(BASELINE));
    expect(insertion.length).toBe(289);
    expect(offset).toBeGreaterThanOrEqual(0);
    expect(current.indexOf(insertion, offset + 1)).toBe(-1);
    expect(Buffer.concat([current.subarray(0, offset), current.subarray(offset + insertion.length)])).toEqual(BASELINE);
    expect(current.length).toBe(22201);
    expect(EXP.sourceProvenance.descendant.size).toBe(current.length);
    expect(sha256(current)).toBe('6a2f9d9c66bf4494095933772d9c8e139b19434acd4328077fdf7fb371cab66a');
    expect(EXP.sourceProvenance.descendant.sourceSha256).toBe(sha256(current));
    expect(EXP.sourceProvenance.descendant.gitBlob).toBe(blob);
    expect(EXP.authorizedPolicyAdditions).toEqual([
      { id: 'keeper_experimental_features_read', classification: 'KEEPER', routes: ['GET /api/experimental-features'] },
      { id: 'owner_experimental_features_write', classification: 'OWNER', routes: ['PUT /api/experimental-features'] }
    ]);
    expect(Object.isFrozen(EXP)).toBe(true);
    expect(Object.isFrozen(EXP.affectedSelections.v6)).toBe(true);
    expect(EXP.evidenceLevel).toBe('static-source-audit');
  });

  test.each(Object.entries(REVIEWED_SELECTION_FLAGS))('retained %s recomputes its exact complete tuple and preserves the source inventory', (key, flags) => {
    const options = Object.fromEntries(flags.map(flag => [flag, true]));
    const current = tupleOf(computeSourceContractBindings(options));
    const prior = C09.affectedSelections[key] || EXPECTED_REVIEWED_DIGEST_TUPLES[key];
    const expected = EXP.affectedSelections[key] || prior;
    const changed = Object.keys(current).filter(field => current[field] !== prior[field]);
    const changedField = key.startsWith('v6') ? 'authContractDigest' : 'careContractDigest';
    const expectedChanges = Object.hasOwn(EXPECTED_CHANGED_DIGESTS, key) ? [changedField] : [];
    expect(changed).toEqual(expectedChanges);
    expect(current).toEqual(expected);
    expect(current[changedField]).toBe(EXPECTED_CHANGED_DIGESTS[key]);
    const historical = tupleOf(computeSourceContractBindings(options, { readSourceBytes: (_relative, absolute) =>
      path.resolve(absolute) === AUTH_FILE ? BASELINE : fs.readFileSync(absolute) }));
    expect(historical).toEqual(prior);
    expect(Object.values(sourceContractInventory(options)).flat()).not.toContain('../../../lib/services/experimental-features.js');
    const audit = auditWriterDispositions({ options });
    expect(audit.valid).toBe(true);
    expect(audit.issues).toEqual([]);
    expect(audit.rows).toHaveLength(21);
    expect(audit.rows.some(row => row.pattern.includes('experimental-features'))).toBe(false);
    expect(audit.selection.matchedReviewBasis).toEqual(Object.hasOwn(EXPECTED_CHANGED_DIGESTS, key)
      ? { label: 'reviewed-source-descendant', reviewId: EXP.reviewId }
      : { label: 'retained-reviewed-baseline', reviewId: 'd51541525ffacb99e16b13dbe84ae42ea1b38dac' });
  });

  test('the seven changed fields and eight unaffected selections are a closed source-only scope', () => {
    expect(EXP.affectedTupleFields).toEqual(C09.affectedTupleFields);
    expect(Object.keys(EXP.affectedSelections)).toEqual(Object.keys(EXPECTED_CHANGED_DIGESTS));
    expect(EXP.unaffectedSelections).toEqual(C09.unaffectedSelections);
    const inventory = Object.values(REVIEWED_SELECTION_FLAGS).flatMap(flags => Object.values(
      sourceContractInventory(Object.fromEntries(flags.map(flag => [flag, true])))).flat());
    expect(new Set(inventory).size).toBe(334);
    expect(auditWithBytes(BASELINE).selection.matchedReviewBasis).toEqual({
      label: 'reviewed-source-descendant', reviewId: C09.reviewId
    });
    expect(EXP.limitations).toContain('The protected auth/experimental-features.json setting remains excluded from the portable inventory.');
  });

  test.each([
    ['unknown byte', source => source + '\n// unreviewed authorization byte\n'],
    ['write-role weakening', source => source.replace("id: 'owner_experimental_features_write',\n    classification: CLASSIFICATIONS.OWNER", "id: 'owner_experimental_features_write',\n    classification: CLASSIFICATIONS.KEEPER")],
    ['extra route', source => source.replace("routes: ['PUT /api/experimental-features']", "routes: ['PUT /api/experimental-features', 'DELETE /api/experimental-features']")],
    ['wildcard route', source => source.replace("'PUT /api/experimental-features'", "'PUT /api/experimental-*'")],
    ['method substitution', source => source.replace("'GET /api/experimental-features'", "'POST /api/experimental-features'")],
    ['partial insertion', source => source.replace("  {\n    id: 'owner_experimental_features_write',\n    classification: CLASSIFICATIONS.OWNER,\n    routes: ['PUT /api/experimental-features']\n  },\n", '')]
  ])('refuses %s instead of qualifying an unreviewed authorization source', (_name, transform) => {
    const source = fs.readFileSync(AUTH_FILE, 'utf8');
    const altered = transform(source);
    expect(altered).not.toBe(source);
    const report = auditWithBytes(Buffer.from(altered));
    expect(report.valid).toBe(false);
    expect(report.selection.matchedReviewBasis).toBeNull();
  });

  test.each([
    ['missing field', tuple => Object.fromEntries(Object.entries(tuple).filter(([key]) => key !== 'authContractDigest'))],
    ['extra field', tuple => ({ ...tuple, unknownDigest: 'a'.repeat(64) })],
    ['unrelated altered field', tuple => ({ ...tuple, projectionContractDigest: 'a'.repeat(64) })],
    ['mixed C09 field', tuple => ({ ...tuple, authContractDigest: C09.affectedSelections.v6.authContractDigest })],
    ['wrong version', tuple => ({ ...tuple, contractVersion: 7 })],
    ['cross-variant tuple', () => EXP.affectedSelections.v6_birth]
  ])('refuses a %s tuple rather than matching individual digest fields', (_name, transform) => {
    const report = auditWithTuple(transform(EXP.affectedSelections.v6));
    expect(report.valid).toBe(false);
    expect(report.selection.reviewed).toBe(false);
    expect(report.selection.matchedReviewBasis).toBeNull();
  });

  test('a caller cannot select its own review identifier', () => {
    expect(auditWriterDispositions({ options: { ...optionsFor('v6'), experimentalReviewId: EXP.reviewId } }).valid).toBe(false);
  });
});
