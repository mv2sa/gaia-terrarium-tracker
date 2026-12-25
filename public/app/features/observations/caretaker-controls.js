import { requirePorts } from '../../core/ports.js';
import { isValidCivilDate } from '../../domain/civil-date.js';
import { captureRecordActor, recordWriteReady } from '../evidence/record-actor.js';
import { closeCaretakerModal } from '../core/caretaker-modal.js';
import {
  loadCaretakerNote,
  caretakerFocusTargets,
  caretakerAuthorityLost
} from './caretaker-note.js';

const REQUIRED_PORTS = [
  'lockBodyScroll',
  'showConfirmDialog',
  'showToast',
  'apiPathForTerrarium',
  'refreshTimeline'
];

export function bindCaretakerControls(ctx, ports, { signal } = {}) {
  const boundPorts = requirePorts('caretakerControls', ports, REQUIRED_PORTS);
  if (signal?.aborted) return;

  const {
    lockBodyScroll,
    showConfirmDialog,
    showToast,
    apiPathForTerrarium,
    refreshTimeline
  } = boundPorts;

  const listenerOpts = signal ? { signal } : undefined;

  const btnCaretakerToggle = document.getElementById('btn-caretaker-toggle');
  const caretakerModal = document.getElementById('caretaker-modal');
  const caretakerModalCard = caretakerModal?.querySelector('.caretaker-modal-card');
  const btnCaretakerCancel = document.getElementById('btn-caretaker-cancel');
  const btnCaretakerCancelSecondary = document.getElementById('btn-caretaker-cancel-secondary');
  const btnSaveNote = document.getElementById('btn-save-note');
  let editorActor = captureRecordActor(ctx);

  const syncCaretakerForm = () => {
    const noteInput = document.getElementById('txt-caretaker-note');
    const state = ctx?.state;
    if (noteInput && !state?.caretakerResidentEditor?.target && noteInput.dataset.noteDirty !== 'true' && state?.caretakerNoteReady !== false) {
      noteInput.value = state?.currentCaretakerNote?.note || '';
    }
  };

  const focusableCaretakerElements = () => {
    const card = caretakerModal?.querySelector('.caretaker-modal-card') || caretakerModalCard;
    return caretakerFocusTargets(card);
  };

  const ownsFocus = () => caretakerModal.isConnected && !caretakerModal.hidden &&
    !document.querySelector('#system-dialog-modal:not([hidden]), #lightbox:not([hidden])');

  const setCaretakerModalOpen = (isOpen) => {
    if (!caretakerModal) return;
    if (isOpen) {
      const state = ctx?.state;
      if (state?.pendingTerrariumRemovals?.has(state.activeTerrarium)) {
        showToast('Wait for enclosure removal to finish before opening the day log.', 'info');
        return;
      }
      editorActor = captureRecordActor(ctx);
      caretakerModal.hidden = false;
      if (state?.caretakerNoteReady === false) loadCaretakerNote(ctx);
      syncCaretakerForm();
      lockBodyScroll('caretaker-log');
      setTimeout(() => {
        if (signal?.aborted || !ownsFocus()) return;
        const note = document.getElementById('txt-caretaker-note');
        note?.focus();
        if (document.activeElement === note) note.scrollIntoView?.({ block: 'nearest' });
      }, 0);
    } else {
      closeCaretakerModal(ownsFocus(), ctx);
    }
  };

  if (caretakerModal) {
    caretakerModal.addEventListener('click', e => {
      if (e.target === caretakerModal) setCaretakerModalOpen(false);
    }, listenerOpts);

    document.addEventListener('keydown', e => {
      if (e.defaultPrevented || !ownsFocus()) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setCaretakerModalOpen(false);
        return;
      }
      if (e.key === 'Tab') {
        const focusable = focusableCaretakerElements();
        if (!focusable.length) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (e.shiftKey && (document.activeElement === first || !focusable.includes(document.activeElement))) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && (document.activeElement === last || !focusable.includes(document.activeElement))) {
          e.preventDefault();
          first.focus();
        }
      }
    }, listenerOpts);
  }

  if (btnCaretakerToggle && caretakerModal) {
    btnCaretakerToggle.addEventListener('click', () => {
      setCaretakerModalOpen(true);
    }, listenerOpts);
  }

  [btnCaretakerCancel, btnCaretakerCancelSecondary].filter(Boolean).forEach(btn => {
    btn.addEventListener('click', () => setCaretakerModalOpen(false), listenerOpts);
  });

  if (btnSaveNote) {
    btnSaveNote.addEventListener('click', async () => {
      const state = ctx?.state;
      const noteInput = document.getElementById('txt-caretaker-note');
      if (!noteInput) {
        showToast('The note editor is unavailable. Reload before saving.', 'error');
        return;
      }
      const noteVal = noteInput.value.trim();
      const noteTerrarium = state?.activeTerrarium;
      const noteDate = state?.selectedDate;
      const noteEpoch = state?.evidenceEpoch || 0;
      const noteGeneration = state?.caretakerNoteGeneration;
      const sameActor = editorActor;
      const noteScopeCurrent = () => {
        const current = ctx?.state;
        return (
          sameActor() && noteGeneration === current?.caretakerNoteGeneration &&
          noteEpoch === (current?.evidenceEpoch || 0) &&
          noteTerrarium === current?.activeTerrarium &&
          noteDate === current?.selectedDate
        );
      };

      if (!isValidCivilDate(noteDate)) {
        showToast('Choose a valid date before saving the note.', 'error');
        return;
      }
      if (!sameActor() || !recordWriteReady(ctx) || await state?.caretakerResidentEditor?.submit(() => closeCaretakerModal(ownsFocus(), ctx))) return;
      if (!noteScopeCurrent()) return;
      if (state?.caretakerNoteReady === false || state?.caretakerNoteSaving) return;

      if (state?.hasExistingNote) {
        const confirmSave = await showConfirmDialog({
          title: 'Overwrite caretaker note?',
          message: 'This becomes the latest caretaker note for the selected date. Earlier revisions remain in Timeline.',
          icon: '📝',
          confirmLabel: 'Overwrite note',
          cancelLabel: 'Keep existing note'
        });
        if (!confirmSave) return;
      }
      if (signal?.aborted || !noteScopeCurrent() || !recordWriteReady(ctx) || state?.caretakerNoteSaving || state?.caretakerResidentEditor?.target || !noteInput.isConnected || noteInput.value.trim() !== noteVal) return;

      const write = new AbortController();
      const originalText = btnSaveNote.innerHTML;
      const abort = () => write.abort();
      const release = () => {
        signal?.removeEventListener('abort', abort);
        if (state.caretakerNoteWrite !== write) return;
        state.caretakerNoteWrite = null;
        state.caretakerNoteSaving = false;
        btnSaveNote.innerHTML = originalText;
        btnSaveNote.disabled = state.caretakerNoteReady === false;
        state.caretakerResidentEditor?.availability?.();
      };
      state.caretakerNoteWrite = write;
      state.caretakerNoteSaving = true;
      write.signal.addEventListener('abort', release, { once: true });
      signal?.addEventListener('abort', abort, { once: true });
      btnSaveNote.disabled = true;
      state?.caretakerResidentEditor?.availability?.();
      if (document.activeElement === btnSaveNote) btnCaretakerCancel?.focus({ preventScroll: true });
      btnSaveNote.innerHTML = 'Saving…';
      let closeSavedEditor = false;

      try {
        const resp = await fetch(apiPathForTerrarium('/api/caretaker-note', noteTerrarium), {
          method: 'POST',
          signal: write.signal,
          headers: {
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            date: noteDate,
            note: noteVal
          })
        });

        if (resp.status === 401 || resp.status === 403) {
          if (state.caretakerNoteWrite === write && noteScopeCurrent()) caretakerAuthorityLost(ctx);
          return;
        }
        if (resp.status === 409 && (await resp.json().catch(() => null))?.code === 'DEMO_WORKSPACE_STALE') {
          throw new Error('The workspace changed. Copy your note before reloading.');
        }
        if (!resp.ok) throw new Error('Failed to save note');
        // A successful status acknowledges the append; drain its body without delaying UI.
        void resp.arrayBuffer().catch(() => {});
        if (state.caretakerNoteWrite !== write || !noteScopeCurrent()) return;
        state.currentCaretakerNote = { note: noteVal };
        state.hasExistingNote = Boolean(noteVal);
        const key = `${noteTerrarium}:${noteDate}:enclosure`;
        if (noteInput.isConnected && !state.caretakerResidentEditor?.target) {
          closeSavedEditor = noteInput.value.trim() === noteVal;
          noteInput.dataset.noteDirty = String(!closeSavedEditor);
          if (closeSavedEditor) state.caretakerDrafts?.delete(key);
          else (state.caretakerDrafts ||= new Map()).set(key, noteInput.value);
        }
        showToast(closeSavedEditor ? 'Caretaker note saved.' : 'Earlier note saved. New edits are still unsaved.', 'success');
      } catch (err) {
        if (state.caretakerNoteWrite === write && sameActor()) showToast('Error saving note: ' + err.message, 'error');
        return;
      } finally {
        release();
      }
      // Finish the write and release this editor before refreshing the list. Its
      // completion must never acknowledge a later save or report a second failure.
      if (closeSavedEditor) setCaretakerModalOpen(false);
      const expectedScope = { terrarium: noteTerrarium, date: noteDate, epoch: noteEpoch };
      try { await refreshTimeline({ expectedScope, editor: false }); } catch (_) { /* Timeline reports refresh errors. */ }
    }, listenerOpts);
  }
}
