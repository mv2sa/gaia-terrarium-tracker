'use strict';

const { expect } = require('./smoke-server-fixture');

async function checkHeading(toggle, enlarged) {
  const layout = await toggle.evaluate(button => {
    const title = button.querySelector('.settings-section-title');
    const label = [...title.childNodes].find(node => node.nodeType === Node.TEXT_NODE && node.textContent.trim());
    const badge = title.querySelector('.experimental-badge');
    const caret = button.querySelector('.settings-section-caret').getBoundingClientRect();
    const marker = badge.getBoundingClientRect();
    const range = document.createRange();
    const words = [...label.textContent.matchAll(/\S+/g)].map(match => {
      range.setStart(label, match.index);
      range.setEnd(label, match.index + match[0].length);
      return [...range.getClientRects()];
    });
    const lines = words.flat();
    const inside = rect => rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth + 1;
    return {
      whole: words.every(word => word.length === 1),
      fits: [...lines, marker, caret].every(inside) && title.scrollWidth <= title.clientWidth + 1 &&
        marker.right <= caret.left && badge.scrollWidth <= badge.clientWidth + 1,
      separate: marker.top >= Math.max(...lines.map(rect => rect.bottom)),
      size: parseFloat(getComputedStyle(title).fontSize)
    };
  });
  expect.soft(layout.whole, 'each title word fits intact').toBe(true);
  expect.soft(layout.fits, 'label, marker and caret fit').toBe(true);
  expect.soft(layout.separate, 'marker moves only at enlarged text').toBe(enlarged);
  if (enlarged) expect(layout.size).toBeGreaterThanOrEqual(32);
}

async function stableBox(control) {
  return control.evaluate(async el => {
    let previous;
    let frames = 0;
    while (frames < 5) {
      await new Promise(requestAnimationFrame);
      const box = el.getBoundingClientRect();
      const moving = document.getAnimations().some(animation => animation instanceof CSSTransition &&
        animation.effect.target.closest('.app-header, .control-panel, .settings-subpage-shell'));
      const current = [box.x, box.y, box.width, box.height, window.scrollY].join(',');
      frames = !moving && previous === current ? frames + 1 : 0;
      previous = current;
    }
    return el.getBoundingClientRect().top;
  });
}

async function checkKeyboardReflow(page, refresh) {
  // Tab through the live page without positioning the action for the browser.
  for (let step = 0; step < 60 && !await refresh.evaluate(el => document.activeElement === el); step++) {
    await page.keyboard.press('Tab');
  }
  async function visibleRing() {
    await checkTarget(refresh, 44);
    await expect(refresh).toBeFocused();
    expect(await refresh.evaluate(el => {
      const box = el.getBoundingClientRect(), style = getComputedStyle(el);
      const ring = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
      const bars = [...document.querySelectorAll('.app-header, .control-panel')];
      const top = Math.max(0, ...bars.filter(bar => ['sticky', 'fixed'].includes(getComputedStyle(bar).position))
        .map(bar => bar.getBoundingClientRect().bottom));
      return el.matches(':focus-visible') && ring > 0 && box.top - ring >= top && box.bottom + ring <= innerHeight;
    })).toBe(true);
  }
  await visibleRing();
  await page.setViewportSize({ width: 320, height: 760 });
  await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
  await visibleRing();
  await page.keyboard.press('Home');
  await expect(refresh).not.toBeInViewport();
  await page.setViewportSize({ width: 390, height: 844 });
  await stableBox(refresh);
  await expect(refresh).toBeFocused();
  await expect(refresh).not.toBeInViewport();
  expect(await page.evaluate(() => scrollY)).toBe(0);
  await page.evaluate(() => { document.documentElement.style.removeProperty('font-size'); });
  await stableBox(refresh);
}

async function checkTarget(control, minHeight) {
  await stableBox(control);
  const geometry = await control.evaluate(el => {
    const { left, right, top, bottom, width, height } = el.getBoundingClientRect();
    return {
      width, height, fits: left >= 0 && right <= innerWidth + 1,
      hits: [top + 2, bottom - 2].every(y => el.contains(document.elementFromPoint(left + width / 2, y)))
    };
  });
  expect(geometry.width).toBeGreaterThanOrEqual(44);
  expect(geometry.height).toBeGreaterThanOrEqual(minHeight);
  expect(geometry.fits && geometry.hits, JSON.stringify(geometry)).toBe(true);
}

async function checkWayfinding(output, hold) {
  const samples = await output.evaluate(async el => {
    const reminder = document.querySelector('[data-restore-editor-hold]');
    const content = el.firstChild, guidance = reminder.firstChild;
    const rows = [];
    for (const position of ['partial', 'center', 'covered', 'center']) {
      if (position === 'center') el.scrollIntoView({ block: 'center', behavior: 'instant' });
      else window.scrollBy({ top: el.getBoundingClientRect().top - (position === 'partial' ? innerHeight - 60 : 4), behavior: 'instant' });
      const top = el.getBoundingClientRect().top;
      const states = [];
      for (let i = 0; i < 6; i++) {
        await new Promise(requestAnimationFrame);
        states.push(getComputedStyle(reminder).visibility);
      }
      rows.push({
        position, stable: states.slice(-4).every(value => value === states.at(-1)),
        same: el.firstChild === content && reminder.firstChild === guidance,
        shift: Math.abs(el.getBoundingClientRect().top - top), visibility: states.at(-1)
      });
    }
    return rows;
  });
  for (const row of samples) {
    expect(row.stable && row.same, row.position).toBe(true);
    expect(row.shift, row.position).toBeLessThan(1);
    expect(row.visibility, row.position).toBe(row.position === 'center' ? 'hidden' : 'visible');
  }
  await expect(hold).toBeHidden();
}

async function checkRecoveryLayout(page, touch) {
  const section = page.locator('#data-protection-section');
  const toggle = section.locator('.settings-section-toggle').first();
  const hold = page.locator('[data-restore-editor-hold]');
  const output = section.locator('#restore-preview-output');
  const refresh = section.getByRole('button', { name: 'Refresh restore status', exact: true });
  await expect(output).toContainText('Finish restore still needs completion evidence. Editing stays paused. Do not reapply.');
  await expect(refresh).toBeEnabled();
  await expect(toggle).toHaveAccessibleName('Backup & Restore Experimental');
  await expect(toggle).toHaveAttribute('aria-controls', 'data-protection-section-content');
  await expect(section).toHaveAttribute('data-experimental-state', 'recovery-only');
  await expect(hold).toHaveCount(1);
  if (touch) await checkKeyboardReflow(page, refresh);
  await output.scrollIntoViewIfNeeded();
  await expect(hold).toBeHidden();
  await expect(section.locator('#backup-selective')).toBeHidden();
  await page.evaluate(() => document.fonts.ready);
  await checkHeading(toggle, false);
  await page.locator('[data-settings-sub-page="setup-hardware"]').click();
  await expect(hold).toBeVisible();
  await expect(hold).toContainText('See Data & Support');
  await page.locator('[data-settings-sub-page="data-support"]').click();
  await expect(output).toBeVisible();
  if (touch) {
    await page.setViewportSize({ width: 568, height: 320 });
    await refresh.evaluate(el => el.scrollIntoView({ block: 'center' }));
    await checkTarget(refresh, 44);
    await page.setViewportSize({ width: 320, height: 760 });
    await page.evaluate(async () => { document.documentElement.style.fontSize = '200%'; await document.fonts.ready; });
    await checkHeading(toggle, true);
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
    // The header and navigation chips still transition their font sizes after
    // fonts.ready. Separate that reflow from the scroll-only drift measurement.
    await stableBox(output);
    await expect(output).not.toBeInViewport();
    await expect(hold).toBeInViewport();
    await checkWayfinding(output, hold);
    await toggle.evaluate(el => el.scrollIntoView({ block: 'center' }));
    await checkTarget(toggle, 44);
    const caret = await toggle.locator('.settings-section-caret').boundingBox();
    expect(await toggle.evaluate((el, box) => el.contains(document.elementFromPoint(
      box.x + box.width / 2, box.y + box.height / 2)), caret)).toBe(true);
    await page.touchscreen.tap(caret.x + caret.width / 2, caret.y + caret.height / 2);
  } else {
    await toggle.click();
  }
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(output).toBeHidden();
  await expect(hold).toBeVisible();
  await toggle.press('Enter');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(output).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(output).toBeFocused();
  await expect(output).toBeInViewport();
  await page.keyboard.press('Shift+Tab');
  await expect(toggle).toBeFocused();
  expect(await toggle.evaluate(el => el.matches(':focus-visible') && parseFloat(getComputedStyle(el).outlineWidth) > 0)).toBe(true);
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(refresh).toBeFocused();
  expect(await refresh.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await checkTarget(refresh, touch ? 44 : 36);
  const before = await stableBox(refresh);
  const response = page.waitForResponse(r => new URL(r.url()).pathname.startsWith('/api/backup/restore/jobs/'));
  if (touch) await refresh.tap();
  else await page.keyboard.press('Enter');
  expect((await response).status()).toBe(404);
  await expect(refresh).toBeEnabled();
  await expect(refresh).toBeFocused();
  expect(Math.abs(await stableBox(refresh) - before)).toBeLessThan(1);
  await checkTarget(refresh, touch ? 44 : 36);
  await expect(output).toContainText('Editing stays paused. Do not reapply.');
  await expect(page.locator('#baseline-form')).toHaveJSProperty('inert', true);
  await expect(section.getByRole('button', { name: /Apply Restore|Finish restore/ })).toHaveCount(0);
}

// Probe the independent visibility signals on the production markup in one
// frame. Restore the original attributes before the controllers run again.
async function checkRecoveryWork(page) {
  const states = await page.locator('#data-protection-section').evaluate(section => {
    const card = section.querySelector('#backup-selective');
    const progress = card.querySelector('#backup-export-progress');
    const destinations = card.querySelector('#backup-destinations');
    const scope = card.querySelector('.backup-scope-review');
    const visible = el => Boolean(el?.getClientRects().length);
    const original = [progress.hidden, destinations.hidden, section.dataset.experimentalState];
    try {
      const results = [[true, true], [false, true], [true, false], [false, false], [true, true]].map(([hideProgress, hideDestinations]) => {
        progress.hidden = hideProgress;
        destinations.hidden = hideDestinations;
        return [visible(card), visible(progress), visible(destinations), visible(scope), visible(section.querySelector('#backup-media-merge'))];
      });
      section.dataset.experimentalState = 'on';
      results.push([visible(card), visible(card.querySelector('.backup-selection-heading'))]);
      return results;
    } finally {
      [progress.hidden, destinations.hidden, section.dataset.experimentalState] = original;
    }
  });
  expect(states).toEqual([
    [false, false, false, false, true], [true, true, false, false, true],
    [true, false, true, false, true], [true, true, true, false, true],
    [false, false, false, false, true], [true, true]
  ]);
}

module.exports = { checkRecoveryLayout, checkRecoveryWork };
