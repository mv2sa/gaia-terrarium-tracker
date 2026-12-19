'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const request = require('supertest');
const { bioactiveState, mergeBaselineInventory, BIOACTIVE_OFF_NOTICE } = require('../lib/bioactive');
const { createBaselineService } = require('../lib/services/baseline');
const { createBaselineResidentHelpers } = require('../lib/baseline-residents');
const { createBaselineRouter } = require('../routes/baseline');
const { baselineRevision } = require('./helpers/baseline-revision');
const { createDiagnosticService } = require('../lib/services/diagnostic');
const { createAtomicBaselinePersistence } = require('../lib/occupancy-persistence');
const { emptyAuthority } = require('../lib/residentless-creation');
const { contextEpoch, validateOccupancyAuthority } = require('../lib/occupancy-authority');
const { canonicalizeBaseline } = require('../lib/legacy-baseline-classifier');

let root, tPaths;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'bioactive-'));
  tPaths = { terrariumId: 'arbitrary', terrarium: { id: 'arbitrary', name: 'Habitat' }, notesDir: root,
    baselineJsonFile: path.join(root, 'enclosure_baseline.json'), baselineFile: path.join(root, 'enclosure_baseline.txt'), observationsDir: path.join(root, 'observations') };
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function setup(nullable = true) {
  const care = { sanitizeEnvironmentTargets: value => value, formatScheduleEntry: String };
  let service;
  const residents = createBaselineResidentHelpers({ ...care, path, residentIdPattern: /^[a-z0-9-]+$/,
    residentPhotoSlots: [], residentPhotoQuality: new Set(), maxActiveResidents: 10,
    cameraLocationValues: new Set(['unknown']), cameraLocationLabels: { unknown: 'Unknown' },
    normalizeResidentReferenceScores: () => ({}), emptyBaseline: () => service.emptyBaseline(),
    normalizeBaselineCareProfiles: value => service.normalizeBaselineCareProfiles(value) });
  service = createBaselineService({ ...care, ...residents, fs, defaultGeneralInstructions: '',
    getTerrariumPaths: () => tPaths, persistBaseline: createAtomicBaselinePersistence({ fs }) });
  const app = express(); app.use(express.json());
  app.use((req, res, next) => { req.tPaths = tPaths; next(); });
  app.use(createBaselineRouter({ ...care, ...residents, ...service, fs, baselineService: service,
    capabilities: { nullable_wire_contract: nullable }, canonicalizeBaselineSchedules: value => value,
    syncRegistryPrimaryResident: jest.fn(), logger: { log: jest.fn(), error: jest.fn() } }));
  return { service, residents, client: request(app) };
}
const inventory = { soil: { leaf_litter: 'oak', deep_soil: 'mix', future: { retained: 7, edited: 1 } },
  plants: { ground: ['fern'], future_group: ['moss'] }, cleanup_crew: { isopods: ['dwarf'], future: { notes: 'saved' } },
  extension: { nested: { kept: true } } };
function authority(fields = {}) {
  const value = { ...emptyAuthority('UTC'), ...inventory, ...fields };
  value.context_epoch = contextEpoch(value); return value;
}
const store = value => fs.writeFileSync(tPaths.baselineJsonFile, JSON.stringify(value));

test('pure effective rule never materializes missing flags; object patches retain unknown data', () => {
  const legacy = Object.freeze({});
  expect(bioactiveState(legacy)).toEqual({ valid: true, effective: true });
  expect(legacy).not.toHaveProperty('bioactive');
  expect(bioactiveState({ bioactive: false })).toEqual({ valid: true, effective: false });
  expect(bioactiveState({ bioactive: true })).toEqual({ valid: true, effective: true });
  expect(mergeBaselineInventory(inventory, { soil: { future: { edited: 2 } }, plants: { ground: [] }, cleanup_crew: { new: null } }))
    .toEqual({ ...inventory, soil: { ...inventory.soil, future: { retained: 7, edited: 2 } }, plants: { ...inventory.plants, ground: [] }, cleanup_crew: { ...inventory.cleanup_crew, new: null } });
  expect(mergeBaselineInventory({ soil: null }, { soil: { depth: 1 } }).soil).toEqual({ depth: 1 });
  expect(mergeBaselineInventory(inventory, { soil: null }).soil).toBeNull();
  for (const absent of [null, undefined]) expect(bioactiveState(absent)).toEqual({ valid: true, effective: true });
});

test('null Markdown input retains the existing normalizer-owned behavior', () => {
  const normalize = jest.fn(value => value === null ? {} : value);
  const service = createBaselineService({ normalizeBaselineResidents: normalize });
  expect(service.generateBaselineMarkdown(null)).toBe('#Enclosure Baseline#\n');
  expect(normalize).toHaveBeenCalledWith(null);
});

test('legacy profile matching and removed nested extension keys remain observable through the service', () => {
  const { service } = setup(false);
  const normalized = service.normalizeBaselineCareProfiles({ residents: [{ id: 'r', species: 'Gecko' }],
    care_profiles: [{ id: 'gecko', species: 'Gecko' }] });
  expect(normalized.residents[0].care_profile_id).toBe('gecko');
  const changes = service.buildEnclosureChangeEvents({ soil: { future: { removed: 1, kept: 2 } } },
    { soil: { future: { kept: 2 } } }, '2026-09-08T00:00:00.000Z');
  expect(changes).toEqual([expect.objectContaining({ path: 'soil.future.removed', action: 'removed', old_value: 1 })]);
});

test.each([true, false])('JSON extension keys cannot pollute prototypes on partial saves (nullable=%p)', async nullable => {
  const { client, service } = setup(nullable);
  store(nullable ? authority() : { ...inventory, resident: { id: 'r' } });
  const patch = JSON.parse('{"__proto__":{"bioactive_polluted":true},"soil":{"__proto__":{"bioactive_polluted":true},"constructor":{"prototype":{"bioactive_polluted":true}}}}');
  const result = await client.post('/api/baseline').set('X-Baseline-Revision', await baselineRevision(client))
    .set('Content-Type', 'application/json').send(JSON.stringify(patch));
  expect({ status: result.status, error: result.body.error }).toEqual({ status: 200, error: undefined });
  const persisted = JSON.parse(fs.readFileSync(tPaths.baselineJsonFile));
  expect(Object.getPrototypeOf(persisted)).toBe(Object.prototype);
  expect(Object.hasOwn(persisted, '__proto__')).toBe(true);
  expect(persisted.__proto__).toEqual(patch.__proto__);
  expect(persisted.soil.__proto__).toEqual(patch.soil.__proto__);
  expect(persisted.soil.constructor).toEqual(patch.soil.constructor);
  expect(persisted.soil.future).toEqual(inventory.soil.future);
  expect({}.bioactive_polluted).toBeUndefined();
  if (nullable) expect(service.readAuthority(tPaths, fs).context_epoch).toBe(contextEpoch(persisted));
});

test.each([null, 'false', 0, 1, [], {}, undefined])('invalid present value %p fails helper, authority, normalization and rendering', value => {
  const { service, residents } = setup();
  expect(bioactiveState({ bioactive: value })).toEqual({ valid: false, effective: null });
  const malformed = authority({ bioactive: value });
  expect(validateOccupancyAuthority(malformed).valid).toBe(false);
  expect(() => residents.normalizeBaselineResidents({ bioactive: value })).toThrow('Invalid Bioactive');
  expect(() => service.generateBaselineMarkdown(malformed)).toThrow();
  expect(() => service.mergeAuthority(tPaths, fs, { bioactive: value })).toThrow('BASELINE_BIOACTIVE_INVALID');
  expect(() => canonicalizeBaseline({ resident: { id: 'r' }, bioactive: value })).toThrow('malformed');
});

test.each([true, false])('legacy and authority HTTP saves reject malformed values before writing (nullable=%p)', async nullable => {
  const { client } = setup(nullable); store(authority());
  const before = fs.readFileSync(tPaths.baselineJsonFile);
  for (const value of [null, 'false', 0, [], {}]) {
    const result = await client.post('/api/baseline').send({ bioactive: value });
    expect(result.status).toBe(400); expect(result.body.code).toBe('BASELINE_BIOACTIVE_INVALID');
    expect(fs.readFileSync(tPaths.baselineJsonFile)).toEqual(before);
  }
  store(authority({ bioactive: null }));
  expect((await client.get('/api/baseline')).status).toBe(503);
  expect((await client.post('/api/baseline').set('X-Baseline-Revision', 'a'.repeat(64)).send({ bioactive: true })).status).toBe(503);
});

test.each([true, false])('off/on and partial saves preserve inventory and unknown fields across reloads (nullable=%p)', async nullable => {
  const { client, service } = setup(nullable);
  store(nullable ? authority({ bioactive: true }) : { ...inventory, bioactive: true, resident: { id: 'r', name: 'Resident' } });
  let result = await client.post('/api/baseline').set('X-Baseline-Revision', await baselineRevision(client)).send({ bioactive: false });
  expect(result.status).toBe(200);
  for (const [key, value] of Object.entries(inventory)) expect(JSON.parse(fs.readFileSync(tPaths.baselineJsonFile))[key]).toEqual(value);
  for (const text of [BIOACTIVE_OFF_NOTICE, 'oak', 'fern', 'dwarf']) expect(fs.readFileSync(tPaths.baselineFile, 'utf8')).toContain(text);
  result = await client.post('/api/baseline').set('X-Baseline-Revision', result.headers['x-baseline-revision'])
    .send({ soil: { future: { edited: 2 } }, plants: { ground: ['new fern'] } });
  expect(result.status).toBe(200);
  const loaded = (await client.get('/api/baseline')).body;
  const data = nullable ? loaded.data : loaded;
  expect(data.bioactive).toBe(false);
  expect(data.soil).toEqual({ ...inventory.soil, future: { retained: 7, edited: 2 } });
  expect(data.plants).toEqual({ ...inventory.plants, ground: ['new fern'] });
  expect(data.cleanup_crew).toEqual(inventory.cleanup_crew);
  expect(data.extension).toEqual(inventory.extension);
  if (nullable) expect(service.readAuthority(tPaths, fs).context_epoch).toBe(contextEpoch(service.readAuthority(tPaths, fs)));
  expect((await client.post('/api/baseline').set('X-Baseline-Revision', result.headers['x-baseline-revision']).send({ bioactive: true })).status).toBe(200);
  expect(fs.readFileSync(tPaths.baselineFile, 'utf8')).not.toContain(BIOACTIVE_OFF_NOTICE);
  expect(JSON.parse(fs.readFileSync(tPaths.baselineJsonFile)).plants).toEqual(data.plants);
});

test('legacy and restored missing flags stay missing on reads, normalization, migration and unrelated saves', async () => {
  const { service, residents, client } = setup();
  expect(service.emptyBaseline()).not.toHaveProperty('bioactive');
  const legacy = { ...inventory, resident: { id: 'r', active: true, name: 'Resident' } };
  expect(residents.normalizeBaselineResidents(legacy)).not.toHaveProperty('bioactive');
  const restored = canonicalizeBaseline(legacy, { installationTimezone: 'UTC', migrationInstant: '2026-09-01T00:00:00.000Z' });
  store(restored); const bytes = fs.readFileSync(tPaths.baselineJsonFile);
  expect((await client.get('/api/baseline')).body.data).not.toHaveProperty('bioactive');
  expect(service.readAuthority(tPaths, fs)).toEqual(restored);
  expect(fs.readFileSync(tPaths.baselineJsonFile)).toEqual(bytes);
  expect((await client.post('/api/baseline').set('X-Baseline-Revision', restored.context_epoch).send({ general_instructions: 'Keep saved' })).status).toBe(200);
  expect(JSON.parse(fs.readFileSync(tPaths.baselineJsonFile))).not.toHaveProperty('bioactive');
});

test.each([undefined, true, false])('Data Report retains inventory with existing include/exclude semantics: %p', async value => {
  const baseline = { ...inventory, resident: null, residents: [], ...(value === undefined ? {} : { bioactive: value }) }; store(baseline);
  const { service } = setup();
  const diagnostic = createDiagnosticService({ fs, path, ...service, normalizeBaselineResidents: data => data,
    dateFactory: () => new Date('2026-09-08T12:00:00Z'), sensorsService: { getInstallationTimezone: () => 'UTC' },
    buildSensorTelemetryMarkdown: () => 'Telemetry', logger: { error: jest.fn() } });
  for (const query of [{}, { baseline: 'true' }, { baseline: '0' }]) {
    const result = await diagnostic.contextDump(tPaths, { logs: 'false', telemetry: 'false', ...query });
    expect(result.status).toBeUndefined();
    for (const text of ['oak', 'fern', 'dwarf']) expect(result.body.markdown).toContain(text);
    expect(result.body.markdown.includes(BIOACTIVE_OFF_NOTICE)).toBe(value === false);
  }
  const excluded = await diagnostic.contextDump(tPaths, { baseline: 'false', logs: 'false', telemetry: 'false' });
  for (const text of ['oak', 'fern', 'dwarf', BIOACTIVE_OFF_NOTICE]) expect(excluded.body.markdown).not.toContain(text);
  store({ ...baseline, bioactive: 'false' });
  expect(await diagnostic.contextDump(tPaths, {})).toMatchObject({ status: 503, body: { code: 'RESIDENT_CONTEXT_UNAVAILABLE' } });
});

const inventoryText = markdown => markdown.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
function inventoryReport(service) {
  return createDiagnosticService({ fs, path, ...service, normalizeBaselineResidents: data => data,
    dateFactory: () => new Date('2026-09-08T12:00:00Z'), logger: { error: jest.fn() } });
}

test.each([true, false])('structured inventories render every JSON field safely without source conversion (Bioactive=%p)', async bioactive => {
  const hostile = '<script>alert("x")</script> <img src=x onerror=alert(1)> [link](javascript:alert(1))\n# heading\n> quote\n* list `code` &copy;';
  const baseline = { bioactive, resident: null, residents: [],
    soil: { leaf_litter: { description: 'oak', depth: 0, future: { flag: false, missing: null, text: hostile } }, unknown: { dimensions: ['one', 2] } },
    plants: { ground: ['fern', { species: 'Plant species', count: 3, future: { note: hostile } }, false, 0, null, ['nested', { retained: true }]], future: 'extra plant group' },
    cleanup_crew: { isopods: [{ species: 'Crew species', count: 17, unknown: { source: 'keeper', note: hostile } }, 'dwarf'], other: [] } };
  store(baseline); const bytes = fs.readFileSync(tPaths.baselineJsonFile);
  const { service } = setup(); const before = JSON.stringify(baseline);
  const diagnostic = inventoryReport(service);
  const direct = service.generateBaselineMarkdown(baseline, {}, { authority: true });
  for (const query of [{}, { baseline: 'true' }, { baseline: '0' }]) {
    const result = await diagnostic.contextDump(tPaths, { ...query, logs: 'false', telemetry: 'false' });
    expect(result.status).toBeUndefined();
    for (const markdown of [direct, result.body.markdown]) {
      for (const key of ['soil', 'plants', 'cleanup_crew']) expect(inventoryText(markdown)).toContain(JSON.stringify(baseline[key]));
      expect(markdown).not.toContain('[object Object]');
      for (const unsafe of ['<script', '<img', '[link]', 'javascript:', '&copy;', '`code`', '\n# heading', '\n> quote']) expect(markdown).not.toContain(unsafe);
      expect(markdown.includes(BIOACTIVE_OFF_NOTICE)).toBe(!bioactive);
    }
    expect(await diagnostic.contextDump(tPaths, { ...query, logs: 'false', telemetry: 'false' })).toEqual(result);
  }
  const excluded = await diagnostic.contextDump(tPaths, { baseline: 'false', logs: 'false', telemetry: 'false' });
  for (const text of ['Plant species', 'Crew species', 'oak', BIOACTIVE_OFF_NOTICE]) expect(excluded.body.markdown).not.toContain(text);
  expect(JSON.stringify(baseline)).toBe(before);
  expect(fs.readFileSync(tPaths.baselineJsonFile)).toEqual(bytes);
});

test.each([null, false, 0, ['plain', { future: 4 }], 'loose inventory'])('non-object inventory roots remain represented: %p', async value => {
  const { service } = setup(); const baseline = { resident: null, residents: [], soil: value, plants: value, cleanup_crew: value };
  store(baseline);
  const report = await inventoryReport(service).contextDump(tPaths, { logs: 'false', telemetry: 'false' });
  for (const markdown of [service.generateBaselineMarkdown(baseline, {}, { authority: true }), report.body.markdown]) {
    expect(inventoryText(markdown)).toContain(JSON.stringify(value));
    expect(markdown).not.toContain('[object Object]');
  }
});

test('ordinary string inventories retain labels and grouping while escaping malicious strings', async () => {
  const { service } = setup();
  const baseline = { resident: null, residents: [], soil: { leaf_litter: 'oak', deep_soil: '', drainage: [] },
    plants: { ground: ['fern', '<img src=x> [link](bad)'], background: [] }, cleanup_crew: { isopods: ['dwarf'], other: 'snail' } };
  store(baseline);
  const direct = service.generateBaselineMarkdown(baseline, {}, { authority: true });
  expect(direct).toContain('*   oak'); expect(direct).toContain('###Isopods###'); expect(direct).toContain('*   dwarf');
  const report = await inventoryReport(service).contextDump(tPaths, { logs: 'false', telemetry: 'false' });
  expect(report.body.markdown).toContain('- Leaf litter: oak'); expect(report.body.markdown).toContain('**Isopods**');
  for (const markdown of [direct, report.body.markdown]) {
    expect(markdown).not.toContain('<img'); expect(markdown).not.toContain('[link]');
    expect(inventoryText(markdown)).toContain('<img src=x> [link](bad)');
  }
});
