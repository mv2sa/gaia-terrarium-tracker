'use strict';

const fs = require('fs');
const path = require('path');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

test('project metadata declares GPL-3.0-or-later without relicensing vendored components', () => {
  const license = 'GPL-3.0-or-later';
  expect(JSON.parse(read('package.json')).license).toBe(license);
  expect(JSON.parse(read('package-lock.json')).packages[''].license).toBe(license);
  expect(read('Dockerfile')).toContain(`org.opencontainers.image.licenses="${license}"`);
  expect(read('README.md')).toContain(license);
  expect(read('LICENSE')).toMatch(/GNU GENERAL PUBLIC LICENSE\s+Version 3, 29 June 2007/);
  const notices = read('THIRD_PARTY_NOTICES.md');
  expect(notices).toContain('any later version');
  expect(notices).toContain('Copyright (c) 2026 Marcos');
  expect(notices).toContain('Matthew Miller');
  expect(notices).toContain('MIT License');
});
