'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const {
  PUBLIC_ROOT_ANCESTOR,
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
function fixture({ seedAnchor = true, unrelated = false, revisionOverride, duplicate = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-source-test-')); roots.push(root);
  git(root, ['init', '-q']); git(root, ['config', 'user.email', 'test@example.com']); git(root, ['config', 'user.name', 'Test']);
  if (seedAnchor) {
    const pack = execFileSync('git', ['pack-objects', '--stdout', '--revs'], {
      cwd: path.resolve(__dirname, '..'), input: `${PUBLIC_ROOT_ANCESTOR}\n`, maxBuffer: 100 * 1024 * 1024
    });
    execFileSync('git', ['index-pack', '--stdin'], { cwd: root, input: pack });
    if (!unrelated) git(root, ['checkout', '-q', '--detach', PUBLIC_ROOT_ANCESTOR]);
  }
  fs.mkdirSync(path.join(root, 'scripts/release-ci'), { recursive: true });
  fs.writeFileSync(path.join(root, 'Dockerfile'), 'FROM scratch\n'); fs.writeFileSync(path.join(root, '.dockerignore'), 'x\n');
  fs.writeFileSync(path.join(root, 'scripts/release-ci/command-manifest.js'), 'module.exports={}\n');
  git(root, ['add', '.']); git(root, ['commit', '-q', '-m', 'implementation']);
  const revision = git(root, ['rev-parse', 'HEAD']).trim();
  const entry = { version: '9.9.9', revision: revisionOverride || revision, reserved_at: '2026-08-18T00:00:00.000Z', reserved_by: 'test' };
  fs.writeFileSync(path.join(root, 'release-ledger.jsonl'), `${JSON.stringify(entry)}\n`.repeat(duplicate ? 2 : 1));
  git(root, ['add', 'release-ledger.jsonl']); git(root, ['commit', '-q', '-m', 'reserve']);
  return { root, revision };
}

function expectNoWorktree(root) {
  expect(git(root, ['worktree', 'list', '--porcelain']).match(/^worktree /gm)).toHaveLength(1);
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
  expect(spawnSync('git', ['cat-file', '-e', 'c72cc6bbcd2f630d73250533f44490440df41b71^{commit}'], { cwd: root }).status).not.toBe(0);
  const result = prepareReleaseSource({ repoRoot: root, version: '9.9.9' });
  expect(result.revision).toBe(revision); expect(result.reservation_revision).not.toBe(revision);
  expect(git(result.worktree, ['rev-parse', 'HEAD']).trim()).toBe(revision);
  cleanupReleaseSource({ repoRoot: root, worktree: result.worktree });
  expect(fs.existsSync(result.worktree)).toBe(false);
  expectNoWorktree(root);
});

test('rejects dirty reservation checkout', () => {
  const { root } = fixture(); fs.writeFileSync(path.join(root, 'stray'), 'x');
  expect(() => prepareReleaseSource({ repoRoot: root, version: '9.9.9' })).toThrow('clean');
  expectNoWorktree(root);
});

test.each([
  ['unrelated root', { unrelated: true }],
  ['missing anchor', { seedAnchor: false }],
  ['non-existent revision', { revisionOverride: 'f'.repeat(40) }],
  ['duplicate version', { duplicate: true }]
])('rejects %s without leaking a worktree', (_label, options) => {
  const { root } = fixture(options);
  expect(() => prepareReleaseSource({ repoRoot: root, version: '9.9.9' })).toThrow();
  expectNoWorktree(root);
});

test('rejects a working ledger that differs from its committed copy', () => {
  const { root } = fixture();
  fs.appendFileSync(path.join(root, 'release-ledger.jsonl'), '\n');
  git(root, ['update-index', '--assume-unchanged', 'release-ledger.jsonl']);
  expect(() => prepareReleaseSource({ repoRoot: root, version: '9.9.9' })).toThrow('must match');
  expectNoWorktree(root);
});

test('quarantine leaves no worktree', () => {
  const { root } = fixture();
  expect(() => prepareReleaseSource({ repoRoot: root, version: '2.1.0' })).toThrow('quarantined');
  expectNoWorktree(root);
});

test('CLI parsing and sanitized errors', () => {
  expect(parseArgs(['--prepare', '1.0.0'])).toEqual({ action: 'prepare', value: '1.0.0' });
  expect(() => parseArgs([])).toThrow('Usage');
  const io = { stdout: { write: jest.fn() }, stderr: { write: jest.fn() } };
  expect(main([], io)).toBe(1); expect(io.stderr.write).toHaveBeenCalledWith(expect.stringContaining('Usage'));
});
