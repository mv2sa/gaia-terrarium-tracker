import { scheduleEntryForForm } from '../../domain/schedule-time.js';
import { experimentalIdentityKey } from '../../core/experimental-access.js';
import {
  HARDWARE_TYPES,
  isHardwareTargetKey,
  cardIdFromHardwareTarget,
  scheduleIntervalsForHardwareCard,
  validateHardwareCardDraft
} from '../../domain/hardware-cards.js';
import { updateHardwareCardLinkLocks } from './hardware-cards.js';
import { renderPlugTelemetryBlock } from './smart-plug-sync-telemetry.js';
import { renderOverridePanel } from './smart-plug-sync-override.js';

export const SUPPORTED_MODEL = 'S4PL-00116US';
export const MAX_REGISTERED_PLUGS = 20;
const LAST_SCHEDULE = 'The plug may still run its last synced schedule.';
export const STOP_NOW = 'Unplug the test load if you need it to stop now.';
const STATES = {
  pending: ['Pending', `Waiting for schedule verification. ${LAST_SCHEDULE}`],
  synced: ['Synced', 'Schedule verified on the plug. This is not a power reading.'],
  attention: ['Needs attention', `Gaia couldn’t verify the schedule. ${LAST_SCHEDULE}`],
  uncertain: ['Needs attention', 'Unplug the test bulb now. A plug command may still take effect. Gaia has paused writes. Inspect the relay, timers and schedules locally before recovery.'],
  override_interrupted: ['Needs attention', `The relay changed during a temporary override. Gaia has paused its relay writes. ${LAST_SCHEDULE} Stop sync and verify disarm before linking again.`],
  legacy_binding: ['Needs attention', 'This link uses an older schedule format. Stop sync and link the saved schedule again.'],
  host_policy: ['Needs attention', 'This schedule was linked under an earlier server host list. Isolate the test bulb, click Stop sync first, then restore that host list on the server to verify disarm.'],
  feature_disabled: ['Needs attention', 'Environmental Hardware Cards is off while this link is active. Turn it back on or stop sync to release the plug.'],
  stop_pending: ['Stop pending', `${LAST_SCHEDULE} ${STOP_NOW}`],
  stopping: ['Requesting stop', `${LAST_SCHEDULE} ${STOP_NOW}`],
  checking: ['Pending', `Checking the saved schedule. ${LAST_SCHEDULE}`],
  stale: ['Status unverified', `${LAST_SCHEDULE} ${STOP_NOW}`]
};

const STEADY_STATES = {
  pending: ['Pending', 'Waiting for plug relay verification.'],
  checking: ['Pending', 'Checking the saved relay setting.'],
  stale: ['Status unverified', `Relay state unknown. ${STOP_NOW}`],
  synced: ['Synced', 'Permanent relay state verified on the plug (0 schedule jobs).'],
  attention: ['Needs attention', 'Gaia couldn’t verify the plug relay state.']
};

const TRIGGER_INHIBIT_LABELS = {
  'telemetry-missing': 'Sensor reading missing (fail-closed)',
  'telemetry-stale': 'Sensor reading stale (fail-closed)',
  'telemetry-fault': 'Sensor fault or heater active (fail-closed)',
  'outside-window': 'Outside timer window',
  cooldown: 'Cooldown active',
  'daily-cap': '24h run cap reached',
  'hysteresis-latched': 'Waiting for release deadband',
  'clock-or-edge': 'Near schedule edge (deferred)',
  'manual-override': 'Paused during temporary manual override'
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

export function matchingBaseline(model, terrarium) {
  const state = model.ctx.state;
  return Boolean(terrarium && state.activeTerrarium === terrarium && state.baselineFormTerrarium === terrarium && state.currentBaseline);
}

// The list can still contain the previous enclosure's DOM while the new
// baseline loads. Projected IDs repeat across enclosures, so check the owner
// recorded by the card editor as well as the active baseline.
function matchingCardList(model) {
  const terrarium = model.scope?.terrarium;
  const list = model.doc.getElementById('hardware-cards-list');
  return matchingBaseline(model, terrarium) && list?.dataset.hwDraftScope === JSON.stringify([terrarium, experimentalIdentityKey(model.ctx)]);
}

export function matchingPanel(model, panel, target) {
  if (model.scope?.surface !== 'schedules' || !matchingBaseline(model, model.scope.terrarium) ||
      !panel?.isConnected || panel.dataset.plugTarget !== target || model.doc.getElementById(panel.id) !== panel) return false;
  const cardId = cardIdFromHardwareTarget(target);
  if (!cardId) return TARGETS.some(item => item.key === target && item.sectionId === panel.id);
  const prior = model.panelOwners.get(panel);
  if (prior && prior.scope.terrarium !== model.scope.terrarium) return false;
  return matchingCardList(model) && panel.closest('#hardware-cards-list [data-hw-card]')?.dataset.hwId === cardId &&
    model.doc.getElementById(`smart-plug-hw-${cardId}`) === panel;
}

function setText(node, text) {
  if (node && node.textContent !== text) node.textContent = text;
}

function targetDisplayLabel(model, { target: targetKey, terrariumId }) {
  const legacy = TARGETS.find(entry => entry.key === targetKey);
  if (legacy) return legacy.label;
  const cardId = cardIdFromHardwareTarget(targetKey);
  if (cardId) {
    const state = model.ctx.state;
    const local = terrariumId === model.scope?.terrarium && matchingBaseline(model, terrariumId);
    const saved = local && state.currentBaseline?.hardware?.find(c => c?.id === cardId);
    return saved?.name || HARDWARE_TYPES[saved?.type]?.label || 'Hardware card';
  }
  return targetKey || 'Equipment';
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
  return { clean, reason, armable, kind: 'schedule', hours, message: messages[reason] || '', expectedSchedule, expectedSteady: null, expectedTrigger: null };
}

function canonicalTriggerSnapshot(rule) {
  return {
    id: rule.id,
    sensor_label: String(rule.sensor_label || '').trim(),
    metric: rule.metric,
    direction: rule.direction,
    threshold: rule.threshold == null || String(rule.threshold).trim() === '' ? null : Number(rule.threshold),
    release_deadband: Number(rule.release_deadband),
    max_duration_sec: Number(rule.max_duration_sec),
    cooldown_sec: Number(rule.cooldown_sec),
    max_runs_per_24h: Number(rule.max_runs_per_24h),
    max_stale_sec: Number(rule.max_stale_sec ?? 600)
  };
}

function domCardControlSignature(cardEl) {
  if (!cardEl) return null;
  const mode = cardEl.querySelector('[data-hw-field="mode"]')?.value || '';
  const timers = (mode === 'timer' || mode === 'timer_and_trigger')
    ? Array.from(cardEl.querySelectorAll('[data-hw-timer-row]')).map(r => ({
      start_time: r.querySelector('[data-hw-timer-field="start_time"]')?.value?.trim() || '',
      end_time: r.querySelector('[data-hw-timer-field="end_time"]')?.value?.trim() || ''
    }))
    : [];
  const triggers = (mode === 'trigger' || mode === 'timer_and_trigger')
    ? Array.from(cardEl.querySelectorAll('[data-hw-trigger-row]')).map(r => canonicalTriggerSnapshot({
      id: r.dataset.hwTriggerId,
      sensor_label: r.querySelector('[data-hw-trigger-field="sensor_label"]')?.value || '',
      metric: r.querySelector('[data-hw-trigger-field="metric"]')?.value || '',
      direction: r.querySelector('[data-hw-trigger-field="direction"]')?.value || '',
      threshold: r.querySelector('[data-hw-trigger-field="threshold"]')?.value,
      release_deadband: r.querySelector('[data-hw-trigger-field="release_deadband"]')?.value,
      max_duration_sec: r.querySelector('[data-hw-trigger-field="max_duration_sec"]')?.value,
      cooldown_sec: r.querySelector('[data-hw-trigger-field="cooldown_sec"]')?.value,
      max_runs_per_24h: r.querySelector('[data-hw-trigger-field="max_runs_per_24h"]')?.value,
      max_stale_sec: r.querySelector('[data-hw-trigger-field="max_stale_sec"]')?.value
    }))
    : [];
  const precedence = mode === 'timer_and_trigger'
    ? (cardEl.querySelector('[data-hw-field="trigger_precedence"]')?.value || 'window_gated')
    : null;
  return JSON.stringify({ mode, timers, triggers, precedence });
}

function savedCardControlSignature(card) {
  if (!card) return null;
  const mode = card.mode || '';
  const timers = (mode === 'timer' || mode === 'timer_and_trigger')
    ? (Array.isArray(card.timers) ? card.timers : []).map(t => ({
      start_time: String(t.start_time || '').trim(),
      end_time: String(t.end_time || '').trim()
    }))
    : [];
  const triggers = (mode === 'trigger' || mode === 'timer_and_trigger')
    ? (Array.isArray(card.triggers) ? card.triggers : []).map(canonicalTriggerSnapshot)
    : [];
  const precedence = mode === 'timer_and_trigger' ? (card.trigger_precedence || 'window_gated') : null;
  return JSON.stringify({ mode, timers, triggers, precedence });
}

export function hardwareCardInfo(model, cardId) {
  const { ctx, scope, doc } = model;
  const savedList = ctx.state.baselineFormTerrarium === scope?.terrarium && Array.isArray(ctx.state.currentBaseline?.hardware)
    ? ctx.state.currentBaseline.hardware : null;
  const saved = savedList?.find(c => c?.id === cardId) || null;
  const cardEl = doc?.querySelector(`[data-hw-card][data-hw-id="${cardId}"]`) || null;
  const label = saved?.name || cardEl?.querySelector('[data-hw-field="name"]')?.value?.trim() || 'Hardware card';
  if (!saved) {
    return {
      label, clean: false, reason: 'unsaved', armable: false, kind: 'schedule', hours: '',
      message: 'Save this hardware card before turning on Smart Plug Sync.',
      expectedSchedule: null, expectedSteady: null, expectedTrigger: null
    };
  }
  const clean = Boolean(cardEl && cardEl.querySelector('[data-hw-field="name"]')?.value.trim() === saved.name &&
    domCardControlSignature(cardEl) === savedCardControlSignature(saved));
  const timezone = model.snapshot?.timezone || null;

  if (saved.mode === 'always_on') {
    return {
      label, hardwareType: saved.type, clean, reason: null, armable: true, kind: 'steady',
      hours: 'Always On · permanent On/Off relay control',
      message: '',
      expectedSchedule: null,
      expectedSteady: Object.freeze({ output: false }),
      expectedTrigger: null
    };
  }

  if (saved.mode === 'timer') {
    const check = scheduleIntervalsForHardwareCard(saved);
    const hours = check.ok ? `${check.intervals.length} daily cycle${check.intervals.length === 1 ? '' : 's'}: ${check.intervals.map(i => `${i.start}–${i.end}`).join(', ')}` : '';
    const messages = {
      empty: 'Save at least one daily timer with distinct start and end times before linking a plug.',
      limit: 'Shelly Plug US Gen4 supports up to 10 daily cycles per plug.',
      invalid: 'Linking needs saved daily timers with distinct HH:MM start and end times.',
      overlap: 'Saved timers overlap or share a boundary minute. Separate or combine them before turning on sync.'
    };
    return {
      label, hardwareType: saved.type, clean, reason: check.reason, armable: check.ok, kind: 'schedule', hours,
      message: messages[check.reason] || '',
      expectedSchedule: check.ok && timezone ? Object.freeze({ intervals: check.intervals.map(i => Object.freeze({ ...i })), timezone }) : null,
      expectedSteady: null,
      expectedTrigger: null
    };
  }

  const draftErrors = validateHardwareCardDraft(saved);
  const triggers = Array.isArray(saved.triggers) ? saved.triggers.map(canonicalTriggerSnapshot).sort((a, b) => a.id.localeCompare(b.id)) : [];
  const validTriggers = triggers.length > 0 && triggers.every(rule => Number.isFinite(rule.threshold)) && draftErrors.length === 0;
  if (saved.mode === 'trigger') {
    const armable = validTriggers;
    return {
      label, hardwareType: saved.type, clean, reason: armable ? null : 'invalid', armable, kind: 'trigger',
      hours: armable ? `${triggers.length} sensor trigger rule${triggers.length === 1 ? '' : 's'}` : '',
      message: armable ? '' : 'Save valid sensor trigger rules before linking a plug.',
      expectedSchedule: null,
      expectedSteady: null,
      expectedTrigger: armable && timezone ? Object.freeze({ kind: 'trigger', triggers, timezone }) : null
    };
  }

  const check = scheduleIntervalsForHardwareCard(saved);
  const armable = check.ok && validTriggers;
  const precedence = saved.trigger_precedence || 'window_gated';
  const hours = armable ? `${check.intervals.map(i => `${i.start}–${i.end}`).join(', ')} · ${triggers.length} trigger${triggers.length === 1 ? '' : 's'}` : '';
  return {
    label, hardwareType: saved.type, clean, reason: armable ? null : (check.reason || 'invalid'), armable, kind: 'timer_and_trigger', hours,
    message: armable ? '' : 'Save disjoint daily timers and valid sensor trigger rules before linking a plug.',
    expectedSchedule: null,
    expectedSteady: null,
    expectedTrigger: armable && timezone ? Object.freeze({ kind: 'timer_and_trigger', intervals: check.intervals, triggers, precedence, timezone }) : null
  };
}

export function statusKey(model, binding) {
  if (binding.uncertain) return 'uncertain';
  if (model.request?.kind === 'stop' && model.request.meta?.bindingId === binding.id) return 'stopping';
  if (binding.status === 'stop_pending') return binding.status;
  if (binding.status === 'attention' && binding.hostPolicyBlocked) return 'host_policy';
  if (binding.status === 'attention' && binding.legacyBinding) return 'legacy_binding';
  if (binding.status === 'attention' && binding.featureDisabled) return 'feature_disabled';
  if (binding.overrideInterrupted) return 'override_interrupted';
  const key = conflictKey(binding.terrariumId, binding.target);
  if (model.globalFailure || model.failedTargets.has(key) || model.uncertainSchedules.has(key)) return 'stale';
  if (model.request?.meta?.bindingId === binding.id) return 'pending';
  if (model.scheduleChecking.has(key)) return 'checking';
  if (binding.status === 'synced' && model.observations.get(key)?.awaiting) return 'stale';
  if (binding.status === 'synced' && binding.override?.overdue) return 'pending';
  if (binding.kind === 'steady' && binding.status === 'synced' && !binding.override &&
      (typeof binding.output !== 'boolean' || binding.output !== binding.desiredOutput)) return 'stale';
  return binding.status;
}

function unverifiedOverride(override) {
  return override ? `Manual override · ${override.output ? 'On' : 'Off'} unverified. The override may still be in effect.` : '';
}

function renderBinding(element, model, binding, name, suffix = '') {
  const key = statusKey(model, binding);
  const [label, baseDetail] = (binding.kind === 'steady' && STEADY_STATES[key]) ? STEADY_STATES[key] : STATES[key];
  let detail = baseDetail;
  if (binding.kind === 'steady' && key === 'synced' && typeof binding.output === 'boolean') {
    detail = `Relay verified ${binding.output ? 'On' : 'Off'} on the plug (0 schedule jobs).`;
  } else if ((binding.kind === 'trigger' || binding.kind === 'timer_and_trigger') && binding.triggerState && key === 'synced') {
    const runs = binding.triggerState.runs24hCount || 0;
    const inhibit = binding.triggerState.inhibitedReason ? TRIGGER_INHIBIT_LABELS[binding.triggerState.inhibitedReason] || binding.triggerState.inhibitedReason : null;
    detail = inhibit
      ? `${inhibit} · ${runs} run${runs === 1 ? '' : 's'} in last 24h.`
      : binding.triggerState.activeRuleId
        ? `Trigger active at last readback · ${runs} run${runs === 1 ? '' : 's'} in last 24h.`
        : `Sensor triggers armed · ${runs} run${runs === 1 ? '' : 's'} in last 24h.`;
  }
  if (binding.override && (key === 'synced' || key === 'pending')) {
    const ovAction = binding.override.output ? 'On' : 'Off';
    detail = binding.override.state === 'cancelling' ? 'Override cancellation pending plug readback.'
      : binding.override.state === 'resuming' ? 'Resume pending. Saved settings are not yet verified.'
      : binding.override.overdue ? 'Override deadline passed. Saved settings are not yet verified.'
        : binding.override.state === 'active' && key !== 'synced' ? 'Override state unverified. Check plug status.'
          : `Temporary manual override ${ovAction} (${binding.override.state === 'active' ? 'active on plug' : 'applying…'}).`;
  }
  if (model.scope?.surface === 'setup' && binding.override && model.uncertainSchedules.has(conflictKey(binding.terrariumId, binding.target))) {
    detail = `${unverifiedOverride(binding.override)} ${detail}`;
  }
  element.dataset.state = binding.override && key === 'synced'
    ? 'override'
    : ['uncertain', 'host_policy', 'legacy_binding', 'feature_disabled', 'override_interrupted'].includes(key) ? 'attention' : key;
  setText(element.querySelector('[data-plug-status-label]'), binding.override && key === 'synced' ? `Override ${binding.override.output ? 'On' : 'Off'}` : label);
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

function markHistoricalReading(container, historical) {
  const note = container.querySelector('[data-last-reading]');
  if (!historical) note?.remove();
  else if (!note && !container.hidden) {
    const label = container.ownerDocument.createElement('strong');
    label.dataset.lastReading = '';
    label.textContent = 'Last plug reading';
    container.prepend(label);
  }
}

function paintInventory(model) {
  const { el, snapshot, busy, stale } = model;
  const plugs = snapshot?.plugs || [];
  const bindings = snapshot?.bindings || [];
  if (el.inventoryHeading) {
    setText(el.inventoryHeading, plugs.length ? `Registered plugs (${plugs.length} of ${MAX_REGISTERED_PLUGS})` : 'Registered plugs');
  }
  if (el.inventoryStatus) {
    setText(el.inventoryStatus, model.inventoryStatus || '');
    el.inventoryStatus.dataset.state = model.inventoryError ? 'notice' : 'ready';
  }
  const inventoryKey = JSON.stringify([
    plugs.map(({ id, name, model: deviceModel }) => [id, name, deviceModel]),
    bindings.map(binding => [binding.plugId, binding.target, targetDisplayLabel(model, binding), binding.terrariumId]),
    stale, snapshot?.available, model.scope?.terrarium
  ]);
  if (model.inventoryKey !== inventoryKey) {
    const doc = el.list.ownerDocument;
    const prevButtons = Array.from(el.list.querySelectorAll('[data-plug-remove]'));
    const active = doc.activeElement;
    const focusedBtn = el.list.contains(active) ? active.closest('[data-plug-remove], [data-plug-probe]') : null;
    const focusedPlugId = focusedBtn?.dataset.plugRemove || null;
    const focusedProbeId = focusedBtn?.dataset.plugProbe || null;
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
      const tLabel = binding ? targetDisplayLabel(model, binding) : '';
      const local = binding?.terrariumId === model.scope?.terrarium;
      const state = reserved ? (stale ? 'Reserved · Status unverified' : `Reserved (${tLabel}${local ? '' : ', another enclosure'}) · Stop sync to remove`)
        : stale ? 'Status unverified' : 'Available';
      meta.append(
        Object.assign(doc.createElement('strong'), { textContent: label }),
        Object.assign(doc.createElement('span'), { textContent: `${deviceModel} · ${state}` })
      );
      const telemetryEl = Object.assign(doc.createElement('div'), { className: 'smart-plug-telemetry smart-plug-telemetry-inline', hidden: true });
      telemetryEl.dataset.plugTelemetry = '';
      meta.append(telemetryEl);
      item.append(meta);
      const actions = Object.assign(doc.createElement('div'), { className: 'smart-plug-item-actions' });
      if (snapshot?.available) {
        const probe = Object.assign(doc.createElement('button'), { type: 'button', className: 'btn tertiary small', textContent: 'Check now' });
        probe.dataset.plugProbe = id;
        probe.setAttribute('aria-label', `Check health for ${label}`);
        probe.setAttribute('aria-disabled', String(busy || stale));
        actions.append(probe);
      }
      if (!reserved) {
        const remove = Object.assign(doc.createElement('button'), { type: 'button', className: 'btn tertiary small', textContent: 'Remove' });
        remove.dataset.plugRemove = id;
        remove.setAttribute('aria-label', `Remove ${label}`);
        remove.setAttribute('aria-disabled', String(busy || stale));
        actions.append(remove);
      }
      if (actions.childElementCount > 0) item.append(actions);
      return item;
    }));
    const remaining = Array.from(el.list.querySelectorAll('[data-plug-remove]'));
    if (focusedProbeId) {
      const surviving = Array.from(el.list.querySelectorAll('[data-plug-probe]')).find(btn => btn.dataset.plugProbe === focusedProbeId);
      (surviving && !stale ? surviving : el.setupRetry)?.focus({ preventScroll: true });
    } else if (focusedPlugId) {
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
  // Meter samples and relative ages update without replacing the inventory controls.
  const tempUnit = model.ctx?.state?.currentConfig?.temperatureUnit;
  plugs.forEach((plug, index) => {
    const telemetry = el.list.children[index].querySelector('[data-plug-telemetry]');
    renderPlugTelemetryBlock(telemetry, plug, { tempUnit, showDisclaimer: false });
    const binding = bindings.find(item => item.plugId === plug.id);
    markHistoricalReading(telemetry, binding && statusKey(model, binding) !== 'synced');
  });
  el.list.querySelectorAll('[data-plug-remove], [data-plug-probe]').forEach(button => button.setAttribute('aria-disabled', String(busy || stale)));
  if (el.inventoryTelemetryNote) {
    el.inventoryTelemetryNote.hidden = !plugs.some(p => p.health || p.telemetry);
  }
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
    const tLabel = targetDisplayLabel(model, binding);
    const local = binding.terrariumId === model.scope?.terrarium;
    const status = item.querySelector('[data-plug-status]');
    renderBinding(status, model, binding, `${plugName(snapshot, binding.plugId)} · ${tLabel}`, local ? '' : ' · Linked in another enclosure');
    const button = item.querySelector('[data-plug-stop]');
    const hadStopFocus = doc.activeElement === button;
    button.hidden = !(local && binding.status !== 'stop_pending');
    button.dataset.plugTarget = binding.target;
    button.dataset.plugBindingId = binding.id;
    button.setAttribute('aria-label', `Stop sync for ${tLabel}`);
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
    model.choiceKeys.set(select, key);
  }
  return select;
}

function targetStatus(model, targetKey, linked, info) {
  const key = conflictKey(model.scope.terrarium, targetKey);
  if (model.uncertainSchedules.has(key)) return 'Save status unknown. Check saved settings before relying on this schedule.';
  if (model.failedTargets.has(key)) return model.failedTargets.get(key);
  if (model.request?.kind === 'arm' && model.request.meta?.target === targetKey) return 'Requesting a link to the saved schedule…';
  if (!linked && model.armConflicts.has(conflictKey(model.scope.terrarium, targetKey))) return 'The saved schedule changed. Reload this page to review it and confirm again.';
  if (model.error) return model.globalFailure || 'Refresh plug status before making changes.';
  if (!model.snapshot) return 'Checking plug status…';
  if (!model.snapshot.available && !linked) return 'Smart plug setup is unavailable on this server. Check Setup & Hardware → Smart Plug Sync.';
  if (!model.snapshot.plugs.length && !linked) return 'Register a bench plug in Setup & Hardware → Smart Plug Sync first.';
  if (!model.snapshot.timezone && !linked && info.kind !== 'steady') return 'A verified Gaia time zone is needed to link a plug.';
  if (!linked && model.armNotices.get(targetKey)) return model.armNotices.get(targetKey);
  if (!linked && info.reason === 'unsaved') return info.message;
  if (!linked && info.reason === 'empty') return 'Save at least one daily cycle with distinct start and end times before linking a plug.';
  return '';
}

function targetHelp(model, targetKey, linked, info, plugs) {
  if (linked?.status === 'stop_pending') return '';
  if (linked) return info.clean ? '' : 'Unsaved schedule changes do not change the plug’s schedule.';
  if ((info.kind !== 'steady' && !model.snapshot?.timezone) || model.armConflicts.has(conflictKey(model.scope.terrarium, targetKey))) return '';
  if (model.ctx.deps?.hasPendingSettingsWrite?.(model.scope?.terrarium)) return 'Wait for the schedule save to finish.';
  if (!info.clean) return 'Save changes to this schedule before turning on sync.';
  if (model.snapshot?.plugs.length && !plugs.length) return 'All registered plugs are linked to other schedules. Register another plug in Setup & Hardware or stop an existing link first.';
  if (!info.armable) return info.message;
  return plugs.length ? 'Choose a plug, then turn on Smart Plug Sync.' : '';
}

function relaySummary(model, linked) {
  const state = statusKey(model, linked);
  const output = linked.output ? 'On' : 'Off';
  const key = conflictKey(linked.terrariumId, linked.target);
  const prior = model.observations.get(key)?.last;
  const last = typeof prior === 'boolean' ? ` Last verified: ${prior ? 'On' : 'Off'}.` : '';
  if (model.uncertainSchedules.has(key)) return `Relay state unknown.${last}`;
  if (state === 'stale') return `Relay state unknown.${last} Refresh plug status.`;
  if (linked.override?.overdue) return 'Override deadline passed. Saved relay state is not yet verified.';
  if (linked.override) return 'Temporary override. The permanent setting does not show current power.';
  if (state === 'synced') return `Verified ${output} on the plug (0 schedule jobs).`;
  if (state === 'checking') return `Checking plug status.${last}`;
  if (state === 'pending') {
    if (model.request?.kind === 'overrideStart' && model.request.meta?.bindingId === linked.id) return `Override pending.${last}`;
    const requested = model.request?.kind === 'steady' && model.request.meta?.bindingId === linked.id
      ? model.request.meta.output : linked.desiredOutput;
    return typeof requested === 'boolean' ? `Pending: switching plug ${requested ? 'On' : 'Off'}…${last}` : `Pending relay verification.${last}`;
  }
  return 'Relay state unknown. Check plug status before relying on this switch.';
}

function paintPanel(model, panel, targetKey, targetLabel, info) {
  if (!panel) return;
  const linked = localBindings(model).find(binding => binding.target === targetKey) || null;
  if (!matchingPanel(model, panel, targetKey) || (linked && info.reason === 'unsaved')) {
    clearPanel(model, panel);
    return;
  }
  panel.hidden = false;
  model.panelOwners.set(panel, { scope: model.scope, baseline: model.ctx.state.currentBaseline, bindingId: linked?.id });
  const key = conflictKey(model.scope.terrarium, targetKey);
  const uncertain = model.uncertainSchedules.has(key);
  if (uncertain) info = { ...info, hours: '', armable: false };
  const plugs = model.snapshot?.available ? model.snapshot.plugs.filter(plug => !model.snapshot.bindings.some(binding => binding.plugId === plug.id)) : [];
  const find = selector => panel.querySelector(selector);
  const statusEl = find('[data-plug-target-status]');
  const statusText = targetStatus(model, targetKey, linked, info);
  const timingChanged = !linked && model.armConflicts.has(key);
  setText(statusEl, statusText);
  statusEl.dataset.state = uncertain || model.failedTargets.has(key) || model.error || timingChanged ||
    (statusText && statusText === model.armNotices.get(targetKey)) ? 'notice' : 'ready';
  find('[data-plug-retry]').setAttribute('aria-disabled', String(Boolean(model.request) || model.busy));
  find('[data-plug-open-setup]').setAttribute('aria-disabled', String(Boolean(model.busy)));
  find('[data-plug-retry]').hidden = uncertain || (!model.error && !(linked && statusKey(model, linked) === 'stale'));
  find('[data-plug-open-setup]').hidden = !(!model.error && model.snapshot?.available && !linked && (!model.snapshot.plugs.length || !plugs.length));
  find('[data-plug-target-control]').hidden = !(linked || (model.snapshot && info.reason !== 'empty' && info.reason !== 'unsaved'));
  setText(find('[data-plug-target-name]'), targetLabel);
  setText(find('[data-plug-hours]'), info.hours);
  find('[data-plug-picker]').hidden = Boolean(linked) || !plugs.length;
  const select = paintChoices(model, panel, plugs, model.snapshot?.plugs || []);
  const needsTz = info.kind !== 'steady';
  const canArm = !linked && plugs.length > 0 && !model.stale && info.armable && info.clean && (!needsTz || Boolean(model.snapshot?.timezone))
    && !model.armConflicts.has(key) && !model.ctx.deps?.hasPendingSettingsWrite?.(model.scope.terrarium);
  select.disabled = model.busy || !canArm;
  select.setAttribute('aria-label', `Registered plug for ${targetLabel}${info.hours ? `, ${info.hours}` : ''}`);
  const toggle = find('[data-plug-toggle]');
  toggle.checked = Boolean(linked);
  toggle.setAttribute('aria-disabled', String(model.busy || (linked ? linked.status === 'stop_pending' : !canArm)));
  toggle.setAttribute('aria-label', `Smart Plug Sync for ${targetLabel}${info.hours ? `, ${info.hours}` : ''}`);
  const steadyWrap = find('[data-plug-steady-control]');
  if (steadyWrap) {
    const showSteady = Boolean(linked && linked.kind === 'steady' && linked.status !== 'stop_pending');
    steadyWrap.hidden = !showSteady;
    if (showSteady) {
      const steadyToggle = find('[data-plug-steady-toggle]');
      const steadySummary = find('[data-plug-steady-summary]');
      const disabledSteady = model.busy || model.stale || statusKey(model, linked) !== 'synced' || Boolean(linked.override);
      steadyToggle.closest('label').hidden = uncertain || typeof linked.desiredOutput !== 'boolean';
      steadyToggle.checked = linked.desiredOutput === true;
      steadyToggle.setAttribute('aria-disabled', String(disabledSteady));
      setText(steadySummary, relaySummary(model, linked));
    }
  }
  const help = find('[data-plug-help]');
  setText(help, uncertain ? '' : targetHelp(model, targetKey, linked, info, plugs));
  help.hidden = !help.textContent;
  const status = find('[data-plug-status]');
  status.hidden = !linked;
  if (linked) renderBinding(status, model, linked, plugName(model.snapshot, linked.plugId));
  const controlBox = find('[data-plug-target-control]');
  if (controlBox) {
    let telemetryEl = controlBox.querySelector('[data-plug-telemetry]');
    if (!telemetryEl) {
      telemetryEl = Object.assign(controlBox.ownerDocument.createElement('div'), { className: 'smart-plug-telemetry', hidden: true });
      telemetryEl.dataset.plugTelemetry = '';
      controlBox.append(telemetryEl);
    }
    let overrideEl = controlBox.querySelector('[data-plug-override]');
    if (!overrideEl) {
      overrideEl = Object.assign(controlBox.ownerDocument.createElement('div'), { className: 'smart-plug-override', hidden: true });
      overrideEl.dataset.plugOverride = '';
      controlBox.append(overrideEl);
    }
    if (linked) {
      const linkedPlug = model.snapshot?.plugs?.find(item => item.id === linked.plugId) || null;
      const tempUnit = model.ctx?.state?.currentConfig?.temperatureUnit;
      renderPlugTelemetryBlock(telemetryEl, linkedPlug, { tempUnit, showDisclaimer: true });
      const status = statusKey(model, linked);
      markHistoricalReading(telemetryEl, status !== 'synced');
      if (uncertain) {
        // The POST might never have reached Gaia. Keep the last reported override
        // visible without a live countdown or controls for an unconfirmed schedule.
        overrideEl.hidden = !linked.override;
        setText(overrideEl, unverifiedOverride(linked.override));
        return;
      }
      // The last snapshot can still be synced while a save, stop or cancellation
      // awaits readback. Use the same pending state for the countdown and its badge.
      const awaitingReadback = ['checking', 'stopping', 'pending'].includes(status);
      renderOverridePanel(overrideEl, {
        binding: awaitingReadback && linked.status === 'synced' ? { ...linked, status: 'pending' } : linked,
        targetLabel,
        hardwareType: info.hardwareType || null,
        timezone: model.snapshot?.timezone || null,
        busy: model.busy || status === 'checking',
        stale: (model.stale && !linked.override) || status === 'stale',
        hasElectricalFault: Boolean(linkedPlug?.telemetry?.errors?.length),
        errorText: model.overrideErrors?.get(targetKey) || ''
      });
    } else {
      renderPlugTelemetryBlock(telemetryEl, null);
      overrideEl.hidden = true;
      overrideEl.replaceChildren();
    }
  }
}

function paintHardwarePanels(model) {
  const section = model.doc?.getElementById('settings-environmental-hardware-section');
  if (!section || section.hidden) return;
  for (const panel of section.querySelectorAll('section[data-hw-plug-panel]')) {
    const targetKey = panel.dataset.plugTarget;
    const cardId = cardIdFromHardwareTarget(targetKey);
    if (!cardId) continue;
    const info = hardwareCardInfo(model, cardId);
    paintPanel(model, panel, targetKey, info.label, info);
  }
}

export function paintPlugSync(model) {
  const linkedHw = matchingCardList(model) ? localBindings(model).filter(b => isHardwareTargetKey(b.target)).map(b => b.target) : [];
  updateHardwareCardLinkLocks(linkedHw);
  if (model.scope?.surface === 'setup') paintSetup(model);
  if (model.scope?.surface === 'schedules' && matchingBaseline(model, model.scope.terrarium)) {
    TARGETS.forEach(target => paintPanel(model, model.doc.getElementById(target.sectionId), target.key, target.label, scheduleInfo(model, target)));
    paintHardwarePanels(model);
  } else {
    model.el.pane.querySelectorAll('section[data-plug-target]').forEach(panel => clearPanel(model, panel));
  }
}

function clearPanel(model, panel) {
  // Only the legacy sections are reused when switching enclosures.
  if (!panel.hasAttribute('data-hw-plug-panel')) model.panelOwners.delete(panel);
  panel.hidden = true;
  for (const node of panel.querySelectorAll('[data-plug-target-status], [data-plug-help], [data-plug-status-label], [data-plug-status-detail], [data-plug-steady-summary], [data-plug-hours], [data-plug-target-name]')) setText(node, '');
  for (const toggle of panel.querySelectorAll('[data-plug-toggle], [data-plug-steady-toggle]')) {
    toggle.checked = false;
    toggle.setAttribute('aria-disabled', 'true');
  }
  const choice = panel.querySelector('[data-plug-choice]');
  if (choice) {
    model.choiceKeys.delete(choice);
    choice.replaceChildren();
    choice.disabled = true;
  }
  for (const node of panel.querySelectorAll('[data-plug-target-control], [data-plug-retry], [data-plug-open-setup], [data-plug-status], [data-plug-steady-control], [data-plug-override]')) node.hidden = true;
  panel.querySelector('[data-plug-override]')?.replaceChildren();
  renderPlugTelemetryBlock(panel.querySelector('[data-plug-telemetry]'), null);
}

export function clearPlugSyncView(model) {
  const { el } = model;
  updateHardwareCardLinkLocks([]);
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
  el.pane.querySelectorAll('section[data-plug-target]').forEach(panel => clearPanel(model, panel));
  model.inventoryKey = null;
  model.audit?.reset();
}
