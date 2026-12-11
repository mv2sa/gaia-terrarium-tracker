'use strict';

const express = require('express');
const { resolveDemoAsset } = require('../lib/arcadia/asset-resolver');
const { createMediaOriginals } = require('../lib/media-originals');
const { sendMediaOriginal } = require('../lib/media-http');

function createImagesRouter(deps) {
  const {
    fs,
    path,
    timelapseDir,
    safeUploadedFilename,
    pathInsideDir,
    loadRegistry,
    cameraOwnersFromRegistry,
    cameraFrameOwnershipValidation
  } = deps;
  const router = (deps.createRouter || express.Router)();
  const originals = createMediaOriginals({ fs, path });

  // Committed Arcadia demo asset passthrough (lib/arcadia-contract.json global_surface_policies
  // "camera_media" -> "demo_asset_resolver"). Timelapse candidate/poster URLs for a demo-scoped
  // observation are `/api/images/timelapse/demo-asset/<id>` references built by
  // lib/services/timelapse.js's timelapseImageUrl(); this is the one route that turns such a
  // reference back into a validated on-disk file, re-verifying its sha256 against the manifest
  // on every request. Registered before the express.static mount below so a same-prefix demo
  // asset id can never be shadowed by (or leak into) real timelapse file lookups.
  router.get('/api/images/timelapse/demo-asset/:assetId', (req, res) => {
    const asset = resolveDemoAsset(`demo://assets/${req.params.assetId}`);
    if (!asset.ok) {
      return res.status(404).send('Demo asset not found');
    }
    res.setHeader('Content-Type', asset.mimeType);
    return res.send(asset.buffer);
  });

  router.use('/api/images/timelapse', (req, res, next) => {
    if (req.tPaths?.demo !== true) return next();
    return res.status(404).json({
      error: 'Demo camera media must use a committed manifest asset.',
      code: 'ARCADIA_MEDIA_NOT_FOUND',
      available: false
    });
  });

  router.get('/api/images/timelapse/{*relativePath}', (req, res) => {
    const explicitTerrarium = typeof req.query.terrarium === 'string'
      ? req.query.terrarium.trim()
      : '';
    if (!explicitTerrarium || !req.tPaths?.terrariumId || explicitTerrarium !== req.tPaths.terrariumId) {
      return res.status(400).json({
        error: 'An explicit terrarium query is required for camera media.',
        code: 'TERRARIUM_SCOPE_REQUIRED'
      });
    }

    const relativePath = Array.isArray(req.params.relativePath)
      ? req.params.relativePath.join('/')
      : '';
    const candidatePath = path.resolve(timelapseDir, relativePath);
    if (!relativePath || /[\0\\]/.test(relativePath) || path.isAbsolute(relativePath) ||
        relativePath.split('/').some(segment => !segment || segment === '.' || segment === '..') ||
        !pathInsideDir(candidatePath, timelapseDir)) {
      return res.status(400).json({
        error: 'Invalid camera media path.',
        code: 'INVALID_CAMERA_MEDIA_PATH'
      });
    }

    let original;
    try {
      original = originals.open({ root: timelapseDir, relativePath, lazy: true });
      const ownershipError = cameraFrameOwnershipValidation(
        path.basename(candidatePath),
        cameraOwnersFromRegistry(loadRegistry()),
        req.tPaths.terrariumId
      );
      if (ownershipError) {
        original.close();
        return res.status(ownershipError.status).json(ownershipError.body);
      }
      return sendMediaOriginal(req, res, original);
    } catch (err) {
      original?.close();
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        return res.status(404).json({
          error: 'Camera media not found.',
          code: 'CAMERA_MEDIA_NOT_FOUND'
        });
      }
      return res.status(400).json({
        error: 'Invalid camera media path.',
        code: 'INVALID_CAMERA_MEDIA_PATH'
      });
    }
  });

  router.get('/api/images/uploaded/:filename', (req, res) => {
    const filename = safeUploadedFilename(req.params.filename);
    if (!filename) {
      return res.status(400).send('Invalid image filename');
    }
    const candidatePath = path.join(req.tPaths.photosDir, filename);
    if (!pathInsideDir(candidatePath, req.tPaths.photosDir)) {
      return res.status(400).send('Invalid image filename');
    }
    let original;
    try {
      original = originals.open({ root: req.tPaths.photosDir, relativePath: filename, lazy: true });
      return sendMediaOriginal(req, res, original);
    } catch (err) {
      original?.close();
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        return res.status(404).send('Image not found');
      }
      return res.status(400).send('Invalid image filename');
    }
  });

  return router;
}

module.exports = { createImagesRouter };
