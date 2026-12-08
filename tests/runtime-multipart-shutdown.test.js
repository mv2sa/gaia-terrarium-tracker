'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const express = require('express');
const multer = require('multer');
const request = require('supertest');
const { PassThrough } = require('stream');
const { createRuntimeLifecycle } = require('../lib/runtime-lifecycle');
const { parseMultipart, retainMultipartFile, createMultipartCleanup } = require('../lib/runtime-multipart');
const { createBackupService } = require('../lib/services/backup');
const { createRestoreJobUploadMiddleware } = require('../lib/restore-jobs');
const { registerBackupOperation } = require('../lib/restore-job-routes');
const { createUploadMiddleware } = require('../lib/upload-delete-manager');
const { createUploadsRouter } = require('../routes/uploads');

const gate = () => { let resolve; const promise = new Promise(yes => { resolve = yes; }); return { promise, resolve }; };
const tick = () => new Promise(resolve => setImmediate(resolve));
function lifecycle() {
  return createRuntimeLifecycle({ setTimeoutFn: () => 1, clearTimeoutFn: () => {} });
}
let root;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'multipart-shutdown-')); });
afterEach(() => { jest.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });

test.each(['legacy', 'job'])('real incomplete %s multipart disconnect finishes parser without deleting recovery evidence', async kind => {
  const runtime = lifecycle(), entered = gate(), completed = gate();
  const parser = kind === 'legacy' ? createBackupService({ multer }).parseRestoreArchiveUpload
    : createRestoreJobUploadMiddleware({ stagingDir: root, runtimeLifecycle: runtime });
  const journal = path.join(root, 'restore-job-existing.json');
  fs.writeFileSync(journal, 'recovery evidence');
  const app = express(), handler = jest.fn();
  let operation;
  registerBackupOperation(app, 'post', '/upload', runtime, (req, res, next) => {
    operation = parser(req, res, next);
    req.once('data', () => entered.resolve());
    operation.then(completed.resolve);
    return operation;
  }, handler);
  const server = app.listen(0);
  const client = http.request({ port: server.address().port, method: 'POST', path: '/upload', headers: {
    'content-type': 'multipart/form-data; boundary=owned', 'content-length': 1000000
  } });
  client.on('error', () => {});
  client.write('--owned\r\nContent-Disposition: form-data; name="archive"; filename="backup.zip"\r\nContent-Type: application/zip\r\n\r\npartial archive');
  await entered.promise;
  let drained = false;
  const stop = runtime.shutdown('test').then(result => { drained = true; return result; });
  await tick(); expect(drained).toBe(false);
  client.destroy();
  await completed.promise;
  expect((await stop).status).toBe('drained');
  expect(handler).not.toHaveBeenCalled();
  expect(fs.readdirSync(root)).toEqual(['restore-job-existing.json']);
  expect(fs.readFileSync(journal, 'utf8')).toBe('recovery evidence');
  await new Promise(resolve => server.close(resolve));
});

test.each([
  ['job', 'abort'], ['job', 'storage-error'], ['job', 'transient-cleanup'], ['job', 'persistent-cleanup'],
  ['photo', 'abort'], ['photo', 'storage-error']
])('%s parser retains descriptor through close on %s despite Multer counter settlement', async (kind, mode) => {
  const runtime = lifecycle(), opened = gate(), closing = gate(), release = gate();
  const createWriteStream = fs.createWriteStream;
  jest.spyOn(fs, 'createWriteStream').mockImplementation((target, options) => {
    const stream = createWriteStream(target, options);
    const destroy = stream._destroy.bind(stream);
    stream._destroy = (error, callback) => { closing.resolve(); release.promise.then(() => destroy(error, callback)); };
    stream.once('open', () => opened.resolve(stream));
    return stream;
  });
  const parser = kind === 'job' ? createRestoreJobUploadMiddleware({ stagingDir: root, runtimeLifecycle: runtime })
    : createUploadMiddleware(root, { runtimeLifecycle: runtime });
  if (mode.endsWith('cleanup')) {
    const unlink = fs.unlinkSync;
    let attempts = 0;
    jest.spyOn(fs, 'unlinkSync').mockImplementation(target => {
      if (mode === 'persistent-cleanup' || ++attempts <= 2) throw Object.assign(new Error('busy'), { code: 'EACCES' });
      return unlink(target);
    });
  }
  const app = express(), handler = jest.fn();
  registerBackupOperation(app, 'post', '/upload', runtime, parser, handler);
  app.use((error, req, res, next) => res.status(400).end());
  const server = app.listen(0);
  const client = http.request({ port: server.address().port, method: 'POST', path: '/upload', headers: {
    'content-type': 'multipart/form-data; boundary=owned', 'content-length': 1000000
  } });
  client.on('error', () => {});
  client.write(`--owned\r\nContent-Disposition: form-data; name="${kind === 'job' ? 'archive' : 'photo'}"; filename="upload"\r\nContent-Type: image/jpeg\r\n\r\npartial`);
  const stream = await opened.promise;
  if (mode === 'storage-error') stream.destroy(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
  client.destroy();
  await closing.promise;
  let drained = false;
  const stop = runtime.shutdown('test').then(result => { drained = true; return result; });
  await tick();
  expect(drained).toBe(false);
  expect(fs.readdirSync(root)).toHaveLength(1);
  expect(stream.closed).toBe(false);
  release.resolve();
  expect((await stop).status).toBe(mode === 'persistent-cleanup' ? 'failed' : 'drained');
  expect(stream.closed).toBe(true);
  expect(fs.readdirSync(root)).toHaveLength(mode === 'persistent-cleanup' ? 1 : 0);
  expect(handler).not.toHaveBeenCalled();
  await new Promise(resolve => server.close(resolve));
});

test.each(['transient', 'persistent'])('successful durable photo publication keeps %s staging cleanup accounted for', async mode => {
  const runtime = lifecycle(), staging = path.join(root, 'staging'), photos = path.join(root, 'photos');
  fs.mkdirSync(staging); fs.mkdirSync(photos);
  const original = Buffer.from([255, 216, 255, 1]);
  const unlink = fs.unlinkSync;
  let attempts = 0;
  jest.spyOn(fs, 'unlinkSync').mockImplementation(target => {
    if (target.startsWith(staging) && (mode === 'persistent' || ++attempts === 1)) throw Object.assign(new Error('busy'), { code: 'EACCES' });
    return unlink(target);
  });
  const app = express();
  app.use((req, res, next) => { req.tPaths = { terrariumId: 'arbitrary', photosDir: photos }; next(); });
  app.use(createUploadsRouter({ fs, path, runtimeLifecycle: runtime, routes: ['upload'], service: {},
    uploadSinglePhoto: createUploadMiddleware(staging, { runtimeLifecycle: runtime }),
    explicitTerrariumId: () => 'arbitrary', rejectUnresolvedTerrariumUpload: () => false,
    isLikelyJpeg: () => true, resolveUploadTakenDate: async () => new Date('2026-03-01T00:00:00Z'),
    moveUploadWithoutOverwrite: (source, dir, filename) => {
      const target = path.join(dir, filename); fs.copyFileSync(source, target); return { path: target, filename };
    }, logger: { error: jest.fn() } }));
  const response = await request(app).post('/api/upload').attach('photo', original, 'photo.jpg');
  expect(response.status).toBe(200);
  expect(response.body.success).toBe(true);
  const stop = await runtime.shutdown('test');
  expect(stop.status).toBe(mode === 'transient' ? 'drained' : 'failed');
  if (mode === 'persistent') expect(stop.failures).toContain('upload:staging-cleanup');
  expect(fs.readdirSync(staging)).toHaveLength(mode === 'persistent' ? 1 : 0);
  expect(fs.readFileSync(path.join(photos, response.body.filename))).toEqual(original);
});

test('rejected first photo still counts towards the multipart file limit', async () => {
  const runtime = lifecycle(), staging = path.join(root, 'staging'), photos = path.join(root, 'photos');
  fs.mkdirSync(staging); fs.mkdirSync(photos);
  const app = express();
  app.use((req, res, next) => { req.tPaths = { terrariumId: 'arbitrary', photosDir: photos }; next(); });
  app.use(createUploadsRouter({ fs, path, runtimeLifecycle: runtime, routes: ['upload'], service: {},
    uploadSinglePhoto: createUploadMiddleware(staging, { runtimeLifecycle: runtime }),
    explicitTerrariumId: () => 'arbitrary', rejectUnresolvedTerrariumUpload: () => false,
    isLikelyJpeg: () => true, resolveUploadTakenDate: async () => new Date('2026-03-01T00:00:00Z'),
    moveUploadWithoutOverwrite: (source, dir, filename) => {
      const target = path.join(dir, filename); fs.copyFileSync(source, target); return { path: target, filename };
    }, logger: { error: jest.fn() } }));
  app.use((error, req, res, next) => res.status(400).json({ code: error.code }));
  const response = await request(app).post('/api/upload')
    .attach('photo', Buffer.from('not a JPEG'), { filename: 'bad.txt', contentType: 'text/plain' })
    .attach('photo', Buffer.from([255, 216, 255, 1]), { filename: 'good.jpg', contentType: 'image/jpeg' });
  expect(response.status).toBe(400);
  expect(response.body.code).toBe('LIMIT_FILE_COUNT');
  expect((await runtime.shutdown('test')).status).toBe('drained');
  expect(fs.readdirSync(photos)).toEqual([]);
  expect(fs.readdirSync(staging)).toEqual([]);
});

test('parser response and early callback cannot settle retained file work', async () => {
  const retained = gate(), req = new PassThrough(); req.headers = {};
  let done;
  const complete = jest.fn();
  const parsed = parseMultipart((input, res, callback) => {
    retainMultipartFile(input, retained.promise); done = callback;
  }, req, {}, complete);
  done(new Error('input failed'));
  await tick(); expect(complete).not.toHaveBeenCalled();
  retained.resolve(); await parsed;
  expect(complete).toHaveBeenCalledWith(expect.any(Error));
  expect(req.listenerCount('aborted')).toBe(0);
});

test.each(['response', 'callback-only'])('backup wrapper uses explicit completion, not %s lifetime', async mode => {
  const runtime = lifecycle(), finished = gate(), handler = jest.fn();
  const router = { post: jest.fn() }, res = { json: jest.fn() }, next = jest.fn();
  let callback;
  registerBackupOperation(router, 'post', '/upload', runtime, (req, response, proceed) => {
    callback = proceed;
    if (mode === 'response') { response.json({ error: 'parser' }); return finished.promise; }
  }, handler);
  const json = res.json;
  const operation = router.post.mock.calls[0][1]({}, res, next);
  expect(res.json).toBe(json);
  let drained = false;
  const stop = runtime.shutdown('test').then(result => { drained = true; return result; });
  await tick(); expect(drained).toBe(false);
  if (mode === 'response') finished.resolve();
  else callback();
  await operation;
  expect((await stop).status).toBe('drained');
  expect(handler).toHaveBeenCalledTimes(mode === 'response' ? 0 : 1);
});

test('photo parser uses the injected request runtime and retains rejected staging cleanup after disconnect', async () => {
  const runtime = lifecycle(), req = new PassThrough();
  const bytes = '--owned\r\nContent-Disposition: form-data; name="photo"; filename="photo.jpg"\r\nContent-Type: image/jpeg\r\n\r\nbytes\r\n--owned--\r\n';
  req.runtimeLifecycle = runtime;
  req.headers = { 'content-type': 'multipart/form-data; boundary=owned', 'content-length': Buffer.byteLength(bytes) };
  const parser = createUploadMiddleware(root), next = jest.fn();
  const parsed = parser(req, {}, next);
  req.end(bytes); await parsed;
  expect(next).toHaveBeenCalledTimes(1);
  expect(req.file.path).toBe(req.tempUploadPath);
  const unlink = fs.unlinkSync;
  jest.spyOn(fs, 'unlinkSync').mockImplementationOnce(() => { throw Object.assign(new Error('busy'), { code: 'EACCES' }); }).mockImplementation(unlink);
  req.cleanupTempUpload();
  expect(fs.existsSync(req.tempUploadPath)).toBe(true);
  expect((await runtime.shutdown('test')).status).toBe('drained');
  expect(fs.readdirSync(root)).toEqual([]);
});

test('adapter supports synchronous throw, non-stream injected parser, already aborted input and callback failure', async () => {
  const complete = jest.fn();
  await parseMultipart((input, res, done) => done(), {}, {}, complete);
  await parseMultipart(() => { throw new Error('setup'); }, {}, {}, complete);
  expect(complete).toHaveBeenCalledWith(expect.objectContaining({ message: 'setup' }));
  const req = new PassThrough(); req.aborted = true;
  await expect(parseMultipart((input, res, done) => input.on('finish', () => done()), req, {}, () => { throw new Error('response'); })).rejects.toThrow('response');
  expect(req.listenerCount('aborted')).toBe(0);
  expect(retainMultipartFile({}, Promise.resolve())).toBeInstanceOf(Promise);
  const throwing = new PassThrough();
  await parseMultipart(() => { throw new Error('stream setup'); }, throwing, {}, complete);
  expect(throwing.listenerCount('aborted')).toBe(0);
});

test('rejected retained work still waits for other descriptors and removes abort listeners', async () => {
  const held = gate(), req = new PassThrough(), complete = jest.fn();
  const parsed = parseMultipart((input, res, done) => {
    retainMultipartFile(input, Promise.reject(new Error('storage callback')));
    retainMultipartFile(input, held.promise);
    done();
  }, req, {}, complete);
  const failure = expect(parsed).rejects.toThrow('storage callback');
  await tick(); expect(req.listenerCount('aborted')).toBe(1);
  held.resolve(); await failure;
  expect(req.listenerCount('aborted')).toBe(0);
  expect(complete).not.toHaveBeenCalled();
});

test('cleanup retries exact owned targets, handles absence and registers once per runtime', async () => {
  const runtime = lifecycle(), unlink = jest.fn();
  const cleanup = createMultipartCleanup(unlink, 'cleanup');
  cleanup.register(); cleanup.register(runtime); cleanup.register(runtime);
  cleanup.cleanup();
  unlink.mockImplementationOnce(() => { throw Object.assign(new Error('absent'), { code: 'ENOENT' }); });
  expect(cleanup.cleanup('/absent')).toBeUndefined();
  expect((await runtime.shutdown('test')).status).toBe('drained');
  expect(unlink).toHaveBeenCalledTimes(1);
});
