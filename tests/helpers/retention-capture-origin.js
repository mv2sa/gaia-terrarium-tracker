// The enlarged disclosure above retention changed the 390px crop's document
// origin from 63/64 to 2/64 of a pixel. Follow the style-guide origin checks
// without touching the heading, retention itself or the hidden health panel.
// The partial card starts exactly 78px below the root in both measured trees.
// Always position and protect the full root; compare the original target.
async function withLargeRetentionOrigin(subject, name, compare) {
  const cleanup = await subject.evaluateHandle((target, capture) => {
    const root = target.closest('#backup-retention');
    const section = root?.closest('#data-protection-section');
    const card = root?.querySelector('#retention-backup');
    const apply = card?.querySelector('button.danger');
    const audit = card?.querySelector('.retention-audit');
    const preview = card?.querySelector('.retention-result');
    const review = capture === 'large' && target === root && apply?.disabled === false &&
      audit?.childElementCount === 0 && preview?.querySelector('code');
    const partial = capture === 'partial' && target === card && apply?.disabled === true &&
      audit?.textContent.includes('Partial changes') && preview?.childElementCount === 0;
    const description = section?.querySelector(
      ':scope > .section-desc-spaced, :scope > .settings-section-content > .section-desc-spaced'
    );
    if (innerWidth !== 390 || getComputedStyle(document.documentElement).fontSize !== '32px' ||
        !(review || partial) || !target.checkVisibility() || root.getAttribute('aria-busy') !== 'false' ||
        !root.closest('#experimental-backup-regular-controls') ||
        !root.checkVisibility() || document.querySelector('#system-dialog-modal:not([hidden])') ||
        !description?.checkVisibility({ visibilityProperty: true, opacityProperty: true }) ||
        !(description.compareDocumentPosition(root) & Node.DOCUMENT_POSITION_FOLLOWING) ||
        !['static', 'relative'].includes(getComputedStyle(description).position)) {
      throw new Error('Expected the 390px enlarged retention review and its preceding description.');
    }

    const measure = () => {
      const bounds = root.getBoundingClientRect();
      const children = [root, ...root.querySelectorAll('*')].map(element => {
        const rects = [...element.getClientRects()].map(r =>
          [r.x - bounds.x, r.y - bounds.y, r.width, r.height]);
        const pseudos = ['', '::before', '::after'];
        if (element.tagName === 'SUMMARY') pseudos.push('::marker');
        const styles = pseudos.map(pseudo => {
          const css = getComputedStyle(element, pseudo);
          return [...css].sort((a, b) => {
            if (a === b) return 0;
            return a < b ? -1 : 1;
          }).map(key => [key, css.getPropertyValue(key)]);
        });
        return [rects, styles];
      });
      const fields = [...root.querySelectorAll('input, textarea, select')].map(el => [el.value, el.checked, el.disabled]);
      return { y: bounds.top + scrollY, subject: JSON.stringify([root.outerHTML, fields, bounds.x, children]) };
    };
    const before = measure();
    const offset = 63 / 64 - before.y % 1;
    if (!(Math.abs(offset) < 1)) throw new Error('Expected a subpixel adjustment.');
    const original = description.getAttribute('style');
    const restore = () => {
      // Read back the CSSOM write before removing an originally absent attribute.
      if (original === null) {
        if (description.hasAttribute('style')) description.removeAttribute('style');
      }
      else description.setAttribute('style', original);
      if (description.getAttribute('style') !== original) throw new Error('Description style was not restored.');
    };
    const verify = () => {
      const after = measure();
      if (after.subject !== before.subject || after.y !== before.y + offset) {
        throw new Error('Retention capture changed the subject or missed its measured origin.');
      }
    };
    try {
      description.style.marginBottom = `${parseFloat(getComputedStyle(description).marginBottom) + offset}px`;
      verify();
      return () => {
        try { verify(); } finally { restore(); }
      };
    } catch (error) {
      restore();
      throw error;
    }
  }, name);
  try {
    await compare();
  } finally {
    try { await cleanup.evaluate(finish => finish()); } finally { await cleanup.dispose(); }
  }
}

module.exports = { withLargeRetentionOrigin };
