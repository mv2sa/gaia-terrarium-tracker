'use strict';

const fs = require('fs');
const path = require('path');
const { createLengthService } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-length-native');
const { createLengthPreferenceFsAdapter } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-length-preference-fs-adapter');
const { createLengthPreferenceNativeIo } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-length-preference-native-io');
const { createPreferenceAdapterFixture } = require('./helpers/bw-c20-preference-adapter-fixtures');

const TID = 'pref-unit-terrarium';
const NAME = 'resident-length-preferences.json';
const READ_FLAGS = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
const TEMP_FLAGS = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW;
const MISMATCH = 'LENGTH_PREFERENCE_ALLOCATION_MISMATCH';
const fixedNow = () => new Date('2026-10-12T12:00:00.000Z');

describe('BW-C20 length-preference filesystem regressions (native unit, not authority)', () => {
  let fixture;

  function request(unit = 'cm') {
    return {
      request: Object.freeze({ fixture: 'generated-pilot' }),
      query: { terrarium: TID, resident_id: fixture.files.residentActive },
      body: { context_epoch: fixture.epoch, unit }
    };
  }

  async function generated() {
    const native = await fixture.generateNativePreference({ residentId: fixture.files.residentActive });
    return native.initialBytes;
  }

  function harness({ fsImpl = fs, hooks = {} } = {}) {
    const events = [];
    const io = createLengthPreferenceNativeIo({ sourcePath: fixture.sourcePath, fsImpl });
    const adapter = createLengthPreferenceFsAdapter({
      sourcePath: fixture.sourcePath,
      retainedPath: fixture.retainedPath,
      ...fixture.identity,
      fsImpl: io.fs,
      assertBoundary: () => {},
      onIntent: info => events.push({ name: 'intent', info }),
      onTempCreated: info => events.push({ name: 'tempCreated', info }),
      onPrepared: info => events.push({ name: 'prepared', info }),
      onTempSynced: info => events.push({ name: 'tempSynced', info }),
      onRenamed: info => events.push({ name: 'renamed', info }),
      onParentSynced: info => events.push({ name: 'parentSynced', info }),
      onOwnedCleanup: info => events.push({ name: 'ownedCleanup', info }),
      ...hooks
    });
    const service = createLengthService({
      fs: adapter, lock: (_lock, work) => work(), scope: fixture.scope, now: fixedNow, crypto: io.crypto
    });
    return {
      adapter, io, events,
      run: unit => Promise.resolve().then(() => adapter.runAnchored(() => service.preference(request(unit))))
    };
  }

  async function rejected(promise) {
    try { await promise; } catch (err) { return err; }
    throw new Error('expected rejection');
  }

  const tmpNames = () => fs.readdirSync(fixture.careDir).filter(name => name.endsWith('.tmp'));
  const bytes = file => fs.readFileSync(file);

  beforeEach(() => { fixture = createPreferenceAdapterFixture({ terrariumId: TID }); });
  afterEach(() => fixture?.cleanup());

  test('onPrepared cannot reuse the temp fd to write the enrolled source', async () => {
    const original = await generated();
    let tempFd = null;
    let rawSourceFd = null;
    let delegatedWrites = 0;
    const fsImpl = {
      ...fs,
      openSync(target, flags, mode) {
        const fd = arguments.length >= 3 ? fs.openSync(target, flags, mode) : fs.openSync(target, flags);
        if (flags === TEMP_FLAGS) tempFd = fd;
        return fd;
      },
      writeFileSync(...args) { delegatedWrites += 1; return fs.writeFileSync(...args); }
    };
    const h = harness({
      fsImpl,
      hooks: {
        onPrepared: () => {
          fs.closeSync(tempFd);
          rawSourceFd = fs.openSync(fixture.sourcePath, 'r+');
          expect(rawSourceFd).toBe(tempFd);
        }
      }
    });
    const err = await rejected(h.run('cm'));
    expect(err).toMatchObject({ code: MISMATCH, reason: 'IDENTITY_MISMATCH' });
    expect(delegatedWrites).toBe(0);
    expect(bytes(fixture.sourcePath).equals(original)).toBe(true);
    expect(bytes(fixture.retainedPath).equals(original)).toBe(true);
    expect(fs.fstatSync(rawSourceFd).isFile()).toBe(true);
    expect(fs.readlinkSync(`/proc/self/fd/${rawSourceFd}`)).toBe(fixture.sourcePath);
    expect(tmpNames()).toEqual([]);
    fs.closeSync(rawSourceFd);
  });

  test('onIntent parent substitution is caught before exclusive temp creation', async () => {
    const original = await generated();
    const movedParent = `${fixture.careDir}.moved`;
    let tempCreateAttempts = 0;
    const fsImpl = {
      ...fs,
      openSync(target, flags, mode) {
        if (flags === TEMP_FLAGS) tempCreateAttempts += 1;
        return arguments.length >= 3 ? fs.openSync(target, flags, mode) : fs.openSync(target, flags);
      }
    };
    const h = harness({
      fsImpl,
      hooks: {
        onIntent: info => {
          expect(fs.existsSync(info.tempPath)).toBe(false);
          fs.renameSync(fixture.careDir, movedParent);
          fs.mkdirSync(fixture.careDir, { mode: 0o700 });
        }
      }
    });
    const err = await rejected(h.run('cm'));
    expect(err).toMatchObject({ code: MISMATCH, reason: 'DIR_DESCRIPTOR_DRIFT' });
    expect(tempCreateAttempts).toBe(0);
    expect(bytes(path.join(movedParent, NAME)).equals(original)).toBe(true);
    expect(bytes(fixture.retainedPath).equals(original)).toBe(true);
    expect(fs.readdirSync(fixture.careDir)).toEqual([]);
    expect(tmpNames()).toEqual([]);
  });

  test('close refuses a reused tracked source fd and leaves the foreign fd open', async () => {
    const original = await generated();
    const foreignPath = path.join(fixture.root, 'foreign-close-target.json');
    fs.writeFileSync(foreignPath, 'FOREIGN-FD-BYTES', { mode: 0o600 });
    const originalIno = fs.lstatSync(fixture.sourcePath, { bigint: true }).ino;
    let sourceFd = null;
    let foreignFd = null;
    let recycled = false;
    const fsImpl = {
      ...fs,
      openSync(target, flags, mode) {
        const fd = arguments.length >= 3 ? fs.openSync(target, flags, mode) : fs.openSync(target, flags);
        if (flags === READ_FLAGS && fs.fstatSync(fd, { bigint: true }).ino === originalIno) sourceFd = fd;
        return fd;
      }
    };
    const h = harness({
      fsImpl,
      hooks: {
        assertBoundary: label => {
          if (label === 'close' && sourceFd !== null && !recycled) {
            recycled = true;
            fs.closeSync(sourceFd);
            foreignFd = fs.openSync(foreignPath, 'r+');
            expect(foreignFd).toBe(sourceFd);
          }
        }
      }
    });
    try {
      const err = await rejected(h.run('cm'));
      expect(err).toMatchObject({ code: MISMATCH, reason: 'CLOSE_DESCRIPTOR_REUSED' });
      expect(bytes(fixture.sourcePath).equals(original)).toBe(true);
      expect(bytes(fixture.retainedPath).equals(original)).toBe(true);
      expect(bytes(foreignPath).toString()).toBe('FOREIGN-FD-BYTES');
      expect(fs.fstatSync(foreignFd).isFile()).toBe(true);
      expect(fs.readlinkSync(`/proc/self/fd/${foreignFd}`)).toBe(foreignPath);
      expect(tmpNames()).toEqual([]);
    } finally {
      if (foreignFd !== null) fs.closeSync(foreignFd);
    }
  });

  test.each([false, true])('a close-boundary refusal releases the genuine tracked source fd (metadata drift: %s)', async metadataDrift => {
    const original = await generated();
    const marker = new Error('close boundary refused');
    const originalIno = fs.lstatSync(fixture.sourcePath, { bigint: true }).ino;
    let sourceFd = null;
    let denied = false;
    const fsImpl = {
      ...fs,
      openSync(target, flags, mode) {
        const fd = arguments.length >= 3 ? fs.openSync(target, flags, mode) : fs.openSync(target, flags);
        if (flags === READ_FLAGS && fs.fstatSync(fd, { bigint: true }).ino === originalIno) sourceFd = fd;
        return fd;
      }
    };
    const h = harness({
      fsImpl,
      hooks: {
        assertBoundary: label => {
          if (label === 'close' && sourceFd !== null && !denied) {
            denied = true;
            if (metadataDrift) fs.chmodSync(fixture.sourcePath, 0o644);
            throw marker;
          }
        }
      }
    });
    const err = await rejected(h.run('cm'));
    expect(err).toBe(marker);
    let closedDescriptorError;
    try { fs.fstatSync(sourceFd); } catch (error) { closedDescriptorError = error; }
    expect(closedDescriptorError).toMatchObject({ code: 'EBADF' });
    expect(bytes(fixture.sourcePath).equals(original)).toBe(true);
    expect(bytes(fixture.retainedPath).equals(original)).toBe(true);
    expect(tmpNames()).toEqual([]);
  });

  test('readback close failure is first, replacement-visible, and prevents parent-sync completion hook', async () => {
    const original = await generated();
    const marker = Object.assign(new Error('readback close denied'), { code: 'EIO' });
    let replacementIno = null;
    let readbackFd = null;
    const fsImpl = {
      ...fs,
      openSync(target, flags, mode) {
        const fd = arguments.length >= 3 ? fs.openSync(target, flags, mode) : fs.openSync(target, flags);
        if (replacementIno !== null && flags === READ_FLAGS &&
            fs.fstatSync(fd, { bigint: true }).ino === replacementIno) readbackFd = fd;
        return fd;
      },
      closeSync(fd) {
        if (fd === readbackFd) {
          fs.closeSync(fd);
          throw marker;
        }
        return fs.closeSync(fd);
      }
    };
    const onParentSynced = jest.fn();
    const h = harness({
      fsImpl,
      hooks: {
        onRenamed: info => { replacementIno = BigInt(info.ino); },
        onParentSynced
      }
    });
    const err = await rejected(h.run('cm'));
    expect(err).toBe(marker);
    expect(err.replacementVisible).toBe(true);
    expect(onParentSynced).not.toHaveBeenCalled();
    expect(JSON.parse(bytes(fixture.sourcePath).toString()).residents[fixture.files.residentActive].unit).toBe('cm');
    expect(bytes(fixture.retainedPath).equals(original)).toBe(true);
    expect(fs.lstatSync(fixture.sourcePath).nlink).toBe(1);
    expect(fs.lstatSync(fixture.retainedPath).nlink).toBe(1);
    expect(tmpNames()).toEqual([]);
  });

  test('a temp-name lstat EACCES remains the first error through native close and cleanup', async () => {
    const original = await generated();
    const marker = Object.assign(new Error('second temp stat refused'), { code: 'EACCES' });
    let tempPath = null;
    let nameStats = 0;
    const fsImpl = {
      ...fs,
      lstatSync(target, ...args) {
        if (target === tempPath && ++nameStats === 2) throw marker;
        return fs.lstatSync(target, ...args);
      }
    };
    const h = harness({ fsImpl, hooks: { onIntent: info => { tempPath = info.tempPath; } } });
    const err = await rejected(h.run('cm'));
    expect(err).toBe(marker);
    expect(err.code).toBe('EACCES');
    expect(nameStats).toBeGreaterThanOrEqual(3);
    expect(h.events.map(event => event.name)).not.toContain('prepared');
    expect(tmpNames()).toEqual([]);
    expect(bytes(fixture.sourcePath).equals(original)).toBe(true);
    expect(bytes(fixture.retainedPath).equals(original)).toBe(true);
  });

  test('readback read error remains first when closing that descriptor also fails', async () => {
    const original = await generated();
    const readMarker = Object.assign(new Error('readback read failed'), { code: 'EIO' });
    const closeMarker = Object.assign(new Error('readback close failed later'), { code: 'EBADF' });
    let replacementIno = null;
    let readbackFd = null;
    const fsImpl = {
      ...fs,
      openSync(target, flags, mode) {
        const fd = arguments.length >= 3 ? fs.openSync(target, flags, mode) : fs.openSync(target, flags);
        if (replacementIno !== null && flags === READ_FLAGS &&
            fs.fstatSync(fd, { bigint: true }).ino === replacementIno) readbackFd = fd;
        return fd;
      },
      readSync(fd, ...args) {
        if (fd === readbackFd) throw readMarker;
        return fs.readSync(fd, ...args);
      },
      closeSync(fd) {
        if (fd === readbackFd) {
          fs.closeSync(fd);
          throw closeMarker;
        }
        return fs.closeSync(fd);
      }
    };
    const onParentSynced = jest.fn();
    const h = harness({
      fsImpl,
      hooks: {
        onRenamed: info => { replacementIno = BigInt(info.ino); },
        onParentSynced
      }
    });
    const err = await rejected(h.run('cm'));
    expect(err).toBe(readMarker);
    expect(err.replacementVisible).toBe(true);
    expect(onParentSynced).not.toHaveBeenCalled();
    expect(JSON.parse(bytes(fixture.sourcePath).toString()).residents[fixture.files.residentActive].unit).toBe('cm');
    expect(bytes(fixture.retainedPath).equals(original)).toBe(true);
  });
});
