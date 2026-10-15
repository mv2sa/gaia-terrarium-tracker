// Test-only normal-flow positioning. The screenshot subject is never restyled or reparented.
async function stabilizeStyleGuideCaptureOrigin(subject, phase) {
  if (!(phase >= 0 && phase < 1)) throw new Error('A measured fractional capture origin is required.');
  const evidence = await subject.evaluate(async (root, phase) => {
    if (!document.body.classList.contains('style-guide-page')) throw new Error('Capture positioning is style-guide only.');
    const preceding = root.previousElementSibling;
    if (!preceding) throw new Error('Capture positioning requires an existing preceding sibling.');
    const originalStyle = preceding.getAttribute('style');
    const measure = () => {
      const bounds = root.getBoundingClientRect();
      const styles = element => ['', '::before', '::after', ...(element.tagName === 'SUMMARY' ? ['::marker'] : [])]
        .map(pseudo => {
          const css = getComputedStyle(element, pseudo || null);
          return [...css].sort().map(key => [key, css.getPropertyValue(key)]);
        });
      return { x: bounds.x, y: bounds.y + scrollY, width: bounds.width, height: bounds.height,
        html: root.outerHTML, styles: [root, ...root.querySelectorAll('*')].map(styles),
        children: [...root.querySelectorAll('*')].map(element => {
          const r = element.getBoundingClientRect();
          return { x: r.width ? r.x - bounds.x : 0, y: r.height ? r.y - bounds.y : 0, width: r.width, height: r.height };
        }) };
    };
    const restore = () => {
      if (originalStyle === null) preceding.removeAttribute('style');
      else preceding.setAttribute('style', originalStyle);
    };
    try {
      const before = measure();
      const offset = phase - (before.y % 1);
      if (Math.abs(offset) >= 1) throw new Error('Capture positioning must stay below one pixel.');
      preceding.style.marginBottom = `${parseFloat(getComputedStyle(preceding).marginBottom) + offset}px`;
      await Promise.all(preceding.getAnimations().filter(animation => animation instanceof CSSTransition)
        .map(animation => animation.finished.catch(() => {})));
      const after = measure();
      if (before.x !== after.x || before.width !== after.width || before.height !== after.height
        || before.html !== after.html || JSON.stringify(before.styles) !== JSON.stringify(after.styles)
        || JSON.stringify(before.children) !== JSON.stringify(after.children)) throw new Error('Capture positioning altered the subject.');
      if (Math.abs(after.y - before.y - offset) > 1 / 64 || Math.abs((after.y % 1) - phase) > 1 / 64) {
        throw new Error('Capture positioning did not reach the measured pixel origin.');
      }
      return { phase, offset, originalStyle, beforeY: before.y, afterY: after.y, x: after.x,
        width: after.width, height: after.height, contentStylesAndRelativeGeometryUnchanged: true };
    } catch (error) { restore(); throw error; }
  }, phase);
  return { evidence, restore: () => subject.evaluate((root, original) => {
    if (original === null) root.previousElementSibling.removeAttribute('style');
    else root.previousElementSibling.setAttribute('style', original);
  }, evidence.originalStyle) };
}

module.exports = { stabilizeStyleGuideCaptureOrigin };
