'use strict';

const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');
const { createBackupArchiveToFile } = require('../lib/backup-export');
const { restoreJobPaths, writeRestoreJobRecord } = require('../lib/restore-jobs');
const { fs, path, testDir, notesDir, mountedBackup, backupDeps, archiveFor, resetFixtures, cleanTestDir } =
  createRoutesBackupFixtures('restore-ledger-publication');

beforeEach(resetFixtures);
afterAll(cleanTestDir);

const jobs = '/api/backup/restore/jobs';
const sensor = 'notes/habitat/sensors/2026-01-01-sensors.jsonl';
const bytes = Buffer.from('{"temperature":20}\r\n');
const terrariums = [{ id: 'habitat', name: 'Habitat', role: 'animal', has_camera: false, has_sensors: true }];
const destination = () => path.join(notesDir, 'habitat', 'sensors', path.basename(sensor));

async function stage(client, kind) {
  let archive, material = {};
  if (kind === 'streamed') {
    const root = path.join(testDir, 'synthetic');
    fs.mkdirSync(root, { mode: 0o700 });
    fs.mkdirSync(path.dirname(path.join(root, sensor)), { recursive: true });
    fs.writeFileSync(path.join(root, sensor), bytes);
    const registry = { default_terrarium: 'habitat', terrariums };
    fs.writeFileSync(path.join(root, 'notes/terrariums.json'), JSON.stringify(registry));
    material = { passphrase: 'synthetic restore ledger passphrase' };
    const result = await createBackupArchiveToFile({
      notesDir: path.join(root, 'notes'), registry, generatedAt: '2026-01-01T00:00:00.000Z',
      tmpPath: path.join(root, 'archive.tmp'), destPath: path.join(root, 'archive.zip'),
      scratchDir: path.join(root, 'scratch'), encryption: { mode: 'aes-256-zip', ...material }
    });
    archive = fs.readFileSync(result.path);
  } else {
    archive = (await archiveFor({ terrariums, files: [{ path: sensor, buffer: bytes }] })).buffer;
  }
  const upload = await client.post(jobs).attach('archive', archive, 'synthetic.zip');
  expect(upload.status).toBe(201);
  const { id, sha256 } = upload.body;
  const preview = await client.post(`${jobs}/${id}/preview`).send(material);
  expect(preview.status).toBe(200);
  expect(preview.body.preview.files).toContainEqual(expect.objectContaining({ path: sensor, action: 'write' }));
  const apply = requester => requester.post(`${jobs}/${id}/apply`)
    .send({ mode: 'additive', sha256, review_id: preview.body.review_id, ...material });
  return { id, apply };
}

function failingPublication(fault) {
  const deps = backupDeps();
  const streamed = jest.fn(deps.writeFileAtomicFromStream);
  const buffered = jest.fn(deps.writeFileAtomic);
  let sibling, failed = false;
  const fail = () => {
    failed = true;
    throw Object.assign(new Error('synthetic post-link fault'), { code: 'EIO' });
  };
  const injected = {
    ...fs,
    linkSync(from, to) {
      fs.linkSync(from, to);
      if (to === destination()) sibling = from;
    },
    fsyncSync(fd) {
      if (fault === 'sync' && sibling && !failed && fs.fstatSync(fd).ino === fs.statSync(path.dirname(sibling)).ino) fail();
      fs.fsyncSync(fd);
    },
    unlinkSync(name) {
      if (fault === 'unlink' && name === sibling) fail();
      fs.unlinkSync(name);
    }
  };
  return {
    ...mountedBackup({ fs: injected, writeFileAtomic: buffered, writeFileAtomicFromStream: streamed }),
    verify(kind) {
      expect(failed).toBe(true);
      expect((kind === 'streamed' ? streamed : buffered).mock.calls.map(call => call[0])).toContain(sibling);
      expect(fs.readFileSync(destination())).toEqual(bytes);
      return sibling;
    }
  };
}

describe.each(['buffered', 'streamed'])('%s no-replace ledger publication', kind => {
  test.each(['sync', 'unlink'])('checkpoints a successful link despite %s failure and resumes without replacement', async fault => {
    const first = failingPublication(fault);
    const job = await stage(first.client, kind);
    const result = await job.apply(first.client);
    const sibling = first.verify(kind);
    expect(result.status).toBe(500);
    expect(first.router.restoreLockState.activeJobId).toBe(job.id);
    const { recordPath } = restoreJobPaths(first.router.restoreStagingDir, job.id);
    const record = JSON.parse(fs.readFileSync(recordPath));
    expect(record).toMatchObject({ status: 'interrupted', filesWritten: [sensor], targetSnapshots: { [sensor]: null } });
    expect(record.encryptedCleanupPending).toBeUndefined();
    const inode = fs.statSync(destination()).ino;
    const restart = mountedBackup();
    const resumed = await job.apply(restart.client);
    expect(resumed.body).toMatchObject({ success: true, files_written: [sensor] });
    expect(restart.router.restoreJobs.get(job.id).filesWritten).toEqual([sensor]);
    expect(restart.router.restoreLockState.activeJobId).toBeNull();
    expect(fs.statSync(destination()).ino).toBe(inode);
    expect(fs.readFileSync(destination())).toEqual(bytes);
    expect(fs.existsSync(sibling)).toBe(false);
  });

  test.each(['exact', 'append', 'changed'])('link landed but its checkpoint was lost: %s', async state => {
    const first = failingPublication('sync');
    const job = await stage(first.client, kind);
    await job.apply(first.client);
    first.verify(kind);
    const { recordPath } = restoreJobPaths(first.router.restoreStagingDir, job.id);
    const record = JSON.parse(fs.readFileSync(recordPath));
    // Simulate a durable journal one file behind the published directory.
    record.filesWritten = [];
    writeRestoreJobRecord(recordPath, record);
    if (state === 'append') fs.appendFileSync(destination(), '{"temperature":21}\n');
    if (state === 'changed') fs.writeFileSync(destination(), '{"temperature":22}\r\n');
    const current = fs.readFileSync(destination());
    const inode = fs.statSync(destination()).ino;
    const restart = mountedBackup();
    const result = await job.apply(restart.client);
    if (state === 'exact') {
      expect(result.body).toMatchObject({ success: true, files_written: [sensor] });
      expect(restart.router.restoreJobs.get(job.id).filesWritten).toEqual([sensor]);
      expect(restart.router.restoreLockState.activeJobId).toBeNull();
    } else {
      expect(result.status).toBe(409);
      expect(result.body).toMatchObject({ code: 'RESTORE_CONFLICT', file_conflicts: [sensor] });
      expect(restart.router.restoreJobs.get(job.id)).toMatchObject({ status: 'interrupted', filesWritten: [] });
      expect(restart.router.restoreLockState.activeJobId).toBe(job.id);
    }
    expect(fs.readFileSync(destination())).toEqual(current);
    expect(fs.statSync(destination()).ino).toBe(inode);
  });

  test('a concurrent creator wins at the link boundary and never becomes a checkpoint', async () => {
    const later = Buffer.from('{"temperature":24}\n');
    const first = mountedBackup({ fs: { ...fs, linkSync(from, to) {
      if (to === destination()) fs.writeFileSync(to, later, { flag: 'wx' });
      fs.linkSync(from, to);
    } } });
    const job = await stage(first.client, kind);
    const result = await job.apply(first.client);
    expect(result.body).toMatchObject({ code: 'RESTORE_CONFLICT', file_conflicts: [sensor], files_written: [] });
    expect(first.router.restoreJobs.get(job.id)).toMatchObject({
      status: 'interrupted', reapprovalRequired: true, filesWritten: []
    });
    expect(first.router.restoreLockState.activeJobId).toBe(job.id);
    expect((await job.apply(first.client)).body.code).toBe('RESTORE_CONFLICT');
    expect(fs.readFileSync(destination())).toEqual(later);
    expect(fs.readdirSync(path.dirname(destination()))).toEqual([path.basename(sensor)]);
  });

  test('resume rechecks the checkpoint under the lock before removing a sibling', async () => {
    const first = failingPublication('unlink');
    const job = await stage(first.client, kind);
    expect((await job.apply(first.client)).status).toBe(500);
    const sibling = first.verify(kind);
    const later = Buffer.from('{"temperature":24}\n');
    const restart = mountedBackup({ lifecycleRestoreHooks: {
      async withRestoreLocks(options, run) {
        fs.appendFileSync(destination(), later);
        return run({ baselineLocksHeld: new Set(options.terrariumIds) });
      }
    } });
    const result = await job.apply(restart.client);
    expect(result.body).toMatchObject({ code: 'RESTORE_CONFLICT', file_conflicts: [sensor] });
    expect(restart.router.restoreLockState.activeJobId).toBe(job.id);
    expect(restart.router.restoreJobs.get(job.id).filesWritten).toEqual([sensor]);
    expect(fs.readFileSync(destination())).toEqual(Buffer.concat([bytes, later]));
    expect(fs.existsSync(sibling)).toBe(true);
  });
});

test('resume never unlinks a different file at the recorded temporary name', async () => {
  const first = failingPublication('unlink');
  const job = await stage(first.client, 'buffered');
  expect((await job.apply(first.client)).status).toBe(500);
  const sibling = first.verify('buffered');
  fs.unlinkSync(sibling);
  fs.writeFileSync(sibling, 'foreign', { flag: 'wx' });
  const restart = mountedBackup();
  expect((await job.apply(restart.client)).status).toBe(200);
  expect(fs.readFileSync(sibling, 'utf8')).toBe('foreign');
  expect(fs.readFileSync(destination())).toEqual(bytes);
});

test('an exact file appearing after a fresh preview still needs another review', async () => {
  const first = mountedBackup();
  const job = await stage(first.client, 'buffered');
  fs.mkdirSync(path.dirname(destination()), { recursive: true });
  fs.writeFileSync(destination(), bytes);
  const result = await job.apply(first.client);
  expect(result.body).toMatchObject({ code: 'RESTORE_CONFLICT', file_conflicts: [sensor], live_writes_performed: false });
  expect(first.router.restoreJobs.get(job.id).filesWritten).toEqual([]);
  expect(first.router.restoreLockState.activeJobId).toBeNull();
});
