'use strict';

const { installBabylonPredecessorView } = require('./helpers/blue-whale-c20-babylon-predecessor-view');

const fs = require('fs');
const path = require('path');
const { auditWriterDispositions } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-writer-dispositions');
const { computeSourceContractBindings } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-contract');
const { installRetainedSourceView } = require('./helpers/blue-whale-c20-retained-source-view');

const REPO_ROOT = path.resolve(__dirname, '..');
const V11_OPTIONS = Object.freeze({ careEnabled: true, weightPreferenceEnabled: true });
const WEIGHT_PATTERN = 'N/<tid>/care/resident-weight-preferences.json';

function defaultReader(relativePath) {
  return fs.readFileSync(path.resolve(REPO_ROOT, relativePath), 'utf8');
}

function memoryReader(overrides) {
  return relativePath => Object.hasOwn(overrides, relativePath) ? overrides[relativePath] : defaultReader(relativePath);
}

describe('BW-C20 v11 retained-source weight preference static audit evidence', () => {
  let restoreSourceView, restorePredecessorView;
  beforeEach(() => { restorePredecessorView = installBabylonPredecessorView(); restoreSourceView = installRetainedSourceView(); });
  afterEach(() => { restoreSourceView(); restorePredecessorView(); });
  test('the exact v11 tuple cites the genuine native setter and only promotes the unit preference facet', () => {
    const report = auditWriterDispositions({ options: V11_OPTIONS });
    const bindings = computeSourceContractBindings(V11_OPTIONS);
    expect(report.valid).toBe(true);
    expect(report.issues).toEqual([]);
    expect(report.selection).toMatchObject({
      selectionKey: 'v11_weight_preference',
      contractVersion: 11,
      enabledCohorts: [
        'observation_append', 'profile_put', 'profile_delete', 'care_append',
        'care_weight_unit_preference_replace'
      ],
      careWorkflows: ['weight_record', 'weight_unit_preference']
    });
    expect(report.selection.options).toEqual(V11_OPTIONS);
    expect(report.selection.enabledCohorts).toEqual(bindings.enabledCohorts);
    expect(report.selection.careWorkflows).toEqual(bindings.careWorkflows);
    expect(report.selection.contractDigests).toEqual(Object.fromEntries(Object.entries(bindings)
      .filter(([key]) => key.endsWith('ContractDigest'))));

    const row = report.rows.find(item => item.pattern === WEIGHT_PATTERN);
    const preference = row.facets.find(item => item.operation === 'preference');
    const target = row.facets.find(item => item.operation === 'target');
    expect(preference).toMatchObject({
      status: 'native-fixture-reference',
      cohort: 'care_weight_unit_preference_replace',
      careWorkflow: 'weight_unit_preference',
      selected: true
    });
    expect(preference.evidenceRefs).toHaveLength(1);
    expect(preference.evidenceRefs[0]).toMatchObject({
      file: 'tests/blue-whale-bw-c20-pilot-weight-preference-native-admission.test.js',
      testName: 'genuine service setter performs one atomic durable replacement with separate preference version',
      selections: ['v11_weight_preference']
    });
    expect(preference.sourceRefs.every(source => source.pinMatches)).toBe(true);

    expect(target.status).toBe('functional-only');
    expect(target).not.toHaveProperty('cohort');
    expect(target).not.toHaveProperty('careWorkflow');
    expect(target.evidenceRefs).toEqual([]);
    expect(target.limits.join(' ')).toMatch(/native weight target API exists but remains unqualified/i);
    expect(target.limits.join(' ')).toMatch(/excluded from v11/i);
  });

  test('v11 rejects every forbidden family flag and does not qualify the target operation', () => {
    for (const extra of [
      { lengthEnabled: true }, { lengthPreferenceEnabled: true }, { continuityEnabled: true },
      { careContinuityEnabled: true }, { birthEnabled: true }, { reservedPublication: true },
      { recoveryEnabled: true }, { authOutboxEnabled: true }
    ]) {
      const report = auditWriterDispositions({ options: { ...V11_OPTIONS, ...extra } });
      expect(report.valid).toBe(false);
      expect(report.selection?.selectionKey).not.toBe('v11_weight_preference');
      const preference = report.rows.find(item => item.pattern === WEIGHT_PATTERN)
        ?.facets.find(item => item.operation === 'preference');
      expect(preference?.status).not.toBe('native-fixture-reference');
    }

    const forgedTarget = auditWriterDispositions({
      options: V11_OPTIONS,
      claims: [{ pattern: WEIGHT_PATTERN, operation: 'target', status: 'native-fixture-reference',
        cohort: 'care_weight_unit_preference_replace', careWorkflow: 'weight_unit_preference' }]
    });
    expect(forgedTarget.valid).toBe(false);
    expect(forgedTarget.unknownClaims).toContainEqual(expect.objectContaining({ status: 'unknown-refused' }));
  });

  test.each([
    ['source hash', text => text.replace('weightPreferenceEnabled', 'weightPreferenceDisabled'), /Source hash mismatch/],
    ['cited case', text => text.replace(
      "test('genuine service setter performs one atomic durable replacement with separate preference version',",
      "test.skip('genuine service setter performs one atomic durable replacement with separate preference version',"
    ), /Cited case is skipped/],
    ['cited body', text => text.replace("expect(current.preferenceVersion).toBe('2');",
      "expect(current.preferenceVersion).toBe('3');"), /Cited test case callback selector changed/]
  ])('withholds v11 reference after a %s mutation', (_label, mutate, expectedIssue) => {
    const targetFile = _label === 'source hash'
      ? 'tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-contract.js'
      : 'tests/blue-whale-bw-c20-pilot-weight-preference-native-admission.test.js';
    const original = defaultReader(targetFile);
    const changed = mutate(original);
    expect(changed).not.toBe(original);
    const report = auditWriterDispositions({ options: V11_OPTIONS, readText: memoryReader({ [targetFile]: changed }) });
    expect(report.valid).toBe(false);
    expect(report.issues).toContainEqual(expect.stringMatching(expectedIssue));
    const preference = report.rows.find(item => item.pattern === WEIGHT_PATTERN)
      ?.facets.find(item => item.operation === 'preference');
    expect(preference?.status).not.toBe('native-fixture-reference');
    expect(preference?.evidenceRefs).toEqual([]);
  });

  test.each([
    [{ careEnabled: true }, 'v7', 7, ['weight_record']],
    [{ careEnabled: true, lengthEnabled: true }, 'v8', 8, ['weight_record', 'length_record']],
    [{ careEnabled: true, lengthEnabled: true, lengthPreferenceEnabled: true }, 'v9', 9,
      ['weight_record', 'length_record', 'length_preference']],
    [{ careEnabled: true, lengthEnabled: true, lengthPreferenceEnabled: true, continuityEnabled: true,
      careContinuityEnabled: true }, 'v10', 10, ['weight_record', 'length_record', 'length_preference']]
  ])('preserves the legacy %s selection without weight preference qualification', (options, key, version, workflows) => {
    const report = auditWriterDispositions({ options });
    expect(report.valid).toBe(true);
    expect(report.selection.selectionKey).toBe(key);
    expect(report.selection.contractVersion).toBe(version);
    expect(report.selection.careWorkflows).toEqual(workflows);
    expect(report.selection.enabledCohorts).not.toContain('care_weight_unit_preference_replace');
    expect(report.rows.find(item => item.pattern === WEIGHT_PATTERN)
      .facets.find(item => item.operation === 'preference').status).toBe('functional-only');
  });
});
