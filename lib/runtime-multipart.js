'use strict';

const { AsyncResource } = require('node:async_hooks');
const { PassThrough } = require('node:stream');

// Multer's error counter can reach zero before a storage descriptor closes.
// Storage engines retain their actual I/O promises separately from that counter.
function retainMultipartFile(req, promise) {
  // Observe immediately; the parser can remain pending after a callback fails.
  promise.catch(() => {});
  req.multipartFiles?.push(promise);
  return promise;
}

function parseMultipart(upload, req, res, complete) {
  const input = typeof req.pipe === 'function' ? new PassThrough() : req;
  input.headers = req.headers;
  input.tPaths = req.tPaths;
  input.multipartFiles = [];
  const abort = () => { req.unpipe(input); input.end(); };
  if (input !== req) req.once('aborted', abort);
  return new Promise((resolve, reject) => {
    const done = AsyncResource.bind(error => {
      // Snapshot only at parser completion: all file callbacks have been admitted.
      Promise.allSettled(input.multipartFiles).then(results => {
        if (input !== req) {
          req.removeListener('aborted', abort);
          req.unpipe(input);
          input.destroy();
          for (const key of ['body', 'file', 'tempUploadPath', 'uploadStagingDir', 'uploadValidationError']) req[key] = input[key];
        }
        const failed = results.find(result => result.status === 'rejected');
        if (failed) throw failed.reason;
        return complete(error);
      }).then(resolve, reject);
    });
    try {
      upload(input, res, done);
      if (input !== req) {
        if (req.aborted) abort();
        else req.pipe(input);
      }
    } catch (error) { done(error); }
  });
}

// Failed targets remain owned independently of a successful durable publication.
// The resource hook retries only those exact staging paths, never consumer paths.
function createMultipartCleanup(unlink, label) {
  const pending = new Set(), runtimes = new WeakSet();
  function cleanup(target) {
    if (!target) return;
    try { unlink(target); pending.delete(target); }
    catch (error) {
      if (error.code === 'ENOENT') pending.delete(target);
      else { pending.add(target); return error; }
    }
  }
  function register(runtime) {
    if (!runtime || runtimes.has(runtime)) return;
    runtimes.add(runtime);
    runtime.registerResource(label, () => {
      for (const target of pending) cleanup(target);
      if (pending.size) throw Object.assign(new Error('Multipart staging cleanup remains pending'), { code: 'MULTIPART_CLEANUP_FAILED' });
    });
  }
  return { cleanup, register };
}

module.exports = { parseMultipart, retainMultipartFile, createMultipartCleanup };
