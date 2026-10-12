'use strict';

// Focused coverage for the small, pure content lookup helpers in content-profiles.js and
// content-species-facts.js: the "unknown name/id" failure paths that scenario-engine.js and
// validate-scenario-contract.js only ever exercise indirectly with already-validated input.

const { knownProfileNames, profilePatch } = require('../../lib/arcadia/content-profiles');
const { SPECIES_FACTS, factById, buildSourceLedger } = require('../../lib/arcadia/content-species-facts');

describe('content-profiles profilePatch', () => {
  test('returns an empty patch for a null/undefined profile name (the "showcase" default)', () => {
    expect(profilePatch(undefined)).toEqual({});
    expect(profilePatch(null)).toEqual({});
  });

  test('returns a defensive copy so mutating the result cannot corrupt the shared profile', () => {
    const first = profilePatch('sensor-gap');
    first.extraSensorGapOffsetDays.push(-999);
    const second = profilePatch('sensor-gap');
    expect(second.extraSensorGapOffsetDays).toEqual([-6, -13]);
  });

  test('throws a descriptive error for an unknown profile name', () => {
    expect(() => profilePatch('not-a-real-profile')).toThrow(/Unknown Arcadia scenario profile "not-a-real-profile"/);
    expect(() => profilePatch('not-a-real-profile')).toThrow(new RegExp(knownProfileNames().join(', ').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  });
});

describe('content-species-facts factById', () => {
  test('resolves every known species-fact id', () => {
    for (const fact of SPECIES_FACTS) {
      expect(factById(fact.id)).toMatchObject({ id: fact.id, claim: fact.claim });
    }
  });

  test('returns null for an unknown fact id instead of throwing', () => {
    expect(factById('not-a-real-fact-id')).toBeNull();
  });

  test('buildSourceLedger returns independent copies, not the live mutable array/source objects', () => {
    const ledger = buildSourceLedger();
    ledger[0].source.label = 'tampered';
    expect(SPECIES_FACTS[0].source.label).not.toBe('tampered');
  });
});
