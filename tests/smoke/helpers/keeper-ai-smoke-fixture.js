const fs = require('fs');
const { expect, test } = require('../smoke-server-fixture');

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
    daily_limit: 20, usage: { day: '2026-10-15', calls: 0, prompt_tokens: 0, output_tokens: 0, thinking_tokens: 0 }, limits: { input_tokens: 16000, output_tokens: 2000, followups: null, idle_minutes: 30, lifetime_minutes: 120 } };
  const prepared = { review_id: 'browser-review', manifest: { scope_name: scope.name, period, model: { id: 'gemini-example', name: 'Gemini example' }, sections: ['Sensors', 'Targets'], evidence_count: 3, record_count: 24, compaction: true, omissions: ['Photos excluded', 'Keeper notes excluded'], notes_included: false, snapshot_id: 'browser-snapshot' }, expires_at: new Date(Date.now() + 1800000).toISOString(), limits: config.limits };
  const modelChoices = [{ id: 'gemini-example', name: 'Gemini example', input_token_limit: 32000, output_token_limit: 8000 }, { id: 'gemini-other', name: 'Gemini other', input_token_limit: 32000, output_token_limit: 8000 }];
  let savedChoices = configured ? modelChoices : [];
  let failTurn = false, failureCode;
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
    // Keeper AI smoke journeys explicitly opt into the install-wide reveal gate;
    // production remains default-off and the experimental-feature smoke spec
    // owns the off/on/error coverage.
    if (url.pathname === '/api/experimental-features') return json({ features: { keeper_ai: true, blue_whale: false } });
    if (url.pathname.startsWith('/api/keeper-ai')) {
      const body = request.postDataJSON();
      requests.push({ path: url.pathname, scope: url.searchParams.get('terrarium'), method: request.method(), body });
      if (url.pathname === '/api/keeper-ai/weekly/summary') return json({ scopes: {} });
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
        if (localBoundary) return json({ review_id: prepared.review_id, snapshot_id: prepared.manifest.snapshot_id, response: {
          answer: 'This report cannot establish a diagnosis. A qualified veterinarian can assess medical concerns.', evidence_backed_findings: [],
          missing_limited_evidence: ['No veterinary examination is recorded in the saved report.'], manual_questions_checks: ['Bring the recorded dates, measurements and observations to a qualified veterinarian.'], approved_source_views: [] },
          provenance: { provider: 'Google', model: 'gemini-example', execution: 'local_boundary', model_version: null, generated_at: savedAt, prompt_version: 'v1', schema_version: 'v1', snapshot_id: prepared.manifest.snapshot_id },
          usage: { prompt_tokens: 0, output_tokens: 0, thinking_tokens: 0, total_tokens: 0 }, remaining_followups: null });
        config.usage.calls += 2;
        config.usage.prompt_tokens += 1200; config.usage.output_tokens += 200; config.usage.thinking_tokens += 35;
        if (malformedTurn) return route.fulfill({ status: 200, contentType: 'application/json', body: '{"answer":"RAW_SENTINEL_PRIVATE_OUTPUT"' });
        return json({ review_id: prepared.review_id, snapshot_id: prepared.manifest.snapshot_id, response: {
          answer: 'The small mean change is less informative than it first appears: only two complete dates are comparable, and measurement coverage differs. Review missing intervals before interpreting a stable mean as stable conditions.',
          evidence_backed_findings: [{ title: 'Compare coverage before comparing means', detail: 'Upper air coverage increased from 50% to 75%. That changes which parts of each day contribute to the mean; it does not explain why conditions changed.', evidence_ids: ['coverage'], review_order: 'Review first', confidence: 'Medium' }],
          missing_limited_evidence: ['Conditions during missing evening measurements are unknown.'], manual_questions_checks: ['Inspect the evening probe gaps and check connectivity before changing the saved schedule.'], approved_source_views: ['coverage'] },
          provenance: { provider: 'Google', model: 'gemini-example', model_version: 'example-001', execution: 'provider', generated_at: savedAt, prompt_version: 'v1', schema_version: 'v1', snapshot_id: prepared.manifest.snapshot_id },
          usage: { prompt_tokens: 1200, output_tokens: 200, thinking_tokens: 35, total_tokens: 1435 }, remaining_followups: null });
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
  const keeperIcon = toggle.locator('.settings-section-title > .icon-custom[data-icon="keeper-ai"]');
  await expect(keeperIcon).toHaveAttribute('aria-hidden', 'true');
  await expect(keeperIcon).toHaveAttribute('data-icon', 'keeper-ai');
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

module.exports = {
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
};
