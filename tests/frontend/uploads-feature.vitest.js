import { beforeEach, expect, it, vi } from 'vitest';
import { init, bind } from '../../public/app/features/uploads/index.js';
let ctx;
const DROPZONE = '<div id="timeline-upload-dropzone" role="button" tabindex="0"><span class="upload-dropzone-text"><strong>Tap to choose photos</strong> or drag them here</span></div>';
function dragEvent(type, files = []) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  event.dataTransfer = { files, dropEffect: '' };
  return event;
}
function uploadedFiles() {
  return fetch.mock.calls
    .filter(([url, options]) => url === '/api/upload?terrarium=custom' && options?.method === 'POST')
    .map(([, options]) => options.body.get('photo'));
}
beforeEach(() => {
  document.body.innerHTML = `<input type="file" id="file-input">${DROPZONE}`;
  ctx = { state: { activeTerrarium: 'custom' }, actions: { openImageLightbox: vi.fn(), showToast: vi.fn(), refreshTimeline: vi.fn() }, deps: {
    document,
    captureRequestContext: () => ({ terrarium: ctx.state.activeTerrarium }), requestContextIsCurrent: request => request.terrarium === ctx.state.activeTerrarium,
    apiPathForTerrarium: (url, id) => `${url}?terrarium=${id}`
  } };
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => [] })));
});
it('keeps the initial upload scoped and stops remaining files when context changes', async () => {
  bind(ctx);
  const dropzone = document.getElementById('timeline-upload-dropzone');
  const input = document.getElementById('file-input');
  Object.defineProperty(input, 'files', { value: [new File(['a'], 'one.jpg'), new File(['b'], 'two.jpg')] });
  fetch.mockImplementation(async () => { ctx.state.activeTerrarium = 'other'; return { ok: true }; });
  input.dispatchEvent(new Event('change'));
  await vi.waitFor(() => expect(ctx.actions.showToast).toHaveBeenCalledWith(expect.stringContaining('Remaining photos were not uploaded'), 'error'));
  expect(dropzone.getAttribute('aria-busy')).toBe(null);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls.every(([url]) => url === '/api/upload?terrarium=custom')).toBe(true);
});
it('handles upload failures without polling', async () => {
  expect(init(ctx)).toBe(ctx);
  bind(ctx); bind(ctx);
  const dropzone = document.getElementById('timeline-upload-dropzone');
  const input = document.getElementById('file-input');
  const click = vi.spyOn(input, 'click'); dropzone.click();
  expect(click).toHaveBeenCalledTimes(1);
  input.dispatchEvent(new Event('change'));
  Object.defineProperty(input, 'files', { value: [new File(['photo'], 'failed.jpg')] });
  fetch.mockResolvedValueOnce({ ok: false });
  input.dispatchEvent(new Event('change'));
  await vi.waitFor(() => expect(ctx.actions.showToast).toHaveBeenCalledWith('Could not upload failed.jpg.', 'error'));
  expect(dropzone.getAttribute('aria-busy')).toBe(null);
});

it('uploads image files dropped on the timeline dropzone through the shared path', async () => {
  bind(ctx);
  const dropzone = document.getElementById('timeline-upload-dropzone');
  const first = new File(['a'], 'dropped-one.jpg', { type: 'image/jpeg' });
  const second = new File(['b'], 'dropped-two.png', { type: 'image/png' });
  dropzone.dispatchEvent(dragEvent('drop', [first, second]));
  await vi.waitFor(() => expect(uploadedFiles()).toHaveLength(2));
  expect(uploadedFiles()).toEqual([first, second]);
  expect(ctx.actions.showToast).toHaveBeenCalledWith(expect.stringContaining('Photos uploaded'), 'success');
  expect(dropzone.classList.contains('drag-over')).toBe(false);
});

it('skips non-image drops with a clear message and only uploads image files', async () => {
  bind(ctx);
  const dropzone = document.getElementById('timeline-upload-dropzone');
  const note = new File(['note'], 'care-note.txt', { type: 'text/plain' });
  const image = new File(['a'], 'keeper.jpg', { type: 'image/jpeg' });
  dropzone.dispatchEvent(dragEvent('drop', [note, image]));
  await vi.waitFor(() => expect(uploadedFiles()).toHaveLength(1));
  expect(uploadedFiles()).toEqual([image]);
  expect(ctx.actions.showToast).toHaveBeenCalledWith('Only image files can be uploaded. 1 file was skipped.', 'error');
  fetch.mockClear();
  dropzone.dispatchEvent(dragEvent('drop', [note]));
  await vi.waitFor(() => expect(ctx.actions.showToast).toHaveBeenCalledWith('Only image files can be uploaded. 1 file was skipped.', 'error'));
  expect(uploadedFiles()).toHaveLength(0);
  expect(fetch).not.toHaveBeenCalledWith('/api/upload?terrarium=custom', expect.anything());
});

it('toggles the drag-over affordance across dragenter, dragover and dragleave', () => {
  bind(ctx);
  const dropzone = document.getElementById('timeline-upload-dropzone');
  expect(dropzone.classList.contains('drag-over')).toBe(false);
  dropzone.dispatchEvent(dragEvent('dragenter'));
  expect(dropzone.classList.contains('drag-over')).toBe(true);
  dropzone.dispatchEvent(dragEvent('dragover'));
  expect(dropzone.classList.contains('drag-over')).toBe(true);
  // Moving onto a child fires another dragenter before the parent's dragleave; the
  // counter keeps the highlight steady instead of flickering off.
  dropzone.dispatchEvent(dragEvent('dragenter'));
  dropzone.dispatchEvent(dragEvent('dragleave'));
  expect(dropzone.classList.contains('drag-over')).toBe(true);
  dropzone.dispatchEvent(dragEvent('dragleave'));
  expect(dropzone.classList.contains('drag-over')).toBe(false);
});

it('opens the file picker from the dropzone by click, Enter and Space', () => {
  bind(ctx);
  const dropzone = document.getElementById('timeline-upload-dropzone');
  const input = document.getElementById('file-input');
  const click = vi.spyOn(input, 'click');
  dropzone.click();
  expect(click).toHaveBeenCalledTimes(1);
  dropzone.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  expect(click).toHaveBeenCalledTimes(2);
  dropzone.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
  expect(click).toHaveBeenCalledTimes(3);
  dropzone.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true }));
  expect(click).toHaveBeenCalledTimes(3);
  expect(input).not.toBeNull();
});

it('shows progress and aria-busy on the dropzone while uploading and ignores duplicate activation', async () => {
  bind(ctx);
  const dropzone = document.getElementById('timeline-upload-dropzone');
  const input = document.getElementById('file-input');
  const resolutions = [];
  fetch.mockImplementation(() => new Promise(resolve => resolutions.push(resolve)));
  dropzone.dispatchEvent(dragEvent('drop', [new File(['a'], 'one.jpg', { type: 'image/jpeg' })]));
  await vi.waitFor(() => expect(dropzone.getAttribute('aria-busy')).toBe('true'));
  const status = document.getElementById('timeline-upload-status') || dropzone.parentElement.querySelector('.upload-dropzone-status');
  expect(status).not.toBeNull();
  expect(status.getAttribute('aria-live')).toBe('polite');
  expect(status.getAttribute('aria-atomic')).toBe('true');
  expect(status.classList.contains('visually-hidden')).toBe(true);
  expect(status.textContent).toBe('Uploading 1 of 1…');
  expect(dropzone.textContent).toContain('Uploading 1 of 1');
  const click = vi.spyOn(input, 'click');
  dropzone.click();
  dropzone.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  expect(click).not.toHaveBeenCalled();
  dropzone.dispatchEvent(dragEvent('drop', [new File(['b'], 'two.jpg', { type: 'image/jpeg' })]));
  expect(uploadedFiles()).toHaveLength(1);
  Object.defineProperty(input, 'files', { value: [new File(['c'], 'three.jpg', { type: 'image/jpeg' })], configurable: true });
  const valueSpy = vi.spyOn(input, 'value', 'set');
  input.dispatchEvent(new Event('change'));
  expect(valueSpy).toHaveBeenCalledWith('');
  expect(uploadedFiles()).toHaveLength(1);
  resolutions.forEach(resolve => resolve({ ok: true }));
  await vi.waitFor(() => expect(dropzone.getAttribute('aria-busy')).toBe(null));
  expect(status.textContent).toBe('');
  expect(dropzone.textContent).toContain('Tap to choose photos');
  await vi.waitFor(() => expect(ctx.actions.refreshTimeline).toHaveBeenCalled());
});
