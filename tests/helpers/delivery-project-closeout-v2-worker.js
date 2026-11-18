'use strict';

const fs = require('fs');
const path = require('path');
const { installWorker } = require('../../scripts/delivery/cli-worker');
const { captureCandidate } = require('../../scripts/local-ci/candidate-inputs');
const { resolveGateToolset } = require('../../scripts/local-ci/toolchain-inputs');
const { defaultToolRoot } = require('../../scripts/local-ci/toolset-profile');
const { validateProjectCloseoutCandidate: validateCandidate } = require('../../scripts/delivery/project-closeout-acceptance');

function fixtureFile() {
  const file = process.env.PROJECT_CLOSEOUT_V2_REMOTE_FIXTURE;
  if (typeof file !== 'string' || !path.isAbsolute(file) || path.normalize(file) !== file || fs.realpathSync(file) !== file) {
    throw new Error('Project closeout fixture remote is unavailable.');
  }
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o077) || stat.nlink !== 1) {
    throw new Error('Project closeout fixture remote is unsafe.');
  }
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (value.version !== 1 || !/^[a-f0-9]{40}$/.test(value.base || '')) throw new Error('Project closeout fixture remote is invalid.');
  return value;
}

function toolsetRepository() {
  const value = process.env.PROJECT_CLOSEOUT_V2_TOOLSET_REPO;
  if (typeof value !== 'string' || !path.isAbsolute(value) || path.normalize(value) !== value || fs.realpathSync(value) !== value) {
    throw new Error('Project closeout controlled toolset fixture is unavailable.');
  }
  return value;
}

const readRemote = async request => {
  if (!request || request.method !== 'GET' || Object.keys(request).sort().join(',') !== 'endpoint,method' ||
      request.endpoint !== 'repos/owner/repo/git/ref/heads/master') throw new Error('Fixture remote request refused.');
  return { object: { sha: fixtureFile().base } };
};

let reconnectTools;
function captureCandidateImpl({ cwd }) {
  const sourceRoot = toolsetRepository();
  return captureCandidate({ cwd, resolveToolset: options => {
    if (options?.readOnly !== true) throw new Error('Snapshot toolset resolution must be read-only.');
    const toolRoot = defaultToolRoot(sourceRoot);
    if (process.env.PROJECT_CLOSEOUT_V2_RECONNECT_CAPTURE === '1') {
      return reconnectTools ||= resolveGateToolset({ cwd: sourceRoot, toolRoot, readOnly: true });
    }
    return resolveGateToolset({ cwd: sourceRoot, toolRoot, readOnly: true });
  } });
}

async function validateProjectCloseoutCandidate(options) {
  try { return await validateCandidate(options); }
  catch (error) {
    const file = process.env.PROJECT_CLOSEOUT_V2_DIAGNOSTIC;
    if (typeof file === 'string' && path.isAbsolute(file) && path.normalize(file) === file) {
      const repoRoot = toolsetRepository();
      const message = String(error?.message || 'unknown')
        .replaceAll(repoRoot, '<repo>')
        .replace(/\/(?:[^\s/]+\/)+[^\s]*/g, '<path>');
      try { fs.writeFileSync(file, JSON.stringify({ name: error?.name || 'Error', code: error?.code || null,
        cleanupUnknown: error?.cleanupUnknown === true, message }), { flag: 'wx', mode: 0o600 }); }
      catch (_) { /* Test-only diagnostic is best-effort and never replaces refusal. */ }
    }
    throw error;
  }
}

installWorker(process, {
  createProjectCloseoutRemoteImpl: () => readRemote,
  captureProjectCloseoutCandidateImpl: captureCandidateImpl,
  validateProjectCloseoutCandidate
});
