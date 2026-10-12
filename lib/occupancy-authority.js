'use strict';

const crypto = require('crypto');
const { bioactiveState } = require('./bioactive');

const INVALID_BOUNDARY = Symbol('invalid-boundary');
const ARCHIVE_REASONS = ['deceased', 'rehomed', 'other'];

function own(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function validTimezone(timezone) {
  if (typeof timezone !== 'string' || !timezone.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format();
    return true;
  } catch (_) {
    return false;
  }
}

function parseDate(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    ? value : undefined;
}

function partsAt(milliseconds, timezone) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit'
  }).formatToParts(new Date(milliseconds)).reduce((parts, part) => {
    if (part.type !== 'literal') parts[part.type] = part.value;
    return parts;
  }, {});
}

function civilDate(value, timezone) {
  if (value instanceof Date || typeof value === 'number') {
    if (!validTimezone(timezone)) return undefined;
    try {
      const parts = partsAt(Number(value instanceof Date ? value.getTime() : value), timezone);
      return `${parts.year}-${parts.month}-${parts.day}`;
    } catch (_) {
      return undefined;
    }
  }
  return parseDate(value);
}

function localDateBoundary(value, timezone) {
  if (!validTimezone(timezone)) return NaN;
  const target = civilDate(value, timezone);
  if (target === null || target === undefined) return NaN;
  const [year, month, day] = target.split('-').map(Number);
  const targetUtc = Date.UTC(year, month - 1, day);
  let instant = targetUtc;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const shown = partsAt(instant, timezone);
    const shownUtc = Date.parse(`${shown.year}-${shown.month}-${shown.day}T${String(Number(shown.hour) % 24).padStart(2, '0')}:${shown.minute}:${shown.second}Z`);
    instant += targetUtc - shownUtc;
  }
  const result = partsAt(instant, timezone);
  return `${result.year}-${result.month}-${result.day}` === target && Number(result.hour) % 24 === 0
    && result.minute === '00' && result.second === '00' ? instant : NaN;
}

function advanceCivilDate(date, days, timezone) {
  const parsed = parseDate(date);
  if (parsed === undefined || parsed === null) return NaN;
  const [year, month, day] = parsed.split('-').map(Number);
  const next = new Date(Date.UTC(year, month - 1, day + days));
  const text = next.toISOString().slice(0, 10);
  return localDateBoundary(text, timezone);
}

function shiftCivilDate(date, days) {
  const parsed = parseDate(date);
  const [year, month, day] = parsed.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

function timestampMs(value) {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  const datePart = value.slice(0, 10);
  if (parseDate(datePart) === undefined) return null;
  const time = /T(\d{2}):(\d{2}):(\d{2})/.exec(value);
  if (!time || Number(time[1]) > 23 || Number(time[2]) > 59 || Number(time[3]) > 59) return null;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) ? milliseconds : null;
}

function periodBoundaryMs(period, boundary, timezone) {
  if (!period || typeof period !== 'object') return INVALID_BOUNDARY;
  const exact = period[`${boundary}_at`];
  if (exact !== undefined && exact !== null) {
    const milliseconds = timestampMs(exact);
    return milliseconds === null ? INVALID_BOUNDARY : milliseconds;
  }
  const dateKey = boundary === 'start' ? 'start_date' : 'end_date';
  const date = parseDate(period[dateKey]);
  if (date === undefined) return INVALID_BOUNDARY;
  if (date === null) return null;
  const milliseconds = localDateBoundary(date, timezone);
  return Number.isFinite(milliseconds) ? milliseconds : INVALID_BOUNDARY;
}

function contextEpoch(authority) {
  const { context_epoch: ignored, ...withoutEpoch } = authority || {};
  return crypto.createHash('sha256').update(stable(withoutEpoch)).digest('hex');
}

function validateOccupancyAuthority(authority) {
  const errors = [];
  if (!authority || typeof authority !== 'object' || Array.isArray(authority)) return { valid: false, errors: ['authority must be an object'] };
  if (!bioactiveState(authority).valid) errors.push('invalid bioactive flag');
  const version = authority.schema_version;
  if (version !== 1 && version !== 2) errors.push('unsupported schema version');
  if (!validTimezone(authority.installation_timezone)) errors.push('invalid installation timezone');
  if (typeof authority.context_epoch !== 'string' || !/^[a-f0-9]{64}$/.test(authority.context_epoch) || contextEpoch(authority) !== authority.context_epoch) errors.push('invalid context epoch');
  if (!authority.provenance || typeof authority.provenance !== 'object' || Array.isArray(authority.provenance)) errors.push('missing provenance');
  const residents = authority.residents;
  if (!Array.isArray(residents)) errors.push('residents must be an array');
  const list = Array.isArray(residents) ? residents : [];
  const ids = new Set();
  list.forEach(resident => {
    if (!resident || typeof resident.id !== 'string' || !resident.id.trim() || ids.has(resident.id)
      || typeof resident.active !== 'boolean') errors.push('invalid resident roster');
    else ids.add(resident.id);
  });
  const periods = authority.periods;
  if (!Array.isArray(periods)) errors.push('periods must be an array');
  const periodList = Array.isArray(periods) ? periods : [];
  const byResident = new Map();
  const namespaces = new Set();
  periodList.forEach(period => {
    const allowed = version === 1
      ? ['resident_id', 'start_date', 'end_date', 'start_at', 'end_at', 'primary']
      : ['resident_id', 'start_at', 'end_at', 'arrival_date', 'departure_date', 'archive_reason', 'recognition_namespace', 'primary', 'start_date', 'end_date'];
    const start = periodBoundaryMs(period, 'start', authority.installation_timezone);
    const end = periodBoundaryMs(period, 'end', authority.installation_timezone);
    const duplicateStart = period?.start_date != null && period?.start_at != null;
    const duplicateEnd = period?.end_date != null && period?.end_at != null;
    let metadataValid = true;
    if (version === 2 && period && typeof period === 'object') {
      metadataValid = own(period, 'arrival_date') && own(period, 'departure_date')
        && parseDate(period.arrival_date) !== undefined && parseDate(period.departure_date) !== undefined;
      if (period.arrival_date != null && start !== INVALID_BOUNDARY && start !== null) metadataValid = metadataValid && civilDate(start, authority.installation_timezone) === period.arrival_date;
      if (period.departure_date != null && end !== INVALID_BOUNDARY && end !== null) metadataValid = metadataValid && end === advanceCivilDate(period.departure_date, 1, authority.installation_timezone);
      if (period.start_date != null && start !== INVALID_BOUNDARY && start !== null) metadataValid = metadataValid && civilDate(start, authority.installation_timezone) === period.start_date;
      if (period.end_date != null && end !== INVALID_BOUNDARY && end !== null) metadataValid = metadataValid && civilDate(end, authority.installation_timezone) === period.end_date;
    }
    const namespaceValid = version === 1 || (typeof period?.recognition_namespace === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{7,127}$/.test(period.recognition_namespace) && !namespaces.has(period.recognition_namespace));
    if (version === 2 && namespaceValid) namespaces.add(period.recognition_namespace);
    const reasonValid = period?.archive_reason === undefined || period.archive_reason === null || ['deceased', 'rehomed', 'other'].includes(period.archive_reason);
    const resident = list.find(item => item && item.id === period?.resident_id);
    const openPeriod = end === null;
    const archiveValid = openPeriod ? !own(period, 'archive_reason') : (period?.archive_reason === undefined
      || period.archive_reason === null || ARCHIVE_REASONS.includes(period.archive_reason)
      );
    const valid = period && typeof period === 'object' && !Array.isArray(period) && Object.keys(period).every(key => allowed.includes(key))
      && resident && start !== INVALID_BOUNDARY && end !== INVALID_BOUNDARY && metadataValid && namespaceValid && reasonValid
      && archiveValid
      && !duplicateStart && !duplicateEnd
      && (version !== 2 || !openPeriod || period.departure_date === null)
      && (period.primary === undefined || typeof period.primary === 'boolean') && (start === null || end === null || start < end);
    if (!valid) errors.push('invalid occupancy period');
    if (start !== INVALID_BOUNDARY && end !== INVALID_BOUNDARY) {
      const entries = byResident.get(period?.resident_id) || [];
      entries.push({ start, end });
      byResident.set(period?.resident_id, entries);
    }
  });
  byResident.forEach(entries => {
    entries.sort((a, b) => (a.start ?? -Infinity) - (b.start ?? -Infinity));
    for (let i = 1; i < entries.length; i += 1) if (entries[i - 1].end === null || entries[i].start === null || entries[i].start < entries[i - 1].end) errors.push('overlapping occupancy periods');
  });
  if (!own(authority, 'primary_resident_id') || (authority.primary_resident_id !== null && (typeof authority.primary_resident_id !== 'string' || !ids.has(authority.primary_resident_id)))) errors.push('invalid primary resident');
  const primary = authority.primary_resident_id;
  if (primary && list.find(resident => resident && resident.id === primary)?.active === false) errors.push('archived resident cannot be primary');
  if (primary && !periodList.some(period => period?.resident_id === primary && periodBoundaryMs(period, 'end', authority.installation_timezone) === null)) errors.push('primary has no open occupancy period');
  if (version === 1 && periodList.some(period => list.find(resident => resident && resident.id === period?.resident_id)?.active === false && periodBoundaryMs(period, 'end', authority.installation_timezone) === null)) errors.push('archived resident has open occupancy period');
  if (version === 2) list.forEach(resident => {
    if (!resident || typeof resident.id !== 'string') return;
    const open = periodList.filter(period => period?.resident_id === resident.id && periodBoundaryMs(period, 'end', authority.installation_timezone) === null);
    if ((resident.active && open.length !== 1) || (!resident.active && open.length)) errors.push('resident activity does not match occupancy periods');
    const latest = periodList
      .filter(period => period?.resident_id === resident.id)
      .map(period => ({ period, boundary: periodBoundaryMs(period, 'end', authority.installation_timezone) }))
      .filter(entry => entry.boundary !== INVALID_BOUNDARY)
      .sort((a, b) => (b.boundary ?? Infinity) - (a.boundary ?? Infinity))[0]?.period;
    if (latest) {
      if (own(resident, 'arrival_date') && resident.arrival_date !== latest.arrival_date) errors.push('resident lifecycle projection mismatch');
      if (own(resident, 'departure_date') && resident.departure_date !== latest.departure_date) errors.push('resident lifecycle projection mismatch');
      if (own(resident, 'archive_reason') && resident.archive_reason !== (latest.archive_reason ?? null)) errors.push('resident lifecycle projection mismatch');
    }
  });
  const openPrimary = periodList.filter(period => period?.primary === true && periodBoundaryMs(period, 'end', authority.installation_timezone) === null);
  if (openPrimary.length > 1 || openPrimary.some(period => primary === null || period.resident_id !== primary)) errors.push('conflicting open primary periods');
  if (version === 2 && primary && !openPrimary.some(period => period.resident_id === primary)) errors.push('primary open period is not marked primary');
  const primaries = periodList
    .filter(period => period?.primary === true)
    .map(period => ({
      start: periodBoundaryMs(period, 'start', authority.installation_timezone),
      end: periodBoundaryMs(period, 'end', authority.installation_timezone)
    }))
    .filter(period => period.start !== INVALID_BOUNDARY && period.end !== INVALID_BOUNDARY)
    .sort((a, b) => (a.start ?? -Infinity) - (b.start ?? -Infinity));
  for (let i = 1; i < primaries.length; i += 1) if (primaries[i - 1].end === null || primaries[i].start === null || primaries[i].start < primaries[i - 1].end) errors.push('overlapping primary occupancy periods');
  return { valid: errors.length === 0, errors };
}

function resolveResidentContextAt(authority, timestamp) {
  const check = validateOccupancyAuthority(authority);
  if (!check.valid) return { outcome: 'unavailable', reason: check.errors[0] };
  const milliseconds = timestampMs(timestamp);
  if (milliseconds === null) return { outcome: 'unavailable', reason: 'unknown timestamp' };
  const matches = authority.periods.filter(period => {
    const start = periodBoundaryMs(period, 'start', authority.installation_timezone);
    const end = periodBoundaryMs(period, 'end', authority.installation_timezone);
    return (start === null || milliseconds >= start) && (end === null || milliseconds < end);
  });
  if (!matches.length) return { outcome: 'not_applicable', context_epoch: authority.context_epoch, provenance: authority.provenance };
  if (matches.length > 1) {
    const primary = matches.filter(period => period.primary === true);
    if (primary.length !== 1) return { outcome: 'ambiguous', reason: 'overlapping_occupancy', context_epoch: authority.context_epoch, provenance: authority.provenance };
    const resident = authority.residents.find(item => item.id === primary[0].resident_id);
    return { outcome: 'active', resident: { ...resident }, resident_id: resident.id, residents: matches.map(period => ({ ...authority.residents.find(item => item.id === period.resident_id) })), recognition_namespace: primary[0].recognition_namespace, context_epoch: authority.context_epoch, provenance: authority.provenance };
  }
  const resident = authority.residents.find(item => item.id === matches[0].resident_id);
  return { outcome: 'active', resident: { ...resident }, resident_id: resident.id, residents: [{ ...resident }], recognition_namespace: matches[0].recognition_namespace, context_epoch: authority.context_epoch, provenance: authority.provenance };
}

function compatibilityResidentAttribution(authority, observation) {
  if (!authority || (observation?.resident_sighted !== true && observation?.resident_confirmed !== true)
    || (Array.isArray(observation.resident_sightings) && observation.resident_sightings.some(item => item?.resident_id))) return null;
  const milliseconds = timestampMs(observation?.observation?.datetime || observation?.image_time || observation?.timestamp);
  if (milliseconds === null || !validateOccupancyAuthority(authority).valid) return null;
  const matches = authority.periods.filter(period => {
    const start = periodBoundaryMs(period, 'start', authority.installation_timezone);
    const end = periodBoundaryMs(period, 'end', authority.installation_timezone);
    return start !== INVALID_BOUNDARY && end !== INVALID_BOUNDARY
      && (start === null || milliseconds >= start) && (end === null || milliseconds < end);
  });
  return matches.length === 1 ? { resident_attribution: { resident_id: matches[0].resident_id, method: 'compatibility-inferred', evidence_tier: 'uncertain' } } : null;
}

function createOccupancyAuthority({ baseline, installationTimezone, provenance = { source: 'keeper' }, migrationInstant = null }) {
  if (baseline?.residents !== undefined && !Array.isArray(baseline.residents)) throw new Error('invalid resident roster');
  const source = Array.isArray(baseline?.residents) ? baseline.residents : (baseline?.resident && typeof baseline.resident === 'object' ? [baseline.resident] : []);
  if (source.some(resident => !resident || typeof resident.id !== 'string' || (resident.active !== undefined && typeof resident.active !== 'boolean'))) throw new Error('invalid resident roster');
  const residents = source.map(resident => ({ ...resident, active: resident.active !== false }));
  const requested = own(baseline || {}, 'primary_resident_id') ? baseline.primary_resident_id : (baseline?.resident?.id ?? residents[0]?.id ?? null);
  if (requested !== null && typeof requested !== 'string') throw new Error('invalid primary resident');
  const sourcePeriods = Array.isArray(baseline?.periods) ? baseline.periods : [];
  const periods = sourcePeriods.map((period, index) => ({ ...period,
    arrival_date: period.arrival_date ?? period.start_date ?? null,
    departure_date: period.departure_date ?? null,
    recognition_namespace: period.recognition_namespace || compatibilityNamespace(index, period, periodBoundaryMs(period, 'start', installationTimezone), periodBoundaryMs(period, 'end', installationTimezone))
  }));
  const authority = { ...(baseline || {}), schema_version: 2, installation_timezone: installationTimezone, residents, primary_resident_id: requested, periods, provenance: { ...provenance } };
  delete authority.resident;
  if (migrationInstant) {
    const milliseconds = timestampMs(migrationInstant);
    authority.provenance.migration_instant = milliseconds === null ? migrationInstant : new Date(milliseconds).toISOString();
  }
  authority.context_epoch = contextEpoch(authority);
  return authority;
}

function compatibilityNamespace(index, period, start, end) {
  return `compat-${crypto.createHash('sha256').update(`${index}:${period.resident_id}:${start}:${end}`).digest('hex').slice(0, 24)}`;
}

function migrateOccupancyAuthorityV1ToV2({ baseline, installationTimezone, migrationInstant }) {
  const timezone = baseline?.installation_timezone || installationTimezone;
  const migrationMs = timestampMs(migrationInstant);
  if (!migrationInstant || !validTimezone(timezone) || migrationMs === null) throw new Error('invalid migration input');
  if (!baseline || baseline.schema_version !== 1) throw new Error('invalid occupancy authority');
  const sourceCheck = validateOccupancyAuthority(baseline);
  if (!sourceCheck.valid) {
    if (!Array.isArray(baseline.residents) || baseline.residents.some(resident => !resident || typeof resident.id !== 'string' || (resident.active !== undefined && typeof resident.active !== 'boolean'))) throw new Error('invalid resident roster');
    if (new Set(baseline.residents.map(resident => resident.id)).size !== baseline.residents.length) throw new Error('invalid migrated occupancy authority');
    if (sourceCheck.errors.includes('invalid resident roster')) throw new Error('invalid resident roster');
    throw new Error('invalid occupancy authority');
  }
  const sourcePeriods = [...baseline.periods];
  const openResidentIds = new Set(sourcePeriods
    .filter(period => periodBoundaryMs(period, 'end', timezone) === null)
    .map(period => period.resident_id));
  sourcePeriods.push(...baseline.residents
    .filter(resident => resident.active === true && !openResidentIds.has(resident.id))
    .map(resident => ({
      resident_id: resident.id,
      start_at: new Date(migrationMs).toISOString(),
      end_at: null,
      primary: resident.id === baseline.primary_resident_id
    })));
  const periods = sourcePeriods.map((period, index) => {
    const start = periodBoundaryMs(period, 'start', timezone);
    const end = periodBoundaryMs(period, 'end', timezone);
    const migrated = {
      resident_id: period.resident_id,
      start_at: start === null ? null : new Date(start).toISOString(),
      end_at: end === null ? null : new Date(end).toISOString(),
      arrival_date: period.start_date ?? null,
      departure_date: null,
      recognition_namespace: compatibilityNamespace(index, period, start, end)
    };
    if (period.primary !== undefined) migrated.primary = period.primary;
    // v1 end_date is the exclusive civil boundary. v2 departure_date is inclusive metadata.
    if (period.end_date !== undefined && period.end_date !== null) {
      const previous = shiftCivilDate(period.end_date, -1);
      migrated.departure_date = previous;
    } else if (period.end_date === null) migrated.departure_date = null;
    return migrated;
  });
  if (baseline.primary_resident_id) {
    const openPrimary = periods.find(period => period.resident_id === baseline.primary_resident_id
      && periodBoundaryMs(period, 'end', timezone) === null);
    openPrimary.primary = true;
  }
  const residents = baseline.residents.map(resident => {
    const latest = periods
      .filter(period => period.resident_id === resident.id)
      .map(period => ({
        period,
        boundary: periodBoundaryMs(period, 'end', timezone) ?? Number.POSITIVE_INFINITY
      }))
      .sort((a, b) => b.boundary - a.boundary)[0]?.period;
    return latest ? {
      ...resident,
      active: resident.active !== false,
      arrival_date: latest.arrival_date,
      departure_date: latest.departure_date,
      archive_reason: latest.archive_reason ?? null
    } : { ...resident, active: false };
  });
  const output = { ...baseline, schema_version: 2, installation_timezone: timezone, residents, periods, provenance: { ...baseline.provenance, migration_source: 'v1', migration_instant: new Date(migrationMs).toISOString() } };
  output.context_epoch = contextEpoch(output);
  return output;
}

function migrateLegacyOccupancy(args) {
  if (args.baseline?.schema_version === 2) {
    if (!validateOccupancyAuthority(args.baseline).valid) throw new Error('invalid occupancy authority');
    return args.baseline;
  }
  if (args.baseline?.schema_version === 1) {
    if (!validateOccupancyAuthority(args.baseline).valid) throw new Error('invalid occupancy authority');
    return args.baseline;
  }
  const baseline = { schema_version: 1, ...args.baseline, installation_timezone: args.installationTimezone, provenance: args.baseline?.provenance || { source: 'legacy' }, periods: args.baseline?.periods || [] };
  if (!own(baseline, 'residents')) baseline.residents = baseline.resident ? [baseline.resident] : [];
  if (!Array.isArray(baseline.residents) || baseline.residents.some(resident => !resident || typeof resident.id !== 'string' || (resident.active !== undefined && typeof resident.active !== 'boolean'))) throw new Error('invalid resident roster');
  baseline.residents = baseline.residents.map(resident => ({ ...resident, active: resident.active !== false }));
  if (!own(baseline, 'primary_resident_id')) baseline.primary_resident_id = baseline.residents.find(resident => resident.active !== false)?.id || null;
  if (baseline.primary_resident_id && !baseline.residents.some(resident => resident.id === baseline.primary_resident_id && resident.active !== false)) baseline.primary_resident_id = null;
  if (!baseline.periods.length) {
    const migrationMs = timestampMs(args.migrationInstant);
    if (migrationMs === null) throw new Error('invalid migration input');
    const instant = new Date(migrationMs).toISOString();
    baseline.periods = baseline.residents.filter(resident => resident.active !== false).map(resident => ({ resident_id: resident.id, start_at: instant, end_at: null, ...(resident.id === baseline.primary_resident_id ? { primary: true } : {}) }));
  }
  baseline.provenance = { ...baseline.provenance, boundary: 'technical-migration-instant' };
  baseline.context_epoch = contextEpoch(baseline);
  return migrateOccupancyAuthorityV1ToV2({ ...args, baseline });
}

module.exports = { localDateBoundary, advanceCivilDate, contextEpoch, timestampMs, periodBoundaryMs, validateOccupancyAuthority, resolveResidentContextAt, compatibilityResidentAttribution, createOccupancyAuthority, migrateOccupancyAuthorityV1ToV2, migrateLegacyOccupancy };
