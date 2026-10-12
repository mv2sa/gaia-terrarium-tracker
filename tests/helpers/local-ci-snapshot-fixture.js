'use strict';

const fs = require('fs');
const path = require('path');

// Full CI deliberately sets TMPDIR inside its checkout. Nested snapshot tests
// need an independent Linux temporary parent, not that inherited npm ancestry.
function snapshotFixtureDirectory() {
  const parent = ['/var/tmp', '/tmp'].find(candidate => {
    try {
      let current = candidate;
      while (true) {
        const stat = fs.lstatSync(current);
        if (!stat.isDirectory() || fs.realpathSync(current) !== current ||
            ((stat.mode & 0o022) && !(stat.mode & 0o1000))) return false;
        try { fs.lstatSync(path.join(current, 'node_modules')); return false; }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        const next = path.dirname(current);
        if (next === current) return true;
        current = next;
      }
    } catch (_) { return false; }
  });
  if (!parent) throw new Error('Snapshot tests require a safe external Linux temporary parent.');
  const directory = fs.mkdtempSync(path.join(parent, 'local-ci-snapshot-test-'));
  fs.chmodSync(directory, 0o700); // Only this freshly owned directory.
  return { directory, cleanup: () => fs.rmSync(directory, { recursive: true, force: true }) };
}

module.exports = { snapshotFixtureDirectory };
