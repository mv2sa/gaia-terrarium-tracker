import { SCOPE, activeRegistration, readForConsent } from './notifications.js';
import { bindingAbsent, createPushRecovery } from './push-recovery.js';
import { boundedBrowserRead, OWNERSHIP_WAIT_MS, pushAccessDenied } from './push-status.js';

const SUBSCRIPTION_LOCK = 'gaia.buzz.subscription';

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

async function lookupSubscription(win, manager) {
  if (manager) return manager.getSubscription();
  const sw = win?.navigator?.serviceWorker;
  if (typeof sw?.getRegistration !== 'function') return undefined;
  const registration = await sw.getRegistration(SCOPE);
  if (!registration) return null;
  if (typeof registration.pushManager?.getSubscription !== 'function') return undefined;
  return registration.pushManager.getSubscription();
}

function existingBrowserSubscription(win, manager) {
  return boundedBrowserRead(win, () => lookupSubscription(win, manager));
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
  let localHash = null;
  let verificationFailed = false;
  let deliveryOnly = false;
  let unavailableRevision;
  let statusRead = null;
  let enrollment = null;
  let heldCleanup = null;
  const recovery = createPushRecovery(requestPush);

  function publishStatus(id, data, hash, enrolled = false) {
    serverStatus = data;
    deliveryOnly = false;
    verificationFailed = false;
    localHash = hash;
    if (hash) recovery.confirmedAdoption(id, hash);
    if (enrolled) recovery.verified(id, data, hash);
  }

  function reset({ revoked = true, denied } = {}) {
    // A transient reset can be followed by verified return before the POST
    // completes. A definitive denial always invalidates that attempt.
    if (revoked) enrollment = null;
    if (denied) recovery.deny(denied);
    generation += 1;
    pending = false;
    deliveryOnly = false;
    invalidateStatus();
  }

  // A returning tab cannot reuse its displayed On/Off value. Preserve the
  // pending mutation and its lock while the same account is being checked.
  function invalidateStatus() {
    error = '';
    serverStatus = null;
    unavailableRevision = undefined;
    if (heldCleanup) heldCleanup.needsRead = true;
    localHash = null;
    verificationFailed = false;
    statusRead = null;
  }

  function stalledCleanup(id) {
    return heldCleanup?.id === id ? heldCleanup : null;
  }

  function removalBlocked(cleanup) {
    return deliveryOnly || Boolean(cleanup?.needsRead || cleanup?.removal || cleanup?.closing) || cleanup?.cleared === generation ||
      (pending && cleanup?.ticket !== generation);
  }

  function status(monitoring) {
    const notice = recovery.notice(account(), Boolean(localHash));
    const count = serverStatus?.subscriptionCount || 0;
    const hasExpired = Boolean(serverStatus?.expiredEndpointHashes?.length);
    const locked = pending || deliveryOnly;
    const cleanup = stalledCleanup(account());
    if (cleanup) {
      const removed = cleanup.cleared === generation;
      const detail = removed ? 'Saved browsers removed. Browser cleanup is still running.' :
        'Browser cleanup is taking longer than expected. Alerts may still arrive.';
      return { label: 'Unavailable', meta: 'Unavailable', unknown: true, on: false, disabled: true,
        help: [notice, error || (!notice && detail)].filter(Boolean).join(' '),
        showClear: !removed, clearDisabled: removalBlocked(cleanup) };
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
        clearDisabled: locked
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
        clearDisabled: locked
      };
    }
    if (!serverStatus) {
      return { label: 'Checking…', meta: 'Checking…', unknown: true, on: false, disabled: true,
        help: notice, showClear: Boolean(notice), clearDisabled: locked || !notice };
    }
    const on = Boolean(localHash && win.Notification.permission === 'granted');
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
    let help = [notice, error, deliveryOnly && 'Web Push status is read-only. Reload after the upgrade to make changes.'].filter(Boolean).join(' ');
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
      showClear: Boolean(notice) || hasExpired || count > 1 || (!on && count > 0),
      clearDisabled: locked
    };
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
    const decision = admission?.();
    const held = stalledCleanup(id);
    const cleanup = held?.finishing ? null : held;
    if (statusRead?.ticket === generation && statusRead.id === id && statusRead.decision === decision &&
        statusRead.cleanup === cleanup) return statusRead.promise;
    const read = { id, ticket: generation, decision, cleanup };
    read.promise = readStatus(read).finally(() => {
      if (statusRead === read) statusRead = null;
    });
    statusRead = read;
    if (cleanup) cleanup.read = read.promise;
    return read.promise;
  }

  function localEndpointHash(id, data, current, attempt) {
    // The verified server list settles removals even if the separate browser
    // lookup fails and we cannot decide whether this switch should show On.
    if (!current()) return null;
    recovery.verified(id, data);
    // A verified removal can replace the revision even if the browser
    // cannot tell us which of the remaining endpoints it owns.
    if (!attempt && pending) publishStatus(id, data, null);
    return matchEndpoint(data, current, attempt);
  }

  async function matchEndpoint(data, current, attempt) {
    // An empty account proves removal even if the browser lookup cannot finish.
    if (bindingAbsent(data, attempt?.hash)) return null;
    if (!supportsWebPush(win) || !data.publicKey || !current()) return null;
    const sub = await existingBrowserSubscription(win);
    if (!current() || !sub?.endpoint || subscriptionKey(sub) !== data.publicKey ||
        win.Notification.permission !== 'granted' || (attempt && !matchesAttempt(sub, attempt))) return null;
    const hash = await sha256Hex(win, new URL(sub.endpoint).href);
    return hash && current() && win.Notification.permission === 'granted' && data.endpointHashes.includes(hash) ? hash : null;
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

  // Record a fresh restriction before a browser rollback can stall. A later
  // account or admission decision cannot inherit this operation's result.
  async function requestChange(path, options) {
    const ticket = generation, id = account(), decision = admission?.();
    try { return await requestPush(path, options); }
    catch (failure) {
      if ((failure?.delivery || pushAccessDenied(failure)) && ticket === generation && id === account() &&
          decision === admission?.() && authorized(id)) {
        acceptServerStatus({ data: failure.delivery, mode: 'read-only' });
      }
      throw failure;
    }
  }

  async function readStatus(read) {
    const { id, ticket, decision, cleanup } = read;
    const current = () => ticket === generation && decision === admission?.() && authorized(id) && cleanup === stalledCleanup(id);
    let verified;
    try {
      // Use the lock already held by local cleanup. Serialize account reads
      // across admission changes without consulting the stalled browser.
      if (cleanup) {
        if (cleanup.read) await cleanup.read;
        if (cleanup.removal) await cleanup.removal.catch(() => {});
        if (!current() || cleanup.cleared === ticket) return;
        const observed = await recovery.read(id, ticket, decision);
        if (!current()) return;
        acceptServerStatus(observed);
        if (observed.mode === 'current') {
          const { data } = observed;
          recovery.verified(id, data);
          if (bindingAbsent(data, cleanup.hash)) cleanup.uncertain = false;
          if (bindingAbsent(data)) {
            publishStatus(id, data, null);
            if (cleanup.revoking) cleanup.cleared = ticket;
          } else {
            // A server-only refresh can revoke ownership but cannot grant it.
            if (serverStatus?.publicKey !== data.publicKey || !data.endpointHashes.includes(localHash)) localHash = null;
            serverStatus = data;
          }
        }
        cleanup.needsRead = !revision();
        return;
      }
      return await withSubscriptionLock(async () => {
        if (!current() || pending) return;
        read.started = true;
        const observed = await recovery.read(id, ticket, decision);
        if (!current()) return;
        acceptServerStatus(observed);
        const { data, mode } = observed;
        if (!data) return;
        if (mode === 'current') verified = data;
        if (deliveryOnly || data.publicKey === null) repaint();
        // A delivery-only list can establish ownership but cannot clear any
        // warning, complete a receipt or enable another change.
        const hash = mode === 'current' ? await localEndpointHash(id, data, current) : await matchEndpoint(data, current);
        if (!current()) return;
        if (mode === 'current') publishStatus(id, data, hash);
        else if (mode === 'read-only') {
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
      if (current() && (!pending || cleanup)) repaint();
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
    return ticket === generation && decision === admission?.() && authorized(account()) && win.Notification?.permission === 'granted' &&
      Number.isSafeInteger(since) && since >= 0 && since < openedAt;
  }

  async function subscribeFlow(id, ticket) {
    // Request notification permission directly in the click gesture before any async fetch.
    const permission = await win.Notification.requestPermission();
    const stillValid = () => authorized(id) && ticket === generation && win.Notification.permission === 'granted';
    if (permission !== 'granted' || ticket !== generation || !win.navigator.locks?.request) return;
    // A subscription is origin-wide. Hold the lock through persistence and any rollback,
    // so a second account cannot adopt an endpoint that is about to be removed.
    const attempt = enrollment = { id, ticket };
    try {
      await withSubscriptionLock(() => saveSubscription(stillValid, attempt));
    } finally {
      if (enrollment === attempt) enrollment = null;
    }
  }

  // Only the initiating decision can admit a change or refresh its controls.
  async function readEnrollmentStatus(decision, stillValid) {
    const observed = await recovery.read(account());
    if (!stillValid() || decision !== admission?.()) return;
    acceptServerStatus(observed);
    if (observed.mode === 'current') return observed.data;
  }

  async function saveSubscription(stillValid, attempt) {
    let registration, registrationRequest;
    const verified = await readForConsent(win, admission, stillValid, async () => {
      const decision = admission?.();
      const meta = await readEnrollmentStatus(decision, stillValid);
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
        const status = await readEnrollmentStatus(decision, stillValid);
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
      const retirement = { id: attempt.id, ticket: attempt.ticket };
      if (!await removeBrowser(existing, retirement, () => stillValid() && accepted === admission?.(), lookup)) {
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

  async function removeBrowser(sub, attempt, current, lookup) {
    const timer = win.setTimeout(() => {
      heldCleanup = attempt;
      attempt.needsRead = !deliveryOnly && (!serverStatus || Boolean(serverStatus.writeRevision) || attempt.ticket !== generation);
      if (attempt.uncertain) recovery.warnUnverified(attempt, false);
      if (!authorized(attempt.id)) return;
      repaint();
      if (attempt.needsRead) void sync();
    }, 10000);
    try { return await removeLocked(win, sub, current, lookup); }
    finally {
      win.clearTimeout(timer);
      if (heldCleanup === attempt) {
        // Close direct removal before draining the admitted operation and
        // its return read. Later reads queue behind this lock normally.
        attempt.closing = true;
        await attempt.removal?.catch(() => {});
        attempt.finishing = true;
        await attempt.read;
        heldCleanup = null;
        if (authorized(attempt.id)) repaint();
      }
    }
  }

  async function rollbackNew(sub, { id, ticket, hash, uncertain }) {
    const rollback = { id, ticket, hash, uncertain };
    const removed = await removeBrowser(sub, rollback, () => rollback.cleared === undefined);
    if (!rollback.uncertain || rollback.cleared !== undefined) return;
    recovery.warnUnverified(rollback, removed);
    if (ticket === generation) verificationFailed = true;
    if (rollback.finishing && authorized(id)) {
      if (removed && localHash === hash) localHash = null;
      repaint();
    }
  }

  // Only a read may repeat when a whole foreground check overlaps a read.
  // The request timeout and readForConsent bound recovery inside this lock.
  async function verifyReceipt(id, current, attempt) {
    return readForConsent(win, admission, current, async () => {
      const check = admission?.();
      try {
        const observed = await recovery.read(id, generation, check);
        if (!current() || check !== admission?.()) return null;
        if (!attempt || attempt.ticket === generation) acceptServerStatus(observed);
        if (observed.mode !== 'current') return null;
        const { data } = observed;
        const hash = await localEndpointHash(id, data, () => current() && check === admission?.(), attempt);
        return { check, data, hash };
      } catch { return null; }
    });
  }

  async function reconcile(id, ticket, decision, saved, attempt) {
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
        const result = await verifyReceipt(id, current, attempt);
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
    if (!attempt.hash) throw new Error('Push endpoint unavailable');
    if (!await readmit() || !stillValid()) return false;
    const decision = admission?.();
    const change = recovery.beginEnrollment(attempt.id, attempt.hash, reusable);
    let saved, settle;
    try {
      saved = await requestChange('/subscribe', {
        method: 'POST',
        endpointHash: attempt.hash, publicKey: attempt.key,
        body: { endpoint: json.endpoint, keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
          ...(reusable ? { reuse: true } : {}) }
      });
    } catch (saveError) {
      if (saveError?.delivery || refused(saveError)) {
        change.refused(saveError);
        throw saveError;
      }
      // A response without a definitive refusal can hide a committed change.
      // Keep rollback conservative, but never settle under denied authority.
      if (saveError?.ticket && pushAccessDenied(saveError)) {
        attempt.uncertain = true;
        change.received();
        throw saveError;
      }
      settle = saveError?.ticket;
    }
    attempt.uncertain = true;
    change.received(settle);
    return reconcile(attempt.id, attempt.ticket, decision, saved, attempt);
  }

  async function reconcileRemoval(id, ticket, path, options) {
    const endpoint = options?.body?.endpoint;
    const hash = endpoint ? await sha256Hex(win, new URL(endpoint).href) : null;
    if (ticket !== generation || !authorized(id)) return;
    if (endpoint && (!hash || hash !== localHash)) throw new Error('Push endpoint changed');
    const decision = admission?.();
    if (!path) {
      const observed = await recovery.read(id);
      if (ticket !== generation || !authorized(id) || decision !== admission?.()) return;
      acceptServerStatus(observed);
      if (observed.mode === 'current') return reconcile(id, ticket, decision, observed.data);
      return;
    }
    const removal = recovery.beginRemoval(id, hash);
    let saved, settle;
    const change = endpoint ? { ...options, endpointHash: hash } : options;
    try { saved = await requestChange(path, change); }
    catch (failure) {
      if (failure?.delivery || refused(failure)) {
        removal.refused(failure);
        throw failure;
      }
      if (pushAccessDenied(failure)) {
        // Preserve the warning only. A later status check must be an ordinary
        // read and cannot consume this session's refused ticket.
        removal.received();
        throw failure;
      }
      settle = failure?.ticket;
    }
    removal.received(settle);
    if (ticket !== generation) {
      // An unlocked revocation can finish after the account has already
      // returned and seen a pending status. Only refresh the verified owner.
      if (!pending && authorized(id)) {
        // A queued read will pick up the ticket. A GET already sent without
        // it must not publish its older reply over the settlement result.
        if (statusRead?.started) generation++;
        void sync();
      }
      return;
    }
    return reconcile(id, ticket, decision, saved);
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
    const cleanup = stalledCleanup(id);
    if (!authorized(id) || removalBlocked(cleanup)) return;
    if (cleanup) cleanup.revoking = true;
    const ticket = ++generation;
    error = '';
    pending = true;
    repaint();
    try {
      const remove = async () => {
        if (ticket !== generation || !authorized(id)) return;
        // Revoke only the verified account's records, preserving the shared browser endpoint.
        const verified = await reconcileRemoval(id, ticket, '/subscriptions', { method: 'DELETE' });
        if (cleanup && verified && ticket === generation && authorized(id) && serverStatus?.subscriptionCount === 0) {
          cleanup.cleared = ticket;
        }
      };
      if (cleanup) {
        cleanup.removal = remove();
        try { await cleanup.removal; }
        finally { cleanup.removal = null; }
      } else await withRevocationLock(remove);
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
    // A transport reply awaiting local verification is not visible yet.
    revision,
    workerOwnsDelivery,
    invalidateStatus,
    status,
    sync,
    toggle,
    clearAll,
    reset
  };
}
