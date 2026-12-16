'use strict';

const {
  projectTargetSchedule,
  validIntervals,
  resolveScheduleWindow
} = require('../../../lib/smart-plug-sync/timing');
const {
  isValidIanaTimezone,
  civilDate,
  getUtcOffsetMinutes,
  zonedWallTimeToInstant,
  partsAt
} = require('../../../lib/trend-window');

const SAFE_EDGE_MARGIN_SEC = 1800; // 30 minutes away from any endpoint for bench reliability

function formatMinutes(totalMinutes) {
  const normalized = ((totalMinutes % 1440) + 1440) % 1440;
  const h = Math.floor(normalized / 60);
  const m = normalized % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function makeVentilationBaseline(intervals) {
  return {
    resident: { id: 'bench-resident', name: 'Isolated Bench Fixture', species: 'Bench fixture', active: false },
    schedules: {
      ventilation: {
        timer: intervals.map((interval, idx) => ({
          id: `ba02-fan-${idx + 1}`,
          action: 'run',
          timing_mode: 'wall_clock_end',
          start_time: interval.start,
          end_time: interval.end,
          max_intensity_pct: 100
        }))
      }
    }
  };
}

function validateCandidateSchedule(intervals, timezone, nowMs, { expectedInWindow = null } = {}) {
  if (!validIntervals(intervals)) return null;
  const projected = projectTargetSchedule(makeVentilationBaseline(intervals), 'ventilation', timezone, nowMs);
  if (!projected) return null;
  const win = resolveScheduleWindow(projected.intervals, timezone, nowMs);
  if (!win.valid || !Number.isFinite(win.secondsUntilNextEdge) || win.secondsUntilNextEdge < SAFE_EDGE_MARGIN_SEC) {
    return null;
  }
  if (expectedInWindow !== null && win.inWindow !== expectedInWindow) return null;
  return { intervals: projected.intervals, timezone, inWindow: win.inWindow, secondsUntilNextEdge: win.secondsUntilNextEdge };
}

function buildSafeBenchSchedules({ nowMs, timezone }) {
  if (!isValidIanaTimezone(timezone)) {
    throw new Error(`Invalid IANA timezone: ${timezone}`);
  }
  const parts = partsAt(nowMs, timezone);
  const nowHour = Number(parts.hour) % 24;
  const nowMin = nowHour * 60 + Number(parts.minute);

  // 1. Single-cycle schedule currently ON so sync must actuate relay ON.
  let singleCycleOn = null;
  for (const startShift of [-180, -240, -120, -300]) {
    for (const endShift of [180, 240, 120, 300]) {
      const startH = Math.floor((((nowMin + startShift) % 1440) + 1440) % 1440 / 60);
      const endH = Math.floor((((nowMin + endShift) % 1440) + 1440) % 1440 / 60);
      const candidate = [{ start: formatMinutes(startH * 60 + 15), end: formatMinutes(endH * 60 + 45) }];
      const checked = validateCandidateSchedule(candidate, timezone, nowMs, { expectedInWindow: true });
      if (checked) {
        singleCycleOn = checked;
        break;
      }
    }
    if (singleCycleOn) break;
  }

  // 2. Multi-cycle schedule (2 disjoint cycles) currently OFF so cutover transitions ON -> OFF.
  let multiCycleEdit = null;
  const baseOffsets = [
    [[240, 300], [420, 480]],
    [[300, 360], [540, 600]],
    [[360, 420], [600, 660]],
    [[180, 240], [480, 540]]
  ];
  for (const [[s1, e1], [s2, e2]] of baseOffsets) {
    const h = offset => Math.floor((((nowMin + offset) % 1440) + 1440) % 1440 / 60);
    const candidate = [
      { start: formatMinutes(h(s1) * 60 + 10), end: formatMinutes(h(e1) * 60 + 20) },
      { start: formatMinutes(h(s2) * 60 + 30), end: formatMinutes(h(e2) * 60 + 40) }
    ];
    const checked = validateCandidateSchedule(candidate, timezone, nowMs, { expectedInWindow: false });
    if (checked) {
      multiCycleEdit = checked;
      break;
    }
  }

  // 3. Representable overnight schedule spanning midnight (start > end).
  let overnightCycle = null;
  const overnightStarts = ['21:15', '22:15', '23:15', '20:15'];
  const overnightEnds = ['05:45', '06:45', '04:45', '07:45'];
  for (const start of overnightStarts) {
    for (const end of overnightEnds) {
      const checked = validateCandidateSchedule([{ start, end }], timezone, nowMs);
      if (checked) {
        overnightCycle = checked;
        break;
      }
    }
    if (overnightCycle) break;
  }

  if (!singleCycleOn || !multiCycleEdit || !overnightCycle) {
    throw new Error('Could not compute safe non-edge bench schedules for the current clock/timezone.');
  }

  return { singleCycleOn, multiCycleEdit, overnightCycle };
}

function verifyCutoverTraceOrder({ trace, previousOnJobIds, newOffJobIds, newOnJobIds }) {
  const prevOnSet = new Set(previousOnJobIds);
  const newOffSet = new Set(newOffJobIds);
  const newOnSet = new Set(newOnJobIds);

  const disabledPrevOnSeqs = new Map();
  const enabledNewOffSeqs = new Map();
  const enabledNewOnSeqs = new Map();
  const offRelaySeqs = [];
  const switchSetOffSeqs = [];

  for (const entry of trace) {
    if (entry.status !== 200 || !entry.authenticated) continue;
    if (entry.method === 'Schedule.Update' && entry.paramsSummary) {
      const { id, enable } = entry.paramsSummary;
      if (prevOnSet.has(id) && enable === false && !disabledPrevOnSeqs.has(id)) {
        disabledPrevOnSeqs.set(id, entry.seq);
      }
      if (newOffSet.has(id) && enable === true && !enabledNewOffSeqs.has(id)) {
        enabledNewOffSeqs.set(id, entry.seq);
      }
      if (newOnSet.has(id) && enable === true && !enabledNewOnSeqs.has(id)) {
        enabledNewOnSeqs.set(id, entry.seq);
      }
    }
    if (entry.method === 'Switch.Set' && entry.paramsSummary?.on === false) {
      offRelaySeqs.push(entry.seq);
      switchSetOffSeqs.push(entry.seq);
    }
    if (entry.method === 'Switch.GetStatus' && entry.resultSummary?.output === false) {
      offRelaySeqs.push(entry.seq);
    }
  }

  const allPrevOnDisabled = [...prevOnSet].every(id => disabledPrevOnSeqs.has(id));
  const allNewOffEnabled = [...newOffSet].every(id => enabledNewOffSeqs.has(id));
  const allNewOnEnabled = [...newOnSet].every(id => enabledNewOnSeqs.has(id));

  const maxPrevOnDisabledSeq = disabledPrevOnSeqs.size ? Math.max(...disabledPrevOnSeqs.values()) : 0;
  const maxNewOffEnabledSeq = enabledNewOffSeqs.size ? Math.max(...enabledNewOffSeqs.values()) : 0;
  const minNewOnEnabledSeq = enabledNewOnSeqs.size ? Math.min(...enabledNewOnSeqs.values()) : Infinity;

  const relayOffAfterOldOnBeforeNewOn = offRelaySeqs.some(
    seq => seq > maxPrevOnDisabledSeq && seq < minNewOnEnabledSeq
  );
  const switchSetOffBeforeNewOn = switchSetOffSeqs.some(
    seq => seq > maxPrevOnDisabledSeq && seq < minNewOnEnabledSeq
  );
  const prevOnDisabledBeforeNewOn = maxPrevOnDisabledSeq < minNewOnEnabledSeq;
  const newOffEnabledBeforeNewOn = maxNewOffEnabledSeq < minNewOnEnabledSeq;

  return {
    ok: allPrevOnDisabled && allNewOffEnabled && allNewOnEnabled &&
      prevOnDisabledBeforeNewOn && relayOffAfterOldOnBeforeNewOn && newOffEnabledBeforeNewOn,
    allPrevOnDisabled,
    allNewOffEnabled,
    allNewOnEnabled,
    prevOnDisabledBeforeNewOn,
    relayOffAfterOldOnBeforeNewOn,
    switchSetOffBeforeNewOn,
    newOffEnabledBeforeNewOn
  };
}

function refineOffsetTransitionInstant(loMs, hiMs, fromOffsetMin, timezone) {
  let lo = loMs;
  let hi = hiMs;
  while (hi - lo > 60000) {
    const mid = Math.floor((lo + hi) / 2);
    if (getUtcOffsetMinutes(mid, timezone) === fromOffsetMin) lo = mid;
    else hi = mid;
  }
  return hi;
}

function findDstTransitions(timezone, year) {
  let springForward = null;
  let fallBack = null;
  let prevDayMs = Date.UTC(year, 0, 1, 12, 0, 0);
  let prevOffset = getUtcOffsetMinutes(prevDayMs, timezone);
  for (let dayMs = Date.UTC(year, 0, 2, 12, 0, 0), endMs = Date.UTC(year + 1, 0, 1, 12, 0, 0); dayMs < endMs; dayMs += 86400000) {
    const offset = getUtcOffsetMinutes(dayMs, timezone);
    if (offset !== prevOffset) {
      const exactMs = refineOffsetTransitionInstant(prevDayMs, dayMs, prevOffset, timezone);
      // Use the local civil date at the exact minute before/at the transition instant.
      const localDate = civilDate(exactMs, timezone);
      if (offset > prevOffset && !springForward) {
        springForward = { date: localDate, fromOffsetMin: prevOffset, toOffsetMin: offset };
      } else if (offset < prevOffset && !fallBack) {
        fallBack = { date: localDate, fromOffsetMin: prevOffset, toOffsetMin: offset };
      }
    }
    prevDayMs = dayMs;
    prevOffset = offset;
  }
  return { springForward, fallBack };
}

function findUnsafeDstClocks(timezone, transitions) {
  let nonexistentClock = null;
  let ambiguousClock = null;
  if (transitions.springForward) {
    for (let totalMin = 0; totalMin < 1440 && !nonexistentClock; totalMin++) {
      const clock = formatMinutes(totalMin);
      const instant = zonedWallTimeToInstant(transitions.springForward.date, clock, timezone);
      if (!Number.isFinite(instant)) nonexistentClock = clock;
    }
  }
  if (transitions.fallBack) {
    for (let totalMin = 0; totalMin < 1440 && !ambiguousClock; totalMin++) {
      const clock = formatMinutes(totalMin);
      const early = zonedWallTimeToInstant(transitions.fallBack.date, clock, timezone, { disambiguation: 'earlier' });
      const late = zonedWallTimeToInstant(transitions.fallBack.date, clock, timezone, { disambiguation: 'later' });
      if (Number.isFinite(early) && Number.isFinite(late) && early !== late) ambiguousClock = clock;
    }
  }
  return { nonexistentClock, ambiguousClock };
}

function evaluateDstAndOvernightContract({ timezone, nowMs }) {
  const year = Number(civilDate(nowMs, timezone).slice(0, 4));
  let transitions = findDstTransitions(timezone, year);
  let dstEvaluatedTimezone = timezone;
  let usedReferenceDstZone = false;

  if (!transitions.springForward || !transitions.fallBack) {
    dstEvaluatedTimezone = 'America/New_York';
    usedReferenceDstZone = true;
    transitions = findDstTransitions(dstEvaluatedTimezone, year);
  }

  const { nonexistentClock, ambiguousClock } = findUnsafeDstClocks(dstEvaluatedTimezone, transitions);
  const springRejected = nonexistentClock
    ? projectTargetSchedule(makeVentilationBaseline([{ start: nonexistentClock, end: '12:00' }]), 'ventilation', dstEvaluatedTimezone, nowMs) === null
    : false;
  const fallRejected = ambiguousClock
    ? projectTargetSchedule(makeVentilationBaseline([{ start: ambiguousClock, end: '12:00' }]), 'ventilation', dstEvaluatedTimezone, nowMs) === null
    : false;

  const overnight = [{ start: '22:15', end: '05:45' }];
  const overnightProjected = projectTargetSchedule(makeVentilationBaseline(overnight), 'ventilation', dstEvaluatedTimezone, nowMs);

  const springNoonMs = zonedWallTimeToInstant(transitions.springForward.date, '12:00', dstEvaluatedTimezone);
  const springNightMs = zonedWallTimeToInstant(transitions.springForward.date, '23:30', dstEvaluatedTimezone);
  const fallEarlyMorningMs = zonedWallTimeToInstant(transitions.fallBack.date, '04:30', dstEvaluatedTimezone);

  const springNoonWin = resolveScheduleWindow(overnight, dstEvaluatedTimezone, springNoonMs);
  const springNightWin = resolveScheduleWindow(overnight, dstEvaluatedTimezone, springNightMs);
  const fallMorningWin = resolveScheduleWindow(overnight, dstEvaluatedTimezone, fallEarlyMorningMs);

  const windowsAccurate = Boolean(
    overnightProjected &&
    springNoonWin.valid && springNoonWin.inWindow === false &&
    springNightWin.valid && springNightWin.inWindow === true &&
    fallMorningWin.valid && fallMorningWin.inWindow === true
  );

  return {
    ok: springRejected && fallRejected && windowsAccurate,
    plugTimezone: timezone,
    dstEvaluatedTimezone,
    usedReferenceDstZone,
    springForwardDate: transitions.springForward?.date || null,
    fallBackDate: transitions.fallBack?.date || null,
    nonexistentClock,
    ambiguousClock,
    springRejected,
    fallRejected,
    overnightAccepted: Boolean(overnightProjected),
    windowsAccurate
  };
}

module.exports = {
  SAFE_EDGE_MARGIN_SEC,
  makeVentilationBaseline,
  buildSafeBenchSchedules,
  verifyCutoverTraceOrder,
  evaluateDstAndOvernightContract
};
