'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

// Annual snapshots and wire JSON must use owned disk staging, not a host /tmp
// tmpfs. The local coordinator already isolates the checkout and this directory.
const parent = path.resolve(__dirname, '../../.local-ci-tmp');
fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
const scratch = fs.mkdtempSync(path.join(parent, 'reports-liveness-'));
fs.chmodSync(scratch, 0o700);
const child = spawn(process.execPath, [
  require.resolve('jest/bin/jest'), '--coverage=false', '--runInBand',
  // Passing profile measurements must remain visible under Jest's agent environment detection.
  '--reporters=default',
  '--testMatch', '**/tests/profiles/reports-liveness*.profile.js', ...process.argv.slice(2)
], { cwd: path.resolve(__dirname, '../..'), env: { ...process.env, TMPDIR: scratch }, stdio: 'inherit' });
const stop = () => child.kill('SIGTERM');
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
child.once('error', () => { process.exitCode = 1; });
child.once('close', (code, signal) => {
  process.removeListener('SIGTERM', stop);
  process.removeListener('SIGINT', stop);
  fs.rmSync(scratch, { recursive: true });
  process.exitCode = signal ? 1 : code;
});
