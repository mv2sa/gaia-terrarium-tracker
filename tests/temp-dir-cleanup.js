'use strict';

// Shared temp-dir tracking + teardown for test suites that create directories via
// fs.mkdtempSync(). Each importing suite owns its own tracker instance, so a suite's
// afterAll(cleanupTempDirs) only removes the directories that suite created -- never
// directories from a parallel worker or run. See issue #264.
//
// Pass { restoreWritable: true } for suites that may leave a root non-writable, so
// cleanup restores owner rwx before removal instead of throwing EACCES.
module.exports = function createTempDirCleanup(fs, { restoreWritable = false } = {}) {
  const createdTempDirs = [];

  function trackTempDir(prefix) {
    const dir = fs.mkdtempSync(prefix);
    createdTempDirs.push(dir);
    return dir;
  }

  function cleanupTempDirs() {
    for (const dir of createdTempDirs.splice(0)) {
      if (restoreWritable) {
        try {
          fs.chmodSync(dir, 0o700);
        } catch (err) {
          if (err.code !== 'ENOENT') throw err;
        }
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  return { trackTempDir, cleanupTempDirs };
};
