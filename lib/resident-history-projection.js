'use strict';

const { periodBoundaryMs, validateOccupancyAuthority } = require('./occupancy-authority');
const { exactDate, hasExactKeys, RESIDENT_ID, RESIDENT_REFERENCE_SLOTS: SLOTS, TERRARIUM_ID } = require('./resident-profile-schema');

const HISTORY_FORMAT = 'terrarium-tracker-resident-history';
const HISTORY_VERSION = 1;
const HISTORY_KEYS = ['format', 'version', 'terrarium_id', 'resident_id', 'source_context_epoch', 'identity', 'active', 'arrival_date', 'departure_date', 'archive_reason', 'periods'];
const IDENTITY_FIELDS = ['id', 'name', 'species', 'gender', 'gender_confirmed', 'origin', 'dob', 'dob_confirmed'];
const PERIOD_KEYS = ['resident_id', 'start_at', 'end_at', 'arrival_date', 'departure_date', 'archive_reason', 'recognition_namespace', 'primary'];
const REASONS = [null, 'deceased', 'rehomed', 'other'];

function strictTimestamp(value, nullable = false) {
  if (nullable && value === null) return true;
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

function projectedIdentity(resident) {
  const identity = {};
  for (const key of IDENTITY_FIELDS) {
    if (!Object.hasOwn(resident, key)) continue;
    const value = resident[key];
    /* istanbul ignore if -- validated/normalized schema-v2 resident identity cannot carry non-string/non-boolean values in these fields. */
    /* istanbul ignore if -- validateOccupancyAuthority plus baseline normalization guarantees these optional identity field types. */
    if ((key.endsWith('_confirmed') && typeof value !== 'boolean') ||
        (!key.endsWith('_confirmed') && (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > 500))) {
      throw new Error('RESIDENT_HISTORY_IDENTITY_INVALID');
    }
    identity[key] = value;
  }
  /* istanbul ignore if -- id is copied directly from the already validated resident. */
  if (identity.id !== resident.id) throw new Error('RESIDENT_HISTORY_IDENTITY_INVALID');
  return identity;
}

function canonicalPeriod(period, authority) {
  const start = periodBoundaryMs(period, 'start', authority.installation_timezone);
  const end = periodBoundaryMs(period, 'end', authority.installation_timezone);
  /* istanbul ignore if -- validateOccupancyAuthority has already rejected invalid or open periods for an archived resident. */
  if (end === null || !Number.isFinite(end) || (start !== null && !Number.isFinite(start))) {
    throw new Error('RESIDENT_HISTORY_PERIOD_OPEN');
  }
  return {
    resident_id: period.resident_id,
    start_at: start === null ? null : new Date(start).toISOString(),
    end_at: new Date(end).toISOString(),
    arrival_date: period.arrival_date ?? null,
    departure_date: period.departure_date ?? null,
    archive_reason: period.archive_reason ?? null,
    recognition_namespace: period.recognition_namespace,
    primary: period.primary === true
  };
}

function projectResidentHistory(authority, residentId, terrariumId) {
  if (!TERRARIUM_ID.test(terrariumId) || !RESIDENT_ID.test(residentId) ||
      authority?.schema_version !== 2 || !validateOccupancyAuthority(authority).valid) {
    throw new Error('RESIDENT_HISTORY_AUTHORITY_INVALID');
  }
  const resident = authority.residents.find(item => item.id === residentId);
  if (!resident) throw new Error('RESIDENT_HISTORY_RESIDENT_MISSING');
  if (resident.active !== false) throw new Error('RESIDENT_HISTORY_RESIDENT_ACTIVE');
  const startTime = period => period.start_at === null ? -Infinity : Date.parse(period.start_at);
  const periods = authority.periods.filter(period => period.resident_id === residentId)
    .map(period => canonicalPeriod(period, authority))
    .sort((left, right) => startTime(left) - startTime(right));
  if (!periods.length) throw new Error('RESIDENT_HISTORY_PERIOD_MISSING');
  const latest = periods.at(-1);
  const history = {
    format: HISTORY_FORMAT,
    version: HISTORY_VERSION,
    terrarium_id: terrariumId,
    resident_id: residentId,
    source_context_epoch: authority.context_epoch,
    identity: projectedIdentity(resident),
    active: false,
    arrival_date: latest.arrival_date,
    departure_date: latest.departure_date,
    archive_reason: latest.archive_reason,
    periods
  };
  /* istanbul ignore if -- history is constructed exclusively from a validated authority above. */
  if (!validateResidentHistory(history).valid) throw new Error('RESIDENT_HISTORY_INVALID');
  return history;
}

function validateResidentHistory(history) {
  const fail = error => ({ valid: false, error });
  if (!hasExactKeys(history, HISTORY_KEYS) || history.format !== HISTORY_FORMAT ||
      history.version !== HISTORY_VERSION || !TERRARIUM_ID.test(history.terrarium_id) ||
      !RESIDENT_ID.test(history.resident_id) || !/^[a-f0-9]{64}$/.test(history.source_context_epoch) ||
      history.active !== false || !history.identity || typeof history.identity !== 'object' ||
      Array.isArray(history.identity) || Object.keys(history.identity).some(key => !IDENTITY_FIELDS.includes(key)) ||
      history.identity.id !== history.resident_id || !Array.isArray(history.periods) || !history.periods.length) {
    return fail('RESIDENT_HISTORY_INVALID');
  }
  if (typeof history.identity.name !== 'string' || !history.identity.name.trim() ||
      typeof history.identity.species !== 'string' || !history.identity.species.trim() ||
      Object.entries(history.identity).some(([key, value]) => key.endsWith('_confirmed')
        ? typeof value !== 'boolean'
        : typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > 500) ||
      !exactDate(history.arrival_date) || !exactDate(history.departure_date) || !REASONS.includes(history.archive_reason)) {
    return fail('RESIDENT_HISTORY_INVALID');
  }
  let previousEnd = null;
  for (const period of history.periods) {
    if (!hasExactKeys(period, PERIOD_KEYS) || period.resident_id !== history.resident_id ||
        !strictTimestamp(period.start_at, true) || !strictTimestamp(period.end_at) ||
        (period.start_at !== null && Date.parse(period.start_at) >= Date.parse(period.end_at)) ||
        !exactDate(period.arrival_date) || !exactDate(period.departure_date) || !REASONS.includes(period.archive_reason) ||
        typeof period.recognition_namespace !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{7,127}$/.test(period.recognition_namespace) ||
        typeof period.primary !== 'boolean' || (previousEnd !== null && (period.start_at === null || Date.parse(period.start_at) < previousEnd))) {
      return fail('RESIDENT_HISTORY_PERIOD_INVALID');
    }
    previousEnd = Date.parse(period.end_at);
  }
  const latest = history.periods.at(-1);
  if (history.arrival_date !== latest.arrival_date || history.departure_date !== latest.departure_date ||
      history.archive_reason !== latest.archive_reason) return fail('RESIDENT_HISTORY_PROJECTION_MISMATCH');
  return { valid: true, value: history };
}

function markdownText(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').replace(/([\\`*_{}[\]()<>#+.!|~-])/g, '\\$1');
}

function archiveReason(reason) {
  if (reason === 'deceased') return 'Deceased';
  if (reason === 'rehomed') return 'Rehomed';
  if (reason === 'other') return 'Other';
  return 'Reason not recorded';
}

function deriveResidentIndex(history, profile = null, media = []) {
  if (!validateResidentHistory(history).valid) throw new Error('RESIDENT_HISTORY_INVALID');
  const lines = ['# Resident chronology', '', `Resident: ${markdownText(history.identity.name)}`, ''];
  if (profile?.story) lines.push('## Story', '', markdownText(profile.story), '');
  lines.push('## Lifecycle', '');
  for (const period of history.periods) {
    const arrival = period.arrival_date || 'Arrival date not recorded';
    const departure = period.departure_date || 'Departure date not recorded';
    lines.push(`- ${markdownText(arrival)} → ${markdownText(departure)} — ${archiveReason(period.archive_reason)}`);
  }
  if (profile?.highlights?.length) {
    lines.push('', '## Factual highlights', '');
    for (const highlight of profile.highlights) {
      lines.push(`- ${highlight.date ? `Highlight date ${markdownText(highlight.date)}: ` : 'Highlight date not recorded: '}${markdownText(highlight.text)}`);
    }
  }
  if (media.length) {
    lines.push('', '## Selected media', '');
    const seen = new Set();
    for (const item of media) {
      if (!SLOTS.includes(item.slot) || seen.has(item.slot)) throw new Error('RESIDENT_HISTORY_MEDIA_INVALID');
      seen.add(item.slot);
      lines.push(`- [${markdownText(item.slot)}](media/${item.slot}.jpg)`);
    }
  }
  return `${lines.join('\n')}\n`;
}

module.exports = {
  deriveResidentIndex,
  markdownText,
  projectResidentHistory,
  validateResidentHistory
};
