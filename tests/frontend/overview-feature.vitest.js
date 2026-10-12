import { afterEach, describe, expect, it, vi } from 'vitest';
import { bindOverview, loadOverview, overviewCard } from '../../public/app/features/overview/index.js';
import { invalidateEvidenceViews } from '../../public/app/features/evidence/paging.js';
import { deferred, enclosure, evidenceFixture, response, stamp } from './evidence-fixture.js';
import { init as initOnboarding, loadOnboardingChecklist, setupOnboardingChecklistControls } from '../../public/app/features/onboarding/index.js';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const page = (items, next_cursor = null) => ({ scope: 'installation', checked_at: stamp, timezone: 'UTC', items, next_cursor });

describe('fleet overview', () => {
  it('shows branding only for pending foreground loads, never background refresh or pagination', async () => {
    const ctx = evidenceFixture();
    const pendingResponse = deferred();
    ctx.deps.fetch.mockReturnValueOnce(pendingResponse.promise);
    const foreground = loadOverview(ctx);
    expect(document.querySelector('.evidence-loading-mark')?.getAttribute('width')).toBe('128');
    pendingResponse.resolve(response(page([enclosure()], 'more-fleet')));
    await foreground;
    const card = document.querySelector('.overview-card');
    for (const options of [{ append: true }, { background: true }]) {
      const gate = deferred();
      ctx.deps.fetch.mockReturnValueOnce(gate.promise);
      const pending = loadOverview(ctx, options);
      expect(document.querySelector('.evidence-loading-mark')).toBeNull();
      expect(document.querySelector('.overview-card')).toBe(card);
      gate.resolve(response(page([enclosure()], 'more-fleet')));
      await pending;
    }
  });
  it('omits the redundant Settings link and does not navigate when a scoped switch is declined', async () => {
    const ctx = evidenceFixture();
    bindOverview(ctx);
    bindOverview(ctx);
    expect(document.querySelector('[data-overview-settings]')).toBeNull();
    expect(ctx.deps.switchActiveTerrarium).not.toHaveBeenCalled();
    ctx.deps.switchTab.mockClear();
    ctx.deps.syncStateToUrl.mockClear();
    ctx.deps.switchActiveTerrarium.mockResolvedValue(false);
    ctx.deps.fetch.mockResolvedValue(response(page([enclosure('other')])));
    await loadOverview(ctx);
    document.querySelector('[data-scoped-view="tab-trends"]').click();
    await vi.waitFor(() => expect(ctx.deps.switchActiveTerrarium).toHaveBeenCalledWith('other'));
    expect(ctx.deps.switchTab).not.toHaveBeenCalled();
    expect(ctx.deps.syncStateToUrl).not.toHaveBeenCalled();
    expect(ctx.state.activeTerrarium).toBe('arbitrary-a');
  });

  it('recovers an expired fleet cursor with focused Retry and a fresh first-page request', async () => {
    const ctx = evidenceFixture();
    bindOverview(ctx);
    ctx.deps.fetch.mockResolvedValueOnce(response(page([enclosure()], 'expired-cursor')))
      .mockResolvedValueOnce(response({}, 409))
      .mockResolvedValueOnce(response(page([enclosure('fresh-fleet')])));
    await loadOverview(ctx);
    const first = document.querySelector('.overview-card');
    const more = document.querySelector('[data-overview-more]');
    more.focus();
    more.click();
    await vi.waitFor(() => expect(document.getElementById('overview-status').textContent).toContain('expired'));
    expect(ctx.state.overviewView.cursor).toBeNull();
    expect(more.hidden).toBe(true);
    expect(document.activeElement).toBe(document.querySelector('[data-overview-refresh]'));
    expect(document.querySelector('.overview-card')).toBe(first);
    document.activeElement.click();
    await vi.waitFor(() => expect(document.querySelector('[data-enclosure="fresh-fleet"]')).not.toBeNull());
    // The Retry makes a fresh first-page request; assert the request URL rather than a call index.
    expect(ctx.deps.fetch.mock.calls.at(-1)[0]).toBe('/api/overview?limit=24');
    expect(document.querySelector('[data-enclosure="arbitrary-a"]')).toBeNull();
    expect(document.getElementById('overview-status').getAttribute('role')).toBe('status');
  });

  it('expands three named probes and saved unit-specific targets without inventing missing endpoints', async () => {
    const ctx = evidenceFixture();
    const item = enclosure();
    item.sensors.probes.push({ series_id: 'third', label: 'Unmeasured corner', temperature_c: null, humidity_pct: null, observed_at: 'invalid', freshness: 'invalid' });
    item.targets.values = {
      temperature_day: { min_c: 20, max_c: 25 }, temperature_night: { min_c: 18 },
      temperature_basking: { max_c: 30 }, humidity: { min_pct: 55, max_pct: 75 },
      humidity_night: { min_pct: 65 }
    };
    ctx.deps.convertTempC = value => value * 9 / 5 + 32;
    ctx.deps.temperatureUnitLabel = () => '°F';
    ctx.deps.fetch.mockResolvedValue(response(page([item])));
    await loadOverview(ctx);
    const probes = document.querySelector('.overview-probe-disclosure');
    expect(probes.querySelector('summary').textContent).toBe('2 more named probes');
    probes.querySelector('summary').click();
    expect(probes.open).toBe(true);
    const missing = [...probes.querySelectorAll('li')].find(el => el.textContent.includes('Unmeasured corner'));
    expect([...missing.querySelectorAll('dd')].map(el => el.textContent)).toEqual(['Not recorded', 'Not recorded']);
    expect(missing.textContent).toContain('Time not recorded');
    const targets = document.querySelector('.overview-targets');
    targets.querySelector('summary').click();
    expect(targets.open).toBe(true);
    expect([...targets.querySelectorAll('dl > div')].map(el => el.textContent)).toEqual([
      'Day temperature68°F – 77°F', 'Night temperature64°F – Not recorded',
      'Basking temperatureNot recorded – 86°F', 'Day humidity55% – 75%', 'Night humidity65% – Not set'
    ]);
    expect(targets.textContent).toContain('not a welfare assessment');
    expect(item.targets.values.temperature_day).toEqual({ min_c: 20, max_c: 25 });
  });

  it('distinguishes an empty fleet from malformed responses and missing enclosure sources', async () => {
    const ctx = evidenceFixture();
    ctx.deps.fetch.mockResolvedValueOnce(response(page([])))
      .mockResolvedValueOnce(response(page([{ terrarium: {} }])))
      .mockResolvedValueOnce(response(page([{ terrarium: { id: 'new-enclosure', theme: 'unknown' }, sensors: { probes: {} } }])));
    await loadOverview(ctx);
    expect(document.querySelector('#overview-grid .empty-state').textContent).toContain('Add an enclosure in Settings');
    await loadOverview(ctx);
    expect(document.getElementById('overview-status').getAttribute('role')).toBe('alert');
    expect(document.querySelector('[data-overview-refresh]').hidden).toBe(false);
    expect(document.getElementById('overview-status').textContent).toContain('response could not be read');
    await loadOverview(ctx);
    const card = document.querySelector('.overview-card');
    expect(card.classList.contains('theme-tropical')).toBe(true);
    expect(card.querySelector('h3').textContent).toBe('new-enclosure');
    expect(card.textContent).toContain('No latest probe readings');
    expect(card.textContent).toContain('No saved ranges available');
    expect(card.textContent).toContain('No camera preview available');
    expect(card.querySelector('img')).toBeNull();
  });

  it('waits for display preferences but cannot publish the old fleet after scope changes during that wait', async () => {
    const ctx = evidenceFixture();
    const config = deferred();
    ctx.state.configSettledPromise = config.promise;
    ctx.deps.fetch.mockResolvedValue(response(page([enclosure('old')])));
    const pending = loadOverview(ctx);
    await vi.waitFor(() => expect(ctx.deps.fetch).toHaveBeenCalledOnce());
    expect(document.querySelector('.overview-card')).toBeNull();
    invalidateEvidenceViews(ctx);
    config.resolve();
    await pending;
    expect(document.querySelector('[data-enclosure="old"]')).toBeNull();
    expect(ctx.state.overviewView.items).toEqual([]);
  });

  it('reads the fleet once without active-enclosure switching and preserves named probes and scoped links', async () => {
    const ctx = evidenceFixture();
    bindOverview(ctx);
    ctx.deps.fetch.mockResolvedValue(response(page([enclosure(), enclosure('unusual-b')])));
    await loadOverview(ctx);
    // Assert the fleet request itself rather than a fixed call index.
    const overviewCall = ctx.deps.fetch.mock.calls.find(([url]) => String(url).startsWith('/api/overview'));
    expect(overviewCall[0]).toBe('/api/overview?limit=24');
    expect(ctx.state.activeTerrarium).toBe('arbitrary-a');
    expect(ctx.deps.switchActiveTerrarium).not.toHaveBeenCalled();
    expect(document.querySelectorAll('.overview-card')).toHaveLength(2);
    expect(document.querySelector('.overview-card').classList.contains('theme-savannah')).toBe(true);
    expect(document.querySelector('.overview-probe-disclosure').open).toBe(false);
    expect(document.body.textContent).toContain('Upper ledge');
    expect(document.body.textContent).toContain('Lower ledge');
    expect(document.body.textContent).toContain('28°C');
    expect(document.body.textContent).toContain('67%');
    expect(document.body.textContent).toContain('79%');
    expect(document.body.textContent).toContain('Night humidity');
    const link = document.querySelector('[data-terrarium="unusual-b"][data-scoped-view="tab-timeline"]');
    expect(new URL(link.href).searchParams.get('terrarium')).toBe('unusual-b');
    link.click();
    await vi.waitFor(() => expect(ctx.deps.switchTab).toHaveBeenCalledWith('tab-timeline'));
    expect(ctx.deps.switchActiveTerrarium).toHaveBeenCalledWith('unusual-b');
  });

  it('keeps independent sensor, target, camera and thumbnail failures honest', async () => {
    const ctx = evidenceFixture();
    bindOverview(ctx);
    const item = enclosure();
    item.targets = { status: 'unavailable' };
    ctx.deps.fetch.mockResolvedValue(response(page([item])));
    await loadOverview(ctx);
    expect(document.body.textContent).toContain('28°C');
    expect(document.body.textContent).toContain('File modified');
    expect(document.body.textContent).not.toContain('Captured');
    const image = document.querySelector('#overview-grid img');
    image.dispatchEvent(new Event('error'));
    expect(image.hidden).toBe(true);
    expect(image.getAttribute('src')).toBe('/api/media/thumb/m1');
    expect(document.querySelector('.evidence-thumbnail-error').hidden).toBe(false);
    document.querySelector('[data-evidence-original]').click();
    expect(ctx.actions.openImageLightbox).toHaveBeenCalledWith('/api/media/original/m1', expect.stringContaining('File modified'));
    item.sensors = { status: 'unavailable', probes: [] };
    const html = overviewCard(ctx, item, 'UTC');
    expect(html).toContain('Historical data has not been substituted');
    expect(html).toContain('/api/media/thumb/m1');
    expect(html).not.toMatch(/healthy|safe range|average/i);
  });

  it('makes actual cursor requests, appends unique cards and keeps Load more focused', async () => {
    const ctx = evidenceFixture();
    ctx.deps.fetch.mockResolvedValueOnce(response(page([enclosure()], 'opaque+/=')))
      .mockResolvedValueOnce(response(page([enclosure(), enclosure('b')])));
    await loadOverview(ctx);
    const first = document.querySelector('.overview-card');
    const more = document.querySelector('[data-overview-more]');
    more.focus();
    await loadOverview(ctx, { append: true });
    expect(new URL(ctx.deps.fetch.mock.calls[1][0], 'http://localhost').searchParams.get('cursor')).toBe('opaque+/=');
    expect(document.querySelector('.overview-card')).toBe(first);
    expect(document.querySelectorAll('.overview-card')).toHaveLength(2);
    expect(document.activeElement).toBe(more);
    expect(more.hidden).toBe(false);
    expect(more.getAttribute('aria-disabled')).toBe('true');
  });

  it('rejects stale fleet pages across A-B-A and workspace reset, with local retry', async () => {
    const ctx = evidenceFixture();
    const old = deferred();
    ctx.deps.fetch.mockReturnValueOnce(old.promise);
    const pending = loadOverview(ctx);
    invalidateEvidenceViews(ctx);
    ctx.state.activeTerrarium = 'b';
    invalidateEvidenceViews(ctx);
    ctx.state.activeTerrarium = 'arbitrary-a';
    ctx.deps.fetch.mockResolvedValueOnce(response(page([enclosure('new')])));
    await loadOverview(ctx);
    old.resolve(response(page([enclosure('old')])));
    await pending;
    expect(document.querySelector('[data-enclosure="old"]')).toBeNull();
    expect(document.querySelector('[data-enclosure="new"]')).not.toBeNull();
    ctx.deps.fetch.mockRejectedValueOnce(new Error('Source unavailable'));
    await loadOverview(ctx);
    expect(document.getElementById('overview-status').getAttribute('role')).toBe('alert');
    expect(document.querySelector('[data-overview-refresh]')).not.toBeNull();
  });

  it('escapes names and rejects unsafe media URLs', () => {
    const ctx = evidenceFixture();
    const item = enclosure();
    item.terrarium.name = '<script>alert(1)</script>';
    item.camera.media = { thumbnail_url: '//evil.test/image', original_url: 'javascript:alert(1)' };
    const html = overviewCard(ctx, item, 'UTC');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('src=');
    expect(html).not.toContain('data-evidence-original');
  });

  it('keeps checklist failure local and offers a working retry without clearing fleet cards', async () => {
    const ctx = evidenceFixture();
    initOnboarding(ctx);
    setupOnboardingChecklistControls();
    ctx.deps.fetch.mockResolvedValue(response(page([enclosure()])));
    await loadOverview(ctx);
    globalThis.fetch.mockResolvedValueOnce(response({}, 503));
    await loadOnboardingChecklist();
    expect(document.getElementById('onboarding-checklist-card').hidden).toBe(false);
    expect(document.querySelector('[data-checklist-retry]')).not.toBeNull();
    expect(document.querySelector('.overview-card')).not.toBeNull();
    globalThis.fetch.mockResolvedValueOnce(response({ summary: { status: 'complete' }, items: [] }));
    document.querySelector('[data-checklist-retry]').click();
    await vi.waitFor(() => expect(document.getElementById('onboarding-checklist-card').hidden).toBe(true));
    expect(document.querySelector('.overview-card')).not.toBeNull();
  });

  it('invokes data report download modal on each active terrarium card and triggers download', async () => {
    const ctx = evidenceFixture();
    document.body.insertAdjacentHTML('beforeend', `
      <div id="overview-data-report-modal" class="benchmark-modal" hidden>
        <h3 id="overview-data-report-title"></h3>
        <button id="overview-data-report-close"></button>
        <select id="overview-report-timeframe"><option value="30" selected>30 days</option></select>
        <input type="checkbox" id="chk-overview-report-baseline" checked>
        <input type="checkbox" id="chk-overview-report-logs" checked>
        <input type="checkbox" id="chk-overview-report-telemetry" checked>
        <button id="overview-data-report-cancel"></button>
        <button id="btn-download-overview-report"></button>
      </div>
    `);
    bindOverview(ctx);
    ctx.deps.fetch.mockResolvedValue(response(page([enclosure('active-habitat')])));
    await loadOverview(ctx);
    const reportBtn = document.querySelector('[data-overview-report]');
    expect(reportBtn).not.toBeNull();
    expect(reportBtn.textContent).toContain('Data Report');
    expect(reportBtn.dataset.terrarium).toBe('active-habitat');

    // Clicking opens the modal
    reportBtn.click();
    const modal = document.getElementById('overview-data-report-modal');
    expect(modal.hidden).toBe(false);
    expect(document.getElementById('overview-data-report-title').textContent).toContain('active-habitat');
    expect(document.getElementById('overview-report-timeframe')).not.toBeNull();
    expect(document.getElementById('chk-overview-report-baseline').checked).toBe(true);

    // Clicking download triggers the api call
    ctx.deps.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ markdown: '# Active Habitat Report' })
    });
    ctx.deps.apiPathForTerrarium = (url, tid) => `${url}&terrarium=${tid}`;
    const downloadBtn = document.getElementById('btn-download-overview-report');
    downloadBtn.click();
    await vi.waitFor(() => expect(ctx.actions.showToast).toHaveBeenCalledWith('Data Report downloaded.', 'success'));
    expect(modal.hidden).toBe(true);
  });

  it('supports granular sections, custom date range, and preference persistence on overview report modal', async () => {
    const ctx = evidenceFixture();
    document.body.innerHTML = `
      <div id="tab-overview">
        <button data-overview-report data-terrarium="habitat-1" data-terrarium-name="Habitat 1">Data Report</button>
      </div>
      <div id="overview-data-report-modal" class="benchmark-modal" hidden>
        <h3 id="overview-data-report-title"></h3>
        <button id="overview-data-report-close"></button>
        <select id="overview-report-timeframe">
          <option value="30">30 days</option>
          <option value="90">90 days</option>
          <option value="365">1 year</option>
          <option value="custom">Custom date range</option>
        </select>
        <div id="overview-report-custom-range" hidden>
          <input type="date" id="overview-report-start-date" value="2026-08-01">
          <input type="date" id="overview-report-end-date" value="2026-08-15">
        </div>
        <input type="checkbox" id="chk-overview-report-targets" checked>
        <input type="checkbox" id="chk-overview-report-schedules" checked>
        <input type="checkbox" id="chk-overview-report-residents" checked>
        <input type="checkbox" id="chk-overview-report-profiles" checked>
        <input type="checkbox" id="chk-overview-report-notes" checked>
        <input type="checkbox" id="chk-overview-report-weights" checked>
        <input type="checkbox" id="chk-overview-report-sensors" checked>
        <input type="checkbox" id="chk-overview-report-plants" checked>
        <input type="checkbox" id="chk-overview-report-cleanup-crew" checked>
        <input type="checkbox" id="chk-overview-report-substrate" checked>
        <button id="overview-data-report-cancel"></button>
        <button id="btn-download-overview-report"></button>
      </div>
    `;
    localStorage.setItem('gaia:data-report-sections:habitat-1', JSON.stringify({ targets: true, notes: false, sensors: false }));
    bindOverview(ctx);

    const reportBtn = document.querySelector('[data-overview-report]');
    reportBtn.click();

    // Preferences restored on open
    expect(document.getElementById('chk-overview-report-targets').checked).toBe(true);
    expect(document.getElementById('chk-overview-report-notes').checked).toBe(false);
    expect(document.getElementById('chk-overview-report-sensors').checked).toBe(false);

    // Custom date range toggling
    const timeframeSelect = document.getElementById('overview-report-timeframe');
    const customRange = document.getElementById('overview-report-custom-range');
    expect(customRange.hidden).toBe(true);
    timeframeSelect.value = 'custom';
    timeframeSelect.dispatchEvent(new Event('change'));
    expect(customRange.hidden).toBe(false);

    // Invalid custom range validation
    document.getElementById('overview-report-start-date').value = '2026-08-20';
    document.getElementById('overview-report-end-date').value = '2026-08-10';
    ctx.deps.fetch = vi.fn();
    document.getElementById('btn-download-overview-report').click();
    expect(ctx.actions.showToast).toHaveBeenCalledWith('Choose a valid start and end date for the report (up to 366 days).', 'error');
    expect(ctx.deps.fetch).not.toHaveBeenCalled();

    // Valid custom range download and section persistence
    document.getElementById('overview-report-start-date').value = '2026-08-01';
    document.getElementById('overview-report-end-date').value = '2026-08-15';
    document.getElementById('chk-overview-report-weights').checked = false;
    ctx.deps.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ markdown: '# Custom Report' }) });
    ctx.deps.apiPathForTerrarium = (url, tid) => `${url}&terrarium=${tid}`;
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');

    document.getElementById('btn-download-overview-report').click();
    await vi.waitFor(() => expect(ctx.actions.showToast).toHaveBeenCalledWith('Data Report downloaded.', 'success'));

    const calledUrl = new URL(ctx.deps.fetch.mock.calls[0][0], 'http://localhost');
    const params = Object.fromEntries(calledUrl.searchParams);
    expect(params.startDate).toBe('2026-08-01');
    expect(params.endDate).toBe('2026-08-15');
    expect(params.targets).toBe('true');
    expect(params.notes).toBe('false');
    expect(params.weights).toBe('false');
    expect(setItemSpy).toHaveBeenCalledWith('gaia:data-report-sections:habitat-1', expect.stringContaining('"weights":false'));
  });

  it('handles Escape key to close overview report modal and restores focus to triggering button', async () => {
    const ctx = evidenceFixture();
    document.body.innerHTML = `
      <div id="tab-overview">
        <button data-overview-report data-terrarium="habitat-1" data-terrarium-name="Habitat 1" id="trigger-btn">Data Report</button>
      </div>
      <div id="overview-data-report-modal" class="benchmark-modal" hidden>
        <h3 id="overview-data-report-title"></h3>
        <button id="overview-data-report-close"></button>
        <select id="overview-report-timeframe"><option value="30">30 days</option></select>
        <button id="overview-data-report-cancel"></button>
      </div>
    `;
    bindOverview(ctx);
    const triggerBtn = document.getElementById('trigger-btn');
    triggerBtn.focus();
    triggerBtn.click();

    const modal = document.getElementById('overview-data-report-modal');
    expect(modal.hidden).toBe(false);

    // Escape closes modal and returns focus
    modal.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(modal.hidden).toBe(true);
    expect(document.activeElement).toBe(triggerBtn);
  });

  it('traps Tab key focus inside overview report modal', async () => {
    const ctx = evidenceFixture();
    document.body.innerHTML = `
      <div id="tab-overview">
        <button data-overview-report data-terrarium="habitat-1" data-terrarium-name="Habitat 1">Data Report</button>
      </div>
      <div id="overview-data-report-modal" class="benchmark-modal" hidden>
        <button id="overview-data-report-close">Close</button>
        <select id="overview-report-timeframe"><option value="30">30 days</option></select>
        <button id="overview-data-report-cancel">Cancel</button>
      </div>
    `;
    bindOverview(ctx);
    const triggerBtn = document.querySelector('[data-overview-report]');
    triggerBtn.click();

    const modal = document.getElementById('overview-data-report-modal');
    const closeBtn = document.getElementById('overview-data-report-close');
    const cancelBtn = document.getElementById('overview-data-report-cancel');

    // Focus last element, Tab should wrap to first element
    cancelBtn.focus();
    const tabEvent = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    modal.dispatchEvent(tabEvent);
    expect(tabEvent.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(closeBtn);

    // Focus first element, Shift+Tab should wrap to last element
    closeBtn.focus();
    const shiftTabEvent = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true });
    modal.dispatchEvent(shiftTabEvent);
    expect(shiftTabEvent.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(cancelBtn);
  });

  it('shows the large decorative Gaia mark while the fleet loads and clears it on success', async () => {
    const ctx = evidenceFixture();
    const pending = deferred();
    ctx.deps.fetch.mockReturnValueOnce(pending.promise);
    const load = loadOverview(ctx);
    await vi.waitFor(() => expect(ctx.deps.fetch).toHaveBeenCalledOnce());
    const mark = document.querySelector('#overview-grid .evidence-loading-mark');
    expect(mark).not.toBeNull();
    expect(mark.getAttribute('src')).toBe('/assets/brand/gaia-full.svg');
    expect(mark.getAttribute('alt')).toBe('');
    expect(mark.getAttribute('aria-hidden')).toBe('true');
    expect(document.querySelector('#overview-grid').textContent).toContain('Loading enclosures');
    // The region announces a neutral loading status, never an error, and the mark stays out of it.
    expect(document.getElementById('overview-status').getAttribute('role')).toBe('status');
    expect(document.querySelector('#overview-grid [role="alert"]')).toBeNull();
    pending.resolve(response(page([enclosure()])));
    await load;
    expect(document.querySelector('#overview-grid .evidence-loading-mark')).toBeNull();
    expect(document.querySelector('.overview-card')).not.toBeNull();
    expect(document.getElementById('overview-status').getAttribute('role')).toBe('status');
  });

  it('re-shows the loading mark on a later enclosure load', async () => {
    const ctx = evidenceFixture();
    ctx.deps.fetch.mockResolvedValue(response(page([enclosure()])));
    await loadOverview(ctx);
    expect(document.querySelector('.overview-card')).not.toBeNull();
    const second = deferred();
    ctx.deps.fetch.mockReturnValueOnce(second.promise);
    const pending = loadOverview(ctx);
    await vi.waitFor(() => expect(document.querySelector('.evidence-loading-mark')).not.toBeNull());
    second.resolve(response(page([enclosure('second-enclosure')])));
    await pending;
    expect(document.querySelector('.evidence-loading-mark')).toBeNull();
    expect(document.querySelector('[data-enclosure="second-enclosure"]')).not.toBeNull();
  });

  it('does not persist the loading mark into the failed overview state', async () => {
    const ctx = evidenceFixture();
    ctx.deps.fetch.mockRejectedValueOnce(new Error('Source unavailable'));
    await loadOverview(ctx);
    expect(document.querySelector('#overview-grid .evidence-loading-mark')).toBeNull();
    expect(document.querySelector('.evidence-loading')).toBeNull();
    const status = document.getElementById('overview-status');
    expect(status.getAttribute('role')).toBe('alert');
    expect(status.textContent).toContain('Source unavailable');
    expect(document.querySelector('[data-overview-refresh]')).not.toBeNull();
  });
});
