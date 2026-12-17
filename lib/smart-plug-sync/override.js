'use strict';

const { resolveScheduleWindow } = require('./timing');
const { electricalFault } = require('./telemetry');
const {
  sameJob,
  rejectUnsafeOn,
  stopUnsafeActivation,
  matchingSchedule,
  foreignEnabled,
  validJournal,
  validateDeviceJobs,
  matchesOwnedActiveTimer
} = require('./shelly-reconcile');

const OVERRIDE_MIN_SEC = 10;
const OVERRIDE_MAX_SEC_DEFAULT = 3600;
const OVERRIDE_MAX_SEC_WATER_ON = 300;
const OVERRIDE_MAX_SEC_PUMP_ON = 600;
const OVERRIDE_EDGE_MARGIN_SEC = 95;
const EARLY_TIMER_TOLERANCE_MS = 10 * 1000;
const CLOCK_SKEW_MAX_MS = 60 * 1000;

function maxOverrideDurationSec({ target, hardwareType = null, output }) {
  if (output === true) {
    if (hardwareType === 'mister' || hardwareType === 'fogger' || target === 'mist_king' || target === 'fogger') {
      return OVERRIDE_MAX_SEC_WATER_ON;
    }
    if (hardwareType === 'pump') return OVERRIDE_MAX_SEC_PUMP_ON;
  }
  return OVERRIDE_MAX_SEC_DEFAULT;
}

function isOverrideActive(override, nowMs) {
  return Boolean(override && typeof override === 'object' && Number.isFinite(override.expiresAtMs) && nowMs < override.expiresAtMs);
}

function isWaterLoad(target, hardwareType) {
  return ['mister', 'fogger', 'pump'].includes(hardwareType) || target === 'mist_king' || target === 'fogger';
}

function endManualOverride(binding, { hardwareType, endedAtMs, resume = false }) {
  const override = binding.override;
  if (!override) return null;
  const inFlight = binding.journal?.inFlight;
  const mayHaveApplied = override.state === 'active' || override.appliedAtMs != null ||
    (inFlight?.action === 'override_set' && inFlight.overrideId === override.id);
  const hasTriggers = ['trigger', 'timer_and_trigger'].includes(binding.desired.kind);
  if (binding.triggerState?.inhibitedReason === 'manual-override') binding.triggerState.inhibitedReason = null;
  if (hasTriggers && override.output && mayHaveApplied &&
      (hardwareType == null || isWaterLoad(binding.target, hardwareType))) {
    binding.triggerState = {
      ...binding.triggerState,
      lastEndedMs: Math.max(binding.triggerState?.lastEndedMs ?? 0, endedAtMs)
    };
  }
  if (resume) {
    binding.override = { ...override, state: 'resuming', appliedAtMs: override.appliedAtMs ?? (mayHaveApplied ? endedAtMs : null) };
  }
  else delete binding.override;
  return override.id;
}

function waterCooling(binding, hardwareType, now) {
  if (!isWaterLoad(binding.target, hardwareType)) return false;
  const cooldown = Math.max(0, ...(binding.desired.triggers || []).map(rule => rule.cooldown_sec));
  return Boolean(binding.triggerState?.activeRuleId || binding.journal?.activeTrigger ||
    (binding.triggerState?.lastEndedMs != null && now - binding.triggerState.lastEndedMs < cooldown * 1000));
}

function planManualOverride({
  binding,
  output,
  durationSec,
  nowMs,
  hardwareType = null,
  hasElectricalFault = false,
  actorUserId = null,
  overrideId
}) {
  if (!binding || typeof output !== 'boolean' || !Number.isInteger(durationSec)) {
    return { ok: false, code: 'SMART_PLUG_SYNC_INVALID', reason: 'duration-invalid' };
  }
  if (binding.stopping || binding.status !== 'synced' || binding.journal?.inFlight) {
    return { ok: false, code: 'SMART_PLUG_SYNC_ACTIVE', reason: binding.stopping ? 'stopping' : 'attention' };
  }
  if (binding.override || binding.journal?.activeOverride) {
    return { ok: false, code: 'SMART_PLUG_SYNC_ACTIVE', reason: 'override-unsettled' };
  }
  if (output === true && hasElectricalFault) {
    return { ok: false, code: 'SMART_PLUG_SYNC_PLUG_FAULT', reason: 'plug-fault' };
  }
  if (output && waterCooling(binding, hardwareType, nowMs)) {
    return { ok: false, code: 'SMART_PLUG_SYNC_COOLDOWN', reason: 'cooldown' };
  }
  const kind = binding.desired?.kind || 'schedule';
  if (kind === 'steady' && binding.desired.output === output) {
    return { ok: false, code: 'SMART_PLUG_SYNC_INVALID', reason: 'redundant-steady' };
  }
  const loadCapSec = maxOverrideDurationSec({ target: binding.target, hardwareType, output });
  if (durationSec < OVERRIDE_MIN_SEC || durationSec > loadCapSec) {
    return {
      ok: false,
      code: 'SMART_PLUG_SYNC_INVALID',
      reason: durationSec > loadCapSec ? 'load-cap' : 'duration-invalid',
      maxAllowedSec: loadCapSec
    };
  }

  let hardwareTimerExpected = output === true;
  let clampedByEdge = false;
  const usesOnDeviceSchedule = kind === 'schedule' ||
    (kind === 'timer_and_trigger' && binding.desired?.precedence === 'timer_plus_override');

  if (usesOnDeviceSchedule) {
    const win = resolveScheduleWindow(binding.desired.intervals, binding.desired.timezone, nowMs);
    if (!win.valid || win.secondsSinceEdge < OVERRIDE_EDGE_MARGIN_SEC) {
      return { ok: false, code: 'SMART_PLUG_SYNC_NEAR_EDGE', reason: 'clock-or-edge', maxAllowedSec: 0 };
    }
    if (Number.isFinite(win.secondsUntilNextEdge)) {
      const availableSec = win.secondsUntilNextEdge - OVERRIDE_EDGE_MARGIN_SEC;
      if (availableSec < OVERRIDE_MIN_SEC) {
        return { ok: false, code: 'SMART_PLUG_SYNC_NEAR_EDGE', reason: 'near-edge', maxAllowedSec: 0 };
      }
      if (durationSec > availableSec) {
        return {
          ok: false,
          code: 'SMART_PLUG_SYNC_NEAR_EDGE',
          reason: 'near-edge',
          maxAllowedSec: Math.min(availableSec, loadCapSec)
        };
      }
      clampedByEdge = durationSec === availableSec;
    }
    if (output === false && win.inWindow === true) {
      hardwareTimerExpected = true;
    }
  } else if (kind === 'steady' && output === false && binding.desired.output === true) {
    hardwareTimerExpected = true;
  }

  return {
    ok: true,
    loadCapSec,
    clampedByEdge,
    override: {
      id: overrideId,
      output,
      durationSec,
      requestedAtMs: nowMs,
      appliedAtMs: null,
      expiresAtMs: nowMs + durationSec * 1000,
      actorUserId: typeof actorUserId === 'string' && actorUserId ? actorUserId : null,
      state: 'pending',
      hardwareTimerExpected
    }
  };
}

function ownedTimerForOverride(journal, triggerState) {
  if (journal?.activeOverride && typeof journal.activeOverride === 'object') {
    return journal.activeOverride;
  }
  if (journal?.activeTrigger && typeof journal.activeTrigger === 'object') {
    return journal.activeTrigger;
  }
  if (triggerState?.activeRuleId && Number.isFinite(triggerState.activeTimerDuration) && triggerState.activeTimerDuration > 0) {
    return {
      ruleId: triggerState.activeRuleId,
      output: true,
      duration: triggerState.activeTimerDuration,
      startedAt: Number.isFinite(triggerState.activeTimerStartedAt) ? triggerState.activeTimerStartedAt : null,
      untilMs: Number.isFinite(triggerState.activeUntilMs) ? triggerState.activeUntilMs : null
    };
  }
  return null;
}

function validOverrideReadback(after, override, remainingSec) {
  if (!after || after.output !== override.output || electricalFault(after)) return false;
  const hasTimer = after.timer_started_at != null || after.timer_duration != null;
  if (override.hardwareTimerExpected) {
    if (!Number.isInteger(remainingSec) || after.timer_duration !== remainingSec) return false;
    if (!Number.isFinite(after.timer_started_at) || after.timer_started_at <= 0) return false;
    if (after.timer_type !== undefined && after.timer_type !== 'toggle_after') return false;
    return true;
  }
  return !hasTimer;
}

function verifyDeviceClockAligned(clock, timezone, nowMs) {
  if (!clock || !Number.isFinite(clock.unixtime)) return false;
  const unixMs = clock.unixtime * 1000;
  if (Math.abs(unixMs - nowMs) > CLOCK_SKEW_MAX_MS || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(clock.time || '')) {
    return false;
  }
  try {
    const local = new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).format(new Date(unixMs));
    return local === clock.time;
  } catch (_) {
    return false;
  }
}

async function verifyScheduledOverrideSafe({ outlet, binding, stateRef, override, nowMs }) {
  const kind = binding.desired?.kind || 'schedule';
  const usesSchedule = kind === 'schedule' ||
    (kind === 'timer_and_trigger' && binding.desired?.precedence === 'timer_plus_override');
  if (!usesSchedule) return { ok: true };
  const scheduleDesired = {
    kind: 'schedule',
    intervals: binding.desired.intervals,
    timezone: binding.desired.timezone,
    generation: binding.desired.generation
  };
  if (!matchingSchedule(stateRef.current, scheduleDesired)) {
    return { ok: false, reason: 'clock-or-edge' };
  }
  if (typeof outlet.getClock !== 'function') {
    return { ok: false, reason: 'clock-or-edge' };
  }
  const clock = await outlet.getClock();
  const serverNow = nowMs();
  if (!verifyDeviceClockAligned(clock, binding.desired.timezone, serverNow)) {
    return { ok: false, reason: 'clock-or-edge' };
  }
  const deviceNow = clock.unixtime * 1000;
  const remainingSec = Math.floor((override.expiresAtMs - serverNow) / 1000);
  if (remainingSec < 1) return { ok: false, reason: 'clock-or-edge' };
  // Use both clocks so a timed pause cannot restore power across an upcoming OFF edge.
  const needsOnWindow = !override.output && override.hardwareTimerExpected;
  for (const refNow of [serverNow, deviceNow]) {
    const startWin = resolveScheduleWindow(binding.desired.intervals, binding.desired.timezone, refNow);
    if (!startWin.valid || (needsOnWindow && !startWin.inWindow) || startWin.secondsSinceEdge < OVERRIDE_EDGE_MARGIN_SEC) {
      return { ok: false, reason: 'clock-or-edge' };
    }
    if (startWin.secondsUntilNextEdge == null || remainingSec > startWin.secondsUntilNextEdge - OVERRIDE_EDGE_MARGIN_SEC) {
      return { ok: false, reason: 'clock-or-edge' };
    }
  }
  return { ok: true };
}

async function applyPendingOverride({ outlet, binding, override, stateRef, persist, checkIntent, nowMs, onTelemetry }) {
  if (nowMs() + 1000 > override.expiresAtMs) {
    return { status: 'override_expired', expiredCause: 'expired-before-apply' };
  }
  const safeWindow = await verifyScheduledOverrideSafe({ outlet, binding, stateRef, override, nowMs });
  if (!safeWindow.ok) return { status: 'pending', reason: safeWindow.reason };
  let sentDurationSec;
  let sendWindowClosed = false;
  const toggleAfterSec = writeBudgetMs => {
    const remaining = Math.floor((override.expiresAtMs - nowMs() - writeBudgetMs) / 1000);
    if (remaining < 1) {
      sendWindowClosed = true;
      throw Object.assign(new Error('Override dispatch window closed.'), { code: 'aborted' });
    }
    sentDurationSec = Math.min(override.durationSec, remaining);
    return sentDurationSec;
  };
  const beforeSend = async () => {
    if (typeof checkIntent === 'function' && await checkIntent() !== true) return false;
    const now = nowMs();
    if (now < override.requestedAtMs) return false;
    sendWindowClosed = now >= override.expiresAtMs;
    return !sendWindowClosed;
  };
  stateRef.current = {
    ...stateRef.current,
    inFlight: {
      action: 'override_set',
      overrideId: override.id,
      output: override.output,
      ...(override.hardwareTimerExpected ? { expiresAtMs: override.expiresAtMs } : {})
    }
  };
  await persist(stateRef.current);
  stateRef.mutating = true;
  try {
    await outlet.setOutput(override.output, beforeSend, override.hardwareTimerExpected ? { toggleAfterSec } : {});
  } catch (err) {
    if (err?.code === 'aborted') {
      stateRef.mutating = false;
      stateRef.current = { ...stateRef.current, inFlight: null };
      await persist(stateRef.current);
      if (sendWindowClosed) {
        return { status: 'override_expired', expiredCause: 'expired-before-apply' };
      }
      return { status: 'pending', reason: 'intent-changed' };
    }
    throw err;
  }
  const verified = await outlet.getSwitch();
  onTelemetry?.(verified);
  if (!validOverrideReadback(verified, override, sentDurationSec)) {
    if (override.output) await rejectUnsafeOn(outlet, verified, sentDurationSec, onTelemetry);
    throw new Error('output');
  }
  const appliedAtMs = nowMs();
  const activeOverride = override.hardwareTimerExpected
    ? {
      overrideId: override.id,
      output: override.output,
      duration: sentDurationSec,
      startedAt: verified.timer_started_at,
      expiresAtMs: override.expiresAtMs
    }
    : null;
  stateRef.current = {
    ...stateRef.current,
    inFlight: null,
    activeTrigger: null,
    activeOverride
  };
  await persist(stateRef.current, { id: override.id, appliedAtMs });
  stateRef.mutating = false;
  return {
    status: 'synced',
    output: override.output,
    overrideApplied: {
      appliedAtMs,
      hardwareToggleAfterSec: activeOverride ? activeOverride.duration : null,
      timerStartedAt: activeOverride ? activeOverride.startedAt : null
    }
  };
}

async function reconcileOverrideShelly({
  outlet,
  binding,
  hardwareType = null,
  persist,
  checkIntent,
  nowMs = Date.now,
  onTelemetry = null
}) {
  const override = binding?.override;
  const journal = binding?.journal || null;
  if (!override) return { status: 'no_override' };
  if (journal?.inFlight) return { status: 'attention', reason: 'unknown-mutation' };
  if (!outlet || typeof persist !== 'function') return { status: 'pending', reason: 'unavailable' };
  if (['cancelling', 'resuming'].includes(override.state) && override.appliedAtMs == null) {
    return { status: 'override_resume_ready' };
  }

  if (override.state === 'pending' && nowMs() >= override.expiresAtMs) {
    return { status: 'override_expired', expiredCause: 'expired-before-apply' };
  }

  const stateRef = {
    current: journal || { deviceId: outlet.deviceId, jobs: [], desired: null, inFlight: null },
    mutating: false
  };
  if (journal && !validJournal(stateRef.current, outlet.deviceId)) {
    return { status: 'attention', reason: 'ownership' };
  }

  try {
    const kind = binding.desired?.kind || 'schedule';
    const needsTimezone = kind === 'schedule' || (kind === 'timer_and_trigger' && binding.desired?.precedence === 'timer_plus_override');
    // Resume reconciliation clears the obsolete auto-ON timer before validating the new config.
    const clearingPause = !override.output && override.hardwareTimerExpected && ['cancelling', 'resuming'].includes(override.state);
    if (!clearingPause) {
      const config = await outlet.getConfig();
      if (config.initial_state !== 'off' || config.auto_on !== false || config.auto_off !== false ||
          (needsTimezone && config.timezone !== binding.desired.timezone)) {
        return { status: 'attention', reason: 'configuration' };
      }
    }
    const jobs = validateDeviceJobs(await outlet.listJobs());
    if (!jobs) return { status: 'pending', reason: 'unavailable' };
    for (const owned of stateRef.current.jobs) {
      if (!sameJob(jobs.find(item => item.id === owned.id), owned)) {
        return { status: 'attention', reason: 'ownership' };
      }
    }
    if (foreignEnabled(jobs, stateRef.current)) {
      return { status: 'attention', reason: 'foreign-job' };
    }

    const sw = await outlet.getSwitch();
    onTelemetry?.(sw);
    if (typeof sw.output !== 'boolean') return { status: 'pending', reason: 'unavailable' };
    const hasTimer = sw.timer_started_at != null || sw.timer_duration != null;
    const ownedTimer = ownedTimerForOverride(stateRef.current, binding.triggerState);

    if (override.state === 'pending') {
      if (override.output && waterCooling(binding, hardwareType, nowMs())) {
        return { status: 'attention', reason: 'cooldown' };
      }
      if (override.output && !override.hardwareTimerExpected) return { status: 'attention', reason: 'timer' };
      if ((override.output || override.hardwareTimerExpected) && electricalFault(sw)) {
        return { status: 'override_refused_fault', faults: Array.isArray(sw.errors) ? sw.errors : [] };
      }
      if (hasTimer && !matchesOwnedActiveTimer(sw, ownedTimer)) {
        return { status: 'attention', reason: 'timer' };
      }
      if (typeof checkIntent === 'function' && await checkIntent() !== true) {
        return { status: 'pending', reason: 'intent-changed' };
      }
      return await applyPendingOverride({ outlet, binding, override, stateRef, persist, checkIntent, nowMs, onTelemetry });
    }

    const checkNow = nowMs();
    if (override.state === 'resuming' && sw.output === false && sw.source === 'button') {
      return { status: 'override_interrupted', source: sw.source, output: sw.output };
    }
    if (hasTimer && !matchesOwnedActiveTimer(sw, stateRef.current.activeOverride)) {
      return { status: 'attention', reason: 'timer' };
    }
    if (sw.output && override.output && stateRef.current.activeOverride?.overrideId === override.id &&
        (!hasTimer || electricalFault(sw))) {
      await stopUnsafeActivation({ outlet, stateRef, persist, onTelemetry });
      return { status: 'attention', reason: electricalFault(sw) ? 'plug-fault' : 'timer' };
    }
    if (override.state === 'resuming') return { status: 'override_resume_ready' };
    if (sw.output !== override.output) {
      const naturalTimerEnd = sw.source == null || ['timer', 'toggle_after'].includes(sw.source);
      if (naturalTimerEnd && !hasTimer &&
          (override.expiresAtMs - checkNow) <= EARLY_TIMER_TOLERANCE_MS) {
        return { status: 'override_expired', expiredCause: 'device_timer_completed' };
      }
      return {
        status: 'override_interrupted',
        source: typeof sw.source === 'string' ? sw.source : null,
        output: sw.output
      };
    }
    if (checkNow >= override.expiresAtMs) {
      return { status: 'override_expired', expiredCause: 'software_deadline' };
    }
    if (override.hardwareTimerExpected && !hasTimer) {
      return { status: 'attention', reason: 'timer' };
    }
    if (override.state === 'cancelling') return { status: 'override_resume_ready' };
    return { status: 'synced', output: override.output };
  } catch (err) {
    if (stateRef.mutating || stateRef.current.inFlight) {
      return { status: 'attention', reason: 'unknown-mutation' };
    }
    return { status: 'pending', reason: err?.message === 'intent-changed' ? 'intent-changed' : 'unavailable' };
  }
}

module.exports = {
  verifyDeviceClockAligned,
  maxOverrideDurationSec,
  isOverrideActive,
  endManualOverride,
  planManualOverride,
  reconcileOverrideShelly
};
