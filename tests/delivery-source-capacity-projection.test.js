'use strict';

const { projectSourceCapacity } = require('../scripts/delivery/source-capacity-status-projection');
const { requiredSourceCapacity } = require('../scripts/delivery/source-capacity-policy');
const { capacityStatus } = require('../scripts/delivery/cli-process');
const { createSourceRetentionTestRepository } = require('../scripts/delivery/source-history-isolation');
const { seedSourceHistoryPressure } = require('./helpers/source-history-capacity-pressure');

const native = { limit: 272, live: 261, pending: 2 };
const journal = { limit: 256, operations: 248, pending: 2, observations: 6, recoveryIntents: 1 };

test('status projects each store and the actual guarded stages, not a reservation', () => {
  expect(projectSourceCapacity({ state: 'known', native, journal })).toEqual({
    state: 'known', protectedTail: 2, required: { push: 8, pr: 4, merge: 3, recoverPush: 3, releaseStart: 11 },
    native: { ...native, free: 9 }, journal: { ...journal, free: 8 }, canStartRelease: false, nearLimit: true
  });
  expect(projectSourceCapacity({ state: 'known', native, journal: { ...journal, operations: 249 } }))
    .toMatchObject({ state: 'known', canStartRelease: false, nearLimit: true, journal: { free: 7 } });
});

test('real independent store counts leave 14 native slots and 11 journal slots, triggering the warning', () => {
  const repository = createSourceRetentionTestRepository();
  try {
    seedSourceHistoryPressure(repository, { native: 258, journal: 245 });
    const snapshot = capacityStatus(repository.cwd);
    expect(projectSourceCapacity(snapshot)).toMatchObject({ state: 'known', protectedTail: 2,
      native: { limit: 272, live: 258, pending: 0, free: 14 },
      journal: { limit: 256, operations: 245, pending: 0, free: 11 }, canStartRelease: true, nearLimit: true });
    expect(projectSourceCapacity({ ...snapshot, journal: { ...snapshot.journal, operations: 244 } }))
      .toMatchObject({ journal: { free: 12 }, canStartRelease: true, nearLimit: false });
  } finally { repository.cleanup(); }
});

test.each([[8, 3], [10, 3], [11, -1]])('at %i free slots, the six-stage release first refuses at index %i', (free, refused) => {
  const phases = ['push', 'pr', 'merge', 'push', 'pr', 'merge'];
  expect(phases.findIndex((stage, spent) => free - spent < requiredSourceCapacity(stage))).toBe(refused);
  const n = { ...native, live: native.limit - free, pending: 0 };
  const j = { ...journal, operations: journal.limit - free };
  expect(projectSourceCapacity({ state: 'known', native: n, journal }).canStartRelease).toBe(false);
  expect(projectSourceCapacity({ state: 'known', native: n, journal: j }).canStartRelease).toBe(refused === -1);
});

test('invalid counts and unexpected properties project only unknown capacity', () => {
  const unknown = { state: 'unknown', protectedTail: 2, required: { push: 8, pr: 4, merge: 3, recoverPush: 3, releaseStart: 11 } };
  expect(projectSourceCapacity({ state: 'known', native: { ...native, live: 273 }, journal })).toEqual(unknown);
  expect(projectSourceCapacity({ state: 'known', native: { limit: 256, live: 0, pending: 0 }, journal })).toEqual(unknown);
  expect(projectSourceCapacity({ state: 'known', native, journal: { ...journal, limit: 272 } })).toEqual(unknown);
  expect(projectSourceCapacity({ state: 'known', native, journal: { ...journal, operations: 257 } })).toEqual(unknown);
  expect(projectSourceCapacity({ state: 'known', native, journal: { ...journal, extra: 'private' } })).toEqual(unknown);
  expect(projectSourceCapacity({ state: 'unknown' })).toEqual(unknown);
});
