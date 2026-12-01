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
const registryRestoreProof = require('../lib/restore-job/registry-publication-proof');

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
function fixture({ registryRestoreProof: proof } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ev-01b-final-')); roots.push(root);
  const p = { terrariumId: 'alpha', terrarium: { id: 'alpha' }, baselineJsonFile: path.join(root, 'enclosure_baseline.json'), baselineFile: path.join(root, 'enclosure_baseline.txt') };
  const authority = Buffer.from(JSON.stringify({ schema_version: 2, context_epoch: epoch, residents: [], primary_resident_id: null }));
  fs.writeFileSync(p.baselineJsonFile, authority);
  const service = createResidentLifecycleService({ fs, registryRestoreProof: proof, generateBaselineMarkdown: () => '# empty\n', syncRegistryPrimaryResident: jest.fn() });
  return { root, p, authority, service };
}
afterAll(() => roots.forEach(root => fs.rmSync(root, { recursive: true, force: true })));



function recoverFixture({ currentAuthority = 'preimage', currentRegistry = 'expected', failRegistry = false, failWriter = false } = {}) {
  const f = fixture();
  const expectedAuthority = Buffer.from(f.authority);
  const targetValue = JSON.parse(f.authority.toString()); targetValue.context_epoch = 'b'.repeat(64);
  const targetAuthority = Buffer.from(JSON.stringify(targetValue));
  const expectedEntry = { id: 'alpha', resident: 'Old', species: 'old', unrelated: 'keep' };
  const targetEntry = { id: 'alpha', resident: 'New', species: 'new', unrelated: 'keep' };
  const registry = { terrariums: [currentRegistry === 'expected' ? expectedEntry : currentRegistry === 'target' ? targetEntry : { id: 'alpha', resident: 'Third' }] };
  const events = [];
  let recoveryStarted = false;
  const service = createResidentLifecycleService({ fs,
    generateBaselineMarkdown: () => '# ignored',
    writer: (file, value) => { events.push(`write:${path.basename(file)}`); if (failWriter && recoveryStarted) throw new Error('writer failed'); fs.writeFileSync(file, value); },
    loadRegistry: () => registry,
    mutateRegistryDurably: async mutator => { events.push('registry'); if (failRegistry) throw new Error('registry failed'); const next = await mutator(registry); registry.terrariums = next.terrariums; return next; }
  });
  service.prepareRestoreRepairLocked(f.p, { targetBytes: targetAuthority, markdownBytes: Buffer.from('# target\n'), aliasIntent: { name: 'New', species: 'new' }, expectedRegistryEntry: expectedEntry, targetRegistryEntry: targetEntry });
  recoveryStarted = true;
  if (currentAuthority === 'target') fs.writeFileSync(f.p.baselineJsonFile, targetAuthority);
  else if (currentAuthority === 'third') fs.writeFileSync(f.p.baselineJsonFile, 'third');
  return { ...f, service, registry, events, targetAuthority, expectedEntry, targetEntry };
}


test('restore recovery cancels preimage state and rolls registry target back to expected', async () => {
  const clean = recoverFixture();
  await expect(clean.service.recoverLocked(clean.p)).resolves.toEqual({ pending: false });
  expect(clean.service.hasPendingRepair(clean.p)).toBe(false);

  const rollback = recoverFixture({ currentRegistry: 'target' });
  await rollback.service.recoverLocked(rollback.p);
  expect(rollback.registry.terrariums[0]).toEqual(rollback.expectedEntry);
  expect(rollback.events).toContain('registry');
});

test('restore recovery repairs target authority forward from stored Markdown and registry intent', async () => {
  const run = recoverFixture({ currentAuthority: 'target' });
  await run.service.recoverLocked(run.p);
  expect(fs.readFileSync(run.p.baselineFile, 'utf8')).toBe('# target\n');
  expect(run.registry.terrariums[0]).toEqual(run.targetEntry);
  expect(run.service.hasPendingRepair(run.p)).toBe(false);
});

test('restore recovery fails closed for third states and retains repair after writer/registry failures', async () => {
  const authorityThird = recoverFixture({ currentAuthority: 'third' });
  await expect(authorityThird.service.recoverLocked(authorityThird.p)).rejects.toMatchObject({ code: 'LIFECYCLE_REPAIR_PENDING' });
  expect(authorityThird.service.hasPendingRepair(authorityThird.p)).toBe(true);

  const registryThird = recoverFixture({ currentRegistry: 'third' });
  await expect(registryThird.service.recoverLocked(registryThird.p)).rejects.toMatchObject({ code: 'LIFECYCLE_REPAIR_PENDING' });

  const writer = recoverFixture({ currentAuthority: 'target', failWriter: true });
  await expect(writer.service.recoverLocked(writer.p)).rejects.toMatchObject({ repair_status: 'required' });
  expect(writer.service.hasPendingRepair(writer.p)).toBe(true);

  const registry = recoverFixture({ currentAuthority: 'target', failRegistry: true });
  await expect(registry.service.recoverLocked(registry.p)).rejects.toMatchObject({ repair_status: 'required' });
  expect(registry.service.hasPendingRepair(registry.p)).toBe(true);
});

test('restore recovery revalidates registry CAS inside the mutation lock', async () => {
  for (const [authorityState, registryState] of [['preimage', 'target'], ['target', 'expected']]) {
    const run = recoverFixture({ currentAuthority: authorityState, currentRegistry: registryState });
    run.service = createResidentLifecycleService({ fs,
      writer: (file, value) => fs.writeFileSync(file, value),
      loadRegistry: () => run.registry,
      mutateRegistryDurably: async mutator => mutator({ terrariums: [{ id: 'alpha', resident: 'Concurrent', unrelated: 'keep' }] })
    });
    await expect(run.service.recoverLocked(run.p)).rejects.toMatchObject({ code: 'REGISTRY_CAS_MISMATCH' });
    expect(run.service.hasPendingRepair(run.p)).toBe(true);
  }
});

test('restore recovery accepts callback-time idempotent expected and target entries', async () => {
  const rollback = recoverFixture({ currentRegistry: 'target' });
  rollback.service = createResidentLifecycleService({ fs, loadRegistry: () => rollback.registry, mutateRegistryDurably: async mutator => mutator({ terrariums: [rollback.expectedEntry] }) });
  await expect(rollback.service.recoverLocked(rollback.p)).resolves.toEqual({ pending: false });

  const forward = recoverFixture({ currentAuthority: 'target', currentRegistry: 'expected' });
  forward.service = createResidentLifecycleService({ fs, writer: (file, value) => fs.writeFileSync(file, value), loadRegistry: () => forward.registry, mutateRegistryDurably: async mutator => mutator({ terrariums: [forward.targetEntry] }) });
  await expect(forward.service.recoverLocked(forward.p)).resolves.toEqual({ pending: false });
});

test('restore recovery covers absent authority/registry entries and no-registry mode', async () => {
  const absent = fixture();
  fs.unlinkSync(absent.p.baselineJsonFile);
  absent.service.prepareRestoreRepairLocked(absent.p, { targetBytes: absent.authority, expectedRegistryEntry: null, targetRegistryEntry: null });
  await expect(absent.service.recoverLocked(absent.p)).resolves.toEqual({ pending: false });

  const targetNoRegistry = fixture();
  const target = JSON.parse(targetNoRegistry.authority.toString()); target.context_epoch = 'b'.repeat(64);
  const bytes = Buffer.from(JSON.stringify(target));
  targetNoRegistry.service.prepareRestoreRepairLocked(targetNoRegistry.p, { targetBytes: bytes, expectedRegistryEntry: null, targetRegistryEntry: null });
  fs.writeFileSync(targetNoRegistry.p.baselineJsonFile, bytes);
  await expect(targetNoRegistry.service.recoverLocked(targetNoRegistry.p)).rejects.toMatchObject({ code: 'LIFECYCLE_REPAIR_PENDING' });

  const rollbackAbsent = recoverFixture({ currentRegistry: 'target' });
  const journal = path.join(`${rollbackAbsent.p.baselineJsonFile}.restore-repair-journals`, 'alpha.json');
  const record = JSON.parse(fs.readFileSync(journal));
  record.expected_registry = { exists: false, bytes: null, hash: null };
  fs.writeFileSync(journal, JSON.stringify(record));
  await rollbackAbsent.service.recoverLocked(rollbackAbsent.p);
  expect(rollbackAbsent.registry.terrariums).toEqual([]);
});

test('restore recovery verifies authority and Markdown after repair writes', async () => {
  const authorityFailure = recoverFixture({ currentAuthority: 'target' });
  const authorityFs = { ...fs, readFileSync: (file, ...args) => {
    if (file === authorityFailure.p.baselineJsonFile && args[0] === undefined) return null;
    return fs.readFileSync(file, ...args);
  } };
  const authorityService = createResidentLifecycleService({ fs: authorityFs, loadRegistry: () => authorityFailure.registry, mutateRegistryDurably: authorityFailure.service.mutateRegistryDurably });
  await expect(authorityService.recoverLocked(authorityFailure.p)).rejects.toBeDefined();

  const markdownFailure = recoverFixture({ currentAuthority: 'target' });
  const markdownFs = { ...fs, readFileSync: (file, ...args) => {
    if (file === markdownFailure.p.baselineFile) return Buffer.from('wrong');
    return fs.readFileSync(file, ...args);
  } };
  const markdownService = createResidentLifecycleService({ fs: markdownFs, writer: () => {}, loadRegistry: () => markdownFailure.registry, mutateRegistryDurably: async mutator => mutator(markdownFailure.registry) });
  await expect(markdownService.recoverLocked(markdownFailure.p)).rejects.toMatchObject({ repair_status: 'required' });
});

test('target-authority recovery can remove a registry entry and detects missing authority after repair', async () => {
  const f = fixture();
  const target = JSON.parse(f.authority.toString()); target.context_epoch = 'b'.repeat(64);
  const targetBytes = Buffer.from(JSON.stringify(target));
  const registry = { terrariums: [{ id: 'alpha', resident: 'Old' }] };
  const service = createResidentLifecycleService({ fs, loadRegistry: () => registry, mutateRegistryDurably: async mutator => {
    const next = await mutator(registry); registry.terrariums = next.terrariums; return next;
  } });
  service.prepareRestoreRepairLocked(f.p, { targetBytes, expectedRegistryEntry: registry.terrariums[0], targetRegistryEntry: null });
  fs.writeFileSync(f.p.baselineJsonFile, targetBytes);
  await service.recoverLocked(f.p);
  expect(registry.terrariums).toEqual([]);

  const missing = recoverFixture({ currentAuthority: 'target' });
  let authorityReads = 0;
  const missingFs = { ...fs, readFileSync: (file, ...args) => {
    if (file === missing.p.baselineJsonFile && ++authorityReads > 1) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
    return fs.readFileSync(file, ...args);
  } };
  const missingService = createResidentLifecycleService({ fs: missingFs, writer: (file, value) => fs.writeFileSync(file, value), loadRegistry: () => missing.registry, mutateRegistryDurably: async mutator => mutator(missing.registry) });
  await expect(missingService.recoverLocked(missing.p)).rejects.toMatchObject({ repair_status: 'required' });
});

test('recovery publishes entry and planned default, preserves unrelated state, then persists proof', async () => {
  const run = recoverFixture({ currentAuthority: 'target', currentRegistry: 'expected' });
  const expectedRegistry = { default_terrarium: 'old', unrelated_top: 'keep', terrariums: [run.expectedEntry, { id: 'other', keep: true }] };
  const targetRegistry = { default_terrarium: 'alpha', terrariums: [run.targetEntry] };
  const journal = path.join(`${run.p.baselineJsonFile}.restore-repair-journals`, 'alpha.json');
  fs.rmSync(path.dirname(journal), { recursive: true, force: true });
  const service = createResidentLifecycleService({
    fs,
    writer: (file, value) => fs.writeFileSync(file, value),
    loadRegistry: () => expectedRegistry,
    mutateRegistryDurably: async mutator => {
      const next = await mutator(expectedRegistry);
      Object.assign(expectedRegistry, next);
      return next;
    }
  });
  service.prepareRestoreRepairLocked(run.p, {
    targetBytes: run.targetAuthority,
    expectedRegistry,
    targetRegistry,
    expectedRegistryEntry: run.expectedEntry,
    targetRegistryEntry: run.targetEntry
  });
  await expect(service.recoverLocked(run.p)).resolves.toEqual({ pending: false });
  expect(expectedRegistry).toMatchObject({ default_terrarium: 'alpha', unrelated_top: 'keep' });
  expect(expectedRegistry.terrariums).toEqual(expect.arrayContaining([run.targetEntry, { id: 'other', keep: true }]));
  expect(fs.existsSync(journal)).toBe(false);
});

test('recovery retains evidence across crashes before and after publication proof', async () => {
  const make = () => {
    const run = recoverFixture({ currentAuthority: 'target', currentRegistry: 'expected' });
    const registry = { default_terrarium: 'old', terrariums: [run.expectedEntry] };
    const targetRegistry = { default_terrarium: 'alpha', terrariums: [run.targetEntry] };
    const journal = path.join(`${run.p.baselineJsonFile}.restore-repair-journals`, 'alpha.json');
    fs.rmSync(path.dirname(journal), { recursive: true, force: true });
    return { run, registry, targetRegistry, journal };
  };

  const beforeMarker = make();
  let markerFailed = false;
  const markerWriter = (file, value) => {
    const text = Buffer.isBuffer(value) ? value.toString() : String(value);
    if (file === beforeMarker.journal && text.includes('"publication_completed":true')) {
      markerFailed = true;
      throw new Error('marker crash');
    }
    fs.writeFileSync(file, value);
  };
  const crashing = createResidentLifecycleService({
    fs, writer: markerWriter, loadRegistry: () => beforeMarker.registry,
    mutateRegistryDurably: async mutator => {
      const next = await mutator(beforeMarker.registry);
      Object.assign(beforeMarker.registry, next);
      return next;
    }
  });
  crashing.prepareRestoreRepairLocked(beforeMarker.run.p, {
    targetBytes: beforeMarker.run.targetAuthority, expectedRegistry: beforeMarker.registry,
    targetRegistry: beforeMarker.targetRegistry, expectedRegistryEntry: beforeMarker.run.expectedEntry,
    targetRegistryEntry: beforeMarker.run.targetEntry
  });
  await expect(crashing.recoverLocked(beforeMarker.run.p)).rejects.toMatchObject({ repair_status: 'required' });
  expect(markerFailed).toBe(true);
  expect(JSON.parse(fs.readFileSync(beforeMarker.journal)).publication_completed).toBe(false);
  const blocked = createResidentLifecycleService({ fs, loadRegistry: () => beforeMarker.registry });
  await expect(blocked.recoverLocked(beforeMarker.run.p)).rejects.toMatchObject({ code: 'LIFECYCLE_REPAIR_PENDING' });

  const afterMarker = make();
  let unlinkFailed = false;
  const failingFs = { ...fs, unlinkSync: file => {
    if (!unlinkFailed && file === afterMarker.journal) { unlinkFailed = true; throw new Error('unlink crash'); }
    return fs.unlinkSync(file);
  } };
  const marked = createResidentLifecycleService({
    fs: failingFs, writer: (file, value) => fs.writeFileSync(file, value), loadRegistry: () => afterMarker.registry,
    mutateRegistryDurably: async mutator => {
      const next = await mutator(afterMarker.registry);
      Object.assign(afterMarker.registry, next);
      return next;
    }
  });
  marked.prepareRestoreRepairLocked(afterMarker.run.p, {
    targetBytes: afterMarker.run.targetAuthority, expectedRegistry: afterMarker.registry,
    targetRegistry: afterMarker.targetRegistry, expectedRegistryEntry: afterMarker.run.expectedEntry,
    targetRegistryEntry: afterMarker.run.targetEntry
  });
  await expect(marked.recoverLocked(afterMarker.run.p)).rejects.toMatchObject({ repair_status: 'required' });
  expect(JSON.parse(fs.readFileSync(afterMarker.journal)).publication_completed).toBe(true);
  const resumed = createResidentLifecycleService({ fs, loadRegistry: () => afterMarker.registry });
  await expect(resumed.recoverLocked(afterMarker.run.p)).resolves.toEqual({ pending: false });
});

test('restore journal rejects malformed default publication descriptors', () => {
  for (const mutate of [
    record => { record.expected_registry_default.hash = '0'.repeat(64); },
    record => { record.target_registry_default.bytes = Buffer.from(JSON.stringify({ exists: 'yes' })).toString('base64'); record.target_registry_default.hash = require('crypto').createHash('sha256').update(Buffer.from(record.target_registry_default.bytes, 'base64')).digest('hex'); }
  ]) {
    const f = fixture();
    f.service.prepareRestoreRepairLocked(f.p, { targetBytes: f.authority, expectedRegistry: {}, targetRegistry: {} });
    const journal = path.join(`${f.p.baselineJsonFile}.restore-repair-journals`, 'alpha.json');
    const record = JSON.parse(fs.readFileSync(journal)); mutate(record); fs.writeFileSync(journal, JSON.stringify(record));
    expect(() => f.service.markRestorePublicationCompletedLocked(f.p)).toThrow(expect.objectContaining({ code: 'LIFECYCLE_DURABLE_STATE_CORRUPT' }));
  }
});

test('recovery rejects callback-time default drift in rollback and forward publication', async () => {
  for (const currentAuthority of ['preimage', 'target']) {
    const run = recoverFixture({ currentAuthority, currentRegistry: currentAuthority === 'preimage' ? 'target' : 'expected' });
    const journal = path.join(`${run.p.baselineJsonFile}.restore-repair-journals`, 'alpha.json');
    const record = JSON.parse(fs.readFileSync(journal));
    const expectedDefault = { exists: true, value: 'old' };
    const targetDefault = { exists: true, value: 'alpha' };
    for (const [key, value] of [['expected_registry_default', expectedDefault], ['target_registry_default', targetDefault]]) {
      const bytes = Buffer.from(JSON.stringify(value));
      record[key] = { bytes: bytes.toString('base64'), hash: require('crypto').createHash('sha256').update(bytes).digest('hex') };
    }
    fs.writeFileSync(journal, JSON.stringify(record));
    run.service = createResidentLifecycleService({
      fs, writer: (file, value) => fs.writeFileSync(file, value),
      loadRegistry: () => ({ default_terrarium: currentAuthority === 'preimage' ? 'alpha' : 'old', terrariums: run.registry.terrariums }),
      mutateRegistryDurably: async mutator => mutator({ default_terrarium: 'concurrent', terrariums: run.registry.terrariums })
    });
    await expect(run.service.recoverLocked(run.p)).rejects.toMatchObject({ code: 'REGISTRY_CAS_MISMATCH' });
  }
});

test('marked recovery verifies exact target entry and default before deleting evidence', async () => {
  for (const drift of ['entry', 'default']) {
    const run = recoverFixture({ currentAuthority: 'target', currentRegistry: 'target' });
    const registry = { terrariums: [run.targetEntry] };
    const service = createResidentLifecycleService({ fs, loadRegistry: () => registry });
    service.markRestorePublicationCompletedLocked(run.p);
    if (drift === 'entry') registry.terrariums = [{ ...run.targetEntry, unrelated: 'changed' }];
    else registry.default_terrarium = 'changed';
    await expect(service.recoverLocked(run.p)).rejects.toMatchObject({ code: 'LIFECYCLE_REPAIR_PENDING' });
    expect(service.hasPendingRepair(run.p)).toBe(true);
  }
});

test('recovery rejects a durable mutator result that does not match scoped target intent', async () => {
  const run = recoverFixture({ currentAuthority: 'target', currentRegistry: 'expected' });
  const service = createResidentLifecycleService({
    fs, writer: (file, value) => fs.writeFileSync(file, value), loadRegistry: () => run.registry,
    mutateRegistryDurably: async mutator => {
      await mutator(run.registry);
      return { terrariums: [{ ...run.targetEntry, unrelated: 'wrong' }] };
    }
  });
  await expect(service.recoverLocked(run.p)).rejects.toMatchObject({ repair_status: 'required' });
  expect(service.hasPendingRepair(run.p)).toBe(true);
});

test('rollback restores the planned existing default while preserving unrelated registry data', async () => {
  const run = recoverFixture({ currentRegistry: 'target' });
  const expectedRegistry = { default_terrarium: 'old', terrariums: [run.expectedEntry] };
  const targetRegistry = { default_terrarium: 'alpha', terrariums: [run.targetEntry] };
  const journal = path.join(`${run.p.baselineJsonFile}.restore-repair-journals`, 'alpha.json');
  fs.rmSync(path.dirname(journal), { recursive: true, force: true });
  const live = { default_terrarium: 'alpha', unrelated: true, terrariums: [run.targetEntry, { id: 'other' }] };
  const service = createResidentLifecycleService({
    fs, loadRegistry: () => live, mutateRegistryDurably: async mutator => {
      const next = await mutator(live); Object.assign(live, next); return next;
    }
  });
  service.prepareRestoreRepairLocked(run.p, {
    targetBytes: run.targetAuthority, expectedRegistry, targetRegistry,
    expectedRegistryEntry: run.expectedEntry, targetRegistryEntry: run.targetEntry
  });
  await expect(service.recoverLocked(run.p)).resolves.toEqual({ pending: false });
  expect(live).toMatchObject({ default_terrarium: 'old', unrelated: true });
  expect(live.terrariums).toEqual(expect.arrayContaining([run.expectedEntry, { id: 'other' }]));
});

test('marked no-registry recovery verifies authority and removes evidence', async () => {
  const run = recoverFixture({ currentAuthority: 'target', currentRegistry: 'target' });
  const service = createResidentLifecycleService({ fs });
  service.markRestorePublicationCompletedLocked(run.p);
  await expect(service.recoverLocked(run.p)).resolves.toEqual({ pending: false });
  expect(service.hasPendingRepair(run.p)).toBe(false);
});

test('repeated restore preparation is idempotent only for exact immutable intent', () => {
  const f = fixture();
  const args = { targetBytes: f.authority, expectedRegistryEntry: null, targetRegistryEntry: { id: 'alpha' } };
  const first = f.service.prepareRestoreRepairLocked(f.p, args);
  expect(f.service.prepareRestoreRepairLocked(f.p, args)).toEqual(first);
  expect(() => f.service.prepareRestoreRepairLocked(f.p, { ...args, aliasIntent: { name: 'Different', species: 'X' } }))
    .toThrow(expect.objectContaining({ code: 'LIFECYCLE_RESTORE_INTENT_CONFLICT' }));
});

test('finalize rejects authority mismatch and supports terrarium object identity', () => {
  const f = fixture();
  const p = { ...f.p, terrariumId: undefined, terrarium: { id: 'alpha' } };
  f.service.prepareRestoreRepairLocked(p, { targetBytes: f.authority, expectedRegistry: { terrariums: [] }, targetRegistry: { terrariums: [] } });
  fs.writeFileSync(p.baselineJsonFile, 'mismatch');
  expect(() => f.service.finalizeRestoreRepairLocked(p, { epoch })).toThrow('verification failed');
});

test('finalize live registry verification covers missing default and entry mismatch', () => {
  for (const live of [
    { terrariums: [{ id: 'alpha' }] },
    { default_terrarium: 'alpha', terrariums: [{ id: 'alpha', changed: true }] }
  ]) {
    const f = fixture();
    const targetRegistry = { default_terrarium: 'alpha', terrariums: [{ id: 'alpha' }] };
    const service = createResidentLifecycleService({ fs, loadRegistry: () => live });
    service.prepareRestoreRepairLocked(f.p, { targetBytes: f.authority, expectedRegistry: live, targetRegistry });
    service.markRestorePublicationCompletedLocked(f.p);
    expect(() => service.finalizeRestoreRepairLocked(f.p, { epoch })).toThrow('registry verification failed');
    expect(service.hasPendingRepair(f.p)).toBe(true);
  }
});

test('finalize live registry verification succeeds only for exact entry and default', () => {
  const f = fixture();
  const targetRegistry = { default_terrarium: 'alpha', terrariums: [{ id: 'alpha' }] };
  const service = createResidentLifecycleService({ fs, loadRegistry: () => targetRegistry });
  service.prepareRestoreRepairLocked(f.p, { targetBytes: f.authority, expectedRegistry: targetRegistry, targetRegistry });
  service.markRestorePublicationCompletedLocked(f.p);
  expect(service.finalizeRestoreRepairLocked(f.p, { epoch })).toEqual({ finalized: true });

  const missing = fixture();
  const missingService = createResidentLifecycleService({ fs, loadRegistry: () => null });
  missingService.prepareRestoreRepairLocked(missing.p, { targetBytes: missing.authority, expectedRegistry: {}, targetRegistry: {} });
  missingService.markRestorePublicationCompletedLocked(missing.p);
  expect(missingService.finalizeRestoreRepairLocked(missing.p, { epoch })).toEqual({ finalized: true });
});

test('startup discovery fails closed on restore directory and journal stat/read hazards', () => {
  const notesDir = '/notes';
  const directoryEntry = { name: 'alpha', isDirectory: () => true };
  const journalEntry = { name: 'alpha.json', isFile: () => true };
  const base = {
    ...fs,
    readdirSync: (target, options) => target === notesDir ? [directoryEntry] : options ? [journalEntry] : ['alpha.json'],
    lstatSync: target => ({ isDirectory: () => target.endsWith('restore-repair-journals'), isSymbolicLink: () => false, isFile: () => true })
  };
  const discover = fsImpl => createResidentLifecycleService({ fs: fsImpl }).discoverRestoreRepairIds({ notesDir, terrariumIdPattern: /^[a-z]+$/ });
  for (const fsImpl of [
    { ...base, lstatSync: () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); } },
    { ...base, lstatSync: target => target.endsWith('restore-repair-journals') ? { isDirectory: () => false, isSymbolicLink: () => false } : base.lstatSync(target) },
    { ...base, lstatSync: target => target.endsWith('restore-repair-journals') ? { isDirectory: () => true, isSymbolicLink: () => true } : base.lstatSync(target) },
    { ...base, readdirSync: target => { if (target === notesDir) return [directoryEntry]; throw new Error('denied'); } },
    { ...base, readdirSync: target => target === notesDir ? [directoryEntry] : [{ name: 'wrong.json', isFile: () => true }] },
    { ...base, readdirSync: target => target === notesDir ? [directoryEntry] : [{ name: 'alpha.json', isFile: () => false }] },
    { ...base, lstatSync: target => target.endsWith('alpha.json') ? (() => { throw new Error('gone'); })() : base.lstatSync(target) },
    { ...base, lstatSync: target => target.endsWith('alpha.json') ? { isSymbolicLink: () => true, isFile: () => true } : base.lstatSync(target) },
    { ...base, lstatSync: target => target.endsWith('alpha.json') ? { isSymbolicLink: () => false, isFile: () => false } : base.lstatSync(target) }
  ]) expect(() => discover(fsImpl)).toThrow(expect.objectContaining({ code: 'LIFECYCLE_DURABLE_STATE_CORRUPT' }));
});

test('bound restore repair defers only the owning job and requires receipt proof for mark and finalize', async () => {
  const f = fixture({ registryRestoreProof });
  const binding = { jobId: '12345678-1234-4123-8123-123456789abc', archiveSha256: 'a'.repeat(64),
    mode: 'overwrite', lockToken: 'b'.repeat(48), planSha256: 'c'.repeat(64) };
  const record = f.service.prepareRestoreRepairLocked(f.p, { targetBytes: f.authority, expectedRegistry: {},
    targetRegistry: {}, registryRestoreBinding: binding });
  expect(record.version).toBe(3);
  expect(record.registry_restore_binding).toEqual(binding);
  const intent = f.service.inspectRegistryRestoreRepairIntentLocked(f.p, binding);
  expect(intent).toEqual({ terrariumId: 'alpha', intentSha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
  await expect(f.service.assertRepairClearLocked(f.p, undefined, binding)).resolves.toBe(true);
  await expect(f.service.recoverLocked(f.p)).rejects.toMatchObject({ code: 'RESTORE_REGISTRY_PROOF_REQUIRED' });
  await expect(f.service.assertRepairClearLocked(f.p, undefined, { ...binding, lockToken: 'd'.repeat(48) }))
    .rejects.toMatchObject({ code: 'RESTORE_REGISTRY_PROOF_REQUIRED' });
  expect(() => f.service.abandonRestoreRepairLocked(f.p)).toThrow(expect.objectContaining({ code: 'RESTORE_REGISTRY_PROOF_REQUIRED' }));
  expect(() => f.service.markRestorePublicationCompletedLocked(f.p)).toThrow(expect.objectContaining({ code: 'RESTORE_REGISTRY_PROOF_REQUIRED' }));
  const verify = jest.fn((id, digest, owner, phase) => id === 'alpha' && digest === intent.intentSha256 &&
    owner.lockToken === binding.lockToken && ['mark', 'finalize'].includes(phase));
  f.service.markRestorePublicationCompletedLocked(f.p, undefined, verify);
  expect(() => f.service.finalizeRestoreRepairLocked(f.p, { epoch, verifyRegistryRestoreReceipt: () => false }))
    .toThrow(expect.objectContaining({ code: 'RESTORE_REGISTRY_PROOF_REQUIRED' }));
  expect(f.service.finalizeRestoreRepairLocked(f.p, { epoch, verifyRegistryRestoreReceipt: verify })).toEqual({ finalized: true });
  expect(verify.mock.calls.map(call => call[3])).toEqual(['mark', 'finalize']);
});

test('typed repair refuses a missing or invalid proof port before creating a journal', () => {
  const f = fixture();
  const binding = { jobId: '12345678-1234-4123-8123-123456789abc', archiveSha256: 'a'.repeat(64),
    mode: 'overwrite', lockToken: 'b'.repeat(48), planSha256: 'c'.repeat(64) };
  const journalDir = `${f.p.baselineJsonFile}.restore-repair-journals`;
  for (const port of [undefined, {}, { ...registryRestoreProof, validateRegistryRestoreBinding: async () => binding }]) {
    const service = createResidentLifecycleService({ fs, registryRestoreProof: port });
    expect(() => service.prepareRestoreRepairLocked(f.p, { targetBytes: f.authority, registryRestoreBinding: binding }))
      .toThrow(expect.objectContaining({ code: 'RESTORE_REGISTRY_PROOF_REQUIRED' }));
    expect(fs.existsSync(journalDir)).toBe(false);
  }
  f.service.prepareRestoreRepairLocked(f.p, { targetBytes: f.authority });
  expect(f.service.hasPendingRepair(f.p)).toBe(true);
});

test('bound inspection refuses a legacy repair and returns null for absence without mutation', () => {
  const f = fixture({ registryRestoreProof });
  const binding = { jobId: '12345678-1234-4123-8123-123456789abc', archiveSha256: 'a'.repeat(64),
    mode: 'overwrite', lockToken: 'b'.repeat(48), planSha256: 'c'.repeat(64) };
  expect(f.service.inspectRegistryRestoreRepairIntentLocked(f.p, binding)).toBeNull();
  f.service.prepareRestoreRepairLocked(f.p, { targetBytes: f.authority });
  expect(() => f.service.inspectRegistryRestoreRepairIntentLocked(f.p, binding))
    .toThrow(expect.objectContaining({ code: 'RESTORE_REGISTRY_PROOF_REQUIRED' }));
  expect(f.service.hasPendingRepair(f.p)).toBe(true);
});

test('typed abort sweep releases only an exactly verified ordinary lock without deleting staging', () => {
  const { sweepRestoreStagingDir, restoreJobPaths, restoreLockPath } = require('../lib/restore-jobs');
  const root = fixture().root;
  const id = 'a-123';
  const token = 'b'.repeat(48);
  const record = { id, status: 'aborted', createdAt: 1,
    registryRestoreAuth: { version: 1, mode: 'additive', lockToken: token } };
  const paths = restoreJobPaths(root, id);
  fs.writeFileSync(paths.recordPath, JSON.stringify(record));
  fs.writeFileSync(paths.uploadPath, 'archive');
  const lock = { jobId: id, token, pid: 1 };
  fs.writeFileSync(restoreLockPath(root), JSON.stringify(lock));
  const verify = jest.fn((actual, owner) => actual.status === 'aborted' && owner.token === token);
  const denied = sweepRestoreStagingDir(root, { now: 100, ttlMs: 1 });
  expect(denied.lock).toEqual(lock);
  expect(denied.jobs[0].status).toBe('interrupted');
  const recovered = sweepRestoreStagingDir(root, { now: 100, ttlMs: 1, verifyRegistryRestoreAbortTerminal: verify });
  expect(recovered).toEqual({ jobs: [record], lock: null });
  expect(verify).toHaveBeenCalledWith(record, lock);
  expect(fs.existsSync(paths.recordPath)).toBe(true);
  expect(fs.existsSync(paths.uploadPath)).toBe(true);
});

test('typed abort sweep retains foreign-token and incomplete locked evidence', () => {
  const { sweepRestoreStagingDir, restoreJobPaths, restoreLockPath } = require('../lib/restore-jobs');
  const root = fixture().root;
  const id = 'a-124';
  const token = 'b'.repeat(48);
  const record = { id, status: 'aborted', createdAt: 1,
    registryRestoreAuth: { version: 1, mode: 'additive', lockToken: token } };
  const paths = restoreJobPaths(root, id);
  fs.writeFileSync(paths.recordPath, JSON.stringify(record));
  fs.writeFileSync(paths.uploadPath, 'archive');
  const verify = jest.fn(() => true);
  fs.writeFileSync(restoreLockPath(root), JSON.stringify({ jobId: id, token: 'c'.repeat(48) }));
  expect(sweepRestoreStagingDir(root, { verifyRegistryRestoreAbortTerminal: verify }).jobs[0].status).toBe('interrupted');
  fs.writeFileSync(restoreLockPath(root), JSON.stringify({ jobId: id, token }));
  fs.unlinkSync(paths.uploadPath);
  expect(sweepRestoreStagingDir(root, { verifyRegistryRestoreAbortTerminal: verify }).jobs[0].status).toBe('interrupted');
  expect(verify).not.toHaveBeenCalled();
  expect(fs.existsSync(paths.recordPath)).toBe(true);
});

test('typed TTL retires only verified settled records, including partial cleanup, and retains receipts', () => {
  const { sweepRestoreStagingDir, restoreJobPaths, restoreLockPath } = require('../lib/restore-jobs');
  const root = fixture().root;
  const id = 'a-456';
  const record = { id, status: 'aborted', createdAt: 1, registryRestoreAuth: { invalid: true } };
  const paths = restoreJobPaths(root, id);
  const receipt = path.join(root, `restore-job-${id}.registry-receipt.json`);
  fs.writeFileSync(receipt, 'retained receipt bytes');
  fs.writeFileSync(paths.recordPath, JSON.stringify(record));
  fs.writeFileSync(paths.uploadPath, 'archive');
  const verify = jest.fn(actual => actual.id === id);
  expect(sweepRestoreStagingDir(root, { now: 2, ttlMs: 10, verifySettledRegistryRestoreTerminal: verify }).jobs).toEqual([record]);
  expect(verify).not.toHaveBeenCalled();
  expect(sweepRestoreStagingDir(root, { now: 100, ttlMs: 1 }).jobs).toEqual([record]);
  fs.writeFileSync(restoreLockPath(root), JSON.stringify({ jobId: id, token: 'c'.repeat(48) }));
  expect(sweepRestoreStagingDir(root, { now: 100, ttlMs: 1, verifySettledRegistryRestoreTerminal: verify }).jobs[0].status).toBe('interrupted');
  expect(verify).not.toHaveBeenCalled();
  fs.unlinkSync(restoreLockPath(root));
  fs.unlinkSync(paths.uploadPath);
  expect(sweepRestoreStagingDir(root, { now: 100, ttlMs: 1, verifySettledRegistryRestoreTerminal: verify })).toEqual({ jobs: [], lock: null });
  expect(fs.existsSync(paths.recordPath)).toBe(false);
  expect(fs.readFileSync(receipt, 'utf8')).toBe('retained receipt bytes');
});

test('typed incomplete and invalid registry plan evidence is preserved without proof', () => {
  const { sweepRestoreStagingDir, restoreJobPaths } = require('../lib/restore-jobs');
  const root = fixture().root;
  const id = 'a-789';
  const paths = restoreJobPaths(root, id);
  const raw = JSON.stringify({ id, createdAt: 1, registryRestoreState: {}, registryPlan: {} });
  fs.writeFileSync(paths.recordPath, raw);
  const result = sweepRestoreStagingDir(root, { now: 100, ttlMs: 1, verifySettledRegistryRestoreTerminal: () => true });
  expect(result.jobs[0]).toMatchObject({ id, status: 'interrupted', error: { code: 'RESTORE_JOB_RECOVERY_PROOF_REQUIRED' } });
  expect(fs.readFileSync(paths.recordPath, 'utf8')).toBe(raw);
});
