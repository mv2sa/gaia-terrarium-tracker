'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createSourceJournal } = require('../scripts/delivery/source-journal');
const { reconcileSourceOperation, exactMergeIdentity } = require('../scripts/delivery/source-reconcile');
const pin = { repo: 'owner/repo', head: 'a'.repeat(40), tree: 'b'.repeat(40), branch: 'feature', base: 'master', baseOid: 'c'.repeat(40) };
const merged = 'd'.repeat(40);
const pull = { number: 7, merged: true, state: 'closed', merge_commit_sha: merged,
  head: { sha: pin.head, ref: pin.branch, repo: { full_name: pin.repo } },
  base: { sha: 'e'.repeat(40), ref: pin.base, repo: { full_name: pin.repo } } };
const commit = { sha: merged, tree: { sha: pin.tree }, parents: [{ sha: pin.baseOid }] };
let root, journal, handle;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'reconcile-test-'));
  journal = createSourceJournal({ commonDir: root });
  handle = journal.begin('merge', pin, 7, 'request-1', {
    runId: 'run-1', fingerprint: 'fingerprint-1', candidateTree: pin.tree, comparisonBase: pin.baseOid
  }); handle.intent(); handle.close();
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
const remote = async ({ method, endpoint }) => {
  expect(method).toBe('GET');
  if (endpoint.includes('/pulls/')) return pull;
  if (endpoint.includes('/git/commits/')) return commit;
  if (endpoint.includes('/git/ref/heads/master')) return { object: { sha: 'f'.repeat(40) } };
  throw new Error('deleted source ref');
};
const reconcile = reader => reconcileSourceOperation({ journal, operationId: handle.operationId, readRemote: reader || remote });
test('lost response historical exact merge survives deleted source ref and base advancement', async () => {
  expect(await reconcile()).toMatchObject({ effect: 'verified', observation: 'historical-verified',
    mergedCommit: merged, mergedTree: pin.tree, parent: pin.baseOid, currentBaseMatches: false,
    releaseHandoffBlocked: true, authority: false });
});
test('read-only reconciliation performs zero filesystem mutations', async () => {
  const disk = Object.create(fs);
  for (const method of ['writeFileSync', 'writeSync', 'mkdirSync', 'renameSync', 'unlinkSync', 'rmdirSync', 'fsyncSync', 'chmodSync']) {
    disk[method] = jest.fn(() => { throw new Error('unexpected write'); });
  }
  const readonly = createSourceJournal({ commonDir: root, fsImpl: disk });
  expect((await reconcileSourceOperation({ journal: readonly, operationId: handle.operationId, readRemote: remote })).effect).toBe('verified');
  readonly.status();
  for (const method of ['writeFileSync', 'writeSync', 'mkdirSync', 'renameSync', 'unlinkSync', 'rmdirSync', 'fsyncSync', 'chmodSync']) expect(disk[method]).not.toHaveBeenCalled();
});
test.each([403, 404, 500])('HTTP %s is unknown, never rejected', async status => {
  expect(await reconcile(async () => { throw Object.assign(new Error('private'), { status }); }))
    .toMatchObject({ effect: 'unknown', observation: 'inconclusive', authority: false });
});
test.each(['head', 'tree', 'parent', 'multiple-parents', 'merged-sha'])('wrong %s conflicts and cannot hand off', async field => {
  const alteredPull = JSON.parse(JSON.stringify(pull)), alteredCommit = JSON.parse(JSON.stringify(commit));
  if (field === 'head') alteredPull.head.sha = merged;
  if (field === 'tree') alteredCommit.tree.sha = merged;
  if (field === 'parent') alteredCommit.parents[0].sha = merged;
  if (field === 'multiple-parents') alteredCommit.parents.push({ sha: pin.head });
  if (field === 'merged-sha') alteredCommit.sha = pin.head;
  expect(exactMergeIdentity(pin, alteredPull, alteredCommit)).toBe(false);
  expect(await reconcile(async request => request.endpoint.includes('/pulls/') ? alteredPull : alteredCommit))
    .toMatchObject({ effect: 'unknown', observation: 'conflicting', releaseHandoffBlocked: true });
});
test('unmerged/closed pull never proves rejected effect', async () => {
  expect(await reconcile(async () => ({ ...pull, merged: false }))).toMatchObject({ effect: 'unknown', observation: 'inconclusive' });
});
test('merge remains historical verified when current base read is unavailable', async () => {
  expect(await reconcile(async request => {
    if (request.endpoint.includes('/git/ref/')) throw new Error('404');
    return remote(request);
  })).toMatchObject({ effect: 'verified', currentBaseMatches: false, releaseHandoffBlocked: true });
});
test.each(['push', 'pr'])('%s desired state does not claim request attribution', async kind => {
  const operation = { ...journal.read(handle.operationId), kind };
  const result = await reconcileSourceOperation({ journal: { read: () => operation }, operationId: operation.operationId,
    readRemote: kind === 'push' ? async () => ({ object: { sha: pin.head } }) : remote });
  expect(result).toMatchObject({ effect: 'unknown', observation: 'desired-state-observed', attribution: 'unproven', authority: false });
});
test.each([[[]], [[pull, pull]], [Array(100).fill(pull)]])('bounded PR discovery is conservative', async pulls => {
  const operation = { ...journal.read(handle.operationId), kind: 'pr', number: null };
  const result = await reconcileSourceOperation({ journal: { read: () => operation }, operationId: operation.operationId, readRemote: async () => pulls });
  expect(result.effect).toBe('unknown'); expect(result.observation).not.toBe('desired-state-observed');
});
test('PR discovery recovers remote identity without response', async () => {
  const operation = { ...journal.read(handle.operationId), kind: 'pr', number: null };
  const result = await reconcileSourceOperation({ journal: { read: () => operation }, operationId: operation.operationId,
    readRemote: async request => request.endpoint.includes('?') ? [pull] : pull });
  expect(result).toMatchObject({ number: 7, observation: 'desired-state-observed', effect: 'unknown' });
});
test('external history reconciles read-only from main checkout after feature worktree deletion', async () => {
  const main = path.join(root, 'main'), worktree = path.join(root, 'feature'), external = path.join(root, 'external');
  fs.mkdirSync(main, { mode: 0o700 });
  const git = args => execFileSync('/usr/bin/git', args, { cwd: main, stdio: 'pipe' });
  git(['init']); fs.chmodSync(path.join(main, '.git'), 0o700);
  git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'fixture']);
  git(['worktree', 'add', '-b', 'feature', worktree]);
  const worker = createSourceJournal({ cwd: worktree, stateDir: external });
  const operation = worker.begin('merge', pin, 7, 'external-request', {
    runId: 'external-run', fingerprint: 'external-fingerprint', candidateTree: pin.tree, comparisonBase: pin.baseOid
  });
  operation.intent(); operation.finish('verified'); operation.close();
  git(['worktree', 'remove', worktree]); git(['branch', '-D', 'feature']);
  const disk = Object.create(fs);
  const mutations = ['writeFileSync', 'writeSync', 'mkdirSync', 'renameSync', 'unlinkSync', 'rmdirSync', 'fsyncSync', 'chmodSync'];
  mutations.forEach(method => { disk[method] = jest.fn(() => { throw new Error('unexpected mutation'); }); });
  const fresh = createSourceJournal({ cwd: main, fsImpl: disk });
  expect(fresh.read(operation.operationId).outcome).toBe('verified');
  expect(fresh.status()).toEqual([expect.objectContaining({ operationId: operation.operationId, cleanupState: 'released' })]);
  expect(await reconcileSourceOperation({ journal: fresh, operationId: operation.operationId, readRemote: remote }))
    .toMatchObject({ effect: 'verified', observation: 'historical-verified', authority: false });
  expect(() => fresh.read('f'.repeat(32))).toThrow();
  mutations.forEach(method => expect(disk[method]).not.toHaveBeenCalled());
});
