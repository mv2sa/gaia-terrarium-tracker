// Move before removal: once a focused node is detached, the browser reports body.
export function handOffResidentFocus(heading, ...leaving) {
  const active = heading.ownerDocument.activeElement;
  if (!leaving.some(node => node.contains(active))) return;
  heading.tabIndex = -1;
  heading.focus({ preventScroll: true });
}

// Browsers can include an overflowing scroll area in native Tab order. Keep
// the trap in sync at navigation time, including after rotation or text zoom.
export function syncResidentScrollStop(region, label) {
  if (!region) return;
  if (region.scrollHeight > region.clientHeight) {
    region.tabIndex = 0;
    region.setAttribute('role', 'region');
    region.setAttribute('aria-label', label);
  } else if (region !== region.ownerDocument.activeElement) {
    // If a resize removed the overflow, let Tab leave the current stop
    // before retiring it. Removing tabindex under focus can blur to body.
    region.removeAttribute('tabindex');
    region.removeAttribute('role');
    region.removeAttribute('aria-label');
  }
}

// A pending read can retire the confirmation's return target, or redact the
// entire dialog. Only recover a lost return inside the original, still open shell.
export function recoverResidentFocus(modal) {
  const doc = modal.ownerDocument, active = doc.activeElement;
  const prompt = doc.getElementById('system-dialog-modal');
  if (!modal.isConnected || modal.hidden || (prompt && !prompt.hidden)) return;
  // Chromium can still report the just-hidden prompt button until layout.
  if (active !== doc.body && !prompt?.contains(active)) return;
  modal.querySelector('h2').focus({ preventScroll: true });
  revealResidentFocus(modal);
}

// History and status updates can move the keyboard target after it was focused.
// Adjust only the owning dialog's scroll position, never focus or the page.
export function revealResidentFocus(root) {
  const focused = root.ownerDocument.activeElement;
  if (!root.isConnected || !root.contains(focused)) return;
  const body = focused.closest('.weight-dialog-body');
  if (!body || !body.clientHeight) return;
  const bounds = body.getBoundingClientRect(), rect = focused.getBoundingClientRect();
  if (rect.top >= bounds.top && rect.bottom <= bounds.bottom) return;

  const inset = parseFloat(root.ownerDocument.defaultView.getComputedStyle(body).paddingTop);
  const top = rect.top - bounds.top - inset;
  // A wrapped heading taller than the viewport must still expose its beginning.
  body.scrollTop += top < 0 ? top : Math.min(top, rect.bottom - bounds.bottom + inset);
}
