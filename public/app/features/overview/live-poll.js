import { isAppIdle } from '../../core/idle-return.js';
import { loadOverview } from './index.js';

let dispose = null;

function isOverviewActive(doc) {
  const pane = doc.getElementById('tab-overview');
  return Boolean(pane && pane.classList.contains('active'));
}

function isDocVisible(doc) {
  return doc.visibilityState === 'visible' && !doc.hidden;
}

export function startOverviewLivePoll(ctx, options = {}) {
  stopOverviewLivePoll();
  const doc = options.doc || ctx?.deps?.document || (typeof document !== 'undefined' ? document : null);
  const win = options.win || (typeof window !== 'undefined' ? window : null);
  const intervalMs = options.intervalMs || 60000;
  if (!doc || !win) return;

  const runner = options.loadOverview || ctx?.deps?.loadOverview || loadOverview;
  const idleChecker = options.isIdle || isAppIdle;
  let timer = null;
  let generation = 0;

  function cancel() {
    generation++;
    if (timer !== null) win.clearTimeout(timer);
    timer = null;
  }

  async function tick() {
    cancel();
    const visit = generation;
    if (!isOverviewActive(doc) || !isDocVisible(doc)) return;
    try {
      if (!idleChecker()) await runner(ctx, { background: true });
    } finally {
      // An old read can settle after this visit has ended or another poll has taken over.
      if (visit === generation && isOverviewActive(doc) && isDocVisible(doc)) {
        timer = win.setTimeout(tick, intervalMs);
      }
    }
  }

  dispose = () => {
    cancel();
    doc.removeEventListener('visibilitychange', tick);
  };
  doc.addEventListener('visibilitychange', tick);
  if (isDocVisible(doc)) timer = win.setTimeout(tick, intervalMs);
}

export function stopOverviewLivePoll() {
  dispose?.();
  dispose = null;
}
