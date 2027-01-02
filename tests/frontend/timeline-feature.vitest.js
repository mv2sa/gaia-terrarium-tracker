import { afterEach, describe, expect, it, vi } from 'vitest';
import { bindTimeline, loadTimeline, setTimelineTypes, timelineItem } from '../../public/app/features/timeline/index.js';
import { invalidateEvidenceViews, retryDelay } from '../../public/app/features/evidence/paging.js';
import { factualTime, sourceLabel, timelineCaption } from '../../public/app/features/evidence/media.js';
import { cameraEvent, deferred, evidenceFixture, response, stamp, timelinePage } from './evidence-fixture.js';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('scoped timeline', () => {
  it.each(['ready', 'note replaced', 'note failed', 'source missing', 'expired', 'cancelled', 'scope changed', 'unexpected status'])(
    'keeps a verified preparation retry on the original page and caretaker note: %s', async fault => {
      vi.useFakeTimers();
      const ctx = evidenceFixture();
      const gate = deferred();
      fetch.mockReturnValueOnce(gate.promise);
      ctx.deps.fetch.mockResolvedValueOnce(response({ code: 'TIMELINE_PREPARING' }, 202))
        .mockResolvedValueOnce(response(timelinePage([], fault === 'source missing' ? { sources: {} } : {}), fault === 'unexpected status' ? 201 : 200));
      const done = vi.fn();
      const result = loadTimeline(ctx, { verifyRestore: true, refresh: true }).then(value => { done(value); return value; });
      await vi.advanceTimersByTimeAsync(10);
      const generation = ctx.state.timelineView.generation;
      if (fault === 'scope changed') ctx.state.selectedDate = '2026-07-12';
      if (fault === 'cancelled') invalidateEvidenceViews(ctx);
      if (fault === 'note replaced') ctx.state.caretakerNoteGeneration++;
      await vi.advanceTimersByTimeAsync(fault === 'expired' ? 30000 : 1000);
      const retry = !['scope changed', 'cancelled'].includes(fault);
      expect(ctx.deps.fetch).toHaveBeenCalledTimes(retry ? 2 : 1);
      expect(ctx.deps.fetch.mock.calls.at(-1)[0].includes('refresh=true')).toBe(!retry);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(done).toHaveBeenCalledTimes(Number(['expired', 'cancelled', 'scope changed', 'unexpected status'].includes(fault)));
      gate.resolve(response({ note: '' }, fault === 'note failed' ? 503 : 200));
      expect(await result).toBe(fault === 'ready');
      expect(ctx.state.timelineView.generation === generation).toBe(!['expired', 'cancelled'].includes(fault));
    });
  it.each([{ terrarium: 'other' }, { date: '2026-07-11' }, { epoch: 2 }])('a superseded refresh changes nothing for %j', async changed => {
    const ctx = evidenceFixture();
    const root = document.getElementById('timeline-list');
    root.textContent = 'Visible records';
    const before = ctx.state.timelineView;
    await loadTimeline(ctx, { refresh: true, expectedScope: { terrarium: 'arbitrary-a', date: '2026-07-10', epoch: 0, ...changed } });
    expect(ctx.deps.fetch).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(root.textContent).toBe('Visible records');
    expect(ctx.state.timelineView).toBe(before);
  });

  it.each(['same', 'scope retired', 'new selection'])('keeps the originating scope through a preparation retry: %s', async change => {
    vi.useFakeTimers();
    const ctx = evidenceFixture();
    const expectedScope = { terrarium: ctx.state.activeTerrarium, date: ctx.state.selectedDate, epoch: ctx.state.evidenceEpoch || 0 };
    ctx.deps.fetch.mockResolvedValueOnce(response({ code: 'TIMELINE_PREPARING' }, 202)).mockResolvedValueOnce(response(timelinePage()));
    await loadTimeline(ctx, { refresh: true, expectedScope, editor: false });
    if (change === 'scope retired') expectedScope.epoch++;
    if (change === 'new selection') ctx.state.selectedDate = '2026-07-11';
    await vi.advanceTimersByTimeAsync(1000);
    expect(ctx.deps.fetch).toHaveBeenCalledTimes(change === 'same' ? 2 : 1);
    expect(globalThis.fetch).not.toHaveBeenCalled();
    invalidateEvidenceViews(ctx);
  });

  it('prepares quietly with the chart spinner and no Pause or Retry controls, then settles', async () => {
    vi.useFakeTimers();
    const ctx = evidenceFixture();
    bindTimeline(ctx);
    bindTimeline(ctx);
    ctx.deps.fetch.mockResolvedValueOnce(response({ code: 'TIMELINE_PREPARING' }, 202))
      .mockResolvedValueOnce(response(timelinePage([{ id: 'resumed-note', type: 'note', date: '2026-07-10', note: 'Ready after manual refresh', revision: { current: true } }])));
    await loadTimeline(ctx);
    expect(document.querySelector('[data-timeline-stop]')).toBeNull();
    expect(document.querySelector('[data-timeline-refresh]').hidden).toBe(true);
    expect(document.querySelector('#timeline-list .chart-state-spinner')).not.toBeNull();
    await vi.advanceTimersByTimeAsync(1000);
    expect(ctx.deps.fetch).toHaveBeenCalledTimes(2);
    expect(new URL(ctx.deps.fetch.mock.calls[1][0], 'http://localhost').searchParams.has('refresh')).toBe(false);
    expect(document.querySelector('[data-event-id="resumed-note"]').textContent).toContain('Ready after manual refresh');
    expect(document.querySelector('.evidence-revision')).toBeNull();
  });

  it('keeps a partial zero-result response distinct from an empty selected source and rejects wrong-scope data', async () => {
    const ctx = evidenceFixture();
    ctx.deps.fetch.mockResolvedValueOnce(response(timelinePage([], { sources: { camera: { status: 'unavailable' }, upload: { status: 'available' }, note: { status: 'available' } } })))
      .mockResolvedValueOnce(response(timelinePage([], { sources: { note: { status: 'empty' } } })))
      .mockResolvedValueOnce(response(timelinePage([cameraEvent('foreign')], { terrarium_id: 'other-enclosure' })));
    await loadTimeline(ctx);
    expect(document.querySelector('#timeline-list .error-state').textContent).toContain('Some sources could not be read');
    expect(document.querySelector('#timeline-list .empty-state')).toBeNull();
    setTimelineTypes(ctx, ['note']);
    await loadTimeline(ctx);
    expect(document.querySelector('#timeline-list .empty-state').textContent).toContain('No entries for these sources');
    expect(document.getElementById('timeline-sources')).toBeNull();
    expect(document.getElementById('timeline-status').className).toBe('visually-hidden');
    expect(document.getElementById('timeline-status').textContent).not.toContain('incomplete');
    await loadTimeline(ctx);
    expect(document.getElementById('timeline-status').textContent).toContain('did not match this enclosure');
    expect(document.querySelector('[data-event-id="foreign"]')).toBeNull();
    expect(ctx.state.timelineTypes).toEqual(['note']);
  });

  it('retains loaded records and transfers focus to refresh when Load more encounters an expired cursor', async () => {
    const ctx = evidenceFixture();
    bindTimeline(ctx);
    ctx.deps.fetch.mockResolvedValueOnce(response(timelinePage([cameraEvent('retained')], { next_cursor: 'expired' })))
      .mockResolvedValueOnce(response({}, 409));
    await loadTimeline(ctx);
    const entry = document.querySelector('.timeline-entry');
    const more = document.querySelector('[data-timeline-more]');
    more.focus(); more.click();
    await vi.waitFor(() => expect(document.getElementById('timeline-status').textContent).toContain('expired'));
    expect(document.querySelector('.timeline-entry')).toBe(entry);
    expect(ctx.state.timelineView.cursor).toBeNull();
    expect(more.hidden).toBe(true);
    expect(document.activeElement).toBe(document.querySelector('[data-timeline-refresh]'));
    await loadTimeline(ctx, { append: true });
    expect(ctx.deps.fetch).toHaveBeenCalledTimes(2);
  });

  it('retains undated upload storage provenance without creating note text or unsupported events', () => {
    const ctx = evidenceFixture();
    const upload = { ...cameraEvent('undated'), type: 'upload', date: null, time: { at: null }, storage_time: { at: stamp, basis: 'filesystem_mtime' }, media: null };
    document.getElementById('timeline-list').innerHTML = timelineItem(upload, 'UTC') + timelineItem({ id: 'invalid-note', type: 'note', date: '2026-07-10', note: { text: 'Not a valid string' } }, 'UTC');
    expect(document.getElementById('timeline-list').textContent).not.toContain('storage metadata');
    expect(document.getElementById('timeline-list').textContent).toContain('Capture time unavailable');
    expect(document.getElementById('timeline-list').textContent).toContain('Undated uploads');
    expect(document.getElementById('timeline-list').textContent).toContain('Photo unavailable');
    expect(document.querySelector('img')).toBeNull();
    expect(document.querySelector('.raw-note-text').textContent).toBe('');
    expect(timelineItem({ id: 'unsupported', type: 'analysis' }, 'UTC')).toBe('');
    expect(ctx.state.currentCaretakerNote).toBeNull();
  });

  it('requests one selected local day and independent sources, preserving every note revision', async () => {
    const ctx = evidenceFixture();
    ctx.deps.fetch.mockResolvedValue(response(timelinePage([
      cameraEvent(),
      { id: 'note-old', type: 'note', date: '2026-07-10', time: { at: stamp, basis: 'recorded_at' }, note: '<b>First note</b>', revision: { current: false } },
      { id: 'note-new', type: 'note', date: '2026-07-10', note: 'Latest note', revision: { current: true } }
    ])));
    await loadTimeline(ctx);
    const url = new URL(ctx.deps.fetch.mock.calls[0][0], 'http://localhost');
    expect(Object.fromEntries(url.searchParams)).toEqual({ terrarium: 'arbitrary-a', start: '2026-07-10', end: '2026-07-10', types: 'camera,upload,note', undated: 'true', limit: '50' });
    expect(document.querySelectorAll('.timeline-entry')).toHaveLength(3);
    expect(document.querySelector('.timeline-note b')).toBeNull();
    expect(document.body.textContent).toContain('<b>First note</b>');
    expect(document.body.textContent).toContain('Earlier revision');
    expect(document.body.textContent).toContain('Latest note');
    expect(document.body.textContent).toContain('File modified ·');
    expect(document.body.textContent).not.toContain('not capture time');
  });

  it('keeps undated uploads visible and does not invent capture time', () => {
    const item = { ...cameraEvent('upload-old'), type: 'upload', date: null };
    const html = timelineItem(item, 'UTC');
    expect(html).toContain('Undated uploads');
    expect(html).toContain('File modified ·');
    expect(html).not.toContain('Captured ');
  });

  it('preserves unresolved filename-local clocks and historical photo timestamp provenance', () => {
    const camera = { ...cameraEvent(), time: { at: null, basis: 'filename', precision: 'local_clock', localTime: '01:30:00', timezone: 'America/New_York' } };
    expect(timelineItem(camera, 'America/New_York')).toContain('2026-07-10T01:30:00');
    expect(timelineItem(camera, 'America/New_York')).toContain('UTC offset not recorded');
    const upload = { ...cameraEvent(), type: 'upload', time: { at: stamp, basis: 'historical_image_time', precision: 'instant' } };
    expect(timelineItem(upload, 'UTC')).toContain('Captured');
    expect(timelineItem(upload, 'UTC')).not.toContain('Capture time unavailable');
  });

  it.each([stamp, '2026-07-10T12:00:00'])('shortens filesystem provenance without changing its timestamp or basis: %s', at => {
    const item = { ...cameraEvent(), time: { at, basis: 'filesystem_mtime', precision: 'second' } };
    const original = JSON.stringify(item);
    const caption = timelineCaption(item, 'UTC');
    document.body.innerHTML = caption.html;
    expect(sourceLabel('filesystem_mtime')).toBe('File modified');
    expect(document.querySelector('time').getAttribute('datetime')).toBe(at);
    expect(document.body.textContent).toContain('File modified ·');
    expect(caption.accessible).toContain('File modified ·');
    expect(caption.accessible).not.toMatch(/not capture time|Captured/);
    expect(factualTime(at, 'filesystem_mtime', 'UTC')).toMatch(/^File modified ·/);
    expect(factualTime(at, 'checked', 'UTC')).toMatch(/^Checked ·/);
    expect(factualTime(at, 'source_payload', 'UTC')).toMatch(/^Source report time ·/);
    if (!at.endsWith('Z')) expect(document.body.textContent).toContain('Timezone not recorded');
    expect(JSON.stringify(item)).toBe(original);
  });

  it('requests a one-shot refresh but omits refresh from preparation polls', async () => {
    vi.useFakeTimers();
    const ctx = evidenceFixture();
    ctx.deps.fetch.mockResolvedValueOnce(response({ code: 'TIMELINE_PREPARING' }, 202))
      .mockResolvedValueOnce(response(timelinePage()));
    await loadTimeline(ctx, { refresh: true });
    await vi.advanceTimersByTimeAsync(1000);
    expect(new URL(ctx.deps.fetch.mock.calls[0][0], 'http://localhost').searchParams.get('refresh')).toBe('true');
    expect(new URL(ctx.deps.fetch.mock.calls[1][0], 'http://localhost').searchParams.has('refresh')).toBe(false);
  });

  it('uses native independent toggle buttons; zero filters explains choose-source without an API request', async () => {
    const ctx = evidenceFixture();
    bindTimeline(ctx);
    ctx.deps.fetch.mockResolvedValue(response(timelinePage()));
    const camera = document.querySelector('[data-timeline-type="camera"]');
    camera.click();
    await vi.waitFor(() => expect(ctx.deps.fetch).toHaveBeenCalledOnce());
    expect(ctx.state.timelineTypes).toEqual(['upload', 'note']);
    expect(document.querySelector('[data-timeline-type="upload"]').getAttribute('aria-pressed')).toBe('true');
    setTimelineTypes(ctx, []);
    ctx.deps.fetch.mockClear();
    await loadTimeline(ctx);
    expect(ctx.deps.fetch).not.toHaveBeenCalled();
    expect(document.getElementById('timeline-status').textContent).toContain('Choose at least one source');
    expect(document.querySelector('.empty-state').textContent).toContain('Choose a source');
  });

  it('Notes source toggles do not restart caretaker reads or expose their loading panel', async () => {
    const ctx = evidenceFixture();
    bindTimeline(ctx);
    ctx.deps.fetch.mockResolvedValue(response(timelinePage()));
    await loadTimeline(ctx);
    const calls = globalThis.fetch.mock.calls.length;
    const generation = ctx.state.caretakerNoteGeneration;
    for (let index = 0; index < 6; index++) document.querySelector('[data-timeline-type="note"]').click();
    await vi.waitFor(() => expect(ctx.state.timelineView.busy).toBe(false));
    expect(globalThis.fetch.mock.calls.length).toBe(calls);
    expect(ctx.state.caretakerNoteGeneration).toBe(generation);
    expect(document.querySelector('#caretaker-modal:not([hidden])')).toBeNull();
  });

  it('loads cursor pages without rebuilding prior entries or fetching the upload archive', async () => {
    const ctx = evidenceFixture();
    ctx.deps.fetch.mockResolvedValueOnce(response(timelinePage([cameraEvent('one')], { next_cursor: 'next+/=' })))
      .mockResolvedValueOnce(response(timelinePage([cameraEvent('two')])));
    await loadTimeline(ctx);
    const first = document.querySelector('.timeline-entry');
    const more = document.querySelector('[data-timeline-more]');
    more.focus();
    await loadTimeline(ctx, { append: true });
    expect(document.querySelector('.timeline-entry')).toBe(first);
    expect(document.querySelectorAll('.timeline-entry')).toHaveLength(2);
    expect(document.activeElement).toBe(more);
    expect(new URL(ctx.deps.fetch.mock.calls[1][0], 'http://localhost').searchParams.get('cursor')).toBe('next+/=');
    expect(ctx.deps.fetch.mock.calls.every(([url]) => url.startsWith('/api/timeline?'))).toBe(true);
  });

  it('bounds preparing retries, honors Retry-After and retains manual controls', async () => {
    vi.useFakeTimers();
    const ctx = evidenceFixture();
    bindTimeline(ctx);
    ctx.deps.fetch.mockResolvedValue(response({ code: 'TIMELINE_PREPARING' }, 202));
    await loadTimeline(ctx);
    expect(document.getElementById('timeline-status').textContent).toContain('Loading timeline');
    await vi.advanceTimersByTimeAsync(16000);
    expect(ctx.deps.fetch).toHaveBeenCalledTimes(16);
    expect(document.getElementById('timeline-status').textContent).toContain('could not finish loading');
    await vi.advanceTimersByTimeAsync(60000);
    expect(ctx.deps.fetch).toHaveBeenCalledTimes(16);
    expect(document.querySelector('[data-timeline-refresh]').hidden).toBe(false);
    expect(retryDelay(response({}, 202, '0'))).toBe(1000);
    expect(retryDelay(response({}, 202, '9999'))).toBe(10000);
  });

  it('stops slow preparation at the wall-clock bound without resetting the query or refreshing again', async () => {
    vi.useFakeTimers();
    const ctx = evidenceFixture();
    ctx.deps.fetch.mockResolvedValue(response({ code: 'TIMELINE_PREPARING' }, 202, '10'));
    await loadTimeline(ctx, { refresh: true });
    await vi.advanceTimersByTimeAsync(30000);
    expect(ctx.deps.fetch).toHaveBeenCalledTimes(3);
    expect(document.getElementById('timeline-status').textContent).toContain('could not finish loading');
    expect(document.querySelector('[data-timeline-refresh]').hidden).toBe(false);
    expect(document.querySelector('#timeline-list .chart-state-spinner')).toBeNull();
    await vi.advanceTimersByTimeAsync(60000);
    expect(ctx.deps.fetch).toHaveBeenCalledTimes(3);
    expect(ctx.deps.fetch.mock.calls.filter(([url]) => new URL(url, 'http://localhost').searchParams.has('refresh'))).toHaveLength(1);
  });

  it('cancels preparing timers on context changes and ignores late A-B-A responses', async () => {
    vi.useFakeTimers();
    const ctx = evidenceFixture();
    ctx.deps.fetch.mockResolvedValueOnce(response({ code: 'TIMELINE_PREPARING' }, 202));
    await loadTimeline(ctx);
    invalidateEvidenceViews(ctx);
    await vi.advanceTimersByTimeAsync(10000);
    expect(ctx.deps.fetch).toHaveBeenCalledOnce();
    const old = deferred();
    ctx.deps.fetch.mockReturnValueOnce(old.promise);
    const pending = loadTimeline(ctx);
    invalidateEvidenceViews(ctx);
    ctx.state.activeTerrarium = 'b';
    invalidateEvidenceViews(ctx);
    ctx.state.activeTerrarium = 'arbitrary-a';
    ctx.deps.fetch.mockResolvedValueOnce(response(timelinePage([cameraEvent('current')])));
    await loadTimeline(ctx);
    old.resolve(response(timelinePage([cameraEvent('stale')])));
    await pending;
    expect(document.querySelector('[data-event-id="stale"]')).toBeNull();
    expect(document.querySelector('[data-event-id="current"]')).not.toBeNull();
  });

  it('shows expiry, partial and unavailable states independently of the note editor', async () => {
    const ctx = evidenceFixture();
    ctx.deps.fetch.mockResolvedValueOnce(response(timelinePage([cameraEvent()], { next_cursor: 'next', sources: { camera: { status: 'ok' }, upload: { status: 'unavailable' }, note: { status: 'ok' } } })))
      .mockResolvedValueOnce(response({}, 409));
    await loadTimeline(ctx);
    expect(document.body.textContent).toContain('Uploads could not be fully loaded');
    expect(document.querySelector('.timeline-entry')).not.toBeNull();
    await loadTimeline(ctx, { append: true });
    expect(document.getElementById('timeline-status').textContent).toContain('expired');
    expect(ctx.state.timelineView.cursor).toBeNull();
    ctx.deps.fetch.mockResolvedValueOnce(response({ sources: { camera: { status: 'unavailable' } } }, 503));
    await loadTimeline(ctx);
    expect(document.getElementById('timeline-status').textContent).toContain('could not be loaded');
    expect(document.getElementById('timeline-sources')).toBeNull();
    expect(document.getElementById('btn-save-note').disabled).toBe(false);
  });

  it('never replaces a failed thumbnail with its original; explicit original action uses the shared lightbox', async () => {
    const ctx = evidenceFixture();
    bindTimeline(ctx);
    ctx.deps.fetch.mockResolvedValue(response(timelinePage([cameraEvent()])));
    await loadTimeline(ctx);
    const img = document.querySelector('#timeline-list img');
    img.dispatchEvent(new Event('error'));
    expect(img.getAttribute('src')).toBe('/thumb/camera-1');
    expect(img.hidden).toBe(true);
    document.querySelector('#timeline-list [data-evidence-original]').click();
    expect(ctx.actions.openImageLightbox).toHaveBeenCalledWith('/original/camera-1', expect.stringContaining('File modified ·'));
    expect(ctx.actions.openImageLightbox.mock.calls[0][1]).not.toMatch(/not capture time|Captured/);
  });
});
