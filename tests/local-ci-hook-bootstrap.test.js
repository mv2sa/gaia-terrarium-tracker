'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { snapshotFixtureDirectory } = require('./helpers/local-ci-snapshot-fixture');

test('full-gate receipt and failure-summary bootstrap without checkout-local Acorn', () => {
  const { directory: root, cleanup } = snapshotFixtureDirectory();
  try {
    fs.cpSync(path.join(__dirname, '..', 'scripts', 'local-ci'), path.join(root, 'scripts', 'local-ci'),
      { recursive: true });
    fs.cpSync(path.join(__dirname, '..', 'lib'), path.join(root, 'lib'), { recursive: true });

    const args = ['--no-global-search-paths', '-e', [
      "require('./scripts/local-ci/full-gate')",
      "require('./scripts/local-ci/gate-receipt')",
      "require('./scripts/local-ci/failure-summary')"
    ].join(';')];
    const result = spawnSync(process.execPath, args, {
      cwd: root,
      env: { PATH: '/usr/bin:/bin', HOME: root, LC_ALL: 'C' },
      encoding: 'utf8',
      timeout: 5000
    });
    if (result.error) throw result.error;
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  } finally {
    cleanup();
  }
});
