const { expect } = require('@playwright/test');

async function expectPickerNameReachable(page, option, everyLine = false) {
  const panel = page.locator('#terrarium-picker-panel');
  const flow = await panel.evaluate(el => {
    const frame = el.getBoundingClientRect(), style = getComputedStyle(el);
    return { reflow: el.closest('.app-header').classList.contains('picker-reflow'),
      top: frame.top, bottom: frame.bottom, viewport: innerHeight, width: innerWidth,
      inset: parseFloat(style.paddingTop) + parseFloat(style.borderTopWidth) };
  });
  if (flow.reflow && (flow.top < 0 || flow.bottom > flow.viewport)) {
    // Opening itself must not scroll. A real user can then scroll the document
    // beside the list before reading its wrapped options with the list scrollbar.
    await page.mouse.move(flow.width - 2, flow.viewport / 2);
    await page.mouse.wheel(0, flow.bottom > flow.viewport
      ? Math.ceil(flow.bottom - flow.viewport + flow.inset) : Math.floor(flow.top - flow.inset));
    await expect.poll(() => panel.evaluate(el => el.getBoundingClientRect().bottom)).toBeLessThanOrEqual(flow.viewport);
    await expect.poll(() => panel.evaluate(el => el.getBoundingClientRect().top)).toBeGreaterThanOrEqual(0);
  }
  const evidence = await option.evaluate((button, all) => {
    const name = button.querySelector('.terrarium-picker-option-name');
    const panel = button.closest('.terrarium-picker-panel');
    const range = document.createRange();
    range.selectNodeContents(name);
    const initial = [...range.getClientRects()];
    const nameBox = name.getBoundingClientRect();
    const rowBox = button.getBoundingClientRect();
    const style = getComputedStyle(name);
    const frameStyle = getComputedStyle(panel);
    const border = parseFloat(frameStyle.borderTopWidth);
    const inset = border + parseFloat(frameStyle.paddingTop);
    const initialFrame = panel.getBoundingClientRect();
    // If a complete row fits, scroll that whole touch target into the panel before reading it.
    // Oversized rows are read line-by-line below, without pretending their full box can fit.
    if (rowBox.height <= initialFrame.height - 2 * inset) {
      if (rowBox.top < initialFrame.top + inset) panel.scrollTop += rowBox.top - initialFrame.top - inset;
      else if (rowBox.bottom > initialFrame.bottom - inset) panel.scrollTop += rowBox.bottom - initialFrame.bottom + inset;
    }
    const indices = all ? initial.map((_, i) => i) : [...new Set([0, initial.length - 1])];
    const visited = indices.map(index => {
      let line = range.getClientRects()[index];
      let frame = panel.getBoundingClientRect();
      if (line.top < frame.top + border || line.bottom > frame.bottom - border) {
        panel.scrollTop += line.top - frame.top - inset;
      }
      line = range.getClientRects()[index];
      frame = panel.getBoundingClientRect();
      const point = { x: (line.left + line.right) / 2, y: (line.top + line.bottom) / 2 };
      return { index, point, visible: line.top >= Math.max(0, frame.top + border)
        && line.bottom <= Math.min(innerHeight, frame.bottom - border)
        && line.left >= frame.left + border && line.right <= frame.right - border,
        hit: button.contains(document.elementFromPoint(point.x, point.y)), scroll: panel.scrollTop };
    });
    return { text: name.textContent, whiteSpace: style.whiteSpace, overflow: style.overflow, ellipsis: style.textOverflow,
      clientWidth: name.clientWidth, scrollWidth: name.scrollWidth, clientHeight: name.clientHeight, scrollHeight: name.scrollHeight,
      lines: initial.length, visited, rowHeight: rowBox.height, frameHeight: panel.getBoundingClientRect().height - 2 * inset,
      ownContentFits: initial.every(line => line.top >= nameBox.top && line.bottom <= nameBox.bottom
        && line.left >= nameBox.left && line.right <= nameBox.right) && nameBox.top >= rowBox.top && nameBox.bottom <= rowBox.bottom,
      panelWidth: panel.scrollWidth, panelClientWidth: panel.clientWidth,
      documentWidth: document.documentElement.scrollWidth, viewportWidth: innerWidth,
      documentScroll: scrollY, panel: panel.getBoundingClientRect().toJSON(),
      horizontalOverflow: panel.scrollWidth > panel.clientWidth };
  }, everyLine);
  expect(evidence.whiteSpace).toBe('normal');
  expect(evidence.overflow).toBe('visible');
  expect(evidence.ellipsis).not.toBe('ellipsis');
  expect(evidence.scrollWidth).toBeLessThanOrEqual(evidence.clientWidth);
  expect(evidence.scrollHeight).toBeLessThanOrEqual(evidence.clientHeight + 1);
  expect(evidence.ownContentFits, 'The complete name fits its own row, without clipping or line clamping').toBe(true);
  expect(evidence.horizontalOverflow, JSON.stringify(evidence)).toBe(false);
  expect(evidence.visited.every(line => line.visible && line.hit), JSON.stringify(evidence)).toBe(true);
  if (evidence.rowHeight <= evidence.frameHeight) await expect(option).toBeInViewport({ ratio: 1 });
  return evidence;
}

module.exports = { expectPickerNameReachable };
