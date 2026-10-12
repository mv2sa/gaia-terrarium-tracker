'use strict';

const path = require('path');

function quoteFfmpegConcatPath(filePath) {
  const resolved = path.resolve(filePath);
  return `'${resolved.replace(/'/g, "'\\''")}'`;
}

function buildFfmpegConcatList(photos, frameDurationSeconds, { crossfade = false } = {}) {
  if (photos.length === 0) {
    return '';
  }

  const duration = Number(frameDurationSeconds).toFixed(6);
  const lines = [];

  if (crossfade && photos.length > 1) {
    const totalD = Number(frameDurationSeconds);
    const holdD = (totalD * 0.70).toFixed(6);
    const xfadeD = (totalD * 0.30).toFixed(6);

    for (let i = 0; i < photos.length - 1; i++) {
      const p = quoteFfmpegConcatPath(photos[i]);
      lines.push(`file ${p}`);
      lines.push(`duration ${holdD}`);
      lines.push(`file ${p}`);
      lines.push(`duration ${xfadeD}`);
    }
    const last = quoteFfmpegConcatPath(photos[photos.length - 1]);
    lines.push(`file ${last}`);
    lines.push(`duration ${duration}`);
    lines.push(`file ${last}`);
  } else {
    for (const photo of photos) {
      lines.push(`file ${quoteFfmpegConcatPath(photo)}`);
      lines.push(`duration ${duration}`);
    }
    lines.push(`file ${quoteFfmpegConcatPath(photos[photos.length - 1])}`);
  }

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
  buildFfmpegConcatList,
  findLatestGeneratedTimelapseVideo,
  listGeneratedTimelapseVideos,
  deleteGeneratedTimelapseVideo
};
