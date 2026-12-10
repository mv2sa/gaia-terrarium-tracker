'use strict';

const path = require('path');
const { spawnSync } = require('child_process');

const source = path.resolve(__dirname, '../..');
const cli = '/tmp/source/scripts/local-ci/toolset-prepare.js';
const readiness = '/tmp/source/scripts/local-ci/resource-readiness.js';

// The stock lease is hard-coded under /tmp. A private mount and PID namespace
// ensures even a failed setup cannot inspect or alter the host's active lease.
function isolated(dir, args) {
  return spawnSync('/usr/bin/bwrap', [
    '--unshare-all', '--die-with-parent', '--ro-bind', '/', '/',
    '--tmpfs', '/tmp', '--dev', '/dev', '--proc', '/proc', '--bind', dir, '/tmp/fixture',
    '--ro-bind', source, '/tmp/source', '--ro-bind', process.execPath, '/tmp/node',
    '--chdir', '/tmp/fixture/checkout', '/tmp/node', ...args
  ], { encoding: 'utf8' });
}

function retire(dir) {
  return isolated(dir, [cli, '--retire']);
}

function heldThenRetire(dir) {
  const script = `
    const fs = require('fs');
    const { spawnSync } = require('child_process');
    const { acquireHeavyRunLease, assertHeavyRunAdmission, defaultLeasePath } = require(${JSON.stringify(readiness)});
    const release = acquireHeavyRunLease();
    const lease = defaultLeasePath();
    const owner = JSON.parse(fs.readFileSync(lease + '/owner.json'));
    assertHeavyRunAdmission(release.admission);
    let allowed, ownerAfter;
    try {
      allowed = spawnSync(process.execPath, [${JSON.stringify(cli)}, '--retire'], { encoding: 'utf8' });
      if (allowed.error) throw allowed.error;
      ownerAfter = JSON.parse(fs.readFileSync(lease + '/owner.json'));
      assertHeavyRunAdmission(release.admission);
    } finally { release(); }
    console.log(JSON.stringify({ owner, ownerAfter, pid: process.pid,
      allowed: { status: allowed.status, stdout: allowed.stdout, stderr: allowed.stderr } }));
  `;
  return isolated(dir, ['-e', script]);
}

module.exports = { retire, heldThenRetire };
