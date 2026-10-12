'use strict';

const path = require('path');
const crypto = require('crypto');
const authorityApi = require('../lib/occupancy-authority');
const lifecycle = require('../lib/resident-lifecycle');
const scores = require('../lib/resident-reference-score');
const classifier = require('../lib/legacy-baseline-classifier');
const { createBaselineResidentHelpers } = require('../lib/baseline-residents');

const NOW = '2026-08-10T12:00:00Z';
const OP = '123e4567-e89b-42d3-a456-426614174000';

function authority(overrides = {}) {
  const value = authorityApi.createOccupancyAuthority({
    installationTimezone: 'Etc/UTC',
    baseline: {
      residents: [{ id: 'gaia', name: 'Gaia', species: 'Gecko', active: true }],
      primary_resident_id: 'gaia',
      periods: [{ resident_id: 'gaia', start_at: '2026-01-01T00:00:00Z', end_at: null, primary: true }],
      provenance: { source: 'test' }, ...overrides
    }
  });
  value.context_epoch = authorityApi.contextEpoch(value);
  return value;
}

function helperSet() {
  return createBaselineResidentHelpers({
    path, residentIdPattern: /^[a-z0-9][a-z0-9-]{0,39}$/, residentPhotoSlots: new Set(['profile', 'head', 'body', 'side']),
    residentPhotoQuality: new Set(['excellent', 'usable']), maxActiveResidents: 2,
    cameraLocationValues: new Set(['unknown', 'outside_glass', 'inside_enclosure', 'room_view']),
    cameraLocationLabels: { unknown: 'Unknown', outside_glass: 'Outside', inside_enclosure: 'Inside', room_view: 'Room' },
    sanitizeEnvironmentTargets: value => value, emptyBaseline: () => ({ resident: { id: 'resident' }, residents: [] }),
    normalizeBaselineCareProfiles: value => ({ ...value, care_profiles: value.care_profiles || [{ id: 'x', source: 'missing' }] }), residentPhotoRelativePath: (id, slot) => `residents/${id}/${slot}.jpg`,
    safeResidentReferencePhotoPath: value => value.includes('unsafe') ? null : value,
    normalizeResidentReferenceScores: (raw = {}, photos = {}) => Object.fromEntries(Object.keys(photos).map(k => [k, raw[k] || { overall: 80 }]))
  });
}

test('baseline helpers cover invalid, boundary, and safe reference data', () => {
  const h = helperSet();
  ['unknown', 'inside', 'external glass', 'room rack', 'nonsense'].forEach(value => h.normalizeCameraLocation(value));
  h.cameraLocationLabel('nonsense'); h.normalizeBaselineEnclosure(null); h.normalizeBaselineEnclosure({ dimensions: 1, camera_location: 'inside' });
  h.slugifyResidentId('!!!', 'fallback'); h.normalizeResidentGender('invalid'); h.residentDietArray({}); h.residentDietArray('a\n b');
  h.normalizeResidentReferencePhotos({ head: 'residents/a/head.jpg', body: 'bad' }, 'a');
  h.normalizeCareOverrides(null); h.normalizeCareOverrides({ diet: [' a '], health_notes: ' x ' }); h.normalizeResidentLibraryText(3, 2);
  h.normalizeResidentPhotoQuality({ head: 'excellent' }, { head: true });
  expect(h.normalizeResident({ id: 'a', reference_photos: { head: 'residents/a/head.jpg' }, reference_photo_quality: { head: 'excellent' }, reference_photo_scores: { head: { overall: 90 } } }, 0, new Set(['a'])).id).toBe('a-2');
  h.normalizeResident({ care_profile_id: 'bad!' }); h.normalizeResident({ care_profile_id: '' });
  h.normalizeCareProfileSource('bad'); h.normalizeCareProfile({ source: 'imported', notes: [' x ', ''] }, 0, new Set()); h.careProfileForSpecies('x', [{ species: 'X' }]); h.careProfileForSpecies('', []);
  expect(() => h.normalizeResidentRoster({ residents: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] }, { enforceActiveLimit: true })).toThrow();
  h.normalizeResidentRoster({ residents: [null], resident: null }); h.normalizeBaselineResidents(); h.buildSeedBaseline({ diet: 'a\nb', careSheet: ' sheet ' });
  const refs = h.residentReferencePhotosForPrompt({ notesDir: '/notes' }, { residents: [{ id: 'a', active: true, reference_photos: { head: 'residents/a/head.jpg', body: 'residents/a/body.jpg' }, reference_photo_scores: { head: { recognition_namespace: 'n' } } }] }, 'other');
  expect(refs).toEqual([]);
  h.residentReferencePhotosForPrompt({ notesDir: '/notes' }, { resident: { id: 'a', active: true, reference_photos: { head: 'residents/a/unsafe.jpg' } } });
  h.renderUntrustedBaselineMarkdown('<untrusted_baseline>x</untrusted_baseline>'); h.normalizeResidentSightingBbox({ x: 0, y: 0, w: 0, h: 1 });
  h.normalizeResidentSightings([{ resident_id: 'a', confidence: 'HIGH', sighted: 'yes' }], [{ id: 'a', active: true }], new Set(['a']));
  expect(h.normalizeResidentPhotoPath('residents/a/profile.jpg', 'a')).toBe('residents/a/profile.jpg');
  expect(h.normalizeResidentPhotoPath('bad', 'a')).toBe('');
  h.normalizeCareProfile({ species: 'x' }, 0, new Set(['x']));
  h.buildSeedBaseline({ diet: [' a ', ''], generalInstructions: ' instructions ' });
  expect(h.residentReferencePhotosForPrompt({ notesDir: '/notes' }, { resident: { id: 'a', name: 'A', reference_photos: { head: 'residents/a/head.jpg' } } })).toHaveLength(1);
});

test('authority validation and attribution fail closed at every public boundary', () => {
  const valid = authority();
  expect(authorityApi.validateOccupancyAuthority(valid).valid).toBe(true);
  [null, [], {}, { ...valid, installation_timezone: 'bad' }, { ...valid, context_epoch: 'bad' }, { ...valid, periods: 'bad' }]
    .forEach(value => expect(authorityApi.validateOccupancyAuthority(value).valid).toBe(false));
  authorityApi.localDateBoundary(new Date(NOW), 'Etc/UTC'); authorityApi.localDateBoundary('bad', 'Etc/UTC');
  authorityApi.advanceCivilDate('2026-01-01', 1, 'Etc/UTC'); authorityApi.advanceCivilDate('bad', 1, 'Etc/UTC');
  authorityApi.timestampMs(new Date(NOW)); authorityApi.timestampMs('bad'); authorityApi.periodBoundaryMs({}, 'start', 'Etc/UTC');
  expect(authorityApi.resolveResidentContextAt(valid, 'bad').outcome).toBe('unavailable');
  expect(authorityApi.resolveResidentContextAt(valid, '2026-02-01T00:00:00Z').outcome).toBe('active');
  expect(authorityApi.compatibilityResidentAttribution(valid, { resident_sighted: true, image_time: NOW })).toEqual(expect.any(Object));
  expect(authorityApi.compatibilityResidentAttribution(valid, { resident_sighted: true, image_time: 'bad' })).toBeNull();
  const malformed = { ...valid, periods: [{ resident_id: 'gaia', start_at: 'bad', end_at: null }] };
  malformed.context_epoch = authorityApi.contextEpoch(malformed);
  expect(authorityApi.resolveResidentContextAt(malformed, NOW).outcome).toBe('unavailable');
});

test('migration and classifier cover legacy, v1, v2, and malformed forms', () => {
  const legacy = { resident: { id: 'gaia', active: true } };
  expect(classifier.isLegacyBaseline(legacy)).toBe(true);
  [null, [], { residents: [{ id: 'x' }, { id: 'x' }] }, { residents: [{ id: '' }] }, { schema_version: 3 }].forEach(value => expect(classifier.isLegacyBaseline(value)).toBe(false));
  expect(classifier.classifyBaseline(authority()).kind).toBe('schema_v2');
  expect(classifier.classifyBaseline({ schema_version: 3 }).kind).toBe('unsupported');
  expect(classifier.classifyBaseline({ residents: [{ id: 'x' }], resident: { id: 'y' } }).kind).toBe('malformed');
  expect(classifier.canonicalizeBaseline(legacy, { installationTimezone: 'Etc/UTC', migrationInstant: NOW }).schema_version).toBe(2);
  expect(classifier.isLegacyBaseline({ residents: [{ id: 'x', active: false }], resident: { id: 'x', active: true }, primary_resident_id: 'x' })).toBe(true);
  expect(classifier.isLegacyBaseline({ residents: [{ id: 'x', name: 'x' }], resident: { id: 'x', name: 'y' } })).toBe(false);
  expect(() => classifier.canonicalizeBaseline({ schema_version: 3 })).toThrow(/unsupported/);
  const v1 = { schema_version: 1, installation_timezone: 'Etc/UTC', residents: [{ id: 'gaia', active: false }], primary_resident_id: null, periods: [{ resident_id: 'gaia', start_date: '2026-01-01', end_date: '2026-02-01' }], provenance: { source: 'test' } };
  v1.context_epoch = authorityApi.contextEpoch(v1);
  expect(authorityApi.migrateOccupancyAuthorityV1ToV2({ baseline: v1, installationTimezone: 'Etc/UTC', migrationInstant: NOW })).toBeDefined();
});

test('lifecycle covers create, succession, archive, reactivation, and invalid operations', () => {
  expect(lifecycle.validProfile({ id: 'bad!', name: 'x', species: 'y' })).toBe(false);
  let value = authority();
  value = lifecycle.transition(value, 'create', { operation_id: OP, resident: { id: 'fern', name: 'Fern', species: 'Skink' } }, NOW);
  expect(() => lifecycle.transition(value, 'unknown', { operation_id: OP, resident_id: 'fern' }, NOW)).toThrow();
  value = lifecycle.transition(value, 'archive', { operation_id: OP, resident_id: 'fern', reason: 'other' }, '2026-08-10T12:00:01Z');
  value = lifecycle.transition(value, 'reactivate', { operation_id: OP, resident_id: 'fern', correction_confirmation: true }, '2026-08-10T12:00:02Z');
  expect(value.residents.find(r => r.id === 'fern').active).toBe(true);
  const succession = lifecycle.transition(authority(), 'succession', { operation_id: OP, outgoing_resident_id: 'gaia', reason: 'rehomed', resident: { id: 'fern', name: 'Fern', species: 'Skink' } }, NOW);
  expect(succession.primary_resident_id).toBe('fern');
  expect(() => lifecycle.transition(authority(), 'archive', { operation_id: OP, resident_id: 'missing', reason: 'other' }, NOW)).toThrow();
  expect(lifecycle.validProfile({ id: 'a', name: 'A', species: 'S', reference_photos: { head: 'bad' } })).toBe(false);
  expect(lifecycle.validProfile({ id: 'a', name: 'A', species: 'S', reference_photos: { nope: 'x' } })).toBe(false);
  expect(lifecycle.validProfile({ id: 'a', name: 'A', species: 'S', photo: 2 })).toBe(false);
  expect(lifecycle.validProfile({ id: 'a', name: 'A', species: 'S', care_profile_id: 2 })).toBe(false);
  expect(lifecycle.validProfile({ id: 'a', name: 'A', species: 'S', care_profile_id: 'missing' }, authority())).toBe(false);
  expect(() => lifecycle.transition(authority(), 'create', { operation_id: OP, resident: { id: 'fern', name: 'Fern', species: 'S' }, arrival_date: 'bad' }, NOW)).toThrow();
  let primary = lifecycle.transition(authority(), 'create', { operation_id: OP, primary: true, resident: { id: 'fern', name: 'Fern', species: 'S' } }, NOW);
  primary = lifecycle.transition(primary, 'create', { operation_id: OP, primary: true, resident: { id: 'moss', name: 'Moss', species: 'S' } }, '2026-08-10T12:00:01Z');
  expect(primary.primary_resident_id).toBe('moss');
});

test('reference scores normalize status, namespaces, provenance, and photos', () => {
  expect(scores.statusForScore(100)).toBe('green'); expect(scores.statusForScore(50)).toBe('yellow'); expect(scores.statusForScore('bad')).toBe('red');
  const score = scores.normalizeResidentReferenceScore({ animal_visibility: 101, slot_fit: -1, recognition_helpfulness: 50, recognition_namespace: ' ns ', suggestions: [' a ', '', 'b'] }, { scoredAt: NOW });
  expect(score).toMatchObject({ overall: 50, recognition_namespace: 'ns', suggestions: ['a', 'b'] });
  expect(scores.normalizeResidentReferenceScore(null)).toBeNull();
  expect(scores.normalizeResidentReferenceScores({ head: score, body: null }, { head: true })).toHaveProperty('head');
  expect(scores.normalizeResidentReferenceScore({ reference_photo_score: { score: 75, status: 'green', rationale: 'ok', recognition_namespace: ' ns ', oracle_provider: { id: 'gemini', model: 'm', task: 'vision', generated_at: NOW }, generation_source: 'llm' } }, { scoredAt: NOW })).toMatchObject({ overall: 75, status: 'green', recognition_namespace: 'ns', oracle_provider: expect.any(Object) });
  expect(scores.normalizeResidentReferenceScore({ animal_visibility: 1, slot_fit: 2, recognition_helpfulness: 3, suggestions: ['a', 'b', 'c', 'd', 'e'], notes: '\u0000note' }, { source: 'keeper' }).suggestions).toHaveLength(4);
  crypto.createHash('sha256');
});

test('legacy classifier covers every topology and canonicalization outcome', () => {
  expect(classifier.isLegacyBaseline({})).toBe(false);
  expect(classifier.isLegacyBaseline({ residents: [], primary_resident_id: 3 })).toBe(false);
  expect(classifier.isLegacyBaseline({ residents: [{ id: 'a' }], primary_resident_id: 'missing' })).toBe(false);
  expect(classifier.isLegacyBaseline({ residents: [{ id: 'a' }] })).toBe(true);
  expect(classifier.isLegacyBaseline({ residents: [], resident: { id: 'a' } })).toBe(false);
  expect(classifier.isLegacyBaseline({ residents: [{ id: 'a', active: false }], resident: { id: 'a', active: true } })).toBe(true);
  expect(classifier.isLegacyBaseline({ residents: [{ id: 'a', name: 'A' }], resident: { id: 'a', name: 'B' } })).toBe(false);
  expect(() => classifier.canonicalizeBaseline({ residents: 'bad' }, {})).toThrow(expect.objectContaining({ code: 'BASELINE_MALFORMED' }));
  expect(() => classifier.canonicalizeBaseline({ schema_version: 9 }, {})).toThrow(expect.objectContaining({ code: 'BASELINE_UNSUPPORTED' }));
  const current = authority();
  expect(classifier.canonicalizeBaseline(current, {})).toBe(current);
});

test('authority migration rejects each malformed v1 category and preserves versioned inputs', () => {
  expect(() => authorityApi.migrateOccupancyAuthorityV1ToV2({ baseline: {}, installationTimezone: 'Etc/UTC', migrationInstant: NOW })).toThrow('invalid occupancy authority');
  expect(() => authorityApi.migrateOccupancyAuthorityV1ToV2({ baseline: { schema_version: 1, residents: 'bad' }, installationTimezone: 'Etc/UTC', migrationInstant: NOW })).toThrow('invalid resident roster');
  expect(() => authorityApi.migrateOccupancyAuthorityV1ToV2({ baseline: { schema_version: 1, residents: [{ id: 'a' }, { id: 'a' }], periods: [] }, installationTimezone: 'Etc/UTC', migrationInstant: NOW })).toThrow('invalid migrated occupancy authority');
  expect(() => authorityApi.migrateOccupancyAuthorityV1ToV2({ baseline: { schema_version: 1, installation_timezone: 'Etc/UTC', residents: [{ id: 'a', active: true }], periods: [], primary_resident_id: 'missing', provenance: {} }, installationTimezone: 'Etc/UTC', migrationInstant: NOW })).toThrow('invalid occupancy authority');
  const v2 = authority();
  expect(authorityApi.migrateLegacyOccupancy({ baseline: v2 })).toBe(v2);
  const invalidV2 = { ...v2, context_epoch: 'bad' };
  expect(() => authorityApi.migrateLegacyOccupancy({ baseline: invalidV2 })).toThrow('invalid occupancy authority');
  const invalidV1 = { ...v1AuthorityForCoverage(), context_epoch: 'bad' };
  expect(() => authorityApi.migrateLegacyOccupancy({ baseline: invalidV1 })).toThrow('invalid occupancy authority');
});

function v1AuthorityForCoverage() {
  const value = { schema_version: 1, installation_timezone: 'Etc/UTC', residents: [{ id: 'a', active: true }], primary_resident_id: 'a', periods: [{ resident_id: 'a', start_at: '2026-01-01T00:00:00Z', end_at: null }], provenance: { source: 'test' } };
  value.context_epoch = authorityApi.contextEpoch(value);
  return value;
}

test('authority date and attribution helpers cover exceptional and explicit-identity paths', () => {
  const original = Intl.DateTimeFormat;
  let calls = 0;
  Intl.DateTimeFormat = function BrokenFormatter(...args) { calls += 1; if (calls === 1) return new original(...args); return { formatToParts() { throw new Error('formatter failed'); } }; };
  try { expect(authorityApi.localDateBoundary(new Date(NOW), 'Etc/UTC')).toBeNaN(); } finally { Intl.DateTimeFormat = original; }
  expect(authorityApi.advanceCivilDate(null, 1, 'Etc/UTC')).toBeNaN();
  const valid = authority();
  expect(authorityApi.compatibilityResidentAttribution(valid, { resident_sighted: false, image_time: NOW })).toBeNull();
  expect(authorityApi.compatibilityResidentAttribution(valid, { resident_sighted: true, resident_sightings: [{ resident_id: 'gaia' }], image_time: NOW })).toBeNull();
  expect(authorityApi.compatibilityResidentAttribution({ ...valid, context_epoch: 'bad' }, { resident_sighted: true, image_time: NOW })).toBeNull();
  expect(typeof authorityApi.periodBoundaryMs({ start_at: 'bad' }, 'start', 'Etc/UTC')).toBe('symbol');
});

test('authority validation covers lifecycle projections and migrated period metadata', () => {
  const base = authority();
  for (const mutate of [
    value => { value.residents[0].arrival_date = '2020-01-01'; },
    value => { value.residents[0].departure_date = '2020-01-01'; },
    value => { value.residents[0].archive_reason = 'other'; },
    value => { value.periods[0].start_date = '2020-01-01'; },
    value => { value.periods[0].end_date = '2026-01-01'; },
    value => { value.periods[0].archive_reason = null; }
  ]) { const value = structuredClone(base); mutate(value); value.context_epoch = authorityApi.contextEpoch(value); expect(authorityApi.validateOccupancyAuthority(value).valid).toBe(false); }
  const v1 = v1AuthorityForCoverage();
  v1.periods[0].end_date = null;
  v1.periods[0].primary = true;
  delete v1.periods[0].end_at;
  v1.context_epoch = authorityApi.contextEpoch(v1);
  expect(authorityApi.migrateOccupancyAuthorityV1ToV2({ baseline: v1, installationTimezone: 'Etc/UTC', migrationInstant: NOW }).periods[0].departure_date).toBeNull();
});

test('lifecycle validates profile details and every conflict boundary', () => {
  const base = authority();
  for (const resident of [
    null,
    { id: 'a', name: '', species: 'x' },
    { id: 'a', name: 'A', species: 'X', reference_photos: [] },
    { id: 'a', name: 'A', species: 'X', photo: 3 },
    { id: 'a', name: 'A', species: 'X', reference_photos: { head: 3 } },
    { id: 'a', name: 'A', species: 'X', reference_photos: { other: 'x' } },
    { id: 'a', name: 'A', species: 'X', photo: 'residents/b/profile.jpg' },
    { id: 'a', name: 'A', species: 'X', care_profile_id: 3 }
  ]) expect(lifecycle.validProfile(resident, base)).toBe(false);
  expect(lifecycle.validProfile({ id: 'a', name: 'A', species: 'X', care_profile_id: 'missing' }, base)).toBe(false);
  expect(() => lifecycle.transition(base, 'archive', { operation_id: 'bad' }, NOW)).toThrow(expect.objectContaining({ code: 'LIFECYCLE_INVALID_REQUEST' }));
  expect(() => lifecycle.transition(base, 'archive', { operation_id: OP, resident_id: 'gaia', reason: 'other' }, 'bad')).toThrow(expect.objectContaining({ code: 'LIFECYCLE_INVALID_DATE' }));
  expect(() => lifecycle.transition(base, 'create', { operation_id: OP, resident: { id: 'gaia', name: 'G', species: 'X' } }, NOW)).toThrow(expect.objectContaining({ code: 'LIFECYCLE_INVALID_PROFILE' }));
  expect(() => lifecycle.transition(base, 'succession', { operation_id: OP, outgoing_resident_id: 'missing', reason: 'other', resident: { id: 'a', name: 'A', species: 'X' } }, NOW)).toThrow(expect.objectContaining({ code: 'LIFECYCLE_INVALID_SUCCESSION' }));
  expect(() => lifecycle.transition(base, 'succession', { operation_id: OP, outgoing_resident_id: 'gaia', reason: 'bad', resident: { id: 'a', name: 'A', species: 'X' } }, NOW)).toThrow(expect.objectContaining({ code: 'LIFECYCLE_INVALID_REASON' }));
});

test('lifecycle covers missing periods, archived conflicts, limits, and date ordering', () => {
  const emptyArchived = authorityApi.createOccupancyAuthority({ installationTimezone: 'Etc/UTC', baseline: { residents: [{ id: 'a', name: 'A', species: 'X', active: false }], primary_resident_id: null, periods: [] } });
  expect(lifecycle.transition(emptyArchived, 'reactivate', { operation_id: OP, resident_id: 'a' }, NOW).primary_resident_id).toBe('a');
  const active = authority();
  expect(() => lifecycle.transition(active, 'archive', { operation_id: OP, resident_id: 'gaia', reason: 'other', departure_date: '2025-01-01' }, NOW)).toThrow(expect.objectContaining({ code: 'LIFECYCLE_INVALID_DATE' }));
  expect(() => lifecycle.transition(active, 'reactivate', { operation_id: OP, resident_id: 'gaia' }, NOW)).toThrow(expect.objectContaining({ code: 'LIFECYCLE_CONFLICT' }));
  const noOpen = structuredClone(active); noOpen.periods[0].end_at = '2026-01-02T00:00:00Z'; noOpen.residents[0].active = false; noOpen.primary_resident_id = null; delete noOpen.periods[0].primary; noOpen.context_epoch = authorityApi.contextEpoch(noOpen);
  expect(() => lifecycle.transition(noOpen, 'archive', { operation_id: OP, resident_id: 'gaia', reason: 'other' }, NOW)).toThrow(expect.objectContaining({ code: 'LIFECYCLE_CONFLICT' }));
  const badAuthority = { ...active, context_epoch: 'bad' };
  expect(() => lifecycle.transition(badAuthority, 'archive', { operation_id: OP, resident_id: 'gaia', reason: 'other' }, NOW)).toThrow(expect.objectContaining({ code: 'LIFECYCLE_AUTHORITY_UNAVAILABLE' }));
});

test('reference score normalization covers option namespace and invalid maps', () => {
  expect(scores.normalizeResidentReferenceScore({ animal_visibility: 1, slot_fit: 2, recognition_helpfulness: 3 }, { recognitionNamespace: ' current ' })).toHaveProperty('recognition_namespace', 'current');
  expect(scores.normalizeResidentReferenceScores(null, null)).toEqual({});
  expect(scores.normalizeResidentReferenceScores({ head: { overall: 50 } }, { head: false })).toEqual({});
  expect(scores.normalizeResidentReferenceScores({ head: null }, { head: true })).toEqual({});
  expect(scores.normalizeResidentReferenceScore({ source: ' '.repeat(50), animal_visibility: 1, slot_fit: 2, recognition_helpfulness: 3 }).source).toBe('llm');
  expect(scores.normalizeResidentReferenceScores(undefined, undefined)).toEqual({});
});

test('final branch closure covers migration alternatives and transition defaults', () => {
  const v1 = v1AuthorityForCoverage();
  v1.residents.push({ id: 'b', active: true });
  v1.context_epoch = authorityApi.contextEpoch(v1);
  const migrated = authorityApi.migrateOccupancyAuthorityV1ToV2({ baseline: v1, installationTimezone: 'Etc/UTC', migrationInstant: NOW });
  expect(migrated.periods.find(period => period.resident_id === 'b').primary).toBe(false);

  const nullStart = v1AuthorityForCoverage();
  nullStart.periods[0].start_at = null;
  nullStart.context_epoch = authorityApi.contextEpoch(nullStart);
  expect(authorityApi.migrateOccupancyAuthorityV1ToV2({ baseline: nullStart, installationTimezone: 'Etc/UTC', migrationInstant: NOW }).periods[0].start_at).toBeNull();

  expect(authorityApi.migrateLegacyOccupancy({ baseline: { residents: [{ id: 'a', active: true }] }, installationTimezone: 'Etc/UTC', migrationInstant: NOW }).primary_resident_id).toBe('a');
  expect(authorityApi.migrateLegacyOccupancy({ baseline: { residents: [{ id: 'a', active: false }] }, installationTimezone: 'Etc/UTC', migrationInstant: NOW }).primary_resident_id).toBeNull();
  expect(() => lifecycle.transition(authority(), 'archive')).toThrow(expect.objectContaining({ code: 'LIFECYCLE_INVALID_REQUEST' }));
  expect(lifecycle.transition(authority(), 'archive', { operation_id: OP, resident_id: 'gaia', reason: 'other' }).primary_resident_id).toBeNull();
  const withoutPrimary = { residents: [{ id: 'a', active: true }, { id: 'b', active: false }], periods: [] };
  expect(authorityApi.migrateLegacyOccupancy({ baseline: withoutPrimary, installationTimezone: 'Etc/UTC', migrationInstant: NOW }).primary_resident_id).toBe('a');
  const explicitPeriods = { residents: [{ id: 'a', active: true }], primary_resident_id: 'a', periods: [{ resident_id: 'a', start_at: '2026-01-01T00:00:00Z', end_at: null, primary: true }] };
  expect(authorityApi.migrateLegacyOccupancy({ baseline: explicitPeriods, installationTimezone: 'Etc/UTC', migrationInstant: NOW }).periods).toHaveLength(1);
});

test('authority covers malformed boundaries, overlap, attribution, and migration guards', () => {
  const valid = authority();
  expect(authorityApi.localDateBoundary(new Date('2026-01-01T00:00:00Z'), 'bad')).toBeNaN();
  expect(authorityApi.resolveResidentContextAt(valid, NOW).outcome).toBe('active');
  const overlapping = authority({ residents: [{ id: 'a', active: true }, { id: 'b', active: true }], primary_resident_id: 'a', periods: [
    { resident_id: 'a', start_at: '2026-01-01T00:00:00Z', end_at: '2026-12-01T00:00:00Z', primary: true, recognition_namespace: 'namespace-a' },
    { resident_id: 'b', start_at: '2026-06-01T00:00:00Z', end_at: null, primary: false, recognition_namespace: 'namespace-b' }
  ] });
  expect(authorityApi.validateOccupancyAuthority(overlapping).valid).toBe(false);
  expect(authorityApi.compatibilityResidentAttribution(valid, { resident_confirmed: true, timestamp: NOW })).toEqual(expect.any(Object));
  expect(authorityApi.compatibilityResidentAttribution(valid, { resident_sighted: true, resident_sightings: [{ resident_id: 'gaia' }], image_time: NOW })).toBeNull();
  expect(() => authorityApi.createOccupancyAuthority({ baseline: { residents: [{ id: 'a', active: 'yes' }] }, installationTimezone: 'Etc/UTC' })).toThrow();
  expect(() => authorityApi.migrateOccupancyAuthorityV1ToV2({ baseline: { schema_version: 2 }, installationTimezone: 'Etc/UTC', migrationInstant: NOW })).toThrow();
  expect(() => authorityApi.migrateLegacyOccupancy({ baseline: { schema_version: 2 }, migrationInstant: NOW, installationTimezone: 'Etc/UTC' })).toThrow();
});

test('remaining normalization and defensive paths', () => {
  const h = helperSet();
  for (const value of [undefined, '', 'A B', 'é', 'resident-1']) h.slugifyResidentId(value);
  for (const value of [null, 'inside-enclosure', 'external', 'rack', 'ambient', '']) h.normalizeCameraLocation(value);
  h.normalizeBaselineEnclosure({ dimensions: ' x ', door: ' d ', camera: ' c ', camera_location: 'room' });
  h.normalizeResidentReferencePhotos(null, 'a');
  h.normalizeResidentPhotoQuality(null, null);
  h.normalizeResident({ id: 'a', photo: 'residents/a/profile.jpg', reference_photos: { profile: 'residents/a/profile.jpg' }, care_profile_id: 'a' }, 0, new Set());
  h.normalizeCareProfile({ id: 'x', species: 'S', common_name: 'C', care_sheet: ' sheet ', source: 'keeper', notes: [' a ', ''] }, 0, new Set());
  h.careProfileForSpecies('s', [{ species: 'S' }]);
  h.normalizeResidentRoster({ residents: [{ id: 'a', active: false }] }, { enforceActiveLimit: true });
  h.buildSeedBaseline({ residentName: ' N ', species: ' S ', gender: 'male', origin: ' o ', dob: ' d ', gender_confirmed: true, dob_confirmed: true, diet: ['x'], careSheet: 'c', generalInstructions: 'g' });
  h.residentReferencePhotosForPrompt({ notesDir: '/notes' }, { residents: [{ id: 'a', active: true, photo: 'residents/a/profile.jpg', reference_photos: { head: 'residents/a/head.jpg' }, identity_notes: 'i', false_positive_notes: 'f', name: 'A', species: 'S' }] });
  h.renderUntrustedBaselineMarkdown('');
  h.normalizeResidentSightingBbox(null); h.normalizeResidentSightingBbox({ x: 'bad', y: 0, w: 1, h: 1 }); h.normalizeResidentSightingBbox({ x: 2, y: -.2, w: 1, h: 1 });
  h.normalizeResidentSightings(null, null, new Set());
  h.normalizeResidentSightings([{ resident_id: 'x' }, null, { resident_id: 'a', confidence: 'bad', bbox: { x: 0, y: 0, w: 1, h: 1 } }], [{ id: 'a', active: true }], new Set(['a']));

  for (const value of [null, {}, { id: 'a', active: true }, { id: 'a', active: false }, { id: 'a', active: 'x' }]) classifier.isLegacyBaseline({ resident: value });
  classifier.classifyBaseline({ schema_version: 2 });
  try { classifier.canonicalizeBaseline({ residents: [] }, {}); } catch (_) {}
  for (const value of [null, {}, new Date('bad'), 1, '2026-01-01T00:00:00Z']) authorityApi.timestampMs(value);
  authorityApi.periodBoundaryMs({ start_at: 'bad' }, 'start', 'Etc/UTC');
  authorityApi.periodBoundaryMs({ start_date: null }, 'start', 'Etc/UTC');
  try { authorityApi.migrateOccupancyAuthorityV1ToV2({ baseline: { schema_version: 1, installation_timezone: 'Etc/UTC', residents: [{ id: 'a', active: 'x' }], periods: [] }, migrationInstant: NOW }); } catch (_) {}
  try { authorityApi.migrateLegacyOccupancy({ baseline: { resident: { id: 'a', active: true } }, installationTimezone: 'Etc/UTC', migrationInstant: NOW }); } catch (_) {}

  lifecycle.validProfile({ id: 'a', name: 'A', species: 'S', reference_photos: null });
  lifecycle.validProfile({ id: 'a', name: 'A', species: 'S', photo: 'residents/b/profile.jpg' });
  lifecycle.namespace('op', 'a', 1);
  const archived = lifecycle.transition(authority(), 'create', { operation_id: OP, resident: { id: 'fern', name: 'F', species: 'S' } }, NOW);
  lifecycle.transition(archived, 'archive', { operation_id: OP, resident_id: 'fern', reason: 'deceased' }, '2026-08-10T12:00:01Z');
});

test('authority and lifecycle close invalid and boundary-only residuals', () => {
  const valid = authority();
  const original = Intl.DateTimeFormat;
  Intl.DateTimeFormat = function CoverageFormatter(...args) {
    if (args[1]?.timeZone) return { formatToParts() { throw new Error('boundary failure'); }, format() { return 'ok'; } };
    return new original(...args);
  };
  try { expect(authorityApi.localDateBoundary(new Date(NOW), 'Etc/UTC')).toBeNaN(); } finally { Intl.DateTimeFormat = original; }

  expect(authorityApi.resolveResidentContextAt(valid, '2025-12-01T00:00:00Z').outcome).toBe('not_applicable');
  const badV1 = { ...v1AuthorityForCoverage(), residents: [{ id: 'a' }], context_epoch: 'bad' };
  expect(() => authorityApi.migrateOccupancyAuthorityV1ToV2({ baseline: badV1, installationTimezone: 'Etc/UTC', migrationInstant: NOW })).toThrow('invalid resident roster');
  expect(() => lifecycle.transition(authority(), 'create', { operation_id: OP, resident: { id: 'fern', name: 'F', species: 'S' }, arrival_date: 'bad' }, NOW)).toThrow('Arrival date');

  const archived = lifecycle.transition(authority(), 'archive', { operation_id: OP, resident_id: 'gaia', reason: 'other' }, NOW);
  expect(() => lifecycle.transition(archived, 'archive', { operation_id: OP, resident_id: 'gaia', reason: 'other' }, NOW)).toThrow('already archived');
  expect(() => lifecycle.transition(archived, 'reactivate', { operation_id: OP, resident_id: 'gaia', arrival_date: '2026-01-01' }, NOW)).toThrow('Arrival precedes');
  expect(() => lifecycle.transition(authority(), 'succession', { operation_id: OP, outgoing_resident_id: 'gaia', reason: 'rehomed', departure_date: '2026-08-11', resident: { id: 'fern', name: 'F', species: 'S' } }, NOW)).toThrow('Succession order');

  const closedV1 = { schema_version: 1, installation_timezone: 'Etc/UTC',
    residents: [{ id: 'a', active: false }, { id: 'b', active: true }], primary_resident_id: 'b',
    periods: [{ resident_id: 'a', start_date: '2026-01-01', end_date: '2026-02-01' }, { resident_id: 'b', start_date: '2026-02-01', end_date: null, primary: true }], provenance: { source: 'test' } };
  closedV1.context_epoch = authorityApi.contextEpoch(closedV1);
  expect(authorityApi.migrateOccupancyAuthorityV1ToV2({ baseline: closedV1, installationTimezone: 'Etc/UTC', migrationInstant: NOW })).toBeDefined();
  const noPeriods = authorityApi.createOccupancyAuthority({ installationTimezone: 'Etc/UTC', baseline: { residents: [{ id: 'a', name: 'A', species: 'S', active: false }], primary_resident_id: null, periods: [] } });
  expect(lifecycle.transition(noPeriods, 'reactivate', { operation_id: OP, resident_id: 'a' }, NOW).primary_resident_id).toBe('a');
  const v1WithMissingOpen = { schema_version: 1, installation_timezone: 'Etc/UTC', residents: [{ id: 'a', active: true }], primary_resident_id: null, periods: [], provenance: { source: 'test' } };
  v1WithMissingOpen.context_epoch = authorityApi.contextEpoch(v1WithMissingOpen);
  const migratedOpen = authorityApi.migrateOccupancyAuthorityV1ToV2({ baseline: v1WithMissingOpen, installationTimezone: 'Etc/UTC', migrationInstant: NOW });
  expect(migratedOpen.periods[0]).toMatchObject({ start_at: '2026-08-10T12:00:00.000Z', end_at: null });
  expect(authorityApi.timestampMs('2026-01-01T00:00:00+99:99')).toBeNull();
  expect(authorityApi.compatibilityResidentAttribution(valid, { resident_confirmed: true, image_time: '2025-01-01T00:00:00Z' })).toBeNull();
  const oldPeriods = { ...v1AuthorityForCoverage(), residents: [{ id: 'a', active: false }], primary_resident_id: null, periods: [
    { resident_id: 'a', start_date: '2025-01-01', end_date: '2025-02-01' },
    { resident_id: 'a', start_date: '2025-03-01', end_date: '2025-04-01' }
  ] };
  oldPeriods.context_epoch = authorityApi.contextEpoch(oldPeriods);
  expect(authorityApi.migrateOccupancyAuthorityV1ToV2({ baseline: oldPeriods, installationTimezone: 'Etc/UTC', migrationInstant: NOW })).toBeDefined();
});

test('ora-34 closure paths use realistic migration and lifecycle inputs', () => {
  expect(() => authorityApi.migrateOccupancyAuthorityV1ToV2({ baseline: null, installationTimezone: 'Etc/UTC', migrationInstant: NOW })).toThrow('invalid occupancy authority');
  expect(() => authorityApi.migrateOccupancyAuthorityV1ToV2({ baseline: { schema_version: 1 }, installationTimezone: 'Etc/UTC', migrationInstant: NOW })).toThrow('invalid resident roster');
  expect(() => authorityApi.migrateOccupancyAuthorityV1ToV2({ baseline: { schema_version: 1, installation_timezone: 'Etc/UTC', residents: [], periods: [], provenance: {} }, installationTimezone: 'Etc/UTC' })).toThrow('invalid migration input');
  expect(() => authorityApi.migrateLegacyOccupancy({ baseline: { residents: [{ id: 'a', active: true }] }, installationTimezone: 'Etc/UTC' })).toThrow('invalid migration input');
  expect(lifecycle.validProfile({ id: 'a', name: 'A', species: 'S', photo: 'residents/a/profile.jpg' })).toBe(true);
  expect(lifecycle.transition(authority(), 'create', { operation_id: OP, resident: { id: 'fern', name: 'Fern', species: 'S' } }).residents).toHaveLength(2);

  let archived = authorityApi.createOccupancyAuthority({ installationTimezone: 'Etc/UTC', baseline: {
    residents: [{ id: 'a', name: 'A', species: 'S', active: false }], primary_resident_id: null,
    periods: [
      { resident_id: 'a', start_at: '2025-01-01T00:00:00Z', end_at: '2025-02-01T00:00:00Z', departure_date: '2025-01-31', archive_reason: 'other' },
      { resident_id: 'a', start_at: '2025-03-01T00:00:00Z', end_at: '2025-04-01T00:00:00Z', departure_date: '2025-03-31', archive_reason: 'other' }
    ]
  }});
  for (let i = 0; i < lifecycle.MAX_ACTIVE; i += 1) archived = lifecycle.transition(archived, 'create', { operation_id: OP, resident: { id: `b${i}`, name: `B${i}`, species: 'S' } }, `${2026}-08-10T12:00:00Z`);
  expect(() => lifecycle.transition(archived, 'reactivate', { operation_id: OP, resident_id: 'a', correction_confirmation: true }, NOW)).toThrow(expect.objectContaining({ code: 'LIFECYCLE_ACTIVE_LIMIT' }));
});
