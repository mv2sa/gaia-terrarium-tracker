'use strict';

const path = require('path');
const {
  SAFETY_ACCEPTANCE_FILE,
  safetyAcceptancePath
} = require('../lib/safety-acceptance');

describe('safety-acceptance', () => {
  test('resolves safety acceptance path under notes dir', () => {
    expect(SAFETY_ACCEPTANCE_FILE).toBe('safety-acceptance.json');
    const notesDir = '/some/notes/dir';
    expect(safetyAcceptancePath(notesDir)).toBe(path.join(notesDir, SAFETY_ACCEPTANCE_FILE));
  });
});
