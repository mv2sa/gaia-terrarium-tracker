'use strict';

const { projectRecoveryFailure, sourceResultDiagnostic, createRecoveryFailureRecorder, readRecoveryFailure } = require('./helpers/source-push-recovery-failure-diagnostic');
const fs = require('fs');
const SECRET = 'private-token-path-care-sentinel';

test('retains only allowlisted fatal classification, first cause and independent copies', () => {
  const write = jest.fn(); const record = createRecoveryFailureRecorder(write);
  expect(record.get()).toBeNull();
  const original = Object.assign(new TypeError(SECRET), { sourceCategory: 'local-state', code: 'HOOK_MODE_UNSAFE',
    cause: new Error(SECRET), token: SECRET });
  const first = record.capture('hook_verification', original);
  first.code = SECRET;
  record.capture('source_operation', new Error(SECRET));
  expect(record.get()).toEqual({ stage: 'hook_verification', category: 'local-state', name: 'TypeError', code: 'HOOK_MODE_UNSAFE' });
  expect(write).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(write.mock.calls)).not.toContain(SECRET);
});

test('existing typed refusal category is reconstructed without raw messages', () => {
  expect(sourceResultDiagnostic({ error: { category: 'receipt', code: SECRET, message: SECRET } }))
    .toEqual({ sourceCategory: 'receipt', hookCode: 'unknown' });
  expect(sourceResultDiagnostic({ error: { category: 'local-state', code: 'HOOK_ANCESTRY_UNSAFE' } }))
    .toEqual({ sourceCategory: 'local-state', hookCode: 'HOOK_ANCESTRY_UNSAFE' });
});

test.each([undefined, null, 1, SECRET, { stage: SECRET, name: 'PrivateError', category: 'private', code: 'x'.repeat(100000) }])(
  'unknown and oversized values have fixed fallbacks: %#', value => {
    expect(projectRecoveryFailure(value)).toEqual({ stage: 'unknown', category: 'unknown', name: 'unknown', code: 'unknown' });
  });

test('does not invoke getters, toJSON, inherited accessors or inspect nested causes', () => {
  const getter = jest.fn(() => { throw new Error(SECRET); });
  const value = Object.defineProperties({}, Object.fromEntries(['stage', 'category', 'sourceCategory', 'name', 'code', 'error', 'cause']
    .map(key => [key, { get: getter }])));
  value.toJSON = getter;
  expect(projectRecoveryFailure(value).code).toBe('unknown');
  expect(sourceResultDiagnostic(value).sourceCategory).toBe('unknown');
  expect(createRecoveryFailureRecorder().capture('hook_verification', value).name).toBe('unknown');
  expect(getter).not.toHaveBeenCalled();
  const proxy = new Proxy({}, { getOwnPropertyDescriptor: getter });
  expect(projectRecoveryFailure(proxy).code).toBe('unknown');
  expect(createRecoveryFailureRecorder().capture('source_factory', proxy).code).toBe('unknown');
});

test('write failures never replace sync exceptions or async rejection', async () => {
  const write = jest.fn(() => { throw new Error(SECRET); });
  const original = new RangeError('fixed synthetic error');
  const recorder = createRecoveryFailureRecorder(write);
  const receiver = { value: 7 };
  const sync = recorder.sync('source_factory', function (expected) { expect(this).toBe(receiver); expect(expected).toBe(7); throw original; });
  expect(() => sync.call(receiver, 7)).toThrow(original);
  const rejecting = createRecoveryFailureRecorder(() => Promise.reject(new Error(SECRET)));
  await expect(rejecting.async('supervision_run', async () => { throw original; })()).rejects.toBe(original);
  await Promise.resolve();
  expect(rejecting.get()).toMatchObject({ stage: 'supervision_run', name: 'RangeError' });
});

test('success and legitimate control-flow handling do not generate diagnostic records', async () => {
  const write = jest.fn(); const recorder = createRecoveryFailureRecorder(write);
  expect(recorder.sync('hook_verification', () => 42)()).toBe(42);
  await expect(recorder.async('journal_begin', async () => ({ ready: true }))()).resolves.toEqual({ ready: true });
  expect(recorder.get()).toBeNull(); expect(write).not.toHaveBeenCalled();
});

function reader(bytes, overrides = {}) {
  let offset = 0;
  return { constants: fs.constants, openSync: jest.fn(() => 7), closeSync: jest.fn(),
    fstatSync: () => ({ isFile: () => true, uid: 1, nlink: 1, mode: 0o600, size: bytes.length }),
    readSync: jest.fn((_fd, buffer, start, count) => {
      const size = Math.min(count, bytes.length - offset, 16);
      bytes.copy(buffer, start, offset, offset + size); offset += size; return size;
    }), ...overrides };
}
test('descriptor-owned reads are byte bounded and retain only closed private fields', () => {
  const io = reader(Buffer.from(JSON.stringify({ stage: 'hook_verification', category: 'local-state', name: 'Error', code: 'HOOK_MISSING', message: SECRET })));
  expect(readRecoveryFailure('owned-file', io, 1)).toEqual({ stage: 'hook_verification', category: 'local-state', name: 'Error', code: 'HOOK_MISSING' });
  expect(io.openSync).toHaveBeenCalledWith('owned-file', fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  expect(io.closeSync).toHaveBeenCalledWith(7);
});
test.each([
  { isFile: () => false }, { uid: 2 }, { nlink: 2 }, { mode: 0o664 }, { size: 1025 }
])('unsafe opened descriptors never become evidence: %#', change => {
  const io = reader(Buffer.from('{}'), { fstatSync: () => ({ isFile: () => true, uid: 1, nlink: 1, mode: 0o600, size: 2, ...change }) });
  expect(readRecoveryFailure('owned-file', io, 1).stage).toBe('unknown');
  expect(io.readSync).not.toHaveBeenCalled(); expect(io.closeSync).toHaveBeenCalledWith(7);
});
test('post-stat growth is capped at 1025 bytes and close errors cannot mask fallback', () => {
  const io = reader(Buffer.from('x'.repeat(20000)), { fstatSync: () => ({ isFile: () => true, uid: 1, nlink: 1, mode: 0o600, size: 1 }),
    closeSync: jest.fn(() => { throw new Error(SECRET); }) });
  expect(readRecoveryFailure('owned-file', io, 1).stage).toBe('unknown');
  expect(io.readSync.mock.calls.every(([, , start, size]) => start + size <= 1025)).toBe(true);
  expect(io.closeSync).toHaveBeenCalledWith(7);
});
test('open/read/JSON failures return closed fallback and close only owned descriptors', () => {
  const missing = reader(Buffer.from('{}'), { openSync: () => { throw new Error(SECRET); } });
  expect(readRecoveryFailure('owned-file', missing, 1).code).toBe('unknown'); expect(missing.closeSync).not.toHaveBeenCalled();
  const unreadable = reader(Buffer.from('{}'), { readSync: () => { throw new Error(SECRET); } });
  expect(readRecoveryFailure('owned-file', unreadable, 1).code).toBe('unknown'); expect(unreadable.closeSync).toHaveBeenCalledWith(7);
  expect(readRecoveryFailure('owned-file', reader(Buffer.from('bad-json')), 1).code).toBe('unknown');
});
