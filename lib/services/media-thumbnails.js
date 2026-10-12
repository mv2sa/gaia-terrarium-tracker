'use strict';

const { createHash, randomBytes } = require('crypto');
const { createThumbnailWorker } = require('../media-thumbnail-worker');
const { createThumbnailCache } = require('../media-thumbnail-cache');
const { readThumbnailSource, thumbnailDimensions, thumbnailError } = require('../media-thumbnail-source');

const PROFILE = 'camera-upload-jpeg-thumb-v1-pillow1230';
const DEFAULT_LIMITS = Object.freeze({
  uploadBytes: 25 * 1024 * 1024, cameraBytes: 50 * 1024 * 1024, residentBytes: 50 * 1024 * 1024,
  outputBytes: 2 * 1024 * 1024, stderrBytes: 4096, timeoutMs: 10_000,
  queue: 8, cacheBytes: 256 * 1024 * 1024, cacheEntries: 4096, ttlMs: 24 * 60 * 60 * 1000,
});

function createMediaThumbnails({ fs, path, crypto = { createHash, randomBytes }, spawn,
  python = 'python3', startupPath, workerPath = path.resolve(__dirname, '../../scripts/media-thumbnail.py'),
  cacheRoot, now = Date.now, limits: overrides = {}, runtimeLifecycle }) {
  // Overrides may tighten resource budgets for tests/deployments, never loosen them.
  const limits = { ...DEFAULT_LIMITS };
  for (const [name, value] of Object.entries(overrides)) {
    if (!(name in limits) || !Number.isSafeInteger(value) || value < 1 || value > limits[name]) {
      throw new TypeError('Invalid thumbnail limit.');
    }
    limits[name] = value;
  }
  const cache = createThumbnailCache({ fs, path, crypto, cacheRoot, now, limits, profile: PROFILE });
  const runWorker = createThumbnailWorker({ spawn, python, startupPath, workerPath, limits, runtimeLifecycle });
  const queue = [];
  const controllers = new Set();
  runtimeLifecycle?.registerCancellation('thumbnails', () => {
    for (const controller of controllers) controller.abort();
  });
  const consumed = new WeakSet();
  let active = false;

  async function verify(source, signal) {
    if (signal.aborted) throw thumbnailError('rejected');
    let abort;
    const cancelled = new Promise((_, reject) => {
      abort = () => reject(thumbnailError('rejected'));
      signal.addEventListener('abort', abort, { once: true });
    });
    const verification = Promise.resolve().then(() => source.verify(source.identity));
    try {
      const valid = await Promise.race([verification, cancelled]);
      if (valid !== true || signal.aborted) throw thumbnailError('rejected');
    } finally {
      signal.removeEventListener('abort', abort);
      if (runtimeLifecycle) await Promise.allSettled([verification]);
    }
  }

  async function generate({ scopeKey, sourceKind, source, signal }) {
    const cap = sourceKind === 'camera' ? limits.cameraBytes
      : sourceKind === 'resident_reference' ? limits.residentBytes
      : limits.uploadBytes;
    const { bytes, sourceSha256 } = await readThumbnailSource({ source, cap, crypto, signal });
    const name = cache.key(scopeKey, sourceKind, sourceSha256);
    const hit = await cache.get(name, signal);
    if (hit) {
      await verify(source, signal);
      return { state: 'hit', path: cache.publicPath(name), ...hit, sourceSha256 };
    }
    const output = await runWorker(bytes, signal);
    if (output.state !== 'created') return output;
    const dimensions = thumbnailDimensions(output.bytes);
    if (!dimensions) throw thumbnailError('rejected');
    // Mandatory validator rechecks trusted scope generation, ownership and current
    // pathname identity. The original stream may be closed; no pathname is accepted.
    const outputPath = await cache.put(name, output.bytes, signal, () => verify(source, signal));
    return { ...output, ...dimensions, path: outputPath, sourceSha256 };
  }

  async function execute(job) {
    active = true;
    job.signal?.removeEventListener('abort', job.abort);
    const controller = new AbortController();
    const abort = () => controller.abort();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, limits.timeoutMs);
    job.signal?.addEventListener('abort', abort, { once: true });
    let result;
    try { result = await generate({ ...job.args, signal: controller.signal }); }
    catch (error) {
      let state = error.thumbnailState;
      if (!state) {
        if (error.code === 'MEDIA_CHANGED') state = 'rejected';
        else state = error.code === 'ENOENT' ? 'missing' : 'failed';
      }
      result = { state };
    }
    clearTimeout(timer);
    job.signal?.removeEventListener('abort', abort);
    if (timedOut) result = { state: 'timeout' };
    // The concrete verified-source adapter must close/destroy promptly. Awaiting
    // arbitrary injected cleanup is not itself covered by the active-job deadline.
    try { await job.args.source.close(); }
    catch { result = { state: 'failed' }; }
    job.resolve({ ...result, profile: PROFILE });
    active = false;
    const next = queue.shift();
    if (next) void execute(next);
  }

  async function reject(source, state) {
    try { await source?.close(); }
    catch { state = 'failed'; }
    return { state, profile: PROFILE };
  }

  function getThumbnail(args) {
    const { scopeKey, sourceKind, source, variant, signal } = args;
    if (!source) return reject(source, 'missing');
    // Do not close an already consumed object: another queued/active job owns it.
    if (consumed.has(source)) return Promise.resolve({ state: 'rejected', profile: PROFILE });
    consumed.add(source);
    if (typeof scopeKey !== 'string' || !scopeKey || scopeKey.length > 4096 ||
        !['camera', 'upload', 'demo_asset', 'resident_reference'].includes(sourceKind) ||
        !['overview', 'timeline'].includes(variant) || typeof source.verify !== 'function' ||
        signal?.aborted) return reject(source, 'rejected');
    if (active && queue.length >= limits.queue) return reject(source, 'busy');
    return new Promise(resolve => {
      const job = { args, resolve, signal };
      job.abort = () => {
        queue.splice(queue.indexOf(job), 1);
        void reject(source, 'rejected').then(resolve);
      };
      if (active) {
        queue.push(job);
        signal?.addEventListener('abort', job.abort, { once: true });
      } else void execute(job);
    });
  }

  async function ownedThumbnail(args) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    const execute = async () => {
      controllers.add(controller);
      args.signal?.addEventListener('abort', abort, { once: true });
      if (args.signal?.aborted) abort();
      try { return await getThumbnail({ ...args, signal: controller.signal }); }
      finally { controllers.delete(controller); args.signal?.removeEventListener('abort', abort); }
    };
    try { return await runtimeLifecycle.run('thumbnail', execute); }
    catch (error) {
      if (error.code !== 'RUNTIME_SHUTTING_DOWN') throw error;
      return reject(args.source, 'rejected');
    }
  }
  return { getThumbnail: runtimeLifecycle ? ownedThumbnail : getThumbnail };
}

module.exports = { createMediaThumbnails };
