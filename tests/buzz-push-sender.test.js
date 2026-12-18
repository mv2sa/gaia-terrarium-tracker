'use strict';

const crypto = require('node:crypto');
const { generateVapidKeypair, validateVapidRecord, verifyVapidJwt } = require('../lib/buzz-push-vapid');
const { createBuzzPushSender, PUSH_TTL_SECONDS } = require('../lib/buzz-push-sender');

const NOW = Date.UTC(2026, 11, 15, 14, 0, 0);
const PUBLIC_DNS = async () => [{ address: '142.250.185.78', family: 4 }];

function makeSubscription(id, endpoint = `https://fcm.googleapis.com/fcm/send/secret-token-${id}`) {
  return {
    id,
    userId: 'keeper-1',
    endpoint,
    keys: {
      p256dh: `secret-p256dh-${id}`,
      auth: `secret-auth-${id}`
    }
  };
}

describe('buzz-push-sender (payloadless RFC 8030 + RFC 8292 transport)', () => {
  test.each([true, false])('pins the approved address set through TLS connection (all=%s)', async all => {
    const addresses = await PUBLIC_DNS();
    const resolveHost = jest.fn().mockResolvedValueOnce(addresses).mockResolvedValue([]);
    const destroy = jest.fn();
    const request = jest.spyOn(require('node:https'), 'request').mockImplementation((url, options, respond) => ({
      once: jest.fn(), end: () => respond({ statusCode: 201, destroy })
    }));
    try {
      const sender = createBuzzPushSender({ resolveHost, now: () => NOW });
      const sub = makeSubscription('pinned');
      expect((await sender.sendOne(sub, validateVapidRecord(generateVapidKeypair(NOW)))).ok).toBe(true);
      const [url, options] = request.mock.calls[0];
      expect(url).toBe(sub.endpoint);
      expect(options.agent).toBe(false);
      const done = jest.fn();
      options.lookup(new URL(url).hostname, { all }, done);
      expect(done.mock.calls[0]).toEqual(all ? [null, addresses] : [null, addresses[0].address, 4]);
      expect(resolveHost).toHaveBeenCalledTimes(1);
      expect(destroy).toHaveBeenCalledTimes(1);
    } finally { request.mockRestore(); }
  });
  test('sends strictly payloadless RFC 8030 + VAPID ES256 tickle push with zero private data', async () => {
    const rawVapid = generateVapidKeypair(NOW);
    const vapid = validateVapidRecord(rawVapid);
    const cancel = jest.fn(async () => {});
    const fetchImpl = jest.fn(async () => ({ status: 201, body: { cancel } }));
    const sender = createBuzzPushSender({
      fetchImpl,
      resolveHost: PUBLIC_DNS,
      now: () => NOW,
      logger: { warn: jest.fn(), info: jest.fn() }
    });

    const sub = makeSubscription('sub-1');
    const result = await sender.sendBatch([sub], vapid);
    expect(result).toEqual({ sent: 1, failed: 0, skipped: 0, goneIds: [], categories: [] });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(sub.endpoint);
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('error');
    expect(init.body).toBeUndefined();
    expect(init.headers['Content-Length']).toBe('0');
    expect(init.headers.TTL).toBe(String(PUSH_TTL_SECONDS));
    expect(init.headers.Urgency).toBe('high');
    expect(Object.keys(init.headers).map(name => name.toLowerCase())).not.toContain('topic');
    expect(init.headers['Content-Encoding']).toBeUndefined();
    expect(init.headers['Content-Type']).toBeUndefined();

    const authHeader = init.headers.Authorization;
    const match = /^vapid t=([^,]+), k=(.+)$/.exec(authHeader);
    expect(match).not.toBeNull();
    expect(match[2]).toBe(vapid.publicKey);
    const verified = verifyVapidJwt(match[1], match[2], { audience: 'https://fcm.googleapis.com', nowMs: NOW });
    expect(verified.valid).toBe(true);
  });

  test.each([
    ['loopback IPv4', async () => [{ address: '127.0.0.1', family: 4 }]],
    ['RFC1918 10/8', async () => [{ address: '10.0.0.4', family: 4 }]],
    ['Tailscale CGNAT', async () => [{ address: '100.64.12.3', family: 4 }]],
    ['link-local metadata', async () => [{ address: '169.254.169.254', family: 4 }]],
    ['mixed public + private', async () => [{ address: '142.250.185.78', family: 4 }, { address: '192.168.1.1', family: 4 }]],
    ['IPv6 loopback', async () => [{ address: '::1', family: 6 }]],
    ['IPv6 link-local', async () => [{ address: 'fe80::1', family: 6 }]],
    ['IPv4-mapped loopback', async () => [{ address: '::ffff:127.0.0.1', family: 6 }]],
    ['empty resolution', async () => []],
    ['DNS failure', async () => { throw new Error('ENOTFOUND'); }]
  ])('blocks DNS SSRF target (%s) before fetch is called', async (_label, resolveHost) => {
    const vapid = validateVapidRecord(generateVapidKeypair(NOW));
    const fetchImpl = jest.fn();
    const logger = { warn: jest.fn(), info: jest.fn() };
    const sender = createBuzzPushSender({ fetchImpl, resolveHost, now: () => NOW, logger });

    const res = await sender.sendBatch([makeSubscription('ssrf')], vapid);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(res).toEqual({ sent: 0, failed: 1, skipped: 0, goneIds: [], categories: ['endpoint_rejected'] });
  });

  test('classifies 404/410 as gone, handles 429/4xx/5xx/network/timeout, and logs sanitized deduplicated warnings without secrets', async () => {
    const rawVapid = generateVapidKeypair(NOW);
    const vapid = validateVapidRecord(rawVapid);
    const sentinelEndpoint = 'https://fcm.googleapis.com/fcm/send/SUPER-SECRET-ENDPOINT-TOKEN';
    const sentinelAuth = 'SUPER-SECRET-AUTH-VALUE';
    const sentinelP256dh = 'SUPER-SECRET-P256DH-VALUE';
    const subGone404 = makeSubscription('g404', 'https://fcm.googleapis.com/fcm/send/gone-404');
    const subGone410 = makeSubscription('g410', 'https://fcm.googleapis.com/fcm/send/gone-410');
    const subFail = {
      id: 'fail-1',
      userId: 'owner-secret-id',
      endpoint: sentinelEndpoint,
      keys: { p256dh: sentinelP256dh, auth: sentinelAuth }
    };

    const responses = new Map([
      [subGone404.endpoint, async () => ({ status: 404 })],
      [subGone410.endpoint, async () => ({ status: 410 })],
      [subFail.endpoint, async () => { throw new Error(`raw leak ${sentinelEndpoint} ${sentinelAuth} ${rawVapid.privateJwk.d}`); }]
    ]);
    const logger = { warn: jest.fn(), info: jest.fn() };
    const sender = createBuzzPushSender({
      fetchImpl: jest.fn(url => responses.get(url)()),
      resolveHost: PUBLIC_DNS,
      now: () => NOW,
      logger
    });

    const first = await sender.sendBatch([subGone404, subGone410, subFail], vapid);
    expect(first.goneIds.sort()).toEqual(['g404', 'g410']);
    expect(first.failed).toBe(1);
    expect(first.categories).toEqual(['network']);
    expect(logger.warn).toHaveBeenCalledTimes(1);

    // Repeat same failure category -> deduplicated (still 1 warning!).
    await sender.sendBatch([subFail], vapid);
    expect(logger.warn).toHaveBeenCalledTimes(1);

    // Different failure categories (429, 403, 503) log once per transition.
    responses.set(subFail.endpoint, async () => ({ status: 429 }));
    expect((await sender.sendBatch([subFail], vapid)).categories).toEqual(['http_429']);
    responses.set(subFail.endpoint, async () => ({ status: 403 }));
    expect((await sender.sendBatch([subFail], vapid)).categories).toEqual(['http_4xx']);
    responses.set(subFail.endpoint, async () => ({ status: 503 }));
    expect((await sender.sendBatch([subFail], vapid)).categories).toEqual(['http_5xx']);
    expect(logger.warn).toHaveBeenCalledTimes(4);

    // Recovery logs info and resets deduplication.
    responses.set(subFail.endpoint, async () => ({ status: 201 }));
    expect((await sender.sendBatch([subFail], vapid)).sent).toBe(1);
    expect(logger.info).toHaveBeenCalledTimes(1);

    // Zero secret material in ANY logged line.
    const allLogs = [...logger.warn.mock.calls, ...logger.info.mock.calls].flat().join('\n');
    for (const secret of [sentinelEndpoint, sentinelAuth, sentinelP256dh, rawVapid.privateJwk.d, 'owner-secret-id', 'fcm.googleapis.com']) {
      expect(allLogs).not.toContain(secret);
    }
  });

  test('enforces bounded timeout, bounded concurrency, and immediate abort/canSend suppression', async () => {
    const vapid = validateVapidRecord(generateVapidKeypair(NOW));

    // Bounded concurrency test: 10 subscriptions with concurrency=2.
    let active = 0;
    let maxActive = 0;
    const concurrentSender = createBuzzPushSender({
      concurrency: 2,
      resolveHost: PUBLIC_DNS,
      now: () => NOW,
      logger: { warn: jest.fn(), info: jest.fn() },
      fetchImpl: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise(resolve => setImmediate(resolve));
        active -= 1;
        return { status: 201 };
      }
    });
    const ten = Array.from({ length: 10 }, (_, idx) => makeSubscription(`s-${idx}`));
    const batch = await concurrentSender.sendBatch(ten, vapid);
    expect(batch.sent).toBe(10);
    expect(maxActive).toBeLessThanOrEqual(2);

    // Timeout test with fake timer callback.
    let triggerTimeout;
    const timeoutSender = createBuzzPushSender({
      timeoutMs: 50,
      resolveHost: PUBLIC_DNS,
      now: () => NOW,
      setTimeoutFn: fn => { triggerTimeout = fn; return 1; },
      clearTimeoutFn: jest.fn(),
      logger: { warn: jest.fn(), info: jest.fn() },
      fetchImpl: (_url, { signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        triggerTimeout();
      })
    });
    const timedOut = await timeoutSender.sendBatch([makeSubscription('t-1')], vapid);
    expect(timedOut).toEqual({ sent: 0, failed: 1, skipped: 0, goneIds: [], categories: ['timeout'] });

    // Parent abort signal and canSend suppress delivery immediately.
    const parent = new AbortController();
    parent.abort();
    const aborted = await concurrentSender.sendBatch([makeSubscription('a-1')], vapid, { signal: parent.signal });
    expect(aborted).toEqual({ sent: 0, failed: 0, skipped: 1, goneIds: [], categories: [] });

    const skippedByPolicy = await concurrentSender.sendBatch([makeSubscription('p-1')], vapid, { canSend: () => false });
    expect(skippedByPolicy).toEqual({ sent: 0, failed: 0, skipped: 1, goneIds: [], categories: [] });

    // Empty batch & invalid endpoint & missing fetchImpl edge cases.
    expect(await concurrentSender.sendBatch([], vapid)).toEqual({ sent: 0, failed: 0, skipped: 0, goneIds: [], categories: [] });
    const badSub = makeSubscription('bad', 'http://127.0.0.1/no');
    expect((await concurrentSender.sendOne(badSub, vapid)).category).toBe('endpoint_rejected');

    const noFetch = createBuzzPushSender({ fetchImpl: null, resolveHost: PUBLIC_DNS, now: () => NOW });
    expect((await noFetch.sendOne(makeSubscription('nf'), vapid)).category).toBe('network');

    // Mid-flight parent abort classifies as aborted/skipped rather than network failure.
    const midAbort = new AbortController();
    const midSender = createBuzzPushSender({
      resolveHost: PUBLIC_DNS,
      now: () => NOW,
      logger: { warn: jest.fn(), info: jest.fn() },
      fetchImpl: (_url, { signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true });
        midAbort.abort();
      })
    });
    const midResult = await midSender.sendBatch([makeSubscription('m-1')], vapid, { signal: midAbort.signal });
    expect(midResult).toEqual({ sent: 0, failed: 0, skipped: 1, goneIds: [], categories: [] });
    midSender.resetLogState();

    // Post-DNS canSend cancellation skips fetch cleanly.
    let checks = 0;
    const postDnsFetch = jest.fn();
    const postDnsSender = createBuzzPushSender({
      fetchImpl: postDnsFetch,
      resolveHost: PUBLIC_DNS,
      now: () => NOW,
      concurrency: 0,
      timeoutMs: 0
    });
    const postDnsRes = await postDnsSender.sendOne(makeSubscription('pd-1'), vapid, {
      canSend: () => (++checks === 1)
    });
    expect(postDnsRes).toEqual({ ok: false, skipped: true, category: 'aborted' });
    expect(postDnsFetch).not.toHaveBeenCalled();

    // Hanging DNS shares the request timeout deadline and parent abort signal.
    let triggerDnsTimeout;
    const dnsTimeoutFetch = jest.fn();
    const dnsTimeoutSender = createBuzzPushSender({
      timeoutMs: 50,
      resolveHost: () => new Promise(() => {}),
      fetchImpl: dnsTimeoutFetch,
      now: () => NOW,
      setTimeoutFn: fn => { triggerDnsTimeout = fn; return 1; },
      clearTimeoutFn: jest.fn(),
      logger: { warn: jest.fn(), info: jest.fn() }
    });
    const pendingDns = dnsTimeoutSender.sendBatch([makeSubscription('dns-t')], vapid);
    triggerDnsTimeout();
    expect(await pendingDns).toEqual({ sent: 0, failed: 1, skipped: 0, goneIds: [], categories: ['timeout'] });
    expect(dnsTimeoutFetch).not.toHaveBeenCalled();

    const dnsParent = new AbortController();
    const dnsAbortSender = createBuzzPushSender({
      resolveHost: () => new Promise(() => {}),
      fetchImpl: dnsTimeoutFetch,
      now: () => NOW
    });
    const pendingDnsAbort = dnsAbortSender.sendOne(makeSubscription('dns-a'), vapid, { signal: dnsParent.signal });
    dnsParent.abort();
    expect(await pendingDnsAbort).toEqual({ ok: false, skipped: true, category: 'aborted' });

    // Default DNS resolver rejects non-existent host safely without calling fetch.
    const defaultDnsFetch = jest.fn();
    const defaultDnsSender = createBuzzPushSender({ fetchImpl: defaultDnsFetch, now: () => NOW });
    const lookup = jest.spyOn(require('node:dns').promises, 'lookup')
      .mockRejectedValue(Object.assign(new Error('missing'), { code: 'ENOTFOUND' }));
    try {
      const defaultDnsRes = await defaultDnsSender.sendOne(makeSubscription('def-1', 'https://nonexistent.example.org/push/1'), vapid);
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(defaultDnsRes.category).toBe('endpoint_rejected');
      expect(defaultDnsFetch).not.toHaveBeenCalled();
    } finally { lookup.mockRestore(); }
  });
});
