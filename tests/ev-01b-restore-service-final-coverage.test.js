'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createResidentLifecycleService } = require('../lib/services/resident-lifecycle');
const { createRestoreLifecycleAdapter } = require('../lib/restore-lifecycle-adapter');
const { createRestoreApplyEngine } = require('../lib/restore-apply');
const { assertRestoreManifestPathAllowed, buildRestorePreview } = require('../lib/restore-preview');
const { createRegistryService } = require('../lib/services/registry');
const { createZipBuffer } = require('../lib/archive-helper');

const roots = [];
const epoch = 'a'.repeat(64);
function registryPlan(expectedRegistry, targetRegistry) {
  const expected = expectedRegistry.terrariums.find(item => item?.id === 'alpha') || null;
  const target = targetRegistry.terrariums.find(item => item?.id === 'alpha') || null;
  const descriptor = registry => Object.prototype.hasOwnProperty.call(registry, 'default_terrarium')
    ? { exists: true, value: registry.default_terrarium } : { exists: false };
  return { repairIds: ['alpha'], expected: { alpha: expected }, target: { alpha: target }, expectedRegistry, targetRegistry,
    topLevel: { default_terrarium: descriptor(expectedRegistry), target: { default_terrarium: descriptor(targetRegistry) } } };
}
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ev-01b-final-')); roots.push(root);
  const p = { terrariumId: 'alpha', terrarium: { id: 'alpha' }, baselineJsonFile: path.join(root, 'enclosure_baseline.json'), baselineFile: path.join(root, 'enclosure_baseline.txt') };
  const authority = Buffer.from(JSON.stringify({ schema_version: 2, context_epoch: epoch, residents: [], primary_resident_id: null }));
  fs.writeFileSync(p.baselineJsonFile, authority);
  const service = createResidentLifecycleService({ fs, generateBaselineMarkdown: () => '# empty\n', syncRegistryPrimaryResident: jest.fn() });
  return { root, p, authority, service };
}
afterAll(() => roots.forEach(root => fs.rmSync(root, { recursive: true, force: true })));

test('restore journals validate strict schema, registry entries, markdown and authority states', () => {
  const f = fixture();
  const record = f.service.prepareRestoreRepairLocked(f.p, { targetBytes: f.authority, markdownBytes: Buffer.from('# empty\n'), expectedRegistryEntry: { id: 'alpha', role: 'animal' }, targetRegistryEntry: { id: 'alpha', role: 'animal' } });
  expect(record.target_authority.epoch).toBe(epoch);
  expect(f.service.completeRestoreRepairLocked(f.p, epoch)).toEqual(expect.objectContaining({ alias_intent: null }));
  f.service.markRestorePublicationCompletedLocked(f.p);
  const file = path.join(`${f.p.baselineJsonFile}.restore-repair-journals`, 'alpha.json');
  const original = JSON.parse(fs.readFileSync(file));
  for (const key of ['version', 'terrarium_id', 'expected_authority', 'target_authority', 'expected_registry', 'target_registry']) {
    const bad = structuredClone(original); delete bad[key]; fs.writeFileSync(file, JSON.stringify(bad));
    expect(() => f.service.finalizeRestoreRepairLocked(f.p, { epoch })).toThrow('Corrupt restore');
  }
  fs.writeFileSync(file, JSON.stringify(original));
  fs.writeFileSync(f.p.baselineFile, '# empty\n');
  expect(f.service.finalizeRestoreRepairLocked(f.p, { epoch, verifyRegistry: () => true })).toEqual({ finalized: true });
});

test('publication proof is durable across service recreation and malformed markers fail closed', () => {
  const f = fixture();
  f.service.prepareRestoreRepairLocked(f.p, { targetBytes: f.authority, expectedRegistryEntry: { id: 'alpha' }, targetRegistryEntry: { id: 'alpha' } });
  f.service.completeRestoreRepairLocked(f.p, epoch);
  expect(() => f.service.finalizeRestoreRepairLocked(f.p, { epoch })).toThrow('verification failed');
  f.service.markRestorePublicationCompletedLocked(f.p);
  const restarted = createResidentLifecycleService({ fs, generateBaselineMarkdown: () => '# empty\n', syncRegistryPrimaryResident: jest.fn() });
  expect(restarted.finalizeRestoreRepairLocked(f.p, { epoch, verifyRegistry: () => true })).toEqual({ finalized: true });

  const malformed = fixture();
  malformed.service.prepareRestoreRepairLocked(malformed.p, { targetBytes: malformed.authority });
  const journal = path.join(`${malformed.p.baselineJsonFile}.restore-repair-journals`, 'alpha.json');
  const record = JSON.parse(fs.readFileSync(journal)); delete record.publication_completed;
  fs.writeFileSync(journal, JSON.stringify(record));
  expect(() => malformed.service.markRestorePublicationCompletedLocked(malformed.p)).toThrow(expect.objectContaining({ code: 'LIFECYCLE_DURABLE_STATE_CORRUPT' }));
});

test('abandon removes preimage and target/new-unregistered journals, retains unsafe existing commit', () => {
  const f = fixture();
  f.service.prepareRestoreRepairLocked(f.p, { targetBytes: Buffer.from(JSON.stringify({ context_epoch: epoch })), expectedRegistryEntry: null, targetRegistryEntry: null });
  expect(f.service.abandonRestoreRepairLocked(f.p)).toEqual({ abandoned: true });
  f.service.prepareRestoreRepairLocked(f.p, { targetBytes: f.authority });
  fs.writeFileSync(f.p.baselineJsonFile, 'changed');
  expect(() => f.service.abandonRestoreRepairLocked(f.p)).toThrow('safely abandon');
  expect(fs.readdirSync(`${f.p.baselineJsonFile}.restore-repair-journals`)).toHaveLength(1);
});

test('adapter covers held and unheld prepare/apply/finalize/abandon and defaults', async () => {
  const f = fixture(); const calls = [];
  const lifecycle = {
    assertRepairClearLocked: jest.fn(),
    prepareRestoreRepairLocked: jest.fn(),
    completeRestoreRepairLocked: jest.fn(() => ({ alias_intent: null })),
    finalizeRestoreRepairLocked: jest.fn(),
    abandonRestoreRepairLocked: jest.fn()
  };
  const adapter = createRestoreLifecycleAdapter({ fs, lifecycleService: lifecycle, getTerrariumPaths: () => f.p, loadRegistry: () => ({ terrariums: [{ id: 'alpha', role: 'animal' }] }), getRegistryTerrariums: r => r.terrariums, lock: async (_file, cb) => { calls.push('lock'); return cb(); } });
  const plan = { entries: { 'notes/alpha/enclosure_baseline.json': { buffer: f.authority }, 'notes/alpha/enclosure_baseline.txt': { buffer: Buffer.from('# empty') } } };
  const rawRegistry = { terrariums: [{ id: 'alpha', role: 'animal' }] };
  const restorePlan = registryPlan(rawRegistry, rawRegistry);
  await adapter.prepareRestore({ terrariumIds: ['alpha'], restoredEpochs: { alpha: epoch }, incomingTerrariums: [{ id: 'alpha' }], preparedPlan: plan, registryPlan: restorePlan });
  await adapter.prepareRestore({ terrariumIds: ['alpha'], restoredEpochs: { alpha: epoch }, preparedPlan: plan, registryPlan: restorePlan, baselineLocksHeld: new Set(['alpha']) });
  await adapter.applyRestore({ terrariumIds: ['alpha'], restoredEpochs: { alpha: epoch } });
  await adapter.applyRestore({ terrariumIds: ['alpha'], restoredEpochs: {} });
  await adapter.finalizeRestore({ terrariumIds: ['alpha'], restoredEpochs: { alpha: epoch }, verifyRegistry: () => true });
  await adapter.abandonRestore({ terrariumIds: ['alpha'], baselineLocksHeld: new Set(['alpha']) });
  expect(calls.length).toBeGreaterThan(0);
});

test('public raw registry accessor and protected restore paths reject manifest and ZIP names', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-')); roots.push(root);
  const registryFile = path.join(root, 'terrariums.json'); fs.writeFileSync(registryFile, JSON.stringify({ terrariums: [{ id: 'alpha' }] }));
  const registry = createRegistryService({ fs, path, notesDir: root, publicDir: root, registryFile, terrariumIdPattern: /^[a-z]+$/, writeFileAtomic: (f, b) => fs.writeFileSync(f, b) });
  expect(registry.getRawRegistryTerrariums()[0].id).toBe('alpha');
  for (const name of ['notes/alpha/enclosure_baseline.json.restore-repair-journals/x', 'notes/terrariums.json.publication-journal']) {
    expect(() => assertRestoreManifestPathAllowed(name, { terrariums: [{ id: 'alpha' }] })).toThrow('Unsupported');
  }
});

test('restore preview rejects a protected journal ZIP entry before reading its manifest', async () => {
  const archive = await createZipBuffer([
    { name: 'backup-manifest.json', buffer: Buffer.from('{}') },
    { name: 'notes/alpha/enclosure_baseline.json.restore-repair-journals/alpha.json', buffer: Buffer.from('{}') }
  ]);
  await expect(buildRestorePreview({ buffer: archive.buffer, notesDir: roots[0] })).rejects.toMatchObject({ code: 'UNSUPPORTED_MANIFEST_PATH' });
});

test.each([
  ['wrong version', record => { record.version = 1; }],
  ['wrong filename id', record => { record.terrarium_id = 'other'; }],
  ['bad expected authority keys', record => { record.expected_authority.extra = true; }],
  ['bad expected authority hash', record => { record.expected_authority.hash = 'bad'; }],
  ['bad target authority bytes', record => { record.target_authority.bytes = '***'; }],
  ['bad target authority hash', record => { record.target_authority.hash = '0'.repeat(64); }],
  ['bad target epoch', record => { record.target_authority.epoch = 'bad'; }],
  ['bad expected registry keys', record => { record.expected_registry.extra = true; }],
  ['bad expected registry existence', record => { record.expected_registry.exists = !record.expected_registry.exists; }],
  ['bad expected registry bytes', record => { record.expected_registry.bytes = '***'; record.expected_registry.exists = true; }],
  ['bad target registry hash', record => { record.target_registry.hash = '0'.repeat(64); }],
  ['bad markdown keys', record => { record.markdown.extra = true; }],
  ['bad markdown target', record => { record.markdown.target = 3; }],
  ['bad markdown bytes', record => { record.markdown.bytes = '***'; }],
  ['bad markdown hash', record => { record.markdown.hash = '0'.repeat(64); }],
  ['bad alias keys', record => { record.alias_intent = { name: 'A', species: 'B', extra: true }; }]
])('strict restore journal rejects %s', (_name, mutate) => {
  const f = fixture();
  f.service.prepareRestoreRepairLocked(f.p, { targetBytes: f.authority, markdownBytes: Buffer.from('# empty\n'), aliasIntent: { name: 'A', species: 'B' }, expectedRegistryEntry: { id: 'alpha' }, targetRegistryEntry: { id: 'alpha' } });
  const file = path.join(`${f.p.baselineJsonFile}.restore-repair-journals`, 'alpha.json');
  const record = JSON.parse(fs.readFileSync(file));
  mutate(record);
  fs.writeFileSync(file, JSON.stringify(record));
  expect(() => f.service.finalizeRestoreRepairLocked(f.p, { epoch })).toThrow(expect.objectContaining({ code: 'LIFECYCLE_DURABLE_STATE_CORRUPT' }));
});

test('strict restore journal rejects cross-terrarium Markdown and registry targets', () => {
  const digest = value => require('crypto').createHash('sha256').update(Buffer.from(JSON.stringify(value))).digest('hex');
  for (const mutate of [
    (record, f) => { record.markdown.target = path.join(f.root, 'other', 'baseline.txt'); },
    record => { const entry = { id: 'other' }; record.expected_registry = { exists: true, bytes: Buffer.from(JSON.stringify(entry)).toString('base64'), hash: digest(entry) }; },
    record => { const entry = { id: 'other' }; record.target_registry = { exists: true, bytes: Buffer.from(JSON.stringify(entry)).toString('base64'), hash: digest(entry) }; }
  ]) {
    const f = fixture();
    f.service.prepareRestoreRepairLocked(f.p, { targetBytes: f.authority, markdownBytes: Buffer.from('# empty\n'), expectedRegistryEntry: { id: 'alpha' }, targetRegistryEntry: { id: 'alpha' } });
    const file = path.join(`${f.p.baselineJsonFile}.restore-repair-journals`, 'alpha.json');
    const record = JSON.parse(fs.readFileSync(file)); mutate(record, f); fs.writeFileSync(file, JSON.stringify(record));
    expect(() => f.service.finalizeRestoreRepairLocked(f.p, { epoch })).toThrow(expect.objectContaining({ code: 'LIFECYCLE_DURABLE_STATE_CORRUPT' }));
  }
});

test('adapter null-primary target explicitly clears stale resident aliases', async () => {
  const f = fixture(); const prepared = [];
  const lifecycle = { assertRepairClearLocked: jest.fn(), prepareRestoreRepairLocked: jest.fn((_p, value) => prepared.push(value)), completeRestoreRepairLocked: jest.fn(), finalizeRestoreRepairLocked: jest.fn(), abandonRestoreRepairLocked: jest.fn() };
  const registry = { terrariums: [{ id: 'alpha', resident: 'Stale', species: 'old', unrelated: 'keep' }] };
  const adapter = createRestoreLifecycleAdapter({ fs, lifecycleService: lifecycle, getTerrariumPaths: () => f.p, loadRegistry: () => registry, getRegistryTerrariums: value => value.terrariums, lock: async (_file, callback) => callback() });
  const expectedRegistry = { terrariums: [{ id: 'alpha', resident: 'Stale', species: 'old', unrelated: 'keep' }] };
  const targetRegistry = { terrariums: [{ id: 'alpha', unrelated: 'keep' }] };
  await adapter.prepareRestore({ terrariumIds: ['alpha'], restoredEpochs: { alpha: epoch }, incomingTerrariums: [{ id: 'alpha' }], preparedPlan: { entries: { 'notes/alpha/enclosure_baseline.json': { buffer: f.authority } } }, registryPlan: registryPlan(expectedRegistry, targetRegistry) });
  expect(prepared[0].targetRegistry.terrariums[0]).toEqual({ id: 'alpha', unrelated: 'keep' });
});

test('restore completion/finalization and abandonment cover every authority state', () => {
  const f = fixture();
  expect(() => f.service.completeRestoreRepairLocked(f.p, epoch)).toThrow('missing');
  f.service.prepareRestoreRepairLocked(f.p, { targetBytes: f.authority, markdownBytes: Buffer.from('# empty\n'), expectedRegistryEntry: { id: 'alpha' }, targetRegistryEntry: { id: 'alpha' } });
  f.service.markRestorePublicationCompletedLocked(f.p);
  expect(() => f.service.completeRestoreRepairLocked(f.p, 'b'.repeat(64))).toThrow('does not match');
  fs.writeFileSync(f.p.baselineFile, 'wrong');
  expect(() => f.service.finalizeRestoreRepairLocked(f.p, { epoch })).toThrow('Markdown');
  fs.writeFileSync(f.p.baselineFile, '# empty\n');
  expect(() => f.service.finalizeRestoreRepairLocked(f.p, { epoch, verifyRegistry: () => false })).toThrow('registry');
  expect(fs.readdirSync(`${f.p.baselineJsonFile}.restore-repair-journals`)).toHaveLength(1);

  const third = fixture();
  third.service.prepareRestoreRepairLocked(third.p, { targetBytes: third.authority, expectedRegistryEntry: { id: 'alpha' }, targetRegistryEntry: { id: 'alpha' } });
  fs.writeFileSync(third.p.baselineJsonFile, 'third-state');
  expect(() => third.service.abandonRestoreRepairLocked(third.p)).toThrow('safely abandon');
});

test('adapter and restore engine optional hooks cover missing entries, epochs, and held locks', async () => {
  const f = fixture();
  const lifecycle = { assertRepairClearLocked: jest.fn(), prepareRestoreRepairLocked: jest.fn(), completeRestoreRepairLocked: jest.fn(), finalizeRestoreRepairLocked: jest.fn(), abandonRestoreRepairLocked: jest.fn() };
  const adapter = createRestoreLifecycleAdapter({ fs, lifecycleService: lifecycle, getTerrariumPaths: () => f.p,
    loadRegistry: () => ({ terrariums: [{ id: 'alpha' }] }), getRegistryTerrariums: value => value.terrariums, lock: async (_file, callback) => callback() });
  await expect(adapter.prepareRestore({ terrariumIds: ['alpha'], restoredEpochs: {}, preparedPlan: { entries: {} } })).resolves.toEqual({ prepared: true });
  await expect(adapter.prepareRestore({ terrariumIds: ['alpha'], restoredEpochs: { alpha: epoch }, preparedPlan: { entries: {} } })).rejects.toMatchObject({ code: 'LIFECYCLE_REPAIR_PENDING' });
  await adapter.finalizeRestore({ terrariumIds: ['alpha'], restoredEpochs: {}, baselineLocksHeld: new Set(['alpha']) });
  await adapter.abandonRestore({ terrariumIds: ['alpha'], baselineLocksHeld: new Set(['alpha']) });
  expect(lifecycle.abandonRestoreRepairLocked).toHaveBeenCalled();
});

test('restore journal supports null registry entries, null Markdown/alias, and empty finalization', () => {
  const f = fixture();
  const record = f.service.prepareRestoreRepairLocked(f.p, {
    targetBytes: f.authority, expectedRegistryEntry: null, targetRegistryEntry: null,
    expectedRegistry: { terrariums: [] }, targetRegistry: { terrariums: [] }
  });
  expect(record.expected_registry).toEqual({ exists: false, bytes: null, hash: null });
  expect(record.target_registry).toEqual({ exists: false, bytes: null, hash: null });
  expect(record.markdown).toBeNull();
  expect(record.alias_intent).toBeNull();
  expect(f.service.completeRestoreRepairLocked(f.p, epoch).alias_intent).toBeNull();
  f.service.markRestorePublicationCompletedLocked(f.p);
  expect(f.service.finalizeRestoreRepairLocked(f.p, { epoch })).toEqual({ finalized: true });
  expect(f.service.finalizeRestoreRepairLocked(f.p, { epoch })).toEqual({ finalized: true });
});

test('adapter covers held prepare/apply/finalize and unheld abandon callbacks', async () => {
  const f = fixture(); const events = [];
  const lifecycle = {
    assertRepairClearLocked: jest.fn(),
    prepareRestoreRepairLocked: jest.fn(() => events.push('prepare')),
    completeRestoreRepairLocked: jest.fn(() => ({ alias_intent: null })),
    finalizeRestoreRepairLocked: jest.fn(() => events.push('finalize')),
    abandonRestoreRepairLocked: jest.fn(() => events.push('abandon'))
  };
  const adapter = createRestoreLifecycleAdapter({ fs, lifecycleService: lifecycle, getTerrariumPaths: () => f.p,
    loadRegistry: () => ({ terrariums: [{ id: 'alpha' }] }), getRegistryTerrariums: value => value.terrariums,
    lock: async (_file, callback) => { events.push('lock'); return callback(); } });
  const plan = { entries: { 'notes/alpha/enclosure_baseline.json': { buffer: f.authority } } };
  const rawRegistry = { terrariums: [{ id: 'alpha' }] };
  await adapter.prepareRestore({ terrariumIds: ['alpha'], restoredEpochs: { alpha: epoch }, incomingTerrariums: [{ id: 'alpha' }], preparedPlan: plan, registryPlan: registryPlan(rawRegistry, rawRegistry), baselineLocksHeld: new Set(['alpha']), expectedRegistry: rawRegistry });
  await adapter.applyRestore({ terrariumIds: ['alpha'], restoredEpochs: { alpha: epoch }, incomingTerrariums: [{ id: 'alpha' }], baselineLocksHeld: new Set(['alpha']), publishRegistry: false });
  await adapter.finalizeRestore({ terrariumIds: ['alpha'], restoredEpochs: { alpha: epoch }, incomingTerrariums: [{ id: 'alpha' }], baselineLocksHeld: new Set(['alpha']) });
  await adapter.abandonRestore({ terrariumIds: ['alpha'], incomingTerrariums: [{ id: 'alpha' }] });
  expect(events).toEqual(expect.arrayContaining(['prepare', 'finalize', 'abandon', 'lock']));
});

test('restore journal enumeration and Markdown schema failures are typed', () => {
  const denied = fixture();
  const deniedFs = { ...fs, readdirSync: file => {
    if (String(file).includes('restore-repair-journals')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return fs.readdirSync(file);
  } };
  const deniedService = createResidentLifecycleService({ fs: deniedFs });
  expect(() => deniedService.hasPendingRepair(denied.p)).toThrow(expect.objectContaining({ code: 'LIFECYCLE_DURABLE_STATE_CORRUPT' }));

  const markdown = fixture();
  markdown.service.prepareRestoreRepairLocked(markdown.p, { targetBytes: markdown.authority, markdownBytes: Buffer.from('# empty\n'), expectedRegistry: { terrariums: [{ id: 'alpha' }] }, targetRegistry: { terrariums: [{ id: 'alpha' }] } });
  const file = path.join(`${markdown.p.baselineJsonFile}.restore-repair-journals`, 'alpha.json');
  const record = JSON.parse(fs.readFileSync(file));
  record.markdown = { target: markdown.p.baselineFile, bytes: Buffer.from('# changed').toString('base64'), hash: '0'.repeat(64) };
  fs.writeFileSync(file, JSON.stringify(record));
  expect(() => markdown.service.finalizeRestoreRepairLocked(markdown.p, { epoch })).toThrow('Corrupt restore Markdown');
});

test('adapter derives registry entries and executes finalize verifier callback', async () => {
  const f = fixture();
  const prepared = [];
  const lifecycle = {
    assertRepairClearLocked: jest.fn(),
    prepareRestoreRepairLocked: jest.fn((_paths, value) => prepared.push(value)),
    completeRestoreRepairLocked: jest.fn(() => ({ alias_intent: { name: 'A', species: 'B' } })),
    finalizeRestoreRepairLocked: jest.fn((_paths, { verifyRegistry }) => { expect(verifyRegistry({ name: 'A', species: 'B' })).toBe(true); }),
    abandonRestoreRepairLocked: jest.fn()
  };
  const registry = { terrariums: [{ id: 'alpha', name: 'Habitat', resident: 'Old', species: 'old' }] };
  const adapter = createRestoreLifecycleAdapter({ fs, lifecycleService: lifecycle, getTerrariumPaths: () => f.p,
    loadRegistry: () => registry, getRegistryTerrariums: value => value.terrariums, lock: async (_file, callback) => callback() });
  const authority = JSON.parse(f.authority.toString());
  authority.residents = [{ id: 'resident', name: 'A', species: 'B' }]; authority.primary_resident_id = 'resident';
  const plan = { entries: { 'notes/alpha/enclosure_baseline.json': { buffer: Buffer.from(JSON.stringify(authority)) } } };
  const expectedRegistry = { terrariums: [{ id: 'alpha', name: 'Habitat', resident: 'Old', species: 'old' }] };
  const targetRegistry = { terrariums: [{ id: 'alpha', name: 'Habitat', resident: 'A', species: 'B' }] };
  await adapter.prepareRestore({ terrariumIds: ['alpha'], restoredEpochs: { alpha: epoch }, incomingTerrariums: [{ id: 'alpha' }], preparedPlan: plan, registryPlan: registryPlan(expectedRegistry, targetRegistry) });
  expect(prepared[0].expectedRegistry.terrariums[0].resident).toBe('Old');
  expect(prepared[0].targetRegistry.terrariums[0]).toMatchObject({ resident: 'A', species: 'B' });
  await adapter.applyRestore({ terrariumIds: ['alpha'], restoredEpochs: { alpha: epoch }, incomingTerrariums: [{ id: 'alpha' }] });
  await adapter.finalizeRestore({ terrariumIds: ['alpha'], restoredEpochs: { alpha: epoch }, incomingTerrariums: [{ id: 'alpha' }], verifyRegistry: () => true });
  expect(lifecycle.finalizeRestoreRepairLocked).toHaveBeenCalled();
});

test('restore engine lifecycle hooks cover fully omitted/default arguments', async () => {
  const hooks = { prepareRestore: jest.fn(), finalizeRestore: jest.fn(), abandonRestore: jest.fn() };
  const engine = createRestoreApplyEngine({
    readZipEntryBuffer: jest.fn(), correctLegacyJsonPaths: value => ({ text: value, corrections: [] }),
    getRegistryTerrariums: value => value?.terrariums || [], isValidTrendDate: () => false, getLocalDateStr: () => '2026-08-13',
    RestorePreviewError: Error, fileTargetPath: (dir, file) => path.join(dir, file), assertNoSymlinkPathComponents: jest.fn(),
    assertNotAuthProtectedPath: jest.fn(), writeFileAtomic: jest.fn(), fs, path, lifecycleRestoreHooks: hooks
  });
  await engine.prepareRestoreLifecycle();
  await engine.finalizeRestoreLifecycle();
  await engine.abandonRestoreLifecycle();
  expect(hooks.prepareRestore).toHaveBeenCalledWith(expect.objectContaining({ terrariumIds: [], restoredEpochs: {}, incomingTerrariums: [], baselineLocksHeld: expect.any(Set) }));
  expect(hooks.finalizeRestore).toHaveBeenCalled();
  expect(hooks.abandonRestore).toHaveBeenCalled();
});

test('adapter prepares an absent registry target and finalizes without a verifier', async () => {
  const f = fixture(); const prepared = [];
  const lifecycle = {
    assertRepairClearLocked: jest.fn(), prepareRestoreRepairLocked: jest.fn((_p, value) => prepared.push(value)),
    completeRestoreRepairLocked: jest.fn(() => ({ alias_intent: null })), finalizeRestoreRepairLocked: jest.fn((_p, options) => expect(options.verifyRegistry(null)).toBe(true)), abandonRestoreRepairLocked: jest.fn()
  };
  const adapter = createRestoreLifecycleAdapter({ fs, lifecycleService: lifecycle, getTerrariumPaths: () => f.p,
    loadRegistry: () => ({ terrariums: [] }), getRegistryTerrariums: value => value.terrariums, lock: async (_file, callback) => callback() });
  const plan = { entries: { 'notes/alpha/enclosure_baseline.json': { buffer: f.authority } } };
  const expectedRegistry = { terrariums: [] };
  const targetRegistry = { terrariums: [{ id: 'alpha' }] };
  await adapter.prepareRestore({ terrariumIds: ['alpha'], restoredEpochs: { alpha: epoch }, incomingTerrariums: [{ id: 'alpha' }], preparedPlan: plan, registryPlan: registryPlan(expectedRegistry, targetRegistry) });
  expect(prepared[0].targetRegistry.terrariums).toEqual([{ id: 'alpha' }]);
  await adapter.finalizeRestore({ terrariumIds: ['alpha'], restoredEpochs: { alpha: epoch }, incomingTerrariums: [{ id: 'alpha' }] });
});

test('finalization defaults and existing-preimage abandonment are safe', () => {
  const f = fixture();
  f.service.prepareRestoreRepairLocked(f.p, { targetBytes: f.authority, expectedRegistry: { terrariums: [{ id: 'alpha' }] }, targetRegistry: { terrariums: [{ id: 'alpha' }] } });
  expect(f.service.abandonRestoreRepairLocked(f.p)).toEqual({ abandoned: true });
  expect(f.service.finalizeRestoreRepairLocked(f.p)).toEqual({ finalized: true });
});

test('finalization verifies live entry and default targets before deleting the journal', () => {
  const make = () => {
    const f = fixture();
    f.service = createResidentLifecycleService({ fs });
    f.service.prepareRestoreRepairLocked(f.p, { targetBytes: f.authority,
      expectedRegistryEntry: { id: 'alpha', old: true }, targetRegistryEntry: { id: 'alpha', new: true },
      expectedRegistry: { terrariums: [{ id: 'alpha', old: true }], default_terrarium: 'old' },
      targetRegistry: { terrariums: [{ id: 'alpha', new: true }], default_terrarium: 'alpha' } });
    const saved = JSON.parse(fs.readFileSync(path.join(`${f.p.baselineJsonFile}.restore-repair-journals`, 'alpha.json')));
    expect(Buffer.from(saved.target_registry.bytes, 'base64').toString()).toBe(JSON.stringify({ id: 'alpha', new: true }));
    f.service.markRestorePublicationCompletedLocked(f.p);
    const result = f.service.finalizeRestoreRepairLocked(f.p, { epoch, verifyRegistry: () => true });
    expect(result).toEqual({ finalized: true });
    expect(fs.existsSync(path.join(`${f.p.baselineJsonFile}.restore-repair-journals`, 'alpha.json'))).toBe(false);
  };
  make();

  for (const live of [
    { terrariums: [{ id: 'alpha', drifted: true }], default_terrarium: 'alpha' },
    { terrariums: [{ id: 'alpha', new: true }], default_terrarium: 'drifted' }
  ]) {
    const f = fixture();
    f.service = createResidentLifecycleService({ fs, loadRegistry: () => live });
    f.service.prepareRestoreRepairLocked(f.p, { targetBytes: f.authority,
      expectedRegistryEntry: { id: 'alpha', old: true }, targetRegistryEntry: { id: 'alpha', new: true },
      expectedRegistry: { terrariums: [{ id: 'alpha', old: true }], default_terrarium: 'old' },
      targetRegistry: { terrariums: [{ id: 'alpha', new: true }], default_terrarium: 'alpha' } });
    f.service.markRestorePublicationCompletedLocked(f.p);
    expect(() => f.service.finalizeRestoreRepairLocked(f.p, { epoch })).toThrow('registry verification failed');
    expect(fs.existsSync(path.join(`${f.p.baselineJsonFile}.restore-repair-journals`, 'alpha.json'))).toBe(true);
  }
});

test('startup discovery fails closed for unsafe roots and returns contained valid IDs', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ev-01b-discovery-')); roots.push(root);
  const service = createResidentLifecycleService({ fs });
  const pattern = /^[a-z]+$/;
  expect(service.discoverRestoreRepairIds({ notesDir: path.join(root, 'missing'), terrariumIdPattern: pattern })).toEqual([]);
  fs.writeFileSync(path.join(root, 'not-a-dir'), 'x');
  fs.mkdirSync(path.join(root, 'alpha')); fs.mkdirSync(path.join(root, 'reference'));
  const p = { terrariumId: 'alpha', baselineJsonFile: path.join(root, 'alpha', 'enclosure_baseline.json'), baselineFile: path.join(root, 'alpha', 'enclosure_baseline.txt') };
  const authority = Buffer.from(JSON.stringify({ schema_version: 2, context_epoch: epoch, residents: [], primary_resident_id: null }));
  fs.writeFileSync(p.baselineJsonFile, authority);
  service.prepareRestoreRepairLocked(p, { targetBytes: authority });
  expect(service.discoverRestoreRepairIds({ notesDir: root, terrariumIdPattern: pattern, referenceIds: ['reference'] })).toEqual(['alpha']);
  fs.mkdirSync(path.join(root, 'ignored')); fs.writeFileSync(path.join(root, 'ignored', 'x'), 'x');
  expect(service.discoverRestoreRepairIds({ notesDir: root, terrariumIdPattern: pattern, referenceIds: ['reference'] })).toEqual(['alpha']);
});

test('startup discovery rejects root, restore directory, journal, and record corruption', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ev-01b-discovery-errors-')); roots.push(root);
  const base = { notesDir: root, terrariumIdPattern: /^[a-z]+$/ };
  const expectCorrupt = (mutate, method = 'readdirSync') => {
    const original = fs[method];
    const wrapped = { ...fs, [method]: (...args) => mutate(original, args) };
    const service = createResidentLifecycleService({ fs: wrapped });
    expect(() => service.discoverRestoreRepairIds(base)).toThrow(expect.objectContaining({ code: 'LIFECYCLE_DURABLE_STATE_CORRUPT' }));
  };
  expectCorrupt(() => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); });
  fs.mkdirSync(path.join(root, 'alpha'));
  const restore = path.join(root, 'alpha', 'enclosure_baseline.json.restore-repair-journals');
  fs.mkdirSync(restore);
  expectCorrupt((original, args) => String(args[0]) === root ? original.apply(fs, args) : (() => { throw new Error('denied'); })());
  fs.rmSync(restore, { recursive: true }); fs.writeFileSync(restore, 'x');
  expectCorrupt((original, args) => original.apply(fs, args), 'lstatSync');
  fs.rmSync(restore); fs.mkdirSync(restore); fs.writeFileSync(path.join(restore, 'wrong.txt'), 'x');
  expectCorrupt((original, args) => original.apply(fs, args));
  fs.rmSync(path.join(restore, 'wrong.txt')); fs.writeFileSync(path.join(restore, 'alpha.json'), '{bad');
  expectCorrupt((original, args) => original.apply(fs, args));
});

test('journal covers absent authority preimage and target-state abandonment', () => {
  const f = fixture();
  fs.unlinkSync(f.p.baselineJsonFile);
  const record = f.service.prepareRestoreRepairLocked(f.p, { targetBytes: f.authority, expectedRegistry: { terrariums: [] }, targetRegistry: { terrariums: [] } });
  expect(record.expected_authority).toEqual({ exists: false, hash: null });
  fs.writeFileSync(f.p.baselineJsonFile, f.authority);
  expect(f.service.abandonRestoreRepairLocked(f.p)).toEqual({ abandoned: true });
  expect(fs.readdirSync(`${f.p.baselineJsonFile}.restore-repair-journals`)).toHaveLength(1);
});

test('abandon removes a prepared journal when both current and expected authority are absent', () => {
  const f = fixture();
  fs.unlinkSync(f.p.baselineJsonFile);
  f.service.prepareRestoreRepairLocked(f.p, { targetBytes: f.authority, expectedRegistry: { terrariums: [] }, targetRegistry: { terrariums: [] } });
  expect(f.service.abandonRestoreRepairLocked(f.p)).toEqual({ abandoned: true });
  expect(fs.readdirSync(`${f.p.baselineJsonFile}.restore-repair-journals`)).toEqual([]);
});

test('adapter default arguments and existing-target replacement are exercised', async () => {
  const f = fixture(); const prepared = [];
  const lifecycle = { assertRepairClearLocked: jest.fn(), prepareRestoreRepairLocked: jest.fn((_p, value) => prepared.push(value)), completeRestoreRepairLocked: jest.fn(), finalizeRestoreRepairLocked: jest.fn(), abandonRestoreRepairLocked: jest.fn() };
  const registry = { terrariums: [{ id: 'alpha', name: 'Old' }, { id: 'other' }] };
  const adapter = createRestoreLifecycleAdapter({ fs, lifecycleService: lifecycle, getTerrariumPaths: () => f.p,
    loadRegistry: () => registry, getRegistryTerrariums: value => value.terrariums, lock: async (_file, callback) => callback() });
  const authority = JSON.parse(f.authority.toString()); authority.residents = [{ id: 'r', name: 'A', species: 'B' }]; authority.primary_resident_id = 'r';
  const plan = { entries: { 'notes/alpha/enclosure_baseline.json': { buffer: Buffer.from(JSON.stringify(authority)) } } };
  const expectedRegistry = registry;
  const targetRegistry = { terrariums: [{ id: 'alpha', name: 'Old', resident: 'A', species: 'B' }, { id: 'other' }] };
  await adapter.prepareRestore({ terrariumIds: ['alpha'], restoredEpochs: { alpha: epoch }, preparedPlan: plan, registryPlan: registryPlan(expectedRegistry, targetRegistry) });
  expect(prepared[0].targetRegistry.terrariums).toEqual([{ id: 'alpha', name: 'Old', resident: 'A', species: 'B' }, { id: 'other' }]);
  await expect(adapter.prepareRestore({ terrariumIds: [], restoredEpochs: {} })).resolves.toEqual({ prepared: true });
});
