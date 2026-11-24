'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const { createSourceRetentionTestRepository } = require('../scripts/delivery/source-history-isolation');
const { initializeSourceHistoryControl, readSourceHistoryGenerationFloor } =
  require('../scripts/delivery/source-history-control');
const { createIsolatedSourceHistoryCoordinator } = require('../scripts/delivery/source-history-coordinator');
const { createSourceJournal } = require('../scripts/delivery/source-journal');
const { observePushLocator } = require('../scripts/delivery/source-push-locator');
const { inspectSourceSupervisionCapacity, acquireSourceSupervisionAdmission } =
  require('../scripts/delivery/source-supervision-admission');
const { recordedHistoryUnbound, recordedHistoryOperation } = require('./helpers/source-history-native-fixture');
const { NATIVE_LIMIT, JOURNAL_LIMIT, seedSourceHistoryPressure } = require('./helpers/source-history-capacity-pressure');
const { operation } = require('../scripts/delivery/cli-process');

const gitEnv = { PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Marcos Santanna', GIT_AUTHOR_EMAIL: '2573094+mv2sa@users.noreply.github.com',
  GIT_COMMITTER_NAME: 'Marcos Santanna', GIT_COMMITTER_EMAIL: '2573094+mv2sa@users.noreply.github.com' };
const id = value => /^[a-f0-9]{32}$/.test(value);

function linkedCheckout(repository) {
  fs.writeFileSync(path.join(repository.cwd, 'seed.txt'), 'isolated history fixture\n', { mode: 0o600 });
  execFileSync('/usr/bin/git', ['add', 'seed.txt'], { cwd: repository.cwd, env: gitEnv, stdio: 'ignore' });
  execFileSync('/usr/bin/git', ['commit', '-m', 'fixture'], { cwd: repository.cwd, env: gitEnv, stdio: 'ignore' });
  const peer = path.join(repository.cwd, 'peer');
  execFileSync('/usr/bin/git', ['worktree', 'add', '-q', '--detach', peer, 'HEAD'],
    { cwd: repository.cwd, env: gitEnv, stdio: 'ignore' });
  return peer;
}

function setup(retentionDays = 1) {
  const repository = createSourceRetentionTestRepository();
  try {
    initializeSourceHistoryControl(repository, { retentionDays });
    fs.mkdirSync(path.join(repository.common, 'delivery-source-v1', 'operations'), { recursive: true, mode: 0o700 });
    return { repository, peer: linkedCheckout(repository) };
  } catch (error) { repository.cleanup(); throw error; }
}

function liveFree(cwd) {
  const value = inspectSourceSupervisionCapacity(cwd);
  return value.limit - value.live - value.pending;
}

function journalFree(cwd) {
  const value = createSourceJournal({ cwd }).capacitySnapshot();
  return value.limit - Math.max(value.operations, value.pending);
}

function assertFreshCapacityRefused(cwd) {
  const sourceRoot = path.resolve(__dirname, '..', 'scripts', 'delivery');
  const script = `const p=${JSON.stringify(sourceRoot)};let a=false,b=false;try{require(p+'/source-journal').createSourceJournal({cwd:process.cwd()}).capacitySnapshot()}catch(_){a=true}try{require(p+'/source-supervision-admission').inspectSourceSupervisionCapacity(process.cwd())}catch(_){b=true}if(!a||!b)process.exit(2)`;
  execFileSync(process.execPath, ['-e', script], { cwd, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
    stdio: 'ignore', timeout: 15000 });
}

describe('isolated source-history end-to-end qualification', () => {
  jest.setTimeout(180000);

  test('archives genuine unbound and bound PR evidence across linked worktrees, expires exactly, and preserves generation floors',
    async () => {
      const { repository, peer } = setup();
      let clock = 10000;
      try {
        const coordinator = createIsolatedSourceHistoryCoordinator(repository, { clock: () => clock });
        const unbound = await recordedHistoryUnbound(repository, peer);
        expect(unbound).toMatchObject({ operationId: null, result: { ok: true, cleanup: 'confirmed' } });
        const { common } = repository, { dev, ino } = fs.statSync(common);
        const locator = path.join(repository.cwd, 'retained-observer.json');
        const locatorBytes = JSON.stringify({ version: 1, kind: 'push', requestId: unbound.requestId,
          scope: crypto.createHash('sha256').update(JSON.stringify({ common, dev, ino })).digest('hex'),
          requestIdentity: 'a'.repeat(64), evidenceId: 'b'.repeat(64) });
        fs.writeFileSync(locator, locatorBytes, { flag: 'wx', mode: 0o600 });
        const pendingFile = path.join(repository.common, 'delivery-source-history-v2', 'pending.json');
        const before = fs.readdirSync(path.dirname(pendingFile)).sort();
        const preview = coordinator.planArchive({ requestId: unbound.requestId });
        expect(fs.readdirSync(path.dirname(pendingFile)).sort()).toEqual(before);
        expect(fs.existsSync(pendingFile)).toBe(false);
        expect(coordinator.apply(preview)).toEqual({ state: 'archived' });
        expect(coordinator.readArchive(unbound.requestId).manifest.operationId).toBeNull();
        expect(liveFree(peer)).toBe(NATIVE_LIMIT);
        expect(journalFree(peer)).toBe(JOURNAL_LIMIT);

        const pr = await recordedHistoryOperation(repository, 'pr', peer);
        expect(pr.result).toMatchObject({ ok: true, number: 41, created: true });
        const journal = createSourceJournal({ cwd: peer });
        const oldOperation = journal.read(pr.operationId);
        expect(oldOperation).toMatchObject({ kind: 'pr', outcome: 'verified' });
        const archivePlan = coordinator.planArchive({ requestId: pr.requestId, operationId: pr.operationId });
        expect(coordinator.apply(archivePlan)).toEqual({ state: 'archived' });
        expect(coordinator.readArchive(pr.requestId).manifest.operationId).toBe(pr.operationId);
        expect(liveFree(peer)).toBe(NATIVE_LIMIT);
        expect(journalFree(peer)).toBe(JOURNAL_LIMIT);
        const scopeId = crypto.createHash('sha256').update(JSON.stringify([
          oldOperation.pin.repo.toLowerCase(), oldOperation.pin.base])).digest('hex');
        expect(readSourceHistoryGenerationFloor(repository.common, scopeId)).toBe(oldOperation.generation);

        clock += 86400000 - 1;
        expect(() => coordinator.planExpiry(pr.requestId)).toThrow();
        clock++;
        const expiry = coordinator.planExpiry(pr.requestId);
        expect(coordinator.apply(expiry)).toEqual({ state: 'expired' });
        expect(coordinator.apply(coordinator.planExpiry(unbound.requestId))).toEqual({ state: 'expired' });
        expect(coordinator.readArchive(pr.requestId)).toBeNull();
        expect(() => journal.read(pr.operationId)).toThrow();
        expect(() => acquireSourceSupervisionAdmission(peer, 'source', pr.requestId)).toThrow();
        expect(() => createSourceJournal({ cwd: peer, operationId: pr.operationId })
          .begin('pr', oldOperation.pin, 41, 'stale', oldOperation.acceptanceIdentity, oldOperation.reviewIdentity)).toThrow();

        const next = await recordedHistoryOperation(repository, 'pr', peer);
        expect(id(next.operationId)).toBe(true);
        expect(createSourceJournal({ cwd: peer }).read(next.operationId).generation).toBeGreaterThan(oldOperation.generation);
        expect(observePushLocator({ cwd: peer, file: locator })).toMatchObject({ readOnly: true, authority: false,
          resume: { requestId: unbound.requestId, operationId: null, state: 'unknown' } });
        expect(fs.readFileSync(locator, 'utf8')).toBe(locatorBytes);

        const merge = await recordedHistoryOperation(repository, 'merge', peer);
        expect(merge.result).toMatchObject({ ok: true, merged: true });
        expect(() => coordinator.planArchive({ requestId: merge.requestId, operationId: merge.operationId })).toThrow();
        const unresolved = journal.begin('merge', { ...oldOperation.pin, base: 'held' }, 42,
          'isolated-unresolved', oldOperation.acceptanceIdentity);
        unresolved.intent(); unresolved.finish('unknown');
        expect(unresolved.close().lockState).toBe('retained');
        const held = journal.read(unresolved.operationId);
        expect(() => coordinator.planArchive(next)).toThrow();
        expect(journal.read(unresolved.operationId)).toEqual(held);
      } finally { repository.cleanup(); }
    }, 180000);

  test('uses actual four-slot PR and merge runway, then refuses the next command before fork', async () => {
    const { repository, peer } = setup();
    try {
      seedSourceHistoryPressure(repository);
      expect(liveFree(peer)).toBe(4);
      expect(journalFree(peer)).toBe(4);
      const pr = await recordedHistoryOperation(repository, 'pr', peer);
      expect(pr.result.ok).toBe(true);
      const merge = await recordedHistoryOperation(repository, 'merge', peer);
      expect(merge.result.ok).toBe(true);
      expect(liveFree(peer)).toBe(2);
      expect(journalFree(peer)).toBe(2);
      const fork = jest.fn();
      const refused = await operation('source', { cwd: peer }, 'push', { fork });
      expect(refused).toMatchObject({ ok: false, cleanup: 'unstarted',
        error: { category: 'local-state', code: 'SOURCE_RUNWAY_INSUFFICIENT' } });
      expect(fork).not.toHaveBeenCalled();
      expect(liveFree(peer)).toBe(2);
      expect(journalFree(peer)).toBe(2);
    } finally { repository.cleanup(); }
  }, 180000);

  test('preserves eleven-slot tail across six actual operations', async () => {
    const { repository, peer } = setup();
    try {
      seedSourceHistoryPressure(repository, { native: NATIVE_LIMIT - 11, journal: JOURNAL_LIMIT - 11 });
      expect(inspectSourceSupervisionCapacity(peer)).toMatchObject({ limit: NATIVE_LIMIT, live: 261, pending: 0 });
      expect(liveFree(peer)).toBe(11);
      expect(journalFree(peer)).toBe(11);
      for (const method of ['push', 'pr', 'merge']) await recordedHistoryOperation(repository, method, peer);
      expect(liveFree(peer)).toBe(8);
      expect(journalFree(peer)).toBe(8);
      for (const method of ['push', 'pr', 'merge']) await recordedHistoryOperation(repository, method, peer);
      expect(liveFree(peer)).toBe(5);
      expect(journalFree(peer)).toBe(5);
    } finally { repository.cleanup(); }
  }, 240000);

  test('archives five real PRs without consuming the working store runway', async () => {
    const { repository, peer } = setup();
    try {
      seedSourceHistoryPressure(repository);
      const coordinator = createIsolatedSourceHistoryCoordinator(repository, { clock: () => 20000 });
      const archived = [];
      for (let index = 0; index < 5; index++) {
        const pr = await recordedHistoryOperation(repository, 'pr', peer);
        const operationRecord = createSourceJournal({ cwd: peer }).read(pr.operationId);
        expect(liveFree(peer)).toBe(3);
        expect(journalFree(peer)).toBe(3);
        const plan = coordinator.planArchive({ requestId: pr.requestId, operationId: pr.operationId });
        expect(coordinator.apply(plan)).toEqual({ state: 'archived' });
        archived.push({ ...pr, generation: operationRecord.generation });
        expect(liveFree(peer)).toBe(4);
        expect(journalFree(peer)).toBe(4);
      }
      const archiveRoot = path.join(repository.common, 'delivery-source-history-v2', 'records');
      const manifests = fs.readdirSync(archiveRoot).flatMap(shard =>
        fs.readdirSync(path.join(archiveRoot, shard)).filter(name => fs.existsSync(path.join(archiveRoot, shard, name, 'manifest.json'))));
      expect(manifests).toHaveLength(5);
      expect(archived.map(entry => entry.generation)).toEqual([1, 2, 3, 4, 5]);
      const liveNative = inspectSourceSupervisionCapacity(peer).live;
      const liveJournal = createSourceJournal({ cwd: peer }).capacitySnapshot().operations;
      expect(liveNative + manifests.length).toBe(NATIVE_LIMIT + 1);
      expect(liveJournal + manifests.length).toBe(JOURNAL_LIMIT + 1);
    } finally { repository.cleanup(); }
  }, 240000);

  test('archives one proven bound PR when both working stores are physically at their cap', async () => {
    const { repository, peer } = setup();
    try {
      const pr = await recordedHistoryOperation(repository, 'pr', peer);
      seedSourceHistoryPressure(repository, { native: NATIVE_LIMIT, journal: JOURNAL_LIMIT });
      expect([liveFree(peer), journalFree(peer)]).toEqual([0, 0]);
      const coordinator = createIsolatedSourceHistoryCoordinator(repository, { clock: () => 40000 });
      expect(coordinator.apply(coordinator.planArchive(pr))).toEqual({ state: 'archived' });
      expect([liveFree(peer), journalFree(peer)]).toEqual([1, 1]);
      expect(coordinator.readArchive(pr.requestId)).toMatchObject({ authority: false, manifest: { operationId: pr.operationId } });
      expect(createSourceJournal({ cwd: peer }).status().every(record => record.outcome === 'rejected')).toBe(true);
    } finally { repository.cleanup(); }
  }, 120000);

  test('post-rename fsync uncertainty leaves pending authority that a fresh process cannot bypass', async () => {
    const { repository, peer } = setup();
    const nativeRoot = path.join(repository.common, 'delivery-supervision-v1');
    const fdPaths = new Map(), originalOpen = fs.openSync, originalSync = fs.fsyncSync;
    let injected = false;
    try {
      const pr = await recordedHistoryOperation(repository, 'pr', peer);
      const coordinator = createIsolatedSourceHistoryCoordinator(repository, { clock: () => 50000 });
      const plan = coordinator.planArchive({ requestId: pr.requestId, operationId: pr.operationId });
      fs.openSync = function (file, ...args) {
        const descriptor = originalOpen.call(fs, file, ...args);
        fdPaths.set(descriptor, path.resolve(String(file)));
        return descriptor;
      };
      fs.fsyncSync = function (descriptor) {
        if (!injected && fdPaths.get(descriptor) === nativeRoot) {
          injected = true;
          throw Object.assign(new Error('isolated post-rename sync fault'), { code: 'EIO' });
        }
        return originalSync.call(fs, descriptor);
      };
      try { expect(() => coordinator.apply(plan)).toThrow(); }
      finally {
        fs.openSync = originalOpen;
        fs.fsyncSync = originalSync;
      }
      expect(injected).toBe(true);
      expect(coordinatorPending(repository)).toMatchObject({ state: 'blocked', count: 1, action: 'archive' });
      expect(fs.existsSync(path.join(repository.common, 'delivery-source-v1', '.allocation'))).toBe(false);
      assertFreshCapacityRefused(peer);
      expect(coordinatorPending(repository).state).toBe('blocked');
    } finally {
      fs.openSync = originalOpen;
      fs.fsyncSync = originalSync;
      repository.cleanup();
    }
  }, 120000);

  test.each(['archive', 'expire'])('last pending unlink sync failure stays blocked in a fresh process: %s', async action => {
    const { repository, peer } = setup();
    try {
      const { requestId } = await recordedHistoryUnbound(repository, peer);
      let clock = 60000;
      const coordinator = createIsolatedSourceHistoryCoordinator(repository, { clock: () => clock });
      let proposed = coordinator.planArchive({ requestId });
      if (action === 'expire') {
        coordinator.apply(proposed);
        clock += 86400000;
        proposed = coordinator.planExpiry(requestId);
      }
      const root = path.join(repository.common, 'delivery-source-history-v2');
      const pending = path.join(root, 'pending.json'), checkpoint = path.join(root, 'transaction.json');
      const sync = fs.fsyncSync;
      let reached = false;
      const finalSync = jest.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
        if (!reached && fs.readlinkSync(`/proc/self/fd/${fd}`) === root && !fs.existsSync(pending) &&
            JSON.parse(fs.readFileSync(checkpoint, 'utf8')).phase === 'blocked') {
          reached = true;
          throw Object.assign(new Error('isolated last pending unlink sync fault'), { code: 'EIO' });
        }
        return sync(fd);
      });
      try { expect(() => coordinator.apply(proposed)).toThrow(); }
      finally { finalSync.mockRestore(); }
      expect(reached).toBe(true);
      expect(fs.existsSync(pending)).toBe(false);
      expect(JSON.parse(fs.readFileSync(checkpoint, 'utf8'))).toMatchObject({ phase: 'blocked', action, requestId });
      expect(fs.existsSync(path.join(repository.common, 'delivery-source-v1', '.allocation'))).toBe(false);
      assertFreshCapacityRefused(peer);
    } finally { repository.cleanup(); }
  }, 35000);

  test.each(['before-rename', 'after-rename'])('final checkpoint %s failure remains unavailable in a fresh process', async fault => {
    const { repository, peer } = setup();
    try {
      const { requestId } = await recordedHistoryUnbound(repository, peer);
      const coordinator = createIsolatedSourceHistoryCoordinator(repository, { clock: () => 70000 });
      const plan = coordinator.planArchive({ requestId });
      const root = path.join(repository.common, 'delivery-source-history-v2');
      const pending = path.join(root, 'pending.json');
      const checkpoint = path.join(root, 'transaction.json');
      let reached = false;
      let candidatePhase;
      const originalRename = fs.renameSync, originalFsync = fs.fsyncSync;
      try {
        if (fault === 'before-rename') {
          jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            if (!reached && path.resolve(to) === checkpoint) {
              const candidate = JSON.parse(fs.readFileSync(from, 'utf8'));
              if (candidate.phase === 'completed' && candidate.action === 'archive' && candidate.requestId === requestId) {
                reached = true;
                candidatePhase = candidate.phase;
                throw Object.assign(new Error('isolated final checkpoint rename fault'), { code: 'EIO' });
              }
            }
            return originalRename.call(fs, from, to);
          });
        } else {
          jest.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
            const target = fs.readlinkSync(`/proc/self/fd/${fd}`);
            if (!reached && target === root && !fs.existsSync(pending) &&
                JSON.parse(fs.readFileSync(checkpoint, 'utf8')).phase === 'completed') {
              reached = true;
              throw Object.assign(new Error('isolated final checkpoint directory sync fault'), { code: 'EIO' });
            }
            return originalFsync(fd);
          });
        }
        expect(() => coordinator.apply(plan)).toThrow();
      } finally {
        jest.restoreAllMocks();
        fs.renameSync = originalRename;
        fs.fsyncSync = originalFsync;
      }
      expect(reached).toBe(true);
      expect(fs.existsSync(pending)).toBe(false);
      const visibleCheckpoint = JSON.parse(fs.readFileSync(checkpoint, 'utf8'));
      expect(candidatePhase).toBe(fault === 'before-rename' ? 'completed' : undefined);
      expect(visibleCheckpoint).toMatchObject(fault === 'before-rename'
        ? { phase: 'blocked', action: 'archive', requestId }
        : { phase: 'completed', action: 'archive', requestId });
      expect(fs.existsSync(path.join(repository.common, 'delivery-source-v1', '.allocation'))).toBe(false);
      assertFreshCapacityRefused(peer);
    } finally { repository.cleanup(); }
  }, 35000);

  test('final checkpoint after-rename failure also refuses expiry in a fresh process', async () => {
    const { repository, peer } = setup();
    try {
      const { requestId } = await recordedHistoryUnbound(repository, peer);
      let clock = 80000;
      const coordinator = createIsolatedSourceHistoryCoordinator(repository, { clock: () => clock });
      coordinator.apply(coordinator.planArchive({ requestId }));
      clock += 86400000;
      const plan = coordinator.planExpiry(requestId);
      const root = path.join(repository.common, 'delivery-source-history-v2');
      const pending = path.join(root, 'pending.json'), checkpoint = path.join(root, 'transaction.json');
      const originalFsync = fs.fsyncSync;
      let reached = false;
      try {
        jest.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
          if (!reached && fs.readlinkSync(`/proc/self/fd/${fd}`) === root && !fs.existsSync(pending) &&
              JSON.parse(fs.readFileSync(checkpoint, 'utf8')).phase === 'completed') {
            reached = true;
            throw Object.assign(new Error('isolated expiry final checkpoint directory sync fault'), { code: 'EIO' });
          }
          return originalFsync(fd);
        });
        expect(() => coordinator.apply(plan)).toThrow();
      } finally {
        jest.restoreAllMocks();
        fs.fsyncSync = originalFsync;
      }
      expect(reached).toBe(true);
      expect(fs.existsSync(pending)).toBe(false);
      expect(JSON.parse(fs.readFileSync(checkpoint, 'utf8'))).toMatchObject({ phase: 'completed', action: 'expire', requestId });
      expect(fs.existsSync(path.join(repository.common, 'delivery-source-v1', '.allocation'))).toBe(false);
      assertFreshCapacityRefused(peer);
    } finally { repository.cleanup(); }
  }, 35000);

  test('a floor catalog becoming full after preview refuses before persisting any intent', async () => {
    const { repository, peer } = setup();
    try {
      const pr = await recordedHistoryOperation(repository, 'pr', peer);
      const coordinator = createIsolatedSourceHistoryCoordinator(repository, { clock: () => 60000 });
      const plan = coordinator.planArchive(pr);
      const root = path.join(repository.common, 'delivery-source-history-v2');
      const floors = Array.from({ length: 256 }, (_, i) => ({ scopeId: i.toString(16).padStart(64, '0'), generation: 1 }));
      fs.writeFileSync(path.join(root, 'generation-floors.json'), JSON.stringify({ version: 2, floors }));
      expect(() => coordinator.planArchive(pr)).toThrow();
      expect(() => coordinator.apply(plan)).toThrow();
      expect(coordinator.inspectPending().state).toBe('none');
      expect([liveFree(peer), journalFree(peer)]).toEqual([NATIVE_LIMIT - 1, JOURNAL_LIMIT - 1]);
    } finally { repository.cleanup(); }
  }, 35000);

  test('a fresh process will not fall back to legacy after the adopted history root is detached', async () => {
    const { repository, peer } = setup();
    try {
      const { requestId } = await recordedHistoryUnbound(repository, peer);
      const coordinator = createIsolatedSourceHistoryCoordinator(repository, { clock: () => 60000 });
      const root = path.join(repository.common, 'delivery-source-history-v2');
      fs.renameSync(root, `${root}.detached`);
      expect(coordinator.inspectPending().state).toBe('unknown');
      expect(() => acquireSourceSupervisionAdmission(peer, 'source', requestId)).toThrow();
      assertFreshCapacityRefused(peer);
    } finally { repository.cleanup(); }
  }, 35000);
});

function coordinatorPending(repository) {
  return createIsolatedSourceHistoryCoordinator(repository).inspectPending();
}
