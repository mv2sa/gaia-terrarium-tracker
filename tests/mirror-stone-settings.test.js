'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const request = require('supertest');
const { createBaselineRouter } = require('../routes/baseline');
const { createConfigRouter } = require('../routes/config');
const { createConfigService } = require('../lib/services/config');
const { createCareService } = require('../lib/services/care');
const { createBaselineService } = require('../lib/services/baseline');
const { createBaselineResidentHelpers } = require('../lib/baseline-residents');
const { createAtomicBaselinePersistence } = require('../lib/occupancy-persistence');
const { canonicalizeBaselineSchedules, formatScheduleEntry } = require('../lib/environment-events');
const { emptyAuthority } = require('../lib/residentless-creation');
const { contextEpoch } = require('../lib/occupancy-authority');
const { readLegacySettings, assertReadableLegacyUpdate } = require('../lib/baseline-settings');
const { baselineRevision } = require('./helpers/baseline-revision');

let paths;
beforeEach(() => {
  const notesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-contract-'));
  paths = { notesDir, terrariumId: 'test-habitat', terrarium: { name: 'Test' },
    baselineJsonFile: path.join(notesDir, 'baseline.json'), baselineFile: path.join(notesDir, 'baseline.txt'),
    configFile: path.join(notesDir, 'config.json') };
});
afterEach(() => fs.rmSync(paths.notesDir, { recursive: true, force: true }));

const revision = 'X-Baseline-Revision';
const url = '/api/baseline?terrarium=test-habitat';
const update = async (http, data) => http.post(url).set(revision, await baselineRevision(http, url)).send(data);
const saved = () => JSON.parse(fs.readFileSync(paths.baselineJsonFile));
const care = createCareService();
function setup(current, io = fs) {
  let service;
  const residents = createBaselineResidentHelpers({ ...care, path, residentIdPattern: /^[a-z0-9-]+$/,
    residentPhotoSlots: [], residentPhotoQuality: new Set(), maxActiveResidents: 5,
    cameraLocationValues: new Set(['unknown']), cameraLocationLabels: { unknown: 'Unknown' },
    normalizeResidentReferenceScores: () => ({}), emptyBaseline: () => service.emptyBaseline(),
    normalizeBaselineCareProfiles: data => service.normalizeBaselineCareProfiles(data) });
  service = createBaselineService({ ...care, ...residents, fs: io, formatScheduleEntry,
    persistBaseline: createAtomicBaselinePersistence({ fs: io }) });
  const alias = jest.fn();
  const app = express(); app.use(express.json());
  app.use((req, res, next) => { req.tPaths = paths; next(); });
  app.use(createBaselineRouter({ ...care, ...residents, ...service, fs: io, baselineService: service,
    capabilities: { nullable_wire_contract: current }, canonicalizeBaselineSchedules,
    syncRegistryPrimaryResident: alias, logger: { log: jest.fn(), error: jest.fn() } }));
  app.use(createConfigRouter(createConfigService({ fs: io, withConfigDefaults: care.withConfigDefaults })));
  return { http: request(app), alias };
}

function seed(current) {
  const data = { ...(current ? emptyAuthority('UTC') : { resident: null, residents: [], primary_resident_id: null }),
    enclosure: { door: 'Sliding', camera: '  Back  ', custom: { retained: true } }, soil: { leaf_litter: 'Oak' },
    plants: ['Fern'], cleanup_crew: { other: 'Snail' }, extension: [true],
    schedules: { main_lights: [{ id: 'day-lights', label: 'Day', start_time: '08:00', end_time: '20:00', chart_visible: false, extra: 4 }],
      mist_king: [{ time: '8 am', duration: '15 seconds', desc: 'Mist' }], ventilation: { fans: 'Fans', extra: true } },
    environment_targets: { temperature_day: { min_c: 20.38, max_c: 28.71, extension: 1 },
      humidity_day: { min_pct: 60.25, max_pct: 80 }, source: 'llm_generated' } };
  if (current) data.context_epoch = contextEpoch(data);
  fs.writeFileSync(paths.baselineJsonFile, JSON.stringify(data));
  return data;
}

function aliasFixture(current, kind) {
  const resident = { id: 'r', active: true, name: 'Fern', species: 'Synthetic' };
  if (kind === 'linked') resident.care_profile_id = 'old';
  const profiles = [{ id: 'other', species: 'Different', care_sheet: 'Other guidance', source: 'keeper', future: [1] }];
  if (kind !== 'generated') profiles.push({ id: 'old', species: resident.species, source: 'missing', care_sheet: '  ',
    notes: [{ retained: true }], environment_targets: { custom: { extra: true } }, provenance: { imported: true } });
  const data = { ...seed(current), resident, residents: [resident], primary_resident_id: resident.id,
    care_profiles: profiles, care_sheet: 'Only copy of old guidance' };
  if (current) {
    delete data.resident;
    data.periods = [{ resident_id: 'r', start_at: '2020-01-01T00:00:00.000Z', end_at: null, primary: true }];
    data.context_epoch = contextEpoch(data);
  }
  fs.writeFileSync(paths.baselineJsonFile, JSON.stringify(data));
  return data;
}

describe.each([true, false])('baseline mutation (current=%s)', current => {
  test('a sparse enclosure edit renders the linked primary without persisting display aliases', async () => {
    const initial = aliasFixture(current, 'linked');
    delete initial.resident;
    delete initial.care_sheet;
    initial.care_profiles[1].care_sheet = 'Guidance for Fern';
    initial.residents[0].diet = ['Fixture diet'];
    if (current) initial.context_epoch = contextEpoch(initial);
    fs.writeFileSync(paths.baselineJsonFile, JSON.stringify(initial));
    const { http } = setup(current);
    const result = await update(http, { enclosure: { dimensions: '60x45x90' } });
    expect(result.status).toBe(200);
    expect(result.body.baseline_markdown_status).toBe(current ? undefined : 'current');
    const checkPair = () => {
      const data = saved();
      expect(data).not.toHaveProperty('resident');
      expect(data).not.toHaveProperty('care_sheet');
      expect(data.residents).toEqual(initial.residents);
      expect(data.enclosure.dimensions).toBe('60x45x90');
      const markdown = fs.readFileSync(paths.baselineFile, 'utf8');
      expect(markdown).toContain('##Primary resident - Synthetic##');
      expect(markdown).toContain('Name: Fern');
      expect(markdown).toContain('Fixture diet');
      expect(markdown).toContain('<untrusted_care_sheet>\nGuidance for Fern\n</untrusted_care_sheet>');
      expect(markdown).toContain('60x45x90');
      expect(markdown).not.toContain('Other guidance');
    };
    checkPair();
    expect(saved().care_profiles).toEqual(initial.care_profiles);
    const deletion = await http.delete('/api/care-profiles/other?terrarium=test-habitat')
      .set(revision, result.headers['x-baseline-revision'])
      .send({ confirmed: true, ...(current ? { context_epoch: saved().context_epoch } : {}) });
    expect(deletion.status).toBe(200);
    checkPair();
    expect(saved().care_profiles).toEqual(initial.care_profiles.slice(1));
  });

  test('a sole secondary profile keeps its own heading when the primary is unassigned', async () => {
    const initial = aliasFixture(current, 'linked');
    initial.residents[0].care_profile_id = '';
    initial.residents.push({ id: 'second', name: 'Second', species: 'Different', active: true, care_profile_id: 'other' });
    if (current) {
      initial.periods.push({ resident_id: 'second', start_at: '2020-01-02T00:00:00.000Z', end_at: null });
      initial.context_epoch = contextEpoch(initial);
    }
    fs.writeFileSync(paths.baselineJsonFile, JSON.stringify(initial));
    const { http } = setup(current);
    expect((await update(http, { bioactive: true })).status).toBe(200);
    const markdown = fs.readFileSync(paths.baselineFile, 'utf8');
    expect(markdown).toContain('Name: Fern');
    expect(markdown).toContain('##Care Profiles##\n\n###Different###');
    expect(markdown).toContain('Other guidance');
    expect(markdown).not.toMatch(/Fern Care Sheet|Only copy of old guidance/);
    expect(saved().care_sheet).toBe(initial.care_sheet);
  });

  test('a sparse edit cannot create a primary or assign an unused profile to an empty enclosure', async () => {
    const initial = seed(current);
    initial.care_profiles = [{ id: 'unused', species: 'Synthetic', care_sheet: 'Unassigned guidance' }];
    if (current) initial.context_epoch = contextEpoch(initial);
    fs.writeFileSync(paths.baselineJsonFile, JSON.stringify(initial));
    const { http } = setup(current);
    expect((await update(http, { enclosure: { dimensions: '60x45x90' } })).status).toBe(200);
    expect(saved().residents).toEqual([]);
    const markdown = fs.readFileSync(paths.baselineFile, 'utf8');
    expect(markdown).not.toMatch(/Primary resident|Unassigned guidance/);
    expect(markdown).toContain('60x45x90');
  });

  test.each([null, [], 1, 'invalid'])('rejects an invalid schedule collection %j without making Settings unreadable', async schedules => {
    const original = seed(current);
    const { http, alias } = setup(current);
    const result = await update(http, { schedules });
    expect(result.status).toBe(400);
    expect(result.body.code).toBe('BASELINE_SCHEDULES_INVALID');
    expect(saved()).toEqual(original);
    expect(alias).not.toHaveBeenCalled();
    expect((await http.get(url)).status).toBe(200);
  });

  test('copies alias-only guidance verbatim and refuses to lose distinct primary guidance', async () => {
    const original = aliasFixture(current, 'linked');
    original.care_sheet = '    Indented Markdown\n\n  final line  \n';
    const { http, alias } = setup(current);
    const move = { residents: [{ id: 'r', active: true, care_profile_id: 'other' }] };
    const write = () => {
      if (current) original.context_epoch = contextEpoch(original);
      fs.writeFileSync(paths.baselineJsonFile, JSON.stringify(original));
    };
    write();
    expect((await update(http, move)).status).toBe(200);
    expect(saved().care_profiles[1].care_sheet).toBe(original.care_sheet);
    original.care_profiles[1].care_sheet = 'Different instructions';
    write();
    const result = await update(http, move);
    expect(result.status).toBe(409);
    expect(result.body.reason).toBe('care_sheet_divergence');
    expect(saved()).toEqual(original);
    expect(alias).toHaveBeenCalledTimes(1);
  });

  test('a versioned primary alias edit updates its row and preserves the other residents', async () => {
    const initial = aliasFixture(current, 'linked');
    const other = { id: 'other', active: false, name: 'Former', species: 'Synthetic', extension: { keep: true } };
    initial.residents.push(other);
    if (current) {
      initial.periods.push({ resident_id: other.id, start_at: '2018-01-01T00:00:00.000Z', end_at: '2019-01-01T00:00:00.000Z', primary: true });
      initial.context_epoch = contextEpoch(initial);
    }
    fs.writeFileSync(paths.baselineJsonFile, JSON.stringify(initial));
    const { http, alias } = setup(current);
    const read = await http.get(url);
    const rev = read.headers['x-baseline-revision'];
    const wrong = await http.post(url).set(revision, rev).send({ resident: { id: other.id, name: 'Wrong' } });
    expect(wrong.status).toBe(409);
    expect(saved()).toEqual(initial);
    expect(alias).not.toHaveBeenCalled();
    const result = await http.post(url).set(revision, rev).send({ resident: { id: 'r', name: 'New name' } });
    expect(result.status).toBe(200);
    expect(saved().residents).toEqual([{ ...initial.residents[0], name: 'New name' }, other]);
    const fresh = await http.get(url);
    expect((current ? fresh.body.data : fresh.body).resident.name).toBe('New name');
    const markdown = fs.readFileSync(paths.baselineFile, 'utf8');
    expect(markdown).toContain('##New name Care Sheet##');
    expect(markdown).toContain(initial.care_sheet);
    expect(markdown).not.toContain('Former');
  });

  test('detaching from a historical link with no stored profiles keeps the only sheet', async () => {
    const initial = aliasFixture(current, 'linked');
    delete initial.care_profiles;
    if (current) initial.context_epoch = contextEpoch(initial);
    fs.writeFileSync(paths.baselineJsonFile, JSON.stringify(initial));
    const { http } = setup(current);
    const read = await http.get(url);
    const original = current ? read.body.data : read.body;
    const result = await http.post(url).set(revision, read.headers['x-baseline-revision']).send({
      residents: [{ id: 'r', active: true, care_profile_id: '' }]
    });
    expect(result.status).toBe(200);
    expect(saved().care_profiles).toEqual([{ id: original.resident.care_profile_id, species: 'Synthetic', source: 'keeper', care_sheet: initial.care_sheet }]);
    expect(saved().care_sheet).toBe('');
  });

  test.each(['primary', 'alias', 'secondary', 'archived', 'duplicate', 'no collection', 'blank ID', 'non-string'])(
    'an unresolved %s assignment refuses the entire save before publishing any files', async kind => {
      const initial = aliasFixture(current, 'linked');
      const sibling = ['secondary', 'archived'].includes(kind);
      if (sibling) {
        const active = kind === 'secondary';
        initial.residents.push({ id: 'second', active, name: 'Second', species: 'Other', care_profile_id: 'other' });
        if (current) initial.periods.push({ resident_id: 'second', start_at: '2020-01-02T00:00:00.000Z',
          end_at: active ? null : '2020-02-01T00:00:00.000Z' });
      }
      if (kind === 'duplicate') initial.care_profiles.push({ ...initial.care_profiles[0] });
      if (kind === 'no collection') delete initial.care_profiles;
      if (current) initial.context_epoch = contextEpoch(initial);
      const bytes = JSON.stringify(initial, null, 2);
      fs.writeFileSync(paths.baselineJsonFile, bytes);
      fs.writeFileSync(paths.baselineFile, 'Unchanged keeper instructions');
      const { http, alias } = setup(current);
      const id = sibling ? 'second' : 'r';
      const link = { duplicate: 'other', 'blank ID': '  ', 'non-string': 42 }[kind] ?? 'missing';
      const residents = initial.residents.map(row => ({ id: row.id, active: row.active, ...(row.id === id ? { care_profile_id: link } : {}) }));
      const edit = kind === 'alias' ? { resident: { id, care_profile_id: link } } : { residents };
      const refused = await update(http, { ...edit, enclosure: { door: 'Edited' }, care_sheet: initial.care_sheet });
      expect(refused.status).toBe(409);
      expect(refused.body).toMatchObject({ code: 'BASELINE_TOPOLOGY_CONFLICT', reason: 'care_profile_assignment' });
      expect(fs.readFileSync(paths.baselineJsonFile, 'utf8')).toBe(bytes);
      expect(fs.readFileSync(paths.baselineFile, 'utf8')).toBe('Unchanged keeper instructions');
      expect(alias).not.toHaveBeenCalled();
    });

  test('a new profile can be linked in the same request, then explicitly unlinked', async () => {
    const initial = aliasFixture(current, 'linked');
    const { http } = setup(current);
    const profile = { id: 'keeper--42', species: 'Synthetic', care_sheet: 'New profile instructions' };
    const change = care_profile_id => ({ residents: [{ id: 'r', active: true, care_profile_id }] });
    expect((await update(http, { ...change(profile.id), care_profiles: [profile] })).status).toBe(200);
    const fresh = await http.get(url).expect(200);
    for (const data of [saved(), current ? fresh.body.data : fresh.body]) {
      expect(data.residents[0].care_profile_id).toBe(profile.id);
      expect(data.care_sheet).toBe(profile.care_sheet);
      expect(data.care_profiles.find(row => row.id === 'old').care_sheet).toBe(initial.care_sheet);
    }
    expect((await update(http, change(''))).status).toBe(200);
    expect(saved().care_sheet).toBe('');
    expect(saved().care_profiles.find(row => row.id === profile.id)).toMatchObject(profile);
  });

  test('a missing explicit owner cannot transfer guidance to a different saved profile', async () => {
    const initial = aliasFixture(current, 'linked');
    initial.care_profiles.pop();
    if (current) initial.context_epoch = contextEpoch(initial);
    fs.writeFileSync(paths.baselineJsonFile, JSON.stringify(initial));
    const { http } = setup(current);
    const result = await http.post(url).set(revision, contextEpoch(initial)).send({ residents: [{ id: 'r', active: true, care_profile_id: 'other' }] });
    expect(result.status).toBe(409);
    expect(saved()).toEqual(initial);
  });

  test.each(['linked', 'inferred', 'generated'].flatMap(kind => ['', 'other'].map(link => [kind, link])))
    ('preserves %s alias-only guidance on reassignment to %p', async (kind, link) => {
      const initial = aliasFixture(current, kind);
      const { http } = setup(current);
      const read = await http.get(url);
      const response = await http.post(url).set(revision, read.headers['x-baseline-revision']).send({
        residents: [{ id: 'r', active: true, care_profile_id: link }]
      });
      expect(response.status).toBe(200);
      const disk = saved();
      const reload = await setup(current).http.get(url);
      expect(reload.status).toBe(200);
      for (const after of [disk, current ? reload.body.data : reload.body]) {
        expect(after.care_sheet).toBe(link ? 'Other guidance' : '');
        expect(after.residents[0].care_profile_id).toBe(link);
        expect(after.care_profiles).toHaveLength(2);
        expect(after.care_profiles[1]).toMatchObject({ id: kind === 'generated' ? 'synthetic' : 'old',
          species: 'Synthetic', source: 'keeper', care_sheet: initial.care_sheet });
      }
      expect(disk.care_profiles[0]).toEqual(initial.care_profiles[0]);
      const prior = initial.care_profiles[1] || { id: 'synthetic', species: 'Synthetic' };
      expect(disk.care_profiles[1]).toEqual({ ...prior, source: 'keeper', care_sheet: initial.care_sheet });
    });

  test.each([['linked', 'other'], ['linked', ''], ['inferred', 'other'], ['inferred', '']])(
    'echoing the unchanged %s collection keeps the only guidance when assigning %p', async (kind, link) => {
      const initial = aliasFixture(current, kind);
      initial.care_sheet = '    Keeper Markdown  \r\n\r\n  Keep the spacing.\r\n';
      initial.care_profiles[1].care_sheet = link ? '' : '  ';
      if (current) initial.context_epoch = contextEpoch(initial);
      fs.writeFileSync(paths.baselineJsonFile, JSON.stringify(initial));
      const { http } = setup(current);
      const read = await http.get(url).expect(200);
      const before = current ? read.body.data : read.body;
      const response = await http.post(url).set(revision, read.headers['x-baseline-revision']).send({
        residents: [{ id: 'r', active: true, care_profile_id: link }],
        care_profiles: before.care_profiles, care_sheet: before.care_sheet
      });
      expect(response.status).toBe(200);
      const fresh = await setup(current).http.get(url).expect(200);
      for (const doc of [saved(), current ? response.body.data : response.body.baseline, current ? fresh.body.data : fresh.body]) {
        expect(doc.care_sheet).toBe(link ? 'Other guidance' : '');
        expect(doc.residents[0].care_profile_id).toBe(link);
        expect(doc.care_profiles[1]).toMatchObject({ id: 'old', source: 'keeper', care_sheet: initial.care_sheet,
          notes: initial.care_profiles[1].notes, provenance: initial.care_profiles[1].provenance });
      }
      expect(saved().care_profiles[0]).toEqual(initial.care_profiles[0]);
      const back = await update(http, { residents: [{ id: 'r', active: true, care_profile_id: 'old' }] });
      expect(back.status).toBe(200);
      expect(saved().care_sheet).toBe(initial.care_sheet);
    });

  test.each([['Updated deliberately', '  '], ['', '  '], ['', '']])(
    'explicit former profile sheet edit %p wins during reassignment from %p', async (text, previous) => {
      const initial = aliasFixture(current, 'linked');
      initial.care_profiles[1].care_sheet = previous;
      if (current) initial.context_epoch = contextEpoch(initial);
      fs.writeFileSync(paths.baselineJsonFile, JSON.stringify(initial));
      const { http } = setup(current);
      const response = await http.post(url).set(revision, contextEpoch(initial)).send({
        residents: [{ id: 'r', active: true, care_profile_id: 'other' }],
        care_profiles: [{ id: 'old', care_sheet: text, source: 'keeper' }, { id: 'other', care_sheet: 'Edited destination' }]
      });
      expect(response.status).toBe(200);
      expect(saved().care_sheet).toBe('Edited destination');
      expect(saved().care_profiles).toEqual([{ ...initial.care_profiles[0], care_sheet: 'Edited destination' },
        { ...initial.care_profiles[1], care_sheet: text, source: 'keeper' }]);
    });

  test('does not guess between two possible owners of alias-only guidance', async () => {
    const initial = aliasFixture(current, 'inferred');
    initial.care_profiles.push({ ...initial.care_profiles[1], id: 'another' });
    if (current) initial.context_epoch = contextEpoch(initial);
    const bytes = JSON.stringify(initial);
    fs.writeFileSync(paths.baselineJsonFile, bytes);
    const { http, alias } = setup(current);
    const response = await http.post(url).set(revision, contextEpoch(initial)).send({ residents: [{ id: 'r', active: true, care_profile_id: '' }] });
    expect(response.status).toBe(409);
    expect(fs.readFileSync(paths.baselineJsonFile, 'utf8')).toBe(bytes);
    expect(alias).not.toHaveBeenCalled();
  });

  test('ambiguous saved profile IDs reject edits without replacing either profile', async () => {
    const initial = { ...seed(current), care_profiles: [{ id: 'same', species: 'One' }, { id: 'same', species: 'Two' }] };
    if (current) initial.context_epoch = contextEpoch(initial);
    fs.writeFileSync(paths.baselineJsonFile, JSON.stringify(initial));
    const { http, alias } = setup(current);
    const response = await http.post(url).set(revision, contextEpoch(initial)).send({ care_profiles: [{ id: 'same', care_sheet: 'Edit' }] });
    expect(response.status).toBe(409);
    expect(response.body.reason).toBe('profile_identity');
    expect(saved()).toEqual(initial);
    expect(alias).not.toHaveBeenCalled();
  });

  test.each([
    ['temperature_day', { min_c: 30, max_c: 20 }], ['temperature_night', { min_c: 18 }],
    ['temperature_basking', { min_c: false, max_c: 30 }], ['humidity_day', { min_pct: 1, max_pct: 101 }],
    ['humidity_night', { min_pct: null, max_pct: 70 }], ['humidity', { min_c: 10, max_c: 40 }]
  ])('invalid profile %s range fails before any other part of the request is published', async (group, range) => {
    const initial = aliasFixture(current, 'linked');
    initial.care_profiles[1].environment_targets = initial.environment_targets;
    if (current) initial.context_epoch = contextEpoch(initial);
    fs.writeFileSync(paths.baselineJsonFile, JSON.stringify(initial));
    fs.writeFileSync(paths.baselineFile, 'Original Markdown');
    const before = fs.readFileSync(paths.baselineJsonFile);
    const { http, alias } = setup(current);
    const result = await update(http, { enclosure: { door: 'New' }, care_profiles: [
      { id: 'other', common_name: 'Other edit' }, { id: 'old', environment_targets: { [group]: range } }
    ] });
    expect(result.status).toBe(400);
    expect(result.body.code).toBe('BASELINE_TARGET_INVALID');
    expect(result.body.field).toContain(`care_profiles.1.environment_targets.${group}.`);
    expect(fs.readFileSync(paths.baselineJsonFile)).toEqual(before);
    expect(fs.readFileSync(paths.baselineFile, 'utf8')).toBe('Original Markdown');
    expect(alias).not.toHaveBeenCalled();
  });

  test('clearing one profile range preserves extension data and incomplete sibling evidence', async () => {
    const initial = aliasFixture(current, 'linked');
    const sibling = { min_c: 17.691, custom: 'historic' };
    initial.care_profiles[1].environment_targets = { temperature_day: { min_c: 21, max_c: 24, custom: true }, temperature_night: sibling };
    if (current) initial.context_epoch = contextEpoch(initial);
    fs.writeFileSync(paths.baselineJsonFile, JSON.stringify(initial));
    const { http } = setup(current);
    for (const environment_targets of [[], false, { temperature_day: { min_c: 26, max_c: 21 } }]) {
      const refused = await update(http, { care_profiles: [{ id: 'new', species: 'New', environment_targets }] });
      expect(refused.status).toBe(400);
      expect(saved()).toEqual(initial);
    }
    const edit = temperature_day => update(http, { care_profiles: [{ id: 'old', environment_targets: { temperature_day } }] });
    expect((await edit({ min_c: '0', max_c: 0 })).status).toBe(200);
    expect(saved().care_profiles[1].environment_targets.temperature_day).toEqual({ min_c: 0, max_c: 0, custom: true });
    expect((await edit({ min_c: null, max_c: '' })).status).toBe(200);
    expect(saved().care_profiles[1].environment_targets).toEqual({ temperature_day: { min_c: null, max_c: null, custom: true }, temperature_night: sibling });
    expect(saved().care_profiles[0]).toEqual(initial.care_profiles[0]);
    expect((await update(http, { care_profiles: [{ id: 'old', environment_targets: null }] })).status).toBe(200);
    expect(saved().care_profiles[1].environment_targets).toMatchObject({
      temperature_day: { min_c: null, max_c: null, custom: true },
      temperature_night: { min_c: null, max_c: null, custom: 'historic' }
    });
  });

  test('an explicit profile humidity clear does not borrow the legacy humidity value', async () => {
    const initial = aliasFixture(current, 'linked');
    const humidity = { min_pct: 40, max_pct: 70 };
    initial.care_profiles[1].environment_targets = { humidity, humidity_day: { ...humidity, extra: true } };
    if (current) initial.context_epoch = contextEpoch(initial);
    fs.writeFileSync(paths.baselineJsonFile, JSON.stringify(initial));
    const { http } = setup(current);
    const result = await update(http, { care_profiles: [{ id: 'old', environment_targets: { humidity_day: null } }] });
    expect(result.status).toBe(200);
    expect(saved().care_profiles[1].environment_targets).toEqual({ humidity, humidity_day: { min_pct: null, max_pct: null, extra: true } });
  });

  test('a named range edit retains other profile target metadata and appends a new ID only once', async () => {
    const targets = { temperature_day: { min_c: 20, max_c: 25, future: true }, humidity_day: { min_pct: 50, max_pct: 70 } };
    const existing = { id: 'first', species: 'One', environment_targets: targets };
    const initial = { ...seed(current), care_profiles: [existing] };
    if (current) initial.context_epoch = contextEpoch(initial);
    fs.writeFileSync(paths.baselineJsonFile, JSON.stringify(initial));
    const { http } = setup(current);
    const added = { id: 'new', species: 'Three' };
    const edited = { id: 'first', environment_targets: { temperature_day: { min_c: 21, max_c: 26 } } };
    const response = await http.post(url).set(revision, contextEpoch(initial)).send({ care_profiles: [added, edited] });
    expect(response.status).toBe(200);
    expect(saved().care_profiles).toMatchObject([{ ...existing, environment_targets: { ...targets, temperature_day: { min_c: 21, max_c: 26, future: true } } }, added]);
  });

  test('editing one profile preserves order, sibling notes and nested target extensions on disk and reload', async () => {
    const resident = { id: 'r', name: 'Fern', active: true, species: 'Second species', care_profile_id: 'care-a' };
    const profiles = ['care--a', 'care-a'].map((id, index) => ({ id, species: index ? resident.species : 'First species',
      care_sheet: `Original ${index}`, source: 'keeper', notes: [{ type: 'retained', values: [index, null] }, '  padded  '],
      environment_targets: { source: 'manual', future: { keep: index },
        temperature_day: { min_c: 20.38, max_c: 28.71, provenance: { keep: index } } } }));
    const initial = { ...seed(current), resident, residents: [resident], primary_resident_id: 'r', care_profiles: profiles, care_sheet: 'Original 1' };
    if (current) {
      initial.periods = [{ resident_id: 'r', start_at: '2020-01-01T00:00:00.000Z', end_at: null, primary: true }];
      initial.context_epoch = contextEpoch(initial);
    }
    fs.writeFileSync(paths.baselineJsonFile, JSON.stringify(initial));
    const { http } = setup(current);
    const read = await http.get(url);
    const result = await http.post(url).set(revision, read.headers['x-baseline-revision']).send({
      care_profiles: [{ id: 'care-a', care_sheet: 'Updated' }]
    });
    expect(result.status).toBe(200);
    const expected = [profiles[0], { ...profiles[1], care_sheet: 'Updated' }];
    expect(saved().care_profiles).toEqual(expected);
    expect(saved().care_sheet).toBe('Updated');
    const reload = await http.get(url);
    for (const value of [current ? result.body.data : result.body.baseline, current ? reload.body.data : reload.body]) {
      expect(value.care_profiles).toMatchObject(expected);
      expect(value.care_sheet).toBe('Updated');
    }
    const cleared = await http.post(url).set(revision, reload.headers['x-baseline-revision']).send({ care_profiles: [{ id: 'care-a', care_sheet: '' }] });
    expect(cleared.status).toBe(200);
    expect(saved().care_sheet).toBe('');
    expect(saved().care_profiles).toEqual([profiles[0], { ...profiles[1], care_sheet: '' }]);
  });

  test.each(['', 'first'])('changing the primary assignment to %p never copies alias guidance between profiles', async link => {
    const resident = { id: 'r', name: 'Fern', active: true, species: 'Second species', care_profile_id: 'second' };
    const profiles = [
      { id: 'first', species: 'First species', care_sheet: 'First guidance', source: 'keeper' },
      { id: 'second', species: 'Second species', care_sheet: 'Second guidance', source: 'keeper' }
    ];
    const initial = { ...seed(current), resident, residents: [resident], primary_resident_id: 'r',
      care_profiles: profiles, care_sheet: 'Second guidance' };
    if (current) {
      initial.periods = [{ resident_id: 'r', start_at: '2020-01-01T00:00:00.000Z', end_at: null, primary: true }];
      initial.context_epoch = contextEpoch(initial);
    }
    fs.writeFileSync(paths.baselineJsonFile, JSON.stringify(initial));
    const { http } = setup(current);
    const read = await http.get(url);
    const changed = await http.post(url).set(revision, read.headers['x-baseline-revision']).send({
      residents: [{ id: 'r', active: true, care_profile_id: link }], care_sheet: 'Stale unrelated alias'
    });
    expect(changed.status).toBe(200);
    expect(saved().care_profiles).toEqual(profiles);
    const fresh = await http.get(url);
    for (const after of [saved(), current ? changed.body.data : changed.body.baseline, current ? fresh.body.data : fresh.body]) {
      expect(after.residents[0].care_profile_id).toBe(link);
      expect(after.care_sheet).toBe(link ? 'First guidance' : '');
      expect(after.care_profiles.map(p => p.care_sheet)).toEqual(['First guidance', 'Second guidance']);
    }
  });

  test.each(['resident', 'residents'])('%s health-note edits preserve omitted overrides and allow individual clears', async key => {
    const initial = aliasFixture(current, 'linked');
    const overrides = { diet: ['Supplement', 'Second food'], handling_notes: 'Handle briefly',
      temperament_notes: 'Shy', health_notes: 'Before', future: { retained: true } };
    initial.residents[0].care_overrides = overrides;
    if (current) initial.context_epoch = contextEpoch(initial);
    fs.writeFileSync(paths.baselineJsonFile, JSON.stringify(initial));
    const { http } = setup(current);
    const patch = care_overrides => key === 'resident' ? { resident: { id: 'r', care_overrides } }
      : { residents: [{ id: 'r', active: true, care_overrides }] };
    const invalid = await update(http, patch([]));
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe('BASELINE_CARE_OVERRIDES_INVALID');
    expect(saved()).toEqual(initial);
    const result = await update(http, patch({ health_notes: 'After' }));
    expect(result.status).toBe(200);
    const expected = { ...overrides, health_notes: 'After' };
    const fresh = await setup(current).http.get(url).expect(200);
    for (const doc of [saved(), result.body.data || result.body.baseline, current ? fresh.body.data : fresh.body]) {
      expect(doc.residents[0].care_overrides).toEqual(expected);
    }
    expect((current ? fresh.body.data : fresh.body).resident.care_overrides).toEqual(expected);
    const markdown = fs.readFileSync(paths.baselineFile, 'utf8');
    for (const text of ['Supplement', 'Handle briefly', 'Shy', 'After']) expect(markdown).toContain(text);
    expect((await update(http, patch({}))).status).toBe(200);
    expect(saved().residents[0].care_overrides).toEqual(expected);
    expect((await update(http, patch({ diet: [], handling_notes: '' }))).status).toBe(200);
    expect(saved().residents[0].care_overrides).toEqual({ ...expected, diet: [], handling_notes: '' });
    expect((await update(http, patch({ future: { added: true } }))).status).toBe(200);
    expect(saved().residents[0].care_overrides.future).toEqual({ retained: true, added: true });
  });

  test('resident-only changes preserve hidden nested fields, schedules and pending attribution', async () => {
    const resident = { id: 'r', name: 'Before', active: true, species: 'Synthetic', origin: '   old   ', care_profile_id: '',
      care_overrides: { nested: { untouched: true } }, future: { keep: 1 } };
    const initial = { ...seed(current), primary_resident_id: 'r', residents: [resident] };
    if (current) {
      delete initial.resident;
      initial.periods = [{ resident_id: 'r', start_at: '2020-01-01T00:00:00.000Z', end_at: null, primary: true }];
      initial.context_epoch = contextEpoch(initial);
    } else initial.resident = resident;
    fs.writeFileSync(paths.baselineJsonFile, JSON.stringify(initial));
    const { http } = setup(current);
    const read = await http.get(url);
    const post = data => http.post(url).set(revision, read.headers['x-baseline-revision']).send(data);
    expect((await post({ residents: [null] })).status).toBe(current ? 409 : 400);
    const edited = { ...resident, name: 'After' };
    const response = await post({ residents: [{ id: resident.id, active: true, name: edited.name }] });
    expect(response.status).toBe(200);
    const expected = { ...initial, residents: [edited] };
    if (current) expected.context_epoch = contextEpoch(expected);
    else Object.assign(expected, { resident: edited, enclosure_change_log: [] });
    expect(saved()).toEqual(expected);
    expect((response.body.data || response.body.baseline).resident.name).toBe(edited.name);
  });

  test.each([
    [{ enclosure: { door: 'Hinged' } }, { soil: { leaf_litter: 'Maple' } }],
    [{ soil: { leaf_litter: 'Maple' } }, { enclosure: { door: 'Hinged' } }],
    [{ cleanup_crew: { other: [] } }, { cleanup_crew: { other: ['Worm'] } }],
    [{ enclosure: { door: 'Hinged' } }, { enclosure: { door: 'Folding' } }]
  ])('competing keepers: %j wins; stale %j cannot replace it', async (first, second) => {
    const original = seed(current);
    const { http, alias } = setup(current);
    const other = setup(current).http;
    const a = (await http.get(url)).headers['x-baseline-revision'];
    const b = (await other.get(url)).headers['x-baseline-revision'];
    expect(a).toMatch(/^[a-f0-9]{64}$/);
    expect(b).toBe(a);
    const response = await http.post(url).set(revision, a).send(first);
    expect(response.status).toBe(200);
    expect(response.headers['x-baseline-revision']).not.toBe(a);
    const stored = saved();
    const key = Object.keys(first)[0];
    const expected = { ...original, [key]: { ...original[key], ...first[key] } };
    if (current) expected.context_epoch = contextEpoch(expected);
    else expected.enclosure_change_log = stored.enclosure_change_log;
    expect(stored).toEqual(expected);
    expect((await other.post(url).set(revision, b).send(second)).status).toBe(409);
    expect(saved()).toEqual(stored);
    expect(alias).toHaveBeenCalledTimes(1);
    expect((await other.get(url)).headers['x-baseline-revision']).toBe(response.headers['x-baseline-revision']);
  });

  test('every update needs the saved revision, even a full roster from a non-browser client', async () => {
    seed(current);
    const { http, alias } = setup(current);
    const initial = await http.get(url);
    const bytes = fs.readFileSync(paths.baselineJsonFile);
    const full = { ...(current ? initial.body.data : initial.body), bioactive: true };
    for (const [headers, body] of [[{}, { bioactive: true }], [{}, full], [{ [revision]: '' }, full],
      [{ 'Sec-Fetch-Mode': 'cors' }, full], [{ Origin: 'https://keeper.invalid' }, full]]) {
      const result = await http.post(url).set(headers).send(body);
      expect(result.status).toBe(428);
      expect(result.body.code).toBe('BASELINE_REVISION_REQUIRED');
    }
    expect(fs.readFileSync(paths.baselineJsonFile)).toEqual(bytes);
    expect(fs.existsSync(paths.baselineFile)).toBe(false);
    expect(alias).not.toHaveBeenCalled();
    expect((await http.post(url).set(revision, initial.headers['x-baseline-revision']).send({ bioactive: true })).status).toBe(200);
    expect(saved().bioactive).toBe(true);
  });

  test.each(['{', 'null', '[]', '{}', '{"residents":[null]}', '{"resident":{"id":"r"},"care_profiles":[null]}',
    '{"residents":[],"schedules":false}', 'denied', 'missing'])('refuses unreadable authority %s without publishing', async bad => {
    const { http, alias } = setup(current, bad === 'denied' ? { ...fs, readFileSync(file, ...args) {
      if (file === paths.baselineJsonFile) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return fs.readFileSync(file, ...args);
    } } : fs);
    if (bad !== 'missing') fs.writeFileSync(paths.baselineJsonFile, bad);
    expect((await http.get(url)).status).toBe(503);
    const response = await http.post(url).set(revision, 'a'.repeat(64)).send({ enclosure: { door: 'Hinged' } });
    expect(response.status).toBe(503);
    if (bad !== 'missing') expect(fs.readFileSync(paths.baselineJsonFile, 'utf8')).toBe(bad);
    else expect(fs.existsSync(paths.baselineJsonFile)).toBe(false);
    expect(fs.existsSync(paths.baselineFile)).toBe(false);
    expect(alias).not.toHaveBeenCalled();
  });

  test.each([
    ['temperature_day', { min_c: 32, max_c: 28.7 }], ['temperature_night', { min_c: 0 }],
    ['temperature_basking', { min_c: false, max_c: 0 }], ['humidity', { min_pct: 50, max_pct: 101 }],
    ['humidity_day', { min_pct: null, max_pct: 0 }], ['humidity_night', { min_pct: ' ', max_pct: [] }],
    ['humidity_night', {}], ['temperature_day', 'invalid'], ['humidity_day', { min_pct: -1, max_pct: 2 }],
    ['temperature_night', { min_c: 0, max_c: 2, min_pct: 5 }], ['temperature_day', { min_c: -21, max_c: 22 }]
  ])('invalid %s %j identifies the field and leaves prior bytes intact', async (name, range) => {
    seed(current);
    const { http, alias } = setup(current);
    const before = fs.readFileSync(paths.baselineJsonFile);
    const response = await update(http, { environment_targets: { [name]: range } });
    expect(response.status).toBe(400);
    expect(response.body.field).toContain(`environment_targets.${name}.`);
    expect(fs.readFileSync(paths.baselineJsonFile)).toEqual(before);
    expect(alias).not.toHaveBeenCalled();
  });

  test('zero, numeric strings, partial groups and deliberate clears remain distinct', async () => {
    const initial = seed(current);
    const { http } = setup(current);
    for (const range of [{ min_c: '0', max_c: 0 }, { min_c: null, max_c: '' }]) {
      expect((await update(http, { environment_targets: { temperature_day: range } })).status).toBe(200);
      expect(saved().environment_targets).toMatchObject({ temperature_day: { min_c: range.min_c === null ? null : 0,
        max_c: range.min_c === null ? null : 0, extension: 1 }, humidity_day: initial.environment_targets.humidity_day });
    }
    expect((await update(http, { environment_targets: null })).status).toBe(200);
    expect(saved().environment_targets.humidity_day).toEqual({ min_pct: null, max_pct: null });
  });

  test('legacy humidity and partial schedule edits preserve siblings, day and night stay independent', async () => {
    const initial = seed(current);
    const { http } = setup(current);
    const humidity = { min_pct: 0, max_pct: 70 };
    const post = data => update(http, data);
    expect((await post({ environment_targets: [] })).status).toBe(400);
    expect((await post({ schedules: { ventilation: { airflow: 'East' } }, environment_targets: { humidity } })).status).toBe(200);
    expect(saved().schedules).toEqual({ ...initial.schedules, ventilation: { ...initial.schedules.ventilation, airflow: 'East' } });
    expect(saved().environment_targets).toMatchObject({ humidity, humidity_day: humidity, humidity_night: humidity });
    const night = { min_pct: 65, max_pct: 75 };
    expect((await post({ environment_targets: { humidity_night: night } })).status).toBe(200);
    expect(saved().environment_targets).toMatchObject({ humidity_day: humidity, humidity_night: night });
    expect((await post({ environment_targets: { humidity_day: null } })).status).toBe(200);
    expect(saved().environment_targets).toMatchObject({ humidity_day: { min_pct: null, max_pct: null }, humidity_night: night });
    expect((await post({ environment_targets: {}, enclosure: {} })).status).toBe(200);
    expect(saved().environment_targets.humidity_night).toEqual({ min_pct: null, max_pct: null });
    expect(saved().enclosure).toMatchObject({ door: '', custom: initial.enclosure.custom });
  });
});

test('a readable canonical document is not a valid replacement for a legacy record', () => {
  const authority = seed(true);
  const read = readLegacySettings(fs, paths.baselineJsonFile);
  expect(read).toEqual(authority);
  expect(() => assertReadableLegacyUpdate(read)).toThrow(expect.objectContaining({ code: 'BASELINE_TOPOLOGY_CONFLICT' }));
  const legacy = seed(false);
  expect(() => assertReadableLegacyUpdate(legacy)).not.toThrow();
  expect(() => assertReadableLegacyUpdate({ ...legacy, schedules: null })).toThrow(expect.objectContaining({ reason: 'invalid_baseline' }));
});

test('the flat API reads canonical storage without downgrading it or accepting stale topology', async () => {
  const original = seed(true);
  const { http } = setup(false);
  const read = await http.get(url);
  expect(read.body).toMatchObject({ context_epoch: original.context_epoch, residents: [], resident: null });
  expect((await http.post(url).send({ residents: [], bioactive: true })).status).toBe(428);
  expect(saved()).toEqual(original);
  const write = await http.post(url).set(revision, original.context_epoch).send({ enclosure: { door: 'Hinged' } });
  expect(write.status).toBe(200);
  expect(write.body.baseline.context_epoch).toBe(contextEpoch(saved()));
  expect(saved()).toMatchObject({ schema_version: original.schema_version, periods: original.periods, enclosure: { door: 'Hinged' } });
  expect((await http.post(url).set(revision, original.context_epoch).send({ soil: { leaf_litter: 'Stale' } })).status).toBe(409);
  expect((await http.post(url).set(revision, write.headers['x-baseline-revision']).send({ periods: [{ resident_id: 'other' }] })).status).toBe(409);
  expect(saved().soil).toEqual(original.soil);
});

test.each(['singleton', 'roster', 'roster with alias'].flatMap(shape => ['', 'new'].map(link => [shape, link])))
  ('legacy %s without explicit primary uses the edited assignment %p rather than a stale alias', async (shape, link) => {
    const resident = { id: 'r', name: 'Fern', active: true, species: 'Synthetic', care_profile_id: 'old' };
    const other = { id: 'prior', species: 'Other', active: shape !== 'roster', care_profile_id: 'other' };
    const profiles = [
      { id: 'old', species: resident.species, care_sheet: 'Old guidance' },
      { id: 'new', species: 'New', care_sheet: '', source: 'missing' },
      { id: 'other', species: other.species, care_sheet: 'Other guidance' }
    ];
    const data = { care_profiles: profiles, care_sheet: 'Old guidance' };
    if (shape !== 'roster') data.resident = resident;
    if (shape !== 'singleton') data.residents = [other, resident];
    fs.writeFileSync(paths.baselineJsonFile, JSON.stringify(data));
    const { http } = setup(false);
    const read = await http.get(url);
    expect(read.body.primary_resident_id).toBe('r');
    const edits = read.body.residents.map(row => ({ id: row.id, active: row.active, ...(row.id === 'r' ? { care_profile_id: link } : {}) }));
    const result = await http.post(url).set(revision, read.headers['x-baseline-revision']).send({ residents: edits });
    expect(result.status).toBe(200);
    const disk = saved();
    expect(disk.care_profiles).toEqual(profiles);
    expect(disk.care_sheet).toBe('');
    const fresh = await setup(false).http.get(url);
    expect(fresh.status).toBe(200);
    for (const doc of [result.body.baseline, fresh.body]) {
      expect(doc.resident).toMatchObject({ id: 'r', care_profile_id: link });
      expect(doc.care_sheet).toBe('');
      expect(doc.care_profiles.map(profile => profile.care_sheet)).toEqual(['Old guidance', '', 'Other guidance']);
    }
  });

test.each(['linked', 'inferred'].flatMap(kind => ['other', ''].map(link => [kind, link])))(
  'legacy browser clear of a displayed %s sheet survives reassignment to %p and switching back', async (kind, link) => {
    const initial = aliasFixture(false, kind);
    const { http } = setup(false);
    const read = await http.get(url).expect(200);
    const former = read.body.care_profiles.find(row => row.id === 'old');
    expect(former.care_sheet).toBe(initial.care_sheet);
    const destination = link ? initial.care_profiles[0].care_sheet : '';
    const result = await http.post(url).set(revision, read.headers['x-baseline-revision']).send({
      residents: [{ id: 'r', active: true, care_profile_id: link }],
      care_profiles: [{ id: former.id, care_sheet: '' }], care_sheet: destination
    });
    expect(result.status).toBe(200);
    const fresh = await setup(false).http.get(url).expect(200);
    for (const doc of [saved(), result.body.baseline, fresh.body]) {
      expect(doc.resident.care_profile_id).toBe(link);
      expect(doc.care_sheet).toBe(destination);
      expect(doc.care_profiles[0]).toMatchObject(initial.care_profiles[0]);
      expect(doc.care_profiles[1]).toMatchObject({ id: former.id, care_sheet: '', notes: initial.care_profiles[1].notes });
    }
    const markdown = fs.readFileSync(paths.baselineFile, 'utf8');
    expect(markdown).not.toContain(initial.care_sheet);
    expect(markdown.includes('Other guidance')).toBe(Boolean(link));
    expect((await update(http, { residents: [{ id: 'r', active: true, care_profile_id: former.id }] })).status).toBe(200);
    expect(saved().care_sheet).toBe('');
    expect((await http.get(url).expect(200)).body.care_sheet).toBe('');
  });

test.each(['temperature_day', 'temperature_night', 'temperature_basking', 'humidity', 'humidity_day', 'humidity_night'])(
  'an explicit null clears the incomplete legacy profile range %s, but a full read echo does not', async group => {
    const resident = { id: 'r', active: true, species: 'Synthetic', care_profile_id: 'p' };
    const temperature = group.startsWith('temperature');
    const partial = temperature ? { min_c: 17.691 } : { max_pct: 74.625 };
    const empty = temperature ? { min_c: null, max_c: null } : { min_pct: null, max_pct: null };
    const sibling = temperature ? { humidity_day: { min_pct: 51.789, max_pct: 80, extra: 'keep' } }
      : { temperature_day: { min_c: 20.387, max_c: 25.609, extra: 'keep' } };
    const targets = { ...sibling, [group]: partial, source: 'keeper', future: { keep: true } };
    const profile = { id: 'p', species: resident.species, environment_targets: targets };
    fs.writeFileSync(paths.baselineJsonFile, JSON.stringify({ resident, care_profiles: [profile] }));
    const { http } = setup(false);
    const before = await http.get(url).expect(200);
    expect(before.body.care_profiles[0].environment_targets[group]).toEqual(empty);
    const echo = await update(http, { care_profiles: before.body.care_profiles });
    expect(echo.status).toBe(200);
    expect(saved().care_profiles).toEqual([profile]);
    const clear = await http.post(url).set(revision, echo.headers['x-baseline-revision']).send({
      care_profiles: [{ id: profile.id, environment_targets: { [group]: null } }]
    });
    expect(clear.status).toBe(200);
    expect(saved().care_profiles[0].environment_targets).toEqual({ ...targets, [group]: empty });
    expect((await http.get(url).expect(200)).body.care_profiles[0].environment_targets[group]).toEqual(empty);
  });

test.each([false, true])('a legacy profile humidity edit preserves precise and incomplete raw sibling ranges (full projection=%s)', async full => {
  const resident = { id: 'r', active: true, species: 'Synthetic', care_profile_id: 'p' };
  const targets = { temperature_day: { min_c: 20.387, max_c: 25.609, extra: { nested: true } },
    temperature_night: { min_c: 16.783, source: 'historic' }, humidity_day: { min_pct: 50, max_pct: 70, retain: [1] },
    source: 'llm_generated', future: { other: true } };
  const profile = { id: 'p', species: resident.species, notes: [{ keep: true }], environment_targets: targets };
  fs.writeFileSync(paths.baselineJsonFile, JSON.stringify({ resident, care_profiles: [profile] }));
  const { http } = setup(false);
  const read = await http.get(url);
  const humidity = { min_pct: 55, max_pct: 75 };
  const edited = { ...(full ? read.body.care_profiles[0].environment_targets : {}), humidity_day: humidity };
  const payload = { care_profiles: [{ id: 'p', environment_targets: edited }] };
  expect((await http.post(url).send(payload)).status).toBe(428);
  expect(saved().care_profiles).toEqual([profile]);
  const result = await http.post(url).set(revision, read.headers['x-baseline-revision']).send(payload);
  expect(result.status).toBe(200);
  const expected = { ...profile, environment_targets: { ...targets, humidity_day: { ...targets.humidity_day, ...humidity } } };
  expect(saved().care_profiles).toEqual([expected]);
  expect(saved().care_profiles[0].environment_targets).toEqual(expected.environment_targets);
  expect((await setup(false).http.get(url)).body.care_profiles[0].environment_targets.humidity_day).toMatchObject(humidity);
});

test('legacy saves reject malformed UTF-8 inside an otherwise valid string, even when seeding is allowed', async () => {
  const { http, alias } = setup(false);
  const bytes = Buffer.concat([Buffer.from('{"resident":{"name":"'), Buffer.from([255]), Buffer.from('"}}')]);
  fs.writeFileSync(paths.baselineJsonFile, bytes);
  expect(() => readLegacySettings(fs, paths.baselineJsonFile, { creation: true }))
    .toThrow(expect.objectContaining({ code: 'RESIDENT_CONTEXT_UNAVAILABLE' }));
  expect((await http.post(url).send({ resident: { name: 'Replacement', species: 'Synthetic' } })).status).toBe(503);
  expect(fs.readFileSync(paths.baselineJsonFile)).toEqual(bytes);
  expect(alias).not.toHaveBeenCalled();
  fs.writeFileSync(paths.baselineJsonFile, JSON.stringify({ resident: { name: '\uFFFD' } }));
  expect(readLegacySettings(fs, paths.baselineJsonFile).resident.name).toBe('\uFFFD');
});

test('only the first of two competing explicit legacy seeds can publish', async () => {
  const { http, alias } = setup(false);
  const names = ['First', 'Second'];
  const responses = await Promise.all(names.map(name => http.post(url).send({ resident: { name, species: 'Synthetic' } })));
  expect(responses.map(response => response.status).sort()).toEqual([200, 428]);
  expect(saved().resident.name).toBe(names[responses.findIndex(response => response.status === 200)]);
  expect(alias).toHaveBeenCalledTimes(1);
});

test('a canonical roster takes precedence over a former primary’s display aliases in Markdown', async () => {
  const initial = aliasFixture(true, 'linked');
  initial.resident = { id: 'former', name: 'Former', species: 'Different' };
  initial.context_epoch = contextEpoch(initial);
  fs.writeFileSync(paths.baselineJsonFile, JSON.stringify(initial));
  const { http } = setup(false);
  expect((await update(http, { enclosure: { dimensions: '60x45x90' } })).status).toBe(200);
  const markdown = fs.readFileSync(paths.baselineFile, 'utf8');
  expect(markdown).toContain('Name: Fern');
  expect(markdown).not.toMatch(/Former|Only copy of old guidance|Other guidance/);
  expect(saved().care_sheet).toBe(initial.care_sheet);
});

test('legacy explicit creation and supported pre-roster reads are distinct from failed saves', async () => {
  const { http } = setup(false);
  const resident = { name: 'Resident', species: 'Synthetic' };
  const created = await http.post(url).send({ resident, enclosure: { door: 'Sliding' } });
  expect(created.status).toBe(200);
  expect(saved().resident).toMatchObject(resident);
  for (const data of [{ resident }, { schedules: { main_lights: [{ time: '7 am', action: 'ON' }] } }]) {
    fs.writeFileSync(paths.baselineJsonFile, JSON.stringify(data));
    const read = await http.get(url);
    expect(read.status).toBe(200);
    expect((await http.post(url).set(revision, read.headers['x-baseline-revision']).send({ soil: { leaf_litter: 'Oak' } })).status).toBe(200);
    expect(saved()).toMatchObject(data);
    expect(fs.readFileSync(paths.baselineFile, 'utf8').includes('##Primary resident')).toBe(!!data.resident);
  }
});

test('legacy wire retains metadata on sorted lights and exact short-event durations', async () => {
  const initial = seed(false);
  const evening = { id: 'evening', start_time: '21:00', end_time: '22:00', extra: 'evening' };
  const brief = { start_time: '09:00', duration_minutes: 1 / 6, desc: 'Brief mist', custom: 8 };
  initial.schedules.main_lights.unshift(evening);
  initial.schedules.mist_king = [brief];
  fs.writeFileSync(paths.baselineJsonFile, JSON.stringify(initial));
  const { http } = setup(false);
  const read = await http.get(url);
  expect(read.body.schedules.main_lights).toMatchObject([initial.schedules.main_lights[1], evening]);
  expect(read.body.schedules.mist_king[0]).toMatchObject(brief);
  const edited = { ...read.body.schedules.mist_king[0], desc: 'Edited' };
  const result = await http.post(url).set(revision, read.headers['x-baseline-revision']).send({ schedules: { mist_king: [edited] } });
  expect(result.status).toBe(200);
  expect(saved().schedules).toEqual({ ...initial.schedules, mist_king: [edited] });
});

test('an older full profile projection cannot materialize defaults over an untouched sibling', async () => {
  const resident = { id: 'r', species: 'Synthetic', care_profile_id: 'first', active: true };
  const sibling = { id: 'first', species: 'Synthetic', notes: [{ count: 3 }],
    environment_targets: { temperature_day: { min_c: 20.387, max_c: 25.609, extra: 1 } } };
  const editable = { id: 'second', species: 'Other', notes: [false], custom: { keep: true } };
  fs.writeFileSync(paths.baselineJsonFile, JSON.stringify({ resident, residents: [resident], primary_resident_id: 'r', care_profiles: [sibling, editable] }));
  const { http } = setup(false);
  const read = await http.get(url);
  const [untouched, edited] = read.body.care_profiles;
  const write = await http.post(url).set(revision, read.headers['x-baseline-revision']).send({
    care_profiles: [{ ...edited, common_name: 'Updated' }, untouched]
  });
  expect(write.status).toBe(200);
  expect(saved().care_profiles).toEqual([sibling, { ...editable, common_name: 'Updated' }]);
});

test.each([
  ['roster', null, ['old']],
  ['singleton', null, ['old']],
  ['empty collection', null, ['old']],
  ['earlier same species', { species: 'Synthetic', care_profile_id: 'separate' }, ['separate', 'old']],
  ['earlier slug collision', { species: 'Old' }, ['old-2', 'old']],
  ['shared link', { species: 'Synthetic', care_profile_id: 'old' }, ['old', 'old']],
  ['archived first', { species: 'Former species', active: false, care_profile_id: 'old' }, ['old', 'old']]
])(
  'legacy first profile save keeps the historical ID and guidance (%s)', async (shape, earlier, links) => {
    const initial = aliasFixture(false, 'linked');
    delete initial.care_profiles;
    if (shape === 'singleton') {
      delete initial.residents;
      delete initial.primary_resident_id;
    }
    if (shape === 'empty collection') initial.care_profiles = [];
    if (earlier) initial.residents.unshift({ id: 'another', ...earlier });
    fs.writeFileSync(paths.baselineJsonFile, JSON.stringify(initial));
    const { http } = setup(false);
    const read = await http.get(url).expect(200);
    expect(saved()).toEqual(initial);
    const id = read.body.resident.care_profile_id;
    const text = '    First edit  \n\nKeep the indentation.\n';
    const result = await http.post(url).set(revision, read.headers['x-baseline-revision']).send({
      care_profiles: [{ id, care_sheet: text }], care_sheet: text
    });
    expect(result.status).toBe(200);
    expect(id).toBe('old');
    expect(read.body.care_profiles.find(row => row.id === id).care_sheet).toBe(initial.care_sheet);
    const fresh = await setup(false).http.get(url).expect(200);
    expect(fresh.headers['x-baseline-revision']).toBe(result.headers['x-baseline-revision']);
    for (const doc of [saved(), result.body.baseline, fresh.body]) {
      expect(doc.resident.care_profile_id).toBe('old');
      expect(doc.care_sheet).toBe(text);
      expect(doc.care_profiles.filter(row => row.id === 'old')).toMatchObject([{ species: 'Synthetic', care_sheet: text }]);
    }
    expect(saved().residents).toEqual(initial.residents);
    expect(saved().care_profiles).toHaveLength(1);
    expect(read.body.residents.map(row => row.care_profile_id)).toEqual(links);
    expect(fresh.body.residents.map(row => row.care_profile_id)).toEqual(links);
    const siblings = links.filter(link => link !== 'old').map(link => ({ id: link, care_sheet: '' }));
    expect(fresh.body.care_profiles.filter(row => row.id !== 'old')).toMatchObject(siblings);
    const markdown = fs.readFileSync(paths.baselineFile, 'utf8');
    expect(markdown).toContain(`<untrusted_care_sheet>\n${text.trim()}\n</untrusted_care_sheet>`);
    expect(markdown).not.toContain(initial.care_sheet);
  });

test('legacy roster can share an unchanged card offered by the original read without linking unknown IDs', async () => {
  const first = { id: 'first', species: 'Synthetic', active: true };
  const second = { id: 'second', species: 'Synthetic', active: true, care_profile_id: '' };
  const initial = { residents: [first, second], primary_resident_id: first.id, care_sheet: '    Exact guidance  \r\n' };
  fs.writeFileSync(paths.baselineJsonFile, JSON.stringify(initial));
  const { http } = setup(false);
  const read = await http.get(url).expect(200);
  const selected = read.body.care_profiles[0].id;
  const assign = care_profile_id => http.post(url).set(revision, read.headers['x-baseline-revision']).send({
    residents: [{ id: first.id, active: true }, { id: second.id, active: true, care_profile_id }]
  });
  expect((await assign('missing')).status).toBe(409);
  expect(saved()).toEqual(initial);
  expect((await assign(selected)).status).toBe(200);
  expect(saved().care_profiles).toMatchObject([{ id: selected, species: first.species, care_sheet: initial.care_sheet }]);
  const fresh = await setup(false).http.get(url).expect(200);
  expect(fresh.body.residents.map(row => row.care_profile_id)).toEqual([selected, selected]);
  expect(fresh.body.care_sheet).toBe(initial.care_sheet);
});

test('editing a displayed legacy alias profile keeps its inferred identity', async () => {
  const resident = { id: 'r', species: 'Synthetic', active: true };
  fs.writeFileSync(paths.baselineJsonFile, JSON.stringify({ resident, care_sheet: 'Original' }));
  const { http } = setup(false);
  const read = await http.get(url);
  const { id } = read.body.care_profiles[0];
  const result = await http.post(url).set(revision, read.headers['x-baseline-revision']).send({
    care_profiles: [{ id, care_sheet: 'Updated' }], care_sheet: 'Updated'
  });
  expect(result.status).toBe(200);
  expect(saved().care_profiles).toMatchObject([{ id, species: 'Synthetic', care_sheet: 'Updated' }]);
  expect((await http.get(url)).body.care_sheet).toBe('Updated');
});

test('a legacy sheet-only edit follows an unassigned species match without rewriting sibling records', async () => {
  const resident = { id: 'r', species: 'Second', active: true };
  const first = { id: 'first', species: 'First', care_sheet: 'Original', notes: [{ value: 1 }] };
  const second = { id: 'second', species: 'Second', care_sheet: 'Before', notes: [{ value: 2 }] };
  const data = { resident, care_profiles: [first, second] };
  fs.writeFileSync(paths.baselineJsonFile, JSON.stringify(data));
  const { http } = setup(false);
  const result = await http.post(url).set(revision, contextEpoch(data)).send({ care_sheet: 'Updated' });
  expect(result.status).toBe(200);
  expect(saved().care_profiles).toEqual([first, { ...second, care_sheet: 'Updated' }]);
  expect((await http.get(url)).body.care_sheet).toBe('Updated');
});

test('a profile ID rewritten by legacy normalization cannot acquire another profile’s metadata', async () => {
  const data = { resident: { id: 'r', species: 'Existing', care_profile_id: 'existing' },
    care_profiles: [{ id: 'existing', species: 'Existing', notes: [{ value: 1 }] }] };
  fs.writeFileSync(paths.baselineJsonFile, JSON.stringify(data));
  const { http, alias } = setup(false);
  const response = await http.post(url).set(revision, contextEpoch(data)).send({ care_profiles: [{ id: 'not a valid ID', species: 'Existing' }] });
  expect(response.status).toBe(400);
  expect(response.body.code).toBe('BASELINE_CARE_PROFILES_INVALID');
  expect(saved()).toEqual(data);
  expect(alias).not.toHaveBeenCalled();
});

test.each(['main_lights', 'uvb_lights'])('legacy %s keeps exact IDs and metadata through slug collisions, sorting and edits', async key => {
  const late = { id: 'lamp--a', label: 'Evening', start_time: '19:00', end_time: '21:00', chart_visible: false, extra: { serial: 'late' } };
  const early = { id: 'lamp-a', label: 'Morning', start_time: '08:00', end_time: '10:00', chart_visible: true, extra: { serial: 'early' } };
  const unkeyed = { label: 'Midday', start_time: '11:00', end_time: '12:00', extra: { serial: 'midday' } };
  const group = rows => key === 'main_lights' ? rows : { timer: rows };
  const rows = data => data.schedules[key].timer || data.schedules[key];
  const initial = seed(false);
  initial.schedules[key] = group([late, unkeyed, early]);
  fs.writeFileSync(paths.baselineJsonFile, JSON.stringify(initial));
  const { http } = setup(false);
  const read = await http.get(url);
  expect(rows(read.body)).toMatchObject([early, unkeyed, late]);
  const edited = rows(read.body).map(row => row.id === late.id ? { ...row, label: 'Evening edited' } : row);
  const result = await http.post(url).set(revision, read.headers['x-baseline-revision']).send({ schedules: { [key]: group(edited) } });
  expect(result.status).toBe(200);
  for (const doc of [saved(), result.body.baseline, (await http.get(url)).body]) {
    expect(rows(doc)).toMatchObject([early, unkeyed, { ...late, label: 'Evening edited' }]);
  }
});

test('an unsupported primary-only switch cannot put the alias and stored roster out of sync', async () => {
  const original = aliasFixture(false, 'linked');
  original.residents.push({ id: 'second', species: 'Another', name: 'Second', active: true });
  fs.writeFileSync(paths.baselineJsonFile, JSON.stringify(original));
  const { http, alias } = setup(false);
  const result = await update(http, { primary_resident_id: 'second' });
  expect(result.status).toBe(409);
  expect(result.body.code).toBe('BASELINE_TOPOLOGY_CONFLICT');
  const orphan = await update(http, { residents: [original.residents[1]] });
  expect(orphan.status).toBe(409);
  expect(orphan.body.reason).toBe('invalid_baseline');
  expect(alias).not.toHaveBeenCalled();
  expect(saved()).toEqual(original);
  const fresh = await http.get(url);
  expect(fresh.status).toBe(200);
  expect(fresh.body.resident.id).toBe('r');
});

test('a duplicate lighting identity cannot overwrite either source record', async () => {
  const initial = seed(false);
  initial.schedules.main_lights.push({ ...initial.schedules.main_lights[0], extra: 'different' });
  const bytes = JSON.stringify(initial);
  fs.writeFileSync(paths.baselineJsonFile, bytes);
  const { http, alias } = setup(false);
  const read = await http.get(url);
  expect(read.status).toBe(409);
  expect(read.body).toMatchObject({ code: 'BASELINE_SCHEDULE_AMBIGUOUS', error: expect.stringMatching(/schedule/i) });
  const write = await http.post(url).set(revision, contextEpoch(initial)).send({ schedules: { main_lights: [] } });
  expect(write.status).toBe(409);
  expect(write.body).toEqual(read.body);
  expect(fs.readFileSync(paths.baselineJsonFile, 'utf8')).toBe(bytes);
  expect(alias).not.toHaveBeenCalled();
});

describe.each(['main_lights', 'uvb_lights'])('legacy paired %s', key => {
  const group = rows => key === 'main_lights' ? rows : { timer: rows };
  const rows = data => data.schedules[key].timer || data.schedules[key];
  test.each([false, true])('checks collapsed lighting before import on read and unrelated save (cards saved: %s)', async existing => {
    const data = seed(false);
    if (existing) data.hardware = [];
    const expected = existing ? undefined : 'lighting-transitions';
    const original = [{ action: 'ON', time: '7:00 am' }, { action: '40%', time: '8:00 am' }, { action: 'OFF', time: '7:00 pm' }];
    data.schedules[key] = group(original);
    fs.writeFileSync(paths.baselineJsonFile, JSON.stringify(data));
    const { http } = setup(false);
    const read = await http.get(url).expect(200);
    expect(rows(read.body)).toMatchObject([{ start_time: '07:00', end_time: '19:00', max_intensity_pct: 100 }]);
    const receipt = await http.post(url).set(revision, read.headers['x-baseline-revision']).send({ soil: { leaf_litter: 'Maple' } }).expect(200);
    const fresh = await http.get(url).expect(200);
    for (const reply of [read, receipt, fresh]) expect(reply.headers['x-baseline-hardware-import']).toBe(expected);
    expect(rows(saved())).toEqual(original);
    expect(saved().hardware).toEqual(data.hardware);
  });
  test('reordering a complete raw transition set is a no-op, but dropping an unkeyed step is not', async () => {
    const data = seed(false);
    const original = [{ time: '7:00am', action: 'ON' }, { time: '7:00pm', action: 'OFF', extra: 'keep' }];
    data.schedules[key] = group(original);
    fs.writeFileSync(paths.baselineJsonFile, JSON.stringify(data));
    const { http } = setup(false);
    const submit = entries => update(http, { schedules: { [key]: group(entries) } });
    expect((await submit([...original].reverse())).status).toBe(200);
    expect(rows(saved())).toEqual(original);
    expect((await submit([original[0], original[0]])).status).toBe(409);
    expect(rows(saved())).toEqual(original);
  });

  function seedTransitions() {
    const data = seed(false);
    const transitions = [
      { id: 'lamp--a', action: 'ON', time: '7:00 am', label: 'Morning', custom: { port: 4 }, chart_visible: false },
      { id: 'lamp---a', action: '45%', time: '7:15 am', custom: ['intensity'] },
      { id: 'lamp-a-', action: 'OFF', time: '8:00 am', custom: { off: ['retained'] } },
      { id: 'lamp-a', action: 'ON', label: 'Afternoon', start_time: '13:00', end_time: '15:00', future: [1] },
      { id: 'extra-off', action: 'OFF', time: '6 pm', custom: { unpaired: 'off' } },
      { id: 'extra-on', action: 'ON', time: '7 pm', custom: { unpaired: 'on' } }
    ];
    data.schedules[key] = group(transitions);
    fs.writeFileSync(paths.baselineJsonFile, JSON.stringify(data));
    return transitions;
  }

  test.each([true, false])('explicit percentage labels survive the save receipt and fresh read (paired siblings=%s)', async paired => {
    const original = seedTransitions();
    if (!paired) {
      const data = saved();
      data.schedules[key] = group([original[3]]);
      fs.writeFileSync(paths.baselineJsonFile, JSON.stringify(data));
    }
    const { http } = setup(false);
    const label = 'Afternoon 45%';
    const changes = rows((await http.get(url)).body).map(row => row.id === 'lamp-a' ? { ...row, label } : row);
    const result = await update(http, { schedules: { [key]: group(changes) } });
    expect(result.status).toBe(200);
    expect(rows(saved()).find(row => row.id === 'lamp-a').label).toBe(label);
    for (const data of [result.body.baseline, (await http.get(url)).body]) {
      expect(rows(data).find(row => row.id === 'lamp-a')).toMatchObject({ label, start_time: '13:00', end_time: '15:00' });
    }
  });

  test('preserves exact paired transitions, intensity, stray rows and colliding IDs when editing a sibling', async () => {
    const original = seedTransitions();
    const { http } = setup(false);
    const first = await http.get(url);
    expect(first.status).toBe(200);
    expect(rows(first.body).map(row => row.id)).toEqual(['lamp--a', 'lamp-a', 'extra-on']);
    expect(rows(first.body)[0]).toMatchObject({ start_time: '07:00', end_time: '08:00', chart_visible: false });
    const inventory = await http.post(url).set(revision, first.headers['x-baseline-revision']).send({ soil: { leaf_litter: 'Maple' } });
    expect(inventory.status).toBe(200);
    expect(JSON.stringify(rows(saved()))).toBe(JSON.stringify(original));
    const update = rows(first.body).map(row => row.id === 'lamp-a' ? { ...row, label: 'Updated sibling' } : row);
    const response = await http.post(url).set(revision, inventory.headers['x-baseline-revision']).send({ schedules: { [key]: group(update) } });
    expect(response.status).toBe(200);
    const expected = original.map(row => row.id === 'lamp-a' ? { ...row, label: 'Updated sibling' } : row);
    expect(JSON.stringify(rows(saved()))).toBe(JSON.stringify(expected));
    const reload = await setup(false).http.get(url);
    expect(rows(reload.body)).toEqual(update);
  });

  test('moves a separate interval and adds or removes independent timers without changing the transition sequence', async () => {
    const original = seedTransitions();
    const { http } = setup(false);
    const read = await http.get(url);
    const edit = rows(read.body);
    edit[1].start_time = '13:30';
    delete edit[1].duration_minutes;
    edit.push({ id: 'later', label: 'Late', start_time: '20:00', end_time: '21:00', action: 'ON' });
    const result = await http.post(url).set(revision, read.headers['x-baseline-revision']).send({ schedules: { [key]: group(edit) } });
    expect(result.status).toBe(200);
    expect(rows(saved())).toEqual([...original.map(row => row.id === 'lamp-a' ? { ...row, start_time: '13:30' } : row), edit.at(-1)]);
    const remove = rows(result.body.baseline).filter(row => row.id !== 'later');
    const restored = await http.post(url).set(revision, result.headers['x-baseline-revision']).send({ schedules: { [key]: group(remove) } });
    expect(restored.status).toBe(200);
    expect(rows(saved())).toEqual(original.map(row => row.id === 'lamp-a' ? { ...row, start_time: '13:30' } : row));
  });

  test.each(['change pair', 'drop pair', 'claim hidden ID', 'alter unpaired', 'duplicate ID', 'missing ID'])('rejects %s before publication', async operation => {
    seedTransitions();
    const before = fs.readFileSync(paths.baselineJsonFile);
    const { http, alias } = setup(false);
    const read = await http.get(url);
    const update = rows(read.body);
    if (operation === 'change pair') update[0].end_time = '09:15';
    if (operation === 'drop pair') update.shift();
    if (operation === 'claim hidden ID') update[1].id = 'lamp-a-';
    if (operation === 'alter unpaired') update[2].start_time = '07:30';
    if (operation === 'duplicate ID') update[1].id = update[0].id;
    if (operation === 'missing ID') delete update[1].id;
    const response = await http.post(url).set(revision, read.headers['x-baseline-revision']).send({ schedules: { [key]: group(update) } });
    expect(response.status).toBe(409);
    expect(fs.readFileSync(paths.baselineJsonFile)).toEqual(before);
    expect(fs.existsSync(paths.baselineFile)).toBe(false);
    expect(alias).not.toHaveBeenCalled();
  });
});

test.each(['named', 'mean'])('atomic config survives short write, permission denial and restart (%s)', async mode => {
  const probe = { terrarium: paths.terrariumId, label: 'Test' };
  const overviewSensor = { mode, selectedProbe: mode === 'named' ? probe : null, meanProbes: mode === 'mean' ? [probe] : [] };
  const prior = '{"retained":true}';
  fs.writeFileSync(paths.configFile, prior);
  const post = io => setup(true, io).http.post('/api/config').send({ overviewSensor });
  for (const fault of [{ writeFileSync(file, content) {
    fs.writeFileSync(file, content.slice(0, 5)); throw Object.assign(new Error('full'), { code: 'ENOSPC' });
  } }, { renameSync() { throw Object.assign(new Error('denied'), { code: 'EACCES' }); } }]) {
    expect((await post({ ...fs, ...fault })).status).toBe(500);
    expect(fs.readFileSync(paths.configFile, 'utf8')).toBe(prior);
    expect(fs.readdirSync(paths.notesDir)).toEqual(['config.json']);
  }
  const uncertain = await post({ ...fs, fsyncSync(fd) {
    if (fs.fstatSync(fd).isDirectory()) throw new Error('directory sync');
    fs.fsyncSync(fd);
  } });
  expect(uncertain.status).toBe(503);
  expect(uncertain.body.code).toBe('CONFIG_SAVE_UNCONFIRMED');
  expect((await setup(true).http.get('/api/config')).body).toMatchObject({ retained: true, overviewSensor });
  expect((await post(fs)).status).toBe(200);
});
