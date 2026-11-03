'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

function createExecutorTempDir(prefix = 'rep-exec-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  return dir;
}

function cleanupExecutorTempDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (_) {}
}

module.exports = {
  createExecutorTempDir,
  cleanupExecutorTempDir
};
