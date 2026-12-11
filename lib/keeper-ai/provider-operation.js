'use strict';

const { LIMITS } = require('./constants');
const fail = (code, status = 409) => Object.assign(new Error(code), { code, status });

const getTime = value => (typeof value === 'number' ? value : new Date(value).getTime());

function createProviderOperations({ store, auth, contexts, fence, clock, admission = { active: false, lastCall: new Map() } }) {
  const lastCall = admission.lastCall;
  const epoch = () => fence?.epoch?.() ?? 0;
  function getCooldownRemainingSeconds(userId) {
    if (!userId) return 0;
    const previous = lastCall.get(userId);
    if (previous === undefined) return 0;
    const now = getTime(clock());
    const elapsed = now - previous;
    if (elapsed < 0) return Math.ceil(LIMITS.COOLDOWN_MS / 1000);
    if (elapsed >= LIMITS.COOLDOWN_MS) return 0;
    return Math.max(0, Math.ceil((LIMITS.COOLDOWN_MS - elapsed) / 1000));
  }
  function authority(req, owner) { return owner ? auth.assertOwnerAuthority(req) : auth.assertKeeperAuthority(req); }
  function assertActor(req, initial, owner) {
    const current = authority(req, owner);
    if (current.userId !== initial.userId || current.role !== initial.role) throw fail('STATE_MUTATION_CONFLICT');
    return current;
  }
  function contextLive(req, context, initial) {
    assertActor(req, initial, false);
    const scope = auth.assertScopeMatch(req, context.terrarium_id);
    const fresh = store.readState();
    if (scope.workspaceKey !== context.workspace_key || context.account_id !== initial.userId ||
        contexts.getContext(context.review_id, { refresh: false }) !== context || context.revoked || context.invalidated ||
        context.restore_epoch !== epoch() || context.key_revision !== fresh.key_revision || context.model !== fresh.model ||
        context.config_epoch !== fresh.config_epoch || !fresh.enabled || !store.isEffectivelyValidated(fresh)) throw fail('CONTEXT_INVALIDATED');
    return fresh;
  }
  async function run(req, { owner = false, initial, snapshot, context, signal }, work) {
    assertActor(req, initial, owner);
    if (admission.active) throw fail('PROVIDER_BUSY', 429);
    const previous = lastCall.get(initial.userId);
    if (previous !== undefined) {
      const now = getTime(clock());
      const elapsed = now - previous;
      if (elapsed < 0 || elapsed < LIMITS.COOLDOWN_MS) {
        const error = fail('COOLDOWN_ACTIVE', 429);
        const remainingMs = elapsed < 0 ? LIMITS.COOLDOWN_MS : (LIMITS.COOLDOWN_MS - elapsed);
        error.retryAfter = Math.min(Math.ceil(LIMITS.COOLDOWN_MS / 1000), Math.max(1, Math.ceil(remainingMs / 1000)));
        throw error;
      }
    }
    admission.active = true;
    let settlement = null;
    let started = false;
    const operation = { phase: 'count', generationSent: false, usageRecorded: false, requestDay: null };
    function live() {
      if (signal?.aborted) throw fail('REQUEST_ABORTED');
      assertActor(req, initial, owner);
      if (context) return contextLive(req, context, initial);
      const fresh = store.readState();
      if (!fresh.key || fresh.key_revision !== snapshot.key_revision ||
          (snapshot.model !== undefined && fresh.model !== snapshot.model) || fresh.config_epoch !== snapshot.config_epoch ||
          epoch() !== snapshot.restore_epoch) throw fail('STATE_MUTATION_CONFLICT');
      return fresh;
    }
    operation.beforeRequest = () => {
      live();
      const reserved = store.incrementUsageBeforeRequest();
      operation.requestDay = reserved.usage.day;
      if (!started) { lastCall.set(initial.userId, getTime(clock())); started = true; }
      if (operation.phase === 'generation') operation.generationSent = true;
    };
    operation.live = live;
    operation.record = metadata => {
      if (!operation.generationSent || operation.usageRecorded) return;
      operation.usageRecorded = true;
      if (metadata) {
        const tool_input_tokens = metadata.toolUsePromptTokenCount !== undefined && metadata.toolUsePromptTokenCount !== null
          ? metadata.toolUsePromptTokenCount
          : 0;
        store.recordUsageTokens({
          prompt_tokens: metadata.promptTokenCount,
          tool_input_tokens,
          output_tokens: metadata.candidatesTokenCount,
          thinking_tokens: metadata.thoughtsTokenCount ?? metadata.thinkingTokenCount ?? 0,
          unknown: metadata.toolUsePromptTokenCount === null,
          request_day: operation.requestDay
        });
      } else {
        store.recordUsageTokens({ unknown: true, request_day: operation.requestDay });
      }
    };
    try {
      operation.live();
      return await work(operation);
    } catch (error) {
      if (error.providerSettlement && typeof error.providerSettlement.then === 'function') settlement = error.providerSettlement;
      operation.record(error.usageMetadata);
      throw error;
    } finally {
      if (settlement) settlement.then(() => { admission.active = false; }, () => { admission.active = false; });
      else admission.active = false;
    }
  }
  async function runScheduled({ verifyAuthority, actorKey = 'scheduled:weekly-enrichment', snapshot, signal, onBeforeDispatch = null }, work) {
    verifyAuthority();
    if (admission.active) throw fail('PROVIDER_BUSY', 429);
    const previous = lastCall.get(actorKey);
    if (previous !== undefined) {
      const elapsed = getTime(clock()) - previous;
      if (elapsed < 0 || elapsed < LIMITS.COOLDOWN_MS) {
        const error = fail('COOLDOWN_ACTIVE', 429);
        error.retryAfter = Math.min(Math.ceil(LIMITS.COOLDOWN_MS / 1000),
          Math.max(1, Math.ceil((elapsed < 0 ? LIMITS.COOLDOWN_MS : LIMITS.COOLDOWN_MS - elapsed) / 1000)));
        throw error;
      }
    }
    admission.active = true;
    let settlement = null, started = false;
    const operation = { phase: 'count', generationSent: false, usageRecorded: false, requestDay: null };
    operation.live = () => {
      if (signal?.aborted) throw fail('REQUEST_ABORTED');
      verifyAuthority();
      const fresh = store.readState();
      if (!fresh.key || fresh.key_revision !== snapshot.key_revision ||
          (snapshot.model !== undefined && fresh.model !== snapshot.model) || fresh.config_epoch !== snapshot.config_epoch ||
          epoch() !== snapshot.restore_epoch) throw fail('STATE_MUTATION_CONFLICT');
      return fresh;
    };
    operation.beforeRequest = () => {
      operation.live();
      if (typeof onBeforeDispatch === 'function') onBeforeDispatch({ phase: operation.phase });
      try {
        const reserved = store.incrementUsageBeforeRequest();
        operation.requestDay = reserved.usage.day;
      } catch (error) {
        if (typeof onBeforeDispatch === 'function') onBeforeDispatch({ phase: operation.phase, reverted: true, error });
        throw error;
      }
      if (!started) { lastCall.set(actorKey, getTime(clock())); started = true; }
      if (operation.phase === 'generation') operation.generationSent = true;
      if (typeof onBeforeDispatch === 'function') onBeforeDispatch({ phase: operation.phase, dispatched: true });
    };
    operation.record = metadata => {
      if (!operation.generationSent || operation.usageRecorded) return;
      operation.usageRecorded = true;
      if (!metadata) return store.recordUsageTokens({ unknown: true, request_day: operation.requestDay });
      store.recordUsageTokens({
        prompt_tokens: metadata.promptTokenCount,
        tool_input_tokens: metadata.toolUsePromptTokenCount ?? 0,
        output_tokens: metadata.candidatesTokenCount,
        thinking_tokens: metadata.thoughtsTokenCount ?? metadata.thinkingTokenCount ?? 0,
        unknown: metadata.toolUsePromptTokenCount === null,
        request_day: operation.requestDay
      });
    };
    try {
      operation.live();
      return await work(operation);
    } catch (error) {
      if (error.providerSettlement && typeof error.providerSettlement.then === 'function') settlement = error.providerSettlement;
      operation.record(error.usageMetadata);
      throw error;
    } finally {
      if (settlement) settlement.then(() => { admission.active = false; }, () => { admission.active = false; });
      else admission.active = false;
    }
  }
  return { run, runScheduled, assertActor, contextLive, epoch, getCooldownRemainingSeconds };
}

module.exports = { createProviderOperations };
