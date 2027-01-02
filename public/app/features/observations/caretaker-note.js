import { escapeHtml } from '../../domain/html-escape.js';
import { isValidCivilDate } from '../../domain/civil-date.js';
import { captureRecordActor, recordAccessChanged } from '../evidence/record-actor.js';
import { createCaretakerResidentTarget } from './caretaker-resident-target.js';
import { registerUnloadGuard } from '../../core/unload-guard.js';
import { revokePhotoAccess } from '../../core/lightbox-recovery.js';

export function caretakerFocusTargets(card) {
  return [...(card?.querySelectorAll('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), summary, [tabindex]:not([tabindex="-1"])') || [])].filter(el => {
    const style = window.getComputedStyle(el);
    return !el.closest('[hidden]') && !el.matches(':disabled') && style.display !== 'none' && style.visibility !== 'hidden';
  });
}

// Consent covers the notes and retry operations seen at confirmation. A
// registry change by itself is never consent to discard a draft.
export function prepareNoteDiscard(state, terrarium) {
  const reviewed = [];
  for (const drafts of [state.caretakerDrafts, state.caretakerResidentDrafts]) {
    if (!drafts) continue;
    for (const [key, value] of drafts) {
      if (!key.startsWith(`${terrarium}:`) || !/^\d{4}-\d{2}-\d{2}:(enclosure$|resident:)/.test(key.slice(terrarium.length + 1))) continue;
      reviewed.push({ drafts, key, value, note: value.note, operation: value.operation });
    }
  }
  if (!reviewed.length) return null;
  return () => {
    for (const { drafts, key, value, note, operation } of reviewed) {
      if (drafts.get(key) === value && value.note === note && value.operation === operation) drafts.delete(key);
    }
  };
}

export function invalidateCaretakerNote(ctx, { keepDrafts = false } = {}) {
  keepDrafts = keepDrafts && ctx.state.caretakerDraftActor?.() === true;
  const input = ctx.deps.document?.getElementById('txt-caretaker-note');
  if (keepDrafts && !ctx.state.caretakerResidentEditor?.target && input?.dataset.noteDirty === 'true' && input.dataset.noteScope) {
    (ctx.state.caretakerDrafts ||= new Map()).set(input.dataset.noteScope, input.value);
  }
  ctx.state.caretakerNoteGeneration = (ctx.state.caretakerNoteGeneration || 0) + 1;
  ctx.state.caretakerNoteReady = false;
  ctx.state.caretakerNoteWrite?.abort();
  ctx.state.currentCaretakerNote = null;
  ctx.state.caretakerResidentEditor?.invalidate({ keepDrafts });
  if (!keepDrafts) {
    ctx.state.caretakerDrafts?.clear();
    ctx.state.caretakerResidentDrafts?.clear();
    ctx.state.caretakerDraftActor = null;
  }
  ctx.state.hasExistingNote = false;
  if (input) { input.value = ''; input.defaultValue = ''; delete input.dataset.noteDirty; delete input.dataset.noteScope; }
}

// A 401/403 from the general-note API means this session can no longer see private care text.
// Clear all targets together; neither private names nor exact retry payloads survive authority loss.
export function caretakerAuthorityLost(ctx) {
  revokePhotoAccess(ctx);
  invalidateCaretakerNote(ctx);
  status(ctx, 'denied');
}

const STATUS_MESSAGES = {
  invalid: 'Choose a valid date before opening the log.',
  loading: 'Loading caretaker note…',
  error: 'The caretaker note could not be loaded. Your draft is kept; retry before saving.',
  denied: 'Access is no longer available. Unsaved caretaker text was cleared.'
};

function status(ctx, phase) {
  const message = STATUS_MESSAGES[phase] || '';
  ctx.deps.document.querySelectorAll('[data-caretaker-note-status]').forEach(el => {
    el.hidden = phase === 'ready' || (phase === 'loading' && !el.closest('#caretaker-modal'));
    el.innerHTML = phase === 'ready' ? '' : `<p role="${phase === 'loading' ? 'status' : 'alert'}">${escapeHtml(message)}</p>${phase === 'error' ? '<button type="button" class="btn secondary small" data-note-retry>Retry caretaker note</button>' : ''}`;
  });
  const save = ctx.deps.document.getElementById('btn-save-note');
  if (save && !ctx.state.caretakerResidentEditor?.target) save.disabled = phase !== 'ready' || ctx.state.caretakerNoteSaving;
}

export function bindCaretakerNote(ctx) {
  if (ctx.deps.document.getElementById('caretaker-note-target') && !ctx.state.caretakerResidentEditor) {
    ctx.state.caretakerResidentEditor = createCaretakerResidentTarget(ctx, () => caretakerAuthorityLost(ctx));
    ctx.deps.document.getElementById('btn-caretaker-toggle')?.addEventListener('click', () => {
      if (!ctx.state.pendingTerrariumRemovals?.has(ctx.state.activeTerrarium)) ctx.state.caretakerResidentEditor.load();
    });
  }
  registerUnloadGuard('caretaker-note', () => ctx.deps.document.getElementById('txt-caretaker-note')?.dataset.noteDirty === 'true' || !!ctx.state.caretakerDrafts?.size || !!ctx.state.caretakerResidentDrafts?.size || !!ctx.state.caretakerResidentEditor?.view.busy || !!ctx.state.caretakerNoteSaving);
  const input = ctx.deps.document.getElementById('txt-caretaker-note');
  if (input && !input.dataset.noteBound) {
    input.dataset.noteBound = 'true';
    input.addEventListener('input', () => { input.dataset.noteDirty = 'true'; ctx.state.caretakerResidentEditor?.stash(); });
  }
  ctx.deps.document.querySelectorAll('[data-caretaker-note-status]').forEach(el => {
    if (el.dataset.bound) return;
    el.dataset.bound = 'true';
    el.addEventListener('click', event => { if (event.target.closest('[data-note-retry]')) loadCaretakerNote(ctx); });
  });
}

export async function loadCaretakerNote(ctx, request = ctx.deps.captureRequestContext(['terrarium', 'date'])) {
  if (!request.terrarium) return;
  if (recordAccessChanged(ctx)) { caretakerAuthorityLost(ctx); return; }
  if (ctx.state.caretakerDraftActor && !ctx.state.caretakerDraftActor()) invalidateCaretakerNote(ctx);
  const sameActor = captureRecordActor(ctx);
  ctx.state.caretakerDraftActor = sameActor;
  if (!isValidCivilDate(request.date)) {
    ctx.state.caretakerNoteReady = false;
    status(ctx, 'invalid');
    return;
  }
  const input = ctx.deps.document.getElementById('txt-caretaker-note');
  const editor = ctx.state.caretakerResidentEditor;
  editor?.setScope(request);
  const key = `${request.terrarium}:${request.date}:enclosure`;
  const drafts = ctx.state.caretakerDrafts ||= new Map();
  if (input && !editor?.target && input.dataset.noteScope !== key) {
    if (input.dataset.noteScope && input.dataset.noteDirty === 'true') drafts.set(input.dataset.noteScope, input.value);
    const initialDraft = !input.dataset.noteScope && input.dataset.noteDirty === 'true' ? input.value : null;
    input.dataset.noteScope = key;
    input.dataset.noteDirty = drafts.has(key) || initialDraft !== null ? 'true' : 'false';
    input.value = drafts.get(key) ?? initialDraft ?? '';
    ctx.state.currentCaretakerNote = null;
    ctx.state.hasExistingNote = false;
  }
  const initialValue = input?.value;
  const generation = ctx.state.caretakerNoteGeneration = (ctx.state.caretakerNoteGeneration || 0) + 1;
  const current = () => sameActor() && ctx.deps.requestContextIsCurrent(request) && generation === ctx.state.caretakerNoteGeneration;
  ctx.state.caretakerNoteReady = false;
  status(ctx, 'loading');
  try {
    const response = await fetch(ctx.deps.apiPathForTerrarium(`/api/caretaker-note?date=${encodeURIComponent(request.date)}`, request.terrarium));
    if (!current()) return;
    if (response.status === 401 || response.status === 403) { caretakerAuthorityLost(ctx); return; }
    if (!response.ok) throw new Error('Note unavailable');
    const note = await response.json();
    if (!current()) return;
    if (!note || typeof note.note !== 'string') throw new Error('Invalid note response');
    ctx.state.currentCaretakerNote = note;
    ctx.state.hasExistingNote = !!note.note;
    if (input && !editor?.target && input.dataset.noteDirty !== 'true' && input.value === initialValue) input.value = note.note;
    ctx.state.caretakerNoteReady = true;
    status(ctx, 'ready');
  } catch (_) {
    if (current()) status(ctx, 'error');
  }
}
