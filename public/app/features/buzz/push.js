import { SCOPE, activeRegistration, readForConsent } from './notifications.js';

const SUBSCRIPTION_LOCK = 'gaia.buzz.subscription';
const OWNERSHIP_WAIT_MS = 3000;

// Only these route responses prove that enrollment did not change the binding.
const REFUSED_ENROLLMENT = { BUZZ_INVALID: 400, BUZZ_FORBIDDEN: 403, BUZZ_DISABLED: 404,
  BUZZ_PUSH_LIMIT: 409, BUZZ_PUSH_EXPIRED: 409, BUZZ_PUSH_STALE: 409 };

function refused(error) {
  if (error?.code === 'BUZZ_PUSH_NOT_SENT') return true;
  return typeof error?.code === 'string' && Object.hasOwn(REFUSED_ENROLLMENT, error.code)
    && REFUSED_ENROLLMENT[error.code] === error.status;
}

// Older tabs also take this lock but leave no marker when adopting an endpoint.
// Finish both attempts here. Never schedule local removal after lock release.
async function removeLocked(win, sub, current = () => true, lookup = () => existingBrowserSubscription(win)) {
  const expected = { endpoint: new URL(sub.endpoint).href, key: subscriptionKey(sub) };
  for (let i = 0; i < 2; i++) {
    // The browser itself can expire or replace an endpoint between attempts.
    // Without a verified binding there is no safe removal to retry.
    const active = await lookup().catch(() => undefined);
    if (!current()) return false;
    if (active === null) return true;
    if (!matchesAttempt(active, expected)) return false;
    try {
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

function bindingAbsent(data, target) {
  return (data.subscriptionCount === 0 && data.endpointHashes.length === 0) ||
    (target && data.endpointHashes.length === data.subscriptionCount && !data.endpointHashes.includes(target));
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
  // Key both types of notice by account and endpoint. A retry can leave
  // another saved entry. Only an account-wide removal has a null target.
  const recoveries = new Map();
  const removals = new Map();

  function settleNotices(id, data, enrolledHash) {
    for (const notices of [recoveries, removals]) {
      const targets = notices.get(id);
      if (!targets) continue;
      for (const target of targets.keys()) {
        if (bindingAbsent(data, target) || (target && target === enrolledHash)) targets.delete(target);
      }
      if (!targets.size) notices.delete(id);
    }
  }

  function recoveryNotice(id) {
    const attempts = recoveries.get(id);
    if (!attempts) return '';
    // Keep the higher-risk warning visible while any local removal is uncertain.
    if ([...attempts.values()].includes(false)) {
      return 'This browser could not confirm removal. Alerts may still arrive. Check Web Push or use Remove all my browsers to stop alerts for this account.';
    }
    if (localSubscribed) return 'A saved entry may remain from an earlier enrollment.';
    return 'This browser stopped the unverified subscription. Turn on Web Push again to retry. A saved entry may remain.';
  }

  function removalNotice(id) {
    const targets = removals.get(id);
    if (!targets) return '';
    return targets.has(null)
      ? 'Gaia could not confirm removal of every browser. Some may still receive alerts.'
      : 'Gaia could not confirm removal of a browser. It may still receive alerts.';
  }

  function publishStatus(id, data, hash, enrolled = false) {
    serverStatus = data;
    verificationFailed = false;
    localSubscribed = Boolean(hash);
    if (enrolled) settleNotices(id, data, hash);
  }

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
    const notice = [recoveryNotice(account()), removalNotice(account())].filter(Boolean).join(' ');
    const count = serverStatus?.subscriptionCount || 0;
    const hasExpired = Boolean(serverStatus?.expiredEndpointHashes?.length);
    if (enrollment?.stalled && enrollment.id === account()) {
      return { label: 'Unavailable', meta: 'Unavailable', unknown: true, on: false, disabled: true,
        help: notice || 'Browser removal has not finished. Check Web Push before trying again.',
        showClear: Boolean(notice) || count > 0, clearDisabled: false };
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
        help: [notice, error || reason].filter(Boolean).join(' '),
        showClear: Boolean(notice) || verificationFailed || hasExpired || count > 0,
        clearDisabled: pending
      };
    }
    if (win.Notification.permission === 'denied') {
      return {
        label: 'Blocked',
        meta: 'Blocked',
        on: false,
        disabled: true,
        help: [notice, error || 'Notifications are blocked. Allow notifications for Gaia in your browser settings to enable closed-tab Web Push.'].filter(Boolean).join(' '),
        showClear: Boolean(notice) || hasExpired || count > 0,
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

  async function withSubscriptionLock(work) {
    const locks = win.navigator?.locks;
    if (!locks?.request) return work();
    // Only bound the wait for entry. An already started browser mutation must
    // hold its lock through settlement, even when the browser stops responding.
    const queued = new AbortController();
    const timer = win.setTimeout(() => queued.abort(), OWNERSHIP_WAIT_MS);
    try {
      return await locks.request(SUBSCRIPTION_LOCK, { signal: queued.signal }, () => {
        win.clearTimeout(timer);
        if (queued.signal.aborted) throw new Error('Push lock unavailable');
        return work();
      });
    } finally { win.clearTimeout(timer); }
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

  async function localEndpointHash(id, data, current, attempt) {
    // The verified server list settles removals even if the separate browser
    // lookup fails and we cannot decide whether this switch should show On.
    if (!current()) return null;
    settleNotices(id, data);
    // An empty account proves removal even if the browser lookup cannot finish.
    if (bindingAbsent(data, attempt?.hash)) return null;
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
        const hash = await localEndpointHash(id, data, current);
        if (!current()) return;
        publishStatus(id, data, hash);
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
      await withSubscriptionLock(() => saveSubscription(stillValid, attempt));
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
    let registration, registrationRequest;
    const verified = await readForConsent(win, admission, stillValid, async () => {
      const decision = admission?.();
      const meta = await readEnrollmentStatus(decision);
      if (!meta?.publicKey || !stillValid() || decision !== admission?.()) return;
      registrationRequest ??= activeRegistration(win);
      registration = await registrationRequest;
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
      const lookup = () => readForConsent(win, admission, stillValid, async () => {
        if (!await readmit() || !stillValid()) return;
        return existingBrowserSubscription(win);
      });
      if (!await removeBrowser(existing, attempt, () => stillValid() && accepted === admission?.(), lookup)) {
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

  function warnUnverified({ id, hash }, removed) {
    if (!recoveries.has(id)) recoveries.set(id, new Map());
    recoveries.get(id).set(hash, removed);
  }

  async function removeBrowser(sub, attempt, current, lookup) {
    const timer = win.setTimeout(() => {
      if (enrollment !== attempt) return;
      attempt.stalled = true;
      if (attempt.uncertain) warnUnverified(attempt, false);
      if (authorized(attempt.id)) repaint();
    }, 10000);
    try { return await removeLocked(win, sub, current, lookup); }
    finally { win.clearTimeout(timer); attempt.stalled = false; }
  }

  async function rollbackNew(sub, attempt) {
    const removed = await removeBrowser(sub, attempt, () => !attempt.superseded);
    if (!attempt.uncertain || attempt.superseded) return;
    warnUnverified(attempt, removed);
    if (attempt.ticket === generation) verificationFailed = true;
  }

  // Only a read may repeat when a whole foreground check overlaps a read.
  // The request timeout and readForConsent bound recovery inside this lock.
  async function verifyReceipt(id, current, attempt, settle) {
    return readForConsent(win, admission, current, async () => {
      const check = admission?.();
      try {
        const data = settle ? await requestPush('', { settle }) : await requestPush('');
        const hash = await localEndpointHash(id, data, () => current() && check === admission?.(), attempt);
        return { check, data, hash };
      } catch { return null; }
    });
  }

  async function reconcile(id, ticket, decision, saved, attempt, settle) {
    const current = () => (attempt ? enrollment === attempt : ticket === generation) && authorized(id);
    const validReply = () => decision === admission?.() && ticket === generation && current();
    try {
      let data = saved;
      let hash;
      if (data && validReply()) {
        try { hash = await localEndpointHash(id, data, validReply, attempt); }
        catch { data = null; } // Verify once before undoing a possibly committed enrollment.
      }
      if (!data || (attempt && !hash) || !validReply()) {
        const result = await verifyReceipt(id, current, attempt, settle);
        if (!result || !current() || result.check !== admission?.()) return false;
        data = result.data;
        hash = result.hash;
      }
      if (attempt && (!hash || data.publicKey !== attempt.key)) {
        if (bindingAbsent(data, attempt.hash)) {
          attempt.uncertain = false;
          if (ticket === generation) {
            publishStatus(id, data, null);
            error = 'This browser was not enrolled. Turn on Web Push again to retry.';
          }
        }
        return false;
      }
      if (ticket !== generation) return true; // A resumed controller owns its own status read.
      publishStatus(id, data, hash, Boolean(attempt));
      // Publish before a queued resume read can enter the lock.
      pending = false;
      return true;
    } catch {
      return false;
    } finally {
      if (ticket === generation && pending && attempt?.uncertain !== false) verificationFailed = true;
    }
  }

  async function persistSubscription(sub, reusable, stillValid, readmit, attempt) {
    const json = sub?.toJSON?.();
    if (!json?.endpoint || json.endpoint !== sub.endpoint || !json.keys?.p256dh || !json.keys?.auth
        || subscriptionKey(sub) !== attempt.key) {
      throw new Error('Invalid browser push subscription');
    }
    attempt.endpoint = new URL(json.endpoint).href;
    attempt.hash = await sha256Hex(win, attempt.endpoint);
    if (!await readmit() || !stillValid()) return false;
    const decision = admission?.();
    let saved, settle;
    try {
      saved = await requestPush('/subscribe', {
        method: 'POST',
        endpointHash: attempt.hash, publicKey: attempt.key,
        body: { endpoint: json.endpoint, keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
          ...(reusable ? { reuse: true } : {}) }
      });
    } catch (saveError) {
      if (refused(saveError)) throw saveError;
      settle = saveError?.ticket;
    }
    attempt.uncertain = true;
    return reconcile(attempt.id, attempt.ticket, decision, saved, attempt, settle);
  }

  async function reconcileRemoval(id, ticket, path, options) {
    const endpoint = options?.body?.endpoint;
    const hash = endpoint ? await sha256Hex(win, new URL(endpoint).href) : null;
    if (ticket !== generation || !authorized(id)) return;
    const decision = admission?.();
    let saved, settle;
    const change = endpoint ? { ...options, endpointHash: hash } : options;
    try { saved = change ? await requestPush(path, change) : await requestPush(path); }
    catch (failure) {
      if (!path || refused(failure)) throw failure;
      settle = failure?.ticket;
    }
    if (path) {
      // The original account still needs this warning if it returns after an
      // interrupted write. A replacement account must never read its receipt.
      if (!removals.has(id)) removals.set(id, new Set());
      removals.get(id).add(hash);
    }
    if (ticket !== generation) return;
    await reconcile(id, ticket, decision, saved, null, settle);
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
        if (err?.code === 'BUZZ_PUSH_STALE') {
          error = 'Web Push changed while you were saving. Check the current status before trying again.';
          verificationFailed = true;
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
        pending = false;
        repaint();
      }
    }
  }

  async function clearAll() {
    const id = account();
    const stalled = enrollment?.stalled && enrollment.id === id;
    if (!authorized(id) || (pending && !stalled)) return;
    if (stalled) {
      enrollment.superseded = true;
      enrollment = null;
    }
    const ticket = ++generation;
    error = '';
    pending = true;
    repaint();
    try {
      const remove = async () => {
        if (ticket !== generation || !authorized(id)) return;
        // Revoke only the verified account's records, preserving the shared browser endpoint.
        await reconcileRemoval(id, ticket, '/subscriptions', { method: 'DELETE' });
      };
      if (stalled) await remove();
      else await withRevocationLock(remove);
    } catch (failure) {
      if (ticket === generation) {
        if (failure?.code === 'BUZZ_PUSH_STALE') verificationFailed = true;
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
