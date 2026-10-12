'use strict';

// Production FFmpeg encoding for timelapse renders (#917). Pure with injected `spawn`; the route and
// the real-FFmpeg regression tests share this exact argument list and verification.

function expectedEncodedFrames(sourceCount, frameDurationSeconds, outputFps) {
  return Math.max(1, Math.round(sourceCount * frameDurationSeconds * outputFps));
}

// Parses `-progress pipe:1` key=value output. Chunks may split lines anywhere, lines may end in
// CRLF, and the final line may arrive without a newline. Parsing never depends on a callback.
// A stream is acceptable only when its LAST non-blank record is `progress=end`: any record after
// an end (a repeat, `continue`, a frame, garbage) marks it malformed, and a stream that stops
// mid-block never ends. The accepted count is the last frame reported by the block carrying the end.
function createProgressTracker(onFrame) {
  let buffer = '';
  const state = { ended: false, malformed: false, blockFrame: null, finalFrame: null };

  function consume(raw) {
    const text = raw.trim();
    if (!text) return;
    if (state.ended) { state.malformed = true; return; }
    const eq = text.indexOf('=');
    if (eq < 0) { state.malformed = true; return; }
    const key = text.slice(0, eq).trim();
    const value = text.slice(eq + 1).trim();
    if (key === 'frame') {
      if (!/^\d+$/.test(value)) { state.malformed = true; return; }
      state.blockFrame = Number(value);
      if (typeof onFrame === 'function') onFrame(state.blockFrame);
    } else if (key === 'progress') {
      if (value === 'end') {
        state.ended = true;
        state.finalFrame = state.blockFrame;
      } else if (value !== 'continue') {
        state.malformed = true;
      }
      state.blockFrame = null;
    }
  }

  return {
    write(chunk) {
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop();
      lines.forEach(consume);
    },
    finish() {
      consume(buffer);
      buffer = '';
      return state;
    }
  };
}

function buildVideoFilter({ photosLength, timelapseOutputFps, shouldDownscaleHd, timelapseHdScaleFilter, crossfade }) {
  const filters = [];
  const deflickerSize = Math.min(10, photosLength);
  if (deflickerSize >= 2) filters.push(`deflicker=s=${deflickerSize}:m=am`);
  if (crossfade && photosLength > 1) filters.push(`minterpolate=fps=${timelapseOutputFps}:mi_mode=blend:scd=none`);
  if (shouldDownscaleHd) filters.push(timelapseHdScaleFilter);
  filters.push('format=yuv420p');
  return filters.join(', ');
}

function encodeVerificationError(message) {
  const error = new Error(message);
  error.code = 'TIMELAPSE_ENCODE_VERIFICATION';
  return error;
}

async function encodeTimelapseVideo({
  spawn,
  listPath,
  tempOutputPath,
  photosLength,
  timelapseOutputFps,
  shouldDownscaleHd,
  timelapseHdScaleFilter,
  crossfade = false,
  expectedFrames,
  onProgress,
  controller,
  logger
}) {
  if (!Number.isSafeInteger(expectedFrames) || expectedFrames < 1) {
    throw encodeVerificationError('Timelapse expected frame count is invalid.');
  }
  const vfFilter = buildVideoFilter({ photosLength, timelapseOutputFps, shouldDownscaleHd, timelapseHdScaleFilter, crossfade });
  const h264BitrateArgs = shouldDownscaleHd ? [] : ['-maxrate', '12M', '-bufsize', '24M'];

  logger.log(`[Timelapse Render] Encoding ${photosLength} raw frames.`);
  const ffmpegProcess = spawn('ffmpeg', [
    '-progress', 'pipe:1',
    '-y',
    '-f', 'concat',
    '-safe', '0',
    '-i', listPath,
    '-vf', vfFilter,
    '-r', String(timelapseOutputFps),
    '-frames:v', String(expectedFrames),
    '-c:v', 'libx264',
    '-crf', '23', '-preset', 'medium',
    ...h264BitrateArgs,
    '-movflags', '+faststart',
    tempOutputPath
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  ffmpegProcess.stderr.resume();
  const tracker = createProgressTracker(onProgress);
  ffmpegProcess.stdout.on('data', chunk => tracker.write(chunk));

  await new Promise((resolve, reject) => {
    let failed = false;
    const abort = () => ffmpegProcess.kill('SIGKILL');
    controller.signal.addEventListener('abort', abort, { once: true });
    ffmpegProcess.once('error', () => { failed = true; });
    ffmpegProcess.once('close', code => {
      controller.signal.removeEventListener('abort', abort);
      const progress = tracker.finish();
      if (code !== 0 || failed || controller.signal.aborted) {
        reject(new Error(`FFmpeg failed (code ${code}).`));
      } else if (progress.malformed || !progress.ended || progress.finalFrame !== expectedFrames) {
        reject(encodeVerificationError('FFmpeg did not report the expected frame count.'));
      } else {
        resolve();
      }
    });
    if (controller.signal.aborted) abort();
  });
  controller.signal.throwIfAborted();
  return expectedFrames;
}

module.exports = { expectedEncodedFrames, createProgressTracker, encodeTimelapseVideo };
