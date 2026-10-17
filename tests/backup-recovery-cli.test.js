'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const {
  parseArgs,
  main,
  printUsage
} = require('../scripts/blue-whale-backup');

describe('Backup Recovery CLI Suite', () => {
  let tempDirs = [];

  function makeTempDir(prefix = 'cli-test-') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    fs.chmodSync(dir, 0o700);
    tempDirs.push(dir);
    return fs.realpathSync(dir);
  }

  function createValidPoint(overrides = {}) {
    return {
      pointId: '11111111-1111-4111-8111-111111111111',
      sourceCutoff: '2026-10-16T12:00:00.000Z',
      nativeIds: {
        app: 'a'.repeat(64),
        media: 'b'.repeat(64)
      },
      manifestSha256: 'c'.repeat(64),
      compatibility: {
        strategy: 'B',
        appDataFormatVersion: 2
      },
      ...overrides
    };
  }

  function setupValidRepoFiles(baseDir) {
    const bin = path.join(baseDir, 'restic-bin');
    fs.writeFileSync(bin, 'bin-content');
    fs.chmodSync(bin, 0o755);

    const key = path.join(baseDir, 'pass.txt');
    fs.writeFileSync(key, 'secret-password');

    const scratch = path.join(baseDir, 'scratch');
    fs.mkdirSync(scratch, { mode: 0o700 });

    const appRepo = path.join(baseDir, 'app-repo');
    fs.mkdirSync(appRepo, { mode: 0o700 });

    const mediaRepo = path.join(baseDir, 'media-repo');
    fs.mkdirSync(mediaRepo, { mode: 0o700 });

    return { bin, key, scratch, appRepo, mediaRepo };
  }

  afterEach(() => {
    for (const dir of tempDirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (_) {}
    }
    tempDirs = [];
  });

  describe('parseArgs and flag validation', () => {
    test('handles --help and -h', () => {
      expect(parseArgs(['node', 'script', '--help'])).toEqual({
        command: null,
        flags: { help: true },
        positionals: []
      });
      expect(parseArgs(['node', 'script', '-h'])).toEqual({
        command: null,
        flags: { help: true },
        positionals: []
      });
    });

    test('printUsage prints usage instructions', () => {
      const logs = [];
      const origLog = console.log;
      try {
        console.log = (msg) => logs.push(msg);
        printUsage();
        expect(logs.join('\n')).toContain('Usage: node scripts/blue-whale-backup.js');
      } finally {
        console.log = origLog;
      }
    });

    test('rejects unknown commands', () => {
      expect(() => parseArgs(['node', 'script', 'unknown-cmd'])).toThrow('Unknown command: unknown-cmd');
    });

    test('rejects unknown flags for allowed command', () => {
      expect(() => parseArgs(['node', 'script', 'preview', '--invalid-flag', 'val']))
        .toThrow("Unknown flag for command 'preview': --invalid-flag");
    });

    test('rejects duplicate flags', () => {
      expect(() => parseArgs(['node', 'script', 'preview', '--destination', '/a', '--destination', '/b']))
        .toThrow('Duplicate flag: --destination');
    });

    test('rejects --apply with value (bare only)', () => {
      expect(() => parseArgs(['node', 'script', 'apply', '--apply=false']))
        .toThrow('--apply must be a bare flag without a value');
      expect(() => parseArgs(['node', 'script', 'apply', '--apply', 'false']))
        .toThrow('--apply must be a bare flag without a value');
    });

    test('accepts key=value flag format', () => {
      const parsed = parseArgs(['node', 'script', 'preview', '--destination=/tmp/dest']);
      expect(parsed.flags.destination).toBe('/tmp/dest');
    });
  });

  describe('CLI command execution with mocked service', () => {
    test('main returns 0 on --help', async () => {
      const code = await main(['node', 'script', '--help']);
      expect(code).toBe(0);
    });

    test('main reports parse error on unknown command', async () => {
      const errLogs = [];
      const origErr = console.error;
      try {
        console.error = (msg) => errLogs.push(msg);
        const code = await main(['node', 'script', 'invalid-cmd']);
        expect(code).toBe(1);
        const parsed = JSON.parse(errLogs[0]);
        expect(parsed.ok).toBe(false);
        expect(parsed.code).toBe('CLI_UNKNOWN_COMMAND');
      } finally {
        console.error = origErr;
      }
    });

    test('rejects decommissioned commands initialize-source and serve-restored', async () => {
      let code = await main(['node', 'script', 'initialize-source']);
      expect(code).toBe(1);

      code = await main(['node', 'script', 'serve-restored']);
      expect(code).toBe(1);
    });

    test('capture command validates prerequisites and writes output point file with wx 0600', async () => {
      const base = makeTempDir('capture-cli-');
      const files = setupValidRepoFiles(base);
      const n = makeTempDir('N-');
      const r = makeTempDir('R-');
      const t = makeTempDir('T-');
      const a = makeTempDir('A-');

      const outPoint = path.join(base, 'point-out.json');

      const expectedPoint = createValidPoint();
      const service = {
        capture: jest.fn().mockResolvedValue(expectedPoint)
      };

      const code = await main([
        'node', 'script', 'capture',
        '--root-n', n, '--root-r', r, '--root-t', t, '--root-a', a,
        '--binary-path', files.bin,
        '--scratch-dir', files.scratch,
        '--app-repo', files.appRepo,
        '--media-repo', files.mediaRepo,
        '--password-file', files.key,
        '--out-point', outPoint
      ], service, { session: { unitFake: true } });

      expect(code).toBe(0);
      expect(service.capture).toHaveBeenCalledTimes(1);
      expect(service.capture.mock.calls[0][0].session).toEqual({ unitFake: true });

      // Verify out-point file written with 0600 mode and valid content
      expect(fs.existsSync(outPoint)).toBe(true);
      expect((fs.statSync(outPoint).mode & 0o777)).toBe(0o600);
      const parsedOut = JSON.parse(fs.readFileSync(outPoint, 'utf8'));
      expect(parsedOut.pointId).toBe(expectedPoint.pointId);

      // Writing again to same path must fail (wx flag / no overwrite)
      const codeOverwrite = await main([
        'node', 'script', 'capture',
        '--root-n', n, '--root-r', r, '--root-t', t, '--root-a', a,
        '--binary-path', files.bin,
        '--scratch-dir', files.scratch,
        '--app-repo', files.appRepo,
        '--media-repo', files.mediaRepo,
        '--password-file', files.key,
        '--out-point', outPoint
      ], service, { session: { unitFake: true } });
      expect(codeOverwrite).toBe(1);
    });

    test('capture cannot attach through a serialized session token or missing live context', async () => {
      const service = { capture: jest.fn() };
      const logs = jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        expect(() => parseArgs(['node', 'script', 'capture', '--session', 'fake-token']))
          .toThrow(expect.objectContaining({ code: 'CLI_UNKNOWN_FLAG' }));
        expect(await main(['node', 'script', 'capture'], service)).toBe(1);
        expect(JSON.parse(logs.mock.calls.at(-1)[0]).code).toBe('CLI_CAPTURE_SESSION_REQUIRED');
        expect(service.capture).not.toHaveBeenCalled();
      } finally { logs.mockRestore(); }
    });

    test('preview command validates point file and destination', async () => {
      const base = makeTempDir('preview-cli-');
      const files = setupValidRepoFiles(base);
      const dest = makeTempDir('dest-');

      const pointFile = path.join(base, 'point.json');
      const validPoint = createValidPoint();
      fs.writeFileSync(pointFile, JSON.stringify(validPoint), { mode: 0o600 });

      const service = {
        previewRestore: jest.fn().mockResolvedValue({ status: 'preview_ready', confirmationHash: 'conf-123' })
      };

      // Inline JSON rejected
      let code = await main([
        'node', 'script', 'preview',
        '--point', JSON.stringify(validPoint),
        '--destination', dest,
        '--binary-path', files.bin,
        '--scratch-dir', files.scratch,
        '--app-repo', files.appRepo,
        '--media-repo', files.mediaRepo,
        '--password-file', files.key
      ], service);
      expect(code).toBe(1);

      // Missing point file
      code = await main([
        'node', 'script', 'preview',
        '--point', path.join(base, 'nonexistent.json'),
        '--destination', dest,
        '--binary-path', files.bin,
        '--scratch-dir', files.scratch,
        '--app-repo', files.appRepo,
        '--media-repo', files.mediaRepo,
        '--password-file', files.key
      ], service);
      expect(code).toBe(1);

      // Insecure permissions on point file (not 0600)
      fs.chmodSync(pointFile, 0o644);
      code = await main([
        'node', 'script', 'preview',
        '--point', pointFile,
        '--destination', dest,
        '--binary-path', files.bin,
        '--scratch-dir', files.scratch,
        '--app-repo', files.appRepo,
        '--media-repo', files.mediaRepo,
        '--password-file', files.key
      ], service);
      expect(code).toBe(1);

      // Valid preview
      fs.chmodSync(pointFile, 0o600);
      code = await main([
        'node', 'script', 'preview',
        '--point', pointFile,
        '--destination', dest,
        '--binary-path', files.bin,
        '--scratch-dir', files.scratch,
        '--app-repo', files.appRepo,
        '--media-repo', files.mediaRepo,
        '--password-file', files.key
      ], service);
      expect(code).toBe(0);
      expect(service.previewRestore).toHaveBeenCalledTimes(1);
    });

    test('apply requires bare --apply and confirmation hash, and writes the returned job', async () => {
      const base = makeTempDir('apply-cli-');
      const files = setupValidRepoFiles(base);
      const dest = makeTempDir('dest-');

      const pointFile = path.join(base, 'point.json');
      const validPoint = createValidPoint();
      fs.writeFileSync(pointFile, JSON.stringify(validPoint), { mode: 0o600 });
      const outJob = path.join(base, 'job-out.json');

      const paths = {
          notesDir: path.join(dest, 'notes'), profileDir: path.join(dest, 'profile'), timelapseDir: path.join(dest, 'timelapse'),
          authorityDir: path.join(dest, 'auth'), installationStateDir: path.join(dest, 'state'), historyDbPath: path.join(dest, 'db.db')
      };
      const fakeJob = { id: validPoint.pointId, status: 'applied', manualRecovery: { point: validPoint, paths } };

      const service = {
        applyRestore: jest.fn().mockResolvedValue({ job: fakeJob, jobPath: path.join(base, 'restore-job.json'), paths })
      };

      // Missing --apply flag
      let code = await main([
        'node', 'script', 'apply',
        '--point', pointFile,
        '--destination', dest,
        '--confirmation-hash', 'valid-hash',
        '--binary-path', files.bin,
        '--scratch-dir', files.scratch,
        '--app-repo', files.appRepo,
        '--media-repo', files.mediaRepo,
        '--password-file', files.key
      ], service);
      expect(code).toBe(1);

      // Missing confirmation hash
      code = await main([
        'node', 'script', 'apply',
        '--apply',
        '--point', pointFile,
        '--destination', dest,
        '--binary-path', files.bin,
        '--scratch-dir', files.scratch,
        '--app-repo', files.appRepo,
        '--media-repo', files.mediaRepo,
        '--password-file', files.key
      ], service);
      expect(code).toBe(1);

      // Unit-only service response; the parent native test supplies real jobs.
      code = await main([
        'node', 'script', 'apply',
        '--apply',
        '--point', pointFile,
        '--destination', dest,
        '--confirmation-hash', 'valid-hash',
        '--binary-path', files.bin,
        '--scratch-dir', files.scratch,
        '--app-repo', files.appRepo,
        '--media-repo', files.mediaRepo,
        '--password-file', files.key,
        '--out-job', outJob,
        '--job-id', validPoint.pointId
      ], service);

      expect(code).toBe(0);
      expect(service.applyRestore).toHaveBeenCalledTimes(1);
      expect(service.applyRestore.mock.calls[0][0].jobId).toBe(validPoint.pointId);
      expect(JSON.parse(fs.readFileSync(outJob, 'utf8'))).toEqual(fakeJob);
      expect((fs.statSync(outJob).mode & 0o777)).toBe(0o600);
    });
  });

  describe('Explicit native tests when BW_C20_TEST_ENGINE_DIR is set', () => {
    const engineDir = process.env.BW_C20_TEST_ENGINE_DIR;
    const isNativeEnabled = !!engineDir;

    (isNativeEnabled ? test : test.skip)('native-configured CLI help starts (not workflow acceptance)', () => {
      const realBinary = path.join(engineDir, 'restic');
      if (!fs.existsSync(realBinary)) {
        throw new Error(`Configured BW_C20_TEST_ENGINE_DIR restic binary missing: ${realBinary}`);
      }

      const scriptPath = path.resolve('scripts/blue-whale-backup.js');

      // 1. Verify --help
      const help = spawnSync(process.execPath, [scriptPath, '--help'], { encoding: 'utf8' });
      expect(help.status).toBe(0);
      expect(help.stdout).toContain('Usage: node scripts/blue-whale-backup.js');
    });
  });
});
