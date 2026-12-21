'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const request = require('supertest');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { createTimelapseRouter } = require('../routes/timelapse');
const { createTimelapseService } = require('../lib/services/timelapse');
const { createStorageError } = require('../lib/timelapse-storage-budget');
const { closeEncodeSuccess } = require('./helpers/timelapse-encoding-fixtures');

const tick = () => new Promise(resolve => setImmediate(resolve));
const diagnostic = (reason = 'reserve', target = 'scratch', stage = 'selection') => ({
  target, stage, reason, availableBytes: 1024, reserveBytes: 1000,
  requestedBytes: 100, reservedBytes: 0, limitBytes: 4000
});
let root, output, state, deps, child, client, cleanup;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'timelapse-storage-http-'));
  output = path.join(root, 'timelapse.mp4');
  fs.writeFileSync(output, 'previous video');
  state = { status: 'idle', outputPath: output, videoUrl: '/previous.mp4' };
  child = new EventEmitter();
  child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = jest.fn();
  cleanup = jest.fn();
  const helpers = createTimelapseService({ fs, path });
  deps = {
    fs: { ...fs }, path, spawn: jest.fn(() => child), checkOutputStorage: jest.fn(),
    createScratchDirectory: () => fs.mkdtempSync(path.join(root, 'concat-')),
    timelapseOutputFps: 30, allPhotosFrameDurationSeconds: 0.1,
    timelapseHdScaleFilter: 'scale=1920:-2',
    prepareRenderFrames: jest.fn(async () => ({
      photos: ['/one.jpg', '/two.jpg'], encodingPhotos: ['/stage/one.jpg', '/stage/two.jpg'],
      quality: { included: 2 }, cleanup
    })),
    selectRenderFrames: jest.fn(async () => ({ photos: ['/one.jpg'], quality: {} })),
    timelapseImageUrl: () => '/poster.jpg', parseClockToMinutes: helpers.parseClockToMinutes,
    buildFfmpegConcatList: helpers.buildFfmpegConcatList,
    getRenderState: () => state, findLatestGeneratedTimelapseVideo: () => null,
    getTerrariumTimelapseVideoPath: jest.fn((_, filename = 'timelapse.mp4') => path.join(root, filename)),
    getTerrariumTimelapseVideoUrl: () => '/new.mp4',
    dateFactory: () => new Date('2026-06-18T12:00:00Z'),
    logger: { log: jest.fn(), error: jest.fn() }
  };
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.tPaths = { terrariumId: req.query.terrarium || 'arbitrary', terrarium: { camera_prefix: 'North' } };
    next();
  });
  app.use(createTimelapseRouter(deps));
  client = request(app);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

test('a storage failure is attempt-scoped, sanitized and leaves the previous video usable', async () => {
  const storage = { ...diagnostic(), privatePath: '/secret', fits: true, requestedBytes: Infinity };
  deps.prepareRenderFrames.mockRejectedValueOnce(Object.assign(new Error('/secret'), {
    code: 'TIMELAPSE_STAGING_SPACE', storage
  }));
  await client.post('/api/timelapse/render').send({});
  const status = await client.get('/api/timelapse/render-status');
  expect(status.body.storage).toEqual({ ...diagnostic(), requestedBytes: null });
  expect(status.body.status).toBe('error');
  expect(status.body.videoExists).toBe(true);
  expect(status.body.error).not.toContain('/secret');
  expect(JSON.stringify(status.body.storage)).not.toContain('/secret');
  expect(fs.readFileSync(output, 'utf8')).toBe('previous video');
  expect(deps.spawn).not.toHaveBeenCalled();
});

test('output space falling after preparation blocks FFmpeg and removes both owned scratch and staged frames', async () => {
  deps.checkOutputStorage.mockImplementation(() => { throw createStorageError(diagnostic('reserve', 'output', 'encoding')); });
  await client.post('/api/timelapse/render').send({});
  const status = await client.get('/api/timelapse/render-status');
  expect(deps.checkOutputStorage).toHaveBeenCalledWith(output);
  expect(deps.spawn).not.toHaveBeenCalled();
  expect(status.body.storage).toMatchObject({ target: 'output', stage: 'encoding', reason: 'reserve' });
  expect(cleanup).toHaveBeenCalledTimes(1);
  expect(fs.readdirSync(root)).toEqual(['timelapse.mp4']);
  expect(fs.readFileSync(output, 'utf8')).toBe('previous video');
});

test.each(['ENOSPC', 'EDQUOT'])('concat-list %s is classified as scratch and its directory is not leaked', async code => {
  deps.fs.writeFileSync = () => { throw Object.assign(new Error('/private'), { code }); };
  await client.post('/api/timelapse/render').send({});
  const status = await client.get('/api/timelapse/render-status');
  expect(status.body.storage).toMatchObject({ target: 'scratch', stage: 'encoding', reason: code.toLowerCase() });
  expect(deps.spawn).not.toHaveBeenCalled();
  expect(cleanup).toHaveBeenCalledTimes(1);
  expect(fs.readdirSync(root)).toEqual(['timelapse.mp4']);
  expect(fs.readFileSync(output, 'utf8')).toBe('previous video');
});

test('actual output-directory quota failure is distinguished from scratch pressure', async () => {
  deps.getTerrariumTimelapseVideoPath.mockImplementation(() => path.join(root, 'new-output', 'timelapse.mp4'));
  deps.fs.mkdirSync = () => { throw Object.assign(new Error('/private'), { code: 'EDQUOT' }); };
  await client.post('/api/timelapse/render').send({ output: 'dated' });
  const status = await client.get('/api/timelapse/render-status');
  expect(status.body.storage).toMatchObject({ target: 'output', reason: 'edquot' });
  expect(deps.spawn).not.toHaveBeenCalled();
  expect(fs.readdirSync(root)).toEqual(['timelapse.mp4']);
  expect(fs.readFileSync(output, 'utf8')).toBe('previous video');
});

test('arbitrary FFmpeg failure is not relabeled as an observed filesystem errno', async () => {
  await client.post('/api/timelapse/render').send({});
  child.stderr.write('ENOSPC /private');
  child.emit('close', 1); await tick();
  expect(state.status).toBe('error');
  expect((await client.get('/api/timelapse/render-status')).body.storage).toBeNull();
  expect(state.error).not.toContain('/private');
  expect(fs.readFileSync(output, 'utf8')).toBe('previous video');
});

test('new attempts and cancellation clear diagnostics without changing the previous video', async () => {
  state.storage = diagnostic();
  await client.post('/api/timelapse/render').send({});
  expect(state.storage).toBeNull();
  state.storage = diagnostic();
  await client.post('/api/timelapse/cancel').send({ renderId: state.renderId }).expect(200);
  child.emit('close', 1); await tick();
  expect(state.storage).toBeNull();
  expect(state.status).toBe('idle');
  expect(fs.readFileSync(output, 'utf8')).toBe('previous video');
});

test('a failed cleanup after publication discloses cleanup, not a claim that the old video was retained', async () => {
  cleanup.mockImplementationOnce(() => { throw new Error('/private'); });
  await client.post('/api/timelapse/render').send({});
  const args = deps.spawn.mock.calls[0][1];
  fs.writeFileSync(args[args.length - 1], 'verified encoded fixture');
  closeEncodeSuccess(child, deps.spawn);
  await tick();
  const status = await client.get('/api/timelapse/render-status');
  expect(status.body.status).toBe('error');
  expect(status.body.storage).toMatchObject({ reason: 'cleanup_pending', stage: 'cleanup' });
  expect(status.body.error).not.toContain('previous');
  expect(fs.readFileSync(output, 'utf8')).not.toBe('previous video');
  expect(state.renderPublished).toBe(true);
});

test('failed concat cleanup holds its scoped retry handle and refuses replacement until cleanup succeeds', async () => {
  deps.fs.rmSync = jest.fn().mockImplementation(() => { throw new Error('/private'); });
  await client.post('/api/timelapse/render').send({});
  child.emit('close', 1); await tick();
  expect(state.storage).toMatchObject({ reason: 'cleanup_pending' });
  const refused = await client.post('/api/timelapse/render').send({});
  expect(refused.status).toBe(503);
  expect(refused.body.storage).toMatchObject({ reason: 'cleanup_pending' });
  expect(deps.prepareRenderFrames).toHaveBeenCalledTimes(1);
  deps.fs.rmSync.mockImplementation(fs.rmSync);
  await client.post('/api/timelapse/render').send({});
  expect(deps.prepareRenderFrames).toHaveBeenCalledTimes(2);
  expect(state.storage).toBeNull();
  child.emit('close', 1); await tick();
});

test('legacy errors and non-error render statuses never invent a storage diagnosis', async () => {
  state.storage = diagnostic();
  expect((await client.get('/api/timelapse/render-status')).body.storage).toBeNull();
  deps.prepareRenderFrames.mockRejectedValue(new Error('generic'));
  await client.post('/api/timelapse/render').send({});
  expect((await client.get('/api/timelapse/render-status')).body.storage).toBeNull();
});
