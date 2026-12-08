import { scheduleEntryForForm } from '../../domain/schedule-time.js';

export const SUPPORTED_MODEL = 'S4PL-00116US';
const LAST_SCHEDULE = 'The plug may still run its last synced schedule.';
export const STOP_NOW = 'Unplug the test load if you need it to stop now.';
const STATES = {
  pending: ['Pending', `Waiting for schedule verification. ${LAST_SCHEDULE}`],
  synced: ['Synced', 'Schedule verified on the plug. This is not a power reading.'],
  attention: ['Needs attention', `Gaia couldn’t verify the schedule. ${LAST_SCHEDULE}`],
  legacy_binding: ['Needs attention', 'This link uses an older schedule format. Stop sync and link the saved schedule again.'],
  host_policy: ['Needs attention', 'This schedule was linked under an earlier server host list. Isolate the test bulb, click Stop sync first, then restore that host list on the server to verify disarm.'],
  stop_pending: ['Stop pending', `${LAST_SCHEDULE} ${STOP_NOW}`],
  stopping: ['Requesting stop', `${LAST_SCHEDULE} ${STOP_NOW}`],
  checking: ['Pending', `Checking the saved schedule. ${LAST_SCHEDULE}`],
  stale: ['Status unverified', `${LAST_SCHEDULE} ${STOP_NOW}`]
};

const CLOCK = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const LIGHT_FIELDS = Object.freeze({ label: '.input-label', start_time: '.input-start', end_time: '.input-end', max_intensity_pct: '.input-max-intensity' });
const WATER_FIELDS = Object.freeze({ label: '.input-label', start_time: '.input-start', end_time: '.input-end', desc: '.input-desc' });
export const TARGETS = Object.freeze([
  { key: 'main_lights', label: 'Main Lights', sectionId: 'smart-plug-main-lights-section', parentId: 'settings-lighting-section', tableId: 'table-main-lights', system: 'lights', rows: s => s?.main_lights, fields: LIGHT_FIELDS, needsIntensity: true, expectedAction: 'ON' },
  { key: 'uvb_lights', label: 'UVB Lights', sectionId: 'smart-plug-uvb-lights-section', parentId: 'settings-lighting-section', tableId: 'table-uvb-lights', system: 'uvb', rows: s => s?.uvb_lights?.timer, fields: LIGHT_FIELDS, needsIntensity: true, expectedAction: 'ON' },
  { key: 'fogger', label: 'Fogger', sectionId: 'smart-plug-fogger-section', parentId: 'settings-water-cycles-section', tableId: 'table-fogger', system: 'fog', rows: s => s?.fogger, fields: WATER_FIELDS, needsIntensity: false, expectedAction: 'run' },
  { key: 'mist_king', label: 'Rain / Mister', sectionId: 'smart-plug-mist-king-section', parentId: 'settings-water-cycles-section', tableId: 'table-mist-king', system: 'mist', rows: s => s?.mist_king, fields: WATER_FIELDS, needsIntensity: false, expectedAction: 'run' },
  { key: 'ventilation', label: 'Ventilation', sectionId: 'smart-plug-fan-section', parentId: 'settings-fans-section', tableId: 'table-ventilation', system: 'fan', rows: s => s?.ventilation?.timer, fields: Object.freeze({ ...WATER_FIELDS, max_intensity_pct: '.input-max-intensity' }), needsIntensity: true, expectedAction: 'run' }
].map(Object.freeze));
export const conflictKey = (terrarium, target) => `${terrarium}\0${target}`;

function setText(node, text) {
  if (node && node.textContent !== text) node.textContent = text;
}

function overlaps(intervals) {
  const endpoints = new Set();
  const segments = [];
  for (const { start, end } of intervals) {
    if (endpoints.has(start) || endpoints.has(end)) return true;
    endpoints.add(start); endpoints.add(end);
    const minute = value => Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
    const a = minute(start), b = minute(end);
    if (a < b) segments.push([a, b]);
    else segments.push([a, 1440], [0, b]);
  }
  segments.sort((a, b) => a[0] - b[0]);
  return segments.some((segment, index) => index > 0 && segment[0] < segments[index - 1][1]);
}

export function scheduleInfo(model, target) {
  const { ctx, scope } = model;
  const saved = ctx.state.baselineFormTerrarium === scope?.terrarium ? target.rows(ctx.state.currentBaseline?.schedules) : null;
  const draftRows = Array.from(model.doc.getElementById(target.tableId)?.querySelectorAll('tbody tr') || []);
  const clean = (!saved || Array.isArray(saved)) && draftRows.length === (saved?.length || 0)
    && draftRows.every((draft, index) => Object.entries(target.fields).every(([key, selector]) =>
      String(scheduleEntryForForm(saved[index])[key] ?? '').trim() === String(draft.querySelector(selector)?.value ?? '').trim()));
  let reason = null;
  const intervals = [];
  if (!Array.isArray(saved) || !saved.length) reason = 'empty';
  else if (saved.length > 10) reason = 'limit';
  else for (const row of saved) {
    const form = scheduleEntryForForm(row);
    const { start_time: start, end_time: end } = row;
    const action = String(row.action || '').trim();
    const intensity = Number(row.max_intensity_pct === undefined ? form.max_intensity_pct : row.max_intensity_pct);
    if ((row.timing_mode && row.timing_mode !== 'wall_clock_end') || !CLOCK.test(start || '') || !CLOCK.test(end || '')
      || start === end || (action && action !== target.expectedAction)
      || (target.needsIntensity && !(intensity > 0 && intensity <= 100))) { reason = 'invalid'; break; }
    intervals.push({ start, end });
  }
  if (!reason && overlaps(intervals)) reason = 'overlap';
  intervals.sort((a, b) => a.start.localeCompare(b.start) || a.end.localeCompare(b.end));
  const hours = reason ? '' : `${intervals.length} daily cycle${intervals.length === 1 ? '' : 's'}: ${intervals.map(i => `${i.start}–${i.end}`).join(', ')}`;
  const messages = { limit: 'Shelly Plug US Gen4 supports up to 10 daily cycles per plug.', invalid: `Linking needs saved daily cycles with distinct start and end times${target.needsIntensity ? ' and positive intensity' : ''}.`, overlap: 'Saved cycles overlap or share a boundary minute. Separate or combine them before turning on sync.' };
  const armable = reason === null;
  const timezone = model.snapshot?.timezone;
  const expectedSchedule = armable && timezone ? Object.freeze({ intervals: intervals.map(i => Object.freeze({ ...i })), timezone }) : null;
  return { clean, reason, armable, hours, message: messages[reason] || '', expectedSchedule };
}

function statusKey(model, binding) {
  if (model.request?.kind === 'stop' && model.request.meta?.bindingId === binding.id) return 'stopping';
  if (binding.status === 'stop_pending') return binding.status;
  if (model.stale) return 'stale';
  if (model.scheduleChecking) return 'checking';
  if (binding.status === 'attention' && binding.hostPolicyBlocked) return 'host_policy';
  if (binding.status === 'attention' && binding.legacyBinding) return 'legacy_binding';
  return binding.status;
}

function renderBinding(element, model, binding, name, suffix = '') {
  const key = statusKey(model, binding);
  const [label, detail] = STATES[key];
  element.dataset.state = ['host_policy', 'legacy_binding'].includes(key) ? 'attention' : key;
  setText(element.querySelector('[data-plug-status-label]'), label);
  setText(element.querySelector('[data-plug-status-detail]'), `${name}${suffix} · ${detail}`);
}

const labelKey = value => value.trim().replace(/\s+/g, ' ').toLowerCase();

function uniquePlugLabels(plugs = []) {
  const entries = plugs.map(plug => {
    const name = typeof plug?.name === 'string' && plug.name ? plug.name : 'Registered plug';
    return { plug, id: plug?.id, name, label: name };
  });
  const countLabels = () => {
    const counts = new Map();
    for (const entry of entries) {
      const key = labelKey(entry.label);
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    return counts;
  };
  for (const len of [6, 12, Infinity]) {
    const counts = countLabels();
    const colliding = entries.filter(entry => counts.get(labelKey(entry.label)) > 1);
    if (!colliding.length) return entries;
    for (const entry of colliding) {
      const id = typeof entry.id === 'string' ? entry.id : '';
      if (!id) continue;
      entry.label = `${entry.name} (${len === Infinity ? id : id.slice(-len)})`;
    }
  }
  const counts = countLabels();
  const taken = new Set(entries.map(entry => labelKey(entry.label)));
  for (const entry of entries) {
    if (counts.get(labelKey(entry.label)) <= 1) continue;
    let n = 1;
    let candidate = `${entry.name} (#${n})`;
    while (taken.has(labelKey(candidate))) candidate = `${entry.name} (#${++n})`;
    entry.label = candidate;
    taken.add(labelKey(candidate));
  }
  return entries;
}

export function plugDisplayLabel(plug, plugs = []) {
  if (!plug?.name) return 'Registered plug';
  if (!Array.isArray(plugs) || plugs.length <= 1) return plug.name;
  const entries = uniquePlugLabels(plugs);
  return entries.find(entry => entry.plug === plug || entry.id === plug.id)?.label || plug.name;
}

function plugName(snapshot, id) {
  const plug = snapshot?.plugs.find(item => item.id === id);
  return plug ? plugDisplayLabel(plug, snapshot.plugs) : 'Registered plug';
}

export function localBindings(model) {
  return (model.snapshot?.bindings || []).filter(binding => binding.terrariumId === model.scope?.terrarium);
}

function setupStatus(model) {
  if (model.error) return model.error;
  if (!model.snapshot) return 'Checking plug setup…';
  if (!model.snapshot.available) return 'Smart plug setup is unavailable on this server. Check the server’s local-plug setting, then refresh status.';
  return 'Ready to add a local bench plug.';
}

function focusInventoryFallback(el, remaining, index) {
  const nextRemove = remaining.length ? remaining[Math.min(Math.max(index, 0), remaining.length - 1)] : null;
  const canFocusName = Boolean(el.registerName && !el.register.hidden && !el.registerFields.disabled && !el.registerName.disabled);
  (nextRemove || (canFocusName ? el.registerName : el.setupRetry))?.focus({ preventScroll: true });
}

export function restoreInventoryFocus(model, plugId) {
  const { doc, el, stale } = model;
  const active = doc.activeElement;
  if (active && active !== doc.body && active.isConnected && el.setup.contains(active)) return;
  const remaining = Array.from(el.list.querySelectorAll('[data-plug-remove]'));
  const surviving = remaining.find(btn => btn.dataset.plugRemove === plugId);
  if (surviving && !stale) surviving.focus({ preventScroll: true });
  else if (stale) el.setupRetry?.focus({ preventScroll: true });
  else focusInventoryFallback(el, remaining, 0);
}

function paintInventory(model) {
  const { el, snapshot, busy, stale } = model;
  const plugs = snapshot?.plugs || [];
  const bindings = snapshot?.bindings || [];
  if (el.inventoryHeading) {
    setText(el.inventoryHeading, plugs.length ? `Registered plugs (${plugs.length} of 5)` : 'Registered plugs');
  }
  if (el.inventoryStatus) {
    setText(el.inventoryStatus, model.inventoryStatus || '');
    el.inventoryStatus.dataset.state = model.inventoryError ? 'notice' : 'ready';
  }
  const inventoryKey = JSON.stringify([plugs, bindings, stale, model.scope?.terrarium]);
  if (model.inventoryKey !== inventoryKey) {
    const doc = el.list.ownerDocument;
    const prevButtons = Array.from(el.list.querySelectorAll('[data-plug-remove]'));
    const active = doc.activeElement;
    const focusedBtn = el.list.contains(active) ? active.closest('[data-plug-remove]') : null;
    const focusedPlugId = focusedBtn?.dataset.plugRemove || null;
    const focusedIdx = focusedBtn ? prevButtons.indexOf(focusedBtn) : -1;
    const selfRemoved = Boolean(model.removedPlugId);
    const removedIdx = selfRemoved ? prevButtons.findIndex(btn => btn.dataset.plugRemove === model.removedPlugId) : -1;
    const removedItem = removedIdx >= 0 ? prevButtons[removedIdx].closest('li') : null;
    const hadFocusInRemovedItem = selfRemoved && (!active || active === doc.body || Boolean(removedItem?.contains(active)));
    model.removedPlugId = null;
    model.inventoryKey = inventoryKey;
    el.empty.hidden = plugs.length > 0;
    el.list.hidden = plugs.length === 0;
    el.list.replaceChildren(...plugs.map(plug => {
      const { id, model: deviceModel } = plug;
      const label = plugDisplayLabel(plug, plugs);
      const item = doc.createElement('li');
      const meta = Object.assign(doc.createElement('div'), { className: 'smart-plug-item-meta' });
      const binding = bindings.find(entry => entry.plugId === id);
      const reserved = Boolean(binding);
      const target = TARGETS.find(entry => entry.key === binding?.target);
      const local = binding?.terrariumId === model.scope?.terrarium;
      const state = reserved ? (stale ? 'Reserved · Status unverified' : `Reserved (${target.label}${local ? '' : ', another enclosure'}) · Stop sync to remove`)
        : stale ? 'Status unverified' : 'Available';
      meta.append(
        Object.assign(doc.createElement('strong'), { textContent: label }),
        Object.assign(doc.createElement('span'), { textContent: `${deviceModel} · ${state}` })
      );
      item.append(meta);
      if (!reserved) {
        const remove = Object.assign(doc.createElement('button'), { type: 'button', className: 'btn tertiary small', textContent: 'Remove' });
        remove.dataset.plugRemove = id;
        remove.setAttribute('aria-label', `Remove ${label}`);
        remove.setAttribute('aria-disabled', String(busy || stale));
        item.append(remove);
      }
      return item;
    }));
    const remaining = Array.from(el.list.querySelectorAll('[data-plug-remove]'));
    if (focusedPlugId) {
      const surviving = remaining.find(btn => btn.dataset.plugRemove === focusedPlugId);
      if (surviving && !(busy || stale)) surviving.focus({ preventScroll: true });
      else if (stale) el.setupRetry?.focus({ preventScroll: true });
      else focusInventoryFallback(el, remaining, focusedIdx);
    } else if (hadFocusInRemovedItem) {
      focusInventoryFallback(el, remaining, removedIdx);
    }
  } else {
    model.removedPlugId = null;
  }
  el.list.querySelectorAll('[data-plug-remove]').forEach(button => button.setAttribute('aria-disabled', String(busy || stale)));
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
  paintInventory(model);
  paintAssignments(model);

}

function createAssignment(doc, binding) {
  const item = doc.createElement('li');
  item.dataset.plugAssignmentId = binding.id;
  item.dataset.plugAssignmentKey = `${binding.terrariumId}:${binding.target}`;
  const status = Object.assign(doc.createElement('p'), { className: 'smart-plug-status', tabIndex: -1 });
  status.dataset.plugStatus = ''; status.setAttribute('role', 'status');
  status.innerHTML = '<strong data-plug-status-label></strong><span data-plug-status-detail></span>';
  const button = Object.assign(doc.createElement('button'), { type: 'button', className: 'btn secondary small', textContent: 'Stop sync', hidden: true });
  button.dataset.plugStop = '';
  item.append(status, button);
  return item;
}

function paintAssignments(model) {
  const { el, snapshot, doc, assignmentItems } = model;
  const bindings = snapshot?.bindings || [];
  el.assignment.hidden = !bindings.length;
  const ids = new Set(bindings.map(binding => binding.id));
  let removedFocus = false;
  for (const [id, item] of assignmentItems) {
    if (ids.has(id)) continue;
    if (item.contains(doc.activeElement)) removedFocus = true;
    item.remove(); assignmentItems.delete(id);
  }
  bindings.forEach((binding, index) => {
    const item = assignmentItems.get(binding.id) || createAssignment(doc, binding);
    assignmentItems.set(binding.id, item);
    const target = TARGETS.find(entry => entry.key === binding.target);
    const local = binding.terrariumId === model.scope?.terrarium;
    const status = item.querySelector('[data-plug-status]');
    renderBinding(status, model, binding, `${plugName(snapshot, binding.plugId)} · ${target.label}`, local ? '' : ' · Linked in another enclosure');
    const button = item.querySelector('[data-plug-stop]');
    const hadStopFocus = doc.activeElement === button;
    button.hidden = !(local && binding.status !== 'stop_pending');
    button.dataset.plugTarget = binding.target;
    button.dataset.plugBindingId = binding.id;
    button.setAttribute('aria-label', `Stop sync for ${target.label}`);
    button.setAttribute('aria-disabled', String(Boolean(model.busy)));
    if (button.hidden && hadStopFocus) status.focus({ preventScroll: true });
    if (el.assignmentList.children[index] !== item) {
      const focused = item.contains(doc.activeElement) ? doc.activeElement : null;
      el.assignmentList.insertBefore(item, el.assignmentList.children[index] || null);
      if (focused && doc.activeElement !== focused) focused.focus({ preventScroll: true });
    }
  });
  if (removedFocus) (el.assignmentList.querySelector('[data-plug-status]') || el.setupRetry)?.focus({ preventScroll: true });
}

function paintChoices(model, card, plugs, allPlugs) {
  const select = card.querySelector('[data-plug-choice]');
  const key = JSON.stringify([plugs, allPlugs]);
  if (model.choiceKeys.get(select) !== key) {
    const previous = select.value;
    const option = (value, label) => Object.assign(select.ownerDocument.createElement('option'), { value, textContent: label });
    select.replaceChildren(option('', 'Choose a plug'), ...plugs.map(plug => option(plug.id, plugDisplayLabel(plug, allPlugs))));
    select.value = plugs.some(plug => plug.id === previous) ? previous : '';
    // Keep options bookkeeping off the DOM; nothing from the server needs to be a data attribute.
    model.choiceKeys.set(select, key);
  }
  return select;
}

function targetStatus(model, target, linked, info) {
  if (model.request?.kind === 'arm' && model.request.meta?.target === target.key) return 'Requesting a link to the saved schedule…';
  if (!linked && model.armConflicts.has(conflictKey(model.scope.terrarium, target.key))) return 'The saved schedule changed. Reload this page to review it and confirm again.';
  if (model.error) return model.error;
  if (!model.snapshot) return 'Checking plug status…';
  if (!model.snapshot.available && !linked) return 'Smart plug setup is unavailable on this server. Check Setup & Hardware → Smart Plug Sync.';
  if (!model.snapshot.plugs.length && !linked) return 'Register a bench plug in Setup & Hardware → Smart Plug Sync first.';
  if (!model.snapshot.timezone && !linked) return 'A verified Gaia time zone is needed to link a plug.';
  if (!linked && model.armNotices.get(target.key)) return model.armNotices.get(target.key);
  if (!linked && info.reason === 'empty') return 'Save at least one daily cycle with distinct start and end times before linking a plug.';
  return '';
}

function targetHelp(model, target, linked, info, plugs) {
  if (linked?.status === 'stop_pending') return '';
  if (linked) return info.clean ? '' : 'Unsaved schedule changes do not change the plug’s schedule.';
  if (!model.snapshot?.timezone || model.armConflicts.has(conflictKey(model.scope.terrarium, target.key))) return '';
  if (model.ctx.deps?.hasPendingSettingsWrite?.(model.scope?.terrarium)) return 'Wait for the schedule save to finish.';
  if (!info.clean) return 'Save changes to this schedule before turning on sync.';
  if (model.snapshot?.plugs.length && !plugs.length) return 'All registered plugs are linked to other schedules. Register another plug in Setup & Hardware or stop an existing link first.';
  if (!info.armable) return info.message;
  return plugs.length ? 'Choose a plug, then turn on Smart Plug Sync.' : '';
}

function paintTarget(model, target) {
  const panel = model.doc.getElementById(target.sectionId);
  if (!panel) return;
  const linked = localBindings(model).find(binding => binding.target === target.key) || null;
  const plugs = model.snapshot?.available ? model.snapshot.plugs.filter(plug => !model.snapshot.bindings.some(binding => binding.plugId === plug.id)) : [];
  const info = scheduleInfo(model, target);
  const find = selector => panel.querySelector(selector);
  const statusEl = find('[data-plug-target-status]');
  const statusText = targetStatus(model, target, linked, info);
  const timingChanged = !linked && model.armConflicts.has(conflictKey(model.scope.terrarium, target.key));
  setText(statusEl, statusText);
  statusEl.dataset.state = model.error || timingChanged || (statusText && statusText === model.armNotices.get(target.key)) ? 'notice' : 'ready';
  find('[data-plug-retry]').setAttribute('aria-disabled', String(Boolean(model.request) || model.busy));
  find('[data-plug-open-setup]').setAttribute('aria-disabled', String(Boolean(model.busy)));
  find('[data-plug-retry]').hidden = !model.error;
  find('[data-plug-open-setup]').hidden = !(!model.error && model.snapshot?.available && !linked && (!model.snapshot.plugs.length || !plugs.length));
  find('[data-plug-target-control]').hidden = !(linked || (model.snapshot && info.reason !== 'empty'));
  setText(find('[data-plug-target-name]'), target.label);
  setText(find('[data-plug-hours]'), info.hours);
  find('[data-plug-picker]').hidden = Boolean(linked) || !plugs.length;
  const select = paintChoices(model, panel, plugs, model.snapshot?.plugs || []);
  const canArm = !linked && plugs.length > 0 && !model.stale && info.armable && info.clean && Boolean(model.snapshot?.timezone)
    && !model.armConflicts.has(conflictKey(model.scope.terrarium, target.key)) && !model.ctx.deps?.hasPendingSettingsWrite?.(model.scope.terrarium);
  select.disabled = model.busy || !canArm;
  select.setAttribute('aria-label', `Registered plug for ${target.label}${info.hours ? `, ${info.hours}` : ''}`);
  const toggle = find('[data-plug-toggle]');
  toggle.checked = Boolean(linked);
  toggle.setAttribute('aria-disabled', String(model.busy || (linked ? linked.status === 'stop_pending' : !canArm)));
  toggle.setAttribute('aria-label', `Smart Plug Sync for ${target.label}${info.hours ? `, ${info.hours}` : ''}`);
  const help = find('[data-plug-help]');
  setText(help, targetHelp(model, target, linked, info, plugs));
  help.hidden = !help.textContent;
  const status = find('[data-plug-status]');
  status.hidden = !linked;
  if (linked) renderBinding(status, model, linked, plugName(model.snapshot, linked.plugId));
}

export function paintPlugSync(model) {
  if (model.scope?.surface === 'setup') paintSetup(model);
  if (model.scope?.surface === 'schedules') TARGETS.forEach(target => paintTarget(model, target));
}

export function clearPlugSyncView(model) {
  const { el } = model;
  el.register.reset();
  el.register.querySelectorAll('input').forEach(input => { input.value = ''; });
  el.list.replaceChildren();
  el.assignmentList.replaceChildren();
  model.assignmentItems.clear();
  el.assignment.hidden = true;
  el.inventory.hidden = true;
  el.register.hidden = true;
  setText(el.inventoryHeading, 'Registered plugs');
  [el.setupStatus, el.registerStatus, el.inventoryStatus].forEach(element => setText(element, ''));
  TARGETS.forEach(target => {
    const panel = model.doc.getElementById(target.sectionId);
    if (!panel) return;
    ['[data-plug-target-status]', '[data-plug-help]', '[data-plug-status-label]', '[data-plug-status-detail]'].forEach(selector => setText(panel.querySelector(selector), ''));
    ['[data-plug-target-control]', '[data-plug-retry]', '[data-plug-open-setup]', '[data-plug-status]'].forEach(selector => { panel.querySelector(selector).hidden = true; });
  });
  model.inventoryKey = null;
}
