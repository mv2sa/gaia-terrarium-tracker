'use strict';

const crypto = require('crypto');
const { transitionFor } = require('./owner-authority-schema');

const TTL_MS = 5 * 60 * 1000;
const MAX_GRANTS = 1000;

function createReauthGrantStore(deps = {}) {
  const now = deps.now || (() => Date.now());
  const randomBytes = deps.randomBytes || crypto.randomBytes;
  const max = deps.maxGrants ?? MAX_GRANTS;
  const grants = new Map();
  const hash = value => crypto.createHash('sha256').update(String(value)).digest('hex');
  function prune() { const t = now(); for (const [key, value] of grants) if (value.expiresAt <= t) grants.delete(key); }
  function issue(binding) {
    if (!binding || !binding.actorUserId || !binding.sessionId || !binding.targetId || !transitionFor(binding.action, binding.finalRole) || !Number.isInteger(binding.authorityRevision)) return null;
    prune();
    if (grants.size >= max) return null;
    const token = randomBytes(32).toString('base64url');
    const expiresAt = now() + TTL_MS;
    grants.set(hash(token), { ...binding, expiresAt });
    return { grant: token, expires_at: new Date(expiresAt).toISOString() };
  }
  function consume(token, binding) {
    prune();
    if (typeof token !== 'string' || !token) return false;
    const key = hash(token); const record = grants.get(key);
    if (!record) return false;
    grants.delete(key);
    return record.expiresAt > now() && ['actorUserId', 'sessionId', 'targetId', 'action', 'finalRole', 'authorityRevision'].every(k => record[k] === binding?.[k]);
  }
  return { issue, consume, size: () => (prune(), grants.size) };
}

module.exports = { createReauthGrantStore, TTL_MS };
