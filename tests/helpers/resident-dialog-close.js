const { expect } = require('@playwright/test');

// Inspect the current scroll position. A Playwright click or focus first could hide clipping.
async function expectResidentClose(modal) {
  const notes = await modal.getAttribute('id') === 'resident-notes-modal';
  const button = modal.locator('[data-notes-close], [data-weight-close], .btn-close');
  await expect(button).toHaveCount(1);
  await expect(modal.getByRole('button', { name: /^Close\b/i, includeHidden: true })).toHaveCount(1);
  await expect(button).toHaveAccessibleName(notes ? 'Close notes' : 'Close measurements');
  await expect(button).toHaveText('×');
  await expect(button).toHaveClass(/\bbtn-close\b/);
  await expect(button).toBeEnabled();
  await expect(button).toBeInViewport({ ratio: 1 });
  const geometry = await button.evaluate(node => {
    const card = node.closest('.weight-dialog-card');
    const bounds = card.getBoundingClientRect();
    const body = card.querySelector('.weight-dialog-body').getBoundingClientRect();
    const rect = node.getBoundingClientRect();
    const xs = [rect.left + 3, rect.left + rect.width / 2, rect.right - 3];
    const ys = [rect.top + 3, rect.top + rect.height / 2, rect.bottom - 3];
    return {
      width: rect.width, height: rect.height, top: rect.top - bounds.top, right: bounds.right - rect.right,
      gap: body.top - rect.bottom, hits: xs.every(x => ys.every(y => node.contains(document.elementFromPoint(x, y)))),
      fits: bounds.top >= 0 && bounds.bottom <= innerHeight + 1 && card.scrollWidth <= card.clientWidth + 1,
      status: [...card.querySelectorAll('.weight-dialog-header span')].filter(el => el.getClientRects().length).map(el => {
        const box = el.getBoundingClientRect();
        return Boolean(el.textContent.trim()) && box.right < rect.left && box.top >= bounds.top && box.bottom <= body.top;
      })
    };
  });
  expect(geometry).toMatchObject({ hits: true, fits: true, status: [true] });
  expect(geometry.width).toBeGreaterThanOrEqual(44);
  expect(geometry.height).toBeGreaterThanOrEqual(44);
  expect(geometry.top).toBeCloseTo(9, 0);
  expect(geometry.right).toBeGreaterThanOrEqual(12);
  expect(geometry.right).toBeLessThanOrEqual(21);
  expect(geometry.gap).toBeGreaterThanOrEqual(4);
  return button;
}

// Sample before any locator action can reveal a clipped control on the test's behalf.
async function historyFocus(page, info, phase) {
  const state = await page.evaluate(() => {
    const active = document.activeElement;
    // A removed target can leave the open dialog with focus on document.body.
    const card = active.closest('.system-dialog-card, .weight-dialog-card') || document.querySelector('.weight-modal:not([hidden]) .weight-dialog-card');
    const body = card.querySelector('.weight-dialog-body') || card;
    const rect = active.getBoundingClientRect(), bounds = body.getBoundingClientRect();
    const clip = body.contains(active) ? bounds : card.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return {
      focus: active.id || active.tagName, ring: getComputedStyle(active).outlineStyle,
      viewport: [innerWidth, innerHeight], pageY: scrollY, lock: document.body.style.top,
      body: [bounds.top, bounds.bottom], scrollTop: body.scrollTop, field: [rect.top, rect.bottom],
      visible: card.contains(active) && rect.top >= Math.max(clip.top, 0) && rect.bottom <= Math.min(clip.bottom, innerHeight) &&
        rect.left >= Math.max(clip.left, 0) && rect.right <= Math.min(clip.right, innerWidth) && active.contains(hit)
    };
  });
  // Body attachments stay with this attempt in failure traces and JSON review reports
  // without a separate output file for every successful keyboard stop.
  await info.attach(`${phase}.json`, { body: JSON.stringify(state), contentType: 'application/json' });
  const shot = await page.screenshot({ animations: 'disabled', caret: 'hide' });
  await info.attach(`${phase}.png`, { body: shot, contentType: 'image/png' });
  return state;
}

module.exports = { expectResidentClose, historyFocus };
