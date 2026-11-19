'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { mediaQualityCacheLocation } = require('../lib/media-quality-cache-location');

describe('media quality cache location', () => {
  let root;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'quality-location-')); });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test('uses a stable per-install sibling, not shared temporary storage', () => {
    const notes = path.join(root, 'notes');
    const locate = notesDir => mediaQualityCacheLocation({ fs, path, os, notesDir, env: {} });
    expect(locate(notes)).toEqual(locate(notes));
    expect(locate(notes).root).not.toContain(os.tmpdir() + path.sep + 'gaia-media-quality-cache');
    expect(locate(path.join(root, 'other')).root).not.toBe(locate(notes).root);
  });

  test('honors explicit override and rejects protected overlap including symlink ancestors', () => {
    const notes = path.join(root, 'notes');
    expect(mediaQualityCacheLocation({ fs, path, os, notesDir: notes, env: { MEDIA_QUALITY_CACHE_DIR: path.join(root, 'cache') } }).root)
      .toBe(path.join(root, 'cache'));
    expect(() => mediaQualityCacheLocation({ fs, path, os, notesDir: notes, env: { MEDIA_QUALITY_CACHE_DIR: path.join(notes, 'cache') }, protectedRoots: [notes] }))
      .toThrow(/separate/);
    expect(() => mediaQualityCacheLocation({ fs, path, os, notesDir: notes, env: { MEDIA_QUALITY_CACHE_DIR: 'relative/cache' } })).toThrow(/absolute/);
    expect(() => mediaQualityCacheLocation({ fs, path, os, notesDir: notes, env: { MEDIA_QUALITY_CACHE_DIR: `${root}/./cache` } })).toThrow(/normalized/);
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(root, 'linked'));
    expect(() => mediaQualityCacheLocation({ fs, path, os, notesDir: notes,
      env: { MEDIA_QUALITY_CACHE_DIR: path.join(root, 'linked', 'cache') }, protectedRoots: [outside] }))
      .toThrow(/symlinked ancestor|protected/);
  });

  test('refuses a second spelling of the same physical cache and protected root', () => {
    const cache = path.join(root, 'cache'), data = path.join(root, 'data');
    fs.mkdirSync(cache, { mode: 0o700 });
    fs.mkdirSync(data, { mode: 0o700 });
    const lstatSync = (name, options) => fs.lstatSync(name === data ? cache : name, options);
    expect(() => mediaQualityCacheLocation({ fs: { ...fs, lstatSync }, path, os,
      env: { MEDIA_QUALITY_CACHE_DIR: cache }, protectedRoots: [data] })).toThrow(/separate/);
    expect(fs.readdirSync(cache)).toEqual([]);
  });
});
