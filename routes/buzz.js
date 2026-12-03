'use strict';

const express = require('express');

const STATUS = {
  BUZZ_DISABLED: 404, BUZZ_INVALID: 400, BUZZ_NOT_FOUND: 404, BUZZ_CONFLICT: 409, BUZZ_UNAVAILABLE: 503
};

function validInput(req, fields) {
  if (Object.keys(req.query).length > 0) return false;
  if (req.body == null) return fields.length === 0;
  return typeof req.body === 'object' && !Array.isArray(req.body) &&
    Object.keys(req.body).length === fields.length && fields.every(field => Object.hasOwn(req.body, field));
}

function createBuzzRouter({ service, authorizeBuzz, timezone, createRouter = express.Router }) {
  const router = createRouter();

  function handle(ownerOnly, fields, operation) {
    return (req, res) => {
      res.set('Cache-Control', 'no-store');
      let user;
      try {
        if (authorizeBuzz(req, ownerOnly) === true && !req.tPaths?.demo && req.auth?.session?.id) user = req.auth.user;
      } catch { /* An unreadable authority decision closes this request. */ }
      const account = req.get('X-Gaia-Buzz-Account');
      if (!user?.id || ((fields.length > 0 || account !== undefined) && account !== encodeURIComponent(user.id))) {
        return res.status(403).json({ code: 'BUZZ_FORBIDDEN' });
      }
      if (!validInput(req, fields)) return res.status(400).json({ code: 'BUZZ_INVALID' });
      try {
        const actor = user.display_label || user.username || user.id;
        return res.json({ ...operation(req.body, actor), accountId: user.id, timezone });
      } catch (error) {
        const code = Object.hasOwn(STATUS, error?.code) ? error.code : 'BUZZ_UNAVAILABLE';
        return res.status(STATUS[code]).json({ code });
      }
    };
  }

  router.get('/api/buzz', handle(false, [], () => service.snapshot()));
  router.post('/api/buzz/monitoring', handle(true, ['enabled'], body => service.setMonitoring(body.enabled)));
  router.post('/api/buzz/review', handle(false, ['id', 'revision'], (body, actor) => service.review(body, actor)));
  router.post('/api/buzz/mute', handle(true, ['id'], (body, actor) => service.mute(body, actor)));
  router.post('/api/buzz/unmute', handle(true, ['rule'], (body, actor) => service.unmute(body, actor)));
  return router;
}

module.exports = { createBuzzRouter };
