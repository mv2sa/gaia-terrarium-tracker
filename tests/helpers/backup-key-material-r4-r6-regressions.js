'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { getKeyAdapterFailure } = require('../../lib/backup-key-material');

function trackedFs() {
  const port = Object.create(fs);
  const open = fs.openSync, close = fs.closeSync;
  const openDescriptors = new Set();
  port.openSync = (pathname, ...args) => {
    const fd = open(pathname, ...args);
    openDescriptors.add(fd);
    return fd;
  };
  port.closeSync = fd => {
    openDescriptors.delete(fd);
    return close(fd);
  };
  return { port, openDescriptors };
}

function relocateRecoveryAtLstat(port, fixture, checkNumber) {
  const originalLstat = fs.lstatSync;
  const movedPath = path.join(fixture.root, 'recovery-relocated');
  let lstatChecks = 0;
  let moved = false;
  port.lstatSync = (pathname, ...args) => {
    if (pathname === fixture.recoveryRoot && !moved && ++lstatChecks === checkNumber) {
      fs.renameSync(fixture.recoveryRoot, movedPath);
      fs.mkdirSync(fixture.recoveryRoot, { mode: 0o700 });
      fs.chmodSync(fixture.recoveryRoot, 0o700);
      moved = true;
    }
    return originalLstat(pathname, ...args);
  };
  return { movedPath, didMove: () => moved, checks: () => lstatChecks };
}

function registerPlacementRegressions({ makeFixture, uuid }) {
  test('placement after anchor collection refuses before RNG and closes every anchor', async () => {
    const { port, openDescriptors } = trackedFs();
    const fixture = makeFixture({ fsImpl: port });
    const moved = relocateRecoveryAtLstat(port, fixture, 1);
    const randomSpy = jest.spyOn(crypto, 'randomBytes');
    const error = await fixture.adapter.createGeneratedKey({ keyId: uuid(601) }).catch(value => value);
    expect(error.code).toBe('C07B_UNSAFE_PATH');
    expect(moved.didMove()).toBe(true);
    expect(randomSpy).not.toHaveBeenCalled();
    expect(fs.readdirSync(fixture.protectedRoot)).toEqual([]);
    expect(fs.readdirSync(fixture.recoveryRoot)).toEqual([]);
    expect(openDescriptors.size).toBe(0);
  });

  test('placement immediately before link cleans only its temp and is a known clean refusal', async () => {
    const { port, openDescriptors } = trackedFs();
    const fixture = makeFixture({ fsImpl: port });
    const moved = relocateRecoveryAtLstat(port, fixture, 2);
    const error = await fixture.adapter.createGeneratedKey({ keyId: uuid(602) }).catch(value => value);
    expect(error.code).toBe('C07B_UNSAFE_PATH');
    expect(getKeyAdapterFailure(error)).toEqual({ published: false, durable: false,
      quiescent: true, cleanupComplete: true });
    expect(moved.didMove()).toBe(true);
    expect(fs.readdirSync(fixture.protectedRoot)).toEqual([]);
    expect(fs.readdirSync(fixture.recoveryRoot)).toEqual([]);
    expect(fs.readdirSync(moved.movedPath)).toEqual([]);
    expect(openDescriptors.size).toBe(0);
  });

  test('postlink placement failure preserves the verified final and fences its uncertified durability', async () => {
    const { port, openDescriptors } = trackedFs();
    const fixture = makeFixture({ fsImpl: port });
    const moved = relocateRecoveryAtLstat(port, fixture, 3);
    const error = await fixture.adapter.createGeneratedKey({ keyId: uuid(603) }).catch(value => value);
    const latched = { published: true, durable: false, quiescent: true, cleanupComplete: true };
    expect(error.code).toBe('C07B_UNSAFE_PATH');
    expect(getKeyAdapterFailure(error)).toEqual(latched);
    expect(moved.didMove()).toBe(true);
    const final = `${fixture.protectedRoot}/${uuid(603)}.key`;
    expect(fs.lstatSync(final).nlink).toBe(1);
    expect(fs.readdirSync(fixture.protectedRoot)).toEqual([`${uuid(603)}.key`]);
    const next = await fixture.adapter.createGeneratedKey({ keyId: uuid(604) }).catch(value => value);
    expect(next.code).toBe('C07B_UNSETTLED');
    expect(getKeyAdapterFailure(next)).toEqual(latched);
    expect(openDescriptors.size).toBe(0);
  });

  test('rooted post-operation placement failure refuses metadata return while retaining the final', async () => {
    const { port, openDescriptors } = trackedFs();
    const fixture = makeFixture({ fsImpl: port });
    const moved = relocateRecoveryAtLstat(port, fixture, 4);
    const error = await fixture.adapter.createGeneratedKey({ keyId: uuid(605) }).catch(value => value);
    const latched = { published: true, durable: false, quiescent: true, cleanupComplete: true };
    expect(error.code).toBe('C07B_UNSAFE_PATH');
    expect(getKeyAdapterFailure(error)).toEqual(latched);
    expect(moved.didMove()).toBe(true);
    expect(fs.lstatSync(`${fixture.protectedRoot}/${uuid(605)}.key`).nlink).toBe(1);
    expect(openDescriptors.size).toBe(0);
  });

  test('placement after protected-file read disposes its handle before any consumer handout', async () => {
    const { port, openDescriptors } = trackedFs();
    const fixture = makeFixture({ fsImpl: port });
    let adapterModule;
    let captured;
    const codec = require('../../lib/backup-recovery-artifact');
    jest.doMock('../../lib/backup-recovery-artifact', () => ({
      ...codec,
      decodeProtectedCandidate(...args) {
        const handle = codec.decodeProtectedCandidate(...args);
        captured = handle.material;
        return handle;
      }
    }));
    try {
      jest.isolateModules(() => { adapterModule = require('../../lib/backup-key-material'); });
      jest.dontMock('../../lib/backup-recovery-artifact');
      const adapter = adapterModule.createFixtureKeyAdapter({ ...fixture.options, fsImpl: port });
      const identity = await adapter.createGeneratedKey({ keyId: uuid(606) });
      const moved = relocateRecoveryAtLstat(port, fixture, 2);
      let handouts = 0;
      const error = await adapter.withKeyMaterial(identity, null, () => { handouts++; }).catch(value => value);
      expect(error.code).toBe('C07B_UNSAFE_PATH');
      expect(adapterModule.getKeyAdapterFailure(error)).toEqual({ published: false, durable: false,
        quiescent: true, cleanupComplete: true });
      expect(moved.didMove()).toBe(true);
      expect(handouts).toBe(0);
      expect(Uint8Array.prototype.every.call(captured, byte => byte === 0)).toBe(true);
      expect(openDescriptors.size).toBe(0);
    } finally { jest.dontMock('../../lib/backup-recovery-artifact'); }
  });

  test('placement failure combined with real-close-then-throw preserves known nonpublication and latches closure uncertainty', async () => {
    const { port, openDescriptors } = trackedFs();
    const fixture = makeFixture({ fsImpl: port });
    const moved = relocateRecoveryAtLstat(port, fixture, 2);
    const close = port.closeSync;
    let closeFault = true;
    port.closeSync = fd => {
      const actual = fs.realpathSync(`/proc/self/fd/${fd}`);
      close(fd);
      if (closeFault && actual === moved.movedPath) {
        closeFault = false;
        throw Object.assign(new Error('real close with uncertain result'), { code: 'EIO' });
      }
    };
    const error = await fixture.adapter.createGeneratedKey({ keyId: uuid(607) }).catch(value => value);
    const latched = { published: false, durable: false, quiescent: false, cleanupComplete: true };
    expect(error.code).toBe('C07B_UNSETTLED');
    expect(getKeyAdapterFailure(error)).toEqual(latched);
    expect(moved.didMove()).toBe(true);
    expect(fs.readdirSync(fixture.protectedRoot)).toEqual([]);
    const fenced = await fixture.adapter.createGeneratedKey({ keyId: uuid(608) }).catch(value => value);
    expect(fenced.code).toBe('C07B_UNSETTLED');
    expect(getKeyAdapterFailure(fenced)).toEqual(latched);
    expect(openDescriptors.size).toBe(0);
  });
}

function registerNonblockingRegressions({ makeFixture, uuid }) {
  test('modeled FIFO requested-leaf read is nonblocking, refused as nonregular, closed, and never handed out', async () => {
    const port = Object.create(fs);
    const fixture = makeFixture({ fsImpl: port });
    const adapter = fixture.adapter;
    const identity = await adapter.createGeneratedKey({ keyId: uuid(620) });
    const realOpen = fs.openSync, realFstat = fs.fstatSync, realClose = fs.closeSync;
    const opened = new Set();
    let nonblockingFlagObserved = false;
    port.openSync = (pathname, flags, ...rest) => {
      if (pathname.endsWith(`${identity.keyId}.key`)) {
        if ((flags & fs.constants.O_NONBLOCK) === 0) throw Object.assign(new Error('blocking file open'), { code: 'EIO' });
        nonblockingFlagObserved = true;
      }
      const fd = realOpen(pathname, flags, ...rest);
      opened.add(fd);
      return fd;
    };
    port.fstatSync = (fd, ...rest) => {
      const stat = realFstat(fd, ...rest);
      if (opened.has(fd) && fs.realpathSync(`/proc/self/fd/${fd}`).endsWith(`${identity.keyId}.key`)) {
        stat.isFile = () => false;
      }
      return stat;
    };
    port.closeSync = fd => { opened.delete(fd); return realClose(fd); };
    let handouts = 0;
    const error = await adapter.withKeyMaterial(identity, null, () => { handouts++; }).catch(value => value);
    expect(error.code).toBe('C07B_UNSAFE_PATH');
    expect(nonblockingFlagObserved).toBe(true);
    expect(handouts).toBe(0);
    expect(opened.size).toBe(0);
  });

  test('final verification opens nonblocking and refuses a modeled nonregular inode without rollback', async () => {
    const port = Object.create(fs);
    const fixture = makeFixture({ fsImpl: port });
    const identity = await fixture.adapter.createGeneratedKey({ keyId: uuid(621) });
    const binding = await fixture.adapter.describeRecovery({ modelId: identity.modelId,
      purpose: identity.purpose, keyId: identity.keyId, fingerprint: identity.fingerprint,
      keyGeneration: 1, exportId: uuid(622), exportGeneration: 1, descriptorVersion: 1 });
    const realOpen = fs.openSync, realFstat = fs.fstatSync, realClose = fs.closeSync;
    const finalFds = new Set();
    let nonblockingFlagObserved = false;
    port.openSync = (pathname, flags, ...rest) => {
      if (pathname.endsWith(`${binding.exportId}.recovery.key`)) {
        if ((flags & fs.constants.O_NONBLOCK) === 0) throw Object.assign(new Error('blocking final open'), { code: 'EIO' });
        const fd = realOpen(pathname, flags, ...rest);
        finalFds.add(fd);
        nonblockingFlagObserved = true;
        return fd;
      }
      return realOpen(pathname, flags, ...rest);
    };
    port.fstatSync = (fd, ...rest) => {
      const stat = realFstat(fd, ...rest);
      if (finalFds.has(fd)) stat.isFile = () => false;
      return stat;
    };
    port.closeSync = fd => { finalFds.delete(fd); return realClose(fd); };
    const error = await fixture.adapter.publishRecovery(binding).catch(value => value);
    expect(error.code).toBe('C07B_UNSETTLED');
    expect(getKeyAdapterFailure(error)).toEqual({ published: true, durable: false,
      quiescent: true, cleanupComplete: true });
    expect(nonblockingFlagObserved).toBe(true);
    expect(fs.lstatSync(`${fixture.recoveryRoot}/${binding.exportId}.recovery.key`).nlink).toBe(1);
    expect(finalFds.size).toBe(0);
  });
}

function isRecoveryTemp(pathname) {
  return typeof pathname === 'string' && pathname.includes('.recovery.key.') && pathname.endsWith('.tmp');
}

function registerPublicationOutcomeRegressions({ prepare, fixtureFs, uuid }) {
  test('a link-then-throw with verified owned publication reports the truth and never rolls back the final', async () => {
    const port = fixtureFs();
    const { fixture, binding, target } = await prepare(port);
    const link = fs.linkSync;
    port.linkSync = (source, destination) => {
      link(source, destination);
      throw Object.assign(new Error('private link detail'), { code: 'EIO' });
    };
    const error = await fixture.adapter.publishRecovery(binding).catch(value => value);
    expect(error.code).toBe('C07B_IO_FAILED');
    expect(getKeyAdapterFailure(error)).toEqual({ published: true, durable: true,
      quiescent: true, cleanupComplete: true });
    expect(fs.lstatSync(target).nlink).toBe(1);
    port.linkSync = link;
    expect((await fixture.adapter.createGeneratedKey({ keyId: uuid(403) })).keyId).toBe(uuid(403));
  });

  test('create-only publisher verifies success when the owned temp link is already absent', async () => {
    const port = fixtureFs();
    const { fixture, binding, target } = await prepare(port);
    port.linkSync = (source, destination) => { fs.linkSync(source, destination); fs.unlinkSync(source); };
    expect(await fixture.adapter.publishRecovery(binding)).toMatchObject({ published: true, durable: true });
    expect(fs.lstatSync(target).nlink).toBe(1);
    expect(fs.readdirSync(fixture.recoveryRoot)).toEqual([`${uuid(402)}.recovery.key`]);
  });

  test('a no-replace EEXIST with no visible final is a clean nonpublication refusal', async () => {
    const port = fixtureFs();
    const { fixture, binding, target } = await prepare(port);
    port.linkSync = () => { throw Object.assign(new Error('no-replace collision'), { code: 'EEXIST' }); };
    const error = await fixture.adapter.publishRecovery(binding).catch(value => value);
    expect(error.code).toBe('C07B_CONFLICT');
    expect(getKeyAdapterFailure(error)).toEqual({ published: false, durable: false,
      quiescent: true, cleanupComplete: true });
    expect(fs.existsSync(target)).toBe(false);
    port.linkSync = fs.linkSync;
    expect((await fixture.adapter.publishRecovery(binding)).published).toBe(true);
  });

  test('a no-replace EEXIST with a foreign final is classified as conflict without adopting or removing it', async () => {
    const port = fixtureFs();
    const { fixture, binding, target } = await prepare(port);
    port.linkSync = (_source, destination) => {
      fs.writeFileSync(destination, 'foreign collision sentinel', { mode: 0o600, flag: 'wx' });
      throw Object.assign(new Error('private no-replace detail'), { code: 'EEXIST' });
    };
    const error = await fixture.adapter.publishRecovery(binding).catch(value => value);
    expect(error.code).toBe('C07B_CONFLICT');
    expect(getKeyAdapterFailure(error)).toEqual({ published: false, durable: false,
      quiescent: true, cleanupComplete: true });
    expect(fs.readFileSync(target, 'utf8')).toBe('foreign collision sentinel');
    expect(fs.lstatSync(target).nlink).toBe(1);
  });

  test('an unclassified link error with a foreign final is unknown rather than adopting that inode', async () => {
    const port = fixtureFs();
    const { fixture, binding, target } = await prepare(port);
    port.linkSync = (_source, destination) => {
      fs.writeFileSync(destination, 'foreign final sentinel', { mode: 0o600, flag: 'wx' });
      throw Object.assign(new Error('private link error'), { code: 'EIO' });
    };
    const error = await fixture.adapter.publishRecovery(binding).catch(value => value);
    expect(error.code).toBe('C07B_UNSETTLED');
    expect(getKeyAdapterFailure(error)).toMatchObject({ published: null, durable: false });
    expect(fs.readFileSync(target, 'utf8')).toBe('foreign final sentinel');
    expect(fs.lstatSync(target).nlink).toBe(1);
  });

  test('link-then-throw with failed final inspection latches unknown publication and preserves it on fenced calls', async () => {
    const port = fixtureFs();
    const { fixture, binding, target } = await prepare(port);
    const link = fs.linkSync, lstat = fs.lstatSync;
    let inspectFailure = false;
    port.linkSync = (source, destination) => {
      link(source, destination);
      inspectFailure = true;
      throw Object.assign(new Error('private link uncertainty'), { code: 'EIO' });
    };
    port.lstatSync = pathname => {
      if (inspectFailure && pathname.endsWith(`${uuid(402)}.recovery.key`)) {
        inspectFailure = false;
        throw Object.assign(new Error('private inspection fault'), { code: 'EIO' });
      }
      return lstat(pathname);
    };
    const error = await fixture.adapter.publishRecovery(binding).catch(value => value);
    const latched = { published: null, durable: false, quiescent: true, cleanupComplete: true };
    expect(error.code).toBe('C07B_UNSETTLED');
    expect(getKeyAdapterFailure(error)).toEqual(latched);
    expect(fs.lstatSync(target).nlink).toBe(1);
    let laterOpens = 0;
    const open = port.openSync;
    port.openSync = (...args) => { laterOpens++; return open(...args); };
    const fenced = await fixture.adapter.createGeneratedKey({ keyId: uuid(404) }).catch(value => value);
    expect(fenced.code).toBe('C07B_UNSETTLED');
    expect(getKeyAdapterFailure(fenced)).toEqual(latched);
    expect(laterOpens).toBe(0);
  });

  test('directory fsync failure fences a verified published file and keeps the final inode', async () => {
    const port = fixtureFs();
    const { fixture, binding, target } = await prepare(port);
    const fsync = fs.fsyncSync;
    let sawFileSync = false;
    port.fsyncSync = fd => {
      const stat = fs.fstatSync(fd);
      if (!stat.isDirectory()) { sawFileSync = true; return fsync(fd); }
      if (sawFileSync) throw Object.assign(new Error('private directory fsync'), { code: 'EIO' });
      return fsync(fd);
    };
    const error = await fixture.adapter.publishRecovery(binding).catch(value => value);
    const latched = { published: true, durable: false, quiescent: true, cleanupComplete: true };
    expect(error.code).toBe('C07B_UNSETTLED');
    expect(getKeyAdapterFailure(error)).toEqual(latched);
    expect(fs.lstatSync(target).nlink).toBe(1);
    const fenced = await fixture.adapter.publishRecovery(binding).catch(value => value);
    expect(fenced.code).toBe('C07B_UNSETTLED');
    expect(getKeyAdapterFailure(fenced)).toEqual(latched);
  });

  test('real-close-then-throw on the temp FD fences and retains the material-bearing owned temp', async () => {
    const port = fixtureFs();
    const { fixture, binding, target } = await prepare(port);
    const open = fs.openSync, close = fs.closeSync;
    const tempFds = new Set();
    port.openSync = (pathname, ...args) => {
      const fd = open(pathname, ...args);
      if (isRecoveryTemp(pathname)) tempFds.add(fd);
      return fd;
    };
    port.closeSync = fd => {
      if (tempFds.has(fd)) {
        tempFds.delete(fd);
        close(fd);
        throw Object.assign(new Error('close result is uncertain to the adapter'), { code: 'EIO' });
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

  test('owned temp unlink failure never certifies two links or deletes the published final', async () => {
    const port = fixtureFs();
    const { fixture, binding, target } = await prepare(port);
    port.unlinkSync = () => { throw Object.assign(new Error('private unlink failure'), { code: 'EIO' }); };
    const error = await fixture.adapter.publishRecovery(binding).catch(value => value);
    expect(error.code).toBe('C07B_UNSETTLED');
    expect(getKeyAdapterFailure(error)).toEqual({ published: true, durable: false,
      quiescent: true, cleanupComplete: false });
    expect(fs.lstatSync(target).nlink).toBe(2);
    expect(fs.readdirSync(fixture.recoveryRoot).some(name => name.endsWith('.tmp'))).toBe(true);
  });

  test('a successful unlink return followed by a still-visible owned temp is incomplete cleanup', async () => {
    const port = fixtureFs();
    const { fixture, binding, target } = await prepare(port);
    port.unlinkSync = () => {};
    const error = await fixture.adapter.publishRecovery(binding).catch(value => value);
    expect(error.code).toBe('C07B_UNSETTLED');
    expect(getKeyAdapterFailure(error)).toEqual({ published: true, durable: false,
      quiescent: true, cleanupComplete: false });
    expect(fs.lstatSync(target).nlink).toBe(2);
    expect(fs.readdirSync(fixture.recoveryRoot).some(name => name.endsWith('.tmp'))).toBe(true);
  });

  test('a fresh lstat failure after a missing temp probe remains conservative and fenced', async () => {
    const port = fixtureFs();
    const { fixture, binding, target } = await prepare(port);
    const lstat = fs.lstatSync;
    let tempChecks = 0;
    port.lstatSync = pathname => {
      if (isRecoveryTemp(pathname)) {
        tempChecks++;
        if (tempChecks % 2 === 1) throw Object.assign(new Error('temp not observable'), { code: 'ENOENT' });
        throw Object.assign(new Error('temp stat failure'), { code: 'EIO' });
      }
      return lstat(pathname);
    };
    const error = await fixture.adapter.publishRecovery(binding).catch(value => value);
    expect(error.code).toBe('C07B_UNSETTLED');
    expect(getKeyAdapterFailure(error)).toEqual({ published: true, durable: false,
      quiescent: true, cleanupComplete: false });
    expect(fs.lstatSync(target).nlink).toBe(2);
    expect(fs.readdirSync(fixture.recoveryRoot).some(name => name.endsWith('.tmp'))).toBe(true);
  });

  test('a substituted temp path is retained while the owned final is never rolled back', async () => {
    const port = fixtureFs();
    const { fixture, binding, target } = await prepare(port);
    port.linkSync = (source, destination) => {
      fs.linkSync(source, destination);
      fs.unlinkSync(source);
      fs.writeFileSync(source, 'foreign non-secret test sentinel', { mode: 0o600, flag: 'wx' });
    };
    const error = await fixture.adapter.publishRecovery(binding).catch(value => value);
    expect(error.code).toBe('C07B_UNSETTLED');
    expect(getKeyAdapterFailure(error)).toEqual({ published: true, durable: false,
      quiescent: true, cleanupComplete: false });
    expect(fs.lstatSync(target).nlink).toBe(1);
    const retained = fs.readdirSync(fixture.recoveryRoot).find(name => name.endsWith('.tmp'));
    expect(retained).toBeDefined();
    expect(fs.readFileSync(`${fixture.recoveryRoot}/${retained}`, 'utf8')).toBe('foreign non-secret test sentinel');
  });

  test('owned temp identity inspection errors are conservative and fence the linked final', async () => {
    const port = fixtureFs();
    const { fixture, binding, target } = await prepare(port);
    const link = fs.linkSync, lstat = fs.lstatSync;
    let faultTempInspection = false;
    port.linkSync = (source, destination) => {
      link(source, destination);
      faultTempInspection = true;
    };
    port.lstatSync = pathname => {
      if (faultTempInspection && pathname.includes('.recovery.key.') && pathname.endsWith('.tmp')) {
        throw Object.assign(new Error('private temp identity inspection'), { code: 'EIO' });
      }
      return lstat(pathname);
    };
    const error = await fixture.adapter.publishRecovery(binding).catch(value => value);
    expect(error.code).toBe('C07B_UNSETTLED');
    expect(getKeyAdapterFailure(error)).toEqual({ published: true, durable: false,
      quiescent: true, cleanupComplete: false });
    expect(fs.lstatSync(target).nlink).toBe(2);
  });

  test('a foreign final substitution after link is never removed and cannot certify publication', async () => {
    const port = fixtureFs();
    const { fixture, binding, target } = await prepare(port);
    port.linkSync = (source, destination) => {
      fs.linkSync(source, destination);
      fs.unlinkSync(destination);
      fs.writeFileSync(destination, 'foreign final sentinel', { mode: 0o600, flag: 'wx' });
    };
    const error = await fixture.adapter.publishRecovery(binding).catch(value => value);
    expect(error.code).toBe('C07B_UNSETTLED');
    expect(getKeyAdapterFailure(error)).toEqual({ published: true, durable: false,
      quiescent: true, cleanupComplete: true });
    expect(fs.readFileSync(target, 'utf8')).toBe('foreign final sentinel');
    expect(fs.lstatSync(target).nlink).toBe(1);
  });
}

function registerFilesystemRepairTests(dependencies) {
  registerPlacementRegressions(dependencies);
  registerNonblockingRegressions(dependencies);
  registerPublicationOutcomeRegressions(dependencies);
}

module.exports = { registerFilesystemRepairTests };
