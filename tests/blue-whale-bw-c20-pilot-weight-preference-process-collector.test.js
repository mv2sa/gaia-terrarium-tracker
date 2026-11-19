'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');
const assert = require('assert/strict');
const { sourceSnapshot } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-weight-preference-process-evidence');
const { V11ProcessEvidenceCollector } = require('../tools/blue-whale/bw-c20-durable-admission/pilot-weight-preference-process-collector');

describe('BW-v11 empirical evidence completeness boundary', () => {
  let root;
  let collector;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-v11-collector-'));
    collector = new V11ProcessEvidenceCollector();
    collector.targetPath = path.join(root, 'observations.json');
  });
  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(root, { recursive: true });
  });

  test('binds current source bytes, not the stopped84 manifest', () => {
    collector.recordSourceManifest();
    const packet = JSON.parse(fs.readFileSync(collector.targetPath, 'utf8'));
    expect(packet.status).toBe('PARTIAL_RUN');
    expect(packet.sourceManifest.artifacts.some(item => item.path.endsWith('pilot-weight-preference-process-collector.js'))).toBe(true);
    expect(packet.sourceManifest.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(packet.sourceManifest.manifestSha256).toBeUndefined();
  });

  test('source manifest includes SELF even when working copy has zero WIP (clean no-diff state)', () => {
    const origExec = cp.execFileSync.bind(cp);
    const repoRoot = origExec('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
    const selfRel = 'tools/blue-whale/bw-c20-durable-admission/pilot-weight-preference-process-collector.js';
    const selfDiskHash = crypto.createHash('sha256').update(fs.readFileSync(path.join(repoRoot, selfRel))).digest('hex');

    jest.spyOn(cp, 'execFileSync').mockImplementation((cmd, args, opts) => {
      if (cmd === 'git') {
        if (args[0] === 'diff') return '';
        if (args[0] === 'ls-files') return '';
      }
      return origExec(cmd, args, opts);
    });

    const cleanCollector = new V11ProcessEvidenceCollector();
    cleanCollector.targetPath = path.join(root, 'clean-wip.json');
    cleanCollector.recordSourceManifest();
    const packet = JSON.parse(fs.readFileSync(cleanCollector.targetPath, 'utf8'));

    const selfEntry = packet.sourceManifest.artifacts.find(item => item.path === selfRel);
    expect(selfEntry).toBeDefined();
    expect(selfEntry.sha256).toBe(selfDiskHash);

    const requiredHelpers = [
      'tests/blue-whale-bw-c20-pilot-weight-preference-process.test.js',
      'tests/helpers/bw-c20-v11-comparison-negatives.js',
      'tests/helpers/bw-c20-v11-crash-probes.js',
      'tests/helpers/bw-c20-v11-process-supervisor.js',
      'tests/helpers/bw-c20-v11-retained-source-preload.js',
      'tests/helpers/blue-whale-c20-retained-source-view.js',
      'tests/blue-whale-bw-c20-pilot-weight-preference-process-collector.test.js',
      'tests/blue-whale-bw-c20-pilot-weight-preference-raw-oracle.test.js'
    ];
    for (const helper of requiredHelpers) {
      expect(packet.sourceManifest.artifacts.filter(item => item.path === helper)).toHaveLength(1);
    }
  });

  test('source manifest includes simulated staged-only path, hashes actual file, and deduplicates once', () => {
    const origExec = cp.execFileSync.bind(cp);
    const repoRoot = origExec('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
    const readmeRealHash = crypto.createHash('sha256').update(fs.readFileSync(path.join(repoRoot, 'README.md'))).digest('hex');
    const gitCalls = [];

    jest.spyOn(cp, 'execFileSync').mockImplementation((cmd, args, opts) => {
      if (cmd === 'git') {
        gitCalls.push([...args]);
        if (args[0] === 'diff') {
          if (args[1] === 'HEAD') return 'README.md\0README.md\0';
          return '';
        }
        if (args[0] === 'ls-files') return '';
      }
      return origExec(cmd, args, opts);
    });

    const stagedCollector = new V11ProcessEvidenceCollector();
    stagedCollector.targetPath = path.join(root, 'staged-wip.json');
    stagedCollector.recordSourceManifest();
    const packet = JSON.parse(fs.readFileSync(stagedCollector.targetPath, 'utf8'));

    expect(gitCalls.some(args => args[0] === 'diff' && args[1] === 'HEAD')).toBe(true);
    const readmeEntries = packet.sourceManifest.artifacts.filter(item => item.path === 'README.md');
    expect(readmeEntries).toHaveLength(1);
    expect(readmeEntries[0].sha256).toBe(readmeRealHash);
    expect(packet.sourceManifest.artifacts.some(item => item.path.endsWith('pilot-weight-preference-process-collector.js'))).toBe(true);
  });

  test('missing or unreadable staged/changed source path fails closed with actual ENOENT, never silently omitted', () => {
    const origExec = cp.execFileSync.bind(cp);
    jest.spyOn(cp, 'execFileSync').mockImplementation((cmd, args, opts) => {
      if (cmd === 'git') {
        if (args[0] === 'diff' && args[1] === 'HEAD') return 'guaranteed-nonexistent-source-file-xyz.js\0';
        if (args[0] === 'ls-files') return '';
      }
      return origExec(cmd, args, opts);
    });

    expect(() => new V11ProcessEvidenceCollector()).toThrow(expect.objectContaining({ code: 'ENOENT' }));
  });

  test('real temporary Git deletion regression handles staged and unstaged deletions, rejecting dangling symlinks and permission errors', () => {
    const tempRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-temp-git-del-'));
    const origExec = cp.execFileSync.bind(cp);
    const contractModule = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-contract');
    const origInv = contractModule.sourceContractInventory;

    try {
      cp.execFileSync('git', ['init'], { cwd: tempRepo });
      cp.execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: tempRepo });
      cp.execFileSync('git', ['config', 'user.email', 'test@test.com'], { cwd: tempRepo });

      const stagedRel = 'public/app/staged-del.js';
      const unstagedRel = 'public/app/unstaged-del.js';
      const danglingRel = 'public/app/dangling-del.js';

      const fullStaged = path.join(tempRepo, stagedRel);
      const fullUnstaged = path.join(tempRepo, unstagedRel);
      const fullDangling = path.join(tempRepo, danglingRel);

      fs.mkdirSync(path.dirname(fullStaged), { recursive: true });
      const stagedContent = 'export const staged = "staged preimage bytes";\n';
      const unstagedContent = 'export const unstaged = "unstaged preimage bytes";\n';
      const danglingContent = 'export const dangling = "dangling preimage bytes";\n';

      fs.writeFileSync(fullStaged, stagedContent);
      fs.writeFileSync(fullUnstaged, unstagedContent);
      fs.writeFileSync(fullDangling, danglingContent);

      const expectedStagedHash = crypto.createHash('sha256').update(stagedContent).digest('hex');
      const expectedUnstagedHash = crypto.createHash('sha256').update(unstagedContent).digest('hex');

      const OBSERVER_INPUTS = [
        'tools/blue-whale/bw-c20-durable-admission/pilot-weight-preference-process-collector.js',
        'tests/blue-whale-bw-c20-pilot-weight-preference-process.test.js',
        'tests/helpers/bw-c20-v11-comparison-negatives.js',
        'tests/helpers/bw-c20-v11-crash-probes.js',
        'tests/helpers/bw-c20-v11-process-supervisor.js',
      'tests/helpers/bw-c20-v11-retained-source-preload.js',
      'tests/helpers/blue-whale-c20-retained-source-view.js',
        'tests/blue-whale-bw-c20-pilot-weight-preference-process-collector.test.js',
        'tests/blue-whale-bw-c20-pilot-weight-preference-raw-oracle.test.js'
      ];
      for (const rel of OBSERVER_INPUTS) {
        const full = path.join(tempRepo, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, '// observer input placeholder\n');
      }

      cp.execFileSync('git', ['add', '.'], { cwd: tempRepo });
      cp.execFileSync('git', ['commit', '-m', 'initial commit with test files'], { cwd: tempRepo });

      // Perform staged deletion
      cp.execFileSync('git', ['rm', stagedRel], { cwd: tempRepo });
      // Perform unstaged deletion
      fs.unlinkSync(fullUnstaged);

      contractModule.sourceContractInventory = () => ({ care: [] });

      jest.spyOn(cp, 'execFileSync').mockImplementation((cmd, args, opts) => {
        if (cmd === 'git') {
          return origExec('git', args, { ...opts, cwd: tempRepo });
        }
        return origExec(cmd, args, opts);
      });

      // 1. Verify both staged and unstaged deletions produce verified tombstones
      const delCollector = new V11ProcessEvidenceCollector();
      delCollector.targetPath = path.join(root, 'del-obs.json');
      delCollector.recordSourceManifest();
      const packet = JSON.parse(fs.readFileSync(delCollector.targetPath, 'utf8'));

      const stagedTombstone = packet.sourceManifest.artifacts.find(item => item.path === stagedRel);
      expect(stagedTombstone).toEqual({
        path: stagedRel,
        deleted: true,
        sha256: null,
        headPreimageSha256: expectedStagedHash
      });

      const unstagedTombstone = packet.sourceManifest.artifacts.find(item => item.path === unstagedRel);
      expect(unstagedTombstone).toEqual({
        path: unstagedRel,
        deleted: true,
        sha256: null,
        headPreimageSha256: expectedUnstagedHash
      });

      expect(packet.sourceManifest.sha256).toMatch(/^[0-9a-f]{64}$/);
      const computedSha = crypto.createHash('sha256').update(JSON.stringify(packet.sourceManifest.artifacts)).digest('hex');
      expect(packet.sourceManifest.sha256).toBe(computedSha);

      // 2. Dangling symlink false deletion: replace danglingRel with dangling symlink
      fs.unlinkSync(fullDangling);
      fs.symlinkSync(path.join(tempRepo, 'nonexistent-target-file.js'), fullDangling);
      expect(() => new V11ProcessEvidenceCollector()).toThrow(expect.objectContaining({ code: 'ENOENT' }));

      // Clean up dangling symlink for next check
      fs.unlinkSync(fullDangling);

      // 3. Unexpected permission / lstat error reject: lstatSync throwing EACCES must not be treated as absent
      const origLstat = fs.lstatSync.bind(fs);
      const lstatSpy = jest.spyOn(fs, 'lstatSync').mockImplementation((targetPath, ...args) => {
        if (typeof targetPath === 'string' && targetPath.endsWith(unstagedRel)) {
          const err = new Error(`EACCES: permission denied, lstat '${targetPath}'`);
          err.code = 'EACCES';
          throw err;
        }
        return origLstat(targetPath, ...args);
      });

      try {
        expect(() => new V11ProcessEvidenceCollector()).toThrow(expect.objectContaining({ code: 'EACCES' }));
      } finally {
        lstatSpy.mockRestore();
      }
    } finally {
      contractModule.sourceContractInventory = origInv;
      fs.rmSync(tempRepo, { recursive: true });
    }
  });

  test.each([
    ['inventory', 'lib/authorization.js'],
    ['observer', 'tools/blue-whale/bw-c20-durable-admission/pilot-weight-preference-process-collector.js']
  ])('missing required %s input (%s) fails closed with ENOENT even if marked D', (_type, requiredRel) => {
    const origExec = cp.execFileSync.bind(cp);

    jest.spyOn(cp, 'execFileSync').mockImplementation((cmd, args, opts) => {
      if (cmd === 'git') {
        if (args[0] === 'diff' && args[1] === 'HEAD') {
          return `${requiredRel}\0`;
        }
        if (args[0] === 'ls-files') return '';
      }
      return origExec(cmd, args, opts);
    });

    const origReadFileSync = fs.readFileSync.bind(fs);
    const readSpy = jest.spyOn(fs, 'readFileSync').mockImplementation((targetPath, ...args) => {
      if (typeof targetPath === 'string' && targetPath.endsWith(requiredRel)) {
        const err = new Error(`ENOENT: no such file or directory, open '${targetPath}'`);
        err.code = 'ENOENT';
        throw err;
      }
      return origReadFileSync(targetPath, ...args);
    });

    try {
      expect(() => new V11ProcessEvidenceCollector()).toThrow(expect.objectContaining({ code: 'ENOENT' }));
    } finally {
      readSpy.mockRestore();
    }
  });

  test('restoring or altering a deleted file invalidates recordSourceManifest', () => {
    const tempRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-temp-git-restore-'));
    const origExec = cp.execFileSync.bind(cp);
    const contractModule = require('../tools/blue-whale/bw-c20-durable-admission/pilot-component-authority-contract');
    const origInv = contractModule.sourceContractInventory;

    try {
      cp.execFileSync('git', ['init'], { cwd: tempRepo });
      cp.execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: tempRepo });
      cp.execFileSync('git', ['config', 'user.email', 'test@test.com'], { cwd: tempRepo });

      const deletedRel = 'public/app/features/reports/evidence.js';
      const fullDel = path.join(tempRepo, deletedRel);
      fs.mkdirSync(path.dirname(fullDel), { recursive: true });
      fs.writeFileSync(fullDel, 'export const evidence = "before delete";\n');

      const OBSERVER_INPUTS = [
        'tools/blue-whale/bw-c20-durable-admission/pilot-weight-preference-process-collector.js',
        'tests/blue-whale-bw-c20-pilot-weight-preference-process.test.js',
        'tests/helpers/bw-c20-v11-comparison-negatives.js',
        'tests/helpers/bw-c20-v11-crash-probes.js',
        'tests/helpers/bw-c20-v11-process-supervisor.js',
      'tests/helpers/bw-c20-v11-retained-source-preload.js',
      'tests/helpers/blue-whale-c20-retained-source-view.js',
        'tests/blue-whale-bw-c20-pilot-weight-preference-process-collector.test.js',
        'tests/blue-whale-bw-c20-pilot-weight-preference-raw-oracle.test.js'
      ];
      for (const rel of OBSERVER_INPUTS) {
        const full = path.join(tempRepo, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, '// observer input placeholder\n');
      }

      cp.execFileSync('git', ['add', '.'], { cwd: tempRepo });
      cp.execFileSync('git', ['commit', '-m', 'commit before delete'], { cwd: tempRepo });

      fs.unlinkSync(fullDel);

      contractModule.sourceContractInventory = () => ({ care: [] });

      jest.spyOn(cp, 'execFileSync').mockImplementation((cmd, args, opts) => {
        if (cmd === 'git') {
          return origExec('git', args, { ...opts, cwd: tempRepo });
        }
        return origExec(cmd, args, opts);
      });

      const delCollector = new V11ProcessEvidenceCollector();
      delCollector.targetPath = path.join(root, 'del-restore-obs.json');

      fs.writeFileSync(fullDel, 'export const evidence = "restored content";\n');

      expect(() => delCollector.recordSourceManifest()).toThrow('Process evidence source changed during run');
    } finally {
      contractModule.sourceContractInventory = origInv;
      fs.rmSync(tempRepo, { recursive: true });
    }
  });

  test('required evidence cannot become COMPLETE under historical source overlays', () => {
    const historical = new V11ProcessEvidenceCollector({
      sourceView: { mode: 'retained-reviewed', historicalInputs: [
        { path: 'lib/authorization.js', size: 22201, sha256: '6a2f9d9c66bf4494095933772d9c8e139b19434acd4328077fdf7fb371cab66a' },
        { path: 'lib/source-ownership.js', size: 49973, sha256: 'c1e65acd7ba83070054761afdd5c05f490a46eaad82fd8965519007bece61b43' },
        { path: 'package.json', size: 9900, sha256: 'db1be4015cd2f6b24a16bb28b37672c66430e2f1f35255607f8dcb81eb2301cd' }
      ] }
    });
    historical.targetPath = path.join(root, 'historical.json');
    expect(() => historical.finalize({ required: true }))
      .toThrow('required evidence must use actual source inputs with a valid descriptor');
    expect(historical.packet.status).toBe('PARTIAL_RUN');

    const invalid = new V11ProcessEvidenceCollector({ sourceView: { mode: 'actual', historicalInputs: [{}] } });
    invalid.targetPath = path.join(root, 'invalid-source-view.json');
    expect(() => invalid.finalize({ required: true }))
      .toThrow('required evidence must use actual source inputs with a valid descriptor');
    expect(invalid.packet.status).toBe('PARTIAL_RUN');
  });

  test('a criterion list or incomplete focused run cannot become COMPLETE', () => {
    collector.packet.crashFaultRows = Array.from({ length: 24 }, (_, point) => ({ point }));
    expect(() => collector.finalize({ required: true })).toThrow('Incomplete BW-v11 process evidence');
    expect(collector.packet.status).toBe('PARTIAL_RUN');
  });

  test('evidence write failures are test failures, never swallowed', () => {
    jest.spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('OBSERVATION_WRITE_FAILED'); });
    expect(() => collector.flush()).toThrow('OBSERVATION_WRITE_FAILED');
  });

  test('only the exact top-level SQLite SHM is volatile; stray and nested -shm residue remains observable', () => {
    const config = { dbDir: path.join(root, 'db'), filesRoot: path.join(root, 'files') };
    fs.mkdirSync(config.dbDir);
    fs.mkdirSync(config.filesRoot);
    fs.writeFileSync(path.join(config.dbDir, 'sensor-authority.db'), 'main-db-test-bytes');
    fs.writeFileSync(path.join(config.dbDir, 'sensor-authority.db-wal'), 'durable-wal-test-bytes');
    fs.writeFileSync(path.join(config.dbDir, 'sensor-authority.db-shm'), 'volatile-reader-index');
    const before = sourceSnapshot(config);
    fs.writeFileSync(path.join(config.dbDir, 'sensor-authority.db-shm'), 'changed-reader-index');
    expect(() => assert.deepEqual(sourceSnapshot(config), before)).not.toThrow();
    fs.writeFileSync(path.join(config.dbDir, 'stray-shm'), 'must-not-be-hidden');
    expect(() => assert.deepEqual(sourceSnapshot(config), before)).toThrow();
    const withStray = sourceSnapshot(config);
    fs.mkdirSync(path.join(config.dbDir, 'sub'));
    fs.writeFileSync(path.join(config.dbDir, 'sub', 'sensor-authority.db-shm'), 'also-not-volatile');
    expect(() => assert.deepEqual(sourceSnapshot(config), withStray)).toThrow();
    const names = sourceSnapshot(config)[0].map(entry => entry.relative);
    expect(names).toEqual(expect.arrayContaining(['sensor-authority.db', 'sensor-authority.db-wal',
      'stray-shm', path.join('sub', 'sensor-authority.db-shm')]));
    expect(names).not.toContain('sensor-authority.db-shm');
  });
});
