'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const {
  OPTION_C_ANCESTOR,
  oneReservation,
  verifyDetachedWorktree,
  prepareReleaseSource,
  cleanupReleaseSource,
  verifyImageMetadata
} = require('../scripts/release-ci/release-source');
const { parseArgs, main } = require('../scripts/release-ci/release-source-cli');

const roots = [];
afterEach(() => roots.splice(0).forEach(root => fs.rmSync(root, { recursive: true, force: true })));

function git(root, args) { return execFileSync('git', args, { cwd: root, encoding: 'utf8' }); }
function cleanGitEnv() {
  const env = { ...process.env };
  delete env.GIT_DIR; delete env.GIT_WORK_TREE; delete env.GIT_INDEX_FILE;
  return env;
}
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-source-test-')); roots.push(root);
  git(root, ['init', '-q']); git(root, ['config', 'user.email', 'test@example.com']); git(root, ['config', 'user.name', 'Test']);
  fs.mkdirSync(path.join(root, 'scripts/release-ci'), { recursive: true });
  fs.writeFileSync(path.join(root, 'Dockerfile'), 'FROM scratch\n'); fs.writeFileSync(path.join(root, '.dockerignore'), 'x\n');
  fs.writeFileSync(path.join(root, 'scripts/release-ci/command-manifest.js'), 'module.exports={}\n');
  fs.writeFileSync(path.join(root, 'base'), OPTION_C_ANCESTOR); git(root, ['add', '.']); git(root, ['commit', '-q', '-m', 'implementation']);
  const revision = git(root, ['rev-parse', 'HEAD']).trim();
  const entry = { version: '9.9.9', revision, reserved_at: '2026-08-18T00:00:00.000Z', reserved_by: 'test' };
  fs.writeFileSync(path.join(root, 'release-ledger.jsonl'), `${JSON.stringify(entry)}\n`); git(root, ['add', 'release-ledger.jsonl']); git(root, ['commit', '-q', '-m', 'reserve']);
  return { root, revision };
}

test('requires exactly one reservation', () => {
  expect(() => oneReservation([], '1.0.0')).toThrow('exactly one');
  expect(oneReservation([{ version: '1.0.0', revision: 'x' }], '1.0.0').revision).toBe('x');
});

test.each(['2.1.0', '2.1.1', '2.1.2', '2.1.3', '2.1.4', '2.1.5', '2.1.6', '2.1.7', '2.1.8', '2.1.9', '2.1.10', '2.1.11'])('refuses quarantined release source preparation for %s', version => {
  expect(() => prepareReleaseSource({ version })).toThrow(`Release ${version} is quarantined`);
});

test('rejects dirty detached worktrees and metadata mismatch', () => {
  const exec = (_command, args) => {
    if (args[0] === 'rev-parse' && args[1] === 'HEAD') return 'a'.repeat(40) + '\n';
    if (args[0] === 'status') return '?? stray\n';
    return '';
  };
  expect(() => verifyDetachedWorktree('/tmp/x', 'a'.repeat(40), exec)).toThrow('clean');
  expect(() => verifyImageMetadata({ metadata: { version: 'x', revision: 'y', appDataFormatVersion: 2 }, version: 'z', revision: 'y' })).toThrow('metadata');
  expect(verifyImageMetadata({ metadata: { version: 'x', revision: 'y', appDataFormatVersion: 2 }, version: 'x', revision: 'y' })).toBe(true);
});

test('prepares a clean detached source and cleans it up', () => {
  const { root, revision } = fixture();
  const exec = (command, args, options = {}) => {
    if (command === 'git' && args[0] === 'merge-base' && args[2] === OPTION_C_ANCESTOR) return '';
    return execFileSync(command, args, { encoding: 'utf8', ...options, env: cleanGitEnv() });
  };
  const result = prepareReleaseSource({ repoRoot: root, version: '9.9.9', exec });
  expect(result.revision).toBe(revision); expect(result.reservation_revision).not.toBe(revision);
  expect(git(result.worktree, ['rev-parse', 'HEAD']).trim()).toBe(revision);
  cleanupReleaseSource({ repoRoot: root, worktree: result.worktree });
  expect(fs.existsSync(result.worktree)).toBe(false);
});

test('rejects dirty reservation checkout', () => {
  const { root } = fixture(); fs.writeFileSync(path.join(root, 'stray'), 'x');
  expect(() => prepareReleaseSource({ repoRoot: root, version: '9.9.9' })).toThrow('clean');
});

test('CLI parsing and sanitized errors', () => {
  expect(parseArgs(['--prepare', '1.0.0'])).toEqual({ action: 'prepare', value: '1.0.0' });
  expect(() => parseArgs([])).toThrow('Usage');
  const io = { stdout: { write: jest.fn() }, stderr: { write: jest.fn() } };
  expect(main([], io)).toBe(1); expect(io.stderr.write).toHaveBeenCalledWith(expect.stringContaining('Usage'));
});
