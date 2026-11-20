import { vi } from 'vitest';
import { readFileSync } from 'node:fs';

export let lastLoadedFetchMock;

export async function loadApp(search = '', { experimental, generated = false } = {}) {
  vi.resetModules();
  if (generated) {
    const source = readFileSync('public/index.html', 'utf8');
    const body = source.match(/<body[^>]*>([\s\S]*)<\/body>/i)?.[1] || '';
    const template = document.createElement('template');
    template.innerHTML = body;
    template.content.querySelectorAll('script').forEach(script => script.remove());
    document.body.replaceChildren(...template.content.childNodes);
  } else document.body.innerHTML = `
    <input id="date-select"><form id="config-form"></form>
    <input id="file-input"><div id="timeline-upload-dropzone"></div>
    <input id="restore-archive-file" type="file">
    <select id="restore-mode"><option value="additive" selected>Additive</option></select>
    <button id="btn-restore-dry-run">Dry Run</button><button id="btn-restore-apply">Apply Restore</button>
    <pre id="restore-preview-output"></pre><div id="restore-audit-actions" hidden></div>
    <div id="lightbox"></div><img id="lightbox-img"><div id="lightbox-caption"></div><button id="close-lightbox"></button>
    <div id="observations-list"></div>
    <div id="onboarding-checklist-card"><div class="onboarding-checklist-header"><div></div><span id="onboarding-checklist-summary"></span></div><div id="onboarding-checklist-items"></div></div>
    <div id="toast-container"></div><button id="btn-generate-timelapse"></button>
    <div id="timelapse-player-card" hidden><div class="timelapse-player-shell"><video id="timelapse-player"></video></div><span id="timelapse-player-meta"></span></div>
    <a id="link-watch-timelapse"></a><a id="link-download-timelapse"></a>`;
  window.history.pushState({}, '', `/${search}`);
  const fetchMock = vi.fn(input => Promise.resolve({ ok: true, json: () => Promise.resolve({ input }) }));
  window.fetch = fetchMock;
  window.scrollTo = vi.fn();
  Object.defineProperty(window.HTMLMediaElement.prototype, 'load', { configurable: true, value: vi.fn() });
  global.Chart = function MockChart() {};
  global.Chart.register = vi.fn();
  global.TerrariumUI = {};
  const app = await import('../../../public/app.js');
  // App-level fixtures that exercise gated Backup & Restore or Keeper AI surfaces must opt in
  // explicitly. The default helper mirrors production's unknown/off state and must not silently
  // reveal experimental controls or authorize their requests.
  if (experimental) {
    const { appState } = await import('../../../public/app/app-state.js');
    appState.auth = { role: 'owner' };
    appState.experimentalFeatures = { features: { [experimental]: true } };
  }
  lastLoadedFetchMock = fetchMock;
  return app;
}

export async function loadAppModules() {
  const modules = await Promise.all([
    import('../../../public/app/features/backup-restore/index.js'),
    import('../../../public/app/features/onboarding/index.js'),
    import('../../../public/app/features/residents/index.js'),
    import('../../../public/app/features/sensors/index.js'),
    import('../../../public/app/features/settings/index.js'),
    import('../../../public/app/features/terrarium-manager/index.js'),
    import('../../../public/app/features/core/timelapse-player.js')
  ]);
  return Object.assign({}, ...modules);
}
