'use strict';

const express = require('express');

const STATUS = {
  BUZZ_DISABLED: 404,
  BUZZ_INVALID: 400,
  BUZZ_FORBIDDEN: 403,
  BUZZ_NOT_FOUND: 404,
  BUZZ_CONFLICT: 409,
  BUZZ_PUSH_LIMIT: 409,
  BUZZ_PUSH_EXPIRED: 409,
  BUZZ_PUSH_STALE: 409,
  BUZZ_PUSH_PENDING: 409,
  BUZZ_UNAVAILABLE: 503
};

function validInput(req, fields, pushAction) {
  const query = Object.keys(req.query);
  if (query.length && !(pushAction && query.length === 1 && req.query.writeProtocol === '1')) return false;
  if (req.body == null) return fields.length === 0;
  return typeof req.body === 'object' && !Array.isArray(req.body) &&
    Object.keys(req.body).length === fields.length && fields.every(field => Object.hasOwn(req.body, field));
}

function intentFields(body) {
  if (body?.operation === 'subscribe') return ['operation', 'endpointHash', 'endpoint', 'publicKey', 'keys', ...(body.reuse === true ? ['reuse'] : [])];
  if (body?.operation === 'unsubscribe') return ['operation', 'endpointHash'];
  return ['operation'];
}

function createBuzzRouter({ service, authorizeBuzz, timezone, createRouter = express.Router }) {
  const router = createRouter();

  function handle(ownerOnly, fields, operation, pushAction = '') {
    return (req, res) => {
      res.set('Cache-Control', 'no-store');
      let user;
      try {
        if (authorizeBuzz(req, ownerOnly) === true && !req.tPaths?.demo && req.auth?.session?.id) user = req.auth.user;
      } catch { /* An unreadable authority decision closes this request. */ }
      const isMutation = req.method !== 'GET' && req.method !== 'HEAD';
      const account = req.get('X-Gaia-Buzz-Account');
      if (!user?.id || ((isMutation || fields.length > 0 || account !== undefined) && account !== encodeURIComponent(user.id))) {
        return res.status(403).json({ code: 'BUZZ_FORBIDDEN' });
      }
      const expected = typeof fields === 'function' ? fields(req.body) : [...fields];
      if (pushAction === 'subscribe' && req.body?.reuse === true) expected.push('reuse');
      if (!validInput(req, expected, pushAction)) return res.status(400).json({ code: 'BUZZ_INVALID' });
      const session = req.auth.session.id;
      const revision = req.get('X-Gaia-Buzz-Revision');
      const stamp = () => {
        const next = service.pushRevision(user.id, session);
        if (next) res.set('X-Gaia-Buzz-Revision', next);
      };
      try {
        const actor = user.display_label || user.username || user.id;
        const ticket = req.get('X-Gaia-Buzz-Ticket');
        const key = pushAction ? service.consumePushIntent(user.id, session, pushAction, ticket, req.body) : undefined;
        // Older tabs omit the header. They still need the committed binding
        // to avoid a duplicate alert. Receipt reads explicitly opt out.
        const preference = req.get('X-Gaia-Buzz-Delivery');
        const delivery = preference === undefined || preference === '1';
        const data = operation(req.body, actor, user, { session, ticket, key, delivery, revision });
        if (pushAction || fields === intentFields || data.writeProtocol === 1) stamp();
        return res.json({ ...data, accountId: user.id, timezone });
      } catch (error) {
        const code = Object.hasOwn(STATUS, error?.code) ? error.code : 'BUZZ_UNAVAILABLE';
        // An unreadable signing key must not prevent a new confirmed removal.
        if (code === 'BUZZ_UNAVAILABLE' && req.path === '/api/buzz/push') stamp();
        return res.status(STATUS[code]).json({ code });
      }
    };
  }

  router.get('/api/buzz', handle(false, [], () => service.snapshot()));
  router.post('/api/buzz/monitoring', handle(true, ['enabled'], body => service.setMonitoring(body.enabled)));
  router.post('/api/buzz/review', handle(false, ['id', 'revision'], (body, actor) => service.review(body, actor)));
  router.post('/api/buzz/mute', handle(true, ['id'], (body, actor) => service.mute(body, actor)));
  router.post('/api/buzz/unmute', handle(true, ['rule'], (body, actor) => service.unmute(body, actor)));
  router.get('/api/buzz/push', handle(false, [], (_body, _actor, user, { delivery }) => ({ ...service.pushStatus(user.id, delivery), writeProtocol: 1 })));
  router.post('/api/buzz/push/intent', handle(false, intentFields, (body, _actor, user, { session, ticket, revision }) =>
    service.pushIntent(user.id, session, body.operation, ticket, body, revision)));
  router.post('/api/buzz/push/subscribe', handle(false, ['endpoint', 'keys'], (body, _actor, user, { key }) =>
    service.subscribePush(user.id, body, key), 'subscribe'));
  router.post('/api/buzz/push/unsubscribe', handle(false, ['endpoint'], (body, _actor, user) => service.unsubscribePush(user.id, body), 'unsubscribe'));
  router.delete('/api/buzz/push/subscriptions', handle(false, [], (_body, _actor, user) => service.revokeUserPush(user.id), 'subscriptions'));
  return router;
}

module.exports = { createBuzzRouter };
