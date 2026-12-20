'use strict';

const {
  CAMERA_PREFIX_REQUIRED,
  cameraOwnersFromRegistry,
  cameraConfigurationError,
  selectOwnedCameraFrames
} = require('../camera-filename');
// Committed demo assets are URL references, never raw frames on the real filesystem.
const { parseDemoAssetId } = require('../arcadia/asset-resolver');
const { resolveScopedTerrariumPaths } = require('../resolve-scoped-terrarium-paths');
const { frameStatIdentity } = require('../timelapse-frame-staging');
const { createCameraArchiveEnumerator } = require('../camera-archive-enumerator');
const { findLatestImagesAsync: findLatestImagesAsyncHelper } = require('../camera-archive-latest');
const {
  buildFfmpegConcatList,
  findLatestGeneratedTimelapseVideo: findLatestGeneratedTimelapseVideoHelper,
  listGeneratedTimelapseVideos: listGeneratedTimelapseVideosHelper,
  deleteGeneratedTimelapseVideo: deleteGeneratedTimelapseVideoHelper
} = require('../timelapse-video-artifacts');
const { executePrepareRenderFrames } = require('../timelapse-stabilization-status');
const { knownSelectionBytes } = require('../timelapse-selection-size');
const {
  normalizeRange,
  parseFrameDateTime,
  createTimestampSummary,
  buildCoverage,
  sortFramePaths
} = require('../timelapse-coverage');
const {
  completedInventory,
  skippedInventory,
  probeArchiveInventory
} = require('../timelapse-archive-availability');

const IR_SATURATION_FLOOR = 8;
const DAILY_BEST_FOG_FLOOR = 7.5;
const DAILY_BEST_DARK_FLOOR = 30;
const DAILY_BEST_FOG_RELATIVE = 0.45;

function frameQualifies(result, { darkEnabled, blurEnabled, fogEnabled, blurThreshold, darkFloor, fogThreshold }) {
  if (!result || !result.metrics) return false;
  const m = result.metrics;
  if (m.saturation_mean < IR_SATURATION_FLOOR) return false;            // IR always on
  if (darkEnabled && m.brightness_mean < darkFloor) return false;
  if (fogEnabled && m.detail_score < fogThreshold) return false;
  if (blurEnabled && (result.out_of_focus || m.focus_score < blurThreshold)) return false;
  return true;
}

function isDemoAssetReference(imagePath) {
  return parseDemoAssetId(imagePath) !== null;
}

function createTimelapseService(deps) {
  const {
    fs,
    path,
    timelapseDir,
    legacyTimelapseDirs,
    skippedTimelapseImageCache,
    renderStates,
    scanFrameQuality,
    stageFrames,
    checkSelectedScratchBytes,
    probeRenderStorage,
    stabilizeStagedFrames,
    isWithinPath,
    observationJsonlPath,
    getTerrariumPaths,
    pathInsideDir = deps.pathInsideDir || deps.isWithinPath,
    resolveTerrarium,
    getTerrariumTimelapseOutputDir,
    getTerrariumTimelapseVideoPath,
    getTerrariumTimelapseVideoUrl,
    loadRegistry,
    logger = console,
    runtimeLifecycle
  } = deps;

  const LOW_LIGHT_DARK_PCT_THRESHOLD = 35;
  const archive = createCameraArchiveEnumerator({ fs, path });
  const LOW_LIGHT_AVG_ZONE_MEAN_THRESHOLD = 90;
  const controllers = new Set();
  runtimeLifecycle?.registerCancellation('timelapse-preparation', () => {
    for (const controller of controllers) controller.abort();
  });
  const ownedPreparation = operation => async (tPaths, options = {}) => {
    const execute = async () => {
      const controller = new AbortController();
      const abort = () => controller.abort();
      controllers.add(controller);
      options.signal?.addEventListener('abort', abort, { once: true });
      if (options.signal?.aborted) abort();
      try { return await operation(tPaths, { ...options, signal: controller.signal }); }
      finally { controllers.delete(controller); options.signal?.removeEventListener('abort', abort); }
    };
    return runtimeLifecycle.run('timelapse-preparation', execute);
  };

function readCameraOwners(source, { strict = false } = {}) {
  try {
    // Forward strict: loadRegistry itself fails soft to an empty registry by default, so without
    // this a registry fault reaches the caller as "no camera owners" and becomes "no frame found".
    return cameraOwnersFromRegistry(loadRegistry({ strict }));
  } catch (err) {
    // A status caller must be able to tell "registry unreadable" from "no owners": collapsing both
    // to null makes an infrastructure fault look like a camera with no frames.
    if (strict) throw err;
    const warn = typeof logger.warn === 'function' ? logger.warn.bind(logger) : logger.log.bind(logger);
    warn(`[${source}] Rejecting camera frames because the registry could not be loaded: ${err.message}`);
    return null;
  }
}

function selectCameraFilenames(filenames, {
  cameraPrefix,
  terrariumId,
  expectedDate,
  cameraOwners,
  source = 'timelapse'
}) {
  const owners = cameraOwners || readCameraOwners(source);
  if (!owners) return [];
  const selection = selectOwnedCameraFrames(filenames, {
    cameraOwners: owners,
    cameraPrefix,
    terrariumId,
    expectedDate
  });
  if (selection.configurationError) {
    throw cameraConfigurationError(selection.configurationError);
  }
  const warn = typeof logger.warn === 'function' ? logger.warn.bind(logger) : logger.log.bind(logger);
  for (const rejection of selection.rejected) {
    warn(`[${source}] Rejecting "${rejection.filename}": camera ownership status is ${rejection.classification.status}.`);
  }
  return selection.selected;
}

function fileMatchesCameraPrefix(filename, cameraPrefix, expectedDate = null) {
  return selectCameraFilenames([filename], { cameraPrefix, expectedDate }).length === 1;
}

function normalizeTimelapseImagePath(imagePath) {
  if (typeof imagePath !== 'string' || imagePath.trim() === '') {
    return imagePath;
  }
  if (isDemoAssetReference(imagePath)) {
    return imagePath;
  }

  const resolvedImagePath = path.resolve(imagePath);
  if (fs.existsSync(resolvedImagePath)) {
    return resolvedImagePath;
  }

  const resolvedTimelapseDir = path.resolve(timelapseDir);
  for (const legacyDir of legacyTimelapseDirs) {
    const resolvedLegacyDir = path.resolve(legacyDir);
    if (resolvedLegacyDir === resolvedTimelapseDir || !isWithinPath(resolvedLegacyDir, resolvedImagePath)) {
      continue;
    }

    const rebasedPath = path.join(resolvedTimelapseDir, path.relative(resolvedLegacyDir, resolvedImagePath));
    if (fs.existsSync(rebasedPath)) {
      return rebasedPath;
    }
  }

  // Historical observation entries can carry absolute image roots from earlier
  // deployments (a native repo path, an /mnt bind, or the /data container mount).
  // When none of the configured legacy dirs match, self-heal by rebasing the stored
  // frame's YYYY/MM/DD/<filename> tail onto the current timelapse dir. The tail is a
  // fixed date structure plus a single filename segment, so the result is always a
  // real frame inside the timelapse dir with no path-traversal surface.
  const tailMatch = imagePath.match(/(\d{4})[/\\](\d{2})[/\\](\d{2})[/\\]([^/\\]+)$/);
  if (tailMatch) {
    const [, year, month, day, filename] = tailMatch;
    const tailRebasedPath = path.join(resolvedTimelapseDir, year, month, day, filename);
    if (isWithinPath(resolvedTimelapseDir, tailRebasedPath) && fs.existsSync(tailRebasedPath)) {
      return tailRebasedPath;
    }
  }

  return resolvedImagePath;
}

function timelapseImageUrl(imagePath, terrariumId) {
  const normalizedPath = normalizeTimelapseImagePath(imagePath);
  const demoAssetId = parseDemoAssetId(normalizedPath);
  if (demoAssetId) {
    return `/api/images/timelapse/demo-asset/${encodeURIComponent(demoAssetId)}`;
  }
  const relativePath = path.relative(path.resolve(timelapseDir), normalizedPath);
  const encodedPath = relativePath
    .split(path.sep)
    .map(segment => encodeURIComponent(segment))
    .join('/');
  const scope = terrariumId
    ? `?terrarium=${encodeURIComponent(terrariumId)}`
    : '';
  return `/api/images/timelapse/${encodedPath}${scope}`;
}

// `strict` is additive and opt-in. By default this swallows traversal faults and falls back to a
// recursive scan, ultimately returning null, which is right for rendering callers that should
// degrade quietly. A STATUS caller cannot use that: "null" would make an unreadable directory
// indistinguishable from "this camera has no frames", reporting an infrastructure failure as a
// routine one. Strict callers get the error instead.
function findLatestImage(cameraPrefix, { strict = false, cameraOwners: explicitCameraOwners = null } = {}) {
  // existsSync() answers false for EACCES and ENOTDIR as well as genuine absence, so a strict
  // caller cannot use it: an unreadable root would silently become "no frames".
  if (strict) {
    // Strict callers are asking a status question about a CONFIGURED camera, so an absent media
    // root is a misconfiguration (typoed TIMELAPSE_DIR, failed mount), not an ordinary empty
    // folder. Reporting it as "no frames" would point a keeper at a healthy camera.
    fs.statSync(timelapseDir);
  } else if (!fs.existsSync(timelapseDir)) {
    return null;
  }
  const cameraOwners = Array.isArray(explicitCameraOwners) ? explicitCameraOwners : readCameraOwners('latest-image', { strict });
  if (!cameraOwners) return null;
  const eligible = entry => {
    if (!entry.filename.toLowerCase().endsWith('.jpg') || entry.filename.startsWith('.')) return false;
    const parts = entry.relativePath.split('/');
    const expectedDate = parts.length >= 4 ? parts.slice(0, 3).join('-') : null;
    return selectCameraFilenames([entry.filename], { cameraPrefix, expectedDate, cameraOwners, source: 'latest-image' }).length > 0;
  };

  try {
    let latest;
    for (const entry of archive.enumerate({ root: timelapseDir, eligible })) {
      if (entry.type === 'dayEnd' && latest) return latest.path;
      if (entry.type !== 'file') continue;
      if (!latest || entry.stat.mtimeMs > latest.stat.mtimeMs ||
          (entry.stat.mtimeMs === latest.stat.mtimeMs && entry.filename < latest.filename)) latest = entry;
    }
    return null;
  } catch (e) {
    if (e.code === CAMERA_PREFIX_REQUIRED) throw e;
    if (strict) throw e;
    logger.error('Error finding latest image:', e);
    // Fallback to recursive traverse
    try {
      let latestFile = null;
      let latestTime = 0;
      for (const entry of archive.enumerate({ root: timelapseDir, mode: 'recursive', eligible })) {
          if (entry.type === 'file') {
            if (entry.stat.mtimeMs > latestTime) {
              latestTime = entry.stat.mtimeMs;
              latestFile = entry.path;
            }
          }
      }
      return latestFile;
    } catch (fallbackError) {
      if (fallbackError.code === CAMERA_PREFIX_REQUIRED) throw fallbackError;
      return null;
    }
  }
}

function cameraFramesForDate(dateStr, cameraPrefix = '', terrariumId = null) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || ''))) return [];
  const [year, month, day] = dateStr.split('-');
  const dir = path.join(timelapseDir, year, month, day);
  if (!fs.existsSync(dir)) return [];
  const cameraOwners = readCameraOwners('camera-uploads');
  if (!cameraOwners) return [];
  const frames = [];
  const eligible = entry => !entry.filename.startsWith('.') && entry.filename.toLowerCase().endsWith('.jpg') &&
    selectCameraFilenames([entry.filename], { cameraPrefix, terrariumId, expectedDate: dateStr, cameraOwners, source: 'camera-uploads' }).length > 0;
  for (const entry of archive.enumerate({ root: dir, mode: 'day', eligible })) {
    if (entry.type === 'file') frames.push({ path: entry.path, mtimeMs: entry.stat.mtimeMs, mtime: entry.stat.mtime });
  }
  return frames.sort((a, b) => a.mtimeMs - b.mtimeMs || a.path.localeCompare(b.path));
}

function isBlurryObservationEntry(entry) {
  return String(entry?.sharpness?.status || '').toLowerCase() === 'blurry';
}

function getAverageZoneMean(entry) {
  const means = Object.values(entry?.zones || {})
    .map(zone => Number(zone?.mean))
    .filter(Number.isFinite);

  if (means.length === 0) {
    return null;
  }

  return means.reduce((sum, value) => sum + value, 0) / means.length;
}

function isLowLightObservationEntry(entry) {
  const darkPct = Number(entry?.color?.dark_pct);
  if (Number.isFinite(darkPct) && darkPct >= LOW_LIGHT_DARK_PCT_THRESHOLD) {
    return true;
  }

  const averageZoneMean = getAverageZoneMean(entry);
  return averageZoneMean !== null && averageZoneMean < LOW_LIGHT_AVG_ZONE_MEAN_THRESHOLD;
}

function isHighlyCondensedObservationEntry(entry) {
  const fog = Number(entry?.condensation?.fog_pct);
  const cond = Number(entry?.condensation?.top_condensation_pct);

  if (Number.isFinite(fog) && fog >= 20) {
    return true;
  }
  if (Number.isFinite(cond) && cond >= 20) {
    return true;
  }
  return false;
}

function shouldSkipTimelapseObservationEntry(entry) {
  return isBlurryObservationEntry(entry) || isLowLightObservationEntry(entry) || isHighlyCondensedObservationEntry(entry);
}

function getTimelapsePhotoDate(photoPath) {
  const relativePath = path.relative(path.resolve(timelapseDir), path.resolve(photoPath));
  if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
    return null;
  }

  const [year, month, day] = relativePath.split(path.sep);
  if (/^\d{4}$/.test(year) && /^\d{2}$/.test(month) && /^\d{2}$/.test(day)) {
    return `${year}-${month}-${day}`;
  }

  return null;
}

function getObservationFileSignature(files) {
  return files.map(filePath => {
    const stats = fs.statSync(filePath);
    return `${filePath}:${stats.mtimeMs}:${stats.size}`;
  }).join('|');
}

function getSkippedTimelapseImagePaths(terrariumIdOrTPaths, photoPaths = null) {
  const tPaths = resolveScopedTerrariumPaths(terrariumIdOrTPaths, getTerrariumPaths);
  const OBSERVATIONS_DIR = tPaths.observationsDir;
  const skippedImages = new Set();
  if (!fs.existsSync(OBSERVATIONS_DIR)) return skippedImages;

  let files;
  let cacheScope = 'all';
  if (Array.isArray(photoPaths)) {
    const dates = [...new Set(photoPaths.map(getTimelapsePhotoDate).filter(Boolean))].sort();
    cacheScope = dates.join(',');
    files = dates
      .map(date => observationJsonlPath(OBSERVATIONS_DIR, date))
      .filter(Boolean)
      .filter(filePath => fs.existsSync(filePath));
  } else {
    files = fs.readdirSync(OBSERVATIONS_DIR)
      .filter(f => f.endsWith('-observations.jsonl'))
      .sort()
      .map(file => path.join(OBSERVATIONS_DIR, file));
  }

  const cacheKey = `${tPaths.terrariumId}:${OBSERVATIONS_DIR}:${cacheScope}`;
  const signature = getObservationFileSignature(files);
  const cached = skippedTimelapseImageCache.get(cacheKey);
  if (cached && cached.signature === signature) {
    return new Set(cached.skippedImages);
  }

  for (const filePath of files) {
    const lines = fs.readFileSync(filePath, 'utf8').split('\n').filter(l => l.trim());
    for (const line of lines) {
      try {
        const entry = JSON.parse(line);
        if (!entry.image || !shouldSkipTimelapseObservationEntry(entry)) {
          continue;
        }
        if (entry.image.includes('/photos/') || entry.image.includes('uploaded_')) {
          continue;
        }

        skippedImages.add(path.resolve(normalizeTimelapseImagePath(entry.image)));
      } catch (_) {}
    }
  }

  skippedTimelapseImageCache.set(cacheKey, {
    signature,
    skippedImages: [...skippedImages]
  });

  return skippedImages;
}

function parseClockToMinutes(value) {
  if (typeof value !== 'string') return null;
  const m = value.match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const hours = parseInt(m[1], 10);
  const minutes = parseInt(m[2], 10);
  if (hours > 23 || minutes > 59) return null;
  return (hours * 60) + minutes;
}

function frameTimeInfo(photoPath) {
  return parseFrameDateTime(photoPath, path.basename(photoPath));
}

function extractFrameDateTime(photoPath) {
  const info = frameTimeInfo(photoPath);
  return info && { dateStr: info.dateStr, minutes: info.minutes };
}

function timelapseRangeIsActive(range) {
  return !!(range && (range.startDate || range.endDate || range.startMinute != null || range.endMinute != null));
}

function frameWithinTimelapseRange(info, range) {
  if (!info) return false;
  if (range.startDate && info.dateStr < range.startDate) return false;
  if (range.endDate && info.dateStr > range.endDate) return false;
  if (range.startMinute != null || range.endMinute != null) {
    if (info.minutes == null) return false;
    if (range.startMinute != null && info.minutes < range.startMinute) return false;
    if (range.endMinute != null && info.minutes > range.endMinute) return false;
  }
  return true;
}

function* photoEntries(dir, cameraPrefix, terrariumId, inheritedOwners, range = {}) {
  if (!safeFrameStat(dir, true)) return;
  const cameraOwners = inheritedOwners || readCameraOwners('all-photo-timelapse');
  if (!cameraOwners) return;
  for (const entry of archive.enumerate({ root: dir, mode: 'recursive', start: range.startDate, end: range.endDate,
    stat: file => safeFrameStat(file, true) })) {
    if (entry.type === 'checkpoint') { yield entry; continue; }
    // Recursive enumeration emits only checkpoints and files.
    const file = entry.filename, filePath = entry.path;
    if ((file.toLowerCase().endsWith('.jpg') || file.toLowerCase().endsWith('.jpeg')) &&
        !file.startsWith('.')) {
      const relative = path.relative(timelapseDir, filePath).split(path.sep);
      const expectedDate = relative.length >= 4 &&
          /^\d{4}$/.test(relative[0]) && /^\d{2}$/.test(relative[1]) && /^\d{2}$/.test(relative[2])
        ? `${relative[0]}-${relative[1]}-${relative[2]}`
        : null;
      if (selectCameraFilenames([file], {
        cameraPrefix,
        terrariumId,
        expectedDate,
        cameraOwners,
        source: 'all-photo-timelapse'
      }).length) {
        yield entry;
      }
    }
  }
}

function getAllPhotosRecursive(dir, cameraPrefix = '', terrariumId = null, inheritedOwners = null) {
  const results = [];
  for (const entry of photoEntries(dir, cameraPrefix, terrariumId, inheritedOwners)) {
    if (entry.type === 'file') results.push(entry.path);
  }
  return results;
}

function safeFrameStat(filename, allowDirectory = false, bigint = false) {
  const root = path.resolve(timelapseDir);
  const target = path.resolve(filename);
  if (!isWithinPath(root, target) || /[\r\n\0]/.test(target)) return null;
  try {
    // Inspect ancestors as well as the final entry: realpath containment alone allows
    // symlinks within the root and lstat alone allows symlinked parent directories.
    let current = target;
    while (true) {
      if (fs.lstatSync(current).isSymbolicLink()) return null;
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
    if (!isWithinPath(fs.realpathSync(root), fs.realpathSync(target))) return null;
    const stat = fs.lstatSync(target, { bigint });
    return stat.isFile() || (allowDirectory && stat.isDirectory()) ? stat : null;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) return null;
    throw error;
  }
}

function exactFrameIdentity(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

function statMilliseconds(ns) {
  // Match Node's legacy numeric Stats conversion for existing cache and staging identities.
  const second = 1_000_000_000n;
  const nanos = ((ns % second) + second) % second;
  return Number((ns - nanos) / second) * 1000 + Number(nanos) / 1e6;
}

function legacyFrameIdentity(stat) {
  return frameStatIdentity({ dev: Number(stat.dev), ino: Number(stat.ino), size: Number(stat.size),
    mtimeMs: statMilliseconds(stat.mtimeNs), ctimeMs: statMilliseconds(stat.ctimeNs) });
}

function getDailyBestFrameDuration(photoCount, {
  targetDurationSeconds = 10,
  minFrameDurationSeconds = 0.1,
  maxFrameDurationSeconds = 0.5
} = {}) {
  if (!Number.isFinite(photoCount) || photoCount <= 0) {
    return maxFrameDurationSeconds;
  }
  return Math.min(
    maxFrameDurationSeconds,
    Math.max(minFrameDurationSeconds, targetDurationSeconds / photoCount)
  );
}

function pickDailyBestFrames({ measurements, quality }) {
  const framesByDate = new Map();
  for (const [photo, result] of measurements.entries()) {
    const dt = extractFrameDateTime(photo);
    if (!dt) { quality.excluded_timestamp++; continue; }
    const { dateStr, minutes } = dt;
    if (!framesByDate.has(dateStr)) framesByDate.set(dateStr, []);
    framesByDate.get(dateStr).push({
      photo,
      minutes,
      result,
      metrics: result.metrics,
      out_of_focus: result.out_of_focus
    });
  }

  const photos = [];
  const sortedDates = [...framesByDate.keys()].sort();
  for (const dateStr of sortedDates) {
    const dayFrames = framesByDate.get(dateStr);
    const daylight = dayFrames.filter(f => f.metrics && f.metrics.saturation_mean >= IR_SATURATION_FLOOR);
    // Every IR or measurement-less frame is a quality rejection, even on a day that has a winner.
    quality.excluded_quality += dayFrames.length - daylight.length;
    if (daylight.length === 0) continue;

    const dayMaxDetail = Math.max(...daylight.map(f => f.metrics.detail_score));
    const fogFloor = Math.max(DAILY_BEST_FOG_FLOOR, DAILY_BEST_FOG_RELATIVE * dayMaxDetail);
    const qualifying = daylight.filter(f => f.metrics.detail_score >= fogFloor && f.metrics.brightness_mean >= DAILY_BEST_DARK_FLOOR);
    quality.excluded_quality += daylight.length - qualifying.length;
    if (qualifying.length > 0) {
      qualifying.sort((a, b) => (
        b.metrics.detail_score - a.metrics.detail_score ||
        b.metrics.focus_score - a.metrics.focus_score ||
        a.photo.localeCompare(b.photo)
      ));
      photos.push(qualifying[0].photo);
      // Eligible alternatives were intentionally not chosen for the date; not quality failures.
      quality.excluded_sampling += qualifying.length - 1;
    }
  }
  return photos;
}

function collectAllModeFrames({ quality, identities, measurements, darkEnabled, blurEnabled, fogEnabled, blurThreshold, darkFloor, fogThreshold }) {
  const photos = [];
  if (quality.enabled && identities.size) {
    for (const [photo, result] of measurements.entries()) {
      if (frameQualifies(result, { darkEnabled, blurEnabled, fogEnabled, blurThreshold, darkFloor, fogThreshold })) {
        photos.push(photo);
      } else {
        quality.excluded_quality++;
      }
    }
  } else {
    photos.push(...identities.keys());
  }
  return photos;
}

// One bounded traversal implementation for the authoritative selection and the optional
// availability probe, so both honour the same entry budget, cancellation and ownership rules.
async function walkOwnedPhotos(tPaths, owners, range, signal, onFile) {
  let checkpoints = 0;
  for (const entry of photoEntries(timelapseDir, tPaths.terrarium?.camera_prefix || '', tPaths.terrariumId, owners, range)) {
    if (entry.type === 'checkpoint') {
      if (++checkpoints % 32 === 0) await new Promise(resolve => setImmediate(resolve));
      if (signal?.aborted) throw new Error('Timelapse preparation aborted.');
    } else onFile(entry);
  }
}

function bindCandidateIdentities(selected, legacy, quality, forEncoding) {
  const identities = new Map();
  const expectedIdentities = new Map();
  const sourceSizes = forEncoding && checkSelectedScratchBytes ? new Map() : null;
  const parents = {};
  for (const photo of selected) {
    if (legacy.has(path.resolve(photo))) { quality.excluded_legacy++; continue; }
    const stat = safeFrameStat(photo, false, true);
    if (!stat) { quality.unavailable++; continue; }
    identities.set(photo, legacyFrameIdentity(stat));
    expectedIdentities.set(photo, exactFrameIdentity(stat));
    sourceSizes?.set(photo, Number(stat.size));
    if (forEncoding) {
      let directory = path.dirname(photo);
      while (!parents[directory]) {
        const parentStat = fs.lstatSync(directory);
        parents[directory] = `${parentStat.dev}:${parentStat.ino}`;
        directory = path.dirname(directory);
      }
    }
  }
  return { identities, expectedIdentities, sourceSizes, parents };
}

async function selectRenderFrames(tPaths, options = {}) {
  const legacyOff = options.skipBlurry === false || options.skipBlurry === 'false';
  const {
    signal,
    includeArchiveAvailability = false,
    forEncoding = false,
    mode = 'all',
    darkEnabled = legacyOff ? false : true,
    blurEnabled = legacyOff ? false : true,
    fogEnabled = legacyOff ? false : true,
    blurThreshold = 120,
    darkFloor = 30,
    fogThreshold = 8,
    onProgress
  } = options;
  if (signal?.aborted) throw new Error('Timelapse preparation aborted.');
  // Reject an invalid range before any registry or filesystem work; never widen it.
  const requested = normalizeRange(options.range);
  const owners = readCameraOwners('timelapse-selection', { strict: true });
  if (!tPaths.terrariumId || !owners.some(owner => owner.id === tPaths.terrariumId)) {
    throw new Error('Unknown timelapse camera scope.');
  }
  const rangeActive = timelapseRangeIsActive(requested);
  const datePruned = Boolean(requested.startDate || requested.endDate);
  const probeWanted = datePruned && includeArchiveAvailability === true;
  const inRange = info => !rangeActive || frameWithinTimelapseRange(info, requested);
  const selected = [];
  const infos = new Map();
  const candidates = new Map();
  // Without date pruning the authoritative traversal already sees the whole archive, so it also
  // supplies the availability summary before clock filtering and needs no second probe.
  const wholeArchive = createTimestampSummary();
  const rootPresent = datePruned || Boolean(safeFrameStat(timelapseDir, true));
  await walkOwnedPhotos(tPaths, owners, requested, signal, entry => {
    const info = frameTimeInfo(entry.path);
    if (!datePruned) wholeArchive.add(info);
    if (!inRange(info)) return;
    selected.push(entry.path);
    infos.set(entry.path, info);
    if (probeWanted) candidates.set(entry.path, frameStatIdentity(entry.stat));
  });
  let inventory;
  if (!datePruned) inventory = rootPresent ? completedInventory(wholeArchive, selected.length) : skippedInventory();
  else if (!probeWanted) inventory = skippedInventory();
  else {
    inventory = await probeArchiveInventory({
      rootUsable: () => Boolean(safeFrameStat(timelapseDir, true)),
      walk: onFile => walkOwnedPhotos(tPaths, owners, {}, signal, onFile),
      signal,
      infoFor: entry => frameTimeInfo(entry.path),
      inRange,
      identityOf: entry => frameStatIdentity(entry.stat),
      candidates
    });
  }
  const infoFor = photo => infos.get(photo);
  selected.sort();
  const quality = {
    enabled: mode === 'daily-best' || darkEnabled || blurEnabled || fogEnabled,
    considered: selected.length,
    excluded_legacy: 0,
    excluded_quality: 0,
    excluded_sampling: 0,
    excluded_timestamp: 0,
    unavailable: 0,
    included: 0
  };
  const legacy = quality.enabled ? getSkippedTimelapseImagePaths(tPaths, selected) : new Set();
  const { identities, expectedIdentities, sourceSizes, parents } = bindCandidateIdentities(selected, legacy, quality, forEncoding);

  const unchanged = photo => {
    const current = safeFrameStat(photo, false, true);
    return current !== null && expectedIdentities.get(photo) === exactFrameIdentity(current);
  };
  const measurements = new Map();
  const filters = { darkEnabled, blurEnabled, fogEnabled, blurThreshold, darkFloor, fogThreshold };
  const checkKnownLowerBound = sourceSizes ? () => {
    if (signal?.aborted) return;
    const bytes = knownSelectionBytes({ identities, sourceSizes, measurements, unchanged, mode,
      filtered: quality.enabled, dateOf: photo => infoFor(photo)?.dateStr,
      qualifies: result => frameQualifies(result, filters), pickDailyBest: measured => pickDailyBestFrames({
        measurements: measured, quality: { excluded_quality: 0, excluded_sampling: 0, excluded_timestamp: 0 }
      }) });
    if (bytes > 0) checkSelectedScratchBytes(bytes);
  } : undefined;
  if (!quality.enabled) checkKnownLowerBound?.();
  if (quality.enabled && identities.size) {
    let scanned = 0;
    let freshScanned = 0;
    const totalToScan = identities.size;
    await scanFrameQuality({
      frames: identities.keys(),
      identities,
      expectedIdentities,
      terrariumId: tPaths.terrariumId,
      signal,
      beforeMeasure: checkKnownLowerBound,
      isCurrentFrame: unchanged,
      onResult: async (result, photo, info) => {
        scanned++;
        if (!info?.cached) {
          freshScanned++;
        }
        if (onProgress) {
          const cachedTotal = info?.cachedCount || 0;
          const uncachedTotal = info?.uncachedCount ?? (totalToScan - cachedTotal);
          let action;
          if (cachedTotal === totalToScan) {
            action = `Photo quality evaluated (all ${totalToScan} frames cached)…`;
          } else if (cachedTotal > 0) {
            action = `Evaluating photo quality (${cachedTotal} cached, scanning ${freshScanned} of ${uncachedTotal} new frames)…`;
          } else {
            action = `Evaluating photo quality (${scanned} of ${totalToScan} frames)…`;
          }

          const cachedShare = (cachedTotal / totalToScan) * 30;
          const freshShare = uncachedTotal > 0
            ? (freshScanned / uncachedTotal) * (30 - cachedShare)
            : 0;
          const pct = Math.min(35, 5 + Math.round(cachedShare + freshShare));

          if (scanned % 5 === 0 || scanned === totalToScan || scanned === cachedTotal) {
            onProgress({
              phase: 'evaluating',
              pct,
              action
            });
          }
        }
        if (result.status === 'unavailable' || !unchanged(photo)) {
          quality.unavailable++;
        } else {
          measurements.set(photo, result);
        }
      }
    });
  }

  if (signal?.aborted) throw new Error('Timelapse preparation aborted.');

  const photos = mode === 'daily-best'
    ? pickDailyBestFrames({ measurements, quality })
    : collectAllModeFrames({ quality, identities, measurements, ...filters });

  const stable = photos.filter(photo => {
    if (unchanged(photo)) return true;
    quality.unavailable++;
    return false;
  });
  const roster = sortFramePaths(stable, infoFor);
  quality.included = roster.length;

  if (quality.unavailable > 0 && quality.unavailable === quality.considered - quality.excluded_legacy) {
    const error = new Error('All timelapse frames are unavailable.');
    error.code = 'TIMELAPSE_FRAMES_UNAVAILABLE';
    error.quality = quality;
    throw error;
  }

  const frameDuration = mode === 'daily-best'
    ? getDailyBestFrameDuration(roster.length)
    : undefined;

  const coverage = buildCoverage({ requested, inventory, selected: roster.map(infoFor) });

  return {
    photos: roster,
    quality,
    coverage,
    ...(frameDuration !== undefined ? { frameDuration } : {}),
    ...(forEncoding ? {
      frames: roster.map(photo => ({ path: photo, identity: identities.get(photo), parents }))
    } : {})
  };
}

async function prepareRenderFrames(tPaths, options = {}) {
  return executePrepareRenderFrames({
    tPaths,
    options,
    selectRenderFrames,
    stageFrames,
    probeRenderStorage: typeof probeRenderStorage === 'function'
      ? () => probeRenderStorage(getTerrariumTimelapseVideoPath(tPaths.terrariumId))
      : undefined,
    stabilizeStagedFrames
  });
}

function findLatestGeneratedTimelapseVideo(terrariumId) {
  return findLatestGeneratedTimelapseVideoHelper(terrariumId, {
    resolveTerrarium,
    getTerrariumTimelapseOutputDir,
    getTerrariumTimelapseVideoUrl,
    pathInsideDir,
    fs
  });
}

function listGeneratedTimelapseVideos(terrariumId) {
  return listGeneratedTimelapseVideosHelper(terrariumId, {
    resolveTerrarium,
    getTerrariumTimelapseOutputDir,
    getTerrariumTimelapseVideoUrl,
    pathInsideDir,
    fs
  });
}

function deleteGeneratedTimelapseVideo(terrariumId, filename) {
  return deleteGeneratedTimelapseVideoHelper(terrariumId, filename, {
    resolveTerrarium,
    getTerrariumTimelapseOutputDir,
    pathInsideDir,
    fs
  });
}

function getRenderState(terrariumId) {
  const safeId = resolveTerrarium(terrariumId).id;
  // The registry resolver also serves callers that allow a default. A render
  // already has a canonical enclosure ID and must never move to a fallback.
  if (terrariumId != null && safeId !== terrariumId) {
    throw Object.assign(new Error('Timelapse enclosure not found.'), { code: 'TERRARIUM_NOT_FOUND', status: 404 });
  }
  if (!renderStates.has(safeId)) {
    renderStates.set(safeId, {
      status: 'idle',
      phase: null,
      quality: null,
      error: null,
      lastCompleted: null,
      videoUrl: getTerrariumTimelapseVideoUrl(safeId),
      outputPath: getTerrariumTimelapseVideoPath(safeId),
      posterUrl: null,
      downscaleHd: false,
      darkEnabled: true,
      blurEnabled: true,
      fogEnabled: true,
      stabilize: true,
      stabilization: null
    });
  }
  return renderStates.get(safeId);
}

  return {
    fileMatchesCameraPrefix,
    normalizeTimelapseImagePath,
    timelapseImageUrl,
    findLatestImage,
    findLatestImagesAsync: (targets, { strict = false, cameraOwners = null, signal = null, yieldEvery = 32 } = {}) =>
      findLatestImagesAsyncHelper({ archive, fs, timelapseDir, targets, signal, yieldEvery, strict,
        cameraOwners: Array.isArray(cameraOwners) ? cameraOwners : readCameraOwners('latest-image', { strict }) }),
    cameraFramesForDate,
    getSkippedTimelapseImagePaths,
    selectRenderFrames: runtimeLifecycle ? ownedPreparation(selectRenderFrames) : selectRenderFrames,
    prepareRenderFrames: runtimeLifecycle ? ownedPreparation(prepareRenderFrames) : prepareRenderFrames,
    parseClockToMinutes,
    extractFrameDateTime,
    timelapseRangeIsActive,
    frameWithinTimelapseRange,
    getAllPhotosRecursive,
    buildFfmpegConcatList,
    findLatestGeneratedTimelapseVideo,
    listGeneratedTimelapseVideos,
    deleteGeneratedTimelapseVideo,
    getDailyBestFrameDuration,
    pickDailyBestFrames,
    frameQualifies,
    getRenderState
  };
}

module.exports = {
  createTimelapseService,
  frameQualifies
};
