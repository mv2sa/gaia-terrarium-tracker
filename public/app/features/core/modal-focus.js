// Pure focus-trap helper shared by the onboarding wizard (and available
// for other overlay/modal keydown handlers in public/app.js — see the
// caretaker log modal, which duplicates this same
// first/last/outside logic inline). Given the currently focusable
// elements, the active element, and the Tab keydown's shiftKey, returns
// the element that should receive focus, or null when the browser's
// default Tab behavior should be left alone.

function nextFocusTarget(focusableElements, activeElement, shiftKey, isOutsideTrap = false) {
  if (!focusableElements || focusableElements.length === 0) return null;
  const first = focusableElements[0];
  const last = focusableElements[focusableElements.length - 1];
  if (shiftKey && activeElement === first) return last;
  if (!shiftKey && activeElement === last) return first;
  if (isOutsideTrap) return first;
  return null;
}

export {
  nextFocusTarget
};
