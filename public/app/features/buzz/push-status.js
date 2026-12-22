export function pushAccessDenied(error) {
  return error?.status === 401 || error?.status === 403 || error?.code === 'BUZZ_DISABLED' || error?.accessDenied === true;
}

// A server response decides whether a change may be offered. A local lookup
// can verify ownership for display, but cannot change that decision.
export async function readPushStatus(requestPush) {
  try {
    return { data: await requestPush(''), mode: 'current' };
  } catch (error) {
    if (pushAccessDenied(error)) return { data: null, mode: 'read-only', denied: true };
    // Strict receipts omit delivery evidence, even on a pending conflict.
    if (error?.delivery || error?.code === 'BUZZ_PUSH_PENDING' || error?.code === 'BUZZ_PUSH_READ_ONLY') {
      const mode = error.code === 'BUZZ_PUSH_PENDING' ? 'pending' : 'read-only';
      return { data: error.delivery ?? null, mode };
    }
    return { data: null, mode: 'unavailable', writeRevision: error?.writeRevision };
  }
}

export const OWNERSHIP_WAIT_MS = 3000;

// Only bound reads. A late browser result must never initiate work after the
// lock is released, including when a suspended page runs timers late.
export async function boundedBrowserRead(win, read) {
  const started = Date.now();
  let timer;
  const timeout = () => new Error('Browser subscription check timed out');
  const deadline = new Promise((_, reject) => {
    timer = win.setTimeout(() => reject(timeout()), OWNERSHIP_WAIT_MS);
  });
  try {
    const result = await Promise.race([read(), deadline]);
    const elapsed = Date.now() - started;
    if (elapsed < 0 || elapsed >= OWNERSHIP_WAIT_MS) throw timeout();
    return result;
  } finally { win.clearTimeout(timer); }
}
