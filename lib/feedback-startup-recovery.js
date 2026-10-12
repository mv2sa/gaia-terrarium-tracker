'use strict';

async function recoverFeedbackBeforeStartup({ capabilities, loadRegistry, getRegistryTerrariums, getTerrariumPaths, recoverPendingFeedbackTransactions }) {
  if (capabilities?.resident_context_runtime !== true) return [];
  const registry = loadRegistry({ strict: true });
  const results = [];
  for (const terrarium of getRegistryTerrariums(registry)) {
    results.push(await recoverPendingFeedbackTransactions(getTerrariumPaths(terrarium.id)));
  }
  return results;
}

module.exports = { recoverFeedbackBeforeStartup };
