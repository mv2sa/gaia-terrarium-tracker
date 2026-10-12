'use strict';

function createTimelineRouter({ express, timelineService, resolveScope, createRouter }) {
  if (!express || typeof express.Router !== 'function' || typeof timelineService?.list !== 'function' ||
      typeof resolveScope !== 'function') throw new TypeError('Timeline router dependencies required');
  const router = (createRouter || express.Router)();
  router.get('/api/timeline', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const { terrarium, ...query } = req.query;
    if (typeof terrarium !== 'string' || !terrarium || terrarium.trim() !== terrarium) {
      return res.status(400).json({ state: 'unavailable', code: 'TERRARIUM_SCOPE_REQUIRED' });
    }
    try {
      const scope = await resolveScope(req);
      if (!scope || scope.terrariumId !== terrarium) {
        return res.status(400).json({ state: 'unavailable', code: 'TIMELINE_INVALID_SCOPE' });
      }
      const result = await timelineService.list(scope, query);
      if (![200, 202, 400, 409, 503].includes(result?.status)) throw new Error('Invalid timeline result');
      if (result.status === 202) res.set('Retry-After', '1');
      return res.status(result.status).json(result.body);
    } catch (_) { return res.status(503).json({ state: 'unavailable', code: 'TIMELINE_UNAVAILABLE' }); }
  });
  return router;
}

module.exports = { createTimelineRouter };
