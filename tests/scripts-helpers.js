const fs = require('fs');
const os = require('os');
const path = require('path');
const EventEmitter = require('events');
const childProcess = require('child_process');
const { trackTempDir, cleanupTempDirs } = require('./temp-dir-cleanup')(fs);

afterAll(cleanupTempDirs);

const TEST_TMP_ROOT = path.join(os.tmpdir(), '.jest-tmp');

function tempDir() {
  fs.mkdirSync(TEST_TMP_ROOT, { recursive: true });
  return trackTempDir(path.join(TEST_TMP_ROOT, 'terrarium-scripts-'));
}

function quietLogger() {
  return { log: jest.fn(), error: jest.fn() };
}

// Builds a fake `spawn`-like implementation that emits stdout/stderr/close (or error)
// asynchronously, mirroring the real child_process.spawn contract closely enough for
// catch_up.js's analyzeImageWithAgy to drive it.
function fakeSpawn({ stdout = '', stderr = '', code = 0, error = null } = {}) {
  return () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    process.nextTick(() => {
      if (stdout) child.stdout.emit('data', Buffer.from(stdout));
      if (stderr) child.stderr.emit('data', Buffer.from(stderr));
      if (error) {
        child.emit('error', error);
      } else {
        child.emit('close', code);
      }
    });
    return child;
  };
}

module.exports = {
  fs,
  os,
  path,
  childProcess,
  TEST_TMP_ROOT,
  tempDir,
  quietLogger,
  fakeSpawn
};
