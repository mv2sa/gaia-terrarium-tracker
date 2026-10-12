#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { randomUUID } = require('crypto');
const { createCoverageMap } = require('istanbul-lib-coverage');
const { COVERAGE_POLICY, EXPANDED_COVERAGE_GLOBS, evaluateCoverage } = require('./node-coverage');
const { coverageInventory } = require('./node-coverage-inventory');

const JEST_MAX_WORKERS = 4;

function testArguments(args) {
  if (!Array.isArray(args)) throw new Error('INVALID_TEST_ARGUMENTS');
  const valued = new Set(['--testNamePattern', '-t', '--testPathPatterns']);
  const switches = new Set(['--runTestsByPath', '--verbose', '--silent', '--no-cache', '--detectOpenHandles']);
  let focused = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (typeof arg !== 'string' || !arg || arg.includes('\0')) throw new Error('INVALID_TEST_ARGUMENT');
    const [flag, ...value] = arg.split('=');
    if (valued.has(flag)) {
      if (!value.length && (typeof args[++index] !== 'string' || !args[index] || args[index].startsWith('-') || args[index].includes('\0'))) throw new Error('MISSING_TEST_ARGUMENT');
      if (value.length && !value.join('=')) throw new Error('MISSING_TEST_ARGUMENT');
      focused = true;
    } else if (switches.has(arg)) {
      if (arg === '--runTestsByPath') focused = true;
    } else if (arg.startsWith('-')) throw new Error('UNSUPPORTED_TEST_ARGUMENT');
    else focused = true;
  }
  return focused;
}

function safeDirectory(root, name, io) {
  const dir = path.join(root, name);
  if (io.existsSync(dir)) {
    if (!io.lstatSync(dir).isDirectory() || io.realpathSync(dir) !== dir) throw new Error('UNSAFE_COVERAGE_DIRECTORY');
  } else io.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function reportLock(root, io) {
  const directory = path.join(root, '.node-coverage.lock');
  try { io.mkdirSync(directory, { mode: 0o700 }); }
  catch (error) {
    if (error.code === 'EEXIST') throw new Error('NODE_COVERAGE_LOCK_HELD: active or interrupted run; verify ownership before manual recovery');
    throw error;
  }
  const identity = io.lstatSync(directory);
  const token = randomUUID();
  const owner = path.join(directory, 'owner.json');
  // A crash before the owner file is complete still leaves an exclusive lock. Never guess
  // that an absent/malformed owner or an old timestamp authorizes another run to remove it.
  io.writeFileSync(owner, JSON.stringify({ pid: process.pid, token }), { flag: 'wx', mode: 0o600 });
  function owned() {
    try {
      const current = io.lstatSync(directory);
      return current.isDirectory() && !current.isSymbolicLink() && current.dev === identity.dev && current.ino === identity.ino &&
        JSON.parse(io.readFileSync(owner, 'utf8')).token === token;
    } catch { return false; }
  }
  return {
    owned,
    assert() { if (!owned()) throw new Error('NODE_COVERAGE_LOCK_LOST'); },
    release() {
      if (!owned()) return;
      io.unlinkSync(owner);
      io.rmdirSync(directory);
    }
  };
}

/** Executes exactly one Jest test child plus one public --showConfig query (no tests).
 * Focused requests still enforce both coverage contracts but
 * never publish a full-run receipt. Only full successful runs replace conventional reports.
 * spawn and fs injection support unit tests without recursively invoking the project suite.
 */
function runNodeTests({ rootDir = path.resolve(__dirname, '../..'), args = [], fsImpl = fs,
  spawn = spawnSync, logger = console, jestBin = require.resolve('jest/bin/jest') } = {}) {
  const root = fsImpl.realpathSync(rootDir);
  let runDir;
  let reportDir;
  let lock;
  try {
    lock = reportLock(root, fsImpl);
    reportDir = safeDirectory(root, 'coverage', fsImpl);
    // A failed attempt cannot leave prior reports masquerading as current assurance. Removing
    // entries (rather than copying over them) also avoids following stale report symlinks.
    for (const name of fsImpl.readdirSync(reportDir)) fsImpl.rmSync(path.join(reportDir, name), { recursive: true, force: true });
    const focused = testArguments(args);
    const scratch = safeDirectory(root, '.local-ci-tmp', fsImpl);
    runDir = fsImpl.mkdtempSync(path.join(scratch, 'node-coverage-'));
    const command = [jestBin, ...args, `--maxWorkers=${JEST_MAX_WORKERS}`, '--coverage', '--coverageProvider=babel',
      `--collectCoverageFrom=${JSON.stringify(EXPANDED_COVERAGE_GLOBS)}`, '--coverageThreshold={}',
      `--coverageDirectory=${runDir}`, '--coverageReporters=json', '--coverageReporters=text',
      '--coverageReporters=lcov', '--coverageReporters=clover'];
    const shown = spawn(process.execPath, [...command, '--showConfig'], { cwd: root, stdio: 'pipe', encoding: 'utf8', env: process.env });
    if (shown.error || shown.signal || shown.status !== 0) throw new Error('JEST_CONFIG_FAILED');
    const normalized = JSON.parse(shown.stdout);
    const expectedFiles = coverageInventory(root, fsImpl, normalized, jestBin);
    // Babel/plugin omissions remain missing-source failures, not inferred exclusions.
    fsImpl.writeFileSync(path.join(runDir, 'jest-config.json'), JSON.stringify(normalized, null, 2));
    fsImpl.writeFileSync(path.join(runDir, 'eligible-sources.json'), JSON.stringify(expectedFiles, null, 2));
    lock.assert();
    const result = spawn(process.execPath, command, { cwd: root, stdio: 'inherit', env: process.env });
    lock.assert();
    if (result.error || result.signal || result.status !== 0) throw new Error('JEST_FAILED');
    const file = path.join(runDir, 'coverage-final.json');
    if (!fsImpl.lstatSync(file).isFile() || fsImpl.realpathSync(file) !== file) throw new Error('INVALID_FRESH_COVERAGE_MAP');
    const coverageMap = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
    if (JSON.stringify(expectedFiles) !== JSON.stringify(coverageInventory(root, fsImpl, normalized, jestBin))) throw new Error('SOURCE_INVENTORY_CHANGED');
    const evaluation = evaluateCoverage({ coverageMap, expectedFiles, policy: { ...COVERAGE_POLICY, rootDir: root } });
    fsImpl.writeFileSync(path.join(runDir, 'node-policy.json'), JSON.stringify({ ...evaluation, fullRun: !focused, runId: path.basename(runDir) }, null, 2));
    if (!evaluation.pass) {
      logger.error(evaluation.errors.join('\n'));
      return { exitCode: 1, fullRun: false, runDir, evaluation };
    }
    const map = createCoverageMap(coverageMap);
    const summary = { total: evaluation.groups.expanded.summary };
    for (const filePath of map.files()) {
      if (expectedFiles.includes(path.relative(root, path.resolve(root, filePath)).split(path.sep).join('/'))) {
        summary[filePath] = map.fileCoverageFor(filePath).toSummary().toJSON();
      }
    }
    fsImpl.writeFileSync(path.join(runDir, 'coverage-summary.json'), JSON.stringify(summary));
    if (!focused) {
      // Publish the receipt last; incomplete publication can never announce a successful full run.
      for (const entry of fsImpl.readdirSync(runDir).filter(name => name !== 'node-policy.json')) {
        lock.assert();
        fsImpl.cpSync(path.join(runDir, entry), path.join(reportDir, entry), { recursive: true });
      }
      lock.assert();
      fsImpl.copyFileSync(path.join(runDir, 'node-policy.json'), path.join(reportDir, 'node-policy.json'));
    }
    logger.log(`Node coverage policy passed (backend + expanded; ${focused ? 'focused, not full assurance' : 'full run'}).`);
    return { exitCode: 0, fullRun: !focused, runDir, evaluation };
  } catch (error) {
    logger.error(`Node test validation failed: ${error.code || error.message}`);
    if (reportDir && lock?.owned()) for (const name of ['coverage-final.json', 'coverage-summary.json', 'node-policy.json']) {
      fsImpl.rmSync(path.join(reportDir, name), { force: true });
    }
    return { exitCode: 1, fullRun: false, runDir };
  } finally {
    if (lock) lock.release();
  }
}

if (require.main === module) process.exitCode = runNodeTests({ args: process.argv.slice(2) }).exitCode;
module.exports = { runNodeTests };
