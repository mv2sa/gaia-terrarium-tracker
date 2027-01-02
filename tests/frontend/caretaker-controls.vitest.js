import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bindCaretakerControls } from '../../public/app/features/observations/caretaker-controls.js';
import { init as initCaretakerModal, closeCaretakerModal } from '../../public/app/features/core/caretaker-modal.js';
import * as caretakerNoteModule from '../../public/app/features/observations/caretaker-note.js';

function createModalHtml() {
  return `
    <button id="btn-caretaker-toggle">Open Caretaker Log</button>
    <div id="system-dialog-modal" hidden>
      <button id="dialog-confirm">OK</button>
    </div>
    <div id="caretaker-modal" role="dialog" hidden>
      <div class="caretaker-modal-card">
        <h3 id="caretaker-modal-title" tabindex="-1">Daily Caretaker Log</h3>
        <select id="caretaker-note-target">
          <option value="">Enclosure</option>
          <option value="resident-1">Gecko</option>
        </select>
        <textarea id="txt-caretaker-note"></textarea>
        <div data-caretaker-note-status hidden></div>
        <div id="caretaker-resident-status" hidden></div>
        <button id="btn-save-note">Save Note</button>
        <button id="btn-caretaker-cancel">Cancel</button>
        <button id="btn-caretaker-cancel-secondary">Close</button>
      </div>
    </div>
  `;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function successResponse() {
  return new Response('', { status: 200 });
}

describe('bindCaretakerControls', () => {
  let controller;
  let ports;
  let ctx;

  beforeEach(() => {
    window.scrollTo = vi.fn();
    document.body.innerHTML = createModalHtml();
    controller = new AbortController();

    ports = {
      lockBodyScroll: vi.fn(),
      showConfirmDialog: vi.fn(async () => true),
      showToast: vi.fn(),
      apiPathForTerrarium: vi.fn((path, terrarium) => `${path}?terrarium=${terrarium}`),
      refreshTimeline: vi.fn(async () => {})
    };

    ctx = {
      state: {
        activeTerrarium: 'desert-1',
        selectedDate: '2026-05-10',
        evidenceEpoch: 1,
        caretakerNoteGeneration: 10,
        caretakerNoteReady: true,
        caretakerNoteSaving: false,
        hasExistingNote: false,
        currentCaretakerNote: { note: 'Existing note for enclosure' },
        caretakerDrafts: new Map([
          ['desert-1:2026-05-10:enclosure', 'Draft note']
        ]),
        caretakerResidentEditor: {
          target: '',
          submit: vi.fn(async () => false),
          availability: vi.fn(),
          stash: vi.fn(),
          invalidate: vi.fn(),
          setScope: vi.fn(),
          view: { busy: false, confirming: false }
        }
      },
      deps: {
        document,
        window,
        captureRequestContext: () => ({ terrarium: 'desert-1', date: '2026-05-10' }),
        requestContextIsCurrent: () => true
      },
      actions: {}
    };

    initCaretakerModal(ctx);
  });

  afterEach(() => {
    controller?.abort();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
  });

  describe('Ports contract', () => {
    it('throws TypeError if any required port is missing or not a function', () => {
      const incomplete = { ...ports };
      delete incomplete.refreshTimeline;
      expect(() => bindCaretakerControls(ctx, incomplete, { signal: controller.signal })).toThrow(
        /caretakerControls: missing required port refreshTimeline/
      );

      const invalid = { ...ports, showToast: 'not-a-func' };
      expect(() => bindCaretakerControls(ctx, invalid, { signal: controller.signal })).toThrow(
        /caretakerControls: missing required port showToast/
      );
    });

    it('returns immediately without attaching listeners when signal is already aborted', () => {
      const abortedController = new AbortController();
      abortedController.abort();
      bindCaretakerControls(ctx, ports, { signal: abortedController.signal });

      const toggle = document.getElementById('btn-caretaker-toggle');
      toggle.click();
      expect(document.getElementById('caretaker-modal').hidden).toBe(true);
      expect(ports.lockBodyScroll).not.toHaveBeenCalled();
    });

    it('attaches listeners with signal and opens modal on toggle click', () => {
      bindCaretakerControls(ctx, ports, { signal: controller.signal });
      const toggle = document.getElementById('btn-caretaker-toggle');
      toggle.click();
      expect(document.getElementById('caretaker-modal').hidden).toBe(false);
    });
  });

  describe('Modal Open, Form Sync and Focus', () => {
    it('opens modal, locks scroll, syncs note, and sets focus on note input', async () => {
      vi.useFakeTimers();
      bindCaretakerControls(ctx, ports, { signal: controller.signal });

      const toggle = document.getElementById('btn-caretaker-toggle');
      const modal = document.getElementById('caretaker-modal');
      const noteInput = document.getElementById('txt-caretaker-note');
      const focusSpy = vi.spyOn(noteInput, 'focus');

      toggle.click();
      expect(modal.hidden).toBe(false);
      expect(ports.lockBodyScroll).toHaveBeenCalledWith('caretaker-log');
      expect(noteInput.value).toBe('Existing note for enclosure');

      vi.runAllTimers();
      expect(focusSpy).toHaveBeenCalled();
      vi.useRealTimers();
    });

    it('loads note on open when caretakerNoteReady is false', () => {
      const loadSpy = vi.spyOn(caretakerNoteModule, 'loadCaretakerNote').mockImplementation(vi.fn());
      ctx.state.caretakerNoteReady = false;
      bindCaretakerControls(ctx, ports, { signal: controller.signal });

      const toggle = document.getElementById('btn-caretaker-toggle');
      toggle.click();
      expect(loadSpy).toHaveBeenCalledWith(ctx);
    });

    it('does not overwrite note value if note is dirty', () => {
      bindCaretakerControls(ctx, ports, { signal: controller.signal });
      const noteInput = document.getElementById('txt-caretaker-note');
      noteInput.value = 'User typed text';
      noteInput.dataset.noteDirty = 'true';

      const toggle = document.getElementById('btn-caretaker-toggle');
      toggle.click();
      expect(noteInput.value).toBe('User typed text');
    });

    it('does not overwrite note value if resident editor target is selected', () => {
      ctx.state.caretakerResidentEditor.target = 'resident-1';
      bindCaretakerControls(ctx, ports, { signal: controller.signal });
      const noteInput = document.getElementById('txt-caretaker-note');
      noteInput.value = 'Resident specific text';

      const toggle = document.getElementById('btn-caretaker-toggle');
      toggle.click();
      expect(noteInput.value).toBe('Resident specific text');
    });

    it('syncs empty string if currentCaretakerNote is null', () => {
      ctx.state.currentCaretakerNote = null;
      bindCaretakerControls(ctx, ports, { signal: controller.signal });
      const noteInput = document.getElementById('txt-caretaker-note');
      noteInput.value = 'Stale text';

      const toggle = document.getElementById('btn-caretaker-toggle');
      toggle.click();
      expect(noteInput.value).toBe('');
    });

    it('handles missing noteInput, missing saveBtn, or missing modal elements', () => {
      document.body.innerHTML = '<button id="btn-save-note">Save</button>';
      expect(() => bindCaretakerControls(ctx, ports, { signal: controller.signal })).not.toThrow();

      document.body.innerHTML = '<div id="caretaker-modal"><div class="caretaker-modal-card"></div></div>';
      expect(() => bindCaretakerControls(ctx, ports, { signal: controller.signal })).not.toThrow();

      document.body.innerHTML = '<button id="btn-caretaker-toggle">Open</button>';
      expect(() => bindCaretakerControls(ctx, ports, { signal: controller.signal })).not.toThrow();
    });

    it('does not sync note when caretakerNoteReady is false', () => {
      vi.spyOn(caretakerNoteModule, 'loadCaretakerNote').mockImplementation(vi.fn());
      ctx.state.caretakerNoteReady = false;
      bindCaretakerControls(ctx, ports, { signal: controller.signal });
      const noteInput = document.getElementById('txt-caretaker-note');
      noteInput.value = 'Initial';

      const toggle = document.getElementById('btn-caretaker-toggle');
      toggle.click();
      expect(noteInput.value).toBe('Initial');
    });
  });

  describe('Modal Close via Overlay, Cancel buttons and Escape', () => {
    it('closes modal when clicking btn-caretaker-cancel', async () => {
      bindCaretakerControls(ctx, ports, { signal: controller.signal });
      const modal = document.getElementById('caretaker-modal');
      modal.hidden = false;

      const cancel = document.getElementById('btn-caretaker-cancel');
      cancel.click();
      expect(modal.hidden).toBe(true);
    });

    it('closes modal when clicking btn-caretaker-cancel-secondary', async () => {
      bindCaretakerControls(ctx, ports, { signal: controller.signal });
      const modal = document.getElementById('caretaker-modal');
      modal.hidden = false;

      const cancelSec = document.getElementById('btn-caretaker-cancel-secondary');
      cancelSec.click();
      expect(modal.hidden).toBe(true);
    });

    it('closes modal when clicking directly on modal overlay backdrop', async () => {
      bindCaretakerControls(ctx, ports, { signal: controller.signal });
      const modal = document.getElementById('caretaker-modal');
      modal.hidden = false;

      modal.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      expect(modal.hidden).toBe(true);
    });

    it('does not close modal when clicking inside modal card', async () => {
      bindCaretakerControls(ctx, ports, { signal: controller.signal });
      const modal = document.getElementById('caretaker-modal');
      modal.hidden = false;

      const card = modal.querySelector('.caretaker-modal-card');
      card.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      expect(modal.hidden).toBe(false);
    });

    it('closes modal on Escape key', async () => {
      bindCaretakerControls(ctx, ports, { signal: controller.signal });
      const modal = document.getElementById('caretaker-modal');
      modal.hidden = false;

      const event = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true, bubbles: true });
      document.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      expect(modal.hidden).toBe(true);
    });

    it('ignores Escape key if modal is already hidden', () => {
      bindCaretakerControls(ctx, ports, { signal: controller.signal });
      const modal = document.getElementById('caretaker-modal');
      modal.hidden = true;

      const event = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true, bubbles: true });
      document.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    });

    it('ignores Escape key if system-dialog-modal is open', () => {
      bindCaretakerControls(ctx, ports, { signal: controller.signal });
      const modal = document.getElementById('caretaker-modal');
      modal.hidden = false;

      const dialog = document.getElementById('system-dialog-modal');
      dialog.hidden = false;

      const event = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true, bubbles: true });
      document.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
      expect(modal.hidden).toBe(false);
    });
  });

  describe('Focus Trap behavior', () => {
    it('yields pending focus, Tab and Escape to a photo opened by Forward', () => {
      vi.useFakeTimers();
      bindCaretakerControls(ctx, ports, { signal: controller.signal });
      document.getElementById('btn-caretaker-toggle').click();
      const photo = document.createElement('div');
      photo.id = 'lightbox';
      const close = document.createElement('button');
      photo.append(close);
      document.body.append(photo);
      close.focus();
      try { vi.runOnlyPendingTimers(); } finally { vi.useRealTimers(); }
      expect(document.activeElement).toBe(close);
      for (const key of ['Tab', 'Escape']) {
        close.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
        expect(document.activeElement).toBe(close);
        expect(document.getElementById('caretaker-modal').hidden).toBe(false);
      }
    });

    it('wraps Tab from last focusable element to first focusable element', () => {
      bindCaretakerControls(ctx, ports, { signal: controller.signal });
      const modal = document.getElementById('caretaker-modal');
      modal.hidden = false;

      const cancelSec = document.getElementById('btn-caretaker-cancel-secondary');
      const targetSelect = document.getElementById('caretaker-note-target');
      cancelSec.focus();
      expect(document.activeElement).toBe(cancelSec);

      const event = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: false, cancelable: true, bubbles: true });
      document.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(targetSelect);
    });

    it('focuses first element on Tab when active element is outside trap', () => {
      bindCaretakerControls(ctx, ports, { signal: controller.signal });
      const modal = document.getElementById('caretaker-modal');
      modal.hidden = false;

      const outsideBtn = document.getElementById('btn-caretaker-toggle');
      outsideBtn.focus();
      expect(document.activeElement).toBe(outsideBtn);

      const event = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: false, cancelable: true, bubbles: true });
      document.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(document.getElementById('caretaker-note-target'));
    });

    it('wraps Shift+Tab from first focusable element to last focusable element', () => {
      bindCaretakerControls(ctx, ports, { signal: controller.signal });
      const modal = document.getElementById('caretaker-modal');
      modal.hidden = false;

      const targetSelect = document.getElementById('caretaker-note-target');
      const cancelSec = document.getElementById('btn-caretaker-cancel-secondary');
      targetSelect.focus();
      expect(document.activeElement).toBe(targetSelect);

      const event = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, cancelable: true, bubbles: true });
      document.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(cancelSec);
    });

    it('focuses last element on Shift+Tab when active element is outside trap', () => {
      bindCaretakerControls(ctx, ports, { signal: controller.signal });
      const modal = document.getElementById('caretaker-modal');
      modal.hidden = false;

      const outsideBtn = document.getElementById('btn-caretaker-toggle');
      outsideBtn.focus();

      const event = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, cancelable: true, bubbles: true });
      document.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(document.getElementById('btn-caretaker-cancel-secondary'));
    });

    it('allows natural browser tab order when not at boundary', () => {
      bindCaretakerControls(ctx, ports, { signal: controller.signal });
      const modal = document.getElementById('caretaker-modal');
      modal.hidden = false;

      const targetSelect = document.getElementById('caretaker-note-target');
      targetSelect.focus();

      const event = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: false, cancelable: true, bubbles: true });
      document.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    });

    it('does nothing when no focusable elements exist in modal', () => {
      bindCaretakerControls(ctx, ports, { signal: controller.signal });
      const modal = document.getElementById('caretaker-modal');
      modal.hidden = false;
      modal.querySelector('.caretaker-modal-card').innerHTML = '<p>No focusable elements</p>';

      const event = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: false, cancelable: true, bubbles: true });
      document.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    });

    it('ignores Tab key when system-dialog-modal is open', () => {
      bindCaretakerControls(ctx, ports, { signal: controller.signal });
      const modal = document.getElementById('caretaker-modal');
      modal.hidden = false;
      document.getElementById('system-dialog-modal').hidden = false;

      const cancelSec = document.getElementById('btn-caretaker-cancel-secondary');
      cancelSec.focus();

      const event = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: false, cancelable: true, bubbles: true });
      document.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    });

    it('ignores non-Tab non-Escape keydown events', () => {
      bindCaretakerControls(ctx, ports, { signal: controller.signal });
      const modal = document.getElementById('caretaker-modal');
      modal.hidden = false;

      const event = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true, bubbles: true });
      document.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
      expect(modal.hidden).toBe(false);
    });
  });

  describe('Save Note - Resident delegation and Guards', () => {
    it('delegates to caretakerResidentEditor.submit when resident is selected', async () => {
      ctx.state.caretakerResidentEditor.submit.mockImplementationOnce(async close => {
        await close();
        return true;
      });
      bindCaretakerControls(ctx, ports, { signal: controller.signal });

      const saveBtn = document.getElementById('btn-save-note');
      saveBtn.click();
      await vi.waitFor(() => expect(ctx.state.caretakerResidentEditor.submit).toHaveBeenCalledOnce());

      expect(ports.showToast).not.toHaveBeenCalled();
    });

    it('proceeds with general save when caretakerResidentEditor is null', async () => {
      ctx.state.caretakerResidentEditor = null;
      vi.stubGlobal('fetch', vi.fn(async () => successResponse()));
      bindCaretakerControls(ctx, ports, { signal: controller.signal });

      const saveBtn = document.getElementById('btn-save-note');
      saveBtn.click();
      await vi.waitFor(() => expect(ports.showToast).toHaveBeenCalledWith('Caretaker note saved.', 'success'));
    });

    it('returns early when caretakerNoteReady is false', () => {
      ctx.state.caretakerNoteReady = false;
      const fetchSpy = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);
      bindCaretakerControls(ctx, ports, { signal: controller.signal });

      const saveBtn = document.getElementById('btn-save-note');
      saveBtn.click();

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(ctx.state.caretakerNoteSaving).toBe(false);
    });

    it('returns early when caretakerNoteSaving is true', () => {
      ctx.state.caretakerNoteSaving = true;
      const fetchSpy = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);
      bindCaretakerControls(ctx, ports, { signal: controller.signal });

      const saveBtn = document.getElementById('btn-save-note');
      saveBtn.click();

      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('shifts focus away to cancel button when save button was active element', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => successResponse()));
      bindCaretakerControls(ctx, ports, { signal: controller.signal });

      const saveBtn = document.getElementById('btn-save-note');
      const cancelBtn = document.getElementById('btn-caretaker-cancel');
      const focusSpy = vi.spyOn(cancelBtn, 'focus');

      saveBtn.focus();
      expect(document.activeElement).toBe(saveBtn);

      saveBtn.click();
      await vi.waitFor(() => expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true }));
    });

    it('does not shift focus if active element is not save button', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => successResponse()));
      bindCaretakerControls(ctx, ports, { signal: controller.signal });

      const saveBtn = document.getElementById('btn-save-note');
      const noteInput = document.getElementById('txt-caretaker-note');
      const cancelBtn = document.getElementById('btn-caretaker-cancel');
      const focusSpy = vi.spyOn(cancelBtn, 'focus');

      noteInput.focus();
      expect(document.activeElement).toBe(noteInput);

      saveBtn.click();
      await vi.waitFor(() => expect(ports.showToast).toHaveBeenCalledWith('Caretaker note saved.', 'success'));
      expect(focusSpy).not.toHaveBeenCalled();
    });

    it('refuses to overwrite the saved note with a blank when the input is missing', async () => {
      document.getElementById('txt-caretaker-note').remove();
      vi.stubGlobal('fetch', vi.fn(async () => successResponse()));
      bindCaretakerControls(ctx, ports, { signal: controller.signal });

      const saveBtn = document.getElementById('btn-save-note');
      saveBtn.click();
      await vi.waitFor(() => expect(ports.showToast).toHaveBeenCalledWith(expect.stringContaining('editor is unavailable'), 'error'));
      expect(fetch).not.toHaveBeenCalled();
      expect(ports.refreshTimeline).not.toHaveBeenCalled();
    });
  });

  describe('Save Note - Overwrite Confirmation and Pre-POST Scope Checks', () => {
    it('asks for confirmation when hasExistingNote is true and cancels if declined', async () => {
      ctx.state.hasExistingNote = true;
      ports.showConfirmDialog.mockResolvedValueOnce(false);
      const fetchSpy = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);
      bindCaretakerControls(ctx, ports, { signal: controller.signal });

      const saveBtn = document.getElementById('btn-save-note');
      saveBtn.click();
      await vi.waitFor(() => expect(ports.showConfirmDialog).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Overwrite caretaker note?',
          confirmLabel: 'Overwrite note',
          cancelLabel: 'Keep existing note'
        })
      ));

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(ctx.state.caretakerNoteSaving).toBe(false);
    });

    it('aborts save if terrarium scope changes during confirm dialog', async () => {
      ctx.state.hasExistingNote = true;
      const d = deferred();
      ports.showConfirmDialog.mockReturnValueOnce(d.promise);
      const fetchSpy = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);
      bindCaretakerControls(ctx, ports, { signal: controller.signal });

      const saveBtn = document.getElementById('btn-save-note');
      saveBtn.click();
      await vi.waitFor(() => expect(ports.showConfirmDialog).toHaveBeenCalled());

      // Change terrarium while dialog is waiting
      ctx.state.activeTerrarium = 'different-terrarium';
      d.resolve(true);
      await vi.waitFor(() => expect(saveBtn.innerHTML).toBe('Save Note'));

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(saveBtn.disabled).toBe(false);
    });

    it('aborts save if date scope changes during confirm dialog', async () => {
      ctx.state.hasExistingNote = true;
      const d = deferred();
      ports.showConfirmDialog.mockReturnValueOnce(d.promise);
      const fetchSpy = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);
      bindCaretakerControls(ctx, ports, { signal: controller.signal });

      const saveBtn = document.getElementById('btn-save-note');
      saveBtn.click();
      await vi.waitFor(() => expect(ports.showConfirmDialog).toHaveBeenCalled());

      ctx.state.selectedDate = '2026-05-11';
      d.resolve(true);
      await vi.waitFor(() => expect(saveBtn.innerHTML).toBe('Save Note'));

      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('aborts save if epoch scope changes during confirm dialog', async () => {
      ctx.state.hasExistingNote = true;
      const d = deferred();
      ports.showConfirmDialog.mockReturnValueOnce(d.promise);
      const fetchSpy = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);
      bindCaretakerControls(ctx, ports, { signal: controller.signal });

      const saveBtn = document.getElementById('btn-save-note');
      saveBtn.click();
      await vi.waitFor(() => expect(ports.showConfirmDialog).toHaveBeenCalled());

      ctx.state.evidenceEpoch = 2;
      d.resolve(true);
      await vi.waitFor(() => expect(saveBtn.innerHTML).toBe('Save Note'));

      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('aborts save if generation scope changes during confirm dialog', async () => {
      ctx.state.hasExistingNote = true;
      const d = deferred();
      ports.showConfirmDialog.mockReturnValueOnce(d.promise);
      const fetchSpy = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);
      bindCaretakerControls(ctx, ports, { signal: controller.signal });

      const saveBtn = document.getElementById('btn-save-note');
      saveBtn.click();
      await vi.waitFor(() => expect(ports.showConfirmDialog).toHaveBeenCalled());

      ctx.state.caretakerNoteGeneration = 11;
      d.resolve(true);
      await vi.waitFor(() => expect(saveBtn.innerHTML).toBe('Save Note'));

      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  describe('Save Note - Successful Save, Draft Deletion and Timeline Refresh', () => {
    it('successfully saves note, deletes draft, updates dirty state, and refreshes timeline', async () => {
      const fetchSpy = vi.fn(async () => successResponse());
      vi.stubGlobal('fetch', fetchSpy);
      bindCaretakerControls(ctx, ports, { signal: controller.signal });

      const modal = document.getElementById('caretaker-modal');
      modal.hidden = false;
      const saveBtn = document.getElementById('btn-save-note');
      const noteInput = document.getElementById('txt-caretaker-note');
      noteInput.value = 'Clean saved note';
      noteInput.dataset.noteDirty = 'true';

      expect(ctx.state.caretakerDrafts.has('desert-1:2026-05-10:enclosure')).toBe(true);

      saveBtn.click();
      await vi.waitFor(() => expect(ports.showToast).toHaveBeenCalledWith('Caretaker note saved.', 'success'));

      expect(ports.apiPathForTerrarium).toHaveBeenCalledWith('/api/caretaker-note', 'desert-1');
      expect(fetchSpy).toHaveBeenCalledWith(
        '/api/caretaker-note?terrarium=desert-1',
        expect.objectContaining({
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            date: '2026-05-10',
            note: 'Clean saved note'
          })
        })
      );

      expect(noteInput.dataset.noteDirty).toBe('false');
      expect(ctx.state.caretakerDrafts.has('desert-1:2026-05-10:enclosure')).toBe(false);
      expect(modal.hidden).toBe(true);
      expect(ports.refreshTimeline).toHaveBeenCalledOnce();
      expect(saveBtn.innerHTML).toBe('Save Note');
      expect(saveBtn.disabled).toBe(false);
    });
  });

  describe('Save Note - Delayed responses and Scope Isolation', () => {
    it('does not pull focus out of a photo when an approved overwrite finishes underneath it', async () => {
      const pending = deferred();
      const post = vi.fn(() => pending.promise);
      vi.stubGlobal('fetch', post);
      ctx.state.hasExistingNote = true;
      bindCaretakerControls(ctx, ports, { signal: controller.signal });
      document.getElementById('btn-caretaker-toggle').click();
      document.getElementById('btn-save-note').click();
      await vi.waitFor(() => expect(post).toHaveBeenCalledOnce());
      expect(ports.showConfirmDialog).toHaveBeenCalledOnce();
      document.body.insertAdjacentHTML('beforeend', '<div id="lightbox"><button id="close-lightbox">Close</button></div>');
      const close = document.getElementById('close-lightbox');
      close.focus();
      pending.resolve(successResponse());
      await vi.waitFor(() => expect(document.getElementById('caretaker-modal').hidden).toBe(true));
      expect(document.activeElement).toBe(close);
      expect(post).toHaveBeenCalledOnce();
    });

    it('does not show toast, close modal, or refresh timeline if date changed during fetch', async () => {
      const d = deferred();
      const fetchSpy = vi.fn(() => d.promise);
      vi.stubGlobal('fetch', fetchSpy);
      bindCaretakerControls(ctx, ports, { signal: controller.signal });

      const modal = document.getElementById('caretaker-modal');
      modal.hidden = false;
      const saveBtn = document.getElementById('btn-save-note');
      const noteInput = document.getElementById('txt-caretaker-note');
      noteInput.value = 'Delayed note';
      noteInput.dataset.noteDirty = 'true';

      saveBtn.click();
      await vi.waitFor(() => expect(saveBtn.innerHTML).toBe('Saving…'));

      // User navigates to next day while POST in flight
      ctx.state.selectedDate = '2026-05-11';
      d.resolve(successResponse());
      await vi.waitFor(() => expect(saveBtn.innerHTML).toBe('Save Note'));

      expect(ports.showToast).not.toHaveBeenCalled();
      expect(noteInput.dataset.noteDirty).toBe('true');
      expect(ctx.state.caretakerDrafts.has('desert-1:2026-05-10:enclosure')).toBe(true);
      expect(modal.hidden).toBe(false);
      expect(ports.refreshTimeline).not.toHaveBeenCalled();
      expect(saveBtn.disabled).toBe(false);
    });

    it('shows error toast when network failure occurs even after scope change', async () => {
      const d = deferred();
      const fetchSpy = vi.fn(() => d.promise);
      vi.stubGlobal('fetch', fetchSpy);
      bindCaretakerControls(ctx, ports, { signal: controller.signal });

      const saveBtn = document.getElementById('btn-save-note');
      saveBtn.click();
      await vi.waitFor(() => expect(saveBtn.innerHTML).toBe('Saving…'));

      // Change terrarium before failure
      ctx.state.activeTerrarium = 'other-terrarium';
      d.reject(new Error('Network disconnected'));
      await vi.waitFor(() => expect(saveBtn.innerHTML).toBe('Save Note'));

      expect(ports.showToast).toHaveBeenCalledWith('Error saving note: Network disconnected', 'error');
      expect(ctx.state.caretakerNoteSaving).toBe(false);
    });

    it('shows error toast when network failure occurs after date scope change', async () => {
      const d = deferred();
      const fetchSpy = vi.fn(() => d.promise);
      vi.stubGlobal('fetch', fetchSpy);
      bindCaretakerControls(ctx, ports, { signal: controller.signal });

      const saveBtn = document.getElementById('btn-save-note');
      saveBtn.click();
      await vi.waitFor(() => expect(saveBtn.innerHTML).toBe('Saving…'));

      // Change date before failure
      ctx.state.selectedDate = '2026-05-11';
      d.reject(new Error('Server error'));
      await vi.waitFor(() => expect(saveBtn.innerHTML).toBe('Save Note'));

      expect(ports.showToast).toHaveBeenCalledWith('Error saving note: Server error', 'error');
      expect(ctx.state.caretakerNoteSaving).toBe(false);
    });

    it('shows error toast if network failure occurs while scope is still current', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('Offline'); }));
      bindCaretakerControls(ctx, ports, { signal: controller.signal });

      const saveBtn = document.getElementById('btn-save-note');
      saveBtn.click();
      await vi.waitFor(() => expect(ports.showToast).toHaveBeenCalledWith('Error saving note: Offline', 'error'));

      expect(saveBtn.innerHTML).toBe('Save Note');
      expect(ctx.state.caretakerNoteSaving).toBe(false);
    });
  });

  describe('Save Note - Authority Loss (401/403)', () => {
    it.each([401, 403])('clears unsaved text and alerts authority loss on %d status', async status => {
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status })));
      bindCaretakerControls(ctx, ports, { signal: controller.signal });

      const noteInput = document.getElementById('txt-caretaker-note');
      noteInput.value = 'Private unsaved note';
      noteInput.dataset.noteDirty = 'true';

      const saveBtn = document.getElementById('btn-save-note');
      saveBtn.click();
      await vi.waitFor(() => expect(noteInput.value).toBe(''));

      expect(ctx.state.photoAccessEpoch).toBe(1);
      expect(noteInput.dataset.noteDirty).toBeUndefined();
      expect(ctx.state.caretakerNoteReady).toBe(false);
      expect(ctx.state.caretakerDrafts.size).toBe(0);
      expect(ports.showToast).not.toHaveBeenCalled();
      expect(saveBtn.disabled).toBe(true);
      expect(saveBtn.innerHTML).toBe('Save Note');
    });

    it('throws and shows toast on other non-ok HTTP responses like 500', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 500 })));
      bindCaretakerControls(ctx, ports, { signal: controller.signal });

      const saveBtn = document.getElementById('btn-save-note');
      saveBtn.click();
      await vi.waitFor(() => expect(ports.showToast).toHaveBeenCalledWith(
        'Error saving note: Failed to save note',
        'error'
      ));

      expect(saveBtn.innerHTML).toBe('Save Note');
    });
  });

  describe('Signal Abort Cleanup', () => {
    it('removes all event listeners when abort signal is triggered', () => {
      bindCaretakerControls(ctx, ports, { signal: controller.signal });
      controller.abort();

      const modal = document.getElementById('caretaker-modal');
      const toggle = document.getElementById('btn-caretaker-toggle');
      const cancel = document.getElementById('btn-caretaker-cancel');
      const saveBtn = document.getElementById('btn-save-note');

      toggle.click();
      expect(modal.hidden).toBe(true);

      modal.hidden = false;
      cancel.click();
      expect(modal.hidden).toBe(false);

      const event = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true, bubbles: true });
      document.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
      expect(modal.hidden).toBe(false);

      const fetchSpy = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);
      saveBtn.click();
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  describe('caretaker-modal core module', () => {
    it.each(['final', 'intervening focus', 'scope change'])('hands a covered close back to the launcher only on final dismissal: %s', async condition => {
      const prompt = document.getElementById('system-dialog-modal');
      const launcher = document.getElementById('btn-caretaker-toggle');
      const other = document.createElement('button');
      document.body.append(other);
      document.getElementById('caretaker-modal').hidden = false;
      prompt.hidden = false;
      await closeCaretakerModal(true, ctx);
      expect(document.activeElement).not.toBe(launcher);
      if (condition === 'intervening focus') other.focus();
      if (condition === 'scope change') ctx.state.activeTerrarium = 'other';
      prompt.hidden = true;
      prompt.dispatchEvent(new Event('system-dialog-closed'));
      expect(document.activeElement).toBe(condition === 'final' ? launcher : condition === 'scope change' ? document.body : other);
    });

    it('returns undefined if modal does not exist in DOM', async () => {
      document.getElementById('caretaker-modal').remove();
      expect(await closeCaretakerModal()).toBeUndefined();
    });

    it('returns false and does not close modal if resident editor is busy', async () => {
      ctx.state.caretakerResidentEditor.view.busy = true;
      const modal = document.getElementById('caretaker-modal');
      modal.hidden = false;

      expect(await closeCaretakerModal(true, ctx)).toBe(false);
      expect(modal.hidden).toBe(false);
    });

    it('returns false and does not close modal if resident editor is confirming', async () => {
      ctx.state.caretakerResidentEditor.view.confirming = true;
      const modal = document.getElementById('caretaker-modal');
      modal.hidden = false;

      expect(await closeCaretakerModal(true, ctx)).toBe(false);
      expect(modal.hidden).toBe(false);
    });

    it('returns false and does not close modal if caretakerNoteSaving is true', async () => {
      ctx.state.caretakerNoteSaving = true;
      const modal = document.getElementById('caretaker-modal');
      modal.hidden = false;

      expect(await closeCaretakerModal(true, ctx)).toBe(false);
      expect(modal.hidden).toBe(false);
    });

    it('stashes resident editor draft and closes modal with unlockBodyScroll', async () => {
      const modal = document.getElementById('caretaker-modal');
      modal.hidden = false;

      const result = await closeCaretakerModal(false, ctx);
      expect(result).toBe(true);
      expect(modal.hidden).toBe(true);
      expect(ctx.state.caretakerResidentEditor.stash).toHaveBeenCalledOnce();
    });

    it('restores focus to btn-caretaker-toggle if restoreFocus is true and modal was open', async () => {
      const modal = document.getElementById('caretaker-modal');
      modal.hidden = false;
      const toggle = document.getElementById('btn-caretaker-toggle');
      const focusSpy = vi.spyOn(toggle, 'focus');

      expect(await closeCaretakerModal(true, ctx)).toBe(true);
      expect(focusSpy).toHaveBeenCalledOnce();
    });

    it('does not restore focus if modal was already closed', async () => {
      const modal = document.getElementById('caretaker-modal');
      modal.hidden = true;
      const toggle = document.getElementById('btn-caretaker-toggle');
      const focusSpy = vi.spyOn(toggle, 'focus');

      expect(await closeCaretakerModal(true, ctx)).toBe(true);
      expect(focusSpy).not.toHaveBeenCalled();
    });
  });
});
