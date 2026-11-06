'use strict';

const { projectAllocationStatus } = require('../scripts/delivery/source-allocation-guard');

const owner = () => ({ pid: 4321, boot: '01234567-89ab-cdef-0123-456789abcdef', start: '123456789' });
const idle = () => ({ version: 1, state: 'idle', busy: false, phase: 'idle', owner: null,
  ownerLiveness: 'absent', uncertain: false, authority: false });
const unknown = () => ({ version: 1, state: 'unknown', busy: true, phase: 'unknown', owner: null,
  ownerLiveness: 'unknown', uncertain: true, authority: false });
function present(changes = {}) {
  const value = { version: 1, state: 'present', busy: true, phase: 'guarded-work', owner: owner(),
    ownerLiveness: 'alive', uncertain: false, authority: false, ...changes };
  if (!Object.hasOwn(changes, 'owner')) value.owner = owner();
  return value;
}

describe('allocation status safe projection', () => {
  test.each([
    ['idle sentinel', idle()],
    ['unknown sentinel', unknown()],
    ['active work', present()],
    ['conservative active uncertainty', present({ uncertain: true })],
    ['writing phase uncertainty', present({ phase: 'claim-writing', uncertain: true })],
    ['owner publication uncertainty', present({ phase: 'owner-published', uncertain: true })],
    ['cleanup uncertainty', present({ phase: 'cleanup-started', uncertain: true })],
    ['different owner uncertainty', present({ ownerLiveness: 'different-owner', uncertain: true })],
    ['unknown liveness uncertainty', present({ ownerLiveness: 'unknown', uncertain: true })]
  ])('reconstructs the valid %s record', (_name, input) => {
    const before = structuredClone(input);
    const result = projectAllocationStatus(input);

    expect(result).toEqual(input);
    expect(result).not.toBe(input);
    if (input.owner) expect(result.owner).not.toBe(input.owner);
    expect(input).toEqual(before);
    expect(Object.keys(result)).toEqual(['version', 'state', 'busy', 'phase', 'owner', 'ownerLiveness', 'uncertain', 'authority']);
    if (result.owner) expect(Object.keys(result.owner)).toEqual(['pid', 'boot', 'start']);
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  });

  test('accepts a frozen null-prototype plain record and returns a detached projection', () => {
    const input = Object.assign(Object.create(null), present());
    Object.freeze(input.owner);
    Object.freeze(input);
    const before = { ...input, owner: { ...input.owner } };
    const result = projectAllocationStatus(input);

    expect(result).toEqual(before);
    expect(result).not.toBe(input);
    expect(result.owner).not.toBe(input.owner);
    result.owner.pid = 9999;
    result.phase = 'changed-after-projection';
    expect(input).toEqual(before);
  });

  const invalidRecords = [
    ['null', () => null],
    ['undefined', () => undefined],
    ['primitive', () => 'present'],
    ['array', () => []],
    ['unknown version', () => ({ ...idle(), version: 2 })],
    ['string version', () => ({ ...idle(), version: '1' })],
    ['unknown state', () => ({ ...idle(), state: 'stale' })],
    ['unknown phase', () => present({ phase: 'unexpected-phase' })],
    ['overlong phase', () => present({ phase: 'claim-writing'.repeat(12) })],
    ['missing root key', () => { const value = idle(); delete value.authority; return value; }],
    ['extra root token', () => ({ ...idle(), token: 'private' })],
    ['extra error data', () => ({ ...idle(), error: new Error('private') })],
    ['own prototype poison key', () => JSON.parse('{"version":1,"state":"idle","busy":false,"phase":"idle","owner":null,"ownerLiveness":"absent","uncertain":false,"authority":false,"__proto__":{"token":"private"}}')],
    ['symbol key', () => Object.assign(idle(), { [Symbol('private')]: true })],
    ['non-enumerable extra key', () => {
      const value = idle(); Object.defineProperty(value, 'inode', { value: 'private' }); return value;
    }],
    ['custom root prototype', () => Object.setPrototypeOf(idle(), { token: 'private' })],
    ['truthy authority', () => ({ ...idle(), authority: true })],
    ['non-boolean busy', () => ({ ...idle(), busy: 0 })],
    ['non-boolean uncertainty', () => ({ ...idle(), uncertain: 'false' })],
    ['idle busy mismatch', () => ({ ...idle(), busy: true })],
    ['idle phase mismatch', () => ({ ...idle(), phase: 'guarded-work' })],
    ['idle owner mismatch', () => ({ ...idle(), owner: owner() })],
    ['idle liveness mismatch', () => ({ ...idle(), ownerLiveness: 'unknown' })],
    ['idle uncertainty mismatch', () => ({ ...idle(), uncertain: true })],
    ['unknown busy mismatch', () => ({ ...unknown(), busy: false })],
    ['unknown phase mismatch', () => ({ ...unknown(), phase: 'guarded-work' })],
    ['unknown owner mismatch', () => ({ ...unknown(), owner: owner() })],
    ['unknown liveness mismatch', () => ({ ...unknown(), ownerLiveness: 'absent' })],
    ['unknown uncertainty mismatch', () => ({ ...unknown(), uncertain: false })],
    ['present busy mismatch', () => present({ busy: false })],
    ['present null owner', () => present({ owner: null })],
    ['present absent liveness', () => present({ ownerLiveness: 'absent', uncertain: true })],
    ['present invalid liveness', () => present({ ownerLiveness: 'terminated', uncertain: true })],
    ['different owner without uncertainty', () => present({ ownerLiveness: 'different-owner' })],
    ['unknown liveness without uncertainty', () => present({ ownerLiveness: 'unknown' })],
    ['owner-published without uncertainty', () => present({ phase: 'owner-published' })],
    ['writing phase without uncertainty', () => present({ phase: 'inputs-writing' })],
    ['cleanup phase without uncertainty', () => present({ phase: 'cleanup-started' })],
    ['owner array', () => present({ owner: [] })],
    ['missing owner start', () => present({ owner: { pid: 1, boot: owner().boot } })],
    ['extra owner token', () => present({ owner: { ...owner(), token: 'private' } })],
    ['extra owner inode', () => present({ owner: { ...owner(), inode: 'private' } })],
    ['custom owner prototype', () => present({ owner: Object.assign(Object.create({ token: 'private' }), owner()) })],
    ['zero pid', () => present({ owner: { ...owner(), pid: 0 } })],
    ['negative pid', () => present({ owner: { ...owner(), pid: -1 } })],
    ['fractional pid', () => present({ owner: { ...owner(), pid: 1.5 } })],
    ['string pid', () => present({ owner: { ...owner(), pid: '4321' } })],
    ['unsafe pid', () => present({ owner: { ...owner(), pid: Number.MAX_SAFE_INTEGER + 1 } })],
    ['boot path', () => present({ owner: { ...owner(), boot: '/proc/sys/kernel/random/boot_id' } })],
    ['uppercase boot UUID', () => present({ owner: { ...owner(), boot: owner().boot.toUpperCase() } })],
    ['malformed boot UUID', () => present({ owner: { ...owner(), boot: 'not-a-uuid' } })],
    ['empty owner start', () => present({ owner: { ...owner(), start: '' } })],
    ['overlong owner start', () => present({ owner: { ...owner(), start: '1'.repeat(33) } })],
    ['non-decimal owner start', () => present({ owner: { ...owner(), start: '12x' } })],
    ['numeric owner start', () => present({ owner: { ...owner(), start: 123 } })]
  ];

  test.each(invalidRecords)('refuses %s without forwarding the record', (_name, makeInput) => {
    const input = makeInput();
    expect(projectAllocationStatus(input)).toBeNull();
  });

  test('does not execute accessors or forward proxy exceptions', () => {
    let getterCalled = false;
    const accessor = idle();
    Object.defineProperty(accessor, 'version', { enumerable: true, get() { getterCalled = true; return 1; } });
    const hostile = new Proxy(idle(), { ownKeys() { throw new Error('private proxy failure'); } });

    expect(projectAllocationStatus(accessor)).toBeNull();
    expect(getterCalled).toBe(false);
    expect(projectAllocationStatus(hostile)).toBeNull();
  });
});
