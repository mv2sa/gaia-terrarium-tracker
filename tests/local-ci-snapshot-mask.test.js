'use strict';

const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');
const { snapshotFixtureDirectory } = require('./helpers/local-ci-snapshot-fixture');

const repositoryRoot = path.resolve(__dirname, '..');

test('snapshot runner places lane temporary directories under external private TMPDIR', () => {
  const fixture = snapshotFixtureDirectory();
  const root = fixture.directory, cwd = path.join(root, 'checkout'), scripts = path.join(cwd, 'scripts/local-ci');
  const external = path.join(root, 'runtime/tmp'), output = path.join(root, 'lanes.json');
  try {
    fs.mkdirSync(scripts, { recursive: true });
    fs.mkdirSync(external, { recursive: true, mode: 0o700 });
    fs.copyFileSync(require.resolve('../scripts/local-ci/snapshot-runner'), path.join(scripts, 'snapshot-runner.js'));
    const modules = {
      'command-manifest': "exports.STAGE_ORDER=[];exports.ALL_STAGE_COMMANDS=[{id:'one'}];exports.commandIdentity=c=>c.id;",
      'lane-runner': `const fs=require('fs'),path=require('path');
        exports.laneTmpDir=(root,lane)=>path.join(root,lane);
        exports.runLanes=async ({envFor})=>{const dirs=['a','b'].map(lane=>envFor({id:'one'},'node',lane).TMPDIR);
        fs.writeFileSync(${JSON.stringify(output)},JSON.stringify(dirs));return {results:[],wallTimeMs:0};};`,
      'scratch-env': `exports.prepareScratch=()=>{};exports.cleanVisionBasetemp=()=>{};
        exports.buildCommandEnv=()=>({});exports.tmpScratchDir=({root})=>require('path').join(root,'.local-ci-tmp/tmp');`,
      preflight: 'exports.runTier1Checks=()=>({ok:true});',
      'gate-evidence': 'exports.browserEvidenceCapture=()=>()=>{};'
    };
    for (const [name, source] of Object.entries(modules)) fs.writeFileSync(path.join(scripts, `${name}.js`), source);
    const binding = path.join(root, 'python-source.json');
    fs.writeFileSync(binding, JSON.stringify({ version: 1, root: cwd }));
    const child = spawnSync(process.execPath, ['-e', "require('./scripts/local-ci/snapshot-runner').execute('run').catch(()=>process.exit(1))"], {
      cwd, env: { PATH: '/usr/bin:/bin', HOME: root, TMPDIR: external, EX02_PYTHON_SNAPSHOT: binding }, encoding: 'utf8'
    });
    expect(child.status).toBe(0);
    const dirs = JSON.parse(fs.readFileSync(output, 'utf8'));
    expect(dirs).toEqual([path.join(external, 'a'), path.join(external, 'b')]);
    for (const dir of dirs) {
      expect(dir.startsWith(cwd + path.sep)).toBe(false);
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    }
    expect(fs.existsSync(path.join(cwd, '.local-ci-tmp/tmp'))).toBe(false);
  } finally { fixture.cleanup(); }
});
const fixtureScript = String.raw`
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

process.umask(0o002);
const callerUmaskBefore = process.umask();
const input = JSON.parse(process.argv[1]);
const { captureCandidate, sourceIdentity, digest, gateEnvironment } = require(input.candidateInputs);
const { createCandidateSnapshot, dependencyFingerprint } = require(input.candidateSnapshot);
const origin = path.join(input.fixtureRoot, 'origin');
const toolRoot = path.join(input.fixtureRoot, 'prepared-toolset');
const dependencyRoot = path.join(toolRoot, 'dependencies/node_modules');
let snapshot;

try {
  fs.mkdirSync(origin, { mode: 0o700 });
  fs.writeFileSync(path.join(origin, '.gitignore'), 'node_modules/\n.local-ci-tmp/\n', { mode: 0o644 });
  const repositoryFiles = [
    'scripts/delivery/source-hook.js',
    'scripts/delivery/source-failure-diagnostic.js',
    'scripts/delivery/delivery-hook-entry.js',
    'scripts/delivery/cli-worker.js',
    'scripts/delivery/review-assertions.js',
    'scripts/delivery/hook-readiness.js',
    'scripts/delivery/admin-change-policy.js',
    'scripts/release-ci/quarantined-releases.js',
    'scripts/check-project-docs.js',
    'lib/atomic-write.js',
    'lib/atomic-write-stream.js',
    'lib/services/release-ledger.js',
    'lib/image-repository-policy.js'
  ];
  for (const name of repositoryFiles) {
    const destination = path.join(origin, name);
    fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
    fs.copyFileSync(path.join(input.repositoryRoot, name), destination);
    fs.chmodSync(destination, 0o644);
  }
  fs.mkdirSync(path.join(origin, 'scripts/local-ci'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(origin, 'scripts/local-ci/pre-push.js'), 'module.exports = {};\n', { mode: 0o644 });
  fs.chmodSync(path.join(origin, 'scripts/local-ci/pre-push.js'), 0o644);
  fs.writeFileSync(path.join(origin, 'scripts/local-ci/commit-checks.js'), 'module.exports = {};\n', { mode: 0o644 });
  fs.chmodSync(path.join(origin, 'scripts/local-ci/commit-checks.js'), 0o644);
  fs.writeFileSync(path.join(origin, 'scripts/local-ci/materialized-check.sh'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.chmodSync(path.join(origin, 'scripts/local-ci/materialized-check.sh'), 0o755);

  const gitEnv = {
    PATH: '/usr/bin:/bin',
    LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Marcos Santanna',
    GIT_COMMITTER_NAME: 'Marcos Santanna',
    GIT_AUTHOR_EMAIL: '2573094+mv2sa@users.noreply.github.com',
    GIT_COMMITTER_EMAIL: '2573094+mv2sa@users.noreply.github.com'
  };
  execFileSync('/usr/bin/git', ['init', '-q'], { cwd: origin, env: gitEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  execFileSync('/usr/bin/git', ['add', '.'], { cwd: origin, env: gitEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  execFileSync('/usr/bin/git', ['commit', '-qm', 'snapshot fixture'], { cwd: origin, env: gitEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  execFileSync('/usr/bin/git', ['update-ref', 'refs/remotes/origin/master', 'HEAD'], {
    cwd: origin, env: gitEnv, stdio: ['ignore', 'pipe', 'pipe']
  });

  fs.mkdirSync(dependencyRoot, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dependencyRoot, 'controlled-dependency.js'), 'module.exports = 1;\n', { mode: 0o644 });
  fs.chmodSync(path.join(dependencyRoot, 'controlled-dependency.js'), 0o644);
  const dependencyDigest = dependencyFingerprint(dependencyRoot);
  const candidate = captureCandidate({ cwd: origin, resolveToolset: () => ({
    toolchainDigest: digest('controlled-node-toolchain'),
    dependencyDigest,
    dependencyRoot,
    environment: gateEnvironment({ PATH: '/usr/bin:/bin' })
  }) });
  const originalIdentity = sourceIdentity(origin);
  const originalHookPath = path.join(origin, 'scripts/delivery/delivery-hook-entry.js');
  const originalHookBytes = fs.readFileSync(originalHookPath);
  const originalHookMode = fs.statSync(originalHookPath).mode & 0o777;
  const originalDependencyMode = fs.statSync(path.join(dependencyRoot, 'controlled-dependency.js')).mode & 0o777;

  snapshot = createCandidateSnapshot({ cwd: origin, candidate, scratchParent: input.fixtureRoot });
  const file = relative => path.join(snapshot.cwd, relative);
  const mode = relative => fs.statSync(file(relative)).mode & 0o777;
  const directoryModes = ['.git', 'scripts', 'scripts/delivery', 'scripts/local-ci']
    .map(relative => ({ path: relative, mode: mode(relative) }));
  const materializedModes = {
    sourceHook: mode('scripts/delivery/source-hook.js'),
    deliveryHookEntry: mode('scripts/delivery/delivery-hook-entry.js'),
    cliWorker: mode('scripts/delivery/cli-worker.js'),
    prePush: mode('scripts/local-ci/pre-push.js'),
    commitChecks: mode('scripts/local-ci/commit-checks.js'),
    executableCheck: mode('scripts/local-ci/materialized-check.sh')
  };
  for (const entry of directoryModes) {
    if (entry.mode & 0o022) throw new Error('SNAPSHOT_DIRECTORY_GROUP_WRITABLE');
  }
  for (const key of ['sourceHook', 'deliveryHookEntry', 'cliWorker', 'prePush', 'commitChecks']) {
    if (materializedModes[key] !== 0o644) throw new Error('SNAPSHOT_NONEXECUTABLE_MODE_INVALID');
  }
  if (materializedModes.executableCheck !== 0o755) throw new Error('SNAPSHOT_EXECUTABLE_MODE_INVALID');

  const stateDir = path.join(input.fixtureRoot, 'private-hook-state');
  fs.mkdirSync(stateDir, { mode: 0o700 });
  const snapshotSourceHook = require(file('scripts/delivery/source-hook.js'));
  const prepared = snapshotSourceHook.preparePrivateHook({
    cwd: snapshot.cwd,
    stateDir,
    pin: {
      repo: 'owner/repo', head: 'a'.repeat(40), tree: 'b'.repeat(40),
      branch: 'snapshot-fixture', base: 'master', baseOid: 'c'.repeat(40)
    },
    acceptanceIdentity: { runId: 'snapshot-run', fingerprint: 'd'.repeat(64) },
    operationId: 'e'.repeat(32),
    requestIdentity: 'f'.repeat(64),
    expectedRemoteOid: '0'.repeat(40),
    nodePath: process.execPath
  });
  try {
    const snapshotEntryStat = fs.statSync(file('scripts/delivery/delivery-hook-entry.js'));
    if ((snapshotEntryStat.mode & 0o022) !== 0 || !snapshotEntryStat.isFile()) {
      throw new Error('SNAPSHOT_HOOK_ENTRY_NOT_PROTECTED');
    }
    if ((fs.statSync(prepared.hooksPath).mode & 0o777) !== 0o700) {
      throw new Error('PRIVATE_HOOK_OUTPUT_MODE_INVALID');
    }
    snapshot.verify();
  } finally {
    prepared.cleanup();
  }

  if (sourceIdentity(origin).sourceDigest !== originalIdentity.sourceDigest ||
      !fs.readFileSync(originalHookPath).equals(originalHookBytes) ||
      (fs.statSync(originalHookPath).mode & 0o777) !== originalHookMode ||
      dependencyFingerprint(dependencyRoot) !== dependencyDigest ||
      (fs.statSync(path.join(dependencyRoot, 'controlled-dependency.js')).mode & 0o777) !== originalDependencyMode) {
    throw new Error('ORIGINAL_INPUTS_CHANGED');
  }
  if (process.umask() !== callerUmaskBefore || callerUmaskBefore !== 0o002) {
    throw new Error('CALLER_UMASK_CHANGED');
  }
  process.stdout.write(JSON.stringify({ callerUmaskBefore, callerUmaskAfter: process.umask(),
    directoryModes, materializedModes, dependencyDigest, snapshotEntryProtected: true,
    snapshotPrivateHookAccepted: true, originalInputsUnchanged: true }));
} finally {
  snapshot?.cleanup();
}
`;

test('real candidate Git child umask protects materialized snapshot and permits private hook preparation', () => {
  const fixture = snapshotFixtureDirectory();
  try {
    const beforeUmask = spawnSync(process.execPath, ['-e', 'process.stdout.write(process.umask().toString(8))'], {
      cwd: fixture.directory,
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', HOME: fixture.directory, TMPDIR: fixture.directory }
    });
    expect(beforeUmask.status).toBe(0);

    const result = spawnSync(process.execPath, ['-e', fixtureScript, JSON.stringify({
      fixtureRoot: fixture.directory,
      repositoryRoot,
      candidateInputs: require.resolve('../scripts/local-ci/candidate-inputs'),
      candidateSnapshot: require.resolve('../scripts/local-ci/candidate-snapshot')
    })], {
      cwd: fixture.directory,
      encoding: 'utf8',
      timeout: 60000,
      env: {
        PATH: '/usr/bin:/bin',
        HOME: fixture.directory,
        TMPDIR: fixture.directory,
        LC_ALL: 'C',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_ATTR_NOSYSTEM: '1'
      }
    });

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    const evidence = JSON.parse(result.stdout);
    expect(evidence.callerUmaskBefore).toBe(0o002);
    expect(evidence.callerUmaskAfter).toBe(0o002);
    expect(evidence.directoryModes.every(entry => (entry.mode & 0o022) === 0)).toBe(true);
    expect(evidence.materializedModes).toEqual({
      sourceHook: 0o644,
      deliveryHookEntry: 0o644,
      cliWorker: 0o644,
      prePush: 0o644,
      commitChecks: 0o644,
      executableCheck: 0o755
    });
    expect(evidence.snapshotEntryProtected).toBe(true);
    expect(evidence.snapshotPrivateHookAccepted).toBe(true);
    expect(evidence.originalInputsUnchanged).toBe(true);

    const afterUmask = spawnSync(process.execPath, ['-e', 'process.stdout.write(process.umask().toString(8))'], {
      cwd: fixture.directory,
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', HOME: fixture.directory, TMPDIR: fixture.directory }
    });
    expect(afterUmask.status).toBe(0);
    expect(afterUmask.stdout).toBe(beforeUmask.stdout);
  } finally {
    fixture.cleanup();
  }
});
