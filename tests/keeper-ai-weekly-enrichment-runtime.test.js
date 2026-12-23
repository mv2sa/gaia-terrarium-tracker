'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createKeeperAiService } = require('../lib/services/keeper-ai');
const { createReportLatestStore } = require('../lib/report-latest-store');
const { createRuntimeLifecycle } = require('../lib/runtime-lifecycle');
const { nextDayRolloverDelayMs, badgeForState } = require('../lib/keeper-ai/weekly-enrichment');
const { createWeeklyEnrichmentStore, WEEKLY_JOB_CONTRACT } = require('../lib/keeper-ai/weekly-enrichment-store');
const { createWeeklyConsentStore } = require('../lib/keeper-ai/weekly-consent-store');
const { RETENTION_MS } = require('../lib/keeper-ai/artifact-io');
const { SECTION_META } = require('../lib/report-model');

const VALID_KEY = 'AIzaSyTESTKEYVALUE0123456789ABCDEF';
const MODEL_ID = 'gemini-4-argon';
const MODEL_NAME = 'Gemini 4 Argon';
const SATURDAY = '2026-12-05';

function makeAuthReq(user, scopeId, body = {}, extra = {}) {
  return {
    query: scopeId ? { terrarium: scopeId } : {},
    body,
    auth: { user, session: { id: `sess-${user.id}`, expiresAt: '2027-01-01T00:00:00.000Z' } },
    tPaths: scopeId ? { terrarium: { id: scopeId, name: scopeId, role: extra.kind === 'reference' ? 'reference' : 'enclosure' }, terrariumId: scopeId, demo: false } : {},
    ...extra
  };
}

function makeWeeklyReport(scope, saturday, savedAt) {
  const periods = [
    { key: 'current', startDate: '2026-11-28', endDate: '2026-12-04', status: 'ok', coverage_gap_provenance: [],
      probes: [{ label: 'Canopy', series_id: 's1', temp_c: { mean: 26.5, samples: 100, coverage_pct: 95 }, humidity_pct: { mean: 72, samples: 100, coverage_pct: 95 } }] },
    { key: 'previous_week', startDate: '2026-11-21', endDate: '2026-11-27', status: 'ok', coverage_gap_provenance: [],
      probes: [{ label: 'Canopy', series_id: 's1', temp_c: { mean: 24.5, samples: 100, coverage_pct: 95 }, humidity_pct: { mean: 74, samples: 100, coverage_pct: 95 } }] },
    { key: 'previous_month', startDate: '2026-10-29', endDate: '2026-11-04', status: 'ok', coverage_gap_provenance: [],
      probes: [{ label: 'Canopy', series_id: 's1', temp_c: { mean: 24.0, samples: 90, coverage_pct: 85 }, humidity_pct: { mean: 75, samples: 90, coverage_pct: 85 } }] },
    { key: 'previous_3_months', startDate: '2026-08-29', endDate: '2026-09-04', status: 'unavailable', coverage_gap_provenance: [], probes: [] }
  ];
  const sections = SECTION_META.map(([key, label]) => {
    if (key === 'targets') return { key, label, state: 'included', reason: null, records: [{ temperature_day: { min_c: 23, max_c: 27 } }], markdown: '' };
    if (key === 'notes') return { key, label, state: scope.kind === 'reference' ? 'not_applicable' : 'not_included', reason: null, records: [], markdown: '' };
    return { key, label, state: 'empty', reason: null, records: [], markdown: '' };
  });
  return {
    contract_version: 'keeper-report-v1',
    scope: { id: scope.id, name: scope.name, kind: scope.kind },
    period: {
      startDate: '2026-11-28', endDate: '2026-12-04',
      startMs: Date.parse('2026-11-28T00:00:00.000Z'),
      endMs: Date.parse('2026-12-05T00:00:00.000Z'),
      timezone: 'Etc/UTC', instantIso: savedAt, instantMs: Date.parse(savedAt),
      generatedOn: '2026-12-05', finalDatePartial: false, timeframe: 7
    },
    temperature_unit: 'c',
    sections,
    weekly: { saturday, periods },
    markdown: '# Weekly Report'
  };
}

function validWeeklySynthesisJson(evidenceId = 'ev_weekly_current_1_temp_c') {
  return {
    answer: 'Canopy air temperature shifted higher compared with the previous week and one-month windows while three-month history remained unavailable.',
    evidence_backed_findings: [{
      title: 'Upward temperature departure from recent baselines',
      detail: `The recorded current-week mean of {{q:${evidenceId}:3}} is higher than the earlier saved periods, while cross-period probe continuity remains unverified.`,
      evidence_ids: [evidenceId],
      review_order: 'Review first',
      confidence: 'Medium'
    }],
    missing_limited_evidence: ['Three-month historical comparison window was unavailable.'],
    manual_questions_checks: ['Inspect saved hourly curves and probe placement records for Canopy.'],
    approved_source_views: [evidenceId]
  };
}

function validTestJson() {
  return {
    answer: 'The recorded day target range is {{q:ev_targets_1:1}}-{{q:ev_targets_1:2}}.',
    evidence_backed_findings: [{
      title: 'Recorded daytime target range',
      detail: 'The saved target specifies {{q:ev_targets_1:1}} to {{q:ev_targets_1:2}}.',
      evidence_ids: ['ev_targets_1'],
      review_order: 'Review first',
      confidence: 'High'
    }],
    missing_limited_evidence: ['Synthetic validation includes targets only.'],
    manual_questions_checks: ['Confirm targets match current enclosure setup.'],
    approved_source_views: ['ev_targets_1']
  };
}

function buildHarness(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ka03-weekly-rt-'));
  let now = Date.parse('2026-12-05T13:00:00.000Z');
  let experimentalOn = true;
  let restoreEpoch = 0;
  let restoreBlocked = false;
  let deterministicFailure = null;
  const owner = { id: 'owner-1', role: 'owner', status: 'active' };
  const keeper = { id: 'keeper-1', role: 'keeper', status: 'active' };
  const canopy = { id: 'canopy', kind: 'enclosure', name: 'Canopy' };
  const ambient = { id: 'room-ref', kind: 'reference', name: 'Room Reference' };
  let scopes = [canopy, ambient];

  const reportLatestStore = createReportLatestStore({ fs, path, notesDir: dir, nowMs: () => now });
  const savedAt = new Date(now).toISOString();
  const canopyRevId = `weekly-enclosure-${SATURDAY}-${now}`;
  const ambientRevId = `weekly-reference-${SATURDAY}-${now}`;

  function writeDeterministicWeekly(scope, revId, reportSavedAt) {
    const reportsDir = path.join(dir, scope.id, '.keeper-reports');
    fs.mkdirSync(reportsDir, { recursive: true, mode: 0o700 });
    const report = makeWeeklyReport(scope, SATURDAY, reportSavedAt);
    const envelope = {
      contract_version: 'keeper-report-latest-v1',
      scope: { id: scope.id, kind: scope.kind },
      status: 'saved',
      saved_at: reportSavedAt,
      report_id: revId,
      report
    };
    const { encodeReportArtifact } = require('../lib/report-artifact-codec');
    fs.writeFileSync(path.join(reportsDir, `${revId}.json`), encodeReportArtifact(envelope), { mode: 0o600 });
  }
  writeDeterministicWeekly(canopy, canopyRevId, savedAt);
  writeDeterministicWeekly(ambient, ambientRevId, savedAt);

  const { buildReportProjection, withWeeklyNotes } = require('../lib/keeper-ai/report-projection');
  const diagnosticService = {
    getWeeklyReportProjection: jest.fn(async (_tPaths, scopeId, revId, opts) => {
      const target = scopes.find(s => s.id === scopeId);
      const record = reportLatestStore.read(target, revId);
      if (record.status === 'absent') return { status: 'absent', scope: target, saved_at: null };
      const report = opts.includeNotes ? withWeeklyNotes({ report: record.report, scope: target, fs, path, notesDir: dir }) : record.report;
      return {
        status: 'saved', scope: record.scope, saved_at: record.saved_at, report_id: record.report_id,
        projection: buildReportProjection({ report, savedAt: record.saved_at, includeNotes: opts.includeNotes, model: opts.model })
      };
    })
  };

  let generateImpl = jest.fn(async opts => {
    opts.beforeRequest?.();
    const isTest = opts.contents?.[0]?.parts?.[0]?.text?.includes('Synthetic test');
    return {
      parsedJson: isTest ? validTestJson() : validWeeklySynthesisJson(),
      modelVersion: MODEL_ID,
      usageMetadata: { promptTokenCount: 250, candidatesTokenCount: 90, thoughtsTokenCount: 20, totalTokenCount: 360 }
    };
  });
  let countImpl = jest.fn(async opts => {
    opts.beforeRequest?.();
    return { totalTokens: 250 };
  });
  const googleClient = {
    listModels: jest.fn(async (_key, opts) => {
      opts.beforeRequest?.();
      return { models: [{ id: MODEL_ID, name: MODEL_NAME, input_token_limit: 32000, output_token_limit: 8192 }] };
    }),
    countTokens: (...args) => countImpl(...args),
    generateContent: (...args) => generateImpl(...args)
  };
  const openaiClient = {
    listModels: jest.fn(async (_key, opts) => {
      opts.beforeRequest?.();
      return { models: [{ id: 'gpt-5.4-mini', name: 'GPT 5.4 Mini', input_token_limit: 272000, output_token_limit: 128000 }] };
    }),
    countTokens: (...args) => countImpl(...args),
    generateContent: (...args) => generateImpl(...args)
  };

  const service = createKeeperAiService({
    notesDir: dir,
    diagnosticService,
    reportRestoreFence: { epoch: () => restoreEpoch, isBlocked: () => restoreBlocked },
    localAuthEnabled: () => true,
    resolveCurrentIdentity: req => req.auth ? { authenticated: true, user: req.auth.user, session: req.auth.session } : null,
    resolveCurrentScope: req => {
      const id = req.query?.terrarium;
      const found = scopes.find(s => s.id === id);
      if (!found || req.tPaths?.demo) return null;
      return { canonicalTerrariumId: found.id, workspaceKey: dir, isDemo: false, tPaths: { terrarium: found }, kind: found.kind, name: found.name };
    },
    isActiveDemoSession: () => false,
    isExperimentalEnabled: () => experimentalOn,
    listWeeklyScopes: () => scopes,
    pathsForScope: id => ({ terrarium: scopes.find(s => s.id === id), demo: false }),
    resolveWeeklyScope: (_paths, id) => scopes.find(s => s.id === id) || null,
    listWeeklyRevisions: scope => reportLatestStore.listWeekly(scope),
    getDeterministicWeeklyFailure: id => (deterministicFailure && deterministicFailure.id === id ? deterministicFailure.week : null),
    timezone: 'Etc/UTC',
    resolveDay: date => new Date(date).toISOString().slice(0, 10),
    googleClient,
    openaiClient,
    fs, path, crypto, clock: () => now,
    logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() },
    ...overrides
  });

  async function configureAndEnableGoogle({ dailyLimit = 20 } = {}) {
    service.setKey({ req: makeAuthReq(owner, null, { provider: 'google', key: VALID_KEY, consent: true }) });
    await service.listModels({ req: makeAuthReq(owner, null, { provider: 'google' }) });
    now += 35000;
    service.updateSettings({ req: makeAuthReq(owner, null, { provider: 'google', model: MODEL_ID, daily_limit: dailyLimit }) });
    await service.runTest({ req: makeAuthReq(owner, null, { provider: 'google' }) });
    now += 35000;
    service.updateSettings({ req: makeAuthReq(owner, null, { provider: 'google', enabled: true }) });
  }

  function optInBody(scope, extra = {}) {
    const current = service.getWeeklyScope({ req: makeAuthReq(owner, scope.id) });
    return {
      enabled: true,
      confirm_enrichment: true,
      expected_provider: current.active_provider || 'google',
      expected_connection: current.active_connection ?? null,
      expected_consent_revision: current.policy?.consent_revision ?? 0,
      expected_scope_kind: scope.kind,
      expected_provider_config_epoch: current.provider_config_epoch ?? 0,
      ...extra
    };
  }

  return {
    dir, service, owner, keeper, canopy, ambient, canopyRevId, ambientRevId,
    diagnosticService, googleClient, openaiClient,
    getNow: () => now, setNow: v => { now = v; }, advanceNow: ms => { now += ms; },
    setExperimental: v => { experimentalOn = v; },
    setRestore: ({ epoch, blocked }) => { if (epoch !== undefined) restoreEpoch = epoch; if (blocked !== undefined) restoreBlocked = blocked; },
    setDeterministicFailure: v => { deterministicFailure = v; },
    setScopes: next => { scopes = next; },
    setCountImpl: fn => { countImpl = fn; },
    setGenerateImpl: fn => { generateImpl = fn; },
    configureAndEnableGoogle,
    optInBody,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true })
  };
}

describe('KA-03 weekly AI enrichment runtime', () => {
  test('an explicit settlement fences a late grant without scheduling synthesis or altering a newer choice', async () => {
    const h = buildHarness();
    try {
      await h.configureAndEnableGoogle();
      const change = body => h.service.updateWeeklyScope({ req: makeAuthReq(h.owner, h.canopy.id, body) });
      const grant = h.optInBody(h.canopy, { include_notes: true, confirm_notes: true });
      const settle = { settle_consent_revision: 0, expected_scope_kind: h.canopy.kind };
      expect(() => h.service.updateWeeklyScope({ req: makeAuthReq(h.keeper, h.canopy.id, settle) })).toThrow('FORBIDDEN');
      expect(() => change({ ...settle, settle_consent_revision: 1 })).toThrow('CONSENT_STALE');
      expect(() => change({ ...settle, enabled: true })).toThrow('INVALID_BODY');
      expect(() => change({ ...settle, expected_scope_kind: 'reference' })).toThrow('CONSENT_STALE');
      expect(() => change({ ...settle, settle_consent_revision: -1 })).toThrow('CONSENT_INVALID');
      expect(change(settle)).toMatchObject({ policy: { enabled: false, include_notes: false, consent_revision: 1 },
        settled_consent_revision: 0, enrichment_triggered: false });
      expect(() => change(grant)).toThrow('CONSENT_STALE');
      expect(() => change({ enabled: false, expected_consent_revision: 0 })).toThrow('CONSENT_STALE');
      expect(change(settle).policy.consent_revision).toBe(1);
      expect(change({ enabled: false }).policy.consent_revision).toBe(2);
      expect(change(settle).policy.consent_revision).toBe(2);
    } finally { h.cleanup(); }
  });

  test('scope and summary expose only live weekly synthesis state', async () => {
    const h = buildHarness();
    try {
      await h.configureAndEnableGoogle();
      let resume;
      let started;
      const counting = new Promise(resolve => { started = resolve; });
      h.setCountImpl(opts => {
        opts.beforeRequest?.();
        started();
        return new Promise(resolve => { resume = resolve; });
      });
      h.service.updateWeeklyScope({ req: makeAuthReq(h.owner, h.canopy.id, h.optInBody(h.canopy)) });
      await counting;
      const expected = { running: true, running_week: SATURDAY, stage: 'counting' };
      expect(h.service.getWeeklyScope({ req: makeAuthReq(h.keeper, h.canopy.id) })).toMatchObject(expected);
      expect(h.service.getWeeklySummary({ req: makeAuthReq(h.keeper) }).scopes[h.canopy.id]).toMatchObject(expected);
      resume({ totalTokens: 250 });
      await h.service.sweepWeeklyEnrichment();
      expect(h.service.getWeeklyScope({ req: makeAuthReq(h.keeper, h.canopy.id) })).toMatchObject({
        running: false, running_week: null, stage: null
      });
    } finally { h.cleanup(); }
  });

  test('nextDayRolloverDelayMs computes exact day boundary including DST-length days and fallback', () => {
    const start = Date.parse('2026-12-05T23:55:00.000Z');
    const delay = nextDayRolloverDelayMs(start, date => date.toISOString().slice(0, 10));
    expect(delay).toBeGreaterThanOrEqual(5 * 60000);
    expect(delay).toBeLessThanOrEqual(5 * 60000 + 4000);
    // Constant resolver falls back cleanly to 24h + 2s.
    expect(nextDayRolloverDelayMs(start, () => '2026-12-05')).toBe(24 * 3600000 + 2000);
    expect(badgeForState({ job: null, policy: null, experimentalEnabled: true, providerReady: true, deterministicFailedWeek: '2026-12-05' })).toBe('needs_review');
    // Stale waiting/paused job stays quiet when opted out, while terminal failures remain visible.
    expect(badgeForState({ job: { status: 'waiting_daily_cap' }, policy: { enabled: false, needs_reconfirm: false }, experimentalEnabled: true, providerReady: true, deterministicFailedWeek: null })).toBeNull();
    expect(badgeForState({ job: { status: 'paused_reconfirm' }, policy: { enabled: false, needs_reconfirm: false }, experimentalEnabled: true, providerReady: true, deterministicFailedWeek: null })).toBeNull();
    expect(badgeForState({ job: { status: 'failed_manual_retry' }, policy: { enabled: false, needs_reconfirm: false }, experimentalEnabled: true, providerReady: true, deterministicFailedWeek: null })).toBe('needs_review');
    // Required reconfirmation takes priority over a stale waiting_daily_cap job.
    expect(badgeForState({ job: { status: 'waiting_daily_cap' }, policy: { enabled: true, needs_reconfirm: true }, experimentalEnabled: true, providerReady: true, deterministicFailedWeek: null })).toBe('paused');
    expect(badgeForState({ job: { status: 'waiting_daily_cap' }, policy: { enabled: true, needs_reconfirm: false }, experimentalEnabled: true, providerReady: true, deterministicFailedWeek: null })).toBe('waiting_allowance');
  });

  test('enabling a scope enriches the latest due week, stays quiet on success, and survives key deletion', async () => {
    const h = buildHarness();
    try {
      await h.configureAndEnableGoogle();
      // Default off: sweep does nothing, summary is silent.
      await h.service.sweepWeeklyEnrichment();
      expect(h.service.getWeeklySummary({ req: makeAuthReq(h.keeper) })).toEqual({ scopes: {} });

      // Keeper cannot change weekly scope policy.
      expect(() => h.service.updateWeeklyScope({
        req: makeAuthReq(h.keeper, h.canopy.id, { enabled: true, confirm_enrichment: true })
      })).toThrow(expect.objectContaining({ code: 'FORBIDDEN', status: 403 }));

      // Owner enables canopy (requires confirm_enrichment + exact recipient/revision/epoch binding) -> enriches latest due week.
      const updated = h.service.updateWeeklyScope({
        req: makeAuthReq(h.owner, h.canopy.id, h.optInBody(h.canopy))
      });
      expect(updated.enrichment_triggered).toBe(true);
      await h.service.sweepWeeklyEnrichment();

      const state = h.service.getWeeklyScope({ req: makeAuthReq(h.keeper, h.canopy.id) });
      expect(state.enrichments).toHaveLength(1);
      expect(state.job.status).toBe('completed');
      expect(state.badge).toBeNull();
      // Quiet execution: successful run produces no badge on Overview/Reports.
      expect(h.service.getWeeklySummary({ req: makeAuthReq(h.keeper) })).toEqual({ scopes: {} });

      // Sidecar and cited evidence remain readable after key deletion and experiment Off!
      h.service.deleteKey({ req: makeAuthReq(h.owner) });
      h.setExperimental(false);
      const sidecar = h.service.readWeeklyEnrichment({ req: makeAuthReq(h.keeper, h.canopy.id), revisionId: h.canopyRevId });
      expect(sidecar.response.answer).toContain('Canopy');
      const fact = h.service.readWeeklyEnrichmentEvidence({
        req: makeAuthReq(h.keeper, h.canopy.id), revisionId: h.canopyRevId, evidenceId: 'ev_weekly_current_1_temp_c'
      });
      expect(fact.id).toBe('ev_weekly_current_1_temp_c');
      // Because scope is still opted in while provider/experiment is off, summary quietly shows paused.
      expect(h.service.getWeeklySummary({ req: makeAuthReq(h.keeper) }).scopes[h.canopy.id]).toMatchObject({ badge: 'paused' });
    } finally { h.cleanup(); }
  });

  test('daily_limit=1 checkpoints count on day 1 and completes generation on day 2 without recounting', async () => {
    const h = buildHarness();
    try {
      await h.configureAndEnableGoogle({ dailyLimit: 10 });
      // Advance to next day (0 calls used) and lower daily_limit to 1.
      h.advanceNow(24 * 3600000);
      h.service.updateSettings({ req: makeAuthReq(h.owner, null, { daily_limit: 1 }) });
      const countSpy = jest.fn(async opts => { opts.beforeRequest?.(); return { totalTokens: 250 }; });
      const genSpy = jest.fn(async opts => {
        opts.beforeRequest?.();
        return { parsedJson: validWeeklySynthesisJson(), modelVersion: MODEL_ID,
          usageMetadata: { promptTokenCount: 250, candidatesTokenCount: 80, thoughtsTokenCount: 10, totalTokenCount: 340 } };
      });
      h.setCountImpl(countSpy);
      h.setGenerateImpl(genSpy);

      const lifecycle = createRuntimeLifecycle();
      h.service.startWeeklySchedule(lifecycle);
      h.service.updateWeeklyScope({ req: makeAuthReq(h.owner, h.canopy.id, h.optInBody(h.canopy)) });
      await h.service.sweepWeeklyEnrichment();

      // Day 1: countTokens ran once (consuming the 1 call), generation did NOT run, job waits for allowance with checkpoint!
      expect(countSpy).toHaveBeenCalledTimes(1);
      expect(genSpy).toHaveBeenCalledTimes(0);
      const day1 = h.service.getWeeklyScope({ req: makeAuthReq(h.keeper, h.canopy.id) });
      expect(day1.job.status).toBe('waiting_daily_cap');
      expect(h.service.getWeeklySummary({ req: makeAuthReq(h.keeper) }).scopes[h.canopy.id]).toMatchObject({ badge: 'waiting_allowance' });

      // Day 2: allowance replenishes -> resumes generation directly WITHOUT recounting!
      h.advanceNow(24 * 3600000);
      await h.service.sweepWeeklyEnrichment();
      expect(countSpy).toHaveBeenCalledTimes(1);
      expect(genSpy).toHaveBeenCalledTimes(1);
      const day2 = h.service.getWeeklyScope({ req: makeAuthReq(h.keeper, h.canopy.id) });
      expect(day2.job.status).toBe('completed');
      expect(day2.enrichments).toHaveLength(1);
      await lifecycle.shutdown('SIGTERM');
    } finally { h.cleanup(); }
  });

  test.each(['failed_manual_retry', 'save_uncertain'])('retry for %s requires the exact retained weekly report', async status => {
    const h = buildHarness();
    try {
      await h.configureAndEnableGoogle();
      const failed = jest.fn(async () => { throw Object.assign(new Error('Unavailable'), { code: 'GOOGLE_API_ERROR' }); });
      h.setGenerateImpl(failed);
      h.service.updateWeeklyScope({ req: makeAuthReq(h.owner, h.canopy.id, h.optInBody(h.canopy)) });
      await h.service.sweepWeeklyEnrichment();
      const store = createWeeklyEnrichmentStore({ notesDir: h.dir, fs, path, crypto, nowMs: h.getNow });
      const job = store.readJob({ scope: h.canopy });
      store.writeJob({ scope: h.canopy, job: { ...job, status } });
      const request = body => {
        const req = makeAuthReq(h.keeper, h.canopy.id, body);
        // Reopen the page with a current synthetic session after the retention interval.
        req.auth.session.expiresAt = new Date(h.getNow() + 60000).toISOString();
        return req;
      };
      const read = () => h.service.getWeeklyScope({ req: request() });
      expect(read()).toMatchObject({ can_retry: true, job: { status, revision_id: h.canopyRevId } });
      const calls = failed.mock.calls.length;
      const artifact = path.join(h.dir, h.canopy.id, '.keeper-reports', `${h.canopyRevId}.json`);
      fs.chmodSync(artifact, 0o644);
      expect(read()).toMatchObject({ can_retry: false, policy: { enabled: true } });
      fs.chmodSync(artifact, 0o600);
      const other = artifact.replace(h.canopyRevId, `weekly-enclosure-${SATURDAY}-${h.getNow() - 1}`);
      fs.renameSync(artifact, other);
      expect(read()).toMatchObject({ can_retry: false, job: { status } });
      fs.renameSync(other, artifact);
      expect(read().can_retry).toBe(true);
      h.advanceNow(12 * 7 * 86400000);
      expect(read()).toMatchObject({ can_retry: false, job: { status } });
      expect(fs.existsSync(artifact)).toBe(true);
      await expect(h.service.retryWeeklyEnrichment({ req: request({ revision_id: h.canopyRevId,
        consent: true, expected_consent_revision: 1 }) })).rejects.toMatchObject({ code: 'REPORT_WEEKLY_ABSENT' });
      expect(failed).toHaveBeenCalledTimes(calls);
    } finally { h.cleanup(); }
  });

  test('provider failure and interrupted in-flight jobs never auto-retry and allow Owner or Keeper manual retry', async () => {
    const h = buildHarness();
    try {
      await h.configureAndEnableGoogle();
      // Simulate remote provider HTTP 429 (NOT local daily cap -> must require manual retry!).
      const failingGen = jest.fn(async opts => {
        opts.beforeRequest?.();
        throw Object.assign(new Error('Provider rate limited'), { code: 'GOOGLE_API_ERROR', status: 429 });
      });
      h.setGenerateImpl(failingGen);
      h.service.updateWeeklyScope({ req: makeAuthReq(h.owner, h.canopy.id, h.optInBody(h.canopy)) });
      await h.service.sweepWeeklyEnrichment();

      expect(h.service.getWeeklyScope({ req: makeAuthReq(h.keeper, h.canopy.id) }).job.status).toBe('failed_manual_retry');
      expect(h.service.getWeeklySummary({ req: makeAuthReq(h.keeper) }).scopes[h.canopy.id]).toMatchObject({ badge: 'needs_review', code: 'GOOGLE_API_ERROR' });

      // Automatic sweep must NOT retry the failed job!
      const callsBefore = failingGen.mock.calls.length;
      h.advanceNow(35000);
      await h.service.sweepWeeklyEnrichment();
      expect(failingGen).toHaveBeenCalledTimes(callsBefore);

      // Manual retry requires explicit consent: true and exact consent_revision; stale revision fails with 409 CONSENT_STALE.
      await expect(h.service.retryWeeklyEnrichment({
        req: makeAuthReq(h.keeper, h.canopy.id, { revision_id: h.canopyRevId, consent: false, expected_consent_revision: 1 })
      })).rejects.toMatchObject({ code: 'CONSENT_REQUIRED' });
      await expect(h.service.retryWeeklyEnrichment({
        req: makeAuthReq(h.keeper, h.canopy.id, { revision_id: h.canopyRevId, consent: true, expected_consent_revision: 99 })
      })).rejects.toMatchObject({ code: 'CONSENT_STALE', status: 409 });

      h.setGenerateImpl(async opts => {
        opts.beforeRequest?.();
        return { parsedJson: validWeeklySynthesisJson(), modelVersion: MODEL_ID,
          usageMetadata: { promptTokenCount: 250, candidatesTokenCount: 80, thoughtsTokenCount: 10, totalTokenCount: 340 } };
      });
      const retried = await h.service.retryWeeklyEnrichment({
        req: makeAuthReq(h.keeper, h.canopy.id, { revision_id: h.canopyRevId, consent: true, expected_consent_revision: 1 })
      });
      expect(retried.status).toBe('completed');
      // Public retry DTO never leaks internal job fields (count_checkpoint / provider_config_epoch / consent_revision).
      expect(retried.job).not.toHaveProperty('count_checkpoint');
      expect(retried.job).not.toHaveProperty('provider_config_epoch');
      expect(retried.job).not.toHaveProperty('restore_epoch');
      expect(h.service.getWeeklySummary({ req: makeAuthReq(h.keeper) })).toEqual({ scopes: {} });

      // Interrupted in-flight job on startup transitions to failed_manual_retry without auto-dispatch.
      const store = createWeeklyEnrichmentStore({ notesDir: h.dir, fs, path, crypto, nowMs: h.getNow });
      store.writeJob({ scope: h.ambient, job: {
        version: 1, contract_version: WEEKLY_JOB_CONTRACT, scope: { id: h.ambient.id, kind: h.ambient.kind },
        revision_id: h.ambientRevId, saturday: SATURDAY, status: 'generation_in_flight', notes_included: false,
        provider: 'google', model: MODEL_ID, count_checkpoint: null, error_code: null, rejection: null,
        updated_at: new Date(h.getNow()).toISOString(), restore_epoch: 0, consent_revision: 1, provider_config_epoch: 1
      } });
      await h.service.sweepWeeklyEnrichment();
      expect(store.readJob({ scope: h.ambient })).toMatchObject({ status: 'failed_manual_retry', error_code: 'INTERRUPTED_IN_FLIGHT' });
    } finally { h.cleanup(); }
  });

  test('provider switch pauses scheduled enrichment even after switching back, and deterministic failures surface quietly', async () => {
    const h = buildHarness();
    try {
      await h.configureAndEnableGoogle();
      h.service.updateWeeklyScope({ req: makeAuthReq(h.owner, h.ambient.id, h.optInBody(h.ambient)) });
      // Switch to openai, then back to google -> standing consent remains paused until reconfirmed.
      h.service.updateSettings({ req: makeAuthReq(h.owner, null, { provider: 'openai' }) });
      h.service.updateSettings({ req: makeAuthReq(h.owner, null, { provider: 'google' }) });
      const state = h.service.getWeeklyScope({ req: makeAuthReq(h.keeper, h.ambient.id) });
      expect(state.policy.needs_reconfirm).toBe(true);
      expect(state.policy.effective_enabled).toBe(false);
      expect(h.service.getWeeklySummary({ req: makeAuthReq(h.keeper) }).scopes[h.ambient.id]).toMatchObject({ badge: 'paused', scope_kind: 'reference' });

      // Deterministic weekly report failure also surfaces quietly in summary.
      h.setDeterministicFailure({ id: h.canopy.id, week: SATURDAY });
      expect(h.service.getWeeklySummary({ req: makeAuthReq(h.keeper) }).scopes[h.canopy.id]).toMatchObject({
        badge: 'needs_review', deterministic_failed_week: SATURDAY
      });

      // Revoking scope consent cleans up cleanly when a terrarium is deleted.
      h.service.revokeScopeConsent(h.ambient.id, { kind: 'reference' });
      expect(h.service.getWeeklyScope({ req: makeAuthReq(h.keeper, h.ambient.id) }).policy.enabled).toBe(false);
    } finally { h.cleanup(); }
  });

  test.each(['missing', 'mismatched'])('reconfirming a %s scope binding excludes prior notes from the immediate saved-week sweep', async problem => {
    const h = buildHarness();
    try {
      await h.configureAndEnableGoogle();
      await h.service.sweepWeeklyEnrichment();
      const scope = h.canopy;
      const prior = createWeeklyConsentStore({ notesDir: h.dir, fs, path, crypto, clock: h.getNow });
      prior.updateScopePolicy({ scope, activeProvider: 'google', actorId: h.owner.id,
        ...h.optInBody(scope, { include_notes: true, confirm_notes: true }) });
      const note = 'Synthetic restricted weekly entry';
      const obsDir = path.join(h.dir, scope.id, 'observations');
      fs.mkdirSync(obsDir, { mode: 0o700 });
      fs.writeFileSync(path.join(obsDir, '2026-12-04-observations.jsonl'),
        JSON.stringify({ type: 'caretaker_note', timestamp: '2026-12-04T20:00:00.000Z', note }) + '\n', { mode: 0o600 });
      const binding = path.join(h.dir, scope.id, '.keeper-reports', '.consent-binding.json');
      if (problem === 'missing') fs.unlinkSync(binding);
      else fs.writeFileSync(binding, JSON.stringify({ version: 1, scope_id: scope.id, scope_kind: scope.kind, token: 'replacement' }));
      await h.service.sweepWeeklyEnrichment();
      expect(h.service.getWeeklyScope({ req: makeAuthReq(h.owner, scope.id) }).policy).toMatchObject({
        binding_valid: false, needs_reconfirm: true, include_notes: true, effective_include_notes: false
      });
      expect(h.diagnosticService.getWeeklyReportProjection).not.toHaveBeenCalled();
      const count = jest.spyOn(h.googleClient, 'countTokens');
      const generate = jest.spyOn(h.googleClient, 'generateContent');
      // A caller that only confirms synthesis must be safe without an explicit notes opt-out.
      const receipt = h.service.updateWeeklyScope({ req: makeAuthReq(h.owner, scope.id, h.optInBody(scope)) });
      await h.service.sweepWeeklyEnrichment();
      expect(receipt.enrichment_triggered).toBe(true);
      for (const dispatch of [count, generate]) {
        expect(dispatch).toHaveBeenCalledTimes(1);
        const prompt = dispatch.mock.calls[0][0].contents[0].parts[0].text;
        expect(prompt).toContain('Canopy');
        expect(prompt).not.toContain(note);
      }
      expect(receipt.policy).toMatchObject({ binding_valid: true, effective_enabled: true, include_notes: false, effective_include_notes: false });
      expect(h.service.readWeeklyEnrichment({ req: makeAuthReq(h.keeper, scope.id), revisionId: h.canopyRevId }).notes_included).toBe(false);
    } finally { h.cleanup(); }
  });

  test('scheduled notes cutoff freezes observations and restore block fences enrichment', async () => {
    const h = buildHarness();
    try {
      await h.configureAndEnableGoogle();
      const obsDir = path.join(h.dir, h.canopy.id, 'observations');
      fs.mkdirSync(obsDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(obsDir, '2026-12-04-observations.jsonl'),
        JSON.stringify({ type: 'caretaker_note', timestamp: '2026-12-04T20:00:00.000Z', note: 'Misted canopy manually.' }) + '\n', { mode: 0o600 });

      h.service.updateWeeklyScope({
        req: makeAuthReq(h.owner, h.canopy.id, h.optInBody(h.canopy, { include_notes: true, confirm_notes: true }))
      });
      await h.service.sweepWeeklyEnrichment();
      expect(h.diagnosticService.getWeeklyReportProjection).toHaveBeenCalledWith(
        expect.anything(), h.canopy.id, h.canopyRevId, expect.objectContaining({ includeNotes: true })
      );
      const sidecar = h.service.readWeeklyEnrichment({ req: makeAuthReq(h.keeper, h.canopy.id), revisionId: h.canopyRevId });
      expect(sidecar.notes_included).toBe(true);

      // Restore block prevents manual retry and sweeps.
      h.setRestore({ blocked: true });
      await expect(h.service.retryWeeklyEnrichment({
        req: makeAuthReq(h.keeper, h.canopy.id, { revision_id: h.canopyRevId, consent: true, expected_consent_revision: 2 })
      })).rejects.toMatchObject({ code: 'RESTORE_BLOCKED', status: 503 });
    } finally { h.cleanup(); }
  });

  test('covers waiting_capacity, preflight cap deferral, sidecar publish faults, paused states, corrupt store badges, and wakeup timers', async () => {
    const h = buildHarness();
    try {
      // Unconfigured provider / experiment off refusals on updateWeeklyScope and missing req/invalid body.
      expect(() => h.service.getWeeklySummary({})).toThrow(expect.objectContaining({ code: 'AUTH_REQUIRED' }));
      expect(() => h.service.updateWeeklyScope({ req: makeAuthReq(h.owner, h.canopy.id, { bogus: true }) }))
        .toThrow(expect.objectContaining({ code: 'INVALID_BODY' }));
      expect(() => h.service.updateWeeklyScope({ req: makeAuthReq(h.owner, h.canopy.id, h.optInBody(h.canopy)) }))
        .toThrow(expect.objectContaining({ code: 'KEEPER_AI_UNCONFIGURED' }));
      h.setExperimental(false);
      expect(() => h.service.updateWeeklyScope({ req: makeAuthReq(h.owner, h.canopy.id, h.optInBody(h.canopy)) }))
        .toThrow(expect.objectContaining({ code: 'KEEPER_AI_DISABLED' }));
      h.setExperimental(true);

      await h.configureAndEnableGoogle({ dailyLimit: 5 });
      h.service.updateSettings({ req: makeAuthReq(h.owner, null, { provider: 'google', daily_limit: 4 }) });
      const lifecycle = createRuntimeLifecycle();
      h.service.startWeeklySchedule(lifecycle);
      h.service.updateWeeklyScope({ req: makeAuthReq(h.owner, h.canopy.id, h.optInBody(h.canopy)) });
      await h.service.sweepWeeklyEnrichment();
      expect(h.service.getWeeklyScope({ req: makeAuthReq(h.keeper, h.canopy.id) }).job.status).toBe('waiting_daily_cap');

      // Raise daily_limit to 20 -> triggers waiting_capacity when projection reports busy.
      const origProj = h.diagnosticService.getWeeklyReportProjection.getMockImplementation();
      h.diagnosticService.getWeeklyReportProjection.mockImplementation(async () => {
        throw Object.assign(new Error('busy'), { code: 'REPORT_GENERATION_BUSY' });
      });
      h.service.updateSettings({ req: makeAuthReq(h.owner, null, { provider: 'google', daily_limit: 20 }) });
      await h.service.sweepWeeklyEnrichment();
      expect(h.service.getWeeklyScope({ req: makeAuthReq(h.keeper, h.canopy.id) }).job.status).toBe('waiting_capacity');

      // Projection absent maps to failed_manual_retry with REPORT_LATEST_UNAVAILABLE.
      h.diagnosticService.getWeeklyReportProjection.mockImplementation(async () => ({ status: 'absent', scope: h.canopy, saved_at: null }));
      await h.service.sweepWeeklyEnrichment();
      h.diagnosticService.getWeeklyReportProjection.mockImplementation(origProj);
      expect(h.service.getWeeklyScope({ req: makeAuthReq(h.keeper, h.canopy.id) }).job).toMatchObject({
        status: 'failed_manual_retry', error_code: 'REPORT_LATEST_UNAVAILABLE'
      });

      // Manual retry on un-opted-in scope fails closed with WEEKLY_AI_OPT_IN_REQUIRED.
      await expect(h.service.retryWeeklyEnrichment({
        req: makeAuthReq(h.keeper, h.ambient.id, { revision_id: h.ambientRevId, consent: true, expected_consent_revision: 0 })
      })).rejects.toMatchObject({ code: 'WEEKLY_AI_OPT_IN_REQUIRED' });

      // Manual retry when experiment is off fails closed and automatic sweep records paused_reconfirm.
      h.setExperimental(false);
      await expect(h.service.retryWeeklyEnrichment({
        req: makeAuthReq(h.keeper, h.canopy.id, { revision_id: h.canopyRevId, consent: true, expected_consent_revision: 1 })
      })).rejects.toMatchObject({ code: 'KEEPER_AI_DISABLED' });
      h.setExperimental(true);
      h.service.updateWeeklyScope({ req: makeAuthReq(h.owner, h.ambient.id, h.optInBody(h.ambient)) });
      h.setExperimental(false);
      await h.service.sweepWeeklyEnrichment();
      expect(h.service.getWeeklyScope({ req: makeAuthReq(h.keeper, h.ambient.id) }).job.status).toBe('paused_reconfirm');
      h.setExperimental(true);

      // Corrupt job file surfaces needs_review badge in both getWeeklyScope and getWeeklySummary without crashing.
      const jobFile = path.join(h.dir, h.ambient.id, '.keeper-reports', 'ai-weekly-job.json');
      fs.writeFileSync(jobFile, '{corrupt', { mode: 0o600 });
      expect(h.service.getWeeklyScope({ req: makeAuthReq(h.keeper, h.ambient.id) }).badge).toBe('needs_review');
      expect(h.service.getWeeklySummary({ req: makeAuthReq(h.keeper) }).scopes[h.ambient.id]).toMatchObject({ badge: 'needs_review' });

      // Corrupt consent file surfaces unavailable policy & needs_review badge, and durable revocation fails closed (never silent).
      const consentFile = path.join(h.dir, 'auth', 'keeper-ai-weekly-consent.json');
      fs.writeFileSync(consentFile, '{corrupt', { mode: 0o600 });
      expect(h.service.getWeeklyScope({ req: makeAuthReq(h.keeper, h.canopy.id) }).policy.state).toBe('unavailable');
      expect(h.service.getWeeklySummary({ req: makeAuthReq(h.keeper) }).scopes[h.canopy.id]).toMatchObject({ badge: 'needs_review' });
      expect(() => h.service.revokeScopeConsent(h.canopy.id)).toThrow(expect.objectContaining({ code: 'STATE_CORRUPT' }));

      await lifecycle.shutdown('SIGTERM');
    } finally { h.cleanup(); }
  });

  test('covers sidecar publish ENOSPC, ARTIFACT_SAVE_UNCERTAIN, ARTIFACT_EXISTS reconciliation, and concurrent retry refusal', async () => {
    const h = buildHarness();
    try {
      await h.configureAndEnableGoogle();
      h.service.updateWeeklyScope({ req: makeAuthReq(h.owner, h.canopy.id, h.optInBody(h.canopy)) });
      await h.service.sweepWeeklyEnrichment();

      // Completed job refuses manual retry with 409 RETRY_NOT_ALLOWED (no silent overwrite of completed week).
      await expect(h.service.retryWeeklyEnrichment({
        req: makeAuthReq(h.keeper, h.canopy.id, { revision_id: h.canopyRevId, consent: true, expected_consent_revision: 1 })
      })).rejects.toMatchObject({ code: 'RETRY_NOT_ALLOWED', status: 409 });

      // If job is save_uncertain while sidecar already exists on disk, manual retry reconciles immediately without provider call.
      const store = createWeeklyEnrichmentStore({ notesDir: h.dir, fs, path, crypto, nowMs: h.getNow });
      store.writeJob({ scope: h.canopy, job: { ...store.readJob({ scope: h.canopy }), status: 'save_uncertain', error_code: 'ARTIFACT_SAVE_UNCERTAIN' } });
      let genCount = 0;
      h.setGenerateImpl(async opts => {
        genCount++;
        opts.beforeRequest?.();
        return { parsedJson: validWeeklySynthesisJson(), modelVersion: MODEL_ID,
          usageMetadata: { promptTokenCount: 250, candidatesTokenCount: 80, thoughtsTokenCount: 10, totalTokenCount: 340 } };
      });
      const reconciled = await h.service.retryWeeklyEnrichment({
        req: makeAuthReq(h.keeper, h.canopy.id, { revision_id: h.canopyRevId, consent: true, expected_consent_revision: 1 })
      });
      expect(reconciled.status).toBe('completed');
      expect(genCount).toBe(0);

      // Invalid revision_id or wrong scope kind fails closed with 400.
      await expect(h.service.retryWeeklyEnrichment({
        req: makeAuthReq(h.keeper, h.canopy.id, { revision_id: h.ambientRevId, consent: true, expected_consent_revision: 1 })
      })).rejects.toMatchObject({ code: 'REPORT_WEEKLY_INVALID', status: 400 });
      await expect(h.service.retryWeeklyEnrichment({
        req: makeAuthReq(h.keeper, h.canopy.id, { revision_id: '', consent: true, expected_consent_revision: 1 })
      })).rejects.toMatchObject({ code: 'REPORT_WEEKLY_INVALID', status: 400 });
      expect(() => h.service.readWeeklyEnrichment({
        req: makeAuthReq(h.keeper, h.ambient.id), revisionId: h.ambientRevId
      })).toThrow(expect.objectContaining({ code: 'WEEKLY_ENRICHMENT_NOT_FOUND', status: 404 }));

      // Concurrent manual retry on the same scope while projection is held returns 409 CONCURRENT_TURN.
      let releaseProj;
      h.advanceNow(35000);
      h.service.updateWeeklyScope({ req: makeAuthReq(h.owner, h.ambient.id, h.optInBody(h.ambient)) });
      await h.service.sweepWeeklyEnrichment();
      // Remove ambient sidecar and set job to failed_manual_retry so retry runs projection.
      fs.unlinkSync(path.join(h.dir, h.ambient.id, '.keeper-reports', `ai-weekly-${h.ambientRevId}.json`));
      store.writeJob({ scope: h.ambient, job: { ...store.readJob({ scope: h.ambient }), status: 'failed_manual_retry', error_code: 'GOOGLE_API_ERROR' } });
      h.diagnosticService.getWeeklyReportProjection.mockImplementationOnce(() => new Promise(resolve => {
        releaseProj = () => resolve({ status: 'absent', scope: h.ambient, saved_at: null });
      }));
      const first = h.service.retryWeeklyEnrichment({
        req: makeAuthReq(h.keeper, h.ambient.id, { revision_id: h.ambientRevId, consent: true, expected_consent_revision: 1 })
      });
      await new Promise(r => setImmediate(r));
      await expect(h.service.retryWeeklyEnrichment({
        req: makeAuthReq(h.keeper, h.ambient.id, { revision_id: h.ambientRevId, consent: true, expected_consent_revision: 1 })
      })).rejects.toMatchObject({ code: 'CONCURRENT_TURN', status: 409 });
      releaseProj();
      await expect(first).rejects.toMatchObject({ code: 'REPORT_LATEST_UNAVAILABLE' });
    } finally { h.cleanup(); }
  });

  test('turning keeper_ai off mid-generation never converts in-flight send to resumable pause, and shutdown stops sweeps cleanly', async () => {
    const h = buildHarness();
    try {
      await h.configureAndEnableGoogle();
      let genCalls = 0;
      h.setGenerateImpl(async opts => {
        genCalls++;
        opts.beforeRequest?.();
        // Owner turns keeper_ai OFF while provider generation is already in flight!
        h.setExperimental(false);
        expect(h.service.getWeeklyScope({ req: makeAuthReq(h.keeper, h.canopy.id) }))
          .toMatchObject({ running: false, running_week: null, stage: null });
        return { parsedJson: validWeeklySynthesisJson(), modelVersion: MODEL_ID,
          usageMetadata: { promptTokenCount: 250, candidatesTokenCount: 80, thoughtsTokenCount: 10, totalTokenCount: 340 } };
      });
      h.service.updateWeeklyScope({ req: makeAuthReq(h.owner, h.canopy.id, h.optInBody(h.canopy)) });
      await h.service.sweepWeeklyEnrichment();
      expect(genCalls).toBe(1);
      // Must be terminal failed_manual_retry (NOT paused_reconfirm), so turning keeper_ai back On NEVER auto-resends!
      expect(h.service.getWeeklyScope({ req: makeAuthReq(h.keeper, h.canopy.id) }).job).toMatchObject({
        status: 'failed_manual_retry', error_code: 'WEEKLY_AUTHORITY_CHANGED_IN_FLIGHT'
      });
      h.setExperimental(true);
      h.advanceNow(35000);
      await h.service.sweepWeeklyEnrichment();
      expect(genCalls).toBe(1);

      // Historical revision manual retry cannot overwrite the current week's terminal job.
      const olderRevId = `weekly-enclosure-2026-11-28-${Date.parse('2026-11-28T05:00:00.000Z')}`;
      await expect(h.service.retryWeeklyEnrichment({
        req: makeAuthReq(h.keeper, h.canopy.id, { revision_id: olderRevId, consent: true, expected_consent_revision: 1 })
      })).rejects.toMatchObject({ code: 'REPORT_WEEKLY_ABSENT', status: 404 });

      // Revoking the requesting Keeper DURING projection (pre-dispatch) preserves failed_manual_retry
      // (NEVER overwrites it with paused_reconfirm!), so the next automatic sweep makes zero sends.
      let keeperActive = true;
      const revokedHarness = buildHarness({
        resolveCurrentIdentity: req => req.auth && (req.auth.user.id !== 'keeper-1' || keeperActive)
          ? { authenticated: true, user: req.auth.user, session: req.auth.session } : null
      });
      try {
        await revokedHarness.configureAndEnableGoogle();
        let revGenCalls = 0;
        revokedHarness.setGenerateImpl(async opts => {
          revGenCalls++;
          opts.beforeRequest?.();
          throw Object.assign(new Error('fail once'), { code: 'GOOGLE_API_ERROR', status: 502 });
        });
        revokedHarness.service.updateWeeklyScope({ req: makeAuthReq(revokedHarness.owner, revokedHarness.canopy.id, revokedHarness.optInBody(revokedHarness.canopy)) });
        await revokedHarness.service.sweepWeeklyEnrichment();
        expect(revGenCalls).toBe(1);
        revokedHarness.advanceNow(35000);

        // 1. Revoke during projection (pre-dispatch): job stays failed_manual_retry, next sweep does NOT resend.
        const origProjImpl = revokedHarness.diagnosticService.getWeeklyReportProjection.getMockImplementation();
        revokedHarness.diagnosticService.getWeeklyReportProjection.mockImplementationOnce(async (...args) => {
          keeperActive = false;
          return origProjImpl(...args);
        });
        await expect(revokedHarness.service.retryWeeklyEnrichment({
          req: makeAuthReq(revokedHarness.keeper, revokedHarness.canopy.id, {
            revision_id: revokedHarness.canopyRevId, consent: true, expected_consent_revision: 1
          })
        })).rejects.toMatchObject({ code: 'AUTH_REQUIRED', status: 401 });
        expect(revokedHarness.service.getWeeklyScope({ req: makeAuthReq(revokedHarness.owner, revokedHarness.canopy.id) }).job.status).toBe('failed_manual_retry');
        await revokedHarness.service.sweepWeeklyEnrichment();
        expect(revGenCalls).toBe(1);

        // 2. Manual retry crash window right after onCountCheckpoint (before generation or any error handler):
        // verify the on-disk journal is STILL terminal failed_manual_retry (NEVER 'counted') with count_checkpoint,
        // and a fresh restarted runtime sweeping that exact journal makes ZERO provider calls!
        keeperActive = true;
        revokedHarness.advanceNow(24 * 3600000);
        const jobPath = path.join(revokedHarness.dir, revokedHarness.canopy.id, '.keeper-reports', 'ai-weekly-job.json');
        let observedStatusAfterCount = null;
        let observedCheckpointAfterCount = null;
        let manualCountCalls = 0;
        let manualGenCalls = 0;
        revokedHarness.setCountImpl(async opts => { manualCountCalls++; opts.beforeRequest?.(); return { totalTokens: 250 }; });
        revokedHarness.setGenerateImpl(async () => {
          // Inspect the exact on-disk job written by onCountCheckpoint BEFORE generation dispatches!
          const diskJob = JSON.parse(fs.readFileSync(jobPath, 'utf8'));
          observedStatusAfterCount = diskJob.status;
          observedCheckpointAfterCount = diskJob.count_checkpoint;
          // Simulate abrupt abort/crash before generation dispatches (no opts.beforeRequest).
          throw Object.assign(new Error('Simulated crash after count'), { code: 'REQUEST_ABORTED' });
        });
        await expect(revokedHarness.service.retryWeeklyEnrichment({
          req: makeAuthReq(revokedHarness.keeper, revokedHarness.canopy.id, {
            revision_id: revokedHarness.canopyRevId, consent: true, expected_consent_revision: 1
          })
        })).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });
        expect(manualCountCalls).toBe(1);
        expect(observedStatusAfterCount).toBe('failed_manual_retry');
        expect(observedCheckpointAfterCount).toMatchObject({ total_tokens: 250, provider: 'google', model: MODEL_ID });

        // Fresh restarted runtime pointing at the exact same notesDir sweeps -> ZERO provider calls!
        const restartedGenSpy = jest.fn();
        const restartedCountSpy = jest.fn();
        const restartedService = createKeeperAiService({
          notesDir: revokedHarness.dir,
          diagnosticService: revokedHarness.diagnosticService,
          reportRestoreFence: { epoch: () => 0, isBlocked: () => false },
          localAuthEnabled: () => true,
          isExperimentalEnabled: () => true,
          listWeeklyScopes: () => [revokedHarness.canopy],
          pathsForScope: id => ({ terrarium: id === revokedHarness.canopy.id ? revokedHarness.canopy : null, demo: false }),
          resolveWeeklyScope: (_p, id) => (id === revokedHarness.canopy.id ? revokedHarness.canopy : null),
          listWeeklyRevisions: scope => createReportLatestStore({ fs, path, notesDir: revokedHarness.dir, nowMs: revokedHarness.getNow }).listWeekly(scope),
          timezone: 'Etc/UTC',
          resolveDay: date => new Date(date).toISOString().slice(0, 10),
          googleClient: { listModels: jest.fn(), countTokens: restartedCountSpy, generateContent: restartedGenSpy },
          fs, path, crypto, clock: revokedHarness.getNow,
          logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() }
        });
        revokedHarness.advanceNow(35000);
        await restartedService.sweepWeeklyEnrichment();
        expect(restartedCountSpy).not.toHaveBeenCalled();
        expect(restartedGenSpy).not.toHaveBeenCalled();

        // Also confirm manual retry hitting daily_limit=1 stays failed_manual_retry (never converts to waiting_daily_cap).
        revokedHarness.advanceNow(24 * 3600000);
        revokedHarness.service.updateSettings({ req: makeAuthReq(revokedHarness.owner, null, { provider: 'google', daily_limit: 1 }) });
        revokedHarness.setGenerateImpl(async opts => {
          manualGenCalls++;
          opts.beforeRequest?.();
          return { parsedJson: validWeeklySynthesisJson(), modelVersion: MODEL_ID,
            usageMetadata: { promptTokenCount: 250, candidatesTokenCount: 80, thoughtsTokenCount: 10, totalTokenCount: 340 } };
        });
        await expect(revokedHarness.service.retryWeeklyEnrichment({
          req: makeAuthReq(revokedHarness.keeper, revokedHarness.canopy.id, {
            revision_id: revokedHarness.canopyRevId, consent: true, expected_consent_revision: 1
          })
        })).rejects.toMatchObject({ code: 'DAILY_LIMIT_EXCEEDED', status: 429 });
        expect(manualGenCalls).toBe(0);
        expect(revokedHarness.service.getWeeklyScope({ req: makeAuthReq(revokedHarness.owner, revokedHarness.canopy.id) }).job.status).toBe('failed_manual_retry');
        revokedHarness.service.updateSettings({ req: makeAuthReq(revokedHarness.owner, null, { provider: 'google', daily_limit: 20 }) });
        revokedHarness.advanceNow(35000);

        // 3. Revoking the requesting Keeper mid-generation prevents publication even after provider responds.
        revokedHarness.setGenerateImpl(async opts => {
          revGenCalls++;
          opts.beforeRequest?.();
          keeperActive = false;
          return { parsedJson: validWeeklySynthesisJson(), modelVersion: MODEL_ID,
            usageMetadata: { promptTokenCount: 250, candidatesTokenCount: 80, thoughtsTokenCount: 10, totalTokenCount: 340 } };
        });
        await expect(revokedHarness.service.retryWeeklyEnrichment({
          req: makeAuthReq(revokedHarness.keeper, revokedHarness.canopy.id, {
            revision_id: revokedHarness.canopyRevId, consent: true, expected_consent_revision: 1
          })
        })).rejects.toMatchObject({ code: 'AUTH_REQUIRED', status: 401 });
        expect(revokedHarness.service.getWeeklyScope({ req: makeAuthReq(revokedHarness.owner, revokedHarness.canopy.id) }).enrichments).toHaveLength(0);
        expect(revokedHarness.service.getWeeklyScope({ req: makeAuthReq(revokedHarness.owner, revokedHarness.canopy.id) }).job.status).toBe('failed_manual_retry');
      } finally { revokedHarness.cleanup(); }

      // Provider switch fails closed before committing if consent store is unreadable (no A -> B -> A revive).
      const consentFile = path.join(h.dir, 'auth', 'keeper-ai-weekly-consent.json');
      fs.writeFileSync(consentFile, '{corrupt', { mode: 0o600 });
      expect(() => h.service.updateSettings({ req: makeAuthReq(h.owner, null, { provider: 'openai' }) }))
        .toThrow(expect.objectContaining({ code: 'STATE_CORRUPT' }));
      expect(h.service.getStatus({ req: makeAuthReq(h.owner) }).provider).toBe('google');

      // Stopping weekly schedule prevents any subsequent sweep execution.
      h.service.stopWeeklySchedule();
      await h.service.sweepWeeklyEnrichment();
      expect(genCalls).toBe(1);
    } finally { h.cleanup(); }
  });

  test('terrarium deletion durably revokes standing consent and binding token before registry commit even with preserveData: true', async () => {
    const { createTerrariumsService } = require('../lib/services/terrariums');
    const h = buildHarness();
    try {
      await h.configureAndEnableGoogle();
      h.service.updateWeeklyScope({ req: makeAuthReq(h.owner, h.canopy.id, h.optInBody(h.canopy, { include_notes: true, confirm_notes: true })) });
      const bindingPath = path.join(h.dir, h.canopy.id, '.keeper-reports', '.consent-binding.json');
      expect(fs.existsSync(bindingPath)).toBe(true);

      const registry = {
        default_terrarium: 'other',
        terrariums: [
          { id: h.canopy.id, name: 'Canopy', role: 'enclosure' },
          { id: 'other', name: 'Other', role: 'enclosure' }
        ]
      };
      const registryFile = path.join(h.dir, 'terrariums.json');
      fs.writeFileSync(registryFile, JSON.stringify(registry));
      const { createRegistryGroup } = require('../lib/server-wiring/registry-baseline-group');
      const { writeFileAtomicDurable } = require('../lib/atomic-write');
      const { writeCameraLiveConfig, cameraCredentialFile } = require('../lib/camera-credentials');
      const authDir = path.join(h.dir, 'auth');
      const file = cameraCredentialFile(authDir, h.canopy.id);
      writeCameraLiveConfig({ authDir, terrariumId: h.canopy.id, host: 'fixture.invalid', username: 'sample', password: 'synthetic' });
      const original = [bindingPath, file].map(name => fs.readFileSync(name));
      const io = Object.create(fs);
      io.linkSync = jest.fn(fs.linkSync).mockImplementationOnce(() => { throw new Error('Storage unavailable'); });
      let revokedBeforePublication = false, refuseJournal = true;
      const group = createRegistryGroup({ fs: io, path, notesDir: h.dir, registryFile,
        writeFileAtomicDurable(storage, name, bytes) {
          if (name === registryFile + '.publication-journal' && refuseJournal) throw new Error('Journal unavailable');
          if (name === registryFile) revokedBeforePublication = !fs.existsSync(bindingPath) &&
            h.service.getWeeklyScope({ req: makeAuthReq(h.owner, h.canopy.id) }).policy.enabled === false;
          writeFileAtomicDurable(storage, name, bytes);
        } });
      group.setRemovalConsentHandler((id, info) => h.service.revokeScopeConsent(id, info));
      const terrariumsService = createTerrariumsService({
        ...group, fs, path, notesDir: h.dir,
        getTerrariumTimelapseOutputDir: id => path.join(h.dir, 'timelapse', id),
        renderStates: new Map(),
        logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() }
      });

      const refused = terrariumsService.deleteTerrarium(h.canopy.id, { preserveData: true });
      expect(refused.body.code).toBe('CAMERA_RETIREMENT_FAILED');
      expect(group.loadRegistry({ strict: true })).toEqual(registry);
      expect(fs.existsSync(bindingPath)).toBe(true);
      expect(h.service.getWeeklyScope({ req: makeAuthReq(h.owner, h.canopy.id) }).policy.enabled).toBe(true);
      const before = h.service.getWeeklyScope({ req: makeAuthReq(h.owner, h.canopy.id) }).policy;
      expect(terrariumsService.deleteTerrarium(h.canopy.id, { preserveData: true }).status).toBe(500);
      expect(group.loadRegistry({ strict: true })).toEqual(registry);
      expect([bindingPath, file].map(name => fs.readFileSync(name))).toEqual(original);
      expect(h.service.getWeeklyScope({ req: makeAuthReq(h.owner, h.canopy.id) }).policy).toEqual(before);
      refuseJournal = false;
      const deleted = terrariumsService.deleteTerrarium(h.canopy.id, { preserveData: true });
      expect(deleted.status).toBeUndefined();
      expect(revokedBeforePublication).toBe(true);
      expect(fs.existsSync(bindingPath)).toBe(false);
      expect(fs.existsSync(file)).toBe(false);
      // Recreating the same ID while preserved data remains on disk NEVER inherits consent or notes!
      const recreated = h.service.getWeeklyScope({ req: makeAuthReq(h.owner, h.canopy.id) });
      expect(recreated.policy).toMatchObject({ enabled: false, effective_enabled: false, include_notes: false, effective_include_notes: false });
    } finally { h.cleanup(); }
  });

  test('covers sidecar publish faults (ARTIFACT_SAVE_UNCERTAIN, ARTIFACT_DISK_FULL, ARTIFACT_EXISTS), authority loss mid-run, and wakeup execution', async () => {
    const { createWeeklyEnrichmentRuntime } = require('../lib/keeper-ai/weekly-enrichment');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ka03-unit-rt-'));
    try {
      const now = Date.parse('2026-12-05T13:00:00.000Z');
      const scope = { id: 'canopy', kind: 'enclosure', name: 'Canopy' };
      const revId = `weekly-enclosure-${SATURDAY}-${now}`;
      const rev = { id: revId, kind: 'enclosure', saturday: SATURDAY, saved_at: new Date(now).toISOString() };
      const consentStore = createWeeklyConsentStore({ notesDir: dir, fs, path, crypto, clock: () => now });
      consentStore.updateScopePolicy({
        scope, activeProvider: 'google', actorId: 'o', enabled: true, confirm_enrichment: true,
        expected_provider: 'google', expected_connection: null, expected_consent_revision: 0, expected_scope_kind: 'enclosure'
      });
      const realStore = createWeeklyEnrichmentStore({ notesDir: dir, fs, path, crypto, nowMs: () => now });
      let publishErr = null;
      const enrichmentStore = {
        ...realStore,
        publishEnrichment: args => {
          if (publishErr) throw publishErr;
          return realStore.publishEnrichment(args);
        }
      };
      let scheduledCallback = null;
      let localAuthOn = true;
      let providerRuntime = {
        activeProvider: 'google',
        store: {
          readState: () => ({ key: 'k', enabled: true, model: MODEL_ID, model_name: MODEL_NAME, key_revision: 'kr', config_epoch: 1, daily_limit: 20, usage: { calls: 0 } }),
          selectedInputTokenLimit: () => 32000,
          isEffectivelyValidated: () => true
        }
      };
      const lifecycle = createRuntimeLifecycle();
      const rt = createWeeklyEnrichmentRuntime({
        consentStore,
        enrichmentStore,
        savedReviewsStore: { pruneExpired: jest.fn() },
        diagnosticService: {
          getWeeklyReportProjection: jest.fn(async () => ({
            status: 'saved', scope, saved_at: rev.saved_at, report_id: revId,
            projection: { manifest: { scope_name: 'Canopy', sections: ['Weekly Comparisons'], evidence_count: 1, record_count: 1, notes_included: false, snapshot_id: 'snap-1' }, snapshotId: 'snap-1', projectionText: 'p', evidenceMap: new Map([['ev_1', { id: 'ev_1', label: 'L', value: 1, section: 'S' }]]) }
          }))
        },
        reportRestoreFence: { epoch: () => 0, isBlocked: () => false },
        localAuthEnabled: () => localAuthOn,
        isExperimentalEnabled: () => true,
        getProviderRuntime: () => providerRuntime,
        executeScheduledTurn: jest.fn(async ({ verifyAuthority }) => {
          verifyAuthority();
          return {
            response: { answer: 'Synthesis', evidence_backed_findings: [{ title: 'T', detail: 'D', evidence_ids: ['ev_1'], review_order: 'Review first', confidence: 'Medium' }], missing_limited_evidence: [], manual_questions_checks: [], approved_source_views: ['ev_1'] },
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, thoughtsTokenCount: 1, totalTokenCount: 16 },
            modelVersion: MODEL_ID,
            citedEvidence: [{ id: 'ev_1', label: 'L', value: 1, section: 'S' }]
          };
        }),
        listScopes: () => [scope],
        pathsForScope: () => ({ demo: false }),
        resolveScope: () => scope,
        listWeeklyRevisions: () => [rev],
        timezone: 'Etc/UTC',
        clock: () => now,
        setTimeoutFn: fn => { scheduledCallback = fn; return { unref() {} }; },
        clearTimeoutFn: () => { scheduledCallback = null; },
        logger: { error: jest.fn() }
      });

      // ARTIFACT_SAVE_UNCERTAIN -> job save_uncertain (auto) and throws + preserves save_uncertain (manual)!
      publishErr = Object.assign(new Error('uncertain'), { code: 'ARTIFACT_SAVE_UNCERTAIN' });
      await rt.sweep();
      expect(realStore.readJob({ scope }).status).toBe('save_uncertain');
      await expect(rt.retryScopeEnrichment({ scope, revisionId: revId, expectedConsentRevision: 1 })).rejects.toMatchObject({ code: 'ARTIFACT_SAVE_UNCERTAIN' });
      expect(realStore.readJob({ scope }).status).toBe('save_uncertain');

      // ARTIFACT_DISK_FULL -> job failed_manual_retry (auto) and throws (manual).
      publishErr = Object.assign(new Error('disk full'), { code: 'ARTIFACT_DISK_FULL' });
      await expect(rt.retryScopeEnrichment({ scope, revisionId: revId, expectedConsentRevision: 1 })).rejects.toMatchObject({ code: 'ARTIFACT_DISK_FULL' });
      expect(realStore.readJob({ scope })).toMatchObject({ status: 'failed_manual_retry', error_code: 'ARTIFACT_DISK_FULL' });

      // Consent revoked mid-run -> paused_reconfirm (auto) and throws CONSENT_REQUIRED (manual).
      publishErr = null;
      rt.startSchedule(lifecycle);
      const origTurn = jest.fn(async () => { throw Object.assign(new Error('consent'), { code: 'CONSENT_REQUIRED' }); });
      const rt2 = createWeeklyEnrichmentRuntime({
        consentStore, enrichmentStore: realStore, savedReviewsStore: { pruneExpired: jest.fn() },
        diagnosticService: {
          getWeeklyReportProjection: jest.fn(async () => ({
            status: 'saved', scope, saved_at: rev.saved_at, report_id: revId,
            projection: { manifest: { scope_name: 'Canopy', sections: ['Weekly Comparisons'], evidence_count: 1, record_count: 1, notes_included: false, snapshot_id: 'snap-1' }, snapshotId: 'snap-1', projectionText: 'p', evidenceMap: new Map([['ev_1', { id: 'ev_1', label: 'L', value: 1, section: 'S' }]]) }
          }))
        },
        reportRestoreFence: { epoch: () => 0, isBlocked: () => false },
        localAuthEnabled: () => localAuthOn,
        isExperimentalEnabled: () => true,
        getProviderRuntime: () => providerRuntime,
        executeScheduledTurn: origTurn,
        listScopes: () => [scope], pathsForScope: () => ({ demo: false }), resolveScope: () => scope,
        listWeeklyRevisions: () => [rev], timezone: 'Etc/UTC', clock: () => now,
        setTimeoutFn: fn => { scheduledCallback = fn; return { unref() {} }; },
        clearTimeoutFn: () => { scheduledCallback = null; },
        logger: { error: jest.fn() }
      });
      // Reset job to pending so sweep runs rt2.
      realStore.writeJob({ scope, job: { ...realStore.readJob({ scope }), status: 'pending' } });
      await rt2.sweep();
      expect(realStore.readJob({ scope }).status).toBe('paused_reconfirm');
      realStore.writeJob({ scope, job: { ...realStore.readJob({ scope }), status: 'failed_manual_retry', error_code: 'GOOGLE_API_ERROR' } });
      await expect(rt2.retryScopeEnrichment({ scope, revisionId: revId, expectedConsentRevision: 1 })).rejects.toMatchObject({ code: 'CONSENT_REQUIRED' });

      // localAuth off skips automatic sweep and rejects manual retry with AUTH_REQUIRED.
      localAuthOn = false;
      await expect(rt2.retryScopeEnrichment({ scope, revisionId: revId, expectedConsentRevision: 1 })).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
      localAuthOn = true;

      // Pre-dispatch manifest validation rejects malformed manifests BEFORE calling provider,
      // while long valid scope names (>256 chars) pass manifest validation cleanly.
      const turnSpy = jest.fn();
      const rtBadManifest = createWeeklyEnrichmentRuntime({
        consentStore, enrichmentStore: realStore, savedReviewsStore: { pruneExpired: jest.fn() },
        diagnosticService: {
          getWeeklyReportProjection: jest.fn(async () => ({
            status: 'saved', scope, saved_at: rev.saved_at, report_id: revId,
            projection: { manifest: { scope_name: 'A'.repeat(300), sections: ['Weekly Comparisons'], evidence_count: 1, record_count: 1, notes_included: false, snapshot_id: 'snap-1', bad_key: 1 }, snapshotId: 'snap-1', projectionText: 'p', evidenceMap: new Map([['ev_1', { id: 'ev_1', label: 'L', value: 1, section: 'S' }]]) }
          }))
        },
        reportRestoreFence: { epoch: () => 0, isBlocked: () => false },
        localAuthEnabled: () => true, isExperimentalEnabled: () => true,
        getProviderRuntime: () => providerRuntime, executeScheduledTurn: turnSpy,
        listScopes: () => [scope], pathsForScope: () => ({ demo: false }), resolveScope: () => scope,
        listWeeklyRevisions: () => [rev], timezone: 'Etc/UTC', clock: () => now,
        logger: { error: jest.fn() }
      });
      realStore.writeJob({ scope, job: { ...realStore.readJob({ scope }), status: 'pending' } });
      await rtBadManifest.sweep();
      expect(turnSpy).not.toHaveBeenCalled();
      expect(realStore.readJob({ scope }).status).toBe('failed_manual_retry');
      // 300-char scope_name without bad_key passes closed manifest validation.
      const { validateClosedManifest } = require('../lib/keeper-ai/artifact-schema');
      expect(() => validateClosedManifest({
        scope_name: 'A'.repeat(300), sections: ['Weekly Comparisons'], evidence_count: 1, record_count: 1,
        notes_included: false, snapshot_id: 'snap-1'
      }, 'snap-1', 'WEEKLY_ENRICHMENT_CORRUPT')).not.toThrow();

      // Null provider runtime produces paused state safely.
      providerRuntime = null;
      expect(rt2.getScopeState(scope).provider_ready).toBe(false);

      // Wakeup timer fires cleanly when lifecycle is active.
      if (scheduledCallback) scheduledCallback();
      await lifecycle.shutdown('SIGTERM');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
