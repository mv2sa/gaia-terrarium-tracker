import { afterEach, describe, expect, it, vi } from 'vitest';

async function loadApp(search = '') {
  vi.resetModules();
  document.body.innerHTML = `
    <input id="date-select">
    <form id="config-form"></form>
    <input id="file-input">
    <div id="timeline-upload-dropzone"></div>
    <button id="btn-analyze-latest"></button>
    <button id="btn-catch-up"></button>
    <input id="restore-archive-file" type="file">
    <select id="restore-mode"><option value="additive" selected>Additive</option></select>
    <button id="btn-restore-dry-run">Dry Run</button>
    <button id="btn-restore-apply">Apply Restore</button>
    <pre id="restore-preview-output"></pre>
    <div id="restore-audit-actions" hidden></div>
    <div id="lightbox"></div>
    <img id="lightbox-img">
    <div id="lightbox-caption"></div>
    <button id="close-lightbox"></button>
    <div id="report-content"></div>
    <div id="observations-list"></div>
    <div id="onboarding-checklist-card">
      <div class="onboarding-checklist-header"><div></div><span id="onboarding-checklist-summary"></span></div>
      <div id="onboarding-checklist-items"></div>
    </div>
    <div id="toast-container"></div>
    <button id="btn-generate-timelapse"></button>
    <div id="timelapse-player-card" hidden>
      <div class="timelapse-player-shell"><video id="timelapse-player"></video></div>
      <span id="timelapse-player-meta"></span>
    </div>
    <a id="link-watch-timelapse"></a>
    <a id="link-download-timelapse"></a>
  `;
  window.history.pushState({}, '', `/${search}`);
  const fetchMock = vi.fn(input => Promise.resolve({ ok: true, json: () => Promise.resolve({ input }) }));
  window.fetch = fetchMock;
  window.scrollTo = vi.fn();
  Object.defineProperty(window.HTMLMediaElement.prototype, 'load', { configurable: true, value: vi.fn() });
  global.Chart = function MockChart() {};
  global.Chart.register = vi.fn();
  global.TerrariumUI = {};
  window.TerrariumUI = global.TerrariumUI;

  await import('../../public/app.js');
  fetchMock.mockClear();
  return { fetchMock };
}

describe('terrarium-scoped window.fetch contract', () => {
  afterEach(() => {
    vi.resetModules();
    document.body.innerHTML = '';
    delete global.Chart;
    delete global.TerrariumUI;
  });

  it('injects the active terrarium into /api/sensors string URLs', async () => {
    const { fetchMock } = await loadApp('?terrarium=gaia');

    await window.fetch('/api/sensors/history?range=1d');

    expect(fetchMock).toHaveBeenLastCalledWith('/api/sensors/history?range=1d&terrarium=gaia', undefined);
  });

  it('does not scope demo API URLs', async () => {
    const { fetchMock } = await loadApp('?terrarium=gaia');

    await window.fetch('/api/demo');
    expect(fetchMock).toHaveBeenLastCalledWith('/api/demo', undefined);

    await window.fetch('/api/demo/observations?date=2026-07-09');
    expect(fetchMock).toHaveBeenLastCalledWith('/api/demo/observations?date=2026-07-09', undefined);
  });

  it('does not scope terrarium registry or backup API URLs', async () => {
    const { fetchMock } = await loadApp('?terrarium=gaia');

    await window.fetch('/api/terrariums');
    expect(fetchMock).toHaveBeenLastCalledWith('/api/terrariums', undefined);

    await window.fetch('/api/terrariums/gaia?include=details');
    expect(fetchMock).toHaveBeenLastCalledWith('/api/terrariums/gaia?include=details', undefined);

    await window.fetch('/api/backup/export/jobs', { method: 'POST' });
    expect(fetchMock).toHaveBeenLastCalledWith('/api/backup/export/jobs', { method: 'POST' });
  });

  it('passes already-scoped URLs through unchanged', async () => {
    const { fetchMock } = await loadApp('?terrarium=gaia');

    await window.fetch('/api/sensors/history?terrarium=explicit&range=1d');

    expect(fetchMock).toHaveBeenLastCalledWith('/api/sensors/history?terrarium=explicit&range=1d', undefined);
  });

  it('excludes only the exact fleet endpoint from both scoping layers, including cursor queries', async () => {
    const { fetchMock } = await loadApp('?terrarium=gaia');
    const { apiPathForTerrarium } = await import('../../public/app/features/terrarium-manager/index.js');
    for (const url of ['/api/overview', '/api/overview?limit=24&cursor=opaque']) {
      expect(apiPathForTerrarium(url, 'gaia')).toBe(url);
      await window.fetch(url);
      expect(fetchMock).toHaveBeenLastCalledWith(url, undefined);
    }
    await window.fetch('/api/overview-extra?limit=24');
    expect(fetchMock).toHaveBeenLastCalledWith('/api/overview-extra?limit=24&terrarium=gaia', undefined);
  });

  it('passes non-string and absolute URL inputs through unchanged', async () => {
    const { fetchMock } = await loadApp('?terrarium=gaia');
    const requestInput = typeof Request === 'function'
      ? new Request('https://example.test/api/sensors/history')
      : { url: '/api/sensors/history' };
    const init = { method: 'POST' };

    await window.fetch(requestInput, init);
    expect(fetchMock).toHaveBeenLastCalledWith(requestInput, init);

    await window.fetch('https://example.test/api/sensors/history');
    expect(fetchMock).toHaveBeenLastCalledWith('https://example.test/api/sensors/history', undefined);
  });

  it('leaves /api/* string URLs unchanged when no terrarium is active', async () => {
    const { fetchMock } = await loadApp();

    await window.fetch('/api/sensors/history?range=1d');

    expect(fetchMock).toHaveBeenLastCalledWith('/api/sensors/history?range=1d', undefined);
  });
});
