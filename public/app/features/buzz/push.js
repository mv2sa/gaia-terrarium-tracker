import { SCOPE, activeRegistration } from './notifications.js';

const SUBSCRIPTION_LOCK = 'gaia.buzz.subscription';
const OWNERSHIP_WAIT_MS = 3000;
const HASH_TIMEOUT_MS = 3000;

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
  // Digest cannot be aborted. Release the lock on timeout and reject a late
  // resolution even if a frozen page has not run its timer yet.
  const started = Date.now();
  let timer;
  const deadline = new Promise(resolve => { timer = win.setTimeout(() => resolve(null), HASH_TIMEOUT_MS); });
  try {
    const digest = await Promise.race([subtle.digest('SHA-256', new TextEncoder().encode(value)), deadline]);
    const elapsed = Date.now() - started;
    if (!digest || elapsed < 0 || elapsed >= HASH_TIMEOUT_MS) throw new Error('Push endpoint unavailable');
    return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
  } finally { win.clearTimeout(timer); }
}

async function existingBrowserSubscription(win) {
  const sw = win?.navigator?.serviceWorker;
  if (typeof sw?.getRegistration !== 'function') return null;
  const registration = await sw.getRegistration(SCOPE);
  if (typeof registration?.pushManager?.getSubscription !== 'function') return null;
  return registration.pushManager.getSubscription();
}

export function createPushController({ win, account, authorized, requestPush, repaint }) {
  let generation = 0;
  let pending = false;
  let error = '';
  let serverStatus = null;
  let localSubscribed = false;
  let verificationFailed = false;
  let deliveryOnly = false;
  let statusRead = null;
  let stalledCleanup = null;

  function reset() {
    generation += 1;
    pending = false;
    error = '';
    serverStatus = null;
    localSubscribed = false;
    verificationFailed = false;
    deliveryOnly = false;
    statusRead = null;
  }

  function status(monitoring) {
    const count = serverStatus?.subscriptionCount || 0;
    const hasExpired = Boolean(serverStatus?.expiredEndpointHashes?.length);
    const locked = pending || deliveryOnly;
    if (stalledCleanup !== null) {
      return { label: 'Unavailable', meta: 'Unavailable', unknown: true, on: false, disabled: true,
        help: error || 'Browser cleanup is taking longer than expected.', showClear: true,
        clearDisabled: pending && stalledCleanup !== generation };
    }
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
        help: error || reason,
        showClear: verificationFailed || hasExpired || count > 0,
        clearDisabled: locked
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
        clearDisabled: locked
      };
    }
    if (!serverStatus) {
      return { label: 'Checking…', meta: 'Checking…', unknown: true, on: false, disabled: true,
        help: '', showClear: false, clearDisabled: true };
    }
    const on = Boolean(localSubscribed && win.Notification.permission === 'granted');
    let label = 'Off';
    let meta = '';
    if (on) {
      label = count > 1 ? `On · ${count} browsers` : 'On';
      if (count > 1) meta = `Active on ${count} browsers`;
    } else if (count === 1) {
      label = 'Off · 1 other browser';
      meta = '1 other browser subscribed';
    } else if (count > 1) {
      label = `Off · ${count} other browsers`;
      meta = `${count} other browsers subscribed`;
    }
    let help = error || (deliveryOnly ? 'Web Push status is read-only. Reload after the upgrade to make changes.' : '');
    if (!help && serverStatus.publicKey === null) help = 'Gaia cannot enable Web Push until the signing key is available.';
    if (!help && monitoring === false) {
      help = on
        ? 'Subscribed on this browser. Push delivery stays quiet while incident monitoring is paused.'
        : 'Monitoring is paused. Alerts send only after an Owner starts monitoring.';
    }
    return {
      label,
      meta,
      on,
      disabled: locked || serverStatus.publicKey === null,
      help,
      showClear: hasExpired || count > 1 || (!on && count > 0),
      clearDisabled: locked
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
    if (statusRead?.ticket === generation && statusRead.id === id) return statusRead.promise;
    const read = { id, ticket: generation };
    read.promise = readStatus(id, generation).finally(() => {
      if (statusRead === read) statusRead = null;
    });
    statusRead = read;
    return read.promise;
  }

  async function readStatus(id, ticket) {
    const current = () => ticket === generation && authorized(id);
    try {
      return await withSubscriptionLock(async () => {
        if (!current() || pending) return;
        let data, restricted;
        try { data = await requestPush(''); }
        catch (failure) {
          if (!failure?.delivery) throw failure;
          data = failure.delivery;
          restricted = failure.code;
        }
        if (!current()) return;
        const sub = supportsWebPush(win) ? await existingBrowserSubscription(win) : null;
        if (!current()) return;
        const hash = sub?.endpoint ? await sha256Hex(win, new URL(sub.endpoint).href) : null;
        if (!current()) return;
        const key = sub?.options?.applicationServerKey;
        const owned = Boolean(
          sub?.endpoint &&
          key && uint8ArrayToBase64Url(new Uint8Array(key)) === data.publicKey &&
          win.Notification.permission === 'granted' &&
          hash && data.endpointHashes.includes(hash)
        );
        deliveryOnly = Boolean(restricted);
        verificationFailed = restricted === 'BUZZ_PUSH_PENDING';
        localSubscribed = !verificationFailed && owned;
        serverStatus = verificationFailed ? null : data;
        if (owned) return data.endpointCreatedAt?.[hash];
      });
    } catch {
      if (!current() || pending) return;
      // A failed refresh cannot extend a previous delivery-only response. Keep
      // enrollment closed but allow a new, explicitly confirmed revocation.
      deliveryOnly = false;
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
    if (poll.ticket !== generation) {
      poll.ticket = generation;
      poll.since = verifyOwnership();
    }
    const since = await poll.since;
    return poll.ticket === generation && Number.isSafeInteger(since) && since >= 0 && since < openedAt;
  }

  async function subscribeFlow(id, ticket) {
    // Request notification permission directly in the click gesture before any async fetch.
    const permission = await win.Notification.requestPermission();
    const stillValid = () => authorized(id) && ticket === generation && win.Notification.permission === 'granted';
    if (permission !== 'granted' || !stillValid()) return;
    // A subscription is origin-wide. Hold the lock through persistence and any rollback,
    // so a second account cannot adopt an endpoint that is about to be removed.
    await win.navigator.locks.request(SUBSCRIPTION_LOCK, () => saveSubscription(stillValid));
  }

  async function saveSubscription(stillValid) {
    if (!stillValid()) return;
    const meta = await requestPush('');
    if (!stillValid() || !meta?.publicKey) return;
    const registration = await activeRegistration(win);
    if (!stillValid() || typeof registration?.pushManager?.subscribe !== 'function') {
      throw new Error('Push manager unavailable');
    }
    const existing = typeof registration.pushManager.getSubscription === 'function'
      ? await registration.pushManager.getSubscription()
      : null;
    if (!stillValid()) return;
    const existingKey = existing?.options?.applicationServerKey
      ? uint8ArrayToBase64Url(new Uint8Array(existing.options.applicationServerKey))
      : null;
    const expired = meta.expiredEndpointHashes;
    const hash = existing?.endpoint && expired?.length ? await sha256Hex(win, new URL(existing.endpoint).href) : null;
    if (!stillValid()) return;
    const reusable = existingKey === meta.publicKey && !expired?.includes(hash);
    if (existing && !reusable && typeof existing.unsubscribe === 'function') {
      await removeBrowser(existing);
      if (!stillValid()) return;
    }
    const create = () => registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: base64UrlToUint8Array(meta.publicKey)
    });
    try {
      await persistSubscription(reusable ? existing : await create(), reusable, stillValid, meta.publicKey);
    } catch (error) {
      // A successfully pruned endpoint no longer appears in account status.
      // Only a definitive expired/unbound response permits replacing a matching key.
      if (!reusable || error?.code !== 'BUZZ_PUSH_EXPIRED' || !stillValid()) throw error;
      await removeBrowser(existing);
      if (!stillValid()) return;
      const replacement = await create();
      if (replacement?.endpoint === existing.endpoint) {
        await removeBrowser(replacement);
        throw error;
      }
      await persistSubscription(replacement, false, stillValid, meta.publicKey);
    }
  }

  async function removeBrowser(sub) {
    const ticket = generation;
    const timer = win.setTimeout(() => { stalledCleanup = ticket; repaint(); }, 10000);
    try { await sub?.unsubscribe?.(); }
    finally {
      win.clearTimeout(timer);
      if (stalledCleanup === ticket) { stalledCleanup = null; repaint(); }
    }
  }

  async function persistSubscription(sub, reusable, stillValid, publicKey) {
    const json = sub?.toJSON?.();
    if (!json?.endpoint || !json?.keys?.p256dh || !json?.keys?.auth) {
      if (!reusable) await removeBrowser(sub).catch(() => {});
      throw new Error('Invalid browser push subscription');
    }
    let saved;
    try {
      const endpointHash = await sha256Hex(win, new URL(json.endpoint).href);
      if (!endpointHash) throw new Error('Push endpoint unavailable');
      if (!stillValid()) {
        if (!reusable) await removeBrowser(sub).catch(() => {});
        return;
      }
      saved = await requestPush('/subscribe', {
        method: 'POST', endpointHash, publicKey,
        body: { endpoint: json.endpoint, keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
          ...(reusable ? { reuse: true } : {}) }
      });
    } catch (saveError) {
      if (!reusable) await removeBrowser(sub).catch(() => {});
      throw saveError;
    }
    if (!stillValid()) return;
    serverStatus = saved;
    localSubscribed = true;
  }

  function applyRemoval(id, ticket, saved) {
    if (ticket !== generation || !authorized(id)) return;
    serverStatus = saved;
    verificationFailed = false;
    localSubscribed = false;
    // Publish completion inside the lock, before a queued resume read enters.
    pending = false;
  }

  async function unsubscribeFlow(id, ticket) {
    if (ticket !== generation || !authorized(id)) return;
    const sub = await existingBrowserSubscription(win);
    if (ticket !== generation || !authorized(id)) return;
    if (sub?.endpoint) {
      // Rely on server-side account-scoped revocation; avoid browser-level sub.unsubscribe()
      // so a concurrent account handoff on a shared device cannot lose its browser endpoint.
      const endpoint = sub.endpoint;
      const endpointHash = await sha256Hex(win, new URL(endpoint).href);
      if (ticket !== generation || !authorized(id)) return;
      if (!endpointHash) throw new Error('Push endpoint unavailable');
      const saved = await requestPush('/unsubscribe', { method: 'POST', endpointHash, body: { endpoint } });
      applyRemoval(id, ticket, saved);
      return;
    }
    const saved = await requestPush('');
    applyRemoval(id, ticket, saved);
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
    if (!authorized(id) || deliveryOnly || (pending && stalledCleanup !== generation)) return;
    const ticket = ++generation;
    error = '';
    pending = true;
    repaint();
    try {
      const remove = async () => {
        if (ticket !== generation || !authorized(id)) return;
        // Revoke only the verified account's records, preserving the shared browser endpoint.
        const saved = await requestPush('/subscriptions', { method: 'DELETE' });
        applyRemoval(id, ticket, saved);
      };
      // A stalled rollback keeps the browser lock until it finishes. The
      // separately confirmed removal changes only this account on the server.
      if (stalledCleanup !== null) await remove();
      else await withRevocationLock(remove);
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
    status,
    sync,
    toggle,
    clearAll,
    reset
  };
}
