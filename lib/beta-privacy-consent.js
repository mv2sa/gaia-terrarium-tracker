'use strict';

const path = require('path');

// Historical private state remains excluded from backup/restore after retirement
// of AI consent routes. This locator never reads, activates, rewrites or deletes it.
const BETA_PRIVACY_CONSENT_FILE = 'beta-privacy-consent.json';

function betaPrivacyConsentPath(notesDir) {
  return path.join(notesDir, BETA_PRIVACY_CONSENT_FILE);
}

module.exports = { BETA_PRIVACY_CONSENT_FILE, betaPrivacyConsentPath };
