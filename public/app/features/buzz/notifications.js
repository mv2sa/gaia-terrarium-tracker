// The worker displays notifications on mobile. The signed-in tab owns consent, polling and admission.
const WORKER = '/buzz-notifications.js';
export const SCOPE = '/buzz-notifications/';
const PUSH_TAG = 'gaia-buzz-incident';
// Hidden, running tabs can poll on a one-minute timer. A queued display has its own,
// shorter lifetime, even when the next poll would still be continuous.
const MAX_POLL_GAP = 75_000;
const MAX_DISPLAY_DELAY = 45_000;
const RECEIPT_LIFETIME = 7 * 24 * 60 * 60 * 1000;
const key = (account, suffix) => `gaia.buzz.${encodeURIComponent(account)}.${suffix}`;

function unavailable(win) {
  if (!win.isSecureContext) return 'Open Gaia over HTTPS or localhost to enable browser notifications.';
  if (!win.Notification?.requestPermission || !win.navigator?.serviceWorker?.register || !win.navigator.locks?.request)
    return 'This browser cannot show Gaia alerts. Open the inbox to see incidents. On iPhone or iPad, try Gaia from the Home Screen.';
  return '';
}

function stored(win, account, suffix) {
  return JSON.parse(win.localStorage.getItem(key(account, suffix)));
}

function receipts(win, account) {
  const entries = stored(win, account, 'receipts') || [];
  return entries.filter(entry => Date.now() - entry.at < RECEIPT_LIFETIME);
}

export function notificationReceipt(win, account, id) {
  try { return receipts(win, account).some(entry => entry.id === id); }
  catch { return false; }
}

export async function activeRegistration(win) {
  const registration = await win.navigator.serviceWorker.register(WORKER, { scope: SCOPE });
  if (typeof registration?.showNotification !== 'function') throw new Error('Notifications unavailable');
  if (registration.active) return registration;
  const worker = registration.installing || registration.waiting;
  if (!worker) throw new Error('Worker unavailable');
  await new Promise((resolve, reject) => {
    const finish = (success) => {
      worker.removeEventListener('statechange', changed);
      win.clearTimeout(timer);
      if (success) resolve();
      else reject(new Error('Worker unavailable'));
    };
    const changed = () => {
      if (worker.state === 'activated') finish(true);
      else if (worker.state === 'redundant') finish(false);
    };
    const timer = win.setTimeout(() => finish(false), 8000);
    worker.addEventListener('statechange', changed);
    changed();
  });
  return registration;
}

function eligible(snapshot, episode) {
  return snapshot.monitoring && episode.alertEligible === true && !episode.recoveredAt && !episode.reviewedAt
    && !episode.historyOnly && !episode.grouped && !snapshot.mutes.some(mute => mute.rule === episode.rule);
}

export function createBrowserAlerts({ win, account, authorized, fresh, repaint, workerOwnsDelivery }) {
  let baseline;
  let generation = 0;
  let error = '';
  let pending = false;
  let lastPushDisplayedAt = null;

  function reset() {
    generation++;
    baseline = null;
    error = '';
    pending = false;
    lastPushDisplayedAt = null;
  }

  function notePushDisplayed(at = Date.now()) {
    if (Number.isFinite(at)) lastPushDisplayedAt = at;
  }

  function status() {
    const reason = unavailable(win);
    if (reason) return { label: 'Unavailable', help: reason, disabled: true };
    const id = account();
    try {
      const grant = stored(win, id, 'grant');
      if (grant && win.Notification.permission !== 'granted') {
        win.localStorage.removeItem(key(id, 'grant'));
        baseline = null;
      }
      if (win.Notification.permission === 'denied') return { label: 'Blocked', disabled: true,
        help: 'Notifications are blocked. Allow notifications for Gaia in your browser settings to enable them here.' };
      const on = Boolean(grant && win.Notification.permission === 'granted');
      return { label: on ? 'On' : 'Off', on, grant: on ? grant : null, disabled: pending, help: error };
    } catch { return { label: 'Unavailable', disabled: true, help: 'This browser cannot save a notification preference.' }; }
  }

  async function toggle() {
    const id = account(), state = status();
    if (!authorized(id) || state.disabled) return;
    reset();
    const ticket = generation;
    try {
      if (state.on) {
        win.localStorage.removeItem(key(id, 'grant'));
      } else {
        pending = true;
        repaint();
        // Request directly from the button gesture, before any asynchronous registration or network read.
        const permission = await win.Notification.requestPermission();
        const current = () => authorized(id) && ticket === generation && win.Notification.permission === 'granted';
        const verified = async () => current() && (await fresh())?.accountId === id && current();
        if (permission !== 'granted' || !await verified()) return;
        await activeRegistration(win);
        if (!await verified()) return;
        win.localStorage.setItem(key(id, 'grant'), JSON.stringify(win.crypto.randomUUID()));
      }
    } catch { if (ticket === generation) error = 'Gaia could not enable notifications on this browser. Check site permissions and try again.'; }
    finally {
      if (ticket === generation) pending = false;
      repaint();
    }
  }

  async function deliver(id, ticket, grant, epoch, episodeId, observedAt, openedAt) {
    const current = () => {
      const age = Date.now() - observedAt;
      return age >= 0 && age <= MAX_DISPLAY_DELAY && authorized(id) && generation === ticket && status().grant === grant;
    };
    await win.navigator.locks.request(key(id, 'delivery'), async () => {
      if (!current() || notificationReceipt(win, id, episodeId)) return;
      const registration = await activeRegistration(win);
      if (!current()) return;
      const workerOwned = await workerOwnsDelivery?.(openedAt);
      if (!current()) return;
      let activePush = [];
      if (!workerOwned && typeof registration.getNotifications === 'function') {
        try { activePush = await registration.getNotifications({ tag: PUSH_TAG }); }
        catch { /* Fall back to worker messages when notification history is unavailable. */ }
        if (!current()) return;
      }
      const latest = await fresh();
      const episode = latest?.episodes.find(item => item.id === episodeId);
      if (!current() || latest?.accountId !== id || latest.epoch !== epoch || !episode || !eligible(latest, episode)) return;
      // Claim before display. A tab which closes mid-display cannot cause a second tab to replay the same alert.
      const now = Date.now();
      const list = receipts(win, id);
      list.push({ id: episodeId, at: now });
      win.localStorage.setItem(key(id, 'receipts'), JSON.stringify(list));
      // Deduplicate only against a recent, correlated closed-tab Web Push delivery,
      // never an older undismissed push notification from an earlier incident.
      const correlatedPush = ts => Number.isFinite(ts) && now >= ts && now - ts <= MAX_POLL_GAP &&
        ts >= episode.openedAt - MAX_POLL_GAP;
      if (workerOwned || correlatedPush(lastPushDisplayedAt)) return;
      if (Array.isArray(activePush) && activePush.some(item => correlatedPush(item?.data?.displayedAt))) return;
      await registration.showNotification('Gaia · Monitoring incident', { body: 'A monitoring source needs review. Open Gaia for details.',
        tag: `gaia-buzz-${episodeId}`, data: { id: episodeId } });
    });
  }

  function observation() {
    return { generation, grant: status().grant };
  }

  async function observe(snapshot, request = observation()) {
    const id = account();
    if (request.generation !== generation || request.grant !== status().grant) return;
    if (!authorized(id) || !snapshot.monitoring) { baseline = null; return; }
    const { grant } = status();
    if (!grant || !snapshot.epoch || !Number.isFinite(snapshot.checkedAt)) { baseline = null; return; }
    const previous = baseline, now = Date.now(), ticket = generation;
    if (previous?.epoch === snapshot.epoch && previous.grant === grant && snapshot.checkedAt < previous.checkedAt) return;
    baseline = { epoch: snapshot.epoch, grant, now, checkedAt: snapshot.checkedAt, ids: new Set(snapshot.episodes.map(ep => ep.id)) };
    if (!previous || previous.epoch !== snapshot.epoch || previous.grant !== grant || now < previous.now
      || now - previous.now > MAX_POLL_GAP) return;
    try {
      for (const episode of snapshot.episodes) {
        if (episode.openedAt > previous.checkedAt && !previous.ids.has(episode.id) && eligible(snapshot, episode)) {
          await deliver(id, ticket, grant, snapshot.epoch, episode.id, now, episode.openedAt);
        }
      }
    } catch {
      if (ticket === generation) {
        error = 'Gaia could not display a browser alert. Your incidents are available here.';
        repaint();
      }
    }
  }

  return { status, toggle, observation, observe, reset, notePushDisplayed,
    cancelDelivery: () => { generation++; pending = false; },
    changed: event => event.key === null || event.key === key(account(), 'grant') };
}
