'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync, spawnSync } = require('child_process');
const {
  checkGitTagExists,
  checkGhcrTagExists,
  DUAL_IMAGE_REPOSITORIES,
  isStrictSemver,
  isFullRevision
} = require('../../lib/services/release-ledger');
const { assertReleasePublishable } = require('../release-ci/quarantined-releases');
const { sourceEnvironment } = require('./source-command');

const MAX_GIT_OUTPUT = 64 * 1024 * 1024;
const MAX_BLOB_OUTPUT = 16 * 1024 * 1024;
const AVAILABILITY_TIMEOUT_MS = 15000;

function fail(message) {
  throw new Error(message || 'Administrative acceptance evidence is unavailable.');
}

function gitEnvironment() {
  return {
    PATH: '/usr/bin:/bin',
    LC_ALL: 'C',
    LANG: 'C',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.fsmonitor',
    GIT_CONFIG_VALUE_0: 'false'
  };
}

function makeGit(cwd, gitImpl) {
  const run = args => gitImpl ? (gitImpl.length === 1 ? gitImpl(args) : gitImpl(cwd, args))
    : execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args], {
      cwd, env: gitEnvironment(), encoding: 'utf8', maxBuffer: MAX_GIT_OUTPUT
    });
  return {
    text(args) { return String(run(args)).trim(); },
    nulText(args) { return String(run(args)); },
    buffer(args, bufferImpl) {
      if (bufferImpl) return bufferImpl.length === 1 ? bufferImpl(args) : bufferImpl(cwd, args);
      return execFileSync('/usr/bin/git', ['-c', 'core.hooksPath=/dev/null', ...args], {
        cwd, env: gitEnvironment(), encoding: null, maxBuffer: MAX_BLOB_OUTPUT
      });
    }
  };
}

function parseJsonFile(file, bytes) {
  let value;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch (_) {
    fail(`${file} is not valid private JSON.`);
  }
  if (JSON.stringify(value) !== bytes.toString('utf8')) fail(`${file} is not canonical private JSON.`);
  return value;
}

function readGateSnapshots({ store, gitDir }) {
  const receiptFile = path.join(gitDir, 'ex02-full-gate', 'current.json');
  const receipt = store.readPrivateFile(receiptFile, 65536);
  return {
    receiptFile: receiptFile,
    receiptBytes: receipt.bytes,
    receipt: parseJsonFile('current.json', receipt.bytes)
  };
}

function sameGateBytes(first, second) {
  return first.receiptBytes.equals(second.receiptBytes);
}

function assertTrustedExecutable(executable, fsImpl = fs) {
  if (typeof executable !== 'string' || !path.isAbsolute(executable) || fsImpl.realpathSync(executable) !== executable) {
    fail('Qualified release-availability executable is unavailable.');
  }
  const stat = fsImpl.statSync(executable);
  if (!stat.isFile() || stat.uid !== 0 || !(stat.mode & 0o111) || (stat.mode & 0o022)) {
    fail('Qualified release-availability executable is not a trusted system file.');
  }
  for (let directory = path.dirname(executable); ; directory = path.dirname(directory)) {
    const ancestor = fsImpl.lstatSync(directory);
    if (!ancestor.isDirectory() || ancestor.isSymbolicLink() || ancestor.uid !== 0 || (ancestor.mode & 0o022)) {
      fail('Qualified release-availability executable ancestry is unsafe.');
    }
    if (directory === path.dirname(directory)) break;
  }
  return executable;
}

function availabilityResult(result, signal) {
  if (signal?.aborted || !result || result.error || result.signal || result.killed || result.incomplete ||
      !Number.isSafeInteger(result.status) || result.status < 0 || result.status > 255) {
    fail('Release availability command was cancelled, interrupted, oversized, or incomplete.');
  }
  const contents = ['stdout', 'stderr'].map(key => {
    const value = result[key];
    if (typeof value !== 'string' && !Buffer.isBuffer(value)) fail('Release availability output is incomplete.');
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
    const text = bytes.toString('utf8');
    if (bytes.length > 65536 || !Buffer.from(text).equals(bytes)) fail('Release availability output exceeded its bound or encoding.');
    return text;
  });
  if (Buffer.byteLength(contents.join('')) > 65536 ||
      /\b(?:unauthori[sz]ed|forbidden|denied|authentication|insufficient[_ ]scope|401|403)\b/i.test(contents.join('\n'))) {
    fail('Release availability authentication or output is unverified.');
  }
  return { status: result.status, stdout: contents[0], stderr: contents[1] };
}

function executeReadOnlyCommand({ executable, args, cwd, signal, timeout = AVAILABILITY_TIMEOUT_MS,
  fsImpl = fs, spawnSyncImpl = spawnSync }) {
  const command = assertTrustedExecutable(executable, fsImpl);
  if (signal?.aborted) fail('Release availability query cancelled.');
  const home = process.env.HOME || os.homedir();
  if (!path.isAbsolute(home)) fail('Operator authentication home is unavailable.');
  const environment = {
    ...sourceEnvironment({ home }),
    DOCKER_CLI_HINTS: 'false',
    PATH: `${path.dirname(command)}:/usr/bin:/bin`
  };
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > AVAILABILITY_TIMEOUT_MS) fail('Invalid availability deadline.');
  const result = spawnSyncImpl(command, args, { cwd, env: environment, encoding: null,
    timeout, maxBuffer: 65536, killSignal: 'SIGKILL', shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
  return availabilityResult(result, signal);
}

function checkReleaseAvailability({ candidate, version, revision, anchorRevision, cwd, now, boot, signal, execImpl,
  spawnSyncImpl = spawnSync, fsImpl = fs }) {
  if (!candidate?.execution || !isStrictSemver(version) || !isFullRevision(revision) || revision !== anchorRevision) {
    fail('Release availability inputs are invalid.');
  }
  try { assertReleasePublishable(version); }
  catch (_) { fail('Quarantined release versions cannot be reserved.'); }
  const exec = (command, args) => availabilityResult(execImpl ? execImpl(command, args) : executeReadOnlyCommand({
    executable: command === 'git' ? candidate.execution.git : candidate.execution.docker,
    args, cwd, signal, fsImpl, spawnSyncImpl
  }), signal);
  let git;
  const images = [];
  try {
    git = checkGitTagExists({ version, exec });
    for (const repository of DUAL_IMAGE_REPOSITORIES) {
      images.push({ repository, ...checkGhcrTagExists({ version, exec, imageRepository: repository }) });
    }
  } catch (_) {
    if (signal?.aborted) fail('Release availability query cancelled.');
    fail('Release tag availability is unknown; refusing candidate acceptance.');
  }
  if (git.exists || images.some(image => image.exists)) fail('Release version or image is already present; refusing candidate acceptance.');
  return {
    version: 1,
    releaseVersion: version,
    releaseRevision: revision,
    checkedAt: now(),
    boot,
    gitTagExists: false,
    imageResults: images.map(({ repository, exists }) => ({ repository, exists }))
  };
}

function sha256(bytes) {
  return require('crypto').createHash('sha256').update(bytes).digest('hex');
}

function verifyGateSnapshots(snapshots, anchor) {
  const receipt = snapshots.receipt;
  const root = anchor.rootReceipt;
  if (sha256(snapshots.receiptBytes) !== root.receiptSha256 || snapshots.receiptBytes.toString('utf8') !== root.rawReceipt ||
      receipt.runId !== root.runId || receipt.bootId !== root.bootId || receipt.startedAt !== root.startedAt ||
      receipt.endedAt !== root.endedAt || receipt.fingerprint !== root.fingerprint ||
      receipt.candidateTree !== root.candidateTree || receipt.comparisonBase !== root.comparisonBase) {
    fail('Original full-gate receipt changed or no longer matches the private anchor.');
  }
  for (const key of ['sourceDigest', 'policyDigest', 'dependencyDigest', 'toolchainDigest', 'environmentDigest']) {
    if (receipt[key] !== root[key]) fail('Original root component identity differs from its stored anchor.');
  }
}

module.exports = {
  MAX_GIT_OUTPUT,
  MAX_BLOB_OUTPUT,
  AVAILABILITY_TIMEOUT_MS,
  gitEnvironment,
  makeGit,
  parseJsonFile,
  readGateSnapshots,
  sameGateBytes,
  assertTrustedExecutable,
  executeReadOnlyCommand,
  checkReleaseAvailability,
  verifyGateSnapshots
};
