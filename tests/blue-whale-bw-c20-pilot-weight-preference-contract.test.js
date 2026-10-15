'use strict';

const { computeSourceContractBindings, assertSourceContractBindings } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-contract');
const family = require('../tools/blue-whale/bw-c20-durable-admission/pilot-preference-family');
const contract = require('../tools/blue-whale/bw-c20-durable-admission/pilot-weight-preference-contract');
const records = require('../tools/blue-whale/bw-c20-durable-admission/pilot-care-preference-records');

const V11_OPTIONS = Object.freeze({ careEnabled: true, weightPreferenceEnabled: true });

describe('BW-C20 exact v11 weight unit preference source contract', () => {
  test('derives the exact weight-only tuple and closed family settings', () => {
    const bindings = computeSourceContractBindings(V11_OPTIONS);
    expect(bindings.contractVersion).toBe(11);
    expect(bindings.weightPreferenceEnabled).toBe(true);
    expect(bindings.lengthEnabled).toBeUndefined();
    expect(bindings.lengthPreferenceEnabled).toBeUndefined();
    expect(bindings.careContinuityEnabled).toBeUndefined();
    expect(bindings.enabledCohorts).toEqual([
      'observation_append', 'profile_put', 'profile_delete', 'care_append',
      'care_weight_unit_preference_replace'
    ]);
    expect(bindings.careWorkflows).toEqual(['weight_record', 'weight_unit_preference']);
    expect(contract.assertWeightPreferenceOptions(V11_OPTIONS)).toBe(true);
    expect(contract.isWeightPreferenceEnrollment(bindings)).toBe(true);
    expect(contract.assertWeightPreferenceEnrollment(bindings)).toBe(true);
    expect(family.getPreferenceFamilyDescriptor('weight-unit').nativeFilename).toBe('resident-weight-preferences.json');
  });

  test('v11 rejects length, continuity, birth, reserved, recovery, and auth flag combinations', () => {
    for (const extra of [
      { lengthEnabled: true }, { lengthPreferenceEnabled: true }, { careContinuityEnabled: true },
      { continuityEnabled: true }, { birthEnabled: true }, { reservedPublication: true },
      { recoveryEnabled: true }, { authOutboxEnabled: true }
    ]) {
      expect(() => computeSourceContractBindings({ ...V11_OPTIONS, ...extra }))
        .toThrow(expect.objectContaining({ code: 'SOURCE_CONTRACT_MISMATCH' }));
      expect(() => contract.assertWeightPreferenceOptions({ ...V11_OPTIONS, ...extra }))
        .toThrow(expect.objectContaining({ code: 'SOURCE_CONTRACT_MISMATCH' }));
    }
  });

  test('weight-specific signed fields never fall through to legacy length contracts', () => {
    const weight = computeSourceContractBindings(V11_OPTIONS);
    expect(() => assertSourceContractBindings({
      ...weight,
      enabledCohorts: [...weight.enabledCohorts].filter(name => name !== 'care_weight_unit_preference_replace')
    })).toThrow(expect.objectContaining({ code: 'SOURCE_CONTRACT_MISMATCH' }));

    expect(() => assertSourceContractBindings({
      ...weight,
      enabledCohorts: [...weight.enabledCohorts, 'care_preference_replace']
    })).toThrow(expect.objectContaining({ code: 'SOURCE_CONTRACT_MISMATCH' }));

    expect(() => assertSourceContractBindings({
      ...weight,
      careWorkflows: ['weight_record', 'length_preference']
    })).toThrow(expect.objectContaining({ code: 'SOURCE_CONTRACT_MISMATCH' }));
  });

  test('v3 allocation, weight catalogue/current/pending formats and scopes are family-distinct', () => {
    expect(records.ALLOCATION_VERSION_V3).toBe(3);
    expect(records.WEIGHT_CATALOGUE_FORMAT).not.toBe(records.CATALOGUE_FORMAT);
    expect(records.WEIGHT_CURRENT_FORMAT).not.toBe(records.CURRENT_FORMAT);
    expect(records.WEIGHT_PENDING_FORMAT).not.toBe(records.PENDING_FORMAT);
    expect(records.weightScopeKey({ authorityId: 'authority-1', terrariumId: 'arbitrary_terrarium' }))
      .not.toBe(records.scopeKey({ authorityId: 'authority-1', terrariumId: 'arbitrary_terrarium' }));
  });

  test('v7, v8, v9 and v10 exact legacy tuples remain selected without v11', () => {
    const legacy = [
      [{ careEnabled: true }, 7],
      [{ careEnabled: true, lengthEnabled: true }, 8],
      [{ careEnabled: true, lengthEnabled: true, lengthPreferenceEnabled: true }, 9],
      [{ careEnabled: true, lengthEnabled: true, lengthPreferenceEnabled: true, continuityEnabled: true, careContinuityEnabled: true }, 10]
    ];
    for (const [options, version] of legacy) {
      const binding = computeSourceContractBindings(options);
      expect(binding.contractVersion).toBe(version);
      expect(binding.weightPreferenceEnabled).toBeUndefined();
      expect(binding.enabledCohorts).not.toContain('care_weight_unit_preference_replace');
      expect(binding.careWorkflows).not.toContain('weight_unit_preference');
    }
  });
});
