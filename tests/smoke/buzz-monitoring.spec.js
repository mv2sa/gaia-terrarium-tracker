'use strict';

const { mkdtemp, rm } = require('node:fs/promises');
const { test, expect } = require('./smoke-server-fixture');
const { setupGhostEditsFixture } = require('./ghost-edits-fixture');

// The smaller headless-shell binary has no platform notification backend.
test.use({
  channel: 'chromium',
  launchOptions: async ({ launchOptions }, use) => {
    if (process.platform !== 'linux') return use(launchOptions);
    // Chromium's singleton socket must fit in a Unix socket path even in a deeply nested gate checkout.
    const socketDir = await mkdtemp('/tmp/gaia-buzz-');
    try {
      await use({ ...launchOptions, args: [...(launchOptions.args || []), '--disable-features=NativeNotifications'],
        env: { ...(launchOptions.env ?? process.env), TMPDIR: socketDir, DBUS_SESSION_BUS_ADDRESS: 'disabled:' } });
    } finally {
      await rm(socketDir, { recursive: true });
    }
  }
});

const accountId = 'synthetic-owner';
const scope = 'example-treebark';
const at = Date.UTC(2026, 11, 2, 17, 15);
const active = { id: 'hub-out', rule: 'hub', kind: 'hub', source: 'Sensor hub', affected: [{ terrarium: scope, label: 'Canopy' }],
  openedAt: at - 25 * 60000, recoveredAt: null, retiredAt: null, reviewedAt: null, reviewedBy: null,
  revision: 1, grouped: false, historyOnly: false, alertEligible: true,
  events: [{ at: at - 35 * 60000, text: 'Last valid hub response.' }, { at: at - 30 * 60000, text: 'First independently observed connection timeout.' },
    { at: at - 25 * 60000, text: 'A second check timed out. Hub incident opened.' }] };
const recovered = { ...active, id: 'probe-back', kind: 'probe', rule: 'probe', source: 'Example / Canopy',
  openedAt: at - 85 * 60000, recoveredAt: at - 70 * 60000, revision: 2, alertEligible: false,
  events: [{ at: at - 85 * 60000, text: 'Probe readings overdue.' }, { at: at - 70 * 60000, text: 'Fresh reading received from this probe.' }] };

async function install(page, started = false, role = 'owner', userId = accountId) {
  const status = { enabled: true, authenticated: true, user: { id: userId, role } };
  const logs = await setupGhostEditsFixture(page, { authStatus: status });
  await page.route(url => url.pathname === '/api/demo/status', route => route.fulfill({ json: { provisioned: false } }));
  const snapshot = { accountId: userId, timezone: 'America/Los_Angeles', episodes: [], mutes: [], waiting: [], monitoring: false,
    checkedAt: null, everStarted: false, coverage: 'unknown', epoch: null };
  if (started) Object.assign(snapshot, { monitoring: true, everStarted: true, epoch: 'running', checkedAt: at, coverage: 'available' });
  let flag = started;
  let reads = 0;
  await page.route(url => url.pathname === '/api/experimental-features', async route => {
    if (route.request().method() === 'PUT') {
      const { feature, enabled } = route.request().postDataJSON();
      expect(feature).toBe('monitoring_incidents');
      flag = enabled;
      if (!enabled) snapshot.monitoring = false;
    }
    return route.fulfill({ json: { features: { keeper_ai: false, blue_whale: false,
      ...(flag ? { monitoring_incidents: true } : {}) } } });
  });
  const writes = [];
  const push = {};
  const pushSubs = [];
  const validPubKey = Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 7)]).toString('base64url');
  const hashHex = value => require('node:crypto').createHash('sha256').update(value, 'utf8').digest('hex');
  await page.route(url => url.pathname.startsWith('/api/buzz'), async route => {
    const req = route.request(), url = new URL(req.url());
    expect(flag).toBe(true);
    const change = ['/api/buzz/push/subscribe', '/api/buzz/push/unsubscribe', '/api/buzz/push/subscriptions'].includes(url.pathname);
    expect(url.search).toBe(change ? '?writeProtocol=1' : '');
    expect(req.headers()['x-gaia-buzz-account']).toBe(userId);
    if (url.pathname.startsWith('/api/buzz/push')) {
      const revision = `synthetic-view-${userId}`;
      const headers = { 'X-Gaia-Buzz-Revision': revision };
      if (url.pathname.endsWith('/intent')) {
        expect(req.method()).toBe('POST');
        const { operation } = req.postDataJSON();
        expect(req.headers()['x-gaia-buzz-revision']).toBe(operation === 'settle' ? undefined : revision);
        const expected = { operation };
        if (operation === 'subscribe' || operation === 'unsubscribe') {
          expected.endpointHash = hashHex('https://fcm.googleapis.com/fcm/send/smoke-browser-token');
        }
        if (operation === 'subscribe') {
          expected.endpoint = 'https://fcm.googleapis.com/fcm/send/smoke-browser-token';
          expected.publicKey = validPubKey;
          expected.keys = syntheticPushKeys;
          if (push.reuse) expected.reuse = true;
        }
        expect(req.postDataJSON()).toEqual(expected);
        return route.fulfill({ headers, json: { accountId: userId, ticket: `synthetic-${operation}`, settled: true } });
      }
      expect(req.headers()['x-gaia-buzz-revision']).toBeUndefined();
      if (req.method() !== 'GET') expect(req.headers()['x-gaia-buzz-ticket']).toBe(`synthetic-${url.pathname.split('/').at(-1)}`);
      if (url.pathname === '/api/buzz/push/subscribe' && req.method() === 'POST') {
        const body = req.postDataJSON();
        expect(body.keys).toEqual(syntheticPushKeys);
        expect(body.reuse).toBe(push.reuse ? true : undefined);
        writes.push({ path: url.pathname, body });
        if (push.limit) return route.fulfill({ headers, status: 409, json: { code: 'BUZZ_PUSH_LIMIT' } });
        if (!pushSubs.includes(body.endpoint)) pushSubs.push(body.endpoint);
        await push.beforeReceipt?.();
      } else if (url.pathname === '/api/buzz/push/unsubscribe' && req.method() === 'POST') {
        const body = req.postDataJSON();
        writes.push({ path: url.pathname, body });
        const idx = pushSubs.indexOf(body.endpoint);
        if (idx >= 0) pushSubs.splice(idx, 1);
      } else if (url.pathname === '/api/buzz/push/subscriptions' && req.method() === 'DELETE') {
        writes.push({ path: url.pathname, body: null });
        pushSubs.length = 0;
      }
      return route.fulfill({
        headers,
        json: {
          accountId: userId,
          writeProtocol: 1,
          timezone: snapshot.timezone,
          publicKey: validPubKey,
          subscriptionCount: pushSubs.length,
          maxPerUser: 8,
          endpointHashes: pushSubs.map(hashHex),
          monitoring: snapshot.monitoring
        }
      });
    }
    if (req.method() === 'GET') reads++;
    if (req.method() === 'POST') {
      const body = req.postDataJSON();
      writes.push({ path: url.pathname, body });
      if (url.pathname.endsWith('/monitoring')) Object.assign(snapshot, { monitoring: body.enabled, coverage: 'partial',
        episodes: [structuredClone(active), structuredClone(recovered)], checkedAt: at, epoch: 'active-run', everStarted: true });
      if (url.pathname.endsWith('/review')) Object.assign(snapshot.episodes.find(ep => ep.id === body.id), {
        reviewedBy: 'Owner', reviewedAt: at + 60000, alertEligible: false });
      if (url.pathname.endsWith('/mute')) snapshot.mutes = [{ rule: 'hub', source: active.source, actor: 'Owner', at: at + 120000 }];
      if (url.pathname.endsWith('/unmute')) snapshot.mutes = [];
    }
    return route.fulfill({ json: snapshot });
  });
  return { writes, snapshot, push, pushSubs, reads: () => reads, ...logs };
}

async function capture(info, locator, name) {
  const path = info.outputPath(name + '.png');
  await locator.screenshot({ path, animations: 'disabled' });
  await info.attach(name, { path, contentType: 'image/png' });
}

async function notificationReturn(page, order, target) {
  await page.evaluate(({ order, target }) => {
    const click = () => navigator.serviceWorker.dispatchEvent(new MessageEvent('message', {
      origin: location.origin, data: { type: 'gaia-buzz-open', ...target }
    }));
    if (order === 'message first') click();
    window.dispatchEvent(new Event('focus'));
    if (order === 'focus first') click();
  }, { order, target });
}

for (const order of ['focus first', 'message first']) {
  for (const target of [{ source: 'push' }, { id: active.id }]) {
    test(`MS-55 ${order}: ${target.id ? 'episode' : 'inbox'} waits for fresh access and never reviews`, async ({ page }) => {
      const f = await install(page, true, 'keeper');
      f.snapshot.episodes = [structuredClone(active)];
      await page.goto('/?tab=tab-overview');
      await expect(page.locator('#buzz-overview')).toBeVisible();
      await page.evaluate(({ accountId, id }) => {
        localStorage.setItem(`gaia.buzz.${accountId}.receipts`, JSON.stringify([{ id, at: Date.now() }]));
      }, { accountId, id: active.id });
      const gate = Promise.withResolvers(), entered = Promise.withResolvers();
      await page.route(url => url.pathname === '/api/experimental-features', async route => {
        entered.resolve();
        await gate.promise;
        await route.fallback();
      });
      const reads = f.reads();
      await notificationReturn(page, order, target);
      await entered.promise;
      await expect(page.locator('#buzz-overview')).toBeHidden();
      await expect(page.locator('#buzz-inbox')).toBeHidden();
      await expect(page.locator('#buzz-detail')).toBeEmpty();
      await expect(page.locator('#tab-overview')).toBeVisible();
      const beforeRelease = f.reads();
      gate.resolve();
      await expect.poll(f.reads).toBeGreaterThan(Math.max(reads, beforeRelease));
      await expect(page.locator('#buzz-inbox')).toBeVisible();
      await expect(page.locator(target.id ? '#buzz-detail-heading' : '#buzz-heading')).toBeFocused();
      await expect(page.locator('#buzz-detail')).toContainText('Mark reviewed');
      expect(f.writes).toEqual([]);
      expect(f.errors).toEqual([]);
    });
  }
}

for (const denial of ['feature off', 'account changed', 'Demo', 'denied', 'missing receipt']) {
  test(`MS-55 drops notification intent on ${denial}`, async ({ page }) => {
    const f = await install(page, true);
    f.snapshot.episodes = [structuredClone(active)];
    await page.goto('/?tab=tab-overview');
    await expect(page.locator('#buzz-overview')).toBeVisible();
    if (denial === 'feature off') await page.route(url => url.pathname === '/api/experimental-features',
      route => route.fulfill({ json: { features: { keeper_ai: false, blue_whale: false } } }), { times: 1 });
    if (denial === 'account changed') await page.route(url => url.pathname === '/api/auth/status',
      route => route.fulfill({ json: { enabled: true, authenticated: true, user: { id: 'other-owner', role: 'owner' } } }));
    if (denial === 'Demo') await page.route(url => url.pathname === '/api/demo/status',
      route => route.fulfill({ json: { provisioned: true, generation: 'other-workspace', terrariumId: 'example-treebark' } }));
    if (denial === 'denied') await page.route(url => url.pathname === '/api/buzz',
      route => route.fulfill({ status: 403, json: {} }), { times: 1 });
    const reads = f.reads();
    const changedScope = denial === 'account changed' || denial === 'Demo';
    const expectedState = changedScope ? 'blocked' : denial === 'feature off' ? 'off' : 'on';
    const incidentResponse = expectedState === 'on'
      ? page.waitForResponse(response => new URL(response.url()).pathname === '/api/buzz'
        && response.status() === (denial === 'denied' ? 403 : 200)) : null;
    await notificationReturn(page, 'focus first', denial === 'missing receipt' ? { id: active.id } : { source: 'push' });
    const status = page.locator('#experimental-monitoring-incidents-status');
    await incidentResponse;
    await expect(status).toHaveAttribute('data-state', expectedState);
    await expect(page.locator('#buzz-inbox')).toBeHidden();
    if (changedScope) {
      await expect(page.locator('#buzz-detail')).toBeEmpty();
      expect(f.reads()).toBe(reads);
    } else {
      await page.evaluate(() => window.dispatchEvent(new Event('focus')));
      await expect(page.locator('#buzz-overview')).toBeVisible();
    }
    await expect(page.locator('#tab-overview')).toBeVisible();
    await expect(page.locator('#buzz-inbox')).toBeHidden();
    expect(f.writes).toEqual([]);
  });
}

for (const allowed of [true, false]) {
  test(`MS-55 a Fleet Review receipt preserves an unrelated inbox click until access is ${allowed ? 'confirmed' : 'denied'}`, async ({ page }) => {
    const f = await install(page, true);
    f.snapshot.episodes = [structuredClone(active), { ...structuredClone(recovered), id: 'other', revision: 2 }];
    const review = Promise.withResolvers(), admitted = Promise.withResolvers();
    const release = Promise.withResolvers(), checking = Promise.withResolvers();
    await page.route(url => url.pathname === '/api/fleet-review', route => route.fulfill({ json: { items: [
      { issue_key: 'other', tier: 1, source: 'buzz', title: 'Separate incident', buzz_episode_id: 'other', buzz_revision: 2 }
    ] } }));
    await page.route(url => url.pathname === '/api/buzz/review', async route => {
      admitted.resolve(route.request().postDataJSON());
      await review.promise;
      await route.fallback();
    });
    await page.goto('/?tab=tab-reports', { waitUntil: 'networkidle' });
    await page.locator('[data-fleet-review-action="review-buzz"]').click();
    expect(await admitted.promise).toEqual({ id: 'other', revision: 2 });
    await page.route(url => url.pathname === '/api/experimental-features', async route => {
      checking.resolve();
      await release.promise;
      await route.fulfill({ json: { features: { keeper_ai: false, blue_whale: false, monitoring_incidents: allowed } } });
    });
    await notificationReturn(page, 'focus first', { source: 'push' });
    await checking.promise;
    review.resolve();
    await expect(page.locator('#fleet-review-feedback')).toContainText('Incident marked reviewed');
    await expect(page.locator('#buzz-inbox')).toBeHidden();
    release.resolve();
    await expect(page.locator('#experimental-monitoring-incidents-status')).toHaveAttribute('data-state', allowed ? 'on' : 'off');
    await expect(page.locator('#buzz-inbox')).toBeVisible({ visible: allowed });
    expect(f.writes).toEqual([{ path: '/api/buzz/review', body: { id: 'other', revision: 2 } }]);
    expect(f.errors).toEqual([]);
  });
}

test('MS-55 restores the matching incident action after a same-account focus check', async ({ page }) => {
  const f = await install(page, true);
  f.snapshot.episodes = [structuredClone(active)];
  await page.goto('/?tab=tab-reports');
  await page.locator('#buzz-reports').getByRole('button', { name: /View incidents/ }).click();
  const review = page.locator('#buzz-detail').getByRole('button', { name: 'Mark reviewed' });
  await review.focus();
  const gate = Promise.withResolvers();
  await page.route(url => url.pathname === '/api/experimental-features', async route => {
    await gate.promise;
    await route.fallback();
  });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('#buzz-detail')).toBeEmpty();
  gate.resolve();
  await expect(review).toBeFocused();
  expect(f.writes).toEqual([]);
});

test('MS-55 admission: a disabled cold open cannot replay on later enable', async ({ page }) => {
  const f = await install(page);
  await page.goto('/?tab=tab-settings&settings=setup-hardware#buzz-inbox');
  await expect(page.locator('#experimental-monitoring-incidents-status')).toHaveAttribute('data-state', 'off');
  expect(new URL(page.url()).hash).toBe('');
  expect(f.reads()).toBe(0);
  await page.getByRole('switch', { name: 'Monitoring incidents', exact: true }).click();
  await expect(page.locator('#buzz-monitoring-toggle')).toHaveText('Start monitoring');
  await expect(page.locator('#tab-settings')).toBeVisible();
  await expect(page.locator('#buzz-inbox')).toBeHidden();
  expect(f.writes).toEqual([]);
});

for (const target of ['push', 'episode', 'missing receipt']) {
  test(`MS-55 admission: ${target} during initial feature read`, async ({ page }) => {
    const f = await install(page, true);
    f.snapshot.episodes = [structuredClone(active)];
    const gate = Promise.withResolvers(), entered = Promise.withResolvers();
    await page.route(url => url.pathname === '/api/experimental-features', async route => {
      entered.resolve();
      await gate.promise;
      await route.fallback();
    });
    await page.goto('/?tab=tab-overview', { waitUntil: 'domcontentloaded' });
    await entered.promise;
    await page.evaluate(({ target, accountId, id }) => {
      if (target === 'episode') localStorage.setItem(`gaia.buzz.${accountId}.receipts`, JSON.stringify([{ id, at: Date.now() }]));
      const data = target === 'push' ? { source: 'push' } : { id };
      navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { origin: location.origin, data: { type: 'gaia-buzz-open', ...data } }));
    }, { target, accountId, id: active.id });
    expect(f.reads()).toBe(0);
    await expect(page.locator('#buzz-inbox')).toBeHidden();
    gate.resolve();
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await expect.poll(f.reads).toBeGreaterThan(0);
    if (target === 'missing receipt') {
      await expect(page.locator('#buzz-overview')).toBeVisible();
      await expect(page.locator('#buzz-inbox')).toBeHidden();
    } else {
      await expect(page.locator('#buzz-inbox')).toBeVisible();
      await expect(page.locator(target === 'episode' ? '#buzz-detail-heading' : '#buzz-heading')).toBeFocused();
    }
    expect(f.writes).toEqual([]);
  });
}

for (const kind of ['mute', 'remove browsers']) {
  test(`MS-55 admission: focus cancels ${kind} while preserving an inbox click`, async ({ page }) => {
    const f = await install(page, true);
    f.snapshot.episodes = [structuredClone(active)];
    f.pushSubs.push('https://example.invalid/synthetic');
    await page.goto('/?tab=tab-reports');
    await page.locator('#buzz-reports').getByRole('button', { name: /View incidents/ }).click();
    if (kind === 'mute') await page.locator('#buzz-detail').getByRole('button', { name: 'Mute repeats…' }).click();
    else {
      await page.locator('#buzz-delivery > summary').click();
      await page.locator('#buzz-push-clear').click();
    }
    const dialog = page.locator('#system-dialog-modal');
    await expect(dialog).toBeVisible();
    const gate = Promise.withResolvers();
    await page.route(url => url.pathname === '/api/experimental-features', async route => {
      await gate.promise;
      await route.fallback();
    });
    await notificationReturn(page, 'focus first', { source: 'push' });
    await expect(page.locator('#buzz-inbox')).toBeHidden();
    await expect(dialog).toBeHidden();
    await expect(page.locator('#system-dialog-message')).toBeEmpty();
    gate.resolve();
    await expect(page.locator('#buzz-heading')).toBeFocused();
    expect(f.writes).toEqual([]);
  });
}

test('MS-55 permission return waits for recheck and later focus preserves the alert baseline', async ({ page }) => {
  const f = await install(page, true);
  await page.clock.install({ time: new Date(at) });
  await page.addInitScript(() => {
    window.syntheticAlerts = [];
    const notification = {
      permission: 'default',
      requestPermission: async () => {
        window.dispatchEvent(new Event('focus'));
        notification.permission = 'granted';
        return 'granted';
      }
    };
    Object.defineProperty(window, 'Notification', { configurable: true, value: notification });
    navigator.serviceWorker.register = async () => ({
      active: {}, showNotification: async (title, options) => window.syntheticAlerts.push({ title, body: options.body })
    });
  });
  await page.goto('/?tab=tab-reports');
  await page.locator('#buzz-reports').getByRole('button', { name: /View incidents/ }).click();
  await page.locator('#buzz-delivery > summary').click();
  const gate = Promise.withResolvers(), entered = Promise.withResolvers();
  await page.route(url => url.pathname === '/api/experimental-features', async route => {
    entered.resolve();
    await gate.promise;
    await route.fallback();
  });
  await page.locator('#buzz-delivery-toggle').click();
  await entered.promise;
  await expect(page.locator('#buzz-inbox')).toBeHidden();
  expect(await page.evaluate(id => localStorage.getItem(`gaia.buzz.${id}.grant`), accountId)).toBeNull();
  gate.resolve();
  await expect(page.locator('#buzz-delivery-toggle')).toBeChecked();
  await page.waitForLoadState('networkidle');
  Object.assign(f.snapshot, { episodes: [{ ...active, openedAt: at + 1000 }], checkedAt: at + 1000 });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect.poll(() => page.evaluate(() => window.syntheticAlerts)).toEqual([
    { title: 'Gaia · Monitoring incident', body: 'A monitoring source needs review. Open Gaia for details.' }
  ]);
  await page.clock.fastForward(15000);
  await page.waitForLoadState('networkidle');
  expect(await page.evaluate(() => window.syntheticAlerts)).toHaveLength(1);
  expect(f.writes).toEqual([]);
});

test('MS-55 a failed incident read waits for a successful poll without reopening after Back', async ({ page }) => {
  const f = await install(page, true);
  f.snapshot.episodes = [structuredClone(active)];
  await page.clock.install();
  await page.goto('/?tab=tab-overview');
  await expect(page.locator('#buzz-overview')).toBeVisible();
  await page.route(url => url.pathname === '/api/buzz',
    route => route.fulfill({ json: { accountId, episodes: null } }), { times: 1 });
  await notificationReturn(page, 'focus first', { source: 'push' });
  await expect(page.locator('#buzz-monitoring-status')).toContainText('Monitoring status unavailable');
  await expect(page.locator('#tab-overview')).toBeVisible();
  await expect(page.locator('#buzz-detail')).toBeEmpty();
  await page.clock.fastForward(15000);
  const inbox = page.locator('#buzz-inbox');
  await expect(inbox).toBeVisible();
  await inbox.getByRole('button', { name: 'Back to Reports' }).click();
  const reads = f.reads();
  await page.clock.fastForward(15000);
  await expect.poll(f.reads).toBeGreaterThan(reads);
  await expect(inbox).toBeHidden();
  expect(f.writes).toEqual([]);
});

test('Owner starts Buzz and reviews and mutes from the responsive shared queue', async ({ page }, info) => {
  const f = await install(page);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/?tab=tab-settings&settings=setup-hardware');
  const flag = page.getByRole('switch', { name: 'Monitoring incidents', exact: true });
  await expect(flag).toHaveAttribute('aria-disabled', 'false');
  await expect(page.locator('#buzz-monitoring-controls')).toBeHidden();
  await flag.focus();
  await page.keyboard.press('Space');
  const toggle = page.locator('#buzz-monitoring-toggle');
  await expect(toggle).toHaveText('Start monitoring');
  expect(f.writes).toEqual([]);
  await toggle.click();
  await expect(toggle).toHaveText('Pause monitoring');
  await page.locator('.tab-btn[data-tab="tab-overview"]').click();
  const entry = page.locator('#buzz-overview');
  await expect(entry).toBeVisible();
  await expect(entry).toHaveAttribute('data-tone', 'active');
  await expect(entry.locator('#buzz-overview-icon')).toHaveClass(/\bph-warning\b/);
  await expect(entry).toContainText('1 active incident needs review');
  await expect(entry.locator('#buzz-overview-context')).toHaveText('Example treebark · 1 probe');
  const openBtn = entry.getByRole('button', { name: /View incidents/ });
  expect((await openBtn.boundingBox()).height).toBeGreaterThanOrEqual(44);
  await openBtn.click();
  const inbox = page.locator('#buzz-inbox'), detail = page.locator('#buzz-detail'), list = page.locator('#buzz-list');
  await expect(inbox.getByRole('heading', { level: 2 })).toBeFocused();
  await expect(list).toContainText('Recovered before review · 1');
  await expect(detail.getByRole('heading', { level: 3 })).toHaveText('Sensor hub unreachable');
  await expect(page.locator('#reports-form')).toBeHidden();
  await capture(info, inbox, 'buzz-desktop-queue');
  await page.setViewportSize({ width: 320, height: 800 });
  await list.getByRole('button', { name: /Sensor hub unreachable/ }).click();
  await expect(list).toBeHidden();
  await expect(detail.getByRole('heading', { level: 3 })).toBeFocused();
  await capture(info, detail, 'buzz-mobile-evidence');
  const scale = await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
  const width = await inbox.evaluate(el => ({ box: el.clientWidth, scroll: el.scrollWidth, viewport: innerWidth }));
  expect(width.scroll).toBeLessThanOrEqual(width.box + 1);
  expect(width.box).toBeLessThanOrEqual(width.viewport);
  await scale.evaluate(el => el.remove());
  await detail.getByRole('button', { name: 'Mark reviewed' }).click();
  await expect(detail).toContainText('Active · Reviewed by Owner');
  const mute = detail.getByRole('button', { name: 'Mute repeats…' });
  await mute.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Sensor hub unreachable · Sensor hub');
  await page.keyboard.press('Escape');
  await expect(mute).toBeFocused();
  await mute.click();
  await capture(info, dialog, 'buzz-mobile-mute');
  await dialog.getByRole('button', { name: 'Mute for everyone' }).click();
  await expect(detail).toContainText('Muted for everyone by Owner');
  await detail.getByRole('button', { name: /All incidents/ }).click();
  await expect(list).toBeVisible();
  await expect(list.locator('#buzz-groups')).not.toContainText('Sensor hub unreachable');
  await list.locator('#buzz-mutes > summary').click();
  await list.getByRole('button', { name: /View history/ }).click();
  await detail.getByRole('button', { name: 'Unmute for everyone' }).click();
  await detail.getByRole('button', { name: /All incidents/ }).click();
  await expect(list).toContainText('Reviewed · still active · 1');
  await inbox.getByRole('button', { name: 'Back to Reports' }).click();
  await expect(page.locator('#reports-form')).toBeVisible();
  expect(f.writes.map(call => call.path)).toEqual(['/api/buzz/monitoring', '/api/buzz/review', '/api/buzz/mute', '/api/buzz/unmute']);
  expect(f.errors).toEqual([]);
});

test('Settings lets the Owner save Pause while incident history is unavailable', async ({ page }) => {
  await install(page, true);
  await page.clock.install({ time: new Date(at) });
  await page.goto('/?tab=tab-settings&settings=setup-hardware');
  const controls = page.locator('#buzz-monitoring-controls'), status = controls.getByRole('status');
  const pause = controls.getByRole('button', { name: 'Pause monitoring' });
  await expect(status).toContainText('Gaia checks configured sensor and camera sources');
  await page.route(url => url.pathname === '/api/buzz', route => route.fulfill({ status: 503, json: { code: 'BUZZ_UNAVAILABLE' } }));
  await page.route(url => url.pathname === '/api/buzz/monitoring', route => route.fulfill({
    json: { accountId, timezone: 'Etc/UTC', monitoring: false, historyUnavailable: true }
  }));
  await page.clock.fastForward(15000);
  await expect(status).toContainText('Monitoring status unavailable');
  const submitted = page.waitForRequest(req => new URL(req.url()).pathname === '/api/buzz/monitoring' && req.method() === 'POST');
  await pause.focus();
  await page.keyboard.press('Space');
  const request = await submitted;
  expect(request.postDataJSON()).toEqual({ enabled: false });
  expect(request.headers()['x-gaia-buzz-account']).toBe(accountId);
  await expect(status).toHaveText('Pause saved. Incident history is unavailable.');
  await expect(pause).toBeEnabled();
  await expect(controls.getByRole('button', { name: /Start monitoring|Resume monitoring/ })).toHaveCount(0);
});

test('Overview stays hidden without incidents while Reports and Settings keep diagnostics, and shows concise active/recovered banners without 320px/200% overflow', async ({ page }) => {
  const f = await install(page, true);
  Object.assign(f.snapshot, { coverage: 'unknown', coverageReason: 'pi_upgrade_required', episodes: [] });
  const reason = 'Sensor hub answered without Buzz verification — update the Pi sensor services or check the connection';
  await page.goto('/?tab=tab-overview');
  await expect(page.locator('#buzz-overview')).toBeHidden();
  await page.goto('/?tab=tab-reports');
  await expect(page.locator('#buzz-reports')).toBeVisible();
  await page.locator('#buzz-reports').getByRole('button', { name: /View incidents/ }).click();
  await expect(page.locator('#buzz-coverage')).toContainText(reason);
  await page.goto('/?tab=tab-settings&settings=setup-hardware');
  await expect(page.locator('#buzz-monitoring-status')).toContainText(reason);
  Object.assign(f.snapshot, { coverage: 'partial', coverageReason: 'pi_transition_pending', waiting: [{ terrarium: scope, label: 'Canopy' }], episodes: [] });
  await page.reload();
  await expect(page.locator('#buzz-monitoring-status')).toHaveText('Monitoring is enabled, but coverage is currently partial. Waiting for a sensor configuration change on the hub to finish.');
  await expect(page.locator('#buzz-monitoring-toggle')).toHaveText('Pause monitoring');
  await expect(page.locator('#buzz-monitoring-toggle')).toBeEnabled();
  await page.goto('/?tab=tab-overview');
  await expect(page.locator('#buzz-overview')).toBeHidden();

  Object.assign(f.snapshot, { coverage: 'partial', waiting: [{ terrarium: scope, label: 'Canopy' }], episodes: [structuredClone(active)] });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  const entry = page.locator('#buzz-overview');
  await expect(entry).toBeVisible();
  await expect(entry).toHaveAttribute('data-tone', 'active');
  await expect(entry.locator('#buzz-overview-icon')).toHaveClass(/\bph-warning\b/);
  await expect(entry.locator('#buzz-overview-title')).toHaveText('1 active incident needs review');
  await expect(entry.locator('#buzz-overview-context')).toHaveText('Example treebark · 1 probe');
  await expect(entry.locator('#buzz-overview-context')).not.toContainText('Waiting for a verified reading');
  const openBtn = entry.getByRole('button', { name: /View incidents/ });
  const entryBox = await entry.boundingBox();
  const leadBox = await entry.locator('.buzz-overview-lead').boundingBox();
  const btnBox = await openBtn.boundingBox();
  expect(btnBox.height).toBeGreaterThanOrEqual(44);
  expect(btnBox.x).toBeGreaterThanOrEqual(leadBox.x + leadBox.width - 1);
  expect(entryBox.height).toBeLessThanOrEqual(80);
  await page.setViewportSize({ width: 320, height: 800 });
  const scale = await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
  const reflow = await entry.evaluate(el => ({ box: el.clientWidth, scroll: el.scrollWidth, viewport: innerWidth }));
  expect(reflow.scroll).toBeLessThanOrEqual(reflow.box + 1);
  expect(reflow.box).toBeLessThanOrEqual(reflow.viewport);
  await scale.evaluate(el => el.remove());

  Object.assign(f.snapshot, { coverage: 'available', waiting: [], episodes: [structuredClone(recovered)] });
  await page.reload();
  await expect(entry).toBeVisible();
  await expect(entry).toHaveAttribute('data-tone', 'recovered');
  await expect(entry.locator('#buzz-overview-icon')).toHaveClass(/\bph-check-circle\b/);
  await expect(entry.locator('#buzz-overview-title')).toHaveText('1 recovered incident needs review');
  await expect(entry.locator('#buzz-overview-context')).toHaveText('Example treebark · Canopy');
});

test('hiding the Overview banner during a background poll moves focus from its action button to the Overview heading', async ({ page }) => {
  const f = await install(page, true);
  Object.assign(f.snapshot, { episodes: [structuredClone(active)] });
  await page.clock.install({ time: new Date(at) });
  await page.goto('/?tab=tab-overview');
  const entry = page.locator('#buzz-overview');
  await expect(entry).toBeVisible();
  const openBtn = entry.getByRole('button', { name: /View incidents/ });
  await openBtn.focus();
  await expect(openBtn).toBeFocused();
  f.snapshot.episodes = [];
  await page.clock.fastForward(15000);
  await expect(entry).toBeHidden();
  await expect(page.locator('#tab-overview-heading')).toBeFocused();
});

test('an opted-in running Chromium tab displays a new opening through the native notification worker', async ({ page, context }) => {
  const f = await install(page, true);
  await context.grantPermissions(['notifications']);
  await page.clock.install({ time: new Date(at) });
  await page.goto('/?tab=tab-reports');
  await page.locator('#buzz-reports').getByRole('button', { name: /View incidents/ }).click();
  const options = page.locator('#buzz-delivery');
  await options.locator(':scope > summary').click();
  await expect(page.locator('#buzz-delivery-state')).toHaveText('Off');
  const deliverySwitch = options.getByRole('switch', { name: 'Browser notifications', exact: true });
  await expect(deliverySwitch).not.toBeChecked();
  const switchLabelBox = await deliverySwitch.locator('xpath=ancestor::label').boundingBox();
  const copy = await options.locator('.buzz-disclosure-copy > p').first().boundingBox();
  const previewBox = await options.locator('.buzz-preview').boundingBox();
  expect(switchLabelBox.height).toBeGreaterThanOrEqual(44);
  expect(copy.y - (switchLabelBox.y + switchLabelBox.height)).toBeGreaterThanOrEqual(8);
  expect(previewBox.y - (copy.y + copy.height)).toBeGreaterThanOrEqual(10);
  expect(await page.evaluate(() => navigator.serviceWorker.getRegistrations().then(items => items.length))).toBe(0);
  const initialReads = f.reads();
  await deliverySwitch.click();
  await expect(deliverySwitch).toBeChecked();
  await expect(page.locator('#buzz-delivery-state')).toHaveText('On');
  // Two grant checks precede the first poll. Publish the new incident only
  // after the post-consent baseline has reached the tab.
  await expect.poll(f.reads).toBeGreaterThanOrEqual(initialReads + 3);
  await page.waitForLoadState('networkidle');
  Object.assign(f.snapshot, { episodes: [{ ...active, openedAt: at + 1000 }], checkedAt: at + 1000 });
  await page.clock.fastForward(15000);
  const notices = () => page.evaluate(async () => {
    const registration = await navigator.serviceWorker.getRegistration('/buzz-notifications/');
    return (await registration.getNotifications()).map(item => ({ title: item.title, body: item.body, id: item.data.id }));
  });
  await expect.poll(notices).toEqual([{ title: 'Gaia · Monitoring incident', body: 'A monitoring source needs review. Open Gaia for details.', id: 'hub-out' }]);
  await page.clock.fastForward(15000);
  await expect.poll(notices).toHaveLength(1);
  await deliverySwitch.click();
  await expect(deliverySwitch).not.toBeChecked();
  await expect(page.locator('#buzz-delivery-state')).toHaveText('Off');
  await page.setViewportSize({ width: 320, height: 800 });
  const scale = await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
  const deliveryOverflow = await options.evaluate(el => ({ box: el.clientWidth, scroll: el.scrollWidth }));
  expect(deliveryOverflow.scroll).toBeLessThanOrEqual(deliveryOverflow.box + 1);
  await scale.evaluate(el => el.remove());
  expect(f.writes).toEqual([]);
});

test('browser notifications toggles by keyboard and updates live help spacing in place when blocked', async ({ page }) => {
  await page.addInitScript(() => {
    const api = {
      permission: 'default',
      requestPermission: async () => { api.permission = 'denied'; return 'denied'; }
    };
    Object.defineProperty(window, 'Notification', { configurable: true, value: api });
  });
  await install(page, true);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/?tab=tab-reports');
  await page.locator('#buzz-reports').getByRole('button', { name: /View incidents/ }).click();
  const options = page.locator('#buzz-delivery');
  const summary = options.locator(':scope > summary');
  expect((await summary.boundingBox()).height).toBeGreaterThanOrEqual(44);
  await summary.focus();
  await page.keyboard.press('Enter');
  await expect(options).toHaveJSProperty('open', true);
  await page.keyboard.press('Enter');
  await expect(options).toHaveJSProperty('open', false);
  await page.keyboard.press('Space');
  await expect(options).toHaveJSProperty('open', true);
  await expect(page.locator('#buzz-delivery-state')).toHaveText('Off');
  const before = await page.evaluate(() => {
    const node = document.getElementById('buzz-delivery-help');
    window.__buzzHelpNode = node;
    return { live: node.getAttribute('aria-live'), display: getComputedStyle(node).display, text: node.textContent };
  });
  expect(before).toEqual({ live: 'polite', display: 'block', text: '' });
  await page.locator('#buzz-delivery-toggle').focus();
  await page.keyboard.press('Space');
  await expect(page.locator('#buzz-delivery-state')).toHaveText('Blocked');
  await expect(page.locator('#buzz-delivery-toggle')).not.toBeChecked();
  await expect(page.locator('#buzz-delivery-toggle')).toBeDisabled();
  const after = await page.evaluate(() => {
    const node = document.getElementById('buzz-delivery-help');
    return { sameNode: node === window.__buzzHelpNode, display: getComputedStyle(node).display, text: node.textContent };
  });
  expect(after.sameNode).toBe(true);
  expect(after.display).toBe('block');
  expect(after.text).toContain('Notifications are blocked.');
  const intro = await options.locator('.buzz-disclosure-copy > p').first().boundingBox();
  const help = await page.locator('#buzz-delivery-help').boundingBox();
  const preview = await options.locator('.buzz-preview').boundingBox();
  expect(help.height).toBeGreaterThan(0);
  expect(help.y - (intro.y + intro.height)).toBeGreaterThanOrEqual(6);
  expect(preview.y - (help.y + help.height)).toBeGreaterThanOrEqual(10);
});

test('renders server history-delivery and fixed camera incidents cleanly across desktop, mobile and 320px 200% text', async ({ page }, info) => {
  const f = await install(page, true);
  const deliveryEp = {
    ...active, id: 'deliv-out', rule: 'deliv-rule', kind: 'history_delivery', source: 'Sensor hub',
    affected: [{ terrarium: scope, label: 'Canopy' }],
    events: [
      { at: at - 45 * 60000, text: 'Last sensor reading delivered to server history.' },
      { at: at - 35 * 60000, text: 'First check showing fresh hub readings not delivered to server history.' },
      { at: at - 5 * 60000, text: 'Expected server sensor-history delivery remained stalled for more than 30 minutes. Delivery incident opened.' }
    ]
  };
  const cameraEp = {
    ...active, id: 'cam-out', rule: 'cam-rule', kind: 'camera', source: `${scope} / Camera (treebark)`,
    affected: [{ terrarium: scope, label: 'Camera (treebark)' }],
    events: [
      { at: at - 135 * 60000, text: 'Last verified camera frame (filename and storage timestamps matched).' },
      { at: at - 130 * 60000, text: 'First expected lights-on check without a newer camera frame.' },
      { at: at - 5 * 60000, text: 'Expected camera frames remained missing for more than 2 hours of scheduled lights-on time. Camera incident opened.' }
    ]
  };
  Object.assign(f.snapshot, {
    coverage: 'partial',
    coverageReason: 'camera_timestamp_skew',
    domains: { sensors: 'available', historyDelivery: 'available', cameras: 'partial' },
    waitingCameras: [],
    assessedCameras: [scope],
    episodes: [cameraEp, deliveryEp]
  });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/?tab=tab-overview');
  const entry = page.locator('#buzz-overview');
  await expect(entry).toBeVisible();
  await expect(entry.locator('#buzz-overview-title')).toHaveText('2 active incidents need review');
  await expect(entry.locator('#buzz-overview-context')).toHaveText('Example treebark · Camera (treebark)');
  await entry.getByRole('button', { name: /View incidents/ }).click();

  const inbox = page.locator('#buzz-inbox'), detail = page.locator('#buzz-detail'), list = page.locator('#buzz-list');
  await expect(list).toContainText('Expected camera frames missing');
  await expect(list).toContainText('Server sensor-history delivery stalled');
  await expect(detail.getByRole('heading', { level: 3 })).toHaveText('Expected camera frames missing');
  await expect(detail).toContainText('Affected camera');
  await capture(info, inbox, 'buzz-track3-desktop');

  await list.getByRole('button', { name: /Server sensor-history delivery stalled/ }).click();
  await expect(detail.getByRole('heading', { level: 3 })).toHaveText('Server sensor-history delivery stalled');
  await expect(detail).toContainText('Affected probes');

  await page.setViewportSize({ width: 390, height: 844 });
  await capture(info, detail, 'buzz-track3-mobile');

  await page.setViewportSize({ width: 320, height: 800 });
  const scale = await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
  const width = await inbox.evaluate(el => ({ box: el.clientWidth, scroll: el.scrollWidth, viewport: innerWidth }));
  expect(width.scroll).toBeLessThanOrEqual(width.box + 1);
  expect(width.box).toBeLessThanOrEqual(width.viewport);
  await scale.evaluate(el => el.remove());
});

test('Keeper manages personal alerts outside Owner setup with persistent live regions', async ({ page }, info) => {
  const f = await install(page, true, 'keeper');
  f.pushSubs.push('https://web.push.apple.com/retired-device', 'https://web.push.apple.com/second-device');
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/?tab=tab-settings&settings=residents-care');
  const personal = page.locator('#buzz-personal-controls');
  await expect(personal).toBeVisible();
  await expect(page.locator('#buzz-monitoring-toggle')).toBeHidden();
  await expect(personal.getByRole('switch', { name: 'Closed-tab Web Push', exact: true })).toBeVisible();
  const help = personal.locator('#buzz-settings-push-help');
  await expect(help).toHaveText('');
  await expect(help).not.toHaveCSS('display', 'none');
  const clear = personal.getByRole('button', { name: 'Remove all my browsers' });
  await expect(clear).toBeVisible();
  await capture(info, personal, 'buzz-keeper-settings-desktop');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(clear).toBeVisible();
  await capture(info, personal, 'buzz-keeper-settings-mobile');
  await page.setViewportSize({ width: 320, height: 780 });
  await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
  await clear.press('Enter');
  const review = page.locator('#system-dialog-modal');
  await expect(review).toContainText('every browser');
  await expect(review.locator('#system-dialog-confirm')).toBeInViewport();
  expect(await review.evaluate(el => el.scrollWidth <= innerWidth)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(clear).toBeFocused();
  expect(f.writes).toEqual([]);
  expect(f.pushSubs).toHaveLength(2);
  await clear.click();
  await review.locator('#system-dialog-confirm').click();
  await expect(clear).toBeHidden();
  await expect(page.locator('#buzz-push-clear')).toHaveJSProperty('hidden', true);
  expect(f.pushSubs).toEqual([]);
  expect(f.writes).toEqual([{ path: '/api/buzz/push/subscriptions', body: null }]);
});

const syntheticPushKeys = {
  p256dh: require('node:crypto').createECDH('prime256v1').generateKeys().toString('base64url'),
  auth: require('node:crypto').randomBytes(16).toString('base64url')
};

async function mockPushBrowser(page, existing = false) {
  await page.addInitScript(({ reuse, keys }) => {
    let activeSub = null;
    const endpoint = 'https://fcm.googleapis.com/fcm/send/smoke-browser-token';
    const makeSub = appKey => ({
      endpoint,
      options: { applicationServerKey: appKey },
      toJSON: () => ({ endpoint, keys }),
      unsubscribe: async () => {
        window.syntheticRetirements++;
        if (window.cleanupPending) await window.cleanupPending;
        if (window.syntheticRemovalBlocked) return false;
        activeSub = null;
        return true;
      }
    });
    window.syntheticRetirements = 0;
    if (reuse) {
      const key = new Uint8Array(65).fill(7);
      key[0] = 4;
      activeSub = makeSub(key.buffer);
    }
    Object.defineProperty(PushManager.prototype, 'getSubscription', {
      configurable: true,
      value: async () => activeSub
    });
    Object.defineProperty(PushManager.prototype, 'subscribe', {
      configurable: true,
      value: async ({ applicationServerKey }) => {
        activeSub = makeSub(applicationServerKey);
        return activeSub;
      }
    });
  }, { reuse: existing, keys: syntheticPushKeys });
}

// A verified account can still get a revision when signing metadata is unavailable.
function unavailablePushStatus(route) {
  return route.fulfill({ status: 503, headers: { 'X-Gaia-Buzz-Revision': `synthetic-view-${accountId}` }, json: {} });
}

async function exerciseTransfer(page, context, refused) {
  await context.grantPermissions(['notifications']);
  await mockPushBrowser(page);
  const first = await install(page, true);
  const start = '/?tab=tab-settings&settings=setup-hardware';
  const toggle = '#buzz-settings-push-toggle';
  await page.goto(start);
  await expect(page.locator(toggle)).toBeEnabled();
  await page.evaluate(() => { window.syntheticRemovalBlocked = true; });
  const sent = Promise.withResolvers(), release = Promise.withResolvers();
  first.push.beforeReceipt = () => { sent.resolve(); return release.promise; };
  await page.locator(toggle).click();
  await sent.promise;
  await page.route(url => url.pathname === '/api/buzz/push', unavailablePushStatus);
  const reads = first.reads();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect.poll(first.reads).toBeGreaterThan(reads);
  release.resolve();
  const remove = page.locator('#buzz-settings-push-clear');
  await expect(remove).toBeVisible();
  await expect(remove).toBeEnabled();
  await expect(page.locator(toggle)).toBeDisabled();
  await expect(page.locator('#buzz-settings-push-help')).toContainText('Alerts may still arrive');
  expect(await page.evaluate(() => window.syntheticRetirements)).toBe(2);
  await page.evaluate(() => { window.syntheticRemovalBlocked = false; });
  await remove.click();
  await page.keyboard.press('Escape');
  await expect(remove).toBeFocused();
  const successor = await context.newPage();
  try {
    await mockPushBrowser(successor, true);
    const next = await install(successor, true, 'owner', 'successor');
    next.push.reuse = true;
    next.push.limit = refused;
    next.push.beforeReceipt = () => { first.pushSubs.length = 0; };
    await successor.goto(new URL(start, page.url()).href);
    await successor.locator(toggle).click();
    await expect(successor.locator(toggle)).toBeEnabled();
    await expect(successor.locator(toggle)).toBeChecked({ checked: !refused });
    await expect(successor.locator('#buzz-settings-push-help')).toHaveText(refused
      ? 'Push subscription limit reached. Turn off push on another browser, or remove all your browsers here.' : '');
    expect(next.writes).toEqual([{ path: '/api/buzz/push/subscribe', body: expect.objectContaining({
      reuse: true, endpoint: first.writes[0].body.endpoint }) }]);
    await page.route(url => url.pathname === '/api/experimental-features', route =>
      route.fulfill({ json: { features: { keeper_ai: false, blue_whale: false, monitoring_incidents: false } } }));
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(page.locator('#experimental-monitoring-incidents-status')).toHaveAttribute('data-state', 'off');
    const retired = await page.evaluate(() => navigator.locks.request('gaia.buzz.subscription', () => window.syntheticRetirements));
    expect(retired).toBe(2);
    expect(await successor.evaluate(() => window.syntheticRetirements)).toBe(0);
    expect(first.pushSubs).toHaveLength(Number(refused));
    expect(next.pushSubs).toHaveLength(Number(!refused));
    await expect(successor.locator(toggle)).toBeChecked({ checked: !refused });
    expect(first.writes).toHaveLength(1);
    expect([...first.errors, ...next.errors]).toEqual([]);
  } finally { await successor.close(); }
}

test('a stalled local removal allows confirmed account revocation without releasing the browser lock', async ({ page, context }) => {
  await context.grantPermissions(['notifications']);
  await mockPushBrowser(page);
  const f = await install(page, true);
  const sent = Promise.withResolvers(), release = Promise.withResolvers();
  f.push.beforeReceipt = () => { sent.resolve(); return release.promise; };
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/?tab=tab-settings&settings=setup-hardware');
  await page.evaluate(() => {
    window.cleanupPending = new Promise(resolve => { window.finishCleanup = resolve; });
  });
  const toggle = page.locator('#buzz-settings-push-toggle');
  const help = page.locator('#buzz-settings-push-help');
  const clear = page.locator('#buzz-settings-push-clear');
  const locked = () => page.evaluate(async () => (await navigator.locks.query()).held.some(lock => lock.name === 'gaia.buzz.subscription'));
  await toggle.click();
  await sent.promise;
  const reads = f.reads();
  await page.route(url => url.pathname === '/api/buzz/push', unavailablePushStatus);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect.poll(f.reads).toBeGreaterThan(reads);
  release.resolve();
  await expect(help).toContainText('Alerts may still arrive', { timeout: 18000 });
  await expect(clear).toBeEnabled();
  await expect(toggle).toBeDisabled();
  expect(await locked()).toBe(true);
  await clear.click();
  await expect(page.locator('#system-dialog-modal')).toContainText('every browser');
  await page.keyboard.press('Escape');
  await expect(clear).toBeFocused();
  expect(f.writes).toHaveLength(1);
  await clear.click();
  await page.locator('#system-dialog-confirm').click();
  await expect(clear).toBeHidden();
  expect(await locked()).toBe(true);
  expect(f.pushSubs).toHaveLength(0);
  await page.evaluate(() => window.finishCleanup());
  await expect.poll(locked).toBe(false);
  await expect(help).not.toContainText('Alerts may still arrive');
  expect(f.writes.map(write => write.path)).toEqual(['/api/buzz/push/subscribe', '/api/buzz/push/subscriptions']);
  expect(f.errors).toEqual([]);
});

test('an unverified new push enrollment stops inside the lock and requires another gesture', async ({ page, context }) => {
  await context.grantPermissions(['notifications']);
  await mockPushBrowser(page);
  const f = await install(page, true);
  await page.goto('/?tab=tab-settings&settings=setup-hardware');
  const toggle = page.locator('#buzz-settings-push-toggle');
  const help = page.locator('#buzz-settings-push-help');
  await expect(toggle).toBeEnabled();
  const sent = Promise.withResolvers(), release = Promise.withResolvers();
  f.push.beforeReceipt = () => { sent.resolve(); return release.promise; };
  await toggle.click();
  await sent.promise;
  const status = url => url.pathname === '/api/buzz/push';
  await page.route(status, route => route.fulfill({ status: 503, json: {} }));
  const reads = f.reads();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect.poll(f.reads).toBeGreaterThan(reads);
  release.resolve();
  await expect(help).toHaveAttribute('aria-live', 'polite');
  await expect(help).toContainText('Turn on Web Push again');
  await expect(toggle).toBeDisabled();
  const clear = page.locator('#buzz-settings-push-clear');
  await expect(clear).toBeVisible();
  await expect(clear).toBeDisabled();
  // The failed read above had no revision in the new request lifetime.
  // A verified error response restores only separately confirmed opt-out.
  await page.unroute(status);
  await page.route(status, unavailablePushStatus);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(clear).toBeEnabled();
  await expect(toggle).toBeDisabled();
  await expect(help).toContainText('Turn on Web Push again');
  expect(f.writes).toHaveLength(1);
  expect(await page.evaluate(() => window.syntheticRetirements)).toBe(1);
  await page.unroute(status);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(toggle).toBeEnabled();
  await expect(toggle).not.toBeChecked();
  expect(f.writes).toHaveLength(1);
  await toggle.click();
  await expect(toggle).toBeChecked();
  await expect(help).toBeEmpty();
  expect(f.writes.map(write => write.path)).toEqual(['/api/buzz/push/subscribe', '/api/buzz/push/subscribe']);
  expect(f.errors).toEqual([]);
});

for (const refused of [false, true]) {
  test(`MS-55 a later denial respects a second tab's ${refused ? 'refused' : 'successful'} transfer of the identical endpoint`,
    async ({ page, context }) => exerciseTransfer(page, context, refused));
}

for (const view of ['Settings', 'Reports']) {
  test(`${view} keeps keyboard focus after confirmed Web Push removal during local cleanup`, async ({ page, context }) => {
    await context.grantPermissions(['notifications']);
    await mockPushBrowser(page);
    const f = await install(page, true);
    f.pushSubs.push('https://web.push.apple.com/other-browser');
    await page.route(url => url.pathname === '/api/buzz/push/subscribe', route => {
      expect(new URL(route.request().url()).search).toBe('?writeProtocol=1');
      expect(route.request().headers()['x-gaia-buzz-ticket']).toBe('synthetic-subscribe');
      return route.fulfill({ status: 503, json: { code: 'BUZZ_UNAVAILABLE' } });
    });
    // The recovery controller checks a lost write before rolling back. Keep
    // its outcome uncertain while the browser holds the cleanup operation.
    await page.route(url => url.pathname === '/api/buzz/push/intent', route => {
      if (route.request().postDataJSON().operation !== 'settle') return route.fallback();
      expect(route.request().headers()['x-gaia-buzz-ticket']).toBe('synthetic-subscribe');
      return route.fulfill({ status: 503, json: { code: 'BUZZ_UNAVAILABLE' } });
    });
    await page.goto('/?tab=tab-settings&settings=setup-hardware');
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await page.evaluate(() => {
      window.cleanupPending = new Promise(resolve => { window.finishCleanup = resolve; });
    });
    if (view === 'Reports') {
      await page.locator('#buzz-open-inbox').click();
      await page.locator('#buzz-delivery > summary').click();
    }
    const prefix = view === 'Reports' ? '#buzz-push' : '#buzz-settings-push';
    const toggle = page.locator(`${prefix}-toggle`), clear = page.locator(`${prefix}-clear`);
    await expect(toggle).toBeEnabled();
    await toggle.click();
    await expect(page.locator(`${prefix}-help`)).toContainText('Alerts may still arrive', { timeout: 18000 });
    await expect(clear).toBeEnabled();
    await clear.focus();
    await expect(clear).toBeFocused();
    await page.keyboard.press('Enter');
    await page.locator('#system-dialog-confirm').press('Enter');
    await expect(clear).toBeHidden();
    await expect(toggle).toBeDisabled();
    await expect(page.locator(`${prefix}-desc`)).toBeFocused();
    await page.evaluate(() => window.finishCleanup());
    await expect(toggle).toBeEnabled();
    await expect(page.locator(`${prefix}-desc`)).toBeFocused();
    expect(f.writes).toEqual([{ path: '/api/buzz/push/subscriptions', body: null }]);
    expect(f.errors).toEqual([]);
  });
}

test('Settings and Reports expose closed-tab Web Push opt-in, unsubscribe, and responsive 320px/200% layout', async ({ page, context }, info) => {
  await context.grantPermissions(['notifications']);
  await mockPushBrowser(page);

  const f = await install(page, true);
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto('/?tab=tab-settings&settings=setup-hardware');
  const controls = page.locator('#buzz-monitoring-controls');
  await expect(controls).toBeVisible();
  const settingsPushSwitch = controls.getByRole('switch', { name: 'Closed-tab Web Push', exact: true });
  await expect(settingsPushSwitch).not.toBeChecked();
  await expect(settingsPushSwitch).toBeEnabled();

  await settingsPushSwitch.click();
  await expect(settingsPushSwitch).toBeChecked();
  expect(f.writes).toContainEqual({
    path: '/api/buzz/push/subscribe',
    body: expect.objectContaining({ endpoint: 'https://fcm.googleapis.com/fcm/send/smoke-browser-token' })
  });
  await capture(info, controls, 'buzz-track4-settings-desktop');

  // Verify synced state in Reports -> Monitoring incidents -> Browser notifications disclosure.
  await page.locator('#buzz-open-inbox').click();
  const delivery = page.locator('#buzz-delivery');
  await delivery.locator(':scope > summary').click();
  const inboxPushSwitch = delivery.getByRole('switch', { name: 'Closed-tab Web Push', exact: true });
  await expect(inboxPushSwitch).toBeChecked();
  await capture(info, delivery, 'buzz-track4-inbox-delivery-desktop');

  // Mobile 390px layout & touch targets.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(async () => (await inboxPushSwitch.locator('xpath=ancestor::label').boundingBox()).height).toBeGreaterThanOrEqual(44);
  await capture(info, delivery, 'buzz-track4-inbox-delivery-mobile');

  // Clean unsubscribe from Reports disclosure updates Settings too.
  await inboxPushSwitch.click();
  await expect(inboxPushSwitch).not.toBeChecked();
  expect(f.writes).toContainEqual({
    path: '/api/buzz/push/unsubscribe',
    body: { endpoint: 'https://fcm.googleapis.com/fcm/send/smoke-browser-token' }
  });

  // Return to Settings on mobile + 320px at 200% text with zero overflow.
  await page.goto('/?tab=tab-settings&settings=setup-hardware');
  await expect(settingsPushSwitch).not.toBeChecked();
  await expect.poll(async () => (await settingsPushSwitch.locator('xpath=ancestor::label').boundingBox()).height).toBeGreaterThanOrEqual(44);
  await capture(info, controls, 'buzz-track4-settings-mobile');

  await page.setViewportSize({ width: 320, height: 800 });
  const scale = await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
  const reflow = await controls.evaluate(el => ({ box: el.clientWidth, scroll: el.scrollWidth, viewport: innerWidth }));
  expect(reflow.scroll).toBeLessThanOrEqual(reflow.box + 1);
  expect(reflow.box).toBeLessThanOrEqual(reflow.viewport);
  await scale.evaluate(el => el.remove());
  expect(f.errors).toEqual([]);
});
