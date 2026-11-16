export async function initializeAppShell({
  setupEventListeners,
  appContext,
  fetchAuthRole,
  loadExperimentalFeatures,
  refreshDemoModeRibbon,
  autoEnterDemoSandboxForDemoRole,
  fetchTerrariums,
  openOnboarding,
  loadStateFromUrl,
  markAppShellReady,
  startNonessentialWork
}) {
  await fetchAuthRole();
  // Resolve the synthetic workspace before reading any installation-wide
  // experimental state. Demo sessions must never ask the real endpoint.
  await refreshDemoModeRibbon(appContext.state.auth);
  // The gate binds closed synchronously and resolves its optional setting read
  // in the background. Monitoring, care and the shell must not wait on it.
  if (typeof loadExperimentalFeatures === 'function') void loadExperimentalFeatures();
  setupEventListeners(appContext);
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
