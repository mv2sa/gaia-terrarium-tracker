const { expect, test, fixture } = require('./feedback-fixture');
const fs = require('fs');

async function auditRuntimeGuards(page) {
  return page.evaluate(async () => {
    const contextUrl = new URL('/app/runtime-context.js', location.href);
    const idleUrl = new URL('/app/core/idle-return.js', location.href);
    const unloadUrl = new URL('/app/core/unload-guard.js', location.href);
    const { appContext: ctx } = await import(contextUrl.href);
    const { reloadBlocked, hasUnsavedDrafts, isAppIdle } = await import(idleUrl.href);
    const { blockingReasons } = await import(unloadUrl.href);

    let low = 0;
    let high = Date.now() + 10000;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (isAppIdle(mid, 0)) high = mid;
      else low = mid + 1;
    }
    const initialActivity = low - 1;
    const state = ctx.state;

    return {
      initialActivity,
      clockNow: Date.now(),
      guards: {
        isBlocked: reloadBlocked(ctx, document, window),
        blockingReasons: blockingReasons(),
        hasUnsavedDrafts: hasUnsavedDrafts(),
        anySettingsFormDirty: Boolean(ctx.deps.anySettingsFormDirty?.()),
        caretakerDraftsSize: state.caretakerDrafts?.size ?? 0,
        pendingSettingsWritesSize: state.pendingSettingsWrites?.size ?? 0,
        dataProtectionBusy: Boolean(state.dataProtectionBusy),
        pendingBrowserWrites: Boolean(state.pendingBrowserWrites),
        modalLocksSize: state.modalLocks?.size ?? 0,
        customReloadBlockersCount: [...(state.reloadBlockers || [])].filter(b => b()).length,
        hasDirtyNote: Boolean(document.querySelector('[data-note-dirty="true"]')),
        visibleDialogs: [...document.querySelectorAll('[role="dialog"], dialog[open], [aria-modal="true"]')]
          .filter(el => !el.closest('[hidden]') && window.getComputedStyle(el).display !== 'none')
          .map(el => el.id || el.tagName),
      }
    };
  });
}

const CLEAN_GUARDS = {
  isBlocked: false,
  blockingReasons: [],
  hasUnsavedDrafts: false,
  anySettingsFormDirty: false,
  caretakerDraftsSize: 0,
  pendingSettingsWritesSize: 0,
  dataProtectionBusy: false,
  pendingBrowserWrites: false,
  modalLocksSize: 0,
  customReloadBlockersCount: 0,
  hasDirtyNote: false,
  visibleDialogs: [],
};

const reportSections = [
  ['targets', 'Targets'], ['schedules', 'Schedules'], ['residents', 'Residents'], ['profiles', 'Care profiles'],
  ['notes', 'Notes'], ['weights', 'Weights'], ['lengths', 'Resident lengths'], ['sensors', 'Sensors'],
  ['plants', 'Plants'], ['cleanup_crew', 'Cleanup crew'], ['substrate', 'Substrate']
];
const reportScopes = new Map([
  ['example-treebark', { id: 'example-treebark', name: 'Example treebark', has_sensors: false }],
  ['example-savannah', { id: 'example-savannah', name: 'Example savannah', has_sensors: false }]
]);
const reportMarkdown = marker => `# ${marker}\n\nEvery returned line is retained in this download.\n`;
const reportInstantMs = Date.parse('2026-11-01T12:00:00.000Z');

function reportBody(scopeId, marker, timeframe = '30') {
  const scope = reportScopes.get(scopeId) || { id: scopeId, name: `Smoke ${scopeId}`, has_sensors: false };
  const temperatureMinimum = marker.includes('Stale') ? 18 : marker.includes('Fresh') ? 22 : 20;
  const timeframeDays = Number(timeframe) || 30;
  const endDateMs = Date.parse('2026-11-01T00:00:00.000Z');
  const startMs = endDateMs - (timeframeDays - 1) * 86400000;
  const startDate = new Date(startMs).toISOString().slice(0, 10);
  const residentOnly = new Set(['residents', 'profiles', 'weights', 'lengths']);
  return {
    contract_version: 'keeper-report-v1',
    scope: { id: scopeId, name: scope.name, kind: 'enclosure' },
    period: {
      timeframe: timeframeDays, timezone: 'Etc/UTC', instantMs: reportInstantMs, instantIso: new Date(reportInstantMs).toISOString(),
      startMs, endMs: reportInstantMs, startDate, endDate: '2026-11-01',
      finalDatePartial: true, generatedOn: 'Synthetic smoke report date'
    },
    temperature_unit: 'c', markdown: reportMarkdown(marker),
    sections: reportSections.map(([key, label]) => ({
      key, label,
      state: residentOnly.has(key) && !scope.resident ? 'not_applicable'
        : key === 'sensors' && scope.has_sensors === false ? 'not_measured'
          : ['notes', 'targets'].includes(key) ? 'included' : 'empty',
      reason: residentOnly.has(key) && !scope.resident
        ? 'residentless'
        : key === 'sensors' && scope.has_sensors === false ? 'not_configured'
          : ['notes', 'targets'].includes(key) ? null : 'no_records',
      records: key === 'notes' ? [{ date: '2026-11-01', note: marker }]
        : key === 'targets' ? [{ temperature_day: { min_c: temperatureMinimum, max_c: temperatureMinimum + 4 },
          humidity_day: { min_pct: 50, max_pct: 75 } }] : [],
      markdown: ''
    })),
    changes: {
      climate: { status: 'not_measured', reason: 'not_configured', comparisons: [] },
      reference: { status: 'not_measured', reason: 'not_configured', comparisons: [] },
      configuration: { status: 'empty', reason: null, events: [], provenance: {
        source: 'enclosure_change_log', retention_limit: 100, retained_count: 0,
        invalid_timestamp_count: 0, excluded_count: 0, history_completeness: 'unknown'
      } }
    },
    telemetry: {
      summary: { history_status: 'not_applicable', latest_status: 'not_applicable', probe_count: 0, windows: [] },
      details: { history: { status: 'not_applicable' }, latest: { status: 'not_applicable', readings: [] },
        descriptors: [], evidence: null, event_response: null }
    }
  };
}

function savedReport(scopeId, marker, timeframe = '30') {
  const report = reportBody(scopeId, marker, timeframe);
  return {
    contract_version: 'keeper-report-latest-v1',
    scope: { id: scopeId, kind: report.scope.kind },
    status: 'saved', saved_at: '2026-11-01T12:00:01.000Z', report
  };
}

function absentReport(scopeId) {
  return { contract_version: 'keeper-report-latest-v1',
    scope: { id: scopeId, kind: 'enclosure' },
    status: 'absent', saved_at: null, report: null };
}

async function mockReports(page, onGenerate) {
  const generations = [];
  const progress = [];
  const latestRequests = [];
  const snapshots = new Map();
  await page.route('**/api/reports**', async route => {
    const url = new URL(route.request().url());
    const fulfillJson = (value, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
    if (url.pathname === '/api/reports/latest') {
      latestRequests.push(url);
      const scopeId = url.searchParams.get('terrarium');
      return fulfillJson(snapshots.get(scopeId) || absentReport(scopeId));
    }
    if (url.pathname === '/api/reports/progress') {
      const scopeId = url.searchParams.get('terrarium');
      const reportId = url.searchParams.get('reportId');
      if (!reportId) return fulfillJson({ contract_version: 'keeper-report-progress-v2', scope: { id: scopeId, kind: 'enclosure' }, report_id: null, status: 'idle' });
      progress.push(url);
      const known = generations.some(attempt => attempt.searchParams.get('terrarium') === scopeId
        && attempt.searchParams.get('reportId') === reportId);
      return fulfillJson({ contract_version: 'keeper-report-progress-v2', scope: { id: scopeId, kind: 'enclosure' },
        report_id: reportId, status: snapshots.get(scopeId)?.report_id === reportId ? 'saved' : known ? 'generating' : 'unknown',
        stage: 'acquisition', pct: 5 });
    }
    if (url.pathname === '/api/reports' && route.request().method() === 'GET' && url.searchParams.get('archive') === 'weekly') {
      const scopeId = url.searchParams.get('terrarium');
      return fulfillJson({ contract_version: 'keeper-weekly-reports-v1', scope: { id: scopeId, kind: 'enclosure' }, revisions: [], failed_week: null, running: false });
    }
    if (url.pathname !== '/api/reports' || route.request().method() !== 'POST') return route.continue();
    generations.push(url);
    const saveReport = (marker, status = 200) => {
      const scopeId = url.searchParams.get('terrarium');
      const saved = savedReport(scopeId, marker, url.searchParams.get('timeframe') || '30');
      saved.report_id = url.searchParams.get('reportId');
      if (status === 200) snapshots.set(scopeId, saved);
      return fulfillJson(saved, status);
    };
    return onGenerate
      ? onGenerate(route, url, generations.length - 1, saveReport)
      : saveReport(`Report for ${url.searchParams.get('terrarium')}`);
  });
  return { generations, progress, latestRequests, snapshots };
}

async function observeReportSignals(page) {
  await page.addInitScript(() => {
    const originalFetch = window.fetch.bind(window);
    window.__reportFetchSignals = [];
    window.__reportProgressGets = 0;
    window.fetch = (input, init = {}) => {
      const url = new URL(typeof input === 'string' ? input : input.url, window.location.href);
      const method = (init.method || 'GET').toUpperCase();
      if (url.pathname === '/api/reports/progress' && method === 'GET' && url.searchParams.get('reportId')) window.__reportProgressGets++;
      if (url.pathname === '/api/reports' && method === 'POST') {
        const record = { url: url.href, aborted: Boolean(init.signal?.aborted) };
        init.signal?.addEventListener('abort', () => { record.aborted = true; }, { once: true });
        window.__reportFetchSignals.push(record);
      }
      return originalFetch(input, init);
    };
  });
}

function deferred() {
  let release;
  const promise = new Promise(resolve => { release = resolve; });
  return { promise, release };
}

function expectedRouteAbort(error) {
  return /(?:net::ERR_ABORTED|request.*(?:aborted|canceled|cancelled))/i.test(error.message || '');
}

function jsonResponse(route, body, status = 200) {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

async function verifyIdleReturnLifecycle(page, { expectedUrlPattern = null } = {}) {
  const runtimeAudit = await auditRuntimeGuards(page);
  expect(runtimeAudit.guards).toEqual(CLEAN_GUARDS);

  let documentLoads = 0;
  page.on('load', () => { documentLoads++; });

  await page.evaluate(() => { window.overviewBeforeIdleDocument = true; });
  const exactly12h = 12 * 60 * 60 * 1000;
  const target12h = runtimeAudit.initialActivity + exactly12h;
  // pauseAt jumps to the actual boundary and freezes in one supported clock operation.
  // A near-now target can already be in the past by the next browser protocol round trip.
  await page.clock.pauseAt(target12h);
  expect(await page.evaluate(() => Date.now())).toBe(target12h);

  // Return at exactly 12h from captured initial activity: no reload
  await page.evaluate(() => {
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('pageshow'));
    document.dispatchEvent(new Event('visibilitychange'));
  });
  expect(documentLoads).toBe(0);
  expect(await page.evaluate(() => window.overviewBeforeIdleDocument)).toBe(true);
  expect(new URL(page.url()).searchParams.get('date')).toBe('2026-11-01');

  // Advance by 1ms to >12h (exact boundary + 1ms)
  await page.clock.fastForward(1);

  // Observer registered before triggering focus to avoid known race
  const navigation = page.waitForEvent('load');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.clock.runFor(1500);
  await navigation;

  expect(documentLoads).toBe(1);
  if (expectedUrlPattern) expect(page.url()).toMatch(expectedUrlPattern);
  expect(new URL(page.url()).searchParams.has('date')).toBe(false);
  expect(await page.evaluate(() => window.overviewBeforeIdleDocument)).toBeUndefined();

  // Subsequent return events do not loop
  await page.clock.runFor(2500);
  await page.evaluate(() => {
    window.overviewAfterIdleDocument = true;
    window.dispatchEvent(new Event('focus'));
    window.dispatchEvent(new Event('pageshow'));
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.clock.runFor(2500);
  expect(documentLoads).toBe(1);
  expect(await page.evaluate(() => window.overviewAfterIdleDocument)).toBe(true);
  expect(new URL(page.url()).searchParams.has('date')).toBe(false);
}

test('idle actual reload on Overview returns cleanly removing date and preserving params/hash without loop', async ({ page }) => {
  const { errors } = await fixture(page);
  await page.clock.install();
  await page.goto('/?tab=tab-overview&date=2026-11-01&terrarium=example-treebark&filter=active#cards');
  await page.clock.runFor(2000);
  await expect(page.locator('#app-loading-splash')).toBeHidden();

  await verifyIdleReturnLifecycle(page, {
    expectedUrlPattern: /\?tab=tab-overview&terrarium=example-treebark&filter=active#cards/
  });
  expect(errors).toEqual([]);
});

const overviewSettingsVariants = [
  {
    name: 'saved named selectedProbe',
    selection: { mode: 'named', selectedProbe: { terrarium: 'example-treebark', label: 'upper' }, meanProbes: [] },
    assertLiveFields: async page => {
      await expect(page.locator('#overview-reading-mode')).toHaveValue('named');
      await expect(page.locator('#overview-reading-probe option:checked')).toContainText('Upper ledge');
    }
  },
  {
    name: 'saved mean 2 known probes',
    selection: { mode: 'mean', selectedProbe: null, meanProbes: [{ terrarium: 'example-treebark', label: 'upper' }, { terrarium: 'example-treebark', label: 'lower' }] },
    assertLiveFields: async page => {
      await expect(page.locator('#overview-reading-mode')).toHaveValue('mean');
      await expect(page.locator('[data-reading-cohort] input:checked')).toHaveCount(2);
    }
  },
  {
    name: 'saved mean missing probe',
    selection: { mode: 'mean', selectedProbe: null, meanProbes: [{ terrarium: 'example-treebark', label: 'missing' }] },
    assertLiveFields: async page => {
      await expect(page.locator('#overview-reading-mode')).toHaveValue('mean');
      await expect(page.locator('[data-reading-cohort] input:checked')).toHaveCount(1);
      await expect(page.locator('[data-reading-cohort]')).toContainText('Unavailable (saved selection)');
    }
  },
  {
    name: 'default no selection',
    selection: { mode: 'named', selectedProbe: null, meanProbes: [] },
    assertLiveFields: async page => {
      await expect(page.locator('#overview-reading-mode')).toHaveValue('named');
    }
  }
];

for (const variant of overviewSettingsVariants) {
  test(`idle Overview returns cleanly after visiting Settings Dashboard Configuration with ${variant.name}`, async ({ page }) => {
    const controls = await fixture(page);
    controls.setSelection(variant.selection);
    await page.clock.install();
    await page.goto('/?tab=tab-overview&date=2026-11-01&terrarium=example-treebark&filter=active#cards');
    await page.clock.runFor(2000);
    await expect(page.locator('#app-loading-splash')).toBeHidden();

    // Navigate Overview -> Settings Dashboard Configuration without editing
    await page.locator('[data-tab="tab-settings"]').click();
    const toggle = page.locator('#dashboard-config-section .settings-section-toggle');
    if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();

    await expect(page.locator('#overview-reading-mode')).toBeEnabled();
    await variant.assertLiveFields(page);

    // Return to Overview without editing
    await page.locator('[data-tab="tab-overview"]').click();
    await expect(page.locator('#tab-overview')).toHaveClass(/active/);
    await expect(page.locator('#system-dialog-modal')).toBeHidden();

    await verifyIdleReturnLifecycle(page, {
      expectedUrlPattern: /\?tab=tab-overview&terrarium=example-treebark&filter=active/
    });
    expect(controls.errors).toEqual([]);
  });
}

test('idle Overview remains clean after Reports scope/range changes without generation', async ({ page }) => {
  const { errors } = await fixture(page);
  const reportApi = await mockReports(page);
  await page.clock.install();
  await page.goto('/?tab=tab-overview&date=2026-11-01&terrarium=example-treebark&filter=active#cards');
  await expect(page.locator('#app-loading-splash')).toBeHidden();

  await page.locator('[data-scoped-view="tab-reports"][data-terrarium="example-savannah"]').click();
  await expect(page.locator('#tab-reports')).toHaveClass(/active/);
  await expect(page.locator('#reports-form')).toBeVisible();
  await expect(page.locator('#terrarium-logo-name')).toHaveText('Example savannah');
  await expect(page.locator('.reports-enclosure-context')).toHaveCount(0);
  expect(new URL(page.url()).searchParams.get('terrarium')).toBe('example-savannah');
  expect(new URL(page.url()).searchParams.has('reportScope')).toBe(false);
  expect(reportApi.latestRequests.map(url => url.searchParams.get('terrarium'))).toContain('example-savannah');
  expect(reportApi.generations).toEqual([]);
  expect(reportApi.progress).toEqual([]);

  await page.locator('#reports-timeframe').selectOption('7');
  const sectionsDisclosure = page.locator('#reports-sections-disclosure');
  const sectionsSummary = sectionsDisclosure.locator('summary');
  await expect(sectionsDisclosure).not.toHaveAttribute('open');
  await expect(sectionsSummary).toBeVisible();
  await expect(sectionsSummary).toContainText('Include sections');
  await sectionsSummary.click();
  await expect(sectionsDisclosure).toHaveAttribute('open', '');
  await expect(page.locator('#chk-report-lengths')).toBeVisible();
  await page.locator('#chk-report-lengths').uncheck();
  expect(reportApi.generations).toEqual([]);
  expect(reportApi.progress).toEqual([]);
  expect((await auditRuntimeGuards(page)).guards).toEqual(CLEAN_GUARDS);

  await page.goBack();
  await expect(page.locator('#tab-overview')).toHaveClass(/active/);
  expect((await auditRuntimeGuards(page)).guards).toEqual(CLEAN_GUARDS);
  await verifyIdleReturnLifecycle(page, {
    expectedUrlPattern: /\?tab=tab-overview&terrarium=example-treebark&filter=active#cards/
  });
  expect(reportApi.generations).toEqual([]);
  expect(errors).toEqual([]);
});

test('explicit Reports generation guards busy work, releases on completion, and downloads one exact result', async ({ page }) => {
  const { errors } = await fixture(page);
  const gate = deferred();
  const reportApi = await mockReports(page, async (_route, url, _index, saveReport) => {
    await gate.promise;
    return saveReport('Completed exact smoke report');
  });
  let downloads = 0;
  page.on('download', () => { downloads++; });
  await page.clock.install();
  await page.goto('/?tab=tab-overview&date=2026-11-01&terrarium=example-treebark&filter=active#cards');
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await page.locator('[data-scoped-view="tab-reports"][data-terrarium="example-treebark"]').first().click();
  await expect(page.locator('#reports-form')).toBeVisible();
  expect(reportApi.generations).toEqual([]);

  await page.locator('#btn-generate-report').click();
  await expect(page.locator('#reports-form')).toHaveAttribute('aria-busy', 'true');
  await expect.poll(async () => (await auditRuntimeGuards(page)).guards.blockingReasons).toContain('data-report');
  expect((await auditRuntimeGuards(page)).guards.isBlocked).toBe(true);
  expect(downloads).toBe(0);
  expect(reportApi.generations).toHaveLength(1);
  expect(reportApi.generations[0].searchParams.get('terrarium')).toBe('example-treebark');

  gate.release();
  await expect(page.locator('#reports-result')).toBeVisible();
  await expect(page.locator('#reports-form')).toHaveAttribute('aria-busy', 'false');
  await expect.poll(async () => (await auditRuntimeGuards(page)).guards.blockingReasons).not.toContain('data-report');
  expect(downloads).toBe(0);
  expect(reportApi.generations).toHaveLength(1);

  const downloadEvent = page.waitForEvent('download');
  await page.locator('#btn-download-report').click();
  const download = await downloadEvent;
  expect(fs.readFileSync(await download.path(), 'utf8')).toBe(reportBody('example-treebark', 'Completed exact smoke report').markdown);
  expect(downloads).toBe(1);
  expect(reportApi.generations).toHaveLength(1);

  await page.goBack();
  await expect(page.locator('#tab-overview')).toHaveClass(/active/);
  expect((await auditRuntimeGuards(page)).guards).toEqual(CLEAN_GUARDS);
  await verifyIdleReturnLifecycle(page, {
    expectedUrlPattern: /\?tab=tab-overview&terrarium=example-treebark&filter=active#cards/
  });
  expect(errors).toEqual([]);
});

test('confirmed Reports exit detaches active generation without aborting POST and leaves idle guards clean', async ({ page }) => {
  const { errors } = await fixture(page);
  await observeReportSignals(page);
  const gate = deferred();
  let routeOutcome = 'pending';
  const reportApi = await mockReports(page, async (_route, _url, _index, saveReport) => {
    await gate.promise;
    try {
      await saveReport('Late after exit');
      routeOutcome = 'fulfilled-after-detach';
    } catch (error) {
      if (!expectedRouteAbort(error)) throw error;
      routeOutcome = 'expected-network-abort';
    }
  });
  let downloads = 0;
  page.on('download', () => { downloads++; });
  await page.clock.install();
  await page.goto('/?tab=tab-overview&date=2026-11-01&terrarium=example-treebark&filter=active#cards');
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await page.locator('[data-scoped-view="tab-reports"][data-terrarium="example-treebark"]').first().click();
  await expect(page.locator('#reports-form')).toBeVisible();
  // Freeze at a future time before generation so actionability waits cannot consume a polling interval.
  await page.clock.pauseAt(Date.now() + 60_000);
  await page.locator('#btn-generate-report').click();
  await expect(page.locator('#reports-form')).toHaveAttribute('aria-busy', 'true');
  await expect.poll(async () => reportApi.generations.length).toBe(1);
  expect((await auditRuntimeGuards(page)).guards.blockingReasons).toContain('data-report');

  await page.locator('[data-tab="tab-overview"]').click();
  await expect(page.locator('#system-dialog-modal')).toBeVisible();
  expect((await auditRuntimeGuards(page)).guards.blockingReasons).toContain('data-report');
  await page.locator('#system-dialog-confirm').click();
  await expect(page.locator('#tab-overview')).toHaveClass(/active/);
  expect((await auditRuntimeGuards(page)).guards.blockingReasons).not.toContain('data-report');

  // Cross the progress polling deadline with the POST still held. Count fetch calls
  // in the page so delayed route handling cannot hide an attempted poll.
  await page.clock.runFor(2500);
  expect(await page.evaluate(() => window.__reportProgressGets)).toBe(0);
  expect(reportApi.progress).toHaveLength(0);
  expect(await page.evaluate(() => window.__reportFetchSignals?.[0]?.aborted)).toBe(false);
  expect(routeOutcome).toBe('pending');
  expect((await auditRuntimeGuards(page)).guards.blockingReasons).not.toContain('data-report');

  gate.release();
  await page.clock.resume();
  await expect.poll(() => routeOutcome).toMatch(/fulfilled-after-detach|expected-network-abort/);
  await expect.poll(async () => (await auditRuntimeGuards(page)).guards).toEqual(CLEAN_GUARDS);
  expect(downloads).toBe(0);
  expect(reportApi.generations).toHaveLength(1);
  await expect(page.locator('#reports-result')).toBeHidden();
  await expect(page.locator('#reports-error')).toBeHidden();

  // The confirmed tab exit already released the operation. Return through the two
  // preserved SPA history entries so the idle-return check starts on the original URL/hash.
  await page.goBack();
  await expect(page.locator('#tab-reports')).toHaveClass(/active/);
  await page.goBack();
  await expect(page.locator('#tab-overview')).toHaveClass(/active/);
  expect((await auditRuntimeGuards(page)).guards).toEqual(CLEAN_GUARDS);
  await verifyIdleReturnLifecycle(page, {
    expectedUrlPattern: /\?tab=tab-overview&terrarium=example-treebark&filter=active#cards/
  });
  expect(errors).toEqual([]);
});

test('Reports A→B→A range generations ignore late success/error and old cleanup', async ({ page }) => {
  const { errors } = await fixture(page);
  await observeReportSignals(page);
  const gates = [deferred(), deferred(), deferred()];
  const routeOutcomes = [];
  let downloads = 0;
  page.on('download', () => { downloads++; });
  const reportApi = await mockReports(page, async (route, url, index, saveReport) => {
    await gates[index].promise;
    try {
      if (index === 1) await jsonResponse(route, { error: '/private/source/path', code: 'REPORT_GENERATION_FAILED' }, 503);
      else await saveReport(index === 0 ? 'Stale A result' : 'Fresh A result');
      routeOutcomes[index] = 'fulfilled';
    } catch (error) {
      if (!expectedRouteAbort(error)) throw error;
      routeOutcomes[index] = 'expected-network-abort';
    }
  });
  await page.clock.install();
  await page.goto('/?tab=tab-overview&date=2026-11-01&terrarium=example-treebark&filter=active#cards');
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await page.locator('[data-scoped-view="tab-reports"][data-terrarium="example-treebark"]').first().click();
  await expect(page.locator('#reports-form')).toBeVisible();

  await page.locator('#btn-generate-report').click();
  await expect.poll(async () => reportApi.generations.length).toBe(1);
  await page.locator('#terrarium-picker-trigger').click();
  await page.locator('[data-terrarium-id="example-savannah"]').click();
  await page.locator('#reports-timeframe').selectOption('7');
  await page.locator('#btn-generate-report').click();
  await expect.poll(async () => reportApi.generations.length).toBe(2);
  await page.locator('#terrarium-picker-trigger').click();
  await page.locator('[data-terrarium-id="example-treebark"]').click();
  await page.locator('#reports-timeframe').selectOption('14');
  await page.locator('#btn-generate-report').click();
  await expect.poll(async () => reportApi.generations.length).toBe(3);

  expect(reportApi.generations.map(url => [url.searchParams.get('terrarium'), url.searchParams.get('timeframe')])).toEqual([
    ['example-treebark', '30'], ['example-savannah', '7'], ['example-treebark', '14']
  ]);
  await expect.poll(async () => page.evaluate(() => window.__reportFetchSignals.map(signal => signal.aborted))).toEqual([false, false, false]);
  expect((await auditRuntimeGuards(page)).guards.blockingReasons).toContain('data-report');

  gates[0].release();
  gates[1].release();
  await expect.poll(() => routeOutcomes.filter(Boolean).length).toBe(2);
  await expect(page.locator('#reports-form')).toHaveAttribute('aria-busy', 'true');
  await expect(page.locator('#reports-result')).toBeHidden();
  await expect(page.locator('#reports-error')).toBeHidden();
  expect(downloads).toBe(0);
  await expect(page.locator('#terrarium-logo-name')).toHaveText('Example treebark');
  await expect(page.locator('#reports-timeframe')).toHaveValue('14');
  expect((await auditRuntimeGuards(page)).guards.blockingReasons).toContain('data-report');

  gates[2].release();
  await expect(page.locator('#reports-result')).toBeVisible();
  await expect(page.locator('#reports-summary')).toContainText('Saved target ranges');
  await expect(page.locator('.reports-targets')).toContainText('22');
  await expect(page.locator('.reports-targets')).not.toContainText('18');
  await expect(page.locator('#reports-metadata')).toContainText('2026-10-19 – 2026-11-01 (inclusive)');
  await expect(page.locator('#reports-metadata')).toContainText('Saved snapshot · 2026-11-01T12:00:01.000Z');
  await expect(page.locator('#reports-error')).toBeHidden();
  await expect(page.locator('#reports-form')).toHaveAttribute('aria-busy', 'false');
  await expect(page.locator('#terrarium-logo-name')).toHaveText('Example treebark');
  await expect(page.locator('#reports-timeframe')).toHaveValue('14');
  expect((await auditRuntimeGuards(page)).guards.blockingReasons).not.toContain('data-report');
  expect(downloads).toBe(0);
  const downloadEvent = page.waitForEvent('download');
  await page.locator('#btn-download-report').click();
  const freshDownload = await downloadEvent;
  expect(fs.readFileSync(await freshDownload.path(), 'utf8')).toBe(reportBody('example-treebark', 'Fresh A result', '14').markdown);
  expect(downloads).toBe(1);

  await page.goBack();
  await page.goBack();
  await page.goBack();
  await expect(page.locator('#tab-overview')).toHaveClass(/active/);
  expect((await auditRuntimeGuards(page)).guards).toEqual(CLEAN_GUARDS);
  await verifyIdleReturnLifecycle(page, {
    expectedUrlPattern: /\?tab=tab-overview&terrarium=example-treebark&filter=active#cards/
  });
  expect(errors).toEqual([]);
});

test('idle Overview clean state after saving Settings live monitor mode', async ({ page }) => {
  const controls = await fixture(page);
  let shouldFailPut = false;
  let liveMonitorEnabled = false;
  await page.route('**/api/live-monitor-mode', route => {
    if (route.request().method() === 'PUT') {
      if (shouldFailPut) {
        return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Server save failed' }) });
      }
      const data = route.request().postDataJSON();
      liveMonitorEnabled = Boolean(data?.enabled);
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ enabled: liveMonitorEnabled }) });
    }
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ enabled: liveMonitorEnabled }) });
  });

  await page.clock.install();
  await page.goto('/?tab=tab-overview&date=2026-11-01&terrarium=example-treebark&filter=active#cards');
  await page.clock.runFor(2000);
  await expect(page.locator('#app-loading-splash')).toBeHidden();

  // Navigate to Settings -> Dashboard Configuration
  await page.locator('[data-tab="tab-settings"]').click();
  const toggle = page.locator('#dashboard-config-section .settings-section-toggle');
  if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();

  await expect(page.locator('#live-monitor-mode-form')).toBeVisible();
  const switchInput = page.locator('#live-monitor-mode-toggle');
  await expect(switchInput).not.toBeChecked();

  // 1. Unsaved safety: toggle switch without saving -> settings-unsaved blocks reload
  await switchInput.check();
  const unsavedGuards = await auditRuntimeGuards(page);
  expect(unsavedGuards.guards.anySettingsFormDirty).toBe(true);
  expect(unsavedGuards.guards.blockingReasons).toContain('settings-unsaved');
  expect(unsavedGuards.guards.isBlocked).toBe(true);

  // 2. Failed-save safety: failed save keeps settings-unsaved guard active
  shouldFailPut = true;
  await page.locator('#live-monitor-mode-form button[type="submit"]').click();
  await expect(page.locator('#live-monitor-mode-status')).toContainText('Live monitor mode could not be saved.');
  const failedGuards = await auditRuntimeGuards(page);
  expect(failedGuards.guards.anySettingsFormDirty).toBe(true);
  expect(failedGuards.guards.blockingReasons).toContain('settings-unsaved');
  expect(failedGuards.guards.isBlocked).toBe(true);

  // 3. Successful save clears settings dirty tracking
  shouldFailPut = false;
  await page.locator('#live-monitor-mode-form button[type="submit"]').click();
  await expect(page.locator('#live-monitor-mode-status')).toContainText('On');

  // Return to Overview
  await page.locator('[data-tab="tab-overview"]').click();
  await expect(page.locator('#tab-overview')).toHaveClass(/active/);
  await expect(page.locator('#system-dialog-modal')).toBeHidden();

  await verifyIdleReturnLifecycle(page, {
    expectedUrlPattern: /\?tab=tab-overview&terrarium=example-treebark&filter=active/
  });
  expect(controls.errors).toEqual([]);
});

test('idle Overview Settings live monitor mode switch enclosure lifecycle and dirty discard safety', async ({ page }) => {
  const controls = await fixture(page, 'treebark');
  let monitorEnabled = false;
  let failSave = false;

  await page.route('**/api/live-monitor-mode', async route => {
    if (route.request().method() === 'PUT') {
      if (failSave) {
        return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Server save failed' }) });
      }
      const data = route.request().postDataJSON();
      monitorEnabled = Boolean(data?.enabled);
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ enabled: monitorEnabled }) });
    }
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ enabled: monitorEnabled }) });
  });

  await page.goto('/?tab=tab-settings&section=dashboard-config-section&terrarium=example-treebark');
  await expect(page.locator('#app-loading-splash')).toBeHidden();

  const toggle = page.locator('#dashboard-config-section .settings-section-toggle');
  if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();

  const switchInput = page.locator('#live-monitor-mode-toggle');
  await expect(switchInput).toBeVisible();
  await expect(switchInput).not.toBeChecked();

  // 1. Clean switch via real picker while in Settings
  await page.locator('#terrarium-picker-trigger').click();
  await page.locator('[data-terrarium-id="example-tropical"]').click();
  await expect(page.locator('#terrarium-logo-name')).toHaveText('Example tropical');

  // Wait authoritative monitor reload after switch
  await expect(switchInput).toBeVisible();

  // 2. Edit monitor mode
  await switchInput.check();

  // Assert settings-unsaved and no generic unsaved-field-draft
  const editedGuards = await auditRuntimeGuards(page);
  expect(editedGuards.guards.anySettingsFormDirty).toBe(true);
  expect(editedGuards.guards.blockingReasons).toContain('settings-unsaved');
  expect(editedGuards.guards.blockingReasons).not.toContain('unsaved-field-draft');
  expect(editedGuards.guards.hasUnsavedDrafts).toBe(false);

  // 3. Failed save keeps guard active
  failSave = true;
  await page.locator('#live-monitor-mode-form button[type="submit"]').click();
  await expect(page.locator('#live-monitor-mode-status')).toContainText('Live monitor mode could not be saved.');
  const failedGuards = await auditRuntimeGuards(page);
  expect(failedGuards.guards.anySettingsFormDirty).toBe(true);
  expect(failedGuards.guards.blockingReasons).toContain('settings-unsaved');
  failSave = false;

  // 4. Cancel discard preserves draft
  await page.locator('#terrarium-picker-trigger').click();
  await page.locator('[data-terrarium-id="example-savannah"]').click();
  await expect(page.locator('#system-dialog-modal')).toBeVisible();

  await page.locator('#system-dialog-cancel').click();
  await expect(page.locator('#system-dialog-modal')).toBeHidden();
  await expect(switchInput).toBeChecked();

  const cancelGuards = await auditRuntimeGuards(page);
  expect(cancelGuards.guards.anySettingsFormDirty).toBe(true);
  expect(cancelGuards.guards.blockingReasons).toContain('settings-unsaved');

  // 5. Confirmed discard / switch resets dirty UI
  await page.locator('#terrarium-picker-trigger').click();
  await page.locator('[data-terrarium-id="example-savannah"]').click();
  await expect(page.locator('#system-dialog-modal')).toBeVisible();

  await page.locator('#system-dialog-confirm').click();
  await expect(page.locator('#system-dialog-modal')).toBeHidden();
  await expect(page.locator('#terrarium-logo-name')).toHaveText('Example savannah');

  // UI readiness reset from canonical GET
  await expect(switchInput).toBeVisible();
  await expect(switchInput).not.toBeChecked();

  // Edit again and verify protected
  await switchInput.check();
  const reEditedGuards = await auditRuntimeGuards(page);
  expect(reEditedGuards.guards.anySettingsFormDirty).toBe(true);
  expect(reEditedGuards.guards.blockingReasons).toContain('settings-unsaved');
  expect(reEditedGuards.guards.hasUnsavedDrafts).toBe(false);

  // Save successfully
  await page.locator('#live-monitor-mode-form button[type="submit"]').click();
  await expect(page.locator('#live-monitor-mode-status')).toContainText('On');

  const cleanGuards = await auditRuntimeGuards(page);
  expect(cleanGuards.guards.anySettingsFormDirty).toBe(false);
  expect(cleanGuards.guards.blockingReasons).not.toContain('settings-unsaved');
  expect(controls.errors).toEqual([]);
});
