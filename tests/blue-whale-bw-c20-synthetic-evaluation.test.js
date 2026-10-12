'use strict';

const fs = require('fs');
const path = require('path');
const {
  assertFreshScratchRoot,
  assertSafeContainedPath,
  sanitizeEnv,
  runBoundedCommand,
  parseCliArgs,
  redactSecrets,
  sanitizeReportForPublic,
  ALLOWED_ENGINES,
  MAX_SCALE_EVENTS
} = require('../tools/blue-whale/bw-c20-synthetic-evaluation/safety');

describe('BW-C20 Synthetic Evaluation - Safety Module & CLI Guards', () => {
  let testTmpDir;
  // The real CLI admits root-owned sticky /tmp, not inherited TMPDIR (full gates set it in-repo).
  const baseTmp = '/tmp';

  beforeEach(() => {
    testTmpDir = fs.mkdtempSync(path.join(baseTmp, 'bw-c20-safety-'));
  });

  afterEach(() => {
    if (testTmpDir && fs.existsSync(testTmpDir)) {
      fs.rmSync(testTmpDir, { recursive: true, force: true });
    }
  });

  describe('assertFreshScratchRoot', () => {
    test('allocates fresh directory with mode 0700 under approved prefix', () => {
      const target = path.join(testTmpDir, 'bw-c20-fresh-scratch');
      expect(fs.existsSync(target)).toBe(false);

      const allocated = assertFreshScratchRoot(target);
      expect(allocated).toBe(path.resolve(target));
      expect(fs.existsSync(allocated)).toBe(true);

      const stat = fs.statSync(allocated);
      expect(stat.isDirectory()).toBe(true);
      expect(stat.mode & 0o777).toBe(0o700);
    });

    test('rejects non-string or empty scratch path', () => {
      expect(() => assertFreshScratchRoot(null)).toThrow(/SAFETY_SCRATCH_INVALID/);
      expect(() => assertFreshScratchRoot('')).toThrow(/SAFETY_SCRATCH_INVALID/);
    });

    test('rejects scratch path name not starting with bw-c20-', () => {
      const target = path.join(testTmpDir, 'invalid-prefix-dir');
      expect(() => assertFreshScratchRoot(target)).toThrow(/SAFETY_SCRATCH_NAME_INVALID/);
    });

    test('rejects relative scratch path', () => {
      expect(() => assertFreshScratchRoot('relative/path/scratch')).toThrow(/SAFETY_SCRATCH_RELATIVE/);
    });

    test('rejects already existing scratch directory before any writes', () => {
      const existing = path.join(testTmpDir, 'bw-c20-already-exists');
      fs.mkdirSync(existing, { mode: 0o700 });
      expect(() => assertFreshScratchRoot(existing)).toThrow(/SAFETY_SCRATCH_EXISTS/);
    });

    test('rejects scratch path inside current repository root', () => {
      const repoRoot = path.resolve(__dirname, '..');
      const insideRepo = path.join(repoRoot, 'bw-c20-forbidden');
      expect(() => assertFreshScratchRoot(insideRepo, { repoRoot })).toThrow(/SAFETY_SCRATCH_IN_REPO/);
    });

    test('rejects scratch path with symlink in ancestry', () => {
      const realDir = path.join(testTmpDir, 'real-parent');
      fs.mkdirSync(realDir, { mode: 0o700 });
      const symlinkParent = path.join(testTmpDir, 'symlink-parent');
      fs.symlinkSync(realDir, symlinkParent, 'dir');

      const target = path.join(symlinkParent, 'bw-c20-under-symlink');
      expect(() => assertFreshScratchRoot(target)).toThrow(/SAFETY_ANCESTRY_SYMLINK/);
    });

    test('rejects scratch path outside approved prefixes', () => {
      const unapproved = '/var/tmp/bw-c20-unapproved-scratch';
      expect(() => assertFreshScratchRoot(unapproved)).toThrow(/SAFETY_SCRATCH_PREFIX_DISALLOWED/);
    });
  });

  describe('assertSafeContainedPath', () => {
    test('resolves safe relative path within base directory', () => {
      const resolved = assertSafeContainedPath(testTmpDir, 'sub/dir/file.txt');
      expect(resolved).toBe(path.join(testTmpDir, 'sub', 'dir', 'file.txt'));
    });

    test('rejects path traversal attempting to escape base directory', () => {
      expect(() => assertSafeContainedPath(testTmpDir, '../escaped.txt')).toThrow(/SAFETY_PATH_TRAVERSAL/);
      expect(() => assertSafeContainedPath(testTmpDir, 'sub/../../escaped.txt')).toThrow(/SAFETY_PATH_TRAVERSAL/);
    });

    test('rejects absolute paths', () => {
      expect(() => assertSafeContainedPath(testTmpDir, '/etc/passwd')).toThrow(/SAFETY_PATH_ABSOLUTE/);
    });

    test('rejects null bytes', () => {
      expect(() => assertSafeContainedPath(testTmpDir, 'file\0.txt')).toThrow(/SAFETY_PATH_NULL_BYTE/);
    });

    test('rejects symlink path components', () => {
      const realTarget = path.join(testTmpDir, 'real-folder');
      fs.mkdirSync(realTarget, { mode: 0o700 });
      const symlinkFolder = path.join(testTmpDir, 'symlink-folder');
      fs.symlinkSync(realTarget, symlinkFolder, 'dir');

      expect(() => assertSafeContainedPath(testTmpDir, 'symlink-folder/file.txt')).toThrow(/SAFETY_PATH_SYMLINK/);
    });
  });

  describe('sanitizeEnv', () => {
    test('strips unallowed environment variables and retains allowlisted ones', () => {
      const dirty = {
        PATH: '/usr/bin:/bin',
        HOME: '/tmp/test-home',
        FORBIDDEN_AWS_SECRET: 'super-secret',
        GITHUB_TOKEN: 'ghp_secret',
        RESTIC_PASSWORD_FILE: '/tmp/keys/pw.txt',
        BORG_PASSPHRASE: 'borgpass',
        BORG_RELOCATED_REPO_ACCESS_IS_OK: 'yes'
      };

      const clean = sanitizeEnv(dirty);
      expect(clean.PATH).toBe('/usr/bin:/bin');
      expect(clean.HOME).toBe('/tmp/test-home');
      expect(clean.RESTIC_PASSWORD_FILE).toBe('/tmp/keys/pw.txt');
      expect(clean.BORG_PASSPHRASE).toBe('borgpass');
      expect(clean.BORG_RELOCATED_REPO_ACCESS_IS_OK).toBe('yes');
      expect(clean.FORBIDDEN_AWS_SECRET).toBeUndefined();
      expect(clean.GITHUB_TOKEN).toBeUndefined();
      expect(clean.LANG).toBe('C.UTF-8');
      expect(clean.TZ).toBe('UTC');
    });
  });

  describe('redactSecrets & sanitizeReportForPublic', () => {
    test('redacts known secret tokens from text', () => {
      const secret = 'super-secret-token-1234';
      const text = `Error connecting with secret: ${secret} at line 42`;
      const redacted = redactSecrets(text, [secret]);
      expect(redacted).not.toContain(secret);
      expect(redacted).toContain('[REDACTED_SECRET]');
    });

    test('sanitizes private host paths in public report', () => {
      const report = {
        host_info: { scratch: '/home/private/user/scratch', tools: '/home/private/user/tools' },
        metric: 42
      };
      const sanitized = sanitizeReportForPublic(report, {
        privateRoots: ['/home/private/user/scratch', '/home/private/user/tools']
      });
      expect(sanitized.host_info.scratch).toBe('[REDACTED_PATH]');
      expect(sanitized.host_info.tools).toBe('[REDACTED_PATH]');
      expect(sanitized.metric).toBe(42);
    });
  });

  describe('runBoundedCommand', () => {
    test('executes successful command and returns stdout', async () => {
      const res = await runBoundedCommand({
        command: process.execPath,
        args: ['-e', 'console.log("hello-from-bounded-command")'],
        timeoutMs: 5000
      });
      expect(res.code).toBe(0);
      expect(res.stdout).toContain('hello-from-bounded-command');
    });

    test('kills process group on timeout', async () => {
      await expect(
        runBoundedCommand({
          command: process.execPath,
          args: ['-e', 'setTimeout(() => {}, 60000)'],
          timeoutMs: 1000
        })
      ).rejects.toThrow(/SAFETY_TIMEOUT/);
    }, 10000);
  });

  describe('parseCliArgs', () => {
    test('parses valid execution arguments', () => {
      const argv = [
        '--tools-dir', '/tmp/bw-c20-tools-fixture',
        '--scratch-root', '/tmp/bw-c20-eval-test',
        '--engines', 'restic,borg',
        '--scales', '128,512',
        '--execute'
      ];
      const opts = parseCliArgs(argv);
      expect(opts.toolsDir).toBe(path.resolve('/tmp/bw-c20-tools-fixture'));
      expect(opts.scratchRoot).toBe(path.resolve('/tmp/bw-c20-eval-test'));
      expect(opts.engines).toEqual(['restic', 'borg']);
      expect(opts.scales).toEqual([128, 512]);
      expect(opts.execute).toBe(true);
      expect(opts.help).toBe(false);
    });

    test('defaults to dry-run when --execute is omitted', () => {
      const argv = ['--tools-dir', '/tmp/tools', '--scratch-root', '/tmp/scratch'];
      const opts = parseCliArgs(argv);
      expect(opts.execute).toBe(false);
    });

    test('fails closed on unknown argument', () => {
      const argv = ['--unknown-flag', 'value'];
      expect(() => parseCliArgs(argv)).toThrow(/SAFETY_UNKNOWN_ARG/);
    });

    test('fails closed on invalid engine choice', () => {
      const argv = ['--engines', 'restic,invalid-engine'];
      expect(() => parseCliArgs(argv)).toThrow(/SAFETY_ARG_INVALID/);
    });

    test('fails closed on duplicate engine choice', () => {
      const argv = ['--engines', 'restic,restic'];
      expect(() => parseCliArgs(argv)).toThrow(/SAFETY_ARG_INVALID/);
    });

    test('fails closed on non-decimal scale input (e.g. 128junk)', () => {
      expect(() => parseCliArgs(['--scales', '128junk'])).toThrow(/SAFETY_ARG_INVALID/);
      expect(() => parseCliArgs(['--scales', '128,'])).toThrow(/SAFETY_ARG_INVALID/);
      expect(() => parseCliArgs(['--scales', '-128'])).toThrow(/SAFETY_ARG_INVALID/);
    });

    test('fails closed on duplicate scale', () => {
      expect(() => parseCliArgs(['--scales', '128,128'])).toThrow(/SAFETY_ARG_INVALID/);
    });

    test('fails closed on scale exceeding max bound', () => {
      const argv = ['--scales', String(MAX_SCALE_EVENTS + 100)];
      expect(() => parseCliArgs(argv)).toThrow(/SAFETY_ARG_INVALID/);
    });

    test('fails closed on non-decimal timeout input', () => {
      expect(() => parseCliArgs(['--timeout-ms', '60000ms'])).toThrow(/SAFETY_ARG_INVALID/);
    });
  });
});
