'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  spawnWorkerServer,
  terminateSupervisor,
  isPidAlive,
  safeRemoveWorkspace
} = require('./smoke/smoke-server-fixture');

async function terminateOwnedServer(server, workspace) {
  const knownPids = Number.isInteger(server.child?.pid) && server.child.pid > 1 &&
    Number.isInteger(server.serverPid) && server.serverPid > 1;
  if (!knownPids) {
    if (Number.isInteger(server.child?.pid) && server.child.pid > 1 && isPidAlive(server.child.pid)) {
      await terminateSupervisor(server.child, null);
    }
    throw new Error('Owned smoke server termination is unconfirmed');
  }
  if (isPidAlive(server.child.pid) || isPidAlive(server.serverPid)) {
    await terminateSupervisor(server.child, server.serverPid);
  }
  if (isPidAlive(server.child.pid) || isPidAlive(server.serverPid)) {
    throw new Error('Owned smoke server termination is unconfirmed');
  }
  safeRemoveWorkspace(workspace, 'smoke-');
}

describe('Gandalf smoke worker media-quality cache isolation', () => {
  test('rejects explicit hostile override and symlinked cache roots without mutating foreign target', async () => {
    const foreignScratch = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-foreign-scratch-'));
    let testWs;
    try {
      const foreignTargetDir = path.join(foreignScratch, 'foreign-cache');
      fs.mkdirSync(foreignTargetDir, { mode: 0o750 });
      fs.chmodSync(foreignTargetDir, 0o750);

      const foreignSentinelFile = path.join(foreignTargetDir, 'media-quality.sqlite3');
      const sentinelContent = 'foreign-sentinel-data-01234567';
      fs.writeFileSync(foreignSentinelFile, sentinelContent, { mode: 0o640 });
      fs.chmodSync(foreignSentinelFile, 0o640);

      const initialDirMode = fs.statSync(foreignTargetDir).mode & 0o777;
      const initialFileMode = fs.statSync(foreignSentinelFile).mode & 0o777;
      expect(initialDirMode).toBe(0o750);
      expect(initialFileMode).toBe(0o640);

      testWs = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-override-test-'));
      const testNotes = path.join(testWs, 'notes');
      const testTimelapse = path.join(testWs, 'timelapse');
      fs.mkdirSync(testNotes, { recursive: true });
      fs.mkdirSync(testTimelapse, { recursive: true });

      // 1. Explicit hostile override pointing outside workspace must reject
      await expect(
        spawnWorkerServer({
          workspaceDir: testWs,
          notesDir: testNotes,
          timelapseDir: testTimelapse,
          env: { MEDIA_QUALITY_CACHE_DIR: foreignTargetDir }
        })
      ).rejects.toThrow(/outside workspace/);

      // 2. Symlink inside workspace pointing to foreign target must reject
      const symlinkedCache = path.join(testWs, 'media-quality-cache');
      fs.symlinkSync(foreignTargetDir, symlinkedCache);

      await expect(
        spawnWorkerServer({
          workspaceDir: testWs,
          notesDir: testNotes,
          timelapseDir: testTimelapse
        })
      ).rejects.toThrow(/outside workspace/);

      // 3. Verify foreign target directory and sentinel file were never mutated
      expect(fs.statSync(foreignTargetDir).mode & 0o777).toBe(0o750);
      expect(fs.statSync(foreignSentinelFile).mode & 0o777).toBe(0o640);
      expect(fs.readFileSync(foreignSentinelFile, 'utf8')).toBe(sentinelContent);
    } finally {
      if (testWs) safeRemoveWorkspace(testWs, 'smoke-');
      fs.rmSync(foreignScratch, { recursive: true, force: true });
    }
  });

  test('four concurrent synthetic workers initialize with distinct private SQLite caches, ignoring host-inherited cache variable', async () => {
    const foreignScratch = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-foreign-scratch-'));
    const foreignTargetDir = path.join(foreignScratch, 'foreign-cache');
    fs.mkdirSync(foreignTargetDir, { mode: 0o750 });
    fs.chmodSync(foreignTargetDir, 0o750);

    const foreignSentinelFile = path.join(foreignTargetDir, 'media-quality.sqlite3');
    const sentinelContent = 'foreign-sentinel-data-01234567';
    fs.writeFileSync(foreignSentinelFile, sentinelContent, { mode: 0o640 });
    fs.chmodSync(foreignSentinelFile, 0o640);

    const prevHostileEnv = process.env.MEDIA_QUALITY_CACHE_DIR;

    const workerCount = 4;
    const workspaces = [];
    const spawnPromises = [];
    let primaryError;

    try {
      process.env.MEDIA_QUALITY_CACHE_DIR = foreignTargetDir;
      for (let i = 0; i < workerCount; i++) {
        const ws = fs.mkdtempSync(path.join(os.tmpdir(), `smoke-cold-worker-${i}-`));
        workspaces.push(ws);
        const notesDir = path.join(ws, 'notes');
        const timelapseDir = path.join(ws, 'timelapse');
        fs.mkdirSync(notesDir, { recursive: true });
        fs.mkdirSync(timelapseDir, { recursive: true });

        spawnPromises.push(spawnWorkerServer({
          workspaceDir: ws,
          notesDir,
          timelapseDir
        }));
      }

      const settled = await Promise.allSettled(spawnPromises);

      const fulfilledServers = [];
      const rejectedErrors = [];

      for (let i = 0; i < settled.length; i++) {
        if (settled[i].status === 'fulfilled') {
          fulfilledServers.push({
            index: i,
            server: settled[i].value,
            workspaceDir: workspaces[i]
          });
        } else {
          rejectedErrors.push({
            index: i,
            reason: settled[i].reason
          });
        }
      }

      // Assert all 4 started successfully without unhandled rejection loss
      expect(rejectedErrors).toHaveLength(0);
      expect(fulfilledServers).toHaveLength(workerCount);

      const cacheRoots = new Set();
      const sqlitePaths = new Set();

      for (const { server, workspaceDir } of fulfilledServers) {
        expect(typeof server.port).toBe('number');
        expect(isPidAlive(server.serverPid)).toBe(true);

        const expectedCacheDir = path.join(workspaceDir, 'media-quality-cache');
        expect(server.mediaQualityCacheDir).toBe(expectedCacheDir);
        expect(server.mediaQualityCacheDir).not.toBe(foreignTargetDir);

        cacheRoots.add(server.mediaQualityCacheDir);

        // Verify private cache directory is 0o700
        const dirStat = fs.statSync(server.mediaQualityCacheDir);
        expect(dirStat.isDirectory()).toBe(true);
        expect(dirStat.mode & 0o777).toBe(0o700);

        // Verify SQLite database created exclusively in worker workspace with 0o600
        const dbPath = path.join(server.mediaQualityCacheDir, 'media-quality.sqlite3');
        expect(fs.existsSync(dbPath)).toBe(true);
        const dbStat = fs.statSync(dbPath);
        expect(dbStat.isFile()).toBe(true);
        expect(dbStat.mode & 0o777).toBe(0o600);

        sqlitePaths.add(dbPath);
      }

      // Prove all cache directories and SQLite files are distinct across the 4 workers
      expect(cacheRoots.size).toBe(workerCount);
      expect(sqlitePaths.size).toBe(workerCount);

      // Hostile target directory and sentinel file were completely untouched
      expect(fs.statSync(foreignTargetDir).mode & 0o777).toBe(0o750);
      expect(fs.statSync(foreignSentinelFile).mode & 0o777).toBe(0o640);
      expect(fs.readFileSync(foreignSentinelFile, 'utf8')).toBe(sentinelContent);
    } catch (error) {
      primaryError = error;
      throw error;
    } finally {
      // Wait for every in-flight startup before deciding which owned processes to stop.
      const settled = await Promise.allSettled(spawnPromises);
      const cleanup = await Promise.allSettled(settled.map(async (outcome, index) => {
        if (outcome.status !== 'fulfilled') return;
        await terminateOwnedServer(outcome.value, workspaces[index]);
      }));
      // These roots were allocated but no server was launched for them.
      for (const workspace of workspaces.slice(spawnPromises.length)) safeRemoveWorkspace(workspace, 'smoke-');
      if (prevHostileEnv === undefined) {
        delete process.env.MEDIA_QUALITY_CACHE_DIR;
      } else {
        process.env.MEDIA_QUALITY_CACHE_DIR = prevHostileEnv;
      }
      // A rejected startup has no confirmed process identity: retain its workspace.
      if (cleanup.every(result => result.status === 'fulfilled') && settled.every(result => result.status === 'fulfilled')) {
        fs.rmSync(foreignScratch, { recursive: true, force: true });
      }
      const failures = cleanup.filter(result => result.status === 'rejected').map(result => result.reason);
      if (failures.length) throw new AggregateError(primaryError ? [primaryError, ...failures] : failures, 'Smoke server cleanup failed');
    }
  }, 45000);

  test('partial startup failure captures fulfilled servers via allSettled, cleans up live processes, and does not remove workspace prematurely', async () => {
    const workspaces = [];
    const spawnPromises = [];
    let primaryError;
    try {
      for (const name of ['valid', 'failing']) {
        const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), `smoke-partial-${name}-`));
        workspaces.push(workspaceDir);
        const notesDir = path.join(workspaceDir, 'notes');
        const timelapseDir = path.join(workspaceDir, 'timelapse');
        fs.mkdirSync(notesDir, { recursive: true });
        fs.mkdirSync(timelapseDir, { recursive: true });
        const failure = name === 'failing' ? { getPort: async () => 999999, totalBudgetMs: 5000 } : {};
        spawnPromises.push(spawnWorkerServer({ workspaceDir, notesDir, timelapseDir, ...failure }));
      }
      const settled = await Promise.allSettled(spawnPromises);
      const fulfilledServers = settled.filter(result => result.status === 'fulfilled').map(result => result.value);
      const rejectedReasons = settled.filter(result => result.status === 'rejected');
      // Worker 0 succeeded, Worker 1 failed
      expect(fulfilledServers).toHaveLength(1);
      expect(rejectedReasons).toHaveLength(1);

      const liveWorker = fulfilledServers[0];
      const liveWs = liveWorker.workspaceDir;

      // Verify the process is alive and its workspace exists while process is live
      expect(isPidAlive(liveWorker.serverPid)).toBe(true);
      expect(fs.existsSync(liveWs)).toBe(true);
      expect(fs.existsSync(path.join(liveWs, 'media-quality-cache', 'media-quality.sqlite3'))).toBe(true);

      // Confirm termination before removing the workspace.
      await terminateSupervisor(liveWorker.child, liveWorker.serverPid);

      expect(isPidAlive(liveWorker.serverPid)).toBe(false);
      expect(isPidAlive(liveWorker.child.pid)).toBe(false);
    } catch (error) {
      primaryError = error;
      throw error;
    } finally {
      const settled = await Promise.allSettled(spawnPromises);
      const cleanup = await Promise.allSettled(settled.map(async (outcome, index) => {
        if (outcome.status !== 'fulfilled') return;
        await terminateOwnedServer(outcome.value, workspaces[index]);
      }));
      for (const workspace of workspaces.slice(spawnPromises.length)) safeRemoveWorkspace(workspace, 'smoke-');
      // Preserve a rejected startup's workspace when process ownership is unknown.
      const failures = cleanup.filter(result => result.status === 'rejected').map(result => result.reason);
      if (failures.length) throw new AggregateError(primaryError ? [primaryError, ...failures] : failures, 'Smoke server cleanup failed');
    }
  }, 30000);
});
