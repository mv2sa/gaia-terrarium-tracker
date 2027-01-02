import { beforeEach, expect, it, vi } from 'vitest';
import { init, bind, buildObsCard, fetchData, renderObservations } from '../../public/app/features/observations/index.js';
import { renderEmptyState, renderErrorState } from '../../public/components.js';
let ctx;
beforeEach(() => {
  document.body.innerHTML = '<div data-caretaker-note-status hidden></div><div id="observations-list"></div><textarea id="txt-caretaker-note"></textarea><button id="btn-save-note"></button>';
  ctx = { state: { currentObservations: [] }, actions: { openImageLightbox: vi.fn() }, deps: {
    document, renderEmptyState, renderErrorState, pathRelativeTimelapse: value => value,
    captureRequestContext: () => ({ terrarium: 'custom', date: '2026-09-06' }), requestContextIsCurrent: vi.fn(() => true),
    apiPathForTerrarium: (url, id) => `${url}${url.includes('?') ? '&' : '?'}terrarium=${id}`
  } };
  vi.stubGlobal('fetch', vi.fn());
});
it('renders only neutral camera identity or manual text, never stale inference', () => {
  const html = buildObsCard(ctx, { type: 'caretaker_note', image_time: '2026-09-06T12:00:00Z', image_url: '/api/images/frame?terrarium=custom', narrative: 'retired inference', resident_sighted: true, note: '<script>note</script>' });
  expect(html).toContain('Camera frame');
  expect(html).toContain('&lt;script&gt;note');
  expect(html).not.toContain('retired inference');
  expect(html).not.toContain('Sighted');
});
it('preserves missing timestamps visibly and rejects external image URLs', () => {
  expect(buildObsCard(ctx, { note: 'Manual note' })).toContain('Needs timestamp review');
  expect(buildObsCard(ctx, { image_url: '//external.example/photo' })).not.toContain('<img');
});
it('loads scoped camera projections and notes with no report or analysis request', async () => {
  fetch.mockResolvedValueOnce({ ok: true, json: async () => [{ type: 'camera_frame', image_url: '/photo', image_time: '2026-09-06T12:00:00Z' }] });
  fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ note: 'Keeper note' }) });
  await fetchData(ctx);
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/observations?date=2026-09-06&terrarium=custom', '/api/caretaker-note?date=2026-09-06&terrarium=custom']);
  expect(document.querySelector('textarea').value).toBe('Keeper note');
  expect(ctx.state.hasExistingNote).toBe(true);
});
it('keeps loading, empty, error and retry states accessible', async () => {
  renderObservations(ctx);
  expect(document.body.textContent).toContain('No camera frames or notes');
  fetch.mockResolvedValue({ ok: false });
  const pending = fetchData(ctx);
  expect(document.querySelector('[role="status"]')).not.toBeNull();
  await pending;
  expect(document.body.textContent).toContain('History unavailable');
  bind(ctx);
  document.querySelector('[data-camera-retry]').click();
  await vi.waitFor(() => expect(fetch.mock.calls.filter(([url]) => url.startsWith('/api/observations'))).toHaveLength(2));
});
it('ignores stale history and opens originals with keyboard-compatible buttons', async () => {
  ctx.deps.requestContextIsCurrent.mockReturnValue(false);
  fetch.mockResolvedValue({ ok: true, json: async () => [{ note: 'stale' }] });
  await fetchData(ctx);
  expect(ctx.state.currentObservations).toEqual([]);
  ctx.state.currentObservations = [{ image_url: '/photo', image_time: '2026-09-06T12:00:00Z' }];
  renderObservations(ctx);
  bind(ctx);
  document.querySelector('button').click();
  expect(ctx.actions.openImageLightbox).toHaveBeenCalledWith('/photo', expect.any(String));
  ctx.state.photoAccessEpoch = 1;
  document.querySelector('[data-camera-url]').click();
  expect(ctx.actions.openImageLightbox).toHaveBeenCalledOnce();
  renderObservations(ctx);
  expect(document.querySelector('[data-camera-url]')).toBeNull();
});
it('handles malformed responses, failed note reads and absent markup without a retired fallback', async () => {
  expect(init(ctx)).toBe(ctx);
  fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ invalid: true }) });
  await fetchData(ctx);
  expect(document.body.textContent).toContain('Unexpected camera history response');
  fetch.mockResolvedValueOnce({ ok: true, json: async () => [] }).mockResolvedValueOnce({ ok: false });
  await fetchData(ctx);
  expect(document.body.textContent).toContain('caretaker note could not be loaded');
  fetch.mockRejectedValueOnce(new Error('Network unavailable'));
  await fetchData(ctx);
  expect(document.body.textContent).toContain('Network unavailable');
  bind(ctx); bind(ctx);
  document.getElementById('observations-list').click();
  document.body.replaceChildren();
  bind(ctx); renderObservations(ctx); await fetchData(ctx);
});
it('groups all camera timestamps and manual notes in readable chronological buckets', () => {
  ctx.state.currentObservations = [
    { type: 'camera_frame', image_url: '/late.jpg', image_time: '2026-09-06T20:00:00' },
    { type: 'camera_frame', image_url: '/early.jpg', image_time: '2026-09-06T08:00:00' },
    { type: 'caretaker_note', timestamp: '2026-09-06T09:00:00', note: 'Keeper note' },
    { type: 'caretaker_note', note: 'Timestamp missing' }
  ];
  renderObservations(ctx);
  expect([...document.querySelectorAll('summary')].map(el => el.textContent)).toEqual(['Morning · 2', 'Evening · 1', 'Needs timestamp review · 1']);
  expect(document.querySelectorAll('.text-only-card')).toHaveLength(2);
  expect(document.body.textContent).toContain('Keeper note');
});
it('keeps successful frames and the draft when note reading fails, then retries only the scoped note', async () => {
  bind(ctx);
  const input = document.getElementById('txt-caretaker-note');
  input.dataset.noteScope = 'custom:2026-09-06:enclosure';
  input.value = 'Unsaved keeper draft'; input.dispatchEvent(new Event('input'));
  ctx.state.currentCaretakerNote = { note: 'Previously loaded note' };
  ctx.state.hasExistingNote = true;
  fetch.mockResolvedValueOnce({ ok: true, json: async () => [{ type: 'camera_frame', image_url: '/camera.jpg' }] }).mockResolvedValueOnce({ ok: false });
  await fetchData(ctx);
  const image = document.querySelector('#observations-list img');
  expect(image.getAttribute('src')).toBe('/camera.jpg');
  expect(document.querySelector('[data-caretaker-note-status]').textContent).toContain('could not be loaded');
  expect(document.getElementById('observations-list').textContent).not.toContain('History unavailable');
  expect(input.value).toBe('Unsaved keeper draft');
  expect(ctx.state.currentCaretakerNote).toEqual({ note: 'Previously loaded note' });
  expect(ctx.state.hasExistingNote).toBe(true);
  expect(document.getElementById('btn-save-note').disabled).toBe(true);
  fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ note: 'Saved server note' }) });
  document.querySelector('[data-note-retry]').click();
  await vi.waitFor(() => expect(ctx.state.caretakerNoteReady).toBe(true));
  expect(fetch.mock.calls[2][0]).toBe('/api/caretaker-note?date=2026-09-06&terrarium=custom');
  expect(document.querySelector('#observations-list img')).toBe(image);
  expect(input.value).toBe('Unsaved keeper draft');
  expect(document.querySelector('[data-caretaker-note-status]').hidden).toBe(true);
});
