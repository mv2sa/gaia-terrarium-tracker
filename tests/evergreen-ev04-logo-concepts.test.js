'use strict';

const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');

describe('public brand assets', () => {
  test.each(['brand/snapshots', 'tools/gaia-shape-review/versions',
    'docs/projects/assets/evergreen-logo', 'docs/projects/assets/buzz'])(
    'excludes archived draft directory %s', directory => {
      expect(fs.existsSync(path.join(root, directory))).toBe(false);
    }
  );

  test.each(['full', 'compact', 'micro'])('retains canonical %s mark', variant => {
    expect(fs.existsSync(path.join(root, 'brand/gaia', `${variant}.svg`))).toBe(true);
  });
});
