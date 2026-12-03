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
      await use({ ...launchOptions, env: { ...(launchOptions.env ?? process.env), TMPDIR: socketDir } });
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

async function install(page, started = false) {
  const status = { enabled: true, authenticated: true, user: { id: accountId, role: 'owner' } };
  const logs = await setupGhostEditsFixture(page, { authStatus: status });
  await page.route(url => url.pathname === '/api/demo/status', route => route.fulfill({ json: { provisioned: false } }));
  const snapshot = { accountId, timezone: 'America/Los_Angeles', episodes: [], mutes: [], waiting: [], monitoring: false,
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
    return route.fulfill({ json: { features: { keeper_ai: false, blue_whale: false, smart_plug_sync: false,
      timelapse_buffer: false, monitoring_incidents: flag } } });
  });
  const writes = [];
  await page.route(url => url.pathname.startsWith('/api/buzz'), async route => {
    const req = route.request(), url = new URL(req.url());
    expect(flag).toBe(true);
    expect(url.search).toBe('');
    expect(req.headers()['x-gaia-buzz-account']).toBe(accountId);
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
  return { writes, snapshot, reads: () => reads, ...logs };
}

async function capture(info, locator, name) {
  const path = info.outputPath(name + '.png');
  await locator.screenshot({ path, animations: 'disabled' });
  await info.attach(name, { path, contentType: 'image/png' });
}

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
  await expect(entry).toContainText('1 active incident needs review');
  await entry.getByRole('button', { name: /View incidents/ }).click();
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
  await expect(status).toContainText('Gaia checks sensor sources');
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

test('an opted-in running Chromium tab displays a new opening through the native notification worker', async ({ page, context }) => {
  const f = await install(page, true);
  await context.grantPermissions(['notifications']);
  await page.clock.install({ time: new Date(at) });
  await page.goto('/?tab=tab-reports');
  await page.locator('#buzz-reports').getByRole('button', { name: /View incidents/ }).click();
  const options = page.locator('#buzz-list details').filter({ has: page.locator('#buzz-delivery-toggle') });
  await options.locator('summary').click();
  await expect(page.locator('#buzz-delivery-state')).toHaveText('Off');
  expect(await page.evaluate(() => navigator.serviceWorker.getRegistrations().then(items => items.length))).toBe(0);
  const initialReads = f.reads();
  await options.getByRole('button', { name: 'Enable on this browser' }).click();
  await expect(page.locator('#buzz-delivery-state')).toHaveText('On');
  await expect.poll(f.reads).toBeGreaterThan(initialReads);
  Object.assign(f.snapshot, { episodes: [{ ...active, openedAt: at + 1000 }], checkedAt: at + 1000 });
  await page.clock.fastForward(15000);
  const notices = () => page.evaluate(async () => {
    const registration = await navigator.serviceWorker.getRegistration('/buzz-notifications/');
    return (await registration.getNotifications()).map(item => ({ title: item.title, body: item.body, id: item.data.id }));
  });
  await expect.poll(notices).toEqual([{ title: 'Gaia · Monitoring incident', body: 'A sensor source needs review. Open Gaia for details.', id: 'hub-out' }]);
  await page.clock.fastForward(15000);
  await expect.poll(notices).toHaveLength(1);
  await options.getByRole('button', { name: 'Disable on this browser' }).click();
  await expect(page.locator('#buzz-delivery-state')).toHaveText('Off');
  expect(f.writes).toEqual([]);
});
