'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const { getKeyAdapterFailure } = require('../../lib/backup-key-material');
const { assertLeafAbsent, createRootSession, readPrivateFile, publishCreateOnly,
  getPublicationFailure } = require('../../lib/backup-key-file-publication');

function registerPublicationR1R2Tests({ makeFixture, prepare, fixtureFs, uuid }) {
  test('unknown link plus failed inspection and real directory close uncertainty preserves null through fencing', async () => {
    const port = fixtureFs();
    const { fixture, binding, target } = await prepare(port);
    const link = fs.linkSync, lstat = fs.lstatSync, close = fs.closeSync, realpath = fs.realpathSync;
    let inspectFailure = false;
    let closeFailure = true;
    let openCount = 0;
    const open = fs.openSync;
    port.openSync = (...args) => { openCount++; return open(...args); };
    port.linkSync = (source, destination) => {
      link(source, destination);
      inspectFailure = true;
      throw Object.assign(new Error('unknown link completion'), { code: 'EIO' });
    };
    port.lstatSync = pathname => {
      if (inspectFailure && pathname.endsWith(`${uuid(402)}.recovery.key`)) {
        inspectFailure = false;
        throw Object.assign(new Error('final inspection unavailable'), { code: 'EIO' });
      }
      return lstat(pathname);
    };
    port.closeSync = fd => {
      const actual = realpath(`/proc/self/fd/${fd}`);
      close(fd);
      if (closeFailure && actual === fixture.recoveryRoot) {
        closeFailure = false;
        throw Object.assign(new Error('real directory close with uncertain report'), { code: 'EIO' });
      }
    };

    const error = await fixture.adapter.publishRecovery(binding).catch(value => value);
    const latched = { published: null, durable: false, quiescent: false, cleanupComplete: true };
    expect(error.code).toBe('C07B_UNSETTLED');
    expect(getKeyAdapterFailure(error)).toEqual(latched);
    expect(fs.lstatSync(target).nlink).toBe(1);
    const before = openCount;
    let handouts = 0;
    const fenced = await fixture.adapter.withRecoveryMaterial({ exportId: binding.exportId,
      expectedBinding: binding }, null, () => { handouts++; }).catch(value => value);
    expect(fenced.code).toBe('C07B_UNSETTLED');
    expect(getKeyAdapterFailure(fenced)).toEqual(latched);
    expect(openCount).toBe(before);
    expect(handouts).toBe(0);
  });

  test('publisher admits exact Buffers without consulting overridable length, constructor, or species', async () => {
    const fixture = makeFixture();
    const session = createRootSession({ fsImpl: fs, notesDir: fixture.notesDir,
      protectedRoot: fixture.protectedRoot, recoveryRoot: fixture.recoveryRoot,
      dataRoots: fixture.dataRoots, pins: { protectedRoot: null, recoveryRoot: null } });
    let callbacks = 0;
    const lengthBytes = Buffer.from('generated metadata buffer A');
    const expectedLength = lengthBytes.byteLength;
    const expectedDigest = crypto.createHash('sha256').update(lengthBytes).digest('hex');
    Object.defineProperty(lengthBytes, 'length', { configurable: true, get() { callbacks++; throw new Error('length'); } });
    Object.defineProperty(lengthBytes, 'constructor', { configurable: true, get() { callbacks++; throw new Error('constructor'); } });
    const speciesBytes = Buffer.from('generated metadata buffer B');
    const hostileConstructor = {};
    Object.defineProperty(hostileConstructor, Symbol.species, { get() { callbacks++; throw new Error('species'); } });
    Object.defineProperty(speciesBytes, 'constructor', { configurable: true, value: hostileConstructor });
    try {
      expect(publishCreateOnly(fs, session.recoveryFd, 'bytes-a.candidate', lengthBytes, session.assertPlacement))
        .toEqual({ published: true, durable: true });
      expect(publishCreateOnly(fs, session.recoveryFd, 'bytes-b.candidate', speciesBytes, session.assertPlacement))
        .toEqual({ published: true, durable: true });
      const saved = readPrivateFile(fs, session.recoveryFd, 'bytes-a.candidate', 8192);
      try { expect(crypto.createHash('sha256').update(saved).digest('hex')).toBe(expectedDigest); }
      finally { saved.fill(0); }
      expect(fs.statSync(`${fixture.recoveryRoot}/bytes-a.candidate`).size).toBe(expectedLength);
      expect(callbacks).toBe(0);
    } finally {
      Uint8Array.prototype.fill.call(lengthBytes, 0);
      Uint8Array.prototype.fill.call(speciesBytes, 0);
      session.close();
    }
  });

  test('fake, proxied, revoked, typed-array, and detached Buffer candidates get branded refusals before filesystem calls', () => {
    let ioCalls = 0;
    let assertionCalls = 0;
    let getterCalls = 0;
    const noFs = new Proxy({}, { get() { ioCalls++; throw new Error('must not touch I/O'); } });
    const trustedAssertion = () => { assertionCalls++; return true; };
    const fakeBuffer = Object.create(Buffer.prototype);
    Object.defineProperty(fakeBuffer, 'length', { get() { getterCalls++; throw new Error('fake length getter'); } });
    const inputs = [fakeBuffer, new Uint8Array([0x41]), new DataView(new ArrayBuffer(4))];
    const proxied = new Proxy(Buffer.from('generated dummy'), {
      get() { getterCalls++; throw new Error('proxy bytes'); },
      getPrototypeOf() { getterCalls++; throw new Error('proxy prototype'); }
    });
    inputs.push(proxied);
    const revokedPair = Proxy.revocable(Buffer.from('generated revoked dummy'), {});
    revokedPair.revoke();
    inputs.push(revokedPair.proxy);
    const detached = Buffer.allocUnsafeSlow(32);
    detached.fill(0);
    structuredClone(detached.buffer, { transfer: [detached.buffer] });
    inputs.push(detached);
    for (const [index, bytes] of inputs.entries()) {
      let error;
      try { publishCreateOnly(noFs, -1, `invalid-${index}.candidate`, bytes, trustedAssertion); }
      catch (value) { error = value; }
      expect(error.code).toBe('C07B_INVALID_INPUT');
      expect(error.message).toBe('C07B_INVALID_INPUT');
      expect(error.cause).toBeUndefined();
      expect(getPublicationFailure(error)).toMatchObject({ code: 'C07B_INVALID_INPUT' });
    }
    expect(ioCalls).toBe(0);
    expect(assertionCalls).toBe(0);
    expect(getterCalls).toBe(0);
  });

  test('private publisher helper inputs are exact, fixed, and do not echo caller error metadata', async () => {
    const bytes = Buffer.from('generated-only-test-metadata');
    let ioCalls = 0;
    let assertionCalls = 0;
    let getterCalls = 0;
    const noFs = new Proxy({}, { get() { ioCalls++; throw new Error('unexpected filesystem call'); } });
    const trustedAssertion = () => { assertionCalls++; return true; };
    const proxied = new Proxy(Buffer.from(bytes), {
      get() { getterCalls++; throw new Error('hostile byte getter'); },
      getPrototypeOf() { getterCalls++; throw new Error('hostile byte prototype'); }
    });
    const oversized = Buffer.alloc(8193);
    const fakeBuffer = Object.create(Buffer.prototype);
    Object.defineProperty(fakeBuffer, 'length', { get() { getterCalls++; throw new Error('fake length getter'); } });
    expect(() => assertLeafAbsent(noFs, -1, '../unsafe')).toThrow(expect.objectContaining({ code: 'C07B_INVALID_INPUT' }));
    expect(() => readPrivateFile(noFs, -1, '../unsafe', 8192)).toThrow(expect.objectContaining({ code: 'C07B_INVALID_INPUT' }));
    expect(() => publishCreateOnly(noFs, -1, '../unsafe', bytes, trustedAssertion))
      .toThrow(expect.objectContaining({ code: 'C07B_INVALID_INPUT' }));
    expect(() => publishCreateOnly(noFs, -1, 'candidate.key', {}, trustedAssertion))
      .toThrow(expect.objectContaining({ code: 'C07B_INVALID_INPUT' }));
    expect(() => publishCreateOnly(noFs, -1, 'candidate.key', proxied, trustedAssertion)).toThrow(expect.objectContaining({
      code: 'C07B_INVALID_INPUT'
    }));
    expect(() => publishCreateOnly(noFs, -1, 'candidate.key', new Uint8Array([1]), trustedAssertion))
      .toThrow(expect.objectContaining({ code: 'C07B_INVALID_INPUT' }));
    expect(() => publishCreateOnly(noFs, -1, 'candidate.key', oversized, trustedAssertion))
      .toThrow(expect.objectContaining({ code: 'C07B_INVALID_INPUT' }));
    expect(() => publishCreateOnly(noFs, -1, 'candidate.key', fakeBuffer, trustedAssertion))
      .toThrow(expect.objectContaining({ code: 'C07B_INVALID_INPUT' }));
    expect(getPublicationFailure(new Error('forged'))).toBeUndefined();
    expect(ioCalls).toBe(0);
    expect(assertionCalls).toBe(0);
    expect(getterCalls).toBe(0);
    oversized.fill(0);
    bytes.fill(0);
  });

  test('private helper errors are fixed, caller error metadata is ignored, and owned publisher copies are wiped', async () => {
    const fixture = makeFixture();
    const invalid = Object.assign(new Error('private fs detail'), { code: 'ENOSPC', path: '/private/material' });
    expect(getPublicationFailure(invalid)).toBeUndefined();
    const session = createRootSession({ fsImpl: fs, notesDir: fixture.notesDir, protectedRoot: fixture.protectedRoot,
      recoveryRoot: fixture.recoveryRoot, dataRoots: fixture.dataRoots, pins: { protectedRoot: null, recoveryRoot: null } });
    try {
      assertLeafAbsent(fs, session.recoveryFd, 'generated.recovery.key');
      const bytes = Buffer.from('public deterministic test bytes');
      const copies = [];
      const originalSet = Uint8Array.prototype.set;
      const setSpy = jest.spyOn(Uint8Array.prototype, 'set').mockImplementation(function set(source, offset) {
        const result = originalSet.call(this, source, offset);
        if (source === bytes) copies.push(this);
        return result;
      });
      const result = publishCreateOnly(fs, session.recoveryFd, 'generated.recovery.key', bytes, session.assertPlacement);
      setSpy.mockRestore();
      expect(result).toEqual({ published: true, durable: true });
      expect(copies).toHaveLength(1);
      expect(Uint8Array.prototype.every.call(copies[0], byte => byte === 0)).toBe(true);
      const readback = readPrivateFile(fs, session.recoveryFd, 'generated.recovery.key', 8192);
      expect(readback.length).toBe(bytes.length);
      readback.fill(0);
      bytes.fill(0);
    } finally { session.close(); }
    const statFault = fixtureFs({ lstatSync() {
      throw Object.assign(new Error('private stat failure'), { code: 'EIO' });
    } });
    expect(() => assertLeafAbsent(statFault, 20, 'candidate.key'))
      .toThrow(expect.objectContaining({ code: 'C07B_IO_FAILED' }));
    const rawOpenFault = fixtureFs({ openSync() { throw Object.assign(new Error('private open'), { code: 'ENOSPC' }); } });
    expect(() => createRootSession({ fsImpl: rawOpenFault, notesDir: fixture.notesDir,
      protectedRoot: fixture.protectedRoot, recoveryRoot: fixture.recoveryRoot,
      dataRoots: fixture.dataRoots, pins: { protectedRoot: null, recoveryRoot: null } }))
      .toThrow(expect.objectContaining({ code: 'C07B_DISK_FULL' }));
  });
}

module.exports = { registerPublicationR1R2Tests };
