'use strict';
const express = require('express');
const { createHash, randomUUID } = require('crypto');
const { normalizeRole, ROLES } = require('../lib/authorization');
const { ARCADIA_DEMO_ACTIVE } = require('../lib/middleware/arcadia-scope-policy');

function createSensorAuthorityRouter({ service, localAuthEnabled, appendAuditEvent, logger = console, createRouter = express.Router }) {
  const router = createRouter();
  const owner = (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    const isDemo = Boolean(req.tPaths && req.tPaths.demo === true) || req[ARCADIA_DEMO_ACTIVE] === true;
    if (localAuthEnabled() === false || isDemo || !req.auth?.user || normalizeRole(req.auth.user.role) !== ROLES.OWNER) return res.status(403).json({ error: 'Forbidden.' });
    return next();
  };
  const unavailable = (res, error) => {
    if (error && error.code === 'SENSOR_AUTHORITY_DISABLED') return res.status(503).json({ code: error.code, retryable: true });
    const status = error && error.retryable ? 503 : 400;
    const code = error && typeof error.code === 'string' && error.code.startsWith('SENSOR_') ? error.code : 'SENSOR_AUTHORITY_UNAVAILABLE';
    return res.status(status).json({ code, ...(status === 503 ? { retryable: true } : {}) });
  };
  // A durably committed mutation must never be reported as a failure, because enrollment exposes
  // the raw credential exactly once — failing the response would strand an active credential that
  // can never be recovered. An unaudited mutation must still be discoverable, so the failure is
  // logged by identifier. Audit fields never carry the secret or revision payload bytes.
  const audit = (fields) => {
    if (!appendAuditEvent) return;
    try {
      appendAuditEvent(fields);
    } catch (error) {
      const { event, eventId, nodeId, credentialId, producerId, generationId } = fields;
      logger.error('[sensor-authority] audit write failed; mutation already committed', {
        event, eventId, nodeId, credentialId, producerId, generationId, reason: error && error.message
      });
    }
  };
  router.post('/api/sensor-authority/nodes', owner, (req, res) => {
    try {
      const result = service.enrollNode({ allowedTerrariumIds: req.body && (req.body.allowed_terrarium_ids || req.body.allowedTerrariumIds) });
      audit({ event: 'sensor_authority_enrollment', actorUserId: req.auth.user.id, outcome: 'success', eventId: randomUUID(), nodeId: result.nodeId, credentialId: result.credentialId });
      return res.status(201).json({ node_id: result.nodeId, credential_id: result.credentialId, allowed_terrarium_ids: result.allowedTerrariumIds, credential_secret: result.secret });
    } catch (error) { return unavailable(res, error); }
  });
  router.post('/api/sensor-authority/assignments', owner, (req, res) => {
    try {
      const body = req.body || {};
      const result = service.registerProducer({ producerId: body.producer_id, nodeId: body.node_id, terrariumId: body.terrarium_id, label: body.label, generationId: body.generation_id, fence: body.fence });
      audit({ event: 'sensor_authority_assignment', actorUserId: req.auth.user.id, outcome: 'success', eventId: randomUUID(), producerId: result.producerId, generationId: result.generationId, fence: result.fence });
      return res.status(201).json({ producer_id: result.producerId, generation_id: result.generationId, fence: result.fence });
    } catch (error) { return unavailable(res, error); }
  });
  router.post('/api/sensor-authority/assignments/:producerId/staged', owner, (req, res) => {
    try {
      const body = req.body || {};
      const revisions = [];
      for (const [kind, idKey, payloadKey] of [['config', 'config_revision_id', 'config_payload'], ['calibration', 'calibration_revision_id', 'calibration_payload']]) {
        const payload = body[payloadKey];
        if (typeof payload !== 'string') throw Object.assign(new Error('Revision payload must be an exact UTF-8 string.'), { code: 'SENSOR_REVISION_INVALID' });
        revisions.push({ kind, revisionId: body[idKey], terrariumId: body.terrarium_id, label: body.label, payloadJson: payload, payloadHash: createHash('sha256').update(payload, 'utf8').digest('hex') });
      }
      const result = service.stageGeneration({ producerId: req.params.producerId, nodeId: body.node_id, terrariumId: body.terrarium_id, label: body.label, generationId: body.generation_id, fence: body.fence, config: revisions[0], calibration: revisions[1] });
      audit({ event: 'sensor_authority_generation_stage', actorUserId: req.auth.user.id, outcome: 'success', eventId: randomUUID(), nodeId: body.node_id, producerId: result.producerId, generationId: result.generationId, fence: result.fence, configRevisionId: result.configRevisionId, calibrationRevisionId: result.calibrationRevisionId });
      return res.status(result.created ? 201 : 200).json({ producer_id: result.producerId, generation_id: result.generationId, fence: result.fence, config_revision_id: result.configRevisionId, calibration_revision_id: result.calibrationRevisionId, created: result.created });
    } catch (error) { return unavailable(res, error); }
  });
  router.post('/api/sensor-authority/assignments/:producerId/:generationId/revisions', owner, (req, res) => {
    try {
      const body = req.body || {};
      const revisions = [];
      for (const [kind, idKey, payloadKey] of [['config', 'config_revision_id', 'config_payload'], ['calibration', 'calibration_revision_id', 'calibration_payload']]) {
        const payload = body[payloadKey];
        if (typeof payload !== 'string') throw Object.assign(new Error('Revision payload must be an exact UTF-8 string.'), { code: 'SENSOR_REVISION_INVALID' });
        revisions.push({ kind, revisionId: body[idKey], terrariumId: body.terrarium_id, label: body.label, payloadJson: payload, payloadHash: createHash('sha256').update(payload, 'utf8').digest('hex') });
      }
      const result = service.saveAndIssueAssignmentRevisions({ producerId: req.params.producerId, generationId: req.params.generationId, config: revisions[0], calibration: revisions[1] });
      audit({ event: 'sensor_authority_revisions', actorUserId: req.auth.user.id, outcome: 'success', eventId: randomUUID(), producerId: result.producerId, generationId: result.generationId, configRevisionId: result.configRevisionId, calibrationRevisionId: result.calibrationRevisionId });
      return res.status(201).json({ producer_id: result.producerId, generation_id: result.generationId, config_revision_id: result.configRevisionId, calibration_revision_id: result.calibrationRevisionId, created: result.created });
    } catch (error) { return unavailable(res, error); }
  });
  router.get('/api/sensor-authority/progress', owner, (req, res) => {
    try { return res.status(200).json(service.deliveryProgress()); } catch (error) { return unavailable(res, error); }
  });
  return router;
}
module.exports = { createSensorAuthorityRouter };
