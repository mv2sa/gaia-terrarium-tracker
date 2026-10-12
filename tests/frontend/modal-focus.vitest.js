import { describe, expect, it } from 'vitest';
import { nextFocusTarget } from '../../public/app/features/core/modal-focus.js';

describe('features/core/modal-focus', () => {
  const first = { name: 'first' };
  const middle = { name: 'middle' };
  const last = { name: 'last' };
  const focusable = [first, middle, last];

  it('returns null when there are no focusable elements', () => {
    expect(nextFocusTarget([], first, false)).toBeNull();
    expect(nextFocusTarget(null, first, false)).toBeNull();
  });

  it('wraps from first to last on shift+Tab', () => {
    expect(nextFocusTarget(focusable, first, true)).toBe(last);
  });

  it('wraps from last to first on Tab', () => {
    expect(nextFocusTarget(focusable, last, false)).toBe(first);
  });

  it('leaves default Tab behavior alone in the middle of the trap', () => {
    expect(nextFocusTarget(focusable, middle, false)).toBeNull();
    expect(nextFocusTarget(focusable, middle, true)).toBeNull();
  });

  it('pulls focus back to the first element when focus has escaped the trap', () => {
    const outsideEl = { name: 'outside' };
    expect(nextFocusTarget(focusable, outsideEl, false, true)).toBe(first);
    expect(nextFocusTarget(focusable, outsideEl, false, false)).toBeNull();
  });
});
