import { readFileSync } from 'node:fs';
import { vi } from 'vitest';
import { createInitialAppState } from '../../public/app/app-state.js';
import { init as initRequestContext, captureRequestContext, requestContextIsCurrent } from '../../public/app/features/core/request-context.js';

export const stamp = '2026-07-10T12:00:00Z';
export const response = (data, status = 200, retry = '1') => ({ ok: status >= 200 && status < 300, status, json: async () => data, headers: { get: () => retry } });
export const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

export function evidenceFixture() {
  document.body.innerHTML = readFileSync('public/html/06-tab-report.html', 'utf8') + readFileSync('public/html/07-tab-observations-uploads.html', 'utf8');
  const ctx = {
    state: { ...createInitialAppState(), activeTerrarium: 'arbitrary-a', selectedDate: '2026-07-10' },
    deps: {
      document, fetch: vi.fn(), convertTempC: value => value, temperatureUnitLabel: () => '°C',
      getTerrariumName: () => 'Arbitrary enclosure', captureRequestContext, requestContextIsCurrent,
      apiPathForTerrarium: (url, id) => `${url}&terrarium=${id}`,
      renderEmptyState: ({ title, message }) => `<div class="empty-state"><h3>${title}</h3><p>${message}</p></div>`,
      renderErrorState: ({ title, message }) => `<div class="error-state"><h3>${title}</h3><p>${message}</p></div>`,
      switchActiveTerrarium: vi.fn(async () => true), switchTab: vi.fn(), syncStateToUrl: vi.fn()
    },
    actions: { openImageLightbox: vi.fn(), showToast: vi.fn() }
  };
  vi.stubGlobal('fetch', vi.fn(async () => response({ note: '' })));
  initRequestContext(ctx);
  return ctx;
}

export function enclosure(id = 'arbitrary-a') {
  return {
    terrarium: { id, name: `Enclosure ${id}`, icon: '🌱', theme: 'savannah' },
    sensors: { status: 'ok', source: 'pi', checked_at: stamp, probes: [
      { series_id: 's1', label: 'Upper ledge', purpose: 'Canopy', temperature_c: 28.2, humidity_pct: 67, observed_at: stamp, timestamp_basis: 'source_payload', freshness: 'fresh' },
      { series_id: 's2', label: 'Lower ledge', temperature_c: 21.1, humidity_pct: 79, observed_at: stamp, timestamp_basis: 'source_payload', freshness: 'stale' }
    ] },
    targets: { status: 'ok', source: 'saved_baseline', values: { temperature_day: { min: 22, max: 28 }, humidity_night: { min: 60, max: 80 } } },
    camera: { status: 'ok', checked_at: stamp, source_time: stamp, timestamp_basis: 'filesystem_mtime', freshness: 'unknown', media: { id: 'm1', thumbnail_url: '/api/media/thumb/m1', original_url: '/api/media/original/m1' } }
  };
}

export function timelinePage(items = [], extra = {}) {
  return { terrarium_id: 'arbitrary-a', timezone: 'UTC', window: { start_date: '2026-07-10', end_date: '2026-07-10' }, snapshot_at: stamp, sources: { camera: { status: 'ok' }, upload: { status: 'ok' }, note: { status: 'ok' } }, items, next_cursor: null, ...extra };
}

export function cameraEvent(id = 'camera-1') {
  return { id, type: 'camera', date: '2026-07-10', time: { at: stamp, basis: 'filesystem_mtime', precision: 'second' }, media: { id, thumbnail_url: `/thumb/${id}`, original_url: `/original/${id}` } };
}
