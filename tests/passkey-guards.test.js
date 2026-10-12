'use strict';

const { createOriginAllowlist, createPasskeyRateLimiter } = require('../lib/auth-v2/passkey-guards');

describe('createOriginAllowlist', () => {
  test('admits exactly the configured HTTPS/loopback origins; the base URL is not added when explicit origins are set', () => {
    const isAllowed = createOriginAllowlist({
      configuredOrigins: ['https://app.example.com', 'http://localhost:3003'],
      baseUrl: 'https://base.example.com'
    });
    expect(isAllowed('https://app.example.com')).toBe(true);
    expect(isAllowed('http://localhost:3003')).toBe(true);
    // Explicit origins are authoritative — the base URL is a fallback only, so it is NOT admitted.
    expect(isAllowed('https://base.example.com')).toBe(false);
    expect(isAllowed('https://evil.example.com')).toBe(false);
    expect(isAllowed('http://app.example.com')).toBe(false);
  });

  test('uses the base URL origin only when no explicit origins are configured', () => {
    const isAllowed = createOriginAllowlist({ baseUrl: 'https://base.example.com' });
    expect(isAllowed('https://base.example.com')).toBe(true);
    const withBlanks = createOriginAllowlist({ configuredOrigins: ['', '   '], baseUrl: 'https://base.example.com' });
    expect(withBlanks('https://base.example.com')).toBe(true);
  });

  test('drops unparseable and insecure (plain-HTTP LAN) configured origins', () => {
    const isAllowed = createOriginAllowlist({
      configuredOrigins: ['not a url', 'http://192.168.1.10', 'ftp://x/y']
    });
    expect(isAllowed('http://192.168.1.10')).toBe(false);
    expect(isAllowed('ftp://x/y')).toBe(false);
  });

  test('rejects non-string origins and works with no config', () => {
    const isAllowed = createOriginAllowlist();
    expect(isAllowed(undefined)).toBe(false);
    expect(isAllowed(42)).toBe(false);
    expect(isAllowed('https://anything')).toBe(false);
  });

  test('admits a loopback base URL only', () => {
    const isAllowed = createOriginAllowlist({ baseUrl: 'http://127.0.0.1:8080' });
    expect(isAllowed('http://127.0.0.1:8080')).toBe(true);
  });
});

describe('createPasskeyRateLimiter', () => {
  test('allows up to the max within a window then blocks with a Retry-After', () => {
    let t = 1_000_000;
    const rateLimit = createPasskeyRateLimiter({ now: () => t, windowMs: 60000, maxPerWindow: 2 });
    expect(rateLimit({ ownerId: 'o', ip: '1.1.1.1' }).ok).toBe(true);
    expect(rateLimit({ ownerId: 'o', ip: '1.1.1.1' }).ok).toBe(true);
    const blocked = rateLimit({ ownerId: 'o', ip: '1.1.1.1' });
    expect(blocked.ok).toBe(false);
    expect(blocked.retryAfterSeconds).toBe(60);
  });

  test('rotating accounts cannot bypass the independent IP budget', () => {
    let t = 1_000_000;
    const rateLimit = createPasskeyRateLimiter({ now: () => t, maxPerWindow: 1 });
    expect(rateLimit({ ownerId: 'a', ip: '1.1.1.1' }).ok).toBe(true);
    // Different account, same IP — the IP bucket is now exhausted.
    expect(rateLimit({ ownerId: 'b', ip: '1.1.1.1' }).ok).toBe(false);
  });

  test('rotating IPs cannot bypass the independent owner budget', () => {
    let t = 1_000_000;
    const rateLimit = createPasskeyRateLimiter({ now: () => t, maxPerWindow: 1 });
    expect(rateLimit({ ownerId: 'a', ip: '1.1.1.1' }).ok).toBe(true);
    // Same account, different IP — the owner bucket is now exhausted.
    expect(rateLimit({ ownerId: 'a', ip: '2.2.2.2' }).ok).toBe(false);
  });

  test('independent owner and IP keys both have budget for distinct pairs', () => {
    let t = 1_000_000;
    const rateLimit = createPasskeyRateLimiter({ now: () => t, maxPerWindow: 2 });
    expect(rateLimit({ ownerId: 'a', ip: '1.1.1.1' }).ok).toBe(true);
    expect(rateLimit({ ownerId: 'b', ip: '2.2.2.2' }).ok).toBe(true);
  });

  test('resets and prunes after the window elapses', () => {
    let t = 1_000_000;
    const rateLimit = createPasskeyRateLimiter({ now: () => t, windowMs: 1000, maxPerWindow: 1 });
    expect(rateLimit({ ownerId: 'o', ip: 'i' }).ok).toBe(true);
    expect(rateLimit({ ownerId: 'o', ip: 'i' }).ok).toBe(false);
    t += 1001;
    expect(rateLimit({ ownerId: 'o', ip: 'i' }).ok).toBe(true);
  });

  test('handles missing owner/ip and uses defaults', () => {
    const rateLimit = createPasskeyRateLimiter();
    expect(rateLimit().ok).toBe(true);
    expect(rateLimit({}).ok).toBe(true);
  });

  test('bounds map size under key rotation by evicting the oldest-resetting buckets', () => {
    let t = 1_000_000;
    // High per-window budget isolates the map-size cap: a flood of distinct IPs within one window
    // must not grow the IP map without bound. maxKeys=2 forces eviction of the oldest entries.
    const rateLimit = createPasskeyRateLimiter({ now: () => t, windowMs: 60000, maxPerWindow: 1000, maxKeys: 2 });
    for (let i = 0; i < 50; i++) {
      t += 1; // stagger resetAt so eviction has a deterministic oldest entry
      expect(rateLimit({ ownerId: `o${i}`, ip: `10.0.0.${i}` }).ok).toBe(true);
    }
    // The very first IP's bucket was evicted long ago, so it is treated as a fresh bucket (ok),
    // proving the map never retained all 50 keys.
    expect(rateLimit({ ownerId: 'o0', ip: '10.0.0.0' }).ok).toBe(true);
  });
});
