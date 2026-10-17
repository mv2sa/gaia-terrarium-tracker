'use strict';

const fs = require('fs');
const path = require('path');
const { once } = require('events');
const { createSourceLeaseApi, holdWriterSourceLease, withCoherentSourceCut, SOURCE_ANCHOR_BASENAME, SOURCE_SESSION_BASENAME } = require('../lib/source-lease');
const { SOURCE_LEASE_CHILD, createSourceLeaseTestContext } = require('./helpers/source-lease-fixture');
const { cleanupFixtures, makeSource, expectCode, expectRejectCode, waitForReady, stopChild, childProcesses, mutableFs, statWith, overwriteSessionRecord, holdFromFixture } = createSourceLeaseTestContext();

describe('temporary operator-owned source sessions', () => {
  afterEach(cleanupFixtures);

    test('writer shared locks make capture BUSY and close refuses to remove a live anchor', async () => {
      const source = makeSource();
      const child = source.session.launchWriter('node', [SOURCE_LEASE_CHILD, '--source-lease-hold'], {
        stdio: ['ignore', 'pipe', 'pipe']
      });
      childProcesses.add(child);
      await waitForReady(child);
      expectCode(() => source.session.close(), 'SOURCE_LEASE_BUSY');
      await expectRejectCode(withCoherentSourceCut({ session: source.session }, async () => 'unsafe'), 'SOURCE_LEASE_BUSY');
      expect(fs.existsSync(source.sessionPath)).toBe(true);
      await stopChild(child);
      await expect(withCoherentSourceCut({ session: source.session }, async () => 'captured')).resolves.toBe('captured');
      expect(source.session.close()).toBe(true);
      expect(fs.existsSync(source.sessionPath)).toBe(false);
      expect(source.workspace.close()).toBe(true);
    }, 15000);

    test('stock FFmpeg inherits a shared lock until actual exit, then a normal cut succeeds', async () => {
      const source = makeSource();
      const child = source.session.launchWriter('ffmpeg', [
        '-nostdin', '-re', '-f', 'lavfi', '-i', 'nullsrc=s=16x16:d=30', '-f', 'null', '-'
      ], { stdio: ['ignore', 'ignore', 'ignore'] });
      childProcesses.add(child);
      await new Promise(resolve => setTimeout(resolve, 200));
      await expectRejectCode(withCoherentSourceCut({ session: source.session }, async () => 'unsafe'), 'SOURCE_LEASE_BUSY');
      await stopChild(child);
      const completed = source.session.launchWriter('ffmpeg', [
        '-nostdin', '-f', 'lavfi', '-i', 'color=s=16x16:d=0.05', '-f', 'null', '-'
      ], { stdio: ['ignore', 'ignore', 'ignore'] });
      childProcesses.add(completed);
      const [code] = await once(completed, 'exit');
      childProcesses.delete(completed);
      expect(code).toBe(0);
      await expect(withCoherentSourceCut({ session: source.session }, async () => 'normal-exit')).resolves.toBe('normal-exit');
    }, 15000);

    test('a descendant orphan FD keeps the temporary anchor BUSY after its parent writer exits', async () => {
      const source = makeSource();
      const parent = source.session.launchWriter('node', [SOURCE_LEASE_CHILD, '--source-lease-orphan'], {
        stdio: ['ignore', 'pipe', 'pipe']
      });
      childProcesses.add(parent);
      const output = await waitForReady(parent, 'ORPHAN_PID:');
      const orphanPid = Number(output.match(/ORPHAN_PID:(\d+)/)?.[1]);
      expect(Number.isSafeInteger(orphanPid)).toBe(true);
      await once(parent, 'exit');
      childProcesses.delete(parent);
      await expectRejectCode(withCoherentSourceCut({ session: source.session }, async () => 'unsafe'), 'SOURCE_LEASE_BUSY');
      try { process.kill(orphanPid, 'SIGTERM'); } catch (_) {}
      let released = false;
      for (let attempts = 0; attempts < 50 && !released; attempts++) {
        try {
          await withCoherentSourceCut({ session: source.session }, async () => { released = true; });
        } catch (error) {
          if (error.code !== 'SOURCE_LEASE_BUSY') throw error;
          await new Promise(resolve => setTimeout(resolve, 20));
        }
      }
      expect(released).toBe(true);
    }, 15000);

    test('a cut fences new launches, makes competing capture BUSY, and releases on callback failure', async () => {
      const source = makeSource();
      let unblock;
      let started;
      const startedPromise = new Promise(resolve => { started = resolve; });
      const wait = new Promise(resolve => { unblock = resolve; });
      const cut = withCoherentSourceCut({ session: source.session }, async ({ sourcePaths, cutoff }) => {
        expect(sourcePaths).toEqual(source.roots);
        expect(Number.isFinite(cutoff)).toBe(true);
        expectCode(() => source.session.launchWriter('node', [SOURCE_LEASE_CHILD, '--source-lease-hold']), 'SOURCE_LEASE_BUSY');
        await expectRejectCode(withCoherentSourceCut({ session: source.session }, async () => {}), 'SOURCE_LEASE_BUSY');
        started();
        await wait;
        throw new Error('operator callback failed');
      });
      await startedPromise;
      expectCode(() => source.session.close(), 'SOURCE_LEASE_BUSY');
      unblock();
      await expect(cut).rejects.toThrow('operator callback failed');
      await expect(withCoherentSourceCut({ session: source.session }, async () => 'released')).resolves.toBe('released');
    });

    test('abort, invalid budgets, invalid clocks and invalid session handles fail closed', async () => {
      const source = makeSource();
      await expectRejectCode(withCoherentSourceCut(), 'SOURCE_CUT_CALLBACK_REQUIRED');
      await expectRejectCode(withCoherentSourceCut({ session: source.session, signal: { aborted: true } }, async () => {}), 'SOURCE_CUT_ABORTED');
      await expectRejectCode(withCoherentSourceCut({ session: source.session, signal: {} }, async () => {}), 'SOURCE_CUT_SIGNAL_INVALID');
      await expectRejectCode(withCoherentSourceCut({ session: source.session }, null), 'SOURCE_CUT_CALLBACK_REQUIRED');
      await expectRejectCode(withCoherentSourceCut({ session: { sessionPath: source.sessionPath } }, async () => {}), 'SOURCE_CUT_SESSION_INVALID');
      await expectRejectCode(withCoherentSourceCut({ session: source.session, limits: { maxDurationMs: 0 } }, async () => {}), 'SOURCE_CUT_LIMIT_INVALID');
      await expectRejectCode(withCoherentSourceCut({ session: source.session, limits: { maxDurationMs: 10, extra: true } }, async () => {}), 'SOURCE_LEASE_INPUT_INVALID');
      const abortDuring = { aborted: false };
      await expectRejectCode(withCoherentSourceCut({ session: source.session, signal: abortDuring }, async () => {
        abortDuring.aborted = true;
      }), 'SOURCE_CUT_ABORTED');
      const badWallClockApi = createSourceLeaseApi({ now: () => Number.NaN });
      const badWallClockSource = makeSource({ api: badWallClockApi });
      await expectRejectCode(badWallClockApi.withCoherentSourceCut({ session: badWallClockSource.session }, async () => {}), 'SOURCE_CUT_CLOCK_INVALID');
      const invalidMonotonicApi = createSourceLeaseApi({ monotonicNow: () => Number.NaN });
      const invalidMonotonicSource = makeSource({ api: invalidMonotonicApi });
      await expectRejectCode(invalidMonotonicApi.withCoherentSourceCut({ session: invalidMonotonicSource.session }, async () => {}), 'SOURCE_CUT_CLOCK_INVALID');
      let calls = 0;
      const badMonotonicApi = createSourceLeaseApi({ monotonicNow: () => [0, 0, 0, 10][Math.min(calls++, 3)] });
      const badMonotonicSource = makeSource({ api: badMonotonicApi });
      await expectRejectCode(badMonotonicApi.withCoherentSourceCut({
        session: badMonotonicSource.session, limits: { maxDurationMs: 5 }
      }, async () => 'callback-completed'), 'SOURCE_CUT_BUDGET_EXCEEDED');
      await expect(withCoherentSourceCut({ session: source.session }, async () => 'still-live')).resolves.toBe('still-live');
      const driftSource = makeSource();
      const original = fs.readFileSync(driftSource.sessionPath);
      await expectRejectCode(withCoherentSourceCut({ session: driftSource.session }, async () => {
        fs.appendFileSync(driftSource.sessionPath, ' ');
      }), 'SOURCE_CUT_SESSION_CHANGED');
      fs.writeFileSync(driftSource.sessionPath, original, { mode: 0o600 });
      fs.chmodSync(driftSource.sessionPath, 0o600);
    });

    test('requires inherited FD and validates foreign, absent and invalid descriptors', () => {
      const first = makeSource();
      const second = makeSource();
      expectCode(() => holdWriterSourceLease({ sessionPath: first.sessionPath }), 'SOURCE_LEASE_INHERITED_FD_REQUIRED');
      expectCode(() => holdWriterSourceLease(), 'SOURCE_LEASE_INHERITED_FD_REQUIRED');
      const fd = fs.openSync('/dev/null', fs.constants.O_RDONLY);
      expectCode(() => holdWriterSourceLease({ sessionPath: first.sessionPath, inheritedFd: fd }), 'SOURCE_LEASE_FILE_UNSAFE');
      fs.closeSync(fd);
      expectCode(() => holdWriterSourceLease({ sessionPath: first.sessionPath, inheritedFd: -1 }), 'SOURCE_LEASE_INHERITED_FD_INVALID');
      expectCode(() => holdWriterSourceLease({ sessionPath: first.sessionPath, inheritedFd: 999999 }), 'SOURCE_LEASE_INHERITED_FD_INVALID');
      expectCode(() => holdWriterSourceLease({ sessionPath: path.join(first.base, 'missing', SOURCE_SESSION_BASENAME), inheritedFd: 0 }), 'SOURCE_LEASE_SESSION_REQUIRED');
      expect(first.session.close()).toBe(true);
      expect(second.session.close()).toBe(true);
    });

    test('validates bounded session disk metadata, root identity, anchor identity, and stable file types', () => {
      for (const mutate of [
        record => { record.schema = 2; },
        record => { record.kind = 'old-managed-source'; },
        record => { record.sessionId = 'invalid'; },
        record => { delete record.roots.T; },
        record => { record.roots.A = { path: record.roots.A.path, dev: 'x', ino: '1' }; },
        record => { record.roots.A = null; },
        record => { record.anchor = []; },
        record => { delete record.anchor; },
        record => { record.anchor.path += '.elsewhere'; },
        record => { record.anchor.dev = 'not-dev'; },
        record => { record.anchor.ino = 'not-inode'; }
      ]) {
        const source = makeSource();
        overwriteSessionRecord(source, mutate);
        const fd = fs.openSync(source.anchorPath, fs.constants.O_RDONLY);
        expectCode(() => holdWriterSourceLease({ sessionPath: source.sessionPath, inheritedFd: fd }), 'SOURCE_LEASE_SESSION_INVALID');
        fs.closeSync(fd);
      }

      const malformed = makeSource();
      fs.writeFileSync(malformed.sessionPath, '{', { mode: 0o600 });
      const malformedFd = fs.openSync(malformed.anchorPath, fs.constants.O_RDONLY);
      expectCode(() => holdWriterSourceLease({ sessionPath: malformed.sessionPath, inheritedFd: malformedFd }), 'SOURCE_LEASE_SESSION_INVALID');
      fs.closeSync(malformedFd);

      const oversized = makeSource();
      fs.writeFileSync(oversized.sessionPath, Buffer.alloc(65537, 0x20), { mode: 0o600 });
      const oversizedFd = fs.openSync(oversized.anchorPath, fs.constants.O_RDONLY);
      expectCode(() => holdWriterSourceLease({ sessionPath: oversized.sessionPath, inheritedFd: oversizedFd }), 'SOURCE_LEASE_SESSION_INVALID');
      fs.closeSync(oversizedFd);

      const alias = makeSource();
      const aliasFd = fs.openSync(alias.anchorPath, fs.constants.O_RDONLY);
      expectCode(() => holdWriterSourceLease({ sessionPath: alias.sessionPath, roots: makeSource().roots, inheritedFd: aliasFd }), 'SOURCE_LEASE_ROOT_MISMATCH');
      const moved = `${alias.roots.R}.moved`;
      fs.renameSync(alias.roots.R, moved);
      fs.mkdirSync(alias.roots.R, { mode: 0o700 });
      fs.chmodSync(alias.roots.R, 0o700);
      expectCode(() => holdWriterSourceLease({ sessionPath: alias.sessionPath, inheritedFd: aliasFd }), 'SOURCE_LEASE_ROOT_REPLACED');
      fs.rmdirSync(alias.roots.R);
      fs.renameSync(moved, alias.roots.R);
      fs.closeSync(aliasFd);

      const linked = makeSource();
      const hardlink = path.join(linked.base, 'session-hardlink');
      fs.linkSync(linked.sessionPath, hardlink);
      const linkedFd = fs.openSync(linked.anchorPath, fs.constants.O_RDONLY);
      expectCode(() => holdWriterSourceLease({ sessionPath: linked.sessionPath, inheritedFd: linkedFd }), 'SOURCE_LEASE_FILE_UNSAFE');
      fs.closeSync(linkedFd);
      fs.unlinkSync(hardlink);
      fs.chmodSync(linked.sessionPath, 0o640);
      const modeFd = fs.openSync(linked.anchorPath, fs.constants.O_RDONLY);
      expectCode(() => holdWriterSourceLease({ sessionPath: linked.sessionPath, inheritedFd: modeFd }), 'SOURCE_LEASE_FILE_UNSAFE');
      fs.closeSync(modeFd);
      fs.chmodSync(linked.sessionPath, 0o600);
    });

    test('session records are rejected when forged beneath a source root or when anchor identity is replaced', () => {
      const source = makeSource();
      const nestedSessionPath = path.join(source.roots.N, 'nested-session.json');
      const nestedAnchorPath = path.join(source.roots.N, SOURCE_ANCHOR_BASENAME);
      fs.writeFileSync(nestedAnchorPath, '', { mode: 0o600, flag: 'wx' });
      fs.chmodSync(nestedAnchorPath, 0o600);
      const record = JSON.parse(fs.readFileSync(source.sessionPath, 'utf8'));
      record.anchor = {
        path: nestedAnchorPath,
        dev: String(fs.statSync(nestedAnchorPath, { bigint: true }).dev),
        ino: String(fs.statSync(nestedAnchorPath, { bigint: true }).ino)
      };
      fs.writeFileSync(nestedSessionPath, JSON.stringify(record), { mode: 0o600 });
      fs.chmodSync(nestedSessionPath, 0o600);
      const nestedFd = fs.openSync(nestedAnchorPath, fs.constants.O_RDONLY);
      expectCode(() => holdWriterSourceLease({ sessionPath: nestedSessionPath, inheritedFd: nestedFd }), 'SOURCE_LEASE_SESSION_PATH_INVALID');
      fs.closeSync(nestedFd);

      const changed = makeSource();
      const movedAnchor = `${changed.anchorPath}.saved`;
      fs.renameSync(changed.anchorPath, movedAnchor);
      fs.writeFileSync(changed.anchorPath, '', { mode: 0o600, flag: 'wx' });
      fs.chmodSync(changed.anchorPath, 0o600);
      const changedFd = fs.openSync(changed.anchorPath, fs.constants.O_RDONLY);
      expectCode(() => holdWriterSourceLease({ sessionPath: changed.sessionPath, inheritedFd: changedFd }), 'SOURCE_LEASE_ANCHOR_REPLACED');
      fs.closeSync(changedFd);
    });

    test('fails closed on session record lookup, canonical path, open, read, and replacement races', () => {
      const unavailableFs = mutableFs();
      const unavailableApi = createSourceLeaseApi({ fs: unavailableFs.fs });
      const unavailable = makeSource({ api: unavailableApi });
      unavailableFs.overrides.lstatSync = (file, ...args) => {
        if (file === unavailable.sessionPath) throw Object.assign(new Error('inspect denied'), { code: 'EACCES' });
        return fs.lstatSync(file, ...args);
      };
      expectCode(() => holdFromFixture(unavailable), 'SOURCE_LEASE_PATH_UNAVAILABLE');

      const aliasFs = mutableFs();
      const aliasApi = createSourceLeaseApi({ fs: aliasFs.fs });
      const alias = makeSource({ api: aliasApi });
      aliasFs.overrides.realpathSync = candidate => candidate === alias.sessionPath
        ? `${candidate}.alias` : fs.realpathSync(candidate);
      expectCode(() => holdFromFixture(alias), 'SOURCE_LEASE_SESSION_INVALID');

      const deniedFs = mutableFs();
      const deniedApi = createSourceLeaseApi({ fs: deniedFs.fs });
      const denied = makeSource({ api: deniedApi });
      deniedFs.overrides.openSync = (file, ...args) => {
        if (file === denied.sessionPath) throw Object.assign(new Error('open denied'), { code: 'EACCES' });
        return fs.openSync(file, ...args);
      };
      expectCode(() => holdFromFixture(denied), 'SOURCE_LEASE_SESSION_INVALID');

      const readFs = mutableFs();
      const readApi = createSourceLeaseApi({ fs: readFs.fs });
      const readFailure = makeSource({ api: readApi });
      let recordFd;
      readFs.overrides.openSync = (file, ...args) => {
        const fd = fs.openSync(file, ...args);
        if (file === readFailure.sessionPath) recordFd = fd;
        return fd;
      };
      readFs.overrides.readFileSync = (file, ...args) => {
        if (file === recordFd) throw new Error('read interrupted');
        return fs.readFileSync(file, ...args);
      };
      expectCode(() => holdFromFixture(readFailure), 'SOURCE_LEASE_SESSION_INVALID');

      const replacedFs = mutableFs();
      const replacedApi = createSourceLeaseApi({ fs: replacedFs.fs });
      const replaced = makeSource({ api: replacedApi });
      let replacedFd;
      replacedFs.overrides.openSync = (file, ...args) => {
        const fd = fs.openSync(file, ...args);
        if (file === replaced.sessionPath) replacedFd = fd;
        return fd;
      };
      replacedFs.overrides.fstatSync = (fd, ...args) => {
        const stat = fs.fstatSync(fd, ...args);
        return fd === replacedFd ? statWith(stat, { ino: stat.ino + 1n }) : stat;
      };
      expectCode(() => holdFromFixture(replaced), 'SOURCE_LEASE_SESSION_REPLACED');

      const racedFs = mutableFs();
      const racedApi = createSourceLeaseApi({ fs: racedFs.fs });
      const raced = makeSource({ api: racedApi });
      let racedFd;
      let didReplace = false;
      racedFs.overrides.openSync = (file, ...args) => {
        const fd = fs.openSync(file, ...args);
        if (file === raced.sessionPath) racedFd = fd;
        return fd;
      };
      racedFs.overrides.readFileSync = (file, ...args) => {
        const bytes = fs.readFileSync(file, ...args);
        if (file === racedFd && !didReplace) {
          didReplace = true;
          fs.renameSync(raced.sessionPath, `${raced.sessionPath}.old`);
          fs.writeFileSync(raced.sessionPath, bytes, { mode: 0o600 });
        }
        return bytes;
      };
      expectCode(() => holdFromFixture(raced), 'SOURCE_LEASE_FILE_REPLACED');

      const hostileErrorFs = mutableFs();
      const hostileErrorApi = createSourceLeaseApi({ fs: hostileErrorFs.fs });
      const hostileError = makeSource({ api: hostileErrorApi });
      const unreadableCode = {};
      Object.defineProperty(unreadableCode, 'code', { get() { throw new Error('code getter failed'); } });
      hostileErrorFs.overrides.lstatSync = (file, ...args) => {
        if (file === hostileError.sessionPath) throw unreadableCode;
        return fs.lstatSync(file, ...args);
      };
      expectCode(() => holdFromFixture(hostileError), 'SOURCE_LEASE_PATH_UNAVAILABLE');

      const falseyFs = mutableFs();
      const falseyApi = createSourceLeaseApi({ fs: falseyFs.fs });
      const falseySource = makeSource({ api: falseyApi });
      falseyFs.overrides.lstatSync = (file, ...args) => {
        if (file === falseySource.sessionPath) throw null;
        return fs.lstatSync(file, ...args);
      };
      expectCode(() => holdFromFixture(falseySource), 'SOURCE_LEASE_PATH_UNAVAILABLE');

      const primitiveFs = mutableFs();
      const primitiveApi = createSourceLeaseApi({ fs: primitiveFs.fs });
      const primitiveSource = makeSource({ api: primitiveApi });
      primitiveFs.overrides.lstatSync = (file, ...args) => {
        if (file === primitiveSource.sessionPath) throw 'inspection denied';
        return fs.lstatSync(file, ...args);
      };
      expectCode(() => holdFromFixture(primitiveSource), 'SOURCE_LEASE_PATH_UNAVAILABLE');

      const functionErrorFs = mutableFs();
      const functionErrorApi = createSourceLeaseApi({ fs: functionErrorFs.fs });
      const functionErrorSource = makeSource({ api: functionErrorApi });
      functionErrorFs.overrides.lstatSync = (file, ...args) => {
        if (file === functionErrorSource.sessionPath) throw function errorCodeProvider() {};
        return fs.lstatSync(file, ...args);
      };
      expectCode(() => holdFromFixture(functionErrorSource), 'SOURCE_LEASE_PATH_UNAVAILABLE');
    });
});
