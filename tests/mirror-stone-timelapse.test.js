'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const express = require('express');
const request = require('supertest');
const { createTerrariumsService } = require('../lib/services/terrariums');
const { createTimelapseService } = require('../lib/services/timelapse');
const { generatedTimelapseFilename } = require('../lib/timelapse-video-artifacts');
const { createTimelapseRouter } = require('../routes/timelapse');
const { closeEncodeSuccess, createMarkerSources, decodeFrame, decodeVideoFrames, hashFiles } = require('./helpers/timelapse-encoding-fixtures');

const tick = () => new Promise(resolve => setImmediate(resolve));
let root;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'render-removal-')); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function fixture(overrides = {}) {
  const renderStates = new Map();
  const state = { status: 'idle' };
  renderStates.set('east', state);
  const registry = { terrariums: [{ id: 'east' }, { id: 'west' }] };
  const output = path.join(root, 'generated');
  const shared = { fs, path, renderStates, getTerrariumTimelapseOutputDir: () => output,
    logger: { error: jest.fn(), log: jest.fn() } };
  const terrariums = createTerrariumsService({ ...shared, notesDir: root,
    loadRegistry: () => registry, getRegistryTerrariums: r => r.terrariums, isReferenceZone: () => false,
    mutateRegistryDurablySync: fn => Object.assign(registry, fn(registry)) });
  let child, instant = '2026-12-02T23:59:59.900Z';
  const spawn = jest.fn(() => {
    child = Object.assign(new EventEmitter(), { kill: jest.fn(), stdout: new PassThrough(), stderr: new PassThrough() });
    return child;
  });
  const getTerrariumTimelapseVideoUrl = (_, name) => `/videos/${name}`;
  const getTerrariumTimelapseVideoPath = (_, name = 'timelapse.mp4') => path.join(output, name);
  const service = createTimelapseService({ ...shared,
    resolveTerrarium: id => registry.terrariums.find(t => t.id === id) || registry.terrariums[0],
    getTerrariumTimelapseVideoUrl, getTerrariumTimelapseVideoPath, pathInsideDir: () => true });
  const cleanup = jest.fn();
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.tPaths = { terrariumId: 'east' }; next(); });
  const loadRegistry = jest.fn(() => registry);
  app.use(createTimelapseRouter({ ...shared, ...service, spawn, loadRegistry,
    dateFactory: () => new Date(instant), getTerrariumTimelapseVideoUrl,
    allPhotosFrameDurationSeconds: 0.1, timelapseOutputFps: 30, timelapseHdScaleFilter: 'scale=1920:-2',
    getTerrariumTimelapseVideoPath,
    createScratchDirectory: () => fs.mkdtempSync(path.join(root, 'scratch-')),
    timelapseImageUrl: () => '/image/east',
    prepareRenderFrames: async () => ({ photos: ['input.jpg'], encodingPhotos: ['stage.jpg'], cleanup }),
    ...overrides
  }));
  const client = request(app);
  return { output, client, state, service, cleanup, loadRegistry, spawn, setTime: date => { instant = date; },
    remove: () => terrariums.deleteTerrarium('east', { preserveData: false }),
    start: (body = {}) => client.post('/api/timelapse/render').send(body),
    status: async () => (await client.get('/api/timelapse/render-status')).body,
    cancel: () => client.post('/api/timelapse/cancel').send({ renderId: state.renderId }),
    complete: async bytes => {
      fs.writeFileSync(spawn.mock.calls.at(-1)[1].at(-1), bytes);
      closeEncodeSuccess(child, spawn);
      await tick();
    } };
}

test('both same-day synthetic selections decode independently and leave originals intact', async () => {
  const { jpeg } = createMarkerSources(path.join(root, 'markers'), 2);
  const before = hashFiles(jpeg);
  let job;
  const f = fixture({
    spawn: require('node:child_process').spawn,
    runtimeLifecycle: { isAccepting: () => true, registerCancellation: jest.fn(), registerResource: jest.fn(),
      run: (_, work) => { job = work(); return job; } },
    prepareRenderFrames: async (_, options) => {
      const photos = [jpeg[options.mode === 'all' ? 0 : 1]];
      return { photos, encodingPhotos: photos };
    }
  });
  const clips = [];
  for (const mode of ['all', 'daily-best']) {
    const result = await f.start({ output: 'dated', mode });
    await job;
    expect(f.state.status).toBe('idle');
    clips.push(path.join(f.output, path.basename(result.body.videoUrl)));
  }
  expect(clips.map(file => decodeFrame(decodeVideoFrames(file)[0]).id)).toEqual([0, 1]);
  expect(hashFiles(jpeg)).toEqual(before);
}, 30000);

test('listing and removal share the same generated video names and exclude unpublished and unrelated files', async () => {
  const f = fixture();
  const clips = ['timelapse.mp4', 'timelapse_2026-12-02.mp4', 'timelapse_2026-12-02_2.mp4'];
  const other = ['timelapse_.mp4', 'timelapse.mp4.tmp', 'other.mp4', 'timelapse_2.mp4.part'];
  fs.mkdirSync(f.output);
  for (const name of [...clips, ...other]) fs.writeFileSync(path.join(f.output, name), 'saved');
  expect([...clips, ...other].filter(generatedTimelapseFilename)).toEqual(clips);
  expect((await f.client.get('/api/timelapse/videos')).body.videos.map(video => video.filename).sort()).toEqual(clips);
  for (const name of other) {
    await f.client.delete(`/api/timelapse/videos/${name}`).send({ version: 'f'.repeat(64) }).expect(400);
    expect(fs.readFileSync(path.join(f.output, name), 'utf8')).toBe('saved');
  }
});

test('a stale service lookup cannot select the default enclosure’s clips or render state', () => {
  const f = fixture();
  fs.mkdirSync(f.output, { recursive: true });
  const saved = path.join(f.output, 'timelapse.mp4');
  fs.writeFileSync(saved, 'east');
  expect(f.service.findLatestGeneratedTimelapseVideo('missing')).toBeNull();
  expect(f.service.listGeneratedTimelapseVideos('missing')).toEqual([]);
  expect(() => f.service.getRenderState('missing')).toThrow(expect.objectContaining({ code: 'TERRARIUM_NOT_FOUND' }));
  expect(() => f.service.deleteGeneratedTimelapseVideo('missing', 'timelapse.mp4')).toThrow(expect.objectContaining({ code: 'TIMELAPSE_NOT_FOUND' }));
  expect(fs.readFileSync(saved, 'utf8')).toBe('east');
});

test('a stale scoped request after registry removal cannot start a worker or use another enclosure', async () => {
  const f = fixture();
  expect(f.remove().body.removed).toBe('east');
  expect((await f.start()).status).toBe(404);
  expect((await f.client.delete('/api/timelapse/videos/timelapse.mp4')).status).toBe(404);
  for (const response of await Promise.all([
    f.client.delete('/api/timelapse/quality-cache?terrarium=east'),
    f.client.get('/api/timelapse-candidates/ffmpeg-list'),
    f.client.get('/api/timelapse/render-status'),
    f.client.get('/api/timelapse/videos'),
    f.cancel()
  ])) {
    expect(response.status).toBe(404);
    expect(response.body.code).toBe('TERRARIUM_NOT_FOUND');
  }
  f.loadRegistry.mockImplementationOnce(() => { throw new Error('unreadable'); });
  expect((await f.start()).status).toBe(503);
  expect(f.loadRegistry).toHaveBeenCalledWith({ strict: true });
  expect(f.spawn).not.toHaveBeenCalled();
  expect(fs.existsSync(f.output)).toBe(false);
});

test.each(['changed', 'missing'])('a %s file during listing cannot authorize a deletion', async change => {
  const filename = 'timelapse.mp4';
  const stale = { filename, size: 5, mtimeMs: 1 };
  const remove = jest.fn();
  const f = fixture({ listGeneratedTimelapseVideos: () => [stale], deleteGeneratedTimelapseVideo: remove });
  fs.mkdirSync(f.output, { recursive: true });
  const file = path.join(f.output, filename);
  if (change === 'changed') fs.writeFileSync(file, 'replacement');
  const response = await f.client.get('/api/timelapse/videos');
  expect(response.body.videos).toEqual([{ ...stale, version: null }]);
  expect((await f.client.delete(`/api/timelapse/videos/${filename}`).send({ version: 'a'.repeat(64) })).status).toBe(409);
  expect(remove).not.toHaveBeenCalled();
});

test('postpublication cleanup and admission for retry both keep the enclosure busy', async () => {
  const f = fixture();
  const finish = Promise.withResolvers();
  f.cleanup.mockImplementationOnce(() => finish.promise);
  await f.start();
  await f.complete('published');
  expect(f.state.status).toBe('idle');
  expect(f.remove().status).toBe(409);
  expect((await f.client.delete('/api/timelapse/videos/timelapse.mp4')).status).toBe(409);
  expect(await f.status()).toMatchObject({ status: 'rendering', phase: 'cleanup' });
  finish.reject(new Error('busy'));
  await tick();
  const retry = Promise.withResolvers();
  const entered = Promise.withResolvers();
  f.cleanup.mockImplementationOnce(() => { entered.resolve(); return retry.promise; });
  const start = f.start().then(res => res.status);
  await entered.promise;
  try {
    expect(f.remove().status).toBe(409);
    expect((await f.cancel()).body.message).toMatch(/cancelling/i);
  } finally { retry.resolve(); }
  expect(await start).toBe(409);
  expect(f.remove().body.removed).toBe('east');
});

test('missing, empty and stale render identities leave the active job running', async () => {
  const f = fixture();
  await f.start();
  const { renderId } = await f.status();
  expect(renderId).toEqual(expect.any(String));
  for (const value of [undefined, null, '', '  ', 1, 'previous']) {
    const result = await f.client.post('/api/timelapse/cancel').send({ renderId: value });
    expect(result.status).toBe(409);
    expect((await f.status()).renderId).toBe(renderId);
  }
  await f.complete('kept');
  expect(fs.readFileSync(path.join(f.output, 'timelapse.mp4'), 'utf8')).toBe('kept');
});

test('a cancellation bound to an older job cannot abort its successor', async () => {
  const f = fixture();
  await f.start();
  const { renderId } = await f.status();
  await f.complete('prior');
  await f.start();
  const result = await f.client.post('/api/timelapse/cancel').send({ renderId });
  expect(result.status).toBe(409);
  await f.complete('current');
  expect(fs.readFileSync(path.join(f.output, 'timelapse.mp4'), 'utf8')).toBe('current');
});

test('each dated render survives repeated instants and both UTC and local midnight', async () => {
  const f = fixture();
  let firstRender;
  const saved = [];
  for (const [index, date] of ['2026-12-02T15:59:59.900-08:00', '2026-12-02T23:59:59.900Z',
    '2026-12-03T00:00:00.100Z', '2026-12-03T00:00:00.000-08:00'].entries()) {
    f.setTime(date);
    const result = await f.start({ output: 'dated', mode: index % 2 ? 'all' : 'daily-best' });
    const filename = path.basename(result.body.videoUrl);
    expect(saved).not.toContain(filename);
    saved.push(filename);
    await f.complete(`video ${index}`);
    expect((await f.client.get('/api/timelapse/videos')).body.videos.map(video => video.filename).sort()).toEqual([...saved].sort());
    if (index === 0) firstRender = await f.status();
  }
  expect(firstRender).toMatchObject({ videoDownscaleHd: false, posterUrl: '/image/east' });
  expect(saved.map(name => fs.readFileSync(path.join(f.output, name), 'utf8'))).toEqual(['video 0', 'video 1', 'video 2', 'video 3']);
  expect((await f.client.get('/api/timelapse/videos')).body.videos).toHaveLength(4);
});

test('publication refuses an intervening dated file without replacing its bytes', async () => {
  const f = fixture();
  const result = await f.start({ output: 'dated' });
  const target = path.join(f.output, path.basename(result.body.videoUrl));
  fs.writeFileSync(target, 'existing');
  await f.complete('new');
  expect(fs.readFileSync(target, 'utf8')).toBe('existing');
  expect(await f.status()).toMatchObject({ status: 'error', error: expect.stringMatching(/already exists/i) });
});

test.each(['EPERM', 'EOPNOTSUPP', 'EXDEV', 'ENOSPC', 'EDQUOT'])('dated publication keeps prior videos and explains %s', async code => {
  const f = fixture({ fs: { ...fs, linkSync() { throw Object.assign(new Error('private location'), { code }); } } });
  await f.start();
  await f.complete('existing');
  await f.start({ output: 'dated' });
  await f.complete('new');
  const status = await f.status();
  expect(status.status).toBe('error');
  expect(status.error).toMatch(({ ENOSPC: /space/i, EDQUOT: /quota/i })[code] || /hard links/i);
  expect(status.error).not.toContain('private location');
  expect(fs.readdirSync(f.output)).toEqual(['timelapse.mp4']);
  expect(fs.readFileSync(path.join(f.output, 'timelapse.mp4'), 'utf8')).toBe('existing');
});

test('removal and retry wait through cancellation and staging cleanup; no late publication', async () => {
  const f = fixture();
  await f.start();
  await f.complete('prior');
  let release;
  f.cleanup.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  await f.start({ downscaleHd: true });
  expect(f.remove().status).toBe(409);
  expect((await f.cancel()).body.message).toMatch(/cancelling/i);
  await f.complete('late');
  expect(await f.status()).toMatchObject({ status: 'rendering', phase: 'cancelling' });
  expect((await f.start()).status).toBe(409);
  expect(f.remove().status).toBe(409);
  release();
  await tick();
  expect(await f.status()).toMatchObject({ status: 'idle', action: 'Generation cancelled.', posterUrl: null, videoDownscaleHd: null });
  expect(fs.readFileSync(path.join(f.output, 'timelapse.mp4'), 'utf8')).toBe('prior');
  expect(f.remove().body.removed).toBe('east');
  await tick();
  expect(fs.existsSync(f.output)).toBe(false);
});

test('cleanup failure supersedes cancellation, keeping removal blocked until cleanup succeeds', async () => {
  const f = fixture();
  f.cleanup.mockRejectedValueOnce(new Error('busy'));
  await f.start();
  await f.cancel();
  await f.complete('late');
  expect(await f.status()).toMatchObject({ status: 'error', errorCode: 'TIMELAPSE_CLEANUP_PENDING', action: null });
  expect(f.remove().status).toBe(409);
  await f.start();
  await f.complete('retry');
  expect(f.remove().body.removed).toBe('east');
});

test('a replacement loses poster and HD attribution and cannot be deleted by an old selection', async () => {
  const f = fixture();
  await f.start({ downscaleHd: true });
  await f.complete('first');
  expect(await f.status()).toMatchObject({ posterUrl: '/image/east', videoDownscaleHd: true });
  const [original] = (await f.client.get('/api/timelapse/videos')).body.videos;
  fs.writeFileSync(path.join(f.output, original.filename), 'replacement');
  expect(await f.status()).toMatchObject({ posterUrl: null, videoDownscaleHd: null });
  const url = `/api/timelapse/videos/${original.filename}`;
  for (const version of [undefined, null, '', false, original.version]) {
    expect((await f.client.delete(url).send({ version })).status).toBe(409);
    expect(fs.readFileSync(path.join(f.output, original.filename), 'utf8')).toBe('replacement');
  }
  const [latest] = (await f.client.get('/api/timelapse/videos')).body.videos;
  expect((await f.client.delete(url).send({ version: latest.version })).status).toBe(200);
  expect((await f.status()).videoExists).toBe(false);
});
