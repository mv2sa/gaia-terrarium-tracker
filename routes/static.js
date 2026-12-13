'use strict';

const express = require('express');
const path = require('path');
const { createStaticService } = require('../lib/services/static');
const { demoTimelapseClipReference } = require('../lib/arcadia/demo-timelapse');
const { resolveDemoAsset } = require('../lib/arcadia/asset-resolver');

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

  router.get('/timelapse.mp4', (req, res) => {
    if (isDemoTerrariumId && isDemoTerrariumId(req.tPaths?.terrariumId)) {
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
