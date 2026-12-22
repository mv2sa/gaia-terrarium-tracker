'use strict';

const express = require('express');
const crypto = require('node:crypto');
const request = require('supertest');
const { createBuzzRouter } = require('../routes/buzz');
const { createPushIntents } = require('../lib/buzz-push-intents');
const { hashEndpoint } = require('../lib/buzz-push-validation');

const root = '/api/buzz';
const mutations = [
  ['monitoring', { enabled: true }, 'setMonitoring', true],
  ['review', { id: 'episode', revision: 1 }, 'review', false],
  ['mute', { id: 'episode' }, 'mute', true],
  ['unmute', { rule: 'rule' }, 'unmute', true]
];
const account = 'account 2', header = 'X-Gaia-Buzz-Account', pin = encodeURIComponent(account);
function fixture({ role = 'owner', authorize, demo = false, session = 'session', user = { id: account, display_label: 'A keeper' } } = {}) {
  const app = express(), snapshot = { monitoring: true, episodes: [], mutes: [], checkedAt: 100 };
  const pushState = { publicKey: 'B'.repeat(87), subscriptionCount: 1, maxPerUser: 8, endpointHashes: ['a'.repeat(64)] };
  const intents = createPushIntents();
  const service = Object.fromEntries([
    ['pushRevision', intents.observe],
    ['pushIntent', jest.fn((id, session, action, _ticket, target, revision) => intents.prepare(id, session, action, target, revision))],
    ['consumePushIntent', jest.fn(intents.consume)],
    ['snapshot', jest.fn(() => snapshot)],
    ...mutations.map(entry => [entry[2], jest.fn(() => snapshot)]),
    ['pushStatus', jest.fn(() => ({ ...pushState, monitoring: true }))],
    ['subscribePush', jest.fn(() => ({ ...pushState, subscribed: true }))],
    ['unsubscribePush', jest.fn(() => ({ ...pushState, subscriptionCount: 0, endpointHashes: [], subscribed: false }))],
    ['revokeUserPush', jest.fn(() => ({ ...pushState, subscriptionCount: 0, endpointHashes: [], subscribed: false }))]
  ]);
  const authorizeBuzz = jest.fn(authorize || ((_req, ownerOnly) => role === 'owner' || (!ownerOnly && role === 'keeper')));
  app.use(express.json());
  app.use((req, _res, next) => { req.auth = { user, session: { id: session } }; req.tPaths = { demo }; next(); });
  app.use(createBuzzRouter({ service, authorizeBuzz, timezone: 'America/Chicago' }));
  return { client: request(app), service, snapshot, pushState, authorizeBuzz };
}

test('authorized sessions get installation-wide read-only state, verified account and installation timezone', async () => {
  const { client, snapshot, service } = fixture({ role: 'keeper' });
  for (const read of [client.get(root), client.get(root).set(header, pin)]) {
    const response = await read.expect(200);
    expect(response.body).toEqual({ ...snapshot, accountId: account, timezone: 'America/Chicago' });
    expect(response.headers['cache-control']).toBe('no-store');
  }
  await client.get(root).set(header, 'previous').expect(403);
  expect(service.snapshot).toHaveBeenCalledTimes(2);
});

test('GET forwards the ephemeral coverage reason', async () => {
  const { client, snapshot } = fixture();
  snapshot.coverage = 'unknown';
  snapshot.coverageReason = 'pi_unreachable';
  expect((await client.get(root).expect(200)).body).toMatchObject({ coverageReason: 'pi_unreachable' });
});

test.each(mutations)('authorized %s returns the same snapshot shape and derives the actor from the server', async (route, input, method, ownerOnly) => {
  const { client, snapshot, service, authorizeBuzz } = fixture();
  const result = await client.post(root + '/' + route).set(header, pin).send(input).expect(200);
  expect(result.headers['cache-control']).toBe('no-store');
  expect(result.body).toEqual({ ...snapshot, accountId: account, timezone: 'America/Chicago' });
  expect(authorizeBuzz).toHaveBeenCalledWith(expect.anything(), ownerOnly);
  expect(service[method].mock.calls).toEqual([method === 'setMonitoring' ? [true] : [input, 'A keeper']]);
});

test('keeper review is allowed; installing a mute or changing monitoring is Owner-only', async () => {
  const { client, service } = fixture({ role: 'keeper' });
  for (const [action, body, method, ownerOnly] of mutations) {
    await client.post(root + '/' + action).set(header, pin).send(body).expect(ownerOnly ? 403 : 200);
    expect(service[method]).toHaveBeenCalledTimes(ownerOnly ? 0 : 1);
  }
});

test.each([{ session: null }, { user: null }, { role: 'viewer' }, { demo: true },
  { authorize: () => { throw new Error('authority is unreadable'); } }])('denied sessions never consult the shared store', async policy => {
  const { client, service } = fixture(policy);
  expect((await client.get(root).expect(403)).body).toEqual({ code: 'BUZZ_FORBIDDEN' });
  for (const [action, body, method] of mutations) {
    await client.post(root + '/' + action).set(header, pin).send(body).expect(403);
    expect(service[method]).not.toHaveBeenCalled();
  }
  expect(service.snapshot).not.toHaveBeenCalled();
});

test.each([['username', { id: account, username: 'local-keeper' }, 'local-keeper'], ['ID', { id: account }, account]])(
  'records an authenticated %s if a display label is absent', async (_label, user, actor) => {
    const { client, service } = fixture({ user }), body = { id: 'episode', revision: 2 };
    await client.post(root + '/review').set(header, pin).send(body).expect(200);
    expect(service.review).toHaveBeenCalledWith(body, actor);
  });

test('all mutations require the account that saw the action and reject explicit or extraneous scope', async () => {
  const { client, service } = fixture();
  for (const [action, body, method] of mutations) {
    const endpoint = root + '/' + action;
    await client.post(endpoint).send(body).expect(403);
    await client.post(endpoint).set(header, 'old-account').send(body).expect(403);
    await client.post(endpoint + '?terrarium=demo').set(header, pin).send(body).expect(400);
    await client.post(endpoint).set(header, pin).send({ ...body, terrarium: 'demo' }).expect(400);
    await client.post(endpoint).set(header, pin).send({ ...body, scope: 'demo' }).expect(400);
    await client.post(endpoint).set(header, pin).expect(400);
    expect(service[method]).not.toHaveBeenCalled();
  }
  await client.get(root + '?terrarium=arbitrary').expect(400);
  await client.get(root).send({ terrarium: 'other' }).expect(400);
  await client.post(root + '/monitoring').set(header, pin).send(['enabled']).expect(400);
  await client.post(root + '/monitoring').set(header, pin).send({ wrong: 'key' }).expect(400);
});

test.each([['BUZZ_DISABLED', 404], ['BUZZ_NOT_FOUND', 404], ['BUZZ_INVALID', 400],
  ['BUZZ_FORBIDDEN', 403], ['BUZZ_CONFLICT', 409], ['BUZZ_PUSH_LIMIT', 409], ['BUZZ_PUSH_EXPIRED', 409],
  ['BUZZ_UNAVAILABLE', 503], ['private-path', 503], [undefined, 503]])(
  'returns fixed status and sanitized error for %s', async (code, status) => {
    const { client, service } = fixture();
    service.snapshot.mockImplementation(() => { throw Object.assign(new Error('private data'), { code }); });
    const result = await client.get(root).expect(status);
    expect(result.body).toEqual({ code: code && code.startsWith('BUZZ_') ? code : 'BUZZ_UNAVAILABLE' });
  });

test('push routes allow Keepers and Owners to manage their own subscriptions with strict header and input checks', async () => {
  const { client, service, pushState } = fixture({ role: 'keeper' });
  const getRes = await client.get(`${root}/push`).set(header, pin).expect(200);
  expect(getRes.headers['cache-control']).toBe('no-store');
  expect(getRes.body).toEqual({ ...pushState, writeProtocol: 1, monitoring: true, accountId: account, timezone: 'America/Chicago' });
  expect(service.pushStatus).toHaveBeenCalledWith(account, true);
  await client.get(`${root}/push`).set(header, pin).set('X-Gaia-Buzz-Delivery', '0').expect(200);
  expect(service.pushStatus).toHaveBeenLastCalledWith(account, false);
  const prepare = async (operation, reuse = false) => {
    const input = { operation };
    if (operation !== 'subscriptions') input.endpointHash = hashEndpoint(subBody.endpoint);
    if (operation === 'subscribe') Object.assign(input, subBody, { publicKey: pushState.publicKey, ...(reuse ? { reuse } : {}) });
    const read = await client.get(`${root}/push`).set(header, pin).expect(200);
    return (await client.post(`${root}/push/intent`).set(header, pin)
      .set('X-Gaia-Buzz-Revision', read.headers['x-gaia-buzz-revision']).send(input).expect(200)).body.ticket;
  };
  await client.post(`${root}/push/intent`).send({ operation: 'subscribe' }).expect(403);
  await client.post(`${root}/push/intent`).set(header, pin).send({ operation: 'subscribe', unknown: true }).expect(400);

  const subBody = { endpoint: 'https://fcm.googleapis.com/fcm/send/a', keys: {
    p256dh: crypto.createECDH('prime256v1').generateKeys().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') } };
  await client.post(`${root}/push/subscribe`).send(subBody).expect(403);
  await client.post(`${root}/push/subscribe`).set(header, pin).send({ ...subBody, extra: 1 }).expect(400);
  const subRes = await client.post(`${root}/push/subscribe`).set(header, pin)
    .set('X-Gaia-Buzz-Ticket', await prepare('subscribe')).send(subBody).expect(200);
  expect(subRes.body.subscribed).toBe(true);
  expect(service.subscribePush).toHaveBeenCalledWith(account, subBody, pushState.publicKey);
  await client.post(`${root}/push/subscribe`).set(header, pin).send({ ...subBody, reuse: 'true' }).expect(400);
  await client.post(`${root}/push/subscribe`).set(header, pin).send({ ...subBody, reuse: true, extra: 1 }).expect(400);
  await client.post(`${root}/push/subscribe`).set(header, pin)
    .set('X-Gaia-Buzz-Ticket', await prepare('subscribe', true)).send({ ...subBody, reuse: true }).expect(200);
  expect(service.subscribePush).toHaveBeenLastCalledWith(account, { ...subBody, reuse: true }, pushState.publicKey);

  await client.post(`${root}/push/unsubscribe`).send({ endpoint: subBody.endpoint }).expect(403);
  const unsubRes = await client.post(`${root}/push/unsubscribe`).set(header, pin)
    .set('X-Gaia-Buzz-Ticket', await prepare('unsubscribe')).send({ endpoint: subBody.endpoint }).expect(200);
  expect(unsubRes.body.subscribed).toBe(false);
  expect(service.unsubscribePush).toHaveBeenCalledWith(account, { endpoint: subBody.endpoint });

  await client.delete(`${root}/push/subscriptions`).expect(403);
  await client.delete(`${root}/push/subscriptions?terrarium=demo`).set(header, pin).expect(400);
  for (const query of ['writeProtocol=2', 'writeProtocol=1&terrarium=demo', 'writeProtocol=1&writeProtocol=1']) {
    await client.delete(`${root}/push/subscriptions?${query}`).set(header, pin).expect(400);
  }
  await client.get(`${root}/push?writeProtocol=1`).set(header, pin).expect(400);
  await client.delete(`${root}/push/subscriptions?writeProtocol=1`).set(header, pin).expect(409);
  const clearRes = await client.delete(`${root}/push/subscriptions`).set(header, pin)
    .set('X-Gaia-Buzz-Ticket', await prepare('subscriptions')).expect(200);
  expect(clearRes.body.subscriptionCount).toBe(0);
  expect(service.revokeUserPush).toHaveBeenCalledWith(account);
});

test('an absent request body is accepted only for state reads', async () => {
  const app = express(), service = { snapshot: () => ({ monitoring: false }), mute: jest.fn() };
  app.use((req, _res, next) => { req.auth = { user: { id: account }, session: { id: 's' } }; next(); });
  app.use(createBuzzRouter({ service, authorizeBuzz: () => true, timezone: 'Etc/UTC' }));
  await request(app).get(root).expect(200);
  await request(app).post(root + '/mute').set(header, pin).expect(400);
  expect(service.mute).not.toHaveBeenCalled();
});
