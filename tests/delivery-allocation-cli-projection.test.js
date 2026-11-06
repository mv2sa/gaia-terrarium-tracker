'use strict';

const { safeResult } = require('../scripts/delivery/cli-results');

const idle = () => ({ version: 1, state: 'idle', busy: false, phase: 'idle', owner: null,
  ownerLiveness: 'absent', uncertain: false, authority: false });
const unknown = () => ({ version: 1, state: 'unknown', busy: true, phase: 'unknown', owner: null,
  ownerLiveness: 'unknown', uncertain: true, authority: false });
const present = () => ({ version: 1, state: 'present', busy: true, phase: 'awaiting-authorization',
  owner: { pid: 4321, boot: '01234567-89ab-cdef-0123-456789abcdef', start: '12345' },
  ownerLiveness: 'alive', uncertain: false, authority: false });
const status = guard => ({ ok: true, readOnly: true, authority: false, releaseHandoffBlocked: true,
  operations: [], allocationGuard: guard });

test.each([['idle', idle], ['unknown', unknown], ['present', present]])(
  'public source status preserves the safe %s observation without authority', (_name, makeGuard) => {
    const guard = makeGuard();
    const result = safeResult(status(guard), 'source status');
    expect(result).toEqual({ ok: true, readOnly: true, authority: false, releaseHandoffBlocked: true,
      operations: [], allocationGuard: guard });
    expect(result.allocationGuard).not.toBe(guard);
    if (guard.owner) expect(result.allocationGuard.owner).not.toBe(guard.owner);
  });

test.each([
  ['extra private token', () => ({ ...idle(), token: 'PRIVATE_ALLOCATION_TOKEN' })],
  ['private owner field', () => ({ ...present(), owner: { ...present().owner, token: 'PRIVATE_ALLOCATION_TOKEN' } })],
  ['unsafe boot text', () => ({ ...present(), owner: { ...present().owner, boot: '/private/PRIVATE_ALLOCATION_TOKEN' } })],
  ['false uncertainty', () => ({ ...unknown(), uncertain: false })],
  ['authority promotion', () => ({ ...idle(), authority: true })]
])('public source status refuses %s rather than dropping a malformed guard', (_name, makeGuard) => {
  const result = safeResult(status(makeGuard()), 'source status');
  expect(result).toEqual({ ok: false, code: 'DELIVERY_OPERATION_REFUSED', readOnly: true,
    authority: false, releaseHandoffBlocked: true });
  expect(JSON.stringify(result)).not.toContain('PRIVATE_ALLOCATION_TOKEN');
});

test('public source status does not evaluate an allocation accessor', () => {
  const input = status(idle());
  let called = false;
  Object.defineProperty(input, 'allocationGuard', { enumerable: true, get() { called = true; throw Error('private'); } });
  expect(safeResult(input, 'source status').ok).toBe(false);
  expect(called).toBe(false);
});

test('legacy status without allocation capability does not invent an idle observation', () => {
  const input = status(idle());
  delete input.allocationGuard;
  expect(safeResult(input, 'source status')).toEqual({ ok: true, readOnly: true, authority: false,
    releaseHandoffBlocked: true, operations: [] });
});
