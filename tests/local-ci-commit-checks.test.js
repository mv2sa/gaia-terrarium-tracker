'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { runCommitChecks } = require('../scripts/local-ci/commit-checks');

describe('cheap commit context checks', () => {
  let cwd, seen;
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  const execute = (command, args, opts) => {
    if (command === 'git') return execFileSync(command, args, opts);
    seen.push(args);
  };
  beforeEach(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'local-ci-commit-'));
    git('init', '-q');
    fs.mkdirSync(path.join(cwd, 'scripts'));
    fs.writeFileSync(path.join(cwd, 'scripts/check.js'), 'original\n');
    fs.writeFileSync(path.join(cwd, '.filesize-baseline.json'), '{}\n');
    fs.writeFileSync(path.join(cwd, 'source.js'), 'original\n');
    git('add', '.');
    seen = [];
  });
  afterEach(() => fs.rmSync(cwd, { recursive: true, force: true }));

  it('runs staged diff, staged project docs, design review, and baseline freeze in order', () => {
    const execImpl = jest.fn(execute);
    expect(runCommitChecks({ cwd, execImpl })).toEqual({ ok: true });
    expect(execImpl.mock.calls.slice(2).map(([command, args]) => [command, args])).toEqual([
      ['git', ['diff', '--cached', '--check']],
      [process.execPath, ['scripts/check-project-docs.js', '--staged']],
      [process.execPath, ['scripts/check-design-drift.js']], [process.execPath, ['scripts/check-baseline-frozen.js']]
    ]);
  });
  it.each(['scripts/check.js', '.filesize-baseline.json'])('rejects partial staging of read input %s', file => {
    fs.writeFileSync(path.join(cwd, file), 'worktree-only replacement\n');
    expect(() => runCommitChecks({ cwd, execImpl: execute })).toThrow(/read inputs differ/);
    expect(seen).toEqual([]);
    expect(fs.readFileSync(path.join(cwd, file), 'utf8')).toBe('worktree-only replacement\n');
  });
  it('rejects untracked executable read inputs', () => {
    fs.writeFileSync(path.join(cwd, 'scripts/new.js'), 'untracked\n');
    expect(() => runCommitChecks({ cwd, execImpl: execute })).toThrow(/read inputs differ/);
  });
  it('does not reject unrelated partial staging at the cheap commit boundary', () => {
    fs.writeFileSync(path.join(cwd, 'source.js'), 'unrelated unstaged\n');
    expect(runCommitChecks({ cwd, execImpl: execute }).ok).toBe(true);
  });
  it('fails fast on staged whitespace errors before Node checks', () => {
    fs.writeFileSync(path.join(cwd, 'source.js'), 'trailing whitespace  \n');
    git('add', 'source.js');
    expect(() => runCommitChecks({ cwd, execImpl: execute })).toThrow();
    expect(seen).toEqual([]);
  });
  it.each(['scripts/check-project-docs.js', 'scripts/check-design-drift.js', 'scripts/check-baseline-frozen.js'])('fails fast when %s fails', script => {
    const execImpl = (command, args, opts) => {
      if (args.includes(script)) throw new Error(`failed ${script}`);
      return execute(command, args, opts);
    };
    expect(() => runCommitChecks({ cwd, execImpl })).toThrow(`failed ${script}`);
    expect(seen.length).toBe(['scripts/check-project-docs.js', 'scripts/check-design-drift.js', 'scripts/check-baseline-frozen.js'].indexOf(script));
  });
  it.each(['untracked', 'unstaged'])('rejects %s project npm execution configuration', state => {
    const file = path.join(cwd, '.npmrc');
    if (state === 'unstaged') {
      fs.writeFileSync(file, '# tracked config\n');
      git('add', '.npmrc');
    }
    fs.writeFileSync(file, 'script-shell=/bin/true\n');
    expect(() => runCommitChecks({ cwd, execImpl: execute })).toThrow(/read inputs differ.*\.npmrc/);
    expect(seen).toEqual([]);
  });
  it('uses known Node entry points even with staged npm script-shell configuration', () => {
    fs.writeFileSync(path.join(cwd, '.npmrc'), 'script-shell=/bin/true\n');
    git('add', '.npmrc');
    const execImpl = jest.fn(execute);
    runCommitChecks({ cwd, execImpl, env: { ...process.env, NODE_OPTIONS: '--require=/tmp/inject.js',
      NODE_PATH: '/tmp', npm_config_script_shell: '/bin/true', GIT_INDEX_FILE: '.git/index', DESIGN_REVIEWED: '1' } });
    expect(execImpl.mock.calls.some(([command]) => command === 'npm')).toBe(false);
    for (const [, , { env }] of execImpl.mock.calls) {
      expect(env).not.toHaveProperty('NODE_OPTIONS');
      expect(env).not.toHaveProperty('NODE_PATH');
      expect(env).not.toHaveProperty('npm_config_script_shell');
      expect(env).not.toHaveProperty('GIT_INDEX_FILE');
      expect(env.DESIGN_REVIEWED).toBe('1');
    }
  });
  it.each(['.git/index', './.git/index', 'absolute'])('accepts canonical GIT_INDEX_FILE %s', supplied => {
    const index = supplied === 'absolute' ? path.join(cwd, '.git/index') : supplied;
    expect(runCommitChecks({ cwd, execImpl: execute, env: { ...process.env, GIT_INDEX_FILE: index } }).ok).toBe(true);
    expect(seen).toHaveLength(3);
  });
  it.each(['.git/alternate-index', '.git/missing', '', '.git', '.git/../.git/index', 'index-link', 'git-link/index', '.git/index\0'])
  ('rejects alternate or unsafe index %j before any context check', index => {
    fs.copyFileSync(path.join(cwd, '.git/index'), path.join(cwd, '.git/alternate-index'));
    fs.symlinkSync('.git/index', path.join(cwd, 'index-link'));
    fs.symlinkSync('.git', path.join(cwd, 'git-link'));
    const execImpl = jest.fn(execute);
    expect(() => runCommitChecks({ cwd, execImpl, env: { ...process.env, GIT_INDEX_FILE: index,
      GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.worktree', GIT_CONFIG_VALUE_0: '/wrong' } }))
      .toThrow(/Stage the intended full candidate.*normal git commit/);
    expect(execImpl.mock.calls.map(([, args]) => args)).toEqual([['rev-parse', '--git-path', 'index']]);
    expect(execImpl.mock.calls[0][2].env).not.toHaveProperty('GIT_CONFIG_COUNT');
    expect(seen).toEqual([]);
  });
  it('rejects a symlink at the canonical index path', () => {
    fs.renameSync(path.join(cwd, '.git/index'), path.join(cwd, '.git/real-index'));
    fs.symlinkSync('real-index', path.join(cwd, '.git/index'));
    expect(() => runCommitChecks({ cwd, execImpl: execute, env: { ...process.env, GIT_INDEX_FILE: '.git/index' } }))
      .toThrow(/unsafe GIT_INDEX_FILE/);
    expect(seen).toEqual([]);
  });
});
