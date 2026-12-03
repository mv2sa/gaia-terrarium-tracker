'use strict';

const { spawnSync } = require('node:child_process');

// flock locks the inherited open file description. It stays locked until the last
// owner of that descriptor exits or closes it, including across worker forks.
function tryLockReportDirectory(fd) {
  const result = spawnSync('/usr/bin/flock', ['--exclusive', '--nonblock', '--conflict-exit-code', '75', '3'], {
    stdio: ['ignore', 'ignore', 'ignore', fd], timeout: 5000
  });
  if (result.status === 75) return false;
  if (result.status !== 0) throw new Error('Cannot lock report staging.', { cause: result.error });
  return true;
}

module.exports = { tryLockReportDirectory };
