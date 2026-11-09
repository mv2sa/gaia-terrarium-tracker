'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  DEFAULT_DIAGNOSTIC_MODE,
  DIAGNOSTIC_MODES,
  DIAGNOSTIC_MODE_FILES,
  DIAGNOSTIC_COMMANDS,
  buildDiagnosticCommand,
  executeNativeQualificationDiagnostic,
  validateNativeDiagnosticResult,
  validateSchedulingMeasurement
} = require('../scripts/local-ci/native-qualification-profile');
const { runSnapshotProcess } = require('../scripts/local-ci/snapshot-process');
const { execute: executeSnapshotRunner } = require('../scripts/local-ci/snapshot-runner');

describe('diagnostic native closed experiment modes & schema validation', () => {
  let root;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-diag-suite-'));
    fs.chmodSync(root, 0o700);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function makeValidResult(mode = DEFAULT_DIAGNOSTIC_MODE) {
    return {
      commands: [...DIAGNOSTIC_COMMANDS[mode]],
      results: [{
        id: mode,
        status: 'pass',
        exitCode: 0,
        signal: null,
        durationMs: 1250
      }],
      wallTimeMs: 1300,
      fullRun: false,
      receiptPublished: false,
      authority: false,
      selectedCoverageOnly: true
    };
  }

  function makeValidMeasurement(mode = DEFAULT_DIAGNOSTIC_MODE) {
    return {
      version: 1,
      mode,
      monotonicStartMs: 1000,
      endMs: 2250,
      durationMs: 1250,
      status: 'pass',
      exitCode: 0,
      signal: null,
      hostIoPressure: {
        before: { someTotal: 1000, fullTotal: 500 },
        after: { someTotal: 1200, fullTotal: 600 }
      },
      coordinatorCpu: {
        before: { userCpu: 50000, systemCpu: 10000 },
        after: { userCpu: 80000, systemCpu: 20000 }
      }
    };
  }

  describe('3 closed diagnostic modes and file configurations', () => {
    test('exposes exact 3 frozen diagnostic modes and matching file arrays', () => {
      expect(DIAGNOSTIC_MODES).toEqual([
        'diagnostic-native-closeout-v2',
        'diagnostic-native-cohort-v1',
        'diagnostic-native-companions-v1'
      ]);
      expect(Object.isFrozen(DIAGNOSTIC_MODES)).toBe(true);

      expect(DIAGNOSTIC_MODE_FILES['diagnostic-native-closeout-v2']).toEqual([
        'tests/delivery-project-closeout-v2-native.test.js'
      ]);
      expect(DIAGNOSTIC_MODE_FILES['diagnostic-native-cohort-v1']).toEqual([
        'tests/delivery-project-closeout-v2-native.test.js',
        'tests/observation-lock-multiprocess.test.js',
        'tests/restore-atomic-publication.test.js',
        'tests/keeper-ai-owner-acceptance.test.js'
      ]);
      expect(DIAGNOSTIC_MODE_FILES['diagnostic-native-companions-v1']).toEqual([
        'tests/observation-lock-multiprocess.test.js',
        'tests/restore-atomic-publication.test.js',
        'tests/keeper-ai-owner-acceptance.test.js'
      ]);

      for (const mode of DIAGNOSTIC_MODES) {
        expect(Object.isFrozen(DIAGNOSTIC_MODE_FILES[mode])).toBe(true);
        const cmd = buildDiagnosticCommand(mode);
        expect(cmd.id).toBe(mode);
        expect(cmd.stage).toBe('node');
        expect(cmd.run.cmd).toBe('node');
        expect(cmd.run.args[0]).toBe('-e');
        expect(cmd.run.args[1]).toContain(JSON.stringify(DIAGNOSTIC_MODE_FILES[mode]));
      }
    });
  });

  describe('validateNativeDiagnosticResult strict schema enforcement across all modes', () => {
    test('accepts valid closed diagnostic result shapes for all 3 modes', () => {
      for (const mode of DIAGNOSTIC_MODES) {
        const valid = makeValidResult(mode);
        expect(validateNativeDiagnosticResult(valid, mode)).toBe(true);
      }
    });

    test('rejects unexpected or authority keys at root level with static error without leaking secret names', () => {
      const extraKey = { ...makeValidResult(), GITHUB_TOKEN_SECRET: 'secret-val' };
      let caughtError = null;
      try {
        validateNativeDiagnosticResult(extraKey);
      } catch (err) {
        caughtError = err;
      }
      expect(caughtError).not.toBeNull();
      expect(caughtError.message).toBe('Invalid diagnostic result: unexpected key.');
      expect(caughtError.message).not.toContain('GITHUB_TOKEN_SECRET');

      const authorityKey = { ...makeValidResult(), receiptAuthority: true };
      expect(() => validateNativeDiagnosticResult(authorityKey)).toThrow('Invalid diagnostic result: unexpected key.');

      const diagReport = { ...makeValidResult(), diagnosticReport: {} };
      expect(() => validateNativeDiagnosticResult(diagReport)).toThrow('Invalid diagnostic result: unexpected key.');
    });

    test('rejects flag mismatches (fullRun, receiptPublished, authority, selectedCoverageOnly)', () => {
      expect(() => validateNativeDiagnosticResult({ ...makeValidResult(), fullRun: true })).toThrow('flag mismatch');
      expect(() => validateNativeDiagnosticResult({ ...makeValidResult(), receiptPublished: true })).toThrow('flag mismatch');
      expect(() => validateNativeDiagnosticResult({ ...makeValidResult(), authority: true })).toThrow('flag mismatch');
      expect(() => validateNativeDiagnosticResult({ ...makeValidResult(), selectedCoverageOnly: false })).toThrow('flag mismatch');
    });

    test('rejects invalid wallTimeMs or non-matching commands', () => {
      expect(() => validateNativeDiagnosticResult({ ...makeValidResult(), wallTimeMs: -1 })).toThrow('invalid wallTimeMs');
      expect(() => validateNativeDiagnosticResult({ ...makeValidResult(), wallTimeMs: Infinity })).toThrow('invalid wallTimeMs');
      expect(() => validateNativeDiagnosticResult({ ...makeValidResult(), commands: [] })).toThrow('commands mismatch');
      expect(() => validateNativeDiagnosticResult({ ...makeValidResult(), commands: ['unknown-command'] })).toThrow('commands mismatch');
      expect(() => validateNativeDiagnosticResult(makeValidResult('diagnostic-native-cohort-v1'), 'diagnostic-native-closeout-v2')).toThrow('commands mismatch');
    });

    test('rejects invalid results item structure or unexpected item keys with static error', () => {
      const badItem = { ...makeValidResult(), results: ['not-an-object'] };
      expect(() => validateNativeDiagnosticResult(badItem)).toThrow('item must be object');

      const extraItemKey = makeValidResult();
      extraItemKey.results[0].API_KEY_SECRET = 'leak-test';
      let caughtError = null;
      try {
        validateNativeDiagnosticResult(extraItemKey);
      } catch (err) {
        caughtError = err;
      }
      expect(caughtError).not.toBeNull();
      expect(caughtError.message).toBe('Invalid diagnostic result: unexpected item key.');
      expect(caughtError.message).not.toContain('API_KEY_SECRET');
    });

    test('rejects non-pass status, nonzero exitCode, non-null signal, or invalid durationMs', () => {
      const failedStatus = makeValidResult();
      failedStatus.results[0].status = 'failed';
      expect(() => validateNativeDiagnosticResult(failedStatus)).toThrow('item attributes mismatch');

      const nonZeroCode = makeValidResult();
      nonZeroCode.results[0].exitCode = 1;
      expect(() => validateNativeDiagnosticResult(nonZeroCode)).toThrow('item attributes mismatch');

      const withSignal = makeValidResult();
      withSignal.results[0].signal = 'SIGTERM';
      expect(() => validateNativeDiagnosticResult(withSignal)).toThrow('item attributes mismatch');

      const badDuration = makeValidResult();
      badDuration.results[0].durationMs = -5;
      expect(() => validateNativeDiagnosticResult(badDuration)).toThrow('item attributes mismatch');
    });
  });

  describe('validateSchedulingMeasurement schema enforcement', () => {
    test('rejects nested payloads, arbitrary output labels, counter drift and duration mismatches', () => {
      const extra = makeValidMeasurement();
      extra.hostIoPressure.before.API_KEY_SECRET = 'private';
      expect(() => validateSchedulingMeasurement(extra)).toThrow('invalid hostIoPressure before');
      const badCounter = makeValidMeasurement();
      badCounter.coordinatorCpu.after.userCpu = Infinity;
      expect(() => validateSchedulingMeasurement(badCounter)).toThrow('invalid counter');
      const regressed = makeValidMeasurement();
      regressed.hostIoPressure.after.someTotal = 1;
      expect(() => validateSchedulingMeasurement(regressed)).toThrow('counter regression');
      expect(() => validateSchedulingMeasurement({ ...makeValidMeasurement(), status: 'private arbitrary text' })).toThrow('invalid status');
      expect(() => validateSchedulingMeasurement({ ...makeValidMeasurement(), durationMs: 1 })).toThrow('duration mismatch');
      expect(() => validateSchedulingMeasurement(makeValidMeasurement(), 'diagnostic-native-companions-v1')).toThrow('mode mismatch');
      expect(() => buildDiagnosticCommand('constructor')).toThrow('INVALID_DIAGNOSTIC_MODE');
    });
    test('accepts valid scheduling measurement shapes', () => {
      for (const mode of DIAGNOSTIC_MODES) {
        const valid = makeValidMeasurement(mode);
        expect(validateSchedulingMeasurement(valid)).toBe(true);
      }
    });

    test('rejects invalid types, unexpected keys, or unrecognized mode', () => {
      expect(() => validateSchedulingMeasurement(null)).toThrow('expected object');
      expect(() => validateSchedulingMeasurement({ ...makeValidMeasurement(), extraKey: true })).toThrow('unexpected key');
      expect(() => validateSchedulingMeasurement({ ...makeValidMeasurement(), version: 2 })).toThrow('version mismatch');
      expect(() => validateSchedulingMeasurement({ ...makeValidMeasurement(), mode: 'unknown-mode' })).toThrow('mode unrecognized');
    });

    test('rejects non-finite timestamps or durations', () => {
      expect(() => validateSchedulingMeasurement({ ...makeValidMeasurement(), monotonicStartMs: -1 })).toThrow('invalid monotonicStartMs');
      expect(() => validateSchedulingMeasurement({ ...makeValidMeasurement(), endMs: 500, monotonicStartMs: 1000 })).toThrow('invalid endMs');
      expect(() => validateSchedulingMeasurement({ ...makeValidMeasurement(), durationMs: -10 })).toThrow('invalid durationMs');
    });

    test('rejects malformed hostIoPressure or coordinatorCpu blocks', () => {
      expect(() => validateSchedulingMeasurement({ ...makeValidMeasurement(), hostIoPressure: null })).toThrow('invalid hostIoPressure');
      expect(() => validateSchedulingMeasurement({ ...makeValidMeasurement(), coordinatorCpu: { before: null, after: {} } })).toThrow('invalid coordinatorCpu');
    });
  });

  describe('executeNativeQualificationDiagnostic execution contract', () => {
    test('refuses execution if diagnostic report slot or measurement slot is occupied', async () => {
      const occupiedReport = path.join(root, '.local-ci-tmp/delivery-diagnostic-report.json');
      fs.mkdirSync(path.dirname(occupiedReport), { recursive: true, mode: 0o700 });
      fs.writeFileSync(occupiedReport, '{}');

      await expect(executeNativeQualificationDiagnostic({ cwd: root })).rejects.toThrow('NATIVE_DIAGNOSTIC_REPORT_SLOT_OCCUPIED');
      fs.rmSync(occupiedReport);

      const occupiedMeasurement = path.join(root, '.local-ci-tmp/native-scheduling-measurement.json');
      fs.writeFileSync(occupiedMeasurement, '{}');
      await expect(executeNativeQualificationDiagnostic({ cwd: root })).rejects.toThrow('NATIVE_SCHEDULING_MEASUREMENT_SLOT_OCCUPIED');
    });

    test('refuses execution on invalid mode or pre-cancellation', async () => {
      await expect(executeNativeQualificationDiagnostic({ cwd: root, mode: 'invalid-mode' })).rejects.toThrow('INVALID_DIAGNOSTIC_MODE');

      const controller = new AbortController();
      controller.abort();
      await expect(executeNativeQualificationDiagnostic({ cwd: root, signal: controller.signal })).rejects.toThrow('NATIVE_DIAGNOSTIC_CANCELLED');
    });

    test('writes measurement file even on command failure and rejects NATIVE_DIAGNOSTIC_COMMAND_FAILED', async () => {
      const failingRunner = jest.fn(async () => ({
        id: DEFAULT_DIAGNOSTIC_MODE,
        status: 'failed',
        exitCode: 1,
        signal: null,
        durationMs: 50
      }));

      await expect(executeNativeQualificationDiagnostic({
        cwd: root,
        runCommandImpl: failingRunner
      })).rejects.toThrow('NATIVE_DIAGNOSTIC_COMMAND_FAILED');

      const measurementFile = path.join(root, '.local-ci-tmp/native-scheduling-measurement.json');
      expect(fs.existsSync(measurementFile)).toBe(true);
      const measurement = JSON.parse(fs.readFileSync(measurementFile, 'utf8'));
      expect(measurement.status).toBe('failed');
      expect(measurement.exitCode).toBe(1);
      expect(validateSchedulingMeasurement(measurement)).toBe(true);
    });

    test('executes successfully across all modes writing 0600 measurement file and returning closed shape', async () => {
      for (const mode of DIAGNOSTIC_MODES) {
        // Clean measurement slot before each iteration
        const measurementFile = path.join(root, '.local-ci-tmp/native-scheduling-measurement.json');
        if (fs.existsSync(measurementFile)) fs.rmSync(measurementFile);

        const successfulRunner = jest.fn(async (cmd, opts) => {
          expect(cmd.id).toBe(mode);
          expect(opts.inherit).toBe(false);
          expect(typeof opts.out.write).toBe('function');
          expect(opts.env.TMPDIR).toContain(mode);
          return {
            id: cmd.id,
            status: 'pass',
            exitCode: 0,
            signal: null,
            durationMs: 240
          };
        });

        const res = await executeNativeQualificationDiagnostic({
          cwd: root,
          mode,
          runCommandImpl: successfulRunner
        });

        expect(res.commands).toEqual([...DIAGNOSTIC_COMMANDS[mode]]);
        expect(res.results).toEqual([{
          id: mode,
          status: 'pass',
          exitCode: 0,
          signal: null,
          durationMs: 240
        }]);
        expect(res.fullRun).toBe(false);
        expect(res.receiptPublished).toBe(false);
        expect(res.authority).toBe(false);
        expect(res.selectedCoverageOnly).toBe(true);

        expect(fs.existsSync(measurementFile)).toBe(true);
        const stat = fs.statSync(measurementFile);
        expect(stat.mode & 0o777).toBe(0o600);
        const m = JSON.parse(fs.readFileSync(measurementFile, 'utf8'));
        expect(m.mode).toBe(mode);
        expect(m.status).toBe('pass');
        expect(validateSchedulingMeasurement(m)).toBe(true);
      }
    });
  });

  describe('runSnapshotProcess and snapshot-runner mode gating across 3 diagnostic modes', () => {
    test('runSnapshotProcess rejects adminBinding parameters across all 3 diagnostic modes', () => {
      const dummyCandidate = {
        execution: { node: process.execPath, browserRoot: root },
        environment: { PATH: '/usr/bin:/bin' }
      };

      for (const mode of DIAGNOSTIC_MODES) {
        expect(() => runSnapshotProcess({
          cwd: root,
          origin: path.join(root, 'origin'),
          candidate: dummyCandidate,
          signal: new AbortController().signal,
          mode,
          adminBinding: {}
        })).toThrow('Administrative binding requires an explicit fixed mode.');

        expect(() => runSnapshotProcess({
          cwd: root,
          origin: path.join(root, 'origin'),
          candidate: dummyCandidate,
          signal: new AbortController().signal,
          mode,
          adminBindingPath: '/some/path'
        })).toThrow('Administrative binding requires an explicit fixed mode.');
      }
    });

    test('snapshot-runner executeWithMode rejects administrative binding env keys across all 3 diagnostic modes', async () => {
      const origAdmin = process.env.EX02_ADMIN_PROFILE_BINDING;
      const origProject = process.env.EX02_PROJECT_CLOSEOUT_V2_BINDING;
      const origPython = process.env.EX02_PYTHON_SNAPSHOT;

      const bindingPath = path.join(path.dirname(process.cwd()), 'python-source.json');
      const origReadFileSync = fs.readFileSync;
      const readFileSyncSpy = jest.spyOn(fs, 'readFileSync').mockImplementation((filePath, options) => {
        if (filePath === bindingPath) {
          return JSON.stringify({ version: 1, root: process.cwd() });
        }
        return origReadFileSync.call(fs, filePath, options);
      });

      try {
        process.env.EX02_PYTHON_SNAPSHOT = bindingPath;

        for (const mode of DIAGNOSTIC_MODES) {
          // 1. Defined non-empty admin profile binding
          process.env.EX02_ADMIN_PROFILE_BINDING = '/some/admin/binding.json';
          await expect(executeSnapshotRunner(mode)).rejects.toThrow('Administrative binding in diagnostic runner is forbidden.');

          // 2. Defined empty admin profile binding
          process.env.EX02_ADMIN_PROFILE_BINDING = '';
          await expect(executeSnapshotRunner(mode)).rejects.toThrow('Administrative binding in diagnostic runner is forbidden.');
          delete process.env.EX02_ADMIN_PROFILE_BINDING;

          // 3. Defined non-empty project closeout v2 binding
          process.env.EX02_PROJECT_CLOSEOUT_V2_BINDING = '/some/closeout/binding.json';
          await expect(executeSnapshotRunner(mode)).rejects.toThrow('Administrative binding in diagnostic runner is forbidden.');

          // 4. Defined empty project closeout v2 binding
          process.env.EX02_PROJECT_CLOSEOUT_V2_BINDING = '';
          await expect(executeSnapshotRunner(mode)).rejects.toThrow('Administrative binding in diagnostic runner is forbidden.');
          delete process.env.EX02_PROJECT_CLOSEOUT_V2_BINDING;
        }
      } finally {
        readFileSyncSpy.mockRestore();
        if (origAdmin !== undefined) process.env.EX02_ADMIN_PROFILE_BINDING = origAdmin;
        else delete process.env.EX02_ADMIN_PROFILE_BINDING;
        if (origProject !== undefined) process.env.EX02_PROJECT_CLOSEOUT_V2_BINDING = origProject;
        else delete process.env.EX02_PROJECT_CLOSEOUT_V2_BINDING;
        if (origPython !== undefined) process.env.EX02_PYTHON_SNAPSHOT = origPython;
        else delete process.env.EX02_PYTHON_SNAPSHOT;
      }
    });

    test('snapshot-runner executeWithMode rejects missing Python source binding across all 3 diagnostic modes', async () => {
      const origPython = process.env.EX02_PYTHON_SNAPSHOT;
      const bindingPath = path.join(path.dirname(process.cwd()), 'python-source.json');
      const origReadFileSync = fs.readFileSync;
      const readFileSyncSpy = jest.spyOn(fs, 'readFileSync').mockImplementation((filePath, options) => {
        if (filePath === bindingPath) {
          return JSON.stringify({ version: 1, root: process.cwd() });
        }
        return origReadFileSync.call(fs, filePath, options);
      });

      try {
        delete process.env.EX02_PYTHON_SNAPSHOT;
        for (const mode of DIAGNOSTIC_MODES) {
          await expect(executeSnapshotRunner(mode)).rejects.toThrow('Missing coordinator Python source binding.');
        }
      } finally {
        readFileSyncSpy.mockRestore();
        if (origPython !== undefined) process.env.EX02_PYTHON_SNAPSHOT = origPython;
        else delete process.env.EX02_PYTHON_SNAPSHOT;
      }
    });
  });
});
