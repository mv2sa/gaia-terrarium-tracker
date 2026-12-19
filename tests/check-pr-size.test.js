'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { fastPush } = require('../scripts/local-ci/fast-push');
const {
  SOFT_SIZE_LIMIT,
  EXTRA_SIZE_EXCLUDES,
  redactMetadataText,
  findSensitiveLeaks,
  assertNoSensitiveLeaks,
  sanitizeReport,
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

  it('pipes git stderr explicitly and warns without failing when over the soft limit', () => {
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

    const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const exit = jest.fn();
    main({ argv: [], cwd: '/repo', execImpl, logger, exit });
    expect(exit).toHaveBeenCalledWith(0);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('exceeds the soft size limit'));
  });

  it('captures real subprocess git stderr without leaking private ref tokens', () => {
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

  it('redacts sensitive metadata before JSON and text serialization and enforces a fail-closed leak canary', () => {
    const rawReport = {
      base: 'refs/heads/192.168.1.10',
      head: 'refs/heads/fe80::1%eth0',
      limit: 4000,
      additions: 3500,
      deletions: 700,
      countedLines: 4200,
      excludedLines: 0,
      countedFileCount: 2,
      excludedFileCount: 0,
      exceedsLimit: true,
      topFiles: [
        { file: 'docs/aa:bb:cc:dd:ee:ff-password=topsecret.md', additions: 1000, deletions: 0, delta: 1000 },
        { file: 'shellyplus1-a1b2c3d4e5f6.json', additions: 500, deletions: 500, delta: 1000 },
        { file: 'docs/2001:db8::1.md', additions: 400, deletions: 0, delta: 400 },
        { file: 'docs/sensor-fe80::1%eth0.json', additions: 400, deletions: 0, delta: 400 },
        { file: 'docs/::ffff:192.168.1.10.md', additions: 400, deletions: 0, delta: 400 },
        { file: 'docs/password="SYNTHETIC_PW".md', additions: 300, deletions: 0, delta: 300 },
        { file: "docs/serial='SYNTHETIC_SN'.md", additions: 300, deletions: 0, delta: 300 },
        { file: 'docs/password=/SYNTHETIC_SLASH_PW', additions: 200, deletions: 200, delta: 400 }
      ]
    };

    const ghpToken = `ghp_${'A'.repeat(36)}`;
    const sanitized = sanitizeReport(rawReport);
    expect(sanitized.countedLines).toBe(4200);
    expect(sanitized.base).toBe('<REDACTED_IP>');
    expect(sanitized.head).toBe('<REDACTED_IP>');
    expect(sanitized.topFiles[0].file).toBe('[REDACTED]');
    expect(sanitized.topFiles[1].file).toBe('<REDACTED_DEVICE_ID>');
    expect(sanitized.topFiles[2].file).toBe('<REDACTED_IP>');
    expect(sanitized.topFiles[3].file).toBe('<REDACTED_IP>');
    expect(sanitized.topFiles[4].file).toBe('<REDACTED_IP>');
    expect(sanitized.topFiles[5].file).toBe('[REDACTED]');
    expect(sanitized.topFiles[6].file).toBe('<REDACTED_DEVICE_ID>');
    expect(sanitized.topFiles[7].file).toBe('[REDACTED]');
    expect(redactMetadataText('/home/marcos/private/file.txt')).toBe('<REDACTED_PATH>');
    expect(redactMetadataText('Digest username="admin", nonce="abc"')).toBe('[REDACTED]');
    expect(redactMetadataText('docs/password="a\\"b".md')).toBe('[REDACTED]');
    expect(redactMetadataText('docs/password="prefix SYNTHETIC_PRIVATE_TAIL.md')).toBe('[REDACTED]');
    expect(redactMetadataText('docs/password=[REDACTED]SYNTHETIC_PRIVATE_TAIL.md')).toBe('[REDACTED]');
    expect(redactMetadataText('docs/Digest [REDACTED]SYNTHETIC_AUTH_TAIL.md')).toBe('[REDACTED]');
    expect(redactMetadataText('docs/serial=<REDACTED_DEVICE_ID>SYNTHETIC_SN_TAIL.md')).toBe('<REDACTED_DEVICE_ID>');
    expect(redactMetadataText("docs/serial='prefix SYNTHETIC_PRIVATE_SN.md")).toBe('<REDACTED_DEVICE_ID>');
    expect(redactMetadataText('refs/heads/password=/SYNTHETIC_SECRET')).toBe('[REDACTED]');
    expect(redactMetadataText('refs/heads/password=\\SYNTHETIC_BS')).toBe('[REDACTED]');
    expect(redactMetadataText('refs/heads/serial=/SYNTHETIC_SLASH_SN')).toBe('<REDACTED_DEVICE_ID>');
    expect(redactMetadataText('refs/heads/serial=\\SYNTHETIC_BS_SN')).toBe('<REDACTED_DEVICE_ID>');
    expect(redactMetadataText(`refs/heads/token_${ghpToken}`)).toBe('[REDACTED]');
    expect(redactMetadataText('docs/sensor_pi-hub.local.json')).toBe('<REDACTED_HOST>');
    expect(redactMetadataText('docs/backup_C:/terrariumdata/keeper/notes.jsonl')).toBe('<REDACTED_PATH>');
    expect(redactMetadataText('docs/backup_C:\\Users\\SYNTHETIC First\\private-notes.jsonl')).toBe('<REDACTED_PATH>');
    expect(redactMetadataText('docs/backup_/home/SYNTHETIC First/private-notes.jsonl')).toBe('<REDACTED_PATH>');
    expect(redactMetadataText('docs/backup_/data/SYNTHETIC_KEEPER/private-notes.jsonl')).toBe('<REDACTED_PATH>');
    expect(redactMetadataText('docs/backup_/run/SYNTHETIC_RUN/secret.sock')).toBe('<REDACTED_PATH>');
    expect(redactMetadataText('docs/backup_/workspace/SYNTHETIC_WS/notes.jsonl')).toBe('<REDACTED_PATH>');
    expect(redactMetadataText('docs/aa:bb:cc:dd:ee:ff:1234:5678.md')).toBe('<REDACTED_IP>');
    expect(redactMetadataText('docs/2001:db8:aa:bb:cc:dd:ee:ff.md')).toBe('<REDACTED_IP>');
    expect(redactMetadataText('docs/2001:db8:1:2:3:4:5::.md')).toBe('<REDACTED_IP>');
    expect(redactMetadataText('docs/fe80:1:2:3:4:5:6::%eth0.md')).toBe('<REDACTED_IP>');
    expect(redactMetadataText('docs/aa:bb:cc:dd:ee:ff.md')).toBe('<REDACTED_MAC>');

    // Normal 40-char commit SHAs and repo-relative paths remain intact
    const sha = '44890e313f778101575b43eb6cbc54677047d775';
    expect(redactMetadataText(sha)).toBe(sha);
    expect(redactMetadataText('lib/services/sensors.js')).toBe('lib/services/sensors.js');

    const jsonLogger = { log: jest.fn(), warn: jest.fn() };
    printResult(rawReport, { logger: jsonLogger, json: true });
    const parsed = JSON.parse(jsonLogger.log.mock.calls[0][0]);
    expect(parsed.countedLines).toBe(4200);
    expect(parsed.base).toBe('<REDACTED_IP>');
    expect(parsed.head).toBe('<REDACTED_IP>');
    expect(jsonLogger.log.mock.calls[0][0]).not.toMatch(/192\.168\.1\.10|168\.1\.10|fe80::1|2001:db8::1|topsecret|SYNTHETIC_PW|SYNTHETIC_SN|SYNTHETIC_SLASH_PW|aa:bb:cc:dd:ee:ff/);

    const textLogger = { log: jest.fn(), warn: jest.fn() };
    printResult(rawReport, { logger: textLogger, json: false });
    const combinedText = textLogger.warn.mock.calls.flat().join('\n');
    expect(combinedText).toContain('4,200 counted changed lines');
    expect(combinedText).not.toMatch(/192\.168\.1\.10|168\.1\.10|fe80::1|2001:db8::1|topsecret|SYNTHETIC_PW|SYNTHETIC_SN|SYNTHETIC_SLASH_PW|aa:bb:cc:dd:ee:ff/);

    // End-to-end CLI JSON & text checks for numstat paths (placeholder-prefix spoofing, unlisted absolute roots, 7-group IPv6, whitespace paths)
    const endToEndNumstat = [
      '700\t0\tdocs/password=[REDACTED]SYNTHETIC_PRIVATE_TAIL.md',
      '700\t0\tdocs/Digest [REDACTED]SYNTHETIC_AUTH_TAIL.md',
      '700\t0\tdocs/serial=<REDACTED_DEVICE_ID>SYNTHETIC_SN_TAIL.md',
      '700\t0\tdocs/backup_/data/SYNTHETIC_KEEPER/private-notes.jsonl',
      '600\t0\tdocs/backup_/run/SYNTHETIC_RUN/secret.sock',
      '600\t0\tdocs/backup_/workspace/SYNTHETIC_WS/notes.jsonl',
      '400\t0\tdocs/2001:db8:1:2:3:4:5::.md',
      '400\t0\tdocs/backup_C:\\Users\\SYNTHETIC First\\private-notes.jsonl',
      ''
    ].join('\0');
    const forbiddenOutputRe = /SYNTHETIC_SECRET|SYNTHETIC_BS_SN|SYNTHETIC_PRIVATE_TAIL|SYNTHETIC_AUTH_TAIL|SYNTHETIC_SN_TAIL|SYNTHETIC_KEEPER|SYNTHETIC_RUN|SYNTHETIC_WS|SYNTHETIC First|private-notes|secret\.sock|ghp_|2001:db8/;
    for (const ref of [
      'refs/heads/password=/SYNTHETIC_SECRET',
      'refs/heads/serial=\\SYNTHETIC_BS_SN',
      `refs/heads/token_${ghpToken}`
    ]) {
      const cliJson = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
      const cliExit = jest.fn();
      main({
        argv: ['--base', ref, '--head', 'HEAD', '--json'],
        execImpl: () => endToEndNumstat,
        logger: cliJson,
        exit: cliExit
      });
      expect(cliExit).toHaveBeenCalledWith(0);
      expect(cliJson.log.mock.calls[0][0]).not.toMatch(forbiddenOutputRe);

      const cliText = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
      const cliTextExit = jest.fn();
      main({
        argv: ['--base', ref, '--head', 'HEAD'],
        execImpl: () => endToEndNumstat,
        logger: cliText,
        exit: cliTextExit
      });
      expect(cliTextExit).toHaveBeenCalledWith(0);
      expect(cliText.warn.mock.calls.flat().join('\n')).not.toMatch(forbiddenOutputRe);
    }

    // Leak canary detects every sensitive category including 8-colon compressed IPv6, whitespace paths, and whitespace unclosed quotes
    expect(findSensitiveLeaks('host 192.168.1.10')).toContain('ipv4');
    expect(findSensitiveLeaks('docs/sensor_192.168.1.10.json')).toContain('ipv4');
    expect(findSensitiveLeaks('link fe80::1%eth0')).toContain('ipv6');
    expect(findSensitiveLeaks('docs/2001:db8::1.md')).toContain('ipv6');
    expect(findSensitiveLeaks('docs/2001:db8:1:2:3:4:5::.md')).toContain('ipv6');
    expect(findSensitiveLeaks('docs/fe80:1:2:3:4:5:6::%eth0.md')).toContain('ipv6');
    expect(findSensitiveLeaks('docs/sensor-fe80::1%eth0.json')).toContain('ipv6');
    expect(findSensitiveLeaks('docs/::ffff:192.168.1.10.md')).toContain('ipv6');
    expect(findSensitiveLeaks('mac aa:bb:cc:dd:ee:ff')).toContain('mac');
    expect(findSensitiveLeaks('id shellyplus1-a1b2c3d4e5f6')).toContain('device-id');
    expect(findSensitiveLeaks("docs/serial='SYNTHETIC_SN'.md")).toContain('device-id');
    expect(findSensitiveLeaks("docs/serial='prefix SYNTHETIC_SN.md")).toContain('device-id');
    expect(findSensitiveLeaks('refs/heads/serial=/SYNTHETIC_SLASH_SN')).toContain('device-id');
    expect(findSensitiveLeaks('refs/heads/serial=\\SYNTHETIC_BS_SN')).toContain('device-id');
    expect(findSensitiveLeaks(JSON.stringify({ file: 'docs/serial="SYNTHETIC_SN".md' }))).toContain('device-id');
    expect(findSensitiveLeaks('Digest username="admin"')).toContain('auth-header');
    expect(findSensitiveLeaks('auth_Bearer secret123')).toContain('auth-header');
    expect(findSensitiveLeaks('password=secret123')).toContain('credential');
    expect(findSensitiveLeaks('docs/password="prefix SYNTHETIC_PRIVATE_TAIL.md')).toContain('credential');
    expect(findSensitiveLeaks('refs/heads/password=/SYNTHETIC_SECRET')).toContain('credential');
    expect(findSensitiveLeaks('refs/heads/password=\\SYNTHETIC_BS')).toContain('credential');
    expect(findSensitiveLeaks(`refs/heads/token_${ghpToken}`)).toContain('credential');
    expect(findSensitiveLeaks('docs/password="SYNTHETIC_PW".md')).toContain('credential');
    expect(findSensitiveLeaks(JSON.stringify({ file: 'docs/password="SYNTHETIC_PW".md' }))).toContain('credential');
    expect(findSensitiveLeaks(JSON.stringify({ file: 'docs/password="a\\"b".md' }))).toContain('credential');
    expect(findSensitiveLeaks('docs/password=[REDACTED]SYNTHETIC_PRIVATE_TAIL.md')).toContain('credential');
    expect(findSensitiveLeaks('docs/Digest [REDACTED]SYNTHETIC_AUTH_TAIL.md')).toContain('auth-header');
    expect(findSensitiveLeaks('docs/serial=<REDACTED_DEVICE_ID>SYNTHETIC_SN_TAIL.md')).toContain('device-id');
    expect(findSensitiveLeaks('/home/marcos/notes.jsonl')).toContain('local-path');
    expect(findSensitiveLeaks('docs/backup_/data/SYNTHETIC_KEEPER/private-notes.jsonl')).toContain('local-path');
    expect(findSensitiveLeaks('docs/backup_/run/SYNTHETIC_RUN/secret.sock')).toContain('local-path');
    expect(findSensitiveLeaks('docs/backup_/workspace/SYNTHETIC_WS/notes.jsonl')).toContain('local-path');
    expect(findSensitiveLeaks('docs/backup_/home/SYNTHETIC First/notes.jsonl')).toContain('local-path');
    expect(findSensitiveLeaks('docs/backup_C:\\Users\\SYNTHETIC First\\notes.jsonl')).toContain('local-path');
    expect(findSensitiveLeaks('docs/backup_C:/terrariumdata/keeper/notes.jsonl')).toContain('local-path');
    expect(findSensitiveLeaks('docs/aa:bb:cc:dd:ee:ff:1234:5678.md')).toContain('ipv6');
    expect(findSensitiveLeaks('docs/2001:db8:aa:bb:cc:dd:ee:ff.md')).toContain('ipv6');
    expect(findSensitiveLeaks('docs/sensor_pi-hub.local.json')).toContain('local-host');
    expect(() => assertNoSensitiveLeaks('leaked 192.168.1.10')).toThrow(/Refused to emit unredacted/);

    const leakLogger = { log: jest.fn(), warn: jest.fn() };
    expect(() => printResult(rawReport, {
      logger: leakLogger,
      json: true,
      leakCheck: () => { throw Object.assign(new Error('Refused'), { code: 'REDACTION_LEAK' }); }
    })).toThrow(/Refused/);
    expect(leakLogger.log).not.toHaveBeenCalled();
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
