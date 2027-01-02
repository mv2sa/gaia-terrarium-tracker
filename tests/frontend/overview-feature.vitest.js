import { afterEach, describe, expect, it, vi } from 'vitest';
import { bindOverview, loadOverview, overviewCard } from '../../public/app/features/overview/index.js';
import { invalidateEvidenceViews } from '../../public/app/features/evidence/paging.js';
import { deferred, enclosure, evidenceFixture, response, stamp } from './evidence-fixture.js';
import { init as initOnboarding, loadOnboardingChecklist, setupOnboardingChecklistControls } from '../../public/app/features/onboarding/index.js';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const page = (items, next_cursor = null) => ({ scope: 'installation', checked_at: stamp, timezone: 'UTC', items, next_cursor });

describe('fleet overview', () => {
  it.each(['sensors', 'camera', 'targets'])('requires an explicit recognized %s status only on recovery', async source => {
    const ctx = evidenceFixture();
    for (const value of [undefined, null, {}, [], { status: '' }, { status: 'future' }, { status: ['ok'] }]) {
      const sibling = enclosure('sibling-zone');
      sibling[source] = value;
      ctx.deps.fetch.mockResolvedValue(response(page([enclosure(), sibling])));
      expect(await loadOverview(ctx)).toBe(source === 'targets' && value === null ? undefined : true);
      expect(await loadOverview(ctx, { verifyRestore: true })).toBe(false);
    }
    const ready = enclosure();
    ready[source].status = 'available';
    ctx.deps.fetch.mockResolvedValue(response(page([ready])));
    expect(await loadOverview(ctx, { verifyRestore: true })).toBe(true);
  });

  it.each(['sensors', 'camera', 'targets', 'config'])('requires a complete sibling %s read only for verified restore', async source => {
    const ctx = evidenceFixture();
    const sibling = enclosure('sibling-zone');
    if (source === 'config') sibling.sensors.overview = { status: 'unavailable', error: { code: 'OVERVIEW_CONFIG_UNAVAILABLE' } };
    else sibling[source] = { status: source === 'targets' ? 'partial' : source === 'camera' ? 'unavailable' : 'error' };
    ctx.deps.fetch.mockResolvedValue(response(page([enclosure(), sibling])));
    expect(await loadOverview(ctx)).toBe(true);
    expect(await loadOverview(ctx, { verifyRestore: true })).toBe(false);
    expect(document.querySelectorAll('.overview-card')).toHaveLength(2);
    expect(document.querySelector('[data-overview-source-retry]') !== null).toBe(source !== 'config');
    ctx.deps.fetch.mockResolvedValue(response(page([enclosure(), enclosure('sibling-zone')])));
    expect(await loadOverview(ctx, { verifyRestore: true })).toBe(true);
    expect(document.querySelector('[data-overview-source-retry]')).toBeNull();
  });

  it('accepts legitimately empty or unconfigured fleet evidence during verified restore', async () => {
    const ctx = evidenceFixture();
    const item = enclosure();
    item.sensors = { status: 'not_configured', probes: [] };
    item.targets = { status: 'empty' };
    item.camera = { status: 'missing' };
    ctx.deps.fetch.mockResolvedValue(response(page([item])));
    expect(await loadOverview(ctx, { verifyRestore: true })).toBe(true);
    ctx.deps.fetch.mockResolvedValue(response(page([])));
    expect(await loadOverview(ctx, { verifyRestore: true })).toBe(true);
  });

  it('keeps stale and missing camera evidence visible without a replacement metadata disclosure', () => {
    const ctx = evidenceFixture();
    const item = enclosure();
    item.camera.freshness = 'stale';
    const card = document.createElement('div');
    card.innerHTML = overviewCard(ctx, item, 'UTC');
    const camera = card.querySelector('.overview-camera');
    expect(camera.textContent).toContain('Older source time');
    expect(camera.querySelector('details')).toBeNull();
    expect(camera.querySelector('[data-evidence-original]').getAttribute('aria-label')).toContain('File modified');
    item.camera = { status: 'unavailable', freshness: 'missing' };
    card.innerHTML = overviewCard(ctx, item, 'UTC');
    expect(card.querySelector('.overview-camera').textContent).toContain('Unavailable');
    expect(card.querySelector('.overview-camera').textContent).toContain('No camera preview available');
    expect(card.querySelector('.overview-camera').textContent).toContain('Not recorded');
    expect(card.querySelector('.overview-camera details')).toBeNull();
  });
  it('places the camera first after the enclosure heading in reading and keyboard order', () => {
    const ctx = evidenceFixture();
    const card = document.createElement('div');
    card.innerHTML = overviewCard(ctx, enclosure(), 'UTC');
    expect([...card.querySelector('.overview-card-body').children].map(section => section.className)).toEqual(['overview-camera', 'overview-sensors']);
    expect(card.querySelector('.overview-card-heading').nextElementSibling).toBe(card.querySelector('.overview-card-body'));
  });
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

  it.each([['day', 'Night'], ['night', 'Day']])('keeps a cleared %s humidity band empty in older Overview responses', async (cleared, inherited) => {
    const ctx = evidenceFixture();
    const item = enclosure();
    item.targets.values = { humidity: { min_pct: 0, max_pct: 75 }, [`humidity_${cleared}`]: null };
    ctx.deps.fetch.mockResolvedValue(response(page([item])));
    await loadOverview(ctx);
    const rows = document.querySelectorAll('.overview-targets dl > div');
    expect([...rows].map(row => row.textContent)).toEqual([`${inherited} humidity0% – 75%`]);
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

  it.each(['real', 'installation', undefined])('requires a Demo fleet before displaying %s data in Demo', async scope => {
    const ctx = evidenceFixture();
    ctx.state.demoModeActive = true;
    ctx.deps.fetch.mockResolvedValueOnce(response({ ...page([enclosure('private')]), scope }))
      .mockResolvedValueOnce(response({ ...page([enclosure('sample')]), scope: 'demo' }));
    await loadOverview(ctx);
    expect(document.getElementById('overview-status').getAttribute('role')).toBe('alert');
    expect(document.querySelector('[data-enclosure="private"]')).toBeNull();
    await loadOverview(ctx);
    expect(document.querySelector('[data-enclosure="sample"]')).not.toBeNull();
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
    const camera = document.querySelector('.overview-camera');
    const photo = camera.querySelector('[data-evidence-original]');
    expect(camera.querySelector('details')).toBeNull();
    expect(camera.textContent).not.toContain('Photo details');
    expect(camera.textContent).toContain('Time unknown');
    expect(photo.getAttribute('aria-label')).toContain('File modified');
    expect(photo.dataset.caption).toContain('File modified');
    expect(document.querySelector('.overview-targets')).not.toBeNull();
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

  it('retires the checklist for an established registry without clearing current source warnings', async () => {
    const ctx = evidenceFixture();
    ctx.state.registryReadinessKnown = true;
    ctx.state.registryNeedsSetup = false;
    ctx.state.registryReadinessScope = 'real';
    ctx.state.registryReadinessGeneration = 1;
    ctx.state.terrariumsRegistry = [{ id: 'arbitrary-a', role: 'animal' }];
    initOnboarding(ctx);
    setupOnboardingChecklistControls();
    const item = enclosure();
    item.camera.status = 'unavailable';
    item.targets.status = 'unavailable';
    ctx.deps.fetch.mockResolvedValue(response(page([item])));
    await loadOverview(ctx);
    globalThis.fetch.mockRejectedValue(new Error('retired checklist source must not be requested'));
    await loadOnboardingChecklist();
    expect(document.getElementById('onboarding-checklist-card').hidden).toBe(true);
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(document.querySelector('.overview-card')).not.toBeNull();
    expect(document.querySelector('.overview-camera .evidence-source-state').textContent).toBe('Unavailable');
    expect(document.querySelector('[data-overview-source-retry]')).not.toBeNull();
  });

  it('uses a header-bound native Reports href and delegates guarded navigation without generating', async () => {
    const ctx = evidenceFixture();
    ctx.actions.openReports = vi.fn(async () => true);
    bindOverview(ctx);
    ctx.deps.fetch.mockResolvedValue(response(page([enclosure('active-habitat')])));
    await loadOverview(ctx);
    const link = document.querySelector('[data-scoped-view="tab-reports"]');
    expect(link.tagName).toBe('A');
    const query = new URL(link.href).searchParams;
    expect(query.get('tab')).toBe('tab-reports');
    expect(query.get('terrarium')).toBe('active-habitat');
    expect(query.has('reportScope')).toBe(false);
    expect(query.get('date')).toBe(ctx.state.selectedDate);
    link.click();
    await vi.waitFor(() => expect(ctx.actions.openReports).toHaveBeenCalledWith('active-habitat'));
    expect(ctx.deps.switchActiveTerrarium).not.toHaveBeenCalled();
    expect(ctx.deps.switchTab).not.toHaveBeenCalled();
    expect(ctx.state.activeTerrarium).toBe('arbitrary-a');
    expect(ctx.deps.fetch).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(document.getElementById('tab-reports-heading'));
    expect(document.querySelector('#overview-data-report-modal')).toBeNull();
  });

  it('preserves the Overview trigger focus when guarded Reports navigation is declined', async () => {
    const ctx = evidenceFixture();
    ctx.actions.openReports = vi.fn(async () => false);
    bindOverview(ctx);
    ctx.deps.fetch.mockResolvedValue(response(page([enclosure()])));
    await loadOverview(ctx);
    const link = document.querySelector('[data-scoped-view="tab-reports"]');
    link.focus();
    link.click();
    await vi.waitFor(() => expect(ctx.actions.openReports).toHaveBeenCalledOnce());
    expect(document.activeElement).toBe(link);
    expect(ctx.deps.switchActiveTerrarium).not.toHaveBeenCalled();
  });

  it.each([{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }])('preserves native Reports links for modified/non-primary activation %j', async modifiers => {
    const ctx = evidenceFixture();
    ctx.actions.openReports = vi.fn();
    bindOverview(ctx);
    ctx.deps.fetch.mockResolvedValue(response(page([enclosure()])));
    await loadOverview(ctx);
    const event = new MouseEvent('click', { bubbles: true, cancelable: true, ...modifiers });
    const link = document.querySelector('[data-scoped-view="tab-reports"]');
    link.href = '#native-reports'; // jsdom supports hash navigation; the handler must still leave it native.
    link.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(ctx.actions.openReports).not.toHaveBeenCalled();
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
    expect(mark.hasAttribute('aria-hidden')).toBe(false);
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

  it('retains the settled cards without a branding interruption on same-context refresh', async () => {
    const ctx = evidenceFixture();
    ctx.deps.fetch.mockResolvedValue(response(page([enclosure()])));
    await loadOverview(ctx);
    expect(document.querySelector('.overview-card')).not.toBeNull();
    const second = deferred();
    ctx.deps.fetch.mockReturnValueOnce(second.promise);
    const pending = loadOverview(ctx);
    expect(document.querySelector('.overview-card')).not.toBeNull();
    expect(document.querySelector('.evidence-loading-mark')).toBeNull();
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
