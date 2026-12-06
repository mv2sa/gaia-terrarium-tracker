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
    const ready = fs.readFileSync('.git/ex02-toolset/ready.json', 'base64');
    const receipt = fs.readFileSync('.git/ex02-full-gate/current.json', 'base64');
    let blocked;
    try {
      blocked = spawnSync(process.execPath, [${JSON.stringify(cli)}, '--retire'], { encoding: 'utf8' });
      if (blocked.error) throw blocked.error;
      if (ready !== fs.readFileSync('.git/ex02-toolset/ready.json', 'base64') ||
          receipt !== fs.readFileSync('.git/ex02-full-gate/current.json', 'base64')) throw new Error('artifacts changed');
    } finally { release(); }
    const allowed = spawnSync(process.execPath, [${JSON.stringify(cli)}, '--retire'], { encoding: 'utf8' });
    if (allowed.error) throw allowed.error;
    console.log(JSON.stringify({ owner, pid: process.pid, blocked: { status: blocked.status, stderr: blocked.stderr },
      allowed: { status: allowed.status, stdout: allowed.stdout, stderr: allowed.stderr } }));
  `;
  return isolated(dir, ['-e', script]);
}

module.exports = { retire, heldThenRetire };
