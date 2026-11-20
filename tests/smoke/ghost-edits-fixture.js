'use strict';

const path = require('path');
const { expect, test } = require('./smoke-server-fixture');

const repoRoot = path.resolve(__dirname, '..', '..');
const sampleVideoPath = path.join(repoRoot, 'public', 'demo', 'arcadia', 'media', 'arcadia-timelapse-clip.mp4');
const SHELL_DIAGNOSTIC_MAX_ITEMS = 6;
const SHELL_DIAGNOSTIC_MAX_TEXT = 300;
const SHELL_DIAGNOSTIC_MAX_PHASE = 120;
const SHELL_SNAPSHOT_MAX_WAIT_MS = 750; // Best-effort diagnostic ceiling, not a readiness timeout.

const SYNTHETIC_ENCLOSURE = {
  id: 'example-treebark',
  name: 'Example treebark',
  theme: 'treebark',
  icon: '🌿',
  has_camera: true,
  has_sensors: true
};

const V10_SERIES_ID = 'series-ghost-test-001';

function syntheticBaseline() {
  return {
    contract_version: 'enclosure-baseline-v1',
    terrarium: 'example-treebark',
    bioactive: true,
    enclosure: {
      dimensions: '36x18x36',
      door: 'front',
      camera: 'cam1',
      camera_location: 'top-center'
    },
    soil: {
      leaf_litter: 'oak',
      deep_soil: 'abg',
      drainage: 'clay'
    },
    environment_targets: {
      temperature_day: { min_c: 22, max_c: 28 },
      humidity_day: { min_pct: 60, max_pct: 80 }
    },
    schedules: {
      main_lights: [
        {
          label: 'Daylight Period',
          start_time: '08:00',
          end_time: '20:00',
          max_intensity_pct: 100
        }
      ],
      uvb_lights: {
        bulb: 'T5 HO 6%',
        last_changed_date: '2026-06-01',
        timer: [
          {
            label: 'UVB Noon',
            start_time: '10:00',
            end_time: '14:00',
            max_intensity_pct: 100
          }
        ]
      }
    }
  };
}

function syntheticV8MapPadded() {
  return [
    {
      node_id: 'node-canary-v8',
      node_version: 'a'.repeat(64),
      probes: [
        { channel: 0, terrarium: 'example-treebark', label: '  Upper Canopy  ' },
        { channel: 1, terrarium: 'ambient', label: 'heater' }
      ],
      unresolved_operation: null
    }
  ];
}

function syntheticV10Map() {
  return [
    {
      node_id: 'node-canary-v10',
      node_version: 'b'.repeat(64),
      probes: [
        { channel: 0, terrarium: 'example-treebark', label: 'sensor-upper-raw' },
        { channel: 1, terrarium: 'ambient', label: 'heater' }
      ],
      unresolved_operation: null
    }
  ];
}

function syntheticV10LogicalSeries() {
  return {
    contract_version: 'sensor-logical-series-browser-v2',
    series: [
      {
        series_id: V10_SERIES_ID,
        terrarium_id: 'example-treebark',
        recorded_label: 'sensor-upper-raw',
        name: 'Upper Canopy',
        purpose: 'Canopy temperature and humidity',
        name_version: 1,
        purpose_version: 1,
        status: 'active'
      }
    ]
  };
}

function syntheticTimelapseStatus() {
  return {
    status: 'idle',
    videoExists: true,
    videoUrl: '/saved-timelapse.mp4',
    mode: 'daily-best',
    output: 'overwrite',
    darkEnabled: true,
    blurEnabled: true,
    fogEnabled: true
  };
}

function syntheticTimelapseVideos() {
  return {
    videos: [
      {
        filename: 'timelapse_2026-10-01.mp4',
        videoUrl: '/saved-timelapse.mp4',
        size: 1024,
        date: '2026-10-01'
      }
    ]
  };
}

function createDeferredQueue() {
  const queue = [];
  return {
    defer: () => {
      let resolve;
      const promise = new Promise(r => { resolve = r; });
      queue.push({ promise, resolve });
      return promise;
    },
    resolveNext: value => {
      if (queue.length > 0) {
        const item = queue.shift();
        item.resolve(value);
      }
    },
    resolveLatest: value => {
      const item = queue.pop();
      if (item) item.resolve(value);
    },
    resolveAll: value => {
      while (queue.length > 0) {
        const item = queue.shift();
        item.resolve(value);
      }
    },
    pendingCount: () => queue.length
  };
}

function escapeDiagnosticText(value, maxLength) {
  const text = typeof value === 'string' ? value : '[non-string diagnostic omitted]';
  let escaped = '';
  let consumed = 0;
  for (const character of text) {
    const encoded = /[\u0000-\u001f\u007f\u2028\u2029]/.test(character)
      ? `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`
      : character;
    if (escaped.length + encoded.length > maxLength) break;
    escaped += encoded;
    consumed += character.length;
  }
  return { text: escaped, truncated: consumed < text.length };
}

function summarizeShellErrors(values) {
  const all = Array.isArray(values) ? values : [];
  const recent = all.slice(-SHELL_DIAGNOSTIC_MAX_ITEMS);
  let truncatedItemCount = 0;
  const items = recent.map(value => {
    const escaped = escapeDiagnosticText(value, SHELL_DIAGNOSTIC_MAX_TEXT);
    if (escaped.truncated) truncatedItemCount++;
    return escaped.text;
  });
  return {
    totalCount: all.length,
    includedCount: items.length,
    omittedCount: all.length - items.length,
    truncatedItemCount,
    items
  };
}

async function collectShellSnapshot(page) {
  let timer;
  // Catch before racing so a probe that rejects after the fallback is still consumed.
  const evaluation = Promise.resolve().then(() => page.evaluate(stateLimit => {
    const splashElement = document.querySelector('#app-loading-splash');
    const dataState = splashElement?.getAttribute('data-state');
    const elapsedMs = performance.now();
    return {
      splashDataState: typeof dataState === 'string' ? dataState.slice(0, stateLimit) : null,
      documentReadyState: document.readyState,
      performanceNowMs: Number.isFinite(elapsedMs) ? Math.round(elapsedMs) : null
    };
  }, SHELL_DIAGNOSTIC_MAX_TEXT)).catch(() => null);

  try {
    return await Promise.race([
      evaluation,
      new Promise(resolve => { timer = setTimeout(() => resolve(null), SHELL_SNAPSHOT_MAX_WAIT_MS); })
    ]);
  } catch (_) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function expectShellReadyWithDiagnostics(page, { errors, consoleErrors } = {}, phase = 'shell readiness') {
  const splash = page.locator('#app-loading-splash');
  try {
    await expect(splash).toBeHidden();
  } catch (assertionError) {
    let shell = { splashDataState: null, documentReadyState: null, performanceNowMs: null };
    shell = await collectShellSnapshot(page) || shell;
    shell = {
      splashDataState: typeof shell.splashDataState === 'string'
        ? escapeDiagnosticText(shell.splashDataState, SHELL_DIAGNOSTIC_MAX_TEXT).text : null,
      documentReadyState: typeof shell.documentReadyState === 'string'
        ? escapeDiagnosticText(shell.documentReadyState, 32).text : null,
      performanceNowMs: Number.isFinite(shell.performanceNowMs) ? Math.round(shell.performanceNowMs) : null
    };

    const diagnostics = {
      phase: escapeDiagnosticText(phase, SHELL_DIAGNOSTIC_MAX_PHASE).text,
      shell,
      pageErrors: summarizeShellErrors(errors),
      consoleErrors: summarizeShellErrors(consoleErrors)
    };
    const diagnosticError = new Error(`Application shell readiness failed: ${JSON.stringify(diagnostics)}`);
    diagnosticError.cause = assertionError;
    throw diagnosticError;
  }
}

async function setupGhostEditsFixture(page, options = {}) {
  const mutations = [];
  const errors = [];
  const consoleErrors = [];

  page.on('pageerror', err => errors.push(err.message));
  page.on('console', msg => {
    if (msg.type() === 'error') {
      const text = msg.text();
      // Ignore favicon or aborted network resource logging
      if (!text.includes('favicon.ico') && !text.includes('Failed to load resource')) {
        consoleErrors.push(text);
      }
    }
  });

  // Block all external traffic outside of test server with empty response
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  await page.route('https://fonts.gstatic.com/**', route => route.fulfill({ contentType: 'font/woff2', body: '' }));
  await page.route('**/*', async (route, request) => {
    const urlStr = request.url();
    if (urlStr.startsWith('data:') || urlStr.startsWith('blob:')) {
      return route.continue();
    }
    try {
      const parsed = new URL(urlStr);
      if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
        return route.fulfill({ status: 204, body: '' });
      }
    } catch {
      return route.fulfill({ status: 204, body: '' });
    }
    return route.continue();
  });

  const baselineData = options.baseline || syntheticBaseline();
  let v8MapData = options.v8Map || syntheticV8MapPadded();
  let v10MapData = options.v10Map || syntheticV10Map();
  const v10LogicalData = options.v10Logical || syntheticV10LogicalSeries();
  const timelapseStatus = options.timelapseStatus || syntheticTimelapseStatus();
  const timelapseVideos = options.timelapseVideos || syntheticTimelapseVideos();

  // Synthetic local video route using real existing sample clip
  await page.route('**/saved-timelapse.mp4*', route => route.fulfill({
    contentType: 'video/mp4',
    path: sampleVideoPath
  }));

  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();

    if (method !== 'GET' && method !== 'HEAD') {
      mutations.push({
        method,
        path: url.pathname,
        body: request.postDataJSON() || request.postData()
      });
    }

    const fulfillJson = (data, status = 200, headers = {}) => route.fulfill({
      status,
      contentType: 'application/json',
      headers: { 'Cache-Control': 'no-store', ...headers },
      body: JSON.stringify(data)
    });

    if (url.pathname === '/api/auth/status') {
      return fulfillJson(options.authStatus || { enabled: false, authenticated: false, role: 'owner' });
    }

    if (url.pathname === '/api/experimental-features') {
      return fulfillJson({ features: { keeper_ai: false, blue_whale: options.blueWhale === true } });
    }

    if (url.pathname === '/api/auth/accounts') {
      return fulfillJson(options.accountRoster || {
        authority_revision: 1,
        accounts: [
          { id: 'owner-01', username: 'active-owner', role: 'owner', disabled: false, removed: false, revocation_pending: false },
          { id: 'keeper-01', username: 'eligible-keeper', role: 'keeper', disabled: false, removed: false, revocation_pending: false }
        ]
      });
    }

    if (url.pathname === '/api/auth/reauth/password') {
      return fulfillJson({ ok: true, grant: 'test-grant-123', expires_at: new Date(Date.now() + 60000).toISOString() });
    }

    if (url.pathname === '/api/terrariums') {
      return fulfillJson({
        default_terrarium: 'example-treebark',
        terrariums: [SYNTHETIC_ENCLOSURE]
      });
    }

    if (url.pathname === '/api/config') {
      return fulfillJson({
        temperatureUnit: 'c',
        overviewSensor: { mode: 'named', selectedProbe: null, meanProbes: [] }
      });
    }

    if (url.pathname === '/api/baseline') {
      return fulfillJson(baselineData);
    }

    if (url.pathname === '/api/sensors/map') {
      if (options.onMapRequest) {
        return options.onMapRequest(route, url, method, fulfillJson);
      }
      if (method === 'PUT') {
        return fulfillJson({ result: 'saved' });
      }
      if (options.v10Mode) {
        return fulfillJson(v10MapData, 200, {
          'X-Sensor-Logical-Series': 'available',
          'X-Sensor-Assignment-Controls': 'enabled',
          'X-Sensor-Purpose-Edit': 'enabled'
        });
      }
      return fulfillJson(v8MapData, 200, {
        'X-Sensor-Logical-Series': 'unavailable'
      });
    }

    if (url.pathname === '/api/sensors/logical-series') {
      return fulfillJson(v10LogicalData, 200, {
        'X-Sensor-Purpose-Edit': 'enabled'
      });
    }

    if (url.pathname.startsWith('/api/sensors/logical-series/') && url.pathname.endsWith('/rename')) {
      return fulfillJson({ result: 'renamed' });
    }

    if (url.pathname.startsWith('/api/sensors/logical-series/') && url.pathname.endsWith('/purpose')) {
      return fulfillJson({ result: 'purpose-updated' });
    }

    if (url.pathname === '/api/sensors/scan') {
      if (options.onScanRequest) {
        return options.onScanRequest(route, url, method, fulfillJson);
      }
      return fulfillJson({
        channels: [
          { channel: 0, detected: true },
          { channel: 1, detected: true }
        ]
      });
    }

    if (url.pathname === '/api/timelapse/render-status') {
      return fulfillJson(timelapseStatus);
    }

    if (url.pathname === '/api/timelapse/videos') {
      return fulfillJson(timelapseVideos);
    }

    if (url.pathname === '/api/overview') {
      return fulfillJson({
        timezone: 'UTC',
        items: [
          {
            terrarium: SYNTHETIC_ENCLOSURE,
            sensors: { status: 'ok', checked_at: '2026-11-01T12:00:00Z', probes: [] },
            camera: { status: 'ok', source_time: '2026-11-01T12:00:00Z', checked_at: '2026-11-01T12:00:00Z', freshness: 'fresh', media: {} },
            targets: { status: 'ok', values: {} }
          }
        ]
      });
    }

    if (url.pathname === '/api/timeline') {
      return fulfillJson({
        terrarium_id: 'example-treebark',
        timezone: 'UTC',
        sources: { camera: { status: 'ok' }, upload: { status: 'ok' }, note: { status: 'ok' } },
        items: []
      });
    }

    if (url.pathname === '/api/reports/latest') {
      return fulfillJson({ contract_version: 'keeper-report-latest-v1', scope: { id: 'example-treebark' }, status: 'absent', report: null });
    }

    return fulfillJson({});
  });

  return {
    mutations,
    errors,
    consoleErrors,
    baselineData,
    setV8Map: val => { v8MapData = val; },
    setV10Map: val => { v10MapData = val; }
  };
}

async function auditRuntimeGuards(page) {
  return page.evaluate(async paths => {
    const contextUrl = new URL(paths.context, location.href);
    const idleUrl = new URL(paths.idle, location.href);
    const unloadUrl = new URL(paths.unload, location.href);
    const settingsStateUrl = new URL(paths.settingsState, location.href);

    const { appContext: ctx } = await import(contextUrl.href);
    const { reloadBlocked, hasUnsavedDrafts } = await import(idleUrl.href);
    const { blockingReasons } = await import(unloadUrl.href);
    const { isSettingsFormDirty, anySettingsFormDirty } = await import(settingsStateUrl.href);

    return {
      isBlocked: reloadBlocked(ctx, document, window),
      blockingReasons: blockingReasons(),
      hasUnsavedDrafts: hasUnsavedDrafts(),
      anySettingsFormDirty: Boolean(anySettingsFormDirty?.()),
      dirtyForms: {
        enclosureBaseline: Boolean(isSettingsFormDirty?.('enclosureBaseline')),
        sensorAssignment: Boolean(isSettingsFormDirty?.('sensorAssignment')),
        dashboardConfig: Boolean(isSettingsFormDirty?.('dashboardConfig')),
        systemEngine: Boolean(isSettingsFormDirty?.('systemEngine'))
      },
      dialogVisible: Boolean(
        document.querySelector('#system-dialog-modal:not([hidden])')
      ),
      dirtyStatusText: (document.getElementById('settings-dirty-status')?.textContent || '').trim()
    };
  }, {
    context: '/app/runtime-context.js',
    idle: '/app/core/idle-return.js',
    unload: '/app/core/unload-guard.js',
    settingsState: '/app/features/settings/state.js'
  });
}

async function tryNavigateTab(page, tabId, { expectBlocked = false, fromTab = 'tab-settings' } = {}) {
  await page.locator(`.tab-btn[data-tab="${tabId}"]`).click();
  if (expectBlocked) {
    const modal = page.locator('#system-dialog-modal');
    await expect(modal).toBeVisible();
    await page.locator('#system-dialog-cancel').click();
    await expect(modal).toBeHidden();
    // Explicitly assert the original tab remains active after declining navigation
    await expect(page.locator(`.tab-btn[data-tab="${fromTab}"]`)).toHaveClass(/active/);
    await expect(page.locator(`#${fromTab}`)).toHaveClass(/active/);
    return { navigated: false, dialogBlocked: true };
  }
  await expect(page.locator('#system-dialog-modal')).toBeHidden();
  await expect(page.locator(`.tab-btn[data-tab="${tabId}"]`)).toHaveClass(/active/);
  await expect(page.locator(`#${tabId}`)).toHaveClass(/active/);
  return { navigated: true, dialogBlocked: false };
}

async function tryReloadWithDialogCheck(page, { expectBlocked = false, timeout = 10000 } = {}) {
  // Ensure document has trusted user activation before native reload
  await page.locator('body').click({ position: { x: 10, y: 10 } });

  if (expectBlocked) {
    // Install dialog listener BEFORE triggering navigation/reload
    const dialogPromise = page.waitForEvent('dialog', { timeout });

    // Use native location reload/assign so Firefox does not bypass beforeunload
    const reloadPromise = page.evaluate(() => {
      window.location.assign(window.location.href);
    }).catch(err => {
      if (err && /execution context was destroyed|target closed|navigating frame was detached/i.test(err.message)) {
        return null;
      }
      throw err;
    });

    const dialog = await dialogPromise;
    const dialogType = dialog.type();
    const dialogMessage = dialog.message();

    // Dismiss dialog to abort reload and preserve DOM state
    await dialog.dismiss().catch(err => {
      if (err && /target closed|dialog was already dismissed/i.test(err.message)) {
        return;
      }
      throw err;
    });
    await reloadPromise;

    expect(dialogType).toBe('beforeunload');
    return { blocked: true, dialogType, dialogMessage };
  }

  let unexpectedDialog = null;
  const unexpectedHandler = async dialog => {
    unexpectedDialog = dialog.type();
    await dialog.dismiss().catch(err => {
      if (err && /target closed|dialog was already dismissed/i.test(err.message)) {
        return;
      }
      throw err;
    });
  };
  page.on('dialog', unexpectedHandler);

  try {
    // Install navigation listener BEFORE triggering reload
    const navPromise = page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout });
    const reloadEval = page.evaluate(() => {
      window.location.assign(window.location.href);
    }).catch(err => {
      if (err && /execution context was destroyed|target closed|navigating frame was detached/i.test(err.message)) {
        return null;
      }
      throw err;
    });
    await Promise.all([navPromise, reloadEval]);
    expect(unexpectedDialog).toBeNull();
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    return { blocked: false, dialogType: null };
  } finally {
    page.off('dialog', unexpectedHandler);
  }
}

async function ensureSectionExpanded(page, sectionId) {
  const section = page.locator(`#${sectionId}`);
  await expect(section).toBeVisible();
  const toggle = section.locator('.settings-section-toggle');
  if (await toggle.count() > 0) {
    const expanded = await toggle.first().getAttribute('aria-expanded');
    if (expanded === 'false') {
      await toggle.first().click();
    }
  }
}

async function simulateTabBackground(page) {
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('blur'));
  });
}

async function simulateTabResume(page) {
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('focus'));
    const pageshowEvt = typeof PageTransitionEvent === 'function'
      ? new PageTransitionEvent('pageshow', { persisted: true })
      : new Event('pageshow');
    window.dispatchEvent(pageshowEvt);
  });
}

async function auditDraftPolicy(page, selector, modulePath = '/app/core/field-drafts.js') {
  return page.evaluate(async ({ targetSelector, moduleUrl }) => {
    const { resolveDraftPolicy } = await import(new URL(moduleUrl, location.href).href);
    const el = document.querySelector(targetSelector);
    if (!el) return null;
    return resolveDraftPolicy(el);
  }, { targetSelector: selector, moduleUrl: modulePath });
}

async function auditTemplateDraftPolicy(page, templateId, selector, modulePath = '/app/core/field-drafts.js') {
  return page.evaluate(async ({ targetTemplateId, targetSelector, moduleUrl }) => {
    const { resolveDraftPolicy } = await import(new URL(moduleUrl, location.href).href);
    const template = document.getElementById(targetTemplateId);
    if (!template || !template.content) return null;
    const el = template.content.querySelector(targetSelector);
    if (!el) return null;
    return resolveDraftPolicy(el);
  }, { targetTemplateId: templateId, targetSelector: selector, moduleUrl: modulePath });
}

module.exports = {
  expect,
  test,
  setupGhostEditsFixture,
  expectShellReadyWithDiagnostics,
  auditRuntimeGuards,
  tryNavigateTab,
  tryReloadWithDialogCheck,
  syntheticV8MapPadded,
  ensureSectionExpanded,
  createDeferredQueue,
  simulateTabBackground,
  simulateTabResume,
  auditDraftPolicy,
  auditTemplateDraftPolicy
};
