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
  if (!restore) return;
  const match = [...element.querySelectorAll('[data-buzz-action]')].find(target =>
    target.dataset.buzzAction === prior.dataset.buzzAction && target.dataset.buzzValue === prior.dataset.buzzValue);
  (match || get(model, prior.id) || get(model, 'buzz-detail-heading') || get(model, 'buzz-heading')).focus();
}

export function renderDelivery(model) {
  if (!model.account) return;
  const state = model.alerts.status();
  text(get(model, 'buzz-delivery-state'), state.label);
  text(get(model, 'buzz-delivery-help'), state.help);
  const toggle = get(model, 'buzz-delivery-toggle');
  toggle.disabled = state.disabled || !model.snapshot;
  text(toggle, state.on ? 'Disable on this browser' : 'Enable on this browser');
}

function settings(model, available) {
  const { snapshot, busy } = model;
  const owner = model.ctx.state.auth?.role === 'owner';
  hidden(model, 'buzz-monitoring-controls', !available || !owner);
  if (!available || !owner) return;
  const toggle = get(model, 'buzz-monitoring-toggle');
  if (!toggle) return;
  toggle.disabled = busy || (!snapshot && !model.error);
  if (!snapshot) {
    text(toggle, 'Pause monitoring');
    text(get(model, 'buzz-monitoring-status'), model.pauseFeedback || model.error || 'Checking monitoring status…');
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
