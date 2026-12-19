'use strict';

const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');
const { createBaselineRouter } = require('../routes/baseline');
const { createBaselineService } = require('../lib/services/baseline');
const { createCareService } = require('../lib/services/care');
const { emptyAuthority } = require('../lib/residentless-creation');
const { contextEpoch } = require('../lib/occupancy-authority');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'routes-oracle-baseline-'));
let tPaths;
beforeEach(() => {
  fs.mkdirSync(root, { recursive: true });
  tPaths = { terrariumId: 'arbitrary', notesDir: root, observationsDir: path.join(root, 'observations'),
    baselineJsonFile: path.join(root, 'baseline.json'), baselineFile: path.join(root, 'baseline.txt') };
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
function setup(overrides = {}, parseJson = true) {
  const deps = { fs, normalizeBaselineResidents: jest.fn(data => data), canonicalizeBaselineSchedules: jest.fn(data => data),
    emptyBaseline: () => ({ resident: { name: '' }, schedules: {} }), sanitizeEnvironmentTargets: value => value,
    writeBaselineFiles: jest.fn((paths, data) => {
      fs.writeFileSync(paths.baselineJsonFile, JSON.stringify(data)); fs.writeFileSync(paths.baselineFile, JSON.stringify(data));
    }), attachEnclosureChangeLog: (next, prev) => ({ ...next, previous_present: !!prev }),
    syncRegistryPrimaryResident: jest.fn(), logger: { log: jest.fn(), error: jest.fn() }, baselineService: {}, ...overrides };
  if (typeof deps.baselineService.prepareLegacyBaselineMutation !== 'function') {
    deps.baselineService.prepareLegacyBaselineMutation = (current, submitted, canonicalize) =>
      deps.normalizeBaselineResidents(canonicalize({ ...(current || {}), ...submitted }), { enforceActiveLimit: true });
  }
  const app = express(); if (parseJson) app.use(express.json());
  app.use((req, res, next) => { req.tPaths = tPaths; next(); }); app.use(createBaselineRouter(deps));
  return { client: request(app), deps };
}
const write = data => fs.writeFileSync(tPaths.baselineJsonFile, JSON.stringify(data));
const revision = () => contextEpoch(JSON.parse(fs.readFileSync(tPaths.baselineJsonFile)));
const update = client => client.post('/api/baseline').set('X-Baseline-Revision', revision());

test.each(['text only', 'invalid JSON', 'read error', 'text denied', 'text read failure', 'text link', 'dangling link', 'missing both', 'regeneration pending'])(
  'identifies only confirmed legacy Markdown on baseline reload: %s', async state => {
    if (state !== 'missing both') fs.writeFileSync(tPaths.baselineFile, 'Legacy keeper text');
    if (state === 'invalid JSON') fs.writeFileSync(tPaths.baselineJsonFile, '{broken');
    if (state === 'dangling link') fs.symlinkSync('missing', tPaths.baselineJsonFile);
    if (state === 'text link') {
      fs.renameSync(tPaths.baselineFile, `${tPaths.baselineFile}.other`);
      fs.symlinkSync(`${tPaths.baselineFile}.other`, tPaths.baselineFile);
    }
    if (state === 'regeneration pending') fs.writeFileSync(`${tPaths.baselineFile}.regeneration-required`, 'pending');
    const { client } = setup({ fs: { ...fs, openSync(name, flags) {
      if (state === 'text denied' && name === tPaths.baselineFile) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return fs.openSync(name, flags);
    }, readSync(...args) {
      if (state === 'text read failure') throw Object.assign(new Error('read'), { code: 'EIO' });
      return fs.readSync(...args);
    }, lstatSync(name) {
      if (state === 'read error' && name === tPaths.baselineJsonFile) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return fs.lstatSync(name);
    } } });
    const res = await client.get('/api/baseline');
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ code: 'RESIDENT_CONTEXT_UNAVAILABLE', data: null });
    expect(res.headers['x-baseline-state']).toBe(state === 'text only' ? 'markdown-only' : undefined);
  });

test('reads an existing baseline, refuses missing or corrupt authority, and retires export and reconciliation', async () => {
  const { client, deps } = setup({ normalizeBaselineResidents: data => ({ ...data, normalized: true }), canonicalizeBaselineSchedules: data => ({ ...data, canonical: true }) });
  write({ resident: { name: 'Keeper' } });
  const existing = await client.get('/api/baseline');
  expect(existing.status).toBe(200); expect(existing.body).toMatchObject({ normalized: true, canonical: true, resident: { name: 'Keeper' } });
  expect((await client.get('/api/baseline/export')).status).toBe(404);
  for (const route of ['/api/baseline/reconcile', '/api/baseline/reconciliation/accept']) expect((await client.post(route).send({})).status).toBe(404);
  fs.unlinkSync(tPaths.baselineJsonFile);
  const missing = await client.get('/api/baseline');
  expect(missing.status).toBe(503);
  expect(missing.body).toMatchObject({ code: 'RESIDENT_CONTEXT_UNAVAILABLE', data: null });
  fs.writeFileSync(tPaths.baselineJsonFile, '{bad');
  const broken = await client.get('/api/baseline');
  expect(broken.status).toBe(503);
  expect(broken.body).toEqual(missing.body);
  expect(deps.writeBaselineFiles).not.toHaveBeenCalled();
  expect(deps.syncRegistryPrimaryResident).not.toHaveBeenCalled();
});

test('reports and logs an unexpected wire normalization failure', async () => {
  const failure = new Error('unexpected normalization failure');
  const { client, deps } = setup({ normalizeBaselineResidents: () => { throw failure; } });
  write({ resident: { id: 'r' } });
  const broken = await client.get('/api/baseline');
  expect(broken.status).toBe(500);
  expect(broken.body.error).toContain('Failed to read baseline:');
  expect(deps.logger.error).toHaveBeenCalled();
});

test('saves JSON/Markdown and registry without synthesizing observation rows', async () => {
  const { client, deps } = setup();
  const saved = await client.post('/api/baseline').send({ resident: { name: 'Picasso' }, environment_targets: { humidity_day: { min_pct: 60, max_pct: 80 } } });
  expect(saved.status).toBe(200); expect(saved.body).toMatchObject({ ok: true, baseline_markdown_status: 'current' });
  expect(JSON.parse(fs.readFileSync(tPaths.baselineJsonFile)).resident.name).toBe('Picasso');
  expect(fs.readFileSync(tPaths.baselineFile, 'utf8')).toContain('Picasso');
  expect(deps.syncRegistryPrimaryResident).toHaveBeenCalledWith(tPaths, { name: 'Picasso' });
  expect(fs.existsSync(tPaths.observationsDir)).toBe(false);
  expect((await update(client).send({ resident: { name: 'After' } })).body.baseline.previous_present).toBe(true);
  const markdown = fs.readFileSync(tPaths.baselineFile);
  fs.writeFileSync(tPaths.baselineJsonFile, '{bad');
  const rejected = await client.post('/api/baseline').send({ resident: { name: 'Recovered' } });
  expect(rejected.status).toBe(503);
  expect(rejected.body.code).toBe('RESIDENT_CONTEXT_UNAVAILABLE');
  expect(fs.readFileSync(tPaths.baselineJsonFile, 'utf8')).toBe('{bad');
  expect(fs.readFileSync(tPaths.baselineFile)).toEqual(markdown);
  expect(deps.writeBaselineFiles).toHaveBeenCalledTimes(2);
  expect(deps.syncRegistryPrimaryResident).toHaveBeenCalledTimes(2);
});

test.each([{ authoritativeCommitted: true }, { authoritativeCommitted: true, replacementVisible: true }])('continues registry synchronization after a visible durable write failure %j', async flags => {
  const error = Object.assign(new Error('derived write'), flags);
  const { client, deps } = setup({ writeBaselineFiles: () => { throw error; } });
  const result = await client.post('/api/baseline').send({ resident: { name: 'Committed' } });
  expect(result.status).toBe(200); expect(result.body.baseline_markdown_status).toBe('regeneration_required');
  expect(deps.syncRegistryPrimaryResident).toHaveBeenCalledWith(tPaths, { name: 'Committed' });
  expect(deps.logger.error).toHaveBeenCalledWith('[baseline] Baseline Markdown regeneration is required:', error);
});

test('preserves only matching historical server-held score provenance, never client-forged attribution', async () => {
  const { client } = setup();
  const oldScore = { overall: 86, generation_source: 'llm', oracle_provider: { id: 'historical-provider' } };
  write({ primary_resident_id: 'r', resident: { id: 'r' }, residents: [{ id: 'r', photo: 'residents/r/profile.jpg', reference_photos: { head: 'residents/r/head.jpg' }, reference_photo_scores: { profile: oldScore, head: oldScore } }] });
  let result = await update(client).send({ primary_resident_id: 'r', residents: [{ id: 'r', photo: 'residents/r/profile.jpg', reference_photos: { head: 'residents/r/head.jpg' }, reference_photo_scores: { profile: { ...oldScore, oracle_provider: { id: 'forged' } }, head: oldScore } }] });
  expect(result.status).toBe(200);
  expect(result.body.baseline.residents[0].reference_photo_scores.profile).toEqual(oldScore);
  expect(result.body.baseline.residents[0].reference_photo_scores.head).toEqual(oldScore);
  result = await update(client).send({ primary_resident_id: 'r', residents: [{ id: 'r', reference_photo_scores: { head: oldScore } }, { id: 'new', reference_photo_scores: { profile: oldScore } }, { id: 'empty' }] });
  expect(result.body.baseline.residents[0].reference_photo_scores.head).not.toHaveProperty('generation_source');
  expect(result.body.baseline.residents[1].reference_photo_scores.profile).not.toHaveProperty('oracle_provider');
  expect(result.body.baseline.residents[2]).toEqual({ id: 'empty' });
  result = await update(client).send({ primary_resident_id: 'r', residents: [{ id: 'r', reference_photos: { head: 'residents/r/head.jpg' }, reference_photo_scores: { profile: null, head: oldScore } }] });
  expect(result.body.baseline.residents[0].reference_photo_scores.profile).toEqual({});
  expect(result.body.baseline.residents[0].reference_photo_scores.head).not.toHaveProperty('generation_source');
});

test('maps absent data, active limit and write failures without fake success', async () => {
  write({ resident: { id: 'r', species: 'Synthetic' } });
  const absent = await setup({}, false).client.post('/api/baseline'); expect(absent.status).toBe(400); expect(absent.body.error).toBe('Data is required');
  const limit = await update(setup({ normalizeBaselineResidents: () => { throw new Error('at most 1 active residents allowed'); } }).client).send({ bioactive: true });
  expect(limit.status).toBe(400); expect(limit.body.error).toBe('at most 1 active residents allowed');
  for (const error of [new Error('markdown failed'), {}]) {
    const response = await update(setup({ writeBaselineFiles: () => { throw error; } }).client).send({ bioactive: true });
    expect(response.status).toBe(500); expect(response.body.error).toBe(`Failed to save baseline: ${error.message}`);
  }
});

test.each([{}, [], null, 'invalid', 3])('rejects empty or non-object baseline bodies before writing (%j)', async body => {
  const { client, deps } = setup();
  write({ resident: { id: 'r', name: 'Resident', species: 'Species' }, residents: [{ id: 'r', name: 'Resident', species: 'Species', active: true }],
    enclosure: { dimensions: '18x18x24' }, environment_targets: { humidity_day: { min_pct: 55, max_pct: 70 } } });
  const before = fs.readFileSync(tPaths.baselineJsonFile);
  const response = await client.post('/api/baseline').set('Content-Type', 'application/json').send(JSON.stringify(body));
  expect(response.status).toBe(400);
  expect(fs.readFileSync(tPaths.baselineJsonFile)).toEqual(before);
  expect(deps.writeBaselineFiles).not.toHaveBeenCalled();
});

test('legacy sparse baseline writes retain omitted enclosure and environment targets', async () => {
  const { client } = setup();
  write({ resident: { id: 'r', name: 'Resident', species: 'Species', active: true }, residents: [{ id: 'r', name: 'Resident', species: 'Species', active: true }],
    primary_resident_id: 'r', enclosure: { dimensions: '18x18x24', custom: 'retained' },
    environment_targets: { humidity_day: { min_pct: 55, max_pct: 70 }, custom: { target: 'retained' } }, bioactive: true });

  const response = await update(client).send({ bioactive: false });

  expect(response.status).toBe(200);
  expect(JSON.parse(fs.readFileSync(tPaths.baselineJsonFile, 'utf8'))).toMatchObject({
    enclosure: { dimensions: '18x18x24', custom: 'retained' },
    environment_targets: { humidity_day: { min_pct: 55, max_pct: 70 }, custom: { target: 'retained' } },
    bioactive: false
  });
});

function setupAuthority() {
  const current = { ...emptyAuthority('UTC'), bioactive: true, enclosure: { dimensions: '18x18x24', custom: 'retained' },
    environment_targets: { humidity_day: { min_pct: 55, max_pct: 70 }, custom: { target: 'retained' } } };
  current.context_epoch = contextEpoch(current);
  write(current);
  const helpers = {
    normalizeBaselineEnclosure: jest.fn(value => ({ ...value, dimensions: value.dimensions.trim() })),
    sanitizeEnvironmentTargets: jest.fn(createCareService().sanitizeEnvironmentTargets)
  };
  return { current, ...setup({ ...helpers, capabilities: { nullable_wire_contract: true }, baselineService: createBaselineService(helpers) }) };
}

test('nullable sparse baseline patch leaves omitted enclosure and target fields out of normalization', async () => {
  const { current, client, deps } = setupAuthority();

  const response = await update(client).send({ bioactive: false });

  expect(response.status).toBe(200);
  const written = JSON.parse(fs.readFileSync(tPaths.baselineJsonFile));
  expect(written).toMatchObject({ enclosure: current.enclosure, environment_targets: current.environment_targets, bioactive: false });
  expect(response.headers['x-baseline-revision']).toBe(contextEpoch(written));
  expect(deps.normalizeBaselineEnclosure).not.toHaveBeenCalled();
  expect(deps.sanitizeEnvironmentTargets).not.toHaveBeenCalled();
});

test('nullable baseline patches normalize only explicit enclosure and target fields', async () => {
  const { current, client, deps } = setupAuthority();
  const response = await client.post('/api/baseline').set('X-Baseline-Revision', current.context_epoch).send({
    enclosure: { dimensions: ' 20x20x24 ' }, environment_targets: { source: 'keeper', temperature_day: { min_c: '18', max_c: 24.765 } }
  });

  expect(response.status).toBe(200);
  const received = JSON.parse(fs.readFileSync(tPaths.baselineJsonFile));
  expect(received.enclosure).toEqual({ dimensions: '20x20x24', custom: 'retained' });
  expect(received.environment_targets).toEqual({ ...current.environment_targets, source: 'keeper', temperature_day: { min_c: 18, max_c: 24.77 } });
  expect(response.body.data).toEqual(received);
  expect(deps.normalizeBaselineEnclosure).toHaveBeenCalledTimes(1);
  expect(deps.sanitizeEnvironmentTargets).toHaveBeenCalledTimes(1);
  expect((await update(client).send({ environment_targets: null })).status).toBe(200);
  expect(deps.sanitizeEnvironmentTargets).toHaveBeenLastCalledWith({});
  expect(JSON.parse(fs.readFileSync(tPaths.baselineJsonFile)).environment_targets).toMatchObject({
    temperature_day: { min_c: null, max_c: null }, humidity_day: { min_pct: null, max_pct: null }, custom: current.environment_targets.custom
  });
});

test.each([
  ['BASELINE_TOPOLOGY_CONFLICT', 409],
  ['RESIDENT_CONTEXT_AMBIGUOUS', 503],
  ['RESIDENT_CONTEXT_UNAVAILABLE', 503]
])('maps nullable merge failure %s to %s', async (code, status) => {
  const { client } = setup({ capabilities: { nullable_wire_contract: true },
    baselineService: { mergeAuthority: () => { throw Object.assign(new Error(code), { code, reason: 'fixture' }); } } });
  const response = await client.post('/api/baseline').set('X-Baseline-Revision', 'a'.repeat(64)).send({ bioactive: true });
  expect(response.status).toBe(status);
  expect(response.body.code).toBe(code);
});

test.each([
  ['LIFECYCLE_REPAIR_PENDING', 409],
  ['LIFECYCLE_LOCK_BUSY', 409],
  ['LIFECYCLE_DURABLE_STATE_CORRUPT', 503]
])('maps lifecycle preparation failure %s to %s', async (code, status) => {
  write({ resident: { id: 'r', species: 'Synthetic' } });
  const { client } = setup({ baselineService: { prepareLegacyBaselineMutation: () => { throw Object.assign(new Error(code), { code }); } } });
  const response = await update(client).send({ bioactive: true });
  expect(response.status).toBe(status);
  expect(response.body.code).toBe(code);
});

test.each(['RESIDENT_CONTEXT_AMBIGUOUS', 'RESIDENT_CONTEXT_UNAVAILABLE'])('maps legacy baseline read failure %s', async code => {
  const { client } = setup({ normalizeBaselineResidents: () => { throw Object.assign(new Error(code), { code, reason: 'fixture' }); } });
  write({ resident: null, residents: [], primary_resident_id: null });
  const response = await client.get('/api/baseline');
  expect(response.status).toBe(503);
  expect(response.body.code).toBe(code);
});

test('creates a missing notes directory and publishes both resident and resident-less registry aliases durably', async () => {
  fs.rmSync(root, { recursive: true, force: true });
  const registry = { terrariums: [null, { id: 'other', resident: 'Other', species: 'Other species' },
    { id: 'arbitrary', resident: 'Old name', species: 'Old species' }] };
  let published;
  const mutateRegistryDurably = jest.fn(async build => {
    const plan = build(registry);
    await plan.publish(plan.registry, item => { published = item; });
    return plan.registry;
  });
  const { client, deps } = setup({
    withBaselineMutationLock: async (_lock, work) => work(),
    mutateRegistryDurably
  });

  const active = await client.post('/api/baseline').send({ resident: { id: 'r', name: 'Resident', species: 'Species' } });
  expect(active.status).toBe(200);
  expect(fs.existsSync(tPaths.notesDir)).toBe(true);
  expect(published).toMatchObject({ id: 'arbitrary', resident: 'Resident', species: 'Species' });
  expect(mutateRegistryDurably).toHaveBeenCalledTimes(1);

  const empty = await update(client).send({ resident: null, residents: [], primary_resident_id: null });
  expect(empty.status).toBe(200);
  expect(published).toEqual({ id: 'arbitrary' });
  expect(mutateRegistryDurably).toHaveBeenCalledTimes(2);
  expect(deps.syncRegistryPrimaryResident).not.toHaveBeenCalled();
});
