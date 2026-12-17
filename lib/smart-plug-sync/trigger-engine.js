'use strict';

const { resolveScheduleWindow } = require('./timing');
const { verifyDeviceClockAligned } = require('./override');
const { electricalFault } = require('./telemetry');
const { SHELLY_WRITE_TIMEOUT_MS } = require('./shelly-client');
const {
  reconcileShelly,
  rejectUnsafeOn,
  stopUnsafeActivation,
  sameJob,
  matchingSchedule,
  foreignEnabled,
  validDesired,
  validJournal,
  validateDeviceJobs,
  matchesOwnedActiveTimer
} = require('./shelly-reconcile');

const ROLLING_WINDOW_MS = 24 * 60 * 60 * 1000;
const CLOCK_FUTURE_SKEW_MS = 60 * 1000;

const normalizeLabel = label => typeof label === 'string' ? label.trim() : '';

function emptyTriggerState() {
  return {
    activeUntilMs: null,
    activeRuleId: null,
    activeTimerStartedAt: null,
    activeTimerDuration: null,
    lastEndedMs: null,
    latchedRuleIds: [],
    runs24h: [],
    inhibitedReason: null
  };
}

function normalizeTriggerState(raw, nowMs) {
  const base = emptyTriggerState();
  if (!raw || typeof raw !== 'object') return base;
  const runs = Array.isArray(raw.runs24h)
    ? raw.runs24h.filter(ts => Number.isFinite(ts) && ts > nowMs - ROLLING_WINDOW_MS && ts <= nowMs)
    : [];
  const latched = Array.isArray(raw.latchedRuleIds)
    ? [...new Set(raw.latchedRuleIds.filter(id => typeof id === 'string' && id.trim()))].slice(0, 4)
    : [];
  return {
    activeUntilMs: Number.isFinite(raw.activeUntilMs) ? raw.activeUntilMs : null,
    activeRuleId: typeof raw.activeRuleId === 'string' && raw.activeRuleId ? raw.activeRuleId : null,
    activeTimerStartedAt: Number.isFinite(raw.activeTimerStartedAt) ? raw.activeTimerStartedAt : null,
    activeTimerDuration: Number.isFinite(raw.activeTimerDuration) && raw.activeTimerDuration > 0 ? raw.activeTimerDuration : null,
    lastEndedMs: Number.isFinite(raw.lastEndedMs) ? raw.lastEndedMs : null,
    latchedRuleIds: latched,
    runs24h: runs,
    inhibitedReason: typeof raw.inhibitedReason === 'string' ? raw.inhibitedReason : null
  };
}

function clearActiveFields(state, endedAtMs = null) {
  if (endedAtMs !== null) state.lastEndedMs = endedAtMs;
  state.activeRuleId = null;
  state.activeUntilMs = null;
  state.activeTimerStartedAt = null;
  state.activeTimerDuration = null;
}

function indexReadingsByLabel(readings) {
  const map = new Map();
  if (!readings) return map;
  const list = Array.isArray(readings)
    ? readings
    : (typeof readings === 'object' ? Object.entries(readings).map(([label, item]) => ({ label, ...(item || {}) })) : []);
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const key = normalizeLabel(item.label || item.sensor_label || item.recorded_label || item.name);
    if (key) map.set(key, map.has(key) ? null : item);
  }
  return map;
}

function readingMetricValue(reading, metric) {
  if (!reading || typeof reading !== 'object' || reading.fault === true || reading.heater_active === true) return null;
  const value = metric === 'temperature_c'
    ? (reading.temperature_c ?? reading.temp_c ?? reading.temperature)
    : (reading.humidity_pct ?? reading.humidity);
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (metric === 'temperature_c' && (value < -40 || value > 85)) return null;
  if (metric === 'humidity_pct' && (value < 0 || value > 100)) return null;
  return value;
}

function readingTimestampMs(reading) {
  if (!reading || typeof reading !== 'object') return null;
  if (Number.isFinite(reading.capturedAtMs)) return reading.capturedAtMs;
  if (typeof reading.captured_at === 'string') {
    const parsed = Date.parse(reading.captured_at);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (typeof reading.timestamp === 'string') {
    const parsed = Date.parse(reading.timestamp);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function ruleTripped(rule, value) {
  return rule.direction === 'above' ? value >= rule.threshold : value <= rule.threshold;
}

function ruleReleased(rule, value) {
  return rule.direction === 'above'
    ? value <= rule.threshold - rule.release_deadband
    : value >= rule.threshold + rule.release_deadband;
}

function evaluateRuleTelemetry(rule, readingsMap, nowMs) {
  const reading = readingsMap.get(normalizeLabel(rule.sensor_label));
  if (!reading) return { ok: false, reason: 'telemetry-missing' };
  const value = readingMetricValue(reading, rule.metric);
  if (value === null) return { ok: false, reason: 'telemetry-fault' };
  const ts = readingTimestampMs(reading);
  const maxStaleMs = (rule.max_stale_sec ?? 600) * 1000;
  if (ts === null || ts > nowMs + CLOCK_FUTURE_SKEW_MS || (nowMs - ts) > maxStaleMs) {
    return { ok: false, reason: 'telemetry-stale' };
  }
  return { ok: true, value };
}

function evaluateWindowGate({ intervals, timezone, precedence, nowMs, nextState, releasedEvent }) {
  if (!Array.isArray(intervals) || !intervals.length || !precedence) {
    return { windowInfo: null, earlyDecision: null };
  }
  const windowInfo = resolveScheduleWindow(intervals, timezone, nowMs);
  if (!windowInfo.valid) {
    nextState.inhibitedReason = 'clock-or-edge';
    if (nextState.activeRuleId) {
      releasedEvent = { ruleId: nextState.activeRuleId, endCause: 'clock_edge' };
      clearActiveFields(nextState, nowMs);
    }
    return { windowInfo, earlyDecision: { action: 'off', reason: 'clock-or-edge', releasedEvent, state: nextState, preMutationState: nextState } };
  }
  if (precedence === 'window_gated' && !windowInfo.inWindow) {
    nextState.inhibitedReason = 'outside-window';
    if (nextState.activeRuleId) {
      releasedEvent = { ruleId: nextState.activeRuleId, endCause: 'outside_window' };
      clearActiveFields(nextState, nowMs);
    }
    return { windowInfo, earlyDecision: { action: 'off', reason: 'outside-window', releasedEvent, state: nextState, preMutationState: nextState } };
  }
  if (precedence === 'timer_plus_override' && windowInfo.inWindow) {
    nextState.inhibitedReason = null;
    if (nextState.activeRuleId) releasedEvent = { ruleId: nextState.activeRuleId, endCause: 'schedule_took_over' };
    clearActiveFields(nextState);
    return { windowInfo, earlyDecision: { action: 'schedule_owns', reason: null, releasedEvent, state: nextState, preMutationState: nextState } };
  }
  return { windowInfo, earlyDecision: null };
}

function selectTriggerActivation({ triggers, evaluated, latched, nextState, windowInfo, nowMs, releasedEvent }) {
  let inhibitedReason = null;
  let inhibitedRule = null;
  for (const rule of triggers) {
    const check = evaluated.get(rule.id);
    if (!check || !check.ok) {
      if (!inhibitedReason) { inhibitedReason = check?.reason || 'telemetry-stale'; inhibitedRule = rule; }
      continue;
    }
    if (!ruleTripped(rule, check.value)) continue;
    if (latched.has(rule.id)) { inhibitedReason = 'hysteresis-latched'; inhibitedRule = rule; continue; }
    if (nextState.lastEndedMs !== null && (nowMs - nextState.lastEndedMs) < rule.cooldown_sec * 1000) {
      inhibitedReason = 'cooldown'; inhibitedRule = rule; continue;
    }
    if (nextState.runs24h.length >= rule.max_runs_per_24h) {
      inhibitedReason = 'daily-cap'; inhibitedRule = rule; continue;
    }
    let durationSec = rule.max_duration_sec;
    if (windowInfo && Number.isFinite(windowInfo.secondsUntilNextEdge)) {
      const availableSec = windowInfo.secondsUntilNextEdge - 95;
      if (windowInfo.secondsSinceEdge < 95 || availableSec < 1) { inhibitedReason = 'clock-or-edge'; inhibitedRule = rule; continue; }
      durationSec = Math.min(durationSec, availableSec);
    }
    const preMutationState = {
      ...nextState,
      latchedRuleIds: [...nextState.latchedRuleIds],
      runs24h: [...nextState.runs24h],
      inhibitedReason: null
    };
    const committedState = {
      ...nextState,
      activeRuleId: rule.id,
      activeUntilMs: nowMs + durationSec * 1000,
      activeTimerDuration: durationSec,
      activeTimerStartedAt: null,
      latchedRuleIds: [...new Set([...nextState.latchedRuleIds, rule.id])],
      runs24h: [...nextState.runs24h, nowMs],
      inhibitedReason: null
    };
    return {
      decision: {
        action: 'trigger_on', ruleId: rule.id, rule, observedValue: check.value,
        toggleAfterSec: durationSec, reason: null, releasedEvent,
        state: committedState, preMutationState
      }
    };
  }
  return { decision: null, inhibitedReason, inhibitedRule };
}

function evaluateTriggerRules({ triggers, readings, nowMs, state, intervals = null, timezone = null, precedence = null }) {
  const nextState = normalizeTriggerState(state, nowMs);
  const readingsMap = indexReadingsByLabel(readings);
  const latched = new Set(nextState.latchedRuleIds);

  const prevActiveRuleId = nextState.activeRuleId;
  let releasedEvent = null;
  if (nextState.activeRuleId && nextState.activeUntilMs !== null && nowMs >= nextState.activeUntilMs) {
    clearActiveFields(nextState, nextState.activeUntilMs);
    releasedEvent = { ruleId: prevActiveRuleId, endCause: 'timer_expired' };
  }

  const { windowInfo, earlyDecision } = evaluateWindowGate({ intervals, timezone, precedence, nowMs, nextState, releasedEvent });
  if (earlyDecision) return earlyDecision;

  const evaluated = new Map();
  let telemetryFailure = null;
  let telemetryFailureRule = null;
  for (const rule of triggers) {
    const check = evaluateRuleTelemetry(rule, readingsMap, nowMs);
    evaluated.set(rule.id, check);
    if (!check.ok) {
      if (!telemetryFailure) { telemetryFailure = check.reason; telemetryFailureRule = rule; }
      continue;
    }
    if (latched.has(rule.id) && ruleReleased(rule, check.value)) latched.delete(rule.id);
  }
  nextState.latchedRuleIds = [...latched];

  if (nextState.activeRuleId) {
    const activeRule = triggers.find(r => r.id === nextState.activeRuleId);
    const activeEval = activeRule ? evaluated.get(activeRule.id) : null;
    if (!activeRule || !activeEval || !activeEval.ok || ruleReleased(activeRule, activeEval.value)) {
      const reason = !activeEval || !activeEval.ok ? (activeEval?.reason || 'telemetry-stale') : null;
      releasedEvent = {
        ruleId: nextState.activeRuleId,
        endCause: reason ? 'telemetry_failed' : 'deadband_released',
        ...(activeEval?.ok ? { observedValue: activeEval.value } : {})
      };
      clearActiveFields(nextState, nowMs);
      nextState.inhibitedReason = reason;
      return { action: 'off', reason, releasedEvent, rule: activeRule || null, state: nextState, preMutationState: nextState };
    }
    nextState.inhibitedReason = null;
    return { action: 'keep_on', ruleId: activeRule.id, rule: activeRule, reason: null, state: nextState, preMutationState: nextState };
  }

  const selected = selectTriggerActivation({ triggers, evaluated, latched, nextState, windowInfo, nowMs, releasedEvent });
  if (selected.decision) return selected.decision;

  nextState.inhibitedReason = selected.inhibitedReason || telemetryFailure;
  return {
    action: 'off',
    reason: nextState.inhibitedReason,
    rule: selected.inhibitedRule || telemetryFailureRule,
    releasedEvent,
    state: nextState,
    preMutationState: nextState
  };
}

function recordedActiveTrigger(journal, triggerState) {
  if (journal?.activeOverride && typeof journal.activeOverride === 'object') {
    return journal.activeOverride;
  }
  if (journal?.activeTrigger && typeof journal.activeTrigger === 'object') {
    return journal.activeTrigger;
  }
  if (triggerState?.activeRuleId && Number.isFinite(triggerState.activeTimerDuration) && triggerState.activeTimerDuration > 0) {
    return {
      ruleId: triggerState.activeRuleId,
      duration: triggerState.activeTimerDuration,
      startedAt: Number.isFinite(triggerState.activeTimerStartedAt) ? triggerState.activeTimerStartedAt : null,
      untilMs: Number.isFinite(triggerState.activeUntilMs) ? triggerState.activeUntilMs : null
    };
  }
  return null;
}

function buildScheduleDesired(desired) {
  return {
    kind: 'schedule',
    intervals: desired.intervals.map(item => ({ start: item.start, end: item.end })),
    timezone: desired.timezone,
    generation: desired.generation
  };
}

function verifyHybridJobs(jobs, journalState, scheduleDesired) {
  for (const owned of journalState.jobs) {
    if (!sameJob(jobs.find(item => item.id === owned.id), owned)) {
      return { ok: false, status: 'attention', reason: 'ownership' };
    }
  }
  if (foreignEnabled(jobs, journalState)) {
    return { ok: false, status: 'attention', reason: 'foreign-job' };
  }
  if (!matchingSchedule(journalState, scheduleDesired)) {
    return { ok: false, needsInstall: true };
  }
  return { ok: true };
}

function safeTriggerWindow(desired, now, clock, sampledAt, budgetMs) {
  const refs = [now];
  const gated = desired.precedence === 'window_gated';
  if (!gated) {
    if (now < sampledAt || !verifyDeviceClockAligned(clock, desired.timezone, now)) return false;
    refs.push(clock.unixtime * 1000, clock.unixtime * 1000 + now - sampledAt);
  }
  return refs.every(ref => {
    const win = resolveScheduleWindow(desired.intervals, desired.timezone, ref);
    return win.valid && win.inWindow === gated && win.secondsSinceEdge >= 95 &&
      win.secondsUntilNextEdge >= 95 + Math.ceil(budgetMs / 1000);
  });
}

function dispatchTimer({ desired, readings, decision, nowMs, clock, sampledAt }) {
  const indexed = indexReadingsByLabel(readings);
  return budgetMs => {
    const now = nowMs();
    const deadline = now + budgetMs;
    const seconds = Math.floor((decision.state.activeUntilMs - deadline) / 1000);
    const abort = () => { throw Object.assign(new Error('Unsafe trigger dispatch'), { code: 'aborted' }); };
    if (now < sampledAt || seconds < 1 || !evaluateRuleTelemetry(decision.rule, indexed, deadline).ok) abort();
    if (desired.kind === 'timer_and_trigger' && !safeTriggerWindow(desired, now, clock, sampledAt, budgetMs + seconds * 1000)) abort();
    return Math.min(seconds, decision.toggleAfterSec);
  };
}

async function applyTriggerOn({ outlet, nextDesired, stateRef, persist, beforeSend, decision, onTelemetry, onEvent, dispatch }) {
  const preState = decision.preMutationState || decision.state;
  const sampledAt = dispatch.nowMs();
  const clock = nextDesired.kind === 'schedule' ? await outlet.getClock() : null;
  const remaining = dispatchTimer({ ...dispatch, decision, clock, sampledAt });
  let sent;
  stateRef.current = {
    ...stateRef.current,
    inFlight: { action: 'trigger_on', ruleId: decision.ruleId, toggleAfterSec: decision.toggleAfterSec }
  };
  await persist(stateRef.current, decision.state);
  stateRef.mutating = true;
  try {
    await outlet.setOutput(true, beforeSend, { toggleAfterSec: budget => {
      sent = remaining(budget);
      return sent;
    } });
  } catch (err) {
    if (err?.code === 'aborted') {
      stateRef.mutating = false;
      stateRef.current = { ...stateRef.current, inFlight: null };
      await persist(stateRef.current, preState);
      return { status: 'pending', reason: 'intent-changed', triggerState: preState };
    }
    throw err;
  }
  const verified = await outlet.getSwitch();
  onTelemetry?.(verified);
  const activeTrigger = {
    ruleId: decision.ruleId,
    duration: sent,
    startedAt: verified.timer_started_at,
    untilMs: decision.state.activeUntilMs
  };
  if (!matchesOwnedActiveTimer(verified, activeTrigger) || electricalFault(verified)) {
    await rejectUnsafeOn(outlet, verified, sent, onTelemetry);
  }
  const finalState = {
    ...decision.state,
    activeTimerDuration: activeTrigger.duration,
    activeTimerStartedAt: activeTrigger.startedAt
  };
  stateRef.current = { ...stateRef.current, inFlight: null, activeTrigger, activeOverride: null, desired: nextDesired };
  await persist(stateRef.current, finalState);
  stateRef.mutating = false;
  onEvent?.({
    event: 'trigger_activated',
    details: {
      ruleId: decision.ruleId,
      sensorLabel: decision.rule?.sensor_label,
      metric: decision.rule?.metric,
      direction: decision.rule?.direction,
      threshold: decision.rule?.threshold,
      observedValue: decision.observedValue,
      toggleAfterSec: activeTrigger.duration,
      runs24hCount: finalState.runs24h.length
    }
  });
  return { status: 'synced', output: true, triggerState: finalState };
}

async function applyTriggerOff({ outlet, nextDesired, stateRef, persist, beforeSend, decision, sw, ownedTimer, onTelemetry, onEvent, dispatch }) {
  const preState = decision.preMutationState || decision.state;
  const hasTimer = sw.timer_started_at != null || sw.timer_duration != null;
  if (sw.output === false && !hasTimer) {
    if (ownedTimer?.ruleId) decision.state.lastEndedMs = dispatch.nowMs();
    if (stateRef.current.activeTrigger || stateRef.current.activeOverride ||
        stateRef.current.desired?.generation !== nextDesired.generation ||
        stateRef.current.desired?.kind !== nextDesired.kind) {
      stateRef.current = { ...stateRef.current, activeTrigger: null, activeOverride: null, desired: nextDesired };
      await persist(stateRef.current, decision.state);
    }
    if (decision.releasedEvent) {
      onEvent?.({ event: 'trigger_released', details: decision.releasedEvent });
    }
    return { status: 'synced', output: false, triggerState: decision.state };
  }
  if (hasTimer && !matchesOwnedActiveTimer(sw, ownedTimer)) {
    return { status: 'attention', reason: 'timer', triggerState: preState };
  }
  // A plain OFF correction must not fight an autonomous ON. Owned countdown
  // shutdown and electrical fault response still take priority over the clock.
  let guard = beforeSend;
  let edge = false;
  // Timer loss does not release a journaled ON from its software deadline.
  const protectiveOff = hasTimer || ownedTimer?.ruleId || ownedTimer?.output === true || electricalFault(sw);
  if (nextDesired.kind === 'schedule' && !protectiveOff) {
    const sampledAt = dispatch.nowMs();
    const clock = await outlet.getClock();
    const safe = () => safeTriggerWindow(dispatch.desired, dispatch.nowMs(), clock, sampledAt, SHELLY_WRITE_TIMEOUT_MS);
    if (!safe()) return { status: 'pending', reason: 'clock-or-edge', triggerState: preState };
    guard = async () => {
      if (beforeSend && await beforeSend() !== true) return false;
      edge = !safe();
      return !edge;
    };
  }
  stateRef.current = { ...stateRef.current, inFlight: { action: 'output', on: false } };
  await persist(stateRef.current);
  stateRef.mutating = true;
  try {
    await outlet.setOutput(false, guard);
  } catch (err) {
    if (err?.code === 'aborted') {
      stateRef.mutating = false;
      stateRef.current = { ...stateRef.current, inFlight: null };
      await persist(stateRef.current);
      return { status: 'pending', reason: edge ? 'clock-or-edge' : 'intent-changed', triggerState: preState };
    }
    throw err;
  }
  const verified = await outlet.getSwitch();
  onTelemetry?.(verified);
  if (verified.output !== false || verified.timer_started_at != null || verified.timer_duration != null) {
    throw new Error('output');
  }
  if (ownedTimer?.ruleId) decision.state.lastEndedMs = dispatch.nowMs();
  stateRef.current = { ...stateRef.current, inFlight: null, activeTrigger: null, activeOverride: null, desired: nextDesired };
  await persist(stateRef.current, decision.state);
  stateRef.mutating = false;
  if (decision.releasedEvent) {
    onEvent?.({ event: 'trigger_released', details: decision.releasedEvent });
  }
  return { status: 'synced', output: false, triggerState: decision.state };
}

async function applyTriggerOutput({ outlet, nextDesired, stateRef, persist, beforeSend, decision, triggerState, onTelemetry, onEvent, dispatch }) {
  const preState = decision.preMutationState || decision.state;
  const sw = await outlet.getSwitch();
  onTelemetry?.(sw);
  if (typeof sw.output !== 'boolean') return { status: 'pending', reason: 'unavailable', triggerState: preState };
  const hasTimer = sw.timer_started_at != null || sw.timer_duration != null;
  const ownedTimer = recordedActiveTrigger(stateRef.current, triggerState);

  if (decision.action === 'trigger_on') {
    if (electricalFault(sw)) return { status: 'attention', reason: 'plug-fault', triggerState: preState };
    if (hasTimer && !matchesOwnedActiveTimer(sw, stateRef.current.activeOverride)) {
      return { status: 'attention', reason: 'timer', triggerState: preState };
    }
    return applyTriggerOn({ outlet, nextDesired, stateRef, persist, beforeSend, decision, onTelemetry, onEvent, dispatch });
  }
  if (decision.action === 'keep_on') {
    const settleTrigger = () => {
      const settled = { ...decision.state };
      clearActiveFields(settled, dispatch.nowMs());
      return settled;
    };
    if (sw.output === false) {
      if (hasTimer) return { status: 'attention', reason: 'timer', triggerState: preState };
      const settled = settleTrigger();
      stateRef.current = { ...stateRef.current, activeTrigger: null, activeOverride: null, desired: nextDesired };
      await persist(stateRef.current, settled);
      onEvent?.({ event: 'trigger_released', details: { ruleId: decision.ruleId, endCause: 'timer_expired' } });
      return { status: 'synced', output: false, triggerState: settled };
    }
    if (!ownedTimer?.ruleId || (hasTimer && !matchesOwnedActiveTimer(sw, ownedTimer))) {
      return { status: 'attention', reason: 'timer', triggerState: preState };
    }
    if (!hasTimer || electricalFault(sw)) {
      const settled = await stopUnsafeActivation({ outlet, stateRef, persist, onTelemetry, settleTrigger });
      return { status: 'attention', reason: electricalFault(sw) ? 'plug-fault' : 'timer', triggerState: settled };
    }
    return { status: 'synced', output: true, triggerState: decision.state };
  }
  if (decision.reason) {
    onEvent?.({
      event: 'trigger_inhibited',
      reason: decision.reason,
      details: {
        ruleId: decision.rule?.id,
        sensorLabel: decision.rule?.sensor_label,
        metric: decision.rule?.metric,
        threshold: decision.rule?.threshold,
        direction: decision.rule?.direction
      }
    });
  }
  return applyTriggerOff({ outlet, nextDesired, stateRef, persist, beforeSend, decision, sw, ownedTimer, onTelemetry, onEvent, dispatch });
}

async function prepareTriggerDevice({
  outlet, desired, scheduleDesired, isHybridOverride, stateRef, persist, checkIntent, nowMs, triggerState, preState, onTelemetry, onEvent
}) {
  const config = await outlet.getConfig();
  if (config.initial_state !== 'off' || config.auto_on !== false || config.auto_off !== false ||
      (isHybridOverride && config.timezone !== desired.timezone)) {
    return { ok: false, result: { status: 'attention', reason: 'configuration', triggerState: preState } };
  }
  const jobs = validateDeviceJobs(await outlet.listJobs());
  if (!jobs) return { ok: false, result: { status: 'pending', reason: 'unavailable', triggerState: preState } };

  if (!isHybridOverride) {
    if (foreignEnabled(jobs, stateRef.current) || jobs.some(item => item.enable)) {
      return { ok: false, result: { status: 'attention', reason: 'foreign-job', triggerState: preState } };
    }
    return { ok: true };
  }

  let check = verifyHybridJobs(jobs, stateRef.current, scheduleDesired);
  if (check.needsInstall) {
    const installed = await reconcileShelly({
      outlet,
      desired: scheduleDesired,
      journal: stateRef.current,
      persist: async next => { stateRef.current = next; await persist(next); },
      checkIntent,
      nowMs,
      ownedActiveTimer: recordedActiveTrigger(stateRef.current, triggerState),
      onTelemetry,
      onEvent
    });
    if (installed.status !== 'synced') {
      return { ok: false, result: { ...installed, triggerState: preState } };
    }
    const rechecked = validateDeviceJobs(await outlet.listJobs());
    if (!rechecked) return { ok: false, result: { status: 'pending', reason: 'unavailable', triggerState: preState } };
    check = verifyHybridJobs(rechecked, stateRef.current, scheduleDesired);
  }
  if (!check.ok) {
    return { ok: false, result: { status: check.status || 'attention', reason: check.reason || 'ownership', triggerState: preState } };
  }
  return { ok: true };
}

async function reconcileTriggerShelly({
  outlet, desired, journal, persist, checkIntent, nowMs = Date.now,
  readTelemetry, terrariumId, triggerState, onTelemetry = null, onEvent = null
}) {
  if (!journal && desired === null) return { status: 'stopped' };
  if (journal?.inFlight) return { status: 'attention', reason: 'unknown-mutation' };
  if (!outlet || typeof persist !== 'function') return { status: 'pending', reason: 'unavailable' };
  if (desired === null) {
    return reconcileShelly({
      outlet,
      desired: null,
      journal,
      persist,
      checkIntent,
      nowMs,
      ownedActiveTimer: recordedActiveTrigger(journal, triggerState),
      onTelemetry,
      onEvent
    });
  }

  const now = nowMs();
  const isHybridOverride = desired.kind === 'timer_and_trigger' && desired.precedence === 'timer_plus_override';
  const scheduleDesired = isHybridOverride ? buildScheduleDesired(desired) : null;
  if (isHybridOverride && !validDesired(scheduleDesired)) {
    return { status: 'attention', reason: 'invalid-desired' };
  }
  const beforeSend = typeof checkIntent === 'function' ? checkIntent : undefined;

  let readings = null;
  try {
    readings = typeof readTelemetry === 'function' ? await readTelemetry(terrariumId) : null;
  } catch (_) {
    readings = null;
  }

  const decision = evaluateTriggerRules({
    triggers: desired.triggers,
    readings,
    nowMs: now,
    state: triggerState,
    intervals: desired.kind === 'timer_and_trigger' ? desired.intervals : null,
    timezone: desired.timezone,
    precedence: desired.kind === 'timer_and_trigger' ? desired.precedence : null
  });
  const preState = decision.preMutationState || decision.state;

  const stateRef = {
    current: journal || { deviceId: outlet.deviceId, jobs: [], desired: null, inFlight: null },
    mutating: false
  };
  if (journal && !validJournal(stateRef.current, outlet.deviceId)) {
    return { status: 'attention', reason: 'ownership', triggerState: preState };
  }

  if (isHybridOverride && decision.action === 'schedule_owns') {
    const scheduleRes = await reconcileShelly({
      outlet,
      desired: scheduleDesired,
      journal: stateRef.current,
      persist: async next => { stateRef.current = next; await persist(next); },
      checkIntent,
      nowMs,
      ownedActiveTimer: recordedActiveTrigger(stateRef.current, triggerState),
      onTelemetry,
      onEvent
    });
    if (decision.releasedEvent) {
      onEvent?.({ event: 'trigger_released', details: decision.releasedEvent });
    }
    return { ...scheduleRes, triggerState: decision.state };
  }

  if (!isHybridOverride && stateRef.current.jobs.length > 0) {
    const stripped = await reconcileShelly({
      outlet,
      desired: { kind: 'steady', output: false, generation: `strip:${desired.generation}` },
      journal: stateRef.current,
      persist: async next => { stateRef.current = next; await persist(next); },
      checkIntent,
      nowMs,
      ownedActiveTimer: recordedActiveTrigger(stateRef.current, triggerState),
      onTelemetry,
      onEvent
    });
    if (stripped.status !== 'synced') return { ...stripped, triggerState: preState };
  }

  const nextDesired = isHybridOverride ? scheduleDesired : { kind: desired.kind, generation: desired.generation };
  try {
    const prep = await prepareTriggerDevice({
      outlet, desired, scheduleDesired, isHybridOverride, stateRef, persist, checkIntent, nowMs, triggerState, preState, onTelemetry, onEvent
    });
    if (!prep.ok) return prep.result;
    if (typeof checkIntent === 'function' && await checkIntent() !== true) {
      return { status: 'pending', reason: 'intent-changed', triggerState: preState };
    }
    return await applyTriggerOutput({ outlet, nextDesired, stateRef, persist, beforeSend, decision, triggerState, onTelemetry, onEvent,
      dispatch: { desired, readings, nowMs } });
  } catch (err) {
    if (stateRef.mutating || stateRef.current.inFlight) {
      return { status: 'attention', reason: 'unknown-mutation', triggerState: decision.state };
    }
    return {
      status: 'pending',
      reason: err?.message === 'intent-changed' ? 'intent-changed' : 'unavailable',
      triggerState: preState
    };
  }
}

function extractLogicalReadings(latest) {
  if (!latest || typeof latest !== 'object') return [];
  const topTs = latest.timestamp || latest.captured_at || null;
  const topFault = Boolean(latest.fault);
  const topHeater = Boolean(latest.heater_active);
  const out = [];
  if (Array.isArray(latest.probe_series) && latest.readings && typeof latest.readings === 'object') {
    for (const desc of latest.probe_series) {
      if (!desc || !desc.series_id) continue;
      const reading = latest.readings[desc.series_id];
      if (!reading || typeof reading !== 'object') continue;
      const base = {
        temperature_c: reading.temp_c ?? reading.temperature_c ?? null,
        humidity_pct: reading.humidity_pct ?? null,
        timestamp: reading.timestamp || topTs,
        fault: Boolean(topFault || reading.fault),
        heater_active: Boolean(topHeater || reading.heater_active)
      };
      if (desc.recorded_label) out.push({ label: desc.recorded_label, ...base });
    }
    return out;
  }
  if (latest.probes && typeof latest.probes === 'object') {
    for (const [label, probe] of Object.entries(latest.probes)) {
      if (!probe || typeof probe !== 'object') continue;
      out.push({
        label,
        temperature_c: probe.temp_c ?? probe.temperature_c ?? null,
        humidity_pct: probe.humidity_pct ?? null,
        timestamp: probe.timestamp || topTs,
        fault: Boolean(topFault || probe.fault),
        heater_active: Boolean(topHeater || probe.heater_active)
      });
    }
  }
  return out;
}

module.exports = {
  normalizeTriggerState,
  extractLogicalReadings,
  evaluateTriggerRules,
  reconcileTriggerShelly
};
