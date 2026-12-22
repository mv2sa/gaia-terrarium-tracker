import { afterEach, expect, it, vi } from 'vitest';
import { requestBuzzPush } from '../../public/app/features/buzz/api.js';

const accountId = 'synthetic owner';
const status = { accountId, publicKey: 'AQID', maxPerUser: 8, subscriptionCount: 0, endpointHashes: [], writeProtocol: 1 };
const reply = data => ({ ok: true, json: async () => data });
const model = fetch => ({ win: window, lifetime: new AbortController(), account: accountId, canWrite: () => true, ctx: { deps: { fetch } } });
afterEach(() => vi.useRealTimers());

it.each(['foreign', 'invalid', 'non-JSON', 'timeout', 'abort', 'older server'])('rejects %s status without exposing a subscription', async kind => {
  vi.useFakeTimers();
  const response = Promise.withResolvers();
  const fetch = vi.fn(() => response.promise);
  const ctx = model(fetch);
  const pending = requestBuzzPush(ctx);
  const signal = fetch.mock.calls[0][1].signal;
  if (kind === 'abort') ctx.lifetime.abort();
  if (kind === 'timeout') await vi.advanceTimersByTimeAsync(10000);
  expect(signal.aborted).toBe(['abort', 'timeout'].includes(kind));
  response.resolve({ ok: kind !== 'non-JSON', status: 502, json: async () => {
    if (kind === 'non-JSON') throw new SyntaxError('not JSON');
    return { ...status, accountId: kind === 'foreign' ? 'other' : accountId,
      writeProtocol: kind === 'older server' ? undefined : 1, endpointHashes: kind === 'invalid' ? ['invalid'] : [] };
  } });
  if (kind === 'foreign') await expect(pending).rejects.toMatchObject({ status: 403 });
  else if (kind === 'non-JSON') await expect(pending).rejects.toMatchObject({ status: 502, code: undefined });
  else await expect(pending).rejects.toThrow('Push status unavailable');
});

it.each(['subscribe', 'unsubscribe', 'subscriptions'])('settles the exact %s ticket before reading after a lost reply', async operation => {
  const fetch = vi.fn().mockResolvedValueOnce(reply({ accountId, ticket: 'synthetic-ticket' }))
    .mockRejectedValueOnce(new Error('Lost reply')).mockResolvedValueOnce(reply({ accountId, settled: true }))
    .mockResolvedValueOnce(reply(status));
  const ctx = model(fetch);
  const method = operation === 'subscriptions' ? 'DELETE' : 'POST';
  const target = {};
  if (operation !== 'subscriptions') target.endpointHash = 'a'.repeat(64);
  if (operation === 'subscribe') target.publicKey = status.publicKey;
  const error = await requestBuzzPush(ctx, `/${operation}`, { method, ...target }).catch(err => err);
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ operation, ...target });
  expect(error.ticket).toBe('synthetic-ticket');
  expect(await requestBuzzPush(ctx, '', { settle: error.ticket })).toEqual(status);
  expect(JSON.parse(fetch.mock.calls[2][1].body)).toEqual({ operation: 'settle' });
  expect(fetch.mock.calls.map(([url, options]) => [url, options.method])).toEqual([
    ['/api/buzz/push/intent', 'POST'], [`/api/buzz/push/${operation}?writeProtocol=1`, method], ['/api/buzz/push/intent', 'POST'], ['/api/buzz/push', 'GET']
  ]);
  expect(fetch.mock.calls.map(([, options]) => options.headers['X-Gaia-Buzz-Ticket'])).toEqual([undefined, error.ticket, error.ticket, undefined]);
  expect(fetch.mock.calls.map(([, options]) => options.headers['X-Gaia-Buzz-Account'])).toEqual(Array(4).fill(encodeURIComponent(accountId)));
});

it.each(['absent', 'recheck', 'different account'])('preparation with %s cannot authorize a write', async reason => {
  const gate = Promise.withResolvers();
  const fetch = vi.fn(() => gate.promise);
  const ctx = model(fetch);
  const work = requestBuzzPush(ctx, '/subscriptions', { method: 'DELETE' });
  if (reason === 'recheck') ctx.lifetime.abort();
  gate.resolve(reply({ accountId: reason === 'different account' ? 'other' : accountId, ticket: reason === 'absent' ? null : 'synthetic' }));
  await expect(work).rejects.toMatchObject({ code: 'BUZZ_PUSH_NOT_SENT' });
  expect(fetch).toHaveBeenCalledOnce();
});

it.each(['subscribe', 'unsubscribe', 'subscriptions'])('checks authority again before sending %s', async operation => {
  const gate = Promise.withResolvers();
  const fetch = vi.fn(() => gate.promise);
  const ctx = model(fetch);
  const method = operation === 'subscriptions' ? 'DELETE' : 'POST';
  const work = requestBuzzPush(ctx, `/${operation}`, { method });
  ctx.canWrite = vi.fn(() => false);
  gate.resolve(reply({ accountId, ticket: 'synthetic' }));
  await expect(work).rejects.toMatchObject({ code: 'BUZZ_PUSH_NOT_SENT' });
  expect(ctx.canWrite).toHaveBeenCalledWith(accountId, `/${operation}`);
  expect(fetch).toHaveBeenCalledOnce();
});

it('cannot replace or retire a ticket without current authority or combine settlement with another write', async () => {
  const fetch = vi.fn();
  const ctx = model(fetch);
  ctx.canWrite = () => false;
  await expect(requestBuzzPush(ctx, '', { settle: 'prior' })).rejects.toThrow('Push change unavailable');
  await expect(requestBuzzPush(ctx, '/subscriptions', { method: 'DELETE' })).rejects.toMatchObject({ code: 'BUZZ_PUSH_NOT_SENT' });
  ctx.canWrite = () => true;
  await expect(requestBuzzPush(ctx, '/subscriptions', { method: 'DELETE', settle: 'prior' })).rejects.toMatchObject({ code: 'BUZZ_PUSH_NOT_SENT' });
  expect(fetch).not.toHaveBeenCalled();
});

it.each([0, 2])('rejects an inconsistent status with count %i rather than clearing a warning', async subscriptionCount => {
  const fetch = vi.fn(async () => reply({ ...status, subscriptionCount, endpointHashes: ['a'.repeat(64)] }));
  await expect(requestBuzzPush(model(fetch))).rejects.toThrow('Push status unavailable');
});

it('never treats an unsuccessful settlement as proof that an outstanding change stopped', async () => {
  const fetch = vi.fn(async () => reply({ ...status, settled: false }));
  await expect(requestBuzzPush(model(fetch), '', { settle: 'expired' })).rejects.toThrow('Push status unavailable');
  expect(fetch).toHaveBeenCalledOnce();
});

it.each([{ writePending: true }, { writeProtocol: undefined }])('never accepts delivery-only evidence after settlement: %o', async fields => {
  const fetch = vi.fn().mockResolvedValueOnce(reply({ accountId, settled: true })).mockResolvedValueOnce(reply({ ...status, ...fields }));
  const failure = await requestBuzzPush(model(fetch), '', { settle: 'original' }).catch(error => error);
  expect(failure).toBeInstanceOf(Error);
  expect(failure.delivery).toBeUndefined();
  expect(fetch.mock.calls[1][1].headers['X-Gaia-Buzz-Delivery']).toBe('0');
});

it.each(['timeout', 'abort', 'account'])('does not renew an endpoint from an expired response after %s', async reason => {
  vi.useFakeTimers();
  const received = Promise.withResolvers(), detail = Promise.withResolvers();
  const fetch = vi.fn().mockResolvedValueOnce(reply({ accountId, ticket: 'original' }))
    .mockResolvedValueOnce({ ok: false, status: 409, json: () => { received.resolve(); return detail.promise; } });
  const ctx = model(fetch);
  const change = requestBuzzPush(ctx, '/subscribe', { method: 'POST' }).catch(error => error);
  await received.promise;
  if (reason === 'timeout') await vi.advanceTimersByTimeAsync(10000);
  if (reason === 'abort') ctx.lifetime.abort();
  if (reason === 'account') ctx.account = 'other';
  detail.resolve({ code: 'BUZZ_PUSH_EXPIRED' });
  expect(await change).toMatchObject({ ticket: 'original', code: undefined });
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('keeps the original choice revision when a later preflight read observes a newer binding', async () => {
  const stamped = revision => ({ ...reply(status), headers: { get: () => revision } });
  const fetch = vi.fn().mockResolvedValueOnce(stamped('original')).mockResolvedValueOnce(stamped('newer'))
    .mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({ code: 'BUZZ_PUSH_STALE' }) });
  const ctx = model(fetch);
  await requestBuzzPush(ctx);
  ctx.choices = { browser: { revision: ctx.revision } };
  await requestBuzzPush(ctx);
  await expect(requestBuzzPush(ctx, '/subscribe', { method: 'POST', body: { endpoint: 'https://web.push.apple.com/synthetic' },
    endpointHash: 'a'.repeat(64), publicKey: 'test' })).rejects.toMatchObject({ code: 'BUZZ_PUSH_NOT_SENT' });
  expect(fetch.mock.calls[2][1].headers['X-Gaia-Buzz-Revision']).toBe('original');
  expect(JSON.parse(fetch.mock.calls[2][1].body).endpoint).toBe('https://web.push.apple.com/synthetic');
  expect(fetch).toHaveBeenCalledTimes(3);
});
