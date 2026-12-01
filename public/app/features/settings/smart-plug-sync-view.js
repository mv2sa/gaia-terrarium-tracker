import { scheduleEntryForForm } from '../../domain/schedule-time.js';

export const SUPPORTED_MODEL = 'S4PL-00116US';
const LAST_SCHEDULE = 'The plug may still run its last synced schedule.';
const TIMING_CHANGED = 'The saved timing changed. Reload this page to review it and confirm again.';
export const STOP_NOW = 'Unplug the test load if you need it to stop now.';
const STATES = {
  pending: ['Pending', `Waiting for schedule verification. ${LAST_SCHEDULE}`],
  synced: ['Synced', 'Schedule verified on the plug. This is not a power reading.'],
  attention: ['Needs attention', `Gaia couldn’t verify the schedule. ${LAST_SCHEDULE}`],
  stop_pending: ['Stop pending', `${LAST_SCHEDULE} ${STOP_NOW}`],
  stopping: ['Requesting stop', `${LAST_SCHEDULE} ${STOP_NOW}`],
  checking: ['Pending', `Checking the saved schedule. ${LAST_SCHEDULE}`],
  stale: ['Status unverified', `${LAST_SCHEDULE} ${STOP_NOW}`]
};

const CLOCK = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const FAN_FIELDS = {
  label: '.input-label', start_time: '.input-start', end_time: '.input-end', desc: '.input-desc', max_intensity_pct: '.input-max-intensity'
};

function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

function fanRows(model) {
  const { ctx, scope, el } = model;
  const saved = ctx.state.baselineFormTerrarium === scope?.terrarium
    ? ctx.state.currentBaseline?.schedules?.ventilation?.timer : null;
  const draftRows = new Map();
  el.table?.querySelectorAll('tr[data-fan-timing-id]').forEach(row => draftRows.set(row.dataset.fanTimingId, row));
  const timings = (Array.isArray(saved) ? saved : []).filter(row => typeof row?.id === 'string' && row.id);
  const counts = new Map();
  timings.forEach(row => counts.set(row.id, (counts.get(row.id) || 0) + 1));
  return timings.map((row, index) => {
    const form = scheduleEntryForForm(row);
    const draft = draftRows.get(row.id);
    const { start_time: start, end_time: end } = row;
    const complete = counts.get(row.id) === 1 && row.timing_mode !== 'duration'
      && typeof start === 'string' && typeof end === 'string' && CLOCK.test(start) && CLOCK.test(end) && start !== end;
    const action = String(row.action || '').trim();
    const intensity = Number(row.max_intensity_pct === undefined ? form.max_intensity_pct : row.max_intensity_pct);
    const armable = complete && (!row.timing_mode || row.timing_mode === 'wall_clock_end')
      && (!action || action === 'run') && intensity > 0 && intensity <= 100;
    const clean = Boolean(draft) && Object.entries(FAN_FIELDS).every(([key, selector]) =>
      String(form[key]).trim() === draft.querySelector(selector)?.value.trim());
    const label = row.label || row.desc || `Fan timing ${index + 1}`;
    return { id: row.id, label, complete, clean, armable, start, end, hours: complete ? `${start}–${end} daily` : '' };
  });
}

export function eligibleFanTiming(model, id) {
  if (model.ctx.deps?.hasPendingSettingsWrite?.(model.scope?.terrarium)) return null;
  const timing = fanRows(model).find(row => row.id === id);
  return timing?.armable && timing.clean ? timing : null;
}

function statusKey(model, binding) {
  if (model.request?.kind === 'stop') return 'stopping';
  if (binding.status === 'stop_pending') return binding.status;
  if (model.stale) return 'stale';
  if (model.scheduleChecking) return 'checking';
  return binding.status;
}

function renderBinding(element, model, binding, name, suffix = '') {
  const key = statusKey(model, binding);
  const [label, detail] = STATES[key];
  element.dataset.state = key;
  setText(element.querySelector('[data-plug-status-label]'), label);
  setText(element.querySelector('[data-plug-status-detail]'), `${name}${suffix} · ${detail}`);
}

function plugName(snapshot, id) {
  return snapshot?.plugs.find(plug => plug.id === id)?.name || 'Registered plug';
}

export function localPlugBinding(model) {
  const binding = model.snapshot?.binding;
  return binding?.terrariumId === model.scope?.terrarium ? binding : null;
}

function setupStatus(model) {
  if (model.error) return model.error;
  if (!model.snapshot) return 'Checking plug setup…';
  if (!model.snapshot.available) return 'Server setup required. Configure the approved local plug targets on the Gaia server, then refresh status.';
  return 'Server ready for bench setup.';
}

function paintSetup(model) {
  const { el, snapshot, error, busy, stale } = model;
  setText(el.setupStatus, setupStatus(model));
  el.setupStatus.dataset.state = error || !snapshot?.available ? 'notice' : 'ready';
  el.setupRetry.hidden = !snapshot && !error;
  el.setupRetry.setAttribute('aria-disabled', String(Boolean(model.request) || busy));
  el.inventory.hidden = !snapshot;
  el.register.hidden = snapshot?.available !== true;
  el.registerFields.disabled = busy || stale;
  el.registerButton.setAttribute('aria-disabled', String(busy || stale));
  setText(el.registerStatus, model.registerStatus);
  el.registerStatus.dataset.state = model.registerError ? 'notice' : 'ready';
  const plugs = snapshot?.plugs || [];
  const binding = snapshot?.binding;
  const inventoryKey = JSON.stringify([plugs, binding?.plugId, stale]);
  if (model.inventoryKey !== inventoryKey) {
    model.inventoryKey = inventoryKey;
    el.empty.hidden = plugs.length > 0;
    el.list.hidden = plugs.length === 0;
    el.list.replaceChildren(...plugs.map(({ id, name, model: deviceModel }) => {
      const item = el.list.ownerDocument.createElement('li');
      const title = Object.assign(item.ownerDocument.createElement('strong'), { textContent: name });
      const state = id === binding?.plugId ? 'Reserved' : stale ? 'Status unverified' : 'Available';
      const detail = Object.assign(item.ownerDocument.createElement('span'), { textContent: `${deviceModel} · ${state}` });
      item.append(title, detail);
      return item;
    }));
  }
  const local = localPlugBinding(model);
  el.assignment.hidden = !binding;
  const stopFocused = el.setupStop === el.setupStop.ownerDocument.activeElement;
  el.setupStop.hidden = !local || local.status === 'stop_pending';
  el.setupStop.setAttribute('aria-disabled', String(busy));
  if (binding) {
    renderBinding(el.assignmentStatus, model, binding, plugName(snapshot, binding.plugId), local ? '' : ' · Linked in another enclosure');
  } else {
    setText(el.assignmentStatus.querySelector('[data-plug-status-label]'), '');
    setText(el.assignmentStatus.querySelector('[data-plug-status-detail]'), '');
  }
  if (stopFocused && el.setupStop.hidden) (binding ? el.assignmentStatus : el.setupRetry).focus({ preventScroll: true });
}

function fanStatus(model, timings, local, timingChanged) {
  if (model.request?.kind === 'arm') return 'Requesting a link to the saved fan timing…';
  if (timingChanged) return TIMING_CHANGED;
  if (model.error) return model.error;
  if (!model.snapshot) return 'Checking plug status…';
  if (model.snapshot.binding && !local) return 'The bench plug is reserved by a schedule in another enclosure.';
  if (!model.snapshot.available && !local) return 'Server setup required in Setup & Hardware → Smart Plug Sync.';
  if (!model.snapshot.plugs.length && !local) return 'Register a bench plug in Setup & Hardware → Smart Plug Sync first.';
  if (!model.snapshot.timezone && !local) return 'A verified Gaia time zone is needed to link a plug.';
  if (!model.snapshot.binding && model.armNotice) return model.armNotice;
  if (!timings.length) return 'Save a fan timing with distinct daily start and end times before linking a plug.';
  return '';
}

function createFanCard(model, id) {
  const card = model.el.fanRows.ownerDocument.createElement('div');
  const key = `smart-plug-timing-${++model.cardIndex}`;
  card.className = 'smart-plug-timing';
  card.dataset.plugTiming = id;
  card.innerHTML = `
    <div class="smart-plug-timing-title"><strong data-plug-timing-name></strong><span data-plug-hours></span></div>
    <div class="smart-plug-timing-controls">
      <label class="form-check experimental-features-switch"><input type="checkbox" role="switch" class="switch-input" data-plug-toggle data-draft-policy="ignore" aria-describedby="${key}-help ${key}-status" data-dirty-ignore="true"><span>Smart Plug Sync</span><span class="switch-state" aria-hidden="true"></span></label>
      <div class="form-field-sm" data-plug-picker><label for="${key}" class="form-label">Registered plug</label><select id="${key}" class="custom-select" data-plug-choice data-dirty-ignore="true" data-draft-policy="ignore"></select></div>
    </div>
    <p id="${key}-help" class="section-desc" data-plug-help></p>
    <p class="smart-plug-status" data-plug-status id="${key}-status" role="status" hidden><strong data-plug-status-label></strong><span data-plug-status-detail></span></p>`;
  return card;
}

function paintChoices(model, card, plugs) {
  const select = card.querySelector('[data-plug-choice]');
  const key = JSON.stringify(plugs);
  if (model.choiceKeys.get(select) !== key) {
    const previous = select.value;
    const option = (value, label) => Object.assign(select.ownerDocument.createElement('option'), { value, textContent: label });
    select.replaceChildren(option('', 'Choose a plug'), ...plugs.map(plug => option(plug.id, plug.name)));
    select.value = plugs.some(plug => plug.id === previous) ? previous : '';
    // Keep options bookkeeping off the DOM; nothing from the server needs to be a data attribute.
    model.choiceKeys.set(select, key);
  }
  return select;
}

function fanHelp(model, timing, linked, plugs) {
  if (linked?.status === 'stop_pending') return '';
  if (linked) return timing.clean ? '' : 'Unsaved timing changes do not change the plug’s schedule.';
  if (model.ctx.deps?.hasPendingSettingsWrite?.(model.scope?.terrarium)) return 'Wait for the timing save to finish.';
  if (!timing.clean) return 'Save this timing before turning on sync.';
  if (model.snapshot?.binding) return 'Only one schedule can use Smart Plug Sync at a time.';
  if (!timing.armable) return 'Linking needs a saved daily run with positive intensity.';
  if (!model.snapshot?.timezone || model.armConflicts.has(model.scope.terrarium)) return '';
  if (plugs.length) return 'Choose a plug, then turn on Smart Plug Sync.';
  return '';
}

function paintFanCard(model, card, timing, linked) {
  setText(card.querySelector('[data-plug-timing-name]'), timing.label);
  setText(card.querySelector('[data-plug-hours]'), timing.hours);
  const plugs = !model.snapshot?.binding && model.snapshot?.available ? model.snapshot.plugs : [];
  const picker = card.querySelector('[data-plug-picker]');
  const select = paintChoices(model, card, plugs);
  picker.hidden = !plugs.length;
  const canArm = plugs.length > 0 && !model.stale && timing.armable && timing.clean && model.snapshot.timezone
    && !model.armConflicts.has(model.scope.terrarium) && !model.ctx.deps?.hasPendingSettingsWrite?.(model.scope.terrarium);
  select.disabled = model.busy || !canArm;
  select.setAttribute('aria-label', `Registered plug for ${timing.label}${timing.hours ? `, ${timing.hours}` : ''}`);
  const toggle = card.querySelector('[data-plug-toggle]');
  toggle.checked = Boolean(linked);
  toggle.setAttribute('aria-disabled', String(model.busy || (linked ? linked.status === 'stop_pending' : !canArm)));
  toggle.setAttribute('aria-label', `Smart Plug Sync for ${timing.label}${timing.hours ? `, ${timing.hours}` : ''}`);
  const help = card.querySelector('[data-plug-help]');
  setText(help, fanHelp(model, timing, linked, plugs));
  help.hidden = !help.textContent;
  const status = card.querySelector('[data-plug-status]');
  status.hidden = !linked;
  if (linked) renderBinding(status, model, linked, plugName(model.snapshot, linked.plugId));
}

function paintFans(model) {
  const local = localPlugBinding(model);
  const timings = fanRows(model).filter(row => row.complete || row.id === local?.timingId);
  if (local && !timings.some(row => row.id === local.timingId)) {
    timings.push({ id: local.timingId, label: 'Linked fan timing', clean: false, hours: '' });
  }
  const { el, cards } = model;
  const timingChanged = !local && model.armConflicts.has(model.scope.terrarium);
  const status = fanStatus(model, timings, local, timingChanged);
  setText(el.fanStatus, status);
  el.fanStatus.dataset.state = model.error || timingChanged || (status && status === model.armNotice) ? 'notice' : 'ready';
  el.fanRetry.hidden = !model.error;
  el.fanRetry.setAttribute('aria-disabled', String(Boolean(model.request) || model.busy));
  const seen = new Set();
  timings.forEach(timing => {
    if (seen.has(timing.id)) return;
    const card = cards.get(timing.id) || createFanCard(model, timing.id);
    if (card !== el.fanRows.children[seen.size]) el.fanRows.insertBefore(card, el.fanRows.children[seen.size] || null);
    seen.add(timing.id);
    cards.set(timing.id, card);
    paintFanCard(model, card, timing, timing.id === local?.timingId ? local : null);
  });
  for (const [id, card] of cards) {
    if (seen.has(id)) continue;
    const focused = card.contains(card.ownerDocument.activeElement);
    card.remove();
    cards.delete(id);
    if (focused && model.scope?.surface === 'fans') el.fanHeading.focus({ preventScroll: true });
  }
}

export function paintPlugSync(model) {
  if (model.scope?.surface === 'setup') paintSetup(model);
  if (model.scope?.surface === 'fans') paintFans(model);
}

export function clearPlugSyncView(model) {
  const { el } = model;
  el.register.reset();
  el.register.querySelectorAll('input').forEach(input => { input.value = ''; });
  el.list.replaceChildren();
  el.fanRows.replaceChildren();
  el.assignment.hidden = true;
  el.inventory.hidden = true;
  el.register.hidden = true;
  for (const element of [el.setupStatus, el.registerStatus, el.fanStatus, ...el.assignmentStatus.children]) setText(element, '');
  model.cards.clear();
  model.inventoryKey = null;
}
