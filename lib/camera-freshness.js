'use strict';

// Single determination of whether recent camera frames are present in current storage.
//
// Two surfaces need this answer and must never disagree: Setup Validation (Owner-only, where an
// operator goes to diagnose) and the Reports review panel (keeper-facing, where a quiet panel
// otherwise looks identical whether the enclosure is calm or the camera is dead). Keeping the
// threshold and the staleness rule here means there is one implementation rather than a second
// copy that can drift.
//
// Deliberately returns a determination only, with no user-facing copy and no filesystem paths, so
// each surface can word it for its own audience and neither leaks a path to a keeper-facing route.
//
// Reads CURRENT STORAGE only: it reports whether a matching file exists and when it was last
// modified. mtime is not a recorded capture or receipt time, and this cannot prove a camera is
// powered on, healthy, or delivering. Copy built from it must not overclaim any of that.
const FUTURE_MTIME_TOLERANCE_MS = 5 * 60 * 1000;

const CAMERA_FRESHNESS_STATUSES = Object.freeze({
  FRESH: 'fresh',
  STALE: 'stale',
  MISSING: 'missing'
});

function cameraFreshness({ findLatestImage, fs, cameraPrefix, cameraOwners, freshMs, now }) {
  // strict so an unreadable archive directory surfaces as a fault rather than silently degrading to
  // "no frames" - a status surface must not disguise infrastructure failure as a routine result.
  const latest = findLatestImage(cameraPrefix, { strict: true, ...(Array.isArray(cameraOwners) ? { cameraOwners } : {}) });
  if (!latest) return { status: CAMERA_FRESHNESS_STATUSES.MISSING, lastFrameAtMs: null };
  let mtimeMs;
  try {
    mtimeMs = fs.statSync(latest).mtimeMs;
  } catch (error) {
    // Only a genuine disappearance is benign: the frame was rotated or cleaned up between discovery
    // and stat, so "no frame" is the honest answer. Anything else (EACCES, EIO, ...) means the
    // check itself FAILED, and reporting that as a routine missing frame would hide a real fault
    // behind a routine-looking message on a surface whose whole job is not doing that.
    // ENOTDIR is deliberately NOT benign: a path component that is not a directory is a structural
    // problem, not a frame that was rotated away between discovery and stat.
    if (error && error.code === 'ENOENT') {
      return { status: CAMERA_FRESHNESS_STATUSES.MISSING, lastFrameAtMs: null };
    }
    throw error;
  }
  // A materially future mtime would otherwise read as fresh forever, which is the worst possible
  // failure for this check: clock skew or preserved bad metadata would render a permanent all-clear
  // for a camera that may have stopped long ago. A small tolerance absorbs ordinary jitter between
  // the host and whatever wrote the file; beyond that the timestamp cannot be trusted at all.
  if (mtimeMs - now > FUTURE_MTIME_TOLERANCE_MS) {
    const invalid = new Error('Camera frame timestamp is in the future.');
    invalid.code = 'CAMERA_FRAME_TIME_INVALID';
    throw invalid;
  }
  const status = now - mtimeMs <= freshMs
    ? CAMERA_FRESHNESS_STATUSES.FRESH
    : CAMERA_FRESHNESS_STATUSES.STALE;
  return { status, lastFrameAtMs: mtimeMs };
}

module.exports = { cameraFreshness, CAMERA_FRESHNESS_STATUSES };
