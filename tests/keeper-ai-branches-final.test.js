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
const { createRuntimeFixture, makeMockResponse, providerRuntimeFactory } = require('./helpers/keeper-ai-runtime-fixture');

const createProviderRuntime = providerRuntimeFactory({
  createStateStore, createAuthScopeRuntime, createReviewContextStore, createProviderOperations
});

describe('Keeper AI stream lifecycle and service initialization invariants', () => {
  let fixture;

  beforeEach(() => {
    fixture = createRuntimeFixture({ prefix: 'keeper-branches-final-' });
  });

  afterEach(() => {
    fixture.cleanup();
    jest.restoreAllMocks();
  });

  test('ignores client close event when response stream has already ended', async () => {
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
    if (closeHandler) closeHandler(); // writableEnded is true -> does not abort
    await promise;
    expect(res.json).toHaveBeenCalledWith({ ok: true });
  });

  test('validates notes directory, default calendar day resolver, request payload schemas, and model thinking controls', async () => {
    const ownerReq = fixture.createMockReq({ userId: 'u1', role: 'owner' });

    // Reject missing notesDir
    expect(() => createKeeperAiService({ notesDir: null })).toThrow();
    expect(() => createKeeperAiService({})).toThrow();

    // Use default calendar day resolver when omitted
    const svcDefaultDay = fixture.createService(createKeeperAiService, {
      diagnosticService: { getLatestReport: jest.fn().mockResolvedValue(fixture.createStandardReport('primary')) }
    });
    expect(svcDefaultDay).toBeDefined();

    // Default local auth handlers reject unauthenticated calls
    const svcDefaults = createKeeperAiService({
      notesDir: fixture.notesDir,
      clock: fixture.getClockTime
    });
    expect(() => svcDefaults.getStatus({ req: {} })).toThrow('AUTH_REQUIRED');

    // Reject non-object body payloads
    expect(() => svcDefaultDay.updateSettings({ req: ownerReq, body: 'not-obj' })).toThrow('INVALID_BODY');
    expect(() => svcDefaultDay.updateSettings({ req: ownerReq, body: [1, 2] })).toThrow('INVALID_BODY');

    // Reject unknown setting keys
    expect(() => svcDefaultDay.updateSettings({ req: ownerReq, body: { unknownKey: true } })).toThrow('INVALID_BODY');

    // Reject non-boolean include_notes flag
    await expect(svcDefaultDay.prepareReview({
      req: ownerReq,
      query: { terrarium: 'primary' },
      body: { saved_at: '2026-10-15T12:00:00Z', question: 'Q', include_notes: 123 }
    })).rejects.toMatchObject({ code: 'INVALID_BODY' });

    // Aborted signal cancels review preparation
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

    // Omit thinking config for non-thinking models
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
    const svc15 = fixture.createService(createKeeperAiService, {
      googleClient: mockClient
    });
    await svc15.runTest({ req: ownerReq });
    expect(capturedThinking).toBeUndefined();
  });

  test('validates state store integers, catalog model schemas, clock monotonicity, and usage tracking', () => {
    // Default day resolver format
    expect(defaultResolveDay()).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    const store = createStateStore({ notesDir: fixture.notesDir, clock: fixture.getClockTime });

    // Reject negative usage token numbers and support default options
    expect(() => store.recordUsageTokens({ prompt_tokens: -1 })).toThrow('STATE_CORRUPT');
    store.recordUsageTokens();

    // Reject safe integer overflow on usage counters
    const sStoreOvf = createStateStore({ notesDir: fixture.notesDir, clock: fixture.getClockTime });
    sStoreOvf.mutateState(fresh => { fresh.usage.prompt_tokens = Number.MAX_SAFE_INTEGER - 5; });
    expect(() => sStoreOvf.recordUsageTokens({ prompt_tokens: 10 })).toThrow('STATE_CORRUPT');

    // Validate catalog model definitions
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

    // Reject invalid negative usage counters
    const stateBadUsage = {
      key: null, key_revision: null, model: null, model_name: null,
      validated_key_revision: null, validated_model: null, validated_model_version: null, validated_contract: null,
      catalog_key_revision: null, enabled: false, config_epoch: 1, daily_limit: 20,
      catalog_models: [],
      usage: { day: '2026-10-15', calls: -1, prompt_tokens: 0, output_tokens: 0, thinking_tokens: 0, unknown_usage_calls: 0 }
    };
    fs.writeFileSync(file, JSON.stringify(stateBadUsage), { mode: 0o600 });
    expect(() => store.readState()).toThrow('STATE_CORRUPT');

    // Reject invalid calendar day formatting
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

    // Clean up test file before next assertion
    if (fs.existsSync(file)) fs.unlinkSync(file);

    // Reject clock rollback to an earlier date
    let curClock = new Date('2026-10-15T12:00:00Z');
    const storeClock = createStateStore({ notesDir: fixture.notesDir, clock: () => curClock, resolveDay: () => '2026-10-15' });
    storeClock.incrementUsageBeforeRequest();
    const storeRolled = createStateStore({ notesDir: fixture.notesDir, clock: () => curClock, resolveDay: () => '2026-10-10' });
    expect(() => storeRolled.incrementUsageBeforeRequest()).toThrow('STATE_CLOCK_INVALID');

    // Ignore usage records when request day mismatches current state day
    const sBefore = storeClock.readState();
    const sAfter = storeClock.recordUsageTokens({ prompt_tokens: 100, request_day: '2026-10-14' });
    expect(sAfter.usage.prompt_tokens).toBe(sBefore.usage.prompt_tokens);
  });

  test('detects concurrent filesystem mutation conflicts during atomic state file read and write operations', () => {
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

  test('derives fallback workspaceKey when request context omits explicit workspace key', () => {
    const runtime = createAuthScopeRuntime({ notesDir: fixture.notesDir });
    const req = {
      query: { terrarium: 'encl-fb' },
      tPaths: { terrarium: { id: 'encl-fb' }, demo: false } // no workspaceKey property
    };
    const scope = runtime.getScope(req);
    expect(scope.canonicalTerrariumId).toBe('encl-fb');
    expect(scope.workspaceKey).toBe(path.resolve(fixture.notesDir));
  });

  test('manages review context lifecycle timers, default projection text, and context revocation', () => {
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

  test('aborts ongoing service request when client connection closes before response completion', async () => {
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

  test('records zero thinking tokens when provider usage metadata omits thought token count', async () => {
    const { store, createOperations } = createProviderRuntime(fixture);
    const ops = createOperations();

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

  test('applies LOW thinking level for thinking-capable models', async () => {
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
    const svc3 = fixture.createService(createKeeperAiService, {
      googleClient: mockClient
    });
    await svc3.runTest({ req: ownerReq });
    expect(capturedThinking).toEqual({ thinkingLevel: 'LOW' });
  });

  test('handles null notes directory and default identity resolver in authentication scope runtime', () => {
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

  test('omits oversized optional telemetry records and notes omissions in projection manifest', () => {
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

  test('validates review context history append limits with default empty turn array', () => {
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

  test('extracts request body from express request object when explicit body parameter is omitted', async () => {
    const reqWithBody = fixture.createMockReq({ userId: 'u_req_body', role: 'owner', body: { daily_limit: 25 } });
    const svc = fixture.createService(createKeeperAiService);
    // params.body is omitted -> line 39 uses params.req.body
    await svc.updateSettings({ req: reqWithBody });
    expect(svc.getSettings({ req: reqWithBody }).daily_limit).toBe(25);

    // createKeeperAiService with resolveDay provided (line 35)
    const svcWithDay = fixture.createService(createKeeperAiService, {
      resolveDay: () => '2026-10-15'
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

  test('enforces evidence map size limit and formats diverse room reference descriptor shapes', () => {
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
