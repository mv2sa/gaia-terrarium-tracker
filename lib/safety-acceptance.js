'use strict';

const path = require('path');

// Historical consent-state locator, retained after the safety-acceptance runtime was retired.
// `lib/auth-data-protection.js` uses the path so any on-disk file stays protected from overwrite
// and backup export, and `lib/restore-preview.js` reserves the filename so an older archive
// cannot restore over it. Nothing reads or writes the state itself.
const SAFETY_ACCEPTANCE_FILE = 'safety-acceptance.json';

function safetyAcceptancePath(notesDir) {
  return path.join(notesDir, SAFETY_ACCEPTANCE_FILE);
}

module.exports = { SAFETY_ACCEPTANCE_FILE, safetyAcceptancePath };
