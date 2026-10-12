'use strict';

function createOverviewRouter({ express, overviewService, resolveScope, createRouter }) {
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
  return router;
}

module.exports = { createOverviewRouter };
