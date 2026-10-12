'use strict';

// A2-09.3a passkey registration bridge store.
//
// Two short-lived, single-use, owner-bound records back the registration ceremony without ever
// standing up a Better Auth session:
//
//   * context token — minted server-side for an authenticated Local Auth Owner and handed to
//     Better Auth's passkey `resolveUser` (via requireSession:false) during option generation. It
//     maps the opaque token to the bridged Better Auth user id. Consumed atomically the first time
//     `resolveUser` validates it.
//   * ceremony record — binds a hash of the issued challenge cookie value to the same Local Auth
//     owner. Consumed atomically before verification so a stolen challenge cookie cannot complete
//     registration for another account.
//
// ONE instance is shared (by injection) between the CJS registration proxy (which mints/records)
// and the adapter's `resolveUser` (which consumes the context), so single-use is enforced in one
// place. Records are held only in memory with a TTL; nothing is persisted and raw tokens are never
// stored (only salted SHA-256 hashes) or logged.

const crypto = require('crypto');

const DEFAULT_TTL_MS = 5 * 60 * 1000; // 5 minutes
const TOKEN_BYTES = 32;

function createPasskeyBridgeStore(deps = {}) {
  const now = deps.now || (() => Date.now());
  const randomBytes = deps.randomBytes || crypto.randomBytes;
  const ttlMs = deps.ttlMs || DEFAULT_TTL_MS;
  const hashSalt = deps.hashSalt || randomBytes(16);
  // Hard cap on outstanding pre-session sign-in ceremonies so an unauthenticated caller cannot grow
  // the store without bound between the (single-use, TTL) option and verify calls.
  const maxSigninCeremonies = deps.maxSigninCeremonies || 1000;

  const contexts = new Map();
  const ceremonies = new Map();
  const signinCeremonies = new Map();

  function hash(value) {
    return crypto.createHash('sha256').update(hashSalt).update(String(value)).digest('hex');
  }

  function prune(store, currentMs) {
    for (const [key, record] of store) {
      if (record.expiresAt <= currentMs) store.delete(key);
    }
  }

  // Mint an opaque context token bound to the owner and the bridged Better Auth user id.
  function mintContext({ ownerId, baUserId, ownerName } = {}) {
    if (!ownerId || !baUserId) throw new Error('ownerId and baUserId are required to mint a context.');
    const currentMs = now();
    prune(contexts, currentMs);
    const token = randomBytes(TOKEN_BYTES).toString('base64url');
    contexts.set(hash(token), {
      ownerId: String(ownerId),
      baUserId: String(baUserId),
      ownerName: ownerName == null ? String(baUserId) : String(ownerName),
      expiresAt: currentMs + ttlMs
    });
    return token;
  }

  // Atomically validate + consume a context token. Returns the bound identity or null.
  function consumeContext(token) {
    if (typeof token !== 'string' || !token) return null;
    const key = hash(token);
    const record = contexts.get(key);
    if (!record) return null;
    contexts.delete(key);
    if (record.expiresAt <= now()) return null;
    return { ownerId: record.ownerId, baUserId: record.baUserId, ownerName: record.ownerName };
  }

  // Record the pending ceremony server-side and return an opaque handle. The Better Auth challenge
  // cookie is HttpOnly (browser JS cannot read it), so it is NEVER sent to the browser: the proxy
  // retains it here keyed by the handle and reconstructs the cookie header at verification time.
  function recordCeremony({ ownerId, challengeCookieName, challengeCookieValue } = {}) {
    if (!ownerId || !challengeCookieName || !challengeCookieValue) {
      throw new Error('ownerId, challengeCookieName and challengeCookieValue are required to record a ceremony.');
    }
    const currentMs = now();
    prune(ceremonies, currentMs);
    const handle = randomBytes(TOKEN_BYTES).toString('base64url');
    ceremonies.set(hash(handle), {
      ownerId: String(ownerId),
      challengeCookieName: String(challengeCookieName),
      challengeCookieValue: String(challengeCookieValue),
      expiresAt: currentMs + ttlMs
    });
    return handle;
  }

  // Atomically validate + consume a ceremony handle. Requires the same owner that recorded it.
  // Returns the retained challenge cookie name/value, or null.
  function consumeCeremony({ ownerId, handle } = {}) {
    if (!ownerId || typeof handle !== 'string' || !handle) return null;
    const key = hash(handle);
    const record = ceremonies.get(key);
    if (!record) return null;
    ceremonies.delete(key);
    if (record.expiresAt <= now() || record.ownerId !== String(ownerId)) return null;
    return { challengeCookieName: record.challengeCookieName, challengeCookieValue: record.challengeCookieValue };
  }

  // Atomically RESERVE a sign-in ceremony slot BEFORE the caller performs any await (so concurrent
  // pre-session requests cannot all pass a capacity check and then each create a Better Auth
  // verification row). The reservation counts toward the cap immediately; it is later upgraded to a
  // consumable ceremony via finalizeSigninCeremony once the challenge cookie is known. A reservation
  // that is never finalized (generation failed, cookie missing) simply expires by TTL — deliberately
  // NOT released early, so repeated failures throttle against the same cap instead of creating
  // unbounded Better Auth rows. Returns an opaque handle, or null when at capacity.
  function reserveSigninCeremony({ origin } = {}) {
    if (!origin) throw new Error('origin is required to reserve a sign-in ceremony.');
    const currentMs = now();
    prune(signinCeremonies, currentMs);
    if (signinCeremonies.size >= maxSigninCeremonies) return null;
    const handle = randomBytes(TOKEN_BYTES).toString('base64url');
    signinCeremonies.set(hash(handle), {
      origin: String(origin),
      challengeCookieName: null,
      challengeCookieValue: null,
      finalized: false,
      // A PENDING reservation never expires (Infinity) so a slow options-generation cannot be pruned
      // out from under the cap (which would let more than `maxSigninCeremonies` generate calls run at
      // once). finalizeSigninCeremony (success) or failSigninCeremony (settled failure) assigns a
      // fresh finite TTL, at which point prune can reclaim the slot.
      expiresAt: Infinity
    });
    return handle;
  }

  // Upgrade a live reservation into a consumable ceremony by attaching the retained challenge cookie
  // and assigning a fresh TTL. Returns false if the handle is unknown or the inputs are missing.
  function finalizeSigninCeremony({ handle, challengeCookieName, challengeCookieValue } = {}) {
    if (typeof handle !== 'string' || !handle || !challengeCookieName || !challengeCookieValue) return false;
    const key = hash(handle);
    const record = signinCeremonies.get(key);
    if (!record) return false;
    record.challengeCookieName = String(challengeCookieName);
    record.challengeCookieValue = String(challengeCookieValue);
    record.finalized = true;
    record.expiresAt = now() + ttlMs;
    return true;
  }

  // Transition a settled-but-failed reservation (generation threw / no cookie) into a non-consumable
  // cooldown with a fresh TTL. It keeps counting toward the cap for one TTL — throttling repeated
  // failures — after which prune reclaims it. Returns false for an unknown handle.
  function failSigninCeremony({ handle } = {}) {
    if (typeof handle !== 'string' || !handle) return false;
    const key = hash(handle);
    const record = signinCeremonies.get(key);
    if (!record) return false;
    record.finalized = false;
    record.expiresAt = now() + ttlMs;
    return true;
  }

  // Atomically validate + consume a FINALIZED sign-in ceremony handle. Requires the same exact origin
  // that reserved it. A reserved-but-unfinalized (pending or cooled-down), expired, or origin-
  // mismatched handle yields null.
  function consumeSigninCeremony({ handle, origin } = {}) {
    if (typeof handle !== 'string' || !handle || !origin) return null;
    const key = hash(handle);
    const record = signinCeremonies.get(key);
    if (!record) return null;
    signinCeremonies.delete(key);
    if (!record.finalized || record.expiresAt <= now() || record.origin !== String(origin)) return null;
    return { challengeCookieName: record.challengeCookieName, challengeCookieValue: record.challengeCookieValue };
  }

  return {
    mintContext,
    consumeContext,
    recordCeremony,
    consumeCeremony,
    reserveSigninCeremony,
    finalizeSigninCeremony,
    failSigninCeremony,
    consumeSigninCeremony
  };
}

module.exports = { createPasskeyBridgeStore, DEFAULT_TTL_MS };
