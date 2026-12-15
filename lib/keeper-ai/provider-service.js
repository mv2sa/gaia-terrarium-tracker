'use strict';

const nodeFs = require('fs');
const nodePath = require('path');
const nodeCrypto = require('crypto');
const { createStateStore } = require('./state-store');
const { createProviderState } = require('./provider-state');
const { createOpenAiClient } = require('./openai-client');
const { createAuthScopeRuntime } = require('./state-auth-runtime');
const { HOSTED_PROVIDER_IDS, isHostedProvider, isAzureResource, isAzureDeployment } = require('./hosted-provider-policy');
const { createHostedReportClient } = require('./hosted-report-client');
const { createKeeperWeeklyApi } = require('./weekly-api');

const fail = (code, status = 400) => Object.assign(new Error(code), { code, status });
const IDS = ['google', 'openai', ...HOSTED_PROVIDER_IDS];

// One public service, separate private contexts, one installation admission/allowance.
function createProviderService(options, createInner) {
  const { notesDir, fs = nodeFs, path = nodePath, crypto = nodeCrypto, clock = Date.now, resolveDay } = options;
  if (typeof notesDir !== 'string' || !notesDir.trim()) throw new Error('Valid notesDir string is required for keeper-ai service');
  const root = createProviderState({ notesDir, fs, path, crypto, clock, resolveDay });
  const auth = createAuthScopeRuntime({ ...options, clock });
  const admission = { active: false, lastCall: new Map() };
  const troubleshooterSnapshotCache = new Map();
  const stores = {
    google: createStateStore({ notesDir, fs, path, crypto, clock: () => new Date(clock()), ...(resolveDay ? { resolveDay } : {}) }),
    openai: root.view('openai')
  };
  const active = () => root.activeProvider();
  const services = {};
  const weeklyApi = createKeeperWeeklyApi({
    notesDir, fs, path, crypto, clock, resolveDay: resolveDay || (date => new Date(date).toISOString().slice(0, 10)),
    auth, diagnosticService: options.diagnosticService, reportRestoreFence: options.reportRestoreFence,
    localAuthEnabled: options.localAuthEnabled, isExperimentalEnabled: options.isExperimentalEnabled,
    getProviderRuntime: () => {
      const id = active();
      return id ? { activeProvider: id, store: stores[id] } : null;
    },
    executeScheduledTurn: args => services[args.provider].executeScheduledTurn(args),
    listScopes: options.listWeeklyScopes,
    pathsForScope: options.pathsForScope,
    resolveScope: options.resolveWeeklyScope,
    listWeeklyRevisions: options.listWeeklyRevisions,
    getDeterministicFailure: options.getDeterministicWeeklyFailure,
    timezone: options.timezone,
    logger: options.logger || console
  });
  services.google = createInner({ ...options, provider: 'google', providerStore: stores.google, admission, savedReviewsStore: weeklyApi.savedReviewsStore, troubleshooterSnapshotCache });
  services.openai = createInner({ ...options, provider: 'openai', providerStore: stores.openai, admission, savedReviewsStore: weeklyApi.savedReviewsStore, troubleshooterSnapshotCache,
    // Context IDs must not cross providers, even if an injected test context store is present.
    reviewContextStore: null, providerClient: options.openaiClient || createOpenAiClient({ fetch: options.fetch || globalThis.fetch }) });
  for (const id of HOSTED_PROVIDER_IDS) {
    stores[id] = root.view(id);
    services[id] = createInner({ ...options, provider: id, providerStore: stores[id], admission, savedReviewsStore: weeklyApi.savedReviewsStore, troubleshooterSnapshotCache,
      reviewContextStore: null, providerClient: createHostedReportClient({ provider: id, fetch: options.fetch || globalThis.fetch }) });
  }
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
  // A stale extension anchor revokes selection. The legacy projection is display-only until
  // the owner explicitly selects a provider again; it must never authorize dispatch.
  const display = () => active() ?? root.read().active_provider;
  function authorizedActive(params) {
    services.google.getStatus(params);
    const id = active();
    if (!id) throw fail('KEEPER_AI_DISABLED');
    return id;
  }
  function careActive(params) {
    const id = authorizedActive(params);
    if (!root.marker()) throw fail('STATE_MIGRATION_PENDING', 503);
    if (isHostedProvider(id)) throw fail('CARE_NATIVE_CAPABILITY_UNKNOWN');
    return id;
  }
  function decorate(dto, owner) {
    const selected = active();
    const provider = selected ?? root.read().active_provider;
    const committed = root.marker();
    const capability = value => committed || value.capabilities?.care?.validation_state === 'unsupported' ? value : { ...value, capabilities: { ...value.capabilities,
      care: { ...value.capabilities?.care, ready: false, validation_state: 'not_tested' } } };
    const publicDto = selected ? capability(dto) : { ...capability(dto), enabled: false,
      capabilities: { ...dto.capabilities, care: { ...dto.capabilities?.care, ready: false, validation_state: 'not_tested' } } };
    return { ...publicDto, provider, ...(!selected ? { provider_selection_required: true } : {}), ...(owner ? { providers: Object.fromEntries(IDS.map(id => {
      const state = root.view(id).readState();
      return [id, { ...capability(stores[id].toSanitizedDTO(state)), provider: id,
        ...(id === 'azure_foundry' ? { connection: state.connection } : {}) }];
    })) } : {}) };
  }
  function revokeAllReviews() {
    troubleshooterSnapshotCache.clear();
    for (const service of Object.values(services)) service.revokeAllReviews();
  }
  function settings(params) {
    // Authenticate before reading either provider's private state.
    const id = selector(params);
    services[id].getSettings(clean(params));
    return decorate(services[display()].getSettings(clean(params)), true);
  }
  function mutation(method, params) {
    const id = selector(params);
    auth.assertOwnerAuthority(params?.req);
    if (method === 'runTest' && !active()) throw fail('KEEPER_AI_DISABLED');
    if (method === 'setKey' && isHostedProvider(id)) {
      const data = params?.body ?? params?.req?.body ?? {};
      const allowed = id === 'azure_foundry' ? ['provider', 'key', 'consent', 'resource', 'deployment'] : ['provider', 'key', 'consent'];
      if (Object.keys(data).some(key => !allowed.includes(key))) throw fail('INVALID_BODY');
      if (data.consent !== true) throw fail('CONSENT_REQUIRED');
      if (typeof data.key !== 'string' || data.key.length < 8 || data.key.length > 512 || /[\s\x00-\x1f\x7f]/.test(data.key)) throw fail('KEY_REQUIRED');
      if (id === 'azure_foundry' && (!isAzureResource(data.resource) || !isAzureDeployment(data.deployment))) throw fail('INVALID_SETTINGS');
    }
    if (params?.body?.provider !== undefined || params?.req?.body?.provider !== undefined || id !== 'google') root.ensure();
    if (method === 'setKey' && id === 'azure_foundry' && active() === 'azure_foundry') {
      const data = params?.body ?? params?.req?.body ?? {};
      const nextConnection = { resource: data.resource, deployment: data.deployment };
      // Durably pause weekly standing consent BEFORE committing an Azure connection change.
      weeklyApi.markProviderChanged('azure_foundry', nextConnection);
    }
    const result = services[id][method](clean(params));
    if (method === 'updateSettings') {
      const data = params?.body ?? params?.req?.body ?? {};
      if (data.daily_limit !== undefined || data.enabled === true) weeklyApi.notifyAllowanceChanged();
    }
    if (result && typeof result.then === 'function') return result.then(value =>
      method === 'runTest' ? value : decorate(services[display()].getSettings(clean(params)), true));
    return decorate(services[display()].getSettings(clean(params)), true);
  }
  return {
    SYSTEM_INSTRUCTION: services.google.SYSTEM_INSTRUCTION,
    getStatus(params = {}) {
      if (params.demo === true || params.req?.tPaths?.demo === true) return { ...services.google.getStatus(params), provider: 'google' };
      // Authorization precedes active-provider state inspection.
      services.google.getStatus(params);
      return decorate(services[display()].getStatus(params), false);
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
        if (active() !== id) {
          const nextConnection = id === 'azure_foundry' ? (stores.azure_foundry.readState().connection || null) : null;
          // Durably revoke standing consent BEFORE committing a provider switch so crash/ENOSPC
          // cannot let A -> B -> A revive obsolete consent.
          weeklyApi.markProviderChanged(id, nextConnection);
        }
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
      if (!active()) throw fail('KEEPER_AI_DISABLED');
      if (id !== 'google' || params?.body?.provider !== undefined) root.ensure();
      return services[id].listModels(clean(params));
    },
    runTest: async params => mutation('runTest', params),
    testCare: async params => {
      auth.assertOwnerAuthority(params?.req);
      if (!root.marker()) throw fail('STATE_MIGRATION_PENDING', 503);
      const id = selector(params);
      const current = active();
      if (!current) throw fail('KEEPER_AI_DISABLED');
      if (isHostedProvider(current) || isHostedProvider(id)) throw fail('CARE_NATIVE_CAPABILITY_UNKNOWN');
      return services[id].testCare(clean(params));
    },
    prepareReview: async params => services[authorizedActive(params)].prepareReview(params),
    prepareFleetBriefing: async params => services[authorizedActive(params)].prepareFleetBriefing(params),
    generateFleetBriefing: async params => services[authorizedActive(params)].generateFleetBriefing(params),
    getFleetBriefingEvidence: params => services[authorizedActive(params)].getFleetBriefingEvidence(params),
    closeFleetBriefing: params => services[authorizedActive(params)].closeFleetBriefing(params),
    inspectTroubleshooter: async params => services.google.inspectTroubleshooter(params),
    prepareTroubleshooter: async params => services[authorizedActive(params)].prepareTroubleshooter(params),
    explainTroubleshooter: async params => services[authorizedActive(params)].explainTroubleshooter(params),
    getTroubleshooterEvidence: params => services[authorizedActive(params)].getTroubleshooterEvidence(params),
    closeTroubleshooter: params => services[authorizedActive(params)].closeTroubleshooter(params),
    turnReview: async params => services[authorizedActive(params)].turnReview(params),
    saveReviewTurn: params => services[authorizedActive(params)].saveReviewTurn(params),
    getEvidence: params => services[authorizedActive(params)].getEvidence(params),
    deleteReview: params => services[authorizedActive(params)].deleteReview(params),
    getWeeklySummary: params => weeklyApi.getWeeklySummary(params),
    getWeeklyScope: params => weeklyApi.getWeeklyScope(params),
    updateWeeklyScope: params => weeklyApi.updateWeeklyScope(params),
    readWeeklyEnrichment: params => weeklyApi.readWeeklyEnrichment(params),
    readWeeklyEnrichmentEvidence: params => weeklyApi.readWeeklyEnrichmentEvidence(params),
    retryWeeklyEnrichment: async params => weeklyApi.retryWeeklyEnrichment(params),
    listSavedReviews: params => weeklyApi.listSavedReviews(params),
    readSavedReview: params => weeklyApi.readSavedReview(params),
    readSavedReviewEvidence: params => weeklyApi.readSavedReviewEvidence(params),
    startWeeklySchedule: lifecycle => weeklyApi.startWeeklySchedule(lifecycle),
    notifyWeeklyPublished: () => weeklyApi.notifyWeeklyPublished(),
    notifyExperimentalChanged: () => weeklyApi.notifyAllowanceChanged(),
    revokeScopeConsent: (scopeId, info) => weeklyApi.revokeScopeConsent(scopeId, info),
    sweepWeeklyEnrichment: () => weeklyApi.runtime.sweep(),
    stopWeeklySchedule: () => weeklyApi.runtime.stop(),
    draftCare: async params => services[careActive(params)].draftCare(params),
    compareCare: async params => services[careActive(params)].compareCare(params),
    revokeAllReviews
  };
}

module.exports = { createProviderService };
