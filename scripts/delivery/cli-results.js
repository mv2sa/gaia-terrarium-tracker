'use strict';

const SOURCE_CATEGORIES = new Set(['argument', 'local-state', 'remote', 'receipt', 'head', 'base', 'tree', 'review',
  'checks-unknown', 'checks-pending', 'checks-failed', 'protection', 'push', 'pr', 'merge', 'concurrent']);
const DEPLOY_CODES = new Set(['DEPLOY_UNSAFE', 'DEPLOY_FAILED', 'DEPLOY_PROCESS', 'DEPLOY_DAEMON', 'DEPLOY_PATH',
  'DEPLOY_DURABILITY', 'DEPLOY_LOCKED', 'DEPLOY_STATE_LOCATION', 'DEPLOY_PLAN', 'DEPLOY_DRIFT', 'DEPLOY_IMAGE',
  'DEPLOY_APPROVAL', 'DEPLOY_EXISTING_STATE', 'DEPLOY_ENVELOPE', 'DEPLOY_NO_CHANGE', 'DEPLOY_COMPATIBILITY',
  'DEPLOY_RECOVERY_STATE', 'DEPLOY_ENV', 'DEPLOY_HEALTH_POLICY', 'DEPLOY_INPUT', 'DEPLOY_PROFILE',
  'DEPLOY_RUNTIME_IDENTITY', 'DEPLOY_RUNTIME_ENVELOPE', 'DEPLOY_API_IDENTITY', 'DEPLOY_HEALTH', 'DEPLOY_TOOLING',
  'DEPLOY_REVIEW', 'DEPLOY_RECOVERY_RUNTIME', 'DEPLOY_RECOVERY_DRIFT']);
const COMPONENTS = new Set(['source-tree', 'source-bytes', 'gate-policy', 'dependencies', 'toolchain',
  'environment-policy', 'comparison-base', 'missing-identity', 'aggregate-identity']);
const RELEASE_CATEGORIES = new Set(['argument', 'ledger', 'source', 'registry', 'metadata', 'changed']);

function coordinatorDiagnostics(result) {
  const safe = {};
  if (['passed', 'failed', 'unavailable'].includes(result?.coordinatorStatus)) safe.coordinatorStatus = result.coordinatorStatus;
  for (const key of ['drift', 'receiptDrift']) if (Array.isArray(result?.[key])) {
    safe[key] = [...new Set(result[key].filter(value => COMPONENTS.has(value)))];
  }
  return safe;
}
function safeResult(result, action) {
  if (!result || (action === 'doctor' ? result.success !== true : result.ok !== true)) {
    const safe = { ok: false, code: 'DELIVERY_OPERATION_REFUSED' };
    if (action.startsWith('source ') && SOURCE_CATEGORIES.has(result?.error?.category)) safe.error = { category: result.error.category };
    if (action.startsWith('deploy ') && DEPLOY_CODES.has(result?.code)) safe.code = result.code;
    if (action === 'release plan') {
      if (RELEASE_CATEGORIES.has(result?.error?.category)) safe.error = { category: result.error.category };
      safe.publicationAuthorization = false; safe.deploymentAuthorization = false;
    }
    if (action === 'validate') Object.assign(safe, coordinatorDiagnostics(result));
    return safe;
  }
  const fields = action === 'doctor' ? ['version', 'readOnly', 'success', 'checks'] : action === 'validate'
    ? ['reused', 'candidateTree', 'fingerprint', 'runId'] : action === 'setup' ? []
      : action === 'release plan' ? ['version', 'revision', 'indexDigest', 'platform', 'manifestDigest', 'imageRef', 'verified']
      : action.startsWith('source ') ? ['pin', 'acceptance', 'protection', 'pushed', 'number', 'created', 'merged', 'mergedCommit', 'mergedTree',
        'baseMoved', 'enforcement', 'reviewPolicy', 'reviewEvidence', 'remotePolicyState', 'releaseHandoffBlocked']
        : ['planHash', 'plan', 'approvalId', 'scope', 'attestationOnly', 'phase', 'verified', 'config', 'child', 'index',
          'runtimeStarted', 'reviewSha256', 'reviewerSession', 'ownerSession', 'trust'];
  const safe = { ok: result.releaseHandoffBlocked !== true,
    ...Object.fromEntries(fields.filter(key => Object.hasOwn(result, key)).map(key => [key, result[key]])) };
  if (action === 'validate') Object.assign(safe, coordinatorDiagnostics(result));
  if (action === 'release plan') { safe.publicationAuthorization = false; safe.deploymentAuthorization = false; }
  return safe;
}
module.exports = { safeResult, coordinatorDiagnostics };
