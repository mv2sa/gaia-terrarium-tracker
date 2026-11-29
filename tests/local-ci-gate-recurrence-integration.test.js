'use strict';

jest.mock('../scripts/local-ci/resource-readiness', () => ({
  HEADROOM_BYTES: 0, assessResourceReadiness: () => ({}), assertSnapshotReadiness: () => {},
  assertHeavyRunAdmission: () => {}, acquireHeavyRunLease: () => () => {},
  defaultLeasePath: () => '/unused'
}));
jest.mock('../scripts/local-ci/gate-receipt', () => ({
  receiptStore: () => { throw new Error('fixture must inject store'); },
  reusableReceipt: previous => Boolean(previous), bootId: () => 'boot'
}));
jest.mock('../scripts/local-ci/candidate-inputs', () => ({
  captureCandidate: () => ({}), compareCandidate: (a, b) => a.fingerprint === b.fingerprint,
  candidateDrift: () => ['source-tree']
}));

const { ensureFullGate } = require('../scripts/local-ci/full-gate');
const { ALL_STAGE_COMMANDS, commandIdentity } = require('../scripts/local-ci/command-manifest');
const testId = commandIdentity(ALL_STAGE_COMMANDS.find(command => command.id === 'test'));
const candidate = { fingerprint: 'same', candidateTree: 'tree' };
const projection = { version: 1, seed: '42', observed: 1, omitted: 0,
  cases: [{ id: 'a'.repeat(64), file: 'tests/example.test.js', status: 'failed' }] };
const native = [{ scenario: 'public-cli-hook', startup: 'marker', stage: 'bridge', category: 'module-not-found',
  root: 'registered', termination: 'called', witness: 'closed', settlement: 'confirmed' }];

function fixture(overrides = {}) {
  const publish = jest.fn();
  const disposable = { cwd: '/snapshot', verify: jest.fn(), cleanup: jest.fn() };
  const record = jest.fn(() => true);
  const read = jest.fn(() => ({ jest: projection, native: null }));
  const options = {
    cwd: process.cwd(), commands: [testId], capture: () => candidate,
    storeFactory: () => ({ lock: () => Object.assign(() => {}, { token: 'token' }),
      read: () => null, invalidate: () => {}, publish }),
    snapshot: () => disposable, evidenceFactory: () => ({ preserve: () => '/evidence' }),
    run: async () => [{ id: testId, status: 'pass' }],
    now: () => 1234, getBootId: () => 'boot',
    readJestEvidence: read, recordGateRecurrence: record, ...overrides
  };
  return { options, record, read, disposable, publish };
}

test('records verified snapshot before cleanup without changing receipt inputs', async () => {
  const f = fixture();
  f.disposable.cleanup.mockImplementation(() => expect(f.read).toHaveBeenCalledWith('/snapshot', candidate));
  expect(await ensureFullGate(f.options)).toMatchObject({ success: true, reused: false });
  expect(f.record).toHaveBeenCalledTimes(1);
  expect(f.record.mock.calls[0][0]).toMatchObject({ outcome: 'passed', jest: projection,
    commands: [{ id: 'test', status: 'pass', signal: null }], startedAt: 1234, endedAt: 1234 });
  expect(f.publish.mock.calls[0][0].commands).toEqual([{ id: testId, status: 'pass' }]);
});

test('early failed execution is one gap and optional write errors do not change gate failure', async () => {
  const f = fixture({ run: async () => { throw new Error('native failure'); },
    recordGateRecurrence: jest.fn(() => { throw new Error('private text'); }) });
  const warning = jest.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const result = await ensureFullGate(f.options);
    expect(result).toMatchObject({ success: false, error: 'native failure' });
    expect(f.options.recordGateRecurrence).toHaveBeenCalledTimes(1);
    expect(f.options.recordGateRecurrence.mock.calls[0][0]).toMatchObject({ outcome: 'failed', jest: null });
    expect(f.read).not.toHaveBeenCalled();
    expect(warning).toHaveBeenCalledWith('Local CI recurrence diagnostics unavailable.');
  } finally { warning.mockRestore(); }
});

test.each([projection, null])('failed Node records verified projection or a command-only gap', async report => {
  const capture = jest.fn(() => candidate);
  const f = fixture({ capture, readJestEvidence: jest.fn(() => ({ jest: report, native: null })),
    run: async () => [{ id: testId, status: 'fail', signal: null }] });
  const result = await ensureFullGate(f.options);
  expect(result).toMatchObject({ success: false, reused: false });
  expect(capture).toHaveBeenCalledTimes(report ? 2 : 1);
  expect(f.publish).not.toHaveBeenCalled();
  expect(f.record).toHaveBeenCalledTimes(1);
  expect(f.record.mock.calls[0][0]).toMatchObject({ outcome: 'failed', jest: report,
    commands: [{ id: 'test', status: 'fail', signal: null }] });
});

test('failed run with recapture drift retains only the command observation', async () => {
  const capture = jest.fn().mockReturnValueOnce(candidate).mockReturnValue({ ...candidate, fingerprint: 'different' });
  const f = fixture({ capture, run: async () => [{ id: testId, status: 'fail', signal: null }] });
  expect(await ensureFullGate(f.options)).toMatchObject({ success: false, drift: [] });
  expect(capture).toHaveBeenCalledTimes(2);
  expect(f.record.mock.calls[0][0]).toMatchObject({ outcome: 'failed', jest: null,
    commands: [{ id: 'test', status: 'fail', signal: null }] });
  expect(f.publish).not.toHaveBeenCalled();
});

test('post-run snapshot verification drift suppresses the report', async () => {
  const f = fixture({ run: async () => [{ id: testId, status: 'fail', signal: null }] });
  f.disposable.verify.mockImplementationOnce(() => {}).mockImplementationOnce(() => {
    throw Object.assign(new Error('snapshot drift'), { code: 'CANDIDATE_SOURCE_DRIFT' });
  });
  expect(await ensureFullGate(f.options)).toMatchObject({ success: false, drift: ['source-bytes'] });
  expect(f.read).not.toHaveBeenCalled();
  expect(f.record).toHaveBeenCalledTimes(1);
  expect(f.record.mock.calls[0][0]).toMatchObject({ jest: null,
    commands: [{ id: 'test', status: 'fail', signal: null }] });
});

test('an untyped late snapshot verification failure suppresses the already-read report', async () => {
  const capture = jest.fn(() => candidate);
  const f = fixture({ capture });
  f.disposable.verify.mockImplementationOnce(() => {}).mockImplementationOnce(() => {}).mockImplementationOnce(() => {
    throw new Error('Snapshot dependencies changed.');
  });
  expect(await ensureFullGate(f.options)).toMatchObject({ success: false, error: 'Snapshot dependencies changed.' });
  expect(f.read).toHaveBeenCalledWith('/snapshot', candidate);
  expect(capture).toHaveBeenCalledTimes(1);
  expect(f.record.mock.calls[0][0]).toMatchObject({ outcome: 'failed', jest: null });
  expect(f.publish).not.toHaveBeenCalled();
});

test.each(['signal', 'drift', 'cleanup'])('%s yields a Jest gap', async mode => {
  let captures = 0;
  const f = fixture({
    run: async () => [{ id: testId, status: mode === 'signal' ? 'fail' : 'pass',
      signal: mode === 'signal' ? 'SIGTERM' : null }],
    capture: () => mode === 'drift' && ++captures === 2 ? { fingerprint: 'different' } : candidate
  });
  if (mode === 'cleanup') f.disposable.cleanup.mockImplementation(() => { throw new Error('cleanup'); });
  expect((await ensureFullGate(f.options)).success).toBe(false);
  expect(f.record).toHaveBeenCalledTimes(1);
  expect(f.record.mock.calls[0][0].jest).toBeNull();
});

test('reuse and pre-execution refusal do not record attempts', async () => {
  const f = fixture({ storeFactory: () => ({ lock: () => Object.assign(() => {}, { token: 'token' }),
    read: () => ({}), invalidate: () => {} }) });
  expect(await ensureFullGate(f.options)).toMatchObject({ success: true, reused: true });
  expect(f.record).not.toHaveBeenCalled();
  const refused = fixture({ validateCandidate: () => { throw new Error('refused'); } });
  expect((await ensureFullGate(refused.options)).success).toBe(false);
  expect(refused.record).not.toHaveBeenCalled();
});

test.each(['verified', 'drift', 'abort', 'unknown-cleanup'])('native-only failure (%s) is fenced before retirement', async kind => {
  const read = jest.fn(() => ({ jest: null, native }));
  const capture = jest.fn().mockReturnValueOnce(candidate).mockImplementation(() =>
    kind === 'drift' ? { ...candidate, fingerprint: 'changed' } : candidate);
  const controller = new AbortController();
  const f = fixture({ capture, signal: controller.signal, readJestEvidence: read,
    run: async () => {
      if (kind === 'abort') controller.abort();
      return [{ id: testId, status: 'fail', exitCode: 1, signal: null }];
    } });
  f.disposable.cleanup.mockImplementation(() => {
    expect(read).toHaveBeenCalledWith('/snapshot', candidate);
    expect(capture).toHaveBeenCalledTimes(kind === 'abort' ? 1 : 2);
    if (kind === 'unknown-cleanup') throw new Error('cleanup unconfirmed');
  });
  expect((await ensureFullGate(f.options)).success).toBe(false);
  expect(f.publish).not.toHaveBeenCalled();
  expect(f.record).toHaveBeenCalledTimes(1);
  const [record] = f.record.mock.calls[0];
  expect(record.jest).toBeNull();
  if (kind === 'verified') expect(record.native).toEqual(native);
  else expect(record).not.toHaveProperty('native');
});

test('a passing Node command never contributes native startup evidence', async () => {
  const f = fixture({ readJestEvidence: jest.fn(() => ({ jest: null, native })) });
  expect((await ensureFullGate(f.options)).success).toBe(true);
  expect(f.record.mock.calls[0][0]).not.toHaveProperty('native');
});
