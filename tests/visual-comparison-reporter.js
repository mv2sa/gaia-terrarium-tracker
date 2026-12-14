'use strict';

const fs = require('fs');
const path = require('path');
const { fsyncDirectory } = require('../lib/atomic-write');
const registryData = JSON.parse(fs.readFileSync(path.join(__dirname, 'visual-comparison-registry.json'), 'utf8'));
const { validateComparisonExecutions, VISUAL_REPORT_ROLES } = require('../scripts/local-ci/visual-comparison-results');

const KNOWN_COMMAND_IDS = new Set([
  'test-visual',
  'test-arcadia-visual',
  'test-evergreen-visual',
  'test-settings-visual'
]);

const SAFE_SNAPSHOT_REGEX = /^[a-zA-Z0-9_.-]+\.png$/;
const STRICT_HEX_TEST_ID_REGEX = /^[a-f0-9]{16}$|^[a-f0-9]{64}$/;
const SAFE_PROJECT_REGEX = /^[a-zA-Z0-9_-]*$/;
const ALLOWED_WRITE_ERRORS = new Set([
  'ERR_UNSAFE_ROOT', 'ERR_UNSAFE_PARENT_DIR', 'ERR_UNSAFE_REPORT_DIR',
  'ERR_UNSAFE_TARGET_FILE', 'ERR_REPORT_SIZE_EXCEEDED', 'ERR_PENDING_FILE_EXISTS'
]);

function writeError(code, detail) {
  const err = new Error(detail ? `${code}: ${detail}` : code);
  err.reportWriteCode = code;
  if (detail) err.reportWriteDetail = detail;
  return err;
}

function unsafeDirectoryReason(stat, allowedUids, modeMask) {
  if (stat.isSymbolicLink()) return 'symlink';
  if (!stat.isDirectory()) return 'not-directory';
  if (!allowedUids.includes(stat.uid)) return `uid ${stat.uid}`;
  if (stat.mode & modeMask) return `mode ${(stat.mode & 0o7777).toString(8).padStart(4, '0')}`;
  return null;
}

function flagValues(argv, names) {
  const values = [];
  for (let index = 2; index < argv.length; index++) {
    const arg = argv[index];
    if (names.includes(arg)) values.push(argv[++index] || '');
    else for (const name of names) if (arg.startsWith(name + '=')) values.push(arg.slice(name.length + 1));
  }
  return values;
}

class VisualComparisonReporter {
  constructor(options = {}) {
    this.options = options || {};
    this.commandId = options.commandId || null;
    this.registry = Array.isArray(options.registry) ? options.registry : registryData;
    this.recorded = [];
    this.malformedCount = 0;
    this.unknownCount = 0;
    this.hasGenuineFailure = false;
    this.isInterrupted = false;
    this.isListMode = false;
    this.role = VISUAL_REPORT_ROLES.full;
    this.mode = 'visual';
    this.requireComplete = true;
    this.completeInventory = true;
    this.invalidConfig = !KNOWN_COMMAND_IDS.has(this.commandId);
  }

  onBegin(config, _suite) {
    this.config = config;
    const argv = process.argv;

    if (argv.includes('--list')) {
      this.isListMode = true;
      return;
    }

    const isBrowser = this._detectExactBrowserRole(config, argv);
    if (isBrowser) {
      this.role = VISUAL_REPORT_ROLES.browser;
      this.mode = 'browser';
      this.requireComplete = false;
      this.completeInventory = false;
      return;
    }

    const isPartial = this._detectPartialSelection(config, argv);
    if (isPartial) {
      this.role = VISUAL_REPORT_ROLES.diagnostic;
      this.mode = 'partial';
      this.requireComplete = false;
      this.completeInventory = false;
    } else {
      this.role = VISUAL_REPORT_ROLES.full;
      this.mode = 'visual';
      this.requireComplete = true;
      this.completeInventory = true;
    }
  }

  _detectExactBrowserRole(_config, argv) {
    const values = flagValues(argv, ['--grep-invert', '-i']);
    return ['test-arcadia-visual', 'test-evergreen-visual'].includes(this.commandId) &&
      values.length === 1 && values[0] === '@visual';
  }

  _detectPartialSelection(config, argv) {
    // 1. Shard, repeat, project
    if (argv.some(a => a.startsWith('--shard'))) return true;
    if (argv.some(a => a.startsWith('--repeat-each'))) return true;
    if (argv.some(a => a === '--last-failed' || a === '--only-changed' || a.startsWith('--only-changed=') ||
      a === '--test-list' || a.startsWith('--test-list='))) return true;
    if (argv.some(a => a === '--project' || a === '-p' || a.startsWith('--project='))) return true;
    if (flagValues(argv, ['--grep-invert', '-i']).length > 0) return true;

    const FLAGS_WITH_ARG = new Set([
      '-c', '--config',
      '-o', '--output',
      '-r', '--reporter',
      '-g', '--grep',
      '-i', '--grep-invert',
      '-p', '--project',
      '-j', '--workers',
      '--timeout',
      '--max-failures', '--global-timeout', '--trace', '--test-list', '--only-changed', '--tsconfig',
      '--repeat-each',
      '--retries',
      '--shard'
    ]);

    // 2. Positional path arguments (any directory or spec/test file)
    // Find arguments that do not start with '-' and are not node/playwright/config-value
    let skipNext = false;
    for (let i = 2; i < argv.length; i++) {
      const arg = argv[i];
      if (skipNext) {
        skipNext = false;
        continue;
      }
      if (arg === 'test' || arg === 'playwright') continue;
      if (FLAGS_WITH_ARG.has(arg)) {
        skipNext = true;
        continue;
      }
      if (arg.startsWith('-')) {
        continue;
      }
      // Non-flag argument is a positional selector (e.g. dir, file, pattern)
      return true;
    }

    // 3. Grep selection
    if (this.commandId === 'test-arcadia-visual' || this.commandId === 'test-evergreen-visual') {
      // Must be EXACTLY @visual
      const isExactVisual = this._isExactGrepVisual(config?.grep, argv);
      if (!isExactVisual) {
        return true;
      }
    } else {
      // test-visual and test-settings-visual canonical commands have NO grep
      // Playwright's default /.*/ is not a user selection. Configuration alone
      // must never downgrade a canonical command's inventory requirement.
      if (argv.some(a => a === '--grep' || a === '-g' || a.startsWith('--grep=') || a.startsWith('-g='))) {
        return true;
      }
    }

    return false;
  }

  _isExactGrepVisual(_grepConfig, argv) {
    const values = flagValues(argv, ['--grep', '-g']);
    return values.length === 1 && values[0] === '@visual' && flagValues(argv, ['--grep-invert', '-i']).length === 0;
  }

  onTestEnd(test, result) {
    if (this.isListMode) return;

    if (result && result.status !== 'passed' && result.status !== 'skipped') {
      this.hasGenuineFailure = true;
    }
    if (result && (result.status === 'interrupted' || result.status === 'timedout')) {
      this.isInterrupted = true;
    }

    const annotations = Array.isArray(result?.annotations) ? result.annotations : [];
    for (const ann of annotations) {
      if (!ann || ann.type !== 'visual-comparison') continue;

      // Malformed JSON size limit BEFORE parse (max 4096 bytes)
      if (!ann.description || typeof ann.description !== 'string' || ann.description.length > 4096) {
        this.malformedCount++;
        continue;
      }

      let parsed;
      try {
        parsed = JSON.parse(ann.description);
      } catch (_) {
        this.malformedCount++;
        continue;
      }

      // Closed schema: exact 7 fields
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        this.malformedCount++;
        continue;
      }

      const keys = Object.keys(parsed);
      if (keys.length !== 7) {
        this.malformedCount++;
        continue;
      }

      if (parsed.version !== 1) {
        this.malformedCount++;
        continue;
      }

      if (typeof parsed.caseId !== 'string' || !parsed.caseId || parsed.caseId.length > 128) {
        this.malformedCount++;
        continue;
      }

      const regEntry = this.registry.find(e => e.caseId === parsed.caseId);
      if (!regEntry) {
        this.unknownCount++;
        continue;
      }

      if (typeof parsed.snapshotName !== 'string' || parsed.snapshotName.length > 128) {
        this.malformedCount++;
        continue;
      }
      if (parsed.snapshotName !== '' && !SAFE_SNAPSHOT_REGEX.test(parsed.snapshotName)) {
        this.malformedCount++;
        continue;
      }

      if (typeof parsed.project !== 'string' || parsed.project.length > 64 || !SAFE_PROJECT_REGEX.test(parsed.project)) {
        this.malformedCount++;
        continue;
      }

      if (typeof parsed.testId !== 'string' || !STRICT_HEX_TEST_ID_REGEX.test(parsed.testId)) {
        this.malformedCount++;
        continue;
      }

      if (parsed.status !== 'passed' && parsed.status !== 'failed') {
        this.malformedCount++;
        continue;
      }

      if (typeof parsed.soft !== 'boolean') {
        this.malformedCount++;
        continue;
      }

      // Check test location binding against registry specFile
      const testFile = (test?.location?.file || '').replace(/\\/g, '/');
      const expectedSpec = regEntry.specFile.replace(/\\/g, '/');
      const actualProject = test?.parent?.project?.()?.name;
      if (!testFile || path.relative(process.cwd(), testFile).split(path.sep).join('/') !== expectedSpec ||
          actualProject !== parsed.project) {
        this.malformedCount++;
        continue;
      }

      // Record count before unbounded read
      if (this.recorded.length >= 500) {
        this.malformedCount++;
        continue;
      }

      this.recorded.push({
        version: 1,
        caseId: parsed.caseId,
        snapshotName: parsed.snapshotName,
        project: parsed.project,
        testId: parsed.testId,
        status: parsed.status,
        soft: parsed.soft
      });
    }
  }

  onEnd(result) {
    if (this.isListMode) return;

    let validation;
    try {
      validation = validateComparisonExecutions({
        commandId: this.commandId,
        executions: this.recorded,
        registry: this.registry,
        requireComplete: this.requireComplete,
        mode: this.mode
      });
    } catch (_) {
      validation = {
        ok: false,
        summary: { registeredCases: 0, executedCases: 0, totalExecutions: 0, failedComparisons: 0, completeInventory: false, passed: false },
        unknownCount: 1,
        duplicates: [],
        missing: [],
        failedComparisons: [],
        malformedCount: 1
      };
    }

    const runSucceeded = result && result.status === 'passed' && !this.hasGenuineFailure && !this.isInterrupted;
    let inventorySucceeded = validation.ok && this.malformedCount === 0 && this.unknownCount === 0 && !this.invalidConfig;
    const overallPassed = Boolean(runSucceeded && inventorySucceeded);
    let reportWriteError = null;

    // Attempt safe report writing
    if (this.commandId && KNOWN_COMMAND_IDS.has(this.commandId)) {
      try {
        this._writeReportFile(validation, overallPassed);
      } catch (err) {
        reportWriteError = ALLOWED_WRITE_ERRORS.has(err?.message)
          ? err.message
          : ALLOWED_WRITE_ERRORS.has(err?.reportWriteCode)
            ? (err.reportWriteDetail ? `${err.reportWriteCode} (${err.reportWriteDetail})` : err.reportWriteCode)
            : 'ERR_REPORT_WRITE_FAILED';
        inventorySucceeded = false;
      }
    }

    if (process.env.VISUAL_INVENTORY_QUIET !== '1') {
      if (this.mode === 'browser') {
        console.log(`[visual-inventory] Role 'browser': ${this.recorded.length} visual comparisons executed (required: 0).`);
      } else if (this.mode === 'partial') {
        console.log(`[visual-inventory] Command '${this.commandId}' (role: '${this.role}', partial): ${validation.summary.executedCases}/${validation.summary.registeredCases} cases executed (${validation.summary.totalExecutions} total comparisons, complete: ${validation.summary.completeInventory}).`);
      } else {
        console.log(`[visual-inventory] Command '${this.commandId}': ${validation.summary.executedCases}/${validation.summary.registeredCases} cases executed (${validation.summary.totalExecutions} total comparisons, complete: ${validation.summary.completeInventory}).`);
      }
    }

    const details = `${reportWriteError ? `, reportWriteError: ${reportWriteError}` : ''}` +
      `${validation.failedComparisons.length ? `, failedCaseIds: [${validation.failedComparisons.slice(0, 20).join(', ')}]` : ''}` +
      `${validation.missing.length ? `, missingCaseIds: [${validation.missing.slice(0, 20).join(', ')}]` : ''}`;
    if (!runSucceeded) {
      if (!inventorySucceeded) {
        console.error(
          `[visual-inventory] Inventory anomalies detected alongside test failure (unknown: ${this.unknownCount + validation.unknownCount}, duplicates: ${validation.duplicates.length}, missing: ${validation.missing.length}, failedComparisons: ${validation.summary.failedComparisons || 0}, malformed: ${this.malformedCount + validation.malformedCount}${details}).`
        );
      }
      return result?.status === 'passed' ? { status: 'failed' } : undefined;
    }

    if (!inventorySucceeded) {
      console.error(
        `[visual-inventory] Inventory validation failed (unknown: ${this.unknownCount + validation.unknownCount}, duplicates: ${validation.duplicates.length}, missing: ${validation.missing.length}, failedComparisons: ${validation.summary.failedComparisons || 0}, malformed: ${this.malformedCount + validation.malformedCount}${details}).`
      );
      return { status: 'failed' };
    }
  }

  _writeReportFile(validation, overallPassed) {
    const execRoot = path.resolve(process.cwd());
    const realExec = fs.realpathSync(execRoot);
    if (realExec !== execRoot) {
      throw writeError('ERR_UNSAFE_ROOT', `non-canonical root ${execRoot}`);
    }
    for (let directory = execRoot; ; directory = path.dirname(directory)) {
      const stat = fs.lstatSync(directory);
      const sticky = ['/tmp', '/var/tmp'].includes(directory) && stat.uid === 0 && (stat.mode & 0o1000);
      const reason = unsafeDirectoryReason(stat, [0, process.getuid()], sticky ? 0 : 0o022);
      if (reason) throw writeError('ERR_UNSAFE_ROOT', `ancestor ${directory} (${reason})`);
      if (directory === path.dirname(directory)) break;
    }

    const parentDir = path.join(execRoot, '.local-ci-tmp');
    if (fs.existsSync(parentDir)) {
      const pStat = fs.lstatSync(parentDir);
      const reason = unsafeDirectoryReason(pStat, [process.getuid()], 0o022);
      if (reason) throw writeError('ERR_UNSAFE_PARENT_DIR', `${parentDir} (${reason})`);
    } else {
      fs.mkdirSync(parentDir, { mode: 0o700 });
    }

    const reportDir = path.join(parentDir, 'visual-comparisons');
    // The Arcadia and Evergreen reporters can finish at the same time.
    // Validate the winning directory even if another reporter created it.
    try { fs.mkdirSync(reportDir, { mode: 0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    const reason = unsafeDirectoryReason(fs.lstatSync(reportDir), [process.getuid()], 0o077);
    if (reason) throw writeError('ERR_UNSAFE_REPORT_DIR', `${reportDir} (${reason})`);

    const targetPath = path.join(reportDir, `${this.commandId}.json`);
    if (fs.existsSync(targetPath)) {
      const tStat = fs.lstatSync(targetPath);
      if (tStat.isSymbolicLink() || !tStat.isFile() || tStat.nlink !== 1 || tStat.uid !== process.getuid() ||
          (tStat.mode & 0o077) !== 0 || tStat.size > 1024 * 1024) {
        throw new Error('ERR_UNSAFE_TARGET_FILE');
      }
    }

    const payload = {
      authority: false,
      version: 1,
      commandId: this.commandId,
      role: this.role,
      completeInventory: Boolean(validation.summary.completeInventory),
      ok: overallPassed,
      timestamp: new Date().toISOString(),
      summary: {
        registeredCases: validation.summary.registeredCases,
        executedCases: validation.summary.executedCases,
        totalExecutions: validation.summary.totalExecutions,
        failedComparisons: validation.summary.failedComparisons || 0,
        completeInventory: Boolean(validation.summary.completeInventory),
        passed: overallPassed
      },
      executions: this.recorded
    };

    const jsonStr = JSON.stringify(payload, null, 2);
    if (Buffer.byteLength(jsonStr, 'utf8') > 1024 * 1024) {
      throw new Error('ERR_REPORT_SIZE_EXCEEDED');
    }

    const tmpPath = path.join(reportDir, `${this.commandId}.pending`);

    let fd;
    try {
      fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    } catch (error) {
      if (error.code === 'EEXIST') throw new Error('ERR_PENDING_FILE_EXISTS');
      throw error;
    }
    try {
      fs.writeFileSync(fd, jsonStr, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }

    fs.renameSync(tmpPath, targetPath);
    fsyncDirectory(fs, reportDir);
  }
}

module.exports = VisualComparisonReporter;
