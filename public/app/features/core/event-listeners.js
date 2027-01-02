/* v8 ignore start -- app-shell event wiring; covered by integration and vitest tests. */
import { requirePorts } from '../../core/ports.js';
import * as tabUrlState from './tab-url-state.js';
import { readHeaderDate, retainHeaderDate } from './header-date.js';
import { invalidateEvidenceViews, recordEditorBlocksNavigation } from '../evidence/paging.js';
import { showLightboxFailure } from '../../core/lightbox-recovery.js';
import { captureLightboxScope, clearLightboxMedia, focusImageLightbox, restoreLightboxFocus } from '../../core/ui-primitives.js';

const REQUIRED_PORTS = [
  'getActiveTabId',
  'switchTab',
  'syncStateToUrl',
  'loadStateFromUrl',
  'fetchConfig',
  'fetchData',
  'loadTrends',
  'showConfirmDialog',
  'closeCaretakerModal',
  'confirmDiscardSettingsChanges',
  'activateSettingsSubPage',
  'isValidSettingsSectionId',
  'resolveSettingsSubPageId',
  'settingsSubPageById',
  'openModal',
  'closeModal',
  'isModalOpen',
  'lockBodyScroll',
  'unlockBodyScroll',
  'setLightboxMedia',
  'closeImageLightbox'
];

function matchesPhotoSource(ctx, ports, entry) {
  return entry.tab && tabUrlState.resolveTargetTab(entry.tab) === ports.getActiveTabId() &&
    tabUrlState.resolveSelectedDate(entry.date, null) === ctx.state.selectedDate &&
    entry.terrarium === ctx.state.activeTerrarium;
}

function retireHistoryPhoto(ctx, ports) {
  const { selectedDate, activeTerrarium } = ctx.state;
  const tab = ports.getActiveTabId();
  // syncStateToUrl skips identical URLs. Always strip the retired media first.
  history.replaceState({ date: selectedDate, tab, terrarium: activeTerrarium }, '');
  ports.syncStateToUrl(selectedDate, tab, activeTerrarium, { replace: true });
}

function revealHistoryPhoto(ctx, ports, entry) {
  if (!matchesPhotoSource(ctx, ports, entry) || entry.photoAccessEpoch !== (ctx.state.photoAccessEpoch || 0)) {
    retireHistoryPhoto(ctx, ports);
    return;
  }
  // The wizard and account dialogs paint above the viewer and own their
  // own capture listeners. Never put focus or a new lock behind them.
  if (document.querySelector('.onboarding-overlay:not([hidden]), .benchmark-modal:not([hidden])')) return;
  ports.openModal('lightbox');
  ports.lockBodyScroll('lightbox');
  focusImageLightbox();
  if (ctx.state?.experimentalFeatures?.scopeChanged ||
      (entry.evidenceEpoch !== undefined && entry.evidenceEpoch !== (ctx.state?.evidenceEpoch || 0))) {
    clearLightboxMedia();
    showLightboxFailure(ctx, true);
    return;
  }
  ports.setLightboxMedia(entry.lightboxUrl);
  const caption = document.getElementById('lightbox-caption');
  if (caption) caption.textContent = entry.lightboxCaption;
  const box = document.getElementById('lightbox');
  if (box) box.dataset.imageUrl = entry.lightboxUrl || '';
}

// A photo history entry can become current while the system prompt still owns
// the keyboard. Keep the original out of the DOM until the final prompt closes.
function deferHistoryPhoto(ctx, ports, entry, dialog, signal, release) {
  const currentScope = captureLightboxScope(ctx);
  const tab = ports.getActiveTabId();
  const destination = window.location.href;
  const original = history.state;
  let timer;
  function cancel() {
    clearTimeout(timer);
    dialog.removeEventListener('system-dialog-closed', onClose);
    signal?.removeEventListener('abort', cancel);
    release();
  }
  function onClose() {
    // Let the prompt's caller finish its synchronous close / navigation work.
    timer = setTimeout(() => {
      if (dialog.isConnected && !dialog.hidden) {
        dialog.addEventListener('system-dialog-closed', onClose, { once: true });
        return;
      }
      cancel();
      if (signal?.aborted || history.state !== original || window.location.href !== destination) return;
      if (!dialog.isConnected || !currentScope() || tab !== ports.getActiveTabId() ||
          entry.evidenceEpoch !== (ctx.state.evidenceEpoch || 0)) {
        // Retire only this still-current entry. Never replay stale media or
        // traverse past the editor on behalf of a superseded request.
        if (original?.lightboxOpen) retireHistoryPhoto(ctx, ports);
        return;
      }
      revealHistoryPhoto(ctx, ports, entry);
    }, 0);
  }
  dialog.addEventListener('system-dialog-closed', onClose, { once: true });
  signal?.addEventListener('abort', cancel, { once: true });
  return { cancel, destination, entry };
}

export function bindShellListeners(ctx, ports, { signal } = {}) {
  const boundPorts = requirePorts('shell', ports, REQUIRED_PORTS);
  if (signal?.aborted) return;
  const listenerOpts = signal ? { signal } : undefined;

  // Date change (lines 232-252)
  const dateInput = document.getElementById('date-select');
  if (dateInput) {
    dateInput.addEventListener('change', async (e) => {
      const nextDate = e.target.value;
      const appState = ctx?.state;
      if (!tabUrlState.resolveSelectedDate(nextDate, null)) {
        e.target.value = retainHeaderDate(ctx);
        return;
      }
      const openLog = document.getElementById('caretaker-modal');
      if (nextDate !== appState?.selectedDate && openLog && !openLog.hidden) {
        if (await boundPorts.closeCaretakerModal(true, ctx) === false) {
          e.target.value = appState?.selectedDate;
          return;
        }
      }
      invalidateEvidenceViews(ctx, { scopeChanged: false });
      if (appState) appState.selectedDate = nextDate;
      boundPorts.fetchData();
      boundPorts.syncStateToUrl(appState?.selectedDate, boundPorts.getActiveTabId(), appState?.activeTerrarium);
      if (boundPorts.getActiveTabId() === 'tab-trends') {
        boundPorts.loadTrends();
      }
    }, listenerOpts);
  }

  // Both shell entry points must pass the same report and Settings draft guards.
  async function navigateToTab(tabId, { focusHeading = false } = {}) {
    const appState = ctx?.state;
    if (boundPorts.getActiveTabId() === tabId) return;
    if (appState?.dataReportGenerating) {
      const proceed = await boundPorts.showConfirmDialog({
        title: 'Report generation in progress',
        message: 'Report generation is in progress. Navigating away will cancel the request. Do you want to leave?',
        icon: '⚠️'
      });
      if (!proceed) return;
    }
    if (boundPorts.getActiveTabId() === 'tab-settings' && tabId !== 'tab-settings') {
      const discard = await boundPorts.confirmDiscardSettingsChanges({ reason: 'switch tabs', keepTimelapse: true });
      if (!discard) return;
    }
    boundPorts.switchTab(tabId);
    boundPorts.syncStateToUrl(appState?.selectedDate, tabId, appState?.activeTerrarium);
    if (focusHeading) document.getElementById(`${tabId}-heading`)?.focus();
  }

  // A real link keeps browser-native modified clicks, middle click and new-tab behavior.
  document.getElementById('gaia-overview-link')?.addEventListener('click', event => {
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigateToTab('tab-overview', { focusHeading: true });
  }, listenerOpts);

  // Tab navigation (lines 255-274)
  const tabButtons = document.querySelectorAll('.tab-btn');
  tabButtons.forEach(btn => {
    btn.addEventListener('click', () => {
      const tabId = btn.getAttribute('data-tab');
      navigateToTab(tabId);
    }, listenerOpts);
  });

  // Browser navigation popstate listener (lines 321-399)
  let historyMove = 0;
  let pendingPhoto;
  window.addEventListener('popstate', async (e) => {
    const appState = ctx?.state;
    const move = ++historyMove;
    const pending = pendingPhoto;
    pendingPhoto = null;
    pending?.cancel();
    let reset;
    const deferReset = commit => { reset = commit; };
    if (appState?.isInternalLightboxClose) {
      appState.isInternalLightboxClose = false;
      return;
    }

    const state = e.state;
    if (state?.lightboxOpen) {
      const dialog = document.querySelector('#system-dialog-modal:not([hidden])');
      if (dialog) pendingPhoto = deferHistoryPhoto(ctx, boundPorts, state, dialog, signal, () => { pendingPhoto = null; });
      else revealHistoryPhoto(ctx, boundPorts, state);
      return;
    }

    if (boundPorts.isModalOpen('lightbox')) {
      boundPorts.closeModal('lightbox');
      boundPorts.unlockBodyScroll('lightbox');
      // Back/forward navigation must reset the media exactly like the close button does, or the
      // last original stays decoded in the hidden modal and dataset.imageUrl stays stale.
      clearLightboxMedia();
      restoreLightboxFocus();
      return;
    }
    // Back from the unshown entry returns to the same mounted editor.
    if (pending?.destination === window.location.href) {
      if (!matchesPhotoSource(ctx, boundPorts, pending.entry)) retireHistoryPhoto(ctx, boundPorts);
      return;
    }

    const nextDate = readHeaderDate(ctx);
    const destination = window.location.href;
    const currentMove = () => move === historyMove && destination === window.location.href;
    if (appState?.demoTransition) {
      boundPorts.syncStateToUrl(appState.selectedDate, boundPorts.getActiveTabId(), appState.activeTerrarium);
      return;
    }
    const params = new URLSearchParams(window.location.search);
    const nextTerrarium = appState?.demoModeActive ? appState.demoTerrariumId
      : tabUrlState.resolveActiveTerrariumId(params.get('terrarium'), appState?.terrariumsRegistry, appState?.defaultTerrarium);
    if (nextTerrarium !== appState?.activeTerrarium && recordEditorBlocksNavigation(ctx)) {
      boundPorts.syncStateToUrl(appState?.selectedDate, boundPorts.getActiveTabId(), appState?.activeTerrarium);
      return;
    }
    // A timelapse draft stays mounted when leaving Settings for the same
    // enclosure. Back from a different tab can still retire that draft.
    if (nextTerrarium !== appState?.activeTerrarium && boundPorts.getActiveTabId() !== 'tab-settings' &&
        !await boundPorts.confirmDiscardSettingsChanges({ reason: 'switch terrariums', deferReset })) {
      if (!currentMove()) return;
      boundPorts.syncStateToUrl(appState?.selectedDate, boundPorts.getActiveTabId(), appState?.activeTerrarium);
      return;
    }
    if (boundPorts.getActiveTabId() === 'tab-settings') {
      const tabParam = params.get('tab');
      const nextTab = tabUrlState.resolveTargetTab(tabParam) || boundPorts.getActiveTabId();
      const nextSettingsSection = boundPorts.isValidSettingsSectionId(params.get('section')) ? params.get('section') : null;
      const nextSettingsSubPage = nextTab === 'tab-settings'
        ? boundPorts.resolveSettingsSubPageId(params.get('settings'), nextSettingsSection)
        : appState?.activeSettingsSubPage;
      const leavingSettings = nextTab !== 'tab-settings' || nextTerrarium !== appState?.activeTerrarium;
      const switchingSettingsSubPage = !leavingSettings && (nextSettingsSubPage !== appState?.activeSettingsSubPage || nextSettingsSection !== appState?.activeSettingsSection);
      if (leavingSettings) {
        const discard = await boundPorts.confirmDiscardSettingsChanges({ reason: 'navigate away', keepTimelapse: nextTerrarium === appState.activeTerrarium, deferReset });
        if (!currentMove()) return;
        if (!discard) {
          boundPorts.syncStateToUrl(appState?.selectedDate, 'tab-settings', appState?.activeTerrarium, { settingsSubPage: appState?.activeSettingsSubPage });
          return;
        }
      } else {
        if (nextDate !== appState.selectedDate) {
          invalidateEvidenceViews(ctx, { scopeChanged: false });
          appState.selectedDate = nextDate;
          if (dateInput) dateInput.value = nextDate;
        }
        if (switchingSettingsSubPage) boundPorts.activateSettingsSubPage(nextSettingsSubPage, { focusPanel: true, sectionId: nextSettingsSection });
        if (appState.demoModeActive) boundPorts.syncStateToUrl(nextDate, 'tab-settings', nextTerrarium, { replace: true });
        return;
      }
    }

    const openLog = document.getElementById('caretaker-modal');
    if (openLog && !openLog.hidden) {
      const nextTab = tabUrlState.resolveTargetTab(params.get('tab')) || boundPorts.getActiveTabId();
      const leavingDay = nextDate !== appState?.selectedDate || nextTerrarium !== appState?.activeTerrarium || nextTab !== boundPorts.getActiveTabId();
      // Back/Forward must honor the same draft protection as the date picker. A declined
      // close puts the previous day back into the address bar so the URL and the open log agree.
      if (leavingDay && await boundPorts.closeCaretakerModal(true, ctx) === false) {
        boundPorts.syncStateToUrl(appState?.selectedDate, boundPorts.getActiveTabId(), appState?.activeTerrarium);
        return;
      }
    }

    if (!currentMove()) return;
    if (reset?.() === false) {
      boundPorts.syncStateToUrl(appState?.selectedDate, boundPorts.getActiveTabId(), appState?.activeTerrarium, { replace: true });
      return;
    }
    boundPorts.loadStateFromUrl();
    boundPorts.fetchConfig();
  }, listenerOpts);

  // Lightbox Close (lines 438-462)
  const lightbox = document.getElementById('lightbox');
  const closeLightbox = document.getElementById('close-lightbox');
  if (closeLightbox) {
    closeLightbox.addEventListener('click', () => {
      boundPorts.closeImageLightbox();
    }, listenerOpts);
  }
  if (lightbox) {
    lightbox.addEventListener('click', (e) => {
      if (e.target === lightbox) boundPorts.closeImageLightbox();
    }, listenerOpts);
    lightbox.addEventListener('keydown', (e) => {
      if (e.key === 'Tab') {
        const focusable = Array.from(lightbox.querySelectorAll(
          'button:not([disabled]):not([hidden]), [tabindex]:not([tabindex="-1"]):not([hidden])'
        )).filter(el => {
          const style = window.getComputedStyle ? window.getComputedStyle(el) : null;
          return !style || (style.display !== 'none' && style.visibility !== 'hidden');
        });
        if (!focusable.length) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    }, listenerOpts);
  }
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && boundPorts.isModalOpen('lightbox')) {
      e.preventDefault();
      boundPorts.closeImageLightbox();
    }
  }, listenerOpts);
}
