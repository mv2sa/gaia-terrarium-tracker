'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const { observeCommittedCandidate } = require('../scripts/local-ci/candidate-inputs');
const { receiptStore } = require('../scripts/local-ci/gate-receipt');
const { publishStatus } = require('../scripts/local-ci/publish-ci-status');
const { main } = require('../scripts/local-ci/cli');
const { seedPushReceipt } = require('./helpers/native-push-receipt');

const repo = 'mv2sa/gaia-terrarium-tracker';
const other = 'd'.repeat(40);
let cwd, head, base, receipt, store, command, pull, master, status, observe, posts, controller;
const git = (...args) => execFileSync('/usr/bin/git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.org',
  '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8' }).trim();
const run = () => publishStatus({ cwd, pr: '42', command, observe, signal: controller.signal });

beforeEach(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-status-'));
  git('init', '-q', '-b', 'topic');
  git('remote', 'add', 'origin', `https://github.com/${repo}.git`);
  git('commit', '--allow-empty', '-qm', 'base');
  base = git('rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/master', base);
  fs.writeFileSync(path.join(cwd, 'file'), 'candidate\n');
  git('add', 'file');
  git('commit', '-qm', 'candidate');
  head = git('rev-parse', 'HEAD');
  controller = new AbortController();
  observe = jest.fn(options => observeCommittedCandidate({ ...options,
    toolchain: () => ({ digest: 'tools' }), dependencies: () => 'deps', env: { PATH: '/usr/bin' } }));
  receipt = seedPushReceipt(cwd, observe({ cwd }));
  observe.mockClear();
  store = receiptStore(cwd);
  posts = [];
  status = null;
  pull = { number: 42, state: 'open', base: { ref: 'master', repo: { full_name: repo } },
    head: { sha: head, repo: { full_name: repo } } };
  master = { ref: 'refs/heads/master', object: { type: 'commit', sha: base } };
  command = {
    git: jest.fn(async () => `${head}\trefs/pull/42/head`),
    gh: jest.fn(async (args, { input }) => {
      const endpoint = args[5];
      if (endpoint === `repos/${repo}/pulls/42`) return JSON.stringify(pull);
      if (endpoint === `repos/${repo}/git/ref/heads/master`) return JSON.stringify(master);
      if (endpoint === `repos/${repo}/commits/${head}/status?per_page=100`) {
        return JSON.stringify({ sha: head, statuses: status ? [status] : [] });
      }
      if (args[4] !== 'POST') throw new Error('Unexpected endpoint');
      posts.push({ args, input });
      status = { ...JSON.parse(input), id: 123 };
      return JSON.stringify(status);
    })
  };
});
afterEach(() => fs.rmSync(cwd, { recursive: true, force: true }));

test('binds an identical-tree commit to the newly pushed SHA, confirms and deduplicates the sanitized status', async () => {
  git('commit', '--allow-empty', '-qm', 'new metadata');
  head = git('rev-parse', 'HEAD');
  pull.head.sha = head;
  expect(await run()).toContain(head);
  expect(await run()).toContain(head);
  expect(command.git).toHaveBeenCalledWith(['ls-remote', '--exit-code', '--refs', 'origin', 'refs/pull/42/head']);
  expect(posts).toEqual([{ args: ['api', '--hostname', 'github.com', '--method', 'POST',
    `repos/${repo}/statuses/${head}`, '--input', '-'], input: JSON.stringify({
    state: 'success', context: 'gaia/full-ci',
    description: `44/44 passed | run ${receipt.runId.slice(0, 8)} | base ${base.slice(0, 8)}`
  }) }]);
  expect(store.read()).toEqual(receipt);
  expect(fs.existsSync(path.join(store.directory, 'lock'))).toBe(false);
});

test.each([
  ['missing', () => store.invalidate()],
  ['expired', () => store.publish({ ...receipt, startedAt: Date.now() - 86400001 })],
  ['invalid run ID', () => store.publish({ ...receipt, runId: '/private/path' })],
  ['wrong boot', () => store.publish({ ...receipt, bootId: 'other' })],
  ['drifted tools', () => store.publish({ ...receipt, toolchainDigest: 'different' })],
  ['failed', () => store.publish({ ...receipt, status: 'failed' })],
  ['incomplete', () => store.publish({ ...receipt, commands: receipt.commands.slice(1) })],
  ['reordered', () => store.publish({ ...receipt, commands: receipt.commands.reverse() })],
  ['cleanup unknown', () => fs.unlinkSync(path.join(store.directory, 'run.json'))],
  ['dirty', () => fs.appendFileSync(path.join(cwd, 'file'), 'changed')],
  ['staged', () => { fs.appendFileSync(path.join(cwd, 'file'), 'changed'); git('add', 'file'); }],
  ['wrong push target', () => git('remote', 'set-url', '--push', 'origin', 'https://github.com/other/repo.git')],
  ['wrong base', () => { master.object.sha = other; }],
  ['closed PR', () => { pull.state = 'closed'; }],
  ['fork', () => { pull.head.repo.full_name = 'other/repo'; }],
  ['different head', () => { pull.head.sha = other; }],
  ['unpushed', () => command.git.mockResolvedValue('')],
  ['malformed response', () => command.gh.mockResolvedValue('not JSON')],
  ['permission denied', () => command.gh.mockRejectedValue(new Error('secret /private/path'))],
  ['interrupted', () => controller.abort()]
])('refuses %s without a POST or sensitive error', async (_label, change) => {
  change();
  await expect(run()).rejects.toThrow(/^gaia\/full-ci: [a-zA-Z0-9 ,:]+\.?$/);
  expect(posts).toEqual([]);
  expect(fs.existsSync(path.join(store.directory, 'lock'))).toBe(false);
});

test('does not reclaim or remove an existing lock', async () => {
  const unlock = store.lock();
  try {
    await expect(run()).rejects.toThrow(/lock/);
    expect(store.assertOwned().token).toBe(unlock.token);
    expect(command.gh).not.toHaveBeenCalled();
  } finally { unlock(); }
});

test('refuses a pushed commit whose actual tree is hidden by a Git replacement', async () => {
  const validated = head;
  head = git('commit-tree', `${base}^{tree}`, '-p', base, '-m', 'unvalidated tree');
  git('update-ref', 'HEAD', head);
  git('replace', head, validated);
  pull.head.sha = head;
  expect(observe({ cwd }).fingerprint).toBe(receipt.fingerprint);
  expect(git('--no-replace-objects', 'rev-parse', 'HEAD^{tree}')).not.toBe(receipt.candidateTree);
  await expect(run()).rejects.toThrow(/gaia\/full-ci/);
  expect(posts).toEqual([]);
});

test.each([
  ['remote base', () => { master.object.sha = other; }],
  ['local metadata', () => git('commit', '--allow-empty', '-qm', 'race')],
  ['receipt', () => store.invalidate()],
  ['dependencies', () => observe.mockImplementation(options => observeCommittedCandidate({ ...options,
    toolchain: () => ({ digest: 'tools' }), dependencies: () => 'changed', env: { PATH: '/usr/bin' } }))],
  ['working tree', () => fs.appendFileSync(path.join(cwd, 'file'), 'race')]
])('detects a late change to %s', async (_label, change) => {
  command.git.mockResolvedValueOnce(`${head}\trefs/pull/42/head`).mockImplementationOnce(async () => {
    change();
    return `${head}\trefs/pull/42/head`;
  });
  await expect(run()).rejects.toThrow(/changed/);
  expect(posts).toEqual([]);
});

test('an ambiguous write is reported without retry or raw transport errors', async () => {
  const original = command.gh.getMockImplementation();
  command.gh.mockImplementation(async (...args) => {
    const result = await original(...args);
    if (args[0][4] === 'POST') throw new Error('secret /private/path');
    return result;
  });
  await expect(run()).rejects.toThrow(/^gaia\/full-ci: publication unconfirmed; inspect the SHA status before retrying\.$/);
  expect(posts).toHaveLength(1);
});

test('CLI refuses extra arguments before any gate execution', async () => {
  const logger = { log: jest.fn(), error: jest.fn() }, exit = jest.fn(), gate = jest.fn();
  await main({ cwd, argv: ['publish-status', '--pr', '42', '--force'], logger, exit, ensureFullGateImpl: gate });
  expect(exit).toHaveBeenCalledWith(1);
  expect(gate).not.toHaveBeenCalled();
});
