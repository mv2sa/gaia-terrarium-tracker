'use strict';

const fs = require('fs');
const path = require('path');
const { createKeeperAiService } = require('../lib/services/keeper-ai');
const { createStateFile } = require('../lib/keeper-ai/state-file');
const { createStateStore, defaultResolveDay } = require('../lib/keeper-ai/state-store');
const { createAuthScopeRuntime } = require('../lib/keeper-ai/state-auth-runtime');
const { createReviewContextStore } = require('../lib/keeper-ai/review-context-store');
const { createProviderOperations } = require('../lib/keeper-ai/provider-operation');
const { buildReportProjection } = require('../lib/keeper-ai/report-projection');
const { createKeeperAiRouter } = require('../routes/keeper-ai');
const { STATE_FILE_NAME, LIMITS } = require('../lib/keeper-ai/constants');
const { createRuntimeFixture, makeMockResponse } = require('./helpers/keeper-ai-runtime-fixture');

describe('Keeper AI Complete Residual Branch Closure', () => {
  let fixture;

  beforeEach(() => {
    fixture = createRuntimeFixture({ prefix: 'keeper-branches-final-' });
  });

  afterEach(() => {
    fixture.cleanup();
    jest.restoreAllMocks();
  });

  test('routes/keeper-ai exercises writableEnded condition on close event', async () => {
    const mockService = { getStatus: jest.fn().mockResolvedValue({ ok: true }) };
    const router = createKeeperAiRouter({ service: mockService });

    let closeHandler;
    const req = { method: 'GET', url: '/api/keeper-ai/status', tPaths: { demo: false } };
    const res = {
      set: jest.fn(),
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
      once: jest.fn().mockImplementation((event, fn) => { if (event === 'close') closeHandler = fn; }),
      removeListener: jest.fn(),
      writableEnded: true,
      destroyed: false
    };

    const handler = router.stack.find(l => l.route?.path === '/api/keeper-ai/status')?.route?.stack[0]?.handle;
    const promise = handler(req, res, () => {});
    if (closeHandler) closeHandler(); // writableEnded is true -> line 17 does not abort
    await promise;
    expect(res.json).toHaveBeenCalledWith({ ok: true });
  });

  test('lib/services/keeper-ai.js exercises notesDir, defaultResolveDay, body validations and thinking branches', async () => {
    const ownerReq = fixture.createMockReq({ userId: 'u1', role: 'owner' });

    // 1. notesDir check (line 29)
    expect(() => createKeeperAiService({ notesDir: null })).toThrow();
    expect(() => createKeeperAiService({})).toThrow();

    // 2. defaultResolveDay used when resolveDay omitted (line 32)
    const svcDefaultDay = createKeeperAiService({
      notesDir: fixture.notesDir,
      diagnosticService: { getLatestReport: jest.fn().mockResolvedValue(fixture.createStandardReport('primary')) },
      resolveCurrentIdentity: fixture.resolveCurrentIdentity,
      clock: fixture.getClockTime
    });
    expect(svcDefaultDay).toBeDefined();

    // 2b. default localAuthEnabled and getLocalAuthService functions (line 30)
    const svcDefaults = createKeeperAiService({
      notesDir: fixture.notesDir,
      clock: fixture.getClockTime
    });
    expect(() => svcDefaults.getStatus({ req: {} })).toThrow('AUTH_REQUIRED');

    // 3. body with non-object (line 39)
    expect(() => svcDefaultDay.updateSettings({ req: ownerReq, body: 'not-obj' })).toThrow('INVALID_BODY');
    expect(() => svcDefaultDay.updateSettings({ req: ownerReq, body: [1, 2] })).toThrow('INVALID_BODY');

    // 4. updateSettings with unknown keys (line 40)
    expect(() => svcDefaultDay.updateSettings({ req: ownerReq, body: { unknownKey: true } })).toThrow('INVALID_BODY');

    // 5. prepareReview with non-boolean include_notes (line 191)
    await expect(svcDefaultDay.prepareReview({
      req: ownerReq,
      query: { terrarium: 'primary' },
      body: { saved_at: '2026-10-15T12:00:00Z', question: 'Q', include_notes: 123 }
    })).rejects.toMatchObject({ code: 'INVALID_BODY' });

    // 5b. prepareReview with aborted signal (line 191)
    const storePrep = createStateStore({ notesDir: fixture.notesDir, clock: fixture.getClockTime });
    storePrep.mutateState(fresh => {
      fresh.key = 'valid-key'; fresh.key_revision = 'r1'; fresh.model = 'gemini-1.5-pro';
      fresh.catalog_key_revision = 'r1';
      fresh.catalog_models = [{ id: 'gemini-1.5-pro', name: 'Gemini 1.5 Pro', input_token_limit: 1000000, output_token_limit: 8192 }];
      fresh.validated_key_revision = 'r1'; fresh.validated_model = 'gemini-1.5-pro';
      fresh.validated_contract = storePrep.validationContract; fresh.enabled = true;
    });
    const abortCtrl = new AbortController();
    abortCtrl.abort();
    await expect(svcDefaultDay.prepareReview({
      req: ownerReq,
      query: { terrarium: 'primary' },
      body: { saved_at: '2026-10-15T12:00:00.000Z', question: 'Valid Q' },
      signal: abortCtrl.signal
    })).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });

    // 6. thinking() returns undefined for non-thinking models (line 138)
    const store = createStateStore({ notesDir: fixture.notesDir, clock: fixture.getClockTime });
    store.mutateState(fresh => {
      fresh.key = 'valid-key';
      fresh.key_revision = 'rev-1';
      fresh.model = 'gemini-1.5-pro';
      fresh.catalog_key_revision = 'rev-1';
      fresh.catalog_models = [{ id: 'gemini-1.5-pro', name: 'Gemini 1.5 Pro', input_token_limit: 1000000, output_token_limit: 8192, thinking: false }];
    });
    let capturedThinking = 'unset';
    const mockClient = {
      countTokens: jest.fn().mockResolvedValue({ totalTokens: 100 }),
      generateContent: jest.fn().mockImplementation(async ({ thinkingConfig }) => {
        capturedThinking = thinkingConfig;
        return {
          parsedJson: {
            answer: 'ok',
            evidence_backed_findings: [{ title: 'Target', detail: 'Target is 24C to 28C.', evidence_ids: ['ev_targets_1'], review_order: 'Context', confidence: 'Low' }],
            missing_limited_evidence: [],
            manual_questions_checks: [],
            approved_source_views: ['ev_targets_1']
          },
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10, totalTokenCount: 20 },
          modelVersion: '1.5'
        };
      })
    };
    const svc15 = createKeeperAiService({
      notesDir: fixture.notesDir,
      googleClient: mockClient,
      resolveCurrentIdentity: fixture.resolveCurrentIdentity,
      clock: fixture.getClockTime
    });
    await svc15.runTest({ req: ownerReq });
    expect(capturedThinking).toBeUndefined();
  });

  test('state-store.js exercises safeInteger with negative, invalid catalog models, clock rollback, and usage mismatch', () => {
    // defaultResolveDay without arguments (line 15)
    expect(defaultResolveDay()).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    const store = createStateStore({ notesDir: fixture.notesDir, clock: fixture.getClockTime });

    // 1. safeInteger with negative numbers & recordUsageTokens defaults (line 15, 79)
    expect(() => store.recordUsageTokens({ prompt_tokens: -1 })).toThrow('STATE_CORRUPT');
    store.recordUsageTokens(); // default parameter line 79

    // Integer overflow check in recordUsageTokens (line 83)
    const sStoreOvf = createStateStore({ notesDir: fixture.notesDir, clock: fixture.getClockTime });
    sStoreOvf.mutateState(fresh => { fresh.usage.prompt_tokens = Number.MAX_SAFE_INTEGER - 5; });
    expect(() => sStoreOvf.recordUsageTokens({ prompt_tokens: 10 })).toThrow('STATE_CORRUPT');

    // 2. catalog_models validations (lines 40-46)
    const authDir = path.join(fixture.notesDir, 'auth');
    fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
    const file = path.join(authDir, STATE_FILE_NAME);

    function testInvalidCatalogModel(modelObj) {
      const state = {
        key: null, key_revision: null, model: null, model_name: null,
        validated_key_revision: null, validated_model: null, validated_model_version: null, validated_contract: null,
        catalog_key_revision: null, enabled: false, config_epoch: 1, daily_limit: 20,
        catalog_models: [modelObj],
        usage: { day: '2026-10-15', calls: 0, prompt_tokens: 0, output_tokens: 0, thinking_tokens: 0, unknown_usage_calls: 0 }
      };
      fs.writeFileSync(file, JSON.stringify(state), { mode: 0o600 });
      expect(() => store.readState()).toThrow('STATE_CORRUPT');
    }

    testInvalidCatalogModel(null);
    testInvalidCatalogModel({ id: 123 }); // non-string id
    testInvalidCatalogModel({ id: 'bad syntax!' }); // regex fail
    testInvalidCatalogModel({ id: 'gemini-' + 'x'.repeat(130) }); // id too long
    testInvalidCatalogModel({ id: 'gemini-ok', name: 123 }); // non-string name
    testInvalidCatalogModel({ id: 'gemini-ok', name: 'x'.repeat(300) }); // name too long
    testInvalidCatalogModel({ id: 'gemini-ok', name: 'ok', input_token_limit: -1 }); // negative input limit
    testInvalidCatalogModel({ id: 'gemini-ok', name: 'ok', input_token_limit: 1000, output_token_limit: -1 }); // negative output limit

    // Test invalid usage counter (line 40)
    const stateBadUsage = {
      key: null, key_revision: null, model: null, model_name: null,
      validated_key_revision: null, validated_model: null, validated_model_version: null, validated_contract: null,
      catalog_key_revision: null, enabled: false, config_epoch: 1, daily_limit: 20,
      catalog_models: [],
      usage: { day: '2026-10-15', calls: -1, prompt_tokens: 0, output_tokens: 0, thinking_tokens: 0, unknown_usage_calls: 0 }
    };
    fs.writeFileSync(file, JSON.stringify(stateBadUsage), { mode: 0o600 });
    expect(() => store.readState()).toThrow('STATE_CORRUPT');
    // Test invalid day format in roll() (line 46)
    const validState = {
      key: null, key_revision: null, model: null, model_name: null,
      validated_key_revision: null, validated_model: null, validated_model_version: null, validated_contract: null,
      catalog_key_revision: null, enabled: false, config_epoch: 1, daily_limit: 20,
      catalog_models: [],
      usage: { day: '2026-10-15', calls: 0, prompt_tokens: 0, output_tokens: 0, thinking_tokens: 0, unknown_usage_calls: 0 }
    };
    fs.writeFileSync(file, JSON.stringify(validState), { mode: 0o600 });
    const storeInvalidDay = createStateStore({ notesDir: fixture.notesDir, resolveDay: () => 'not-a-day-format' });
    expect(() => storeInvalidDay.readState()).toThrow('STATE_CLOCK_INVALID');

    // Clean up corrupt test file before test 3
    if (fs.existsSync(file)) fs.unlinkSync(file);

    // 3. clock rollback in roll() (line 79)
    let curClock = new Date('2026-10-15T12:00:00Z');
    const storeClock = createStateStore({ notesDir: fixture.notesDir, clock: () => curClock, resolveDay: () => '2026-10-15' });
    storeClock.incrementUsageBeforeRequest();
    // Clock returns earlier day -> STATE_CLOCK_INVALID
    const storeRolled = createStateStore({ notesDir: fixture.notesDir, clock: () => curClock, resolveDay: () => '2026-10-10' });
    expect(() => storeRolled.incrementUsageBeforeRequest()).toThrow('STATE_CLOCK_INVALID');

    // 4. recordUsageTokens request_day mismatch returns state unchanged (line 83)
    const sBefore = storeClock.readState();
    const sAfter = storeClock.recordUsageTokens({ prompt_tokens: 100, request_day: '2026-10-14' });
    expect(sAfter.usage.prompt_tokens).toBe(sBefore.usage.prompt_tokens);
  });

  test('state-file.js exercises read and write mutation conflict checks', () => {
    const sf = createStateFile({
      fs, path, crypto: require('crypto'),
      notesDir: fixture.notesDir, filename: STATE_FILE_NAME, limit: 1000
    });

    // Write initial state
    sf.write('initial state data');

    // 1. read mutation conflict when stat.ino !== before.ino (line 38)
    const origFstat = fs.fstatSync;
    const fstatSpy = jest.spyOn(fs, 'fstatSync').mockImplementation((fd, ...args) => {
      const res = origFstat.call(fs, fd, ...args);
      // If reading the state file, tamper with ino
      if (res.isFile && res.isFile() && (res.mode & 0o777) === 0o600) {
        Object.defineProperty(res, 'ino', { value: res.ino + 99999, configurable: true });
      }
      return res;
    });
    expect(() => sf.read()).toThrow('STATE_MUTATION_CONFLICT');
    fstatSpy.mockRestore();

    // 2. read mutation conflict when read count is 0 (line 44)
    const readSpy = jest.spyOn(fs, 'readSync').mockReturnValueOnce(0);
    expect(() => sf.read()).toThrow('STATE_MUTATION_CONFLICT');
    readSpy.mockRestore();

    // 3. read mutation conflict when file size changed during read (line 47)
    let fstatCalls = 0;
    const sizeSpy = jest.spyOn(fs, 'fstatSync').mockImplementation((fd, ...args) => {
      const res = origFstat.call(fs, fd, ...args);
      if (res.isFile && res.isFile() && (res.mode & 0o777) === 0o600) {
        fstatCalls++;
        if (fstatCalls > 1) {
          Object.defineProperty(res, 'size', { value: res.size + 50, configurable: true });
        }
      }
      return res;
    });
    expect(() => sf.read()).toThrow('STATE_MUTATION_CONFLICT');
    sizeSpy.mockRestore();

    // 4. write failure when writeSync returns 0 (line 68)
    const writeSpy = jest.spyOn(fs, 'writeSync').mockReturnValueOnce(0);
    expect(() => sf.write('new state')).toThrow('STATE_WRITE_FAILED');
    writeSpy.mockRestore();

    // 5. write mutation conflict when file replaced before rename (line 76)
    const origLstat = fs.lstatSync;
    let lstatCalls = 0;
    const lstatSpy = jest.spyOn(fs, 'lstatSync').mockImplementation((p, ...args) => {
      const res = origLstat.call(fs, p, ...args);
      if (String(p).includes(STATE_FILE_NAME)) {
        lstatCalls++;
        Object.defineProperty(res, 'ino', { value: res.ino + lstatCalls * 88888, configurable: true });
      }
      return res;
    });
    expect(() => sf.write('new state conflict')).toThrow('STATE_MUTATION_CONFLICT');
    lstatSpy.mockRestore();
  });

  test('state-auth-runtime.js exercises fallback workspaceKey when tPaths.workspaceKey is undefined', () => {
    const runtime = createAuthScopeRuntime({ notesDir: fixture.notesDir });
    const req = {
      query: { terrarium: 'encl-fb' },
      tPaths: { terrarium: { id: 'encl-fb' }, demo: false } // no workspaceKey property
    };
    const scope = runtime.getScope(req);
    expect(scope.canonicalTerrariumId).toBe('encl-fb');
    expect(scope.workspaceKey).toBe(path.resolve(fixture.notesDir));
  });

  test('review-context-store.js exercises default projection_text and timers cleanup', () => {
    const store = createReviewContextStore({ clock: fixture.getClockTime });

    // 1. projection_text undefined -> defaults to '' (line 112)
    const res = store.createContext({
      terrariumId: 'primary',
      savedAt: '2026-10-15T12:00:00Z',
      snapshotId: 'snap-ptext',
      accountId: 'u1',
      keyRevision: 'r1',
      model: 'gemini-2.5-flash',
      preparedQuestion: 'q',
      manifest: {},
      evidenceMap: new Map(),
      projectionText: undefined
    });
    expect(res.context.projection_text).toBe('');

    // 2. deleteContext when timers are already null (lines 203-241)
    res.context.idleTimer = null;
    res.context.hardTimer = null;
    expect(store.deleteContext(res.reviewId)).toBe(true);

    // 3. revokeAll when timers are already null
    const res2 = store.createContext({
      terrariumId: 'primary',
      savedAt: '2026-10-15T12:00:00Z',
      snapshotId: 'snap-ptext2',
      accountId: 'u1',
      keyRevision: 'r1',
      model: 'gemini-2.5-flash',
      preparedQuestion: 'q',
      manifest: {},
      evidenceMap: new Map(),
      projectionText: ''
    });
    res2.context.idleTimer = null;
    res2.context.hardTimer = null;
    res2.context.evidence_map = null; // non-Map branch in revokeAll
    store.revokeAll();
    expect(store.size()).toBe(0);

    // 4. deleteContext with active timers and non-Map evidence_map
    const resActiveTimers = store.createContext({
      terrariumId: 'primary',
      savedAt: '2026-10-15T12:00:00Z',
      snapshotId: 'snap-timers',
      accountId: 'u1',
      keyRevision: 'r1',
      model: 'gemini-2.5-flash',
      preparedQuestion: 'q',
      manifest: {},
      evidenceMap: new Map(),
      projectionText: 'p'
    });
    resActiveTimers.context.evidence_map = null; // non-Map in deleteContext
    expect(resActiveTimers.context.idleTimer).toBeDefined();
    expect(resActiveTimers.context.hardTimer).toBeDefined();
    // 4b. getContext refresh with null idleTimer exercises line 187 false branch
    resActiveTimers.context.idleTimer = null;
    expect(store.getContext(resActiveTimers.reviewId, { refresh: true, callerId: 'u1' })).toBe(resActiveTimers.context);
    expect(store.deleteContext(resActiveTimers.reviewId)).toBe(true);

    // 5. getContext remainingHard <= 0 branch (lines 187-189)
    jest.useFakeTimers();
    try {
      const storeHard = createReviewContextStore({ clock: () => Date.now() });
      const resHard = storeHard.createContext({
        terrariumId: 'primary',
        savedAt: '2026-10-15T12:00:00Z',
        snapshotId: 'snap-hard-rem',
        accountId: 'u1',
        keyRevision: 'r1',
        model: 'gemini-2.5-flash',
        preparedQuestion: 'q',
        manifest: {},
        evidenceMap: new Map(),
        projectionText: 'p'
      });
      // Clear hardTimer so it doesn't fire early during timer advance
      clearTimeout(resHard.context.hardTimer);
      resHard.context.hardTimer = null;
      // Advance to past expires_at so remainingHard <= 0
      jest.advanceTimersByTime(LIMITS.LIFETIME_MINUTES * 60 * 1000 + 1000);
      const res = storeHard.getContext(resHard.reviewId, { refresh: true, callerId: 'u1' });
      expect(res).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  test('routes/keeper-ai aborts controller on close when writableEnded is false', async () => {
    let aborted = false;
    const mockService = {
      getStatus: jest.fn().mockImplementation(({ signal }) => new Promise((resolve) => {
        signal.addEventListener('abort', () => { aborted = true; resolve({ ok: false }); });
      }))
    };
    const router = createKeeperAiRouter({ service: mockService });

    let closeHandler;
    const req = { method: 'GET', url: '/api/keeper-ai/status', tPaths: { demo: false } };
    const res = {
      set: jest.fn(),
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
      once: jest.fn().mockImplementation((event, fn) => { if (event === 'close') closeHandler = fn; }),
      removeListener: jest.fn(),
      writableEnded: false, // writableEnded is false -> line 17 calls controller.abort()
      destroyed: false
    };

    const handler = router.stack.find(l => l.route?.path === '/api/keeper-ai/status')?.route?.stack[0]?.handle;
    const promise = handler(req, res, () => {});
    if (closeHandler) closeHandler();
    await promise;
    expect(aborted).toBe(true);
  });

  test('provider-operation records 0 thinking tokens when metadata omits thoughts tokens', async () => {
    const store = createStateStore({ notesDir: fixture.notesDir, clock: fixture.getClockTime });
    const auth = createAuthScopeRuntime({ notesDir: fixture.notesDir, resolveCurrentIdentity: fixture.resolveCurrentIdentity, clock: fixture.getClockTime });
    const contexts = createReviewContextStore({ clock: fixture.getClockTime });
    const ops = createProviderOperations({ store, auth, contexts, clock: fixture.getClockTime });

    store.mutateState(fresh => { fresh.key = 'valid-key'; fresh.key_revision = 'rev-1'; fresh.model = 'gemini-2.5-flash'; });
    const ownerReq = fixture.createMockReq({ userId: 'u_zero_th', role: 'owner' });
    const curState = store.readState();
    await ops.run(ownerReq, {
      owner: true,
      initial: { userId: 'u_zero_th', role: 'owner' },
      snapshot: { key: curState.key, key_revision: curState.key_revision, model: curState.model, config_epoch: curState.config_epoch, restore_epoch: 0 }
    }, async (op) => {
      op.phase = 'generation';
      op.beforeRequest();
      // Neither thoughtsTokenCount nor thinkingTokenCount provided -> evaluates ?? 0
      op.record({ promptTokenCount: 10, candidatesTokenCount: 10 });
    });
    expect(store.readState().usage.thinking_tokens).toBe(0);
  });

  test('thinking applies LOW for gemini-3 models with thinking: true', async () => {
    const ownerReq = fixture.createMockReq({ userId: 'u_g3', role: 'owner' });
    const store = createStateStore({ notesDir: fixture.notesDir, clock: fixture.getClockTime });
    store.mutateState(fresh => {
      fresh.key = 'valid-key';
      fresh.key_revision = 'rev-1';
      fresh.model = 'gemini-3.8-flash';
      fresh.catalog_key_revision = 'rev-1';
      fresh.catalog_models = [{ id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', input_token_limit: 1000000, output_token_limit: 8192, thinking: true }];
    });
    let capturedThinking;
    const mockClient = {
      countTokens: jest.fn().mockResolvedValue({ totalTokens: 100 }),
      generateContent: jest.fn().mockImplementation(async ({ thinkingConfig }) => {
        capturedThinking = thinkingConfig;
        return {
          parsedJson: { answer: 'ok', evidence_backed_findings: [{ title: 'T', detail: 'Detail', evidence_ids: ['ev_targets_1'], review_order: 'Context', confidence: 'Low' }], missing_limited_evidence: [], manual_questions_checks: [], approved_source_views: ['ev_targets_1'] },
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10, totalTokenCount: 20 },
          modelVersion: '3.8'
        };
      })
    };
    const svc3 = createKeeperAiService({
      notesDir: fixture.notesDir,
      googleClient: mockClient,
      resolveCurrentIdentity: fixture.resolveCurrentIdentity,
      clock: fixture.getClockTime
    });
    await svc3.runTest({ req: ownerReq });
    expect(capturedThinking).toEqual({ thinkingLevel: 'LOW' });
  });

  test('state-auth-runtime exercises getScope when notesDir is null and resolveCurrentIdentity is omitted', () => {
    // 1. notesDir is null -> workspaceKey null -> getScope returns null (lines 44-46)
    const rtNoNotesDir = createAuthScopeRuntime({ notesDir: null });
    const reqNoWk = {
      query: { terrarium: 'encl-1' },
      tPaths: { terrarium: { id: 'encl-1' }, demo: false } // no workspaceKey
    };
    expect(rtNoNotesDir.getScope(reqNoWk)).toBeNull();

    // 2. resolveCurrentIdentity omitted -> uses localAuthService branch (line 18)
    const rtDefaultIdentity = createAuthScopeRuntime({
      localAuthEnabled: () => true,
      getLocalAuthService: () => ({
        sessionFromRequest: () => ({
          user: { id: 'u_live', role: 'owner' },
          session: { id: 's1', expiresAt: new Date(Date.now() + 60000).toISOString() }
        })
      })
    });
    expect(rtDefaultIdentity.getAuthority({ headers: {} })).toMatchObject({
      authenticated: true,
      role: 'owner',
      userId: 'u_live'
    });

    // 3. localAuthEnabled as boolean true/false (not function) (line 18)
    const rtBoolAuth = createAuthScopeRuntime({
      localAuthEnabled: false,
      getLocalAuthService: () => null
    });
    expect(rtBoolAuth.getAuthority({})).toEqual({ authenticated: false });

    // 4. getScope with demo: true or id mismatch returns null (line 44)
    expect(rtNoNotesDir.getScope({ query: { terrarium: 'encl-1' }, tPaths: { terrarium: { id: 'encl-1' }, demo: true } })).toBeNull();
    expect(rtNoNotesDir.getScope({ query: { terrarium: 'encl-1' }, tPaths: { terrarium: { id: 'encl-mismatch' }, demo: false } })).toBeNull();
  });

  test('report-projection handles copyEvidenceValue throwing PROJECTION_TOO_LARGE on optional items', () => {
    const reportOvf = {
      scope: { id: 'encl-ovf' },
      sections: [],
      telemetry: {
        details: {
          latest: {
            readings: [
              { series_id: 'probe_huge', huge_str: 'Z'.repeat(120000) }
            ]
          }
        }
      }
    };
    const proj = buildReportProjection({ report: reportOvf, savedAt: '2026-10-15T12:00:00Z' });
    expect(proj.manifest.omissions).toContain('Sensor Telemetry: 1 whole items omitted');
  });

  test('review-context-store assertCanAppendHistory with omitted arguments defaults to empty array', () => {
    const store = createReviewContextStore({ clock: fixture.getClockTime });
    const res = store.createContext({
      terrariumId: 'primary',
      savedAt: '2026-10-15T12:00:00Z',
      snapshotId: 'snap-def-app',
      accountId: 'u1',
      keyRevision: 'r1',
      model: 'gemini-2.5-flash',
      preparedQuestion: 'q',
      manifest: {},
      evidenceMap: new Map(),
      projectionText: 'p'
    });
    // Call without second argument -> newTurns defaults to [] (line 241)
    expect(store.assertCanAppendHistory(res.context)).toBe(true);
  });

  test('services/keeper-ai body helper uses params.req.body when params.body is undefined', async () => {
    const reqWithBody = fixture.createMockReq({ userId: 'u_req_body', role: 'owner', body: { daily_limit: 25 } });
    const svc = createKeeperAiService({
      notesDir: fixture.notesDir,
      resolveCurrentIdentity: fixture.resolveCurrentIdentity,
      clock: fixture.getClockTime
    });
    // params.body is omitted -> line 39 uses params.req.body
    await svc.updateSettings({ req: reqWithBody });
    expect(svc.getSettings({ req: reqWithBody }).daily_limit).toBe(25);

    // createKeeperAiService with resolveDay provided (line 35)
    const svcWithDay = createKeeperAiService({
      notesDir: fixture.notesDir,
      resolveCurrentIdentity: fixture.resolveCurrentIdentity,
      resolveDay: () => '2026-10-15',
      clock: fixture.getClockTime
    });
    // body helper when neither params.body nor params.req.body is provided (line 42)
    const emptyBodyReq = fixture.createMockReq({ userId: 'u_no_body', role: 'owner' });
    delete emptyBodyReq.body;
    expect(svcWithDay.updateSettings({ req: emptyBodyReq })).toBeDefined();

    // createKeeperAiService with no arguments exercises default {} parameter (line 29)
    expect(() => createKeeperAiService()).toThrow();
    expect(() => createKeeperAiService({})).toThrow();

    // createKeeperAiService non-string or empty notesDir throws (line 29)
    expect(() => createKeeperAiService({ notesDir: 12345 })).toThrow();
    expect(() => createKeeperAiService({ notesDir: '' })).toThrow();
  });

  test('report-projection exercises evidenceMap size cap >= 1000 and room reference with id only, empty object, or string', () => {
    // 1. room reference with id only, empty object, and string (line 119)
    const reportRoomId = {
      scope: { id: 'encl-room-id' },
      sections: [],
      telemetry: {
        details: {
          room_reference: {
            room: { id: 'ambient-id-only' } // no name property -> uses id
          }
        }
      }
    };
    const projRoom = buildReportProjection({ report: reportRoomId, savedAt: '2026-10-15T12:00:00Z' });
    expect(projRoom.projectionText).toContain('ambient-id-only');

    const reportRoomEmpty = {
      scope: { id: 'encl-room-empty' },
      sections: [],
      telemetry: {
        details: {
          room_reference: {
            room: {} // empty object -> falls back to 'ambient'
          }
        }
      }
    };
    const projEmpty = buildReportProjection({ report: reportRoomEmpty, savedAt: '2026-10-15T12:00:00Z' });
    expect(projEmpty.projectionText).toContain('ambient');

    const reportRoomStr = {
      scope: { id: 'encl-room-str' },
      sections: [],
      telemetry: {
        details: {
          room_reference: {
            room: 'ambient-room-str' // string room -> String(rr.room)
          }
        }
      }
    };
    const projStr = buildReportProjection({ report: reportRoomStr, savedAt: '2026-10-15T12:00:00Z' });
    expect(projStr.projectionText).toContain('ambient-room-str');

    // 2. evidenceMap.size >= 1000 throws PROJECTION_TOO_LARGE (line 40)
    // 21 sections with 49 non-optional records = 1029 non-optional records
    const sections = Array.from({ length: 21 }, (_, sIdx) => ({
      key: `sec_${sIdx}`,
      state: 'included',
      records: Array.from({ length: 49 }, (_, rIdx) => ({
        label: `Item ${rIdx}`,
        value: 1
      }))
    }));
    const report1000 = {
      scope: { id: 'encl-1000' },
      sections
    };
    expect(() => buildReportProjection({ report: report1000, savedAt: '2026-10-15T12:00:00Z' })).toThrow('PROJECTION_TOO_LARGE');
  });
});
