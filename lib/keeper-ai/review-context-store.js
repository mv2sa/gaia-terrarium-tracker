'use strict';

const nodeCrypto = require('crypto');
const { LIMITS, ERROR_CODES } = require('./constants');

const IDLE_TIMEOUT_MS = LIMITS.IDLE_MINUTES * 60 * 1000;
const HARD_LIFETIME_MS = LIMITS.LIFETIME_MINUTES * 60 * 1000;
const MAX_CONTEXTS_PER_ACCOUNT = 5;

function estimateStringBytes(str) {
  return typeof str === 'string' ? str.length * 2 : 0;
}

function estimateContextBytes(ctx) {
  let bytes = 1024; // baseline overhead
  bytes += estimateStringBytes(ctx.projection_text);
  bytes += estimateStringBytes(ctx.prepared_question);
  if (ctx.evidence_map instanceof Map) {
    for (const [k, v] of ctx.evidence_map.entries()) {
      bytes += estimateStringBytes(k);
      bytes += estimateStringBytes(v.label);
      bytes += estimateStringBytes(JSON.stringify(v.value));
      bytes += estimateStringBytes(v.section);
    }
  }
  if (Array.isArray(ctx.history)) {
    for (const turn of ctx.history) {
      bytes += estimateStringBytes(turn.text);
    }
  }
  if (Array.isArray(ctx.completed_turns)) {
    for (const completed of ctx.completed_turns) {
      bytes += estimateStringBytes(JSON.stringify(completed));
    }
  }
  return bytes;
}

function cloneEvidenceMap(srcMap) {
  const dest = new Map();
  if (srcMap instanceof Map) {
    for (const [k, v] of srcMap.entries()) {
      dest.set(k, {
        id: v.id,
        label: v.label,
        value: structuredClone(v.value),
        section: v.section
      });
    }
  }
  return dest;
}

function createReviewContextStore({
  clock = () => Date.now(),
  crypto = nodeCrypto,
  maxContexts = LIMITS.MAX_ACTIVE_CONTEXTS,
  maxBytes = LIMITS.MAX_CONTEXT_BYTES
} = {}) {
  const contexts = new Map();

  function sweepExpired() {
    const now = clock();
    for (const [id, ctx] of contexts.entries()) {
      const isIdleExpired = now - ctx.last_active_at >= IDLE_TIMEOUT_MS;
      const isHardExpired = now >= ctx.expires_at;
      if (isIdleExpired || isHardExpired) {
        deleteContext(id);
      }
    }
  }

  function totalBytes() {
    let sum = 0;
    for (const ctx of contexts.values()) {
      sum += ctx.bytes || estimateContextBytes(ctx);
    }
    return sum;
  }

  function createContext({
    terrariumId,
    savedAt,
    snapshotId,
    accountId,
    workspaceKey = null,
    restoreEpoch = 0,
    keyRevision,
    model,
    preparedQuestion,
    manifest,
    evidenceMap,
    projectionText
  }) {
    sweepExpired();

    const now = clock();
    const reviewId = crypto.randomUUID();
    const expiresAt = now + HARD_LIFETIME_MS;

    const clonedEvidence = cloneEvidenceMap(evidenceMap);
    const clonedManifest = manifest ? JSON.parse(JSON.stringify(manifest)) : {};

    const newContext = {
      review_id: reviewId,
      snapshot_id: snapshotId,
      terrarium_id: terrariumId,
      saved_at: savedAt,
      account_id: accountId,
      workspace_key: workspaceKey,
      restore_epoch: restoreEpoch,
      key_revision: keyRevision,
      model,
      prepared_question: preparedQuestion,
      manifest: clonedManifest,
      evidence_map: clonedEvidence,
      projection_text: projectionText || '',
      history: [],
      initial_turn_completed: false,
      followups_used: 0,
      created_at: now,
      last_active_at: now,
      expires_at: expiresAt,
      in_flight: false,
      revoked: false,
      invalidated: false,
      bytes: 0
    };

    newContext.bytes = estimateContextBytes(newContext);

    // Evict oldest contexts for this account if per-account limit reached
    if (accountId) {
      const accountContexts = [];
      for (const [id, c] of contexts.entries()) {
        if (c.account_id === accountId) accountContexts.push({ id, created_at: c.created_at });
      }
      if (accountContexts.length >= MAX_CONTEXTS_PER_ACCOUNT) {
        accountContexts.sort((a, b) => a.created_at - b.created_at);
        for (let i = 0; i <= accountContexts.length - MAX_CONTEXTS_PER_ACCOUNT; i++) {
          deleteContext(accountContexts[i].id);
        }
      }
    }

    if (contexts.size >= maxContexts || totalBytes() + newContext.bytes > maxBytes) {
      const error = new Error('Server review context capacity reached. Please close existing reviews and try again.');
      error.code = ERROR_CODES.CAPACITY_EXCEEDED;
      error.status = 503;
      throw error;
    }

    const idleTimer = setTimeout(() => {
      deleteContext(reviewId);
    }, IDLE_TIMEOUT_MS);
    idleTimer.unref?.();

    const hardTimer = setTimeout(() => {
      deleteContext(reviewId);
    }, HARD_LIFETIME_MS);
    hardTimer.unref?.();

    newContext.idleTimer = idleTimer;
    newContext.hardTimer = hardTimer;

    contexts.set(reviewId, newContext);

    return {
      reviewId,
      expiresAt: new Date(expiresAt).toISOString(),
      context: newContext
    };
  }

  function getContext(reviewId, { refresh = true, callerId } = {}) {
    sweepExpired();
    const ctx = contexts.get(reviewId);
    if (!ctx) return null;

    if (ctx.revoked || ctx.invalidated) {
      contexts.delete(reviewId);
      return null;
    }

    // Do not refresh last_active_at if callerId is provided and does not match context owner
    if (callerId && callerId !== ctx.account_id) {
      return null;
    }

    if (refresh) {
      const nowMs = clock();
      ctx.last_active_at = nowMs;
      if (ctx.idleTimer) clearTimeout(ctx.idleTimer);
      const remainingHard = Math.max(1, ctx.expires_at - nowMs);
      const nextIdle = Math.min(IDLE_TIMEOUT_MS, remainingHard);
      ctx.idleTimer = setTimeout(() => {
        deleteContext(reviewId);
      }, nextIdle);
      ctx.idleTimer.unref?.();
    }
    return ctx;
  }

  function deleteContext(reviewId) {
    const ctx = contexts.get(reviewId);
    if (ctx) {
      if (ctx.idleTimer) clearTimeout(ctx.idleTimer);
      if (ctx.hardTimer) clearTimeout(ctx.hardTimer);
      ctx.idleTimer = null;
      ctx.hardTimer = null;
      ctx.revoked = true;
      ctx.invalidated = true;
      ctx.history = [];
      ctx.completed_turns = [];
      ctx.projection_text = '';
      if (ctx.evidence_map instanceof Map) {
        ctx.evidence_map.clear();
      }
      contexts.delete(reviewId);
      return true;
    }
    return false;
  }

  function revokeContext(reviewId) {
    return deleteContext(reviewId);
  }

  function revokeAll() {
    for (const ctx of contexts.values()) {
      if (ctx.idleTimer) clearTimeout(ctx.idleTimer);
      if (ctx.hardTimer) clearTimeout(ctx.hardTimer);
      ctx.idleTimer = null;
      ctx.hardTimer = null;
      ctx.revoked = true;
      ctx.invalidated = true;
      ctx.history = [];
      ctx.completed_turns = [];
      ctx.projection_text = '';
      if (ctx.evidence_map instanceof Map) {
        ctx.evidence_map.clear();
      }
    }
    contexts.clear();
  }

  function assertCanAppendHistory(ctx, newTurns = [], extraBytes = 0) {
    let delta = Number.isSafeInteger(extraBytes) && extraBytes > 0 ? extraBytes : 0;
    for (const t of newTurns) {
      delta += estimateStringBytes(t?.text);
    }
    const projectedTotalBytes = totalBytes() + delta;

    if (projectedTotalBytes > maxBytes) {
      const error = new Error('Context byte capacity exceeded for review dialogue.');
      error.code = ERROR_CODES.CAPACITY_EXCEEDED;
      error.status = 503;
      throw error;
    }

    return true;
  }

  function updateContextBytes(ctx) {
    ctx.bytes = estimateContextBytes(ctx);
  }

  return {
    createContext,
    getContext,
    deleteContext,
    revokeContext,
    revokeAll,
    sweepExpired,
    totalBytes,
    size: () => contexts.size,
    assertCanAppendHistory,
    updateContextBytes
  };
}

module.exports = {
  createReviewContextStore,
  estimateContextBytes,
  estimateStringBytes,
  IDLE_TIMEOUT_MS,
  HARD_LIFETIME_MS
};
