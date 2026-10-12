'use strict';

const { thumbnailDimensions } = require('../lib/media-thumbnail-source');

function createMediaThumbnailsRouter({ express, references, thumbnails, resolveScope, sendMediaOriginal, createRouter }) {
  if (!express || !references || !thumbnails || typeof resolveScope !== 'function' || typeof sendMediaOriginal !== 'function') {
    throw new TypeError('Trusted media route dependencies are required.');
  }
  const router = (createRouter || express.Router)();

  function failure(res, status) {
    if (res.destroyed) return;
    if (res.headersSent) { res.destroy(); return; }
    res.status(status).json({ error: 'Media unavailable.', available: false });
  }

  function requestScope(req) {
    const scope = resolveScope(req);
    if (!scope || typeof req.query.terrarium !== 'string' || !req.query.terrarium || req.query.terrarium !== scope.id) {
      throw Object.assign(new Error('Media unavailable.'), { code: 'MEDIA_SCOPE_REQUIRED' });
    }
    return scope;
  }

  function errorStatus(error) {
    if (error.code === 'MEDIA_SCOPE_REQUIRED') return 400;
    if (error.code === 'MEDIA_CHANGED') return 409;
    if (['MEDIA_NOT_FOUND', 'ENOENT', 'ENOTDIR', 'MEDIA_INVALID_PATH', 'ELOOP'].includes(error.code)) return 404;
    return 503;
  }

  router.get('/api/media/:id/thumbnail', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const controller = new AbortController();
    const abort = () => controller.abort();
    req.once('aborted', abort);
    res.once('close', abort);
    let source;
    try {
      const scope = requestScope(req);
      const variant = req.query.variant === undefined ? 'timeline' : req.query.variant;
      if (!['overview', 'timeline'].includes(variant)) { failure(res, 400); return; }
      source = references.open(scope, req.params.id);
      const result = await thumbnails.getThumbnail({ scopeKey: source.scopeKey, sourceKind: source.sourceKind,
        source, variant, signal: controller.signal });
      if (controller.signal.aborted) return;
      if (['hit', 'created'].includes(result.state)) {
        if (!Buffer.isBuffer(result.bytes) || result.bytes.length > 2 * 1024 * 1024 || !thumbnailDimensions(result.bytes)) {
          failure(res, 503); return;
        }
        res.type('image/jpeg').send(result.bytes);
      } else {
        const status = { busy: 503, timeout: 504, rejected: 422, missing: 404, failed: 503 }[result.state] || 503;
        if (result.state === 'busy') res.setHeader('Retry-After', '1');
        failure(res, status);
      }
    } catch (error) { failure(res, errorStatus(error)); }
    finally {
      req.removeListener('aborted', abort);
      res.removeListener('close', abort);
      try { source?.close(); }
      catch { failure(res, 503); }
    }
  });

  router.get('/api/media/:id/original', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    let source;
    try {
      source = references.open(requestScope(req), req.params.id);
      if (source.verify(source.identity) !== true) throw Object.assign(new Error('Media unavailable.'), { code: 'MEDIA_CHANGED' });
      // Retain the shared helper's HEAD/range/conditional behavior while applying
      // this ephemeral reference endpoint's stricter cache policy.
      const setHeader = res.setHeader;
      res.setHeader = function (name, value) {
        return setHeader.call(this, name, name.toLowerCase() === 'cache-control' ? 'no-store' : value);
      };
      try { return sendMediaOriginal(req, res, source); }
      finally { res.setHeader = setHeader; }
    } catch (error) {
      try { source?.close(); }
      catch { failure(res, 503); return; }
      failure(res, errorStatus(error));
    }
  });

  return router;
}

module.exports = { createMediaThumbnailsRouter };
