'use strict';

const { createKeeperAiService } = require('../../lib/services/keeper-ai');
const { createRuntimeFixture, makeMockResponse } = require('./keeper-ai-runtime-fixture');

function mockGoogleTurnResponse(payload, { modelVersion = 'gemini-4-argon' } = {}) {
  return {
    candidates: [
      {
        content: {
          parts: [{ text: JSON.stringify(payload) }]
        },
        finishReason: 'STOP'
      }
    ],
    modelVersion,
    usageMetadata: {
      promptTokenCount: 150,
      candidatesTokenCount: 80,
      thoughtsTokenCount: 20,
      totalTokenCount: 250
    }
  };
}

function createQuantityFixture(options = {}) {
  const terrariumId = options.terrariumId || 'primary';
  const prefix = options.prefix || 'keeper-ai-false-rej-';
  const fixture = createRuntimeFixture({ prefix });
  const recordedRequests = [];
  const ownerReq = fixture.createMockReq({ role: 'owner', terrariumId, userId: 'usr_owner_1' });
  const keeperReq = fixture.createMockReq({ role: 'keeper', terrariumId, userId: 'usr_keeper_1' });

  const mockFetch = jest.fn().mockImplementation(async (url, options) => {
    const parsedUrl = new URL(url);
    const pathname = parsedUrl.pathname;
    const body = options?.body ? JSON.parse(options.body) : null;
    recordedRequests.push({ url, pathname, body, headers: options?.headers });

    if (pathname.endsWith('/models') || pathname.includes('/models?')) {
      return makeMockResponse(fixture.createStandardCatalogResponse(['gemini-4-argon']));
    }
    if (pathname.includes(':countTokens')) {
      return makeMockResponse({ totalTokens: 250 });
    }
    if (pathname.includes(':generateContent')) {
      const syntheticTestResponse = {
        answer: 'The daytime configured target temperature was 24C to 28C.',
        evidence_backed_findings: [
          {
            title: 'Configured daytime band',
            detail: 'Target minimum was 24C and maximum was 28C.',
            evidence_ids: ['ev_targets_1'],
            review_order: 'Review first',
            confidence: 'High'
          }
        ],
        missing_limited_evidence: ['Single-day report window limits historical comparison.'],
        manual_questions_checks: ['Verify terrarium thermostat settings match targets.'],
        approved_source_views: ['ev_report_period', 'ev_targets_1']
      };
      return makeMockResponse(mockGoogleTurnResponse(syntheticTestResponse));
    }
    return makeMockResponse({ error: 'Not Found' }, 404);
  });

  const diagnosticService = {
    getLatestReport: async () => null
  };

  const keeperAiService = createKeeperAiService({
    notesDir: fixture.notesDir,
    clock: fixture.getClockTime,
    fetch: mockFetch,
    diagnosticService,
    resolveCurrentIdentity: fixture.resolveCurrentIdentity,
    resolveCurrentScope: fixture.resolveCurrentScope,
    localAuthEnabled: () => true
  });

  return {
    fixture,
    mockFetch,
    diagnosticService,
    keeperAiService,
    recordedRequests,
    ownerReq,
    keeperReq,
    terrariumId
  };
}

module.exports = {
  createQuantityFixture,
  mockGoogleTurnResponse,
  makeMockResponse
};
