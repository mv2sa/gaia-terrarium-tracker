'use strict';

const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');
const { createImagesRouter } = require('../routes/images');
const {
  cameraOwnersFromRegistry,
  cameraFrameOwnershipValidation
} = require('../lib/camera-filename');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'routes-images-camera-ownership-'));
const timelapseDir = path.join(root, 'timelapse');

function inside(candidate, directory) {
  const resolved = path.resolve(candidate);
  const parent = path.resolve(directory);
  return resolved === parent || resolved.startsWith(parent + path.sep);
}

function writeFrame(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
}

function deps(registry, overrides = {}) {
  return {
    fs,
    path,
    timelapseDir,
    pathInsideDir: inside,
    loadRegistry: jest.fn(() => registry),
    cameraOwnersFromRegistry,
    cameraFrameOwnershipValidation,
    safeUploadedFilename: jest.fn(() => null),
    safeResidentId: jest.fn(() => null),
    normalizeResidentPhotoSlot: jest.fn(value => value),
    safeResidentReferencePhotoPath: jest.fn(() => null),
    ...overrides
  };
}

function mounted(router, terrariumId = 'arbitrary-north') {
  const app = express();
  app.use((req, _res, next) => {
    req.tPaths = { terrariumId };
    next();
  });
  app.use(router);
  return request(app);
}

beforeEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(timelapseDir, { recursive: true });
});

afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

test('serves only the exact current registry owner under explicit arbitrary scope', async () => {
  writeFrame(path.join(timelapseDir, 'north_20260713120000.jpg'));
  const registry = {
    terrariums: [
      { id: 'arbitrary-north', has_camera: true, camera_prefix: 'north' },
      { id: 'arbitrary-south', has_camera: true, camera_prefix: 'south' }
    ]
  };
  const response = await mounted(createImagesRouter(deps(registry)))
    .get('/api/images/timelapse/north_20260713120000.jpg?terrarium=arbitrary-north');

  expect(response.status).toBe(200);
  expect(response.body).toEqual(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  expect(response.headers['content-type']).toBe('image/jpeg');
  expect(response.headers['content-length']).toBe('4');
  expect(fs.readFileSync(path.join(timelapseDir, 'north_20260713120000.jpg'))).toEqual(response.body);
});

test('returns structured scope and ownership failures without static fallback', async () => {
  for (const name of [
    'north_20260713120000.jpg',
    'south_20260713120000.jpg',
    'unknown_20260713120000.jpg',
    'not-a-frame.jpg'
  ]) writeFrame(path.join(timelapseDir, name));
  const registry = {
    terrariums: [
      { id: 'arbitrary-north', has_camera: true, camera_prefix: 'north' },
      { id: 'arbitrary-south', has_camera: true, camera_prefix: 'south' }
    ]
  };
  const agent = mounted(createImagesRouter(deps(registry)));

  expect((await agent.get('/api/images/timelapse/north_20260713120000.jpg')).body)
    .toMatchObject({ code: 'TERRARIUM_SCOPE_REQUIRED' });
  expect((await agent.get('/api/images/timelapse/north_20260713120000.jpg?terrarium=unknown')).status).toBe(400);
  expect((await mounted(createImagesRouter(deps(registry)), 'unknown')
    .get('/api/images/timelapse/north_20260713120000.jpg?terrarium=unknown')).body)
    .toMatchObject({ code: 'CAMERA_FRAME_OWNERSHIP_REQUIRED' });
  expect((await agent.get('/api/images/timelapse/south_20260713120000.jpg?terrarium=arbitrary-north')).body)
    .toMatchObject({ code: 'CAMERA_FRAME_OWNERSHIP_REQUIRED', camera_status: { status: 'other_camera' } });
  expect((await agent.get('/api/images/timelapse/unknown_20260713120000.jpg?terrarium=arbitrary-north')).body)
    .toMatchObject({ code: 'CAMERA_FRAME_OWNERSHIP_REQUIRED', camera_status: { status: 'unowned' } });
  expect((await agent.get('/api/images/timelapse/not-a-frame.jpg?terrarium=arbitrary-north')).body)
    .toMatchObject({ code: 'CAMERA_FRAME_OWNERSHIP_REQUIRED', camera_status: { status: 'invalid_filename' } });

  registry.terrariums[1].camera_prefix = 'NORTH';
  expect((await agent.get('/api/images/timelapse/north_20260713120000.jpg?terrarium=arbitrary-north')).body)
    .toMatchObject({
      code: 'CAMERA_FRAME_OWNERSHIP_REQUIRED',
      camera_status: { status: 'ambiguous_configuration' }
    });
});

test('rejects missing, directory, traversal, symlink, and filesystem-error paths', async () => {
  const registry = {
    terrariums: [{ id: 'arbitrary-north', has_camera: true, camera_prefix: 'north' }]
  };
  fs.mkdirSync(path.join(timelapseDir, 'north_20260713130000.jpg'));
  writeFrame(path.join(root, 'north_20260713140000.jpg'));
  fs.symlinkSync(
    path.join(root, 'north_20260713140000.jpg'),
    path.join(timelapseDir, 'north_20260713140000.jpg')
  );
  const agent = mounted(createImagesRouter(deps(registry)));

  expect((await agent.get('/api/images/timelapse/missing.jpg?terrarium=arbitrary-north')).body)
    .toMatchObject({ code: 'CAMERA_MEDIA_NOT_FOUND' });
  expect((await agent.get('/api/images/timelapse/north_20260713130000.jpg?terrarium=arbitrary-north')).body)
    .toMatchObject({ code: 'INVALID_CAMERA_MEDIA_PATH' });
  expect((await agent.get('/api/images/timelapse/north_20260713140000.jpg?terrarium=arbitrary-north')).body)
    .toMatchObject({ code: 'INVALID_CAMERA_MEDIA_PATH' });
  expect((await agent.get('/api/images/timelapse/%2e%2e%2fnorth_20260713140000.jpg?terrarium=arbitrary-north')).status)
    .not.toBe(200);

  const deniedFs = {
    ...fs,
    lstatSync() {
      const error = new Error('denied');
      error.code = 'EACCES';
      throw error;
    }
  };
  const denied = mounted(createImagesRouter(deps(registry, { fs: deniedFs })));
  expect((await denied.get('/api/images/timelapse/anything.jpg?terrarium=arbitrary-north')).body)
    .toMatchObject({ code: 'INVALID_CAMERA_MEDIA_PATH' });
});

test('camera descriptors remain scoped when the verified parent is substituted', async () => {
  const name = 'north_20260713120000.jpg';
  const directory = path.join(timelapseDir, 'day');
  writeFrame(path.join(directory, name));
  const registry = { terrariums: [{ id: 'arbitrary-north', has_camera: true, camera_prefix: 'north' }] };
  const fakeFs = { ...fs, fstatSync(fd) {
    const stat = fs.fstatSync(fd);
    fs.renameSync(directory, `${directory}-old`);
    fs.symlinkSync(root, directory);
    fs.writeFileSync(path.join(root, name), 'foreign');
    return stat;
  } };
  const response = await mounted(createImagesRouter(deps(registry, { fs: fakeFs })))
    .get(`/api/images/timelapse/day/${name}?terrarium=arbitrary-north`);
  expect(response.status).toBe(200);
  expect(response.body).toEqual(Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
});

test('camera HEAD and conditional GET validate ownership/source without reads; ranges use verified bytes', async () => {
  const name = 'north_20260713120000.jpg';
  const filename = path.join(timelapseDir, name);
  writeFrame(filename);
  const registry = { terrariums: [{ id: 'arbitrary-north', has_camera: true, camera_prefix: 'north' }] };
  const createReadStream = jest.fn((...args) => fs.createReadStream(...args));
  const agent = mounted(createImagesRouter(deps(registry, { fs: { ...fs, createReadStream } })));
  const url = `/api/images/timelapse/${name}?terrarium=arbitrary-north`;
  const metadata = await agent.head(url);
  expect(metadata.status).toBe(200);
  expect(metadata.headers['content-length']).toBe('4');
  expect((await agent.get(url).set('If-None-Match', metadata.headers.etag)).status).toBe(304);
  registry.terrariums[0].camera_prefix = 'changed';
  expect((await agent.head(url)).status).not.toBe(200);
  expect((await agent.get(url).set('If-None-Match', metadata.headers.etag)).body.code)
    .toBe('CAMERA_FRAME_OWNERSHIP_REQUIRED');
  registry.terrariums[0].camera_prefix = 'north';
  fs.renameSync(filename, `${filename}-old`);
  fs.symlinkSync(`${filename}-old`, filename);
  expect((await agent.get(url).set('If-None-Match', metadata.headers.etag)).status).toBe(400);
  expect((await agent.head(url)).status).toBe(400);
  expect(createReadStream).not.toHaveBeenCalled();
  fs.unlinkSync(filename); fs.renameSync(`${filename}-old`, filename);
  const partial = await agent.get(url).set('Range', 'bytes=1-2');
  expect(partial.status).toBe(206);
  expect(partial.headers['content-range']).toBe('bytes 1-2/4');
  expect(partial.body).toEqual(Buffer.from([0xd8, 0xff]));
});

test('rejects camera root and ancestor symlinks, malformed paths, and missing intermediate directories', async () => {
  const registry = { terrariums: [{ id: 'arbitrary-north', has_camera: true, camera_prefix: 'north' }] };
  const agent = mounted(createImagesRouter(deps(registry)));
  for (const relative of ['%2Fetc%2Fpasswd', 'day%5Cnorth.jpg', 'day%00north.jpg', 'day%2F..%2Fnorth.jpg', 'day//north.jpg', '']) {
    const response = await agent.get(`/api/images/timelapse/${relative}?terrarium=arbitrary-north`);
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('INVALID_CAMERA_MEDIA_PATH');
  }
  writeFrame(path.join(timelapseDir, 'file'));
  expect((await agent.get('/api/images/timelapse/file/north.jpg?terrarium=arbitrary-north')).status).toBe(404);
  fs.renameSync(timelapseDir, path.join(root, 'old'));
  fs.symlinkSync(path.join(root, 'old'), timelapseDir);
  expect((await agent.get('/api/images/timelapse/file?terrarium=arbitrary-north')).status).toBe(400);
});
