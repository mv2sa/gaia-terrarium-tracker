'use strict';

const {
  SOFT_SIZE_LIMIT,
  EXTRA_SIZE_EXCLUDES,
  isSoftLimitExcluded,
  parseNumstatZ,
  evaluateEntries,
  measurePrSize,
  printResult,
  warnIfOverSoftLimit,
  parseCliArgs,
  main
} = require('../scripts/check-pr-size');

describe('check-pr-size (advisory 4,000-line PR soft limit)', () => {
  it('excludes lockfiles and Gaia generated/vendored artifacts while keeping tests and docs', () => {
    expect(SOFT_SIZE_LIMIT).toBe(4000);
    expect(EXTRA_SIZE_EXCLUDES).toEqual(['public/index.html', 'public/index.css', 'public/vendor/']);

    expect(isSoftLimitExcluded('package-lock.json')).toBe(true);
    expect(isSoftLimitExcluded('nested/yarn.lock')).toBe(true);
    expect(isSoftLimitExcluded('public/index.html')).toBe(true);
    expect(isSoftLimitExcluded('public/index.css')).toBe(true);
    expect(isSoftLimitExcluded('public/vendor/chart.umd.min.js')).toBe(true);

    expect(isSoftLimitExcluded('tests/check-pr-size.test.js')).toBe(false);
    expect(isSoftLimitExcluded('lib/services/sensors.js')).toBe(false);
    expect(isSoftLimitExcluded('docs/agent/review-planning-guide.md')).toBe(false);
    expect(isSoftLimitExcluded('public/html/01-doctype-head.html')).toBe(false);
  });

  it('parses NUL-delimited git diff --numstat -z -M output including binaries and renames', () => {
    const raw = [
      '120\t35\tlib/foo.js',
      '-\t-\tdocs/assets/product/overview.webp',
      '12\t4\t', 'lib/old name.js', 'lib/new name.js',
      '0\t0\t', 'docs/a.md', 'docs/b.md',
      ''
    ].join('\0');

    expect(parseNumstatZ(raw)).toEqual([
      { file: 'lib/foo.js', additions: 120, deletions: 35, delta: 155 },
      { file: 'docs/assets/product/overview.webp', additions: 0, deletions: 0, delta: 0 },
      { file: 'lib/new name.js', additions: 12, deletions: 4, delta: 16 },
      { file: 'docs/b.md', additions: 0, deletions: 0, delta: 0 }
    ]);
  });

  it('flags additions, deletions, or combined churn over 4,000 while excluding generated outputs', () => {
    expect(evaluateEntries([{ file: 'lib/a.js', additions: 4000, deletions: 0, delta: 4000 }]).exceedsLimit).toBe(false);
    expect(evaluateEntries([{ file: 'lib/a.js', additions: 4001, deletions: 0, delta: 4001 }]).exceedsLimit).toBe(true);
    expect(evaluateEntries([{ file: 'lib/old.js', additions: 0, deletions: 4001, delta: 4001 }]).exceedsLimit).toBe(true);
    expect(evaluateEntries([
      { file: 'lib/a.js', additions: 1800, deletions: 1000, delta: 2800 },
      { file: 'tests/a.test.js', additions: 1300, deletions: 0, delta: 1300 }
    ])).toMatchObject({
      countedLines: 4100,
      additions: 3100,
      deletions: 1000,
      exceedsLimit: true
    });

    const excludedHeavy = evaluateEntries([
      { file: 'package-lock.json', additions: 9000, deletions: 4000, delta: 13000 },
      { file: 'public/index.html', additions: 2500, deletions: 0, delta: 2500 },
      { file: 'public/vendor/chart.umd.min.js', additions: 1200, deletions: 0, delta: 1200 },
      { file: 'lib/feature.js', additions: 900, deletions: 100, delta: 1000 }
    ]);
    expect(excludedHeavy).toMatchObject({
      countedLines: 1000,
      excludedLines: 16700,
      excludedFileCount: 3,
      countedFileCount: 1,
      exceedsLimit: false
    });
  });

  it('measures via git diff --numstat -z -M and warns without failing when over the soft limit', () => {
    const execImpl = jest.fn(() => ['3000\t1200\tlib/big.js', '500\t0\tpackage-lock.json', ''].join('\0'));
    const result = measurePrSize({ cwd: '/repo', base: 'origin/master', head: 'HEAD', execImpl });
    expect(execImpl).toHaveBeenCalledWith(
      'git',
      ['diff', '--numstat', '-z', '-M', 'origin/master...HEAD', '--'],
      expect.objectContaining({ cwd: '/repo', encoding: 'utf8' })
    );
    expect(result.exceedsLimit).toBe(true);
    expect(result.countedLines).toBe(4200);
    expect(result.excludedLines).toBe(500);

    const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const exit = jest.fn();
    main({ argv: [], cwd: '/repo', execImpl, logger, exit });
    expect(exit).toHaveBeenCalledWith(0);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('exceeds the soft size limit'));
  });

  it('swallows git errors in warnIfOverSoftLimit so feature pushes are never blocked', () => {
    const logger = { log: jest.fn(), warn: jest.fn() };
    const result = warnIfOverSoftLimit({
      cwd: '/repo',
      execImpl: () => { throw new Error('missing ref'); },
      logger
    });
    expect(result).toBeNull();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('fails closed on invalid CLI flags, secret flags, and option-shaped refs without invoking git or echoing tokens', () => {
    expect(() => parseCliArgs(['--json=false'])).toThrow(/Unrecognized or malformed CLI option/);
    expect(() => parseCliArgs(['--secret=super-secret-value'])).toThrow(/Forbidden credential option/);
    expect(() => parseCliArgs(['--secret=super-secret-value'])).not.toThrow(/super-secret-value/);
    expect(() => parseCliArgs(['--base', '-pTOPSECRET'])).toThrow(/Forbidden credential option/);
    expect(() => parseCliArgs(['--base', '-pTOPSECRET'])).not.toThrow(/TOPSECRET/);
    expect(() => parseCliArgs(['--head', '--output=/tmp/evil'])).toThrow(/Invalid option-shaped or empty value/);
    expect(() => parseCliArgs(['--head', '--output=/tmp/evil'])).not.toThrow(/\/tmp\/evil/);
    expect(() => parseCliArgs(['--base', 'origin/master..HEAD'])).toThrow(/Invalid Git ref/);
    expect(() => parseCliArgs(['--limit', '0'])).toThrow(/positive integer/);
    expect(() => parseCliArgs(['--base'])).toThrow(/Missing value/);

    const execBlocked = jest.fn();
    expect(() => measurePrSize({ base: '--output=/tmp/evil', execImpl: execBlocked })).toThrow(/Invalid Git ref/);
    expect(execBlocked).not.toHaveBeenCalled();

    const errLogger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const errExit = jest.fn();
    main({ argv: ['--base', '-pTOPSECRET'], execImpl: execBlocked, logger: errLogger, exit: errExit });
    expect(errExit).toHaveBeenCalledWith(1);
    expect(execBlocked).not.toHaveBeenCalled();
    expect(errLogger.error.mock.calls.flat().join(' ')).not.toContain('TOPSECRET');

    const gitFailLogger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const gitFailExit = jest.fn();
    main({
      argv: ['--base', 'origin/master', '--head', 'HEAD'],
      execImpl: () => { throw new Error('fatal: bad revision /home/private/secret-token-123'); },
      logger: gitFailLogger,
      exit: gitFailExit
    });
    expect(gitFailExit).toHaveBeenCalledWith(1);
    expect(gitFailLogger.error).toHaveBeenCalledWith('check:pr-size failed: unable to read git diff for the requested refs');
    expect(gitFailLogger.error.mock.calls.flat().join(' ')).not.toContain('secret-token-123');

    const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const exit = jest.fn();
    main({ argv: ['--json'], execImpl: () => '10\t5\tlib/x.js\0', logger, exit });
    expect(exit).toHaveBeenCalledWith(0);
    expect(JSON.parse(logger.log.mock.calls[0][0])).toMatchObject({ countedLines: 15, exceedsLimit: false });
  });

  it('prints clean pass summary when within limit', () => {
    const logger = { log: jest.fn(), warn: jest.fn() };
    printResult(
      { base: 'origin/master', head: 'HEAD', limit: 4000, additions: 100, deletions: 20, countedLines: 120, excludedLines: 0, exceedsLimit: false, topFiles: [] },
      { logger }
    );
    expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('within soft limit'));
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('invokes sizeWarnImpl with pinned comparisonBase and commit during fastPush without changing its return shape', async () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const { execFileSync } = require('child_process');
    const { fastPush } = require('../scripts/local-ci/fast-push');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-size-fast-push-'));
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_COMMITTER_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_EMAIL: 'test@example.com'
    };
    const git = (...args) => execFileSync('git', args, { cwd: tmp, env, encoding: 'utf8' }).trim();
    try {
      git('init', '-q');
      fs.writeFileSync(path.join(tmp, 'a.js'), 'module.exports = 1;\n');
      git('add', 'a.js');
      const tree = git('write-tree');
      const commit = git('commit-tree', tree, '-m', 'init');
      git('update-ref', 'HEAD', commit);
      git('update-ref', 'refs/remotes/origin/master', commit);

      const sizeWarnImpl = jest.fn();
      const result = await fastPush({
        cwd: tmp,
        tree,
        contexts: [{ commit, base: commit, comparisonBase: commit, remoteRef: 'refs/heads/topic' }],
        contextChecksImpl: async () => ({ ok: true }),
        stages: async () => true,
        sizeWarnImpl
      });
      expect(result).toEqual({ ok: true, tree, diagnostic: 'structure-lint' });
      expect(sizeWarnImpl).toHaveBeenCalledWith(expect.objectContaining({
        cwd: tmp,
        base: commit,
        head: commit
      }));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
