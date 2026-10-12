'use strict';

// Mechanical helpers for FFmpeg mocks: emit the truthful terminal progress the production encoder
// requires (final `frame=<cap>` + `progress=end`) before a successful close. They never bypass
// verification; a mock that wants a failure simply does not call them.

function expectedFramesFromArgs(args) {
  const index = args.indexOf('-frames:v');
  return index < 0 ? null : Number(args[index + 1]);
}

function lastSpawnArgs(spawn) {
  const calls = spawn.mock.calls;
  return calls[calls.length - 1][1];
}

function writeTerminalProgress(child, frames) {
  child.stdout.write(`frame=${frames}\nprogress=end\n`);
}

// Emits terminal progress for the most recent spawn of `spawn`, then closes with code 0.
function closeEncodeSuccess(child, spawn, frames) {
  const cap = frames ?? expectedFramesFromArgs(lastSpawnArgs(spawn));
  writeTerminalProgress(child, cap);
  child.emit('close', 0);
}


// ---------------------------------------------------------------------------------------------
// Real-FFmpeg fixtures: identifiable, equal-luminance synthetic frames. Each source id is drawn as
// 16 complementary cell pairs (top cell = bit, bottom cell = inverse), so every frame has exactly
// the same mean luminance (deflicker cannot disturb it) while the id survives JPEG and H.264.
// ---------------------------------------------------------------------------------------------
const { spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const WIDTH = 128;
const HEIGHT = 32;
const BITS = 16;
const CELL_W = WIDTH / BITS;
const BRIGHT = 200;
const DARK = 56;

function renderMarker(id) {
  const raw = Buffer.alloc(WIDTH * HEIGHT);
  for (let bit = 0; bit < BITS; bit++) {
    const on = ((id >> bit) & 1) === 1;
    for (let y = 0; y < HEIGHT; y++) {
      const top = y < HEIGHT / 2;
      const value = (top === on) ? BRIGHT : DARK;
      for (let x = bit * CELL_W; x < (bit + 1) * CELL_W; x++) raw[y * WIDTH + x] = value;
    }
  }
  return raw;
}

// Mean value of each cell's interior (32 cells: 16 top then 16 bottom).
function cellMeans(frame) {
  const out = [];
  for (const [y0, y1] of [[2, HEIGHT / 2 - 2], [HEIGHT / 2 + 2, HEIGHT - 2]]) {
    for (let bit = 0; bit < BITS; bit++) {
      let sum = 0;
      let n = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = bit * CELL_W + 1; x < (bit + 1) * CELL_W - 1; x++) { sum += frame[y * WIDTH + x]; n++; }
      }
      out.push(sum / n);
    }
  }
  return out;
}

// A frame is "pure" when every pair is decisively one-sided; otherwise it is a blend.
function decodeFrame(frame) {
  const cells = cellMeans(frame);
  let id = 0;
  let pure = true;
  for (let bit = 0; bit < BITS; bit++) {
    const diff = cells[bit] - cells[BITS + bit];
    if (Math.abs(diff) < 100) pure = false;
    if (diff > 0) id |= (1 << bit);
  }
  return pure ? { pure: true, id } : { pure: false, id: null };
}

// Least-squares position of `frame` on the line from marker `a` to marker `b`.
function blendFit(frame, a, b) {
  const f = cellMeans(frame);
  const ca = cellMeans(renderMarker(a));
  const cb = cellMeans(renderMarker(b));
  let num = 0;
  let den = 0;
  for (let i = 0; i < f.length; i++) { num += (f[i] - ca[i]) * (cb[i] - ca[i]); den += (cb[i] - ca[i]) ** 2; }
  const alpha = den === 0 ? 0 : num / den;
  let sq = 0;
  for (let i = 0; i < f.length; i++) { sq += (f[i] - ((1 - alpha) * ca[i] + alpha * cb[i])) ** 2; }
  return { alpha, rmse: Math.sqrt(sq / f.length) };
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { maxBuffer: 512 * 1024 * 1024, ...options });
  if (result.error || result.status !== 0) {
    throw new Error(`${command} failed: ${result.error?.message || String(result.stderr).slice(-400)}`);
  }
  return result;
}

// One FFmpeg process writes every JPEG; a second derives the PNG set from those JPEGs.
function createMarkerSources(dir, count) {
  const jpegDir = path.join(dir, 'jpeg');
  const pngDir = path.join(dir, 'png');
  fs.mkdirSync(jpegDir, { recursive: true });
  fs.mkdirSync(pngDir, { recursive: true });
  const raw = Buffer.concat(Array.from({ length: count }, (_, id) => renderMarker(id)));
  run('ffmpeg', ['-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'gray', '-s', `${WIDTH}x${HEIGHT}`,
    '-framerate', '30', '-i', 'pipe:0', '-c:v', 'mjpeg', '-q:v', '2', '-pix_fmt', 'yuvj420p',
    path.join(jpegDir, 's%05d.jpg')], { input: raw });
  run('ffmpeg', ['-v', 'error', '-i', path.join(jpegDir, 's%05d.jpg'), '-pix_fmt', 'gray',
    path.join(pngDir, 's%05d.png')]);
  const name = (folder, ext, i) => path.join(dir, folder, `s${String(i + 1).padStart(5, '0')}.${ext}`);
  return {
    jpeg: Array.from({ length: count }, (_, i) => name('jpeg', 'jpg', i)),
    png: Array.from({ length: count }, (_, i) => name('png', 'png', i))
  };
}

function hashFiles(files) {
  return files.map(file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'));
}

function decodeVideoFrames(videoPath) {
  const { stdout } = run('ffmpeg', ['-v', 'error', '-i', videoPath, '-fps_mode', 'passthrough',
    '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1']);
  const size = WIDTH * HEIGHT;
  const frames = [];
  for (let offset = 0; offset + size <= stdout.length; offset += size) frames.push(stdout.subarray(offset, offset + size));
  return frames;
}

function probeVideo(videoPath) {
  const { stdout } = run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-count_frames',
    '-show_entries', 'stream=nb_read_frames,avg_frame_rate:format=duration', '-of', 'json', videoPath]);
  const parsed = JSON.parse(String(stdout));
  return {
    frames: Number(parsed.streams[0].nb_read_frames),
    fps: parsed.streams[0].avg_frame_rate,
    duration: Number(parsed.format.duration)
  };
}

module.exports = {
  closeEncodeSuccess, decodeFrame, blendFit, createMarkerSources, hashFiles, decodeVideoFrames, probeVideo, run
};
