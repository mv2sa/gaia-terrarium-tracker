'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');
const scratchEnv = require('../scripts/local-ci/scratch-env');

const FAKE_ROOT = '/fake/repo/root';

describe('local-ci scratch-env', () => {
  describe('path builders', () => {
    it('builds every scratch path under <root>/.local-ci-tmp', () => {
      const opts = { root: FAKE_ROOT };
      expect(scratchEnv.scratchRoot(opts)).toBe(path.join(FAKE_ROOT, '.local-ci-tmp'));
      expect(scratchEnv.sensorsScratchDir(opts)).toBe(path.join(FAKE_ROOT, '.local-ci-tmp', 'terrarium-sensors'));
      expect(scratchEnv.tmpScratchDir(opts)).toBe(path.join(FAKE_ROOT, '.local-ci-tmp', 'tmp'));
      expect(scratchEnv.lastRunPath(opts)).toBe(path.join(FAKE_ROOT, '.local-ci-tmp', 'last-run.json'));
      expect(scratchEnv.lastFailurePath(opts)).toBe(path.join(FAKE_ROOT, '.local-ci-tmp', 'last-failure.json'));
    });
  });

  describe('assertWithinScratchRoot', () => {
    it('accepts the scratch root itself and paths nested under it', () => {
      const opts = { root: FAKE_ROOT };
      expect(() => scratchEnv.assertWithinScratchRoot(scratchEnv.scratchRoot(opts), opts)).not.toThrow();
      expect(() => scratchEnv.assertWithinScratchRoot(scratchEnv.sensorsScratchDir(opts), opts)).not.toThrow();
    });

    it('refuses a path outside the scratch root', () => {
      const opts = { root: FAKE_ROOT };
      expect(() => scratchEnv.assertWithinScratchRoot('/etc/passwd', opts)).toThrow(/Refusing to clean path outside/);
    });

    it('refuses a sibling directory that merely shares the scratch root as a string prefix', () => {
      const opts = { root: FAKE_ROOT };
      // ".local-ci-tmp-evil" starts with the same characters as ".local-ci-tmp" but is not nested
      // under it — a naive startsWith(root) check (without the path.sep boundary) would wrongly
      // allow this.
      const sneaky = path.join(FAKE_ROOT, '.local-ci-tmp-evil');
      expect(() => scratchEnv.assertWithinScratchRoot(sneaky, opts)).toThrow(/Refusing to clean path outside/);
    });

    it('refuses a path that escapes via ../ traversal', () => {
      const opts = { root: FAKE_ROOT };
      const escaped = path.join(scratchEnv.scratchRoot(opts), '..', '..', 'etc');
      expect(() => scratchEnv.assertWithinScratchRoot(escaped, opts)).toThrow(/Refusing to clean path outside/);
    });
  });

  describe('assertScratchRootSafe', () => {
    const opts = { root: FAKE_ROOT };
    const root = scratchEnv.scratchRoot(opts);
    const target = scratchEnv.sensorsScratchDir(opts);
    const notASymlink = { isSymbolicLink: () => false };
    const isASymlink = { isSymbolicLink: () => true };

    it('rejects a symlinked scratch root before any removal, via injected lstatImpl', () => {
      const lstatImpl = jest.fn(() => isASymlink);
      const realpathImpl = jest.fn();
      expect(() => scratchEnv.assertScratchRootSafe(target, opts, { lstatImpl, realpathImpl })).toThrow(
        /local-CI scratch root is a symlink/
      );
      expect(lstatImpl).toHaveBeenCalledWith(root);
      // Rejected at the lstat layer — realpath resolution never even runs.
      expect(realpathImpl).not.toHaveBeenCalled();
    });

    it('rejects when realpath resolves the target outside the root even though the root itself is not a symlink', () => {
      const lstatImpl = () => notASymlink;
      const realpathImpl = jest.fn(input => (input === root ? root : '/somewhere/else/entirely'));
      expect(() => scratchEnv.assertScratchRootSafe(target, opts, { lstatImpl, realpathImpl })).toThrow(
        /resolved path escapes the local-CI scratch root/
      );
    });

    it('does not throw for a real (non-symlink) root whose target resolves within it', () => {
      const lstatImpl = () => notASymlink;
      const realpathImpl = input => input; // identity: nothing is a symlink anywhere in the chain.
      expect(() => scratchEnv.assertScratchRootSafe(target, opts, { lstatImpl, realpathImpl })).not.toThrow();
    });

    it('treats a missing scratch root (ENOENT on lstat) as safe — nothing exists yet to redirect', () => {
      const lstatImpl = () => {
        throw Object.assign(new Error('no such file or directory'), { code: 'ENOENT' });
      };
      const realpathImpl = jest.fn();
      expect(() => scratchEnv.assertScratchRootSafe(target, opts, { lstatImpl, realpathImpl })).not.toThrow();
      expect(realpathImpl).not.toHaveBeenCalled();
    });

    it('treats a missing target (ENOENT on realpath) as safe when the root itself is real', () => {
      const lstatImpl = () => notASymlink;
      const realpathImpl = input => {
        if (input === root) return root;
        throw Object.assign(new Error('no such file or directory'), { code: 'ENOENT' });
      };
      expect(() => scratchEnv.assertScratchRootSafe(target, opts, { lstatImpl, realpathImpl })).not.toThrow();
    });

    it('re-throws a non-ENOENT lstat/realpath error rather than silently treating it as safe', () => {
      const lstatImpl = () => {
        throw new Error('permission denied');
      };
      expect(() => scratchEnv.assertScratchRootSafe(target, opts, { lstatImpl, realpathImpl: () => root })).toThrow(
        /permission denied/
      );
    });
  });

  describe('cleanDir', () => {
    it('removes then recreates only the safe, resolved target path', () => {
      const rmImpl = jest.fn();
      const mkdirImpl = jest.fn();
      const opts = { root: FAKE_ROOT };
      const target = scratchEnv.sensorsScratchDir(opts);
      scratchEnv.cleanDir(target, { rmImpl, mkdirImpl, opts });
      expect(rmImpl).toHaveBeenCalledWith(target, scratchEnv.RM_RETRY_OPTIONS);
      expect(mkdirImpl).toHaveBeenCalledWith(target, { recursive: true, mode: 0o700 });
    });

    it('never calls rmImpl/mkdirImpl for an unsafe path', () => {
      const rmImpl = jest.fn();
      const mkdirImpl = jest.fn();
      expect(() => scratchEnv.cleanDir('/etc/passwd', { rmImpl, mkdirImpl, opts: { root: FAKE_ROOT } })).toThrow();
      expect(rmImpl).not.toHaveBeenCalled();
      expect(mkdirImpl).not.toHaveBeenCalled();
    });

    it('never calls rmImpl/mkdirImpl when the scratch root is a symlink, and proves it via injected lstat/realpath', () => {
      const rmImpl = jest.fn();
      const mkdirImpl = jest.fn();
      const opts = { root: FAKE_ROOT };
      const target = scratchEnv.sensorsScratchDir(opts);
      const lstatImpl = jest.fn(() => ({ isSymbolicLink: () => true }));
      const realpathImpl = jest.fn();
      expect(() => scratchEnv.cleanDir(target, { rmImpl, mkdirImpl, lstatImpl, realpathImpl, opts })).toThrow(
        /local-CI scratch root is a symlink/
      );
      expect(lstatImpl).toHaveBeenCalled();
      expect(rmImpl).not.toHaveBeenCalled();
      expect(mkdirImpl).not.toHaveBeenCalled();
    });

    it('never calls rmImpl/mkdirImpl when realpath reveals the target escapes the root via a deeper symlink', () => {
      const rmImpl = jest.fn();
      const mkdirImpl = jest.fn();
      const opts = { root: FAKE_ROOT };
      const target = scratchEnv.sensorsScratchDir(opts);
      const root = scratchEnv.scratchRoot(opts);
      const lstatImpl = () => ({ isSymbolicLink: () => false });
      const realpathImpl = jest.fn(input => (input === root ? root : '/etc'));
      expect(() => scratchEnv.cleanDir(target, { rmImpl, mkdirImpl, lstatImpl, realpathImpl, opts })).toThrow(
        /resolved path escapes the local-CI scratch root/
      );
      expect(rmImpl).not.toHaveBeenCalled();
      expect(mkdirImpl).not.toHaveBeenCalled();
    });

    it('still removes/recreates normally when lstat/realpath report a real, contained path (no false positive)', () => {
      const rmImpl = jest.fn();
      const mkdirImpl = jest.fn();
      const opts = { root: FAKE_ROOT };
      const target = scratchEnv.sensorsScratchDir(opts);
      const lstatImpl = () => ({ isSymbolicLink: () => false });
      const realpathImpl = input => input;
      scratchEnv.cleanDir(target, { rmImpl, mkdirImpl, lstatImpl, realpathImpl, opts });
      expect(rmImpl).toHaveBeenCalledWith(target, scratchEnv.RM_RETRY_OPTIONS);
      expect(mkdirImpl).toHaveBeenCalledWith(target, { recursive: true, mode: 0o700 });
    });
  });

  describe('prepareScratch', () => {
    it('creates private scratch ancestry even when the caller uses a group-writable umask', () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-private-scratch-'));
      fs.chmodSync(root, 0o700);
      try {
        const script = `process.umask(0o002);require(${JSON.stringify(require.resolve('../scripts/local-ci/scratch-env'))}).prepareScratch({opts:{root:process.argv[1]}})`;
        execFileSync(process.execPath, ['-e', script, root]);
        for (const name of ['.local-ci-tmp', '.local-ci-tmp/tmp', '.local-ci-tmp/terrarium-sensors']) {
          expect(fs.statSync(path.join(root, name)).mode & 0o777).toBe(0o700);
        }
      } finally { fs.rmSync(root, { recursive: true, force: true }); }
    });

    it('cleans both the sensors and tmp scratch dirs, and nothing else', () => {
      const rmImpl = jest.fn();
      const mkdirImpl = jest.fn();
      const opts = { root: FAKE_ROOT };
      scratchEnv.prepareScratch({ rmImpl, mkdirImpl, opts });
      expect(rmImpl).toHaveBeenCalledTimes(2);
      expect(rmImpl).toHaveBeenCalledWith(scratchEnv.sensorsScratchDir(opts), expect.anything());
      expect(rmImpl).toHaveBeenCalledWith(scratchEnv.tmpScratchDir(opts), expect.anything());
      expect(mkdirImpl).toHaveBeenCalledWith(scratchEnv.sensorsScratchDir(opts), { recursive: true, mode: 0o700 });
      expect(mkdirImpl).toHaveBeenCalledWith(scratchEnv.tmpScratchDir(opts), { recursive: true, mode: 0o700 });
      // last-run.json must never be touched by prepareScratch (resume disclosure reads it first).
      expect(rmImpl).not.toHaveBeenCalledWith(scratchEnv.lastRunPath(opts), expect.anything());
    });
  });

  it('rejects a dangling symlink target before realpath can treat ENOENT as safe', () => {
    const opts = { root: FAKE_ROOT };
    const target = scratchEnv.lastRunPath(opts);
    const lstatImpl = input => ({
      isSymbolicLink: () => input === target
    });
    const realpathImpl = input => {
      if (input === target) {
        const error = new Error('missing target');
        error.code = 'ENOENT';
        throw error;
      }
      return input;
    };

    expect(() => scratchEnv.assertScratchRootSafe(target, opts, {
      lstatImpl,
      realpathImpl
    })).toThrow(/scratch target is a symlink/);
  });

  describe('cleanVisionBasetemp', () => {
    it('removes .local-ci-tmp/vision-pytest under the given root, mirroring test:vision', () => {
      const rmImpl = jest.fn();
      scratchEnv.cleanVisionBasetemp({ rmImpl, root: FAKE_ROOT });
      expect(rmImpl).toHaveBeenCalledWith(
        path.join(FAKE_ROOT, '.local-ci-tmp', 'vision-pytest'),
        scratchEnv.RM_RETRY_OPTIONS
      );
    });
  });

  describe('buildCommandEnv', () => {
    const opts = { root: FAKE_ROOT };

    it('keeps the two stock Python coverage data files distinct in prepared scratch', () => {
      const { ALL_STAGE_COMMANDS } = require('../scripts/local-ci/command-manifest');
      const baseEnv = { COVERAGE_FILE: '/untrusted/inherited', PATH: '/usr/bin' };
      const inherited = process.env.COVERAGE_FILE;
      const contexts = [
        ['test-coverage-python', '.coverage.sensors'],
        ['test-vision-pytest', '.coverage.vision']
      ];
      for (const [id, name] of contexts) {
        const command = ALL_STAGE_COMMANDS.find(item => item.id === id);
        expect(command).toBeDefined();
        const env = scratchEnv.buildCommandEnv(command, { baseEnv, opts });
        expect(env.COVERAGE_FILE).toBe(path.join(env.TMPDIR, name));
        expect(path.isAbsolute(env.COVERAGE_FILE)).toBe(true);
        expect(env.PATH).toBe('/usr/bin');
      }
      for (const id of ['plain', 'test-coverage-python-extra', '../test-vision-pytest']) {
        expect(scratchEnv.buildCommandEnv({ id }, { baseEnv, opts }).COVERAGE_FILE).toBe('/untrusted/inherited');
      }
      expect(baseEnv.COVERAGE_FILE).toBe('/untrusted/inherited');
      expect(process.env.COVERAGE_FILE).toBe(inherited);
    });

    it('always injects a repo-local TMPDIR, never a shared /tmp', () => {
      const env = scratchEnv.buildCommandEnv({ id: 'plain' }, { baseEnv: {}, opts });
      expect(env.TMPDIR).toBe(scratchEnv.tmpScratchDir(opts));
      expect(env.TERRARIUM_SENSORS_DIR).toBeUndefined();
      expect(env.PYTHONPATH).toBeUndefined();
    });

    it('injects TERRARIUM_SENSORS_DIR and PYTHONPATH for needsSensorsEnv commands', () => {
      const env = scratchEnv.buildCommandEnv({ id: 'sensors', needsSensorsEnv: true }, { baseEnv: {}, opts });
      expect(env.TERRARIUM_SENSORS_DIR).toBe(scratchEnv.sensorsScratchDir(opts));
      expect(env.PYTHONPATH).toBe('.');
      expect(env.TMPDIR).toBe(scratchEnv.tmpScratchDir(opts));
    });

    it('injects only PYTHONPATH (not TERRARIUM_SENSORS_DIR) for needsPythonPath-only commands', () => {
      const env = scratchEnv.buildCommandEnv({ id: 'vision', needsPythonPath: true }, { baseEnv: {}, opts });
      expect(env.PYTHONPATH).toBe('.');
      expect(env.TERRARIUM_SENSORS_DIR).toBeUndefined();
    });

    it('preserves unrelated variables from baseEnv', () => {
      const env = scratchEnv.buildCommandEnv({ id: 'plain' }, { baseEnv: { PATH: '/usr/bin', HOME: '/home/keeper' }, opts });
      expect(env.PATH).toBe('/usr/bin');
      expect(env.HOME).toBe('/home/keeper');
    });
  });
});
