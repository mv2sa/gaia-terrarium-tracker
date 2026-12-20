import { captureHistoryAction } from '../residents/roster-scope.js';

let activeFeature;
let generation = 0;
let switching = false;

export function bindResidentNotes(ctx) {
  ctx.deps.document.addEventListener('click', async event => {
    const button = event.target.closest('[data-resident-notes]');
    if (!button || switching) return;
    switching = true;
    try {
      const token = ++generation;
      const scope = captureHistoryAction(ctx.state, button, 'residentNotes');
      const current = () => token === generation && scope.rosterCurrent();
      if (!current()) return;
      const module = await import('./controller.js');
      if (!current() || (activeFeature && !await activeFeature.close()) || !current()) return;
      activeFeature = module.openResidentNotes(ctx, scope);
    } finally { switching = false; }
  });
}

export function invalidateResidentNotes() {
  generation++;
  activeFeature?.invalidate();
}
