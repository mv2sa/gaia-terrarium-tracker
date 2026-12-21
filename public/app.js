import {
  openModal as componentOpenModal,
  closeModal as componentCloseModal,
  isModalOpen as componentIsModalOpen,
  renderIcon as componentRenderIcon,
  renderEmptyState as componentRenderEmptyState,
  renderErrorState as componentRenderErrorState,
  showConfirmDialog as componentShowConfirmDialog,
} from './components.js';
import { initBrowserSentry } from './app/core/sentry-browser.js';
import { bindAppWhitespaceNormalization } from './app/core/form-validation.js';
import { bindClockPreference, formatDisplayDateTime } from './app/core/clock-preference.js';
import { bindIdleReturn, releaseFieldDrafts } from './app/core/idle-return.js';
import { installUnloadGuard, showLastUnloadBlockDiagnostic } from './app/core/unload-guard.js';
import { createReportRequests } from './app/core/report-requests.js';
import { createOverviewReadingSettings } from './app/features/settings/overview-reading.js';
import * as temperature from './app/domain/temperature.js';
import { formatTargetInputValue } from './app/domain/environment-targets.js';
import {
  escapeHtml,
  escapeAttr
} from './app/domain/html-escape.js';
import * as observationIdentity from './app/features/observation-identity.js';
import * as uiPrimitives from './app/core/ui-primitives.js';
import * as tooltipFeature from './app/core/tooltip.js';
import { bindResidentWeights, invalidateResidentWeights } from './app/features/weights/index.js';
import { bindResidentNotes, invalidateResidentNotes } from './app/features/resident-notes/index.js';
import { invalidateLightboxMedia as invalidateLightboxMediaFeature } from './app/core/lightbox-recovery.js';
import * as tabUrlController from './app/features/core/tab-url-controller.js';
import { retainHeaderDate } from './app/features/core/header-date.js';
import { isValidCivilDate } from './app/domain/civil-date.js';
import {
  bindOverview,
  loadOverview as loadOverviewFeature,
  startOverviewLivePoll as startOverviewLivePollFeature,
  stopOverviewLivePoll as stopOverviewLivePollFeature,
  stopLiveCameraFeeds as stopLiveCameraFeedsFeature,
  startLiveMonitorMode as startLiveMonitorModeFeature,
  syncLiveMonitorMode as syncLiveMonitorModeFeature
} from './app/features/overview/index.js';
import { bindTimeline, loadTimeline } from './app/features/timeline/index.js';
import { invalidateEvidenceViews as invalidateEvidenceViewsFeature } from './app/features/evidence/paging.js';
import * as timelapsePlayerFeature from './app/features/core/timelapse-player.js';
import {
  init as initRequestContextFeature,
  captureRequestContext,
  requestContextIsCurrent
} from './app/features/core/request-context.js';
import {
  init as initCaretakerModalFeature,
  closeCaretakerModal
} from './app/features/core/caretaker-modal.js';
import {
  init as initRenderStatusFeature,
  checkRenderStatus
} from './app/features/core/render-status.js';
import { bindShellListeners } from './app/features/core/event-listeners.js';
import { bindTimelapseControls } from './app/features/core/timelapse-controls.js';
import { bindCaretakerControls } from './app/features/observations/caretaker-controls.js';
import { bindSettingsControls } from './app/features/settings/index.js';
import { bindTerrariumManagerControls } from './app/features/terrarium-manager/index.js';
import { bindOnboardingControls } from './app/features/onboarding/index.js';
import { bindBackupRestoreControls } from './app/features/backup-restore/index.js';
import { bindResidentsControls } from './app/features/residents/index.js';
import { appState } from './app/app-state.js';
import { appContext } from './app/runtime-context.js';
import { currentRole, fetchAuthRole } from './app/features/auth/role.js';
import { createKeeperApi } from './app/features/keeper-ai/api.js';
import { isLatestReportLoading, loadLatestReport as loadLatestReportForKeeper } from './app/features/reports/latest.js';
import { canUseKeeperProvider, keeperIdentityKey } from './app/features/keeper-ai/identity.js';
import { createDemoKeeperApi, routeKeeperReviewApi } from './app/features/keeper-ai/demo.js';
import { initKeeperReview, bindKeeperReview, enterKeeperReview, invalidateKeeperReview, keeperSnapshotChanged, keeperReviewHasWork, syncKeeperReviewAdmission, syncKeeperPreparationControls } from './app/features/keeper-ai/review.js';
import { createWeeklyPanelController } from './app/features/keeper-ai/weekly-panel.js';
import { createSavedReviewsController } from './app/features/keeper-ai/saved-reviews.js';
import { createWeeklyBadgesController } from './app/features/keeper-ai/weekly-badges.js';
import { bindKeeperSettings, invalidateKeeperSettings, loadKeeperSettings as loadKeeperSettingsFeature, keeperSettingsHasWork, syncKeeperSettingsAdmission } from './app/features/keeper-ai/setup.js';
import { initKeeperCare, bindKeeperCare, enterKeeperCare, invalidateKeeperCare, refreshKeeperCare } from './app/features/residents/keeper-care.js';
import { createKeeperCarePorts } from './app/features/residents/keeper-care-ports.js';
import { stageKeeperCareDraft } from './app/features/residents/care-profiles.js';
import { snapshotFormFields, switchSettingsSubPage } from './app/features/settings/state.js';
import {
  initializeExperimentalFeatures,
  recheckRecordAccount,
  syncExperimentalIdentity
} from './app/features/experimental-features.js';
import { bindBuzz, syncBuzz } from './app/features/buzz/index.js';
import {
  bindFleetReview,
  refreshFleetReview as refreshFleetReviewFeature,
  syncFleetReviewOverviewCue as syncFleetReviewOverviewCueFeature,
  stopFleetReviewOverviewPoll as stopFleetReviewOverviewPollFeature,
  invalidateFleetReview as invalidateFleetReviewFeature,
  closeFleetBriefingForTabExit as closeFleetBriefingForTabExitFeature,
  invalidateFleetBriefing as invalidateFleetBriefingFeature,
  syncFleetBriefingAdmission
} from './app/features/fleet-review/index.js';
import {
  bindTroubleshooter,
  openDiagnosticTroubleshooter as openDiagnosticTroubleshooterFeature,
  syncTroubleshooterAdmission,
  closeTroubleshooterForTabExit as closeTroubleshooterForTabExitFeature,
  invalidateTroubleshooter as invalidateTroubleshooterFeature
} from './app/features/troubleshooter/index.js';
import { experimentalFeatureEnabled } from './app/core/experimental-access.js';
import { legacyProtectedExportActive, syncExperimentalLegacyExport } from './app/features/residents/legacy-profile-media-export.js';
import { init as initBrowserCompatibility, installScopedFetch } from './app/core/browser-compatibility.js';
import { initializeAppShell as initializeAppShellFeature } from './app/core/app-shell-initialization.js';
import { markAppShellFailed, markAppShellReady } from './app/core/loading-splash.js';
import {
  init as initTerrariumManagerFeature,
  apiPathForTerrarium,
  fetchTerrariums as fetchTerrariumsFeature,
  populateSwitcher,
  replaceRemovedSelection,
  switchActiveTerrarium,
  getTerrariumIdFromUrl,
  getActiveTerrarium,
  getTerrariumEmoji,
  getTerrariumName,
  applyTerrariumSettings,
  fetchConfig
} from './app/features/terrarium-manager/index.js';
import {
  init as initBackupRestoreFeature,
  refreshDemoModeRibbon as refreshDemoModeRibbonFeature,
  startDemoModeFromOnboarding as startDemoModeFromOnboardingFeature,
  autoEnterDemoSandboxForDemoRole as autoEnterDemoSandboxForDemoRoleFeature,
  exitDemoMode as exitDemoModeFeature,
  downloadBackupArchive as downloadBackupArchiveFeature,
  dryRunRestoreArchive as dryRunRestoreArchiveFeature,
  applyRestoreArchive as applyRestoreArchiveFeature,
  setupDataProtectionControls,
  syncExperimentalBackupAvailability,
  experimentalBackupWorkStatus
} from './app/features/backup-restore/index.js';
import {
  init as initObservationsFeature,
  bind as bindObservationsFeature
} from './app/features/observations/index.js';
import {
  init as initUploadsFeature,
  bind as bindUploadsFeature
} from './app/features/uploads/index.js';
import {
  init as initTrendsFeature,
  bind as bindTrendsFeature,
  loadTrends as loadTrendsFeature,
  cssChartColor as cssChartColorFeature
} from './app/features/trends/index.js';
import { leaveTrends as leaveTrendsFeature } from './app/features/trends/chart-state.js';
import {
  init as initScheduleActivityFeature
} from './app/features/trends/schedule-activity.js';
import {
  init as initReportsFeature,
  bindReports as bindReportsFeature,
  enterReports as enterReportsFeature,
  invalidateReports as invalidateReportsFeature
} from './app/features/reports/index.js';

import {
  init as initOnboardingFeature,
  setOnboardingError,
  openOnboarding,
  closeOnboarding,
  loadOnboardingChecklist,
  loadSetupValidation
} from './app/features/onboarding/index.js';
import {
  init as initDiagnosticsFeature,
  setupSupportDiagnosticsControls
} from './app/features/diagnostics/index.js';
import {
  init as initSensorsFeature
} from './app/features/sensors/index.js';
import {
  init as initSettingsFeature,
  hasPendingSettingsWrite,
  updateBaselineFormSaveAvailability,
  markSettingsFormClean,
  captureSettingsContext,
  settingsContextIsCurrent,
  beginSettingsWrite,
  finishSettingsWrite,
  refreshSettingsFormsForTerrarium,
  anySettingsFormDirty,
  confirmDiscardSettingsChanges,
  invalidateSettingsForms,
  notifySettingsTabHidden,
  activateSettingsSubPage,
  loadSensorAssignment,
  removeSensorProbe,
  loadBaseline as loadBaselineFeature,
  setEnvironmentTargetSource,
  convertTargetTemperatureInputsUnit,
  updateTargetTemperatureControls,
  refreshUnitSensitiveBaselineDisplays,
  populateEnvironmentTargetFields,
  populateBaselineForm,
  acceptCommittedRoster,
  loadPasskeyCapability,
  loadCameraLiveConfig,
  resetCameraLiveConfig,
  loadLiveMonitorModeSetting,
  resetLiveMonitorModeSetting,
  confirmSettingsSubPageSwitch,
  isValidSettingsSectionId,
  resolveSettingsSubPageId,
  settingsSubPageById
} from './app/features/settings/index.js';
import {
  init as initResidentsFeature,
  renderResidentRoster,
  collectResidentsForBaseline,
  collectCareProfilesForBaseline,
  updateCareSheetLabels,
  renderCareProfiles,
  readCareSheetFile
} from './app/features/residents/index.js';

let accountManagementFeature;
async function accountManagementCall(name, args) {
  accountManagementFeature ||= await import('./app/features/settings/account-management.js');
  accountManagementFeature.init(appContext);
  return accountManagementFeature[name](...args);
}
function loadAccountRoster(...args) { return accountManagementCall('loadAccountRoster', args); }
function setupAccountManagementControls(...args) { return accountManagementCall('setupAccountManagementControls', args); }

function callWindowUi(name, fallback, args) {
  const override = typeof window !== 'undefined' ? window[name] : null;
  return typeof override === 'function' && override !== fallback
    ? override(...args)
    : fallback(...args);
}

function openModal(...args) { return callWindowUi('openModal', componentOpenModal, args); }
function closeModal(...args) { return callWindowUi('closeModal', componentCloseModal, args); }
function isModalOpen(...args) { return callWindowUi('isModalOpen', componentIsModalOpen, args); }
function renderIcon(...args) { return callWindowUi('renderIcon', componentRenderIcon, args); }
function renderEmptyState(...args) { return callWindowUi('renderEmptyState', componentRenderEmptyState, args); }
function renderErrorState(...args) { return callWindowUi('renderErrorState', componentRenderErrorState, args); }
function showConfirmDialog(...args) { return callWindowUi('showConfirmDialog', componentShowConfirmDialog, args); }
function startRegistration(...args) {
  return callWindowUi('startRegistration', async (optionsArg) => {
    const mod = await import('./vendor/simplewebauthn-browser/index.js');
    return mod.startRegistration(optionsArg);
  }, args);
}

appState.activeTerrarium = getTerrariumIdFromUrl();

function lockBodyScroll(lockId) { return uiPrimitives.lockBodyScroll(lockId); }
function unlockBodyScroll(lockId) { return uiPrimitives.unlockBodyScroll(lockId); }

appContext.deps.apiPathForTerrarium = apiPathForTerrarium;
installScopedFetch(appContext, window);

const dateInput = document.getElementById('date-select');
if (dateInput) dateInput.value = appState.selectedDate;

export async function updateAppVersion() {
  const footer = document.getElementById('app-footer');
  const versionEl = document.getElementById('app-version');
  if (!footer) return;
  try {
    const resp = await window.fetch('/api/version');
    if (!resp?.ok) throw new Error('Failed to fetch version');
    const payload = await resp.json();
    if (typeof payload?.version === 'string' && payload.version.trim()) {
      const version = payload.version.trim();
      if (versionEl) versionEl.textContent = version;
      else footer.textContent = version;
      footer.hidden = false;
      return;
    }
    throw new Error('Invalid version payload');
  } catch {
    footer.hidden = true;
    if (versionEl) versionEl.textContent = '';
  }
}

// ─── Initialization ──────────────────────────────────────────────────
async function initializeAppShell({ signal } = {}) {
  bindClockPreference();
  bindIdleReturn(appContext);
  installUnloadGuard(window);
  const shellOutcome = await initializeAppShellFeature({
    setupEventListeners: (ctx) => bindAppControls(ctx, { signal }),
    appContext,
    fetchAuthRole,
    loadExperimentalFeatures: () => initializeExperimentalFeatures(appContext, { signal }),
    refreshDemoModeRibbon,
    autoEnterDemoSandboxForDemoRole,
    fetchTerrariums,
    openOnboarding,
    loadStateFromUrl,
    markAppShellReady,
    startNonessentialWork: () => {
      showLastUnloadBlockDiagnostic(appContext);
      fetchConfig();
      checkRenderStatus();
    }
  });
  void updateAppVersion();
  return shellOutcome;
}

const appShellLifecycle = new AbortController();
window.addEventListener('pagehide', event => {
  if (!event.persisted) appShellLifecycle.abort();
});

document.addEventListener('DOMContentLoaded', () => {
  void initBrowserSentry();
  initializeAppShell({ signal: appShellLifecycle.signal }).catch(error => {
    console.error('App shell initialization failed:', error);
    markAppShellFailed(error);
  });
});

async function refreshDemoModeRibbon(authStatus = null) {
  return refreshDemoModeRibbonFeature(authStatus);
}

async function startDemoModeFromOnboarding() {
  return startDemoModeFromOnboardingFeature();
}

async function autoEnterDemoSandboxForDemoRole() {
  return autoEnterDemoSandboxForDemoRoleFeature();
}

async function exitDemoMode() {
  return exitDemoModeFeature();
}

function setSelectedDateAndSync(date = new Date().toLocaleDateString('en-CA'), tabId = getActiveTabId()) {
  if (!isValidCivilDate(date)) date = retainHeaderDate(appContext);
  appState.selectedDate = date;
  if (dateInput) dateInput.value = date;
  syncStateToUrl(appState.selectedDate, tabId, appState.activeTerrarium);
}

async function readJsonResponse(resp) { return resp.json(); }

async function downloadBackupArchive() {
  return downloadBackupArchiveFeature();
}

async function dryRunRestoreArchive() {
  return dryRunRestoreArchiveFeature();
}

async function applyRestoreArchive() {
  return applyRestoreArchiveFeature();
}

async function fetchData() {
  if (getActiveTabId() === 'tab-timeline') return loadTimeline(appContext);
  if (getActiveTabId() === 'tab-overview') return loadOverview();
}

function loadOverview() {
  if (experimentalFeatureEnabled(appContext, 'keeper_ai')) void keeperWeeklyBadges.refreshBadges({ surface: 'overview' });
  return loadOverviewFeature(appContext);
}
function startOverviewLivePoll() { return startOverviewLivePollFeature(appContext); }
function stopOverviewLivePoll() {
  stopFleetReviewOverviewPollFeature(appContext);
  return stopOverviewLivePollFeature();
}
function stopLiveCameraFeeds() { return stopLiveCameraFeedsFeature(); }
function startLiveMonitorMode() { return startLiveMonitorModeFeature(appContext); }
function syncLiveMonitorMode(...args) { return syncLiveMonitorModeFeature(...args); }
function refreshTimeline({ expectedScope, editor } = {}) {
  if (getActiveTabId() === 'tab-timeline') return loadTimeline(appContext, { refresh: true, expectedScope, editor });
}
function invalidateEvidenceViews(options = {}) {
  const result = invalidateEvidenceViewsFeature(appContext, options);
  if (options.scopeChanged !== false) invalidateReports({ reason: 'evidence-reset' });
  return result;
}
function invalidateLightboxMedia() { return invalidateLightboxMediaFeature(appContext); }

const reportRequests = createReportRequests({ fetch: (...args) => window.fetch(...args), apiPathForTerrarium });
const { requestReport, requestLatestReport, requestReportProgress, requestWeeklyReport } = reportRequests;
const getKeeperReportContext = () => ({ snapshot: appState.reportsView?.snapshot, scopeId: appState.activeTerrarium,
  blocked: Boolean(appState.reportsView?.scopeBlocked), demo: appState.demoModeActive,
  latestLoading: isLatestReportLoading(appContext),
  epoch: [appState.evidenceEpoch, keeperIdentityKey(appState.auth)].join('|') });
const keeperApi = createKeeperApi({
  fetch: (...args) => window.fetch(...args),
  apiPathForTerrarium,
  isDemoMode: () => appState.demoModeActive === true
});
async function loadBaseline(...args) {
  const result = await loadBaselineFeature(...args);
  if (appState.currentBaseline) void enterKeeperCare(appContext);
  return result;
}
const keeperCarePorts = createKeeperCarePorts({ ctx: appContext, getActiveTabId, canUseProvider: canUseKeeperProvider,
  identityKey: keeperIdentityKey, hasPendingSettingsWrite, snapshotFormFields,
  stageDraft: (result, captured) => stageKeeperCareDraft(appContext, result, captured), showConfirmDialog,
  api: { status: options => keeperApi.status(options), draft: options => keeperApi.draftCare(options),
    compare: options => keeperApi.compareCare(options), test: options => keeperApi.testCare(options) } });
const canUseKeeperProviderCurrent = () => !appState.experimentalFeatures?.scopeChanged && canUseKeeperProvider(appState.auth);
const keeperWorkspaceKey = () => [appState.evidenceEpoch || 0, appState.demoModeActive,
  appState.demoTerrariumId, appState.activeTerrarium, appState.auth?.userId, appState.auth?.role,
  appState.auth?.authenticated].join('|');
const keeperWeeklyBadges = createWeeklyBadgesController(appContext, {
  api: keeperApi, canUseProvider: canUseKeeperProviderCurrent,
  getIdentityKey: () => keeperIdentityKey(appState.auth), isDemo: () => appState.demoModeActive,
  getWorkspaceKey: keeperWorkspaceKey, getActiveTabId
});
const keeperWeeklyPanel = createWeeklyPanelController(appContext, {
  api: keeperApi, canUseProvider: canUseKeeperProviderCurrent,
  isOwner: () => appState.auth?.role === 'owner', isDemo: () => appState.demoModeActive,
  getIdentityKey: () => keeperIdentityKey(appState.auth), getActiveTabId,
  showConfirmDialog: (...args) => showConfirmDialog(...args),
  onStatusChanged: () => void keeperWeeklyBadges.refreshBadges()
});
const keeperSavedReviews = createSavedReviewsController(appContext, {
  api: keeperApi, canUseProvider: canUseKeeperProviderCurrent,
  isDemo: () => appState.demoModeActive,
  getIdentityKey: () => keeperIdentityKey(appState.auth), getActiveTabId,
  getWorkspaceKey: keeperWorkspaceKey
});
const keeperReviewApi = routeKeeperReviewApi(keeperApi, createDemoKeeperApi(getKeeperReportContext), () => appState.demoModeActive);
const keeperReviewPorts = { api: keeperReviewApi, getReportContext: getKeeperReportContext, getActiveTabId,
  canUseProvider: canUseKeeperProviderCurrent,
  getIdentityKey: () => keeperIdentityKey(appState.auth),
  showConfirmDialog: (...args) => showConfirmDialog(...args),
  onSavedReviewsChanged: ({ scopeId } = {}) => keeperSavedReviews.refreshForScope(scopeId),
  reloadSavedReport: async ({ scopeId, signal }) => {
    const view = appState.reportsView;
    if (scopeId !== appState.activeTerrarium || scopeId !== view?.scopeId || view.pending) return false;
    return loadLatestReportForKeeper(appContext, { signal, manualReload: true });
  } };
function loadKeeperSettings() {
  if (!experimentalFeatureEnabled(appContext, 'keeper_ai')) return;
  if (getActiveTabId() !== 'tab-settings' || appState.activeSettingsSubPage !== 'data-support') return;
  return loadKeeperSettingsFeature(appContext);
}

function syncReportsScopeToUrl(scopeId) {
  return tabUrlController.syncReportsScopeToUrl(scopeId);
}

function enterReports(options) {
  const result = enterReportsFeature(appContext, options);
  if (experimentalFeatureEnabled(appContext, 'keeper_ai')) {
    void keeperWeeklyBadges.refreshBadges({ surface: 'reports' });
    void enterKeeperReview(appContext);
  }
  return result;
}
function invalidateReports(options = {}) { return invalidateReportsFeature(appContext, options); }
async function fetchTerrariums(...args) {
  const result = await fetchTerrariumsFeature(...args);
  if (!result?.stale) invalidateReports({ reason: 'registry-change' });
  return result;
}

function openReports(scopeId) { return tabUrlController.openReports(scopeId); }
function openDiagnosticTroubleshooter(options) { return openDiagnosticTroubleshooterFeature(appContext, options); }
function createTroubleshooterPorts() {
  return {
    openReportsTab: async () => {
      if (getActiveTabId() === 'tab-settings') {
        const ok = await confirmDiscardSettingsChanges('Reports');
        if (!ok) return false;
      }
      if (getActiveTabId() !== 'tab-reports') {
        const opened = await tabUrlController.openMonitoringReports();
        if (opened === false) return false;
      }
      return true;
    },
    navigateToTarget: async (target, terrariumId) => {
      const scope = appState.terrariumsRegistry.find(item => item.id === terrariumId);
      if (terrariumId && !scope) {
        showToast('This diagnostic scope is no longer available. Run the check again.', 'error');
        return false;
      }
      if (scope?.role === 'reference') {
        // A room is a weekly-history scope, never the enclosure selected in the header.
        if (target === 'reports') return appState.reportsView.weeklyHistory?.openReference(terrariumId) === true;
        if (target === 'settings_sensors') {
          showToast('Sensor Assignment opens for the selected enclosure. It cannot target this reference zone.', 'info');
          return false;
        }
        if (!['settings_backup', 'settings_diagnostics', 'buzz_inbox'].includes(target)) {
          showToast('This action needs an enclosure. You can view the reference zone in Weekly reports.', 'info');
          return false;
        }
      } else if (terrariumId && terrariumId !== appState.activeTerrarium) {
        const switched = await switchActiveTerrarium(terrariumId, { syncUrl: false });
        if (!switched || appState.activeTerrarium !== terrariumId) return false;
      }
      if (target === 'overview' || target === 'reports') {
        const tab = target === 'overview' ? 'tab-overview' : 'tab-reports';
        switchTab(tab, { scopeId: appState.activeTerrarium });
        syncStateToUrl(appState.selectedDate, tab, appState.activeTerrarium, { reportScope: null });
        return true;
      }
      if (target === 'buzz_inbox') {
        const btn = document.querySelector('#buzz-reports button[data-buzz-action="open"]');
        if (btn && !btn.disabled) btn.click();
        return true;
      }
      const settingsMap = {
        settings_setup: { page: 'setup-hardware', sectionId: null },
        settings_sensors: { page: 'setup-hardware', sectionId: 'sensor-assignment-section' },
        settings_camera: { page: 'setup-hardware', sectionId: null },
        settings_timelapse: { page: 'timelapse-capture', sectionId: 'timelapse-settings-section' },
        settings_backup: { page: 'data-support', sectionId: 'data-protection-section' },
        settings_diagnostics: { page: 'data-support', sectionId: 'support-diagnostics-section' }
      };
      const dest = settingsMap[target];
      if (!dest) return false;
      switchTab('tab-settings');
      activateSettingsSubPage(dest.page, { sectionId: dest.sectionId, focusPanel: true, syncUrl: true });
      return true;
    }
  };
}
function refreshFleetReview(options) { return refreshFleetReviewFeature(appContext, options); }
function syncFleetReviewOverviewCue(options) { return syncFleetReviewOverviewCueFeature(appContext, options); }
function createFleetReviewPorts() {
  return {
    openReports: tabUrlController.openMonitoringReports,
    openEnclosureReport: openReports,
    openEnclosureSettings: async terrariumId => {
      if (terrariumId && terrariumId !== appState.activeTerrarium) {
        if (!await switchActiveTerrarium(terrariumId, { syncUrl: false })) return false;
      }
      switchTab('tab-settings');
      activateSettingsSubPage('environmental-setup', { sectionId: 'settings-environment-targets', focusPanel: true, syncUrl: true });
      return true;
    },
    onBuzzReviewed: () => {
      void syncBuzz(appContext);
      const retryBtn = document.getElementById('buzz-retry');
      if (retryBtn && !retryBtn.disabled) retryBtn.click();
    }
  };
}

function showToast(message, type = 'info') { return uiPrimitives.showToast(message, type); }
function setLightboxMedia(url) { return uiPrimitives.setLightboxMedia(url); }
function openImageLightbox(url, caption) { return uiPrimitives.openImageLightbox(url, caption); }
function closeImageLightbox() { return uiPrimitives.closeImageLightbox(); }

function pathRelativeTimelapse(filepath) {
  return observationIdentity.pathRelativeTimelapse(filepath);
}

function loadTrends() {
  return loadTrendsFeature(appContext);
}

function leaveTrends() {
  leaveTrendsFeature(appContext);
}

function syncTrendChartsLayout() {
  import('./app/features/trends/chart-lifecycle.js')
    .then(module => module.syncTrendChartsLayout(appContext))
    .catch(() => {});
}

function temperatureUnit() {
  return temperature.unitFromConfig(appState.currentConfig);
}

function temperatureUnitLabel() {
  return temperature.unitLabel(temperatureUnit());
}

function convertTempC(value) {
  return temperature.convertTempC(value, temperatureUnit());
}

function cssChartColor(name, fallback) {
  return cssChartColorFeature(appContext, name, fallback);
}

function reloadTimelapsePlayer() { return timelapsePlayerFeature.reloadTimelapsePlayer(); }

function getActiveTabId() { return tabUrlController.getActiveTabId(); }
function switchTab(tabId, options) { return tabUrlController.switchTab(tabId, options); }
function syncStateToUrl(date, tabId, terrariumId, options = {}) { return tabUrlController.syncStateToUrl(date, tabId, terrariumId, options); }
function loadStateFromUrl() { return tabUrlController.loadStateFromUrl(); }


let overviewReadingSettings;
function loadOverviewReading(options = { discover: true }) {
  const form = document.getElementById('overview-reading-form');
  if (!form || form.closest('[hidden]') || getActiveTabId() !== 'tab-settings') return;
  overviewReadingSettings ||= createOverviewReadingSettings(appContext);
  return overviewReadingSettings.load(options);
}
function resetOverviewReading(options) { overviewReadingSettings?.reset(options); }

uiPrimitives.init(appContext);
tooltipFeature.init(appContext);
tabUrlController.init(appContext);
timelapsePlayerFeature.init(appContext);
initRequestContextFeature(appContext);
initCaretakerModalFeature(appContext);
const renderStatusPorts = {
  apiPathForTerrarium,
  getActiveTerrarium,
  getTerrariumName,
  showToast,
  showConfirmDialog
};
initRenderStatusFeature(appContext, renderStatusPorts);
initTerrariumManagerFeature(appContext);
initBackupRestoreFeature(appContext);
initSettingsFeature(appContext);
initResidentsFeature(appContext);
initOnboardingFeature(appContext);
initDiagnosticsFeature(appContext);
initSensorsFeature(appContext);
initScheduleActivityFeature(appContext);

Object.assign(appContext.deps, {
    document,
    window,
    readThemeColor: uiPrimitives.readThemeColor,
    hexToRgba: uiPrimitives.hexToRgba,
    convertDeltaC: value => temperature.convertDeltaC(value, temperatureUnit()),
    formatTargetInputValue,
    formatWeightTime: formatDisplayDateTime,
    document,
    window,
    fetch: (...args) => window.fetch(...args),
    apiPathForTerrarium,
    captureRequestContext,
    requestContextIsCurrent,
    closeOnboarding,
    openOnboarding,
    setOnboardingError,
    renderIcon,
    renderEmptyState,
    renderErrorState,
    openModal,
    closeModal,
    showConfirmDialog,
    startRegistration,
    lockBodyScroll,
    unlockBodyScroll,
    escapeHtml,
    escapeAttr,
    pathRelativeTimelapse,
    getTerrariumEmoji,
    getTerrariumName,
    getActiveTerrarium,
    currentRole,
    temperatureUnit,
    temperatureUnitLabel,
    convertTempC,
    cssChartColor,
    readJsonResponse,
    fetchTerrariums,
    loadOnboardingChecklist,
    getActiveTabId,
    loadStateFromUrl,
    registry: () => appState.terrariumsRegistry,
    activeTerrarium: getActiveTerrarium,
    referenceZone: () => appState.terrariumsRegistry.find(terrarium => terrarium?.role === 'reference') || null,
    switchTab,
    requestReport,
    requestLatestReport,
    requestReportProgress,
    requestWeeklyReport,
    applyOverviewWeeklyBadges: root => keeperWeeklyBadges.applyOverviewBadges(root),
    syncFleetReviewOverviewCue,
    syncReportsScopeToUrl,
    startOverviewLivePoll,
    stopOverviewLivePoll,
    stopLiveCameraFeeds,
    startLiveMonitorMode,
    syncLiveMonitorMode,
    loadLiveMonitorModeSetting,
    syncStateToUrl,
    anySettingsFormDirty,
    confirmDiscardSettingsChanges,
    hasPendingSettingsWrite,
    updateBaselineFormSaveAvailability,
    markSettingsFormClean,
    releaseFieldDrafts,
    captureSettingsContext,
    settingsContextIsCurrent,
    activateSettingsSubPage,
    switchSettingsSubPage,
    closeImageLightbox,
    switchActiveTerrarium,
    syncTrendChartsLayout,
    sensorAssignmentApi: undefined,
    sensorPurposeImporter: undefined,
    experimentalWorkStatus: () => {
      const review = keeperReviewHasWork(appContext), settings = keeperSettingsHasWork(appContext);
      return {
        keeper_ai: { review, settings, active: review || settings || Boolean(appState.keeperCare?.busy),
          message: 'Finish or close the current Keeper AI work before turning this off. Nothing was changed.' },
        blue_whale: { ...experimentalBackupWorkStatus(), legacyActive: legacyProtectedExportActive() }
      };
    }
});

Object.assign(appContext.actions, {
    removeSensorProbe,
    openImageLightbox,
    showToast,
    fetchData,
    loadOverview,
    startOverviewLivePoll,
    stopOverviewLivePoll,
    stopLiveCameraFeeds,
    refreshTimeline,
    invalidateEvidenceViews,
    invalidateResidentWeights,
    invalidateResidentNotes,
    invalidateLightboxMedia,
    loadTrends,
    leaveTrends,
    syncTrendChartsLayout,
    startDemoModeFromOnboarding,
    exitDemoMode,
    downloadBackupArchive,
    dryRunRestoreArchive,
    applyRestoreArchive,
    fetchConfig,
    loadSetupValidation,
    loadBaseline,
    loadSensorAssignment,
    checkRenderStatus,
    loadKeeperSettings,
    loadOverviewReading,
    resetOverviewReading,
    loadPasskeyCapability,
    loadAccountRoster,
    loadCameraLiveConfig,
    resetCameraLiveConfig,
    resetLiveMonitorModeSetting,
    updateTargetTemperatureControls,
    populateEnvironmentTargetFields,
    refreshUnitSensitiveBaselineDisplays,
    convertTargetTemperatureInputsUnit,
    renderResidentRoster,
    renderCareProfiles,
    updateCareSheetLabels,
    collectResidentsForBaseline,
    collectCareProfilesForBaseline,
    populateBaselineForm,
    acceptCommittedRoster,
    setEnvironmentTargetSource,
    readCareSheetFile,
    setSelectedDateAndSync,
    openReports,
    openDiagnosticTroubleshooter,
    enterReports,
    invalidateReports,
    notifySettingsTabHidden,
    refreshFleetReview,
    syncFleetReviewOverviewCue,
    beginSettingsWrite,
    finishSettingsWrite,
    refreshSettingsFormsForTerrarium,
    invalidateSettingsForms,
    applyTerrariumSettings,
    populateSwitcher,
    replaceRemovedSelection,
    setupDataProtectionControls,
    syncExperimentalBackupAvailability,
    syncExperimentalLegacyExport,
    syncExperimentalKeeperAvailability: enabled => {
      syncKeeperReviewAdmission(appContext);
      keeperWeeklyPanel.syncAdmission();
      keeperSavedReviews.syncAdmission();
      syncKeeperSettingsAdmission(appContext);
      syncFleetBriefingAdmission(appContext);
      syncTroubleshooterAdmission(appContext);
      refreshKeeperCare(appContext);
      if (!enabled) {
        keeperWeeklyBadges.clearBadges();
        return;
      }
      if (getActiveTabId() === 'tab-overview') void keeperWeeklyBadges.refreshBadges({ surface: 'overview' });
      if (getActiveTabId() === 'tab-reports') {
        void keeperWeeklyBadges.refreshBadges({ surface: 'reports' });
        if (!appState.keeperReview?.status) void enterKeeperReview(appContext);
      }
      if (!appState.keeperSettings?.data) void loadKeeperSettings();
    },
    syncExperimentalIdentity: () => syncExperimentalIdentity(appContext),
    recheckRecordAccount: () => recheckRecordAccount(appContext),
    enterKeeperCare: () => enterKeeperCare(appContext),
    invalidateKeeperCare: () => invalidateKeeperCare(appContext),
    invalidateKeeperReview: options => invalidateKeeperReview(appContext, options),
    invalidateKeeperSettings: options => invalidateKeeperSettings(appContext, options),
    invalidateFleetBriefing: () => invalidateFleetBriefingFeature(appContext)
});

initReportsFeature(appContext);
initKeeperReview(appContext, keeperReviewPorts);
initKeeperCare(appContext, keeperCarePorts);

bindAppWhitespaceNormalization(typeof document !== 'undefined' ? document : null);
bindOverview(appContext);
bindTimeline(appContext);
bindResidentWeights(appContext);
bindResidentNotes(appContext);
initBrowserCompatibility(appContext);

let appControlsBound = false;

function bindAppControls(ctx = appContext, { signal } = {}) {
  if (appControlsBound) return ctx;
  if (signal?.aborted) return ctx;

  const bindingController = new AbortController();
  const cleanup = () => {
    bindingController.abort();
    appControlsBound = false;
  };
  if (signal) {
    signal.addEventListener('abort', cleanup, { once: true });
  }
  const effectiveSignal = bindingController.signal;

  try {
    // 1. Settings layout first
    bindSettingsControls(ctx, { setupAccountManagementControls }, { signal: effectiveSignal });

    // 2. Shell
    const shellPorts = {
      getActiveTabId,
      switchTab,
      syncStateToUrl,
      loadStateFromUrl,
      fetchConfig,
      fetchData,
      loadTrends,
      showConfirmDialog: (...args) => showConfirmDialog(...args),
      closeCaretakerModal: (...args) => closeCaretakerModal(...args),
      confirmDiscardSettingsChanges,
      confirmSettingsSubPageSwitch: (targetLabel) => confirmSettingsSubPageSwitch(targetLabel),
      activateSettingsSubPage,
      isValidSettingsSectionId: (id) => isValidSettingsSectionId(id),
      resolveSettingsSubPageId: (subPageId, sectionId) => resolveSettingsSubPageId(subPageId, sectionId),
      settingsSubPageById: (id) => settingsSubPageById(id),
      openModal: (...args) => openModal(...args),
      closeModal: (...args) => closeModal(...args),
      isModalOpen: (...args) => isModalOpen(...args),
      lockBodyScroll,
      unlockBodyScroll,
      setLightboxMedia,
      closeImageLightbox
    };
    bindShellListeners(ctx, shellPorts, { signal: effectiveSignal });
    window.addEventListener('pagehide', () => invalidateReports({ reason: 'pagehide' }), { signal: effectiveSignal });

    // 3. Terrarium
    bindTerrariumManagerControls(ctx, {}, { signal: effectiveSignal });

    // 4. Onboarding
    bindOnboardingControls(ctx, {}, { signal: effectiveSignal });

    // 5. Backup
    bindBackupRestoreControls(ctx, {}, { signal: effectiveSignal });

    // 6. Residents
    bindResidentsControls(ctx, {}, { signal: effectiveSignal });

    // 7. Diagnostics
    setupSupportDiagnosticsControls();

    // 8. Observations / Uploads / Trends init then bindObservations BEFORE bindCaretakerControls
    initObservationsFeature(ctx);
    initUploadsFeature(ctx);
    initTrendsFeature(ctx);
    bindObservationsFeature(ctx);
    const caretakerPorts = {
      lockBodyScroll,
      showConfirmDialog: (...args) => showConfirmDialog(...args),
      showToast,
      apiPathForTerrarium,
      refreshTimeline
    };
    bindCaretakerControls(ctx, caretakerPorts, { signal: effectiveSignal });

    // 9. Bind Uploads
    bindUploadsFeature(ctx);

    // 10. Bind Trends
    bindTrendsFeature(ctx);

    // 10a. Reports workspace controls use explicit, already-scoped acquisition ports.
    const reportPorts = { requestReport, requestLatestReport, requestReportProgress, requestWeeklyReport, syncReportsScopeToUrl, getActiveTabId,
      weeklyAi: keeperWeeklyPanel,
      savedReviews: keeperSavedReviews,
      weeklyBadges: keeperWeeklyBadges,
      fleetReview: { refresh: () => refreshFleetReviewFeature(ctx) },
      onReportSnapshot: () => keeperSnapshotChanged(ctx),
      onLatestReportLoadingChanged: () => syncKeeperPreparationControls(ctx),
      onReportInvalidated: options => {
        const reason = options?.reason;
        invalidateKeeperReview(ctx, options);
        if (['scope', 'evidence-reset', 'registry-change', 'pagehide', 'unbind'].includes(reason)) {
          keeperWeeklyBadges.clearBadges();
          invalidateKeeperCare(ctx);
          invalidateKeeperSettings(ctx);
        }
        if (['auth', 'workspace', 'evidence-reset', 'registry-change', 'pagehide', 'unbind'].includes(reason)) {
          invalidateFleetBriefingFeature(ctx, { keepalive: reason === 'pagehide' });
          invalidateTroubleshooterFeature(ctx, { keepalive: reason === 'pagehide' });
        } else if (reason === 'tab-exit') {
          closeFleetBriefingForTabExitFeature(ctx);
          closeTroubleshooterForTabExitFeature(ctx);
        }
        if (['evidence-reset', 'registry-change', 'workspace', 'pagehide', 'unbind'].includes(reason)) {
          invalidateFleetReviewFeature(ctx);
        }
      },
      isReviewBusy: () => Boolean(ctx.state.keeperReview?.busy) };
    bindReportsFeature(ctx, reportPorts, { signal: effectiveSignal });
    bindBuzz(ctx, { openReports: tabUrlController.openMonitoringReports }, { signal: effectiveSignal });
    bindFleetReview(ctx, createFleetReviewPorts(), { signal: effectiveSignal });
    bindTroubleshooter(ctx, createTroubleshooterPorts(), { signal: effectiveSignal });
    bindKeeperReview(ctx, keeperReviewPorts, { signal: effectiveSignal });
    bindKeeperCare(ctx, keeperCarePorts, { signal: effectiveSignal });
    bindKeeperSettings(ctx, { api: keeperApi, isOwner: () => appState.auth?.role === 'owner',
      isAuthenticated: () => canUseKeeperProvider(appState.auth),
      isDemo: () => appState.demoModeActive, getContextKey: () => getKeeperReportContext().epoch + '|' + appState.demoModeActive,
      configurationChanged: () => { invalidateKeeperReview(ctx, { reason: 'settings' }); invalidateKeeperCare(ctx); invalidateFleetBriefingFeature(ctx); invalidateTroubleshooterFeature(ctx); syncFleetBriefingAdmission(ctx); syncTroubleshooterAdmission(ctx); void enterKeeperCare(ctx); },
      showConfirmDialog: (...args) => showConfirmDialog(...args), showToast }, { signal: effectiveSignal });

    // 11. Timelapse last BEFORE initial checkRenderStatus
    initRenderStatusFeature(ctx, renderStatusPorts, { signal: effectiveSignal });
    const timelapsePorts = {
      apiPathForTerrarium,
      getActiveTerrarium,
      getTerrariumName,
      showToast,
      showConfirmDialog: (...args) => showConfirmDialog(...args),
      checkRenderStatus,
      reloadTimelapsePlayer
    };
    bindTimelapseControls(ctx, timelapsePorts, { signal: effectiveSignal });

    appControlsBound = true;
  } catch (err) {
    cleanup();
    throw err;
  }

  return ctx;
}

const setCurrentObservationsForTest = observations => { appState.currentObservations = Array.isArray(observations) ? observations : []; };
const __setCurrentConfigForTest = (config) => { appState.currentConfig = config; };
const __setCurrentBaselineForTest = (baseline) => { appState.currentBaseline = baseline; };
const __setActiveTrendRangeForTest = (range = '1d') => { appState.activeTrendRange = range; };
const __setSettingsReadyForTest = (terrarium = 'gaia') => {
      appState.activeTerrarium = terrarium;
      appState.currentConfigTerrarium = terrarium;
      appState.baselineFormTerrarium = terrarium;
      appState.currentConfig = appState.currentConfig || {};
      appState.currentBaseline = appState.currentBaseline || {};
    };

export {
  setCurrentObservationsForTest,
  __setCurrentConfigForTest,
  __setCurrentBaselineForTest,
  __setActiveTrendRangeForTest,
  __setSettingsReadyForTest,
  initializeAppShell,
  bindAppControls
};
