'use strict';

const {
  OLD_IMAGE_REPOSITORY,
  GAIA_IMAGE_REPOSITORY
} = require('../lib/image-repository-policy');
const {
  parseArgs,
  main,
  IMAGE_REPOSITORY,
  DEFAULT_IMAGE_REPOSITORY_SELECTOR
} = require('../scripts/release-ci/reserve-release-id');

const HEAD_SHA = 'a'.repeat(40);

describe('reserve-release-id CLI', () => {
  describe('parseArgs', () => {
    it('parses all flags with explicit gaia repository', () => {
      const result = parseArgs([
        '--version', '2.1.0',
        '--revision', HEAD_SHA,
        '--reserved-by', 'operator',
        '--ledger', '/custom/path.jsonl',
        '--repository', 'gaia',
        '--apply'
      ]);
      expect(result).toEqual({
        version: '2.1.0',
        revision: HEAD_SHA,
        reservedBy: 'operator',
        ledgerPath: '/custom/path.jsonl',
        repository: 'gaia',
        imageRepository: GAIA_IMAGE_REPOSITORY,
        apply: true
      });
    });

    it('parses all flags with explicit old repository', () => {
      const result = parseArgs([
        '--version', '2.1.0',
        '--revision', HEAD_SHA,
        '--reserved-by', 'operator',
        '--ledger', '/custom/path.jsonl',
        '--repository', 'old',
        '--apply'
      ]);
      expect(result).toEqual({
        version: '2.1.0',
        revision: HEAD_SHA,
        reservedBy: 'operator',
        ledgerPath: '/custom/path.jsonl',
        repository: 'old',
        imageRepository: OLD_IMAGE_REPOSITORY,
        apply: true
      });
    });

    it('defaults repository to old and apply to false when omitted', () => {
      const result = parseArgs([
        '--version', '2.1.0',
        '--revision', HEAD_SHA,
        '--reserved-by', 'operator'
      ]);
      expect(result).toEqual({
        version: '2.1.0',
        revision: HEAD_SHA,
        reservedBy: 'operator',
        repository: DEFAULT_IMAGE_REPOSITORY_SELECTOR,
        imageRepository: OLD_IMAGE_REPOSITORY,
        apply: false
      });
    });

    it('returns default repository and apply for empty argv', () => {
      expect(parseArgs([])).toEqual({
        apply: false,
        repository: 'old',
        imageRepository: OLD_IMAGE_REPOSITORY
      });
    });

    it.each([
      ['--version'],
      ['--revision'],
      ['--reserved-by'],
      ['--ledger'],
      ['--repository'],
      ['--version', '--apply'],
      ['--repository', '--version', '1.0.0']
    ])('throws when flag is missing value: %p', (...argv) => {
      expect(() => parseArgs(argv)).toThrow(/requires a value/);
    });

    it.each([
      [['--version', '1.0.0', '--version', '2.0.0'], '--version'],
      [['--revision', HEAD_SHA, '--revision', HEAD_SHA], '--revision'],
      [['--reserved-by', 'op1', '--reserved-by', 'op2'], '--reserved-by'],
      [['--ledger', 'p1', '--ledger', 'p2'], '--ledger'],
      [['--repository', 'old', '--repository', 'gaia'], '--repository'],
      [['--apply', '--apply'], '--apply']
    ])('throws on duplicate flag %s', (argv, flag) => {
      expect(() => parseArgs(argv)).toThrow(`Duplicate flag: "${flag}".`);
    });

    it.each([
      [['--foo', 'bar'], '--foo'],
      [['--repo', 'old'], '--repo'],
      [['--unknown'], '--unknown']
    ])('throws on unknown flag %s', (argv, flag) => {
      expect(() => parseArgs(argv)).toThrow(`Unknown flag: "${flag}".`);
    });

    it('throws on unexpected positional argument', () => {
      expect(() => parseArgs(['extra-arg'])).toThrow(/Unexpected positional argument/);
    });

    it.each([
      ' OLD', 'old ', ' gaia ', 'OLD', 'Gaia', 'GAIA',
      'custom', '', 'docker.io/custom/repo', OLD_IMAGE_REPOSITORY, GAIA_IMAGE_REPOSITORY
    ])('throws on non-exact/invalid repository selector %p', selector => {
      expect(() => parseArgs(['--repository', selector])).toThrow(/Invalid image repository selector/);
    });
  });

  describe('main', () => {
    function makeLogger() {
      return { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    }

    function fakeFsContent(content = '') {
      return {
        readFileSync() { return content; },
        openSync() { return 10; },
        writeSync(_fd, payload) { return typeof payload === 'string' ? Buffer.byteLength(payload) : payload.length; },
        fsyncSync() {},
        closeSync() {},
        renameSync() {}
      };
    }

    function fakeExec(responses) {
      return jest.fn((cmd, args) => {
        const key = `${cmd} ${args.join(' ')}`;
        if (!(key in responses)) {
          throw new Error(`fakeExec: no canned response for "${key}"`);
        }
        return responses[key];
      });
    }

    function cannedUnusedDualGhcr(version = '2.1.0') {
      return {
        [`git ls-remote --tags origin refs/tags/v${version}`]: { status: 0, stdout: '', stderr: '' },
        [`docker buildx imagetools inspect ${OLD_IMAGE_REPOSITORY}:${version}`]: {
          status: 1, stdout: '', stderr: 'manifest unknown'
        },
        [`docker buildx imagetools inspect ${GAIA_IMAGE_REPOSITORY}:${version}`]: {
          status: 1, stdout: '', stderr: 'manifest unknown'
        }
      };
    }

    it('prints usage and exits 1 when required args are missing', () => {
      const logger = makeLogger();
      const exit = jest.fn();
      main({ argv: [], logger, exit });
      expect(exit).toHaveBeenCalledWith(1);
      expect(logger.error).toHaveBeenCalledWith(expect.stringMatching(/Usage/));
    });

    it('prints error and exits 1 on unknown flag', () => {
      const logger = makeLogger();
      const exit = jest.fn();
      main({
        argv: ['--version', '2.1.0', '--revision', HEAD_SHA, '--reserved-by', 'op', '--bogus'],
        logger,
        exit
      });
      expect(exit).toHaveBeenCalledWith(1);
      expect(logger.error).toHaveBeenCalledWith(expect.stringMatching(/Unknown flag/));
    });

    it('prints error and exits 1 on duplicate flag', () => {
      const logger = makeLogger();
      const exit = jest.fn();
      main({
        argv: ['--version', '2.1.0', '--version', '2.1.0', '--revision', HEAD_SHA, '--reserved-by', 'op'],
        logger,
        exit
      });
      expect(exit).toHaveBeenCalledWith(1);
      expect(logger.error).toHaveBeenCalledWith(expect.stringMatching(/Duplicate flag/));
    });

    it('prints error and exits 1 on invalid repository selector', () => {
      const logger = makeLogger();
      const exit = jest.fn();
      main({
        argv: ['--version', '2.1.0', '--revision', HEAD_SHA, '--reserved-by', 'op', '--repository', 'invalid'],
        logger,
        exit
      });
      expect(exit).toHaveBeenCalledWith(1);
      expect(logger.error).toHaveBeenCalledWith(expect.stringMatching(/Invalid image repository selector/));
    });

    it('performs a dry-run by default checking dual GHCR repositories', () => {
      const logger = makeLogger();
      const exit = jest.fn();
      const exec = fakeExec(cannedUnusedDualGhcr('2.1.0'));
      main({
        argv: ['--version', '2.1.0', '--revision', HEAD_SHA, '--reserved-by', 'op'],
        fs: fakeFsContent(''),
        exec,
        logger,
        exit
      });
      expect(exit).toHaveBeenCalledWith(0);
      expect(logger.log).toHaveBeenCalledWith(expect.stringMatching(/dry-run/));
      expect(exec).toHaveBeenCalledWith('docker', ['buildx', 'imagetools', 'inspect', `${OLD_IMAGE_REPOSITORY}:2.1.0`]);
      expect(exec).toHaveBeenCalledWith('docker', ['buildx', 'imagetools', 'inspect', `${GAIA_IMAGE_REPOSITORY}:2.1.0`]);
    });

    it('applies when --apply is passed', () => {
      const logger = makeLogger();
      const exit = jest.fn();
      const exec = fakeExec(cannedUnusedDualGhcr('2.1.0'));
      main({
        argv: ['--version', '2.1.0', '--revision', HEAD_SHA, '--reserved-by', 'op', '--apply'],
        fs: fakeFsContent(''),
        exec,
        logger,
        exit
      });
      expect(exit).toHaveBeenCalledWith(0);
      expect(logger.log).toHaveBeenCalledWith(expect.stringMatching(/Reserved/));
    });

    it('supports explicit --repository gaia flag while verifying dual GHCR namespaces', () => {
      const logger = makeLogger();
      const exit = jest.fn();
      const exec = fakeExec(cannedUnusedDualGhcr('2.1.0'));
      main({
        argv: ['--version', '2.1.0', '--revision', HEAD_SHA, '--reserved-by', 'op', '--repository', 'gaia'],
        fs: fakeFsContent(''),
        exec,
        logger,
        exit
      });
      expect(exit).toHaveBeenCalledWith(0);
      const registryCalls = exec.mock.calls.filter(([command]) => command === 'docker');
      expect(registryCalls).toEqual([
        ['docker', ['buildx', 'imagetools', 'inspect', `${GAIA_IMAGE_REPOSITORY}:2.1.0`]],
        ['docker', ['buildx', 'imagetools', 'inspect', `${OLD_IMAGE_REPOSITORY}:2.1.0`]]
      ]);
    });

    it('supports explicit --repository old flag', () => {
      const logger = makeLogger();
      const exit = jest.fn();
      const exec = fakeExec(cannedUnusedDualGhcr('2.1.0'));
      main({
        argv: ['--version', '2.1.0', '--revision', HEAD_SHA, '--reserved-by', 'op', '--repository', 'old'],
        fs: fakeFsContent(''),
        exec,
        logger,
        exit
      });
      expect(exit).toHaveBeenCalledWith(0);
    });

    it('warns if old or gaia GHCR tag exists', () => {
      const logger = makeLogger();
      const exit = jest.fn();
      const exec = fakeExec({
        'git ls-remote --tags origin refs/tags/v2.1.0': { status: 0, stdout: '', stderr: '' },
        [`docker buildx imagetools inspect ${OLD_IMAGE_REPOSITORY}:2.1.0`]: {
          status: 0, stdout: 'digest sha256:123', stderr: ''
        },
        [`docker buildx imagetools inspect ${GAIA_IMAGE_REPOSITORY}:2.1.0`]: {
          status: 1, stdout: '', stderr: 'manifest unknown'
        }
      });
      main({
        argv: ['--version', '2.1.0', '--revision', HEAD_SHA, '--reserved-by', 'op'],
        fs: fakeFsContent(''),
        exec,
        logger,
        exit
      });
      expect(exit).toHaveBeenCalledWith(0);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/GHCR tag.*already exists/));
    });

    it('exits 1 on validation error', () => {
      const logger = makeLogger();
      const exit = jest.fn();
      main({
        argv: ['--version', 'v1.bad', '--revision', HEAD_SHA, '--reserved-by', 'op'],
        fs: fakeFsContent(''),
        exec: fakeExec({}),
        logger,
        exit
      });
      expect(exit).toHaveBeenCalledWith(1);
      expect(logger.error).toHaveBeenCalledWith(expect.stringMatching(/Error/));
    });

    it('exits 1 on GHCR check failure (fails closed)', () => {
      const logger = makeLogger();
      const exit = jest.fn();
      const exec = fakeExec({
        'git ls-remote --tags origin refs/tags/v2.1.0': { status: 0, stdout: '', stderr: '' },
        [`docker buildx imagetools inspect ${OLD_IMAGE_REPOSITORY}:2.1.0`]: {
          status: 1, stdout: '', stderr: 'unauthorized: authentication required'
        }
      });
      main({
        argv: ['--version', '2.1.0', '--revision', HEAD_SHA, '--reserved-by', 'op'],
        fs: fakeFsContent(''),
        exec,
        logger,
        exit
      });
      expect(exit).toHaveBeenCalledWith(1);
      expect(logger.error).toHaveBeenCalledWith(expect.stringMatching(/Unable to determine GHCR tag status/));
    });

    it('uses custom ledger path', () => {
      const logger = makeLogger();
      const exit = jest.fn();
      const exec = fakeExec(cannedUnusedDualGhcr('1.0.0'));
      main({
        argv: ['--version', '1.0.0', '--revision', HEAD_SHA, '--reserved-by', 'op',
          '--ledger', '/custom/ledger.jsonl'],
        fs: fakeFsContent(''),
        exec,
        logger,
        exit
      });
      expect(exit).toHaveBeenCalledWith(0);
    });
  });
});
