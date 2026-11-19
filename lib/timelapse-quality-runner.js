'use strict';

const { StringDecoder } = require('string_decoder');

function validResult(result, id) {
  if (!result || result.id !== id || Object.keys(result).sort().join(',') !==
      'id,metrics,out_of_focus,reason,status') return false;
  if (result.status === 'unavailable') {
    return ['file_unavailable', 'file_changed', 'decode_unavailable'].includes(result.reason) &&
      result.metrics === null && result.out_of_focus === null;
  }
  const metrics = result.metrics;
  if (result.status !== 'measured' || result.reason !== null ||
      typeof result.out_of_focus !== 'boolean' || !metrics) return false;
  const keys = Object.keys(metrics).sort().join(',');
  if (keys !== 'brightness_mean,condensation_pct,detail_score,focus_score,saturation_mean,underexposed_pixel_pct') return false;
  const brightnessValid = Number.isFinite(metrics.brightness_mean) &&
    metrics.brightness_mean >= 0 && metrics.brightness_mean <= 255;
  const focusValid = Number.isFinite(metrics.focus_score) && metrics.focus_score >= 0;
  const detailValid = Number.isFinite(metrics.detail_score) && metrics.detail_score >= 0;
  const saturationValid = Number.isFinite(metrics.saturation_mean) &&
    metrics.saturation_mean >= 0 && metrics.saturation_mean <= 255;
  const darkValid = Number.isFinite(metrics.underexposed_pixel_pct) &&
    metrics.underexposed_pixel_pct >= 0 && metrics.underexposed_pixel_pct <= 100;
  const condensationValid = Number.isFinite(metrics.condensation_pct) &&
    metrics.condensation_pct >= 0 && metrics.condensation_pct <= 100;
  return brightnessValid && focusValid && detailValid && saturationValid && darkValid && condensationValid;
}

async function emitCachedHits({ mediaQualityCache, terrariumId, identities, frames, onResult, signal }) {
  const getIdentity = photo => identities instanceof Map ? identities.get(photo) : identities?.[photo];
  const frameList = Array.isArray(frames) ? frames : Array.from(frames);
  const candidates = frameList.map(photo => {
    const id = getIdentity(photo);
    return id ? { path: photo, identity: id } : null;
  }).filter(Boolean);

  let hits;
  try { hits = mediaQualityCache.getBatch(terrariumId, candidates); }
  catch (_) {
    throw Object.assign(new Error('Timelapse quality cache is unavailable.'), {
      code: 'TIMELAPSE_QUALITY_CACHE_UNAVAILABLE'
    });
  }
  if (hits.size > 0) {
    const cacheInfo = {
      cached: true,
      cachedCount: hits.size,
      totalCount: frameList.length,
      uncachedCount: frameList.length - hits.size
    };
    for (const [photo, hit] of hits.entries()) {
      if (signal?.aborted) throw new Error('Timelapse quality scan aborted.');
      await onResult({
        id: photo,
        status: 'measured',
        reason: null,
        metrics: hit.metrics,
        out_of_focus: hit.out_of_focus
      }, photo, cacheInfo);
    }
    return { hits, frameList, uncachedFrames: frameList.filter(photo => !hits.has(photo)) };
  }
  return { hits, frameList, uncachedFrames: frameList };
}

function createChildProtocolController({
  child,
  maxOutputBytes,
  maxStderrBytes,
  frameTimeoutMs,
  schedule,
  cancel,
  signal,
  runtimeLifecycle
}) {
  let pending = null;
  let timer = null;
  let failure = null;
  let buffer = '';
  let stderrBytes = 0;
  let ending = false;
  let closed = false;
  let resolveTerminated;
  const terminated = new Promise(resolve => { resolveTerminated = resolve; });
  const decoder = new StringDecoder('utf8');
  let resolveClose;
  let rejectClose;
  const completion = new Promise((resolve, reject) => { resolveClose = resolve; rejectClose = reject; });
  completion.catch(() => {});

  function fail(message) {
    if (failure) return;
    failure = new Error(message);
    cancel(timer);
    if (pending) { pending.reject(failure); pending = null; }
    rejectClose(failure);
    if (!closed) child.kill('SIGKILL');
  }

  function watchdog() {
    cancel(timer);
    timer = schedule(() => fail('Timelapse quality worker timed out.'), frameTimeoutMs);
  }

  function onData(data) {
    if (failure) return;
    buffer += decoder.write(data);
    if (Buffer.byteLength(buffer) > maxOutputBytes) return fail('Timelapse quality output exceeded limit.');
    const newline = buffer.indexOf('\n');
    if (newline < 0) return;
    let result;
    try { result = JSON.parse(buffer.slice(0, newline)); } catch (_) {
      return fail('Invalid timelapse quality protocol.');
    }
    buffer = buffer.slice(newline + 1);
    if (!pending || buffer || !validResult(result, pending.id)) {
      return fail('Invalid timelapse quality protocol.');
    }
    cancel(timer);
    const { resolve } = pending;
    pending = null;
    resolve(result);
  }

  const onError = () => fail('Timelapse quality worker failed.');
  const onEnd = () => {
    if (!ending || pending || buffer) fail('Timelapse quality worker ended output early.');
  };
  const onAbort = () => fail('Timelapse quality scan aborted.');
  const onStderr = data => {
    stderrBytes += data.length;
    if (stderrBytes > maxStderrBytes) fail('Timelapse quality stderr exceeded limit.');
  };
  const onClose = code => {
    closed = true;
    resolveTerminated();
    if (code !== 0 || !ending || pending || buffer) fail('Timelapse quality worker exited unexpectedly.');
    else { cancel(timer); resolveClose(); }
  };

  child.stdout.on('data', onData);
  child.stdout.on('end', onEnd);
  child.stdout.on('error', onError);
  child.stderr.on('data', onStderr);
  child.stderr.on('error', onError);
  child.on('error', onError);
  child.stdin.on('error', onError);
  child.on('close', onClose);
  signal?.addEventListener('abort', onAbort, { once: true });

  if (signal?.aborted) onAbort();

  function requestFrame(id, photoPath, expectedIdentity) {
    const request = JSON.stringify({
      id, path: photoPath,
      ...(expectedIdentity ? { expected_identity: expectedIdentity } : {})
    }) + '\n';
    if (Buffer.byteLength(request) > 16384) throw new Error('Timelapse quality request exceeded limit.');
    return new Promise((resolve, reject) => {
      pending = { id, resolve, reject };
      watchdog();
      child.stdin.write(request);
    });
  }

  async function finish() {
    ending = true;
    watchdog();
    child.stdin.end();
    await completion;
  }

  async function cleanup(iterator, consumer) {
    cancel(timer);
    signal?.removeEventListener('abort', onAbort);
    if (!closed && !failure) child.kill('SIGKILL');
    await terminated;
    // Cancellation interrupts protocol waiting, not ownership of async consumers/readers.
    if (runtimeLifecycle) await Promise.allSettled([consumer]);
    // Keep harmless error handlers until the killed child's streams have closed.
    child.stdout.removeListener('data', onData);
    child.stdout.removeListener('end', onEnd);
    child.stderr.removeListener('data', onStderr);
    child.removeListener('close', onClose);
    if (iterator.return) await iterator.return();
  }

  return {
    completion,
    get failure() { return failure; },
    requestFrame,
    finish,
    cleanup
  };
}

function createTimelapseQualityRunner({
  spawn, rootDir, setTimeout: schedule = setTimeout, clearTimeout: cancel = clearTimeout,
  frameTimeoutMs = 30000, maxOutputBytes = 8192, maxStderrBytes = 8192, runtimeLifecycle,
  mediaQualityCache
}) {
  let active = false;
  let activeTerrariumId = null;
  const controllers = new Set();
  runtimeLifecycle?.registerCancellation('timelapse-quality', () => {
    for (const controller of controllers) controller.abort();
  });
  async function scanFrameQuality(input) {
    const execute = async () => {
      const controller = new AbortController();
      const abort = () => controller.abort();
      controllers.add(controller);
      input.signal?.addEventListener('abort', abort, { once: true });
      if (input.signal?.aborted) abort();
      try { return await exclusiveScan({ ...input, signal: controller.signal }); }
      finally { controllers.delete(controller); input.signal?.removeEventListener('abort', abort); }
    };
    return runtimeLifecycle ? runtimeLifecycle.run('timelapse-quality', execute) : execute();
  }
  async function exclusiveScan(input) {
    if (active) throw Object.assign(new Error('Timelapse quality scan is busy.'), {
      code: 'TIMELAPSE_QUALITY_BUSY', retryable: true
    });
    active = true;
    activeTerrariumId = input.terrariumId || null;
    try { return await scan(input); } finally { active = false; activeTerrariumId = null; }
  }
  function clearFrameQualityCache(terrariumId) {
    if (active && activeTerrariumId === terrariumId) throw Object.assign(new Error('Timelapse quality scan is busy.'), { code: 'TIMELAPSE_QUALITY_BUSY' });
    if (!mediaQualityCache) throw Object.assign(new Error('Cache unavailable.'), { code: 'TIMELAPSE_QUALITY_CACHE_UNAVAILABLE' });
    try { return mediaQualityCache.clear(terrariumId); }
    catch (_) { throw Object.assign(new Error('Cache unavailable.'), { code: 'TIMELAPSE_QUALITY_CACHE_UNAVAILABLE' }); }
  }
  async function scan(input) {
    const { frames, onResult, signal, terrariumId, identities, expectedIdentities } = input;
    if (signal?.aborted) throw new Error('Timelapse quality scan aborted.');
    let uncachedFrames = frames;
    let hits = null;
    let frameList = null;
    const getIdentity = photo => identities instanceof Map ? identities.get(photo) : identities?.[photo];

    if (mediaQualityCache && terrariumId && identities) {
      const cachedResult = await emitCachedHits({
        mediaQualityCache, terrariumId, identities, frames, onResult, signal
      });
      hits = cachedResult.hits;
      frameList = cachedResult.frameList;
      uncachedFrames = cachedResult.uncachedFrames;
    }
    if (typeof input.beforeMeasure === 'function') await input.beforeMeasure();

    const iterator = uncachedFrames[Symbol.asyncIterator]?.() || uncachedFrames[Symbol.iterator]();
    let next = await iterator.next();
    if (next.done) return;
    if (signal?.aborted) {
      if (iterator.return) await iterator.return();
      throw new Error('Timelapse quality scan aborted.');
    }
    let child;
    try {
      child = spawn('python3', ['-B', '-m', 'vision.timelapse_quality'], {
        cwd: rootDir, stdio: ['pipe', 'pipe', 'pipe']
      });
    } catch (_) {
      if (iterator.return) await iterator.return();
      throw new Error('Timelapse quality worker failed to start.');
    }
    let consumer;
    const protocol = createChildProtocolController({
      child,
      maxOutputBytes,
      maxStderrBytes,
      frameTimeoutMs,
      schedule,
      cancel,
      signal,
      runtimeLifecycle
    });

    try {
      let index = 0;
      while (!next.done) {
        if (protocol.failure) throw protocol.failure;
        const id = String(++index);
        const photoPath = next.value;
        const expectedIdentity = expectedIdentities instanceof Map
          ? expectedIdentities.get(photoPath) : expectedIdentities?.[photoPath];
        const result = await protocol.requestFrame(id, photoPath, expectedIdentity);
        if (result.status === 'measured' && mediaQualityCache && terrariumId && identities &&
            (!input.isCurrentFrame || input.isCurrentFrame(photoPath))) {
          const frameId = getIdentity(photoPath);
          if (frameId) {
            try { mediaQualityCache.putBatch(terrariumId, [{
              path: photoPath,
              identity: frameId,
              metrics: result.metrics,
              out_of_focus: result.out_of_focus
            }]); } catch (_) {
              throw Object.assign(new Error('Timelapse quality cache is unavailable.'), { code: 'TIMELAPSE_QUALITY_CACHE_UNAVAILABLE' });
            }
          }
        }
        const workerInfo = {
          cached: false,
          cachedCount: hits ? hits.size : 0,
          totalCount: frameList ? frameList.length : 0,
          uncachedCount: uncachedFrames.length
        };
        // Observe failures immediately, including while an async onResult is applying backpressure.
        consumer = Promise.resolve(onResult(result, photoPath, workerInfo));
        await Promise.race([consumer, protocol.completion]);
        if (protocol.failure) throw protocol.failure;
        consumer = Promise.resolve(iterator.next());
        next = await Promise.race([consumer, protocol.completion]);
      }
      await protocol.finish();
    } finally {
      await protocol.cleanup(iterator, consumer);
    }
  }
  return { scanFrameQuality, clearFrameQualityCache };
}

module.exports = { createTimelapseQualityRunner };
