'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { createStateStore, MAX_STATE_BYTES } = require('../lib/keeper-ai/state-store');
const { createReviewContextStore } = require('../lib/keeper-ai/review-context-store');
const { createKeeperAiService } = require('../lib/services/keeper-ai');
const { ERROR_CODES, LIMITS } = require('../lib/keeper-ai/constants');

describe('Keeper AI State, Auth, and Scope Regression Suite', () => {
  let tmpDir;
  let notesDir;
  let mockClockTime;

  const ownerUser = { id: 'usr_owner_reg', role: 'owner', name: 'Owner' };
  const keeperUser = { id: 'usr_keeper_reg', role: 'keeper', name: 'Keeper' };
  const otherKeeper = { id: 'usr_other_reg', role: 'keeper', name: 'Other' };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-ai-regression-'));
    notesDir = path.join(tmpDir, 'notes');
    fs.mkdirSync(notesDir, { recursive: true });
    mockClockTime = 1760529600000;
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  function createMockReq(user, terrariumId = 'primary') {
    return {
      headers: { cookie: `tt_session=${user ? user.id : ''}` },
      query: { terrarium: terrariumId },
      tPaths: {
        terrarium: { id: terrariumId },
        workspaceKey: terrariumId,
        demo: false
      }
    };
  }

  describe('Defect 1 & 2: No stale state writeback and atomic cap increments before dispatch', () => {
    test('deleteKey during countTokens is NOT resurrected and generation after delete fails closed', async () => {
      let resolveCount;
      const countDeferred = new Promise(r => { resolveCount = r; });

      const mockGoogleClient = {
        listModels: jest.fn().mockResolvedValue({
          models: [{ id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', input_token_limit: 1000000, output_token_limit: 8192 }]
        }),
        countTokens: jest.fn().mockImplementation(async ({ beforeRequest }) => {
          beforeRequest();
          await countDeferred;
          return { totalTokens: 100 };
        }),
        generateContent: jest.fn().mockResolvedValue({
          parsedJson: { answer: 'valid', evidence_backed_findings: [] },
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10, thoughtsTokenCount: 0 },
          modelVersion: 'gemini-2.5-flash'
        })
      };

      const diagnosticService = {
        getLatestReport: jest.fn().mockResolvedValue({
          status: 'saved',
          saved_at: '2026-10-15T12:00:00Z',
          scope: { id: 'primary' },
          report: {
            scope: { id: 'primary' },
            sections: [{ key: 'targets', state: 'included', records: [{ label: 'Daytime temperature', min_c: 24, max_c: 28 }] }]
          }
        })
      };

      const ownerReq = createMockReq(ownerUser);
      const keeperReq = createMockReq(keeperUser);

      const svc = createKeeperAiService({
        notesDir,
        diagnosticService,
        googleClient: mockGoogleClient,
        resolveCurrentIdentity: (req) => {
          const cookie = req?.headers?.cookie || '';
          if (cookie.includes(ownerUser.id)) return { user: ownerUser, isOwner: true, isKeeper: true };
          if (cookie.includes(keeperUser.id)) return { user: keeperUser, isOwner: false, isKeeper: true };
          return { authenticated: false };
        },
        resolveCurrentScope: () => ({ canonicalTerrariumId: 'primary', workspaceKey: 'primary' }),
        clock: () => mockClockTime
      });

      // Configure, validate, and enable
      await svc.setKey({ req: ownerReq, body: { key: 'AIzaSyD-valid-key-initial', consent: true } });
      mockClockTime += 35000;
      await svc.listModels({ req: ownerReq });
      await svc.updateSettings({ req: ownerReq, body: { model: 'gemini-2.5-flash' } });

      mockGoogleClient.countTokens.mockResolvedValueOnce({ totalTokens: 100 });
      mockGoogleClient.generateContent.mockResolvedValueOnce({
        parsedJson: {
          answer: 'Configured daytime temperature target is between 24C and 28C.',
          evidence_backed_findings: [{ title: 'Thermal target range', detail: 'Targets are configured with min 24C and max 28C.', evidence_ids: ['ev_targets_1'], review_order: 'Context', confidence: 'High' }],
          missing_limited_evidence: [],
          manual_questions_checks: [],
          approved_source_views: ['ev_targets_1']
        },
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10, thoughtsTokenCount: 0 },
        modelVersion: 'gemini-2.5-flash'
      });
      await svc.runTest({ req: ownerReq });
      await svc.updateSettings({ req: ownerReq, body: { enabled: true } });

      const prep = await svc.prepareReview({
        req: keeperReq,
        query: { terrarium: 'primary' },
        body: { saved_at: '2026-10-15T12:00:00Z', question: 'Initial Q' }
      });

      // Start turn 1: will pause inside countTokens
      mockClockTime += 35000;
      const turnPromise = svc.turnReview({
        req: keeperReq,
        reviewId: prep.review_id,
        body: { consent: true, question: 'Initial Q' }
      });

      // While countTokens is paused, Owner DELETES key
      await svc.deleteKey({ req: ownerReq });

      // Unblock countTokens
      resolveCount();

      // Turn MUST fail closed with CONTEXT_INVALIDATED (409)
      await expect(turnPromise).rejects.toMatchObject({
        code: ERROR_CODES.CONTEXT_INVALIDATED,
        status: 409
      });

      // Verify key on disk was NOT resurrected! Key must be null!
      const status = await svc.getStatus({ req: ownerReq });
      expect(status.configured).toBe(false);
      expect(status.enabled).toBe(false);

      const stateStore = createStateStore({ notesDir });
      const onDisk = stateStore.readState();
      expect(onDisk.key).toBeNull();
      expect(onDisk.key_revision).toBeNull();
    });

    test('runTest failure or concurrent delete never marks validated or resurrects old key', async () => {
      let resolveGen;
      const genDeferred = new Promise(r => { resolveGen = r; });

      const mockGoogleClient = {
        listModels: jest.fn().mockResolvedValue({
          models: [{ id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', input_token_limit: 1000000, output_token_limit: 8192 }]
        }),
        countTokens: jest.fn().mockResolvedValue({ totalTokens: 100 }),
        generateContent: jest.fn().mockImplementation(async ({ beforeRequest }) => {
          beforeRequest();
          await genDeferred;
          return {
            parsedJson: {
              answer: 'Configured daytime temperature target is between 24C and 28C.',
              evidence_backed_findings: [{ title: 'Thermal target range', detail: 'Targets are configured with min 24C and max 28C.', evidence_ids: ['ev_targets_1'], review_order: 'Context', confidence: 'High' }],
              missing_limited_evidence: [],
              manual_questions_checks: [],
              approved_source_views: ['ev_targets_1']
            },
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10, thoughtsTokenCount: 0 },
            modelVersion: 'gemini-2.5-flash'
          };
        })
      };

      const ownerReq = createMockReq(ownerUser);

      const svc = createKeeperAiService({
        notesDir,
        googleClient: mockGoogleClient,
        resolveCurrentIdentity: () => ({ user: ownerUser, isOwner: true, isKeeper: true }),
        resolveCurrentScope: () => ({ canonicalTerrariumId: 'primary', workspaceKey: 'primary' }),
        clock: () => mockClockTime
      });

      await svc.setKey({ req: ownerReq, body: { key: 'AIzaSyD-valid-key-initial', consent: true } });
      mockClockTime += 35000;
      await svc.listModels({ req: ownerReq });
      await svc.updateSettings({ req: ownerReq, body: { model: 'gemini-2.5-flash' } });

      mockClockTime += 35000;
      const testPromise = svc.runTest({ req: ownerReq });

      // Concurrently delete key while generateContent is in flight
      await svc.deleteKey({ req: ownerReq });

      // Unblock generateContent
      resolveGen();

      // runTest MUST fail closed with STATE_MUTATION_CONFLICT (409)
      await expect(testPromise).rejects.toMatchObject({
        code: 'STATE_MUTATION_CONFLICT',
        status: 409
      });

      // Verify validation is false and key remains null on disk
      const stateStore = createStateStore({ notesDir });
      const onDisk = stateStore.readState();
      expect(onDisk.key).toBeNull();
      expect(onDisk.validated_key_revision).toBeNull();
      expect(onDisk.enabled).toBe(false);
    });

    test('catalog 5 HTTP pages increments calls counter by 5 before each page dispatch', async () => {
      const mockGoogleClient = {
        listModels: jest.fn().mockImplementation(async (key, { beforeRequest }) => {
          // Simulate 5 pages calling beforeRequest before each page fetch
          for (let page = 0; page < 5; page++) {
            beforeRequest();
          }
          return {
            models: [
              { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', input_token_limit: 1000000, output_token_limit: 8192 }
            ]
          };
        })
      };

      const ownerReq = createMockReq(ownerUser);
      const svc = createKeeperAiService({
        notesDir,
        googleClient: mockGoogleClient,
        resolveCurrentIdentity: () => ({ user: ownerUser, isOwner: true, isKeeper: true }),
        clock: () => mockClockTime
      });

      await svc.setKey({ req: ownerReq, body: { key: 'AIzaSyD-valid-key-initial', consent: true } });

      mockClockTime += 35000;
      await svc.listModels({ req: ownerReq });

      const stateStore = createStateStore({ notesDir, clock: () => mockClockTime });
      const onDisk = stateStore.readState();
      // Exactly 5 calls incremented on disk!
      expect(onDisk.usage.calls).toBe(5);
    });
  });

  describe('Defect 4: Demo GET /status pure DEFAULT DTO - never reads real state or fs', () => {
    test('demo status returns pure default DTO without reading real state file or secrets', async () => {
      // Create real state on disk with key and settings
      const stateStore = createStateStore({ notesDir, clock: () => mockClockTime });
      stateStore.writeState({
        key: 'secret-key-that-must-never-be-read-by-demo',
        key_revision: 'rev-real',
        model: 'gemini-2.5-flash',
        model_name: 'Gemini 2.5 Flash',
        enabled: true,
        validated_key_revision: 'rev-real',
        validated_model: 'gemini-2.5-flash',
        validated_model_version: '1.0',
        validated_contract: stateStore.validationContract,
        daily_limit: 99,
        config_epoch: 1,
        catalog_models: [],
        catalog_key_revision: null,
        usage: {
          day: '2026-10-15',
          calls: 0,
          prompt_tokens: 0,
          output_tokens: 0,
          thinking_tokens: 0,
          unknown_usage_calls: 0
        }
      });

      const mockFs = {
        ...fs,
        readFileSync: jest.fn().mockImplementation(() => {
          throw new Error('FAIL: Demo mode must NEVER read files from disk!');
        })
      };

      const svc = createKeeperAiService({
        notesDir,
        fs: mockFs,
        clock: () => mockClockTime
      });

      const demoReq = {
        tPaths: { terrarium: { id: 'demo-1' }, demo: true }
      };

      const status = await svc.getStatus({ req: demoReq, demo: true });

      expect(status.demo).toBe(true);
      expect(status.synthetic).toBe(true);
      expect(status.configured).toBe(false);
      expect(status.enabled).toBe(false);
      expect(status.model).toBeNull();
      expect(status.daily_limit).toBe(LIMITS.DEFAULT_DAILY_LIMIT);
      expect(mockFs.readFileSync).not.toHaveBeenCalled();
    });
  });

  describe('Defect 5: Authoritative session and scope post-await checks', () => {
    test('user session revoked or disabled mid-generation fails closed without returning answer', async () => {
      let isSessionActive = true;
      let resolveGen;
      const genDeferred = new Promise(r => { resolveGen = r; });

      const mockGoogleClient = {
        listModels: jest.fn().mockResolvedValue({
          models: [{ id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', input_token_limit: 1000000, output_token_limit: 8192 }]
        }),
        countTokens: jest.fn().mockResolvedValue({ totalTokens: 100 }),
        generateContent: jest.fn().mockImplementation(async ({ beforeRequest }) => {
          beforeRequest();
          await genDeferred;
          return {
            parsedJson: {
              answer: 'leaked answer',
              evidence_backed_findings: [{ title: 'Thermal target range', detail: 'Targets are configured with min 24C and max 28C.', evidence_ids: ['ev_targets_1'], review_order: 'Context', confidence: 'High' }],
              missing_limited_evidence: [],
              manual_questions_checks: [],
              approved_source_views: ['ev_targets_1']
            },
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10, thoughtsTokenCount: 0 },
            modelVersion: 'gemini-2.5-flash'
          };
        })
      };

      const diagnosticService = {
        getLatestReport: jest.fn().mockResolvedValue({
          status: 'saved',
          saved_at: '2026-10-15T12:00:00Z',
          scope: { id: 'primary' },
          report: {
            scope: { id: 'primary' },
            sections: [{ key: 'targets', state: 'included', records: [{ label: 'Daytime temperature', min_c: 24, max_c: 28 }] }]
          }
        })
      };

      const ownerReq = createMockReq(ownerUser);
      const keeperReq = createMockReq(keeperUser);

      const svc = createKeeperAiService({
        notesDir,
        diagnosticService,
        googleClient: mockGoogleClient,
        resolveCurrentIdentity: (req) => {
          if (!isSessionActive) {
            return { authenticated: false, user: { ...keeperUser, disabled: true } };
          }
          const cookie = req?.headers?.cookie || '';
          if (cookie.includes(ownerUser.id)) return { user: ownerUser, isOwner: true, isKeeper: true, authenticated: true };
          return { user: keeperUser, isOwner: false, isKeeper: true, authenticated: true };
        },
        resolveCurrentScope: () => ({ canonicalTerrariumId: 'primary', workspaceKey: 'primary' }),
        clock: () => mockClockTime
      });

      await svc.setKey({ req: ownerReq, body: { key: 'AIzaSyD-valid-key-initial', consent: true } });
      mockClockTime += 35000;
      await svc.listModels({ req: ownerReq });
      await svc.updateSettings({ req: ownerReq, body: { model: 'gemini-2.5-flash' } });

      mockGoogleClient.countTokens.mockResolvedValueOnce({ totalTokens: 100 });
      mockGoogleClient.generateContent.mockResolvedValueOnce({
        parsedJson: {
          answer: 'Configured daytime temperature target is between 24C and 28C.',
          evidence_backed_findings: [{ title: 'Thermal target range', detail: 'Targets are configured with min 24C and max 28C.', evidence_ids: ['ev_targets_1'], review_order: 'Context', confidence: 'High' }],
          missing_limited_evidence: [],
          manual_questions_checks: [],
          approved_source_views: ['ev_targets_1']
        },
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10, thoughtsTokenCount: 0 },
        modelVersion: 'gemini-2.5-flash'
      });
      await svc.runTest({ req: ownerReq });
      await svc.updateSettings({ req: ownerReq, body: { enabled: true } });

      const prep = await svc.prepareReview({
        req: keeperReq,
        query: { terrarium: 'primary' },
        body: { saved_at: '2026-10-15T12:00:00Z', question: 'Q_revoke' }
      });

      mockClockTime += 35000;
      const turnPromise = svc.turnReview({
        req: keeperReq,
        reviewId: prep.review_id,
        body: { consent: true, question: 'Q_revoke' }
      });

      // Revoke session while generateContent is in flight
      isSessionActive = false;
      resolveGen();

      await expect(turnPromise).rejects.toMatchObject({
        code: ERROR_CODES.AUTH_REQUIRED,
        status: 401
      });
    });

    test('scope changed mid-generation fails closed without returning answer', async () => {
      let currentTerrariumId = 'primary';
      let resolveGen;
      const genDeferred = new Promise(r => { resolveGen = r; });

      const mockGoogleClient = {
        listModels: jest.fn().mockResolvedValue({
          models: [{ id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', input_token_limit: 1000000, output_token_limit: 8192 }]
        }),
        countTokens: jest.fn().mockResolvedValue({ totalTokens: 100 }),
        generateContent: jest.fn().mockImplementation(async ({ beforeRequest }) => {
          beforeRequest();
          await genDeferred;
          return {
            parsedJson: {
              answer: 'leaked answer',
              evidence_backed_findings: [{ title: 'Thermal target range', detail: 'Targets are configured with min 24C and max 28C.', evidence_ids: ['ev_targets_1'], review_order: 'Context', confidence: 'High' }],
              missing_limited_evidence: [],
              manual_questions_checks: [],
              approved_source_views: ['ev_targets_1']
            },
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10, thoughtsTokenCount: 0 },
            modelVersion: 'gemini-2.5-flash'
          };
        })
      };

      const diagnosticService = {
        getLatestReport: jest.fn().mockResolvedValue({
          status: 'saved',
          saved_at: '2026-10-15T12:00:00Z',
          scope: { id: 'primary' },
          report: {
            scope: { id: 'primary' },
            sections: [{ key: 'targets', state: 'included', records: [{ label: 'Daytime temperature', min_c: 24, max_c: 28 }] }]
          }
        })
      };

      const ownerReq = createMockReq(ownerUser, 'primary');
      const keeperReq = createMockReq(keeperUser, 'primary');

      const svc = createKeeperAiService({
        notesDir,
        diagnosticService,
        googleClient: mockGoogleClient,
        resolveCurrentIdentity: (req) => {
          const cookie = req?.headers?.cookie || '';
          if (cookie.includes(ownerUser.id)) return { user: ownerUser, isOwner: true, isKeeper: true, authenticated: true };
          return { user: keeperUser, isOwner: false, isKeeper: true, authenticated: true };
        },
        resolveCurrentScope: () => ({ canonicalTerrariumId: currentTerrariumId, workspaceKey: currentTerrariumId }),
        clock: () => mockClockTime
      });

      await svc.setKey({ req: ownerReq, body: { key: 'AIzaSyD-valid-key-initial', consent: true } });
      mockClockTime += 35000;
      await svc.listModels({ req: ownerReq });
      await svc.updateSettings({ req: ownerReq, body: { model: 'gemini-2.5-flash' } });

      mockGoogleClient.countTokens.mockResolvedValueOnce({ totalTokens: 100 });
      mockGoogleClient.generateContent.mockResolvedValueOnce({
        parsedJson: {
          answer: 'Configured daytime temperature target is between 24C and 28C.',
          evidence_backed_findings: [{ title: 'Thermal target range', detail: 'Targets are configured with min 24C and max 28C.', evidence_ids: ['ev_targets_1'], review_order: 'Context', confidence: 'High' }],
          missing_limited_evidence: [],
          manual_questions_checks: [],
          approved_source_views: ['ev_targets_1']
        },
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10, thoughtsTokenCount: 0 },
        modelVersion: 'gemini-2.5-flash'
      });
      await svc.runTest({ req: ownerReq });
      await svc.updateSettings({ req: ownerReq, body: { enabled: true } });

      const prep = await svc.prepareReview({
        req: keeperReq,
        query: { terrarium: 'primary' },
        body: { saved_at: '2026-10-15T12:00:00Z', question: 'Q_scope' }
      });

      mockClockTime += 35000;
      const turnPromise = svc.turnReview({
        req: keeperReq,
        reviewId: prep.review_id,
        body: { consent: true, question: 'Q_scope' }
      });

      // Target scope changes mid-turn
      currentTerrariumId = 'secondary';
      resolveGen();

      await expect(turnPromise).rejects.toMatchObject({
        code: ERROR_CODES.FORBIDDEN,
        status: 403
      });
    });

    test('same owner cannot read another users review context', async () => {
      const diagnosticService = {
        getLatestReport: jest.fn().mockResolvedValue({
          status: 'saved',
          saved_at: '2026-10-15T12:00:00Z',
          scope: { id: 'primary' },
          report: {
            scope: { id: 'primary' },
            sections: [{ key: 'targets', state: 'included', records: [{ label: 'Daytime temperature', min_c: 24, max_c: 28 }] }]
          }
        })
      };

      const ownerReq = createMockReq(ownerUser);
      const keeperReq = createMockReq(keeperUser);

      let currentReqUser = ownerUser;

      const svc = createKeeperAiService({
        notesDir,
        diagnosticService,
        googleClient: {
          listModels: jest.fn().mockResolvedValue({
            models: [{ id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', input_token_limit: 1000000, output_token_limit: 8192 }]
          }),
          countTokens: jest.fn().mockResolvedValue({ totalTokens: 100 }),
          generateContent: jest.fn().mockResolvedValue({
            parsedJson: {
              answer: 'Configured daytime temperature target is between 24C and 28C.',
              evidence_backed_findings: [{ title: 'Thermal target range', detail: 'Targets are configured with min 24C and max 28C.', evidence_ids: ['ev_targets_1'], review_order: 'Context', confidence: 'High' }],
              missing_limited_evidence: [],
              manual_questions_checks: [],
              approved_source_views: ['ev_targets_1']
            },
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10, thoughtsTokenCount: 0 },
            modelVersion: 'gemini-2.5-flash',
            modelVersion: 'gemini-2.5-flash'
          })
        },
        resolveCurrentIdentity: () => ({ user: currentReqUser, isOwner: currentReqUser.role === 'owner', isKeeper: true, authenticated: true }),
        resolveCurrentScope: () => ({ canonicalTerrariumId: 'primary', workspaceKey: 'primary' }),
        clock: () => mockClockTime
      });

      await svc.setKey({ req: ownerReq, body: { key: 'AIzaSyD-valid-key-initial', consent: true } });
      mockClockTime += 35000;
      await svc.listModels({ req: ownerReq });
      await svc.updateSettings({ req: ownerReq, body: { model: 'gemini-2.5-flash' } });
      mockClockTime += 35000;
      await svc.runTest({ req: ownerReq });
      await svc.updateSettings({ req: ownerReq, body: { enabled: true } });

      // Keeper prepares review
      currentReqUser = keeperUser;
      const prep = await svc.prepareReview({
        req: keeperReq,
        query: { terrarium: 'primary' },
        body: { saved_at: '2026-10-15T12:00:00Z', question: 'Q_keeper' }
      });

      // Owner attempts to read evidence from Keeper's review -> 403 FORBIDDEN
      currentReqUser = ownerUser;
      expect(() => svc.getEvidence({
        req: ownerReq,
        reviewId: prep.review_id,
        evidenceId: 'ev_targets_1'
      })).toThrow(expect.objectContaining({
        code: ERROR_CODES.FORBIDDEN,
        status: 403
      }));
    });
  });

  describe('Defect 7: State strict schema and fail-closed validation', () => {
    test('corrupt state file fails closed and is never wiped', () => {
      const authDir = path.join(notesDir, 'auth');
      fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
      const stateFile = path.join(authDir, 'keeper-ai-state.json');
      fs.writeFileSync(stateFile, '{"key": 12345}', { mode: 0o600 }); // invalid key type

      const store = createStateStore({ notesDir });
      expect(() => store.readState()).toThrow('STATE_CORRUPT');

      // The corrupt file was NOT wiped!
      expect(fs.readFileSync(stateFile, 'utf8')).toBe('{"key": 12345}');
    });

    test('state file exceeding 64KB fails closed', () => {
      const authDir = path.join(notesDir, 'auth');
      fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
      const stateFile = path.join(authDir, 'keeper-ai-state.json');
      fs.writeFileSync(stateFile, ' '.repeat(MAX_STATE_BYTES + 10), { mode: 0o600 });

      const store = createStateStore({ notesDir });
      expect(() => store.readState()).toThrow('STATE_FILE_TOO_LARGE');
    });

    test('hard-linked state file is rejected', () => {
      const authDir = path.join(notesDir, 'auth');
      fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
      const stateFile = path.join(authDir, 'keeper-ai-state.json');
      fs.writeFileSync(stateFile, '{}', { mode: 0o600 });

      const hardlinkFile = path.join(authDir, 'hardlink.json');
      fs.linkSync(stateFile, hardlinkFile);

      const store = createStateStore({ notesDir });
      expect(() => store.readState()).toThrow('STATE_PATH_UNSAFE');
    });
  });

  describe('Defect 10 & 11: Context store races, caller ID checks, and byte capacity', () => {
    test('wrong caller lookup does NOT refresh context last_active_at', () => {
      const store = createReviewContextStore({ clock: () => mockClockTime });
      const { reviewId, context } = store.createContext({
        terrariumId: 'primary',
        savedAt: '2026-10-15',
        snapshotId: 's1',
        accountId: 'user-a',
        keyRevision: 'r1',
        model: 'm1',
        preparedQuestion: 'q',
        manifest: {},
        evidenceMap: new Map(),
        projectionText: 'p'
      });

      const initialActive = context.last_active_at;
      mockClockTime += 10000;

      // Lookup with different callerId
      const retrievedOther = store.getContext(reviewId, { callerId: 'user-b' });
      expect(retrievedOther).toBeNull();
      expect(context.last_active_at).toBe(initialActive);

      // Lookup with matching callerId
      const retrievedOwner = store.getContext(reviewId, { callerId: 'user-a' });
      expect(retrievedOwner.last_active_at).toBe(mockClockTime);
    });

    test('revocation erases held history and clears map', () => {
      const store = createReviewContextStore({ clock: () => mockClockTime });
      const evidence = new Map([['ev1', { id: 'ev1', label: 'L', value: 'V', section: 'S' }]]);
      const { reviewId, context } = store.createContext({
        terrariumId: 'primary',
        savedAt: '2026-10-15',
        snapshotId: 's1',
        accountId: 'user-a',
        keyRevision: 'r1',
        model: 'm1',
        preparedQuestion: 'q',
        manifest: {},
        evidenceMap: evidence,
        projectionText: 'secret projection'
      });

      context.history.push({ role: 'user', text: 'question' });
      expect(context.history).toHaveLength(1);

      store.revokeAll();

      expect(store.size()).toBe(0);
      expect(context.revoked).toBe(true);
      expect(context.invalidated).toBe(true);
      expect(context.history).toHaveLength(0);
      expect(context.projection_text).toBe('');
      expect(context.evidence_map.size).toBe(0);
    });

    test('assertCanAppendHistory rejects history growth if budget exceeded before commit', () => {
      const store = createReviewContextStore({ clock: () => mockClockTime, maxBytes: 3000 });
      const { context } = store.createContext({
        terrariumId: 'primary',
        savedAt: '2026-10-15',
        snapshotId: 's1',
        accountId: 'user-a',
        keyRevision: 'r1',
        model: 'm1',
        preparedQuestion: 'q',
        manifest: {},
        evidenceMap: new Map(),
        projectionText: 'p'
      });

      const hugeTurns = [
        { role: 'user', text: 'x'.repeat(2000) }
      ];

      expect(() => store.assertCanAppendHistory(context, hugeTurns)).toThrow(/capacity exceeded/);
    });
  });

  describe('Defect 13: Cooldown on first outbound dispatch only', () => {
    test('cooldown applies to subsequent manual operations but NOT between internal count and generate', async () => {
      let callCount = 0;
      const mockGoogleClient = {
        listModels: jest.fn().mockResolvedValue({
          models: [{ id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', input_token_limit: 1000000, output_token_limit: 8192 }]
        }),
        countTokens: jest.fn().mockImplementation(async ({ beforeRequest }) => {
          beforeRequest();
          callCount++;
          return { totalTokens: 100 };
        }),
        generateContent: jest.fn().mockImplementation(async ({ beforeRequest }) => {
          // Immediately called inside same turn: must NOT be blocked by cooldown!
          beforeRequest();
          callCount++;
          return {
            parsedJson: {
              answer: 'Configured daytime temperature target is between 24C and 28C.',
              evidence_backed_findings: [{ title: 'Thermal target range', detail: 'Targets are configured with min 24C and max 28C.', evidence_ids: ['ev_targets_1'], review_order: 'Context', confidence: 'High' }],
              missing_limited_evidence: [],
              manual_questions_checks: [],
              approved_source_views: ['ev_targets_1']
            },
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10, thoughtsTokenCount: 0 },
            modelVersion: 'gemini-2.5-flash'
          };
        })
      };

      const diagnosticService = {
        getLatestReport: jest.fn().mockResolvedValue({
          status: 'saved',
          saved_at: '2026-10-15T12:00:00Z',
          scope: { id: 'primary' },
          report: {
            scope: { id: 'primary' },
            sections: [{ key: 'targets', state: 'included', records: [{ label: 'Daytime temperature', min_c: 24, max_c: 28 }] }]
          }
        })
      };

      const ownerReq = createMockReq(ownerUser);
      const keeperReq = createMockReq(keeperUser);

      const svc = createKeeperAiService({
        notesDir,
        diagnosticService,
        googleClient: mockGoogleClient,
        resolveCurrentIdentity: (req) => {
          const cookie = req?.headers?.cookie || '';
          if (cookie.includes(ownerUser.id)) return { user: ownerUser, isOwner: true, isKeeper: true, authenticated: true };
          return { user: keeperUser, isOwner: false, isKeeper: true, authenticated: true };
        },
        resolveCurrentScope: () => ({ canonicalTerrariumId: 'primary', workspaceKey: 'primary' }),
        clock: () => mockClockTime
      });

      await svc.setKey({ req: ownerReq, body: { key: 'AIzaSyD-valid-key-initial', consent: true } });
      mockClockTime += 35000;
      await svc.listModels({ req: ownerReq });
      await svc.updateSettings({ req: ownerReq, body: { model: 'gemini-2.5-flash' } });

      mockClockTime += 35000;
      await svc.runTest({ req: ownerReq });
      await svc.updateSettings({ req: ownerReq, body: { enabled: true } });

      const prep = await svc.prepareReview({
        req: keeperReq,
        query: { terrarium: 'primary' },
        body: { saved_at: '2026-10-15T12:00:00Z', question: 'Q_cd' }
      });

      mockClockTime += 35000;
      const turnRes = await svc.turnReview({
        req: keeperReq,
        reviewId: prep.review_id,
        body: { consent: true, question: 'Q_cd' }
      });

      // Internal countTokens + generateContent both executed successfully
      expect(turnRes.response.answer).toBe('Configured daytime temperature target is between 24C and 28C.');

      // Next manual turn within 30s is blocked by cooldown
      mockClockTime += 5000;
      await expect(svc.turnReview({
        req: keeperReq,
        reviewId: prep.review_id,
        body: { consent: true, question: 'Q_cd2' }
      })).rejects.toMatchObject({
        code: ERROR_CODES.COOLDOWN_ACTIVE,
        status: 429
      });
    });
  });
});
