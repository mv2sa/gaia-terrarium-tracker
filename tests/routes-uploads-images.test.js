'use strict';

const { createUploadsService } = require('../lib/services/uploads');
const { createUploadMiddleware } = require('../lib/upload-delete-manager');

const { express, fs, path, request, createUploadsRouter, createTimelapseRouter, createImagesRouter,
  testDir, defaultTPaths, cleanTestDir, writeTinyJpeg, writeObservation, pathInsideDir,
  mounted, uploadDeps, imagesDeps, timelapseDeps: baseTimelapseDeps } = require('./routes-uploads-images-harness');

function timelapseDeps(overrides = {}) {
  const deps = baseTimelapseDeps(overrides);
  return { ...deps, createScratchDirectory: () => deps.fs.mkdtempSync(path.join(testDir, 'timelapse-work', 'render-')) };
}

beforeEach(() => {
  cleanTestDir();
  for (const dir of [defaultTPaths.photosDir, defaultTPaths.observationsDir, 'timelapse', 'timelapse-work', 'public']) {
    fs.mkdirSync(path.isAbsolute(dir) ? dir : path.join(testDir, dir), { recursive: true });
  }
});
afterAll(cleanTestDir);

describe('exclusive original publication', () => {
  const dir = defaultTPaths.photosDir;
  const name = 'uploaded_2026-06-18T20-00-00-000Z.jpg';
  const original = path.join(dir, name);
  const source = path.join(testDir, 'incoming');
  beforeEach(() => fs.writeFileSync(original, 'keeper original'));

  test('exclusive staging cannot overwrite or clean up a colliding file', async () => {
    const staging = path.join(testDir, 'staging');
    const deps = uploadDeps({ uploadSinglePhoto: createUploadMiddleware(staging), moveUploadWithoutOverwrite: undefined });
    const create = fs.createWriteStream;
    let collision;
    const spy = jest.spyOn(fs, 'createWriteStream').mockImplementationOnce((target, options) => {
      collision = target;
      fs.writeFileSync(target, 'other request');
      return create(target, options);
    });
    try {
      const router = createUploadsRouter(deps);
      router.use((err, _req, res, _next) => res.status(500).json({ code: err.code }));
      const response = await mounted(router).post('/api/upload').attach('photo', Buffer.from([255, 216, 255]), 'new.jpg');
      expect(response.body.code).toBe('EEXIST');
      expect(fs.readFileSync(collision, 'utf8')).toBe('other request');
      expect(fs.readdirSync(dir)).toEqual([name]);
    } finally { spy.mockRestore(); }
  });

  test('late staging cleanup does not delete a replacement at the former source path', async () => {
    const staging = path.join(testDir, 'staging');
    let incoming;
    const deps = uploadDeps({ uploadSinglePhoto: createUploadMiddleware(staging), moveUploadWithoutOverwrite: undefined,
      commitWorkspaceUpload({ stagedPath, commitUpload }) {
        const staged = commitUpload();
        incoming = stagedPath;
        if (fs.existsSync(incoming)) fs.renameSync(incoming, source);
        fs.writeFileSync(incoming, 'next request');
        return staged;
      } });
    const bytes = Buffer.from([255, 216, 255, 4]);
    const response = await mounted(createUploadsRouter(deps)).post('/api/upload').attach('photo', bytes, 'new.jpg');
    expect(response.status).toBe(200);
    expect(fs.readFileSync(path.join(dir, response.body.filename))).toEqual(bytes);
    expect(fs.readFileSync(incoming, 'utf8')).toBe('next request');
  });

  test('a staging replacement during EXIF lookup is neither consumed nor deleted', async () => {
    const staging = path.join(testDir, 'staging');
    let incoming;
    const deps = uploadDeps({ uploadSinglePhoto: createUploadMiddleware(staging), moveUploadWithoutOverwrite: undefined,
      getExifTakenDate(file) {
        incoming = file;
        fs.renameSync(file, source);
        fs.writeFileSync(file, 'different request');
        return null;
      } });
    const response = await mounted(createUploadsRouter(deps)).post('/api/upload').attach('photo', Buffer.from([255, 216, 255]), 'new.jpg');
    expect(response.status).toBe(500);
    expect(response.body.code).toBe('UPLOAD_NOT_STORED');
    expect(fs.readFileSync(incoming, 'utf8')).toBe('different request');
    expect(fs.readdirSync(dir)).toEqual([name]);
  });

  test.each(['missing', 'denied', 'partial'])('a %s copy cannot clean up an existing original', mode => {
    const io = { ...fs };
    if (mode !== 'missing') {
      fs.writeFileSync(source, 'new');
      io.copyFileSync = (_, target) => {
        if (mode === 'partial' && !fs.existsSync(target)) fs.writeFileSync(target, 'n');
        throw new Error('copy failed');
      };
    }
    expect(() => createUploadsService({ fs: io, path }).moveUploadWithoutOverwrite(source, dir, name)).toThrow();
    expect(fs.readdirSync(dir)).toEqual([name]);
    expect(fs.readFileSync(original, 'utf8')).toBe('keeper original');
  });

  test.each([false, true])('same capture time publishes exactly once even with staging cleanup failure=%s', fail => {
    fs.writeFileSync(source, 'new');
    const io = { ...fs, unlinkSync(target) {
      if (fail && target === source) throw new Error('busy');
      fs.unlinkSync(target);
    } };
    const logger = { error: jest.fn() };
    const stored = createUploadsService({ fs: io, path, logger }).moveUploadWithoutOverwrite(source, dir, name);
    expect(fs.readdirSync(dir).sort()).toEqual([name.replace('.jpg', '-1.jpg'), name]);
    expect(fs.readFileSync(original, 'utf8')).toBe('keeper original');
    expect(fs.readFileSync(stored.path, 'utf8')).toBe('new');
    expect(fs.existsSync(source)).toBe(fail);
    expect(logger.error).toHaveBeenCalledTimes(Number(fail));
  });

  test('rollback cannot unlink a replacement or an unrelated original', async () => {
    const deps = uploadDeps({ moveUploadWithoutOverwrite: undefined, commitWorkspaceUpload({ commitUpload, rollbackUpload }) {
      const stored = commitUpload();
      fs.writeFileSync(original.replace('.jpg', '-1.jpg'), 'replacement');
      rollbackUpload({ path: original });
      rollbackUpload(stored);
      throw new Error('quota');
    } });
    const response = await mounted(createUploadsRouter(deps)).post('/api/upload').send({ lastModified: Date.parse('2026-06-18T20:00:00Z') });
    expect(response.status).toBe(500);
    expect(response.body.retryable).toBe(true);
    expect(fs.readFileSync(original, 'utf8')).toBe('keeper original');
    expect(fs.readFileSync(original.replace('.jpg', '-1.jpg'), 'utf8')).toBe('replacement');
    expect(fs.readdirSync(dir)).toHaveLength(2);
  });

  test('a replaced private copy is neither published nor removed', async () => {
    let replacement;
    const deps = uploadDeps({ moveUploadWithoutOverwrite: undefined, commitWorkspaceUpload({ commitUpload }) {
      const staged = commitUpload();
      replacement = staged.path;
      fs.renameSync(replacement, source);
      fs.writeFileSync(replacement, 'replacement');
      return staged;
    } });
    const response = await mounted(createUploadsRouter(deps)).post('/api/upload').send({});
    expect(response.status).toBe(500);
    expect(fs.readFileSync(replacement, 'utf8')).toBe('replacement');
    expect(fs.readdirSync(dir).filter(file => file.endsWith('.jpg'))).toEqual([name]);
  });

  test.each(['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'EPERM', 'EACCES', 'EMLINK'])('hard-link failure %s leaves the original untouched and reports the storage requirement', async code => {
    const io = { ...fs, linkSync(from, to) {
      if (to === original) return fs.linkSync(from, to);
      throw Object.assign(new Error('private storage details'), { syscall: 'link', code });
    } };
    const deps = uploadDeps({ fs: io, moveUploadWithoutOverwrite: undefined });
    const result = await mounted(createUploadsRouter(deps)).post('/api/upload').send({ lastModified: Date.parse('2026-06-18T20:00:00Z') });
    expect(result.status).toBe(500);
    expect(result.body).toMatchObject({ code: 'UPLOAD_HARD_LINK_UNAVAILABLE', retryable: false, error: expect.stringMatching(/hard links/i) });
    expect(result.body.error).not.toContain('private storage details');
    expect(fs.readdirSync(dir)).toEqual([name]);
    expect(fs.readFileSync(original, 'utf8')).toBe('keeper original');
    expect(fs.existsSync(path.join(testDir, 'staging', 'incoming.jpg'))).toBe(false);
  });

  test('when the link destination cannot be inspected, the receipt stays unconfirmed', async () => {
    let destination;
    const io = { ...fs, linkSync(from, to) {
      destination = to;
      throw Object.assign(new Error('private storage details'), { code: 'EPERM' });
    }, lstatSync(file, options) {
      if (file === destination) throw Object.assign(new Error('private directory'), { code: 'EACCES' });
      return fs.lstatSync(file, options);
    } };
    const deps = uploadDeps({ fs: io, moveUploadWithoutOverwrite: undefined });
    const result = await mounted(createUploadsRouter(deps)).post('/api/upload').send({});
    expect(result.status).toBe(500);
    expect(result.body).not.toHaveProperty('retryable');
    expect(result.body.error).toMatch(/unconfirmed.*Timeline/);
    expect(result.body.error).not.toContain('private');
    expect(fs.readFileSync(original, 'utf8')).toBe('keeper original');
  });

  test('a visible original after a link error is unconfirmed, not an unsupported storage rejection', async () => {
    const io = { ...fs, linkSync(from, to) {
      fs.linkSync(from, to);
      throw Object.assign(new Error('lost receipt'), { code: 'EOPNOTSUPP' });
    } };
    const deps = uploadDeps({ fs: io, moveUploadWithoutOverwrite: undefined });
    const result = await mounted(createUploadsRouter(deps)).post('/api/upload').send({ lastModified: Date.parse('2026-06-18T20:00:00Z') });
    expect(result.status).toBe(500);
    expect(result.body).not.toHaveProperty('retryable');
    expect(result.body.code).not.toBe('UPLOAD_HARD_LINK_UNAVAILABLE');
    expect(fs.readdirSync(dir)).toHaveLength(2);
    expect(fs.readFileSync(original, 'utf8')).toBe('keeper original');
  });

  test('only a proven pre-publication failure invites a retry', async () => {
    for (const afterLink of [false, true]) {
      const io = { ...fs };
      if (afterLink) io.linkSync = (...args) => { fs.linkSync(...args); throw new Error('lost confirmation'); };
      else io.copyFileSync = () => { throw new Error('disk full'); };
      const deps = uploadDeps({ fs: io, moveUploadWithoutOverwrite: undefined });
      const response = await mounted(createUploadsRouter(deps)).post('/api/upload').send({});
      expect(response.status).toBe(500);
      if (afterLink) expect(response.body).not.toHaveProperty('retryable');
      else expect(response.body).toMatchObject({ code: 'UPLOAD_NOT_STORED', retryable: true });
      expect(fs.readdirSync(dir)).toHaveLength(afterLink ? 2 : 1);
      expect(fs.readFileSync(original, 'utf8')).toBe('keeper original');
    }
  });

  test('the real router publishes only after approval and preserves capture time across collisions', async () => {
    const deps = uploadDeps({ moveUploadWithoutOverwrite: undefined, commitWorkspaceUpload({ commitUpload }) {
      const staged = commitUpload();
      expect(fs.readdirSync(dir).filter(file => file.endsWith('.jpg'))).toEqual([name]);
      return staged;
    } });
    const taken = '2026-06-18T20:00:00.000Z';
    const response = await mounted(createUploadsRouter(deps)).post('/api/upload').send({ lastModified: Date.parse(taken) });
    expect(response.body).toMatchObject({ success: true, filename: name.replace('.jpg', '-1.jpg'), taken_at: taken });
    expect(fs.statSync(path.join(dir, response.body.filename)).mtime.toISOString()).toBe(taken);
    expect(fs.readFileSync(original, 'utf8')).toBe('keeper original');
    expect(fs.readdirSync(dir)).toHaveLength(2);
  });
});

describe('raw uploads', () => {
  test('stores JPEG bytes with EXIF capture time and no analysis, award, or observation append', async () => {
    const taken = new Date('2026-06-18T20:00:00Z');
    const deps = uploadDeps({ getExifTakenDate: jest.fn(async () => taken) });
    const client = mounted(createUploadsRouter(deps));
    const response = await client.post('/api/upload').send({});
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ success: true, filename: 'uploaded_2026-06-18T20-00-00-000Z.jpg',
      url: '/api/images/uploaded/uploaded_2026-06-18T20-00-00-000Z.jpg?terrarium=primary',
      taken_at: taken.toISOString(), uploaded_at: expect.any(String) });
    const saved = path.join(defaultTPaths.photosDir, response.body.filename);
    expect(fs.readFileSync(saved).subarray(0, 3)).toEqual(Buffer.from([255, 216, 255]));
    expect(fs.statSync(saved).mtime.toISOString()).toBe(taken.toISOString());
    expect(deps.runUploadAnalysis).not.toHaveBeenCalled();
    expect(deps.analyzeImageWithAgy).not.toHaveBeenCalled();
    expect(deps.scoreUploadObservationSafely).not.toHaveBeenCalled();
    expect(deps.appendObservationResult).not.toHaveBeenCalled();
    expect(fs.readdirSync(defaultTPaths.observationsDir)).toEqual([]);
    for (const endpoint of ['/api/analyze-latest', '/api/catch-up', '/api/uploads/score']) {
      expect((await client.post(endpoint).send({})).status).toBe(404);
    }
    expect((await client.get('/api/suggest-photo')).status).toBe(404);
  });

  test('preserves missing file, multer validation/limits, and non-JPEG cleanup outcomes', async () => {
    const noFile = uploadDeps({ uploadSinglePhoto: (req, res, next) => next() });
    expect((await mounted(createUploadsRouter(noFile)).post('/api/upload').send({})).body.error).toBe('No file uploaded');
    const badType = uploadDeps({ uploadSinglePhoto: (req, res, next) => { req.uploadValidationError = 'Only JPEG photo uploads are supported.'; next(); } });
    const rejected = await mounted(createUploadsRouter(badType)).post('/api/upload').send({});
    expect(rejected.status).toBe(400);
    expect(rejected.body.error).toBe('Only JPEG photo uploads are supported.');
    const staging = path.join(testDir, 'staging');
    const tooLarge = uploadDeps({ uploadSinglePhoto: createUploadMiddleware(staging) });
    const client = mounted(createUploadsRouter(tooLarge));
    const atLimit = Buffer.alloc(25 * 1024 * 1024);
    atLimit.set([255, 216, 255]);
    const accepted = await client.post('/api/upload').attach('photo', atLimit, 'limit.jpg');
    expect(accepted.status).toBe(200);
    expect(fs.statSync(path.join(defaultTPaths.photosDir, accepted.body.filename)).size).toBe(atLimit.length);
    const large = await client.post('/api/upload').attach('photo', Buffer.alloc(atLimit.length + 1), 'large.jpg');
    expect(large.status).toBe(413);
    expect(large.body).toEqual({ code: 'UPLOAD_TOO_LARGE', error: 'Choose a JPEG up to 25 MiB.' });
    expect(fs.readdirSync(staging)).toEqual([]);
    for (const mode of ['normal', 'missing', 'unlink-failed']) {
      const fakeFs = { ...fs };
      if (mode === 'missing') fakeFs.existsSync = () => false;
      if (mode === 'unlink-failed') fakeFs.unlinkSync = () => { throw new Error('unlink'); };
      const deps = uploadDeps({ fs: fakeFs, isLikelyJpeg: () => false });
      const invalid = await mounted(createUploadsRouter(deps)).post('/api/upload').send({});
      expect(invalid.status).toBe(400);
      expect(invalid.body.code).toBe('INVALID_JPEG');
      expect(invalid.body.error).toBe('Uploaded file is not a valid JPEG image.');
      if (mode === 'normal') expect(fs.existsSync(path.join(testDir, 'staging', 'incoming.jpg'))).toBe(false);
    }
  });

  test('re-resolves explicit upload scope and never stores to a fallback enclosure', async () => {
    const deps = uploadDeps({ rejectUnresolvedTerrariumUpload: (req, res) => { res.status(404).json({ error: 'Unknown terrarium' }); return true; } });
    const response = await mounted(createUploadsRouter(deps)).post('/api/upload').send({ terrarium: 'unknown' });
    expect(response.status).toBe(404);
    expect(deps.moveUploadWithoutOverwrite).not.toHaveBeenCalled();
  });

  test('uses lastModified after missing/broken EXIF, and defaults invalid capture dates safely', async () => {
    for (const getExifTakenDate of [async () => null, async () => { throw new Error('EXIF'); }]) {
      const response = await mounted(createUploadsRouter(uploadDeps({ getExifTakenDate }))).post('/api/upload')
        .send({ lastModified: Date.parse('2026-06-19T10:00:00Z') });
      expect(response.status).toBe(200);
      expect(response.body.taken_at).toBe('2026-06-19T10:00:00.000Z');
    }
    for (const lastModified of [undefined, 'not-a-number', '99999999999999999999999999', {}]) {
      const response = await mounted(createUploadsRouter(uploadDeps())).post('/api/upload').send({ lastModified });
      expect(response.status).toBe(200);
      expect(Number.isNaN(Date.parse(response.body.taken_at))).toBe(false);
    }
  });

  test('storage failures clean staging and preserve typed workspace failures; mtime failure is logged', async () => {
    for (const [code, status] of [[undefined, 500], ['DEMO_WORKSPACE_STALE', 409], ['DEMO_WORKSPACE_OVERSIZED', 413]]) {
      const deps = uploadDeps({ moveUploadWithoutOverwrite: () => { throw Object.assign(new Error('copy failed'), { code }); } });
      const response = await mounted(createUploadsRouter(deps)).post('/api/upload').send({});
      expect(response.status).toBe(status);
      expect(response.body.error).toBe('Failed to store uploaded photo safely: copy failed');
      expect(response.body).not.toHaveProperty('retryable');
      expect(fs.existsSync(path.join(testDir, 'staging', 'incoming.jpg'))).toBe(false);
    }
    const deps = uploadDeps({ fs: { ...fs, utimesSync: () => { throw new Error('utimes'); } } });
    expect((await mounted(createUploadsRouter(deps)).post('/api/upload').send({})).status).toBe(200);
    expect(deps.logger.error).toHaveBeenCalledWith('[upload] Failed to set utimes on file:', expect.any(Error));
    const failedCleanup = uploadDeps({ fs: { ...fs, unlinkSync: () => { throw new Error('cleanup'); } }, moveUploadWithoutOverwrite: () => { throw new Error('copy'); } });
    expect((await mounted(createUploadsRouter(failedCleanup)).post('/api/upload').send({})).status).toBe(500);
    expect(failedCleanup.logger.error).toHaveBeenCalledWith('[upload] Failed to clean up staging file after move failure:', expect.any(Error));
  });

  test('listing uses raw files and capture-only compatibility metadata without exposing analysis', async () => {
    const older = path.join(defaultTPaths.photosDir, 'uploaded_old.jpg');
    const newer = path.join(defaultTPaths.photosDir, 'uploaded_new.jpeg');
    writeTinyJpeg(older); writeTinyJpeg(newer);
    fs.utimesSync(older, new Date('2026-06-18T00:00:00Z'), new Date('2026-06-18T00:00:00Z'));
    fs.utimesSync(newer, new Date('2026-06-19T00:00:00Z'), new Date('2026-06-19T00:00:00Z'));
    writeTinyJpeg(path.join(defaultTPaths.photosDir, '.hidden.jpg'));
    fs.mkdirSync(path.join(defaultTPaths.photosDir, 'directory.jpg'));
    fs.symlinkSync(older, path.join(defaultTPaths.photosDir, 'link.jpg'));
    writeObservation('2026-06-18', [{ image: older, image_time: '2026-06-18T00:00:00Z', observation: { narrative: 'retired' }, photo_award_score: { overall: 9 } }]);
    const deps = uploadDeps();
    const response = await mounted(createUploadsRouter(deps)).get('/api/uploads');
    expect(response.status).toBe(200);
    expect(response.body.map(row => row.filename)).toEqual(['uploaded_new.jpeg', 'uploaded_old.jpg']);
    for (const row of response.body) expect(Object.keys(row).sort()).toEqual(['filename', 'taken_at', 'uploaded_at', 'url']);
    expect(response.body[1].taken_at).toBe('2026-06-18T00:00:00.000Z');
    expect(response.body[1].url).toContain('terrarium=primary');
    fs.rmSync(defaultTPaths.photosDir, { recursive: true });
    expect((await mounted(createUploadsRouter(uploadDeps())).get('/api/uploads')).body).toEqual([]);
    fs.mkdirSync(defaultTPaths.photosDir);
    expect((await mounted(createUploadsRouter(uploadDeps())).get('/api/uploads')).body).toEqual([]);
    const error = await mounted(createUploadsRouter(uploadDeps({ fs: { ...fs, readdirSync: () => { throw new Error('disk failed'); } } }))).get('/api/uploads');
    expect(error.status).toBe(500);
    expect(error.body.error).toBe('Failed to list uploads: disk failed');
  });
});

describe('images router retained assertions', () => {
  test('serves scoped owned frames before static and preserves SPA fallback', async () => {
    const timelapseDir = path.join(testDir, 'timelapse');
    const publicDir = path.join(testDir, 'public');
    writeTinyJpeg(path.join(timelapseDir, '2026', 'camera-a_20260618120000.jpg'));
    writeTinyJpeg(path.join(publicDir, 'api', 'images', 'timelapse', '2026', 'camera-a_20260618120000.jpg'));
    fs.writeFileSync(path.join(publicDir, 'index.html'), '<!doctype html>SPA shell');
    const client = mounted(createImagesRouter(imagesDeps({ timelapseDir })), { publicDir, fallback: true });
    const image = await client.get('/api/images/timelapse/2026/camera-a_20260618120000.jpg?terrarium=primary');
    expect(image.status).toBe(200);
    expect(image.body.subarray(0, 3)).toEqual(Buffer.from([255, 216, 255]));
    const emptyWildcard = await client.get('/api/images/timelapse/?terrarium=primary');
    expect(emptyWildcard.status).toBe(400);
    expect(emptyWildcard.body.code).toBe('INVALID_CAMERA_MEDIA_PATH');
    const spa = await client.get('/dashboard');
    expect(spa.status).toBe(200); expect(spa.text).toContain('SPA shell');
    const spaRoot = await client.get('/');
    expect(spaRoot.status).toBe(200); expect(spaRoot.text).toContain('SPA shell');
  });
  test('serves uploads and rejects missing, traversal, and out-of-directory filenames', async () => {
    const filename = 'uploaded_2026-06-18T20-00-00-000Z.jpg';
    writeTinyJpeg(path.join(defaultTPaths.photosDir, filename));
    const client = mounted(createImagesRouter(imagesDeps()));
    const ok = await client.get(`/api/images/uploaded/${filename}`);
    expect(ok.status).toBe(200); expect(ok.body.subarray(0, 3)).toEqual(Buffer.from([255, 216, 255]));
    expect(ok.body).toEqual(fs.readFileSync(path.join(defaultTPaths.photosDir, filename)));
    expect(ok.headers['content-length']).toBe(String(ok.body.length));
    expect(ok.headers['content-type']).toBe('image/jpeg');
    const traversal = await client.get('/api/images/uploaded/..%2Fconfig.json');
    expect(traversal.status).toBe(400); expect(traversal.text).toBe('Invalid image filename');
    expect((await client.get('/api/images/uploaded/uploaded_missing.jpg')).status).toBe(404);
    expect((await mounted(createImagesRouter(imagesDeps({ pathInsideDir: () => false }))).get(`/api/images/uploaded/${filename}`)).status).toBe(400);
  });
  test('rejects upload symlinks and directories, and closes an empty original without reading later bytes', async () => {
    const filename = path.join(defaultTPaths.photosDir, 'uploaded_original.jpg');
    writeTinyJpeg(path.join(testDir, 'outside.jpg'));
    fs.symlinkSync(path.join(testDir, 'outside.jpg'), filename);
    const client = mounted(createImagesRouter(imagesDeps()));
    expect((await client.get('/api/images/uploaded/uploaded_original.jpg')).status).toBe(400);
    fs.unlinkSync(filename); fs.mkdirSync(filename);
    expect((await client.get('/api/images/uploaded/uploaded_original.jpg')).status).toBe(400);
    fs.rmdirSync(filename); fs.writeFileSync(filename, '');
    const response = await client.get('/api/images/uploaded/uploaded_original.jpg');
    expect(response.status).toBe(200);
    expect(response.headers['content-length']).toBe('0');
    expect(response.body).toEqual(Buffer.alloc(0));
    fs.renameSync(defaultTPaths.photosDir, `${defaultTPaths.photosDir}-old`);
    fs.symlinkSync(`${defaultTPaths.photosDir}-old`, defaultTPaths.photosDir);
    expect((await client.get('/api/images/uploaded/uploaded_original.jpg')).status).toBe(400);
  });
  test.each([false, true])('streams the verified upload after filename replacement (range=%s)', async partial => {
    const filename = path.join(defaultTPaths.photosDir, 'uploaded_original.jpg');
    writeTinyJpeg(filename);
    const before = fs.readFileSync(filename);
    const fakeFs = { ...fs, createReadStream(file, options) {
      expect(file).toBeNull();
      fs.renameSync(filename, `${filename}.old`);
      fs.writeFileSync(filename, 'replacement');
      return fs.createReadStream(file, options);
    } };
    const pending = mounted(createImagesRouter(imagesDeps({ fs: fakeFs })))
      .get('/api/images/uploaded/uploaded_original.jpg');
    if (partial) pending.set('Range', 'bytes=2-5');
    const response = await pending;
    expect(response.status).toBe(partial ? 206 : 200);
    expect(response.body).toEqual(partial ? before.subarray(2, 6) : before);
    expect(fs.readFileSync(`${filename}.old`)).toEqual(before);
  });
  test('read failure before headers returns a bounded error response without stale JPEG length', async () => {
    writeTinyJpeg(path.join(defaultTPaths.photosDir, 'uploaded_original.jpg'));
    const fakeFs = { ...fs, createReadStream: (file, options) => fs.createReadStream(file, {
      ...options, fs: { ...fs, read: (...params) => params.pop()(new Error('private disk failure')) }
    }) };
    const response = await mounted(createImagesRouter(imagesDeps({ fs: fakeFs })))
      .get('/api/images/uploaded/uploaded_original.jpg');
    expect(response.status).toBe(500);
    expect(response.text).toBe('Image unavailable');
    expect(response.headers['content-type']).toContain('text/plain');
    expect(response.headers['content-length']).toBe(String(Buffer.byteLength(response.text)));
  });
  test('upload HEAD/conditional GET avoid reads and range responses retain private original semantics', async () => {
    const filename = path.join(defaultTPaths.photosDir, 'uploaded_original.jpg');
    writeTinyJpeg(filename);
    const before = fs.readFileSync(filename);
    const createReadStream = jest.fn((...args) => fs.createReadStream(...args));
    const client = mounted(createImagesRouter(imagesDeps({ fs: { ...fs, createReadStream } })));
    const url = '/api/images/uploaded/uploaded_original.jpg';
    const metadata = await client.head(url);
    expect(metadata.status).toBe(200);
    expect(metadata.headers['content-length']).toBe(String(before.length));
    expect(metadata.headers['cache-control']).toBe('private, no-cache');
    expect((await client.get(url).set('If-Modified-Since', metadata.headers['last-modified'])).status).toBe(304);
    expect((await client.get(url).set('If-None-Match', metadata.headers.etag)).status).toBe(304);
    const unsatisfiable = await client.get(url).set('Range', `bytes=${before.length}-`);
    expect(unsatisfiable.status).toBe(416);
    expect(unsatisfiable.headers['content-range']).toBe(`bytes */${before.length}`);
    expect(createReadStream).not.toHaveBeenCalled();
    const partial = await client.get(url).set('Range', 'bytes=-3');
    expect(partial.status).toBe(206);
    expect(partial.body).toEqual(before.subarray(-3));
    expect(fs.readFileSync(filename)).toEqual(before);
  });
  test.each([false, true])('midstream truncation aborts HTTP and closes the original (range=%s)', async partial => {
    const filename = path.join(defaultTPaths.photosDir, 'uploaded_original.jpg');
    fs.writeFileSync(filename, Buffer.alloc(256 * 1024, 7));
    let source;
    const fakeFs = { ...fs, createReadStream(file, options) {
      let reads = 0;
      source = fs.createReadStream(file, { ...options, fs: { ...fs, read(...params) {
        if (reads++ === 1) fs.truncateSync(filename, 0);
        fs.read(...params);
      } } });
      return source;
    } };
    const pending = mounted(createImagesRouter(imagesDeps({ fs: fakeFs })))
      .get('/api/images/uploaded/uploaded_original.jpg');
    if (partial) pending.set('Range', 'bytes=1-200000');
    await expect(pending).rejects.toThrow();
    expect(source.closed).toBe(true);
  });
  test.each([false, true])('client disconnect closes the descriptor-backed original (range=%s)', async partial => {
    const http = require('http');
    const { once } = require('events');
    const filename = path.join(defaultTPaths.photosDir, 'uploaded_original.jpg');
    fs.writeFileSync(filename, Buffer.alloc(2 * 1024 * 1024, 7));
    let source;
    let sourceClosed;
    const fakeFs = { ...fs, createReadStream(file, options) {
      source = fs.createReadStream(file, { ...options, highWaterMark: 1024 });
      sourceClosed = once(source, 'close');
      return source;
    } };
    const app = express();
    app.use((req, res, next) => { req.tPaths = defaultTPaths; next(); });
    app.use(createImagesRouter(imagesDeps({ fs: fakeFs })));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      await new Promise((resolve, reject) => {
        const client = http.get({ hostname: '127.0.0.1', port: server.address().port,
          headers: partial ? { Range: 'bytes=1-1000000' } : {},
          path: '/api/images/uploaded/uploaded_original.jpg' }, response => {
          response.once('data', () => { response.destroy(); resolve(); });
        });
        client.once('error', reject);
      });
      await sourceClosed;
      expect(source.closed).toBe(true);
      expect(fs.statSync(filename).size).toBe(2 * 1024 * 1024);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });
  test('does not serve retired resident photo route', async () => {
    writeTinyJpeg(path.join(defaultTPaths.notesDir, 'residents', 'picasso', 'profile.jpg'));
    const client = mounted(createImagesRouter(imagesDeps()));
    expect((await client.get('/api/images/residents/picasso/profile.jpg')).status).toBe(404);
  });
});

describe('timelapse retained behavior', () => {
  test('lists candidates and ffmpeg lists and maps candidate failures', async () => {
    const client = mounted(createTimelapseRouter(timelapseDeps()));
    const candidates = await client.get('/api/timelapse-candidates');
    expect(candidates.status).toBe(404);
    const list = await client.get('/api/timelapse-candidates/ffmpeg-list');
    expect(list.status).toBe(200); expect(list.headers['content-type']).toContain('text/plain'); expect(list.text).toContain("file '");
    const fail = mounted(createTimelapseRouter(timelapseDeps({ selectRenderFrames: async () => { throw new Error('private list failure'); } })));
    const failedList = await fail.get('/api/timelapse-candidates/ffmpeg-list');
    expect(failedList.status).toBe(500); expect(failedList.text).toBe('Failed to compile FFmpeg list.');
  });
  test('renders in project scratch, publishes video stats and rejects busy or empty selection', async () => {
    const deps = timelapseDeps();
    const client = mounted(createTimelapseRouter(deps));
    expect((await client.get('/api/timelapse/render-status')).body.videoExists).toBe(false);
    expect((await client.post('/api/timelapse/render').send({ mode: 'daily-best' })).status).toBe(200);
    const started = await client.post('/api/timelapse/render').send({ mode: 'all', output: 'dated', downscaleHd: true });
    expect(started.status).toBe(200);
    expect(started.body).toMatchObject({ message: 'Timelapse generation started.', posterUrl: null });
    expect(deps.spawn).toHaveBeenCalledWith('ffmpeg', expect.arrayContaining(['-vf', expect.stringContaining('scale=hd')]), expect.any(Object));
    await new Promise(resolve => setImmediate(resolve));
    expect(deps.state.status).toBe('idle'); expect(fs.existsSync(path.join(testDir, 'timelapse-work'))).toBe(true);
    const after = await client.get('/api/timelapse/render-status');
    expect(after.body.videoExists).toBe(true); expect(after.body.videoStats.size).toBe(5);
    expect((await mounted(createTimelapseRouter(timelapseDeps({ state: { status: 'rendering' } }))).post('/api/timelapse/render').send({})).status).toBe(409);
    const emptyDeps = timelapseDeps({ selectRenderFrames: async () => ({ photos: [], quality: {} }) });
    const empty = await mounted(createTimelapseRouter(emptyDeps)).post('/api/timelapse/render').send({ startDate: '2026-06-20' });
    expect(empty.status).toBe(200);
    await new Promise(resolve => setImmediate(resolve));
    expect(emptyDeps.state.error).toBe('No camera photos were found matching the selected dates, times, and quality settings.');
  });
  test('status finds latest video, handles stat failures and resolves default output path', async () => {
    const latestPath = path.join(defaultTPaths.timelapseOutputDir, 'timelapse_latest.mp4');
    fs.mkdirSync(path.dirname(latestPath), { recursive: true }); fs.writeFileSync(latestPath, 'latest-video');
    const latest = await mounted(createTimelapseRouter(timelapseDeps({ findLatestGeneratedTimelapseVideo: () => ({ outputPath: latestPath, videoUrl: '/timelapse/primary/timelapse_latest.mp4' }) }))).get('/api/timelapse/render-status');
    expect(latest.body.videoUrl).toBe('/timelapse/primary/timelapse_latest.mp4'); expect(latest.body.videoStats.size).toBe(12);
    const fail = await mounted(createTimelapseRouter(timelapseDeps({ fs: { ...fs, existsSync: () => true, statSync: () => { throw new Error('stat'); } } }))).get('/api/timelapse/render-status');
    expect(fail.body.videoStats).toBeNull();
    const fallback = timelapseDeps({ state: { outputPath: null } });
    expect((await mounted(createTimelapseRouter(fallback)).get('/api/timelapse/render-status')).body.outputPath).toBeNull();
    expect(fallback.getTerrariumTimelapseVideoPath).toHaveBeenCalled();
  });
  test('all-mode filtering, date ranges, empty and blank-poster responses', async () => {
    const all = timelapseDeps();
    expect((await mounted(createTimelapseRouter(all)).post('/api/timelapse/render').send({ mode: 'all', skipBlurry: false, startTime: '08:00', endTime: '18:00' })).status).toBe(200);
    await new Promise(resolve => setImmediate(resolve));
    expect(all.selectRenderFrames).toHaveBeenCalledWith(defaultTPaths, expect.objectContaining({ darkEnabled: false, blurEnabled: false, fogEnabled: false,
      range: { startDate: null, endDate: null, startMinute: 480, endMinute: 1080 } }));
    expect(all.spawn).toHaveBeenCalled();
    const rangeDeps = timelapseDeps();
    const client = mounted(createTimelapseRouter(rangeDeps));
    expect((await client.post('/api/timelapse/render').send({ startDate: '2026-06-20', endDate: '2026-06-21' })).status).toBe(200);
    await new Promise(resolve => setImmediate(resolve));
    expect(rangeDeps.selectRenderFrames).toHaveBeenCalledWith(defaultTPaths, expect.objectContaining({ range: { startDate: '2026-06-20', endDate: '2026-06-21', startMinute: null, endMinute: null } }));
    expect((await client.post('/api/timelapse/render').send({ endDate: '2026-06-18' })).status).toBe(200);
    const emptyDeps = timelapseDeps({ selectRenderFrames: async () => ({ photos: [], quality: {} }) });
    expect((await mounted(createTimelapseRouter(emptyDeps)).post('/api/timelapse/render').send({})).status).toBe(200);
    await new Promise(resolve => setImmediate(resolve));
    expect(emptyDeps.state.error).toContain('No camera photos were found');
    const blank = await mounted(createTimelapseRouter(timelapseDeps())).post('/api/timelapse/render').send({});
    expect(blank.body.posterUrl).toBeNull();
    expect((await mounted(createTimelapseRouter(timelapseDeps())).post('/api/timelapse/render')).status).toBe(200);
    const app = express(); app.use((req, res, next) => { req.tPaths = defaultTPaths; next(); }); app.use(createTimelapseRouter(timelapseDeps()));
    expect((await request(app).post('/api/timelapse/render')).status).toBe(200);
  });
  test('preserves ffmpeg, publish, setup and scratch failure outcomes', async () => {
    const scenarios = [
      [{ spawnCode: 2, spawnStderr: 'bad codec\n' }, 'FFmpeg failed (code 2): bad codec'],
      [{ fs: { ...fs, renameSync: () => { throw new Error('rename failed'); } } }, 'Failed to publish rendered video: rename failed'],
      [{ fs: { ...fs, mkdtempSync: () => { throw new Error('mkdtemp failed'); } } }, 'mkdtemp failed'],
      [{ fs: { ...fs, renameSync: () => { throw new Error('rename failed'); }, existsSync: file => String(file).endsWith('.tmp.mp4') ? false : fs.existsSync(file) } }, 'Failed to publish rendered video: rename failed'],
      [{ fs: { ...fs, existsSync: () => true, unlinkSync: jest.fn() }, spawnCode: 3 }, 'FFmpeg failed (code 3): Unknown error'],
      [{ fs: { ...fs, existsSync: () => true, unlinkSync: jest.fn() }, spawn: () => { throw new Error('spawn failed'); } }, 'spawn failed'],
      [{ fs: { ...fs, writeFileSync: () => { throw new Error('write failed'); } } }, 'write failed']
    ];
    for (const [overrides, error] of scenarios) {
      const deps = timelapseDeps(overrides);
      expect((await mounted(createTimelapseRouter(deps)).post('/api/timelapse/render').send({})).status).toBe(200);
      await new Promise(resolve => setImmediate(resolve));
      expect(deps.state.status).toBe('error'); expect(deps.state.error).toBe('Timelapse preparation or encoding failed.');
      expect(deps.state.error).not.toBe(error);
    }
    const deps = timelapseDeps({ fs: { ...fs, mkdtempSync: () => '', writeFileSync: (file, data, enc) => fs.writeFileSync(path.join(testDir, path.basename(file)), data, enc) } });
    expect((await mounted(createTimelapseRouter(deps)).post('/api/timelapse/render').send({})).status).toBe(200);
    await new Promise(resolve => setImmediate(resolve)); expect(deps.state.status).toBe('idle');
  });
});
