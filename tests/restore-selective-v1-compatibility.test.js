'use strict';

const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');
const { buildValidSelectiveArchiveSync } = require('./helpers/retention-valid-archive');
const fixture = createRoutesBackupFixtures('temp_restore_v1_preview_compatibility');
const { fs, path, notesDir, resetFixtures, cleanTestDir, mountedBackup, archiveFor } = fixture;
beforeEach(resetFixtures);
afterAll(cleanTestDir);

test.each(['v1', 'selective'])('%s restart keeps the interrupted plan bound to the last accepted review', async kind => {
  const config = 'notes/primary/config.json';
  const target = path.join(notesDir, 'primary', 'config.json');
  const incoming = Buffer.from('{"source":"backup"}');
  const { files } = JSON.parse(await fixture.readZipEntryBuffer(buildValidSelectiveArchiveSync(), 'backup-manifest.json'));
  const entry = { path: config, category: 'core', terrarium_id: 'primary', transform: 'verbatim',
    size: incoming.length, sha256: fixture.sha256Hex(incoming) };
  const bytes = kind === 'v1'
    ? (await archiveFor({ terrariums: [fixture.defaultRegistry.terrariums[0]], files: [{ path: config, buffer: incoming }] })).buffer
    : buildValidSelectiveArchiveSync('archive', { manifestOverrides: { files: [...files, entry] }, extraEntries: [{ name: config, content: incoming }] });
  const first = mountedBackup({ writeFileAtomic(name, data) {
    if (name === target) throw Object.assign(new Error('full'), { code: 'ENOSPC' });
    fs.writeFileSync(name, data);
  } });
  const url = '/api/backup/restore/jobs';
  const { id, sha256 } = (await first.client.post(url).attach('archive', bytes, 'test.zip')).body;
  const preview = client => client.post(`${url}/${id}/preview`).send({});
  const apply = (client, review) => client.post(`${url}/${id}/apply`).set('X-Restore-Review', review).send({ mode: 'overwrite', sha256 });
  const original = (await preview(first.client)).body.review_id;
  const newer = '{"source":"keeper"}';
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, newer);
  const authorized = (await preview(first.client)).body.review_id;
  expect(authorized).not.toBe(original);
  expect((await apply(first.client, authorized)).body.code).toBe('RESTORE_DISK_FULL');
  const { client, router } = mountedBackup();
  const stale = await apply(client, original);
  expect(stale.status).toBe(409);
  expect(stale.body).toMatchObject({ code: 'RESTORE_REVIEW_CHANGED', job_id: id, recovery_required: true, live_writes_performed: false });
  const omitted = await client.post(`${url}/${id}/apply`).send({ mode: 'overwrite', sha256 });
  expect(omitted.body.code).toBe('RESTORE_REVIEW_CHANGED');
  expect(fs.readFileSync(target, 'utf8')).toBe(newer);
  expect(router.restoreLockState.activeJobId).toBe(id);
  const reviewed = await preview(client);
  expect(reviewed.body).toMatchObject({ review_id: authorized, status: 'interrupted' });
  expect((await apply(client, reviewed.body.review_id)).status).toBe(200);
  expect(fs.readFileSync(target)).toEqual(incoming);
  expect(router.restoreLockState.activeJobId).toBeNull();
});

test.each(['missing', 'identical', 'divergent'])('v1 retains apply-start preimages and protects newer observations: %s at preview', async state => {
  const relative = 'notes/primary/observations/2026-10-01-observations.jsonl';
  const target = path.join(notesDir, relative.slice('notes/'.length));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const incoming = Buffer.from('{"resident_notes":"archived keeper record"}\n');
  const original = state === 'identical' ? incoming : Buffer.from('original keeper record\n');
  if (state !== 'missing') fs.writeFileSync(target, original);
  const archive = await archiveFor({ terrariums: [fixture.defaultRegistry.terrariums[0]], files: [{ path: relative, buffer: incoming }] });
  const { client, router } = mountedBackup();
  const uploaded = await client.post('/api/backup/restore/jobs').attach('archive', archive.buffer, 'legacy.zip');
  expect(uploaded.status).toBe(201);
  const id = uploaded.body.id;
  const preview = await client.post(`/api/backup/restore/jobs/${id}/preview`);
  expect(preview.status).toBe(200);
  expect(router.restoreJobs.get(id).observationBaselines).toBeUndefined();
  const later = Buffer.from('{"resident_notes":"append before apply begins"}\n');
  if (state !== 'missing') fs.appendFileSync(target, later);
  const applied = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256: uploaded.body.sha256, mode: 'overwrite' });
  if (state !== 'missing') {
    expect(applied.status).toBe(409);
    expect(applied.body).toMatchObject({ code: 'RESTORE_CONFLICT', live_writes_performed: false, file_conflicts: [relative] });
    expect(router.restoreJobs.get(id)).toMatchObject({ status: 'failed', filesWritten: [] });
    expect(router.restoreLockState.activeJobId).toBeNull();
    expect(fs.readFileSync(target)).toEqual(Buffer.concat([original, later]));
  } else {
    expect(applied.status).toBe(200);
    expect(applied.body.success).toBe(true);
    expect(router.restoreJobs.get(id).observationBaselines[relative]).toEqual({ exists: false, sha256: null });
    expect(router.restoreJobs.get(id).status).toBe('applied');
    expect(fs.readFileSync(target)).toEqual(incoming);
  }
});
