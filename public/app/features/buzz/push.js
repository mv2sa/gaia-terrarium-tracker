import { SCOPE, activeRegistration, readForConsent } from './notifications.js';

const SUBSCRIPTION_LOCK = 'gaia.buzz.subscription';
const ENROLLMENT_KEY = 'gaia.buzz.enrollment';
const OWNERSHIP_WAIT_MS = 3000;

// Reuse can transfer the same endpoint to another account. Rotate under the
// browser lock before sending, since even a lost response can mean a transfer.
// The one shared value contains no account, endpoint or subscription data.
function claimEnrollment(win) {
  try {
    const previous = win.localStorage.getItem(ENROLLMENT_KEY);
    const token = win.crypto.randomUUID();
    win.localStorage.setItem(ENROLLMENT_KEY, token);
    if (token && win.localStorage.getItem(ENROLLMENT_KEY) === token) return { token, previous };
  } catch { /* No shared ownership proof. */ }
  throw Object.assign(new Error('Browser storage unavailable'), { code: 'BUZZ_STORAGE' });
}

// Only these route responses prove that enrollment did not change the binding.
// A lost response, a storage failure on the server or a local account mismatch
// can follow a committed transfer. Leave the new marker in place in those cases.
const REFUSED_ENROLLMENT = { BUZZ_INVALID: 400, BUZZ_FORBIDDEN: 403, BUZZ_DISABLED: 404,
  BUZZ_PUSH_LIMIT: 409, BUZZ_PUSH_EXPIRED: 409 };

function restoreRefusedClaim(win, claim, error) {
  if (!Object.hasOwn(REFUSED_ENROLLMENT, error?.code) || REFUSED_ENROLLMENT[error.code] !== error.status) return;
  try {
    if (win.localStorage.getItem(ENROLLMENT_KEY) !== claim.token) return;
    if (claim.previous === null) win.localStorage.removeItem(ENROLLMENT_KEY);
    else win.localStorage.setItem(ENROLLMENT_KEY, claim.previous);
  } catch { /* Never unsubscribe a shared endpoint on uncertain ownership. */ }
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

async function existingBrowserSubscription(win) {
  const sw = win?.navigator?.serviceWorker;
  if (typeof sw?.getRegistration !== 'function') return undefined;
  const registration = await sw.getRegistration(SCOPE);
  if (!registration) return null;
  if (typeof registration.pushManager?.getSubscription !== 'function') return undefined;
  return registration.pushManager.getSubscription();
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
  let retirement = null;
  let unconfirmed = false;

  function reset({ revoked = true } = {}) {
    const attempt = enrollment;
    if (attempt) attempt.revoked = revoked;
    // Active writes still own the lock and handle their own rollback. After a
    // transient failure, retain only the new endpoint until access is settled.
    if (revoked && attempt?.unresolved) retirement = attempt;
    if (revoked || !attempt?.sub || attempt.reusable) enrollment = null;
    if (retirement) void retryRetirement();
    unconfirmed = Boolean(enrollment);
    generation += 1;
    pending = false;
    error = '';
    serverStatus = null;
    localSubscribed = false;
    verificationFailed = false;
    statusRead = null;
  }

  function status(monitoring) {
    if (unconfirmed || retirement) return { label: 'Unavailable', meta: 'Unavailable', unknown: true, on: false,
      disabled: true, clearDisabled: pending, showClear: true,
      help: 'Gaia could not verify the change. Status will refresh automatically.' };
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
        help: error || reason,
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
    let help = error;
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
      showClear: hasExpired || count > 1 || (!on && count > 0),
      clearDisabled: pending
    };
  }

  function withSubscriptionLock(work) {
    const locks = win.navigator?.locks;
    return locks?.request ? locks.request(SUBSCRIPTION_LOCK, work) : work();
  }

  // Only a real lock holder may unsubscribe. Absence or supersession also
  // settles the obligation. Unknown ownership and failed removals stay pending.
  async function retireLocked(sub) {
    const attempt = retirement;
    if (!attempt) return { removed: false };
    if (!win.navigator.locks?.request) return false;
    const current = sub === undefined ? await existingBrowserSubscription(win) : sub;
    if (current !== null && !current?.endpoint) return false;
    let removed = false;
    if (current?.endpoint === attempt.sub.endpoint) {
      const token = win.localStorage.getItem(ENROLLMENT_KEY);
      if (!token) return false;
      if (token === attempt.token) {
        if (!await current.unsubscribe()) return false;
        removed = true;
      }
    }
    if (retirement === attempt) retirement = null;
    return !retirement && { removed };
  }

  async function retryRetirement() {
    if (!retirement) return;
    try { await win.navigator.locks.request(SUBSCRIPTION_LOCK, () => retireLocked()); }
    catch { /* A later sync or reset can retry without repeating enrollment. */ }
  }

  async function rollbackNew(attempt) {
    try { if (await attempt.sub.unsubscribe()) return; }
    catch { /* Preserve the failed rollback after releasing the lock. */ }
    if (attempt.token) retirement = attempt;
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
    if (!id || !authorized(id)) return retryRetirement();
    const decision = admission?.();
    if (statusRead?.ticket === generation && statusRead.id === id && statusRead.decision === decision) return statusRead.promise;
    const read = { id, ticket: generation, decision };
    read.promise = readStatus(read).finally(() => {
      if (statusRead === read) statusRead = null;
    });
    statusRead = read;
    return read.promise;
  }

  async function localEndpointHash(data, sub) {
    const key = sub?.options?.applicationServerKey;
    if (!sub?.endpoint || !key || win.Notification.permission !== 'granted'
      || uint8ArrayToBase64Url(new Uint8Array(key)) !== data.publicKey) return null;
    const hash = await sha256Hex(win, new URL(sub.endpoint).href);
    return hash && data.endpointHashes.includes(hash) ? hash : null;
  }

  async function readStatus({ id, ticket, decision }) {
    const current = () => ticket === generation && decision === admission?.() && authorized(id);
    try {
      return await withSubscriptionLock(async () => {
        if (!current() || pending) return;
        if (retirement && !await retireLocked()) return;
        if (!current() || pending) return;
        const data = await requestPush('');
        if (!current()) return;
        const sub = supportsWebPush(win) ? await existingBrowserSubscription(win) : undefined;
        if (!current()) return;
        let hash = await localEndpointHash(data, sub);
        if (!current()) return;
        const attempt = enrollment;
        if (attempt?.unresolved) {
          enrollment = null;
          if (attempt.id !== id || attempt.key !== data.publicKey) {
            retirement = attempt;
            const outcome = await retireLocked(sub);
            if (!outcome || !current()) return;
            if (outcome.removed) hash = null;
          }
        }
        serverStatus = data;
        unconfirmed = false;
        verificationFailed = false;
        localSubscribed = Boolean(hash);
        if (localSubscribed) return data.endpointCreatedAt?.[hash];
      });
    } catch (err) {
      if (!current() || pending) return;
      if (enrollment?.unresolved && (err.status === 401 || err.status === 403 || err.code === 'BUZZ_DISABLED')) {
        reset();
        return;
      }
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
    await win.navigator.locks.request(SUBSCRIPTION_LOCK, () => saveSubscription(stillValid, attempt));
  }

  async function saveSubscription(stillValid, attempt) {
    let registration;
    const verified = await readForConsent(win, admission, stillValid, async () => {
      const decision = admission?.();
      const meta = await requestPush('');
      if (!meta?.publicKey || !stillValid() || decision !== admission?.()) return;
      registration ??= await activeRegistration(win);
      if (!stillValid()) return;
      const manager = registration.pushManager;
      if (typeof manager?.subscribe !== 'function') throw new Error('Push manager unavailable');
      const existing = await manager.getSubscription?.();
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
        const status = await requestPush('');
        return { decision, key: status?.publicKey };
      });
      if (!current || !stillValid() || current.decision !== admission?.() || current.key !== meta.publicKey) return false;
      accepted = current.decision;
      return true;
    }
    const existingKey = existing?.options?.applicationServerKey
      ? uint8ArrayToBase64Url(new Uint8Array(existing.options.applicationServerKey))
      : null;
    const reusable = existingKey === meta.publicKey && !meta.expiredEndpointHashes?.includes(hash);
    if (existing && !reusable && typeof existing.unsubscribe === 'function') {
      await existing.unsubscribe();
      if (!await readmit() || !stillValid()) return;
    }
    const create = () => registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: base64UrlToUint8Array(meta.publicKey)
    });
    try {
      await persistSubscription(reusable ? existing : await create(), reusable, stillValid, readmit, attempt);
    } catch (error) {
      // A successfully pruned endpoint no longer appears in account status.
      // Only a definitive expired/unbound response permits replacing a matching key.
      if (!reusable || error?.code !== 'BUZZ_PUSH_EXPIRED' || !await readmit() || !stillValid()) throw error;
      await existing.unsubscribe();
      if (!await readmit() || !stillValid()) return;
      const replacement = await create();
      if (replacement?.endpoint === existing.endpoint) {
        await replacement.unsubscribe();
        throw error;
      }
      await persistSubscription(replacement, false, stillValid, readmit, attempt);
    }
  }

  // A successful server write can outlive the foreground decision that sent
  // it. Reconcile inside the existing lock, without queuing another mutation.
  async function reconcile(id, ticket, decision, saved, attempt) {
    const current = () => ticket === generation && authorized(id);
    const revoked = () => attempt?.revoked ?? (account() !== id || !authorized(id));
    let denied = false;
    try {
      let data = saved, subscribed = Boolean(attempt);
      if (decision !== admission?.() || !current()) {
        const result = await readForConsent(win, admission, current, async () => {
          const check = admission?.();
          const status = await requestPush('');
          const sub = attempt?.sub || (supportsWebPush(win) ? await existingBrowserSubscription(win) : null);
          return { check, data: status, hash: await localEndpointHash(status, sub) };
        });
        if (!result || !current() || result.check !== admission?.()) {
          denied = revoked();
          return;
        }
        data = result.data;
        subscribed = Boolean(result.hash);
      }
      if (attempt && data.publicKey !== attempt.key) {
        denied = true;
        return;
      }
      serverStatus = data;
      verificationFailed = false;
      localSubscribed = subscribed;
      unconfirmed = false;
      if (attempt || enrollment?.id === id) enrollment = null;
      // Publish before a queued resume read can enter the lock.
      pending = false;
    } catch (error) {
      denied = attempt?.revoked ?? (error.status === 401 || error.status === 403 || error.code === 'BUZZ_DISABLED');
    } finally {
      if (ticket === generation && pending) unconfirmed = true;
      if (attempt && enrollment === attempt && !denied && !attempt.reusable) attempt.unresolved = true;
      if (denied && attempt && !attempt.reusable) await rollbackNew(attempt);
    }
  }

  async function persistSubscription(sub, reusable, stillValid, readmit, attempt) {
    const json = sub?.toJSON?.();
    if (!json?.endpoint || !json?.keys?.p256dh || !json?.keys?.auth) {
      if (!reusable) await sub?.unsubscribe?.().catch(() => {});
      throw new Error('Invalid browser push subscription');
    }
    let saved, decision, claim;
    try {
      if (!await readmit() || !stillValid()) {
        if (!reusable) await sub.unsubscribe().catch(() => {});
        return;
      }
      decision = admission?.();
      attempt.sub = sub;
      attempt.reusable = reusable;
      claim = claimEnrollment(win);
      attempt.token = claim.token;
      saved = await requestPush('/subscribe', {
        method: 'POST',
        body: { endpoint: json.endpoint, keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
          ...(reusable ? { reuse: true } : {}) }
      });
    } catch (saveError) {
      if (reusable && claim) restoreRefusedClaim(win, claim, saveError);
      if (!reusable && attempt.sub && attempt.revoked === false) attempt.unresolved = true;
      if (!reusable && attempt.revoked !== false) {
        if (attempt.sub) await rollbackNew(attempt);
        else await sub.unsubscribe().catch(() => {});
      }
      throw saveError;
    }
    await reconcile(attempt.id, attempt.ticket, decision, saved, attempt);
  }

  async function unsubscribeFlow(id, ticket) {
    if (ticket !== generation || !authorized(id)) return;
    const sub = await existingBrowserSubscription(win);
    if (ticket !== generation || !authorized(id)) return;
    const decision = admission?.();
    if (sub?.endpoint) {
      // Rely on server-side account-scoped revocation; avoid browser-level sub.unsubscribe()
      // so a concurrent account handoff on a shared device cannot lose its browser endpoint.
      const saved = await requestPush('/unsubscribe', { method: 'POST', body: { endpoint: sub.endpoint } });
      await reconcile(id, ticket, decision, saved);
      return;
    }
    const saved = await requestPush('');
    await reconcile(id, ticket, decision, saved);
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
        if (err?.code === 'BUZZ_STORAGE') {
          error = 'Allow browser storage for Gaia before turning on closed-tab alerts.';
        } else if (err?.code === 'BUZZ_PUSH_LIMIT') {
          error = 'Push subscription limit reached. Turn off push on another browser, or remove all your browsers here.';
        } else {
          error = current.on
            ? 'Gaia could not disable closed-tab Web Push on this browser. Try again.'
            : 'Gaia could not enable closed-tab Web Push on this browser. Check site permissions and try again.';
        }
      }
    } finally {
      if (ticket === generation) {
        if (!enrollment?.unresolved) enrollment = null;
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
        const decision = admission?.();
        const saved = await requestPush('/subscriptions', { method: 'DELETE' });
        await reconcile(id, ticket, decision, saved);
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
    status,
    sync,
    toggle,
    clearAll,
    reset
  };
}
