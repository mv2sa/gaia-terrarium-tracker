'use strict';

const { installApplyCostObservation } = require('./helpers/blue-whale-c06b-apply-cost');

test('journal and atomic wrappers preserve calls/results while measuring captured phases', async () => {
  let phase = 'apply:checkpoint';
  let clock = 0;
  const events = [];
  const journalResult = { persisted: true };
  const atomicResult = { published: true };
  const receiver = { boundReceiver: true };
  let journalArgs, journalThis, atomicArgs, atomicThis, resolveAtomic;
  const pendingAtomic = new Promise(resolve => { resolveAtomic = resolve; });
  const jobsModule = {
    writeRestoreJobRecord(...args) { journalArgs = args; journalThis = this; clock += 4; return journalResult; }
  };
  const atomicModule = {
    writeFileAtomicFromStream(...args) { atomicArgs = args; atomicThis = this; return pendingAtomic; }
  };
  const observation = installApplyCostObservation({
    jobsModule,
    atomicModule,
    currentPhase: () => phase,
    now: () => clock,
    onProgress(event) {
      events.push(event);
      if (event.transition === 'start') clock += 1000;
    }
  });
  const journalRecord = { passphrase: 'PRIVATE_JOB_SECRET', file: '/private/job.json' };
  const stream = { privateBytes: 'PRIVATE_STREAM_BYTES' };
  const argumentsJournal = ['/private/job.json', journalRecord];
  const argumentsAtomic = [
    { constants: { O_NOFOLLOW: 7 }, privateFsPath: '/private/fs' },
    '/private/notes/opaque.bin', stream,
    { expectedSha256: 'a'.repeat(64), privateOption: 'PRIVATE_OPTION' }
  ];

  try {
    expect(jobsModule.writeRestoreJobRecord.apply(receiver, argumentsJournal)).toBe(journalResult);
    expect(journalArgs).toEqual(argumentsJournal);
    expect(journalThis).toBe(receiver);
    const atomicPromise = atomicModule.writeFileAtomicFromStream.apply(receiver, argumentsAtomic);
    expect(atomicThis).toBe(receiver);
    expect(atomicArgs).toEqual(argumentsAtomic);
    phase = 'resume:other-phase';
    expect(observation.report().phases['apply:checkpoint'].journalPublication)
      .toMatchObject({ calls: 1, completed: 1, failed: 0, inFlight: 0, totalMs: 4, maxMs: 4 });
    expect(observation.report().phases['apply:checkpoint'].atomicPublication)
      .toMatchObject({ calls: 1, completed: 0, failed: 0, inFlight: 1 });
    clock += 7;
    resolveAtomic(atomicResult);
    await expect(atomicPromise).resolves.toBe(atomicResult);

    const report = observation.report();
    expect(report.phases['apply:checkpoint'].atomicPublication)
      .toMatchObject({ calls: 1, completed: 1, failed: 0, inFlight: 0, totalMs: 7, maxMs: 7 });
    expect(report.phases['resume:other-phase']).toBeUndefined();
    expect(events.map(event => [event.phase, event.role, event.transition])).toEqual([
      ['apply:checkpoint', 'journalPublication', 'start'],
      ['apply:checkpoint', 'atomicPublication', 'start']
    ]);
    const json = JSON.stringify(report);
    for (const secret of ['PRIVATE_JOB_SECRET', 'PRIVATE_STREAM_BYTES', 'PRIVATE_OPTION',
      '/private/job.json', '/private/notes/opaque.bin', '/private/fs']) expect(json).not.toContain(secret);
    report.phases['apply:checkpoint'].atomicPublication.totalMs = -1;
    expect(observation.report().phases['apply:checkpoint'].atomicPublication.totalMs).toBe(7);
  } finally { observation.restore(); }
  expect(jobsModule.writeRestoreJobRecord).not.toBeUndefined();
});

test('wrapper failures preserve original error identity and diagnostic callback failures are nonthrowing', async () => {
  const journalError = new Error('PRIVATE_JOURNAL_ERROR');
  const atomicError = new Error('PRIVATE_ATOMIC_ERROR');
  const jobsModule = { writeRestoreJobRecord() { throw journalError; } };
  const atomicModule = { writeFileAtomicFromStream() { return Promise.reject(atomicError); } };
  const observation = installApplyCostObservation({
    jobsModule,
    atomicModule,
    currentPhase: () => 'apply:failure',
    onProgress() { throw new Error('PRIVATE_DIAGNOSTIC_CALLBACK_ERROR'); }
  });
  try {
    let caughtJournal;
    try { jobsModule.writeRestoreJobRecord('/private/job', {}); } catch (error) { caughtJournal = error; }
    expect(caughtJournal).toBe(journalError);
    let caughtAtomic;
    try { await atomicModule.writeFileAtomicFromStream('/private/notes', {}, {}); }
    catch (error) { caughtAtomic = error; }
    expect(caughtAtomic).toBe(atomicError);
    expect(observation.report().phases['apply:failure']).toEqual({
      journalPublication: { calls: 1, completed: 0, failed: 1, inFlight: 0, totalMs: expect.any(Number), maxMs: expect.any(Number) },
      atomicPublication: { calls: 1, completed: 0, failed: 1, inFlight: 0, totalMs: expect.any(Number), maxMs: expect.any(Number) }
    });
    const serialized = JSON.stringify(observation.report());
    expect(serialized).not.toContain('PRIVATE_JOURNAL_ERROR');
    expect(serialized).not.toContain('PRIVATE_ATOMIC_ERROR');
    expect(serialized).not.toContain('PRIVATE_DIAGNOSTIC_CALLBACK_ERROR');
  } finally { observation.restore(); }
});

test('progress notifications are bounded to role/phase starts, every 64 settlements, and failures', async () => {
  let phase = 'apply:batch';
  const events = [];
  const jobsModule = { writeRestoreJobRecord() { return 'ok'; } };
  const atomicModule = { writeFileAtomicFromStream() { return 'ok'; } };
  const observation = installApplyCostObservation({ jobsModule, atomicModule, currentPhase: () => phase,
    now: () => 10, onProgress: event => events.push(event) });
  try {
    for (let index = 0; index < 64; index++) jobsModule.writeRestoreJobRecord(index);
    expect(events.map(event => event.transition)).toEqual(['start', 'progress']);
    expect(events[1].metrics).toEqual({ calls: 64, completed: 64, failed: 0, inFlight: 0, totalMs: 0, maxMs: 0 });

    phase = 'apply:failure';
    jobsModule.writeRestoreJobRecord('secret argument');
    expect(events.at(-1)).toMatchObject({ phase: 'apply:failure', role: 'journalPublication',
      transition: 'start', failed: false });
    const error = new Error('private failure');
    jobsModule.writeRestoreJobRecord = () => { throw error; };
    // The observer owns its installed wrapper, so restore and reinstall to model one failed call.
    observation.restore();
    const failedModule = { writeRestoreJobRecord() { throw error; } };
    const failedAtomic = { writeFileAtomicFromStream() { return 'ok'; } };
    const failedObservation = installApplyCostObservation({ jobsModule: failedModule, atomicModule: failedAtomic,
      currentPhase: () => 'apply:failure', now: () => 0, onProgress: event => events.push(event) });
    try {
      expect(() => failedModule.writeRestoreJobRecord()).toThrow(error);
      expect(events.at(-1)).toMatchObject({ phase: 'apply:failure', role: 'journalPublication',
        transition: 'progress', failed: true });
    } finally { failedObservation.restore(); }
  } finally { observation.restore(); }
});

test('overflow phases fold into other and restoration never clobbers a replacement export', () => {
  let phase = '/private/path/value';
  const jobsModule = { writeRestoreJobRecord() { return undefined; } };
  const atomicModule = { writeFileAtomicFromStream() { return undefined; } };
  const originalJournal = jobsModule.writeRestoreJobRecord;
  const replacementAtomic = () => 'replacement';
  const observation = installApplyCostObservation({ jobsModule, atomicModule, currentPhase: () => phase });
  for (let index = 0; index < 20; index++) {
    phase = index === 0 ? '/private/path/value' : `phase-${index}`;
    jobsModule.writeRestoreJobRecord();
  }
  atomicModule.writeFileAtomicFromStream = replacementAtomic;
  observation.restore();
  expect(jobsModule.writeRestoreJobRecord).toBe(originalJournal);
  expect(atomicModule.writeFileAtomicFromStream).toBe(replacementAtomic);
  const report = observation.report();
  expect(Object.keys(report.phases).length).toBeLessThanOrEqual(17);
  expect(report.phases.other.journalPublication.calls).toBe(4);
  expect(JSON.stringify(report)).not.toContain('/private/path/value');
  expect(JSON.stringify(report)).not.toContain('phase-19');
});
