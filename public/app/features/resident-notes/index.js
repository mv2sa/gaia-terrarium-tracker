let activeFeature;
let generation = 0;
let switching = false;

export function bindResidentNotes(ctx) {
  ctx.deps.document.addEventListener('click', async event => {
    const button = event.target.closest('[data-resident-notes]');
    if (!button || switching) return;
    switching = true;
    try {
      const token = ++generation, epoch = ctx.state.evidenceEpoch || 0, terrarium = ctx.state.activeTerrarium;
      const module = await import('./controller.js');
      const current = () => token === generation && epoch === (ctx.state.evidenceEpoch || 0) && terrarium === ctx.state.activeTerrarium;
      if (!current() || (activeFeature && !await activeFeature.close()) || !current()) return;
      activeFeature = module.openResidentNotes(ctx, { terrarium, resident: button.dataset.residentNotes,
        name: button.dataset.residentName || 'Resident', archived: button.dataset.archived === 'true', trigger: button });
    } finally { switching = false; }
  });
}

export function invalidateResidentNotes() {
  generation++;
  activeFeature?.invalidate();
}
