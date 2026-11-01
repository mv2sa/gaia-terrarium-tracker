'use strict';

const { HELP, ACTIONS, parseDeliveryArgs, prepareInputs } = require('./cli-args');
const { pin, savePrivate, INPUT_ISSUES } = require('./cli-inputs');
const { safeResult } = require('./cli-results');

function extractAction(args) {
  if (!Array.isArray(args) || !args.length) return 'unknown';
  const first = args[0];
  if (['source', 'release', 'deploy', 'gate', 'change', 'artifact'].includes(first) && args[1]) {
    return `${first} ${args[1]}`;
  }
  return first || 'unknown';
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
    } else if (action === 'gate status') {
      const { gateStatus } = require('../local-ci/gate-status');
      result = await (deps.gateStatus || gateStatus)({ cwd: options.cwd });
    } else if (action === 'deploy readiness') {
      const { checkDeployReadiness } = require('./deploy-readiness');
      const { collectDeployReadinessObservations } = require('./deploy-readiness-docker');
      const collector = deps.collectDeployReadinessObservations || collectDeployReadinessObservations;
      const runtimeObservations = await collector({
        request: options.request,
        home: deps.home,
        fsImpl: deps.fs,
        runImpl: deps.run
      });
      result = await (deps.checkDeployReadiness || checkDeployReadiness)({
        installation: options.request.installation,
        stateDir: options.request.stateDir,
        composeFiles: options.request.composeFiles,
        runtimeObservations
      });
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
    } else if (action.startsWith('source ')) {
      const api = (deps.createSourceDelivery || require('./cli-process').sourceFactory)({
        cwd: options.cwd,
        ...(options.stateDir ? { stateDir: options.stateDir } : {}),
        ...(options.reviewAssertions ? { reviewAssertions: options.reviewAssertions } : {})
      });
      const method = action.split(' ')[1];
      const inputs = method === 'inspect' ? { ...(options.base ? { base: options.base } : {}), ...(options.repo ? { repo: options.repo } : {}) }
        : method === 'status' ? {} : method === 'reconcile' ? { operationId: options.operationId }
        : { pin: options.pin, ...(options.number ? { number: options.number } : {}),
          ...(options.afterOperationId ? { afterOperationId: options.afterOperationId } : {}),
          ...(options.title !== undefined ? { title: options.title, body: options.body } : {}),
          ...(options['owner-ack'] ? { operatorAcknowledgment: options['owner-ack'] } : {}),
          ...(options.reviewPolicy ? { reviewPolicy: options.reviewPolicy, localReview: options['local-review'] } : {}) };
      result = await api[method](inputs);
      if (method === 'inspect' && result?.ok === true && options.output) savePrivate(options.output, pin(result.pin));
    } else if (action === 'release plan') {
      const api = (deps.createReleaseDelivery || require('./release-plan').createReleaseDelivery)({ cwd: options.cwd });
      result = await api.plan(options.request);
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
  } catch (_) {
    return { exitCode: 1, result: { ok: false, code: 'DELIVERY_OPERATION_REFUSED',
      ...(action === 'release plan' ? { publicationAuthorization: false, deploymentAuthorization: false } : {}),
      message: 'Operation refused. Inspect prerequisites and bound state; no automatic retry or repair was attempted.' } };
  }
}
module.exports = { runDelivery };
