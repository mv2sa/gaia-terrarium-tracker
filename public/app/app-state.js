function localDateString(now = new Date()) {
  return now.toLocaleDateString('en-CA');
}

export function createInitialAppState({ now = () => new Date() } = {}) {
  return {
    currentConfig: null,
    currentBaseline: null,
    currentBaselineResidentAuthorityKnown: false,
    configCacheByTerrarium: new Map(),
    configLoadGeneration: 0,
    currentObservations: [],
    currentTrendBuckets: [],
    currentEnvironmentEvents: null,
    currentUploads: [],
    evidenceEpoch: 0,
    overviewView: null,
    timelineView: null,
    reportsView: null,
    timelineTypes: ['camera', 'upload', 'note'],
    uploadsFetchGeneration: 0,
    uploadsVisibleCount: 24,
    selectedDate: localDateString(now()),
    trendCharts: {},
    trendsFetchGeneration: 0,
    trendsAbortController: null,
    currentTrendWindow: null,
    trendExportSnapshot: null,
    trendExportPending: null,
    hasExistingNote: false,
    currentCaretakerNote: null,
    isInternalLightboxClose: false,
    _pendingTrendDrafts: null,
    _trendFocusRestore: null,
    activeTrendRange: '1d',
    activeTrendComparison: 'none',
    pendingObservationScrollKey: null,
    environmentTargetsSource: 'manual',
    currentConfigTerrarium: null,
    configSettledPromise: null,
    configInFlightPromise: null,
    configInFlightTerrarium: null,
    baselineFormTerrarium: null,
    settingsFormGeneration: 0,
    demoModeActive: false,
    demoTerrariumId: null,
    demoWorkspaceGeneration: null,
    dataProtectionBusy: false,
    retentionWriteBusy: false,
    auth: { role: null },
    authStatusAvailable: null,
    pendingSettingsWrites: new Map(),
    modalLocks: new Set(),
    lockedBodyScrollY: 0,
    activeSettingsSubPage: 'setup-hardware',
    activeSettingsSection: null,
    settingsDirtyTrackers: null,
    settingsDiscardConfirmInFlight: false,
    activeTerrarium: null,
    activeTerrariumTheme: 'tropical',
    terrariumsRegistry: [],
    registryRefreshRequired: false,
    registryReadinessKnown: false,
    registryNeedsSetup: null,
    registryReadinessScope: null,
    registryReadinessGeneration: 0,
    defaultTerrarium: null,
    lastSensorScanByChannel: {},
    onboardingStep: 1,
    onboardingInitial: false,
    onboardingPreviousFocus: null,
    checkRenderInterval: null
  };
}

export const appState = createInitialAppState();

export function createAppContext({ state = appState, deps = {}, actions = {} } = {}) {
  return {
    state,
    deps,
    actions
  };
}
