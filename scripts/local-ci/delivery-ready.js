'use strict';

const { runCandidateDiagnostic } = require('./delivery-preflight');
const { validateHookReadiness, HOOK_CODES } = require('../delivery/hook-readiness');
const { resolveGithubCli } = require('../delivery/source-tools');

const GITHUB_PREREQUISITES = Object.freeze({
  TOOL_UNAVAILABLE: 'PREREQUISITE_GH_CLI_UNAVAILABLE',
  TOOL_UNTRUSTED: 'PREREQUISITE_GH_CLI_UNTRUSTED',
  TOOL_CHANGED: 'PREREQUISITE_GH_CLI_CHANGED'
});

function refused(error) {
  return { success: false, fullRun: false, receiptPublished: false, authority: false,
    fullGateRequired: true, mode: 'ready', selectedCoverageOnly: true, error, timings: [] };
}

function runDeliveryReady(options = {}) {
  const cwd = options.cwd || process.cwd();
  const env = options.env || process.env;
  const hookEnv = options.hookDisabled === true ? { ...env, HUSKY: '0' } : env;
  const validateHooks = options.validateHookReadinessImpl || validateHookReadiness;
  const resolveGithubCliImpl = options.resolveGithubCliImpl || resolveGithubCli;
  try {
    validateHooks({ cwd, env: hookEnv, fsImpl: options.fsImpl, run: options.hookRunImpl,
      execFileSyncImpl: options.execFileSyncImpl, nodePath: options.nodePath });
  } catch (error) {
    const code = Object.values(HOOK_CODES).includes(error?.code) ? error.code : HOOK_CODES.WIRING_INVALID;
    return Promise.resolve(refused(code));
  }
  try {
    resolveGithubCliImpl({ fsImpl: options.fsImpl }).verify();
  } catch (error) {
    return Promise.resolve(refused(GITHUB_PREREQUISITES[error?.code] || 'PREREQUISITE_GH_CLI_UNAVAILABLE'));
  }
  return (options.runCandidateDiagnosticImpl || runCandidateDiagnostic)({ ...options, cwd, env, mode: 'ready' });
}

module.exports = { runDeliveryReady, refused, GITHUB_PREREQUISITES };
