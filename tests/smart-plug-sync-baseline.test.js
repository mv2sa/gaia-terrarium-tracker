'use strict';

const express = require('express');
const request = require('supertest');
const { createBaselineRouter } = require('../routes/baseline');
const { createBaselineService } = require('../lib/services/baseline');
const { canonicalizeBaselineSchedules } = require('../lib/environment-events');
const { contextEpoch } = require('../lib/occupancy-authority');

function setup({ nullable = false, demo = false, blocked = false, enabled = true, markdownFailure = false, reset = false } = {}) {
  let workspaceHeld = false;
  const { withDemoBaseline } = createBaselineService({
    withWorkspaceLifecycleLock: async (_, work) => {
      workspaceHeld = true;
      try { return await work(); } finally { workspaceHeld = false; }
    },
    assertWorkspaceGeneration: () => {
      expect(workspaceHeld).toBe(true);
      if (reset) throw Object.assign(new Error('Reset'), { code: 'DEMO_WORKSPACE_STALE' });
    }
  });
  let held = false;
  let written;
  const original = { resident: null, residents: [], primary_resident_id: null, soil: { leaf_litter: 'Oak' } };
  const alias = jest.fn();
  const hook = jest.fn(async (input, commit) => {
    expect(held).toBe(true);
    if (blocked) throw Object.assign(new Error('/secret/path'), { code: 'SMART_PLUG_SYNC_PROTECTED', status: 409 });
    await commit();
  });
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.tPaths = { terrariumId: 'babylon', baselineJsonFile: '/baseline', notesDir: '/notes', demo }; next(); });
  app.use(createBaselineRouter({
    fs: { existsSync: () => false, mkdirSync: jest.fn(), readFileSync(file) {
      expect(held).toBe(true);
      expect(file).toBe('/baseline');
      return JSON.stringify(original);
    } }, canonicalizeBaselineSchedules,
    normalizeBaselineResidents: x => x, sanitizeEnvironmentTargets: x => x,
    normalizeBaselineEnclosure: x => x, attachEnclosureChangeLog: x => x,
    writeBaselineFiles: (paths, data) => {
      expect(workspaceHeld).toBe(demo);
      written = data;
      if (markdownFailure) throw Object.assign(new Error('markdown'), { authoritativeCommitted: true });
    },
    syncRegistryPrimaryResident: alias, logger: { log() {}, error() {} },
    withBaselineMutationLock: async (path, fn) => { held = true; try { await fn(); } finally { held = false; } },
    capabilities: { nullable_wire_contract: nullable },
    baselineService: {
      withDemoBaseline,
      prepareLegacyBaselineMutation: (old, data, canonicalize) => canonicalize({ ...old, ...data }),
      mergeAuthority: (paths, fs, data) => ({ authority: data, envelope: { data } })
    },
    smartPlugSync: { mutateBaseline: hook }, authorizeSmartPlugOwner: () => true,
    smartPlugTimingIdsEnabled: () => enabled
  }));
  const save = data => request(app).post('/api/baseline').set('X-Baseline-Revision', contextEpoch(original)).send(data);
  return { save, hook, alias, getWritten: () => written };
}
const body = { schedules: { ventilation: { timer: [{ id: 'saved-id', start_time: '09:00' }, { start_time: '10:00' }] } } };

test.each([false, true])('guards canonical candidate and issues only missing fan IDs (nullable=%s)', async nullable => {
  const t = setup({ nullable });
  const response = await t.save(body);
  expect(response.status).toBe(200);
  const input = t.hook.mock.calls[0][0];
  expect(input).toMatchObject({ terrariumId: 'babylon', owner: true });
  expect(input.baseline.schedules.ventilation.timer[0].id).toBe('saved-id');
  expect(input.baseline.schedules.ventilation.timer[1].id).toMatch(/^[0-9a-f-]{36}$/);
  expect(t.getWritten().schedules.ventilation.timer[1].id).toBe(input.baseline.schedules.ventilation.timer[1].id);
  expect(t.getWritten().soil).toEqual(nullable ? undefined : { leaf_litter: 'Oak' });
});

test.each([false, true])('refusal leaves writes and alias untouched (nullable=%s)', async nullable => {
  const t = setup({ nullable, blocked: true });
  const response = await t.save(body);
  expect(response.status).toBe(409);
  expect(JSON.stringify(response.body)).not.toContain('/secret');
  expect(t.getWritten()).toBeUndefined();
  expect(t.alias).not.toHaveBeenCalled();
});

test.each([false, true])('a queued Demo reset refuses a stale save even with the same baseline revision (nullable=%s)', async nullable => {
  const t = setup({ demo: true, reset: true, nullable });
  const response = await t.save(body);
  expect(response.status).toBe(409);
  expect(response.body.code).toBe('DEMO_WORKSPACE_STALE');
  expect(t.getWritten()).toBeUndefined();
  expect(t.alias).not.toHaveBeenCalled();
  expect(t.hook).not.toHaveBeenCalled();
});

test('ordinary and demo edits retain legacy IDs and demo bypasses guard', async () => {
  const t = setup({ enabled: false });
  expect((await t.save(body)).status).toBe(200);
  expect(t.getWritten().schedules.ventilation.timer[1].id).not.toMatch(/^[0-9a-f-]{36}$/);
  const demo = setup({ demo: true });
  expect((await demo.save(body)).status).toBe(200);
  expect(demo.hook).not.toHaveBeenCalled();
});

test.each([false, true])('seals after authoritative JSON even when markdown fails (nullable=%s)', async nullable => {
  const t = setup({ nullable, markdownFailure: true });
  const response = await t.save(body);
  expect(response.status).toBe(200);
  expect(response.body.baseline_markdown_status).toBe('regeneration_required');
  expect(t.alias).toHaveBeenCalled();
});

test('nullable mode passes the exact persisted authority, including OFF end_time, to the guard', async () => {
  const t = setup({ nullable: true });
  const candidate = { schedules: { main_lights: [{ action: 'OFF', start_time: '08:00', end_time: '09:00' }] } };
  expect((await t.save(candidate)).status).toBe(200);
  expect(t.hook.mock.calls[0][0].baseline).toEqual(t.getWritten());
  expect(t.getWritten().schedules.main_lights[0]).toMatchObject(candidate.schedules.main_lights[0]);
});
