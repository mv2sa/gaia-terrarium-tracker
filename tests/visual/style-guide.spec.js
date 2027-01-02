const fs = require('fs');
const path = require('path');
const { expect, test } = require('@playwright/test');
const { stabilizeStyleGuideCaptureOrigin } = require('../helpers/style-guide-capture-origin');
const { expectVisualComparison } = require('../visual-comparison-helper');

const fontCssUrl = 'https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700&family=Outfit:wght@400;500;600;700;800&display=swap';
const fontCache = new Map();
let fontCachePromise;

async function fetchFontResource(url) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36' },
        signal: AbortSignal.timeout(10_000)
      });
      if (!response.ok) throw new Error('Font fetch failed');
      const fallbackType = url.includes('fonts.googleapis.com') ? 'text/css; charset=utf-8' : 'font/woff2';
      return {
        body: Buffer.from(await response.arrayBuffer()),
        contentType: response.headers.get('content-type') || fallbackType,
        headers: { 'access-control-allow-origin': '*' }
      };
    } catch (_) {
      // Leave unavailable resources uncached so the browser can attempt them normally.
    }
  }
  return null;
}

function ensureStyleGuideFontsCached() {
  if (!fontCachePromise) fontCachePromise = (async () => {
    const css = await fetchFontResource(fontCssUrl);
    if (!css) return;
    fontCache.set(fontCssUrl, css);
    const urls = [...new Set(css.body.toString('utf8').match(/https:\/\/fonts\.gstatic\.com\/[^)'"\\\s]+/g) || [])];
    await Promise.all(urls.map(async url => {
      const font = await fetchFontResource(url);
      if (font) fontCache.set(url, font);
    }));
  })();
  return fontCachePromise;
}

test.describe.configure({ timeout: 60_000 });
test.beforeAll(async () => { await ensureStyleGuideFontsCached(); });

// Reports' waiting and saved examples extend the complete guide.
// Measured 1280/390/700px heights: 31,863 / 46,345 / 35,363px.
// Desktop/mobile retained their existing finite bounds. Tablet exceeded 35,300px
// by 63px; ceil(35,363 * 1.10 / 100) * 100 = 38,900px gives ~10% headroom.
// UI Feedback's reviewed Overview coverage and Reports switches add legitimate content:
// mobile now measures 47,541px, exceeding 47,000px by 541px (1.15%).
// ceil(47,541 * 1.10 / 100) * 100 = 52,300px retains ~10% measurement headroom.
// At that point, desktop/tablet bounds and the computed settledHeight/capture regions remained unchanged.
// No capture cropping or screenshot-diff threshold changes.
// The combined C09/header guide intentionally adds one Owner destination-copy showcase, its
// twelve-state closed disclosure, and the revised header identity guidance. The showcase and
// state disclosure each occur once; the source-details disclosure also remains closed by default.
// With the same prepared browser/font/freeze procedure, the combined page measures 34,892px
// desktop, 50,531px mobile and 39,040px tablet. Preserve the raw full-page guard and ~10% finite
// headroom for the newly measured desktop/tablet content:
// ceil(34,892 * 1.10 / 100) * 100 = 38,400px; ceil(39,040 * 1.10 / 100) * 100 = 43,000px.
// Mobile remains at its existing 52,300px bound because the 50,531px page fits.
// Approved provider/care research examples add one sibling section without removing earlier examples.
// The same prepared browser/font/freeze measurement now gives 36,818 / 53,164 / 41,043px
// at desktop/mobile/tablet widths. Only mobile exceeds its existing bound, by 864px.
// ceil(53,164 * 1.10 / 100) * 100 = 58,500px restores ~10% finite headroom there.
// Desktop/tablet bounds, measured-height freezing, capture geometry, content and thresholds stay unchanged.
// Adding the open Browser notifications disclosure and preview to the Monitoring incidents example
// brings the same prepared measurement to 38,657 / 55,891 / 43,266px at desktop/mobile/tablet widths.
// Desktop and tablet exceed their bounds by 257px and 266px; mobile remains within 58,500px.
// ceil(38,657 * 1.10 / 100) * 100 = 42,600px; ceil(43,266 * 1.10 / 100) * 100 = 47,600px restore ~10% headroom.
// Adding the BW-C11 Backup health and storage showcase (verified dashboard plus closed state disclosure)
// brings mobile to 61,141px, exceeding 58,500px by 2,641px while desktop and tablet remain within
// 42,600px and 47,600px. ceil(61,141 * 1.10 / 100) * 100 = 67,300px restores ~10% finite headroom.
// Adding the Project Switchboard Environmental Hardware Cards showcase (Light + Heat/steady relay
// examples) brings the same prepared measurement to 42,482 / 62,254 / 47,894px at desktop/mobile/tablet
// widths. Desktop and mobile fit within 42,600px and 67,300px; tablet exceeds 47,600px by 294px.
// ceil(47,894 * 1.10 / 100) * 100 = 52,700px restores ~10% finite headroom for tablet.
// Adding the KA-05 System troubleshooter showcase (deterministic subsystem strip, symptom card, and
// optional Keeper AI prioritized step example) brings desktop to 42,789px (exceeding 42,600px by
// 189px) while mobile (62,663px) and tablet (48,249px) fit within 67,300px and 52,700px.
// ceil(42,789 * 1.10 / 100) * 100 = 47,100px restores ~10% finite headroom for desktop.
const captureBounds = { desktop: 47_100, mobile: 67_300, tablet: 52_700 };

async function openStableStyleGuide(page, viewportSize, captureHeight) {
  await page.setViewportSize(viewportSize);
  const serveFont = route => {
    const resource = fontCache.get(route.request().url());
    return resource ? route.fulfill(resource) : route.continue();
  };
  await page.route('https://fonts.googleapis.com/**', serveFont);
  await page.route('https://fonts.gstatic.com/**', serveFont);
  // The visual server exposes /style-guide through a test-only auth bypass. Fulfill the three exact
  // brand assets from committed public files so that bypass does not need to widen production auth.
  await page.route('**/assets/brand/gaia-full.svg', route => route.fulfill({
    contentType: 'image/svg+xml',
    body: fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'assets', 'brand', 'gaia-full.svg'))
  }));
  await page.route('**/assets/brand/gaia-compact.svg', route => route.fulfill({
    contentType: 'image/svg+xml',
    body: fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'assets', 'brand', 'gaia-compact.svg'))
  }));
  await page.route('**/assets/brand/gaia-micro.svg', route => route.fulfill({
    contentType: 'image/svg+xml',
    body: fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'assets', 'brand', 'gaia-micro.svg'))
  }));
  await page.route('**/favicon.svg', route => route.fulfill({
    contentType: 'image/svg+xml',
    body: fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'favicon.svg'))
  }));
  await page.route('**/favicon-32x32.png', route => route.fulfill({
    contentType: 'image/png',
    body: fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'favicon-32x32.png'))
  }));
  await page.route('**/favicon-16x16.png', route => route.fulfill({
    contentType: 'image/png',
    body: fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'favicon-16x16.png'))
  }));
  await page.route('**/favicon.ico', route => route.fulfill({
    contentType: 'image/x-icon',
    body: fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'favicon.ico'))
  }));
  // networkidle (not domcontentloaded) so images/subresources finish loading before we measure/capture — a late
  // image load was reflowing the very tall page by a few px between consecutive frames (issue #314).
  await page.goto('/style-guide', { waitUntil: 'networkidle' });
  // Fully freeze all motion for a deterministic full-page capture (issue #314): Playwright's animations:'disabled'
  // does not reliably still the decorative infinite ray/cloud background (transform/opacity/filter) across the very
  // tall style-guide page, which broke the "two consecutive stable screenshots" check. Hard-stop every animation and
  // transition and hide text carets so consecutive frames are pixel-identical.
  await page.addStyleTag({ content: `*, *::before, *::after { animation: none !important; transition: none !important; animation-play-state: paused !important; caret-color: transparent !important; } html, body { width: ${viewportSize.width}px !important; min-width: ${viewportSize.width}px !important; max-width: ${viewportSize.width}px !important; overflow-x: hidden !important; } html { scroll-behavior: auto !important; overflow-y: scroll !important; } html::-webkit-scrollbar, body::-webkit-scrollbar { width: 0 !important; height: 0 !important; display: none !important; }` });
  await page.evaluate(async () => {
    const faces = [
      '16px Phosphor',
      ...[300, 400, 500, 600, 700].map(weight => `${weight} 16px Inter`),
      ...[400, 500, 600, 700, 800].map(weight => `${weight} 16px Outfit`)
    ];
    await Promise.allSettled(faces.map(face => document.fonts.load(face)));
    if (document.fonts?.ready) await document.fonts.ready;
    // Ensure every image has finished loading so it cannot reflow the layout after we start capturing.
    await Promise.all(Array.from(document.images).filter(img => !img.complete).map(img => new Promise(resolve => {
      img.addEventListener('load', resolve, { once: true });
      img.addEventListener('error', resolve, { once: true });
    })));
  });
  await page.waitForFunction(() => {
    const height = document.scrollingElement?.scrollHeight || document.documentElement.scrollHeight;
    window.__styleGuideStableCount = window.__lastStyleGuideHeight === height ? (window.__styleGuideStableCount || 0) + 1 : 0;
    window.__lastStyleGuideHeight = height;
    return window.__styleGuideStableCount >= 2;
  });
  // Freeze the document to its settled height so Playwright's consecutive fullPage captures are pixel-identical
  // (issue #314): at some widths a text block sits exactly on a wrap boundary and flips height by one line as the
  // fullPage scroll toggles the scrollbar. Pinning the measured height + hidden overflow removes that bistability.
  const settledHeight = await page.evaluate(expectedHeight => {
    const raw = document.scrollingElement?.scrollHeight || document.documentElement.scrollHeight;
    if (raw > expectedHeight) throw new Error(`Style guide grew beyond its ${expectedHeight}px capture bound (${raw}px).`);
    const settledHeight = Math.ceil(raw);
    for (const el of [document.documentElement, document.body]) {
      el.style.setProperty('height', `${settledHeight}px`, 'important');
      el.style.setProperty('max-height', `${settledHeight}px`, 'important');
      el.style.setProperty('overflow', 'hidden', 'important');
    }
    return settledHeight;
  }, captureHeight);
  await test.info().attach('style-guide-height', { body: JSON.stringify({ width: viewportSize.width, settledHeight, captureHeight }), contentType: 'application/json' });
  console.log(`Style-guide measured height at ${viewportSize.width}px: ${settledHeight}px (bound ${captureHeight}px).`);
  // Measured from the existing baseline source baa5c790 (HTML + generated CSS),
  // using this same prepared browser/font/freeze procedure and the former EX03
  // compensation: document Y = 4611.4375 / 7627.015625 / 6145.375 at 1280/390/700.
  // Feedback adds preceding examples, not chart content. Match the reference's
  // fractional document origin directly rather than subtracting one preceding
  // section's height: every preceding section now contributes to the rounding.
  // Only position changes (<1px); dimensions, content, styles and assertions stay.
  const baselinePhase = { 1280: 0.4375, 390: 0.015625, 700: 0.375 }[viewportSize.width];
  expect(baselinePhase, 'Measured baseline phase required for this viewport').toBeDefined();
  const measurement = await page.locator('[data-style-guide-chart-states]').evaluate((grid, phase) => {
    const before = grid.getBoundingClientRect();
    const documentY = before.y + scrollY;
    // Layout positioning avoids compositor-transform antialiasing changes.
    grid.style.position = 'relative';
    grid.style.top = `${phase - (documentY % 1)}px`;
    const after = grid.getBoundingClientRect();
    return { beforeY: documentY, afterY: after.y + scrollY, beforeWidth: before.width,
      afterWidth: after.width, beforeHeight: before.height, afterHeight: after.height };
  }, baselinePhase);
  expect(measurement.afterWidth).toBe(measurement.beforeWidth);
  expect(measurement.afterHeight).toBe(measurement.beforeHeight);
  expect(measurement.afterY % 1).toBe(baselinePhase);
  await test.info().attach('chart-clip-origin', { body: JSON.stringify(measurement), contentType: 'application/json' });
  const overviewLink = page.getByRole('link', { name: 'Gaia — Overview', exact: true });
  const headerTarget = await overviewLink.boundingBox();
  expect(headerTarget.width, 'Header sample uses the larger responsive target').toBeGreaterThan(48);
  expect(headerTarget.width).toBeLessThan(viewportSize.width / 2);
  expect(headerTarget.height).toBeCloseTo(headerTarget.width, 2);
  const intrinsicWidth = await overviewLink.locator('img').getAttribute('width');
  expect(Number(intrinsicWidth)).toBeGreaterThan(48);
  await expect(overviewLink.locator('img')).toHaveAttribute('height', intrinsicWidth);
  await expect(overviewLink.locator('img')).toHaveCSS('width', `${headerTarget.width}px`);
  const mean = page.locator('[data-style-guide-overview-mean]');
  await expect(mean.locator('.overview-readings dt')).toHaveText(['24 hrs Temperature Mean', '24 hrs Humidity Mean']);
  await expect(mean.locator('.overview-mean-values .overview-mean-value')).toHaveText(['24°C', 'Unavailable']);
  await expect(mean.locator('.overview-mean-values .overview-mean-qualifier > span')).toHaveText(['Partial history', 'Unavailable']);
  for (const value of await mean.locator('.overview-mean-value, .overview-mean-qualifier > span').all()) await expect(value).toBeVisible();
  await expect(mean.locator('[data-summary-metric="humidity"] dd')).toHaveText('Unavailable');
  const meanDetails = mean.locator('.overview-summary-details > details.overview-summary-detail');
  await expect(meanDetails).toHaveCount(5);
  expect(await meanDetails.evaluateAll(details => details.map(detail => detail.dataset.overviewDetail)))
    .toEqual(['sources', 'temperature', 'humidity', 'methodology', 'coverage']);
  await expect(meanDetails.locator(':scope > summary')).toHaveText(['Sources & timing', 'Temperature details', 'Humidity details', 'Methodology', 'Probe coverage & exclusions']);
  await expect(mean.locator('.overview-mean-details')).toHaveCount(1);
  await expect(mean.locator('.overview-mean-details')).toHaveAttribute('data-overview-detail', 'coverage');
  for (const detail of await meanDetails.all()) {
    await expect(detail).toHaveJSProperty('open', false);
    await expect(detail.locator('.overview-summary-detail-body')).toBeHidden();
  }
  await expect(mean.locator('.overview-mean-period, .overview-mean-range, .overview-mean-limitation')).toHaveCount(3);
  for (const copy of await mean.locator('.overview-mean-period, .overview-mean-range, .overview-mean-limitation').all()) await expect(copy).toBeHidden();
  const history = mean.locator('[data-overview-detail="history"]');
  const historySummary = history.locator(':scope > summary');
  await expect(history).toHaveJSProperty('open', false);
  await expect(historySummary).toHaveText('History summary');
  expect((await historySummary.boundingBox()).height, 'History summary retains a 44px touch target').toBeGreaterThanOrEqual(44);
  await historySummary.focus();
  await page.keyboard.press('Enter');
  await expect(history).toHaveJSProperty('open', true);
  for (const detail of await meanDetails.all()) {
    const summary = detail.locator(':scope > summary');
    expect((await summary.boundingBox()).height, 'Overview disclosures retain 44px touch targets').toBeGreaterThanOrEqual(44);
    await summary.focus();
    await expect(summary).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(detail).toHaveJSProperty('open', true);
    await expect(detail.locator('.overview-summary-detail-body')).toBeVisible();
    const key = await detail.getAttribute('data-overview-detail');
    if (key === 'sources') {
      await expect(detail.locator('.overview-mean-period')).toContainText('Synthetic Demo sensor history');
      await expect(detail.locator('.overview-mean-period')).toBeVisible();
      expect(await detail.locator('time').evaluateAll(times => times.map(time => time.dateTime))).toEqual(['2026-07-09T12:00:00Z', '2026-07-10T12:00:00Z']);
    } else if (key === 'temperature') {
      await expect(detail).toContainText('2 of 3 selected probes contributing · 50% selected probe-time coverage');
      await expect(detail.locator('.overview-mean-range')).toHaveText('Selected-probe 24-hour means: lowest 20°C (lower); highest 28°C (upper). Not observation extremes.');
      await expect(detail.locator('.overview-mean-range')).toBeVisible();
    } else if (key === 'humidity') {
      await expect(detail).toContainText('Unavailable · 0 of 3 selected probes contributing · 0% selected probe-time coverage');
      await expect(detail).toContainText('Selected-probe 24-hour mean range unavailable.');
    } else if (key === 'methodology') {
      await expect(detail).toContainText('Different probes may cover different hours');
      await expect(detail.locator('.overview-mean-limitation')).toBeVisible();
      await expect(detail.locator('h5, ul')).toHaveCount(0);
    } else {
      await expect(detail.locator('h5')).toHaveText(['24 hrs Temperature Mean', '24 hrs Humidity Mean']);
      await expect(detail.locator('li')).toHaveText(['lower · 20°C · 75% coverage · 18 of 24 h supported · Incomplete coverage',
        'upper · 28°C · 75% coverage · 18 of 24 h supported · Incomplete coverage',
        'shelter · Unavailable · 0% coverage · 0 of 24 h supported · Selected probe unavailable',
        'All three selected probes · Unavailable · 0% coverage · No supported history']);
      for (const probe of await detail.locator('li').all()) await expect(probe).toBeVisible();
    }
    await summary.focus();
    await page.keyboard.press('Enter');
    await expect(detail).toHaveJSProperty('open', false);
    await expect(detail.locator('.overview-summary-detail-body')).toBeHidden();
  }
  await historySummary.focus();
  await page.keyboard.press('Enter');
  await expect(history).toHaveJSProperty('open', false);
  await expect(mean).not.toContainText('Live probe');
}

async function expectSelectiveBackupGuide(page, name) {
  const protection = page.getByRole('region', { name: 'Data Protection', exact: true });
  await expect(protection.locator('[data-style-guide-backup]')).toHaveCount(4);
  await expect(protection.locator('[data-style-guide-backup-key]')).toHaveCount(3);
  await expect(protection).toContainText('Restore preview');
  await expect(protection).toContainText('2 rows could not be classified and were kept as-is');
  await expect(protection.locator('[data-style-guide-backup-key="ready"]')).toContainText('Recovery files contain plaintext key material');
  await expect(protection.locator('[data-style-guide-backup-key="awaiting-ack"]')).toContainText('awaiting the Owner’s explicit acknowledgement');
  await expect(protection.locator('[data-style-guide-backup-key="recovery-required"]')).toContainText('No key guessing or plaintext fallback.');
  // Capture the whole section, including the restore evidence below the four
  // choice/state examples; top-of-page and chart baselines remain independent.
  // Exact ab377aac HTML/CSS, prepared Chromium and this freeze procedure measured these phases.
  const phase = { desktop: 40 / 64, mobile: 57 / 64, tablet: 17 / 64 }[name];
  const capture = await stabilizeStyleGuideCaptureOrigin(protection, phase);
  try {
    await test.info().attach(`data-protection-origin-${name}`, { body: JSON.stringify(capture.evidence), contentType: 'application/json' });
    await expectVisualComparison(protection, 'visual:style-guide:data-protection', `style-guide-data-protection-${name}.png`, {
      animations: 'disabled',
      maxDiffPixelRatio: 0.005
    });
  } finally { await capture.restore(); }
}

async function expectReportsGuide(page, name) {
  const reports = page.getByRole('region', { name: 'Deterministic Reports', exact: true });
  await expect(reports).toHaveAttribute('aria-labelledby', 'sg-reports-title');
  await expect(reports.locator('.reports-enclosure-context')).toHaveCount(0);
  const timeframe = reports.getByLabel('Timeframe', { exact: true });
  await expect(timeframe).toHaveValue('custom');
  expect(await timeframe.locator('option').evaluateAll(options => options.map(option => option.value)))
    .toEqual(['3', '7', '14', '30', '90', '365', 'custom']);
  const rangeControls = reports.locator('.reports-range-controls');
  expect(await rangeControls.evaluate(element => element.parentElement.firstElementChild === element)).toBe(true);
  await expect(rangeControls.locator('#reports-custom-range')).toBeVisible();
  await expect(rangeControls.getByLabel('Start date', { exact: true })).toHaveValue('2026-07-01');
  await expect(rangeControls.getByLabel('End date', { exact: true })).toHaveValue('2026-07-10');
  await expect(rangeControls).toBeVisible();
  const switches = reports.locator('.reports-section-choices input[type="checkbox"].switch-input[role="switch"]');
  await expect(switches).toHaveCount(11);
  const weekly = reports.locator('#sg-weekly-history');
  await weekly.locator('summary').focus();
  await page.keyboard.press('Enter');
  await expect(weekly.locator('.reports-ref-toggle')).toBeVisible();
  await expect(weekly.locator('.reports-weekly-running')).toContainText('Generating weekly report for Example enclosure');
  await expect(weekly.getByRole('heading', { name: 'Three months ago' })).toBeVisible();
  const gaps = weekly.getByRole('region', { name: 'Recorded instrumentation gaps' });
  await expect(gaps.getByRole('listitem')).toContainText('One month ago · outbox_quota · 1 marker · 2026-11-03T13:00:00.000Z');
  await expect(weekly).toContainText('93% coverage');
  await expect(weekly).toContainText('Sensor history unavailable.');
  await page.keyboard.press('Enter');
  await expect(weekly).toHaveJSProperty('open', false);
  const sections = reports.locator('#sg-reports-sections-disclosure');
  const sectionsSummary = sections.locator(':scope > summary');
  const sectionsCount = sections.locator('.reports-sections-count');
  await expect(sections).toHaveCount(1);
  await expect(sections).toHaveJSProperty('open', false);
  await expect(sectionsCount).toHaveText('11/11 selected');
  await expect(sectionsCount).toBeVisible();
  await expect(sectionsCount).toHaveAttribute('aria-live', 'polite');
  await expect(sectionsCount).toHaveAttribute('aria-atomic', 'true');
  await expect(sections.locator('legend')).toHaveClass('visually-hidden');
  await expect(sections.locator('legend')).toHaveText('Include sections');
  for (const control of await switches.all()) await expect(control).toBeHidden();
  await sectionsSummary.focus();
  await expect(sectionsSummary).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(sections).toHaveJSProperty('open', true);
  for (const control of await switches.all()) {
    await expect(control).toBeVisible();
    await expect(control).toBeChecked();
  }
  expect(await switches.evaluateAll(inputs => inputs.map(input => input.labels[0].querySelector('span').textContent)))
    .toEqual(['Targets', 'Schedules', 'Residents', 'Care profiles', 'Notes', 'Weights', 'Resident lengths', 'Sensors', 'Plants', 'Cleanup crew', 'Substrate']);
  await expect(reports.locator('.reports-section-choices .switch-state[aria-hidden="true"]')).toHaveCount(11);
  const sensors = reports.getByRole('switch', { name: 'Sensors', exact: true }), notes = reports.getByRole('switch', { name: 'Notes', exact: true });
  await expect(sensors).toBeChecked();
  await expect(notes).toBeChecked();
  await sensors.focus();
  await page.keyboard.press('Space');
  await expect(sensors).not.toBeChecked();
  await expect(notes).toBeChecked();
  await expect(sectionsCount).toHaveText('10/11 selected');
  expect(await sensors.evaluate(input => getComputedStyle(input.parentElement.querySelector('.switch-state'), '::after').content)).toBe('"Off"');
  await page.keyboard.press('Space');
  await expect(sensors).toBeChecked();
  await expect(sectionsCount).toHaveText('11/11 selected');
  await notes.focus();
  await page.keyboard.press('Space');
  await expect(notes).not.toBeChecked();
  await expect(sensors).toBeChecked();
  await expect(sectionsCount).toHaveText('10/11 selected');
  await page.keyboard.press('Space');
  await expect(notes).toBeChecked();
  await expect(sectionsCount).toHaveText('11/11 selected');
  await expect(reports.locator('.reports-source-status [data-report-source-state="partial"]')).toHaveText('Partial evidence');
  await expect(reports.locator('.reports-source-status [data-report-source-state="unavailable"]')).toHaveText('Unavailable');
  await expect(reports.locator('.reports-section-inventory, .reports-details, .reports-section-text, .reports-markdown-text, .reports-saved-change, .reports-table-scroll')).toHaveCount(0);
  await expect(reports).not.toContainText('Saved configuration changes');
  await expect(reports).not.toContainText('Full report details');
  await expect(reports).not.toContainText('Complete Markdown');
  await expect(reports).toContainText('Monitoring support, not veterinary advice.');
  await expect(reports.locator('#sg-report-estimate, #reports-generation-help')).toHaveCount(0);
  await expect(reports).not.toContainText(/About \d/);
  await expect(reports.getByRole('button', { name: 'Generate report', exact: true })).not.toHaveAttribute('aria-describedby');
  expect(await reports.locator('[aria-describedby]').evaluateAll(fields => fields.flatMap(field =>
    field.getAttribute('aria-describedby').split(/\s+/).filter(id => !document.getElementById(id))))).toEqual([]);
  await expect(reports.locator('#sg-report-recovery-warning')).toHaveText('The earlier report may still finish or already be saved. A new report will not stop it and may replace the saved report.');
  const acknowledgment = reports.getByRole('checkbox', { name: 'I understand and want to generate another report.', exact: true });
  await expect(acknowledgment).not.toHaveAttribute('role');
  await expect(acknowledgment).not.toHaveClass(/switch-input/);
  await expect(reports).not.toContainText('Large ranges can take several minutes');
  await expect(reports).not.toContainText('without starting another request');
  await expect(reports).not.toContainText('The earlier request may still be running');
  await expect(reports).not.toContainText('Starting another report does not cancel it');
  await expect(reports).toContainText('Ambient evidence, not an animal-enclosure assessment.');
  await expect(reports.getByRole('region', { name: 'Example upper ledge Air temperature', exact: true })).toContainText('20.4 h');
  await expect(reports.getByRole('region', { name: 'Example room reference Relative humidity', exact: true })).toContainText('Not measured');
  await expect(reports.locator('.reports-snapshot-label')).toHaveText('Saved snapshot · 2026-07-10T12:00:01Z. Not live data.');
  await expect(reports.locator('.reports-error')).toContainText('This attempt did not replace the saved report.');
  await expect(reports.locator('.reports-error .evidence-meta')).toHaveText('Error code: REPORT_SAVE_FAILED.');
  await expect(reports.locator('.reports-targets')).toContainText('Not configured');
  const configuredWordsWhole = await reports.locator('.reports-summary-values dd').evaluateAll(values => values
    .filter(value => value.textContent === 'Not configured').every(value => {
      const range = document.createRange();
      range.setStart(value.firstChild, 4);
      range.setEnd(value.firstChild, value.textContent.length);
      return range.getClientRects().length === 1;
    }));
  expect(configuredWordsWhole, 'Target availability words remain readable without breaking inside configured').toBe(true);
  const progress = reports.locator('.reports-progress');
  await expect(progress).toHaveCount(5);
  await expect(reports.locator('progress')).toHaveCount(0);
  const waiting = progress.filter({ has: page.getByRole('progressbar', { name: 'Example waiting report progress', exact: true }) });
  await expect(waiting).toHaveAttribute('data-state', 'waiting');
  await expect(waiting.getByRole('status')).toHaveText('Preparing report…');
  await expect(waiting.getByRole('progressbar')).not.toHaveAttribute('aria-valuenow');
  await expect(waiting.getByRole('progressbar')).toHaveAttribute('aria-valuetext', 'Preparing report…');
  await expect(waiting.locator('.reports-progress-fill')).toHaveCSS('opacity', '0.5');
  const confirmed = progress.filter({ has: page.locator('[aria-valuenow="10"], [aria-valuenow="84"], [aria-valuenow="94"]') });
  await expect(confirmed).toHaveCount(3);
  await expect(confirmed.first().getByRole('status')).toHaveText('Reading enclosure history');
  await expect(confirmed.first().locator('.reports-progress-message')).toContainText('Jul 9, 2026');
  await expect(confirmed.nth(1).getByRole('status')).toHaveText('Calculating report…');
  await expect(confirmed.last().getByRole('status')).toHaveText('Preparing and saving report…');
  const complete = progress.filter({ has: page.getByRole('progressbar', { name: 'Example saved report progress', exact: true }) });
  await expect(complete).toHaveAttribute('data-state', 'complete');
  await expect(complete.getByRole('status')).toHaveText('Report ready');
  await expect(complete.locator('.reports-progress-check')).toHaveText('✓');
  await expect(complete.locator('.reports-progress-check')).toHaveAttribute('aria-hidden', 'true');
  await expect(complete.locator('.reports-progress-check')).toBeVisible();
  await expect(complete.locator('.chart-state-spinner')).toBeHidden();
  await expect(progress.locator('[aria-valuenow="100"]')).toHaveCount(1);
  expect((await progress.locator('.reports-progress-message').allTextContents()).join(' ')).not.toMatch(/rows|work items|Stage \d/);
  await expect(progress.locator('.reports-progress-numbers strong')).toHaveText(['—', '10%', '84%', '94%', '100%']);
  await expect(progress.locator('.reports-progress-numbers > span')).toHaveText(['0s elapsed', '12s elapsed', '1m 2s elapsed', '1m 8s elapsed', '1m 10s elapsed']);
  for (const [index, value] of [null, '10', '84', '94', '100'].entries()) {
    const example = progress.nth(index);
    const bar = example.getByRole('progressbar');
    await expect(example).toHaveAttribute('data-state', value === null ? 'waiting' : value === '100' ? 'complete' : 'confirmed');
    await expect(bar).toHaveAttribute('aria-valuemin', '0');
    await expect(bar).toHaveAttribute('aria-valuemax', '100');
    if (value !== null) {
      await expect(bar).toHaveAttribute('aria-valuenow', value);
      await expect(bar).toHaveAttribute('aria-valuetext', new RegExp(`^${value}% · `));
    }
    await expect(bar).toHaveAttribute('aria-live', 'off');
    await expect(example.locator('.reports-progress-numbers')).toHaveAttribute('aria-live', 'off');
    await expect(example.getByRole('status')).toHaveCount(1);
    await expect(example.getByRole('status')).toHaveAttribute('aria-live', 'polite');
    await expect(example.getByRole('status')).toHaveAttribute('aria-atomic', 'true');
    await expect(example.locator('.chart-state-spinner')).toHaveAttribute('aria-hidden', 'true');
    if (value !== '100') await expect(example.locator('.chart-state-spinner')).toBeVisible();
    await expect(example).not.toContainText(/About|(?:sec|min) left|remaining|ETA|Still working|Report status unavailable/i);
    const fill = await bar.locator('.reports-progress-fill').boundingBox();
    expect(fill.width / (await bar.boundingBox()).width).toBeCloseTo(value === null ? 0.01 : Number(value) / 100, 2);
    const label = await example.locator('.reports-progress-message').boundingBox();
    expect(label.width / (await bar.boundingBox()).width, 'Elapsed time never squeezes the stage into a narrow column').toBeGreaterThan(0.6);
  }
  const comparison = reports.locator('.reports-change-card');
  const measurement = comparison.locator('details');
  await expect(measurement).toHaveCount(1);
  await expect(measurement).toHaveClass('reports-info reports-measurement-details');
  await expect(measurement).toHaveJSProperty('open', false);
  await expect(measurement.locator(':scope > summary')).toHaveText('Measurement details');
  await expect(comparison.locator('.reports-coverage-notice')).toContainText('Limited time coverage.');
  await expect(comparison.locator('.reports-coverage-notice')).toContainText('Requested range: 2026-07-01 – 2026-07-10');
  await expect(comparison.locator('.reports-coverage-notice')).toContainText('Covered hours differ or are incomplete');
  await expect(comparison.locator('.reports-coverage-notice')).toBeVisible();
  expect(await comparison.locator('.reports-coverage-notice').evaluate(element => element.closest('details') === null)).toBe(true);
  expect((await comparison.locator('.reports-coverage-notice').boundingBox()).y).toBeLessThan((await measurement.boundingBox()).y);
  await expect(comparison.locator('.reports-change-endpoint time')).toHaveText(['2026-07-01', '2026-07-10']);
  for (const value of await comparison.locator('.reports-change-endpoint time, .reports-change-value, .reports-change-delta').all()) await expect(value).toBeVisible();
  const endpointMetadata = measurement.locator('.reports-endpoint-window');
  await expect(endpointMetadata).toHaveCount(2);
  for (const bounds of await endpointMetadata.all()) await expect(bounds).toBeHidden();
  await expect(measurement.locator('.reports-comparison-dates')).toBeHidden();
  const sampleCounts = measurement.getByText('75% coverage · 9 h supported of 12 h · 12 samples', { exact: true });
  await expect(sampleCounts).toBeHidden();
  await measurement.locator(':scope > summary').focus();
  await page.keyboard.press('Enter');
  await expect(measurement).toHaveJSProperty('open', true);
  await expect(endpointMetadata).toHaveText(['2026-07-01T00:00:00.000Z – 2026-07-02T00:00:00.000Z',
    'Partial date · 2026-07-10T00:00:00.000Z – 2026-07-10T12:00:00.000Z']);
  for (const bounds of await endpointMetadata.all()) await expect(bounds).toBeVisible();
  await expect(measurement).toContainText('Partial date · 2026-07-10T00:00:00.000Z – 2026-07-10T12:00:00.000Z');
  await expect(measurement).toContainText('50% coverage · 12 h supported of 24 h · 10 samples');
  await expect(sampleCounts).toBeVisible();
  await expect(measurement).toContainText('75% coverage · 9 h supported of 12 h · 12 samples');
  await expect(measurement.locator('.reports-comparison-dates')).toHaveText('1 comparable of 9 expected complete dates · 2 supported windows');
  await expect(measurement.locator('.reports-comparison-dates')).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(measurement).toHaveJSProperty('open', false);
  for (const bounds of await endpointMetadata.all()) await expect(bounds).toBeHidden();
  await expect(sampleCounts).toBeHidden();
  await expect(measurement.locator('.reports-comparison-dates')).toBeHidden();
  await expect(comparison.locator('.reports-coverage-notice')).toBeVisible();
  await expect(reports.locator('.reports-changes > .reports-change-group').last()).toContainText('Room reference');
  await expect(reports.locator('.reports-changes > .reports-change-group').last()).toContainText('Not measured · Not configured');
  const disclosures = reports.locator('.reports-info');
  await expect(disclosures).toHaveCount(3);
  const generalDisclosures = reports.locator('.reports-info:not(.reports-measurement-details)');
  await expect(generalDisclosures).toHaveCount(2);
  await expect(generalDisclosures.locator(':scope > summary')).toHaveText(['About saved targets', 'About climate comparisons']);
  for (const control of [
    sectionsSummary,
    ...await disclosures.locator(':scope > summary').all(),
    ...await reports.locator('.reports-section-choices .form-check').all(),
    timeframe,
    rangeControls.getByLabel('Start date', { exact: true }),
    rangeControls.getByLabel('End date', { exact: true }),
    reports.getByRole('button', { name: 'Generate report', exact: true }),
    reports.getByRole('button', { name: 'Download Markdown (.md)', exact: true }),
    reports.getByRole('button', { name: 'Reload saved report', exact: true }),
    reports.getByRole('button', { name: 'Use selected enclosure: Example enclosure', exact: true })
  ]) {
    expect((await control.boundingBox()).height, 'Reports actions and disclosure retain 44px touch targets').toBeGreaterThanOrEqual(44);
  }
  for (const disclosure of await generalDisclosures.all()) {
    await expect(disclosure).toHaveJSProperty('open', false);
    const summary = disclosure.locator(':scope > summary');
    await summary.focus();
    await expect(summary).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(disclosure).toHaveJSProperty('open', true);
    await expect(disclosure.locator('p')).toBeVisible();
    await page.keyboard.press('Enter');
    await expect(disclosure).toHaveJSProperty('open', false);
  }
  await sectionsSummary.focus();
  await page.keyboard.press('Enter');
  await expect(sections).toHaveJSProperty('open', false);
  await expect(sectionsCount).toHaveText('11/11 selected');
  await expect(sectionsCount).toBeVisible();
  for (const control of await switches.all()) await expect(control).toBeHidden();
  await reports.getByRole('button', { name: 'Download Markdown (.md)', exact: true }).focus();
  await expect(reports.getByRole('button', { name: 'Download Markdown (.md)', exact: true })).toBeFocused();
  expect(await reports.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  // Complete named widget: saved snapshot, waiting/confirmed/saved progress, safety, targets and limited comparisons.
  // No viewport crop, mask, relaxed pixel threshold or unrelated golden update is used.
  // The added camera example changes Reports' document origin, not its contents or geometry.
  // Replaying a2cd4c1c06f9 HTML/CSS with this font/freeze procedure reproduced all three
  // existing goldens pixel-for-pixel at these measured phases. Preserve that raster origin with
  // the same subject-invariance check used for Data Protection and Keeper, then restore flow.
  const phase = { desktop: 3 / 64, mobile: 57 / 64, tablet: 2 / 64 }[name];
  const capture = await stabilizeStyleGuideCaptureOrigin(reports, phase);
  try {
    await test.info().attach(`reports-origin-${name}`, { body: JSON.stringify(capture.evidence), contentType: 'application/json' });
    await expectVisualComparison(reports, 'visual:style-guide:reports', `style-guide-reports-${name}.png`, {
      animations: 'disabled',
      maxDiffPixelRatio: 0.005
    });
    const finalCapture = test.info().outputPath(`reports-final-${name}.png`);
    await reports.screenshot({ path: finalCapture, animations: 'disabled' });
    await test.info().attach(`reports-final-${name}`, { path: finalCapture, contentType: 'image/png' });
  } finally { await capture.restore(); }
}

async function expectKeeperGuide(page, name) {
  const keeper = page.getByRole('region', { name: 'Keeper AI', exact: true });
  for (const heading of [keeper.locator('#sg-keeper-title'), keeper.locator('#keeper-ai-settings-section > h3')]) {
    const icon = heading.locator('[data-icon="keeper-ai"]'), svg = icon.locator('svg');
    await expect(icon).toHaveAttribute('aria-hidden', 'true');
    await expect(svg).toHaveAttribute('aria-hidden', 'true');
    await expect(svg).toHaveAttribute('focusable', 'false');
    const dimensions = await svg.evaluate(element => {
      const style = getComputedStyle(element), heading = getComputedStyle(element.closest('h2, h3'));
      return { width: parseFloat(style.width), height: parseFloat(style.height), font: parseFloat(heading.fontSize),
        color: style.stroke, headingColor: heading.color, fill: style.fill, cap: style.strokeLinecap, join: style.strokeLinejoin };
    });
    expect(dimensions.width).toBeCloseTo(dimensions.font * 1.15, 1);
    expect(dimensions.height).toBeCloseTo(dimensions.font * 1.15, 1);
    expect(dimensions.color).toBe(dimensions.headingColor);
    expect(dimensions.fill).toBe('none');
    expect(dimensions.cap).toBe('round');
    expect(dimensions.join).toBe('round');
    const lineHeights = await heading.evaluate(element => {
      const icon = element.querySelector('[data-icon="keeper-ai"]'), replacement = document.createElement('span');
      replacement.className = 'icon ph ph-robot';
      const current = element.getBoundingClientRect().height;
      icon.replaceWith(replacement);
      const previous = element.getBoundingClientRect().height;
      replacement.replaceWith(icon);
      return { current, previous };
    });
    expect(lineHeights.current, 'The sprout must not increase the existing heading line box').toBe(lineHeights.previous);
  }
  await expect(keeper).toContainText('AI can make mistakes. Check important findings against the evidence.');
  await expect(keeper).toContainText('Monitoring support, not veterinary advice.');
  const conversationLimits = keeper.locator('.keeper-followup > details > p');
  await expect(keeper.locator('.keeper-followup > p.evidence-meta')).toHaveText('Notes excluded.');
  await expect(keeper).not.toContainText('follow-ups remaining');
  await expect(keeper).not.toContainText('of 10');
  await expect(conversationLimits).toHaveText('1048576 input-token / 2000 output-token limit · 30 minutes idle / 120 minutes total.');
  await expect(keeper).not.toContainText('16,000 input-token');
  await expect(keeper).not.toContainText('2,000 output-token');
  const enabled = keeper.locator('#sg-keeper-enabled');
  await expect(enabled).toBeDisabled();
  await expect(enabled).not.toBeChecked();
  await expect(enabled).toHaveAttribute('aria-describedby', 'sg-keeper-enable-help');
  await expect(keeper.locator('#sg-keeper-enable-help')).toHaveText('Test the saved model before enabling Keeper AI.');
  const enableError = keeper.locator('#sg-keeper-enable-error');
  await expect(enableError).toHaveAttribute('role', 'alert');
  await expect(enableError).toHaveAttribute('aria-atomic', 'true');
  await expect(enableError).toHaveText('Keeper AI could not be enabled. Test the saved model first.');
  await expect(enableError.locator('details')).toHaveCount(0);
  await expect(keeper.getByRole('region', { name: 'Model test failure example' })).toContainText('Response validation failed.');
  const evidence = keeper.locator('.keeper-finding details > summary');
  await evidence.focus();
  await page.keyboard.press('Enter');
  await expect(keeper.locator('.keeper-finding details')).toHaveJSProperty('open', true);
  await expect(keeper.locator('.keeper-finding')).toContainText('uncalibrated, not a measured probability');
  await page.keyboard.press('Enter');
  await expect(keeper.locator('.keeper-finding details')).toHaveJSProperty('open', false);
  const sources = keeper.locator('details').filter({ has: page.locator('summary', { hasText: 'Approved source views' }) });
  await sources.locator('summary').focus();
  await page.keyboard.press('Enter');
  await expect(sources.locator('.keeper-fact')).toContainText('Evening coverage: incomplete');
  await page.keyboard.press('Enter');
  expect(await keeper.evaluate(root => root.scrollWidth <= root.clientWidth)).toBe(true);
  // Reports' normal-flow height can change Keeper's raster phase without changing its content.
  const phase = { desktop: 46 / 64, mobile: 50 / 64, tablet: 7 / 64 }[name];
  const capture = await stabilizeStyleGuideCaptureOrigin(keeper, phase);
  try {
    await test.info().attach(`keeper-origin-${name}`, { body: JSON.stringify(capture.evidence), contentType: 'application/json' });
    // Tight heading captures make the normal and compact glyph changes visible to the pixel gate.
    await expectVisualComparison(keeper.locator('.keeper-heading'), 'visual:style-guide:keeper-heading', `style-guide-keeper-heading-${name}.png`, { animations: 'disabled' });
    await expectVisualComparison(keeper.locator('#keeper-ai-settings-section > h3'), 'visual:style-guide:keeper-settings-heading', `style-guide-keeper-settings-heading-${name}.png`, { animations: 'disabled' });
    await expectVisualComparison(keeper, 'visual:style-guide:keeper-section', `style-guide-keeper-${name}.png`, { animations: 'disabled', maxDiffPixelRatio: 0.005 });
    const finalCapture = test.info().outputPath(`keeper-final-${name}.png`);
    await keeper.screenshot({ path: finalCapture, animations: 'disabled' });
    await test.info().attach(`keeper-final-${name}`, { path: finalCapture, contentType: 'image/png' });
  } finally { await capture.restore(); }
}

for (const [name, width, height] of [['desktop', 1280, 900], ['mobile', 390, 844], ['tablet', 700, 900]]) {
  test(`Reports-only style guide ${name}`, async ({ page }) => {
    await openStableStyleGuide(page, { width, height }, captureBounds[name]);
    await expectReportsGuide(page, name);
  });
}

test('style guide desktop baseline', async ({ page }) => {
  await openStableStyleGuide(page, { width: 1280, height: 900 }, captureBounds.desktop);
  await expect(page.getByRole('heading', { name: 'Gaia Terrarium Tracker Style Guide' })).toBeVisible();
  const heroMark = page.locator('.style-guide-hero-mark');
  await expect(heroMark).toHaveAttribute('src', '/assets/brand/gaia-full.svg');
  await expect(heroMark).toHaveAttribute('width', '160');
  await expect(heroMark).toHaveAttribute('height', '160');
  const identity = page.locator('.style-guide-identity');
  await expect(identity.getByRole('link', { name: 'Gaia — Overview' })).toHaveAttribute('href', '/?tab=tab-overview');
  await expect(identity.locator('.style-guide-identity-sample')).toHaveCount(3);
  await expect(identity.locator('img')).toHaveCount(5);
  await expect(identity.locator('img[src="/assets/brand/gaia-full.svg"]')).toHaveCount(1);
  await expect(identity.locator('img[src="/assets/brand/gaia-compact.svg"]')).toHaveCount(3);
  await expect(identity.locator('img[src="/assets/brand/gaia-micro.svg"]')).toHaveCount(1);

  const identityImages = [
    ['.style-guide-identity-sample-full .style-guide-identity-stage > img', '/assets/brand/gaia-full.svg', 192],
    ['.style-guide-identity-sample-compact .style-guide-identity-stage > img', '/assets/brand/gaia-compact.svg', 160],
    ['.style-guide-identity-sizes span:nth-child(1) img', '/assets/brand/gaia-compact.svg', 64],
    ['.style-guide-identity-sizes span:nth-child(3) img', '/assets/brand/gaia-micro.svg', 16]
  ];
  for (const [selector, src, size] of identityImages) {
    const image = identity.locator(selector);
    await expect(image).toHaveAttribute('src', src);
    await expect(image).toHaveAttribute('width', String(size));
    await expect(image).toHaveAttribute('height', String(size));
    await expect(image).toHaveJSProperty('width', size);
    await expect(image).toHaveJSProperty('height', size);
    await expect(image).toHaveCSS('width', `${size}px`);
    await expect(image).toHaveCSS('height', `${size}px`);
  }
  const chartStates = page.locator('[data-style-guide-chart-states]');
  for (const state of ['loading', 'refreshing', 'empty', 'unavailable', 'partial', 'error']) {
    await expect(chartStates.locator(`[data-chart-state="${state}"]`)).toHaveCount(1);
  }
  const chartWorkspaceStatus = page.locator('[data-style-guide-chart-status]');
  await expect(chartWorkspaceStatus).toHaveAttribute('aria-live', 'polite');
  await expect(chartWorkspaceStatus).toHaveAttribute('aria-atomic', 'true');
  await expect(chartStates.getByRole('button', { name: '↻ Retry' })).toHaveClass(/secondary/);
  await expect(chartStates.locator('[data-chart-state-layer][role="status"], [data-chart-state-layer][aria-live]')).toHaveCount(0);
  await expectVisualComparison.soft(chartStates, 'visual:style-guide:chart-states-desktop', 'style-guide-chart-states-desktop.png', {
    animations: 'disabled',
    maxDiffPixelRatio: 0.005
  });
  await page.evaluate(() => window.scrollTo(0, 0));
  await expectVisualComparison(page, 'visual:style-guide:page-desktop', 'style-guide-desktop.png', {
    fullPage: false,
    maxDiffPixelRatio: 0.005,
    animations: 'disabled'
  });
  await expectSelectiveBackupGuide(page, 'desktop');
  await expectReportsGuide(page, 'desktop');
  await expectKeeperGuide(page, 'desktop');
});

test('style guide mobile baseline', async ({ page }) => {
  await openStableStyleGuide(page, { width: 390, height: 844 }, captureBounds.mobile);
  await expectVisualComparison.soft(page.locator('[data-style-guide-chart-states]'), 'visual:style-guide:chart-states-mobile', 'style-guide-chart-states-mobile.png', {
    animations: 'disabled',
    maxDiffPixelRatio: 0.005
  });
  await page.evaluate(() => window.scrollTo(0, 0));
  await expectVisualComparison(page, 'visual:style-guide:page-mobile', 'style-guide-mobile.png', {
    fullPage: false,
    maxDiffPixelRatio: 0.005,
    animations: 'disabled'
  });
  await expectSelectiveBackupGuide(page, 'mobile');
  await expectReportsGuide(page, 'mobile');
  await expectKeeperGuide(page, 'mobile');
});

test('style guide tablet baseline', async ({ page }) => {
  await openStableStyleGuide(page, { width: 700, height: 900 }, captureBounds.tablet);
  await expectVisualComparison.soft(page.locator('[data-style-guide-chart-states]'), 'visual:style-guide:chart-states-tablet', 'style-guide-chart-states-tablet.png', {
    animations: 'disabled',
    maxDiffPixelRatio: 0.005
  });
  await page.evaluate(() => window.scrollTo(0, 0));
  await expectVisualComparison(page, 'visual:style-guide:page-tablet', 'style-guide-tablet.png', {
    fullPage: false,
    maxDiffPixelRatio: 0.005,
    animations: 'disabled'
  });
  await expectSelectiveBackupGuide(page, 'tablet');
  await expectReportsGuide(page, 'tablet');
  await expectKeeperGuide(page, 'tablet');
});

for (const [name, viewport] of [
  ['desktop', { width: 1280, height: 900 }],
  ['mobile', { width: 390, height: 844 }],
  ['tablet', { width: 700, height: 900 }]
]) {
  test(`Reports style guide ${name} coverage`, async ({ page }) => {
    await openStableStyleGuide(page, viewport, captureBounds[name]);
    await expectReportsGuide(page, name);
  });
  test(`keeper style guide ${name} coverage`, async ({ page }) => {
    await openStableStyleGuide(page, viewport, captureBounds[name]);
    await expectKeeperGuide(page, name);
  });
}

async function expectGuideExamples(page) {
  const download = 'Create & download';
  const prepare = 'Prepare to copy';
  const states = [
    ['idle', download, prepare, false],
    ['preparing', 'Preparing backup…', prepare, true],
    ['downloading', 'Downloading…', prepare, true],
    ['source', download, 'Preparing source…', true],
    ['restored', download, prepare, false]
  ];
  const normal = page.locator('[data-style-guide-backup="normal"]');
  const picker = normal.getByRole('combobox', { name: 'Example state', exact: true });
  const row = normal.locator('[data-guide-action]');
  await expect(row).toHaveCount(1);
  await expect(picker.locator('option')).toHaveCount(states.length);
  await expect(normal.getByRole('switch')).toHaveCount(8);
  for (const [state, primary, secondary, busy] of states) {
    await picker.selectOption(state);
    await expect(normal.getByRole('heading', { name: 'In this backup Experimental' })).toBeVisible();
    await expect(row).toHaveAttribute('data-guide-action', state);
    await expect(row).toHaveAttribute('aria-busy', String(busy));
    await expect(normal.getByRole('switch', { name: 'Fern enclosure' })).toBeEnabled({ enabled: !busy });
    await expect(normal.locator('#sg-backup-export-progress')).toBeVisible({ visible: state === 'restored' });
    for (const [role, label] of [['primary', primary], ['secondary', secondary]]) {
      const button = row.locator(`button.${role}`);
      await expect(button).toHaveAccessibleName(label);
      await expect(button).toHaveAccessibleDescription(/^Experimental /);
      await expect(button).toBeEnabled({ enabled: !busy });
      await expect(button.locator('.experimental-badge')).toHaveCount(0);
    }
  }
  await expect(page.locator('#sg-backup-export-progress')).toContainText('Backup unavailable.');
  await picker.selectOption('idle');
  const room = normal.getByRole('switch', { name: 'Room Reference' });
  await room.press('Space');
  await expect(room).not.toBeChecked();
  await expect(normal.getByRole('status')).toContainText('1 of 2 zones selected');
  await room.press('Space');
  await expect(normal.getByRole('status')).toContainText('2 of 2 zones selected');
  await expect(page.locator('.backup-destination-state-grid [role="listitem"]')).toHaveCount(12);
  await expect(page.locator('.backup-health-state-grid [role="listitem"]')).toHaveCount(5);
  const fleet = page.getByRole('region', { name: 'Fleet review across enclosures' });
  await expect(fleet.locator('.fleet-review-item-meta .fleet-review-pill')).toHaveText(['Source fault', 'Acute', 'Sustained']);
  await expect(fleet.getByText('Reviewed items', { exact: false })).toBeVisible();
  const probes = page.getByRole('group', { name: 'Basking zone probes' });
  await expect(probes).toHaveAccessibleDescription(/Choose probes manually\..*SHT31 probes measure air temperature and humidity, not surface temperature\./);
  await expect(probes.getByRole('checkbox', { name: 'Lower ledge' })).not.toBeChecked();
  await expect(probes.getByRole('checkbox', { name: 'Upper ledge · Unavailable (saved selection)' })).toBeChecked();
  await expect(page.getByRole('button', { name: 'Retry probe list' })).toBeVisible();
}

test('style guide interactive shell components', async ({ page }) => {
  await openStableStyleGuide(page, { width: 1280, height: 900 }, captureBounds.desktop);
  await expectGuideExamples(page);
  const composition = await page.evaluate(() => {
    const ids = [...document.querySelectorAll('[id]')].map(node => node.id);
    const labels = ['sg-weight-title', 'sg-weight-targets-title', 'sg-length-title', 'sg-notes-title', 'sg-tooltip-title', 'sg-day-notes-title'];
    const peers = [...document.querySelectorAll('main > section')].map(node => node.getAttribute('aria-labelledby')).filter(label => labels.includes(label));
    const names = [...document.querySelectorAll('section[aria-label], section[aria-labelledby]')].map(node => node.getAttribute('aria-label') || node.getAttribute('aria-labelledby').split(/\s+/).map(id => document.getElementById(id)?.textContent.trim()).join(' '));
    return { unnamedSections: document.querySelectorAll('section:not([aria-label]):not([aria-labelledby])').length, duplicateIds: ids.filter((id, index) => ids.indexOf(id) !== index), duplicateSectionNames: names.filter((name, index) => names.indexOf(name) !== index), labels, peers,
      counts: labels.map(label => document.querySelectorAll(`section[aria-labelledby="${label}"]`).length) };
  });
  await expect(page.getByRole('main')).toHaveCount(1);
  await expect(page.locator('section:not(main section)')).toHaveCount(0);
  await expect(page.locator('main')).not.toContainText('Backup & Restore (Blue Whale)');
  const experiments = page.locator('main section[aria-labelledby="sg-experimental-title"]');
  await expect(experiments.locator(':scope > .section-desc')).toHaveText([
    'Installation-wide. Saving starts immediately.',
    'Only Owners can change these switches. Unknown or unverified settings block new work.'
  ]);
  const backup = experiments.locator('[role="switch"][aria-labelledby="sg-experimental-backup-label"]');
  await expect(backup).toBeVisible();
  await expect(backup).toBeDisabled();
  await expect(backup).toHaveAccessibleName('Backup & Restore');
  await expect(backup).toHaveAccessibleDescription('Couldn’t confirm the change. Reload to check.');
  expect(composition.duplicateIds).toEqual([]);
  expect(composition.unnamedSections).toBe(0);
  expect(composition.duplicateSectionNames).toEqual([]);
  expect(composition.counts).toEqual(composition.labels.map(() => 1));
  // Every feature is a sibling, never part of another feature's example/grid.
  expect(composition.peers).toEqual(composition.labels);

  const openModalButton = page.getByRole('button', { name: 'Open reusable modal' });
  await openModalButton.scrollIntoViewIfNeeded();
  await openModalButton.click();
  await expect(page.getByRole('dialog', { name: 'Reusable modal' })).toBeVisible();
  await page.getByRole('button', { name: 'Done' }).click();
  await expect(page.locator('#style-guide-modal')).toBeHidden();

  await page.evaluate(() => { window.showConfirmDialog({ title: 'Discard unsaved edits?', message: 'Your saved records remain unchanged.', confirmLabel: 'Discard', cancelLabel: 'Cancel' }); });
  await expect(page.getByRole('dialog', { name: 'Discard unsaved edits?' })).toBeVisible();
  await page.locator('#system-dialog-modal').getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.locator('#system-dialog-modal')).toBeHidden();

});
