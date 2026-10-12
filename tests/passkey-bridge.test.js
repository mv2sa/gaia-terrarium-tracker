'use strict';

const { createPasskeyBridgeStore, DEFAULT_TTL_MS } = require('../lib/auth-v2/passkey-bridge');

describe('passkey-bridge store', () => {
  function fixedDeps(overrides = {}) {
    let t = 1_000_000;
    let counter = 0;
    return {
      now: () => t,
      advance: ms => { t += ms; },
      // Deterministic, unique "random" bytes so tokens are distinct and reproducible.
      randomBytes: (n) => { counter += 1; return Buffer.alloc(n, counter % 256); },
      hashSalt: Buffer.from('test-salt'),
      ...overrides
    };
  }

  describe('context tokens', () => {
    test('mints an opaque token and consumes it exactly once, returning the bound identity', () => {
      const deps = fixedDeps();
      const store = createPasskeyBridgeStore(deps);
      const token = store.mintContext({ ownerId: 'owner-1', baUserId: 'ba-1', ownerName: 'admin@example.com' });
      expect(typeof token).toBe('string');
      expect(token.length).toBeGreaterThan(0);

      expect(store.consumeContext(token)).toEqual({ ownerId: 'owner-1', baUserId: 'ba-1', ownerName: 'admin@example.com' });
      // Single-use: a second consume fails.
      expect(store.consumeContext(token)).toBeNull();
    });

    test('defaults ownerName to the bridged user id when not provided', () => {
      const store = createPasskeyBridgeStore(fixedDeps());
      const token = store.mintContext({ ownerId: 'owner-1', baUserId: 'ba-1' });
      expect(store.consumeContext(token)).toEqual({ ownerId: 'owner-1', baUserId: 'ba-1', ownerName: 'ba-1' });
    });

    test('rejects missing ownerId or baUserId when minting', () => {
      const store = createPasskeyBridgeStore(fixedDeps());
      expect(() => store.mintContext({ baUserId: 'ba-1' })).toThrow(/ownerId and baUserId are required/);
      expect(() => store.mintContext({ ownerId: 'owner-1' })).toThrow(/ownerId and baUserId are required/);
      expect(() => store.mintContext()).toThrow(/ownerId and baUserId are required/);
    });

    test('returns null for a non-string, empty, or unknown token', () => {
      const store = createPasskeyBridgeStore(fixedDeps());
      expect(store.consumeContext(undefined)).toBeNull();
      expect(store.consumeContext('')).toBeNull();
      expect(store.consumeContext(42)).toBeNull();
      expect(store.consumeContext('never-minted')).toBeNull();
    });

    test('an expired context token is consumed (removed) but returns null', () => {
      const deps = fixedDeps();
      const store = createPasskeyBridgeStore({ now: deps.now, randomBytes: deps.randomBytes, hashSalt: deps.hashSalt, ttlMs: 1000 });
      const token = store.mintContext({ ownerId: 'owner-1', baUserId: 'ba-1' });
      deps.advance(1001);
      expect(store.consumeContext(token)).toBeNull();
    });

    test('minting prunes previously expired context records', () => {
      const deps = fixedDeps();
      const store = createPasskeyBridgeStore({ now: deps.now, randomBytes: deps.randomBytes, hashSalt: deps.hashSalt, ttlMs: 1000 });
      const stale = store.mintContext({ ownerId: 'owner-1', baUserId: 'ba-1' });
      deps.advance(1001);
      store.mintContext({ ownerId: 'owner-2', baUserId: 'ba-2' }); // triggers prune of `stale`
      // The stale record is gone even before its own consume.
      expect(store.consumeContext(stale)).toBeNull();
    });

    test('prune keeps still-live context records intact across a subsequent mint', () => {
      const deps = fixedDeps();
      const store = createPasskeyBridgeStore({ now: deps.now, randomBytes: deps.randomBytes, hashSalt: deps.hashSalt, ttlMs: 10000 });
      const live = store.mintContext({ ownerId: 'owner-1', baUserId: 'ba-1' });
      store.mintContext({ ownerId: 'owner-2', baUserId: 'ba-2' }); // prune runs over the still-live `live`
      // `live` survived the prune (non-expired branch).
      expect(store.consumeContext(live)).toEqual({ ownerId: 'owner-1', baUserId: 'ba-1', ownerName: 'ba-1' });
    });
  });

  describe('ceremony records', () => {
    test('records a ceremony and consumes the handle exactly once for the same owner, returning the retained cookie', () => {
      const store = createPasskeyBridgeStore(fixedDeps());
      const handle = store.recordCeremony({ ownerId: 'owner-1', challengeCookieName: '__Secure-x', challengeCookieValue: 'v1' });
      expect(typeof handle).toBe('string');
      expect(store.consumeCeremony({ ownerId: 'owner-1', handle })).toEqual({ challengeCookieName: '__Secure-x', challengeCookieValue: 'v1' });
      // Single-use.
      expect(store.consumeCeremony({ ownerId: 'owner-1', handle })).toBeNull();
    });

    test('rejects consumption by a different owner (stolen handle)', () => {
      const store = createPasskeyBridgeStore(fixedDeps());
      const handle = store.recordCeremony({ ownerId: 'owner-1', challengeCookieName: 'n', challengeCookieValue: 'v' });
      expect(store.consumeCeremony({ ownerId: 'attacker', handle })).toBeNull();
      // Consumed (single-use), so even the real owner can no longer use it.
      expect(store.consumeCeremony({ ownerId: 'owner-1', handle })).toBeNull();
    });

    test('rejects missing owner/handle or unknown handle', () => {
      const store = createPasskeyBridgeStore(fixedDeps());
      expect(store.consumeCeremony({ handle: 'x' })).toBeNull();
      expect(store.consumeCeremony({ ownerId: 'owner-1' })).toBeNull();
      expect(store.consumeCeremony({ ownerId: 'owner-1', handle: 42 })).toBeNull();
      expect(store.consumeCeremony()).toBeNull();
      expect(store.consumeCeremony({ ownerId: 'owner-1', handle: 'unknown' })).toBeNull();
    });

    test('requires ownerId, cookie name and value when recording', () => {
      const store = createPasskeyBridgeStore(fixedDeps());
      expect(() => store.recordCeremony({ challengeCookieName: 'n', challengeCookieValue: 'v' })).toThrow(/required to record a ceremony/);
      expect(() => store.recordCeremony({ ownerId: 'o', challengeCookieValue: 'v' })).toThrow(/required to record a ceremony/);
      expect(() => store.recordCeremony({ ownerId: 'o', challengeCookieName: 'n' })).toThrow(/required to record a ceremony/);
      expect(() => store.recordCeremony()).toThrow(/required to record a ceremony/);
    });

    test('an expired ceremony returns null and is pruned on the next record', () => {
      const deps = fixedDeps();
      const store = createPasskeyBridgeStore({ now: deps.now, randomBytes: deps.randomBytes, hashSalt: deps.hashSalt, ttlMs: 1000 });
      const handle = store.recordCeremony({ ownerId: 'owner-1', challengeCookieName: 'n', challengeCookieValue: 'v' });
      deps.advance(1001);
      expect(store.consumeCeremony({ ownerId: 'owner-1', handle })).toBeNull();
      // Prune path via a fresh record, and a still-live record survives the prune.
      const live = store.recordCeremony({ ownerId: 'owner-2', challengeCookieName: 'n2', challengeCookieValue: 'v2' });
      store.recordCeremony({ ownerId: 'owner-3', challengeCookieName: 'n3', challengeCookieValue: 'v3' });
      expect(store.consumeCeremony({ ownerId: 'owner-2', handle: live })).toEqual({ challengeCookieName: 'n2', challengeCookieValue: 'v2' });
    });
  });

  describe('signin ceremony reservations', () => {
    function reserveAndFinalize(store, { origin = 'http://localhost:3000', name = '__Secure-x', value = 'v1' } = {}) {
      const handle = store.reserveSigninCeremony({ origin });
      store.finalizeSigninCeremony({ handle, challengeCookieName: name, challengeCookieValue: value });
      return handle;
    }

    test('reserve -> finalize -> consume returns the retained cookie exactly once for the same origin', () => {
      const store = createPasskeyBridgeStore(fixedDeps());
      const handle = reserveAndFinalize(store, { name: '__Secure-x', value: 'v1' });
      expect(typeof handle).toBe('string');
      expect(store.consumeSigninCeremony({ handle, origin: 'http://localhost:3000' })).toEqual({ challengeCookieName: '__Secure-x', challengeCookieValue: 'v1' });
      // Single-use.
      expect(store.consumeSigninCeremony({ handle, origin: 'http://localhost:3000' })).toBeNull();
    });

    test('a reserved-but-not-finalized handle is NOT consumable', () => {
      const store = createPasskeyBridgeStore(fixedDeps());
      const handle = store.reserveSigninCeremony({ origin: 'http://localhost:3000' });
      expect(store.consumeSigninCeremony({ handle, origin: 'http://localhost:3000' })).toBeNull();
    });

    test('reserveSigninCeremony requires an origin', () => {
      const store = createPasskeyBridgeStore(fixedDeps());
      expect(() => store.reserveSigninCeremony({})).toThrow(/origin is required to reserve a sign-in ceremony/);
      expect(() => store.reserveSigninCeremony()).toThrow(/origin is required to reserve a sign-in ceremony/);
    });

    test('finalizeSigninCeremony returns false for unknown handle or missing inputs', () => {
      const store = createPasskeyBridgeStore(fixedDeps());
      expect(store.finalizeSigninCeremony({ handle: 'unknown', challengeCookieName: 'n', challengeCookieValue: 'v' })).toBe(false);
      expect(store.finalizeSigninCeremony({ challengeCookieName: 'n', challengeCookieValue: 'v' })).toBe(false);
      expect(store.finalizeSigninCeremony({ handle: 42, challengeCookieName: 'n', challengeCookieValue: 'v' })).toBe(false);
      expect(store.finalizeSigninCeremony()).toBe(false);
      const handle = store.reserveSigninCeremony({ origin: 'http://localhost:3000' });
      expect(store.finalizeSigninCeremony({ handle, challengeCookieValue: 'v' })).toBe(false);
      expect(store.finalizeSigninCeremony({ handle, challengeCookieName: 'n' })).toBe(false);
    });

    test('failSigninCeremony makes a reservation non-consumable and rejects bad handles', () => {
      const store = createPasskeyBridgeStore(fixedDeps());
      const handle = store.reserveSigninCeremony({ origin: 'http://localhost:3000' });
      expect(store.failSigninCeremony({ handle })).toBe(true);
      // Cooled-down reservation is not consumable (this consume also deletes it).
      expect(store.consumeSigninCeremony({ handle, origin: 'http://localhost:3000' })).toBeNull();
      // Unknown handle / bad input -> false.
      expect(store.failSigninCeremony({ handle: 'unknown' })).toBe(false);
      expect(store.failSigninCeremony()).toBe(false);
    });

    test('a cooled-down (failed) reservation still counts toward the cap until its fresh TTL elapses', () => {
      const deps = fixedDeps();
      const store = createPasskeyBridgeStore({ now: deps.now, randomBytes: deps.randomBytes, hashSalt: deps.hashSalt, ttlMs: 1000, maxSigninCeremonies: 1 });
      const handle = store.reserveSigninCeremony({ origin: 'http://localhost:3000' });
      store.failSigninCeremony({ handle });
      // Not consumed — the cooldown still occupies the only slot.
      expect(store.reserveSigninCeremony({ origin: 'http://localhost:3000' })).toBeNull();
      deps.advance(1001);
      // After the cooldown TTL, prune frees the slot on the next reserve.
      expect(typeof store.reserveSigninCeremony({ origin: 'http://localhost:3000' })).toBe('string');
    });

    test('rejects consumption by a different origin (origin mismatch)', () => {
      const store = createPasskeyBridgeStore(fixedDeps());
      const handle = reserveAndFinalize(store);
      expect(store.consumeSigninCeremony({ handle, origin: 'http://attacker.com' })).toBeNull();
      // Consumed (single-use), so even the real origin can no longer use it.
      expect(store.consumeSigninCeremony({ handle, origin: 'http://localhost:3000' })).toBeNull();
    });

    test('rejects missing handle/origin or unknown handle', () => {
      const store = createPasskeyBridgeStore(fixedDeps());
      expect(store.consumeSigninCeremony({ handle: 'x' })).toBeNull();
      expect(store.consumeSigninCeremony({ origin: 'http://localhost:3000' })).toBeNull();
      expect(store.consumeSigninCeremony({ handle: 42, origin: 'http://localhost:3000' })).toBeNull();
      expect(store.consumeSigninCeremony()).toBeNull();
      expect(store.consumeSigninCeremony({ handle: 'unknown', origin: 'http://localhost:3000' })).toBeNull();
    });

    test('a finalized ceremony expires by TTL and is pruned on the next reserve', () => {
      const deps = fixedDeps();
      const store = createPasskeyBridgeStore({ now: deps.now, randomBytes: deps.randomBytes, hashSalt: deps.hashSalt, ttlMs: 1000 });
      const handle = reserveAndFinalize(store, { name: 'n', value: 'v' });
      deps.advance(1001);
      expect(store.consumeSigninCeremony({ handle, origin: 'http://localhost:3000' })).toBeNull();
      // Prune path via a fresh reserve, and a still-live record survives the prune.
      const live = reserveAndFinalize(store, { name: 'n2', value: 'v2' });
      reserveAndFinalize(store, { name: 'n3', value: 'v3' });
      expect(store.consumeSigninCeremony({ handle: live, origin: 'http://localhost:3000' })).toEqual({ challengeCookieName: 'n2', challengeCookieValue: 'v2' });
    });

    test('reserveSigninCeremony returns null at capacity (atomic cap, no throw)', () => {
      const deps = fixedDeps();
      const store = createPasskeyBridgeStore({ now: deps.now, randomBytes: deps.randomBytes, hashSalt: deps.hashSalt, maxSigninCeremonies: 2 });
      expect(typeof store.reserveSigninCeremony({ origin: 'http://localhost:3000' })).toBe('string');
      expect(typeof store.reserveSigninCeremony({ origin: 'http://localhost:3000' })).toBe('string');
      // Third reservation is refused (null) — the cap is enforced synchronously, before any await.
      expect(store.reserveSigninCeremony({ origin: 'http://localhost:3000' })).toBeNull();
    });

    test('deferred generation: a PENDING reservation never expires, so capacity stays exhausted past TTL', () => {
      const deps = fixedDeps();
      const store = createPasskeyBridgeStore({ now: deps.now, randomBytes: deps.randomBytes, hashSalt: deps.hashSalt, ttlMs: 1000, maxSigninCeremonies: 1 });
      // Reserve but do NOT finalize/fail — simulates an in-flight, slow options-generation.
      expect(typeof store.reserveSigninCeremony({ origin: 'http://localhost:3000' })).toBe('string');
      // Advancing well beyond the TTL must NOT free the slot while generation is still pending,
      // otherwise concurrent slow requests could exceed the cap.
      deps.advance(10 * 1000);
      expect(store.reserveSigninCeremony({ origin: 'http://localhost:3000' })).toBeNull();
    });
  });

  test('uses the default TTL and a random salt when not injected', () => {
    const store = createPasskeyBridgeStore();
    const token = store.mintContext({ ownerId: 'o', baUserId: 'b' });
    expect(store.consumeContext(token)).toEqual({ ownerId: 'o', baUserId: 'b', ownerName: 'b' });
    expect(DEFAULT_TTL_MS).toBe(5 * 60 * 1000);
  });
});
