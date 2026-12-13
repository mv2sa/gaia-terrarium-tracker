'use strict';

const { sanitizeReportData } = require('./report-model');
const { publicChangeField, publicChangeValue } = require('./report-change-fields');
const {
  buildClimateComparisonsContainer,
  buildClimateComparisonsContainerAsync,
  buildReferenceComparisonsContainer,
  buildReferenceComparisonsContainerAsync
} = require('./report-changes-climate');

const ENCLOSURE_CHANGE_ROOTS = Object.freeze({
  enclosure: 'hardware',
  hardware: 'hardware',
  baskingProbes: 'hardware',
  soil: 'substrate',
  schedules: 'schedule',
  cleanup_crew: 'cleanup_crew',
  plants: 'plants'
});

const VALID_ACTIONS = new Set(['added', 'removed', 'changed']);

function parseStrictIsoTimestamp(str) {
  if (typeof str !== 'string') return null;
  const isoPattern = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})$/i;
  const match = str.match(isoPattern);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);

  if (month < 1 || month > 12) return null;
  if (day < 1 || day > 31) return null;
  if (hour < 0 || hour > 23) return null;
  if (minute < 0 || minute > 59) return null;
  if (second < 0 || second > 60) return null;

  const ms = Date.parse(str);

  let offsetMinutes = 0;
  const tz = match[8].toUpperCase();
  if (tz !== 'Z') {
    const sign = tz[0] === '-' ? -1 : 1;
    const cleanTz = tz.slice(1).replace(':', '');
    const offHours = Number(cleanTz.slice(0, 2));
    const offMins = Number(cleanTz.slice(2, 4));
    offsetMinutes = sign * (offHours * 60 + offMins);
  }

  const localMs = ms + offsetMinutes * 60000;
  const localDate = new Date(localMs);
  if (
    localDate.getUTCFullYear() !== year ||
    localDate.getUTCMonth() + 1 !== month ||
    localDate.getUTCDate() !== day ||
    localDate.getUTCHours() !== hour ||
    localDate.getUTCMinutes() !== minute ||
    localDate.getUTCSeconds() !== second
  ) {
    return null;
  }

  return { ms, iso: new Date(ms).toISOString() };
}

function isRootIncluded(root, inclusions) {
  if (!inclusions) return true;
  if (root === 'enclosure' || root === 'schedules') {
    return inclusions.includeSchedules !== false;
  }
  if (root === 'soil') {
    return inclusions.includeSubstrate !== false;
  }
  if (root === 'cleanup_crew') {
    return inclusions.includeCleanupCrew !== false;
  }
  if (root === 'plants') {
    return inclusions.includePlants !== false;
  }
  return false;
}

function resolveValueState(raw, key, action, schema) {
  const isAdd = action === 'added';
  const isRemove = action === 'removed';

  if (key === 'old_value' && isAdd) {
    return { value: null, available: true, state: 'unset' };
  }
  if (key === 'new_value' && isRemove) {
    return { value: null, available: true, state: 'unset' };
  }

  if (!Object.hasOwn(raw, key) || raw[key] === undefined) {
    return { value: null, available: false, state: 'unavailable' };
  }

  if (raw[key] === null) {
    return { value: null, available: true, state: 'recorded' };
  }

  if (schema && !publicChangeValue(schema, raw[key])) {
    return { value: null, available: false, state: 'withheld' };
  }

  const safe = sanitizeReportData(raw[key]);
  let unchanged = false;
  try { unchanged = safe !== undefined && JSON.stringify(safe) === JSON.stringify(raw[key]); }
  catch { /* Non-JSON source values are not recorded report evidence. */ }
  if (!unchanged) {
    return { value: null, available: false, state: 'withheld' };
  }

  return { value: safe, available: true, state: 'recorded' };
}

function formatDefaultSummary(action, path, oldState, newState) {
  const verb = action === 'added' ? 'Added' : action === 'removed' ? 'Removed' : 'Changed';
  const heading = `${verb} ${path}`;
  if (!oldState || !newState) return heading;
  const text = state => {
    if (state.state !== 'recorded') return `[${state.state}]`;
    const value = typeof state.value === 'string' ? state.value : JSON.stringify(state.value);
    return value.length > 140 ? `${value.slice(0, 140)}…` : value;
  };
  if (action === 'added') return `${heading}: ${text(newState)}`;
  if (action === 'removed') return `${heading}: ${text(oldState)}`;
  return `${heading}: ${text(oldState)} → ${text(newState)}`;
}

function processRawConfigurationEvent(raw, { startMs, endMs, inclusions }) {
  if (!raw || typeof raw !== 'object') {
    return { outcome: 'excluded' };
  }

  const parsedTs = parseStrictIsoTimestamp(raw.timestamp);
  if (!parsedTs) {
    return { outcome: 'invalid_timestamp' };
  }

  if (parsedTs.ms < startMs || parsedTs.ms >= endMs) {
    return { outcome: 'out_of_range' };
  }

  const path = String(raw.path || raw.field || '').trim();
  const segments = path.split('.').map(s => s.replace(/\[\d+\]/g, ''));
  const root = segments[0];

  if (!Object.prototype.hasOwnProperty.call(ENCLOSURE_CHANGE_ROOTS, root)) {
    return { outcome: 'excluded' };
  }

  if (raw.category !== ENCLOSURE_CHANGE_ROOTS[root]) {
    return { outcome: 'excluded' };
  }

  if (!VALID_ACTIONS.has(raw.action)) {
    return { outcome: 'excluded' };
  }

  const schema = publicChangeField(path);
  if (!schema) return { outcome: 'excluded' };

  if (!isRootIncluded(root, inclusions)) {
    return { outcome: 'deselected' };
  }

  const oldState = resolveValueState(raw, 'old_value', raw.action, schema);
  const newState = resolveValueState(raw, 'new_value', raw.action, schema);

  let summary;
  if (oldState.state === 'withheld' || newState.state === 'withheld') {
    const verb = raw.action === 'added' ? 'Added' : raw.action === 'removed' ? 'Removed' : 'Changed';
    summary = `${verb} ${path}: [withheld]`;
  } else {
    summary = formatDefaultSummary(raw.action, path, oldState, newState);
  }

  return {
    outcome: 'eligible',
    event: {
      timestamp: parsedTs.iso,
      category: raw.category,
      field: path,
      action: raw.action,
      summary,
      old_value: oldState.value,
      old_value_available: oldState.available,
      old_value_state: oldState.state,
      new_value: newState.value,
      new_value_available: newState.available,
      new_value_state: newState.state
    }
  };
}

function projectConfigurationChanges({
  changeLog,
  period,
  inclusions,
  baselineUnavailable = false
}) {
  const allOwningDeselected = Boolean(
    inclusions &&
    inclusions.includeSchedules === false &&
    inclusions.includeSubstrate === false &&
    inclusions.includeCleanupCrew === false &&
    inclusions.includePlants === false
  );

  if (allOwningDeselected) {
    return {
      status: 'not_included',
      reason: 'deselected',
      events: [],
      provenance: {
        source: 'enclosure_change_log',
        retention_limit: 100,
        retained_count: Array.isArray(changeLog) ? changeLog.length : 0,
        invalid_timestamp_count: 0,
        excluded_count: 0,
        history_completeness: 'unknown'
      }
    };
  }

  if (baselineUnavailable) {
    return {
      status: 'unavailable',
      reason: 'baseline_unavailable',
      events: [],
      provenance: {
        source: 'enclosure_change_log',
        retention_limit: 100,
        retained_count: 0,
        invalid_timestamp_count: 0,
        excluded_count: 0,
        history_completeness: 'unknown'
      }
    };
  }

  const rawEvents = Array.isArray(changeLog) ? changeLog : [];
  let invalidTimestampCount = 0;
  let excludedCount = 0;
  const eligibleEvents = [];
  const startMs = period?.startMs;
  const endMs = period?.endMs;

  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    return {
      status: 'unavailable',
      reason: 'invalid_period',
      events: [],
      provenance: {
        source: 'enclosure_change_log',
        retention_limit: 100,
        retained_count: rawEvents.length,
        invalid_timestamp_count: 0,
        excluded_count: 0,
        history_completeness: 'unknown'
      }
    };
  }

  for (const raw of rawEvents) {
    const result = processRawConfigurationEvent(raw, { startMs, endMs, inclusions });
    if (result.outcome === 'eligible') {
      eligibleEvents.push(result.event);
    } else if (result.outcome === 'invalid_timestamp') {
      invalidTimestampCount += 1;
    } else if (result.outcome === 'excluded') {
      excludedCount += 1;
    }
  }

  const provenance = {
    source: 'enclosure_change_log',
    retention_limit: 100,
    retained_count: rawEvents.length,
    invalid_timestamp_count: invalidTimestampCount,
    excluded_count: excludedCount,
    history_completeness: 'unknown'
  };

  if (!eligibleEvents.length) {
    return {
      status: 'empty',
      reason: null,
      events: [],
      provenance
    };
  }

  return {
    status: 'available',
    reason: null,
    events: eligibleEvents,
    provenance
  };
}

function buildReportChanges({
  period,
  baseline,
  baselineUnavailable = false,
  inclusions,
  terrarium,
  isReference = false,
  evidence,
  history,
  ambientEvidence,
  ambientHistory,
  referenceZone,
  referenceLoadStatus = 'not_configured',
  suppressResidentRecords = false
}) {
  const timezone = period?.timezone;

  const climate = buildClimateComparisonsContainer({
    evidence,
    history,
    period,
    timezone,
    inclusions,
    terrarium
  });

  const reference = buildReferenceComparisonsContainer({
    ambientEvidence,
    ambientHistory,
    referenceZone,
    referenceLoadStatus,
    period,
    timezone,
    inclusions,
    isReference
  });

  const configuration = projectConfigurationChanges({
    changeLog: baseline?.enclosure_change_log,
    period,
    inclusions,
    suppressResidentRecords,
    baselineUnavailable
  });

  return {
    climate,
    reference,
    configuration
  };
}

async function buildReportChangesAsync({
  period,
  baseline,
  baselineUnavailable = false,
  inclusions,
  terrarium,
  isReference = false,
  evidence,
  history,
  ambientEvidence,
  ambientHistory,
  referenceZone,
  referenceLoadStatus = 'not_configured',
  suppressResidentRecords = false
}, yieldFn) {
  const timezone = period?.timezone;
  const climate = await buildClimateComparisonsContainerAsync({
    evidence,
    history,
    period,
    timezone,
    inclusions,
    terrarium
  }, yieldFn);
  const reference = await buildReferenceComparisonsContainerAsync({
    ambientEvidence,
    ambientHistory,
    referenceZone,
    referenceLoadStatus,
    period,
    timezone,
    inclusions,
    isReference
  }, yieldFn);
  const configuration = projectConfigurationChanges({
    changeLog: baseline?.enclosure_change_log,
    period,
    inclusions,
    suppressResidentRecords,
    baselineUnavailable
  });

  return { climate, reference, configuration };
}

module.exports = {
  ENCLOSURE_CHANGE_ROOTS,
  isRootIncluded,
  parseStrictIsoTimestamp,
  resolveValueState,
  formatDefaultSummary,
  projectConfigurationChanges,
  buildReportChanges,
  buildReportChangesAsync
};
