import { requirePorts } from '../../core/ports.js';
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

  const setCaretakerModalOpen = (isOpen) => {
    if (!caretakerModal) return;
    if (isOpen) {
      const state = ctx?.state;
      caretakerModal.hidden = false;
      if (state?.caretakerNoteReady === false) loadCaretakerNote(ctx);
      syncCaretakerForm();
      lockBodyScroll('caretaker-log');
      setTimeout(() => document.getElementById('txt-caretaker-note')?.focus(), 0);
    } else {
      closeCaretakerModal(true, ctx);
    }
  };

  if (caretakerModal) {
    caretakerModal.addEventListener('click', e => {
      if (e.target === caretakerModal) setCaretakerModalOpen(false);
    }, listenerOpts);

    document.addEventListener('keydown', e => {
      if (!caretakerModal.isConnected || caretakerModal.hidden) return;
      const systemDialog = document.getElementById('system-dialog-modal');
      if (systemDialog && !systemDialog.hidden) return;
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
      const noteVal = noteInput ? noteInput.value.trim() : '';
      const noteTerrarium = state?.activeTerrarium;
      const noteDate = state?.selectedDate;
      const noteEpoch = state?.evidenceEpoch || 0;
      const noteGeneration = state?.caretakerNoteGeneration;
      const noteScopeCurrent = () => {
        const current = ctx?.state;
        return (
          noteGeneration === current?.caretakerNoteGeneration &&
          noteEpoch === (current?.evidenceEpoch || 0) &&
          noteTerrarium === current?.activeTerrarium &&
          noteDate === current?.selectedDate
        );
      };

      if (await state?.caretakerResidentEditor?.submit(() => closeCaretakerModal(true, ctx))) return;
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
      if (!noteScopeCurrent()) return;

      btnSaveNote.disabled = true;
      if (state) state.caretakerNoteSaving = true;
      state?.caretakerResidentEditor?.availability?.();
      if (document.activeElement === btnSaveNote) btnCaretakerCancel?.focus({ preventScroll: true });
      const originalText = btnSaveNote.innerHTML;
      btnSaveNote.innerHTML = 'Saving…';

      try {
        const resp = await fetch(apiPathForTerrarium('/api/caretaker-note', noteTerrarium), {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            date: noteDate,
            note: noteVal
          })
        });

        if (resp.status === 401 || resp.status === 403) {
          caretakerAuthorityLost(ctx);
          return;
        }
        if (!resp.ok) throw new Error('Failed to save note');
        // A successful status acknowledges the append; drain its body without delaying UI.
        void resp.arrayBuffer().catch(() => {});
        if (signal?.aborted || !noteScopeCurrent()) return;
        showToast('Caretaker note saved.', 'success');
        if (noteInput) noteInput.dataset.noteDirty = 'false';
        if (ctx?.state) ctx.state.caretakerNoteSaving = false;
        ctx?.state?.caretakerDrafts?.delete(`${noteTerrarium}:${noteDate}:enclosure`);
        setCaretakerModalOpen(false);
        await refreshTimeline();
      } catch (err) {
        showToast('Error saving note: ' + err.message, 'error');
      } finally {
        const current = ctx?.state;
        if (current) current.caretakerNoteSaving = false;
        current?.caretakerResidentEditor?.availability?.();
        btnSaveNote.disabled = current?.caretakerNoteReady === false;
        btnSaveNote.innerHTML = originalText;
      }
    }, listenerOpts);
  }
}
