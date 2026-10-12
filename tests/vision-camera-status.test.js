'use strict';

const express = require('express');
const request = require('supertest');
const { cameraFreshness, CAMERA_FRESHNESS_STATUSES } = require('../lib/camera-freshness');
const { createVisionCameraStatusRouter } = require('../routes/vision-camera-status');

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-07-25T12:00:00.000Z');

function fsWith(mtimes) {
  return { statSync: file => ({ mtimeMs: mtimes[file] }) };
}

describe('cameraFreshness', () => {
  test('reports missing when no frame is found for the prefix', () => {
    expect(cameraFreshness({
      findLatestImage: () => null, fs: fsWith({}), cameraPrefix: 'cam', freshMs: DAY_MS, now: NOW
    })).toEqual({ status: CAMERA_FRESHNESS_STATUSES.MISSING, lastFrameAtMs: null });
  });

  test('reports fresh inside the window and stale outside it', () => {
    const fresh = cameraFreshness({
      findLatestImage: () => '/f.jpg', fs: fsWith({ '/f.jpg': NOW - 1000 }),
      cameraPrefix: 'cam', freshMs: DAY_MS, now: NOW
    });
    expect(fresh).toEqual({ status: CAMERA_FRESHNESS_STATUSES.FRESH, lastFrameAtMs: NOW - 1000 });

    expect(cameraFreshness({
      findLatestImage: () => '/f.jpg', fs: fsWith({ '/f.jpg': NOW - DAY_MS - 1 }),
      cameraPrefix: 'cam', freshMs: DAY_MS, now: NOW
    }).status).toBe(CAMERA_FRESHNESS_STATUSES.STALE);
  });

  test('treats the window boundary as still fresh', () => {
    expect(cameraFreshness({
      findLatestImage: () => '/f.jpg', fs: fsWith({ '/f.jpg': NOW - DAY_MS }),
      cameraPrefix: 'cam', freshMs: DAY_MS, now: NOW
    }).status).toBe(CAMERA_FRESHNESS_STATUSES.FRESH);
  });

  test('treats a frame that disappears between discovery and stat as missing', () => {
    expect(cameraFreshness({
      findLatestImage: () => '/gone.jpg',
      fs: { statSync: () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); } },
      cameraPrefix: 'cam', freshMs: DAY_MS, now: NOW
    })).toEqual({ status: CAMERA_FRESHNESS_STATUSES.MISSING, lastFrameAtMs: null });
  });

  test('does not treat ENOTDIR as an ordinary disappearance', () => {
    // A path component that is not a directory is structural, not a frame rotated away mid-read.
    expect(() => cameraFreshness({
      findLatestImage: () => '/gone.jpg',
      fs: { statSync: () => { throw Object.assign(new Error('ENOTDIR'), { code: 'ENOTDIR' }); } },
      cameraPrefix: 'cam', freshMs: DAY_MS, now: NOW
    })).toThrow(expect.objectContaining({ code: 'ENOTDIR' }));
  });

  test('asks findLatestImage for strict errors so traversal faults are not hidden', () => {
    // Default findLatestImage swallows traversal errors and returns null, which would make an
    // unreadable archive directory indistinguishable from "no frames".
    const findLatestImage = jest.fn(() => null);
    cameraFreshness({ findLatestImage, fs: fsWith({}), cameraPrefix: 'cam', freshMs: DAY_MS, now: NOW });
    expect(findLatestImage).toHaveBeenCalledWith('cam', { strict: true });
  });

  test('rejects a materially future frame timestamp instead of calling it fresh forever', () => {
    // The worst failure this check could have: clock skew or preserved bad metadata rendering a
    // permanent all-clear for a camera that may have stopped long ago.
    expect(() => cameraFreshness({
      findLatestImage: () => '/future.jpg',
      fs: fsWith({ '/future.jpg': NOW + (60 * 60 * 1000) }),
      cameraPrefix: 'cam', freshMs: DAY_MS, now: NOW
    })).toThrow(expect.objectContaining({ code: 'CAMERA_FRAME_TIME_INVALID' }));
  });

  test('tolerates ordinary clock jitter between the host and whatever wrote the file', () => {
    expect(cameraFreshness({
      findLatestImage: () => '/f.jpg',
      fs: fsWith({ '/f.jpg': NOW + 1000 }),
      cameraPrefix: 'cam', freshMs: DAY_MS, now: NOW
    }).status).toBe(CAMERA_FRESHNESS_STATUSES.FRESH);
  });

  test('propagates a traversal fault raised by a strict lookup', () => {
    expect(() => cameraFreshness({
      findLatestImage: () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); },
      fs: fsWith({}), cameraPrefix: 'cam', freshMs: DAY_MS, now: NOW
    })).toThrow(expect.objectContaining({ code: 'EIO' }));
  });

  test('propagates a real filesystem fault instead of disguising it as a missing frame', () => {
    // Reporting EACCES as a routine "no frames" would hide a broken mount behind an ordinary
    // message on a surface whose entire purpose is not doing that.
    expect(() => cameraFreshness({
      findLatestImage: () => '/locked.jpg',
      fs: { statSync: () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); } },
      cameraPrefix: 'cam', freshMs: DAY_MS, now: NOW
    })).toThrow(expect.objectContaining({ code: 'EACCES' }));
  });
});

describe('GET /api/vision/camera-status', () => {
  function mounted(overrides = {}) {
    const app = express();
    app.use(createVisionCameraStatusRouter({
      fs: { ...fsWith({ '/gaia.jpg': NOW - 1000, '/old.jpg': NOW - 5 * DAY_MS }), readdirSync: () => [] },
      findLatestImage: prefix => ({ gaia: '/gaia.jpg', woodland: '/old.jpg' }[prefix] || null),
      timelapseDir: '/mnt/timelapse',
      loadRegistry: () => ({
        terrariums: [
          { id: 'gaia', camera_prefix: 'gaia', has_camera: true },
          { id: 'woodland', camera_prefix: 'woodland', has_camera: true },
          { id: 'ambient', has_camera: false },
          { id: 'reference', camera_prefix: 'reference', has_camera: true, role: 'reference' }
        ]
      }),
      cameraFreshMs: DAY_MS,
      nowMs: () => NOW,
      cacheTtlMs: 0,
      logger: { error() {} },
      ...overrides
    }));
    return request(app);
  }

  test('reports one entry per camera-capable enclosure with freshness and server-computed age', async () => {
    const res = await mounted().get('/api/vision/camera-status');
    expect(res.status).toBe(200);
    expect(res.body.fresh_within_ms).toBe(DAY_MS);
    expect(res.body.checked_at).toBe(new Date(NOW).toISOString());
    expect(res.body.cameras).toEqual([
      { terrarium_id: 'gaia', status: 'fresh', last_frame_at: new Date(NOW - 1000).toISOString(), age_ms: 1000 },
      { terrarium_id: 'woodland', status: 'stale', last_frame_at: new Date(NOW - 5 * DAY_MS).toISOString(), age_ms: 5 * DAY_MS }
    ]);
  });

  test('excludes enclosures with no camera capability and reference zones', async () => {
    const ids = (await mounted().get('/api/vision/camera-status')).body.cameras.map(c => c.terrarium_id);
    expect(ids).not.toContain('ambient');
    expect(ids).not.toContain('reference');
  });

  test('includes an enclosure with has_camera false but an explicit prefix', async () => {
    // The canonical helper treats an explicit prefix as camera capability regardless of the flag.
    // Excluding it would leave a real camera silently unmonitored.
    const res = await mounted({
      loadRegistry: () => ({ terrariums: [{ id: 'flagged-off', camera_prefix: 'gaia', has_camera: false }] })
    }).get('/api/vision/camera-status');
    expect(res.body.cameras).toEqual([
      { terrarium_id: 'flagged-off', status: 'fresh', last_frame_at: new Date(NOW - 1000).toISOString(), age_ms: 1000 }
    ]);
  });

  test('includes the supported single-camera install that has no prefix at all', async () => {
    // legacy_single_camera is a valid configuration, not a fault.
    const res = await mounted({
      loadRegistry: () => ({ terrariums: [{ id: 'solo', has_camera: true }] }),
      findLatestImage: () => '/gaia.jpg'
    }).get('/api/vision/camera-status');
    expect(res.body.cameras).toEqual([
      { terrarium_id: 'solo', status: 'fresh', last_frame_at: new Date(NOW - 1000).toISOString(), age_ms: 1000 }
    ]);
  });

  test('reports ambiguous ownership as unavailable rather than omitting the enclosure', async () => {
    // Omitting leaves it silently unmonitored; claiming "no frames" would misdirect the keeper
    // toward the camera when the real fault is configuration.
    const res = await mounted({
      loadRegistry: () => ({
        terrariums: [
          { id: 'one', camera_prefix: 'dupe', has_camera: true },
          { id: 'two', camera_prefix: 'dupe', has_camera: true },
          { id: 'gaia', camera_prefix: 'gaia', has_camera: true }
        ]
      })
    }).get('/api/vision/camera-status');
    const byId = Object.fromEntries(res.body.cameras.map(c => [c.terrarium_id, c.status]));
    expect(byId).toEqual({ one: 'unavailable', two: 'unavailable', gaia: 'fresh' });
  });

  test('one enclosure failing does not blank the rest of the fleet', async () => {
    const res = await mounted({
      fs: {
        readdirSync: () => [],
        statSync: file => {
          if (file === '/old.jpg') throw Object.assign(new Error('EIO'), { code: 'EIO' });
          return { mtimeMs: NOW - 1000 };
        }
      }
    }).get('/api/vision/camera-status');
    const byId = Object.fromEntries(res.body.cameras.map(c => [c.terrarium_id, c.status]));
    expect(byId).toEqual({ gaia: 'fresh', woodland: 'unavailable' });
  });

  test('caches briefly so a dead camera does not rescan the archive on every refresh', async () => {
    const findLatestImage = jest.fn(() => null);
    const app = express();
    app.use(createVisionCameraStatusRouter({
      fs: fsWith({}), findLatestImage,
      loadRegistry: () => ({ terrariums: [{ id: 'solo', camera_prefix: 'solo', has_camera: true }] }),
      cameraFreshMs: DAY_MS, nowMs: () => NOW, cacheTtlMs: 30000, logger: { error() {} }
    }));
    const agent = request(app);
    await agent.get('/api/vision/camera-status');
    await agent.get('/api/vision/camera-status');
    await agent.get('/api/vision/camera-status');
    expect(findLatestImage).toHaveBeenCalledTimes(1);
  });

  test('invalidates the cache when camera ownership changes, not only on time', async () => {
    // Adding a camera or changing a prefix must not keep serving a stale fleet for the rest of the
    // TTL window - an enclosure would appear unmonitored purely because of caching.
    const findLatestImage = jest.fn(() => null);
    let terrariums = [{ id: 'solo', camera_prefix: 'solo', has_camera: true }];
    const app = express();
    app.use(createVisionCameraStatusRouter({
      fs: { ...fsWith({}), readdirSync: () => [] }, findLatestImage,
      loadRegistry: () => ({ terrariums }),
      cameraFreshMs: DAY_MS, nowMs: () => NOW, cacheTtlMs: 30000, logger: { error() {} }
    }));
    const agent = request(app);
    await agent.get('/api/vision/camera-status');
    terrariums = [...terrariums, { id: 'added', camera_prefix: 'added', has_camera: true }];
    const res = await agent.get('/api/vision/camera-status');
    expect(res.body.cameras.map(c => c.terrarium_id)).toEqual(['solo', 'added']);
  });

  test('recomputes when the clock steps backward instead of pinning a stale fresh result', async () => {
    // A backward clock step leaves the elapsed comparison false until wall time catches up, which
    // would hold a cached "fresh" - and therefore a quiet panel - through a clock fault.
    const findLatestImage = jest.fn(() => null);
    let clock = NOW;
    const app = express();
    app.use(createVisionCameraStatusRouter({
      fs: { ...fsWith({}), readdirSync: () => [] }, findLatestImage,
      loadRegistry: () => ({ terrariums: [{ id: 'solo', camera_prefix: 'solo', has_camera: true }] }),
      cameraFreshMs: DAY_MS, nowMs: () => clock, cacheTtlMs: 30000, logger: { error() {} }
    }));
    const agent = request(app);
    await agent.get('/api/vision/camera-status');
    clock -= 60 * 60 * 1000;
    await agent.get('/api/vision/camera-status');
    expect(findLatestImage).toHaveBeenCalledTimes(2);
  });

  test('recomputes once the cache window elapses', async () => {
    const findLatestImage = jest.fn(() => null);
    let clock = NOW;
    const app = express();
    app.use(createVisionCameraStatusRouter({
      fs: fsWith({}), findLatestImage,
      loadRegistry: () => ({ terrariums: [{ id: 'solo', camera_prefix: 'solo', has_camera: true }] }),
      cameraFreshMs: DAY_MS, nowMs: () => clock, cacheTtlMs: 1000, logger: { error() {} }
    }));
    const agent = request(app);
    await agent.get('/api/vision/camera-status');
    clock += 1001;
    await agent.get('/api/vision/camera-status');
    expect(findLatestImage).toHaveBeenCalledTimes(2);
  });

  test('reports every camera unavailable when the media root itself is unreadable', async () => {
    // findLatestImage swallows traversal errors and returns null, so a broken mount would otherwise
    // read as a routine "no frames" for every enclosure - an infrastructure failure disguised as a
    // normal one. Probing the root once per build catches that.
    const res = await mounted({
      timelapseDir: '/mnt/timelapse',
      fs: {
        readdirSync: () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); },
        statSync: () => ({ mtimeMs: NOW })
      }
    }).get('/api/vision/camera-status');
    expect(res.status).toBe(200);
    expect(res.body.cameras.map(c => c.status)).toEqual(['unavailable', 'unavailable']);
  });

  test('treats an absent media root as a fault when cameras are configured', async () => {
    // This probe only affects already-configured cameras - an install with none reports an empty
    // list regardless - so an absent root means a typoed TIMELAPSE_DIR or a failed mount, not a
    // fresh install. Calling it "no frames found" would send a keeper to inspect healthy cameras.
    const res = await mounted({
      timelapseDir: '/mnt/timelapse',
      fs: {
        readdirSync: () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
        statSync: () => ({ mtimeMs: NOW - 1000 })
      },
      findLatestImage: () => null
    }).get('/api/vision/camera-status');
    expect(res.body.cameras.map(c => c.status)).toEqual(['unavailable', 'unavailable']);
  });

  test('an install with no configured cameras reports an empty list, not a fleet of faults', async () => {
    const res = await mounted({
      timelapseDir: '/mnt/timelapse',
      loadRegistry: () => ({ terrariums: [{ id: 'ambient', has_camera: false }] }),
      fs: {
        readdirSync: () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
        statSync: () => ({ mtimeMs: NOW })
      }
    }).get('/api/vision/camera-status');
    expect(res.body.cameras).toEqual([]);
  });

  test('does not probe a media root when none is configured', async () => {
    const res = await mounted({ timelapseDir: undefined }).get('/api/vision/camera-status');
    expect(res.body.cameras.map(c => c.status)).toEqual(['fresh', 'stale']);
  });

  test('surfaces a future-dated frame as unavailable rather than a permanent all-clear', async () => {
    const res = await mounted({
      fs: { ...fsWith({ '/gaia.jpg': NOW + (60 * 60 * 1000), '/old.jpg': NOW - 5 * DAY_MS }), readdirSync: () => [] }
    }).get('/api/vision/camera-status');
    const byId = Object.fromEntries(res.body.cameras.map(c => [c.terrarium_id, c.status]));
    expect(byId).toEqual({ gaia: 'unavailable', woodland: 'stale' });
  });

  test('never leaks filesystem paths or filenames', async () => {
    const body = JSON.stringify((await mounted().get('/api/vision/camera-status')).body);
    expect(body).not.toContain('.jpg');
    expect(body).not.toContain('/gaia.jpg');
  });

  test('returns a sanitized error when the registry itself is unreadable', async () => {
    const res = await mounted({
      loadRegistry: () => { throw new Error('/srv/private/registry.json unreadable'); }
    }).get('/api/vision/camera-status');
    expect(res.status).toBe(500);
    expect(res.body.code).toBe('CAMERA_STATUS_UNAVAILABLE');
    expect(JSON.stringify(res.body)).not.toContain('/srv/private');
  });

  test('tolerates an empty registry', async () => {
    expect((await mounted({ loadRegistry: () => ({ terrariums: [] }) }).get('/api/vision/camera-status')).body.cameras).toEqual([]);
  });

  test('constructs with no dependencies without throwing', async () => {
    const app = express();
    app.use(createVisionCameraStatusRouter());
    const res = await request(app).get('/api/vision/camera-status');
    // Fails closed rather than pretending every enclosure is healthy.
    expect(res.status).toBe(500);
    expect(res.body.code).toBe('CAMERA_STATUS_UNAVAILABLE');
  });
});

describe('authorization contract', () => {
  test('is keeper-readable like its sibling vision routes, not Owner-only', () => {
    const { decide } = require('../lib/authorization');
    // Deliberately NOT reusing GET /api/setup-checks, which is Owner-only and also exposes AI,
    // sensor-mapping, and safety state a Keeper should not read.
    expect(decide({ role: 'keeper', method: 'GET', path: '/api/vision/camera-status' }))
      .toMatchObject({ allowed: true, classification: 'keeper', role: 'keeper' });
    expect(decide({ role: 'keeper', method: 'GET', path: '/api/setup-checks' }))
      .not.toEqual(decide({ role: 'keeper', method: 'GET', path: '/api/vision/camera-status' }));
  });

  test('is denied in an active demo scope', () => {
    const { decide } = require('../lib/authorization');
    const demo = decide({ role: 'owner', method: 'GET', path: '/api/vision/camera-status', isDemoScope: true });
    expect(demo).toMatchObject({ allowed: false, status: 403, role: 'demo', reason: 'undeclared_demo_route' });
  });
});
