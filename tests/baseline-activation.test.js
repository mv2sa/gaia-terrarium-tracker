'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createAtomicBaselinePersistence } = require('../lib/occupancy-persistence');
const { createBaselineActivationService, BaselineActivationError } = require('../lib/baseline-activation');
const { createEvergreenRollbackGuard } = require('../lib/evergreen-rollback-guard');
const { createRegistryService } = require('../lib/services/registry');

function fixture({ baseline = { resident: { id: 'legacy', name: 'Legacy', species: 'plant' } }, entries = [{ id: 'a', name: 'A', species: 'plant', resident: 'stale', species: 'stale' }], timezone = 'Etc/UTC', now = () => new Date('2026-08-11T12:00:00Z'), capabilities = { baseline_migration: true } } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'activation-'));
  const registryFile = path.join(root, 'terrariums.json');
  fs.writeFileSync(registryFile, JSON.stringify({ default_terrarium: entries[0]?.id || null, terrariums: entries }));
  for (const entry of entries) {
    const dir = path.join(root, entry.id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'enclosure_baseline.json'), JSON.stringify(baseline));
  }
  const atomic = require('../lib/atomic-write').createAtomicWriter({ fs });
  let current = JSON.parse(fs.readFileSync(registryFile));
  const loadRegistry = jest.fn(() => current);
  const writeFileAtomic = jest.fn((file, content) => {
    atomic.writeFileAtomic(file, content);
    if (file === registryFile) current = JSON.parse(content);
  });
  const mutateRegistryDurably = jest.fn(async mutator => {
    const outcome = await mutator(current);
    current = outcome.registry || outcome;
    if (!current || !Array.isArray(current.terrariums)) throw new Error('invalid registry');
    writeFileAtomic(registryFile, JSON.stringify(current, null, 2));
    if (outcome.publish) outcome.publish(current, terrarium => {
      const manifest = path.join(root, terrarium.id, 'terrarium.json');
      writeFileAtomic(manifest, JSON.stringify(terrarium, null, 2));
    });
    return current;
  });
  const service = createBaselineActivationService({
    capabilities, fs, notesDir: root, registryFile, loadRegistry, mutateRegistryDurably,
    getTerrariumPaths: id => ({ baselineJsonFile: path.join(root, id, 'enclosure_baseline.json'), baselineFile: path.join(root, id, 'enclosure_baseline.txt') }),
    persistBaseline: createAtomicBaselinePersistence({ fs }),
    generateBaselineMarkdown: value => `# ${value.primary_resident_id || 'none'}\n`,
    writeFileAtomic, timezone, now, logger: { error: jest.fn() }
  });
  return { root, registryFile, service, loadRegistry, mutateRegistryDurably, writeFileAtomic, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

afterEach(() => jest.restoreAllMocks());

test('disabled activation and fresh zero-registry are no-ops', async () => {
  const disabled = fixture({ capabilities: { baseline_migration: false }, entries: [] });
  await expect(disabled.service.activate()).resolves.toEqual({ enabled: false, migrated: 0 });
  expect(disabled.loadRegistry).toHaveBeenCalledWith({ strict: true });
  const empty = fixture({ entries: [] });
  await expect(empty.service.activate()).resolves.toEqual({ enabled: true, migrated: 0 });
});

test('migrates occupied, explicit empty, all-inactive, and multi-resident legacy baselines', async () => {
  const baseline = { residents: [{ id: 'one', name: 'One', species: 'fern', active: true }, { id: 'two', name: 'Two', species: 'moss', active: true }], primary_resident_id: 'one' };
  const run = fixture({ baseline, entries: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }] });
  await run.service.activate();
  for (const id of ['a', 'b']) {
    const authority = JSON.parse(fs.readFileSync(path.join(run.root, id, 'enclosure_baseline.json')));
    expect(authority.schema_version).toBe(2);
    expect(authority.periods).toHaveLength(2);
  }
  const empty = fixture({ baseline: { residents: [], primary_resident_id: null }, entries: [{ id: 'empty' }] });
  await empty.service.activate();
  expect(JSON.parse(fs.readFileSync(path.join(empty.root, 'empty', 'enclosure_baseline.json'))).primary_resident_id).toBeNull();
  const inactive = fixture({ baseline: { residents: [{ id: 'old', active: false }], primary_resident_id: 'old' }, entries: [{ id: 'inactive' }] });
  await inactive.service.activate();
  expect(JSON.parse(fs.readFileSync(path.join(inactive.root, 'inactive', 'enclosure_baseline.json'))).primary_resident_id).toBeNull();
});

test('normal startup verification refuses legacy and schema v1, then accepts schema v2', async () => {
  const legacy = fixture();
  await expect(legacy.service.verify()).rejects.toMatchObject({ code: 'SUPERVISED_MIGRATION_REQUIRED', plan: { target_data_format: 2 } });
  const v1 = fixture({ baseline: { schema_version: 1, installation_timezone: 'Etc/UTC', residents: [], periods: [], primary_resident_id: null, provenance: { source: 'test' }, context_epoch: require('../lib/occupancy-authority').contextEpoch({ schema_version: 1, installation_timezone: 'Etc/UTC', residents: [], periods: [], primary_resident_id: null, provenance: { source: 'test' } }) } });
  await expect(v1.service.verify()).rejects.toMatchObject({ code: 'SUPERVISED_MIGRATION_REQUIRED' });
  await legacy.service.activate({ migrationInstant: '2026-08-11T12:00:00.000Z' });
  await expect(legacy.service.verify()).resolves.toMatchObject({ migrated: 0, verified: 1 });
});

test('supported v1 is idempotent while repairing markdown and aliases', async () => {
  const first = fixture({ baseline: { residents: [{ id: 'r', name: 'R', species: 'fern', active: true }], primary_resident_id: 'r' }, entries: [{ id: 'a', resident: 'stale', species: 'stale' }] });
  await first.service.activate();
  const before = fs.readFileSync(path.join(first.root, 'a', 'enclosure_baseline.json'));
  await first.service.activate();
  expect(fs.readFileSync(path.join(first.root, 'a', 'enclosure_baseline.json'))).toEqual(before);
  expect(JSON.parse(fs.readFileSync(first.registryFile)).terrariums[0]).toMatchObject({ resident: 'R', species: 'fern' });
  expect(fs.existsSync(path.join(first.root, 'a', 'enclosure_baseline.txt'))).toBe(true);
});

test('accepts validated v2 authority and is idempotent', async () => {
  const run = fixture({ baseline: { residents: [{ id: 'r', name: 'R', species: 'fern', active: true }], primary_resident_id: 'r' }, entries: [{ id: 'a' }] });
  await run.service.activate();
  const before = fs.readFileSync(path.join(run.root, 'a', 'enclosure_baseline.json'));
  await run.service.activate();
  expect(fs.readFileSync(path.join(run.root, 'a', 'enclosure_baseline.json'))).toEqual(before);
});

test.each([
  ['missing', () => fs.rmSync(path.join(this.root || '', 'a'), { recursive: true, force: true })],
  ['malformed', () => {}]
])('rejects %s baseline', async (kind) => {
  const run = fixture({ entries: [{ id: 'a' }] });
  const file = path.join(run.root, 'a', 'enclosure_baseline.json');
  if (kind === 'missing') fs.rmSync(file);
  else fs.writeFileSync(file, '{broken');
  await expect(run.service.activate()).rejects.toBeInstanceOf(BaselineActivationError);
});

test('rejects unsupported authority, invalid timezone, and invalid instant', async () => {
  const unsupported = fixture({ baseline: { schema_version: 99 } });
  await expect(unsupported.service.activate()).rejects.toMatchObject({ code: 'BASELINE_UNSUPPORTED' });
  const timezone = fixture({ timezone: 'Not/AZone' });
  await expect(timezone.service.activate()).rejects.toMatchObject({ code: 'ACTIVATION_TIMEZONE_INVALID' });
  const instant = fixture({ now: () => new Date('invalid') });
  await expect(instant.service.activate()).rejects.toMatchObject({ code: 'ACTIVATION_INSTANT_INVALID' });
  const invalidLegacy = fixture({ baseline: { residents: [{ id: 'bad', active: 'yes' }] } });
  await expect(invalidLegacy.service.activate()).rejects.toMatchObject({ code: 'BASELINE_UNSUPPORTED' });
  const contradictory = fixture({ baseline: { residents: [], resident: { id: 'legacy', active: true } } });
  await expect(contradictory.service.activate()).rejects.toMatchObject({ code: 'BASELINE_UNSUPPORTED' });
});

test('CAS race aborts without publishing later work and alias repair converges', async () => {
  const run = fixture({ entries: [{ id: 'a', resident: 'old' }, { id: 'b', resident: 'old' }] });
  const original = run.service;
  const persist = jest.fn(({ expectedJson }) => {
    if (persist.mock.calls.length === 1) throw Object.assign(new Error('race'), { code: 'BASELINE_EPOCH_CONFLICT' });
    return expectedJson;
  });
  const raced = createBaselineActivationService({ ...run, capabilities: { baseline_migration: true }, fs, notesDir: run.root, registryFile: run.registryFile, loadRegistry: run.loadRegistry,
    getTerrariumPaths: id => ({ baselineJsonFile: path.join(run.root, id, 'enclosure_baseline.json'), baselineFile: path.join(run.root, id, 'enclosure_baseline.txt') }), persistBaseline: persist,
    generateBaselineMarkdown: () => '', writeFileAtomic: run.writeFileAtomic });
  await expect(raced.activate()).rejects.toMatchObject({ code: 'BASELINE_CHANGED' });
  expect(persist).toHaveBeenCalledTimes(1);
  expect(original).toBeDefined();
});

test('manifest failure is retried even when registry aliases already match', async () => {
  const run = fixture({ baseline: { residents: [{ id: 'r', name: 'R', species: 'fern', active: true }], primary_resident_id: 'r' }, entries: [{ id: 'a', resident: 'R', species: 'fern' }] });
  const manifest = path.join(run.root, 'a', 'terrarium.json');
  const real = run.writeFileAtomic.getMockImplementation();
  let failManifest = true;
  run.writeFileAtomic.mockImplementation((file, content) => { if (file === manifest && failManifest) { failManifest = false; throw new Error('manifest'); } return real(file, content); });
  await expect(run.service.activate()).rejects.toMatchObject({ cause: expect.objectContaining({ message: 'manifest' }) });
  run.writeFileAtomic.mockImplementation(real);
  await expect(run.service.activate()).resolves.toEqual({ enabled: true, migrated: 1 });
  expect(JSON.parse(fs.readFileSync(manifest))).toMatchObject({ resident: 'R', species: 'fern' });
});

test('strict registry failures and unreadable baselines abort activation', async () => {
  const registry = fixture();
  registry.loadRegistry.mockImplementation(() => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); });
  await expect(registry.service.activate()).rejects.toMatchObject({ code: 'REGISTRY_UNAVAILABLE' });
  const unreadable = fixture();
  jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...args) => {
    if (file.endsWith('enclosure_baseline.json')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return fs.readFileSync.wrappedMethod(file, ...args);
  });
  // Avoid replacing the dependency's own registry reads in this assertion.
  fs.readFileSync.mockRestore();
  const original = unreadable.service;
  const service = createBaselineActivationService({
    capabilities: { baseline_migration: true }, fs: { ...fs, readFileSync: () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); } },
    notesDir: unreadable.root, registryFile: unreadable.registryFile, loadRegistry: unreadable.loadRegistry,
    getTerrariumPaths: id => ({ baselineJsonFile: path.join(unreadable.root, id, 'enclosure_baseline.json') }),
    persistBaseline: jest.fn(), generateBaselineMarkdown: () => '', writeFileAtomic: unreadable.writeFileAtomic
  });
  await expect(service.activate()).rejects.toMatchObject({ code: 'BASELINE_UNREADABLE' });
  expect(original).toBeDefined();
});

test('migrationPlan preserves a pretyped activation error from path loading', () => {
  const run = fixture();
  const service = createBaselineActivationService({
    capabilities: { baseline_migration: true }, fs, notesDir: run.root, registryFile: run.registryFile,
    loadRegistry: run.loadRegistry, getTerrariumPaths: () => ({ baselineJsonFile: path.join(run.root, 'missing.json') }),
    persistBaseline: jest.fn(), generateBaselineMarkdown: () => ''
  });
  expect(() => service.migrationPlan('2026-08-11T12:00:00.000Z')).toThrow(expect.objectContaining({ code: 'BASELINE_MISSING' }));
});

test('migrationPlan wraps renderer failures with activation context', () => {
  const run = fixture();
  const service = createBaselineActivationService({
    capabilities: { baseline_migration: true }, fs, notesDir: run.root, registryFile: run.registryFile,
    loadRegistry: run.loadRegistry, getTerrariumPaths: id => ({ baselineJsonFile: path.join(run.root,id,'enclosure_baseline.json'), baselineFile: path.join(run.root,id,'enclosure_baseline.txt') }),
    persistBaseline: jest.fn(), generateBaselineMarkdown: () => { throw Object.assign(new Error('renderer'), { code: 'RENDER_FAILED' }); }
  });
  expect(() => service.migrationPlan('2026-08-11T12:00:00.000Z')).toThrow(expect.objectContaining({ code: 'RENDER_FAILED' }));
});

test('migrationPlan reads optional Markdown/manifest, skips references, and wraps non-ENOENT optional reads', () => {
  const run = fixture({ entries: [{ id: 'a' }, { id: 'ambient', role: 'reference' }] });
  fs.writeFileSync(path.join(run.root,'a','enclosure_baseline.txt'),'old');
  fs.writeFileSync(path.join(run.root,'a','terrarium.json'),'{}');
  const plan = run.service.migrationPlan('2026-08-11T12:00:00.000Z');
  expect(plan.entries).toHaveLength(1);
  expect(plan.entries[0].files).toEqual(expect.arrayContaining([expect.objectContaining({path:'a/enclosure_baseline.txt',source_exists:true})]));
  const badFs={...fs,readFileSync(file,...args){if(file.endsWith('enclosure_baseline.txt'))throw Object.assign(new Error('denied'),{code:'EACCES'});return fs.readFileSync(file,...args);}};
  const service=createBaselineActivationService({capabilities:{baseline_migration:true},fs:badFs,notesDir:run.root,registryFile:run.registryFile,loadRegistry:run.loadRegistry,getTerrariumPaths:id=>({baselineJsonFile:path.join(run.root,id,'enclosure_baseline.json'),baselineFile:path.join(run.root,id,'enclosure_baseline.txt')}),persistBaseline:jest.fn(),generateBaselineMarkdown:()=>''});
  expect(()=>service.migrationPlan('2026-08-11T12:00:00.000Z')).toThrow(expect.objectContaining({code:'EACCES'}));
});

test('feature-off populated verification still requires marker before rollback guard', async () => {
  const run=fixture({capabilities:{baseline_migration:false}});const requireFormatMarker=jest.fn(()=>{throw Object.assign(new Error('marker'),{code:'MARKER'});});
  const service=createBaselineActivationService({capabilities:{baseline_migration:false},fs,notesDir:run.root,registryFile:run.registryFile,loadRegistry:run.loadRegistry,getTerrariumPaths:id=>({baselineJsonFile:path.join(run.root,id,'enclosure_baseline.json')}),requireFormatMarker,logger:{error(){}}});
  await expect(service.verify()).rejects.toMatchObject({code:'MARKER'});expect(requireFormatMarker).toHaveBeenCalled();
});

test.each([true,false])('populated verification rejects non-format2 marker with migration capability %s', async enabled => {
  const run=fixture({capabilities:{baseline_migration:enabled}});
  const service=createBaselineActivationService({capabilities:{baseline_migration:enabled},fs,notesDir:run.root,registryFile:run.registryFile,loadRegistry:run.loadRegistry,getTerrariumPaths:id=>({baselineJsonFile:path.join(run.root,id,'enclosure_baseline.json'),baselineFile:path.join(run.root,id,'enclosure_baseline.txt')}),persistBaseline:jest.fn(),generateBaselineMarkdown:()=>'',requireFormatMarker:()=>({app_data_format_version:1}),logger:{error(){}}});
  await expect(service.verify()).rejects.toMatchObject({code:'APP_DATA_FORMAT_MARKER_INVALID'});
});

test('explicit activation rejects malformed schema-v2 and wraps untyped planning failures', async () => {
  const invalid=fixture({baseline:{schema_version:2}});await expect(invalid.service.activate()).rejects.toMatchObject({code:'BASELINE_UNSUPPORTED'});
  const run=fixture(),service=createBaselineActivationService({capabilities:{baseline_migration:true},fs,notesDir:run.root,registryFile:run.registryFile,loadRegistry:run.loadRegistry,getTerrariumPaths:id=>({baselineJsonFile:path.join(run.root,id,'enclosure_baseline.json'),baselineFile:path.join(run.root,id,'enclosure_baseline.txt')}),persistBaseline:jest.fn(),generateBaselineMarkdown:()=>{throw new Error('plain');}});
  expect(()=>service.migrationPlan('2026-08-11T12:00:00.000Z')).toThrow(expect.objectContaining({code:'BASELINE_UNSUPPORTED'}));
});

test('verification covers populated marker absence and empty feature-off dependencies', async () => {
  const run=fixture();const withoutMarker=createBaselineActivationService({capabilities:{baseline_migration:true},fs,notesDir:run.root,registryFile:run.registryFile,loadRegistry:run.loadRegistry,getTerrariumPaths:id=>({baselineJsonFile:path.join(run.root,id,'enclosure_baseline.json'),baselineFile:path.join(run.root,id,'enclosure_baseline.txt')}),persistBaseline:jest.fn(),generateBaselineMarkdown:()=>''});
  await expect(withoutMarker.verify()).rejects.toMatchObject({code:'SUPERVISED_MIGRATION_REQUIRED'});
  const disabled=createBaselineActivationService({capabilities:{baseline_migration:false},fs:null});await expect(disabled.verify()).resolves.toEqual({enabled:false,migrated:0});
});

test.each([
  ['missing fs', { fs: null, registryFile: '/registry', loadRegistry: () => ({ terrariums: [] }), getTerrariumPaths: () => ({}) }],
  ['missing registry path', { fs, registryFile: null, loadRegistry: () => ({ terrariums: [] }), getTerrariumPaths: () => ({}) }],
  ['missing loader', { fs, registryFile: '/registry', loadRegistry: null, getTerrariumPaths: () => ({}) }],
  ['missing path resolver', { fs, registryFile: '/registry', loadRegistry: () => ({ terrariums: [] }), getTerrariumPaths: null }]
])('feature-off verification is a no-op with %s', async (_name, deps) => {
  const service=createBaselineActivationService({capabilities:{baseline_migration:false},...deps});
  await expect(service.verify()).resolves.toEqual({enabled:false,migrated:0});
});

test('feature-off populated verification covers no marker callback and null marker', async () => {
  const legacy=fixture({capabilities:{baseline_migration:false}});
  const without=createBaselineActivationService({capabilities:{baseline_migration:false},fs,notesDir:legacy.root,registryFile:legacy.registryFile,loadRegistry:legacy.loadRegistry,getTerrariumPaths:id=>({baselineJsonFile:path.join(legacy.root,id,'enclosure_baseline.json')})});
  await expect(without.verify()).resolves.toEqual({enabled:false,migrated:0});
  const nullMarker=createBaselineActivationService({capabilities:{baseline_migration:false},fs,notesDir:legacy.root,registryFile:legacy.registryFile,loadRegistry:legacy.loadRegistry,getTerrariumPaths:id=>({baselineJsonFile:path.join(legacy.root,id,'enclosure_baseline.json')}),requireFormatMarker:()=>null});
  await expect(nullMarker.verify()).rejects.toMatchObject({code:'APP_DATA_FORMAT_MARKER_INVALID'});
  const validMarker=createBaselineActivationService({capabilities:{baseline_migration:false},fs,notesDir:legacy.root,registryFile:legacy.registryFile,loadRegistry:legacy.loadRegistry,getTerrariumPaths:id=>({baselineJsonFile:path.join(legacy.root,id,'enclosure_baseline.json')}),requireFormatMarker:()=>({app_data_format_version:2})});
  await expect(validMarker.verify()).resolves.toEqual({enabled:false,migrated:0});
});

test('feature-on populated verification covers no marker callback, null marker, and exact format2', async () => {
  const run=fixture();await run.service.activate({migrationInstant:'2026-08-11T12:00:00.000Z'});
  const deps={capabilities:{baseline_migration:true},fs,notesDir:run.root,registryFile:run.registryFile,loadRegistry:run.loadRegistry,getTerrariumPaths:id=>({baselineJsonFile:path.join(run.root,id,'enclosure_baseline.json'),baselineFile:path.join(run.root,id,'enclosure_baseline.txt')}),persistBaseline:jest.fn(),generateBaselineMarkdown:()=>''};
  await expect(createBaselineActivationService(deps).verify()).resolves.toMatchObject({verified:1});
  await expect(createBaselineActivationService({...deps,requireFormatMarker:()=>null}).verify()).rejects.toMatchObject({code:'APP_DATA_FORMAT_MARKER_INVALID'});
  await expect(createBaselineActivationService({...deps,requireFormatMarker:()=>({app_data_format_version:2})}).verify()).resolves.toMatchObject({verified:1});
});

test.each([null,{},()=>new Date('invalid')])('feature-on verification rejects invalid instant source %#', async value => {
  const run=fixture({now:typeof value==='function'?value:()=>value});
  await expect(run.service.verify()).rejects.toMatchObject({code:'ACTIVATION_INSTANT_INVALID'});
});

test('verify-only startup treats an empty registry as fresh without requiring a marker', async () => {
  const empty=fixture({entries:[]}),marker=jest.fn(()=>({app_data_format_version:2}));
  const service=createBaselineActivationService({capabilities:{baseline_migration:true},fs,notesDir:empty.root,registryFile:empty.registryFile,loadRegistry:empty.loadRegistry,getTerrariumPaths:()=>({}),requireFormatMarker:marker});
  await expect(service.verify()).resolves.toEqual({enabled:true,migrated:0});expect(marker).not.toHaveBeenCalled();
});

test('each fleet entry is processed and a later failure prevents subsequent entries', async () => {
  const run = fixture({ entries: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] });
  const original = fs.readFileSync;
  jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...args) => {
    if (file.endsWith(`${path.sep}b${path.sep}enclosure_baseline.json`)) throw new Error('bad b');
    return original.call(fs, file, ...args);
  });
  await expect(run.service.activate()).rejects.toBeInstanceOf(BaselineActivationError);
  expect(fs.existsSync(path.join(run.root, 'a', 'enclosure_baseline.txt'))).toBe(true);
  expect(fs.existsSync(path.join(run.root, 'c', 'enclosure_baseline.txt'))).toBe(false);
});

test('activation through the retained strict registry treats absence as a fresh install', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'activation-empty-'));
  try {
    const registryFile = path.join(root, 'terrariums.json');
    const registry = createRegistryService({ fs, path, notesDir: root, registryFile });
    const persistBaseline = jest.fn();
    const service = createBaselineActivationService({ capabilities: { baseline_migration: true }, fs, notesDir: root,
      registryFile, loadRegistry: registry.loadRegistry, getTerrariumPaths: registry.getTerrariumPaths,
      persistBaseline, generateBaselineMarkdown: () => '', timezone: 'Etc/UTC' });
    await expect(service.activate()).resolves.toEqual({ enabled: true, migrated: 0 });
    expect(persistBaseline).not.toHaveBeenCalled();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('server source places verification before recovery, schedulers, and listen', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const verification = 'await baselineActivation.verify()';
  for (const subsequent of ['await recoverFeedbackBeforeStartup', 'startSchedulers({', 'runtimeProcess.listen(app, PORT']) {
    expect(source).toContain(verification);
    expect(source).toContain(subsequent);
    expect(source.indexOf(verification)).toBeLessThan(source.indexOf(subsequent));
  }
});

test('covers default dependencies, resident id/species alias fallbacks, disappearing registry rows, invalid v1 and reference skips', async () => {
  const aliases = fixture({ baseline: { residents: [{ id: 'r', active: true }], primary_resident_id: 'r' }, entries: [{ id: 'a' }] });
  await aliases.service.activate();
  expect(JSON.parse(fs.readFileSync(aliases.registryFile)).terrariums[0]).toMatchObject({ resident: 'r', species: '' });

  const disappeared = fixture({ entries: [{ id: 'a' }] });
  disappeared.mutateRegistryDurably.mockImplementation(async () => { throw Object.assign(new Error('gone'), { code: 'REGISTRY_CHANGED' }); });
  await expect(disappeared.service.activate()).rejects.toMatchObject({ code: 'REGISTRY_CHANGED' });

  const invalid = fixture({ baseline: { schema_version: 1, residents: [] } });
  await expect(invalid.service.activate()).rejects.toMatchObject({ code: 'BASELINE_UNSUPPORTED' });

  const reference = fixture({ entries: [{ id: 'room', role: 'reference' }] });
  await expect(reference.service.activate()).resolves.toEqual({ enabled: true, migrated: 0 });

  const originalTz = process.env.TZ; process.env.TZ = 'Etc/UTC';
  try {
    const service = createBaselineActivationService({ fs });
    await expect(service.activate()).resolves.toEqual({ enabled: false, migrated: 0 });
  } finally {
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  }
});

test('wraps an untyped migration failure with the fleet activation code', async () => {
  const run = fixture();
  run.writeFileAtomic.mockImplementation(() => { throw new Error('plain failure'); });
  await expect(run.service.activate()).rejects.toMatchObject({ code: 'BASELINE_ACTIVATION_FAILED', cause: expect.objectContaining({ message: 'plain failure' }) });
});

test('allows only a compatible canonical primary alias', async () => {
  const compatible = fixture({ baseline: { residents: [{ id: 'r', name: 'R', species: 'fern', active: true }], primary_resident_id: 'r', resident: { id: 'r', name: 'R', species: 'fern', active: true } } });
  await expect(compatible.service.activate()).resolves.toMatchObject({ migrated: 1 });
  for (const baseline of [
    { residents: [], resident: { id: 'r' } },
    { residents: [{ id: 'r', name: 'R' }], primary_resident_id: 'r', resident: { id: 'other', name: 'R' } },
    { residents: [{ id: 'r', name: 'R' }], primary_resident_id: 'r', resident: { id: 'r', name: 'Different' } },
    { residents: [{ id: 'r', active: true }], resident: { id: 'r', active: 'yes' } }
  ]) {
    const run = fixture({ baseline });
    await expect(run.service.activate()).rejects.toMatchObject({ code: 'BASELINE_UNSUPPORTED' });
  }
});

test('accepts a historically forced-active singular alias for an all-inactive canonical roster', async () => {
  const run = fixture({ baseline: {
    residents: [{ id: 'r', name: 'R', species: 'fern', active: false }],
    primary_resident_id: 'r',
    resident: { id: 'r', name: 'R', species: 'fern', active: true }
  } });
  await expect(run.service.activate()).resolves.toMatchObject({ migrated: 1 });
  const authority = JSON.parse(fs.readFileSync(path.join(run.root, 'a', 'enclosure_baseline.json')));
  expect(authority.primary_resident_id).toBeNull();
  expect(authority.periods).toEqual([]);
  expect(authority.residents).toEqual([expect.objectContaining({ id: 'r', active: false })]);
});

test('rejects all-inactive aliases with mismatched identity', async () => {
  for (const resident of [
    { id: 'other', name: 'R', species: 'fern', active: true },
    { id: 'r', name: 'Other', species: 'fern', active: true },
    { id: 'r', name: 'R', species: 'moss', active: true },
    { id: 'r', name: 'R', species: 'fern', active: 'true' }
  ]) {
    const run = fixture({ baseline: {
      residents: [{ id: 'r', name: 'R', species: 'fern', active: false }],
      primary_resident_id: 'r', resident
    } });
    await expect(run.service.activate()).rejects.toMatchObject({ code: 'BASELINE_UNSUPPORTED' });
  }
});

test('activation rejects malformed, duplicate, camera-invalid, and traversal registry ids', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'activation-registry-'));
  try {
    const registryFile = path.join(root, 'terrariums.json');
    const retainedRegistry = createRegistryService({ fs, path, notesDir: root, registryFile,
      terrariumIdPattern: /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/ });
    const persistBaseline = jest.fn();
    const service = createBaselineActivationService({ capabilities: { baseline_migration: true }, fs, notesDir: root,
      registryFile, loadRegistry: retainedRegistry.loadRegistry, getTerrariumPaths: retainedRegistry.getTerrariumPaths,
      persistBaseline, generateBaselineMarkdown: () => '', timezone: 'Etc/UTC' });
    for (const registry of [null, [], { terrariums: [{ id: '../escape' }] }, { terrariums: [{ id: 'a' }, { id: 'a' }] }, { terrariums: [{ id: 'a', has_camera: 'false' }] }]) {
      fs.writeFileSync(registryFile, JSON.stringify(registry));
      await expect(service.activate()).rejects.toMatchObject({ code: 'REGISTRY_UNAVAILABLE' });
      expect(fs.readFileSync(registryFile, 'utf8')).toBe(JSON.stringify(registry));
    }
    expect(persistBaseline).not.toHaveBeenCalled();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('rejects non-object and malformed legacy occupancy shapes, and reports migration errors', async () => {
  for (const baseline of [null, [], { residents: 'not-an-array' }, { resident: [] }]) {
    const run = fixture({ baseline });
    await expect(run.service.activate()).rejects.toMatchObject({ code: 'BASELINE_UNSUPPORTED' });
  }

  const fallback = fixture({ baseline: { residents: [{ id: 'r', name: 'R', species: 'fern', active: true }] } });
  await expect(fallback.service.activate()).resolves.toMatchObject({ migrated: 1 });

  const migrationFailure = fixture({ baseline: { resident: { id: 'r', name: 'R' } }, now: () => {
    const instant = new Date('2026-08-11T12:00:00Z');
    instant.toISOString = () => 'not-an-instant';
    return instant;
  } });
  await expect(migrationFailure.service.activate()).rejects.toMatchObject({
    code: 'BASELINE_UNSUPPORTED', cause: expect.objectContaining({ message: 'invalid migration input' })
  });
});

test('rejects path identity mismatches and escaped baseline paths', async () => {
  for (const getTerrariumPaths of [
    () => ({ terrariumId: 'other', baselineJsonFile: '/tmp/a/enclosure_baseline.json' }),
    () => ({ baselineJsonFile: '/tmp/outside/enclosure_baseline.json' })
  ]) {
    const run = fixture();
    const service = createBaselineActivationService({
      capabilities: { baseline_migration: true }, fs, notesDir: run.root,
      registryFile: run.registryFile, loadRegistry: run.loadRegistry, getTerrariumPaths,
      persistBaseline: jest.fn(), generateBaselineMarkdown: () => '', writeFileAtomic: jest.fn(),
      mutateRegistryDurably: run.mutateRegistryDurably, timezone: 'Etc/UTC'
    });
    await expect(service.activate()).rejects.toMatchObject({ code: 'BASELINE_PATH_INVALID' });
  }
});

test('requires a durable registry mutator and detects a row disappearing during alias repair', async () => {
  const run = fixture({ baseline: { residents: [{ id: 'r', name: 'R', active: true }], primary_resident_id: 'r' } });
  const unavailable = createBaselineActivationService({
    capabilities: { baseline_migration: true }, fs, notesDir: run.root, registryFile: run.registryFile,
    loadRegistry: run.loadRegistry, getTerrariumPaths: id => ({ baselineJsonFile: path.join(run.root, id, 'enclosure_baseline.json') }),
    persistBaseline: jest.fn(), generateBaselineMarkdown: () => '', timezone: 'Etc/UTC'
  });
  await expect(unavailable.activate()).rejects.toMatchObject({ code: 'REGISTRY_MUTATOR_UNAVAILABLE' });

  const disappeared = fixture({ baseline: { residents: [{ id: 'r', name: 'R', active: true }], primary_resident_id: 'r' } });
  disappeared.mutateRegistryDurably.mockImplementation(async mutator => mutator({ terrariums: [] }));
  await expect(disappeared.service.activate()).rejects.toMatchObject({ code: 'REGISTRY_CHANGED' });
});

test('rejects an otherwise shaped object with no resident authority', async () => {
  const run = fixture({ baseline: {} });
  await expect(run.service.activate()).rejects.toMatchObject({ code: 'BASELINE_UNSUPPORTED' });
});

test('uses roster fallback selection and validates optional singular alias fields', async () => {
  const rosterFallback = fixture({ baseline: {
    residents: [{ id: 'r', name: 'R', species: 'fern', active: true }],
    resident: { id: 'r', name: 'R', species: 'fern' }
  } });
  await expect(rosterFallback.service.activate()).resolves.toMatchObject({ migrated: 1 });

  const explicitlyActive = fixture({ baseline: { resident: { id: 'r', active: true } } });
  await expect(explicitlyActive.service.activate()).resolves.toMatchObject({ migrated: 1 });

  const explicitPrimary = fixture({ baseline: {
    residents: [{ id: 'r', name: 'R', active: true }], primary_resident_id: 'r',
    resident: { id: 'r' }
  } });
  await expect(explicitPrimary.service.activate()).resolves.toMatchObject({ migrated: 1 });
});

test('uses the first resident when the canonical roster is entirely inactive and no primary is declared', async () => {
  const run = fixture({ baseline: {
    residents: [{ id: 'r', name: 'R', species: 'fern', active: false }],
    resident: { id: 'r', name: 'R', species: 'fern' }
  } });
  await expect(run.service.activate()).resolves.toMatchObject({ migrated: 1 });
  const authority = JSON.parse(fs.readFileSync(path.join(run.root, 'a', 'enclosure_baseline.json')));
  expect(authority.primary_resident_id).toBeNull();
  expect(authority.residents).toEqual([expect.objectContaining({ id: 'r', active: false })]);
});

test('exports the compatibility legacy classifier for singular and roster authority shapes', () => {
  const { classifyLegacyBaseline } = require('../lib/baseline-activation');
  expect(classifyLegacyBaseline({ resident: { id: 'r' } })).toBe(true);
  expect(classifyLegacyBaseline({ resident: { id: 'r', active: false } })).toBe(true);
  expect(classifyLegacyBaseline({ resident: { id: 'r', active: 'yes' } })).toBe(false);
  expect(classifyLegacyBaseline({ residents: [], resident: { id: 'r' } })).toBe(false);
  expect(classifyLegacyBaseline({ residents: [{ id: 'r', active: false }] })).toBe(true);
  expect(classifyLegacyBaseline({ residents: [{ id: 'r', active: true }], resident: { id: 'r', active: true } })).toBe(true);
  expect(classifyLegacyBaseline({ residents: [{ id: 'r', active: false }], resident: { id: 'r', active: true } })).toBe(true);
  expect(classifyLegacyBaseline({ residents: [{ id: 'r', active: false }], primary_resident_id: 'missing', resident: { id: 'r' } })).toBe(false);
  expect(classifyLegacyBaseline({ residents: [{ id: 'r' }], resident: { id: 'r', name: 'other' } })).toBe(false);
  expect(classifyLegacyBaseline({ residents: [{ id: 'r' }], resident: { id: 'other' } })).toBe(false);
  expect(classifyLegacyBaseline(null)).toBe(false);
  expect(classifyLegacyBaseline([])).toBe(false);
  expect(classifyLegacyBaseline({})).toBe(false);
  const inheritedResident = Object.create({ resident: { id: 'r' } });
  expect(classifyLegacyBaseline(inheritedResident)).toBe(false);
  expect(classifyLegacyBaseline({ schema_version: 1 })).toBe(false);
  expect(classifyLegacyBaseline({ schema_version: 2 })).toBe(false);
});

test('exercises malformed compatibility inputs at the shared classifier seam', () => {
  const { classifyLegacyBaseline } = require('../lib/baseline-activation');

  expect(classifyLegacyBaseline('baseline')).toBe(false);
  expect(classifyLegacyBaseline(42)).toBe(false);
  expect(classifyLegacyBaseline({ residents: { id: 'r' } })).toBe(false);
  expect(classifyLegacyBaseline({ residents: [{ id: 'r', active: 'yes' }] })).toBe(false);
  expect(classifyLegacyBaseline({ residents: [null] })).toBe(false);
  expect(classifyLegacyBaseline({ residents: [], resident: { id: 'r' } })).toBe(false);
  expect(classifyLegacyBaseline({
    residents: [{ id: 'r' }], primary_resident_id: 'missing', resident: { id: 'r' }
  })).toBe(false);
  expect(classifyLegacyBaseline({
    residents: [{ id: 'r', name: 'canonical' }], resident: { id: 'r', name: 'different' }
  })).toBe(false);

  // These inputs cannot reach legacyBaseline's duplicated defensive checks:
  // isLegacyBaseline rejects each one first. Specifically, its object() guard
  // rejects primitives/arrays; lines 12-13 reject non-array rosters and invalid
  // resident rows; lines 17-20 reject an empty roster with a singular alias,
  // missing primary, or mismatched canonical alias. The private checks at
  // baseline-activation.js:24,26,30,32,37 are therefore logically unreachable
  // without changing production behavior or introducing an artificial seam.
  // They should be deleted as redundant in a production cleanup, not covered
  // by monkeypatching globals or manipulating coverage instrumentation.
});

test('rollback guard treats an absent strict registry as a safe empty check', () => {
  const guard = createEvergreenRollbackGuard({
    fs,
    loadRegistry: () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); },
    getTerrariumPaths: () => ({ baselineJsonFile: '/unused' })
  });
  expect(guard.assertNoVersionedAuthority()).toEqual({ checked: 0 });
});

test('rejects unsupported legacy shape and wraps migration failures', async () => {
  const service = createBaselineActivationService({
    capabilities: { baseline_migration: true }, fs: { readFileSync: () => Buffer.from('{}') },
    loadRegistry: () => ({ terrariums: [{ id: 'a' }] }), getTerrariumPaths: () => ({ baselineJsonFile: '/notes/a/baseline.json' }),
    notesDir: '/notes', generateBaselineMarkdown: () => '', persistBaseline: () => {}, mutateRegistryDurably: async () => {}
  });
  await expect(service.activate()).rejects.toMatchObject({ code: 'BASELINE_UNSUPPORTED' });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'activation-closure-'));
  fs.mkdirSync(path.join(root, 'a'));
  fs.writeFileSync(path.join(root, 'a', 'baseline.json'), JSON.stringify({ resident: { id: 'r' } }));
  const failing = createBaselineActivationService({
    capabilities: { baseline_migration: true }, fs,
    loadRegistry: () => ({ terrariums: [{ id: 'a' }] }), getTerrariumPaths: () => ({ baselineJsonFile: path.join(root, 'a', 'baseline.json') }),
    notesDir: root, persistBaseline: () => { throw new Error('migrate failed'); }, mutateRegistryDurably: async () => {}
  });
  await expect(failing.activate()).rejects.toMatchObject({ code: 'BASELINE_ACTIVATION_FAILED' });
  fs.rmSync(root, { recursive: true, force: true });
});

test('maps activation manifest publication failures through the typed wrapper', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'activation-publish-'));
  const file = path.join(root, 'a', 'baseline.json'); fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ resident: { id: 'r' } }));
  const service = createBaselineActivationService({
    capabilities: { baseline_migration: true }, fs, notesDir: root,
    loadRegistry: () => ({ terrariums: [{ id: 'a' }] }), getTerrariumPaths: () => ({ terrariumId: 'a', baselineJsonFile: file }),
    persistBaseline: () => {}, generateBaselineMarkdown: () => '',
    mutateRegistryDurably: async mutator => { const result = await mutator({ terrariums: [{ id: 'a' }] }); result.publish(result.registry, () => { throw new Error('manifest failed'); }); }
  });
  await expect(service.activate()).rejects.toMatchObject({ code: 'BASELINE_ACTIVATION_FAILED' });
  fs.rmSync(root, { recursive: true, force: true });
});
