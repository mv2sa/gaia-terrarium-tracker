'use strict';

const { currentProcessIdentity, isKnownDeadOwner } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-process');

function recorded(owner) {
  return { pid: owner.pid, owner_boot_id: owner.bootId, owner_start_ticks: owner.startTicks };
}

describe('Component authority owner incarnation, not PID alone', () => {
  test('a positively matching live owner is not reclaimable', () => {
    expect(isKnownDeadOwner(recorded(currentProcessIdentity()))).toBe(false);
  });

  test.each([{}, { pid: 0 }, { pid: -1 }, { pid: 1, owner_boot_id: 'invalid', owner_start_ticks: '1' }])(
    'an unknown or incomplete owner fails closed: %j', owner => {
      expect(isKnownDeadOwner(owner)).toBe(false);
    }
  );

  test('a recycled numerical PID cannot preserve an old process incarnation', () => {
    const owner = recorded(currentProcessIdentity());
    owner.owner_start_ticks = String(BigInt(owner.owner_start_ticks) + 1n);
    expect(isKnownDeadOwner(owner)).toBe(true);
  });

  test('the same numerical PID from a different boot is not the old owner', () => {
    const owner = recorded(currentProcessIdentity());
    owner.owner_boot_id = owner.owner_boot_id === '00000000-0000-0000-0000-000000000000'
      ? '11111111-1111-1111-1111-111111111111' : '00000000-0000-0000-0000-000000000000';
    expect(isKnownDeadOwner(owner)).toBe(true);
  });
});
