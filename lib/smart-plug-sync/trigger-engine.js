'use strict';

const { civilDate, civilDateAdd, zonedWallTimeToInstant } = require('../trend-window');
const {
  reconcileShelly,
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

const clockMinutes = s => Number(s.slice(0, 2)) * 60 + Number(s.slice(3));
const normalizeLabel = label => typeof label === 'string' ? label.trim().toLowerCase() : '';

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

function resolveScheduleWindow(intervals, timezone, nowMs) {
  if (!Array.isArray(intervals) || !intervals.length || typeof timezone !== 'string' || !timezone) {
    return { valid: false, inWindow: false, secondsUntilNextEdge: null };
  }
  let today;
  let local;
  try {
    today = civilDate(nowMs, timezone);
    local = new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).format(new Date(nowMs));
  } catch (_) {
    return { valid: false, inWindow: false, secondsUntilNextEdge: null };
  }
  if (!today || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(local)) {
    return { valid: false, inWindow: false, secondsUntilNextEdge: null };
  }
  const days = [civilDateAdd(today, -1), today, civilDateAdd(today, 1)];
  let nextEdgeMs = Infinity;
  for (const { start, end } of intervals) {
    for (const clock of [start, end]) {
      for (const day of days) {
        const early = zonedWallTimeToInstant(day, clock, timezone);
        const late = zonedWallTimeToInstant(day, clock, timezone, { disambiguation: 'later' });
        if (!Number.isFinite(early) || early !== late) {
          return { valid: false, inWindow: false, secondsUntilNextEdge: null };
        }
        if (early > nowMs && early < nextEdgeMs) nextEdgeMs = early;
      }
    }
  }
  const nowMin = clockMinutes(local);
  const inWindow = intervals.some(({ start, end }) => {
    const s = clockMinutes(start);
    const e = clockMinutes(end);
    return s < e ? (nowMin >= s && nowMin < e) : (nowMin >= s || nowMin < e);
  });
  const secondsUntilNextEdge = Number.isFinite(nextEdgeMs) ? Math.max(0, Math.floor((nextEdgeMs - nowMs) / 1000)) : null;
  return { valid: true, inWindow, secondsUntilNextEdge };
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
    if (key) map.set(key, item);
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

function evaluateTriggerRules({ triggers, readings, nowMs, state, intervals = null, timezone = null, precedence = null }) {
  const nextState = normalizeTriggerState(state, nowMs);
  const readingsMap = indexReadingsByLabel(readings);
  const latched = new Set(nextState.latchedRuleIds);

  if (nextState.activeRuleId && nextState.activeUntilMs !== null && nowMs >= nextState.activeUntilMs) {
    clearActiveFields(nextState, nextState.activeUntilMs);
  }

  let windowInfo = null;
  if (Array.isArray(intervals) && intervals.length > 0 && precedence) {
    windowInfo = resolveScheduleWindow(intervals, timezone, nowMs);
    if (!windowInfo.valid) {
      nextState.inhibitedReason = 'clock-or-edge';
      if (nextState.activeRuleId) clearActiveFields(nextState, nowMs);
      return { action: 'off', reason: 'clock-or-edge', state: nextState, preMutationState: nextState };
    }
    if (precedence === 'window_gated' && !windowInfo.inWindow) {
      nextState.inhibitedReason = 'outside-window';
      if (nextState.activeRuleId) clearActiveFields(nextState, nowMs);
      return { action: 'off', reason: 'outside-window', state: nextState, preMutationState: nextState };
    }
    if (precedence === 'timer_plus_override' && windowInfo.inWindow) {
      nextState.inhibitedReason = null;
      clearActiveFields(nextState);
      return { action: 'schedule_owns', reason: null, state: nextState, preMutationState: nextState };
    }
  }

  const evaluated = new Map();
  let telemetryFailure = null;
  for (const rule of triggers) {
    const check = evaluateRuleTelemetry(rule, readingsMap, nowMs);
    evaluated.set(rule.id, check);
    if (!check.ok) {
      if (!telemetryFailure) telemetryFailure = check.reason;
      continue;
    }
    if (latched.has(rule.id) && ruleReleased(rule, check.value)) {
      latched.delete(rule.id);
    }
  }
  nextState.latchedRuleIds = [...latched];

  if (nextState.activeRuleId) {
    const activeRule = triggers.find(r => r.id === nextState.activeRuleId);
    const activeEval = activeRule ? evaluated.get(activeRule.id) : null;
    if (!activeRule || !activeEval || !activeEval.ok || ruleReleased(activeRule, activeEval.value)) {
      const reason = !activeEval || !activeEval.ok ? (activeEval?.reason || 'telemetry-stale') : null;
      clearActiveFields(nextState, nowMs);
      nextState.inhibitedReason = reason;
      return { action: 'off', reason, state: nextState, preMutationState: nextState };
    }
    nextState.inhibitedReason = null;
    return { action: 'keep_on', ruleId: activeRule.id, reason: null, state: nextState, preMutationState: nextState };
  }

  let inhibitedReason = null;
  for (const rule of triggers) {
    const check = evaluated.get(rule.id);
    if (!check || !check.ok) {
      if (!inhibitedReason) inhibitedReason = check?.reason || 'telemetry-stale';
      continue;
    }
    if (!ruleTripped(rule, check.value)) continue;
    if (latched.has(rule.id)) {
      inhibitedReason = 'hysteresis-latched';
      continue;
    }
    if (nextState.lastEndedMs !== null && (nowMs - nextState.lastEndedMs) < rule.cooldown_sec * 1000) {
      inhibitedReason = 'cooldown';
      continue;
    }
    if (nextState.runs24h.length >= rule.max_runs_per_24h) {
      inhibitedReason = 'daily-cap';
      continue;
    }
    let durationSec = rule.max_duration_sec;
    if (windowInfo && Number.isFinite(windowInfo.secondsUntilNextEdge)) {
      const availableSec = windowInfo.secondsUntilNextEdge - 95;
      if (availableSec < 1) {
        inhibitedReason = 'clock-or-edge';
        continue;
      }
      durationSec = Math.min(durationSec, availableSec);
    }
    // Preserve uncharged pre-mutation state for non-mutating preflight failures.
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
      action: 'trigger_on',
      ruleId: rule.id,
      toggleAfterSec: durationSec,
      reason: null,
      state: committedState,
      preMutationState
    };
  }

  nextState.inhibitedReason = inhibitedReason || telemetryFailure;
  return { action: 'off', reason: nextState.inhibitedReason, state: nextState, preMutationState: nextState };
}

function recordedActiveTrigger(journal, triggerState) {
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

async function applyTriggerOn({ outlet, nextDesired, stateRef, persist, beforeSend, decision }) {
  const preState = decision.preMutationState || decision.state;
  stateRef.current = {
    ...stateRef.current,
    inFlight: { action: 'trigger_on', ruleId: decision.ruleId, toggleAfterSec: decision.toggleAfterSec }
  };
  await persist(stateRef.current, decision.state);
  stateRef.mutating = true;
  try {
    await outlet.setOutput(true, beforeSend, { toggleAfterSec: decision.toggleAfterSec });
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
  if (verified.output !== true ||
      (verified.timer_duration != null && Math.abs(Number(verified.timer_duration) - decision.toggleAfterSec) > 1)) {
    throw new Error('output');
  }
  const activeTrigger = {
    ruleId: decision.ruleId,
    duration: verified.timer_duration != null ? Number(verified.timer_duration) : decision.toggleAfterSec,
    startedAt: verified.timer_started_at != null ? Number(verified.timer_started_at) : null,
    untilMs: decision.state.activeUntilMs
  };
  const finalState = {
    ...decision.state,
    activeTimerDuration: activeTrigger.duration,
    activeTimerStartedAt: activeTrigger.startedAt
  };
  stateRef.current = { ...stateRef.current, inFlight: null, activeTrigger, desired: nextDesired };
  await persist(stateRef.current, finalState);
  stateRef.mutating = false;
  return { status: 'synced', output: true, triggerState: finalState };
}

async function applyTriggerOff({ outlet, nextDesired, stateRef, persist, beforeSend, decision, sw, ownedTimer }) {
  const preState = decision.preMutationState || decision.state;
  const hasTimer = sw.timer_started_at != null || sw.timer_duration != null;
  if (sw.output === false) {
    if (hasTimer) return { status: 'attention', reason: 'timer', triggerState: preState };
    if (stateRef.current.activeTrigger || stateRef.current.desired?.generation !== nextDesired.generation ||
        stateRef.current.desired?.kind !== nextDesired.kind) {
      stateRef.current = { ...stateRef.current, activeTrigger: null, desired: nextDesired };
      await persist(stateRef.current, decision.state);
    }
    return { status: 'synced', output: false, triggerState: decision.state };
  }
  if (hasTimer && !matchesOwnedActiveTimer(sw, ownedTimer)) {
    return { status: 'attention', reason: 'timer', triggerState: preState };
  }
  stateRef.current = { ...stateRef.current, inFlight: { action: 'output', on: false } };
  await persist(stateRef.current);
  stateRef.mutating = true;
  try {
    await outlet.setOutput(false, beforeSend);
  } catch (err) {
    if (err?.code === 'aborted') {
      stateRef.mutating = false;
      stateRef.current = { ...stateRef.current, inFlight: null };
      await persist(stateRef.current);
      return { status: 'pending', reason: 'intent-changed', triggerState: preState };
    }
    throw err;
  }
  const verified = await outlet.getSwitch();
  if (verified.output !== false || verified.timer_started_at != null || verified.timer_duration != null) {
    throw new Error('output');
  }
  stateRef.current = { ...stateRef.current, inFlight: null, activeTrigger: null, desired: nextDesired };
  await persist(stateRef.current, decision.state);
  stateRef.mutating = false;
  return { status: 'synced', output: false, triggerState: decision.state };
}

async function applyTriggerOutput({ outlet, nextDesired, stateRef, persist, beforeSend, decision, now, triggerState }) {
  const preState = decision.preMutationState || decision.state;
  const sw = await outlet.getSwitch();
  if (typeof sw.output !== 'boolean') return { status: 'pending', reason: 'unavailable', triggerState: preState };
  const hasTimer = sw.timer_started_at != null || sw.timer_duration != null;
  const ownedTimer = recordedActiveTrigger(stateRef.current, triggerState);

  if (decision.action === 'trigger_on') {
    if (hasTimer) return { status: 'attention', reason: 'timer', triggerState: preState };
    return applyTriggerOn({ outlet, nextDesired, stateRef, persist, beforeSend, decision });
  }
  if (decision.action === 'keep_on') {
    if (sw.output === false) {
      if (hasTimer) return { status: 'attention', reason: 'timer', triggerState: preState };
      const settled = {
        ...decision.state,
        lastEndedMs: now,
        activeRuleId: null,
        activeUntilMs: null,
        activeTimerStartedAt: null,
        activeTimerDuration: null
      };
      stateRef.current = { ...stateRef.current, activeTrigger: null, desired: nextDesired };
      await persist(stateRef.current, settled);
      return { status: 'synced', output: false, triggerState: settled };
    }
    if (hasTimer && !matchesOwnedActiveTimer(sw, ownedTimer)) {
      return { status: 'attention', reason: 'timer', triggerState: preState };
    }
    return { status: 'synced', output: true, triggerState: decision.state };
  }
  return applyTriggerOff({ outlet, nextDesired, stateRef, persist, beforeSend, decision, sw, ownedTimer });
}

async function prepareTriggerDevice({
  outlet, desired, scheduleDesired, isHybridOverride, stateRef, persist, checkIntent, nowMs, triggerState, preState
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
      ownedActiveTimer: recordedActiveTrigger(stateRef.current, triggerState)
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
  readTelemetry, terrariumId, triggerState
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
      ownedActiveTimer: recordedActiveTrigger(journal, triggerState)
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
      nowMs
    });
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
      ownedActiveTimer: recordedActiveTrigger(stateRef.current, triggerState)
    });
    if (stripped.status !== 'synced') return { ...stripped, triggerState: preState };
  }

  const nextDesired = isHybridOverride ? scheduleDesired : { kind: desired.kind, generation: desired.generation };
  try {
    const prep = await prepareTriggerDevice({
      outlet, desired, scheduleDesired, isHybridOverride, stateRef, persist, checkIntent, nowMs, triggerState, preState
    });
    if (!prep.ok) return prep.result;
    if (typeof checkIntent === 'function' && await checkIntent() !== true) {
      return { status: 'pending', reason: 'intent-changed', triggerState: preState };
    }
    return await applyTriggerOutput({ outlet, nextDesired, stateRef, persist, beforeSend, decision, now, triggerState });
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
      if (desc.display_name && normalizeLabel(desc.display_name) !== normalizeLabel(desc.recorded_label)) {
        out.push({ label: desc.display_name, ...base });
      }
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
