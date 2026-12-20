'use strict';

const fs = require('fs');
const path = require('path');
const { sensorChannel } = require('../../lib/overview-channels');
const {
  DEFAULT_CAPTURE_BUDGETS,
  closeSafely,
  configurePageTimeouts,
  navigateAndWaitForShellReady,
  runBoundedCaptureStep,
  waitForFunctionBounded
} = require('./ui-review-wait');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const LIVE_REVIEW_FRAME = fs.readFileSync(
  path.join(REPO_ROOT, 'public', 'demo', 'arcadia', 'media', 'arcadia-overview-night.jpg')
);
const LIVE_REVIEW_ENCLOSURE = Object.freeze({
  id: 'ui-review-live',
  name: 'Live review enclosure',
  icon: '🦎',
  theme: 'tropical',
  // Deliberately no FTP camera in the Overview live payload: live view is offered on a stored
  // live config (`has_live_camera`) even when `has_camera` is false (#748 gating).
  has_camera: false,
  has_live_camera: true,
  has_sensors: true
});
const LIVE_CAMERA_FINGERPRINT = 'ab'.repeat(32);
const LIVE_CAMERA_CONFIG = Object.freeze({
  empty: { configured: false, host: '', port: 443, channel: 0, pinnedFingerprint: '', username: '', hasPassword: false },
  saved: { configured: true, host: '192.168.1.50', port: 443, channel: 0, pinnedFingerprint: LIVE_CAMERA_FINGERPRINT, username: 'keeper', hasPassword: true },
  unpinned: { configured: true, host: '192.168.1.50', port: 443, channel: 0, pinnedFingerprint: '', username: 'keeper', hasPassword: true }
});

function mixedProbeAges(time) {
  const now = Date.parse(time);
  return sensorChannel({
    contract_version: 'sensor-telemetry-v2', mode: 'live', timestamp: time,
    probe_series: [
      { series_id: 'canopy', recorded_label: 'Canopy', purpose: 'Upper air' },
      { series_id: 'floor', recorded_label: 'Floor', purpose: 'Lower air' }
    ],
    readings: {
      canopy: { timestamp: time, temp_c: 24, humidity_pct: 65 },
      floor: { timestamp: new Date(now - 2 * 3600000).toISOString(), temp_c: 21, humidity_pct: 73 }
    }
  }, now);
}

function liveReviewOverviewPayload(anchorDate) {
  const time = `${anchorDate}T12:00:00Z`;
  return {
    scope: 'installation',
    checked_at: time,
    timezone: 'America/Los_Angeles',
    next_cursor: null,
    items: [{
      terrarium: LIVE_REVIEW_ENCLOSURE,
      sensors: mixedProbeAges(time),
      targets: { status: 'missing', source: 'saved_baseline', values: {} },
      camera: {
        status: 'available',
        source: 'pi',
        checked_at: time,
        source_time: time,
        timestamp_basis: 'filesystem_mtime',
        freshness: 'fresh',
        media: { id: 'live-review', thumbnail_url: '/assets/brand/gaia-compact.svg', original_url: '/assets/brand/gaia-full.svg' }
      }
    }]
  };
}

function liveMonitorOverviewPayload(anchorDate, count = 6) {
  const time = `${anchorDate}T12:00:00Z`;
  return {
    scope: 'installation',
    checked_at: time,
    timezone: 'America/Los_Angeles',
    next_cursor: null,
    items: Array.from({ length: count }, (_, index) => ({
      terrarium: {
        id: `ui-review-monitor-${index}`,
        name: `Monitor enclosure ${index + 1}`,
        icon: '🦎',
        theme: 'tropical',
        has_camera: true,
        has_live_camera: true,
        has_sensors: true
      },
      sensors: mixedProbeAges(time),
      targets: { status: 'missing', source: 'saved_baseline', values: {} },
      camera: {
        status: 'available',
        source: 'pi',
        checked_at: time,
        source_time: time,
        timestamp_basis: 'filesystem_mtime',
        freshness: 'fresh',
        media: { id: `monitor-${index}`, thumbnail_url: '/assets/brand/gaia-compact.svg', original_url: '/assets/brand/gaia-full.svg' }
      }
    }))
  };
}

async function createIsolatedLiveFixture({
  browser,
  baseURL,
  credentials,
  demoContext,
  expect,
  budgets = DEFAULT_CAPTURE_BUDGETS
}) {
  const requestTimeout = budgets.apiRequestTimeoutMs;
  const liveContext = await browser.newContext({
    baseURL,
    locale: 'en-US',
    timezoneId: 'America/Los_Angeles'
  });

  try {
    const login = await liveContext.request.post('/api/auth/login', {
      data: { email: credentials.email, password: credentials.password },
      timeout: requestTimeout
    });
    expect(login.ok(), 'Isolated non-demo Owner login must succeed.').toBeTruthy();

    const liveDemoStatusResp = await liveContext.request.get('/api/demo/status', { timeout: requestTimeout });
    expect(liveDemoStatusResp.ok(), 'Isolated non-demo session must read /api/demo/status.').toBeTruthy();
    const liveDemoStatus = await liveDemoStatusResp.json();
    expect(liveDemoStatus.provisioned, 'Isolated live fixture session must not enter Demo Mode.').toBe(false);

    const existingRegistryResp = await liveContext.request.get('/api/terrariums', { timeout: requestTimeout });
    expect(existingRegistryResp.ok(), 'Isolated live session must read the real terrarium registry.').toBeTruthy();
    const existingRegistry = await existingRegistryResp.json();
    expect(existingRegistry.scope, 'Isolated live registry must never resolve to demo scope.').not.toBe('demo');

    const alreadyProvisioned = (existingRegistry.terrariums || []).some(item => item.id === LIVE_REVIEW_ENCLOSURE.id);
    if (!alreadyProvisioned) {
      const created = await liveContext.request.post('/api/terrariums', {
        data: {
          id: LIVE_REVIEW_ENCLOSURE.id,
          name: LIVE_REVIEW_ENCLOSURE.name,
          resident: 'Synthetic Resident',
          species: 'Synthetic Test Species',
          icon: LIVE_REVIEW_ENCLOSURE.icon,
          theme: LIVE_REVIEW_ENCLOSURE.theme,
          hasCamera: true,
          hasSensors: false
        },
        timeout: requestTimeout
      });
      expect(
        created.ok(),
        `Synthetic non-demo enclosure must provision in the isolated live fixture (status ${created.status()}).`
      ).toBeTruthy();
    }

    const liveRegistryResp = await liveContext.request.get('/api/terrariums', { timeout: requestTimeout });
    expect(liveRegistryResp.ok(), 'Isolated live registry must remain readable after provisioning.').toBeTruthy();
    const liveRegistry = await liveRegistryResp.json();
    expect(liveRegistry.scope, 'Isolated live registry must remain non-demo.').not.toBe('demo');
    expect(liveRegistry.needs_setup, 'Isolated live fixture must not require first-run setup.').toBe(false);
    expect((liveRegistry.terrariums || []).map(item => item.id)).toContain(LIVE_REVIEW_ENCLOSURE.id);
    expect((liveRegistry.terrariums || []).map(item => item.id)).not.toContain('demo-arcadia');

    if (demoContext) {
      const demoRegistryResp = await demoContext.request.get('/api/terrariums', { timeout: requestTimeout });
      expect(demoRegistryResp.ok(), 'Demo session registry must stay readable alongside live fixture.').toBeTruthy();
      const demoRegistry = await demoRegistryResp.json();
      expect(demoRegistry.scope, 'Demo fixture must remain strictly isolated in demo scope.').toBe('demo');
      expect((demoRegistry.terrariums || []).map(item => item.id)).toEqual(['demo-arcadia']);
    }

    return liveContext;
  } catch (error) {
    await closeSafely(liveContext);
    throw error;
  }
}

async function openIsolatedLivePage({
  liveContext,
  viewport,
  installReviewGuards,
  recordBrowserFailures,
  failures,
  budgets = DEFAULT_CAPTURE_BUDGETS,
  trackResource
}) {
  const page = await liveContext.newPage();
  if (typeof trackResource === 'function') trackResource(page);
  configurePageTimeouts(page, budgets);
  await page.setViewportSize(viewport);
  await installReviewGuards(page);
  recordBrowserFailures(page, failures);
  return page;
}

async function assertActiveSettingsShell(page, settingsId, panelSelector, expect) {
  await expect(page.locator('#tab-settings')).toHaveClass(/active/);
  await expect(page.locator('#tab-settings .settings-subpage-shell')).toBeVisible();
  await expect(page.locator('#settings-subpage-nav')).toHaveAttribute('data-hydra-ready', 'true');
  await expect(page.locator(`#settings-subpage-chip-${settingsId}`)).toBeVisible();
  await expect(page.locator(`#settings-subpage-chip-${settingsId}`)).toHaveAttribute('aria-current', 'page');
  if (panelSelector) {
    await expect(page.locator(panelSelector)).toBeVisible();
  }
}

async function ensureSectionExpanded(page, sectionSelector, expect) {
  const section = page.locator(sectionSelector);
  await expect(section).toBeVisible();
  const content = section.locator(':scope > .settings-section-content');
  const collapsed = await content.evaluate(el => el.hidden).catch(() => false);
  if (collapsed) {
    await section.locator(':scope > h3 > .settings-section-toggle, :scope > .settings-section-toggle').first().click();
  }
  await expect(content).toBeVisible();
}

async function setExperimentalFeature(request, feature, enabled, expect, { timeoutMs = DEFAULT_CAPTURE_BUDGETS.apiRequestTimeoutMs } = {}) {
  const response = await request.put('/api/experimental-features', {
    data: { feature, enabled },
    timeout: timeoutMs
  });
  expect(response.ok(), `PUT /api/experimental-features (${feature}=${enabled}) must succeed for isolated live Owner.`).toBeTruthy();
  const payload = await response.json();
  expect(payload?.features?.[feature], `Experimental feature ${feature} must confirm ${enabled}.`).toBe(enabled);
  return payload;
}

// IR-03 review evidence: drives the Overview live camera card through idle, live, and honest
// fallback states in an isolated non-demo Owner session (never spoofing /api/demo/status).
async function captureOverviewLiveStates({
  liveContext,
  viewport,
  viewportName,
  anchorDate,
  artifactRoot,
  stableArtifactRoot,
  installReviewGuards,
  recordBrowserFailures,
  waitForShellReady,
  waitForStableFrames,
  assertNoHorizontalOverflow,
  expect,
  budgets = DEFAULT_CAPTURE_BUDGETS,
  trackResource
}) {
  const failures = [];
  const shots = [];
  const page = await openIsolatedLivePage({
    liveContext,
    viewport,
    installReviewGuards,
    recordBrowserFailures,
    failures,
    budgets,
    trackResource
  });

  try {
    let liveMode = 'ok';
    await page.route('**/api/live-monitor-mode', route => route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ enabled: false })
    }));
    await page.route('**/api/overview*', route => route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify(liveReviewOverviewPayload(anchorDate))
    }));
    await page.route('**/api/cameras/*/live*', route => liveMode === 'ok'
      ? route.fulfill({ status: 200, contentType: 'image/jpeg', body: LIVE_REVIEW_FRAME })
      : route.fulfill({
        status: 424,
        contentType: 'application/json',
        body: JSON.stringify({ code: 'CAMERA_PIN_NOT_CONFIGURED', status: 'unavailable' })
      }));

    await navigateAndWaitForShellReady(
      page,
      `/?terrarium=${LIVE_REVIEW_ENCLOSURE.id}&date=${anchorDate}&tab=tab-overview`,
      {
        navigationTimeoutMs: budgets.navigationTimeoutMs,
        shellReadyTimeoutMs: budgets.shellReadyTimeoutMs,
        waitForShellReadyImpl: waitForShellReady
      }
    );
    await expect(page.locator('#demo-mode-ribbon')).toBeHidden();

    const card = page.locator('#overview-grid .overview-card').first();
    const liveToggle = card.locator('[data-overview-live]');
    await expect(liveToggle).toBeVisible();
    await expect(liveToggle).toHaveAttribute('aria-pressed', 'false');
    await expect(liveToggle).toHaveAttribute('aria-label', /Play live view/i);
    await card.locator('details[data-overview-detail="all-probes"] summary').click();
    await expect(card.locator('.overview-probe').filter({ hasText: 'Canopy' })).toContainText('Live probe');
    await expect(card.locator('.overview-probe').filter({ hasText: 'Floor' })).toContainText('Sensors offline · last reading');

    const capture = async liveState => {
      await waitForStableFrames(page, { timeoutMs: budgets.waitReadyTimeoutMs });
      await assertNoHorizontalOverflow(page, `overview (live:${liveState})`, viewportName);
      await page.evaluate(() => window.scrollTo(0, 0));
      const name = `overview-live--${liveState}-${viewportName}.png`;
      await page.screenshot({
        path: path.join(artifactRoot, name),
        fullPage: true,
        animations: 'disabled',
        caret: 'hide',
        timeout: budgets.screenshotTimeoutMs
      });
      shots.push({
        target: 'overview',
        viewport: viewportName,
        route: '/',
        state: { tab: 'tab-overview', fixture: 'live', liveState },
        screenshot: path.relative(REPO_ROOT, path.join(stableArtifactRoot, name))
      });
    };

    await capture('idle');

    await liveToggle.click();
    await expect(card.locator('[data-overview-live-badge]')).toBeVisible();
    await expect(liveToggle).toHaveAttribute('aria-pressed', 'true');
    await expect(liveToggle).toHaveText('Stop');
    await expect(liveToggle).toHaveAttribute('aria-label', /Stop live view/i);
    await waitForFunctionBounded(page, () => {
      const image = document.querySelector('#overview-grid .overview-card [data-overview-live-image]');
      return Boolean(image && !image.hidden && image.complete && image.naturalWidth > 0);
    }, { timeoutMs: budgets.liveFrameTimeoutMs, label: 'Overview live camera frame decode' });
    await capture('live');

    await liveToggle.click();
    await expect(card.locator('[data-overview-live-badge]')).toBeHidden();
    await expect(liveToggle).toHaveAttribute('aria-pressed', 'false');
    await expect(liveToggle).toHaveAttribute('aria-label', /Play live view/i);
    await expect(card.locator('[data-overview-live-status]')).toContainText(/stopped/i);

    liveMode = 'error';
    await liveToggle.click();
    await expect(card.locator('[data-overview-live-status]')).toContainText(/certificate approved/i);
    await expect(card.locator('[data-overview-snapshot-frame]')).toBeVisible();
    await expect(liveToggle).toHaveAttribute('aria-pressed', 'false');
    await capture('fallback');
  } finally {
    await closeSafely(page);
  }

  return { captures: shots, failures };
}

// IR-06/IR-08 review evidence: monitor-mode wall auto-starts live view for six synthetic enclosures
// in an isolated non-demo session, then captures the paused state with per-tile play hidden.
async function captureOverviewMonitorMode({
  liveContext,
  viewport,
  viewportName,
  anchorDate,
  artifactRoot,
  stableArtifactRoot,
  installReviewGuards,
  recordBrowserFailures,
  waitForShellReady,
  waitForStableFrames,
  assertNoHorizontalOverflow,
  expect,
  budgets = DEFAULT_CAPTURE_BUDGETS,
  trackResource
}) {
  const failures = [];
  const shots = [];
  const page = await openIsolatedLivePage({
    liveContext,
    viewport,
    installReviewGuards,
    recordBrowserFailures,
    failures,
    budgets,
    trackResource
  });

  try {
    await page.route('**/api/live-monitor-mode', route => route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ enabled: true })
    }));
    await page.route('**/api/overview*', route => route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify(liveMonitorOverviewPayload(anchorDate, 6))
    }));
    await page.route('**/api/cameras/*/live*', route => route.fulfill({
      status: 200,
      contentType: 'image/jpeg',
      body: LIVE_REVIEW_FRAME
    }));

    await navigateAndWaitForShellReady(
      page,
      `/?terrarium=${LIVE_REVIEW_ENCLOSURE.id}&date=${anchorDate}&tab=tab-overview`,
      {
        navigationTimeoutMs: budgets.navigationTimeoutMs,
        shellReadyTimeoutMs: budgets.shellReadyTimeoutMs,
        waitForShellReadyImpl: waitForShellReady
      }
    );
    await expect(page.locator('#demo-mode-ribbon')).toBeHidden();
    await expect(page.locator('[data-overview-live-badge]').first()).toBeVisible();
    await expect(page.locator('#overview-monitor-text')).toContainText(/6 live/);
    await waitForFunctionBounded(page, () => {
      const images = [...document.querySelectorAll('[data-overview-live-image]')];
      return images.length === 6 && images.every(image => !image.hidden && image.complete && image.naturalWidth > 0);
    }, { timeoutMs: budgets.monitorWallTimeoutMs, label: 'Overview monitor-mode 6-tile live wall decode' });

    const capture = async state => {
      await waitForStableFrames(page, { timeoutMs: budgets.waitReadyTimeoutMs });
      await assertNoHorizontalOverflow(page, `overview (monitor:${state})`, viewportName);
      await page.evaluate(() => window.scrollTo(0, 0));
      const name = `overview-monitor--${state}-${viewportName}.png`;
      await page.screenshot({
        path: path.join(artifactRoot, name),
        fullPage: true,
        animations: 'disabled',
        caret: 'hide',
        timeout: budgets.screenshotTimeoutMs
      });
      shots.push({
        target: 'overview',
        viewport: viewportName,
        route: '/',
        state: { tab: 'tab-overview', fixture: 'live', monitorMode: state },
        screenshot: path.relative(REPO_ROOT, path.join(stableArtifactRoot, name))
      });
    };

    await capture('wall');

    await page.locator('#btn-overview-monitor-toggle').click();
    await expect(page.locator('#btn-overview-monitor-toggle')).toHaveText('Resume');
    await expect(page.locator('#btn-overview-monitor-toggle')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('[data-overview-live-badge]').first()).toBeHidden();
    await expect(page.locator('[data-overview-live]').first()).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('[data-overview-live]').first()).toHaveAttribute('aria-label', /Play live view/i);
    // IR-08: monitor mode owns starting, so a paused tile offers no per-tile play control.
    await expect(page.locator('[data-overview-live]').first()).toBeHidden();
    await capture('paused');
  } finally {
    await closeSafely(page);
  }

  return { captures: shots, failures };
}

// IR-02/IR-07 review evidence: captures the Owner-only Settings → Setup & Hardware live-camera card
// in an isolated non-demo session, stubbing only hardware-less Pi sensors and Reolink config/test.
async function captureSettingsLiveCameraStates({
  liveContext,
  viewport,
  viewportName,
  anchorDate,
  artifactRoot,
  stableArtifactRoot,
  installReviewGuards,
  recordBrowserFailures,
  waitForShellReady,
  waitForStableFrames,
  assertNoHorizontalOverflow,
  expect,
  budgets = DEFAULT_CAPTURE_BUDGETS,
  trackResource
}) {
  const failures = [];
  const shots = [];
  const page = await openIsolatedLivePage({
    liveContext,
    viewport,
    installReviewGuards,
    recordBrowserFailures,
    failures,
    budgets,
    trackResource
  });

  try {
    // No physical Pi sensor hub runs in the isolated review server.
    await page.route('**/api/sensors/map*', route => route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ probes: [] })
    }));
    let configMode = 'empty';
    await page.route('**/api/cameras/*/config*', route => {
      const config = route.request().method() === 'GET' ? LIVE_CAMERA_CONFIG[configMode] : LIVE_CAMERA_CONFIG.saved;
      return route.fulfill({
        headers: { 'X-Camera-Revision': 'review' },
        contentType: 'application/json',
        body: JSON.stringify(config)
      });
    });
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

    const capture = async label => {
      await waitForStableFrames(page, { timeoutMs: budgets.waitReadyTimeoutMs });
      await assertNoHorizontalOverflow(page, `settings/setup-hardware (live-camera:${label})`, viewportName);
      await page.evaluate(() => window.scrollTo(0, 0));
      const name = `settings-live-camera--${label}-${viewportName}.png`;
      await page.screenshot({
        path: path.join(artifactRoot, name),
        fullPage: true,
        animations: 'disabled',
        caret: 'hide',
        timeout: budgets.screenshotTimeoutMs
      });
      shots.push({
        target: 'settings/setup-hardware',
        viewport: viewportName,
        route: '/',
        state: { tab: 'tab-settings', settings: 'setup-hardware', fixture: 'live', liveCameraState: label },
        screenshot: path.relative(REPO_ROOT, path.join(stableArtifactRoot, name))
      });
    };

    const openCard = async () => {
      await navigateAndWaitForShellReady(
        page,
        `/?terrarium=${LIVE_REVIEW_ENCLOSURE.id}&date=${anchorDate}&tab=tab-settings&settings=setup-hardware`,
        {
          navigationTimeoutMs: budgets.navigationTimeoutMs,
          shellReadyTimeoutMs: budgets.shellReadyTimeoutMs,
          waitForShellReadyImpl: waitForShellReady
        }
      );
      await expect(page.locator('#demo-mode-ribbon')).toBeHidden();
      await assertActiveSettingsShell(page, 'setup-hardware', '#settings-subpage-setup-hardware', expect);
      await ensureSectionExpanded(page, '#live-camera-section', expect);
      await expect(page.locator('#live-camera-form')).toBeVisible();
    };

    configMode = 'empty';
    await openCard();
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

    await openCard();
    await ensureSectionExpanded(page, '#dashboard-config-section', expect);
    await expect(page.locator('#live-monitor-mode-form')).toBeVisible();
    await capture('dashboard-config');
  } finally {
    await closeSafely(page);
  }

  return { captures: shots, failures };
}

async function runSingleDataSupportBackupCapture({
  liveContext,
  viewport,
  viewportName,
  anchorDate,
  backupEnabled,
  artifactRoot,
  stableArtifactRoot,
  installReviewGuards,
  recordBrowserFailures,
  waitForShellReady,
  waitForStableFrames,
  assertNoHorizontalOverflow,
  expect,
  budgets = DEFAULT_CAPTURE_BUDGETS,
  trackResource
}) {
  const failures = [];
  const page = await openIsolatedLivePage({
    liveContext,
    viewport,
    installReviewGuards,
    recordBrowserFailures,
    failures,
    budgets,
    trackResource
  });

  try {
    // No physical Pi sensor hub runs in the isolated review server; Settings still probes /api/sensors/map.
    await page.route('**/api/sensors/map*', route => route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ probes: [] })
    }));

    await navigateAndWaitForShellReady(
      page,
      `/?terrarium=${LIVE_REVIEW_ENCLOSURE.id}&date=${anchorDate}&tab=tab-settings&settings=data-support`,
      {
        navigationTimeoutMs: budgets.navigationTimeoutMs,
        shellReadyTimeoutMs: budgets.shellReadyTimeoutMs,
        waitForShellReadyImpl: waitForShellReady
      }
    );
    await expect(page.locator('#demo-mode-ribbon')).toBeHidden();
    await assertActiveSettingsShell(page, 'data-support', '#settings-subpage-data-support', expect);
    await expect(page.locator('#support-diagnostics-section')).toBeVisible();
    await expect(page.locator('#account-management-section')).toBeVisible();
    await expect(page.locator('#account-management-loading')).toBeHidden();

    if (backupEnabled) {
      await expect(page.locator('#data-protection-section')).toBeVisible();
      await expect(page.locator('#data-protection-section')).toHaveAttribute('data-experimental-state', 'on');
      await ensureSectionExpanded(page, '#data-protection-section', expect);
      await expect(page.locator('#data-protection-demo-unavailable')).toBeHidden();
      await expect(page.locator('#data-protection-live-controls')).toBeVisible();
      await expect(page.locator('#backup-selective')).toBeVisible();
      await expect(page.locator('#backup-selective')).toHaveAttribute('aria-busy', 'false');
      await expect(page.locator('#backup-selection-fields')).toBeEnabled();
      await expect(page.locator('#backup-enclosures')).toContainText(LIVE_REVIEW_ENCLOSURE.name);
      await expect(page.locator('#backup-enclosures')).not.toContainText('Arcadia');
      await expect(page.locator('#backup-health')).toBeVisible();
      await expect(page.locator('#backup-health')).toHaveAttribute('aria-busy', 'false');
      await expect(page.locator('#backup-health-refresh')).toBeEnabled();
      await expect(page.locator('#backup-key-status')).not.toContainText(/Checking managed backup-key availability/i);
    } else {
      await expect(page.locator('#data-protection-section')).toBeHidden();
      await expect(page.locator('#data-protection-section')).toHaveAttribute('data-experimental-state', 'off');
      await ensureSectionExpanded(page, '#support-diagnostics-section', expect);
      await expect(page.locator('#support-diagnostics-demo-unavailable')).toBeHidden();
      await expect(page.locator('#support-diagnostics-live-controls')).toBeVisible();
    }

    const label = backupEnabled ? 'backup-enabled' : 'backup-off';
    await waitForStableFrames(page, { timeoutMs: budgets.waitReadyTimeoutMs });
    await assertNoHorizontalOverflow(page, `settings/data-support (${label})`, viewportName);
    await page.evaluate(() => window.scrollTo(0, 0));
    const name = `settings-data-support--${label}-${viewportName}.png`;
    await page.screenshot({
      path: path.join(artifactRoot, name),
      fullPage: true,
      animations: 'disabled',
      caret: 'hide',
      timeout: budgets.screenshotTimeoutMs
    });

    return {
      capture: {
        target: 'settings/data-support',
        viewport: viewportName,
        route: '/',
        state: {
          tab: 'tab-settings',
          settings: 'data-support',
          fixture: 'live',
          backupFeature: backupEnabled ? 'enabled' : 'off'
        },
        screenshot: path.relative(REPO_ROOT, path.join(stableArtifactRoot, name))
      },
      failures
    };
  } finally {
    await closeSafely(page);
  }
}

// MS-27 review evidence: covers Data & Support in an isolated non-demo Owner session with Backup &
// Restore both default-off (`blue_whale: false`) and enabled (`blue_whale: true`), always restoring
// default-off afterward so flag state never leaks across viewports or targets.
async function captureSettingsDataSupportBackupStates(params) {
  const { liveContext, expect, budgets = DEFAULT_CAPTURE_BUDGETS } = params;
  const subStepTimeoutMs = budgets.stepTimeouts?.['settings-data-support-backup-single']
    || DEFAULT_CAPTURE_BUDGETS.stepTimeouts['settings-data-support-backup-single'];
  const captures = [];
  const failures = [];

  const runBoundedBackupState = async (label, backupEnabled) => {
    const activePages = new Set();
    return runBoundedCaptureStep({
      label,
      timeoutMs: subStepTimeoutMs,
      run: () => runSingleDataSupportBackupCapture({
        ...params,
        backupEnabled,
        budgets,
        trackResource: resource => activePages.add(resource)
      }),
      onTimeout: async () => {
        await Promise.all([...activePages].map(page => closeSafely(page)));
      }
    });
  };

  try {
    const initialResp = await liveContext.request.get('/api/experimental-features', {
      timeout: budgets.apiRequestTimeoutMs
    });
    expect(initialResp.ok(), 'Isolated live Owner must read /api/experimental-features.').toBeTruthy();
    const initial = await initialResp.json();
    if (initial?.features?.blue_whale !== false) {
      await setExperimentalFeature(liveContext.request, 'blue_whale', false, expect, {
        timeoutMs: budgets.apiRequestTimeoutMs
      });
    }
    const offResult = await runBoundedBackupState('backup-off', false);
    if (offResult.capture) captures.push(offResult.capture);
    failures.push(...offResult.failures.map(item => `[backup-off] ${item}`));
  } catch (error) {
    failures.push(`[backup-off] ${error && error.message ? error.message : String(error)}`);
  }

  try {
    await setExperimentalFeature(liveContext.request, 'blue_whale', true, expect, {
      timeoutMs: budgets.apiRequestTimeoutMs
    });
    const onResult = await runBoundedBackupState('backup-enabled', true);
    if (onResult.capture) captures.push(onResult.capture);
    failures.push(...onResult.failures.map(item => `[backup-enabled] ${item}`));
  } catch (error) {
    failures.push(`[backup-enabled] ${error && error.message ? error.message : String(error)}`);
  } finally {
    // A lost acknowledgement can still mean the isolated server changed its flag.
    try {
      await setExperimentalFeature(liveContext.request, 'blue_whale', false, expect, {
        timeoutMs: budgets.apiRequestTimeoutMs
      });
    } catch (restoreError) {
      failures.push(`[backup-restore-flag] ${restoreError && restoreError.message ? restoreError.message : String(restoreError)}`);
    }
  }

  return { captures, failures };
}

module.exports = {
  LIVE_REVIEW_ENCLOSURE,
  assertActiveSettingsShell,
  captureOverviewLiveStates,
  captureOverviewMonitorMode,
  captureSettingsDataSupportBackupStates,
  captureSettingsLiveCameraStates,
  createIsolatedLiveFixture,
  ensureSectionExpanded
};
