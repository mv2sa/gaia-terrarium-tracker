import { experimentalFeatureEnabled } from '../../core/experimental-access.js';

export function createKeeperCarePorts({
  ctx,
  getActiveTabId,
  canUseProvider,
  identityKey,
  hasPendingSettingsWrite,
  snapshotFormFields,
  stageDraft,
  showConfirmDialog,
  api
}) {
  const getCareContext = () => {
    const state = ctx?.state || {};
    const activeTab = typeof getActiveTabId === 'function' ? getActiveTabId() : '';
    const activeSubPage = state.activeSettingsSubPage;
    const scopeId = state.activeTerrarium;
    const currentBaseline = state.currentBaseline;
    const isOwner = state.auth?.role === 'owner';
    const providerEligible = typeof canUseProvider === 'function' ? canUseProvider(state.auth) : false;
    const isDemo = Boolean(state.demoModeActive);
    const settingsLoaded = activeTab === 'tab-settings'
      && activeSubPage === 'residents-care'
      && state.baselineFormTerrarium === scopeId
      && Boolean(currentBaseline);
    const settingsBusy = typeof hasPendingSettingsWrite === 'function' ? hasPendingSettingsWrite(scopeId) : false;
    const authKey = typeof identityKey === 'function' ? identityKey(state.auth) : '';
    const epoch = [
      authKey,
      state.evidenceEpoch,
      activeTab,
      activeSubPage,
      state.baselineFormTerrarium
    ].join('|');

    return {
      scopeId,
      epoch,
      baseline: currentBaseline,
      isOwner,
      canUseProvider: providerEligible,
      isDemo,
      experimentsEnabled: experimentalFeatureEnabled(ctx, 'keeper_ai'),
      settingsLoaded,
      settingsBusy
    };
  };

  const getDraftFingerprint = () => {
    const doc = ctx?.deps?.document || (typeof document !== 'undefined' ? document : null);
    const form = doc?.getElementById ? doc.getElementById('baseline-form') : null;
    return typeof snapshotFormFields === 'function' ? JSON.stringify(snapshotFormFields(form)) : '[]';
  };

  return Object.freeze({
    getContext: getCareContext,
    getDraftFingerprint,
    stageDraft: (result, captured) => (typeof stageDraft === 'function' ? stageDraft(result, captured) : false),
    showConfirmDialog: (...args) => (typeof showConfirmDialog === 'function' ? showConfirmDialog(...args) : Promise.resolve(false)),
    api: Object.freeze({
      status: options => api.status(options),
      draft: options => api.draft(options),
      compare: options => api.compare(options),
      test: options => api.test(options)
    })
  });
}
