'use strict';

const { tryLockReportDirectory } = require('./report-directory-lock');
const { weeklyRevision } = require('./weekly-report-periods');
const { withFileMutationLock } = require('./fs-mutation-lock');

const RETENTION_MS = 12 * 7 * 86400000;
const PUBLICATION_LEASE_MS = 10 * 60 * 1000;
const WEEKLY_STAGE = '.weekly-publication.tmp';

function publicationBusy() {
  return Object.assign(new Error('Weekly publication is busy.'), { code: 'REPORT_WEEKLY_PUBLICATION_BUSY' });
}

function removeAbandonedStage(fs, context) {
  const file = `/proc/self/fd/${context.dirFd}/${WEEKLY_STAGE}`;
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0) throw new Error('Unsafe weekly staging file.');
  context.recheck();
  fs.unlinkSync(file);
}

function beginWeeklyStage(fs, context) {
  if (!tryLockReportDirectory(context.dirFd)) throw publicationBusy();
  removeAbandonedStage(fs, context);
  return WEEKLY_STAGE;
}

function weeklyFiles(fs, context, scope, nowMs, prune) {
  if (!context) return [];
  const base = `/proc/self/fd/${context.dirFd}`;
  if ((fs.fstatSync(context.dirFd).mode & 0o077) !== 0) throw new Error('Weekly history directory is not private.');
  const revisions = [];
  const names = fs.readdirSync(base);
  if (prune && names.includes(WEEKLY_STAGE) && tryLockReportDirectory(context.dirFd)) removeAbandonedStage(fs, context);
  for (const name of names) {
    if (!name.startsWith('weekly-') || !name.endsWith('.json')) continue;
    const revision = weeklyRevision(name.slice(0, -5));
    const file = `${base}/${name}`;
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0) throw new Error('Unsafe weekly report file.');
    if (nowMs - Date.parse(revision.saved_at) >= RETENTION_MS) {
      if (prune) {
        context.recheck();
        try { fs.unlinkSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
    } else if (scope.kind === revision.kind) revisions.push(revision);
  }
  context.recheck();
  return revisions.sort((a, b) => b.saturday.localeCompare(a.saturday) || b.saved_at.localeCompare(a.saved_at));
}

// The lock covers only the synchronous final check and rename. Workers and disk staging run outside it.
function commitWeeklyFile(fs, context, commit) {
  return withFileMutationLock(`/proc/self/fd/${context.dirFd}/.weekly-publication-lock`, commit, {
    fsImpl: fs, staleMs: PUBLICATION_LEASE_MS,
    busyError: publicationBusy
  });
}

module.exports = { weeklyFiles, commitWeeklyFile, beginWeeklyStage, PUBLICATION_LEASE_MS };
