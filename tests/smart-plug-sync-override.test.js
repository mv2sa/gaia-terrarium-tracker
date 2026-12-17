'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  maxOverrideDurationSec,
  isOverrideActive,
  planManualOverride,
  reconcileOverrideShelly
} = require('../lib/smart-plug-sync/override');
const { createSmartPlugSyncWorker } = require('../lib/smart-plug-sync/worker');
const { createSmartPlugSyncService } = require('../lib/services/smart-plug-sync');
const { createSmartPlugStore } = require('../lib/smart-plug-sync/state');
const { createSmartPlugAuditLog } = require('../lib/smart-plug-sync/audit-log');
const { createPlugHealthCache } = require('../lib/smart-plug-sync/telemetry');
const { reconcileShelly, matchesOwnedActiveTimer } = require('../lib/smart-plug-sync/shelly-reconcile');

const NOW = Date.parse('2026-07-01T14:00:00Z');
const HW_PUMP = 'hw_11111111-1111-4111-8111-111111111111';
const HW_MISTER = 'hw_22222222-2222-4222-8222-222222222222';
const HW_HEAT = 'hw_33333333-3333-4333-8333-333333333333';

const timerDuration = options => typeof options?.toggleAfterSec === 'function' ? options.toggleAfterSec(0) : options?.toggleAfterSec;

describe('Bounded auto-expiring manual override (Babylon Decision #2)', () => {
  test('enforces load-type caps (300s water ON, 600s pump ON, 3600s non-water and OFF) and dual toggle_after policy', () => {
    expect(maxOverrideDurationSec({ target: 'mist_king', output: true })).toBe(300);
    expect(maxOverrideDurationSec({ target: 'fogger', output: true })).toBe(300);
    expect(maxOverrideDurationSec({ target: `hardware:${HW_MISTER}`, hardwareType: 'mister', output: true })).toBe(300);
    expect(maxOverrideDurationSec({ target: `hardware:${HW_PUMP}`, hardwareType: 'pump', output: true })).toBe(600);
    expect(maxOverrideDurationSec({ target: `hardware:${HW_PUMP}`, hardwareType: 'pump', output: false })).toBe(3600);
    expect(maxOverrideDurationSec({ target: `hardware:${HW_HEAT}`, hardwareType: 'heat', output: true })).toBe(3600);

    const scheduleBinding = {
      id: 'b1', target: 'main_lights', status: 'synced', stopping: false, journal: null,
      desired: { kind: 'schedule', intervals: [{ start: '08:00', end: '20:00' }], timezone: 'UTC', generation: 'g1' }
    };

    // Inside ON window (14:00): Override OFF for 60 min -> hardwareTimerExpected = true (auto-resume ON!)
    const offInWindow = planManualOverride({
      binding: scheduleBinding, output: false, durationSec: 3600, nowMs: NOW, overrideId: 'ov-1', actorUserId: 'owner-1'
    });
    expect(offInWindow.ok).toBe(true);
    expect(offInWindow.override.hardwareTimerExpected).toBe(true);
    expect(isOverrideActive(offInWindow.override, NOW)).toBe(true);
    expect(isOverrideActive(offInWindow.override, NOW + 3600 * 1000)).toBe(false);

    // Outside ON window (22:00): Override ON -> hardwareTimerExpected = true; Override OFF -> hardwareTimerExpected = false!
    const night = Date.parse('2026-07-01T22:00:00Z');
    const onAtNight = planManualOverride({ binding: scheduleBinding, output: true, durationSec: 1800, nowMs: night, overrideId: 'ov-2' });
    expect(onAtNight.ok).toBe(true);
    expect(onAtNight.override.hardwareTimerExpected).toBe(true);

    const offAtNight = planManualOverride({ binding: scheduleBinding, output: false, durationSec: 900, nowMs: night, overrideId: 'ov-3' });
    expect(offAtNight.ok).toBe(true);
    expect(offAtNight.override.hardwareTimerExpected).toBe(false);

    // Near schedule edge (19:50 -> 600s until 20:00 -> maxAllowed = 505s)
    const nearEdge = Date.parse('2026-07-01T19:50:00Z');
    const refusedCross = planManualOverride({ binding: scheduleBinding, output: false, durationSec: 900, nowMs: nearEdge, overrideId: 'ov-4' });
    expect(refusedCross).toMatchObject({ ok: false, code: 'SMART_PLUG_SYNC_NEAR_EDGE', maxAllowedSec: 505 });

    const tooClose = Date.parse('2026-07-01T19:59:00Z');
    expect(planManualOverride({ binding: scheduleBinding, output: false, durationSec: 30, nowMs: tooClose, overrideId: 'ov-5' }))
      .toMatchObject({ ok: false, code: 'SMART_PLUG_SYNC_NEAR_EDGE', maxAllowedSec: 0 });
    const midnight = { ...scheduleBinding, desired: { ...scheduleBinding.desired, timezone: 'America/New_York',
      intervals: [{ start: '22:15', end: '00:00' }] } };
    for (const offset of [1, 94, 95]) {
      const plan = planManualOverride({ binding: midnight, output: true, durationSec: 300,
        nowMs: Date.parse('2026-12-16T05:00:00Z') + offset * 1000, overrideId: 'near-midnight' });
      expect(plan.ok).toBe(offset === 95);
    }

    // Steady ON pump: Override OFF -> hardwareTimerExpected = true; Override ON -> redundant invalid
    const steadyOn = {
      id: 'b2', target: `hardware:${HW_PUMP}`, status: 'synced', stopping: false, journal: null,
      desired: { kind: 'steady', output: true, generation: 'g2' }
    };
    const pumpPause = planManualOverride({ binding: steadyOn, output: false, durationSec: 900, nowMs: NOW, hardwareType: 'pump', overrideId: 'ov-6' });
    expect(pumpPause.ok).toBe(true);
    expect(pumpPause.override.hardwareTimerExpected).toBe(true);
    expect(planManualOverride({ binding: steadyOn, output: true, durationSec: 300, nowMs: NOW, hardwareType: 'pump', overrideId: 'ov-7' }))
      .toMatchObject({ ok: false, code: 'SMART_PLUG_SYNC_INVALID', reason: 'redundant-steady' });

    // Trigger mister: Override OFF NEVER uses hardware toggle_after; Override ON > 300s rejected; electrical fault blocks ON but allows OFF
    const triggerMister = {
      id: 'b3', target: `hardware:${HW_MISTER}`, status: 'synced', stopping: false, journal: null,
      desired: { kind: 'trigger', triggers: [], timezone: 'UTC', generation: 'g3' }
    };
    expect(planManualOverride({ binding: triggerMister, output: false, durationSec: 600, nowMs: NOW, hardwareType: 'mister', overrideId: 'ov-8' }))
      .toMatchObject({ ok: true, override: { hardwareTimerExpected: false } });
    expect(planManualOverride({ binding: triggerMister, output: true, durationSec: 301, nowMs: NOW, hardwareType: 'mister', overrideId: 'ov-9' }))
      .toMatchObject({ ok: false, code: 'SMART_PLUG_SYNC_INVALID', reason: 'load-cap', maxAllowedSec: 300 });
    expect(planManualOverride({ binding: triggerMister, output: true, durationSec: 60, nowMs: NOW, hardwareType: 'mister', hasElectricalFault: true, overrideId: 'ov-10' }))
      .toMatchObject({ ok: false, code: 'SMART_PLUG_SYNC_PLUG_FAULT' });
    expect(planManualOverride({ binding: triggerMister, output: false, durationSec: 60, nowMs: NOW, hardwareType: 'mister', hasElectricalFault: true, overrideId: 'ov-11' }).ok)
      .toBe(true);

    // Stopping, attention, and inFlight journal always blocked
    expect(planManualOverride({ binding: { ...scheduleBinding, stopping: true }, output: true, durationSec: 60, nowMs: NOW, overrideId: 'ov-12' }))
      .toMatchObject({ ok: false, code: 'SMART_PLUG_SYNC_ACTIVE', reason: 'stopping' });
    expect(planManualOverride({ binding: { ...scheduleBinding, status: 'attention' }, output: true, durationSec: 60, nowMs: NOW, overrideId: 'ov-13' }))
      .toMatchObject({ ok: false, code: 'SMART_PLUG_SYNC_ACTIVE', reason: 'attention' });
  });

  test('matchesOwnedActiveTimer supports override OFF timers and rejects non-toggle_after timer_type', () => {
    const ownedOff = { overrideId: 'ov-1', output: false, duration: 900, startedAt: 1700000000, expiresAtMs: NOW + 900000 };
    expect(matchesOwnedActiveTimer({ output: false, timer_duration: 900, timer_started_at: 1700000000, timer_type: 'toggle_after' }, ownedOff)).toBe(true);
    expect(matchesOwnedActiveTimer({ output: true, timer_duration: 900, timer_started_at: 1700000000, timer_type: 'toggle_after' }, ownedOff)).toBe(false);
    expect(matchesOwnedActiveTimer({ output: false, timer_duration: 900, timer_started_at: 1700000000, timer_type: 'auto_on' }, ownedOff)).toBe(false);
    expect(matchesOwnedActiveTimer({ output: false, timer_duration: 600, timer_started_at: 1700000000, timer_type: 'toggle_after' }, ownedOff)).toBe(false);
  });

  test('reconcileOverrideShelly applies, monitors, expires without replay, and detects physical interruption', async () => {
    let now = NOW;
    let sw = { id: 0, output: true, apower: 20 };
    let journal = { deviceId: 'dev-1', jobs: [], desired: { kind: 'steady', output: true, generation: 'g1' }, inFlight: null };
    const outlet = {
      deviceId: 'dev-1',
      getConfig: jest.fn(async () => ({ initial_state: 'off', auto_on: false, auto_off: false, timezone: 'UTC' })),
      listJobs: jest.fn(async () => ({ jobs: [], rev: 1 })),
      getSwitch: jest.fn(async () => ({ ...sw })),
      setOutput: jest.fn(async (on, _before, opts) => {
        sw = {
          id: 0, output: on, apower: on ? 20 : 0,
          ...(opts?.toggleAfterSec ? { timer_duration: timerDuration(opts), timer_started_at: Math.floor(now / 1000), timer_type: 'toggle_after' } : {})
        };
        return { was_on: !on };
      })
    };
    const persist = jest.fn(async next => { journal = structuredClone(next); });
    const telemetrySeen = [];

    // Pending override OFF with hardware auto-resume ON
    const binding = {
      id: 'b1', target: `hardware:${HW_PUMP}`, desired: { kind: 'steady', output: true, generation: 'g1' },
      journal,
      override: {
        id: 'ov-1', output: false, durationSec: 600, requestedAtMs: now, appliedAtMs: null,
        expiresAtMs: now + 600000, actorUserId: 'owner-1', state: 'pending', hardwareTimerExpected: true
      }
    };
    const applied = await reconcileOverrideShelly({
      outlet, binding, persist, nowMs: () => now, onTelemetry: s => telemetrySeen.push(s)
    });
    expect(applied).toMatchObject({ status: 'synced', output: false, overrideApplied: { hardwareToggleAfterSec: 600 } });
    expect(outlet.setOutput).toHaveBeenCalledWith(false, expect.any(Function), { toggleAfterSec: expect.any(Function) });
    expect(journal.activeOverride).toMatchObject({ overrideId: 'ov-1', output: false, duration: 600 });
    expect(telemetrySeen.length).toBeGreaterThanOrEqual(2);

    // Subsequent tick while active stays synced and recognizes its own activeOverride timer
    now += 30000;
    const activeBinding = { ...binding, journal, override: { ...binding.override, state: 'active', appliedAtMs: NOW } };
    expect(await reconcileOverrideShelly({ outlet, binding: activeBinding, persist, nowMs: () => now }))
      .toEqual({ status: 'synced', output: false });

    // Physical button flip mid-override -> override_interrupted (never re-asserts)
    sw = { id: 0, output: true, source: 'button', apower: 20 };
    expect(await reconcileOverrideShelly({ outlet, binding: activeBinding, persist, nowMs: () => now }))
      .toEqual({ status: 'override_interrupted', source: 'button', output: true });

    // Early hardware timer completion within 10s of expiresAtMs -> override_expired (device_timer_completed)
    now = activeBinding.override.expiresAtMs - 3000;
    sw = { id: 0, output: true, source: 'timer', apower: 20 };
    expect(await reconcileOverrideShelly({ outlet, binding: activeBinding, persist, nowMs: () => now }))
      .toEqual({ status: 'override_expired', expiredCause: 'device_timer_completed' });

    // Pending override already past expiresAtMs -> expired-before-apply (zero relay writes!)
    outlet.setOutput.mockClear();
    now = binding.override.expiresAtMs + 5000;
    expect(await reconcileOverrideShelly({ outlet, binding, persist, nowMs: () => now }))
      .toEqual({ status: 'override_expired', expiredCause: 'expired-before-apply' });
    expect(outlet.setOutput).not.toHaveBeenCalled();

    // Foreign timer fails closed to attention/timer
    now = NOW + 1000;
    sw = { id: 0, output: false, timer_duration: 120, timer_started_at: 999, timer_type: 'auto_on' };
    expect(await reconcileOverrideShelly({ outlet, binding: activeBinding, persist, nowMs: () => now }))
      .toEqual({ status: 'attention', reason: 'timer' });
  });

  test('end-to-end service + worker lifecycle: start, apply, cancel, expiry, cooldown, stop preemption, and audit trail', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sps-ov-e2e-'));
    try {
      let now = NOW;
      let sw = { id: 0, output: true, apower: 18.5, voltage: 120.2, temperature: { tC: 35.1 }, aenergy: { total: 42.5 } };
      let jobs = [];
      const baseline = {
        hardware: [{
          id: HW_PUMP, type: 'pump', name: 'Filter Pump', icon: 'water-pump', description: '', mode: 'always_on', timers: [], triggers: []
        }]
      };
      const outlet = {
        deviceId: 'shelly-pump-1', model: 'S4PL-00116US',
        initialSwitch: { ...sw },
        getConfig: jest.fn(async () => ({ initial_state: 'off', auto_on: false, auto_off: false, timezone: 'UTC' })),
        listJobs: jest.fn(async () => ({ jobs: structuredClone(jobs), rev: 1 })),
        getSwitch: jest.fn(async () => ({ ...sw })),
        setOutput: jest.fn(async (on, _b, opts) => {
          sw = {
            ...sw, output: on, apower: on ? 18.5 : 0,
            ...(opts?.toggleAfterSec
              ? { timer_duration: timerDuration(opts), timer_started_at: Math.floor(now / 1000), timer_type: 'toggle_after' }
              : { timer_duration: undefined, timer_started_at: undefined, timer_type: undefined })
          };
          return { was_on: !on };
        })
      };
      const store = createSmartPlugStore({ fs, path, notesDir: dir });
      const auditLog = createSmartPlugAuditLog({ fs, path, notesDir: dir, nowMs: () => now });
      const telemetryCache = createPlugHealthCache({ nowMs: () => now });
      const wake = jest.fn();
      const service = createSmartPlugSyncService({
        fs, path, notesDir: dir, timezone: 'UTC', available: true, hostMode: 'private-lan',
        featureEnabled: () => true, hardwareCardsEnabled: () => true, canRun: () => true,
        connect: jest.fn(async () => ({ ...outlet, initialSwitch: { ...sw } })),
        reconcile: reconcileShelly,
        nowMs: () => now, readBaseline: () => baseline,
        store, auditLog, telemetryCache, onWakeWorker: wake
      });
      const issuer = { userId: 'owner-1', isLive: () => true, run: fn => fn() };
      const tPaths = { terrariumId: 't1', baselineJsonFile: path.join(dir, 't1', 'baseline.json'), terrarium: { id: 't1' } };
      fs.mkdirSync(path.join(dir, 't1'), { recursive: true });

      const reg = await service.register({ name: 'Pump Plug', address: '192.168.1.20', password: 'pw-secret' }, issuer);
      const plugId = reg.plugs[0].id;
      expect(reg.plugs[0].health.reachability).toBe('reachable');
      expect(reg.plugs[0].telemetry.apowerW).toBe(18.5);

      const bound = await service.bind(tPaths, {
        target: `hardware:${HW_PUMP}`, plugId, bulbOnly: true, expectedSteady: { output: true }
      }, issuer);
      const bindingId = bound.bindings[0].id;
      await service.runOnce();
      expect((await service.snapshot()).bindings[0]).toMatchObject({ status: 'synced', output: true });

      // Start timed pause OFF for 15 minutes
      const started = await service.startOverride(tPaths, {
        target: `hardware:${HW_PUMP}`, bindingId, output: false, durationSec: 900
      }, issuer);
      expect(started.bindings[0].override).toMatchObject({ output: false, durationSec: 900, state: 'pending', hardwareTimerExpected: true });
      expect(wake).toHaveBeenCalled();

      // Worker applies override ON->OFF with hardware toggle_after=900
      await service.runOnce();
      const afterApply = await service.snapshot();
      expect(afterApply.bindings[0]).toMatchObject({ status: 'synced', output: false, override: { state: 'active' } });
      expect(sw.timer_duration).toBe(900);

      // Explicit cancel resumes steady ON cleanly and clears hardware timer without tripping attention/timer!
      const overrideId = afterApply.bindings[0].override.id;
      await service.cancelOverride(tPaths, { target: `hardware:${HW_PUMP}`, bindingId, overrideId }, issuer);
      await service.runOnce();
      const resumed = await service.snapshot();
      expect(resumed.bindings[0].override).toBeUndefined();
      expect(resumed.bindings[0]).toMatchObject({ status: 'synced', output: true });
      expect(sw.timer_duration).toBeUndefined();

      // Start another pause, then advance past expiry -> worker auto-expires and resumes ON in same tick!
      await service.startOverride(tPaths, { target: `hardware:${HW_PUMP}`, bindingId, output: false, durationSec: 60 }, issuer);
      await service.runOnce();
      now += 61000;
      await service.runOnce();
      const expired = await service.snapshot();
      expect(expired.bindings[0].override).toBeUndefined();
      expect(expired.bindings[0]).toMatchObject({ status: 'synced', output: true });

      // Probe plug read-only works
      const probed = await service.probePlug({ plugId }, issuer);
      expect(probed.plugs[0].health.reachability).toBe('reachable');

      // Stop sync preempts an active override cleanly and verifies disarm
      await service.startOverride(tPaths, { target: `hardware:${HW_PUMP}`, bindingId, output: false, durationSec: 120 }, issuer);
      await service.runOnce();
      await service.stop(tPaths, { target: `hardware:${HW_PUMP}`, bindingId }, 'owner-1');
      await service.runOnce();
      expect((await service.snapshot()).bindings).toEqual([]);
      expect(sw.output).toBe(false);

      // Verify full operational audit trail contains every lifecycle + override + probe event with zero secret leakage
      const audit = await service.readAuditLog({ limit: 50 });
      const events = audit.events.map(e => e.event);
      expect(events).toEqual(expect.arrayContaining([
        'plug_registered', 'binding_created', 'override_started', 'override_applied',
        'override_cancelled', 'override_expired', 'plug_probe_completed',
        'binding_stop_requested', 'binding_stop_verified'
      ]));
      expect(JSON.stringify(audit)).not.toContain('pw-secret');
      expect(JSON.stringify(audit)).not.toContain('192.168.1.20');

      const exported = await service.exportAuditLog({ mode: 'sanitized' });
      expect(exported.mode).toBe('sanitized');
      expect(exported.ndjson).not.toContain('Pump Plug');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test.each([
    ['mister', 'save in flight'], ['pump', 'cancel before readback'], ['mister', 'save before readback']
  ])('covers override guards, %s cooldown and interruption with %s', async (waterType, interruption) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sps-ov-edges-'));
    try {
      let now = NOW;
      const badZoneBinding = {
        id: 'bz', target: 'main_lights', status: 'synced', stopping: false, journal: null,
        desired: { kind: 'schedule', intervals: [{ start: '08:00', end: '20:00' }], timezone: 'Invalid/Zone', generation: 'g1' }
      };
      expect(planManualOverride({ binding: null, output: true, durationSec: 60, nowMs: now })).toMatchObject({ ok: false, code: 'SMART_PLUG_SYNC_INVALID' });
      expect(planManualOverride({ binding: badZoneBinding, output: true, durationSec: 5, nowMs: now })).toMatchObject({ ok: false, code: 'SMART_PLUG_SYNC_INVALID' });
      expect(planManualOverride({ binding: badZoneBinding, output: true, durationSec: 60, nowMs: now })).toMatchObject({ ok: false, code: 'SMART_PLUG_SYNC_NEAR_EDGE' });

      // reconcileOverrideShelly defensive branches
      expect(await reconcileOverrideShelly({ outlet: {}, binding: {}, persist: jest.fn() })).toEqual({ status: 'no_override' });
      expect(await reconcileOverrideShelly({ outlet: {}, binding: { override: { id: 'o' }, journal: { inFlight: { action: 'x' } } }, persist: jest.fn() }))
        .toEqual({ status: 'attention', reason: 'unknown-mutation' });
      expect(await reconcileOverrideShelly({ outlet: null, binding: { override: { id: 'o' } }, persist: jest.fn() }))
        .toEqual({ status: 'pending', reason: 'unavailable' });

      const ovPending = {
        id: 'ov-p', output: false, durationSec: 60, requestedAtMs: now, appliedAtMs: null,
        expiresAtMs: now + 60000, actorUserId: 'o1', state: 'pending', hardwareTimerExpected: false
      };
      const baseBinding = {
        id: 'bt', target: `hardware:${HW_MISTER}`,
        desired: { kind: 'trigger', triggers: [], timezone: 'UTC', generation: 'gt' },
        triggerState: { activeRuleId: 'tr_11111111', activeTimerDuration: 30, activeTimerStartedAt: 1000, activeUntilMs: now + 30000 },
        journal: { deviceId: 'other-dev', jobs: [], desired: null, inFlight: null },
        override: ovPending
      };
      const mkOutlet = (overrides = {}) => ({
        deviceId: 'dev-t',
        getConfig: jest.fn(async () => ({ initial_state: 'off', auto_on: false, auto_off: false, timezone: 'UTC' })),
        listJobs: jest.fn(async () => ({ jobs: [], rev: 1 })),
        getSwitch: jest.fn(async () => ({ id: 0, output: true, timer_duration: 30, timer_started_at: 1000, timer_type: 'toggle_after' })),
        setOutput: jest.fn(async () => ({ was_on: true })),
        ...overrides
      });
      expect(await reconcileOverrideShelly({ outlet: mkOutlet(), binding: baseBinding, persist: jest.fn(), nowMs: () => now }))
        .toEqual({ status: 'attention', reason: 'ownership' });

      const goodJournal = { deviceId: 'dev-t', jobs: [{ id: 5, enable: true, on: true, timespec: '0 0 8 * * *', tag: 'gaia0123456789abcdef' }], desired: null, inFlight: null };
      expect(await reconcileOverrideShelly({
        outlet: mkOutlet({ getConfig: async () => ({ initial_state: 'on', auto_on: false, auto_off: false, timezone: 'UTC' }) }),
        binding: { ...baseBinding, journal: { deviceId: 'dev-t', jobs: [], desired: null, inFlight: null } },
        persist: jest.fn(), nowMs: () => now
      })).toEqual({ status: 'attention', reason: 'configuration' });
      expect(await reconcileOverrideShelly({
        outlet: mkOutlet({ listJobs: async () => ({ jobs: 'bad' }) }),
        binding: { ...baseBinding, journal: { deviceId: 'dev-t', jobs: [], desired: null, inFlight: null } },
        persist: jest.fn(), nowMs: () => now
      })).toEqual({ status: 'pending', reason: 'unavailable' });
      expect(await reconcileOverrideShelly({
        outlet: mkOutlet({ listJobs: async () => ({ jobs: [] }) }),
        binding: { ...baseBinding, journal: goodJournal },
        persist: jest.fn(), nowMs: () => now
      })).toEqual({ status: 'attention', reason: 'ownership' });
      expect(await reconcileOverrideShelly({
        outlet: mkOutlet({ listJobs: async () => ({ jobs: [{ id: 99, enable: true, timespec: '*', calls: [] }] }) }),
        binding: { ...baseBinding, journal: { deviceId: 'dev-t', jobs: [], desired: null, inFlight: null } },
        persist: jest.fn(), nowMs: () => now
      })).toEqual({ status: 'attention', reason: 'foreign-job' });
      expect(await reconcileOverrideShelly({
        outlet: mkOutlet({ getSwitch: async () => ({ id: 0, output: 'bad' }) }),
        binding: { ...baseBinding, journal: { deviceId: 'dev-t', jobs: [], desired: null, inFlight: null } },
        persist: jest.fn(), nowMs: () => now
      })).toEqual({ status: 'pending', reason: 'unavailable' });
      expect(await reconcileOverrideShelly({
        outlet: mkOutlet(),
        binding: { ...baseBinding, journal: { deviceId: 'dev-t', jobs: [], desired: null, inFlight: null } },
        persist: jest.fn(), checkIntent: async () => false, nowMs: () => now
      })).toEqual({ status: 'pending', reason: 'intent-changed' });

      // Aborted setOutput clears inFlight cleanly
      let abortedJournal = { deviceId: 'dev-t', jobs: [], desired: null, inFlight: null };
      const abortedRes = await reconcileOverrideShelly({
        outlet: mkOutlet({ setOutput: async () => { throw Object.assign(new Error('aborted'), { code: 'aborted' }); } }),
        binding: { ...baseBinding, journal: abortedJournal },
        persist: async next => { abortedJournal = next; }, nowMs: () => now
      });
      expect(abortedRes).toEqual({ status: 'pending', reason: 'intent-changed' });
      expect(abortedJournal.inFlight).toBeNull();

      // Readback mismatch after setOutput -> unknown-mutation
      let badReadJournal = { deviceId: 'dev-t', jobs: [], desired: null, inFlight: null };
      const badReadRes = await reconcileOverrideShelly({
        outlet: mkOutlet({ getSwitch: jest.fn().mockResolvedValueOnce({ id: 0, output: true, timer_duration: 30, timer_started_at: 1000 }).mockResolvedValueOnce({ id: 0, output: true }) }),
        binding: { ...baseBinding, journal: badReadJournal },
        persist: async next => { badReadJournal = next; }, nowMs: () => now
      });
      expect(badReadRes).toEqual({ status: 'attention', reason: 'unknown-mutation' });

      // Non-mutating transport error -> pending unavailable
      expect(await reconcileOverrideShelly({
        outlet: mkOutlet({ getConfig: async () => { throw new Error('net'); } }),
        binding: { ...baseBinding, journal: { deviceId: 'dev-t', jobs: [], desired: null, inFlight: null } },
        persist: jest.fn(), nowMs: () => now
      })).toEqual({ status: 'pending', reason: 'unavailable' });

      // Software-only OFF override applies cleanly with hardwareTimerExpected: false
      let offJournal = { deviceId: 'dev-t', jobs: [], desired: null, inFlight: null };
      const offRes = await reconcileOverrideShelly({
        outlet: mkOutlet({ getSwitch: jest.fn().mockResolvedValueOnce({ id: 0, output: true, timer_duration: 30, timer_started_at: 1000 }).mockResolvedValueOnce({ id: 0, output: false }) }),
        binding: { ...baseBinding, journal: offJournal },
        persist: async next => { offJournal = next; }, nowMs: () => now
      });
      expect(offRes).toMatchObject({ status: 'synced', output: false, overrideApplied: { hardwareToggleAfterSec: null } });

      // Worker + service: probe failure, electrical fault transition, outage recovery, interruption, baseline cancel, water cooldown, state validation
      const store = createSmartPlugStore({ fs, path, notesDir: dir });
      const auditLog = createSmartPlugAuditLog({ fs, path, notesDir: dir, nowMs: () => now });
      const telemetryCache = createPlugHealthCache({ nowMs: () => now });
      const badOv = { id: 'o', output: true, durationSec: 0, requestedAtMs: 1, expiresAtMs: 2, state: 'pending', hardwareTimerExpected: true };
      const p1 = { id: 'p1', name: 'Mister Plug', model: 'S4PL-00116US', address: '192.168.1.30', password: 'pw', deviceId: 'dev-m' };
      const bInvalid = {
        id: 'b1', terrariumId: 't1', target: `hardware:${HW_MISTER}`, plugId: 'p1', stopping: false, status: 'synced', journal: null,
        desired: { kind: 'schedule', intervals: [{ start: '08:00', end: '09:00' }], timezone: 'UTC', generation: 'g1' }, override: badOv
      };
      expect(() => store.write({ version: 4, plugs: [p1], bindings: [bInvalid] })).toThrow();
      expect(() => store.write({ version: 4, plugs: [p1], bindings: [{ ...bInvalid, override: { ...badOv, durationSec: 60, state: 'bad' } }] })).toThrow();
      expect(() => store.write({ version: 4, plugs: [p1], bindings: [{ ...bInvalid, override: { ...badOv, durationSec: 60, expiresAtMs: 0 } }] })).toThrow();
      expect(() => store.write({ version: 4, plugs: [p1], bindings: [{ ...bInvalid, override: { ...badOv, durationSec: 60, hardwareTimerExpected: 'yes' } }] })).toThrow();
      expect(() => store.write({ version: 4, plugs: [p1], bindings: [{ ...bInvalid, override: { ...badOv, durationSec: 60, hardwareTimerExpected: false } }] })).toThrow();
      expect(() => store.write({ version: 4, plugs: [p1], bindings: [{ ...bInvalid, override: 'not-obj' }] })).toThrow();

      // Worker audit events for faults, recovery, power faults, power-while-off, interruption, and water cooldown
      let swState = { id: 0, output: false, apower: 0, voltage: 120.1, errors: ['overcurrent'] };
      let failCode = 'auth';
      let failReadback = false;
      let beforeSwitchRead;
      let humidity = 75;
      const baseline = {
        hardware: [{
          id: HW_MISTER, type: waterType, name: 'Bench water load', icon: 'water-pump', description: '', mode: 'trigger',
          timers: [],
          triggers: [{
            id: 'tr_11111111-1111-4111-8111-111111111111', sensor_label: 'Canopy', metric: 'humidity_pct',
            direction: 'below', threshold: 60, release_deadband: 5, max_duration_sec: 60, cooldown_sec: 300, max_runs_per_24h: 8, max_stale_sec: 600
          }]
        }]
      };
      let featureOn = true;
      const svc = createSmartPlugSyncService({
        fs, path, notesDir: dir, timezone: 'UTC', available: true, hostMode: 'private-lan',
        featureEnabled: () => featureOn, hardwareCardsEnabled: () => true, canRun: () => true,
        connect: jest.fn(async () => {
          if (failCode) throw Object.assign(new Error('fail'), { code: failCode });
          return {
            deviceId: 'dev-m', model: 'S4PL-00116US', initialSwitch: { ...swState },
            getConfig: async () => ({ initial_state: 'off', auto_on: false, auto_off: false, timezone: 'UTC' }),
            listJobs: async () => ({ jobs: [], rev: 1 }),
            getSwitch: async () => {
              await beforeSwitchRead?.();
              if (failReadback) throw Object.assign(new Error('Switch read failed'), { code: 'response' });
              return { ...swState };
            },
            setOutput: async (on, _b, opts) => {
              swState = {
                ...swState, output: on, apower: on ? 12 : 0, source: 'http',
                ...(opts?.toggleAfterSec
                  ? { timer_duration: timerDuration(opts), timer_started_at: Math.floor(now / 1000), timer_type: 'toggle_after' }
                  : { timer_duration: undefined, timer_started_at: undefined, timer_type: undefined })
              };
              return { was_on: !on };
            }
          };
        }),
        reconcile: reconcileShelly,
        readTelemetry: async () => [{ label: 'Canopy', humidity_pct: humidity, timestamp: new Date(now).toISOString() }],
        nowMs: () => now, readBaseline: () => baseline, store, auditLog, telemetryCache
      });
      const issuer = { userId: 'owner-1', isLive: () => true, run: fn => fn() };
      const tPaths = { terrariumId: 't1', baselineJsonFile: path.join(dir, 't1', 'baseline.json'), terrarium: { id: 't1' } };
      fs.mkdirSync(path.join(dir, 't1'), { recursive: true });

      // Failed register audit
      await expect(svc.register({ name: 'M', address: '192.168.1.30', password: 'pw' }, issuer)).rejects.toMatchObject({ code: 'SMART_PLUG_SYNC_AUTH_FAILED' });
      failCode = null;
      const reg = await svc.register({ name: 'Mister', address: '192.168.1.30', password: 'pw' }, issuer);
      const plugId = reg.plugs[0].id;
      expect((await svc.readAuditLog()).events).toContainEqual(expect.objectContaining({
        event: 'power_fault_detected', severity: 'critical', plugId, reason: 'overcurrent'
      }));
      swState.errors = ['overpower'];
      await svc.probePlug({ plugId }, issuer);
      expect((await svc.readAuditLog()).events).toContainEqual(expect.objectContaining({
        event: 'power_fault_detected', severity: 'critical', plugId, reason: 'overpower'
      }));

      // Probe validation, not found, and offline failure
      await expect(svc.probePlug({}, issuer)).rejects.toMatchObject({ code: 'SMART_PLUG_SYNC_INVALID' });
      await expect(svc.probePlug({ plugId: 'missing' }, issuer)).rejects.toMatchObject({ code: 'SMART_PLUG_SYNC_NOT_FOUND' });
      failCode = 'transport';
      const failedProbe = await svc.probePlug({ plugId }, issuer);
      expect(failedProbe.plugs[0].health.reachability).toBe('unreachable');
      failCode = null;

      // Bind trigger card and sync -> recovers from outage + logs overtemp/cleared/power-while-off transitions
      const bound = await svc.bind(tPaths, {
        target: `hardware:${HW_MISTER}`, plugId, bulbOnly: true,
        expectedTrigger: { kind: 'trigger', triggers: baseline.hardware[0].triggers, timezone: 'UTC' }
      }, issuer);
      let bindingId = bound.bindings[0].id;
      swState = { id: 0, output: false, apower: 4.5, voltage: 120.0, temperature: { tC: 84.0 }, errors: ['overtemp'] };
      await svc.runOnce();
      await expect(svc.startOverride(tPaths, { target: `hardware:${HW_MISTER}`, bindingId, output: true, durationSec: 30 }, issuer))
        .rejects.toMatchObject({ code: 'SMART_PLUG_SYNC_PLUG_FAULT' });

      // Clear electrical fault, start Override ON (30s) -> trigger inhibited by manual-override
      swState = { id: 0, output: false, apower: 0, voltage: 120.0, temperature: { tC: 35.0 }, errors: [] };
      await svc.runOnce();
      await expect(svc.startOverride(tPaths, { bad: true }, issuer)).rejects.toMatchObject({ code: 'SMART_PLUG_SYNC_INVALID' });
      await expect(svc.startOverride(tPaths, { target: `hardware:${HW_MISTER}`, bindingId: 'missing', output: true, durationSec: 30 }, issuer))
        .rejects.toMatchObject({ code: 'SMART_PLUG_SYNC_NOT_FOUND' });
      await expect(svc.cancelOverride(tPaths, { bad: true }, issuer)).rejects.toMatchObject({ code: 'SMART_PLUG_SYNC_INVALID' });
      await expect(svc.cancelOverride(tPaths, { target: `hardware:${HW_MISTER}`, bindingId, overrideId: 'missing' }, issuer))
        .rejects.toMatchObject({ code: 'SMART_PLUG_SYNC_NOT_FOUND' });

      const activeRequest = await svc.startOverride(tPaths, { target: `hardware:${HW_MISTER}`, bindingId, output: true, durationSec: 30 }, issuer);
      await svc.runOnce();
      expect((await svc.snapshot()).bindings[0].triggerState.inhibitedReason).toBe('manual-override');

      failReadback = true;
      expect(await svc.runOnce()).toMatchObject({ results: [{ status: 'pending', reason: 'unavailable' }] });
      expect((await svc.readAuditLog()).events).toContainEqual(expect.objectContaining({
        event: 'plug_unreachable', plugId, reason: 'response'
      }));
      failReadback = false;

      // The physical stop must win whether the save or cancel lands before or during readback.
      const trippingBaseline = structuredClone(baseline);
      trippingBaseline.hardware[0].triggers[0].threshold = 80;
      const save = () => svc.mutateBaseline({ terrariumId: 't1', baseline: trippingBaseline, owner: true }, async () => {
        baseline.hardware[0].triggers[0].threshold = 80;
      });
      if (interruption === 'save in flight') {
        beforeSwitchRead = async () => { beforeSwitchRead = undefined; await save(); };
      } else if (interruption === 'save before readback') {
        await save();
      } else {
        await svc.cancelOverride(tPaths, { target: `hardware:${HW_MISTER}`, bindingId, overrideId: activeRequest.bindings[0].override.id }, issuer);
      }
      swState = { id: 0, output: false, apower: 0, source: 'button', errors: [] };
      await svc.runOnce();
      const interrupted = (await svc.snapshot()).bindings[0];
      expect(interrupted.override).toBeUndefined();
      expect(interrupted).toMatchObject({ status: 'attention', reason: 'external-override-interrupted' });
      const nextEdit = structuredClone(baseline);
      nextEdit.hardware[0].triggers[0].threshold = 81;
      await svc.mutateBaseline({ terrariumId: 't1', baseline: nextEdit, owner: true }, async () => {
        baseline.hardware[0].triggers[0].threshold = 81;
      });
      expect(await svc.runOnce()).toMatchObject({ results: [{ status: 'attention', reason: 'external-override-interrupted' }] });
      expect(swState.output).toBe(false);
      await svc.stop(tPaths, { target: `hardware:${HW_MISTER}`, bindingId }, 'owner-1');
      await svc.runOnce();
      baseline.hardware[0].triggers[0].threshold = 60;
      const relinked = await svc.bind(tPaths, {
        target: `hardware:${HW_MISTER}`, plugId, bulbOnly: true,
        expectedTrigger: { kind: 'trigger', triggers: baseline.hardware[0].triggers, timezone: 'UTC' }
      }, issuer);
      bindingId = relinked.bindings[0].id;
      await svc.runOnce();

      // Interrupt an actual trigger run with an OFF override and keep its cooldown.
      humidity = 45;
      await svc.runOnce();
      expect(swState.output).toBe(true);
      expect(store.read().bindings[0].triggerState.activeRuleId).toBe(baseline.hardware[0].triggers[0].id);
      const paused = await svc.startOverride(tPaths, { target: `hardware:${HW_MISTER}`, bindingId, output: false, durationSec: 10 }, issuer);
      await svc.runOnce();
      expect(swState.output).toBe(false);
      expect(store.read().bindings[0].triggerState).toMatchObject({ activeRuleId: null, lastEndedMs: now });
      expect((await svc.readAuditLog()).events).toContainEqual(expect.objectContaining({
        event: 'trigger_released', bindingId,
        details: { ruleId: baseline.hardware[0].triggers[0].id, endCause: 'manual-override' }
      }));
      await svc.cancelOverride(tPaths, { target: `hardware:${HW_MISTER}`, bindingId, overrideId: paused.bindings[0].override.id }, issuer);
      humidity = 75;
      await svc.runOnce();

      // Restart override ON and let it expire -> applies water-load cooldown (`lastEndedMs`)
      const retryOn = () => svc.startOverride(tPaths, { target: `hardware:${HW_MISTER}`, bindingId, output: true, durationSec: 30 }, issuer);
      await expect(retryOn()).rejects.toMatchObject({ code: 'SMART_PLUG_SYNC_COOLDOWN' });
      now += 300000;
      await svc.startOverride(tPaths, { target: `hardware:${HW_MISTER}`, bindingId, output: true, durationSec: 30 }, issuer);
      await svc.runOnce();
      now += 31000;
      await svc.runOnce();
      expect(store.read().bindings[0].triggerState.lastEndedMs).toBe(now);

      await expect(retryOn()).rejects.toMatchObject({ code: 'SMART_PLUG_SYNC_COOLDOWN' });
      now += 300000;
      const timed = await retryOn();
      await svc.runOnce();
      const { id: overrideId, expiresAtMs } = timed.bindings[0].override;
      now += 1000;
      humidity = 45;
      await svc.cancelOverride(tPaths, { target: `hardware:${HW_MISTER}`, bindingId, overrideId }, issuer);
      await svc.runOnce();
      expect(swState.output).toBe(false);
      expect(store.read().bindings[0].triggerState).toMatchObject({ lastEndedMs: expiresAtMs, inhibitedReason: 'cooldown' });

      // Baseline edit cancels active override
      await svc.startOverride(tPaths, { target: `hardware:${HW_MISTER}`, bindingId, output: false, durationSec: 60 }, issuer);
      const updatedBaseline = structuredClone(baseline);
      updatedBaseline.hardware[0].triggers[0].threshold = 55;
      await svc.mutateBaseline({ terrariumId: 't1', baseline: updatedBaseline, owner: true }, async () => 'ok');
      expect(store.read().bindings[0].override).toBeUndefined();

      // Disabled feature blocks audit read/export
      featureOn = false;
      await expect(svc.readAuditLog()).rejects.toMatchObject({ code: 'SMART_PLUG_SYNC_UNAVAILABLE' });
      await expect(svc.exportAuditLog()).rejects.toMatchObject({ code: 'SMART_PLUG_SYNC_UNAVAILABLE' });

      featureOn = true;
      const allEvents = (await svc.readAuditLog({ limit: 100 })).events.map(e => e.event);
      expect(allEvents).toEqual(expect.arrayContaining([
        'plug_recovered', 'power_fault_detected', 'power_fault_cleared', 'relay_anomaly_detected',
        'override_refused', 'override_started', 'override_applied', 'override_cancelled', 'override_expired',
        'binding_baseline_updated'
      ]));

      // Additional worker & service branches: identity/config faults, attention cleared, stop deferred, setSteadyOutput clearing override
      const steadyCardId = 'hw_44444444-4444-4444-8444-444444444444';
      const steadyBaseline = {
        hardware: [
          ...updatedBaseline.hardware,
          { id: steadyCardId, type: 'fan', name: 'Steady Fan', icon: 'fan', description: '', mode: 'always_on', timers: [], triggers: [] }
        ]
      };
      let steadySw = { id: 0, output: true, apower: 10, voltage: 120, errors: [] };
      let steadyFail = null;
      let configReads = 0;
      let failConfigRead;
      const steadySvc = createSmartPlugSyncService({
        fs, path, notesDir: dir, timezone: 'UTC', available: true, hostMode: 'private-lan',
        featureEnabled: () => true, hardwareCardsEnabled: () => true, canRun: () => true,
        connect: jest.fn(async () => {
          if (steadyFail) throw Object.assign(new Error('f'), { code: steadyFail });
          return {
            deviceId: 'dev-steady', model: 'S4PL-00116US', initialSwitch: { ...steadySw },
            getConfig: async () => {
              if (++configReads === failConfigRead) throw Object.assign(new Error('Settings read failed'), { code: 'response' });
              return { initial_state: 'off', auto_on: false, auto_off: false, timezone: 'UTC' };
            },
            listJobs: async () => {
              if (failReadback) throw Object.assign(new Error('Schedule read failed'), { code: 'response' });
              return { jobs: [], rev: 1 };
            },
            getSwitch: async () => ({ ...steadySw }),
            setOutput: async (on, _b, opts) => {
              steadySw = {
                ...steadySw, output: on, apower: on ? 10 : 0,
                ...(opts?.toggleAfterSec
                  ? { timer_duration: timerDuration(opts), timer_started_at: Math.floor(now / 1000), timer_type: 'toggle_after' }
                  : { timer_duration: undefined, timer_started_at: undefined, timer_type: undefined })
              };
              return { was_on: !on };
            }
          };
        }),
        reconcile: reconcileShelly,
        nowMs: () => now, readBaseline: () => steadyBaseline, store, auditLog, telemetryCache
      });
      const r2 = await steadySvc.register({ name: 'Steady Plug', address: '192.168.1.31', password: 'pw2' }, issuer);
      const p2 = r2.plugs.find(p => p.name === 'Steady Plug').id;
      const b2 = (await steadySvc.bind(tPaths, { target: `hardware:${steadyCardId}`, plugId: p2, bulbOnly: true, expectedSteady: { output: true } }, issuer)).bindings.find(b => b.plugId === p2).id;
      failReadback = true;
      await steadySvc.runOnce();
      const steadyReadback = (await steadySvc.snapshot()).plugs.find(plug => plug.id === p2);
      expect(steadyReadback.health).toMatchObject({ reachability: 'unreachable', lastErrorCode: 'response' });
      expect((await steadySvc.readAuditLog()).events).toContainEqual(expect.objectContaining({
        event: 'plug_unreachable', plugId: p2, reason: 'response'
      }));
      await steadySvc.probePlug({ plugId: p2 }, issuer);
      await steadySvc.runOnce();
      expect((await steadySvc.snapshot()).plugs.find(plug => plug.id === p2).health).toMatchObject({ consecutiveFailures: 2 });
      const stillFailing = (await steadySvc.readAuditLog({ plugId: p2, category: 'fault' })).events;
      expect(stillFailing.map(event => event.event)).toEqual(['plug_unreachable']);
      failReadback = false;
      await steadySvc.runOnce();
      expect((await steadySvc.readAuditLog({ plugId: p2, category: 'fault' })).events[0]).toMatchObject({
        event: 'plug_recovered', details: { consecutiveFailures: 2 }
      });
      await steadySvc.startOverride(tPaths, { target: `hardware:${steadyCardId}`, bindingId: b2, output: false, durationSec: 120 }, issuer);
      // Permanent steady switch clears pending/active override cleanly
      await steadySvc.setSteadyOutput(tPaths, { target: `hardware:${steadyCardId}`, bindingId: b2, output: false }, issuer);
      expect(store.read().bindings.find(b => b.id === b2).override).toBeUndefined();
      // Identity fault -> attention_entered, then recovery -> attention_cleared
      steadyFail = 'identity';
      await steadySvc.runOnce();
      steadyFail = 'configuration';
      await steadySvc.runOnce();
      steadyFail = null;
      await steadySvc.runOnce();
      // Stop while offline -> binding_stop_deferred
      await steadySvc.stop(tPaths, { target: `hardware:${steadyCardId}`, bindingId: b2 }, 'owner-1');
      steadyFail = 'transport';
      await steadySvc.runOnce();
      steadyFail = null;
      await steadySvc.runOnce();

      const extraEvents = (await steadySvc.readAuditLog({ limit: 100 })).events.map(e => e.event);
      expect(extraEvents).toEqual(expect.arrayContaining([
        'plug_identity_fault', 'plug_config_fault', 'attention_entered', 'attention_cleared',
        'steady_output_requested', 'steady_output_verified', 'binding_stop_deferred'
      ]));

      const steadyTarget = `hardware:${steadyCardId}`;
      const linkedAgain = await steadySvc.bind(tPaths, { target: steadyTarget, plugId: p2, bulbOnly: true, expectedSteady: { output: true } }, issuer);
      const resumedBinding = linkedAgain.bindings.find(b => b.plugId === p2);
      await steadySvc.runOnce();
      const pause = await steadySvc.startOverride(tPaths, {
        target: steadyTarget, bindingId: resumedBinding.id, output: false, durationSec: 120
      }, issuer);
      const resumeOverrideId = pause.bindings.find(b => b.id === resumedBinding.id).override.id;
      await steadySvc.runOnce();
      await steadySvc.cancelOverride(tPaths, { target: steadyTarget, bindingId: resumedBinding.id, overrideId: resumeOverrideId }, issuer);
      failConfigRead = configReads + 1; // Even the first config failure must not strand auto-ON.
      await steadySvc.runOnce();
      expect((await steadySvc.snapshot()).bindings.find(b => b.id === resumedBinding.id)).toMatchObject({
        status: 'pending', override: { id: resumeOverrideId, state: 'resuming' }
      });
      expect(steadySw.timer_duration).toBeUndefined();
      expect(steadySw.output).toBe(false);

      steadySw = { id: 0, output: false, source: 'button', errors: [] };
      await steadySvc.runOnce();
      expect((await steadySvc.snapshot()).bindings.find(b => b.id === resumedBinding.id)).toMatchObject({
        status: 'attention', reason: 'external-override-interrupted'
      });
      expect(steadySw.output).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('security review regressions: fresh preflight clock, fresh fault refusal, strict timer readback, and scheduled auto-ON clock/job verification', async () => {
    // 1. Slow preflight causing expiry before dispatch never energizes; beforeSend rejects expired intent
    let now = NOW;
    const setOutput = jest.fn(async (_on, beforeSend) => {
      if (typeof beforeSend === 'function' && await beforeSend() !== true) {
        throw Object.assign(new Error('aborted'), { code: 'aborted' });
      }
      return { was_on: false };
    });
    const slowOutlet = {
      deviceId: 'dev-sec',
      getConfig: jest.fn(async () => { now += 65000; return { initial_state: 'off', auto_on: false, auto_off: false, timezone: 'UTC' }; }),
      listJobs: jest.fn(async () => ({ jobs: [], rev: 1 })),
      getSwitch: jest.fn(async () => ({ id: 0, output: false })),
      setOutput
    };
    const pendingOn = {
      id: 'b-sec', target: `hardware:${HW_PUMP}`,
      desired: { kind: 'steady', output: false, generation: 'g1' },
      journal: { deviceId: 'dev-sec', jobs: [], desired: { kind: 'steady', output: false, generation: 'g1' }, inFlight: null },
      override: {
        id: 'ov-exp', output: true, durationSec: 60, requestedAtMs: NOW, appliedAtMs: null,
        expiresAtMs: NOW + 60000, actorUserId: 'o1', state: 'pending', hardwareTimerExpected: true
      }
    };
    const expRes = await reconcileOverrideShelly({ outlet: slowOutlet, binding: pendingOn, persist: jest.fn(), nowMs: () => now });
    expect(expRes).toEqual({ status: 'override_expired', expiredCause: 'expired-before-apply' });
    expect(setOutput).not.toHaveBeenCalled();

    // 2. Fresh switch readback reporting electrical fault blocks pending Override ON even on cold cache
    now = NOW;
    const faultOutlet = {
      deviceId: 'dev-sec',
      getConfig: jest.fn(async () => ({ initial_state: 'off', auto_on: false, auto_off: false, timezone: 'UTC' })),
      listJobs: jest.fn(async () => ({ jobs: [], rev: 1 })),
      getSwitch: jest.fn(async () => ({ id: 0, output: false, errors: ['overpower'] })),
      setOutput: jest.fn()
    };
    expect(await reconcileOverrideShelly({ outlet: faultOutlet, binding: pendingOn, persist: jest.fn(), nowMs: () => now }))
      .toEqual({ status: 'override_refused_fault', faults: ['overpower'] });
    expect(faultOutlet.setOutput).not.toHaveBeenCalled();

    const faultedOn = {
      ...faultOutlet,
      getSwitch: jest.fn().mockResolvedValueOnce({ output: false, apower: 0 })
        .mockResolvedValueOnce({ output: true, errors: ['overcurrent'], timer_started_at: now / 1000, timer_duration: 60 })
        .mockResolvedValueOnce({ output: false, apower: 0 }),
      setOutput: jest.fn(async (on, before, opts) => { if (on) timerDuration(opts); })
    };
    const fence = jest.fn();
    expect(await reconcileOverrideShelly({ outlet: faultedOn, binding: pendingOn, persist: fence, nowMs: () => now }))
      .toEqual({ status: 'attention', reason: 'unknown-mutation' });
    expect(faultedOn.setOutput.mock.calls.map(([on]) => on)).toEqual([true, false]);
    expect(faultedOn.getSwitch).toHaveBeenCalledTimes(3);
    expect(fence.mock.calls.at(-1)[0].inFlight.action).toBe('override_set');

    // 3. Missing timer evidence on readback fails closed to unknown-mutation; missing timer during active monitoring fails to attention/timer
    const missingTimerOutlet = {
      deviceId: 'dev-sec',
      getConfig: jest.fn(async () => ({ initial_state: 'off', auto_on: false, auto_off: false, timezone: 'UTC' })),
      listJobs: jest.fn(async () => ({ jobs: [], rev: 1 })),
      getSwitch: jest.fn().mockResolvedValueOnce({ id: 0, output: false }).mockResolvedValueOnce({ id: 0, output: true }),
      setOutput: jest.fn(async () => ({ was_on: false }))
    };
    expect(await reconcileOverrideShelly({ outlet: missingTimerOutlet, binding: pendingOn, persist: jest.fn(), nowMs: () => now }))
      .toEqual({ status: 'attention', reason: 'unknown-mutation' });

    const activeMissingTimer = {
      ...pendingOn,
      journal: { ...pendingOn.journal, activeOverride: { overrideId: 'ov-exp', output: true, duration: 60, startedAt: 1000, expiresAtMs: NOW + 60000 } },
      override: { ...pendingOn.override, state: 'active', appliedAtMs: NOW }
    };
    expect(await reconcileOverrideShelly({
      outlet: { ...faultOutlet, getSwitch: jest.fn().mockResolvedValueOnce({ output: true }).mockResolvedValueOnce({ output: false, apower: 0 }) },
      binding: activeMissingTimer, persist: jest.fn(), nowMs: () => NOW + 10000
    })).toEqual({ status: 'attention', reason: 'timer' });
    expect(faultOutlet.setOutput).toHaveBeenCalledWith(false);

    // 4. Scheduled OFF override with hardware toggle_after requires matching installed schedule + synced device clock
    const schedDesired = { kind: 'schedule', intervals: [{ start: '08:00', end: '20:00' }], timezone: 'UTC', generation: 'gs1' };
    const matchedJobs = [
      { id: 1, enable: true, on: true, timespec: '0 0 8 * * *', tag: 'gaia0123456789abcdef' },
      { id: 2, enable: true, on: false, timespec: '0 0 20 * * *', tag: 'gaiafedcba9876543210' }
    ];
    const deviceJobs = matchedJobs.map(j => ({
      id: j.id, enable: j.enable, timespec: j.timespec,
      calls: [{ method: 'Switch.Set', params: { id: 0, on: j.on, tag: j.tag } }]
    }));
    const schedOffBinding = {
      id: 'b-sch', target: 'main_lights', desired: schedDesired,
      journal: { deviceId: 'dev-sec', jobs: [], desired: null, inFlight: null },
      override: {
        id: 'ov-sch', output: false, durationSec: 300, requestedAtMs: NOW, appliedAtMs: null,
        expiresAtMs: NOW + 300000, actorUserId: 'o1', state: 'pending', hardwareTimerExpected: true
      }
    };
    const schedOutlet = {
      deviceId: 'dev-sec',
      getConfig: jest.fn(async () => ({ initial_state: 'off', auto_on: false, auto_off: false, timezone: 'UTC' })),
      listJobs: jest.fn(async () => ({ jobs: [], rev: 1 })),
      getClock: jest.fn(async () => ({ time: null, unixtime: null })),
      getSwitch: jest.fn(async () => ({ id: 0, output: true })),
      setOutput: jest.fn(async (_output, beforeSend, options) => {
        expect(await beforeSend()).toBe(true);
        expect(timerDuration(options)).toBe(300);
        return { was_on: true };
      })
    };
    // Uninstalled schedule refuses hardware auto-ON
    expect(await reconcileOverrideShelly({ outlet: schedOutlet, binding: schedOffBinding, persist: jest.fn(), nowMs: () => NOW }))
      .toEqual({ status: 'pending', reason: 'clock-or-edge' });
    expect(schedOutlet.setOutput).not.toHaveBeenCalled();

    // Matching schedule + unsynchronized device clock still refuses hardware auto-ON
    schedOffBinding.journal = { deviceId: 'dev-sec', jobs: matchedJobs, desired: schedDesired, inFlight: null };
    schedOutlet.listJobs.mockResolvedValue({ jobs: deviceJobs, rev: 1 });
    expect(await reconcileOverrideShelly({ outlet: schedOutlet, binding: schedOffBinding, persist: jest.fn(), nowMs: () => NOW }))
      .toEqual({ status: 'pending', reason: 'clock-or-edge' });
    expect(schedOutlet.setOutput).not.toHaveBeenCalled();

    // Matching schedule + valid synced device clock inside ON window allows hardware auto-ON cleanly
    schedOutlet.getClock.mockResolvedValue({ time: '14:00', unixtime: NOW / 1000 });
    schedOutlet.getSwitch.mockResolvedValueOnce({ id: 0, output: true })
      .mockResolvedValueOnce({ id: 0, output: false, timer_duration: 300, timer_started_at: NOW / 1000, timer_type: 'toggle_after' });
    expect(await reconcileOverrideShelly({ outlet: schedOutlet, binding: schedOffBinding, persist: jest.fn(), nowMs: () => NOW }))
      .toMatchObject({ status: 'synced', output: false, overrideApplied: { hardwareToggleAfterSec: 300 } });

    // 5. Device clock skew crossing ON boundary refuses scheduled auto-ON even if server is inside ON window
    const justAfterOn = Date.parse('2026-07-01T08:00:30Z');
    const skewBinding = {
      ...schedOffBinding,
      override: { ...schedOffBinding.override, durationSec: 30, requestedAtMs: justAfterOn, expiresAtMs: justAfterOn + 30000 }
    };
    const skewOutlet = {
      ...schedOutlet,
      getClock: jest.fn(async () => ({ time: '07:59', unixtime: (justAfterOn - 45000) / 1000 })),
      getSwitch: jest.fn(async () => ({ id: 0, output: true })),
      setOutput: jest.fn()
    };
    expect(await reconcileOverrideShelly({ outlet: skewOutlet, binding: skewBinding, persist: jest.fn(), nowMs: () => justAfterOn }))
      .toEqual({ status: 'pending', reason: 'clock-or-edge' });
    expect(skewOutlet.setOutput).not.toHaveBeenCalled();

    // 6. Delayed dispatch after challenge shrinks the timer, leaving room for the write deadline.
    let delayedNow = NOW;
    const delayedOutlet = {
      deviceId: 'dev-sec',
      getConfig: jest.fn(async () => ({ initial_state: 'off', auto_on: false, auto_off: false, timezone: 'UTC' })),
      listJobs: jest.fn(async () => ({ jobs: [], rev: 1 })),
      getSwitch: jest.fn().mockResolvedValueOnce({ id: 0, output: false }).mockResolvedValueOnce({
        id: 0, output: true, timer_duration: 51, timer_started_at: NOW / 1000 + 4
      }),
      setOutput: jest.fn(async (_on, beforeSend, options) => {
        delayedNow += 4000;
        if (await beforeSend() !== true) throw Object.assign(new Error('aborted'), { code: 'aborted' });
        expect(options.toggleAfterSec(5000)).toBe(51);
        return { was_on: false };
      })
    };
    expect(await reconcileOverrideShelly({ outlet: delayedOutlet, binding: pendingOn, persist: jest.fn(), nowMs: () => delayedNow }))
      .toMatchObject({ status: 'synced', overrideApplied: { hardwareToggleAfterSec: 51 } });

    // 7. Active override rejects nonnumeric or missing timer_duration even when timer_started_at exists
    const ownedOv = { overrideId: 'ov-exp', output: true, duration: 60, startedAt: 1000, expiresAtMs: NOW + 60000 };
    expect(matchesOwnedActiveTimer({ output: true, timer_started_at: 1000, timer_duration: 'bad', timer_type: 'toggle_after' }, ownedOv)).toBe(false);
    expect(matchesOwnedActiveTimer({ output: true, timer_started_at: 1000, timer_type: 'toggle_after' }, ownedOv)).toBe(false);

    // 8. Physical button press during final 10 seconds classifies as override_interrupted, NEVER device_timer_completed
    expect(await reconcileOverrideShelly({
      outlet: { ...faultOutlet, getSwitch: async () => ({ id: 0, output: false, source: 'button' }) },
      binding: activeMissingTimer, persist: jest.fn(), nowMs: () => NOW + 57000
    })).toEqual({ status: 'override_interrupted', source: 'button', output: false });
  });
});
