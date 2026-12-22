'use strict';

const express = require('express');
const request = require('supertest');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createBuzzService } = require('../lib/services/buzz');
const { createBuzzRouter } = require('../routes/buzz');
const { createBuzzPushStore } = require('../lib/buzz-push-store');
const { hashEndpoint } = require('../lib/buzz-push-validation');

const endpoint = 'https://web.push.apple.com/synthetic';
function makeKeys() {
  const key = crypto.createECDH('prime256v1');
  return { p256dh: key.generateKeys().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') };
}
let notesDir, app, service, time, publicKey, keys;
const payload = () => ({ endpoint, keys });
const root = '/api/buzz/push';
const revisionHeader = 'X-Gaia-Buzz-Revision';
const file = () => path.join(notesDir, 'auth', 'buzz-push-subscriptions.json');
const records = () => fs.readFileSync(file());
function start(storage = fs, readPushEligibleUsers, featureEnabled = () => true) {
  app = express(); app.use(express.json());
  app.use((req, res, next) => {
    req.auth = { session: { id: req.get('Fixture-Session') || 'first' }, user: { id: req.get('Fixture-User') || 'A' } };
    req.tPaths = {};
    next();
  });
  service = createBuzzService({ fs: storage, path, notesDir, readPushEligibleUsers, featureEnabled, pushClock: () => time,
    store: { snapshot: () => ({ monitoring: true }), setMonitoring: () => {} }, acquire: {}, pushSender: {} });
  app.use(createBuzzRouter({ service, authorizeBuzz: () => true, timezone: 'UTC' }));
}
beforeEach(() => {
  notesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gaia-push-intent-'));
  time = 1;
  keys = makeKeys();
  start();
  publicKey = service.pushStatus('A').publicKey;
});
afterEach(() => fs.rmSync(notesDir, { recursive: true, force: true }));
function call(method, suffix, user = 'A', ticket) {
  const req = request(app)[method](root + suffix).set('Fixture-User', user).set('X-Gaia-Buzz-Account', user);
  if (ticket) req.set('X-Gaia-Buzz-Ticket', ticket);
  return req;
}
function preparation(operation, user = 'A', target = endpoint, revision = service.pushRevision(user, 'first'), reuse = false) {
  const body = { operation };
  if (operation !== 'subscriptions') body.endpointHash = hashEndpoint(new URL(target).href);
  if (operation === 'subscribe') Object.assign(body, { publicKey, endpoint: target, keys, ...(reuse ? { reuse } : {}) });
  return call('post', '/intent', user).set(revisionHeader, revision).send(body);
}
async function prepare(operation, user = 'A', target = endpoint, reuse = false) {
  const result = await preparation(operation, user, target, undefined, reuse).expect(200);
  expect(result.body.ticket).toEqual(expect.any(String));
  return result.body.ticket;
}
async function write(operation, ticket, user = 'A', body = {}) {
  const req = call(operation === 'subscriptions' ? 'delete' : 'post', '/' + operation, user, ticket);
  return operation === 'subscriptions' ? req : req.send(body);
}
async function enroll(user, reuse = false) {
  const ticket = await prepare('subscribe', user, endpoint, reuse);
  const result = await write('subscribe', ticket, user, { ...payload(), ...(reuse ? { reuse } : {}) });
  expect(result.status).toBe(200);
  return result.body;
}

async function observe(user = 'A', session = 'first') {
  const result = await call('get', '', user).set('Fixture-Session', session).expect(200);
  expect(result.headers['x-gaia-buzz-revision']).toEqual(expect.any(String));
  return result.headers['x-gaia-buzz-revision'];
}

test.each(['subscribe', 'unsubscribe', 'subscriptions'])('rejects a %s delayed before preparation on another device', async operation => {
  if (operation !== 'subscribe') await enroll('A');
  const revision = await observe('A', 'other-device');
  // Even an empty-account removal is an explicit choice to stay off.
  const newer = operation === 'subscribe' ? 'subscriptions' : 'subscribe';
  const ticket = await prepare(newer);
  expect((await write(newer, ticket, 'A', payload())).status).toBe(200);
  const before = service.pushStatus('A');
  await preparation(operation, 'A', endpoint, revision).set('Fixture-Session', 'other-device').expect(409, { code: 'BUZZ_PUSH_STALE' });
  expect(service.pushStatus('A')).toEqual(before);
});

test('a revision belongs to one session and installation lifetime and is required even for opt-out', async () => {
  const revision = await observe();
  await call('post', '/intent').send({ operation: 'subscriptions' }).expect(409);
  await preparation('subscriptions', 'B', endpoint, revision).expect(409);
  await preparation('subscriptions', 'A', endpoint, revision).set('Fixture-Session', 'other-device').expect(409);
  start();
  await preparation('subscriptions', 'A', endpoint, revision).expect(409);
  const fresh = await observe();
  service.notifyRestoreMutation();
  await preparation('subscriptions', 'A', endpoint, fresh).expect(409);
});

test('account-wide removal fences prior enrollment of its own endpoint only, before and after preparation', async () => {
  await enroll('B');
  const before = await observe('C');
  const old = await prepare('subscribe', 'A', endpoint, true);
  const other = endpoint + '-other';
  const independent = await prepare('subscribe', 'D', other);
  const removal = await prepare('subscriptions', 'B');
  expect((await write('subscribe', old, 'A', { ...payload(), reuse: true })).status).toBe(409);
  await preparation('subscribe', 'C', endpoint, before).expect(409);
  await preparation('subscribe', 'C', endpoint + '-third', before).expect(200);
  expect((await write('subscriptions', removal, 'B')).status).toBe(200);
  expect((await write('subscribe', independent, 'D', { ...payload(), endpoint: other })).status).toBe(200);
  expect(service.pushStatus('B').subscriptionCount).toBe(0);
});

test('a former keeper’s retained hash cannot cancel the current keeper’s prepared enrollment', async () => {
  await enroll('A');
  await enroll('B', true);
  const live = await prepare('subscribe', 'B', endpoint, true);
  const hash = hashEndpoint(endpoint);
  const revision = await observe('A');
  await call('post', '/intent').set(revisionHeader, revision)
    .send({ operation: 'subscribe', publicKey, keys, endpointHash: hash }).expect(400);
  await call('post', '/intent').set(revisionHeader, revision)
    .send({ operation: 'subscribe', publicKey, keys, endpointHash: hash, endpoint: endpoint + '-other' }).expect(400);
  const removal = await prepare('unsubscribe', 'A');
  expect((await write('unsubscribe', removal, 'A', { endpoint })).status).toBe(200);
  expect((await write('subscribe', live, 'B', { ...payload(), reuse: true })).status).toBe(200);
  expect(service.pushStatus('B').endpointHashes).toEqual([hash]);
});

test.each([true, false])('a delayed remove-all checks currently owned endpoints (shared: %s)', async shared => {
  await enroll('A');
  const old = await observe();
  const target = shared ? endpoint : endpoint + '-independent';
  const newer = await prepare('subscribe', 'B', target);
  const removal = await preparation('subscriptions', 'A', endpoint, old);
  expect(removal.status).toBe(shared ? 409 : 200);
  expect((await write('subscribe', newer, 'B', { ...payload(), endpoint: target })).status).toBe(200);
  expect(service.pushStatus('B').endpointHashes).toEqual([hashEndpoint(target)]);
});

test('bounded observation eviction never displaces an admitted ticket', async () => {
  const old = await observe('B');
  const admitted = await prepare('subscriptions');
  for (let i = 0; i < 513; i++) service.pushRevision('synthetic', `session-${i}`);
  await preparation('subscriptions', 'B', endpoint, old).expect(409);
  expect((await write('subscriptions', admitted)).status).toBe(200);
});

test('invalid browser keys cannot displace a competing enrollment or change an admitted binding', async () => {
  await enroll('B');
  const original = await prepare('subscribe', 'A', endpoint, true);
  const before = records();
  const proposal = { operation: 'subscribe', endpoint, endpointHash: hashEndpoint(endpoint), publicKey };
  for (const invalid of [null, { ...keys, auth: 'short' }, { ...keys, p256dh: 'broken' }, { ...keys, extra: true }]) {
    await call('post', '/intent', 'B').set(revisionHeader, await observe('B'))
      .send({ ...proposal, keys: invalid }).expect(400, { code: 'BUZZ_INVALID' });
  }
  const replacement = makeKeys();
  for (const other of [{ ...keys, auth: replacement.auth }, { ...keys, p256dh: replacement.p256dh }, null]) {
    expect((await write('subscribe', original, 'A', { endpoint, keys: other, reuse: true })).status).toBe(409);
  }
  expect((await write('subscribe', original, 'A', payload())).status).toBe(409);
  expect(records()).toEqual(before);
  expect((await write('subscribe', original, 'A', { ...payload(), reuse: true })).status).toBe(200);
  expect(service.pushStatus('A').endpointHashes).toEqual([hashEndpoint(endpoint)]);
});

test('reuse of a binding due for eligibility pruning leaves a valid competing ticket usable', async () => {
  const eligibleIds = new Set(['A', 'B', 'former']);
  start(fs, () => ({ verified: true, eligibleIds }));
  await enroll('former');
  const first = await prepare('subscribe', 'A');
  const view = await observe('B');
  const before = records();
  eligibleIds.delete('former');
  await preparation('subscribe', 'B', endpoint, view, true).expect(409, { code: 'BUZZ_PUSH_EXPIRED' });
  expect(records()).toEqual(before);
  expect((await write('subscribe', first, 'A', payload())).status).toBe(200);
  expect(JSON.parse(records()).subscriptions.map(row => row.userId)).toEqual(['A']);
});

test('before preparation a transfer fences the affected scope but preserves a different browser removal', async () => {
  await enroll('A');
  const other = endpoint + '-other';
  const setup = await prepare('subscribe', 'A', other);
  expect((await write('subscribe', setup, 'A', { ...payload(), endpoint: other })).status).toBe(200);
  const view = await observe('A');
  await enroll('B', true);
  await preparation('subscriptions', 'A', endpoint, view).expect(409);
  await preparation('unsubscribe', 'A', endpoint, view).expect(409);
  const result = await preparation('unsubscribe', 'A', other, view).expect(200);
  expect((await write('unsubscribe', result.body.ticket, 'A', { endpoint: other })).status).toBe(200);
  expect(service.pushStatus('B').endpointHashes).toEqual([hashEndpoint(endpoint)]);
});

for (const order of ['settle first', 'newer write first', 'restart']) {
  test.each(['new', 'reuse', 'unsubscribe', 'subscriptions'])(`${order}: a delayed %s cannot change the new binding`, async kind => {
    if (kind !== 'new') await enroll('A');
    const action = ['new', 'reuse'].includes(kind) ? 'subscribe' : kind;
    const ticket = await prepare(action, 'A', endpoint, kind === 'reuse');
    const original = action === 'subscribe' ? { ...payload(), ...(kind === 'reuse' ? { reuse: true } : {}) } : { endpoint };
    await call('get', '').set('X-Gaia-Buzz-Delivery', '0').expect(409);
    if (order === 'settle first') await settle(ticket);
    if (order === 'restart') start();
    const next = action === 'subscribe' ? 'B' : 'A';
    const status = await enroll(next, kind !== 'new');
    const before = records();
    const delayed = await write(action, ticket, 'A', original);
    expect(delayed.status).toBe(409);
    expect(delayed.body.code).toBe('BUZZ_PUSH_STALE');
    expect(records()).toEqual(before);
    const entry = JSON.parse(before).subscriptions[0];
    expect(entry.userId).toBe(next);
    expect(createBuzzPushStore({ notesDir, fs, path }).hasActiveSubscription(entry.id, next, entry.endpointHash)).toBe(true);
    expect((await call('get', '', next)).body.endpointCreatedAt).toEqual(status.endpointCreatedAt);
  });
}

async function settle(ticket) {
  const result = await call('post', '/intent', 'A', ticket).send({ operation: 'settle' }).expect(200);
  expect(result.body.settled).toBe(true);
}

test('settle cancels exactly the observed action even before another browser takes over', async () => {
  const first = await prepare('subscribe');
  await settle(first);
  expect((await write('subscribe', first, 'A', payload())).status).toBe(409);
  const latest = await prepare('subscribe');
  await call('post', '/intent', 'A', first).send({ operation: 'settle' }).expect(409);
  expect((await write('subscribe', latest, 'A', payload())).status).toBe(200);
  expect((await write('subscribe', latest, 'A', payload())).status).toBe(409);
});

test.each(['unsubscribe', 'subscriptions'])('only the original account and session can settle its pending %s', async operation => {
  await enroll('A');
  const before = records();
  const ticket = await prepare(operation);
  const settleRequest = user => call('post', '/intent', user, ticket).send({ operation: 'settle' });
  await settleRequest('B').expect(200);
  await settleRequest('A').set('Fixture-Session', 'fresh').expect(409, { code: 'BUZZ_PUSH_PENDING' });
  time += 29999;
  await call('get', '').set('X-Gaia-Buzz-Delivery', '0').expect(409, { code: 'BUZZ_PUSH_PENDING' });
  await settle(ticket);
  expect((await call('get', '').expect(200)).body.subscriptionCount).toBe(1);
  expect((await write(operation, ticket, 'A', { endpoint })).status).toBe(409);
  expect(records()).toEqual(before);
});

test('older clients, expired tickets, other sessions, accounts and operations cannot change records', async () => {
  await enroll('A');
  const before = records();
  const legacy = await request(app).get(root).expect(200);
  expect(legacy.body).toMatchObject({ writeProtocol: 1, subscriptionCount: 1, endpointHashes: [hashEndpoint(endpoint)] });
  for (const op of ['subscribe', 'unsubscribe', 'subscriptions']) {
    const r = await write(op, null, 'A', op === 'subscribe' ? payload() : { endpoint });
    expect(r.status).toBe(409);
  }
  const t = await prepare('subscriptions');
  await call('delete', '/subscriptions', 'A', t).set('Fixture-Session', 'next').expect(409);
  await call('delete', '/subscriptions', 'B', t).expect(409);
  await call('post', '/unsubscribe', 'A', t).send({ endpoint }).expect(409);
  time += 30000;
  await call('delete', '/subscriptions', 'A', t).expect(409);
  await call('post', '/intent').send({ operation: 'unknown' }).expect(400);
  expect(records()).toEqual(before);
});

test('disabled status, preparation, settlement and writes issue no observation usable after re-enable', async () => {
  let enabled = true;
  start(fs, undefined, () => enabled);
  await enroll('A');
  const saved = records();
  const ticket = await prepare('subscriptions');
  const old = await observe();
  service.withFlagMutation(false, () => { enabled = false; });
  expect(service.pushRevision('A', 'first')).toBeNull();
  const responses = [
    await call('get', ''),
    await preparation('subscriptions', 'A', endpoint, old),
    await call('post', '/intent', 'A', ticket).send({ operation: 'settle' }),
    await write('subscriptions', ticket)
  ];
  expect(responses.map(result => result.headers['x-gaia-buzz-revision'])).toEqual(Array(4).fill(undefined));
  expect(responses.map(result => result.body.code)).toEqual(Array(4).fill('BUZZ_DISABLED'));
  expect(responses.map(result => result.status)).toEqual(Array(4).fill(404));
  service.withFlagMutation(true, () => { enabled = true; });
  await preparation('subscriptions', 'A', endpoint, old).expect(409);
  expect((await write('subscriptions', ticket)).status).toBe(409);
  expect(records()).toEqual(saved);
  const fresh = await observe();
  expect(fresh).not.toBe(old);
  const result = await preparation('subscriptions', 'A', endpoint, fresh).expect(200);
  expect((await write('subscriptions', result.body.ticket)).body.subscriptionCount).toBe(0);
});

test('a signing-key failure on an enabled account still gives a fresh observation for confirmed removal', async () => {
  await enroll('A');
  fs.writeFileSync(path.join(notesDir, 'auth', 'buzz-push-vapid.json'), 'unreadable');
  const result = await call('get', '').expect(503, { code: 'BUZZ_UNAVAILABLE' });
  const revision = result.headers['x-gaia-buzz-revision'];
  expect(revision).toEqual(expect.any(String));
  const removal = await preparation('subscriptions', 'A', endpoint, revision).expect(200);
  expect((await write('subscriptions', removal.body.ticket)).body).toMatchObject({ subscriptionCount: 0, publicKey: null });
});

test('revocation stays independent of unreadable signing metadata and invalidates an older enrollment', async () => {
  await enroll('A');
  const old = await prepare('subscribe', 'B');
  fs.writeFileSync(path.join(notesDir, 'auth', 'buzz-push-vapid.json'), 'invalid');
  await call('get', '').expect(503);
  const ticket = await prepare('subscriptions');
  await call('delete', '/subscriptions', 'A', ticket).expect(200);
  expect((await write('subscribe', old, 'B', payload())).status).toBe(409);
  expect(JSON.parse(records()).subscriptions).toHaveLength(0);
});

test.each(['unsubscribe', 'subscriptions'])('an unpublished transfer preserves a prepared %s for the original account', async operation => {
  const storage = Object.create(fs);
  start(storage);
  await enroll('A');
  const before = records();
  const original = await prepare(operation, 'A');
  const transfer = await prepare('subscribe', 'B', endpoint, true);
  storage.writeSync = () => { throw new Error('synthetic temporary file failure'); };
  expect((await write('subscribe', transfer, 'B', { ...payload(), reuse: true })).status).toBe(503);
  delete storage.writeSync;
  expect(records()).toEqual(before);
  expect((await write(operation, original, 'A', { endpoint })).status).toBe(200);
  expect(JSON.parse(records()).subscriptions).toHaveLength(0);
  expect((await write('subscribe', transfer, 'B', payload())).status).toBe(409);
});

test('an unreadable transfer outcome still invalidates a competing ticket', async () => {
  const storage = Object.create(fs);
  start(storage);
  await enroll('A');
  const original = await prepare('subscriptions');
  const transfer = await prepare('subscribe', 'B', endpoint, true);
  storage.writeSync = () => {
    storage.readSync = () => { throw new Error('cannot verify result'); };
    throw new Error('synthetic failure');
  };
  expect((await write('subscribe', transfer, 'B', { ...payload(), reuse: true })).status).toBe(503);
  delete storage.readSync;
  delete storage.writeSync;
  expect((await write('subscriptions', original)).status).toBe(409);
  expect((await call('get', '')).body.subscriptionCount).toBe(1);
});

test('a save followed by a directory sync failure cannot be replayed or overtaken by an older transfer', async () => {
  const storage = Object.create(fs);
  start(storage);
  await enroll('A');
  const old = await prepare('subscribe', 'A');
  const current = await prepare('subscribe', 'B', endpoint, true);
  storage.fsyncSync = fd => {
    if (fs.fstatSync(fd).isDirectory()) throw new Error('Synthetic directory sync failure');
    fs.fsyncSync(fd);
  };
  const input = { ...payload(), reuse: true };
  expect((await write('subscribe', current, 'B', input)).status).toBe(503);
  const saved = records();
  expect(JSON.parse(saved).subscriptions[0].userId).toBe('B');
  expect((await write('subscribe', old, 'A', input)).status).toBe(409);
  expect((await write('subscribe', current, 'B', input)).status).toBe(409);
  expect(records()).toEqual(saved);
});

test.each(['revocation', 'restore', 'key replacement', 'feature disable'])('an intervening %s invalidates a delayed subscription', async mode => {
  await enroll('A');
  const original = await prepare('subscribe', 'A');
  if (mode === 'revocation') service.revokeDisabledPush('A');
  if (mode === 'restore') service.notifyRestoreMutation();
  if (mode === 'feature disable') service.withFlagMutation(false, () => {});
  if (mode === 'key replacement') fs.unlinkSync(path.join(notesDir, 'auth', 'buzz-push-vapid.json'));
  await call('get', '', 'B').expect(200);
  const before = records();
  expect((await write('subscribe', original, 'A', payload())).status).toBe(409);
  expect(records()).toEqual(before);
});

test('a newer confirmed removal cancels delayed opt-in even without an existing record', async () => {
  const withheld = await prepare('subscribe', 'A');
  const clear = await prepare('subscriptions', 'A');
  expect((await write('subscriptions', clear)).status).toBe(200);
  expect((await write('subscribe', withheld, 'A', payload())).status).toBe(409);
  expect(fs.existsSync(file())).toBe(false);
});

function fill(user, operation = 'subscriptions', target) {
  service.pushIntent(user, 'first', operation, null, target, service.pushRevision(user, 'first'));
}

test('bounded admission protects existing changes at capacity and reclaims expired tickets', async () => {
  const first = await prepare('subscriptions');
  for (let i = 0; i < 63; i++) fill(`synthetic-${i}`);
  await preparation('subscriptions', 'B').expect(503);
  expect((await write('subscriptions', first)).status).toBe(200);
  await prepare('subscriptions', 'B');
  time += 30000;
  await prepare('subscriptions', 'C');
  await call('get', '', 'B').expect(200);
});

test.each(['unsubscribe', 'subscriptions'])('64 pending enrollments leave room for %s without evicting another keeper', async operation => {
  await enroll('A');
  const other = endpoint + '-independent';
  const first = await prepare('subscribe', 'B', other);
  for (let i = 0; i < 63; i++) {
    fill(`pending-${i}`, 'subscribe', { publicKey, keys, endpoint: `${other}-${i}`, endpointHash: hashEndpoint(`${other}-${i}`) });
  }
  await preparation('subscribe', 'C', other).expect(503);
  const ticket = await prepare(operation);
  expect((await write(operation, ticket, 'A', { endpoint })).status).toBe(200);
  expect(JSON.parse(records()).subscriptions).toHaveLength(0);
  expect((await write('subscribe', first, 'B', { ...payload(), endpoint: other })).status).toBe(200);
});

test('single and account-wide removals share their own limit and still supersede the same account', async () => {
  const first = await prepare('unsubscribe');
  for (let i = 0; i < 63; i++) fill(`pending-${i}`);
  await preparation('unsubscribe', 'B').expect(503);
  const enrollment = await prepare('subscribe', 'B');
  const replacement = await prepare('subscriptions');
  expect((await write('unsubscribe', first, 'A', { endpoint })).status).toBe(409);
  expect((await write('subscriptions', replacement)).status).toBe(200);
  expect((await write('subscribe', enrollment, 'B', payload())).status).toBe(200);
});

test('switching action type at capacity keeps only the newest ticket for that account', async () => {
  const original = await prepare('subscribe');
  for (let i = 0; i < 63; i++) fill(`pending-${i}`);
  const removal = await prepare('subscriptions');
  expect((await write('subscribe', original, 'A', payload())).status).toBe(409);
  await preparation('subscriptions', 'B').expect(503);
  expect((await write('subscriptions', removal)).status).toBe(200);
  await prepare('subscriptions', 'B');
});

test.each(['before preparation', 'after preparation'])('enrollment discovering a key replacement %s saves no obsolete binding', async when => {
  const keyFile = path.join(notesDir, 'auth', 'buzz-push-vapid.json');
  const ticket = when === 'after preparation' ? await prepare('subscribe') : null;
  fs.unlinkSync(keyFile);
  const result = ticket ? await write('subscribe', ticket, 'A', payload()) : await preparation('subscribe');
  expect(result.status).toBe(409);
  expect(result.body.code).toBe('BUZZ_PUSH_STALE');
  const status = (await call('get', '').expect(200)).body;
  expect(status.publicKey).not.toBe(publicKey);
  expect(status.subscriptionCount).toBe(0);
  expect(fs.existsSync(file())).toBe(false);
});

test.each(['signing key', 'unbound reuse', 'limit'])('refusing enrollment for %s preserves a competing ticket', async reason => {
  if (reason === 'limit') {
    for (let i = 0; i < 8; i++) {
      const other = endpoint + '-' + i;
      const ticket = await prepare('subscribe', 'B', other);
      const result = await write('subscribe', ticket, 'B', { ...payload(), endpoint: other });
      if (result.status !== 200) throw new Error('Could not fill synthetic account');
    }
  }
  const first = await prepare('subscribe', 'A');
  const proposal = { operation: 'subscribe', publicKey, keys, endpoint, endpointHash: hashEndpoint(endpoint) };
  if (reason === 'signing key') proposal.publicKey = 'X'.repeat(87);
  if (reason === 'unbound reuse') proposal.reuse = true;
  const refused = await call('post', '/intent', 'B').set(revisionHeader, await observe('B')).send(proposal).expect(409);
  expect(refused.body.code).toBe({ 'signing key': 'BUZZ_PUSH_STALE', 'unbound reuse': 'BUZZ_PUSH_EXPIRED', limit: 'BUZZ_PUSH_LIMIT' }[reason]);
  expect((await write('subscribe', first, 'A', payload())).status).toBe(200);
  expect(service.pushStatus('A').endpointHashes).toEqual([hashEndpoint(endpoint)]);
});

test.each(['subscribe', 'unsubscribe', 'subscriptions', 'disable'])('independent enrollment survives another account’s %s', async operation => {
  const other = endpoint + '-second';
  if (operation !== 'subscribe') await enroll('A');
  const ticket = await prepare('subscribe', 'B', other);
  if (operation === 'disable') service.revokeDisabledPush('A');
  else {
    const change = await prepare(operation);
    const result = await write(operation, change, 'A', operation === 'subscribe' ? payload() : { endpoint });
    if (result.status !== 200) throw new Error('First change failed');
  }
  await call('get', '', 'B').set('X-Gaia-Buzz-Delivery', '0').expect(409);
  expect((await write('subscribe', ticket, 'B', { ...payload(), endpoint: other })).status).toBe(200);
  expect((await call('get', '', 'B')).body.endpointHashes).toEqual([hashEndpoint(other)]);
  expect((await call('get', '', 'A')).body.subscriptionCount).toBe(Number(operation === 'subscribe'));
});

test('a transfer invalidates a pending removal on the old account while a third account can still opt out', async () => {
  await enroll('A');
  const prior = await prepare('subscriptions');
  const third = await prepare('subscriptions', 'C');
  await enroll('B', true);
  expect((await write('subscriptions', prior)).status).toBe(409);
  expect((await write('subscriptions', third, 'C')).status).toBe(200);
  expect((await call('get', '', 'B')).body.subscriptionCount).toBe(1);
});

test('a previous tab can verify delivery during a pending change without observing or settling the ticket', async () => {
  const saved = await enroll('A');
  const ticket = await prepare('unsubscribe');
  const legacy = await call('get', '').expect(200);
  expect(legacy.headers['cache-control']).toBe('no-store');
  expect(legacy.body).toMatchObject({ accountId: 'A', writePending: true, writeProtocol: 1,
    endpointCreatedAt: saved.endpointCreatedAt, publicKey, endpointHashes: [hashEndpoint(endpoint)] });
  expect(legacy.body).not.toHaveProperty('ticket');
  expect(legacy.body).not.toHaveProperty('session');
  const modern = await call('get', '').set('X-Gaia-Buzz-Delivery', '1').expect(200);
  expect(modern.body).toEqual(legacy.body);
  await call('get', '').set('X-Gaia-Buzz-Delivery', '0').expect(409, { code: 'BUZZ_PUSH_PENDING' });
  expect((await write('unsubscribe', ticket, 'A', { endpoint })).status).toBe(200);
  expect((await call('get', '').expect(200)).body.subscriptionCount).toBe(0);
});

test.each(['subscribe', 'unsubscribe'])('preparing %s fences an older enrollment on the same browser before either write arrives', async operation => {
  await enroll('B');
  const older = await prepare('subscribe', 'A', endpoint, true);
  const newer = await prepare(operation, 'B');
  expect((await write('subscribe', older, 'A', { ...payload(), reuse: true })).status).toBe(409);
  const body = operation === 'subscribe' ? payload() : { endpoint };
  expect((await write(operation, newer, 'B', body)).status).toBe(200);
});

test.each(['unsubscribe', 'subscribe'])('transferring a different browser preserves the original keeper’s %s', async operation => {
  const other = endpoint + '-other';
  await enroll('A');
  const second = await prepare('subscribe', 'A', other);
  expect((await write('subscribe', second, 'A', { ...payload(), endpoint: other })).status).toBe(200);
  const ticket = await prepare(operation, 'A', other);
  await enroll('B', true);
  const body = operation === 'subscribe' ? { ...payload(), endpoint: other } : { endpoint: other };
  expect((await write(operation, ticket, 'A', body)).status).toBe(200);
  expect((await call('get', '', 'B')).body.endpointHashes).toEqual([hashEndpoint(endpoint)]);
});

test.each(['unsubscribe', 'subscriptions'])('provider pruning preserves a prepared %s for other browsers', async operation => {
  const { createPushIntents } = require('../lib/buzz-push-intents');
  const intents = createPushIntents();
  const store = createBuzzPushStore({ fs, path, notesDir, onBindingChange: intents.invalidate });
  const other = endpoint + '-other';
  store.subscribe('A', payload());
  store.subscribe('A', { ...payload(), endpoint: other });
  const target = operation === 'unsubscribe' ? { endpointHash: hashEndpoint(other) } : {};
  const { ticket } = intents.prepare('A', 'first', operation, target, intents.observe('A', 'first'));
  expect(store.pruneByHashes([hashEndpoint(endpoint)])).toBe(1);
  expect(store.statusForUser('A').endpointHashes).toEqual([hashEndpoint(other)]);
  expect(() => intents.consume('A', 'first', operation, ticket, { endpoint: other })).not.toThrow();
});

test.each(['subscribe', 'unsubscribe'])('a %s ticket only permits its canonical target', async operation => {
  await enroll('A');
  const ticket = await prepare(operation);
  const input = operation === 'subscribe' ? payload() : { endpoint };
  const before = records();
  for (const different of [null, 'not a URL', endpoint + '-different', endpoint + 'x'.repeat(2100)]) {
    const result = await write(operation, ticket, 'A', { ...input, endpoint: different });
    expect(result.status).toBe(409);
    expect(result.body.code).toBe('BUZZ_PUSH_STALE');
    expect(records()).toEqual(before);
  }
  expect((await write(operation, ticket, 'A', { ...input, endpoint: endpoint.replace('web.', 'WEB.') })).status).toBe(200);
});

test('invalid target or key is refused without superseding a pending action', async () => {
  const ticket = await prepare('subscriptions');
  const target = { operation: 'subscribe', endpoint, keys, endpointHash: hashEndpoint(endpoint), publicKey };
  for (const fields of [{ endpointHash: null }, { endpointHash: 'short' }, { publicKey: null }, { publicKey: 'short' }]) {
    await call('post', '/intent').send({ ...target, ...fields }).expect(400);
  }
  await call('post', '/intent').send({ operation: 'subscribe' }).expect(400);
  expect((await write('subscriptions', ticket)).status).toBe(200);
});
