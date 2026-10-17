'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  createSourceLeaseApi,
  createSourceWorkspace
} = require('../lib/source-lease');
const {
  createOperationContext,
  canonicalProtectionPath,
  readBoundedFile,
  hashBoundedFile
} = require('../lib/backup-recovery/resources');

describe('Sticky and Writable Ancestor Permission Gates', () => {
  const allocatedDirs = new Set();

  function makeIsolatedRoot(prefix = 'sticky-ancestor-test-') {
    const candidateBase = fs.realpathSync(os.tmpdir());
    const dir = fs.mkdtempSync(path.join(candidateBase, prefix));
    fs.chmodSync(dir, 0o700);
    allocatedDirs.add(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of allocatedDirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (_) {
        // ignore cleanup errors on best effort
      }
    }
    allocatedDirs.clear();
  });

  describe('source-lease assertNoUnsafeAncestorWrites', () => {
    test('rejects a self-owned ancestor with sticky bit (mode 01777) because uid !== 0n', () => {
      const root = makeIsolatedRoot('lease-sticky-reject-');
      const stickyAncestor = path.join(root, 'sticky-ancestor-01777');
      fs.mkdirSync(stickyAncestor, { mode: 0o1777 });
      fs.chmodSync(stickyAncestor, 0o1777);

      const parentDir = path.join(stickyAncestor, 'workspace-parent');
      fs.mkdirSync(parentDir, { mode: 0o700 });

      const sentinelFile = path.join(parentDir, 'owned-foreign-sentinel.txt');
      fs.writeFileSync(sentinelFile, 'preserve-sentinel-data', { mode: 0o600 });

      const api = createSourceLeaseApi();
      const targetWorkspace = path.join(parentDir, 'target-workspace');

      expect(() => {
        api.createSourceWorkspace({ workspaceDir: targetWorkspace });
      }).toThrow(expect.objectContaining({
        code: 'SOURCE_LEASE_PATH_UNSAFE'
      }));

      expect(fs.existsSync(targetWorkspace)).toBe(false);
      expect(fs.readFileSync(sentinelFile, 'utf8')).toBe('preserve-sentinel-data');
    });

    test('rejects a self-owned ancestor with non-sticky group/other write permissions (mode 0777)', () => {
      const root = makeIsolatedRoot('lease-writable-reject-');
      const writableAncestor = path.join(root, 'writable-ancestor-0777');
      fs.mkdirSync(writableAncestor, { mode: 0o777 });
      fs.chmodSync(writableAncestor, 0o777);

      const parentDir = path.join(writableAncestor, 'workspace-parent');
      fs.mkdirSync(parentDir, { mode: 0o700 });

      const sentinelFile = path.join(parentDir, 'owned-foreign-sentinel.txt');
      fs.writeFileSync(sentinelFile, 'preserve-sentinel-data-2', { mode: 0o600 });

      const api = createSourceLeaseApi();
      const targetWorkspace = path.join(parentDir, 'target-workspace');

      expect(() => {
        api.createSourceWorkspace({ workspaceDir: targetWorkspace });
      }).toThrow(expect.objectContaining({
        code: 'SOURCE_LEASE_PATH_UNSAFE'
      }));

      expect(fs.existsSync(targetWorkspace)).toBe(false);
      expect(fs.readFileSync(sentinelFile, 'utf8')).toBe('preserve-sentinel-data-2');
    });

    test('admits a sticky root ancestor when uid === 0n on real host /tmp or synthetic fs', () => {
      // 1. Synthetic FS test to guarantee portability in any runner layout
      const root = makeIsolatedRoot('lease-sticky-synth-');
      const ancestor = path.join(root, 'synth-sticky-ancestor');
      fs.mkdirSync(ancestor, { mode: 0o700 });
      const parentDir = path.join(ancestor, 'workspace-parent');
      fs.mkdirSync(parentDir, { mode: 0o700 });

      const injectedFs = Object.create(fs);
      injectedFs.lstatSync = (target, opts) => {
        const stat = fs.lstatSync(target, opts);
        if (target === ancestor) {
          const clone = Object.create(Object.getPrototypeOf(stat));
          Object.assign(clone, stat);
          const isBig = typeof stat.mode === 'bigint';
          clone.mode = isBig ? ((stat.mode & ~0o7777n) | 0o1777n) : ((stat.mode & ~0o7777) | 0o1777);
          clone.uid = isBig ? 0n : 0;
          return clone;
        }
        return stat;
      };

      const syntheticApi = createSourceLeaseApi({ fs: injectedFs });
      const targetWorkspace = path.join(parentDir, 'target-workspace');
      const workspace = syntheticApi.createSourceWorkspace({ workspaceDir: targetWorkspace });
      expect(typeof workspace.roots).toBe('object');
      expect(fs.existsSync(targetWorkspace)).toBe(true);
      expect(workspace.close()).toBe(true);

      // 2. Real host /tmp if root-owned sticky
      const realTmp = fs.existsSync('/tmp') ? fs.realpathSync('/tmp') : null;
      if (realTmp) {
        const tmpStat = fs.lstatSync(realTmp, { bigint: true });
        if (tmpStat.uid === 0n && (Number(tmpStat.mode & 0o7777n) & 0o1000) !== 0) {
          const hostBase = fs.mkdtempSync(path.join(realTmp, 'host-sticky-lease-'));
          fs.chmodSync(hostBase, 0o700);
          allocatedDirs.add(hostBase);

          const hostApi = createSourceLeaseApi();
          const hostWs = hostApi.createSourceWorkspace({ workspaceDir: path.join(hostBase, 'ws') });
          expect(typeof hostWs.roots).toBe('object');
          expect(hostWs.close()).toBe(true);
        }
      }
    });

    test('refuses group/other write permissions on own root directory', () => {
      const root = makeIsolatedRoot('lease-root-mode-');
      const targetDir = path.join(root, 'target-01777');
      fs.mkdirSync(targetDir, { mode: 0o1777 });
      fs.chmodSync(targetDir, 0o1777);

      const api = createSourceLeaseApi();
      expect(() => {
        api.createSourceWorkspace({ workspaceDir: targetDir });
      }).toThrow(expect.objectContaining({
        code: 'SOURCE_LEASE_WORKSPACE_NOT_FRESH'
      }));
    });
  });

  describe('backup-recovery resources inspectChain', () => {
    test('rejects a self-owned ancestor with sticky bit (mode 01777) because uid !== 0n', () => {
      const root = makeIsolatedRoot('res-sticky-reject-');
      const stickyAncestor = path.join(root, 'sticky-ancestor-01777');
      fs.mkdirSync(stickyAncestor, { mode: 0o1777 });
      fs.chmodSync(stickyAncestor, 0o1777);

      const scratchParent = path.join(stickyAncestor, 'scratch-parent');
      fs.mkdirSync(scratchParent, { mode: 0o700 });

      const sentinelFile = path.join(scratchParent, 'owned-foreign-sentinel.txt');
      fs.writeFileSync(sentinelFile, 'preserve-resources-data', { mode: 0o600 });

      expect(() => {
        createOperationContext({ scratchParent });
      }).toThrow(expect.objectContaining({
        code: 'PATH_UNSAFE'
      }));

      expect(() => {
        readBoundedFile({ root: scratchParent, relativePath: 'owned-foreign-sentinel.txt', maxBytes: 100 });
      }).toThrow(expect.objectContaining({
        code: 'PATH_UNSAFE'
      }));

      expect(() => {
        hashBoundedFile({ root: scratchParent, relativePath: 'owned-foreign-sentinel.txt', maxBytes: 100 });
      }).toThrow(expect.objectContaining({
        code: 'PATH_UNSAFE'
      }));

      expect(fs.readFileSync(sentinelFile, 'utf8')).toBe('preserve-resources-data');
    });

    test('rejects a self-owned ancestor with non-sticky group/other write permissions (mode 0777)', () => {
      const root = makeIsolatedRoot('res-writable-reject-');
      const writableAncestor = path.join(root, 'writable-ancestor-0777');
      fs.mkdirSync(writableAncestor, { mode: 0o777 });
      fs.chmodSync(writableAncestor, 0o777);

      const scratchParent = path.join(writableAncestor, 'scratch-parent');
      fs.mkdirSync(scratchParent, { mode: 0o700 });

      const sentinelFile = path.join(scratchParent, 'owned-foreign-sentinel.txt');
      fs.writeFileSync(sentinelFile, 'preserve-resources-data-2', { mode: 0o600 });

      expect(() => {
        createOperationContext({ scratchParent });
      }).toThrow(expect.objectContaining({
        code: 'PATH_UNSAFE'
      }));

      expect(fs.readFileSync(sentinelFile, 'utf8')).toBe('preserve-resources-data-2');
    });

    test('admits a sticky root ancestor when uid === 0n on real host /tmp or synthetic fs', async () => {
      // 1. Synthetic FS test to guarantee portability in any runner layout
      const root = makeIsolatedRoot('res-sticky-synth-');
      const ancestor = path.join(root, 'synth-sticky-ancestor');
      fs.mkdirSync(ancestor, { mode: 0o700 });
      const scratchParent = path.join(ancestor, 'scratch-parent');
      fs.mkdirSync(scratchParent, { mode: 0o700 });

      const injectedFs = Object.create(fs);
      injectedFs.lstatSync = (target, opts) => {
        const stat = fs.lstatSync(target, opts);
        if (target === ancestor) {
          const clone = Object.create(Object.getPrototypeOf(stat));
          Object.assign(clone, stat);
          const isBig = typeof stat.mode === 'bigint';
          clone.mode = isBig ? ((stat.mode & ~0o7777n) | 0o1777n) : ((stat.mode & ~0o7777) | 0o1777);
          clone.uid = isBig ? 0n : 0;
          return clone;
        }
        return stat;
      };

      const ctx = createOperationContext({ scratchParent, fs: injectedFs });
      expect(typeof ctx.dir).toBe('string');
      expect(fs.existsSync(ctx.dir)).toBe(true);
      await ctx.cleanup();
      expect(fs.existsSync(ctx.dir)).toBe(false);

      // 2. Real host /tmp if root-owned sticky
      const realTmp = fs.existsSync('/tmp') ? fs.realpathSync('/tmp') : null;
      if (realTmp) {
        const tmpStat = fs.lstatSync(realTmp, { bigint: true });
        if (tmpStat.uid === 0n && (Number(tmpStat.mode & 0o7777n) & 0o1000) !== 0) {
          const hostBase = fs.mkdtempSync(path.join(realTmp, 'host-sticky-res-'));
          fs.chmodSync(hostBase, 0o700);
          allocatedDirs.add(hostBase);

          const hostCtx = createOperationContext({ scratchParent: hostBase });
          expect(typeof hostCtx.dir).toBe('string');
          expect(fs.existsSync(hostCtx.dir)).toBe(true);
          await hostCtx.cleanup();
          expect(fs.existsSync(hostCtx.dir)).toBe(false);
        }
      }
    });

    test('refuses group/other write permissions on scratchParent itself with SCRATCH_PARENT_INSECURE', () => {
      const root = makeIsolatedRoot('res-own-root-mode-');
      const ownRootSticky = path.join(root, 'own-root-sticky');
      fs.mkdirSync(ownRootSticky, { mode: 0o1777 });
      fs.chmodSync(ownRootSticky, 0o1777);

      expect(() => {
        createOperationContext({ scratchParent: ownRootSticky });
      }).toThrow(expect.objectContaining({
        code: 'SCRATCH_PARENT_INSECURE'
      }));
    });
  });
});
