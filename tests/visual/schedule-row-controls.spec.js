const { expect, test } = require('@playwright/test');

// PB-02c guard: in the Environmental Setup schedule tables every data-entry control in a row
// shares one rendered height, and a label longer than its input truncates with an ellipsis
// instead of clipping mid-word. The real tables live in Settings and are not rendered on
// `/style-guide`, so this injects a minimal fixture that mirrors the exact row markup and
// class names produced by public/app/features/settings/baseline.js. `/style-guide` loads the
// served public/index.css, so the fixture exercises the real `.schedule-table` cascade.
const DESKTOP = { width: 1440, height: 900 };
const MOBILE = { width: 390, height: 844 };
const NARROW = { width: 320, height: 640 };

const LONG_LABEL = 'Midday Dry-Down Extended Afternoon Breeze Cycle';
const SHORT_LABEL = 'Morning fog';

// Mirrors addLightsRow, addDescRow (fogger/ventilation), and addMistRow output.
const FIXTURE = `
  <div class="settings-section glass-card" id="schedule-row-fixture">
    <div class="sub-section">
      <table class="schedule-table" id="fixture-lights">
        <thead>
          <tr><th>Label</th><th>Start</th><th>End</th><th>Max %</th><th>Chart Preview</th><th></th></tr>
        </thead>
        <tbody>
          <tr data-row="lights">
            <td><input type="text" class="input-label" value="${LONG_LABEL}"></td>
            <td><input type="time" class="input-start" required value="08:00"></td>
            <td><input type="time" class="input-end" value="10:00"></td>
            <td><input type="number" min="0" max="100" step="1" class="input-max-intensity" value="100" aria-label="Maximum intensity percent"></td>
            <td><span class="schedule-preview" aria-live="polite">24h chart: duration span 08:00-10:00</span></td>
            <td><button type="button" class="btn danger small">&times; Delete</button></td>
          </tr>
          <tr data-row="fogger">
            <td><input type="text" class="input-label" value="${SHORT_LABEL}"></td>
            <td><input type="time" class="input-start" required value="12:00"></td>
            <td><input type="time" class="input-end" value="12:30"></td>
            <td><input type="text" class="input-desc" required value="Humidity cycle"></td>
            <td><span class="schedule-preview" aria-live="polite">24h chart: duration span 12:00-12:30</span></td>
            <td><button type="button" class="btn danger small">&times; Delete</button></td>
          </tr>
          <tr data-row="ventilation">
            <td><input type="text" class="input-label" value="Night Air-Exchange"></td>
            <td><input type="time" class="input-start" required value="20:00"></td>
            <td><input type="time" class="input-end" value="20:15"></td>
            <td><input type="text" class="input-desc" required value="Venting cycle"></td>
            <td><input type="number" min="0" max="100" step="1" class="input-max-intensity" value="80" aria-label="Maximum fan intensity percent"></td>
            <td><span class="schedule-preview" aria-live="polite"></span></td>
            <td><button type="button" class="btn danger small">&times; Delete</button></td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>`;

async function openFixture(page, viewport, { html = FIXTURE, id = 'schedule-row-fixture' } = {}) {
  await page.setViewportSize(viewport);
  await page.goto('/style-guide', { waitUntil: 'networkidle' });
  await page.evaluate(async () => {
    if (document.fonts?.ready) await document.fonts.ready;
  });
  await page.evaluate(fixture => {
    const host = document.createElement('div');
    host.innerHTML = fixture;
    document.body.appendChild(host.firstElementChild);
  }, html);
  const fixture = page.locator(`#${id}`);
  await expect(fixture).toBeVisible();
  return fixture;
}

function roundedHeights(locator) {
  return locator.evaluateAll(nodes => nodes.map(node => Math.round(node.getBoundingClientRect().height)));
}

async function expectedControlHeight(page) {
  return page.evaluate(() => {
    const table = document.querySelector('#schedule-row-fixture .schedule-table');
    return parseFloat(getComputedStyle(table).getPropertyValue('--schedule-control-height'));
  });
}

test.describe('schedule row control heights', () => {
  for (const [name, viewport] of [['desktop', DESKTOP], ['mobile', MOBILE], ['narrow mobile', NARROW]]) {
    test(`every control in a schedule row shares one height at ${name} width`, async ({ page }) => {
      const fixture = await openFixture(page, viewport);
      const expected = await expectedControlHeight(page);
      expect(Number.isFinite(expected)).toBe(true);

      const rows = fixture.locator('tbody tr');
      const rowCount = await rows.count();
      expect(rowCount).toBe(3);

      for (let i = 0; i < rowCount; i += 1) {
        // Inputs/selects and the row's delete action are all controls in the row.
        const heights = await roundedHeights(rows.nth(i).locator('input, select, .btn'));
        expect(heights.length, `row ${i} has controls`).toBeGreaterThanOrEqual(4);
        expect(new Set(heights).size, `row ${i} controls share one height (${heights.join(', ')})`).toBe(1);
        expect(heights[0], `row ${i} matches the shared row-height token`).toBe(Math.round(expected));
      }
    });
  }

  test('touch-class widths keep the shared row height at or above the 44px touch minimum', async ({ page }) => {
    for (const viewport of [MOBILE, NARROW]) {
      const fixture = await openFixture(page, viewport);
      const expected = await expectedControlHeight(page);
      expect(expected).toBeGreaterThanOrEqual(44);

      const heights = await roundedHeights(fixture.locator('tbody tr').first().locator('input, select, .btn'));
      for (const height of heights) {
        expect(height).toBeGreaterThanOrEqual(44);
      }
      await page.evaluate(() => document.getElementById('schedule-row-fixture')?.remove());
    }
  });
});

test.describe('schedule row long-label truncation', () => {
  for (const [name, viewport] of [['desktop', DESKTOP], ['mobile', MOBILE], ['narrow mobile', NARROW]]) {
    test(`a long label truncates with an ellipsis, not a mid-word clip, at ${name} width`, async ({ page }) => {
      const fixture = await openFixture(page, viewport);
      const label = fixture.locator('tr[data-row="lights"] .input-label');

      // The value is intact data; only the rendering is constrained.
      await expect(label).toHaveValue(LONG_LABEL);

      const state = await label.evaluate(el => {
        const cs = getComputedStyle(el);
        return {
          textOverflow: cs.textOverflow,
          whiteSpace: cs.whiteSpace,
          overflow: cs.overflowX,
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth
        };
      });

      // The overflow is real, so this is a genuine UI width limit rather than a data problem.
      expect(state.scrollWidth, 'long label overflows its input').toBeGreaterThan(state.clientWidth);
      // Ellipsis is the required truncation affordance.
      expect(state.textOverflow).toBe('ellipsis');
      expect(state.whiteSpace).toBe('nowrap');
      expect(state.overflow).not.toBe('visible');
    });
  }

  test('a focused long label still exposes the full editable value', async ({ page }) => {
    const fixture = await openFixture(page, MOBILE);
    const label = fixture.locator('tr[data-row="lights"] .input-label');
    await label.click();
    await page.keyboard.press('End');

    await expect(label).toBeFocused();
    await expect(label).toHaveValue(LONG_LABEL);
    const scrolled = await label.evaluate(el => el.scrollLeft);
    expect(scrolled, 'focused input scrolls to reveal the caret').toBeGreaterThan(0);
  });
});

// ── Settings single-line form controls (PB-02c follow-up) ────────────────────
// Ordinary Settings text inputs (uvb-bulb, fan-desc, fan-airflow, terrarium name/camera prefix)
// had the same hard-clip defect. They now truncate with an ellipsis, while multi-line textareas
// in the same form keep wrapping.
const LONG_VALUE =
  'Lumus Pro mounted outside the front glass, angled down and slightly left to catch the basking shelf';

const SETTINGS_FORM_FIXTURE = `
  <div class="settings-section glass-card" id="settings-form-fixture">
    <div class="form-grid">
      <div class="form-group">
        <label for="fixture-uvb-bulb">UVB Bulb Type / Notes</label>
        <input type="text" id="fixture-uvb-bulb" value="${LONG_VALUE}">
      </div>
      <div class="form-group">
        <label for="fixture-temp-min">Day Temp Min (°C)</label>
        <input type="number" step="0.1" id="fixture-temp-min" value="22">
      </div>
      <div class="form-group">
        <label for="fixture-uvb-date">UVB Last Changed</label>
        <input type="date" id="fixture-uvb-date" class="custom-date-input form-full-width" value="2026-01-15">
      </div>
      <div class="form-group">
        <label for="fixture-camera-location">Camera Placement</label>
        <select id="fixture-camera-location" class="custom-select"><option>Not specified</option></select>
      </div>
      <div class="form-group full-width">
        <label for="fixture-notes">Springtails (one per line)</label>
        <textarea id="fixture-notes" rows="3">Springtail culture notes that are meant to wrap across multiple lines in this description field</textarea>
      </div>
    </div>
    <div class="form-field-sm">
      <label for="fixture-camera-prefix" class="form-label">Camera File Name Starts With:</label>
      <input type="text" id="fixture-camera-prefix" class="form-control narrow" value="${LONG_VALUE}">
    </div>
  </div>`;

function controlStyle(locator) {
  return locator.evaluate(el => {
    const cs = getComputedStyle(el);
    return {
      textOverflow: cs.textOverflow,
      whiteSpace: cs.whiteSpace,
      overflowX: cs.overflowX,
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth
    };
  });
}

test.describe('settings single-line form controls truncate with an ellipsis', () => {
  for (const [name, viewport] of [['desktop', DESKTOP], ['mobile', MOBILE], ['narrow mobile', NARROW]]) {
    test(`text inputs ellipsize and the textarea keeps wrapping at ${name} width`, async ({ page }) => {
      const fixture = await openFixture(page, viewport, { html: SETTINGS_FORM_FIXTURE, id: 'settings-form-fixture' });

      for (const selector of ['.form-group input[type="text"]', '.form-control']) {
        const input = fixture.locator(selector);
        await expect(input).toHaveValue(LONG_VALUE);
        const style = await controlStyle(input);
        expect(style.scrollWidth, `${selector} overflows its box`).toBeGreaterThan(style.clientWidth);
        expect(style.textOverflow, `${selector} uses an ellipsis`).toBe('ellipsis');
        expect(style.whiteSpace, `${selector} stays single-line`).toBe('nowrap');
        expect(style.overflowX, `${selector} clips overflow`).not.toBe('visible');
      }

      // Number/date/select share the single-line truncation contract.
      for (const selector of ['input[type="number"]', 'input[type="date"]', 'select.custom-select']) {
        const style = await controlStyle(fixture.locator(selector));
        expect(style.textOverflow, `${selector} uses an ellipsis`).toBe('ellipsis');
        expect(style.whiteSpace, `${selector} stays single-line`).toBe('nowrap');
      }

      // The multi-line description field must never be forced to nowrap or ellipsis.
      const textarea = await controlStyle(fixture.locator('textarea'));
      expect(textarea.whiteSpace, 'textarea keeps wrapping').not.toBe('nowrap');
      expect(textarea.textOverflow, 'textarea is not ellipsized').not.toBe('ellipsis');
    });
  }

  test('a focused settings text input still scrolls to the caret and stays editable', async ({ page }) => {
    const fixture = await openFixture(page, MOBILE, { html: SETTINGS_FORM_FIXTURE, id: 'settings-form-fixture' });
    const input = fixture.locator('#fixture-uvb-bulb');
    await input.click();
    await page.keyboard.press('End');

    await expect(input).toBeFocused();
    await expect(input).toHaveValue(LONG_VALUE);
    const scrolled = await input.evaluate(el => el.scrollLeft);
    expect(scrolled, 'focused input scrolls to reveal the caret').toBeGreaterThan(0);
  });
});
