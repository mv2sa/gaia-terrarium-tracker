'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { fingerprintInputs } = require('../scripts/local-ci/input-fingerprint');
const { captureToolset } = require('../scripts/local-ci/toolchain-inputs');
const { sourceIdentity } = require('../scripts/local-ci/candidate-inputs');
const { createCandidateSnapshot, dependencyFingerprint } = require('../scripts/local-ci/candidate-snapshot');
const { HEADROOM_BYTES } = require('../scripts/local-ci/resource-readiness');
const { snapshotFixtureDirectory } = require('./helpers/local-ci-snapshot-fixture');

describe('Gandalf duplicate-read reduction and fingerprint groups', () => {
  let root, dirA, dirB;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'gandalf-groups-'));
    dirA = path.join(root, 'dirA');
    dirB = path.join(root, 'dirB');
    fs.mkdirSync(dirA);
    fs.mkdirSync(dirB);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const input = (id, filePath, kind = 'file', exclusions) => ({
    id, path: filePath, kind, ...(exclusions ? { exclusions } : {})
  });

  describe('exact subdigest equality', () => {
    it('produces group digests that exactly equal independent fingerprintInputs on the subsets', () => {
      const file1 = path.join(dirA, 'file1.txt');
      const file2 = path.join(dirA, 'file2.txt');
      const subDir = path.join(dirB, 'sub');
      const subFile = path.join(subDir, 'subfile.js');
      const missingOpt = path.join(dirB, 'optional-missing.txt');
      const target = path.join(dirB, 'target.txt');
      const link = path.join(dirA, 'symlink.txt');

      fs.writeFileSync(file1, 'hello file 1');
      fs.writeFileSync(file2, 'hello file 2');
      fs.mkdirSync(subDir);
      fs.writeFileSync(subFile, 'console.log("subfile");');
      fs.writeFileSync(target, 'target content');
      fs.symlinkSync(target, link);

      const inputs = [
        input('inp-file1', file1, 'file'),
        input('inp-file2', file2, 'file'),
        input('inp-tree', dirB, 'tree'),
        input('inp-opt', missingOpt, 'optional-file'),
        input('inp-link', link, 'file')
      ];

      const allowedRoots = [dirA, dirB];

      const independentBase = fingerprintInputs({
        inputs: [inputs[0], inputs[1]],
        allowedRoots
      });
      const independentDeps = fingerprintInputs({
        inputs: [inputs[2]],
        allowedRoots
      });
      const independentOverlap = fingerprintInputs({
        inputs: [inputs[0], inputs[2], inputs[3]],
        allowedRoots
      });

      const combined = fingerprintInputs({
        inputs,
        allowedRoots,
        groups: {
          base: ['inp-file1', 'inp-file2'],
          deps: ['inp-tree'],
          overlap: ['inp-file1', 'inp-tree', 'inp-opt']
        }
      });

      // Group digests match independent runs exactly
      expect(combined.groups.base.digest).toBe(independentBase.digest);
      expect(combined.groups.deps.digest).toBe(independentDeps.digest);
      expect(combined.groups.overlap.digest).toBe(independentOverlap.digest);

      // Group file counts and byte accounting match independent runs
      expect(combined.groups.base.files).toBe(independentBase.files);
      expect(combined.groups.base.bytes).toBe(independentBase.bytes);
      expect(combined.groups.deps.files).toBe(independentDeps.files);
      expect(combined.groups.deps.bytes).toBe(independentDeps.bytes);
      expect(combined.groups.overlap.files).toBe(independentOverlap.files);
      expect(combined.groups.overlap.bytes).toBe(independentOverlap.bytes);

      // Aggregate digest is preserved
      const independentAll = fingerprintInputs({ inputs, allowedRoots });
      expect(combined.digest).toBe(independentAll.digest);
      expect(combined.files).toBe(independentAll.files);
      expect(combined.bytes).toBe(independentAll.bytes);
    });

    it('preserves group digest equivalence with exclusions and aliases', () => {
      const treeA = path.join(dirA, 'tree');
      fs.mkdirSync(treeA);
      fs.mkdirSync(path.join(treeA, 'ignored'));
      fs.writeFileSync(path.join(treeA, 'ignored', 'skip.txt'), 'skip me');
      fs.writeFileSync(path.join(treeA, 'keep.txt'), 'keep me');

      const inputs = [
        input('tree-input', treeA, 'tree', ['ignored']),
        input('file-input', path.join(treeA, 'keep.txt'), 'file')
      ];
      const allowedRoots = [dirA];

      const indTree = fingerprintInputs({ inputs: [inputs[0]], allowedRoots });
      const indFile = fingerprintInputs({ inputs: [inputs[1]], allowedRoots });
      const combined = fingerprintInputs({
        inputs,
        allowedRoots,
        groups: {
          treeGrp: ['tree-input'],
          fileGrp: ['file-input']
        }
      });

      expect(combined.groups.treeGrp.digest).toBe(indTree.digest);
      expect(combined.groups.fileGrp.digest).toBe(indFile.digest);
    });
  });

  describe('readcount reduction and single combined post-discovery capture', () => {
    it('safely deduplicates content reads across groups within a single traversal', () => {
      const sharedFile = path.join(dirA, 'shared.txt');
      fs.writeFileSync(sharedFile, 'shared content for multiple inputs');

      const inputs = [
        input('inp1', sharedFile, 'file'),
        input('inp2', sharedFile, 'file')
      ];
      const allowedRoots = [dirA];

      const readSync = jest.fn(fs.readSync);
      const combined = fingerprintInputs({
        inputs,
        allowedRoots,
        groups: {
          g1: ['inp1'],
          g2: ['inp2']
        },
        fsImpl: { ...fs, readSync }
      });

      // The file was read only once during the combined run (first chunk + EOF = 2 calls)
      // despite being visited in two inputs and groups (which would be 4 calls if un-cached).
      expect(readSync).toHaveBeenCalledTimes(2);
      expect(combined.groups.g1.digest).toBe(fingerprintInputs({ inputs: [inputs[0]], allowedRoots }).digest);
      expect(combined.groups.g2.digest).toBe(fingerprintInputs({ inputs: [inputs[1]], allowedRoots }).digest);
    });

    it('captureToolset reduces traversals from 4 to 2 (1 preliminary, 1 combined post-discovery)', () => {
      const toolRoot = path.join(root, 'toolset');
      const depDir = path.join(toolRoot, 'dependencies/node_modules');
      const venvDir = path.join(toolRoot, 'venv');
      fs.mkdirSync(depDir, { recursive: true });
      fs.mkdirSync(venvDir, { recursive: true });
      fs.writeFileSync(path.join(depDir, 'pkg.js'), 'package code');
      fs.writeFileSync(path.join(venvDir, 'python.py'), 'python code');

      const mockInputs = [
        { id: 'venv', kind: 'tree', path: venvDir }
      ];

      const fingerprintCalls = [];
      const mockFingerprint = jest.fn(options => {
        fingerprintCalls.push(options);
        return fingerprintInputs(options);
      });

      const result = captureToolset({
        root: toolRoot,
        fsImpl: fs,
        run: () => '',
        fingerprintImpl: mockFingerprint,
        discover: () => ({
          execution: { node: '/bin/node', launcherDir: '/bin' },
          inputs: mockInputs,
          env: { CI: '1' },
          glibc: true
        }),
        native: () => [],
        seeds: () => []
      });

      // Exactly 2 calls: preliminary before native discovery, combined after native discovery
      expect(mockFingerprint).toHaveBeenCalledTimes(2);

      // Call 1: preliminary inputs + dependencies, NO groups
      expect(fingerprintCalls[0].groups).toBeUndefined();
      expect(fingerprintCalls[0].inputs.map(i => i.id).sort()).toEqual(['node-dependencies', 'venv']);

      // Call 2: combined post-discovery with groups base and deps
      expect(fingerprintCalls[1].groups).toBeDefined();
      expect(fingerprintCalls[1].groups.base.sort()).toEqual(['node-dependencies', 'venv']);
      expect(fingerprintCalls[1].groups.deps).toEqual(['node-dependencies']);

      // Result digests are valid
      expect(result.toolchainDigest).toMatch(/^[a-f0-9]{64}$/);
      expect(result.dependencyDigest).toMatch(/^[a-f0-9]{64}$/);
      expect(result.accounting.depBytes).toBeGreaterThan(0);
      expect(result.accounting.depFiles).toBeGreaterThan(0);
    });
  });

  describe('native-discovery mutation rejected', () => {
    it('fails with UNSTABLE when files mutate during native discovery', () => {
      const toolRoot = path.join(root, 'toolset-mutation');
      const depDir = path.join(toolRoot, 'dependencies/node_modules');
      const venvDir = path.join(toolRoot, 'venv');
      fs.mkdirSync(depDir, { recursive: true });
      fs.mkdirSync(venvDir, { recursive: true });
      const pkgFile = path.join(depDir, 'pkg.js');
      fs.writeFileSync(pkgFile, 'initial code');

      expect(() => {
        captureToolset({
          root: toolRoot,
          fsImpl: fs,
          run: () => '',
          fingerprintImpl: fingerprintInputs,
          discover: () => ({
            execution: { node: '/bin/node', launcherDir: '/bin' },
            inputs: [{ id: 'venv', kind: 'tree', path: venvDir }],
            env: { CI: '1' },
            glibc: true
          }),
          native: () => {
            // Mutate file during native discovery!
            fs.writeFileSync(pkgFile, 'tampered code during discovery');
            return [];
          },
          seeds: () => []
        });
      }).toThrow(/UNSTABLE/);
    });
  });

  describe('bounds and limits enforcement', () => {
    it('rejects more than 16 groups with GROUPS_INVALID', () => {
      const file = path.join(dirA, 'f.txt');
      fs.writeFileSync(file, 'data');
      const inputs = [input('f', file)];
      const allowedRoots = [dirA];

      const tooManyGroups = {};
      for (let i = 0; i < 17; i++) {
        tooManyGroups[`grp${i}`] = ['f'];
      }

      expect(() => {
        fingerprintInputs({ inputs, allowedRoots, groups: tooManyGroups });
      }).toThrow('GROUPS_INVALID');
    });

    it('enforces aggregate entry, byte and symlink limits during grouped capture', () => {
      const file = path.join(dirA, 'large.txt');
      fs.writeFileSync(file, Buffer.alloc(1000, 'x'));
      const inputs = [input('f', file)];
      const allowedRoots = [dirA];

      expect(() => {
        fingerprintInputs({
          inputs,
          allowedRoots,
          groups: { g1: ['f'] },
          limits: { bytes: 500 }
        });
      }).toThrow('BYTE_LIMIT');

      expect(() => {
        fingerprintInputs({
          inputs,
          allowedRoots,
          groups: { g1: ['f'] },
          limits: { entries: 0 }
        });
      }).toThrow('ENTRY_LIMIT');
    });
  });

  describe('invalid groups validation', () => {
    let file, inputs, allowedRoots;

    beforeEach(() => {
      file = path.join(dirA, 'test.txt');
      fs.writeFileSync(file, 'test');
      inputs = [{ id: 'valid-id', path: file, kind: 'file' }];
      allowedRoots = [dirA];
    });

    it.each([
      ['null', null],
      ['array', ['valid-id']],
      ['number', 42],
      ['string', 'valid-id'],
      ['boolean', true],
      ['empty object', {}]
    ])('rejects non-object or empty groups (%s)', (_, invalidGroup) => {
      expect(() => {
        fingerprintInputs({ inputs, allowedRoots, groups: invalidGroup });
      }).toThrow('GROUPS_INVALID');
    });

    it.each([
      ['empty subset', { g1: [] }],
      ['non-array subset', { g1: 'valid-id' }],
      ['unknown input id', { g1: ['nonexistent-id'] }],
      ['duplicate input id', { g1: ['valid-id', 'valid-id'] }],
      ['invalid group name characters', { 'bad/name': ['valid-id'] }],
      ['empty group name', { '': ['valid-id'] }],
      ['non-string id in subset', { g1: [123] }]
    ])('rejects invalid group configuration (%s)', (_, invalidGroup) => {
      expect(() => {
        fingerprintInputs({ inputs, allowedRoots, groups: invalidGroup });
      }).toThrow('GROUPS_INVALID');
    });
  });

  describe('disk actual copy accounting in candidate snapshot', () => {
    let scratch;

    beforeEach(() => {
      scratch = snapshotFixtureDirectory();
    });

    afterEach(() => {
      scratch?.cleanup();
    });

    it('uses actual copied deps + source bytes rather than entire toolset size for disk space check', () => {
      const gitDir = path.join(root, 'repo');
      fs.mkdirSync(gitDir);
      fs.writeFileSync(path.join(gitDir, 'source.js'), 'console.log("source");');
      fs.writeFileSync(path.join(gitDir, '.gitignore'), 'node_modules/\n');
      const runGit = args => execFileSync('/usr/bin/git', args, {
        cwd: gitDir,
        encoding: 'utf8',
        env: {
          PATH: '/usr/bin:/bin',
          LC_ALL: 'C',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_ATTR_NOSYSTEM: '1',
          GIT_AUTHOR_NAME: 'Fixture',
          GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
          GIT_COMMITTER_NAME: 'Fixture',
          GIT_COMMITTER_EMAIL: 'fixture@example.invalid'
        }
      }).trim();
      runGit(['init', '-q']);
      runGit(['add', '.']);
      runGit(['commit', '-qm', 'fixture']);
      const comparisonBase = runGit(['rev-parse', 'HEAD']);
      const source = sourceIdentity(gitDir);

      const toolRoot = path.join(root, 'tools');
      const depRoot = path.join(toolRoot, 'dependencies/node_modules');
      fs.mkdirSync(depRoot, { recursive: true });
      fs.writeFileSync(path.join(depRoot, 'dep.js'), 'dep content');

      // 20 MB of dependencies, 2.17 GB total toolset bytes
      const actualDepBytes = 20 * 1024 * 1024;
      const entireToolsetBytes = 2170000000;
      const sourceBytes = source.entries.reduce((sum, entry) => sum + fs.lstatSync(path.join(gitDir, entry.path)).size, 0);

      const candidate = {
        candidateTree: source.candidateTree,
        comparisonBase,
        sourceDigest: source.sourceDigest,
        sourceBytes,
        entries: source.entries,
        dependencyRoot: depRoot,
        dependencyDigest: dependencyFingerprint(depRoot),
        accounting: {
          files: 30000,
          bytes: entireToolsetBytes,
          depFiles: 50,
          depBytes: actualDepBytes
        }
      };

      // Available space: enough for (actualDepBytes + sourceBytes + 512MB margin),
      // but NOT enough for (entireToolsetBytes + 512MB margin)!
      const availableSpace = actualDepBytes + sourceBytes + 520 * 1024 * 1024;
      expect(availableSpace).toBeLessThan(entireToolsetBytes + 512 * 1024 * 1024);
      expect(availableSpace).toBeGreaterThan(actualDepBytes + sourceBytes + 512 * 1024 * 1024);

      const statfsSpy = jest.spyOn(fs, 'statfsSync').mockReturnValue({
        bavail: Math.floor(availableSpace / 4096),
        bsize: 4096,
        ffree: 100000
      });
      const resourceObservers = { storage: () => ({ status: 'available', performanceClass: 'solid-state' }),
        quota: () => ({ visibility: 'unavailable', status: 'unknown' }) };

      // Test that createCandidateSnapshot passes the space check and builds a real snapshot cleanly
      // without triggering a racy failing git pack-objects subprocess (EPIPE under heavy load).
      let created = null;
      try {
        created = createCandidateSnapshot({ cwd: gitDir, candidate, scratchParent: scratch.directory, resourceObservers });
        expect(created.resourceReadiness.disk.requiredBytes).toBe(actualDepBytes + sourceBytes + HEADROOM_BYTES);
        expect(fs.existsSync(path.join(created.cwd, 'source.js'))).toBe(true);
      } finally {
        created?.cleanup();
        statfsSpy.mockRestore();
      }

      // Now verify that if space is less than (actualDepBytes + sourceBytes + 512MB), it DOES throw
      const tooLowSpace = actualDepBytes + sourceBytes + 500 * 1024 * 1024; // Less than 512MB margin
      const statfsLowSpy = jest.spyOn(fs, 'statfsSync').mockReturnValue({
        bavail: Math.floor(tooLowSpace / 4096),
        bsize: 4096,
        ffree: 100000
      });

      try {
        expect(() => {
          createCandidateSnapshot({ cwd: gitDir, candidate, scratchParent: scratch.directory, resourceObservers });
        }).toThrow('insufficient disk capacity');
      } finally {
        statfsLowSpy.mockRestore();
      }
    });
  });
});
