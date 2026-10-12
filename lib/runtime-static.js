'use strict';

// sendFile's public completion callback provides ownership for static reads,
// including range/conditional responses. An opaque serve-static middleware does
// not expose its source completion and cannot be treated as a sync handler.
function createRuntimeStatic({ root, setHeaders }) {
  return (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    let pathname;
    try { pathname = decodeURIComponent(req.path); }
    catch (_) { return next(); }
    if (pathname.endsWith('/')) pathname += 'index.html';
    setHeaders(res, pathname);
    return new Promise(resolve => {
      res.sendFile(pathname, { root }, error => {
        if (error && !res.destroyed) {
          if (error.code === 'EISDIR') {
            const url = new URL(req.originalUrl, 'http://localhost');
            res.redirect(301, `${url.pathname.replace(/^\/+/, '/')}/${url.search}`);
          } else if (!res.headersSent && error.statusCode < 500) next();
          else next(error);
        }
        resolve();
      });
    });
  };
}

module.exports = { createRuntimeStatic };
