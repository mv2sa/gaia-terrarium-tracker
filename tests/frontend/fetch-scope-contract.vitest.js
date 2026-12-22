import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';

function reportsMarkup() {
  const template = document.createElement('template');
  template.innerHTML = readFileSync('public/html/06-tab-report.html', 'utf8');
  return template.content.querySelector('#tab-reports').outerHTML;
}

async function bindReportsFixture(ctx, fetchMock, signal) {
  const originalFetch = fetchMock.getMockImplementation();
  fetchMock.mockImplementation((url, options) => {
    const parsed = typeof url === 'string' ? new URL(url, location.origin) : null;
    if (parsed?.pathname !== '/api/reports/latest') return originalFetch(url, options);
    return Promise.resolve({ ok: true, json: async () => ({ contract_version: 'keeper-report-latest-v1',
      scope: { id: parsed.searchParams.get('terrarium'), kind: 'enclosure' }, status: 'absent', saved_at: null, report: null }) });
  });
  const { bindReports } = await import('../../public/app/features/reports/index.js');
  bindReports(ctx, ctx.deps, { signal });
}

async function loadApp(search = '', shellMarkup = '') {
  vi.resetModules();
  document.body.innerHTML = `
    ${shellMarkup}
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

  it('uses the camera path as the target even while another demo-prefixed enclosure is selected', async () => {
    const { fetchMock } = await loadApp('?terrarium=demo-garden');
    for (const url of ['/api/cameras/demo-garden/config', '/api/cameras/other/live?frame=1', '/api/cameras/other/test']) {
      await window.fetch(url);
      expect(fetchMock).toHaveBeenLastCalledWith(url, undefined);
    }
    await window.fetch('/api/sensors/history');
    expect(fetchMock).toHaveBeenLastCalledWith('/api/sensors/history?terrarium=demo-garden', undefined);
  });

  it('keeps account, reauthentication and passkey requests independent of the active enclosure', async () => {
    const { fetchMock } = await loadApp('?terrarium=demo-garden');
    for (const url of ['/api/auth/accounts', '/api/auth/accounts/person/reenable', '/api/auth/reauth/password',
      '/api/auth/owner-operations/op/retry', '/api/auth-v2/passkey/capability', '/api/auth-v2/passkey/registration/options']) {
      await window.fetch(url);
      expect(fetchMock).toHaveBeenLastCalledWith(url, undefined);
    }
  });

  it('keeps every shared incident operation installation-wide with a selected enclosure', async () => {
    const { fetchMock } = await loadApp('?terrarium=gaia');
    for (const [suffix, method] of [
      ['', 'GET'],
      ['/monitoring', 'POST'],
      ['/review', 'POST'],
      ['/mute', 'POST'],
      ['/unmute', 'POST'],
      ['/push', 'GET'],
      ['/push/intent', 'POST'],
      ['/push/subscribe?writeProtocol=1', 'POST'],
      ['/push/unsubscribe?writeProtocol=1', 'POST'],
      ['/push/subscriptions?writeProtocol=1', 'DELETE'],
      ['/push/subscribe', 'POST'],
      ['/push/unsubscribe', 'POST'],
      ['/push/subscriptions', 'DELETE']
    ]) {
      const url = '/api/buzz' + suffix;
      const options = { method };
      await window.fetch(url, options);
      expect(fetchMock).toHaveBeenLastCalledWith(url, options);
    }
  });

  it('keeps fleet review queue reads and review posts installation-wide with a selected enclosure', async () => {
    const { fetchMock } = await loadApp('?terrarium=gaia');
    await window.fetch('/api/fleet-review');
    expect(fetchMock).toHaveBeenLastCalledWith('/api/fleet-review', undefined);

    const options = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' };
    await window.fetch('/api/fleet-review/review', options);
    expect(fetchMock).toHaveBeenLastCalledWith('/api/fleet-review/review', options);
  });

  it('keeps every fleet briefing operation installation-wide with a selected enclosure', async () => {
    const { fetchMock } = await loadApp('?terrarium=gaia');
    const options = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' };
    for (const action of ['prepare', 'generate', 'evidence', 'close']) {
      const url = `/api/keeper-ai/fleet-briefing/${action}`;
      await window.fetch(url, options);
      expect(fetchMock).toHaveBeenLastCalledWith(url, options);
    }
  });

  it('keeps every troubleshooter operation installation-wide with a selected enclosure', async () => {
    const { fetchMock } = await loadApp('?terrarium=gaia');
    const options = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' };
    for (const action of ['inspect', 'prepare', 'explain', 'evidence', 'close']) {
      const url = `/api/keeper-ai/troubleshooter/${action}`;
      await window.fetch(url, options);
      expect(fetchMock).toHaveBeenLastCalledWith(url, options);
    }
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

    await window.fetch('/api/backup/retention/preview', { method: 'POST' });
    expect(fetchMock).toHaveBeenLastCalledWith('/api/backup/retention/preview', { method: 'POST' });

    await window.fetch('/api/backup/retention/apply', { method: 'POST' });
    expect(fetchMock).toHaveBeenLastCalledWith('/api/backup/retention/apply', { method: 'POST' });
    await window.fetch('/api/backup/retention/reconcile', { method: 'POST' });
    expect(fetchMock).toHaveBeenLastCalledWith('/api/backup/retention/reconcile', { method: 'POST' });
  });

  it('does not scope install-wide /api/version when an active terrarium is set', async () => {
    const { fetchMock } = await loadApp('?terrarium=gaia');

    await window.fetch('/api/version');
    expect(fetchMock).toHaveBeenLastCalledWith('/api/version', undefined);
  });

  it('passes already-scoped URLs through unchanged', async () => {
    const { fetchMock } = await loadApp('?terrarium=gaia');

    await window.fetch('/api/baseline?terrarium=other');
    expect(fetchMock).toHaveBeenLastCalledWith('/api/baseline?terrarium=other', undefined);
  });

  it('leaves explicit provider setup and care qualification unscoped, but scopes care draft and compare', async () => {
    const { fetchMock } = await loadApp('?terrarium=gaia');
    for (const path of ['/api/keeper-ai/care/test', '/api/keeper-ai/models?provider=openai', '/api/keeper-ai/key?provider=openai']) {
      await window.fetch(path, { method: 'POST' });
      expect(fetchMock).toHaveBeenLastCalledWith(path, { method: 'POST' });
    }
    for (const action of ['draft', 'compare']) {
      await window.fetch(`/api/keeper-ai/care/${action}`, { method: 'POST' });
      expect(fetchMock).toHaveBeenLastCalledWith(`/api/keeper-ai/care/${action}?terrarium=gaia`, {
        method: 'POST', headers: expect.any(Headers)
      });
      expect(fetchMock.mock.lastCall[1].headers.get('X-Gaia-Workspace')).toBe('real');
    }
  });

  it('keeps Smart Plug Sync audit and probe routes install-wide while scoping manual override to the active terrarium', async () => {
    const { fetchMock } = await loadApp('?terrarium=gaia');
    for (const [path, method] of [
      ['/api/smart-plug-sync/audit?limit=50', 'GET'],
      ['/api/smart-plug-sync/audit/download?mode=sanitized', 'GET'],
      ['/api/smart-plug-sync/plugs/probe', 'POST']
    ]) {
      await window.fetch(path, { method });
      expect(fetchMock).toHaveBeenLastCalledWith(path, { method });
    }
    await window.fetch('/api/smart-plug-sync/override', { method: 'POST' });
    expect(fetchMock).toHaveBeenLastCalledWith('/api/smart-plug-sync/override?terrarium=gaia', { method: 'POST', headers: expect.any(Headers) });
    expect(fetchMock.mock.lastCall[1].headers.get('X-Gaia-Workspace')).toBe('real');
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('pins scoped %s to the loaded Demo generation without changing caller headers', async method => {
    const { fetchMock } = await loadApp('?terrarium=demo-arcadia');
    const { appState } = await import('../../public/app/app-state.js');
    appState.demoModeActive = true;
    appState.demoWorkspaceGeneration = 'a'.repeat(32);
    const headers = new Headers({ 'If-Match': 'original' });
    const url = '/api/baseline?terrarium=demo-arcadia';
    await window.fetch(url, { method, headers, body: '{}' });
    expect(fetchMock).toHaveBeenLastCalledWith(url, { method, headers: expect.any(Headers), body: '{}' });
    const sent = fetchMock.mock.lastCall[1].headers;
    expect(sent.get('If-Match')).toBe('original');
    expect(sent.get('X-Gaia-Workspace')).toBe(`demo:${appState.demoWorkspaceGeneration}`);
    expect(headers.has('X-Gaia-Workspace')).toBe(false);
    appState.demoWorkspaceGeneration = null;
    await window.fetch(url, { method });
    expect(fetchMock.mock.lastCall[1].headers.get('X-Gaia-Workspace')).toBe('demo:');
  });

  it('retains explicit enclosure scoping without adding the active enclosure again', async () => {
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

  it('requests Reports with explicit scope exactly once and forwards the abort signal', async () => {
    const { fetchMock } = await loadApp('?terrarium=header-enclosure');
    const { appContext } = await import('../../public/app/runtime-context.js');
    const controller = new AbortController();

    await appContext.deps.requestReport({
      scopeId: 'room-reference',
      range: { timeframe: '30' },
      sections: { targets: true, residents: false },
      reportId: 'report 1',
      signal: controller.signal
    });

    const [reportUrl, reportOptions] = fetchMock.mock.calls[0];
    const parsed = new URL(reportUrl, 'http://localhost');
    expect(parsed.pathname).toBe('/api/reports');
    expect([...parsed.searchParams.entries()]).toEqual([
      ['reportId', 'report 1'], ['timeframe', '30'], ['targets', 'true'],
      ['residents', 'false'], ['terrarium', 'room-reference']
    ]);
    expect(reportOptions.signal).toBe(controller.signal);

    await appContext.deps.requestReportProgress({ scopeId: 'room-reference', reportId: 'report 1', signal: controller.signal });
    const progressUrl = new URL(fetchMock.mock.calls[1][0], 'http://localhost');
    expect(progressUrl.pathname).toBe('/api/reports/progress');
    expect(progressUrl.searchParams.getAll('terrarium')).toEqual(['room-reference']);
    expect(progressUrl.searchParams.get('reportId')).toBe('report 1');
  });

  it('opens Reports in the chosen known header enclosure and restores header-bound history without generation', async () => {
    const shellMarkup = `
      <button class="tab-btn active" data-tab="tab-overview">Overview</button>
      <button class="tab-btn" data-tab="tab-reports">Reports</button>
      <section id="tab-overview" class="tab-pane active">
        <a id="open-scoped-reports" href="/?tab=tab-reports&amp;terrarium=chosen-enclosure"
          data-scoped-view="tab-reports" data-terrarium="chosen-enclosure">Reports</a>
      </section>
      ${reportsMarkup()}
    `;
    const { fetchMock } = await loadApp('?tab=tab-overview&terrarium=header-enclosure', shellMarkup);
    const { appContext } = await import('../../public/app/runtime-context.js');
    appContext.state.terrariumsRegistry = [
      { id: 'header-enclosure', role: 'animal', name: 'Header Enclosure' },
      { id: 'chosen-enclosure', role: 'animal', name: 'Chosen enclosure' }
    ];
    appContext.state.defaultTerrarium = 'header-enclosure';
    appContext.deps.switchActiveTerrarium = vi.fn(async id => { appContext.state.activeTerrarium = id; return true; });
    const { bindShellListeners } = await import('../../public/app/features/core/event-listeners.js');
    const navigation = new AbortController();
    await bindReportsFixture(appContext, fetchMock, navigation.signal);
    const fetchConfig = vi.fn();
    bindShellListeners(appContext, {
      getActiveTabId: appContext.deps.getActiveTabId,
      switchTab: appContext.deps.switchTab,
      syncStateToUrl: appContext.deps.syncStateToUrl,
      loadStateFromUrl: appContext.deps.loadStateFromUrl,
      fetchConfig,
      fetchData: vi.fn(),
      loadTrends: vi.fn(),
      showConfirmDialog: vi.fn(),
      closeCaretakerModal: vi.fn(),
      confirmDiscardSettingsChanges: vi.fn().mockResolvedValue(true),
      activateSettingsSubPage: vi.fn(),
      isValidSettingsSectionId: vi.fn(() => false),
      resolveSettingsSubPageId: vi.fn(() => 'setup-hardware'),
      settingsSubPageById: vi.fn(() => ({ label: 'Setup & Hardware' })),
      openModal: vi.fn(),
      closeModal: vi.fn(),
      isModalOpen: vi.fn(() => false),
      lockBodyScroll: vi.fn(),
      unlockBodyScroll: vi.fn(),
      setLightboxMedia: vi.fn(),
      closeImageLightbox: vi.fn()
    }, { signal: navigation.signal });

    document.getElementById('open-scoped-reports').click();
    await vi.waitFor(() => expect(document.querySelector('.tab-btn.active')?.dataset.tab).toBe('tab-reports'));
    expect(appContext.state.reportsView.scopeId).toBe('chosen-enclosure');
    expect(appContext.state.activeTerrarium).toBe('chosen-enclosure');
    expect(new URLSearchParams(location.search).get('terrarium')).toBe('chosen-enclosure');
    expect(new URLSearchParams(location.search).has('reportScope')).toBe(false);
    const isReportGenerationCall = ([url, options]) => {
      const parsed = new URL(String(url), location.origin);
      return parsed.pathname === '/api/reports' && ((options?.method || 'GET') !== 'GET' || parsed.searchParams.get('archive') !== 'weekly');
    };
    expect(fetchMock.mock.calls.some(isReportGenerationCall)).toBe(false);
    // Tab entry and the existing URL reconciliation hook each hydrate, never generate.
    await vi.waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => new URL(String(url), location.origin).pathname === '/api/reports/latest')).toHaveLength(2));
    const [latestUrl, latestOptions] = fetchMock.mock.calls.find(([url]) => new URL(String(url), location.origin).pathname === '/api/reports/latest');
    expect(new URL(latestUrl, location.origin).searchParams.getAll('terrarium')).toEqual(['chosen-enclosure']);
    expect(latestOptions.method).toBe('GET');

    window.history.replaceState({ date: appContext.state.selectedDate, tab: 'tab-overview', terrarium: 'header-enclosure' }, '', `/?date=${appContext.state.selectedDate}&tab=tab-overview&terrarium=header-enclosure`);
    window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
    await vi.waitFor(() => expect(document.querySelector('.tab-btn.active')?.dataset.tab).toBe('tab-overview'));
    expect(document.querySelector('.tab-btn.active')?.dataset.tab).toBe('tab-overview');
    expect(appContext.state.reportsView.result).toBeNull();

    window.history.replaceState({ date: appContext.state.selectedDate, tab: 'tab-reports', terrarium: 'chosen-enclosure' }, '', `/?date=${appContext.state.selectedDate}&tab=tab-reports&terrarium=chosen-enclosure`);
    window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
    await vi.waitFor(() => expect(document.querySelector('.tab-btn.active')?.dataset.tab).toBe('tab-reports'));

    expect(document.querySelector('.tab-btn.active')?.dataset.tab).toBe('tab-reports');
    expect(appContext.state.reportsView.scopeId).toBe('chosen-enclosure');
    expect(appContext.state.activeTerrarium).toBe('chosen-enclosure');
    expect(fetchMock.mock.calls.some(isReportGenerationCall)).toBe(false);
    await vi.waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => new URL(String(url), location.origin).pathname === '/api/reports/latest')).toHaveLength(3));
    for (const [url, options] of fetchMock.mock.calls.filter(([url]) => new URL(String(url), location.origin).pathname === '/api/reports/latest')) {
      expect(new URL(url, location.origin).searchParams.getAll('terrarium')).toEqual(['chosen-enclosure']);
      expect(options.method).toBe('GET');
    }

    const cancelRequest = vi.fn();
    Object.assign(appContext.state.reportsView, { busy: true, scopeId: 'chosen-enclosure', cancel: cancelRequest });
    appContext.state.dataReportGenerating = true;
    appContext.deps.switchTab('tab-overview');
    expect(cancelRequest).toHaveBeenCalledOnce();
    expect(appContext.state.reportsView.busy).toBe(false);
    expect(appContext.state.dataReportGenerating).toBe(false);
    appContext.deps.syncStateToUrl(appContext.state.selectedDate, 'tab-overview', 'header-enclosure');
    expect(new URLSearchParams(location.search).has('reportScope')).toBe(false);
    expect(fetchConfig).toHaveBeenCalledTimes(2);
    navigation.abort();
  });

  it('enters an unknown explicit deep-link scope without defaulting or generating a report', async () => {
    const shellMarkup = `
      <button class="tab-btn active" data-tab="tab-overview">Overview</button>
      <button class="tab-btn" data-tab="tab-reports">Reports</button>
      <section id="tab-overview" class="tab-pane active"></section>
      ${reportsMarkup()}
    `;
    const { fetchMock } = await loadApp(
      '?date=2026-10-12&tab=tab-reports&terrarium=header-enclosure&reportScope=unknown-explicit', shellMarkup
    );
    const { appContext } = await import('../../public/app/runtime-context.js');
    appContext.state.terrariumsRegistry = [{ id: 'header-enclosure', role: 'animal', name: 'Header Enclosure' }];
    appContext.state.defaultTerrarium = 'header-enclosure';
    const reportsController = new AbortController();
    await bindReportsFixture(appContext, fetchMock, reportsController.signal);
    appContext.deps.loadStateFromUrl();

    expect(document.querySelector('.tab-btn.active')?.dataset.tab).toBe('tab-reports');
    expect(appContext.state.activeTerrarium).toBe('header-enclosure');
    expect(appContext.state.reportsView.scopeId).toBe('header-enclosure');
    expect(appContext.state.reportsView.legacyScopeId).toBe('unknown-explicit');
    expect(document.getElementById('reports-scope-message').textContent).toContain('unknown-explicit');
    expect(document.getElementById('reports-scope-blocked').hidden).toBe(false);
    expect(document.getElementById('btn-generate-report').disabled).toBe(true);
    expect(document.getElementById('btn-reload-report').disabled).toBe(true);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/api/reports'))).toBe(false);
    reportsController.abort();
  });

  it('does not expose a Reports error response body', async () => {
    const { fetchMock } = await loadApp('?terrarium=header-enclosure');
    const { appContext } = await import('../../public/app/runtime-context.js');
    fetchMock.mockResolvedValueOnce({ ok: false, json: () => Promise.resolve({ error: '/private/path/secret' }) });

    await expect(appContext.deps.requestReport({ scopeId: 'unknown-explicit' })).rejects.toThrow('Reports could not be generated for this scope.');
    expect(fetchMock.mock.calls[0][0]).toContain('terrarium=unknown-explicit');
  });
});

describe('global app-shell footer version contract', () => {
  afterEach(() => {
    vi.resetModules();
    document.body.innerHTML = '';
  });

  it('displays only valid payload.version and hides on errors or invalid payload', async () => {
    document.body.innerHTML = `
      <main class="app-layout"></main>
      <footer id="app-footer" class="app-footer" aria-label="Deployment version" hidden>
        <span id="app-version" class="app-version"></span>
      </footer>
    `;
    const footer = document.getElementById('app-footer');
    const versionEl = document.getElementById('app-version');
    const { updateAppVersion } = await import('../../public/app.js');

    // Valid version payload: displays only payload.version, revision and uptime are absent
    window.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ version: '3.16.11', revision: '2228db23', appDataFormatVersion: 2, uptimeSeconds: 123 })
    });
    await updateAppVersion();
    expect(window.fetch).toHaveBeenCalledWith('/api/version');
    expect(footer.hidden).toBe(false);
    expect(footer.getAttribute('aria-label')).toBe('Deployment version');
    expect(versionEl.textContent).toBe('3.16.11');
    expect(footer.textContent.trim()).toBe('3.16.11');
    expect(footer.textContent).not.toMatch(/2228db23|123|format/);

    // Empty or whitespace-only version: footer hidden
    window.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ version: '   ' })
    });
    await updateAppVersion();
    expect(footer.hidden).toBe(true);
    expect(versionEl.textContent).toBe('');

    // Non-string version: footer hidden
    window.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ version: 123 })
    });
    await updateAppVersion();
    expect(footer.hidden).toBe(true);

    // HTTP error status: footer hidden
    window.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 503
    });
    await updateAppVersion();
    expect(footer.hidden).toBe(true);

    // Network error: footer hidden, does not throw
    window.fetch = vi.fn().mockRejectedValue(new Error('Network error'));
    await expect(updateAppVersion()).resolves.toBeUndefined();
    expect(footer.hidden).toBe(true);
  });
});
