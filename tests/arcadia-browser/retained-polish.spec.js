const { expect, test } = require('@playwright/test');

test('retained camera and care surfaces expose measured layout and accessible fields', async ({ page }, info) => {
  await page.route('https://fonts.googleapis.com/**', route => route.fulfill({ contentType: 'text/css', body: '' }));
  await page.route('https://fonts.gstatic.com/**', route => route.fulfill({ contentType: 'font/woff2', body: '' }));
  const setup = await page.request.post('/api/auth/setup', { data: { setupToken: 'arcadia-browser-token', username: 'ArcadiaEvaluator', email: 'arcadia@example.com', password: 'long-enough-password', confirmPassword: 'long-enough-password' } });
  expect(setup.ok() || setup.status() === 409).toBe(true);
  expect((await page.request.post('/api/auth/login', { data: { email: 'arcadia@example.com', password: 'long-enough-password' } })).ok()).toBe(true);
  const provision = await page.request.post('/api/demo/reset', { data: { anchorDate: '2026-07-17' } });
  expect(provision.ok()).toBe(true);
  // Exercise hosted-runner scheduling without sleeps or replacing real API responses.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 150, downloadThroughput: 1_000_000, uploadThroughput: 1_000_000 });
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  const scopedResponse = pathname => page.waitForResponse(response => {
    const url = new URL(response.url());
    return response.request().method() === 'GET' && url.pathname === pathname &&
      url.searchParams.get('terrarium') === 'demo-arcadia' &&
      (pathname !== '/api/timeline' || (url.searchParams.get('start') === '2026-07-17' && response.status() === 200));
  });
   const observationsResponse = scopedResponse('/api/timeline');
  await page.setViewportSize({ width: 1440, height: 1000 });
   await page.goto('/?tab=tab-timeline&terrarium=demo-arcadia&date=2026-07-17', { waitUntil: 'networkidle' });
  const observations = await observationsResponse;
  expect(observations.ok()).toBe(true);
  expect(await observations.finished()).toBeNull();
   await expect(page.locator('#tab-timeline')).toHaveClass(/active/);
  await expect(page.locator('#date-select')).toHaveValue('2026-07-17');
   const cameraCard = page.locator('#timeline-list .timeline-entry-camera').first();
  await expect(cameraCard).toBeVisible();
   await expect(cameraCard.locator('[data-evidence-original]')).toBeVisible();
  await expect(cameraCard.locator('img')).toBeVisible();
  await expect(cameraCard.locator('img')).toHaveJSProperty('complete', true);
  await expect.poll(() => cameraCard.locator('img').evaluate(image => image.naturalWidth)).toBeGreaterThan(0);
   await expect(cameraCard.locator('.timeline-photo-copy')).toBeVisible();
  await expect(page.locator('.control-panel')).toBeVisible();
  await expect(page.locator('.app-layout')).toBeVisible();
  const camera = await cameraCard.evaluate(card => {
     const image = card.querySelector('img'), copy = card.querySelector('.timeline-photo-copy'), panel = document.querySelector('.control-panel');
    const rect = el => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; };
    return { card: rect(card), image: rect(image), copy: rect(copy), sidebar: rect(panel), sidebarPosition: getComputedStyle(panel).position, sidebarTop: getComputedStyle(panel).top, layoutColumns: getComputedStyle(document.querySelector('.app-layout')).gridTemplateColumns };
  });
   await expect(page.locator('#timeline-list .timeline-entry').last()).toBeVisible();
   await page.locator('#timeline-list .timeline-entry').last().scrollIntoViewIfNeeded();
  await expect(page.locator('.sidebar-nav')).toBeVisible();
  const scrolledNav = await page.locator('.sidebar-nav').boundingBox();
  await page.screenshot({ path: info.outputPath('camera-desktop.png') });
  const baselineResponse = scopedResponse('/api/baseline');
  await page.locator('[data-tab="tab-settings"]').click();
  const baseline = await baselineResponse;
  expect(baseline.ok()).toBe(true);
  expect(await baseline.finished()).toBeNull();
  const resident = (await baseline.json()).data.residents.find(item => item.active !== false);
  expect(resident).toBeTruthy();
  await expect(page.locator('#tab-settings')).toHaveClass(/active/);
  await expect(page.locator('#settings-subpage-chip-residents-care')).toBeVisible();
  await page.locator('#settings-subpage-chip-residents-care').click();
  await expect(page.locator('#settings-subpage-chip-residents-care')).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('#resident-roster')).toBeVisible();
  await expect(page.locator('#res-name')).toHaveValue(resident.name);
  await expect(page.locator('#res-diet')).toBeVisible();
  await expect(page.locator('#res-diet')).toHaveValue(resident.diet.join('\n'));
  await expect(page.locator('#btn-save-baseline')).toBeEnabled();
  await expect(page.locator('#resident-roster [data-resident-field^="override_"]')).toHaveCount(4);
  for (const field of ['diet', 'health_notes', 'temperament_notes', 'handling_notes']) {
    await expect(page.locator(`#resident-roster [data-resident-field="override_${field}"]`)).toBeVisible();
  }
  const care = await page.evaluate(() => {
    const diet = document.getElementById('res-diet');
    const style = getComputedStyle(diet);
    return { diet: { clientHeight: diet.clientHeight, scrollHeight: diet.scrollHeight, lineHeight: style.lineHeight, paddingTop: style.paddingTop, paddingBottom: style.paddingBottom, rows: diet.rows, lines: diet.value.split('\n').length }, overrides: [...document.querySelectorAll('[data-resident-field^="override_"]')].map(el => ({ field: el.dataset.residentField, labels: [...el.labels].map(label => label.textContent), placeholderColor: getComputedStyle(el, '::placeholder').color, background: getComputedStyle(el).backgroundColor })) };
  });
  const contrasts = await page.evaluate(() => {
    const rgba = text => (text.match(/[\d.]+/g) || []).map(Number);
    const blend = (front, back) => front.slice(0, 3).map((value, i) => value * (front[3] ?? 1) + back[i] * (1 - (front[3] ?? 1)));
    const luminance = rgb => rgb.map(value => { const channel = value / 255; return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4; }).reduce((sum, value, i) => sum + value * [.2126, .7152, .0722][i], 0);
    const themes = ['tropical', 'savannah', 'treebark', 'wetlands'];
    const original = document.body.className;
    const results = themes.map(theme => {
      themes.forEach(name => document.body.classList.remove(`theme-${name}`)); document.body.classList.add(`theme-${theme}`);
      const input = document.querySelector('[data-resident-field="override_diet"]');
      const ancestors = []; for (let el = input; el; el = el.parentElement) ancestors.unshift(el);
      const background = ancestors.reduce((color, el) => blend(rgba(getComputedStyle(el).backgroundColor), color), [5, 13, 5]);
      const foreground = rgba(getComputedStyle(input, '::placeholder').color);
      const ratio = (luminance(foreground) + .05) / (luminance(background) + .05);
      return { theme, ratio };
    });
    document.body.className = original; return results;
  });
  await page.screenshot({ path: info.outputPath('residents-desktop.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('#date-select')).toBeVisible();
  await expect(page.locator('#date-select')).toHaveValue('2026-07-17');
  const date = await page.locator('#date-select').boundingBox();
  const measurements = { camera, scrolledNav, care, contrasts, mobileDateHeight: date.height };
  expect(camera.sidebarPosition).toBe('sticky');
  expect(camera.sidebar.height).toBeLessThan(100);
  expect(scrolledNav.y).toBeGreaterThanOrEqual(0);
   // EX03 pairs a bounded preview with full timestamp provenance rather than clipping
   // the caption into the old compact gallery card.
   expect(camera.image.width).toBeLessThanOrEqual(240);
   expect(camera.copy.x).toBeGreaterThan(camera.image.x + camera.image.width);
   expect(camera.copy.height).toBeLessThan(camera.card.height);
  expect(care.diet.scrollHeight).toBeLessThanOrEqual(care.diet.clientHeight);
  expect(care.overrides.every(field => field.labels.length === 1 && field.labels[0].trim())).toBe(true);
  expect(date.height).toBeGreaterThanOrEqual(44);
  expect(contrasts.every(({ ratio }) => ratio >= 4.5)).toBe(true);
  console.log('RETAINED_POLISH_DOM', JSON.stringify(measurements));
  await info.attach('retained-polish-dom', { body: JSON.stringify(measurements, null, 2), contentType: 'application/json' });
});
