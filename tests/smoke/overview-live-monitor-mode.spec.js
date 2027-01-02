const fs = require('fs');
const path = require('path');
const { expect, test } = require('./smoke-server-fixture');

const stamp = '2026-07-10T12:00:00Z';
const media = { id: 'fixture', thumbnail_url: '/assets/brand/gaia-compact.svg', original_url: '/assets/brand/gaia-full.svg' };
const liveFrame = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'demo', 'arcadia', 'media', 'arcadia-overview-night.jpg'));

function enclosure(n) {
  return { id: `monitor-${n}`, name: `Monitor enclosure ${n}`, icon: '🦎', theme: 'tropical', has_camera: true, has_live_camera: true, has_sensors: true };
}

function overviewPayload(count) {
  return {
    scope: 'installation',
    checked_at: stamp,
    timezone: 'UTC',
    next_cursor: null,
    items: Array.from({ length: count }, (_, index) => ({
      terrarium: enclosure(index),
      sensors: { status: 'available', source: 'pi', checked_at: stamp, live_basis: 'live', observed_at: stamp, probes: [] },
      targets: { status: 'available', source: 'saved_baseline', values: {} },
      camera: { status: 'available', source: 'pi', checked_at: stamp, source_time: stamp, timestamp_basis: 'filesystem_mtime', freshness: 'fresh', media }
    }))
  };
}

async function installFixture(page, { enabled }) {
  const errors = [];
  const liveRequests = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  await page.route(/^https?:\/\/(?!(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)).+/, route => route.abort('blockedbyclient'));
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  await page.route('https://fonts.gstatic.com/**', route => route.fulfill({ contentType: 'font/woff2', body: Buffer.alloc(0) }));
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    const json = (value, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
    if (url.pathname === '/api/live-monitor-mode') return json({ enabled });
    if (/^\/api\/cameras\/[^/]+\/live$/.test(url.pathname)) {
      liveRequests.push(url.href);
      return route.fulfill({ status: 200, contentType: 'image/jpeg', body: liveFrame });
    }
    if (url.pathname === '/api/auth/status') return json({ enabled: false, authenticated: false, configured: false, role: 'owner' });
    if (url.pathname === '/api/demo/status') return json({ provisioned: false, terrariumId: enclosure(0).id });
    if (url.pathname === '/api/terrariums') return json({ scope: 'real', default_terrarium: enclosure(0).id, terrariums: [enclosure(0)] });
    if (url.pathname === '/api/config') return json({ temperatureUnit: 'c' });
    if (url.pathname === '/api/sensors/map') return json({ probes: [] });
    if (url.pathname === '/api/sensors/latest') return json({ contract_version: 'sensor-telemetry-v2', probe_series: [] });
    if (url.pathname === '/api/setup-checks') return json({ live_checks_performed: true, overall_status: 'ok', global_checks: [], terrariums: [] });
    if (url.pathname === '/api/onboarding-checklist') return json({ summary: { status: 'complete' }, items: [] });
    if (url.pathname === '/api/caretaker-note') return json({ note: '' });
    if (url.pathname === '/api/overview') return json(overviewPayload(4));
    return json({});
  });
  return { errors, liveRequests };
}

async function liveStatusSnapshot(page, selector) {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { root } = await cdp.send('DOM.getDocument');
    const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
    const { nodes } = await cdp.send('Accessibility.getPartialAXTree', { nodeId });
    const region = nodes[0];
    expect(region.ignored).toBe(false);
    expect(region.role.value).toBe('status');
    expect(region.properties.find(p => p.name === 'live')?.value.value).toBe('polite');
    return { backendNodeId: region.backendDOMNodeId, role: region.role.value, live: 'polite', content: await page.locator(selector).ariaSnapshot() };
  } finally {
    await cdp.detach();
  }
}

for (const source of ['camera', 'passkey', 'toast']) {
  test(`a primed live region precedes the ${source} result`, async ({ page }, info) => {
    const { liveRequests } = await installFixture(page, { enabled: false });
    const writes = [];
    await page.route('**/api/cameras/*/config*', route => {
      if (route.request().method() !== 'GET') writes.push(route.request().method());
      return route.fulfill({ headers: { 'X-Camera-Revision': 'synthetic' }, json: {
        configured: true, host: '192.168.1.50', port: 443, channel: 0, username: 'synthetic', hasPassword: true,
        pinnedFingerprint: 'a'.repeat(64), snapshotQuality: '720p'
      } });
    });
    const section = source === 'passkey' ? 'data-support&section=passkeys-section' : 'setup-hardware&section=live-camera-section';
    await page.goto(`/?tab=tab-settings&settings=${section}`);
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    const selector = source === 'passkey' ? '#passkeys-enroll-result' : source === 'camera' ? '#live-camera-status' : '.toast.info';
    if (source === 'passkey') {
      await page.evaluate(async () => {
        const { appState } = await import('/app/app-state.js');
        appState.auth = { role: 'owner', userId: 'synthetic', enabled: true, authenticated: true };
        const passkeys = await import('/app/features/settings/passkeys.js');
        await passkeys.loadPasskeyCapability({ importDomain: async () => ({
          fetchPasskeyCapability: async () => ({ available: true, registrationEnabled: true, secureContextEligible: true })
        }) });
        window.enrollFixture = () => passkeys.enrollPasskeyFromSettings({ importDomain: async () => ({
          enrollPasskey: async () => ({ ok: true })
        }) });
      });
      const toggle = page.locator('#passkeys-section .settings-section-toggle');
      if (await toggle.count() && await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
      await expect(page.locator('#btn-passkeys-enroll')).toBeVisible();
    } else {
      await expect(page.locator('#btn-live-camera-save')).toBeEnabled();
    }
    const owner = page.locator(selector);
    await page.evaluate(({ selector, source }) => {
      window.publications = [];
      const sample = () => {
        const node = document.querySelector(selector);
        if (node) window.publications.push({ text: node.textContent.trim(), exposed: node.checkVisibility() && !node.closest('[hidden], [aria-hidden="true"], [inert]') });
      };
      if (source === 'toast') {
        const frames = [];
        const original = window.requestAnimationFrame;
        window.requestAnimationFrame = callback => frames.push(callback);
        window.step = () => frames.splice(0).forEach(fn => fn(performance.now()));
        window.showToast('Standalone result', 'info');
        window.restoreFrames = () => { window.requestAnimationFrame = original; };
      }
      const node = document.querySelector(selector);
      new MutationObserver(sample).observe(node, { subtree: true, childList: true, characterData: true });
      sample();
    }, { selector, source });
    const before = await liveStatusSnapshot(page, selector);
    expect(before.content).toContain('status');
    expect(await owner.textContent()).toBe('');
    if (source === 'toast') {
      await page.evaluate(() => window.step());
      expect(await owner.textContent()).toBe('');
      await page.evaluate(() => { window.restoreFrames(); window.step(); });
    } else {
      expect(writes).toEqual([]);
      if (source === 'camera') await page.locator('#btn-live-camera-save').click();
      else await page.evaluate(() => window.enrollFixture());
    }
    const expected = source === 'camera' ? 'Live camera settings saved.' : source === 'toast' ? 'Standalone result' : 'Passkey enrolled on this device';
    await expect(owner).toContainText(expected);
    const after = await liveStatusSnapshot(page, selector);
    const changes = await page.evaluate(() => window.publications);
    await info.attach('Live region lifecycle', { body: JSON.stringify({ before, changes, after }), contentType: 'application/json' });
    expect(after.backendNodeId).toBe(before.backendNodeId);
    expect(after.content).toContain(expected);
    expect(changes[0]).toEqual({ text: '', exposed: true });
    expect(changes.filter(row => row.text.includes(expected) && row.exposed)).toHaveLength(1);
    await expect(page.locator('[role=status], [role=alert], [aria-live=polite], [aria-live=assertive]').filter({ hasText: expected })).toHaveCount(1);
    expect(writes).toEqual(source === 'camera' ? ['PUT'] : []);
    expect(liveRequests).toEqual([]);
  });
}

async function visibility(page, hidden) {
  await page.evaluate(value => {
    Object.defineProperties(document, {
      hidden: { configurable: true, value },
      visibilityState: { configurable: true, value: value ? 'hidden' : 'visible' }
    });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}

test('MS-54 refreshes all 30 loaded enclosures atomically and keeps the later feed and focus', async ({ page }) => {
  const f = await installFixture(page, { enabled: true });
  await page.clock.install();
  let version = 0, fail = false;
  const cursors = [];
  await page.route(url => url.pathname === '/api/overview', route => {
    const query = new URL(route.request().url()).searchParams;
    expect(query.has('terrarium')).toBe(false);
    expect(query.get('limit')).toBe('24');
    const cursor = query.get('cursor');
    cursors.push(cursor);
    if (cursor && fail) return route.fulfill({ json: { items: null } });
    const fleet = overviewPayload(30);
    fleet.items = cursor ? fleet.items.slice(24) : fleet.items.slice(0, 24);
    fleet.next_cursor = cursor ? null : `opaque+/${version}`;
    for (const { terrarium } of fleet.items) {
      terrarium.name += ` · ${version}`;
      terrarium.has_live_camera = terrarium.id === 'monitor-29';
    }
    fleet.items[0].sensors.probes = [{ label: 'Canopy', temperature_c: 23, observed_at: stamp, freshness: 'fresh', live_basis: 'live' }];
    return route.fulfill({ json: fleet });
  });
  await page.goto('/?tab=tab-overview');
  const cards = page.locator('#overview-grid .overview-card');
  const last = page.locator('[data-enclosure="monitor-29"]');
  const more = page.locator('[data-overview-more]');
  await expect(cards).toHaveCount(24);
  await more.click();
  await expect(cards).toHaveCount(30);
  await expect(last.locator('[data-overview-live-badge]')).toBeVisible();
  await last.locator('summary').click();
  const link = last.locator('[data-scoped-view="tab-trends"]');
  await link.focus();
  for (version of [1, 2, 3, 4]) {
    fail = version === 2 || version === 3;
    await page.clock.fastForward(60001);
    await expect.poll(() => cursors.at(-1)).toBe(`opaque+/${version}`);
    await expect(page.locator('[data-overview-refresh]')).not.toHaveAttribute('aria-disabled', 'true');
    await expect(cards).toHaveCount(30);
    const shown = fail ? 1 : version;
    await expect(cards.first().locator('h3')).toContainText(`· ${shown}`);
    await expect(cards.first().locator('.overview-probe p')).toContainText(fail ? 'Last probe reading' : 'Live probe');
    await expect(page.locator('#overview-status')).toHaveAttribute('role', fail ? 'alert' : 'status');
    await expect(page.locator('[data-overview-refresh]')).toBeVisible({ visible: fail });
    await expect(last.locator('h3')).toContainText(`· ${shown}`);
    await expect(last.locator('details')).toHaveAttribute('open', '');
    await expect(link).toBeFocused();
    await expect(last.locator('[data-overview-live-badge]')).toBeVisible();
    expect(f.liveRequests.every(url => url.includes('/monitor-29/live'))).toBe(true);
  }
  expect(f.errors).toEqual([]);
});

test('MS-54 counts displayed frames, retires hidden reads and resumes only eligible cameras', async ({ page }) => {
  await installFixture(page, { enabled: true });
  await page.clock.install();
  let configured = true;
  const held = Promise.withResolvers(), started = Promise.withResolvers();
  let hold = false, checks = 0, frames = 0;
  await page.route(url => url.pathname === '/api/overview', async route => {
    checks++;
    const fleet = overviewPayload(1);
    fleet.items[0].terrarium.has_live_camera = configured;
    if (hold) { started.resolve(); await held.promise; }
    await route.fulfill({ json: fleet });
  });
  const first = Promise.withResolvers();
  await page.route('**/api/cameras/*/live?*', async route => {
    if (++frames === 1) await first.promise;
    await route.fulfill({ contentType: 'image/jpeg', body: liveFrame });
  });
  await page.goto('/?tab=tab-overview');
  const bar = page.locator('#overview-monitor-text');
  await expect.poll(() => frames).toBe(1);
  expect(await bar.innerText()).not.toMatch(/\b1 live\b/);
  first.resolve();
  await expect(bar).toHaveText('Live monitor mode · 1 live');
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await expect(page.locator('[data-overview-live-badge]')).toBeHidden();
  expect(await bar.innerText()).not.toMatch(/\b1 live\b/);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('[data-overview-live-badge]')).toBeVisible();
  hold = true;
  await page.clock.fastForward(60001);
  await started.promise;
  await visibility(page, true);
  await expect(page.locator('[data-overview-refresh]')).not.toHaveAttribute('aria-disabled', 'true');
  hold = false;
  const before = checks;
  const suspended = frames;
  await page.clock.fastForward(120001);
  expect(checks).toBe(before);
  expect(frames).toBe(suspended);
  await visibility(page, false);
  await expect(page.locator('[data-overview-live-badge]')).toBeVisible();
  held.resolve();
  await page.clock.fastForward(60001);
  await expect.poll(() => checks).toBe(before + 2);
  configured = false;
  await expect(page.locator('[data-overview-refresh]')).not.toHaveAttribute('aria-disabled', 'true');
  await page.clock.fastForward(60001);
  await expect(page.locator('[data-overview-live]')).toHaveCount(0);
  await expect(bar).toContainText('no enclosure has a live camera');
  const retired = frames;
  await page.clock.fastForward(15000);
  expect(frames).toBe(retired);
});

test('MS-54 restores camera troubleshooting and retries the corrected camera after a saved change', async ({ page }) => {
  await installFixture(page, { enabled: true });
  let attempts = 0;
  const writes = [];
  await page.route(url => url.pathname === '/api/overview', route => route.fulfill({ json: overviewPayload(1) }));
  await page.route('**/api/cameras/*/live?*', route => {
    attempts++;
    return writes.length ? route.fulfill({ contentType: 'image/jpeg', body: liveFrame })
      : route.fulfill({ status: 409, json: { code: 'CAMERA_AUTH_REJECTED' } });
  });
  await page.route('**/api/cameras/*/config*', route => {
    const request = route.request();
    const url = new URL(request.url());
    expect(url.pathname).toBe('/api/cameras/monitor-0/config');
    expect(url.searchParams.has('terrarium')).toBe(false);
    if (request.method() === 'PUT') {
      writes.push({ revision: request.headers()['x-camera-revision'], username: request.postDataJSON().username });
    }
    return route.fulfill({ headers: { 'X-Camera-Revision': `fixture-${writes.length}` }, json: {
      configured: true, host: '192.168.1.45', port: 443, hasPassword: true, username: writes.length ? 'replacement' : 'example',
      pinnedFingerprint: 'a'.repeat(64), snapshotQuality: '720p'
    } });
  });
  await page.goto('/?tab=tab-overview');
  const troubleshoot = page.locator('[data-overview-live-troubleshoot]');
  await expect(troubleshoot).toBeVisible();
  await visibility(page, true);
  await visibility(page, false);
  await expect(page.locator('[data-overview-refresh]')).not.toHaveAttribute('aria-disabled', 'true');
  await expect(troubleshoot).toBeVisible();
  expect(attempts).toBe(1);
  await page.locator('[data-overview-live-settings]').click();
  const change = page.locator('#btn-live-camera-credentials-change');
  await change.click();
  await page.locator('#live-camera-password').fill('synthetic-draft');
  await page.locator('#btn-live-camera-password-clear').press('Enter');
  await expect(change).toBeFocused();
  await expect(page.locator('#live-camera-password')).toHaveValue('');
  expect(writes).toEqual([]);
  await change.click();
  await page.locator('#live-camera-username').fill('replacement');
  await page.locator('#live-camera-password').fill('synthetic-new');
  await page.locator('#btn-live-camera-save').click();
  await expect(page.locator('#live-camera-saved-username')).toHaveText('replacement');
  await page.locator('.tab-btn[data-tab="tab-overview"]').click();
  await expect(page.locator('[data-overview-live-badge]')).toBeVisible();
  await expect(troubleshoot).toBeHidden();
  expect(attempts).toBe(2);
  expect(writes).toEqual([{ revision: 'fixture-0', username: 'replacement' }]);
});

test('MS-54 and TB-06–07 keep real demo-prefixed cameras eligible and identify unavailable readings', async ({ page }) => {
  await installFixture(page, { enabled: false });
  const fleet = overviewPayload(2);
  const id = 'demo-real-enclosure';
  fleet.items[0].terrarium.id = id;
  fleet.items[0].sensors.overview = { mode: 'named', status: 'unavailable' };
  fleet.items[1].sensors.overview = { mode: 'named', status: 'missing', selected_probe: { label: 'Canopy' } };
  await page.route(url => url.pathname === '/api/terrariums', route => route.fulfill({
    json: { scope: 'real', default_terrarium: id, terrariums: fleet.items.map(item => item.terrarium) }
  }));
  await page.route(url => url.pathname === '/api/overview', route => route.fulfill({ json: { ...fleet, scope: 'real' } }));
  await page.route('**/api/cameras/*/config*', route => route.fulfill({
    headers: { 'X-Camera-Revision': 'fixture' }, json: { configured: false }
  }));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/?tab=tab-overview');
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await expect(page.locator('#overview-grid .overview-card')).toHaveCount(2);
  await expect(page.locator('#tab-overview')).not.toContainText('Latest sources, side by side');
  const missing = page.locator('.overview-sensors .evidence-missing');
  await expect(missing.first()).toHaveText('Selected reading unavailable. No historical reading shown.');
  await expect(missing.last()).toContainText('Selected probe Canopy unavailable.');
  await expect(page.locator(`[data-enclosure="${id}"] [data-overview-live]`)).toBeVisible();
  await page.setViewportSize({ width: 320, height: 844 });
  await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
  expect(await missing.first().evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await page.locator('.tab-btn[data-tab="tab-settings"]').click();
  await expect(page.locator('#live-camera-form')).not.toHaveAttribute('hidden', '');
  await expect(page.locator('#live-monitor-mode-toggle')).toBeEnabled();
});

test('MS-54 failed foreground retry keeps recorded cards, stops streams and recovers on success', async ({ page }) => {
  const f = await installFixture(page, { enabled: true });
  let failed = false;
  await page.route(url => url.pathname === '/api/overview', route => {
    const fleet = overviewPayload(1);
    fleet.items[0].sensors.status = 'unavailable';
    return route.fulfill({ json: failed ? { items: null } : fleet });
  });
  await page.goto('/?tab=tab-overview');
  const badge = page.locator('[data-overview-live-badge]');
  await expect(badge).toBeVisible();
  failed = true;
  await page.locator('[data-overview-source-retry]').click();
  await expect(page.locator('#overview-status')).toHaveAttribute('role', 'alert');
  await expect(page.locator('#overview-grid h3')).toHaveText('Monitor enclosure 0');
  await expect(badge).toBeHidden();
  await expect(page.locator('[data-overview-snapshot-frame]')).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.waitForLoadState('networkidle');
  await expect(badge).toBeHidden();
  failed = false;
  await page.locator('[data-overview-refresh]').press('Enter');
  await expect(page.locator('#tab-overview-heading')).toBeFocused();
  await expect(badge).toBeVisible();
  await expect(page.locator('#overview-monitor-text')).toHaveText('Live monitor mode · 1 live');
  expect(f.errors).toEqual([]);
});

test('MS-54 trusts Demo scope even with an ordinary ID and refuses real fleet data', async ({ page }) => {
  const f = await installFixture(page, { enabled: true });
  const fleet = overviewPayload(1);
  const id = fleet.items[0].terrarium.id;
  const cameraCalls = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/api/cameras/') || path === '/api/live-monitor-mode') cameraCalls.push(path);
  });
  await page.route(url => url.pathname === '/api/auth/status', route => route.fulfill({
    json: { enabled: true, authenticated: true, user: { id: 'synthetic-owner', role: 'owner' } }
  }));
  await page.route(url => url.pathname === '/api/demo/status', route => route.fulfill({
    json: { provisioned: true, generation: 'synthetic', terrariumId: id }
  }));
  await page.route(url => url.pathname === '/api/terrariums', route => route.fulfill({
    json: { scope: 'demo', default_terrarium: id, terrariums: [fleet.items[0].terrarium] }
  }));
  let scope = 'real';
  await page.route(url => url.pathname === '/api/overview', route => route.fulfill({ json: { ...fleet, scope } }));
  await page.goto('/?tab=tab-overview');
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await expect(page.locator('#overview-status')).toHaveAttribute('role', 'alert');
  await expect(page.locator('#overview-grid .overview-card')).toHaveCount(0);
  scope = 'demo';
  await page.locator('[data-overview-refresh]').click();
  await expect(page.locator('#overview-grid .overview-card')).toHaveCount(1);
  await expect(page.locator('[data-overview-live]')).toHaveCount(0);
  await page.locator('.tab-btn[data-tab="tab-settings"]').click();
  await expect(page.locator('#live-camera-live-controls')).toBeHidden();
  await expect(page.locator('#live-monitor-mode-form')).toBeHidden();
  expect(cameraCalls).toEqual([]);
  expect(f.errors).toEqual([]);
});

test('MS-54 a truncated image never counts as a live camera and stops after bounded retries', async ({ page }) => {
  await installFixture(page, { enabled: true });
  await page.clock.install({ time: new Date(stamp) });
  await page.clock.pauseAt(Date.parse(stamp) + 1000);
  await page.route(url => url.pathname === '/api/overview', route => route.fulfill({ json: overviewPayload(1) }));
  let attempts = 0;
  await page.route('**/api/cameras/*/live?*', route => {
    attempts++;
    return route.fulfill({ contentType: 'image/jpeg', body: Buffer.from([0xff, 0xd8, 0xff]) });
  });
  await page.goto('/?tab=tab-overview');
  const badge = page.locator('[data-overview-live-badge]');
  const status = page.locator('[data-overview-live-status]');
  const monitor = page.locator('#overview-monitor-text');
  await expect(status).toContainText('unexpected response');
  expect(attempts).toBe(1);
  await expect(badge).toBeHidden();
  await expect(monitor).not.toContainText('1 live');
  for (const count of [2, 3]) {
    // Each failed decode replaces the status text node with the same message.
    // Request arrival alone says nothing about when the next retry is armed.
    const previous = await status.evaluateHandle(el => el.firstChild);
    await page.clock.fastForward(4999);
    expect(attempts).toBe(count - 1);
    await page.clock.fastForward(1);
    await expect.poll(() => attempts).toBe(count);
    await expect.poll(() => status.evaluate((el, old) => el.firstChild !== old &&
      el.textContent.includes('unexpected response'), previous)).toBe(true);
    await previous.dispose();
    await expect(badge).toBeHidden();
    await expect(monitor).not.toContainText('1 live');
  }
  await expect(page.locator('[data-overview-live-troubleshoot]')).toBeVisible();
  await expect(page.locator('[data-overview-snapshot-frame]')).toBeVisible();
  await expect(monitor).toContainText('no live view available');
  await page.clock.fastForward(16000);
  await expect(badge).toBeHidden();
  await expect(monitor).toContainText('no live view available');
  await expect(page.locator('[data-overview-snapshot-frame]')).toBeVisible();
  expect(attempts).toBe(3);
});

test('Overview live monitor mode starts the wall without a click', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const fixture = await installFixture(page, { enabled: true });
  await page.goto('/?tab=tab-overview&date=2026-07-10', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#app-loading-splash')).toBeHidden();

  // The wall starts on its own: every camera card reaches LIVE with no per-card click.
  await expect(page.locator('#overview-monitor-bar')).toBeVisible();
  await expect(page.locator('#overview-monitor-text')).toContainText('Live monitor mode');
  await expect(page.locator('#overview-grid .overview-card [data-overview-live-badge]')).toHaveCount(4);
  for (const badge of await page.locator('[data-overview-live-badge]').all()) {
    await expect(badge).toBeVisible();
  }
  await expect(page.locator('[data-overview-live]').first()).toHaveText('Stop');
  await expect(page.locator('.overview-camera-media [data-overview-live]:visible')).toHaveCount(0);
  const stop = page.locator('[data-overview-live]').first();
  await stop.focus(); await page.keyboard.press('Enter');
  await expect(stop).toBeHidden();
  await expect(page.locator('[data-overview-snapshot-frame] button').first()).toBeFocused();
  await expect(page.locator('.overview-camera-media [data-overview-live]:visible')).toHaveCount(0);
  expect(fixture.liveRequests.length).toBeGreaterThanOrEqual(4);
  expect(fixture.errors).toEqual([]);
});

test('Overview live monitor mode stays manual when the setting is off', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const fixture = await installFixture(page, { enabled: false });
  const monitorModeResponsePromise = page.waitForResponse(response => response.url().includes('/api/live-monitor-mode'));
  await page.goto('/?tab=tab-overview&date=2026-07-10', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await expect(page.locator('#overview-grid .overview-card [data-overview-live]').first()).toBeVisible();

  await monitorModeResponsePromise;
  await expect(page.locator('#overview-monitor-bar')).toBeHidden();
  await expect(page.locator('[data-overview-live-badge]').first()).toBeHidden();
  expect(fixture.liveRequests).toEqual([]);
  expect(fixture.errors).toEqual([]);
});

test('Overview live monitor mode pauses from the indicator without breaking the 390 layout', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const fixture = await installFixture(page, { enabled: true });
  await page.goto('/?tab=tab-overview&date=2026-07-10', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await expect(page.locator('[data-overview-live-badge]').first()).toBeVisible();

  const toggle = page.locator('#btn-overview-monitor-toggle');
  await expect(toggle).toBeVisible();
  await toggle.click();
  await expect(toggle).toHaveText('Resume');
  await expect(page.locator('[data-overview-live]').first()).toHaveText('Play live view');
  await expect(page.locator('[data-overview-live]:visible')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  await toggle.click();
  await expect(toggle).toHaveText('Pause');
  await expect(page.locator('[data-overview-live-badge]').first()).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(fixture.errors).toEqual([]);
});
