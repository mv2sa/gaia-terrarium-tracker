'use strict';

const express = require('express');
const { ERROR_CODES } = require('../lib/keeper-ai/constants');
const { CARE_ERROR_CODES } = require('../lib/keeper-ai/care/contract');
const { serializeRejection, isAuthError } = require('../lib/keeper-ai/rejection');
const { serializePreparation } = require('../lib/keeper-ai/preparation-failure');

const SAFE_CODES = new Set([...Object.values(ERROR_CODES), ...Object.values(CARE_ERROR_CODES),
  'INVALID_BODY', 'MODEL_CATALOG_REQUIRED', 'RESTORE_BLOCKED', 'FLEET_REVIEW_UNAVAILABLE', 'EVIDENCE_NOT_FOUND',
  'TROUBLESHOOTER_SCOPE_INVALID', 'TROUBLESHOOTER_UNAVAILABLE', 'NO_MATCHING_RUNBOOK',
  'STATE_MUTATION_CONFLICT', 'STATE_CORRUPT', 'STATE_CLOCK_INVALID', 'STATE_PATH_UNSAFE', 'STATE_FILE_TOO_LARGE',
  'STATE_WRITE_FAILED', 'STATE_MIGRATION_PENDING', 'STATE_OFFLINE_LOCKED', 'PROJECTION_TOO_LARGE', 'PROJECTION_TOO_DEEP', 'PROJECTION_INVALID_VALUE', 'PROJECTION_INVALID_STATE',
  'PROJECTION_INVALID_SCOPE', 'REQUEST_ABORTED', 'REQUEST_TIMEOUT', 'NETWORK_ERROR', 'GOOGLE_API_ERROR', 'OPENAI_API_ERROR', 'HOSTED_PROVIDER_API_ERROR', 'RESPONSE_TOO_LARGE',
  'RESIDENT_NOT_FOUND', 'CARE_PROFILE_NOT_FOUND', 'CARE_PROFILE_EXISTS', 'CARE_TARGET_SELECTION_REQUIRED',
  'CONSENT_INVALID', 'CONSENT_STALE', 'NOTES_CONSENT_REQUIRED', 'WEEKLY_AI_OPT_IN_REQUIRED', 'RETRY_NOT_ALLOWED',
  'WEEKLY_AUTHORITY_CHANGED_IN_FLIGHT', 'TURN_NOT_FOUND',
  'SAVED_REVIEW_LIMIT_REACHED', 'SAVED_REVIEW_INVALID', 'SAVED_REVIEW_NOT_FOUND', 'SAVED_REVIEW_CORRUPT',
  'WEEKLY_ENRICHMENT_NOT_FOUND', 'WEEKLY_ENRICHMENT_CORRUPT', 'WEEKLY_JOB_CORRUPT', 'WEEKLY_ENRICHMENT_FAILED',
  'ARTIFACT_SCOPE_INVALID', 'ARTIFACT_LOCK_BUSY', 'ARTIFACT_PATH_UNSAFE', 'ARTIFACT_TOO_LARGE',
  'ARTIFACT_CORRUPT', 'ARTIFACT_EXISTS', 'ARTIFACT_CONFLICT', 'ARTIFACT_DISK_FULL', 'ARTIFACT_SAVE_FAILED',
  'ARTIFACT_SAVE_UNCERTAIN', 'REPORT_WEEKLY_INVALID', 'REPORT_WEEKLY_ABSENT', 'REPORT_SCOPE_UNAVAILABLE',
  'REPORT_RESTORE_BLOCKED', 'REPORT_LATEST_UNAVAILABLE', 'REPORT_GENERATION_BUSY', 'REPORT_GENERATION_IN_PROGRESS']);

function createKeeperAiRouter({ service, createRouter = express.Router } = {}) {
  const router = createRouter();
  router.use((_req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); });
  function handler(method, parameters = () => ({})) {
    return async (req, res) => {
      const controller = new AbortController();
      const close = () => { if (!res.writableEnded) controller.abort(); };
      res.once('close', close);
      try {
        const result = await service[method]({ req, body: req.body, signal: controller.signal, ...parameters(req) });
        if (!res.destroyed) return res.status(200).json(result);
      } catch (error) {
        const code = SAFE_CODES.has(error.code) ? error.code : 'KEEPER_AI_ERROR';
        let status = Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : 500;
        if (['GOOGLE_API_ERROR', 'OPENAI_API_ERROR', 'HOSTED_PROVIDER_API_ERROR'].includes(code) && [400, 401, 403, 404].includes(status)) {
          status = 502;
        }
        const auth = isAuthError(code, status);
        const rejection = !auth ? serializeRejection(error) : null;
        const preparation = serializePreparation(error, status, code);
        const earliestExpiry = typeof error.earliest_expiry_at === 'string' && Number.isFinite(Date.parse(error.earliest_expiry_at))
          ? error.earliest_expiry_at : null;
        if (!res.destroyed) return res.status(status).json({ code, message: 'Keeper AI could not complete this request. Review the displayed status before trying again.',
          ...(rejection ? { rejection } : {}),
          ...(preparation ? { preparation } : {}),
          ...(earliestExpiry ? { earliest_expiry_at: earliestExpiry } : {}),
          ...(Number.isSafeInteger(error.retryAfter) && error.retryAfter >= 0 ? { retry_after: error.retryAfter } : {}) });
      } finally { res.removeListener('close', close); }
    };
  }
  router.get('/api/keeper-ai/status', handler('getStatus', req => ({ demo: req.tPaths?.demo === true })));
  router.get('/api/keeper-ai/settings', handler('getSettings'));
  router.put('/api/keeper-ai/settings', handler('updateSettings'));
  router.put('/api/keeper-ai/key', handler('setKey'));
  router.delete('/api/keeper-ai/key', handler('deleteKey'));
  router.get('/api/keeper-ai/models', handler('getCachedModels'));
  router.post('/api/keeper-ai/models', handler('listModels'));
  router.post('/api/keeper-ai/test', handler('runTest'));
  router.post('/api/keeper-ai/care/test', handler('testCare'));
  router.post('/api/keeper-ai/care/draft', handler('draftCare'));
  router.post('/api/keeper-ai/care/compare', handler('compareCare'));
  router.post('/api/keeper-ai/fleet-briefing/prepare', handler('prepareFleetBriefing'));
  router.post('/api/keeper-ai/fleet-briefing/generate', handler('generateFleetBriefing'));
  router.post('/api/keeper-ai/fleet-briefing/evidence', handler('getFleetBriefingEvidence'));
  router.post('/api/keeper-ai/fleet-briefing/close', handler('closeFleetBriefing'));
  router.post('/api/keeper-ai/troubleshooter/inspect', handler('inspectTroubleshooter', req => ({ demo: req.tPaths?.demo === true })));
  router.post('/api/keeper-ai/troubleshooter/prepare', handler('prepareTroubleshooter'));
  router.post('/api/keeper-ai/troubleshooter/explain', handler('explainTroubleshooter'));
  router.post('/api/keeper-ai/troubleshooter/evidence', handler('getTroubleshooterEvidence'));
  router.post('/api/keeper-ai/troubleshooter/close', handler('closeTroubleshooter'));
  router.post('/api/keeper-ai/reviews/prepare', handler('prepareReview', req => ({ query: req.query })));
  router.post('/api/keeper-ai/reviews/:id/turn', handler('turnReview', req => ({ reviewId: req.params.id })));
  router.post('/api/keeper-ai/reviews/:id/save', handler('saveReviewTurn', req => ({ reviewId: req.params.id })));
  router.get('/api/keeper-ai/reviews/:id/evidence/:evidenceId', handler('getEvidence', req => ({ reviewId: req.params.id, evidenceId: req.params.evidenceId })));
  router.delete('/api/keeper-ai/reviews/:id', handler('deleteReview', req => ({ reviewId: req.params.id })));
  router.get('/api/keeper-ai/weekly/summary', handler('getWeeklySummary'));
  router.get('/api/keeper-ai/weekly/scope', handler('getWeeklyScope'));
  router.put('/api/keeper-ai/weekly/scope', handler('updateWeeklyScope'));
  router.get('/api/keeper-ai/weekly/enrichments/:revisionId', handler('readWeeklyEnrichment', req => ({ revisionId: req.params.revisionId })));
  router.get('/api/keeper-ai/weekly/enrichments/:revisionId/evidence/:evidenceId', handler('readWeeklyEnrichmentEvidence', req => ({ revisionId: req.params.revisionId, evidenceId: req.params.evidenceId })));
  router.post('/api/keeper-ai/weekly/retry', handler('retryWeeklyEnrichment'));
  router.get('/api/keeper-ai/saved-reviews', handler('listSavedReviews'));
  router.get('/api/keeper-ai/saved-reviews/:saveId', handler('readSavedReview', req => ({ saveId: req.params.saveId })));
  router.get('/api/keeper-ai/saved-reviews/:saveId/evidence/:evidenceId', handler('readSavedReviewEvidence', req => ({ saveId: req.params.saveId, evidenceId: req.params.evidenceId })));
  return router;
}

module.exports = { createKeeperAiRouter };
