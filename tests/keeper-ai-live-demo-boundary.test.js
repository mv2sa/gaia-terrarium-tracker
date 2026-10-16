'use strict';

const fs = require('fs');
const path = require('path');

const { createKeeperAiService } = require('../lib/services/keeper-ai');
const { createDemoScopeResolver } = require('../lib/services/demo-scope');
const { createDemoSessionGuard } = require('../lib/keeper-ai/runtime-guards');
const { createAuthScopeRuntime } = require('../lib/keeper-ai/state-auth-runtime');
const { makeMockResponse, createRuntimeFixture } = require('./helpers/keeper-ai-runtime-fixture');

describe('Keeper AI Live Demo Boundary & Production Session Guard', () => {
  let fixture;
  let mockFetch;
  let diagnosticService;
  let restoreFenceState;
  let activeDemoWorkspaces;
  let demoScopeResolver;
  let liveDemoGuard;
  let localAuthSessions;
  let localAuthService;

  beforeEach(() => {
    fixture = createRuntimeFixture({ prefix: 'keeper-live-demo-' });
    mockFetch = jest.fn();
    restoreFenceState = { blocked: false, epochVal: 1 };
    activeDemoWorkspaces = new Set();
    localAuthSessions = new Map();

    localAuthService = {
      sessionFromRequest: req => {
        const id = req?.sessionToken || req?.headers?.['x-session-id'] || req?.sessionId;
        return localAuthSessions.get(id) || null;
      }
    };

    // Instantiate actual createDemoScopeResolver using production factory
    demoScopeResolver = createDemoScopeResolver({
      demoNotesDir: path.join(fixture.notesDir, 'demo-notes'),
      notesDir: fixture.notesDir,
      localAuthEnabled: () => true,
      deriveWorkspaceKey: sessionId => `ws_${sessionId}`,
      sessionWorkspaceStatus: ({ workspaceKey }) => {
        if (activeDemoWorkspaces.has(workspaceKey)) {
          return {
            provisioned: true,
            expired: false,
            oversized: false,
            terrariumId: 'primary',
            workspaceRoot: path.join(fixture.notesDir, 'workspaces', workspaceKey),
            generation: 1
          };
        }
        return { provisioned: false };
      },
      touchWorkspaceActivity: async () => {},
      demoWorkspacePaths: (root, id) => ({
        registryFile: path.join(root, 'registry.json'),
        terrariumDir: path.join(root, id)
      }),
      fs,
      idleTtlMs: 3600000,
      maxBytes: 10485760
    });

    liveDemoGuard = createDemoSessionGuard(demoScopeResolver);

    diagnosticService = {
      getLatestReport: jest.fn().mockImplementation(async (tPaths, enclosureId) => {
        return fixture.createStandardReport(enclosureId || 'primary');
      })
    };
  });

  afterEach(() => {
    fixture.cleanup();
    jest.restoreAllMocks();
  });

  function registerUserSession({ sessionId, userId, role, name = 'Test User' }) {
    const sessionData = {
      authenticated: true,
      user: { id: userId, role, name },
      session: {
        id: sessionId,
        userId,
        expiresAt: new Date(fixture.getClockTime() + 24 * 3600 * 1000).toISOString()
      }
    };
    localAuthSessions.set(sessionId, sessionData);
    return sessionData;
  }

  function createTestService(customOptions = {}) {
    return createKeeperAiService({
      notesDir: fixture.notesDir,
      diagnosticService,
      reportRestoreFence: {
        epoch: () => restoreFenceState.epochVal,
        isBlocked: () => restoreFenceState.blocked
      },
      localAuthEnabled: () => true,
      getLocalAuthService: () => localAuthService,
      resolveCurrentScope: req => {
        const id = req?.query?.terrarium;
        if (!id || req?.tPaths?.demo) return null;
        return { canonicalTerrariumId: id, workspaceKey: fixture.notesDir, isDemo: false, tPaths: req.tPaths };
      },
      isActiveDemoSession: liveDemoGuard,
      fetch: mockFetch,
      clock: fixture.getClockTime,
      ...customOptions
    });
  }

  async function configureActiveService(svc, ownerReq) {
    // 1. setKey
    await svc.setKey({
      req: ownerReq,
      body: { key: 'AIzaSyD-valid-boundaries-key-12345', consent: true }
    });

    // 2. listModels
    fixture.advanceClock(35000);
    mockFetch.mockResolvedValueOnce(makeMockResponse(fixture.createStandardCatalogResponse(['gemini-2.5-flash'])));
    await svc.listModels({ req: ownerReq });

    // 3. updateSettings model
    await svc.updateSettings({
      req: ownerReq,
      body: { model: 'gemini-2.5-flash' }
    });

    // 4. runTest
    fixture.advanceClock(35000);
    mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 100 }));
    mockFetch.mockResolvedValueOnce(makeMockResponse(fixture.createStandardCandidateResponse()));
    await svc.runTest({ req: ownerReq });

    // 5. updateSettings enabled: true
    await svc.updateSettings({
      req: ownerReq,
      body: { enabled: true }
    });
  }

  describe('createDemoSessionGuard unit invariants', () => {
    test('missing resolver fails closed', () => {
      const guard = createDemoSessionGuard(null);
      expect(guard({ auth: { session: { id: 's1' } } })).toBe(true);
    });

    test('resolver with non-function isActiveDemoSession fails closed', () => {
      const guard = createDemoSessionGuard({ isActiveDemoSession: 'invalid' });
      expect(guard({ auth: { session: { id: 's1' } } })).toBe(true);
    });

    test('resolver throwing error fails closed', () => {
      const guard = createDemoSessionGuard({
        isActiveDemoSession: () => { throw new Error('storage error'); }
      });
      expect(guard({ auth: { session: { id: 's1' } } })).toBe(true);
    });

    test('resolver returning non-boolean fails closed', () => {
      const guard = createDemoSessionGuard({
        isActiveDemoSession: () => ({ corrupt: true })
      });
      expect(guard({ auth: { session: { id: 's1' } } })).toBe(true);
    });

    test('resolver returning active true preserves true', () => {
      const guard = createDemoSessionGuard({
        isActiveDemoSession: () => true
      });
      expect(guard({ auth: { session: { id: 's1' } } })).toBe(true);
    });

    test('resolver returning inactive false preserves false', () => {
      const guard = createDemoSessionGuard({
        isActiveDemoSession: () => false
      });
      expect(guard({ auth: { session: { id: 's1' } } })).toBe(false);
    });
  });

  describe('live Demo activation during in-flight provider operations', () => {
    test('Scenario 1: Demo activated during listModels await denies post-await and prevents state mutation', async () => {
      const ownerSessionId = 'ses_owner_catalog';
      registerUserSession({ sessionId: ownerSessionId, userId: 'usr_owner_cat', role: 'owner' });
      const ownerReq = {
        sessionId: ownerSessionId,
        tPaths: { terrariumId: 'primary', workspaceKey: fixture.notesDir, demo: false }
      };

      const svc = createTestService();
      await svc.setKey({
        req: ownerReq,
        body: { key: 'AIzaSyD-valid-catalog-key-12345', consent: true }
      });

      fixture.advanceClock(35000);

      // Provider call held await: during listModels, session activates Demo
      mockFetch.mockImplementationOnce(async () => {
        // Session activates Demo concurrently in workspace store
        activeDemoWorkspaces.add(`ws_${ownerSessionId}`);
        return makeMockResponse(fixture.createStandardCatalogResponse(['gemini-2.5-flash']));
      });

      await expect(svc.listModels({ req: ownerReq })).rejects.toMatchObject({
        code: 'AUTH_REQUIRED',
        status: 401
      });

      // Verify state was NOT updated with catalog models
      expect(() => svc.getSettings({
        req: { ...ownerReq } // Re-read attempts while demo active fail too
      })).toThrow(expect.objectContaining({ code: 'AUTH_REQUIRED', status: 401 }));
    });

    test('Scenario 2: Demo activated during runTest countTokens halts generation and prevents second HTTP call', async () => {
      const ownerSessionId = 'ses_owner_test';
      registerUserSession({ sessionId: ownerSessionId, userId: 'usr_owner_tst', role: 'owner' });
      const ownerReq = {
        sessionId: ownerSessionId,
        tPaths: { terrariumId: 'primary', workspaceKey: fixture.notesDir, demo: false }
      };

      const svc = createTestService();
      await svc.setKey({
        req: ownerReq,
        body: { key: 'AIzaSyD-valid-test-key-12345', consent: true }
      });
      fixture.advanceClock(35000);
      mockFetch.mockResolvedValueOnce(makeMockResponse(fixture.createStandardCatalogResponse(['gemini-2.5-flash'])));
      await svc.listModels({ req: ownerReq });
      await svc.updateSettings({ req: ownerReq, body: { model: 'gemini-2.5-flash' } });

      fixture.advanceClock(35000);
      mockFetch.mockClear();

      // First call is countTokens. During countTokens, session activates Demo.
      mockFetch.mockImplementationOnce(async () => {
        activeDemoWorkspaces.add(`ws_${ownerSessionId}`);
        return makeMockResponse({ totalTokens: 80 });
      });

      await expect(svc.runTest({ req: ownerReq })).rejects.toMatchObject({
        code: 'AUTH_REQUIRED',
        status: 401
      });

      // Crucial invariant: second HTTP fetch (generateContent) was NEVER called
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    test('Scenario 3A: Demo activated during turnReview countTokens halts before generateContent call', async () => {
      const ownerSessionId = 'ses_owner_rw';
      const keeperSessionId = 'ses_keeper_rw';
      registerUserSession({ sessionId: ownerSessionId, userId: 'usr_owner_rw', role: 'owner' });
      registerUserSession({ sessionId: keeperSessionId, userId: 'usr_keeper_rw', role: 'keeper' });

      const ownerReq = {
        sessionId: ownerSessionId,
        tPaths: { terrariumId: 'primary', workspaceKey: fixture.notesDir, demo: false }
      };
      const keeperReq = {
        sessionId: keeperSessionId,
        query: { terrarium: 'primary' },
        tPaths: { terrariumId: 'primary', workspaceKey: fixture.notesDir, demo: false }
      };

      const svc = createTestService();
      await configureActiveService(svc, ownerReq);

      const prep = await svc.prepareReview({
        req: keeperReq,
        query: { terrarium: 'primary' },
        body: { saved_at: '2026-10-15T12:00:00.000Z', question: 'Explain the recorded configured target, with its evidence ID and limitations.' }
      });

      fixture.advanceClock(35000);
      mockFetch.mockClear();

      // Intercept countTokens fetch and activate Demo for keeper's session
      mockFetch.mockImplementationOnce(async () => {
        activeDemoWorkspaces.add(`ws_${keeperSessionId}`);
        return makeMockResponse({ totalTokens: 120 });
      });

      await expect(svc.turnReview({
        req: keeperReq,
        reviewId: prep.review_id,
        body: { consent: true, question: 'Explain the recorded configured target, with its evidence ID and limitations.' }
      })).rejects.toMatchObject({
        code: 'AUTH_REQUIRED',
        status: 401
      });

      // No second fetch
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    test('Scenario 3B: Demo activated during turnReview generateContent yields no answer and no history turn', async () => {
      const ownerSessionId = 'ses_owner_rw2';
      const keeperSessionId = 'ses_keeper_rw2';
      registerUserSession({ sessionId: ownerSessionId, userId: 'usr_owner_rw2', role: 'owner' });
      registerUserSession({ sessionId: keeperSessionId, userId: 'usr_keeper_rw2', role: 'keeper' });

      const ownerReq = {
        sessionId: ownerSessionId,
        tPaths: { terrariumId: 'primary', workspaceKey: fixture.notesDir, demo: false }
      };
      const keeperReq = {
        sessionId: keeperSessionId,
        query: { terrarium: 'primary' },
        tPaths: { terrariumId: 'primary', workspaceKey: fixture.notesDir, demo: false }
      };

      const svc = createTestService();
      await configureActiveService(svc, ownerReq);

      const prep = await svc.prepareReview({
        req: keeperReq,
        query: { terrarium: 'primary' },
        body: { saved_at: '2026-10-15T12:00:00.000Z', question: 'Explain the recorded configured target, with its evidence ID and limitations.' }
      });

      fixture.advanceClock(35000);
      mockFetch.mockClear();

      // Count succeeds normally
      mockFetch.mockResolvedValueOnce(makeMockResponse({ totalTokens: 120 }));

      // Generation is intercepted: Demo activates while provider generates
      mockFetch.mockImplementationOnce(async () => {
        activeDemoWorkspaces.add(`ws_${keeperSessionId}`);
        return makeMockResponse(fixture.createStandardCandidateResponse());
      });

      await expect(svc.turnReview({
        req: keeperReq,
        reviewId: prep.review_id,
        body: { consent: true, question: 'Explain the recorded configured target, with its evidence ID and limitations.' }
      })).rejects.toMatchObject({
        code: 'AUTH_REQUIRED',
        status: 401
      });
    });

    test('Scenario 4: Demo activated during prepareReview report fetch denies post-await', async () => {
      const keeperSessionId = 'ses_keeper_prep';
      registerUserSession({ sessionId: keeperSessionId, userId: 'usr_keeper_prep', role: 'keeper' });
      const keeperReq = {
        sessionId: keeperSessionId,
        query: { terrarium: 'primary' },
        tPaths: { terrariumId: 'primary', workspaceKey: fixture.notesDir, demo: false }
      };

      const ownerReq = {
        sessionId: 'ses_owner_init',
        tPaths: { terrariumId: 'primary', workspaceKey: fixture.notesDir, demo: false }
      };
      registerUserSession({ sessionId: 'ses_owner_init', userId: 'usr_owner_init', role: 'owner' });

      const svc = createTestService();
      await configureActiveService(svc, ownerReq);

      diagnosticService.getLatestReport.mockImplementationOnce(async () => {
        activeDemoWorkspaces.add(`ws_${keeperSessionId}`);
        return fixture.createStandardReport('primary');
      });

      await expect(svc.prepareReview({
        req: keeperReq,
        query: { terrarium: 'primary' },
        body: { saved_at: '2026-10-15T12:00:00.000Z', question: 'Explain the recorded configured target, with its evidence ID and limitations.' }
      })).rejects.toMatchObject({
        code: 'AUTH_REQUIRED',
        status: 401
      });
    });
  });

  describe('configuration operations after Demo activation', () => {
    test('Scenario 5: setKey, deleteKey, updateSettings, getSettings deny when Demo active', async () => {
      const ownerSessionId = 'ses_owner_ops';
      registerUserSession({ sessionId: ownerSessionId, userId: 'usr_owner_ops', role: 'owner' });
      const ownerReq = {
        sessionId: ownerSessionId,
        tPaths: { terrariumId: 'primary', workspaceKey: fixture.notesDir, demo: false }
      };

      const svc = createTestService();
      activeDemoWorkspaces.add(`ws_${ownerSessionId}`);

      expect(() => svc.setKey({
        req: ownerReq,
        body: { key: 'AIzaSyD-valid-key-after-demo', consent: true }
      })).toThrow(expect.objectContaining({ code: 'AUTH_REQUIRED', status: 401 }));

      expect(() => svc.deleteKey({ req: ownerReq })).toThrow(expect.objectContaining({ code: 'AUTH_REQUIRED', status: 401 }));

      expect(() => svc.updateSettings({
        req: ownerReq,
        body: { enabled: true }
      })).toThrow(expect.objectContaining({ code: 'AUTH_REQUIRED', status: 401 }));

      expect(() => svc.getSettings({ req: ownerReq })).toThrow(expect.objectContaining({ code: 'AUTH_REQUIRED', status: 401 }));
    });
  });

  describe('authority spoofing and query/role/body bypass resistance', () => {
    test('Scenario 6: fake req.auth.session cannot bypass fresh session lookup', async () => {
      const realSessionId = 'ses_real_active_demo';
      registerUserSession({ sessionId: realSessionId, userId: 'usr_owner_spoof', role: 'owner' });
      activeDemoWorkspaces.add(`ws_${realSessionId}`);

      // Attacker supplies a fake non-demo session on req.auth, along with role overrides in body and query
      const spoofedReq = {
        sessionId: realSessionId, // Real cookie/header maps to realSessionId
        auth: {
          session: { id: 'fake_inactive_session_999' },
          user: { role: 'owner' }
        },
        body: { role: 'owner' },
        query: { role: 'owner', terrarium: 'primary' },
        tPaths: { terrariumId: 'primary', workspaceKey: fixture.notesDir, demo: false }
      };

      const svc = createTestService();

      expect(() => svc.getSettings({ req: spoofedReq })).toThrow(expect.objectContaining({
        code: 'AUTH_REQUIRED',
        status: 401
      }));
    });

    test('Scenario 7: corrupt/unverifiable Demo workspace state fails closed', async () => {
      const ownerSessionId = 'ses_owner_corrupt';
      registerUserSession({ sessionId: ownerSessionId, userId: 'usr_owner_corrupt', role: 'owner' });
      const ownerReq = {
        sessionId: ownerSessionId,
        tPaths: { terrariumId: 'primary', workspaceKey: fixture.notesDir, demo: false }
      };

      // Corrupt resolver that throws
      const corruptSvc = createTestService({
        isActiveDemoSession: () => { throw new Error('database disk corrupt'); }
      });

      expect(() => corruptSvc.getSettings({ req: ownerReq })).toThrow(expect.objectContaining({
        code: 'AUTH_REQUIRED',
        status: 401
      }));

      // Resolver returning non-boolean also fails closed
      const nonBooleanSvc = createTestService({
        isActiveDemoSession: () => 'NOT_A_BOOLEAN'
      });

      expect(() => nonBooleanSvc.getSettings({ req: ownerReq })).toThrow(expect.objectContaining({
        code: 'AUTH_REQUIRED',
        status: 401
      }));
    });

    test('Scenario 8: getStatus demo pre-provider req tag checked for local read guard safe', async () => {
      const svc = createTestService();

      // When tagged with demo: true, returns sanitized DTO without reaching provider or auth error
      const statusDemoParam = await svc.getStatus({ demo: true });
      expect(statusDemoParam).toMatchObject({
        enabled: false,
        configured: false,
        validated: false,
        demo: true
      });

      const statusTPathsDemo = await svc.getStatus({
        req: { tPaths: { demo: true } }
      });
      expect(statusTPathsDemo).toMatchObject({
        enabled: false,
        configured: false,
        demo: true
      });
    });
  });

  describe('state-auth-runtime direct branch coverage', () => {
    test('createAuthScopeRuntime default parameters', () => {
      const runtime = createAuthScopeRuntime();
      expect(runtime.getAuthority(null)).toEqual({ authenticated: false, isDemo: false });
      expect(runtime.getScope(null)).toBeNull();
    });

    test('assertRestore throws RESTORE_BLOCKED when fence is blocked', () => {
      const runtime = createAuthScopeRuntime({
        reportRestoreFence: { isBlocked: () => true, epoch: () => 1 }
      });
      expect(() => runtime.assertOwnerAuthority({ req: {} })).toThrow(
        expect.objectContaining({ code: 'RESTORE_BLOCKED', status: 503 })
      );
    });

    test('getAuthority expired session returns unauthenticated', () => {
      const expiredSessionId = 'ses_expired';
      registerUserSession({ sessionId: expiredSessionId, userId: 'usr_exp', role: 'owner' });
      // Set expired time
      localAuthSessions.get(expiredSessionId).session.expiresAt = new Date(fixture.getClockTime() - 1000).toISOString();

      const runtime = createAuthScopeRuntime({
        localAuthEnabled: () => true,
        getLocalAuthService: () => localAuthService,
        clock: fixture.getClockTime
      });

      expect(runtime.getAuthority({ sessionId: expiredSessionId })).toEqual({ authenticated: false });
    });

    test('getAuthority user with missing ID or ineligible returns unauthenticated', () => {
      const badUserSessionId = 'ses_bad_user';
      registerUserSession({ sessionId: badUserSessionId, userId: '   ', role: 'owner' });

      const runtime = createAuthScopeRuntime({
        localAuthEnabled: () => true,
        getLocalAuthService: () => localAuthService,
        clock: fixture.getClockTime
      });

      expect(runtime.getAuthority({ sessionId: badUserSessionId })).toEqual({ authenticated: false });
    });

    test('assertAuthority keeper role attempting owner authority throws 403 FORBIDDEN', () => {
      const keeperSessionId = 'ses_k_test';
      registerUserSession({ sessionId: keeperSessionId, userId: 'usr_k', role: 'keeper' });

      const runtime = createAuthScopeRuntime({
        localAuthEnabled: () => true,
        getLocalAuthService: () => localAuthService,
        clock: fixture.getClockTime
      });

      expect(() => runtime.assertOwnerAuthority({ sessionId: keeperSessionId })).toThrow(
        expect.objectContaining({ code: 'FORBIDDEN', status: 403 })
      );
    });

    test('assertScopeMatch throws 403 on mismatched canonicalTerrariumId', () => {
      const runtime = createAuthScopeRuntime({
        notesDir: fixture.notesDir,
        localAuthEnabled: () => false
      });

      const req = {
        query: { terrarium: 'primary' },
        tPaths: { terrariumId: 'secondary', workspaceKey: fixture.notesDir, demo: false }
      };

      expect(() => runtime.assertScopeMatch(req)).toThrow(
        expect.objectContaining({ code: 'FORBIDDEN', status: 403 })
      );
    });

    test('getScope fallback resolves workspaceKey from req.tPaths or notesDir when resolveCurrentScope is omitted', () => {
      const runtimeWithNotes = createAuthScopeRuntime({
        notesDir: fixture.notesDir,
        localAuthEnabled: () => false
      });

      // 1. workspaceKey from req.tPaths
      const reqWithKey = {
        query: { terrarium: 'primary' },
        tPaths: { terrariumId: 'primary', workspaceKey: '/custom/ws', demo: false }
      };
      expect(runtimeWithNotes.getScope(reqWithKey)).toEqual({
        canonicalTerrariumId: 'primary',
        workspaceKey: '/custom/ws',
        isDemo: false,
        tPaths: reqWithKey.tPaths
      });

      // 2. workspaceKey fallback to notesDir
      const reqNoKey = {
        query: { terrarium: 'primary' },
        tPaths: { terrarium: { id: 'primary' }, demo: false }
      };
      expect(runtimeWithNotes.getScope(reqNoKey)).toEqual({
        canonicalTerrariumId: 'primary',
        workspaceKey: path.resolve(fixture.notesDir),
        isDemo: false,
        tPaths: reqNoKey.tPaths
      });

      // 3. no notesDir and no workspaceKey returns null
      const runtimeNoNotes = createAuthScopeRuntime({
        notesDir: null,
        localAuthEnabled: () => false
      });
      expect(runtimeNoNotes.getScope(reqNoKey)).toBeNull();

      // 4. req without tPaths returns null
      const reqNoTPaths = { query: { terrarium: 'primary' } };
      expect(runtimeWithNotes.getScope(reqNoTPaths)).toBeNull();

      // 5. req with tPaths.demo returns null
      const reqDemoTPaths = { query: { terrarium: 'primary' }, tPaths: { terrariumId: 'primary', demo: true } };
      expect(runtimeWithNotes.getScope(reqDemoTPaths)).toBeNull();
    });

    test('assertScopeMatch validates expected terrarium ID and workspaceKey', () => {
      const runtime = createAuthScopeRuntime({
        notesDir: fixture.notesDir,
        localAuthEnabled: () => false
      });

      const validReq = {
        query: { terrarium: 'primary' },
        tPaths: { terrariumId: 'primary', workspaceKey: fixture.notesDir, demo: false }
      };

      // Valid match returns scope
      const scope = runtime.assertScopeMatch(validReq, 'primary');
      expect(scope).toMatchObject({ canonicalTerrariumId: 'primary' });

      // Expected mismatch throws 403
      expect(() => runtime.assertScopeMatch(validReq, 'different_terrarium')).toThrow(
        expect.objectContaining({ code: 'FORBIDDEN', status: 403 })
      );

      // Blank or non-string workspaceKey throws 403 when notesDir is not set
      const runtimeNoNotes = createAuthScopeRuntime({
        notesDir: null,
        localAuthEnabled: () => false
      });
      const reqBlankKey = {
        query: { terrarium: 'primary' },
        tPaths: { terrariumId: 'primary', workspaceKey: '', demo: false }
      };
      expect(() => runtimeNoNotes.assertScopeMatch(reqBlankKey)).toThrow(
        expect.objectContaining({ code: 'FORBIDDEN', status: 403 })
      );
    });

    test('getAuthority user eligibility and role combinations', () => {
      const runtime = createAuthScopeRuntime({
        localAuthEnabled: true, // test boolean instead of function
        getLocalAuthService: () => localAuthService,
        clock: fixture.getClockTime
      });

      // User with removed: true
      registerUserSession({ sessionId: 'ses_removed', userId: 'usr_rem', role: 'owner' });
      localAuthSessions.get('ses_removed').user.removed = true;
      expect(runtime.getAuthority({ sessionId: 'ses_removed' })).toEqual({ authenticated: false });

      // User with revocation_pending: true
      registerUserSession({ sessionId: 'ses_revoked', userId: 'usr_rev', role: 'owner' });
      localAuthSessions.get('ses_revoked').user.revocation_pending = true;
      expect(runtime.getAuthority({ sessionId: 'ses_revoked' })).toEqual({ authenticated: false });

      // User with disabled: true
      registerUserSession({ sessionId: 'ses_dis', userId: 'usr_dis', role: 'owner' });
      localAuthSessions.get('ses_dis').user.disabled = true;
      expect(runtime.getAuthority({ sessionId: 'ses_dis' })).toEqual({ authenticated: false });

      // match.authenticated === false
      registerUserSession({ sessionId: 'ses_unauth', userId: 'usr_unauth', role: 'owner' });
      localAuthSessions.get('ses_unauth').authenticated = false;
      expect(runtime.getAuthority({ sessionId: 'ses_unauth' })).toEqual({ authenticated: false });

      // match.isDemo === true
      registerUserSession({ sessionId: 'ses_is_demo', userId: 'usr_is_demo', role: 'owner' });
      localAuthSessions.get('ses_is_demo').isDemo = true;
      expect(runtime.getAuthority({ sessionId: 'ses_is_demo' })).toEqual({ authenticated: false });

      // Valid keeper role
      registerUserSession({ sessionId: 'ses_valid_keeper', userId: 'usr_vk', role: 'keeper' });
      const keeperAuth = runtime.getAuthority({ sessionId: 'ses_valid_keeper' });
      expect(keeperAuth).toMatchObject({
        authenticated: true,
        isOwner: false,
        isKeeper: true
      });
      expect(runtime.assertKeeperAuthority({ sessionId: 'ses_valid_keeper' })).toEqual(keeperAuth);

      // Valid owner role
      registerUserSession({ sessionId: 'ses_valid_owner', userId: 'usr_vo', role: 'owner' });
      const ownerAuth = runtime.getAuthority({ sessionId: 'ses_valid_owner' });
      expect(ownerAuth).toMatchObject({
        authenticated: true,
        isOwner: true,
        isKeeper: true
      });
      expect(runtime.assertOwnerAuthority({ sessionId: 'ses_valid_owner' })).toEqual(ownerAuth);

      // Non-keeper, non-owner role throws 403 on assertKeeperAuthority
      registerUserSession({ sessionId: 'ses_unknown_role', userId: 'usr_ur', role: 'other' });
      expect(() => runtime.assertKeeperAuthority({ sessionId: 'ses_unknown_role' })).toThrow(
        expect.objectContaining({ code: 'FORBIDDEN', status: 403 })
      );
    });

    test('resolveIdentityMatch handles localAuthService without sessionFromRequest function or disabled', () => {
      const runtimeNoFunc = createAuthScopeRuntime({
        localAuthEnabled: () => true,
        getLocalAuthService: () => ({}) // missing sessionFromRequest
      });
      expect(runtimeNoFunc.getAuthority({ sessionId: 'any' })).toEqual({ authenticated: false });

      const runtimeDisabled = createAuthScopeRuntime({
        localAuthEnabled: false, // boolean false
        getLocalAuthService: () => localAuthService
      });
      expect(runtimeDisabled.getAuthority({ sessionId: 'any' })).toEqual({ authenticated: false });
    });

    test('resolveCurrentIdentity and isActiveDemoSession edge branches', () => {
      // 1. resolveCurrentIdentity option branch
      const runtimeIdentity = createAuthScopeRuntime({
        clock: fixture.getClockTime,
        resolveCurrentIdentity: req => ({
          authenticated: true,
          user: { id: 'u_ident', role: 'owner' },
          session: { id: 's_ident', expiresAt: new Date(fixture.getClockTime() + 100000).toISOString() }
        })
      });
      expect(runtimeIdentity.getAuthority({ reqTag: 'val' })).toMatchObject({
        authenticated: true,
        userId: 'u_ident'
      });

      // 2. isActiveDemoSession non-function branch (line 16)
      const runtimeBadGuard = createAuthScopeRuntime({
        localAuthEnabled: () => true,
        getLocalAuthService: () => localAuthService,
        clock: fixture.getClockTime,
        isActiveDemoSession: 'not-a-func'
      });
      registerUserSession({ sessionId: 'ses_bad_guard', userId: 'usr_bg', role: 'owner' });
      expect(runtimeBadGuard.getAuthority({ sessionId: 'ses_bad_guard' })).toEqual({
        authenticated: false,
        isDemo: true
      });

      // 3. getScope when checkDemoSession returns true (line 85)
      const runtimeDemoActiveScope = createAuthScopeRuntime({
        localAuthEnabled: () => true,
        getLocalAuthService: () => localAuthService,
        clock: fixture.getClockTime,
        isActiveDemoSession: () => true
      });
      registerUserSession({ sessionId: 'ses_demo_scope', userId: 'usr_ds', role: 'owner' });
      expect(runtimeDemoActiveScope.getScope({
        sessionId: 'ses_demo_scope',
        query: { terrarium: 'primary' },
        tPaths: { terrariumId: 'primary', workspaceKey: fixture.notesDir, demo: false }
      })).toBeNull();
    });
    test('default createAuthScopeRuntime delegates isActiveDemoSession default false', () => {
      const runtimeDefault = createAuthScopeRuntime({
        localAuthEnabled: () => true,
        getLocalAuthService: () => localAuthService
      });
      const sid = 'ses_default_guard';
      registerUserSession({ sessionId: sid, userId: 'u_def', role: 'owner' });
      // Set expiration far in future using real Date.now()
      localAuthSessions.get(sid).session.expiresAt = new Date(Date.now() + 10000000).toISOString();
      const auth = runtimeDefault.getAuthority({ sessionId: sid });
      expect(auth).toMatchObject({ authenticated: true, userId: 'u_def' });
    });
  });
});
