const { expect, test } = require('./smoke-server-fixture');
const { seedTrendsWorkspace, createSmokePage } = require('./trends-loading-helpers');
const { registerTimelapseQualityCacheCases } = require('./timelapse-quality-cache-cases');
const path = require('path');
const { expectVisualComparison } = require('../visual-comparison-helper');

const customRangeValues = {
  'timelapse-start-date': '2026-10-01',
  'timelapse-end-date': '2026-10-05',
  'timelapse-start-time': '08:00',
  'timelapse-end-time': '20:00'
};

const sourceCoverage = {
  clock: 'camera_filename_wall_time',
  requested: { startDate: '2026-10-01', endDate: '2026-10-05', startMinute: 480, endMinute: 1200 },
  available: { count: 120, firstTimestamp: '2026-09-30T08:00:00', lastTimestamp: '2026-10-06T20:00:00', unknownTimestampCount: 0 },
  selected: { count: 5, firstTimestamp: '2026-10-01T08:15:00', lastTimestamp: '2026-10-05T17:40:00', unknownTimestampCount: 0 },
  excludedRange: 20,
  encodedFrameCount: 300
};
const sourceQuality = { enabled: true, considered: 100, included: 5, excluded_legacy: 2, excluded_quality: 3, unavailable: 4, excluded_sampling: 86, excluded_timestamp: 0 };

async function revealCoverageForScreenshot(panel) {
  await panel.evaluate(el => {
    const stickyBottom = [...document.querySelectorAll('.app-header, .control-panel')]
      .filter(item => getComputedStyle(item).position === 'sticky')
      .reduce((bottom, item) => Math.max(bottom, item.getBoundingClientRect().bottom), 0);
    const inset = stickyBottom + 16;
    window.scrollBy(0, el.getBoundingClientRect().top - inset);
  });
}

async function measureControlChrome(control) {
  return control.evaluate(el => {
    const box = el.getBoundingClientRect();
    const chrome = [...document.querySelectorAll('.app-header, .control-panel')]
      .filter(item => getComputedStyle(item).position === 'sticky')
      .map(item => item.getBoundingClientRect().toJSON());
    const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    const hit = document.elementFromPoint(point.x, point.y);
    return { box: box.toJSON(), chrome, stickyBottom: Math.max(0, ...chrome.map(item => item.bottom)),
      point, receivesEvents: el.contains(hit), hit: hit?.id || hit?.tagName, viewport: innerHeight, scroll: scrollY,
      scrollPaddingTop: getComputedStyle(document.documentElement).scrollPaddingTop };
  });
}

async function assertControlClearOfStickyChrome(control) {
  const evidence = await measureControlChrome(control);
  expect(evidence.box.top, JSON.stringify(evidence)).toBeGreaterThanOrEqual(evidence.stickyBottom);
  expect(evidence.box.bottom).toBeLessThanOrEqual(evidence.viewport);
  expect(evidence.receivesEvents, JSON.stringify(evidence)).toBe(true);
  return evidence;
}

async function occludeControlBehindStickyChrome(control, previous) {
  await previous.evaluate(el => el.focus({ preventScroll: true }));
  await expect(previous).toBeFocused();
  await control.evaluate(el => {
    const stickyBottom = [...document.querySelectorAll('.app-header, .control-panel')]
      .filter(item => getComputedStyle(item).position === 'sticky')
      .reduce((bottom, item) => Math.max(bottom, item.getBoundingClientRect().bottom), 0);
    const box = el.getBoundingClientRect();
    window.scrollBy({ top: box.top - (stickyBottom - box.height), behavior: 'instant' });
  });
  const before = await measureControlChrome(control);
  expect(before.stickyBottom).toBeGreaterThan(0);
  expect(before.box.top, JSON.stringify(before)).toBeLessThan(before.stickyBottom);
  expect(before.point.y, 'The activation point starts underneath sticky chrome').toBeLessThan(before.stickyBottom);
  expect(before.receivesEvents, JSON.stringify(before)).toBe(false);
  return before;
}

async function exerciseOccludedNativeFocus(page, summary, stabilize, name) {
  const focusedBefore = await occludeControlBehindStickyChrome(summary, page.locator('#timelapse-mode'));
  await summary.focus();
  await expect(summary).toBeFocused();
  console.info('TIMELAPSE_NATIVE_FOCUS', JSON.stringify({ name, before: focusedBefore, after: await measureControlChrome(summary) }));
  const focusedScroll = await assertControlClearOfStickyChrome(summary);
  expect(focusedScroll.scroll, 'Native focus scrolls backward out of sticky occlusion').toBeLessThan(focusedBefore.scroll);
  const keyboardBefore = await occludeControlBehindStickyChrome(summary, stabilize);
  await page.keyboard.press('Tab');
  await expect(summary).toBeFocused();
  console.info('TIMELAPSE_NATIVE_TAB', JSON.stringify({ name, before: keyboardBefore, after: await measureControlChrome(summary) }));
  const keyboardScroll = await assertControlClearOfStickyChrome(summary);
  expect(keyboardScroll.scroll, 'Native Tab scrolls backward out of sticky occlusion').toBeLessThan(keyboardBefore.scroll);
  expect(await summary.evaluate(el => el.matches(':focus-visible') && parseFloat(getComputedStyle(el).outlineWidth) > 0)).toBe(true);
  return { focusedBefore, focusedScroll, keyboardBefore, keyboardScroll };
}

// Measured from origin/master ab377aac with the unchanged goldens and prepared Chromium 1228.
// Reports above this example changed its document origin, not Timelapse content or styles.
const guideCapturePhases = { 320: 9 / 64, 390: 30 / 64, 412: 15 / 64, 1440: 22 / 64 };
// b55a0f2e, prepared Chromium 1228: standard computed styles, DOM, dimensions and
// child-relative rectangles match candidate 756923aa exactly. Only document Y changed
// (+41.40625px desktop, +52px mobile). Preserve the unchanged goldens' measured phase.
const appCapturePhases = {
  coverage: { desktop: 33 / 64, mobile: 63 / 64 },
  inventory: { desktop: 60 / 64, mobile: 53 / 64 },
  range: { desktop: 31 / 64, mobile: 45 / 64 }
};

async function stabilizeGuideCapture(guide, width) {
  const phase = guideCapturePhases[width];
  return stabilizeCaptureOrigin(guide, phase, true);
}

async function stabilizeCaptureOrigin(subject, phase, guideOnly = false) {
  expect(phase, 'The reviewed baseline origin is required for this viewport').toBeDefined();
  const evidence = await subject.evaluate(async (root, { phase, guideOnly }) => {
    if (guideOnly && !document.body.classList.contains('style-guide-page')) throw new Error('Guide capture positioning is style-guide only.');
    if (!guideOnly && !root.closest('#timelapse-settings-section')) throw new Error('App capture positioning is Timelapse only.');
    let preceding = root.previousElementSibling;
    let siblingSteps = 1;
    while (preceding && (!preceding.getClientRects().length || ['absolute', 'fixed'].includes(getComputedStyle(preceding).position))) {
      preceding = preceding.previousElementSibling;
      siblingSteps++;
    }
    if (!preceding) throw new Error('Capture positioning requires a visible preceding sibling.');
    const originalStyle = preceding.getAttribute('style');
    const measure = () => {
      const bounds = root.getBoundingClientRect();
      const styles = element => ['', '::before', '::after', ...(element.tagName === 'SUMMARY' ? ['::marker'] : [])]
        .map(pseudo => { const css = getComputedStyle(element, pseudo || null); return [...css].map(key => [key, css.getPropertyValue(key)]); });
      return { x: bounds.x, y: bounds.y + scrollY, width: bounds.width, height: bounds.height,
        html: root.outerHTML, styles: [root, ...root.querySelectorAll('*')].map(styles),
        children: [...root.querySelectorAll('*')].map(element => { const r = element.getBoundingClientRect();
          return { x: r.width ? r.x - bounds.x : 0, y: r.height ? r.y - bounds.y : 0, width: r.width, height: r.height }; }) };
    };
    const restore = () => {
      if (originalStyle !== null) preceding.setAttribute('style', originalStyle);
      else if (preceding.hasAttribute('style')) preceding.removeAttribute('style');
    };
    try {
      const before = measure();
      const offset = phase - (before.y % 1);
      if (Math.abs(offset) >= 1) throw new Error('Capture positioning must stay below one pixel.');
      // Shift normal flow through a visible preceding sibling, never the screenshot subject.
      preceding.style.marginBottom = `${parseFloat(getComputedStyle(preceding).marginBottom) + offset}px`;
      await Promise.all(preceding.getAnimations().filter(animation => animation instanceof CSSTransition)
        .map(animation => animation.finished.catch(() => {})));
      const after = measure();
      if (before.x !== after.x || before.width !== after.width || before.height !== after.height
        || before.html !== after.html || JSON.stringify(before.styles) !== JSON.stringify(after.styles)
        || JSON.stringify(before.children) !== JSON.stringify(after.children)) throw new Error('Capture positioning altered the Timelapse subject.');
      if (Math.abs(after.y - before.y - offset) > 1 / 64 || Math.abs((after.y % 1) - phase) > 1 / 64) {
        throw new Error('Capture positioning did not preserve the reviewed pixel phase.');
      }
      return { phase, offset, originalStyle, siblingSteps, beforeY: before.y, afterY: after.y, x: after.x,
        width: after.width, height: after.height, contentStylesAndRelativeGeometryUnchanged: true };
    } catch (error) {
      restore();
      throw error;
    }
  }, { phase, guideOnly });
  return { evidence, restore: () => subject.evaluate(async (root, state) => {
    let preceding = root;
    for (let step = 0; step < state.siblingSteps; step++) preceding = preceding.previousElementSibling;
    // Chromium can leave style="" unless the CSSOM write is reflected before removal.
    if (state.originalStyle !== null) preceding.setAttribute('style', state.originalStyle);
    else if (preceding.hasAttribute('style')) preceding.removeAttribute('style');
    await Promise.all(preceding.getAnimations().filter(animation => animation instanceof CSSTransition)
      .map(animation => animation.finished.catch(() => {})));
    const box = root.getBoundingClientRect();
    if (preceding.getAttribute('style') !== state.originalStyle || box.width !== state.width || box.height !== state.height
      || Math.abs(box.y + scrollY - state.beforeY) > 1 / 64) throw new Error('Capture positioning did not restore the original flow.');
  }, evidence) };
}

async function expectAppCapture(subject, snapshot, phase, info, screenshot) {
  const capture = await stabilizeCaptureOrigin(subject, phase);
  try {
    await info.attach(`${snapshot}-origin`, { body: JSON.stringify(capture.evidence), contentType: 'application/json' });
    await screenshot();
  } finally { await capture.restore(); }
  console.info('TIMELAPSE_CAPTURE_ORIGIN', JSON.stringify({ snapshot, ...capture.evidence, restored: true }));
}

async function measureRange(range) {
  return range.evaluate(el => {
    const box = el.getBoundingClientRect();
    const summary = el.querySelector('summary');
    const summaryBox = summary.getBoundingClientRect();
    const summaryStyle = getComputedStyle(summary);
    const grid = el.querySelector('.timelapse-range-grid');
    const gridBox = grid.getBoundingClientRect();
    const helpBox = el.querySelector('small').getBoundingClientRect();
    const text = document.createRange();
    text.selectNodeContents(summary);
    const textBox = text.getBoundingClientRect();
    // Measure this font's glyph insets separately: ink is not necessarily centered in its
    // line box (especially at fractional font sizes). Layout must center the line boxes.
    const probe = document.createElement('span');
    Object.assign(probe.style, { position: 'absolute', visibility: 'hidden', whiteSpace: 'nowrap', font: summaryStyle.font });
    probe.textContent = summary.textContent;
    document.body.append(probe);
    const probeBox = probe.getBoundingClientRect();
    const glyph = document.createRange(); glyph.selectNodeContents(probe);
    const glyphBox = glyph.getBoundingClientRect();
    const lineBoxTopInset = textBox.top - summaryBox.top - (glyphBox.top - probeBox.top);
    const lineBoxBottomInset = summaryBox.bottom - textBox.bottom - (probeBox.bottom - glyphBox.bottom);
    probe.remove();
    const token = name => parseFloat(getComputedStyle(document.documentElement).getPropertyValue(name));
    return {
      tokens: { touch: token('--touch-target-min'), fine: token('--space-hairline'), space2: token('--space-2'), space3: token('--space-3'), space4: token('--space-4') },
      height: box.height,
      summaryHeight: summaryBox.height,
      textTopInset: textBox.top - summaryBox.top,
      textBottomInset: summaryBox.bottom - textBox.bottom,
      lineBoxTopInset,
      lineBoxBottomInset,
      lineCount: text.getClientRects().length,
      lineHeight: parseFloat(summaryStyle.lineHeight),
      summaryPadding: { top: parseFloat(summaryStyle.paddingTop), bottom: parseFloat(summaryStyle.paddingBottom) },
      marker: summaryStyle.display,
      topInset: summaryBox.top - box.top,
      bottomInset: box.bottom - summaryBox.bottom,
      actionGap: el.nextElementSibling.getBoundingClientRect().top - box.bottom,
      fieldGap: gridBox.top - summaryBox.bottom,
      gridGap: parseFloat(getComputedStyle(grid).gap),
      helperGap: helpBox.top - gridBox.bottom,
      helperBottomInset: box.bottom - helpBox.bottom,
      fields: [...grid.querySelectorAll('label')].map(label => {
        const labelBox = label.getBoundingClientRect();
        const inputBox = label.querySelector('input').getBoundingClientRect();
        return { top: labelBox.top, bottom: labelBox.bottom, left: labelBox.left, right: labelBox.right, inputHeight: inputBox.height, inputRight: inputBox.right, labelGap: parseFloat(getComputedStyle(label).gap) };
      })
    };
  });
}

for (const mode of ['daily-best', 'all']) for (const width of [320, 390, 412, 1440]) {
  test(`timelapse ${mode === 'all' ? 'All Photos ' : ''}action links and range text stay balanced through render states at ${width}px`, async ({}, info) => {
    seedTrendsWorkspace();
    const { page, cleanup, consoleErrors } = await createSmokePage(test, info, { viewport: { width, height: 900 } });
    const ready = { status: 'idle', mode: 'daily-best', videoExists: true, videoUrl: '/balanced-fixture.mp4', videoStats: { size: 1024, mtime: '2026-10-06T12:00:00Z' } };
    let status = ready;
    await page.route('**/api/sensors/scan*', route => route.fulfill({ json: { channels: [] } }));
    await page.route('**/api/timelapse/render-status*', route => route.fulfill({ json: status }));
    await page.route('**/api/timelapse/videos?*', route => route.fulfill({ json: { videos: [] } }));
    await page.route('**/balanced-fixture.mp4*', route => route.fulfill({ contentType: 'video/mp4', path: path.join(__dirname, '..', '..', 'public/demo/arcadia/media/arcadia-timelapse-clip.mp4') }));
    try {
      await page.goto('/?tab=tab-settings&settings=timelapse-capture', { waitUntil: 'networkidle' });
      const screenshotPrefix = mode === 'all' ? 'timelapse-all-photos' : 'timelapse-balanced';
      if (mode === 'all') {
        // A server fixture's mode field does not select the UI. Exercise its real change handler.
        await expect(page.locator('#timelapse-threshold-controls')).toBeHidden();
        await page.locator('#timelapse-mode').selectOption('all');
        await expect(page.locator('#timelapse-mode')).toHaveValue('all');
        await expect(page.locator('#timelapse-threshold-controls')).toBeVisible();
        Object.assign(ready, { mode: 'all', darkEnabled: true, blurEnabled: true, fogEnabled: true });
      } else {
        await expect(page.locator('#timelapse-mode')).toHaveValue('daily-best');
        await expect(page.locator('#timelapse-threshold-controls')).toBeHidden();
      }
      const range = page.locator('.timelapse-range');
      const states = {
        idle: {}, preparing: { status: 'rendering', phase: 'preparing', pct: 1, action: 'Selecting photos…' },
        evaluating: { status: 'rendering', phase: 'preparing', pct: 7, action: 'Evaluating photos…' },
        encoding: { status: 'rendering', phase: 'encoding', pct: 45, action: 'Encoding video with FFmpeg…' },
        ready: { pct: 100, action: 'Complete' }, error: { status: 'error', action: 'Generation failed.' },
        cancelled: { action: 'Generation cancelled.' }
      };
      const geometry = {};
      for (const [name, fields] of Object.entries(states)) {
        status = { ...ready, ...fields };
        // Use the real status renderer and layout, not a test-only progress/card approximation.
        // The module URL belongs to the browser's served ESM graph, not Node's filesystem graph.
        await page.evaluate(async moduleUrl => (await import(moduleUrl)).checkRenderStatus(), '/app/features/core/render-status.js');
        geometry[name] = await assertCollapsedRange(range);
        const metric = geometry[name];
        expect.soft(Math.abs(metric.textTopInset - metric.textBottomInset), `${name}: actual text is centered, not merely equal CSS padding`).toBeLessThanOrEqual(0.5);
        expect(metric.height, `${name}: changing action rows never stretches the range`).toBe(geometry.idle.height);
        await expect(page.locator('#timelapse-progress-container'))[fields.status === 'rendering' ? 'toBeVisible' : 'toBeHidden']();
        if (mode === 'all') {
          const busy = fields.status === 'rendering';
          await expect(page.locator('#timelapse-mode')).toHaveValue('all');
          await expect(page.locator('#timelapse-threshold-controls')).toBeVisible();
          await expect(page.locator('#timelapse-auto-quality-note')).toBeHidden();
          for (const id of ['timelapse-dark-enabled', 'timelapse-blur-enabled', 'timelapse-condensation-enabled', 'timelapse-dark-threshold', 'timelapse-blur-threshold', 'timelapse-condensation-threshold']) {
            const control = page.locator(`#${id}`);
            await expect(control).toBeVisible();
            await expect(control)[busy ? 'toBeDisabled' : 'toBeEnabled']();
            if (busy) await expect(control).toHaveAttribute('aria-disabled', 'true');
            else await expect(control).not.toHaveAttribute('aria-disabled');
          }
          if (busy) await expect(page.locator('#timelapse-controls-container')).toHaveAttribute('aria-busy', 'true');
          else await expect(page.locator('#timelapse-controls-container')).not.toHaveAttribute('aria-busy');
          const decoration = await page.evaluate(() => Object.fromEntries(['link-watch-timelapse', 'link-download-timelapse', 'link-ffmpeg-list', 'btn-reload-timelapse', 'btn-delete-timelapse'].map(id => [id, getComputedStyle(document.getElementById(id)).textDecorationLine])));
          expect(Object.values(decoration), `${name}: native buttons and anchors stay consistent`).toEqual(Array(5).fill('none'));
          // STRESS ONLY, not a claim about the owner's cause: force +200px into the actual grid.
          // Restoring the exact original style leaves the normal layout and screenshots untouched.
          const originalStyle = await range.evaluate(el => {
            const parent = el.parentElement, original = parent.getAttribute('style');
            parent.style.height = `${parent.getBoundingClientRect().height + 200}px`;
            return original;
          });
          let stress;
          try {
            stress = await measureRange(range);
            expect.soft(stress.height, `${name}: STRESS +200px grid slack must not stretch the closed card`).toBe(metric.height);
            expect.soft(stress.bottomInset, `${name}: STRESS leaves no band below the summary`).toBeCloseTo(metric.tokens.fine, 0);
          } finally {
            await range.evaluate((el, original) => original === null ? el.parentElement.removeAttribute('style') : el.parentElement.setAttribute('style', original), originalStyle);
          }
          geometry[name].stress = stress;
          geometry[name].decoration = decoration;
          await assertCollapsedRange(range);
          if (['idle', 'evaluating'].includes(name)) {
            await expectVisualComparison(range, 'visual:settings-followup:timelapse-range-idle-evaluating', `${screenshotPrefix}-range-${name}-${width}.png`, { animations: 'disabled' });
            await page.evaluate(() => window.scrollTo(0, 0));
            await page.screenshot({ path: info.outputPath(`${screenshotPrefix}-${name}-${width}-full.png`), fullPage: true, animations: 'disabled' });
          }
        } else {
          await expect(page.locator('#timelapse-mode')).toHaveValue('daily-best');
        }
      }
      await page.locator('#timelapse-mode').focus();
      if (mode !== 'all') await expectVisualComparison(range, 'visual:settings-followup:timelapse-range-default', `${screenshotPrefix}-range-${width}.png`, { animations: 'disabled' });
      // Plain text links keep their normal affordance, including inside this feature.
      await page.locator('.timelapse-intro').evaluate(el => el.insertAdjacentHTML('beforeend', ' <a id="inline-link-fixture" href="#timelapse-settings-section">Example text link</a>'));
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('DOM.enable'); await cdp.send('CSS.enable');
      const { root } = await cdp.send('DOM.getDocument');
      const decorations = {};
      for (const id of ['link-watch-timelapse', 'link-download-timelapse', 'link-ffmpeg-list', 'btn-reload-timelapse', 'btn-delete-timelapse', 'inline-link-fixture']) {
        const control = page.locator(`#${id}`);
        const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: `#${id}` });
        decorations[id] = {};
        for (const state of ['default', 'hover', 'focus-visible', 'active', 'visited']) {
          await cdp.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: state === 'default' ? [] : [state] });
          decorations[id][state] = await control.evaluate(el => getComputedStyle(el).textDecorationLine);
          expect.soft(decorations[id][state], `${id} ${state}`).toBe(id === 'inline-link-fixture' ? 'underline' : 'none');
        }
        // Visited styles are privacy-filtered: this cannot prove actual visited-history styling.
        // Source review checks the shared rule; no real media/history navigation is performed.
        await cdp.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: [] });
      }
      await cdp.detach();
      for (const id of ['link-watch-timelapse', 'link-download-timelapse', 'link-ffmpeg-list']) {
        const link = page.locator(`#${id}`);
        expect(await link.evaluate(el => el.tagName)).toBe('A');
        await expect(link).toHaveAttribute('href', /.+/);
        await link.focus();
        await expect(link).toBeFocused();
        expect(await link.evaluate(el => el.matches(':focus-visible') && getComputedStyle(el).outlineStyle !== 'none' && parseFloat(getComputedStyle(el).outlineWidth) > 0)).toBe(true);
      }
      await expect(page.locator('#link-watch-timelapse')).toHaveAttribute('target', '_blank');
      await expect(page.locator('#link-download-timelapse')).toHaveAttribute('download', '');
      await page.locator('#timelapse-mode').focus();
      // Daily Best at 390px: shorter configuration help moves both controls by
      // -84.890625px. The predecessor (75bc11ed) measured 1879 + 59/64 and
      // 1939 + 59/64. Content, attributes, settled styles and relative geometry match.
      const dailyMobile = mode === 'daily-best' && width === 390;
      const actions = page.locator('.timelapse-player-actions');
      const compareActions = () => expectVisualComparison(actions, 'visual:settings-followup:timelapse-player-actions', `${screenshotPrefix}-actions-${width}.png`, { animations: 'disabled' });
      if (dailyMobile) await expectAppCapture(actions, `${screenshotPrefix}-actions-${width}`, 59 / 64, info, compareActions);
      else await compareActions();
      const ffmpegLink = page.locator('#link-ffmpeg-list');
      const compareFfmpeg = () => expectVisualComparison(ffmpegLink, 'visual:settings-followup:timelapse-ffmpeg-link', `${screenshotPrefix}-ffmpeg-${width}.png`, { animations: 'disabled' });
      // a2cd4c1c06f9 HTML/CSS reproduces the unchanged All Photos 320px golden pixel-for-pixel.
      // Moving status near Generate changes only this downstream link's document phase:
      // 2684 + 3/64 → 2721 + 27/64; its DOM, resolved styles and relative geometry match exactly.
      if (mode === 'all' && width === 320) await expectAppCapture(ffmpegLink, `${screenshotPrefix}-ffmpeg-${width}`, 3 / 64, info, compareFfmpeg);
      else if (dailyMobile) await expectAppCapture(ffmpegLink, `${screenshotPrefix}-ffmpeg-${width}`, 59 / 64, info, compareFfmpeg);
      else await compareFfmpeg();
      const summary = range.locator('summary');
      for (const scale of [0.75, 2]) {
        await summary.evaluate((el, scale) => el.style.fontSize = `calc(var(--text-sm) * ${scale})`, scale);
        const metric = await assertCollapsedRange(range);
        expect.soft(Math.abs(metric.lineBoxTopInset - metric.lineBoxBottomInset), `text scale ${scale}: unused minimum target space is balanced`).toBeLessThanOrEqual(0.1);
        expect(metric.height).toBeGreaterThanOrEqual(46);
        expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
      }
      await summary.evaluate(el => el.style.removeProperty('font-size'));
      await summary.focus(); await summary.press('Space');
      await expect(range).toHaveJSProperty('open', true);
      for (const [id, value] of Object.entries(customRangeValues)) await page.locator(`#${id}`).fill(value);
      await summary.press('Enter'); await assertCollapsedRange(range);
      await summary.press('Space');
      for (const [id, value] of Object.entries(customRangeValues)) await expect(page.locator(`#${id}`)).toHaveValue(value);
      if (mode === 'all') {
        await summary.press('Enter');
        const params = await page.locator('#link-ffmpeg-list').evaluate(el => Object.fromEntries(new URL(el.href).searchParams));
        expect(params).toMatchObject({ mode: 'all', startDate: '2026-10-01', endDate: '2026-10-05', startTime: '08:00', endTime: '20:00', darkEnabled: 'true', blurEnabled: 'true', fogEnabled: 'true', terrarium: 'smoke-enclosure' });
        const renderRequests = [];
        await page.route('**/api/timelapse/render?*', route => {
          renderRequests.push({ terrarium: new URL(route.request().url()).searchParams.get('terrarium'), body: route.request().postDataJSON() });
          return route.fulfill({ json: { status: 'started' } });
        });
        await page.locator('#btn-generate-timelapse').click();
        await expect.poll(() => renderRequests.length).toBe(1);
        expect(renderRequests[0].terrarium).toBe(params.terrarium);
        for (const [key, value] of Object.entries(params).filter(([key]) => key !== 'terrarium')) expect(String(renderRequests[0].body[key])).toBe(value);
        geometry.requests = { params, renderRequests };
      } else {
        await expect(page.locator('#timelapse-mode')).toHaveValue('daily-best');
      }
      await info.attach(`${screenshotPrefix}-${width}-metrics`, { body: JSON.stringify({ geometry, decorations }), contentType: 'application/json' });
      if (mode !== 'all') {
        await page.goto('/style-guide', { waitUntil: 'networkidle' });
        const guide = page.getByRole('region', { name: 'Timelapse actions and custom range', exact: true });
        await expect(guide.locator('details')).toHaveJSProperty('open', false);
        const capture = await stabilizeGuideCapture(guide, width);
        try {
          await info.attach(`timelapse-guide-origin-${width}`, { body: JSON.stringify(capture.evidence), contentType: 'application/json' });
          await expectVisualComparison(guide, 'visual:settings-followup:timelapse-guide-region', `${screenshotPrefix}-guide-${width}.png`, { animations: 'disabled' });
        } finally { await capture.restore(); }
      } else {
        await expect(page.locator('#timelapse-mode')).toHaveValue('all');
      }
      expect(consoleErrors).toEqual([]);
    } finally { await cleanup(); }
  });
}

for (const [name, viewport] of [['desktop', { width: 1440, height: 1000 }], ['mobile', { width: 390, height: 844 }]]) {
  test(`timelapse source coverage and original-photo list stay truthful on ${name}`, async ({}, info) => {
    seedTrendsWorkspace();
    const { page, cleanup, consoleErrors } = await createSmokePage(test, info, { viewport });
    let status = { status: 'idle', mode: 'daily-best', videoExists: true, videoUrl: '/coverage-fixture.mp4', videoStats: { size: 1024, mtime: '2026-10-06T12:00:00Z' }, coverage: sourceCoverage, quality: sourceQuality };
    const renderRequests = [];
    await page.route('**/api/sensors/scan*', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ channels: [] }) }));
    await page.route('**/api/timelapse/render-status*', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify(status) }));
    await page.route('**/api/timelapse/videos?*', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ videos: [{ filename: 'timelapse_older.mp4', videoUrl: '/coverage-fixture.mp4', size: 1024 }] }) }));
    await page.route('**/coverage-fixture.mp4*', route => route.fulfill({ contentType: 'video/mp4', path: path.join(__dirname, '..', '..', 'public/demo/arcadia/media/arcadia-timelapse-clip.mp4') }));
    await page.route('**/api/timelapse/render?*', route => {
      renderRequests.push(route.request().postDataJSON());
      status = { ...status, status: 'rendering', phase: 'preparing', pct: 15, action: 'Selecting photos…', coverage: { ...sourceCoverage, encodedFrameCount: null } };
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ status: 'started' }) });
    });
    try {
      await page.goto('/?tab=tab-settings&settings=timelapse-capture', { waitUntil: 'networkidle' });
      const panel = page.getByRole('region', { name: 'Video source coverage', exact: true });
      await expect(panel).toBeVisible();
      await expect(panel.locator('.timelapse-coverage-metrics dd')).toHaveText(['5 of 120', '300']);
      await expect(panel).toContainText('2026-10-01 08:15:00 → 2026-10-05 17:40:00');
      await expect(panel).toContainText('no timezone conversion');
      await expect(panel).toContainText('later arrivals need another render');
      await expect(panel.locator('details')).toHaveJSProperty('open', false);
      await revealCoverageForScreenshot(panel);
      await expectAppCapture(panel, `timelapse-coverage-${name}.png`, appCapturePhases.coverage[name], info,
        () => expectVisualComparison(panel, 'visual:settings-followup:timelapse-coverage-panel', `timelapse-coverage-${name}.png`, { animations: 'disabled' }));
      const disclosure = panel.locator('summary');
      await disclosure.focus();
      await disclosure.press('Space');
      await expect(disclosure).toBeFocused();
      expect(await disclosure.evaluate(el => getComputedStyle(el).outlineStyle !== 'none' && parseFloat(getComputedStyle(el).outlineWidth) > 0)).toBe(true);
      await expect(panel.locator('details')).toHaveJSProperty('open', true);
      await expect(panel).toContainText('Daily Best alternatives not selected');
      await expect(panel).toContainText('08:00–20:00 each day · inclusive');
      await page.locator('#timelapse-mode').focus();
      await revealCoverageForScreenshot(panel);
      await expectAppCapture(panel, `timelapse-coverage-details-${name}.png`, appCapturePhases.coverage[name], info,
        () => expectVisualComparison(panel, 'visual:settings-followup:timelapse-coverage-details', `timelapse-coverage-details-${name}.png`, { animations: 'disabled' }));
      await page.locator('.timelapse-range summary').click();
      for (const [id, value] of Object.entries(customRangeValues)) await page.locator(`#${id}`).fill(value);
      await page.locator('.timelapse-range summary').click();
      await page.locator('#timelapse-mode').selectOption('all');
      await page.locator('#timelapse-dark-enabled').uncheck();
      await page.locator('#timelapse-blur-threshold').evaluate(el => { el.value = '60'; el.dispatchEvent(new Event('input', { bubbles: true })); });
      const params = await page.locator('#link-ffmpeg-list').evaluate(el => Object.fromEntries(new URL(el.href).searchParams));
      expect(params).toMatchObject({ mode: 'all', startDate: '2026-10-01', endDate: '2026-10-05', startTime: '08:00', endTime: '20:00', darkEnabled: 'false', blurEnabled: 'true', fogEnabled: 'true', darkThreshold: '35', blurThreshold: '60', condensationThreshold: '25', crossfade: 'true', terrarium: 'smoke-enclosure' });
      expect(params).not.toHaveProperty('stabilize');
      await page.locator('#btn-generate-timelapse').click();
      await expect(page.locator('#timelapse-progress-container')).toBeVisible();
      await expect(panel).toBeHidden();
      await expect(page.locator('#timelapse-render-status')).toContainText('Current render');
      expect(renderRequests).toHaveLength(1);
        for (const [key, value] of Object.entries(params).filter(([key]) => key !== 'terrarium')) expect(String(renderRequests[0][key])).toBe(value);
      status = { ...status, status: 'idle', mode: 'all', coverage: { ...sourceCoverage,
        available: null, excludedRange: null, availabilityReason: 'archive_budget',
        selected: { ...sourceCoverage.selected, count: 91, firstTimestamp: '2026-10-01T08:15', lastTimestamp: '2026-10-05T17:40' }, encodedFrameCount: 91 },
        quality: { ...sourceQuality, included: 91, excluded_sampling: 0 } };
      await expect(panel).toBeVisible();
      await expect(panel.locator('.timelapse-coverage-metrics dd')).toHaveText(['91', '91']);
      await expect(panel).toContainText('Archive availability unavailable. Inventory scan limit reached.');
      await expect(panel).toContainText('2026-10-01 08:15 → 2026-10-05 17:40.');
      await expect(panel).not.toContainText('08:15:00');
      await expect(panel).not.toContainText('2026-09-30');
      await expect(panel).not.toContainText('Source coverage unavailable for this video');
      await expect(panel.locator('details')).toHaveJSProperty('open', false);
      await expect(page.locator('#toast-container .toast')).toHaveCount(0);
      await revealCoverageForScreenshot(panel);
      await expectAppCapture(panel, `timelapse-coverage-inventory-unavailable-${name}.png`, appCapturePhases.inventory[name], info,
        () => expectVisualComparison(panel, 'visual:settings-followup:timelapse-coverage-inventory-unavailable', `timelapse-coverage-inventory-unavailable-${name}.png`, { animations: 'disabled' }));
      await panel.locator('summary').click();
      await expect(panel.locator('details')).toHaveJSProperty('open', true);
      const accounting = await panel.locator('.timelapse-coverage-details dl > div').evaluateAll(rows =>
        Object.fromEntries(rows.map(row => [row.querySelector('dt').textContent, row.querySelector('dd').textContent])));
      expect(accounting).toMatchObject({ 'Available photo range': 'Unavailable', 'Outside requested range': 'Unavailable',
        'Photos considered in requested range': '100', 'Historical exclusions': '2', 'Quality exclusions': '3',
        'Unavailable photos': '4', 'Daily Best alternatives not selected': '0', 'Cannot group by date': '0',
        'Available photos with unknown timestamps': 'Unavailable', 'Selected photos with unknown timestamps': '0' });
      await page.locator('#timelapse-mode').focus();
      await revealCoverageForScreenshot(panel);
      await expectAppCapture(panel, `timelapse-coverage-inventory-unavailable-details-${name}.png`, appCapturePhases.inventory[name], info,
        () => expectVisualComparison(panel, 'visual:settings-followup:timelapse-coverage-inventory-unavailable-details', `timelapse-coverage-inventory-unavailable-details-${name}.png`, { animations: 'disabled' }));
      await page.locator('#timelapse-video-select').selectOption('timelapse_older.mp4');
      await expect(panel).toContainText('Source coverage unavailable for this video');
      await expect(panel.locator('.timelapse-coverage-metrics')).toHaveCount(0);
      await expect(page.locator('#timelapse-player-title')).toHaveText('Saved Timelapse');
      await expect(page.locator('#timelapse-player-meta')).not.toContainText('Generated');
      await expect(page.locator('#toast-container .toast')).toHaveCount(0);
      await revealCoverageForScreenshot(panel);
      await expectAppCapture(panel, `timelapse-coverage-unknown-${name}.png`, appCapturePhases.inventory[name], info,
        () => expectVisualComparison(panel, 'visual:settings-followup:timelapse-coverage-unknown', `timelapse-coverage-unknown-${name}.png`, { animations: 'disabled' }));
      const metrics = await panel.evaluate(el => ({ width: el.getBoundingClientRect().width, overflow: document.documentElement.scrollWidth > innerWidth }));
      expect(metrics.overflow).toBe(false);
      await info.attach(`timelapse-coverage-${name}-request`, { body: JSON.stringify({ params, renderRequests, accounting, metrics }), contentType: 'application/json' });
      expect(consoleErrors).toEqual([]);
    } finally { await cleanup(); }
  });
}

async function assertCollapsedRange(range) {
  await expect(range).toHaveJSProperty('open', false);
  await expect(range).not.toHaveAttribute('open');
  await expect(range.locator('.timelapse-range-grid')).toBeHidden();
  await expect(range.locator('small')).toBeHidden();
  for (const id of Object.keys(customRangeValues)) await expect(range.locator(`#${id}`)).toBeHidden();
  const metrics = await measureRange(range);
  const { touch, fine, space3, space4 } = metrics.tokens;
  expect(metrics.marker, 'native disclosure marker remains available').toBe('list-item');
  expect(metrics.summaryHeight, 'summary tap target').toBeGreaterThanOrEqual(touch);
  expect(metrics.summaryPadding.top, 'balanced summary top padding').toBe(space3);
  expect(metrics.summaryPadding.bottom, 'balanced summary bottom padding').toBe(space3);
  // Only the summary and two borders occupy the closed card; hidden fields/help add no space.
  expect(metrics.topInset, 'no blank band above the summary').toBeCloseTo(fine, 0);
  expect(metrics.bottomInset, 'no reserved content below the summary').toBeCloseTo(fine, 0);
  const compactHeight = Math.max(touch, metrics.lineCount * metrics.lineHeight + 2 * space3) + 2 * fine;
  expect(metrics.height, 'closed card fits its wrapped caption and token padding').toBeLessThanOrEqual(compactHeight + 1);
  expect(metrics.actionGap, 'Generate follows at the normal stack gap').toBeCloseTo(space4, 0);
  return metrics;
}

async function assertExpandedRange(range, name) {
  await expect(range).toHaveJSProperty('open', true);
  await expect(range.locator('small')).toBeVisible();
  for (const id of Object.keys(customRangeValues)) await expect(range.locator(`#${id}`)).toBeVisible();
  const metrics = await measureRange(range);
  const { touch, fine, space2, space3, space4 } = metrics.tokens;
  expect(metrics.fieldGap, 'space between summary and expanded fields').toBeCloseTo(space2, 0);
  expect(metrics.gridGap, 'expanded grid spacing').toBe(space4);
  expect(metrics.helperGap, 'space before range help').toBeCloseTo(space3, 0);
  expect(metrics.helperBottomInset, 'expanded bottom padding').toBeCloseTo(space4 + fine, 0);
  expect(metrics.actionGap).toBeCloseTo(space4, 0);
  for (const field of metrics.fields) {
    expect(field.inputHeight, 'date/time tap target').toBeGreaterThanOrEqual(touch);
    expect(field.labelGap, 'label/input spacing').toBe(space2);
    expect(field.inputRight, 'date/time input stays inside its label').toBeLessThanOrEqual(field.right + 1);
  }
  const [fromDate, toDate, fromTime, toTime] = metrics.fields;
  if (name === 'mobile') {
    for (let index = 1; index < metrics.fields.length; index++) {
      expect(metrics.fields[index].top - metrics.fields[index - 1].bottom, 'single-column field gap').toBeCloseTo(space4, 0);
    }
  } else {
    expect(toDate.top).toBeCloseTo(fromDate.top, 0);
    expect(toTime.top).toBeCloseTo(fromTime.top, 0);
    expect(toDate.left - fromDate.right, 'desktop column gap').toBeCloseTo(space4, 0);
    expect(fromTime.top - fromDate.bottom, 'desktop row gap').toBeCloseTo(space4, 0);
  }
  return metrics;
}

for (const [name, viewport] of [['desktop', { width: 1440, height: 1000 }], ['mobile', { width: 390, height: 844 }]]) {
  test(`timelapse starts expanded with a compact closed custom range on ${name}`, async ({}, info) => {
    seedTrendsWorkspace();
    const { page, cleanup, consoleErrors } = await createSmokePage(test, info, { viewport });
    const probeRequests = [];
    await page.route('**/api/sensors/latest*', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ probe_series: [{ recorded_label: 'upper', name: 'Upper probe' }] }) }));
    page.on('request', request => { if (new URL(request.url()).pathname === '/api/sensors/latest') probeRequests.push(request.url()); });
    await page.route('**/api/sensors/scan*', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ channels: [] }) }));
    await page.route('**/api/timelapse/render-status*', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ status: 'idle', darkEnabled: true, blurEnabled: true, fogEnabled: true, mode: 'daily-best', stabilization: { status: 'bypassed', reason: 'crop_budget_exceeded' }, videoExists: true, videoUrl: '/settings-fixture.mp4', videoStats: { size: 1024, mtime: '2026-09-06T12:00:00Z' } }) }));
    await page.route('**/settings-fixture.mp4*', route => route.fulfill({ contentType: 'video/mp4', path: path.join(__dirname, '..', '..', 'public/demo/arcadia/media/arcadia-timelapse-clip.mp4') }));
    const renderRequests = [];
    await page.route('**/api/timelapse/render?*', route => {
      const request = route.request();
      renderRequests.push({ method: request.method(), terrarium: new URL(request.url()).searchParams.get('terrarium'), body: request.postDataJSON() });
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ status: 'started' }) });
    });
    try {
      const response = await page.goto('/?tab=tab-settings&settings=timelapse-capture', { waitUntil: 'networkidle' });
      const section = page.locator('#timelapse-settings-section');
      await expect(section.locator('.settings-section-toggle')).toHaveAttribute('aria-expanded', 'true');
      const range = section.locator('.timelapse-range');
      const summary = range.locator('summary');
      // Check the served markup before runtime setup, not just a JS-modified disclosure state.
      const nativeInitialState = await page.evaluate(html => {
        const source = new DOMParser().parseFromString(html, 'text/html');
        return { closed: !source.querySelector('.timelapse-range').open, outerExpanded: source.querySelector('#timelapse-settings-section').dataset.defaultExpanded === 'true' };
      }, await response.text());
      expect(nativeInitialState).toEqual({ closed: true, outerExpanded: true });
      await expect(summary).toHaveText('Custom date & time range (optional)');
      await expect(summary.locator('.ph-calendar-blank')).toHaveCount(1);
      const collapsedMetrics = await assertCollapsedRange(range);
      await expectVisualComparison(range, 'visual:settings-followup:timelapse-range-collapsed', `timelapse-range-collapsed-${name}.png`, { animations: 'disabled' });
      const stabilize = page.getByRole('switch', { name: 'Stabilize timelapse', exact: true });
      await expect(stabilize).toBeVisible();
      await expect(stabilize).toBeChecked();
      await expect(page.locator('#timelapse-render-status')).toContainText('Original framing used · alignment unavailable. Alignment would crop too much of the image.');
      await expectVisualComparison(stabilize.locator('xpath=ancestor::label'), 'visual:settings-followup:timelapse-stabilization-switch', `timelapse-stabilization-${name}.png`, { animations: 'disabled' });
      await stabilize.focus();
      await expect(stabilize).toBeFocused();
      expect(await stabilize.evaluate(el => parseFloat(getComputedStyle(el).outlineWidth))).toBeGreaterThan(0);
      await stabilize.press('Space');
      await expect(stabilize).not.toBeChecked();
      expect(await page.evaluate(() => localStorage.getItem('gaia:timelapse-stabilize:smoke-enclosure'))).toBe('false');
      await page.reload({ waitUntil: 'networkidle' });
      await expect(stabilize).not.toBeChecked();
      await expect(page.locator('#toast-container')).not.toContainText('Refresh was blocked');
      await assertCollapsedRange(range);
      await page.locator('#timelapse-mode').selectOption('all');
      await expect(stabilize).toBeVisible();
      await page.locator('#timelapse-mode').selectOption('daily-best');
      await expect(page.locator('#timelapse-output')).toHaveValue('overwrite');
      for (const id of Object.keys(customRangeValues)) await expect(page.locator(`#${id}`)).toHaveValue('');
      const defaultPayload = {
        mode: 'daily-best', output: 'overwrite', downscaleHd: false,
        darkEnabled: true, blurEnabled: true, fogEnabled: true,
        crossfade: true, stabilize: false,
        blurThreshold: 35, darkThreshold: 35, condensationThreshold: 25
      };
      // A generation with the unopened blank range retains the exact default selection payload.
      await page.locator('#btn-generate-timelapse').click();
      await expect.poll(() => renderRequests.length).toBe(1);
      expect(renderRequests[0]).toEqual({ method: 'POST', terrarium: 'smoke-enclosure', body: defaultPayload });
      await expect(page.locator('#btn-generate-timelapse')).toBeEnabled();
      await summary.focus();
      await summary.press('Space');
      await expect(summary).toBeFocused();
      expect(await summary.evaluate(el => el.matches(':focus-visible') && getComputedStyle(el).outlineStyle !== 'none' && parseFloat(getComputedStyle(el).outlineWidth) > 0)).toBe(true);
      const expandedMetrics = await assertExpandedRange(range, name);
      expect(expandedMetrics.height - collapsedMetrics.height, 'expanded card contains actual fields and helper').toBeGreaterThan(2 * expandedMetrics.tokens.touch + expandedMetrics.tokens.space4);
      // Native programmatic centering must account for app chrome, before any test-only reveal.
      await range.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
      const centeredScroll = await assertControlClearOfStickyChrome(summary);
      const { focusedBefore, focusedScroll, keyboardBefore, keyboardScroll } = await exerciseOccludedNativeFocus(page, summary, stabilize, name);
      await page.screenshot({ path: info.outputPath(`timelapse-native-focus-${name}.png`), animations: 'disabled' });
      // Keyboard Space opens and Enter closes the native disclosure.
      await summary.press('Enter');
      await assertCollapsedRange(range);
      // Exercise real touch events at the mobile viewport without changing the shared fixture.
      const touch = name === 'mobile' ? await page.context().newCDPSession(page) : null;
      if (touch) await touch.send('Emulation.setTouchEmulationEnabled', { enabled: true });
      const pointerChecks = [];
      const toggleByPointer = async () => {
        const before = await occludeControlBehindStickyChrome(summary, stabilize);
        await summary.evaluate(el => el.scrollIntoView({ block: 'nearest', behavior: 'instant' }));
        console.info('TIMELAPSE_NATIVE_POINTER', JSON.stringify({ name, before, after: await measureControlChrome(summary) }));
        const target = await assertControlClearOfStickyChrome(summary);
        expect(target.scroll, 'Native nearest reveal scrolls backward out of sticky occlusion').toBeLessThan(before.scroll);
        pointerChecks.push({ input: touch ? 'touch' : 'mouse', before, ...target });
        if (!touch) return summary.click();
        const point = target.point;
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      };
      await toggleByPointer();
      await expect(range).toHaveJSProperty('open', true);
      for (const [id, value] of Object.entries(customRangeValues)) await page.locator(`#${id}`).fill(value);
      await page.locator('#timelapse-mode').focus();
      await expectAppCapture(range, `timelapse-range-expanded-${name}.png`, appCapturePhases.range[name], info,
        () => expectVisualComparison(range, 'visual:settings-followup:timelapse-range-expanded', `timelapse-range-expanded-${name}.png`, { animations: 'disabled' }));
      await toggleByPointer();
      await assertCollapsedRange(range);
      await toggleByPointer();
      await assertExpandedRange(range, name);
      for (const [id, value] of Object.entries(customRangeValues)) await expect(page.locator(`#${id}`)).toHaveValue(value);
      await toggleByPointer();
      await assertCollapsedRange(range);
      // Closing a filled disclosure must not discard or omit its selection from generation.
      await page.locator('#btn-generate-timelapse').click();
      await expect.poll(() => renderRequests.length).toBe(2);
      expect(renderRequests[1]).toEqual({ method: 'POST', terrarium: 'smoke-enclosure', body: {
        ...defaultPayload, startDate: '2026-10-01', endDate: '2026-10-05', startTime: '08:00', endTime: '20:00'
      } });
      await expect(page.locator('#btn-generate-timelapse')).toBeEnabled();
      await toggleByPointer();
      for (const [id, value] of Object.entries(customRangeValues)) await expect(page.locator(`#${id}`)).toHaveValue(value);
      if (touch) await touch.detach();
      for (const id of ['timelapse-mode', 'timelapse-output', 'timelapse-start-date', 'timelapse-end-date', 'timelapse-start-time', 'timelapse-end-time', 'btn-generate-timelapse', 'link-ffmpeg-list']) await expect(page.locator(`#${id}`)).toBeVisible();
      const metrics = await section.evaluate(el => ({
        overflow: document.documentElement.scrollWidth > innerWidth,
        controls: [...el.querySelectorAll('select, .timelapse-range-grid input')].map(input => ({ height: input.getBoundingClientRect().height, color: getComputedStyle(input).color, background: getComputedStyle(input).backgroundColor })),
        toggles: [...el.querySelectorAll('.timelapse-toggle-row')].map(row => ({ display: getComputedStyle(row).display, gap: getComputedStyle(row).gap, border: getComputedStyle(row).borderTopWidth }))
      }));
      expect(metrics.overflow).toBe(false);
      expect(metrics.controls.every(control => control.height >= 44 && control.background !== 'rgba(0, 0, 0, 0)')).toBe(true);
      expect(metrics.toggles.every(toggle => toggle.display === 'flex' && parseFloat(toggle.gap) >= 12 && parseFloat(toggle.border) >= 1)).toBe(true);
      await expect(page.locator('#timelapse-player-card')).toBeVisible();
      await expect(page.locator('#timelapse-video-select')).toBeVisible();
      const videoSelectBox = await page.locator('#timelapse-video-select').boundingBox();
      expect(videoSelectBox.width).toBeGreaterThan(150);
      await expect(page.locator('#btn-generate-timelapse')).toHaveClass(/primary/);
      const media = await section.evaluate(el => {
        const card = el.getBoundingClientRect(), video = el.querySelector('video').getBoundingClientRect(), player = el.querySelector('#timelapse-player-card').getBoundingClientRect(), button = el.querySelector('#btn-generate-timelapse').getBoundingClientRect();
        return { videoWidth: video.width, cardWidth: card.width, videoRight: video.right, cardRight: card.right, gap: player.top - button.bottom };
      });
      expect(media.videoWidth).toBeLessThan(media.cardWidth);
      expect(media.videoRight).toBeLessThanOrEqual(media.cardRight);
      expect(media.gap).toBeGreaterThanOrEqual(16);
      // Scroll the document rather than cropping a tall card behind sticky app chrome.
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: info.outputPath(`timelapse-${name}.png`), fullPage: true, animations: 'disabled' });
      await info.attach(`timelapse-${name}-metrics`, { body: JSON.stringify(metrics), contentType: 'application/json' });
      await info.attach(`timelapse-range-${name}-metrics`, { body: JSON.stringify({ collapsed: collapsedMetrics, expanded: expandedMetrics, renderRequests }), contentType: 'application/json' });
      await info.attach(`timelapse-scroll-${name}`, { body: JSON.stringify({ centeredScroll, focusedBefore, focusedScroll, keyboardBefore, keyboardScroll, pointerChecks }), contentType: 'application/json' });
      console.info('TIMELAPSE_SCROLL', JSON.stringify({ name, centeredScroll, focusedBefore, focusedScroll, keyboardBefore, keyboardScroll, pointerChecks }));
      expect(probeRequests).toEqual([]);
      await page.locator('#settings-subpage-chip-setup-hardware').click();
      await page.locator('#dashboard-config-section .settings-section-toggle').click();
      await expect(page.locator('#dashboard-config-section #temperature-unit')).toBeVisible();
      await expect(page.locator('#overview-reading-probe')).toContainText('Upper probe');
      expect(probeRequests.length).toBeGreaterThan(0);
      expect(probeRequests.every(url => new URL(url).searchParams.get('terrarium') === 'smoke-enclosure')).toBe(true);
      const discovered = probeRequests.length;
      await expect(page.locator('#system-engine-section, .sidebar-logo')).toHaveCount(0);
      await page.locator('#settings-subpage-chip-timelapse-capture').click();
      await expect(section.locator('.settings-section-toggle')).toHaveAttribute('aria-expanded', 'true');
      const originalFontSize = await page.evaluate(() => {
        const original = document.documentElement.style.fontSize;
        document.documentElement.style.fontSize = '200%';
        return original;
      });
      try {
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const enlarged = await exerciseOccludedNativeFocus(page, summary, stabilize, `${name}-200-percent`);
        await info.attach(`timelapse-enlarged-native-focus-${name}`, { body: JSON.stringify(enlarged), contentType: 'application/json' });
        await page.screenshot({ path: info.outputPath(`timelapse-native-focus-${name}-200-percent.png`), animations: 'disabled' });
      } finally {
        await page.evaluate(original => {
          if (original) document.documentElement.style.fontSize = original;
          else document.documentElement.style.removeProperty('font-size');
        }, originalFontSize);
      }
      await page.setViewportSize({ width: 700, height: 320 });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await summary.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
      const shortLandscapeScroll = await assertControlClearOfStickyChrome(summary);
      expect(shortLandscapeScroll.chrome, 'Short landscape has no sticky chrome to reserve').toHaveLength(0);
      expect(shortLandscapeScroll.scrollPaddingTop, 'Static chrome leaves no unused scroll padding').toBe('auto');
      await info.attach(`timelapse-static-landscape-${name}`, { body: JSON.stringify(shortLandscapeScroll), contentType: 'application/json' });
      console.info('TIMELAPSE_STATIC_LANDSCAPE', JSON.stringify({ name, ...shortLandscapeScroll }));
      expect(consoleErrors).toEqual([]);
      expect(probeRequests).toHaveLength(discovered);
    } finally { await cleanup(); }
  });
}

// U2: the cancel button must occupy the same action-stack column as Generate and the FFmpeg link.
for (const [name, viewport] of [['desktop', { width: 1440, height: 1000 }], ['mobile', { width: 390, height: 844 }]]) {
  test(`timelapse cancel button matches the action stack width on ${name}`, async ({}, info) => {
    seedTrendsWorkspace();
    const { page, cleanup, consoleErrors } = await createSmokePage(test, info, { viewport });
    await page.route('**/api/sensors/scan*', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ channels: [] }) }));
    await page.route('**/api/timelapse/render-status*', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ status: 'rendering', pct: 45, action: 'Encoding video with FFmpeg…', elapsedMs: 12000, darkEnabled: true, blurEnabled: true, fogEnabled: true, mode: 'daily-best', stabilization: { status: 'pending', enabled: true }, videoExists: false }) }));
    try {
      await page.goto('/?tab=tab-settings&settings=timelapse-capture', { waitUntil: 'networkidle' });
      const progress = page.locator('#timelapse-progress-container');
      const cancel = page.locator('#btn-cancel-timelapse');
      await expect(progress).toBeVisible();
      await expect(cancel).toBeVisible();
      await expect(page.locator('#timelapse-stabilize')).toBeDisabled();
      await expect(page.locator('#timelapse-controls-container')).toHaveAttribute('aria-busy', 'true');
      await expect(page.locator('#timelapse-render-status')).toHaveText('Aligning frames…');
      const metrics = await page.evaluate(() => {
        const box = id => {
          const rect = document.getElementById(id).getBoundingClientRect();
          return { left: rect.left, width: rect.width, height: rect.height };
        };
        return {
          generate: box('btn-generate-timelapse'),
          ffmpeg: box('link-ffmpeg-list'),
          cancel: box('btn-cancel-timelapse'),
          overflow: document.documentElement.scrollWidth > innerWidth
        };
      });
      expect(metrics.overflow, `${name} overflow`).toBe(false);
      expect(metrics.cancel.height, `${name} cancel touch target`).toBeGreaterThanOrEqual(44);
      // Same grid column as the other stack actions; 0.5px covers sub-pixel grid rounding.
      expect(metrics.cancel.left, `${name} cancel left`).toBeCloseTo(metrics.generate.left, 0);
      expect(metrics.cancel.width, `${name} cancel width`).toBeCloseTo(metrics.generate.width, 0);
      expect(metrics.ffmpeg.left, `${name} ffmpeg left`).toBeCloseTo(metrics.generate.left, 0);
      expect(metrics.ffmpeg.width, `${name} ffmpeg width`).toBeCloseTo(metrics.generate.width, 0);
      await info.attach(`timelapse-cancel-${name}-metrics`, { body: JSON.stringify(metrics), contentType: 'application/json' });
      expect(consoleErrors).toEqual([]);
    } finally { await cleanup(); }
  });
}

registerTimelapseQualityCacheCases();
