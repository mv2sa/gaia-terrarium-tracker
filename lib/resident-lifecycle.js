'use strict';

const crypto = require('crypto');
const { contextEpoch, validateOccupancyAuthority, localDateBoundary, advanceCivilDate, timestampMs, periodBoundaryMs, migrateOccupancyAuthorityV1ToV2 } = require('./occupancy-authority');
const MAX_ACTIVE = 5;
const REASONS = new Set(['deceased', 'rehomed', 'other']);
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const RESIDENT_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const SAFE_REF = /^residents\/([a-z0-9][a-z0-9-]{0,39})\/(profile|head|body|side)\.jpg$/;
const fail = (code, message) => Object.assign(new Error(message), { code });
const copy = value => JSON.parse(JSON.stringify(value));
function namespace(op, id, boundary) { return `occ-${crypto.createHash('sha256').update(`${op}:${id}:${boundary}`).digest('hex').slice(0, 32)}`; }
function validProfile(resident, authority = null) {
  if (!resident || typeof resident !== 'object' || !RESIDENT_ID.test(resident.id) || typeof resident.name !== 'string' || !resident.name.trim() || typeof resident.species !== 'string' || !resident.species.trim()) return false;
  if (resident.reference_photos !== undefined && (!resident.reference_photos || typeof resident.reference_photos !== 'object' || Array.isArray(resident.reference_photos))) return false;
  if (resident.photo !== undefined && resident.photo !== '' && typeof resident.photo !== 'string') return false;
  const referencePhotos = resident.reference_photos || {};
  if (Object.values(referencePhotos).some(value => typeof value !== 'string')) return false;
  if (Object.keys(referencePhotos).some(key => !['profile', 'head', 'body', 'side'].includes(key))) return false;
  const references = [['profile', resident.photo], ...Object.entries(referencePhotos)];
  for (const [slot, value] of references) {
    if (!value) continue;
    const match = SAFE_REF.exec(value);
    if (!match || match[1] !== resident.id || match[2] !== slot) return false;
  }
  if (resident.care_profile_id !== undefined && resident.care_profile_id !== '' && typeof resident.care_profile_id !== 'string') return false;
  if (authority && resident.care_profile_id && (!Array.isArray(authority.care_profiles) || !authority.care_profiles.some(profile => profile && profile.id === resident.care_profile_id))) return false;
  return true;
}
function civilBoundary(value, zone) { const parsed = localDateBoundary(value, zone); return Number.isFinite(parsed) ? parsed : NaN; }
function latestClosedPeriod(authority, id) {
  return authority.periods
    .filter(period => period.resident_id === id)
    .map(period => ({ period, end: periodBoundaryMs(period, 'end', authority.installation_timezone) }))
    .filter(entry => Number.isFinite(entry.end))
    .sort((a, b) => b.end - a.end)[0]?.period;
}
function transition(authority, operation, input, now = new Date(), validate = validateOccupancyAuthority) {
  if (authority?.schema_version === 1) authority = migrateOccupancyAuthorityV1ToV2({ baseline: authority, installationTimezone: authority.installation_timezone, migrationInstant: now });
  const check = validate(authority); if (!check.valid) throw fail('LIFECYCLE_AUTHORITY_UNAVAILABLE', check.errors.join('; '));
  if (!input || !UUID_V4.test(input.operation_id || '')) throw fail('LIFECYCLE_INVALID_REQUEST', 'operation_id must be a lowercase UUID v4');
  const at = timestampMs(now); if (at === null) throw fail('LIFECYCLE_INVALID_DATE', 'Invalid mutation instant');
  const next = copy(authority); const find = id => next.residents.find(r => r.id === id); const active = () => next.residents.filter(r => r.active);
  const checkDate = (value, label) => { const b = civilBoundary(value, next.installation_timezone); if (Number.isNaN(b) || b > at) throw fail('LIFECYCLE_INVALID_DATE', `${label} is invalid or incomplete`); return b; };
  const open = id => next.periods.find(p => p.resident_id === id && periodBoundaryMs(p, 'end', next.installation_timezone) === null);
  const add = (resident, primary, arrival, boundary) => ({ resident_id: resident.id, start_at: new Date(boundary).toISOString(), end_at: null, arrival_date: arrival ?? null, departure_date: null, recognition_namespace: namespace(input.operation_id, resident.id, boundary), ...(primary ? { primary: true } : {}) });
  const close = (period, boundary, metadata = {}) => {
    period.end_at = new Date(boundary).toISOString();
    period.departure_date = metadata.departureDate ?? null;
    if (metadata.archiveReason) period.archive_reason = metadata.archiveReason;
    else delete period.archive_reason;
  };
  const segmentPeriod = (resident, boundary, primary) => {
    const period = open(resident.id);
    if (!period || boundary <= periodBoundaryMs(period, 'start', next.installation_timezone)) {
      throw fail('LIFECYCLE_INVALID_DATE', 'Lifecycle segment must open after the current period start');
    }
    close(period, boundary);
    next.periods.push(add(resident, primary, null, boundary));
    resident.arrival_date = null;
    resident.departure_date = null;
    resident.archive_reason = null;
  };
  if (operation === 'create' || operation === 'succession') {
    if (!validProfile(input.resident, next) || find(input.resident.id)) throw fail('LIFECYCLE_INVALID_PROFILE', 'Complete unique resident profile is required');
    const arrival = input.arrival_date ?? null; const arrivalMs = arrival == null ? at : checkDate(arrival, 'Arrival date');
    if (operation === 'succession') {
      const outgoing = find(input.outgoing_resident_id);
      if (!outgoing || !outgoing.active || next.primary_resident_id !== outgoing.id) throw fail('LIFECYCLE_INVALID_SUCCESSION', 'Outgoing resident must be current primary');
      if (!REASONS.has(input.reason)) throw fail('LIFECYCLE_INVALID_REASON', 'Archive reason is required');
      const old = open(outgoing.id);
      const departureDate = input.departure_date ?? null;
      const closure = departureDate == null ? at : advanceCivilDate(departureDate, 1, next.installation_timezone);
      if (!Number.isFinite(closure) || closure > at || closure <= periodBoundaryMs(old, 'start', next.installation_timezone) || arrivalMs < closure) throw fail('LIFECYCLE_INVALID_SUCCESSION', 'Succession order is invalid');
      close(old, closure, { departureDate, archiveReason: input.reason });
      outgoing.active = false;
      outgoing.archive_reason = input.reason;
      outgoing.departure_date = departureDate;
      next.primary_resident_id = null;
    }
    if (active().length >= MAX_ACTIVE) throw fail('LIFECYCLE_ACTIVE_LIMIT', 'Active resident limit reached');
    const incoming = { ...input.resident, active: true, arrival_date: arrival, archive_reason: null, departure_date: null };
    next.residents.push(incoming);
    const primary = operation === 'succession' || !next.primary_resident_id || input.primary === true;
    if (primary && next.primary_resident_id) segmentPeriod(find(next.primary_resident_id), arrivalMs, false);
    next.periods.push(add(incoming, primary, arrival, arrivalMs));
    if (primary) next.primary_resident_id = incoming.id;
  } else {
    const resident = find(input.resident_id); if (!resident) throw fail('LIFECYCLE_INVALID_PROFILE', 'Unknown resident');
    if (operation === 'archive') {
      if (!resident.active) throw fail('LIFECYCLE_CONFLICT', 'Resident is already archived'); if (!REASONS.has(input.reason)) throw fail('LIFECYCLE_INVALID_REASON', 'Archive reason is required'); const period = open(resident.id);
      const departureDate = input.departure_date ?? null;
      if (departureDate !== null) checkDate(departureDate, 'Departure date');
      const closure = departureDate === null ? at : advanceCivilDate(departureDate, 1, next.installation_timezone);
      if (!Number.isFinite(closure) || closure > at || closure <= periodBoundaryMs(period, 'start', next.installation_timezone)) throw fail('LIFECYCLE_INVALID_DATE', 'Departure date is invalid or incomplete');
      close(period, closure, { departureDate, archiveReason: input.reason });
      resident.active = false; resident.archive_reason = input.reason; resident.departure_date = departureDate;
      if (next.primary_resident_id === resident.id) { const others = active().filter(r => r.id !== resident.id); const replacement = input.replacement_primary_id ? find(input.replacement_primary_id) : null; if (others.length && (!replacement || !replacement.active || replacement.id === resident.id)) throw fail('LIFECYCLE_REPLACEMENT_REQUIRED', 'Replacement primary is required'); next.primary_resident_id = replacement?.id || null; if (replacement) segmentPeriod(replacement, closure, true); }
    } else if (operation === 'reactivate') {
      const latest = latestClosedPeriod(next, resident.id);
      if (resident.active) throw fail('LIFECYCLE_CONFLICT', 'Resident is already active'); if (latest?.archive_reason === 'deceased' && input.correction_confirmation !== true) throw fail('LIFECYCLE_DECEASED_CONFIRMATION', 'Correction confirmation is required'); if (active().length >= MAX_ACTIVE) throw fail('LIFECYCLE_ACTIVE_LIMIT', 'Active resident limit reached'); const arrival = input.arrival_date ?? null; const boundary = arrival == null ? at : checkDate(arrival, 'Arrival date'); const previous = latest ? periodBoundaryMs(latest, 'end', next.installation_timezone) : null; if (previous != null && boundary < previous) throw fail('LIFECYCLE_INVALID_DATE', 'Arrival precedes prior closure');
      const primary = input.primary === true || !next.primary_resident_id;
      if (primary && next.primary_resident_id) segmentPeriod(find(next.primary_resident_id), boundary, false);
      resident.active = true; resident.arrival_date = arrival; resident.archive_reason = null; resident.departure_date = null;
      next.periods.push(add(resident, primary, arrival, boundary)); if (primary) next.primary_resident_id = resident.id;
    } else throw fail('LIFECYCLE_INVALID_OPERATION', 'Unknown lifecycle operation');
  }
  next.context_epoch = contextEpoch(next);
  const finalCheck = validate(next);
  if (!finalCheck.valid) throw fail('LIFECYCLE_INVALID_DATE', `Derived lifecycle authority is invalid: ${finalCheck.errors.join('; ')}`);
  return next;
}
module.exports = { transition, MAX_ACTIVE, REASONS, validProfile, namespace };
