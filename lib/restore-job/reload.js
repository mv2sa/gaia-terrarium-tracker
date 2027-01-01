'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const { isActiveOwner } = require('../authorization');
const { acquireRestoreStagingSharedFenceAsync } = require('../backup-retention-fences');
const { writerClock, pinStaging } = require('./staging');

// A restore can leave a repair for an enclosure which has not even made
// it into the registry yet. Check for evidence only; never run repair here.
async function repairsClear(fs, notesDir) {
  for await (const entry of await fs.opendir(notesDir)) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(entry.name)) continue;
    if (entry.isSymbolicLink()) return false;
    if (!entry.isDirectory()) continue;
    const baseline = path.join(notesDir, entry.name, 'enclosure_baseline.json');
    for (const suffix of ['.restore-repair-journals', '.lifecycle-journals']) {
      const dir = baseline + suffix;
      let stat;
      try { stat = await fs.lstat(dir); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      if (!stat.isDirectory() || (await fs.readdir(dir)).length) return false;
    }
  }
  return true;
}

async function stagingClear(fs, dir, jobs) {
  for await (const entry of await fs.opendir(dir)) {
    if (entry.name.startsWith('restore-attempt-') || entry.name.startsWith('restore.lock')) return false;
    if (!entry.name.startsWith('restore-job-') && !entry.name.startsWith('restore-protected-')) continue;
    const receipt = /^restore-job-([a-f0-9-]+)\.registry-receipt\.json$/.exec(entry.name);
    if (receipt && entry.isFile() && jobs.get(receipt[1])?.registryRestoreAuth) continue;
    const id = entry.isFile() ? /^restore-job-([a-f0-9-]+)\.(?:json|upload)$/.exec(entry.name)?.[1]
      : entry.isDirectory() && /^restore-protected-([a-f0-9-]+)\.d$/.exec(entry.name)?.[1];
    const job = id && jobs.get(id);
    if (!job) return false;
    // A protected abort before the first checkpoint removes all staging.
    // Its terminal record can outlive both removal and the cleanup flag write.
    if (job.status === 'aborted' && job.protectedPlan && !job.protectedCheckpoint) return false;
  }
  return true;
}

function settled(job, operations, recovery) {
  if (!['uploaded', 'previewed', 'applied', 'failed', 'aborted'].includes(job.status) ||
      job.completionPersistPending || job.cleanupPending || job.encryptedCleanupPending || job.protectedLockCleanupPending ||
      job.recoveryRequired || job.recoveryAbortRequired || job.keyAccountingWarningPersistPending || operations.hasPending(job.id)) return false;
  if (job.registryRestoreAuth || job.registryRestoreState || job.registryRestoreAbort) {
    return recovery.verifySettledTerminal(job) === true;
  }
  return true;
}

// One online writer process per installation. Include a fresh incarnation as
// well as the shared mutation epoch: a restart can reset that counter to zero.
// Cover the entire handler, including validation, rollback and failed writes
// that may leave recovery work before a normal mutation notification.
function createRestoreReloadGuard(deps, stagingDir, jobs) {
  const { fs, notesDir, reportRestoreFence: fence, registryRestoreRecovery: recovery } = deps;
  const incarnation = crypto.randomBytes(32);
  const clock = writerClock(fs, stagingDir);
  const placement = pinStaging(fs, stagingDir);
  const track = handler => (...args) => {
    clock.generation++;
    clock.active++;
    try { return Promise.resolve(handler(...args)).finally(() => { clock.active--; }); }
    catch (error) { clock.active--; throw error; }
  };

  function idle(operations, active, failedCleanup) {
    if (clock.active || active.size || operations.pending.size || failedCleanup.size ||
        fence.isBlocked() !== false || recovery.probe() !== null || deps.readRegistryPublicationState() !== null) return false;
    for (const job of jobs.values()) if (!settled(job, operations, recovery)) return false;
    return true;
  }

  async function inspect(req, res, operations, active, failedCleanup, respond) {
    res.set('Cache-Control', 'private, no-store');
    let staging;
    try {
      const id = req.params.id;
      const input = JSON.parse(decodeURIComponent(req.get('X-Restore-Reload')));
      if (!Array.isArray(input) || input.length !== 5 || !input.every(field => typeof field === 'string' && field.trim())) return;
      const [challenge, owner, scope, sha256, mode] = input;
      const session = req.auth?.session?.id;
      const authorized = () => req.auth?.user?.role === 'owner' && isActiveOwner(req.auth.user) &&
        req.auth.user.id === owner && req.auth.session?.id === session && !req.tPaths?.demo;
      if (req.method !== 'GET' || !authorized() || !session ||
          !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id) || !/^[0-9a-f]{32}$/.test(challenge) ||
          !/^[0-9a-f]{64}$/.test(sha256) || !['overwrite', 'additive', 'unknown'].includes(mode)) return;
      // A tab may have missed the entire dispatch. Bind that uncertainty only
      // to this read-only comparison; it is never a restore operation mode.
      const epoch = fence.epoch(), start = clock.generation;
      // A replaced preview can still have its cancelled record in memory.
      // Require that exact ordinary terminal, or the same absence, throughout.
      const target = jobs.get(id);
      const clear = () => jobs.get(id) === target && (!target || (
        target.id === id && target.sha256 === sha256 && target.status === 'aborted' &&
        (mode === 'unknown' || target.mode === mode) && !target.protectedPlan && !target.continuityPlan
      )) && idle(operations, active, failedCleanup);
      if (!Number.isSafeInteger(epoch) || !clear()) return;
      staging = await acquireRestoreStagingSharedFenceAsync({ restoreStagingDir: stagingDir, fs, spawn: deps.spawn, spawnSync: deps.spawnSync });
      const root = placement(staging.fd);
      const scan = staging.fd == null ? root : `/proc/self/fd/${staging.fd}`;
      if (!await stagingClear(fs.promises, scan, jobs) || !await repairsClear(fs.promises, notesDir)) return;
      const { registry, sha256: registryHash } = deps.readRestoreRegistrySnapshot();
      if (!registry.terrariums.some(item => item.id === scope && item.role !== 'reference') ||
          !/^[0-9a-f]{64}$/.test(registryHash) || !authorized() || start !== clock.generation || epoch !== fence.epoch() || !clear()) return;
      staging.assertPlacement();
      placement(staging.fd);
      const proof = crypto.createHmac('sha256', incarnation)
        .update(JSON.stringify([String(start), epoch, id, sha256, mode, owner, session, scope, registryHash, target?.status])).digest('hex');
      res.set('X-Restore-Reload', `${challenge}.${proof}`);
    } catch {
      // Unavailable proof is indistinguishable from other ordinary misses.
      // Never expose the lock owner, job data, private paths or probe errors.
    } finally {
      staging?.close();
      respond();
    }
  }
  return { track, inspect };
}

module.exports = { createRestoreReloadGuard };
