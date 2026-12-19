'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { fastPush } = require('../scripts/local-ci/fast-push');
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
  it('excludes lockfiles and exact generated files or trailing-slash vendor directories while keeping lookalikes, tests, and docs', () => {
    expect(SOFT_SIZE_LIMIT).toBe(4000);
    expect(EXTRA_SIZE_EXCLUDES).toEqual(['public/index.html', 'public/index.css', 'public/vendor/']);

    expect(isSoftLimitExcluded('package-lock.json')).toBe(true);
    expect(isSoftLimitExcluded('nested/yarn.lock')).toBe(true);
    expect(isSoftLimitExcluded('public/index.html')).toBe(true);
    expect(isSoftLimitExcluded('public/index.css')).toBe(true);
    expect(isSoftLimitExcluded('public/vendor/chart.umd.min.js')).toBe(true);

    // Exact file excludes must not suppress ordinary source/test files sharing the filename prefix.
    expect(isSoftLimitExcluded('public/index.html.test.js')).toBe(false);
    expect(isSoftLimitExcluded('public/index.css.ts')).toBe(false);
    expect(isSoftLimitExcluded('public/vendor')).toBe(false);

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

  it('pipes git stderr explicitly and formats JSON and text summaries cleanly', () => {
    const execImpl = jest.fn(() => ['3000\t1200\tlib/big.js', '500\t0\tpackage-lock.json', ''].join('\0'));
    const result = measurePrSize({ cwd: '/repo', base: 'origin/master', head: 'HEAD', execImpl });
    expect(execImpl).toHaveBeenCalledWith(
      'git',
      ['diff', '--numstat', '-z', '-M', 'origin/master...HEAD', '--'],
      expect.objectContaining({ cwd: '/repo', encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    );
    expect(result.exceedsLimit).toBe(true);
    expect(result.countedLines).toBe(4200);
    expect(result.excludedLines).toBe(500);

    const textLogger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const exit = jest.fn();
    main({ argv: [], cwd: '/repo', execImpl, logger: textLogger, exit });
    expect(exit).toHaveBeenCalledWith(0);
    expect(textLogger.warn).toHaveBeenCalledWith(expect.stringContaining('exceeds the soft size limit'));

    const jsonLogger = { log: jest.fn(), warn: jest.fn() };
    printResult(result, { logger: jsonLogger, json: true });
    expect(JSON.parse(jsonLogger.log.mock.calls[0][0])).toMatchObject({
      base: 'origin/master',
      head: 'HEAD',
      countedLines: 4200,
      exceedsLimit: true
    });
  });

  it('captures real subprocess git stderr without leaking raw git diagnostics', () => {
    const scriptPath = path.resolve(__dirname, '../scripts/check-pr-size.js');
    const sentinel = 'missing-ref-sentinel-998877';
    const proc = spawnSync(process.execPath, [scriptPath, '--base', sentinel, '--head', 'HEAD'], {
      cwd: path.resolve(__dirname, '..'),
      encoding: 'utf8'
    });
    expect(proc.status).toBe(1);
    expect(proc.stdout).toBe('');
    expect(proc.stderr).toContain('check:pr-size failed: unable to read git diff for the requested refs');
    expect(proc.stderr).not.toContain(sentinel);
    expect(proc.stderr).not.toContain('fatal:');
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
  });

  it('measures every distinct outgoing commit during fastPush without duplicating identical commits', async () => {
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
      const baseTree = git('write-tree');
      const baseCommit = git('commit-tree', baseTree, '-m', 'base');
      const commitA = git('commit-tree', baseTree, '-p', baseCommit, '-m', 'branch A');
      const commitB = git('commit-tree', baseTree, '-p', baseCommit, '-m', 'branch B');
      git('update-ref', 'HEAD', commitA);
      git('update-ref', 'refs/remotes/origin/master', baseCommit);

      const sizeWarnImpl = jest.fn();
      const result = await fastPush({
        cwd: tmp,
        tree: baseTree,
        contexts: [
          { commit: commitA, base: baseCommit, comparisonBase: baseCommit, remoteRef: 'refs/heads/a' },
          { commit: commitB, base: baseCommit, comparisonBase: baseCommit, remoteRef: 'refs/heads/b' },
          { commit: commitA, base: baseCommit, comparisonBase: baseCommit, remoteRef: 'refs/heads/a-mirror' }
        ],
        contextChecksImpl: async () => ({ ok: true }),
        stages: async () => true,
        sizeWarnImpl
      });
      expect(result).toEqual({ ok: true, tree: baseTree, diagnostic: 'structure-lint' });
      expect(sizeWarnImpl).toHaveBeenCalledTimes(2);
      expect(sizeWarnImpl).toHaveBeenNthCalledWith(1, expect.objectContaining({ cwd: tmp, base: baseCommit, head: commitA }));
      expect(sizeWarnImpl).toHaveBeenNthCalledWith(2, expect.objectContaining({ cwd: tmp, base: baseCommit, head: commitB }));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
