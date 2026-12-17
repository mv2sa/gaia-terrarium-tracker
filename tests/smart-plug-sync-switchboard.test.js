'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const request = require('supertest');
const { createSmartPlugStore } = require('../lib/smart-plug-sync/state');
const { createSmartPlugSyncService } = require('../lib/services/smart-plug-sync');
const { createSmartPlugSyncRouter } = require('../routes/smart-plug-sync');
const { createExperimentalFeaturesRouter } = require('../routes/experimental-features');
const { createExperimentalFeaturesService } = require('../lib/services/experimental-features');
const { reconcileShelly } = require('../lib/smart-plug-sync/shelly-reconcile');
const { projectTargetDesired, isHardwareTarget, isValidTarget, parseHardwareTarget } = require('../lib/smart-plug-sync/timing');
const { decideApplicationAccess } = require('../lib/application-authorization');

const CARD_TIMER_ID = 'hw_11111111-1111-4111-8111-111111111111';
const CARD_STEADY_ID = 'hw_22222222-2222-4222-8222-222222222222';
const CARD_TRIGGER_ID = 'hw_33333333-3333-4333-8333-333333333333';
const TARGET_TIMER = `hardware:${CARD_TIMER_ID}`;
const TARGET_STEADY = `hardware:${CARD_STEADY_ID}`;
const TARGET_TRIGGER = `hardware:${CARD_TRIGGER_ID}`;

const VALID_TRIGGER = {
  id: 'tr_11111111-1111-4111-8111-111111111111',
  sensor_label: 'Canopy Upper',
  metric: 'humidity_pct',
  direction: 'below',
  threshold: 65,
  release_deadband: 5,
  max_duration_sec: 120,
  cooldown_sec: 900,
  max_runs_per_24h: 8,
  max_stale_sec: 600
};

const BASELINE = {
  hardware: [
    {
      id: CARD_TIMER_ID, type: 'light', name: 'Canopy LED', icon: 'lightbulb', description: '', mode: 'timer',
      photoperiod_primary: true,
      timers: [{ id: 't_11111111-1111-4111-8111-111111111111', label: 'Day', start_time: '08:00', end_time: '20:00', chart_visible: true }],
      triggers: []
    },
    {
      id: CARD_STEADY_ID, type: 'fan', name: 'Exhaust Fan', icon: 'fan', description: 'Noctua 120mm', mode: 'always_on',
      timers: [], triggers: []
    },
    {
      id: CARD_TRIGGER_ID, type: 'mister', name: 'Canopy Mister', icon: 'misting', description: '', mode: 'timer_and_trigger',
      trigger_precedence: 'window_gated',
      timers: [{ id: 't_33333333-3333-4333-8333-333333333333', label: 'Day Window', start_time: '07:00', end_time: '21:00', chart_visible: true }],
      triggers: [VALID_TRIGGER]
    }
  ]
};

const NOW = Date.parse('2026-07-01T12:00:00Z');
const issuer = { isLive: () => true, run: fn => fn() };

describe('Smart Plug Sync v3 per-card targets, steady mode, fences, and auth', () => {
  let dir;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-sps-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  test('parses and projects hardware card targets across timer, steady, trigger, and timer_and_trigger', () => {
    expect(parseHardwareTarget(TARGET_TIMER)).toBe(CARD_TIMER_ID);
    expect(parseHardwareTarget('hardware:bad')).toBeNull();
    expect(parseHardwareTarget('main_lights')).toBeNull();
    expect(isHardwareTarget(TARGET_STEADY)).toBe(true);
    expect(isValidTarget(TARGET_STEADY)).toBe(true);
    expect(isValidTarget('hardware:bad')).toBe(false);

    expect(projectTargetDesired(BASELINE, TARGET_TIMER, 'UTC', NOW)).toEqual({
      kind: 'schedule', intervals: [{ start: '08:00', end: '20:00' }], timezone: 'UTC'
    });
    expect(projectTargetDesired(BASELINE, TARGET_STEADY, 'UTC', NOW)).toEqual({ kind: 'steady' });
    expect(projectTargetDesired(BASELINE, TARGET_TRIGGER, 'UTC', NOW)).toEqual({
      kind: 'timer_and_trigger',
      intervals: [{ start: '07:00', end: '21:00' }],
      triggers: [VALID_TRIGGER],
      precedence: 'window_gated',
      timezone: 'UTC'
    });
    expect(projectTargetDesired({ hardware: [{ id: CARD_STEADY_ID, type: 'mister', mode: 'always_on', timers: [], triggers: [] }] }, TARGET_STEADY, 'UTC', NOW)).toBeNull();
    expect(projectTargetDesired({ hardware: [{ id: CARD_TRIGGER_ID, type: 'heat', mode: 'trigger', timers: [], triggers: [VALID_TRIGGER] }] }, TARGET_TRIGGER, 'UTC', NOW)).toBeNull();
  });

  test('shelly-reconcile handles steady permanent On/Off with 0 schedule jobs and fail-closed checks', async () => {
    let journal = { deviceId: 'dev-1', jobs: [{ id: 1, enable: true, on: true, timespec: '0 0 8 * * *', tag: 'gaia0123456789abcdef' }], desired: null, inFlight: null };
    let jobs = [{ id: 1, enable: true, timespec: '0 0 8 * * *', calls: [{ method: 'Switch.Set', params: { id: 0, on: true, tag: 'gaia0123456789abcdef' } }] }];
    let output = true;
    const outlet = {
      deviceId: 'dev-1',
      listJobs: jest.fn(async () => ({ jobs: structuredClone(jobs), rev: 1 })),
      getConfig: jest.fn(async () => ({ initial_state: 'off', auto_on: false, auto_off: false, timezone: 'America/New_York' })),
      getSwitch: jest.fn(async () => ({ id: 0, output, apower: output ? 8 : 0 })),
      updateJob: jest.fn(async (id, enable) => { jobs.find(j => j.id === id).enable = enable; return { rev: 1 }; }),
      deleteJob: jest.fn(async id => { jobs = jobs.filter(j => j.id !== id); return { rev: 1 }; }),
      setOutput: jest.fn(async on => { const was_on = output; output = on; return { was_on }; })
    };
    const persist = jest.fn(async next => { journal = structuredClone(next); });

    // Strips prior schedule job, sets relay ON, works even when plug timezone differs (0 schedule jobs)
    const onRes = await reconcileShelly({
      outlet, desired: { kind: 'steady', output: true, generation: 'g1' }, journal, persist, nowMs: () => NOW
    });
    expect(onRes).toEqual({ status: 'synced', output: true });
    expect(jobs).toEqual([]);
    expect(output).toBe(true);

    // Switches permanently OFF with readback verification
    const offRes = await reconcileShelly({
      outlet, desired: { kind: 'steady', output: false, generation: 'g2' }, journal, persist, nowMs: () => NOW
    });
    expect(offRes).toEqual({ status: 'synced', output: false });
    expect(output).toBe(false);

    // Rejects foreign enabled job
    jobs.push({ id: 99, enable: true, timespec: '*', calls: [] });
    expect(await reconcileShelly({
      outlet, desired: { kind: 'steady', output: true, generation: 'g3' }, journal, persist, nowMs: () => NOW
    })).toEqual({ status: 'attention', reason: 'foreign-job' });
    jobs = [];

    // Rejects unsafe initial_state
    outlet.getConfig.mockResolvedValueOnce({ initial_state: 'on', auto_on: false, auto_off: false, timezone: 'UTC' });
    expect(await reconcileShelly({
      outlet, desired: { kind: 'steady', output: true, generation: 'g3' }, journal, persist, nowMs: () => NOW
    })).toEqual({ status: 'attention', reason: 'configuration' });

    // Stop confirms relay OFF
    output = true;
    expect(await reconcileShelly({ outlet, desired: null, journal, persist, nowMs: () => NOW }))
      .toEqual({ status: 'stopped', output: false });
    expect(output).toBe(false);
  });

  test('binds steady card, toggles On/Off via PATCH, blocks card deletion/mode-change and hardware_cards flag-off', async () => {
    let savedBaseline = structuredClone(BASELINE);
    let hwFlag = true;
    const store = createSmartPlugStore({ fs, path, notesDir: dir });
    const service = createSmartPlugSyncService({
      fs, path, notesDir: dir, timezone: 'UTC', available: true, hostMode: 'private-lan',
      featureEnabled: () => true,
      hardwareCardsEnabled: () => hwFlag,
      canRun: () => true,
      connect: jest.fn(async () => ({ deviceId: 'shelly-steady', model: 'S4PL-00116US' })),
      reconcile: jest.fn(async ({ desired }) => desired === null ? { status: 'stopped', output: false } : { status: 'synced', output: desired.output }),
      nowMs: () => NOW,
      readBaseline: () => savedBaseline,
      store
    });
    const tPaths = { terrariumId: 't1', baselineJsonFile: path.join(dir, 't1', 'baseline.json'), terrarium: { id: 't1' } };
    await service.register({ name: 'Fan Plug', address: '192.168.1.40', password: 'secret' }, issuer);
    const plugId = store.read().plugs[0].id;

    // Bind steady card starting OFF (fail-closed)
    const bound = await service.bind(tPaths, {
      target: TARGET_STEADY, plugId, bulbOnly: true, expectedSteady: { output: false }
    }, issuer);
    expect(bound.bindings[0]).toMatchObject({ target: TARGET_STEADY, kind: 'steady', desiredOutput: false, status: 'pending' });
    const bindingId = bound.bindings[0].id;

    // Toggle permanently ON via setSteadyOutput
    const toggled = await service.setSteadyOutput(tPaths, { target: TARGET_STEADY, bindingId, output: true }, issuer);
    expect(toggled.bindings[0]).toMatchObject({ kind: 'steady', desiredOutput: true, status: 'pending' });

    // Metadata-only edit (renaming/description) on linked card is permitted without breaking binding
    const metaEdit = structuredClone(savedBaseline);
    metaEdit.hardware[1].name = 'Exhaust Fan Top';
    metaEdit.hardware[1].description = 'Updated notes';
    await expect(service.mutateBaseline({ terrariumId: 't1', baseline: metaEdit, owner: true }, () => { savedBaseline = metaEdit; })).resolves.toBeUndefined();

    // Card deletion while linked is blocked (409 SMART_PLUG_SYNC_ACTIVE)
    const deleted = structuredClone(savedBaseline);
    deleted.hardware = deleted.hardware.filter(c => c.id !== CARD_STEADY_ID);
    await expect(service.mutateBaseline({ terrariumId: 't1', baseline: deleted, owner: true }, () => {}))
      .rejects.toMatchObject({ code: 'SMART_PLUG_SYNC_ACTIVE' });

    // Card mode change while linked is blocked (409 SMART_PLUG_SYNC_ACTIVE)
    const modeChanged = structuredClone(savedBaseline);
    modeChanged.hardware[1].mode = 'timer';
    modeChanged.hardware[1].timers = [{ id: 't_11111111-1111-4111-8111-111111111111', label: 'Run', start_time: '09:00', end_time: '10:00', chart_visible: true }];
    await expect(service.mutateBaseline({ terrariumId: 't1', baseline: modeChanged, owner: true }, () => {}))
      .rejects.toMatchObject({ code: 'SMART_PLUG_SYNC_ACTIVE' });

    // Turning OFF hardware_cards flag while a hardware:<cardId> binding exists is blocked (409 SMART_PLUG_SYNC_ACTIVE)
    await expect(service.withHardwareCardsFlagMutation(false, () => 'nope'))
      .rejects.toMatchObject({ code: 'SMART_PLUG_SYNC_ACTIVE' });

    // Route test for PATCH /api/smart-plug-sync/binding + PUT /api/experimental-features hardware_cards block
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.tPaths = tPaths; next(); });
    app.use(createSmartPlugSyncRouter({ service, authorizeOwner: () => true, pinGrantAuthority: () => issuer }));
    app.use(createExperimentalFeaturesRouter({
      service: createExperimentalFeaturesService({ fs, path, notesDir: dir }),
      withHardwareCardsFlagMutation: service.withHardwareCardsFlagMutation
    }));

    const patchRes = await request(app).patch('/api/smart-plug-sync/binding?terrarium=t1')
      .send({ target: TARGET_STEADY, bindingId, output: false });
    expect(patchRes.status).toBe(200);
    expect(patchRes.body.bindings[0]).toMatchObject({ kind: 'steady', desiredOutput: false });

    const flagBlocked = await request(app).put('/api/experimental-features')
      .send({ feature: 'hardware_cards', enabled: false });
    expect(flagBlocked.status).toBe(409);
    expect(flagBlocked.body.code).toBe('SMART_PLUG_SYNC_ACTIVE');

    // Stop sync and settle -> now hiding hardware_cards succeeds!
    await service.stop(tPaths, { target: TARGET_STEADY, bindingId });
    await service.runOnce();
    const flagOff = await request(app).put('/api/experimental-features')
      .send({ feature: 'hardware_cards', enabled: false });
    expect(flagOff.status).toBe(200);
    expect(flagOff.body.features.hardware_cards).toBeUndefined();

    // Verify PATCH authorization in lib/application-authorization.js (keeps frozen lib/authorization.js intact)
    const owner = { id: 'o1', role: 'owner' };
    const keeper = { id: 'k1', role: 'keeper' };
    expect(decideApplicationAccess({ method: 'PATCH', path: '/api/smart-plug-sync/binding', user: owner, role: 'owner', localAuthEnabled: true }))
      .toMatchObject({ allowed: true, classification: 'owner' });
    expect(decideApplicationAccess({ method: 'PATCH', path: '/api/smart-plug-sync/binding', user: keeper, role: 'keeper', localAuthEnabled: true }))
      .toMatchObject({ allowed: false, status: 403 });
    expect(decideApplicationAccess({ method: 'PATCH', path: '/api/smart-plug-sync/binding', user: owner, role: 'owner', localAuthEnabled: true, isDemoScope: true }))
      .toMatchObject({ allowed: false, status: 403 });

    hwFlag = false;
    expect(hwFlag).toBe(false);
  });

  test('covers trigger/timer_and_trigger binding, worker dispatch, v3 state validation, and error paths', async () => {
    const pureTriggerId = 'hw_44444444-4444-4444-8444-444444444444';
    const pureTriggerTarget = `hardware:${pureTriggerId}`;
    let saved = {
      hardware: [
        ...BASELINE.hardware,
        { id: pureTriggerId, type: 'fogger', name: 'Fogger', icon: 'cloud-fog', description: '', mode: 'trigger', timers: [], triggers: [VALID_TRIGGER] }
      ]
    };
    let hwEnabled = true;
    const store = createSmartPlugStore({ fs, path, notesDir: dir });
    const reconcileTrigger = jest.fn(async (args) => {
      const ts = { activeRuleId: VALID_TRIGGER.id, activeUntilMs: NOW + 120_000, lastEndedMs: null, latchedRuleIds: [VALID_TRIGGER.id], runs24h: [NOW], inhibitedReason: null };
      if (args?.persist) {
        await args.persist({ deviceId: args.outlet.deviceId, jobs: [], desired: args.desired, activeTrigger: { ruleId: VALID_TRIGGER.id, duration: 120, startedAt: Math.floor(NOW / 1000), untilMs: NOW + 120_000 }, inFlight: null }, ts);
      }
      return { status: 'synced', output: true, triggerState: ts };
    });
    let plugSeq = 0;
    const service = createSmartPlugSyncService({
      fs, path, notesDir: dir, timezone: 'UTC', available: true, hostMode: 'private-lan',
      featureEnabled: () => true,
      hardwareCardsEnabled: () => hwEnabled,
      canRun: () => true,
      connect: jest.fn(async () => ({ deviceId: `shelly-tr-${++plugSeq}`, model: 'S4PL-00116US' })),
      reconcile: jest.fn(async () => ({ status: 'synced', output: true })),
      reconcileTrigger,
      nowMs: () => NOW,
      readBaseline: () => saved,
      store
    });
    const tPaths = { terrariumId: 't1', baselineJsonFile: path.join(dir, 't1', 'baseline.json'), terrarium: { id: 't1' } };
    await service.register({ name: 'Trigger Plug', address: '192.168.1.41', password: 'secret' }, issuer);
    await service.register({ name: 'Hybrid Plug', address: '192.168.1.42', password: 'secret' }, issuer);
    const [p1, p2] = store.read().plugs;

    // Bind pure trigger card + timer_and_trigger card
    await service.bind(tPaths, {
      target: pureTriggerTarget, plugId: p1.id, bulbOnly: true,
      expectedTrigger: { kind: 'trigger', triggers: [VALID_TRIGGER], timezone: 'UTC' }
    }, issuer);
    await service.bind(tPaths, {
      target: TARGET_TRIGGER, plugId: p2.id, bulbOnly: true,
      expectedTrigger: { kind: 'timer_and_trigger', intervals: [{ start: '07:00', end: '21:00' }], triggers: [VALID_TRIGGER], precedence: 'window_gated', timezone: 'UTC' }
    }, issuer);

    // Worker dispatches trigger reconciliation and persists triggerState
    const runRes = await service.runOnce();
    expect(runRes.status).toBe('ok');
    expect(reconcileTrigger).toHaveBeenCalledTimes(2);
    const snap = await service.snapshot();
    expect(snap.bindings[0]).toMatchObject({ kind: 'trigger', triggerState: { activeRuleId: VALID_TRIGGER.id, runs24hCount: 1 } });

    const changedLoad = structuredClone(saved);
    changedLoad.hardware.find(card => card.id === pureTriggerId).type = 'fan';
    expect(projectTargetDesired(changedLoad, pureTriggerTarget, 'UTC', NOW))
      .toEqual(projectTargetDesired(saved, pureTriggerTarget, 'UTC', NOW));
    const commitLoad = jest.fn();
    await expect(service.mutateBaseline({ terrariumId: 't1', baseline: changedLoad, owner: true }, commitLoad))
      .rejects.toMatchObject({ code: 'SMART_PLUG_SYNC_ACTIVE' });
    expect(commitLoad).not.toHaveBeenCalled();

    // When hardware_cards flag is disabled while hardware bindings exist -> inhibited with feature-disabled
    hwEnabled = false;
    expect((await service.snapshot()).bindings[0]).toMatchObject({ status: 'attention', reason: 'feature-disabled' });
    expect((await service.runOnce()).results[0]).toMatchObject({ status: 'attention', reason: 'feature-disabled' });
    await expect(service.setSteadyOutput(tPaths, { target: pureTriggerTarget, bindingId: snap.bindings[0].id, output: true }, issuer))
      .rejects.toMatchObject({ code: 'SMART_PLUG_SYNC_UNAVAILABLE' });
    hwEnabled = true;

    // Invalid setSteadyOutput & bind edge cases
    await expect(service.setSteadyOutput(tPaths, { target: pureTriggerTarget, bindingId: snap.bindings[0].id, output: true }, issuer))
      .rejects.toMatchObject({ code: 'SMART_PLUG_SYNC_INVALID' });
    await expect(service.setSteadyOutput(tPaths, { target: TARGET_STEADY, bindingId: 'missing', output: true }, issuer))
      .rejects.toMatchObject({ code: 'SMART_PLUG_SYNC_NOT_FOUND' });
    await expect(service.setSteadyOutput(tPaths, { target: 'main_lights', bindingId: 'x', output: true }, issuer))
      .rejects.toMatchObject({ code: 'SMART_PLUG_SYNC_INVALID' });
    await expect(service.withHardwareCardsFlagMutation('no', () => {})).rejects.toMatchObject({ code: 'SMART_PLUG_SYNC_INVALID' });
    await expect(service.bind(tPaths, { target: 'main_lights', plugId: p1.id, bulbOnly: true, expectedSteady: { output: false } }, issuer))
      .rejects.toMatchObject({ code: 'SMART_PLUG_SYNC_INVALID' });
    await expect(service.bind(tPaths, { target: pureTriggerTarget, plugId: p1.id, bulbOnly: true, expectedTrigger: { kind: 'bad', timezone: 'UTC' } }, issuer))
      .rejects.toMatchObject({ code: 'SMART_PLUG_SYNC_INVALID' });

    // Validate v3 state rejections for malformed triggerState and invalid desired kinds
    const cur = store.read();
    for (const badBinding of [
      { ...cur.bindings[0], desired: { kind: 'unknown', generation: 'g' } },
      { ...cur.bindings[0], target: 'main_lights', desired: { kind: 'steady', output: false, generation: 'g' } },
      { ...cur.bindings[0], triggerState: 'bad' },
      { ...cur.bindings[0], triggerState: { activeUntilMs: 'bad' } },
      { ...cur.bindings[0], triggerState: { activeRuleId: 123 } },
      { ...cur.bindings[0], triggerState: { activeTimerStartedAt: 'bad' } },
      { ...cur.bindings[0], triggerState: { activeTimerDuration: 0 } },
      { ...cur.bindings[0], triggerState: { lastEndedMs: NaN } },
      { ...cur.bindings[0], triggerState: { inhibitedReason: '' } },
      { ...cur.bindings[0], triggerState: { latchedRuleIds: ['a', 'b', 'c', 'd', 'e'] } },
      { ...cur.bindings[0], triggerState: { runs24h: ['bad'] } }
    ]) {
      expect(() => store.write({ ...cur, bindings: [badBinding] })).toThrow();
    }

    // Finding #2: editing a linked trigger's threshold preserves triggerState safety history (runs24h/cooldown/latches)
    const editedTriggerBaseline = {
      ...saved,
      hardware: saved.hardware.map(card => card.id === pureTriggerId
        ? { ...card, triggers: [{ ...VALID_TRIGGER, threshold: 62 }] }
        : card)
    };
    await service.mutateBaseline({ terrariumId: 't1', baseline: editedTriggerBaseline, owner: true }, async () => {
      saved.hardware = editedTriggerBaseline.hardware;
      return { ok: true };
    });
    const afterEdit = store.read().bindings.find(b => b.target === pureTriggerTarget);
    expect(afterEdit.triggerState).toMatchObject({
      activeRuleId: VALID_TRIGGER.id,
      runs24h: [NOW]
    });

    // Finding #3: stopping a trigger binding routes through reconcileTrigger with desired=null
    const stopCalls = [];
    reconcileTrigger.mockImplementationOnce(async (args) => {
      stopCalls.push(args);
      await args.persist({ deviceId: args.outlet.deviceId, jobs: [], desired: null, activeTrigger: null, inFlight: null }, null);
      return { status: 'stopped', output: false };
    });
    await service.stop(tPaths, { target: pureTriggerTarget, bindingId: afterEdit.id }, issuer);
    await service.runOnce();
    expect(stopCalls).toHaveLength(1);
    expect(stopCalls[0].desired).toBeNull();
    expect(store.read().bindings.some(b => b.target === pureTriggerTarget)).toBe(false);

    // Exercise routes/experimental-features hardware_cards validation & no-guard save
    const expApp = express();
    expApp.use(express.json());
    expApp.use(createExperimentalFeaturesRouter({ service: createExperimentalFeaturesService({ fs, path, notesDir: dir }) }));
    expect((await request(expApp).put('/api/experimental-features').send({ feature: 'hardware_cards', enabled: 'yes' })).status).toBe(400);
    expect((await request(expApp).put('/api/experimental-features').send({ feature: 'hardware_cards', enabled: true })).status).toBe(200);
  });
});
