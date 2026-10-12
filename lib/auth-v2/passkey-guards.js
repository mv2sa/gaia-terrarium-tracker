'use strict';

// A2-09.3a proxy-owned guards for the passkey registration routes. Direct `auth.api.*` dispatch
// bypasses Better Auth's own origin and rate-limit middleware, so the proxy enforces both itself.

const { isLoopbackHostname } = require('./passkey-capability');

// Builds an exact-match origin allow-list from trusted configuration only (never a request Host).
// Explicit AUTH_ALLOWED_ORIGINS are authoritative; the base URL origin is used ONLY as a fallback
// when no explicit origins are configured. Each admitted origin must be HTTPS or loopback-HTTP.
function createOriginAllowlist({ configuredOrigins = [], baseUrl } = {}) {
  const allowed = new Set();
  const explicit = configuredOrigins.filter(value => typeof value === 'string' && value.trim());
  const candidates = explicit.length > 0 ? explicit : (baseUrl ? [baseUrl] : []);
  for (const candidate of candidates) {
    let parsed;
    try {
      parsed = new URL(candidate);
    } catch {
      continue;
    }
    const secure = parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname));
    if (secure) allowed.add(parsed.origin);
  }
  return function isAllowedOrigin(origin) {
    return typeof origin === 'string' && allowed.has(origin);
  };
}

// Independent fixed-window rate limiting: BOTH an owner bucket and an IP bucket must have budget.
// Rotating IPs cannot bypass the owner limit and rotating accounts cannot bypass the IP limit.
// Stale buckets are pruned so the maps cannot grow without bound, and a hard per-map cap bounds
// memory even under a burst of many distinct keys within a single window (denied requests must not
// be able to allocate unbounded buckets).
function createPasskeyRateLimiter({ now = () => Date.now(), windowMs = 60000, maxPerWindow = 10, maxKeys = 10000 } = {}) {
  const ownerBuckets = new Map();
  const ipBuckets = new Map();

  function prune(map, currentMs) {
    for (const [key, bucket] of map) {
      if (bucket.resetAt <= currentMs) map.delete(key);
    }
  }

  // Bound map size: after pruning expired entries, if still at the cap, evict the oldest-resetting
  // entries to make room. This caps memory without letting a key-rotation flood grow the map.
  function enforceCap(map) {
    if (map.size < maxKeys) return;
    const ordered = [...map.entries()].sort((a, b) => a[1].resetAt - b[1].resetAt);
    const removeCount = map.size - maxKeys + 1;
    for (let i = 0; i < removeCount; i++) map.delete(ordered[i][0]);
  }

  function hit(map, key, currentMs) {
    let bucket = map.get(key);
    if (!bucket || bucket.resetAt <= currentMs) {
      enforceCap(map);
      bucket = { count: 0, resetAt: currentMs + windowMs };
      map.set(key, bucket);
    }
    bucket.count += 1;
    return bucket;
  }

  return function rateLimit({ ownerId, ip } = {}) {
    const currentMs = now();
    prune(ownerBuckets, currentMs);
    prune(ipBuckets, currentMs);
    const ownerBucket = hit(ownerBuckets, `owner:${ownerId || 'anon'}`, currentMs);
    const ipBucket = hit(ipBuckets, `ip:${ip || 'noip'}`, currentMs);
    const exhausted = [ownerBucket, ipBucket].filter(bucket => bucket.count > maxPerWindow);
    if (exhausted.length > 0) {
      const resetAt = Math.max(...exhausted.map(bucket => bucket.resetAt));
      return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((resetAt - currentMs) / 1000)) };
    }
    return { ok: true };
  };
}

module.exports = { createOriginAllowlist, createPasskeyRateLimiter };
