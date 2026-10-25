'use strict';

const { spawn: defaultSpawn } = require('child_process');
const { resolveMediaPython } = require('./media-python-executable');

// Only trusted composition-root configuration selects the executable and fixed script.
function createThumbnailWorker({ spawn = defaultSpawn, python, startupPath, workerPath, limits, runtimeLifecycle }) {
  python = resolveMediaPython({ python, startupPath });
  const stops = new Set();
  runtimeLifecycle?.registerCancellation('thumbnail-workers', () => {
    for (const stop of stops) stop('rejected');
  });
  return function run(bytes, signal) {
    const execute = () => decode(bytes, signal);
    return runtimeLifecycle ? runtimeLifecycle.run('thumbnail-worker', execute) : execute();
  };
  function decode(bytes, signal) {
    return new Promise(resolve => {
      let child;
      let state;
      let length = 0;
      let errorLength = 0;
      const chunks = [];
      const errors = [];
      function stop(reason) {
        if (state) return;
        state = reason;
        child.kill('SIGKILL');
        child.stdin.destroy();
      }
      const abort = () => stop('rejected');
      try {
        child = spawn(python, ['-I', '-B', workerPath], {
          shell: false, stdio: ['pipe', 'pipe', 'pipe'],
          env: { LANG: 'C', PATH: '/usr/bin:/bin' },
        });
      } catch {
        resolve({ state: 'failed' });
        return;
      }
      stops.add(stop);
      child.stdout.on('data', chunk => {
        length += chunk.length;
        if (length > limits.outputBytes) stop('rejected');
        else chunks.push(chunk);
      });
      child.stderr.on('data', chunk => {
        errorLength += chunk.length;
        if (errorLength > limits.stderrBytes) stop('failed');
        else errors.push(chunk);
      });
      child.on('error', () => stop('failed'));
      child.stdin.on('error', () => { /* Exit status, not EPIPE, classifies decoder rejection. */ });
      child.once('close', code => {
        stops.delete(stop);
        signal?.removeEventListener('abort', abort);
        if (!state && code !== 0) {
          state = Buffer.concat(errors).toString().trim() === '{"category":"rejected"}'
            ? 'rejected' : 'failed';
        }
        resolve(state ? { state } : { state: 'created', bytes: Buffer.concat(chunks) });
      });
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
      else child.stdin.end(bytes);
    });
  }
}

module.exports = { createThumbnailWorker };
