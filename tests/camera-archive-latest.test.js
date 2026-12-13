'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createCameraArchiveEnumerator } = require('../lib/camera-archive-enumerator');
const { findLatestImagesAsync } = require('../lib/camera-archive-latest');
const { createTimelapseService } = require('../lib/services/timelapse');
const { mountFleetReviewRoutes } = require('../lib/route-wiring/fleet-review-routes');
const { createFleetReviewService } = require('../lib/services/fleet-review');
const { createFleetReviewStore } = require('../lib/fleet-review-store');

test('preserves finalized camera results when searching older directories fails for an unresolved camera', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'camera-archive-isolate-'));
  try {
    const today = path.join(root, '2026', '06', '19');
    const older = path.join(root, '2026', '06', '18');
    fs.mkdirSync(today, { recursive: true });
    fs.mkdirSync(older, { recursive: true });
    const frameA = path.join(today, 'camA_20260619120000.jpg');
    fs.writeFileSync(frameA, 'frame');
    const wrappedFs = {
      ...fs,
      opendirSync: (dir, options) => {
        if (dir === older) throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
        return fs.opendirSync(dir, options);
      }
    };
    const owners = [{ id: 'a', cameraPrefix: 'camA' }, { id: 'b', cameraPrefix: 'camB' }];
    const archive = createCameraArchiveEnumerator({ fs: wrappedFs, path });
    const result = await findLatestImagesAsync({
      archive, fs: wrappedFs, timelapseDir: root, targets: owners, cameraOwners: owners, strict: true, yieldEvery: 1
    });
    expect(result.pathsById.get('a')).toBe(frameA);
    expect(result.pathsById.has('b')).toBe(false);
    expect(result.errorsById.has('a')).toBe(false);
    expect(result.errorsById.get('b')).toMatchObject({ code: 'EACCES' });

    let ports;
    const timelapse = createTimelapseService({ fs: wrappedFs, path, timelapseDir: root });
    mountFleetReviewRoutes({
      core: { fs: wrappedFs, path, crypto },
      paths: { NOTES_DIR: root },
      constants: {},
      registry: {
        loadRegistry: () => ({ terrariums: [{ id: 'a', camera_prefix: 'camA' }, { id: 'b', camera_prefix: 'camB' }] }),
        getRegistryTerrariums: r => r.terrariums,
        isReferenceZone: () => false
      },
      services: { sensorsService: {} },
      helpers: {},
      auth: {},
      demoScopeResolver: {},
      timelapse,
      createFleetReviewService: input => { ports = input; return {}; },
      createFleetReviewRouter: () => ({})
    }, () => {});
    const cameras = await ports.readCameras(['a', 'b']);
    expect(cameras.a.status).toBe('fresh');
    expect(cameras.b).toEqual({ status: 'unavailable' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('service can acknowledge a recurring item after inactive occurrence eviction in the real store', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-prune-review-'));
  try {
    const now = 1700000000000;
    const nowIso = new Date(now).toISOString();
    const store = createFleetReviewStore({ fs, path, crypto, notesDir: root, now: () => now });
    let sensorOk = false;
    const service = createFleetReviewService({
      store,
      listTerrariums: () => [{ id: 'one', name: 'One', has_camera: false }],
      readBaseline: () => ({}),
      readConfig: () => ({}),
      readSensors: async () => (sensorOk ? {
        timestamp: nowIso,
        probe_series: [{ series_id: 'p1', recorded_label: 'Canopy', temp_c: 24, humidity_pct: 55, last_seen: nowIso }],
        readings: { Canopy: { temp_c: 24, humidity_pct: 55 } }
      } : null),
      readSensorHistory: async () => null,
      readCameras: async () => ({}),
      now: () => now
    });
    const first = (await service.getSnapshot()).items[0];
    await service.reviewItem({ issue_key: first.issue_key, evidence_fingerprint: first.evidence_fingerprint }, 'Keeper');
    sensorOk = true;
    service.invalidateCache();
    await service.getSnapshot({ fresh: true });
    const statePath = path.join(root, 'auth', 'fleet-review-state.json');
    const disk = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    expect(disk.entries[first.issue_key].cleared_at).not.toBeNull();
    delete disk.occurrences[first.issue_key];
    fs.writeFileSync(statePath, JSON.stringify(disk));
    sensorOk = false;
    service.invalidateCache();
    const recurring = (await service.getSnapshot({ fresh: true })).items[0];
    expect(recurring.occurrence_generation).toBe(2);
    const ack = await service.reviewItem({ issue_key: recurring.issue_key, evidence_fingerprint: recurring.evidence_fingerprint }, 'Keeper');
    expect(ack.ok).toBe(true);
    expect(ack.reviewed.occurrence_generation).toBe(2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
