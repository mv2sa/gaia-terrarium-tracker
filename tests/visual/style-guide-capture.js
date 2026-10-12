const fs = require('fs');

// Preserve existing clips when new examples above them change Blink's 1/64px layout
// origin. Adjust normal flow, not a transform/relative top: those move painted pixels
// after descendant text has already snapped to its original layout origin.
async function preserveCaptureOrigin(section, phase, { flowStart = section, peers = [section] } = {}) {
  if (!(phase >= 0 && phase < 1)) throw new Error('Capture phase must be a fractional pixel.');
  const target = await section.elementHandle();
  const start = await flowStart.elementHandle();
  const nodes = await Promise.all(peers.map(peer => peer.elementHandle()));
  const geometry = await section.page().evaluate(({ target, start, nodes, phase }) => {
    if (!document.body.classList.contains('style-guide-page')) throw new Error('Capture normalization is style-guide only.');
    const bounds = node => {
      const rect = node.getBoundingClientRect();
      return { x: rect.x, documentY: rect.y + scrollY, width: rect.width, height: rect.height };
    };
    const before = nodes.map(bounds);
    const originalMargin = start.style.marginTop;
    const offset = phase - (bounds(target).documentY % 1);
    if (Math.abs(offset) >= 1) throw new Error('Capture normalization must stay below one pixel.');
    start.style.marginTop = `${parseFloat(getComputedStyle(start).marginTop) + offset}px`;
    const after = nodes.map(bounds);
    for (let index = 0; index < before.length; index++) {
      const previous = before[index], current = after[index];
      if (previous.x !== current.x || previous.width !== current.width || previous.height !== current.height ||
          Math.abs(current.documentY - previous.documentY - offset) > 1 / 64) {
        throw new Error('Capture normalization changed example geometry.');
      }
    }
    if (Math.abs((bounds(target).documentY % 1) - phase) > 1 / 64) throw new Error('Capture origin was not normalized.');
    return { phase, offset, originalMargin, before, after };
  }, { target, start, nodes, phase });
  return {
    geometry,
    restore: () => flowStart.evaluate((node, margin) => { node.style.marginTop = margin; }, geometry.originalMargin)
  };
}

async function captureOriginEvidence(section, name, info, geometry) {
  const image = info.outputPath(`${name}-normalized.png`);
  await section.screenshot({ path: image, animations: 'disabled' });
  const dimensions = info.outputPath(`${name}-origin.json`);
  fs.writeFileSync(dimensions, `${JSON.stringify(geometry, null, 2)}\n`);
  await info.attach(`${name} normalized capture`, { path: image, contentType: 'image/png' });
  await info.attach(`${name} origin and dimensions`, { path: dimensions, contentType: 'application/json' });
}

module.exports = { preserveCaptureOrigin, captureOriginEvidence };
