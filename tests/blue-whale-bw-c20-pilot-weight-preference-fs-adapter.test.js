'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createCareService, createCareScope } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-bootstrap-care');
const { createPilotFileFixture } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-fixtures');
const {
  createWeightPreferenceFsAdapter
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-weight-preference-fs-adapter');
const {
  runNativeWeightPreference,
  generateInitialNativeWeightPreference
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-file-weight-preference');
const {
  createLengthPreferenceNativeIo, setNativePreferenceIoTestFault, METRIC_KEYS
} = require('../tools/blue-whale/bw-c20-durable-admission/pilot-length-preference-native-io');

const TID = 'pref-unit-terrarium-weight';
const OPERATION_ID = '123e4567-e89b-42d3-a456-000000000b01';
const NAME = 'resident-weight-preferences.json';
const MISMATCH = 'WEIGHT_UNIT_PREFERENCE_ALLOCATION_MISMATCH';
const C = fs.constants;
const DIR_FLAGS = C.O_RDONLY | C.O_DIRECTORY | C.O_NOFOLLOW;
const READ_FLAGS = C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK;
const TEMP_FLAGS = C.O_CREAT | C.O_EXCL | C.O_WRONLY | C.O_NOFOLLOW;
const fixedNow = () => new Date('2026-10-14T12:00:00.000Z');

function createWeightAdapterFixture({ terrariumId = TID } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bw-weight-pref-adapter-')));
  fs.chmodSync(root, 0o700);
  const files = createPilotFileFixture({
    root: path.join(root, 'files'), terrariumId, historyRows: 0, careEnabled: false
  });
  const epoch = files.registry.contexts[terrariumId];
  const scope = createCareScope({ roots: files.roots, terrariumId, errorPrefix: 'WEIGHT' });
  const careDir = path.join(files.roots.N, terrariumId, 'care');
  fs.mkdirSync(careDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(careDir, 0o700);
  const sourcePath = path.join(careDir, NAME);
  const retainedDir = path.join(root, 'retained');
  fs.mkdirSync(retainedDir, { mode: 0o700 });
  const retainedPath = path.join(retainedDir, 'resident-weight-preferences.retained.json');
  let initialBytes = null;
  let identity = null;

  async function generateNativePreference({ residentId, unit = 'g', mutate = null } = {}) {
    if (initialBytes) throw new Error('unit preference fixture already generated');
    const service = createCareService({ fs, scope, now: fixedNow });
    await service.preference({
      request: Object.freeze({ fixture: 'generated-pilot-weight' }),
      query: { terrarium: terrariumId, resident_id: residentId },
      body: { context_epoch: epoch, unit }
    });
    if (mutate) {
      const doc = JSON.parse(fs.readFileSync(sourcePath, 'utf8'));
      mutate(doc);
      fs.writeFileSync(sourcePath, `${JSON.stringify(doc)}\n`, { mode: 0o600 });
    }
    fs.linkSync(sourcePath, retainedPath);
    fs.chmodSync(sourcePath, 0o600);
    initialBytes = fs.readFileSync(sourcePath);
    const stat = fs.lstatSync(sourcePath, { bigint: true });
    const parent = fs.lstatSync(careDir, { bigint: true });
    identity = Object.freeze({
      expectedDev: String(stat.dev), expectedIno: String(stat.ino),
      expectedParentDev: String(parent.dev), expectedParentIno: String(parent.ino)
    });
    return Object.freeze({ initialBytes: Buffer.from(initialBytes), identity });
  }

  function cleanup() {
    files.cleanup();
    fs.rmSync(root, { recursive: true, force: true });
  }

  return {
    root, files, scope, epoch, careDir, sourcePath, retainedPath,
    get initialBytes() { return initialBytes && Buffer.from(initialBytes); },
    get identity() { return identity; }, generateNativePreference, cleanup
  };
}

describe('BW-C20 weight-unit preference fs adapter (unit; not authority, not qualification)', () => {
  let unitFixture;
  let root;
  let files;
  let scope;
  let epoch;
  let careDir;
  let sourcePath;
  let retainedPath;
  let identity;
  let initialBytes;

  const req = unit => ({
    request: Object.freeze({ fixture: 'generated-pilot-weight' }),
    query: { terrarium: TID, resident_id: files.residentActive },
    body: { context_epoch: epoch, unit }
  });
  const big = target => fs.lstatSync(target, { bigint: true });

  async function generateNative(unit = 'g', mutate = null) {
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
    const io = createLengthPreferenceNativeIo({ sourcePath, operation: 'weight_unit_preference', fsImpl: baseFs, onMetrics: snap => metrics.push(snap) });
    const adapter = createWeightPreferenceFsAdapter({
      sourcePath, retainedPath, ...identity, fsImpl: io.fs, ...rec.hooks, ...hooks, ...options
    });
    const service = createCareService({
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
    unitFixture = createWeightAdapterFixture({ terrariumId: TID });
    ({ root, files, scope, epoch, careDir, sourcePath, retainedPath } = unitFixture);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    setNativePreferenceIoTestFault({ point: null });
    unitFixture?.cleanup();
  });

  describe('genuine native replacement under baseline lock', () => {
    test('updates version-1 weight preference through native writer with new inode and ordered durability hooks', async () => {
      await generateNative('g');
      const before = big(sourcePath);
      const h = harness();
      const result = await h.run('kg');

      expect(result).toEqual({ preferred_unit: 'kg', context_epoch: epoch });
      const after = sourceBytes();
      const doc = JSON.parse(after.toString('utf8'));
      expect(doc.version).toBe(1);
      expect(doc.residents[files.residentActive].unit).toBe('kg');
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

    test('measured delegated I/O counters: exactly 1 writeFileCall, 1 tempFsync, 1 parentFsync, 1 renameCall', async () => {
      await generateNative('g');
      const h = harness();
      await h.run('oz');
      const snap = h.io.snapshot();
      const after = sourceBytes();

      expect(snap.operation).toBe('weight_unit_preference');
      expect(snap).toMatchObject({
        tempCreateCalls: 1,
        writeFileCalls: 1,
        writeFileBytes: after.length,
        nativeBufferBytes: after.length,
        tempFsyncCount: 1,
        parentFsyncCount: 1,
        renameCalls: 1,
        sourceReadBytes: initialBytes.length + after.length
      });
      expect(snap.sourceReadCalls).toBeGreaterThan(0);
      expect(h.io.readSourceBytes().equals(after)).toBe(true);
      expect(h.io.snapshot().postNativeReadBytes).toBe(after.length);
      expect(Object.keys(snap).sort()).toEqual(['operation', ...METRIC_KEYS].sort());
    });
  });

  describe('unit cycling and native target preservation', () => {
    test('cycles units: g -> kg -> oz -> lb -> g through consecutive atomic replacements', async () => {
      await generateNative('g');
      const units = ['kg', 'oz', 'lb', 'g'];

      for (const targetUnit of units) {
        fs.unlinkSync(retainedPath);
        fs.linkSync(sourcePath, retainedPath);

        const currentSource = sourceBytes();
        const currentStat = big(sourcePath);
        const parentStat = big(careDir);

        const currentIdentity = {
          expectedDev: String(currentStat.dev),
          expectedIno: String(currentStat.ino),
          expectedParentDev: String(parentStat.dev),
          expectedParentIno: String(parentStat.ino)
        };

        const rec = recorder();
        const io = createLengthPreferenceNativeIo({ sourcePath, operation: 'weight_unit_preference', fsImpl: fs });
        const adapter = createWeightPreferenceFsAdapter({
          sourcePath, retainedPath, ...currentIdentity, fsImpl: io.fs, ...rec.hooks
        });
        const service = createCareService({
          fs: adapter, lock: (_lock, work) => work(), scope, now: fixedNow, crypto: io.crypto
        });

        const res = await adapter.runAnchored(() => service.preference(req(targetUnit)));
        expect(res).toEqual({ preferred_unit: targetUnit, context_epoch: epoch });

        const after = sourceBytes();
        const doc = JSON.parse(after.toString('utf8'));
        expect(doc.version).toBe(1);
        expect(doc.residents[files.residentActive].unit).toBe(targetUnit);
        expect(after.equals(currentSource)).toBe(false);
      }
    });

    test('preserves valid target and unrelated resident fields verbatim across replacement', async () => {
      await generateNative('g', doc => {
        doc.unrelated_top_level = { tag: 'safekeeping', active: true };
        doc.residents[files.residentActive].target = { lower: '200', unit: 'g', upper: '400' };
        doc.residents[files.residentActive].note = 'target-monitored';
        doc.residents['other-resident'] = { unit: 'oz', target: { lower: '10', unit: 'oz', upper: '20' } };
      });
      const initialSnapshot = sourceBytes();
      const h = harness();
      await h.run('kg');

      const afterDoc = JSON.parse(sourceBytes().toString('utf8'));
      expect(afterDoc.unrelated_top_level).toEqual({ tag: 'safekeeping', active: true });
      expect(afterDoc.residents[files.residentActive].unit).toBe('kg');
      expect(afterDoc.residents[files.residentActive].target).toEqual({ lower: '200', unit: 'g', upper: '400' });
      expect(afterDoc.residents[files.residentActive].note).toBe('target-monitored');
      expect(afterDoc.residents['other-resident']).toEqual({ unit: 'oz', target: { lower: '10', unit: 'oz', upper: '20' } });
      expect(fs.readFileSync(retainedPath).equals(initialBytes)).toBe(true);
    });

    test('refuses document where target lower > upper under validateResidentWeightPreferences', async () => {
      await generateNative('g', doc => {
        doc.residents[files.residentActive].target = { lower: '500', unit: 'g', upper: '200' };
      });
      const h = harness();
      const err = await failure(h.run('kg'));
      expect(err.code).toBe('WEIGHT_PREFERENCE_UNAVAILABLE');
      assertOriginalPairIntact();
    });
  });

  describe('refusals, security invariants, and fault injection', () => {
    async function ready() {
      await generateNative('g');
      return { sourcePath, retainedPath, ...identity, ...recorder().hooks };
    }

    test('refuses non-weight preference target filename', async () => {
      const base = await ready();
      const badSource = path.join(careDir, 'resident-length-preferences.json');
      expect(caught(() => createWeightPreferenceFsAdapter({ ...base, sourcePath: badSource })))
        .toMatchObject({ reason: 'TARGET_FILENAME_UNSUPPORTED' });
    });

    test('refuses missing retained name, unlinked source, and inode drift', async () => {
      const base = await ready();
      fs.unlinkSync(retainedPath);
      expect(caught(() => createWeightPreferenceFsAdapter(base))).toMatchObject({ reason: 'FILE_MISSING' });
      fs.writeFileSync(retainedPath, 'unrelated', { mode: 0o600 });
      expect(caught(() => createWeightPreferenceFsAdapter(base))).toMatchObject({ reason: 'PAIR_INODE_MISMATCH' });
      fs.unlinkSync(retainedPath);
      fs.linkSync(sourcePath, retainedPath);
      fs.chmodSync(sourcePath, 0o644);
      expect(caught(() => createWeightPreferenceFsAdapter(base))).toMatchObject({ reason: 'MODE_MISMATCH' });
      fs.chmodSync(sourcePath, 0o600);
      assertOriginalPairIntact();
    });

    test('refuses unsupported entrypoints and promises access', async () => {
      await generateNative('g');
      const { adapter } = harness();
      for (const name of ['appendFileSync', 'truncateSync', 'linkSync', 'symlinkSync', 'chmodSync', 'rmSync']) {
        expect(caught(() => adapter[name](sourcePath, 'x'))).toMatchObject({ code: MISMATCH });
      }
      expect(caught(() => adapter.promises)).toMatchObject({ code: MISMATCH });
      assertOriginalPairIntact();
    });

    test('refuses direct writes, stats, and reads on untracked or raw descriptors', async () => {
      await generateNative('g');
      const { adapter } = harness();
      const rawFd = fs.openSync(sourcePath, 'r+');
      try {
        expect(caught(() => adapter.writeFileSync(rawFd, 'forged', 'utf8'))).toMatchObject({ reason: 'UNTRACKED_PAIR_WRITE' });
        for (const [method, args, reason] of [
          ['fstatSync', [rawFd], 'UNTRACKED_FSTAT_REFUSED'],
          ['readSync', [rawFd, Buffer.alloc(4), 0, 4, 0], 'UNTRACKED_READ_REFUSED'],
          ['fsyncSync', [rawFd], 'FSYNC_TARGET_REFUSED'],
          ['closeSync', [rawFd], 'UNTRACKED_CLOSE_REFUSED']
        ]) expect(caught(() => harness().adapter[method](...args))).toMatchObject({ reason });
      } finally {
        fs.closeSync(rawFd);
      }
      assertOriginalPairIntact();
    });

    test('cleans up owned temp on short write fault and preserves original pair intact', async () => {
      await generateNative('g');
      setNativePreferenceIoTestFault({
        point: 'short_write',
        onCrash: () => { throw new Error('simulated short write fault'); }
      });
      const h = harness();
      const err = await failure(h.run('kg'));
      expect(err).toBeDefined();
      expect(err.message).toMatch(/simulated short write fault/);
      expect(tempNames()).toEqual([]);
      assertOriginalPairIntact();
    });

    test('cleans up owned temp on before-rename crash and preserves original pair intact', async () => {
      await generateNative('g');
      setNativePreferenceIoTestFault({
        point: 'before_rename',
        onCrash: () => { throw new Error('simulated power loss before rename'); }
      });
      const h = harness();
      const err = await failure(h.run('oz'));
      expect(err.message).toMatch(/simulated power loss before rename/);
      expect(tempNames()).toEqual([]);
      assertOriginalPairIntact();
    });

    test('refuses foreign baseline lock in runNativeWeightPreference', async () => {
      await generateNative('g');
      const h = harness();
      const foreignLock = path.join(root, 'foreign.lock');
      const call = () => runNativeWeightPreference({
        scope,
        adapter: h.adapter,
        nativeIo: h.io,
        lockPath: foreignLock,
        assertPin: () => {},
        request: {
          workflow: 'weight_unit_preference',
          operationId: OPERATION_ID,
          terrariumId: TID,
          residentId: files.residentActive,
          body: { context_epoch: epoch, unit: 'kg' }
        },
        now: fixedNow
      });
      await expect(call()).rejects.toThrow(/foreign baseline lock/);
      assertOriginalPairIntact();
    });
  });

  describe('pre-enrollment generation vs post-enrollment birth refusal', () => {
    test('generateInitialNativeWeightPreference generates initial document on unlinked pre-enrollment root', async () => {
      const cleanRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bw-weight-init-')));
      try {
        const cleanFiles = createPilotFileFixture({
          root: path.join(cleanRoot, 'files'), terrariumId: TID, historyRows: 0, careEnabled: false
        });
        const res = await generateInitialNativeWeightPreference({
          roots: cleanFiles.roots,
          terrariumId: TID,
          residentId: cleanFiles.residentActive,
          unit: 'g',
          now: fixedNow
        });
        expect(res).toEqual({
          preferred_unit: 'g',
          context_epoch: cleanFiles.registry.contexts[TID]
        });
        const createdPath = path.join(cleanFiles.roots.N, TID, 'care', NAME);
        expect(fs.existsSync(createdPath)).toBe(true);
        const doc = JSON.parse(fs.readFileSync(createdPath, 'utf8'));
        expect(doc.version).toBe(1);
        expect(doc.residents[cleanFiles.residentActive].unit).toBe('g');
        cleanFiles.cleanup();
      } finally {
        fs.rmSync(cleanRoot, { recursive: true, force: true });
      }
    });

    test('post-enrollment adapter strictly refuses file birth when source does not pre-exist', async () => {
      const nonExistentPath = path.join(careDir, 'nonexistent-weight.json');
      const base = {
        sourcePath: nonExistentPath,
        retainedPath,
        expectedDev: '1',
        expectedIno: '1',
        ...recorder().hooks
      };
      expect(caught(() => createWeightPreferenceFsAdapter(base))).toMatchObject({
        code: MISMATCH,
        reason: 'TARGET_FILENAME_UNSUPPORTED'
      });
    });
  });
});
