'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync, fork } = require('child_process');
const { waitForChildClose } = require('./delivery-waits');
const { sourceResultDiagnostic, readRecoveryFailure, projectRecoveryFailure } = require('./source-push-recovery-failure-diagnostic');
const { verifyCurrentPushTerminationWithObservation, createNativeVerifierObservationDirectory,
  readNativeVerifierDiagnostics, createNativeVerifierDiagnosticEmitter, NATIVE_STACK_BOOTSTRAP_SOURCE } =
  require('./source-push-recovery-native-observation-transport');
const { DEADLINE, raceWithDeadline, createPrivateSocketDirectory, assertSocketPath, createEffectBarrier,
  createAuthorizationBarrierServer } = require('./source-push-recovery-public-native-sockets');

const projectRoot = path.resolve(__dirname, '../..');
const bootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
const gitEnv = { PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0' };
const hash = value => crypto.createHash('sha256').update(value).digest('hex');

function git(cwd, args, input) {
  return String(execFileSync('/usr/bin/git', args, { cwd, env: gitEnv, input, encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'] })).trim();
}
function privateDirectory(directory) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.chmodSync(directory, 0o700);
}
function writePrivate(file, bytes) {
  fs.writeFileSync(file, bytes, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}
function workerResultStatus(result) {
  const detail = result?.result && typeof result.result === 'object' ? result.result : {};
  const recovery = detail.recovery && typeof detail.recovery === 'object' ? detail.recovery : {};
  const boundedCode = value => typeof value === 'string' && /^[A-Z0-9_]{1,64}$/.test(value) ? value : null;
  return { state: 'settled', exitCode: Number.isSafeInteger(result?.exitCode) ? result.exitCode : null,
    ok: detail.ok === true, resultCode: boundedCode(detail.code),
    outcome: ['verified', 'rejected', 'unknown'].includes(detail.outcome) ? detail.outcome : null,
    lockState: typeof detail.lockState === 'string' && detail.lockState.length <= 32 ? detail.lockState : null,
    recoveryState: typeof recovery.recoveryState === 'string' && recovery.recoveryState.length <= 40
      ? recovery.recoveryState : null,
    cleanupUncertain: typeof recovery.cleanupUncertain === 'boolean' ? recovery.cleanupUncertain : null,
    ...sourceResultDiagnostic(detail) };
}
function privateDirectories(root) {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const child = path.join(root, entry.name);
    fs.chmodSync(child, 0o700);
    privateDirectories(child);
  }
  fs.chmodSync(root, 0o700);
}
function copySource(checkout) {
  for (const name of ['scripts', 'lib']) {
    fs.cpSync(path.join(projectRoot, name), path.join(checkout, name), { recursive: true, preserveTimestamps: true });
  }
  const sourceHooks = path.join(projectRoot, '.husky'), targetHooks = path.join(checkout, '.husky');
  const sourceGeneratedShimsPresent = fs.existsSync(path.join(sourceHooks, '_'));
  privateDirectory(targetHooks);
  for (const name of ['install.mjs', 'pre-commit', 'pre-push']) {
    const source = path.join(sourceHooks, name), target = path.join(targetHooks, name);
    const stat = fs.lstatSync(source);
    if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o022)) {
      throw new Error(`Tracked Husky hook source is unsafe: ${name}`);
    }
    fs.copyFileSync(source, target);
    fs.chmodSync(target, stat.mode & 0o7777);
  }
  if (fs.existsSync(path.join(targetHooks, '_'))) throw new Error('Caller-generated Husky shims were copied into the fixture.');
  const helperDir = path.join(checkout, 'tests/helpers');
  privateDirectory(helperDir);
  for (const name of ['delivery-waits.js', 'source-push-recovery-native-proof-fixture.js',
    'source-push-recovery-failure-diagnostic.js', 'source-push-recovery-native-observation.js',
    'source-push-recovery-native-observation-transport.js']) {
    const target = path.join(helperDir, name);
    fs.copyFileSync(path.join(projectRoot, 'tests/helpers', name), target);
    fs.chmodSync(target, 0o600);
  }
  privateDirectories(checkout);
  return { sourceGeneratedShimsPresent, sourceGeneratedShimsCopied: false };
}
function provisionOwnedHuskyWiring(checkout) {
  const entry = require.resolve('husky', { paths: [projectRoot] });
  const huskyDirectory = path.dirname(entry);
  const version = JSON.parse(fs.readFileSync(path.join(huskyDirectory, 'package.json'), 'utf8')).version;
  if (version !== '9.1.7') throw new Error('Pinned Husky 9.1.7 dependency was not resolved.');
  const bridge = path.join(huskyDirectory, 'husky');
  const bridgeStat = fs.lstatSync(bridge);
  if (!bridgeStat.isFile() || bridgeStat.isSymbolicLink() || (bridgeStat.mode & 0o022)) {
    throw new Error('Pinned Husky bridge is unsafe.');
  }
  const generated = path.join(checkout, '.husky/_');
  if (fs.existsSync(generated)) throw new Error('Fixture generated Husky directory already exists.');
  privateDirectory(generated);
  fs.writeFileSync(path.join(generated, 'h'), fs.readFileSync(bridge), { mode: 0o755, flag: 'wx' });
  fs.chmodSync(path.join(generated, 'h'), 0o755);
  const shim = Buffer.from('#!/usr/bin/env sh\n. "$(dirname "$0")/h"\n');
  for (const name of ['pre-push', 'pre-commit']) {
    const file = path.join(generated, name);
    fs.writeFileSync(file, shim, { mode: 0o755, flag: 'wx' });
    fs.chmodSync(file, 0o755);
  }
  return { huskyVersion: version };
}

function workerBootstrap(configPath) {
  return `${NATIVE_STACK_BOOTSTRAP_SOURCE}
const fs = require('fs');
const net = require('net');
const path = require('path');
const { execFileSync } = require('child_process');
const { installWorker } = require('./cli-worker-core');
const { sourceEnvironment } = require('./source-command');
const { POLICY, identity } = require('../local-ci/delivery-supervision');
const configPath = ${JSON.stringify(configPath)};
const config = () => JSON.parse(fs.readFileSync(configPath, 'utf8'));
function nativeIdentity(pid = process.pid) {
  const found = identity(pid);
  return { pid: found.pid, start: found.start, group: found.group, parent: found.parent, bootId: config().bootId };
}
const initialConfig = config(), initialIdentity = nativeIdentity();
const { createRecoveryFailureRecorder } = require('../../tests/helpers/source-push-recovery-failure-diagnostic');
const failureRecorder = createRecoveryFailureRecorder(record => {
  fs.writeFileSync(path.join(initialConfig.workerRecords, 'worker-' + process.pid + '-failure.json'),
    JSON.stringify(record), { flag: 'wx', mode: 0o600 });
});
const sourceErrors = require('./source-errors'), originalFailure = sourceErrors.failure;
sourceErrors.failure = function observedFailure(error) {
  failureRecorder.capture('source_operation', error);
  return originalFailure(error);
};
fs.writeFileSync(path.join(initialConfig.workerRecords, 'worker-' + process.pid + '.json'),
  JSON.stringify(initialIdentity), { flag: 'wx', mode: 0o600 });
function stopAt(stage, details = {}) {
  const state = config();
  if (state.cutPhase !== stage) return;
  const native = identity(process.pid);
  fs.writeFileSync(state.cutFile, JSON.stringify({ stage, pid: native.pid, start: native.start,
    group: native.group, parent: native.parent, bootId: state.bootId, ...details }),
  { flag: 'wx', mode: 0o600 });
  process.kill(process.pid, 'SIGSTOP');
}
function installCrashCuts() {
  const initial = config();
  if (['consumption', 'persistence'].includes(initial.cutPhase)) {
    const stores = require('./source-push-recovery-store'), makeStore = stores.createSourcePushRecoveryStore;
    stores.createSourcePushRecoveryStore = options => {
      const store = makeStore(options), write = store.writeIntentArtifact.bind(store);
      return Object.freeze({ ...store, writeIntentArtifact(intentId, kind, bytes) {
        const result = write(intentId, kind, bytes);
        if (kind === 'claim') stopAt('consumption');
        if (kind === 'approval') stopAt('persistence');
        return result;
      } });
    };
  }
  if (initial.cutPhase === 'rename-before-directory-fsync') {
    let renamedOwnerFile;
    const rename = fs.renameSync, sync = fs.fsyncSync;
    fs.renameSync = function renameOwnedReservation(from, to, ...args) {
      const result = rename.call(fs, from, to, ...args);
      if (path.basename(to) === 'owner.json' && path.basename(path.dirname(to)).endsWith('.lock') &&
          to.includes('/delivery-source-v1/')) renamedOwnerFile = to;
      return result;
    };
    fs.fsyncSync = function syncRenamedReservationDirectory(descriptor, ...args) {
      if (renamedOwnerFile) {
        let openedPath;
        try { openedPath = fs.readlinkSync('/proc/self/fd/' + descriptor); } catch (_) { /* Other fsyncs remain real. */ }
        if (openedPath === path.dirname(renamedOwnerFile)) {
          const owner = JSON.parse(fs.readFileSync(renamedOwnerFile, 'utf8'));
          stopAt('rename-before-directory-fsync', { boundary: 'pre-directory-fsync',
            ownerFile: renamedOwnerFile, ownerOperationId: owner.operationId });
        }
      }
      return sync.call(fs, descriptor, ...args);
    };
  }
  if (initial.cutPhase === 'before-native-binding' || initial.cutPhase === 'intent-after-persist' ||
      initial.cutPhase === 'verification-after-persist') {
    const journals = require('./source-journal'), makeJournal = journals.createSourceJournal;
    journals.createSourceJournal = options => {
      const journal = makeJournal(options), begin = journal.beginPushRecovery;
      journal.beginPushRecovery = async input => {
        const handle = await failureRecorder.async('journal_begin', begin).call(journal, input);
        stopAt('before-native-binding');
        if (initial.cutPhase === 'intent-after-persist') {
          const intent = handle.intent;
          handle.intent = async data => {
            const result = await intent(data);
            stopAt('intent-after-persist');
            return result;
          };
        }
        if (initial.cutPhase === 'verification-after-persist') {
          const verification = handle.verification;
          handle.verification = function persistVerification(data) {
            const result = failureRecorder.sync('verification_persist', verification).call(handle, data);
            stopAt('verification-after-persist');
            return result;
          };
        }
        return handle;
      };
      return journal;
    };
  }
  if (initial.cutPhase === 'native-binding') {
    const supervision = require('../local-ci/delivery-supervision'), current = supervision.currentSupervision;
    supervision.currentSupervision = () => {
      const context = current();
      if (!context) return context;
      return { ...context, async bindOperation(operationId) {
        const result = await context.bindOperation(operationId);
        stopAt('native-binding');
        return result;
      } };
    };
  }
}
installCrashCuts();
const evidence = require('./source-supervision-evidence');
const supervision = require('../local-ci/delivery-supervision');
const nativeObservation = require('../../tests/helpers/source-push-recovery-native-observation-transport');
const nativeObserver = nativeObservation.createNativeVerifierWorkerObserverFromConfig({
  evidenceModule: evidence, supervisionModule: supervision, initialConfig,
  observationDirectory: process.env.PROJECT_CLOSEOUT_NATIVE_OBSERVATION_DIR,
  configPath, nativeStackProvenance
});
const verifyCurrent = input => nativeObserver.verifyCurrentPushTermination(input);
const verifyTransferred = input => nativeObserver.verifyTransferredPushTermination(input);
function barrier(state, args) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(state.barrierSocket);
    let response = '';
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('Effect barrier deadline.')); }, 20000);
    const finish = error => { clearTimeout(timer); socket.destroy(); error ? reject(error) : resolve(); };
    socket.once('connect', () => socket.write(JSON.stringify({ kind: 'push', pid: process.pid, args }) + '\\n'));
    socket.on('data', chunk => {
      response += chunk.toString('utf8');
      if (response.includes('release\\n')) finish();
      else if (response.includes('abort\\n')) finish(new Error('Effect barrier aborted.'));
    });
    socket.once('error', finish);
    socket.once('close', () => { if (!response.includes('release\\n')) finish(new Error('Effect barrier closed.')); });
  });
}
let authorizationBarrierUsed = false;
function authorizationBarrier(state, endpoint) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(state.authorizationBarrierSocket);
    let response = '';
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('Authorization barrier deadline.')); }, 20000);
    const finish = error => { clearTimeout(timer); socket.destroy(); error ? reject(error) : resolve(); };
    socket.once('connect', () => socket.write(JSON.stringify({ kind: 'before-guard-authorization',
      endpoint, pid: process.pid }) + '\\n'));
    socket.on('data', chunk => {
      response += chunk.toString('utf8');
      if (response.includes('release\\n')) finish();
      else if (response.includes('abort\\n')) finish(new Error('Authorization barrier aborted.'));
    });
    socket.once('error', finish);
    socket.once('close', () => { if (!response.includes('release\\n')) finish(new Error('Authorization barrier closed.')); });
  });
}
async function remote(request) {
  // Synthetic GitHub identity/ref GETs keep this integration offline; the actual push goes to
  // the fixture's local bare remote and the actual hook entry still owns its witness checks.
  const state = config(), endpoint = request.endpoint;
  if (request.method && request.method !== 'GET' || request.fields) throw new Error('Synthetic GET seam only.');
  if (!authorizationBarrierUsed && state.authorizationBarrierSocket && endpoint === 'user') {
    authorizationBarrierUsed = true;
    await authorizationBarrier(state, endpoint);
  }
  // Keep the synthetic GET seam read-only so concurrent authorization requests cannot
  // race over the shared fixture configuration file.
  if (endpoint === 'user') return { login: state.owner };
  if (endpoint === 'repos/' + state.repo) return { owner: { login: state.owner }, permissions: { admin: true } };
  if (endpoint === 'repos/' + state.repo + '/git/ref/heads/master') return { object: { sha: state.pin.baseOid } };
  if (endpoint === 'repos/' + state.repo + '/git/ref/heads/' + encodeURIComponent(state.pin.branch)) {
    if (state.destinationSha === null) throw Object.assign(new Error('Synthetic missing ref.'), { status: 404 });
    return { object: { sha: state.destinationSha } };
  }
  throw Object.assign(new Error('Unexpected synthetic GET.'), { status: 404 });
}
function reusable(receipt, candidate) {
  const expected = config().receipt;
  return receipt?.status === 'passed' && receipt.runId === expected.runId &&
    receipt.fingerprint === candidate.fingerprint && receipt.candidateTree === candidate.candidateTree &&
    receipt.comparisonBase === candidate.comparisonBase;
}
installWorker(process, {
  connectSupervision: failureRecorder.async('supervision_admission', async (...args) => {
    const supervision = await require('../local-ci/delivery-supervision').connectSupervision(...args);
    return { ...supervision, run: failureRecorder.async('supervision_run', supervision.run.bind(supervision)) };
  }),
  createSourceDelivery: failureRecorder.sync('source_factory', function createSourceDelivery(options) {
  const state = config(), candidate = state.candidate, receipt = state.receipt;
  return require('./source-operations').createSourceDelivery({ ...options,
    env: { ...process.env, HOME: state.home, XDG_CONFIG_HOME: state.xdgConfigHome },
    remote, captureCandidateImpl: () => ({ ...candidate }),
    receiptStoreImpl: () => ({ read: () => ({ ...receipt }) }),
    readOnlyReceiptStoreImpl: () => ({ read: () => ({ ...receipt }) }), reusableReceiptImpl: reusable,
    bootIdImpl: () => state.bootId,
    verifyInstalledRepositoryHookImpl: failureRecorder.sync('hook_verification', require('./source-hook').verifyInstalledRepositoryHook),
     verifyCurrentPushTerminationImpl: failureRecorder.sync('predecessor_native_proof', verifyCurrent),
     verifyTransferredPushTerminationImpl: failureRecorder.sync('transferred_native_proof', input =>
       nativeObserver.verifyTransferredPushTermination(input)),
    verifyHookWitnessImpl(input) {
      const result = failureRecorder.sync('witness_verification', require('./source-hook').verifyHookWitness)(input);
      stopAt('witness-before-postcondition');
      return result;
    },
    commandImpl: { async git(args) {
      const current = config(), isPush = args.includes('push');
      // Map only the isolated origin transport; Git still performs the real non-force push
      // and invokes the copied private pre-push hook.
      const mapped = args.map(value => value === 'origin' ? current.bareRemote : value);
      if (isPush) {
        const calls = fs.existsSync(current.pushAttempts) ? JSON.parse(fs.readFileSync(current.pushAttempts, 'utf8')) : [];
        calls.push({ args, pid: process.pid });
        fs.writeFileSync(current.pushAttempts, JSON.stringify(calls), { mode: 0o600 });
        stopAt('before-effect');
        if (current.barrierSocket) await barrier(current, args);
      }
      const env = { ...sourceEnvironment({ home: current.home, control: isPush ? options.control : undefined }),
        GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ATTR_NOSYSTEM: '1' };
      const result = execFileSync('/usr/bin/git', mapped, { cwd: options.cwd, env, encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'], timeout: isPush ? POLICY.pushMs : POLICY.networkMs });
      if (isPush) {
        fs.writeFileSync(current.pushExecuted, JSON.stringify({ args, pid: process.pid }), { mode: 0o600 });
        stopAt('effect-before-response');
      }
      return result.trim();
    } }
  });
}) });
`;
}

function hookBootstrap(configPath) {
  return `'use strict';
const fs = require('fs');
const configPath = ${JSON.stringify(configPath)};
const { runDeliveryHookEntry } = require('./delivery-hook-entry-core');
async function main() {
  const state = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const args = process.argv.slice(2), controller = new AbortController();
  const abort = () => controller.abort();
  process.on('SIGINT', abort); process.on('SIGTERM', abort);
  if (args.length !== 4 || args[0] !== '--descriptor') throw new Error('Invalid hook arguments.');
  const candidate = state.candidate, receipt = state.receipt;
  // Only the expensive full-gate provider is synthetic; the copied production hook entry
  // validates the exact outgoing update, accepted identity, and writes the private witness.
  const gate = { success: true, candidateTree: candidate.candidateTree, runId: receipt.runId,
    fingerprint: candidate.fingerprint, verifiedCandidate: candidate };
  await runDeliveryHookEntry({ cwd: process.cwd(), descriptorPath: args[1], argv: ['origin', args[3]],
    input: fs.readFileSync(0, 'utf8'), signal: controller.signal,
    repositoryImpl(url) { if (url !== state.bareRemote) throw new Error('Unexpected local transport.'); return state.repo; },
    runPrePushImpl: async () => ({ ok: true, tree: candidate.candidateTree, gate }),
    receiptStoreImpl: () => ({ read: () => receipt }),
    reusableReceiptImpl: (value, actual) => value?.runId === receipt.runId &&
      value.fingerprint === actual.fingerprint && value.candidateTree === actual.candidateTree &&
      value.comparisonBase === actual.comparisonBase
  });
  const descriptor = JSON.parse(fs.readFileSync(args[1], 'utf8'));
  fs.writeFileSync(state.hookWitness, fs.readFileSync(descriptor.witnessPath), { mode: 0o600 });
  process.removeListener('SIGINT', abort); process.removeListener('SIGTERM', abort);
}
main().then(() => { process.exitCode = 0; }, () => { process.exitCode = 1; });
`;
}

function treeBytes(directory) {
  const result = {};
  const visit = current => {
    for (const name of fs.readdirSync(current).sort()) {
      const file = path.join(current, name);
      if (fs.lstatSync(file).isDirectory()) visit(file);
      else result[path.relative(directory, file)] = fs.readFileSync(file).toString('base64');
    }
  };
  visit(directory);
  return result;
}

async function createSourcePushRecoveryPublicNativeFixture() {
  const socketDirectory = createPrivateSocketDirectory();
  try {
    const fixture = await buildSourcePushRecoveryPublicNativeFixture(socketDirectory);
    const cleanup = fixture.cleanup;
    return { ...fixture, socketDirectory, async cleanup() {
      await cleanup();
      fs.rmSync(socketDirectory, { recursive: true, force: true });
    } };
  } catch (error) {
    fs.rmSync(socketDirectory, { recursive: true, force: true });
    throw error;
  }
}

async function buildSourcePushRecoveryPublicNativeFixture(socketDirectory) {
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'spn-'));
  fs.chmodSync(outer, 0o700);
  const checkout = path.join(outer, 'checkout'), bareRemote = path.join(outer, 'bare.git');
  const inputs = path.join(outer, 'inputs'), output = path.join(outer, 'output');
  const home = path.join(outer, 'home'), xdgConfigHome = path.join(home, 'config');
  const configPath = path.join(outer, 'seam.json');
  const pushAttempts = path.join(outer, 'push-attempts.json'), pushExecuted = path.join(outer, 'push-executed.json');
  const hookWitness = path.join(outer, 'hook-witness.json');
  const workerRecords = path.join(outer, 'workers');
  for (const directory of [checkout, inputs, output, xdgConfigHome, workerRecords]) privateDirectory(directory);
  const emitNativeVerifierDiagnostics = createNativeVerifierDiagnosticEmitter(workerRecords);
  const hookSetup = copySource(checkout);
  const workerPath = path.join(checkout, 'scripts/delivery/cli-worker.js');
  fs.copyFileSync(workerPath, path.join(path.dirname(workerPath), 'cli-worker-core.js'));
  writePrivate(workerPath, Buffer.from(workerBootstrap(configPath)));
  const hookPath = path.join(checkout, 'scripts/delivery/delivery-hook-entry.js');
  fs.copyFileSync(hookPath, path.join(path.dirname(hookPath), 'delivery-hook-entry-core.js'));
  writePrivate(hookPath, Buffer.from(hookBootstrap(configPath)));
  const verifierSourcePath = path.join(checkout, 'scripts/delivery/source-supervision-evidence.js');
  const verifierSourceSha256 = hash(fs.readFileSync(verifierSourcePath));
  if (verifierSourceSha256 !== hash(fs.readFileSync(path.join(projectRoot, 'scripts/delivery/source-supervision-evidence.js')))) {
    throw new Error('Cloned native verifier source differs from its test origin.');
  }

  execFileSync('/usr/bin/git', ['init', '-q', '--bare', '--initial-branch=master', bareRemote], { cwd: outer, env: gitEnv });
  execFileSync('/usr/bin/git', ['init', '-q', '--initial-branch=master'], { cwd: checkout, env: gitEnv });
  git(checkout, ['config', 'user.name', 'Public Native Fixture']);
  git(checkout, ['config', 'user.email', 'fixture@example.invalid']);
  git(checkout, ['config', 'core.hooksPath', '.husky/_']);
  const installedHooks = provisionOwnedHuskyWiring(checkout);
  const { verifyInstalledRepositoryHook } = require(path.join(checkout, 'scripts/delivery/source-hook'));
  const hookVerification = verifyInstalledRepositoryHook({ cwd: checkout,
    env: { ...gitEnv, HOME: home, XDG_CONFIG_HOME: xdgConfigHome }, nodePath: process.execPath });
  if (hookVerification.verified !== true) throw new Error('Owned fixture Husky wiring did not verify.');
  Object.assign(hookSetup, installedHooks, { verified: true });
  git(checkout, ['remote', 'add', 'origin', 'https://github.com/example/recovery.git']);
  fs.writeFileSync(path.join(checkout, 'base.txt'), 'copied source checkout\\n', { mode: 0o600 });
  git(checkout, ['add', '-A']);
  git(checkout, ['-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'Copied source fixture']);
  const baseOid = git(checkout, ['rev-parse', 'HEAD^{commit}']);
  git(checkout, ['checkout', '-q', '-b', 'stranded-source']);
  fs.writeFileSync(path.join(checkout, 'stranded-canary.txt'), 'predecessor ref canary\\n', { mode: 0o600 });
  git(checkout, ['add', 'stranded-canary.txt']);
  git(checkout, ['-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'Stranded source canary']);
  const predecessorHead = git(checkout, ['rev-parse', 'HEAD^{commit}']);
  const predecessorTree = git(checkout, ['rev-parse', 'HEAD^{tree}']);
  git(checkout, ['checkout', '-q', 'master']);
  git(checkout, ['checkout', '-q', '-b', 'recovery-candidate']);
  fs.writeFileSync(path.join(checkout, 'successor.txt'), 'new successor candidate\\n', { mode: 0o600 });
  git(checkout, ['add', 'successor.txt']);
  git(checkout, ['-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'Recovery successor candidate']);
  const head = git(checkout, ['rev-parse', 'HEAD^{commit}']);
  const tree = git(checkout, ['rev-parse', 'HEAD^{tree}']);
  git(checkout, ['-c', 'core.hooksPath=/dev/null', 'push', '-q', bareRemote,
    'refs/heads/master:refs/heads/master', 'refs/heads/stranded-source:refs/heads/stranded-source']);
  const bareMasterOid = git(bareRemote, ['rev-parse', '--verify', 'refs/heads/master^{commit}']);
  if (bareMasterOid !== baseOid) throw new Error('Public-native fixture bare master differs from the pinned base.');
  git(checkout, ['update-ref', 'refs/remotes/origin/master', bareMasterOid]);
  const trackingMasterOid = git(checkout, ['rev-parse', '--verify', 'origin/master^{commit}']);
  if (trackingMasterOid !== baseOid) throw new Error('Public-native fixture origin/master differs from the pinned base.');
  privateDirectories(path.join(checkout, '.git'));
  privateDirectories(bareRemote);

  const repo = 'example/recovery';
  const pin = { repo, head, tree, branch: 'recovery-candidate', base: 'master', baseOid };
  const predecessorPin = { repo, head: predecessorHead, tree: predecessorTree,
    branch: 'stranded-source', base: 'master', baseOid };
  const acceptance = { runId: 'public-native-acceptance', fingerprint: hash('synthetic gate receipt'),
    candidateTree: tree, comparisonBase: baseOid };
  // The accepted receipt/candidate are synthetic: this lane proves real orchestration and
  // lifecycle behavior without running the full CI gate or contacting GitHub.
  const candidate = { head, candidateTree: tree, comparisonBase: baseOid, fingerprint: acceptance.fingerprint,
    sourceDigest: hash('synthetic source digest'), policyDigest: hash('synthetic policy digest') };
  const receipt = { version: 1, status: 'passed', runId: acceptance.runId, bootId,
    fingerprint: acceptance.fingerprint, candidateTree: tree, comparisonBase: baseOid };
  const predecessorRequestId = crypto.randomBytes(16).toString('hex');
  const setupObservationDirectory = createNativeVerifierObservationDirectory(workerRecords, 'fixture-setup');
  const { startNativeProofFixture } = require(path.join(checkout, 'tests/helpers/source-push-recovery-native-proof-fixture'));
  const { waitForChildClose } = require(path.join(checkout, 'tests/helpers/delivery-waits'));
  const { createSourceJournal } = require(path.join(checkout, 'scripts/delivery/source-journal'));
  let predecessorNative, predecessor, proof, supervisorClosing;
  let nativeRootPids = [], nativeRootIdentities = [];
  let terminationAttempted = false, terminationConfirmed = false, closeRequested = false;
  try {
    predecessorNative = await startNativeProofFixture({ root: checkout, requestId: predecessorRequestId,
      pin: predecessorPin, acceptance: { runId: 'predecessor-run', fingerprint: hash('predecessor receipt'),
        candidateTree: predecessorTree, comparisonBase: baseOid } });
    predecessor = createSourceJournal({ cwd: checkout }).inspectCurrentPush(predecessorNative.operation.operationId);
    nativeRootPids = [predecessorNative.child.pid, predecessorNative.workerPid]
      .filter(pid => Number.isSafeInteger(pid) && pid > 1);
    terminationAttempted = true;
    const terminal = await predecessorNative.terminate();
    terminationConfirmed = terminal.cleanup === 'confirmed';
    if (!terminationConfirmed) throw new Error('Predecessor native termination was not confirmed.');
    supervisorClosing = waitForChildClose(predecessorNative.child);
    closeRequested = true;
    await predecessorNative.close();
    const closed = await supervisorClosing;
    if (closed.code !== 0 || closed.signal) throw new Error('Predecessor native supervisor did not close.');
    proof = verifyCurrentPushTerminationWithObservation({ checkout,
      operationId: predecessorNative.operation.operationId, sourceSha256: verifierSourceSha256,
      recordedRootPids: nativeRootPids, recordedRootIdentities: nativeRootIdentities,
      observationDirectory: setupObservationDirectory });
    try {
      nativeRootIdentities = [proof.proof.supervisor, proof.proof.owner]
        .map(({ pid, pgid, start }) => ({ pid, pgid, start }));
    } catch (_) { nativeRootIdentities = []; }
  } catch (error) {
    if (predecessorNative && predecessorNative.child.exitCode === null && predecessorNative.child.signalCode === null) {
      const closing = supervisorClosing || waitForChildClose(predecessorNative.child,
        { timeoutMs: 10000, message: 'Owned predecessor supervisor did not close during fixture setup cleanup.' });
      if (!terminationAttempted) {
        terminationAttempted = true;
        try {
          const terminal = await predecessorNative.terminate();
          terminationConfirmed = terminal.cleanup === 'confirmed';
        } catch (_) { /* Do not broaden cleanup to an unverified PID or process group. */ }
      }
      if (!closeRequested) {
        closeRequested = true;
        try { await predecessorNative.close(); } catch (_) { /* Await the owned child handle below. */ }
      }
      const closed = await closing;
      if (closed.code !== 0 || closed.signal || !terminationConfirmed) {
        throw new Error('Owned predecessor supervisor cleanup was not confirmed.');
      }
    }
    if (predecessorNative && !terminationConfirmed) {
      emitNativeVerifierDiagnostics();
      throw new Error('Predecessor native termination remains uncertain; preserving fixture state.');
    }
    emitNativeVerifierDiagnostics();
    if (predecessorNative && require(path.join(checkout, 'scripts/local-ci/delivery-supervision'))
      .groupAlive(predecessorNative.workerPid)) {
      throw new Error('Owned predecessor process group remained after failed fixture setup cleanup.');
    }
    throw error; // Preserve failed native roots and journals for the fixture owner.
  }

  const common = predecessor.journal.common.path;
  const operationPath = path.join(predecessor.journal.store.path, `${predecessorNative.operation.operationId}.json`);
  const locatorPath = path.join(predecessor.journal.registry.path,
    `${predecessorNative.operation.operationId}.locator`, 'binding.json');
  const reservationPath = path.join(predecessor.journal.registry.path,
    `${predecessor.journal.scopeId}.lock`, 'owner.json');
  const nativePath = path.join(common, 'delivery-supervision-v1', predecessorRequestId);
  const localOldRef = path.join(checkout, '.git/refs/heads/stranded-source');
  const remoteOldRef = path.join(bareRemote, 'refs/heads/stranded-source');
  const before = { operation: fs.readFileSync(operationPath), locator: fs.readFileSync(locatorPath),
    reservation: fs.readFileSync(reservationPath), native: treeBytes(nativePath),
    localRef: fs.readFileSync(localOldRef), remoteRef: fs.readFileSync(remoteOldRef),
    localOid: git(checkout, ['rev-parse', 'refs/heads/stranded-source']),
    remoteOid: git(bareRemote, ['rev-parse', 'refs/heads/stranded-source']) };

  const review = { reviewerIdentity: 'independent-reviewer', reviewerSession: 'review-session',
    operatorSession: 'owner-session', authorSession: 'author-session' };
  const artifact = { version: 1, policy: 'local-independent-v1', status: 'terminal', disposition: 'approve',
    report: 'Reviewed the exact accepted successor and the retained recovery evidence.', repo,
    head, tree, baseOid, fingerprint: acceptance.fingerprint, runId: acceptance.runId,
    reviewerIdentity: review.reviewerIdentity, reviewerSession: review.reviewerSession,
    operatorIdentity: 'recovery-owner', operatorSession: review.operatorSession,
    authorIdentity: 'source-author', authorSession: review.authorSession };
  const reportBytes = Buffer.from(JSON.stringify(artifact));
  const artifactPath = path.join(inputs, 'review-report.json');
  writePrivate(artifactPath, reportBytes);
  const descriptor = { artifactPath, artifactSha256: hash(reportBytes), ...review };
  const pinPath = path.join(inputs, 'pin.json'), reviewPath = path.join(inputs, 'review.json');
  writePrivate(pinPath, Buffer.from(JSON.stringify(pin)));
  writePrivate(reviewPath, Buffer.from(JSON.stringify(descriptor)));
  const planPath = path.join(output, 'plan.json'), approvalPath = path.join(inputs, 'approval.json');
  const config = { checkout, bare: bareRemote, bareRemote, home, xdgConfigHome, repo,
    owner: 'recovery-owner', pin, candidate, acceptance, receipt, bootId, destinationSha: null,
    pushAttempts, pushExecuted, hookWitness, workerRecords, nativeRootPids, nativeRootIdentities,
    nativeVerifierSourceSha256: verifierSourceSha256,
    barrierSocket: null, authorizationBarrierSocket: null,
    cutPhase: null, cutFile: null, remoteRequests: [] };
  writePrivate(configPath, Buffer.from(JSON.stringify(config)));

  const previousCwd = process.cwd();
  let active = false;
  const activeRecoveries = new Set();
  const workerStatuses = [];
  const ownedWorkers = new Set(), workerIdentities = new Map();
  const fixtureSocketPaths = new Set();
  function enter() { if (!active) { process.chdir(checkout); active = true; } return restore; }
  function restore() { if (active) process.chdir(previousCwd); active = false; }
  function saveConfig(fields) { Object.assign(config, fields); writePrivate(configPath, Buffer.from(JSON.stringify(config))); }
  const planningRequests = [];
  function plannerDependencies() {
    return { env: { ...process.env, HOME: home, XDG_CONFIG_HOME: xdgConfigHome },
      captureCandidateImpl: () => ({ ...candidate }),
      receiptStoreImpl: () => ({ read: () => ({ ...receipt }) }),
      readOnlyReceiptStoreImpl: () => ({ read: () => ({ ...receipt }) }),
      reusableReceiptImpl: (value, actual) => value?.status === 'passed' && value.runId === receipt.runId &&
        value.fingerprint === actual.fingerprint && value.candidateTree === actual.candidateTree &&
        value.comparisonBase === actual.comparisonBase,
      bootIdImpl: () => bootId,
      remote: async request => {
        planningRequests.push(request.endpoint);
        if (request.method && request.method !== 'GET' || request.fields) throw new Error('Synthetic GET seam only.');
        if (request.endpoint === 'user') return { login: config.owner };
        if (request.endpoint === `repos/${repo}`) return { owner: { login: config.owner }, permissions: { admin: true } };
        if (request.endpoint === `repos/${repo}/git/ref/heads/master`) return { object: { sha: baseOid } };
        if (request.endpoint === `repos/${repo}/git/ref/heads/${encodeURIComponent(pin.branch)}`) {
          if (config.destinationSha === null) throw Object.assign(new Error('Synthetic missing ref.'), { status: 404 });
          return { object: { sha: config.destinationSha } };
        }
        throw Object.assign(new Error('Unexpected synthetic GET.'), { status: 404 });
      } };
  }
  async function plan() {
    enter();
    const cli = require(path.join(checkout, 'scripts/delivery/cli'));
    const { createSourceDelivery } = require(path.join(checkout, 'scripts/delivery/source-operations'));
    return cli.runDelivery(['source', 'recovery-plan', '--operation-id', predecessorNative.operation.operationId,
      '--pin', pinPath, '--local-review', reviewPath, '--output', planPath, '--cwd', checkout], {
      createSourceDelivery: options => createSourceDelivery({ ...options, ...plannerDependencies() }) });
  }
  function writeApproval(planValue) {
    const policy = require(path.join(checkout, 'scripts/delivery/source-push-recovery-policy'));
    const approval = { version: 1, kind: 'source-push-recovery-approval', scope: planValue.scope,
      planId: planValue.planId, planFileSha256: hash(fs.readFileSync(planPath)), intentId: planValue.intentId,
      owner: { identity: config.owner, sessionId: review.operatorSession, attested: true }, createdAt: Date.now(),
      expiresAt: planValue.expiresAt === null ? null : planValue.expiresAt - 100,
      acknowledgments: { predecessorOutcome: 'unknown', predecessorAttribution: 'unproven',
        predecessorNoEffectProven: false, noPredecessorReplay: true, noPredecessorRefWrites: true, oneUse: true,
        postTransferFailure: 'retain-successor-reservation', unmergedBootstrap: planValue.bootstrap.unmerged } };
    writePrivate(approvalPath, policy.canonicalBytes(approval));
    return approval;
  }
  function recoveryArgs() { return ['source', 'recover-push', '--plan', planPath, '--owner-approval', approvalPath, '--cwd', checkout]; }
  const autonomousRecoveryArgs = (extraArgs = []) => ['source', 'recover-push', '--pin', pinPath, '--cwd', checkout, ...extraArgs];
  const seamlessPushArgs = () => ['source', 'push', '--pin', pinPath, '--cwd', checkout];
  function recover(args = recoveryArgs()) {
    enter();
    const cli = require(path.join(checkout, 'scripts/delivery/cli'));
    const { sourceFactory } = require(path.join(checkout, 'scripts/delivery/cli-process'));
    const controller = new AbortController();
    const observeFork = (...args) => {
      // Preserve the actual CLI worker fork and options; this only retains its owned handle
      // and supplies a private test-only sidecar directory to that exact worker.
      const observationDirectory = createNativeVerifierObservationDirectory(workerRecords, 'cli-worker');
      const forwarded = [...args], options = forwarded[2] || {};
      forwarded[2] = { ...options, env: { ...(options.env || process.env),
        PROJECT_CLOSEOUT_NATIVE_OBSERVATION_DIR: observationDirectory } };
      const child = fork(...forwarded);
      ownedWorkers.add(child);
      child.once('spawn', () => {
        try {
          const native = require(path.join(checkout, 'scripts/local-ci/delivery-supervision')).identity(child.pid);
          workerIdentities.set(child, { pid: native.pid, start: native.start, group: native.group,
            parent: native.parent, bootId });
        } catch (_) { /* A child that exits during startup will be reaped by its close event. */ }
      });
      child.once('close', () => { ownedWorkers.delete(child); workerIdentities.delete(child); });
      return child;
    };
    const promise = cli.runDelivery(args, {
      createSourceDelivery: options => sourceFactory({ ...options, signal: controller.signal },
        { fork: observeFork }) });
    const operation = { controller, promise };
    activeRecoveries.add(operation);
    const status = { state: 'running' };
    if (workerStatuses.length === 8) workerStatuses.shift();
    workerStatuses.push(status);
    promise.then(result => {
      Object.assign(status, workerResultStatus(result));
      activeRecoveries.delete(operation);
    }, error => {
      const code = typeof error?.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(error.code) ? error.code : null;
      Object.assign(status, { state: 'rejected', errorCode: code });
      activeRecoveries.delete(operation);
    });
    return promise;
  }
  function fixtureSocketPath(name) {
    const socketPath = path.join(socketDirectory, name);
    assertSocketPath(socketPath, socketDirectory);
    if (fixtureSocketPaths.has(socketPath)) throw new Error('Duplicate owned fixture Unix socket path.');
    fixtureSocketPaths.add(socketPath);
    return socketPath;
  }
  function createBarrier() { return createEffectBarrier(fixtureSocketPath('effect.sock'), socketDirectory); }
  function attachBarrier(barrier) { saveConfig({ barrierSocket: barrier?.socketPath || null }); }
  function createAuthorizationBarrier() {
    return createAuthorizationBarrierServer(fixtureSocketPath('before-guard.sock'), socketDirectory);
  }
  function attachAuthorizationBarrier(barrier) {
    saveConfig({ authorizationBarrierSocket: barrier?.socketPath || null });
  }
  function armCut(stage) {
    const cutFile = path.join(outer, `cut-${stage}.json`);
    try { fs.unlinkSync(cutFile); } catch (_) { /* A fresh fixture normally has no cut record. */ }
    saveConfig({ barrierSocket: null, cutPhase: stage, cutFile });
    return cutFile;
  }
  function attempts() { return fs.existsSync(pushAttempts) ? JSON.parse(fs.readFileSync(pushAttempts, 'utf8')) : []; }
  function executedPush() { return fs.existsSync(pushExecuted) ? JSON.parse(fs.readFileSync(pushExecuted, 'utf8')) : null; }
  function failureDiagnostics() {
    try {
      return fs.readdirSync(workerRecords).filter(name => /^worker-[0-9]+-failure\.json$/.test(name)).slice(0, 8)
        .map(name => readRecoveryFailure(path.join(workerRecords, name)));
    } catch (_) { return [projectRecoveryFailure(null)]; }
  }
  function nativeFailureDiagnostics() { return readNativeVerifierDiagnostics(workerRecords); }
  function history(intentId) {
    const { createSourceJournal } = require(path.join(checkout, 'scripts/delivery/source-journal'));
    return createSourceJournal({ cwd: checkout }).readPushRecovery(intentId);
  }
  function replaceApproval(value) {
    const policy = require(path.join(checkout, 'scripts/delivery/source-push-recovery-policy'));
    writePrivate(approvalPath, policy.canonicalBytes(value));
  }
  function addDestinationCanary(oid) {
    git(bareRemote, ['update-ref', 'refs/heads/recovery-candidate', oid]);
    saveConfig({ destinationSha: oid });
  }
  function removePredecessorBinding() { fs.unlinkSync(path.join(nativePath, 'binding.json')); }
  function observeNativeProof() { saveConfig({ observeNativeProof: true }); }
  function nativeEvidenceSnapshot() { return treeBytes(nativePath); }
  function predecessorEvidenceUnchanged() {
    return fs.readFileSync(operationPath).equals(before.operation) &&
      fs.readFileSync(locatorPath).equals(before.locator) &&
      JSON.stringify(treeBytes(nativePath)) === JSON.stringify(before.native) &&
      fs.readFileSync(localOldRef).equals(before.localRef) && fs.readFileSync(remoteOldRef).equals(before.remoteRef);
  }
  function oldRefsUnchanged() {
    return git(checkout, ['rev-parse', 'refs/heads/stranded-source']) === before.localOid &&
      git(bareRemote, ['rev-parse', 'refs/heads/stranded-source']) === before.remoteOid;
  }
  function reservation() { return JSON.parse(fs.readFileSync(reservationPath, 'utf8')); }
  function destination() {
    try { return git(bareRemote, ['rev-parse', 'refs/heads/recovery-candidate']); }
    catch (_) { return '0'.repeat(head.length); }
  }
  async function cleanup() {
    try {
      const pending = [...activeRecoveries];
      for (const operation of pending) operation.controller.abort();
      const pendingSettlement = Promise.allSettled(pending.map(operation => operation.promise));
      const completed = await raceWithDeadline(pendingSettlement.then(() => true), 10000);
      if (completed === DEADLINE) {
        const { identity } = require(path.join(checkout, 'scripts/local-ci/delivery-supervision'));
        for (const child of [...ownedWorkers]) {
          if (child.exitCode !== null || child.signalCode !== null) continue;
          const owned = workerIdentities.get(child);
          if (!owned || owned.pid !== child.pid) throw new Error('Cannot verify recovery worker identity for teardown.');
          let current;
          try { current = identity(child.pid); }
          catch (error) {
            if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error;
          }
          if (current && (current.pid !== owned.pid || current.start !== owned.start || current.group !== owned.group ||
              current.parent !== owned.parent || owned.bootId !== bootId)) {
            throw new Error('Recovery worker identity changed before teardown.');
          }
          const recordPath = path.join(workerRecords, `worker-${child.pid}.json`);
          if (current && fs.existsSync(recordPath)) {
            const record = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
            if (record.pid !== owned.pid || record.start !== owned.start || record.group !== owned.group ||
                record.parent !== owned.parent || record.bootId !== owned.bootId) {
              throw new Error('Recovery worker record does not match the owned process.');
            }
          }
          const closed = waitForChildClose(child, { timeoutMs: 10000, message: 'Owned recovery worker did not close.' });
          if (current) child.kill('SIGKILL');
          await closed;
        }
        const settled = await raceWithDeadline(pendingSettlement.then(() => true), 10000);
        if (settled === DEADLINE) throw new Error('Recovery operations did not settle after owned-worker cleanup.');
      }
      if (ownedWorkers.size) throw new Error('Owned recovery workers remained after teardown.');
    } finally { emitNativeVerifierDiagnostics(); }
    restore();
    fs.rmSync(outer, { recursive: true, force: true });
  }

  return { outer, checkout, bareRemote, configPath, workerRecords, pin, oldPin: predecessorPin, candidate, acceptance, receipt,
    proof, hookSetup, predecessorId: predecessorNative.operation.operationId, predecessor, common, before,
    operationPath, locatorPath, reservationPath, nativePath, localOldRef, remoteOldRef,
    planPath, approvalPath, artifactPath, planningRequests, enter, restore, plan, writeApproval,
    recoveryArgs, autonomousRecoveryArgs, seamlessPushArgs, recover,
    recoverAutonomous: extraArgs => recover(autonomousRecoveryArgs(extraArgs)),
    pushSeamless: () => recover(seamlessPushArgs()),
    createBarrier, attachBarrier, createAuthorizationBarrier,
    attachAuthorizationBarrier, armCut, attempts, executedPush, workerStatus: () => workerStatuses.map(status => ({ ...status })),
    failureDiagnostics, nativeFailureDiagnostics,
    history, replaceApproval, addDestinationCanary, removePredecessorBinding, observeNativeProof,
    predecessorEvidenceUnchanged, nativeEvidenceSnapshot, oldRefsUnchanged, reservation, destination, cleanup };
}
module.exports = { createSourcePushRecoveryPublicNativeFixture };
