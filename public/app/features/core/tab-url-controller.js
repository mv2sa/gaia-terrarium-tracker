/* v8 ignore start -- Tab/URL DOM orchestration extracted from public/app.js; pure URL helpers stay covered in tab-url-state tests. */
import { appState } from '../../app-state.js';
import * as tabUrlState from './tab-url-state.js';
import { readHeaderDate, retainHeaderDate } from './header-date.js';
import {
  DEFAULT_SETTINGS_SUBPAGE_ID,
  activateSettingsSubPage,
  isSettingsTabVisible,
  isValidSettingsSectionId,
  resolveSettingsSubPageId,
  invalidateSettingsForms
} from '../settings/index.js';
import { getAnimalTerrariums } from '../terrarium-manager/index.js';
import { invalidateEvidenceViews } from '../evidence/paging.js';
import { setTimelineTypes } from '../timeline/index.js';

let activeCtx = null;
let tabButtons = null;
let tabPanes = null;
let dateInput = null;

export function init(ctx) {
  activeCtx = ctx;
  tabButtons = document.querySelectorAll('.tab-btn');
  tabPanes = document.querySelectorAll('.tab-pane');
  dateInput = document.getElementById('date-select');
  syncOverviewLink();
  return ctx;
}

function dep(name) {
  return activeCtx?.deps?.[name];
}

function action(name) {
  return activeCtx?.actions?.[name];
}

function call(name, ...args) {
  const fn = dep(name) || action(name);
  return typeof fn === 'function' ? fn(...args) : undefined;
}

function state() {
  return activeCtx?.state || appState;
}

function getActiveTabId() {
  const activeBtn = document.querySelector('.tab-btn.active');
  return activeBtn ? activeBtn.getAttribute('data-tab') : 'tab-overview';
}

function syncOverviewLink(date = state().selectedDate, terrarium = state().activeTerrarium) {
  const link = document.getElementById('gaia-overview-link');
  if (!link) return;
  link.setAttribute('href', tabUrlState.buildSyncedUrl(window.location.pathname, window.location.search, {
    date,
    tab: 'tab-overview',
    terrarium
  }));
}

function switchTab(tabId, { scopeId, fromUrl = false } = {}) {
  if (tabId === 'tab-uploads') setTimelineTypes(activeCtx, ['upload']);
  const targetTabId = tabUrlState.resolveTargetTab(tabId);
  if (!targetTabId || !tabButtons || !tabPanes) return;
  tabId = targetTabId;
  const btn = document.querySelector(`.tab-btn[data-tab="${tabId}"]`);
  if (!btn) return;
  const previousTabId = getActiveTabId();
  if (previousTabId === 'tab-trends' && tabId !== 'tab-trends') {
    call('leaveTrends');
  }
  if (previousTabId === 'tab-reports' && tabId !== 'tab-reports') {
    call('invalidateReports', { reason: 'tab-exit' });
  }
  if (previousTabId === 'tab-settings' && tabId !== 'tab-settings') {
    call('notifySettingsTabHidden');
  }
  invalidateEvidenceViews(activeCtx, { scopeChanged: false });

  tabButtons.forEach(b => {
    b.classList.remove('active');
    b.removeAttribute('aria-current');
  });
  tabPanes.forEach(p => p.classList.remove('active'));

  btn.classList.add('active');
  btn.setAttribute('aria-current', 'page');
  const targetPane = document.getElementById(tabId);
  if (targetPane) {
    targetPane.classList.add('active');
  }

  const overview = tabId === 'tab-overview';
  if (dateInput) (dateInput.closest('.date-picker-container') || dateInput).hidden = overview || tabId === 'tab-reports';
  document.body.classList.toggle('view-overview', overview);
  const label = document.getElementById('terrarium-switcher-label');
  if (label) label.textContent = overview ? 'Timeline & Settings enclosure' : 'Current enclosure';
  syncOverviewLink();
  if (overview) {
    call('startOverviewLivePoll');
    // IR-06: a fresh Overview activation honors the install-wide live monitor setting.
    call('startLiveMonitorMode');
  } else {
    call('stopOverviewLivePoll');
    // Leaving Overview tears down every opt-in live camera feed in this tab.
    call('stopLiveCameraFeeds');
  }
  if (tabId === 'tab-trends') {
    call('syncTrendChartsLayout');
    call('loadTrends');
  } else if (tabId === 'tab-settings') {
    activateSettingsSubPage(state().activeSettingsSubPage);
    if (previousTabId === 'tab-settings' && state().baselineFormTerrarium === state().activeTerrarium) return;
    // Boot and popstate already request configuration alongside URL restoration.
    const loading = state().configInFlightPromise && state().configInFlightTerrarium === state().activeTerrarium;
    if (!fromUrl && state().activeTerrarium && !state().currentConfigTerrarium && !loading) call('fetchConfig');
    if (!state().demoModeActive) call('loadSetupValidation');
    call('loadBaseline');
    call('loadSensorAssignment');
    call('loadOverviewReading');
    call('checkRenderStatus');
    call('loadPasskeyCapability');
    call('loadAccountRoster');
    call('loadCameraLiveConfig');
    call('loadLiveMonitorModeSetting');
  } else if (tabId === 'tab-timeline') {
    call('fetchData');
  } else if (tabId === 'tab-reports') {
    const params = new URLSearchParams(window.location.search);
    const selectedScope = scopeId !== undefined
      ? scopeId
      : tabUrlState.resolveTargetTab(params.get('tab')) === 'tab-reports' && params.has('reportScope')
        ? params.get('reportScope')
        : state().activeTerrarium;
    call('enterReports', { scopeId: selectedScope });
  } else if (overview) {
    call('loadOverview');
    call('loadOnboardingChecklist');
  }
}

function syncStateToUrl(date, tabId, terrariumId, {
  settingsSubPage = state().activeSettingsSubPage,
  settingsSection = state().activeSettingsSection,
  reportScope,
  replace = false
} = {}) {
  date = tabUrlState.resolveSelectedDate(date, null) || retainHeaderDate(activeCtx);
  if (tabId === 'tab-uploads') setTimelineTypes(activeCtx, ['upload']);
  tabId = tabUrlState.resolveTargetTab(tabId) || 'tab-overview';
  const params = new URLSearchParams(window.location.search);
  const targetTerrarium = terrariumId || state().activeTerrarium;
  const targetReportScope = tabId === 'tab-reports'
    ? reportScope === null
      ? null
      : params.get('terrarium') === targetTerrarium && params.has('reportScope')
        ? params.get('reportScope')
        : null
    : null;
  const reportWorkspaceChanged = params.get('terrarium') !== targetTerrarium;
  if (tabId === 'tab-reports' && (reportWorkspaceChanged || targetReportScope !== state().reportsView?.scopeId)) {
    call('enterReports', targetReportScope === null ? {} : { scopeId: targetReportScope });
  } else if (tabId !== 'tab-reports' && getActiveTabId() === 'tab-reports' && reportWorkspaceChanged) {
    call('invalidateReports', { reason: 'scope-change' });
  }
  syncOverviewLink(date, targetTerrarium);
  const targetSettingsSection = tabId === 'tab-settings' && isValidSettingsSectionId(settingsSection) ? settingsSection : null;
  const targetSettingsSubPage = tabId === 'tab-settings' ? resolveSettingsSubPageId(settingsSubPage, targetSettingsSection) : null;
  const types = tabId === 'tab-timeline' ? state().timelineTypes.join(',') : null;
  const current = {
    tab: params.get('tab'), date: params.get('date'), terrarium: params.get('terrarium'),
    settings: params.get('settings'), section: params.get('section'), types: params.get('types'),
    reportScope: params.get('reportScope')
  };
  const target = {
    tab: tabId, date, terrarium: targetTerrarium, settings: targetSettingsSubPage,
    section: targetSettingsSection, types: types ?? undefined, reportScope: targetReportScope
  };
  current.types ??= undefined;
  if (!tabUrlState.urlStateChanged(current, target)) return;
  const newUrl = tabUrlState.buildSyncedUrl(window.location.pathname, window.location.search, target);
  const historyState = {
    date, tab: tabId, terrarium: targetTerrarium, settings: targetSettingsSubPage,
    section: targetSettingsSection,
    ...(targetReportScope !== null ? { reportScope: targetReportScope } : {})
  };
  if (replace) history.replaceState(historyState, '', newUrl);
  else history.pushState(historyState, '', newUrl);
}

function syncReportsScopeToUrl(scopeId) {
  if (scopeId !== state().activeTerrarium) return;
  return syncStateToUrl(state().selectedDate, 'tab-reports', state().activeTerrarium, { reportScope: null });
}

// Fleet monitoring is available even when Reports has an empty or reference-only enclosure selection.
export async function openMonitoringReports({ prepareOnly = false } = {}) {
  const currentTab = getActiveTabId();
  if (currentTab === 'tab-reports') return true;
  const ctx = activeCtx;
  const enclosure = state().activeTerrarium;
  const epoch = state().evidenceEpoch;
  let reset;
  const options = { reason: 'switch tabs', keepTimelapse: true };
  if (prepareOnly) options.deferReset = discard => { reset = discard; };
  if (currentTab === 'tab-settings' && !await call('confirmDiscardSettingsChanges', options)) return false;
  // Notification callers revalidate the latest click before committing both
  // effects synchronously. Ordinary Reports callers still receive a boolean.
  const commit = () => {
    if (ctx !== activeCtx || getActiveTabId() !== currentTab || state().activeTerrarium !== enclosure || state().evidenceEpoch !== epoch) return false;
    if (reset?.() === false) return false;
    switchTab('tab-reports');
    syncStateToUrl(state().selectedDate, 'tab-reports', state().activeTerrarium);
    return getActiveTabId() === 'tab-reports';
  };
  return prepareOnly ? commit : commit();
}

async function openReports(scopeId) {
  const appState = state();
  const currentTab = getActiveTabId();
  const selectedScope = scopeId ?? appState.activeTerrarium;
  if (!appState.terrariumsRegistry.some(scope => scope.id === selectedScope && scope.role !== 'reference')) return false;
  if (currentTab === 'tab-reports' && appState.dataReportGenerating && selectedScope !== appState.activeTerrarium) {
    const proceed = await call('showConfirmDialog', {
      title: 'Report generation in progress',
      message: 'Report generation is in progress. Changing enclosure will cancel the request. Do you want to continue?',
      icon: '⚠️'
    });
    if (!proceed) return false;
  }
  if (currentTab === 'tab-settings' && selectedScope === appState.activeTerrarium &&
      !await call('confirmDiscardSettingsChanges', { reason: 'switch tabs', keepTimelapse: true })) return false;
  if (selectedScope !== appState.activeTerrarium && !await call('switchActiveTerrarium', selectedScope, { syncUrl: false })) return false;
  switchTab('tab-reports', { scopeId: selectedScope });
  syncStateToUrl(appState.selectedDate, 'tab-reports', appState.activeTerrarium, { reportScope: null });
  return true;
}

function loadStateFromUrl() {
  const currentState = state();
  const previousTerrarium = currentState.activeTerrarium;
  const params = new URLSearchParams(window.location.search);
  const selectedDate = readHeaderDate(activeCtx);
  const tabParam = params.get('tab');
  const terrariumParam = params.get('terrarium');
  const settingsParam = params.get('settings');
  const sectionParam = params.get('section');
  const previousTabId = getActiveTabId();
  const rawTargetTab = tabUrlState.resolveTargetTab(tabParam);
  const invalidExplicitTab = Boolean(tabParam && !rawTargetTab);
  setTimelineTypes(activeCtx, tabParam === 'tab-uploads' ? ['upload'] : params.has('types') ? params.get('types').split(',') : ['camera', 'upload', 'note']);

  currentState.activeTerrarium = currentState.demoModeActive ? currentState.demoTerrariumId :
    tabUrlState.resolveActiveTerrariumId(terrariumParam, currentState.terrariumsRegistry, currentState.defaultTerrarium);

  if (previousTerrarium !== currentState.activeTerrarium) {
    invalidateEvidenceViews(activeCtx, { keepDrafts: true });
    call('stopLiveCameraFeeds');
    invalidateSettingsForms({ resetOverviewReading: true });
    if (!invalidExplicitTab && previousTabId !== 'tab-reports' && rawTargetTab !== 'tab-reports') {
      call('invalidateReports', { reason: 'scope-change' });
    }
  }

  call('populateSwitcher', currentState.activeTerrarium);
  const switcher = document.getElementById('terrarium-switcher');
  if (switcher) {
    const animalTerrariums = getAnimalTerrariums();
    switcher.value = animalTerrariums.some(t => t.id === currentState.activeTerrarium) ? currentState.activeTerrarium : '';
  }

  // Update theme and hide/show tabs based on activeTerrarium
  call('applyTerrariumSettings');

  currentState.selectedDate = selectedDate;
  if (dateInput) {
    dateInput.value = currentState.selectedDate;
  }

  const targetTab = rawTargetTab === 'tab-settings' && !isSettingsTabVisible()
    ? 'tab-overview'
    : rawTargetTab;

  if (targetTab) {
    currentState.activeSettingsSection = targetTab === 'tab-settings' && isValidSettingsSectionId(sectionParam) ? sectionParam : null;
    currentState.activeSettingsSubPage = targetTab === 'tab-settings' ? resolveSettingsSubPageId(settingsParam, currentState.activeSettingsSection) : DEFAULT_SETTINGS_SUBPAGE_ID;
    const reportScope = targetTab === 'tab-reports'
      ? !currentState.demoModeActive && params.has('reportScope') ? params.get('reportScope') : currentState.activeTerrarium
      : null;
    switchTab(targetTab, { scopeId: reportScope, fromUrl: true });
    if ((currentState.demoModeActive && (terrariumParam !== currentState.activeTerrarium || params.has('reportScope'))) ||
      (tabParam && tabParam !== targetTab) || (params.has('reportScope') && (targetTab !== 'tab-reports' || reportScope === currentState.activeTerrarium))) {
      // A matching legacy scope is already header-bound; conflicts stay visible until resolved.
      const legacyScope = reportScope === currentState.activeTerrarium ? null : reportScope;
      syncStateToUrl(currentState.selectedDate, targetTab, currentState.activeTerrarium, { reportScope: legacyScope, replace: true });
    }
  }
}

export {
  getActiveTabId,
  openReports,
  switchTab,
  syncReportsScopeToUrl,
  syncStateToUrl,
  loadStateFromUrl
};
