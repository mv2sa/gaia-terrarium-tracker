'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { reserveReleaseId, readLedger } = require('../lib/services/release-ledger');
const { main: reserveReleaseCli } = require('../scripts/release-ci/reserve-release-id');
const { OLD_IMAGE_REPOSITORY, GAIA_IMAGE_REPOSITORY } = require('../lib/image-repository-policy');
const { createReleaseDelivery } = require('../scripts/delivery/release-plan');
const { previewRelease } = require('../scripts/delivery/release-preview');
const { createSourceDelivery } = require('../scripts/delivery/source-operations');
const { captureCandidate } = require('../scripts/local-ci/candidate-inputs');
const { receiptStore, bootId } = require('../scripts/local-ci/gate-receipt');
const { ALL_STAGE_COMMANDS, commandIdentity } = require('../scripts/local-ci/command-manifest');

const root = '2e1281517bd2a91a64d6c1cc04b54d9657b9098a';
const version = '9999.0.0';
let temp, cwd, ledger, revision, original, historical;
const git = (directory, args) => execFileSync('/usr/bin/git', args, { cwd: directory, encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_ALLOW_PROTOCOL: 'file',
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' } }).trim();

beforeEach(() => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'public-fresh-'));
  cwd = path.join(temp, 'repo');
  const bare = path.join(temp, 'origin.git');
  fs.mkdirSync(cwd, { mode: 0o700 });
  fs.chmodSync(cwd, 0o700);
  git(temp, ['init', '--bare', '-q', bare]);
  git(cwd, ['init', '-q']);
  fs.chmodSync(path.join(cwd, '.git'), 0o700);
  git(cwd, ['fetch', '--no-tags', process.cwd(), root]);
  git(cwd, ['update-ref', 'refs/heads/master', root]);
  git(cwd, ['remote', 'add', 'origin', bare]);
  git(cwd, ['push', 'origin', 'refs/heads/master:refs/heads/master']);
  git(cwd, ['fetch', 'origin']);
  revision = root;
  ledger = path.join(cwd, 'release-ledger.jsonl');
  original = fs.readFileSync(path.join(process.cwd(), 'release-ledger.jsonl'));
  fs.writeFileSync(ledger, original);
  historical = readLedger(original.toString('utf8'))[0];
});
afterEach(() => fs.rmSync(temp, { recursive: true, force: true }));

function reserve(apply) {
  return reserveReleaseId({ fs, ledgerPath: ledger, version, revision, reservedBy: 'fixture',
    clock: () => '2026-01-01T00:00:00Z', apply, logger: { log() {}, warn() {}, error() {} } });
}

test('reserves only in the disposable ledger and refuses duplicate versions', () => {
  expect(reserve(false).applied).toBe(false);
  expect(fs.readFileSync(ledger).equals(original)).toBe(true);
  expect(reserve(true).applied).toBe(true);
  expect(fs.readFileSync(ledger).subarray(0, original.length).equals(original)).toBe(true);
  expect(readLedger(fs.readFileSync(ledger, 'utf8')).at(-1)).toMatchObject({ version, revision });
  expect(() => reserve(true)).toThrow(/already reserved/);
});

test('reserve-release-id CLI verifies bare origin tags and both GHCR namespaces in fresh-state fixture', () => {
  const checkedRepos = [];
  const exec = (cmd, args) => {
    if (cmd === 'git') {
      const stdout = git(cwd, args);
      return { status: 0, stdout, stderr: '' };
    }
    expect(cmd).toBe('docker');
    expect(args.slice(0, 3)).toEqual(['buildx', 'imagetools', 'inspect']);
    checkedRepos.push(args[3]);
    return { status: 1, stdout: '', stderr: `ERROR: ${args[3]}: not found\n` };
  };
  const logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const exit = jest.fn(code => code);
  const baseArgv = ['--version', version, '--revision', revision, '--reserved-by', 'fixture', '--repository', 'gaia', '--ledger', ledger];

  expect(reserveReleaseCli({ argv: baseArgv, fs, exec, logger, exit })).toBe(0);
  expect(fs.readFileSync(ledger).equals(original)).toBe(true);
  expect(checkedRepos).toEqual([`${GAIA_IMAGE_REPOSITORY}:${version}`, `${OLD_IMAGE_REPOSITORY}:${version}`]);

  checkedRepos.length = 0;
  expect(reserveReleaseCli({ argv: [...baseArgv, '--apply'], fs, exec, logger, exit })).toBe(0);
  expect(checkedRepos).toEqual([`${GAIA_IMAGE_REPOSITORY}:${version}`, `${OLD_IMAGE_REPOSITORY}:${version}`]);
  expect(fs.readFileSync(ledger).subarray(0, original.length).equals(original)).toBe(true);
  expect(readLedger(fs.readFileSync(ledger, 'utf8')).at(-1)).toMatchObject({ version, revision });

  // Duplicate reservation fails closed, and ambiguous registry status fails closed for an unused version.
  expect(reserveReleaseCli({ argv: [...baseArgv, '--apply'], fs, exec, logger, exit })).toBe(1);
  const ambiguousExec = (cmd, args) => cmd === 'git'
    ? { status: 0, stdout: git(cwd, args), stderr: '' }
    : { status: 1, stdout: '', stderr: 'unauthorized: registry unavailable\n' };
  expect(reserveReleaseCli({
    argv: ['--version', '9999.0.1', '--revision', revision, '--reserved-by', 'fixture', '--repository', 'gaia', '--ledger', ledger],
    fs, exec: ambiguousExec, logger, exit
  })).toBe(1);
  expect(fs.readFileSync(path.join(process.cwd(), 'release-ledger.jsonl')).equals(original)).toBe(true);
});

test('plans new lineage while refusing an unavailable historical revision', async () => {
  reserve(true);
  const manifestA = `sha256:${'c'.repeat(64)}`, manifestB = `sha256:${'d'.repeat(64)}`;
  const raw = JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.index.v1+json', manifests: [
    { digest: manifestA, size: 100, mediaType: 'application/vnd.oci.image.manifest.v1+json', platform: { os: 'linux', architecture: 'amd64' } },
    { digest: manifestB, size: 101, mediaType: 'application/vnd.oci.image.manifest.v1+json', platform: { os: 'linux', architecture: 'arm64' } }
  ] });
  const digest = `sha256:${crypto.createHash('sha256').update(raw).digest('hex')}`;
  const exec = (binary, args, options) => {
    if (binary === '/usr/bin/git') return execFileSync(binary, args, options);
    expect(binary).toBe('/usr/bin/docker');
    if (args[3] === '--raw') return Buffer.from(raw);
    return JSON.stringify({ os: 'linux', architecture: args[4].includes('arm64') ? 'arm64' : 'amd64',
      config: { Labels: { 'org.opencontainers.image.version': version, 'org.opencontainers.image.revision': revision },
        Env: ['APP_DATA_FORMAT_VERSION=2'] } });
  };
  const api = createReleaseDelivery({ cwd, execFileSyncImpl: exec });
  const request = { version, revision, expectedDigest: digest, platform: 'linux/amd64' };
  expect(await api.plan(request)).toMatchObject({ ok: true, revision, publicationAuthorization: false });
  expect(() => git(cwd, ['cat-file', '-e', `${historical.revision}^{commit}`])).toThrow();
  expect(await api.plan({ ...request, version: historical.version, revision: historical.revision }))
    .toMatchObject({ ok: false, error: { category: 'source' } });
});

test('preview reads tracking history without creating private coordination state', async () => {
  const common = git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const privateNames = ['public-source-launch', 'ex02-full-gate', 'source-journal'];
  expect(privateNames.map(name => fs.existsSync(path.join(common, name)))).toEqual([false, false, false]);
  const before = fs.readdirSync(common).sort();
  const preview = await previewRelease({ cwd, version, revision });
  expect(preview).toMatchObject({ ok: true, localTracking: { head: revision, ref: 'refs/remotes/origin/master' },
    versionAvailability: { ledger: 'available' } });
  expect(fs.readdirSync(common).sort()).toEqual(before);
  expect(fs.readFileSync(ledger).equals(original)).toBe(true);
});

test('fresh new-home checkout completes source inspect, push, pr, and merge with fresh journal state', async () => {
  const bare = path.join(temp, 'origin.git');
  const repo = 'mv2sa/gaia-terrarium-tracker';
  const branch = 'pub-fresh-maintenance';
  git(cwd, ['remote', 'set-url', 'origin', `https://github.com/${repo}.git`]);
  fs.unlinkSync(ledger);
  git(cwd, ['checkout', '-q', '-b', branch, root]);
  fs.writeFileSync(path.join(cwd, 'fresh-note.txt'), 'new-home maintenance check\n');
  git(cwd, ['add', 'fresh-note.txt']);
  git(cwd, ['commit', '-q', '-m', 'chore: fresh new-home maintenance commit']);
  const head = git(cwd, ['rev-parse', 'HEAD']);
  const tree = git(cwd, ['rev-parse', 'HEAD^{tree}']);

  const toolSeam = { toolchain: () => ({ digest: 'a'.repeat(64) }), dependencies: () => 'b'.repeat(64) };
  const candidate = captureCandidate({ cwd, env: { PATH: process.env.PATH }, ...toolSeam });
  const commands = ALL_STAGE_COMMANDS.map(commandIdentity);
  const nowMs = Date.now();
  receiptStore(cwd).publish({
    version: 1, status: 'passed', runId: 'fresh-home-run-1', bootId: bootId(),
    startedAt: nowMs - 1000, endedAt: nowMs - 500, commands: commands.map(id => ({ id, status: 'pass' })),
    fingerprint: candidate.fingerprint, candidateTree: candidate.candidateTree, sourceDigest: candidate.sourceDigest,
    policyDigest: candidate.policyDigest, dependencyDigest: candidate.dependencyDigest,
    toolchainDigest: candidate.toolchainDigest, environmentDigest: candidate.environmentDigest,
    comparisonBase: candidate.comparisonBase
  });

  const remoteState = { masterSha: root, pr: null, mergedSha: null };
  const remote = async ({ endpoint, method = 'GET', fields = {} }) => {
    if (endpoint === `repos/${repo}/git/ref/heads/master`) return { object: { sha: remoteState.masterSha } };
    if (endpoint === `repos/${repo}/git/ref/heads/${branch}`) {
      return { object: { sha: git(bare, ['rev-parse', `refs/heads/${branch}`]) } };
    }
    if (endpoint === `repos/${repo}/branches/master/protection`) {
      return {
        required_status_checks: { checks: [{ context: 'Public PR feedback (advisory)', app_id: null }] },
        required_pull_request_reviews: { required_approving_review_count: 1 },
        enforce_admins: { enabled: true }
      };
    }
    if (endpoint.startsWith(`repos/${repo}/rules/branches/master`)) return [];
    if (method === 'GET' && endpoint.startsWith(`repos/${repo}/pulls?`)) return remoteState.pr ? [remoteState.pr] : [];
    if (method === 'POST' && endpoint === `repos/${repo}/pulls`) {
      remoteState.pr = {
        number: 1, state: 'open', draft: false, title: fields.title, body: fields.body,
        user: { login: 'mv2sa', type: 'User' },
        head: { sha: head, ref: branch, repo: { full_name: repo } },
        base: { sha: root, ref: 'master', repo: { full_name: repo } },
        merge_commit_sha: null
      };
      return remoteState.pr;
    }
    if (method === 'GET' && endpoint === `repos/${repo}/pulls/1`) return remoteState.pr;
    if (endpoint.startsWith(`repos/${repo}/pulls/1/reviews`)) {
      return [{ id: 101, state: 'APPROVED', commit_id: head, user: { login: 'reviewer-bot', type: 'User' } }];
    }
    if (endpoint === `repos/${repo}/collaborators/reviewer-bot/permission`) return { permission: 'maintain' };
    if (endpoint.startsWith(`repos/${repo}/commits/${head}/check-runs`)) {
      return { check_runs: [{ name: 'Public PR feedback (advisory)', status: 'completed', conclusion: 'success', app: { id: null } }] };
    }
    if (endpoint.startsWith(`repos/${repo}/commits/${head}/statuses`)) return [];
    if (method === 'PUT' && endpoint === `repos/${repo}/pulls/1/merge`) {
      const mergedSha = git(bare, ['commit-tree', tree, '-p', root, '-m', 'Squash merge fresh home check (#1)']);
      git(bare, ['update-ref', 'refs/heads/master', mergedSha]);
      remoteState.masterSha = mergedSha;
      remoteState.mergedSha = mergedSha;
      remoteState.pr = { ...remoteState.pr, state: 'closed', merged: true, merge_commit_sha: mergedSha };
      return { merged: true, sha: mergedSha };
    }
    if (remoteState.mergedSha && endpoint === `repos/${repo}/git/commits/${remoteState.mergedSha}`) {
      return { sha: remoteState.mergedSha, tree: { sha: tree }, parents: [{ sha: root }] };
    }
    throw new Error(`Unexpected remote call: ${method} ${endpoint}`);
  };

  const hookDir = path.join(temp, 'fresh-hooks');
  fs.mkdirSync(hookDir, { mode: 0o700 });
  const delivery = createSourceDelivery({
    cwd, remote, onOperationBinding: () => {},
    captureCandidateImpl: opts => captureCandidate({ ...opts, env: { PATH: process.env.PATH }, ...toolSeam }),
    verifyInstalledRepositoryHookImpl: () => ({ ok: true }),
    preparePrivateHookImpl: ({ operationId, requestIdentity }) => ({
      hooksPath: hookDir, witnessPath: path.join(hookDir, `${operationId}.witness`),
      descriptorPath: path.join(hookDir, `${operationId}.desc`),
      descriptor: { operationId, requestIdentity }, cleanup: () => {}
    }),
    verifyHookWitnessImpl: () => ({ verified: true }),
    commandImpl: {
      git: async argv => git(cwd, argv.map(arg => arg === 'origin' ? bare : arg))
    }
  });

  const inspected = await delivery.inspect();
  expect(inspected).toMatchObject({
    ok: true,
    pin: { repo, head, tree, branch, base: 'master', baseOid: root },
    acceptance: { runId: 'fresh-home-run-1', candidateTree: tree, comparisonBase: root },
    protection: { state: 'configured' }
  });

  const pushed = await delivery.push({ pin: inspected.pin });
  expect(pushed).toMatchObject({ ok: true, pushed: true, mutated: true });
  expect(git(bare, ['rev-parse', `refs/heads/${branch}`])).toBe(head);

  const opened = await delivery.pr({
    pin: inspected.pin,
    title: 'Fresh new-home maintenance check',
    body: 'Synthetic fresh-home delivery verification.',
    issueDisposition: { close: [], keepOpen: [] }
  });
  expect(opened).toMatchObject({ ok: true, number: 1, created: true });

  const merged = await delivery.merge({ pin: inspected.pin, number: opened.number });
  expect(merged).toMatchObject({ ok: true, merged: true, mergedCommit: remoteState.mergedSha, releaseHandoffBlocked: false });
  expect(git(bare, ['rev-parse', 'refs/heads/master'])).toBe(remoteState.mergedSha);

  const status = await delivery.status();
  expect(status.operations.map(op => `${op.kind}:${op.outcome}`).sort()).toEqual([
    'merge:verified',
    'pr:verified',
    'push:verified'
  ]);
  expect(fs.readFileSync(path.join(process.cwd(), 'release-ledger.jsonl')).equals(original)).toBe(true);
});
