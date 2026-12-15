'use strict';

const fs = require('node:fs');
const path = require('node:path');

function stripPreloadFromNodeOptions(rawOptions, preloadPath) {
  if (typeof rawOptions !== 'string' || !rawOptions.trim()) return '';
  const needle = `--require ${preloadPath}`;
  return rawOptions.split(needle).join(' ').replace(/\s+/g, ' ').trim();
}

function installCrashSyncHookIfArmed() {
  const mode = process.env.BW_C19_CRASH_SYNC_MODE || '';
  const stagingDir = process.env.BW_C19_CRASH_SYNC_STAGING_DIR || '';
  const armFile = process.env.BW_C19_CRASH_SYNC_ARM_FILE || '';
  const readyFile = process.env.BW_C19_CRASH_SYNC_READY_FILE || '';

  delete process.env.BW_C19_CRASH_SYNC_MODE;
  delete process.env.BW_C19_CRASH_SYNC_STAGING_DIR;
  delete process.env.BW_C19_CRASH_SYNC_ARM_FILE;
  delete process.env.BW_C19_CRASH_SYNC_READY_FILE;
  if (process.env.NODE_OPTIONS) {
    const cleaned = stripPreloadFromNodeOptions(process.env.NODE_OPTIONS, __filename);
    if (cleaned) process.env.NODE_OPTIONS = cleaned;
    else delete process.env.NODE_OPTIONS;
  }

  if (!mode || !stagingDir || !armFile || !readyFile) return;

  const resolvedStaging = path.resolve(stagingDir);
  const stagingPrefix = `${resolvedStaging}${path.sep}`;
  const origRename = fs.rename;
  const origRenameSync = fs.renameSync;
  const origWriteFileSync = fs.writeFileSync;
  const origReadFileSync = fs.readFileSync;
  const origExistsSync = fs.existsSync;
  const origOpenSync = fs.openSync;
  const origFsyncSync = fs.fsyncSync;
  const origCloseSync = fs.closeSync;

  let triggered = false;

  function writeSignalFile(payload) {
    const tmp = `${readyFile}.${process.pid}.tmp`;
    origWriteFileSync(tmp, `${JSON.stringify(payload)}\n`, { mode: 0o600 });
    origRenameSync(tmp, readyFile);
  }

  function fsyncDir(dirPath) {
    const fd = origOpenSync(dirPath, 'r');
    try { origFsyncSync(fd); } finally { origCloseSync(fd); }
  }

  if (mode === 'export-staging') {
    fs.rename = function wrappedExportRename(oldPath, newPath, cb) {
      const from = path.resolve(String(oldPath));
      const to = path.resolve(String(newPath));
      if (!triggered && from.startsWith(stagingPrefix) && to.startsWith(stagingPrefix) && origExistsSync(armFile)) {
        const match = path.basename(from).match(/^backup-export-([0-9a-f-]+)\.zip\.tmp$/);
        if (match && path.basename(to) === `backup-export-${match[1]}.zip`) {
          triggered = true;
          writeSignalFile({ jobId: match[1], tmpPath: from, readyPath: to });
          return undefined;
        }
      }
      return origRename.call(this, oldPath, newPath, cb);
    };
    return;
  }

  if (mode === 'restore-apply-checkpoint') {
    fs.renameSync = function wrappedRestoreRenameSync(oldPath, newPath) {
      origRenameSync.call(this, oldPath, newPath);
      const to = path.resolve(String(newPath));
      if (triggered || !to.startsWith(stagingPrefix) || !origExistsSync(armFile)) return;
      const match = path.basename(to).match(/^restore-job-([0-9a-f-]+)\.json$/);
      if (!match) return;
      let record = null;
      try { record = JSON.parse(origReadFileSync(to, 'utf8')); } catch (_) { return; }
      if (!record || record.status !== 'applying' || !Array.isArray(record.filesWritten) || record.filesWritten.length < 1) return;
      if (Array.isArray(record.registryRestoreWritePaths) && record.filesWritten.length >= record.registryRestoreWritePaths.length) return;
      fsyncDir(path.dirname(to));
      triggered = true;
      writeSignalFile({
        jobId: record.id,
        filesWritten: record.filesWritten,
        totalPlanned: Array.isArray(record.registryRestoreWritePaths) ? record.registryRestoreWritePaths.length : null
      });
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
    };
  }
}

installCrashSyncHookIfArmed();

function buildCrashSyncEnv({ mode, syncDir, stagingDir }) {
  fs.mkdirSync(syncDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(syncDir, 0o700);
  const armFile = path.join(syncDir, `${mode}.arm`);
  const readyFile = path.join(syncDir, `${mode}.ready.json`);
  return {
    armFile,
    readyFile,
    env: {
      NODE_OPTIONS: `--require ${__filename}`,
      BW_C19_CRASH_SYNC_MODE: mode,
      BW_C19_CRASH_SYNC_STAGING_DIR: stagingDir,
      BW_C19_CRASH_SYNC_ARM_FILE: armFile,
      BW_C19_CRASH_SYNC_READY_FILE: readyFile
    }
  };
}

async function waitForSyncSignal(readyFile, { timeoutMs = 20000, child = null } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(readyFile)) {
      return JSON.parse(fs.readFileSync(readyFile, 'utf8'));
    }
    if (child && (child.exitCode !== null || child.signalCode !== null)) {
      throw new Error(`Server exited prematurely before crash-sync signal (${child.exitCode ?? child.signalCode})`);
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for crash-sync signal at ${path.basename(readyFile)}`);
}

module.exports = {
  buildCrashSyncEnv,
  waitForSyncSignal
};
