const fs = require('node:fs');
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const { expectVisualComparison } = require('../visual-comparison-helper');

const publicRoot = path.join(__dirname, '../../public');
const publicModuleUrl = modulePath => `/${path.relative(publicRoot, modulePath).split(path.sep).join('/')}`;
const settingsModuleUrl = publicModuleUrl(require.resolve('../../public/app/features/settings/state.js'));
const keeperSetupUrl = publicModuleUrl(require.resolve('../../public/app/features/keeper-ai/setup.js'));
const componentsUrl = publicModuleUrl(require.resolve('../../public/components.js'));
const keeperSource = fs.readFileSync(path.join(publicRoot, 'html/10-tab-settings-system-engine-oracle.html'), 'utf8');
const supportSource = fs.readFileSync(path.join(publicRoot, 'html/14-tab-settings-data-protection-support-manage.html'), 'utf8');

async function openAccordions(page, width) {
  await page.setViewportSize({ width, height: 900 });
  await page.route(/^https?:\/\/(?!127\.0\.0\.1(?::|\/))/i, route => route.abort());
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ body: '', contentType: 'text/css' }));
  // Use the served stylesheet and real Settings initializer without widening the style-guide auth bypass.
  await page.route('**/app/**/*.js', route => route.fulfill({ contentType: 'text/javascript', body: fs.readFileSync(path.join(publicRoot, new URL(route.request().url()).pathname)) }));
  await page.route('**/components.js', route => route.fulfill({ contentType: 'text/javascript', body: fs.readFileSync(path.join(publicRoot, 'components.js')) }));
  await page.goto('/style-guide', { waitUntil: 'networkidle' });
  await page.evaluate(async ({ keeperSource, supportSource, settingsModuleUrl }) => {
    const source = new DOMParser().parseFromString(supportSource, 'text/html');
    const container = document.createElement('main');
    container.className = 'settings-container';
    container.id = 'keeper-accordion-comparison';
    container.append(source.getElementById('support-diagnostics-section'), source.getElementById('account-management-section'));
    container.insertAdjacentHTML('beforeend', keeperSource);
    document.body.replaceChildren(container);
    // This is a static positive fixture, not the full app gate. Declare only the inserted Keeper
    // surface visible so the accordion geometry compares its real experimental heading/badge.
    document.getElementById('keeper-ai-settings-section').hidden = false;
    const { setupSettingsCollapsibles } = await import(settingsModuleUrl);
    setupSettingsCollapsibles();
    document.getElementById('keeper-settings-controls').hidden = false;
    await document.fonts.load('16px Phosphor');
    await document.fonts.ready;
  }, { keeperSource, supportSource, settingsModuleUrl });
  await page.addStyleTag({ content: '*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; }' });
}

async function loadSyntheticKeeperSettings(page) {
  await page.evaluate(async ({ keeperSetupUrl, componentsUrl }) => {
    const { bindKeeperSettings, loadKeeperSettings } = await import(keeperSetupUrl);
    const { showConfirmDialog } = await import(componentsUrl);
    const google = { configured: false, model: null, validated: false };
    const azure = { configured: true, model: 'gpt-5.4-mini', validated: true,
      connection: { resource: 'gaia-lab', deployment: 'gpt-5.4-mini' }, capabilities: { care: { validation_state: 'unsupported', ready: false } }, limits: { request_bytes: 65536 } };
    const dto = { ...google, provider: 'google', enabled: false, daily_limit: 20, usage: { calls: 0 }, providers: { google, azure_foundry: azure } };
    const models = () => ({ models: [{ id: azure.connection.deployment, name: 'GPT-5.4 Mini', input_token_limit: 272000, output_token_limit: 128000 }] });
    const ctx = { state: { experimentalFeatures: { features: { keeper_ai: true } } }, deps: { document } };
    bindKeeperSettings(ctx, { isOwner: () => true, isAuthenticated: () => true, isDemo: () => false, getContextKey: () => 'synthetic',
      configurationChanged: () => {}, showConfirmDialog, showToast: () => {}, api: {
        settings: async () => structuredClone(dto), cachedModels: async () => ({ ...models(), cached: true }), models: async () => models(),
        saveKey: async draft => {
          if (draft.provider !== 'azure_foundry' || draft.key !== 'synthetic-key' || draft.consent !== true) throw new Error('Invalid synthetic connection request');
          azure.connection = { resource: draft.resource, deployment: draft.deployment }; azure.model = null; azure.validated = false;
        }, removeKey: () => {}, updateSettings: () => {}, test: () => {}, testCare: () => {}
      } });
    await loadKeeperSettings(ctx);
  }, { keeperSetupUrl, componentsUrl });
}

async function captureAzureConnection(keeper, info, width) {
  const keySection = keeper.getByRole('region', { name: '1. Connect a key' });
  await keeper.getByLabel('Provider to configure').selectOption('azure_foundry');
  await expect(keeper.locator('#keeper-provider-state')).toHaveText('Active provider: Google.');
  await expect(keeper.locator('#keeper-care-test-state')).toHaveText('AI Care research and comparison aren’t available with this provider. Manual care is still available.');
  await expect(keeper.getByRole('button', { name: 'Test native-search care research' })).toBeHidden();
  await expect(keySection.locator('#keeper-azure-saved-deployment')).toHaveText('gpt-5.4-mini');
  await keySection.screenshot({ path: info.outputPath(`keeper-azure-saved-${width}.png`), animations: 'disabled' });
  await keySection.getByRole('button', { name: 'Change connection' }).click();
  const resource = keySection.getByLabel('Azure resource name'), deployment = keySection.getByLabel('Azure deployment name');
  const key = keySection.getByLabel('New Azure AI Foundry API key'), save = keySection.getByRole('button', { name: 'Save connection Experimental' });
  await expect(resource).toBeFocused();
  await expect(resource).toHaveValue('gaia-lab');
  await expect(deployment).toHaveValue('gpt-5.4-mini');
  await expect(key).toBeEmpty();
  await keySection.screenshot({ path: info.outputPath(`keeper-azure-edit-${width}.png`), animations: 'disabled' });
  await resource.fill('https://gaia-lab.openai.azure.com');
  await save.click();
  await expect(resource).toBeFocused();
  await expect(resource).toHaveAttribute('aria-invalid', 'true');
  await expect(key).toHaveAttribute('aria-invalid', 'true');
  await resource.fill('gaia-lab');
  await deployment.fill('.reports-next');
  await save.click();
  await expect(deployment).toBeFocused();
  await expect(deployment).toHaveAttribute('aria-invalid', 'true');
  await keySection.getByRole('button', { name: 'Cancel change' }).click();
  await expect(keySection.getByRole('button', { name: 'Change connection' })).toBeFocused();
  await expect(keySection.locator('#keeper-azure-saved-deployment')).toHaveText('gpt-5.4-mini');
  await keySection.getByRole('button', { name: 'Change connection' }).click();
  await deployment.fill('reports.v2');
  await key.fill('synthetic-key');
  await keySection.getByRole('checkbox').check();
  await save.click();
  const dialog = keeper.page().getByRole('dialog', { name: 'Confirm Azure AI Foundry data use before saving a key' });
  await expect(dialog).toBeVisible();
  await expect(dialog).not.toContainText('synthetic-key');
  await dialog.screenshot({ path: info.outputPath(`keeper-azure-consent-${width}.png`), animations: 'disabled' });
  await dialog.getByRole('button', { name: 'Save key', exact: true }).click();
  await expect(keySection.locator('#keeper-azure-saved-deployment')).toHaveText('reports.v2');
  await expect(keeper.locator('#keeper-model option').last()).toHaveAttribute('value', 'reports.v2');
  await expect(keySection.getByRole('button', { name: 'Remove saved key' })).toBeEnabled();
  await expect(keeper.locator('#keeper-provider-state')).toHaveText('Active provider: Google.');
}

async function geometry(locator) {
  return locator.evaluate(section => {
    const box = element => {
      const rect = element.getBoundingClientRect(), root = section.getBoundingClientRect();
      return { x: rect.x - root.x, y: rect.y - root.y, width: rect.width, height: rect.height };
    };
    const toggle = section.querySelector('.settings-section-toggle');
    const title = toggle.querySelector('.settings-section-title');
    const marker = title.querySelector('.experimental-badge');
    const text = [...title.childNodes].find(node => node.nodeType === Node.TEXT_NODE && node.textContent.trim());
    const range = document.createRange();
    range.selectNode(text);
    const root = section.getBoundingClientRect();
    return { card: box(section), toggle: box(toggle), title: box(title), caret: box(toggle.lastElementChild),
      labelLines: [...range.getClientRects()].map(rect => ({ x: rect.x - root.x, right: rect.right - root.x })),
      marker: marker ? { ...box(marker), fontSize: parseFloat(getComputedStyle(marker).fontSize) } : null };
  });
}

for (const width of [320, 390, 1280]) {
  test(`Keeper collapsed Settings card matches peers and includes its padding at ${width}px`, async ({ page }, info) => {
    await openAccordions(page, width);
    const keeper = page.locator('#keeper-ai-settings-section');
    const toggle = keeper.getByRole('button', { name: 'Keeper AI Settings Experimental', exact: true });
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(keeper.locator('.settings-section-content')).toBeHidden();
    const actual = await geometry(keeper);
    for (const id of ['support-diagnostics-section', 'account-management-section']) {
      const peer = await geometry(page.locator(`#${id}`));
      expect(actual.card.height).toBe(peer.card.height);
      expect(actual.title.x).toBe(peer.title.x);
      expect(actual.title.y).toBe(peer.title.y);
      expect(actual.caret).toEqual(peer.caret);
    }
    expect(actual.card.height).toBe(68);
    expect(actual.labelLines).toHaveLength(1);
    expect(actual.marker.fontSize).toBeGreaterThanOrEqual(11.5);
    expect(actual.marker.height).toBeLessThanOrEqual(actual.title.height);
    expect(actual.marker.x).toBeGreaterThanOrEqual(actual.labelLines[0].right);
    expect(actual.caret.x - actual.marker.x - actual.marker.width).toBeGreaterThanOrEqual(8);
    expect(await keeper.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    // Test the actual clickable region, not merely a CSS minimum or a larger noninteractive card.
    const center = await toggle.boundingBox();
    expect(center.width).toBeGreaterThanOrEqual(44);
    // The 68px card excludes only its two 1px borders from the hit area.
    expect(await toggle.evaluate(element => getComputedStyle(element, '::after').height)).toBe('66px');
    for (const offset of [-31, -21.5, 21.5, 31]) {
      await page.mouse.click(center.x + center.width / 2, center.y + center.height / 2 + offset);
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
      await toggle.click();
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    }
    await page.keyboard.press('Tab');
    await toggle.focus();
    await expect(toggle).toBeFocused();
    const outline = await toggle.evaluate(element => getComputedStyle(element).outlineStyle);
    expect(outline).not.toBe('none');
    await fs.promises.writeFile(info.outputPath(`keeper-collapsed-${width}-geometry.json`), JSON.stringify(actual, null, 2));
    await page.locator('#keeper-accordion-comparison').screenshot({ path: info.outputPath(`keeper-collapsed-${width}-actual.png`), animations: 'disabled' });
    await expectVisualComparison(page.locator('#keeper-accordion-comparison'), 'visual:keeper-settings-accordion:collapsed', `keeper-settings-collapsed-${width}.png`, { animations: 'disabled' });
  });

  test(`Keeper expanded Settings stays readable at ${width}px`, async ({ page }, info) => {
    await openAccordions(page, width);
    await loadSyntheticKeeperSettings(page);
    const keeper = page.locator('#keeper-ai-settings-section');
    const toggle = keeper.getByRole('button', { name: 'Keeper AI Settings Experimental', exact: true });
    await toggle.focus();
    await page.keyboard.press('Enter');
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(keeper.locator('.settings-section-content')).toBeVisible();
    await expect(keeper.locator('#keeper-settings-controls')).toBeVisible();
    const original = await geometry(keeper);
    expect(original.toggle.height).toBe(44);
    expect(original.toggle.x).toBe(25);
    expect(original.toggle.y).toBe(25);
    expect(original.labelLines).toHaveLength(1);
    expect(original.marker.fontSize).toBeGreaterThanOrEqual(11.5);
    await toggle.click();
    await toggle.click();
    expect(await geometry(keeper)).toEqual(original);
    expect(await keeper.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    await page.mouse.move(0, 0);
    await toggle.focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    await expect(toggle).toBeFocused();
    await fs.promises.writeFile(info.outputPath(`keeper-expanded-${width}-geometry.json`), JSON.stringify(original, null, 2));
    await keeper.screenshot({ path: info.outputPath(`keeper-expanded-${width}-actual.png`), animations: 'disabled' });
    await expectVisualComparison(keeper, 'visual:keeper-settings-accordion:expanded', `keeper-settings-expanded-${width}.png`, { animations: 'disabled' });
  });

  test(`Keeper marked actions keep complete labels and native targets at ${width}px`, async ({ page }, info) => {
    await openAccordions(page, width);
    const keeper = page.locator('#keeper-ai-settings-section');
    await keeper.getByRole('button', { name: 'Keeper AI Settings Experimental', exact: true }).click();
    await loadSyntheticKeeperSettings(page);
    const actions = await keeper.locator('.keeper-actions .btn:has(.experimental-badge-action)').evaluateAll(buttons => buttons.map(button => {
      const marker = button.querySelector('.experimental-badge-action');
      const box = button.getBoundingClientRect(), badge = marker.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(marker);
      return { id: button.id, text: button.textContent.replace(/\s+/g, ' ').trim(), height: box.height,
        overflow: button.scrollWidth > button.clientWidth, markerText: marker.textContent,
        markerLines: range.getClientRects().length, markerFontSize: parseFloat(getComputedStyle(marker).fontSize),
        markerInside: badge.left >= box.left && badge.right <= box.right && badge.top >= box.top && badge.bottom <= box.bottom };
    }));
    expect(actions.map(action => action.id)).toEqual(['keeper-save-key', 'keeper-refresh-models', 'keeper-save-limit']);
    expect(actions.map(action => action.text)).toEqual(['Save key Experimental', 'Refresh model candidates Experimental', 'Save daily limit Experimental']);
    for (const action of actions) {
      expect(action.height).toBeGreaterThanOrEqual(44);
      expect(action.overflow).toBe(false);
      expect(action.markerText).toBe('Experimental');
      expect(action.markerLines).toBe(1);
      expect(action.markerFontSize).toBeGreaterThanOrEqual(11.5);
      expect(action.markerInside).toBe(true);
    }
    expect(await keeper.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    await fs.promises.writeFile(info.outputPath(`keeper-actions-${width}-geometry.json`), JSON.stringify(actions, null, 2));
    await keeper.screenshot({ path: info.outputPath(`keeper-actions-${width}.png`), animations: 'disabled' });
    await captureAzureConnection(keeper, info, width);
  });
}
