'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { argumentsToRoots, inspect } = require('../scripts/inspect-flake-queue');

const script = path.resolve(__dirname, '../scripts/inspect-flake-queue.js');
const id = 'a'.repeat(64);
let dir, root;
const git = (cwd, ...args) => execFileSync('/usr/bin/git', [
  '-c', 'core.hooksPath=/dev/null', ...args.slice(0, 1),
  ...(args[0] === 'init' ? ['--template='] : []), ...args.slice(1)
], {
  cwd, stdio: 'ignore', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', HOME: dir,
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' }
});
function run(n, status, extra = {}) {
  return { runId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    candidateTree: 'b'.repeat(40), comparisonBase: 'c'.repeat(40), sourceDigest: '1'.repeat(64),
    dependencyDigest: '2'.repeat(64), policyDigest: '3'.repeat(64), toolchainDigest: '4'.repeat(64),
    environmentDigest: '5'.repeat(64), startedAt: n, endedAt: n, outcome: status,
    commands: [{ id: 'test', status: 'failed' }], jest: { seed: '42', observed: 1, omitted: 0,
      omittedFailures: 0, omittedWatchedPasses: 0, cases: [{ id, file: 'tests/example.test.js', status }] }, ...extra };
}
function history(runs, checkout = root) {
  const store = path.join(checkout, '.git/gate-recurrence-v1');
  fs.mkdirSync(store, { mode: 0o700 });
  fs.writeFileSync(path.join(store, 'history.json'), JSON.stringify({ version: 1, runs }), { mode: 0o600 });
  return store;
}
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flake-view-test-'));
  root = path.join(dir, 'repo');
  fs.mkdirSync(root, { mode: 0o700 });
  git(root, 'init', '-q');
  fs.chmodSync(path.join(root, '.git'), 0o700);
  git(root, 'commit', '--allow-empty', '-qm', 'fixture');
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

test('fixture Git ignores ambient repository, index, config and template redirection', () => {
  const target = path.join(dir, 'target');
  const linked = path.join(dir, 'target-linked');
  const index = path.join(dir, 'fake-index');
  const template = path.join(dir, 'template');
  const hooks = path.join(dir, 'hooks');
  const canary = path.join(dir, 'hook-ran');
  fs.mkdirSync(target);
  fs.mkdirSync(path.join(template, 'hooks'), { recursive: true });
  fs.mkdirSync(hooks);
  const hook = `#!/bin/sh\nprintf ran > '${canary}'\n`;
  fs.writeFileSync(path.join(template, 'hooks', 'pre-commit'), hook, { mode: 0o700 });
  fs.writeFileSync(path.join(hooks, 'pre-commit'), hook, { mode: 0o700 });
  fs.writeFileSync(index, 'synthetic index sentinel');
  const head = fs.readFileSync(path.join(root, '.git', 'HEAD'), 'utf8');
  const ref = path.join(root, '.git', head.trim().slice('ref: '.length));
  const beforeRef = fs.readFileSync(ref);
  const beforeIndex = fs.readFileSync(index);
  const overrides = {
    GIT_DIR: path.join(root, '.git'), GIT_WORK_TREE: root, GIT_INDEX_FILE: index,
    GIT_TEMPLATE_DIR: template, GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: hooks
  };
  const previous = Object.fromEntries(Object.keys(overrides).map(key => [key, process.env[key]]));
  try {
    Object.assign(process.env, overrides);
    git(target, 'init', '-q');
    fs.writeFileSync(path.join(target, 'fixture.txt'), 'fixture');
    git(target, 'add', 'fixture.txt');
    git(target, 'commit', '-qm', 'target');
    git(target, 'worktree', 'add', '--detach', linked);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  expect(fs.existsSync(path.join(target, '.git'))).toBe(true);
  expect(fs.readFileSync(path.join(linked, 'fixture.txt'), 'utf8')).toBe('fixture');
  expect(fs.readFileSync(ref)).toEqual(beforeRef);
  expect(fs.readFileSync(index)).toEqual(beforeIndex);
  expect(fs.existsSync(canary)).toBe(false);
  expect(fs.existsSync(path.join(target, '.git', 'hooks', 'pre-commit'))).toBe(false);
});

test('groups linked worktrees once and preserves canonical binding classification without writes', () => {
  const linked = path.join(dir, 'linked');
  git(root, 'worktree', 'add', '--detach', linked);
  const store = history([run(1, 'failed'), run(2, 'passed', { toolchainDigest: 'f'.repeat(64) })]);
  const before = fs.readFileSync(path.join(store, 'history.json'), 'utf8');
  const result = inspect([root, linked]);
  expect(result).toMatchObject({ authority: false, scopes: [{ aliases: [linked], status: 'observed',
    cases: [{ firstRetainedFailure: run(1, 'failed').runId, passFailSuspicion: false,
      latestRetained: { runId: run(2, 'passed').runId, status: 'passed' } }] }] });
  expect(result.scopes[0].repeatedCommands).toHaveLength(1);
  expect(fs.readFileSync(path.join(store, 'history.json'), 'utf8')).toBe(before);
  fs.writeFileSync(path.join(store, 'history.json'), JSON.stringify({ version: 1, runs: [run(1, 'failed'), run(2, 'passed')] }));
  expect(inspect([root]).scopes[0].cases[0].passFailSuspicion).toBe(true);
});

test('discloses unavailable, absent and truncated evidence', () => {
  expect(inspect([root, path.join(dir, 'missing')]).scopes.map(row => row.status)).toEqual(['no-history', 'unavailable']);
  expect(fs.existsSync(path.join(root, '.git/gate-recurrence-v1'))).toBe(false);
  const cases = Array.from({ length: 25 }, (_, i) => ({ id: i.toString(16).padStart(64, '0'),
    file: 'tests/example.test.js', status: 'failed' }));
  const store = history([run(1, 'failed', { jest: { seed: '42', observed: 27, omitted: 2,
    omittedFailures: 0, omittedWatchedPasses: 0, cases } })]);
  expect(inspect([root]).scopes[0]).toMatchObject({ omittedCases: 5, coverage: { omitted: 2, jestPartialRuns: 1 } });
  fs.writeFileSync(path.join(store, 'history.json'), '{"secret":"DO_NOT_LEAK"}');
  expect(inspect([root]).scopes[0].status).toBe('unavailable');
});

test.each(['EACCES', 'EPERM', 'EIO', 'ESTALE'])('keeps other scopes visible when a root reports %s', code => {
  const inaccessible = path.join(dir, 'inaccessible');
  const original = fs.realpathSync;
  const spy = jest.spyOn(fs, 'realpathSync').mockImplementation((value, ...args) => {
    if (value === inaccessible) throw Object.assign(new Error('private detail'), { code });
    return original(value, ...args);
  });
  try {
    expect(inspect([inaccessible, root]).scopes.map(scope => scope.status)).toEqual(['unavailable', 'no-history']);
  } finally {
    spy.mockRestore();
  }
});

test('independent repositories with the same case identity remain separate scopes', () => {
  const other = path.join(dir, 'other');
  fs.mkdirSync(other, { mode: 0o700 });
  git(other, 'init', '-q');
  fs.chmodSync(path.join(other, '.git'), 0o700);
  git(other, 'commit', '--allow-empty', '-qm', 'fixture');
  history([run(1, 'failed')]);
  history([run(2, 'failed')], other);
  const result = inspect([root, other]);
  expect(result.scopes).toHaveLength(2);
  expect(result.scopes.map(scope => [scope.checkout, scope.status, scope.cases[0].id,
    scope.cases[0].firstRetainedFailure])).toEqual([
    [root, 'observed', id, run(1, 'failed').runId],
    [other, 'observed', id, run(2, 'failed').runId]
  ]);
});

test('trim-sensitive Git common directory is unavailable without hiding another scope', () => {
  const sensitive = path.join(dir, 'repo ');
  fs.mkdirSync(sensitive, { mode: 0o700 });
  git(sensitive, 'init', '-q', '--separate-git-dir', path.join(dir, 'gitdir '));
  git(sensitive, 'commit', '--allow-empty', '-qm', 'fixture');
  jest.isolateModules(() => {
    const recurrence = require('../scripts/local-ci/gate-recurrence');
    const read = jest.spyOn(recurrence, 'readGateRecurrence').mockReturnValue({ status: 'no-history' });
    try {
      const { inspect: inspectWithReader } = require('../scripts/inspect-flake-queue');
      expect(inspectWithReader([sensitive, root]).scopes.map(scope => [scope.checkout, scope.status])).toEqual([
        [sensitive, 'unavailable'], [root, 'no-history']
      ]);
      expect(read.mock.calls).toEqual([[{ cwd: root }]]);
    } finally { read.mockRestore(); }
  });
});

test('rejects malformed roots and arguments, and CLI emits one sanitized JSON document', () => {
  expect(() => argumentsToRoots(['--checkout', root, '--checkout', root])).toThrow();
  expect(() => argumentsToRoots(['--checkout', 'relative'])).toThrow();
  expect(() => argumentsToRoots(Array(17).fill(['--checkout', root]).flat())).toThrow();
  expect(() => argumentsToRoots(['--wrong', root])).toThrow();
  expect(() => inspect([path.join(root, '.git')])).toThrow();
  const link = path.join(dir, 'alias');
  fs.symlinkSync(root, link);
  expect(() => inspect([link])).toThrow();
  const good = spawnSync(process.execPath, [script, '--checkout', root], { encoding: 'utf8' });
  expect(good.status).toBe(0);
  expect(JSON.parse(good.stdout).scopes[0].status).toBe('no-history');
  expect(good.stderr).toBe('');
  const bad = spawnSync(process.execPath, [script, '--checkout', 'DO_NOT_LEAK'], { encoding: 'utf8' });
  expect(bad.status).toBe(2);
  expect(bad.stdout).toBe('');
  expect(bad.stderr).not.toContain('DO_NOT_LEAK');
  const help = spawnSync(process.execPath, [script, '--help'], { encoding: 'utf8' });
  expect(help.status).toBe(0);
  expect(help.stdout).toContain('Usage:');
});
