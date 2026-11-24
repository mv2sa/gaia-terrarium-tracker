'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { pinnedSourceTree } = require('./helpers/release-reservation-v2-fixture');

const gitEnv = { PATH: '/usr/bin:/bin', LC_ALL: 'C', LANG: 'C', GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0', GIT_ATTR_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Marcos Santanna', GIT_AUTHOR_EMAIL: '2573094+mv2sa@users.noreply.github.com',
  GIT_COMMITTER_NAME: 'Marcos Santanna', GIT_COMMITTER_EMAIL: '2573094+mv2sa@users.noreply.github.com' };
let root, cwd;

function git(args, options = {}) {
  return execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, env: gitEnv, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], ...options
  }).trim();
}

function indexFile() { return path.resolve(cwd, git(['rev-parse', '--path-format=absolute', '--git-path', 'index'])); }
function snapshot(file) {
  const stat = fs.lstatSync(file), bytes = fs.readFileSync(file);
  return { bytes, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), dev: stat.dev, ino: stat.ino };
}
function driver() {
  return { text: args => git(args) };
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-v2-index-proof-'));
  cwd = path.join(root, 'repo');
  fs.mkdirSync(cwd, { mode: 0o700 });
  git(['init', '-q']);
  fs.writeFileSync(path.join(cwd, 'tracked.txt'), 'committed bytes\n', { mode: 0o600 });
  git(['add', 'tracked.txt']); git(['commit', '-qm', 'base']);
  fs.writeFileSync(path.join(cwd, 'tracked.txt'), 'staged bytes\n', { mode: 0o600 });
  git(['add', 'tracked.txt']);
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

test('accepts real write-tree index refresh only after exact staged, working, and tree equivalence', () => {
  const index = indexFile(), before = snapshot(index), privateIndexes = new Set();
  let refreshed = false, expectedTree;
  const execFileSyncImpl = (command, args, options) => {
    const privateIndex = options.env.GIT_INDEX_FILE;
    if (privateIndex) privateIndexes.add(privateIndex);
    if (!refreshed && privateIndex && args.includes('write-tree')) {
      refreshed = true;
      expectedTree = git(['write-tree']);
    }
    return execFileSync(command, args, options);
  };
  const result = pinnedSourceTree(driver(), { cwd, execFileSyncImpl });
  const after = snapshot(index);
  expect(refreshed).toBe(true);
  expect(privateIndexes.size).toBe(2);
  expect(result.tree).toBe(expectedTree);
  expect(after.sha256 !== before.sha256 || after.dev !== before.dev || after.ino !== before.ino).toBe(true);
});

test.each(['staged-bytes', 'staged-flags'])('rejects actual index drift in %s during private proof', drift => {
  const index = indexFile();
  let changed = false;
  const execFileSyncImpl = (command, args, options) => {
    if (!changed && options.env.GIT_INDEX_FILE && args.includes('write-tree')) {
      changed = true;
      if (drift === 'staged-bytes') {
        fs.writeFileSync(path.join(cwd, 'tracked.txt'), 'different staged bytes\n');
        git(['add', '--', 'tracked.txt']);
      } else {
        git(['update-index', '--assume-unchanged', '--', 'tracked.txt']);
      }
    }
    return execFileSync(command, args, options);
  };
  expect(() => pinnedSourceTree(driver(), { cwd, execFileSyncImpl })).toThrow(/staged view changed/);
  expect(changed).toBe(true);
  expect(fs.lstatSync(index).isFile()).toBe(true);
});

test('rejects ongoing index refresh after the two private views', () => {
  let captures = 0;
  const execFileSyncImpl = (command, args, options) => {
    if (options.env.GIT_INDEX_FILE && args.includes('write-tree')) {
      captures++;
      if (captures === 1) git(['write-tree']);
      else {
        const tracked = path.join(cwd, 'tracked.txt'), stat = fs.statSync(tracked);
        fs.utimesSync(tracked, stat.atime, new Date(stat.mtimeMs + 1000));
        git(['update-index', '--refresh']);
      }
    }
    return execFileSync(command, args, options);
  };
  expect(() => pinnedSourceTree(driver(), { cwd, execFileSyncImpl })).toThrow(/remained unstable/);
  expect(captures).toBe(2);
});

test('rejects a private index root whose trusted mode changes during a Git call', () => {
  let changed = false;
  const execFileSyncImpl = (command, args, options) => {
    if (!changed && options.env.GIT_INDEX_FILE) {
      changed = true;
      fs.chmodSync(path.dirname(options.env.GIT_INDEX_FILE), 0o755);
    }
    return execFileSync(command, args, options);
  };
  expect(() => pinnedSourceTree(driver(), { cwd, execFileSyncImpl })).toThrow(/index root is unsafe/i);
  expect(changed).toBe(true);
});

test('normal cache-stable capture does not write the real index', () => {
  const index = indexFile(), before = snapshot(index);
  const result = pinnedSourceTree(driver(), { cwd });
  const after = snapshot(index);
  expect(result.tree).toMatch(/^[a-f0-9]{40}$/);
  expect(after.sha256).toBe(before.sha256);
  expect(after.dev).toBe(before.dev);
  expect(after.ino).toBe(before.ino);
});

test('empty intent-to-add remains rejected by the original working-tree guard', () => {
  fs.writeFileSync(path.join(cwd, 'empty.txt'), '', { mode: 0o600 });
  git(['add', '-N', '--', 'empty.txt']);
  const index = indexFile(), before = snapshot(index);
  expect(() => pinnedSourceTree(driver(), { cwd })).toThrow();
  expect(snapshot(index)).toEqual(before);
});
