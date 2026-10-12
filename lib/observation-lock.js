'use strict';

// Per-canonical-observation-file cross-process mutation lock (issue #238 PR4B0).
//
// Every Node writer of a `${date}-observations.jsonl` file — upload/catch-up/automation/keeper/
// award/caretaker/reanalyze paths, and feedback — must hold a shared cross-process lock across its
// final re-read → validate → mutate → durable-write critical section, so concurrent writers can
// never lose or duplicate care records. Single-file primitives take this lock via
// `withObservationLock`; the feedback transaction store deliberately writes observation bytes
// directly (not through `lib/observation-log-store.js`) because it journals multi-file transactions,
// and so acquires every affected observation lock, in lexical order, through
// `withObservationFilesLocked` while already holding its own `transaction.lock`. It is not the case
// that the store is the exclusive writer. The lock directory lives beside the observation files it
// guards, keyed by the exact canonical filename so a same-named file is always the same lock.
//
// Acquisition retries are ASYNC (never block the event loop): the generic protocol makes a single
// synchronous acquisition attempt and throws OBSERVATION_LOCK_BUSY when a live owner holds it; this
// wrapper awaits a bounded, jittered backoff between attempts. Critical sections passed as `fn` must
// be bounded filesystem/CPU work only — never CV, LLM, report generation, or other slow callbacks.

const path = require('path');
const { withFileMutationLock } = require('./fs-mutation-lock');

const OBSERVATION_LOCK_STALE_MS = 60 * 1000;
const OBSERVATION_LOCKS_DIRNAME = '.locks';
const OBSERVATION_FILE_RE = /^\d{4}-\d{2}-\d{2}-observations\.jsonl$/;
const DEFAULT_ACQUIRE_TIMEOUT_MS = 8000;
const DEFAULT_RETRY_BASE_MS = 15;
const DEFAULT_RETRY_MAX_MS = 150;

function observationLockBusyError() {
  return Object.assign(new Error('Observation log is locked by another writer.'), { code: 'OBSERVATION_LOCK_BUSY' });
}

function assertCanonicalObservationFile(fileName) {
  if (!OBSERVATION_FILE_RE.test(String(fileName || ''))) {
    throw Object.assign(new Error(`Not a canonical observation filename: ${fileName}`), { code: 'OBSERVATION_FILE_INVALID' });
  }
  return fileName;
}

// Lock directory keyed by the exact canonical filename, kept in a sibling `.locks/` directory of the
// resolved observations directory (excluded from backup + operational-data traversal). Keying by the
// intended basename means a rewrite's temp→rename of the data file never invalidates the held lock.
function observationLockDir(observationsDir, fileName) {
  assertCanonicalObservationFile(fileName);
  return path.join(path.resolve(observationsDir), OBSERVATION_LOCKS_DIRNAME, `${fileName}.lock`);
}

function sleep(ms, sleepImpl) {
  if (typeof sleepImpl === 'function') return sleepImpl(ms);
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Run `fn` under the observation lock for `observationsDir/fileName`, awaiting a bounded async
// backoff while another writer holds it. Rejects with OBSERVATION_LOCK_BUSY only if the timeout is
// exhausted; any error thrown by `fn` (after acquisition) propagates unchanged and is never retried.
async function withObservationLock(observationsDir, fileName, fn, options = {}) {
  const dir = options.lockDir || observationLockDir(observationsDir, fileName);
  const nowMs = options.nowMs || Date.now;
  const staleMs = Number.isFinite(Number(options.staleMs)) ? Number(options.staleMs) : OBSERVATION_LOCK_STALE_MS;
  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) ? Number(options.timeoutMs) : DEFAULT_ACQUIRE_TIMEOUT_MS;
  const baseDelay = Number.isFinite(Number(options.retryBaseMs)) ? Number(options.retryBaseMs) : DEFAULT_RETRY_BASE_MS;
  const maxDelay = Number.isFinite(Number(options.retryMaxMs)) ? Number(options.retryMaxMs) : DEFAULT_RETRY_MAX_MS;
  const lockOptions = { ...options, nowMs, staleMs, busyError: observationLockBusyError, lockDir: dir };
  const deadline = nowMs() + timeoutMs;
  let attempt = 0;
  let acquiredOnce = false;
  for (;;) {
    try {
      return await withFileMutationLock(dir, async () => { acquiredOnce = true; return fn(); }, lockOptions);
    } catch (err) {
      // Never retry once the critical section began running — that would repeat a partial mutation.
      if (acquiredOnce || err.code !== 'OBSERVATION_LOCK_BUSY' || nowMs() >= deadline) throw err;
      const backoff = Math.min(maxDelay, baseDelay * 2 ** attempt);
      const jittered = Math.max(1, Math.round(backoff * (0.5 + Math.random() * 0.5)));
      attempt += 1;
      await sleep(Math.min(jittered, Math.max(1, deadline - nowMs())), options.sleep);
    }
  }
}

module.exports = {
  OBSERVATION_LOCK_STALE_MS,
  OBSERVATION_LOCKS_DIRNAME,
  OBSERVATION_FILE_RE,
  observationLockBusyError,
  assertCanonicalObservationFile,
  observationLockDir,
  withObservationLock
};
