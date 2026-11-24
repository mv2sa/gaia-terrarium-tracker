'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, fork, spawnSync } = require('child_process');
const { createSourceRetentionTestRepository, verifySourceRetentionTestRepository } =
  require('../scripts/delivery/source-history-isolation');
const control = require('../scripts/delivery/source-history-control');
const { createIsolatedSourceHistoryCoordinator } = require('../scripts/delivery/source-history-coordinator');
const adoptionModule = require('../scripts/delivery/source-history-adoption');
const { createSourceJournal } = require('../scripts/delivery/source-journal');
const { acquireSourceSupervisionAdmission, assertSourceSupervisionAdmission, inspectSourceSupervisionCapacity,
  nativePublicationRunway } = require('../scripts/delivery/source-supervision-admission');
const { createSourceSupervisionEvidence, inspectUnboundTerminalEvidence, inspectBoundPrTerminalEvidence } =
  require('../scripts/delivery/source-supervision-evidence');
const { createSupervision } = require('../scripts/local-ci/delivery-supervision');
const { waitForChildClose, waitForChildMessage } = require('./helpers/delivery-waits');
const { recordedUnbound } = require('./helpers/source-supervision-retirement-fixture');
const { recordedHistoryOperation, recordedHistoryUnbound, recordedLegacyHistoryOperation } = require('./helpers/source-history-native-fixture');
const { NATIVE_LIMIT } = require('./helpers/source-history-capacity-pressure');

const LEGACY_NATIVE_LIMIT = 256;

function addCountOnlyRecords(nativeRoot, count) {
  for (let i = 0; i < count; i++) {
    fs.mkdirSync(path.join(nativeRoot, `f${i.toString(16).padStart(31, '0')}`), { mode: 0o700 });
  }
}

function digestTree(root) {
  const hash = crypto.createHash('sha256');
  function visit(directory) {
    for (const name of fs.readdirSync(directory).sort()) {
      const file = path.join(directory, name), stat = fs.lstatSync(file);
      hash.update(path.relative(root, file));
      if (stat.isDirectory()) visit(file);
      else if (stat.isFile()) hash.update(fs.readFileSync(file));
      else hash.update(`${stat.mode}:${stat.ino}`);
    }
  }
  visit(root);
  return hash.digest('hex');
}

function inventory(root) {
  const result = new Map();
  const add = (file, name) => {
    const stat = fs.lstatSync(file);
    result.set(name, { dev: stat.dev, ino: stat.ino, mode: stat.mode, bytes: stat.isFile() ? fs.readFileSync(file) : null });
  };
  function visit(directory) {
    for (const name of fs.readdirSync(directory).sort()) {
      const file = path.join(directory, name), stat = fs.lstatSync(file);
      add(file, path.relative(root, file));
      if (stat.isDirectory()) visit(file);
    }
  }
  add(root, '.');
  visit(root);
  return result;
}

function expectInventoryUnchanged(before, after) {
  expect([...after.keys()]).toEqual([...before.keys()]);
  for (const [name, entry] of before) {
    expect(after.get(name).dev).toBe(entry.dev);
    expect(after.get(name).ino).toBe(entry.ino);
    expect(after.get(name).mode).toBe(entry.mode);
    expect(after.get(name).bytes).toEqual(entry.bytes);
  }
}

const createAdoption = control.createIsolatedSourceHistoryAdoption;

// A fresh open file description on the branded common inode. Only an actual
// kernel lock conflict returns 75; the probe never waits or writes a file.
function commonLockProbe(repository, mode = '--shared') {
  const common = verifySourceRetentionTestRepository(repository);
  const { dev, ino } = fs.lstatSync(common);
  return () => {
    const fd = fs.openSync(common, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try {
      expect(fs.fstatSync(fd)).toMatchObject({ dev, ino });
      return spawnSync('/usr/bin/flock', [mode, '--nonblock', '--conflict-exit-code', '75', '3'],
        { cwd: repository.cwd, stdio: ['ignore', 'ignore', 'ignore', fd], timeout: 2000 }).status;
    } finally { fs.closeSync(fd); }
  };
}

function expectTransitionBlocked(repository, publish) {
  const { common, cwd } = repository, before = inventory(common);
  const fd = fs.openSync(common, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    execFileSync('/usr/bin/flock', ['--shared', '--nonblock', '3'],
      { cwd, stdio: ['ignore', 'ignore', 'ignore', fd], timeout: 2000 });
    expect(publish).toThrow();
    expect(control.assertSourceHistoryIdle(common)).toBeNull();
    expectInventoryUnchanged(before, inventory(common));
  } finally { fs.closeSync(fd); }
}

function seedSettledMerge(journal, operationId) {
  const pin = { repo: 'fixture/history', head: 'b'.repeat(40), tree: 'c'.repeat(40), branch: 'fixture-release',
    base: 'master', baseOid: 'd'.repeat(40) };
  const row = journal.begin('merge', pin, 7, operationId,
    { runId: 'adoption-fixture', fingerprint: 'adoption-fixture', candidateTree: pin.tree, comparisonBase: pin.baseOid });
  row.finish('rejected');
  expect(row.close().lockState).toBe('released');
}

describe('isolated source-history adoption', () => {
  jest.setTimeout(90000);
  let repository;
  beforeAll(() => expect(createAdoption).toEqual(expect.any(Function)));
  afterEach(() => repository?.cleanup());

  test('source admission holds the common lock from pristine eligibility through durable writer ownership', () => {
    repository = createSourceRetentionTestRepository();
    const { common, cwd } = repository, id = 'a'.repeat(32);
    const admission = path.join(common, 'delivery-supervision-admission-v1');
    const writer = path.join(admission, 'writers', id), owner = path.join(writer, 'owner.json');
    const acquire = () => acquireSourceSupervisionAdmission(cwd, 'source', id);
    expect(control.proposeSourceHistoryId(common, 'request')).toBeNull();
    expect(fs.existsSync(admission)).toBe(false);
    const pristineChange = fs.lstatSync(common, { bigint: true }).ctimeNs;
    expectTransitionBlocked(repository, acquire);
    // Even transient creation/removal of a store in this pristine common directory changes its ctime.
    expect(fs.lstatSync(common, { bigint: true }).ctimeNs).toBe(pristineChange);

    const probe = commonLockProbe(repository), samples = [];
    const sample = phase => samples.push([phase, probe()]);
    const anchor = path.join(common, control.SOURCE_HISTORY_ADOPTION);
    const lstat = fs.lstatSync, open = fs.openSync, sync = fs.fsyncSync;
    const epoch = jest.spyOn(fs, 'lstatSync').mockImplementation((file, ...args) => {
      if (file === anchor) sample('epoch eligibility');
      return lstat(file, ...args);
    });
    const exclusiveCreate = fs.constants.O_EXCL | fs.constants.O_CREAT;
    let ownerStat, writerStat;
    const opened = jest.spyOn(fs, 'openSync').mockImplementation((file, flags, ...args) => {
      const fd = open(file, flags, ...args);
      if (file === owner && (flags & exclusiveCreate) === exclusiveCreate) {
        ownerStat = fs.fstatSync(fd); writerStat = fs.lstatSync(writer);
        sample('owner created');
      }
      return fd;
    });
    const synced = jest.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
      const result = sync(fd);
      if (ownerStat) {
        const { dev, ino } = fs.fstatSync(fd);
        if (dev === ownerStat.dev && ino === ownerStat.ino) sample('owner fsync');
        if (dev === writerStat.dev && ino === writerStat.ino) sample('writer directory fsync');
      }
      return result;
    });
    let lease;
    try { lease = acquire(); }
    finally { synced.mockRestore(); opened.mockRestore(); epoch.mockRestore(); }
    try {
      expect([...new Set(samples.map(([phase]) => phase))]).toEqual([
        'epoch eligibility', 'owner created', 'owner fsync', 'writer directory fsync'
      ]);
      expect(new Set(samples.map(([, status]) => status))).toEqual(new Set([75]));
      expect(probe()).toBe(0);
      expect(assertSourceSupervisionAdmission(lease, cwd, 'source')).toBe(common);
      expect(inspectSourceSupervisionCapacity(cwd, id)).toMatchObject({ live: 0, pending: 1 });
      const held = inventory(common);
      expect(() => control.initializeSourceHistoryControl(repository)).toThrow();
      expectInventoryUnchanged(held, inventory(common));
      expect(control.assertSourceHistoryIdle(common)).toBeNull();
      expect(assertSourceSupervisionAdmission(lease, cwd, 'source')).toBe(common);
    } finally { lease.release(); }
    expect(inspectSourceSupervisionCapacity(cwd)).toMatchObject({ live: 0, pending: 0 });
    expect(fs.existsSync(writer)).toBe(false);
    expect(fs.existsSync(path.join(admission, 'registration'))).toBe(false);
    expect(fs.existsSync(path.join(common, 'delivery-supervision-v1', id))).toBe(false);
  });

  test('first initialization admits the newly proposed v2 request without publishing a stale legacy marker', async () => {
    repository = createSourceRetentionTestRepository();
    const { common, cwd } = repository, legacy = 'a'.repeat(32);
    expect(control.proposeSourceHistoryId(common, 'request')).toBeNull();
    const epoch = control.initializeSourceHistoryControl(repository);
    const requestId = control.proposeSourceHistoryId(common, 'request');
    const operationId = control.proposeSourceHistoryId(common, 'operation');
    expect(requestId).toBe(`${epoch.prefixes.request}${'0'.repeat(15)}1`);
    expect(operationId).toBe(`${epoch.prefixes.operation}${'0'.repeat(15)}1`);
    expect(requestId).not.toBe(legacy);
    const before = inventory(common);
    expect(() => acquireSourceSupervisionAdmission(cwd, 'source', legacy)).toThrow();
    expectInventoryUnchanged(before, inventory(common));

    expect(await recordedHistoryOperation(repository, 'pr')).toMatchObject({
      requestId, operationId, result: { ok: true, created: true }
    });
    expect(createSourceJournal({ cwd, commonDir: common }).read(operationId))
      .toMatchObject({ kind: 'pr', requestIdentity: requestId, outcome: 'verified' });
    expect(inspectSourceSupervisionCapacity(cwd)).toEqual({ limit: NATIVE_LIMIT, live: 1, pending: 0 });
    expect(fs.readdirSync(path.join(common, 'delivery-supervision-v1'))).toEqual([requestId]);
    const admission = path.join(common, 'delivery-supervision-admission-v1');
    expect(fs.existsSync(path.join(admission, 'writers', legacy))).toBe(false);
    expect(fs.existsSync(path.join(admission, 'registration'))).toBe(false);
  });

  test('a pre-adoption direct runway checker is read-only and refuses the published epoch', async () => {
    repository = createSourceRetentionTestRepository();
    const { cwd, common } = repository, prospective = 'b'.repeat(32);
    await recordedUnbound(cwd, 'a'.repeat(32));
    seedSettledMerge(createSourceJournal({ cwd, commonDir: common }), 'e'.repeat(32));
    const native = path.join(common, 'delivery-supervision-v1'), journal = path.join(common, 'delivery-source-v1');
    const nativeBefore = inventory(native), journalBefore = inventory(journal);
    const capacity = inspectSourceSupervisionCapacity(cwd);
    expect(capacity).toEqual({ limit: NATIVE_LIMIT, live: 1, pending: 0 });
    expect(control.assertSourceHistoryIdle(common)).toBeNull();
    const retained = nativePublicationRunway(common, prospective);
    // Leave the retained checker unused so a one-shot refusal cannot explain the result.
    expect(nativePublicationRunway(common, prospective)()).toBe(NATIVE_LIMIT - 1);
    const adoption = createAdoption(repository);
    const published = adoption.apply(adoption.plan());
    expect(control.assertSourceHistoryIdle(common)).toMatchObject({ prefixes: published.prefixes });
    const history = path.join(common, control.SOURCE_HISTORY_ROOT), historyBefore = inventory(history);
    const next = control.proposeSourceHistoryId(common, 'request');
    expect(next).toBe(`${published.prefixes.request}${'0'.repeat(15)}1`);
    expect(next).not.toBe(prospective);
    expect(inspectSourceSupervisionCapacity(cwd)).toEqual(capacity);

    expect(retained).toThrow();
    expect(fs.existsSync(path.join(native, prospective))).toBe(false);
    expectInventoryUnchanged(historyBefore, inventory(history));
    expectInventoryUnchanged(nativeBefore, inventory(native));
    expectInventoryUnchanged(journalBefore, inventory(journal));

    // Only now deliberately claim the new epoch's proposed ID using the supported fixture.
    expect(await recordedHistoryUnbound(repository)).toMatchObject({ requestId: next, result: { ok: true, cleanup: 'confirmed' } });
    expect(fs.existsSync(path.join(native, prospective))).toBe(false);
  });

  test.each(['populated adoption', 'empty initialization'])('%s holds the original common lock through durable publication', async mode => {
    repository = createSourceRetentionTestRepository();
    const { cwd, common } = repository, id = 'a'.repeat(32);
    const history = path.join(common, control.SOURCE_HISTORY_ROOT), marker = path.join(common, control.SOURCE_HISTORY_ADOPTION);
    const member = path.join(common, 'delivery-supervision-v1', id);
    const populated = mode === 'populated adoption';
    if (populated) {
      await recordedUnbound(cwd, id);
      seedSettledMerge(createSourceJournal({ cwd, commonDir: common }), 'e'.repeat(32));
    }
    const preparePublish = () => {
      if (!populated) return () => control.initializeSourceHistoryControl(repository);
      const adoption = createAdoption(repository), plan = adoption.plan();
      return () => adoption.apply(plan);
    };
    expectTransitionBlocked(repository, preparePublish());
    const publish = preparePublish();
    const commonStat = fs.lstatSync(common), probe = commonLockProbe(repository);
    expect(probe()).toBe(0);
    const samples = [];
    const sample = phase => samples.push([phase, probe()]);
    const sampled = phase => samples.some(([name]) => name === phase);
    const openDir = fs.opendirSync, mkdir = fs.mkdirSync, sync = fs.fsyncSync;
    const dirSpy = jest.spyOn(fs, 'opendirSync').mockImplementation((dir, ...args) => {
      if (dir === member) sample('final member inventory');
      return openDir(dir, ...args);
    });
    const mkdirSpy = jest.spyOn(fs, 'mkdirSync').mockImplementation((dir, ...args) => {
      if (dir === history) sample('first history mkdir');
      return mkdir(dir, ...args);
    });
    const syncSpy = jest.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
      const result = sync(fd), stat = fs.fstatSync(fd);
      if (!sampled('anchor fsync')) {
        const anchor = fs.lstatSync(marker, { throwIfNoEntry: false });
        if (anchor && stat.dev === anchor.dev && stat.ino === anchor.ino) sample('anchor fsync');
      } else if (!sampled('parent fsync') && stat.dev === commonStat.dev && stat.ino === commonStat.ino) {
        sample('parent fsync');
      }
      return result;
    });
    let published;
    try { published = publish(); }
    finally { syncSpy.mockRestore(); mkdirSpy.mockRestore(); dirSpy.mockRestore(); }
    const firstWrite = samples.findIndex(([name]) => name === 'first history mkdir');
    if (populated) expect(samples[firstWrite - 1]).toEqual(['final member inventory', 75]);
    else expect(firstWrite).toBe(0);
    expect(samples.slice(firstWrite)).toEqual([['first history mkdir', 75], ['anchor fsync', 75], ['parent fsync', 75]]);
    expect(control.assertSourceHistoryIdle(common)).toMatchObject({ prefixes: published.prefixes });
    expect(probe()).toBe(0);
  });

  test('a normal direct first publication holds the original common lock before both native mkdirs', async () => {
    repository = createSourceRetentionTestRepository();
    const { common, cwd } = repository, requestId = 'a'.repeat(32);
    const native = path.join(common, 'delivery-supervision-v1'), request = path.join(native, requestId);
    const probe = commonLockProbe(repository, '--exclusive');
    expect(probe()).toBe(0);
    const recorder = createSourceSupervisionEvidence({ cwd, requestId });
    let worker, closed;
    const supervisor = await createSupervision({ requestId, rootPid: () => worker?.pid, onObservation: recorder.onObservation });
    const mkdir = fs.mkdirSync, samples = [];
    const spy = jest.spyOn(fs, 'mkdirSync').mockImplementation((dir, ...args) => {
      if (dir === native || dir === request) samples.push([dir, probe()]);
      return mkdir(dir, ...args);
    });
    try {
      // The existing helper is just the registering worker; recorder and probes
      // both run here. No observation replay, competing writer, or child hooks.
      worker = fork(require.resolve('./helpers/source-supervision-retirement-fixture'), ['register'], {
        cwd, detached: true, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', TMPDIR: path.dirname(cwd) },
        execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc']
      });
      closed = waitForChildClose(worker);
      closed.catch(() => {});
      const ack = waitForChildMessage(worker);
      worker.send(supervisor.control);
      expect(await ack).toEqual({ registered: true });
      expect(samples).toEqual([[native, 75], [request, 75]]);
      expect(JSON.parse(fs.readFileSync(path.join(request, 'registry.json'), 'utf8'))).toMatchObject({
        requestId, owner: { pid: worker.pid }
      });
      expect(probe()).toBe(0);
    } finally {
      spy.mockRestore();
      try { await supervisor.terminate(); }
      finally {
        await supervisor.close();
        if (worker && worker.exitCode === null && worker.signalCode === null) worker.kill('SIGTERM');
        if (closed) await closed;
      }
    }
  });

  test('adopts full native capacity without changing legacy history or releasing capacity', async () => {
    repository = createSourceRetentionTestRepository();
    expect(verifySourceRetentionTestRepository(repository)).toBe(repository.common);
    const { cwd, common } = repository;
    const selectedId = `01${'a'.repeat(30)}`, oldOperation = `02${'e'.repeat(30)}`;
    await recordedUnbound(cwd, selectedId);
    const legacyPr = await recordedLegacyHistoryOperation(repository, 'pr', cwd);
    expect(legacyPr.result).toMatchObject({ ok: true, number: 41, created: true });
    const journal = createSourceJournal({ cwd, commonDir: common });
    seedSettledMerge(journal, oldOperation);
    const boundPrBefore = journal.read(legacyPr.operationId);
    const boundProofBefore = inspectBoundPrTerminalEvidence({
      cwd, requestId: legacyPr.requestId, operationId: legacyPr.operationId
    });

    const nativeRoot = path.join(common, 'delivery-supervision-v1');
    addCountOnlyRecords(nativeRoot, NATIVE_LIMIT - 2);
    const beforeNative = inventory(nativeRoot);
    const journalRoot = path.join(common, 'delivery-source-v1');
    const beforeJournal = inventory(journalRoot);
    const beforeControl = inspectSourceSupervisionCapacity(cwd);
    expect(beforeControl.limit - beforeControl.live - beforeControl.pending).toBe(0);
    expect(beforeControl.live).toBe(NATIVE_LIMIT);
    const controlRoot = path.join(common, control.SOURCE_HISTORY_ROOT);
    const beforeProof = inspectUnboundTerminalEvidence(cwd, selectedId);

    expect(() => control.initializeSourceHistoryControl(repository)).toThrow();
    const adoption = createAdoption(repository);
    const plan = adoption.plan();
    expect(fs.existsSync(controlRoot)).toBe(false);
    expect(fs.existsSync(path.join(common, control.SOURCE_HISTORY_ADOPTION))).toBe(false);
    expectInventoryUnchanged(beforeNative, inventory(nativeRoot));
    expectInventoryUnchanged(beforeJournal, inventory(journalRoot));

    expect(control.proposeSourceHistoryId(common, 'request')).toBeNull();
    expect(control.proposeSourceHistoryId(common, 'operation')).toBeNull();

    expect(adoption.apply(plan)).toBeDefined();
    const afterControl = inspectSourceSupervisionCapacity(cwd);
    expect(afterControl.limit - afterControl.live - afterControl.pending).toBe(0);
    expect(afterControl.live).toBe(NATIVE_LIMIT);
    expectInventoryUnchanged(beforeNative, inventory(nativeRoot));
    expectInventoryUnchanged(beforeJournal, inventory(journalRoot));
    expect(inspectUnboundTerminalEvidence(cwd, selectedId)).toEqual(beforeProof);
    expect(journal.read(legacyPr.operationId)).toEqual(boundPrBefore);
    expect(inspectBoundPrTerminalEvidence({ cwd, requestId: legacyPr.requestId, operationId: legacyPr.operationId }))
      .toEqual(boundProofBefore);
    const metadata = control.assertSourceHistoryIdle(common);
    expect(metadata).toMatchObject({ retentionDays: 90, prefixes: { request: expect.any(String), operation: expect.any(String) } });
    const { request, operation } = metadata.prefixes;
    expect(request).toMatch(/^01[0-9a-f]{14}$/);
    expect(operation).toMatch(/^02[0-9a-f]{14}$/);
    const ids = [oldOperation, ...beforeNative.keys()].filter(id => /^[a-f0-9]{32}$/.test(id));
    expect(ids.every(id => !id.startsWith(request) && !id.startsWith(operation))).toBe(true);
    expect(control.proposeSourceHistoryId(common, 'request')).toBe(`${request}${'0'.repeat(15)}1`);
    expect(control.proposeSourceHistoryId(common, 'operation')).toBe(`${operation}${'0'.repeat(15)}1`);
  });

  test.each(['native', 'journal'])('rejects plan drift in %s input before creating adoption state', async kind => {
    repository = createSourceRetentionTestRepository();
    const { cwd, common } = repository;
    await recordedUnbound(cwd, 'a'.repeat(32));
    const journal = createSourceJournal({ cwd, commonDir: common });
    seedSettledMerge(journal, 'e'.repeat(32));
    const adoption = createAdoption(repository);
    const plan = adoption.plan();
    if (kind === 'native') fs.mkdirSync(path.join(common, 'delivery-supervision-v1', 'b'.repeat(32)), { mode: 0o700 });
    else seedSettledMerge(journal, 'f'.repeat(32));
    const nativeBefore = inventory(path.join(common, 'delivery-supervision-v1'));
    const journalBefore = inventory(path.join(common, 'delivery-source-v1'));
    expect(() => adoption.apply(plan)).toThrow();
    expect(fs.existsSync(path.join(common, control.SOURCE_HISTORY_ROOT))).toBe(false);
    expect(fs.existsSync(path.join(common, control.SOURCE_HISTORY_ADOPTION))).toBe(false);
    expectInventoryUnchanged(nativeBefore, inventory(path.join(common, 'delivery-supervision-v1')));
    expectInventoryUnchanged(journalBefore, inventory(path.join(common, 'delivery-source-v1')));
    expect(adoption.apply(adoption.plan())).toBeDefined();
  });

  test('refuses malformed relay state without moving legacy records', async () => {
    repository = createSourceRetentionTestRepository();
    await recordedUnbound(repository.cwd, 'a'.repeat(32));
    const root = path.join(repository.common, 'delivery-source-v1');
    fs.mkdirSync(root, { mode: 0o700 });
    fs.writeFileSync(path.join(root, 'malformed'), '{', { mode: 0o600 });
    const beforeNative = inventory(path.join(repository.common, 'delivery-supervision-v1'));
    const beforeJournal = inventory(root);
    expect(() => createAdoption(repository).plan()).toThrow();
    expectInventoryUnchanged(beforeNative, inventory(path.join(repository.common, 'delivery-supervision-v1')));
    expectInventoryUnchanged(beforeJournal, inventory(root));
  });

  test('rejects a fake brand and leaves its records untouched', async () => {
    repository = createSourceRetentionTestRepository();
    await recordedUnbound(repository.cwd, 'a'.repeat(32));
    const before = digestTree(path.join(repository.common, 'delivery-supervision-v1'));
    expect(() => createAdoption({ ...repository }).plan()).toThrow();
    expect(digestTree(path.join(repository.common, 'delivery-supervision-v1'))).toBe(before);
  });

  test('refuses valid native evidence when the default journal store is missing', async () => {
    repository = createSourceRetentionTestRepository();
    await recordedUnbound(repository.cwd, 'a'.repeat(32));
    const nativeRoot = path.join(repository.common, 'delivery-supervision-v1');
    const beforeNative = inventory(nativeRoot);
    const journalRoot = path.join(repository.common, 'delivery-source-v1');
    expect(fs.existsSync(journalRoot)).toBe(false);
    expect(() => createAdoption(repository).plan()).toThrow();
    expect(fs.existsSync(journalRoot)).toBe(false);
    expect(fs.existsSync(path.join(repository.common, control.SOURCE_HISTORY_ROOT))).toBe(false);
    expectInventoryUnchanged(beforeNative, inventory(nativeRoot));
  });

  test('marker creation failure leaves partial control unadopted and fresh readers fail closed', async () => {
    repository = createSourceRetentionTestRepository();
    await recordedUnbound(repository.cwd, 'a'.repeat(32));
    const journal = createSourceJournal({ cwd: repository.cwd, commonDir: repository.common });
    seedSettledMerge(journal, 'e'.repeat(32));
    const adoption = createAdoption(repository), plan = adoption.plan();
    const nativeRoot = path.join(repository.common, 'delivery-supervision-v1');
    const journalRoot = path.join(repository.common, 'delivery-source-v1');
    const beforeNative = inventory(nativeRoot), beforeJournal = inventory(journalRoot);
    const root = path.join(repository.common, control.SOURCE_HISTORY_ROOT);
    const marker = path.join(repository.common, control.SOURCE_HISTORY_ADOPTION);
    const originalOpen = fs.openSync;
    let injected = false;
    try {
      jest.spyOn(fs, 'openSync').mockImplementation((file, ...args) => {
        if (!injected && path.resolve(String(file)) === marker) {
          injected = true;
          throw Object.assign(new Error('isolated adoption marker creation fault'), { code: 'EIO' });
        }
        return originalOpen.call(fs, file, ...args);
      });
      expect(() => adoption.apply(plan)).toThrow();
    } finally {
      jest.restoreAllMocks();
      fs.openSync = originalOpen;
    }
    expect(injected).toBe(true);
    expect(fs.existsSync(root)).toBe(true);
    expect(fs.existsSync(marker)).toBe(false);
    expectInventoryUnchanged(beforeNative, inventory(nativeRoot));
    expectInventoryUnchanged(beforeJournal, inventory(journalRoot));

    const sourceRoot = path.resolve(__dirname, '..', 'scripts', 'delivery');
    const script = `const p=${JSON.stringify(sourceRoot)},c=require('path').join(process.cwd(),'.git');` +
      `if(!require('fs').existsSync(require('path').join(c,'${control.SOURCE_HISTORY_ROOT}'))||` +
      `require('fs').existsSync(require('path').join(c,'${control.SOURCE_HISTORY_ADOPTION}')))process.exit(2);` +
      `const checks=[()=>require(p+'/source-history-control').proposeSourceHistoryId(c,'request'),` +
      `()=>require(p+'/source-supervision-admission').inspectSourceSupervisionCapacity(process.cwd()),` +
      `()=>require(p+'/source-journal').createSourceJournal({cwd:process.cwd()}).capacitySnapshot(),` +
      `()=>require(p+'/source-supervision-admission').acquireSourceSupervisionAdmission(process.cwd(),'source','a'.repeat(32))];` +
      `for(const check of checks){let refused=false;try{check()}catch(_){refused=true}if(!refused)process.exit(3)}`;
    const beforeObserverNative = inventory(nativeRoot), beforeObserverJournal = inventory(journalRoot);
    execFileSync(process.execPath, ['-e', script], { cwd: repository.cwd,
      env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' }, stdio: 'ignore', timeout: 15000 });
    expectInventoryUnchanged(beforeObserverNative, inventory(nativeRoot));
    expectInventoryUnchanged(beforeObserverJournal, inventory(journalRoot));
    expect(fs.existsSync(marker)).toBe(false);
  });

  test('adoption at the former 256-record limit preserves headroom and binds the epoch to the first publisher', async () => {
    repository = createSourceRetentionTestRepository();
    const requestIds = ['a', 'b', 'c', 'd'].map(letter => letter.repeat(32));
    for (const requestId of requestIds) await recordedUnbound(repository.cwd, requestId);
    const journal = createSourceJournal({ cwd: repository.cwd, commonDir: repository.common });
    seedSettledMerge(journal, 'e'.repeat(32));
    const nativeRoot = path.join(repository.common, 'delivery-supervision-v1');
    addCountOnlyRecords(nativeRoot, LEGACY_NATIVE_LIMIT - requestIds.length);
    const beforeCapacity = inspectSourceSupervisionCapacity(repository.cwd);
    expect(beforeCapacity).toMatchObject({ limit: NATIVE_LIMIT, live: LEGACY_NATIVE_LIMIT, pending: 0 });
    expect(beforeCapacity.limit - beforeCapacity.live).toBe(16);
    const nativeBefore = inventory(nativeRoot), journalBefore = inventory(path.join(repository.common, 'delivery-source-v1'));
    const first = control.createIsolatedSourceHistoryAdoption(repository);
    const second = control.createIsolatedSourceHistoryAdoption(repository);
    const firstPlan = first.plan({ legacyRequestIds: requestIds });
    const stalePlan = second.plan({ legacyRequestIds: requestIds });
    expect(fs.existsSync(path.join(repository.common, control.SOURCE_HISTORY_ROOT))).toBe(false);
    expectInventoryUnchanged(nativeBefore, inventory(nativeRoot));
    expectInventoryUnchanged(journalBefore, inventory(path.join(repository.common, 'delivery-source-v1')));

    const published = first.apply(firstPlan);
    expect(published.cohort).toBeDefined();
    expect(() => second.apply(stalePlan)).toThrow();
    expect(inspectSourceSupervisionCapacity(repository.cwd)).toEqual(beforeCapacity);
    expectInventoryUnchanged(nativeBefore, inventory(nativeRoot));
    expectInventoryUnchanged(journalBefore, inventory(path.join(repository.common, 'delivery-source-v1')));

    const coordinator = createIsolatedSourceHistoryCoordinator(repository);
    const archived = coordinator.apply(coordinator.planLegacyArchiveBatch({ cohort: published.cohort }));
    expect(archived).toMatchObject({ state: 'archived', count: 4 });
    for (const requestId of requestIds) expect(fs.existsSync(path.join(nativeRoot, requestId))).toBe(false);
    expect(coordinator.inspectPending()).toEqual({ state: 'none', count: 0 });
    expect(adoptionModule.createIsolatedSourceHistoryAdoption).toBeUndefined();
    expect(Object.keys(adoptionModule).filter(name => /publisher|mint|cohort|factory/i.test(name))).toEqual([]);
  });
});
