import { escapeHtml } from '../../domain/html-escape.js';

// The full mark is the generic 96px+ placement, loaded from the existing public asset.
// It stays decorative: the loading copy is the only thing announced.
const LOADING_MARK_SRC = '/assets/brand/gaia-full.svg';
const LOADING_MARK_SIZE = '128';

export function evidenceLoading(message, { mark = false } = {}) {
  const caption = `<span class="chart-state-spinner" aria-hidden="true"></span><span>${escapeHtml(message)}</span>`;
  if (!mark) {
    return `<div class="evidence-loading"><div class="chart-plot-state-body">${caption}</div></div>`;
  }
  return `<div class="evidence-loading evidence-loading-branded"><div class="chart-plot-state-body"><img class="evidence-loading-mark" src="${LOADING_MARK_SRC}" alt="" aria-hidden="true" width="${LOADING_MARK_SIZE}" height="${LOADING_MARK_SIZE}" decoding="async"><span class="evidence-loading-caption">${caption}</span></div></div>`;
}

export function evidenceStatus(doc, view, message, failed = false) {
  const status = doc.getElementById(`${view}-status`);
  status.textContent = message;
  status.className = failed ? 'evidence-view-status' : 'visually-hidden';
  status.setAttribute('role', failed ? 'alert' : 'status');
  const retry = doc.querySelector(`[data-${view}-refresh]`);
  if (!failed) preserveRecoveryFocus(doc, view);
  if (retry) retry.hidden = !failed;
}

function registryScopeKey(state = {}) {
  if (state.demoModeActive === true) {
    return state.demoTerrariumId ? `demo:${state.demoTerrariumId}` : null;
  }
  return 'real';
}

export function isFirstRunChecklistEligible(state = {}) {
  return state.registryReadinessKnown === true
    && state.registryNeedsSetup === true
    && state.demoModeActive !== true
    && registryScopeKey(state) !== null
    && state.registryReadinessScope === registryScopeKey(state)
    && Array.isArray(state.terrariumsRegistry)
    && !state.terrariumsRegistry.some(terrarium => terrarium && terrarium.role !== 'reference');
}

function preserveRecoveryFocus(doc, view) {
  const active = doc.activeElement;
  if (!active?.matches(`[data-${view}-refresh]${view === 'overview' ? ', [data-overview-source-retry]' : ''}`)) return;
  const target = doc.getElementById(`tab-${view}-heading`) || doc.getElementById(`${view}-status`);
  if (target) { target.setAttribute('tabindex', '-1'); target.focus({ preventScroll: true }); }
}

export function settleChecklist(ctx) {
  if (!ctx?.deps?.document) return;
  const doc = ctx.deps.document;
  const eligible = isFirstRunChecklistEligible(ctx.state);
  const card = doc.getElementById('onboarding-checklist-card');
  const cardHidden = !eligible || ctx.state.overviewView?.busy === true || card?.dataset.hasTasks !== 'true';
  const shortcut = doc.getElementById('btn-view-setup-checklist');
  const shortcutHidden = !eligible;
  const active = doc.activeElement;
  const losingFocus = (cardHidden && card?.contains(active)) || (shortcutHidden && shortcut === active);
  if (card) card.hidden = cardHidden;
  if (shortcut) shortcut.hidden = shortcutHidden;
  if (losingFocus) {
    const activePane = doc.querySelector('.tab-pane.active');
    const target = activePane?.querySelector('h1, h2, h3, [tabindex="-1"]')
      || doc.getElementById('tab-overview-heading');
    if (target && !target.closest('[hidden]')) {
      if (!target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1');
      target.focus({ preventScroll: true });
    }
  }
}
