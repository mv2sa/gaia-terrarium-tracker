'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { once, EventEmitter } = require('events');
const { createSourceLeaseApi, createSourceWorkspace, createTemporarySourceSession, holdWriterSourceLease, sourceLeaseSpawnOptions, withCoherentSourceCut, LEASE_ENV, SOURCE_ANCHOR_BASENAME, SOURCE_SESSION_BASENAME } = require('../lib/source-lease');
const { SOURCE_LEASE_CHILD, createSourceLeaseTestContext } = require('./helpers/source-lease-fixture');
const { cleanupFixtures, fixtureRoots, makeSource, expectCode, expectRejectCode, waitForReady, childProcesses, mutableFs, statWith, makeWorkspace, holdFromFixture } = createSourceLeaseTestContext();

describe('temporary operator-owned source sessions', () => {
  afterEach(cleanupFixtures);

    test('preserves replaced session files and aggregates unlink cleanup failures with their original cause', () => {
      const replacementBase = fs.mkdtempSync(path.join(os.tmpdir(), 'gaia-session-record-replacement-'));
      fs.chmodSync(replacementBase, 0o700);
      fixtureRoots.add(replacementBase);
      const injected = mutableFs();
      const api = createSourceLeaseApi({ fs: injected.fs });
      const workspace = makeWorkspace(api, replacementBase, 'workspace');
      const sessionDir = path.join(replacementBase, 'session');
      const sessionPath = path.join(sessionDir, SOURCE_SESSION_BASENAME);
      const savedRecordPath = `${sessionPath}.moved`;
      let moved = false;
      injected.overrides.lstatSync = (file, ...args) => {
        if (file === sessionPath && !moved) {
          moved = true;
          fs.renameSync(sessionPath, savedRecordPath);
        }
        return fs.lstatSync(file, ...args);
      };
      let replacedError;
      try {
        api.createTemporarySourceSession({
          sessionDir,
          roots: workspace.roots,
          namedWriters: { node: { executable: 'node' } },
          ownedWorkspace: workspace
        });
      } catch (error) {
        replacedError = error;
      }
      expect(replacedError).toBeInstanceOf(AggregateError);
      expect(replacedError.code).toBe('SOURCE_LEASE_FILE_REPLACED');
      expect(JSON.parse(fs.readFileSync(savedRecordPath, 'utf8')).kind).toBe('gaia-temporary-source-session');

      const cleanupBase = fs.mkdtempSync(path.join(os.tmpdir(), 'gaia-session-cleanup-failure-'));
      fs.chmodSync(cleanupBase, 0o700);
      fixtureRoots.add(cleanupBase);
      const cleanupFs = Object.create(fs);
      const cleanupSessionDir = path.join(cleanupBase, 'session');
      const cleanupAnchor = path.join(cleanupSessionDir, SOURCE_ANCHOR_BASENAME);
      let anchorFd;
      Object.defineProperty(cleanupFs, 'openSync', { value: (file, ...args) => {
        const fd = fs.openSync(file, ...args);
        if (file === cleanupAnchor) anchorFd = fd;
        return fd;
      } });
      Object.defineProperty(cleanupFs, 'fchmodSync', { value: (fd, mode) => {
        if (fd === anchorFd) throw new Error('trigger cleanup');
        return fs.fchmodSync(fd, mode);
      } });
      Object.defineProperty(cleanupFs, 'unlinkSync', { value: file => {
        if (file === cleanupAnchor) throw Object.assign(new Error('unlink denied'), { code: 'EACCES' });
        return fs.unlinkSync(file);
      } });
      const cleanupApi = createSourceLeaseApi({ fs: cleanupFs, crypto: { ...require('crypto'), randomBytes: () => Buffer.alloc(0) } });
      const cleanupWorkspace = makeWorkspace(cleanupApi, cleanupBase, 'workspace');
      let cleanupFailure;
      try {
        cleanupApi.createTemporarySourceSession({
          sessionDir: cleanupSessionDir,
          roots: cleanupWorkspace.roots,
          namedWriters: { node: { executable: 'node' } },
          ownedWorkspace: cleanupWorkspace
        });
      } catch (error) {
        cleanupFailure = error;
      }
      expect(cleanupFailure).toBeInstanceOf(AggregateError);
      expect(cleanupFailure.code).toBe('SOURCE_LEASE_SESSION_CREATE_FAILED');
      expect(cleanupFailure.errors.map(error => error?.code)).toEqual(expect.arrayContaining([
        'SOURCE_LEASE_SESSION_CREATE_FAILED', 'EACCES', 'ENOTEMPTY'
      ]));
      expect(fs.existsSync(cleanupAnchor)).toBe(true);
    });

    test('aggregates cleanup failures even when a thrown cause or close failure is falsey', () => {
      const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gaia-falsey-source-cause-'));
      fs.chmodSync(base, 0o700);
      fixtureRoots.add(base);
      const fakeCause = {};
      Object.defineProperty(fakeCause, 'code', { get() { throw new Error('untrusted error code getter'); } });
      const injected = Object.create(fs);
      let targetFd;
      const anchorPath = path.join(base, 'session', SOURCE_ANCHOR_BASENAME);
      Object.defineProperty(injected, 'openSync', { value: (file, ...args) => {
        const fd = fs.openSync(file, ...args);
        if (file === anchorPath) targetFd = fd;
        return fd;
      } });
      Object.defineProperty(injected, 'fchmodSync', { value: (fd, mode) => {
        if (fd === targetFd) throw fakeCause;
        return fs.fchmodSync(fd, mode);
      } });
      const api = createSourceLeaseApi({ fs: injected });
      const workspace = makeWorkspace(api, base, 'workspace');
      expectCode(() => api.createTemporarySourceSession({
        sessionDir: path.join(base, 'session'), roots: workspace.roots,
        namedWriters: { node: { executable: 'node' } }, ownedWorkspace: workspace
      }), 'SOURCE_LEASE_SESSION_CREATE_FAILED');

      const primitiveFs = Object.create(fs);
      let primitiveFd;
      const primitiveAnchor = path.join(base, 'primitive-session', SOURCE_ANCHOR_BASENAME);
      Object.defineProperty(primitiveFs, 'openSync', { value: (file, ...args) => {
        const fd = fs.openSync(file, ...args);
        if (file === primitiveAnchor) primitiveFd = fd;
        return fd;
      } });
      Object.defineProperty(primitiveFs, 'fchmodSync', { value: (fd, mode) => {
        if (fd === primitiveFd) throw 'primitive chmod failure';
        return fs.fchmodSync(fd, mode);
      } });
      const primitiveApi = createSourceLeaseApi({ fs: primitiveFs });
      const primitiveWorkspace = makeWorkspace(primitiveApi, base, 'primitive-workspace');
      expectCode(() => primitiveApi.createTemporarySourceSession({
        sessionDir: path.join(base, 'primitive-session'), roots: primitiveWorkspace.roots,
        namedWriters: { node: { executable: 'node' } }, ownedWorkspace: primitiveWorkspace
      }), 'SOURCE_LEASE_SESSION_CREATE_FAILED');

      const functionFs = Object.create(fs);
      let functionFd;
      const functionAnchor = path.join(base, 'function-session', SOURCE_ANCHOR_BASENAME);
      Object.defineProperty(functionFs, 'openSync', { value: (file, ...args) => {
        const fd = fs.openSync(file, ...args);
        if (file === functionAnchor) functionFd = fd;
        return fd;
      } });
      Object.defineProperty(functionFs, 'fchmodSync', { value: (fd, mode) => {
        if (fd === functionFd) throw function createFailure() {};
        return fs.fchmodSync(fd, mode);
      } });
      const functionApi = createSourceLeaseApi({ fs: functionFs });
      const functionWorkspace = makeWorkspace(functionApi, base, 'function-workspace');
      expectCode(() => functionApi.createTemporarySourceSession({
        sessionDir: path.join(base, 'function-session'), roots: functionWorkspace.roots,
        namedWriters: { node: { executable: 'node' } }, ownedWorkspace: functionWorkspace
      }), 'SOURCE_LEASE_SESSION_CREATE_FAILED');

      const closeFs = Object.create(fs);
      const closeBase = fs.mkdtempSync(path.join(os.tmpdir(), 'gaia-close-aggregate-'));
      fs.chmodSync(closeBase, 0o700);
      fixtureRoots.add(closeBase);
      const closeWorkspaceDir = path.join(closeBase, 'workspace');
      const closeSessionDir = path.join(closeBase, 'session');
      const closeAnchor = path.join(closeSessionDir, SOURCE_ANCHOR_BASENAME);
      const closeErrorFd = new Set();
      Object.defineProperty(closeFs, 'openSync', { value: (file, ...args) => {
        const fd = fs.openSync(file, ...args);
        if (file === closeAnchor && closingSession) closeErrorFd.add(fd);
        return fd;
      } });
      Object.defineProperty(closeFs, 'closeSync', { value: fd => {
        fs.closeSync(fd);
        if (closeErrorFd.has(fd)) throw null;
      } });
      let closingSession = false;
      const closeApi = createSourceLeaseApi({ fs: closeFs });
      const closeWorkspace = closeApi.createSourceWorkspace({ workspaceDir: closeWorkspaceDir });
      const closeSession = closeApi.createTemporarySourceSession({
        sessionDir: closeSessionDir, roots: closeWorkspace.roots,
        namedWriters: { node: { executable: 'node' } }, ownedWorkspace: closeWorkspace
      });
      fs.writeFileSync(path.join(closeSessionDir, 'unexpected'), 'keep');
      closingSession = true;
      let aggregate;
      try { closeSession.close(); } catch (error) { aggregate = error; }
      expect(aggregate).toBeInstanceOf(AggregateError);
      expect(aggregate.errors[0]).toMatchObject({ code: 'SOURCE_LEASE_SESSION_DIR_DIRTY' });
      expect(aggregate.errors[1]).toBeNull();
      expect(fs.existsSync(closeSession.sessionPath)).toBe(true);
    });

    test('reports an exclusive descriptor close failure after otherwise successful session cleanup', () => {
      const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gaia-session-close-error-'));
      fs.chmodSync(base, 0o700);
      fixtureRoots.add(base);
      const injected = Object.create(fs);
      const anchorPath = path.join(base, 'session', SOURCE_ANCHOR_BASENAME);
      let rejectClose = false;
      const targetFds = new Set();
      Object.defineProperty(injected, 'openSync', { value: (file, ...args) => {
        const fd = fs.openSync(file, ...args);
        if (rejectClose && file === anchorPath) targetFds.add(fd);
        return fd;
      } });
      const closeError = new Error('exclusive lease descriptor close failed');
      Object.defineProperty(injected, 'closeSync', { value: fd => {
        fs.closeSync(fd);
        if (targetFds.has(fd)) throw closeError;
      } });
      const api = createSourceLeaseApi({ fs: injected });
      const workspace = makeWorkspace(api, base, 'workspace');
      const session = api.createTemporarySourceSession({
        sessionDir: path.join(base, 'session'), roots: workspace.roots,
        namedWriters: { node: { executable: 'node' } }, ownedWorkspace: workspace
      });
      rejectClose = true;
      let thrown;
      let didThrow = false;
      try { session.close(); } catch (error) { didThrow = true; thrown = error; }
      expect(didThrow).toBe(true);
      expect(thrown).toBe(closeError);
      expect(fs.existsSync(session.sessionPath)).toBe(false);
      expect(workspace.close()).toBe(true);
    });

    test('rejects an inherited descriptor from a different temporary session', () => {
      let fd;
      const fakeChild = new EventEmitter();
      const first = makeSource({ spawnImpl: () => {
        fd = fs.openSync(first.anchorPath, fs.constants.O_RDONLY);
        return fakeChild;
      } });
      const second = makeSource();
      first.session.launchWriter('node', [SOURCE_LEASE_CHILD, '--source-lease-hold']);
      expectCode(() => holdWriterSourceLease({ sessionPath: second.sessionPath, roots: second.roots, inheritedFd: fd }), 'SOURCE_LEASE_INHERITED_FD_FOREIGN');
      fs.closeSync(fd);
      fakeChild.emit('exit', 0, null);
      expect(first.session.close()).toBe(true);
      expect(second.session.close()).toBe(true);
    });

    test('shared lease API refuses closed and foreign handles and preserves stdio/environment constraints', () => {
      const source = makeSource();
      const inheritedFd = fs.openSync(source.anchorPath, fs.constants.O_RDONLY);
      const lease = holdWriterSourceLease({ sessionPath: source.sessionPath, roots: source.roots, inheritedFd });
      const result = sourceLeaseSpawnOptions(lease, {
        env: {
          [LEASE_ENV.sessionPath]: '/forged/session',
          [LEASE_ENV.required]: '0',
          [LEASE_ENV.inheritedFd]: '900',
          KEEP: 'yes'
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc']
      });
      expect(result.stdio).toEqual(['ignore', 'pipe', 'pipe', expect.any(Number), 'ipc']);
      expect(result.env).toMatchObject({
        [LEASE_ENV.sessionPath]: source.sessionPath,
        [LEASE_ENV.required]: '1',
        [LEASE_ENV.inheritedFd]: '3',
        KEEP: 'yes'
      });
      expect(sourceLeaseSpawnOptions(lease, { env: process.env }).env).toMatchObject({
        [LEASE_ENV.sessionPath]: source.sessionPath,
        [LEASE_ENV.required]: '1'
      });
      expect(sourceLeaseSpawnOptions(lease, { stdio: 'ignore' }).stdio).toEqual(['ignore', 'ignore', 'ignore', expect.any(Number)]);
      expectCode(() => sourceLeaseSpawnOptions(lease, { env: null }), 'SOURCE_LEASE_INPUT_INVALID');
      expectCode(() => sourceLeaseSpawnOptions(lease, { stdio: { bad: true } }), 'SOURCE_LEASE_SPAWN_OPTIONS_INVALID');
      expect(sourceLeaseSpawnOptions(lease, { stdio: [] }).stdio).toEqual([undefined, undefined, undefined, expect.any(Number)]);
      expect(lease.close()).toBe(true);
      expect(lease.close()).toBe(false);
      expectCode(() => sourceLeaseSpawnOptions(lease), 'SOURCE_LEASE_HANDLE_INVALID');
      expectCode(() => sourceLeaseSpawnOptions({ close() {} }), 'SOURCE_LEASE_HANDLE_INVALID');
      fs.closeSync(inheritedFd);
    });

    test('rejects root replacement, anchor replacement, malformed disk references and cross-session forgery', async () => {
      const source = makeSource();
      const originalRoot = source.roots.R;
      const movedRoot = `${originalRoot}.saved`;
      fs.renameSync(originalRoot, movedRoot);
      fs.mkdirSync(originalRoot, { mode: 0o700 });
      fs.chmodSync(originalRoot, 0o700);
      expectCode(() => holdWriterSourceLease({ sessionPath: source.sessionPath, roots: source.roots, inheritedFd: 0 }), 'SOURCE_LEASE_ROOT_REPLACED');
      fs.rmdirSync(originalRoot);
      fs.renameSync(movedRoot, originalRoot);

      const foreign = makeSource();

      const movedAnchor = `${source.anchorPath}.saved`;
      fs.renameSync(source.anchorPath, movedAnchor);
      fs.writeFileSync(source.anchorPath, '', { mode: 0o600, flag: 'wx' });
      fs.chmodSync(source.anchorPath, 0o600);
      expectCode(() => holdWriterSourceLease({ sessionPath: source.sessionPath, inheritedFd: 0 }), 'SOURCE_LEASE_ANCHOR_REPLACED');
      fs.unlinkSync(source.anchorPath);
      fs.renameSync(movedAnchor, source.anchorPath);

      const record = JSON.parse(fs.readFileSync(source.sessionPath, 'utf8'));
      record.sessionId = 'not-a-session';
      fs.writeFileSync(source.sessionPath, JSON.stringify(record), { mode: 0o600 });
      expectCode(() => holdWriterSourceLease({ sessionPath: source.sessionPath, inheritedFd: 0 }), 'SOURCE_LEASE_SESSION_INVALID');
      await expectRejectCode(createSourceLeaseApi().withCoherentSourceCut({ session: source.session }, async () => {}), 'SOURCE_CUT_SESSION_INVALID');
    });

    test('session close never releases a live orphan holder and abandoned disk references cannot recapture', async () => {
      const source = makeSource();
      const parent = source.session.launchWriter('node', [SOURCE_LEASE_CHILD, '--source-lease-orphan'], {
        stdio: ['ignore', 'pipe', 'pipe']
      });
      childProcesses.add(parent);
      const output = await waitForReady(parent, 'ORPHAN_PID:');
      const orphanPid = Number(output.match(/ORPHAN_PID:(\d+)/)?.[1]);
      await once(parent, 'exit');
      childProcesses.delete(parent);
      expectCode(() => source.session.close(), 'SOURCE_LEASE_BUSY');
      expect(fs.existsSync(source.anchorPath)).toBe(true);
      try { process.kill(orphanPid, 'SIGTERM'); } catch (_) {}
      for (let attempts = 0; attempts < 50; attempts++) {
        try { source.session.close(); break; } catch (error) {
          if (error.code !== 'SOURCE_LEASE_BUSY') throw error;
          await new Promise(resolve => setTimeout(resolve, 20));
        }
      }
      expect(fs.existsSync(source.sessionPath)).toBe(false);
      expectCode(() => holdWriterSourceLease({ sessionPath: source.sessionPath, inheritedFd: 0 }), 'SOURCE_LEASE_SESSION_REQUIRED');
      await expectRejectCode(withCoherentSourceCut({ session: source.session }, async () => {}), 'SOURCE_CUT_SESSION_INVALID');
    }, 15000);

    test('session directory identity checks fail closed on missing and inaccessible parents', () => {
      const missing = makeSource();
      fs.renameSync(path.dirname(missing.sessionPath), `${path.dirname(missing.sessionPath)}.moved`);
      expectCode(() => missing.session.close(), 'SOURCE_LEASE_DIRECTORY_REPLACED');

      const injected = mutableFs();
      const api = createSourceLeaseApi({ fs: injected.fs });
      const inaccessible = makeSource({ api });
      const sessionDirectory = path.dirname(inaccessible.sessionPath);
      injected.overrides.lstatSync = (file, ...args) => {
        if (file === sessionDirectory) throw Object.assign(new Error('session directory inspection denied'), { code: 'EACCES' });
        return fs.lstatSync(file, ...args);
      };
      expectCode(() => inaccessible.session.close(), 'EACCES');
    });

    test('session-file identity checks distinguish disappearance from inspection failure after lock acquisition', () => {
      const injected = mutableFs();
      const api = createSourceLeaseApi({ fs: injected.fs });
      const source = makeSource({ api });
      const realLstat = fs.lstatSync.bind(fs);
      let anchorFd;
      let anchorChecks = 0;
      let denySessionRecord = false;
      injected.overrides.openSync = (file, ...args) => {
        const fd = fs.openSync(file, ...args);
        if (file === source.anchorPath) anchorFd = fd;
        return fd;
      };
      injected.overrides.fstatSync = (fd, ...args) => {
        const stat = fs.fstatSync(fd, ...args);
        if (fd === anchorFd && ++anchorChecks === 3) denySessionRecord = true;
        return stat;
      };
      injected.overrides.lstatSync = (file, ...args) => {
        if (denySessionRecord && file === source.sessionPath) {
          throw Object.assign(new Error('record identity inspection denied'), { code: 'EACCES' });
        }
        return realLstat(file, ...args);
      };
      expectCode(() => source.session.close(), 'EACCES');
    });

    test('real writer spawn accepts only validated fixed executable entries and preserves inherited fd mapping', () => {
      const calls = [];
      const fakeChild = new EventEmitter();
      const source = makeSource({ spawnImpl: (...args) => { calls.push(args); return fakeChild; } });
      const child = source.session.launchWriter('node', [SOURCE_LEASE_CHILD, '--source-lease-hold'], {
        env: { CUSTOM: 'kept' }, stdio: ['ignore', 'pipe', 'pipe', 'ipc']
      });
      expect(child).toBe(fakeChild);
      expect(calls).toHaveLength(1);
      expect(calls[0][0]).toBe(process.execPath);
      expect(calls[0][1]).toEqual([SOURCE_LEASE_CHILD, '--source-lease-hold']);
      expect(calls[0][2]).toMatchObject({
        env: {
          CUSTOM: 'kept',
          [LEASE_ENV.sessionPath]: source.sessionPath,
          [LEASE_ENV.required]: '1',
          [LEASE_ENV.inheritedFd]: '3'
        },
        stdio: ['ignore', 'pipe', 'pipe', expect.any(Number), 'ipc'],
        shell: false
      });
      expectCode(() => sourceLeaseSpawnOptions({}), 'SOURCE_LEASE_HANDLE_INVALID');
      fakeChild.emit('exit', 0, null);
      expect(() => source.session.close()).not.toThrow();
    });

    test('writer spawn failures release the parent shared descriptor without hidden process controls', async () => {
      const failed = makeSource({ spawnImpl: () => { throw new Error('spawn refused'); } });
      expectCode(() => failed.session.launchWriter('node', [SOURCE_LEASE_CHILD, '--source-lease-hold']), 'SOURCE_LEASE_SPAWN_FAILED');
      await expect(withCoherentSourceCut({ session: failed.session }, async () => 'released')).resolves.toBe('released');

      const invalidChild = makeSource({ spawnImpl: () => null });
      expectCode(() => invalidChild.session.launchWriter('node', [SOURCE_LEASE_CHILD, '--source-lease-hold']), 'SOURCE_LEASE_SPAWN_FAILED');
      await expect(withCoherentSourceCut({ session: invalidChild.session }, async () => 'released')).resolves.toBe('released');
      expect('stop' in invalidChild.session).toBe(false);
      expect('kill' in invalidChild.session).toBe(false);
      expect(invalidChild.session.close()).toBe(true);
      expect(invalidChild.session.close()).toBe(false);

      const defaultArgsChild = new EventEmitter();
      const defaultArgs = makeSource({ spawnImpl: () => defaultArgsChild });
      defaultArgs.session.launchWriter('ffmpeg');
      defaultArgsChild.emit('exit', 0, null);
      defaultArgsChild.emit('error', new Error('duplicate terminal notification'));
      expect(defaultArgs.session.close()).toBe(true);
    });

    test('workspace close refuses active sessions and session close rejects unexpected metadata entries', () => {
      const source = makeSource();
      expectCode(() => source.workspace.close(), 'SOURCE_LEASE_BUSY');
      fs.writeFileSync(path.join(path.dirname(source.sessionPath), 'unexpected'), 'keep');
      expectCode(() => source.session.close(), 'SOURCE_LEASE_SESSION_DIR_DIRTY');
      expect(fs.existsSync(source.sessionPath)).toBe(true);
    });

    test('trusted flock stays fixed, supports exclusive and shared modes, and rejects unsupported platforms', () => {
      const source = makeSource();
      const calls = [];
      const fakeApi = createSourceLeaseApi({ spawnSync: (executable, args, options) => {
        calls.push({ executable, args, options });
        return { status: 75, signal: null };
      } });
      const inheritedFd = fs.openSync(source.anchorPath, fs.constants.O_RDONLY);
      expectCode(() => fakeApi.holdWriterSourceLease({ sessionPath: source.sessionPath, inheritedFd }), 'SOURCE_LEASE_BUSY');
      fs.closeSync(inheritedFd);
      expect(calls[0]).toMatchObject({
        executable: '/usr/bin/flock',
        args: ['--shared', '--nonblock', '--conflict-exit-code', '75', '3'],
        options: { stdio: ['ignore', 'pipe', 'pipe', expect.any(Number)] }
      });
      const platformApi = createSourceLeaseApi({ process: { platform: 'darwin', getuid: () => process.getuid(), env: {} } });
      expectCode(() => platformApi.createSourceWorkspace({ workspaceDir: path.join(source.base, 'other') }), 'SOURCE_LEASE_PLATFORM_UNSUPPORTED');
      const noUidApi = createSourceLeaseApi({ process: { platform: 'linux', env: {} } });
      expectCode(() => noUidApi.createSourceWorkspace({ workspaceDir: path.join(source.base, 'no-uid') }), 'SOURCE_LEASE_PLATFORM_UNSUPPORTED');
    });

    test('anchor and flock executable verification failures fail closed and close opened descriptors', () => {
      const anchorAliasFs = mutableFs();
      const anchorAliasApi = createSourceLeaseApi({ fs: anchorAliasFs.fs });
      const anchorAlias = makeSource({ api: anchorAliasApi });
      anchorAliasFs.overrides.realpathSync = candidate => candidate === anchorAlias.anchorPath
        ? `${candidate}.alias` : fs.realpathSync(candidate);
      expectCode(() => holdFromFixture(anchorAlias), 'SOURCE_LEASE_ANCHOR_UNSAFE');

      const anchorOpenFs = mutableFs();
      const anchorOpenApi = createSourceLeaseApi({ fs: anchorOpenFs.fs });
      const anchorOpen = makeSource({ api: anchorOpenApi });
      anchorOpenFs.overrides.openSync = (file, ...args) => {
        if (file === anchorOpen.anchorPath) throw Object.assign(new Error('anchor denied'), { code: 'EACCES' });
        return fs.openSync(file, ...args);
      };
      expectCode(() => holdFromFixture(anchorOpen), 'SOURCE_LEASE_ANCHOR_UNSAFE');

      const anchorChangedFs = mutableFs();
      const anchorChangedApi = createSourceLeaseApi({ fs: anchorChangedFs.fs });
      const anchorChanged = makeSource({ api: anchorChangedApi });
      let anchorFd;
      anchorChangedFs.overrides.openSync = (file, ...args) => {
        const fd = fs.openSync(file, ...args);
        if (file === anchorChanged.anchorPath) anchorFd = fd;
        return fd;
      };
      anchorChangedFs.overrides.fstatSync = (fd, ...args) => {
        const stat = fs.fstatSync(fd, ...args);
        return fd === anchorFd ? statWith(stat, { ino: stat.ino + 1n }) : stat;
      };
      expectCode(() => holdFromFixture(anchorChanged), 'SOURCE_LEASE_ANCHOR_REPLACED');

      for (const spawnSyncImpl of [
        () => { throw new Error('flock exec failed'); },
        () => ({ status: 1, signal: null }),
        () => ({ status: null, error: new Error('missing flock') }),
        () => ({ status: 0, signal: 'SIGTERM' })
      ]) {
        const api = createSourceLeaseApi({ spawnSync: spawnSyncImpl });
        const source = makeSource({ api });
        expectCode(() => holdFromFixture(source), 'SOURCE_LEASE_FLOCK_FAILED');
      }

      const executableStatFs = mutableFs();
      const executableApi = createSourceLeaseApi({ fs: executableStatFs.fs });
      const executable = makeSource({ api: executableApi });
      const realLstat = fs.lstatSync.bind(fs);
      executableStatFs.overrides.lstatSync = (file, ...args) => {
        const stat = realLstat(file, ...args);
        if (file === '/usr/bin/flock') return statWith(stat, { uid: 1n });
        return stat;
      };
      expectCode(() => holdFromFixture(executable), 'SOURCE_LEASE_FLOCK_UNTRUSTED');

      const badDirectoryFs = mutableFs();
      const badDirectoryApi = createSourceLeaseApi({ fs: badDirectoryFs.fs });
      const badDirectory = makeSource({ api: badDirectoryApi });
      badDirectoryFs.overrides.lstatSync = (file, ...args) => {
        const stat = fs.lstatSync(file, ...args);
        return file === '/usr/bin' ? statWith(stat, { mode: stat.mode | 0o020n }) : stat;
      };
      expectCode(() => holdFromFixture(badDirectory), 'SOURCE_LEASE_FLOCK_UNTRUSTED');

      const changedOpenFs = mutableFs();
      const changedOpenApi = createSourceLeaseApi({ fs: changedOpenFs.fs });
      const changedOpen = makeSource({ api: changedOpenApi });
      changedOpenFs.overrides.fstatSync = (fd, ...args) => {
        const stat = fs.fstatSync(fd, ...args);
        return (stat.mode & 0o111n) ? statWith(stat, { ino: stat.ino + 1n }) : stat;
      };
      expectCode(() => holdFromFixture(changedOpen), 'SOURCE_LEASE_FLOCK_UNTRUSTED');

      const changedAfterFs = mutableFs();
      const changedAfterApi = createSourceLeaseApi({ fs: changedAfterFs.fs });
      const changedAfter = makeSource({ api: changedAfterApi });
      let flockLookups = 0;
      changedAfterFs.overrides.lstatSync = (file, ...args) => {
        const stat = fs.lstatSync(file, ...args);
        if (file === '/usr/bin/flock' && ++flockLookups === 2) return statWith(stat, { ino: stat.ino + 1n });
        return stat;
      };
      expectCode(() => holdFromFixture(changedAfter), 'SOURCE_LEASE_FLOCK_UNTRUSTED');

      const inaccessibleFs = mutableFs();
      const inaccessibleApi = createSourceLeaseApi({ fs: inaccessibleFs.fs });
      const inaccessible = makeSource({ api: inaccessibleApi });
      inaccessibleFs.overrides.openSync = (file, ...args) => {
        if (file === '/usr/bin/flock') throw new Error('read executable failed');
        return fs.openSync(file, ...args);
      };
      expectCode(() => holdFromFixture(inaccessible), 'SOURCE_LEASE_FLOCK_UNTRUSTED');
    });

    test('revalidates session and anchor identities after successful kernel lock acquisition', () => {
      const source = makeSource();
      const anchorPath = source.anchorPath;
      const movedAnchor = `${anchorPath}.replaced`;
      const replacingApi = createSourceLeaseApi({ spawnSync: (executable, args, options) => {
        const result = spawnSync(executable, args, options);
        if (result.status === 0) {
          fs.renameSync(anchorPath, movedAnchor);
          fs.writeFileSync(anchorPath, '', { mode: 0o600, flag: 'wx' });
          fs.chmodSync(anchorPath, 0o600);
        }
        return result;
      } });
      expectCode(() => holdFromFixture(source, replacingApi), 'SOURCE_LEASE_ANCHOR_REPLACED');
      fs.rmSync(movedAnchor, { force: true });

      const drift = makeSource();
      const before = fs.readFileSync(drift.sessionPath);
      const driftingApi = createSourceLeaseApi({ spawnSync: (executable, args, options) => {
        const result = spawnSync(executable, args, options);
        if (result.status === 0) fs.appendFileSync(drift.sessionPath, ' ');
        return result;
      } });
      expectCode(() => holdFromFixture(drift, driftingApi), 'SOURCE_LEASE_SESSION_CHANGED');
      fs.writeFileSync(drift.sessionPath, before, { mode: 0o600 });
      fs.chmodSync(drift.sessionPath, 0o600);

      const descriptorFs = mutableFs();
      const descriptorApi = createSourceLeaseApi({ fs: descriptorFs.fs });
      const descriptor = makeSource({ api: descriptorApi });
      let descriptorFd;
      let descriptorChecks = 0;
      descriptorFs.overrides.openSync = (file, ...args) => {
        const fd = fs.openSync(file, ...args);
        if (file === descriptor.anchorPath) descriptorFd = fd;
        return fd;
      };
      descriptorFs.overrides.fstatSync = (fd, ...args) => {
        const stat = fs.fstatSync(fd, ...args);
        return fd === descriptorFd && ++descriptorChecks === 2
          ? statWith(stat, { ino: stat.ino + 1n }) : stat;
      };
      expectCode(() => holdFromFixture(descriptor), 'SOURCE_LEASE_ANCHOR_REPLACED');
    });

    test('wraps post-lock verification faults and preserves capture failures over descriptor close faults', async () => {
      const verifyFs = mutableFs();
      const verifyApi = createSourceLeaseApi({ fs: verifyFs.fs });
      const verify = makeSource({ api: verifyApi });
      let leaseFd;
      let leaseChecks = 0;
      verifyFs.overrides.openSync = (file, ...args) => {
        const fd = fs.openSync(file, ...args);
        if (file === verify.anchorPath) leaseFd = fd;
        return fd;
      };
      verifyFs.overrides.fstatSync = (fd, ...args) => {
        if (fd === leaseFd && ++leaseChecks === 2) throw new Error('post-flock descriptor stat failed');
        return fs.fstatSync(fd, ...args);
      };
      expectCode(() => holdFromFixture(verify), 'SOURCE_LEASE_VERIFY_FAILED');

      const closeFs = mutableFs();
      const closeApi = createSourceLeaseApi({ fs: closeFs.fs });
      const closeSource = makeSource({ api: closeApi });
      let cutFd;
      closeFs.overrides.openSync = (file, ...args) => {
        const fd = fs.openSync(file, ...args);
        if (file === closeSource.anchorPath) cutFd = fd;
        return fd;
      };
      closeFs.overrides.closeSync = fd => {
        fs.closeSync(fd);
        if (fd === cutFd) throw new Error('lease descriptor close failed');
      };
      await expect(closeApi.withCoherentSourceCut({ session: closeSource.session }, async () => 'done'))
        .rejects.toThrow('lease descriptor close failed');

      const callbackCloseFs = mutableFs();
      const callbackCloseApi = createSourceLeaseApi({ fs: callbackCloseFs.fs });
      const callbackCloseSource = makeSource({ api: callbackCloseApi });
      let callbackCutFd;
      callbackCloseFs.overrides.openSync = (file, ...args) => {
        const fd = fs.openSync(file, ...args);
        if (file === callbackCloseSource.anchorPath) callbackCutFd = fd;
        return fd;
      };
      callbackCloseFs.overrides.closeSync = fd => {
        fs.closeSync(fd);
        if (fd === callbackCutFd) throw new Error('secondary close failed');
      };
      const callbackError = new Error('capture failed first');
      await expect(callbackCloseApi.withCoherentSourceCut({ session: callbackCloseSource.session }, async () => {
        throw callbackError;
      })).rejects.toBe(callbackError);
    });
});
