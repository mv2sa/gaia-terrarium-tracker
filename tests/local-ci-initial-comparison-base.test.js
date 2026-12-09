'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { INITIAL_COMPARISON_MODE, resolveComparisonBase, resolveInitialPushContext } = require('../scripts/local-ci/initial-comparison-base');
const { reusableReceipt } = require('../scripts/local-ci/gate-receipt');
const { checkBaselineFrozen } = require('../scripts/check-baseline-frozen');

let cwd, contract, binding, head, tree, git;
beforeEach(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'initial-base-test-'));
  git = (dir, args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' } });
  git(cwd, ['init', '-q']);
  const writeTree = text => {
    fs.writeFileSync(path.join(cwd, 'source'), text);
    git(cwd, ['add', 'source']);
    return git(cwd, ['write-tree']).trim();
  };
  const commit = (treeId, parent) => git(cwd, ['commit-tree', treeId, ...(parent ? ['-p', parent] : []), '-m', 'fixture']).trim();
  const root = commit(writeTree('root'));
  const baselineTree = writeTree('baseline');
  const baseline = commit(baselineTree, root);
  tree = writeTree('candidate');
  head = commit(tree, baseline);
  git(cwd, ['update-ref', 'refs/heads/master', head]);
  contract = { version: 1, mode: INITIAL_COMPARISON_MODE, syntheticRoot: root, mechanicalBaseline: baseline, mechanicalBaselineTree: baselineTree };
  binding = { ...contract, sourcePin: 'a'.repeat(40), evidenceDigest: 'b'.repeat(64) };
  fs.mkdirSync(path.join(cwd, '.git', 'public-source-launch'), { mode: 0o700 });
  fs.writeFileSync(path.join(cwd, '.git', 'public-source-launch', 'initial-comparison-base.json'), JSON.stringify(binding), { mode: 0o600 });
});
afterEach(() => fs.rmSync(cwd, { recursive: true, force: true }));

function resolve(overrides = {}) {
  return resolveComparisonBase({ cwd, head, candidateTree: tree, gitImpl: git, contract, ...overrides });
}
function writeBinding(value) {
  fs.writeFileSync(path.join(cwd, '.git', 'public-source-launch', 'initial-comparison-base.json'), JSON.stringify(value));
}

test('binds the baseline and restricts initial pushes to creation of master', () => {
  const result = resolve();
  expect(result.comparisonBase).toBe(contract.mechanicalBaseline);
  expect(result.binding).toEqual({ mode: INITIAL_COMPARISON_MODE, digest: expect.stringMatching(/^[a-f0-9]{64}$/) });
  const commits = [{ commit: head, remoteRef: 'refs/heads/master', remoteOid: '0'.repeat(40) }];
  expect(resolveInitialPushContext({ cwd, commits, gitImpl: git, contract })).toEqual([{
    commit: head, base: contract.mechanicalBaseline, comparisonBase: contract.mechanicalBaseline,
    remoteRef: 'refs/heads/master', comparisonBaseBinding: result.binding
  }]);
  expect(() => resolveInitialPushContext({ cwd, commits: [{ ...commits[0], remoteOid: 'a'.repeat(40) }], gitImpl: git, contract })).toThrow();
  expect(() => resolveInitialPushContext({ cwd, commits: [{ ...commits[0], remoteRef: 'refs/heads/other' }], gitImpl: git, contract })).toThrow();
});

test.each(['syntheticRoot', 'mechanicalBaseline', 'mechanicalBaselineTree'])('rejects a mismatched %s', key => {
  writeBinding({ ...binding, [key]: 'f'.repeat(40) });
  expect(resolve).toThrow('no valid initial migration comparison binding');
});

test('rejects missing, exposed and symlinked binding files', () => {
  const file = path.join(cwd, '.git', 'public-source-launch', 'initial-comparison-base.json');
  fs.chmodSync(file, 0o644);
  expect(resolve).toThrow();
  fs.unlinkSync(file);
  expect(resolve).toThrow();
  fs.symlinkSync('missing', file);
  expect(resolve).toThrow();
});

test('rejects wrong root and self-comparison by commit or tree', () => {
  expect(() => resolve({ contract: { ...contract, syntheticRoot: 'f'.repeat(40) } })).toThrow();
  expect(() => resolve({ head: contract.mechanicalBaseline })).toThrow();
  expect(() => resolve({ candidateTree: contract.mechanicalBaselineTree })).toThrow();
});

test.each([
  'refs/heads/origin/master',
  'refs/tags/origin/master',
  'refs/heads/refs/remotes/origin/master',
  'refs/tags/refs/remotes/origin/master'
])('does not accept DWIM lookalike ref %s', async ref => {
  git(cwd, ['update-ref', ref, head]);
  fs.unlinkSync(path.join(cwd, '.git', 'public-source-launch', 'initial-comparison-base.json'));
  expect(resolve).toThrow('no valid initial migration comparison binding');
  const { runPrePush } = require('../scripts/local-ci/pre-push');
  await expect(runPrePush({ cwd, input: `refs/heads/master ${head} refs/heads/master ${'0'.repeat(40)}\n`,
    captureCandidateImpl: () => ({ candidateTree: tree }) })).rejects.toThrow('no valid initial migration comparison binding');
});

test('rejects hard-linked and malformed binding records', () => {
  const file = path.join(cwd, '.git', 'public-source-launch', 'initial-comparison-base.json');
  const link = path.join(cwd, '.git', 'binding-link');
  fs.linkSync(file, link);
  expect(resolve).toThrow();
  fs.unlinkSync(link);
  writeBinding({ ...binding, extra: true });
  expect(resolve).toThrow();
  fs.writeFileSync(file, '{');
  expect(resolve).toThrow();
});

test('rejects exposed and symlinked binding directories', () => {
  const directory = path.join(cwd, '.git', 'public-source-launch');
  fs.chmodSync(directory, 0o755);
  expect(resolve).toThrow();
  fs.chmodSync(directory, 0o700);
  fs.renameSync(directory, `${directory}-actual`);
  fs.symlinkSync(`${directory}-actual`, directory);
  expect(resolve).toThrow();
});

test.each(['f'.repeat(40), 'not-a-ref'])('rejects invalid loose tracking ref %s', content => {
  const ref = path.join(cwd, '.git', 'refs', 'remotes', 'origin', 'master');
  fs.mkdirSync(path.dirname(ref), { recursive: true });
  fs.writeFileSync(ref, `${content}\n`);
  expect(resolve).toThrow('no valid initial migration comparison binding');
});

test('rejects multiple roots and an unrelated outgoing commit', () => {
  const other = git(cwd, ['commit-tree', tree, '-m', 'orphan']).trim();
  const merge = git(cwd, ['commit-tree', tree, '-p', head, '-p', other, '-m', 'merge']).trim();
  expect(() => resolve({ head: merge })).toThrow();
  expect(() => resolve({ head: other })).toThrow();
});

test('refuses initial mode when any replacement ref exists on baseline or outgoing commit', async () => {
  const baselineReplacement = git(cwd, ['commit-tree', tree, '-m', 'baseline-replacement']).trim();
  git(cwd, ['replace', contract.mechanicalBaseline, baselineReplacement]);
  expect(resolve).toThrow('no valid initial migration comparison binding');
  git(cwd, ['replace', '-d', contract.mechanicalBaseline]);

  fs.writeFileSync(path.join(cwd, 'source'), 'forged-replacement-tree');
  git(cwd, ['add', 'source']);
  const forgedTree = git(cwd, ['write-tree']).trim();
  const forgedCommit = git(cwd, ['commit-tree', forgedTree, '-p', contract.mechanicalBaseline, '-m', 'forged']).trim();
  git(cwd, ['replace', head, forgedCommit]);
  expect(resolve).toThrow('no valid initial migration comparison binding');
  const original = jest.requireActual('../scripts/local-ci/initial-comparison-base');
  let runPrePush;
  jest.isolateModules(() => {
    jest.doMock('../scripts/local-ci/initial-comparison-base', () => ({ ...original,
      resolveInitialPushContext: options => original.resolveInitialPushContext({ ...options, contract }) }));
    ({ runPrePush } = require('../scripts/local-ci/pre-push'));
  });
  jest.dontMock('../scripts/local-ci/initial-comparison-base');
  await expect(runPrePush({
    cwd,
    input: `refs/heads/master ${head} refs/heads/master ${'0'.repeat(40)}\n`,
    captureCandidateImpl: () => ({ head, candidateTree: forgedTree, comparisonBase: contract.mechanicalBaseline }),
    contextChecksImpl: () => ({ ok: true }),
    ensureFullGateImpl: async () => ({ success: true, candidateTree: forgedTree })
  })).rejects.toThrow('no valid initial migration comparison binding');
});

test('pre-push rejects stale tracking and binding disagreement', async () => {
  const original = jest.requireActual('../scripts/local-ci/initial-comparison-base');
  let runPrePush;
  jest.isolateModules(() => {
    jest.doMock('../scripts/local-ci/initial-comparison-base', () => ({ ...original,
      resolveInitialPushContext: options => original.resolveInitialPushContext({ ...options, contract }) }));
    ({ runPrePush } = require('../scripts/local-ci/pre-push'));
  });
  jest.dontMock('../scripts/local-ci/initial-comparison-base');
  const input = `refs/heads/master ${head} refs/heads/master ${'0'.repeat(40)}\n`;
  const candidate = { head, candidateTree: tree, comparisonBase: contract.mechanicalBaseline,
    comparisonBaseBinding: { mode: INITIAL_COMPARISON_MODE, digest: 'f'.repeat(64) } };
  const options = { cwd, input, captureCandidateImpl: () => candidate,
    contextChecksImpl: () => ({ ok: true }), ensureFullGateImpl: async () => ({ success: true, candidateTree: tree }) };
  await expect(runPrePush(options)).rejects.toThrow('Outgoing comparison-base binding does not match captured candidate.');
  const { ADMIN_CLASSES } = require('../scripts/delivery/admin-change-policy');
  await expect(runPrePush({ ...options, acceptanceSelection: { kind: 'admin', acceptanceClass: ADMIN_CLASSES[0],
    evidenceId: 'a'.repeat(64) } })).rejects.toThrow('Administrative evidence is not permitted in initial migration mode.');
  git(cwd, ['update-ref', 'refs/remotes/origin/master', head]);
  await expect(runPrePush(options)).rejects.toThrow('Refusing empty-target master creation');
});

test('tracking history wins and initial receipts cannot be reused', () => {
  const initial = resolve();
  git(cwd, ['update-ref', 'refs/remotes/origin/master', contract.mechanicalBaseline]);
  expect(resolve()).toEqual({ comparisonBase: contract.mechanicalBaseline, binding: null });
  expect(resolveInitialPushContext({ cwd, commits: [], gitImpl: git, contract })).toBeNull();
  const candidate = Object.fromEntries(['fingerprint', 'candidateTree', 'sourceDigest', 'policyDigest',
    'dependencyDigest', 'toolchainDigest', 'environmentDigest', 'comparisonBase'].map(key => [key, 'x']));
  const receipt = { ...candidate, comparisonBaseBinding: initial.binding, version: 1, status: 'passed', runId: 'run',
    bootId: 'boot', startedAt: 1, endedAt: 2, commands: [{ id: 'test', status: 'pass' }] };
  expect(reusableReceipt(receipt, candidate, { now: 2, boot: 'boot', commands: ['test'] })).toBe(false);
  expect(reusableReceipt(receipt, { ...candidate, comparisonBaseBinding: initial.binding }, { now: 2, boot: 'boot', commands: ['test'] })).toBe(true);
});

test('the resolved base exposes a ratchet increase', () => {
  const file = '.filesize-baseline.json';
  fs.writeFileSync(path.join(cwd, file), JSON.stringify({ files: { 'source.js': 10 } }));
  git(cwd, ['add', file]);
  const baselineTree = git(cwd, ['write-tree']).trim();
  const baseline = git(cwd, ['commit-tree', baselineTree, '-p', contract.mechanicalBaseline, '-m', 'baseline']).trim();
  fs.writeFileSync(path.join(cwd, file), JSON.stringify({ files: { 'source.js': 11 } }));
  git(cwd, ['add', file]);
  tree = git(cwd, ['write-tree']).trim();
  head = git(cwd, ['commit-tree', tree, '-p', baseline, '-m', 'candidate']).trim();
  git(cwd, ['update-ref', 'refs/heads/master', head]);
  contract = { ...contract, mechanicalBaseline: baseline, mechanicalBaselineTree: baselineTree };
  writeBinding({ ...binding, ...contract });
  const result = checkBaselineFrozen({ baseRef: resolve().comparisonBase,
    readCurrent: name => name === file ? fs.readFileSync(path.join(cwd, name), 'utf8') : null,
    readBase: (ref, name) => git(cwd, ['show', `${ref}:${name}`]) });
  expect(result.ok).toBe(false);
  expect(result.violations).toEqual([expect.stringContaining('grew 10 -> 11')]);
});

test('rehearses the first push and then switches to tracking history', async () => {
  const bare = path.join(cwd, 'target.git');
  git(cwd, ['init', '--bare', '-q', bare]);
  git(cwd, ['remote', 'add', 'origin', bare]);
  const original = jest.requireActual('../scripts/local-ci/initial-comparison-base');
  let runPrePush;
  jest.isolateModules(() => {
    jest.doMock('../scripts/local-ci/initial-comparison-base', () => ({ ...original,
      resolveInitialPushContext: options => original.resolveInitialPushContext({ ...options, contract }) }));
    ({ runPrePush } = require('../scripts/local-ci/pre-push'));
  });
  jest.dontMock('../scripts/local-ci/initial-comparison-base');
  const first = resolve();
  const candidate = { head, candidateTree: tree, comparisonBase: first.comparisonBase,
    comparisonBaseBinding: first.binding, fingerprint: 'initial' };
  const check = jest.fn(({ contexts }) => {
    expect(contexts[0].comparisonBaseBinding).toEqual(first.binding);
    return { ok: true };
  });
  const gate = jest.fn(async () => ({ success: true, candidateTree: tree }));
  const options = { cwd, captureCandidateImpl: () => candidate, contextChecksImpl: check, ensureFullGateImpl: gate };
  const update = (ref, old) => `refs/heads/master ${head} ${ref} ${old}\n`;
  await expect(runPrePush({ ...options, input: update('refs/heads/master', '0'.repeat(40)) })).resolves.toMatchObject({ ok: true });
  await expect(runPrePush({ ...options, input: update('refs/heads/master', 'a'.repeat(40)) })).rejects.toThrow();
  await expect(runPrePush({ ...options, input: update('refs/heads/other', '0'.repeat(40)) })).rejects.toThrow();
  git(cwd, ['push', 'origin', 'refs/heads/master:refs/heads/master']);
  git(cwd, ['fetch', 'origin']);
  expect(resolve()).toEqual({ comparisonBase: head, binding: null });
  fs.writeFileSync(path.join(cwd, 'source'), 'follow-up');
  git(cwd, ['add', 'source']);
  const nextTree = git(cwd, ['write-tree']).trim();
  const next = git(cwd, ['commit-tree', nextTree, '-p', head, '-m', 'follow-up']).trim();
  git(cwd, ['update-ref', 'refs/heads/master', next]);
  const contexts = original.resolveInitialPushContext({ cwd, commits: [], gitImpl: git, contract });
  expect(contexts).toBeNull();
  const normalCheck = jest.fn(({ contexts: found }) => {
    expect(found).toEqual([{ commit: next, base: head, comparisonBase: head, remoteRef: 'refs/heads/master' }]);
    return { ok: true };
  });
  await expect(runPrePush({ cwd, input: `refs/heads/master ${next} refs/heads/master ${head}\n`,
    captureCandidateImpl: () => ({ head: next, candidateTree: nextTree, fingerprint: 'normal' }),
    contextChecksImpl: normalCheck, ensureFullGateImpl: async () => ({ success: true, candidateTree: nextTree }) }))
    .resolves.toMatchObject({ ok: true });
});
