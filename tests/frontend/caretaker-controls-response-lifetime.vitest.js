import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bindCaretakerControls } from '../../public/app/features/observations/caretaker-controls.js';
import { caretakerAuthorityLost, loadCaretakerNote } from '../../public/app/features/observations/caretaker-note.js';
import { init as initCaretakerModal } from '../../public/app/features/core/caretaker-modal.js';

const draftKey = 'desert-1:2026-05-10:enclosure';
let activeController;

function createHarness(fetchSpy) {
  const controller = new AbortController();
  activeController = controller;
  const ports = {
    lockBodyScroll: vi.fn(),
    showConfirmDialog: vi.fn(async () => true),
    showToast: vi.fn(),
    apiPathForTerrarium: vi.fn((url, terrarium) => `${url}?terrarium=${terrarium}`),
    refreshTimeline: vi.fn(async () => {})
  };
  const ctx = {
    state: {
      activeTerrarium: 'desert-1', selectedDate: '2026-05-10', evidenceEpoch: 1,
      caretakerNoteGeneration: 10, caretakerNoteReady: true, caretakerNoteSaving: false,
      hasExistingNote: false, currentCaretakerNote: { note: 'Existing enclosure note' },
      caretakerDrafts: new Map([[draftKey, 'Draft note']]),
      caretakerResidentEditor: {
        target: '', submit: vi.fn(async () => false), availability: vi.fn(), stash: vi.fn(),
        invalidate: vi.fn(), setScope: vi.fn(), view: { busy: false, confirming: false }
      }
    },
    deps: { document, window, captureRequestContext: () => ({ terrarium: 'desert-1', date: '2026-05-10' }), requestContextIsCurrent: () => true },
    actions: {}
  };
  initCaretakerModal(ctx);
  vi.stubGlobal('fetch', fetchSpy);
  bindCaretakerControls(ctx, ports, { signal: controller.signal });
  return { controller, ctx, ports, fetchSpy };
}

function watchNativeResponse(response) {
  return {
    arrayBuffer: vi.spyOn(response, 'arrayBuffer'),
    clone: vi.spyOn(response, 'clone'),
    json: vi.spyOn(response, 'json')
  };
}

async function clickSave(harness, note = 'Unsent note') {
  const modal = document.getElementById('caretaker-modal');
  const input = document.getElementById('txt-caretaker-note');
  const save = document.getElementById('btn-save-note');
  modal.hidden = false;
  input.value = note;
  input.dataset.noteDirty = 'true';
  save.focus();
  save.click();
  await vi.waitFor(() => expect(harness.fetchSpy).toHaveBeenCalledOnce());
  return { modal, input, save, cancel: document.getElementById('btn-caretaker-cancel') };
}

describe('caretaker note acknowledgement response lifetime', () => {
  beforeEach(() => {
    window.scrollTo = vi.fn();
    document.body.innerHTML = `
      <button id="btn-caretaker-toggle">Open Caretaker Log</button>
      <div id="system-dialog-modal" hidden></div>
      <div id="caretaker-modal" role="dialog" hidden>
        <div class="caretaker-modal-card">
          <textarea id="txt-caretaker-note"></textarea>
          <div data-caretaker-note-status hidden></div>
          <button id="btn-save-note">Save Note</button>
          <button id="btn-caretaker-cancel">Cancel</button>
        </div>
      </div>`;
  });

  afterEach(() => {
    activeController?.abort();
    activeController = undefined;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
  });

  it('acknowledges an enclosure write without closing or replacing a later edit and confirms the next overwrite', async () => {
    const reply = Promise.withResolvers();
    const harness = createHarness(vi.fn().mockReturnValueOnce(reply.promise));
    const { modal, input, save } = await clickSave(harness, 'First note');
    input.value = 'Second draft';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    reply.resolve(new Response('saved'));
    await vi.waitFor(() => expect(save.disabled).toBe(false));
    expect(harness.ctx.state.hasExistingNote).toBe(true);
    expect(harness.ctx.state.currentCaretakerNote.note).toBe('First note');
    expect(harness.ports.refreshTimeline).toHaveBeenCalledExactlyOnceWith({
      expectedScope: { terrarium: 'desert-1', date: '2026-05-10', epoch: 1 }, editor: false
    });
    expect(input.value).toBe('Second draft');
    expect(input.dataset.noteDirty).toBe('true');
    expect(harness.ctx.state.caretakerDrafts.get(draftKey)).toBe('Second draft');
    expect(modal.hidden).toBe(false);
    harness.ports.showConfirmDialog.mockResolvedValueOnce(false);
    save.click();
    await vi.waitFor(() => expect(harness.ports.showConfirmDialog).toHaveBeenCalledOnce());
    expect(harness.fetchSpy).toHaveBeenCalledOnce();
    expect(input.value).toBe('Second draft');
  });

  it('a verified actor change during overwrite confirmation retires the original request', async () => {
    const harness = createHarness(vi.fn());
    const decision = Promise.withResolvers();
    harness.ports.showConfirmDialog.mockReturnValueOnce(decision.promise);
    harness.ctx.state.hasExistingNote = true;
    harness.ctx.state.auth = { enabled: true, authenticated: true, role: 'keeper', userId: 'one' };
    document.getElementById('btn-caretaker-toggle').click();
    document.getElementById('btn-save-note').click();
    await vi.waitFor(() => expect(harness.ports.showConfirmDialog).toHaveBeenCalledOnce());
    harness.ctx.state.auth = { ...harness.ctx.state.auth, userId: 'two' };
    decision.resolve(true);
    await decision.promise;
    expect(harness.fetchSpy).not.toHaveBeenCalled();
  });

  it('a rejected Timeline refresh after an acknowledged enclosure save cannot unlock or misreport a second save', async () => {
    const refresh = Promise.withResolvers();
    const next = Promise.withResolvers();
    const harness = createHarness(vi.fn().mockResolvedValueOnce(new Response('saved')).mockReturnValueOnce(next.promise));
    harness.ports.refreshTimeline.mockReturnValueOnce(refresh.promise);
    const { modal, input, save } = await clickSave(harness);
    await vi.waitFor(() => expect(harness.ports.refreshTimeline).toHaveBeenCalledOnce());
    const ready = !save.disabled;
    modal.hidden = false;
    input.value = 'Second note';
    input.dataset.noteDirty = 'true';
    save.click();
    await vi.waitFor(() => expect(harness.fetchSpy).toHaveBeenCalledTimes(2));
    refresh.reject(new Error('Timeline unavailable'));
    await refresh.promise.catch(() => {});
    expect(ready).toBe(true);
    expect(harness.fetchSpy).toHaveBeenCalledTimes(2);
    expect(harness.ports.showToast).toHaveBeenCalledExactlyOnceWith('Caretaker note saved.', 'success');
    expect(harness.ctx.state.caretakerNoteSaving).toBe(true);
    expect(save.disabled).toBe(true);
    expect(modal.hidden).toBe(false);
    expect(input.value).toBe('Second note');
    next.resolve(new Response('saved'));
    await vi.waitFor(() => expect(modal.hidden).toBe(true));
  });

  it('rejects an impossible general-note day before reading or writing', async () => {
    const { ctx, fetchSpy } = createHarness(vi.fn().mockResolvedValue(new Response('{"note":""}')));
    ctx.state.selectedDate = '2026-02-30';
    document.getElementById('btn-save-note').click();
    await Promise.resolve();
    await loadCaretakerNote(ctx, { terrarium: ctx.state.activeTerrarium, date: ctx.state.selectedDate });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(ctx.state.caretakerNoteReady).toBe(false);
    expect(document.querySelector('[data-caretaker-note-status]').textContent).toMatch(/valid date/i);
  });

  it('a retired enclosure write cannot release a new save when its transport finally rejects', async () => {
    const old = Promise.withResolvers();
    const next = Promise.withResolvers();
    const harness = createHarness(vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise));
    const { ctx, ports } = harness;
    const { save, input } = await clickSave(harness, 'Original');
    caretakerAuthorityLost(ctx);
    expect(ctx.state.caretakerNoteSaving).toBe(false);
    ctx.state.caretakerNoteReady = true;
    save.disabled = false;
    input.value = 'New note';
    input.dataset.noteDirty = 'true';
    save.click();
    await vi.waitFor(() => expect(harness.fetchSpy).toHaveBeenCalledTimes(2));
    old.reject(new Error('Old request failed'));
    await old.promise.catch(() => {});
    expect(ports.showToast).not.toHaveBeenCalled();
    expect(ctx.state.caretakerNoteSaving).toBe(true);
    expect(save.disabled).toBe(true);
    expect(save.textContent).toContain('Saving');
    expect(input.value).toBe('New note');
    next.resolve(new Response('saved'));
    await vi.waitFor(() => expect(ports.refreshTimeline).toHaveBeenCalledOnce());
    expect(ports.showToast).toHaveBeenCalledExactlyOnceWith('Caretaker note saved.', 'success');
  });

  it.each([
    ['{"code":"DEMO_WORKSPACE_STALE"}', 'The workspace changed. Copy your note before reloading.'],
    ['unreadable', 'Failed to save note']
  ])('keeps the draft on a conflict (%s) without retrying or displaying the response body', async (body, message) => {
    const fetchSpy = vi.fn(async () => new Response(body, { status: 409 }));
    const harness = createHarness(fetchSpy);
    const { modal, input } = await clickSave(harness);
    await vi.waitFor(() => expect(harness.ports.showToast).toHaveBeenCalledWith(`Error saving note: ${message}`, 'error'));
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(modal.hidden).toBe(false);
    expect(input.value).toBe('Unsent note');
    expect(input.dataset.noteDirty).toBe('true');
    expect(harness.ports.refreshTimeline).not.toHaveBeenCalled();
  });

  it('drains one opaque non-JSON success response without clone, parse, or another POST', async () => {
    const response = new Response('acknowledged, deliberately not JSON', { status: 200, headers: { 'content-type': 'text/plain' } });
    const body = watchNativeResponse(response);
    const fetchSpy = vi.fn(async () => response);
    const harness = createHarness(fetchSpy);
    const { modal, input, save } = await clickSave(harness);

    await vi.waitFor(() => expect(harness.ports.refreshTimeline).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(save.disabled).toBe(false));
    await body.arrayBuffer.mock.results[0].value;

    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(fetchSpy.mock.calls[0][0]).toBe('/api/caretaker-note?terrarium=desert-1');
    expect(fetchSpy.mock.calls[0][1].method).toBe('POST');
    expect(body.arrayBuffer).toHaveBeenCalledOnce();
    expect(response.bodyUsed).toBe(true);
    expect(body.clone).not.toHaveBeenCalled();
    expect(body.json).not.toHaveBeenCalled();
    expect(harness.ports.showToast).toHaveBeenCalledExactlyOnceWith('Caretaker note saved.', 'success');
    expect(input.dataset.noteDirty).toBe('false');
    expect(harness.ctx.state.caretakerDrafts.has(draftKey)).toBe(false);
    expect(modal.hidden).toBe(true);
    expect(document.activeElement).toBe(document.getElementById('btn-caretaker-toggle'));
  });

  it('does not wait for a pending body drain, and completing it causes no later UI work', async () => {
    let streamController;
    const stream = new ReadableStream({ start(controller) { streamController = controller; } });
    const response = new Response(stream, { status: 200 });
    const body = watchNativeResponse(response);
    const fetchSpy = vi.fn(async () => response);
    const harness = createHarness(fetchSpy);
    const { modal, input, save } = await clickSave(harness);

    await vi.waitFor(() => expect(harness.ports.showToast).toHaveBeenCalledWith('Caretaker note saved.', 'success'));
    await vi.waitFor(() => expect(save.disabled).toBe(false));
    const drain = body.arrayBuffer.mock.results[0].value;
    let drainSettled = false;
    drain.then(() => { drainSettled = true; }, () => { drainSettled = true; });
    await Promise.resolve();

    expect(drainSettled).toBe(false);
    expect(response.bodyUsed).toBe(true);
    expect(body.arrayBuffer).toHaveBeenCalledOnce();
    expect(modal.hidden).toBe(true);
    expect(harness.ctx.state.caretakerDrafts.has(draftKey)).toBe(false);
    expect(harness.ports.refreshTimeline).toHaveBeenCalledOnce();
    const afterSave = {
      toastCount: harness.ports.showToast.mock.calls.length,
      refreshCount: harness.ports.refreshTimeline.mock.calls.length,
      focus: document.activeElement,
      inputValue: input.value,
      dirty: input.dataset.noteDirty,
      modalHidden: modal.hidden,
      draftPresent: harness.ctx.state.caretakerDrafts.has(draftKey)
    };

    streamController.close();
    await drain;

    expect({
      toastCount: harness.ports.showToast.mock.calls.length,
      refreshCount: harness.ports.refreshTimeline.mock.calls.length,
      focus: document.activeElement,
      inputValue: input.value,
      dirty: input.dataset.noteDirty,
      modalHidden: modal.hidden,
      draftPresent: harness.ctx.state.caretakerDrafts.has(draftKey)
    }).toEqual(afterSave);
    expect(fetchSpy).toHaveBeenCalledOnce();
  });

  it('swallows a body-read rejection after 200 without an unhandled rejection or retry', async () => {
    let streamController;
    const stream = new ReadableStream({ start(controller) { streamController = controller; } });
    const response = new Response(stream, { status: 200 });
    const body = watchNativeResponse(response);
    const fetchSpy = vi.fn(async () => response);
    const harness = createHarness(fetchSpy);
    let unhandledRejections = 0;
    const onUnhandled = () => { unhandledRejections++; };
    process.on('unhandledRejection', onUnhandled);
    try {
      const { modal, input, save } = await clickSave(harness);
      await vi.waitFor(() => expect(body.arrayBuffer).toHaveBeenCalledOnce());
      streamController.error(new Error('synthetic body-read failure'));
      await vi.waitFor(() => expect(save.disabled).toBe(false));
      await new Promise(resolve => setImmediate(resolve));

      expect(unhandledRejections).toBe(0);
      expect(response.bodyUsed).toBe(true);
      expect(body.arrayBuffer).toHaveBeenCalledOnce();
      expect(body.clone).not.toHaveBeenCalled();
      expect(body.json).not.toHaveBeenCalled();
      expect(fetchSpy).toHaveBeenCalledOnce();
      expect(harness.ports.showToast).toHaveBeenCalledExactlyOnceWith('Caretaker note saved.', 'success');
      expect(harness.ports.showToast).not.toHaveBeenCalledWith(expect.stringContaining('Error saving note'), 'error');
      expect(harness.ports.refreshTimeline).toHaveBeenCalledOnce();
      expect(input.dataset.noteDirty).toBe('false');
      expect(harness.ctx.state.caretakerDrafts.has(draftKey)).toBe(false);
      expect(modal.hidden).toBe(true);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it.each([
    ['date change', ({ ctx }) => { ctx.state.selectedDate = '2026-05-11'; }],
    ['terrarium change', ({ ctx }) => { ctx.state.activeTerrarium = 'other-terrarium'; }],
    ['evidence epoch change', ({ ctx }) => { ctx.state.evidenceEpoch++; }],
    ['note generation change', ({ ctx }) => { ctx.state.caretakerNoteGeneration++; }],
    ['caretaker authority loss', ({ ctx }) => caretakerAuthorityLost(ctx)],
    ['binding abort', ({ controller }) => controller.abort()]
  ])('drains a late success after %s without stale UI effects', async (_name, invalidate) => {
    let resolveFetch;
    const fetchSpy = vi.fn(() => new Promise(resolve => { resolveFetch = resolve; }));
    const harness = createHarness(fetchSpy);
    const response = new Response('late successful acknowledgement', { status: 200 });
    const body = watchNativeResponse(response);
    const { modal, input, save, cancel } = await clickSave(harness);
    expect(document.activeElement).toBe(cancel);
    invalidate(harness);
    const focusBeforeResponse = document.activeElement;

    resolveFetch(response);
    await vi.waitFor(() => expect(save.innerHTML).toBe('Save Note'));
    await body.arrayBuffer.mock.results[0].value;

    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(fetchSpy.mock.calls[0][1].method).toBe('POST');
    expect(response.bodyUsed).toBe(true);
    expect(body.arrayBuffer).toHaveBeenCalledOnce();
    expect(body.clone).not.toHaveBeenCalled();
    expect(body.json).not.toHaveBeenCalled();
    expect(harness.ports.showToast).not.toHaveBeenCalled();
    expect(harness.ports.refreshTimeline).not.toHaveBeenCalled();
    expect(harness.ctx.state.caretakerNoteSaving).toBe(false);
    expect(modal.hidden).toBe(false);
    expect(document.activeElement).toBe(focusBeforeResponse);

    if (_name === 'caretaker authority loss') {
      expect(input.value).toBe('');
      expect(input.dataset.noteDirty).toBeUndefined();
      expect(harness.ctx.state.caretakerNoteReady).toBe(false);
      expect(harness.ctx.state.caretakerDrafts.size).toBe(0);
      expect(save.disabled).toBe(true);
      expect(document.querySelector('[data-caretaker-note-status]').textContent).toContain('Access is no longer available');
    } else {
      expect(input.value).toBe('Unsent note');
      expect(input.dataset.noteDirty).toBe('true');
      expect(harness.ctx.state.caretakerDrafts.get(draftKey)).toBe('Draft note');
      expect(save.disabled).toBe(false);
    }
  });
});
