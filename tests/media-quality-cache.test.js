'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { createMediaQualityCache } = require('../lib/media-quality-cache');
const { createTimelapseQualityRunner } = require('../lib/timelapse-quality-runner');

describe('MediaQualityCache', () => {
  let tmpDir;
  let dbPath;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-quality-cache-test-'));
    dbPath = path.join(tmpDir, 'nested', 'quality.sqlite3');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('requires a database path', () => {
    expect(() => createMediaQualityCache({ fs, path })).toThrow(TypeError);
    expect(() => createMediaQualityCache({ fs, path, dbPath: '' })).toThrow(TypeError);
  });

  test('refuses relative, unresolved, exposed, symlinked, and non-file cache locations', () => {
    // Relative and non-normalised paths are never trusted as a cache boundary.
    expect(() => createMediaQualityCache({ fs, path, dbPath: 'relative/cache.sqlite3' })).toThrow(TypeError);
    expect(() => createMediaQualityCache({ fs, path, dbPath: `${tmpDir}/a/../b.sqlite3` })).toThrow(TypeError);

    // A root readable or writable by group/other is refused.
    const exposed = path.join(tmpDir, 'exposed');
    fs.mkdirSync(exposed, { mode: 0o755 });
    fs.chmodSync(exposed, 0o755);
    expect(fs.statSync(exposed).mode & 0o777).toBe(0o755);
    expect(() => createMediaQualityCache({ fs, path, dbPath: path.join(exposed, 'cache.sqlite3') }))
      .toThrow('private, non-symlinked directory');

    // A symlinked root is refused even when it resolves to a private directory.
    const real = path.join(tmpDir, 'real');
    fs.mkdirSync(real, { mode: 0o700 });
    const alias = path.join(tmpDir, 'alias');
    fs.symlinkSync(real, alias, 'dir');
    expect(() => createMediaQualityCache({ fs, path, dbPath: path.join(alias, 'cache.sqlite3') }))
      .toThrow('private, non-symlinked directory');

    // An existing non-regular database target is refused rather than opened.
    const asDirectory = path.join(tmpDir, 'private');
    fs.mkdirSync(path.join(asDirectory, 'cache.sqlite3'), { recursive: true, mode: 0o700 });
    expect(() => createMediaQualityCache({ fs, path, dbPath: path.join(asDirectory, 'cache.sqlite3') }))
      .toThrow('regular file');
  });

  test('creates database directory and tables on initialization', () => {
    const cache = createMediaQualityCache({ fs, path, dbPath });
    expect(fs.existsSync(path.dirname(dbPath))).toBe(true);
    expect(fs.lstatSync(path.dirname(dbPath)).mode & 0o777).toBe(0o700);
    // The database is pre-created owner-only so SQLite derives the same mode for WAL/SHM siblings.
    expect(fs.lstatSync(dbPath).mode & 0o777).toBe(0o600);
    expect(cache.db.open).toBe(true);
    cache.close();
  });

  test('refuses an existing database that is not owner-only', () => {
    const cache = createMediaQualityCache({ fs, path, dbPath });
    cache.close();
    fs.chmodSync(dbPath, 0o644);
    expect(() => createMediaQualityCache({ fs, path, dbPath })).toThrow('owner-only');
  });

  test.each(['', '-wal', '-shm', '-journal'])('refuses a linked database artifact (%s)', suffix => {
    fs.mkdirSync(path.dirname(dbPath), { mode: 0o700 });
    const sentinel = path.join(tmpDir, 'untouched');
    fs.writeFileSync(sentinel, 'private sentinel', { mode: 0o600 });
    fs.linkSync(sentinel, `${dbPath}${suffix}`);
    expect(() => createMediaQualityCache({ fs, path, dbPath })).toThrow('regular file');
    expect(fs.readFileSync(sentinel, 'utf8')).toBe('private sentinel');
  });

  test('accepts an existing owner-only database and reopens it', () => {
    const first = createMediaQualityCache({ fs, path, dbPath });
    first.putBatch('gaia', [{ path: '/photos/a.jpg', identity: 'id-a',
      metrics: { brightness_mean: 120, condensation_pct: 3, detail_score: 4, focus_score: 1, saturation_mean: 5, underexposed_pixel_pct: 2 }, out_of_focus: false }]);
    first.close();

    const second = createMediaQualityCache({ fs, path, dbPath });
    expect(second.get('gaia', '/photos/a.jpg', 'id-a')).toEqual({
      metrics: { brightness_mean: 120, condensation_pct: 3, detail_score: 4, focus_score: 1, saturation_mean: 5, underexposed_pixel_pct: 2 },
      out_of_focus: false
    });
    second.close();
  });

  test('a cancelled scan leaves completed SQLite rows but not the pending measurement', async () => {
    const cache = createMediaQualityCache({ fs, path, dbPath });
    const first = '/fixture/first.jpg', pending = '/fixture/pending.jpg';
    const metrics = { brightness_mean: 120, condensation_pct: 3, detail_score: 9, focus_score: 30, saturation_mean: 25, underexposed_pixel_pct: 2 };
    const controller = new AbortController();
    const worker = new EventEmitter();
    worker.stdin = new PassThrough();
    worker.stdout = new PassThrough();
    worker.stderr = new PassThrough();
    worker.kill = () => queueMicrotask(() => worker.emit('close', null));
    worker.stdin.once('data', line => {
      const { id } = JSON.parse(line);
      worker.stdout.write(`${JSON.stringify({ id, status: 'measured', reason: null, metrics, out_of_focus: false })}\n`);
      worker.stdin.once('data', () => controller.abort());
    });
    const { scanFrameQuality } = createTimelapseQualityRunner({ spawn: () => worker, rootDir: tmpDir, mediaQualityCache: cache });
    const onResult = jest.fn(() => {
      expect(cache.get('arbitrary', first, 'first-id')).toEqual({ metrics, out_of_focus: false });
    });
    try {
      await expect(scanFrameQuality({ frames: [first, pending], terrariumId: 'arbitrary',
        identities: new Map([[first, 'first-id'], [pending, 'pending-id']]), signal: controller.signal, onResult }))
        .rejects.toThrow('aborted');
      expect(onResult).toHaveBeenCalledTimes(1);
    } finally { cache.close(); }
    const reopened = createMediaQualityCache({ fs, path, dbPath });
    try {
      expect(reopened.get('arbitrary', first, 'first-id')).toEqual({ metrics, out_of_focus: false });
      expect(reopened.get('arbitrary', pending, 'pending-id')).toBeNull();
    } finally { reopened.close(); }
  });

  test('stores and retrieves measurements matching identity and profile', () => {
    const cache = createMediaQualityCache({ fs, path, dbPath });
    const terrariumId = 'gaia';
    const photoPath = '/photos/frame-1.jpg';
    const identity = '1:2:3:4:5';

    expect(cache.get(terrariumId, photoPath, identity)).toBeNull();

    cache.putBatch(terrariumId, [
      {
        path: photoPath,
        identity,
        metrics: { brightness_mean: 110.5, condensation_pct: 5.1, detail_score: 12.3, focus_score: 42.5, saturation_mean: 33.7, underexposed_pixel_pct: 10.2 },
        out_of_focus: false
      }
    ]);

    const result = cache.get(terrariumId, photoPath, identity);
    expect(result).toEqual({
      metrics: {
        brightness_mean: 110.5,
        condensation_pct: 5.1,
        detail_score: 12.3,
        focus_score: 42.5,
        saturation_mean: 33.7,
        underexposed_pixel_pct: 10.2
      },
      out_of_focus: false
    });

    // Mismatched identity returns null
    expect(cache.get(terrariumId, photoPath, '1:2:3:4:999')).toBeNull();
    // Missing terrarium or photo returns null
    expect(cache.get('', photoPath, identity)).toBeNull();
    expect(cache.get(terrariumId, '', identity)).toBeNull();
    expect(cache.get(terrariumId, photoPath, '')).toBeNull();
    expect(cache.get('other-terrarium', photoPath, identity)).toBeNull();

    cache.close();
  });

  test('handles getBatch and putBatch with updates and skips invalid items', () => {
    const cache = createMediaQualityCache({ fs, path, dbPath });
    const terrariumId = 'gaia';

    // Put empty / invalid array
    cache.putBatch(terrariumId, []);
    cache.putBatch('', [{ path: 'x' }]);

    const entries = [
      {
        path: '/photos/a.jpg',
        identity: 'id-a',
        metrics: { brightness_mean: 80, condensation_pct: 30, detail_score: 5, focus_score: 10, saturation_mean: 15, underexposed_pixel_pct: 20 },
        out_of_focus: true
      },
      {
        path: '/photos/b.jpg',
        identity: 'id-b',
        metrics: { brightness_mean: 140, condensation_pct: 2, detail_score: 25, focus_score: 50, saturation_mean: 45, underexposed_pixel_pct: 5 },
        out_of_focus: false
      },
      null,
      { path: '/photos/invalid.jpg' }, // missing identity/metrics
      { path: '/photos/missing-metrics.jpg', identity: 'id-x' }
    ];

    cache.putBatch(terrariumId, entries);

    const batchQuery = [
      { path: '/photos/a.jpg', identity: 'id-a' },
      { path: '/photos/b.jpg', identity: 'id-b' },
      { path: '/photos/c.jpg', identity: 'id-c' } // Not in cache
    ];

    const hits = cache.getBatch(terrariumId, batchQuery);
    expect(hits.size).toBe(2);
    expect(hits.get('/photos/a.jpg')).toEqual({
      metrics: { brightness_mean: 80, condensation_pct: 30, detail_score: 5, focus_score: 10, saturation_mean: 15, underexposed_pixel_pct: 20 },
      out_of_focus: true
    });
    expect(hits.get('/photos/b.jpg')).toEqual({
      metrics: { brightness_mean: 140, condensation_pct: 2, detail_score: 25, focus_score: 50, saturation_mean: 45, underexposed_pixel_pct: 5 },
      out_of_focus: false
    });
    expect(hits.has('/photos/c.jpg')).toBe(false);

    // Empty or invalid queries
    expect(cache.getBatch(terrariumId, []).size).toBe(0);
    expect(cache.getBatch('', batchQuery).size).toBe(0);

    // Updates on conflict
    cache.putBatch(terrariumId, [
      {
        path: '/photos/a.jpg',
        identity: 'id-a-updated',
        metrics: { brightness_mean: 95, condensation_pct: 0, detail_score: 35, focus_score: 80, saturation_mean: 55, underexposed_pixel_pct: 1 },
        out_of_focus: false
      }
    ]);

    expect(cache.get(terrariumId, '/photos/a.jpg', 'id-a')).toBeNull();
    expect(cache.get(terrariumId, '/photos/a.jpg', 'id-a-updated')).toEqual({
      metrics: { brightness_mean: 95, condensation_pct: 0, detail_score: 35, focus_score: 80, saturation_mean: 55, underexposed_pixel_pct: 1 },
      out_of_focus: false
    });

    cache.close();
    // Second close is a safe no-op
    cache.close();
  });

  test('profile mismatch invalidates cache hit', () => {
    const cacheV1 = createMediaQualityCache({ fs, path, dbPath, profileId: 'profile-v1' });
    cacheV1.putBatch('gaia', [
      {
        path: '/photos/x.jpg',
        identity: 'id-x',
        metrics: { brightness_mean: 50, condensation_pct: 0, detail_score: 5, focus_score: 10, saturation_mean: 0, underexposed_pixel_pct: 10 },
        out_of_focus: false
      }
    ]);
    cacheV1.close();

    const cacheV2 = createMediaQualityCache({ fs, path, dbPath, profileId: 'profile-v2' });
    expect(cacheV2.get('gaia', '/photos/x.jpg', 'id-x')).toBeNull();
    cacheV2.close();
  });

  test('legacy bounded-inter-area-1920-v3 rows miss under default v4 profile', () => {
    const cacheV3 = createMediaQualityCache({ fs, path, dbPath, profileId: 'bounded-inter-area-1920-v3' });
    cacheV3.putBatch('gaia', [
      {
        path: '/photos/legacy.jpg',
        identity: 'id-legacy',
        metrics: { brightness_mean: 100, condensation_pct: 2.5, detail_score: 15, focus_score: 50, saturation_mean: 10, underexposed_pixel_pct: 10 },
        out_of_focus: false
      }
    ]);
    cacheV3.close();

    const cacheV4 = createMediaQualityCache({ fs, path, dbPath });
    expect(cacheV4.get('gaia', '/photos/legacy.jpg', 'id-legacy')).toBeNull();
    cacheV4.close();
  });

  test('retains rows beyond 730 days across reopen and later writes', () => {
    let clock = 1_000_000;
    const cache = createMediaQualityCache({ fs, path, dbPath, now: () => clock });
    const metrics = { brightness_mean: 90, condensation_pct: 5, detail_score: 10, focus_score: 20, saturation_mean: 15, underexposed_pixel_pct: 10 };
    cache.putBatch('arbitrary-one', [{ path: '/photos/old.jpg', identity: 'old', metrics, out_of_focus: false }]);
    cache.putBatch('arbitrary-two', [{ path: '/photos/other.jpg', identity: 'other', metrics, out_of_focus: true }]);
    clock += 731 * 24 * 60 * 60 * 1000;
    cache.close();
    const reopened = createMediaQualityCache({ fs, path, dbPath, now: () => clock });
    expect(reopened.get('arbitrary-one', '/photos/old.jpg', 'old')).not.toBeNull();
    reopened.putBatch('arbitrary-one', [{ path: '/photos/new.jpg', identity: 'new', metrics, out_of_focus: false }]);
    expect(reopened.get('arbitrary-one', '/photos/old.jpg', 'old')).not.toBeNull();
    expect(reopened.clear('arbitrary-one')).toBe(2);
    expect(reopened.clear('arbitrary-one')).toBe(0);
    expect(reopened.get('arbitrary-two', '/photos/other.jpg', 'other')).not.toBeNull();
    expect(() => reopened.clear('')).toThrow(TypeError);
    reopened.close();
  });

  test('migrates pre-existing database schema idempotently without data loss', () => {
    const Database = require('better-sqlite3');
    fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
    const rawDb = new Database(dbPath);
    rawDb.exec(`
      CREATE TABLE media_frame_quality (
        terrarium_id TEXT NOT NULL,
        photo_path TEXT NOT NULL,
        identity TEXT NOT NULL,
        focus_score REAL NOT NULL,
        underexposed_pct REAL NOT NULL,
        condensation_pct REAL NOT NULL,
        out_of_focus INTEGER NOT NULL,
        profile_id TEXT NOT NULL,
        measured_at INTEGER NOT NULL,
        PRIMARY KEY (terrarium_id, photo_path)
      );
      INSERT INTO media_frame_quality VALUES (
        'gaia', '/photos/migrated.jpg', 'id-migrated', 50, 10, 2, 0, 'bounded-inter-area-1920-v4', 1000
      );
    `);
    rawDb.close();
    fs.chmodSync(dbPath, 0o600);

    const cache = createMediaQualityCache({ fs, path, dbPath, now: () => 1000 });
    const row = cache.get('gaia', '/photos/migrated.jpg', 'id-migrated');
    expect(row).toEqual({
      metrics: {
        brightness_mean: 0,
        condensation_pct: 2,
        detail_score: 0,
        focus_score: 50,
        saturation_mean: 0,
        underexposed_pixel_pct: 10
      },
      out_of_focus: false
    });

    // Re-opening the migrated database must be idempotent: the columns now exist, no
    // further ALTER runs, and the previously migrated row survives unchanged.
    const reopened = createMediaQualityCache({ fs, path, dbPath, now: () => 1000 });
    expect(reopened.get('gaia', '/photos/migrated.jpg', 'id-migrated')).toEqual(row);
    reopened.close();

    cache.putBatch('gaia', [{
      path: '/photos/new.jpg',
      identity: 'id-new',
      metrics: { brightness_mean: 130, condensation_pct: 1, detail_score: 15, focus_score: 60, saturation_mean: 40, underexposed_pixel_pct: 5 },
      out_of_focus: false
    }]);

    expect(cache.get('gaia', '/photos/new.jpg', 'id-new')).toEqual({
      metrics: {
        brightness_mean: 130,
        condensation_pct: 1,
        detail_score: 15,
        focus_score: 60,
        saturation_mean: 40,
        underexposed_pixel_pct: 5
      },
      out_of_focus: false
    });

    cache.close();
  });
});
