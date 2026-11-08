'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const { publishCreateOnly, assertLeafAbsent, getPublicationFailure } = require('../../lib/backup-key-file-publication');
const { getKeyAdapterFailure } = require('../../lib/backup-key-material');

function registerPublisherBoundaryRegressions({ makeFixture, fixtureFs, uuid }) {
  test('publisher rejects an over-limit candidate buffer before creating a temporary file', () => {
    const fixture = makeFixture();
    const directoryFd = fs.openSync(fixture.recoveryRoot, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    const bytes = crypto.randomBytes(8 * 1024 + 1);
    try {
      let error;
      try { publishCreateOnly(fs, directoryFd, 'over-limit.recovery.key', bytes, () => true); }
      catch (value) { error = value; }
      expect(error.code).toBe('C07B_INVALID_INPUT');
      expect(fs.readdirSync(fixture.recoveryRoot)).toEqual([]);
    } finally {
      bytes.fill(0);
      fs.closeSync(directoryFd);
    }
  });

  test('publisher wipes its temporary copy when a transferred Buffer cannot be copied', () => {
    const fixture = makeFixture();
    const directoryFd = fs.openSync(fixture.recoveryRoot, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    const detached = Buffer.allocUnsafeSlow(32);
    detached.fill(0);
    structuredClone(detached.buffer, { transfer: [detached.buffer] });
    try {
      let error;
      try { publishCreateOnly(fs, directoryFd, 'detached.recovery.key', detached, () => true); }
      catch (value) { error = value; }
      expect(error.code).toBe('C07B_INVALID_INPUT');
      expect(fs.readdirSync(fixture.recoveryRoot)).toEqual([]);
    } finally { fs.closeSync(directoryFd); }
  });

  test('publisher fixes a temporary-buffer allocation failure without creating a file', () => {
    const fixture = makeFixture();
    const directoryFd = fs.openSync(fixture.recoveryRoot, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    const bytes = crypto.randomBytes(32);
    const allocate = Buffer.alloc;
    const allocationFailure = new Error('private allocation detail');
    const allocationSpy = jest.spyOn(Buffer, 'alloc').mockImplementation((size, ...args) => {
      if (size === bytes.length) throw allocationFailure;
      return allocate(size, ...args);
    });
    try {
      let error;
      try { publishCreateOnly(fs, directoryFd, 'allocation.recovery.key', bytes, () => true); }
      catch (value) { error = value; }
      expect(error.code).toBe('C07B_INVALID_INPUT');
      expect(error.message).toBe('C07B_INVALID_INPUT');
      expect(error.cause).toBeUndefined();
      expect(fs.readdirSync(fixture.recoveryRoot)).toEqual([]);
    } finally {
      allocationSpy.mockRestore();
      bytes.fill(0);
      fs.closeSync(directoryFd);
    }
  });

  test('publisher treats a false placement assertion as an owned clean refusal and removes only its temp', () => {
    const fixture = makeFixture();
    const directoryFd = fs.openSync(fixture.recoveryRoot, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    const bytes = crypto.randomBytes(32);
    try {
      let error;
      try { publishCreateOnly(fs, directoryFd, 'placement.recovery.key', bytes, () => false); }
      catch (value) { error = value; }
      expect(error.code).toBe('C07B_UNSAFE_PATH');
      expect(error.cause).toBeUndefined();
      expect(fs.readdirSync(fixture.recoveryRoot)).toEqual([]);
    } finally {
      bytes.fill(0);
      fs.closeSync(directoryFd);
    }
  });

  test('public adapter cleans its owned temp after a genuinely branded dependency refusal', async () => {
    let dependencyError;
    try { assertLeafAbsent(fs, -1, '../invalid'); }
    catch (error) { dependencyError = error; }
    expect(dependencyError.code).toBe('C07B_INVALID_INPUT');
    expect(getPublicationFailure(dependencyError)).toMatchObject({
      code: 'C07B_INVALID_INPUT',
      outcome: { published: false, durable: false, quiescent: true, cleanupComplete: true }
    });

    const port = fixtureFs();
    const fixture = makeFixture({ fsImpl: port });
    const unlink = fs.unlinkSync;
    const ownedTempUnlinks = [];
    port.writeSync = () => { throw dependencyError; };
    port.unlinkSync = (pathname, ...args) => {
      if (typeof pathname === 'string' && pathname.includes(`${uuid(714)}.key.`) && pathname.endsWith('.tmp')) {
        ownedTempUnlinks.push(pathname);
      }
      return unlink(pathname, ...args);
    };

    const error = await fixture.adapter.createGeneratedKey({ keyId: uuid(714) }).catch(value => value);
    expect(error.code).toBe('C07B_INVALID_INPUT');
    expect(error.message).toBe('C07B_INVALID_INPUT');
    expect(error.cause).toBeUndefined();
    expect(getKeyAdapterFailure(error)).toEqual({ published: false, durable: false,
      quiescent: true, cleanupComplete: true });
    expect(ownedTempUnlinks).toHaveLength(1);
    expect(fs.readdirSync(fixture.protectedRoot)).toEqual([]);
    expect(fs.readdirSync(fixture.recoveryRoot)).toEqual([]);
  });

  test('root admission rejects a descriptor that does not identify a directory and closes it', async () => {
    const port = fixtureFs();
    const fixture = makeFixture({ fsImpl: port });
    const fstat = fs.fstatSync;
    port.fstatSync = fd => {
      const stat = fstat(fd);
      if (fs.realpathSync(`/proc/self/fd/${fd}`) === '/') stat.isDirectory = () => false;
      return stat;
    };
    const error = await fixture.adapter.createGeneratedKey({ keyId: uuid(711) }).catch(value => value);
    expect(error.code).toBe('C07B_UNSAFE_PATH');
    expect(fs.readdirSync(fixture.protectedRoot)).toEqual([]);
  });

  test('root pin revalidation refuses a changed descriptor identity before generation', async () => {
    const port = fixtureFs();
    const fixture = makeFixture({ fsImpl: port });
    const fstat = fs.fstatSync;
    const checks = new Map();
    port.fstatSync = fd => {
      const stat = fstat(fd);
      if (fs.realpathSync(`/proc/self/fd/${fd}`) === fixture.protectedRoot) {
        const count = (checks.get(fd) || 0) + 1;
        checks.set(fd, count);
        if (count === 3) stat.ino++;
      }
      return stat;
    };
    const error = await fixture.adapter.createGeneratedKey({ keyId: uuid(712) }).catch(value => value);
    expect(error.code).toBe('C07B_UNSAFE_PATH');
    expect(fs.readdirSync(fixture.protectedRoot)).toEqual([]);
    expect(checks.size).toBeGreaterThan(0);
  });

  test('filesystem error projection accepts function values and never invokes an error code getter', async () => {
    let getterCalls = 0;
    const accessorFailure = {};
    Object.defineProperty(accessorFailure, 'code', { get() { getterCalls++; throw new Error('private getter'); } });
    const failures = [function privateFilesystemFailure() {}, accessorFailure];

    for (const [index, failure] of failures.entries()) {
      const port = fixtureFs();
      const fixture = makeFixture({ fsImpl: port });
      port.openSync = () => { throw failure; };
      const error = await fixture.adapter.createGeneratedKey({ keyId: uuid(713 + index) }).catch(value => value);
      expect(error.code).toBe('C07B_IO_FAILED');
      expect(error.message).toBe('C07B_IO_FAILED');
      expect(error.cause).toBeUndefined();
    }
    expect(getterCalls).toBe(0);
  });
}

module.exports = { registerPublisherBoundaryRegressions };
