'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createBaselineService } = require('../lib/services/baseline');
const { createAtomicBaselinePersistence } = require('../lib/occupancy-persistence');
const { contextEpoch } = require('../lib/occupancy-authority');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'care-profile-deletion-'));
let paths;
beforeEach(() => { fs.mkdirSync(root, { recursive: true }); paths = { terrariumId: 'arbitrary-42', notesDir: root,
  configFile: path.join(root, 'config.json'), baselineJsonFile: path.join(root, 'enclosure_baseline.json'), baselineFile: path.join(root, 'enclosure_baseline.txt'), terrarium: { name: 'Fixture' } }; });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
function make(overrides = {}) {
  let service;
  const normalize = data => service.normalizeBaselineCareProfiles(data);
  service = createBaselineService({ fs, normalizeBaselineResidents: normalize, normalizeBaselineEnclosure: v => v,
    sanitizeEnvironmentTargets: v => v, normalizeCareProfile: p => ({ ...p }),
    careProfileForSpecies: (species, profiles) => profiles.find(p => p.species === species), slugifyResidentId: v => v,
    formatScheduleEntry: () => '', cameraLocationLabel: () => '', persistBaseline: createAtomicBaselinePersistence({ fs }), ...overrides });
  return service;
}
function baseline(authority = false) {
  const active = { id: 'active', active: true, name: 'A', species: 'fern', care_profile_id: 'Shared_42', photo: 'residents/active/profile.jpg', care_overrides: { diet: ['manual'] } };
  const retired = { id: 'retired', active: false, departure_date: '2026-01-01', care_profile_id: 'Shared_42' };
  const value = { residents: [active, retired], resident: { ...active }, primary_resident_id: 'active',
    care_profiles: [{ id: 'Shared_42', species: 'fern', care_sheet: 'keeper sheet' }, { id: 'unused-Z9', species: 'moss' }],
    care_sheet: 'keeper sheet', general_instructions: 'manual context', extension: { keep: true } };
  if (authority) Object.assign(value, { schema_version: 1, installation_timezone: 'UTC', provenance: { source: 'fixture' },
    periods: [{ resident_id: 'active', start_at: '2026-01-01T00:00:00.000Z', end_at: null, primary: true }] });
  if (authority) value.context_epoch = contextEpoch(value);
  return value;
}
const write = value => fs.writeFileSync(paths.baselineJsonFile, JSON.stringify(value));
const read = () => JSON.parse(fs.readFileSync(paths.baselineJsonFile));
const mutate = (service, operation, id, body = { confirmed: true }) => service.mutateCareProfile(paths, { operation, id, body });
const digest = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

test.each([false, true])('unused deletion and selected detachment preserve raw fields/history and roundtrip, authority=%s', async authority => {
  const initial = baseline(authority); write(initial);
  const log = path.join(root, '2026-07-10-observations.jsonl'); fs.writeFileSync(log, '\n{bad\n{"keep":true}\n');
  const photo = path.join(root, 'photo.jpg'); fs.writeFileSync(photo, Buffer.from([255,216,255,0]));
  const hashes = [digest(log), digest(photo)]; const service = make();
  const body = { confirmed: true, ...(authority ? { context_epoch: initial.context_epoch } : {}) };
  await expect(mutate(service, 'delete', 'Shared_42', body)).rejects.toMatchObject({ status: 409, code: 'CARE_PROFILE_IN_USE', fields: { resident_ids: ['active', 'retired'], reference_count: 2 } });
  expect(read()).toEqual(initial);
  const deleted = await mutate(service, 'delete', 'unused-Z9', body);
  expect(deleted).toMatchObject({ ok: true, profile_id: 'unused-Z9' });
  const afterDelete = read(); expect(afterDelete.care_profiles.map(p => p.id)).toEqual(['Shared_42']);
  expect(afterDelete.residents).toEqual(initial.residents);
  const detached = await mutate(service, 'detach', 'active', { confirmed: true, profile_id: 'Shared_42', ...(authority ? { context_epoch: afterDelete.context_epoch } : {}) });
  expect(detached).toMatchObject({ ok: true, cleared_profile_id: 'Shared_42', profile_removed: false, remaining_reference_count: 1 });
  const after = read(); expect(after.residents[0]).toEqual({ ...initial.residents[0], care_profile_id: '' });
  expect(after.residents[1]).toEqual(initial.residents[1]); expect(after.resident.care_profile_id).toBe(''); expect(after.care_sheet).toBe('');
  expect(after.general_instructions).toBe(initial.general_instructions); expect(after.extension).toEqual(initial.extension);
  if (authority) { expect(after.periods).toEqual(initial.periods); expect(after.context_epoch).toBe(detached.context_epoch); expect(detached.context_epoch).not.toBe(initial.context_epoch); }
  service.writeBaselineFiles(paths, after, { authority });
  expect(read().residents[0].care_profile_id).toBe(''); expect(read().care_profiles.map(p => p.id)).toEqual(['Shared_42']);
  expect([digest(log), digest(photo)]).toEqual(hashes);
});

test('retired references block deletion; detach a retired resident never unlinks active sharers', async () => {
  write(baseline()); const service = make();
  expect(await mutate(service, 'detach', 'retired', { confirmed: true, profile_id: 'Shared_42' })).toMatchObject({ remaining_reference_count: 1 });
  expect(read().residents[0].care_profile_id).toBe('Shared_42'); expect(read().care_sheet).toBe('keeper sheet');
  await mutate(service, 'detach', 'active', { confirmed: true, profile_id: 'Shared_42' });
  await mutate(service, 'delete', 'Shared_42');
  service.writeBaselineFiles(paths, read()); expect(read().care_profiles.map(p => p.id)).toEqual(['unused-Z9']);
});

test('deleting the sole orphan survives normalization without resurrection', async () => {
  write({ residents: [], resident: null, primary_resident_id: null, care_profiles: [{ id: 'orphan' }], care_sheet: '' });
  const service = make(); await mutate(service, 'delete', 'orphan');
  expect(service.normalizeBaselineCareProfiles(read()).care_profiles).toEqual([]);
});

test.each([
  ['delete', '../bad', { confirmed: true }, 'CARE_PROFILE_IDENTIFIER_INVALID'],
  ['unknown', 'p', { confirmed: true }, 'CARE_PROFILE_IDENTIFIER_INVALID'],
  ['delete', 'p', null, 'CARE_PROFILE_CONFIRMATION_REQUIRED'],
  ['delete', 'p', [], 'CARE_PROFILE_CONFIRMATION_REQUIRED'],
  ['delete', 'p', { confirmed: false }, 'CARE_PROFILE_CONFIRMATION_REQUIRED'],
  ['delete', 'p', { confirmed: true, extra: 1 }, 'CARE_PROFILE_BODY_INVALID'],
  ['delete', 'p', { confirmed: true, context_epoch: 1 }, 'CARE_PROFILE_BODY_INVALID'],
  ['delete', 'p', { confirmed: true, context_epoch: 'bad' }, 'CARE_PROFILE_BODY_INVALID'],
  ['detach', 'r', { confirmed: true }, 'CARE_PROFILE_BODY_INVALID']
])('strict request validation %#', async (operation, id, body, code) => {
  await expect(mutate(make(), operation, id, body)).rejects.toMatchObject({ code, status: 400 });
});

test('missing, stale and reassigned targets fail before a write', async () => {
  const service = make(); write(baseline(true));
  await expect(mutate(service, 'delete', 'unused-Z9')).rejects.toMatchObject({ code: 'CARE_PROFILE_EPOCH_CONFLICT' });
  await expect(mutate(service, 'delete', 'unused-Z9', { confirmed: true, context_epoch: '0'.repeat(64) })).rejects.toMatchObject({ code: 'CARE_PROFILE_EPOCH_CONFLICT' });
  write(baseline());
  await expect(mutate(service, 'delete', 'missing')).rejects.toMatchObject({ status: 404 });
  await expect(mutate(service, 'detach', 'missing', { confirmed: true, profile_id: 'Shared_42' })).rejects.toMatchObject({ status: 404 });
  await expect(mutate(service, 'detach', 'active', { confirmed: true, profile_id: 'unused-Z9' })).rejects.toMatchObject({ code: 'CARE_PROFILE_ASSIGNMENT_CHANGED' });
  const concurrent = make({ withBaselineMutationLock: async (_key, run) => { const fresh = baseline(); fresh.residents[0].care_profile_id = 'unused-Z9'; write(fresh); return run(); } });
  await expect(mutate(concurrent, 'detach', 'active', { confirmed: true, profile_id: 'Shared_42' })).rejects.toMatchObject({ code: 'CARE_PROFILE_ASSIGNMENT_CHANGED' });
});

test('repair fences, IO failures and CAS races never overwrite a concurrent baseline', async () => {
  write(baseline());
  await expect(mutate(make({ assertRepairClear: async () => { throw Object.assign(new Error('pending'), { code: 'LIFECYCLE_REPAIR_PENDING' }); } }), 'delete', 'unused-Z9')).rejects.toMatchObject({ code: 'LIFECYCLE_REPAIR_PENDING' });
  const persist = createAtomicBaselinePersistence({ fs });
  const raced = make({ persistBaseline: options => { fs.writeFileSync(paths.baselineJsonFile, '{"concurrent":true}'); return persist(options); } });
  await expect(mutate(raced, 'delete', 'unused-Z9')).rejects.toMatchObject({ code: 'BASELINE_EPOCH_CONFLICT' });
  expect(read()).toEqual({ concurrent: true });
  await expect(mutate(make({ fs: { ...fs, readFileSync: () => { throw new Error('IO'); } } }), 'delete', 'unused-Z9')).rejects.toThrow('IO');
});

test('demo holds the workspace lock outside baseline lock and rejects stale generations', async () => {
  write(baseline()); paths = { ...paths, demo: true, workspaceRoot: root };
  const order = [];
  const service = make({ withWorkspaceLifecycleLock: async (_root, run) => { order.push('workspace'); return run(); },
    withBaselineMutationLock: async (_root, run) => { order.push('baseline'); return run(); },
    assertWorkspaceGeneration: () => { order.push('generation'); }, assertRepairClear: async () => { order.push('repair'); } });
  await mutate(service, 'delete', 'unused-Z9'); expect(order).toEqual(['workspace', 'baseline', 'generation', 'repair']);
  const stale = make({ withWorkspaceLifecycleLock: async (_root, run) => run(), assertWorkspaceGeneration: () => { throw Object.assign(new Error('stale'), { code: 'DEMO_WORKSPACE_STALE' }); } });
  await expect(mutate(stale, 'delete', 'Shared_42')).rejects.toMatchObject({ code: 'DEMO_WORKSPACE_STALE' });
});

test.each([null, [], {}, { care_profiles: [null] }, { care_profiles: [{ id: 1 }] },
  { care_profiles: [{ id: 'p' }, { id: 'p' }] }, { care_profiles: [], residents: {} },
  { care_profiles: [], residents: [null] }, { care_profiles: [], residents: [{ id: 'r' }, { id: 'r' }] },
  { care_profiles: [], resident: [] }])('malformed baseline refuses destructive mutation %#', async data => {
  write(data); await expect(mutate(make(), 'delete', 'p')).rejects.toMatchObject({ code: 'CARE_PROFILE_BASELINE_INVALID' });
});

test('invalid authority and invalid service scope fail closed', async () => {
  write({ ...baseline(true), context_epoch: 'invalid' });
  await expect(mutate(make(), 'delete', 'unused-Z9')).rejects.toMatchObject({ code: 'RESIDENT_CONTEXT_UNAVAILABLE' });
  await expect(make().mutateCareProfile(null, { operation: 'delete', id: 'p', body: { confirmed: true } })).rejects.toMatchObject({ code: 'CARE_PROFILE_SCOPE_REQUIRED' });
});

test('legacy singular resident detach clears aliases without introducing a roster or deleting profile', async () => {
  const data = { resident: { id: 'solo', care_profile_id: 'p', active: true }, care_sheet: 'manual', care_profiles: [{ id: 'p' }] }; write(data);
  const service = make({ normalizeBaselineResidents: current => ({ ...current, residents: [current.resident] }) });
  await mutate(service, 'detach', 'solo', { confirmed: true, profile_id: 'p' });
  expect(read()).toEqual({ ...data, care_profiles: [{ id: 'p', care_sheet: 'manual' }], resident: { ...data.resident, care_profile_id: '' }, care_sheet: '' });
});

test('detaching non-alias resident and missing profile use exact current assignments', async () => {
  const data = baseline(); delete data.resident; write(data);
  await mutate(make(), 'detach', 'retired', { confirmed: true, profile_id: 'Shared_42' });
  expect(read().resident).toBeUndefined();
  write({ residents: [{ id: 'r', care_profile_id: 'missing' }], care_profiles: [] });
  await expect(mutate(make({ normalizeBaselineResidents: v => v }), 'detach', 'r', { confirmed: true, profile_id: 'missing' })).rejects.toMatchObject({ code: 'CARE_PROFILE_ASSIGNMENT_CHANGED' });
  write({ care_profiles: [{ id: 'orphan' }] });
  await mutate(make({ normalizeBaselineResidents: v => v }), 'delete', 'orphan'); expect(read().care_profiles).toEqual([]);
});

test('default demo generation guard refuses stale scope under the actual lifecycle lock', async () => {
  write(baseline()); paths = { ...paths, demo: true, workspaceRoot: root, workspaceGeneration: 'stale' };
  await expect(mutate(make(), 'delete', 'unused-Z9')).rejects.toMatchObject({ code: 'DEMO_WORKSPACE_STALE' });
  expect(read().care_profiles).toHaveLength(2);
});

test('visible durable commit reports required Markdown repair rather than a false rollback', async () => {
  write(baseline());
  const service = make({ persistBaseline: async ({ baseline }) => { write(baseline); throw Object.assign(new Error('derived'), { authoritativeCommitted: true }); } });
  expect(await mutate(service, 'delete', 'unused-Z9')).toMatchObject({ ok: true, baseline_markdown_status: 'regeneration_required' });
  expect(read().care_profiles.map(p => p.id)).toEqual(['Shared_42']);
});

test.each([false, true])('primary detach preserves alias-only guidance in the retained raw profile, authority=%s', async authority => {
  const data = baseline(authority);
  data.care_profiles[0] = { id: 'Shared_42', species: 'fern', care_sheet: '', source: 'missing', provenance: { keep: 'original' }, extension: { unchanged: true } };
  data.care_sheet = '  Shared keeper-authored care instructions  ';
  if (authority) data.context_epoch = contextEpoch(data);
  write(data);
  const service = make();
  const result = await mutate(service, 'detach', 'active', { confirmed: true, profile_id: 'Shared_42', ...(authority ? { context_epoch: data.context_epoch } : {}) });
  expect(result).toMatchObject({ profile_removed: false, remaining_reference_count: 1 });
  const next = read();
  expect(next.care_profiles[0]).toEqual({ ...data.care_profiles[0], care_sheet: data.care_sheet, source: 'keeper' });
  expect(next.care_profiles[1]).toEqual(data.care_profiles[1]);
  expect(next.residents[1]).toEqual(data.residents[1]);
  expect(next.care_sheet).toBe('');
  expect(next.extension).toEqual(data.extension);
});

test.each(['imported', 'keeper'])('alias guidance preserves existing profile source %s', async source => {
  const data = baseline(); data.care_profiles[0].care_sheet = ''; data.care_profiles[0].source = source; write(data);
  await mutate(make(), 'detach', 'active', { confirmed: true, profile_id: 'Shared_42' });
  expect(read().care_profiles[0]).toMatchObject({ care_sheet: 'keeper sheet', source });
});

test.each([false, true])('divergent primary guidance blocks detach without losing either sheet, authority=%s', async authority => {
  const data = baseline(authority);
  data.care_sheet = 'different alias';
  if (authority) data.context_epoch = contextEpoch(data);
  write(data);
  await expect(mutate(make(), 'detach', 'active', { confirmed: true, profile_id: 'Shared_42', ...(authority ? { context_epoch: data.context_epoch } : {}) }))
    .rejects.toMatchObject({ status: 409, code: 'CARE_PROFILE_GUIDANCE_CONFLICT' });
  expect(read()).toEqual(data);
});

test('legacy profile normalization still supports a resident without a species', () => {
  const result = make().normalizeBaselineCareProfiles({ residents: [{ id: 'unnamed' }], primary_resident_id: 'unnamed', care_profiles: [] });
  expect(result.care_profiles[0]).toMatchObject({ id: 'unnamed-care', species: '' });
});
