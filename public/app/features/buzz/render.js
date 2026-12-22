import { coverageReasonText, coverageText, groupEpisodes, overviewTitle, queueContext, queueMarkup, settledMarkup, rulesMarkup, detailMarkup } from './presentation.js';

export const get = (model, id) => model.doc.getElementById(id);

function text(element, value) {
  if (element && element.textContent !== value) element.textContent = value;
}

function hidden(model, id, hide) {
  const element = get(model, id);
  if (element) element.hidden = hide;
}

function html(model, id, markup) {
  const element = get(model, id);
  if (model.markup.get(id) === markup) return;
  const prior = model.doc.activeElement;
  const restore = element.contains(prior);
  element.innerHTML = markup;
  model.markup.set(id, markup);
  if (!restore || !model.account) return;
  const match = [...element.querySelectorAll('[data-buzz-action]')].find(target =>
    target.dataset.buzzAction === prior.dataset.buzzAction && target.dataset.buzzValue === prior.dataset.buzzValue);
  (match || get(model, prior.id) || get(model, 'buzz-detail-heading') || get(model, 'buzz-heading')).focus();
}

export function rememberIncidentFocus(model) {
  const button = model.doc.activeElement;
  const group = button?.closest?.('#buzz-groups, #buzz-settled, #buzz-rules, #buzz-detail');
  if (!model.inbox || !group || !button.dataset.buzzAction) return;
  model.incidentFocus = { group: group.id, action: button.dataset.buzzAction, value: button.dataset.buzzValue };
}

export function restoreIncidentFocus(model) {
  const prior = model.incidentFocus;
  model.incidentFocus = null;
  if (!prior || !model.inbox || model.doc.activeElement !== model.doc.body
    || !get(model, 'tab-reports').classList.contains('active')) return;
  const buttons = get(model, prior.group).querySelectorAll('[data-buzz-action]');
  [...buttons].find(button => button.dataset.buzzAction === prior.action && button.dataset.buzzValue === prior.value
    && !button.disabled && !button.closest('[hidden], details:not([open])'))?.focus();
}

function applyDeliveryControls(model, prefix, state, enabled, summaryState = false) {
  const stateEl = get(model, `${prefix}-state`);
  if (stateEl) {
    const display = summaryState ? state.label : (state.meta || '');
    text(stateEl, display);
    if (!summaryState) stateEl.hidden = !display;
    stateEl.dataset.state = state.on ? 'on' : state.label === 'Blocked' ? 'blocked' : state.unknown ? 'unavailable' : 'off';
  }
  text(get(model, `${prefix}-help`), state.help);
  const toggle = get(model, `${prefix}-toggle`);
  if (toggle) {
    const isSwitch = toggle.tagName === 'INPUT' && toggle.type === 'checkbox';
    toggle.disabled = state.disabled || !enabled || model.busy || model.frozen;
    if (isSwitch) {
      toggle.checked = Boolean(state.on);
      toggle.setAttribute('aria-disabled', String(toggle.disabled));
      const caption = toggle.parentElement.querySelector('.switch-state');
      if (caption) caption.hidden = Boolean(state.unknown);
    } else {
      text(toggle, state.buttonLabel || (state.on ? 'Disable on this browser' : 'Enable on this browser'));
    }
  }
  const clear = get(model, `${prefix}-clear`);
  if (clear) {
    // Revocation is account-scoped. Keep it available when the incident ledger
    // is offline, including when the local switch is the only way to opt out.
    clear.hidden = !(state.showClear || (!enabled && state.on));
    clear.disabled = state.clearDisabled || model.blocked || model.busy || model.frozen;
  }
}

export function renderDelivery(model) {
  if (!model.account) return;
  const ready = Boolean(model.snapshot);
  const alertState = model.alerts.status();
  applyDeliveryControls(model, 'buzz-delivery', alertState, ready, true);
  applyDeliveryControls(model, 'buzz-settings-delivery', alertState, ready);
  if (model.push) {
    const pushState = model.push.status(model.snapshot?.monitoring);
    const revision = model.push.revision();
    if (!revision) {
      pushState.disabled = true;
      pushState.clearDisabled = true;
    }
    applyDeliveryControls(model, 'buzz-push', pushState, ready);
    applyDeliveryControls(model, 'buzz-settings-push', pushState, ready);
    model.displayedPushRevision = revision;
  }
}

function settings(model, available) {
  const { snapshot, busy } = model;
  const owner = model.ctx.state.auth?.role === 'owner';
  hidden(model, 'buzz-monitoring-controls', !available || !owner);
  hidden(model, 'buzz-personal-controls', !available || owner);
  if (!available) return;
  const host = get(model, owner ? 'buzz-monitoring-controls' : 'buzz-personal-controls');
  const delivery = get(model, 'buzz-settings-delivery');
  if (host && delivery && delivery.parentElement !== host) host.append(delivery);
  if (!owner) {
    renderDelivery(model);
    return;
  }
  const toggle = get(model, 'buzz-monitoring-toggle');
  if (!toggle) return;
  toggle.disabled = busy || (!snapshot && !model.error);
  if (!snapshot) {
    text(toggle, 'Pause monitoring');
    text(get(model, 'buzz-monitoring-status'), model.pauseFeedback || model.error || 'Checking monitoring status…');
    renderDelivery(model);
    return;
  }
  text(toggle, snapshot.monitoring ? 'Pause monitoring' : snapshot.everStarted ? 'Resume monitoring' : 'Start monitoring');
  const reason = coverageReasonText(snapshot);
  const explanation = snapshot.monitoring ? snapshot.coverage === 'unknown'
    ? 'Monitoring is enabled, but status is currently unavailable.' + (reason ? ' ' + reason + '.' : '')
    : snapshot.coverage === 'partial'
      ? 'Monitoring is enabled, but coverage is currently partial.' + (reason ? ' ' + reason + '.' : '')
    : 'Gaia checks configured sensor and camera sources, including while the dashboard is closed.'
    : snapshot.everStarted ? 'Monitoring is paused. Resume to check monitoring sources again.'
      : 'Start checks to record monitoring incidents across all enclosures. An Owner can pause monitoring at any time.';
  text(get(model, 'buzz-monitoring-status'), explanation);
}

function renderOverview(model, { admitted, snapshot, groups, first, names }) {
  const overview = get(model, 'buzz-overview');
  const icon = get(model, 'buzz-overview-icon');
  const visible = Boolean(admitted && snapshot && first);
  if (!visible) {
    if (overview && !overview.hidden && overview.contains(model.doc.activeElement)) {
      get(model, 'tab-overview-heading')?.focus();
    }
    if (overview) {
      overview.hidden = true;
      delete overview.dataset.tone;
    }
    text(get(model, 'buzz-overview-title'), '');
    text(get(model, 'buzz-overview-context'), '');
    return;
  }
  const active = !first.recoveredAt;
  if (overview) {
    overview.hidden = false;
    overview.dataset.tone = active ? 'active' : 'recovered';
  }
  if (icon) icon.className = active ? 'icon ph ph-warning' : 'icon ph ph-check-circle';
  text(get(model, 'buzz-overview-title'), overviewTitle(snapshot, groups));
  const baseContext = queueContext(first, names);
  const context = !active && groups.reviewed.length > 0
    ? `${baseContext ? `${baseContext} · ` : ''}${groups.reviewed.length} reviewed still active`
    : baseContext;
  text(get(model, 'buzz-overview-context'), context);
}

export function renderBuzz(model) {
  const { account, snapshot, doc } = model;
  const admitted = Boolean(account && !model.blocked);
  const open = admitted && model.inbox;
  hidden(model, 'buzz-reports', !admitted);
  hidden(model, 'buzz-inbox', !open);
  get(model, 'tab-reports').classList.toggle('buzz-inbox-open', open);
  settings(model, admitted);
  text(get(model, 'buzz-feedback'), model.feedback);
  hidden(model, 'buzz-retry', !model.error || !admitted);
  hidden(model, 'buzz-layout', !snapshot);
  const stateText = model.error || 'Checking monitoring status…';
  if (!snapshot) {
    renderOverview(model, { admitted, snapshot: null });
    text(get(model, 'buzz-coverage'), admitted ? stateText : '');
    for (const id of ['buzz-groups', 'buzz-settled', 'buzz-detail', 'buzz-rules']) html(model, id, '');
    return;
  }
  const groups = groupEpisodes(snapshot);
  const first = groups.needs[0] || groups.recovered[0] || groups.reviewed[0];
  if (!snapshot.episodes.some(ep => ep.id === model.selected)) model.selected = first?.id;
  if (!snapshot.mutes.some(mute => mute.rule === model.rule)) model.rule = null;
  const names = new Map((model.ctx.state.terrariumsRegistry || []).map(item => [item.id, item.name]));
  const view = { snapshot, groups, selected: model.selected, rule: model.rule, names, owner: model.ctx.state.auth.role === 'owner' };
  renderOverview(model, { admitted, snapshot, groups, first, names });
  text(get(model, 'buzz-coverage'), coverageText(snapshot, names));
  text(get(model, 'buzz-history-count'), '· ' + groups.history.length);
  text(get(model, 'buzz-mute-count'), '· ' + snapshot.mutes.length);
  html(model, 'buzz-groups', queueMarkup(view));
  html(model, 'buzz-settled', settledMarkup(view));
  html(model, 'buzz-rules', rulesMarkup(view));
  html(model, 'buzz-detail', detailMarkup(view));
  get(model, 'buzz-layout').classList.toggle('buzz-show-detail', model.showDetail);
  for (const button of doc.querySelectorAll('#buzz-detail [data-buzz-action]')) {
    if (['review', 'mute', 'unmute'].includes(button.dataset.buzzAction)) button.disabled = model.busy;
  }
  renderDelivery(model);
}
