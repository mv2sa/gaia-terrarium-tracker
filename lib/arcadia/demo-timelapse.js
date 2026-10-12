'use strict';

// Project Arcadia PR 4 - demo-safe timelapse render/status/video behavior.
//
// lib/arcadia-contract.json's "timelapse_render" global surface policy ("simulate_committed_clip")
// covers exactly three routes: POST /api/timelapse/render, GET /api/timelapse/render-status, and
// GET /timelapse.mp4. All three must behave like a normal, already-succeeded render against the
// single committed demo clip asset -- never spawning ffmpeg, never enumerating a real camera
// root/output directory, and never depending on whether a render was ever actually requested in
// this session (the clip is a static, committed file; it is always "ready"). This module is the
// single place that decides which committed assets represent that clip/poster and builds the
// deterministic render-state/stat answer both owned routes (routes/timelapse.js,
// routes/static.js) render off of, so the two stay in sync by construction instead of by
// convention.
const fs = require('fs');
const { buildDemoAssetUrl, resolveDemoAsset } = require('./asset-resolver');

const TIMELAPSE_CLIP_ASSET_ID = 'arcadia-timelapse-clip';
// The clip's final frame is night, when the resident is active -- reuse the same night overview
// asset as the poster so the two stay visually consistent.
const TIMELAPSE_POSTER_ASSET_ID = 'arcadia-overview-night';
// The bare, single-terrarium legacy endpoint the contract lists; per-terrarium
// /timelapse/<id>/timelapse.mp4 static file paths are out of scope for this policy.
const DEMO_VIDEO_URL = '/timelapse.mp4';

function demoTimelapseClipReference() {
  return buildDemoAssetUrl(TIMELAPSE_CLIP_ASSET_ID);
}

function demoTimelapsePosterReference() {
  return buildDemoAssetUrl(TIMELAPSE_POSTER_ASSET_ID);
}

// Deterministic "always ready" render-state fields for Demo Mode. Callers merge this into the
// per-terrarium renderState object returned by getRenderState() so render-status reads back
// exactly what render just wrote, without a real background render ever running.
function buildDemoRenderState({ dateFactory = () => new Date(), terrariumId = null } = {}) {
  return {
    status: 'idle',
    error: null,
    videoUrl: terrariumId
      ? `${DEMO_VIDEO_URL}?terrarium=${encodeURIComponent(terrariumId)}`
      : DEMO_VIDEO_URL,
    outputPath: demoTimelapseClipReference(),
    posterUrl: demoTimelapsePosterReference(),
    downscaleHd: false,
    darkEnabled: true,
    blurEnabled: true,
    fogEnabled: true,
    lastCompleted: dateFactory().toISOString()
  };
}

// Resolves the committed clip's real, hash-verified on-disk stats (a shipped repo asset, never
// live-rendered or captured footage) for a deterministic videoExists/videoStats answer.
function resolveDemoTimelapseClipStats({ statImpl = fs.statSync } = {}) {
  const asset = resolveDemoAsset(demoTimelapseClipReference());
  if (!asset.ok) return { exists: false, stats: null };
  try {
    const fsStats = statImpl(asset.absolutePath);
    return { exists: true, stats: { mtime: fsStats.mtime, size: fsStats.size } };
  } catch (_err) {
    return { exists: false, stats: null };
  }
}

module.exports = {
  TIMELAPSE_CLIP_ASSET_ID,
  TIMELAPSE_POSTER_ASSET_ID,
  DEMO_VIDEO_URL,
  demoTimelapseClipReference,
  demoTimelapsePosterReference,
  buildDemoRenderState,
  resolveDemoTimelapseClipStats
};
