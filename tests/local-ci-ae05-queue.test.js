'use strict';

const { createQueue } = require('../scripts/local-ci/ae05/queue');
const pin = Object.fromEntries(['head', 'candidateTree', 'comparisonBase', 'sourceDigest', 'policyDigest',
  'dependencyDigest', 'toolchainDigest', 'environmentDigest', 'fingerprint'].map(k => [k, 'a'.repeat(40)]));
const id = n => n.toString(16).padStart(32, '0');
const request = n => ({ id: id(n), cwd: `/checkout/${n}`, scratchParent: `/scratch/${n}`,
  candidate: pin, expiresAt: 100, runtimeMs: 3600000 });
const done = n => ({ outcome: 'passed', cleanup: 'confirmed', nativeRunId: id(n) });

test('FIFO claims two slots and waits for positive settlement', () => {
  const q = createQueue({ capacity: 2, now: () => 1 });
  [1, 2, 3].forEach(n => q.enqueue(request(n)));
  expect(q.claim(id(2))).toBeNull();
  expect(q.claim(id(1)).slot).toBe(1);
  expect(q.claim(id(2)).slot).toBe(2);
  expect(q.claim(id(3))).toBeNull();
  expect(q.cancel(id(1))).toBe(false);
  expect(q.finish(id(1), done(10))).toBe(true);
  expect(q.claim(id(3)).slot).toBe(1);
  expect(JSON.stringify(q.status(id(3)))).not.toContain('/checkout');
});

test('same resources block the head; expiry, cancellation, replay and disarm are safe', () => {
  let time = 1;
  const q = createQueue({ capacity: 2, now: () => time });
  q.enqueue(request(1));
  q.enqueue({ ...request(2), cwd: request(1).cwd });
  q.enqueue(request(3));
  q.claim(id(1));
  expect(q.claim(id(2))).toBeNull();
  expect(q.claim(id(3))).toBeNull();
  expect(q.cancel(id(2))).toBe(true);
  expect(q.claim(id(3))).not.toBeNull();
  expect(() => q.enqueue(request(2))).toThrow();
  q.disarm();
  expect(q.claim(id(3))).toBeNull();
  time = 101;
  expect(() => q.enqueue(request(4))).toThrow();
});

test('unknown and reused native outcomes latch all slots', () => {
  const q = createQueue({ capacity: 2, now: () => 1 });
  [1, 2, 3].forEach(n => q.enqueue(request(n)));
  q.claim(id(1)); q.claim(id(2));
  expect(q.finish(id(1), done(10))).toBe(true);
  expect(q.finish(id(2), done(10))).toBe(false);
  expect(q.status(id(2))).toMatchObject({ armed: false, request: { state: 'unknown', slot: 2 } });
  expect(q.claim(id(3))).toBeNull();
});

test('validation rejects malformed requests and expires queued head', () => {
  let time = 1;
  const q = createQueue({ now: () => time });
  expect(() => q.enqueue({ ...request(1), extra: true })).toThrow();
  expect(() => q.enqueue({ ...request(1), runtimeMs: 86400001 })).toThrow();
  q.enqueue(request(1));
  q.enqueue({ ...request(2), expiresAt: 200 });
  time = 100;
  expect(q.claim(id(2))).toBeNull();
  expect(q.status(id(1)).request.state).toBe('queued');
  expect(q.expire()).toEqual([id(1)]);
  expect(q.claim(id(2)).slot).toBe(1);
  expect(q.status(id(1)).request.state).toBe('expired');
  expect(q.finish(id(2), { outcome: 'not-started', cleanup: 'confirmed', nativeRunId: null })).toBe(true);
});

test('staggered expiry is explicit, FIFO ordered and terminal once', () => {
  let time = 1;
  const q = createQueue({ now: () => time });
  q.enqueue({ ...request(1), expiresAt: 30 });
  q.enqueue({ ...request(2), expiresAt: 10 });
  q.enqueue({ ...request(3), expiresAt: 20 });
  q.enqueue({ ...request(4), expiresAt: 10 });
  time = 10;
  expect(q.claim(id(1)).slot).toBe(1);
  expect(q.expire()).toEqual([id(2), id(4)]);
  expect(q.cancel(id(2))).toBe(false);
  expect(q.cancel(id(3))).toBe(true);
  expect(q.expire(30)).toEqual([]);
  expect(q.expire(30)).toEqual([]);
  expect(q.status(id(1)).request.state).toBe('claimed');
  expect(() => q.expire(NaN)).toThrow();
});
