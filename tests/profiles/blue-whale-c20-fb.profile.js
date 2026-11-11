'use strict';

const { runProfileCli } = require('../helpers/blue-whale-c20-fb-profile');

if (require.main === module) runProfileCli().catch(() => {
  process.stderr.write('C20_FB_FAILED C20_FB_WORKER_FAILED\n');
  process.exitCode = 1;
});

module.exports = Object.freeze({ runProfileCli });
