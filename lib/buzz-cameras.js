'use strict';

const { createHash, randomUUID } = require('node:crypto');
const {
  cameraOwnersFromRegistry,
  cameraOwnershipConfiguration,
  classifyCameraFrame,
  parseCameraFrameFilename
} = require('./camera-filename');
const { createCameraArchiveEnumerator } = require('./camera-archive-enumerator');
const { zonedWallTimeToInstant } = require('./trend-window');
const { resolveEffectivePhotoperiod } = require('./basking-probes');
const { expandMainLightsSchedule } = require('./sensor-report-daily-evidence');
const {
  timestamp, identifier, activeFor, openEpisode, finishEpisode
} = require('./buzz-episodes');

const CAMERA_FUTURE_SKEW_MS = 5 * 60 * 1000;
const CAMERA_PROVENANCE_SKEW_MS = 15 * 60 * 1000;
const CAMERA_PHOTOPERIOD_OVERDUE_MS = 2 * 60 * 60 * 1000;
const CAMERA_UNSCHEDULED_OVERDUE_MS = 24 * 60 * 60 * 1000;
const CAMERA_SCAN_TIMEOUT_MS = 5000;
const CAMERA_CHECK_STEP_MS = 5 * 60 * 1000;
const FRAME_STAMP = /^\d{14}$/;

function cameraIdentity(terrariumId, prefix) {
  const normalized = typeof prefix === 'string' && prefix.trim() ? prefix.trim().toLowerCase() : '';
  const mode = normalized ? 'prefix' : 'legacy_single';
  return createHash('sha256').update(JSON.stringify(['camera', terrariumId, mode, normalized])).digest('hex');
}

function scheduleIdentity(photoperiod, timezone) {
  if (!photoperiod?.available || !Array.isArray(photoperiod.entries) || !photoperiod.entries.length) {
    return 'unscheduled';
  }
  return createHash('sha256').update(JSON.stringify(['photoperiod', timezone || 'Etc/UTC', photoperiod.entries])).digest('hex');
}

function cameraLabel(prefix) {
  return typeof prefix === 'string' && prefix.trim() ? `Camera (${prefix.trim()})` : 'Camera';
}

function cameraScope(camera) {
  return { terrarium: camera.terrarium, label: cameraLabel(camera.prefix) };
}

function resolveCameraFilenameInstant(stamp, mtimeAt, timezone) {
  if (typeof stamp !== 'string' || !FRAME_STAMP.test(stamp)) return null;
  const parsed = parseCameraFrameFilename(`cam_${stamp}.jpg`);
  if (!parsed?.validTimestamp) return null;
  const dateStr = `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}`;
  const timeStr = `${stamp.slice(8, 10)}:${stamp.slice(10, 12)}:${stamp.slice(12, 14)}`;
  const tz = typeof timezone === 'string' && timezone.trim() ? timezone.trim() : 'Etc/UTC';
  let earlier, later;
  try {
    earlier = zonedWallTimeToInstant(dateStr, timeStr, tz, { disambiguation: 'earlier' });
    later = zonedWallTimeToInstant(dateStr, timeStr, tz, { disambiguation: 'later' });
  } catch {
    return null;
  }
  if (!Number.isFinite(earlier)) return null;
  if (earlier === later || !Number.isFinite(mtimeAt)) return earlier;
  return Math.abs(mtimeAt - earlier) <= Math.abs(mtimeAt - later) ? earlier : later;
}

function scheduleEntriesForExpand(entries) {
  const clock = minutes => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
  return entries.map(entry => ({
    start_time: clock(entry.startMinutes),
    end_time: clock(entry.endMinutes),
    timing_mode: entry.timingMode,
    duration_minutes: entry.durationMinutes
  }));
}

function expectedWindowOverlapMs(photoperiod, startMs, endMs, timezone) {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return 0;
  if (!photoperiod?.available || !Array.isArray(photoperiod.entries) || !photoperiod.entries.length) {
    return endMs - startMs;
  }
  const expanded = expandMainLightsSchedule({
    schedule: scheduleEntriesForExpand(photoperiod.entries),
    timezone: timezone || 'Etc/UTC',
    startMs,
    endMs
  });
  if (!expanded?.available) return endMs - startMs;
  const intervals = expanded.fullIntervals || expanded.intervals || [];
  let total = 0;
  for (const interval of intervals) {
    const start = Math.max(startMs, interval.start_ms);
    const end = Math.min(endMs, interval.end_ms);
    if (end > start) total += end - start;
  }
  return total;
}

function resetCamera(camera) {
  camera.observedSince = null;
  camera.observedExpectedMs = 0;
  camera.firstMissAt = null;
}

function retireCamera(state, camera, at) {
  finishEpisode(state, camera.rule, at, false, 'Camera configuration changed. Monitoring stopped for this source.');
}

function retireAllCameras(state, at) {
  for (const camera of state.cameras) retireCamera(state, camera, at);
  state.cameras = [];
}

function readPhotoperiod(ownerId, { fs, getTerrariumPaths, hardwareCardsEnabled }) {
  if (typeof getTerrariumPaths !== 'function') return { ok: true, photoperiod: { available: false, entries: [] } };
  let paths;
  try {
    paths = getTerrariumPaths(ownerId);
    if (!paths || paths.demo === true || typeof paths.baselineJsonFile !== 'string') {
      return { ok: false, photoperiod: { available: false, entries: [] } };
    }
    const raw = fs.readFileSync(paths.baselineJsonFile, 'utf8');
    const baseline = JSON.parse(raw);
    const resolved = resolveEffectivePhotoperiod(baseline, { hardwareCardsEnabled: Boolean(hardwareCardsEnabled?.()) });
    return {
      ok: true,
      photoperiod: resolved.available
        ? { available: true, entries: resolved.schedule.entries }
        : { available: false, entries: [] }
    };
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, photoperiod: { available: false, entries: [] } };
    return { ok: false, photoperiod: { available: false, entries: [] } };
  }
}

async function scanLatestOwnedFrames({ fs, path, timelapseDir, owners, pendingIds, signal, now, timeoutMs }) {
  const archive = createCameraArchiveEnumerator({ fs, path });
  const latestById = new Map(), dayCandidates = new Map();
  const pending = new Set(pendingIds);
  const started = now();
  let steps = 0;
  const safeStat = file => {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) throw new Error('Camera archive symlink unavailable');
    return stat;
  };
  try {
    for (const entry of archive.enumerate({ root: timelapseDir, mode: 'dated', rejectSymlinks: true, stat: safeStat })) {
      if (entry.type === 'checkpoint') {
        if (++steps % 32 === 0) await new Promise(resolve => setImmediate(resolve));
        if (signal?.aborted || now() - started > timeoutMs) {
          return { latestById, unavailableIds: new Set(pending) };
        }
      } else if (entry.type === 'file') {
        if (entry.filename.startsWith('.') || !entry.filename.toLowerCase().endsWith('.jpg')) continue;
        const parts = entry.relativePath.split('/');
        const expectedDate = parts.length >= 4 ? parts.slice(0, 3).join('-') : null;
        const owner = classifyCameraFrame(entry.filename, owners, { expectedDate });
        if (owner.status !== 'owned' || !pending.has(owner.ownerId)) continue;
        const prev = dayCandidates.get(owner.ownerId);
        const mtimeAt = Math.trunc(entry.stat.mtimeMs);
        if (!prev || owner.timestamp > prev.stamp ||
            (owner.timestamp === prev.stamp && (mtimeAt > prev.mtimeAt || (mtimeAt === prev.mtimeAt && entry.filename < prev.filename)))) {
          dayCandidates.set(owner.ownerId, { stamp: owner.timestamp, mtimeAt, filename: entry.filename });
        }
      } else if (entry.type === 'dayEnd') {
        for (const [id, candidate] of dayCandidates) {
          latestById.set(id, { stamp: candidate.stamp, mtimeAt: candidate.mtimeAt });
          pending.delete(id);
        }
        dayCandidates.clear();
        if (!pending.size) break;
      }
    }
    return { latestById, unavailableIds: new Set() };
  } catch {
    return { latestById, unavailableIds: new Set(pending) };
  }
}

function createCameraBuzzAcquisition({
  fs, path, timelapseDir, loadRegistry, getTerrariumPaths,
  timezone = 'Etc/UTC', hardwareCardsEnabled = () => false,
  restoreBlocked = () => false, now = Date.now, timeoutMs = CAMERA_SCAN_TIMEOUT_MS
}) {
  return async function acquireCameras(signal) {
    if (restoreBlocked()) {
      return { status: 'partial', reason: 'restore_in_progress', timezone, cameras: [], partial: true };
    }
    let registry;
    try {
      registry = loadRegistry({ strict: true });
    } catch {
      return { status: 'unknown', reason: 'camera_registry_invalid', timezone, cameras: [] };
    }
    const owners = cameraOwnersFromRegistry(registry);
    if (!owners.length) return { status: 'unconfigured', timezone, cameras: [] };
    const config = cameraOwnershipConfiguration(owners);
    const ambiguous = new Set(config.ambiguousOwnerIds || []);
    try {
      const rootStat = fs.lstatSync(timelapseDir);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        return { status: 'unknown', reason: 'camera_archive_unavailable', timezone, cameras: [] };
      }
    } catch {
      return { status: 'unknown', reason: 'camera_archive_unavailable', timezone, cameras: [] };
    }
    const scannable = owners.filter(owner => !ambiguous.has(owner.id)).map(owner => owner.id);
    const { latestById, unavailableIds } = scannable.length
      ? await scanLatestOwnedFrames({ fs, path, timelapseDir, owners, pendingIds: scannable, signal, now, timeoutMs })
      : { latestById: new Map(), unavailableIds: new Set() };
    const cameras = owners.map(owner => {
      const identity = cameraIdentity(owner.id, owner.cameraPrefix);
      if (ambiguous.has(owner.id)) {
        return { terrarium: owner.id, prefix: owner.cameraPrefix, identity, status: 'ambiguous', frame: null, photoperiod: { available: false, entries: [] } };
      }
      if (unavailableIds.has(owner.id)) {
        return { terrarium: owner.id, prefix: owner.cameraPrefix, identity, status: 'unavailable', frame: null, photoperiod: { available: false, entries: [] } };
      }
      const schedule = readPhotoperiod(owner.id, { fs, getTerrariumPaths, hardwareCardsEnabled });
      if (!schedule.ok) {
        return { terrarium: owner.id, prefix: owner.cameraPrefix, identity, status: 'schedule_unavailable', frame: null, photoperiod: { available: false, entries: [] } };
      }
      const latest = latestById.get(owner.id);
      const frame = latest ? {
        stamp: latest.stamp,
        filenameAt: resolveCameraFilenameInstant(latest.stamp, latest.mtimeAt, timezone),
        mtimeAt: latest.mtimeAt
      } : null;
      return { terrarium: owner.id, prefix: owner.cameraPrefix, identity, status: 'ok', frame, photoperiod: schedule.photoperiod };
    });
    return { status: 'ok', timezone, cameras, partial: false };
  };
}

function newCamera(row) {
  return {
    terrarium: row.terrarium,
    prefix: row.prefix || null,
    identity: row.identity,
    rule: randomUUID(),
    scheduleKey: null,
    lastFrameStamp: null,
    lastFrameAt: null,
    lastFrameMtimeAt: null,
    rejectedThroughStamp: null,
    observedSince: null,
    observedExpectedMs: 0,
    firstMissAt: null
  };
}

function advanceCameraWait(state, camera, photoperiod, at, prevCheckedAt, timezone, windowMs) {
  if (camera.observedSince === null) {
    camera.observedSince = at;
    camera.observedExpectedMs = 0;
    camera.firstMissAt = null;
    return { assessed: true, reason: null };
  }
  const delta = prevCheckedAt !== null && at > prevCheckedAt
    ? expectedWindowOverlapMs(photoperiod, prevCheckedAt, at, timezone)
    : 0;
  if (delta > 0) {
    camera.observedExpectedMs += delta;
    if (at - camera.lastFrameAt >= CAMERA_CHECK_STEP_MS && camera.firstMissAt === null) {
      camera.firstMissAt = at;
    }
    if (camera.observedExpectedMs > windowMs && !activeFor(state, camera.rule)) {
      const scheduled = Boolean(photoperiod?.available);
      openEpisode(state, {
        kind: 'camera',
        rule: camera.rule,
        source: `${camera.terrarium} / ${cameraLabel(camera.prefix)}`,
        affected: [cameraScope(camera)]
      }, at, [
        { at: camera.lastFrameAt, text: 'Last verified camera frame (filename and storage timestamps matched).' },
        {
          at: camera.firstMissAt,
          text: scheduled
            ? 'First expected lights-on check without a newer camera frame.'
            : 'First check without a newer camera frame.'
        },
        {
          at,
          text: scheduled
            ? 'Expected camera frames remained missing for more than 2 hours of scheduled lights-on time. Camera incident opened.'
            : 'Expected camera frames remained missing for more than 24 hours (no lighting schedule configured). Camera incident opened.'
        }
      ]);
    }
  }
  return { assessed: true, reason: null };
}

function updateCamera(state, camera, row, at, prevCheckedAt, timezone) {
  const photoperiod = row.photoperiod || { available: false, entries: [] };
  const windowMs = photoperiod.available ? CAMERA_PHOTOPERIOD_OVERDUE_MS : CAMERA_UNSCHEDULED_OVERDUE_MS;
  const nextScheduleKey = scheduleIdentity(photoperiod, timezone);
  if (camera.scheduleKey !== null && camera.scheduleKey !== nextScheduleKey) {
    // A schedule change (such as unscheduled -> 2h lights-on) invalidates previously
    // accumulated elapsed wait so an older policy cannot trigger an immediate false opening.
    resetCamera(camera);
  }
  camera.scheduleKey = nextScheduleKey;
  const frame = row.frame;
  if (!frame) {
    if (camera.lastFrameAt === null) {
      resetCamera(camera);
      return { assessed: false, reason: null };
    }
    return advanceCameraWait(state, camera, photoperiod, at, prevCheckedAt, timezone, windowMs);
  }
  const { stamp, filenameAt, mtimeAt } = frame;
  if (typeof stamp !== 'string' || !FRAME_STAMP.test(stamp) || !timestamp(mtimeAt)) {
    resetCamera(camera);
    return { assessed: false, reason: 'camera_timestamp_unverified' };
  }
  if ((timestamp(filenameAt) && filenameAt > at + CAMERA_FUTURE_SKEW_MS) || mtimeAt > at + CAMERA_FUTURE_SKEW_MS) {
    if (!camera.rejectedThroughStamp || stamp > camera.rejectedThroughStamp) {
      camera.rejectedThroughStamp = stamp;
    }
    resetCamera(camera);
    return { assessed: false, reason: 'camera_timestamp_future' };
  }
  if ((camera.rejectedThroughStamp && stamp <= camera.rejectedThroughStamp) ||
      (camera.lastFrameStamp && stamp < camera.lastFrameStamp)) {
    resetCamera(camera);
    return { assessed: false, reason: 'camera_timestamp_unverified' };
  }
  if (!timestamp(filenameAt) || Math.abs(mtimeAt - filenameAt) > CAMERA_PROVENANCE_SKEW_MS) {
    if (!camera.lastFrameStamp || stamp > camera.lastFrameStamp) camera.lastFrameStamp = stamp;
    resetCamera(camera);
    return { assessed: false, reason: !timestamp(filenameAt) ? 'camera_timestamp_unverified' : 'camera_timestamp_skew' };
  }
  const frameAt = Math.min(filenameAt, mtimeAt, at);
  const advanced = !camera.lastFrameStamp || stamp > camera.lastFrameStamp || camera.lastFrameAt === null;
  if (advanced) {
    if (camera.lastFrameAt === null) {
      const initialExpected = expectedWindowOverlapMs(photoperiod, frameAt, at, timezone);
      if (at - frameAt > CAMERA_UNSCHEDULED_OVERDUE_MS || initialExpected > windowMs) {
        resetCamera(camera);
        return { assessed: false, reason: null };
      }
    }
    camera.lastFrameStamp = stamp;
    camera.lastFrameAt = frameAt;
    camera.lastFrameMtimeAt = mtimeAt;
    camera.observedSince = at;
    camera.observedExpectedMs = 0;
    camera.firstMissAt = null;
    const episode = activeFor(state, camera.rule);
    if (episode && frameAt > episode.openedAt) {
      finishEpisode(state, camera.rule, at, true, 'A newer camera frame with verified filename and storage timestamps confirmed recovery.');
    }
    return { assessed: true, reason: null };
  }
  return advanceCameraWait(state, camera, photoperiod, at, prevCheckedAt, timezone, windowMs);
}

const CAMERA_STATUS_REASON = {
  ambiguous: 'camera_prefix_ambiguous',
  unavailable: 'camera_archive_unavailable',
  schedule_unavailable: 'camera_schedule_unavailable'
};

function evaluateCameras(state, cameraObs, at, prevCheckedAt) {
  if (!cameraObs) return { coverage: 'unconfigured', reason: null };
  if (cameraObs.status === 'unconfigured') {
    retireAllCameras(state, at);
    return { coverage: 'unconfigured', reason: null };
  }
  if (cameraObs.status === 'partial') {
    state.cameras.forEach(resetCamera);
    return { coverage: 'partial', reason: cameraObs.reason || 'camera_archive_unavailable' };
  }
  if (cameraObs.status !== 'ok' || !Array.isArray(cameraObs.cameras)) {
    state.cameras.forEach(resetCamera);
    return { coverage: 'unknown', reason: cameraObs.reason || 'camera_archive_unavailable' };
  }
  const timezone = typeof cameraObs.timezone === 'string' && cameraObs.timezone ? cameraObs.timezone : 'Etc/UTC';
  const previous = new Map(state.cameras.map(cam => [cam.terrarium, cam]));
  const current = [];
  const seen = new Set();
  let assessed = cameraObs.partial !== true;
  let reason = cameraObs.reason || null;
  for (const row of cameraObs.cameras) {
    if (!row || !identifier(row.terrarium) || seen.has(row.terrarium)) {
      assessed = false;
      reason ||= 'camera_registry_invalid';
      continue;
    }
    seen.add(row.terrarium);
    let camera = previous.get(row.terrarium);
    previous.delete(row.terrarium);
    if (row.status !== 'ok' || !identifier(row.identity)) {
      assessed = false;
      reason ||= CAMERA_STATUS_REASON[row.status] || 'camera_archive_unavailable';
      if (camera) {
        resetCamera(camera);
        current.push(camera);
      }
      continue;
    }
    if (camera && camera.identity !== row.identity) {
      retireCamera(state, camera, at);
      camera = null;
    }
    if (!camera) camera = newCamera(row);
    const outcome = updateCamera(state, camera, row, at, prevCheckedAt, timezone);
    if (!outcome.assessed) assessed = false;
    if (outcome.reason && !reason) reason = outcome.reason;
    current.push(camera);
  }
  for (const camera of previous.values()) {
    if (cameraObs.partial === true) {
      resetCamera(camera);
      current.push(camera);
    } else {
      retireCamera(state, camera, at);
    }
  }
  state.cameras = current;
  if (!assessed) return { coverage: 'partial', reason };
  return { coverage: current.length ? 'available' : 'unconfigured', reason: null };
}

module.exports = {
  cameraIdentity,
  resolveCameraFilenameInstant,
  expectedWindowOverlapMs,
  resetCamera,
  createCameraBuzzAcquisition,
  evaluateCameras
};
