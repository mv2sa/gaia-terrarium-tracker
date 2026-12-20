'use strict';

const { latestDueSaturday, weeklyRevision } = require('./weekly-report-periods');
const { PUBLICATION_LEASE_MS } = require('./weekly-report-archive');
const { civilDateAdd } = require('./trend-window');

function weeklyError(code) {
  return Object.assign(new Error(code), { code });
}

// The archive can't establish when a scope was registered. Show the latest due
// run and gaps back to the oldest retained week, not invented pre-setup gaps.
function missingRuns(due, revisions, running, failed) {
  const saved = new Set(revisions.map(item => item.saturday));
  const oldest = revisions.at(-1)?.saturday || due;
  const missing = [];
  for (let i = 0; i < 12; i++) {
    const saturday = civilDateAdd(due, -7 * i);
    if (saturday < oldest && i > 0) break;
    if (saturday !== running && saturday !== failed && !saved.has(saturday)) missing.push(saturday);
  }
  return missing;
}

function createWeeklyReports({ store, executor, timezone, now, scopes, pathsFor, resolveScope, restoreEpoch, logger, onWeeklyPublished = null }) {
  let active;
  let activeSaturday;
  let latestSaturday = '';
  let publishedListener = typeof onWeeklyPublished === 'function' ? onWeeklyPublished : null;
  const failures = new Map();
  const runningScopes = new Map();
  const processedInSweep = new Set();

  function checkOwner(scope, paths, epoch) {
    if (restoreEpoch() !== epoch) throw weeklyError('REPORT_RESTORE_BLOCKED');
    if (resolveScope(paths, scope.id).kind !== scope.kind) throw weeklyError('REPORT_SCOPE_UNAVAILABLE');
  }

  async function generate(scope, paths, saturday, epoch) {
    checkOwner(scope, paths, epoch);
    runningScopes.set(scope.id, { saturday, stage: 'generating' });
    let prepared;
    try {
      prepared = await executor.generateWeeklyReport({ scope, saturday, now });
      const id = prepared.manifest.reportId;
      const revision = weeklyRevision(id);
      if (revision.saturday !== saturday || revision.kind !== scope.kind) throw weeklyError('REPORT_WEEKLY_INVALID');
      runningScopes.set(scope.id, { saturday, stage: 'saving' });
      await store.publishPrepared(scope, prepared.manifest, prepared.spoolDir, {
        reportId: id, weekly: true, beforeCommit: () => {
          checkOwner(scope, paths, epoch);
          if (store.listWeekly(scope).some(item => item.saturday === saturday)) throw weeklyError('REPORT_WEEKLY_EXISTS');
        }
      });
      if (publishedListener) {
        try { publishedListener({ scope, revisionId: id, saturday }); } catch (_) {}
      }
    } finally {
      runningScopes.delete(scope.id);
      if (prepared) await prepared.releaseLease();
    }
  }

  async function run(saturday) {
    processedInSweep.clear();
      try { executor.reapWeeklySpools?.(); } catch (_) { logger.error('Weekly worker staging cleanup deferred.'); }
      const epoch = restoreEpoch();
      const latest = saturday >= latestSaturday;
      if (latest) {
        latestSaturday = saturday;
        failures.clear();
      }
      let publicationBusy = false;
      for (const registered of scopes()) {
        try {
          if (restoreEpoch() !== epoch) throw weeklyError('REPORT_RESTORE_BLOCKED');
          const paths = pathsFor(registered.id);
          if (paths?.demo === true) continue;
          const scope = resolveScope(paths, registered.id);
          const revisions = store.listWeekly(scope, { prune: true });
          if (!revisions.some(item => item.saturday === saturday)) await generate(scope, paths, saturday, epoch);
        } catch (error) {
          if (error.code === 'REPORT_WEEKLY_EXISTS') continue;
          if (error.code === 'REPORT_WEEKLY_PUBLICATION_BUSY') publicationBusy = true;
          if (latest) failures.set(registered.id, saturday);
          logger.error('Weekly report could not be completed for scope', registered.id);
        } finally {
          processedInSweep.add(registered.id);
        }
      }
      return publicationBusy;
  }

  function sweep(saturday = latestDueSaturday(now(), timezone)) {
    if (active) return activeSaturday === saturday ? active : active.then(() => sweep(saturday));
    activeSaturday = saturday;
    active = run(saturday).finally(() => { active = null; activeSaturday = null; processedInSweep.clear(); });
    return active;
  }

  function startSchedule(cron, lifecycle) {
    if (!lifecycle.isAccepting()) return;
    const retries = new Map();
    const tick = (saturday = latestDueSaturday(now(), timezone)) => {
      if (!lifecycle.isAccepting()) return;
      return lifecycle.run('weekly report sweep', () => sweep(saturday)).then(busy => {
        if (!busy || retries.has(saturday) || !lifecycle.isAccepting()) return;
        const timer = setTimeout(() => {
          retries.delete(saturday);
          void tick(saturday);
        }, PUBLICATION_LEASE_MS + 1000);
        timer.unref();
        retries.set(saturday, timer);
      }).catch(() => logger.error('Weekly report sweep unavailable.'));
    };
    const handle = cron.schedule('0 5 * * 6', () => tick(), { timezone });
    handle.on?.('execution:missed', () => { void tick(); });
    lifecycle.registerProducer('weekly report schedule', () => {
      handle.stop();
      for (const timer of retries.values()) clearTimeout(timer);
      retries.clear();
    });
    void tick();
  }

  async function get(paths, id, revisionId) {
    const epoch = restoreEpoch();
    const scope = resolveScope(paths, id);
    const revisions = store.listWeekly(scope);
    if (revisionId === undefined) {
      const failed = failures.get(id);
      const missing = failed && !revisions.some(item => item.saturday === failed);
      const activity = getRunningForScope(id, revisions);
      const missing_weeks = missingRuns(latestDueSaturday(now(), timezone), revisions, activity.running_week, failed);
      return { scope, timezone, revisions, missing_weeks, failed_week: missing ? failed : null, ...activity };
    }
    const revision = weeklyRevision(revisionId);
    if (!revisions.some(item => item.id === revision.id)) throw weeklyError('REPORT_WEEKLY_ABSENT');
    const decoded = await executor.decodeLatestReport({ scope, revision: revision.id });
    try {
      checkOwner(scope, paths, epoch);
      if (decoded.manifest?.reportId !== revision.id || decoded.manifest.savedAt !== revision.saved_at) {
        throw weeklyError('REPORT_WEEKLY_ABSENT');
      }
      return decoded;
    } catch (error) {
      await decoded.wireHandle?.close();
      throw error;
    }
  }

  function getRunningForScope(id, revisions) {
    const entry = runningScopes.get(id);
    if (entry) return { running: true, running_week: entry.saturday, stage: entry.stage };
    if (active && activeSaturday && !processedInSweep.has(id) && !revisions.some(item => item.saturday === activeSaturday)) {
      return { running: true, running_week: activeSaturday, stage: 'queued' };
    }
    return { running: false, running_week: null, stage: null };
  }

  function getFailureForScope(scope, id) {
    const failed = failures.get(id);
    if (!failed) return null;
    try {
      const revisions = store.listWeekly(scope);
      return revisions.some(item => item.saturday === failed) ? null : failed;
    } catch (_) {
      return failed;
    }
  }

  function listRevisions(scope) {
    return store.listWeekly(scope);
  }

  function setOnWeeklyPublished(listener) {
    publishedListener = typeof listener === 'function' ? listener : null;
  }

  return { sweep, get, startSchedule, timezone, getFailureForScope, getRunningForScope, listRevisions, setOnWeeklyPublished };
}

module.exports = { createWeeklyReports };
