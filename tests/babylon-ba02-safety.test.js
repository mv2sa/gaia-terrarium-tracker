'use strict';

const { PassThrough } = require('node:stream');
const { performSafeDisarm, QUALIFICATION_CHECKS } = require('../tools/babylon/ba02-bench-harness/runner');
const { runOfflineAutonomyCheck, runColdBootFailClosedCheck } = require('../tools/babylon/ba02-bench-harness/checks-core');
const { runManualOverrideLifecycleCheck } = require('../tools/babylon/ba02-bench-harness/checks-runtime');
const { resolvePassword, createInteractiveOperatorHooks } = require('../tools/babylon/ba02-bench-harness/cli');
const { createRedactor } = require('../tools/babylon/ba02-bench-harness/redaction');
const { redactAuditText, sanitizeAuditRecord, anonymizeForDiagnostics } = require('../lib/smart-plug-sync/audit-log');

const now = Date.parse('2026-12-16T12:00:00Z');
const synced = { time: '12:00', unixtime: now / 1000 };
const unset = { time: null, unixtime: null };

function bench() {
  const desired = { generation: 'one', timezone: 'UTC', intervals: [{ start: '08:00', end: '18:00' }] };
  const jobs = [true, false].map((on, id) => ({
    id, enable: true, timespec: `0 0 ${on ? 8 : 18} * * *`, on, tag: `gaia000000000000000${id}`
  }));
  const actual = jobs.map(({ id, enable, timespec, on, tag }) => ({
    id, enable, timespec, calls: [{ method: 'Switch.Set', params: { id: 0, on, tag } }]
  }));
  const journal = { deviceId: 'fixture', desired, jobs };
  const outlet = {
    deviceId: 'fixture', listJobs: async () => ({ jobs: structuredClone(actual) }),
    getSwitch: async () => ({ output: false, apower: 0 }),
    getClock: jest.fn(async () => synced),
    getConfig: async () => ({ initial_state: 'off', auto_on: false, auto_off: false, timezone: 'UTC' }),
    setOutput: jest.fn(), updateJob: jest.fn(), deleteJob: jest.fn(), createJob: jest.fn()
  };
  const ctx = {
    nowMs: () => now, timezone: 'UTC', options: { overrideDurationSec: 20, expiryDurationSec: 12 },
    client: { connect: async () => outlet },
    store: { read: () => ({ bindings: [{ id: 'link', desired, journal }] }) },
    state: { bindingId: 'link', deviceId: 'fixture', lastVerifiedOutlet: outlet, mutated: true,
      createdJobs: new Map(jobs.map(j => [j.id, j])), foreignJobsBaseline: [], schedules: { multiCycleEdit: desired } },
    transport: { markTrace: () => 0, getTraceSince: () => [] },
    operator: {
      coldBootCheckpoint: async () => ({ status: 'confirmed' }),
      restoreClockCheckpoint: async () => ({ status: 'confirmed' }),
      autonomyCheckpoint: async () => ({ status: 'confirmed', observedOnTime: '08:00', observedOffTime: '18:00' }),
      physicalShutoffCheckpoint: jest.fn()
    }
  };
  return { ctx, actual, outlet, journal };
}

test.each(['disable', 'tag', 'extra-call', 'quarantine', 'foreign'])('disarm cannot certify or remove OFF protection on %s failure', async scenario => {
  const { ctx, actual, outlet, journal } = bench();
  if (scenario === 'tag') actual[0].calls[0].params.tag = 'gaia1111111111111111';
  if (scenario === 'extra-call') actual[0].calls.push({ method: 'other' });
  if (scenario === 'quarantine') journal.inFlight = { action: 'output', on: true };
  if (scenario === 'foreign') ctx.state.foreignJobsBaseline = [{ id: 8, enable: false, signature: '[]' }];
  outlet.updateJob.mockRejectedValue(new Error('offline'));
  outlet.deleteJob.mockRejectedValue(new Error('offline'));
  expect(await performSafeDisarm(ctx)).toMatchObject({ status: 'failed', relayVerifiedOff: true });
  expect(outlet.setOutput).toHaveBeenCalledWith(false);
  for (const fn of [outlet.updateJob, outlet.deleteJob]) {
    expect(fn.mock.calls.some(([id]) => id === 1)).toBe(false);
    expect(fn).toHaveBeenCalledTimes(['tag', 'extra-call', 'foreign'].includes(scenario) ? 0 : 1);
  }
});

test.each([{ output: true, apower: 14 }, { output: false, apower: 0, timer_started_at: 12 }, { output: false }])(
  'an acknowledged OFF without safe readback (%j) preserves the backup OFF job', async sw => {
    const { ctx, actual, outlet } = bench();
    outlet.getSwitch = async () => sw;
    outlet.updateJob.mockImplementation(async (id, enable) => { actual.find(j => j.id === id).enable = enable; });
    outlet.deleteJob.mockImplementation(async id => { actual.splice(actual.findIndex(j => j.id === id), 1); });
    expect(await performSafeDisarm(ctx)).toMatchObject({ status: 'failed', relayVerifiedOff: false, remainingOwnedJobs: 1 });
    expect(actual).toMatchObject([{ id: 1, enable: true }]);
  });

test('an unexpectedly empty store is not evidence of a completed stop', async () => {
  const { ctx, actual, outlet } = bench();
  ctx.store.read = () => ({ bindings: [] });
  ctx.service = { stop: jest.fn(), runOnce: jest.fn() };
  outlet.updateJob.mockImplementation(async (id, enable) => { actual.find(j => j.id === id).enable = enable; });
  outlet.deleteJob.mockImplementation(async id => { actual.splice(actual.findIndex(j => j.id === id), 1); });
  expect(await performSafeDisarm(ctx)).toMatchObject({ status: 'failed', reason: 'journal-missing', relayVerifiedOff: true });
  expect(ctx.service.runOnce).not.toHaveBeenCalled();
  expect(actual).toMatchObject([{ id: 1, enable: true }]);
});

test('device-info transport failure cannot authorize a cached outlet', async () => {
  const { ctx, outlet } = bench();
  ctx.client.connect = async () => { throw Object.assign(new Error(), { code: 'transport' }); };
  expect((await performSafeDisarm(ctx)).status).toBe('failed');
  expect(outlet.setOutput).not.toHaveBeenCalled();
});

test.each(['resync', 'partial', 'restore', 'still-null'])('cold boot is write-vetoed and fails on %s', async scenario => {
  const { ctx, outlet } = bench();
  outlet.getClock.mockResolvedValueOnce(scenario === 'partial' ? { ...unset, time: '12:00' } : unset)
    .mockResolvedValueOnce(scenario === 'resync' ? synced : unset);
  if (scenario === 'restore') ctx.operator.restoreClockCheckpoint = async () => ({ status: 'failed' });
  if (scenario === 'still-null') outlet.getClock.mockResolvedValue(unset);
  expect((await runColdBootFailClosedCheck(ctx, QUALIFICATION_CHECKS[3])).status).toBe('fail');
  for (const method of ['setOutput', 'createJob', 'updateJob', 'deleteJob']) expect(outlet[method]).not.toHaveBeenCalled();
});

test('future edges or empty jobs do not establish autonomy', async () => {
  const { ctx, actual } = bench();
  const check = () => runOfflineAutonomyCheck(ctx, QUALIFICATION_CHECKS[2]);
  expect((await check()).observed).toContain('observed full cycle=false');
  actual.length = 0;
  expect((await check()).observed).toContain('Cannot verify installed schedule');
});

test('pending override stops Check 6 before further starts and button prompt', async () => {
  const { ctx } = bench();
  ctx.service = { startOverride: jest.fn(async () => ({ bindings: [{ override: { id: 'o' } }] })),
    runOnce: async () => ({ results: [{ status: 'pending' }] }) };
  expect((await runManualOverrideLifecycleCheck(ctx, QUALIFICATION_CHECKS[5])).status).toBe('fail');
  expect(ctx.service.startOverride).toHaveBeenCalledTimes(1);
  expect(ctx.operator.physicalShutoffCheckpoint).not.toHaveBeenCalled();
});

test('terminal errors interrupt rather than escape a checkpoint', async () => {
  const input = new PassThrough();
  const onInterrupt = jest.fn();
  const hooks = createInteractiveOperatorHooks({ input, output: new PassThrough(), onInterrupt });
  const response = hooks.offlineCheckpoint();
  input.emit('error', new Error('terminal closed'));
  expect(await response).toMatchObject({ status: 'failed' });
  expect(onInterrupt).toHaveBeenCalledTimes(1);
});

test('TTY input is hidden, decodes split UTF-8, removes whole characters and refuses overflow', async () => {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: jest.fn() });
  const args = { stdin, stderr: new PassThrough(), env: {} };
  await expect(resolvePassword({ ...args, passwordStdin: true })).rejects.toMatchObject({ code: 'BA02_PASSWORD_INVALID' });
  const first = resolvePassword(args);
  const bytes = Buffer.from('Mañana🪴\b!\n');
  stdin.write(bytes.subarray(0, 3));
  stdin.write(bytes.subarray(3));
  expect(await first).toBe('Mañana!');
  const overflow = resolvePassword(args);
  stdin.write('x'.repeat(130) + '\n');
  await expect(overflow).rejects.toMatchObject({ code: 'BA02_PASSWORD_INVALID' });
  expect(stdin.setRawMode).toHaveBeenLastCalledWith(false);
});

test('report and audit both scrub recovered credentials and private identifiers', () => {
  const secret = 'Café-Blue+2026';
  expect(redactAuditText('plug test%20pw', ['test%20pw'])).toBe('[REDACTED]');
  const redactor = createRedactor({ initialSensitive: [{ kind: 'password', value: secret }] });
  for (const sample of [secret, secret.normalize('NFD'), encodeURIComponent(secret), secret.slice(0, -1),
    '00aa11bb22cc', 'AA-BB-CC-DD-EE-FF', 'SN: BR-TEST334455', 'shellyplugusg4-00aa11bb22cc', 'fd00::1/64', '/opt/lab-fixture/notes']) {
    expect(redactor.findSensitiveLeaks(sample).length).toBeGreaterThan(0);
    expect(redactor.redactValue({ note: sample }).note).not.toContain(sample);
    expect(redactAuditText(sample, [secret])).not.toContain(sample);
  }
  const record = sanitizeAuditRecord({ category: 'lifecycle', event: 'plug_removed', outcome: 'ok',
    details: { ruleId: 'tr_fixture', sensorLabel: encodeURIComponent(secret) } }, { secrets: [secret] });
  expect(record.details.sensorLabel).toBe('[REDACTED]');
  expect(anonymizeForDiagnostics([record])[0].details.ruleId).toBe('rule-1');
});
