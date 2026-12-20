'use strict';

const express = require('express');
const { createHash } = require('node:crypto');
const {
  buildDemoRenderState,
  resolveDemoTimelapseClipStats,
  demoTimelapsePosterReference,
  DEMO_VIDEO_URL
} = require('../lib/arcadia/demo-timelapse');
const { cameraConfigurationErrorResult } = require('../lib/camera-filename');
const {
  sanitizeStabilization, parseStabilizeOption, projectStabilization, assertMatchingFrames,
  projectCoverage, videoArtifactIdentity
} = require('../lib/timelapse-stabilization-status');
const { encodeTimelapseVideo, expectedEncodedFrames } = require('../lib/timelapse-encoder');
const { generatedTimelapseFilename } = require('../lib/timelapse-video-artifacts');
const { normalizeRange, TIMELAPSE_RANGE_INVALID } = require('../lib/timelapse-coverage');
const { sanitizeStorageDiagnostic, createStorageError, formatStorageFailure } = require('../lib/timelapse-storage-budget');

// Public, bounded names for the field that made a requested range invalid.
const RANGE_FIELDS = { startMinute: 'startTime', endMinute: 'endTime' };
const RANGE_FIELD_NAMES = new Set(['startDate', 'endDate', 'startTime', 'endTime', 'dateOrder', 'minuteOrder', 'range']);

function rangeInvalidBody(err) {
  const field = RANGE_FIELDS[err.field] || err.field;
  const message = 'The timelapse date or time range is invalid. Use real calendar dates and HH:MM times with the start not after the end.';
  return {
    code: TIMELAPSE_RANGE_INVALID,
    error: message,
    message,
    ...(RANGE_FIELD_NAMES.has(field) ? { field } : {})
  };
}

// The shared media-reference lease is 30 minutes. Drop a cached poster thumbnail well before it
// expires so a long render never pins the poster to a dead /api/media URL.
const POSTER_THUMBNAIL_MAX_AGE_MS = 25 * 60 * 1000;

// Retained export: the shared production encoder, with `totalVideoFrames` as the exact cap.
function encodeFfmpegVideo({ totalVideoFrames, expectedFrames = totalVideoFrames, ...options }) {
  return encodeTimelapseVideo({ ...options, expectedFrames });
}

const TIMELAPSE_SAFE_ERROR_CODES = new Set([
  'TIMELAPSE_FRAMES_UNAVAILABLE',
  'TIMELAPSE_NO_MATCHING_FRAMES',
  'TIMELAPSE_RANGE_INVALID',
  'TIMELAPSE_ENCODE_VERIFICATION',
  'TIMELAPSE_DATED_COLLISION',
  'TIMELAPSE_DATED_LINK_FAILED',
  'TIMELAPSE_QUALITY_BUSY',
  'TIMELAPSE_QUALITY_CACHE_UNAVAILABLE',
  'TIMELAPSE_STAGING_LIMIT',
  'TIMELAPSE_STAGING_SPACE',
  'TIMELAPSE_STAGING_ISOLATION',
  'TIMELAPSE_CLEANUP_PENDING',
  'CAMERA_PREFIX_REQUIRED'
]);

function safeTimelapseErrorCode(err) {
  if (err?.storage?.reason === 'cleanup_pending') return 'TIMELAPSE_CLEANUP_PENDING';
  if (typeof err?.code === 'string' && TIMELAPSE_SAFE_ERROR_CODES.has(err.code)) return err.code;
  return 'TIMELAPSE_RENDER_FAILED';
}

function formatTimelapseRenderError(err) {
  const storageMessage = formatStorageFailure(err.storage);
  if (storageMessage) return storageMessage;
  if (err.code === 'TIMELAPSE_FRAMES_UNAVAILABLE') {
    return 'The camera photos for this period could not be read or are missing. The previous timelapse video was kept.';
  }
  if (err.code === 'TIMELAPSE_NO_MATCHING_FRAMES') {
    return 'No camera photos were found matching the selected dates, times, and quality settings.';
  }
  if (err.code === 'TIMELAPSE_RANGE_INVALID') return rangeInvalidBody(err).error;
  if (err.code === 'TIMELAPSE_DATED_COLLISION') return 'A video with this name already exists. It was kept. Generate again to use a new name.';
  if (err.code === 'TIMELAPSE_DATED_LINK_FAILED') {
    return 'Could not save the dated video. Existing videos were kept. Ask the server operator to check write access and support for hard links on video storage.';
  }
  if (err.code === 'TIMELAPSE_ENCODE_VERIFICATION') {
    return 'Video encoding did not complete. Existing videos were left unchanged.';
  }
  if (err.code === 'TIMELAPSE_QUALITY_BUSY') {
    return 'Another timelapse is currently being prepared. Please wait a moment and try again.';
  }
  if (err.code === 'TIMELAPSE_QUALITY_CACHE_UNAVAILABLE') return 'Timelapse photo quality cache is unavailable. Please try again later.';
  if (err.code === 'TIMELAPSE_STAGING_LIMIT') {
    return 'The selected date range contains too many photos to compile at once. Try narrowing the date range or selecting fewer hours per day.';
  }
  if (err.code === 'TIMELAPSE_STAGING_SPACE') {
    return 'Server storage is running low and cannot safely prepare this video. Please choose a narrower date range or free up space on the server.';
  }
  if (err.code === 'TIMELAPSE_STAGING_ISOLATION') {
    return 'Timelapse scratch storage is unsafe or unavailable. Check the runtime scratch configuration.';
  }
  const cameraError = cameraConfigurationErrorResult(err);
  if (cameraError) return cameraError.body.error;
  return 'Timelapse preparation or encoding failed.';
}

function storageWriteFailure(error, target) {
  if (error.code === 'ENOSPC' || error.code === 'EDQUOT') {
    return createStorageError({ target, stage: 'encoding', reason: error.code.toLowerCase() });
  }
  return error;
}

function stageRenderConcatList({
  photos,
  encodingPhotos,
  frameDuration,
  allPhotosFrameDurationSeconds,
  timelapseOutputFps,
  crossfade,
  createScratchDirectory,
  onScratchCreated,
  buildFfmpegConcatList,
  fs,
  path
}) {
  try {
    const tempDir = createScratchDirectory();
    onScratchCreated?.(tempDir);
    const listPath = path.join(tempDir, 'ffmpeg_timelapse_list.txt');
    const effectiveDuration = frameDuration || allPhotosFrameDurationSeconds;
    const totalVideoFrames = expectedEncodedFrames(photos.length, effectiveDuration, timelapseOutputFps);
    const listContent = buildFfmpegConcatList(encodingPhotos, effectiveDuration, { crossfade });
    fs.writeFileSync(listPath, listContent, 'utf8');
    return { tempDir, listPath, totalVideoFrames };
  } catch (error) { throw storageWriteFailure(error, 'scratch'); }
}

function createTempOutputPath(outputPath, fs, path) {
  const outputDir = path.dirname(outputPath);
  try {
    if (!fs.existsSync(outputDir)) fs.mkdirSync(outputDir, { recursive: true });
  } catch (error) { throw storageWriteFailure(error, 'output'); }
  return path.join(
    outputDir,
    `.${path.basename(outputPath, '.mp4')}.${process.pid}.${Date.now()}.tmp.mp4`
  );
}

async function cleanupRenderExecution({
  tempDir,
  tempOutputPath,
  cleanupFrames,
  terrariumId,
  controller,
  renderState,
  pendingScratchCleanup,
  pendingStagingCleanup,
  terrariumControllers,
  controllers,
  logger,
  fs
}) {
  const cleanupScratch = () => {
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    if (tempOutputPath && fs.existsSync(tempOutputPath)) fs.unlinkSync(tempOutputPath);
  };
  try { cleanupScratch(); }
  catch (_) {
    pendingScratchCleanup.set(terrariumId, cleanupScratch);
    renderState.status = 'error';
    renderState.storage = createStorageError({ target: 'scratch', stage: 'cleanup', reason: 'cleanup_pending' }).storage;
    renderState.errorCode = 'TIMELAPSE_CLEANUP_PENDING';
    renderState.error = formatStorageFailure(renderState.storage);
  }
  if (cleanupFrames) {
    try { await cleanupFrames(); } catch (_) {
      pendingStagingCleanup.set(terrariumId, cleanupFrames);
      logger.error('Timelapse staging cleanup failed.');
      renderState.status = 'error';
      renderState.storage = createStorageError({ target: 'scratch', stage: 'cleanup', reason: 'cleanup_pending' }).storage;
      renderState.errorCode = 'TIMELAPSE_CLEANUP_PENDING';
      renderState.error = 'Timelapse staging cleanup failed; its space remains reserved. Free space and retry cleanup before another render.';
      renderState.stabilization = null;
      renderState.stabilizationVideoIdentity = null;
      clearCoverage(renderState);
    }
  }
  if (terrariumControllers.get(terrariumId) === controller) {
    terrariumControllers.delete(terrariumId);
    renderState.renderActive = false;
  }
  controllers.delete(controller);
}

function clearCoverage(renderState) {
  renderState.coverage = null;
  renderState.coverageVideoIdentity = null;
}

function finalizeRenderSuccess({
  tempOutputPath,
  dated,
  outputPath,
  videoUrl,
  posterUrl,
  dateFactory,
  renderState,
  logger,
  fs,
  stabilization,
  coverage,
  encodedFrameCount
}) {
  // A hard link publishes the complete file atomically and refuses an existing name.
  // Unlink before recording ctime. Scratch cleanup retries a failed unlink.
  try {
    if (dated) fs.linkSync(tempOutputPath, outputPath);
    else fs.renameSync(tempOutputPath, outputPath);
  } catch (error) {
    const failure = storageWriteFailure(error, 'output');
    if (!dated || failure.storage) throw failure;
    throw Object.assign(new Error('Dated video publication failed.'), {
      code: error.code === 'EEXIST' ? 'TIMELAPSE_DATED_COLLISION' : 'TIMELAPSE_DATED_LINK_FAILED'
    });
  }
  renderState.renderPublished = true;
  if (dated) {
    try { fs.unlinkSync(tempOutputPath); } catch { /* retried in cleanupRenderExecution */ }
  }
  logger.log('[Timelapse Render] Background render completed successfully.');
  renderState.status = 'idle';
  renderState.phase = null;
  renderState.pct = 100;
  renderState.action = 'Timelapse generation complete.';
  renderState.error = null;
  renderState.errorCode = null;
  renderState.videoUrl = videoUrl;
  renderState.outputPath = outputPath;
  renderState.posterUrl = posterUrl;
  renderState.lastCompleted = dateFactory().toISOString();
  renderState.startTime = null;

  try {
    const stat = fs.statSync(outputPath);
    const identity = videoArtifactIdentity(outputPath, stat);
    renderState.stabilizationVideoIdentity = identity;
    renderState.stabilization = sanitizeStabilization(stabilization, renderState.stabilize);
    // Coverage is bound to this artifact only after the encoder count was verified and published.
    renderState.coverageVideoIdentity = identity;
    renderState.coverage = coverage ? { ...coverage, encodedFrameCount } : null;
  } catch (_) {
    renderState.stabilizationVideoIdentity = null;
    renderState.stabilization = null;
    renderState.coverageVideoIdentity = null;
    renderState.coverage = null;
  }
}

function handleRenderFailure(err, { controller, renderState, logger }) {
  if (controller.signal.aborted || err.name === 'AbortError' || err.code === 'TIMELAPSE_CANCELLED') {
    renderState.status = 'idle';
    renderState.phase = null;
    renderState.pct = 0;
    renderState.startTime = null;
    renderState.action = 'Generation cancelled.';
    renderState.error = null;
    renderState.errorCode = null;
    renderState.storage = null;
    renderState.stabilization = null;
    renderState.stabilizationVideoIdentity = null;
    clearCoverage(renderState);
  } else {
    logger.error('[Timelapse Render] Background render failed.');
    renderState.status = 'error';
    renderState.phase = null;
    renderState.pct = 0;
    renderState.startTime = null;
    renderState.errorCode = safeTimelapseErrorCode(err);
    renderState.error = formatTimelapseRenderError(err);
    renderState.storage = sanitizeStorageDiagnostic(err.storage);
    renderState.stabilization = null;
    renderState.stabilizationVideoIdentity = null;
    clearCoverage(renderState);
    if (err.quality) renderState.quality = err.quality;
  }
}

function createTimelapseRouter(deps) {
  const {
    fs,
    path,
    createScratchDirectory,
    spawn,
    timelapseHdScaleFilter,
    timelapseOutputFps,
    allPhotosFrameDurationSeconds,
    selectRenderFrames,
    prepareRenderFrames,
    checkOutputStorage,
    timelapseImageUrl,
    normalizeTimelapseImagePath = value => path.resolve(value),
    timelapseDir,
    references,
    resolveScope,
    originals,
    parseClockToMinutes,
    buildFfmpegConcatList,
    getRenderState,
    findLatestGeneratedTimelapseVideo,
    listGeneratedTimelapseVideos,
    deleteGeneratedTimelapseVideo,
    getTerrariumTimelapseVideoPath,
    getTerrariumTimelapseVideoUrl,
    // Defaults to "never demo" so a caller that never wires the Arcadia demo adapter (e.g. an
    // existing non-demo test suite that predates this dependency) keeps its original real
    // behavior unchanged instead of throwing on an undefined function call.
    isDemoTerrariumId = () => false,
    dateFactory = () => new Date(),
    logger,
    runtimeLifecycle,
    clearFrameQualityCache
  } = deps;
  const router = (deps.createRouter || express.Router)();
  const pendingStagingCleanup = new Map();
  const qualityDownloads = new Map();
  const pendingScratchCleanup = new Map();
  const controllers = new Set();
  const terrariumControllers = new Map();
  let renderSequence = 0;

  // Middleware may have scoped a request before an enclosure was removed.
  // Recheck the canonical ID synchronously: the legacy media helpers resolve
  // absent IDs to the default enclosure. Demo clips never enter this path.
  function scopeAvailable(req, res) {
    if (!deps.loadRegistry) return true;
    try {
      const registry = deps.loadRegistry({ strict: true });
      const id = req.tPaths.terrariumId;
      if (id && registry.terrariums.some(entry => entry.id === id)) return true;
      res.status(404).json({ code: 'TERRARIUM_NOT_FOUND', message: 'Enclosure no longer available. Reload the enclosure list.' });
    } catch {
      res.status(503).json({ code: 'REGISTRY_UNAVAILABLE', message: 'Could not verify the enclosure. Try again.' });
    }
    return false;
  }

  // Compare the same on-disk identity used by coverage, without exposing
  // host paths or device details. Only accepts names from the scoped listing.
  function artifactVersion(id, video) {
    const file = getTerrariumTimelapseVideoPath(id, video.filename);
    try {
      const stat = fs.statSync(file);
      if (stat.mtimeMs !== video.mtimeMs || stat.size !== video.size) return null;
      return createHash('sha256').update(videoArtifactIdentity(file, stat)).digest('hex');
    } catch { return null; }
  }
  runtimeLifecycle?.registerCancellation('timelapse-renders', () => {
    for (const controller of controllers) controller.abort();
  });
  runtimeLifecycle?.registerResource('timelapse-cleanup', async () => {
    for (const [id, cleanup] of pendingScratchCleanup) { await cleanup(); pendingScratchCleanup.delete(id); }
    for (const [id, cleanup] of pendingStagingCleanup) { await cleanup(); pendingStagingCleanup.delete(id); }
  });

  router.delete('/api/timelapse/quality-cache', (req, res) => {
    if (runtimeLifecycle && !runtimeLifecycle.isAccepting()) return res.status(503).json({ code: 'RUNTIME_SHUTTING_DOWN' });
    const query = req.query || {};
    const requested = query.terrarium;
    if (typeof requested !== 'string' || !requested.trim() || requested !== req.tPaths?.terrariumId) {
      return res.status(400).json({ code: 'TIMELAPSE_QUALITY_SCOPE_INVALID' });
    }
    if (req.tPaths.demo === true || isDemoTerrariumId(requested)) return res.status(409).json({ code: 'TIMELAPSE_QUALITY_CACHE_CONFLICT' });
    if (!scopeAvailable(req, res)) return;
    const state = getRenderState(requested);
    if (state.status === 'rendering' || terrariumControllers.has(requested) || qualityDownloads.has(requested)) {
      return res.status(409).json({ code: 'TIMELAPSE_QUALITY_CACHE_CONFLICT' });
    }
    try {
      if (typeof clearFrameQualityCache !== 'function') throw new Error();
      return res.json({ clearedCount: clearFrameQualityCache(requested) });
    } catch (error) {
      if (error.code === 'TIMELAPSE_QUALITY_BUSY') return res.status(409).json({ code: 'TIMELAPSE_QUALITY_CACHE_CONFLICT' });
      return res.status(503).json({ code: 'TIMELAPSE_QUALITY_CACHE_UNAVAILABLE', error: 'Timelapse quality cache is unavailable.' });
    }
  });

  const demoStabilization = new Map();

  function demoRenderState(req) {
    const terrariumId = req.tPaths?.terrariumId;
    const isStabilize = demoStabilization.has(terrariumId)
      ? demoStabilization.get(terrariumId)
      : true;
    const stabilization = isStabilize
      ? { status: 'bypassed', reason: 'unsupported_frames', alignedFrames: 0, retainedArea: 1 }
      : { status: 'off', alignedFrames: 0, retainedArea: 1 };
    return {
      ...buildDemoRenderState({
        dateFactory,
        terrariumId
      }),
      posterUrl: timelapseImageUrl(demoTimelapsePosterReference()),
      stabilize: isStabilize,
      stabilization
    };
  }

  // Derive the trusted canonical relative path and current file identity of the first staged
  // frame so a scoped thumbnail reference can be issued from the render-status poll. Returns
  // null on any failure: the full-resolution poster URL remains the fallback.
  function derivePosterFrame(frame) {
    if (!originals || typeof originals.open !== 'function' || typeof timelapseDir !== 'string') return null;
    try {
      const normalized = normalizeTimelapseImagePath(frame);
      const root = path.resolve(timelapseDir);
      const relativePath = path.relative(root, path.resolve(normalized)).split(path.sep).join('/');
      const source = originals.open({ root, relativePath, lazy: true });
      const identity = source.identity;
      source.close();
      return { relativePath, identity };
    } catch (_) {
      return null;
    }
  }

  function resolveBlur(val) {
    if (!Number.isFinite(val) || val < 0 || val > 100) return 120;
    if (val <= 35) return Math.round(val * (120 / 35));
    return Math.round(120 + ((val - 35) / 65) * 280);
  }

  function resolveDarkFloor(val) {
    if (!Number.isFinite(val) || val < 0 || val > 100) return 30;
    if (val <= 35) return Math.round(val * (30 / 35));
    return Math.round(30 + ((val - 35) / 65) * 60);
  }

  function resolveFog(val) {
    if (!Number.isFinite(val) || val < 0 || val > 100) return 8;
    if (val <= 25) return Number((5 + (val / 25) * 3).toFixed(2));
    return Number((8 + ((val - 25) / 75) * 2.5).toFixed(2));
  }

  function selectionOptions(input) {
    const mode = input.mode === 'daily-best' ? 'daily-best' : 'all';
    const crossfade = input.crossfade === undefined
      ? mode === 'daily-best'
      : (input.crossfade === true || input.crossfade === 'true');
    // Inspect the RAW inputs: the lenient clock parser would turn a bad value into "unrestricted".
    // Blank/absent limits stay unrestricted; any other invalid value is rejected, never widened.
    const clockMinute = value => {
      if (value == null || (typeof value === 'string' && value.trim() === '')) return null;
      const minute = parseClockToMinutes(value);
      return minute === null ? Number.NaN : minute;
    };
    const range = normalizeRange({
      startDate: input.startDate,
      endDate: input.endDate,
      startMinute: clockMinute(input.startTime),
      endMinute: clockMinute(input.endTime)
    });
    if (mode === 'daily-best') {
      return { mode, crossfade, range };
    }
    const legacyOff = input.skipBlurry === false || input.skipBlurry === 'false';
    const enabled = (v, fallback) => v === undefined ? (legacyOff ? false : fallback) : (v === true || v === 'true');
    const rawBlur = Number(input.blurThreshold);
    const rawDark = Number(input.darkThreshold !== undefined ? input.darkThreshold : input.darkFloor);
    const rawFog = Number(input.condensationThreshold !== undefined ? input.condensationThreshold : input.fogThreshold);
    return {
      mode,
      darkEnabled: enabled(input.darkEnabled, true),
      blurEnabled: enabled(input.blurEnabled, true),
      fogEnabled: enabled(input.fogEnabled, true),
      blurThreshold: resolveBlur(rawBlur),
      darkFloor: resolveDarkFloor(rawDark),
      fogThreshold: resolveFog(rawFog),
      crossfade,
      range
    };
  }

  // FFmpeg concat-demuxer formatted download
  router.get('/api/timelapse-candidates/ffmpeg-list', async (req, res) => {
    // The historical download URL remains, but never ranks observation candidates.
    if (req.tPaths.demo === true || isDemoTerrariumId(req.tPaths.terrariumId)) {
      return res.status(409).json({ error: 'Raw frame export is unavailable for demo clips.' });
    }
    if (!scopeAvailable(req, res)) return;
    const controller = new AbortController();
    controllers.add(controller);
    const abort = () => controller.abort();
    res.on('close', abort);
    const scope = req.tPaths.terrariumId;
    let mayEvaluate = false;
    try {
      const options = selectionOptions(req.query);
      // The archive walk may yield before the runner acquires ownership. Reserve at admission.
      mayEvaluate = options.mode === 'daily-best' || [options.darkEnabled, options.blurEnabled, options.fogEnabled]
        .some(enabled => enabled !== false);
      if (mayEvaluate) qualityDownloads.set(scope, (qualityDownloads.get(scope) || 0) + 1);
      const select = () => selectRenderFrames(req.tPaths, {
        ...options, signal: controller.signal
      });
      const { photos, frameDuration } = await (runtimeLifecycle ? runtimeLifecycle.run('timelapse-download', select) : select());
      const effectiveDuration = frameDuration || allPhotosFrameDurationSeconds;
      const listContent = buildFfmpegConcatList(photos, effectiveDuration, {
        crossfade: options.crossfade, outputFps: timelapseOutputFps
      });
      res.setHeader('X-Timelapse-Expected-Frames', String(expectedEncodedFrames(photos.length, effectiveDuration, timelapseOutputFps)));
      res.setHeader('Content-Type', 'text/plain');
      res.setHeader('Content-Disposition', 'attachment; filename="ffmpeg_timelapse_list.txt"');
      res.send(listContent);
    } catch (err) {
      if (err.code === TIMELAPSE_RANGE_INVALID) return res.status(400).json(rangeInvalidBody(err));
      if (err.code === 'TIMELAPSE_QUALITY_BUSY') {
        res.setHeader('Retry-After', '1');
        return res.status(503).json({ code: err.code, retryable: true, error: 'Another timelapse is currently being prepared. Please wait a moment and try again.' });
      }
      if (err.code === 'TIMELAPSE_QUALITY_CACHE_UNAVAILABLE') {
        return res.status(503).json({ code: err.code, error: 'Timelapse photo quality cache is unavailable. Please try again later.' });
      }
      const cameraError = cameraConfigurationErrorResult(err);
      if (cameraError) return res.status(cameraError.status).json(cameraError.body);
      logger.error('Error compiling FFmpeg list:', err);
      res.status(500).send('Failed to compile FFmpeg list.');
    } finally {
      if (mayEvaluate) {
        const remaining = qualityDownloads.get(scope) - 1;
        if (remaining > 0) qualityDownloads.set(scope, remaining);
        else qualityDownloads.delete(scope);
      }
      controllers.delete(controller);
      res.removeListener('close', abort);
    }
  });

  router.get('/api/timelapse/render-status', (req, res) => {
    if (req.tPaths.demo === true || isDemoTerrariumId(req.tPaths.terrariumId)) {
      // The committed clip is always "ready" -- never enumerate real generated-video output
      // directories or shared render state.
      const renderState = demoRenderState(req);
      const { exists, stats } = resolveDemoTimelapseClipStats();
      return res.json({
        ...renderState,
        videoExists: exists,
        videoStats: stats
      });
    }
    if (!scopeAvailable(req, res)) return;
    const renderState = getRenderState(req.tPaths.terrariumId);
    const latestVideo = renderState.status === 'rendering'
      ? null
      : findLatestGeneratedTimelapseVideo(req.tPaths.terrariumId);
    const stateVideoPath = renderState.outputPath || getTerrariumTimelapseVideoPath(req.tPaths.terrariumId);
    const videoPath = latestVideo?.outputPath || stateVideoPath;
    const exists = fs.existsSync(videoPath);
    let stats = null;
    if (exists) {
      try {
        stats = fs.statSync(videoPath);
      } catch (_) {}
    }
    // Issue the poster thumbnail reference lazily, at most once per render, and never expose the
    // internal frame identity (dev/ino/size/mtime/ctime) or relative path in the response. A cached
    // reference is dropped once its lease is near expiry or the scope generation changes, so a long
    // render can never pin the poster to a dead /api/media URL; any failure keeps the full-resolution
    // poster fallback rather than failing the status response.
    if (renderState.posterFrame && references && typeof resolveScope === 'function') {
      let scope = null;
      try { scope = resolveScope(req); } catch (_) {}
      if (scope) {
        const scopeKey = `${scope.key}:${scope.generation}`;
        const cached = renderState.posterThumbnail;
        if (cached && (Date.now() - cached.issuedAt > POSTER_THUMBNAIL_MAX_AGE_MS || cached.scopeKey !== scopeKey)) {
          renderState.posterThumbnail = null;
        }
        if (!renderState.posterThumbnail) {
          try {
            const issued = references.issue(scope, {
              kind: 'camera',
              relativePath: renderState.posterFrame.relativePath,
              identity: renderState.posterFrame.identity
            });
            renderState.posterThumbnail = { url: issued.thumbnail_url, issuedAt: Date.now(), scopeKey };
          } catch (_) {}
        }
      }
    }
    // The frame identity and the cached descriptor are server-internal; only the resolved
    // posterUrl below reaches the client.
    const publicRenderState = { ...renderState };
    delete publicRenderState.renderActive;
    delete publicRenderState.posterFrame;
    delete publicRenderState.posterThumbnail;
    delete publicRenderState.stabilizationVideoIdentity;

    delete publicRenderState.renderPublished;
    delete publicRenderState.coverageVideoIdentity;
    publicRenderState.storage = renderState.status === 'error'
      ? sanitizeStorageDiagnostic(renderState.storage) : null;
    publicRenderState.stabilization = projectStabilization(renderState, videoPath, exists, stats);
    publicRenderState.coverage = projectCoverage(renderState, videoPath, exists, stats);
    const matched = stats && renderState.coverageVideoIdentity === videoArtifactIdentity(videoPath, stats);
    const active = terrariumControllers.get(req.tPaths.terrariumId);
    const cancelling = active?.signal.aborted;
    const finishing = active && renderState.status !== 'rendering';
    const showPoster = matched || (renderState.status === 'rendering' && !cancelling);
    res.json({
      ...publicRenderState,
      posterUrl: showPoster ? renderState.posterThumbnail?.url || renderState.posterUrl : null,
      videoDownscaleHd: matched ? renderState.downscaleHd : null,
      videoUrl: latestVideo?.videoUrl || renderState.videoUrl,
      outputPath: latestVideo?.outputPath || renderState.outputPath,
      videoExists: exists,
      videoStats: stats ? { mtime: stats.mtime, size: stats.size } : null,
      pct: Number.isFinite(renderState.pct) ? renderState.pct : 0,
      action: renderState.status === 'error' ? null : renderState.action || null,
      elapsedMs: renderState.startTime ? Date.now() - renderState.startTime : null,
      ...(finishing || cancelling ? { status: 'rendering', phase: cancelling ? 'cancelling' : 'cleanup',
        action: cancelling ? 'Cancelling generation…' : 'Finishing cleanup…' } : {})
    });
  });

  router.get('/api/timelapse/videos', (req, res) => {
    if (req.tPaths.demo === true || isDemoTerrariumId(req.tPaths.terrariumId)) {
      const { stats } = resolveDemoTimelapseClipStats();
      const terrariumId = req.tPaths.terrariumId;
      const videoUrl = `${DEMO_VIDEO_URL}?terrarium=${encodeURIComponent(terrariumId)}`;
      return res.json({
        videos: [{
          filename: 'timelapse.mp4',
          videoUrl,
          size: stats.size,
          mtime: stats.mtime
        }]
      });
    }
    if (!scopeAvailable(req, res)) return;
    const videos = listGeneratedTimelapseVideos(req.tPaths.terrariumId).map(video => ({
      ...video, version: artifactVersion(req.tPaths.terrariumId, video)
    }));
    res.json({ videos });
  });

  router.delete('/api/timelapse/videos/:filename', (req, res) => {
    if (runtimeLifecycle && !runtimeLifecycle.isAccepting()) {
      return res.status(503).json({ code: 'RUNTIME_SHUTTING_DOWN' });
    }
    if (req.tPaths.demo === true || isDemoTerrariumId(req.tPaths.terrariumId)) {
      return res.status(409).json({ error: 'Demo timelapse videos cannot be deleted.' });
    }
    if (!scopeAvailable(req, res)) return;
    const filename = req.params.filename;
    if (terrariumControllers.has(req.tPaths.terrariumId)) {
      return res.status(409).json({ error: 'Wait for this render to finish before deleting a saved video.' });
    }
    try {
      if (!deleteGeneratedTimelapseVideo) {
        return res.status(500).json({ error: 'Timelapse video deletion is not configured.' });
      }
      if (!generatedTimelapseFilename(filename)) return res.status(400).json({ error: 'Invalid timelapse video filename.' });
      const version = req.body?.version;
      if (typeof version !== 'string' || !/^[a-f0-9]{64}$/.test(version)) {
        return res.status(409).json({ error: 'Refresh the video list and select the video again before deleting.' });
      }
      const video = listGeneratedTimelapseVideos(req.tPaths.terrariumId).find(v => v.filename === filename);
      if (!video) return res.status(404).json({ error: 'Timelapse video not found. Refresh the video list.' });
      if (artifactVersion(req.tPaths.terrariumId, video) !== version) {
        return res.status(409).json({ error: 'The saved video changed. Select it again before deleting.' });
      }
      const result = deleteGeneratedTimelapseVideo(req.tPaths.terrariumId, filename);
      const renderState = getRenderState(req.tPaths.terrariumId);
      if (renderState.outputPath && path.basename(renderState.outputPath) === filename) {
        renderState.videoUrl = null;
        renderState.outputPath = null;
        renderState.posterUrl = renderState.posterFrame = renderState.posterThumbnail = null;
        renderState.quality = null;
        renderState.stabilization = null;
        renderState.stabilizationVideoIdentity = null;
        clearCoverage(renderState);
      }
      res.json(result);
    } catch (err) {
      if (err.code === 'INVALID_TIMELAPSE_FILENAME' || err.code === 'UNSAFE_TIMELAPSE_PATH') {
        return res.status(400).json({ error: err.message });
      }
      if (err.code === 'TIMELAPSE_NOT_FOUND') {
        return res.status(404).json({ error: err.message });
      }
      logger.error('Error deleting timelapse video:', err);
      res.status(500).json({ error: 'Failed to delete timelapse video.' });
    }
  });

  router.post('/api/timelapse/render', async (req, res, next) => {
    let controller;
    let renderState;
    let jobStarted = false;
    try {
    const parsedStabilize = parseStabilizeOption(req.body);
    if (!parsedStabilize.ok) {
      return res.status(400).json({
        message: 'Stabilization must be true or false.',
        error: 'Stabilization must be true or false.',
        code: 'TIMELAPSE_STABILIZATION_INVALID'
      });
    }
    const stabilize = parsedStabilize.stabilize;

    if (runtimeLifecycle && !runtimeLifecycle.isAccepting()) {
      return res.status(503).json({ code: 'RUNTIME_SHUTTING_DOWN' });
    }
    if (req.tPaths.demo === true || isDemoTerrariumId(req.tPaths.terrariumId)) {
      demoStabilization.set(req.tPaths.terrariumId, stabilize);
      const renderState = demoRenderState(req);
      return res.json({
        message: 'Timelapse generation started.',
        videoUrl: renderState.videoUrl,
        posterUrl: renderState.posterUrl
      });
    }
    // Reject an invalid range before any render state, controller, scratch or selector work.
    let options;
    try {
      options = selectionOptions(req.body || {});
    } catch (err) {
      if (err.code === TIMELAPSE_RANGE_INVALID) return res.status(400).json(rangeInvalidBody(err));
      throw err;
    }
    if (!scopeAvailable(req, res)) return;
    renderState = getRenderState(req.tPaths.terrariumId);
    if (renderState.status === 'rendering' || terrariumControllers.has(req.tPaths.terrariumId)) {
      return res.status(409).json({ code: 'TIMELAPSE_BUSY', message: 'Timelapse generation is already in progress.' });
    }
    controller = new AbortController();
    controllers.add(controller);
    terrariumControllers.set(req.tPaths.terrariumId, controller);
    renderState.renderActive = true;
    renderState.renderId = `${Date.now()}-${++renderSequence}`;
    renderState.renderPublished = false;
    renderState.storage = null;
    for (const pending of [pendingScratchCleanup, pendingStagingCleanup]) {
      const pendingCleanup = pending.get(req.tPaths.terrariumId);
      if (!pendingCleanup) continue;
      try {
        await pendingCleanup();
        pending.delete(req.tPaths.terrariumId);
      } catch (_) {
        renderState.storage = createStorageError({ target: 'scratch', stage: 'cleanup', reason: 'cleanup_pending' }).storage;
        renderState.status = 'error';
        renderState.errorCode = 'TIMELAPSE_CLEANUP_PENDING';
        renderState.error = formatStorageFailure(renderState.storage);
        return res.status(503).json({ message: 'Timelapse staging cleanup is pending. Free space and retry.', storage: renderState.storage });
      }
    }

    if (controller.signal.aborted) {
      handleRenderFailure(null, { controller, renderState, logger });
      return res.status(409).json({ message: renderState.action });
    }

    const { output, downscaleHd } = req.body || {};
    const selectOutput = output === 'dated' ? 'dated' : 'overwrite';
    const shouldDownscaleHd = downscaleHd === true;

    let videoFilename = 'timelapse.mp4';
    if (selectOutput === 'dated') {
      const day = dateFactory().toISOString().slice(0, 10);
      videoFilename = `timelapse_${day}.mp4`;
      if (fs.existsSync(getTerrariumTimelapseVideoPath(req.tPaths.terrariumId, videoFilename))) {
        videoFilename = `timelapse_${day}_${renderState.renderId}.mp4`;
      }
    }

    const outputPath = getTerrariumTimelapseVideoPath(req.tPaths.terrariumId, videoFilename);
    const videoUrl = getTerrariumTimelapseVideoUrl(req.tPaths.terrariumId, videoFilename);
    renderState.status = 'rendering';
    renderState.phase = 'preparing';
    renderState.error = null;
    renderState.errorCode = null;
    renderState.quality = null;
    renderState.downscaleHd = shouldDownscaleHd;
    renderState.darkEnabled = options.darkEnabled !== undefined ? options.darkEnabled : true;
    renderState.blurEnabled = options.blurEnabled !== undefined ? options.blurEnabled : true;
    renderState.fogEnabled = options.fogEnabled !== undefined ? options.fogEnabled : true;
    renderState.mode = options.mode;
    renderState.crossfade = options.crossfade;
    renderState.startTime = Date.now();
    renderState.pct = 5;
    renderState.action = options.mode === 'daily-best' ? 'Selecting daily best photos…' : 'Scanning candidate photos…';
    // A new render owns its own poster reference; never inherit the previous render's thumbnail.
    renderState.posterFrame = null;
    renderState.posterThumbnail = null;
    renderState.posterUrl = null;
    renderState.stabilize = stabilize;
    renderState.stabilization = stabilize ? { status: 'pending' } : { status: 'off', alignedFrames: 0, retainedArea: 1 };
    renderState.stabilizationVideoIdentity = null;
    clearCoverage(renderState);
    renderState.renderPublished = false;

    options.signal = controller.signal;
    // Own the actual job, independent of response completion or client disconnect.
    const render = async () => {
      let tempDir = null;
      let listPath = null;
      let tempOutputPath = null;
      let cleanupFrames;
      let stagedStabilization = null;
      try {
        // Let the request return before even the selector's synchronous traversal.
        await Promise.resolve();
        const onProgress = update => {
          if (controller.signal.aborted) return;
          if (terrariumControllers.get(req.tPaths.terrariumId) !== controller) return;
          renderState.pct = update?.pct ?? renderState.pct;
          renderState.action = update?.action || renderState.action;
          renderState.phase = update?.phase || renderState.phase;
        };
        const prepared = await prepareRenderFrames(req.tPaths, { ...options, stabilize, onProgress });
        const { photos, quality, encodingPhotos, frameDuration, cleanup, stabilization, verifyEncodingPhotos, coverage } = prepared;
        cleanupFrames = cleanup;
        stagedStabilization = stabilization;
        controller.signal.throwIfAborted();
        renderState.quality = quality;
        // Describes the current job only; no artifact identity is bound until verified publication.
        renderState.coverage = coverage ? { ...coverage, encodedFrameCount: null } : null;
        renderState.coverageVideoIdentity = null;
        assertMatchingFrames(photos);
        const posterUrl = timelapseImageUrl(photos[0], req.tPaths.terrariumId);
        renderState.posterUrl = posterUrl;
        renderState.posterFrame = derivePosterFrame(photos[0]);
        renderState.phase = 'staging';
        renderState.pct = 35;
        renderState.action = 'Staging photos for encoding…';

        const staged = stageRenderConcatList({
          photos,
          encodingPhotos,
          frameDuration,
          allPhotosFrameDurationSeconds,
          timelapseOutputFps,
          crossfade: options.crossfade,
          createScratchDirectory,
          onScratchCreated: directory => { tempDir = directory; },
          buildFfmpegConcatList,
          fs,
          path
        });
        tempDir = staged.tempDir;
        listPath = staged.listPath;
        const totalVideoFrames = staged.totalVideoFrames;
        tempOutputPath = createTempOutputPath(outputPath, fs, path);
        if (typeof checkOutputStorage === 'function') checkOutputStorage(outputPath);

        if (typeof verifyEncodingPhotos === 'function') {
          await verifyEncodingPhotos();
        }
        controller.signal.throwIfAborted();

        renderState.phase = 'encoding';
        renderState.pct = 40;
        renderState.action = `Encoding video with FFmpeg (0 of ${totalVideoFrames} frames)…`;

        const onEncodeProgress = currentFrame => {
          if (controller.signal.aborted || terrariumControllers.get(req.tPaths.terrariumId) !== controller) return;
          const clamped = Math.min(currentFrame, totalVideoFrames);
          const ratio = clamped / totalVideoFrames;
          renderState.pct = Math.min(95, 40 + Math.round(ratio * 55));
          renderState.action = `Encoding video with FFmpeg (${clamped} of ${totalVideoFrames} frames)…`;
        };

        const encodedFrameCount = await encodeTimelapseVideo({
          spawn,
          listPath,
          tempOutputPath,
          photosLength: photos.length,
          timelapseOutputFps,
          shouldDownscaleHd,
          timelapseHdScaleFilter,
          crossfade: options.crossfade,
          expectedFrames: totalVideoFrames,
          onProgress: onEncodeProgress,
          controller,
          logger
        });

        controller.signal.throwIfAborted();
        if (typeof verifyEncodingPhotos === 'function') {
          await verifyEncodingPhotos();
        }
        controller.signal.throwIfAborted();

        finalizeRenderSuccess({
          tempOutputPath,
          dated: selectOutput === 'dated',
          outputPath,
          videoUrl,
          posterUrl,
          dateFactory,
          renderState,
          logger,
          fs,
          stabilization: stagedStabilization,
          coverage: renderState.coverage,
          encodedFrameCount
        });
        if (selectOutput !== 'dated') tempOutputPath = null;
      } catch (err) {
        if (err.cleanup) cleanupFrames = err.cleanup;
        handleRenderFailure(err, { controller, renderState, logger });
      } finally {
        await cleanupRenderExecution({
          tempDir,
          tempOutputPath,
          cleanupFrames,
          terrariumId: req.tPaths.terrariumId,
          controller,
          renderState,
          pendingScratchCleanup,
          pendingStagingCleanup,
          terrariumControllers,
          controllers,
          logger,
          fs
        });
      }
    };
    jobStarted = true;
    if (runtimeLifecycle) runtimeLifecycle.run('timelapse-render', render).catch(() => {
      if (terrariumControllers.get(req.tPaths.terrariumId) === controller) {
        terrariumControllers.delete(req.tPaths.terrariumId);
        renderState.renderActive = false;
      }
      controllers.delete(controller);
      renderState.status = 'error';
      renderState.stabilization = null;
      renderState.stabilizationVideoIdentity = null;
      clearCoverage(renderState);
    });
    else void render();

    res.json({ message: 'Timelapse generation started.', videoUrl, posterUrl: null });
    } catch (error) {
      next(error);
    } finally {
      if (controller && !jobStarted) {
        if (terrariumControllers.get(req.tPaths.terrariumId) === controller) {
          terrariumControllers.delete(req.tPaths.terrariumId);
          renderState.renderActive = false;
        }
        controllers.delete(controller);
      }
    }
  });

  router.post('/api/timelapse/cancel', (req, res) => {
    const terrariumId = req.tPaths.terrariumId;
    if (isDemoTerrariumId(terrariumId)) {
      return res.json({ message: 'Timelapse generation cancelled.' });
    }
    if (!scopeAvailable(req, res)) return;
    const controller = terrariumControllers.get(terrariumId);
    if (!controller) {
      return res.json({ message: 'No timelapse generation in progress.' });
    }
    const renderState = getRenderState(terrariumId);
    if (typeof req.body?.renderId !== 'string' || !req.body.renderId.trim() || req.body.renderId !== renderState.renderId) {
      return res.status(409).json({ message: 'Check the current generation progress before cancelling.' });
    }
    if (renderState.renderPublished) return res.json({ message: 'Timelapse generation is already complete.' });
    controller.abort();
    clearCoverage(renderState);
    res.json({ message: 'Cancelling generation…' });
  });

  return router;
}

module.exports = { createTimelapseRouter, encodeFfmpegVideo, cleanupRenderExecution };
