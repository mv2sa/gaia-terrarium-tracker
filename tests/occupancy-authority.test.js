'use strict';

const {
  resolveResidentContextAt, compatibilityResidentAttribution, validateOccupancyAuthority, createOccupancyAuthority,
  migrateLegacyOccupancy, contextEpoch, localDateBoundary
} = require('../lib/occupancy-authority');
const { createEpochCas, createAtomicBaselinePersistence, createDurableAtomicWriter, synchronousOwnerLock, snapshotResidentContext, commitIfResidentContextEpoch } = require('../lib/occupancy-persistence');
const { evergreenCutover } = require('../lib/evergreen-cutover');
const nodeCrypto = require('crypto');
const os = require('os'); const path = require('path'); const nodeFs = require('fs');

function authority(overrides = {}) {
  const base = {
    schema_version: 1, installation_timezone: 'America/Los_Angeles',
    residents: [{ id: 'gaia', active: true }, { id: 'old', active: false }],
    primary_resident_id: 'gaia', periods: [{ resident_id: 'gaia', start_date: '2026-03-08', end_date: null }],
    provenance: { source: 'keeper' }
  };
  const value = { ...base, ...overrides };
  return { ...value, context_epoch: contextEpoch(value) };
}

test('resident context snapshot reads versioned authority and preserves resolver outcomes', () => {
  const value = authority({ periods: [], primary_resident_id: null });
  const readFile = jest.fn(() => JSON.stringify(value));
  expect(snapshotResidentContext({ baselineJsonFile: 'baseline.json', timestamp: '2026-08-10T00:00:00Z', readFile })).toEqual(expect.objectContaining({ outcome: 'not_applicable', context_epoch: value.context_epoch }));
  expect(readFile).toHaveBeenCalledWith('baseline.json', 'utf8');
  expect(snapshotResidentContext({ baselineJsonFile: 'baseline.json', timestamp: undefined, readFile })).toEqual({ outcome: 'unavailable', reason: 'unknown timestamp' });
});

test('compatibility attribution is read-only, positive-only, and requires one occupancy period', () => {
  const value = { schema_version: 2, installation_timezone: 'Etc/UTC', residents: [{ id: 'old', active: false }, { id: 'new', active: true }], primary_resident_id: 'new', periods: [
    { resident_id: 'old', start_at: '2026-01-01T00:00:00Z', end_at: '2026-02-01T00:00:00Z', arrival_date: '2026-01-01', departure_date: '2026-01-31', archive_reason: 'rehomed', recognition_namespace: 'namespace-old' },
    { resident_id: 'new', start_at: '2026-02-01T00:00:00Z', end_at: null, arrival_date: '2026-02-01', departure_date: null, recognition_namespace: 'namespace-new', primary: true }
  ], provenance: { source: 'test' } };
  value.context_epoch = contextEpoch(value);
  expect(compatibilityResidentAttribution(value, { resident_sighted: true, image_time: '2026-01-15T00:00:00Z' })).toEqual({ resident_attribution: { resident_id: 'old', method: 'compatibility-inferred', evidence_tier: 'uncertain' } });
  expect(compatibilityResidentAttribution(value, { resident_sighted: false, image_time: '2026-01-15T00:00:00Z' })).toBeNull();
  expect(compatibilityResidentAttribution(value, { resident_confirmed: true, image_time: '2026-01-15T00:00:00Z' })).toEqual(expect.objectContaining({ resident_attribution: expect.objectContaining({ evidence_tier: 'uncertain' }) }));
  expect(value.context_epoch).toBe(contextEpoch(value));
});

test('resident context snapshot reports unreadable and malformed authority', () => {
  expect(snapshotResidentContext({ baselineJsonFile: 'missing', timestamp: '2026-08-10T00:00:00Z', readFile: () => { throw new Error('nope'); } })).toEqual(expect.objectContaining({ outcome: 'unavailable', reason: 'authority_unavailable' }));
  expect(snapshotResidentContext({ baselineJsonFile: 'bad', timestamp: '2026-08-10T00:00:00Z', readFile: () => '{}' })).toEqual({ outcome: 'unavailable', reason: 'malformed_authority' });
});

test('resident context persistence uses default readers and distinguishes malformed authority', async () => {
  const value = authority({ periods: [], primary_resident_id: null });
  const fs = { readFileSync: jest.fn(() => JSON.stringify(value)) };
  expect(snapshotResidentContext({ baselineJsonFile: 'baseline.json', timestamp: '2026-08-10T00:00:00Z', fs }))
    .toEqual(expect.objectContaining({ outcome: 'not_applicable', context_epoch: value.context_epoch }));
  expect(fs.readFileSync).toHaveBeenCalledWith('baseline.json', 'utf8');
  const commit = jest.fn(async () => 'default-reader');
  await expect(commitIfResidentContextEpoch({ baselineJsonFile: 'baseline.json', expectedEpoch: value.context_epoch, commit, fs, lock: async (_dir, fn) => fn() }))
    .resolves.toEqual({ committed: true, value: 'default-reader' });
  await expect(commitIfResidentContextEpoch({ baselineJsonFile: 'baseline.json', expectedEpoch: null, commit, readFile: () => JSON.stringify(value), lock: async (_dir, fn) => fn() }))
    .resolves.toEqual({ committed: false, reason: 'epoch_mismatch' });
  const root = nodeFs.mkdtempSync(path.join(os.tmpdir(), 'occupancy-authority-'));
  const baseline = path.join(root, 'baseline.json');
  nodeFs.writeFileSync(baseline, JSON.stringify(value));
  expect(snapshotResidentContext({ baselineJsonFile: baseline, timestamp: '2026-08-10T00:00:00Z' }))
    .toEqual(expect.objectContaining({ outcome: 'not_applicable' }));
  await expect(commitIfResidentContextEpoch({ baselineJsonFile: baseline, expectedEpoch: value.context_epoch, commit: async () => 'native' }))
    .resolves.toEqual({ committed: true, value: 'native' });
});

test('resident context finalizer validates under exact lock and holds it through commit', async () => {
  const value = authority({ periods: [], primary_resident_id: null }); const calls = []; let locked = false;
  const lock = jest.fn(async (dir, fn) => { calls.push(dir); locked = true; const result = await fn(); locked = false; return result; });
  const commit = jest.fn(async () => { expect(locked).toBe(true); return 'done'; });
  await expect(commitIfResidentContextEpoch({ baselineJsonFile: 'baseline.json', expectedEpoch: value.context_epoch, readFile: () => JSON.stringify(value), lock, commit })).resolves.toEqual({ committed: true, value: 'done' });
  expect(calls).toEqual(['baseline.json.mutation-lock']); expect(commit).toHaveBeenCalledTimes(1);
});

test('resident context finalizer never commits on mismatch, malformed, unavailable, or busy lock', async () => {
  const value = authority({ periods: [], primary_resident_id: null }); const commit = jest.fn();
  const invoke = options => commitIfResidentContextEpoch({ baselineJsonFile: 'baseline.json', expectedEpoch: value.context_epoch, readFile: () => JSON.stringify(value), commit, ...options });
  await expect(invoke({ expectedEpoch: '0'.repeat(64), lock: async (_dir, fn) => fn() })).resolves.toEqual({ committed: false, reason: 'epoch_mismatch' });
  await expect(invoke({ readFile: () => '{', lock: async (_dir, fn) => fn() })).resolves.toEqual({ committed: false, reason: 'authority_unavailable' });
  await expect(invoke({ readFile: () => { throw new Error('gone'); }, lock: async (_dir, fn) => fn() })).resolves.toEqual({ committed: false, reason: 'authority_unavailable' });
  const busy = Object.assign(new Error('busy'), { code: 'FILE_LOCK_BUSY' });
  await expect(invoke({ lock: async () => { throw busy; } })).resolves.toEqual({ committed: false, reason: 'lock_busy' });
  const conflict = Object.assign(new Error('changed'), { code: 'BASELINE_EPOCH_CONFLICT' });
  await expect(invoke({ lock: async () => { throw conflict; } })).resolves.toEqual({ committed: false, reason: 'epoch_mismatch' });
  const unexpected = new Error('disk failure');
  await expect(invoke({ lock: async () => { throw unexpected; } })).rejects.toBe(unexpected);
  expect(commit).not.toHaveBeenCalled();
});

test('resolves active, empty, boundaries and DST in installation timezone', () => {
  const value = authority({ primary_resident_id: null, periods: [{ resident_id: 'gaia', start_date: '2026-03-08', end_date: '2026-03-10' }] });
  expect(resolveResidentContextAt(value, '2026-03-08T08:00:00Z').outcome).toBe('active');
  expect(resolveResidentContextAt(value, '2026-03-10T07:00:00Z').outcome).toBe('not_applicable');
  expect(resolveResidentContextAt(value, '2026-03-09T08:00:00Z').resident_id).toBe('gaia');
  expect(localDateBoundary(new Date('2026-03-08T12:00:00Z'), 'America/Los_Angeles')).toBe(Date.parse('2026-03-08T08:00:00Z'));
});

test('fails closed for malformed, unsupported, unknown and ambiguous authority', () => {
  expect(validateOccupancyAuthority(authority({ installation_timezone: '' })).valid).toBe(false);
  expect(validateOccupancyAuthority(authority({ installation_timezone: 42 })).valid).toBe(false);
  expect(resolveResidentContextAt(authority(), new Date('invalid')).outcome).toBe('unavailable');
  expect(resolveResidentContextAt(authority(), Number.POSITIVE_INFINITY).outcome).toBe('unavailable');
  expect(resolveResidentContextAt(authority(), 'not-a-dateZ').outcome).toBe('unavailable');
  expect(resolveResidentContextAt(authority(), '2026-02-30T00:00:00Z').outcome).toBe('unavailable');
  expect(resolveResidentContextAt(authority(), '2026-01-01T99:00:00Z').outcome).toBe('unavailable');
  expect(resolveResidentContextAt(authority(), '2026-03-08T00:00:00-08:00').outcome).toBe('active');
  expect(resolveResidentContextAt(null, Date.now()).outcome).toBe('unavailable');
  expect(resolveResidentContextAt(authority({ schema_version: 2 }), Date.now()).outcome).toBe('unavailable');
  expect(resolveResidentContextAt(authority(), undefined).reason).toBe('unknown timestamp');
  expect(resolveResidentContextAt(authority({ residents: [{ id: 'gaia', active: true }, { id: 'old', active: true }], periods: [
    { resident_id: 'gaia', start_date: '2026-01-01', end_date: '2026-12-01' },
    { resident_id: 'gaia', start_date: '2026-06-01', end_date: null }
  ] }), '2026-07-01').outcome).toBe('unavailable');
  expect(resolveResidentContextAt(authority({ residents: [{ id: 'gaia', active: true }, { id: 'old', active: true }], periods: [
    { resident_id: 'gaia', start_date: '2026-01-01', end_date: null },
    { resident_id: 'old', start_date: '2026-01-01', end_date: null }
  ] }), '2026-07-01T00:00:00Z').outcome).toBe('ambiguous');
  expect(validateOccupancyAuthority({}).errors).toContain('invalid installation timezone');
  expect(validateOccupancyAuthority({ schema_version: 1, installation_timezone: 'Etc/UTC', residents: [{}], periods: [], primary_resident_id: null, provenance: {}, context_epoch: 'bad' }).valid).toBe(false);
  expect(validateOccupancyAuthority(authority({ residents: [{ id: 'gaia' }, { id: 'gaia' }], periods: [] })).valid).toBe(false);
  expect(validateOccupancyAuthority(authority({ periods: [{ resident_id: 'gaia', start_date: '', end_date: '' }] })).valid).toBe(false);
  expect(validateOccupancyAuthority(authority({ periods: [{ resident_id: 'missing', start_date: null, end_date: null }] })).valid).toBe(false);
  expect(validateOccupancyAuthority(authority({ periods: [{ resident_id: 'gaia', start_date: '2026-02-01', end_date: '2026-01-01', extra: true }] })).valid).toBe(false);
  expect(resolveResidentContextAt(authority({ primary_resident_id: null, periods: [{ resident_id: 'old', start_date: '2026-01-01', end_date: null }] }), '2026-07-01T00:00:00Z').outcome).toBe('unavailable');
  expect(resolveResidentContextAt(authority({ periods: [{ resident_id: 'gaia', start_date: '2026-01-01', end_date: null }] }), new Date('2026-07-01T00:00:00Z')).outcome).toBe('active');
  expect(resolveResidentContextAt(authority({ periods: [{ resident_id: 'gaia', start_date: '2026-01-01', end_date: null }] }), 0).outcome).toBe('not_applicable');
  expect(resolveResidentContextAt(authority({ periods: [{ resident_id: 'gaia', start_date: '2026-01-01', end_date: null }] }), '2026-07-01').outcome).toBe('unavailable');
  expect(validateOccupancyAuthority(authority({ primary_resident_id: 'gaia', periods: [] })).valid).toBe(false);
  expect(validateOccupancyAuthority(authority({ primary_resident_id: 'missing', periods: [] })).valid).toBe(false);
  const absentPrimary = authority(); delete absentPrimary.primary_resident_id; absentPrimary.context_epoch = contextEpoch(absentPrimary);
  expect(validateOccupancyAuthority(absentPrimary).valid).toBe(false);
  expect(resolveResidentContextAt(absentPrimary, '2026-07-01T00:00:00Z').outcome).toBe('unavailable');
  const undefinedPrimary = authority({ primary_resident_id: undefined });
  expect(validateOccupancyAuthority(undefinedPrimary).valid).toBe(false);
  expect(resolveResidentContextAt(undefinedPrimary, '2026-07-01T00:00:00Z').outcome).toBe('unavailable');
  expect(validateOccupancyAuthority(authority({ periods: 'bad' })).valid).toBe(false);
  expect(validateOccupancyAuthority(authority({ residents: null, primary_resident_id: undefined, periods: [] })).valid).toBe(false);
  expect(validateOccupancyAuthority(authority({ periods: [null] })).valid).toBe(false);
  expect(validateOccupancyAuthority(authority({ periods: [[]] })).valid).toBe(false);
  expect(validateOccupancyAuthority(authority({ periods: [{ resident_id: 'gaia', start_date: 1, end_date: null }] })).valid).toBe(false);
  expect(validateOccupancyAuthority(authority({ periods: [{ resident_id: 'gaia', start_date: null, end_date: 1 }] })).valid).toBe(false);
  expect(validateOccupancyAuthority(authority({ periods: [{ resident_id: 'gaia', start_date: 'not-date', end_date: null }] })).valid).toBe(false);
  const tampered = authority(); tampered.context_epoch = 'bad';
  expect(validateOccupancyAuthority(tampered).valid).toBe(false);
  expect(validateOccupancyAuthority(authority({ provenance: null })).valid).toBe(false);
  expect(validateOccupancyAuthority(authority({ residents: [{ id: '', active: true }] })).valid).toBe(false);
  expect(validateOccupancyAuthority(authority({ residents: [{ id: 'gaia', active: true }], periods: [{ resident_id: 'gaia', start_date: '2026-01-01', end_date: null }, { resident_id: 'gaia', start_date: null, end_date: null }] })).valid).toBe(false);
  expect(validateOccupancyAuthority(authority({ periods: [{ resident_id: 'gaia', start_date: '2026-01-01', end_date: '2026-02-01' }, { resident_id: 'gaia', start_date: '2026-01-15', end_date: '2026-03-01' }] })).valid).toBe(false);
  expect(validateOccupancyAuthority(authority({ primary_resident_id: null, periods: [{ resident_id: 'gaia', start_date: '2026-01-01', end_date: '2026-02-01' }, { resident_id: 'gaia', start_date: '2026-02-01', end_date: '2026-03-01' }] })).valid).toBe(true);
  expect(validateOccupancyAuthority(authority({ periods: [{ resident_id: 'gaia', start_date: null, end_date: null }, { resident_id: 'gaia', start_date: '2026-02-01', end_date: null }] })).valid).toBe(false);
  expect(validateOccupancyAuthority(authority({ residents: [null], primary_resident_id: null, periods: [] })).valid).toBe(false);
  expect(validateOccupancyAuthority(authority({ periods: [{ resident_id: 'gaia', start_date: null, end_date: null, primary: 'yes' }] })).valid).toBe(false);
  expect(validateOccupancyAuthority(authority({ periods: [{ resident_id: 'gaia', start_date: null, end_date: null, primary: true }, { resident_id: 'old', start_date: null, end_date: null, primary: true }] })).valid).toBe(false);
  expect(validateOccupancyAuthority(authority({ residents: [{ id: 'gaia', active: true }, { id: 'other', active: true }], primary_resident_id: 'gaia', periods: [{ resident_id: 'gaia', start_at: '2026-01-01T00:00:00Z', end_at: null, primary: true }, { resident_id: 'other', start_at: '2026-01-01T00:00:00Z', end_at: null, primary: true }] })).valid).toBe(false);
  expect(validateOccupancyAuthority(authority({ primary_resident_id: null, periods: [{ resident_id: 'gaia', start_at: '2026-01-01T00:00:00Z', end_at: null, primary: true }] })).valid).toBe(false);
  expect(validateOccupancyAuthority(authority({ residents: [{ id: 'gaia', active: true }, { id: 'other', active: true }], primary_resident_id: 'gaia', periods: [{ resident_id: 'gaia', start_at: '2026-01-01T00:00:00Z', end_at: null }, { resident_id: 'other', start_at: '2026-01-01T00:00:00Z', end_at: null, primary: true }] })).valid).toBe(false);
  expect(validateOccupancyAuthority(authority({ residents: [{ id: 'gaia', active: true }, { id: 'other', active: true }], primary_resident_id: null, periods: [{ resident_id: 'gaia', start_at: '2026-01-01T00:00:00Z', end_at: '2026-03-01T00:00:00Z', primary: true }, { resident_id: 'other', start_at: '2026-02-01T00:00:00Z', end_at: '2026-04-01T00:00:00Z', primary: true }] })).valid).toBe(false);
  expect(validateOccupancyAuthority(authority({ residents: [{ id: 'gaia', active: true }, { id: 'other', active: true }], primary_resident_id: null, periods: [{ resident_id: 'gaia', start_at: '2026-01-01T00:00:00Z', end_at: '2026-02-01T00:00:00Z', primary: true }, { resident_id: 'other', start_at: '2026-02-01T00:00:00Z', end_at: '2026-03-01T00:00:00Z', primary: true }] })).valid).toBe(true);
});

test('co-occupancy requires one matching primary period', () => {
  const residents = [{ id: 'gaia', active: true }, { id: 'fern', active: true }];
  const periods = [
    { resident_id: 'gaia', start_date: '2026-01-01', end_date: null },
    { resident_id: 'fern', start_date: '2026-01-01', end_date: null }
  ];
  expect(resolveResidentContextAt(authority({ residents, primary_resident_id: 'gaia', periods }), '2026-07-01T00:00:00Z').outcome).toBe('ambiguous');
  const uniquePrimary = authority({ residents, primary_resident_id: 'gaia', periods: [{ ...periods[0], primary: true }, periods[1]] });
  expect(resolveResidentContextAt(uniquePrimary, '2026-07-01T00:00:00Z')).toEqual(expect.objectContaining({
    outcome: 'active', resident_id: 'gaia', residents
  }));
  const contradictoryOverlap = authority({ residents, primary_resident_id: null, periods: [
    { resident_id: 'gaia', start_at: '2026-01-01T00:00:00Z', end_at: '2026-03-01T00:00:00Z', primary: true },
    { resident_id: 'fern', start_at: '2026-02-01T00:00:00Z', end_at: '2026-04-01T00:00:00Z', primary: true }
  ] });
  expect(validateOccupancyAuthority(contradictoryOverlap).valid).toBe(false);
});

test('validates primary, dates, timezone and supports explicit empty/all inactive', () => {
  expect(validateOccupancyAuthority(authority({ primary_resident_id: 'old' })).valid).toBe(false);
  expect(validateOccupancyAuthority(authority({ installation_timezone: 'no/such-zone' })).valid).toBe(false);
  expect(validateOccupancyAuthority(authority({ periods: [{ resident_id: 'gaia', start_date: '2026-02-30', end_date: null }] })).valid).toBe(false);
  const empty = authority({ residents: [], primary_resident_id: null, periods: [] });
  expect(resolveResidentContextAt(empty, '2026-07-01T00:00:00Z').outcome).toBe('not_applicable');
  const inactive = authority({ residents: [{ id: 'gaia', active: false }], periods: [], primary_resident_id: null });
  expect(resolveResidentContextAt(inactive, '2026-07-01T00:00:00Z').outcome).toBe('not_applicable');
});

test('local date boundaries fail closed for malformed date strings', () => {
  expect(localDateBoundary('', 'Etc/UTC')).toBeNaN();
  expect(localDateBoundary('2026-02-30', 'Etc/UTC')).toBeNaN();
  expect(localDateBoundary('not-a-date', 'Etc/UTC')).toBeNaN();
  expect(localDateBoundary('2026-03-08', 'America/Los_Angeles')).toBe(Date.parse('2026-03-08T08:00:00Z'));
});

test('authority creation and legacy migration are deterministic and conservative', () => {
  expect(contextEpoch(null)).toHaveLength(64);
  const baseline = { residents: [{ id: 'gaia', active: true }], primary_resident_id: 'gaia' };
  const created = createOccupancyAuthority({ baseline, installationTimezone: 'Etc/UTC' });
  const { context_epoch: ignored, ...withoutEpoch } = created;
  expect(created.context_epoch).toBe(contextEpoch(withoutEpoch));
  expect(createOccupancyAuthority({ baseline, installationTimezone: 'Etc/UTC', migrationInstant: 'invalid' }).provenance.migration_instant).toBe('invalid');
  const migrated = migrateLegacyOccupancy({ baseline, installationTimezone: 'Etc/UTC', migrationInstant: '2026-08-10T00:00:00Z' });
  expect(migrated.provenance.boundary).toBe('technical-migration-instant');
  expect(() => migrateLegacyOccupancy({ baseline, installationTimezone: 'Etc/UTC' })).toThrow();
  expect(migrateLegacyOccupancy({ baseline: { residents: [{ id: 'gaia' }], primary_resident_id: 'gaia' }, installationTimezone: 'Etc/UTC', migrationInstant: '2026-08-10T00:00:00Z' }).periods.length).toBe(1);
  const already = authority();
  expect(migrateLegacyOccupancy({ baseline: already, installationTimezone: 'Etc/UTC', migrationInstant: '2026-08-10T00:00:00Z' })).toBe(already);
  expect(migrateLegacyOccupancy({ baseline: { residents: [], primary_resident_id: null }, installationTimezone: 'Etc/UTC', migrationInstant: new Date('2026-08-10T00:00:00Z') }).periods).toEqual([]);
  expect(migrateLegacyOccupancy({ baseline: { residents: [{ id: 'old', active: false }], primary_resident_id: 'old' }, installationTimezone: 'Etc/UTC', migrationInstant: '2026-08-10T00:00:00Z' }).periods).toEqual([]);
  expect(() => migrateLegacyOccupancy({ baseline, installationTimezone: 'bad', migrationInstant: '2026-08-10T00:00:00Z' })).toThrow();
  expect(() => migrateLegacyOccupancy({ baseline, installationTimezone: 'Etc/UTC', migrationInstant: '2026-08-10' })).toThrow();
  expect(migrateLegacyOccupancy({ baseline: { residents: [{ id: 'gaia' }], primary_resident_id: 'gaia' }, installationTimezone: 'Etc/UTC', migrationInstant: '2026-08-10T00:00:00Z' }).periods).toHaveLength(1);
  expect(createOccupancyAuthority({ baseline: null, installationTimezone: 'Etc/UTC', migrationInstant: '2026-08-10T00:00:00Z' }).residents).toEqual([]);
  expect(createOccupancyAuthority({ baseline: { resident: { id: 'solo', name: 'Solo', species: 'Gecko', active: true } }, installationTimezone: 'Etc/UTC' }).residents[0]).toMatchObject({ id: 'solo', name: 'Solo', species: 'Gecko', active: true });
  expect(createOccupancyAuthority({ baseline: { residents: [], resident: { id: 'stale' } }, installationTimezone: 'Etc/UTC' }).residents).toEqual([]);
  expect(createOccupancyAuthority({ baseline: { residents: [{ id: 'gaia', active: true }], primary_resident_id: null, resident: { id: 'stale' } }, installationTimezone: 'Etc/UTC' }).primary_resident_id).toBeNull();
  expect(createOccupancyAuthority({ baseline: { residents: [{ id: 'gaia', active: true }], primary_resident_id: 'missing' }, installationTimezone: 'Etc/UTC' }).primary_resident_id).toBe('missing');
  expect(() => createOccupancyAuthority({ baseline: { residents: [{ id: 'gaia', active: true }], primary_resident_id: undefined }, installationTimezone: 'Etc/UTC' })).toThrow('invalid primary resident');
  expect(() => createOccupancyAuthority({ baseline: { residents: 'bad' }, installationTimezone: 'Etc/UTC' })).toThrow('invalid resident roster');
  expect(() => createOccupancyAuthority({ baseline: { residents: [{}] }, installationTimezone: 'Etc/UTC' })).toThrow('invalid resident roster');
  const full = { id: 'gaia', name: 'Gaia', species: 'Abronia', photo: 'residents/gaia/profile.jpg', active: true };
  const multi = migrateLegacyOccupancy({ baseline: { residents: [full, { id: 'fern', name: 'Fern', active: true }], primary_resident_id: 'gaia', plants: { ground: ['fern'] } }, installationTimezone: 'Etc/UTC', migrationInstant: '2026-08-10T12:34:56Z' });
  expect(multi.residents[0]).toEqual({ ...full, arrival_date: null, departure_date: null, archive_reason: null });
  expect(multi.periods).toHaveLength(2);
  expect(multi.periods[0].start_at).toBe('2026-08-10T12:34:56.000Z');
  expect(multi.plants).toEqual({ ground: ['fern'] });
  expect(resolveResidentContextAt(multi, '2026-08-10T12:34:55Z').outcome).toBe('not_applicable');
  expect(resolveResidentContextAt(multi, '2026-08-10T12:34:56Z')).toEqual(expect.objectContaining({
    outcome: 'active', resident_id: 'gaia', residents: [
      expect.objectContaining(full),
      expect.objectContaining({ id: 'fern', name: 'Fern', active: true })
    ]
  }));
  const fromDate = migrateLegacyOccupancy({ baseline: { residents: [full], primary_resident_id: 'gaia' }, installationTimezone: 'Etc/UTC', migrationInstant: new Date('2026-08-10T12:34:56Z') });
  expect(fromDate.provenance.migration_instant).toBe('2026-08-10T12:34:56.000Z');
  expect(validateOccupancyAuthority(JSON.parse(JSON.stringify(fromDate))).valid).toBe(true);
  expect(validateOccupancyAuthority(authority({ primary_resident_id: null, periods: [
    { resident_id: 'gaia', start_at: '1970-01-01T00:00:02.000Z', end_at: '1970-01-01T00:00:02.001Z' },
    { resident_id: 'gaia', start_at: '1970-01-01T00:00:02.002Z', end_at: '1970-01-01T00:00:02.003Z' }
  ] })).valid).toBe(true);
  expect(() => migrateLegacyOccupancy({ baseline: { residents: [{ id: 'bad', active: 'false' }] }, installationTimezone: 'Etc/UTC', migrationInstant: '2026-08-10T12:34:56Z' })).toThrow('invalid resident roster');
  expect(migrateLegacyOccupancy({ baseline: { resident: { id: 'solo', active: true }, primary_resident_id: 'solo' }, installationTimezone: 'Etc/UTC', migrationInstant: '2026-08-10T12:34:56Z' }).periods).toHaveLength(1);
  expect(migrateLegacyOccupancy({ baseline: {}, installationTimezone: 'Etc/UTC', migrationInstant: '2026-08-10T12:34:56Z' }).periods).toEqual([]);
  expect(() => migrateLegacyOccupancy({ baseline: { residents: [{ id: 'same', active: true }, { id: 'same', active: true }] }, installationTimezone: 'Etc/UTC', migrationInstant: '2026-08-10T12:34:56Z' })).toThrow('invalid migrated occupancy authority');
  const kiritimati = authority({ installation_timezone: 'Pacific/Kiritimati', primary_resident_id: null, periods: [{ resident_id: 'gaia', start_date: '2026-01-01', end_date: '2026-01-02' }] });
  expect(resolveResidentContextAt(kiritimati, '2025-12-31T10:00:00Z').outcome).toBe('active');
  expect(resolveResidentContextAt(kiritimati, '2026-01-01T10:00:00Z').outcome).toBe('not_applicable');
  expect(validateOccupancyAuthority(authority({ periods: [{ resident_id: 'gaia', start_at: 'bad', end_at: null }] })).valid).toBe(false);
  expect(validateOccupancyAuthority(authority({ periods: [{ resident_id: 'gaia', start_at: '2026-01-01T00:00:00Z', end_at: 'bad' }] })).valid).toBe(false);
  const mixedInvalid = authority({ periods: [
    { resident_id: 'gaia', start_at: 'bad', end_at: null },
    { resident_id: 'gaia', start_at: '2026-01-01T00:00:00Z', end_at: null }
  ] });
  expect(validateOccupancyAuthority(mixedInvalid).valid).toBe(false);
  expect(resolveResidentContextAt(mixedInvalid, '2026-02-01T00:00:00Z').outcome).toBe('unavailable');
  const malformedPrimary = authority({ periods: [
    { resident_id: 'gaia', start_at: 'bad', end_at: null, primary: true },
    { resident_id: 'gaia', start_at: '2026-01-01T00:00:00Z', end_at: null, primary: true }
  ] });
  expect(validateOccupancyAuthority(malformedPrimary).valid).toBe(false);
  expect(resolveResidentContextAt(malformedPrimary, '2026-02-01T00:00:00Z').outcome).toBe('unavailable');
  expect(() => migrateLegacyOccupancy({ baseline: { ...already, context_epoch: '0'.repeat(64) }, installationTimezone: 'Etc/UTC', migrationInstant: '2026-08-10T00:00:00Z' })).toThrow('invalid occupancy authority');
});

test('epoch CAS validates under the same lock/write boundary', async () => {
  let epoch = 'one'; const writes = []; let release;
  let held = false;
  const lock = async (_dir, fn) => { while (held) await new Promise(resolve => { release = resolve; }); held = true; try { return await fn(); } finally { held = false; if (release) release(); } };
  const cas = createEpochCas({ lockDir: 'unused', readEpoch: () => epoch, write: async value => writes.push(value), lock });
  expect(cas.snapshot()).toBe('one');
  expect(await cas.validateAndWrite('one', 'ok')).toEqual({ written: true });
  epoch = 'two';
  expect(await cas.validateAndWrite('one', 'stale')).toEqual({ written: false, reason: 'epoch_mismatch' });
  expect(writes).toEqual(['ok']);
  let finishWrite; let deferred = true;
  const deferredCas = createEpochCas({ lockDir: 'unused', readEpoch: () => epoch, write: async value => { writes.push(value); if (deferred) await new Promise(resolve => { finishWrite = resolve; }); }, lock });
  const first = deferredCas.validateAndWrite('two', 'deferred');
  await new Promise(resolve => setImmediate(resolve));
  const competing = deferredCas.validateAndWrite('two', 'competing');
  expect(writes).toEqual(['ok', 'deferred']);
  finishWrite();
  deferred = false;
  await Promise.all([first, competing]);
  expect(writes).toEqual(['ok', 'deferred', 'competing']);
  await expect(createEpochCas({ lockDir: 'x', readEpoch: () => 'x', write: async () => { throw new Error('write'); }, lock: async (_d, fn) => fn() }).validateAndWrite('x', 'bad')).rejects.toThrow('write');
});

test('epoch CAS uses its real default lock and releases after failure', async () => {
  const root = nodeFs.mkdtempSync(path.join(os.tmpdir(), 'cas-')); let epoch = 'e';
  const cas = createEpochCas({ lockDir: path.join(root, 'lock'), readEpoch: () => epoch, write: async () => { throw new Error('failed'); } });
  expect(cas.snapshot()).toBe('e');
  await expect(cas.validateAndWrite('e', {})).rejects.toThrow('failed');
  epoch = 'new';
  expect(await cas.validateAndWrite('e', {})).toEqual({ written: false, reason: 'epoch_mismatch' });
});

test('atomic baseline persistence is JSON-first, locked, and retryable', async () => {
  const calls = []; const dirs = []; let json = 'old'; let markdown = 'old-md';
  const fs = { mkdirSync: (dir, opts) => dirs.push([dir, opts]), existsSync: jest.fn(() => false), unlinkSync: jest.fn() };
  let failMarkdown = false;
  const writer = (file, value) => {
    calls.push(file);
    if (file === 'json' && value.includes('bad')) throw new Error('json');
    if (file === 'md' && failMarkdown) throw new Error('markdown');
    if (file === 'json') json = value; else markdown = value;
  };
  const lockCalls = []; const persist = createAtomicBaselinePersistence({ fs, writeDurably: writer, syncDirectory: jest.fn(), lock: async (dir, fn) => { lockCalls.push(dir); return fn(); } });
  const beforeWrite = jest.fn();
  await expect(persist({ jsonFile: 'dir/json', markdownFile: 'md', baseline: { ok: true }, markdown: '# ok', beforeWrite })).resolves.toEqual({ ok: true });
  expect(beforeWrite).toHaveBeenCalledWith({ jsonExists: false });
  expect(calls).toEqual(['md.regeneration-required', 'dir/json', 'md']); expect(dirs).toEqual([['dir', { recursive: true }]]); expect(lockCalls).toEqual(['dir/json.mutation-lock']);
  const previous = json; await expect(persist({ jsonFile: 'json', markdownFile: 'md', baseline: { bad: true }, markdown: '# bad' })).rejects.toThrow('json');
  expect(json).toBe(previous); expect(calls.at(-1)).toBe('json');
  failMarkdown = true; await expect(persist({ jsonFile: 'json', markdownFile: 'md', baseline: { next: true }, markdown: '# next' })).rejects.toThrow('markdown');
  expect(JSON.parse(json)).toEqual({ next: true });
  failMarkdown = true;
  await expect(persist({ jsonFile: 'json', markdownFile: 'md', baseline: { committed: true }, markdown: '# committed' })).rejects.toMatchObject({ authoritativeCommitted: true, code: 'BASELINE_DERIVED_WRITE_FAILED' });
  expect(fs.unlinkSync).toHaveBeenCalledWith('md');
  const cleanupError = Object.assign(new Error('busy'), { code: 'EBUSY' });
  const cleanupFailFs = { mkdirSync: jest.fn(), unlinkSync: jest.fn(() => { throw cleanupError; }) };
  const cleanupFail = createAtomicBaselinePersistence({ fs: cleanupFailFs, writeDurably: (file) => { if (file === 'md') throw new Error('markdown'); }, syncDirectory: jest.fn(), lock: async (_dir, fn) => fn() });
  await expect(cleanupFail({ jsonFile: 'json', markdownFile: 'md', baseline: {}, markdown: '' })).rejects.toMatchObject({ authoritativeCommitted: true, derivedCleanupFailed: true });
  const absentFs = { mkdirSync: jest.fn(), unlinkSync: jest.fn(() => { throw Object.assign(new Error('absent'), { code: 'ENOENT' }); }) };
  const absent = createAtomicBaselinePersistence({ fs: absentFs, writeDurably: (file) => { if (file === 'md') throw new Error('markdown'); }, syncDirectory: jest.fn(), lock: async (_dir, fn) => fn() });
  const absentError = await absent({ jsonFile: 'json', markdownFile: 'md', baseline: {}, markdown: '' }).catch(error => error);
  expect(absentError.authoritativeCommitted).toBe(true);
  expect(absentError).not.toHaveProperty('derivedCleanupFailed');
  const markerCleanupError = Object.assign(new Error('marker busy'), { code: 'EBUSY' });
  const markerCleanupFs = { mkdirSync: jest.fn(), unlinkSync: jest.fn(file => { if (file.endsWith('.regeneration-required')) throw markerCleanupError; }) };
  const markerCleanup = createAtomicBaselinePersistence({ fs: markerCleanupFs, writeDurably: jest.fn(), syncDirectory: jest.fn(), lock: async (_dir, fn) => fn() });
  await expect(markerCleanup({ jsonFile: 'json', markdownFile: 'md', baseline: {}, markdown: '' })).rejects.toMatchObject({ authoritativeCommitted: true, code: 'EBUSY' });
  const missingMarkerFs = { mkdirSync: jest.fn(), unlinkSync: jest.fn(() => { throw Object.assign(new Error('gone'), { code: 'ENOENT' }); }) };
  const missingMarker = createAtomicBaselinePersistence({ fs: missingMarkerFs, writeDurably: jest.fn(), syncDirectory: jest.fn(), lock: async (_dir, fn) => fn() });
  await expect(missingMarker({ jsonFile: 'json', markdownFile: 'md', baseline: {}, markdown: '' })).resolves.toEqual({});
  failMarkdown = false; await persist({ jsonFile: 'json', markdownFile: 'md', baseline: { next: true }, markdown: '# next' });
  expect(markdown).toBe('# next');
  const error = new Error('locked');
  await expect(createAtomicBaselinePersistence({ fs, writeDurably: writer, lock: async () => { throw error; } })({ jsonFile: 'x', markdownFile: 'y', baseline: {}, markdown: '' })).rejects.toBe(error);
  const root = nodeFs.mkdtempSync(path.join(os.tmpdir(), 'occupancy-'));
  const native = createAtomicBaselinePersistence({ fs: nodeFs });
  await native({ jsonFile: path.join(root, 'baseline.json'), markdownFile: path.join(root, 'baseline.md'), baseline: { native: true }, markdown: '# native' });
  expect(nodeFs.readFileSync(path.join(root, 'baseline.md'), 'utf8')).toBe('# native');
  const writesAfterMarkerFailure = jest.fn();
  const markerFailure = createAtomicBaselinePersistence({ fs: nodeFs, writeDurably: () => { throw new Error('marker fsync failed'); }, lock: async (_dir, fn) => fn() });
  await expect(markerFailure({ jsonFile: path.join(root, 'blocked.json'), markdownFile: path.join(root, 'blocked.md'), baseline: {}, markdown: '' })).rejects.toThrow('marker fsync failed');
  expect(writesAfterMarkerFailure).not.toHaveBeenCalled();
  expect(nodeFs.existsSync(path.join(root, 'blocked.json'))).toBe(false);
  expect(await native({ jsonFile: path.join(root, 'baseline.json'), markdownFile: path.join(root, 'baseline.md'), baseline: { held: true }, markdown: '# held', lockHeld: true })).toEqual({ held: true });
});

test('durable atomic writer fsyncs replacement and parent before exposure', () => {
  const calls = [];
  const fs = {
    constants: { O_CREAT: 1, O_EXCL: 2, O_WRONLY: 4, O_NOFOLLOW: 8 },
    openSync: jest.fn(file => { calls.push(['open', file]); return 9; }),
    writeFileSync: jest.fn(() => calls.push(['write'])),
    fsyncSync: jest.fn(() => calls.push(['fsync'])),
    closeSync: jest.fn(() => calls.push(['close'])),
    renameSync: jest.fn((from, to) => calls.push(['rename', from, to])),
    unlinkSync: jest.fn(() => calls.push(['unlink']))
  };
  const write = createDurableAtomicWriter({ fs, processId: 7, nowMs: () => 8, randomBytes: () => Buffer.from('aa', 'hex') });
  write('/data/value', 'content');
  expect(calls.map(call => call[0])).toEqual(['open', 'write', 'fsync', 'close', 'rename', 'open', 'fsync', 'close']);
  expect(calls[4][2]).toBe('/data/value');
  fs.renameSync.mockImplementationOnce(() => { throw new Error('rename'); });
  expect(() => write('/data/value', 'next')).toThrow('rename');
  expect(fs.unlinkSync).toHaveBeenCalledWith('/data/value.7.8.aa.tmp');
  expect(fs.openSync).toHaveBeenCalledWith('/data/value.7.8.aa.tmp', 15, 0o600);
  const noNoFollowFs = { ...fs, constants: { O_CREAT: 1, O_EXCL: 2, O_WRONLY: 4 } };
  createDurableAtomicWriter({ fs: noNoFollowFs, processId: 7, nowMs: () => 9, randomBytes: () => Buffer.from('bb', 'hex') })('/data/value', 'fallback');
  expect(noNoFollowFs.openSync).toHaveBeenCalledWith('/data/value.7.9.bb.tmp', 7, 0o600);

  const root = nodeFs.mkdtempSync(path.join(os.tmpdir(), 'durable-symlink-'));
  const victim = path.join(root, 'victim');
  const destination = path.join(root, 'value');
  const temporary = `${destination}.7.8.aa.tmp`;
  nodeFs.writeFileSync(victim, 'keep');
  nodeFs.symlinkSync(victim, temporary);
  const native = createDurableAtomicWriter({ fs: nodeFs, processId: 7, nowMs: () => 8, randomBytes: () => Buffer.from('aa', 'hex') });
  expect(() => native(destination, 'replace')).toThrow();
  expect(nodeFs.readFileSync(victim, 'utf8')).toBe('keep');

  const fsyncFailureFs = {
    constants: { O_CREAT: 1, O_EXCL: 2, O_WRONLY: 4, O_NOFOLLOW: 8 },
    openSync: jest.fn(() => 9), writeFileSync: jest.fn(), closeSync: jest.fn(),
    renameSync: jest.fn(), unlinkSync: jest.fn(),
    fsyncSync: jest.fn().mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw new Error('directory fsync'); })
  };
  const fsyncFailureWriter = createDurableAtomicWriter({ fs: fsyncFailureFs, processId: 7, nowMs: () => 10, randomBytes: () => Buffer.from('cc', 'hex') });
  expect(() => fsyncFailureWriter('/data/value', 'visible')).toThrow(expect.objectContaining({ replacementVisible: true }));
});

test('baseline persistence classifies post-rename JSON fsync failure as authoritative', async () => {
  const error = Object.assign(new Error('directory fsync'), { replacementVisible: true });
  let calls = 0;
  const persist = createAtomicBaselinePersistence({
    fs: { mkdirSync: jest.fn() },
    writeDurably: jest.fn(() => { calls += 1; if (calls === 2) throw error; }),
    lock: async (_dir, fn) => fn()
  });
  await expect(persist({ jsonFile: '/x/data.json', markdownFile: '/x/data.md', baseline: {}, markdown: '' }))
    .rejects.toMatchObject({ authoritativeCommitted: true, replacementVisible: true });
  expect(calls).toBe(2);
});

test('synchronous baseline lock owns, rejects live locks, reclaims stale locks, and releases safely', () => {
  const root = nodeFs.mkdtempSync(path.join(os.tmpdir(), 'baseline-lock-'));
  const lockDir = path.join(root, 'baseline.lock');
  expect(synchronousOwnerLock(lockDir, token => token, { fs: nodeFs, nowMs: () => 1000, token: 'ours' })).toBe('ours');
  expect(nodeFs.existsSync(lockDir)).toBe(false);
  nodeFs.mkdirSync(lockDir);
  nodeFs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({ token: 'peer', leaseUntil: new Date(2000).toISOString() }));
  expect(() => synchronousOwnerLock(lockDir, () => null, { fs: nodeFs, nowMs: () => 1000, token: 'ours' })).toThrow(expect.objectContaining({ code: 'FILE_LOCK_BUSY' }));
  nodeFs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({ token: 'peer', leaseUntil: new Date(500).toISOString() }));
  expect(synchronousOwnerLock(lockDir, () => 'reclaimed', { fs: nodeFs, nowMs: () => 1000, token: 'ours' })).toBe('reclaimed');
  nodeFs.mkdirSync(lockDir);
  nodeFs.writeFileSync(path.join(lockDir, 'owner.json'), 'bad');
  const old = new Date(0); nodeFs.utimesSync(lockDir, old, old);
  expect(synchronousOwnerLock(lockDir, () => 'legacy', { fs: nodeFs, nowMs: () => 1000000, staleMs: 1, token: 'ours' })).toBe('legacy');
  let mkdirCalls = 0;
  const fakeFs = { mkdirSync: jest.fn(() => { mkdirCalls += 1; if (mkdirCalls === 2) throw Object.assign(new Error('disk'), { code: 'EIO' }); }) };
  expect(() => synchronousOwnerLock('/x/lock', () => null, { fs: fakeFs, token: 'ours' })).toThrow('disk');
  const releaseFs = {
    mkdirSync: jest.fn(), writeFileSync: jest.fn(),
    readFileSync: jest.fn()
      .mockReturnValueOnce(JSON.stringify({ token: 'ours' }))
      .mockReturnValueOnce(JSON.stringify({ token: 'successor' })),
    renameSync: jest.fn(), rmSync: jest.fn()
  };
  expect(synchronousOwnerLock('/x/lock', () => 'done', { fs: releaseFs, token: 'ours' })).toBe('done');
  expect(releaseFs.rmSync).not.toHaveBeenCalled();
  expect(releaseFs.renameSync).toHaveBeenLastCalledWith('/x/lock.releasing-ours', '/x/lock');
  const unreadableReleaseFs = {
    mkdirSync: jest.fn(), writeFileSync: jest.fn(),
    readFileSync: jest.fn()
      .mockReturnValueOnce(JSON.stringify({ token: 'ours' }))
      .mockImplementationOnce(() => { throw new Error('unreadable'); }),
    renameSync: jest.fn(), rmSync: jest.fn()
  };
  expect(synchronousOwnerLock('/x/lock', () => 'done', { fs: unreadableReleaseFs, token: 'ours' })).toBe('done');
  expect(unreadableReleaseFs.rmSync).not.toHaveBeenCalled();
  const otherOwnerFs = { mkdirSync: jest.fn(), writeFileSync: jest.fn(), readFileSync: jest.fn(() => JSON.stringify({ token: 'other' })), rmSync: jest.fn() };
  expect(synchronousOwnerLock('/x/lock', () => 'done', { fs: otherOwnerFs, token: 'ours' })).toBe('done');
  expect(otherOwnerFs.rmSync).not.toHaveBeenCalled();
  const changedStaleFs = {
    mkdirSync: jest.fn()
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => { throw Object.assign(new Error('exists'), { code: 'EEXIST' }); }),
    writeFileSync: jest.fn(),
    readFileSync: jest.fn()
      .mockReturnValueOnce(JSON.stringify({ token: 'old', leaseUntil: new Date(500).toISOString() }))
      .mockReturnValueOnce(JSON.stringify({ token: 'new', leaseUntil: new Date(2000).toISOString() })),
    renameSync: jest.fn(), statSync: jest.fn(() => ({ mtimeMs: 0 })), rmSync: jest.fn()
  };
  expect(() => synchronousOwnerLock('/x/lock', () => null, { fs: changedStaleFs, nowMs: () => 1000, token: 'ours' })).toThrow(expect.objectContaining({ code: 'FILE_LOCK_BUSY' }));
  expect(changedStaleFs.renameSync).toHaveBeenLastCalledWith('/x/lock.stale-ours', '/x/lock');
  const renameRaceFs = {
    mkdirSync: jest.fn()
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => { throw Object.assign(new Error('exists'), { code: 'EEXIST' }); }),
    readFileSync: jest.fn(() => JSON.stringify({ token: 'old', leaseUntil: new Date(500).toISOString() })),
    renameSync: jest.fn(() => { throw new Error('race'); })
  };
  expect(() => synchronousOwnerLock('/x/lock', () => null, { fs: renameRaceFs, nowMs: () => 1000, token: 'ours' })).toThrow(expect.objectContaining({ code: 'FILE_LOCK_BUSY' }));
  const recreateRaceFs = {
    mkdirSync: jest.fn()
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => { throw Object.assign(new Error('exists'), { code: 'EEXIST' }); })
      .mockImplementationOnce(() => { throw new Error('race'); }),
    readFileSync: jest.fn(() => JSON.stringify({ token: 'old', leaseUntil: new Date(500).toISOString() })),
    renameSync: jest.fn(), rmSync: jest.fn()
  };
  expect(() => synchronousOwnerLock('/x/lock', () => null, { fs: recreateRaceFs, nowMs: () => 1000, token: 'ours' })).toThrow(expect.objectContaining({ code: 'FILE_LOCK_BUSY' }));
  const ownerWriteRoot = nodeFs.mkdtempSync(path.join(os.tmpdir(), 'owner-write-'));
  const ownerWriteLock = path.join(ownerWriteRoot, 'lock');
  const ownerWriteFs = { ...nodeFs, writeFileSync: jest.fn(() => { throw new Error('owner write'); }) };
  expect(() => synchronousOwnerLock(ownerWriteLock, () => null, { fs: ownerWriteFs, token: 'first' })).toThrow('owner write');
  expect(nodeFs.existsSync(ownerWriteLock)).toBe(false);
  expect(synchronousOwnerLock(ownerWriteLock, () => 'retried', { fs: nodeFs, token: 'second' })).toBe('retried');
  const releaseRaceFs = { mkdirSync: jest.fn(), writeFileSync: jest.fn(), readFileSync: jest.fn(() => JSON.stringify({ token: 'ours' })), renameSync: jest.fn(() => { throw new Error('race'); }) };
  expect(synchronousOwnerLock('/x/lock', () => 'done', { fs: releaseRaceFs, token: 'ours' })).toBe('done');
  expect(() => synchronousOwnerLock('/x/lock', () => { throw new Error('mutation'); }, { fs: releaseRaceFs, token: 'ours' })).toThrow('mutation');
  const restoreRaceFs = {
    mkdirSync: jest.fn(), writeFileSync: jest.fn(),
    readFileSync: jest.fn().mockReturnValueOnce(JSON.stringify({ token: 'ours' })).mockReturnValueOnce(JSON.stringify({ token: 'successor' })),
    renameSync: jest.fn().mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw new Error('race'); }), rmSync: jest.fn()
  };
  expect(synchronousOwnerLock('/x/lock', () => 'done', { fs: restoreRaceFs, token: 'ours' })).toBe('done');
  const cleanupFailureFs = {
    mkdirSync: jest.fn(), writeFileSync: jest.fn(),
    readFileSync: jest.fn(() => JSON.stringify({ token: 'ours' })),
    renameSync: jest.fn(), rmSync: jest.fn(() => { throw new Error('cleanup'); })
  };
  const committed = Object.assign(new Error('markdown'), { authoritativeCommitted: true });
  expect(() => synchronousOwnerLock('/x/lock', () => { throw committed; }, { fs: cleanupFailureFs, token: 'ours' })).toThrow(committed);
});

test('baseline persistence compare-and-swap rejects stale or unreadable authority', async () => {
  const writes = [];
  const base = { mkdirSync: jest.fn(), readFileSync: jest.fn(() => 'same'), unlinkSync: jest.fn() };
  const persist = createAtomicBaselinePersistence({ fs: base, writeDurably: (file, value) => writes.push([file, value]), syncDirectory: jest.fn(), lock: async (_dir, fn) => fn() });
  await expect(persist({ jsonFile: '/x/a.json', markdownFile: '/x/a.md', baseline: { ok: true }, markdown: '# ok', expectedJson: 'same' })).resolves.toEqual({ ok: true });
  base.readFileSync.mockReturnValue('changed');
  await expect(persist({ jsonFile: '/x/a.json', markdownFile: '/x/a.md', baseline: {}, markdown: '', expectedJson: 'same' })).rejects.toMatchObject({ code: 'BASELINE_EPOCH_CONFLICT' });
  base.readFileSync.mockImplementation(() => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); });
  await expect(persist({ jsonFile: '/x/a.json', markdownFile: '/x/a.md', baseline: {}, markdown: '', expectedJson: null })).resolves.toEqual({});
  base.readFileSync.mockImplementation(() => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); });
  await expect(persist({ jsonFile: '/x/a.json', markdownFile: '/x/a.md', baseline: {}, markdown: '', expectedJson: null })).rejects.toThrow('denied');
  base.readFileSync.mockReturnValue(Buffer.from([0xc3]));
  await expect(persist({ jsonFile: '/x/a.json', markdownFile: '/x/a.md', baseline: {}, markdown: '', expectedJson: Buffer.from([0xc2]) })).rejects.toMatchObject({ code: 'BASELINE_EPOCH_CONFLICT' });
  base.readFileSync.mockReturnValue(Buffer.from([0xc3]));
  await expect(persist({ jsonFile: '/x/a.json', markdownFile: '/x/a.md', baseline: {}, markdown: '', expectedJson: Buffer.from([0xc3]) })).resolves.toEqual({});
  base.readFileSync.mockReturnValue(Buffer.from('same'));
  const snapshot = { exists: true, sha256: nodeCrypto.createHash('sha256').update('same').digest('hex') };
  await expect(persist({ jsonFile: '/x/a.json', markdownFile: '/x/a.md', baseline: {}, markdown: '', expectedJson: snapshot })).resolves.toEqual({});
  base.readFileSync.mockReturnValue(Buffer.from('changed'));
  await expect(persist({ jsonFile: '/x/a.json', markdownFile: '/x/a.md', baseline: {}, markdown: '', expectedJson: snapshot })).rejects.toMatchObject({ code: 'BASELINE_EPOCH_CONFLICT' });
  base.readFileSync.mockImplementation(() => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); });
  await expect(persist({ jsonFile: '/x/a.json', markdownFile: '/x/a.md', baseline: {}, markdown: '', expectedJson: { exists: false, sha256: null } })).resolves.toEqual({});
});

test('baseline persistence covers legacy Markdown-only and optional content transitions', async () => {
  const writes = [];
  const fsMock = { mkdirSync: jest.fn(), existsSync: jest.fn(() => false), unlinkSync: jest.fn(() => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); }) };
  const persist = createAtomicBaselinePersistence({ fs: fsMock, writeDurably: (file, value) => writes.push([file, value]), syncDirectory: jest.fn(), lock: async (_dir, fn) => fn() });
  const beforeWrite = jest.fn();
  await expect(persist({ jsonFile: '/x/a.json', markdownFile: '/x/a.md', baseline: { legacy: true }, markdown: '# legacy', legacyMarkdownOnly: true, beforeWrite })).resolves.toEqual({ legacy: true });
  expect(beforeWrite).toHaveBeenCalledWith({ jsonExists: false });
  await expect(persist({ jsonFile: '/x/a.json', markdownFile: '/x/a.md', baseline: undefined, jsonContent: null, markdown: undefined })).resolves.toBeUndefined();
  await expect(persist({ jsonFile: '/x/a.json', markdownFile: '/x/a.md', baseline: undefined, jsonContent: Buffer.from('{}'), markdown: undefined })).resolves.toBeUndefined();
  await expect(persist({ jsonFile: '/x/a.json', markdownFile: '/x/a.md', baseline: { fallback: true }, jsonContent: undefined, markdown: undefined })).resolves.toEqual({ fallback: true });
  expect(writes.some(([file]) => file.endsWith('.regeneration-required'))).toBe(true);
  const conflict = Object.assign(new Error('json exists'), { code: 'RESTORE_CONFLICT' });
  const conflictingBeforeWrite = jest.fn(() => { throw conflict; });
  await expect(persist({ jsonFile: '/x/a.json', markdownFile: '/x/a.md', markdown: '# legacy', legacyMarkdownOnly: true, beforeWrite: conflictingBeforeWrite })).rejects.toBe(conflict);
  const cleanupFailureFs = { mkdirSync: jest.fn(), existsSync: jest.fn(() => false), unlinkSync: jest.fn(() => { throw Object.assign(new Error('cleanup'), { code: 'EIO' }); }) };
  const cleanupFailure = createAtomicBaselinePersistence({ fs: cleanupFailureFs, writeDurably: jest.fn(), syncDirectory: jest.fn(), lock: async (_dir, fn) => fn() });
  await expect(cleanupFailure({ jsonFile: '/x/a.json', markdownFile: '/x/a.md', markdown: '# legacy', legacyMarkdownOnly: true })).rejects.toThrow('cleanup');
  const legacyCleanupError = Object.assign(new Error('legacy cleanup'), { code: 'EBUSY' });
  const legacyCleanupFs = { mkdirSync: jest.fn(), existsSync: jest.fn(() => false), unlinkSync: jest.fn(() => { throw legacyCleanupError; }) };
  const legacyCleanup = createAtomicBaselinePersistence({ fs: legacyCleanupFs, writeDurably: jest.fn(), syncDirectory: jest.fn(), lock: async (_dir, fn) => fn() });
  await expect(legacyCleanup({ jsonFile: '/x/a.json', markdownFile: '/x/a.md', markdown: '# legacy', legacyMarkdownOnly: true })).rejects.toBe(legacyCleanupError);
  const syncError = Object.assign(new Error('sync failed'), { code: 'EIO' });
  const legacySync = createAtomicBaselinePersistence({ fs: { mkdirSync: jest.fn(), existsSync: jest.fn(() => false), unlinkSync: jest.fn() }, writeDurably: jest.fn(), syncDirectory: jest.fn(() => { throw syncError; }), lock: async (_dir, fn) => fn() });
  await expect(legacySync({ jsonFile: '/x/a.json', markdownFile: '/x/a.md', markdown: '# legacy', legacyMarkdownOnly: true })).rejects.toBe(syncError);
});

test('Evergreen cutover is unified, default-on, and rejects invalid values', () => {
  for (const input of [undefined, null, '']) {
    expect(Object.values(evergreenCutover(input)).every(value => value === true)).toBe(true);
  }
  expect(Object.values(evergreenCutover('0')).every(value => value === false)).toBe(true);
  expect(() => evergreenCutover('true')).toThrow(/must be unset, 0, or 1/);
  expect(() => evergreenCutover('garbage')).toThrow(/must be unset, 0, or 1/);
  for (const input of [true, '1']) {
    const enabled = evergreenCutover(input);
    expect(Object.values(enabled).every(value => value === true)).toBe(true);
    expect(Object.isFrozen(enabled)).toBe(true);
  }
});
