'use strict';

const { fs, path, testDir, defaultTPaths, cleanTestDir, writeTinyJpeg, mounted, uploadDeps,
  createUploadsRouter } = require('./routes-uploads-images-harness');
const { createUploadsService } = require('../lib/services/uploads');
const { createResidentUploadArtifact } = require('../lib/upload-analysis');
const { createWorkspaceUploadQuota } = require('../lib/workspace-upload-quota');
const { directorySizeBytes, assertWorkspaceGeneration, touchWorkspaceActivity } = require('../lib/demo-workspace');
const { createBackupArchive, includeNotesRelativePath } = require('../lib/backup-export');
const { classifyNotesPath } = require('../lib/backup-v2-categories');
const { listZipEntries, readZipEntryBuffer } = require('../lib/archive-helper');
const { createLegacyV1BackupFixture } = require('./helpers/legacy-v1-backup-fixture');

const { photosDir, notesDir: workspaceRoot } = defaultTPaths;
const notesDir = path.dirname(workspaceRoot);
const registry = { default_terrarium: 'primary', terrariums: [{ id: 'primary', name: 'Primary', has_camera: true }] };
const source = path.join(testDir, 'incoming.jpg');
const name = 'uploaded_2026-06-18T20-00-00-000Z.jpg';
const original = path.join(photosDir, name);
const cache = path.join(photosDir, '.cache');
beforeEach(() => {
  cleanTestDir();
  fs.mkdirSync(photosDir, { recursive: true });
  fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify(registry));
  fs.writeFileSync(original, 'original');
  writeTinyJpeg(source);
});
afterAll(cleanTestDir);

test('both exports omit an outstanding private copy and cleanup residue but include published originals', async () => {
  const logger = { error: jest.fn() };
  const io = { ...fs, rmSync() { throw new Error('busy'); }, unlinkSync(file) {
    if (file === source) return fs.unlinkSync(file);
    throw new Error('still busy');
  } };
  const staged = createUploadsService({ fs: io, path, logger }).moveUploadWithoutOverwrite(source, photosDir, name, { deferPublication: true });
  const relative = path.relative(notesDir, staged.path);
  const expected = [`notes/primary/photos/${name}`];
  for (const phase of ['pending', 'published']) {
    if (phase === 'published') {
      const stored = staged.publish();
      staged.cleanup();
      expected.push(`notes/primary/photos/${stored.filename}`);
      expect(logger.error).toHaveBeenCalled();
    } else {
      expect(logger.error).not.toHaveBeenCalled();
    }
    expect(fs.existsSync(staged.path)).toBe(true);
    for (const exportArchive of [createLegacyV1BackupFixture, createBackupArchive]) {
      const { buffer } = await exportArchive({ notesDir, registry });
      const photos = (await listZipEntries(buffer)).map(entry => entry.name).filter(file => file.startsWith('notes/primary/photos/'));
      expect(photos.sort()).toEqual([...expected].sort());
      expect((await readZipEntryBuffer(buffer, expected[0])).toString()).toBe('original');
    }
    expect(includeNotesRelativePath(relative, registry)).toBe(false);
    expect(classifyNotesPath(relative, { registry, selectedIds: ['primary'] })).toMatchObject({ kind: 'excluded', reason: 'cache' });
  }
});

test.each(['symlink', 'file'])('does not follow or replace a .cache %s', mode => {
  const elsewhere = path.join(testDir, 'elsewhere');
  fs.mkdirSync(elsewhere);
  if (mode === 'symlink') fs.symlinkSync(elsewhere, cache);
  else fs.writeFileSync(cache, 'unrelated');
  const copyFileSync = jest.fn(fs.copyFileSync);
  expect(() => createUploadsService({ fs: { ...fs, copyFileSync }, path }).moveUploadWithoutOverwrite(source, photosDir, name)).toThrow();
  expect(copyFileSync).not.toHaveBeenCalled();
  expect(fs.readdirSync(elsewhere)).toEqual([]);
  expect(fs.readFileSync(original, 'utf8')).toBe('original');
  if (mode === 'file') expect(fs.readFileSync(cache, 'utf8')).toBe('unrelated');
  else expect(fs.readlinkSync(cache)).toBe(elsewhere);
});

test.each([false, true])('a trusted symlinked notes root supports uploads and resident artifacts (photos exist: %s)', async existing => {
  const notesRoot = path.join(testDir, 'linked-notes');
  fs.symlinkSync(notesDir, notesRoot);
  const tPaths = { ...defaultTPaths, notesDir: path.join(notesRoot, 'primary'), photosDir: path.join(notesRoot, 'primary', 'photos') };
  if (!existing) fs.rmSync(photosDir, { recursive: true });
  const deps = uploadDeps({ notesDir: notesRoot, moveUploadWithoutOverwrite: undefined });
  const result = await mounted(createUploadsRouter(deps), { tPaths }).post('/api/upload').send({});
  expect(result.status).toBe(200);
  expect(fs.readFileSync(path.join(photosDir, result.body.filename))).toEqual(fs.readFileSync(source));
  const create = createResidentUploadArtifact({ fs, path, notesDir: notesRoot, getLocalDateStr: () => '2026-06-18',
    moveUploadWithoutOverwrite: createUploadsService({ fs, path }).moveUploadWithoutOverwrite });
  const second = create({ tPaths, residentPhotoPath: source });
  expect(second.filename).not.toBe(result.body.filename);
  expect(fs.readFileSync(second.path)).toEqual(fs.readFileSync(source));
  expect(fs.existsSync(cache)).toBe(false);
});

test.each(['primary', 'primary/photos'])('an enclosure or photo redirect below a trusted notes link is refused: %s', async relative => {
  const notesRoot = path.join(testDir, 'linked-notes');
  const other = path.join(testDir, 'other');
  fs.mkdirSync(other);
  fs.symlinkSync(notesDir, notesRoot);
  const redirect = path.join(notesDir, relative);
  fs.renameSync(redirect, `${redirect}-old`);
  fs.symlinkSync(other, redirect);
  const tPaths = { ...defaultTPaths, notesDir: path.join(notesRoot, 'primary'), photosDir: path.join(notesRoot, 'primary', 'photos') };
  const deps = uploadDeps({ notesDir: notesRoot, moveUploadWithoutOverwrite: undefined });
  const result = await mounted(createUploadsRouter(deps), { tPaths }).post('/api/upload').send({});
  expect(result.status).toBe(500);
  expect(result.body.code).toBe('UPLOAD_NOT_STORED');
  const create = createResidentUploadArtifact({ fs, path, notesDir: notesRoot, moveUploadWithoutOverwrite: jest.fn() });
  expect(() => create({ tPaths, residentPhotoPath: source })).toThrow('Unsafe photo directory');
  expect(fs.readdirSync(other)).toEqual([]);
});

test('a missing photo directory is not created through a symlinked parent', async () => {
  const redirected = path.join(testDir, 'redirected');
  fs.symlinkSync(workspaceRoot, redirected);
  const tPaths = { ...defaultTPaths, photosDir: path.join(redirected, 'unexpected') };
  const deps = uploadDeps({ moveUploadWithoutOverwrite: undefined });
  const response = await mounted(createUploadsRouter(deps), { tPaths }).post('/api/upload').send({});
  expect(response.status).toBe(500);
  expect(response.body).toMatchObject({ code: 'UPLOAD_NOT_STORED', retryable: true });
  expect(fs.existsSync(path.join(workspaceRoot, 'unexpected'))).toBe(false);
});

test('preserves pre-existing cache contents and refuses replacement between copy and publication', () => {
  fs.mkdirSync(cache);
  const keep = path.join(cache, 'other');
  fs.writeFileSync(keep, 'unrelated');
  const service = createUploadsService({ fs, path });
  service.moveUploadWithoutOverwrite(source, photosDir, name);
  expect(fs.readdirSync(cache)).toEqual(['other']);
  expect(fs.readFileSync(keep, 'utf8')).toBe('unrelated');
  writeTinyJpeg(source);
  const staged = service.moveUploadWithoutOverwrite(source, photosDir, name, { deferPublication: true });
  const relocated = path.join(testDir, 'moved');
  fs.renameSync(cache, relocated);
  fs.symlinkSync(relocated, cache);
  expect(() => staged.publish()).toThrow('staging file changed');
  staged.cleanup();
  expect(fs.existsSync(path.join(relocated, path.relative(cache, staged.path)))).toBe(true);
  expect(fs.readdirSync(photosDir).filter(file => file.endsWith('.jpg'))).toHaveLength(2);
});

test('a substituted scratch symlink never grants cleanup ownership of another photo', () => {
  const outside = path.join(testDir, 'outside');
  fs.mkdirSync(outside);
  const other = path.join(outside, 'photo');
  fs.writeFileSync(other, 'not staging');
  const io = { ...fs, mkdtempSync(prefix) {
    const scratch = fs.mkdtempSync(prefix);
    fs.rmdirSync(scratch);
    fs.symlinkSync(outside, scratch);
    return scratch;
  } };
  const service = createUploadsService({ fs: io, path, logger: { error: jest.fn() } });
  expect(() => service.moveUploadWithoutOverwrite(source, photosDir, name)).toThrow('Unsafe upload directory');
  expect(fs.readFileSync(other, 'utf8')).toBe('not staging');
  expect(fs.readFileSync(original, 'utf8')).toBe('original');
});

test.each([false, true])('Demo publication runs under the generation fence at exact quota (replaced=%s)', async replaced => {
  const { generation } = touchWorkspaceActivity(workspaceRoot);
  const tPaths = { ...defaultTPaths, demo: true, workspaceRoot, workspaceGeneration: generation };
  const maxBytes = directorySizeBytes(workspaceRoot) + fs.statSync(source).size;
  let locked = false;
  const events = [];
  const quota = createWorkspaceUploadQuota({ fs, maxBytes, directorySizeBytes,
    assertWorkspaceGeneration(scope) { events.push(['check', locked]); assertWorkspaceGeneration(scope); },
    async withWorkspaceLifecycleLock(root, work) {
      if (replaced) {
        fs.renameSync(root, `${root}-previous`);
        fs.mkdirSync(photosDir, { recursive: true });
        fs.writeFileSync(original, 'new generation');
        touchWorkspaceActivity(root);
      }
      locked = true;
      try { return await work(); } finally { locked = false; }
    } });
  const io = { ...fs, rmSync() { throw new Error('transient cleanup failure'); },
    linkSync(...args) { events.push(['link', locked]); fs.linkSync(...args); },
    utimesSync(...args) { events.push(['time', locked]); fs.utimesSync(...args); } };
  const deps = uploadDeps({ fs: io, moveUploadWithoutOverwrite: undefined, commitWorkspaceUpload: quota.commit });
  const response = await mounted(createUploadsRouter(deps), { tPaths }).post('/api/upload').send({ lastModified: Date.parse('2026-06-18T20:00:00Z') });
  if (replaced) {
    expect(response.status).toBe(409);
    expect(response.body).not.toHaveProperty('retryable');
    expect(events.some(([kind]) => kind === 'link')).toBe(false);
    expect(fs.readdirSync(photosDir)).toEqual([name]);
    expect(fs.readFileSync(original, 'utf8')).toBe('new generation');
    expect(fs.readFileSync(path.join(`${workspaceRoot}-previous`, 'photos', name), 'utf8')).toBe('original');
  } else {
    expect(response.status).toBe(200);
    expect(events.slice(-3)).toEqual([['check', true], ['link', true], ['time', true]]);
    expect(directorySizeBytes(workspaceRoot)).toBe(maxBytes);
    expect(fs.readFileSync(original, 'utf8')).toBe('original');
    expect(fs.readFileSync(path.join(photosDir, response.body.filename))).toEqual(fs.readFileSync(source));
  }
});

test.each(['mkdtempSync', 'linkSync'])('definitive %s failure before publication is retryable', async method => {
  const io = { ...fs, [method]() { throw Object.assign(new Error('missing directory'), { code: 'ENOENT' }); } };
  const deps = uploadDeps({ fs: io, moveUploadWithoutOverwrite: undefined });
  const response = await mounted(createUploadsRouter(deps)).post('/api/upload').send({});
  expect(response.status).toBe(500);
  expect(response.body).toMatchObject({ retryable: true, code: 'UPLOAD_NOT_STORED' });
  expect(fs.readFileSync(original, 'utf8')).toBe('original');
  expect(fs.readdirSync(photosDir)).toEqual([name]);
});

test('an ENOENT reported after linking cannot authorize a duplicate retry', async () => {
  const io = { ...fs, linkSync(...args) {
    fs.linkSync(...args);
    throw Object.assign(new Error('lost confirmation'), { code: 'ENOENT' });
  } };
  const deps = uploadDeps({ fs: io, moveUploadWithoutOverwrite: undefined });
  const response = await mounted(createUploadsRouter(deps)).post('/api/upload').send({});
  expect(response.status).toBe(500);
  expect(response.body).not.toHaveProperty('retryable');
  expect(fs.readdirSync(photosDir)).toHaveLength(2);
  expect(fs.readFileSync(original, 'utf8')).toBe('original');
});
