const fs = require('fs');
const {
  expect,
  test,
  expected422Console,
  consoleGuard,
  scope,
  savedAt,
  saved,
  fixture,
  expectNativeKeeperControl,
  openKeeperSettings,
  expectKeeperOutcomeInViewport,
  expectReviewFeedbackInViewport,
  confirmKeyWithKeyboard
} = require('./helpers/keeper-ai-smoke-fixture');

test('Change question keeps the draft, requires fresh consent and refuses a changed recipient', async ({ page }) => {
  const f = await fixture(page);
  f.config.provider = 'google';
  await page.goto(`/?tab=tab-reports&terrarium=${scope.id}`);
  const question = 'Which humidity readings are missing?';
  await page.locator('#keeper-preset').selectOption('custom');
  await page.locator('#keeper-question').fill(question);
  await page.locator('#keeper-include-notes').check();
  await page.locator('#keeper-prepare').click();
  await page.locator('#keeper-send-consent').check();
  await page.getByRole('button', { name: 'Change question' }).click();
  await expect(page.locator('#keeper-question')).toHaveValue(question);
  await expect(page.locator('#keeper-include-notes')).toBeChecked();
  await page.locator('#keeper-prepare').click();
  await expect(page.locator('#keeper-manifest')).toBeVisible();
  await expect(page.locator('#keeper-send-consent')).not.toBeChecked();
  await expect(page.locator('#keeper-generate')).toBeDisabled();
  await page.locator('#keeper-send-consent').check();
  f.config.provider = 'openai';
  await page.locator('#keeper-generate').click();
  const outcome = page.locator('#keeper-error [data-keeper-outcome]');
  await expect(outcome).toBeVisible();
  await expect(outcome).toContainText('Nothing was sent');
  await expect(page.locator('#keeper-manifest')).toBeHidden();
  await expect(page.locator('#keeper-send-consent')).not.toBeChecked();
  await expect(page.locator('#keeper-question')).toHaveValue(question);
  await expect(page.locator('#keeper-include-notes')).toBeChecked();
  expect(f.requests.filter(req => req.path.endsWith('/turn'))).toHaveLength(0);
  expect(f.errors).toEqual([]);
});

test('Keeper console guard allows only one armed 422 for the exact scoped turn URL', () => {
  const errors = [], guard = consoleGuard(errors);
  const url = 'http://127.0.0.1:3300/api/keeper-ai/reviews/browser-review/turn?terrarium=keeper-example';
  const message = (status, location = url) => ({ type: () => 'error', text: () => `Failed to load resource: the server responded with a status of ${status} (synthetic)`, location: () => ({ url: location }) });
  guard.arm(url);
  guard.capture(message(403)); guard.capture(message(500));
  guard.capture(message(422, `${url}-another-scope`));
  guard.capture({ type: () => 'error', text: () => 'Synthetic JavaScript error', location: () => ({ url }) });
  guard.capture(message(422)); guard.capture(message(422));
  expect(errors).toHaveLength(5);
  expect(errors).toContain('Synthetic JavaScript error');
  expect(guard.audit().consoleCount).toBe(1);
  expect(() => guard.arm(url)).toThrow('Only one expected turn rejection');
});

for (const [name, authStatus] of [['auth-disabled display Owner', { enabled: false, authenticated: false }], ['unknown authentication', {}]]) {
  test(`Keeper makes no protected requests for ${name}; Reports and Data & Support remain usable`, async ({ page }) => {
    const f = await fixture(page, { authStatus });
    await page.goto(`/?tab=tab-reports&terrarium=${scope.id}`);
    await expect(page.locator('#reports-result')).toBeVisible();
    await expect(page.locator('#btn-download-report')).toBeEnabled();
    await expect(page.locator('#keeper-availability')).toContainText('requires sign-in');
    await expect(page.locator('#keeper-prepare-form')).toBeHidden();
    await expect(page.locator('#keeper-recheck')).toHaveCount(0);
    await page.locator('[data-tab="tab-settings"]').click();
    await page.locator('#settings-subpage-chip-data-support').click();
    await expect(page.locator('#support-diagnostics-section')).toBeVisible();
    await expect(page.locator('#restore-mode')).toBeHidden();
    await expect(page.locator('#keeper-settings-controls')).toBeHidden();
    if (authStatus.enabled === false) {
      await openKeeperSettings(page);
      await expect(page.locator('#keeper-settings-status')).toContainText('requires a signed-in Owner');
      await page.locator('#keeper-settings-retry').click();
    } else {
      await expect(page.locator('#keeper-ai-settings-section')).toBeHidden();
    }
    expect(f.requests).toEqual([]);
    expect(f.errors).toEqual([]);
  });
}

for (const [name, width, enlarged, reason] of [['desktop', 1280, false, 'saved_report_changed'],
  ['320px with 200% text', 320, true, 'saved_report_changed'], ['legacy server at 320px', 320, false, undefined]]) {
  test(`Keeper preparation failure preserves the draft and reloads saved evidence only at ${name}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 });
    const f = await fixture(page);
    let latestReads = 0, releaseReload;
    const reloadGate = new Promise(resolve => { releaseReload = resolve; });
    const replacementStamp = '2026-10-15T13:00:00Z';
    const preparations = [], generationRequests = [];
    page.on('request', request => { if (new URL(request.url()).pathname === '/api/reports' && request.method() === 'POST') generationRequests.push(request); });
    await page.route('**/api/reports/latest?*', async route => {
      latestReads++;
      if (latestReads > 1) await reloadGate;
      const current = structuredClone(saved);
      if (latestReads > 1) current.saved_at = replacementStamp;
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify(current) });
    });
    await page.route('**/api/keeper-ai/reviews/prepare?*', async route => {
      const body = route.request().postDataJSON();
      preparations.push(body);
      if (body.saved_at === replacementStamp) return route.fallback();
      await route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ code: 'SNAPSHOT_MISMATCH',
        message: 'PRIVATE_SENTINEL', ...(reason ? { preparation: { reason, path: 'PRIVATE_SENTINEL' } } : {}) }) });
    });
    await page.goto(`/?tab=tab-reports&terrarium=${scope.id}`);
    await expect(page.locator('#app-loading-splash')).toBeHidden();
    await expect(page.locator('#keeper-prepare-form')).toBeVisible();
    if (enlarged) await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    await page.locator('#keeper-preset').selectOption('custom');
    await page.locator('#keeper-question').fill('Which recorded gaps should I inspect?');
    await page.locator('#keeper-include-notes').check();
    const storage = await page.evaluate(() => ({ local: { ...localStorage }, session: { ...sessionStorage } }));
    const url = new URL(`/api/keeper-ai/reviews/prepare?terrarium=${scope.id}`, page.url()).href;
    const rejection = page.waitForResponse(response => response.url() === url && response.status() === 409);
    const consoleRejection = page.waitForEvent('console', message => expected422Console(message, url, 409));
    await page.locator('#keeper-prepare').focus(); await page.keyboard.press('Enter');
    await rejection; await consoleRejection;
    await expect(page.locator('#keeper-error [data-keeper-outcome]')).toHaveText('Could not prepare review.');
    await expectReviewFeedbackInViewport(page, '#keeper-error');
    await expect(page.locator('#keeper-prepare')).toBeFocused();
    await expect(page.locator('#keeper-error')).toContainText(reason ? 'The saved report changed' : 'could not be matched');
    await expect(page.locator('#keeper-error')).not.toContainText(/review has ended|expired|PRIVATE_SENTINEL/);
    await expect(page.locator('#keeper-question')).toHaveValue('Which recorded gaps should I inspect?');
    await expect(page.locator('#keeper-include-notes')).toBeChecked();
    await expect(page.locator('#keeper-manifest')).toBeHidden();
    await expect(page.locator('#btn-download-report')).toBeEnabled();
    const reload = page.locator('[data-keeper-reload-report]');
    await expect(reload).toBeVisible();
    expect((await reload.boundingBox()).height).toBeGreaterThanOrEqual(44);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`keeper-preparation-failure-${width}-${reason || 'legacy'}.png`), fullPage: true, animations: 'disabled' });
    const first = { saved_at: savedAt, question: 'Which recorded gaps should I inspect?', include_notes: true };
    expect(preparations).toEqual([first]); expect(latestReads).toBe(1);
    try {
      await reload.focus(); await page.keyboard.press('Enter');
      await expect(reload).toBeDisabled();
      await expect.poll(() => latestReads).toBe(2);
      await expect(page.locator('#keeper-prepare')).toBeDisabled();
      await page.locator('#keeper-prepare-form').dispatchEvent('submit', { cancelable: true });
      await page.keyboard.press('Enter');
      expect(latestReads).toBe(2);
    } finally { releaseReload(); }
    await expect(page.locator('#keeper-working')).toContainText('Saved report reloaded.');
    await expect(page.locator('#reports-metadata')).toContainText(replacementStamp);
    await expect(page.locator('#keeper-preset')).toHaveValue('custom');
    await expect(page.locator('#keeper-question')).toHaveValue('Which recorded gaps should I inspect?');
    await expect(page.locator('#keeper-include-notes')).toBeChecked();
    await expect(page.locator('#keeper-prepare')).toBeEnabled();
    expect(preparations).toEqual([first]); expect(latestReads).toBe(2);
    expect(await page.evaluate(() => ({ local: { ...localStorage }, session: { ...sessionStorage } }))).toEqual(storage);

    await page.locator('#keeper-prepare').focus(); await page.keyboard.press('Enter');
    await expect(page.locator('#keeper-manifest')).toBeVisible();
    expect(preparations).toEqual([first, { ...first, saved_at: replacementStamp }]);
    expect(generationRequests).toHaveLength(0);
    expect(f.requests.filter(request => request.path !== '/api/keeper-ai/weekly/summary').map(request => request.path)).toEqual(['/api/keeper-ai/status', '/api/keeper-ai/reviews/prepare']);
    for (const request of f.requests.filter(request => request.path === '/api/keeper-ai/weekly/summary')) expect(request.method).toBe('GET');
    expect(f.config.usage.calls).toBe(0);
    expect(f.errors).toHaveLength(1); expect(f.errors[0]).toMatch(/status of 409\b/);
  });
}

test('Keeper waits for the saved report reload before preparing the replacement', async ({ page }) => {
  const f = await fixture(page);
  const replacement = structuredClone(saved);
  replacement.saved_at = '2026-10-16T13:00:00Z';
  Object.assign(replacement.report.period, { endDate: '2026-10-16', instantIso: replacement.saved_at });
  replacement.report.markdown = '# Synthetic replacement report\n\nLower air coverage: 80%, three comparable dates.\n';
  Object.assign(replacement.report.sections.find(section => section.key === 'sensors').records[0],
    { probe: 'Lower air', comparable_complete_dates: 3, to_coverage_pct: 80 });
  const reads = [], preparations = [], generations = [];
  const question = 'Which recorded gaps should I inspect?';
  let releaseLatest, releaseEarlyPrepare;
  const latestGate = new Promise(resolve => { releaseLatest = resolve; });
  const earlyPrepareGate = new Promise(resolve => { releaseEarlyPrepare = resolve; });
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname === '/api/reports' && request.method() === 'POST') generations.push(request.url());
    if (url.pathname === '/api/keeper-ai/reviews/prepare') {
      preparations.push({ method: request.method(), scope: url.searchParams.get('terrarium'), body: request.postDataJSON() });
    }
  });
  await page.route('**/api/reports/latest?*', async route => {
    reads.push({ method: route.request().method(), scope: new URL(route.request().url()).searchParams.get('terrarium') });
    const current = reads.length === 1 ? saved : replacement;
    if (current === replacement) await latestGate;
    await route.fulfill({ json: current });
  });
  let rejectedFirst = false;
  await page.route('**/api/keeper-ai/reviews/prepare?*', async route => {
    const { saved_at: stamp, include_notes: notes } = route.request().postDataJSON();
    if (stamp !== replacement.saved_at) {
      // If the regression sends A again, hold preparation in flight while B settles.
      if (rejectedFirst) await earlyPrepareGate;
      rejectedFirst = true;
      return route.fulfill({ status: 409, json: { code: 'SNAPSHOT_MISMATCH', preparation: { reason: 'saved_report_changed' } } });
    }
    await route.fulfill({ json: { review_id: 'replacement-review', expires_at: new Date(Date.now() + 1800000).toISOString(), limits: f.config.limits,
      manifest: { snapshot_id: 'replacement-snapshot', scope_name: scope.name, period: replacement.report.period,
        model: { id: 'gemini-example', name: 'Gemini example' }, sections: ['Sensors'], evidence_count: 1, record_count: 3, notes_included: notes } } });
  });
  try {
    await page.goto(`/?tab=tab-reports&terrarium=${scope.id}`);
    const prepare = page.locator('#keeper-prepare'), mainReload = page.locator('#btn-reload-report');
    const inlineReload = page.locator('[data-keeper-reload-report]');
    const reportStatus = page.locator('#reports-snapshot-status');
    await expect(page.locator('.reports-snapshot-label')).toContainText(savedAt);
    await page.locator('#keeper-preset').selectOption('custom');
    await page.locator('#keeper-question').fill(question);
    await page.locator('#keeper-include-notes').check();
    await prepare.click();
    await expect(inlineReload).toBeVisible();
    const first = { method: 'POST', scope: scope.id, body: { saved_at: savedAt, question, include_notes: true } };
    expect(preparations).toEqual([first]);

    await mainReload.focus(); await page.keyboard.press('Enter');
    await expect.poll(() => reads.length).toBe(2);
    await expect(reportStatus).toHaveText('Checking saved report…');
    const disabledDuringLoad = [await prepare.isDisabled(), await inlineReload.isDisabled()];
    await page.locator('#keeper-prepare-form').dispatchEvent('submit', { cancelable: true });

    releaseLatest();
    await expect(reportStatus).toContainText('Latest saved snapshot loaded.');
    expect(disabledDuringLoad).toEqual([true, true]);
    await expect(page.locator('.reports-snapshot-label')).toContainText(replacement.saved_at);
    await expect(page.locator('#reports-metadata')).toContainText('2026-10-16 (inclusive)');
    const downloadEvent = page.waitForEvent('download');
    await page.locator('#btn-download-report').click();
    expect(fs.readFileSync(await (await downloadEvent).path(), 'utf8')).toBe(replacement.report.markdown);
    await expect(prepare).toBeEnabled();
    await expect(page.locator('#keeper-preset')).toHaveValue('custom');
    await expect(page.locator('#keeper-question')).toHaveValue(question);
    await expect(page.locator('#keeper-include-notes')).toBeChecked();
    await expect(page.locator('#keeper-manifest')).toBeHidden();
    expect(preparations).toEqual([first]);

    await prepare.focus(); await page.keyboard.press('Enter');
    await expect(page.locator('#keeper-manifest-content')).toContainText('2026-10-16');
    expect(preparations).toEqual([first, { ...first, body: { ...first.body, saved_at: replacement.saved_at } }]);
    expect(reads).toEqual(Array(2).fill({ method: 'GET', scope: scope.id }));
    expect(generations).toEqual([]);
    expect(f.requests.filter(request => request.path !== '/api/keeper-ai/weekly/summary').map(request => request.path)).toEqual(['/api/keeper-ai/status']);
    for (const request of f.requests.filter(request => request.path === '/api/keeper-ai/weekly/summary')) expect(request.method).toBe('GET');
    expect(f.config.usage.calls).toBe(0);
    expect(f.errors).toHaveLength(1); expect(f.errors[0]).toMatch(/status of 409\b/);
  } finally {
    releaseLatest(); releaseEarlyPrepare();
  }
});

test('Keeper can prepare the displayed snapshot during passive Reports hydration', async ({ page }) => {
  const f = await fixture(page, { holdPrepare: true });
  const replacement = structuredClone(saved);
  replacement.saved_at = '2026-10-16T13:00:00Z';
  Object.assign(replacement.report.period, { endDate: '2026-10-16', instantIso: replacement.saved_at });
  replacement.report.markdown = '# Synthetic replacement report\n';
  const reads = [], generations = [];
  const expectedRead = { method: 'GET', scope: scope.id };
  const keeperOperations = () => f.requests.filter(request => !['/api/keeper-ai/status', '/api/keeper-ai/weekly/summary'].includes(request.path));
  let returning = false, firstReturnRead, releaseLatest;
  const latestGate = new Promise(resolve => { releaseLatest = resolve; });
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/reports' && request.method() === 'POST') generations.push(request.url());
  });
  await page.route(url => url.pathname === '/api/reports/latest', async route => {
    const request = route.request();
    const read = { method: request.method(), scope: new URL(request.url()).searchParams.get('terrarium') };
    reads.push(read);
    if (!returning) return route.fulfill({ json: saved });
    firstReturnRead ??= read;
    await latestGate;
    await route.fulfill({ json: replacement });
  });
  try {
    await page.goto(`/?tab=tab-reports&terrarium=${scope.id}`);
    const prepare = page.locator('#keeper-prepare');
    const snapshotLabel = page.locator('.reports-snapshot-label');
    const reportStatus = page.locator('#reports-snapshot-status');
    await expect(snapshotLabel).toContainText(savedAt);
    await expect(prepare).toBeVisible();
    await expect(prepare).toBeEnabled();
    await page.locator('[data-tab="tab-overview"]').click();
    await expect(page.locator('#tab-overview')).toHaveClass(/active/);
    // Startup may hydrate more than once. Only reads on returning get held replacement evidence.
    returning = true;
    await page.locator('[data-tab="tab-reports"]').click();
    await expect.poll(() => firstReturnRead).toEqual(expectedRead);
    await expect(reportStatus).toHaveText('Checking saved report…');
    await expect(snapshotLabel).toContainText(savedAt);
    await expect(page.locator('#btn-download-report')).toBeEnabled();
    expect(keeperOperations()).toEqual([]);
    await expect(prepare).toBeVisible();
    await expect(prepare).toBeEnabled();

    const question = 'Which recorded gaps should I inspect?';
    await page.locator('#keeper-preset').selectOption('custom');
    await page.locator('#keeper-question').fill(question);
    await page.locator('#keeper-include-notes').check();
    await prepare.click();
    const expected = [{ path: '/api/keeper-ai/reviews/prepare', scope: scope.id, method: 'POST',
      body: { saved_at: savedAt, question, include_notes: true } }];
    await expect.poll(keeperOperations).toEqual(expected);
    await expect(page.locator('#keeper-review')).toHaveAttribute('aria-busy', 'true');

    releaseLatest();
    await expect(reportStatus).toContainText('Its pinned snapshot has not changed.');
    await expect(snapshotLabel).toContainText(savedAt);
    const downloadEvent = page.waitForEvent('download');
    await page.locator('#btn-download-report').click();
    expect(fs.readFileSync(await (await downloadEvent).path(), 'utf8')).toBe(saved.report.markdown);

    f.releasePrepare();
    await expect(page.locator('#keeper-manifest-content')).toContainText('2026-10-09 – 2026-10-15');
    await expect(page.locator('#keeper-generate')).toBeDisabled();
    expect(keeperOperations()).toEqual(expected);
    for (const read of reads) expect(read).toEqual(expectedRead);
    expect(generations).toEqual([]);
    for (const request of f.requests.filter(request => request.path === '/api/keeper-ai/status')) expect(request.method).toBe('GET');
    expect(f.config.usage.calls).toBe(0);
    expect(f.errors).toEqual([]);
  } finally {
    releaseLatest(); f.releasePrepare();
  }
});

for (const [name, width, enlarged] of [['desktop keyboard', 1280, false], ['320px with 200% text', 320, true]]) {
  test(`Keeper review: pinned consent, insightful results, evidence and follow-up at ${name}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    const f = await fixture(page, { holdPrepare: true, holdTurn: true });
    await page.goto(`/?tab=tab-reports&terrarium=${scope.id}`);
    await expect(page.locator('#keeper-prepare-form')).toBeVisible();
    expect(f.requests.filter(request => request.path.endsWith('/status'))).toHaveLength(1);
    await expect(page.locator('#reports-metadata')).toContainText('Saved snapshot');
    if (enlarged) await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    expect(await page.locator('#keeper-review').evaluate(card => {
      const description = card.querySelector('.keeper-description'), style = getComputedStyle(card);
      return description.parentElement === card && description.getBoundingClientRect().width >= card.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - 1;
    })).toBe(true);
    await expect(page.locator('.keeper-description')).toHaveText('Find connections, question gaps, and decide what to check next.');
    await expect(page.locator('#keeper-preset option').first()).toHaveText('Find meaningful patterns');
    await expectNativeKeeperControl(page, '#keeper-include-notes');
    await page.locator('#keeper-include-notes').focus(); await page.keyboard.press('Space');
    await expectNativeKeeperControl(page, '#keeper-include-notes', { checked: true, keyboard: true });
    await page.keyboard.press('Space');
    expect(f.requests.filter(r => r.path.endsWith('/turn'))).toHaveLength(0);
    await page.locator('#reports-timeframe').selectOption('3');
    const storedBeforeReview = await page.evaluate(() => ({ local: { ...localStorage }, session: { ...sessionStorage } }));
    await page.locator('#keeper-prepare').focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('#keeper-working')).toBeVisible();
    await expectNativeKeeperControl(page, '#keeper-include-notes', { disabled: true });
    f.releasePrepare();
    await expect(page.locator('#keeper-manifest-heading')).toBeFocused();
    await expect(page.locator('#keeper-manifest-content')).toContainText('2026-10-09 – 2026-10-15');
    await expect(page.locator('#keeper-manifest-content')).toContainText('Google · Gemini example (gemini-example)');
    await expect(page.locator('#keeper-generate')).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Change question', exact: true })).toHaveClass(/secondary/);
    await expectNativeKeeperControl(page, '#keeper-send-consent');
    expect(f.requests.find(r => r.path.endsWith('/prepare'))).toMatchObject({ scope: scope.id, body: { saved_at: savedAt, include_notes: false } });
    await page.locator('#keeper-send-consent').focus();
    await page.keyboard.press('Space');
    await expectNativeKeeperControl(page, '#keeper-send-consent', { checked: true, keyboard: true });
    await page.locator('#keeper-generate').focus();
    await page.keyboard.press('Enter');
    await expectNativeKeeperControl(page, '#keeper-send-consent', { checked: true, disabled: true });
    f.releaseTurn();
    await expect(page.locator('#keeper-answer-0')).toBeFocused();
    await expect(page.locator('#keeper-transcript')).toContainText('only two complete dates are comparable');
    await page.locator('.keeper-finding summary').focus();
    await page.keyboard.press('Enter');
    await page.locator('.keeper-finding').getByRole('button', { name: 'Inspect fact coverage', exact: true }).click();
    await expect(page.locator('.keeper-finding [data-keeper-fact]')).toContainText('50% → 75%; 2 comparable dates');
    await expect(page.locator('.keeper-finding [data-keeper-fact]')).toContainText('Measurement coverage (%)');
    await expect(page.locator('.keeper-finding [data-keeper-fact]')).toContainText('Not measured');
    await expect(page.locator('.keeper-finding')).toContainText('uncalibrated');
    f.holdNextTurn();
    await page.locator('#keeper-followup').fill('Which missing intervals should I check first?');
    await page.locator('#keeper-send-followup').click();
    await expectReviewFeedbackInViewport(page, '#keeper-working');
    await expect(page.locator('#keeper-pending-question')).toContainText('Which missing intervals');
    expect(await page.locator('#keeper-working').evaluate(el => el.closest('form').id)).toBe('keeper-followup-form');
    await expect(page.locator('#keeper-send-followup')).toHaveAttribute('aria-busy', 'true');
    f.releaseTurn();
    await expectReviewFeedbackInViewport(page, '#keeper-response-ready');
    await expect(page.locator('#keeper-answer-1')).not.toBeFocused();
    await expect(page.locator('#keeper-send-followup')).toHaveClass(/primary/);
    await expect(page.getByRole('button', { name: 'End review & start over' })).toHaveClass(/secondary/);
    await expect(page.locator('.keeper-turn')).toHaveCount(2);
    await expect(page.locator('#keeper-usage')).toContainText('4 / 20 provider requests');
    await expect(page.locator('#keeper-usage')).toContainText('70 thinking tokens');
    expect(f.requests.filter(r => r.path.endsWith('/turn'))).toHaveLength(2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    const targets = await page.locator('#keeper-review button, #keeper-review summary').evaluateAll(elements => elements.filter(el => el.getBoundingClientRect().height).every(el => el.getBoundingClientRect().height >= 44));
    expect(targets).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`keeper-${width}.png`), fullPage: true, animations: 'disabled' });
    await page.locator('#keeper-review').screenshot({ path: testInfo.outputPath(`keeper-review-${width}.png`), animations: 'disabled' });
    const rejectedUrl = f.rejectNext();
    const rejectedResponse = page.waitForResponse(response => response.url() === rejectedUrl && response.request().method() === 'POST' && response.status() === 422);
    const rejectedConsole = page.waitForEvent('console', message => expected422Console(message, rejectedUrl));
    await page.locator('#keeper-followup').fill('Could that be a gap rather than a trend?');
    await page.locator('#keeper-send-followup').click();
    expect((await rejectedResponse).status()).toBe(422);
    await rejectedConsole;
    expect(f.rejectionAudit()).toEqual({ url: rejectedUrl, consoleCount: 1, responseStatuses: [422] });
    await expect(page.locator('#keeper-error')).toContainText('could not be validated');
    await expectReviewFeedbackInViewport(page, '#keeper-error');
    await expect(page.locator('#keeper-transcript')).not.toContainText('MUST NOT SHOW');
    await page.getByRole('button', { name: 'End review & start over' }).click();
    await expect(page.locator('#keeper-review-heading')).toBeFocused();
    await expect(page.locator('.keeper-turn')).toHaveCount(0);
    expect(f.requests.some(r => r.method === 'DELETE')).toBe(true);
    const storedAfterReview = await page.evaluate(() => ({ local: { ...localStorage }, session: { ...sessionStorage } }));
    expect(storedAfterReview).toEqual(storedBeforeReview);
    expect(JSON.stringify(storedAfterReview)).not.toMatch(/browser-review|browser-snapshot|Which missing intervals should I check first/);
    expect(f.errors).toEqual([]);
  });
}

test('Keeper local medical boundary preserves five parts without claiming a Google/model-authored response', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 900 });
  const f = await fixture(page, { localBoundary: true, holdTurn: true });
  await page.goto(`/?tab=tab-reports&terrarium=${scope.id}`);
  await expect(page.locator('#keeper-prepare-form')).toBeVisible();
  await page.locator('#keeper-preset').selectOption('custom');
  await page.locator('#keeper-question').fill('Can this report diagnose an illness?');
  await page.locator('#keeper-prepare').click();
  await expect(page.locator('#keeper-manifest')).toBeVisible();
  await page.locator('#keeper-send-consent').check();
  await page.locator('#keeper-generate').click();
  await expect(page.locator('#keeper-working')).toContainText('Reviewing the selected report');
  await expect(page.locator('#keeper-working')).not.toContainText('Google');
  f.releaseTurn();
  await expect(page.locator('#keeper-answer-0')).toHaveText('About this question');
  const transcript = page.locator('#keeper-transcript');
  for (const text of ['Handled locally', 'No provider request', 'Report findings', 'Missing or limited evidence', 'Questions and manual checks', 'Approved source views']) await expect(transcript).toContainText(text);
  await expect(transcript).not.toContainText('Google · gemini-example');
  await expect(transcript).not.toContainText('Model confidence');
  await expect(page.locator('.keeper-provenance')).toContainText('Configured model (not used for this response)');
  expect(f.config.usage.calls).toBe(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(f.errors).toEqual([]);
});

for (const [stage, reason, copy] of [
  ['quantity', 'UNSUPPORTED_QUANTITY', 'a value that could not be matched to its cited evidence'],
  ['citation', 'UNKNOWN_CITATION', 'evidence that is not in this report']
]) {
  test(`Keeper rejection ${stage}/${reason} is specific, static and never exposes rejected output`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 900 });
    const f = await fixture(page);
    await page.goto(`/?tab=tab-reports&terrarium=${scope.id}`);
    await expect(page.locator('#keeper-prepare-form')).toBeVisible();
    await page.locator('#keeper-prepare').click();
    await expect(page.locator('#keeper-manifest')).toBeVisible();
    await page.locator('#keeper-send-consent').check();
    const url = f.rejectNext({ stage, reason, value: 'RAW_SENTINEL_PRIVATE_VALUE', path: 'RAW_SENTINEL_PRIVATE_PATH' });
    const rejectedResponse = page.waitForResponse(response => response.url() === url && response.request().method() === 'POST' && response.status() === 422);
    const rejectedConsole = page.waitForEvent('console', message => expected422Console(message, url));
    await page.locator('#keeper-generate').click();
    expect((await rejectedResponse).status()).toBe(422); await rejectedConsole;
    await expect(page.locator('#keeper-error')).toContainText(copy);
    await expect(page.locator('#keeper-error')).toContainText(`Reference: ${stage}/${reason}`);
    await expect(page.locator('#keeper-review')).not.toContainText('RAW_SENTINEL');
    await expect(page.locator('#keeper-review')).not.toContainText('MUST NOT SHOW');
    await expect(page.locator('#keeper-error')).not.toContainText(/try again/i);
    await expect(page.locator('.keeper-turn')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Change question', exact: true })).toHaveClass(/secondary/);
    expect(f.requests.filter(request => request.path.endsWith('/turn'))).toHaveLength(1);
    expect(f.rejectionAudit()).toEqual({ url, consoleCount: 1, responseStatuses: [422] });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(f.errors).toEqual([]);
  });
}

test('Keeper malformed successful JSON is labelled as a local client contract failure, not a server validation rejection', async ({ page }) => {
  const f = await fixture(page, { malformedTurn: true });
  await page.goto(`/?tab=tab-reports&terrarium=${scope.id}`);
  await expect(page.locator('#keeper-prepare-form')).toBeVisible();
  await page.locator('#keeper-prepare').click();
  await expect(page.locator('#keeper-manifest')).toBeVisible();
  await page.locator('#keeper-send-consent').check();
  const response = page.waitForResponse(result => new URL(result.url()).pathname.endsWith('/browser-review/turn') && result.request().method() === 'POST');
  await page.locator('#keeper-generate').click();
  expect((await response).status()).toBe(200);
  await expect(page.locator('#keeper-error')).toContainText('could not be read by this version of the app');
  await expect(page.locator('#keeper-error')).toContainText('Reference: client_contract/CLIENT_CONTRACT');
  await expect(page.locator('#keeper-review')).not.toContainText('RAW_SENTINEL_PRIVATE_OUTPUT');
  await expect(page.locator('.keeper-turn')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Change question', exact: true })).toBeVisible();
  expect(f.requests.filter(request => request.path.endsWith('/turn'))).toHaveLength(1);
  expect(f.errors).toEqual([]);
});

test('Keeper saved choices survive a mid-load limit save at 320px/200% and restore on reload before a manual retest', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 900 });
  await page.clock.install();
  const f = await fixture(page, { holdCachedCatalog: true });
  Object.assign(f.config, { enabled: false, validated: false, validation_state: 'contract_changed', cooldown_remaining_seconds: 5 });
  await page.goto(`/?tab=tab-settings&settings=data-support&terrarium=${scope.id}`);
  await openKeeperSettings(page);
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  await expect(page.locator('#keeper-model-status')).toContainText('Loading saved model choices');
  await expect(page.locator('#keeper-model')).toBeDisabled();
  await page.locator('#keeper-daily-limit').fill('35'); await page.locator('#keeper-save-limit').click();
  await expect(page.locator('#keeper-limit-status')).toContainText('limit saved');
  f.releaseCachedCatalog();
  await expect(page.locator('#keeper-model')).toBeEnabled();
  await expect(page.locator('#keeper-model-status')).not.toContainText('Loading saved');
  await expect(page.locator('#keeper-limit-status')).toContainText('limit saved');
  await expect(page.locator('#keeper-daily-limit')).toHaveValue('35');
  await expect(page.locator('#keeper-model')).toHaveValue('gemini-example');
  await expect(page.locator('#keeper-model-state')).toContainText('response checks changed');
  await expect(page.locator('#keeper-test-model')).toBeDisabled();
  await expect(page.locator('#keeper-test-help')).toContainText(/Test available in [1-5]s/);
  await expect(page.locator('#keeper-enabled')).not.toBeChecked();
  await expect(page.locator('#keeper-enabled')).toBeDisabled();
  await expect(page.locator('#keeper-enabled')).toHaveAttribute('aria-describedby', 'keeper-enable-help');
  await expect(page.locator('#keeper-enable-help')).toHaveText('Test the saved model before enabling Keeper AI.');
  expect(f.requests.filter(request => request.path.endsWith('/models')).map(request => request.method)).toEqual(['GET']);
  const count = f.requests.length;
  await page.clock.fastForward(6000);
  f.config.cooldown_remaining_seconds = 0;
  await expect(page.locator('#keeper-test-model')).toBeEnabled();
  expect(f.requests).toHaveLength(count);
  await page.locator('#keeper-test-model').click();
  await expect(page.locator('#keeper-model-status')).toContainText('Test passed');
  await expect(page.locator('#keeper-enabled')).not.toBeChecked();
  await expect(page.locator('#keeper-enabled')).toBeEnabled();
  await page.locator('#keeper-enabled').click();
  await expect(page.locator('#keeper-enable-status')).toHaveText('Keeper AI enabled.');
  await expect(page.locator('#keeper-enable-help')).toBeHidden();
  await page.reload();
  await openKeeperSettings(page);
  await expect(page.locator('#keeper-enabled')).toBeChecked();
  await expect(page.locator('#keeper-model')).toBeEnabled();
  await expect(page.locator('#keeper-test-model')).toBeEnabled();
  expect(f.requests.some(request => request.path.endsWith('/models') && request.method === 'POST')).toBe(false);
  expect(f.requests.filter(request => request.path.endsWith('/test'))).toHaveLength(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(f.errors).toEqual([]);
});

test('Keeper daily-limit feedback stays visible beside the follow-up composer at 320px and 200% text', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 900 });
  const f = await fixture(page);
  await page.goto(`/?tab=tab-reports&terrarium=${scope.id}`);
  await expect(page.locator('#keeper-prepare-form')).toBeVisible();
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  await page.locator('#keeper-prepare').click();
  await page.locator('#keeper-send-consent').check();
  await page.locator('#keeper-generate').click();
  await expect(page.locator('.keeper-turn')).toHaveCount(1);
  await page.locator('#keeper-followup').fill('Which missing intervals should I inspect?');
  const url = f.rejectNext(undefined, 'DAILY_LIMIT');
  const response = page.waitForResponse(result => result.url() === url && result.status() === 429);
  const rejectionConsole = page.waitForEvent('console', message => expected422Console(message, url, 429));
  await page.locator('#keeper-send-followup').click();
  await response; await rejectionConsole;
  await expect(page.locator('#keeper-error')).toContainText('daily provider request limit');
  await expectReviewFeedbackInViewport(page, '#keeper-error');
  expect(await page.locator('#keeper-error').evaluate(el => el.closest('form').id)).toBe('keeper-followup-form');
  expect(await page.locator('#keeper-review-heading').evaluate(el => el.getBoundingClientRect().bottom)).toBeLessThan(0);
  await expect(page.locator('#keeper-send-followup')).toBeDisabled();
  await expect(page.locator('#keeper-followup')).toHaveValue('Which missing intervals should I inspect?');
  await expect(page.getByRole('button', { name: 'End review & start over' })).toHaveClass(/secondary/);
  await page.screenshot({ path: testInfo.outputPath('keeper-followup-daily-limit-320.png'), animations: 'disabled' });
  expect(f.rejectionAudit()).toEqual({ url, consoleCount: 1, responseStatuses: [429] });
  expect(f.errors).toEqual([]);
});

test('Keeper does not jump back to a follow-up result when the keeper scrolls away while waiting', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 900 });
  const f = await fixture(page);
  await page.goto(`/?tab=tab-reports&terrarium=${scope.id}`);
  await expect(page.locator('#keeper-prepare-form')).toBeVisible();
  await page.locator('#keeper-prepare').click();
  await page.locator('#keeper-send-consent').check(); await page.locator('#keeper-generate').click();
  await expect(page.locator('.keeper-turn')).toHaveCount(1);
  f.holdNextTurn();
  await page.locator('#keeper-followup').fill('Which gap should I inspect?');
  await page.locator('#keeper-send-followup').click();
  await expectReviewFeedbackInViewport(page, '#keeper-working');
  await page.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }));
  f.releaseTurn();
  await expect(page.locator('.keeper-turn')).toHaveCount(2);
  expect(await page.evaluate(() => scrollY)).toBe(0);
  await expect(page.locator('#keeper-answer-1')).not.toBeFocused();
  expect(f.errors).toEqual([]);
});

test('Keeper catalog loading, failure, cooldown and empty states keep the saved key locked and recover only on explicit refresh', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 900 });
  const f = await fixture(page, { configured: false, holdCatalog: true, catalogState: 'error' });
  await page.goto(`/?tab=tab-settings&settings=data-support&terrarium=${scope.id}`);
  await openKeeperSettings(page);
  await page.locator('#keeper-api-key').fill('synthetic-catalog-state-key');
  await page.locator('#keeper-key-consent').check();
  await page.locator('#keeper-save-key').click();
  await page.getByRole('dialog', { name: 'Confirm Google data use before saving a key', exact: true }).getByRole('button', { name: 'Save key', exact: true }).click();
  await expect(page.locator('#keeper-model option').first()).toHaveText('Loading compatible models…');
  await expect(page.locator('#keeper-model')).toBeDisabled();
  await expect(page.locator('#keeper-api-key')).toBeDisabled();
  await expect(page.locator('#keeper-key-entry')).toBeHidden();
  await expect(page.locator('#keeper-remove-key')).toBeVisible();
  const catalogUrl = new URL('/api/keeper-ai/models', page.url()).href;
  const failed = page.waitForResponse(response => response.url() === catalogUrl && response.request().method() === 'POST' && response.status() === 503);
  const failureConsole = page.waitForEvent('console', message => message.type() === 'error' && message.location().url === catalogUrl && /status of 503\b/.test(message.text()));
  f.releaseCatalog(); expect((await failed).status()).toBe(503); await failureConsole;
  await expect(page.locator('#keeper-model-error')).toContainText('key remains saved');
  await expect(page.locator('#keeper-model-status')).toBeHidden();
  await expect(page.locator('#keeper-settings-status')).toBeHidden();
  await expect(page.locator('#keeper-refresh-models')).toBeEnabled();
  await expect(page.locator('#keeper-model option').first()).toHaveText('Model candidates could not be loaded');
  expect(f.requests.filter(request => request.path.endsWith('/models') && request.method === 'POST')).toHaveLength(1);
  expect(f.requests.filter(request => request.path.endsWith('/key'))).toHaveLength(1);
  f.setCatalog('cooldown');
  const cooldown = page.waitForResponse(response => response.url() === catalogUrl && response.request().method() === 'POST' && response.status() === 429);
  const cooldownConsole = page.waitForEvent('console', message => message.type() === 'error' && message.location().url === catalogUrl && /status of 429\b/.test(message.text()));
  await page.locator('#keeper-refresh-models').click(); expect((await cooldown).status()).toBe(429); await cooldownConsole;
  await expect(page.locator('#keeper-model-error')).toContainText('Wait 30 seconds between AI requests');
  await expect(page.locator('#keeper-model-error')).not.toContainText('Google is limiting');
  expect(f.config.usage.calls).toBe(1);
  f.setCatalog('empty'); await page.locator('#keeper-refresh-models').click();
  await expect(page.locator('#keeper-model option').first()).toHaveText('No compatible models returned');
  await expect(page.locator('#keeper-model')).toBeDisabled();
  await expect(page.locator('#keeper-test-model')).toBeDisabled();
  await expect(page.locator('#keeper-enabled')).toBeDisabled();
  f.setCatalog('ready'); await page.locator('#keeper-refresh-models').click();
  await expect(page.locator('#keeper-model')).toBeEnabled();
  expect(f.config.usage.calls).toBe(3);
  expect(f.requests.filter(request => request.path.endsWith('/models'))).toHaveLength(4);
  expect(f.requests.filter(request => request.path.endsWith('/key'))).toHaveLength(1);
  expect(f.requests.some(request => request.path.endsWith('/test') || request.method === 'DELETE')).toBe(false);
  expect(f.config.enabled).toBe(false);
  expect(f.errors).toHaveLength(2); // Both deliberate failures remain recorded; neither is whitelisted.
  expect(f.errors[0]).toMatch(/status of 503\b/); expect(f.errors[1]).toMatch(/status of 429\b/);
  expect(f.rejectionAudit()).toBeUndefined();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

for (const [name, width, enlarged] of [['desktop', 1280, false], ['320px with 200% text', 320, true]]) {
test(`Keeper Owner setup: modal consent, exact model test, explicit enable, model change and request limit at ${name}`, async ({ page }, testInfo) => {
  await page.setViewportSize({ width, height: 900 });
  const f = await fixture(page, { configured: false });
  await page.goto(`/?tab=tab-settings&settings=data-support&terrarium=${scope.id}`);
  expect(f.requests.some(request => request.path.endsWith('/models'))).toBe(false);
  await openKeeperSettings(page);
  await expect(page.locator('#keeper-settings-controls')).toBeVisible();
  if (enlarged) await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  await expect(page.locator('#keeper-settings-status')).toBeHidden();
  await expect(page.locator('#keeper-enabled')).toBeDisabled();
  await expectNativeKeeperControl(page, '#keeper-enabled', { disabled: true, toggle: true });
  await confirmKeyWithKeyboard(page, f, width, testInfo);
  await expect(page.locator('#keeper-api-key')).toHaveValue('');
  await expect(page.locator('#keeper-key-state')).toContainText('A key is saved');
  await expect(page.locator('#keeper-key-entry')).toBeHidden();
  await expect(page.locator('#keeper-remove-key')).toBeVisible();
  await expect(page.locator('#keeper-data-use > summary')).toBeVisible();
  await expect(page.locator('#keeper-data-use')).not.toHaveJSProperty('open', true);
  await expect(page.locator('#keeper-key-state')).toBeFocused();
  expect(f.config.enabled).toBe(false);
  await expect(page.locator('#keeper-model option')).toHaveCount(3);
  expect(f.requests.filter(r => r.path.endsWith('/models'))).toHaveLength(1);
  for (const id of ['keeper-api-key', 'keeper-key-consent', 'keeper-save-key']) await expect(page.locator(`#${id}`)).toBeDisabled();
  for (const id of ['keeper-api-key', 'keeper-key-consent', 'keeper-save-key']) await expect(page.locator(`#${id}`)).toBeHidden();
  await page.evaluate(() => {
    document.getElementById('keeper-api-key').value = 'synthetic-replacement-must-not-save';
    document.getElementById('keeper-key-consent').checked = true;
    document.getElementById('keeper-key-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  await expect(page.locator('#keeper-api-key')).toHaveValue('');
  expect(f.requests.filter(request => request.path.endsWith('/key'))).toHaveLength(1);
  await page.locator('#keeper-settings-retry').click();
  await expect(page.locator('#keeper-key-error')).toBeHidden();
  await page.locator('#keeper-model').selectOption('gemini-example');
  await page.locator('#keeper-save-model').click();
  await expect(page.locator('#keeper-model-state')).toContainText('Not tested');
  await page.locator('#keeper-test-model').click();
  await expect(page.locator('#keeper-model-state')).toContainText('passed the synthetic test');
  await expect(page.locator('#toast-container .toast.success')).toContainText('Key and model test passed.');
  await expect(page.locator('#keeper-settings-usage')).toContainText('3 / 20 provider requests');
  await expect(page.locator('#keeper-enabled')).not.toBeChecked();
  await expectNativeKeeperControl(page, '#keeper-enabled', { toggle: true });
  await page.locator('#keeper-enabled').focus(); await page.keyboard.press('Space');
  await expect(page.locator('#keeper-enable-status')).toContainText('Keeper AI enabled');
  await expect(page.locator('#keeper-settings-status')).toBeHidden();
  await expect(page.locator('#keeper-enabled')).toBeChecked();
  await expectNativeKeeperControl(page, '#keeper-enabled', { checked: true, toggle: true, keyboard: true });
  await page.locator('#keeper-enabled').locator('..').screenshot({ path: testInfo.outputPath(`keeper-enable-control-${width}.png`), animations: 'disabled' });
  await page.locator('#keeper-ai-settings-section').screenshot({ path: testInfo.outputPath(`keeper-settings-${width}.png`), animations: 'disabled' });
  fs.copyFileSync(testInfo.outputPath(`keeper-settings-${width}.png`), testInfo.outputPath(`settings-configured-${width}.png`));
  await page.locator('#keeper-model').selectOption('gemini-other');
  await page.locator('#keeper-save-model').click();
  await expect(page.locator('#keeper-enabled')).not.toBeChecked();
  await expect(page.locator('#keeper-enabled')).toBeDisabled();
  await expectNativeKeeperControl(page, '#keeper-enabled', { disabled: true, toggle: true });
  await page.locator('#keeper-daily-limit').fill('25');
  await page.locator('#keeper-save-limit').click();
  await expect(page.locator('#keeper-limit-status')).toContainText('limit saved');
  await expect(page.locator('#keeper-enable-status')).toBeHidden();
  await expect(page.locator('#keeper-settings-status')).toBeHidden();
  expect(f.config.daily_limit).toBe(25);
  await page.locator('#keeper-remove-key').click();
  await page.getByRole('dialog', { name: 'Remove the Google key?', exact: true }).getByRole('button', { name: 'Remove key', exact: true }).click();
  await expect(page.locator('#keeper-api-key')).toBeEnabled();
  await expect(page.locator('#keeper-key-entry')).toBeVisible();
  await expect(page.locator('#keeper-remove-key')).toBeHidden();
  await expect(page.locator('#keeper-key-status')).toContainText('Key removed');
  await expect(page.locator('#keeper-api-key')).toHaveValue('');
  await expect(page.locator('#keeper-key-consent')).not.toBeChecked();
  await expect(page.locator('#keeper-model')).toBeDisabled();
  await expect(page.locator('#keeper-enabled')).toBeDisabled();
  expect(f.config).toMatchObject({ configured: false, model: null, validated: false, enabled: false });
  expect(f.requests.filter(request => request.path.endsWith('/models') && request.method === 'POST')).toHaveLength(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(f.requests.every(r => r.path.includes('/reviews/') || r.scope === null)).toBe(true);
  expect(f.errors).toEqual([]);
});
}
