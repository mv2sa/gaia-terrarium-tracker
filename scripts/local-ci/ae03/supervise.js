'use strict';

const { spawn } = require('child_process');
const path = require('path');
const { performance } = require('perf_hooks');
const { identity, groupAlive, POLICY } = require('../delivery-supervision');
const CLEANUP_BUDGET_MS = 120000;

// This supervises only npm's original group. Native coordinator groups are separate.
async function superviseGate({ cwd, scratchParent, npm, env, signal, runtimeMs,
  cleanupGraceMs = CLEANUP_BUDGET_MS }) {
  if (signal && signal.aborted) throw new Error('Gate already aborted.');
  if (!path.isAbsolute(npm) || !Number.isFinite(runtimeMs) || runtimeMs <= 0
      || runtimeMs > 2147483647 || !Number.isFinite(cleanupGraceMs) || cleanupGraceMs <= 0
      || cleanupGraceMs > 2147483647) throw new Error('Invalid gate supervision arguments.');
  const startedAt = Date.now();
  const deadline = performance.now() + runtimeMs;
  const child = spawn(npm, ['run', 'ci:all', '--', '--scratch-parent', scratchParent], {
    cwd, env, detached: true, shell: false, stdio: 'inherit',
  });
  let owned = null;
  if (child.pid) {
    try {
      const found = identity(child.pid);
      if (found.pid === child.pid && found.group === child.pid) owned = found;
    } catch (_) { /* Identity unavailable: never signal this PID. */ }
  }
  let closed = false, code = null, childSignal = null, stopped = false, timedOut = false;
  let exitedAt = null, cleanupDeadline = null;
  let wake;
  const notify = () => { if (wake) { const fn = wake; wake = null; fn(); } };
  child.once('error', notify);
  child.once('close', (exitCode, exitSignal) => {
    closed = true; exitedAt = Date.now(); code = exitCode; childSignal = exitSignal;
    if (!stopped && performance.now() >= deadline) stop(true);
    notify();
  });
  function stop(timeout = false) {
    if (stopped) return;
    stopped = true;
    timedOut = timeout;
    cleanupDeadline = performance.now() + cleanupGraceMs;
    if (owned && !closed) {
      try {
        const current = identity(owned.pid);
        if (current.pid === owned.pid && current.group === owned.group
            && current.start === owned.start && !['Z', 'X'].includes(current.state)) {
          process.kill(-owned.group, 'SIGTERM');
        }
      } catch (_) { /* Unknown or replaced identity is not signal authority. */ }
    }
    notify();
  }
  const onAbort = () => stop(performance.now() >= deadline);
  if (signal) signal.addEventListener('abort', onAbort, { once: true });
  if (signal && signal.aborted) stop();
  let groupGone = false;
  try {
    for (;;) {
      if (!closed && !stopped && performance.now() >= deadline) stop(true);
      if (closed && cleanupDeadline === null) cleanupDeadline = performance.now() + cleanupGraceMs;
      if ((closed || stopped) && child.pid) {
        try { groupGone = !groupAlive(child.pid); } catch (_) { groupGone = false; }
      }
      if (closed && groupGone) break;
      const limit = cleanupDeadline;
      if (limit !== null && performance.now() >= limit) break;
      const remaining = Math.max(1, limit === null ? deadline - performance.now()
        : Math.min(POLICY.pollMs, limit - performance.now()));
      await new Promise(resolve => {
        const timer = setTimeout(() => { wake = null; resolve(); }, remaining);
        wake = () => { clearTimeout(timer); resolve(); };
      });
    }
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
  }
  return { code, signal: childSignal, stopped, timedOut, closed, groupGone, startedAt, exitedAt };
}

module.exports = { superviseGate };
