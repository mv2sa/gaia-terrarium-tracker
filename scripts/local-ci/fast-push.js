'use strict';

const path = require('path');
const { spawn } = require('child_process');
const { git, sourceIdentity } = require('./candidate-inputs');
const { resolveExactTrackingBase } = require('./initial-comparison-base');
const { hookEnvironment } = require('./hook-environment');
const { defaultToolRoot } = require('./toolset-profile');
const { warnIfOverSoftLimit } = require('../check-pr-size');

function runFastStages({ cwd, comparisonBase, signal }) {
  const env = hookEnvironment();
  const root = defaultToolRoot(cwd);
  Object.assign(env, {
    PATH: `${env.PATH}${path.delimiter}${path.join(root, 'launchers')}`,
    LOCAL_CI_COMPARISON_BASE: comparisonBase,
    npm_config_userconfig: '/dev/null', npm_config_globalconfig: path.join(root, 'npm-global.npmrc'),
    npm_config_script_shell: '/bin/sh', npm_config_update_notifier: 'false',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null'
  });
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['scripts/local-ci.js', 'structure', 'lint'],
      { cwd, env, detached: true, stdio: ['ignore', 'inherit', 'inherit'] });
    const abort = () => {
      // The stage runner waits synchronously on npm. Stop its whole private group.
      if (child.pid) {
        try { process.kill(-child.pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') reject(error); }
      }
    };
    signal?.addEventListener('abort', abort, { once: true });
    child.once('error', reject);
    child.once('close', code => {
      signal?.removeEventListener('abort', abort);
      resolve(code === 0);
    });
  });
}

async function fastPush({ cwd, tree, contexts, contextChecksImpl, stages, signal, sizeWarnImpl = warnIfOverSoftLimit }) {
  const comparisonBase = contexts[0].comparisonBase;
  function observe() {
    if (signal?.aborted) throw new Error('Pre-push interrupted.');
    const source = sourceIdentity(cwd);
    if (source.candidateTree !== tree || comparisonBase !== resolveExactTrackingBase(cwd, git)) {
      throw new Error('Outgoing tree or comparison base changed during pre-push validation.');
    }
    return source.sourceDigest;
  }
  const before = observe();
  const context = await contextChecksImpl({ cwd, contexts });
  if (context?.ok !== true || signal?.aborted) throw new Error('Fresh context checks did not pass.');
  if (await stages({ cwd, comparisonBase, signal }) !== true) throw new Error('Structure or lint did not pass.');
  if (observe() !== before) throw new Error('Candidate changed during pre-push validation.');
  const seenSizePairs = new Set();
  const hookEnv = hookEnvironment();
  for (const item of contexts) {
    if (!item?.commit || !item?.comparisonBase) continue;
    const key = `${item.comparisonBase}\0${item.commit}`;
    if (seenSizePairs.has(key)) continue;
    seenSizePairs.add(key);
    sizeWarnImpl({ cwd, base: item.comparisonBase, head: item.commit, env: hookEnv });
  }
  return { ok: true, tree, diagnostic: 'structure-lint' };
}

module.exports = { fastPush, runFastStages };
