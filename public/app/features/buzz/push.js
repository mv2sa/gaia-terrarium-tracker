import { SCOPE, activeRegistration } from './notifications.js';
import { boundedBrowserRead, OWNERSHIP_WAIT_MS, pushAccessDenied, readPushStatus } from './push-status.js';

const SUBSCRIPTION_LOCK = 'gaia.buzz.subscription';

function pushUnavailableReason(win) {
  if (!win?.isSecureContext) {
    return 'Open Gaia over HTTPS or localhost to enable closed-tab Web Push.';
  }
  if (!win.Notification?.requestPermission || !win.navigator?.serviceWorker?.register || !win.navigator.locks?.request || !('PushManager' in win)) {
    return 'This browser does not support closed-tab Web Push. Incidents remain saved in Gaia. On iPhone or iPad, add Gaia to your Home Screen first.';
  }
  if (typeof win.crypto?.subtle?.digest !== 'function' || typeof TextEncoder !== 'function') {
    return 'This browser cannot verify its Web Push address. You can still remove saved browsers from your account.';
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
  const digest = await boundedBrowserRead(win, () => subtle.digest('SHA-256', new TextEncoder().encode(value)));
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

async function lookupSubscription(win) {
  const sw = win?.navigator?.serviceWorker;
  if (typeof sw?.getRegistration !== 'function') return null;
  const registration = await sw.getRegistration(SCOPE);
  if (typeof registration?.pushManager?.getSubscription !== 'function') return null;
  return registration.pushManager.getSubscription();
}

function existingBrowserSubscription(win) {
  return boundedBrowserRead(win, () => lookupSubscription(win));
}

function subscriptionKey(sub) {
  const key = sub?.options?.applicationServerKey;
  return key ? uint8ArrayToBase64Url(new Uint8Array(key)) : null;
}

async function verifyBrowser(win, data, current) {
  if (!supportsWebPush(win)) return null;
  const sub = await existingBrowserSubscription(win);
  if (!current() || !sub?.endpoint) return null;
  const hash = await sha256Hex(win, new URL(sub.endpoint).href);
  if (!current() || !hash || !data.publicKey || win.Notification.permission !== 'granted' ||
      subscriptionKey(sub) !== data.publicKey || !data.endpointHashes.includes(hash)) return null;
  return hash;
}

export function createPushController({ win, account, authorized, requestPush, repaint }) {
  let generation = 0;
  let pending = false;
  let error = '';
  let serverStatus = null;
  let localHash = null;
  let verificationFailed = false;
  let deliveryOnly = false;
  let unavailableRevision;
  let statusRead = null;
  let stalledCleanup = null;

  function reset() {
    generation += 1;
    pending = false;
    error = '';
    serverStatus = null;
    localHash = null;
    verificationFailed = false;
    deliveryOnly = false;
    unavailableRevision = undefined;
    if (stalledCleanup) stalledCleanup.needsRead = true;
    statusRead = null;
  }

  function status(monitoring) {
    const count = serverStatus?.subscriptionCount || 0;
    const hasExpired = Boolean(serverStatus?.expiredEndpointHashes?.length);
    const locked = pending || deliveryOnly;
    if (stalledCleanup !== null) {
      const removed = stalledCleanup.cleared === generation;
      return { label: 'Unavailable', meta: 'Unavailable', unknown: true, on: false, disabled: true,
        help: error || (removed ? 'Saved browsers removed. Browser cleanup is still running.' :
          'Browser cleanup is taking longer than expected. Alerts may still arrive.'), showClear: !removed,
        clearDisabled: removalBlocked() };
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
    const on = Boolean(localHash && win.Notification.permission === 'granted');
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

  function removalBlocked() {
    return deliveryOnly || Boolean(stalledCleanup?.needsRead || stalledCleanup?.removal) || stalledCleanup?.cleared === generation ||
      (pending && stalledCleanup?.ticket !== generation);
  }

  async function withSubscriptionLock(work) {
    const locks = win.navigator?.locks;
    if (!locks?.request) return work();
    // Cancel a queued request only. A browser mutation that already started
    // keeps exclusive ownership until it finishes, including during rollback.
    const queued = new AbortController();
    const started = Date.now();
    const expired = () => queued.signal.aborted || Date.now() < started || Date.now() - started >= OWNERSHIP_WAIT_MS;
    let waiting = true;
    const timer = win.setTimeout(() => queued.abort(), OWNERSHIP_WAIT_MS);
    try {
      return await locks.request(SUBSCRIPTION_LOCK, { signal: queued.signal }, () => {
        win.clearTimeout(timer);
        if (expired()) throw new Error('Push lock unavailable');
        waiting = false;
        return work();
      });
    } catch (failure) {
      if (waiting && expired()) throw Object.assign(new Error('Push lock unavailable'), { code: 'BUZZ_LOCK_TIMEOUT' });
      throw failure;
    } finally { win.clearTimeout(timer); }
  }

  // Retain fallback for an unavailable lock API, but never bypass a busy
  // browser or retry after entry: another tab may still be enrolling.
  async function withRevocationLock(remove) {
    let entered = false;
    try {
      await withSubscriptionLock(() => {
        entered = true;
        return remove();
      });
    } catch (error) {
      if (entered || error?.code === 'BUZZ_LOCK_TIMEOUT') throw error;
      await remove();
    }
  }

  // Coalesce before requesting the origin-wide lock, including time spent in
  // its queue. A new account or subscription change must get a fresh read.
  function sync() {
    const id = account();
    if (!id || !authorized(id)) return Promise.resolve();
    if (statusRead?.ticket === generation && statusRead.id === id && statusRead.cleanup === stalledCleanup) return statusRead.promise;
    const read = { id, ticket: generation, cleanup: stalledCleanup };
    read.promise = readStatus(id, generation).finally(() => {
      if (statusRead === read) statusRead = null;
    });
    statusRead = read;
    return read.promise;
  }

  function acceptServerStatus({ data, mode, writeRevision }) {
    const previous = revision();
    deliveryOnly = mode === 'pending' || mode === 'read-only';
    if (!data || deliveryOnly || data.publicKey === null) {
      serverStatus = deliveryOnly ? null : data;
      // A failed refresh may retain only the same lifetime's last usable
      // observation. A pending or read-only response is never a write grant.
      unavailableRevision = deliveryOnly ? undefined : writeRevision ?? previous;
      localHash = null;
      verificationFailed = !data || deliveryOnly;
    }
  }

  function revision() {
    return deliveryOnly ? undefined : serverStatus?.writeRevision ?? unavailableRevision;
  }

  // Capture a restriction at the request boundary, before any fallible or
  // stalled browser rollback. Only the initiating account may adopt it.
  async function requestChange(path, options) {
    const ticket = generation, id = account();
    try { return await requestPush(path, options); }
    catch (failure) {
      if ((failure?.delivery || pushAccessDenied(failure)) && ticket === generation && id === account()) {
        acceptServerStatus({ data: failure.delivery, mode: 'read-only' });
      }
      throw failure;
    }
  }

  async function readStatus(id, ticket) {
    const current = () => ticket === generation && authorized(id);
    let verified;
    try {
      // This tab already holds the browser lock. A server-only refresh can
      // restore revocation after a recheck without touching the local endpoint.
      const cleanup = stalledCleanup;
      if (cleanup) {
        if (cleanup.removal || cleanup.cleared === ticket) return;
        const observed = await readPushStatus(requestPush);
        if (!current() || cleanup !== stalledCleanup) return;
        acceptServerStatus(observed);
        if (observed.mode === 'current') serverStatus = observed.data;
        cleanup.needsRead = !revision();
        repaint();
        return;
      }
      return await withSubscriptionLock(async () => {
        if (!current() || pending || stalledCleanup) return;
        const observed = await readPushStatus(requestPush);
        if (!current()) return;
        acceptServerStatus(observed);
        const { data, mode } = observed;
        if (!data) return;
        if (mode === 'current') verified = data;
        if (deliveryOnly || data.publicKey === null) repaint();
        const hash = await verifyBrowser(win, data, current);
        if (!current()) return;
        if (mode !== 'pending') {
          serverStatus = data;
          localHash = hash;
          verificationFailed = false;
        }
        if (hash) return data.endpointCreatedAt?.[hash];
      });
    } catch {
      if (!current() || pending) return;
      // A denied lock or failed local lookup says nothing about write access.
      if (verified) serverStatus = verified;
      verificationFailed = true;
      localHash = null;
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
    return poll.ticket === generation && authorized(account()) && win.Notification.permission === 'granted' &&
      Number.isSafeInteger(since) && since >= 0 && since < openedAt;
  }

  async function subscribeFlow(id, ticket) {
    // Request notification permission directly in the click gesture before any async fetch.
    const permission = await win.Notification.requestPermission();
    const stillValid = () => authorized(id) && ticket === generation && win.Notification.permission === 'granted';
    if (permission !== 'granted' || !stillValid()) return;
    // A subscription is origin-wide. Hold the lock through persistence and any rollback,
    // so a second account cannot adopt an endpoint that is about to be removed.
    if (!win.navigator.locks?.request) return;
    await withSubscriptionLock(() => saveSubscription(stillValid));
  }

  async function saveSubscription(stillValid) {
    if (!stillValid()) return;
    const observed = await readPushStatus(requestPush);
    if (!stillValid()) return;
    acceptServerStatus(observed);
    const meta = observed.data;
    if (deliveryOnly || !meta?.publicKey) return;
    const registration = await activeRegistration(win);
    if (!stillValid() || typeof registration?.pushManager?.subscribe !== 'function') {
      throw new Error('Push manager unavailable');
    }
    const existing = typeof registration.pushManager.getSubscription === 'function'
      ? await boundedBrowserRead(win, () => registration.pushManager.getSubscription())
      : null;
    if (!stillValid()) return;
    const existingKey = subscriptionKey(existing);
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
    const cleanup = { ticket: generation, removal: null };
    const timer = win.setTimeout(() => {
      stalledCleanup = cleanup;
      cleanup.needsRead = !deliveryOnly && (!serverStatus || Boolean(serverStatus.writeRevision) || cleanup.ticket !== generation);
      repaint();
      if (cleanup.needsRead) void sync();
    }, 10000);
    try { await sub?.unsubscribe?.(); }
    finally {
      win.clearTimeout(timer);
      if (stalledCleanup === cleanup) {
        stalledCleanup = null;
        // Close admission before waiting. Another tab must not enter the lock
        // until both local cleanup and any admitted server removal finish.
        await cleanup.removal?.catch(() => {});
        repaint();
      }
    }
  }

  async function persistSubscription(sub, reusable, stillValid, publicKey) {
    const json = sub?.toJSON?.();
    if (!json?.endpoint || json.endpoint !== sub.endpoint || subscriptionKey(sub) !== publicKey || !json.keys?.p256dh || !json.keys?.auth) {
      if (!reusable) await removeBrowser(sub).catch(() => {});
      throw new Error('Invalid browser push subscription');
    }
    let saved, endpointHash;
    try {
      endpointHash = await sha256Hex(win, new URL(json.endpoint).href);
      if (!endpointHash) throw new Error('Push endpoint unavailable');
      if (!stillValid()) {
        if (!reusable) await removeBrowser(sub).catch(() => {});
        return;
      }
      saved = await requestChange('/subscribe', {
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
    localHash = endpointHash;
  }

  function applyRemoval(id, ticket, saved) {
    if (ticket !== generation || !authorized(id)) return;
    serverStatus = saved;
    verificationFailed = false;
    localHash = null;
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
      if (!endpointHash || endpointHash !== localHash) throw new Error('Push endpoint changed');
      const saved = await requestChange('/unsubscribe', { method: 'POST', endpointHash, body: { endpoint } });
      applyRemoval(id, ticket, saved);
      return;
    }
    const observed = await readPushStatus(requestPush);
    if (ticket !== generation || !authorized(id)) return;
    acceptServerStatus(observed);
    if (observed.mode === 'current') applyRemoval(id, ticket, observed.data);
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
    if (!authorized(id) || removalBlocked()) return;
    const ticket = ++generation;
    error = '';
    pending = true;
    repaint();
    try {
      const cleanup = stalledCleanup;
      const remove = async () => {
        if (ticket !== generation || !authorized(id)) return;
        // Revoke only the verified account's records, preserving the shared browser endpoint.
        const saved = await requestChange('/subscriptions', { method: 'DELETE' });
        applyRemoval(id, ticket, saved);
        if (cleanup && ticket === generation && authorized(id)) cleanup.cleared = ticket;
      };
      // A stalled rollback keeps the browser lock until it finishes. The
      // separately confirmed removal changes only this account on the server.
      if (cleanup) {
        cleanup.removal = remove();
        try { await cleanup.removal; }
        finally { cleanup.removal = null; }
      } else await withRevocationLock(remove);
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
    // A transport reply awaiting local verification is not visible yet.
    revision,
    workerOwnsDelivery,
    status,
    sync,
    toggle,
    clearAll,
    reset
  };
}
