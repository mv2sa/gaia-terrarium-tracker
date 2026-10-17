'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { createSourceLeaseApi, createSourceWorkspace, createTemporarySourceSession, holdWriterSourceLease, sourceLeaseSpawnOptions, withCoherentSourceCut, LEASE_ENV, SOURCE_ANCHOR_BASENAME, SOURCE_SESSION_BASENAME } = require('../lib/source-lease');
const { ROOT_NAMES, SOURCE_MODULE, SOURCE_LEASE_CHILD, createSourceLeaseTestContext } = require('./helpers/source-lease-fixture');
const { cleanupFixtures, fixtureRoots, makeSource, expectCode, fsWith, mutableFs, statWith, makeWorkspace, holdFromFixture } = createSourceLeaseTestContext();

describe('temporary operator-owned source sessions', () => {
  afterEach(cleanupFixtures);

    test('creates populated private source roots only under a live opaque workspace controller', async () => {
      const source = makeSource();
      expect(Object.keys(source.roots).sort()).toEqual(ROOT_NAMES);
      for (const root of Object.values(source.roots)) {
        expect(fs.statSync(root).mode & 0o777).toBe(0o700);
      }
      fs.writeFileSync(path.join(source.roots.N, 'operator-populated.json'), '{"ok":true}\n');
      const result = await withCoherentSourceCut({ session: source.session }, async ({ sourcePaths, cutoff }) => ({ sourcePaths, cutoff }));
      expect(result.sourcePaths).toEqual(source.roots);
      expect(Number.isFinite(result.cutoff)).toBe(true);
      expect(fs.existsSync(path.join(source.roots.N, 'operator-populated.json'))).toBe(true);
      expect(fs.existsSync(path.join(source.roots.N, '.gaia-managed-source.json'))).toBe(false);
      expect(fs.existsSync(path.join(source.roots.N, '.gaia-source.lease'))).toBe(false);
      expect(source.session.close()).toBe(true);
      expect(source.workspace.close()).toBe(true);
      expect(source.workspace.close()).toBe(false);
    });

    test('allows the workspace-branded root set and empty process environment defaults', () => {
      const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gaia-default-session-roots-'));
      fs.chmodSync(base, 0o700);
      fixtureRoots.add(base);
      const api = createSourceLeaseApi({ process: {
        platform: 'linux', getuid: () => process.getuid(), execPath: process.execPath, env: undefined
      } });
      const workspace = api.createSourceWorkspace({ workspaceDir: path.join(base, 'workspace') });
      const session = api.createTemporarySourceSession({
        sessionDir: path.join(base, 'session'),
        namedWriters: { node: { executable: 'node' } },
        ownedWorkspace: workspace
      });
      const fd = fs.openSync(path.join(path.dirname(session.sessionPath), SOURCE_ANCHOR_BASENAME), fs.constants.O_RDONLY);
      const lease = api.holdWriterSourceLease({ sessionPath: session.sessionPath, inheritedFd: fd });
      expect(api.sourceLeaseSpawnOptions(lease).env).toMatchObject({
        [LEASE_ENV.sessionPath]: session.sessionPath,
        [LEASE_ENV.required]: '1'
      });
      lease.close();
      fs.closeSync(fd);
      session.close();
      workspace.close();
    });

    test('rejects unsupported runtimes, malformed records, and missing or untrusted paths', () => {
      const source = makeSource();
      const noFollowApi = createSourceLeaseApi({ fs: fsWith({ constants: { ...fs.constants, O_NOFOLLOW: undefined } }) });
      expectCode(() => noFollowApi.createSourceWorkspace({ workspaceDir: path.join(source.base, 'no-follow') }), 'SOURCE_LEASE_PLATFORM_UNSUPPORTED');
      const noStatfsApi = createSourceLeaseApi({ fs: fsWith({ statfsSync: undefined }) });
      expectCode(() => noStatfsApi.createSourceWorkspace({ workspaceDir: path.join(source.base, 'no-statfs') }), 'SOURCE_LEASE_PLATFORM_UNSUPPORTED');
      const noUidApi = createSourceLeaseApi({ process: { platform: 'linux', env: {} } });
      expectCode(() => noUidApi.createSourceWorkspace({ workspaceDir: path.join(source.base, 'no-uid') }), 'SOURCE_LEASE_PLATFORM_UNSUPPORTED');
      expectCode(() => source.api.createSourceWorkspace(), 'SOURCE_LEASE_PATH_INVALID');
      expectCode(() => source.api.createSourceWorkspace({ workspaceDir: path.join(source.base, 'bad'), extra: true }), 'SOURCE_LEASE_INPUT_INVALID');
      expectCode(() => source.api.createSourceWorkspace({ workspaceDir: path.join(source.base, 'bad'), roots: Object.create({}) }), 'SOURCE_LEASE_INPUT_INVALID');
      expectCode(() => source.api.createTemporarySourceSession({}), 'SOURCE_LEASE_WORKSPACE_OWNERSHIP_REQUIRED');
      expectCode(() => source.api.createTemporarySourceSession(), 'SOURCE_LEASE_WORKSPACE_OWNERSHIP_REQUIRED');
      const invalidOptions = Object.create({});
      Object.assign(invalidOptions, { sessionDir: path.join(source.base, 'other'), roots: source.roots,
        namedWriters: { node: { executable: 'node' } }, ownedWorkspace: source.workspace });
      expectCode(() => source.api.createTemporarySourceSession(invalidOptions), 'SOURCE_LEASE_INPUT_INVALID');
      expectCode(() => source.api.createSourceWorkspace({ workspaceDir: path.join(source.base, 'bad'), roots: {
        A: source.roots.A, N: source.roots.N, R: source.roots.R
      } }), 'SOURCE_LEASE_ROOTS_REQUIRED');
      expectCode(() => source.api.createSourceWorkspace({ workspaceDir: path.join(source.base, 'bad'), roots: {
        A: path.join(source.base, 'bad', 'A'), N: path.join(source.base, 'bad', 'N'),
        R: path.join(source.base, 'bad', 'R'), T: path.join(source.base, 'bad', 'T'), extra: '/tmp'
      } }), 'SOURCE_LEASE_INPUT_INVALID');
      const symbolRoots = { ...source.roots, [Symbol('extra')]: '/tmp' };
      expectCode(() => source.api.createSourceWorkspace({ workspaceDir: path.join(source.base, 'bad'), roots: symbolRoots }), 'SOURCE_LEASE_INPUT_INVALID');
      const accessorRoots = { ...source.roots };
      Object.defineProperty(accessorRoots, 'A', { enumerable: true, get: () => source.roots.A });
      expectCode(() => source.api.createSourceWorkspace({ workspaceDir: path.join(source.base, 'bad'), roots: accessorRoots }), 'SOURCE_LEASE_INPUT_INVALID');
      expectCode(() => source.api.createTemporarySourceSession({ sessionDir: 'relative' }), 'SOURCE_LEASE_WORKSPACE_OWNERSHIP_REQUIRED');
    });

    test('rejects unsafe parents, modes, unsupported filesystems and overlapping roots', () => {
      const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gaia-source-permissions-'));
      fs.chmodSync(base, 0o700);
      fixtureRoots.add(base);
      fs.chmodSync(base, 0o770);
      const unsafeApi = createSourceLeaseApi();
      expectCode(() => unsafeApi.createSourceWorkspace({ workspaceDir: path.join(base, 'unsafe') }), 'SOURCE_LEASE_PATH_UNSAFE');
      fs.chmodSync(base, 0o700);

      const unknownFs = createSourceLeaseApi({ fs: fsWith({ statfsSync: () => ({ type: 0x01021997 }) }) });
      expectCode(() => unknownFs.createSourceWorkspace({ workspaceDir: path.join(base, 'unknown-fs') }), 'SOURCE_LEASE_FILESYSTEM_UNSUPPORTED');
      const failedStatfs = createSourceLeaseApi({ fs: fsWith({ statfsSync: () => { throw new Error('statfs denied'); } }) });
      expectCode(() => failedStatfs.createSourceWorkspace({ workspaceDir: path.join(base, 'statfs-failed') }), 'SOURCE_LEASE_FILESYSTEM_UNSUPPORTED');

      const workspace = createSourceWorkspace({ workspaceDir: path.join(base, 'workspace') });
      const overlappingRoots = { ...workspace.roots, A: workspace.roots.N };
      expectCode(() => createTemporarySourceSession({
        sessionDir: path.join(base, 'overlap-session'), roots: overlappingRoots,
        namedWriters: { node: { executable: 'node' } }, ownedWorkspace: workspace
      }), 'SOURCE_LEASE_ROOTS_OVERLAP');
      expectCode(() => createTemporarySourceSession({
        sessionDir: path.join(base, 'not-private'), roots: workspace.roots,
        namedWriters: { node: { executable: 'node' } }, ownedWorkspace: { owned: true }
      }), 'SOURCE_LEASE_WORKSPACE_OWNERSHIP_REQUIRED');
      workspace.close();
    });

    test('rejects non-canonical directories, exposed modes, invalid root definitions, and inaccessible paths', () => {
      const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gaia-source-path-safety-'));
      fs.chmodSync(base, 0o700);
      fixtureRoots.add(base);
      const workspacePath = path.join(base, 'workspace');

      const missingFs = mutableFs();
      missingFs.overrides.lstatSync = (file, ...args) => {
        if (file === base) throw Object.assign(new Error('lstat denied'), { code: 'EACCES' });
        return fs.lstatSync(file, ...args);
      };
      expectCode(() => createSourceLeaseApi({ fs: missingFs.fs }).createSourceWorkspace({ workspaceDir: workspacePath }), 'SOURCE_LEASE_PATH_UNAVAILABLE');

      const parentAliasFs = mutableFs();
      parentAliasFs.overrides.realpathSync = file => file === base ? `${file}.alias` : fs.realpathSync(file);
      expectCode(() => createSourceLeaseApi({ fs: parentAliasFs.fs }).createSourceWorkspace({ workspaceDir: workspacePath }), 'SOURCE_LEASE_PATH_UNSAFE');

      const workspaceAliasFs = mutableFs();
      workspaceAliasFs.overrides.realpathSync = file => file === workspacePath ? `${file}.alias` : fs.realpathSync(file);
      expectCode(() => createSourceLeaseApi({ fs: workspaceAliasFs.fs }).createSourceWorkspace({ workspaceDir: workspacePath }), 'SOURCE_LEASE_DIRECTORY_REPLACED');

      const wrongOwnerFs = mutableFs();
      const wrongOwnerWorkspace = path.join(base, 'workspace-wrong-owner');
      wrongOwnerFs.overrides.lstatSync = (file, ...args) => {
        const stat = fs.lstatSync(file, ...args);
        return file === wrongOwnerWorkspace ? statWith(stat, { uid: stat.uid + 1n }) : stat;
      };
      expectCode(() => createSourceLeaseApi({ fs: wrongOwnerFs.fs }).createSourceWorkspace({ workspaceDir: wrongOwnerWorkspace }), 'SOURCE_LEASE_ROOT_PERMISSIONS');

      const wrongModeFs = mutableFs();
      const wrongModeWorkspace = path.join(base, 'workspace-wrong-mode');
      wrongModeFs.overrides.lstatSync = (file, ...args) => {
        const stat = fs.lstatSync(file, ...args);
        return file === wrongModeWorkspace ? statWith(stat, { mode: stat.mode | 0o007n }) : stat;
      };
      expectCode(() => createSourceLeaseApi({ fs: wrongModeFs.fs }).createSourceWorkspace({ workspaceDir: wrongModeWorkspace }), 'SOURCE_LEASE_ROOT_PERMISSIONS');

      const rootSymlinkFs = mutableFs();
      const rootSymlinkWorkspace = path.join(base, 'workspace-root-symlink');
      const rootPath = path.join(rootSymlinkWorkspace, 'A');
      rootSymlinkFs.overrides.lstatSync = (file, ...args) => {
        const stat = fs.lstatSync(file, ...args);
        return file === rootPath ? statWith(stat, { isSymbolicLink: () => true }) : stat;
      };
      expectCode(() => createSourceLeaseApi({ fs: rootSymlinkFs.fs }).createSourceWorkspace({ workspaceDir: rootSymlinkWorkspace }), 'SOURCE_LEASE_DIRECTORY_REPLACED');

      const nestedRootsApi = createSourceLeaseApi();
      expectCode(() => nestedRootsApi.createSourceWorkspace({ workspaceDir: path.join(base, 'bad-roots'), roots: {
        A: path.join(base, 'outside', 'A'), N: path.join(base, 'outside', 'N'),
        R: path.join(base, 'outside', 'R'), T: path.join(base, 'outside', 'T')
      } }), 'SOURCE_LEASE_WORKSPACE_ROOT_INVALID');
      const explicitWorkspacePath = path.join(base, 'explicit-workspace');
      const explicitRoots = Object.fromEntries(ROOT_NAMES.map(name => [name, path.join(explicitWorkspacePath, `source-${name}`)]));
      const explicitWorkspace = nestedRootsApi.createSourceWorkspace({ workspaceDir: explicitWorkspacePath, roots: explicitRoots });
      expect(explicitWorkspace.roots).toEqual(explicitRoots);
      explicitWorkspace.close();
    });

    test('rejects symlinked roots and directories that change identity during permission verification', () => {
      const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gaia-source-identity-races-'));
      fs.chmodSync(base, 0o700);
      fixtureRoots.add(base);

      const symlinkApi = createSourceLeaseApi();
      const symlinkWorkspace = symlinkApi.createSourceWorkspace({ workspaceDir: path.join(base, 'symlink-workspace') });
      fs.rmdirSync(symlinkWorkspace.roots.A);
      fs.symlinkSync(symlinkWorkspace.roots.N, symlinkWorkspace.roots.A);
      expectCode(() => symlinkApi.createTemporarySourceSession({
        sessionDir: path.join(base, 'symlink-session'), roots: symlinkWorkspace.roots,
        namedWriters: { node: { executable: 'node' } }, ownedWorkspace: symlinkWorkspace
      }), 'SOURCE_LEASE_ROOT_INVALID');

      for (const [name, changedLookup] of [
        ['during-private-check', 3],
        ['during-workspace-root-check', 6]
      ]) {
        const injected = mutableFs();
        const api = createSourceLeaseApi({ fs: injected.fs });
        const workspaceDir = path.join(base, name);
        let lookups = 0;
        injected.overrides.lstatSync = (file, ...args) => {
          const stat = fs.lstatSync(file, ...args);
          if (file === workspaceDir && stat.isDirectory() && ++lookups === changedLookup) {
            return statWith(stat, { ino: stat.ino + 1n });
          }
          return stat;
        };
        expectCode(() => api.createSourceWorkspace({ workspaceDir }), 'SOURCE_LEASE_DIRECTORY_REPLACED');
      }

      for (const [name, changedLookup] of [
        ['during-root-permission-check', 6],
        ['during-normalized-root-check', 7]
      ]) {
        const injected = mutableFs();
        const api = createSourceLeaseApi({ fs: injected.fs });
        const workspaceDir = path.join(base, name);
        const rootA = path.join(workspaceDir, 'A');
        let rootLookups = 0;
        injected.overrides.lstatSync = (file, ...args) => {
          const stat = fs.lstatSync(file, ...args);
          if (file === rootA && stat.isDirectory() && ++rootLookups === changedLookup) {
            return statWith(stat, { ino: stat.ino + 1n });
          }
          return stat;
        };
        expectCode(() => api.createSourceWorkspace({ workspaceDir }), 'SOURCE_LEASE_DIRECTORY_REPLACED');
      }
    });

    test('session allocation binds the directory and anchor inode before writing further metadata', () => {
      const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gaia-session-allocation-'));
      fs.chmodSync(base, 0o700);
      fixtureRoots.add(base);

      const sessionDirFs = mutableFs();
      const sessionDirApi = createSourceLeaseApi({ fs: sessionDirFs.fs });
      const sessionDirWorkspace = makeWorkspace(sessionDirApi, base, 'session-dir-workspace');
      const sessionDir = path.join(base, 'session-dir-check');
      let directoryLookups = 0;
      sessionDirFs.overrides.lstatSync = (file, ...args) => {
        const stat = fs.lstatSync(file, ...args);
        if (file === sessionDir && stat.isDirectory() && ++directoryLookups === 6) {
          return statWith(stat, { ino: stat.ino + 1n });
        }
        return stat;
      };
      expectCode(() => sessionDirApi.createTemporarySourceSession({
        sessionDir, roots: sessionDirWorkspace.roots,
        namedWriters: { node: { executable: 'node' } }, ownedWorkspace: sessionDirWorkspace
      }), 'SOURCE_LEASE_DIRECTORY_REPLACED');

      const anchorFs = mutableFs();
      const anchorApi = createSourceLeaseApi({ fs: anchorFs.fs });
      const anchorWorkspace = makeWorkspace(anchorApi, base, 'anchor-identity-workspace');
      const anchorSessionDir = path.join(base, 'anchor-identity-session');
      const anchorPath = path.join(anchorSessionDir, SOURCE_ANCHOR_BASENAME);
      let anchorLookups = 0;
      anchorFs.overrides.lstatSync = (file, ...args) => {
        const stat = fs.lstatSync(file, ...args);
        if (file === anchorPath && ++anchorLookups === 2) return statWith(stat, { ino: stat.ino + 1n });
        return stat;
      };
      expectCode(() => anchorApi.createTemporarySourceSession({
        sessionDir: anchorSessionDir, roots: anchorWorkspace.roots,
        namedWriters: { node: { executable: 'node' } }, ownedWorkspace: anchorWorkspace
      }), 'SOURCE_LEASE_ANCHOR_REPLACED');
    });

    test('temporary workspace and session creation clean up partial files and reject anchor/record failures', () => {
      const anchorFs = mutableFs();
      const anchorApi = createSourceLeaseApi({ fs: anchorFs.fs });
      const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gaia-source-create-failure-'));
      fs.chmodSync(base, 0o700);
      fixtureRoots.add(base);
      const workspace = makeWorkspace(anchorApi, base, 'anchor-workspace');
      anchorFs.overrides.openSync = (file, ...args) => {
        if (file.endsWith(SOURCE_ANCHOR_BASENAME)) throw Object.assign(new Error('anchor create denied'), { code: 'EACCES' });
        return fs.openSync(file, ...args);
      };
      expectCode(() => anchorApi.createTemporarySourceSession({
        sessionDir: path.join(base, 'anchor-failure'), roots: workspace.roots,
        namedWriters: { node: { executable: 'node' } }, ownedWorkspace: workspace
      }), 'SOURCE_LEASE_SESSION_CREATE_FAILED');
      expect(fs.existsSync(path.join(base, 'anchor-failure'))).toBe(false);

      const recordFs = mutableFs();
      const recordApi = createSourceLeaseApi({ fs: recordFs.fs });
      const recordWorkspace = makeWorkspace(recordApi, base, 'record-workspace');
      recordFs.overrides.openSync = (file, ...args) => {
        if (file.endsWith(SOURCE_SESSION_BASENAME)) throw Object.assign(new Error('record create denied'), { code: 'EACCES' });
        return fs.openSync(file, ...args);
      };
      expectCode(() => recordApi.createTemporarySourceSession({
        sessionDir: path.join(base, 'record-failure'), roots: recordWorkspace.roots,
        namedWriters: { node: { executable: 'node' } }, ownedWorkspace: recordWorkspace
      }), 'SOURCE_LEASE_SESSION_CREATE_FAILED');
      expect(fs.existsSync(path.join(base, 'record-failure'))).toBe(false);

      const randomApi = createSourceLeaseApi({ crypto: { ...require('crypto'), randomBytes: () => Buffer.alloc(0) } });
      const randomWorkspace = makeWorkspace(randomApi, base, 'random-workspace');
      expectCode(() => randomApi.createTemporarySourceSession({
        sessionDir: path.join(base, 'random-failure'), roots: randomWorkspace.roots,
        namedWriters: { node: { executable: 'node' } }, ownedWorkspace: randomWorkspace
      }), 'SOURCE_LEASE_SESSION_CREATE_FAILED');
      expect(fs.existsSync(path.join(base, 'random-failure'))).toBe(false);

      const freshWorkspace = createSourceWorkspace({ workspaceDir: path.join(base, 'fresh-workspace') });
      const sessionDirAlreadyExists = path.join(base, 'existing-session-dir');
      fs.mkdirSync(sessionDirAlreadyExists, { mode: 0o700 });
      fs.chmodSync(sessionDirAlreadyExists, 0o700);
      expectCode(() => createTemporarySourceSession({
        sessionDir: sessionDirAlreadyExists, roots: freshWorkspace.roots,
        namedWriters: { node: { executable: 'node' } }, ownedWorkspace: freshWorkspace
      }), 'SOURCE_LEASE_SESSION_NOT_FRESH');
      expectCode(() => createTemporarySourceSession({
        sessionDir: path.join(base, 'bad-spawn'), roots: freshWorkspace.roots,
        namedWriters: { node: { executable: 'node' } }, ownedWorkspace: freshWorkspace, spawn: null
      }), 'SOURCE_LEASE_INPUT_INVALID');
      freshWorkspace.close();

      const mkdirFs = Object.create(fs);
      const failedSessionDir = path.join(base, 'session-mkdir-denied');
      Object.defineProperty(mkdirFs, 'mkdirSync', { value: (directory, options) => {
        if (directory === failedSessionDir) throw Object.assign(new Error('mkdir denied'), { code: 'EACCES' });
        return fs.mkdirSync(directory, options);
      } });
      const mkdirApi = createSourceLeaseApi({ fs: mkdirFs });
      const mkdirWorkspace = makeWorkspace(mkdirApi, base, 'mkdir-workspace');
      expectCode(() => mkdirApi.createTemporarySourceSession({
        sessionDir: failedSessionDir, roots: mkdirWorkspace.roots,
        namedWriters: { node: { executable: 'node' } }, ownedWorkspace: mkdirWorkspace
      }), 'EACCES');

      const anchorRaceFs = mutableFs();
      const anchorRaceApi = createSourceLeaseApi({ fs: anchorRaceFs.fs });
      const anchorRaceWorkspace = makeWorkspace(anchorRaceApi, base, 'anchor-race-workspace');
      const racedAnchorPath = path.join(base, 'anchor-race-session', SOURCE_ANCHOR_BASENAME);
      anchorRaceFs.overrides.openSync = (file, ...args) => {
        if (file === racedAnchorPath) {
          const fd = fs.openSync(file, ...args);
          fs.writeFileSync(fd, 'foreign-anchor-bytes');
          fs.closeSync(fd);
          throw Object.assign(new Error('raced exclusive create'), { code: 'EEXIST' });
        }
        return fs.openSync(file, ...args);
      };
      expectCode(() => anchorRaceApi.createTemporarySourceSession({
        sessionDir: path.join(base, 'anchor-race-session'), roots: anchorRaceWorkspace.roots,
        namedWriters: { node: { executable: 'node' } }, ownedWorkspace: anchorRaceWorkspace
      }), 'SOURCE_LEASE_SESSION_NOT_FRESH');
      expect(fs.readFileSync(racedAnchorPath, 'utf8')).toBe('foreign-anchor-bytes');

      const recordRaceFs = mutableFs();
      const recordRaceApi = createSourceLeaseApi({ fs: recordRaceFs.fs });
      const recordRaceWorkspace = makeWorkspace(recordRaceApi, base, 'record-race-workspace');
      const racedRecordPath = path.join(base, 'record-race-session', SOURCE_SESSION_BASENAME);
      recordRaceFs.overrides.openSync = (file, ...args) => {
        if (file === racedRecordPath) {
          const fd = fs.openSync(file, ...args);
          fs.writeFileSync(fd, 'foreign-record-bytes');
          fs.closeSync(fd);
          throw Object.assign(new Error('raced record create'), { code: 'EEXIST' });
        }
        return fs.openSync(file, ...args);
      };
      expectCode(() => recordRaceApi.createTemporarySourceSession({
        sessionDir: path.join(base, 'record-race-session'), roots: recordRaceWorkspace.roots,
        namedWriters: { node: { executable: 'node' } }, ownedWorkspace: recordRaceWorkspace
      }), 'SOURCE_LEASE_SESSION_NOT_FRESH');
      expect(fs.readFileSync(racedRecordPath, 'utf8')).toBe('foreign-record-bytes');

      const replacedFs = mutableFs();
      const replacedApi = createSourceLeaseApi({ fs: replacedFs.fs });
      const replacedWorkspace = makeWorkspace(replacedApi, base, 'replaced-session-workspace');
      const replacedSessionDir = path.join(base, 'replaced-session-dir');
      const movedSessionDir = `${replacedSessionDir}.moved`;
      const foreignEntry = path.join(replacedSessionDir, 'foreign-entry');
      const replacedAnchorPath = path.join(replacedSessionDir, SOURCE_ANCHOR_BASENAME);
      let anchorFd;
      let replacedDirectory = false;
      replacedFs.overrides.openSync = (file, ...args) => {
        const fd = fs.openSync(file, ...args);
        if (file === replacedAnchorPath) anchorFd = fd;
        return fd;
      };
      replacedFs.overrides.fstatSync = (fd, ...args) => {
        const stat = fs.fstatSync(fd, ...args);
        if (fd === anchorFd && !replacedDirectory) {
          replacedDirectory = true;
          fs.renameSync(replacedSessionDir, movedSessionDir);
          fs.mkdirSync(replacedSessionDir, { mode: 0o700 });
          fs.chmodSync(replacedSessionDir, 0o700);
          fs.writeFileSync(foreignEntry, 'replacement-directory-bytes');
        }
        return stat;
      };
      expectCode(() => replacedApi.createTemporarySourceSession({
        sessionDir: replacedSessionDir, roots: replacedWorkspace.roots,
        namedWriters: { node: { executable: 'node' } }, ownedWorkspace: replacedWorkspace
      }), 'SOURCE_LEASE_DIRECTORY_REPLACED');
      expect(fs.readFileSync(foreignEntry, 'utf8')).toBe('replacement-directory-bytes');
      expect(fs.existsSync(path.join(movedSessionDir, SOURCE_ANCHOR_BASENAME))).toBe(true);

      const falseyCleanupFs = Object.create(fs);
      const falseyAnchorPath = path.join(base, 'falsey-cleanup-session', SOURCE_ANCHOR_BASENAME);
      let falseyAnchorFd;
      Object.defineProperty(falseyCleanupFs, 'openSync', { value: (file, ...args) => {
        const fd = fs.openSync(file, ...args);
        if (file === falseyAnchorPath) falseyAnchorFd = fd;
        return fd;
      } });
      Object.defineProperty(falseyCleanupFs, 'fchmodSync', { value: (fd, mode) => {
        if (fd === falseyAnchorFd) throw null;
        return fs.fchmodSync(fd, mode);
      } });
      Object.defineProperty(falseyCleanupFs, 'closeSync', { value: fd => {
        fs.closeSync(fd);
        if (fd === falseyAnchorFd) throw null;
      } });
      const falseyCleanupApi = createSourceLeaseApi({ fs: falseyCleanupFs });
      const falseyCleanupWorkspace = makeWorkspace(falseyCleanupApi, base, 'falsey-cleanup-workspace');
      let falseyFailure;
      try {
        falseyCleanupApi.createTemporarySourceSession({
          sessionDir: path.join(base, 'falsey-cleanup-session'), roots: falseyCleanupWorkspace.roots,
          namedWriters: { node: { executable: 'node' } }, ownedWorkspace: falseyCleanupWorkspace
        });
      } catch (error) {
        falseyFailure = error;
      }
      expect(falseyFailure).toBeInstanceOf(AggregateError);
      expect(falseyFailure).toMatchObject({ code: 'SOURCE_LEASE_SESSION_CREATE_FAILED' });
      expect(falseyFailure.errors).toHaveLength(2);
      expect(falseyFailure.errors[0].cause).toBeNull();
      expect(falseyFailure.errors[1]).toBeNull();
      expect(fs.existsSync(path.join(base, 'falsey-cleanup-session'))).toBe(false);

      const workspaceCleanupFs = Object.create(fs);
      const workspaceDir = path.join(base, 'replacement-workspace-dir');
      const rootA = path.join(workspaceDir, 'A');
      const movedRootA = `${rootA}.moved`;
      const rootSentinel = path.join(rootA, 'foreign-entry');
      let rootReplaced = false;
      Object.defineProperty(workspaceCleanupFs, 'chmodSync', { value: (directory, mode) => {
        if (directory === rootA && !rootReplaced) {
          rootReplaced = true;
          fs.renameSync(rootA, movedRootA);
          fs.mkdirSync(rootA, { mode: 0o700 });
          fs.chmodSync(rootA, 0o700);
          fs.writeFileSync(rootSentinel, 'foreign-root-bytes');
          throw new Error('root chmod failed after replacement');
        }
        return fs.chmodSync(directory, mode);
      } });
      const workspaceCleanupApi = createSourceLeaseApi({ fs: workspaceCleanupFs });
      let workspaceCleanupFailure;
      try {
        workspaceCleanupApi.createSourceWorkspace({ workspaceDir });
      } catch (error) {
        workspaceCleanupFailure = error;
      }
      expect(workspaceCleanupFailure).toBeInstanceOf(AggregateError);
      expect(workspaceCleanupFailure.code).toBe('SOURCE_LEASE_CLEANUP_FAILED');
      expect(workspaceCleanupFailure.errors[0]).toMatchObject({ message: 'root chmod failed after replacement' });
      expect(workspaceCleanupFailure.errors.slice(1)).toEqual(expect.arrayContaining([
        expect.objectContaining({ code: 'ENOTEMPTY' })
      ]));
      expect(fs.readFileSync(rootSentinel, 'utf8')).toBe('foreign-root-bytes');

      const anchorChmodFs = Object.create(fs);
      let anchorChmodFd;
      const anchorChmodPath = path.join(base, 'anchor-chmod-session', SOURCE_ANCHOR_BASENAME);
      Object.defineProperty(anchorChmodFs, 'openSync', { value: (file, ...args) => {
        const fd = fs.openSync(file, ...args);
        if (file === anchorChmodPath) anchorChmodFd = fd;
        return fd;
      } });
      Object.defineProperty(anchorChmodFs, 'fchmodSync', { value: (fd, mode) => {
        if (fd === anchorChmodFd) throw Object.assign(new Error('anchor chmod failed after open'), { code: 'SOURCE_LEASE_TEST' });
        return fs.fchmodSync(fd, mode);
      } });
      const anchorChmodApi = createSourceLeaseApi({ fs: anchorChmodFs });
      const anchorChmodWorkspace = makeWorkspace(anchorChmodApi, base, 'anchor-chmod-workspace');
      expectCode(() => anchorChmodApi.createTemporarySourceSession({
        sessionDir: path.join(base, 'anchor-chmod-session'), roots: anchorChmodWorkspace.roots,
        namedWriters: { node: { executable: 'node' } }, ownedWorkspace: anchorChmodWorkspace
      }), 'SOURCE_LEASE_TEST');

      const recordChmodFs = Object.create(fs);
      let recordChmodFd;
      const recordChmodPath = path.join(base, 'record-chmod-session', SOURCE_SESSION_BASENAME);
      Object.defineProperty(recordChmodFs, 'openSync', { value: (file, ...args) => {
        const fd = fs.openSync(file, ...args);
        if (file === recordChmodPath) recordChmodFd = fd;
        return fd;
      } });
      Object.defineProperty(recordChmodFs, 'fchmodSync', { value: (fd, mode) => {
        if (fd === recordChmodFd) throw Object.assign(new Error('record chmod failed after open'), { code: 'SOURCE_LEASE_TEST' });
        return fs.fchmodSync(fd, mode);
      } });
      const recordChmodApi = createSourceLeaseApi({ fs: recordChmodFs });
      const recordChmodWorkspace = makeWorkspace(recordChmodApi, base, 'record-chmod-workspace');
      expectCode(() => recordChmodApi.createTemporarySourceSession({
        sessionDir: path.join(base, 'record-chmod-session'), roots: recordChmodWorkspace.roots,
        namedWriters: { node: { executable: 'node' } }, ownedWorkspace: recordChmodWorkspace
      }), 'SOURCE_LEASE_TEST');
    });

    test('rejects caller-forged ownership, foreign roots, stale workspace, and an existing workspace', () => {
      const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gaia-workspace-forgery-'));
      fs.chmodSync(base, 0o700);
      fixtureRoots.add(base);
      const workspace = createSourceWorkspace({ workspaceDir: path.join(base, 'workspace') });
      const sessionOptions = {
        sessionDir: path.join(base, 'session'),
        roots: workspace.roots,
        namedWriters: { node: { executable: 'node' } },
        ownedWorkspace: workspace
      };
      expectCode(() => createTemporarySourceSession({ ...sessionOptions, ownedWorkspace: { ...workspace, owned: true } }), 'SOURCE_LEASE_WORKSPACE_OWNERSHIP_REQUIRED');
      const otherWorkspace = createSourceWorkspace({ workspaceDir: path.join(base, 'other-workspace') });
      expectCode(() => createTemporarySourceSession({ ...sessionOptions, roots: otherWorkspace.roots }), 'SOURCE_LEASE_ROOT_MISMATCH');
      otherWorkspace.close();
      workspace.close();
      expectCode(() => createTemporarySourceSession(sessionOptions), 'SOURCE_LEASE_WORKSPACE_OWNERSHIP_REQUIRED');
      expectCode(() => createSourceWorkspace({ workspaceDir: path.join(base, 'workspace') }), 'SOURCE_LEASE_WORKSPACE_NOT_FRESH');
    });

    test('validates session arguments, finite named writers, and private paths', () => {
      const source = makeSource();
      expectCode(() => source.session.launchWriter('unknown', []), 'SOURCE_LEASE_WRITER_UNKNOWN');
      expectCode(() => source.session.launchWriter('node', ['-e', 'process.exit(0)']), 'SOURCE_LEASE_WRITER_ARGUMENTS_INVALID');
      const dataRootScript = path.join(source.roots.N, 'runner.js');
      // In a private gate checkout TMPDIR is repository-local. Make this a real
      // data-root file so both layouts test ownership rejection, not ENOENT.
      fs.writeFileSync(dataRootScript, 'process.exit(99);\n', { mode: 0o600 });
      expectCode(() => source.session.launchWriter('node', [dataRootScript]), 'SOURCE_LEASE_WRITER_ARGUMENTS_INVALID');
      expectCode(() => source.session.launchWriter('ffmpeg', ['\0bad']), 'SOURCE_LEASE_WRITER_ARGUMENTS_INVALID');
      expectCode(() => source.session.launchWriter('ffmpeg', Array(129).fill('arg')), 'SOURCE_LEASE_WRITER_ARGUMENTS_INVALID');
      expectCode(() => source.session.launchWriter('ffmpeg', [1]), 'SOURCE_LEASE_WRITER_ARGUMENTS_INVALID');
      expectCode(() => source.session.launchWriter('ffmpeg', [], { shell: true }), 'SOURCE_LEASE_SPAWN_OPTIONS_INVALID');
      expectCode(() => source.api.createTemporarySourceSession({
        sessionDir: path.join(source.base, 'second-session'), roots: source.roots,
        namedWriters: { node: { executable: 'node' } }, ownedWorkspace: source.workspace
      }), 'SOURCE_LEASE_BUSY');
      source.session.close();
      expectCode(() => source.api.createTemporarySourceSession({
        sessionDir: source.base,
        roots: source.roots,
        namedWriters: { node: { executable: 'node' } },
        ownedWorkspace: source.workspace
      }), 'SOURCE_LEASE_SESSION_PATH_INVALID');
      expectCode(() => createSourceLeaseApi().createTemporarySourceSession({}), 'SOURCE_LEASE_WORKSPACE_OWNERSHIP_REQUIRED');
      expectCode(() => createSourceLeaseApi().createSourceWorkspace({ workspaceDir: 'relative' }), 'SOURCE_LEASE_PATH_INVALID');
      const source2 = makeSource();
      source2.session.close();
      expectCode(() => source2.session.launchWriter('node', [SOURCE_LEASE_CHILD]), 'SOURCE_LEASE_SESSION_CLOSED');
      expectCode(() => source2.api.createTemporarySourceSession({
        sessionDir: path.join(source2.base, 'other-session'), roots: source2.roots,
        namedWriters: { arbitrary: { executable: '/bin/sh' } }, ownedWorkspace: source2.workspace
      }), 'SOURCE_LEASE_WRITERS_INVALID');
      expect(Object.keys(source2.session).sort()).toEqual(['close', 'launchWriter', 'roots', 'sessionPath']);
      expectCode(() => source2.api.createTemporarySourceSession({
        sessionDir: path.join(source2.base, 'empty-writers'), roots: source2.roots,
        namedWriters: {}, ownedWorkspace: source2.workspace
      }), 'SOURCE_LEASE_WRITERS_INVALID');
      expectCode(() => source2.api.createTemporarySourceSession({
        sessionDir: path.join(source2.base, 'bad-name'), roots: source2.roots,
        namedWriters: { 'Bad Name': { executable: 'node' } }, ownedWorkspace: source2.workspace
      }), 'SOURCE_LEASE_WRITERS_INVALID');
      expectCode(() => source2.api.createTemporarySourceSession({
        sessionDir: path.join(source2.base, 'bad-count'), roots: source2.roots,
        namedWriters: Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`writer-${index}`, { executable: 'node' }])),
        ownedWorkspace: source2.workspace
      }), 'SOURCE_LEASE_WRITERS_INVALID');
      expectCode(() => source2.api.createTemporarySourceSession({
        sessionDir: path.join(source2.base, 'bad-symbol-name'), roots: source2.roots,
        namedWriters: { [Symbol('bad')]: { executable: 'node' } }, ownedWorkspace: source2.workspace
      }), 'SOURCE_LEASE_INPUT_INVALID');
    });

    test('rejects a non-regular repository JavaScript writer target', () => {
      const injected = mutableFs();
      const api = createSourceLeaseApi({ fs: injected.fs });
      const source = makeSource({ api, spawnImpl: () => new EventEmitter() });
      const realLstat = fs.lstatSync.bind(fs);
      injected.overrides.lstatSync = (file, ...args) => {
        const stat = realLstat(file, ...args);
        return file === SOURCE_MODULE ? statWith(stat, { isFile: () => false }) : stat;
      };
      expectCode(() => source.session.launchWriter('node', [SOURCE_MODULE]), 'SOURCE_LEASE_WRITER_ARGUMENTS_INVALID');
    });

    test('rechecks source-root ancestors and exact caller-provided roots during session creation', () => {
      const injected = mutableFs();
      const api = createSourceLeaseApi({ fs: injected.fs });
      const source = makeSource({ api });
      const workspacePath = source.workspace.workspaceDir;
      injected.overrides.realpathSync = candidate => candidate === workspacePath
        ? `${candidate}.alias` : fs.realpathSync(candidate);
      expectCode(() => holdFromFixture(source), 'SOURCE_LEASE_PATH_UNSAFE');

      const explicit = makeSource();
      explicit.session.close();
      expectCode(() => explicit.api.createTemporarySourceSession({
        sessionDir: path.join(explicit.base, 'missing-root'),
        roots: { N: explicit.roots.N, R: explicit.roots.R, T: explicit.roots.T },
        namedWriters: { node: { executable: 'node' } }, ownedWorkspace: explicit.workspace
      }), 'SOURCE_LEASE_ROOTS_REQUIRED');
    });
});
