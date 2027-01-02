import { registerUnloadGuard } from '../../../core/unload-guard.js';
import { deferPhotoReturn } from '../../../core/ui-primitives.js';
import { captureRecordActor } from '../../evidence/record-actor.js';
import { recoverResidentFocus, syncResidentScrollStop } from '../../residents/history-focus.js';
import { weightDefinition, lengthDefinition } from './definitions.js';
import { createMeasurementEntry } from './entry-controller.js';
import { measurementDialogMarkup, measurementPanelMarkup } from './view.js';

export function openMeasurements(ctx, scope) {
  scope = { ...scope };
  const doc = ctx.deps.document;
  doc.getElementById('resident-weight-modal')?.remove();
  const modal = doc.createElement('div'); modal.id = 'resident-weight-modal'; modal.className = 'weight-modal'; modal.hidden = true;
  modal.dataset.draftPolicy = 'semantic'; modal.dataset.draftOwner = 'weights'; modal.dataset.draftSurface = 'weights';
  modal.innerHTML = measurementDialogMarkup(); doc.body.append(modal);
  const el = id => modal.querySelector(`#${id}`);
  const epoch = ctx.state.evidenceEpoch || 0;
  let active, selected = 'weight', generation = 0, switching = false, confirming = false, disposed = false, invalid = false;
  const sameActor = captureRecordActor(ctx);
  const current = () => !invalid && !disposed && sameActor() && modal.isConnected && epoch === (ctx.state.evidenceEpoch || 0) && scope.terrarium === ctx.state.activeTerrarium;
  const tabs = () => [...modal.querySelectorAll('[role="tab"]')];
  const closeButton = modal.querySelector('[data-weight-close]');
  let automaticCloseFocus = false;
  const clearFallback = () => { automaticCloseFocus = false; };
  modal.addEventListener('focusin', clearFallback);
  modal.addEventListener('pointerdown', clearFallback);
  const blocker = () => !disposed && !modal.hidden;
  (ctx.state.reloadBlockers ||= new Set()).add(blocker);
  registerUnloadGuard('resident-weights', () => Boolean(!disposed && !invalid && (switching || confirming || active?.view.dirty || active?.view.preferenceDirty || active?.view.targetDirty || active?.view.operation || active?.view.busy || active?.view.dateBusy)));
  const shell = {
    current, invalidate,
    holdFocus(focused) {
      if (current() && modal.contains(focused) && (focused.matches(':disabled') || focused.closest('[hidden]'))) {
        closeButton.focus({ preventScroll: true });
        automaticCloseFocus = true;
      }
    },
    ownsFallback: () => automaticCloseFocus && doc.activeElement === closeButton,
    status(message) { const node = el('weight-draft-status'); if (node) { node.textContent = message; node.hidden = !message; } },
    availability(busy) { tabs().forEach(tab => tab.setAttribute('aria-disabled', String(busy || switching || confirming))); },
    async confirm(options, closing) {
      if (confirming || !current()) return false;
      confirming = true; shell.availability(true);
      try {
        const confirmed = await ctx.deps.showConfirmDialog(options);
        // After redaction, only accepting an outer close dismisses this shell.
        if (invalid ? !confirmed || !closing : !confirmed && current()) recoverResidentFocus(modal);
        return confirmed;
      } finally { confirming = false; if (current()) shell.availability(active?.view.busy || active?.view.dateBusy); }
    }
  };
  function mount(definition) {
    selected = definition.id;
    const panel = el(`${selected}-panel`);
    panel.innerHTML = measurementPanelMarkup(definition, scope.archived); panel.hidden = false;
    tabs().forEach(tab => { const on = tab.dataset.measurementTab === selected; tab.setAttribute('aria-selected', String(on)); tab.tabIndex = on ? 0 : -1; });
    active = createMeasurementEntry(ctx, panel, definition, { ...scope }, shell);
  }
  async function activate(id) {
    if (!current() || switching || confirming || id === selected || active.view.busy || active.view.dateBusy) return;
    switching = true; shell.availability(true);
    const token = ++generation;
    try {
      const confirmed = await active.discard();
      if (!current() || token !== generation || !confirmed || active.view.busy || active.view.dateBusy) return;
      active.dispose(); el(`${selected}-panel`).hidden = true;
      mount(id === 'weight' ? weightDefinition : lengthDefinition);
      el(`${id}-tab`).focus({ preventScroll: true });
    } finally {
      switching = false;
      if (current()) shell.availability(active.view.busy || active.view.dateBusy);
    }
  }
  async function close() {
    if (disposed) return true;
    if (invalid) { dispose(); return true; }
    if (switching || confirming || active.view.busy || active.view.dateBusy) return false;
    switching = true; shell.availability(true);
    try {
      if (!await active.discard({ closing: true }) || (!invalid && (active.view.busy || active.view.dateBusy))) return false;
      dispose(); return true;
    } finally { switching = false; if (current()) shell.availability(active.view.busy || active.view.dateBusy); }
  }
  function scrub() {
    active?.dispose();
    modal.querySelectorAll('input, textarea, select').forEach(field => { field.value = ''; field.replaceChildren(); });
    modal.querySelectorAll('a').forEach(link => link.removeAttribute('href'));
    modal.querySelectorAll('[role="tab"], h2, .evidence-eyebrow').forEach(node => { node.textContent = ''; });
    modal.replaceChildren(); Object.keys(scope).forEach(key => { delete scope[key]; }); scope = {};
  }
  function invalidate() {
    if (invalid || disposed) return;
    invalid = true; generation++; scrub();
    modal.innerHTML = measurementDialogMarkup(true);
    if (!confirming) el('weight-title').focus({ preventScroll: true });
  }
  function dispose() {
    if (disposed) return;
    const trigger = scope.trigger;
    disposed = true; generation++; scrub(); ctx.state.reloadBlockers.delete(blocker);
    doc.removeEventListener('keydown', keyboard, true);
    ctx.deps.closeModal(modal); ctx.deps.unlockBodyScroll('resident-weights'); modal.remove();
    if (deferPhotoReturn(modal, trigger, ctx) || modal.inert) return;
    if (trigger?.isConnected) trigger.focus({ preventScroll: true });
    else doc.querySelector('.tab-btn.active')?.focus({ preventScroll: true });
  }
  function keyboard(event) {
    if (disposed || modal.hidden || modal.inert) return;
    if (doc.getElementById('system-dialog-modal') && !doc.getElementById('system-dialog-modal').hidden) return;
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); return; }
    const tab = event.target.closest('[role="tab"]');
    if (tab && ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
      event.preventDefault(); event.stopPropagation();
      const list = tabs(), index = list.indexOf(tab);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? list.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + list.length) % list.length;
      list.forEach((item, i) => { item.tabIndex = i === next ? 0 : -1; }); list[next].focus();
    }
    if (tab && ['Enter', ' '].includes(event.key)) { event.preventDefault(); activate(tab.dataset.measurementTab); }
    if (event.key === 'Tab') {
      clearFallback();
      event.stopPropagation();
      if (invalid) syncResidentScrollStop(modal.querySelector('.weight-dialog-body'), 'Measurements unavailable');
      else syncResidentScrollStop(el(`${selected}-chart-state`), `${selected === 'weight' ? 'Weight' : 'Length'} chart status`);
      const targets = [...modal.querySelectorAll('button:not(:disabled):not([tabindex="-1"]), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, a[href], [tabindex="0"]')].filter(node => !node.closest('[hidden]') && node.getClientRects().length);
      const first = targets[0], last = targets.at(-1);
      if (event.shiftKey && (doc.activeElement === first || !targets.includes(doc.activeElement))) { event.preventDefault(); last?.focus(); }
      else if (!event.shiftKey && (doc.activeElement === last || !targets.includes(doc.activeElement))) { event.preventDefault(); first?.focus(); }
    }
  }
  // Disabled write controls can move focus to body. The one shell trap still owns Tab there.
  doc.addEventListener('keydown', keyboard, true);
  modal.addEventListener('click', event => {
    if (event.target === modal || event.target.closest('[data-weight-close]')) close();
    const tab = event.target.closest('[role="tab"]');
    if (tab) { tabs().forEach(item => { item.tabIndex = item === tab ? 0 : -1; }); activate(tab.dataset.measurementTab); }
  });
  el('weight-title').textContent = `Measurements: ${scope.name || 'Resident'}`;
  ctx.deps.openModal(modal); ctx.deps.lockBodyScroll('resident-weights'); el('weight-title').focus();
  mount(weightDefinition);
  return { close, dispose, invalidate, get view() { return active.view; } };
}
