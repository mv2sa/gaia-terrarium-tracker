'use strict';

const express = require('express');
const { hasExactKeys } = require('../lib/resident-profile-schema');

const PUT_KEYS = ['context_epoch', 'expected_revision', 'story', 'highlights'];
const DELETE_KEYS = ['context_epoch', 'expected_revision'];

function responseForError(error) {
  const code = typeof error?.code === 'string' ? error.code : 'RESIDENT_PROFILE_FAILED';
  if (code === 'PROFILE_ID_INVALID' || code === 'PROFILE_VALUE_INVALID' || code === 'PROFILE_HIGHLIGHT_INVALID' ||
      code === 'PROFILE_UNKNOWN_FIELD' || code === 'PROFILE_FORMAT_INVALID') {
    return { status: 400, body: { code, error: 'Resident profile request is invalid.' } };
  }
  if (code === 'PROFILE_RESIDENT_NOT_ARCHIVED' || code === 'PROFILE_EPOCH_CONFLICT' || code === 'PROFILE_REVISION_CONFLICT') {
    return { status: 409, body: { code, error: code === 'PROFILE_RESIDENT_NOT_ARCHIVED' ? 'Resident must be archived.' : 'Resident profile changed. Refresh and try again.' } };
  }
  return { status: 500, body: { code: 'RESIDENT_PROFILE_UNAVAILABLE', error: 'Resident profile is unavailable.' } };
}

function exactTerrariumQuery(req) {
  const keys = Object.keys(req.query);
  return keys.length === 1 && keys[0] === 'terrarium' && typeof req.query.terrarium === 'string' && req.query.terrarium.length > 0
    ? req.query.terrarium
    : null;
}

function createResidentProfileRouter({ profileService, mediaService, references, resolveScope, createRouter = express.Router }) {
  const router = createRouter();

  router.get('/api/residents/:residentId/profile', async (req, res) => {
    const terrariumId = exactTerrariumQuery(req);
    if (!terrariumId) return res.status(400).json({ code: 'TERRARIUM_ID_REQUIRED', error: 'An explicit terrarium is required.' });
    try {
      const profile = await profileService.get({ terrariumId, residentId: req.params.residentId });
      return res.json({ profile });
    } catch (error) {
      const response = responseForError(error);
      return res.status(response.status).json(response.body);
    }
  });

  router.put('/api/residents/:residentId/profile', async (req, res) => {
    const terrariumId = exactTerrariumQuery(req);
    if (!terrariumId || !hasExactKeys(req.body, PUT_KEYS)) {
      return res.status(400).json({ code: 'RESIDENT_PROFILE_REQUEST_INVALID', error: 'Resident profile request is invalid.' });
    }
    try {
      const profile = await profileService.put({
        terrariumId,
        residentId: req.params.residentId,
        context_epoch: req.body.context_epoch,
        expected_revision: req.body.expected_revision,
        story: req.body.story,
        highlights: req.body.highlights
      });
      return res.json({ profile });
    } catch (error) {
      const response = responseForError(error);
      return res.status(response.status).json(response.body);
    }
  });

  router.delete('/api/residents/:residentId/profile', async (req, res) => {
    const terrariumId = exactTerrariumQuery(req);
    if (!terrariumId || !hasExactKeys(req.body, DELETE_KEYS)) {
      return res.status(400).json({ code: 'RESIDENT_PROFILE_REQUEST_INVALID', error: 'Resident profile request is invalid.' });
    }
    try {
      return res.json(await profileService.delete({
        terrariumId,
        residentId: req.params.residentId,
        context_epoch: req.body.context_epoch,
        expected_revision: req.body.expected_revision
      }));
    } catch (error) {
      const response = responseForError(error);
      return res.status(response.status).json(response.body);
    }
  });

  router.get('/api/residents/:residentId/media-catalogue', async (req, res) => {
    const terrariumId = exactTerrariumQuery(req);
    if (!terrariumId) return res.status(400).json({ code: 'TERRARIUM_ID_REQUIRED', error: 'An explicit terrarium is required.' });
    if (!references || typeof resolveScope !== 'function' || typeof mediaService?.catalogueFor !== 'function') {
      return res.status(503).json({ code: 'MEDIA_CATALOGUE_UNAVAILABLE', error: 'Media catalogue is unavailable.' });
    }
    try {
      const scope = resolveScope(req);
      const rows = mediaService.catalogueFor({ terrariumId, residentId: req.params.residentId });
      const media = rows.map(row => {
        const issued = references.issue(scope, {
          kind: 'resident_reference',
          relativePath: row.relativePath,
          identity: row.identity
        });
        return {
          media_id: row.media_id,
          slot: row.slot,
          original_url: issued.original_url,
          thumbnail_url: issued.thumbnail_url
        };
      });
      return res.json({ media });
    } catch (error) {
      const response = responseForError(error);
      return res.status(response.status).json(response.body);
    }
  });

  return router;
}

module.exports = { createResidentProfileRouter };
