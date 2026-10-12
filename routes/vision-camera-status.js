'use strict';

const express = require('express');
const { cameraFreshness, CAMERA_FRESHNESS_STATUSES } = require('../lib/camera-freshness');
const { cameraOwnersFromRegistry, cameraOwnershipConfiguration } = require('../lib/camera-filename');

// Install-wide camera frame freshness for the keeper-facing Reports review panel.
//
// Deliberately a separate, narrow route rather than reusing GET /api/setup-checks: that endpoint is
// Owner-only and carries broader system status (AI/provider state, sensor mapping, safety
// acknowledgements). Widening it so a Keeper could read frame freshness would expose all of that
// too. This returns frame freshness and nothing else.
//
// Install-wide for the same reason as GET /api/vision/status: the panel loads enclosures in
// batches, so a per-terrarium call would multiply requests for one fleet-level question.
//
// Never returns filesystem paths or filenames — only a status and timing.
const CAMERA_STATUS_UNAVAILABLE = 'unavailable';
const DEFAULT_CACHE_TTL_MS = 30 * 1000;

function createVisionCameraStatusRouter(deps = {}) {
  const {
    fs,
    findLatestImage,
    loadRegistry,
    timelapseDir,
    cameraFreshMs,
    nowMs = Date.now,
    // findLatestImage walks the timelapse archive and only returns early once it finds a matching
    // day, so a camera that has never delivered scans the whole tree. That was acceptable on
    // Owner-only Setup Validation; this route is hit on every Reports refresh, so the result is
    // cached briefly. Frame freshness is a 24-hour signal — a few seconds of staleness here cannot
    // change the answer, and it keeps a dead camera from re-walking the archive on every render.
    cacheTtlMs = DEFAULT_CACHE_TTL_MS,
    logger = console
  } = deps;
  const router = (deps.createRouter || express.Router)();
  let cached = null;

  function cameraEntry(owner, ambiguousOwnerIds, now) {
    // An enclosure whose frames cannot be attributed is reported as unavailable rather than
    // omitted. Omitting it would leave it silently unmonitored, which is the failure this surface
    // exists to remove; claiming "no frames" would misdirect a keeper toward the camera when the
    // real fault is configuration.
    if (ambiguousOwnerIds.includes(owner.id)) {
      return { terrarium_id: owner.id, status: CAMERA_STATUS_UNAVAILABLE, last_frame_at: null, age_ms: null };
    }
    // One camera's failure must not blank the whole fleet's status.
    try {
      const { status, lastFrameAtMs } = cameraFreshness({
        findLatestImage,
        fs,
        cameraPrefix: owner.cameraPrefix,
        freshMs: cameraFreshMs,
        now
      });
      return {
        terrarium_id: owner.id,
        status,
        last_frame_at: lastFrameAtMs === null ? null : new Date(lastFrameAtMs).toISOString(),
        // Age is computed server-side so the UI never derives elapsed time from a browser clock
        // that may be skewed against the host that classified the frame.
        age_ms: lastFrameAtMs === null ? null : Math.max(0, now - lastFrameAtMs)
      };
    } catch (err) {
      logger.error(`[vision-camera-status] Freshness check failed for one enclosure: ${err.message}`);
      return { terrarium_id: owner.id, status: CAMERA_STATUS_UNAVAILABLE, last_frame_at: null, age_ms: null };
    }
  }

  // findLatestImage swallows traversal errors internally and returns null, so a broken mount or a
  // permission fault on the media root is otherwise indistinguishable from "this camera has no
  // frames" - a real infrastructure failure reading as a routine one. Probing the root once per
  // build (not per camera) catches the realistic version of that without reaching into
  // findLatestImage, which many other callers depend on.
  function mediaRootReadable() {
    if (!timelapseDir) return true;
    try {
      fs.readdirSync(timelapseDir);
      return true;
    } catch (err) {
      // ENOENT is deliberately NOT exempted. This probe only affects enclosures that are already
      // configured with cameras - an install with none reports an empty list regardless - so an
      // absent media root here means a typoed TIMELAPSE_DIR or a failed mount, not a fresh install.
      // Reporting that as "no frames found" would send a keeper to inspect cameras that are fine.
      logger.error(`[vision-camera-status] Camera media root is unreadable: ${err.code}`);
      return false;
    }
  }

  // Owners come from the canonical capability/ownership classification, resolved by the caller.
  // Rolling a local filter here previously excluded two legitimately-supported shapes: an enclosure
  // with has_camera false but an explicit prefix, and the single-camera install with no prefix at
  // all (legacy_single_camera). Both would have vanished from status and been silently unmonitored.
  function buildPayload(now, owners) {
    const configuration = cameraOwnershipConfiguration(owners);
    // cameraOwnershipConfiguration always populates ambiguousOwnerIds on configuration_error, so no
    // defensive fallback here: an unreachable branch would just be dead code.
    const ambiguousOwnerIds = configuration.status === 'configuration_error'
      ? configuration.ambiguousOwnerIds
      : [];
    const rootReadable = mediaRootReadable();
    return {
      fresh_within_ms: cameraFreshMs,
      checked_at: new Date(now).toISOString(),
      cameras: owners.map(owner => (rootReadable
        ? cameraEntry(owner, ambiguousOwnerIds, now)
        : { terrarium_id: owner.id, status: CAMERA_STATUS_UNAVAILABLE, last_frame_at: null, age_ms: null }))
    };
  }

  router.get('/api/vision/camera-status', (req, res) => {
    try {
      const now = nowMs();
      // The registry read is cheap and is also the strict fault detector, so it runs every time.
      // Only the archive traversal is cached, and the cache is keyed by camera ownership as well as
      // time: adding a camera or changing a prefix must not keep serving a stale fleet for the rest
      // of the TTL window.
      const owners = cameraOwnersFromRegistry(loadRegistry({ strict: true }));
      const signature = JSON.stringify(owners.map(owner => [owner.id, owner.cameraPrefix]));
      // `now < cached.at` matters as much as expiry: a backward clock step leaves the elapsed
      // comparison false until wall time catches up, which could pin a cached "fresh" result - and
      // therefore a quiet panel - for minutes or hours during a clock fault.
      const expired = now < cached?.at || now - cached?.at >= cacheTtlMs;
      if (!cached || cached.signature !== signature || expired) {
        cached = { at: now, signature, payload: buildPayload(now, owners) };
      }
      return res.json(cached.payload);
    } catch (err) {
      logger.error('[vision-camera-status] Failed to read camera frame freshness:', err.message);
      return res.status(500).json({
        error: 'Could not read camera frame freshness.',
        code: 'CAMERA_STATUS_UNAVAILABLE'
      });
    }
  });

  return router;
}

module.exports = { createVisionCameraStatusRouter, CAMERA_FRESHNESS_STATUSES, CAMERA_STATUS_UNAVAILABLE };
