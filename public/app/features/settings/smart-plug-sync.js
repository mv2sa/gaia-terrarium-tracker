import { experimentalFeatureEnabled, experimentalIdentityKey } from '../../core/experimental-access.js';
import { bindLiveValidityClearing, clearFieldValidity, validateFieldGroup } from '../../core/form-validation.js';
import { isHardwareTargetKey, cardIdFromHardwareTarget, hardwareTargetKey } from '../../domain/hardware-cards.js';
import { loadedBaselineForms } from './state.js';
import {
  SUPPORTED_MODEL, MAX_REGISTERED_PLUGS, STOP_NOW, TARGETS, conflictKey,
  clearPlugSyncView, scheduleInfo, hardwareCardInfo, localBindings,
  paintPlugSync, plugDisplayLabel, restoreInventoryFocus, matchingBaseline, matchingPanel, statusKey
} from './smart-plug-sync-view.js';
import {
  maxOverrideDurationSec, overrideConfirmCopy, updateVisibleOverrideCountdowns
} from './smart-plug-sync-override.js';
import { createSmartPlugAuditController } from './smart-plug-sync-audit.js';

const API = '/api/smart-plug-sync';
const POLL_INTERVAL = 8000;
const REQUEST_TIMEOUT = 15000;
const BINDING_STATUSES = new Set(['pending', 'synced', 'attention', 'stop_pending']);
const BINDING_KINDS = new Set(['schedule', 'steady', 'trigger', 'timer_and_trigger']);
const controllers = new WeakMap();
const READ_FAILURE = 'Couldn’t load plug status. Refresh to check before making changes.';
const ARM_FAILURE = 'Couldn’t confirm the link. Refresh plug status before trying again.';
const ARM_INELIGIBLE = 'This schedule can’t be linked. Update and save the daily cycles, then confirm again.';
const STOP_FAILURE = `Couldn’t confirm the stop. Refresh plug status before trying again. ${STOP_NOW}`;
const STEADY_FAILURE = 'Couldn’t confirm the relay change. Refresh plug status before trying again.';
const REGISTER_REFUSALS = {
  '400:SMART_PLUG_SYNC_INVALID': 'Check the plug name, private IPv4 address, and device password.',
  '400:SMART_PLUG_SYNC_AUTH_REQUIRED': 'Turn on local device authentication in the Shelly web interface first, then try again.',
  '400:SMART_PLUG_SYNC_UNSUPPORTED_DEVICE': 'Only Shelly Plug US Gen4 (S4PL-00116US) is supported. Verify the device model and address.',
  '400:SMART_PLUG_SYNC_AUTH_FAILED': 'The plug rejected the device password. Re-enter the password and try again.',
  '403:SMART_PLUG_SYNC_HOST_NOT_ALLOWED': 'This address isn’t allowed by the server’s bench-host setting.',
  '409:SMART_PLUG_SYNC_CONFLICT': 'A plug with this name, IP address, or device identity is already registered.',
  '409:SMART_PLUG_SYNC_PLUG_LIMIT': `Up to ${MAX_REGISTERED_PLUGS} plugs can be registered. Remove an unused plug before adding another.`,
  '409:SMART_PLUG_SYNC_BUSY': 'Smart Plug Sync is busy. Wait a moment, re-enter the password, and try again.',
  '502:SMART_PLUG_SYNC_DEVICE_UNREACHABLE': 'Couldn’t reach a Shelly plug at that address. Check power, Wi-Fi, and the local IPv4 address.'
};
const REGISTER_FORBIDDEN = 'Your Owner session could not be verified. Refresh plug status before retrying.';
const REGISTER_FAILURE = 'Couldn’t confirm registration. Refresh to check the plug list, then re-enter the password if you retry.';
const REMOVE_BUSY = 'Smart Plug Sync is busy. Wait a moment and try again.';
const REMOVE_ACTIVE = 'Stop the linked schedule and wait for confirmation before removing this plug.';
const REMOVE_NOT_FOUND = 'This plug is no longer registered. Refresh plug status to check.';
const REMOVE_FAILURE = 'Couldn’t confirm plug removal. Refresh plug status to check.';
const OVERRIDE_FAILURE = 'Couldn’t confirm the temporary override. Refresh plug status before trying again.';
const OVERRIDE_CANCEL_FAILURE = 'Couldn’t confirm cancelling the override. Refresh plug status before trying again.';
const PROBE_FAILURE = 'Couldn’t check plug health right now. Refresh plug status before retrying.';
const ERROR_CODE_STATUSES = {
  arm: new Set([400, 409]),
  steady: new Set([400, 404, 409]),
  overrideStart: new Set([400, 404, 409]),
  overrideCancel: new Set([400, 404, 409]),
  probe: new Set([400, 404, 409]),
  register: new Set([400, 403, 409, 502]),
  remove: new Set([404, 409])
};

function verifiedTimezone(value) {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9_+./-]*$/i.test(value)) return null;
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return value;
  } catch { return null; }
}

function verifiedSnapshot(source) {
  if (typeof source?.available !== 'boolean' || !Array.isArray(source?.plugs)) throw new Error('Plug status unavailable');
  const plugs = source.plugs.map(plug => {
    if (typeof plug?.id !== 'string' || !plug.id || typeof plug.name !== 'string' || !plug.name || plug.model !== SUPPORTED_MODEL) {
      throw new Error('Plug list unavailable');
    }
    const item = { id: plug.id, name: plug.name, model: plug.model };
    if (plug.health && typeof plug.health === 'object') item.health = { ...plug.health };
    if (plug.telemetry && typeof plug.telemetry === 'object') {
      item.telemetry = { ...plug.telemetry, errors: Array.isArray(plug.telemetry.errors) ? [...plug.telemetry.errors] : [] };
    } else if (plug.telemetry === null) {
      item.telemetry = null;
    }
    return item;
  });
  if (new Set(plugs.map(plug => plug.id)).size !== plugs.length) throw new Error('Plug list unavailable');
  const timezone = verifiedTimezone(source.timezone);
  if (!Array.isArray(source.bindings)) throw new Error('Plug binding unavailable');
  const usedPlugs = new Set(), usedTargets = new Set(), usedIds = new Set();
  const bindings = source.bindings.map(binding => {
    const { id, terrariumId, target, plugId, status } = binding || {};
    const key = conflictKey(terrariumId, target);
    const targetOk = TARGETS.some(item => item.key === target) || isHardwareTargetKey(target);
    const kind = binding?.kind || 'schedule';
    if (typeof id !== 'string' || !id.trim() || usedIds.has(id) || typeof terrariumId !== 'string' || !terrariumId.trim() || !targetOk
      || !plugs.some(plug => plug.id === plugId) || !BINDING_STATUSES.has(status) || !BINDING_KINDS.has(kind)
      || usedPlugs.has(plugId) || usedTargets.has(key)) throw new Error('Plug binding unavailable');
    usedPlugs.add(plugId); usedTargets.add(key); usedIds.add(id);
    const ov = binding.override && typeof binding.override === 'object' &&
      typeof binding.override.id === 'string' && typeof binding.override.output === 'boolean' &&
      Number.isFinite(binding.override.expiresAtMs)
      ? { ...binding.override }
      : null;
    return {
      id, terrariumId, target, plugId, status, kind,
      ...(typeof binding.output === 'boolean' ? { output: binding.output } : {}),
      ...(typeof binding.desiredOutput === 'boolean' ? { desiredOutput: binding.desiredOutput } : {}),
      ...(binding.triggerState && typeof binding.triggerState === 'object' ? { triggerState: binding.triggerState } : {}),
      ...(ov ? { override: ov } : {}),
      hostPolicyBlocked: status === 'attention' && binding.reason === 'host-policy',
      uncertain: status === 'attention' && binding.reason === 'unknown-mutation',
      legacyBinding: status === 'attention' && binding.reason === 'legacy-binding',
      featureDisabled: status === 'attention' && binding.reason === 'feature-disabled',
      overrideInterrupted: status === 'attention' && binding.reason === 'external-override-interrupted'
    };
  });
  return { available: source.available, timezone, plugs, bindings };
}

function hasAdmission(model) {
  return !model.pageHidden && model.doc.visibilityState !== 'hidden'
    && experimentalFeatureEnabled(model.ctx, 'smart_plug_sync');
}

function visibleScope(model, admitted = hasAdmission(model)) {
  const { ctx, el } = model;
  const terrarium = ctx.state.activeTerrarium;
  if (!admitted || !el.pane.classList.contains('active') || el.pane.hidden || !terrarium) return null;
  const visible = element => element && !element.closest('[hidden]');
  const hwSection = model.doc.getElementById('settings-environmental-hardware-section');
  const hwVisible = visible(hwSection) && !hwSection.classList.contains('collapsed');
  const legacyVisible = TARGETS.some(target => {
    const parent = model.doc.getElementById(target.parentId);
    return visible(parent) && !parent.classList.contains('collapsed');
  });
  const surface = visible(el.setup) ? 'setup' : (hwVisible || legacyVisible) ? 'schedules' : null;
  if (!surface || (surface === 'schedules' && !matchingBaseline(model, terrarium))) return null;
  return { surface, terrarium, key: JSON.stringify([surface, terrarium, ctx.state.evidenceEpoch, experimentalIdentityKey(ctx)]) };
}

function current(model, scope) {
  return scope && model.scope === scope && visibleScope(model)?.key === scope.key;
}

function clearTimer(model) {
  model.win.clearTimeout(model.timer);
  model.timer = undefined;
}

function clearCountdown(model) {
  model.win.clearInterval(model.countdownTimer);
  model.countdownTimer = undefined;
}

function syncCountdown(model) {
  const hasOverride = Boolean(model.snapshot?.bindings?.some(b => b.override) && current(model, model.scope));
  if (!hasOverride) {
    clearCountdown(model);
    return;
  }
  if (model.countdownTimer !== undefined) return;
  model.countdownTimer = model.win.setInterval(() => {
    if (!current(model, model.scope) || !updateVisibleOverrideCountdowns(model.el.pane)) {
      clearCountdown(model);
    }
  }, 1000);
}

function cancelRequest(model) {
  const request = model.request;
  model.request = null;
  if (request) {
    if (request.meta?.target) {
      const prior = model.observations.get(conflictKey(request.scope.terrarium, request.meta.target));
      if (prior) prior.awaiting = true;
    }
    model.win.clearTimeout(request.timeout);
    request.controller.abort();
  }
}

function resetScope(model, scope) {
  clearTimer(model);
  clearCountdown(model);
  cancelRequest(model);
  const identity = experimentalIdentityKey(model.ctx);
  if (model.identity !== identity) model.observations.clear();
  Object.assign(model, { scope, identity, snapshot: null, busy: false, dialog: null, stale: false, error: '',
    registerError: false, registerStatus: '', inventoryError: false, inventoryStatus: '', removedPlugId: null,
    scheduleChecking: new Set(), failedTargets: new Map(), globalFailure: '', refreshAfterWrite: false });
  model.el.register.querySelectorAll('input').forEach(clearFieldValidity);
  model.armNotices.clear();
  model.overrideErrors.clear();
  clearPlugSyncView(model);
}

function poll(model) {
  clearTimer(model);
  const scope = model.scope;
  if (!current(model, scope) || !model.snapshot) return;
  if (!model.snapshot.bindings.length && !(scope.surface === 'setup' && model.snapshot.plugs.length)) return;
  model.timer = model.win.setTimeout(() => {
    if (!current(model, scope)) return;
    if (model.busy || model.request) poll(model);
    else void readStatus(model);
  }, POLL_INTERVAL);
}

function fail(model, kind, status, code, scope, meta, extra = null) {
  if (kind === 'arm') {
    if (status === 400 && code === 'SMART_PLUG_SYNC_TIMING_INELIGIBLE') { model.armNotices.set(meta?.target, ARM_INELIGIBLE); return; }
    if (status === 409 && code === 'SMART_PLUG_SYNC_TIMING_CHANGED') {
      model.armConflicts.add(conflictKey(scope.terrarium, meta?.target));
      return;
    }
  }
  if (kind === 'overrideStart') {
    if (status === 409 && code === 'SMART_PLUG_SYNC_COOLDOWN') {
      model.overrideErrors.set(meta?.target, 'Override ON declined. Wait for the current run and cooldown to finish.');
      return;
    }
    if (status === 409 && code === 'SMART_PLUG_SYNC_NEAR_EDGE') {
      const cap = Number.isInteger(extra?.maxAllowedSec) && extra.maxAllowedSec > 0
        ? ` Choose at most ${extra.maxAllowedSec} seconds before the next scheduled switch.`
        : ' Wait until after the upcoming scheduled transition.';
      model.overrideErrors.set(meta?.target, `This override crosses or sits too close to a scheduled transition.${cap}`);
      return;
    }
    if (status === 409 && code === 'SMART_PLUG_SYNC_PLUG_FAULT') {
      model.overrideErrors.set(meta?.target, 'Override ON is blocked while the plug reports an active electrical fault.');
      return;
    }
    if (status === 400 && code === 'SMART_PLUG_SYNC_INVALID') {
      model.overrideErrors.set(meta?.target, 'Choose a valid override action and duration within this load’s limit.');
      return;
    }
  }
  if (kind === 'probe') {
    model.inventoryError = true;
    model.inventoryStatus = PROBE_FAILURE;
    return;
  }
  if (kind === 'register') {
    const refusal = REGISTER_REFUSALS[`${status}:${code}`];
    model.registerError = true;
    if (refusal) { model.registerStatus = refusal; return; }
    model.stale = true;
    model.registerStatus = status === 403 && code === 'SMART_PLUG_SYNC_FORBIDDEN' ? REGISTER_FORBIDDEN : REGISTER_FAILURE;
    model.globalFailure = model.registerStatus;
    return;
  }
  if (kind === 'remove') {
    model.inventoryError = true;
    if (status === 409 && code === 'SMART_PLUG_SYNC_BUSY') { model.inventoryStatus = REMOVE_BUSY; return; }
    model.stale = true;
    model.inventoryStatus = status === 409 && code === 'SMART_PLUG_SYNC_ACTIVE' ? REMOVE_ACTIVE
      : status === 404 && code === 'SMART_PLUG_SYNC_NOT_FOUND' ? REMOVE_NOT_FOUND : REMOVE_FAILURE;
    model.globalFailure = model.inventoryStatus;
    return;
  }
  model.stale = true;
  model.error = {
    read: READ_FAILURE, arm: ARM_FAILURE, stop: STOP_FAILURE, steady: STEADY_FAILURE,
    overrideStart: OVERRIDE_FAILURE, overrideCancel: OVERRIDE_CANCEL_FAILURE
  }[kind] || READ_FAILURE;
  if (meta?.target) {
    const key = conflictKey(scope.terrarium, meta.target);
    model.failedTargets.set(key, model.error);
    const prior = model.observations.get(key);
    if (prior) prior.awaiting = true;
  } else {
    model.globalFailure = model.error;
    for (const binding of model.snapshot?.bindings || []) {
      if (binding.kind === 'steady') model.observations.get(conflictKey(binding.terrariumId, binding.target)).awaiting = true;
    }
  }
}

function finish(model, slot) {
  if (model.request !== slot) return;
  model.win.clearTimeout(slot.timeout);
  model.request = null;
  model.busy = Boolean(model.dialog);
  if (!current(model, slot.scope)) return;
  paintPlugSync(model);
  model.audit?.paint();
  syncCountdown(model);
  if (slot.kind === 'remove') restoreInventoryFocus(model, slot.meta?.plugId);
  if (model.refreshAfterWrite) {
    model.refreshAfterWrite = false;
    void readStatus(model);
  } else {
    poll(model);
  }
}

// Status responses include cached readings. Compare only server sample times,
// never the browser's clock. A sibling mutation is not a readback for this plug.
function recordObservations(model, kind, snapshot) {
  const next = new Map();
  for (const binding of snapshot.bindings) {
    const { id, plugId, terrariumId, target, output, desiredOutput, override, status } = binding;
    const key = conflictKey(terrariumId, target);
    const prior = model.observations.get(key);
    const observation = prior?.id === id && prior.plugId === plugId ? prior : { id, plugId, sample: 0 };
    const { telemetry, health } = snapshot.plugs.find(plug => plug.id === plugId);
    const sampled = telemetry?.sampledAtMs;
    const verified = status === 'synced' && typeof output === 'boolean' &&
      (override ? override.state === 'active' && !override.overdue && output === override.output
        : binding.kind !== 'steady' || output === desiredOutput);
    const healthy = snapshot.available && Number.isFinite(sampled) && sampled > 0 && health?.reachability === 'reachable' &&
      !health.consecutiveFailures && !health.hasElectricalFault && !telemetry.errors.length && telemetry.output === output &&
      (health.lastCheckedMs == null || health.lastCheckedMs === sampled) && (health.lastSeenMs == null || health.lastSeenMs === sampled);
    const conflicting = status === 'synced' && (health || telemetry || observation.sample) &&
      (!healthy || sampled < observation.sample || (sampled === observation.sample && !override &&
        typeof observation.last === 'boolean' && observation.last !== output));
    if (model.uncertainSchedules.has(key) || (binding.kind === 'steady' && (status === 'pending' || conflicting))) observation.awaiting = true;
    else if (kind === 'read' && verified && healthy && sampled > observation.sample) observation.awaiting = false;
    if (verified && !observation.awaiting && !override && binding.kind === 'steady') observation.last = output;
    if (Number.isFinite(sampled)) observation.sample = Math.max(observation.sample, sampled);
    next.set(key, observation);
  }
  model.observations = next;
  for (const key of model.failedTargets.keys()) {
    if (!next.get(key)?.awaiting) model.failedTargets.delete(key);
  }
}

function accept(model, kind, snapshot, meta) {
  if (kind === 'steady' && !snapshot.bindings.some(binding => binding.id === meta.bindingId &&
      binding.terrariumId === model.scope.terrarium && binding.target === meta.target &&
      binding.kind === 'steady' && binding.desiredOutput === meta.output)) {
    fail(model, kind, undefined, undefined, model.scope, meta);
    return;
  }
  recordObservations(model, kind, snapshot);
  model.snapshot = snapshot;
  model.stale = false;
  model.globalFailure = '';
  model.error = '';
  if (kind === 'read') model.scheduleChecking.clear();
  if (kind === 'overrideStart' || kind === 'overrideCancel') model.overrideErrors.delete(meta?.target);
  if (kind === 'remove') {
    model.inventoryStatus = 'Plug removed.';
    model.inventoryError = false;
    model.removedPlugId = meta?.plugId || null;
  } else if (kind === 'probe') {
    model.inventoryStatus = 'Plug health readback updated.';
    model.inventoryError = false;
  } else {
    model.inventoryStatus = '';
    model.inventoryError = false;
  }
  if (kind === 'register') {
    model.el.register.reset();
    model.registerStatus = 'Plug registered. To link it, open Environmental Setup and turn on Smart Plug Sync for a saved schedule.';
    model.registerError = false;
  }
}

async function request(model, kind, path, method, body, meta) {
  const scope = model.scope;
  if (!current(model, scope)) return;
  clearTimer(model);
  cancelRequest(model);
  const controller = new AbortController();
  const slot = { scope, controller, kind, meta };
  model.request = slot;
  model.busy = kind !== 'read';
  if (kind === 'arm') model.armNotices.delete(meta?.target);
  const active = () => model.request === slot && current(model, scope);
  slot.timeout = model.win.setTimeout(() => {
    if (active()) fail(model, kind, undefined, undefined, scope, meta);
    controller.abort();
    finish(model, slot);
  }, REQUEST_TIMEOUT);
  paintPlugSync(model);
  try {
    const options = { method, cache: 'no-store', signal: controller.signal };
    if (body) Object.assign(options, { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const fetchImpl = model.ctx.deps?.fetch || model.win.fetch.bind(model.win);
    const response = await fetchImpl(path, options);
    if (!active()) return;
    if (!response?.ok) {
      const status = response?.status;
      let code;
      let errPayload = null;
      if (ERROR_CODE_STATUSES[kind]?.has(status)) {
        errPayload = (await response.json?.().catch(() => null)) || null;
        code = errPayload?.code;
        if (!active()) return;
      }
      fail(model, kind, status, code, scope, meta, errPayload);
      return;
    }
    const payload = await response.json();
    if (active()) accept(model, kind, verifiedSnapshot(payload), meta);
  } catch {
    if (active()) fail(model, kind, undefined, undefined, scope, meta);
  } finally {
    finish(model, slot);
  }
}

function readStatus(model) {
  if (model.busy || model.request?.kind === 'read') return;
  return request(model, 'read', API, 'GET');
}

function registrationMessage(field) {
  if (!field.matches('input:not(:disabled)')) return null;
  if (field.id.endsWith('-name')) return !field.value.trim() ? 'Enter a name for this plug.' : validRegistrationText(field.value.trim(), 64)
    ? '' : 'Use at most 64 characters without control characters.';
  if (field.id.endsWith('-password')) return !field.value ? 'Enter the device password.' : validRegistrationText(field.value, 128)
    ? '' : 'Use at most 128 characters without control characters.';
  const parts = field.value.trim().split('.');
  if (parts.length !== 4 || !parts.every(part => /^(?:0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255)) {
    return 'Enter a local IPv4 address, such as 192.168.1.50.';
  }
  const [a, b] = parts.map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
    ? '' : 'Use a private on-network IPv4 address.';
}

const validRegistrationText = (value, max) => value.length <= max && !Array.from(value).some(character => {
  const code = character.charCodeAt(0);
  return code < 32 || code === 127;
});

function register(model) {
  if (!current(model, model.scope) || model.scope.surface !== 'setup' || model.busy || model.stale || !model.snapshot?.available) return;
  const fields = model.el.register.querySelectorAll('input');
  const [name, address, password] = fields;
  if (!validateFieldGroup(fields, registrationMessage).ok) return;
  const detail = { name: name.value.trim(), address: address.value.trim(), password: password.value };
  password.value = '';
  model.inventoryStatus = '';
  model.inventoryError = false;
  model.registerStatus = 'Registering plug…';
  model.registerError = false;
  void request(model, 'register', `${API}/plugs`, 'POST', detail);
}

function removablePlug(model, plugId) {
  if (model.stale || !model.snapshot || model.snapshot.bindings.some(binding => binding.plugId === plugId)) return null;
  return model.snapshot.plugs.find(item => item.id === plugId) || null;
}

async function removePlug(model, plugId) {
  const scope = model.scope;
  const confirm = model.ctx.deps?.showConfirmDialog;
  if (!current(model, scope) || scope.surface !== 'setup' || model.busy || !confirm) return;
  const plug = removablePlug(model, plugId);
  if (!plug) return;
  const dialog = {};
  model.dialog = dialog;
  model.busy = true;
  paintPlugSync(model);
  const label = plugDisplayLabel(plug, model.snapshot?.plugs);
  const approved = await confirm({
    title: 'Remove registered plug?',
    confirmLabel: 'Remove plug',
    variant: 'danger',
    message: `Remove “${label}” from Gaia? Its saved local address and password will be deleted from this server. Settings on the plug itself will not change.`
  }).catch(() => false);
  if (model.dialog !== dialog || !current(model, scope)) return;
  model.dialog = null;
  model.busy = false;
  if (approved && removablePlug(model, plugId)) {
    model.inventoryStatus = 'Removing plug…';
    model.inventoryError = false;
    void request(model, 'remove', `${API}/plugs`, 'DELETE', { plugId }, { plugId });
    restoreInventoryFocus(model, plugId);
  } else {
    paintPlugSync(model);
    restoreInventoryFocus(model, plugId);
    poll(model);
  }
}

function canFocusRegisterName(model) {
  const { el } = model;
  return Boolean(el.registerName && !el.setup.hidden && !el.setup.closest('[hidden]')
    && !el.register.hidden && !el.registerFields.disabled && !el.registerName.disabled);
}

async function openSetupFromFans(model, button) {
  if (model.busy || button?.getAttribute('aria-disabled') === 'true') return;
  const switched = await model.ctx.deps?.switchSettingsSubPage?.('setup-hardware', { syncUrl: true, replaceUrl: false });
  if (!switched || !hasAdmission(model)) return;
  (canFocusRegisterName(model) ? model.el.registerName : model.el.setupHeading)?.focus();
}

function bindingPath(scope) {
  return `${API}/binding?${new URLSearchParams({ terrarium: scope.terrarium })}`;
}

// Keep the rendered owner and original nodes across confirmation. A newly
// hydrated row can have exactly the same IDs and values as the old one.
function scheduleGuard(model, control, target) {
  const panel = control.closest('section[data-plug-target]');
  const owner = model.panelOwners.get(panel);
  const legacy = TARGETS.find(item => item.key === target);
  const container = () => legacy ? model.doc.getElementById(legacy.tableId) : panel?.closest('[data-hw-card]');
  const rows = () => Array.from(container()?.querySelectorAll(legacy ? 'tbody tr' : '[data-hw-timer-row], [data-hw-trigger-row]') || []);
  const original = rows();
  return () => {
    if (!owner || !current(model, owner.scope) || owner.baseline !== model.ctx.state.currentBaseline ||
        !matchingPanel(model, panel, target) || !panel.contains(control) || control.closest('[hidden]')) return false;
    const binding = localBindings(model).find(item => item.target === target);
    const latest = rows();
    return owner.bindingId === binding?.id && original.length === latest.length && original.every((row, i) => row === latest[i]);
  };
}

function stop(model, target, bindingId) {
  const scope = model.scope;
  const binding = localBindings(model).find(item => item.target === target && item.id === bindingId);
  if (!current(model, scope) || model.busy || !binding || binding.status === 'stop_pending') return;
  void request(model, 'stop', bindingPath(scope), 'DELETE', { target, bindingId: binding.id }, { target, bindingId: binding.id });
}

function overridePath(scope) {
  return `${API}/override?${new URLSearchParams({ terrarium: scope.terrarium })}`;
}

function probePlug(model, plugId) {
  if (!current(model, model.scope) || model.scope.surface !== 'setup' || model.busy || model.stale || !model.snapshot?.available) return;
  model.inventoryStatus = 'Checking plug health…';
  model.inventoryError = false;
  void request(model, 'probe', `${API}/plugs/probe`, 'POST', { plugId }, { plugId });
}

async function startOverride(model, button) {
  const scope = model.scope;
  const confirm = model.ctx.deps?.showConfirmDialog;
  if (!current(model, scope) || scope.surface !== 'schedules' || model.busy || model.stale || !confirm) return;
  const panel = button.closest('section[data-plug-target]');
  const target = button.dataset.plugTarget;
  const bindingId = button.dataset.plugBindingId;
  const hardwareType = button.dataset.plugHardwareType || null;
  const binding = localBindings(model).find(item => item.target === target && item.id === bindingId);
  const eligible = scheduleGuard(model, button, target);
  if (!eligible() || !binding || statusKey(model, binding) !== 'synced' || binding.override) return;
  const output = panel.querySelector('[data-plug-override-action]')?.value === 'true';
  const durChoice = panel.querySelector('[data-plug-override-duration]')?.value || '';
  const rawSec = durChoice === 'custom'
    ? Number(panel.querySelector('[data-plug-override-custom]')?.value)
    : Number(durChoice);
  const maxSec = maxOverrideDurationSec({ target, hardwareType, output });
  if (!Number.isInteger(rawSec) || rawSec < 10 || rawSec > maxSec) {
    model.overrideErrors.set(target, `Enter a whole number of seconds between 10 and ${maxSec}.`);
    paintPlugSync(model);
    return;
  }
  model.overrideErrors.delete(target);
  const plug = model.snapshot?.plugs?.find(item => item.id === binding.plugId);
  const plugLabel = plug ? plugDisplayLabel(plug, model.snapshot.plugs) : 'Registered plug';
  const targetLabel = panel.querySelector('[data-plug-target-name]')?.textContent || target;
  const dialog = {};
  model.dialog = dialog;
  model.busy = true;
  paintPlugSync(model);
  const copy = overrideConfirmCopy({
    plugLabel, targetLabel, target, hardwareType, output,
    durationSec: rawSec, expiresAtMs: Date.now() + rawSec * 1000, timezone: model.snapshot?.timezone || null
  });
  const approved = await confirm(copy).catch(() => false);
  if (model.dialog !== dialog) return;
  model.dialog = null;
  model.busy = false;
  if (!current(model, scope)) return syncSmartPlugSync(model.ctx);
  const latest = localBindings(model).find(item => item.target === target && item.id === bindingId);
  const device = model.snapshot?.plugs.find(item => item.id === binding.plugId);
  if (approved && eligible() && !model.stale && latest?.plugId === binding.plugId && latest.kind === binding.kind &&
      latest.desiredOutput === binding.desiredOutput && statusKey(model, latest) === 'synced' && !latest.override &&
      !(output && (device?.health?.hasElectricalFault || device?.telemetry?.errors.length))) {
    void request(model, 'overrideStart', overridePath(scope), 'POST',
      { target, bindingId: binding.id, output, durationSec: rawSec }, { target, bindingId: binding.id });
  } else {
    paintPlugSync(model);
    poll(model);
  }
}

function cancelOverride(model, button) {
  const scope = model.scope;
  const target = button.dataset.plugTarget;
  const bindingId = button.dataset.plugBindingId;
  const overrideId = button.dataset.plugOverrideId;
  const binding = localBindings(model).find(item => item.target === target && item.id === bindingId);
  if (model.busy || !overrideId || binding?.override?.id !== overrideId || !scheduleGuard(model, button, target)()) return;
  void request(model, 'overrideCancel', overridePath(scope), 'DELETE',
    { target, bindingId, overrideId }, { target, bindingId });
}

async function openAuditForPlug(model, plugId) {
  if (model.busy) return;
  const switched = await model.ctx.deps?.switchSettingsSubPage?.('setup-hardware', { syncUrl: true, replaceUrl: false });
  if (!switched || !hasAdmission(model)) return;
  model.audit?.openForPlug(plugId);
}

function setSteadyOutput(model, target, output) {
  const scope = model.scope;
  const binding = localBindings(model).find(item => item.target === target && item.kind === 'steady');
  if (!current(model, scope) || model.busy || model.stale || !binding || statusKey(model, binding) !== 'synced' || binding.override) return;
  void request(model, 'steady', bindingPath(scope), 'PATCH', { target, bindingId: binding.id, output }, { target, bindingId: binding.id, output });
}

function armCandidate(model, key, plugId) {
  const cardId = cardIdFromHardwareTarget(key);
  const legacyTarget = cardId ? null : TARGETS.find(item => item.key === key);
  if ((!legacyTarget && !cardId) || model.stale || !model.snapshot?.available
    || model.snapshot.bindings.some(binding => binding.plugId === plugId || (binding.terrariumId === model.scope.terrarium && binding.target === key))
    || model.uncertainSchedules.has(conflictKey(model.scope.terrarium, key))
    || model.armConflicts.has(conflictKey(model.scope.terrarium, key)) || model.ctx.deps?.hasPendingSettingsWrite?.(model.scope.terrarium)) return null;
  const plug = model.snapshot.plugs.find(item => item.id === plugId);
  if (!plug) return null;
  const info = cardId ? hardwareCardInfo(model, cardId) : scheduleInfo(model, legacyTarget);
  if (!info.armable || !info.clean) return null;
  if (info.kind !== 'steady' && !model.snapshot.timezone) return null;
  const label = cardId ? info.label : legacyTarget.label;
  return {
    target: key, label, kind: info.kind, hours: info.hours, plug,
    expectedSchedule: info.expectedSchedule,
    expectedSteady: info.expectedSteady,
    expectedTrigger: info.expectedTrigger
  };
}

async function arm(model, target, plugId, eligible) {
  const scope = model.scope;
  const confirm = model.ctx.deps?.showConfirmDialog;
  if (!current(model, scope) || scope.surface !== 'schedules' || model.busy || !confirm) return;
  const candidate = armCandidate(model, target, plugId);
  if (!candidate) return;
  const dialog = {};
  model.dialog = dialog; model.busy = true;
  paintPlugSync(model);
  const plugLabel = plugDisplayLabel(candidate.plug, model.snapshot?.plugs);
  const message = candidate.kind === 'steady'
    ? `${plugLabel} will link to ${candidate.label} in Always On mode (0 schedule jobs). Gaia requests Off on the first sync unless you switch Power On. Stopping a link before its first sync can release it without verifying the relay.`
    : candidate.kind === 'timer_and_trigger'
      ? `${plugLabel} will link to ${candidate.label} (${candidate.hours}, ${candidate.expectedTrigger.timezone}). ${
        candidate.expectedTrigger.precedence === 'timer_plus_override'
          ? 'The plug turns on during these hours even offline. Sensors can also turn it on outside them with a countdown.'
          : 'Sensors can turn the plug on only during these hours. No autonomous schedule runs on the plug.'}`
    : candidate.kind === 'trigger'
      ? `${plugLabel} will link to ${candidate.label} (${candidate.hours}, ${candidate.expectedTrigger.timezone}) with bounded sensor-trigger actuation and hardware countdown auto-off.`
      : `${plugLabel} will follow ${candidate.label} (${candidate.hours}, ${candidate.expectedSchedule.timezone}). The bulb turns on inside the saved hours and off outside them. The last verified schedule can run while Gaia is offline.`;
  const approved = await confirm({
    title: 'Link a dedicated test bulb?', confirmLabel: 'Link bench plug', message,
    acknowledge: { label: 'Only a dedicated test bulb is connected, physically separate from any enclosure.' }
  }).catch(() => false);
  if (model.dialog !== dialog) return;
  model.dialog = null; model.busy = false;
  if (!current(model, scope)) return syncSmartPlugSync(model.ctx);
  const stillEligible = eligible() && armCandidate(model, target, plugId);
  if (approved && stillEligible && JSON.stringify(stillEligible) === JSON.stringify(candidate)) {
    const payload = { target, plugId, bulbOnly: true };
    if (candidate.kind === 'steady') payload.expectedSteady = candidate.expectedSteady;
    else if (candidate.kind === 'trigger' || candidate.kind === 'timer_and_trigger') payload.expectedTrigger = candidate.expectedTrigger;
    else payload.expectedSchedule = candidate.expectedSchedule;
    void request(model, 'arm', bindingPath(scope), 'PUT', payload, { target });
  } else { paintPlugSync(model); poll(model); }
}

function toggleTiming(model, control) {
  const panel = control.closest('section[data-plug-target]');
  const target = panel.dataset.plugTarget;
  const eligible = scheduleGuard(model, control, target);
  const link = control.checked;
  const binding = localBindings(model).find(item => item.target === target);
  control.checked = Boolean(binding);
  if (control.getAttribute('aria-disabled') === 'true' || link === control.checked || !eligible()) return;
  if (!link) { stop(model, target, binding.id); return; }
  const select = panel.querySelector('[data-plug-choice]');
  if (!select.value) select.focus();
  else void arm(model, target, select.value, eligible);
}

function toggleSteady(model, control) {
  const panel = control.closest('section[data-plug-target]');
  const target = panel.dataset.plugTarget;
  const nextOutput = control.checked;
  const binding = localBindings(model).find(item => item.target === target && item.kind === 'steady');
  control.checked = Boolean(binding?.desiredOutput);
  if (control.getAttribute('aria-disabled') === 'true' || !binding || nextOutput === control.checked || !scheduleGuard(model, control, target)()) return;
  setSteadyOutput(model, target, nextOutput);
}

export function syncSmartPlugSync(ctx) {
  const model = controllers.get(ctx);
  if (!model) return;
  const admitted = hasAdmission(model);
  model.el.setup.hidden = !admitted;
  const scope = visibleScope(model, admitted);
  const resumed = [];
  const loaded = loadedBaselineForms.get(model.doc.getElementById('baseline-form'));
  if (loaded && !loaded.uncertain && loaded.saved === ctx.state.currentBaseline && matchingBaseline(model, loaded.terrarium)) {
    for (const [key, held] of model.uncertainSchedules) {
      if (held.terrarium !== loaded.terrarium || held.original.has(loaded)) continue;
      model.uncertainSchedules.delete(key);
      resumed.push(key);
    }
  }
  if (model.scope?.key !== scope?.key) {
    resetScope(model, scope);
    if (scope) void readStatus(model);
  } else if (scope && resumed.length) {
    resumed.forEach(key => model.scheduleChecking.add(key));
    refreshSavedStatus(model);
  }
  paintPlugSync(model);
}

function changedTargets(terrarium, patch, previous) {
  const keys = new Set(Object.keys(patch.schedules || {}).map(target => conflictKey(terrarium, target)));
  if (patch.hardware) {
    const before = new Map(previous?.hardware?.map(card => [card.id, card]));
    const after = new Map(patch.hardware.map(card => [card.id, card]));
    for (const id of new Set([...before.keys(), ...after.keys()])) {
      if (JSON.stringify(before.get(id)) !== JSON.stringify(after.get(id))) keys.add(conflictKey(terrarium, hardwareTargetKey(id)));
    }
  }
  return keys;
}

// A lost save receipt can mean the server already changed the plug's intent.
// Keep the hold across tab and surface changes until a new baseline is bound.
export function smartPlugScheduleUncertain(ctx, terrarium, patch, previous) {
  const model = controllers.get(ctx);
  if (!model || !patch) return;
  const keys = changedTargets(terrarium, patch, previous);
  if (!keys.size) return;
  const form = loadedBaselineForms.get(model.doc.getElementById('baseline-form'));
  // Remember the editor generation without retaining another enclosure's baseline.
  const held = { terrarium, original: new WeakSet(form ? [form] : []) };
  for (const key of keys) {
    model.uncertainSchedules.set(key, held);
    const prior = model.observations.get(key);
    if (prior) prior.awaiting = true;
  }
  if (model.request?.kind === 'read') {
    cancelRequest(model);
    if (!model.snapshot) void readStatus(model);
  }
  paintPlugSync(model);
  poll(model);
}

export function smartPlugScheduleSaved(ctx, terrarium, patch, previous) {
  syncSmartPlugSync(ctx);
  const model = controllers.get(ctx);
  if (!model || model.scope?.terrarium !== terrarium || !current(model, model.scope)) return;
  if (!localBindings(model).length && model.request?.kind !== 'arm' && model.request?.kind !== 'read') return;
  const keys = patch ? changedTargets(terrarium, patch, previous) : localBindings(model).map(b => conflictKey(terrarium, b.target));
  if (patch && !keys.size) return;
  for (const key of keys) model.scheduleChecking.add(key);
  // A confirmed retry publishes its replacement form immediately after this
  // hook. Let that publication start the read, not the old form's callback.
  if (![...keys].some(key => model.uncertainSchedules.has(key))) refreshSavedStatus(model);
  paintPlugSync(model);
}

function refreshSavedStatus(model) {
  if (model.busy) model.refreshAfterWrite = true;
  else {
    cancelRequest(model);
    void readStatus(model);
  }
}

function elements(doc) {
  const id = value => doc?.getElementById(value);
  const setup = id('smart-plug-sync-section');
  const pane = id('tab-settings');
  if (!setup || !pane) return null;
  return { pane, setup, setupHeading: id('smart-plug-sync-heading'),
    setupStatus: id('smart-plug-setup-status'), setupRetry: id('smart-plug-setup-retry'),
    inventory: id('smart-plug-inventory'), inventoryHeading: id('smart-plug-inventory-heading'),
    empty: id('smart-plug-empty'), list: id('smart-plug-list'), inventoryStatus: id('smart-plug-inventory-status'),
    inventoryTelemetryNote: id('smart-plug-inventory-telemetry-note'),
    register: id('smart-plug-register'), registerName: id('smart-plug-name'),
    registerFields: id('smart-plug-register-fields'), registerStatus: id('smart-plug-register-status'), assignment: id('smart-plug-setup-assignment'),
    assignmentList: id('smart-plug-assignment-list'), registerButton: id('smart-plug-register').querySelector('[type="submit"]') };
}

export function initializeSmartPlugSync(ctx, { signal } = {}) {
  if (signal?.aborted || controllers.has(ctx)) return;
  const doc = ctx.deps?.document || globalThis.document;
  const el = elements(doc);
  if (!el) return;
  const win = ctx.deps?.window || globalThis.window;
  const model = {
    ctx, doc, win, el,
    observations: new Map(), uncertainSchedules: new Map(),
    choiceKeys: new WeakMap(), panelOwners: new WeakMap(), armConflicts: new Set(), armNotices: new Map(),
    overrideErrors: new Map(), assignmentItems: new Map()
  };
  model.audit = createSmartPlugAuditController({ doc, win, ctx, getPlugs: () => model.snapshot?.plugs || [] });
  model.audit?.bind(signal);
  controllers.set(ctx, model);
  const sync = () => syncSmartPlugSync(ctx);
  const on = (target, type, listener) => target?.addEventListener(type, listener, { signal });
  const refresh = () => { void readStatus(model); };
  const handlePanelClick = event => {
    const startOv = event.target.closest('[data-plug-override-start]');
    if (startOv && startOv.getAttribute('aria-disabled') !== 'true') { void startOverride(model, startOv); return true; }
    const cancelOv = event.target.closest('[data-plug-override-cancel]');
    if (cancelOv && cancelOv.getAttribute('aria-disabled') !== 'true') { cancelOverride(model, cancelOv); return true; }
    const auditBtn = event.target.closest('[data-plug-open-audit]');
    if (auditBtn && auditBtn.getAttribute('aria-disabled') !== 'true') { void openAuditForPlug(model, auditBtn.dataset.plugOpenAudit); return true; }
    return false;
  };
  const handlePanelChange = event => {
    if (event.target.matches('[data-plug-override-action], [data-plug-override-duration]')) {
      paintPlugSync(model);
      return true;
    }
    return false;
  };
  const observer = new win.MutationObserver(records => {
    if (records.some(({ target }) => target === el.pane || target.matches('#baseline-form, .settings-subpage-panel, .settings-section-content, #settings-environmental-hardware-section, #hardware-cards-list, #settings-lighting-section, #settings-water-cycles-section, #settings-fans-section, .schedule-table > tbody, [data-hw-triggers-body]'))) sync();
  });
  observer.observe(el.pane, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'hidden'] });
  on(win, 'pagehide', () => { model.pageHidden = true; sync(); });
  on(win, 'pageshow', () => { model.pageHidden = false; sync(); });
  on(doc, 'visibilitychange', sync);
  TARGETS.forEach(target => {
    const table = doc.getElementById(target.tableId), panel = doc.getElementById(target.sectionId);
    on(table, 'input', () => paintPlugSync(model));
    on(table, 'change', () => paintPlugSync(model));
    on(panel?.querySelector('[data-plug-retry]'), 'click', refresh);
    on(panel?.querySelector('[data-plug-open-setup]'), 'click', event => { void openSetupFromFans(model, event.currentTarget); });
    on(panel, 'click', event => {
      if (handlePanelClick(event)) return;
      if (event.target.matches('[data-plug-toggle][aria-disabled="true"]')) event.preventDefault();
    });
    on(panel, 'change', event => {
      if (handlePanelChange(event)) return;
      if (event.target.matches('[data-plug-toggle]')) toggleTiming(model, event.target);
    });
  });
  const hwSection = doc.getElementById('settings-environmental-hardware-section');
  on(hwSection, 'input', event => {
    if (!event.target.closest('section[data-hw-plug-panel]')) paintPlugSync(model);
  });
  on(hwSection, 'change', event => {
    if (handlePanelChange(event)) return;
    if (event.target.matches('[data-plug-toggle]')) { toggleTiming(model, event.target); return; }
    if (event.target.matches('[data-plug-steady-toggle]')) { toggleSteady(model, event.target); return; }
    if (!event.target.closest('section[data-hw-plug-panel]')) paintPlugSync(model);
  });
  on(hwSection, 'click', event => {
    if (handlePanelClick(event)) return;
    const retry = event.target.closest('[data-plug-retry]');
    if (retry) { refresh(); return; }
    const openSetup = event.target.closest('[data-plug-open-setup]');
    if (openSetup) { void openSetupFromFans(model, openSetup); return; }
    if (event.target.matches('[data-plug-toggle][aria-disabled="true"], [data-plug-steady-toggle][aria-disabled="true"]')) {
      event.preventDefault();
    }
  });
  on(el.setupRetry, 'click', refresh);
  on(el.assignmentList, 'click', event => {
    const button = event.target.closest('[data-plug-stop]');
    if (button && model.scope?.surface === 'setup' && !button.closest('[hidden]') && button.getAttribute('aria-disabled') !== 'true' &&
        model.assignmentItems.get(button.dataset.plugBindingId) === button.closest('[data-plug-assignment-id]')) {
      stop(model, button.dataset.plugTarget, button.dataset.plugBindingId);
    }
  });
  on(el.list, 'click', event => {
    const probe = event.target.closest('[data-plug-probe]');
    if (probe && probe.getAttribute('aria-disabled') !== 'true') {
      probePlug(model, probe.dataset.plugProbe);
      return;
    }
    const button = event.target.closest('[data-plug-remove]');
    if (!button || button.getAttribute('aria-disabled') === 'true') return;
    void removePlug(model, button.dataset.plugRemove);
  });
  on(el.register, 'submit', event => { event.preventDefault(); register(model); });
  bindLiveValidityClearing(el.register, registrationMessage);
  signal?.addEventListener('abort', () => {
    observer.disconnect();
    clearCountdown(model);
    model.pageHidden = true;
    sync();
    controllers.delete(ctx);
  }, { once: true });
}
