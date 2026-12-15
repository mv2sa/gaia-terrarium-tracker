'use strict';

const { HELP, ACTIONS, parseDeliveryArgs, prepareInputs } = require('./cli-args');
const { pin, savePrivate, INPUT_ISSUES } = require('./cli-inputs');
const { safeResult } = require('./cli-results');

function extractAction(args) {
  if (!Array.isArray(args) || !args.length) return 'unknown';
  const first = args[0];
  if (['source', 'release', 'deploy', 'gate', 'change', 'artifact', 'checkout', 'admin', 'delivery'].includes(first) && args[1]) {
    return `${first} ${args[1]}`;
  }
  return first || 'unknown';
}

async function runReviewPackage(options, deps) {
  const sourceFactory = deps.createSourceDelivery || require('./cli-process').sourceFactory;
  const source = sourceFactory({ cwd: options.cwd, reviewAssertions: options.reviewAssertions }, deps);
  const observed = await source.inspect({ base: options.pin.base, repo: options.pin.repo, adminEvidence: options.adminEvidence });
  if (observed?.ok !== true || !observed.pin ||
      ['repo', 'head', 'tree', 'branch', 'base', 'baseOid'].some(key => observed.pin[key] !== options.pin[key])) {
    throw new Error('Review pin is no longer current.');
  }
  const accepted = observed.acceptance;
  if (!accepted || accepted.reusable === false || accepted.candidateTree !== options.pin.tree ||
      accepted.comparisonBase !== options.pin.baseOid || typeof accepted.fingerprint !== 'string' ||
      !/^[a-f0-9]{64}$/.test(accepted.fingerprint) || typeof accepted.runId !== 'string' || !accepted.runId) {
    throw new Error('A reusable full-gate receipt is unavailable.');
  }
  return (deps.packageReview || require('./review-package').packageReview)({
    workspace: options.workspace,
    terminalMessageFile: options.terminalMessageFile,
    pin: options.pin,
    accepted: { fingerprint: accepted.fingerprint, runId: accepted.runId },
    identities: options.identities
  });
}

async function runAdminAnchorExport(options, deps) {
  const journalFactory = deps.createSourceJournal || require('./source-journal').createSourceJournal;
  const repository = options.repository || journalFactory({ cwd: options.cwd }).read(options.operationId).pin.repo;
  const readRemote = (deps.createReadonlyRemote || require('./readonly-remote').createReadonlyRemote)({
    cwd: options.cwd, repository, allowHistorical: true, signal: deps.signal
  });
  const { exportAnchor } = require('./admin-anchor');
  const { normalizeReviewAssertions, reviewAssertionsToEnv } = require('./review-assertions');
  const captureEnv = reviewAssertionsToEnv(normalizeReviewAssertions(options.reviewAssertions));
  let result;
  try {
    result = await (deps.exportAnchor || exportAnchor)({ cwd: options.cwd, mergeOperationId: options.operationId,
      review: options.localReview, ...(Object.keys(captureEnv).length ? { captureOptions: { env: captureEnv } } : {}),
      ...(options.output ? { output: options.output } : {}), readRemote, signal: deps.signal });
  } catch (error) {
    if (error?.code === 'ADMIN_ANCHOR_IMMUTABLE_OBJECT_UNAVAILABLE') {
      return { ok: false, authority: false, prerequisite: {
        category: 'immutable-object-unavailable', action: 'make-verified-object-available-locally'
      } };
    }
    throw error;
  }
  return { ok: true, anchorId: result.anchorId, authority: result.authority };
}

async function runAdminAction(options, deps) {
  if (options.action === 'anchor-export') return runAdminAnchorExport(options, deps);
  if (options.action === 'anchor-import') {
    const { importAnchor } = require('./admin-anchor');
    const result = await (deps.importAnchor || importAnchor)({ cwd: options.cwd, input: options.input });
    return { ok: true, anchorId: result.anchorId, authority: result.authority };
  }
  const { action: _, ...inputs } = options;
  return (deps.adminValidate || require('./cli-process').adminValidate)(inputs, deps);
}

async function maybeHandoffMergedSource(result, options, inputs, deps) {
  if (result?.merged !== true || result?.outcome !== 'verified' ||
      !/^[a-f0-9]{32}$/.test(result.operationId || '') || result.reviewPolicy !== 'local-independent-v1' ||
      inputs.reviewPolicy !== 'local-independent-v1' || !inputs.localReview || inputs.adminEvidence) return result;
  try {
    const anchor = await runAdminAnchorExport({ cwd: options.cwd, operationId: result.operationId,
      localReview: inputs.localReview, reviewAssertions: options.reviewAssertions, repository: inputs.pin.repo }, deps);
    if (anchor.ok !== true || anchor.authority !== false || !/^[a-f0-9]{64}$/.test(anchor.anchorId || '')) {
      return { ...result, releaseHandoffBlocked: true, anchorHandoff: {
        status: 'incomplete', category: anchor.prerequisite?.category === 'immutable-object-unavailable'
          ? 'immutable-object-unavailable' : 'refused', authority: false
      } };
    }
    return { ...result, anchorHandoff: { status: 'registered', anchorId: anchor.anchorId, authority: false } };
  } catch (error) {
    const categories = { ADMIN_ANCHOR_IMMUTABLE_OBJECT_UNAVAILABLE: 'immutable-object-unavailable',
      ADMIN_ANCHOR_CANCELLED: 'cancelled', ADMIN_ANCHOR_SHARED_BASE_DIVERGED: 'shared-base-diverged',
      ADMIN_ANCHOR_CONTEXT_CONTRADICTORY: 'accepted-context-contradictory' };
    return { ...result, releaseHandoffBlocked: true,
      anchorHandoff: { status: 'incomplete', category: categories[error?.code] || 'refused', authority: false } };
  }
}

function checkoutPreparationFailure(error) {
  const { HOOK_CODES } = require('./hook-readiness');
  const hookCode = Object.values(HOOK_CODES).includes(error?.code) ? error.code : undefined;
  const preparationState = ['partial-or-uncertain', 'unchanged'].includes(error?.preparationState)
    ? error.preparationState : (hookCode ? 'unchanged' : undefined);
  return { exitCode: 1, result: safeResult({ ok: false, hookCode, preparationState }, 'checkout prepare') };
}

function operationFailure(action, error) {
  if (action === 'checkout prepare') return checkoutPreparationFailure(error);
  if (action === 'source recovery-plan' || action === 'source recover-push') {
    return { exitCode: 1, result: safeResult(require('./source-errors').failure(error), action) };
  }
  return { exitCode: 1, result: { ok: false, code: 'DELIVERY_OPERATION_REFUSED',
    ...(action === 'artifact review-package' && error.cleanupUnknown === true ? { cleanupUnknown: true } : {}),
    ...(action === 'release plan' ? { publicationAuthorization: false, deploymentAuthorization: false } : {}),
    ...(action.startsWith('admin ') ? { authority: false, readOnly: action === 'admin anchor-import',
      ...(action === 'admin validate' ? { fullRun: false, receiptPublished: false } : {}) } : {}),
    message: 'Operation refused. Inspect prerequisites and bound state; no automatic retry or repair was attempted.' } };
}

async function runDeployReadiness(options, deps) {
  const { checkDeployReadiness } = require('./deploy-readiness');
  const { collectDeployReadinessObservations } = require('./deploy-readiness-docker');
  const collector = deps.collectDeployReadinessObservations || collectDeployReadinessObservations;
  const runtimeObservations = await collector({ request: options.request, home: deps.home, fsImpl: deps.fs, runImpl: deps.run });
  return (deps.checkDeployReadiness || checkDeployReadiness)({
    installation: options.request.installation,
    stateDir: options.request.stateDir,
    composeFiles: options.request.composeFiles,
    runtimeObservations
  });
}

async function runReleasePreview(options, deps) {
  const { previewRelease } = require('./release-preview');
  const remote = (deps.createReadonlyRemote || require('./readonly-remote').createReadonlyRemote)({ cwd: options.cwd });
  return (deps.previewRelease || previewRelease)({ cwd: options.cwd, ...options.request, remote });
}

// Factories are loaded only after the complete argument/file boundary is validated.
async function runDelivery(args, deps = {}) {
  let parsed;
  try {
    parsed = prepareInputs(parseDeliveryArgs(args), deps);
  } catch (err) {
    const rawAction = extractAction(args);
    const action = ACTIONS && ACTIONS[rawAction] ? rawAction : 'unknown';
    const inputIssue = err?.inputIssue && INPUT_ISSUES.has(err.inputIssue)
      ? err.inputIssue
      : 'invalid';
    return {
      exitCode: 2,
      result: {
        ok: false,
        code: 'DELIVERY_INVALID_INPUT',
        action,
        inputIssue,
        message: 'Invalid command, flags or private input files. Use --help.'
      }
    };
  }
  if (parsed.help) return { exitCode: 0, result: { ok: true, help: HELP } };
  const { action, options } = parsed;
  try {
    let result;
    if (action === 'doctor') {
      result = await (deps.inspectDoctor || require('../local-ci/doctor').inspectDoctor)(options);
    } else if (action === 'setup') {
      result = await (deps.setup ? deps.setup(options) : require('./cli-process').setup(options, deps));
    } else if (action === 'validate' || action === 'preflight') {
      result = await (deps[action] || require('./cli-process')[action])(options);
    } else if (action === 'delivery ready') {
      result = await (deps.ready || require('./cli-process').ready)(options, deps);
    } else if (action === 'gate status') {
      const { gateStatus } = require('../local-ci/gate-status');
      result = await (deps.gateStatus || gateStatus)({ cwd: options.cwd });
    } else if (action === 'deploy readiness') {
      result = await runDeployReadiness(options, deps);
    } else if (action === 'change impact') {
      const { analyzeChangeImpact } = require('./change-impact');
      result = await (deps.analyzeChangeImpact || analyzeChangeImpact)({
        cwd: options.cwd,
        base: options.base,
        commit: options.commit
      });
    } else if (action === 'artifact scaffold') {
      const { scaffoldWorkspaceArtifacts } = require('./artifact-scaffold');
      result = await (deps.scaffoldWorkspaceArtifacts || scaffoldWorkspaceArtifacts)({
        workspaceDir: options.workspace,
        deployRequest: options.request || null,
        deployBinding: options.plan || null
      });
    } else if (action === 'checkout prepare') {
      result = await (deps.prepareCheckout || require('./checkout-prepare').prepareCheckout)({ cwd: options.cwd });
    } else if (action === 'artifact review-package') {
      result = await runReviewPackage(options, deps);
    } else if (action.startsWith('source ')) {
      const api = (deps.createSourceDelivery || require('./cli-process').sourceFactory)({
        cwd: options.cwd,
        ...(options.stateDir ? { stateDir: options.stateDir } : {}),
        ...(options.reviewAssertions ? { reviewAssertions: options.reviewAssertions } : {})
      });
      const command = action.slice('source '.length);
      const method = command === 'recovery-plan' ? 'recoveryPlan' : command === 'recover-push' ? 'recoverPush' : command;
      const inputs = method === 'recoveryPlan' ? { operationId: options.operationId, pinPath: options.pinPath,
        pinInput: options.pinInput,
        ...(options.localReviewPath ? { localReviewPath: options.localReviewPath, localReviewInput: options.localReviewInput } : {}),
        output: options.output, ...(options.adminEvidence ? { adminEvidence: options.adminEvidence } : {}) }
        : method === 'recoverPush' ? (options.planPath
          ? { planPath: options.planPath, planInput: options.planInput,
            ...(options.approvalPath ? { approvalPath: options.approvalPath, approvalInput: options.approvalInput } : {}) }
          : { pinPath: options.pinPath, pinInput: options.pinInput,
            ...(options.operationId ? { operationId: options.operationId } : {}),
            ...(options.localReviewPath ? { localReviewPath: options.localReviewPath, localReviewInput: options.localReviewInput } : {}),
            ...(options.adminEvidence ? { adminEvidence: options.adminEvidence } : {}) })
        : method === 'inspect' ? { ...(options.base ? { base: options.base } : {}), ...(options.repo ? { repo: options.repo } : {}),
          ...(options.adminEvidence ? { adminEvidence: options.adminEvidence } : {}) }
        : method === 'status' ? (options.resumeFile ? { resumeFile: options.resumeFile } : {}) : method === 'reconcile' ? { operationId: options.operationId }
        : { pin: options.pin, ...(options.number ? { number: options.number } : {}),
           ...(options.adminEvidence ? { adminEvidence: options.adminEvidence } : {}),
          ...(options.resumeFile ? { resumeFile: options.resumeFile } : {}),
          ...(options.afterOperationId ? { afterOperationId: options.afterOperationId } : {}),
          ...(options.title !== undefined ? { title: options.title, body: options.body } : {}),
          ...(options.issueDisposition ? { issueDisposition: options.issueDisposition } : {}),
          ...(options['owner-ack'] ? { operatorAcknowledgment: options['owner-ack'] } : {}),
          ...(options.reviewPolicy ? { reviewPolicy: options.reviewPolicy, localReview: options['local-review'] } : {}) };
      result = await api[method](inputs);
      if (method === 'merge') result = await maybeHandoffMergedSource(result, options, inputs, deps);
      if (method === 'inspect' && result?.ok === true && options.output) savePrivate(options.output, pin(result.pin));
    } else if (action === 'release plan') {
      const api = (deps.createReleaseDelivery || require('./release-plan').createReleaseDelivery)({ cwd: options.cwd });
      result = await api.plan(options.request);
    } else if (action === 'release preview') {
      result = await runReleasePreview(options, deps);
    } else if (action.startsWith('admin ')) {
      result = await runAdminAction({ ...options, action: action.split(' ')[1] }, deps);
    } else {
      const api = (deps.createImageDeployment || require('./deploy-image').createImageDeployment)({});
      const method = action.split(' ')[1];
      const inputs = method === 'plan' ? options.request : { ...options.plan,
        ...(options.approval || {}), ...(options['owner-ack'] || {}), ...(options.mode ? { mode: options.mode } : {}) };
      result = await api[method](inputs);
    }
    const safe = safeResult(result, action);
    // A post-merge handoff refusal is a nonzero result, not a denial that merge occurred.
    if (result?.merged === true) safe.merged = true;
    if (result?.releaseHandoffBlocked === true) safe.releaseHandoffBlocked = true;
    if (action === 'doctor' && result?.success === false) {
      safe.checks = result.checks; safe.readOnly = true;
    }
    const exitCode = action === 'deploy readiness'
      ? (safe.ok && (!safe.blockerCount || safe.blockerCount === 0) ? 0 : 1)
      : (safe.ok ? 0 : 1);
    return { exitCode, result: safe };
  } catch (error) {
    return operationFailure(action, error);
  }
}
module.exports = { runDelivery };
