import { captureHistoryAction } from '../residents/roster-scope.js';

let activeFeature;
let generation = 0;
let switching = false;

export function bindResidentWeights(ctx) {
  ctx.deps.document.addEventListener('click', async event => {
    const button = event.target.closest('[data-resident-weights]');
    if (!button || switching) return;
    switching = true;
    try {
      const token = ++generation;
      const scope = captureHistoryAction(ctx.state, button, 'residentWeights');
      const current = () => token === generation && scope.rosterCurrent();
      if (!current()) return;
      const module = await import('./controller.js');
      if (!current() || (activeFeature && !await activeFeature.close()) || !current()) return;
      activeFeature = module.openWeightHistory(ctx, scope);
    } finally { switching = false; }
  });
}

export function invalidateResidentWeights() {
  generation++;
  activeFeature?.invalidate();
}
