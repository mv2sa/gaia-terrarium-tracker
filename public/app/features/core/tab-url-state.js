// Pure tab/URL state helpers shared by switchTab, syncStateToUrl, and
// loadStateFromUrl in public/app.js. None of these touch the DOM,
// `history`, or module-level state — everything the caller needs
// (current query params, registry, active terrarium, etc.) is passed in
// explicitly — so they are imported directly by public/app.js (see
// behavior in the browser.

import { isValidCivilDate } from '../../domain/civil-date.js';

const VALID_TABS = ['tab-overview', 'tab-timeline', 'tab-trends', 'tab-reports', 'tab-settings'];
const VALID_SETTINGS_SUBPAGES = [
  'setup-hardware',
  'timelapse-capture',
  'residents-care',
  'environmental-setup',
  'bioactive-inventory',
  'data-support'
];
const DEFAULT_SETTINGS_SUBPAGE = 'setup-hardware';
const SETTINGS_SUBPAGE_ALIASES = {
  'system-ai-capture': 'timelapse-capture',
  'environment-automation': 'environmental-setup',
  'ecosystem-inventory': 'bioactive-inventory'
};

function isValidTab(tabId, validTabs = VALID_TABS) {
  return validTabs.includes(tabId);
}

// Root opens the fleet; legacy deep links keep their destination intent.
function resolveTargetTab(tabParam, validTabs = VALID_TABS) {
  const aliases = { 'tab-report': 'tab-overview', 'tab-observations': 'tab-timeline', 'tab-uploads': 'tab-timeline' };
  const targetTab = !tabParam ? 'tab-overview' : aliases[tabParam] || tabParam;
  return isValidTab(targetTab, validTabs) ? targetTab : null;
}

function resolveSettingsSubPageId(settingsParam, validSettingsSubPages = VALID_SETTINGS_SUBPAGES, defaultSettingsSubPage = DEFAULT_SETTINGS_SUBPAGE) {
  const aliased = SETTINGS_SUBPAGE_ALIASES[settingsParam] || settingsParam;
  return validSettingsSubPages.includes(aliased) ? aliased : defaultSettingsSubPage;
}

// An explicit unknown enclosure remains explicit; only absence uses the default.
function resolveActiveTerrariumId(terrariumParam, terrariumsRegistry, defaultTerrarium) {
  if (!terrariumParam) return defaultTerrarium;
  return terrariumParam;
}

// Mirrors loadStateFromUrl's selectedDate resolution: only a valid Gregorian
// YYYY-MM-DD ?date= is honored, otherwise the supplied fallback is returned.
function resolveSelectedDate(dateParam, fallback) {
  return isValidCivilDate(dateParam) ? dateParam : fallback;
}

// True when the current URL's tab/date/terrarium already match the target
// (syncStateToUrl should skip pushing a redundant history entry).
function urlStateChanged(current, target) {
  return !current || !target
    || current.tab !== target.tab
    || current.date !== target.date
    || current.terrarium !== target.terrarium
    || current.settings !== target.settings
    || current.section !== target.section
    || current.types !== target.types
    || current.reportScope !== target.reportScope;
}

// Parses the tab/date/terrarium triple out of a location.search string.
function parseUrlState(search) {
  const params = new URLSearchParams(search || '');
  const tab = params.get('tab');
  return {
    date: params.get('date'),
    tab,
    terrarium: params.get('terrarium'),
    settings: params.get('settings'),
    section: params.get('section'),
    reportScope: resolveTargetTab(tab) === 'tab-reports' ? params.get('reportScope') : null
  };
}

// Builds the pushState URL for syncStateToUrl, preserving any other
// existing query params.
function buildSyncedUrl(pathname, search, { date, tab, terrarium, settings, section, types, reportScope }) {
  const params = new URLSearchParams(search || '');
  params.set('date', date);
  params.set('tab', tab);
  params.set('terrarium', terrarium);
  if (tab === 'tab-timeline' && types !== undefined) params.set('types', types);
  else params.delete('types');
  if (tab === 'tab-settings') {
    params.set('settings', resolveSettingsSubPageId(settings));
    if (section) params.set('section', section);
    else params.delete('section');
  } else {
    params.delete('settings');
    params.delete('section');
  }
  // Legacy conflicts may remain only while blocked; new navigation never emits reportScope.
  if (tab !== 'tab-reports' || reportScope === null || !params.has('reportScope')) params.delete('reportScope');
  return `${pathname}?${params.toString()}`;
}

export {
  VALID_TABS,
  VALID_SETTINGS_SUBPAGES,
  DEFAULT_SETTINGS_SUBPAGE,
  isValidTab,
  resolveTargetTab,
  resolveSettingsSubPageId,
  resolveActiveTerrariumId,
  resolveSelectedDate,
  urlStateChanged,
  parseUrlState,
  buildSyncedUrl
};
