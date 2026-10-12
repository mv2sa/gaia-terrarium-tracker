'use strict';
const { normalizeBooleanLike, residentField, residentSighted, residentConfirmed,
  residentRejected, residentNotes, normalizeResidentIdentityEvidence } = require('../lib/resident-observation');

test.each([[true, true], [1, true], [false, false], [0, false], [' YES ', true], ['off', false], ['unknown', null], [{}, null]])(
  'historical boolean normalization %j', (input, expected) => expect(normalizeBooleanLike(input)).toBe(expected));

test('generic historical fields take priority over legacy aliases', () => {
  const legacy = 'ab' + 'ronia';
  expect(residentField(null, 'resident_sighted')).toBeUndefined();
  expect(residentSighted({ [`${legacy}_sighted`]: 'yes' })).toBe(true);
  expect(residentSighted({ resident_sighted: false, [`${legacy}_sighted`]: true })).toBe(false);
  expect(residentConfirmed({ resident_confirmed: 'yes' })).toBe(true);
  expect(residentRejected({ resident_confirmed: false })).toBe(true);
  expect(residentNotes({ resident_notes: 'Keeper note' })).toBe('Keeper note');
  expect(residentNotes({})).toBe('');
});

test('historical identity evidence is normalized, not newly inferred', () => {
  expect(normalizeResidentIdentityEvidence()).toEqual([]);
  expect(normalizeResidentIdentityEvidence({ type: 'head_eye', confidence: 'HIGH', evidence: 'Historical description' }))
    .toEqual([{ cue: 'head_eye', confidence: 'high', evidence: 'Historical description' }]);
  expect(normalizeResidentIdentityEvidence([null, [], 'text', {}, { cue: 'head_eye', confidence: 'low' },
    { cue: 'head_eye', confidence: 'high' }, { cue: 'position', confidence: 'high', evidence: 'left' }])).toEqual([]);
});
