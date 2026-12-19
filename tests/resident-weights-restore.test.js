'use strict';

const crypto = require('crypto');
const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');
const { createRestoreLifecycleAdapter } = require('../lib/restore-lifecycle-adapter');
const { createResidentLifecycleService } = require('../lib/services/resident-lifecycle');
const { createResidentWeightsService } = require('../lib/services/resident-weights');
const { contextEpoch } = require('../lib/occupancy-authority');
const { createRestoreApplyEngine } = require('../lib/restore-apply');
const { careSnapshots: weightCareSnapshots, validateRestorePreferences } = require('../lib/resident-care-backup');
const { PREFERENCE_LIMIT } = require('../lib/resident-weight-storage');
const { readBackupManifest } = require('../lib/restore-preview');

const f = createRoutesBackupFixtures('temp_resident_weights_restore');
const { fs, path, notesDir } = f;
const RESTORE_PHASES = new Set([
  'archive-build', 'first-upload', 'first-preview', 'conflicting-apply', 'abort',
  'second-upload', 'second-preview', 'snapshot-delete', 'old-apply', 'complete', 'unknown'
]);
let activeRestorePhaseObserver = null;

function emitRestorePhaseEvidence(records) {
  process.stdout.write(`${JSON.stringify({ marker: 'RESTORE_FIXTURE_PHASE_EVIDENCE', records: records.slice(0, 20) })}\n`);
}

function createRestorePhaseObserver(writeRecords = emitRestorePhaseEvidence) {
  const startedAt = process.hrtime.bigint();
  const records = [];
  let active = true;
  let currentPhase = null;
  let currentStartedAt = null;
  let lastPhase = 'unknown';
  const safePhase = phase => RESTORE_PHASES.has(phase) ? phase : 'unknown';
  const elapsedMs = () => Number((Number(process.hrtime.bigint() - startedAt) / 1e6).toFixed(3));
  const push = record => {
    if (active && records.length < 19) records.push({ marker: 'bw-c20-restore-phase', ...record });
  };

  return {
    begin(phase) {
      if (!active) return;
      currentPhase = safePhase(phase);
      currentStartedAt = process.hrtime.bigint();
      lastPhase = currentPhase;
      push({ event: 'phase-start', phase: currentPhase, elapsed_ms: elapsedMs() });
    },
    end(phase) {
      if (!active) return;
      const completedPhase = safePhase(phase);
      const duration = currentStartedAt === null ? 0
        : Number((Number(process.hrtime.bigint() - currentStartedAt) / 1e6).toFixed(3));
      lastPhase = completedPhase;
      currentPhase = null;
      currentStartedAt = null;
      push({ event: 'phase-end', phase: completedPhase, elapsed_ms: elapsedMs(), duration_ms: duration });
    },
    complete() {
      if (!active) return;
      currentPhase = null;
      currentStartedAt = null;
      lastPhase = 'complete';
    },
    finish() {
      if (!active) return;
      const terminalPhase = safePhase(currentPhase || lastPhase);
      active = false;
      if (records.length < 20) records.push({ marker: 'bw-c20-restore-phase', event: 'test-terminal',
        phase: terminalPhase, elapsed_ms: elapsedMs() });
      try { writeRecords(records.slice(0, 20)); } catch (_) { /* Diagnostics never affect scenario assertions or cleanup. */ }
    }
  };
}

beforeEach(f.resetFixtures);
afterEach(() => {
  try { activeRestorePhaseObserver?.finish(); }
  finally {
    activeRestorePhaseObserver = null;
    try { jest.restoreAllMocks(); }
    finally { f.cleanTestDir(); }
  }
});
const carePath = name => path.join(notesDir, 'primary/care', name);
const names = ['resident-weights.jsonl', 'resident-weight-preferences.json'];
function fixture() {
  const p = { terrariumId: 'primary', notesDir: path.join(notesDir, 'primary'), baselineJsonFile: path.join(notesDir, 'primary/enclosure_baseline.json') };
  const authority = { schema_version: 1, installation_timezone: 'UTC', residents: [{ id: 'resident', name: 'Resident', species: 'Example', active: true }],
    primary_resident_id: 'resident', periods: [{ resident_id: 'resident', start_at: '2026-01-01T00:00:00Z', end_at: null }], provenance: { source: 'test' } };
  authority.context_epoch = contextEpoch(authority);
  fs.writeFileSync(p.baselineJsonFile, JSON.stringify(authority));
  const lifecycle = createResidentLifecycleService({ fs });
  const adapter = createRestoreLifecycleAdapter({ fs, lifecycleService: lifecycle, getTerrariumPaths: id => ({ ...p,
    terrariumId: id, notesDir: path.join(notesDir, id), baselineJsonFile: path.join(notesDir, id, 'enclosure_baseline.json') }),
    loadRegistry: f.loadRegistry, getRegistryTerrariums: f.getRegistryTerrariums });
  // Use actual lock/recovery adapter without introducing baseline publication in
  // these care-only restore transactions (baseline restoration has its own suite).
  const lifecycleRestoreHooks = { withRestoreLocks: adapter.withRestoreLocks };
  const service = createResidentWeightsService({ fs, path, crypto, now: () => new Date('2026-08-10T00:00:00Z'),
    loadAuthority: lifecycle.load, assertRepairClearLocked: lifecycle.assertRepairClearLocked,
    resolveScope: () => p, authorize: () => ({ kind: 'keeper', label: 'Keeper' }), restoreBlocked: () => false, installationTimezone: 'UTC' });
  const input = { request: {}, query: { terrarium: 'primary', resident_id: 'resident' }, body: {
    operation_id: crypto.randomUUID(), context_epoch: authority.context_epoch, source_value: '42.50', source_unit: 'g', measured_date: '2026-06-01' } };
  async function archive() {
    await service.record(input);
    await service.record({ ...input, recordId: input.body.operation_id, body: { ...input.body, operation_id: crypto.randomUUID(), source_value: '0.000001', source_unit: 'oz' } });
    await service.preference({ ...input, body: { context_epoch: authority.context_epoch, unit: 'lb' } });
    fs.appendFileSync(carePath(names[0]), Buffer.from([10, 32, 13, 10, 255, 10]));
    const bytes = names.map(name => fs.readFileSync(carePath(name)));
    const history = await service.history(input);
    const exported = await f.createBackupArchive({ notesDir, registry: f.loadRegistry() });
    // Keep the real export payload but select the two care files and an ordinary
    // config in a valid v1 archive, isolating the care transaction from baseline migration.
    const files = await Promise.all(['notes/primary/config.json', ...names.map(name => `notes/primary/care/${name}`)].map(async name =>
      ({ path: name, buffer: await f.readZipEntryBuffer(exported.buffer, name) })));
    const selected = await f.archiveFor({ files, terrariums: f.loadRegistry().terrariums });
    return { ...selected, bytes, history, exported };
  }
  return { p, authority, input, service, lifecycleRestoreHooks, archive };
}

test('restore phase evidence allowlists phase names and ignores late callbacks after cleanup', () => {
  let written;
  const observer = createRestorePhaseObserver(records => { written = records; });
  observer.begin('private-path-and-token-secret');
  observer.finish();
  const recordCount = written.length;
  observer.end('private-path-and-token-secret');
  observer.begin('late-private-secret');
  expect(written).toHaveLength(recordCount);
  expect(written.map(record => record.phase)).toEqual(['unknown', 'unknown']);
  expect(JSON.stringify(written)).not.toContain('private-path-and-token-secret');
  expect(JSON.stringify(written)).not.toContain('late-private-secret');
  expect(written.every(record => Object.keys(record).every(key =>
    ['marker', 'event', 'phase', 'elapsed_ms', 'duration_ms'].includes(key)))).toBe(true);
  expect(written.at(-1).event).toBe('test-terminal');
});

async function job(client, archive, phaseObserver = null, phases = {}) {
  phaseObserver?.begin(phases.upload);
  const upload = await client.post('/api/backup/restore/jobs').attach('archive', archive.buffer, 'backup.zip');
  phaseObserver?.end(phases.upload);
  expect(upload.status).toBe(201);
  phaseObserver?.begin(phases.preview);
  const preview = await client.post(`/api/backup/restore/jobs/${upload.body.id}/preview`).send({});
  phaseObserver?.end(phases.preview);
  expect(preview.status).toBe(200);
  return { id: upload.body.id, sha256: upload.body.sha256, preview };
}
async function syncPreview(client, archive) {
  const body = { archiveBase64: archive.buffer.toString('base64') };
  const preview = await client.post('/api/backup/restore/dry-run').send(body);
  expect(preview.status).toBe(200);
  return { ...body, care_preimage_token: preview.body.care_preimage_token, mode: 'overwrite' };
}
test('legacy apply smart plug guard blocks pending repair under the real baseline lock', async () => {
  const s = fixture(), archive = await s.archive();
  const baseline = s.p.baselineJsonFile;
  const journal = path.join(`${baseline}.restore-repair-journals`, 'synthetic.json');
  const markdown = path.join(s.p.notesDir, 'enclosure_baseline.txt');
  const registry = path.join(notesDir, 'terrariums.json');
  const ordinary = path.join(s.p.notesDir, 'config.json');
  const deviceCall = jest.fn();
  const repair = jest.fn(async () => {
    for (const file of [baseline, journal, markdown, registry, ordinary]) fs.writeFileSync(file, 'synthetic repair mutation');
  });
  const guard = jest.fn(async ids => {
    expect(fs.existsSync(`${baseline}.mutation-lock`)).toBe(true);
    if (ids.includes('primary')) throw Object.assign(new Error('bound fixture enclosure'), { code: 'SMART_PLUG_SYNC_RESTORE_BLOCKED' });
    deviceCall();
  });
  const adapter = createRestoreLifecycleAdapter({
    fs, lifecycleService: { assertRepairClearLocked: repair },
    getTerrariumPaths: id => ({ ...s.p, terrariumId: id, baselineJsonFile: path.join(notesDir, id, 'enclosure_baseline.json') }),
    loadRegistry: f.loadRegistry, getRegistryTerrariums: f.getRegistryTerrariums,
    assertSmartPlugRestoreAllowed: guard
  });
  const { client } = f.mountedBackup({ crypto, lifecycleRestoreHooks: adapter });
  const confirmation = await syncPreview(client, archive);
  fs.mkdirSync(path.dirname(journal), { recursive: true });
  fs.writeFileSync(journal, JSON.stringify({ operation_id: 'synthetic', context_epoch: s.authority.context_epoch, publication: { completed: false } }));
  fs.writeFileSync(markdown, '# Pending synthetic resident\n');
  const files = [baseline, journal, markdown, registry, ordinary, ...names.map(carePath)];
  const before = files.map(file => fs.readFileSync(file));
  repair.mockClear();
  const result = await client.post('/api/backup/restore/apply').send(confirmation);
  expect(result.status).toBe(409);
  expect(result.body).toMatchObject({ code: 'SMART_PLUG_SYNC_RESTORE_BLOCKED', files_written: [], partial_apply: false });
  expect(guard).toHaveBeenCalledWith(expect.arrayContaining(['primary']));
  expect(repair).not.toHaveBeenCalled();
  expect(deviceCall).not.toHaveBeenCalled();
  files.forEach((file, index) => expect(fs.readFileSync(file)).toEqual(before[index]));
}, 15000);
test.each(['sync', 'job'])('%s actual preview/apply restores bytes, amendments and preference with real lifecycle locks', async kind => {
  const s = fixture(), source = await s.archive(), archive = { ...source, buffer: kind === 'job' ? source.exported.buffer : source.buffer };
  for (const name of names) fs.unlinkSync(carePath(name));
  const { client } = f.mountedBackup({ crypto, lifecycleRestoreHooks: s.lifecycleRestoreHooks });
  let result;
  if (kind === 'sync') result = await client.post('/api/backup/restore/apply').send(await syncPreview(client, archive));
  else { const j = await job(client, archive); result = await client.post(`/api/backup/restore/jobs/${j.id}/apply`).send({ sha256: j.sha256, mode: 'overwrite' }); }
  expect(result.status).toBe(200);
  names.forEach((name, index) => expect(fs.readFileSync(carePath(name))).toEqual(archive.bytes[index]));
  expect(await s.service.history(s.input)).toEqual(archive.history);
}, 15000);
test.each(['sync', 'job'])('%s post-preview append conflicts before any care or config overwrite', async kind => {
  const s = fixture(), archive = await s.archive();
  const { client, router } = f.mountedBackup({ crypto, lifecycleRestoreHooks: s.lifecycleRestoreHooks });
  const preview = kind === 'sync' ? await syncPreview(client, archive) : await job(client, archive);
  await s.service.record({ ...s.input, body: { ...s.input.body, operation_id: crypto.randomUUID(), measured_date: '2026-06-02' } });
  const current = fs.readFileSync(carePath(names[0]));
  fs.writeFileSync(path.join(notesDir, 'primary/config.json'), 'unchanged');
  const result = kind === 'sync' ? await client.post('/api/backup/restore/apply').send(preview)
    : await client.post(`/api/backup/restore/jobs/${preview.id}/apply`).send({ sha256: preview.sha256, mode: 'overwrite' });
  expect(result.status).toBe(409); expect(result.body.code).toBe('RESTORE_CONFLICT');
  expect(fs.readFileSync(carePath(names[0]))).toEqual(current);
  expect(fs.readFileSync(carePath(names[1]))).toEqual(archive.bytes[1]);
  expect(fs.readFileSync(path.join(notesDir, 'primary/config.json'), 'utf8')).toBe('unchanged');
  if (kind === 'job') {
    const original = router.restoreJobs.get(preview.id).careFileSnapshots;
    await client.post(`/api/backup/restore/jobs/${preview.id}/preview`).send({});
    expect(router.restoreJobs.get(preview.id).careFileSnapshots).toEqual(original);
  }
}, 15000);
test.each(['sync', 'job'])('%s same-size preference bytes with restored mtime still conflict', async kind => {
  const s = fixture(), archive = await s.archive();
  const { client } = f.mountedBackup({ crypto, lifecycleRestoreHooks: s.lifecycleRestoreHooks });
  const preview = kind === 'sync' ? await syncPreview(client, archive) : await job(client, archive);
  const file = carePath(names[1]), stat = fs.statSync(file);
  await s.service.preference({ ...s.input, body: { context_epoch: s.authority.context_epoch, unit: 'kg' } });
  fs.utimesSync(file, stat.atime, stat.mtime);
  expect(fs.statSync(file).size).toBe(stat.size);
  const result = kind === 'sync' ? await client.post('/api/backup/restore/apply').send(preview)
    : await client.post(`/api/backup/restore/jobs/${preview.id}/apply`).send({ sha256: preview.sha256, mode: 'overwrite' });
  expect(result.status).toBe(409); expect(fs.readFileSync(carePath(names[0]))).toEqual(archive.bytes[0]);
  expect(JSON.parse(fs.readFileSync(file)).residents.resident.unit).toBe('kg');
}, 15000);
test('absent to present after preview never authorizes an additive overwrite; old jobs need preview', async () => {
  const s = fixture();
  const phases = createRestorePhaseObserver();
  activeRestorePhaseObserver = phases;
  phases.begin('archive-build');
  const archive = await s.archive();
  phases.end('archive-build');
  names.forEach(name => fs.unlinkSync(carePath(name)));
  const { client, router } = f.mountedBackup({ crypto, lifecycleRestoreHooks: s.lifecycleRestoreHooks });
  const j = await job(client, archive, phases, { upload: 'first-upload', preview: 'first-preview' });
  expect(j.preview.body.preview.files.find(file => file.path.endsWith(names[0])).care_file_snapshot).toEqual({ exists: false, sha256: null });
  fs.writeFileSync(carePath(names[0]), 'new evidence');
  phases.begin('conflicting-apply');
  const result = await client.post(`/api/backup/restore/jobs/${j.id}/apply`).send({ sha256: j.sha256, mode: 'overwrite' });
  phases.end('conflicting-apply');
  expect(result.status).toBe(409); expect(fs.existsSync(carePath(names[1]))).toBe(false);
  phases.begin('abort');
  await client.post(`/api/backup/restore/jobs/${j.id}/abort`).send({});
  phases.end('abort');
  const old = await job(client, archive, phases, { upload: 'second-upload', preview: 'second-preview' });
  phases.begin('snapshot-delete');
  delete router.restoreJobs.get(old.id).careFileSnapshots;
  phases.end('snapshot-delete');
  phases.begin('old-apply');
  const missing = await client.post(`/api/backup/restore/jobs/${old.id}/apply`).send({ sha256: old.sha256, mode: 'overwrite' });
  phases.end('old-apply');
  expect(missing.body.code).toBe('RESTORE_JOB_REPREVIEW_REQUIRED');
  phases.complete();
}, 15000);
test('sync rejects missing, expired or other-archive preview tokens; additive conflicts unchanged', async () => {
  const s = fixture(), archive = await s.archive(); let now = 1000;
  const { client } = f.mountedBackup({ crypto, dateFactory: () => new Date(now), lifecycleRestoreHooks: s.lifecycleRestoreHooks });
  const original = await syncPreview(client, archive);
  expect((await client.post('/api/backup/restore/apply').send({ ...original, care_preimage_token: 'unknown' })).body.code).toBe('RESTORE_CARE_PREVIEW_REQUIRED');
  const changed = await f.archiveFor({ terrariums: f.loadRegistry().terrariums, files: [{ path: `notes/primary/care/${names[0]}`, buffer: Buffer.from('changed') }] });
  expect((await client.post('/api/backup/restore/apply').send({ ...original, archiveBase64: changed.buffer.toString('base64') })).body.code).toBe('RESTORE_CARE_PREVIEW_REQUIRED');
  expect((await client.post('/api/backup/restore/apply').send({ ...original, mode: 'additive' })).body.code).toBe('RESTORE_CONFLICT');
  now += 900001;
  expect((await client.post('/api/backup/restore/apply').send(original)).body.code).toBe('RESTORE_CARE_PREVIEW_REQUIRED');
}, 15000);
test('sync care preview cache is bounded and archives without care retain their old workflow', async () => {
  const s = fixture(), archive = await s.archive();
  const { client } = f.mountedBackup({ crypto, lifecycleRestoreHooks: s.lifecycleRestoreHooks });
  const first = await syncPreview(client, archive);
  for (let n = 0; n < 100; n++) await syncPreview(client, archive);
  expect((await client.post('/api/backup/restore/apply').send(first)).body.code).toBe('RESTORE_CARE_PREVIEW_REQUIRED');
  const plain = await f.archiveFor({ terrariums: [], files: [] });
  const body = { archiveBase64: plain.buffer.toString('base64') };
  expect((await client.post('/api/backup/restore/dry-run').send(body)).body.care_preimage_token).toBeUndefined();
  expect((await client.post('/api/backup/restore/apply').send(body)).status).toBe(200);
}, 15000);
test.each([
  ['rollback', 1000, 999, false],
  ['invalid current clock', 1000, NaN, false],
  ['invalid original clock', NaN, 1000, false],
  ['non-finite original clock', Infinity, 1000, false],
  ['non-finite age', -Number.MAX_VALUE, Number.MAX_VALUE, false],
  ['exact expiry', 1000, 901000, false],
  ['just before expiry', 1000, 900999, true],
  ['zero age', 1000, 1000, true]
])('care token age fails closed: %s', async (_name, initial, current, allowed) => {
  const s = fixture(), archive = await s.archive();
  let clock = initial;
  const { client } = f.mountedBackup({ crypto, dateFactory: () => ({ getTime: () => clock }), lifecycleRestoreHooks: s.lifecycleRestoreHooks });
  const confirmation = await syncPreview(client, archive);
  const original = names.map(name => fs.readFileSync(carePath(name)));
  clock = current;
  const result = await client.post('/api/backup/restore/apply').send(confirmation);
  expect(result.status).toBe(allowed ? 200 : 409);
  if (!allowed) expect(result.body.code).toBe('RESTORE_CARE_PREVIEW_REQUIRED');
  names.forEach((name, index) => expect(fs.readFileSync(carePath(name))).toEqual(original[index]));
}, 15000);
test('care CAS requires actual locks, detects disappearance and never transforms legacy path-like bytes', async () => {
  const s = fixture(), archive = await s.archive();
  const preview = await f.buildRestorePreview({ buffer: archive.buffer, notesDir });
  const engine = createRestoreApplyEngine(f.backupDeps({ crypto }));
  const writes = preview.files;
  const options = { buffer: archive.buffer, notesDir, writes, audit: engine.createRestoreAudit([]), legacyPathRewrites: [{ from: '/old', to: '/new' }] };
  await expect(engine.writeRestoreFiles(options)).rejects.toMatchObject({ code: 'RESTORE_CONFLICT', filesWritten: [] });
  fs.unlinkSync(carePath(names[1]));
  expect(() => engine.validateCarePreimages({ notesDir, writes, careFileSnapshots: weightCareSnapshots(writes), baselineLocksHeld: new Set(['primary']) })).toThrow();
  const bytes = Buffer.concat([Buffer.from('{"note":"/old","unknown":"/old"}\n\n'), Buffer.from([255])]);
  expect(engine.applyLegacyPathCorrectionsToBuffer(bytes, `notes/primary/care/${names[0]}`, options.legacyPathRewrites).buffer).toEqual(bytes);
  const read = jest.spyOn(fs, 'openSync').mockImplementation(() => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); });
  expect(() => engine.validateCarePreimages({ notesDir, writes, careFileSnapshots: {}, baselineLocksHeld: new Set(['primary']) })).toThrow('WEIGHT_PATH_UNSAFE');
  read.mockRestore();
}, 15000);
test('checkpointed care file resume uses exact target, not stale preimage or arbitrary overwrite', async () => {
  const s = fixture(), archive = await s.archive();
  const preview = await f.buildRestorePreview({ buffer: archive.buffer, notesDir });
  const engine = createRestoreApplyEngine(f.backupDeps({ crypto }));
  const writes = preview.files, preparedPlan = await engine.preflightRestoreFiles({ buffer: archive.buffer, notesDir, writes });
  const options = { notesDir, writes, careFileSnapshots: {}, baselineLocksHeld: new Set(['primary']), resumedPaths: new Set(writes.map(file => file.path)), preparedPlan };
  expect(() => engine.validateCarePreimages(options)).not.toThrow();
  fs.appendFileSync(carePath(names[0]), 'new');
  expect(() => engine.validateCarePreimages(options)).toThrow();
}, 15000);
test('job resumes a checkpointed care write without rebasing the original preview', async () => {
  const s = fixture(), archive = await s.archive();
  names.forEach(name => fs.unlinkSync(carePath(name)));
  let fail = true;
  const { client, router } = f.mountedBackup({ crypto, lifecycleRestoreHooks: s.lifecycleRestoreHooks,
    writeFileAtomic: (file, bytes) => {
      if (file === carePath(names[1]) && fail) throw Object.assign(new Error('injected disk failure'), { code: 'EIO' });
      f.writeFileAtomic(file, bytes);
    } });
  const j = await job(client, archive), url = `/api/backup/restore/jobs/${j.id}/apply`;
  const result = await client.post(url).send({ sha256: j.sha256, mode: 'overwrite' });
  expect(result.status).toBe(500); expect(router.restoreJobs.get(j.id).status).toBe('interrupted');
  expect(fs.readFileSync(carePath(names[0]))).toEqual(archive.bytes[0]);
  expect(fs.existsSync(carePath(names[1]))).toBe(false);
  fail = false;
  const retry = await client.post(url).send({ sha256: j.sha256, mode: 'overwrite' });
  expect(retry.status).toBe(200);
  expect(router.restoreJobs.get(j.id).careFileSnapshots[`notes/primary/care/${names[0]}`]).toEqual({ exists: false, sha256: null });
  expect(await s.service.history(s.input)).toEqual(archive.history);
}, 15000);
test.each(['unchanged', 'changed JSON', 'checkpointed Markdown', 'new measurement'])('authority job resumes the complete pending generation only with intact preimages: %s', async state => {
  const s = fixture(); await s.service.record(s.input);
  const baselinePath = 'notes/primary/enclosure_baseline.json', ledgerPath = `notes/primary/care/${names[0]}`;
  const originalBaseline = fs.readFileSync(s.p.baselineJsonFile), originalLedger = fs.readFileSync(carePath(names[0]));
  const markdownPath = 'notes/primary/enclosure_baseline.txt', markdownFile = path.join(s.p.notesDir, 'enclosure_baseline.txt');
  const generateBaselineMarkdown = authority => `# Resident: ${authority.primary_resident_id}\n`;
  const originalMarkdown = generateBaselineMarkdown(s.authority);
  fs.writeFileSync(markdownFile, originalMarkdown);
  // Change the primary without reassigning the previous resident's measurements.
  const transition = '2026-08-11T00:00:00Z';
  const target = { ...s.authority, residents: [
    { ...s.authority.residents[0], active: false },
    { id: 'replacement', name: 'Replacement', species: 'Example', active: true }
  ], primary_resident_id: 'replacement', periods: [
    { ...s.authority.periods[0], end_at: transition },
    { resident_id: 'replacement', start_at: transition, end_at: null }
  ] };
  target.context_epoch = contextEpoch(target);
  const archive = await f.archiveFor({ terrariums: [f.loadRegistry().terrariums[0]], files: [
    { path: baselinePath, buffer: Buffer.from(JSON.stringify(target)) },
    { path: markdownPath, buffer: Buffer.from('archived B markdown is regenerated') },
    { path: 'notes/primary/config.json', buffer: Buffer.from('replacement config') },
    { path: ledgerPath, buffer: originalLedger }
  ] });
  let fail = true;
  const { client, router } = f.mountedBackup({ crypto, evergreenCutover: { baseline_migration: true },
    generateBaselineMarkdown,
    lifecycleRestoreHooks: s.lifecycleRestoreHooks,
    mutateRegistryDurably: async mutate => f.saveRegistry(await mutate(f.loadRegistry())),
    writeFileAtomic: (file, bytes) => {
      if (bytes.toString() === 'replacement config' && fail) throw Object.assign(new Error('before ledger write'), { code: 'EIO' });
      f.writeFileAtomic(file, bytes);
    } });
  const j = await job(client, archive), url = `/api/backup/restore/jobs/${j.id}/apply`;
  const stored = router.restoreJobs.get(j.id);
  const preimages = JSON.parse(JSON.stringify({ baseline: stored.baselineJsonSnapshots, care: stored.careFileSnapshots }));
  expect(preimages.baseline[baselinePath]).toEqual({ exists: true, sha256: crypto.createHash('sha256').update(originalBaseline).digest('hex') });
  expect(preimages.care[ledgerPath]).toEqual({ exists: true, sha256: crypto.createHash('sha256').update(originalLedger).digest('hex') });
  const confirmation = { sha256: j.sha256, mode: 'overwrite' };
  expect((await client.post(url).send(confirmation)).status).toBe(500);
  expect(stored.error.message).toBe('before ledger write');
  expect(stored.status).toBe('interrupted'); expect(stored.filesWritten).toEqual([]);
  expect(fs.readFileSync(s.p.baselineJsonFile)).toEqual(originalBaseline);
  expect(fs.readFileSync(carePath(names[0]))).toEqual(originalLedger);
  expect(fs.readFileSync(markdownFile, 'utf8')).toBe(originalMarkdown);
  if (state === 'changed JSON') fs.writeFileSync(s.p.baselineJsonFile, JSON.stringify({ ...s.authority, provenance: { source: 'concurrent change' } }));
  if (state === 'checkpointed Markdown') stored.filesWritten.push(markdownPath);
  if (state === 'new measurement') {
    await s.service.record({ ...s.input, body: { ...s.input.body, operation_id: crypto.randomUUID(), measured_date: '2026-06-02' } });
  }
  const ledgerBeforeResume = fs.readFileSync(carePath(names[0]));
  const ledgerInode = fs.statSync(carePath(names[0])).ino;
  if (state === 'new measurement') expect(ledgerBeforeResume.length).toBeGreaterThan(originalLedger.length);
  else expect(ledgerBeforeResume).toEqual(originalLedger);
  const baselineBeforeResume = fs.readFileSync(s.p.baselineJsonFile);
  fail = false;
  const resumed = await client.post(url).send(confirmation);
  expect({ baseline: stored.baselineJsonSnapshots, care: stored.careFileSnapshots }).toEqual(preimages);
  if (state !== 'unchanged') {
    expect(resumed.status).toBe(409); expect(resumed.body.code).toBe('RESTORE_CONFLICT');
    const conflictPath = { 'changed JSON': baselinePath, 'checkpointed Markdown': markdownPath, 'new measurement': ledgerPath };
    expect(resumed.body.file_conflicts).toContain(conflictPath[state]);
    expect(fs.readFileSync(s.p.baselineJsonFile)).toEqual(baselineBeforeResume);
    expect(fs.readFileSync(markdownFile, 'utf8')).toBe(originalMarkdown);
    expect(fs.readFileSync(carePath(names[0]))).toEqual(ledgerBeforeResume);
    expect(fs.readFileSync(path.join(notesDir, 'primary/config.json'), 'utf8')).toBe('{"ok":true}');
  } else {
    expect(resumed.status).toBe(200); expect(stored.status).toBe('applied');
    expect(stored.filesWritten).not.toContain(ledgerPath);
    expect(fs.statSync(carePath(names[0])).ino).toBe(ledgerInode);
    expect(fs.readFileSync(carePath(names[0]))).toEqual(originalLedger);
    expect(fs.readFileSync(path.join(notesDir, 'primary/config.json'), 'utf8')).toBe('replacement config');
    expect(JSON.parse(fs.readFileSync(s.p.baselineJsonFile)).primary_resident_id).toBe('replacement');
    expect(fs.readFileSync(markdownFile, 'utf8')).toBe(generateBaselineMarkdown(target));
  }
}, 15000);
test('mutation between fresh apply preview and real lock acquisition is rejected before any writes', async () => {
  const s = fixture(), archive = await s.archive();
  const hooks = { withRestoreLocks: async (options, callback) => {
    await s.service.preference({ ...s.input, body: { context_epoch: s.authority.context_epoch, unit: 'kg' } });
    return s.lifecycleRestoreHooks.withRestoreLocks(options, callback);
  } };
  const { client } = f.mountedBackup({ crypto, lifecycleRestoreHooks: hooks });
  const confirmation = await syncPreview(client, archive);
  const result = await client.post('/api/backup/restore/apply').send(confirmation);
  expect(result.status).toBe(409); expect(result.body.files_written).toEqual([]);
  expect(fs.readFileSync(carePath(names[0]))).toEqual(archive.bytes[0]);
}, 15000);
test.each(['sync', 'job'])('%s legacy ledger refuses preview and entire apply before earlier ordinary/baseline writes', async kind => {
  const s = fixture();
  const { record } = await s.service.record(s.input);
  const legacy = Buffer.from(JSON.stringify({ ...record, version: 1, measured_time: '2026-06-01T00:00:00Z', timezone: 'UTC', measured_at: '2026-06-01T00:00:00.000Z' }));
  const archive = await f.archiveFor({ terrariums: f.loadRegistry().terrariums, files: [
    { path: 'notes/primary/config.json', buffer: Buffer.from('must not write') },
    { path: 'notes/primary/enclosure_baseline.json', buffer: fs.readFileSync(s.p.baselineJsonFile) },
    { path: `notes/primary/care/${names[0]}`, buffer: legacy }
  ] });
  const before = [s.p.baselineJsonFile, path.join(notesDir, 'primary/config.json'), carePath(names[0])].map(file => [file, fs.readFileSync(file)]);
  const prepareRestore = jest.fn();
  const { client, router } = f.mountedBackup({ crypto, lifecycleRestoreHooks: { ...s.lifecycleRestoreHooks, prepareRestore } });
  if (kind === 'sync') {
    const body = { archiveBase64: archive.buffer.toString('base64'), mode: 'overwrite' };
    for (const endpoint of ['dry-run', 'apply']) {
      const result = await client.post(`/api/backup/restore/${endpoint}`).send(body);
      expect(result.status).toBe(409); expect(result.body.code).toBe('RESTORE_WEIGHT_VERSION_UNSUPPORTED');
    }
  } else {
    const upload = await client.post('/api/backup/restore/jobs').attach('archive', archive.buffer, 'backup.zip');
    const preview = await client.post(`/api/backup/restore/jobs/${upload.body.id}/preview`).send({});
    expect(preview.status).toBe(409); expect(preview.body.code).toBe('RESTORE_WEIGHT_VERSION_UNSUPPORTED');
    // Simulate a durable job previewed by the previous build; apply must revalidate.
    router.restoreJobs.get(upload.body.id).status = 'previewed';
    router.restoreJobs.get(upload.body.id).previewedAt = Date.now();
    const apply = await client.post(`/api/backup/restore/jobs/${upload.body.id}/apply`).send({ sha256: upload.body.sha256, mode: 'overwrite' });
    expect(apply.status).toBe(409); expect(apply.body.code).toBe('RESTORE_WEIGHT_VERSION_UNSUPPORTED');
  }
  expect(prepareRestore).not.toHaveBeenCalled();
  before.forEach(([file, bytes]) => expect(fs.readFileSync(file)).toEqual(bytes));
  const engine = createRestoreApplyEngine(f.backupDeps({ crypto }));
  const writes = (await readBackupManifest(archive.buffer)).files.map(file => ({ ...file, action: 'replace_conflict' }));
  await expect(engine.preflightRestoreFiles({ buffer: archive.buffer, notesDir, writes })).rejects.toMatchObject({ code: 'RESTORE_WEIGHT_VERSION_UNSUPPORTED', status: 409 });
  const previewed = writes.map(file => file.path.endsWith(names[0]) ? { ...file, care_file_snapshot: {
    exists: true, sha256: crypto.createHash('sha256').update(fs.readFileSync(carePath(names[0]))).digest('hex')
  } } : file);
  await expect(engine.writeRestoreFiles({ buffer: archive.buffer, notesDir, writes: previewed, baselineLocksHeld: new Set(['primary']) }))
    .rejects.toMatchObject({ code: 'RESTORE_WEIGHT_VERSION_UNSUPPORTED', filesWritten: [] });
}, 15000);
test.each(['wrong scope', 'fork', 'duplicate day', 'intermediate duplicate', 'invalid date', 'old field', 'orphan'])('restore refuses invalid v2: %s', async defect => {
  const s = fixture(); const { record } = await s.service.record(s.input);
  const next = { ...record, record_id: crypto.randomUUID() };
  const rows = [record];
  if (defect === 'wrong scope') rows[0] = { ...record, terrarium_id: 'elsewhere' };
  if (defect === 'fork') rows.push({ ...next, corrects: record.record_id }, { ...next, record_id: crypto.randomUUID(), corrects: record.record_id });
  if (defect === 'duplicate day' || defect === 'intermediate duplicate') rows.push(next);
  if (defect === 'intermediate duplicate') rows.push({ ...next, record_id: crypto.randomUUID(), corrects: next.record_id, measured_date: '2026-06-02' });
  if (defect === 'invalid date') rows[0] = { ...record, measured_date: '2026-02-30' };
  if (defect === 'old field') rows[0] = { ...record, timezone: 'UTC' };
  if (defect === 'orphan') rows[0] = { ...record, resident_id: 'missing' };
  const archive = await f.archiveFor({ terrariums: f.loadRegistry().terrariums, files: [
    { path: 'notes/primary/config.json', buffer: Buffer.from('must not write') },
    { path: `notes/primary/care/${names[0]}`, buffer: Buffer.from(rows.map(row => JSON.stringify(row)).join('\n')) }
  ] });
  const { client } = f.mountedBackup({ crypto, lifecycleRestoreHooks: s.lifecycleRestoreHooks });
  for (const endpoint of ['dry-run', 'apply']) {
    const result = await client.post(`/api/backup/restore/${endpoint}`).send({ archiveBase64: archive.buffer.toString('base64'), mode: 'overwrite' });
    expect(result.status).toBe(409); expect(result.body.code).toBe('RESTORE_WEIGHT_INVALID');
  }
  const engine = createRestoreApplyEngine(f.backupDeps({ crypto }));
  await expect(engine.preflightRestoreFiles({ buffer: archive.buffer, notesDir, writes: (await readBackupManifest(archive.buffer)).files })).rejects.toMatchObject({ code: 'RESTORE_WEIGHT_INVALID' });
}, 15000);
test.each(['sync', 'job'])('%s baseline-only restore cannot orphan retained ledger and preserves absent-archive bytes', async kind => {
  const s = fixture(); await s.service.record(s.input);
  const baselineBytes = fs.readFileSync(s.p.baselineJsonFile), ledgerBytes = fs.readFileSync(carePath(names[0]));
  const baseline = { ...s.authority, residents: [], periods: [], primary_resident_id: null };
  baseline.context_epoch = contextEpoch(baseline);
  const archiveForBaseline = bytes => f.archiveFor({ terrariums: f.loadRegistry().terrariums, files: [
    { path: 'notes/primary/config.json', buffer: Buffer.from('must not write') },
    { path: 'notes/primary/enclosure_baseline.json', buffer: bytes }
  ] });
  const invalid = await archiveForBaseline(Buffer.from(JSON.stringify(baseline)));
  const { client, router } = f.mountedBackup({ crypto, lifecycleRestoreHooks: s.lifecycleRestoreHooks });
  const rejected = await client.post('/api/backup/restore/dry-run').send({ archiveBase64: invalid.buffer.toString('base64') });
  expect(rejected.status).toBe(409); expect(rejected.body.code).toBe('RESTORE_WEIGHT_INVALID');
  const valid = await archiveForBaseline(baselineBytes);
  const preview = kind === 'sync' ? await syncPreview(client, valid) : await job(client, valid);
  if (kind === 'job') {
    const saved = router.restoreJobs.get(preview.id).careFileSnapshots;
    delete router.restoreJobs.get(preview.id).careFileSnapshots;
    const old = await client.post(`/api/backup/restore/jobs/${preview.id}/apply`).send({ sha256: preview.sha256, mode: 'overwrite' });
    expect(old.body.code).toBe('RESTORE_JOB_REPREVIEW_REQUIRED');
    router.restoreJobs.get(preview.id).careFileSnapshots = saved;
    router.restoreJobs.get(preview.id).status = 'previewed';
  }
  const applied = kind === 'sync' ? await client.post('/api/backup/restore/apply').send(preview)
    : await client.post(`/api/backup/restore/jobs/${preview.id}/apply`).send({ sha256: preview.sha256, mode: 'overwrite' });
  expect(applied.status).toBe(200);
  expect(fs.readFileSync(carePath(names[0]))).toEqual(ledgerBytes);
  expect(fs.readFileSync(s.p.baselineJsonFile)).toEqual(baselineBytes);
}, 15000);
test.each(['append', 'create'])('baseline-only preview retains care byte fence against later %s', async mutation => {
  const s = fixture();
  if (mutation === 'append') await s.service.record(s.input);
  const archive = await f.archiveFor({ terrariums: f.loadRegistry().terrariums, files: [
    { path: 'notes/primary/config.json', buffer: Buffer.from('must not write') },
    { path: 'notes/primary/enclosure_baseline.json', buffer: fs.readFileSync(s.p.baselineJsonFile) }
  ] });
  const { client } = f.mountedBackup({ crypto, lifecycleRestoreHooks: s.lifecycleRestoreHooks });
  const preview = await syncPreview(client, archive);
  await s.service.record({ ...s.input, body: { ...s.input.body, operation_id: crypto.randomUUID(), measured_date: '2026-06-02' } });
  const before = fs.readFileSync(carePath(names[0]));
  const result = await client.post('/api/backup/restore/apply').send(preview);
  expect(result.status).toBe(409);
  expect(fs.readFileSync(carePath(names[0]))).toEqual(before);
}, 15000);
test.each(['original', 'omitted'])('baseline-only sync restore refuses disappeared retained ledger with %s token', async token => {
  const s = fixture(); await s.service.record(s.input);
  const baseline = fs.readFileSync(s.p.baselineJsonFile), config = fs.readFileSync(path.join(notesDir, 'primary/config.json'));
  const archive = await f.archiveFor({ terrariums: [f.loadRegistry().terrariums[0]], files: [
    { path: 'notes/primary/config.json', buffer: Buffer.from('must not write') },
    { path: 'notes/primary/enclosure_baseline.json', buffer: baseline }
  ] });
  const prepareRestore = jest.fn(), applyRestore = jest.fn();
  const { client } = f.mountedBackup({ crypto, lifecycleRestoreHooks: { ...s.lifecycleRestoreHooks, prepareRestore, applyRestore } });
  const confirmation = await syncPreview(client, archive);
  expect(confirmation.care_preimage_token).toEqual(expect.any(String));
  fs.unlinkSync(carePath(names[0]));
  if (token === 'omitted') delete confirmation.care_preimage_token;
  const result = await client.post('/api/backup/restore/apply').send(confirmation);
  expect(result.status).toBe(409);
  expect(result.body.code).toBe(token === 'original' ? 'RESTORE_CONFLICT' : 'RESTORE_CARE_PREVIEW_REQUIRED');
  expect(prepareRestore).not.toHaveBeenCalled(); expect(applyRestore).not.toHaveBeenCalled();
  expect(fs.readFileSync(s.p.baselineJsonFile)).toEqual(baseline);
  expect(fs.readFileSync(path.join(notesDir, 'primary/config.json'))).toEqual(config);
  expect(fs.existsSync(carePath(names[0]))).toBe(false);
}, 15000);
test.each(['absent', 'empty'])('baseline-only sync preview binds unchanged %s retained ledger', async state => {
  const s = fixture();
  if (state === 'empty') { fs.mkdirSync(path.dirname(carePath(names[0]))); fs.writeFileSync(carePath(names[0]), ''); }
  const archive = await f.archiveFor({ terrariums: [f.loadRegistry().terrariums[0]], files: [
    { path: 'notes/primary/enclosure_baseline.json', buffer: fs.readFileSync(s.p.baselineJsonFile) }
  ] });
  const { client } = f.mountedBackup({ crypto, lifecycleRestoreHooks: s.lifecycleRestoreHooks });
  const confirmation = await syncPreview(client, archive);
  expect(confirmation.care_preimage_token).toEqual(expect.any(String));
  expect((await client.post('/api/backup/restore/apply').send(confirmation)).status).toBe(200);
  expect(fs.existsSync(carePath(names[0]))).toBe(state === 'empty');
}, 15000);
test('restore resulting baseline accepts legacy roster but refuses missing/unreadable authority for known events', async () => {
  const s = fixture(); await s.service.record(s.input);
  const archive = await f.archiveFor({ terrariums: f.loadRegistry().terrariums, files: [
    { path: `notes/primary/care/${names[0]}`, buffer: fs.readFileSync(carePath(names[0])) }
  ] });
  fs.writeFileSync(s.p.baselineJsonFile, JSON.stringify({ resident: { id: 'resident' } }));
  await expect(f.buildRestorePreview({ buffer: archive.buffer, notesDir })).resolves.toMatchObject({ checksum_verified: true });
  for (const baseline of ['{}', '{', 'null', '{"residents":{}}']) {
    fs.writeFileSync(s.p.baselineJsonFile, baseline);
    await expect(f.buildRestorePreview({ buffer: archive.buffer, notesDir })).rejects.toMatchObject({ code: 'RESTORE_WEIGHT_INVALID' });
  }
  fs.unlinkSync(s.p.baselineJsonFile);
  await expect(f.buildRestorePreview({ buffer: archive.buffer, notesDir })).rejects.toMatchObject({ code: 'RESTORE_WEIGHT_INVALID' });
  const read = fs.readFileSync;
  jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...args) => {
    if (file === s.p.baselineJsonFile) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return read(file, ...args);
  });
  await expect(f.buildRestorePreview({ buffer: archive.buffer, notesDir })).rejects.toMatchObject({ code: 'EACCES' });
}, 15000);
test.each(['oversize', 'symlink', 'directory', 'hardlink', 'ancestor alias'])('retained ledger %s fails before reading evidence bytes or publishing', async defect => {
  const s = fixture(); await s.service.record(s.input);
  const ledger = carePath(names[0]);
  const archive = await f.archiveFor({ terrariums: f.loadRegistry().terrariums, files: [
    { path: 'notes/primary/enclosure_baseline.json', buffer: fs.readFileSync(s.p.baselineJsonFile) }
  ] });
  if (defect === 'oversize') fs.truncateSync(ledger, 50 * 1024 * 1024 + 1);
  if (defect === 'symlink' || defect === 'directory') {
    fs.unlinkSync(ledger);
    if (defect === 'symlink') fs.symlinkSync(s.p.baselineJsonFile, ledger);
    else fs.mkdirSync(ledger);
  }
  if (defect === 'hardlink') fs.linkSync(ledger, carePath('alias'));
  if (defect === 'ancestor alias') {
    fs.renameSync(path.dirname(ledger), path.join(s.p.notesDir, 'retained-care'));
    fs.symlinkSync(path.join(s.p.notesDir, 'retained-care'), path.dirname(ledger));
  }
  const read = jest.spyOn(fs, 'readSync'), close = jest.spyOn(fs, 'closeSync');
  await expect(f.buildRestorePreview({ buffer: archive.buffer, notesDir })).rejects.toMatchObject({
    code: defect === 'oversize' ? 'WEIGHT_READ_LIMIT' : 'WEIGHT_PATH_UNSAFE', status: 503
  });
  expect(read).not.toHaveBeenCalled();
  if (defect === 'oversize') expect(close).toHaveBeenCalled();
}, 15000);
test.each(['sync', 'job'])('%s locked canonical care validation precedes lifecycle intent when retained roster changes after preview', async kind => {
  const s = fixture(); const archive = await s.archive();
  const prepareRestore = jest.fn();
  const hooks = { ...s.lifecycleRestoreHooks, prepareRestore, withRestoreLocks: (options, callback) => {
    const empty = { ...s.authority, residents: [], periods: [], primary_resident_id: null };
    empty.context_epoch = contextEpoch(empty);
    fs.writeFileSync(s.p.baselineJsonFile, JSON.stringify(empty));
    return s.lifecycleRestoreHooks.withRestoreLocks(options, callback);
  } };
  const { client } = f.mountedBackup({ crypto, lifecycleRestoreHooks: hooks });
  const preview = kind === 'sync' ? await syncPreview(client, archive) : await job(client, archive);
  const config = path.join(notesDir, 'primary/config.json'), before = fs.readFileSync(config);
  const result = kind === 'sync' ? await client.post('/api/backup/restore/apply').send(preview)
    : await client.post(`/api/backup/restore/jobs/${preview.id}/apply`).send({ sha256: preview.sha256, mode: 'overwrite' });
  expect(result.body).toMatchObject({ code: 'RESTORE_WEIGHT_INVALID' }); expect(result.status).toBe(409);
  expect(prepareRestore).not.toHaveBeenCalled(); expect(fs.readFileSync(config)).toEqual(before);
}, 15000);
test('interrupted legacy job cannot acquire care authorization via re-preview', async () => {
  const s = fixture(), archive = await s.archive();
  const { client, router } = f.mountedBackup({ crypto, lifecycleRestoreHooks: s.lifecycleRestoreHooks });
  const j = await job(client, archive), stored = router.restoreJobs.get(j.id);
  stored.status = 'interrupted'; delete stored.careFileSnapshots;
  const preview = await client.post(`/api/backup/restore/jobs/${j.id}/preview`).send({});
  expect(preview.status).toBe(200); expect(stored.careFileSnapshots).toBeUndefined();
  const result = await client.post(`/api/backup/restore/jobs/${j.id}/apply`).send({ sha256: j.sha256, mode: 'overwrite' });
  expect(result.status).toBe(409); expect(result.body.code).toBe('RESTORE_JOB_REPREVIEW_REQUIRED');
  names.forEach((name, index) => expect(fs.readFileSync(carePath(name))).toEqual(archive.bytes[index]));
}, 15000);
test('locked validation uses the canonical prepared baseline, not the archived legacy or current roster', async () => {
  const s = fixture(); await s.service.record(s.input);
  const archive = await f.archiveFor({ terrariums: f.loadRegistry().terrariums, files: [
    { path: 'notes/primary/enclosure_baseline.json', buffer: Buffer.from(JSON.stringify({ resident: s.authority.residents[0] })) },
    { path: `notes/primary/care/${names[0]}`, buffer: fs.readFileSync(carePath(names[0])) }
  ] });
  const engine = createRestoreApplyEngine(f.backupDeps({ crypto, authorityRestoreEnabled: true }));
  const writes = (await readBackupManifest(archive.buffer)).files;
  const preparedPlan = await engine.preflightRestoreFiles({ buffer: archive.buffer, notesDir, writes,
    incomingTerrariums: [{ id: 'primary' }], migrationInstant: '2026-01-01T00:00:00.000Z' });
  const prepared = JSON.parse(preparedPlan.entries['notes/primary/enclosure_baseline.json'].buffer);
  expect(prepared.schema_version).toBe(2); expect(prepared.residents[0].id).toBe('resident');
  fs.writeFileSync(s.p.baselineJsonFile, '{}');
  await expect(engine.validateCarePlan({ notesDir, writes, preparedPlan })).resolves.toBeUndefined();
  preparedPlan.entries['notes/primary/enclosure_baseline.json'].buffer = Buffer.from('{"residents":[]}');
  await expect(engine.validateCarePlan({ notesDir, writes, preparedPlan })).rejects.toMatchObject({ code: 'RESTORE_WEIGHT_INVALID', status: 409 });
}, 15000);

describe('weight preference restore validation', () => {
  test('validateRestorePreferences helper handles empty, valid, invalid JSON, and invalid targets', () => {
    expect(() => validateRestorePreferences(null)).not.toThrow();
    expect(() => validateRestorePreferences(Buffer.alloc(0))).not.toThrow();
    expect(() => validateRestorePreferences(Buffer.from('not json'))).toThrow(expect.objectContaining({
      code: 'RESTORE_WEIGHT_INVALID',
      status: 409,
      filesWritten: [],
      legacyPathCorrections: []
    }));
    expect(() => validateRestorePreferences(Buffer.from(JSON.stringify({ version: 2 })))).toThrow(expect.objectContaining({
      code: 'RESTORE_WEIGHT_INVALID',
      status: 409
    }));
    expect(() => validateRestorePreferences(Buffer.from(JSON.stringify({
      version: 1,
      residents: { resident: { unit: 'invalid' } }
    })))).toThrow(expect.objectContaining({
      code: 'RESTORE_WEIGHT_INVALID',
      status: 409
    }));
    expect(() => validateRestorePreferences(Buffer.from(JSON.stringify({
      version: 1,
      residents: { resident: { unit: 'g', target: { lower: '50', upper: '40', unit: 'g' } } }
    })))).toThrow(expect.objectContaining({
      code: 'RESTORE_WEIGHT_INVALID',
      status: 409
    }));
    expect(() => validateRestorePreferences(Buffer.from(JSON.stringify({
      version: 1,
      residents: { resident: { unit: 'g', target: { lower: '40', upper: '50', unit: 'g' } } }
    })))).not.toThrow();
  });

  test('validateRestorePreferences rejects document exceeding PREFERENCE_LIMIT before parsing with 409 RESTORE_WEIGHT_INVALID', () => {
    const base = JSON.stringify({ version: 1, residents: { resident: { unit: 'g' } } });
    const exact = Buffer.concat([Buffer.from(base), Buffer.alloc(PREFERENCE_LIMIT - Buffer.byteLength(base), 32)]);
    expect(exact.length).toBe(PREFERENCE_LIMIT);
    expect(() => validateRestorePreferences(exact)).not.toThrow();

    const overLimit = Buffer.concat([exact, Buffer.from(' ')]);
    expect(overLimit.length).toBe(PREFERENCE_LIMIT + 1);
    expect(() => validateRestorePreferences(overLimit)).toThrow(expect.objectContaining({
      code: 'RESTORE_WEIGHT_INVALID',
      status: 409,
      filesWritten: [],
      legacyPathCorrections: []
    }));
  });

  test.each(['sync', 'job'])('%s restore rejects invalid preference target without ledger and writes no files', async kind => {
    const s = fixture();
    const configPath = path.join(notesDir, 'primary/config.json');
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, 'must-not-change');

    const invalidPref = {
      version: 1,
      residents: { resident: { unit: 'g', target: { lower: '50', upper: '40', unit: 'g' } } }
    };
    const archive = await f.archiveFor({
      terrariums: f.loadRegistry().terrariums,
      files: [
        { path: 'notes/primary/config.json', buffer: Buffer.from('unauthorized-overwrite') },
        { path: 'notes/primary/care/resident-weight-preferences.json', buffer: Buffer.from(JSON.stringify(invalidPref)) }
      ]
    });

    const { client, router } = f.mountedBackup({ crypto, lifecycleRestoreHooks: s.lifecycleRestoreHooks });
    if (kind === 'sync') {
      const dryRun = await client.post('/api/backup/restore/dry-run').send({
        archiveBase64: archive.buffer.toString('base64')
      });
      expect(dryRun.status).toBe(409);
      expect(dryRun.body.code).toBe('RESTORE_WEIGHT_INVALID');

      const apply = await client.post('/api/backup/restore/apply').send({
        archiveBase64: archive.buffer.toString('base64'),
        mode: 'overwrite'
      });
      expect(apply.status).toBe(409);
      expect(apply.body.code).toBe('RESTORE_WEIGHT_INVALID');
    } else {
      const upload = await client.post('/api/backup/restore/jobs').attach('archive', archive.buffer, 'backup.zip');
      expect(upload.status).toBe(201);
      const preview = await client.post(`/api/backup/restore/jobs/${upload.body.id}/preview`).send({});
      expect(preview.status).toBe(409);
      expect(preview.body.code).toBe('RESTORE_WEIGHT_INVALID');

      router.restoreJobs.get(upload.body.id).status = 'previewed';
      router.restoreJobs.get(upload.body.id).previewedAt = Date.now();
      const apply = await client.post(`/api/backup/restore/jobs/${upload.body.id}/apply`).send({
        sha256: upload.body.sha256,
        mode: 'overwrite'
      });
      expect(apply.status).toBe(409);
      expect(apply.body.code).toBe('RESTORE_WEIGHT_INVALID');
    }

    // Zero files written
    expect(fs.readFileSync(configPath, 'utf8')).toBe('must-not-change');
    expect(fs.existsSync(carePath(names[1]))).toBe(false);

    // Preflight also rejects
    const engine = createRestoreApplyEngine(f.backupDeps({ crypto }));
    await expect(engine.preflightRestoreFiles({
      buffer: archive.buffer,
      notesDir,
      writes: (await readBackupManifest(archive.buffer)).files
    })).rejects.toMatchObject({ code: 'RESTORE_WEIGHT_INVALID' });
  }, 15000);

  test.each(['sync', 'job'])('%s restore rejects invalid preference target with ledger and writes no files', async kind => {
    const s = fixture();
    const configPath = path.join(notesDir, 'primary/config.json');
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, 'must-not-change');

    const source = await s.archive();
    const invalidPref = {
      version: 1,
      residents: { resident: { unit: 'g', target: { lower: '50', upper: '40', unit: 'g' } } }
    };
    const files = [
      { path: 'notes/primary/config.json', buffer: Buffer.from('unauthorized-overwrite') },
      { path: `notes/primary/care/${names[0]}`, buffer: source.bytes[0] },
      { path: `notes/primary/care/${names[1]}`, buffer: Buffer.from(JSON.stringify(invalidPref)) }
    ];
    const archive = await f.archiveFor({ files, terrariums: f.loadRegistry().terrariums });

    const { client, router } = f.mountedBackup({ crypto, lifecycleRestoreHooks: s.lifecycleRestoreHooks });
    if (kind === 'sync') {
      const dryRun = await client.post('/api/backup/restore/dry-run').send({
        archiveBase64: archive.buffer.toString('base64')
      });
      expect(dryRun.status).toBe(409);
      expect(dryRun.body.code).toBe('RESTORE_WEIGHT_INVALID');

      const apply = await client.post('/api/backup/restore/apply').send({
        archiveBase64: archive.buffer.toString('base64'),
        mode: 'overwrite'
      });
      expect(apply.status).toBe(409);
      expect(apply.body.code).toBe('RESTORE_WEIGHT_INVALID');
    } else {
      const upload = await client.post('/api/backup/restore/jobs').attach('archive', archive.buffer, 'backup.zip');
      expect(upload.status).toBe(201);
      const preview = await client.post(`/api/backup/restore/jobs/${upload.body.id}/preview`).send({});
      expect(preview.status).toBe(409);
      expect(preview.body.code).toBe('RESTORE_WEIGHT_INVALID');

      router.restoreJobs.get(upload.body.id).status = 'previewed';
      router.restoreJobs.get(upload.body.id).previewedAt = Date.now();
      const apply = await client.post(`/api/backup/restore/jobs/${upload.body.id}/apply`).send({
        sha256: upload.body.sha256,
        mode: 'overwrite'
      });
      expect(apply.status).toBe(409);
      expect(apply.body.code).toBe('RESTORE_WEIGHT_INVALID');
    }

    expect(fs.readFileSync(configPath, 'utf8')).toBe('must-not-change');
  }, 15000);

  test.each(['sync', 'job'])('%s restore rejects invalid preference unit and writes no files', async kind => {
    const s = fixture();
    const configPath = path.join(notesDir, 'primary/config.json');
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, 'must-not-change');

    const invalidPref = {
      version: 1,
      residents: { resident: { unit: 'stone' } }
    };
    const archive = await f.archiveFor({
      terrariums: f.loadRegistry().terrariums,
      files: [
        { path: 'notes/primary/config.json', buffer: Buffer.from('unauthorized-overwrite') },
        { path: 'notes/primary/care/resident-weight-preferences.json', buffer: Buffer.from(JSON.stringify(invalidPref)) }
      ]
    });

    const { client, router } = f.mountedBackup({ crypto, lifecycleRestoreHooks: s.lifecycleRestoreHooks });
    if (kind === 'sync') {
      const dryRun = await client.post('/api/backup/restore/dry-run').send({
        archiveBase64: archive.buffer.toString('base64')
      });
      expect(dryRun.status).toBe(409);
      expect(dryRun.body.code).toBe('RESTORE_WEIGHT_INVALID');

      const apply = await client.post('/api/backup/restore/apply').send({
        archiveBase64: archive.buffer.toString('base64'),
        mode: 'overwrite'
      });
      expect(apply.status).toBe(409);
      expect(apply.body.code).toBe('RESTORE_WEIGHT_INVALID');
    } else {
      const upload = await client.post('/api/backup/restore/jobs').attach('archive', archive.buffer, 'backup.zip');
      const preview = await client.post(`/api/backup/restore/jobs/${upload.body.id}/preview`).send({});
      expect(preview.status).toBe(409);
      expect(preview.body.code).toBe('RESTORE_WEIGHT_INVALID');

      router.restoreJobs.get(upload.body.id).status = 'previewed';
      router.restoreJobs.get(upload.body.id).previewedAt = Date.now();
      const apply = await client.post(`/api/backup/restore/jobs/${upload.body.id}/apply`).send({
        sha256: upload.body.sha256,
        mode: 'overwrite'
      });
      expect(apply.status).toBe(409);
      expect(apply.body.code).toBe('RESTORE_WEIGHT_INVALID');
    }
    expect(fs.readFileSync(configPath, 'utf8')).toBe('must-not-change');
  }, 15000);

  test.each(['sync', 'job'])('%s restore restores valid preference target for active and archived residents', async kind => {
    const s = fixture();
    // Add archived resident to baseline
    const authorityWithArchived = {
      ...s.authority,
      residents: [
        { id: 'resident', name: 'Resident', species: 'Example', active: true },
        { id: 'archived', name: 'Archived resident', species: 'Example', active: false }
      ]
    };
    authorityWithArchived.context_epoch = contextEpoch(authorityWithArchived);
    fs.writeFileSync(s.p.baselineJsonFile, JSON.stringify(authorityWithArchived));

    const validPref = {
      version: 1,
      residents: {
        resident: { unit: 'g', target: { lower: '40', upper: '48.5', unit: 'g' } },
        archived: { unit: 'lb', target: { lower: '1', upper: '2', unit: 'lb' } }
      }
    };
    const archive = await f.archiveFor({
      terrariums: f.loadRegistry().terrariums,
      files: [
        { path: 'notes/primary/care/resident-weight-preferences.json', buffer: Buffer.from(JSON.stringify(validPref)) }
      ]
    });

    const { client } = f.mountedBackup({ crypto, lifecycleRestoreHooks: s.lifecycleRestoreHooks });
    if (kind === 'sync') {
      const preview = await syncPreview(client, archive);
      const apply = await client.post('/api/backup/restore/apply').send(preview);
      expect(apply.status).toBe(200);
    } else {
      const j = await job(client, archive);
      const apply = await client.post(`/api/backup/restore/jobs/${j.id}/apply`).send({
        sha256: j.sha256,
        mode: 'overwrite'
      });
      expect(apply.status).toBe(200);
    }

    const restoredPref = JSON.parse(fs.readFileSync(carePath(names[1]), 'utf8'));
    expect(restoredPref).toEqual(validPref);
  }, 15000);

  test.each(['sync', 'job'])('%s preference-only restore succeeds beside retained legacy-v1 ledger and leaves ledger and baseline untouched', async kind => {
    const s = fixture();
    const baselineBytes = fs.readFileSync(s.p.baselineJsonFile);
    const { record } = await s.service.record(s.input);
    const legacyLedgerBytes = Buffer.from(JSON.stringify({
      ...record,
      version: 1,
      measured_time: '2026-06-01T00:00:00Z',
      timezone: 'UTC',
      measured_at: '2026-06-01T00:00:00.000Z'
    }));
    fs.writeFileSync(carePath(names[0]), legacyLedgerBytes);

    const validPref = {
      version: 1,
      residents: { resident: { unit: 'oz', target: { lower: '10', upper: '20', unit: 'oz' } } }
    };
    const archive = await f.archiveFor({
      terrariums: f.loadRegistry().terrariums,
      files: [
        { path: 'notes/primary/care/resident-weight-preferences.json', buffer: Buffer.from(JSON.stringify(validPref)) }
      ]
    });

    const { client } = f.mountedBackup({ crypto, lifecycleRestoreHooks: s.lifecycleRestoreHooks });
    if (kind === 'sync') {
      const preview = await syncPreview(client, archive);
      const apply = await client.post('/api/backup/restore/apply').send(preview);
      expect(apply.status).toBe(200);
    } else {
      const j = await job(client, archive);
      const apply = await client.post(`/api/backup/restore/jobs/${j.id}/apply`).send({
        sha256: j.sha256,
        mode: 'overwrite'
      });
      expect(apply.status).toBe(200);
    }

    expect(fs.readFileSync(carePath(names[0]))).toEqual(legacyLedgerBytes);
    expect(fs.readFileSync(s.p.baselineJsonFile)).toEqual(baselineBytes);
    expect(JSON.parse(fs.readFileSync(carePath(names[1]), 'utf8'))).toEqual(validPref);
  }, 15000);

  test.each(['sync', 'job'])('%s preference-only restore succeeds beside retained corrupt ledger and leaves ledger and baseline untouched', async kind => {
    const s = fixture();
    const baselineBytes = fs.readFileSync(s.p.baselineJsonFile);
    const corruptLedgerBytes = Buffer.from('not valid json\xff\x00corrupt\n');
    fs.mkdirSync(path.dirname(carePath(names[0])), { recursive: true });
    fs.writeFileSync(carePath(names[0]), corruptLedgerBytes);

    const validPref = {
      version: 1,
      residents: { resident: { unit: 'lb', target: { lower: '1', upper: '2', unit: 'lb' } } }
    };
    const archive = await f.archiveFor({
      terrariums: f.loadRegistry().terrariums,
      files: [
        { path: 'notes/primary/care/resident-weight-preferences.json', buffer: Buffer.from(JSON.stringify(validPref)) }
      ]
    });

    const { client } = f.mountedBackup({ crypto, lifecycleRestoreHooks: s.lifecycleRestoreHooks });
    if (kind === 'sync') {
      const preview = await syncPreview(client, archive);
      const apply = await client.post('/api/backup/restore/apply').send(preview);
      expect(apply.status).toBe(200);
    } else {
      const j = await job(client, archive);
      const apply = await client.post(`/api/backup/restore/jobs/${j.id}/apply`).send({
        sha256: j.sha256,
        mode: 'overwrite'
      });
      expect(apply.status).toBe(200);
    }

    expect(fs.readFileSync(carePath(names[0]))).toEqual(corruptLedgerBytes);
    expect(fs.readFileSync(s.p.baselineJsonFile)).toEqual(baselineBytes);
    expect(JSON.parse(fs.readFileSync(carePath(names[1]), 'utf8'))).toEqual(validPref);
  }, 15000);

  test.each(['sync', 'job'])('%s post-preview target mutation produces care-preimage conflict (409 RESTORE_CONFLICT)', async kind => {
    const s = fixture(), archive = await s.archive();
    const { client } = f.mountedBackup({ crypto, lifecycleRestoreHooks: s.lifecycleRestoreHooks });
    const preview = kind === 'sync' ? await syncPreview(client, archive) : await job(client, archive);
    const configPath = path.join(notesDir, 'primary/config.json');
    fs.writeFileSync(configPath, 'must-not-change');

    // Target PUT between restore preview and apply
    await s.service.target({
      ...s.input,
      body: { target: { lower: '10', upper: '20', unit: 'lb' }, context_epoch: s.authority.context_epoch }
    });

    const result = kind === 'sync' ? await client.post('/api/backup/restore/apply').send(preview)
      : await client.post(`/api/backup/restore/jobs/${preview.id}/apply`).send({ sha256: preview.sha256, mode: 'overwrite' });
    expect(result.status).toBe(409);
    expect(result.body.code).toBe('RESTORE_CONFLICT');
    expect(fs.readFileSync(configPath, 'utf8')).toBe('must-not-change');
  }, 15000);
});
