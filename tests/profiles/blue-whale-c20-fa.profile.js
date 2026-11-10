'use strict';

const { runProfileCli } = require('../helpers/blue-whale-c20-fa-profile');

if (require.main === module) {
  runProfileCli().catch(() => {
    process.stderr.write('C20_FA_FAILED C20_FA_WORKER_FAILED\n');
    process.exitCode = 1;
  });
}

module.exports = Object.freeze({ runProfileCli });
