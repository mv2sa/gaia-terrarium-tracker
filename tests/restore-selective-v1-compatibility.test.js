'use strict';

const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');
const fixture = createRoutesBackupFixtures('temp_restore_v1_preview_compatibility');
const { fs, path, notesDir, resetFixtures, cleanTestDir, mountedBackup, archiveFor } = fixture;
beforeEach(resetFixtures);
afterAll(cleanTestDir);

test('v1 retains apply-start observation preimages rather than newly freezing them at preview', async () => {
  const relative = 'notes/primary/observations/2026-10-01-observations.jsonl';
  const target = path.join(notesDir, relative.slice('notes/'.length));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, 'original keeper record\n');
  const incoming = Buffer.from('archived keeper record\n');
  const archive = await archiveFor({ terrariums: [fixture.defaultRegistry.terrariums[0]], files: [{ path: relative, buffer: incoming }] });
  const { client, router } = mountedBackup();
  const uploaded = await client.post('/api/backup/restore/jobs').attach('archive', archive.buffer, 'legacy.zip');
  expect(uploaded.status).toBe(201);
  const id = uploaded.body.id;
  const preview = await client.post(`/api/backup/restore/jobs/${id}/preview`);
  expect(preview.status).toBe(200);
  expect(router.restoreJobs.get(id).observationBaselines).toBeUndefined();
  fs.appendFileSync(target, 'append before apply begins\n');
  const applied = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256: uploaded.body.sha256, mode: 'overwrite' });
  expect(applied.status).toBe(200);
  expect(applied.body.success).toBe(true);
  expect(router.restoreJobs.get(id).status).toBe('applied');
  expect(fs.readFileSync(target)).toEqual(incoming);
});
