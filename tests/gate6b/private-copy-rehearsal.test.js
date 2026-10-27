'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const Database = require('better-sqlite3');
const { v7Database } = require('../helpers/sensor-authority-v8-fixture');
const { migrateV7ToV8 } = require('../../lib/sensor-authority-schema-v8');
const { migrateV8ToV9 } = require('../../lib/sensor-authority-schema-v9');
const { migrateV9ToV10 } = require('../../scripts/sensor-authority-v10-offline-migration');
const { validateV10 } = require('../../lib/sensor-authority-schema-v10');
const { runCli, parseCli, rehearsePrivateCopy } = require('../../tools/gate6b/rehearse_private_copy');

const REPO_ROOT = path.resolve(__dirname, '../..');

function mkdirPrivate(directory) {
  fs.mkdirSync(directory, { mode: 0o700 });
  fs.chmodSync(directory, 0o700);
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function resolvePythonBinary() {
  if (process.env.VENV_PYTHON && fs.existsSync(process.env.VENV_PYTHON)) return process.env.VENV_PYTHON;
  try {
    const gitDir = spawnSync('git', ['rev-parse', '--git-dir'], { cwd: REPO_ROOT, encoding: 'utf8' }).stdout.trim();
    if (gitDir) {
      const candidate = path.resolve(REPO_ROOT, gitDir, 'ex02-toolset/venv/bin/python');
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch (_error) {
    // Use the standard interpreter resolver outside prepared checkout worktrees.
  }
  return process.env.PYTHON || 'python3';
}

async function makeSyntheticRecords() {
  const parent = os.tmpdir();
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const root = fs.mkdtempSync(path.join(parent, 'private-copy-rehearsal-test-'));
  expect(path.dirname(root)).toBe(path.resolve(os.tmpdir()));
  fs.chmodSync(root, 0o700);
  const scratch = path.join(root, 'allocated-scratch');
  mkdirPrivate(scratch);
  const fixtureDb = v7Database();
  migrateV7ToV8(fixtureDb);
  migrateV8ToV9(fixtureDb);
  migrateV9ToV10(fixtureDb);
  validateV10(fixtureDb);
  const sourcePath = path.join(scratch, 'authoritative-copy.sqlite');
  await fixtureDb.backup(sourcePath);
  fs.chmodSync(sourcePath, 0o600);
  fixtureDb.close();
  const source = new Database(sourcePath);
  const counts = {
    physicalEvents: source.prepare('SELECT COUNT(*) AS count FROM sensor_events').get().count,
    configRevisions: source.prepare('SELECT COUNT(*) AS count FROM sensor_config_revisions').get().count,
    calibrationRevisions: source.prepare('SELECT COUNT(*) AS count FROM sensor_calibration_revisions').get().count,
    premapExclusions: source.prepare('SELECT COUNT(*) AS count FROM sensor_migration_premap_exclusions').get().count,
    coordinators: source.prepare('SELECT COUNT(*) AS count FROM sensor_writer_coordinator').get().count
  };
  source.close();
  const location = { scratch, sourcePath, sourceSha256: sha256File(sourcePath), counts };
  const context = { terrariums: ['terra'], appVersion: '1.2.3' };
  const locationPath = path.join(root, 'private-location.json');
  const contextPath = path.join(root, 'private-context.json');
  const reportPath = path.join(root, 'private-result.json');
  fs.writeFileSync(locationPath, JSON.stringify(location), { mode: 0o600, flag: 'wx' });
  fs.writeFileSync(contextPath, JSON.stringify(context), { mode: 0o600, flag: 'wx' });
  return {
    root, fixtureDb, location, context, locationPath, contextPath, reportPath,
    cleanup() {
      try { fixtureDb.close(); } catch (_) { /* already closed */ }
      if (fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
    }
  };
}

describe('private-copy end-to-end rehearsal runner', () => {
  test('DEFECT: R1 materialization hits an active production ReferenceError after verified DLA', async () => {
    const data = await makeSyntheticRecords();
    try {
      const args = ['--location', data.locationPath, '--context', data.contextPath, '--report', data.reportPath];
      expect(parseCli(args)).toEqual({ location: data.locationPath, context: data.contextPath, report: data.reportPath });
      const cli = spawnSync(process.execPath, [path.join(REPO_ROOT, 'tools/gate6b/rehearse_private_copy.js'), ...args], {
        cwd: REPO_ROOT, encoding: 'utf8', timeout: 300000, env: process.env
      });
      expect(cli.error).toBeUndefined();
      expect(cli.status).toBe(0);
      expect(cli.stdout).not.toContain(data.location.sourcePath);
      const report = JSON.parse(cli.stdout.trim());
      expect(report.status).toBe('PASS');
      expect(report.source).toMatchObject({ unchanged: true, counts: data.location.counts,
        sha256: data.location.sourceSha256 });
      expect(report.source.counts).toEqual({ physicalEvents: 0, configRevisions: 1,
        calibrationRevisions: 1, premapExclusions: 0, coordinators: 0 });
      expect(report.source.schemaIds.userVersion).toBe(10);
      expect(report.g2).toMatchObject({ snapshotCoordinatorRows: 1, workingCoordinatorRows: 0, exportDeterministic: true });
      expect(report.archive.entries).toBeGreaterThan(1);
      expect(report.archive.stagedInventorySha256).toMatch(/^[0-9a-f]{64}$/);
      expect(report.archive.dlaRoot).toMatch(/^[0-9a-f]{64}$/);
      expect(report.verification).toMatchObject({ overallParity: true, tableCount: 41 });
      expect(report.dla).toMatchObject({ integrity: 'ok', foreignKeyViolations: 0, rows: data.location.counts.physicalEvents });
      expect(report.r1).toMatchObject({ phase: 'materialized', physicalEvents: data.location.counts.physicalEvents,
        canonicalEvents: data.location.counts.physicalEvents, excludedIdentities: 0 });
      expect(report.r1.foreignKeyViolations).toBe(0);
      expect(report.r1.integrity).toBe('ok');
      expect(fs.statSync(data.reportPath).mode & 0o777).toBe(0o600);
      const reportText = fs.readFileSync(data.reportPath, 'utf8');
      expect(reportText).not.toContain(data.location.sourcePath);
      expect(reportText).not.toContain('payload_json');
      expect(fs.statSync(data.location.sourcePath).mode & 0o777).toBe(0o600);
      expect(sha256File(data.location.sourcePath)).toBe(data.location.sourceSha256);
      expect(JSON.parse(fs.readFileSync(data.reportPath, 'utf8'))).toEqual(report);
    } finally {
      data.cleanup();
    }
  }, 120000);

  test('fails closed on malformed command options and rejects an occupied report before any rehearsal work', async () => {
    expect(() => parseCli(['--location'])).toThrow();
    expect(() => parseCli(['--unknown', 'value'])).toThrow();
    const data = await makeSyntheticRecords();
    try {
      fs.writeFileSync(data.reportPath, 'preserve', { mode: 0o600, flag: 'wx' });
      const sentinel = fs.statSync(data.reportPath);
      const sourceHashBefore = sha256File(data.location.sourcePath);
      const inventoryBefore = fs.readdirSync(data.root).sort();
      let databaseConstructions = 0;
      class ThrowOnUseDatabase extends Database {
        constructor() {
          databaseConstructions += 1;
          throw new Error('database must not be constructed before report preflight');
        }
      }
      await expect(runCli(['--location', data.locationPath, '--context', data.contextPath,
        '--report', data.reportPath], { Database: ThrowOnUseDatabase, fs, python: resolvePythonBinary(), repoRoot: REPO_ROOT }))
        .rejects.toMatchObject({ code: 'PRIVATE_REHEARSAL_REPORT_EXISTS' });
      expect(databaseConstructions).toBe(0);
      const preserved = fs.statSync(data.reportPath);
      expect(fs.readFileSync(data.reportPath, 'utf8')).toBe('preserve');
      expect(preserved.mode & 0o777).toBe(0o600);
      expect(preserved.ino).toBe(sentinel.ino);
      expect(sha256File(data.location.sourcePath)).toBe(sourceHashBefore);
      expect(fs.readdirSync(data.root).filter(entry => entry.startsWith('private-rehearsal-'))).toEqual([]);
      expect(fs.readdirSync(data.root).sort()).toEqual(inventoryBefore);
    } finally {
      data.cleanup();
    }
  }, 30000);
});

function databaseThatFailsOnConstruction(record) {
  return class ThrowOnUseDatabase extends Database {
    constructor() {
      record.constructions += 1;
      throw new Error('database must not be constructed before report preflight');
    }
  };
}

function denyReportInspection(reportPath) {
  return new Proxy(fs, {
    get(target, property) {
      if (property === 'lstatSync') {
        return targetPath => {
          if (targetPath === reportPath) {
            throw Object.assign(new Error('synthetic destination inspection failure'), { code: 'EACCES' });
          }
          return fs.lstatSync(targetPath);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
}

function reportCollisionFs(reportPath, observedPath, sentinelBytes, state) {
  return new Proxy(fs, {
    get(target, property) {
      if (property === 'lstatSync') {
        return targetPath => {
          if (targetPath === observedPath && state.count === 0) {
            state.count += 1;
            fs.writeFileSync(reportPath, sentinelBytes, { mode: 0o600, flag: 'wx' });
          }
          return fs.lstatSync(targetPath);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
}

describe('private-copy report destination preflight', () => {
  test('rejects an existing report file, directory, and symlink with one stable collision code', async () => {
    for (const kind of ['file', 'directory', 'symlink']) {
      const data = await makeSyntheticRecords();
      try {
        if (kind === 'file') fs.writeFileSync(data.reportPath, 'occupied', { mode: 0o600, flag: 'wx' });
        if (kind === 'directory') mkdirPrivate(data.reportPath);
        if (kind === 'symlink') fs.symlinkSync(path.join(data.root, 'absent-target'), data.reportPath);
        await expect(runCli(['--location', data.locationPath, '--context', data.contextPath,
          '--report', data.reportPath], { Database, fs, python: resolvePythonBinary(), repoRoot: REPO_ROOT }))
          .rejects.toMatchObject({ code: 'PRIVATE_REHEARSAL_REPORT_EXISTS' });
      } finally {
        data.cleanup();
      }
    }
  }, 30000);

  test('rejects a symlinked or non-canonical report parent before inspecting the destination', async () => {
    const data = await makeSyntheticRecords();
    try {
      const linkedParent = path.join(data.root, 'report-parent-link');
      fs.symlinkSync(data.root, linkedParent, 'dir');
      await expect(runCli(['--location', data.locationPath, '--context', data.contextPath,
        '--report', path.join(linkedParent, 'report.json')],
        { Database, fs, python: resolvePythonBinary(), repoRoot: REPO_ROOT }))
        .rejects.toMatchObject({ code: 'PRIVATE_REHEARSAL_REPORT_DIRECTORY_UNSAFE' });

      const realParent = path.join(data.root, 'real-report-parent');
      mkdirPrivate(realParent);
      const ancestorLink = path.join(data.root, 'report-ancestor-link');
      fs.symlinkSync(data.root, ancestorLink, 'dir');
      await expect(runCli(['--location', data.locationPath, '--context', data.contextPath,
        '--report', path.join(ancestorLink, 'real-report-parent', 'report.json')],
        { Database, fs, python: resolvePythonBinary(), repoRoot: REPO_ROOT }))
        .rejects.toMatchObject({ code: 'PRIVATE_REHEARSAL_REPORT_DIRECTORY_UNSAFE' });
    } finally {
      data.cleanup();
    }
  }, 30000);

  test('fails closed when the destination cannot be inspected instead of treating it as absent', async () => {
    const data = await makeSyntheticRecords();
    try {
      const record = { constructions: 0 };
      await expect(runCli(['--location', data.locationPath, '--context', data.contextPath,
        '--report', data.reportPath], { Database: databaseThatFailsOnConstruction(record),
        fs: denyReportInspection(data.reportPath), python: resolvePythonBinary(), repoRoot: REPO_ROOT }))
        .rejects.toMatchObject({ code: 'PRIVATE_REHEARSAL_REPORT_DESTINATION_UNREADABLE' });
      expect(record.constructions).toBe(0);
    } finally {
      data.cleanup();
    }
  }, 30000);

  test('a concurrent creator that wins after preflight keeps its report bytes unchanged', async () => {
    const data = await makeSyntheticRecords();
    try {
      const sentinelBytes = 'concurrent-creator-report\n';
      fs.writeFileSync(data.locationPath,
        JSON.stringify({ ...data.location, sourceSha256: '0'.repeat(64) }), { mode: 0o600 });
      const injected = { count: 0 };
      const racingFs = reportCollisionFs(data.reportPath, data.locationPath, sentinelBytes, injected);
      await expect(runCli(['--location', data.locationPath, '--context', data.contextPath,
        '--report', data.reportPath], { Database, fs: racingFs, python: resolvePythonBinary(), repoRoot: REPO_ROOT }))
        .rejects.toMatchObject({ code: 'EEXIST' });
      expect(injected.count).toBe(1);
      expect(fs.readFileSync(data.reportPath, 'utf8')).toBe(sentinelBytes);
      expect(fs.statSync(data.reportPath).mode & 0o777).toBe(0o600);
      expect(fs.readdirSync(data.root).filter(entry => entry.startsWith('private-rehearsal-'))).toEqual([]);
    } finally {
      data.cleanup();
    }
  }, 30000);

  test('programmatic reportPath guard refuses an occupied target before source hashing or workspace allocation', async () => {
    const data = await makeSyntheticRecords();
    try {
      fs.writeFileSync(data.reportPath, 'preserve', { mode: 0o600, flag: 'wx' });
      const sentinel = fs.statSync(data.reportPath);
      const sourceHashBefore = sha256File(data.location.sourcePath);
      const inventoryBefore = fs.readdirSync(data.root).sort();
      const record = { constructions: 0 };
      await expect(rehearsePrivateCopy({ location: data.location, context: data.context,
        Database: databaseThatFailsOnConstruction(record), fs, repoRoot: REPO_ROOT, reportPath: data.reportPath }))
        .rejects.toMatchObject({ code: 'PRIVATE_REHEARSAL_REPORT_EXISTS' });
      expect(record.constructions).toBe(0);
      const preserved = fs.statSync(data.reportPath);
      expect(fs.readFileSync(data.reportPath, 'utf8')).toBe('preserve');
      expect(preserved.ino).toBe(sentinel.ino);
      expect(sha256File(data.location.sourcePath)).toBe(sourceHashBefore);
      expect(fs.readdirSync(data.root).sort()).toEqual(inventoryBefore);
    } finally {
      data.cleanup();
    }
  }, 30000);
});
