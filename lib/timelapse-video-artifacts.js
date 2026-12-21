'use strict';

const path = require('path');
const { expectedEncodedFrames } = require('./timelapse-encoder');

function quoteFfmpegConcatPath(filePath) {
  const resolved = path.resolve(filePath);
  return `'${resolved.replace(/'/g, "'\\''")}'`;
}

// The image2 demuxer defaults to 25 fps and quantizes every concat `duration` to that grid, which
// collapses 1/30 s sources onto shared timestamps. Declaring a high-resolution packet clock after
// EVERY file keeps the declared durations the only timing authority (the `-r` input option would
// discard the daily-adaptive durations instead).
const IMAGE_PACKET_RATE = 30000;
const MICROSECONDS = 1e6;
const CROSSFADE_HOLD_SHARE = 0.7;

// Durations are differences of rounded ABSOLUTE microsecond boundaries so rounding never drifts,
// however many frames (10/37 s, 0.1 s, 1/30 s) are accumulated.
function boundaryMicros(index, frameDurationSeconds) {
  return Math.round(index * Number(frameDurationSeconds) * MICROSECONDS);
}

function durationLine(micros) {
  return `duration ${(micros / MICROSECONDS).toFixed(6)}`;
}

// `outputFps` (optional) adds a portable `#` comment naming the exact `-frames:v` cap that the
// declared durations require; the concat demuxer ignores comments and source paths are untouched.
function buildFfmpegConcatList(photos, frameDurationSeconds, { crossfade = false, outputFps } = {}) {
  if (photos.length === 0) {
    return '';
  }

  const lines = [];
  if (Number.isFinite(outputFps) && outputFps > 0) {
    const cap = expectedEncodedFrames(photos.length, Number(frameDurationSeconds), outputFps);
    lines.push(`# Encode at ${outputFps} fps with -frames:v ${cap}; the last two entries are terminal padding`);
    lines.push('# outside the output, so exact durations require that cap.');
  }
  const entry = (photo, micros) => {
    lines.push(`file ${quoteFfmpegConcatPath(photo)}`, `option framerate ${IMAGE_PACKET_RATE}`);
    if (micros !== null) lines.push(durationLine(micros));
  };
  const count = photos.length;
  const bound = index => boundaryMicros(index, frameDurationSeconds);
  const split = crossfade && count > 1;

  for (let i = 0; i < count; i++) {
    const interval = bound(i + 1) - bound(i);
    if (split && i < count - 1) {
      const hold = Math.round(interval * CROSSFADE_HOLD_SHARE);
      entry(photos[i], hold);
      entry(photos[i], interval - hold);
    } else {
      entry(photos[i], interval);
    }
  }
  // Two terminal copies of the final source start at T = N*D and T + D. The first has its own
  // interval so the second keeps a distinct timestamp; neither is a source frame, and the
  // encoder's exact frame cap keeps both outside the output.
  const last = photos[count - 1];
  entry(last, bound(count + 1) - bound(count));
  entry(last, null);

  return lines.join('\n') + '\n';
}

function generatedTimelapseFilename(filename) {
  return filename === 'timelapse.mp4' || /^timelapse_[^/\\]+\.mp4$/i.test(filename);
}

function findLatestGeneratedTimelapseVideo(terrariumId, {
  resolveTerrarium,
  getTerrariumTimelapseOutputDir,
  getTerrariumTimelapseVideoUrl,
  pathInsideDir,
  fs
}) {
  const safeId = resolveTerrarium(terrariumId).id;
  if (terrariumId != null && safeId !== terrariumId) return null;
  const outputDir = getTerrariumTimelapseOutputDir(safeId);
  if (!fs.existsSync(outputDir)) return null;

  let files;
  try {
    files = fs.readdirSync(outputDir);
  } catch (_) {
    return null;
  }

  const candidates = [];
  for (const filename of files) {
    if (!generatedTimelapseFilename(filename)) continue;
    const outputPath = path.join(outputDir, filename);
    if (!pathInsideDir(outputPath, outputDir)) continue;
    try {
      const stats = fs.statSync(outputPath);
      if (!stats.isFile()) continue;
      candidates.push({
        filename,
        outputPath,
        videoUrl: getTerrariumTimelapseVideoUrl(safeId, filename),
        stats
      });
    } catch (_) {}
  }

  candidates.sort((a, b) => b.stats.mtimeMs - a.stats.mtimeMs);
  return candidates[0] || null;
}

function listGeneratedTimelapseVideos(terrariumId, {
  resolveTerrarium,
  getTerrariumTimelapseOutputDir,
  getTerrariumTimelapseVideoUrl,
  pathInsideDir,
  fs
}) {
  const safeId = resolveTerrarium(terrariumId).id;
  if (terrariumId != null && safeId !== terrariumId) return [];
  const outputDir = getTerrariumTimelapseOutputDir(safeId);
  if (!fs.existsSync(outputDir)) return [];

  let files;
  try {
    files = fs.readdirSync(outputDir);
  } catch (_) {
    return [];
  }

  const candidates = [];
  for (const filename of files) {
    if (!generatedTimelapseFilename(filename)) continue;
    const outputPath = path.join(outputDir, filename);
    if (!pathInsideDir(outputPath, outputDir)) continue;
    try {
      const stats = fs.statSync(outputPath);
      if (!stats.isFile()) continue;
      candidates.push({
        filename,
        outputPath,
        videoUrl: getTerrariumTimelapseVideoUrl(safeId, filename),
        size: stats.size,
        mtime: stats.mtime,
        mtimeMs: stats.mtimeMs
      });
    } catch (_) {}
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates;
}

function deleteGeneratedTimelapseVideo(terrariumId, filename, {
  resolveTerrarium,
  getTerrariumTimelapseOutputDir,
  pathInsideDir,
  fs
}) {
  const safeId = resolveTerrarium(terrariumId).id;
  if (!terrariumId || safeId !== terrariumId) {
    throw Object.assign(new Error('Timelapse video not found.'), { code: 'TIMELAPSE_NOT_FOUND' });
  }
  const outputDir = getTerrariumTimelapseOutputDir(safeId);
  if (!generatedTimelapseFilename(filename)) {
    const error = new Error('Invalid timelapse video filename.');
    error.code = 'INVALID_TIMELAPSE_FILENAME';
    throw error;
  }
  const videoPath = path.join(outputDir, filename);
  if (!pathInsideDir(videoPath, outputDir)) {
    const error = new Error('Unsafe timelapse video path.');
    error.code = 'UNSAFE_TIMELAPSE_PATH';
    throw error;
  }
  if (!fs.existsSync(videoPath)) {
    const error = new Error('Timelapse video not found.');
    error.code = 'TIMELAPSE_NOT_FOUND';
    throw error;
  }
  fs.unlinkSync(videoPath);
  return { deleted: true, filename };
}

module.exports = {
  generatedTimelapseFilename,
  buildFfmpegConcatList,
  findLatestGeneratedTimelapseVideo,
  listGeneratedTimelapseVideos,
  deleteGeneratedTimelapseVideo
};
