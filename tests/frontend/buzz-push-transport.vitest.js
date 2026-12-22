import { afterEach, describe, expect, it, vi } from 'vitest';
import { requestBuzzPush } from '../../public/app/features/buzz/api.js';

const accountId = 'synthetic owner';
const VALID_PUBLIC_KEY = 'AQID';
afterEach(() => vi.useRealTimers());

describe('push transport', () => {
  it.each(['subscribe', 'unsubscribe', 'subscriptions'])('keeps %s on the existing wire after browser checks', async operation => {
    const method = operation === 'subscriptions' ? 'DELETE' : 'POST';
    const body = method === 'DELETE' ? undefined : { endpoint: 'https://web.push.apple.com/synthetic' };
    const fetch = vi.fn(async () => ({ ok: true, json: async () => ({ accountId, publicKey: VALID_PUBLIC_KEY,
      subscriptionCount: 0, maxPerUser: 8, endpointHashes: [] }) }));
    const model = { win: window, lifetime: new AbortController(), account: accountId, ctx: { deps: { fetch } } };
    await requestBuzzPush(model, `/${operation}`, { method, body, endpointHash: 'a'.repeat(64), publicKey: VALID_PUBLIC_KEY });
    expect(fetch).toHaveBeenCalledOnce();
    const [url, options] = fetch.mock.calls[0];
    expect(url).toBe(`/api/buzz/push/${operation}`);
    expect(options.method).toBe(method);
    expect(options.body).toBe(JSON.stringify(body));
    expect(options.headers).toEqual({ 'X-Gaia-Buzz-Account': encodeURIComponent(accountId), ...(body ? { 'Content-Type': 'application/json' } : {}) });
  });

  it.each(['foreign', 'invalid', 'non-JSON', 'timeout', 'abort'])('rejects %s status without exposing a subscription', async kind => {
    vi.useFakeTimers();
    const lifetime = new AbortController();
    const response = Promise.withResolvers();
    const fetch = vi.fn(() => response.promise);
    const pending = requestBuzzPush({ win: window, lifetime, account: accountId, ctx: { deps: { fetch } } });
    const signal = fetch.mock.calls[0][1].signal;
    if (kind === 'abort') lifetime.abort();
    if (kind === 'timeout') await vi.advanceTimersByTimeAsync(10000);
    expect(signal.aborted).toBe(['abort', 'timeout'].includes(kind));
    response.resolve({ ok: kind !== 'non-JSON', status: 502, json: async () => {
      if (kind === 'non-JSON') throw new SyntaxError('not JSON');
      return { accountId: kind === 'foreign' ? 'other' : accountId, publicKey: VALID_PUBLIC_KEY,
        subscriptionCount: 0, maxPerUser: 8, endpointHashes: kind === 'invalid' ? ['invalid'] : [] };
    } });
    if (kind === 'foreign') await expect(pending).rejects.toMatchObject({ status: 403 });
    else if (kind === 'non-JSON') await expect(pending).rejects.toMatchObject({ status: 502, code: undefined });
    else await expect(pending).rejects.toThrow('Push status unavailable');
  });
});
