'use strict';

// Focused proof that a `resident_reference` source is admitted under its own 50 MiB cap and
// never inherits the smaller 25 MiB upload cap. The shared thumbnail pipeline (cache, worker
// boundary, identity validator) is covered by tests/media-thumbnails.test.js.
const fs = require('fs');
const path = require('path');
const os = require('os');
const { EventEmitter } = require('events');
const { PassThrough, Readable } = require('stream');
const { createMediaThumbnails } = require('../lib/services/media-thumbnails');

const output = Buffer.from([255, 216, 255, 192, 0, 8, 8, 0, 40, 0, 80, 1, 255, 217]);
const MIB = 1024 * 1024;

function processFactory() {
  const spawn = jest.fn(() => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = jest.fn();
    child.stdin.on('data', () => {});
    child.stdin.on('finish', () => setImmediate(() => { child.stdout.write(output); child.emit('close', 0); }));
    return child;
  });
  return { spawn };
}

describe('resident_reference thumbnail input cap', () => {
  let root, cacheRoot, spawn, service;
  function source(bytes, extra = {}) {
    return { size: bytes.length, identity: { ino: 1 }, stream: Readable.from(bytes.length ? [bytes] : []),
      close: jest.fn(), verify: jest.fn(() => true), ...extra };
  }
  function request(extra = {}) {
    return service.getThumbnail({ scopeKey: 'real:arbitrary-enclosure', sourceKind: 'resident_reference',
      variant: 'overview', source: source(Buffer.from('verified')), ...extra });
  }
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'resident-cap-'));
    cacheRoot = path.join(root, 'cache');
    spawn = processFactory().spawn;
    service = createMediaThumbnails({ fs, path, cacheRoot, spawn, now: () => Date.now() });
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test('selects the resident cap independently of the upload cap', async () => {
    service = createMediaThumbnails({ fs, path, cacheRoot, spawn, now: () => Date.now(),
      limits: { uploadBytes: 64, cameraBytes: 64 } });
    const resident = await request({ source: source(Buffer.alloc(64)) });
    expect(resident.state).toBe('created');
    const upload = await request({ sourceKind: 'upload', source: source(Buffer.alloc(65)) });
    expect(upload.state).toBe('rejected');
  });

  test('accepts a 26 MiB source and rejects anything above 50 MiB', async () => {
    const accepted = await request({ source: source(Buffer.alloc(26 * MIB, 1)) });
    expect(accepted.state).toBe('created');
    const oversized = await request({ source: source(Buffer.alloc(0), { size: 50 * MIB + 1 }) });
    expect(oversized.state).toBe('rejected');
  }, 30000);
});
