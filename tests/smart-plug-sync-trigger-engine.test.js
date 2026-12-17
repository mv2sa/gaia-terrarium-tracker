'use strict';

const {
  evaluateTriggerRules,
  reconcileTriggerShelly,
  extractLogicalReadings,
  normalizeTriggerState
} = require('../lib/smart-plug-sync/trigger-engine');
const { createShellyClient } = require('../lib/smart-plug-sync/shelly-client');

const NOW = Date.parse('2026-07-01T12:00:00Z');
const RULE_MIST = {
  id: 'tr_11111111-1111-4111-8111-111111111111',
  sensor_label: 'Canopy Upper',
  metric: 'humidity_pct',
  direction: 'below',
  threshold: 65,
  release_deadband: 5,
  max_duration_sec: 120,
  cooldown_sec: 900,
  max_runs_per_24h: 3,
  max_stale_sec: 600
};

describe('Phase 2 Babylon safe sensor-trigger engine', () => {
  test('logical labels never fall back to display aliases, case variants or duplicate readings', () => {
    const readings = extractLogicalReadings({
      timestamp: new Date(NOW).toISOString(),
      probe_series: [{ recorded_label: 'Canopy Upper', series_id: 'a' },
        { recorded_label: 'canopy upper', display_name: 'Canopy Upper', series_id: 'b' }],
      readings: { a: { fault: true }, b: { humidity_pct: 30 } }
    });
    for (const rows of [readings, [...readings].reverse(), [...readings, { ...readings[1], label: RULE_MIST.sensor_label }]]) {
      expect(evaluateTriggerRules({ triggers: [RULE_MIST], readings: rows, nowMs: NOW }).action).toBe('off');
    }
  });

  test.each(['absent', 'partial', 'wrong-duration', 'wrong-type', 'lost', 'lost-off-failed', 'active-fault',
    'stale', 'expired', 'fault', 'after-fault'])(
    'fails closed on %s countdown or dispatch evidence', async scenario => {
      let now = NOW;
      let sw = { output: false, errors: scenario === 'fault' ? ['overtemp'] : [] };
      let journal, storedTrigger;
      const writes = [];
      const reads = [];
      const outlet = {
        deviceId: 'fixture', getSwitch: async () => {
          reads.push(sw.output);
          if (writes.at(-1) === false) now += 30000;
          return sw;
        }, listJobs: async () => ({ jobs: [] }),
        getConfig: async () => ({ initial_state: 'off', auto_on: false, auto_off: false }),
        setOutput: async (on, before, opts) => {
          if (!on) {
            writes.push(false);
            if (scenario !== 'lost-off-failed') sw = { output: false, apower: 0 };
            return;
          }
          if (scenario === 'stale') now += 7500;
          if (scenario === 'expired') now += 121000;
          const duration = opts.toggleAfterSec(5000);
          writes.push(duration);
          sw = { output: on, timer_started_at: now / 1000, timer_duration: duration };
          if (scenario === 'absent') sw = { output: on };
          if (scenario === 'partial') delete sw.timer_started_at;
          if (scenario === 'wrong-duration') sw.timer_duration++;
          if (scenario === 'wrong-type') sw.timer_type = 'auto_on';
          if (scenario === 'after-fault') sw.errors = ['overcurrent'];
        }
      };
      const args = {
        outlet, nowMs: () => now, persist: async (next, trigger) => { journal = next; storedTrigger = trigger; },
        desired: { kind: 'trigger', generation: 'one', triggers: [{ ...RULE_MIST, max_stale_sec: 60 }] },
        readTelemetry: async () => [{ label: RULE_MIST.sensor_label, humidity_pct: 30, capturedAtMs: NOW - (scenario === 'stale' ? 59000 : 0) }]
      };
      const result = await reconcileTriggerShelly(args);
      if (['stale', 'expired', 'fault'].includes(scenario)) {
        expect(writes).toEqual([]);
        expect(result.status).not.toBe('synced');
        expect(journal?.inFlight).toBeFalsy();
      } else if (['lost', 'lost-off-failed', 'active-fault'].includes(scenario)) {
        expect(result.status).toBe('synced');
        sw = scenario === 'active-fault' ? { ...sw, errors: ['overtemp'] } : { output: true };
        expect(await reconcileTriggerShelly({ ...args, journal, triggerState: result.triggerState }))
          .toMatchObject({ status: 'attention', reason: { lost: 'timer', 'lost-off-failed': 'unknown-mutation', 'active-fault': 'plug-fault' }[scenario] });
        expect(writes).toEqual([115, false]);
        expect(reads).toEqual([false, true, true, scenario === 'lost-off-failed']);
        expect(journal.inFlight).toEqual(scenario === 'lost-off-failed' ? { action: 'output', on: false } : null);
        expect(storedTrigger?.lastEndedMs).toBe(scenario === 'lost-off-failed' ? undefined : NOW + 30000);
      } else {
        expect(result).toMatchObject({ status: 'attention', reason: 'unknown-mutation' });
        expect(journal.inFlight.action).toBe('trigger_on');
        const foreign = scenario.startsWith('wrong-');
        expect(writes).toEqual(foreign ? [115] : [115, false]);
        expect(reads).toEqual(foreign ? [false, true] : [false, true, false]);
      }
    });

  test('keyed by logical (terrarium, label) probe, fires with toggle_after, latches hysteresis, enforces cooldown and 24h cap', () => {
    const freshReading = (humidity, tsMs = NOW - 30_000) => [
      { label: 'Canopy Upper', humidity_pct: humidity, temperature_c: 24, capturedAtMs: tsMs }
    ];

    // Below threshold -> triggers ON with hardware toggle_after=120
    const first = evaluateTriggerRules({ triggers: [RULE_MIST], readings: freshReading(60), nowMs: NOW, state: null });
    expect(first.action).toBe('trigger_on');
    expect(first.toggleAfterSec).toBe(120);
    expect(first.state.activeRuleId).toBe(RULE_MIST.id);
    expect(first.state.latchedRuleIds).toEqual([RULE_MIST.id]);
    expect(first.state.runs24h).toEqual([NOW]);

    // Still below release deadband (65 + 5 = 70) while active -> keep_on
    const keep = evaluateTriggerRules({ triggers: [RULE_MIST], readings: freshReading(68, NOW + 30_000), nowMs: NOW + 40_000, state: first.state });
    expect(keep.action).toBe('keep_on');

    // Crosses release deadband (>= 70) -> turns OFF and clears latch on next eval
    const release = evaluateTriggerRules({ triggers: [RULE_MIST], readings: freshReading(71, NOW + 50_000), nowMs: NOW + 60_000, state: keep.state });
    expect(release.action).toBe('off');
    expect(release.state.activeRuleId).toBeNull();
    expect(release.state.latchedRuleIds).toEqual([]);
    expect(release.state.lastEndedMs).toBe(NOW + 60_000);

    // Drops below threshold again during cooldown -> inhibited ('cooldown')
    const duringCooldown = evaluateTriggerRules({ triggers: [RULE_MIST], readings: freshReading(55, NOW + 100_000), nowMs: NOW + 120_000, state: release.state });
    expect(duringCooldown.action).toBe('off');
    expect(duringCooldown.reason).toBe('cooldown');

    // Max duration expires while sensor STILL below release deadband -> latch prevents chatter even after cooldown!
    const afterMaxDur = evaluateTriggerRules({ triggers: [RULE_MIST], readings: freshReading(62, NOW + 2_000_000), nowMs: NOW + 2_000_000, state: first.state });
    expect(afterMaxDur.action).toBe('off');
    expect(afterMaxDur.reason).toBe('hysteresis-latched');

    // Rolling 24h cap reached -> inhibited ('daily-cap')
    const cappedState = {
      ...normalizeTriggerState(null, NOW),
      lastEndedMs: NOW - 3600_000,
      runs24h: [NOW - 7200_000, NOW - 5400_000, NOW - 3600_000]
    };
    const capped = evaluateTriggerRules({ triggers: [RULE_MIST], readings: freshReading(55), nowMs: NOW, state: cappedState });
    expect(capped.action).toBe('off');
    expect(capped.reason).toBe('daily-cap');
  });

  test('fails closed on missing, stale, future-dated, faulted, or heater-active telemetry without replay', () => {
    for (const [readings, expectedReason] of [
      [[], 'telemetry-missing'],
      [[{ label: 'Canopy Upper', humidity_pct: 50, capturedAtMs: NOW - 700_000 }], 'telemetry-stale'],
      [[{ label: 'Canopy Upper', humidity_pct: 50, capturedAtMs: NOW + 120_000 }], 'telemetry-stale'],
      [[{ label: 'Canopy Upper', humidity_pct: 50, capturedAtMs: NOW - 10_000, fault: true }], 'telemetry-fault'],
      [[{ label: 'Canopy Upper', humidity_pct: 50, capturedAtMs: NOW - 10_000, heater_active: true }], 'telemetry-fault'],
      [[{ label: 'Canopy Upper', humidity_pct: 150, capturedAtMs: NOW - 10_000 }], 'telemetry-fault']
    ]) {
      const res = evaluateTriggerRules({ triggers: [RULE_MIST], readings, nowMs: NOW, state: null });
      expect(res.action).toBe('off');
      expect(res.reason).toBe(expectedReason);
    }

    // Active run immediately fails closed OFF if telemetry becomes stale
    const active = evaluateTriggerRules({
      triggers: [RULE_MIST],
      readings: [{ label: 'Canopy Upper', humidity_pct: 55, capturedAtMs: NOW - 10_000 }],
      nowMs: NOW,
      state: null
    });
    expect(active.action).toBe('trigger_on');
    const lost = evaluateTriggerRules({
      triggers: [RULE_MIST],
      readings: [{ label: 'Canopy Upper', humidity_pct: 55, capturedAtMs: NOW - 800_000 }],
      nowMs: NOW + 30_000,
      state: active.state
    });
    expect(lost.action).toBe('off');
    expect(lost.reason).toBe('telemetry-stale');
  });

  test('enforces timer_and_trigger precedence (window_gated vs timer_plus_override) and boundary clamping', () => {
    const intervals = [{ start: '08:00', end: '20:00' }];
    const readings = [{ label: 'Canopy Upper', humidity_pct: 55, capturedAtMs: NOW - 10_000 }];

    // window_gated outside window (06:00 UTC) -> inhibited
    const outsideGated = evaluateTriggerRules({
      triggers: [RULE_MIST], readings: [{ label: 'Canopy Upper', humidity_pct: 55, capturedAtMs: Date.parse('2026-07-01T06:00:00Z') - 10_000 }],
      nowMs: Date.parse('2026-07-01T06:00:00Z'), state: null, intervals, timezone: 'UTC', precedence: 'window_gated'
    });
    expect(outsideGated.action).toBe('off');
    expect(outsideGated.reason).toBe('outside-window');

    // timer_plus_override inside window (12:00 UTC) -> schedule_owns
    const insideOverride = evaluateTriggerRules({
      triggers: [RULE_MIST], readings, nowMs: NOW, state: null, intervals, timezone: 'UTC', precedence: 'timer_plus_override'
    });
    expect(insideOverride.action).toBe('schedule_owns');

    // timer_plus_override near edge (07:58:00 -> 120s to 08:00, minus 95s margin = 25s clamped toggle_after)
    const nearEdgeNow = Date.parse('2026-07-01T07:58:00Z');
    const nearEdge = evaluateTriggerRules({
      triggers: [RULE_MIST],
      readings: [{ label: 'Canopy Upper', humidity_pct: 55, capturedAtMs: nearEdgeNow - 5_000 }],
      nowMs: nearEdgeNow, state: null, intervals, timezone: 'UTC', precedence: 'timer_plus_override'
    });
    expect(nearEdge.action).toBe('trigger_on');
    expect(nearEdge.toggleAfterSec).toBe(25);
  });

  test('reconcileTriggerShelly dispatches Switch.Set with toggle_after and settles cleanly', async () => {
    let journal = null;
    let output = false;
    const setOutputCalls = [];
    let timer = null;
    const outlet = {
      deviceId: 'dev-trigger',
      listJobs: jest.fn(async () => ({ jobs: [], rev: 1 })),
      getConfig: jest.fn(async () => ({ initial_state: 'off', auto_on: false, auto_off: false, timezone: 'UTC' })),
      getSwitch: jest.fn(async () => ({ id: 0, output, apower: output ? 8 : 0, ...(output && timer) })),
      setOutput: jest.fn(async (on, _beforeSend, opts) => {
        const duration = opts?.toggleAfterSec(5000);
        timer = duration ? { timer_started_at: NOW / 1000, timer_duration: duration } : null;
        setOutputCalls.push({ on, duration });
        const was_on = output;
        output = on;
        return { was_on };
      })
    };
    const persist = jest.fn(async next => { journal = structuredClone(next); });
    const desired = { kind: 'trigger', triggers: [RULE_MIST], timezone: 'UTC', generation: 'g1' };

    const fired = await reconcileTriggerShelly({
      outlet, desired, journal, persist, nowMs: () => NOW, terrariumId: 't1',
      readTelemetry: async () => [{ label: 'Canopy Upper', humidity_pct: 50, capturedAtMs: NOW - 10_000 }]
    });
    expect(fired.status).toBe('synced');
    expect(fired.output).toBe(true);
    expect(setOutputCalls[0]).toEqual({ on: true, duration: 115 });

    // Hardware countdown finishes -> settles state cleanly
    output = false;
    const settled = await reconcileTriggerShelly({
      outlet, desired, journal, persist, nowMs: () => NOW + 10_000, terrariumId: 't1',
      triggerState: fired.triggerState,
      readTelemetry: async () => [{ label: 'Canopy Upper', humidity_pct: 60, capturedAtMs: NOW + 5_000 }]
    });
    expect(settled.status).toBe('synced');
    expect(settled.output).toBe(false);
    expect(settled.triggerState.activeRuleId).toBeNull();

    // Turns relay OFF when switch is ON and trigger decision is off
    timer = null;
    output = true;
    const turnedOff = await reconcileTriggerShelly({
      outlet, desired, journal, persist, nowMs: () => NOW + 20_000, terrariumId: 't1',
      triggerState: settled.triggerState,
      readTelemetry: async () => [{ label: 'Canopy Upper', humidity_pct: 80, capturedAtMs: NOW + 15_000 }]
    });
    expect(turnedOff.status).toBe('synced');
    expect(turnedOff.output).toBe(false);

    // Stop, quarantine, missing deps, ownership mismatch, foreign job, unsafe config, intent abort, and mutation error
    expect(await reconcileTriggerShelly({ desired: null, journal: null })).toEqual({ status: 'stopped' });
    expect(await reconcileTriggerShelly({ desired, journal: { inFlight: { action: 'trigger_on' } } })).toEqual({ status: 'attention', reason: 'unknown-mutation' });
    expect(await reconcileTriggerShelly({ desired })).toEqual({ status: 'pending', reason: 'unavailable' });
    expect(await reconcileTriggerShelly({ outlet, desired: null, journal, persist, nowMs: () => NOW })).toEqual({ status: 'stopped', output: false });
    expect((await reconcileTriggerShelly({ outlet, desired, journal: { deviceId: 'other', jobs: [] }, persist, nowMs: () => NOW })).reason).toBe('ownership');

    outlet.listJobs.mockResolvedValueOnce({ jobs: [{ id: 9, enable: true, timespec: '*', calls: [] }], rev: 1 });
    expect((await reconcileTriggerShelly({ outlet, desired, journal: null, persist, nowMs: () => NOW })).reason).toBe('foreign-job');

    outlet.getConfig.mockResolvedValueOnce({ initial_state: 'on', auto_on: false, auto_off: false, timezone: 'UTC' });
    expect((await reconcileTriggerShelly({ outlet, desired, journal: null, persist, nowMs: () => NOW })).reason).toBe('configuration');

    expect((await reconcileTriggerShelly({ outlet, desired, journal: null, persist, checkIntent: async () => false, nowMs: () => NOW })).reason).toBe('intent-changed');

    // Mutation error quarantines inFlight
    outlet.setOutput.mockRejectedValueOnce(new Error('lost reply'));
    const failedWrite = await reconcileTriggerShelly({
      outlet, desired, journal: null, persist, nowMs: () => NOW, terrariumId: 't1',
      readTelemetry: async () => [{ label: 'Canopy Upper', humidity_pct: 40, capturedAtMs: NOW - 5_000 }]
    });
    expect(failedWrite).toMatchObject({ status: 'attention', reason: 'unknown-mutation' });

    // Non-mutating read error returns pending
    outlet.listJobs.mockRejectedValueOnce(new Error('offline'));
    const offline = await reconcileTriggerShelly({ outlet, desired, journal: null, persist, nowMs: () => NOW });
    expect(offline).toMatchObject({ status: 'pending', reason: 'unavailable' });
  });

  test('reconcileTriggerShelly handles timer_plus_override schedule ownership, outside-window sync, and stripping prior jobs', async () => {
    let journal = null;
    let jobs = [];
    let nextId = 1;
    let output = false;
    const outlet = {
      deviceId: 'dev-hybrid',
      listJobs: jest.fn(async () => ({ jobs: structuredClone(jobs), rev: 1 })),
      getConfig: jest.fn(async () => ({ initial_state: 'off', auto_on: false, auto_off: false, timezone: 'UTC' })),
      getClock: jest.fn(async () => ({ time: '12:00', unixtime: NOW / 1000 })),
      getSwitch: jest.fn(async () => ({ id: 0, output, apower: output ? 8 : 0 })),
      createJob: jest.fn(async spec => { const id = nextId++; jobs.push({ ...structuredClone(spec), id }); return { id, rev: 1 }; }),
      updateJob: jest.fn(async (id, enable) => { jobs.find(j => j.id === id).enable = enable; return { rev: 1 }; }),
      deleteJob: jest.fn(async id => { jobs = jobs.filter(j => j.id !== id); return { rev: 1 }; }),
      setOutput: jest.fn(async on => { const was_on = output; output = on; return { was_on }; })
    };
    const persist = jest.fn(async next => { journal = structuredClone(next); });
    const hybrid = {
      kind: 'timer_and_trigger', intervals: [{ start: '08:00', end: '20:00' }],
      triggers: [RULE_MIST], precedence: 'timer_plus_override', timezone: 'UTC', generation: 'g1'
    };

    // Inside scheduled window -> reconciles schedule jobs & owns ON
    const inside = await reconcileTriggerShelly({
      outlet, desired: hybrid, journal, persist, nowMs: () => NOW, terrariumId: 't1',
      readTelemetry: async () => [{ label: 'Canopy Upper', humidity_pct: 75, capturedAtMs: NOW - 5_000 }]
    });
    expect(inside).toMatchObject({ status: 'synced', output: true });
    expect(jobs).toHaveLength(2);

    // The device has reached its ON window while the server is still outside.
    const edge = Date.parse('2026-07-01T08:00:00Z');
    let now = edge - 30000;
    const correct = () => reconcileTriggerShelly({
      outlet, desired: hybrid, journal, persist, nowMs: () => now,
      readTelemetry: async () => [{ label: 'Canopy Upper', humidity_pct: 80, capturedAtMs: now }]
    });
    outlet.getClock.mockResolvedValue({ time: '08:00', unixtime: edge / 1000 });
    expect(await correct()).toMatchObject({ status: 'pending', reason: 'clock-or-edge' });
    expect(outlet.setOutput).toHaveBeenCalledTimes(1);

    // The ordinary correction starts safely, then loses its dispatch margin.
    now = edge - 101000;
    outlet.getClock.mockResolvedValue({ time: '07:58', unixtime: now / 1000 });
    outlet.setOutput.mockImplementationOnce(async (_on, beforeSend) => {
      now += 3000;
      if (!await beforeSend()) throw Object.assign(new Error(), { code: 'aborted' });
      output = false;
    });
    expect(await correct()).toMatchObject({ status: 'pending', reason: 'clock-or-edge' });
    expect(journal.inFlight).toBeNull();
    expect(output).toBe(true);

    // Outside scheduled window (06:00 UTC) when humidity is fine -> re-syncs schedule (OFF)
    const earlyNow = Date.parse('2026-07-01T06:00:00Z');
    outlet.getClock.mockResolvedValue({ time: '06:00', unixtime: earlyNow / 1000 });
    const outsideOk = await reconcileTriggerShelly({
      outlet, desired: hybrid, journal, persist, nowMs: () => earlyNow, terrariumId: 't1',
      readTelemetry: async () => ({ 'Canopy Upper': { humidity_pct: 80, captured_at: new Date(earlyNow - 5_000).toISOString() } })
    });
    expect(outsideOk).toMatchObject({ status: 'synced', output: false });

    // Switching to pure trigger mode strips prior schedule jobs safely
    const pureTrigger = { kind: 'trigger', triggers: [RULE_MIST], timezone: 'UTC', generation: 'g2' };
    const stripped = await reconcileTriggerShelly({
      outlet, desired: pureTrigger, journal, persist, nowMs: () => earlyNow, terrariumId: 't1',
      readTelemetry: async () => { throw new Error('telemetry offline'); }
    });
    expect(stripped).toMatchObject({ status: 'synced', output: false });
    expect(jobs).toEqual([]);
  });

  test('direction=above temperature trigger, active run ending on window close, and invalid window fail-closed', () => {
    const tempRule = {
      id: 'tr_22222222-2222-4222-8222-222222222222',
      sensor_label: 'Hot Spot',
      metric: 'temperature_c',
      direction: 'above',
      threshold: 30,
      release_deadband: 2,
      max_duration_sec: 300,
      cooldown_sec: 300,
      max_runs_per_24h: 10,
      max_stale_sec: 600
    };
    const tripped = evaluateTriggerRules({
      triggers: [tempRule],
      readings: { 'Hot Spot': { temp_c: 31, timestamp: new Date(NOW - 5_000).toISOString() } },
      nowMs: NOW, state: null
    });
    expect(tripped.action).toBe('trigger_on');

    // Released once <= 28°C
    const released = evaluateTriggerRules({
      triggers: [tempRule],
      readings: { 'Hot Spot': { temp_c: 27.5, timestamp: new Date(NOW + 5_000).toISOString() } },
      nowMs: NOW + 10_000, state: tripped.state
    });
    expect(released.action).toBe('off');
    expect(released.state.latchedRuleIds).toEqual([]);

    // Active run aborted when window_gated closes or timezone is invalid
    const badWin = evaluateTriggerRules({
      triggers: [tempRule], readings: [], nowMs: NOW, state: tripped.state,
      intervals: [{ start: '08:00', end: '20:00' }], timezone: 'Invalid/Zone', precedence: 'window_gated'
    });
    expect(badWin).toMatchObject({ action: 'off', reason: 'clock-or-edge' });
    expect(badWin.state.activeRuleId).toBeNull();

    const closedWin = evaluateTriggerRules({
      triggers: [tempRule], readings: [], nowMs: Date.parse('2026-07-01T22:00:00Z'), state: tripped.state,
      intervals: [{ start: '08:00', end: '20:00' }], timezone: 'UTC', precedence: 'window_gated'
    });
    expect(closedWin).toMatchObject({ action: 'off', reason: 'outside-window' });
    expect(closedWin.state.activeRuleId).toBeNull();

    // Very close to edge (< 95s) -> clock-or-edge inhibition
    const tooClose = Date.parse('2026-07-01T07:59:30Z');
    const edgeBlocked = evaluateTriggerRules({
      triggers: [tempRule],
      readings: [{ label: 'Hot Spot', temperature_c: 32, capturedAtMs: tooClose - 5_000 }],
      nowMs: tooClose, state: null,
      intervals: [{ start: '08:00', end: '20:00' }], timezone: 'UTC', precedence: 'timer_plus_override'
    });
    expect(edgeBlocked).toMatchObject({ action: 'off', reason: 'clock-or-edge' });
  });

  test('extractLogicalReadings handles v2 probe_series and legacy probes maps', () => {
    const v2 = extractLogicalReadings({
      timestamp: '2026-07-01T11:59:30Z',
      probe_series: [{ series_id: 's1', recorded_label: 'canopy', display_name: 'Canopy Upper' }],
      readings: { s1: { temp_c: 25.4, humidity_pct: 72 } }
    });
    expect(v2).toHaveLength(1);
    expect(v2[0]).toMatchObject({ label: 'canopy', temperature_c: 25.4, humidity_pct: 72 });

    const legacy = extractLogicalReadings({
      timestamp: '2026-07-01T11:59:30Z',
      probes: { 'Floor': { temp_c: 21.0, humidity_pct: 85, fault: false } }
    });
    expect(legacy).toEqual([expect.objectContaining({ label: 'Floor', temperature_c: 21.0, humidity_pct: 85 })]);
    expect(extractLogicalReadings(null)).toEqual([]);
  });

  test('shelly-client setOutput validates and forwards toggle_after parameter', async () => {
    const sent = [];
    let reqCount = 0;
    const client = createShellyClient({
      allowAnyPrivateHost: true,
      request: async ({ body, headers }) => {
        const frame = JSON.parse(body);
        sent.push(frame);
        reqCount += 1;
        if (frame.method === 'Shelly.GetDeviceInfo') {
          return { status: 200, headers: {}, body: JSON.stringify({ id: frame.id, src: 'shelly-1', result: { id: 'shelly-1', gen: 4, model: 'S4PL-00116US', auth_en: true, auth_domain: 'shelly-1' } }) };
        }
        if (!headers.authorization) {
          return { status: 401, headers: { 'www-authenticate': 'Digest qop="auth", realm="shelly-1", nonce="abc123", algorithm=SHA-256' }, body: '' };
        }
        if (frame.method === 'Switch.GetStatus') {
          return { status: 200, headers: {}, body: JSON.stringify({ id: frame.id, src: 'shelly-1', result: { id: 0, output: false } }) };
        }
        return { status: 200, headers: {}, body: JSON.stringify({ id: frame.id, src: 'shelly-1', result: { was_on: false } }) };
      }
    });
    const outlet = await client.connect({ address: '192.168.1.50', password: 'secret' });
    await outlet.setOutput(true, undefined, { toggleAfterSec: 90 });
    expect(sent.at(-1)).toMatchObject({ method: 'Switch.Set', params: { id: 0, on: true, toggle_after: 90 } });
    await outlet.setOutput(false, undefined, { toggleAfterSec: 90 });
    expect(sent.at(-1)).toMatchObject({ method: 'Switch.Set', params: { id: 0, on: false, toggle_after: 90 } });
    await outlet.setOutput(true, undefined, { toggleAfterSec: 3600 });
    expect(sent.at(-1)).toMatchObject({ method: 'Switch.Set', params: { id: 0, on: true, toggle_after: 3600 } });
    expect(() => outlet.setOutput(true, undefined, { toggleAfterSec: 0 })).toThrow('arguments');
    expect(() => outlet.setOutput(true, undefined, { toggleAfterSec: 3601 })).toThrow('arguments');
    expect(reqCount).toBeGreaterThan(0);
  });

  test('enforces owned countdown stop, unrelated delayed-ON timer rejection, atomic quarantine persistence, and zero phantom activation counts', async () => {
    let journal = null;
    let persistedTrigger = null;
    const persistHistory = [];
    let sw = { id: 0, output: false };
    const outlet = {
      deviceId: 'dev-safe',
      listJobs: jest.fn(async () => ({ jobs: [], rev: 1 })),
      getConfig: jest.fn(async () => ({ initial_state: 'off', auto_on: false, auto_off: false, timezone: 'UTC' })),
      getSwitch: jest.fn(async () => ({ apower: sw.output ? 8 : 0, ...sw })),
      setOutput: jest.fn(async (on, _before, opts) => {
        sw = on
          ? { id: 0, output: true, timer_started_at: Math.floor(NOW / 1000), timer_duration: opts?.toggleAfterSec(0) }
          : { id: 0, output: false };
        return { was_on: !on };
      }),
      updateJob: jest.fn(),
      deleteJob: jest.fn()
    };
    const persist = jest.fn(async (nextJournal, nextTrigger) => {
      journal = structuredClone(nextJournal);
      if (nextTrigger !== undefined) persistedTrigger = structuredClone(nextTrigger);
      persistHistory.push({ inFlight: nextJournal?.inFlight || null, activeTrigger: nextJournal?.activeTrigger || null, trigger: nextTrigger });
    });
    const desired = { kind: 'trigger', triggers: [RULE_MIST], timezone: 'UTC', generation: 'g-safe' };
    const tripped = async () => [{ label: 'Canopy Upper', humidity_pct: 40, capturedAtMs: NOW - 5_000 }];

    // Finding #11: non-mutating preflight failures NEVER count activations or latch rules
    outlet.listJobs.mockRejectedValueOnce(new Error('offline'));
    const offlineRes = await reconcileTriggerShelly({ outlet, desired, journal, persist, nowMs: () => NOW, terrariumId: 't1', readTelemetry: tripped });
    expect(offlineRes).toMatchObject({ status: 'pending', reason: 'unavailable' });
    expect(offlineRes.triggerState.runs24h).toEqual([]);
    expect(offlineRes.triggerState.latchedRuleIds).toEqual([]);

    outlet.getConfig.mockResolvedValueOnce({ initial_state: 'on', auto_on: false, auto_off: false, timezone: 'UTC' });
    const badCfg = await reconcileTriggerShelly({ outlet, desired, journal, persist, nowMs: () => NOW, terrariumId: 't1', readTelemetry: tripped });
    expect(badCfg).toMatchObject({ status: 'attention', reason: 'configuration' });
    expect(badCfg.triggerState.runs24h).toEqual([]);

    const abortedErr = Object.assign(new Error('aborted'), { code: 'aborted' });
    outlet.setOutput.mockRejectedValueOnce(abortedErr);
    const abortedRes = await reconcileTriggerShelly({ outlet, desired, journal, persist, nowMs: () => NOW, terrariumId: 't1', readTelemetry: tripped });
    expect(abortedRes).toMatchObject({ status: 'pending', reason: 'intent-changed' });
    expect(abortedRes.triggerState.runs24h).toEqual([]);
    expect(journal.inFlight).toBeNull();
    expect(persistedTrigger.runs24h).toEqual([]);

    // Finding #4: missing telemetry with an unrelated delayed-ON countdown on an OFF relay fails closed to attention:timer
    sw = { id: 0, output: false, timer_started_at: Math.floor(NOW / 1000), timer_duration: 300 };
    const delayedOn = await reconcileTriggerShelly({ outlet, desired, journal, persist, nowMs: () => NOW, terrariumId: 't1', readTelemetry: async () => [] });
    expect(delayedOn).toMatchObject({ status: 'attention', reason: 'timer' });
    sw = { id: 0, output: false };

    // Finding #5: trigger_on atomically persists inFlight+conservative accounting before write, then clears inFlight+commits activeTrigger+triggerState in ONE persist
    persistHistory.length = 0;
    const fired = await reconcileTriggerShelly({ outlet, desired, journal, persist, nowMs: () => NOW, terrariumId: 't1', readTelemetry: tripped });
    expect(fired).toMatchObject({ status: 'synced', output: true });
    expect(persistHistory).toHaveLength(2);
    expect(persistHistory[0].inFlight).toMatchObject({ action: 'trigger_on', toggleAfterSec: 120 });
    expect(persistHistory[0].trigger.runs24h).toEqual([NOW]);
    expect(persistHistory[1].inFlight).toBeNull();
    expect(persistHistory[1].activeTrigger).toMatchObject({ ruleId: RULE_MIST.id, duration: 120, startedAt: Math.floor(NOW / 1000) });
    expect(persistHistory[1].trigger).toMatchObject({ activeRuleId: RULE_MIST.id, activeTimerDuration: 120, runs24h: [NOW] });

    // Finding #4 during keep_on: unrelated foreign timer replacing Gaia's countdown is rejected
    const savedSw = { ...sw };
    sw = { id: 0, output: true, timer_started_at: Math.floor(NOW / 1000) + 99, timer_duration: 600 };
    const tamperedTimer = await reconcileTriggerShelly({
      outlet, desired, journal, persist, nowMs: () => NOW + 10_000, terrariumId: 't1',
      readTelemetry: tripped, triggerState: persistedTrigger
    });
    expect(tamperedTimer).toMatchObject({ status: 'attention', reason: 'timer' });
    sw = savedSw;

    // Finding #3: Stop sync with an UNRELATED timer refuses to turn OFF or release binding
    sw = { id: 0, output: true, timer_started_at: Math.floor(NOW / 1000) + 99, timer_duration: 600 };
    const badStop = await reconcileTriggerShelly({ outlet, desired: null, journal, persist, nowMs: () => NOW + 15_000, triggerState: persistedTrigger });
    expect(badStop.status).not.toBe('stopped');
    expect(sw.output).toBe(true);

    // Finding #3: Stop sync with Gaia's OWNED trigger countdown safely turns OFF, verifies countdown cleared, and releases binding
    sw = savedSw;
    const cleanStop = await reconcileTriggerShelly({ outlet, desired: null, journal, persist, nowMs: () => NOW + 20_000, triggerState: persistedTrigger });
    expect(cleanStop).toMatchObject({ status: 'stopped', output: false });
    expect(sw).toEqual({ id: 0, output: false });
    expect(journal.activeTrigger).toBeNull();
  });

  test('hybrid timer_plus_override installs full schedule before first trigger activation, verifies all jobs, and rejects timezone drift', async () => {
    let journal = null;
    let triggerState = null;
    let jobs = [];
    let nextId = 1;
    let sw = { id: 0, output: false };
    let plugTimezone = 'UTC';
    const earlyNow = Date.parse('2026-07-01T06:00:00Z');
    const outlet = {
      deviceId: 'dev-hybrid-safe',
      listJobs: jest.fn(async () => ({ jobs: structuredClone(jobs), rev: 1 })),
      getConfig: jest.fn(async () => ({ initial_state: 'off', auto_on: false, auto_off: false, timezone: plugTimezone })),
      getClock: jest.fn(async () => ({ time: '06:00', unixtime: earlyNow / 1000 })),
      getSwitch: jest.fn(async () => ({ ...sw })),
      createJob: jest.fn(async spec => { const id = nextId++; jobs.push({ ...structuredClone(spec), id }); return { id, rev: 1 }; }),
      updateJob: jest.fn(async (id, enable) => { jobs.find(j => j.id === id).enable = enable; return { rev: 1 }; }),
      deleteJob: jest.fn(async id => { jobs = jobs.filter(j => j.id !== id); return { rev: 1 }; }),
      setOutput: jest.fn(async (on, _before, opts) => {
        sw = on
          ? { id: 0, output: true, timer_started_at: Math.floor(earlyNow / 1000), timer_duration: opts?.toggleAfterSec(0) }
          : { id: 0, output: false };
        return { was_on: !on };
      })
    };
    const persist = jest.fn(async (nextJournal, nextTrigger) => {
      journal = structuredClone(nextJournal);
      if (nextTrigger !== undefined) triggerState = structuredClone(nextTrigger);
    });
    const hybrid = {
      kind: 'timer_and_trigger', intervals: [{ start: '08:00', end: '20:00' }],
      triggers: [RULE_MIST], precedence: 'timer_plus_override', timezone: 'UTC', generation: 'gh1'
    };
    const dryTelemetry = async () => [{ label: 'Canopy Upper', humidity_pct: 40, capturedAtMs: earlyNow - 5_000 }];

    // Finding #6: first reconciliation outside window with tripped sensor installs BOTH schedule jobs BEFORE firing trigger
    const first = await reconcileTriggerShelly({ outlet, desired: hybrid, journal, persist, nowMs: () => earlyNow, terrariumId: 't1', readTelemetry: dryTelemetry });
    expect(first).toMatchObject({ status: 'synced', output: true });
    expect(jobs).toHaveLength(2);
    expect(jobs.every(j => j.enable === true)).toBe(true);
    expect(journal.desired).toMatchObject({ kind: 'schedule', timezone: 'UTC', generation: 'gh1' });
    expect(triggerState.runs24h).toEqual([earlyNow]);

    // Finding #10: timezone mismatch on plug rejects actuation/sync when daily jobs are enabled
    plugTimezone = 'America/New_York';
    const tzMismatch = await reconcileTriggerShelly({
      outlet, desired: hybrid, journal, persist, nowMs: () => earlyNow + 5_000, terrariumId: 't1',
      readTelemetry: dryTelemetry, triggerState
    });
    expect(tzMismatch).toMatchObject({ status: 'attention', reason: 'configuration' });
    plugTimezone = 'UTC';

    // Finding #7: editing an owned job's timespec (same ID) or deleting the OFF job fails closed to attention:ownership
    const savedJobs = structuredClone(jobs);
    jobs[0].timespec = '0 0 23 * * *';
    const editedJob = await reconcileTriggerShelly({
      outlet, desired: hybrid, journal, persist, nowMs: () => earlyNow + 10_000, terrariumId: 't1',
      readTelemetry: dryTelemetry, triggerState
    });
    expect(editedJob).toMatchObject({ status: 'attention', reason: 'ownership' });

    jobs = savedJobs.filter(j => j.calls[0].params.on === true); // OFF job deleted
    const missingOffJob = await reconcileTriggerShelly({
      outlet, desired: hybrid, journal, persist, nowMs: () => earlyNow + 15_000, terrariumId: 't1',
      readTelemetry: dryTelemetry, triggerState
    });
    expect(missingOffJob).toMatchObject({ status: 'attention', reason: 'ownership' });
    jobs = savedJobs;

    const activeJournal = structuredClone(journal);
    const activeState = structuredClone(triggerState);
    outlet.getClock.mockClear().mockRejectedValue(new Error('clock unavailable'));
    for (const cause of ['expiry', 'stale']) {
      sw = { id: 0, output: true }; // Hardware lost the timer; the journal still owns the run.
      const now = cause === 'expiry' ? activeState.activeUntilMs + 1000 : earlyNow + 5000;
      const result = await reconcileTriggerShelly({
        outlet, desired: hybrid, journal: activeJournal, triggerState: activeState, persist, nowMs: () => now,
        readTelemetry: cause === 'expiry' ? dryTelemetry : async () => null
      });
      expect(result).toMatchObject({ status: 'synced', output: false });
      expect(sw.output).toBe(false);
      expect(journal.activeTrigger).toBeNull();
      expect(outlet.getClock).not.toHaveBeenCalled();
    }
  });
});
