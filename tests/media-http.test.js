'use strict';

const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');
const { createMediaOriginals } = require('../lib/media-originals');
const { sendMediaOriginal } = require('../lib/media-http');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'media-http-'));
const file = path.join(root, 'original.jpg');
const bytes = Buffer.from([255, 216, 255, 0, 1, 2, 3, 4, 255, 217]);
const modified = 'Mon, 07 Sep 2026 10:00:00 GMT';

function fixture(overrides = {}) {
  const createReadStream = jest.fn((...args) => fs.createReadStream(...args));
  const media = createMediaOriginals({ fs: { ...fs, createReadStream, ...overrides }, path });
  const originals = [];
  const app = express();
  app.get('/original', (req, res) => {
    const original = media.open({ root, relativePath: 'original.jpg', lazy: true });
    originals.push(original);
    sendMediaOriginal(req, res, original);
  });
  return { client: request(app), createReadStream, originals };
}

beforeEach(() => {
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(file, bytes);
  fs.utimesSync(file, new Date(modified), new Date(modified));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

test('GET has stable private validators, original bytes and byte-range support', async () => {
  const { client } = fixture();
  const first = await client.get('/original');
  const second = await client.get('/original');
  expect(first.status).toBe(200);
  expect(first.body).toEqual(bytes);
  expect(second.headers.etag).toBe(first.headers.etag);
  expect(first.headers).toMatchObject({ 'cache-control': 'private, no-cache', 'accept-ranges': 'bytes',
    'last-modified': modified, 'content-type': 'image/jpeg', 'content-length': '10' });
  expect(first.headers.etag).toMatch(/^W\/"[\w.-]+"$/);
  expect(fs.readFileSync(file)).toEqual(bytes);
});

test('HEAD ignores Range and closes verified descriptors without reads', async () => {
  const { client, createReadStream, originals } = fixture();
  const response = await client.head('/original').set('Range', 'bytes=1-3');
  expect(response.status).toBe(200);
  expect(response.headers['content-length']).toBe('10');
  expect(response.headers['content-range']).toBeUndefined();
  expect(response.text).toBeUndefined();
  expect(createReadStream).not.toHaveBeenCalled();
  expect(() => fs.fstatSync(originals[0].fd)).toThrow(expect.objectContaining({ code: 'EBADF' }));
});

test.each(['weak', 'strong', 'list', 'star', 'date', 'future', 'head'])('%s conditional response is 304 without file reads', async mode => {
  const { client, createReadStream, originals } = fixture();
  const initial = await client.head('/original');
  const etag = initial.headers.etag;
  const headers = {
    weak: ['If-None-Match', etag], strong: ['If-None-Match', etag.slice(2)],
    list: ['If-None-Match', `"other", ${etag}`], star: ['If-None-Match', '*'],
    date: ['If-Modified-Since', modified], future: ['If-Modified-Since', 'Tue, 08 Sep 2026 10:00:00 GMT'],
    head: ['If-None-Match', etag]
  };
  const response = await client[mode === 'head' ? 'head' : 'get']('/original').set(...headers[mode]);
  expect(response.status).toBe(304);
  expect(response.headers.etag).toBe(etag);
  expect(response.headers['content-length']).toBeUndefined();
  expect(createReadStream).not.toHaveBeenCalled();
  for (const original of originals) expect(() => fs.fstatSync(original.fd)).toThrow();
});

test.each([
  { 'If-None-Match': '"different"', 'If-Modified-Since': modified },
  { 'If-Modified-Since': 'invalid' },
  { 'If-Modified-Since': 'Sun, 06 Sep 2026 10:00:00 GMT' }
])('stale/invalid conditional headers return full original: %p', async headers => {
  const response = await fixture().client.get('/original').set(headers);
  expect(response.status).toBe(200);
  expect(response.body).toEqual(bytes);
});

test.each([
  ['bytes=2-5', 2, 5], ['bytes=4-', 4, 9], ['bytes=-3', 7, 9],
  ['bytes=-999', 0, 9], ['bytes=1-999', 1, 9], ['bytes=0-0', 0, 0],
  ['bytes=-999999999999999999999999999', 0, 9]
])('single range %s streams the exact verified fd range', async (range, start, end) => {
  const { client, createReadStream, originals } = fixture();
  const response = await client.get('/original').set('Range', range);
  expect(response.status).toBe(206);
  expect(response.headers['content-range']).toBe(`bytes ${start}-${end}/10`);
  expect(response.headers['content-length']).toBe(String(end - start + 1));
  expect(response.body).toEqual(bytes.subarray(start, end + 1));
  expect(createReadStream).toHaveBeenCalledWith(null, { fd: originals[0].fd, autoClose: true, start, end });
});

test.each(['bytes=10-', 'bytes=10-12', 'bytes=-0', 'bytes=999999999999999999999999-'])('unsatisfiable %s is 416 without reads', async range => {
  const { client, createReadStream, originals } = fixture();
  const response = await client.get('/original').set('Range', range);
  expect(response.status).toBe(416);
  expect(response.headers['content-range']).toBe('bytes */10');
  expect(createReadStream).not.toHaveBeenCalled();
  expect(() => fs.fstatSync(originals[0].fd)).toThrow();
});

test.each(['bytes=7-2', 'bytes=-', 'bytes=a-b', 'items=0-2', 'bytes=0-1,4-5'])('malformed or multipart %s is ignored', async range => {
  const response = await fixture().client.get('/original').set('Range', range);
  expect(response.status).toBe(200);
  expect(response.body).toEqual(bytes);
});

test.each(['bytes=0-', 'bytes=0-0', 'bytes=-1'])('range %s on empty original is 416 without reads', async range => {
  fs.truncateSync(file, 0);
  const { client, createReadStream } = fixture();
  const response = await client.get('/original').set('Range', range);
  expect(response.status).toBe(416);
  expect(response.headers['content-range']).toBe('bytes */0');
  expect(createReadStream).not.toHaveBeenCalled();
});

test.each(['date', 'future', 'stale', 'weak', 'strong', 'numeric-tag', 'invalid'])('If-Range %s uses verified validators', async mode => {
  const { client } = fixture();
  const initial = await client.head('/original');
  const values = { date: modified, future: 'Tue, 08 Sep 2026 10:00:00 GMT', stale: 'Sun, 06 Sep 2026 10:00:00 GMT',
    weak: initial.headers.etag, strong: initial.headers.etag.slice(2), 'numeric-tag': '"2099"', invalid: 'invalid' };
  const partial = mode === 'date' || mode === 'future';
  const response = await client.get('/original').set('Range', 'bytes=1-3').set('If-Range', values[mode]);
  expect(response.status).toBe(partial ? 206 : 200);
  expect(response.body).toEqual(partial ? bytes.subarray(1, 4) : bytes);
});

test('conditional validation precedes Range, including an otherwise unsatisfiable range', async () => {
  const { client, createReadStream } = fixture();
  const response = await client.get('/original').set('If-None-Match', '*').set('Range', 'bytes=100-');
  expect(response.status).toBe(304);
  expect(createReadStream).not.toHaveBeenCalled();
});

test('synchronous stream setup failure closes the descriptor and clears success validators', async () => {
  const { client, originals } = fixture({ createReadStream() { throw new Error('private failure'); } });
  const response = await client.get('/original').set('Range', 'bytes=1-3');
  expect(response.status).toBe(500);
  expect(response.text).toBe('Image unavailable');
  expect(response.headers['content-range']).toBeUndefined();
  expect(response.headers['last-modified']).toBeUndefined();
  expect(response.headers['content-length']).toBe('17');
  expect(() => fs.fstatSync(originals[0].fd)).toThrow();
});
