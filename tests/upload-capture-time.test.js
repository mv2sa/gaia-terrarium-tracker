'use strict';

const path = require('path');
const { captureTimestamp, createUploadCaptureTime, filenameCaptureTime } = require('../lib/upload-capture-time');
const { createUploadsService } = require('../lib/services/uploads');

const { safeUploadedFilename, uploadedIdentity } = createUploadCaptureTime({ path });
const tPaths = { photosDir: '/synthetic/renamed-enclosure/photos', observationsDir: '/synthetic/logs', terrariumId: 'renamed-enclosure' };
const filename = 'uploaded_2024-02-29T23-01-02-003Z-12.JPG';

test.each([
  ['2024-02-29T23:01:02.003Z', '2024-02-29T23:01:02.003Z'],
  ['2024-02-29T23:01:02-03:00', '2024-03-01T02:01:02.000Z'],
  ['2024-02-29T23:01:02.123456+02:30', '2024-02-29T20:31:02.123Z'],
  ['2024-02-29T24:00:00Z', '2024-03-01T00:00:00.000Z'],
  ['2023-02-29T01:00:00Z', null], ['2024-13-01T00:00:00Z', null],
  ['2024-01-01T25:00:00Z', null], ['2024-01-01T00:00:00+25:00', null],
  ['2024-01-01T00:00:00', null], ['2024-01-01', null], [null, null], [42, null],
])('capture timestamp compatibility: %p', (input, expected) => {
  expect(captureTimestamp(input)).toBe(expected);
});

test.each([
  [filename, filename], [`/synthetic/renamed-enclosure/photos/${filename}`, filename],
  [`/old/root/renamed-enclosure/photos/${filename}`, filename],
  [`/old/root/other-enclosure/photos/${filename}`, null],
  [`/old/root/renamed-enclosure/not-photos/${filename}`, null],
  [`renamed-enclosure/photos/${filename}`, null], [`./${filename}`, null],
  [`../${filename}`, null], [`/old/../renamed-enclosure/photos/${filename}`, null],
  [`C:\\renamed-enclosure\\photos\\${filename}`, null], ['photo.jpg', null], [undefined, null],
])('restored upload identity compatibility: %p', (input, expected) => {
  expect(uploadedIdentity(input, tPaths)).toBe(expected);
});

test('invalid or missing enclosure identity never authorizes an old root suffix', () => {
  for (const terrariumId of [undefined, '../renamed-enclosure', '', 1]) {
    expect(uploadedIdentity(`/old/root/renamed-enclosure/photos/${filename}`, { ...tPaths, terrariumId })).toBeNull();
  }
});

test.each([[filename, filename], ['uploaded_x.jpeg', 'uploaded_x.jpeg'],
  ['../uploaded_x.jpg', null], ['/uploaded_x.jpg', null], ['uploaded_!.jpg', null],
  [undefined, null], ['', null], ['plain.jpg', null]])('safe filename: %p', (input, expected) => {
  expect(safeUploadedFilename(input)).toBe(expected);
});

test.each([[filename, '2024-02-29T23:01:02.003Z'],
  ['uploaded_2024-02-29T23-01-02-003Z.jpeg', '2024-02-29T23:01:02.003Z'],
  ['uploaded_2023-02-29T23-01-02-003Z.jpg', null], ['uploaded_legacy.jpg', null],
  ['uploaded_2024-02-29T23-01-02-003Z-copy.jpg', null]])('filename collision timestamp: %p', (input, expected) => {
  expect(filenameCaptureTime(input)).toBe(expected);
});

test('gallery extraction retains sorted-log last-valid-row semantics, mtime fallback and birthtime response', () => {
  const fallback = 'uploaded_legacy.jpg';
  const historic = 'uploaded_history.jpg';
  const logA = '2024-01-01-observations.jsonl';
  const logB = '2024-01-02-observations.jsonl';
  const raw = {
    [logA]: JSON.stringify({ image: historic, image_time: '2020-01-01T00:00:00Z' }),
    [logB]: [null, [], { image: `/former/root/renamed-enclosure/photos/${historic}`,
      observation: { datetime: '2021-01-01T00:00:00Z' } },
    { image: `/former/root/other/photos/${historic}`, image_time: '2022-01-01T00:00:00Z' },
    { image: historic, image_time: 'invalid' }].map(JSON.stringify).join('\n') + '\n\n{bad',
  };
  const stat = { isFile: () => true, mtime: new Date('2022-01-01T00:00:00Z'), birthtime: new Date('2026-01-01T00:00:00Z') };
  const fs = { existsSync: () => true, readdirSync: root => root === tPaths.photosDir
    ? [historic, fallback, filename] : [logB, logA], lstatSync: () => stat,
  readFileSync: full => raw[path.basename(full)] };
  const before = JSON.stringify(raw);
  expect(createUploadsService({ fs, path }).listUploads(tPaths)).toEqual([
    { filename, url: `/api/images/uploaded/${filename}?terrarium=renamed-enclosure`, taken_at: '2024-02-29T23:01:02.003Z', uploaded_at: stat.birthtime.toISOString() },
    { filename: fallback, url: `/api/images/uploaded/${fallback}?terrarium=renamed-enclosure`, taken_at: stat.mtime.toISOString(), uploaded_at: stat.birthtime.toISOString() },
    { filename: historic, url: `/api/images/uploaded/${historic}?terrarium=renamed-enclosure`, taken_at: '2021-01-01T00:00:00.000Z', uploaded_at: stat.birthtime.toISOString() },
  ]);
  expect(JSON.stringify(raw)).toBe(before);
});
