'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { sourceIdentity } = require('../scripts/local-ci/candidate-inputs');
const { runSnapshotProcess } = require('../scripts/local-ci/snapshot-process');
const { buildAdminProfileBinding, adminSnapshotMode } = require('../scripts/local-ci/admin-profile');

const repo = path.resolve(__dirname, '..');
const identity = { PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Marcos Santanna', GIT_COMMITTER_NAME: 'Marcos Santanna',
  GIT_AUTHOR_EMAIL: '2573094+mv2sa@users.noreply.github.com', GIT_COMMITTER_EMAIL: '2573094+mv2sa@users.noreply.github.com' };

function fixture(root, acceptanceClass) {
  const cwd = path.join(root, 'snapshot'), origin = path.join(root, 'origin');
  fs.mkdirSync(cwd, { mode: 0o700 }); fs.mkdirSync(origin, { mode: 0o700 });
  fs.mkdirSync(path.join(cwd, 'scripts/delivery'), { recursive: true, mode: 0o700 });
  fs.cpSync(path.join(repo, 'scripts/local-ci'), path.join(cwd, 'scripts/local-ci'), { recursive: true });
  const lib = path.join(cwd, 'lib');
  fs.mkdirSync(lib, { mode: 0o700 });
  // admin-store-private needs atomic-write; its module initialization loads atomic-write-stream.
  for (const name of ['atomic-write.js', 'atomic-write-stream.js']) {
    fs.copyFileSync(path.join(repo, 'lib', name), path.join(lib, name));
  }
  fs.copyFileSync(path.join(repo, 'scripts/delivery/admin-store-private.js'), path.join(cwd, 'scripts/delivery/admin-store-private.js'));
  fs.writeFileSync(path.join(cwd, '.gitignore'), '.local-ci-tmp/\n');
  // A deliberately rejecting checker tests real profile dispatch/group cleanup,
  // not application acceptance or the truth of a fabricated passing profile.
  fs.writeFileSync(path.join(cwd, 'scripts/local-ci/commit-checks.js'),
    "const fs=require('fs');const child=require('child_process').spawn('/bin/sleep',['300'],{stdio:'ignore'});" +
    "fs.writeFileSync('.local-ci-tmp/native-descendant',String(child.pid));process.exit(1);\n");
  const git = args => String(execFileSync('/usr/bin/git', args, { cwd, env: identity, encoding: 'utf8', stdio: 'pipe' })).trim();
  git(['init', '-q']); git(['add', '.']); git(['commit', '-qm', 'Private administrative runner fixture']);
  const base = git(['rev-parse', 'HEAD']);
  git(['update-ref', 'refs/remotes/origin/master', base]);
  const source = sourceIdentity(cwd);
  const candidate = { ...source, head: 'a'.repeat(40), comparisonBase: base, fingerprint: 'b'.repeat(64),
    policyDigest: 'c'.repeat(64), dependencyDigest: 'd'.repeat(64), toolchainDigest: 'e'.repeat(64),
    environmentDigest: 'f'.repeat(64), execution: { node: process.execPath, browserRoot: root },
    environment: { PATH: '/usr/bin:/bin' } };
  fs.writeFileSync(path.join(root, 'python-source.json'), JSON.stringify({ version: 1, root: cwd, origin, tree: source.candidateTree }), { mode: 0o600 });
  const adminBinding = buildAdminProfileBinding({ acceptanceClass, anchorId: '1'.repeat(64),
    validationRunId: crypto.randomUUID(), rootReceiptSha256: '2'.repeat(64), boot: crypto.randomUUID(), startedAt: Date.now(), candidate });
  const adminBindingPath = path.join(root, 'admin-profile-binding.json');
  fs.writeFileSync(adminBindingPath, JSON.stringify(adminBinding), { mode: 0o600 });
  return { cwd, origin, candidate, mode: adminSnapshotMode(acceptanceClass), adminBinding, adminBindingPath,
    signal: new AbortController().signal };
}

function processState(pid) {
  try {
    const text = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return text.slice(text.lastIndexOf(')') + 2).split(' ')[0];
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

describe('closed administrative snapshot modes', () => {
  let root;
  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'admin-snapshot-native-')));
    fs.chmodSync(root, 0o700);
  });
  afterEach(() => fs.rmSync(root, { recursive: true }));

  test.each(['release-reservation-v1', 'project-closeout-v1'])('%s dispatches the real fixed profile and terminates descendants on refusal', async acceptanceClass => {
    const options = fixture(root, acceptanceClass);
    const release = jest.fn(), registerConsumer = jest.fn(() => release);
    await expect(runSnapshotProcess({ ...options, registerConsumer })).rejects.toMatchObject({ cleanupUnknown: false });
    expect(registerConsumer).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
    const pid = Number(fs.readFileSync(path.join(options.cwd, '.local-ci-tmp/native-descendant'), 'utf8'));
    expect(Number.isSafeInteger(pid)).toBe(true);
    expect([null, 'Z']).toContain(processState(pid));
  });

  test.each(['wrong mode', 'changed commands', 'missing binding', 'wrong location'])('%s refuses before profile dispatch', mutation => {
    const options = fixture(root, 'project-closeout-v1');
    if (mutation === 'wrong mode') options.mode = 'admin-release-reservation-v1';
    if (mutation === 'changed commands') {
      const changed = { ...options.adminBinding, commands: [] };
      fs.writeFileSync(options.adminBindingPath, JSON.stringify(changed));
    }
    if (mutation === 'missing binding') delete options.adminBinding;
    if (mutation === 'wrong location') options.adminBindingPath = path.join(root, 'unexpected.json');
    expect(() => runSnapshotProcess(options)).toThrow();
    expect(fs.existsSync(path.join(options.cwd, '.local-ci-tmp/native-descendant'))).toBe(false);
  });
});
