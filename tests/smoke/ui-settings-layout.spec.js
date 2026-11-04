'use strict';

const {
  test, expect, setupGhostEditsFixture, ensureSectionExpanded
} = require('./ghost-edits-fixture');

const WIDTHS = [320, 390, 700, 768, 769, 1280, 1920];
const FORM_IDS = ['terrarium-branding-form', 'config-form', 'live-monitor-mode-form', 'overview-reading-form'];
const BRANDING_FIELDS = ['terrarium-display-name', 'terrarium-icon', 'terrarium-theme', 'terrarium-camera-prefix'];
const enclosure = {
  id: 'example-treebark', name: 'Example treebark', icon: '🌿', theme: 'treebark',
  has_camera: true, has_sensors: true, camera_prefix: 'Example camera'
};

async function installSettingsFixture(page, { single = false } = {}) {
  const fixture = await setupGhostEditsFixture(page);
  const registry = [structuredClone(enclosure)];
  if (!single) registry.push({ ...enclosure, id: 'example-second', name: 'Example second enclosure' });
  let config = {
    temperatureUnit: 'c',
    overviewSensor: { mode: 'named', selectedProbe: { terrarium: enclosure.id, label: 'Canopy' }, meanProbes: [] }
  };
  let monitor = false;
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const handled = ['/api/terrariums', `/api/terrariums/${enclosure.id}`, '/api/config', '/api/live-monitor-mode', '/api/sensors/latest'];
    if (!handled.includes(url.pathname)) return route.fallback();
    const body = method === 'GET' ? null : request.postDataJSON();
    if (method !== 'GET' && method !== 'HEAD') fixture.mutations.push({ method, path: url.pathname, body, terrarium: url.searchParams.get('terrarium') });
    if (url.pathname === '/api/config') {
      if (method === 'POST') config = { ...config, ...body };
      return route.fulfill({ json: config });
    }
    if (url.pathname === '/api/live-monitor-mode') {
      if (method === 'PUT') monitor = body.enabled;
      return route.fulfill({ json: { enabled: monitor } });
    }
    if (url.pathname === '/api/sensors/latest') return route.fulfill({ json: {
      contract_version: 'sensor-telemetry-v2',
      probe_series: [{ recorded_label: 'Canopy', name: 'Canopy' }, { recorded_label: 'Lower', name: 'Lower' }]
    } });
    if (method === 'PATCH') Object.assign(registry[0], {
      name: body.name, icon: body.icon, theme: body.theme, camera_prefix: body.cameraPrefix,
      has_camera: body.hasCamera, has_sensors: body.hasSensors
    });
    return route.fulfill({ json: { scope: 'real', default_terrarium: registry[0].id, terrariums: registry } });
  });
  return fixture;
}

async function openSettings(page) {
  await page.goto('/?tab=tab-settings&settings=setup-hardware&section=dashboard-config-section');
  await expect(page.locator('#app-loading-splash')).toBeHidden();
  await ensureSectionExpanded(page, 'dashboard-config-section');
  await ensureSectionExpanded(page, 'manage-terrariums-section');
  await expect(page.locator('#terrarium-display-name')).toHaveValue(enclosure.name);
  await expect(page.locator('#live-monitor-mode-toggle')).toBeEnabled();
  await expect(page.locator('#overview-reading-probe')).toBeEnabled();
  await expect(page.locator('#overview-reading-probe')).toContainText('Canopy');
}

async function measureLayout(page) {
  return page.evaluate(({ fields, forms }) => {
    const get = selector => document.querySelector(selector);
    const rect = element => element.getBoundingClientRect().toJSON();
    const contentWidth = element => {
      const style = getComputedStyle(element);
      // clientWidth rounds to an integer and loses the half pixel of an odd-width grid track.
      return rect(element).width - parseFloat(style.borderLeftWidth) - parseFloat(style.borderRightWidth)
        - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    };
    const pane = get('#dashboard-config-section .dashboard-settings-pane');
    const branding = get('#terrarium-branding-form');
    const panels = get('#manage-terrariums-live-controls');
    const add = panels.querySelector('.add-terrarium-panel');
    const remove = get('#terrarium-remove-panel');
    return {
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      sectionOverflow: ['#dashboard-config-section', '#manage-terrariums-section'].some(selector => {
        const element = get(selector);
        return element.scrollWidth > element.clientWidth;
      }),
      pane: rect(pane), available: contentWidth(pane.parentElement),
      brandingGap: parseFloat(getComputedStyle(branding).columnGap),
      fields: fields.map(id => rect(document.getElementById(id).parentElement)),
      capabilities: rect(branding.querySelector('.form-field')),
      save: rect(branding.querySelector('[type="submit"]')),
      forms: forms.map(id => ({ id, ...rect(document.getElementById(id)) })),
      panels: rect(panels),
      add: { ...rect(add), content: contentWidth(add) },
      remove: { ...rect(remove), content: contentWidth(remove) },
      addButton: rect(get('#btn-open-onboarding')),
      removeButton: rect(get('#btn-remove-terrarium')),
      removeMargin: parseFloat(getComputedStyle(remove).marginTop),
      panelGap: parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--space-4-5')),
      dangerDistinct: getComputedStyle(add).backgroundColor !== getComputedStyle(remove).backgroundColor,
      formOwners: [...pane.querySelectorAll('input, select, button')].map(control => ({
        id: control.id, owner: control.form?.id, nearest: control.closest('form')?.id
      }))
    };
  }, { fields: BRANDING_FIELDS, forms: FORM_IDS });
}

function closeTo(actual, expected, message) {
  // Grid tracks and DOMRects are quantized independently to 1/64 CSS px.
  expect(Math.abs(actual - expected), message).toBeLessThanOrEqual(0.05);
}

async function expectKeyboardOrder(page) {
  const order = [
    ...BRANDING_FIELDS.map(id => `#${id}`), '#edit-terrarium-camera', '#edit-terrarium-sensors',
    '#terrarium-branding-form [type="submit"]', '#temperature-unit', '#clock-format',
    '#config-form [type="submit"]', '#live-monitor-mode-toggle', '#live-monitor-mode-form [type="submit"]',
    '#overview-reading-mode', '#overview-reading-probe', '#overview-reading-form [type="submit"]'
  ];
  await page.locator(order[0]).focus();
  for (const selector of order.slice(1)) {
    await page.keyboard.press('Tab');
    const control = page.locator(selector);
    await expect(control).toBeFocused();
    expect(await control.evaluate(element => element.matches(':focus-visible') && parseFloat(getComputedStyle(element).outlineWidth) > 0), selector).toBe(true);
  }
}

for (const width of WIDTHS) {
  test(`Settings cards retain mobile geometry, use wide columns, and keep keyboard order at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    const fixture = await installSettingsFixture(page);
    await openSettings(page);
    const metrics = await measureLayout(page);
    expect(metrics.overflow).toBe(false);
    expect(metrics.sectionOverflow).toBe(false);
    expect(metrics.forms.map(form => form.id)).toEqual(FORM_IDS);
    expect(metrics.formOwners.every(control => FORM_IDS.includes(control.owner) && control.owner === control.nearest)).toBe(true);
    expect(metrics.dangerDistinct).toBe(true);
    await expect(page.locator('#preserve-terrarium-data')).toBeChecked();
    await expect(page.locator('#btn-remove-terrarium')).toHaveClass(/danger/);
    for (const form of metrics.forms) closeTo(form.width, metrics.pane.width, `${form.id} fills pane`);
    for (let index = 1; index < metrics.forms.length; index++) {
      expect(metrics.forms[index].top).toBeGreaterThanOrEqual(metrics.forms[index - 1].bottom);
    }
    closeTo(metrics.capabilities.width, metrics.pane.width, 'capabilities span the branding form');
    closeTo(metrics.save.width, metrics.pane.width, 'branding Save spans its form');
    if (width <= 768) {
      closeTo(metrics.pane.width, Math.min(480, metrics.available), 'retained mobile pane cap');
      for (const field of metrics.fields) {
        closeTo(field.width, metrics.pane.width, 'retained mobile field width');
        closeTo(field.left, metrics.pane.left, 'retained mobile field alignment');
      }
      for (let index = 1; index < metrics.fields.length; index++) {
        expect(metrics.fields[index].top).toBeGreaterThan(metrics.fields[index - 1].bottom);
      }
      closeTo(metrics.add.width, metrics.panels.width, 'retained mobile Add panel width');
      closeTo(metrics.remove.width, Math.min(420, metrics.panels.width), 'retained mobile Remove panel cap');
      closeTo(metrics.remove.top - metrics.add.bottom, metrics.panelGap, 'retained mobile panel spacing');
      closeTo(metrics.removeMargin, metrics.panelGap, 'retained mobile Remove margin');
      closeTo(metrics.addButton.width, Math.min(420, metrics.add.content), 'retained mobile Add control cap');
    } else {
      closeTo(metrics.pane.width, metrics.available, 'wide dashboard uses available card width');
      for (const field of metrics.fields) closeTo(field.width, (metrics.pane.width - metrics.brandingGap) / 2, 'equal branding columns');
      closeTo(metrics.fields[0].top, metrics.fields[1].top, 'branding row one');
      closeTo(metrics.fields[2].top, metrics.fields[3].top, 'branding row two');
      expect(metrics.fields[1].left).toBeGreaterThan(metrics.fields[0].right);
      expect(metrics.fields[2].top).toBeGreaterThan(metrics.fields[0].bottom);
      expect(metrics.capabilities.top).toBeGreaterThanOrEqual(Math.max(metrics.fields[2].bottom, metrics.fields[3].bottom));
      closeTo(metrics.add.width, metrics.remove.width, 'equal lifecycle panel widths');
      closeTo(metrics.add.top, metrics.remove.top, 'top-aligned lifecycle panels');
      closeTo(metrics.add.bottom, metrics.remove.bottom, 'equal-height lifecycle panels');
      closeTo(metrics.remove.left - metrics.add.right, metrics.panelGap, 'lifecycle panel gap');
      closeTo(metrics.addButton.width, metrics.add.content, 'wide Add has no stale max-width');
      closeTo(metrics.addButton.width, metrics.removeButton.width, 'matching lifecycle controls');
      closeTo(metrics.addButton.bottom, metrics.removeButton.bottom, 'aligned lifecycle actions');
    }
    closeTo(metrics.removeButton.width, metrics.remove.content, 'Remove control fills its panel');
    expect(metrics.addButton.height).toBeGreaterThanOrEqual(44);
    expect(metrics.removeButton.height).toBeGreaterThanOrEqual(44);
    await expectKeyboardOrder(page);
    expect(fixture.mutations).toEqual([]);
    expect(fixture.errors).toEqual([]);
    expect(fixture.consoleErrors).toEqual([]);

    // Exercise the existing demo visibility state without enabling demo or touching registry data.
    await page.locator('#manage-terrariums-live-controls').evaluate(element => { element.hidden = true; });
    await page.locator('#manage-terrariums-demo-unavailable').evaluate(element => { element.hidden = false; });
    await expect(page.locator('#manage-terrariums-live-controls')).toBeHidden();
    await expect(page.locator('#manage-terrariums-demo-unavailable')).toBeVisible();
    await expect(page.locator('#btn-open-onboarding')).toBeHidden();
    await expect(page.locator('#btn-remove-terrarium')).toBeHidden();
  });

  test(`A single available Add panel leaves no empty column or hidden Remove control at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    const fixture = await installSettingsFixture(page, { single: true });
    await openSettings(page);
    const metrics = await measureLayout(page);
    await expect(page.locator('#terrarium-remove-panel')).toBeHidden();
    await expect(page.locator('#btn-remove-terrarium')).toBeHidden();
    expect(await page.locator('#terrarium-remove-panel').getAttribute('hidden')).not.toBeNull();
    closeTo(metrics.add.width, metrics.panels.width, 'lone Add fills available width');
    if (width > 768) closeTo(metrics.addButton.width, metrics.add.content, 'lone wide Add control fills panel');
    expect(metrics.overflow).toBe(false);
    expect(metrics.sectionOverflow).toBe(false);
    expect(fixture.mutations).toEqual([]);
    expect(fixture.errors).toEqual([]);
    expect(fixture.consoleErrors).toEqual([]);
  });
}

async function dirtyForms(page) {
  return page.evaluate(async () => {
    const { isSettingsFormDirty } = await import(new URL('/app/features/settings/state.js', location.href).href);
    return ['dashboardConfig', 'systemEngine', 'liveMonitorMode', 'overviewReading'].filter(isSettingsFormDirty);
  });
}

for (const width of [390, 1280]) {
  test(`Independent Dashboard saves retain other drafts and submit only their own payload at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    const fixture = await installSettingsFixture(page);
    await openSettings(page);
    await page.locator('#terrarium-display-name').fill('Edited example enclosure');
    await page.locator('#temperature-unit').selectOption('f');
    await page.locator('#live-monitor-mode-toggle').check();
    await page.locator('#overview-reading-probe').selectOption({ label: 'Lower' });
    await expect.poll(() => dirtyForms(page)).toEqual(['dashboardConfig', 'systemEngine', 'liveMonitorMode', 'overviewReading']);

    // Enter submits the branding form, not the following unit/monitor/reading forms.
    await page.locator('#terrarium-display-name').press('Enter');
    await expect.poll(() => dirtyForms(page)).toEqual(['systemEngine', 'liveMonitorMode', 'overviewReading']);
    expect(fixture.mutations).toHaveLength(1);
    expect(fixture.mutations[0]).toMatchObject({ method: 'PATCH', path: `/api/terrariums/${enclosure.id}`, body: {
      name: 'Edited example enclosure', icon: enclosure.icon, theme: enclosure.theme,
      cameraPrefix: enclosure.camera_prefix, hasCamera: true, hasSensors: true
    } });
    await expect(page.locator('#temperature-unit')).toHaveValue('f');
    await expect(page.locator('#live-monitor-mode-toggle')).toBeChecked();
    await expect(page.locator('#overview-reading-probe')).toHaveValue('1');

    await page.locator('#config-form [type="submit"]').press('Enter');
    await expect.poll(() => dirtyForms(page)).toEqual(['liveMonitorMode', 'overviewReading']);
    expect(fixture.mutations).toHaveLength(2);
    expect(fixture.mutations[1]).toEqual({ method: 'POST', path: '/api/config', terrarium: enclosure.id, body: { temperatureUnit: 'f' } });

    await page.locator('#live-monitor-mode-form [type="submit"]').press('Enter');
    await expect.poll(() => dirtyForms(page)).toEqual(['overviewReading']);
    expect(fixture.mutations).toHaveLength(3);
    expect(fixture.mutations[2]).toMatchObject({ method: 'PUT', path: '/api/live-monitor-mode', body: { enabled: true } });

    await expect(page.locator('#overview-reading-form [type="submit"]')).toBeEnabled();
    await page.locator('#overview-reading-form [type="submit"]').press('Enter');
    // Saving the unit advances the Settings generation. The reading draft is retained,
    // but its old authority must be refreshed through the existing keyboard-accessible retry.
    const readingStatus = page.locator('#overview-reading-form [role="status"]');
    await expect(readingStatus).toHaveText('Reading settings changed context. Retry to load the current enclosure before saving.');
    await expect(page.locator('#overview-reading-form [type="submit"]')).toBeDisabled();
    expect(await dirtyForms(page)).toEqual(['overviewReading']);
    expect(fixture.mutations).toHaveLength(3);
    await page.locator('#overview-reading-form [data-reading-retry]').press('Enter');
    await expect(readingStatus).toHaveText('Shared enclosure setting. Changes apply only when you save.');
    await expect(page.locator('#overview-reading-probe')).toHaveValue('1');
    expect(await dirtyForms(page)).toEqual(['overviewReading']);
    expect(fixture.mutations).toHaveLength(3);
    await expect(page.locator('#overview-reading-form [type="submit"]')).toBeEnabled();
    await page.locator('#overview-reading-form [type="submit"]').press('Enter');
    await expect.poll(() => dirtyForms(page)).toEqual([]);
    expect(fixture.mutations).toHaveLength(4);
    expect(fixture.mutations[3]).toEqual({ method: 'POST', path: '/api/config', terrarium: enclosure.id, body: {
      overviewSensor: { mode: 'named', selectedProbe: { terrarium: enclosure.id, label: 'Lower' }, meanProbes: [] }
    } });
    expect(fixture.errors).toEqual([]);
    expect(fixture.consoleErrors).toEqual([]);
  });

  test(`Lifecycle actions keep onboarding and preserve-data removal confirmation at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 1000 });
    const fixture = await installSettingsFixture(page);
    await openSettings(page);
    await page.locator('#btn-open-onboarding').press('Enter');
    await expect(page.locator('#onboarding-overlay')).toBeVisible();
    await page.locator('#onboarding-close').press('Enter');
    await expect(page.locator('#onboarding-overlay')).toBeHidden();
    const preserve = page.locator('#preserve-terrarium-data');
    await expect(preserve).toBeChecked();
    await preserve.focus();
    await page.keyboard.press('Tab');
    await expect(page.locator('#btn-remove-terrarium')).toBeFocused();
    await page.keyboard.press('Enter');
    const dialog = page.locator('#system-dialog-modal');
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText(`Remove ${enclosure.name}?`);
    await expect(dialog).toContainText('Its saved data will stay on disk.');
    await page.locator('#system-dialog-cancel').press('Enter');
    await expect(dialog).toBeHidden();
    await expect(preserve).toBeChecked();
    expect(fixture.mutations).toEqual([]);
    expect(fixture.errors).toEqual([]);
    expect(fixture.consoleErrors).toEqual([]);
  });
}
