'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const request = require('supertest');
const { createDiagnosticService } = require('../lib/services/diagnostic');
const { createKeeperAiService } = require('../lib/services/keeper-ai');
const { createKeeperAiRouter } = require('../routes/keeper-ai');
const { createReportExecutionGroup } = require('../lib/server-wiring/report-execution-group');
const { createReportLatestStore } = require('../lib/report-latest-store');
const { createStateStore } = require('../lib/keeper-ai/state-store');
const { VALIDATION_CONTRACT_VERSION } = require('../lib/keeper-ai/constants');
const { buildReportProjection } = require('../lib/keeper-ai/report-projection');
const { AS_OF, createService, makePaths } = require('./helpers/report-service-fixture');

describe('Keeper AI latest report projection through supervised executor', () => {
  let root;
  let spoolRoot;
  let paths;
  let executor;
  let diagnosticService;
  let latestStore;
  let providerFetch;
  let currentUser;
  let currentRestoreEpoch;
  let currentWorkspace;
  let stateStore;
  let seededState;
  let expectedReport;
  const model = { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' };

  function makeKeeperService(diagnostics) {
    return createKeeperAiService({
      notesDir: root,
      diagnosticService: diagnostics,
      reportRestoreFence: { epoch: () => currentRestoreEpoch, isBlocked: () => false },
      resolveCurrentScope: req => ({ canonicalTerrariumId: req.tPaths.terrarium.id,
        workspaceKey: currentWorkspace, isDemo: false, tPaths: req.tPaths }),
      localAuthEnabled: () => true,
      getLocalAuthService: () => ({ sessionFromRequest: () => ({
        user: currentUser,
        session: { id: `session-${currentUser.id}`, userId: currentUser.id, expiresAt: '2026-10-13T12:00:00.000Z' }
      }) }),
      fetch: providerFetch,
      clock: () => Date.parse(AS_OF)
    });
  }

  function makeApp(service) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.auth = { user: currentUser };
      req.tPaths = { ...paths, terrariumId: paths.terrarium.id, workspaceKey: root };
      next();
    });
    app.use(createKeeperAiRouter({ service }));
    return app;
  }

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'keeper-latest-child-'));
    spoolRoot = path.join(root, 'spool');
    fs.mkdirSync(spoolRoot, { recursive: true, mode: 0o700 });
    paths = makePaths(root);
    paths.workspaceKey = root;
    fs.mkdirSync(paths.observationsDir, { recursive: true });
    fs.writeFileSync(path.join(paths.observationsDir, '2026-10-12-observations.jsonl'), JSON.stringify({
      type: 'caretaker_note', timestamp: '2026-10-12T10:00:00.000Z', note: 'Private keeper note for opt-in test.'
    }) + '\n');
    fs.writeFileSync(paths.baselineJsonFile, JSON.stringify({
      environment_targets: { temperature_day: { min_c: 24, max_c: 28 }, humidity_day: { min_pct: 60, max_pct: 75 }, source: 'manual' }
    }));

    const compiler = createService(root, { dateFactory: () => new Date(AS_OF) });
    const generated = await compiler.service.buildReport(paths, { timeframe: '2' });
    expect(generated.status).toBeUndefined();
    expectedReport = generated.body;

    latestStore = createReportLatestStore({ fs, path, notesDir: root, dateFactory: () => new Date(AS_OF) });
    latestStore.publish({ id: paths.terrarium.id, kind: 'enclosure' }, expectedReport, { reportId: 'rep-ai-projection-1' });
    executor = createReportExecutionGroup({ fs, path, notesDir: root, spoolRoot, sensorHistorySource: 'pi', piBaseUrl: '' });
    diagnosticService = createDiagnosticService({
      fs, path, notesDir: root, reportLatestStore: latestStore, reportExecutor: executor,
      resolveRegisteredReportScope: id => ({ id, kind: 'enclosure' }),
      reportRestoreFence: { epoch: () => 1, isBlocked: () => false },
      isReferenceZone: () => false,
      logger: { error() {}, info() {}, warn() {} }
    });

    providerFetch = jest.fn();
    currentUser = { id: 'keeper-1', role: 'keeper', name: 'Keeper' };
    currentRestoreEpoch = 1;
    currentWorkspace = root;
    stateStore = createStateStore({ notesDir: root, clock: () => new Date(AS_OF) });
    seededState = {
      key: 'AIzaSyD-test-key-never-dispatched', key_revision: 'key-revision-1', model: model.id, model_name: model.name,
      enabled: true, validated_key_revision: 'key-revision-1', validated_model: model.id,
      validated_model_version: 'gemini-2.5-flash-001', validated_contract: VALIDATION_CONTRACT_VERSION,
      validation_block_reason: null, config_epoch: 1, daily_limit: 20,
      catalog_models: [{ id: model.id, name: model.name, input_token_limit: 100000, output_token_limit: 8192 }],
      catalog_key_revision: 'key-revision-1',
      usage: { day: '2026-10-12', calls: 0, prompt_tokens: 0, output_tokens: 0, thinking_tokens: 0, unknown_usage_calls: 0 }
    };
    stateStore.writeState(seededState);
  });

  afterEach(async () => {
    await executor?.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('real child fixes the wire-handle mismatch, preserves exact projection identity, and closes all resources', async () => {
    const directStore = createService(root, {
      reportLatestStore: latestStore,
      resolveRegisteredReportScope: id => ({ id, kind: 'enclosure' }),
      reportRestoreFence: { epoch: () => 1, isBlocked: () => false }
    }).service;
    const directProjection = await directStore.getLatestReportProjection(paths, paths.terrarium.id,
      { includeNotes: false, model });
    expect(directProjection.projection.snapshotId).toBe(buildReportProjection({ report: expectedReport,
      savedAt: AS_OF, includeNotes: false, model }).snapshotId);
    const directAbsent = await directStore.getLatestReportProjection({ ...paths,
      terrarium: { ...paths.terrarium, id: 'direct-absent' } }, 'direct-absent', { model });
    expect(directAbsent.status).toBe('absent');

    const legacyAdapter = { getLatestReport: (...args) => diagnosticService.getLatestReport(...args) };
    let app = makeApp(makeKeeperService(legacyAdapter));
    const preFixShape = await request(app).post(`/api/keeper-ai/reviews/prepare?terrarium=${paths.terrarium.id}`)
      .send({ saved_at: AS_OF, question: 'Review recorded targets.' });
    expect(preFixShape.status).toBe(409);
    expect(preFixShape.body.preparation).toEqual({ reason: 'saved_report_unavailable' });
    expect(providerFetch).not.toHaveBeenCalled();
    expect(executor.supervisor._activeJobs.size).toBe(0);
    expect(fs.readdirSync(spoolRoot)).toEqual([]);

    app = makeApp(makeKeeperService(diagnosticService));
    const excludedProjection = buildReportProjection({ report: expectedReport, savedAt: AS_OF, includeNotes: false, model });
    const prepared = await request(app).post(`/api/keeper-ai/reviews/prepare?terrarium=${paths.terrarium.id}`)
      .send({ saved_at: AS_OF, question: 'Review recorded targets.', include_notes: false });
    expect(prepared.status).toBe(200);
    expect(prepared.body.manifest.snapshot_id).toBe(excludedProjection.snapshotId);
    expect(prepared.body.manifest.notes_included).toBe(false);
    expect(prepared.body.manifest.evidence_count).toBe(excludedProjection.evidenceMap.size);
    expect(excludedProjection.projectionText).not.toContain('Private keeper note for opt-in test.');
    expect(providerFetch).not.toHaveBeenCalled();

    const target = excludedProjection.evidenceMap.values().next().value;
    expect(target).toBeDefined();
    const evidence = await request(app).get(`/api/keeper-ai/reviews/${prepared.body.review_id}/evidence/${target.id}?terrarium=${paths.terrarium.id}`);
    expect(evidence.status).toBe(200);
    expect(evidence.body).toEqual(target);

    const optedInProjection = buildReportProjection({ report: expectedReport, savedAt: AS_OF, includeNotes: true, model });
    expect([...optedInProjection.evidenceMap.values()].some(item => item.section === 'Caretaker notes')).toBe(true);
    const optedIn = await request(app).post(`/api/keeper-ai/reviews/prepare?terrarium=${paths.terrarium.id}`)
      .send({ saved_at: AS_OF, question: 'Review recorded targets.', include_notes: true });
    expect(optedIn.status).toBe(200);
    expect(optedIn.body.manifest.snapshot_id).toBe(optedInProjection.snapshotId);
    expect(optedIn.body.manifest.notes_included).toBe(true);
    expect(optedIn.body.manifest.snapshot_id).not.toBe(prepared.body.manifest.snapshot_id);
    const noteFact = [...optedInProjection.evidenceMap.values()].find(item => item.section === 'Caretaker notes');
    const noteEvidence = await request(app).get(`/api/keeper-ai/reviews/${optedIn.body.review_id}/evidence/${noteFact.id}?terrarium=${paths.terrarium.id}`);
    expect(noteEvidence.status).toBe(200);
    expect(noteEvidence.body).toEqual(noteFact);
    expect(providerFetch).not.toHaveBeenCalled();

    const stale = await request(app).post(`/api/keeper-ai/reviews/prepare?terrarium=${paths.terrarium.id}`)
      .send({ saved_at: '2026-10-11T12:00:00.000Z', question: 'Review recorded targets.' });
    expect(stale.status).toBe(409);
    expect(stale.body.preparation).toEqual({ reason: 'saved_report_changed' });
    expect(executor.supervisor._activeJobs.size).toBe(0);
    expect(fs.readdirSync(spoolRoot)).toEqual([]);

    latestStore.publish({ id: paths.terrarium.id, kind: 'enclosure' }, expectedReport, { reportId: 'rep-ai-projection-1' });
    const controller = new AbortController();
    const cancelled = diagnosticService.getLatestReportProjection(paths, paths.terrarium.id,
      { includeNotes: false, model, signal: controller.signal });
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ code: 'REPORT_GENERATION_FAILED' });
    expect(executor.supervisor._activeJobs.size).toBe(0);
    expect(fs.readdirSync(spoolRoot)).toEqual([]);
  }, 45000);

  test('concurrent notes choices are independently projected by the real child', async () => {
    const app = makeApp(makeKeeperService(diagnosticService));
    const [withoutNotes, withNotes] = await Promise.all([
      request(app).post(`/api/keeper-ai/reviews/prepare?terrarium=${paths.terrarium.id}`)
        .send({ saved_at: AS_OF, question: 'Review recorded targets.', include_notes: false }),
      request(app).post(`/api/keeper-ai/reviews/prepare?terrarium=${paths.terrarium.id}`)
        .send({ saved_at: AS_OF, question: 'Review recorded targets.', include_notes: true })
    ]);
    expect(withoutNotes.status).toBe(200);
    expect(withNotes.status).toBe(200);
    expect(withoutNotes.body.manifest.notes_included).toBe(false);
    expect(withNotes.body.manifest.notes_included).toBe(true);
    expect(withoutNotes.body.manifest.snapshot_id).not.toBe(withNotes.body.manifest.snapshot_id);
    expect(providerFetch).not.toHaveBeenCalled();
    expect(executor.supervisor._activeJobs.size).toBe(0);
    expect(fs.readdirSync(spoolRoot)).toEqual([]);
  }, 45000);

  test('absent and corrupt snapshots fail closed without retaining child spools', async () => {
    const absent = await diagnosticService.getLatestReportProjection({
      ...paths, terrarium: { ...paths.terrarium, id: 'not-yet-saved' }
    }, 'not-yet-saved', { includeNotes: false, model });
    expect(absent).toMatchObject({ status: 'absent', scope: { id: 'not-yet-saved' }, saved_at: null });
    expect(executor.supervisor._activeJobs.size).toBe(0);
    expect(fs.readdirSync(spoolRoot)).toEqual([]);

    fs.writeFileSync(path.join(root, paths.terrarium.id, '.keeper-reports', 'latest.json'), Buffer.from('not-an-artifact'));
    await expect(diagnosticService.getLatestReportProjection(paths, paths.terrarium.id, { includeNotes: false, model }))
      .rejects.toMatchObject({ code: 'REPORT_LATEST_UNAVAILABLE' });
    expect(executor.supervisor._activeJobs.size).toBe(0);
    expect(fs.readdirSync(spoolRoot)).toEqual([]);
  }, 45000);

  test('a large prior saved slot is decoded in the child while the HTTP loop remains responsive', async () => {
    const largeReport = { ...expectedReport, markdown: 'prior report text '.repeat(750000) };
    latestStore.publish({ id: paths.terrarium.id, kind: 'enclosure' }, largeReport, { reportId: 'rep-large-prior' });
    let retrievalSettled = false;
    const retrieval = diagnosticService.getLatestReportProjection(paths, paths.terrarium.id, { includeNotes: false, model })
      .finally(() => { retrievalSettled = true; });
    let eventLoopTurn = false;
    setImmediate(() => { eventLoopTurn = true; });
    await new Promise(resolve => setImmediate(resolve));
    expect(eventLoopTurn).toBe(true);
    expect(retrievalSettled).toBe(false);
    const result = await retrieval;
    expect(result.status).toBe('saved');
    expect(result.projection.manifest.snapshot_id).toBe(buildReportProjection({ report: largeReport, savedAt: AS_OF, includeNotes: false, model }).snapshotId);
    expect(executor.supervisor._activeJobs.size).toBe(0);
    expect(fs.readdirSync(spoolRoot)).toEqual([]);
  }, 45000);

  test('held real-child awaits recheck authority, restore, workspace, settings and abort before context creation', async () => {
    const original = diagnosticService.getLatestReportProjection;
    async function heldPrepare() {
      let markReady;
      let release;
      const ready = new Promise(resolve => { markReady = resolve; });
      const gate = new Promise(resolve => { release = resolve; });
      diagnosticService.getLatestReportProjection = async (...args) => {
        const result = await original(...args);
        markReady();
        await gate;
        return result;
      };
      const service = makeKeeperService(diagnosticService);
      const controller = new AbortController();
      const req = { auth: { user: currentUser }, query: { terrarium: paths.terrarium.id },
        tPaths: { ...paths, terrariumId: paths.terrarium.id, workspaceKey: root } };
      const pending = service.prepareReview({ req, body: { saved_at: AS_OF, question: 'Review recorded targets.' }, signal: controller.signal });
      await ready;
      return { pending, release, controller, service };
    }
    const reset = () => {
      currentUser = { id: 'keeper-1', role: 'keeper', name: 'Keeper' };
      currentRestoreEpoch = 1;
      currentWorkspace = root;
      stateStore.writeState(seededState);
      diagnosticService.getLatestReportProjection = original;
    };
    const settle = async (reason, mutate, code = 'SNAPSHOT_MISMATCH') => {
      reset();
      const held = await heldPrepare();
      await mutate(held);
      held.release();
      await expect(held.pending).rejects.toMatchObject({ code, ...(reason ? { preparation: { reason } } : {}) });
      diagnosticService.getLatestReportProjection = original;
    };

    await settle(null, async () => { currentUser = { id: 'replacement-keeper', role: 'keeper' }; }, 'STATE_MUTATION_CONFLICT');
    await settle('restore_changed', async () => { currentRestoreEpoch++; });
    await settle('workspace_changed', async () => { currentWorkspace = path.join(root, 'replacement-workspace'); });
    await settle('settings_changed', async ({ service }) => {
      currentUser = { id: 'owner-1', role: 'owner', name: 'Owner' };
      service.updateSettings({ req: { auth: { user: currentUser } }, body: { enabled: false } });
      currentUser = { id: 'keeper-1', role: 'keeper', name: 'Keeper' };
    });
    await settle(null, async ({ controller }) => { controller.abort(); }, 'REQUEST_ABORTED');
    expect(providerFetch).not.toHaveBeenCalled();
    expect(executor.supervisor._activeJobs.size).toBe(0);
    expect(fs.readdirSync(spoolRoot)).toEqual([]);
    diagnosticService.getLatestReportProjection = original;
  }, 60000);
});
