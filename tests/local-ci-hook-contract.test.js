'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { renderProjectTable } = require('../scripts/check-project-docs');

describe('executable hook shell contracts', () => {
  let cwd;
  beforeEach(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'local-ci-hooks-'));
    // Controlled node substitute observes argv/stdin and supplies a failure exit code.
    fs.writeFileSync(path.join(cwd, 'node'), '#!/bin/sh\nprintf "%s\\n" "$@"\n/bin/cat\nexit 23\n', { mode: 0o755 });
  });
  afterEach(() => fs.rmSync(cwd, { recursive: true, force: true }));

  it.each(['pre-commit', 'pre-push'])('%s enables fail-fast and preserves node failure', hook => {
    const file = path.join(__dirname, '../.husky', hook);
    const source = fs.readFileSync(file, 'utf8');
    expect(source.split('\n')[1]).toBe('set -e');
    expect(source).toContain('unset NODE_OPTIONS NODE_PATH\n');
    // Husky v9 executes these tracked hook bodies through sh; executable bits live on its shims.
    const result = spawnSync('/bin/sh', [file, 'origin', 'remote with spaces'], {
      cwd, input: 'git ref stdin\n', encoding: 'utf8', env: { ...process.env, PATH: cwd }
    });
    expect(result.status).toBe(23);
    expect(result.stdout).toContain(`scripts/local-ci/${hook === 'pre-commit' ? 'commit-checks' : 'pre-push'}.js\n`);
    expect(result.stdout).toContain('git ref stdin\n');
    if (hook === 'pre-push') expect(result.stdout).toContain('origin\nremote with spaces\n');
    expect(source).not.toMatch(/npm test|test:vision|test:browser:pre-push|SKIP|HUSKY=/);
  });
  it.each(['pre-commit', 'pre-push'])('%s removes inherited Node preload configuration before its first Node process', hook => {
    fs.writeFileSync(path.join(cwd, 'node'), '#!/bin/sh\n[ -z "${NODE_OPTIONS+x}" ] && [ -z "${NODE_PATH+x}" ]\n', { mode: 0o755 });
    const result = spawnSync('/bin/sh', [path.join(__dirname, '../.husky', hook)], {
      cwd, encoding: 'utf8', env: { ...process.env, PATH: cwd, NODE_OPTIONS: '--require=/tmp/unsafe.js', NODE_PATH: '/tmp/unsafe' }
    });
    expect(result.status).toBe(0);
  });
});

describe('real Git pre-commit index binding', () => {
  let cwd, initial;
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME, LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull,
    GIT_AUTHOR_NAME: 'Marcos Santanna', GIT_COMMITTER_NAME: 'Marcos Santanna',
    GIT_AUTHOR_EMAIL: '2573094+mv2sa@users.noreply.github.com',
    GIT_COMMITTER_EMAIL: '2573094+mv2sa@users.noreply.github.com'
  };
  const git = (args, extraEnv = {}) => spawnSync('git', [
    '-c', 'core.hooksPath=.git/hooks', '-c', 'commit.gpgsign=false', ...args
  ], { cwd, env: { ...env, ...extraEnv }, encoding: 'utf8' });
  const succeed = args => {
    const result = git(args);
    expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: '' });
    return result.stdout.trim();
  };
  beforeEach(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'local-ci-real-hook-'));
    succeed(['init', '-q']);
    fs.mkdirSync(path.join(cwd, 'scripts/local-ci'), { recursive: true });
    fs.mkdirSync(path.join(cwd, 'docs/projects'), { recursive: true });
    fs.mkdirSync(path.join(cwd, 'public'));
    for (const file of ['local-ci/commit-checks.js', 'local-ci/hook-environment.js',
      'check-project-docs.js', 'check-design-drift.js', 'check-baseline-frozen.js', 'build-html.js']) {
      fs.copyFileSync(path.join(__dirname, '../scripts', file), path.join(cwd, 'scripts', file));
    }
    fs.writeFileSync(path.join(cwd, 'docs/projects/README.md'), `${renderProjectTable([])}\n`);
    fs.writeFileSync(path.join(cwd, 'DESIGN.md'), '# Fixture design\n');
    fs.writeFileSync(path.join(cwd, 'public/file.css'), 'body { color: black; }\n');
    succeed(['add', '.']);
    initial = succeed(['commit-tree', succeed(['write-tree']), '-m', 'fixture']);
    succeed(['update-ref', 'HEAD', initial]);
    succeed(['update-ref', 'refs/remotes/origin/master', initial]);
    fs.copyFileSync(path.join(__dirname, '../.husky/pre-commit'), path.join(cwd, '.git/hooks/pre-commit'));
    fs.chmodSync(path.join(cwd, '.git/hooks/pre-commit'), 0o755);
    fs.appendFileSync(path.join(cwd, 'DESIGN.md'), 'Fixture design change\n');
    fs.writeFileSync(path.join(cwd, 'public/file.css'), 'body { color: white; }\n');
    succeed(['add', 'DESIGN.md']);
  });
  afterEach(() => fs.rmSync(cwd, { recursive: true, force: true }));

  it('rejects commit --only before checkers can approve DESIGN.md from the wrong index', () => {
    const result = git(['commit', '--only', 'public/file.css', '-m', 'must not commit']);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/Alternate or unsafe GIT_INDEX_FILE/);
    expect(result.stderr).toMatch(/Stage the intended full candidate.*normal git commit/);
    expect(result.stdout + result.stderr).not.toMatch(/Project index is current|Picasso design-system gate/);
    expect(succeed(['rev-parse', 'HEAD'])).toBe(initial);
    expect(succeed(['diff', '--cached', '--name-only'])).toBe('DESIGN.md');
  });
  it.each(['default', 'relative', 'absolute'])('allows a valid normal commit with %s canonical index', kind => {
    succeed(['add', 'public/file.css']);
    const extraEnv = kind === 'default' ? {} : {
      GIT_INDEX_FILE: kind === 'relative' ? '.git/index' : path.join(cwd, '.git/index')
    };
    const result = git(['commit', '-m', 'valid full candidate'], extraEnv);
    expect(result.status).toBe(0);
    // Git routes hook stdout to stderr, independently of the commit summary on stdout.
    expect(result.stderr).toContain('Project index is current');
    expect(result.stderr).toContain('DESIGN.md is staged');
    expect(succeed(['rev-parse', 'HEAD'])).not.toBe(initial);
    expect(succeed(['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD']).split('\n'))
      .toEqual(['DESIGN.md', 'public/file.css']);
  });
  it('still rejects normal commits without the required design review', () => {
    succeed(['restore', '--source=HEAD', '--staged', '--worktree', 'DESIGN.md']);
    succeed(['add', 'public/file.css']);
    const result = git(['commit', '-m', 'missing design review']);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Design guide not staged');
    expect(succeed(['rev-parse', 'HEAD'])).toBe(initial);
  });
});
