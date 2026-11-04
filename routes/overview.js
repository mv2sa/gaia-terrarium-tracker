'use strict';

function summaryErrorBody(code, fallback = 'OVERVIEW_SUMMARY_UNAVAILABLE') {
  return { error: { code: typeof code === 'string' && /^OVERVIEW_[A-Z0-9_]{1,80}$/.test(code) ? code : fallback } };
}

function createOverviewRouter({ express, overviewService, resolveScope, resolveSummaryScope = resolveScope, createRouter }) {
  if (!express || typeof express.Router !== 'function' || typeof overviewService?.list !== 'function' || typeof resolveScope !== 'function') throw new TypeError('Overview router dependencies required');
  const router = (createRouter || express.Router)();
  router.get('/api/overview', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (Object.hasOwn(req.query, 'terrarium')) return res.status(400).json({ error: { code: 'OVERVIEW_QUERY_INVALID' } });
    try {
      const result = await overviewService.list(await resolveScope(req), req.query);
      if (![200, 400, 409, 503].includes(result?.status)) throw new Error('Invalid overview result');
      if (result.retryAfter === 1) res.set('Retry-After', '1');
      return res.status(result.status).json(result.body);
    } catch (_) { return res.status(503).json({ error: { code: 'OVERVIEW_UNAVAILABLE' } }); }
  });
  router.get('/api/overview/sensor-summary', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (Object.keys(req.query).some(key => !['terrarium', 'selection'].includes(key)) ||
        typeof req.query.terrarium !== 'string' || !req.query.terrarium || typeof req.query.selection !== 'string') {
      return res.status(400).json({ error: { code: 'OVERVIEW_SUMMARY_QUERY_INVALID' } });
    }
    try {
      if (typeof overviewService?.sensorSummary !== 'function') {
        return res.status(503).json({ error: { code: 'OVERVIEW_SUMMARY_UNAVAILABLE' } });
      }
      let scope;
      try {
        scope = await resolveSummaryScope(req);
      } catch (scopeError) {
        if (scopeError?.status === 404 || scopeError?.code === 'OVERVIEW_TERRARIUM_UNAVAILABLE') {
          return res.status(404).json({ error: { code: 'OVERVIEW_TERRARIUM_UNAVAILABLE' } });
        }
        return res.status(503).json({ error: { code: 'OVERVIEW_SUMMARY_UNAVAILABLE' } });
      }
      const result = await overviewService.sensorSummary(scope, req.query);
      if (!result || ![200, 400, 404, 409, 503].includes(result.status) || !result.body || typeof result.body !== 'object' || Array.isArray(result.body)) {
        return res.status(503).json({ error: { code: 'OVERVIEW_SUMMARY_UNAVAILABLE' } });
      }
      if (result.status !== 200) {
        const code = result.status === 404 ? 'OVERVIEW_TERRARIUM_UNAVAILABLE' : result.body?.error?.code;
        const body = summaryErrorBody(code);
        if (result.status === 503 && result.retryAfter === 1 && body.error.code === 'OVERVIEW_BUSY') res.set('Retry-After', '1');
        return res.status(result.status).json(body);
      }
      return res.status(200).json(result.body);
    } catch (err) {
      if (err?.status === 404 || err?.code === 'OVERVIEW_TERRARIUM_UNAVAILABLE') {
        return res.status(404).json({ error: { code: 'OVERVIEW_TERRARIUM_UNAVAILABLE' } });
      }
      if (err?.status === 409) {
        return res.status(409).json(summaryErrorBody(err.code, 'OVERVIEW_SCOPE_CHANGED'));
      }
      if (err?.status === 503 || err?.code === 'OVERVIEW_TIMEOUT' || err?.code === 'OVERVIEW_BUSY') {
        return res.status(503).json(summaryErrorBody(err.code));
      }
      return res.status(503).json({ error: { code: 'OVERVIEW_SUMMARY_UNAVAILABLE' } });
    }
  });
  return router;
}

module.exports = { createOverviewRouter };
