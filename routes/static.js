'use strict';

const express = require('express');
const path = require('path');
const { createStaticService } = require('../lib/services/static');
const { demoTimelapseClipReference } = require('../lib/arcadia/demo-timelapse');
const { resolveDemoAsset } = require('../lib/arcadia/asset-resolver');
const { ARCADIA_DEMO_ACTIVE } = require('../lib/middleware/arcadia-scope-policy');

function sendFileByBasename(res, filePath) {
  return res.sendFile(path.basename(filePath), { root: path.dirname(filePath) });
}

function sendAppShellFile(res, filePath, setAppShellNoCacheHeaders, sendFile = sendFileByBasename) {
  setAppShellNoCacheHeaders(res, filePath);
  return sendFile(res, filePath);
}

function createStaticRouter(deps) {
  const {
    publicDir,
    setAppShellNoCacheHeaders,
    isDemoTerrariumId,
    service = createStaticService(deps)
  } = deps;
  const router = (deps.createRouter || express.Router)();
  const sendFile = deps.sendFile || sendFileByBasename;

  function demoScope(req) {
    return req.tPaths?.demo === true || req[ARCADIA_DEMO_ACTIVE] === true ||
      req.auth?.user?.role === 'demo' || (req.tPaths?.demo === undefined && isDemoTerrariumId?.(req.tPaths?.terrariumId));
  }

  router.get('/timelapse.mp4', (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    const session = demoScope(req) ? { active: true } : deps.resolveActiveDemoScope?.(req, res);
    if (session?.handled) return;
    if (session?.active === true) {
      // Never call service.timelapseVideoPath()/ffmpeg output lookup for a demo-scoped request:
      // serve the single committed, hash-verified demo clip asset directly.
      const asset = resolveDemoAsset(demoTimelapseClipReference());
      if (!asset.ok) return res.status(404).send('Timelapse video not generated yet.');
      res.setHeader('Content-Type', asset.mimeType);
      return res.send(asset.buffer);
    }
    const videoPath = service.timelapseVideoPath(req.tPaths.terrariumId);
    if (videoPath) return sendFile(res, videoPath);
    return res.status(404).send('Timelapse video not generated yet.');
  });

  // Generated files share the public root with the app shell. Direct playback URLs are not
  // terrarium-scoped API requests, so also resolve the current session before static delivery.
  router.use((req, res, next) => {
    let pathname;
    try { pathname = path.posix.normalize(decodeURIComponent(req.path)); }
    catch { return res.sendStatus(400); }
    if (!/^\/timelapse(?:\/|\.mp4$|$)/i.test(pathname)) return next();
    res.setHeader('Cache-Control', 'private, no-store');
    if (demoScope(req)) return res.sendStatus(404);
    const session = deps.resolveActiveDemoScope?.(req, res);
    if (session?.handled) return;
    if (session?.active !== false) return res.sendStatus(404);
    return next();
  });

  router.use(deps.createStatic ? deps.createStatic({ root: publicDir, setHeaders: setAppShellNoCacheHeaders })
    : express.static(publicDir, { setHeaders: setAppShellNoCacheHeaders }));

  router.get('/style-guide', (req, res) => {
    return sendAppShellFile(res, path.join(publicDir, 'style-guide.html'), setAppShellNoCacheHeaders, sendFile);
  });

  router.get('/{*splat}', (req, res) => {
    if (/^\/api(?:\/|$)/i.test(req.path)) {
      res.set('Cache-Control', 'no-store');
      // When Auth v2 is disabled, Settings still probes passkey capability; return JSON 200
      // with no secureContextEligible boolean so the card stays hidden without 404 console noise.
      if (req.path === '/api/auth-v2/passkey/capability') {
        return res.status(200).json({ available: false });
      }
      return res.status(404).json({ error: 'Not found' });
    }
    return sendAppShellFile(res, path.join(publicDir, 'index.html'), setAppShellNoCacheHeaders, sendFile);
  });

  return router;
}

module.exports = { createStaticRouter, sendAppShellFile };
