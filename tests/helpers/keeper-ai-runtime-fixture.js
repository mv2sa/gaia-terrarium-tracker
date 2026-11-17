'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

function makeMockResponse(data, status = 200) {
  const text = typeof data === 'string' ? data : JSON.stringify(data);
  return new Response(text, {
    status,
    headers: {
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(text, 'utf8'))
    }
  });
}

// Factories and mocks belong to the calling test, never to module-level state.
function createServiceHarness({ fixture, createService, mock, catalogModels, key }) {
  const fetch = mock();
  const diagnosticService = {
    getLatestReport: mock().mockImplementation(async () => fixture.createStandardReport('primary'))
  };
  function createTestService(custom = {}) {
    return fixture.createService(createService, {
      diagnosticService,
      resolveCurrentScope: fixture.resolveCurrentScope,
      fetch,
      ...custom
    });
  }

  async function selectModel(svc, req, model = 'gemini-2.5-flash', models = [model, ...catalogModels]) {
    await svc.setKey({ req, body: { key, consent: true } });
    fixture.advanceClock(35000);
    fetch.mockResolvedValueOnce(makeMockResponse(fixture.createStandardCatalogResponse(models)));
    await svc.listModels({ req });
    await svc.updateSettings({ req, body: { model } });
  }

  function queueValidationResponse(candidate = fixture.createStandardCandidateResponse(), totalTokens = 100) {
    fetch.mockResolvedValueOnce(makeMockResponse({ totalTokens }));
    fetch.mockResolvedValueOnce(makeMockResponse(candidate));
  }

  async function activateService(svc, req, model = 'gemini-2.5-flash') {
    await selectModel(svc, req, model);
    fixture.advanceClock(35000);
    queueValidationResponse();
    await svc.runTest({ req });
    await svc.updateSettings({ req, body: { enabled: true } });
  }

  return { mockFetch: fetch, createTestService, selectModel, queueValidationResponse, activateService };
}

function providerRuntimeFactory({ createStateStore, createAuthScopeRuntime, createReviewContextStore, createProviderOperations }) {
  return function createProviderRuntime(fixture) {
    const store = createStateStore({ notesDir: fixture.notesDir, clock: fixture.getClockTime });
    const auth = createAuthScopeRuntime({
      notesDir: fixture.notesDir,
      resolveCurrentIdentity: fixture.resolveCurrentIdentity,
      clock: fixture.getClockTime
    });
    const contexts = createReviewContextStore({ clock: fixture.getClockTime });
    function createOperations() {
      return createProviderOperations({ store, auth, contexts, clock: fixture.getClockTime });
    }
    return { store, auth, contexts, createOperations };
  };
}

function createRuntimeFixture(options = {}) {
  const prefix = options.prefix || 'keeper-runtime-fixture-';
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const notesDir = path.join(tmpDir, 'notes');
  const authDir = path.join(notesDir, 'auth');
  fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });

  let clockTime = options.initialTime || 1760529600000; // 2026-10-15T12:00:00.000Z
  const sessionMap = new Map();
  const scopeMap = new Map();

  function advanceClock(ms) {
    clockTime += ms;
    return clockTime;
  }

  function getClockTime() {
    return clockTime;
  }
  if (options.canonicalProviderState === true) {
    const { createProviderState } = require('../../lib/keeper-ai/provider-state');
    const crypto = require('crypto');
    createProviderState({ notesDir, fs, path, crypto, clock: getClockTime }).ensure();
  }

  function setClockTime(timeMs) {
    clockTime = timeMs;
    return clockTime;
  }

  function resolveCurrentIdentity(req) {
    if (!req) return null;
    return sessionMap.get(req) || null;
  }

  function resolveCurrentScope(req) {
    if (!req) return null;
    return scopeMap.get(req) || null;
  }

  function registerSession(req, sessionData) {
    sessionMap.set(req, sessionData);
  }

  function registerScope(req, scopeData) {
    scopeMap.set(req, scopeData);
  }

  function createService(createServiceFactory, custom = {}) {
    return createServiceFactory({
      notesDir,
      resolveCurrentIdentity,
      clock: getClockTime,
      ...custom
    });
  }

  function createMockReq({
    userId = 'usr_owner_default',
    role = 'owner',
    name = 'Enclosure Owner',
    terrariumId = 'primary',
    workspaceKey = null,
    isDemo = false,
    headers = {},
    query = null,
    body = {},
    sessionExpiresAt = null
  } = {}) {
    const canonicalTerrariumId = terrariumId ? String(terrariumId) : null;
    const finalWorkspaceKey = workspaceKey || canonicalTerrariumId;

    const req = {
      headers: { ...headers },
      query: query !== null ? { ...query } : (canonicalTerrariumId ? { terrarium: canonicalTerrariumId } : {}),
      body: { ...body },
      tPaths: {
        terrarium: canonicalTerrariumId ? { id: canonicalTerrariumId } : null,
        terrariumId: canonicalTerrariumId,
        workspaceKey: finalWorkspaceKey,
        demo: isDemo
      }
    };

    if (userId) {
      sessionMap.set(req, {
        authenticated: true,
        user: { id: userId, role, name },
        session: {
          id: `ses_${userId}_1`,
          userId,
          expiresAt: sessionExpiresAt || new Date(clockTime + 24 * 3600 * 1000).toISOString()
        }
      });
    } else if (isDemo) {
      sessionMap.set(req, {
        authenticated: false,
        isDemo: true,
        role: 'demo'
      });
    } else {
      sessionMap.set(req, null);
    }

    if (canonicalTerrariumId) {
      scopeMap.set(req, {
        canonicalTerrariumId,
        workspaceKey: finalWorkspaceKey,
        isDemo,
        tPaths: req.tPaths
      });
    } else {
      scopeMap.set(req, null);
    }

    return req;
  }

  function createStandardReport(terrariumId = 'primary', options = {}) {
    const savedAt = options.savedAt || '2026-10-15T12:00:00.000Z';
    return {
      contract_version: 'keeper-report-latest-v1',
      scope: { id: terrariumId, kind: 'enclosure' },
      status: 'saved',
      saved_at: savedAt,
      report: {
        contract_version: 'keeper-report-v1',
        scope: { id: terrariumId, name: `Enclosure ${terrariumId}`, kind: 'enclosure' },
        period: { start: '2026-10-01', end: '2026-10-15' },
        temperature_unit: 'c',
        markdown: '# Enclosure Report\nMetrics normal.',
        sections: [
          {
            key: 'targets',
            label: 'Environmental targets',
            state: 'included',
            records: [
              { label: 'Daytime temperature', target: '24-28C', temp_c: 26, min_c: 24, max_c: 28 }
            ]
          },
          {
            key: 'telemetry',
            label: 'Telemetry observations',
            state: 'included',
            records: [
              { label: 'Ambient temperature', mean: 25.5, min: 24.1, max: 27.2 }
            ]
          }
        ]
      }
    };
  }

  function createStandardCandidateResponse({
    answer = 'Daytime temperature targets are configured between 24C and 28C.',
    evidenceIds = ['ev_targets_1'],
    findings = [
      {
        title: 'Thermal target range',
        detail: 'Configured targets are maintained between 24C and 28C.',
        evidence_ids: evidenceIds,
        review_order: 'Context',
        confidence: 'High'
      }
    ],
    missingEvidence = ['Nighttime humidity sensor uncalibrated.'],
    manualChecks = ['Verify probe placement at basking perch.'],
    approvedViews = evidenceIds,
    promptTokens = 100,
    candidatesTokens = 100,
    thinkingTokens = 0,
    modelVersion = 'gemini-2.5-flash'
  } = {}) {
    return {
      candidates: [
        {
          finishReason: 'STOP',
          content: {
            parts: [
              {
                text: JSON.stringify({
                  answer,
                  evidence_backed_findings: findings,
                  missing_limited_evidence: missingEvidence,
                  manual_questions_checks: manualChecks,
                  approved_source_views: approvedViews
                })
              }
            ]
          },
          modelVersion
        }
      ],
      usageMetadata: {
        promptTokenCount: promptTokens,
        candidatesTokenCount: candidatesTokens,
        thoughtsTokenCount: thinkingTokens,
        thinkingTokenCount: thinkingTokens,
        totalTokenCount: promptTokens + candidatesTokens + thinkingTokens
      }
    };
  }

  function createStandardCatalogResponse(modelList = ['gemini-2.5-flash', 'gemini-2.5-pro']) {
    return {
      models: modelList.map(m => ({
        name: `models/${m}`,
        displayName: m.replace(/-/g, ' ').toUpperCase(),
        supportedGenerationMethods: ['generateContent', 'countTokens'],
        inputTokenLimit: 1000000,
        outputTokenLimit: 8192
      }))
    };
  }

  function cleanup() {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch (_) {}
  }

  return {
    tmpDir,
    notesDir,
    authDir,
    sessionMap,
    scopeMap,
    resolveCurrentIdentity,
    resolveCurrentScope,
    registerSession,
    registerScope,
    createService,
    createMockReq,
    createStandardReport,
    createStandardCandidateResponse,
    createStandardCatalogResponse,
    advanceClock,
    getClockTime,
    setClockTime,
    cleanup
  };
}

module.exports = {
  makeMockResponse,
  createServiceHarness,
  providerRuntimeFactory,
  createRuntimeFixture
};
