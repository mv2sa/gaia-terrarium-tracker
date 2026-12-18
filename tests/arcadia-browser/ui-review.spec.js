const fs = require('fs');
const path = require('path');
const { expect, test } = require('@playwright/test');
const { TARGET_DEFINITIONS } = require('./ui-review-targets');

const ANCHOR_DATE = '2026-07-17';
const STABLE_ARTIFACT_ROOT = path.join(__dirname, '..', '.tmp', 'ui-review', 'evidence');
const ARTIFACT_ROOT = process.env.UI_REVIEW_RUN_ROOT
  ? path.join(process.env.UI_REVIEW_RUN_ROOT, 'evidence')
  : STABLE_ARTIFACT_ROOT;
const SETUP_TOKEN = process.env.UI_REVIEW_SETUP_TOKEN;
const SYNTHETIC_CREDENTIALS = Object.freeze({
  username: 'UiReviewFixture',
  email: 'ui-review@example.invalid',
  password: 'synthetic-ui-review-password'
});
const VIEWPORTS = Object.freeze({
  desktop: { width: 1440, height: 1000 },
  mobile: { width: 390, height: 844 }
});
const TARGETS = new Map(TARGET_DEFINITIONS.map(target => [target.id, target]));

function reviewOptions() {
  if (!process.env.UI_REVIEW_OPTIONS) {
    throw new Error('UI_REVIEW_OPTIONS is missing. Run this spec through npm run test:ui:review.');
  }
  const options = JSON.parse(process.env.UI_REVIEW_OPTIONS);
  if (!Array.isArray(options.targetIds) || !options.targetIds.length) {
    throw new Error('Targeted UI review resolved no targets.');
  }
  if (!Array.isArray(options.viewports) || !options.viewports.length) {
    throw new Error('Targeted UI review resolved no viewports.');
  }
  if (options.targetIds.some(id => !TARGETS.has(id))) {
    throw new Error('Targeted UI review received an unknown canonical target ID.');
  }
  return options;
}

function redact(value) {
  let text = String(value || '')
    .replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, '')
    .replaceAll(SETUP_TOKEN || '__unset_setup_token__', '[redacted-token]')
    .replaceAll(SYNTHETIC_CREDENTIALS.username, '[redacted-user]')
    .replaceAll(SYNTHETIC_CREDENTIALS.email, '[redacted-email]')
    .replaceAll(SYNTHETIC_CREDENTIALS.password, '[redacted-password]')
    .replace(/\b[\w.+-]+@[\w.-]+\b/g, '[redacted-email]')
    .replace(/\b(tt_session|setupToken|password|token|cookie|authorization)(\s*[:=]\s*)[^\s,;]+/gi, '$1$2[redacted]');
  text = text.replace(/https?:\/\/[^\s)]+/gi, raw => {
    try {
      const parsed = new URL(raw);
      return `${parsed.origin}${parsed.pathname}`;
    } catch (_error) {
      return '[redacted-url]';
    }
  });
  return text.slice(0, 500);
}

function writeReport(report) {
  fs.mkdirSync(ARTIFACT_ROOT, { recursive: true, mode: 0o700 });
  const reportPath = path.join(ARTIFACT_ROOT, 'report.json');
  const temporaryPath = `${reportPath}.${process.pid}.tmp`;
  fs.writeFileSync(temporaryPath, `${JSON.stringify(report, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temporaryPath, reportPath);
  return reportPath;
}

async function installReviewGuards(page) {
  await page.addInitScript(() => {
    window.__uiReviewShellEvents = [];
    window.addEventListener('terrarium-app-shell-ready', () => window.__uiReviewShellEvents.push('ready'), { once: true });
    window.addEventListener('terrarium-app-shell-failed', () => window.__uiReviewShellEvents.push('failed'), { once: true });
  });
  await page.route(/^https?:\/\/(?!(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)).+/, route => route.abort('blockedbyclient'));
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  await page.route('https://fonts.gstatic.com/**', route => route.fulfill({ contentType: 'font/woff2', body: '' }));
}

function recordBrowserFailures(page, failures) {
  page.on('console', message => {
    if (message.type() !== 'error') return;
    const source = (typeof message.location === 'function' ? message.location()?.url : '') || '';
    if (/\/api\/cameras\/[^/]+\/live/.test(source)) return;
    // Chromium also reports a failed request as a bare console error without a location URL; when
    // so, suppress only the deliberate live-fallback statuses the IR-03 capture exercises.
    if (!source && /Failed to load resource.*status of (424|502|503|504)/.test(message.text())) return;
    failures.push(`console: ${message.text()}`);
  });
  page.on('pageerror', error => failures.push(`page: ${error.message}`));
  page.on('response', response => {
    const url = new URL(response.url());
    // The live camera endpoint's non-2xx JSON bodies are the honest fallback states the Overview
    // card is designed to render (and that the IR-03 capture below deliberately exercises), so they
    // are not UI failures.
    if (/^\/api\/cameras\/[^/]+\/live$/.test(url.pathname)) return;
    if ((url.hostname === '127.0.0.1' || url.hostname === 'localhost') && url.pathname.startsWith('/api/') && response.status() >= 400) {
      failures.push(`api: ${response.request().method()} ${url.pathname} ${response.status()}`);
    }
  });
  page.on('requestfailed', request => {
    const url = new URL(request.url());
    if (/^\/api\/cameras\/[^/]+\/live$/.test(url.pathname)) return;
    if ((url.hostname === '127.0.0.1' || url.hostname === 'localhost') && url.pathname.startsWith('/api/')) {
      failures.push(`api-network: ${request.method()} ${url.pathname} ${request.failure()?.errorText || 'failed'}`);
    }
  });
}

async function authenticateAndProvision(request) {
  if (!SETUP_TOKEN) throw new Error('The isolated Local Auth setup token was not provided by the Playwright config.');
  const status = await request.get('/api/auth/status');
  expect(status.ok(), 'Local Auth status must use the real protected endpoint.').toBeTruthy();
  const authStatus = await status.json();
  if (!authStatus.configured) {
    const setup = await request.post('/api/auth/setup', {
      data: {
        setupToken: SETUP_TOKEN,
        username: SYNTHETIC_CREDENTIALS.username,
        email: SYNTHETIC_CREDENTIALS.email,
        password: SYNTHETIC_CREDENTIALS.password,
        confirmPassword: SYNTHETIC_CREDENTIALS.password
      }
    });
    expect(setup.ok(), 'The isolated Local Auth setup request must succeed.').toBeTruthy();
  }
  const login = await request.post('/api/auth/login', {
    data: {
      email: SYNTHETIC_CREDENTIALS.email,
      password: SYNTHETIC_CREDENTIALS.password
    }
  });
  expect(login.ok(), 'The isolated Local Auth HTTP login must succeed.').toBeTruthy();

  const provision = await request.post('/api/demo/reset', { data: { anchorDate: ANCHOR_DATE } });
  expect(provision.ok(), 'The deterministic Arcadia fixture must provision through the real API.').toBeTruthy();
  expect((await provision.json()).anchorDate).toBe(ANCHOR_DATE);
}

function targetUrl(target) {
  if (!target.protected) return '/login';
  const params = new URLSearchParams({
    terrarium: 'demo-arcadia',
    date: ANCHOR_DATE,
    tab: target.tab
  });
  if (target.settings) params.set('settings', target.settings);
  return `/?${params.toString()}`;
}

async function waitForStableFrames(page) {
  await page.mouse.move(0, 0);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function assertNoHorizontalOverflow(page, targetId, viewportName) {
  const overflow = await page.evaluate(() => ({
    body: document.body.scrollWidth,
    document: document.documentElement.scrollWidth,
    viewport: window.innerWidth
  }));
  expect(
    Math.max(overflow.body, overflow.document),
    `${targetId} has horizontal overflow at ${viewportName}.`
  ).toBeLessThanOrEqual(overflow.viewport + 1);
}

async function waitForProtectedTarget(page, target) {
  const ready = page.waitForFunction(() => window.__uiReviewShellEvents?.includes('ready') === true);
  await page.goto(targetUrl(target), { waitUntil: 'domcontentloaded' });
  expect(new URL(page.url()).pathname, 'A protected target must not redirect to /login.').not.toBe('/login');
  await ready;
  await expect(page.locator(`#${target.tab}`)).toHaveClass(/active/);
  if (target.settings) {
    await expect(page.locator(`#settings-subpage-chip-${target.settings}`)).toHaveAttribute('aria-current', 'page');
  }
  await expect(page.locator(target.ready).first()).toBeVisible();

  if (target.id === 'overview') {
    await expect(page.locator('#overview-grid .overview-card')).toContainText('Arcadia');
  } else if (target.id === 'timeline') {
    await expect(page.locator('#timeline-list .timeline-entry-camera, #timeline-list .timeline-entry-upload, #timeline-list .timeline-entry-note').first()).toBeVisible();
  } else if (target.id === 'trends') {
    await expect(page.locator('#sensor-trends-meta')).toContainText('usable rows');
    await page.waitForFunction(() => ['chart-sensor-temp', 'chart-sensor-humidity', 'chart-sensor-gradient'].every(id => {
      const canvas = document.getElementById(id);
      const chart = window.Chart?.getChart?.(canvas);
      return chart && !chart.destroyed && chart.width > 0 && chart.height > 0;
    }));
  }
  await page.evaluate(() => window.scrollTo(0, 0));
}

async function waitForLoginTarget(page) {
  await page.goto('/login', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__ttAuthStatusReady !== undefined);
  await expect(page.getByRole('heading', { name: 'Sign in', exact: true })).toBeVisible();
  await expect(page.locator('#auth-form')).toBeVisible();
  await expect(page.locator('#setup-token-field')).toBeHidden();
  await page.evaluate(() => window.scrollTo(0, 0));
}

const LIVE_REVIEW_ENCLOSURE = Object.freeze({
  id: 'ui-review-live',
  name: 'Live review enclosure',
  icon: '🦎',
  theme: 'tropical',
  // Deliberately no FTP camera: live view is offered on a stored live config (`has_live_camera`)
  // even when `has_camera` is false, which is exactly the #748 gating this capture proves.
  has_camera: false,
  has_live_camera: true,
  has_sensors: true
});
// The live stub must look clearly different from the saved-snapshot placeholder (a Gaia mark), or
// the capture cannot prove the live frame rendered.
const LIVE_REVIEW_FRAME = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'demo', 'arcadia', 'media', 'arcadia-overview-night.jpg'));

function liveReviewOverviewPayload() {
  return {
    scope: 'installation',
    checked_at: `${ANCHOR_DATE}T12:00:00Z`,
    timezone: 'America/Los_Angeles',
    next_cursor: null,
    items: [{
      terrarium: LIVE_REVIEW_ENCLOSURE,
      sensors: { status: 'available', source: 'pi', checked_at: `${ANCHOR_DATE}T12:00:00Z`, live_basis: 'live', observed_at: `${ANCHOR_DATE}T12:00:00Z`, probes: [] },
      targets: { status: 'available', source: 'saved_baseline', values: {} },
      camera: {
        status: 'available',
        source: 'pi',
        checked_at: `${ANCHOR_DATE}T12:00:00Z`,
        source_time: `${ANCHOR_DATE}T12:00:00Z`,
        timestamp_basis: 'filesystem_mtime',
        freshness: 'fresh',
        media: { id: 'live-review', thumbnail_url: '/assets/brand/gaia-compact.svg', original_url: '/assets/brand/gaia-full.svg' }
      }
    }]
  };
}

// IR-03 review evidence: the shipped Overview harness only captures the Arcadia (demo) idle card,
// where live view is never offered. This drives the real Overview live card through its three
// visual states on a synthetic non-demo enclosure so a reviewer can inspect spacing, buttons, and
// alignment. Screenshots are review artifacts under the ignored tests/.tmp tree, not baselines.
async function captureOverviewLiveStates({ page, viewportName, artifactRoot }) {
  const viewport = VIEWPORTS[viewportName];
  expect(viewport, `Unsupported UI-review viewport: ${viewportName}`).toBeTruthy();
  let liveMode = 'ok';
  await page.route('**/api/demo/status', route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ provisioned: false, terrariumId: LIVE_REVIEW_ENCLOSURE.id })
  }));
  // Manual live view: the install-wide monitor setting is explicitly off for these captures.
  await page.route('**/api/live-monitor-mode', route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ enabled: false })
  }));
  await page.route('**/api/overview*', route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify(liveReviewOverviewPayload())
  }));
  await page.route('**/api/cameras/*/live*', route => liveMode === 'ok'
    ? route.fulfill({ status: 200, contentType: 'image/jpeg', body: LIVE_REVIEW_FRAME })
    : route.fulfill({ status: 424, contentType: 'application/json', body: JSON.stringify({ code: 'CAMERA_PIN_NOT_CONFIGURED', status: 'unavailable' }) }));

  const ready = page.waitForFunction(() => window.__uiReviewShellEvents?.includes('ready') === true);
  await page.goto('/?tab=tab-overview', { waitUntil: 'domcontentloaded' });
  await page.setViewportSize(viewport);
  await ready;
  const card = page.locator('#overview-grid .overview-card').first();
  await expect(card.locator('[data-overview-live]')).toBeVisible();

  const shots = [];
  const capture = async liveState => {
    await waitForStableFrames(page);
    await assertNoHorizontalOverflow(page, 'overview', viewportName);
    await page.evaluate(() => window.scrollTo(0, 0));
    const name = `overview-live--${liveState}-${viewportName}.png`;
    // Full-page so the camera card (and its live bar) is visible even when it sits below the fold
    // on the mobile viewport.
    await page.screenshot({ path: path.join(artifactRoot, name), fullPage: true, animations: 'disabled', caret: 'hide' });
    shots.push({
      target: 'overview',
      viewport: viewportName,
      route: '/',
      state: { tab: 'tab-overview', liveState },
      screenshot: path.relative(path.join(__dirname, '..', '..'), path.join(STABLE_ARTIFACT_ROOT, name))
    });
  };

  await capture('idle');
  await card.locator('[data-overview-live]').click();
  await expect(card.locator('[data-overview-live-badge]')).toBeVisible();
  await capture('live');
  await card.locator('[data-overview-live]').click();
  await expect(card.locator('[data-overview-live]')).toHaveText('Go live');
  liveMode = 'error';
  await card.locator('[data-overview-live]').click();
  await expect(card.locator('[data-overview-live-status]')).toContainText(/certificate approved/i);
  await expect(card.locator('[data-overview-snapshot-frame]')).toBeVisible();
  await capture('fallback');

  await page.unroute('**/api/demo/status');
  await page.unroute('**/api/live-monitor-mode');
  await page.unroute('**/api/overview*');
  await page.unroute('**/api/cameras/*/live*');
  return shots;
}

function liveMonitorOverviewPayload(count = 6) {
  const time = `${ANCHOR_DATE}T12:00:00Z`;
  return {
    scope: 'installation',
    checked_at: time,
    timezone: 'America/Los_Angeles',
    next_cursor: null,
    items: Array.from({ length: count }, (_, index) => {
      const enclosure = { id: `ui-review-monitor-${index}`, name: `Monitor enclosure ${index + 1}`, icon: '🦎', theme: 'tropical', has_camera: true, has_live_camera: true, has_sensors: true };
      return {
        terrarium: enclosure,
        sensors: { status: 'available', source: 'pi', checked_at: time, live_basis: 'live', observed_at: time, probes: [] },
        targets: { status: 'available', source: 'saved_baseline', values: {} },
        camera: {
          status: 'available', source: 'pi', checked_at: time, source_time: time,
          timestamp_basis: 'filesystem_mtime', freshness: 'fresh',
          media: { id: `monitor-${index}`, thumbnail_url: '/assets/brand/gaia-compact.svg', original_url: '/assets/brand/gaia-full.svg' }
        }
      };
    })
  };
}

// IR-06 review evidence: the monitor-mode wall auto-starts live view for six synthetic camera
// enclosures (no per-card click), plus the paused state caught from the Overview indicator.
async function captureOverviewMonitorMode({ page, viewportName, artifactRoot }) {
  const viewport = VIEWPORTS[viewportName];
  expect(viewport, `Unsupported UI-review viewport: ${viewportName}`).toBeTruthy();
  await page.route('**/api/demo/status', route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ provisioned: false, terrariumId: 'ui-review-monitor-0' })
  }));
  await page.route('**/api/live-monitor-mode', route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ enabled: true })
  }));
  await page.route('**/api/overview*', route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify(liveMonitorOverviewPayload(6))
  }));
  await page.route('**/api/cameras/*/live*', route => route.fulfill({ status: 200, contentType: 'image/jpeg', body: LIVE_REVIEW_FRAME }));

  const ready = page.waitForFunction(() => window.__uiReviewShellEvents?.includes('ready') === true);
  await page.goto('/?tab=tab-overview', { waitUntil: 'domcontentloaded' });
  await page.setViewportSize(viewport);
  await ready;
  await expect(page.locator('[data-overview-live-badge]').first()).toBeVisible();
  // Let the ramped wall finish and every live frame decode before the review capture, so the
  // stitched full-page screenshot does not show blank off-screen tiles.
  await expect(page.locator('#overview-monitor-text')).toContainText(/6 live/);
  await page.waitForFunction(() => {
    const images = [...document.querySelectorAll('[data-overview-live-image]')];
    return images.length === 6 && images.every(image => !image.hidden && image.complete && image.naturalWidth > 0);
  });

  const shots = [];
  const capture = async state => {
    await waitForStableFrames(page);
    await assertNoHorizontalOverflow(page, 'overview', viewportName);
    await page.evaluate(() => window.scrollTo(0, 0));
    const name = `overview-monitor--${state}-${viewportName}.png`;
    await page.screenshot({ path: path.join(artifactRoot, name), fullPage: true, animations: 'disabled', caret: 'hide' });
    shots.push({
      target: 'overview',
      viewport: viewportName,
      route: '/',
      state: { tab: 'tab-overview', monitorMode: state },
      screenshot: path.relative(path.join(__dirname, '..', '..'), path.join(STABLE_ARTIFACT_ROOT, name))
    });
  };

  await capture('wall');
  await page.locator('#btn-overview-monitor-toggle').click();
  await expect(page.locator('#btn-overview-monitor-toggle')).toHaveText('Resume');
  await expect(page.locator('[data-overview-live]').first()).toHaveText('Go live');
  // IR-08: monitor mode owns the auto-start, so a paused tile offers no per-tile Go live.
  await expect(page.locator('[data-overview-live]').first()).toBeHidden();
  await capture('paused');

  await page.unroute('**/api/demo/status');
  await page.unroute('**/api/live-monitor-mode');
  await page.unroute('**/api/overview*');
  await page.unroute('**/api/cameras/*/live*');
  return shots;
}

const LIVE_CAMERA_FINGERPRINT = 'ab'.repeat(32);
const LIVE_CAMERA_CONFIG = Object.freeze({
  empty: { configured: false, host: '', port: 443, channel: 0, pinnedFingerprint: '', username: '', hasPassword: false },
  saved: { configured: true, host: '192.168.1.50', port: 443, channel: 0, pinnedFingerprint: LIVE_CAMERA_FINGERPRINT, username: 'keeper', hasPassword: true },
  // Saved but without an approved certificate: Test connection then returns the TOFU fingerprint.
  unpinned: { configured: true, host: '192.168.1.50', port: 443, channel: 0, pinnedFingerprint: '', username: 'keeper', hasPassword: true }
});

// IR-02/IR-07 retrofit: capture the Owner-only Settings → Setup & Hardware live-camera card in its
// empty, saved-credentials, and certificate-pinned states. The card is Owner-only and hidden in
// Demo scope, so this provisions a real non-demo terrarium, takes the app out of Demo Mode, and
// stubs only the Owner camera config/test endpoints the card reads.
async function captureSettingsLiveCameraStates({ page, viewportName, artifactRoot }) {
  const viewport = VIEWPORTS[viewportName];
  expect(viewport, `Unsupported UI-review viewport: ${viewportName}`).toBeTruthy();
  const registry = await (await page.request.get('/api/terrariums')).json().catch(() => ({}));
  const alreadyProvisioned = (registry.terrariums || []).some(item => item.id === LIVE_REVIEW_ENCLOSURE.id);
  if (!alreadyProvisioned) {
    await page.request.post('/api/terrariums', {
      data: { id: LIVE_REVIEW_ENCLOSURE.id, name: LIVE_REVIEW_ENCLOSURE.name, icon: LIVE_REVIEW_ENCLOSURE.icon, theme: LIVE_REVIEW_ENCLOSURE.theme, has_camera: true, has_sensors: true }
    });
  }
  // Leave Demo Mode so the Owner-only live-camera card is not gated off for the demo scope.
  await page.route('**/api/demo/status', route => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ provisioned: false, terrariumId: LIVE_REVIEW_ENCLOSURE.id })
  }));
  // Leaving Demo Mode makes unrelated cards on this subpage fetch real data the isolated workspace
  // cannot serve (sensors map 409, account roster 403, live monitor mode 403). None belong to this
  // capture.
  await page.route('**/api/sensors/map*', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ probes: [] }) }));
  await page.route('**/api/auth/accounts*', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ accounts: [] }) }));
  await page.route('**/api/live-monitor-mode', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ enabled: false }) }));
  let configMode = 'empty';
  await page.route('**/api/cameras/*/config*', route => {
    const config = route.request().method() === 'GET' ? LIVE_CAMERA_CONFIG[configMode] : LIVE_CAMERA_CONFIG.saved;
    return route.fulfill({
      headers: { 'X-Camera-Revision': 'review' },
      contentType: 'application/json',
      body: JSON.stringify(config)
    });
  });
  // Test connection pins the certificate in the background: the first probe returns the discovered
  // fingerprint, and the follow-up verification succeeds once it is pinned.
  let testCalls = 0;
  await page.route('**/api/cameras/*/test*', route => {
    testCalls += 1;
    return route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify(testCalls === 1
        ? { requiresPinApproval: true, fingerprint: LIVE_CAMERA_FINGERPRINT }
        : { ok: true, fingerprint: LIVE_CAMERA_FINGERPRINT })
    });
  });

  const shots = [];
  const capture = async label => {
    await waitForStableFrames(page);
    await assertNoHorizontalOverflow(page, 'settings/setup-hardware', viewportName);
    const name = `settings-live-camera--${label}-${viewportName}.png`;
    await page.screenshot({ path: path.join(artifactRoot, name), fullPage: true, animations: 'disabled', caret: 'hide' });
    shots.push({
      target: 'settings/setup-hardware',
      viewport: viewportName,
      route: '/',
      state: { tab: 'tab-settings', settings: 'setup-hardware', liveCameraState: label },
      screenshot: path.relative(path.join(__dirname, '..', '..'), path.join(STABLE_ARTIFACT_ROOT, name))
    });
  };
  const openCard = async () => {
    const ready = page.waitForFunction(() => window.__uiReviewShellEvents?.includes('ready') === true);
    await page.goto(`/?terrarium=${LIVE_REVIEW_ENCLOSURE.id}&tab=tab-settings&settings=setup-hardware`, { waitUntil: 'domcontentloaded' });
    await page.setViewportSize(viewport);
    await ready;
    await expect(page.locator('#live-camera-section')).toBeVisible();
    const content = page.locator('#live-camera-section .settings-section-content');
    if (await content.evaluate(el => el.hidden).catch(() => true)) {
      await page.locator('#live-camera-section .settings-section-toggle').click();
    }
    await expect(page.locator('#live-camera-form')).toBeVisible();
  };

  configMode = 'empty';
  await openCard();
  // Prove the shared help affordance is wired end to end: the trigger opens the unified tooltip.
  await page.locator('#live-camera-section .help-trigger').click();
  await expect(page.locator('[role="tooltip"]')).toBeVisible();
  await page.keyboard.press('Escape');
  await capture('empty');
  configMode = 'saved';
  await openCard();
  await capture('saved-masked');
  configMode = 'unpinned';
  testCalls = 0;
  await openCard();
  await page.locator('#btn-live-camera-test').click();
  await expect(page.locator('#live-camera-status')).toContainText('Camera certificate pinned');
  await capture('certificate-pinned');

  // The Live monitor mode form is a sibling of the temperature form inside Dashboard Configuration;
  // expand that section so its section boundary and spacing are visible in the retained capture.
  await openCard();
  const dashboard = page.locator('#dashboard-config-section');
  const dashboardContent = dashboard.locator('.settings-section-content');
  if (await dashboardContent.evaluate(el => el.hidden).catch(() => true)) {
    await dashboard.locator('.settings-section-toggle').click();
  }
  await expect(page.locator('#live-monitor-mode-form')).toBeVisible();
  await capture('dashboard-config');

  await page.unroute('**/api/demo/status');
  await page.unroute('**/api/sensors/map*');
  await page.unroute('**/api/auth/accounts*');
  await page.unroute('**/api/live-monitor-mode');
  await page.unroute('**/api/cameras/*/config*');
  await page.unroute('**/api/cameras/*/test*');
  return shots;
}

async function reviewTarget({ browser, page, target, viewportName, artifactRoot, failures }) {
  const viewport = VIEWPORTS[viewportName];
  expect(viewport, `Unsupported UI-review viewport: ${viewportName}`).toBeTruthy();
  let reviewPage = page;
  let loginContext = null;

  await page.setViewportSize(viewport);
  if (!target.protected) {
    loginContext = await browser.newContext({
      baseURL: new URL(test.info().project.use.baseURL).origin,
      locale: 'en-US',
      timezoneId: 'America/Los_Angeles',
      viewport
    });
    reviewPage = await loginContext.newPage();
    await installReviewGuards(reviewPage);
    recordBrowserFailures(reviewPage, failures);
  }

  try {
    if (target.protected) await waitForProtectedTarget(reviewPage, target);
    else await waitForLoginTarget(reviewPage);
    await waitForStableFrames(reviewPage);
    await assertNoHorizontalOverflow(reviewPage, target.id, viewportName);

    const screenshotName = `${target.id.replaceAll('/', '--')}-${viewportName}.png`;
    const screenshotPath = path.join(artifactRoot, screenshotName);
    await reviewPage.screenshot({ path: screenshotPath, animations: 'disabled', caret: 'hide' });
    return {
      target: target.id,
      viewport: viewportName,
      route: target.protected ? '/' : '/login',
      state: target.protected ? { tab: target.tab, settings: target.settings || null } : null,
      screenshot: path.relative(
        path.join(__dirname, '..', '..'),
        path.join(STABLE_ARTIFACT_ROOT, screenshotName)
      )
    };
  } finally {
    if (loginContext) await loginContext.close();
  }
}

test('targeted authenticated UI review captures only resolved surfaces', async ({ browser, page }) => {
  const options = reviewOptions();
  const failures = [];
  const captures = [];
  let outcome = 'passed';
  let failureMessage = null;

  await installReviewGuards(page);
  recordBrowserFailures(page, failures);
  await authenticateAndProvision(page.request);

  try {
    for (const targetId of options.targetIds) {
      for (const viewportName of options.viewports) {
        const capture = await reviewTarget({
          browser,
          page,
          target: TARGETS.get(targetId),
          viewportName,
          artifactRoot: ARTIFACT_ROOT,
          failures
        });
        captures.push(capture);
        if (targetId === 'overview') {
          captures.push(...await captureOverviewLiveStates({ page, viewportName, artifactRoot: ARTIFACT_ROOT }));
          captures.push(...await captureOverviewMonitorMode({ page, viewportName, artifactRoot: ARTIFACT_ROOT }));
        }
        if (targetId === 'settings/setup-hardware') {
          captures.push(...await captureSettingsLiveCameraStates({ page, viewportName, artifactRoot: ARTIFACT_ROOT }));
        }
      }
    }
    expect(failures, failures.map(redact).join('\n')).toEqual([]);
  } catch (error) {
    outcome = 'failed';
    failureMessage = redact(error.message);
    throw error;
  } finally {
    const reportPath = writeReport({
      schema_version: 1,
      run_id: process.env.UI_REVIEW_RUN_ID || null,
      generated_at: new Date().toISOString(),
      redacted: true,
      fixture: 'isolated-arcadia',
      outcome,
      mode: options.mode,
      note: options.note,
      targets: options.targetIds,
      viewports: options.viewports,
      changed_files: options.changedFiles || [],
      changed_mappings: options.mappings || [],
      captures,
      failures: failures.map(redact),
      failure_message: failureMessage
    });
    console.log(`UI_REVIEW_REPORT ${path.relative(path.join(__dirname, '..', '..'), reportPath)}`);
  }
});
