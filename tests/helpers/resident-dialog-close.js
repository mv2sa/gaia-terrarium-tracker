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

module.exports = { expectResidentClose };
