'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createLengthService } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-length-native');
const { createPreferenceAdapterFixture } = require('./helpers/bw-c20-preference-adapter-fixtures');
const {
  createLengthPreferenceFsAdapter
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-length-preference-fs-adapter');
const {
  createLengthPreferenceNativeIo, setNativePreferenceIoTestFault, METRIC_KEYS
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-length-preference-native-io');

const TID = 'pref-unit-terrarium';
const OPERATION_ID = '123e4567-e89b-42d3-a456-000000000a01';
const NAME = 'resident-length-preferences.json';
const MISMATCH = 'LENGTH_PREFERENCE_ALLOCATION_MISMATCH';
const C = fs.constants;
const DIR_FLAGS = C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW;
const READ_FLAGS = C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK;
const TEMP_FLAGS = C.O_CREAT | C.O_EXCL | C.O_WRONLY | C.O_NOFOLLOW;
const fixedNow = () => new Date('2026-10-12T12:00:00.000Z');

describe('BW-C20 length-preference fs adapter (unit; not authority, not qualification)', () => {
  let root;
  let files;
  let scope;
  let unitFixture;
  let epoch;
  let careDir;
  let sourcePath;
  let retainedPath;
  let identity;
  let initialBytes;

  const req = unit => ({
    request: Object.freeze({ fixture: 'generated-pilot' }),
    query: { terrarium: TID, resident_id: files.residentActive },
    body: { context_epoch: epoch, unit }
  });
  const big = target => fs.lstatSync(target, { bigint: true });

  // The genuine native service generates the PRE-enrollment preference document. The
  // source/retained hardlink below is a clearly unit-level filesystem pair fixture and
  // not an enrollment, authority or qualification claim.
  async function generateNative(unit = 'mm', mutate = null) {
    const generated = await unitFixture.generateNativePreference({
      residentId: files.residentActive, unit, mutate
    });
    initialBytes = generated.initialBytes;
    identity = generated.identity;
  }

  function recorder(boundary = null) {
    const events = [];
    const labels = [];
    const push = name => descriptor => { events.push({ name, descriptor }); };
    return {
      events, labels,
      names: () => events.map(event => event.name),
      hooks: {
        assertBoundary: label => { labels.push(label); if (boundary) boundary(label); },
        onIntent: push('intent'),
        onTempCreated: push('tempCreated'),
        onPrepared: push('prepared'),
        onTempSynced: push('tempSynced'),
        onRenamed: push('renamed'),
        onParentSynced: push('parentSynced'),
        onOwnedCleanup: push('ownedCleanup')
      }
    };
  }

  function harness({ boundary, hooks = {}, fsOverrides = null, options = {} } = {}) {
    const rec = recorder(boundary);
    const metrics = [];
    const baseFs = fsOverrides ? { ...fs, ...fsOverrides } : fs;
    const io = createLengthPreferenceNativeIo({ sourcePath, fsImpl: baseFs, onMetrics: snap => metrics.push(snap) });
    const adapter = createLengthPreferenceFsAdapter({
      sourcePath, retainedPath, ...identity, fsImpl: io.fs, ...rec.hooks, ...hooks, ...options
    });
    const service = createLengthService({
      fs: adapter, lock: (_lock, work) => work(), scope, now: fixedNow, crypto: io.crypto
    });
    const run = unit => Promise.resolve().then(() => adapter.runAnchored(() => service.preference(req(unit))));
    return { rec, io, adapter, service, run, metrics };
  }

  const sourceBytes = () => fs.readFileSync(sourcePath);
  const tempNames = () => fs.readdirSync(careDir).filter(name => name.endsWith('.tmp'));
  async function failure(promise) {
    try { await promise; } catch (err) { return err; }
    throw new Error('expected rejection');
  }
  const caught = fn => { try { fn(); return null; } catch (err) { return err; } };

  function assertOriginalPairIntact() {
    expect(sourceBytes().equals(initialBytes)).toBe(true);
    expect(fs.readFileSync(retainedPath).equals(initialBytes)).toBe(true);
    expect(big(sourcePath).ino).toBe(big(retainedPath).ino);
    expect(big(sourcePath).nlink).toBe(2n);
  }

  beforeEach(() => {
    unitFixture = createPreferenceAdapterFixture({ terrariumId: TID });
    ({ root, files, scope, epoch, careDir, sourcePath, retainedPath } = unitFixture);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    setNativePreferenceIoTestFault({ point: null });
    unitFixture?.cleanup();
  });

  describe('genuine native replacement', () => {
    test('updates version-1 preference through the native writer with a new inode and ordered durability hooks', async () => {
      await generateNative('mm');
      const before = big(sourcePath);
      const h = harness();
      const result = await h.run('cm');

      expect(result).toEqual({ preferred_unit: 'cm', context_epoch: epoch });
      const after = sourceBytes();
      const doc = JSON.parse(after.toString('utf8'));
      expect(doc.version).toBe(1);
      expect(doc.residents[files.residentActive].unit).toBe('cm');
      expect(after.toString('utf8')).toBe(`${JSON.stringify(doc)}\n`);
      expect(after.includes(OPERATION_ID)).toBe(false);

      expect(h.rec.names()).toEqual(['intent', 'tempCreated', 'prepared', 'tempSynced', 'renamed', 'parentSynced']);
      const [intent, created, prepared, synced, renamed, parentSynced] = h.rec.events.map(event => event.descriptor);
      expect(prepared.bytes.equals(after)).toBe(true);
      expect(prepared.sha256).toBe(crypto.createHash('sha256').update(after).digest('hex'));
      expect(intent.tempPath).toBe(created.tempPath);
      expect(path.dirname(intent.tempPath)).toBe(careDir);
      expect(intent.tempPath.startsWith(`${sourcePath}.${process.pid}.`)).toBe(true);
      expect(created).toMatchObject({ mode: '600', nlink: '1', size: '0' });
      expect(synced.ino).toBe(created.ino);
      expect(renamed.ino).toBe(created.ino);
      expect(renamed.previousIno).toBe(String(before.ino));
      expect(parentSynced).toMatchObject({ readbackVerified: true, nlink: '1', byteLength: after.length });

      const source = big(sourcePath);
      expect(String(source.ino)).toBe(created.ino);
      expect(source.ino).not.toBe(before.ino);
      expect(source.nlink).toBe(1n);
      expect(Number(source.mode & 0o777n)).toBe(0o600);
      expect(fs.readFileSync(retainedPath).equals(initialBytes)).toBe(true);
      expect(big(retainedPath).ino).toBe(before.ino);
      expect(big(retainedPath).nlink).toBe(1n);
      expect(tempNames()).toEqual([]);
      expect(String(big(careDir).ino)).toBe(identity.expectedParentIno);
      for (const label of ['realpath', 'readlink', 'open', 'stat', 'read', 'write', 'fsync', 'close', 'rename']) {
        expect(h.rec.labels).toContain(label);
      }
    });

    test('preserves native-permitted unknown JSON fields while changing only the unit', async () => {
      await generateNative('mm', doc => {
        doc.future_top_level = { keep: [1, 2, 3] };
        doc.residents[files.residentActive].future_field = 'keep-me';
        doc.residents['other-resident'] = { unit: 'in', extra: true };
      });
      const h = harness();
      await h.run('cm');
      const doc = JSON.parse(sourceBytes().toString('utf8'));
      expect(doc.future_top_level).toEqual({ keep: [1, 2, 3] });
      expect(doc.residents[files.residentActive]).toMatchObject({ unit: 'cm', future_field: 'keep-me' });
      expect(doc.residents['other-resident']).toEqual({ unit: 'in', extra: true });
      expect(doc.version).toBe(1);
      expect(fs.readFileSync(retainedPath).equals(initialBytes)).toBe(true);
    });

    test('hook descriptors are frozen scalar copies and cannot mutate the delegated native buffer', async () => {
      await generateNative('mm');
      const h = harness({
        hooks: {
          onPrepared: descriptor => {
            h.rec.events.push({ name: 'prepared', descriptor });
            descriptor.bytes.fill(0);
          }
        }
      });
      await h.run('in');
      const doc = JSON.parse(sourceBytes().toString('utf8'));
      expect(doc.residents[files.residentActive].unit).toBe('in');
      for (const { descriptor } of h.rec.events) {
        expect(Object.isFrozen(descriptor)).toBe(true);
        for (const value of Object.values(descriptor)) expect(typeof value).not.toBe('function');
      }
    });

    test('observer records only delegated work: one native buffer write, one temp fsync, one parent fsync, one rename', async () => {
      await generateNative('mm');
      const h = harness();
      await h.run('cm');
      const snap = h.io.snapshot();
      const after = sourceBytes();
      expect(snap.operation).toBe('length_preference');
      expect(snap).toMatchObject({
        tempCreateCalls: 1, writeFileCalls: 1, writeFileBytes: after.length, nativeBufferBytes: after.length,
        tempFsyncCount: 1, parentFsyncCount: 1, renameCalls: 1, sourceReadBytes: initialBytes.length + after.length
      });
      expect(snap.sourceReadCalls).toBeGreaterThan(0);
      expect(h.io.readSourceBytes().equals(after)).toBe(true);
      expect(h.io.snapshot().postNativeReadBytes).toBe(after.length);
      expect(Object.keys(snap).sort()).toEqual(['operation', ...METRIC_KEYS].sort());
      expect(h.metrics.length).toBeGreaterThan(5);
      expect(h.metrics.every((entry, index, all) => index === 0 ||
        METRIC_KEYS.every(key => entry[key] >= all[index - 1][key]))).toBe(true);
      const hashed = h.io.crypto.createHash('sha256').update(Buffer.from('abc')).digest('hex');
      expect(hashed).toBe(crypto.createHash('sha256').update('abc').digest('hex'));
      expect(h.io.snapshot().hashBytes).toBe(3);
    });
  });

  describe('construction and pinned identity', () => {
    async function ready() {
      await generateNative('mm');
      return { sourcePath, retainedPath, ...identity, ...recorder().hooks };
    }

    test('requires every private hook and an options object', async () => {
      const base = await ready();
      expect(() => createLengthPreferenceFsAdapter()).toThrow(TypeError);
      for (const name of Object.keys(recorder().hooks)) {
        expect(() => createLengthPreferenceFsAdapter({ ...base, [name]: undefined })).toThrow(TypeError);
      }
      expect(Object.isFrozen(createLengthPreferenceFsAdapter(base))).toBe(true);
    });

    test.each([
      ['relative source', o => ({ ...o, sourcePath: 'care/x.json' }), 'SOURCE_NOT_CANONICAL'],
      ['non canonical source', o => ({ ...o, sourcePath: `${o.sourcePath}/../${NAME}` }), 'SOURCE_NOT_CANONICAL'],
      ['non canonical retained', o => ({ ...o, retainedPath: `${o.retainedPath}/.` }), 'RETAINED_NOT_CANONICAL'],
      ['same names', o => ({ ...o, retainedPath: o.sourcePath }), 'SOURCE_RETAINED_SAME_PATH'],
      ['parent not source dirname', o => ({ ...o, parentPath: path.dirname(o.sourcePath) + '-x' }), 'PARENT_NOT_SOURCE_DIRNAME'],
      ['bad dev', o => ({ ...o, expectedDev: 12 }), 'EXPECTED_IDENTITY_INVALID'],
      ['wrong ino', o => ({ ...o, expectedIno: '1' }), 'PAIR_IDENTITY_MISMATCH'],
      ['wrong parent ino', o => ({ ...o, expectedParentIno: '1' }), 'PARENT_IDENTITY_MISMATCH'],
      ['incomplete parent identity', o => ({ ...o, expectedParentDev: undefined }), 'EXPECTED_PARENT_IDENTITY_INCOMPLETE']
    ])('refuses %s', async (_label, mutate, reason) => {
      const base = await ready();
      expect(caught(() => createLengthPreferenceFsAdapter(mutate(base)))).toMatchObject({ code: MISMATCH, reason });
    });

    test('refuses a missing retained name, an unlinked source, a wrong mode and a different retained inode', async () => {
      const base = await ready();
      fs.unlinkSync(retainedPath);
      expect(caught(() => createLengthPreferenceFsAdapter(base))).toMatchObject({ reason: 'FILE_MISSING' });
      expect(caught(() => createLengthPreferenceFsAdapter(base))).toMatchObject({ code: MISMATCH });
      fs.writeFileSync(retainedPath, 'other', { mode: 0o600 });
      expect(caught(() => createLengthPreferenceFsAdapter(base))).toMatchObject({ reason: 'PAIR_INODE_MISMATCH' });
      fs.unlinkSync(retainedPath);
      fs.linkSync(sourcePath, retainedPath);
      fs.chmodSync(sourcePath, 0o644);
      expect(caught(() => createLengthPreferenceFsAdapter(base))).toMatchObject({ reason: 'MODE_MISMATCH' });
      fs.chmodSync(sourcePath, 0o600);
      fs.linkSync(sourcePath, path.join(root, 'third-link'));
      expect(caught(() => createLengthPreferenceFsAdapter(base))).toMatchObject({ reason: 'PAIR_NLINK_MISMATCH' });
    });

    test('refuses symlink ancestors, a symlinked parent and a non private parent', async () => {
      const base = await ready();
      const linked = path.join(root, 'linked-files');
      fs.symlinkSync(path.join(root, 'files'), linked);
      const viaLink = {
        ...base,
        sourcePath: path.join(linked, 'N', TID, 'care', NAME)
      };
      expect(caught(() => createLengthPreferenceFsAdapter(viaLink))).toMatchObject({ reason: 'SYMLINK_ANCESTOR' });
      fs.chmodSync(careDir, 0o755);
      expect(caught(() => createLengthPreferenceFsAdapter(base))).toMatchObject({ reason: 'DIR_MODE_MISMATCH' });
    });

    test('derives the parent from the source dirname when no explicit parent is supplied', async () => {
      const base = await ready();
      const { expectedParentDev, expectedParentIno, ...derived } = base;
      expect(Object.isFrozen(createLengthPreferenceFsAdapter(derived))).toBe(true);
    });
  });

  describe('allowlisted facade surface', () => {
    test('exposes no unsupported mutation entrypoint, promises or proxy escape', async () => {
      await generateNative('mm');
      const { adapter } = harness();
      for (const name of ['writeSync', 'appendFileSync', 'truncateSync', 'ftruncateSync', 'linkSync', 'symlinkSync',
        'chmodSync', 'copyFileSync', 'cpSync', 'rmSync', 'mkdirSync', 'readFileSync', 'createWriteStream']) {
        const err = caught(() => adapter[name](sourcePath, 'x'));
        expect(err).toMatchObject({ code: MISMATCH });
      }
      expect(caught(() => adapter.promises)).toMatchObject({ code: MISMATCH });
      expect(caught(() => adapter.assertPreferenceAllocation())).toMatchObject({ reason: 'OPERATION_POISONED' });
      assertOriginalPairIntact();
    });

    test('reports nlink 1 only for the authenticated source; retained and other names are refused', async () => {
      await generateNative('mm');
      const { adapter } = harness();
      expect(fs.lstatSync(sourcePath).nlink).toBe(2);
      expect(adapter.lstatSync(sourcePath).nlink).toBe(1);
      expect(adapter.statSync(sourcePath, { bigint: true }).nlink).toBe(1n);
      expect(fs.lstatSync(sourcePath).nlink).toBe(2);
      expect(caught(() => adapter.lstatSync(retainedPath))).toMatchObject({ reason: 'LSTAT_TARGET_REFUSED' });
      const fresh = harness().adapter;
      expect(caught(() => fresh.statSync(path.join(careDir, 'other.json')))).toMatchObject({ reason: 'STAT_TARGET_REFUSED' });
      expect(big(retainedPath).nlink).toBe(2n);
    });

    test.each([
      ['O_TRUNC write', () => C.O_WRONLY | C.O_TRUNC, () => sourcePath],
      ['O_RDONLY|O_TRUNC', () => C.O_RDONLY | C.O_TRUNC, () => sourcePath],
      ['append write', () => C.O_WRONLY | C.O_APPEND, () => sourcePath],
      ['read-write', () => C.O_RDWR, () => sourcePath],
      ['string w flag', () => 'w', () => sourcePath],
      ['create source', () => C.O_CREAT | C.O_WRONLY, () => sourcePath],
      ['retained read', () => READ_FLAGS, () => retainedPath],
      ['retained write', () => C.O_WRONLY | C.O_APPEND, () => retainedPath]
    ])('refuses direct destination open: %s', async (_label, flags, target) => {
      await generateNative('mm');
      const { adapter } = harness();
      expect(caught(() => adapter.openSync(target(), flags()))).toMatchObject({ code: MISMATCH });
      assertOriginalPairIntact();
    });

    test('refuses writes, stats and reads on untracked, reused and closed descriptors without touching the source', async () => {
      await generateNative('mm');
      const { adapter } = harness();
      const rawFd = fs.openSync(sourcePath, 'r+');
      try {
        expect(caught(() => adapter.writeFileSync(rawFd, 'attack', 'utf8'))).toMatchObject({ reason: 'UNTRACKED_PAIR_WRITE' });
        for (const [method, args, reason] of [
          ['fstatSync', [rawFd], 'UNTRACKED_FSTAT_REFUSED'],
          ['readSync', [rawFd, Buffer.alloc(4), 0, 4, 0], 'UNTRACKED_READ_REFUSED'],
          ['fsyncSync', [rawFd], 'FSYNC_TARGET_REFUSED'],
          ['closeSync', [rawFd], 'UNTRACKED_CLOSE_REFUSED']
        ]) expect(caught(() => harness().adapter[method](...args))).toMatchObject({ reason });
      } finally { fs.closeSync(rawFd); }
      assertOriginalPairIntact();

      const second = harness().adapter;
      const fd = second.openSync(sourcePath, READ_FLAGS);
      expect(second.fstatSync(fd).nlink).toBe(1);
      second.closeSync(fd);
      expect(caught(() => second.readSync(fd, Buffer.alloc(4), 0, 4, 0))).toMatchObject({ reason: 'UNTRACKED_READ_REFUSED' });
      expect(caught(() => second.writeFileSync(fd, 'x', 'utf8'))).toMatchObject({ code: MISMATCH });
      assertOriginalPairIntact();
    });

    test('refuses forged proc directories, foreign parents, bad temp names, modes and flags before any host create', async () => {
      await generateNative('mm');
      const { adapter, rec } = harness();
      const tmpName = `${NAME}.${process.pid}.1.0123456789abcdef.tmp`;
      const rawDir = fs.openSync(careDir, 'r');
      try {
        expect(caught(() => adapter.openSync(`/proc/self/fd/${rawDir}/${tmpName}`, TEMP_FLAGS, 0o600)))
          .toMatchObject({ reason: 'PROC_DIR_UNTRACKED' });
      } finally { fs.closeSync(rawDir); }

      const fresh = harness();
      const dirFd = fresh.adapter.openSync(careDir, DIR_FLAGS);
      const proc = leaf => `/proc/self/fd/${dirFd}/${leaf}`;
      expect(caught(() => fresh.adapter.openSync(proc(tmpName), TEMP_FLAGS, 0o644))).toMatchObject({ reason: 'TEMP_MODE_NOT_PRIVATE' });
      const second = harness();
      const dir2 = second.adapter.openSync(careDir, DIR_FLAGS);
      expect(caught(() => second.adapter.openSync(`/proc/self/fd/${dir2}/foo.tmp`, TEMP_FLAGS, 0o600))).toMatchObject({ reason: 'TEMP_NAME_UNSUPPORTED' });
      const third = harness();
      const dir3 = third.adapter.openSync(careDir, DIR_FLAGS);
      expect(caught(() => third.adapter.openSync(`/proc/self/fd/${dir3}/${NAME}`, TEMP_FLAGS, 0o600))).toMatchObject({ reason: 'TEMP_NAME_UNSUPPORTED' });
      const fourth = harness();
      const notes = fourth.adapter.openSync(path.dirname(careDir), DIR_FLAGS);
      expect(caught(() => fourth.adapter.openSync(`/proc/self/fd/${notes}/${tmpName}`, TEMP_FLAGS, 0o600))).toMatchObject({ reason: 'TEMP_OUTSIDE_PARENT' });
      const fifth = harness();
      const dir5 = fifth.adapter.openSync(careDir, DIR_FLAGS);
      expect(caught(() => fifth.adapter.openSync(`/proc/self/fd/${dir5}/${tmpName}`, C.O_CREAT | C.O_WRONLY, 0o600))).toMatchObject({ reason: 'UNSUPPORTED_OPEN_FLAGS' });
      expect(caught(() => harness().adapter.openSync(careDir + '-outside', DIR_FLAGS))).toMatchObject({ reason: 'DIR_OPEN_OUTSIDE_ANCHOR' });
      expect(rec.names()).toEqual([]);
      expect(tempNames()).toEqual([]);
      assertOriginalPairIntact();
    });
  });

  describe('exclusive temp creation, ownership and unconditional cleanup', () => {
    function forceTempName() {
      jest.spyOn(Date, 'now').mockReturnValue(1790000000000);
      jest.spyOn(crypto, 'randomBytes').mockReturnValue(Buffer.from('0123456789abcdef', 'hex'));
      return path.join(careDir, `${NAME}.${process.pid}.1790000000000.0123456789abcdef.tmp`);
    }

    test('EEXIST on a foreign temp cannot own it: native catch-unlink is refused and the foreign bytes survive', async () => {
      await generateNative('mm');
      const temp = forceTempName();
      fs.writeFileSync(temp, 'FOREIGN-BYTES', { mode: 0o600 });
      const foreign = big(temp);
      const h = harness();
      const err = await failure(h.run('cm'));
      expect(err.code).toBe('EEXIST');
      expect(fs.readFileSync(temp, 'utf8')).toBe('FOREIGN-BYTES');
      expect(big(temp).ino).toBe(foreign.ino);
      expect(h.rec.names()).toEqual(['intent']);
      assertOriginalPairIntact();
      expect(await failure(h.run('in'))).toBe(err);
    });

    test('a pre-created symlink at the temp name is never followed or unlinked', async () => {
      await generateNative('mm');
      const temp = forceTempName();
      fs.symlinkSync(retainedPath, temp);
      const h = harness();
      expect((await failure(h.run('cm'))).code).toBe('EEXIST');
      expect(fs.lstatSync(temp).isSymbolicLink()).toBe(true);
      assertOriginalPairIntact();
    });

    test('a hardlink clone of the owned temp refuses the write and cleanup of the substituted name', async () => {
      await generateNative('mm');
      const clone = path.join(root, 'temp-clone');
      const h = harness({
        hooks: {
          onTempCreated: descriptor => { h.rec.events.push({ name: 'tempCreated', descriptor }); fs.linkSync(descriptor.tempPath, clone); }
        }
      });
      const err = await failure(h.run('cm'));
      expect(err).toMatchObject({ code: MISMATCH, reason: 'NLINK_MISMATCH' });
      expect(h.rec.names()).toEqual(['intent', 'tempCreated']);
      expect(tempNames()).toHaveLength(1);
      assertOriginalPairIntact();
    });

    test('a foreign file swapped in at the temp name is not unlinked by catch cleanup', async () => {
      await generateNative('mm');
      const h = harness({
        hooks: {
          onTempCreated: descriptor => {
            h.rec.events.push({ name: 'tempCreated', descriptor });
            fs.unlinkSync(descriptor.tempPath);
            fs.writeFileSync(descriptor.tempPath, 'SWAPPED', { mode: 0o600 });
          }
        }
      });
      const err = await failure(h.run('cm'));
      expect(err).toMatchObject({ code: MISMATCH, reason: 'NLINK_MISMATCH' });
      const [name] = tempNames();
      expect(fs.readFileSync(path.join(careDir, name), 'utf8')).toBe('SWAPPED');
      expect(h.rec.names()).not.toContain('ownedCleanup');
      assertOriginalPairIntact();
    });

    test('a foreign file recreated at the temp name after rename is not touched; the first hook error survives', async () => {
      await generateNative('mm');
      const marker = new Error('hook refused after rename');
      const h = harness({
        hooks: {
          onRenamed: descriptor => {
            fs.writeFileSync(descriptor.tempPath, 'RECREATED', { mode: 0o600 });
            throw marker;
          }
        }
      });
      const err = await failure(h.run('cm'));
      expect(err).toBe(marker);
      expect(err.replacementVisible).toBe(true);
      const [name] = tempNames();
      expect(fs.readFileSync(path.join(careDir, name), 'utf8')).toBe('RECREATED');
      expect(h.rec.names()).not.toContain('ownedCleanup');
      expect(fs.readFileSync(retainedPath).equals(initialBytes)).toBe(true);
    });

    test.each([
      ['onIntent', 'intent', 0],
      ['onTempCreated', 'tempCreated', 1],
      ['onPrepared', 'prepared', 1],
      ['onTempSynced', 'tempSynced', 1]
    ])('hook failure in %s latches the first error and cleans only the owned temp', async (hookName, _event, ownedTemps) => {
      await generateNative('mm');
      const marker = new Error(`${hookName} refused`);
      const h = harness({ hooks: { [hookName]: () => { throw marker; } } });
      expect(await failure(h.run('cm'))).toBe(marker);
      expect(tempNames()).toEqual([]);
      expect(h.rec.names().includes('ownedCleanup')).toBe(ownedTemps === 1);
      expect(await failure(h.run('in'))).toBe(marker);
      assertOriginalPairIntact();
    });

    test('async hooks are refused as a boundary violation', async () => {
      await generateNative('mm');
      const h = harness({ hooks: { onIntent: async () => undefined } });
      expect(await failure(h.run('cm'))).toMatchObject({ code: MISMATCH, reason: 'HOOK_ASYNC_REFUSED' });
      assertOriginalPairIntact();
    });
  });

  describe('failures never compensate the historical source', () => {
    const eio = message => Object.assign(new Error(message), { code: 'EIO' });

    test('a pre-native failure spends the operation and an incomplete success is refused', async () => {
      await generateNative('mm');
      const h = harness();
      const marker = new Error('pre-native refusal');
      await expect(h.adapter.runAnchored(() => Promise.reject(marker))).rejects.toBe(marker);
      await expect(h.run('cm')).rejects.toBe(marker);
      assertOriginalPairIntact();

      const incomplete = harness();
      await expect(incomplete.adapter.runAnchored(() => Promise.resolve())).rejects.toMatchObject({
        code: MISMATCH, reason: 'OPERATION_INCOMPLETE'
      });
      assertOriginalPairIntact();
    });

    test('temp fsync failure removes the owned temp and preserves the original pair', async () => {
      await generateNative('mm');
      const boom = eio('fsync failed');
      const h = harness({ fsOverrides: { fsyncSync: () => { throw boom; } } });
      expect(await failure(h.run('cm'))).toBe(boom);
      expect(tempNames()).toEqual([]);
      expect(h.rec.names()).toEqual(['intent', 'tempCreated', 'prepared', 'ownedCleanup']);
      assertOriginalPairIntact();
    });

    test('rename failure removes the owned temp and preserves the original pair', async () => {
      await generateNative('mm');
      const boom = Object.assign(new Error('rename failed'), { code: 'EXDEV' });
      const h = harness({ fsOverrides: { renameSync: () => { throw boom; } } });
      expect(await failure(h.run('cm'))).toBe(boom);
      expect(tempNames()).toEqual([]);
      assertOriginalPairIntact();
    });

    test('partial host write followed by failure preserves the first error and the original source', async () => {
      await generateNative('mm');
      const boom = eio('partial write');
      let partial = 0;
      const h = harness({
        fsOverrides: {
          writeFileSync: (fd, data) => {
            partial = fs.writeSync(fd, Buffer.from(data), 0, Math.floor(Buffer.from(data).length / 2));
            throw boom;
          }
        }
      });
      expect(await failure(h.run('cm'))).toBe(boom);
      expect(partial).toBeGreaterThan(0);
      expect(tempNames()).toEqual([]);
      assertOriginalPairIntact();
    });

    test('close failure then cleanup failure still reports the first authoritative error', async () => {
      await generateNative('mm');
      const closeBoom = eio('close failed');
      let first = true;
      const h = harness({
        fsOverrides: {
          closeSync: fd => { const link = fs.readlinkSync(`/proc/self/fd/${fd}`); fs.closeSync(fd); if (first && link.includes(`${NAME}.`) && link.endsWith('.tmp')) { first = false; throw closeBoom; } },
          unlinkSync: () => { throw Object.assign(new Error('unlink failed'), { code: 'EPERM' }); }
        }
      });
      const err = await failure(h.run('cm'));
      expect(err).toBe(closeBoom);
      expect(tempNames()).toHaveLength(1);
      assertOriginalPairIntact();
    });

    test('parent fsync failure after rename marks the replacement visible and keeps the new durable source', async () => {
      await generateNative('mm');
      const boom = eio('parent fsync failed');
      let calls = 0;
      const h = harness({ fsOverrides: { fsyncSync: fd => { calls += 1; if (calls === 2) throw boom; return fs.fsyncSync(fd); } } });
      const err = await failure(h.run('cm'));
      expect(err).toBe(boom);
      expect(err.replacementVisible).toBe(true);
      expect(JSON.parse(sourceBytes().toString('utf8')).residents[files.residentActive].unit).toBe('cm');
      expect(big(sourcePath).nlink).toBe(1n);
      expect(big(retainedPath).nlink).toBe(1n);
      expect(fs.readFileSync(retainedPath).equals(initialBytes)).toBe(true);
      expect(h.rec.names()).toEqual(['intent', 'tempCreated', 'prepared', 'tempSynced', 'renamed']);
    });

    test('onParentSynced hook failure is replacement-visible and not recoverable by the same adapter', async () => {
      await generateNative('mm');
      const marker = new Error('parent hook refused');
      const h = harness({ hooks: { onParentSynced: () => { throw marker; } } });
      const err = await failure(h.run('cm'));
      expect(err).toBe(marker);
      expect(err.replacementVisible).toBe(true);
      expect(await failure(h.run('in'))).toBe(marker);
      expect(JSON.parse(sourceBytes().toString('utf8')).residents[files.residentActive].unit).toBe('cm');
    });

    test('a completed adapter refuses any second native write', async () => {
      await generateNative('mm');
      const h = harness();
      await h.run('cm');
      const err = await failure(h.run('in'));
      expect(err).toMatchObject({ code: MISMATCH, reason: 'TEMP_REOPEN' });
      expect(JSON.parse(sourceBytes().toString('utf8')).residents[files.residentActive].unit).toBe('cm');
      expect(tempNames()).toEqual([]);
    });
  });

  describe('name, inode and directory substitution before rename', () => {
    function swapAt(label, action) {
      let done = false;
      return seen => { if (seen === label && !done) { done = true; action(); } };
    }

    test('source replaced by a foreign inode: no rename, foreign bytes preserved, temp cleaned', async () => {
      await generateNative('mm');
      const h = harness({
        boundary: swapAt('rename', () => {
          const swap = path.join(careDir, 'swap.staging');
          fs.writeFileSync(swap, 'FOREIGN-SOURCE', { mode: 0o600 });
          fs.renameSync(swap, sourcePath);
        })
      });
      const err = await failure(h.run('cm'));
      expect(err).toMatchObject({ code: MISMATCH, reason: 'IDENTITY_MISMATCH' });
      expect(sourceBytes().toString('utf8')).toBe('FOREIGN-SOURCE');
      expect(fs.readFileSync(retainedPath).equals(initialBytes)).toBe(true);
      expect(h.rec.names()).not.toContain('renamed');
      expect(tempNames()).toEqual([]);
    });

    test('retained name replaced: the pair is no longer exact and the rename is refused', async () => {
      await generateNative('mm');
      const h = harness({
        boundary: swapAt('rename', () => {
          fs.unlinkSync(retainedPath);
          fs.writeFileSync(retainedPath, 'FOREIGN-RETAINED', { mode: 0o600 });
        })
      });
      expect(await failure(h.run('cm'))).toMatchObject({ code: MISMATCH });
      expect(fs.readFileSync(retainedPath, 'utf8')).toBe('FOREIGN-RETAINED');
      expect(sourceBytes().equals(initialBytes)).toBe(true);
      expect(h.rec.names()).not.toContain('renamed');
    });

    test('care parent directory swapped for a new directory: refused with the original pair preserved elsewhere', async () => {
      await generateNative('mm');
      const moved = `${careDir}.moved`;
      const h = harness({
        boundary: swapAt('rename', () => {
          fs.renameSync(careDir, moved);
          fs.mkdirSync(careDir, { mode: 0o700 });
        })
      });
      const err = await failure(h.run('cm'));
      expect(err).toMatchObject({ code: MISMATCH });
      expect(['ANCESTOR_CHANGED', 'DIR_DESCRIPTOR_DRIFT']).toContain(err.reason);
      expect(fs.readFileSync(path.join(moved, NAME)).equals(initialBytes)).toBe(true);
      expect(fs.readdirSync(careDir)).toEqual([]);
      expect(h.rec.names()).not.toContain('renamed');
    });

    test('boundary denial before rename stops the replacement and the temp is cleaned', async () => {
      await generateNative('mm');
      const denial = new Error('boundary denied');
      const h = harness({ boundary: label => { if (label === 'rename') throw denial; } });
      expect(await failure(h.run('cm'))).toBe(denial);
      expect(tempNames()).toEqual([]);
      assertOriginalPairIntact();
    });
  });

  describe('observer test-only fault seam', () => {
    test('fault arming is NODE_ENV=test only and accepts only named points', () => {
      expect(() => setNativePreferenceIoTestFault({ point: 'nope' })).toThrow(TypeError);
      const previous = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      try {
        expect(() => setNativePreferenceIoTestFault({ point: 'short_write' })).toThrow('test-only');
      } finally { process.env.NODE_ENV = previous; }
      expect(() => createLengthPreferenceNativeIo({ sourcePath: 'relative' })).toThrow(TypeError);
      expect(() => createLengthPreferenceNativeIo({ sourcePath, operation: '' })).toThrow(TypeError);
    });

    test('short_write delegates genuine partial host bytes, then fires at the boundary; the source is preserved', async () => {
      await generateNative('mm');
      const marker = new Error('simulated death boundary');
      let info = null;
      setNativePreferenceIoTestFault({ point: 'short_write', onCrash: (point, details) => { info = { point, ...details }; throw marker; } });
      const h = harness();
      expect(await failure(h.run('cm'))).toBe(marker);
      expect(info.point).toBe('short_write');
      expect(info.bytesWritten).toBeGreaterThan(0);
      expect(info.bytesWritten).toBeLessThan(info.requested);
      expect(h.io.snapshot().writeFileBytes).toBe(info.bytesWritten);
      expect(tempNames()).toEqual([]);
      assertOriginalPairIntact();
    });

    test.each(['before_temp_sync', 'after_temp_sync', 'before_rename', 'after_rename', 'before_parent_sync', 'after_parent_sync'])(
      'named boundary %s fires once at the real delegated phase', async point => {
        await generateNative('mm');
        const marker = new Error(`fault ${point}`);
        const seen = [];
        setNativePreferenceIoTestFault({ point, onCrash: p => { seen.push(p); throw marker; } });
        const h = harness();
        const err = await failure(h.run('cm'));
        expect(err).toBe(marker);
        if (point === 'after_rename') expect(err.replacementVisible).toBe(true);
        expect(seen).toEqual([point]);
        const unit = JSON.parse(sourceBytes().toString('utf8')).residents[files.residentActive].unit;
        expect(unit).toBe(point.includes('rename') && point.startsWith('after') || point.includes('parent') ? 'cm' : 'mm');
      }
    );
  });
});
