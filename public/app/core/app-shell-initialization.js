export async function initializeAppShell({
  setupEventListeners,
  appContext,
  fetchAuthRole,
  refreshDemoModeRibbon,
  autoEnterDemoSandboxForDemoRole,
  fetchTerrariums,
  openOnboarding,
  loadStateFromUrl,
  markAppShellReady,
  startNonessentialWork
}) {
  await fetchAuthRole();
  setupEventListeners(appContext);
  await refreshDemoModeRibbon(appContext.state.auth);
  if (typeof autoEnterDemoSandboxForDemoRole === 'function') {
    await autoEnterDemoSandboxForDemoRole();
  }
  const { needsSetup } = await fetchTerrariums();
  if (needsSetup) {
    openOnboarding(true);
    markAppShellReady();
    return 'onboarding';
  }

  loadStateFromUrl();
  markAppShellReady();
  startNonessentialWork();
  return 'dashboard';
}
