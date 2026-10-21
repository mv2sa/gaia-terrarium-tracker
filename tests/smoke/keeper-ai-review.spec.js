const fs = require('fs');
const { expect, test } = require('./smoke-server-fixture');

const expected422Console = (message, url, status = 422) => message.type() === 'error' && message.location().url === url
  && new RegExp(`^Failed to load resource: the server responded with a status of ${status}\\b`, 'i').test(message.text());

function consoleGuard(errors) {
  let expected, expectedStatus;
  return {
    arm(url, status = 422) {
      if (expected) throw new Error('Only one expected turn rejection may be armed per journey.');
      expected = { url, consoleCount: 0, responseStatuses: [] };
      expectedStatus = status;
    },
    capture(message) {
      if (message.type() !== 'error') return;
      if (expected && expected.consoleCount === 0 && expected422Console(message, expected.url, expectedStatus)) expected.consoleCount++;
      else errors.push(message.text());
    },
    response(response) {
      if (expected && response.url() === expected.url && response.request().method() === 'POST') expected.responseStatuses.push(response.status());
    },
    audit: () => expected
  };
}

const scope = { id: 'keeper-example', name: 'Example woodland', has_camera: false, has_sensors: false, theme: 'treebark' };
const keys = ['targets', 'schedules', 'residents', 'profiles', 'notes', 'weights', 'lengths', 'sensors', 'plants', 'cleanup_crew', 'substrate'];
const savedAt = '2026-10-15T12:00:00Z';
const period = { startDate: '2026-10-09', endDate: '2026-10-15', timezone: 'Etc/UTC', instantIso: savedAt, finalDatePartial: true };
const saved = { contract_version: 'keeper-report-latest-v1', scope: { id: scope.id, kind: 'enclosure' }, status: 'saved', saved_at: savedAt,
  report: { contract_version: 'keeper-report-v1', scope: { id: scope.id, name: scope.name, kind: 'enclosure' }, period, temperature_unit: 'c', markdown: '# Synthetic saved report\n\nUpper air coverage: 50% then 75%, two comparable dates.\n',
    sections: keys.map(key => ({ key, label: key.replace(/_/g, ' '), state: key === 'sensors' ? 'included' : 'empty', records: key === 'sensors' ? [{ probe: 'Upper air', comparable_complete_dates: 2, from_coverage_pct: 50, to_coverage_pct: 75, mean_change_c: 0.04 }] : [], reason: null, markdown: '' })) } };

async function fixture(page, { configured = true, localBoundary = false, holdTurn = false, holdPrepare = false, holdCatalog = false, holdCachedCatalog = false, catalogState = 'ready', testState = 'ready', holdTest = false, malformedTurn = false, authStatus = { enabled: true, authenticated: true, user: { id: 'owner-example', role: 'owner', username: 'owner-example', display_name: 'Synthetic Owner' } } } = {}) {
  const requests = [], errors = [];
  const config = { configured, enabled: configured, validated: configured, model: configured ? 'gemini-example' : null, model_name: configured ? 'Gemini example' : null,
    daily_limit: 20, usage: { day: '2026-10-15', calls: 0, prompt_tokens: 0, output_tokens: 0, thinking_tokens: 0 }, limits: { input_tokens: 16000, output_tokens: 2000, followups: 10, idle_minutes: 30, lifetime_minutes: 120 } };
  const prepared = { review_id: 'browser-review', manifest: { scope_name: scope.name, period, model: { id: 'gemini-example', name: 'Gemini example' }, sections: ['Sensors', 'Targets'], evidence_count: 3, record_count: 24, compaction: true, omissions: ['Photos excluded', 'Keeper notes excluded'], notes_included: false, snapshot_id: 'browser-snapshot' }, expires_at: new Date(Date.now() + 1800000).toISOString(), limits: config.limits };
  const modelChoices = [{ id: 'gemini-example', name: 'Gemini example', input_token_limit: 32000, output_token_limit: 8000 }, { id: 'gemini-other', name: 'Gemini other', input_token_limit: 32000, output_token_limit: 8000 }];
  let savedChoices = configured ? modelChoices : [];
  let turns = 0, failTurn = false, failureCode;
  let rejection;
  let releaseTurn;
  let turnGate = holdTurn ? new Promise(resolve => { releaseTurn = resolve; }) : null;
  let releasePrepare;
  const prepareGate = holdPrepare ? new Promise(resolve => { releasePrepare = resolve; }) : null;
  let releaseCatalog, catalogMode = catalogState;
  const catalogGate = holdCatalog ? new Promise(resolve => { releaseCatalog = resolve; }) : null;
  let releaseCachedCatalog;
  const cachedCatalogGate = holdCachedCatalog ? new Promise(resolve => { releaseCachedCatalog = resolve; }) : null;
  let releaseTest, testMode = testState;
  const testGate = holdTest ? new Promise(resolve => { releaseTest = resolve; }) : null;
  const guard = consoleGuard(errors);
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => guard.capture(message));
  page.on('response', response => guard.response(response));
  await page.route(/^https?:\/\/(?!(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)).+/, route => route.abort());
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  await page.route('**/api/**', async route => {
    const request = route.request(), url = new URL(request.url());
    const json = (data, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });
    if (url.pathname.startsWith('/api/keeper-ai')) {
      const body = request.postDataJSON();
      requests.push({ path: url.pathname, scope: url.searchParams.get('terrarium'), method: request.method(), body });
      if (url.pathname.endsWith('/settings') && request.method() === 'PUT') {
        if (body.model && config.model !== body.model) { config.enabled = false; config.validated = false; }
        Object.assign(config, body);
        if (body.model) config.model_name = body.model === 'gemini-other' ? 'Gemini other' : 'Gemini example';
      }
      if (url.pathname.endsWith('/key')) { config.configured = request.method() === 'PUT'; config.enabled = false; config.validated = false; config.model = null; config.model_name = null; savedChoices = []; }
      if (url.pathname.endsWith('/models')) {
        if (request.method() === 'GET') { if (cachedCatalogGate) await cachedCatalogGate; return json({ models: savedChoices, cached: true }); }
        if (catalogGate) await catalogGate;
        if (catalogMode === 'cooldown') return json({ code: 'COOLDOWN_ACTIVE', retry_after: 30 }, 429);
        config.usage.calls++;
        if (catalogMode === 'error') return json({ code: 'PROVIDER_ERROR' }, 503);
        savedChoices = catalogMode === 'empty' ? [] : modelChoices;
        return json({ models: savedChoices });
      }
      if (url.pathname.endsWith('/test')) {
        config.enabled = false;
        config.validated = false;
        if (testGate) await testGate;
        config.usage.calls += 2;
        if (testMode === 'rejected') return json({ code: 'INVALID_RESPONSE', rejection: { stage: 'quantity', reason: 'UNSUPPORTED_QUANTITY' }, message: 'RAW_SENTINEL_PRIVATE_RESPONSE' }, 422);
        config.validated = testMode === 'ready';
        if (Object.hasOwn(config, 'validation_state')) config.validation_state = config.validated ? 'validated' : 'not_tested';
        return json({ validated: config.validated });
      }
      if (url.pathname.endsWith('/prepare')) { if (prepareGate) await prepareGate; prepared.manifest.notes_included = body.include_notes; return json(prepared); }
      if (url.pathname.includes('/evidence/')) return json({ id: 'coverage', label: 'Upper air comparable-date coverage', value: { summary: '50% → 75%; 2 comparable dates', from: { coverage_pct: 50 }, to: { coverage_pct: 75 }, comparable_complete_dates: 2, windows: [{ start_at: period.startDate, end_at: period.endDate, status: 'partial' }], room_reference: { value: null, status: 'not_measured' } }, section: 'Sensors' });
      if (url.pathname.endsWith('/turn')) {
        if (request.method() !== 'POST' || url.pathname !== '/api/keeper-ai/reviews/browser-review/turn' || url.searchParams.get('terrarium') !== scope.id) return json({ code: 'CONTEXT_NOT_FOUND' }, 404);
        if (turnGate) await turnGate;
        if (failTurn) { failTurn = false; return json({ code: failureCode || (rejection ? 'INVALID_RESPONSE' : 'RESPONSE_REJECTED'), message: 'private raw text MUST NOT SHOW', rejection }, failureCode === 'DAILY_LIMIT' ? 429 : 422); }
        turns++;
        if (localBoundary) return json({ review_id: prepared.review_id, snapshot_id: prepared.manifest.snapshot_id, response: {
          answer: 'This report cannot establish a diagnosis. A qualified veterinarian can assess medical concerns.', evidence_backed_findings: [],
          missing_limited_evidence: ['No veterinary examination is recorded in the saved report.'], manual_questions_checks: ['Bring the recorded dates, measurements and observations to a qualified veterinarian.'], approved_source_views: [] },
          provenance: { provider: 'Google', model: 'gemini-example', execution: 'local_boundary', model_version: null, generated_at: savedAt, prompt_version: 'v1', schema_version: 'v1', snapshot_id: prepared.manifest.snapshot_id },
          usage: { prompt_tokens: 0, output_tokens: 0, thinking_tokens: 0, total_tokens: 0 }, remaining_followups: 11 - turns });
        config.usage.calls += 2;
        config.usage.prompt_tokens += 1200; config.usage.output_tokens += 200; config.usage.thinking_tokens += 35;
        if (malformedTurn) return route.fulfill({ status: 200, contentType: 'application/json', body: '{"answer":"RAW_SENTINEL_PRIVATE_OUTPUT"' });
        return json({ review_id: prepared.review_id, snapshot_id: prepared.manifest.snapshot_id, response: {
          answer: 'The small mean change is less informative than it first appears: only two complete dates are comparable, and measurement coverage differs. Review missing intervals before interpreting a stable mean as stable conditions.',
          evidence_backed_findings: [{ title: 'Compare coverage before comparing means', detail: 'Upper air coverage increased from 50% to 75%. That changes which parts of each day contribute to the mean; it does not explain why conditions changed.', evidence_ids: ['coverage'], review_order: 'Review first', confidence: 'Medium' }],
          missing_limited_evidence: ['Conditions during missing evening measurements are unknown.'], manual_questions_checks: ['Inspect the evening probe gaps and check connectivity before changing the saved schedule.'], approved_source_views: ['coverage'] },
          provenance: { provider: 'Google', model: 'gemini-example', model_version: 'example-001', execution: 'provider', generated_at: savedAt, prompt_version: 'v1', schema_version: 'v1', snapshot_id: prepared.manifest.snapshot_id },
          usage: { prompt_tokens: 1200, output_tokens: 200, thinking_tokens: 35, total_tokens: 1435 }, remaining_followups: 11 - turns });
      }
      return json(config);
    }
    if (url.pathname === '/api/auth/status') return json(authStatus);
    if (url.pathname === '/api/demo/status') return json({ provisioned: false, terrariumId: scope.id });
    if (url.pathname === '/api/terrariums') return json({ scope: 'real', default_terrarium: scope.id, terrariums: [scope] });
    if (url.pathname === '/api/config') return json({ temperatureUnit: 'c' });
    if (url.pathname === '/api/onboarding-checklist') return json({ summary: { status: 'complete' }, items: [] });
    if (url.pathname === '/api/reports/latest') return json(saved);
    if (url.pathname === '/api/overview') return json({ items: [], next_cursor: null });
    return json({});
  });
  return { requests, errors, config, holdNextTurn: () => { turnGate = new Promise(resolve => { releaseTurn = resolve; }); }, releaseTurn: () => releaseTurn?.(), releasePrepare: () => releasePrepare?.(), releaseCatalog: () => releaseCatalog?.(), releaseCachedCatalog: () => releaseCachedCatalog?.(), releaseTest: () => releaseTest?.(), setTest: value => { testMode = value; }, setCatalog: value => { catalogMode = value; }, rejectionAudit: guard.audit, rejectNext: (diagnostic, code) => {
    const url = new URL('/api/keeper-ai/reviews/browser-review/turn', page.url());
    url.searchParams.set('terrarium', scope.id);
    guard.arm(url.href, code === 'DAILY_LIMIT' ? 429 : 422);
    rejection = diagnostic;
    failureCode = code;
    failTurn = true;
    return url.href;
  } };
}

async function expectNativeKeeperControl(page, selector, { checked = false, disabled = false, toggle = false, keyboard = false } = {}) {
  const control = page.locator(selector);
  const geometry = await control.evaluate(input => {
    const box = input.getBoundingClientRect(), row = input.closest('.form-check'), label = row.querySelector('.keeper-check-label');
    const rowBox = row.getBoundingClientRect(), text = label.getBoundingClientRect(), style = getComputedStyle(input), state = row.querySelector('.switch-state')?.getBoundingClientRect();
    const rowStyle = getComputedStyle(row), gap = parseFloat(rowStyle.columnGap);
    const availableLabelWidth = row.clientWidth - parseFloat(rowStyle.paddingLeft) - parseFloat(rowStyle.paddingRight) - box.width - gap - (state ? state.width + gap : 0);
    return { width: box.width, height: box.height, rowHeight: rowBox.height, separated: text.left >= box.right + 8,
      contained: box.left >= rowBox.left && text.right <= rowBox.right + 1,
      labelWidth: text.width, availableLabelWidth, fullLabelWidth: text.width >= availableLabelWidth - 2,
      stateSeparated: !state || (state.left >= text.right + 8 && state.right <= rowBox.right + 1), opacity: Number(style.opacity),
      focused: input === document.activeElement, focusVisible: style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0,
      checked: input.checked, disabled: input.disabled, mark: Number(getComputedStyle(input, '::after').opacity) };
  });
  expect(geometry).toMatchObject({ width: toggle ? 38 : 18, height: toggle ? 21 : 18, checked, disabled, separated: true, contained: true, stateSeparated: true, fullLabelWidth: true });
  expect(geometry.rowHeight).toBeGreaterThanOrEqual(44);
  if (disabled) expect(geometry.opacity).toBeLessThanOrEqual(0.5);
  if (!toggle) {
    await expect.poll(() => control.evaluate(input => Number(getComputedStyle(input, '::after').opacity))).toBe(checked ? 1 : 0);
    geometry.mark = await control.evaluate(input => Number(getComputedStyle(input, '::after').opacity));
  }
  if (keyboard) expect(geometry).toMatchObject({ focused: true, focusVisible: true });
  const name = `keeper-control-${selector.slice(1)}-${checked ? 'checked' : 'unchecked'}-${disabled ? 'disabled' : 'enabled'}`;
  const proof = test.info().outputPath(`${name}.json`);
  fs.writeFileSync(proof, JSON.stringify({ selector, ...geometry }, null, 2));
  await test.info().attach(name, { path: proof, contentType: 'application/json' });
}

async function openKeeperSettings(page) {
  const section = page.locator('#keeper-ai-settings-section'), toggle = section.locator('.settings-section-toggle');
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await expect(page.locator('#tab-settings')).toHaveClass(/active/);
  await expect(section).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(section.locator('.settings-section-content')).toBeHidden();
  await toggle.focus(); await expect(toggle).toBeFocused(); await page.keyboard.press('Enter');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(toggle.locator('.settings-section-title > span')).toHaveAttribute('aria-hidden', 'true');
  await expect(toggle.locator('.settings-section-title > span')).toHaveAttribute('data-icon', 'keeper-ai');
}

async function expectKeeperOutcomeInViewport(page, selector) {
  const outcome = page.locator(`${selector} [data-keeper-outcome]`);
  await expect(outcome).toBeVisible();
  await expect.poll(() => outcome.evaluate(el => {
    const rect = el.getBoundingClientRect();
    const overlays = [...document.querySelectorAll('.app-header, .control-panel, #demo-mode-ribbon')]
      .filter(item => ['sticky', 'fixed'].includes(getComputedStyle(item).position))
      .map(item => item.getBoundingClientRect()).filter(box => box.bottom > 0 && box.top < innerHeight && box.left < rect.right && box.right > rect.left);
    const shellBottom = Math.max(0, ...overlays.map(box => box.bottom));
    const toasts = document.querySelector('.toast-container');
    const toastBox = toasts?.childElementCount ? toasts.getBoundingClientRect() : null;
    const toastTop = toastBox && toastBox.left < rect.right && toastBox.right > rect.left ? toastBox.top : innerHeight;
    const hit = y => el.closest('.keeper-notice, .keeper-error').contains(document.elementFromPoint((rect.left + rect.right) / 2, y));
    return { belowShell: rect.top >= shellBottom, withinViewport: rect.left >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight,
      aboveToasts: rect.bottom <= toastTop, unobscured: hit(rect.top + 1) && hit(rect.bottom - 1) };
  })).toEqual({ belowShell: true, withinViewport: true, aboveToasts: true, unobscured: true });
}

async function expectReviewFeedbackInViewport(page, selector) {
  await expect.poll(() => page.locator(selector).evaluate(el => {
    const box = el.getBoundingClientRect();
    const shell = [...document.querySelectorAll('.app-header, .control-panel, #demo-mode-ribbon')]
      .filter(item => ['fixed', 'sticky'].includes(getComputedStyle(item).position))
      .map(item => item.getBoundingClientRect()).filter(rect => rect.bottom > 0 && rect.top < innerHeight && rect.left < box.right && rect.right > box.left);
    return box.height > 0 && box.top >= Math.max(0, ...shell.map(rect => rect.bottom))
      && box.bottom <= innerHeight && box.left >= 0 && box.right <= innerWidth;
  })).toBe(true);
}

async function confirmKeyWithKeyboard(page, f, width, testInfo) {
  await page.locator('#keeper-api-key').fill('synthetic-browser-test-key-not-live');
  await page.locator('#keeper-save-key').click();
  await expect(page.locator('#keeper-key-consent')).toHaveAttribute('aria-invalid', 'true');
  await expectNativeKeeperControl(page, '#keeper-key-consent');
  await page.locator('#keeper-key-consent').locator('..').evaluate(row => row.scrollIntoView({ block: 'end', behavior: 'instant' }));
  await page.locator('#keeper-key-consent').locator('..').screenshot({ path: testInfo.outputPath(`keeper-consent-validation-${width}.png`), animations: 'disabled' });
  await page.locator('#keeper-key-consent').focus(); await page.keyboard.press('Space');
  await expectNativeKeeperControl(page, '#keeper-key-consent', { checked: true, keyboard: true });
  await page.locator('#keeper-save-key').click();
  const modal = page.getByRole('dialog', { name: 'Confirm Google data use before saving a key', exact: true });
  const review = modal.getByRole('region', { name: 'Google data use and key storage' });
  await expect(modal).toBeVisible();
  await expect(modal).not.toContainText('synthetic-browser-test-key-not-live');
  await expect(modal).toContainText('Paid services and retention');
  await expect(modal.getByRole('link', { name: 'Gemini API terms' })).toHaveAttribute('href', 'https://ai.google.dev/gemini-api/terms');
  expect(f.requests.some(request => request.path.endsWith('/key') || request.path.endsWith('/models'))).toBe(false);
  await expect(review).toBeFocused();
  await modal.getByRole('button', { name: 'Save key', exact: true }).focus(); await page.keyboard.press('Tab');
  await expect(review).toBeFocused(); await page.keyboard.press('Shift+Tab');
  await expect(modal.getByRole('button', { name: 'Save key', exact: true })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(modal).toBeHidden();
  await expect(page.locator('#keeper-save-key')).toBeFocused();
  await expect(page.locator('#keeper-api-key')).toHaveValue('synthetic-browser-test-key-not-live');
  expect(f.requests.some(request => request.path.endsWith('/key') || request.path.endsWith('/models'))).toBe(false);
  await page.locator('#keeper-save-key').click();
  await expect(modal).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(await modal.evaluate(root => { const box = root.getBoundingClientRect(); return box.left >= 0 && box.top >= 0 && box.right <= innerWidth && box.bottom <= innerHeight; })).toBe(true);
  expect(await review.evaluate(root => root.scrollHeight > root.clientHeight)).toBe(true);
  await modal.screenshot({ path: testInfo.outputPath(`keeper-key-consent-${width}.png`), animations: 'disabled' });
  await modal.getByRole('button', { name: 'Save key', exact: true }).click();
}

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
    await expect(page.locator('#restore-mode')).toBeVisible();
    await expect(page.locator('#keeper-settings-controls')).toBeHidden();
    await openKeeperSettings(page);
    await expect(page.locator('#keeper-settings-status')).toContainText('requires a signed-in Owner');
    await page.locator('#keeper-settings-retry').click();
    expect(f.requests).toEqual([]);
    expect(f.errors).toEqual([]);
  });
}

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
  for (const text of ['Handled locally', 'No Google request', 'Report findings', 'Missing or limited evidence', 'Questions and manual checks', 'Approved source views']) await expect(transcript).toContainText(text);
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
  await expect(page.locator('#keeper-enable-status')).toContainText('Keeper AI enabled');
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
  fs.mkdirSync('/tmp/opencode/keeper-settings-feedback', { recursive: true });
  fs.copyFileSync(testInfo.outputPath(`keeper-settings-${width}.png`), `/tmp/opencode/keeper-settings-feedback/settings-configured-${width}.png`);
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
  await page.getByRole('dialog', { name: 'Remove the Keeper AI key?', exact: true }).getByRole('button', { name: 'Remove key', exact: true }).click();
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

for (const [name, width, enlarged] of [['desktop', 1280, false], ['320px with 200% text', 320, true]]) {
  test(`Keeper Settings action-local test rejection, stable focus and independent limit feedback at ${name}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    const f = await fixture(page, { testState: 'rejected', holdTest: true });
    await page.goto(`/?tab=tab-settings&settings=data-support&terrarium=${scope.id}`);
    await openKeeperSettings(page);
    const normalRootFont = await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize));
    if (enlarged) await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    expect(await page.evaluate(() => ({ width: innerWidth, rootFont: parseFloat(getComputedStyle(document.documentElement).fontSize) })))
      .toEqual({ width, rootFont: normalRootFont * (enlarged ? 2 : 1) });
    await expect(page.locator('#keeper-key-entry')).toBeHidden();
    await expect(page.locator('#keeper-remove-key')).toBeVisible();
    await page.locator('#keeper-data-use > summary').click();
    await expect(page.locator('#keeper-data-use')).toContainText('human reviewers');
    await expect(page.locator('#keeper-data-use a').first()).toBeVisible();
    await page.locator('#keeper-data-use > summary').click();
    await page.locator('#keeper-refresh-models').click();
    await expect(page.locator('#keeper-model-status')).toContainText('Model candidates loaded');
    await page.locator('#keeper-model').selectOption('gemini-other');
    await page.locator('#keeper-save-model').click();
    await expect(page.locator('#keeper-model-status')).toContainText('Model saved');
    const button = page.locator('#keeper-test-model');
    await button.scrollIntoViewIfNeeded();
    await button.focus();
    // Model the real narrow-screen case: the keeper reaches Test near the bottom of the viewport.
    await button.evaluate(el => {
      scrollBy({ top: el.getBoundingClientRect().bottom - (innerHeight - 24), behavior: 'instant' });
      el.focus({ preventScroll: true });
    });
    const actionStartedAt = await page.evaluate(() => scrollY);
    await page.keyboard.press('Enter');
    await expect(page.locator('#keeper-model-status')).toContainText('Testing the saved key');
    await expect(page.locator('#keeper-model-error')).toBeHidden();
    await expect(page.locator('#keeper-settings-status')).toBeHidden();
    await expect(button).toBeDisabled();
    const testUrl = new URL('/api/keeper-ai/test', page.url()).href;
    const rejected = page.waitForResponse(response => response.url() === testUrl && response.status() === 422);
    const rejectionConsole = page.waitForEvent('console', message => expected422Console(message, testUrl));
    f.releaseTest();
    expect((await rejected).status()).toBe(422); await rejectionConsole;
    await expect(page.locator('#keeper-model-error')).toContainText('synthetic response failed validation');
    await expect(page.locator('#keeper-model-error')).toContainText('does not mean the saved key is invalid');
    await expect(page.locator('#keeper-model-error')).toContainText('Reference: quantity/UNSUPPORTED_QUANTITY');
    await expect(page.locator('#keeper-model-error')).not.toContainText('AI is off');
    await expect(page.locator('#keeper-model-error')).not.toContainText('remains off');
    await expect(page.locator('#keeper-model-status')).toBeHidden();
    await expect(page.locator('#keeper-settings-error')).toBeHidden();
    await expect(page.locator('#keeper-ai-settings-section')).not.toContainText('RAW_SENTINEL');
    await expect(button).toBeFocused();
    await expectKeeperOutcomeInViewport(page, '#keeper-model-error');
    await expect(page.locator('#keeper-model-error [data-keeper-outcome]')).toHaveText('Response validation failed.');
    await expect(page.locator('#keeper-model-error details')).not.toHaveJSProperty('open', true);
    await expect(page.locator('#keeper-enabled')).not.toBeChecked();
    await expect(page.locator('#keeper-enabled')).toBeDisabled();
    await expect(page.locator('#toast-container .toast.success')).toHaveCount(0);
    expect(f.requests.filter(request => request.path.endsWith('/test'))).toHaveLength(1);
    fs.mkdirSync('/tmp/opencode/keeper-settings-feedback', { recursive: true });
    await page.screenshot({ path: `/tmp/opencode/keeper-settings-feedback/test-rejection-viewport-${width}.png`, animations: 'disabled' });
    fs.writeFileSync(`/tmp/opencode/keeper-settings-feedback/test-rejection-layout-${width}.json`, JSON.stringify(await page.evaluate(() => ({ width: innerWidth, height: innerHeight,
      rootFontSize: getComputedStyle(document.documentElement).fontSize, focus: document.activeElement.id,
      outcome: document.querySelector('#keeper-model-error [data-keeper-outcome]').getBoundingClientRect().toJSON(),
      header: document.querySelector('.app-header').getBoundingClientRect().toJSON() })), null, 2));
    fs.writeFileSync(`/tmp/opencode/keeper-settings-feedback/test-rejection-reveal-${width}.json`, JSON.stringify({ actionStartedAt, completedAt: await page.evaluate(() => scrollY) }, null, 2));
    const modelStep = page.locator('[aria-labelledby="keeper-model-heading"]');
    await modelStep.screenshot({ path: testInfo.outputPath(`keeper-test-rejection-${width}.png`), animations: 'disabled' });
    fs.copyFileSync(testInfo.outputPath(`keeper-test-rejection-${width}.png`), `/tmp/opencode/keeper-settings-feedback/test-rejection-${width}.png`);
    const details = page.locator('#keeper-model-error details');
    await details.locator('summary').focus(); await page.keyboard.press('Enter');
    await expect(details).toHaveJSProperty('open', true);
    await expect(details.locator('p')).toContainText('Reference: quantity/UNSUPPORTED_QUANTITY');
    await expect(details.locator('p')).toContainText('does not mean the saved key is invalid');
    await page.keyboard.press('Enter');
    await expect(details).toHaveJSProperty('open', false);
    await page.locator('#keeper-daily-limit').fill('25');
    await page.locator('#keeper-save-limit').click();
    await expect(page.locator('#keeper-limit-status')).toHaveText('Daily provider request limit saved.');
    await expect(page.locator('#keeper-model-error')).toBeVisible();
    await expect(page.locator('#keeper-enable-status')).toBeHidden();
    await expect(page.locator('#keeper-settings-status')).toBeHidden();
    const limitStep = page.locator('[aria-labelledby="keeper-enable-heading"]');
    await limitStep.screenshot({ path: `/tmp/opencode/keeper-settings-feedback/limit-feedback-${width}.png`, animations: 'disabled' });
    f.setTest('ready');
    await button.click();
    await expect(page.locator('#keeper-model-status')).toHaveText('Test passed. Enable AI when ready.');
    await expect(button).toBeFocused();
    await expectKeeperOutcomeInViewport(page, '#keeper-model-status');
    await expect(page.locator('#keeper-model-error')).toBeHidden();
    await expect(page.locator('#keeper-limit-status')).toHaveText('Daily provider request limit saved.');
    await expect(page.locator('#toast-container .toast.success')).toContainText('Key and model test passed.');
    await expect(page.locator('#keeper-enabled')).not.toBeChecked();
    await page.screenshot({ path: `/tmp/opencode/keeper-settings-feedback/test-success-viewport-${width}.png`, animations: 'disabled' });
    expect(f.errors).toHaveLength(1); // The deliberate setup rejection is recorded, not whitelisted.
    expect(f.errors[0]).toMatch(/status of 422\b/);
    expect(f.rejectionAudit()).toBeUndefined();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}

for (const movement of ['scroll', 'focus']) {
  test(`Keeper Settings does not pull the user back to a completed test after ${movement} moves away`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 900 });
    const f = await fixture(page, { holdTest: true });
    await page.goto(`/?tab=tab-settings&settings=data-support&terrarium=${scope.id}`);
    await openKeeperSettings(page);
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    expect(await page.evaluate(() => ({ width: innerWidth, font: getComputedStyle(document.documentElement).fontSize }))).toEqual({ width: 320, font: '32px' });
    await page.locator('#keeper-refresh-models').click();
    await page.locator('#keeper-model').selectOption('gemini-other');
    await page.locator('#keeper-save-model').click();
    const button = page.locator('#keeper-test-model');
    await expect(button).toBeEnabled();
    await button.click();
    await expect(page.locator('#keeper-model-status')).toContainText('Testing the saved key');
    const outside = page.locator('#gaia-overview-link');
    if (movement === 'focus') await outside.focus();
    await page.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }));
    f.releaseTest();
    await expect(page.locator('#keeper-model-status')).toHaveText('Test passed. Enable AI when ready.');
    await expect(button).toBeEnabled();
    if (movement === 'focus') await expect(outside).toBeFocused();
    expect(await page.evaluate(() => scrollY)).toBe(0);
    expect(f.requests.filter(request => request.path.endsWith('/test'))).toHaveLength(1);
    expect(f.errors).toEqual([]);
  });
}
