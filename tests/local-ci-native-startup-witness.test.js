'use strict';

const { finishOrRetainForTest, createWitnessWriterForTest, HARD_ENVELOPE_MS, WATCHDOG_MS } =
  require('./helpers/delivery-project-closeout-v2-isolation');
const { ADVISORY, nativeCaseName, snapshotDigest } = require('../scripts/local-ci/recurrence-jest');

const sourceRoot = '/synthetic/run/checkout';
const scenarioId = 'public-cli-hook';
const reason = 'native-case-result-invalid';

function writerFixture() {
  const identity = { uid: process.getuid(), mode: 0o600, dev: 1, ino: 1, nlink: 1,
    isFile: () => true, isSymbolicLink: () => false };
  const io = { constants: require('fs').constants, openSync: jest.fn(() => 42),
    fstatSync: jest.fn(() => identity), lstatSync: jest.fn(() => identity),
    writeSync: jest.fn((_fd, _buffer, _offset, count) => count),
    fsyncSync: jest.fn(), closeSync: jest.fn() };
  return { io, witness: createWitnessWriterForTest('/synthetic/witness.jsonl', io) };
}

async function exercise(state, title = nativeCaseName(scenarioId)) {
  const original = process.env.EX02_PYTHON_SNAPSHOT;
  const suppressedErrors = [];
  process.env.EX02_PYTHON_SNAPSHOT = '/synthetic/run/python-source.json';
  const spy = jest.spyOn(expect, 'getState').mockReturnValue({ currentTestName: title, suppressedErrors });
  try { await finishOrRetainForTest(state, null, reason, {}, { hardExpired: () => false }, {}); }
  catch (primary) { return { primary, suppressedErrors }; }
  finally {
    spy.mockRestore();
    if (original === undefined) delete process.env.EX02_PYTHON_SNAPSHOT;
    else process.env.EX02_PYTHON_SNAPSHOT = original;
  }
}

function stateFor(witness) {
  return { scenarioId, sourceRoot, witness, child: { pid: 51234 },
    startupDiagnosticRetained: true, startupDiagnostic: { scenarioId, pid: 51234, stage: 'connect', category: 'filesystem-enoent' },
    closeSeen: true, closeInfo: { code: 1, signal: null }, cleanup: 'confirmed', supervisionClosed: true,
    termination: { cleanup: 'confirmed' }, terminationRoot: 'registered', firstTermination: 'called',
    phases: [{ phase: 'childstartup', monotonicNs: '1' }], masks: [], groups: new Map(),
    completion: { body: null }, admission: { sourceIdentity: { candidateTree: 'a'.repeat(40), sourceDigest: 'b'.repeat(64) }, testSha256: 'c'.repeat(64) } };
}

test('closed witness attaches one in-memory advisory without mutating the original failure', async () => {
  const { io, witness } = writerFixture();
  const state = stateFor(witness);
  const { primary, suppressedErrors } = await exercise(state);
  const control = await exercise(stateFor(writerFixture().witness), 'not the exact pinned parent case');
  const stable = error => error.stack.split('\n').slice(0, 3);
  expect(primary).toBeInstanceOf(Error);
  expect(primary.message).toBe(control.primary.message);
  expect(stable(primary)).toEqual(stable(control.primary));
  expect(Reflect.ownKeys(primary)).toEqual(Reflect.ownKeys(control.primary));
  expect(primary.isolationEvidence).toEqual(control.primary.isolationEvidence);
  expect(primary.cleanupUnknown).toBeUndefined();
  expect(control.suppressedErrors).toEqual([]);
  expect(suppressedErrors).toEqual([{ message: ADVISORY, gaiaNativeObservation: {
    version: 1, scenario: scenarioId, startup: 'marker', stage: 'connect', category: 'filesystem-enoent',
    root: 'registered', termination: 'called', witness: 'closed', settlement: 'confirmed',
    snapshotDigest: snapshotDigest(sourceRoot), candidateTree: 'a'.repeat(40), sourceDigest: 'b'.repeat(64), testSha256: 'c'.repeat(64)
  } }]);
  expect(JSON.stringify(suppressedErrors)).not.toMatch(/51234|\/synthetic|monotonicNs|native-case-result-invalid/);
  expect(io.writeSync).toHaveBeenCalledTimes(1);
  expect(io.fsyncSync).toHaveBeenCalledTimes(1);
  expect(io.closeSync).toHaveBeenCalledTimes(1);
  expect(JSON.parse(io.writeSync.mock.calls[0][1].toString())).toMatchObject({
    kind: 'failure', reason, ...primary.isolationEvidence, monotonicNs: expect.any(String)
  });
  expect([WATCHDOG_MS, HARD_ENVELOPE_MS]).toEqual([280000, 299000]);
});

test.each(['terminal append', 'first close', 'already closed', 'full event budget', 'oversize event', 'byte overflow', 'unknown settlement'])(
  '%s cannot attach or replace the original verdict', async kind => {
    const { io, witness } = writerFixture();
    const state = stateFor(witness);
    if (kind === 'terminal append') io.writeSync.mockImplementationOnce(() => { throw Error('append unavailable'); });
    if (kind === 'first close') io.closeSync.mockImplementationOnce(() => { throw Error('close unavailable'); });
    if (kind === 'already closed') witness.close();
    if (kind === 'full event budget') for (let i = 0; i < 95; i++) witness.append({});
    const priorOversize = kind === 'oversize event' ? () => witness.append('a'.repeat(2046)) : () => {};
    try { priorOversize(); } catch (error) {
      if (error.message !== 'Owned witness size bound exceeded.') throw error;
    }
    if (kind === 'byte overflow') for (let i = 0; i < 32; i++) witness.append('a'.repeat(2045));
    if (kind === 'unknown settlement') state.cleanup = 'unknown';
    const { primary, suppressedErrors } = await exercise(state);
    expect(primary).toBeInstanceOf(Error);
    expect(primary.message).toMatch(/^Owned native scenario native-case-result-invalid;/);
    expect(suppressedErrors).toEqual([]);
    expect(io.closeSync).toHaveBeenCalledTimes(1);
    expect(primary.cleanupUnknown).toBe(kind === 'unknown settlement' ? true : undefined);
    expect(primary.isolationEvidence.cleanup).toBe(state.cleanup);
  });
