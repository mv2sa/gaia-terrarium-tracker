import { requirePorts } from '../../core/ports.js';
import { registerUnloadGuard } from '../../core/unload-guard.js';
import { appState } from '../../app-state.js';
import {
  anySettingsFormDirty,
  registerSettingsInvalidationHook,
  registerSettingsSectionExpandHook,
  registerSettingsVisibilityHook,
  settingsBlockDetails,
  setupSettingsSubPages,
  setupSettingsCollapsibles,
  activateSettingsSubPage,
  init as initState
} from './state.js';
import {
  saveTerrariumBranding,
  setupSystemSettingsControls,
  init as initSystem
} from './system.js';
import { init as initSensors, loadSensorAssignment, setupSensorAssignment } from './sensors.js';
import { saveBaseline, init as initBaseline } from './baseline.js';
import {
  initBaskingProbes,
  cancelPendingBaskingProbesDiscovery,
  invalidateBaskingProbesDiscovery,
  bindBaskingProbes,
  maybeRefreshBaskingProbesDiscovery,
  refreshBaskingProbesDiscovery
} from './basking-probes.js';
import { initHardwareCards, bindHardwareCards } from './hardware-cards.js';
import { setupPasskeysControls, init as initPasskeys } from './passkeys.js';
import { setupCameraLiveControls, init as initCameraLive } from './camera-live.js';
import { setupLiveMonitorModeControls, init as initLiveMonitorMode } from './live-monitor-mode.js';
import { setupArchiveControls, init as initArchive } from './archive.js';

export function init(ctx) {
  initState(ctx);
  registerSettingsInvalidationHook(invalidateBaskingProbesDiscovery);
  registerSettingsSectionExpandHook(section => {
    if (section?.id === 'settings-environment-targets') {
      void maybeRefreshBaskingProbesDiscovery();
    }
  });
  registerSettingsVisibilityHook(event => {
    if (
      (event?.type === 'section-collapse' && event.section?.id === 'settings-environment-targets') ||
      (event?.type === 'subpage-change' && event.subPageId !== 'environmental-setup') ||
      event?.type === 'tab-hidden'
    ) {
      cancelPendingBaskingProbesDiscovery();
    }
  });
  initSystem(ctx);
  initSensors(ctx);
  initBaseline(ctx);
  initBaskingProbes(ctx);
  initHardwareCards(ctx);
  initPasskeys(ctx);
  initCameraLive(ctx);
  initLiveMonitorMode(ctx);
  if (typeof initArchive === 'function') initArchive(ctx);
  return ctx;
}

export function bindSettingsControls(ctx, ports, { signal } = {}) {
  const { setupAccountManagementControls } = requirePorts('Settings', ports, ['setupAccountManagementControls']);
  const effectiveCtx = ctx ? {
    ...ctx,
    deps: {
      document: typeof document !== 'undefined' ? document : null,
      ...(ctx.deps || {})
    }
  } : { state: appState, deps: { document: typeof document !== 'undefined' ? document : null }, actions: {} };
  init(effectiveCtx);

  setupSettingsSubPages();
  setupSettingsCollapsibles();
  const initialSubPage = effectiveCtx?.state?.activeSettingsSubPage ?? appState.activeSettingsSubPage;
  activateSettingsSubPage(initialSubPage);

  registerUnloadGuard('settings-unsaved', () => anySettingsFormDirty(), settingsBlockDetails);

  const options = signal ? { signal } : undefined;
  const doc = ctx?.deps?.document || (typeof document !== 'undefined' ? document : null);

  const brandingForm = doc?.getElementById('terrarium-branding-form');
  if (brandingForm) {
    brandingForm.addEventListener('submit', saveTerrariumBranding, options);
  }

  const baselineForm = doc?.getElementById('baseline-form');
  if (baselineForm) {
    baselineForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      await saveBaseline();
    }, options);
  }

  setupSensorAssignment();
  bindBaskingProbes(effectiveCtx, { signal });
  bindHardwareCards(effectiveCtx, { signal });
  setupSystemSettingsControls();
  setupCameraLiveControls();
  setupLiveMonitorModeControls();
  setupPasskeysControls();
  setupArchiveControls();
  setupAccountManagementControls();
}

export * from './constants.js';
export * from './state.js';
export * from './system.js';
export { loadSensorAssignment };
export { removeSensorProbe, renderSensorAssignment, setupSensorAssignment } from './sensors.js';
export * from './baseline.js';
export { refreshBaskingProbesDiscovery };
export * from './passkeys.js';
export * from './camera-live.js';
export * from './live-monitor-mode.js';
export { setupArchiveControls };
