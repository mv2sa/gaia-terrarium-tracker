import { SCOPE, activeRegistration, readForConsent } from './notifications.js';

const SUBSCRIPTION_LOCK = 'gaia.buzz.subscription';
const OWNERSHIP_WAIT_MS = 3000;

// Only these route responses prove that enrollment did not change the binding.
const REFUSED_ENROLLMENT = { BUZZ_INVALID: 400, BUZZ_FORBIDDEN: 403, BUZZ_DISABLED: 404,
  BUZZ_PUSH_LIMIT: 409, BUZZ_PUSH_EXPIRED: 409 };

function refused(error) {
  return typeof error?.code === 'string' && Object.hasOwn(REFUSED_ENROLLMENT, error.code)
    && REFUSED_ENROLLMENT[error.code] === error.status;
}

// Older tabs also take this lock but leave no marker when adopting an endpoint.
// Finish both attempts here. Never schedule local removal after lock release.
async function removeLocked(win, sub, current = () => true) {
  const expected = { endpoint: new URL(sub.endpoint).href, key: subscriptionKey(sub) };
  for (let i = 0; i < 2; i++) {
    try {
      // The browser itself can expire or replace an endpoint between attempts.
      const active = await existingBrowserSubscription(win);
      if (!current()) return false;
      if (active === null) return true;
      if (!matchesAttempt(active, expected)) return false;
      if (await sub.unsubscribe()) return true;
    } catch { /* A browser may reject instead of returning false. */ }
  }
  return false;
}

function pushUnavailableReason(win) {
  if (!win?.isSecureContext) {
    return 'Open Gaia over HTTPS or localhost to enable closed-tab Web Push.';
  }
  if (!win.Notification?.requestPermission || !win.navigator?.serviceWorker?.register || !win.navigator.locks?.request || !('PushManager' in win)) {
    return 'This browser does not support closed-tab Web Push. Incidents remain saved in Gaia. On iPhone or iPad, add Gaia to your Home Screen first.';
  }
  return '';
}

function supportsWebPush(win) {
  return pushUnavailableReason(win) === '';
}

export function base64UrlToUint8Array(value) {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4);
  const raw = atob(padded);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

export function uint8ArrayToBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function sha256Hex(win, value) {
  const subtle = win?.crypto?.subtle;
  if (typeof subtle?.digest !== 'function' || typeof TextEncoder !== 'function') return null;
  const digest = await subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

async function lookupSubscription(win, manager) {
  if (manager) return manager.getSubscription();
  const sw = win?.navigator?.serviceWorker;
  if (typeof sw?.getRegistration !== 'function') return undefined;
  const registration = await sw.getRegistration(SCOPE);
  if (!registration) return null;
  if (typeof registration.pushManager?.getSubscription !== 'function') return undefined;
  return registration.pushManager.getSubscription();
}

async function existingBrowserSubscription(win, manager) {
  // Bound only the read. A late lookup cannot start a removal after lock release.
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = win.setTimeout(() => reject(new Error('Browser subscription lookup timed out')), OWNERSHIP_WAIT_MS);
  });
  try { return await Promise.race([lookupSubscription(win, manager), deadline]); }
  finally { win.clearTimeout(timer); }
}

function subscriptionKey(sub) {
  const key = sub?.options?.applicationServerKey;
  return key ? uint8ArrayToBase64Url(new Uint8Array(key)) : null;
}

function matchesAttempt(sub, attempt) {
  return sub?.endpoint && new URL(sub.endpoint).href === attempt.endpoint && subscriptionKey(sub) === attempt.key;
}

export function createPushController({ win, account, authorized, requestPush, repaint, admission }) {
  let generation = 0;
  let pending = false;
  let error = '';
  let serverStatus = null;
  let localSubscribed = false;
  let verificationFailed = false;
  let statusRead = null;
  let enrollment = null;
  let recovery = null;

  function reset({ revoked = true } = {}) {
    // A transient reset can be followed by verified return before the POST
    // completes. A definitive denial always invalidates that attempt.
    if (revoked) enrollment = null;
    generation += 1;
    pending = false;
    invalidateStatus();
  }

  // A returning tab cannot reuse its displayed On/Off value. Preserve the
  // pending mutation and its lock while the same account is being checked.
  function invalidateStatus() {
    error = '';
    serverStatus = null;
    localSubscribed = false;
    verificationFailed = false;
    statusRead = null;
  }

  function status(monitoring) {
    const notice = recovery && recovery.id === account() ? recovery.message : '';
    const count = serverStatus?.subscriptionCount || 0;
    const hasExpired = Boolean(serverStatus?.expiredEndpointHashes?.length);
    const reason = verificationFailed
      ? 'Gaia could not verify saved push subscriptions. Status will refresh automatically.'
      : pushUnavailableReason(win);
    if (reason) {
      return {
        label: 'Unavailable',
        meta: 'Unavailable',
        unknown: true,
        on: false,
        disabled: true,
        help: [notice, error || reason].filter(Boolean).join(' '),
        showClear: verificationFailed || hasExpired || count > 0,
        clearDisabled: pending
      };
    }
    if (win.Notification.permission === 'denied') {
      return {
        label: 'Blocked',
        meta: 'Blocked',
        on: false,
        disabled: true,
        help: error || 'Notifications are blocked. Allow notifications for Gaia in your browser settings to enable closed-tab Web Push.',
        showClear: hasExpired || count > 0,
        clearDisabled: pending
      };
    }
    if (!serverStatus) {
      return { label: 'Checking…', meta: 'Checking…', unknown: true, on: false, disabled: true,
        help: notice, showClear: Boolean(notice), clearDisabled: pending || !notice };
    }
    const on = Boolean(localSubscribed && win.Notification.permission === 'granted');
    let label = 'Off';
    let meta = '';
    if (on) {
      label = count > 1 ? `On · ${count} browsers` : 'On';
      if (count > 1) meta = `Active on ${count} browsers`;
    } else if (notice && count) {
      // A successful browser rollback can leave its own record on the server.
      meta = `${count} saved ${count === 1 ? 'browser' : 'browsers'}`;
      label = `Off · ${meta}`;
    } else if (count === 1) {
      label = 'Off · 1 other browser';
      meta = '1 other browser subscribed';
    } else if (count > 1) {
      label = `Off · ${count} other browsers`;
      meta = `${count} other browsers subscribed`;
    }
    let help = [notice, error].filter(Boolean).join(' ');
    if (!help && monitoring === false) {
      help = on
        ? 'Subscribed on this browser. Push delivery stays quiet while incident monitoring is paused.'
        : 'Monitoring is paused. Alerts send only after an Owner starts monitoring.';
    }
    return {
      label,
      meta,
      on,
      disabled: pending,
      help,
      showClear: Boolean(notice) || hasExpired || count > 1 || (!on && count > 0),
      clearDisabled: pending
    };
  }

  function withSubscriptionLock(work) {
    const locks = win.navigator?.locks;
    return locks?.request ? locks.request(SUBSCRIPTION_LOCK, work) : work();
  }

  // Only account-scoped server removals can proceed without the browser lock.
  // A rejection after entry may be a failed write; never dispatch it twice.
  async function withRevocationLock(remove) {
    let entered = false;
    try {
      await withSubscriptionLock(() => {
        entered = true;
        return remove();
      });
    } catch (error) {
      if (entered) throw error;
      await remove();
    }
  }

  // Coalesce before requesting the origin-wide lock, including time spent in
  // its queue. A new account or subscription change must get a fresh read.
  function sync() {
    const id = account();
    if (!id || !authorized(id)) return Promise.resolve();
    const decision = admission?.();
    if (statusRead?.ticket === generation && statusRead.id === id && statusRead.decision === decision) return statusRead.promise;
    const read = { id, ticket: generation, decision };
    read.promise = readStatus(read).finally(() => {
      if (statusRead === read) statusRead = null;
    });
    statusRead = read;
    return read.promise;
  }

  async function localEndpointHash(data, current, attempt) {
    // An empty account proves removal even if the browser lookup cannot finish.
    if (data.subscriptionCount === 0 && !data.endpointHashes.length) return null;
    if (!supportsWebPush(win) || !data.publicKey || !current()) return null;
    const sub = await existingBrowserSubscription(win);
    if (!current() || !sub?.endpoint || subscriptionKey(sub) !== data.publicKey ||
        win.Notification.permission !== 'granted' || (attempt && !matchesAttempt(sub, attempt))) return null;
    const hash = await sha256Hex(win, new URL(sub.endpoint).href);
    return hash && current() && win.Notification.permission === 'granted' && data.endpointHashes.includes(hash) ? hash : null;
  }

  async function readStatus({ id, ticket, decision }) {
    const current = () => ticket === generation && decision === admission?.() && authorized(id);
    try {
      return await withSubscriptionLock(async () => {
        if (!current() || pending) return;
        const data = await requestPush('');
        if (!current()) return;
        const hash = await localEndpointHash(data, current);
        if (!current()) return;
        serverStatus = data;
        verificationFailed = false;
        localSubscribed = Boolean(hash);
        if (hash && recovery?.id === id && recovery.removed) recovery = null;
        if (localSubscribed) return data.endpointCreatedAt?.[hash];
      });
    } catch {
      if (!current() || pending) return;
      verificationFailed = true;
      localSubscribed = false;
    } finally {
      if (current() && !pending) repaint();
    }
  }

  // Leave enough of the tab display budget for fresh incident verification.
  // The bounded wait never cancels the shared read or a pending mutation.
  async function verifyOwnership() {
    let timer;
    const deadline = new Promise(resolve => { timer = win.setTimeout(resolve, OWNERSHIP_WAIT_MS); });
    try { return await Promise.race([sync(), deadline]); }
    finally { win.clearTimeout(timer); }
  }

  async function workerOwnsDelivery(openedAt, poll = {}) {
    if (!supportsWebPush(win)) return false;
    // Simultaneous openings share one deadline, not one wait per episode.
    if (poll.ticket !== generation || poll.decision !== admission?.()) {
      poll.ticket = generation;
      poll.decision = admission?.();
      poll.since = verifyOwnership();
    }
    const { ticket, decision, since: verification } = poll;
    const since = await verification;
    return ticket === generation && decision === admission?.() && Number.isSafeInteger(since) && since >= 0 && since < openedAt;
  }

  async function subscribeFlow(id, ticket) {
    // Request notification permission directly in the click gesture before any async fetch.
    const permission = await win.Notification.requestPermission();
    const stillValid = () => authorized(id) && ticket === generation && win.Notification.permission === 'granted';
    if (permission !== 'granted' || ticket !== generation) return;
    // A subscription is origin-wide. Hold the lock through persistence and any rollback,
    // so a second account cannot adopt an endpoint that is about to be removed.
    const attempt = enrollment = { id, ticket };
    try {
      await win.navigator.locks.request(SUBSCRIPTION_LOCK, () => saveSubscription(stillValid, attempt));
    } finally {
      if (enrollment === attempt) enrollment = null;
    }
  }

  // A foreground check aborts the prior GET. Let readForConsent repeat only
  // that obsolete read, with the same bound as an obsolete successful reply.
  async function readEnrollmentStatus(decision) {
    try { return await requestPush(''); }
    catch (error) {
      if (decision === admission?.()) throw error;
    }
  }

  async function saveSubscription(stillValid, attempt) {
    let registration;
    const verified = await readForConsent(win, admission, stillValid, async () => {
      const decision = admission?.();
      const meta = await readEnrollmentStatus(decision);
      if (!meta?.publicKey || !stillValid() || decision !== admission?.()) return;
      registration ??= await activeRegistration(win);
      if (!stillValid()) return;
      const manager = registration.pushManager;
      if (typeof manager?.subscribe !== 'function') throw new Error('Push manager unavailable');
      // subscribe() can return an existing subscription. Require a positive
      // lookup before treating its result as ours to roll back.
      const existing = await existingBrowserSubscription(win, manager);
      if (existing !== null && !existing?.endpoint) throw new Error('Push lookup unavailable');
      const hash = existing?.endpoint && meta.expiredEndpointHashes?.length
        ? await sha256Hex(win, new URL(existing.endpoint).href) : null;
      return { meta, existing, hash, decision };
    });
    if (!verified || !stillValid()) return;
    const { meta, existing, hash } = verified;
    attempt.key = meta.publicKey;
    // Browser subscription and replacement can outlast a foreground account
    // check. Revalidate the account and application key inside the same lock;
    // never repeat the permission request, browser creation or server write.
    let accepted = verified.decision;
    async function readmit() {
      if (accepted === admission?.() && stillValid()) return true;
      const current = await readForConsent(win, admission, stillValid, async () => {
        const decision = admission?.();
        const status = await readEnrollmentStatus(decision);
        return { decision, key: status?.publicKey };
      });
      if (!current || !stillValid() || current.decision !== admission?.() || current.key !== meta.publicKey) return false;
      accepted = current.decision;
      return true;
    }
    const existingKey = subscriptionKey(existing);
    const reusable = existingKey === meta.publicKey && !meta.expiredEndpointHashes?.includes(hash);
    if (reusable) {
      try {
        await persistSubscription(existing, true, stillValid, readmit, attempt);
        return;
      } catch (error) {
        // A lost reply can hide a transfer. Only confirmed expiry permits
        // replacing a matching subscription during this gesture.
        if (error?.code !== 'BUZZ_PUSH_EXPIRED' || !refused(error)) throw error;
      }
    }
    if (existing) {
      if (!await readmit() || !stillValid()) return;
      if (!await removeLocked(win, existing, () => stillValid() && accepted === admission?.())) {
        throw new Error('Browser subscription still active');
      }
      if (!await readmit() || !stillValid()) return;
    }
    const sub = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: base64UrlToUint8Array(meta.publicKey)
    });
    let keep = false;
    try {
      if (existing && new URL(sub.endpoint).href === new URL(existing.endpoint).href) {
        throw new Error('Browser did not replace the endpoint');
      }
      keep = await persistSubscription(sub, false, stillValid, readmit, attempt);
    } finally {
      if (!keep) await rollbackNew(sub, attempt);
    }
  }

  async function rollbackNew(sub, { id, ticket, uncertain }) {
    const removed = await removeLocked(win, sub);
    if (removed && !uncertain) return;
    recovery = { id, removed, message: removed
      ? 'This browser stopped the unverified subscription. Turn on Web Push again to retry. A saved entry may remain.'
      : 'This browser could not confirm removal. Alerts may still arrive. Check Web Push or use Remove all my browsers to stop alerts for this account.' };
    if (ticket === generation) verificationFailed = true;
  }

  // Only a read may repeat when a whole foreground check overlaps a read.
  // The request timeout and readForConsent bound recovery inside this lock.
  async function verifyReceipt(current, attempt) {
    return readForConsent(win, admission, current, async () => {
      const check = admission?.();
      try {
        const data = await requestPush('');
        const hash = await localEndpointHash(data, () => current() && check === admission?.(), attempt);
        return { check, data, hash };
      } catch { return null; }
    });
  }

  async function reconcile(id, ticket, decision, saved, attempt) {
    const current = () => (attempt ? enrollment === attempt : ticket === generation) && authorized(id);
    const validReply = () => decision === admission?.() && ticket === generation && current();
    try {
      let data = saved;
      let subscribed = false;
      if (data && validReply()) {
        try { subscribed = Boolean(await localEndpointHash(data, validReply, attempt)); }
        catch {
          // A failed lookup from before a foreground check cannot decide
          // rollback. Verify under the new account decision while still locked.
          if (validReply()) return false;
        }
      }
      if (!saved || (attempt && !subscribed) || !validReply()) {
        const result = await verifyReceipt(current, attempt);
        if (!result || !current() || result.check !== admission?.()) return false;
        data = result.data;
        subscribed = Boolean(result.hash);
      }
      if (attempt && (!subscribed || data.publicKey !== attempt.key)) return false;
      if (ticket !== generation) return true; // A resumed controller owns its own status read.
      serverStatus = data;
      verificationFailed = false;
      localSubscribed = subscribed;
      if (recovery?.id === id) recovery = null;
      // Publish before a queued resume read can enter the lock.
      pending = false;
      return true;
    } catch {
      return false;
    } finally {
      if (ticket === generation && pending) verificationFailed = true;
    }
  }

  async function persistSubscription(sub, reusable, stillValid, readmit, attempt) {
    const json = sub?.toJSON?.();
    if (!json?.endpoint || json.endpoint !== sub.endpoint || !json.keys?.p256dh || !json.keys?.auth
        || subscriptionKey(sub) !== attempt.key) {
      throw new Error('Invalid browser push subscription');
    }
    if (!await readmit() || !stillValid()) return false;
    const decision = admission?.();
    attempt.endpoint = new URL(json.endpoint).href;
    let saved;
    try {
      saved = await requestPush('/subscribe', {
        method: 'POST',
        body: { endpoint: json.endpoint, keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
          ...(reusable ? { reuse: true } : {}) }
      });
    } catch (saveError) {
      if (refused(saveError)) throw saveError;
    }
    attempt.uncertain = true;
    return reconcile(attempt.id, attempt.ticket, decision, saved, attempt);
  }

  async function reconcileRemoval(id, ticket, path, ...options) {
    const decision = admission?.();
    let saved;
    try { saved = await requestPush(path, ...options); }
    catch (error) {
      if (decision === admission?.()) throw error;
    }
    const verified = await reconcile(id, ticket, decision, saved);
    if (!verified || ticket !== generation || !authorized(id)) return;
    if (path === '/subscriptions' && serverStatus.subscriptionCount > 0) {
      error = 'Some browsers are still subscribed. Review the saved subscriptions and try again.';
    } else if (path === '/unsubscribe' && localSubscribed) {
      error = 'Web Push is still on for this browser. Try again.';
    }
  }

  async function unsubscribeFlow(id, ticket) {
    if (ticket !== generation || !authorized(id)) return;
    const sub = await existingBrowserSubscription(win);
    if (ticket !== generation || !authorized(id)) return;
    if (sub?.endpoint) {
      // Rely on server-side account-scoped revocation; avoid browser-level sub.unsubscribe()
      // so a concurrent account handoff on a shared device cannot lose its browser endpoint.
      return reconcileRemoval(id, ticket, '/unsubscribe', { method: 'POST', body: { endpoint: sub.endpoint } });
    }
    return reconcileRemoval(id, ticket, '');
  }

  async function toggle() {
    const id = account();
    const current = status();
    if (!authorized(id) || current.disabled) return;
    const ticket = ++generation;
    error = '';
    pending = true;
    repaint();
    try {
      if (current.on) await withRevocationLock(() => unsubscribeFlow(id, ticket));
      else await subscribeFlow(id, ticket);
    } catch (err) {
      if (ticket === generation) {
        if (err?.code === 'BUZZ_PUSH_LIMIT') {
          error = 'Push subscription limit reached. Turn off push on another browser, or remove all your browsers here.';
        } else {
          error = current.on
            ? 'Gaia could not disable closed-tab Web Push on this browser. Try again.'
            : 'Gaia could not enable closed-tab Web Push on this browser. Check site permissions and try again.';
        }
      }
    } finally {
      if (ticket === generation) {
        pending = false;
        repaint();
      }
    }
  }

  async function clearAll() {
    const id = account();
    if (!authorized(id) || pending) return;
    const ticket = ++generation;
    error = '';
    pending = true;
    repaint();
    try {
      await withRevocationLock(async () => {
        if (ticket !== generation || !authorized(id)) return;
        // Revoke only the verified account's records, preserving the shared browser endpoint.
        await reconcileRemoval(id, ticket, '/subscriptions', { method: 'DELETE' });
      });
    } catch {
      if (ticket === generation) {
        error = 'Gaia could not remove saved push subscriptions. Try again.';
      }
    } finally {
      if (ticket === generation) {
        pending = false;
        repaint();
      }
    }
  }

  return {
    workerOwnsDelivery,
    invalidateStatus,
    status,
    sync,
    toggle,
    clearAll,
    reset
  };
}
