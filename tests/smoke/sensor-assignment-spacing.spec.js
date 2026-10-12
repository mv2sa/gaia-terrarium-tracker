const { expect, test } = require('./smoke-server-fixture');

const VIEWPORTS = [
  { name: 'desktop', width: 1440, height: 1000 },
  { name: 'mobile', width: 390, height: 844 }
];

// DOMRect subtraction during the tray's translate animation can report a 44px
// CSS box as 43.999969482421875px. Normalize dimensions at the measurement
// boundary to 0.001px; keep the actual touch-target requirement at 44px.
function measuredDimensions({ width, height }) {
  const cssPixels = value => Math.round(value * 1000) / 1000;
  return { width: cssPixels(width), height: cssPixels(height) };
}

test('sensor hierarchy dimension normalization removes numerical noise, not undersized targets', () => {
  expect(measuredDimensions({ width: 43.999969482421875, height: 44.000030517578125 }))
    .toEqual({ width: 44, height: 44 });
  for (const undersized of [43.9, 43.99, 43.999]) {
    const dimensions = measuredDimensions({ width: undersized, height: undersized });
    expect(dimensions.width).toBeLessThan(44);
    expect(dimensions.height).toBeLessThan(44);
  }
});

test('retained controls keep the 44px touch minimum on touch-class viewports only', async ({ page }) => {
  // Native <select> does not re-flow after a post-load viewport resize in Chromium, so each
  // viewport is measured from a fresh load (the same prepared-navigation order the visual
  // suite uses). The stylesheet is correct; only the test ordering needs care.
  const injectFixture = () => page.evaluate(() => {
    const fixture = document.createElement('section');
    fixture.id = 'touch-target-fixture';
    fixture.className = 'glass-card';
    fixture.innerHTML = `
      <div class="button-row">
        <button type="button" class="btn secondary small" id="tt-small-btn">Small button</button>
        <button type="button" class="btn-close" id="tt-btn-close" aria-label="Close example">×</button>
      </div>
      <div class="settings-subpage-nav" role="group" aria-label="Settings categories">
        <button type="button" class="settings-subpage-chip" id="tt-chip" aria-current="page">Setup &amp; Hardware</button>
      </div>
      <select id="trend-comparison-select" class="custom-select compact-select" aria-label="Compare Trends with previous period"><option>None</option></select>
      <input type="range" id="tt-range" class="custom-range" min="0" max="100" value="35" step="1" aria-label="Example threshold">
      <label class="form-check" id="tt-check"><input type="checkbox" checked><span>Include sensor evidence</span></label>
      <label class="form-check form-check-sm" id="tt-check-sm"><input type="checkbox"><span>Compact evidence row</span></label>`;
    document.body.replaceChildren(fixture);
  });

  const targets = [
    { name: '.btn-close', selector: '#tt-btn-close' },
    { name: '#trend-comparison-select.compact-select', selector: '#trend-comparison-select.compact-select' },
    { name: '.settings-subpage-chip', selector: '#tt-chip' },
    { name: '.custom-range', selector: '#tt-range' },
    { name: '.form-check', selector: '#tt-check' },
    { name: '.form-check-sm', selector: '#tt-check-sm' },
    { name: '.btn.small', selector: '#tt-small-btn' }
  ];

  for (const viewport of [
    { name: 'mobile', width: 390, height: 844, touch: true },
    { name: 'narrow', width: 320, height: 900, touch: true },
    { name: 'short-landscape', width: 844, height: 390, touch: true },
    { name: 'desktop', width: 1440, height: 1000, touch: false }
  ]) {
    await page.setViewportSize(viewport);
    await page.goto('/style-guide', { waitUntil: 'networkidle' });
    await injectFixture();
    const metrics = await page.evaluate(targetList => {
      const measured = {};
      for (const { name, selector } of targetList) {
        const element = document.querySelector(selector);
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        measured[name] = {
          width: rect.width,
          height: rect.height,
          display: style.display,
          alignItems: style.alignItems,
          justifyContent: style.justifyContent,
          minWidth: Number.parseFloat(style.minWidth) || 0,
          minHeight: Number.parseFloat(style.minHeight) || 0
        };
      }
      return {
        pageOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        measured
      };
    }, targets);

    expect(metrics.pageOverflow, `${viewport.name} horizontal overflow`).toBe(false);
    for (const target of targets) {
      const control = metrics.measured[target.name];
      const dimensions = measuredDimensions(control);
      if (viewport.touch) {
        expect(control.minHeight, `${viewport.name} ${target.name} min-height`).toBe(44);
        expect(dimensions.height, `${viewport.name} ${target.name} rendered height`).toBeGreaterThanOrEqual(44);
        if (target.name === '.btn-close') {
          expect(control.minWidth, `${viewport.name} ${target.name} min-width`).toBe(44);
          expect(dimensions.width, `${viewport.name} ${target.name} rendered width`).toBeGreaterThanOrEqual(44);
          // A flex item blockifies inline-flex to flex, but the glyph must still be centered.
          expect(['inline-flex', 'flex']).toContain(control.display);
          expect(control.alignItems, `${viewport.name} ${target.name} vertical centering`).toBe('center');
          expect(control.justifyContent, `${viewport.name} ${target.name} horizontal centering`).toBe('center');
        }
      } else {
        expect(dimensions.height, `${viewport.name} ${target.name} stays compact`).toBeLessThan(44);
      }
    }
  }
});

test('sensor utility actions keep token spacing before the primary review action', async ({ page }) => {
  await page.goto('/style-guide', { waitUntil: 'networkidle' });
  await page.evaluate(() => {
    const fixture = document.createElement('section');
    fixture.id = 'sensor-assignment-spacing-fixture';
    fixture.innerHTML = `
      <div class="sensor-assignment-row-actions">
        <button type="button" class="btn secondary small">+ Assign sensor</button>
        <button type="button" class="btn secondary small">↻ Rescan</button>
      </div>
      <button type="button" class="btn primary" data-assignment-action="review-save">Review connection changes</button>`;
    document.body.replaceChildren(fixture);
  });

  for (const viewport of VIEWPORTS) {
    await page.setViewportSize(viewport);
    const metrics = await page.evaluate(() => {
      const utilities = document.querySelector('.sensor-assignment-row-actions');
      const review = document.querySelector('[data-assignment-action="review-save"].primary');
      const utilityRect = utilities.getBoundingClientRect();
      const reviewRect = review.getBoundingClientRect();
      const token = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--space-3'));
      const utilityButtons = Array.from(utilities.querySelectorAll('button'), button => {
        const rect = button.getBoundingClientRect();
        return { width: rect.width, height: rect.height };
      });
      return {
        token,
        computedMargin: Number.parseFloat(getComputedStyle(review).marginTop),
        renderedGap: reviewRect.top - utilityRect.bottom,
        overflows: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        utilityWidth: utilityRect.width,
        reviewWidth: reviewRect.width,
        parentWidth: review.parentElement.getBoundingClientRect().width,
        utilityButtons
      };
    });

    expect(metrics.token, `${viewport.name} --space-3`).toBe(12);
    expect(metrics.computedMargin, `${viewport.name} computed review margin`).toBe(12);
    expect(metrics.renderedGap, `${viewport.name} rendered utility/review gap`).toBe(12);
    expect(metrics.overflows, `${viewport.name} horizontal overflow`).toBe(false);
    if (viewport.name === 'mobile') {
      expect(metrics.reviewWidth).toBeCloseTo(metrics.parentWidth, 3);
      expect(metrics.reviewWidth).toBeGreaterThan(300);
      for (const button of metrics.utilityButtons) {
        expect(button.width).toBeCloseTo(metrics.utilityWidth, 3);
        expect(button.width).toBeGreaterThan(300);
        expect(button.height).toBeGreaterThanOrEqual(44);
      }
    }
  }
});

test('sensor Rename edit and review flows keep the Purpose direct-child rhythm', async ({ page }) => {
  await page.goto('/style-guide', { waitUntil: 'networkidle' });
  await page.evaluate(() => {
    const fixture = document.createElement('section');
    fixture.id = 'sensor-rename-spacing-fixture';
    fixture.className = 'glass-card';
    fixture.innerHTML = `
      <div class="sensor-logical-flow" data-rename-flow="edit" role="region" aria-label="Rename Basking">
        <p class="sensor-logical-kicker">Same logical series</p>
        <h4>Rename Basking</h4>
        <div class="sensor-logical-impact"><strong>What stays with it</strong><span>All history, calibration, purpose, and the current connection.</span></div>
        <label class="form-label block" for="sensor-logical-name">New display name</label>
        <input id="sensor-logical-name" type="text" class="sensor-probe-label form-full-width" maxlength="64" value="Basking" data-assignment-role="logical-name">
        <div class="sensor-assignment-row-actions"><button type="button" class="btn secondary" data-assignment-action="logical-back">Back</button><button type="button" class="btn primary" data-assignment-action="rename-review">Review rename</button></div>
      </div>
      <div class="sensor-logical-flow" data-rename-flow="review" role="region" aria-label="Review Rename Basking">
        <p class="sensor-logical-kicker">Same logical series</p>
        <h4>Rename Basking</h4>
        <div class="sensor-logical-impact"><strong>What stays with it</strong><span>All history, calibration, purpose, and the current connection.</span></div>
        <dl class="sensor-logical-review"><div><dt>Current name</dt><dd>Basking</dd></div><div><dt>New name</dt><dd>Upper basking</dd></div></dl>
        <div class="sensor-assignment-row-actions"><button type="button" class="btn secondary" data-assignment-action="logical-back">Back</button><button type="button" class="btn primary" data-assignment-action="rename-confirm">Confirm rename</button></div>
      </div>`;
    document.body.replaceChildren(fixture);
  });

  for (const viewport of [
    { name: 'desktop', width: 1440, height: 1000, mobile: false },
    { name: 'mobile', width: 390, height: 844, mobile: true },
    { name: 'narrow', width: 320, height: 800, mobile: true }
  ]) {
    await page.setViewportSize(viewport);
    const metrics = await page.evaluate(() => {
      const fixture = document.getElementById('sensor-rename-spacing-fixture');
      const rect = element => element.getBoundingClientRect();
      const visible = element => {
        const bounds = rect(element);
        const style = getComputedStyle(element);
        return bounds.width > 0 && bounds.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
      };
      const flows = Array.from(fixture.querySelectorAll('.sensor-logical-flow'), flow => {
        const children = Array.from(flow.children).filter(visible);
        const actions = flow.querySelector('.sensor-assignment-row-actions');
        return {
          name: flow.dataset.renameFlow,
          display: getComputedStyle(flow).display,
          computedGap: Number.parseFloat(getComputedStyle(flow).rowGap),
          childCount: children.length,
          gaps: children.slice(1).map((child, index) => rect(child).top - rect(children[index]).bottom),
          overflows: flow.scrollWidth > flow.clientWidth,
          width: rect(flow).width,
          actionsWidth: rect(actions).width,
          buttons: Array.from(actions.querySelectorAll('button'), button => ({
            width: rect(button).width,
            height: rect(button).height
          }))
        };
      });
      return {
        token: Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--space-3')),
        pageOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        fixtureOverflow: fixture.scrollWidth > fixture.clientWidth,
        flows
      };
    });

    expect(metrics.token, `${viewport.name} --space-3`).toBe(12);
    expect(metrics.pageOverflow, `${viewport.name} page overflow`).toBe(false);
    expect(metrics.fixtureOverflow, `${viewport.name} fixture overflow`).toBe(false);
    expect(metrics.flows.map(flow => flow.name)).toEqual(['edit', 'review']);
    for (const flow of metrics.flows) {
      expect(flow.display, `${viewport.name} ${flow.name} display`).toBe('grid');
      expect(flow.computedGap, `${viewport.name} ${flow.name} computed gap`).toBe(metrics.token);
      expect(flow.gaps, `${viewport.name} ${flow.name} adjacent gap count`).toHaveLength(flow.childCount - 1);
      for (const [index, gap] of flow.gaps.entries()) {
        expect(gap, `${viewport.name} ${flow.name} direct-child gap ${index + 1}`).toBeCloseTo(metrics.token, 3);
      }
      expect(flow.overflows, `${viewport.name} ${flow.name} overflow`).toBe(false);
      if (viewport.mobile) {
        expect(flow.actionsWidth, `${viewport.name} ${flow.name} action row width`).toBeCloseTo(flow.width, 3);
        for (const button of flow.buttons) {
          expect(button.width, `${viewport.name} ${flow.name} button width`).toBeCloseTo(flow.actionsWidth, 3);
          expect(button.height, `${viewport.name} ${flow.name} button touch target`).toBeGreaterThanOrEqual(44);
        }
      }
    }
  }
});

test('sensor readiness examples keep hierarchy and reflow at desktop and mobile', async ({ page }) => {
  const browserErrors = [];
  page.on('console', message => { if (message.type() === 'error') browserErrors.push(`console: ${message.text()}`); });
  page.on('pageerror', error => browserErrors.push(`page: ${error.message}`));
  await page.goto('/style-guide', { waitUntil: 'networkidle' });
  const section = page.getByRole('heading', { name: 'Logical sensor series' }).locator('..');
  await page.evaluate(element => document.body.replaceChildren(element), await section.elementHandle());

  for (const viewport of VIEWPORTS) {
    await page.setViewportSize(viewport);
    await expect(section).toBeVisible();
    await expect(section.getByText('V9 read-only', { exact: true })).toBeVisible();
    await expect(section.locator('.sensor-series-row')).toHaveCount(3);
    await expect(section.locator('.sensor-series-key')).toHaveCount(9);
    await expect(section.locator('.sensor-manage-item')).toHaveCount(6);
    await expect(section.getByRole('heading', { name: 'Capability contract' })).toBeVisible();
    await expect(section.getByRole('heading', { name: 'Sensor nodes' })).toBeVisible();
    const metrics = await section.evaluate(element => ({
      sectionOverflow: element.scrollWidth > element.clientWidth,
      pageOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      visibleLabels: Array.from(element.querySelectorAll('.sensor-series-key')).every(label => {
        const rect = label.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      })
    }));
    expect(metrics.sectionOverflow, `${viewport.name} section overflow`).toBe(false);
    expect(metrics.pageOverflow, `${viewport.name} page overflow`).toBe(false);
    expect(metrics.visibleLabels, `${viewport.name} visible labels`).toBe(true);
    await section.screenshot({ path: test.info().outputPath(`sensor-assignment-${viewport.name}.png`), animations: 'disabled' });
  }
  expect(browserErrors).toEqual([]);
});

test('sensor Manage rows contain production-length values at 320px and honour reduced motion', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto('/style-guide', { waitUntil: 'networkidle' });
  const section = page.getByRole('heading', { name: 'Logical sensor series' }).locator('..');
  await page.evaluate(element => document.body.replaceChildren(element), await section.elementHandle());
  const manage = section.locator('.sensor-manage-trigger').first();
  const details = section.locator('.sensor-technical-details').first();
  await expect(manage).toBeVisible();
  if (!await details.getAttribute('open')) await details.locator('summary').click();
  await expect(details).toContainText('sensor-controller-with-a-production-length-opaque-node-identifier-001');
  const metrics = await section.evaluate(element => {
    const button = element.querySelector('.sensor-manage-trigger');
    const tray = element.querySelector('.sensor-manage-tray');
    const buttonRect = button.getBoundingClientRect();
    return {
      pageOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      sectionOverflow: element.scrollWidth > element.clientWidth,
      buttonWidth: buttonRect.width,
      buttonHeight: buttonRect.height,
      animationName: getComputedStyle(tray).animationName
    };
  });
  expect(metrics.pageOverflow).toBe(false);
  expect(metrics.sectionOverflow).toBe(false);
  expect(metrics.buttonWidth).toBeGreaterThanOrEqual(44);
  expect(metrics.buttonHeight).toBeGreaterThanOrEqual(44);
  expect(metrics.animationName).toBe('none');
});

test('sensor Picasso hierarchy keeps cards, fields, menus, and technical metadata visibly separated', async ({ page }) => {
  const artifacts = [];
  await page.goto('/style-guide', { waitUntil: 'networkidle' });
  const section = page.getByRole('heading', { name: 'Logical sensor series' }).locator('..');
  await page.evaluate(element => document.body.replaceChildren(element), await section.elementHandle());

  for (const viewport of [
    { name: 'desktop', width: 1440, height: 1000 },
    { name: 'mobile', width: 390, height: 844 },
    { name: 'narrow', width: 320, height: 800 }
  ]) {
    await page.setViewportSize(viewport);
    const metrics = await section.evaluate(element => {
      const openRow = element.querySelector('#sg-sensor-manage-rows .sensor-series-row');
      const nextRow = openRow.nextElementSibling;
      const cells = Array.from(openRow.querySelectorAll('.sensor-series-cell'));
      const actionButtons = Array.from(openRow.querySelectorAll('.sensor-manage-item'));
      const details = element.querySelector('.sensor-technical-details');
      const node = details.querySelector('.sensor-technical-node');
      const series = Array.from(details.querySelectorAll('.sensor-technical-series'));
      const rect = target => target.getBoundingClientRect();
      const style = target => getComputedStyle(target);
      const cellMetrics = cells.map(cell => {
        const key = cell.querySelector('.sensor-series-key');
        const value = cell.querySelector('.sensor-series-value, .sensor-series-connection-value');
        return {
          keyValueGap: rect(value).top - rect(key).bottom,
          groupGap: 0,
          keyColor: style(key).color,
          valueColor: style(cell.querySelector('.sensor-series-value')).color
        };
      });
      for (let index = 1; index < cells.length; index += 1) {
        cellMetrics[index].groupGap = rect(cells[index]).top - rect(cells[index - 1]).bottom;
      }
      const buttons = actionButtons.map(button => {
        const siblings = Array.from(button.parentElement.children);
        const index = siblings.indexOf(button);
        return {
        width: rect(button).width,
        height: rect(button).height,
        computedHeight: Number.parseFloat(style(button).height),
        computedMinHeight: Number.parseFloat(style(button).minHeight),
        borderWidth: Number.parseFloat(style(button).borderTopWidth),
        gapFromPrevious: index ? (rect(button).top === rect(siblings[index - 1]).top
          ? rect(button).left - rect(siblings[index - 1]).right
          : rect(button).top - rect(siblings[index - 1]).bottom) : null
        };
      });
      return {
        pageOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        sectionOverflow: element.scrollWidth > element.clientWidth,
        rowBorder: Number.parseFloat(style(openRow).borderTopWidth),
        rowRadius: Number.parseFloat(style(openRow).borderTopLeftRadius),
        rowBackground: style(openRow).backgroundColor,
        cardGap: rect(nextRow).top - rect(openRow).bottom,
        trayInsideCard: rect(openRow.querySelector('.sensor-manage-tray')).bottom <= rect(openRow).bottom + 1,
        trayBeforeNext: rect(openRow.querySelector('.sensor-manage-tray')).bottom < rect(nextRow).top,
        cellMetrics,
        buttons,
        manageHeight: rect(openRow.querySelector('.sensor-manage-trigger')).height,
        detailsHeight: rect(details.querySelector('summary')).height,
        detailsBorder: Number.parseFloat(style(details).borderTopWidth),
        capabilityBeforeNodes: rect(details.querySelector('.sensor-capability-section')).bottom < rect(details.querySelector('.sensor-nodes-section')).bottom,
        nodeBorder: Number.parseFloat(style(node).borderTopWidth),
        seriesBorders: series.map(item => Number.parseFloat(style(item).borderTopWidth)),
        hashesContained: Array.from(details.querySelectorAll('code')).every(code => rect(code).right <= rect(details).right + 1)
      };
    });

    expect(metrics.pageOverflow, `${viewport.name} page overflow`).toBe(false);
    expect(metrics.sectionOverflow, `${viewport.name} section overflow`).toBe(false);
    expect(metrics.rowBorder, `${viewport.name} sensor border`).toBeGreaterThanOrEqual(1);
    expect(metrics.rowRadius, `${viewport.name} sensor radius`).toBeGreaterThanOrEqual(8);
    expect(metrics.rowBackground, `${viewport.name} sensor surface`).not.toBe('rgba(0, 0, 0, 0)');
    expect(metrics.cardGap, `${viewport.name} card gap`).toBeGreaterThanOrEqual(12);
    expect(metrics.trayInsideCard, `${viewport.name} tray inside card`).toBe(true);
    expect(metrics.trayBeforeNext, `${viewport.name} tray before next sensor`).toBe(true);
    for (const cell of metrics.cellMetrics) {
      expect(cell.keyValueGap, `${viewport.name} key/value gap`).toBeGreaterThanOrEqual(4);
      expect(cell.keyColor).not.toBe(cell.valueColor);
    }
    if (viewport.name !== 'desktop') {
      expect(metrics.cellMetrics[1].groupGap, `${viewport.name} field group gap`).toBeGreaterThanOrEqual(12);
    }
    for (const button of metrics.buttons) {
      const dimensions = measuredDimensions(button);
      expect(button.computedMinHeight, `${viewport.name} computed menu minimum`).toBe(44);
      expect(button.computedHeight, `${viewport.name} computed menu height`).toBeGreaterThanOrEqual(44);
      if (viewport.name === 'desktop') expect(button.computedHeight, 'desktop CSS menu height').toBe(44);
      expect(dimensions.height, `${viewport.name} menu target`).toBeGreaterThanOrEqual(44);
      expect(dimensions.width, `${viewport.name} menu target width`).toBeGreaterThanOrEqual(44);
      expect(button.borderWidth, `${viewport.name} menu button boundary`).toBeGreaterThanOrEqual(1);
      if (button.gapFromPrevious !== null) expect(button.gapFromPrevious, `${viewport.name} menu action gap`).toBeGreaterThanOrEqual(8);
    }
    expect(metrics.manageHeight, `${viewport.name} Manage target`).toBeGreaterThanOrEqual(44);
    expect(metrics.detailsHeight, `${viewport.name} details target`).toBeGreaterThanOrEqual(44);
    expect(metrics.detailsBorder, `${viewport.name} details boundary`).toBeGreaterThanOrEqual(1);
    expect(metrics.capabilityBeforeNodes).toBe(true);
    expect(metrics.nodeBorder, `${viewport.name} node boundary`).toBeGreaterThanOrEqual(1);
    expect(metrics.seriesBorders.every(value => value >= 1), `${viewport.name} series metadata boundaries`).toBe(true);
    expect(metrics.hashesContained, `${viewport.name} hash containment`).toBe(true);
    await test.info().attach(`sensor-menu-dimensions-${viewport.name}`, {
      body: JSON.stringify(metrics.buttons.map(button => ({ raw: { width: button.width, height: button.height },
        measured: measuredDimensions(button), computedHeight: button.computedHeight, computedMinHeight: button.computedMinHeight }))),
      contentType: 'application/json'
    });

    const path = test.info().outputPath(`sensor-picasso-${viewport.name}.png`);
    await section.screenshot({ path, animations: 'disabled' });
    artifacts.push(path);
  }
  expect(artifacts).toHaveLength(3);
});

test('sensor Manage chevron and mobile card actions use their intended geometry', async ({ page }) => {
  // Chromium reports layout widths in 1/64px increments; independently rounded DOMRect and
  // computed-style values can differ by a few increments across hosted runner scale factors.
  const layoutQuantizationTolerance = 0.05;
  await page.goto('/style-guide', { waitUntil: 'networkidle' });
  const section = page.getByRole('heading', { name: 'Logical sensor series' }).locator('..');
  await page.evaluate(element => document.body.replaceChildren(element), await section.elementHandle());
  const openManage = section.locator('.sensor-manage-trigger[aria-expanded="true"]');
  const closedManage = section.locator('.sensor-manage-trigger[aria-expanded="false"]');

  for (const viewport of [
    { name: 'mobile', width: 390, height: 844, columns: 2 },
    { name: 'narrow', width: 320, height: 800, columns: 1 }
  ]) {
    await page.setViewportSize(viewport);
    const metrics = await section.evaluate((element, expectedColumns) => {
      const open = element.querySelector('.sensor-manage-trigger[aria-expanded="true"]');
      const closed = element.querySelector('.sensor-manage-trigger[aria-expanded="false"]');
      const actionBlock = element.querySelector('.sensor-card-action-block');
      const actionRow = element.querySelector('.sensor-card-actions');
      const secondary = Array.from(actionRow.querySelectorAll('.btn'));
      const primary = element.querySelector('.sensor-review-connections');
      const rect = target => target.getBoundingClientRect();
      const style = target => getComputedStyle(target);
      const rowStyle = style(actionRow);
      const parentStyle = style(actionBlock.parentElement);
      const parentBorder = Number.parseFloat(parentStyle.borderLeftWidth) + Number.parseFloat(parentStyle.borderRightWidth);
      const gap = Number.parseFloat(rowStyle.columnGap || rowStyle.gap);
      const secondaryRects = secondary.map(button => rect(button));
      const openChevron = open.querySelector('.sensor-manage-chevron');
      const closedChevron = closed.querySelector('.sensor-manage-chevron');
      return {
        expectedColumns,
        pageOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        sectionOverflow: element.scrollWidth > element.clientWidth,
        openText: open.textContent.trim(),
        closedText: closed.textContent.trim(),
        openPaths: openChevron.querySelectorAll('path').length,
        closedPaths: closedChevron.querySelectorAll('path').length,
        openTransform: style(openChevron).transform,
        closedTransform: style(closedChevron).transform,
        iconWidth: rect(openChevron).width,
        iconHeight: rect(openChevron).height,
        openHeight: rect(open).height,
        closedHeight: rect(closed).height,
        openBorderColor: style(open).borderColor,
        closedBorderColor: style(closed).borderColor,
        actionBlockWidth: rect(actionBlock).width,
        actionBlockAvailableWidth: rect(actionBlock.parentElement).width
          - Number.parseFloat(parentStyle.paddingLeft)
          - Number.parseFloat(parentStyle.paddingRight)
          - parentBorder,
        actionRowWidth: rect(actionRow).width,
        secondaryWidths: secondaryRects.map(item => item.width),
        secondaryHeights: secondaryRects.map(item => item.height),
        secondaryCenters: secondary.map(button => style(button).justifyContent),
        occupiedWidth: expectedColumns === 2
          ? secondaryRects.reduce((sum, item) => sum + item.width, 0) + gap
          : secondaryRects[0].width,
        stacked: expectedColumns === 1 ? secondaryRects[1].top > secondaryRects[0].bottom : false,
        primaryWidth: rect(primary).width,
        primaryHeight: rect(primary).height,
        primaryCenter: style(primary).justifyContent
      };
    }, viewport.columns);

    expect(metrics.pageOverflow, `${viewport.name} page overflow`).toBe(false);
    expect(metrics.sectionOverflow, `${viewport.name} section overflow`).toBe(false);
    expect(metrics.openText).toBe('Manage');
    expect(metrics.closedText).toBe('Manage');
    expect(metrics.openText + metrics.closedText).not.toMatch(/[v^⌄▾]/);
    expect(metrics.openPaths).toBe(1);
    expect(metrics.closedPaths).toBe(1);
    expect(metrics.iconWidth).toBe(16);
    expect(metrics.iconHeight).toBe(16);
    expect(metrics.openTransform).not.toBe(metrics.closedTransform);
    expect(metrics.closedTransform).toBe('none');
    expect(metrics.openBorderColor).not.toBe(metrics.closedBorderColor);
    expect(metrics.openHeight).toBeGreaterThanOrEqual(44);
    expect(metrics.closedHeight).toBeGreaterThanOrEqual(44);
    expect(Math.abs(metrics.actionBlockWidth - metrics.actionBlockAvailableWidth)).toBeLessThanOrEqual(layoutQuantizationTolerance);
    expect(Math.abs(metrics.actionRowWidth - metrics.actionBlockWidth)).toBeLessThanOrEqual(layoutQuantizationTolerance);
    expect(Math.abs(metrics.primaryWidth - metrics.actionBlockWidth)).toBeLessThanOrEqual(layoutQuantizationTolerance);
    expect(metrics.primaryHeight).toBeGreaterThanOrEqual(44);
    expect(metrics.primaryCenter).toBe('center');
    expect(metrics.secondaryHeights.every(height => height >= 44)).toBe(true);
    expect(metrics.secondaryCenters.every(value => value === 'center')).toBe(true);
    if (viewport.columns === 2) {
      expect(Math.abs(metrics.secondaryWidths[0] - metrics.secondaryWidths[1])).toBeLessThanOrEqual(layoutQuantizationTolerance);
      expect(Math.abs(metrics.occupiedWidth - metrics.actionRowWidth)).toBeLessThanOrEqual(layoutQuantizationTolerance);
    } else {
      expect(metrics.stacked).toBe(true);
      expect(metrics.secondaryWidths.every(width => Math.abs(width - metrics.actionRowWidth) <= layoutQuantizationTolerance)).toBe(true);
    }

    await section.screenshot({ path: test.info().outputPath(`sensor-manage-actions-${viewport.name}.png`), animations: 'disabled' });
    await openManage.screenshot({ path: test.info().outputPath(`sensor-manage-open-${viewport.name}.png`), animations: 'disabled' });
    await closedManage.screenshot({ path: test.info().outputPath(`sensor-manage-closed-${viewport.name}.png`), animations: 'disabled' });
  }
});
