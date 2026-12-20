'use strict';

const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');
const { buildValidSelectiveArchiveSync, buildStoredZipSync } = require('./helpers/retention-valid-archive');
const { runArchiveHeavyValidation } = require('../lib/backup-retention-verify-worker');
const { readZipEntryBuffer, sha256Hex } = require('../lib/archive-helper');
const { canonicalWeightGrams } = require('../lib/resident-weight-values');
const crypto = require('node:crypto');
const { fs, path, notesDir, mountedBackup, archiveFor, loadRegistry, writeRegistry,
  resetFixtures, cleanTestDir } = createRoutesBackupFixtures('mirror-stone-restore');

beforeEach(resetFixtures);
afterAll(cleanTestDir);

const jobUrl = '/api/backup/restore/jobs';
const room = { id: 'studio', role: 'reference', name: 'Room Reference', has_camera: false, has_sensors: true };
const log = 'notes/primary/observations/2026-01-01-observations.jsonl';
const local = name => path.join(notesDir, name.slice('notes/'.length));
const limits = { maxEntries: 100, maxEntryBytes: 1024 * 1024, maxTotalBytes: 2 * 1024 * 1024 };
const save = (name, bytes) => {
  fs.mkdirSync(path.dirname(local(name)), { recursive: true });
  fs.writeFileSync(local(name), bytes);
};

function authorityRestore(beforeLockedWrite, { generateBaselineMarkdown, applyRestore } = {}) {
  return mountedBackup({
    evergreenCutover: { baseline_migration: true },
    generateBaselineMarkdown,
    mutateRegistryDurably: async mutate => {
      const next = await mutate(loadRegistry());
      writeRegistry(next);
      return next;
    },
    lifecycleRestoreHooks: { applyRestore, withRestoreLocks: async (options, run) => {
      beforeLockedWrite?.();
      return run({ baselineLocksHeld: new Set(options.terrariumIds) });
    } }
  });
}

async function mixedArchive({ missingAnimal = false, roomBaseline, roomText } = {}) {
  const base = buildValidSelectiveArchiveSync();
  const manifest = JSON.parse(await readZipEntryBuffer(base, 'backup-manifest.json'));
  manifest.selection.terrariums.push(room.id);
  manifest.terrariums.push(room);
  const registry = Buffer.from(JSON.stringify({ default_terrarium: 'primary', terrariums: manifest.terrariums }));
  if (missingAnimal) manifest.files = manifest.files.filter(file => !file.path.endsWith('/enclosure_baseline.json'));
  if (roomBaseline) manifest.files.push({ path: 'notes/studio/enclosure_baseline.json', category: 'core',
    terrarium_id: room.id, transform: 'verbatim' });
  if (roomText) manifest.files.push({ path: 'notes/studio/enclosure_baseline.txt', category: 'core',
    terrarium_id: room.id, transform: 'verbatim' });
  const entries = [];
  for (const file of manifest.files) {
    const content = file.path === 'notes/terrariums.json' ? registry : file.terrarium_id === room.id
      ? (file.path.endsWith('.txt') ? roomText : roomBaseline) : await readZipEntryBuffer(base, file.path);
    file.size = content.length;
    file.sha256 = sha256Hex(content);
    entries.push({ name: file.path, content });
  }
  return buildStoredZipSync([{ name: 'backup-manifest.json', content: JSON.stringify(manifest) }, ...entries]);
}

async function stage(client, bytes) {
  const upload = await client.post(jobUrl).attach('archive', bytes, 'synthetic.zip');
  expect(upload.status).toBe(201);
  const { id, sha256 } = upload.body;
  let reviewId;
  const preview = async () => {
    const response = await client.post(`${jobUrl}/${id}/preview`).send({});
    if (response.ok) reviewId = response.body.review_id;
    return response;
  };
  const apply = (mode = 'overwrite', review = reviewId) =>
    client.post(`${jobUrl}/${id}/apply`).send({ mode, sha256, review_id: review });
  return { id, preview, apply, review: await preview() };
}

test.each([false, true])('mixed fleet passes survivor proof and additive recovery (existing reference: %s)', async existing => {
  cleanTestDir();
  writeRegistry({ default_terrarium: null, terrariums: existing ? [room] : [] });
  const bytes = await mixedArchive();
  await expect(runArchiveHeavyValidation({ archiveSource: bytes, limits })).resolves.toMatchObject({ verified: true });
  const { client } = authorityRestore();
  const job = await stage(client, bytes);
  expect(job.review.status).toBe(200);
  expect(job.review.body.preview.terrariums).toContainEqual({ ...room, action: existing ? 'keep' : 'create' });
  const result = await job.apply('additive');
  expect(result.body).toMatchObject({ success: true, terrariums_created: existing ? ['primary'] : ['primary', room.id] });
  expect(loadRegistry().terrariums).toContainEqual(room);
  expect(fs.existsSync(local('notes/studio/enclosure_baseline.json'))).toBe(false);
  expect(fs.existsSync(local('notes/primary/enclosure_baseline.json'))).toBe(true);
  expect(fs.readFileSync(local(log))).toEqual(await readZipEntryBuffer(bytes, log));
});

test('a matching Room Reference baseline stays byte-identical and is never republished', async () => {
  cleanTestDir();
  writeRegistry({ default_terrarium: null, terrariums: [room] });
  const name = 'notes/studio/enclosure_baseline.json';
  const roomBaseline = Buffer.from('{ "bioactive": false }\n');
  save(name, roomBaseline);
  const inode = fs.statSync(local(name)).ino;
  const { client } = authorityRestore();
  const job = await stage(client, await mixedArchive({ roomBaseline }));
  expect(job.review.body.preview.files).toContainEqual(expect.objectContaining({ path: name, action: 'keep' }));
  const result = await job.apply('additive');
  expect(result.status).toBe(200);
  expect(result.body.files_written).not.toContain(name);
  expect(fs.statSync(local(name)).ino).toBe(inode);
  expect(fs.readFileSync(local(name))).toEqual(roomBaseline);
});

test.each(['missing', 'edited', 'appeared', 'edited under lock', 'appeared under lock'])(
  'kept Room Reference JSON with a %s companion or changed authority', async state => {
  cleanTestDir();
  writeRegistry({ default_terrarium: null, terrariums: [room] });
  const json = 'notes/studio/enclosure_baseline.json', text = 'notes/studio/enclosure_baseline.txt';
  const roomBaseline = Buffer.from('{ "bioactive": false }\n'), roomText = Buffer.from('Reference shelf\n');
  save(json, roomBaseline);
  const original = fs.statSync(local(json)).ino;
  const { client } = authorityRestore(() => {
    if (state === 'edited under lock') save(json, '{"changed":true}');
    if (state === 'appeared under lock') save(text, 'newer local notes');
  });
  const job = await stage(client, await mixedArchive({ roomBaseline, roomText }));
  expect(job.review.body.preview.files).toEqual(expect.arrayContaining([
    expect.objectContaining({ path: json, action: 'keep' }), expect.objectContaining({ path: text, action: 'write' })
  ]));
  if (state === 'edited') save(json, '{"changed":true}');
  if (state === 'appeared') save(text, 'newer local notes');
  const result = await job.apply('additive');
  expect(result.status).toBe(state === 'missing' ? 200 : 409);
  expect(fs.statSync(local(json)).ino).toBe(original);
  expect(fs.readFileSync(local(json))).toEqual(state.startsWith('edited') ? Buffer.from('{"changed":true}') : roomBaseline);
  if (state === 'missing') {
    expect(result.body.files_written).toContain(text);
    expect(result.body.files_written).not.toContain(json);
    expect(fs.readFileSync(local(text))).toEqual(roomText);
  } else {
    expect(fs.existsSync(local(text)) && fs.readFileSync(local(text), 'utf8')).toBe(state.startsWith('appeared') ? 'newer local notes' : false);
  }
});

const companionRestarts = ['selective', 'v1'].flatMap(version =>
  ['intact', 'room only', 'changed text', 'changed JSON', 'changed JSON under lock'].map(state => [version, state]));
test.each(companionRestarts)('%s Room Reference companion checkpoint after restart: %s', async (version, state) => {
  cleanTestDir();
  writeRegistry({ default_terrarium: null, terrariums: [room] });
  const json = 'notes/studio/enclosure_baseline.json', text = 'notes/studio/enclosure_baseline.txt';
  const roomBaseline = Buffer.from(state === 'room only' ? '{ "bioactive": false }\n' : '{ "bioactive": false, "residents": [] }\n');
  const roomText = Buffer.from('Archived text\n');
  const generateBaselineMarkdown = (authority, zone) => `${zone.name} · ${authority.context_epoch ?? 'no roster'}\n`;
  save(json, roomBaseline);
  const inode = fs.statSync(local(json)).ino;
  const first = authorityRestore(null, { generateBaselineMarkdown, applyRestore: () => { throw new Error('interrupt after checkpoint'); } });
  const archive = version === 'selective' ? await mixedArchive({ roomBaseline, roomText })
    : (await archiveFor({ terrariums: [room], defaultTerrarium: null, files: [
      { path: json, buffer: roomBaseline }, { path: text, buffer: roomText }
    ] })).buffer;
  const job = await stage(first.client, archive);
  expect(job.review.status).toBe(200);
  const failed = await job.apply('additive');
  expect(failed.body.code).toBe('RESTORE_APPLY_INTERRUPTED');
  const saved = first.router.restoreJobs.get(job.id);
  expect(saved.filesWritten).toContain(text);
  expect(saved.filesWritten).not.toContain(json);
  expect(saved.restoredEpochs.studio).toBeUndefined();
  const checkpoint = fs.readFileSync(local(text));
  const textInode = fs.statSync(local(text)).ino;
  if (state === 'changed text') save(text, 'keeper edit');
  if (state === 'changed JSON') save(json, '{"bioactive":true,"residents":[]}');
  const restart = authorityRestore(() => {
    if (state === 'changed JSON under lock') save(json, '{"bioactive":true,"residents":[]}');
  }, { generateBaselineMarkdown });
  const result = await restart.client.post(`${jobUrl}/${job.id}/apply`).send({
    mode: 'additive', sha256: job.review.body.sha256, review_id: job.review.body.review_id
  });
  const success = !state.startsWith('changed');
  expect(result.status).toBe(success ? 200 : 409);
  expect(checkpoint.toString()).toMatch(state === 'room only' ? /^Room Reference · no roster\n$/ : /^Room Reference · [a-f0-9]{64}\n$/);
  expect(fs.readFileSync(local(text))).toEqual(state === 'changed text' ? Buffer.from('keeper edit') : checkpoint);
  expect(fs.statSync(local(text)).ino).toBe(textInode);
  expect(fs.readFileSync(local(json))).toEqual(state.startsWith('changed JSON') ? Buffer.from('{"bioactive":true,"residents":[]}') : roomBaseline);
  expect(fs.statSync(local(json)).ino).toBe(inode);
  expect(restart.router.restoreLockState.activeJobId).toBe(success ? null : job.id);
});

test('a correction that would change an identical log is refused before recording a write', async () => {
  const data = Buffer.from('{"image":"/old/frame.jpg"}\n');
  save(log, data);
  const { client, router } = mountedBackup();
  const archive = await archiveFor({ terrariums: [loadRegistry().terrariums[0]], files: [{ path: log, buffer: data }] });
  const job = await stage(client, archive.buffer);
  const refused = await client.post(`${jobUrl}/${job.id}/apply`).send({ sha256: job.review.body.sha256, mode: 'overwrite',
    review_id: job.review.body.review_id, legacyPathRewrites: [{ from: '/old', to: '/new' }] });
  expect(refused.status).toBe(409);
  expect(refused.body).toMatchObject({ code: 'RESTORE_CONFLICT', file_conflicts: [log], live_writes_performed: false });
  expect(router.restoreLockState.activeJobId).toBeNull();
  expect(fs.readFileSync(local(log))).toEqual(data);
});

test('the same mixed archive without its animal baseline fails preview and survivor verification', async () => {
  const bytes = await mixedArchive({ missingAnimal: true });
  await expect(runArchiveHeavyValidation({ archiveSource: bytes, limits })).rejects.toMatchObject({ code: 'BASELINE_MISSING' });
  const { client } = authorityRestore();
  const job = await stage(client, bytes);
  expect(job.review.body.code).toBe('BASELINE_MISSING');
  expect((await job.apply()).body.code).toBe('RESTORE_JOB_PREVIEW_REQUIRED');
});

test('a reference changed after preview requires another explicit review before overwrite', async () => {
  writeRegistry({ default_terrarium: null, terrariums: [room] });
  const { client } = authorityRestore();
  const job = await stage(client, await mixedArchive());
  const changed = { ...room, sensors: ['later'] };
  writeRegistry({ default_terrarium: null, terrariums: [changed] });
  expect((await job.apply()).body).toMatchObject({ code: 'RESTORE_CONFLICT', terrarium_conflicts: [room.id], live_writes_performed: false });
  expect(loadRegistry().terrariums).toEqual([changed]);
  expect(fs.existsSync(local(log))).toBe(false);
  expect((await job.preview()).body.preview.terrariums[1].action).toBe('conflict');
});

test.each([{ name: 'Different room' }, { sensors: ['other'] }, { role: 'animal' }])(
  'a different reference %j blocks additive without publishing other files', async changes => {
    const localRoom = { ...room, ...changes };
    writeRegistry({ default_terrarium: null, terrariums: [localRoom] });
    const { client } = authorityRestore();
    const job = await stage(client, await mixedArchive());
    expect(job.review.body.preview.terrariums[1].action).toBe('conflict');
    expect((await job.apply('additive')).body).toMatchObject({
      code: 'RESTORE_CONFLICT', terrarium_conflicts: [room.id], live_writes_performed: false
    });
    expect(loadRegistry().terrariums).toEqual([localRoom]);
    expect(fs.existsSync(local(log))).toBe(false);
    if (changes.role) expect((await job.apply()).body.code).toBe('RESTORE_ROLE_CONFLICT');
    else expect((await job.apply()).body.success).toBe(true);
  }
);

test.each(['local_append', 'divergent', 'identical'])('selective overwrite classifies %s day logs without replacing bytes', async state => {
  const payload = Buffer.from('{"resident_notes":"first"}\r\n');
  const bytes = buildValidSelectiveArchiveSync('notes', { payload });
  const current = state === 'identical' ? payload : state === 'local_append'
    ? Buffer.concat([payload, Buffer.from('{"resident_notes":"new"}\n'), Buffer.from([255])])
    : Buffer.concat([Buffer.from([255]), payload]);
  save(log, current);
  const before = fs.statSync(local(log));
  const { client, router } = mountedBackup();
  const job = await stage(client, bytes);
  expect(job.review.body.preview.files).toContainEqual(expect.objectContaining({ path: log, category: 'observations', ledger: state }));
  const result = await job.apply();
  if (state === 'identical') {
    expect(result.status).toBe(200);
    expect(result.body.files_written).not.toContain(log);
  } else {
    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ job_id: job.id, live_writes_performed: false, file_conflicts: [log] });
    expect(router.restoreLockState.activeJobId).toBeNull();
    expect(fs.existsSync(local('notes/primary/enclosure_baseline.json'))).toBe(false);
    expect((await job.preview()).body.status).toBe('previewed');
  }
  expect(fs.statSync(local(log)).ino).toBe(before.ino);
  expect(fs.readFileSync(local(log))).toEqual(current);
});

test('protects a newer measurement, sensor history and malformed day log in staged and legacy apply', async () => {
  const { client } = mountedBackup({ crypto });
  const weight = index => JSON.stringify({
    version: 2, type: 'resident_weight', resident_id: 'resident', terrarium_id: 'primary',
    record_id: `00000000-0000-4000-8000-00000000000${index}`, context_epoch: 'a'.repeat(64), request_hash: 'b'.repeat(64),
    measured_date: `2026-01-0${index}`, entered_at: `2026-01-0${index}T12:00:00.000Z`, corrects: null,
    source_value: '42', source_unit: 'g', grams: canonicalWeightGrams('42', 'g'), note: '', actor: { kind: 'keeper', label: 'Keeper' }
  });
  save('notes/primary/enclosure_baseline.json', '{"residents":[{"id":"resident"}]}');
  const names = ['notes/primary/care/resident-weights.jsonl', 'notes/primary/sensors/2026-01-01-sensors.jsonl', log];
  const originals = [weight(1), '{"temperature":20}', '{"note":1}'];
  const extra = [weight(2), '{"temperature":21}', 'broken'];
  const files = names.map((name, i) => ({ path: name, buffer: Buffer.from(originals[i]) }));
  const retained = names.map((name, i) => Buffer.from(`${originals[i]}\n${extra[i]}\n`));
  names.forEach((name, i) => save(name, retained[i]));
  const archive = await archiveFor({ terrariums: [loadRegistry().terrariums[0]], files });
  const job = await stage(client, archive.buffer);
  expect(job.review.body.preview.files.map(file => file.ledger)).toEqual(names.map(() => 'local_append'));
  expect((await job.apply()).body.file_conflicts).toEqual(names);
  const request = { archiveBase64: archive.buffer.toString('base64'), mode: 'overwrite' };
  const dry = await client.post('/api/backup/restore/dry-run').send(request);
  expect(dry.status).toBe(200);
  const direct = await client.post('/api/backup/restore/apply').send({ ...request, care_preimage_token: dry.body.care_preimage_token });
  expect(direct.body).toMatchObject({ code: 'RESTORE_CONFLICT', partial_apply: false });
  names.forEach((name, i) => expect(fs.readFileSync(local(name))).toEqual(retained[i]));
});

test.each(['v1', 'selective'])('%s: another tab cannot replace the review behind an older confirmation', async kind => {
  const { client, router } = mountedBackup();
  const name = 'notes/primary/config.json';
  const original = Buffer.from('{"setting":"restored"}');
  const { files } = JSON.parse(await readZipEntryBuffer(buildValidSelectiveArchiveSync(), 'backup-manifest.json'));
  const config = { path: name, size: original.length, sha256: sha256Hex(original), category: 'core',
    terrarium_id: 'primary', transform: 'verbatim' };
  const archive = kind === 'v1'
    ? (await archiveFor({ terrariums: [loadRegistry().terrariums[0]], files: [{ path: name, buffer: original }] })).buffer
    : buildValidSelectiveArchiveSync('archive', { manifestOverrides: { files: [...files, config] }, extraEntries: [{ name, content: original }] });
  const job = await stage(client, archive);
  const first = job.review.body.review_id;
  expect(first).toMatch(/^[a-f0-9]{64}$/);
  const noReview = await client.post(`${jobUrl}/${job.id}/apply`).set('Sec-Fetch-Mode', 'cors')
    .send({ mode: 'overwrite', sha256: job.review.body.sha256 });
  expect(noReview.status).toBe(409);
  expect(noReview.body.code).toBe('RESTORE_REVIEW_CHANGED');
  save(name, 'keeper edit after the first review');
  const latest = await job.preview();
  expect(latest.body.review_id).not.toBe(first);
  const apply = review => client.post(`${jobUrl}/${job.id}/apply`)
    .send({ mode: 'overwrite', sha256: job.review.body.sha256, review_id: review });
  for (const old of [undefined, first]) {
    const result = await apply(old);
    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ code: 'RESTORE_REVIEW_CHANGED', live_writes_performed: false });
    expect(fs.readFileSync(local(name), 'utf8')).toBe('keeper edit after the first review');
    expect(router.restoreLockState.activeJobId).toBeNull();
  }
  expect(router.restoreJobs.get(job.id).filesWritten).toEqual([]);
  const applied = await apply(latest.body.review_id);
  expect(applied.status).toBe(200);
  expect(applied.body.restore_audit).toBeDefined();
  const recovered = await job.preview();
  expect(recovered.body).toMatchObject({ status: 'applied', mode: 'overwrite', restore_audit: applied.body.restore_audit });
  expect((await client.get(`${jobUrl}/${job.id}`)).body.restore_audit).toEqual(applied.body.restore_audit);
  expect(fs.readFileSync(local(name))).toEqual(original);
});

test.each(['v1', 'selective'])('%s: interrupted preview keeps the same cancellation requirement as status', async kind => {
  const { client, router } = mountedBackup();
  const archive = kind === 'v1' ? (await archiveFor({ files: [], terrariums: [] })).buffer : buildValidSelectiveArchiveSync();
  const job = await stage(client, archive);
  expect(job.review.status).toBe(200);
  const record = router.restoreJobs.get(job.id);
  Object.assign(record, { status: 'interrupted', mode: 'overwrite', reapprovalRequired: true });
  const blocked = { status: 'interrupted', mode: 'overwrite', cancel_required: true };
  expect((await client.get(`${jobUrl}/${job.id}`)).body).toMatchObject(blocked);
  expect((await job.preview()).body).toMatchObject(blocked);
  expect((await job.apply()).status).toBe(409);
  expect(record.filesWritten).toEqual([]);
});

test('a changed config is reviewable on the same upload before explicit overwrite', async () => {
  const { client } = mountedBackup();
  const name = 'notes/primary/config.json';
  const bytes = Buffer.from('{"setting":"restored"}');
  const archive = await archiveFor({ terrariums: [loadRegistry().terrariums[0]], files: [{ path: name, buffer: bytes }] });
  const job = await stage(client, archive.buffer);
  save(name, 'after preview');
  expect((await job.apply()).body).toMatchObject({ live_writes_performed: false, file_conflicts: [name] });
  expect(fs.readFileSync(local(name), 'utf8')).toBe('after preview');
  expect((await job.preview()).body.status).toBe('previewed');
  expect((await job.apply()).status).toBe(200);
  expect(fs.readFileSync(local(name))).toEqual(bytes);
});

test('review reports changed locked evidence without reauthorizing the day log', async () => {
  const { client, router } = mountedBackup();
  const job = await stage(client, buildValidSelectiveArchiveSync());
  const evidence = router.restoreJobs.get(job.id).observationBaselines;
  save(log, 'new local row\n');
  expect((await job.apply()).body.live_writes_performed).toBe(false);
  expect((await job.preview()).body.preview.authorization_changed).toBe(true);
  expect(router.restoreJobs.get(job.id).observationBaselines).toBe(evidence);
  expect(fs.readFileSync(local(log), 'utf8')).toBe('new local row\n');
});

test.each([log, 'notes/primary/sensors/2026-01-01-sensors.jsonl'])(
  'late writer wins after partial publication of a restore including %s', async name => {
    const config = 'notes/primary/config.json';
    const late = Buffer.from('{"late":true}\n');
    const archive = await archiveFor({ terrariums: [loadRegistry().terrariums[0]], files: [
      { path: config, buffer: Buffer.from('{"restored":true}') }, { path: name, buffer: Buffer.from('{"first":true}\n') }
    ] });
    const { client, router } = mountedBackup({ fs: { ...fs, renameSync(from, target) {
      fs.renameSync(from, target);
      if (target === local(config)) save(name, late);
    } } });
    const job = await stage(client, archive.buffer);
    const first = await job.apply();
    expect(first.body).toMatchObject({ code: 'RESTORE_CONFLICT', files_written: [config], file_conflicts: [name] });
    expect(first.body.live_writes_performed).toBeUndefined();
    expect((await client.get(`${jobUrl}/${job.id}`)).body).toMatchObject({ status: 'interrupted', cancel_required: true });
    expect(router.restoreLockState.activeJobId).toBe(job.id);
    expect((await job.apply()).status).toBe(409);
    expect((await client.post(`${jobUrl}/${job.id}/abort`)).body.status).toBe('aborted');
    expect(fs.readFileSync(local(config), 'utf8')).toBe('{"restored":true}');
    expect(fs.readFileSync(local(name))).toEqual(late);
    expect(fs.readdirSync(path.dirname(local(name))).filter(entry => entry !== '.locks')).toEqual([path.basename(name)]);
  }
);

test.each([log, 'notes/primary/sensors/2026-01-01-sensors.jsonl'])(
  're-review of interrupted v1 classifies %s without replacing initial target evidence', async name => {
    const bytes = Buffer.from('{"temperature":20}\r\n');
    const archive = await archiveFor({ terrariums: [loadRegistry().terrariums[0]], files: [
      { path: name, buffer: bytes }, { path: 'notes/primary/config.json', buffer: Buffer.from('{"done":true}') }
    ] });
    const { client, router } = mountedBackup({ writeFileAtomic(target, data) {
      if (data.toString() === '{"done":true}') throw Object.assign(new Error('full'), { code: 'ENOSPC' });
      fs.writeFileSync(target, data);
    } });
    const job = await stage(client, archive.buffer);
    const prior = JSON.stringify(router.restoreJobs.get(job.id).targetSnapshots);
    expect((await job.apply()).body.code).toBe('RESTORE_DISK_FULL');
    expect(router.restoreJobs.get(job.id).filesWritten).toEqual([name]);
    const restart = mountedBackup();
    const review = await restart.client.post(`${jobUrl}/${job.id}/preview`).send({});
    expect(review.body.status).toBe('interrupted');
    expect(review.body.preview.files.find(file => file.path === name).ledger).toBe('identical');
    expect(JSON.stringify(restart.router.restoreJobs.get(job.id).targetSnapshots)).toBe(prior);
    const resumed = await restart.client.post(`${jobUrl}/${job.id}/apply`).send({ mode: 'overwrite', sha256: review.body.sha256 });
    expect(resumed.status).toBe(200);
    expect(resumed.body.restore_audit).toMatchObject({ observation_count: name === log ? 1 : 0,
      sensor_history_day_count: name === log ? 0 : 1, latest_data_date: '2026-01-01', view_latest_data_date: '2026-01-01' });
    expect(fs.readFileSync(local(name))).toEqual(bytes);
    expect(restart.router.restoreLockState.activeJobId).toBeNull();
  });

test('an interrupted sensor restore refuses a newer checkpoint even after restart', async () => {
  const name = 'notes/primary/sensors/2026-01-01-sensors.jsonl';
  const archive = await archiveFor({ terrariums: [loadRegistry().terrariums[0]], files: [
    { path: name, buffer: Buffer.from('{"temperature":20}\n') },
    { path: 'notes/primary/config.json', buffer: Buffer.from('{"restored":true}') }
  ] });
  const { client, router } = mountedBackup({ writeFileAtomic(target, bytes) {
    if (bytes.toString() === '{"restored":true}') throw Object.assign(new Error('full'), { code: 'ENOSPC' });
    fs.writeFileSync(target, bytes);
  } });
  const job = await stage(client, archive.buffer);
  expect((await job.apply()).body.code).toBe('RESTORE_DISK_FULL');
  const stored = router.restoreJobs.get(job.id);
  expect(stored.filesWritten).toEqual([name]);
  fs.appendFileSync(local(name), '{"temperature":21}\n');
  const restart = mountedBackup();
  const retry = await restart.client.post(`${jobUrl}/${job.id}/apply`).send({ mode: 'overwrite', sha256: stored.sha256 });
  expect(retry.body).toMatchObject({ code: 'RESTORE_CONFLICT', file_conflicts: [name] });
  expect(restart.router.restoreLockState.activeJobId).toBe(job.id);
  expect(fs.readFileSync(local(name), 'utf8')).toBe('{"temperature":20}\n{"temperature":21}\n');
});

describe.each(['text-only', 'paired'])('v1 %s keeper Markdown without local JSON', kind => {
  const text = 'notes/primary/enclosure_baseline.txt';
  const json = 'notes/primary/enclosure_baseline.json';
  const marker = `${text}.regeneration-required`;
  const other = 'notes/primary/unrelated.json';
  const initial = Buffer.from([35, 32, 255, 13, 10]);
  const edited = Buffer.from([35, 32, 254, 13, 10]);
  const incoming = Buffer.from('# archived baseline\n');
  async function upload(client, includeOther = true) {
    const files = [{ path: text, buffer: incoming }];
    if (kind === 'paired') files.push({ path: json, buffer: Buffer.from('{"generation":2}') });
    if (includeOther) files.unshift({ path: other, buffer: Buffer.from('{}') });
    const archive = await archiveFor({ terrariums: [loadRegistry().terrariums[0]], files });
    const job = await stage(client, archive.buffer);
    expect(job.review.status).toBe(200);
    return job;
  }

  test.each(['edited', 'appeared', 'vanished', 'unverified review', 'missing review'])('rejects %s before any publication', async state => {
    if (state !== 'appeared') save(text, initial);
    let unreadable = state === 'unverified review';
    const { client, router } = mountedBackup({ fs: { ...fs, openSync(name, ...args) {
      if (unreadable && name === local(text)) throw Object.assign(new Error('unreadable'), { code: 'EACCES' });
      return fs.openSync(name, ...args);
    } } });
    const job = await upload(client);
    unreadable = false;
    if (state === 'missing review') delete router.restoreJobs.get(job.id).targetSnapshots;
    if (state === 'vanished') fs.unlinkSync(local(text));
    if (state === 'edited' || state === 'appeared') save(text, edited);
    const result = await job.apply();
    expect(result.status).toBe(409);
    expect(result.body).toMatchObject(state === 'missing review'
      ? { code: 'RESTORE_JOB_REPREVIEW_REQUIRED', job_id: job.id, live_writes_performed: false }
      : { code: 'RESTORE_CONFLICT', file_conflicts: [text], live_writes_performed: false });
    expect(router.restoreLockState.activeJobId).toBeNull();
    for (const name of [other, json, marker]) expect(fs.existsSync(local(name))).toBe(false);
    if (state === 'vanished') expect(fs.existsSync(local(text))).toBe(false);
    else expect(fs.readFileSync(local(text))).toEqual(state.endsWith('review') ? initial : edited);
  });

  test.each(['edited', 'appeared', 'vanished', 'unreadable', 'oversized'])('checks %s at the actual mutation lock before writing a marker', async state => {
    if (state !== 'appeared') save(text, initial);
    let locked = false, oversizedFd, oversizedReads = 0;
    const { client, router } = mountedBackup({ fs: { ...fs,
      writeFileSync(name, ...args) {
        fs.writeFileSync(name, ...args);
        if (name !== `${local(json)}.mutation-lock/owner.json`) return;
        locked = true;
        if (state === 'vanished') fs.unlinkSync(local(text));
        else if (state === 'oversized') fs.truncateSync(local(text), 50 * 1024 * 1024 + 1);
        else if (state !== 'unreadable') save(text, edited);
      },
      openSync(name, ...args) {
        if (locked && state === 'unreadable' && name === local(text)) throw Object.assign(new Error('unreadable'), { code: 'EACCES' });
        const fd = fs.openSync(name, ...args);
        if (locked && state === 'oversized' && name === local(text)) oversizedFd = fd;
        return fd;
      },
      readSync(fd, ...args) {
        if (fd === oversizedFd) oversizedReads++;
        return fs.readSync(fd, ...args);
      },
      closeSync(fd) {
        if (fd === oversizedFd) oversizedFd = undefined;
        return fs.closeSync(fd);
      }
    } });
    const job = await upload(client, false);
    const result = await job.apply();
    expect(locked).toBe(true);
    expect(oversizedReads).toBe(0);
    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ code: 'RESTORE_CONFLICT', file_conflicts: [text], files_written: [] });
    expect(router.restoreLockState.activeJobId).toBe(job.id);
    expect(router.restoreJobs.get(job.id)).toMatchObject({ status: 'interrupted', filesWritten: [] });
    for (const name of [json, marker]) expect(fs.existsSync(local(name))).toBe(false);
    if (state === 'vanished') expect(fs.existsSync(local(text))).toBe(false);
    else if (state === 'oversized') expect(fs.statSync(local(text)).size).toBe(50 * 1024 * 1024 + 1);
    else expect(fs.readFileSync(local(text))).toEqual(state === 'unreadable' ? initial : edited);
  });

  test.each(['original', 'edited'])('interruption before baseline publication retains the %s preimage', async state => {
    save(text, initial);
    const first = mountedBackup({ writeFileAtomic() { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); } });
    const job = await upload(first.client);
    expect((await job.apply()).body.code).toBe('RESTORE_DISK_FULL');
    if (state === 'edited') save(text, edited);
    const restart = mountedBackup();
    const result = await restart.client.post(`${jobUrl}/${job.id}/apply`).send({ mode: 'overwrite', sha256: job.review.body.sha256 });
    if (state === 'edited') {
      expect(result.body).toMatchObject({ code: 'RESTORE_CONFLICT', file_conflicts: [text] });
      expect(restart.router.restoreLockState.activeJobId).toBe(job.id);
      expect(fs.existsSync(local(other))).toBe(false);
      expect(fs.readFileSync(local(text))).toEqual(edited);
    } else {
      expect(result.status).toBe(200);
      expect(fs.readFileSync(local(text))).toEqual(incoming);
      expect(fs.existsSync(local(json))).toBe(kind === 'paired');
    }
  });

  test('detects an edit at lifecycle lock acquisition before an earlier unrelated write', async () => {
    save(text, initial);
    const { client, router } = mountedBackup({ lifecycleRestoreHooks: {
      async withRestoreLocks(options, run) {
        save(text, edited);
        return run({ baselineLocksHeld: new Set(options.terrariumIds) });
      }
    } });
    const job = await upload(client);
    const result = await job.apply();
    expect(result.body).toMatchObject({ code: 'RESTORE_CONFLICT', file_conflicts: [text], files_written: [] });
    expect(router.restoreLockState.activeJobId).toBe(job.id);
    expect(fs.readFileSync(local(text))).toEqual(edited);
    for (const name of [other, json, marker]) expect(fs.existsSync(local(name))).toBe(false);
  });

  test('a new explicit review permits overwriting the newly reviewed bytes', async () => {
    save(text, initial);
    const { client } = mountedBackup();
    const job = await upload(client);
    save(text, edited);
    expect((await job.apply()).body.live_writes_performed).toBe(false);
    const reviewed = await job.preview();
    expect(reviewed.body.review_id).not.toBe(job.review.body.review_id);
    expect((await job.apply()).status).toBe(200);
    expect(fs.readFileSync(local(text))).toEqual(incoming);
  });

  test('restart after a visible replacement recognizes the committed generation', async () => {
    save(text, initial);
    const first = mountedBackup({ fs: { ...fs, renameSync(from, to) {
      fs.renameSync(from, to);
      if (to === local(text)) throw Object.assign(new Error('after Markdown rename'), { code: 'EIO' });
    } } });
    const job = await upload(first.client, false);
    expect((await job.apply()).body.code).toBe('RESTORE_APPLY_INTERRUPTED');
    if (kind === 'paired') {
      expect(first.router.restoreJobs.get(job.id).filesWritten).toEqual([json]);
      expect(fs.existsSync(local(marker))).toBe(true);
      save(text, 'stale derived Markdown');
    } else {
      expect(first.router.restoreJobs.get(job.id).filesWritten).toEqual([]);
      expect(fs.readFileSync(local(text))).toEqual(incoming);
    }
    const restart = mountedBackup();
    const result = await restart.client.post(`${jobUrl}/${job.id}/apply`).send({ mode: 'overwrite', sha256: job.review.body.sha256 });
    expect(result.status).toBe(200);
    expect(fs.readFileSync(local(text))).toEqual(incoming);
    expect(fs.existsSync(local(marker))).toBe(false);
    expect(restart.router.restoreLockState.activeJobId).toBeNull();
  });
});
