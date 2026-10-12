'use strict';

const { behavior } = require('./helpers');

describe('behavior-stats', () => {
  test('sightingTier: confirmed/false_positive/candidate/none precedence', () => {
    expect(behavior.sightingTier({ resident_confirmed: true })).toBe('confirmed');
    expect(behavior.sightingTier({ feedback: [{ type: 'confirm' }] })).toBe('confirmed');
    expect(behavior.sightingTier({ resident_confirmed: false, resident_sighted: true })).toBe('false_positive');
    expect(behavior.sightingTier({ feedback: [{ type: 'false_positive' }], resident_sighted: true })).toBe('false_positive');
    expect(behavior.sightingTier({ resident_sighted: 'true' })).toBe('candidate');
    expect(behavior.sightingTier({ resident_sighted: 'YES' })).toBe('candidate');
    expect(behavior.sightingTier({ resident_sighted: 'visible' })).toBe('none');
    expect(behavior.sightingTier({ resident_confirmed: 'false', resident_sighted: true })).toBe('false_positive');
    expect(behavior.sightingTier({ feedback: [{ type: 'resident_confirm', resident_id: 'gaia' }] }, 'gaia')).toBe('confirmed');
    expect(behavior.sightingTier({ feedback: [{ type: 'resident_false_positive', resident_id: 'gaia' }] }, 'gaia')).toBe('false_positive');
    expect(behavior.sightingTier({ feedback: [{ type: 'resident_wrong_resident', resident_id: 'gaia' }] }, 'gaia')).toBe('false_positive');
    expect(behavior.sightingTier({ resident_sighted: true })).toBe('candidate');
    expect(behavior.sightingTier({ feedback: [{ type: 'dismiss' }] })).toBe('dismissed');
    expect(behavior.sightingTier({})).toBe('none');
    expect(behavior.residentField(null, 'resident_sighted')).toBeUndefined();
    expect(behavior.residentField('bad', 'resident_sighted')).toBeUndefined();
    expect(behavior.sightingTier({ [`${'ab'}ronia_sighted`]: true })).toBe('candidate');
  });

  test('hasFeedbackType edges', () => {
    expect(behavior.hasFeedbackType({ feedback: [{ type: 'confirm' }] }, 'confirm')).toBe(true);
    expect(behavior.hasFeedbackType({}, 'confirm')).toBe(false);
    expect(behavior.hasFeedbackType({ feedback: 'x' }, 'confirm')).toBe(false);
  });
});
