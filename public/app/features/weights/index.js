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
    const epoch = ctx.state.evidenceEpoch || 0;
    const terrarium = ctx.state.activeTerrarium;
    const module = await import('./controller.js');
    if (token !== generation || epoch !== (ctx.state.evidenceEpoch || 0) || terrarium !== ctx.state.activeTerrarium) return;
    if (activeFeature && !await activeFeature.close()) return;
    if (token !== generation || epoch !== (ctx.state.evidenceEpoch || 0) || terrarium !== ctx.state.activeTerrarium) return;
    activeFeature = module.openWeightHistory(ctx, { terrarium, resident: button.dataset.residentWeights,
      name: button.dataset.residentName || 'Resident', archived: button.dataset.archived === 'true', trigger: button });
    } finally { switching = false; }
  });
}

export function invalidateResidentWeights() {
  generation++;
  activeFeature?.invalidate();
}
