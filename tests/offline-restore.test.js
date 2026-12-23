'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');
const { createOccupancyAuthority } = require('../lib/occupancy-authority');
const { createResidentLifecycleService } = require('../lib/services/resident-lifecycle');
const { createBaselineService } = require('../lib/services/baseline');
const { buildRestorePreview } = require('../lib/restore-preview');
const { makeRegistryPlan } = require('../lib/restore-job/registry-plan');
const { registryPlanSha256, registryRepairIntentSha256, registryRepairSetSha256 } = require('../lib/restore-job/registry-publication-proof');
const { createRegistryRestoreRecovery, registryRestoreReceiptSha256 } = require('../lib/restore-job/registry-recovery');
const { createRegistryGroup } = require('../lib/server-wiring/registry-baseline-group');
const { independentChange } = require('./helpers/camera-restore-faults');
const { careSnapshots } = require('../lib/resident-care-backup');
const { bindTargetReview } = require('../lib/restore-job/target-review');
const { offlineCase, hash, pin, read, write, snapshot, rescueSystem,
  modifyJob, modifyIntent, replace, replaceDirectory, interrupt } = require('./helpers/offline-restore');
const { REGENERATION_NOTICE } = require('../lib/occupancy-persistence');
const { testDir, notesDir, archiveFor, resetFixtures, cleanTestDir } = createRoutesBackupFixtures('offline-restore');

afterEach(() => { jest.restoreAllMocks(); cleanTestDir(); });
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const animal = id => ({ id, name: 'Synthetic', role: 'animal', has_camera: false, has_sensors: false });
const authority = () => createOccupancyAuthority({ baseline: { residents: [], primary_resident_id: null },
  installationTimezone: 'Etc/UTC' });
const baseline = id => path.join(notesDir, id, 'enclosure_baseline.json');
const registry = path.join(notesDir, 'terrariums.json');
const camera = path.join(notesDir, 'auth/camera-credentials/fern.json');
const review = registry + '.camera-review';
const bindings = review + '.bindings';

async function fixture({ direct = false, mixed = false, preimage = false, retain = false, markdown = false, ledger = false,
  occupied = false, update = false, vacant = false, mode = 'additive' } = {}) {
  resetFixtures();
  fs.chmodSync(notesDir, 0o700);
  const state = path.join(testDir, 'evergreen-installation-state');
  const stage = path.join(testDir, 'backup-restore-staging');
  for (const dir of [state, stage, path.dirname(camera)]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  write(path.join(state, 'app-data-format.json'), { schema_version: 1, app_data_format_version: 2,
    initialized_from: 'fresh_source_install', initialized_at: '2025-01-01T00:00:00.000Z' });
  const ids = direct && !mixed ? ['fern'] : ['aloe', 'fern'];
  const before = read(registry);
  const alias = occupied ? { name: 'Resident', species: 'Synthetic' } : null;
  const incoming = ids.map(id => ({ ...animal(id), ...(alias ? { resident: alias.name, species: alias.species } : {}) }));
  const target = { ...before, terrariums: [...before.terrariums, ...incoming] };
  if (update) before.terrariums.push({ ...animal('aloe'), name: 'Previous' });
  const canonical = occupied ? createOccupancyAuthority({ installationTimezone: 'Etc/UTC', baseline: {
    residents: [{ id: 'synthetic', ...alias }], primary_resident_id: 'synthetic',
    periods: [{ resident_id: 'synthetic', primary: true, start_at: '2025-01-01T00:00:00.000Z', end_at: null }]
  } }) : authority();
  const bytes = Buffer.from(JSON.stringify(canonical, null, 2));
  const serverNotes = '/data/notes';
  const names = ids.map(id => `notes/${id}/enclosure_baseline.json`);
  const lifecycle = createResidentLifecycleService({ fs });
  const log = 'notes/fern/2025-01-01-observations.jsonl';
  const logBytes = Buffer.from('{"value":1}\n\nmalformed\n');
  const files = names.map(key => ({ path: key, buffer: bytes }));
  if (markdown) files.push({ path: 'notes/fern/enclosure_baseline.txt', buffer: Buffer.from('old projection') });
  if (ledger) files.push({ path: log, buffer: logBytes });
  const preimages = Object.fromEntries(files.map(file => [file.path, null]));
  const archive = await archiveFor({ terrariums: incoming, files });
  const preview = await buildRestorePreview({ buffer: archive.buffer, notesDir, existingRegistry: before });
  for (const id of ids) {
    fs.mkdirSync(path.dirname(baseline(id)), { mode: 0o700 });
    const baselineFile = path.join(serverNotes, id, 'enclosure_baseline.txt');
    const markdownBytes = markdown ? Buffer.from(createBaselineService({}).generateBaselineMarkdown(canonical, animal(id))) : null;
    if (retain && id === 'aloe') {
      write(baseline(id), authority());
      preimages[`notes/${id}/enclosure_baseline.json`] = hash(baseline(id));
    }
    lifecycle.prepareRestoreRepairLocked({ terrariumId: id, baselineJsonFile: baseline(id), baselineFile },
      { targetBytes: bytes, markdownBytes, aliasIntent: alias, expectedRegistry: before, targetRegistry: target });
    if (markdown) fs.writeFileSync(path.join(notesDir, id, 'enclosure_baseline.txt'), markdownBytes, { mode: 0o600 });
    if (id === 'fern' || !preimage) {
      fs.writeFileSync(baseline(id), bytes, { mode: 0o600 });
      if (!markdown) fs.writeFileSync(path.join(notesDir, id, 'enclosure_baseline.txt.regeneration-required'), REGENERATION_NOTICE, { mode: 0o600 });
    }
  }
  write(registry, { ...target, terrariums: target.terrariums.filter(row => update || row.id !== 'aloe') });
  if (ledger) fs.writeFileSync(path.join(testDir, log), logBytes);
  write(review, vacant ? ['camera-off'] : ['fern', 'camera-off']);
  if (!vacant) write(camera, { host: 'fixture.invalid', password: 'unprinted-test-password' });
  let job;
  if (!direct) {
    job = {
      id: randomUUID(), status: 'interrupted', mode, sha256: digest(archive.buffer), size: archive.buffer.length,
      createdAt: 1, previewedAt: 2, appliedAt: null, result: null, protectedArchiveDetected: false,
      error: { code: 'REGISTRY_CAS_MISMATCH', message: 'synthetic' },
      filesWritten: names.filter(name => !preimage || name.startsWith('notes/fern/')),
      observationBaselines: {}, careFileSnapshots: careSnapshots(preview.files), rewriteDigest: digest('[]'),
      migrationInstant: '2025-01-01T00:00:00.000Z', installationTimezone: 'Etc/UTC',
      targetSnapshots: Object.fromEntries(names.map(name => [name, null])),
      baselineJsonSnapshots: Object.fromEntries(names.map(name => [name, { exists: false, sha256: null }])),
      zoneSnapshots: Object.fromEntries(ids.map(id => [id, null])),
      registryPlan: makeRegistryPlan(before, target, ids, data => data.terrariums),
      registryChange: { registry: before, created: update ? ['fern'] : ids, updated: update ? ['aloe'] : [] },
      restoredEpochs: Object.fromEntries(ids.map(id => [id, canonical.context_epoch]))
    };
    if (update) job.zoneSnapshots.aloe = digest(JSON.stringify(before.terrariums.at(-1)));
    if (ledger) {
      job.targetSnapshots[log] = null;
      job.observationBaselines[log] = { exists: false, sha256: null };
      job.filesWritten.push(log);
    }
    bindTargetReview(job, false);
    const file = path.join(stage, `restore-job-${job.id}`);
    write(file + '.json', job);
    fs.writeFileSync(file + '.upload', archive.buffer, { mode: 0o600 });
    write(path.join(stage, 'restore.lock'), { jobId: job.id, token: 'c'.repeat(48), pid: 42, startedAt: 3 });
  }
  return offlineCase({ mount: testDir, notes: notesDir, state, stage, ids, job, archive, preimages,
    mode: retain ? 'overwrite' : mode });
}

async function refused(f, args) {
  const before = snapshot(testDir);
  const result = await f.run(args);
  expect(result).toMatchObject({ status: 1, stdout: '' });
  expect(result.stderr).not.toMatch(/fern|aloe|password|fixture\.invalid|\/data\/|secret|10\.0\.0\.1/);
  expect(snapshot(testDir)).toEqual(before);
}

test.each([{ direct: true, markdown: true }, { direct: true, mixed: true }, { direct: true, mixed: true, preimage: true },
  { direct: true, mixed: true, preimage: true, retain: true },
  { mode: 'overwrite' }, { preimage: true }, { occupied: true }, { update: true, mode: 'overwrite' }, { ledger: true }])(
  'inspection is read-only, deterministic and private: %j', async options => {
    const f = await fixture(options);
    const before = snapshot(testDir);
    const plan = await f.preview();
    expect(await f.preview()).toEqual(plan);
    expect(plan.state).toBe('preview');
    expect(JSON.stringify(plan)).not.toMatch(/fern|aloe|Synthetic|fixture\.invalid|password|\/data\/|\.json/);
    expect(snapshot(testDir)).toEqual(before);
    const args = f.approve(plan);
    expect(await f.run(args)).toMatchObject({ status: 0, result: { state: 'retired' } });
    const terminal = snapshot(testDir);
    expect(await f.preview()).toEqual({ ...plan, state: 'verify-retirement' });
    expect(await f.run(args)).toMatchObject({ status: 0, result: { state: 'retired' } });
    expect(snapshot(testDir)).toEqual(terminal);
  });

test('the production entry point has no override for ordinary userspace', async () => {
  const { main } = require('../tools/offline-restore/cli');
  const error = jest.spyOn(process.stderr, 'write').mockReturnValue(true);
  try {
    expect(await main([])).toBe(1);
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/exclusive Linux rescue/));
  } finally { error.mockRestore(); }
});

test('native service paths must identify the same original locations', async () => {
  const f = await fixture();
  for (const binding of Object.values(f.config.bindings)) binding.kind = 'native';
  f.install();
  await refused(f);
  for (const binding of Object.values(f.config.bindings)) binding.destination = binding.source;
  f.install();
  await refused(f);
  for (const binding of Object.values(f.deployment.bindings)) {
    binding.kind = 'native';
    binding.destination = binding.source;
  }
  f.config.deployment = f.put('deployment.json', f.deployment);
  f.install();
  expect((await f.run(f.approve(await f.preview()))).status).toBe(0);
});

test('a pristine, unrelated uploaded pair survives; a competing job blocks the operation', async () => {
  const f = await fixture({ direct: true });
  const id = randomUUID();
  const file = path.join(f.stage, `restore-job-${id}`);
  const upload = file + '.upload';
  const archive = await archiveFor({ terrariums: [animal('unrelated')], files: [] });
  fs.writeFileSync(upload, archive.buffer, { mode: 0o600 });
  const job = { id, sha256: hash(upload), size: archive.buffer.length, createdAt: 1, status: 'uploaded',
    previewedAt: null, appliedAt: null, mode: null, error: null, result: null, filesWritten: [] };
  write(file + '.json', { ...job, status: 'interrupted' });
  await refused(f);
  write(file + '.json', job);
  const before = snapshot(f.stage);
  expect((await f.run(f.approve(await f.preview()))).status).toBe(0);
  expect(snapshot(f.stage)).toEqual(before);
});

test.each([
  ['apply as value', ['--apply=false']], ['partial', ['--apply']], ['unknown', ['--password=secret']],
  ['attached', ['--apply', '--operation', '-psecret', '--plan', '0'.repeat(64)]],
  ['repeated', ['--apply', '--apply', '--operation', '0'.repeat(64), '--plan', '1'.repeat(64)]]
])('rejects ambiguous options without echo: %s', async (_, args) => refused(await fixture(), args));

test.each([
  ['non-rescue boot', f => fs.writeFileSync(path.join(f.proc, 'cmdline'), 'quiet')],
  ['oversize process command', f => fs.truncateSync(path.join(f.proc, 'cmdline'), 65537)],
  ['separate PID namespace', f => { f.system.fs.readlinkSync = () => 'pid:[42]'; }],
  ['supplementary group', f => { f.system.process.getgroups = () => [0]; }],
  ['hidden processes', f => fs.writeFileSync(f.mountinfo, fs.readFileSync(f.mountinfo, 'utf8').replace('proc rw', 'proc rw,hidepid=2'))],
  ['writer', f => {
    fs.mkdirSync(path.join(f.proc, '924221'));
    fs.writeFileSync(path.join(f.proc, '924221/stat'), '924221 (gaia writer) S 1 1 1 0 0 4194304 0');
  }],
  ['other mount', f => fs.appendFileSync(f.mountinfo, `13 1 8:77 / ${f.stage} rw - ext4 /dev/other rw\n`)],
  ['alias mount', f => fs.appendFileSync(f.mountinfo, fs.readFileSync(f.mountinfo, 'utf8').split('\n')[1].replace(testDir, '/another'))],
  ['external layer', f => fs.writeFileSync(f.mountinfo, fs.readFileSync(f.mountinfo, 'utf8').replace('ext4', 'overlay'))],
  ['original container layer', f => { f.config.bindings.stage.kind = 'writable-layer'; f.install(); }],
  ['world-readable case', f => fs.chmodSync(path.join(f.control, 'installation.json'), 0o444)],
  ['root identity', f => { f.config.bindings.stage.inode = '42'; f.install(); }],
  ['mount mapping', f => { f.config.bindings.state.source = '/srv/not-gaia'; f.install(); }],
  ['nested bind', f => { f.config.bindings.stage.destination = '/data/notes/nested'; f.install(); }],
  ['marker', f => write(path.join(f.state, 'app-data-format.json'), {})],
  ['unknown migration evidence', f => write(path.join(f.state, 'pending.json'), {})],
  ['evidence permissions', f => fs.chmodSync(f.evidence, 0o755)],
  ['different evidence root', f => replaceDirectory(f.evidence)],
  ['another operation', f => fs.mkdirSync(f.evidence + '-other', { mode: 0o700 })],
  ['private permissions', () => fs.chmodSync(camera, 0o640)],
  ['camera directory', () => fs.chmodSync(path.dirname(camera), 0o755)],
  ['writable notes', f => fs.chmodSync(f.notes, 0o770)],
  ['staging recreated', f => replaceDirectory(f.stage)],
  ['symlink ancestor', f => {
    fs.renameSync(f.stage, f.stage + '-elsewhere');
    fs.symlinkSync(f.stage + '-elsewhere', f.stage);
  }],
  ['stage owner lock changed', f => replace(f.lock)],
  ['upload changed', f => fs.appendFileSync(f.upload, 'extra')],
  ['hard link', f => fs.linkSync(f.repair('fern'), path.join(testDir, 'alias'))],
  ['unrelated drift', () => fs.writeFileSync(path.join(notesDir, 'primary/config.json'), '{}')],
  ['registry identity', () => replace(registry)],
  ['registered baseline changed', () => replace(baseline('fern'))],
  ['absent baseline changed', () => replace(baseline('aloe'))],
  ['new camera', () => replace(camera)],
  ['new lock', f => write(f.lock, { ...read(f.lock), token: 'a'.repeat(48) })],
  ['changed plan', f => { f.config.runtimeDevice = '999'; f.install(); }],
  ['unknown artifact', f => write(path.join(f.evidence, 'private'), {})]
])('pre-apply revalidation refuses %s without mutation', async (_, mutate) => {
  const f = await fixture();
  const args = f.approve(await f.preview());
  mutate(f);
  await refused(f, args);
});

test('each Owner decision must independently bind all rows including absent siblings', async () => {
  const f = await fixture();
  const plan = await f.preview();
  await refused(f, ['--apply', '--operation', plan.operation, '--plan', plan.plan]);
  await refused(f, f.approve(plan, owner => owner.validated.shift()));
  await refused(f, f.approve(plan, owner => { owner.validated[1].files = 'b'.repeat(64); }));
  const args = f.approve(plan);
  await refused(f, [...args.slice(0, -1), '0'.repeat(64)]);
  args[2] = '1'.repeat(64);
  await refused(f, args);
});

test.each([
  ['active', job => { job.status = 'applying'; }],
  ['unrecognized recovery error', job => { job.error.code = 'RESTORE_REGISTRY_PROOF_REQUIRED'; }],
  ['terminal success', job => { job.result = { success: true }; }],
  ['abort', job => { job.status = 'aborting'; }],
  ['completion checkpoint', job => { job.registryPlan.publication.completed = true; }],
  ['registry acknowledgment', job => { job.registryPublication = { completed: true }; }],
  ['typed', job => { job.registryRestoreAuth = {}; }],
  ['unknown protected state', job => { job.protectedPlan = {}; }],
  ['selective', job => { job.selectivePlan = {}; }],
  ['DLA', job => { job.dlaCheckpoint = {}; }],
  ['continuity', job => { job.continuityPlan = {}; }],
  ['job identity', job => { job.id = randomUUID(); }],
  ['missing roster', job => { job.registryChange.created.shift(); }],
  ['dropped repair', job => { delete job.restoredEpochs.aloe; }],
  ['changed epoch', job => { job.restoredEpochs.fern = '0'.repeat(64); }],
  ['default mismatch', job => { job.registryPlan.topLevel.target.default_terrarium.value = 'fern'; }],
  ['missing review', job => { delete job.reviewId; }],
  ['contradictory original review', job => { job.originalReviewId = '0'.repeat(64); }],
  ['missing mode', job => { delete job.mode; }],
  ['job created after lock', job => { job.createdAt = job.previewedAt = 4; }],
  ['missing checkpoints', job => { delete job.filesWritten; }],
  ['absent sibling checkpoint omitted despite landed bytes', job => { job.filesWritten.shift(); }],
  ['missing file checkpoint', job => { job.filesWritten.pop(); }],
  ['duplicate checkpoint', job => { job.filesWritten.push(job.filesWritten[0]); }],
  ['checkpoint outside archive', job => { job.filesWritten.push('notes/primary/other'); }],
  ['baseline preimage', job => { job.baselineJsonSnapshots = {}; bindTargetReview(job, false); }],
  ['invented row', job => { job.registryPlan.expected.aloe = animal('aloe'); }],
  ['changed target', job => { job.registryPlan.target.fern.name = 'different'; }]
])('job is ineligible: %s', async (_, mutate) => {
  const f = await fixture();
  modifyJob(f, mutate);
  await refused(f);
});

test.each([
  ['wrong repair ID', r => { r.terrarium_id = 'aloe'; }],
  ['typed repair', r => { r.version = 3; }],
  ['completion', r => { r.publication_completed = true; }],
  ['bad bytes', r => { r.target_authority.bytes = 'xxxx'; }],
  ['epoch', r => { r.target_authority.epoch = '0'.repeat(64); }],
  ['alias', r => { r.alias_intent = { name: 'invented', species: 'wrong' }; }],
  ['unknown preimage', r => { r.expected_authority.exists = 0; }],
  ['extra obligation', r => { r.cleanup = false; }]
])('direct intent is ineligible: %s', async (_, mutate) => {
  const f = await fixture({ direct: true });
  modifyIntent(f, mutate);
  await refused(f);
});

test.each([
  ['missing lock', f => fs.unlinkSync(f.lock)],
  ['protected lock', f => {
    write(f.lock, { ...read(f.lock), operationToken: '1'.repeat(48) });
    f.config.origin.lock = hash(f.lock);
    f.install();
  }],
  ['invalid ordinary lock token', f => {
    write(f.lock, { ...read(f.lock), token: '123' });
    f.config.origin.lock = hash(f.lock);
    f.install();
  }],
  ['missing job', f => fs.unlinkSync(f.checkpoint)],
  ['missing archive', f => fs.unlinkSync(f.upload)],
  ['orphaned isolated restore marker', f => {
    const marker = path.join(f.state, 'app-data-format.json');
    const { renderFormat2RestoreMarker } = require('../lib/app-data-format-marker-core');
    const rendered = renderFormat2RestoreMarker({ restoreOperationId: randomUUID(),
      restoreInstant: '2026-01-01T00:00:00.000Z', pointBinding: 'e'.repeat(64) });
    fs.writeFileSync(marker, rendered.bytes);
    f.config.marker = rendered.sha256;
    f.install();
  }],
  ['different requested mode', f => { f.config.origin.mode = 'overwrite'; f.install(); }],
  ['different requested job', f => { f.config.origin.jobId = randomUUID(); f.install(); }],
  ['altered persisted review', f => modifyJob(f, job => { job.reviewId = '1'.repeat(64); })],
  ['empty replacement stage', f => replaceDirectory(f.stage)],
  ['missing sibling', f => fs.unlinkSync(f.repair('aloe'))],
  ['additional repair', f => write(path.join(path.dirname(f.repair('fern')), 'other.json'), {})],
  ['visible target missing baseline', () => fs.unlinkSync(baseline('fern'))],
  ['registry drift', () => write(registry, { ...read(registry), default_terrarium: 'fern' })],
  ['resumable absent-only job', () => write(registry, { ...read(registry), terrariums: read(registry).terrariums.slice(0, 2) })],
  ['legacy publication', () => write(registry + '.publication-journal', { version: 1 })],
  ['continuity publication', () => write(registry + '.publication-journal', {
    version: 1, cameraTransition: { change: { resume: '8'.repeat(64) } }
  })],
  ['unknown confirmation', () => write(registry + '.camera-restore', { version: 88 })],
  ['unreadable confirmation', () => {
    write(registry + '.camera-restore', {});
    fs.chmodSync(registry + '.camera-restore', 0);
  }],
  ['typed receipt', f => write(f.checkpoint.replace('.json', '.registry-receipt.json'), {})],
  ['camera disposal', () => write(registry + '.camera-disposals', [['fern', '1:2:3:4']])],
  ['no hold or proof', () => write(review, [])],
  ['failed binding write', () => { write(review, []); fs.writeFileSync(bindings, '{', { mode: 0o600 }); }],
  ['unreadable binding', () => { write(review, []); write(bindings, {}); fs.chmodSync(bindings, 0); }],
  ['stale clearance', () => { write(review, []); write(bindings, { registry: '1:2:3', entries: [['fern', '0'.repeat(64)]] }); }],
  ['duplicate hold keys', () => write(review, ['fern', 'fern'])],
  ['private symlink', f => fs.symlinkSync(f.lock, bindings)],
  ['unknown camera artifact', () => write(path.join(path.dirname(camera), 'leftover'), {})],
  ['active and inactive pair even under hold', () => write(path.join(path.dirname(camera), '.fern.json.disconnecting'), {})],
  ['camera below a directory alias', () => fs.mkdirSync(path.join(path.dirname(camera), 'alias'), { mode: 0o700 })],
  ['missing hold on absent credential', () => write(path.join(path.dirname(camera), 'aloe.json'), {})],
  ['oversized credential', () => fs.truncateSync(camera, 8193)],
  ['busy mutation', () => write(baseline('fern') + '.mutation-lock', {})],
  ['pending lifecycle', () => {
    const dir = baseline('fern') + '.lifecycle-journals';
    fs.mkdirSync(dir);
    write(path.join(dir, 'other.json'), {});
  }],
  ['duplicate keys', () => fs.writeFileSync(registry, '{"terrariums":[],"terra\\u0072iums":[]}')],
  ['invalid encoding', () => fs.writeFileSync(registry, Buffer.from([0xff]))],
  ['oversize lock', f => fs.truncateSync(f.lock, 4097)]
])('ambiguous or unsafe inventory: %s', async (_, mutate) => {
  const f = await fixture();
  mutate(f);
  await refused(f);
});

test('a direct case requires independent request provenance and a visible addition', async () => {
  const f = await fixture({ direct: true });
  delete f.config.origin.requestEvidence;
  f.install();
  await refused(f);
  f.config.origin.requestEvidence = 'c'.repeat(64);
  f.install();
  write(registry, { ...read(registry), terrariums: read(registry).terrariums.slice(0, 2) });
  await refused(f);
});

test.each([
  ['missing deployment', f => fs.unlinkSync(path.join(f.control, 'deployment.json'))],
  ['missing original', f => fs.unlinkSync(path.join(f.control, 'original.zip'))],
  ['altered original', f => f.put('original.zip', Buffer.from('another input'))],
  ['linked original', f => fs.linkSync(path.join(f.control, 'original.zip'), path.join(testDir, 'linked'))],
  ['empty original', f => f.put('original.zip', Buffer.alloc(0))],
  ['unverified mapping', f => {
    const dir = f.stage + '-clone';
    fs.cpSync(f.stage, dir, { recursive: true });
    f.config.bindings.stage.source += '-clone';
    Object.assign(f.config.bindings.stage, pin(dir));
    f.install();
  }],
  ['missing independent installation identity', f => {
    delete f.deployment.record;
    f.config.deployment = f.put('deployment.json', f.deployment);
    f.install();
  }]
])('incident measurements cannot replace provenance: %s', async (_, change) => {
  const f = await fixture();
  const args = f.approve(await f.preview());
  change(f);
  await refused(f);
  await refused(f, args);
});

test.each([
  ['another installation', request => { request.deployment = 'b'.repeat(64); }],
  ['different request archive', request => { request.archive = '0'.repeat(64); }],
  ['staged route', request => { request.route = '/api/backup/restore/jobs'; }],
  ['missing absent addition', request => { request.enclosures.shift(); }],
  ['wrong default', request => { request.default_terrarium = 'camera-off'; }],
  ['additive with prior file', request => { request.mode = 'additive'; }],
  ['unknown preimage', request => { request.preimages['notes/other/file'] = '0'.repeat(64); }],
  ['missing retained preimage', request => { request.preimages = {}; }]
])('independent direct evidence must agree: %s', async (_, alter) => {
  const f = await fixture({ direct: true, mixed: true, preimage: true, retain: true });
  const args = f.approve(await f.preview());
  alter(f.request);
  f.install();
  await refused(f);
  await refused(f, args);
});

test.each([{ format: 'unknown' }, { version: 2, archive_scope: 'selective' }])('direct recovery rejects %j', async extraManifest => {
  const f = await fixture({ direct: true });
  const files = [{ path: 'notes/fern/enclosure_baseline.json', buffer: fs.readFileSync(baseline('fern')) }];
  const other = await archiveFor({ terrariums: [animal('fern')], files, extraManifest });
  f.request.archive = f.config.origin.archive = f.put('original.zip', other.buffer);
  f.install();
  await refused(f);
});

test('a different original archive defeats a self-consistent staged job and upload', async () => {
  const f = await fixture();
  const other = await archiveFor({ terrariums: [animal('fern')], files: [] });
  f.config.origin.archive = f.put('original.zip', other.buffer);
  f.install();
  await refused(f);
});

test('direct admission compares absent additions to the original archive even if all incident controls omit one', async () => {
  const f = await fixture({ direct: true, mixed: true, preimage: true });
  f.request.enclosures.shift();
  delete f.request.preimages['notes/aloe/enclosure_baseline.json'];
  f.config.enclosures.shift();
  delete f.config.repairs.aloe;
  fs.renameSync(f.repair('aloe'), path.join(testDir, 'missing-intent'));
  f.install();
  await refused(f);
});

test.each([true, false])('consistent replacement of repair and landed bytes cannot replace archive authority: direct=%s', async direct => {
  const f = await fixture({ direct });
  const changed = Buffer.from(JSON.stringify({ ...read(baseline('fern')), bioactive: true }, null, 2));
  fs.writeFileSync(baseline('fern'), changed);
  modifyIntent(f, intent => {
    intent.target_authority.bytes = changed.toString('base64');
    intent.target_authority.hash = digest(changed);
  });
  await refused(f);
});

test('an archived direct non-baseline file must match the retained target', async () => {
  const f = await fixture({ direct: true, ledger: true });
  const args = f.approve(await f.preview());
  fs.appendFileSync(path.join(notesDir, 'fern/2025-01-01-observations.jsonl'), 'third state');
  await refused(f);
  await refused(f, args);
});

test('a missing direct record cannot be supplied by the empty stage or incident pins', async () => {
  const f = await fixture({ direct: true });
  const args = f.approve(await f.preview());
  fs.unlinkSync(path.join(f.control, 'direct.json'));
  await refused(f);
  await refused(f, args);
});

test('a valid camera review needs the original runtime device even when the rescue device matches', async () => {
  const f = await fixture({ direct: true });
  const identity = (file, credential = false) => {
    const s = fs.statSync(file, { bigint: true });
    return [s.dev, s.ino, ...(credential ? [s.size] : []), s.ctimeNs].join(':');
  };
  write(review, []);
  const stamp = digest(JSON.stringify([identity(camera, true), null, identity(f.repair('fern'))]));
  write(bindings, { registry: identity(registry), entries: [['fern', stamp]] });
  expect((await f.preview()).enclosures[0].camera).toBe('reviewed');
  f.deployment.runtimeDevice = f.config.runtimeDevice = null;
  f.request.deployment = f.config.deployment = f.put('deployment.json', f.deployment);
  f.install();
  await refused(f);
});

test('terminal verification still requires the original archive under independent custody', async () => {
  const f = await fixture();
  const args = f.approve(await f.preview());
  expect((await f.run(args)).status).toBe(0);
  f.put('original.zip', Buffer.from('different archive'));
  await refused(f);
  await refused(f, args);
});

test.each(['active', 'resumable preimage', 'resumable checkpoint'])('R9 protects %s on inspection and Apply', async type => {
  const f = await fixture({ vacant: true });
  const args = f.approve(await f.preview());
  if (type === 'active') modifyJob(f, job => { job.status = 'applying'; });
  else if (type === 'resumable preimage') write(registry, read(f.checkpoint).registryChange.registry);
  else {
    write(registry, read(f.checkpoint).registryPlan.targetRegistry);
    modifyJob(f, job => { job.registryPlan.publication.completed = true; job.registryPublication = { completed: true }; });
  }
  await refused(f);
  await refused(f, args);
});

async function protectedFixture(type) {
  const f = await fixture({ mode: 'overwrite', update: true, vacant: type === 'typed' || type === 'ordinary-v4' });
  const job = read(f.checkpoint);
  const storage = Object.create(fs);
  const group = createRegistryGroup({ fs: storage, path, notesDir, registryFile: registry });
  const recovery = createRegistryRestoreRecovery({ fsImpl: storage, stagingDir: f.stage, notesDir,
    readRegistryPublicationState: group.readRegistryPublicationState, readRegistrySnapshot: group.readRestoreRegistrySnapshot });
  group.setCameraRecovery(recovery);
  const { binding } = recovery.ordinaryCameraRestore();
  expect(binding.planSha256).toBe(registryPlanSha256(job.registryPlan));
  fs.writeFileSync(registry, JSON.stringify(job.registryPlan.targetRegistry, null, 2));
  const repairs = f.config.enclosures.map(id => ({
    terrariumId: id, intentSha256: registryRepairIntentSha256(read(f.repair(id)))
  }));
  const s = fs.statSync(registry, { bigint: true });
  const identity = [s.dev, s.ino, s.ctimeNs].join(':');
  const target = hash(registry);
  const receipt = digest(JSON.stringify([binding, target]));
  const proof = registry + '.camera-restore';
  const journal = registry + '.publication-journal';
  const seal = value => write(proof, { value, digest: digest(JSON.stringify(value)) });
  const args = f.approve(await f.preview());
  return { f, args, job, storage, group, binding, repairs, identity, target, receipt, proof, journal, seal };
}

async function typedProof({ job, binding, repairs, target, identity, journal, proof }) {
  const participant = { ...binding, repairSha256: registryRepairSetSha256(repairs),
    preimageSha256: digest(JSON.stringify(job.registryChange.registry, null, 2)), targetSha256: target };
  const typed = createRegistryGroup({ fs, path, notesDir, registryFile: registry });
  write(journal, { version: 2, registry: fs.readFileSync(registry).toString('base64'), restoreParticipant: participant });
  const sealReceipt = jest.fn();
  await typed.resumeRestoreRegistryPublication(participant, {
    verifyAuthority: () => true, assertBeforeCommit: () => {}, readCameraPlan: () => job.registryPlan,
    allowRegistryWrite: true, sealReceipt
  });
  expect(sealReceipt).toHaveBeenCalledWith(participant);
  expect(fs.existsSync(journal)).toBe(false);
  const value = { typed: registryRestoreReceiptSha256(participant), target, registry: identity, repairs: [] };
  expect(read(proof)).toEqual({ value, digest: digest(JSON.stringify(value)) });
}

async function ordinaryProof(type, { f, args, group, storage, job, seal, receipt, repairs, target, identity, journal, proof }) {
  if (type === 'legacy') return seal({ receipt, repairs, target });
  seal({ receipt, repairs: type === 'registry-bound' ? repairs : [], target, registry: identity });
  expect(group.confirmOrdinaryRegistryPublication(job)).toBe(true);
  if (type === 'registry-bound') return;
  independentChange({ registry: group, registryFile: registry, journal }, storage,
    type === 'occupied' ? 'interrupted occupied preimage' : 'interrupted receipt rename');
  const pending = read(journal);
  const { value, digest: checksum } = read(proof);
  expect(checksum).toBe(digest(JSON.stringify(value)));
  if (type === 'occupied') {
    expect(pending.version).toBe(3);
    expect(value).toEqual({ receipt, repairs: [], target, registry: identity,
      occupied: digest(JSON.stringify([pending.registry, pending.creation, pending.preimageSha256])) });
    expect(value.occupied).toBe(pending.sha256);
  } else {
    expect(pending.version).toBe(1);
    expect(pending.cameraTransition.change.resume).toBe(receipt);
    expect(pending.cameraTransition.digest).toBe(digest(JSON.stringify(pending.cameraTransition.change)));
  }
  await refused(f);
  await refused(f, args);
  // Isolate the surviving proof even when its counterpart is lost.
  fs.renameSync(type === 'occupied' ? journal : proof, path.join(testDir, 'other-proof'));
  // A real v3 interruption also leaves the new ID's mutation lock.
  if (type === 'occupied') fs.renameSync(path.join(notesDir, 'later'), path.join(testDir, 'v3-files'));
}

test('a real version 4 journal protects the visible target before its confirmation lands', async () => {
  const { f, storage, group, job, journal, proof, receipt, repairs } = await protectedFixture('ordinary-v4');
  write(registry, job.registryChange.registry);
  const visible = jest.fn();
  storage.renameSync = (from, to) => {
    if (to === proof) throw new Error('confirmation interrupted');
    fs.renameSync(from, to);
  };
  await expect(group.mutateBackupRegistryDurably(() => job.registryPlan.targetRegistry,
    { registryJob: job, onJournalVisible: visible })).rejects.toThrow();
  expect(visible).toHaveBeenCalledTimes(1);
  const pending = read(journal);
  expect(pending.version).toBe(4);
  const { change, digest: checksum } = pending.cameraTransition;
  expect(checksum).toBe(digest(JSON.stringify(change)));
  expect(change).toMatchObject({ isRestore: true, receipt, repairs, target: hash(registry) });
  expect(fs.existsSync(proof)).toBe(false);
  await refused(f);
  await refused(f, ['--apply', '--operation', f.config.operation, '--plan', '1'.repeat(64)]);
  // Isolate the journal as the blocker on this synthetic inventory.
  fs.renameSync(journal, path.join(testDir, 'preserved-v4'));
  expect((await f.preview()).state).toBe('preview');
});

test.each(['legacy', 'registry-bound', 'occupied', 'typed', 'continuity'])('R9 %s proof protects Resume alone', async type => {
  const context = await protectedFixture(type);
  const { f, args, proof, journal } = context;
  if (type === 'typed') await typedProof(context);
  else await ordinaryProof(type, context);
  await refused(f);
  await refused(f, args);
  const data = read(registry);
  data.terrariums[0].name = 'Independent edit';
  write(registry, data);
  await refused(f);
  await refused(f, args);
  fs.renameSync(type === 'continuity' ? journal : proof, path.join(testDir, 'isolated-proof'));
  expect((await f.preview()).state).toBe('preview');
});

test.each([1, 2, 3, 4, 5, 6, 7])('restart after atomic transition %i retains originals in order', async cut => {
  const f = await fixture({ preimage: true });
  const args = f.approve(await f.preview());
  const order = [f.repair('aloe'), f.repair('fern'), f.checkpoint, f.upload, f.lock];
  const before = order.map(file => [pin(file), hash(file)]);
  await interrupt(f, args, 'renameSync', cut, true);
  expect(order.map(file => fs.existsSync(file))).toEqual(order.map((_, i) => i + 1 >= cut));
  const wrong = [...args.slice(0, -1), '0'.repeat(64)];
  await refused(f, wrong);
  expect((await f.run(args)).status).toBe(0);
  const dir = path.join(f.evidence, fs.readdirSync(f.evidence)[0]);
  expect(path.basename(dir)).toMatch(/^retired-/);
  for (const [i, item] of before.entries()) {
    const original = path.join(dir, `original-${i}`);
    expect([pin(original), hash(original)]).toEqual(item);
    expect(hash(path.join(dir, `backup-${i}`))).toEqual(item[1]);
  }
});

test.each(Array.from({ length: 22 }, (_, i) => i + 1))(
  'directory or file sync failure %i permits only same-plan reconciliation', async cut => {
    const f = await fixture();
    const args = f.approve(await f.preview());
    await interrupt(f, args, 'fsyncSync', cut);
    expect((await f.run(args)).status).toBe(0);
    expect(fs.existsSync(f.lock)).toBe(false);
  });

test('after lock rename a new rescue session needs the exact controls and Owner decision', async () => {
  const f = await fixture({ preimage: true });
  const plan = await f.preview();
  const args = f.approve(plan);
  const saved = path.join(testDir, 'independent-copy');
  fs.cpSync(f.control, saved, { recursive: true });
  await interrupt(f, args, 'renameSync', 6, true);
  expect(fs.existsSync(f.lock)).toBe(false);
  const pending = snapshot(f.evidence);
  const control = path.join(testDir, 'next-boot/run/gaia-rescue');
  const boot = rescueSystem(testDir, control, f.proc, process.pid);
  expect(await f.run(args, boot)).toMatchObject({ status: 1, stdout: '' });
  fs.mkdirSync(control, { recursive: true, mode: 0o750 });
  for (const name of fs.readdirSync(saved)) {
    if (name !== 'owner.json') fs.copyFileSync(path.join(saved, name), path.join(control, name));
  }
  expect(await f.run(args, boot)).toMatchObject({ status: 1, stdout: '' });
  expect(snapshot(f.evidence)).toEqual(pending);
  fs.copyFileSync(path.join(saved, 'owner.json'), path.join(control, 'owner.json'));
  expect((await f.run([], boot)).result).toEqual({ ...plan, state: 'pending' });
  expect((await f.run(args, boot)).result).toEqual({ ...plan, state: 'retired' });
  const terminal = snapshot(f.evidence);
  expect((await f.run(args, boot)).result).toEqual({ ...plan, state: 'retired' });
  expect(snapshot(f.evidence)).toEqual(terminal);
});

test.each([
  ['missing original', (_, dir) => fs.unlinkSync(path.join(dir, 'original-0'))],
  ['replaced original', (_, dir) => replace(path.join(dir, 'original-0'))],
  ['missing snapshot', (_, dir) => fs.unlinkSync(path.join(dir, 'operation.json'))],
  ['replaced snapshot', (_, dir) => replace(path.join(dir, 'operation.json'))],
  ['missing copy', (_, dir) => fs.unlinkSync(path.join(dir, 'backup-0'))],
  ['changed copy', (_, dir) => fs.appendFileSync(path.join(dir, 'backup-1'), '\n')],
  ['replaced copy', (_, dir) => replace(path.join(dir, 'backup-2'))],
  ['source returned', (f, dir) => fs.copyFileSync(path.join(dir, 'backup-0'), f.repair('aloe'))],
  ['occupied next destination', (_, dir) => write(path.join(dir, 'original-1'), { unrelated: true })],
  ['occupied terminal destination', (f, dir) => {
    const collision = path.join(f.evidence, path.basename(dir).replace('pending-', 'retired-'));
    fs.mkdirSync(collision, { mode: 0o700 });
    write(path.join(collision, 'preserve'), { unrelated: true });
  }],
  ['successor lock', f => write(f.lock, { ...read(f.lock), jobId: randomUUID() })],
  ['byte-identical lock replacement', f => replace(f.lock)],
  ['changed registry', () => replace(registry)],
  ['missing deferred intent', f => fs.unlinkSync(f.repair('fern'))],
  ['camera changed', () => fs.appendFileSync(camera, ' ')],
  ['rewritten bindings', () => write(bindings, {})],
  ['evidence symlink', (f, dir) => fs.symlinkSync(f.stage, path.join(dir, 'other'))]
])('pending recovery rejects %s without releasing a lock', async (_, mutate) => {
  const f = await fixture();
  const args = f.approve(await f.preview());
  await interrupt(f, args, 'renameSync', 2, true);
  mutate(f, path.join(f.evidence, fs.readdirSync(f.evidence)[0]));
  await refused(f, args);
  expect(fs.existsSync(f.lock)).toBe(true);
});

test('direct repair remains recoverable after a failed evidence copy and a lost rename response', async () => {
  const f = await fixture({ direct: true });
  const args = f.approve(await f.preview());
  await interrupt(f, args, 'copyFileSync', 1, true);
  expect(fs.existsSync(f.repair('fern'))).toBe(true);
  await interrupt(f, args, 'renameSync', 2, true);
  expect(fs.existsSync(f.repair('fern'))).toBe(false);
  expect((await f.run(args)).status).toBe(0);
  write(f.lock, { jobId: randomUUID() });
  await refused(f, args);
});

const cases = [
  [{ direct: true }, 3],
  [{ direct: true, mixed: true, preimage: true }, 4],
  [{ mode: 'overwrite', update: true }, 7]
];
test.each(cases.flatMap(([options, count]) => Array.from({ length: count }, (_, i) => [options, i + 1])))(
  'same-case retry after a lost response for %j at transition %i', async (options, cut) => {
    const f = await fixture(options);
    const plan = await f.preview();
    const args = f.approve(plan);
    const original = [registry, baseline('fern'), review, camera].map(file => snapshot(file));
    await interrupt(f, args, 'renameSync', cut, true);
    const before = snapshot(testDir);
    expect(await f.preview()).toMatchObject({ plan: plan.plan, state: cut === plan.retireRepairs.length +
      plan.thenRetire.length + 2 ? 'verify-retirement' : 'pending' });
    expect(snapshot(testDir)).toEqual(before);
    f.approve(plan, owner => { owner.validated = []; });
    await refused(f, args);
    expect((await f.run(f.approve(plan))).status).toBe(0);
    expect([registry, baseline('fern'), review, camera].map(file => snapshot(file))).toEqual(original);
  });

test.each([{ direct: true }, { mode: 'overwrite' }, { preimage: true }])(
  'terminal evidence cannot authorize successor state: %j', async options => {
    const f = await fixture(options);
    const args = f.approve(await f.preview());
    expect((await f.run(args)).status).toBe(0);
    const dir = path.join(f.evidence, fs.readdirSync(f.evidence)[0]);
    replace(path.join(dir, 'original-0'));
    await refused(f);
    await refused(f, args);
  });

test('terminal replay leaves a later staged lock untouched', async () => {
  const f = await fixture();
  const args = f.approve(await f.preview());
  const prior = read(f.lock);
  expect((await f.run(args)).status).toBe(0);
  write(f.lock, { ...prior, jobId: randomUUID(), token: 'e'.repeat(48) });
  await refused(f);
  await refused(f, args);
});

test('same bytes at the wrong runtime Markdown destination do not establish custody', async () => {
  const f = await fixture({ direct: true, markdown: true });
  f.config.bindings.notes.destination = '/data/unrelated';
  f.deployment.bindings.notes.destination = f.config.bindings.notes.destination;
  f.config.deployment = f.put('deployment.json', f.deployment);
  f.request.deployment = f.config.deployment;
  f.install();
  await refused(f);
});

test('private auth contents are outside the review; camera identity needs no payload read', async () => {
  const f = await fixture();
  const other = path.join(notesDir, 'auth/other');
  write(other, {});
  write(registry + '.camera-disposals', []);
  const open = jest.spyOn(fs, 'openSync');
  try {
    expect((await f.run(f.approve(await f.preview()))).status).toBe(0);
    expect(open.mock.calls.some(([file]) => file === camera || file === other)).toBe(false);
  } finally { open.mockRestore(); }
});

test.each(['direct', 'staged'])('a late confirmation stops %s reconciliation', async kind => {
  const f = await fixture({ direct: kind === 'direct' });
  const args = f.approve(await f.preview());
  await interrupt(f, args, 'renameSync', 1, true);
  write(registry + '.camera-restore', { value: { registry: '1:2:3' } });
  await refused(f, args);
  expect(fs.existsSync(f.repair('fern'))).toBe(true);
});
