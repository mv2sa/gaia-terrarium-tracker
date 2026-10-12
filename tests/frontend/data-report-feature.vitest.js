import fs from 'node:fs';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { init, setupSupportDiagnosticsControls, downloadDataReport } from '../../public/app/features/diagnostics/index.js';
import { installUnloadGuard, blockingReasons } from '../../public/app/core/unload-guard.js';
let ctx;
beforeEach(() => {
  document.body.innerHTML = '<button id="btn-download-diagnostics"></button><textarea id="diagnostics-feedback-note"></textarea><button id="btn-download-llm-context"></button><select id="llm-timeframe"><option value="7">7 days</option></select><input id="chk-llm-baseline" type="checkbox" checked><input id="chk-llm-logs" type="checkbox"><input id="chk-llm-telemetry" type="checkbox" checked>';
  ctx = { deps: { captureRequestContext: () => ({ terrarium: 'custom' }), requestContextIsCurrent: vi.fn(() => true), getActiveTerrarium: () => ({ name: 'Custom Enclosure' }), apiPathForTerrarium: (url, id) => `${url}&terrarium=${id}` }, actions: { showToast: vi.fn() } };
  init(ctx);
  URL.createObjectURL = vi.fn(() => 'blob:example'); URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ markdown: '# Retained records' }), blob: async () => new Blob(['support']) })));
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });
it('downloads the selected current period and non-AI controls as Markdown', async () => {
  await downloadDataReport();
  const url = new URL(fetch.mock.calls[0][0], 'http://localhost');
  expect(Object.fromEntries(url.searchParams)).toEqual({ timeframe: '7', baseline: 'true', logs: 'false', telemetry: 'true', terrarium: 'custom', reportId: expect.any(String) });
  expect(URL.createObjectURL).toHaveBeenCalledWith(expect.any(Blob));
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:example');
  expect(ctx.actions.showToast).toHaveBeenCalledWith('Data Report downloaded.', 'success');
  expect(document.querySelector('a')).toBeNull();
});
it.each(['http', 'empty', 'network'])('shows a recoverable Data Report %s failure', async failure => {
  fetch.mockImplementation(async () => {
    if (failure === 'network') throw new Error('Offline');
    return { ok: failure !== 'http', json: async () => ({}) };
  });
  await downloadDataReport();
  expect(ctx.actions.showToast).toHaveBeenCalledWith(expect.any(String), 'error');
  expect(document.getElementById('btn-download-llm-context').disabled).toBe(false);
  expect(URL.createObjectURL).not.toHaveBeenCalled();
});
it('does not download a late response after switching enclosure', async () => {
  ctx.deps.requestContextIsCurrent.mockReturnValue(false);
  await downloadDataReport();
  expect(URL.createObjectURL).not.toHaveBeenCalled();
});
it('binds Data Report and support download controls without any provider requests', async () => {
  setupSupportDiagnosticsControls();
  document.getElementById('diagnostics-feedback-note').value = 'Keeper supplied steps';
  document.getElementById('btn-download-diagnostics').click();
  await vi.waitFor(() => expect(ctx.actions.showToast).toHaveBeenCalledWith(expect.stringContaining('Nothing was uploaded'), 'success'));
  expect(fetch).toHaveBeenCalledWith('/api/diagnostics/bundle', expect.objectContaining({ method: 'POST', body: JSON.stringify({ feedbackNote: 'Keeper supplied steps' }) }));
  document.getElementById('btn-download-llm-context').click();
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
});
it.each(['http', 'network'])('restores support controls after a %s failure', async failure => {
  fetch.mockImplementation(async () => { if (failure === 'network') throw new Error('Offline'); return { ok: false }; });
  setupSupportDiagnosticsControls();
  document.getElementById('btn-download-diagnostics').click();
  await vi.waitFor(() => expect(ctx.actions.showToast).toHaveBeenCalledWith(expect.any(String), 'error'));
  expect(document.getElementById('btn-download-diagnostics').disabled).toBe(false);
});

it('supports EX-06 granular section checkboxes and persists selections in localStorage', async () => {
  document.body.innerHTML = `
    <button id="btn-download-llm-context"></button>
    <select id="llm-timeframe">
      <option value="30">30 days</option>
      <option value="custom">Custom date range</option>
    </select>
    <div id="data-report-custom-range" hidden>
      <input type="date" id="data-report-start-date" value="2026-08-01">
      <input type="date" id="data-report-end-date" value="2026-08-15">
    </div>
    <input id="chk-report-targets" type="checkbox" checked>
    <input id="chk-report-schedules" type="checkbox" checked>
    <input id="chk-report-residents" type="checkbox" checked>
    <input id="chk-report-profiles" type="checkbox" checked>
    <input id="chk-report-notes" type="checkbox">
    <input id="chk-report-weights" type="checkbox" checked>
    <input id="chk-report-sensors" type="checkbox">
    <input id="chk-report-plants" type="checkbox" checked>
    <input id="chk-report-cleanup-crew" type="checkbox" checked>
    <input id="chk-report-substrate" type="checkbox">
  `;
  const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
  await downloadDataReport();

  const url = new URL(fetch.mock.calls[0][0], 'http://localhost');
  const params = Object.fromEntries(url.searchParams);
  expect(params.timeframe).toBe('30');
  expect(params.targets).toBe('true');
  expect(params.notes).toBe('false');
  expect(params.weights).toBe('true');
  expect(params.sensors).toBe('false');
  expect(params.substrate).toBe('false');
  expect(setItemSpy).toHaveBeenCalledWith('gaia:data-report-sections:custom', expect.stringContaining('"notes":false'));
});

it('validates custom date range before submission', async () => {
  document.body.innerHTML = `
    <button id="btn-download-llm-context"></button>
    <select id="llm-timeframe">
      <option value="custom" selected>Custom date range</option>
    </select>
    <div id="data-report-custom-range">
      <input type="date" id="data-report-start-date" value="2026-08-20">
      <input type="date" id="data-report-end-date" value="2026-08-10">
    </div>
    <input id="chk-llm-baseline" type="checkbox" checked>
    <input id="chk-llm-logs" type="checkbox" checked>
    <input id="chk-llm-telemetry" type="checkbox" checked>
  `;
  await downloadDataReport();
  expect(ctx.actions.showToast).toHaveBeenCalledWith('Choose a valid start and end date for the report (up to 366 days).', 'error');
  expect(fetch).not.toHaveBeenCalled();

  // Valid custom range
  document.getElementById('data-report-start-date').value = '2026-08-01';
  document.getElementById('data-report-end-date').value = '2026-08-15';
  await downloadDataReport();
  const url = new URL(fetch.mock.calls[0][0], 'http://localhost');
  const params = Object.fromEntries(url.searchParams);
  expect(params.startDate).toBe('2026-08-01');
  expect(params.endDate).toBe('2026-08-15');
});

it('setupSupportDiagnosticsControls restores saved preferences and toggles custom date range', () => {
  document.body.innerHTML = `
    <button id="btn-download-diagnostics"></button>
    <button id="btn-download-llm-context"></button>
    <select id="llm-timeframe">
      <option value="30">30 days</option>
      <option value="custom">Custom date range</option>
    </select>
    <div id="data-report-custom-range" hidden></div>
    <input id="chk-report-targets" type="checkbox">
    <input id="chk-report-notes" type="checkbox" checked>
  `;
  localStorage.setItem('gaia:data-report-sections:custom', JSON.stringify({ targets: true, notes: false }));
  setupSupportDiagnosticsControls();

  expect(document.getElementById('chk-report-targets').checked).toBe(true);
  expect(document.getElementById('chk-report-notes').checked).toBe(false);

  const select = document.getElementById('llm-timeframe');
  const customRange = document.getElementById('data-report-custom-range');
  expect(customRange.hidden).toBe(true);
  select.value = 'custom';
  select.dispatchEvent(new Event('change'));
  expect(customRange.hidden).toBe(false);
  select.value = '30';
  select.dispatchEvent(new Event('change'));
  expect(customRange.hidden).toBe(true);
});

it('displays progress bar, step indicator, and action during report generation', async () => {
  document.body.innerHTML = `
    <button id="btn-download-llm-context"></button>
    <div id="data-report-progress-container" hidden>
      <span id="data-report-progress-pct"></span>
      <span id="data-report-progress-elapsed"></span>
      <div id="data-report-progress-desc"></div>
      <div id="data-report-progress-fill" style="width: 0%;"></div>
    </div>
    <select id="llm-timeframe"><option value="30">30 days</option></select>
  `;
  const container = document.getElementById('data-report-progress-container');
  const pctEl = document.getElementById('data-report-progress-pct');
  const descEl = document.getElementById('data-report-progress-desc');
  const fillEl = document.getElementById('data-report-progress-fill');

  let resolveReport;
  fetch.mockImplementation(async url => {
    if (url.includes('/api/data-report/progress')) {
      return {
        ok: true,
        json: async () => ({ status: 'generating', step: 3, total_steps: 5, action: 'Querying historical sensor telemetry…', pct: 50 })
      };
    }
    return new Promise(resolve => {
      resolveReport = () => resolve({ ok: true, json: async () => ({ markdown: '# Test report' }) });
    });
  });

  const downloadPromise = downloadDataReport();
  expect(container.hidden).toBe(false);
  expect(pctEl.textContent).toBe('5%');
  expect(descEl.textContent).toBe('Preparing report parameters…');
  expect(fillEl.style.width).toBe('5%');

  // Let interval fire
  await new Promise(r => setTimeout(r, 450));
  expect(pctEl.textContent).toBe('50%');
  expect(descEl.textContent).toBe('Querying historical sensor telemetry…');
  expect(fillEl.style.width).toBe('50%');

  resolveReport();
  await downloadPromise;
  expect(pctEl.textContent).toBe('100%');
  expect(descEl.textContent).toBe('Complete!');
  expect(fillEl.style.width).toBe('100%');
});

it('handles error during data report generation and shows error toast', async () => {
  document.body.innerHTML = `
    <button id="btn-download-llm-context"></button>
    <select id="llm-timeframe"><option value="30">30 days</option></select>
  `;
  fetch.mockRejectedValueOnce(new Error('Failed to generate'));
  await downloadDataReport();
  expect(ctx.actions.showToast).toHaveBeenCalledWith('Failed to generate', 'error');
});

it('includes time range in downloaded report filename for both presets and custom ranges', async () => {
  let downloadedFilename = null;
  const originalCreateElement = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation(tagName => {
    const el = originalCreateElement(tagName);
    if (tagName === 'a') {
      Object.defineProperty(el, 'download', {
        set(val) { downloadedFilename = val; },
        get() { return downloadedFilename; }
      });
      el.click = vi.fn();
    }
    return el;
  });
  global.URL.createObjectURL = vi.fn(() => 'blob:mock');
  global.URL.revokeObjectURL = vi.fn();

  document.body.innerHTML = `
    <button id="btn-download-llm-context"></button>
    <select id="llm-timeframe"><option value="365" selected>365 days</option></select>
  `;
  fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ markdown: '# Test report', period: { timeframe: 365, startDate: '2025-09-14', endDate: '2026-09-14' } }) });
  await downloadDataReport();
  expect(downloadedFilename).toBe('custom-enclosure-data-report-365d.md');

  // Custom date range
  document.body.innerHTML = `
    <button id="btn-download-llm-context"></button>
    <select id="llm-timeframe"><option value="custom" selected>Custom</option></select>
    <div id="data-report-custom-range">
      <input type="date" id="data-report-start-date" value="2026-01-01">
      <input type="date" id="data-report-end-date" value="2026-06-30">
    </div>
  `;
  fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ markdown: '# Test report' }) });
  await downloadDataReport();
  expect(downloadedFilename).toBe('custom-enclosure-data-report-2026-01-01-to-2026-06-30.md');
});

it('binds and unbinds beforeunload warning during report generation', async () => {
  const uninstall = installUnloadGuard(window);

  document.body.innerHTML = `
    <button id="btn-download-llm-context"></button>
    <select id="llm-timeframe"><option value="30">30 days</option></select>
  `;
  let resolveFetch;
  fetch.mockImplementationOnce(() => new Promise(resolve => { resolveFetch = resolve; }));
  const pending = downloadDataReport();

  expect(blockingReasons()).toContain('data-report');
  const inFlightEvent = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(inFlightEvent);
  expect(inFlightEvent.defaultPrevented).toBe(true);

  resolveFetch({ ok: true, json: async () => ({ markdown: '# Test report' }) });
  await pending;

  expect(blockingReasons()).not.toContain('data-report');
  const cleanEvent = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(cleanEvent);
  expect(cleanEvent.defaultPrevented).toBe(false);

  uninstall();
});

it('releases the beforeunload guard when the report request never settles', async () => {
  // Regression: an unbounded request left this module's unconditional beforeunload guard bound
  // forever, so the user was prompted to confirm every refresh with no unsaved work.
  vi.useFakeTimers();
  const uninstall = installUnloadGuard(window);
  ctx.state = {};
  fetch.mockImplementation(() => new Promise(() => {}));

  const pending = downloadDataReport();
  await vi.advanceTimersByTimeAsync(0);

  expect(ctx.state.dataReportGenerating).toBe(true);
  expect(blockingReasons()).toContain('data-report');
  const inFlightEvent = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(inFlightEvent);
  expect(inFlightEvent.defaultPrevented).toBe(true);

  await vi.advanceTimersByTimeAsync(20 * 60 * 1000 + 1000);
  await pending;

  expect(ctx.state.dataReportGenerating).toBe(false);
  expect(blockingReasons()).not.toContain('data-report');
  const cleanEvent = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(cleanEvent);
  expect(cleanEvent.defaultPrevented).toBe(false);

  expect(ctx.actions.showToast).toHaveBeenCalledWith(expect.stringContaining('timed out'), 'error');
  expect(URL.createObjectURL).not.toHaveBeenCalled();
  uninstall();
});

it('verifies progress warning copy is in settings and overview modal templates', () => {
  const expectedWarning = 'Generation can take 1 to 15 minutes depending on data volume. Keep the page open until generation completes.';
  const settingsHtml = fs.readFileSync('public/html/14-tab-settings-data-protection-support-manage.html', 'utf8');
  expect(settingsHtml).toContain(expectedWarning);
  const overviewHtml = fs.readFileSync('public/html/15-overlays-lightbox-photo-picker.html', 'utf8');
  expect(overviewHtml).toContain(expectedWarning);
});

it('keeps the two data-report timeframe help texts identical across source partials', () => {
  // scripts/build-html.js concatenates public/html/*.html with no templating, so these partials
  // cannot share a constant; the duplication is the accepted cost and this locks the identical text.
  const help = (partial, id) => {
    const doc = new DOMParser().parseFromString(fs.readFileSync(partial, 'utf8'), 'text/html');
    const el = doc.getElementById(id);
    expect(el).not.toBeNull();
    return el.textContent;
  };
  const settingsHelp = help('public/html/14-tab-settings-data-protection-support-manage.html', 'llm-timeframe-help');
  expect(settingsHelp.length).toBeGreaterThan(0);
  expect(settingsHelp).toBe(help('public/html/15-overlays-lightbox-photo-picker.html', 'overview-report-timeframe-help'));
});

it('sets dataReportGenerating flag on context state during download', async () => {
  ctx.state = {};
  document.body.innerHTML = `
    <button id="btn-download-llm-context"></button>
    <select id="llm-timeframe"><option value="30">30 days</option></select>
  `;
  let generatingDuringFetch = null;
  fetch.mockImplementationOnce(async () => {
    generatingDuringFetch = ctx.state.dataReportGenerating;
    return { ok: true, json: async () => ({ markdown: '# Test' }) };
  });
  await downloadDataReport();
  expect(generatingDuringFetch).toBe(true);
  expect(ctx.state.dataReportGenerating).toBe(false);
});
