'use strict';

const path = require('path');
const { BETA_PRIVACY_CONSENT_FILE, betaPrivacyConsentPath } = require('../lib/beta-privacy-consent');
const { isAuthProtectedPath, assertNotAuthProtectedPath } = require('../lib/auth-data-protection');

describe('historical AI consent path protection', () => {
  test('keeps the original protected filename for arbitrary installation roots', () => {
    expect(BETA_PRIVACY_CONSENT_FILE).toBe('beta-privacy-consent.json');
    for (const root of ['/synthetic/notes', '/synthetic/custom enclosure', 'relative-notes']) {
      const file = betaPrivacyConsentPath(root);
      expect(file).toBe(path.join(root, BETA_PRIVACY_CONSENT_FILE));
      expect(isAuthProtectedPath(root, file)).toBe(true);
      expect(() => assertNotAuthProtectedPath(root, file)).toThrow(expect.objectContaining({ code: 'AUTH_PROTECTED_PATH' }));
    }
  });

  test('exports no retired consent activation, mutation or provider-gating API', () => {
    expect(Object.keys(require('../lib/beta-privacy-consent')).sort())
      .toEqual(['BETA_PRIVACY_CONSENT_FILE', 'betaPrivacyConsentPath']);
  });
});
