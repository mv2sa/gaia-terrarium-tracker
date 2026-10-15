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
