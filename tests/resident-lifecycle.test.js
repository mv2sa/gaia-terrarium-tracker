'use strict';

const {
  createOccupancyAuthority, contextEpoch, migrateOccupancyAuthorityV1ToV2,
  resolveResidentContextAt, validateOccupancyAuthority
} = require('../lib/occupancy-authority');
const { transition, validProfile, namespace, MAX_ACTIVE, REASONS } = require('../lib/resident-lifecycle');

const NOW = '2026-08-10T12:00:00Z';
const OP = '123e4567-e89b-42d3-a456-426614174000';

function authority(overrides = {}) {
  const installationTimezone = overrides.installation_timezone || 'Etc/UTC';
  const period = {
    resident_id: 'gaia',
    start_at: '2026-01-01T00:00:00.000Z',
    end_at: null,
    arrival_date: null,
    departure_date: null,
    recognition_namespace: namespace('seed', 'gaia', 0),
    primary: true
  };
  const value = createOccupancyAuthority({
    installationTimezone,
    baseline: {
      residents: [{ id: 'gaia', name: 'Gaia', species: 'Gecko', active: true }],
      primary_resident_id: 'gaia',
      periods: [period],
      provenance: { source: 'test' },
      ...overrides
    }
  });
  value.periods = [period];
  value.primary_resident_id = 'gaia';
  value.context_epoch = contextEpoch(value);
  return value;
}

function withSecondResident() {
  const value = authority();
  value.residents.push({ id: 'fern', name: 'Fern', species: 'Skink', active: true });
  value.periods.push({
    resident_id: 'fern', start_at: '2026-02-01T00:00:00.000Z', end_at: null,
    arrival_date: null, departure_date: null,
    recognition_namespace: namespace('seed', 'fern', 0)
  });
  value.context_epoch = contextEpoch(value);
  return value;
}

test('exports stable lifecycle constants and validates profiles', () => {
  expect(MAX_ACTIVE).toBe(5);
  expect(REASONS.has('deceased')).toBe(true);
  expect(validProfile({ id: 'x', name: 'X', species: 'Gecko' })).toBe(true);
  expect(validProfile({ id: 'x', name: '', species: 'Gecko' })).toBe(false);
  expect(validProfile({ id: 'x', name: 'X', species: 'Gecko', photo: '../secret' })).toBe(false);
  expect(validProfile({ id: 'X', name: 'X', species: 'Gecko' })).toBe(false);
  expect(validProfile({ id: 'x', name: 'X', species: 'Gecko', photo: 'residents/x/head.jpg' })).toBe(false);
  expect(validProfile({ id: 'x', name: 'X', species: 'Gecko', photo: 'residents/x/profile.png' })).toBe(false);
  expect(validProfile({ id: 'x', name: 'X', species: 'Gecko', photo: 0 })).toBe(false);
  expect(validProfile({ id: 'x', name: 'X', species: 'Gecko', photo: '../bad', reference_photos: { profile: 'residents/x/profile.jpg' } })).toBe(false);
  expect(validProfile({ id: 'x', name: 'X', species: 'Gecko', reference_photos: { profile: '../bad' } })).toBe(false);
  expect(validProfile({ id: 'x', name: 'X', species: 'Gecko', reference_photos: { profile: 'residents/x/profile.png' } })).toBe(false);
  expect(validProfile({ id: 'x', name: 'X', species: 'Gecko', reference_photos: { head: 0 } })).toBe(false);
  expect(validProfile({ id: 'x', name: 'X', species: 'Gecko', care_profile_id: 0 }, { care_profiles: [] })).toBe(false);
  expect(validProfile({ id: 'x', name: 'X', species: 'Gecko', reference_photos: { dorsal: 'residents/x/body.jpg' } })).toBe(false);
  expect(validProfile({ id: 'x', name: 'X', species: 'Gecko', care_profile_id: 'missing' }, { care_profiles: [] })).toBe(false);
  expect(validProfile({ id: 'x', name: 'X', species: 'Gecko', care_profile_id: 'care' }, { care_profiles: [{ id: 'care' }] })).toBe(true);
  expect(namespace('a', 'b', 1)).toMatch(/^occ-[a-f0-9]{32}$/);
});

test('creates and archives a resident with required evidence fields', () => {
  const created = transition(authority(), 'create', { operation_id: OP, resident: { id: 'fern', name: 'Fern', species: 'Skink' } }, NOW);
  expect(created.residents.find(resident => resident.id === 'fern')).toMatchObject({ active: true });
  expect(created.periods.at(-1)).toMatchObject({ resident_id: 'fern', end_at: null, recognition_namespace: expect.any(String) });
  const archived = transition(created, 'archive', { operation_id: OP, resident_id: 'fern', reason: 'rehomed' }, '2026-08-10T12:00:01Z');
  expect(archived.residents.find(resident => resident.id === 'fern').active).toBe(false);
  expect(archived.periods.at(-1)).toMatchObject({ archive_reason: 'rehomed' });
});

test('rejects malformed operations and supports reactivation', () => {
  expect(() => transition(authority(), 'create', {}, NOW)).toThrow('operation_id');
  expect(() => transition(authority(), 'archive', { operation_id: OP, resident_id: 'gaia', reason: 'bad' }, NOW)).toThrow('Archive reason');
  const archived = transition(authority(), 'archive', { operation_id: OP, resident_id: 'gaia', reason: 'deceased' }, NOW);
  expect(() => transition(archived, 'reactivate', { operation_id: OP, resident_id: 'gaia' }, NOW)).toThrow('Correction confirmation');
  const active = transition(archived, 'reactivate', { operation_id: OP, resident_id: 'gaia', correction_confirmation: true }, NOW);
  expect(active.residents[0].active).toBe(true);
});

test('archives exact completed civil days at the following local midnight across DST', () => {
  const value = authority({ installation_timezone: 'America/Los_Angeles' });
  value.periods[0].start_at = '2026-01-01T08:00:00.000Z';
  value.context_epoch = contextEpoch(value);
  const archived = transition(value, 'archive', {
    operation_id: OP, resident_id: 'gaia', reason: 'rehomed', departure_date: '2026-03-08'
  }, '2026-03-09T08:00:00Z');
  expect(archived.periods[0]).toMatchObject({
    departure_date: '2026-03-08', end_at: '2026-03-09T07:00:00.000Z', archive_reason: 'rehomed'
  });
  expect(resolveResidentContextAt(archived, '2026-03-09T06:59:59Z').outcome).toBe('active');
  expect(resolveResidentContextAt(archived, '2026-03-09T07:00:00Z').outcome).toBe('not_applicable');
  expect(() => transition(value, 'archive', {
    operation_id: OP, resident_id: 'gaia', reason: 'rehomed', departure_date: '2026-03-09'
  }, '2026-03-09T06:00:00Z')).toThrow('incomplete');
});

test('archives non-primary directly and segments an explicit replacement primary', () => {
  const cooccupied = withSecondResident();
  const fernArchived = transition(cooccupied, 'archive', {
    operation_id: OP, resident_id: 'fern', reason: 'other'
  }, NOW);
  expect(fernArchived.primary_resident_id).toBe('gaia');
  expect(fernArchived.periods.filter(period => period.resident_id === 'gaia')).toHaveLength(1);

  expect(() => transition(cooccupied, 'archive', {
    operation_id: OP, resident_id: 'gaia', reason: 'rehomed'
  }, NOW)).toThrow('Replacement primary');
  const replaced = transition(cooccupied, 'archive', {
    operation_id: OP, resident_id: 'gaia', reason: 'rehomed', replacement_primary_id: 'fern'
  }, NOW);
  expect(replaced.primary_resident_id).toBe('fern');
  expect(replaced.periods.filter(period => period.resident_id === 'fern')).toHaveLength(2);
  expect(replaced.periods.at(-1)).toMatchObject({ resident_id: 'fern', primary: true, start_at: '2026-08-10T12:00:00.000Z' });
  expect(validateOccupancyAuthority(replaced).valid).toBe(true);
});

test('reactivation uses latest chronological history and segments the current primary', () => {
  const initial = withSecondResident();
  const archived = transition(initial, 'archive', {
    operation_id: OP, resident_id: 'fern', reason: 'deceased'
  }, '2026-08-10T10:00:00Z');
  expect(() => transition(archived, 'reactivate', {
    operation_id: OP, resident_id: 'fern', primary: true
  }, NOW)).toThrow('Correction confirmation');
  const reactivated = transition(archived, 'reactivate', {
    operation_id: OP, resident_id: 'fern', primary: true, correction_confirmation: true
  }, NOW);
  expect(reactivated.primary_resident_id).toBe('fern');
  expect(reactivated.periods.filter(period => period.resident_id === 'gaia')).toHaveLength(2);
  expect(reactivated.periods.at(-1)).toMatchObject({ resident_id: 'fern', primary: true });
  expect(reactivated.periods.find(period => period.archive_reason === 'deceased')).toBeDefined();
  expect(validateOccupancyAuthority(reactivated).valid).toBe(true);
});

test('succession archives the outgoing primary and opens a deterministic incoming primary', () => {
  const input = {
    operation_id: OP,
    outgoing_resident_id: 'gaia',
    reason: 'rehomed',
    resident: { id: 'fern', name: 'Fern', species: 'Skink' }
  };
  const first = transition(authority(), 'succession', input, NOW);
  const second = transition(authority(), 'succession', input, NOW);
  expect(first).toEqual(second);
  expect(first.primary_resident_id).toBe('fern');
  expect(first.residents.find(resident => resident.id === 'gaia')).toMatchObject({ active: false, archive_reason: 'rehomed' });
  expect(first.periods.at(-1)).toMatchObject({ resident_id: 'fern', primary: true, recognition_namespace: expect.stringMatching(/^occ-/) });
  expect(validateOccupancyAuthority(first).valid).toBe(true);
});

test('explicit v1 migration preserves closed dates, reasonless history, and namespaces', () => {
  const v1 = {
    schema_version: 1,
    installation_timezone: 'America/Los_Angeles',
    residents: [{ id: 'gaia', active: false }],
    primary_resident_id: null,
    periods: [{ resident_id: 'gaia', start_date: '2026-03-07', end_date: '2026-03-09' }],
    provenance: { source: 'test' }
  };
  v1.context_epoch = contextEpoch(v1);
  const migrated = migrateOccupancyAuthorityV1ToV2({
    baseline: v1, installationTimezone: v1.installation_timezone, migrationInstant: NOW
  });
  expect(migrated).toMatchObject({ schema_version: 2, primary_resident_id: null });
  expect(migrated.periods[0]).toMatchObject({
    arrival_date: '2026-03-07', departure_date: '2026-03-08', end_at: '2026-03-09T07:00:00.000Z'
  });
  expect(migrated.periods[0].recognition_namespace).toMatch(/^compat-/);
  expect(validateOccupancyAuthority(migrated).valid).toBe(true);
});

test('validator rejects contradictory lifecycle projections, open departures, and unmarked primaries', () => {
  const value = authority();
  value.residents[0].arrival_date = '2026-02-01';
  value.context_epoch = contextEpoch(value);
  expect(validateOccupancyAuthority(value).valid).toBe(false);

  const openDeparture = authority();
  openDeparture.periods[0].departure_date = '2026-03-01';
  openDeparture.context_epoch = contextEpoch(openDeparture);
  expect(validateOccupancyAuthority(openDeparture).valid).toBe(false);

  const unmarked = authority();
  delete unmarked.periods[0].primary;
  unmarked.context_epoch = contextEpoch(unmarked);
  expect(validateOccupancyAuthority(unmarked).valid).toBe(false);
});

test('mixed valid and invalid v2 history fails closed without throwing', () => {
  const value = authority();
  value.periods.push({
    resident_id: 'gaia',
    start_at: 'invalid',
    end_at: '2026-02-01T00:00:00Z',
    arrival_date: null,
    departure_date: null,
    recognition_namespace: namespace('bad', 'gaia', 1)
  });
  value.context_epoch = contextEpoch(value);
  expect(() => validateOccupancyAuthority(value)).not.toThrow();
  expect(validateOccupancyAuthority(value).valid).toBe(false);
  expect(() => resolveResidentContextAt(value, NOW)).not.toThrow();
  expect(resolveResidentContextAt(value, NOW).outcome).toBe('unavailable');
});

test('malformed v2 resident entries fail closed without throwing', () => {
  const value = authority();
  value.residents = [null];
  value.primary_resident_id = null;
  value.periods = [];
  value.context_epoch = contextEpoch(value);
  expect(() => validateOccupancyAuthority(value)).not.toThrow();
  expect(validateOccupancyAuthority(value).valid).toBe(false);
  expect(() => resolveResidentContextAt(value, NOW)).not.toThrow();
  expect(resolveResidentContextAt(value, NOW).outcome).toBe('unavailable');
});

test('mixed malformed and valid-primary v2 roster fails closed without throwing', () => {
  const value = authority();
  value.residents = [null, value.residents[0]];
  value.context_epoch = contextEpoch(value);
  expect(() => validateOccupancyAuthority(value)).not.toThrow();
  expect(validateOccupancyAuthority(value).valid).toBe(false);
  expect(() => resolveResidentContextAt(value, NOW)).not.toThrow();
  expect(resolveResidentContextAt(value, NOW).outcome).toBe('unavailable');
});

test.each([
  ['Pacific/Apia', '2011-12-30'],
  ['Not/A-Timezone', '2026-01-01']
])('date-only boundary fails closed for %s on %s', (installationTimezone, startDate) => {
  const value = authority({ installation_timezone: installationTimezone });
  value.periods[0] = {
    resident_id: 'gaia',
    start_date: startDate,
    end_date: null,
    arrival_date: startDate,
    departure_date: null,
    recognition_namespace: namespace('invalid-date', 'gaia', 0),
    primary: true
  };
  value.context_epoch = contextEpoch(value);
  expect(() => validateOccupancyAuthority(value)).not.toThrow();
  expect(validateOccupancyAuthority(value).valid).toBe(false);
  expect(() => resolveResidentContextAt(value, NOW)).not.toThrow();
  expect(resolveResidentContextAt(value, NOW).outcome).toBe('unavailable');
});

test('exact timestamp boundaries fail closed when the installation timezone is invalid', () => {
  const value = authority({ installation_timezone: 'Not/A-Timezone' });
  value.periods[0] = {
    resident_id: 'gaia',
    start_at: '2026-01-01T00:00:00Z',
    end_at: null,
    arrival_date: '2026-01-01',
    departure_date: null,
    recognition_namespace: namespace('invalid-zone', 'gaia', 0),
    primary: true
  };
  value.context_epoch = contextEpoch(value);
  expect(() => validateOccupancyAuthority(value)).not.toThrow();
  expect(validateOccupancyAuthority(value).valid).toBe(false);
  expect(() => resolveResidentContextAt(value, NOW)).not.toThrow();
  expect(resolveResidentContextAt(value, NOW).outcome).toBe('unavailable');
});

test('v1 duplicate boundaries are rejected and active no-period authority migrates', () => {
  const duplicate = {
    schema_version: 1, installation_timezone: 'Etc/UTC',
    residents: [{ id: 'gaia', active: true }], primary_resident_id: 'gaia',
    periods: [{ resident_id: 'gaia', start_date: '2026-01-01', start_at: '2026-01-01T00:00:00Z', end_at: null, primary: true }],
    provenance: { source: 'test' }
  };
  duplicate.context_epoch = contextEpoch(duplicate);
  expect(validateOccupancyAuthority(duplicate).valid).toBe(false);

  const noPeriod = { ...duplicate, periods: [], primary_resident_id: null };
  noPeriod.context_epoch = contextEpoch(noPeriod);
  expect(validateOccupancyAuthority(noPeriod).valid).toBe(true);
  const migrated = migrateOccupancyAuthorityV1ToV2({ baseline: noPeriod, installationTimezone: 'Etc/UTC', migrationInstant: NOW });
  expect(migrated.periods).toHaveLength(1);
  expect(migrated.residents[0].active).toBe(true);
  expect(validateOccupancyAuthority(migrated).valid).toBe(true);
});

test('v1 migration fills only missing active periods and orders latest projections chronologically', () => {
  const v1 = {
    schema_version: 1,
    installation_timezone: 'Etc/UTC',
    residents: [{ id: 'gaia', active: true }, { id: 'fern', active: true }, { id: 'old', active: false }],
    primary_resident_id: 'gaia',
    periods: [
      { resident_id: 'old', start_at: '2025-06-01T00:00:00Z', end_at: '2025-07-01T00:00:00Z' },
      { resident_id: 'old', start_at: '2025-01-01T00:00:00Z', end_at: '2025-02-01T00:00:00Z' },
      { resident_id: 'gaia', start_at: '2026-01-01T00:00:00Z', end_at: null, primary: true }
    ],
    provenance: { source: 'test' }
  };
  v1.context_epoch = contextEpoch(v1);
  const migrated = migrateOccupancyAuthorityV1ToV2({ baseline: v1, installationTimezone: 'Etc/UTC', migrationInstant: NOW });
  expect(migrated.periods.filter(period => period.resident_id === 'gaia')).toHaveLength(1);
  expect(migrated.periods.filter(period => period.resident_id === 'fern')).toHaveLength(1);
  expect(migrated.residents.find(resident => resident.id === 'old').departure_date).toBeNull();
  expect(validateOccupancyAuthority(migrated).valid).toBe(true);
});

test('valid v1 primary without an explicit period flag migrates and transitions', () => {
  const v1 = {
    schema_version: 1,
    installation_timezone: 'Etc/UTC',
    residents: [{ id: 'gaia', active: true }],
    primary_resident_id: 'gaia',
    periods: [{ resident_id: 'gaia', start_at: '2026-01-01T00:00:00Z', end_at: null }],
    provenance: { source: 'test' }
  };
  v1.context_epoch = contextEpoch(v1);
  expect(validateOccupancyAuthority(v1).valid).toBe(true);
  const migrated = migrateOccupancyAuthorityV1ToV2({ baseline: v1, installationTimezone: 'Etc/UTC', migrationInstant: NOW });
  expect(migrated.periods[0].primary).toBe(true);
  expect(validateOccupancyAuthority(migrated).valid).toBe(true);
  const archived = transition(v1, 'archive', {
    operation_id: OP,
    resident_id: 'gaia',
    reason: 'rehomed'
  }, NOW);
  expect(archived).toMatchObject({ schema_version: 2, primary_resident_id: null });
});

test('frozen timestamp parsing rejects normalized hour 24', () => {
  const value = authority();
  value.periods[0].start_at = '2026-01-01T24:00:00Z';
  value.context_epoch = contextEpoch(value);
  expect(validateOccupancyAuthority(value).valid).toBe(false);
});

test('succession enforces the resulting five-active limit', () => {
  const value = authority();
  for (let i = 0; i < 5; i += 1) {
    const id = `resident-${i}`;
    value.residents.push({ id, name: id, species: 'Gecko', active: true });
    value.periods.push({ resident_id: id, start_at: '2026-01-02T00:00:00.000Z', end_at: null, arrival_date: null, departure_date: null, recognition_namespace: namespace('seed', id, 0) });
  }
  value.context_epoch = contextEpoch(value);
  expect(() => transition(value, 'succession', {
    operation_id: OP, outgoing_resident_id: 'gaia', reason: 'rehomed', resident: { id: 'new', name: 'New', species: 'Gecko' }
  }, NOW)).toThrow('Active resident limit');
});
