'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { acquireSourceSupervisionAdmission, registerSourceSupervision } = require('../../scripts/delivery/source-supervision-admission');

// Dedicated subprocess fixture. The pipe releases the first process only after
// the second has observed real EEXIST on the same initial-registration fence.
function run(role) {
  const cwd = process.cwd(), temp = path.dirname(cwd);
  if (path.basename(cwd) !== 'repo' || path.dirname(temp) !== os.tmpdir() ||
    !path.basename(temp).startsWith('delivery-admission-')) throw new Error('Expected an owned disposable fixture.');
  const lease = acquireSourceSupervisionAdmission(cwd, 'source');
  const mkdir = fs.mkdirSync;
  try {
    if (role === 'contender') {
      let witnessed = false;
      fs.mkdirSync = (dir, options) => {
        try { return mkdir(dir, options); }
        catch (error) {
          if (!witnessed && error.code === 'EEXIST' && path.basename(dir) === 'registration') {
            witnessed = true;
            process.send({ phase: 'contended' });
          }
          throw error;
        }
      };
    }
    registerSourceSupervision(lease, cwd, () => {
      if (role === 'first') {
        process.send({ phase: 'holding' });
        const byte = Buffer.alloc(1);
        if (fs.readSync(0, byte, 0, 1, null) !== 1 || byte[0] !== 1) throw new Error('Expected a release event.');
      }
    });
  } finally { fs.mkdirSync = mkdir; lease.release(); }
}

if (require.main === module) {
  try { run(process.argv[2]); }
  catch (_) { process.exitCode = 1; }
  process.disconnect();
}
