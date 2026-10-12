import { isAppIdle } from '../../core/idle-return.js';
import { loadOverview } from './index.js';

let pollTimer = null;
let activeCtx = null;
let visibilityHandler = null;
let boundDoc = null;
let currentIntervalMs = 60000;
let customDeps = {};

function isOverviewActive(doc) {
  const pane = doc.getElementById('tab-overview');
  return Boolean(pane && pane.classList.contains('active'));
}

function isDocVisible(doc) {
  return doc.visibilityState === 'visible' && !doc.hidden;
}

export function startOverviewLivePoll(ctx, options = {}) {
  activeCtx = ctx;
  customDeps = options;
  const doc = options.doc || ctx?.deps?.document || (typeof document !== 'undefined' ? document : null);
  const win = options.win || (typeof window !== 'undefined' ? window : null);
  const intervalMs = options.intervalMs || 60000;
  currentIntervalMs = intervalMs;

  stopOverviewLivePoll({ doc, win });

  if (!doc || !win) return;

  boundDoc = doc;
  const runner = options.loadOverview || ctx?.deps?.loadOverview || loadOverview;
  const idleChecker = options.isIdle || customDeps.isIdle || isAppIdle;

  const tick = async () => {
    pollTimer = null;
    if (!isOverviewActive(doc)) {
      stopOverviewLivePoll({ doc, win });
      return;
    }
    if (!isDocVisible(doc)) {
      return;
    }
    if (idleChecker && idleChecker()) {
      scheduleNext();
      return;
    }
    try {
      await runner(activeCtx, { background: true });
    } finally {
      if (isOverviewActive(doc)) {
        scheduleNext();
      }
    }
  };

  function scheduleNext() {
    if (pollTimer) win.clearTimeout(pollTimer);
    pollTimer = win.setTimeout(tick, currentIntervalMs);
  }

  visibilityHandler = async () => {
    if (!isOverviewActive(doc)) return;
    if (isDocVisible(doc)) {
      if (idleChecker && idleChecker()) {
        scheduleNext();
        return;
      }
      try {
        await runner(activeCtx, { background: true });
      } finally {
        if (isOverviewActive(doc)) {
          scheduleNext();
        }
      }
    } else {
      if (pollTimer) {
        win.clearTimeout(pollTimer);
        pollTimer = null;
      }
    }
  };

  doc.addEventListener('visibilitychange', visibilityHandler);
  scheduleNext();
}

export function stopOverviewLivePoll(options = {}) {
  const win = options.win || (typeof window !== 'undefined' ? window : null);
  const doc = options.doc || boundDoc || (typeof document !== 'undefined' ? document : null);
  if (win && pollTimer) {
    win.clearTimeout(pollTimer);
  }
  pollTimer = null;
  if (doc && visibilityHandler) {
    doc.removeEventListener('visibilitychange', visibilityHandler);
  }
  visibilityHandler = null;
  boundDoc = null;
}
