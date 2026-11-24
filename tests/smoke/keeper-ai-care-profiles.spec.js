const fs = require('fs');
const path = require('path');
const { expect, test, getSmokeNotesDir } = require('./smoke-server-fixture');
const { seedTrendsWorkspace, createSmokePage } = require('./trends-loading-helpers');
const { contextEpoch, validateOccupancyAuthority } = require('../../lib/occupancy-authority');
const SANDBOX_SCRIPT_BLOCK = "Blocked script execution in 'about:srcdoc' because the document's frame is sandboxed and the 'allow-scripts' permission is not set.";
async function capturePreview(page, path) {
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path, fullPage: true, animations: 'disabled' });
}

async function waitForTransientFeedback(page) {
  // Production toasts remove themselves after 4s plus their 300ms exit animation.
  // Observe actual removal; never hide overlays, replace timers or assume a fixed sleep is enough.
  await expect(page.locator('#toast-container .toast')).toHaveCount(0, { timeout: 6000 });
}

async function expectUnobstructed(target) {
  await expect(target).toBeVisible();
  await expect.poll(() => target.evaluate(node => {
    const box = node.getBoundingClientRect();
    const visible = box.top >= 0 && box.left >= 0 && box.bottom <= innerHeight && box.right <= innerWidth;
    const clear = [0.25, 0.5, 0.75].every(y => [0.25, 0.5, 0.75].every(x => {
      const hit = document.elementFromPoint(box.left + box.width * x, box.top + box.height * y);
      return hit === node || node.contains(hit);
    }));
    return visible && clear;
  }), { message: 'The complete target must be in the viewport and free of header, navigation and toast overlays.' }).toBe(true);
}

async function readableViewport(page, target, path) {
  await waitForTransientFeedback(page);
  // Native scrollIntoView honours the app's measured sticky-chrome scroll padding.
  // Capture an intentional reading position, not Playwright's merely intersecting position.
  await target.evaluate(node => node.scrollIntoView({ block: 'start', inline: 'nearest', behavior: 'instant' }));
  await expectUnobstructed(target);
  await page.screenshot({ path, animations: 'disabled' });
}

async function expectNoHorizontalOverflow(page, region) {
  expect(await region.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}

function seedMissingCare() {
  seedTrendsWorkspace();
  const file = path.join(getSmokeNotesDir(), 'smoke-enclosure/enclosure_baseline.json');
  const baseline = JSON.parse(fs.readFileSync(file, 'utf8'));
  baseline.care_profiles = [];
  baseline.care_sheet = '';
  for (const resident of baseline.residents) resident.care_profile_id = '';
  baseline.resident = { ...baseline.residents.find(resident => resident.active !== false) };
  baseline.context_epoch = contextEpoch(baseline);
  expect(validateOccupancyAuthority(baseline).valid).toBe(true);
  fs.writeFileSync(file, JSON.stringify(baseline));
}

// Native module fixture on the provisioned app. Only these care-provider ports are mocked;
// manual fields, assignments and the existing Save flow use the real isolated app/server.
async function wireCare(page, provider) {
  await page.evaluate(async provider => {
    const careUrl = new URL('/app/features/residents/keeper-care.js', location.href).href;
    const profilesUrl = new URL('/app/features/residents/care-profiles.js', location.href).href;
    const care = await import(careUrl);
    const { stageKeeperCareDraft } = await import(profilesUrl);
    const response = await fetch('/api/baseline?terrarium=smoke-enclosure');
    const body = await response.json();
    let baseline = Object.hasOwn(body, 'outcome') ? body.data : body;
    const { appContext: ctx } = await import(new URL('/app/runtime-context.js', location.href).href);
    ctx.state.currentBaseline = baseline;
    let canUse = true;
    let epoch = 1;
    const calls = [];
    const mockStatus = () => ({ provider, configured: true, enabled: true, validated: true, model: 'synthetic-care-model', usage: { calls: calls.filter(call => call.action !== 'status').length * 2 }, daily_limit: 20,
      capabilities: { care: { ready: true, validation_state: 'validated', thinking_level: 'HIGH', contract_version: 'keeper-ai-care-v2' } } });
    const content = '# Synthetic native care draft 🦎\nExample only — not husbandry guidance.\nKeep conflicting evidence visible.\n';
    const result = (action, body) => {
      const sourceId = provider === 'openai' ? 'O1' : 'G1';
      const nativeContent = action === 'compare' ? '## Supported\nSynthetic saved statement and applicable source agree.\n\n## Conflicting\nNo comparable contradiction is established by this synthetic example.\n\n## Unresolved\nEvidence remains limited; omission is not conflict. No overall verdict.\n' : content;
      const citedPassage = action === 'compare' ? nativeContent.split('\n\n')[0] : nativeContent.split('\n')[0];
      const supports = [{ start_byte: 0, end_byte: new TextEncoder().encode(citedPassage).length, source_ids: [sourceId] }];
      const value = { action, disposition: action === 'draft' ? 'draft_ready' : 'review_only', species: body.species, profile_id: action === 'compare' ? body.profile_id : null,
      content: nativeContent, sources: [{ id: sourceId, title: 'Synthetic university source', uri: 'https://example.edu/care', verified_publisher: false }], supports,
      presentation: { provider: 'google', search_suggestions: '<style>.search-suggestions{font:14px/1.5 sans-serif;display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding:12px;border:1px solid #5f6368;border-radius:12px;background:#202124;color:#e8eaed}.search-suggestions a{display:inline-block;padding:8px 12px;border:1px solid #5f6368;border-radius:20px;color:#8ab4f8;text-decoration:none}</style><div class="search-suggestions"><span>Synthetic search suggestions</span><a href="https://www.google.com/search?q=synthetic+species" target="_blank">Synthetic search suggestion</a></div>' },
      provenance: { provider: 'Google', model: 'synthetic-care-model', model_version: 'synthetic-001', thinking_level: 'HIGH', generated_at: '2026-11-07T12:00:00Z', contract_version: 'keeper-ai-care-v2' },
      usage: { prompt_tokens: 10, tool_input_tokens: 2, output_tokens: 20, thinking_tokens: 30, total_tokens: 62 }, context: { fingerprint: 'synthetic-saved-context' } };
      if (provider === 'openai') {
        value.provenance.provider = 'OpenAI'; value.presentation = { provider: 'openai', citations: supports };
        value.usage.thinking_tokens = 10; value.usage.total_tokens = 32;
      }
      return value;
    };
    const ports = Object.freeze({
      api: Object.freeze({ status: async () => { calls.push({ action: 'status' }); return mockStatus(); },
        draft: async options => { calls.push({ action: 'draft', body: options.body }); return result('draft', options.body); },
        compare: async options => { calls.push({ action: 'compare', body: options.body }); return result('compare', options.body); },
        test: async () => { calls.push({ action: 'test' }); return mockStatus(); } }),
      getContext: () => ({ scopeId: 'smoke-enclosure', epoch, baseline, isOwner: true, canUseProvider: canUse, isDemo: false, settingsLoaded: true, settingsBusy: false }),
      getDraftFingerprint: () => JSON.stringify([...document.querySelectorAll('#baseline-form input, #baseline-form textarea, #baseline-form select')].map(node => [node.id, node.value, node.checked])),
      stageDraft: (value, captured) => stageKeeperCareDraft(ctx, value, captured),
      showConfirmDialog: options => window.showConfirmDialog(options)
    });
    care.invalidateKeeperCare(ctx);
    ctx.state.keeperCare.ports = ports;
    care.bindKeeperCare(ctx, ports);
    window.__keeperCareFixture = {
      calls, content,
      async reloadSaved() {
        care.invalidateKeeperCare(ctx);
        const response = await fetch('/api/baseline?terrarium=smoke-enclosure');
        const body = await response.json();
        baseline = Object.hasOwn(body, 'outcome') ? body.data : body;
        ctx.state.currentBaseline = baseline;
        epoch += 1;
        await care.enterKeeperCare(ctx);
      },
      off() { canUse = false; care.invalidateKeeperCare(ctx); }
    };
    await care.enterKeeperCare(ctx);
  }, provider);
}

for (const provider of ['google', 'openai']) {
for (const [name, viewport] of [['desktop', { width: 1440, height: 1000 }], ['mobile', { width: 320, height: 844 }], ['phone', { width: 390, height: 844 }], ['tablet', { width: 700, height: 900 }]]) {
  test(`${provider} native care research, saved-sheet comparison and manual Save on ${name}`, async ({}, info) => {
    seedMissingCare();
    const { page, cleanup, consoleErrors } = await createSmokePage(test, info, { viewport });
    const providerPosts = [];
    const popupNavigations = [];
    const externalUrl = 'https://www.google.com/search?q=synthetic+species';
    page.on('request', request => { if (/\/api\/keeper-ai\//.test(request.url()) && request.method() === 'POST') providerPosts.push(request.url()); });
    await page.route('**/api/sensors/scan*', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ channels: [] }) }));
    await page.route('**/api/experimental-features', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ features: { keeper_ai: true, blue_whale: false } }) }));
    // Context routing intercepts the popup's first navigation. No real Google request is made.
    await page.context().route(externalUrl, route => {
      popupNavigations.push(route.request().url());
      expect(route.request().method()).toBe('GET');
      return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Synthetic search destination</title></head><body><h1>Synthetic search destination</h1><script>document.documentElement.dataset.externalScript="ran"</script></body></html>' });
    });
    const dialog = page.getByRole('dialog');
    const calls = () => page.evaluate(() => window.__keeperCareFixture.calls.filter(call => call.action !== 'status'));
    try {
      await page.goto('/?terrarium=smoke-enclosure&tab=tab-settings&settings=residents-care', { waitUntil: 'networkidle' });
      const disclosure = page.locator('#care-sheet-title.settings-section-toggle, #care-sheet-title .settings-section-toggle').first();
      if (await disclosure.getAttribute('aria-expanded') === 'false') await disclosure.click();
      await wireCare(page, provider);
      const assignment = page.locator('#resident-roster [data-resident-field="care_profile_id"]').first();
      await expect(assignment).toHaveValue('');
      const research = page.getByRole('button', { name: 'Research care profile', exact: true });
      await research.click();
      await expect(dialog).toContainText('HIGH reasoning');
      await expect(dialog).toContainText('Up to 2 shared provider HTTP requests');
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
      expect(await calls()).toEqual([]);
      await research.click();
      await dialog.getByRole('button', { name: 'Send this request', exact: true }).click();
      const native = page.getByRole('region', { name: `${provider === 'google' ? 'Google' : 'OpenAI'} grounded text with inline citations, read only` });
      await expect(native).toContainText('Synthetic native care draft');
      expect(await native.locator('a').count()).toBeGreaterThan(0);
      if (provider === 'google') {
        await page.locator('iframe.keeper-care-suggestions').scrollIntoViewIfNeeded();
        await expect(page.frameLocator('iframe.keeper-care-suggestions').getByRole('link')).toBeVisible();
      } else {
        await expect(page.locator('iframe.keeper-care-suggestions')).toHaveCount(0);
      }
      await capturePreview(page, info.outputPath(`keeper-care-${provider}-${name}-research-full.png`));
      await page.locator('.keeper-care-sources summary').first().click();
      await expect(page.locator('.keeper-care-sources a').first()).toBeVisible();
      await capturePreview(page, info.outputPath(`keeper-care-${provider}-${name}-sources-full.png`));
      if (provider === 'google') {
      const suggestions = page.locator('iframe.keeper-care-suggestions');
      await expect(suggestions).toHaveAttribute('sandbox', 'allow-popups allow-popups-to-escape-sandbox');
      await expect(suggestions).toHaveAttribute('referrerpolicy', 'no-referrer');
      expect(await suggestions.getAttribute('srcdoc')).not.toContain('<script');
      const widget = page.frameLocator('iframe.keeper-care-suggestions');
      await expect(widget.locator('script')).toHaveCount(0);
      const popupPromise = page.waitForEvent('popup');
      await widget.getByRole('link', { name: 'Synthetic search suggestion', exact: true }).click();
      const popup = await popupPromise;
      try {
        popup.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()); });
        popup.on('pageerror', error => consoleErrors.push(error.message));
        await expect(popup).toHaveURL(externalUrl);
        await expect(popup.getByRole('heading', { name: 'Synthetic search destination' })).toBeVisible();
        // Escape applies only to the destination: its harmless script runs; the widget stays scriptless.
        await expect(popup.locator('html')).toHaveAttribute('data-external-script', 'ran');
        expect(await popup.evaluate(() => window.opener === null)).toBe(true);
        expect(await popup.evaluate(() => document.referrer)).toBe('');
        await popup.screenshot({ path: info.outputPath(`keeper-care-popup-${name}.png`), animations: 'disabled' });
      } finally { await popup.close(); await page.bringToFront(); }
      await expect(suggestions).toHaveAttribute('sandbox', 'allow-popups allow-popups-to-escape-sandbox');
      await expect(widget.locator('script')).toHaveCount(0);
      } else await expect(page.locator('iframe.keeper-care-suggestions')).toHaveCount(0);
      await native.click({ position: { x: 2, y: 2 } }); // Focus the reading-region padding, never an external citation link.
      await expect(page.getByRole('button', { name: 'Use Draft', exact: true })).toBeEnabled();
      await page.getByRole('button', { name: 'Use Draft', exact: true }).click();
      await expect(assignment).toHaveValue('');
      await expect(page.locator('.care-profile-card')).toHaveCount(1);
      const sheet = page.locator('[data-care-profile-field="care_sheet"]');
      await expect(sheet).toHaveValue(await page.evaluate(() => window.__keeperCareFixture.content.trim()));
      await expect(page.locator('[data-care-research-metadata]')).toHaveValue(/"content_sha256":"[a-f0-9]{64}"/);
      await capturePreview(page, info.outputPath(`keeper-care-${provider}-${name}-staged-full.png`));
      await assignment.selectOption({ index: 1 }); // Explicit human assignment, not Use Draft.
      let rejectSave = true;
      await page.route('**/api/baseline?*', route => {
        if (route.request().method() === 'POST' && rejectSave) { rejectSave = false; return route.fulfill({ status: 413, contentType: 'application/json', body: JSON.stringify({ error: 'The submitted settings exceed the supported request size.', code: 'BASELINE_TOO_LARGE' }) }); }
        return route.fallback();
      });
      const refusedSave = page.waitForResponse(response => new URL(response.url()).pathname === '/api/baseline' && response.request().method() === 'POST');
      await page.locator('#btn-save-baseline').click(); expect((await refusedSave).status()).toBe(413);
      await expect(page.locator('#btn-save-baseline')).toBeEnabled();
      await expect(sheet).toHaveValue(await page.evaluate(() => window.__keeperCareFixture.content.trim()));
      await expect(assignment).not.toHaveValue('');
      await expect(page.locator('[data-care-research-metadata]')).toHaveValue(/"content_sha256":"[a-f0-9]{64}"/);
      const refusedSaved = await page.evaluate(async () => {
        const response = await fetch('/api/baseline?terrarium=smoke-enclosure'); const body = await response.json();
        const saved = Object.hasOwn(body, 'outcome') ? body.data : body;
        return { profiles: saved.care_profiles.length, assignment: saved.residents.find(item => item.active !== false).care_profile_id };
      });
      expect(refusedSaved).toEqual({ profiles: 0, assignment: '' });
      await capturePreview(page, info.outputPath(`keeper-care-${provider}-${name}-413-preserved-full.png`));
      const saveResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/baseline' && response.request().method() === 'POST');
      await page.locator('#btn-save-baseline').click();
      expect((await saveResponse).ok()).toBe(true);
      await expect(page.locator('#btn-save-baseline')).toBeEnabled();
      await page.evaluate(() => window.__keeperCareFixture.reloadSaved());
      const savedSheet = await sheet.inputValue();
      await sheet.fill('Unsaved private manual edit');
      const compare = page.getByRole('button', { name: 'Compare saved sheet with sources', exact: true });
      await compare.click();
      await expect(page.locator('[data-keeper-care-profile]')).toContainText('Save relevant');
      expect((await calls()).filter(call => call.action === 'compare')).toHaveLength(0);
      await sheet.fill(savedSheet);
      await compare.click();
      await expect(dialog).toContainText('saved sheet');
      await expect(dialog).toContainText('Notes, photos and unrelated records are excluded');
      await dialog.getByRole('button', { name: 'Send this request', exact: true }).click();
      await expect(page.getByRole('region', { name: 'Saved care sheet findings' })).toBeVisible();
      await page.locator('[data-keeper-care-result] h4').scrollIntoViewIfNeeded();
      await page.screenshot({ path: info.outputPath(`keeper-care-${provider}-${name}-comparison-viewport.png`), animations: 'disabled' });
      await readableViewport(page, page.locator('[data-keeper-care-result] h4'), info.outputPath(`keeper-care-${provider}-${name}-comparison-viewport-clean.png`));
      await capturePreview(page, info.outputPath(`keeper-care-${provider}-${name}-comparison-full.png`));
      expect((await calls()).find(call => call.action === 'compare').body.expected_content_sha256).toMatch(/^[a-f0-9]{64}$/);
      await sheet.fill('Unsaved private manual edit');
      await expect(page.locator('.care-profile-provenance > details > summary')).toContainText('passage citations detached');
      await page.locator('.care-profile-provenance > details > summary').click();
      await page.locator('.care-profile-provenance').scrollIntoViewIfNeeded();
      await page.screenshot({ path: info.outputPath(`keeper-care-${provider}-${name}-edited-origin-viewport.png`), animations: 'disabled' });
      const originSummary = page.locator('.care-profile-provenance > details > summary');
      await readableViewport(page, originSummary, info.outputPath(`keeper-care-${provider}-${name}-edited-origin-viewport-clean.png`));
      await capturePreview(page, info.outputPath(`keeper-care-${provider}-${name}-edited-origin-full.png`));
      await expect(sheet).toHaveValue('Unsaved private manual edit');
      await expect(page.getByRole('button', { name: 'Use Draft', exact: true })).toHaveCount(0);
      await page.addStyleTag({ content: 'html { font-size: 200%; }' });
      await page.waitForFunction(() => getComputedStyle(document.documentElement).fontSize === '32px');
      const metrics = await page.locator('#settings-care-profiles-section').evaluate(region => ({
        overflow: region.scrollWidth > region.clientWidth,
        targets: [...region.querySelectorAll('.keeper-care-button, .keeper-care-sources summary')].map(node => node.getBoundingClientRect().height)
      }));
      expect(metrics.overflow).toBe(false);
      expect(metrics.targets.every(height => height >= 44)).toBe(true);
      await expectNoHorizontalOverflow(page, page.locator('#settings-care-profiles-section'));
      await page.locator('.care-profile-provenance > details > summary').scrollIntoViewIfNeeded();
      await page.screenshot({ path: info.outputPath(`keeper-care-${provider}-${name}-200-percent-viewport.png`), animations: 'disabled' });
      await readableViewport(page, originSummary, info.outputPath(`keeper-care-${provider}-${name}-200-percent-viewport-clean.png`));
      // Real keyboard input, separate from screenshot evidence: native disclosure toggling and
      // Tab access must keep each focus target unobstructed at enlarged text sizes.
      await originSummary.click();
      await expect(originSummary).toBeFocused();
      await expect(page.locator('.care-profile-provenance > details')).not.toHaveAttribute('open', '');
      await page.keyboard.press('Space');
      await expect(page.locator('.care-profile-provenance > details')).toHaveAttribute('open', '');
      await page.keyboard.press('Tab');
      const originDetails = page.locator('.care-profile-provenance details details > summary');
      await expect(originDetails).toBeFocused();
      await expectUnobstructed(originDetails);
      await page.keyboard.press('Tab');
      const originLink = page.locator('.care-profile-provenance a').first();
      await expect(originLink).toBeFocused();
      await expectUnobstructed(originLink);
      const comparisonText = page.locator('[data-keeper-care-result] .keeper-care-markdown');
      await comparisonText.focus();
      await page.keyboard.press('Tab');
      const comparisonCitation = comparisonText.locator('a').first();
      await expect(comparisonCitation).toBeFocused();
      await expectUnobstructed(comparisonCitation);
      await readableViewport(page, comparisonCitation, info.outputPath(`keeper-care-${provider}-${name}-comparison-200-percent-viewport-clean.png`));
      await capturePreview(page, info.outputPath(`keeper-care-${provider}-${name}-200-percent-full.png`));
      await page.evaluate(() => window.__keeperCareFixture.off());
      await expect(page.locator('[data-keeper-care-action], [data-keeper-care-result]')).toHaveCount(0);
      await expect(sheet).toHaveValue('Unsaved private manual edit');
      expect(await calls()).toHaveLength(2);
      expect(providerPosts).toEqual([]);
      expect(popupNavigations).toEqual(provider === 'google' ? [externalUrl] : []);
      // Both displayed results create a deliberately scriptless srcdoc frame. Keep the exact
      // browser security reports explicit; any other console/page error still fails this journey.
      const refusedResource = 'Failed to load resource: the server responded with a status of 413 (Payload Too Large)';
      expect(consoleErrors.filter(message => message === refusedResource)).toHaveLength(1);
      expect(consoleErrors.filter(message => message !== refusedResource).every(message => provider === 'google' && message === SANDBOX_SCRIPT_BLOCK)).toBe(true);
      const counters = await page.evaluate(() => ({ careOperations: window.__keeperCareFixture.calls.filter(call => call.action !== 'status').length,
        statusReads: window.__keeperCareFixture.calls.filter(call => call.action === 'status').length }));
      expect(counters).toEqual({ careOperations: 2, statusReads: 4 });
      await info.attach(`keeper-care-counters-${name}`, { body: JSON.stringify({ ...counters, actualProviderPosts: providerPosts.length,
        interceptedExternalNavigations: popupNavigations.length, exactSandboxScriptBlocks: consoleErrors.length }), contentType: 'application/json' });
    } finally { await cleanup(); }
  });
}
}

for (const [name, viewport] of [['desktop', { width: 1440, height: 1000 }], ['mobile', { width: 320, height: 844 }], ['phone', { width: 390, height: 844 }], ['tablet', { width: 700, height: 900 }]]) {
  test(`synthetic dual-provider setup and explicit active choice on ${name}`, async ({}, info) => {
    seedMissingCare();
    const { page, cleanup, consoleErrors } = await createSmokePage(test, info, { viewport });
    const connected = { google: true, openai: true };
    const record = provider => ({ configured: connected[provider], model: connected[provider] ? `synthetic-${provider}` : null, model_name: connected[provider] ? `Synthetic ${provider} model` : null, validated: connected[provider],
      validation_state: 'validated', capabilities: { care: { ready: false, validation_state: 'not_tested', thinking_level: 'HIGH', contract_version: 'keeper-ai-care-v2' } } });
    let active = 'google', enabled = true;
    const providerMutations = [];
    await page.route(url => url.pathname === '/api/auth/status', route => route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        enabled: true,
        authenticated: true,
        configured: true,
        role: 'owner',
        user: { id: 'synthetic-provider-preview', role: 'owner' }
      })
    }));
    await page.route('**/api/demo/status', route => route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ provisioned: false, expired: false, oversized: false })
    }));
    await page.route(url => url.pathname === '/api/auth/accounts', route => route.fulfill({
      json: { authority_revision: 1, accounts: [{ id: 'synthetic-provider-preview', username: 'preview-owner', role: 'owner', disabled: false, removed: false, revocation_pending: false }] }
    }));
    await page.route('**/api/sensors/scan*', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ channels: [] }) }));
    await page.route('**/api/backup/keys/status', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ enabled: false, state: 'disabled', modelId: null, revision: null, keys: [], exports: [], operations: [], recoveryRequired: false }) }));
    await page.route('**/api/backup/destinations', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ enabled: false, state: 'disabled', config_revision: null, destinations: [], attempts: [] }) }));
    await page.route('**/api/experimental-features', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ features: { keeper_ai: true, blue_whale: false } }) }));
    await page.route('**/api/keeper-ai/**', route => {
      const request = route.request(), url = new URL(request.url());
      const body = request.method() === 'GET' ? {} : request.postDataJSON() || {};
      if (request.method() !== 'GET') providerMutations.push({ path: url.pathname, body });
      if (url.pathname.endsWith('/settings') && body.provider && !body.model) { active = body.provider; enabled = false; }
      const selected = url.searchParams.get('provider') || body.provider || active;
      if (url.pathname.endsWith('/key') && request.method() === 'DELETE') { connected[selected] = false; if (selected === active) enabled = false; }
      const dto = url.pathname.endsWith('/models') ? { cached: true, models: [{ id: `synthetic-${selected}`, name: `Synthetic ${selected} model`, input_token_limit: 128000, output_token_limit: 8000 }] }
        : { ...record(active), provider: active, enabled, daily_limit: 20, usage: { calls: 4, prompt_tokens: 200, output_tokens: 80, thinking_tokens: 20 }, providers: { google: record('google'), openai: record('openai') } };
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(dto) });
    });
    try {
      await page.goto('/?terrarium=smoke-enclosure&tab=tab-settings&settings=data-support', { waitUntil: 'networkidle' });
      await expect(page.locator('#app-loading-splash')).toBeHidden();
      const heading = page.locator('#keeper-ai-settings-section .settings-section-toggle').first();
      if (await heading.getAttribute('aria-expanded') === 'false') await heading.click();
      await expect(page.locator('#keeper-provider')).toBeEnabled();
      await expect(page.locator('#keeper-provider-state')).toContainText('Google key: saved · OpenAI key: saved');
      await page.locator('#keeper-provider').selectOption('openai');
      await expect(page.locator('#keeper-model')).toHaveValue('synthetic-openai');
      expect(active).toBe('google'); expect(providerMutations).toEqual([]);
      await expect(page.locator('#keeper-enabled')).toBeDisabled();
      await page.locator('#keeper-activate-provider').click();
      await expect(page.locator('#keeper-provider-state')).toContainText('Active provider: OpenAI');
      await expect(page.locator('#keeper-enabled')).not.toBeChecked();
      expect(providerMutations).toEqual([{ path: '/api/keeper-ai/settings', body: { provider: 'openai' } }]);
      await page.locator('#keeper-data-use summary').click();
      await expect(page.locator('[data-provider-disclosure="openai"]')).toBeVisible();
      await capturePreview(page, info.outputPath(`keeper-provider-${name}-openai-full.png`));
      await readableViewport(page, page.locator('#keeper-provider-heading'), info.outputPath(`keeper-provider-${name}-openai-configured-viewport-clean.png`));
      await page.locator('#keeper-provider').selectOption('google');
      await expect(page.locator('#keeper-model')).toHaveValue('synthetic-google');
      await capturePreview(page, info.outputPath(`keeper-provider-${name}-google-configured-full.png`));
      await readableViewport(page, page.locator('#keeper-provider-heading'), info.outputPath(`keeper-provider-${name}-google-configured-viewport-clean.png`));
      for (const provider of ['google', 'openai']) {
        await page.locator('#keeper-provider').selectOption(provider);
        await page.locator('#keeper-remove-key').click();
        await page.getByRole('dialog').getByRole('button', { name: 'Remove key', exact: true }).click();
        await expect(page.locator('#keeper-key-entry')).toBeVisible();
        await expect(page.locator('#keeper-api-key')).toHaveValue('');
        await capturePreview(page, info.outputPath(`keeper-provider-${name}-${provider}-unconfigured-full.png`));
        await readableViewport(page, page.locator('#keeper-key-heading'), info.outputPath(`keeper-provider-${name}-${provider}-unconfigured-viewport-clean.png`));
      }
      await page.addStyleTag({ content: 'html { font-size: 200%; }' });
      await page.waitForFunction(() => getComputedStyle(document.documentElement).fontSize === '32px');
      expect(await page.locator('#keeper-ai-settings-section').evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
      await capturePreview(page, info.outputPath(`keeper-provider-${name}-200-percent-full.png`));
      await expectNoHorizontalOverflow(page, page.locator('#keeper-ai-settings-section'));
      await readableViewport(page, page.locator('#keeper-key-heading'), info.outputPath(`keeper-provider-${name}-200-percent-viewport-clean.png`));
      const providerSelect = page.locator('#keeper-provider');
      await providerSelect.focus();
      await expect(providerSelect).toBeFocused();
      await expectUnobstructed(providerSelect);
      // Select is a preview choice, not a credential mutation. Arrow keys select the other saved
      // record without promoting it; Tab must reach the explicit active-provider action.
      await page.keyboard.press('ArrowUp');
      await expect(providerSelect).toHaveValue('google');
      expect(active).toBe('openai');
      await page.keyboard.press('Tab');
      await expect(page.locator('#keeper-activate-provider')).toBeFocused();
      await expectUnobstructed(page.locator('#keeper-activate-provider'));
      await readableViewport(page, page.locator('#keeper-provider-heading'), info.outputPath(`keeper-provider-${name}-200-percent-choice-viewport-clean.png`));
      expect(consoleErrors).toEqual([]);
    } finally { await cleanup(); }
  });
}
