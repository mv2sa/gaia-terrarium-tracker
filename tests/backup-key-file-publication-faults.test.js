'use strict';

const fs = require('node:fs');
const { Worker } = require('node:worker_threads');
const { once } = require('node:events');
const { fixtureFs, makeMaterialFixture, uuid } = require('./helpers/backup-key-material-fixtures');
const { getKeyAdapterFailure } = require('../lib/backup-key-material');
const { decodeProtectedCandidate } = require('../lib/backup-recovery-artifact');
const { registerFixtureFilesystemRegressions } = require('./helpers/backup-key-material-filesystem-regressions');
const { registerPublisherBoundaryRegressions } = require('./helpers/backup-key-material-publisher-boundaries');

const RACE_WORKER_FILE = require.resolve('./helpers/backup-key-material-race-worker');
const fixtures = [];
function makeFixture(options = {}) {
  const fixture = makeMaterialFixture(options);
  fixtures.push(fixture);
  return fixture;
}
afterEach(() => {
  jest.restoreAllMocks();
  for (const fixture of fixtures.splice(0)) fixture.close();
});

function isRecoveryTemp(pathname) {
  return typeof pathname === 'string' && pathname.includes('.recovery.key.') && pathname.endsWith('.tmp');
}

async function prepare(fsImpl) {
  const fixture = makeFixture({ fsImpl });
  const identity = await fixture.adapter.createGeneratedKey({ keyId: uuid(401) });
  const binding = await fixture.adapter.describeRecovery({ modelId: identity.modelId, purpose: identity.purpose,
    keyId: identity.keyId, fingerprint: identity.fingerprint, keyGeneration: 1,
    exportId: uuid(402), exportGeneration: 1, descriptorVersion: 1 });
  return { fixture, identity, binding, target: `${fixture.recoveryRoot}/${uuid(402)}.recovery.key` };
}

registerFixtureFilesystemRegressions({ makeFixture, prepare, fixtureFs, uuid });
registerPublisherBoundaryRegressions({ makeFixture, fixtureFs, uuid });

test('bounded short writes and short reads complete owned publication correctly', async () => {
  const port = fixtureFs();
  const { fixture, binding } = await prepare(port);
  const originalWrite = fs.writeSync, originalRead = fs.readSync;
  const tempDescriptors = new Set();
  port.openSync = (pathname, ...args) => {
    const fd = fs.openSync(pathname, ...args);
    if (isRecoveryTemp(pathname)) tempDescriptors.add(fd);
    return fd;
  };
  port.writeSync = (fd, buffer, offset, length, position) =>
    originalWrite(fd, buffer, offset, Math.min(length, 7), position);
  port.readSync = (fd, buffer, offset, length, position) =>
    originalRead(fd, buffer, offset, Math.min(length, 5), position);
  const result = await fixture.adapter.publishRecovery(binding);
  expect(result).toMatchObject({ published: true, durable: true });
  expect(fs.lstatSync(`${fixture.recoveryRoot}/${uuid(402)}.recovery.key`).nlink).toBe(1);
  expect(tempDescriptors.size).toBe(1);
});

test.each([
  ['zero write', 'C07B_IO_FAILED', () => 0],
  ['invalid write count', 'C07B_IO_FAILED', (_fd, _buffer, _offset, length) => length + 1],
  ['disk full write', 'C07B_DISK_FULL', () => { throw Object.assign(new Error('private disk detail'), { code: 'ENOSPC' }); }]
])('%s cleans the unpublished owned temp and does not fence after confirmed cleanup', async (_label, code, write) => {
  const port = fixtureFs();
  const { fixture, binding, target } = await prepare(port);
  const originalWrite = fs.writeSync;
  const tempDescriptors = new Set();
  port.openSync = (pathname, ...args) => {
    const fd = fs.openSync(pathname, ...args);
    if (isRecoveryTemp(pathname)) tempDescriptors.add(fd);
    return fd;
  };
  port.writeSync = (fd, buffer, offset, length, position) => {
    if (tempDescriptors.has(fd)) return write(fd, buffer, offset, length, position);
    return originalWrite(fd, buffer, offset, length, position);
  };
  const error = await fixture.adapter.publishRecovery(binding).catch(value => value);
  expect(error.code).toBe(code);
  expect(getKeyAdapterFailure(error)).toEqual({ published: false, durable: false,
    quiescent: true, cleanupComplete: true });
  expect(fs.existsSync(target)).toBe(false);
  expect(fs.readdirSync(fixture.recoveryRoot)).toEqual([]);
  port.writeSync = originalWrite;
  const retry = await fixture.adapter.publishRecovery(binding);
  expect(retry.published).toBe(true);
});

test('prepublication file fsync failure removes only the owned temp and remains a clean refusal', async () => {
  const port = fixtureFs();
  const { fixture, binding, target } = await prepare(port);
  const fsync = fs.fsyncSync;
  let first = true;
  port.fsyncSync = fd => {
    if (first) { first = false; throw Object.assign(new Error('private fsync detail'), { code: 'EIO' }); }
    return fsync(fd);
  };
  const error = await fixture.adapter.publishRecovery(binding).catch(value => value);
  expect(error.code).toBe('C07B_IO_FAILED');
  expect(getKeyAdapterFailure(error)).toEqual({ published: false, durable: false,
    quiescent: true, cleanupComplete: true });
  expect(fs.existsSync(target)).toBe(false);
  port.fsyncSync = fsync;
  expect((await fixture.adapter.publishRecovery(binding)).durable).toBe(true);
});

test.each([
  ['not a file', stat => { stat.isFile = () => false; }],
  ['foreign uid', stat => { stat.uid = -1; }],
  ['unsafe mode', stat => { stat.mode = (stat.mode & ~0o7777) | 0o644; }],
  ['multiple links', stat => { stat.nlink = 2; }]
])('unverified temp %s metadata is retained and cannot be published', async (_label, mutate) => {
  const port = fixtureFs();
  const { fixture, binding, target } = await prepare(port);
  const open = fs.openSync, fstat = fs.fstatSync;
  const tempFds = new Set();
  port.openSync = (pathname, ...args) => {
    const fd = open(pathname, ...args);
    if (isRecoveryTemp(pathname)) tempFds.add(fd);
    return fd;
  };
  port.fstatSync = fd => {
    const stat = fstat(fd);
    if (tempFds.has(fd)) mutate(stat);
    return stat;
  };
  const error = await fixture.adapter.publishRecovery(binding).catch(value => value);
  expect(error.code).toBe('C07B_UNSETTLED');
  expect(getKeyAdapterFailure(error)).toEqual({ published: false, durable: false,
    quiescent: true, cleanupComplete: false });
  expect(fs.existsSync(target)).toBe(false);
  expect(fs.readdirSync(fixture.recoveryRoot).some(name => name.endsWith('.tmp'))).toBe(true);
});

test('a short zero read during the temporary readback cleans the proven owned temp', async () => {
  const port = fixtureFs();
  const { fixture, binding, target } = await prepare(port);
  const open = fs.openSync, read = fs.readSync;
  const tempFds = new Set();
  port.openSync = (pathname, ...args) => {
    const fd = open(pathname, ...args);
    if (isRecoveryTemp(pathname)) tempFds.add(fd);
    return fd;
  };
  port.readSync = (fd, ...args) => tempFds.has(fd) ? 0 : read(fd, ...args);
  const error = await fixture.adapter.publishRecovery(binding).catch(value => value);
  expect(error.code).toBe('C07B_IO_FAILED');
  expect(getKeyAdapterFailure(error)).toEqual({ published: false, durable: false,
    quiescent: true, cleanupComplete: true });
  expect(fs.existsSync(target)).toBe(false);
  expect(fs.readdirSync(fixture.recoveryRoot)).toEqual([]);
});

test('unverified temp ownership retains the private temp and reports incomplete cleanup', async () => {
  const port = fixtureFs();
  const { fixture, binding, target } = await prepare(port);
  port.fstatSync = fd => {
    const stat = fs.fstatSync(fd);
    const actual = fs.realpathSync(`/proc/self/fd/${fd}`);
    if (actual.includes('.recovery.key.') && actual.endsWith('.tmp')) stat.mode = (stat.mode & ~0o7777) | 0o400;
    return stat;
  };
  const error = await fixture.adapter.publishRecovery(binding).catch(value => value);
  expect(error.code).toBe('C07B_UNSETTLED');
  expect(getKeyAdapterFailure(error)).toEqual({ published: false, durable: false,
    quiescent: true, cleanupComplete: false });
  expect(fs.existsSync(target)).toBe(false);
  expect(fs.readdirSync(fixture.recoveryRoot).some(name => name.endsWith('.tmp'))).toBe(true);
});

test('a changed owned-temp size after write refuses publication and removes the proven temp inode', async () => {
  const port = fixtureFs();
  const { fixture, binding, target } = await prepare(port);
  const open = fs.openSync, fstat = fs.fstatSync;
  const calls = new Map(), tempFds = new Set();
  port.openSync = (pathname, ...args) => {
    const fd = open(pathname, ...args);
    if (isRecoveryTemp(pathname)) tempFds.add(fd);
    return fd;
  };
  port.fstatSync = fd => {
    const stat = fstat(fd);
    if (tempFds.has(fd)) {
      const count = (calls.get(fd) || 0) + 1;
      calls.set(fd, count);
      if (count === 2) stat.size++;
    }
    return stat;
  };
  const error = await fixture.adapter.publishRecovery(binding).catch(value => value);
  expect(error.code).toBe('C07B_UNSAFE_PATH');
  expect(getKeyAdapterFailure(error)).toEqual({ published: false, durable: false,
    quiescent: true, cleanupComplete: true });
  expect(fs.existsSync(target)).toBe(false);
  expect(fs.readdirSync(fixture.recoveryRoot)).toEqual([]);
});

test('readback mismatch removes the proven owned temp without publishing a final', async () => {
  const port = fixtureFs();
  const { fixture, binding, target } = await prepare(port);
  const read = fs.readSync;
  port.readSync = (fd, buffer, offset, length, position) => {
    const count = read(fd, buffer, offset, length, position);
    if (count > 0 && fs.realpathSync(`/proc/self/fd/${fd}`).includes('.recovery.key.') &&
        fs.realpathSync(`/proc/self/fd/${fd}`).endsWith('.tmp')) buffer[offset] ^= 0xff;
    return count;
  };
  const error = await fixture.adapter.publishRecovery(binding).catch(value => value);
  expect(error.code).toBe('C07B_IO_FAILED');
  expect(getKeyAdapterFailure(error)).toEqual({ published: false, durable: false,
    quiescent: true, cleanupComplete: true });
  expect(fs.existsSync(target)).toBe(false);
  expect(fs.readdirSync(fixture.recoveryRoot)).toEqual([]);
});

test('raw read errors after a verified open wipe the owned read buffer and use stage-specific fixed codes', async () => {
  const port = fixtureFs();
  const fixture = makeFixture({ fsImpl: port });
  const identity = await fixture.adapter.createGeneratedKey({ keyId: uuid(424) });
  const keyPath = `${fixture.protectedRoot}/${identity.keyId}.key`;
  const open = fs.openSync, read = fs.readSync;
  let keyFd;
  port.openSync = (pathname, ...args) => {
    const fd = open(pathname, ...args);
    if (pathname.endsWith(`${identity.keyId}.key`)) keyFd = fd;
    return fd;
  };
  port.readSync = (fd, ...args) => {
    if (fd === keyFd) throw Object.assign(new Error('private read fault'), { code: 'EIO' });
    return read(fd, ...args);
  };
  const readError = await fixture.adapter.withKeyMaterial(identity, null, () => {}).catch(value => value);
  expect(readError.code).toBe('C07B_IO_FAILED');
  expect(getKeyAdapterFailure(readError)).toMatchObject({ quiescent: true, cleanupComplete: true });
  expect(fs.lstatSync(keyPath).nlink).toBe(1);
});

test('a failed final-file verification leaves the visible final in place and fences its uncertain durability', async () => {
  const port = fixtureFs();
  const { fixture, binding, target } = await prepare(port);
  const link = fs.linkSync, lstat = fs.lstatSync;
  let afterLink = false;
  port.linkSync = (source, destination) => { link(source, destination); afterLink = true; };
  port.lstatSync = pathname => {
    const stat = lstat(pathname);
    if (afterLink && pathname.endsWith(`${uuid(402)}.recovery.key`)) stat.ino++;
    return stat;
  };
  const error = await fixture.adapter.publishRecovery(binding).catch(value => value);
  expect(error.code).toBe('C07B_UNSETTLED');
  expect(getKeyAdapterFailure(error)).toEqual({ published: true, durable: false,
    quiescent: true, cleanupComplete: true });
  expect(fs.lstatSync(target).nlink).toBe(1);
});

test('a final descriptor short read is unsettled after publication and is never rolled back', async () => {
  const port = fixtureFs();
  const { fixture, binding, target } = await prepare(port);
  const open = fs.openSync, read = fs.readSync;
  const finalFds = new Set();
  port.openSync = (pathname, ...args) => {
    const fd = open(pathname, ...args);
    if (pathname.endsWith(`${uuid(402)}.recovery.key`)) finalFds.add(fd);
    return fd;
  };
  port.readSync = (fd, ...args) => finalFds.has(fd) ? 0 : read(fd, ...args);
  const error = await fixture.adapter.publishRecovery(binding).catch(value => value);
  expect(error.code).toBe('C07B_UNSETTLED');
  expect(getKeyAdapterFailure(error)).toEqual({ published: true, durable: false,
    quiescent: true, cleanupComplete: true });
  expect(fs.lstatSync(target).nlink).toBe(1);
});

test('finally close uncertainty after a write refusal retains the private temp and reports unknown closure', async () => {
  const port = fixtureFs();
  const { fixture, binding, target } = await prepare(port);
  const open = fs.openSync, write = fs.writeSync, close = fs.closeSync;
  const tempFds = new Set();
  port.openSync = (pathname, ...args) => {
    const fd = open(pathname, ...args);
    if (isRecoveryTemp(pathname)) tempFds.add(fd);
    return fd;
  };
  port.writeSync = (fd, ...args) => tempFds.has(fd)
    ? (() => { throw Object.assign(new Error('private write error'), { code: 'EIO' }); })()
    : write(fd, ...args);
  port.closeSync = fd => {
    if (tempFds.has(fd)) {
      tempFds.delete(fd);
      close(fd);
      throw Object.assign(new Error('real temp close with uncertainty'), { code: 'EIO' });
    }
    return close(fd);
  };
  const error = await fixture.adapter.publishRecovery(binding).catch(value => value);
  expect(error.code).toBe('C07B_UNSETTLED');
  expect(getKeyAdapterFailure(error)).toEqual({ published: false, durable: false,
    quiescent: false, cleanupComplete: false });
  expect(fs.existsSync(target)).toBe(false);
  expect(fs.readdirSync(fixture.recoveryRoot).some(name => name.endsWith('.tmp'))).toBe(true);
});

test('root enumeration errors and unsafe roots are fixed and close every descriptor, including close uncertainty', async () => {
  const rootFaultPort = fixtureFs();
  const rootFaultFixture = makeFixture({ fsImpl: rootFaultPort });
  rootFaultPort.fstatSync = () => { throw Object.assign(new Error('private root stat'), { code: 'EIO' }); };
  await expect(rootFaultFixture.adapter.createGeneratedKey({ keyId: uuid(410) }))
    .rejects.toHaveProperty('code', 'C07B_IO_FAILED');

  const closeFaultPort = fixtureFs();
  const closeFaultFixture = makeFixture({ fsImpl: closeFaultPort });
  closeFaultPort.realpathSync = () => { throw Object.assign(new Error('private root realpath'), { code: 'EIO' }); };
  let closed = false;
  closeFaultPort.closeSync = fd => {
    fs.closeSync(fd);
    if (!closed) { closed = true; throw Object.assign(new Error('private close uncertainty'), { code: 'EIO' }); }
  };
  const closeError = await closeFaultFixture.adapter.createGeneratedKey({ keyId: uuid(411) }).catch(value => value);
  expect(closeError.code).toBe('C07B_UNSETTLED');
  expect(getKeyAdapterFailure(closeError)).toMatchObject({ quiescent: false, cleanupComplete: true });

  const missing = makeFixture();
  fs.rmdirSync(missing.recoveryRoot);
  await expect(missing.adapter.createGeneratedKey({ keyId: uuid(412) }))
    .rejects.toHaveProperty('code', 'C07B_UNSAFE_PATH');

  const mismatchedRealpathPort = fixtureFs();
  const mismatchedRealpath = makeFixture({ fsImpl: mismatchedRealpathPort });
  mismatchedRealpathPort.realpathSync = pathname => pathname.startsWith('/proc/self/fd/')
    ? '/foreign/root' : fs.realpathSync(pathname);
  await expect(mismatchedRealpath.adapter.createGeneratedKey({ keyId: uuid(416) }))
    .rejects.toHaveProperty('code', 'C07B_UNSAFE_PATH');

  const accessPort = fixtureFs();
  const accessFixture = makeFixture({ fsImpl: accessPort });
  accessPort.openSync = (pathname, ...args) => {
    if (pathname === '/') throw Object.assign(new Error('private root permission'), { code: 'EACCES' });
    return fs.openSync(pathname, ...args);
  };
  await expect(accessFixture.adapter.createGeneratedKey({ keyId: uuid(417) }))
    .rejects.toHaveProperty('code', 'C07B_UNSAFE_PATH');

  const proxyPort = fixtureFs();
  const proxyFixture = makeFixture({ fsImpl: proxyPort });
  let proxyTrapCalls = 0;
  const proxyError = new Proxy({}, {
    get() { proxyTrapCalls++; throw new Error('hostile fs error'); },
    getOwnPropertyDescriptor() { proxyTrapCalls++; throw new Error('hostile fs error'); }
  });
  proxyPort.openSync = () => { throw proxyError; };
  const proxyFailure = await proxyFixture.adapter.createGeneratedKey({ keyId: uuid(418) }).catch(value => value);
  expect(proxyFailure.code).toBe('C07B_IO_FAILED');
  expect(proxyTrapCalls).toBe(0);

  const nullPort = fixtureFs();
  const nullFixture = makeFixture({ fsImpl: nullPort });
  nullPort.openSync = () => { throw null; };
  await expect(nullFixture.adapter.createGeneratedKey({ keyId: uuid(419) }))
    .rejects.toHaveProperty('code', 'C07B_IO_FAILED');

  const parentClosePort = fixtureFs();
  const parentCloseFixture = makeFixture({ fsImpl: parentClosePort });
  let notesFd;
  const protectedPath = parentCloseFixture.protectedRoot;
  const realpath = fs.realpathSync;
  parentClosePort.realpathSync = pathname => {
    const actual = realpath(pathname);
    if (actual === protectedPath) throw Object.assign(new Error('protected root anchor fault'), { code: 'EIO' });
    return actual;
  };
  parentClosePort.openSync = (pathname, ...args) => {
    const fd = fs.openSync(pathname, ...args);
    if (realpath(`/proc/self/fd/${fd}`) === parentCloseFixture.notesDir && notesFd === undefined) notesFd = fd;
    return fd;
  };
  let parentCloseFault = true;
  parentClosePort.closeSync = fd => {
    fs.closeSync(fd);
    if (fd === notesFd && parentCloseFault) {
      parentCloseFault = false;
      throw Object.assign(new Error('parent descriptor close uncertainty'), { code: 'EIO' });
    }
  };
  const parentCloseError = await parentCloseFixture.adapter.createGeneratedKey({ keyId: uuid(423) })
    .catch(value => value);
  expect(parentCloseError.code).toBe('C07B_UNSETTLED');
  expect(getKeyAdapterFailure(parentCloseError).quiescent).toBe(false);

  const sessionClosePort = fixtureFs();
  const sessionCloseFixture = makeFixture({ fsImpl: sessionClosePort });
  let notesDescriptor;
  const realpathAtRoot = fs.realpathSync;
  sessionClosePort.realpathSync = pathname => {
    const actual = realpathAtRoot(pathname);
    if (actual === sessionCloseFixture.protectedRoot) {
      throw Object.assign(new Error('protected-root walk fault'), { code: 'EIO' });
    }
    return actual;
  };
  sessionClosePort.openSync = (pathname, ...args) => {
    const fd = fs.openSync(pathname, ...args);
    if (realpathAtRoot(`/proc/self/fd/${fd}`) === sessionCloseFixture.notesDir && notesDescriptor === undefined) {
      notesDescriptor = fd;
    }
    return fd;
  };
  let closeParentOnce = true;
  sessionClosePort.closeSync = fd => {
    fs.closeSync(fd);
    if (fd === notesDescriptor && closeParentOnce) {
      closeParentOnce = false;
      throw Object.assign(new Error('parent close result unknown'), { code: 'EIO' });
    }
  };
  const sessionCloseError = await sessionCloseFixture.adapter.createGeneratedKey({ keyId: uuid(425) })
    .catch(value => value);
  expect(sessionCloseError.code).toBe('C07B_UNSETTLED');
  expect(getKeyAdapterFailure(sessionCloseError).quiescent).toBe(false);
});

test('root directory descriptor identity pins reject detected filesystem aliases', async () => {
  const port = fixtureFs();
  let notesPath;
  let recoveryPath;
  const realpath = fs.realpathSync, fstat = fs.fstatSync, stat = fs.statSync;
  port.fstatSync = fd => {
    const result = fstat(fd);
    if (realpath(`/proc/self/fd/${fd}`) === recoveryPath) {
      result.ino = stat(notesPath).ino;
      result.dev = stat(notesPath).dev;
    }
    return result;
  };
  const fixture = makeFixture({ fsImpl: port });
  notesPath = fixture.notesDir;
  recoveryPath = fixture.recoveryRoot;
  await expect(fixture.adapter.createGeneratedKey({ keyId: uuid(413) }))
    .rejects.toHaveProperty('code', 'C07B_UNSAFE_PATH');
  expect(fs.readdirSync(fixture.protectedRoot)).toEqual([]);
});

test('owned key reads refuse symlinks, oversized content, unstable identity, and uncertain close', async () => {
  const port = fixtureFs();
  const fixture = makeFixture({ fsImpl: port });
  const identity = await fixture.adapter.createGeneratedKey({ keyId: uuid(414) });
  const keyPath = `${fixture.protectedRoot}/${identity.keyId}.key`;
  fs.unlinkSync(keyPath);
  fs.writeFileSync(keyPath, Buffer.alloc(8193, 0x41), { mode: 0o600, flag: 'wx' });
  await expect(fixture.adapter.withKeyMaterial(identity, null, () => {})).rejects.toHaveProperty('code', 'C07B_UNSAFE_PATH');
  fs.unlinkSync(keyPath);
  fs.symlinkSync(`${fixture.root}/missing-target`, keyPath);
  await expect(fixture.adapter.withKeyMaterial(identity, null, () => {})).rejects.toHaveProperty('code', 'C07B_UNSAFE_PATH');
  fs.unlinkSync(keyPath);
  const replacement = await fixture.adapter.createGeneratedKey({ keyId: uuid(415) });
  const stablePath = `${fixture.protectedRoot}/${replacement.keyId}.key`;
  let fileStatReads = 0;
  const fstat = fs.fstatSync;
  port.fstatSync = fd => {
    const result = fstat(fd);
    if (fs.realpathSync(`/proc/self/fd/${fd}`) === stablePath && ++fileStatReads === 2) result.ino++;
    return result;
  };
  await expect(fixture.adapter.withKeyMaterial(replacement, null, () => {})).rejects.toHaveProperty('code', 'C07B_UNSAFE_PATH');
  port.fstatSync = fstat;

  const open = fs.openSync, close = fs.closeSync;
  let keyFd;
  port.openSync = (pathname, ...args) => {
    const fd = open(pathname, ...args);
    if (pathname.endsWith(`${replacement.keyId}.key`)) keyFd = fd;
    return fd;
  };
  port.closeSync = fd => {
    if (fd === keyFd) { keyFd = undefined; close(fd); throw Object.assign(new Error('private read close'), { code: 'EIO' }); }
    return close(fd);
  };
  const closeError = await fixture.adapter.withKeyMaterial(replacement, null, () => {})
    .catch(value => value);
  expect(closeError.code).toBe('C07B_UNSETTLED');
  expect(getKeyAdapterFailure(closeError).quiescent).toBe(false);
});

test('key read I/O failure followed by real-close-then-throw wipes bytes, skips the consumer, and fences', async () => {
  const port = fixtureFs();
  const fixture = makeFixture({ fsImpl: port });
  const identity = await fixture.adapter.createGeneratedKey({ keyId: uuid(421) });
  const open = fs.openSync, close = fs.closeSync;
  let keyFd;
  const openFds = new Set();
  port.openSync = (pathname, ...args) => {
    const fd = open(pathname, ...args);
    openFds.add(fd);
    if (pathname.endsWith(`${identity.keyId}.key`)) keyFd = fd;
    return fd;
  };
  port.readSync = fd => {
    if (fd === keyFd) throw Object.assign(new Error('private read fault'), { code: 'EIO' });
    return fs.readSync(fd, Buffer.alloc(0), 0, 0, 0);
  };
  port.closeSync = fd => {
    openFds.delete(fd);
    close(fd);
    if (fd === keyFd) throw Object.assign(new Error('real close with unknown result'), { code: 'EIO' });
  };
  let handouts = 0;
  const error = await fixture.adapter.withKeyMaterial(identity, null, () => { handouts++; }).catch(value => value);
  expect(error.code).toBe('C07B_UNSETTLED');
  expect(getKeyAdapterFailure(error)).toMatchObject({ quiescent: false, cleanupComplete: true });
  expect(handouts).toBe(0);
  expect(openFds.size).toBe(0);
  const fenced = await fixture.adapter.createGeneratedKey({ keyId: uuid(422) }).catch(value => value);
  expect(fenced.code).toBe('C07B_UNSETTLED');
  expect(getKeyAdapterFailure(fenced)).toEqual(getKeyAdapterFailure(error));
});

test('key reader closes and wipes after read errors and rejects impossible negative file lengths', async () => {
  const port = fixtureFs();
  const fixture = makeFixture({ fsImpl: port });
  const identity = await fixture.adapter.createGeneratedKey({ keyId: uuid(420) });
  const keyPath = `${fixture.protectedRoot}/${identity.keyId}.key`;
  const originalRead = fs.readSync;
  let keyFd;
  port.openSync = (pathname, ...args) => {
    const fd = fs.openSync(pathname, ...args);
    if (pathname.endsWith(`${identity.keyId}.key`)) keyFd = fd;
    return fd;
  };
  port.readSync = (fd, ...args) => {
    if (fd === keyFd) throw Object.assign(new Error('private read error'), { code: 'EIO' });
    return originalRead(fd, ...args);
  };
  const readError = await fixture.adapter.withKeyMaterial(identity, null, () => {}).catch(value => value);
  expect(readError.code).toBe('C07B_IO_FAILED');
  expect(getKeyAdapterFailure(readError)).toEqual({ published: false, durable: false,
    quiescent: true, cleanupComplete: true });
  port.readSync = originalRead;

  const originalStat = fs.fstatSync;
  port.fstatSync = (fd, ...args) => {
    const stat = originalStat(fd, ...args);
    if (fs.realpathSync(`/proc/self/fd/${fd}`) === keyPath) stat.size = -1;
    return stat;
  };
  await expect(fixture.adapter.withKeyMaterial(identity, null, () => {}))
    .rejects.toHaveProperty('code', 'C07B_UNSAFE_PATH');
});

test('a real-close-then-throw directory FD after publication reports unknown closure and retains final', async () => {
  const port = fixtureFs();
  const { fixture, binding, target } = await prepare(port);
  let fault = true;
  port.closeSync = fd => {
    if (fault && fs.realpathSync(`/proc/self/fd/${fd}`) === fixture.recoveryRoot) {
      fault = false;
      fs.closeSync(fd);
      throw Object.assign(new Error('directory closure outcome is uncertain'), { code: 'EIO' });
    }
    return fs.closeSync(fd);
  };
  const error = await fixture.adapter.publishRecovery(binding).catch(value => value);
  const latched = { published: true, durable: false, quiescent: false, cleanupComplete: true };
  expect(error.code).toBe('C07B_UNSETTLED');
  expect(getKeyAdapterFailure(error)).toEqual(latched);
  expect(fs.lstatSync(target).nlink).toBe(1);
  const later = await fixture.adapter.createGeneratedKey({ keyId: uuid(405) }).catch(value => value);
  expect(later.code).toBe('C07B_UNSETTLED');
  expect(getKeyAdapterFailure(later)).toEqual(latched);
});

test('real worker-thread vacancy race yields one no-replace winner, one conflict, and an intact single-link key', async () => {
  jest.setTimeout(15000);
  const fixture = makeFixture();
  const configuration = { modelId: fixture.options.modelId, notesDir: fixture.notesDir,
    protectedRoot: fixture.protectedRoot, recoveryRoot: fixture.recoveryRoot, dataRoots: [...fixture.dataRoots] };
  const barrier = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
  const workers = [0, 1].map(() => new Worker(RACE_WORKER_FILE, { workerData: { configuration, barrier } }));
  const exits = workers.map(worker => once(worker, 'exit'));
  async function response(worker) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error('bounded race worker response timeout'));
      }, 8000);
      worker.once('message', message => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(message);
      });
      worker.once('error', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error('bounded race worker failed'));
      });
      worker.once('exit', code => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error(`bounded race worker exited: ${code}`));
      });
    });
  }
  try {
    const messages = await Promise.all(workers.map(response));
    await Promise.all(exits);
    expect(messages.filter(message => message.created === true)).toHaveLength(1);
    expect(messages.filter(message => message.created === false && message.code === 'C07B_CONFLICT')).toHaveLength(1);
    const winningPath = `${fixture.protectedRoot}/00000000-0000-4000-8000-0000000004ff.key`;
    const stat = fs.lstatSync(winningPath);
    expect(stat.isFile()).toBe(true);
    expect(stat.mode & 0o7777).toBe(0o600);
    expect(stat.nlink).toBe(1);
    expect(fs.readdirSync(fixture.protectedRoot)).toEqual(['00000000-0000-4000-8000-0000000004ff.key']);
    const bytes = fs.readFileSync(winningPath);
    try {
      const record = JSON.parse(bytes.toString('utf8'));
      expect(Object.keys(record)).toEqual(['format', 'version', 'modelId', 'purpose', 'keyId', 'fingerprint',
        'encoding', 'material']);
      expect(record.modelId).toBe(fixture.options.modelId);
      expect(record.keyId).toBe('00000000-0000-4000-8000-0000000004ff');
      const handle = decodeProtectedCandidate(bytes, { modelId: record.modelId, purpose: record.purpose,
        keyId: record.keyId, fingerprint: record.fingerprint });
      expect(handle.material.length).toBe(43);
      handle.release();
    } finally { bytes.fill(0); }
  } finally {
    await Promise.all(workers.map(worker => worker.terminate().catch(() => 0)));
  }
});
