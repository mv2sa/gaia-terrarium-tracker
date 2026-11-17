'use strict';

const nodeFs = require('fs');
const nodePath = require('path');
const nodeCrypto = require('crypto');
const { createStateStore } = require('./state-store');
const { createProviderState } = require('./provider-state');
const { createOpenAiClient } = require('./openai-client');
const { createAuthScopeRuntime } = require('./state-auth-runtime');

const fail = (code, status = 400) => Object.assign(new Error(code), { code, status });
const IDS = ['google', 'openai'];

// One public service, separate private contexts, one installation admission/allowance.
function createProviderService(options, createInner) {
  const { notesDir, fs = nodeFs, path = nodePath, crypto = nodeCrypto, clock = Date.now, resolveDay } = options;
  if (typeof notesDir !== 'string' || !notesDir.trim()) throw new Error('Valid notesDir string is required for keeper-ai service');
  const root = createProviderState({ notesDir, fs, path, crypto, clock, resolveDay });
  const auth = createAuthScopeRuntime({ ...options, clock });
  const admission = { active: false, lastCall: new Map() };
  const stores = {
    google: createStateStore({ notesDir, fs, path, crypto, clock: () => new Date(clock()), ...(resolveDay ? { resolveDay } : {}) }),
    openai: root.view('openai')
  };
  const services = {
    google: createInner({ ...options, provider: 'google', providerStore: stores.google, admission }),
    openai: createInner({ ...options, provider: 'openai', providerStore: stores.openai, admission,
      // Context IDs must not cross providers, even if an injected test context store is present.
      reviewContextStore: null, providerClient: options.openaiClient || createOpenAiClient({ fetch: options.fetch || globalThis.fetch }) })
  };
  function selector(params) {
    const value = params?.body?.provider ?? params?.req?.body?.provider ?? params?.req?.query?.provider ?? 'google';
    if (!IDS.includes(value)) throw fail('INVALID_SETTINGS');
    return value;
  }
  function clean(params) {
    const body = params?.body ?? params?.req?.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) return params;
    const { provider: _provider, ...rest } = body;
    return { ...params, body: rest };
  }
  const active = () => root.read().active_provider;
  function authorizedActive(params) {
    services.google.getStatus(params);
    return active();
  }
  function careActive(params) {
    const id = authorizedActive(params);
    if (!root.marker()) throw fail('STATE_MIGRATION_PENDING', 503);
    return id;
  }
  function decorate(dto, owner) {
    const provider = active();
    const committed = root.marker();
    const capability = value => committed ? value : { ...value, capabilities: { ...value.capabilities,
      care: { ...value.capabilities?.care, ready: false, validation_state: 'not_tested' } } };
    return { ...capability(dto), provider, ...(owner ? { providers: Object.fromEntries(IDS.map(id =>
      [id, { ...capability(stores[id].toSanitizedDTO(root.view(id).readState())), provider: id }])) } : {}) };
  }
  function revokeAllReviews() { for (const service of Object.values(services)) service.revokeAllReviews(); }
  function settings(params) {
    // Authenticate before reading either provider's private state.
    const id = selector(params);
    services[id].getSettings(clean(params));
    return decorate(services[active()].getSettings(clean(params)), true);
  }
  function mutation(method, params) {
    const id = selector(params);
    auth.assertOwnerAuthority(params?.req);
    if (params?.body?.provider !== undefined || params?.req?.body?.provider !== undefined || id === 'openai') root.ensure();
    const result = services[id][method](clean(params));
    if (result && typeof result.then === 'function') return result.then(value =>
      method === 'runTest' ? value : decorate(services[active()].getSettings(clean(params)), true));
    return decorate(services[active()].getSettings(clean(params)), true);
  }
  return {
    SYSTEM_INSTRUCTION: services.google.SYSTEM_INSTRUCTION,
    getStatus(params = {}) {
      if (params.demo === true || params.req?.tPaths?.demo === true) return { ...services.google.getStatus(params), provider: 'google' };
      // Authorization precedes active-provider state inspection.
      services.google.getStatus(params);
      return decorate(services[active()].getStatus(params), false);
    },
    getSettings: settings,
    setKey: params => mutation('setKey', params),
    deleteKey: params => mutation('deleteKey', params),
    updateSettings(params) {
      const id = selector(params);
      auth.assertOwnerAuthority(params?.req);
      const data = params?.body ?? params?.req?.body ?? {};
      if (Object.keys(data).some(key => !['provider', 'model', 'daily_limit', 'enabled'].includes(key))) throw fail('INVALID_BODY');
      // A provider-only update is the explicit selection action. Model/key operations
      // carrying a provider selector do not implicitly select it.
      if (Object.hasOwn(data, 'provider') && Object.keys(data).length === 1) {
        root.select(id);
        revokeAllReviews();
        return decorate(services[id].getSettings(clean(params)), true);
      }
      return mutation('updateSettings', params);
    },
    getCachedModels(params) { return services[selector(params)].getCachedModels(clean(params)); },
    listModels(params) {
      const id = selector(params);
      services[id].getSettings(clean(params));
      if (id === 'openai' || params?.body?.provider !== undefined) root.ensure();
      return services[id].listModels(clean(params));
    },
    runTest: async params => mutation('runTest', params),
    testCare: async params => {
      auth.assertOwnerAuthority(params?.req);
      if (!root.marker()) throw fail('STATE_MIGRATION_PENDING', 503);
      return services[selector(params)].testCare(clean(params));
    },
    prepareReview: async params => services[authorizedActive(params)].prepareReview(params),
    turnReview: async params => services[authorizedActive(params)].turnReview(params),
    getEvidence: params => services[authorizedActive(params)].getEvidence(params),
    deleteReview: params => services[authorizedActive(params)].deleteReview(params),
    draftCare: async params => services[careActive(params)].draftCare(params),
    compareCare: async params => services[careActive(params)].compareCare(params),
    revokeAllReviews
  };
}

module.exports = { createProviderService };
