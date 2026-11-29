#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { isUtf8 } = require('buffer');
const { spawnSync, execFileSync } = require('child_process');
const { FlakeLedger } = require('./local-ci/flake-ledger');
const { HEADROOM_BYTES, assessResourceReadiness, assertSnapshotReadiness, acquireHeavyRunLease,
  formatResourceReadiness } = require('./local-ci/resource-readiness');
const { BROWSER_NODE_DIAGNOSTIC_MODE, SELECTED_NODE_INVENTORY_MODE, exactBrowserNodeFiles,
  validSelectedNodeFiles, buildBrowserNodeInventory, buildSelectedNodeInventory } = require('./local-ci/diagnostic-report');
const { exactNativeStartupDiagnostic } = require('./local-ci/recurrence-jest');

const MAX_RUNS_ALLOWED = 50;
const MAX_WORKERS_ALLOWED = 16;
const MAX_FILES_ALLOWED = 20;

function normalizePath(file) {
  return String(file || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function getGitHead(root) {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch (_) {
    return 'no-git-head';
  }
}

function computeWorkingSourceHash(root, files) {
  const hash = crypto.createHash('sha256');
  hash.update(`git-head:${getGitHead(root)}\n`);
  let sources;
  try {
    sources = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024
    }).split('\0').filter(Boolean);
  } catch (_) {
    // Synthetic test roots have no Git inventory. They cannot establish comparable evidence.
    sources = files;
  }
  sources = [...new Set([...sources, ...files])].sort();
  if (sources.length > 100000) throw new Error('SOURCE_INVENTORY_LIMIT');
  let bytes = 0;
  for (const file of sources) {
    const fullPath = path.resolve(root, file), rel = path.relative(root, fullPath);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new Error('UNSAFE_SOURCE_PATH');
    let stat;
    try { stat = fs.lstatSync(fullPath); }
    catch (error) { if (error.code !== 'ENOENT') throw error; hash.update(JSON.stringify([rel, 'deleted'])); continue; }
    const content = stat.isSymbolicLink() ? Buffer.from(fs.readlinkSync(fullPath)) : fs.readFileSync(fullPath);
    bytes += content.length;
    if (bytes > 4 * 1024 ** 3) throw new Error('SOURCE_BYTE_LIMIT');
    hash.update(JSON.stringify([normalizePath(rel), stat.mode & 0o7777, crypto.createHash('sha256').update(content).digest('hex')]));
  }
  return hash.digest('hex');
}

function computeFingerprints(root, files, runner, { seed, workers, playwrightConfig } = {}) {
  const candidateFingerprint = computeWorkingSourceHash(root, files);

  const runnerHash = crypto.createHash('sha256');
  runnerHash.update(`runner:${runner}\nnode:${process.version}\nworkers:${workers}\n`);
  let knownRunner = runner !== 'pytest';
  if (knownRunner) {
    const packageName = runner === 'playwright' ? '@playwright/test' : runner;
    try { runnerHash.update(fs.readFileSync(require.resolve(`${packageName}/package.json`, { paths: [root] }))); }
    catch (_) { knownRunner = false; }
  }
  if (playwrightConfig) {
    runnerHash.update(`config:${playwrightConfig}\n`);
  }
  const runnerFingerprint = runnerHash.digest('hex');

  const envHash = crypto.createHash('sha256');
  envHash.update(`platform:${process.platform}\n`);
  envHash.update(`arch:${process.arch}\n`);
  envHash.update(`tz:${process.env.TZ || 'UTC'}\n`);
  envHash.update(`ci:${Boolean(process.env.CI)}\n`);
  const environmentFingerprint = envHash.digest('hex');

  return {
    candidateFingerprint,
    runnerFingerprint,
    environmentFingerprint,
    seed: seed !== null && seed !== undefined ? String(seed) : null,
    incompleteIdentity: seed === null || seed === undefined || !knownRunner || getGitHead(root) === 'no-git-head'
  };
}

function getRunnerForFile(file) {
  const norm = normalizePath(file);
  if (norm.endsWith('.vitest.js')) return 'vitest';
  if (norm.endsWith('.spec.js')) return 'playwright';
  if (norm.endsWith('.py')) return 'pytest';
  if (norm.endsWith('.test.js')) return 'jest';
  return null;
}

function resolvePlaywrightConfig(files) {
  let selected = null;
  for (const file of files) {
    const norm = normalizePath(file);
    let familyConfig = 'playwright.config.js';
    if (norm.startsWith('tests/smoke/')) {
      familyConfig = 'playwright.smoke.config.js';
    } else if (norm.startsWith('tests/arcadia-browser/')) {
      familyConfig = 'playwright.arcadia.config.js';
    } else if (norm.startsWith('tests/evergreen-browser-owner/')) {
      familyConfig = 'playwright.evergreen-owner.config.js';
    } else if (norm.startsWith('tests/evergreen-browser/')) {
      familyConfig = 'playwright.evergreen.config.js';
    } else if (norm.startsWith('tests/visual/')) {
      familyConfig = 'playwright.config.js';
    } else if (norm.startsWith('tests/ui-review/')) {
      familyConfig = 'playwright.ui-review.config.js';
    }

    if (selected === null) {
      selected = familyConfig;
    } else if (selected !== familyConfig) {
      throw new Error(`MIXED_PLAYWRIGHT_FAMILIES_REJECTED: cannot mix files from different config families (${selected} vs ${familyConfig})`);
    }
  }
  return selected || 'playwright.config.js';
}

function normalizeSeed(seed) {
  if (seed === null || seed === undefined) {
    return crypto.randomBytes(4).readInt32BE(0);
  }
  let num;
  if (typeof seed === 'number') {
    num = seed;
  } else if (typeof seed === 'string') {
    if (!/^-?\d+$/.test(seed.trim())) {
      throw new Error(`MALFORMED_SEED: seed must be a signed 32-bit integer (received "${seed}")`);
    }
    num = parseInt(seed.trim(), 10);
  } else {
    throw new Error(`MALFORMED_SEED: invalid seed type`);
  }

  if (!Number.isInteger(num) || num < -2147483648 || num > 2147483647) {
    throw new Error(`MALFORMED_SEED: seed must be a signed 32-bit integer [-2147483648, 2147483647] (received ${num})`);
  }
  return num;
}

function validateFileContainment(filePath, rootPath) {
  if (filePath.includes('\0') || filePath.startsWith('-') || filePath.split('/').some(p => p.startsWith('-'))) {
    throw new Error(`INVALID_FILE_NAME: path contains forbidden characters or starts with '-' (${filePath})`);
  }
  const fullPath = path.isAbsolute(filePath) ? filePath : path.join(rootPath, filePath);
  if (!fs.existsSync(fullPath)) {
    throw new Error(`UNKNOWN_PATH_REJECTED: file does not exist: ${filePath}`);
  }
  const lstat = fs.lstatSync(fullPath);
  if (lstat.isDirectory()) {
    throw new Error(`DIRECTORY_TARGET_REJECTED: explicit regular test files required; directories prohibited (${filePath})`);
  }
  if (!lstat.isFile() || lstat.isSymbolicLink()) {
    throw new Error(`REGULAR_FILE_REQUIRED: target must be a regular non-symlink file (${filePath})`);
  }

  const realRoot = fs.realpathSync(rootPath);
  const realFile = fs.realpathSync(fullPath);
  if (!realFile.startsWith(realRoot + path.sep)) {
    throw new Error(`OUTSIDE_ROOT_PATH_REJECTED: path escapes repository root: ${filePath}`);
  }

  // Check ancestors for symlinks
  let curr = path.dirname(fullPath);
  while (curr !== realRoot && curr !== path.dirname(curr)) {
    if (fs.existsSync(curr) && fs.lstatSync(curr).isSymbolicLink()) {
      throw new Error(`UNSAFE_FILE_ANCESTOR: ancestor is a symbolic link: ${curr}`);
    }
    curr = path.dirname(curr);
  }

  return realFile;
}

function validateOptions({ root, files, runs, seed, workers, runner }) {
  if (!root || typeof root !== 'string') {
    throw new Error('INVALID_ROOT: repository root directory is required');
  }
  const resolvedRoot = path.resolve(root);
  if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
    throw new Error(`INVALID_ROOT: directory does not exist: ${root}`);
  }

  // Check root ancestors for symlinks
  let curr = resolvedRoot;
  while (curr !== path.dirname(curr)) {
    if (fs.existsSync(curr) && fs.lstatSync(curr).isSymbolicLink()) {
      throw new Error(`UNSAFE_ROOT: ancestor is a symbolic link: ${curr}`);
    }
    curr = path.dirname(curr);
  }

  if (!Array.isArray(files) || files.length === 0) {
    throw new Error('UNBOUNDED_FULL_SUITE_REJECTED: explicit test file(s) or selector must be provided; unbounded full-suite repeats are prohibited');
  }
  if (files.length > MAX_FILES_ALLOWED) {
    throw new Error(`TOO_MANY_FILES: maximum ${MAX_FILES_ALLOWED} test files per flake hunting run (received ${files.length})`);
  }

  const detectedRunners = new Set();
  for (const file of files) {
    if (!file || typeof file !== 'string') {
      throw new Error(`INVALID_FILE_PATH: non-string path provided`);
    }
    validateFileContainment(file, resolvedRoot);

    const fileRunner = getRunnerForFile(file);
    if (!fileRunner) {
      throw new Error(`INVALID_TEST_FILE_SUFFIX: file has unrecognized test suffix: ${file}`);
    }
    detectedRunners.add(fileRunner);
  }

  if (detectedRunners.size > 1) {
    throw new Error(`MISMATCHED_RUNNER_REJECTED: all test files must target the same runner; found: ${Array.from(detectedRunners).join(', ')}`);
  }

  const autoRunner = Array.from(detectedRunners)[0];
  if (runner && runner !== autoRunner) {
    throw new Error(`MISMATCHED_RUNNER_REJECTED: specified runner "${runner}" does not match file runner "${autoRunner}"`);
  }

  if (typeof runs !== 'number' || !Number.isInteger(runs) || runs < 1 || runs > MAX_RUNS_ALLOWED) {
    throw new Error(`MALFORMED_RUN_LIMIT: runs must be an integer between 1 and ${MAX_RUNS_ALLOWED} (received ${runs})`);
  }

  if (typeof workers !== 'number' || !Number.isInteger(workers) || workers < 1 || workers > MAX_WORKERS_ALLOWED) {
    throw new Error(`MALFORMED_WORKER_LIMIT: workers must be an integer between 1 and ${MAX_WORKERS_ALLOWED} (received ${workers})`);
  }

  normalizeSeed(seed);
}

function buildCommands({ root, files, runner, runs, seed, workers, testNamePattern, randomize = true, reportPath }) {
  const relativeFiles = files.map(f => normalizePath(path.relative(root, path.resolve(root, f))));
  const commands = [];

  if (runner === 'playwright') {
    const config = resolvePlaywrightConfig(relativeFiles);
    const args = [
      '--no-install',
      'playwright',
      'test',
      `--config=${config}`,
      `--repeat-each=${runs}`,
      `--workers=${workers}`,
      '--reporter=json'
    ];
    if (testNamePattern) {
      args.push('-g', testNamePattern);
    }
    args.push(...relativeFiles);
    commands.push({
      attempt: 1,
      totalRuns: runs,
      seed,
      cmd: 'npx',
      args,
      playwrightConfig: config,
      reportPath
    });
    return commands;
  }

  for (let i = 1; i <= runs; i++) {
    const attemptSeed = seed;

    if (runner === 'jest') {
      const args = [
        '--no-install',
        'jest',
        '--coverage=false',
        '--runTestsByPath',
        `--outputFile=${reportPath}`,
        '--json'
      ];
      if (workers === 1) {
        args.push('--runInBand');
      } else {
        args.push(`--maxWorkers=${workers}`);
      }
      if (randomize) {
        args.push('--randomize');
        if (attemptSeed !== null) {
          args.push(`--seed=${attemptSeed}`);
        }
      }
      if (testNamePattern) {
        args.push('-t', testNamePattern);
      }
      args.push(...relativeFiles);
      commands.push({
        attempt: i,
        totalRuns: runs,
        seed: attemptSeed,
        cmd: 'npx',
        args,
        reportPath
      });
    } else if (runner === 'vitest') {
      const args = [
        '--no-install',
        'vitest',
        'run',
        '--config',
        'vitest.config.mjs',
        '--configLoader',
        'native',
        '--reporter=json',
        `--outputFile=${reportPath}`
      ];
      if (randomize) {
        args.push('--sequence.shuffle=true');
        if (attemptSeed !== null) {
          args.push(`--sequence.seed=${attemptSeed}`);
        }
      }
      if (workers) {
        args.push(`--maxWorkers=${workers}`);
      }
      if (testNamePattern) {
        args.push('-t', testNamePattern);
      }
      args.push(...relativeFiles);
      commands.push({
        attempt: i,
        totalRuns: runs,
        seed: attemptSeed,
        cmd: 'npx',
        args,
        reportPath
      });
    } else if (runner === 'pytest') {
      const args = ['-m', 'pytest'];
      if (testNamePattern) {
        args.push('-k', testNamePattern);
      }
      args.push(...relativeFiles);
      commands.push({
        attempt: i,
        totalRuns: runs,
        seed: attemptSeed,
        cmd: 'python3',
        args,
        reportPath: null
      });
    }
  }

  return commands;
}

function validCaseName(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 4096 && !value.includes('\0');
}

function browserCaseCounts(testCases, files) {
  const counts = new Map(files.map(file => [file, 0]));
  const failed = new Set();
  for (const test of testCases) {
    const separator = test.testId.indexOf('::');
    const file = separator > 0 ? test.testId.slice(0, separator) : null;
    if (!counts.has(file)) continue;
    counts.set(file, counts.get(file) + 1);
    if (test.status === 'failed') failed.add(file);
  }
  return { fileCaseCounts: [...counts].map(([file, count]) => ({ file, count })), failedFiles: [...failed].sort() };
}

function parseAssertionCases(suites, relativeFiles, root, { requireComplete = false, includeNativeLocation = false } = {}) {
  const testCases = [];
  const suiteFiles = new Set();
  const expectedFiles = requireComplete
    ? new Set(relativeFiles.map(file => normalizePath(root ? path.relative(root, path.resolve(root, file)) : file)))
    : new Set();
  for (const suite of suites) {
    if (!suite || typeof suite !== 'object' || !Array.isArray(suite.assertionResults)) {
      return { error: 'INVALID_REPORT_SCHEMA', testCases: [] };
    }
    const validSuite = validCaseName(suite.name);
    let suiteName = validSuite ? normalizePath(path.normalize(suite.name)) : '';
    if (validSuite && root) {
      suiteName = normalizePath(path.relative(root, path.resolve(root, suite.name)));
      if (!suiteName || suiteName.startsWith('../') || path.isAbsolute(suiteName)) return { error: 'OUTSIDE_REPORT_ROOT', testCases: [] };
    } else if (validSuite) {
      suiteName = relativeFiles.find(file => suiteName.endsWith(`/${file}`)) || suiteName;
    }
    if (requireComplete && (!validSuite || !suiteName)) return { error: 'INVALID_REPORT_SCHEMA', testCases: [] };
    if (expectedFiles.size && !expectedFiles.has(suiteName)) return { error: 'UNEXPECTED_REPORT_FILE', testCases: [] };
    if (validSuite) suiteFiles.add(suiteName);
    for (const test of suite.assertionResults) {
      if (!test || typeof test !== 'object') return { error: 'INVALID_REPORT_SCHEMA', testCases: [] };
      const title = Object.hasOwn(test, 'fullName') ? test.fullName : test.title;
      const valid = validSuite && validCaseName(title);
      testCases.push({
        testId: valid ? `${suiteName}::${title}` : 'invalid-native-case-identity',
        status: caseStatus(test.status),
        durationMs: typeof test.duration === 'number' ? Math.round(test.duration) : null,
        ...(includeNativeLocation ? { nativeLocation: Number.isSafeInteger(test.location?.line) &&
          Number.isSafeInteger(test.location?.column) ? { line: test.location.line, column: test.location.column } : null } : {}),
        ...(valid ? {} : { incompleteIdentity: true, identityReason: 'INVALID_CASE_IDENTITY' })
      });
    }
  }
  if (requireComplete && expectedFiles.size && [...expectedFiles].some(file => !suiteFiles.has(file))) return { error: 'MISSING_REPORT_FILE', testCases: [] };
  // Count across the entire report, after path normalization. No ordinal IDs:
  // runner randomization makes their association with cases unstable.
  const counts = new Map();
  for (const test of testCases) counts.set(test.testId, (counts.get(test.testId) || 0) + 1);
  const occurrences = new Map();
  for (const test of testCases) {
    if (!test.incompleteIdentity && counts.get(test.testId) > 1) {
      test.incompleteIdentity = true;
      test.identityReason = 'DUPLICATE_CASE_IDENTITY';
    }
    if (counts.get(test.testId) > 1) {
      const occurrence = (occurrences.get(test.testId) || 0) + 1;
      occurrences.set(test.testId, occurrence);
      test.occurrenceId = `${test.testId}#occurrence:${occurrence}`;
    }
  }
  return { testCases, suiteFiles: [...suiteFiles].sort() };
}

// Advisory projection is stricter than the generic report parser. The normal
// Jest CLI may create the file as 0644; its exact two parent slots are 0700.
function privateNativeDirectory(dir, expected) {
  const stat = fs.lstatSync(dir);
  return stat.isDirectory() && stat.uid === process.getuid() && (stat.mode & 0o7777) === 0o700 &&
    fs.realpathSync(dir) === dir && (!expected || stat.dev === expected.dev && stat.ino === expected.ino);
}

function privateNativeReport(file, root, before, after, slot) {
  if (typeof root !== 'string' || path.resolve(root) !== root || path.basename(file) !== 'native-jest-report.json') return false;
  const directory = path.dirname(file), scratch = path.join(root, '.local-ci-tmp');
  const prefix = slot ? /^instrumented-diagnostic-[a-zA-Z0-9]+$/ : /^node-coverage-[a-zA-Z0-9]+$/;
  if (path.dirname(directory) !== scratch || !prefix.test(path.basename(directory)) ||
      slot && (directory !== slot.directory || !slot.runIdentity || !slot.scratchIdentity)) return false;
  const uid = process.getuid();
  return privateNativeDirectory(scratch, slot?.scratchIdentity) && privateNativeDirectory(directory, slot?.runIdentity) &&
    [before, after, fs.lstatSync(file)].every(s => s.isFile() && s.uid === uid && s.nlink === 1 &&
    !(s.mode & 0o7022) && ['dev', 'ino', 'mode', 'size', 'mtimeMs', 'ctimeMs'].every(key => s[key] === before[key]));
}

function parseTestReport(reportPath, runner, relativeFiles, { root, requireComplete = false, inventoryMode, sourceIdentity,
  projectSuiteTimings, observeNativeReport, nativeDiagnosticSlot } = {}) {
  const browserInventory = inventoryMode === BROWSER_NODE_DIAGNOSTIC_MODE;
  const selectedNodeInventory = inventoryMode === SELECTED_NODE_INVENTORY_MODE;
  const sourceBoundInventory = browserInventory || selectedNodeInventory;
  if (inventoryMode !== undefined && (!sourceBoundInventory || browserInventory && !exactBrowserNodeFiles(relativeFiles) ||
      selectedNodeInventory && !validSelectedNodeFiles(relativeFiles))) {
    return { error: 'NATIVE_INVENTORY_SELECTION_INVALID', testCases: [] };
  }
  if (!reportPath || !fs.existsSync(reportPath)) {
    return { error: 'MISSING_REPORT', testCases: [] };
  }

  let raw, nativeReadable = false;
  try {
    const stat = fs.lstatSync(reportPath);
    if (!stat.isFile() || stat.nlink !== 1 || fs.realpathSync(reportPath) !== path.resolve(reportPath) ||
        stat.size > 64 * 1024 * 1024) return { error: 'UNSAFE_OR_OVERSIZE_REPORT', testCases: [] };
    const fd = fs.openSync(reportPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const opened = fs.fstatSync(fd);
      if (opened.ino !== stat.ino || opened.dev !== stat.dev) throw new Error('REPORT_CHANGED');
      const buffer = Buffer.alloc(stat.size + 1);
      let length = 0, count;
      while (length < buffer.length && (count = fs.readSync(fd, buffer, length, buffer.length - length, null))) length += count;
      const after = fs.fstatSync(fd);
      if (length !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs ||
          after.ctimeMs !== stat.ctimeMs) throw new Error('REPORT_CHANGED');
      raw = buffer.subarray(0, length).toString('utf8');
      if (runner === 'jest' && typeof observeNativeReport === 'function') {
        try {
          nativeReadable = (nativeDiagnosticSlot === undefined || requireComplete && !sourceBoundInventory &&
            exactNativeStartupDiagnostic(nativeDiagnosticSlot?.mode, relativeFiles)) &&
            privateNativeReport(reportPath, root, stat, after, nativeDiagnosticSlot) && isUtf8(buffer.subarray(0, length));
        } catch (_) { /* Untrusted advisory input does not change the ordinary parser. */ }
      }
    } finally { fs.closeSync(fd); }
  } catch (_) {
    return { error: 'REPORT_READ_ERROR', testCases: [] };
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (_) {
    return { error: 'REPORT_PARSE_ERROR', testCases: [] };
  }
  if (nativeReadable) {
    try { observeNativeReport(parsed); } catch (_) { /* Advisory only. */ }
  }

  const testCases = [];
  const sourceFiles = new Set();
  const expectedFiles = requireComplete
    ? new Set(relativeFiles.map(file => normalizePath(root ? path.relative(root, path.resolve(root, file)) : file)))
    : new Set();

  if (runner === 'jest' || runner === 'vitest') {
    if (!parsed || !Array.isArray(parsed.testResults)) {
      return { error: 'INVALID_REPORT_SCHEMA', testCases: [] };
    }
    if (parsed.numTotalTests === 0) {
      return { error: 'ZERO_TESTS_EXECUTED', testCases: [] };
    }

    const assertions = parseAssertionCases(parsed.testResults, relativeFiles, root,
      { requireComplete, includeNativeLocation: sourceBoundInventory });
    if (assertions.error) return assertions;
    testCases.push(...assertions.testCases);
    assertions.suiteFiles.forEach(file => sourceFiles.add(file));
    if (!sourceBoundInventory && requireComplete && Number.isSafeInteger(parsed.numTotalTests) && parsed.numTotalTests !== testCases.length) {
      return { error: 'REPORT_TEST_COUNT_MISMATCH', testCases: [] };
    }
    if (sourceBoundInventory) {
      if (!Number.isSafeInteger(parsed.numTotalTests) || parsed.numTotalTests !== testCases.length) {
        return { error: 'REPORT_TEST_COUNT_MISMATCH', testCases: [], observedCases: testCases.length,
          ...browserCaseCounts(testCases, relativeFiles), sourceFiles: [...sourceFiles].sort() };
      }
      const inventory = browserInventory
        ? buildBrowserNodeInventory({ root, files: relativeFiles, sourceIdentity, testCases })
        : buildSelectedNodeInventory({ root, files: relativeFiles, sourceIdentity, testCases });
      if (inventory.error === 'BROWSER_NODE_CASE_LIMIT' || inventory.error === 'SELECTED_NODE_CASE_LIMIT') {
        return { error: inventory.error, testCases: [], observedCases: testCases.length,
          ...browserCaseCounts(testCases, relativeFiles), sourceFiles: [...sourceFiles].sort() };
      }
      testCases.splice(0, testCases.length, ...inventory.testCases);
      if (inventory.error) return { error: inventory.error, testCases, sourceFiles: [...sourceFiles].sort() };
    }
  } else if (runner === 'playwright') {
    if (!parsed || !Array.isArray(parsed.suites)) {
      return { error: 'INVALID_REPORT_SCHEMA', testCases: [] };
    }

    function walkSuites(suiteList, ancestors = []) {
      for (const suite of suiteList) {
        if (!suite || typeof suite !== 'object' || Array.isArray(suite)) return 'INVALID_REPORT_SCHEMA';
        if (Object.hasOwn(suite, 'specs') && !Array.isArray(suite.specs) ||
            Object.hasOwn(suite, 'suites') && !Array.isArray(suite.suites)) return 'INVALID_REPORT_SCHEMA';
        if (Array.isArray(suite.specs)) {
          for (const spec of suite.specs) {
            if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
              if (requireComplete) return 'INVALID_REPORT_SCHEMA';
              continue;
            }
            if ((!validCaseName(spec.file) || !validCaseName(spec.title) || !Array.isArray(spec.tests)) && requireComplete) {
              return 'INVALID_REPORT_SCHEMA';
            }
            if (!Array.isArray(spec.tests)) continue;
            let specFile = normalizePath(path.normalize(typeof spec.file === 'string' ? spec.file : ''));
            if (requireComplete && root && path.isAbsolute(specFile)) {
              const relative = normalizePath(path.relative(root, specFile));
              if (!relative || relative.startsWith('../') || path.isAbsolute(relative)) return 'OUTSIDE_REPORT_ROOT';
              specFile = relative;
            }
            if (expectedFiles.size && !expectedFiles.has(specFile)) return 'UNEXPECTED_REPORT_FILE';
            sourceFiles.add(specFile);
            const prepared = [];
            for (const test of spec.tests) {
              if (!test || typeof test !== 'object' || Array.isArray(test) || !Array.isArray(test.results)) {
                if (requireComplete) return 'INVALID_REPORT_SCHEMA';
                continue;
              }
               // Native Playwright JSON stores the title on spec, not test.
               if (!validCaseName(spec.title) || test.results.length === 0) {
                if (requireComplete) return 'INVALID_REPORT_SCHEMA';
                continue;
              }
              const project = test.projectName || test.projectId || 'default';
              if (typeof project !== 'string' || !validCaseName(project)) return 'INVALID_REPORT_SCHEMA';
               const id = JSON.stringify([specFile, ...ancestors, spec.title, project]);
              prepared.push({ test, id });
            }
            const counts = new Map();
            for (const { id } of prepared) counts.set(id, (counts.get(id) || 0) + 1);
            const occurrences = new Map();
            for (const { test, id } of prepared) {
              const occurrence = (occurrences.get(id) || 0) + 1;
              occurrences.set(id, occurrence);
              const occurrenceId = counts.get(id) > 1 ? `${id}#occurrence:${occurrence}` : undefined;
              if (counts.get(id) > 1) {
                // Duplicate declarations have distinct report identities but are not comparable:
                // randomized order cannot bind a duplicate title to its source assertion.
                const outcomes = test.results;
                for (const res of outcomes) {
                  if (!res || typeof res !== 'object' || Array.isArray(res)) return 'INVALID_REPORT_SCHEMA';
                  testCases.push({ testId: id, occurrenceId, status: caseStatus(res.status),
                    durationMs: typeof res.duration === 'number' ? Math.round(res.duration) : null,
                    incompleteIdentity: true, identityReason: 'DUPLICATE_CASE_IDENTITY' });
                }
              } else {
                for (const res of test.results) {
                  if (!res || typeof res !== 'object' || Array.isArray(res)) return 'INVALID_REPORT_SCHEMA';
                  testCases.push({ testId: id, status: caseStatus(res.status),
                    durationMs: typeof res.duration === 'number' ? Math.round(res.duration) : null });
                }
              }
            }
          }
        }
        if (Array.isArray(suite.suites)) {
          if (suite.suites.some(child => !child || typeof child !== 'object' || Array.isArray(child))) return 'INVALID_REPORT_SCHEMA';
          const error = walkSuites(suite.suites, [...ancestors, typeof suite.title === 'string' ? suite.title : '']);
          if (error) return error;
        }
      }
      return null;
    }

    const error = walkSuites(parsed.suites);
    if (error) return { error, testCases: [] };
    if (requireComplete && expectedFiles.size && [...expectedFiles].some(file => !sourceFiles.has(file))) return { error: 'MISSING_REPORT_FILE', testCases: [] };

    if (testCases.length === 0) {
      return { error: 'ZERO_TESTS_EXECUTED', testCases: [] };
    }
  }

  const executed = testCases.filter(test => ['passed', 'failed'].includes(test.status));
  const infrastructureFailure = parsed.wasInterrupted === true || parsed.numRuntimeErrorTestSuites > 0 ||
    testCases.some(test => ['infra_failure', 'cancelled'].includes(test.status));
  if (requireComplete && testCases.some(test => !['passed', 'failed'].includes(test.status) ||
      (test.incompleteIdentity && !(sourceBoundInventory && test.inventoryValid === true)))) {
    return { error: 'INCOMPLETE_CASE_INVENTORY', testCases, sourceFiles: [...sourceFiles].sort(), infrastructureFailure };
  }
  let suiteTimings;
  if (runner === 'jest' && typeof projectSuiteTimings === 'function') {
    try { suiteTimings = projectSuiteTimings(parsed.testResults, root); }
    catch (_) { /* Optional timings never replace case or infrastructure outcomes. */ }
  }
  return { error: executed.length ? null : 'ZERO_TESTS_EXECUTED', testCases, sourceFiles: [...sourceFiles].sort(),
    infrastructureFailure, ...(suiteTimings ? { suiteTimings } : {}) };
}

function caseStatus(status) {
  if (status === 'passed' || status === 'failed') return status;
  if (status === 'timedOut') return 'failed';
  if (['pending', 'skipped', 'todo', 'disabled'].includes(status)) return 'skipped';
  if (status === 'interrupted') return 'cancelled';
  return 'infra_failure';
}

function executeAttempt({ cmdInfo, root, silent, spawnImpl, runner, relativeFiles, fingerprints }) {
  const { reportPath } = cmdInfo;
  if (reportPath && fs.existsSync(reportPath)) fs.unlinkSync(reportPath);
  const result = spawnImpl(cmdInfo.cmd, cmdInfo.args, { cwd: root, stdio: silent ? 'pipe' : 'inherit',
    timeout: 15 * 60 * 1000, env: { ...process.env, PLAYWRIGHT_JSON_OUTPUT_NAME: reportPath } });
  const base = { attempt: cmdInfo.attempt, seed: cmdInfo.seed, exitCode: result.status };
  if (result.signal || result.error || !Number.isInteger(result.status)) {
    return { record: { ...base, exitCode: 1, status: 'infra_failure', signal: result.signal || null }, outcomes: [] };
  }
  // No optional pytest reporter plugin is installed: process-level diagnosis only, never case evidence.
  if (runner === 'pytest') return { record: { ...base, status: result.status === 0 ? 'passed' : 'failed' }, outcomes: [] };
  const report = parseTestReport(reportPath, runner, relativeFiles, { root });
  if (report.error) return { record: { ...base, exitCode: 1, status: 'infra_failure', error: report.error }, outcomes: [] };
  const infra = report.infrastructureFailure === true;
  const failed = report.testCases.some(test => test.status === 'failed');
  const outcomes = report.testCases.map(test => ({ ...test, candidate: fingerprints.candidateFingerprint,
    toolset: fingerprints.runnerFingerprint, environment: fingerprints.environmentFingerprint,
    seed: String(cmdInfo.seed), attempt: cmdInfo.attempt,
    incompleteIdentity: test.incompleteIdentity === true || fingerprints.incompleteIdentity || infra }));
  return { record: { ...base, status: infra ? 'infra_failure' : failed || result.status !== 0 ? 'failed' : 'passed',
    testCasesCount: report.testCases.length }, outcomes };
}

function resolveDefaultLedgerDir(root) {
  try {
    const gitDir = execFileSync('git', ['rev-parse', '--absolute-git-dir'], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']
    }).trim();
    if (gitDir && fs.existsSync(gitDir)) {
      return path.join(gitDir, 'flake-ledger');
    }
  } catch (_) {}
  return null;
}

function persistOutcomes(directory, outcomes, { isExplicit = false } = {}) {
  try {
    const ledger = new FlakeLedger({ directory });
    if (directory) ledger.load();
    ledger.recordOutcomes(outcomes);
    if (directory) ledger.save();
    return {
      suspectedFlakes: ledger.getSuspectedFlakes(),
      status: directory ? 'saved' : 'skipped'
    };
  } catch (err) {
    if (isExplicit) throw err;
    console.warn('[detect-flaky-tests] Warning: default flake ledger persistence skipped (storage unavailable or unwritable).');
    return {
      suspectedFlakes: [],
      status: 'failed',
      warning: 'storage unavailable or unwritable'
    };
  }
}

function changedTestFiles(root, env = process.env) {
  const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 });
  let candidates;
  try {
    const ref = env.LOCAL_CI_COMPARISON_BASE || 'origin/master';
    const base = git(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]).trim();
    candidates = [...git(['diff', '--name-only', '-z', '--diff-filter=ACMRTUXB', base, '--']).split('\0'),
      ...git(['ls-files', '--others', '--exclude-standard', '-z']).split('\0')];
  } catch (_) { throw new Error('COMPARISON_BASE_UNAVAILABLE: changed-test selection requires a resolvable comparison base'); }
  const files = [...new Set(candidates.filter(file => /\.(?:test|spec|vitest)\.js$/.test(file) || /(?:^|\/)test_[^/]+\.py$/.test(file)))].sort();
  if (!files.length) throw new Error('NO_CHANGED_TEST_FILES: select explicit test files; no full-suite repeat inferred');
  return files;
}

function detectFlakyTests(options = {}) {
  const root = options.root ? path.resolve(options.root) : process.cwd();
  const files = options.files?.length ? options.files : changedTestFiles(root);
  const runs = options.runs !== undefined ? options.runs : 3;
  const workers = options.workers !== undefined ? options.workers : 1;
  const initialSeed = options.seed !== undefined ? options.seed : null;
  const seed = normalizeSeed(initialSeed);
  const runner = options.runner || (files.length > 0 ? getRunnerForFile(files[0]) : null);
  const testNamePattern = options.testNamePattern || null;
  const randomize = options.randomize !== false;
  const dryRun = Boolean(options.dryRun);
  const explicitLedgerDir = options.explicitLedgerDir ?? (options.ledgerDir !== undefined);
  const ledgerDir = explicitLedgerDir
    ? (options.ledgerDir ? path.resolve(options.ledgerDir) : null)
    : resolveDefaultLedgerDir(root);
  const spawnImpl = options.spawnImpl || spawnSync;

  validateOptions({ root, files, runs, seed, workers, runner });

  const tempReportDir = path.join(root, '.local-ci-tmp', `flake-${crypto.randomUUID()}`);
  const reportPath = path.join(tempReportDir, 'report.json');

  const relativeFiles = files.map(f => normalizePath(path.relative(root, path.resolve(root, f))));
  const playwrightConfig = runner === 'playwright' ? resolvePlaywrightConfig(relativeFiles) : null;

  const commands = buildCommands({
    root,
    files,
    runner,
    runs,
    seed,
    workers,
    testNamePattern,
    randomize,
    reportPath
  });

  if (dryRun) {
    return {
      dryRun: true,
      runner,
      runs,
      workers,
      seed,
      commands: commands.map(c => ({
        attempt: c.attempt,
        seed: c.seed,
        cmd: c.cmd,
        args: c.args
      }))
    };
  }

  const beforeSourceHash = computeWorkingSourceHash(root, files);
  const fingerprints = computeFingerprints(root, files, runner, { seed, workers, playwrightConfig });

  fs.mkdirSync(tempReportDir, { recursive: true, mode: 0o700 });

  const attemptResults = [];
  let anyFailed = false;
  let hasInfraFailure = false;
  const perTestOutcomes = [];

  try {
    for (const cmdInfo of commands) {
      const { record, outcomes } = executeAttempt({ cmdInfo, root, silent: options.silent, spawnImpl,
        runner, relativeFiles, fingerprints });
      attemptResults.push(record);
      perTestOutcomes.push(...outcomes);
      if (record.status !== 'passed') anyFailed = true;
      if (record.status === 'infra_failure') hasInfraFailure = true;
    }
  } finally {
    try {
      fs.rmSync(tempReportDir, { recursive: true, force: true });
    } catch (_) {}
  }

  // Recheck candidate source hash to ensure no mutation occurred during execution
  const afterSourceHash = computeWorkingSourceHash(root, files);
  if (beforeSourceHash !== afterSourceHash) {
    hasInfraFailure = true;
    anyFailed = true;
    for (const outcome of perTestOutcomes) {
      outcome.incompleteIdentity = true;
    }
  }

  const { suspectedFlakes, status: ledgerStatus, warning: ledgerWarning } = persistOutcomes(
    ledgerDir,
    perTestOutcomes,
    { isExplicit: explicitLedgerDir }
  );

  const finalExitCode = anyFailed ? 1 : 0;
  let verdict;
  if (hasInfraFailure) {
    verdict = 'INFRA_FAILURE';
  } else if (anyFailed) {
    verdict = suspectedFlakes.length > 0 ? 'SUSPECTED_NONDETERMINISM' : 'TEST_FAILURE';
  } else {
    verdict = 'ALL_PASSED_DIAGNOSTIC_ONLY';
  }

  return {
    dryRun: false,
    finalExitCode,
    runner,
    files: relativeFiles,
    seed,
    totalAttempts: commands.length,
    attempts: attemptResults,
    fingerprints,
    suspectedFlakes,
    verdict,
    ledgerStatus,
    ledgerWarning
  };
}

function parseCliArgs(args) {
  let root = process.cwd();
  let runs = 3;
  let workers = 1;
  let seed = null;
  let runner = null;
  let testNamePattern = null;
  let randomize = true;
  let dryRun = false;
  let ledgerDir = undefined;
  let explicitLedgerDir = false;
  const files = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      return { showHelp: true };
    }
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--no-randomize') {
      randomize = false;
    } else if (arg.startsWith('--root=')) {
      root = arg.slice('--root='.length);
    } else if (arg === '--root') {
      if (i + 1 >= args.length || args[i + 1].startsWith('-')) throw new Error('MISSING_OPTION_VALUE: --root requires a directory path');
      root = args[++i];
    } else if (arg.startsWith('--runs=')) {
      runs = Number(arg.slice('--runs='.length));
    } else if (arg === '--runs') {
      if (i + 1 >= args.length || args[i + 1].startsWith('-')) throw new Error('MISSING_OPTION_VALUE: --runs requires a number');
      runs = Number(args[++i]);
    } else if (arg.startsWith('--workers=')) {
      workers = Number(arg.slice('--workers='.length));
    } else if (arg === '--workers') {
      if (i + 1 >= args.length || args[i + 1].startsWith('-')) throw new Error('MISSING_OPTION_VALUE: --workers requires a number');
      workers = Number(args[++i]);
    } else if (arg.startsWith('--seed=')) {
      seed = arg.slice('--seed='.length);
    } else if (arg === '--seed') {
      if (i + 1 >= args.length || !/^-?\d+$/.test(args[i + 1])) throw new Error('MISSING_OPTION_VALUE: --seed requires a signed 32-bit integer');
      seed = args[++i];
    } else if (arg.startsWith('--runner=')) {
      runner = arg.slice('--runner='.length);
    } else if (arg === '--runner') {
      if (i + 1 >= args.length || args[i + 1].startsWith('-')) throw new Error('MISSING_OPTION_VALUE: --runner requires a runner name');
      runner = args[++i];
    } else if (arg.startsWith('--testNamePattern=') || arg.startsWith('-t=')) {
      testNamePattern = arg.slice(arg.indexOf('=') + 1);
    } else if (arg === '-t' || arg === '--testNamePattern') {
      if (i + 1 >= args.length || args[i + 1].startsWith('-')) throw new Error('MISSING_OPTION_VALUE: -t requires a pattern string');
      testNamePattern = args[++i];
    } else if (arg.startsWith('--ledger-dir=')) {
      ledgerDir = arg.slice('--ledger-dir='.length);
      explicitLedgerDir = true;
    } else if (arg === '--ledger-dir') {
      if (i + 1 >= args.length || args[i + 1].startsWith('-')) throw new Error('MISSING_OPTION_VALUE: --ledger-dir requires a directory path');
      ledgerDir = args[++i];
      explicitLedgerDir = true;
    } else if (arg.startsWith('-')) {
      throw new Error(`UNKNOWN_ARGUMENT: ${arg}`);
    } else {
      files.push(arg);
    }
  }

  return {
    showHelp: false,
    root,
    files,
    runs,
    workers,
    seed,
    runner,
    testNamePattern,
    randomize,
    dryRun,
    ledgerDir,
    explicitLedgerDir
  };
}

function printHelp() {
  console.log('Usage: node scripts/detect-flaky-tests.js [options] [test-files...]');
  console.log('Default selection: changed tests vs LOCAL_CI_COMPARISON_BASE or origin/master, including untracked tests.');
  console.log('Empty/unresolved base, >20 files or mixed runner/config families fail; supply explicit files to narrow.');
  console.log('\nOptions:');
  console.log('  --runs <N>                 Number of repeated executions (1-50, default: 3)');
  console.log('  --seed <seed>              Randomization seed (signed 32-bit integer)');
  console.log('  --workers <N>              Worker count (1-16, default: 1)');
  console.log('  --runner <runner>          Runner: jest | vitest | playwright | pytest (auto-detected if omitted)');
  console.log('  -t, --testNamePattern <p>  Pattern filter for test names');
  console.log('  --dry-run                  Print exact argv arrays without spawning processes');
  console.log('  --no-randomize             Disable shuffle/randomization');
  console.log('  --ledger-dir <dir>         Directory to record outcomes into flake ledger');
  console.log('  --root <path>              Repository root directory');
  console.log('  --help, -h                 Show this help message');
  console.log('\nSafety Constraints:');
  console.log('  - Unbounded full-suite repeats are prohibited; explicit test files must be specified.');
  console.log('  - Outside-root paths, directories, malformed limits, and unknown files are rejected.');
  console.log('  - Diagnostics non-assurance: any failed attempt remains non-zero; no retry makes red green.');
}

function runCli() {
  let releaseHeavyRun;
  try {
    const parsed = parseCliArgs(process.argv.slice(2));
    if (parsed.showHelp) {
      printHelp();
      process.exitCode = 0;
      return;
    }

    if (parsed.dryRun) {
      const result = detectFlakyTests(parsed);
      console.log(JSON.stringify(result, null, 2));
      process.exitCode = 0;
      return;
    }

    const root = fs.realpathSync(path.resolve(parsed.root));
    const readiness = assessResourceReadiness({ target: root, requiredBytes: 0, requiredInodes: 1,
      headroomBytes: HEADROOM_BYTES });
    assertSnapshotReadiness(readiness);
    releaseHeavyRun = acquireHeavyRunLease();
    console.warn(formatResourceReadiness(readiness));
    const result = detectFlakyTests({ ...parsed, root });

    console.log('\n--- Flake Detection Summary ---');
    console.log(`Runner:        ${result.runner}`);
    console.log(`Files:         ${result.files.join(', ')}`);
    console.log(`Seed:          ${result.seed}`);
    console.log(`Attempts:      ${result.totalAttempts}`);
    console.log(`Verdict:       ${result.verdict}`);
    console.log(`Candidate FP:  ${result.fingerprints.candidateFingerprint.slice(0, 16)}...`);
    console.log(`Runner FP:     ${result.fingerprints.runnerFingerprint.slice(0, 16)}...`);
    console.log(`Env FP:        ${result.fingerprints.environmentFingerprint.slice(0, 16)}...`);

    if (result.suspectedFlakes.length > 0) {
      console.log('\n[!] Suspected Non-Determinism Detected:');
      for (const flake of result.suspectedFlakes) {
        console.log(`  - Test: ${flake.testId} (seed: ${flake.seed || 'none'}, passes: ${flake.passes}, failures: ${flake.failures})`);
      }
    }

    process.exitCode = result.finalExitCode;
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exitCode = 1;
  } finally {
    if (releaseHeavyRun) {
      try { releaseHeavyRun(); }
      catch (_) { console.error('Flake diagnostic heavy-run cleanup is unconfirmed; the owned lease was retained.'); process.exitCode = 1; }
    }
  }
}

if (require.main === module) {
  runCli();
}

module.exports = {
  detectFlakyTests,
  buildCommands,
  getRunnerForFile,
  resolvePlaywrightConfig,
  validateOptions,
  parseCliArgs,
  normalizeSeed,
  computeFingerprints,
  parseTestReport,
  resolveDefaultLedgerDir,
  changedTestFiles,
  MAX_RUNS_ALLOWED,
  MAX_WORKERS_ALLOWED,
  MAX_FILES_ALLOWED
};
