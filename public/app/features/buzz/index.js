import { experimentalFeatureEnabled, experimentalIdentityEligible, experimentalIdentityKey } from '../../core/experimental-access.js';
import { APP_SHELL_READY_EVENT, isAppShellReady } from '../../core/loading-splash.js';
import { requestBuzz, requestBuzzPush } from './api.js';
import { createBrowserAlerts, notificationReceipt } from './notifications.js';
import { createPushController } from './push.js';
import { condition } from './presentation.js';
import { get, rememberIncidentFocus, renderBuzz, renderDelivery, restoreIncidentFocus } from './render.js';

const bindings = new WeakMap();
const INTERVAL = 15000;
const OPEN_LIFETIME = 60000;

function signedIn(ctx) {
  const { auth } = ctx.state;
  return auth?.enabled === true && auth.authenticated === true && typeof auth.userId === 'string'
    && auth.userId.trim() && experimentalIdentityEligible(ctx);
}

function accountFor(ctx) {
  return experimentalFeatureEnabled(ctx, 'monitoring_incidents') ? ctx.state.auth.userId : null;
}

function queueOpen(model, id, inbox = false) {
  if (!inbox && (typeof id !== 'string' || !id || id.length > 256)) return false;
  model.pendingOpen = { id: inbox ? null : id, at: Date.now(), identity: experimentalIdentityKey(model.ctx) };
  return true;
}

function freshOpen(click) {
  const age = Date.now() - click.at;
  return age >= 0 && age < OPEN_LIFETIME;
}

function validOpen(model, click, snapshot) {
  if (click.identity !== model.identity || !freshOpen(click)) return false;
  return click.id === null || (notificationReceipt(model.win, model.account, click.id)
    && snapshot.episodes.some(ep => ep.id === click.id));
}

function current(model, lifetime) {
  return model.lifetime === lifetime && !lifetime.signal.aborted && !model.blocked && !model.checking
    && model.identity === experimentalIdentityKey(model.ctx) && model.account === accountFor(model.ctx);
}

// Rechecking closes the surface immediately, without cancelling already admitted
// work or throwing away a same-account alert baseline or notification click.
function paint(model) {
  renderBuzz(model.checking ? { ...model, account: null, snapshot: null, feedback: '' } : model);
}

function finishCheck(model) {
  model.finishCheck?.();
  model.finishCheck = null;
  model.checking = null;
}

function unavailable(model, error = {}) {
  model.alerts.reset();
  model.snapshot = null;
  model.error = 'Monitoring status unavailable. Retry to check the installation.';
  if (error.status === 401 || error.status === 403 || error.code === 'BUZZ_DISABLED') {
    model.pendingOpen = null;
    model.navigation = null;
    model.incidentFocus = null;
    model.resetPush({ denied: model.account });
    model.blocked = true;
    model.inbox = false;
    model.win.clearInterval(model.timer);
    cancelConfirmation(model);
  }
}

async function refresh(model) {
  if (model.frozen || !model.account || model.busy || model.reading || !current(model, model.lifetime)) return;
  if (model.starting && model.pendingOpen) {
    if (freshOpen(model.pendingOpen)) return;
    model.pendingOpen = null;
    model.navigation = null;
  }
  const lifetime = model.lifetime;
  const serial = ++model.serial;
  const click = model.pendingOpen;
  const observation = model.alerts.observation();
  model.reading = true;
  try {
    const snapshot = await requestBuzz(model);
    if (!current(model, lifetime) || serial !== model.serial) return;
    model.snapshot = snapshot;
    model.error = '';
    model.pauseFeedback = '';
    renderBuzz(model);
    restoreIncidentFocus(model);
    void model.alerts.observe(snapshot, observation);
    if (click && click === model.pendingOpen) {
      click.verified = true;
      advanceNavigation(model);
    }
  } catch (error) {
    if (current(model, lifetime) && serial === model.serial) {
      unavailable(model, error);
      paint(model);
    }
  } finally { if (serial === model.serial) model.reading = false; }
}

async function mutate(model, path, body, message) {
  const lifetime = model.lifetime;
  const pause = path === 'monitoring' && body.enabled === false;
  if (!current(model, lifetime) || (!model.snapshot && !pause) || model.busy) return;
  model.busy = true;
  const serial = ++model.serial;
  model.reading = false;
  model.alerts.cancelDelivery();
  const observation = model.alerts.observation();
  model.feedback = '';
  model.pauseFeedback = '';
  renderBuzz(model);
  try {
    const snapshot = await requestBuzz(model, '/' + path, body);
    if (!current(model, lifetime) || serial !== model.serial) return;
    if (pause && snapshot.historyUnavailable === true) {
      unavailable(model);
      model.pauseFeedback = 'Pause saved. Incident history is unavailable.';
      model.feedback = model.pauseFeedback;
      return;
    }
    model.snapshot = snapshot;
    model.error = '';
    model.feedback = message;
    if (path === 'mute') model.rule = snapshot.episodes.find(ep => ep.id === body.id)?.rule;
  } catch (error) {
    if (!current(model, lifetime) || serial !== model.serial) return;
    unavailable(model, error);
    model.feedback = error.status === 409 ? 'This incident changed. Review the latest evidence before acting.'
      : 'Gaia could not confirm that change. Check the latest monitoring status.';
    if (pause) {
      model.pauseFeedback = 'Gaia could not confirm the pause. Retry Pause monitoring.';
      model.feedback = model.pauseFeedback;
    }
  } finally {
    if (model.lifetime === lifetime && !lifetime.signal.aborted) {
      model.busy = false;
      paint(model);
      if (model.snapshot && !model.frozen && serial === model.serial && !model.pendingOpen) void model.alerts.observe(model.snapshot, observation);
      else void refresh(model);
    }
  }
}

function cancelConfirmation(model) {
  model.confirming?.abort();
  model.confirming = null;
}

async function mute(model, episode) {
  if (model.confirming || episode.retiredAt) return;
  const lifetime = model.lifetime;
  const review = model.confirming = new AbortController();
  let accepted;
  try {
    accepted = await model.ctx.deps.showConfirmDialog({ title: 'Mute this recurring incident?', signal: review.signal,
      message: `${condition(episode.kind)} · ${episode.source}. This removes matching incidents from everyone’s attention queue and browser alerts on this Gaia installation until an Owner unmutes this condition. Gaia will keep recording the incident history.`,
      confirmLabel: 'Mute for everyone', cancelLabel: 'Cancel' });
  } catch { accepted = false; }
  finally { if (model.confirming === review) model.confirming = null; }
  if (accepted && !review.signal.aborted && current(model, lifetime) && model.ctx.state.auth.role === 'owner'
    && model.snapshot?.episodes.some(ep => ep.id === episode.id && ep.rule === episode.rule && !ep.retiredAt)) {
    await mutate(model, 'mute', { id: episode.id }, 'Condition muted for everyone. Its history remains available.');
  }
}

// All clicks in the same visit share an outstanding discard confirmation.
// Its result can arrive before the newest click's read or a foreground check.
async function prepareNavigation(model, navigation) {
  let result;
  try { result = await model.openReports({ prepareOnly: true }); }
  catch { result = false; }
  if (model.navigation !== navigation) return;
  if (!result || !model.pendingOpen) {
    model.navigation = null;
    model.pendingOpen = null;
    return;
  }
  navigation.commit = typeof result === 'function' ? result : () => true;
  advanceNavigation(model);
}

function advanceNavigation(model) {
  const click = model.pendingOpen;
  const lifetime = model.lifetime;
  if (!click || !model.snapshot || !click.verified || model.frozen || model.busy || !current(model, lifetime)) return;
  const reports = get(model, 'tab-reports');
  if (!validOpen(model, click, model.snapshot)) {
    model.pendingOpen = null;
    if (model.navigation?.commit) model.navigation = null;
    return;
  }
  if (!model.navigation && !reports.classList.contains('active')) {
    model.navigation = {};
    void prepareNavigation(model, model.navigation);
    return;
  }
  if (model.navigation) {
    const { commit } = model.navigation;
    if (!commit) return;
    model.navigation = null;
    if (!commit()) { model.pendingOpen = null; return; }
  }
  if (click !== model.pendingOpen || !current(model, lifetime) || model.frozen || !reports.classList.contains('active')
    || !model.snapshot || !validOpen(model, click, model.snapshot)) return;
  showInbox(model, click.id);
}

async function openInbox(model) {
  const lifetime = model.lifetime;
  if (!current(model, lifetime)) return;
  const opened = get(model, 'tab-reports').classList.contains('active') || await model.openReports();
  if (opened && current(model, lifetime) && !model.frozen) showInbox(model);
}

function showInbox(model, id) {
  model.navigation = null;
  model.pendingOpen = null;
  model.inbox = true;
  model.feedback = '';
  model.showDetail = Boolean(id);
  if (id) { model.selected = id; model.rule = null; }
  renderBuzz(model);
  (get(model, id ? 'buzz-detail-heading' : 'buzz-heading') || get(model, 'buzz-heading')).focus();
}

function listFocus(model) {
  const prior = [...get(model, 'buzz-list').querySelectorAll('[data-buzz-value]')].find(button =>
    button.dataset.buzzValue === (model.rule || model.selected) && !button.closest('details:not([open])'));
  (prior || get(model, 'buzz-heading')).focus();
}

function refreshAfterAction(model) {
  // A poll started before a grant change or click cannot authorize that action.
  // An active mutation drains pending navigation when it finishes; resume handles freeze.
  if (model.busy) return;
  model.serial++;
  model.reading = false;
  return refresh(model);
}

// Fleet Review can finish during an account check. Only the account check can
// admit or dismiss a queued notification; it already refreshes on success.
export function refreshBuzzAfterReview(ctx) {
  const model = bindings.get(ctx);
  if (model?.account && current(model, model.lifetime)) return refreshAfterAction(model);
}

async function confirmBrowserRemoval(model, button) {
  if (model.confirming || !model.displayedPushRevision) return;
  model.beginPushChange('all');
  const lifetime = model.lifetime;
  const review = model.confirming = new AbortController();
  try {
    const answer = model.ctx.deps.showConfirmDialog({
      title: 'Remove all my browsers?', variant: 'danger', signal: review.signal, scrollable: true, actionReview: true, reviewLabel: 'Browser removal',
      message: 'Closed-tab Web Push will stop on every browser linked to your account, including this one. Turn it back on separately on each browser. Incident history and open-tab alerts stay unchanged.',
      confirmLabel: 'Remove all my browsers', cancelLabel: 'Cancel'
    });
    button.disabled = true;
    if (await answer && !review.signal.aborted && current(model, lifetime)) await model.push.clearAll();
  } catch {
    // An unavailable confirmation cannot authorize a removal.
  } finally {
    if (model.confirming === review) {
      model.confirming = null;
      renderDelivery(model);
      if (model.doc.activeElement === model.doc.body || model.doc.activeElement?.closest('#system-dialog-modal[hidden]')) {
        const prefix = button.id.replace(/-clear$/, '');
        const description = get(model, `${prefix}-desc`);
        // The switch can remain disabled after the removal button disappears.
        // The description stays visible even when the cleanup message clears.
        const target = [button, get(model, `${prefix}-toggle`), description].find(el =>
          el && !el.disabled && !el.closest('[hidden], details:not([open])'));
        if (target && target === description) target.tabIndex = -1;
        target?.focus();
      }
    }
  }
}

function handle(model, button) {
  const action = button.dataset.buzzAction;
  const value = button.dataset.buzzValue;
  if (!model.account || !current(model, model.lifetime)) return;
  if (action === 'open' || button.id === 'buzz-open-inbox') return openInbox(model);
  if (action === 'close') {
    model.pendingOpen = null;
    model.inbox = false; model.showDetail = false;
    renderBuzz(model);
    get(model, 'buzz-reports').querySelector('button').focus();
    return;
  }
  if (action === 'retry') return refresh(model);
  if (action === 'push-clear') return confirmBrowserRemoval(model, button);
  const snapshot = model.snapshot;
  if (button.id === 'buzz-monitoring-toggle' && model.ctx.state.auth.role === 'owner' && (snapshot || model.error)) {
    const enable = snapshot?.monitoring === false;
    return mutate(model, 'monitoring', { enabled: enable }, enable ? 'Incident monitoring started.' : 'Incident monitoring paused.');
  }
  if (!snapshot) return;
  if (action === 'delivery') return model.alerts.toggle().then(() => refreshAfterAction(model));
  if (action === 'push') {
    model.beginPushChange('browser');
    return model.push?.toggle();
  }
  if (action === 'list') {
    model.showDetail = false;
    renderBuzz(model);
    listFocus(model);
    return;
  }
  const episode = snapshot.episodes.find(item => item.id === value);
  const rule = snapshot.mutes.find(item => item.rule === value);
  if ((action === 'episode' && episode) || (action === 'rule' && rule)) {
    model.rule = rule?.rule;
    model.selected = episode?.id;
    model.showDetail = true;
    renderBuzz(model);
    get(model, 'buzz-detail-heading').focus();
    return;
  }
  if (model.busy) return;
  if (action === 'review' && episode && !episode.reviewedAt) {
    return mutate(model, 'review', { id: episode.id, revision: Number(button.dataset.revision) }, 'Incident marked reviewed for everyone.');
  }
  if (model.ctx.state.auth.role !== 'owner') return;
  if (action === 'mute' && episode) return mute(model, episode);
  if (action === 'unmute' && rule) return mutate(model, 'unmute', { rule: rule.rule }, 'Condition unmuted for everyone.');
}

export function syncBuzz(ctx, { checking = false } = {}) {
  const model = bindings.get(ctx);
  if (!model) return;
  const identity = experimentalIdentityKey(ctx);
  const next = accountFor(ctx);
  const decision = ctx.state.experimentalFeatures;
  const same = identity === model.identity && !decision?.scopeChanged;
  if (same && model.account && !model.blocked) {
    if (!next && checking) {
      if (!model.checking) {
        // Abort the old request. Receipt verification can wait for the new
        // account decision under the same browser lock.
        model.admission = model.checking = new Promise(resolve => { model.finishCheck = resolve; });
        model.push.invalidateStatus();
        model.cancelPushRequests();
        rememberIncidentFocus(model);
        cancelConfirmation(model);
        model.snapshot = null;
        model.serial++;
        model.reading = false;
        paint(model);
      }
      return;
    }
    if (next === model.account) {
      if (!model.checking) return;
      finishCheck(model);
      void model.push.sync();
      return refresh(model);
    }
  }
  const disabled = decision?.authorityVerified && !decision.request && !decision.errors?.keeper_ai
    && !decision.errors?.monitoring_incidents && decision.features?.monitoring_incidents !== true;
  const denied = disabled && decision.identity === identity && signedIn(ctx) && !decision.suspended ? ctx.state.auth.userId : null;
  if (!model.account && !next) {
    if (!same || disabled) model.resetPush({ denied });
    // Binding can land before or inside the initial GET. Once settled,
    // an omitted optional flag is a denial too.
    const reading = !decision || checking || (decision.request && !decision.request.feature);
    model.awaitingAdmission = reading && signedIn(ctx) && (!decision || (!decision.suspended && decision.identity === identity));
    if (!model.awaitingAdmission || (model.identity && !same)) model.pendingOpen = null;
    model.identity = identity;
    if (model.account === undefined) renderBuzz(model);
    model.account = null;
    return;
  }
  if (model.account) model.pendingOpen = null;
  model.navigation = null;
  model.incidentFocus = null;
  model.awaitingAdmission = false;
  model.lifetime?.abort();
  finishCheck(model);
  cancelConfirmation(model);
  model.alerts.reset();
  model.resetPush({ revoked: !same || Boolean(disabled), denied });
  model.win.clearInterval(model.timer);
  model.inbox = false; model.showDetail = false; model.selected = null; model.rule = null;
  model.identity = identity;
  model.account = next;
  Object.assign(model, { snapshot: null, error: '', feedback: '', pauseFeedback: '', busy: false, reading: false, blocked: false });
  model.serial++;
  renderBuzz(model);
  if (!next) return;
  model.lifetime = new AbortController();
  model.timer = model.win.setInterval(() => {
    void refresh(model);
    void model.push.sync();
  }, INTERVAL);
  void model.push.sync();
  return refresh(model);
}

export function bindBuzz(ctx, { openReports }, { signal } = {}) {
  const { document: doc, window: win } = ctx.deps;
  if (signal?.aborted || bindings.has(ctx) || !doc?.getElementById('buzz-inbox')) return;
  const model = { ctx, doc, win, openReports, markup: new Map(), serial: 0 };
  bindings.set(ctx, model);
  // Incident mutations block new gestures, but cannot invalidate an already
  // accepted account-scoped subscription change. Alert display still waits.
  const authorized = id => Boolean(id && id === model.account && current(model, model.lifetime) && !model.frozen);
  model.alerts = createBrowserAlerts({ win, account: () => model.account, repaint: () => renderDelivery(model),
    authorized: id => authorized(id) && !model.busy,
    admission: () => model.admission,
    workerOwnsDelivery: (openedAt, poll) => model.push.workerOwnsDelivery(openedAt, poll),
    fresh: () => requestBuzz(model) });
  // A queued inbox click can survive a same-account check. Push requests must
  // still abort immediately so the existing controller can roll back a new endpoint.
  const pushRequests = {
    ctx, win, choices: {}, lifetime: new AbortController(), get account() { return model.account; },
    canWrite: (id, path) => authorized(id) && (path !== '/subscribe' || win.Notification?.permission === 'granted')
  };
  // A separate removal confirmation can open while enrollment is cleaning
  // up. Its observation must not replace the enrollment's original one.
  model.beginPushChange = scope => { pushRequests.choices[scope] = { revision: model.displayedPushRevision }; };
  model.cancelPushRequests = () => {
    pushRequests.lifetime.abort();
    pushRequests.lifetime = new AbortController();
  };
  model.resetPush = options => {
    model.cancelPushRequests();
    pushRequests.choices = {};
    pushRequests.revision = undefined;
    model.displayedPushRevision = undefined;
    model.push.reset(options);
  };
  model.push = createPushController({
    win,
    account: () => model.account,
    authorized,
    admission: () => model.admission,
    requestPush: (path, options) => requestBuzzPush(pushRequests, path, options),
    repaint: () => renderDelivery(model)
  });
  const events = signal ? { signal } : undefined;
  const clearFocus = () => { model.incidentFocus = null; };
  doc.addEventListener('focusin', clearFocus, events);
  doc.addEventListener('pointerdown', clearFocus, events);
  doc.addEventListener('input', event => {
    if (model.navigation && event.target.closest?.('#tab-settings')) {
      model.navigation = null;
      model.pendingOpen = null;
    }
  }, events);
  doc.addEventListener('click', event => {
    const button = event.target.closest?.('button[data-buzz-action], #buzz-open-inbox, #buzz-monitoring-toggle');
    if (button && !button.disabled) void handle(model, button);
  }, events);
  doc.addEventListener('change', event => {
    const toggle = event.target.closest?.('input[type="checkbox"][data-buzz-action]');
    if (toggle && !toggle.disabled) void handle(model, toggle);
  }, events);
  win.addEventListener('storage', event => {
    if (model.account && model.alerts.changed(event)) {
      model.alerts.reset();
      renderDelivery(model);
      void refreshAfterAction(model);
    }
  }, events);
  const suspend = () => {
    model.frozen = true;
    model.resetPush();
    cancelConfirmation(model);
    model.serial++;
    model.reading = false;
    model.alerts.reset();
    renderDelivery(model);
  };
  const resume = () => {
    if (!model.frozen) return;
    model.frozen = false;
    renderDelivery(model);
    void refresh(model);
    void model.push.sync();
  };
  win.addEventListener('pagehide', suspend, events);
  win.addEventListener('pageshow', resume, events);
  doc.addEventListener('freeze', suspend, events);
  doc.addEventListener('resume', resume, events);
  const requested = new URLSearchParams(win.location.hash.slice(1));
  if (requested.has('buzz')) {
    queueOpen(model, requested.get('buzz'));
    win.history.replaceState(win.history.state, '', win.location.pathname + win.location.search);
  } else if (requested.has('buzz-inbox')) {
    queueOpen(model, null, true);
    win.history.replaceState(win.history.state, '', win.location.pathname + win.location.search);
  }
  win.navigator.serviceWorker?.addEventListener('message', event => {
    if (event.origin !== win.location.origin) return;
    const type = event.data?.type;
    if (type === 'gaia-buzz-push' || type === 'gaia-buzz-push-displayed') {
      void refresh(model);
      return;
    }
    if (type !== 'gaia-buzz-open' || model.blocked || model.identity !== experimentalIdentityKey(ctx)
      || ctx.state.experimentalFeatures?.scopeChanged || ctx.state.experimentalFeatures?.suspended) return;
    if (!model.awaitingAdmission && !model.checking && (!model.account || !current(model, model.lifetime))) return;
    const inbox = event.data.source === 'push' && event.data.id === undefined;
    if (queueOpen(model, event.data.id, inbox)) void refreshAfterAction(model);
  }, events);
  // Only the shell event proves initial routing is complete. The splash can
  // reveal the page on timeout, or keep it hidden briefly after real startup.
  if (get(model, 'app-loading-splash') && !isAppShellReady()) {
    model.starting = true;
    const reveal = () => {
      if (win.getComputedStyle(get(model, 'tab-reports')).visibility === 'hidden') return;
      model.reveal?.disconnect();
      model.starting = false;
      if (model.pendingOpen) void refresh(model);
    };
    win.addEventListener(APP_SHELL_READY_EVENT, () => {
      model.reveal = new win.MutationObserver(reveal);
      model.reveal.observe(doc.body, { attributes: true, attributeFilter: ['class'] });
      reveal();
    }, { signal, once: true });
  }
  const observer = new win.MutationObserver(() => {
    if (model.inbox && !get(model, 'tab-reports').classList.contains('active')) {
      model.inbox = false; model.showDetail = false;
      paint(model);
    }
  });
  observer.observe(get(model, 'tab-reports'), { attributes: true, attributeFilter: ['class'] });
  signal?.addEventListener('abort', () => {
    model.lifetime?.abort();
    model.navigation = null;
    finishCheck(model);
    cancelConfirmation(model);
    model.alerts.reset();
    model.resetPush({ revoked: false });
    model.account = null;
    model.snapshot = null;
    model.feedback = '';
    win.clearInterval(model.timer);
    model.reveal?.disconnect();
    observer.disconnect();
    bindings.delete(ctx);
    renderBuzz(model);
  }, { once: true });
  return syncBuzz(ctx);
}
