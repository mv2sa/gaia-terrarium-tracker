import { beforeEach, expect, it, vi } from 'vitest';
import { init, bind } from '../../public/app/features/uploads/index.js';
import { blockingReasons, installUnloadGuard } from '../../public/app/core/unload-guard.js';
import timeline from '../../public/html/07-tab-observations-uploads.html?raw';
let ctx;
const jpeg = (name, lastModified = 1710011223344) => new File(['photo'], name, { type: 'image/jpeg', lastModified });
const response = (status = 200, body = { success: true }) => ({ ok: status === 200, status, json: async () => body });
const failed = () => response(500, { code: 'UPLOAD_NOT_STORED', retryable: true });
const retry = () => document.getElementById('timeline-upload-retry');
const results = () => document.getElementById('timeline-upload-results');
const summary = () => document.getElementById('timeline-upload-status').textContent;
function submit(mode, files) {
  if (mode === 'drop') return document.getElementById('timeline-upload-dropzone').dispatchEvent(dragEvent('drop', files));
  const input = document.getElementById('file-input');
  Object.defineProperty(input, 'files', { value: files, configurable: true });
  input.dispatchEvent(new Event('change'));
}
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
  document.body.innerHTML = timeline;
  ctx = { state: { activeTerrarium: 'custom' }, actions: { openImageLightbox: vi.fn(), showToast: vi.fn(), refreshTimeline: vi.fn() }, deps: {
    document,
    captureRequestContext: () => ({ terrarium: ctx.state.activeTerrarium }), requestContextIsCurrent: request => request.terrarium === ctx.state.activeTerrarium,
    apiPathForTerrarium: (url, id) => `${url}?terrarium=${id}`
  } };
  vi.stubGlobal('fetch', vi.fn(async () => response()));
});
it.each(['picker', 'drop'])('names unsent files and stops a %s batch on context change', async mode => {
  bind(ctx);
  const dropzone = document.getElementById('timeline-upload-dropzone');
  fetch.mockImplementation(async () => { ctx.state.activeTerrarium = 'other'; return response(); });
  submit(mode, [jpeg('one.jpg'), jpeg('two.jpg'), jpeg('three.jpg')]);
  await vi.waitFor(() => expect(summary()).toContain('Uploaded 1 of 3.'));
  expect(summary()).toContain('custom');
  expect(results().textContent).toContain('two.jpg — Not sent');
  expect(results().textContent).toContain('three.jpg — Not sent');
  expect(retry().hidden).toBe(true);
  expect(ctx.actions.refreshTimeline).not.toHaveBeenCalled();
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
  Object.defineProperty(input, 'files', { value: [jpeg('failed.jpg')] });
  fetch.mockResolvedValueOnce({ ok: false });
  input.dispatchEvent(new Event('change'));
  await vi.waitFor(() => expect(results().textContent).toContain('failed.jpg — Unconfirmed'));
  expect(retry().hidden).toBe(true);
  expect(dropzone.getAttribute('aria-busy')).toBe(null);
});

it.each(['picker', 'drop'])('accounts for JPEG, PNG, JPEG and continues through %s', async mode => {
  bind(ctx);
  document.getElementById('tab-timeline').classList.add('active');
  const dropzone = document.getElementById('timeline-upload-dropzone');
  const first = new File(['a'], 'dropped-one.jpg', { type: 'image/jpeg' });
  const second = new File(['b'], '<img>.png', { type: 'image/png' });
  const third = jpeg('third.jpg');
  submit(mode, [first, second, third]);
  await vi.waitFor(() => expect(summary()).toContain('Uploaded 2 of 3. One file was not JPEG.'));
  expect(uploadedFiles()).toEqual([first, third]);
  expect(results().textContent).toContain('<img>.png — Not JPEG');
  expect(results().querySelector('img')).toBeNull();
  expect(results().children).toHaveLength(3);
  expect(ctx.actions.showToast).not.toHaveBeenCalled();
  expect(retry().hidden).toBe(true);
  expect(ctx.actions.refreshTimeline).toHaveBeenCalledTimes(1);
  expect(dropzone.classList.contains('drag-over')).toBe(false);
});

it('skips non-image drops with a clear message and only uploads image files', async () => {
  bind(ctx);
  const dropzone = document.getElementById('timeline-upload-dropzone');
  const note = new File(['note'], 'care-note.txt', { type: 'text/plain' });
  const image = new File(['a'], 'keeper.jpg', { type: 'image/jpeg' });
  dropzone.dispatchEvent(dragEvent('drop', [note, image]));
  await vi.waitFor(() => expect(summary()).toContain('Uploaded 1 of 2.'));
  expect(uploadedFiles()).toEqual([image]);
  expect(results().textContent).toContain('care-note.txt — Not JPEG');
  fetch.mockClear();
  dropzone.dispatchEvent(dragEvent('drop', [note]));
  await vi.waitFor(() => expect(summary()).toContain('Uploaded 0 of 1.'));
  expect(uploadedFiles()).toHaveLength(0);
  expect(fetch).not.toHaveBeenCalledWith('/api/upload?terrarium=custom', expect.anything());
});

it.each(['picker', 'drop'])('retries only confirmed storage failures from %s, once, with original capture times', async mode => {
  bind(ctx); bind(ctx);
  const large = jpeg('large.jpg');
  Object.defineProperty(large, 'size', { value: 25 * 1024 * 1024 + 1 });
  const files = [jpeg('same.jpg'), large, jpeg('same.jpg', 1122334455667), jpeg('uncertain.jpg'), jpeg('bad.jpg'), jpeg('last.jpg')];
  Object.defineProperty(files[0], 'size', { value: 25 * 1024 * 1024 });
  fetch.mockResolvedValueOnce(response()).mockResolvedValueOnce(failed())
    .mockRejectedValueOnce(new Error('lost reply')).mockResolvedValueOnce(response(400, { code: 'INVALID_JPEG' }));
  submit(mode, files);
  await vi.waitFor(() => expect(summary()).toContain('Uploaded 2 of 6.'));
  expect(results().textContent).toContain('large.jpg — Too large');
  expect(results().textContent).toContain('same.jpg — Failed');
  expect(results().textContent).toContain('uncertain.jpg — Unconfirmed');
  expect(results().textContent).toContain('bad.jpg — Not JPEG');
  expect(retry().hidden).toBe(false);
  expect(retry().type).toBe('button');
  retry().focus(); retry().click(); retry().click();
  expect(blockingReasons()).toContain('upload-batch');
  await vi.waitFor(() => expect(summary()).toContain('Uploaded 3 of 6.'));
  expect(uploadedFiles()).toEqual([files[0], files[2], files[3], files[4], files[5], files[2]]);
  expect(fetch.mock.calls.map(([, options]) => options.body.get('lastModified'))).toEqual(uploadedFiles().map(file => String(file.lastModified)));
  expect(retry().hidden).toBe(true);
  expect(document.activeElement.id).toBe('timeline-upload-dropzone');
  expect(blockingReasons()).not.toContain('upload-batch');
});

it('explains unavailable hard links per file and never replays those files with unrelated retries', async () => {
  bind(ctx);
  fetch.mockResolvedValueOnce(response(500, { code: 'UPLOAD_HARD_LINK_UNAVAILABLE', retryable: false }))
    .mockResolvedValueOnce(failed()).mockResolvedValueOnce(response());
  const photos = [jpeg('blocked.jpg'), jpeg('temporary.jpg'), jpeg('good.jpg')];
  submit('picker', photos);
  await vi.waitFor(() => expect(summary()).toContain('Uploaded 1 of 3.'));
  expect(summary()).toMatch(/hard links.*Owner/i);
  expect(results().textContent).toContain('blocked.jpg — Storage needs hard links');
  retry().click();
  await vi.waitFor(() => expect(summary()).toContain('Uploaded 2 of 3.'));
  expect(uploadedFiles()).toEqual([...photos, photos[1]]);
  expect(retry().hidden).toBe(true);
  expect(summary()).toContain('hard links');
});

it('never retries an uncertain response, malformed receipt or stale batch', async () => {
  bind(ctx);
  fetch.mockResolvedValueOnce(response(500, { retryable: true })).mockResolvedValueOnce(response(200, {}))
    .mockResolvedValueOnce(failed()).mockResolvedValueOnce(response(413, { error: 'Quota exceeded' }));
  submit('picker', [jpeg('a.jpg'), jpeg('b.jpg'), jpeg('c.jpg'), jpeg('d.jpg')]);
  await vi.waitFor(() => expect(summary()).toContain('Uploaded 0 of 4.'));
  expect(results().textContent.match(/Unconfirmed/g)).toHaveLength(2);
  expect(results().textContent).toContain('d.jpg — Rejected');
  expect(retry().hidden).toBe(false);
  ctx.state.activeTerrarium = 'other';
  retry().click();
  expect(fetch).toHaveBeenCalledTimes(4);
  expect(retry().hidden).toBe(true);
  expect(summary()).toContain('custom');
});

it('skips an unscoped request and does not carry retry state into another batch', async () => {
  bind(ctx);
  ctx.state.activeTerrarium = '';
  submit('picker', [jpeg('no-scope.jpg')]);
  expect(results().textContent).toContain('no-scope.jpg — Not sent');
  expect(fetch).not.toHaveBeenCalled();
  ctx.state.activeTerrarium = 'custom';
  fetch.mockResolvedValueOnce(failed());
  submit('drop', [jpeg('previous.jpg')]);
  await vi.waitFor(() => expect(retry().hidden).toBe(false));
  fetch.mockResolvedValueOnce(response(413, { code: 'UPLOAD_TOO_LARGE' }));
  ctx.actions.refreshTimeline.mockRejectedValueOnce(new Error('Timeline unavailable'));
  submit('picker', [jpeg('oversized.jpg'), jpeg('saved.jpg')]);
  await vi.waitFor(() => expect(summary()).toContain('Uploaded 1 of 2. Too large: 1.'));
  expect(results().textContent).not.toContain('previous.jpg');
  expect(retry().hidden).toBe(true);
  expect(ctx.actions.showToast).toHaveBeenCalledWith(expect.stringContaining('Could not refresh Timeline'), 'error');
  expect(blockingReasons()).not.toContain('upload-batch');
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
  const uninstall = installUnloadGuard(window);
  expect(dropzone.textContent).toContain('JPEG up to 25 MiB');
  expect(document.getElementById(dropzone.getAttribute('aria-describedby')).textContent).toContain('JPEG up to 25 MiB');
  fetch.mockImplementation(() => new Promise(resolve => resolutions.push(resolve)));
  dropzone.dispatchEvent(dragEvent('drop', [new File(['a'], 'one.jpg', { type: 'image/jpeg' })]));
  await vi.waitFor(() => expect(dropzone.getAttribute('aria-busy')).toBe('true'));
  const status = document.getElementById('timeline-upload-status') || dropzone.parentElement.querySelector('.upload-dropzone-status');
  expect(status).not.toBeNull();
  expect(status.getAttribute('aria-live')).toBe('polite');
  expect(status.getAttribute('aria-atomic')).toBe('true');
  expect(status.classList.contains('visually-hidden')).toBe(false);
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false);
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
  resolutions.forEach(resolve => resolve(response()));
  await vi.waitFor(() => expect(dropzone.getAttribute('aria-busy')).toBe(null));
  expect(status.textContent).toContain('Uploaded 1 of 1.');
  expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true);
  uninstall();
  expect(dropzone.textContent).toContain('Tap to choose photos');
  await vi.waitFor(() => expect(ctx.actions.refreshTimeline).toHaveBeenCalled());
});
