'use strict';

const { normalizeRange } = require('./timelapse-coverage');

const ALLOWED_BYPASS_REASONS = new Set([
  'unsupported_frames',
  'crop_budget_exceeded',
  'runner_busy',
  'timed_out',
  'worker_unavailable',
  'worker_failed',
  'budget_exceeded'
]);

function sanitizeStabilization(result, isStabilize) {
  if (isStabilize === false || result?.status === 'off') {
    return { status: 'off', alignedFrames: 0, retainedArea: 1 };
  }
  if (!result || typeof result !== 'object') {
    return { status: 'bypassed', reason: 'worker_failed' };
  }
  if (result.status === 'aligned') {
    return {
      status: 'aligned',
      ...(Number.isSafeInteger(result.alignedFrames) && result.alignedFrames >= 0
        ? { alignedFrames: result.alignedFrames } : {}),
      ...(typeof result.retainedArea === 'number' && Number.isFinite(result.retainedArea)
        && result.retainedArea >= 0 && result.retainedArea <= 1 ? { retainedArea: result.retainedArea } : {})
    };
  }
  if (result.status === 'bypassed') {
    const reason = typeof result.reason === 'string' && ALLOWED_BYPASS_REASONS.has(result.reason)
      ? result.reason
      : 'worker_failed';
    return {
      status: 'bypassed',
      reason,
      ...(Number.isSafeInteger(result.alignedFrames) && result.alignedFrames >= 0
        ? { alignedFrames: result.alignedFrames } : {}),
      ...(typeof result.retainedArea === 'number' && Number.isFinite(result.retainedArea)
        && result.retainedArea >= 0 && result.retainedArea <= 1 ? { retainedArea: result.retainedArea } : {})
    };
  }
  return { status: 'bypassed', reason: 'worker_failed' };
}

function parseStabilizeOption(body) {
  if (!body || !Object.hasOwn(body, 'stabilize')) return { ok: true, stabilize: true };
  if (body.stabilize === true || body.stabilize === 'true') return { ok: true, stabilize: true };
  if (body.stabilize === false || body.stabilize === 'false') return { ok: true, stabilize: false };
  return { ok: false };
}

function assertMatchingFrames(photos) {
  if (!photos.length) {
    const error = new Error('No camera photos were found matching the selected dates, times, and quality settings.');
    error.code = 'TIMELAPSE_NO_MATCHING_FRAMES';
    throw error;
  }
}

function videoArtifactIdentity(videoPath, stats) {
  return `${videoPath}:${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
}

// Coverage describes one verified publication. It is exposed only while the latest saved output is
// exactly that artifact; failures, cancellation, restarts, deletion, replacement and a different
// latest output all yield null (unknown), never the current attempt's coverage.
function projectCoverage(renderState, videoPath, exists, stats) {
  const identity = exists && stats ? videoArtifactIdentity(videoPath, stats) : null;
  // While rendering, coverage describes the current job (encodedFrameCount still null).
  if (renderState.status === 'rendering') return renderState.coverage || null;
  if (renderState.status !== 'idle' || renderState.action === 'Generation cancelled.'
    || !identity || identity !== renderState.coverageVideoIdentity) {
    renderState.coverage = null;
    renderState.coverageVideoIdentity = null;
    return null;
  }
  return renderState.coverage || null;
}

function projectStabilization(renderState, videoPath, exists, stats) {
  if (renderState.status === 'rendering') {
    return renderState.stabilize !== false ? { status: 'pending' }
      : { status: 'off', alignedFrames: 0, retainedArea: 1 };
  }
  const identity = exists && stats ? videoArtifactIdentity(videoPath, stats) : null;
  if (renderState.status === 'error' || renderState.action === 'Generation cancelled.'
    || !identity || identity !== renderState.stabilizationVideoIdentity) {
    renderState.stabilization = null;
    renderState.stabilizationVideoIdentity = null;
    return null;
  }
  return renderState.stabilization;
}

function sanitizeStabilizeProgress(update) {
  let rawPct = null;
  if (update !== null && typeof update === 'object') {
    if (typeof update.pct === 'number') {
      rawPct = update.pct;
    }
  } else if (typeof update === 'number') {
    rawPct = update;
  }

  let pct = 20;
  if (typeof rawPct === 'number' && Number.isFinite(rawPct) && !Number.isNaN(rawPct) && rawPct >= 0) {
    if (rawPct > 35) {
      pct = 5 + Math.round((Math.min(100, rawPct) / 100) * 30);
    } else {
      pct = Math.round(rawPct);
    }
    pct = Math.max(5, Math.min(35, pct));
  }

  return {
    phase: 'stabilizing',
    pct,
    action: 'Stabilizing camera frames…'
  };
}

async function executePrepareRenderFrames({
  tPaths,
  options = {},
  selectRenderFrames,
  stageFrames,
  stabilizeStagedFrames,
  probeRenderStorage
}) {
  if (options.signal?.aborted) throw new Error('Timelapse preparation aborted.');
  // Direct service callers have the same validation-before-I/O boundary as HTTP.
  normalizeRange(options.range);
  if (typeof probeRenderStorage === 'function') probeRenderStorage();
  // Render preparation explicitly opts into the bounded archive-availability probe; direct
  // selector calls keep it off. Absent availability metadata never fails a render.
  const selected = await selectRenderFrames(tPaths, { ...options, forEncoding: true, includeArchiveAvailability: true });
  const staged = await stageFrames(selected.frames, options);

  if (options.stabilize === false) {
    return {
      photos: selected.photos,
      quality: selected.quality,
      frameDuration: selected.frameDuration,
      coverage: selected.coverage,
      encodingPhotos: staged.photos,
      cleanup: staged.cleanup,
      stabilization: { status: 'off', alignedFrames: 0, retainedArea: 1 }
    };
  }

  if (typeof stabilizeStagedFrames !== 'function') {
    return {
      photos: selected.photos,
      quality: selected.quality,
      frameDuration: selected.frameDuration,
      coverage: selected.coverage,
      encodingPhotos: staged.photos,
      cleanup: staged.cleanup,
      stabilization: {
        status: 'bypassed',
        reason: 'worker_unavailable',
        alignedFrames: 0,
        retainedArea: 1
      }
    };
  }

  let stabilized;
  try {
    let onStabilizeProgress;
    if (typeof options.onProgress === 'function') {
      onStabilizeProgress = update => {
        options.onProgress(sanitizeStabilizeProgress(update));
      };
    }

    stabilized = await stabilizeStagedFrames(staged, {
      signal: options.signal,
      onProgress: onStabilizeProgress
    });
    if (!stabilized || typeof stabilized !== 'object' || Array.isArray(stabilized)) {
      throw new Error('Invalid stabilization result');
    }
    const status = sanitizeStabilization(stabilized.stabilization, true);
    const validFrames = Array.isArray(stabilized.encodingPhotos)
      && stabilized.encodingPhotos.length === staged.photos.length
      && stabilized.encodingPhotos.every(photo => typeof photo === 'string' && photo.length > 0);
    if (status.status !== 'aligned' || !validFrames) {
      const verifiesBaseline = validFrames && stabilized.encodingPhotos.every((photo, index) => photo === staged.photos[index]);
      stabilized = { ...stabilized, encodingPhotos: staged.photos,
        verifyEncodingPhotos: verifiesBaseline ? stabilized.verifyEncodingPhotos : undefined,
        stabilization: { status: 'bypassed', reason: status.status === 'bypassed' ? status.reason : 'worker_failed',
          alignedFrames: 0, retainedArea: 1 } };
    }
  } catch (err) {
    try {
      if (typeof staged.cleanup === 'function') {
        await staged.cleanup();
      }
    } catch (cleanupErr) {
      err.cleanup = staged.cleanup;
      if (!err.code && cleanupErr.code) {
        err.code = cleanupErr.code;
      }
      throw err;
    }
    throw err;
  }

  const cleanup = async () => {
    try {
      if (typeof stabilized?.cleanup === 'function') {
        await stabilized.cleanup();
      }
    } finally {
      if (typeof staged.cleanup === 'function') {
        await staged.cleanup();
      }
    }
  };

  return {
    photos: selected.photos,
    quality: selected.quality,
    frameDuration: selected.frameDuration,
    coverage: selected.coverage,
    encodingPhotos: stabilized.encodingPhotos,
    cleanup,
    stabilization: sanitizeStabilization(stabilized.stabilization, true),
    verifyEncodingPhotos: stabilized.verifyEncodingPhotos
  };
}

module.exports = {
  ALLOWED_BYPASS_REASONS,
  sanitizeStabilization,
  parseStabilizeOption,
  projectStabilization,
  projectCoverage,
  videoArtifactIdentity,
  assertMatchingFrames,
  sanitizeStabilizeProgress,
  executePrepareRenderFrames
};
