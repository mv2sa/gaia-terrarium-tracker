'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  cameraIdentity,
  resolveCameraFilenameInstant,
  expectedWindowOverlapMs,
  createCameraBuzzAcquisition
} = require('../lib/buzz-cameras');
const { createBuzzAcquisition } = require('../lib/buzz-acquisition');
const { buzzFixture } = require('./helpers/buzz-store');

function writeFrame(timelapseDir, dateStr, filename, mtimeMs) {
  const [y, m, d] = dateStr.split('-');
  const dir = path.join(timelapseDir, y, m, d);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, filename);
  fs.writeFileSync(file, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  const sec = mtimeMs / 1000;
  fs.utimesSync(file, sec, sec);
  return file;
}

describe('Buzz Track 3: fixed camera frame provenance and photoperiod monitoring', () => {
  let root, timelapseDir, notesDir, f;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'gaia-buzz-cam-'));
    timelapseDir = path.join(root, 'timelapse');
    notesDir = path.join(root, 'notes');
    fs.mkdirSync(timelapseDir, { recursive: true });
    fs.mkdirSync(notesDir, { recursive: true });
    f = buzzFixture();
    f.store.setMonitoring(true);
  });

  afterEach(() => {
    f.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function writeBaseline(terrariumId, baseline) {
    const dir = path.join(notesDir, terrariumId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'enclosure_baseline.json'), JSON.stringify(baseline));
  }

  function pathsFor(id) {
    return { terrariumId: id, demo: false, baselineJsonFile: path.join(notesDir, id, 'enclosure_baseline.json') };
  }

  test('DST fall-back disambiguates against storage mtime and spring-forward nonexistent wall time returns null', () => {
    // America/Los_Angeles fall-back: 2026-11-01 01:30:00 occurs at 08:30Z (PDT, -7) and 09:30Z (PST, -8).
    const pdt = Date.parse('2026-11-01T08:30:00.000Z');
    const pst = Date.parse('2026-11-01T09:30:00.000Z');
    expect(resolveCameraFilenameInstant('20261101013000', pdt + 5000, 'America/Los_Angeles')).toBe(pdt);
    expect(resolveCameraFilenameInstant('20261101013000', pst + 5000, 'America/Los_Angeles')).toBe(pst);

    // America/Los_Angeles spring-forward: 2026-03-08 02:30:00 does not exist.
    expect(resolveCameraFilenameInstant('20260308023000', Date.parse('2026-03-08T10:30:00Z'), 'America/Los_Angeles')).toBeNull();
    expect(resolveCameraFilenameInstant('not-a-stamp', pdt, 'America/Los_Angeles')).toBeNull();
    expect(resolveCameraFilenameInstant('20260230120000', pdt, 'America/Los_Angeles')).toBeNull();
  });

  test('camera-only installation monitors cameras cleanly while camera-less and reference enclosures stay unconfigured', async () => {
    const baseAt = Date.parse('2026-07-05T15:00:00.000Z');
    let clock = baseAt;
    const registry = {
      terrariums: [
        { id: 'ambient', name: 'Room Reference', role: 'reference', has_camera: true, camera_prefix: 'ref' },
        { id: 'moss', name: 'Moss Box', has_camera: false, has_sensors: false }
      ]
    };
    const acquireEmpty = createBuzzAcquisition({
      hubFor: f.store.hubFor, now: () => clock, fs, path, timelapseDir,
      loadRegistry: () => registry, getTerrariumPaths: pathsFor, timezone: 'Etc/UTC'
    });
    f.setClock(clock);
    const emptySnap = f.store.observe(await acquireEmpty(new AbortController().signal));
    expect(emptySnap.coverage).toBe('unconfigured');
    expect(emptySnap.domains).toEqual({ sensors: 'unconfigured', historyDelivery: 'unconfigured', cameras: 'unconfigured' });
    expect(emptySnap.episodes).toEqual([]);

    // Add a camera-capable enclosure with photoperiod 07:00-19:00 UTC and a fresh frame at 15:00Z.
    registry.terrariums.push({ id: 'fern', name: 'Fern House', has_camera: true, camera_prefix: 'fern' });
    writeBaseline('fern', { schedules: { main_lights: [{ start_time: '07:00', end_time: '19:00' }] } });
    writeFrame(timelapseDir, '2026-07-05', 'fern_20260705150000.jpg', baseAt + 2000);
    // Manual uploads and foreign frames must be ignored.
    writeFrame(timelapseDir, '2026-07-05', 'uploaded_20260705150500.jpg', baseAt + 5 * 60000);

    const step = async minutes => {
      clock = baseAt + minutes * 60000;
      f.setClock(clock);
      let diag = null;
      const snap = f.store.observe(await acquireEmpty(new AbortController().signal), (_o, d) => { diag = d; });
      return { snap, diag };
    };

    const first = await step(0);
    expect(first.snap.coverage).toBe('available');
    expect(first.snap.domains).toEqual({ sensors: 'unconfigured', historyDelivery: 'unconfigured', cameras: 'available' });
    expect(first.snap.assessedCameras).toEqual(['fern']);
    expect(first.snap.waitingCameras).toEqual([]);
    expect(JSON.stringify(first.snap)).not.toContain(timelapseDir);

    // Stay silent across 120 minutes of lights-on; open at 125 minutes (>2h).
    for (let m = 5; m <= 120; m += 5) {
      expect((await step(m)).snap.episodes).toEqual([]);
    }
    const opened = (await step(125)).snap;
    expect(opened.episodes).toHaveLength(1);
    expect(opened.episodes[0]).toMatchObject({
      kind: 'camera', source: 'fern / Camera (fern)', openedAt: baseAt + 125 * 60000,
      affected: [{ terrarium: 'fern', label: 'Camera (fern)' }], alertEligible: true
    });
    expect(opened.episodes[0].events.map(e => e.at)).toEqual([baseAt, baseAt + 5 * 60000, baseAt + 125 * 60000]);

    // A newer verified frame recovers the episode cleanly.
    writeFrame(timelapseDir, '2026-07-05', 'fern_20260705171000.jpg', baseAt + 130 * 60000 + 1000);
    const recovered = (await step(130)).snap;
    expect(recovered.episodes[0]).toMatchObject({ id: opened.episodes[0].id, recoveredAt: baseAt + 130 * 60000, revision: 2 });
  });

  test('photoperiod lights-off pauses miss counter without overnight false alerts and still accepts dark recovery frames', async () => {
    // Lights on 07:00-19:00 UTC. Last frame at 18:45Z.
    const t0 = Date.parse('2026-07-05T18:45:00.000Z');
    let clock = t0;
    const registry = { terrariums: [{ id: 'fern', name: 'Fern House', has_camera: true, camera_prefix: 'fern' }] };
    writeBaseline('fern', { schedules: { main_lights: [{ start_time: '07:00', end_time: '19:00' }] } });
    writeFrame(timelapseDir, '2026-07-05', 'fern_20260705184500.jpg', t0 + 1000);
    const acquire = createCameraBuzzAcquisition({
      fs, path, timelapseDir, loadRegistry: () => registry, getTerrariumPaths: pathsFor,
      timezone: 'Etc/UTC', now: () => clock
    });

    const step = async iso => {
      clock = Date.parse(iso);
      f.setClock(clock);
      return f.store.observe({ at: clock, status: 'unconfigured', hub: '', probes: [], cameras: await acquire(new AbortController().signal) });
    };

    await step('2026-07-05T18:45:00.000Z');
    // 18:50, 18:55, 19:00 -> 15 min of lights-on elapsed.
    for (const min of ['18:50', '18:55', '19:00']) {
      expect((await step(`2026-07-05T${min}:00.000Z`)).episodes).toEqual([]);
    }
    // Walk through the entire 12-hour lights-off quiet period (19:05 -> 07:00 next day) in 5-min steps.
    for (let cursor = Date.parse('2026-07-05T19:05:00.000Z'); cursor <= Date.parse('2026-07-06T07:00:00.000Z'); cursor += 5 * 60000) {
      clock = cursor;
      f.setClock(clock);
      const snap = f.store.observe({ at: clock, status: 'unconfigured', hub: '', probes: [], cameras: await acquire(new AbortController().signal) });
      expect(snap.episodes).toEqual([]);
    }
    // Lights turn on at 07:00; 15 min already elapsed yesterday -> 105 min more at 08:45 (=120m exact, still closed), opens at 08:50 (125m > 120m).
    for (let cursor = Date.parse('2026-07-06T07:05:00.000Z'); cursor <= Date.parse('2026-07-06T08:45:00.000Z'); cursor += 5 * 60000) {
      clock = cursor;
      f.setClock(clock);
      const snap = f.store.observe({ at: clock, status: 'unconfigured', hub: '', probes: [], cameras: await acquire(new AbortController().signal) });
      expect(snap.episodes).toEqual([]);
    }
    const opened = await step('2026-07-06T08:50:00.000Z');
    expect(opened.episodes).toHaveLength(1);
    expect(opened.episodes[0].kind).toBe('camera');

    // Recovery during lights-off (20:00Z after gap/interruption) still recovers immediately!
    const darkAt = Date.parse('2026-07-06T20:00:00.000Z');
    writeFrame(timelapseDir, '2026-07-06', 'fern_20260706200000.jpg', darkAt);
    const recovered = await step('2026-07-06T20:00:00.000Z');
    expect(recovered.episodes[0].recoveredAt).toBe(darkAt);
  });

  test('future timestamps are quarantined across restarts and skewed or touched frames fail closed without faking recovery', async () => {
    const t0 = Date.parse('2026-07-05T10:00:00.000Z');
    let clock = t0;
    const registry = { terrariums: [{ id: 'fern', name: 'Fern House', has_camera: true, camera_prefix: 'fern' }] };
    writeBaseline('fern', { schedules: { main_lights: [{ start_time: '06:00', end_time: '22:00' }] } });
    writeFrame(timelapseDir, '2026-07-05', 'fern_20260705100000.jpg', t0);
    const acquire = createCameraBuzzAcquisition({
      fs, path, timelapseDir, loadRegistry: () => registry, getTerrariumPaths: pathsFor,
      timezone: 'Etc/UTC', now: () => clock
    });

    const step = async (minutes, store = f.store) => {
      clock = t0 + minutes * 60000;
      f.setClock(clock);
      let diag = null;
      const snap = store.observe({ at: clock, status: 'unconfigured', hub: '', probes: [], cameras: await acquire(new AbortController().signal) }, (_o, d) => { diag = d; });
      return { snap, diag };
    };

    for (let m = 0; m <= 125; m += 5) await step(m);
    const [openEp] = f.store.snapshot().episodes;
    expect(openEp.kind).toBe('camera');

    // Touching the existing old file (mtime now fresh, filename 130m old) -> skew, does NOT recover.
    const oldFile = path.join(timelapseDir, '2026', '07', '05', 'fern_20260705100000.jpg');
    const sec130 = (t0 + 130 * 60000) / 1000;
    fs.utimesSync(oldFile, sec130, sec130);
    const skewed = await step(130);
    expect(skewed.diag.cameras).toBe('camera_timestamp_skew');
    expect(skewed.snap.domains.cameras).toBe('partial');
    expect(skewed.snap.episodes[0].recoveredAt).toBeNull();

    // Future-dated frame (+60m) is quarantined across restart; catching up cannot recover it.
    writeFrame(timelapseDir, '2026-07-05', 'fern_20260705131500.jpg', t0 + 195 * 60000);
    const futureRes = await step(135);
    expect(futureRes.diag.cameras).toBe('camera_timestamp_future');
    const reopened = f.openStore();
    const caughtUp = await step(200, reopened);
    expect(caughtUp.diag.cameras).toBe('camera_timestamp_unverified');
    expect(caughtUp.snap.episodes[0].recoveredAt).toBeNull();

    // Only a genuinely later verified frame recovers the episode.
    writeFrame(timelapseDir, '2026-07-05', 'fern_20260705132500.jpg', t0 + 205 * 60000);
    const healed = await step(205, reopened);
    expect(healed.snap.episodes[0].recoveredAt).toBe(t0 + 205 * 60000);
  });

  test('unscheduled enclosure uses 24h fallback, pre-stale archives wait, and config/prefix changes retire cleanly', async () => {
    const t0 = Date.parse('2026-07-05T12:00:00.000Z');
    let clock = t0;
    const registry = { terrariums: [{ id: 'fern', name: 'Fern House', has_camera: true, camera_prefix: 'fern' }] };
    // No baseline file (ENOENT) -> 24h unscheduled fallback.
    // Pre-stale frame from 3 days ago stays in waitingCameras instead of opening immediately.
    writeFrame(timelapseDir, '2026-07-02', 'fern_20260702120000.jpg', Date.parse('2026-07-02T12:00:00.000Z'));
    const acquire = createCameraBuzzAcquisition({
      fs, path, timelapseDir, loadRegistry: () => registry, getTerrariumPaths: pathsFor,
      timezone: 'Etc/UTC', now: () => clock
    });

    const step = async minutes => {
      clock = t0 + minutes * 60000;
      f.setClock(clock);
      return f.store.observe({ at: clock, status: 'unconfigured', hub: '', probes: [], cameras: await acquire(new AbortController().signal) });
    };

    const waiting = await step(0);
    expect(waiting.domains.cameras).toBe('partial');
    expect(waiting.waitingCameras).toEqual([{ terrarium: 'fern', label: 'Camera (fern)' }]);
    expect(waiting.assessedCameras).toEqual([]);
    expect(waiting.episodes).toEqual([]);

    // Fresh frame arrives at t=5 -> baseline established; stays open-free for 24h, opens at 24h + 5m.
    writeFrame(timelapseDir, '2026-07-05', 'fern_20260705120500.jpg', t0 + 5 * 60000);
    expect((await step(5)).assessedCameras).toEqual(['fern']);
    for (let m = 10; m <= 1445; m += 5) {
      expect((await step(m)).episodes).toEqual([]);
    }
    const opened = await step(1450);
    expect(opened.episodes).toHaveLength(1);
    expect(opened.episodes[0].events[2].text).toContain('24 hours');

    // Renaming display name preserves identity and active episode.
    registry.terrariums[0].name = 'Fern Sanctuary';
    expect((await step(1455)).episodes[0]).toMatchObject({ id: opened.episodes[0].id, retiredAt: null });

    // Changing camera_prefix changes identity -> retires old episode cleanly.
    const oldId = cameraIdentity('fern', 'fern');
    expect(cameraIdentity('fern', 'fern2')).not.toBe(oldId);
    registry.terrariums[0].camera_prefix = 'fern2';
    const retired = await step(1460);
    expect(retired.episodes[0]).toMatchObject({ id: opened.episodes[0].id, retiredAt: t0 + 1460 * 60000, historyOnly: true });
  });

  test('fails closed on unreadable archive, symlinks, corrupt registry, ambiguous prefixes, corrupt baseline, and restore', async () => {
    const t0 = Date.parse('2026-07-05T12:00:00.000Z');
    const registry = {
      terrariums: [
        { id: 'fern', name: 'Fern House', has_camera: true, camera_prefix: 'same' },
        { id: 'cloud', name: 'Cloud Room', has_camera: true, camera_prefix: 'same' }
      ]
    };

    // Restore active -> partial restore_in_progress.
    const restoring = createCameraBuzzAcquisition({
      fs, path, timelapseDir, loadRegistry: () => registry, getTerrariumPaths: pathsFor,
      timezone: 'Etc/UTC', restoreBlocked: () => true, now: () => t0
    });
    expect(await restoring(new AbortController().signal)).toMatchObject({ status: 'partial', reason: 'restore_in_progress' });

    // Corrupt registry -> unknown camera_registry_invalid.
    const badReg = createCameraBuzzAcquisition({
      fs, path, timelapseDir, loadRegistry: () => { throw new Error('corrupt'); }, getTerrariumPaths: pathsFor,
      timezone: 'Etc/UTC', now: () => t0
    });
    expect(await badReg(new AbortController().signal)).toMatchObject({ status: 'unknown', reason: 'camera_registry_invalid' });

    // Missing TIMELAPSE_DIR -> unknown camera_archive_unavailable.
    const missingRoot = createCameraBuzzAcquisition({
      fs, path, timelapseDir: path.join(root, 'absent'), loadRegistry: () => registry, getTerrariumPaths: pathsFor,
      timezone: 'Etc/UTC', now: () => t0
    });
    expect(await missingRoot(new AbortController().signal)).toMatchObject({ status: 'unknown', reason: 'camera_archive_unavailable' });

    // Symlinked TIMELAPSE_DIR -> unknown camera_archive_unavailable.
    const symRoot = path.join(root, 'sym-timelapse');
    fs.symlinkSync(timelapseDir, symRoot);
    const symAcq = createCameraBuzzAcquisition({
      fs, path, timelapseDir: symRoot, loadRegistry: () => registry, getTerrariumPaths: pathsFor,
      timezone: 'Etc/UTC', now: () => t0
    });
    expect(await symAcq(new AbortController().signal)).toMatchObject({ status: 'unknown', reason: 'camera_archive_unavailable' });

    // Ambiguous duplicate prefixes -> both marked ambiguous -> evaluator reports partial camera_prefix_ambiguous.
    const ambigAcq = createCameraBuzzAcquisition({
      fs, path, timelapseDir, loadRegistry: () => registry, getTerrariumPaths: pathsFor,
      timezone: 'Etc/UTC', now: () => t0
    });
    const ambigObs = await ambigAcq(new AbortController().signal);
    expect(ambigObs.cameras.map(c => c.status)).toEqual(['ambiguous', 'ambiguous']);
    let diag = null;
    f.setClock(t0);
    const ambigSnap = f.store.observe({ at: t0, status: 'unconfigured', hub: '', probes: [], cameras: ambigObs }, (_o, d) => { diag = d; });
    expect(ambigSnap.domains.cameras).toBe('partial');
    expect(diag.cameras).toBe('camera_prefix_ambiguous');

    // Corrupt baseline JSON -> schedule_unavailable.
    const singleReg = { terrariums: [{ id: 'fern', name: 'Fern House', has_camera: true, camera_prefix: 'fern' }] };
    fs.mkdirSync(path.join(notesDir, 'fern'), { recursive: true });
    fs.writeFileSync(path.join(notesDir, 'fern', 'enclosure_baseline.json'), '{bad json');
    const badBaseAcq = createCameraBuzzAcquisition({
      fs, path, timelapseDir, loadRegistry: () => singleReg, getTerrariumPaths: pathsFor,
      timezone: 'Etc/UTC', now: () => t0
    });
    const badBaseObs = await badBaseAcq(new AbortController().signal);
    expect(badBaseObs.cameras[0].status).toBe('schedule_unavailable');

    // Pure overlap helper handles invalid/empty ranges safely.
    expect(expectedWindowOverlapMs({ available: false, entries: [] }, 100, 100, 'Etc/UTC')).toBe(0);
    expect(expectedWindowOverlapMs({ available: true, entries: [{ startMinutes: 420, endMinutes: 1140, timingMode: 'wall_clock_end', durationMinutes: null }] },
      Date.parse('2026-07-05T06:00:00Z'), Date.parse('2026-07-05T08:00:00Z'), 'Etc/UTC')).toBe(60 * 60 * 1000);
    expect(resolveCameraFilenameInstant('20260705120000', t0, 'Not/A_Timezone')).toBeNull();
  });

  test('covers symlinked frames, abort/timeout scan bounds, deleted frames, hardware-card photoperiod, and partial camera inventories', async () => {
    const t0 = Date.parse('2026-07-05T10:00:00.000Z');
    let clock = t0;
    const registry = { terrariums: [{ id: 'fern', name: 'Fern House', has_camera: true }] }; // legacy_single without prefix
    writeBaseline('fern', {
      hardware: [{ type: 'light', photoperiod_primary: true, timers: [{ start_time: '07:00', end_time: '19:00' }] }]
    });
    const frameFile = writeFrame(timelapseDir, '2026-07-05', 'cam_20260705100000.jpg', t0);
    // Add an earlier file, hidden/non-jpg files, and 35 harmless filler files to cover checkpoint yielding.
    writeFrame(timelapseDir, '2026-07-05', 'cam_20260705095500.jpg', t0 - 5 * 60000);
    fs.writeFileSync(path.join(timelapseDir, '2026', '07', '05', '.hidden.jpg'), 'x');
    for (let i = 0; i < 35; i += 1) {
      fs.writeFileSync(path.join(timelapseDir, '2026', '07', '05', `note-${i}.txt`), 'x');
    }

    const acquire = createCameraBuzzAcquisition({
      fs, path, timelapseDir, loadRegistry: () => registry, getTerrariumPaths: pathsFor,
      timezone: 'Etc/UTC', hardwareCardsEnabled: () => true, now: () => clock
    });

    // Baseline verified with hardware-card photoperiod and prefix-less legacy_single label ('Camera').
    f.setClock(clock);
    const first = f.store.observe({ at: clock, status: 'unconfigured', hub: '', probes: [], cameras: await acquire(new AbortController().signal) });
    expect(first.domains.cameras).toBe('available');
    expect(first.assessedCameras).toEqual(['fern']);

    // Delete all frames while TIMELAPSE_DIR stays healthy -> advances wait and opens after >2h lights-on.
    fs.unlinkSync(frameFile);
    fs.unlinkSync(path.join(timelapseDir, '2026', '07', '05', 'cam_20260705095500.jpg'));
    for (let m = 5; m <= 125; m += 5) {
      clock = t0 + m * 60000;
      f.setClock(clock);
      f.store.observe({ at: clock, status: 'unconfigured', hub: '', probes: [], cameras: await acquire(new AbortController().signal) });
    }
    expect(f.store.snapshot().episodes).toEqual([expect.objectContaining({
      kind: 'camera', source: 'fern / Camera', affected: [{ terrarium: 'fern', label: 'Camera' }]
    })]);

    // Symlinked file inside dated directory fails closed to unavailable for that owner.
    const target = path.join(root, 'outside.jpg');
    fs.writeFileSync(target, 'x');
    fs.symlinkSync(target, path.join(timelapseDir, '2026', '07', '05', 'cam_20260705121500.jpg'));
    const symFrameObs = await acquire(new AbortController().signal);
    expect(symFrameObs.cameras[0].status).toBe('unavailable');
    fs.unlinkSync(path.join(timelapseDir, '2026', '07', '05', 'cam_20260705121500.jpg'));

    // Aborted signal marks unfinished owners unavailable cleanly.
    const aborted = new AbortController();
    aborted.abort();
    const abortObs = await acquire(aborted.signal);
    expect(abortObs.cameras[0].status).toBe('unavailable');

    // Demo path returned by getTerrariumPaths fails closed to schedule_unavailable.
    const demoPathsAcq = createCameraBuzzAcquisition({
      fs, path, timelapseDir, loadRegistry: () => registry,
      getTerrariumPaths: () => ({ demo: true }), timezone: 'Etc/UTC', now: () => clock
    });
    expect((await demoPathsAcq(new AbortController().signal)).cameras[0].status).toBe('schedule_unavailable');

    // Evaluator edge cases: invalid frame payload, nonexistent DST time, partial inventory retaining missing camera, unknown, unconfigured.
    const stepRaw = (minutes, cameras) => {
      clock = t0 + minutes * 60000;
      f.setClock(clock);
      let diag = null;
      const snap = f.store.observe({ at: clock, status: 'unconfigured', hub: '', probes: [], cameras }, (_o, d) => { diag = d; });
      return { snap, diag };
    };
    const id = cameraIdentity('fern', null);
    expect(stepRaw(130, {
      status: 'ok', timezone: 'Etc/UTC', partial: false,
      cameras: [
        { terrarium: 'fern', prefix: null, identity: id, status: 'ok', frame: { stamp: 'bad', filenameAt: null, mtimeAt: NaN }, photoperiod: { available: false, entries: [] } },
        { terrarium: 'fern', prefix: null, identity: id, status: 'ok', frame: null, photoperiod: { available: false, entries: [] } }
      ]
    }).diag.cameras).toBe('camera_timestamp_unverified');
    expect(stepRaw(135, {
      status: 'ok', timezone: 'Etc/UTC', partial: false,
      cameras: [{ terrarium: 'fern', prefix: null, identity: id, status: 'ok', frame: { stamp: '20260705121500', filenameAt: null, mtimeAt: t0 + 135 * 60000 }, photoperiod: { available: false, entries: [] } }]
    }).diag.cameras).toBe('camera_timestamp_unverified');
    // Partial observation omitting fern preserves its open episode without retiring it.
    const partialMissing = stepRaw(140, { status: 'ok', timezone: 'Etc/UTC', partial: true, cameras: [] });
    expect(partialMissing.snap.domains.cameras).toBe('partial');
    expect(partialMissing.snap.episodes[0].retiredAt).toBeNull();
    // Partial camera observation resets wait cleanly.
    expect(stepRaw(142, { status: 'partial', reason: 'restore_in_progress', cameras: [] }).snap.domains.cameras).toBe('partial');
    // Unknown camera observation resets wait without retiring.
    expect(stepRaw(145, { status: 'unknown', reason: 'camera_archive_unavailable', cameras: [] }).snap.domains.cameras).toBe('unknown');
    // Removing a camera from a complete inventory retires it cleanly.
    const removedOne = stepRaw(148, { status: 'ok', timezone: 'Etc/UTC', partial: false, cameras: [] });
    expect(removedOne.snap.domains.cameras).toBe('unconfigured');
    expect(removedOne.snap.episodes[0].retiredAt).toBe(t0 + 148 * 60000);
    // Re-add and verify unconfigured retires cleanly as well, plus omitted getTerrariumPaths defaults to unscheduled.
    const noPathsAcq = createCameraBuzzAcquisition({
      fs, path, timelapseDir, loadRegistry: () => registry, timezone: 'Etc/UTC', now: () => clock
    });
    expect((await noPathsAcq(new AbortController().signal)).cameras[0].photoperiod.available).toBe(false);
    const retiredAll = stepRaw(150, { status: 'unconfigured', cameras: [] });
    expect(retiredAll.snap.domains.cameras).toBe('unconfigured');
  });

  test('switching from unscheduled to scheduled photoperiod resets accumulated elapsed wait instead of opening immediately', async () => {
    const t0 = Date.parse('2026-07-05T06:00:00.000Z');
    let clock = t0;
    const registry = { terrariums: [{ id: 'fern', name: 'Fern House', has_camera: true, camera_prefix: 'fern' }] };
    writeFrame(timelapseDir, '2026-07-05', 'fern_20260705060000.jpg', t0);
    const acquire = createCameraBuzzAcquisition({
      fs, path, timelapseDir, loadRegistry: () => registry, getTerrariumPaths: pathsFor,
      timezone: 'Etc/UTC', now: () => clock
    });

    const step = async minutes => {
      clock = t0 + minutes * 60000;
      f.setClock(clock);
      return f.store.observe({ at: clock, status: 'unconfigured', hub: '', probes: [], cameras: await acquire(new AbortController().signal) });
    };

    // Run 3 hours unscheduled (180m < 24h fallback window).
    for (let m = 0; m <= 180; m += 5) {
      expect((await step(m)).episodes).toEqual([]);
    }

    // Configure a 07:00-19:00 lighting schedule (2h lights-on window) at 09:05 (minute 185).
    // Accumulated 3h unscheduled wait MUST reset so 09:05 does NOT immediately open a false 2h incident!
    writeBaseline('fern', { schedules: { main_lights: [{ start_time: '07:00', end_time: '19:00' }] } });
    expect((await step(185)).episodes).toEqual([]);

    // Reopen store to prove persisted scheduleKey survives restart and continues counting cleanly.
    const reopened = f.openStore();
    for (let m = 190; m <= 305; m += 5) {
      clock = t0 + m * 60000;
      f.setClock(clock);
      expect(reopened.observe({ at: clock, status: 'unconfigured', hub: '', probes: [], cameras: await acquire(new AbortController().signal) }).episodes).toEqual([]);
    }
    clock = t0 + 310 * 60000;
    f.setClock(clock);
    const opened = reopened.observe({ at: clock, status: 'unconfigured', hub: '', probes: [], cameras: await acquire(new AbortController().signal) });
    expect(opened.episodes).toHaveLength(1);
    expect(opened.episodes[0]).toMatchObject({ kind: 'camera', openedAt: t0 + 310 * 60000 });
  });
});
