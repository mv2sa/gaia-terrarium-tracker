'use strict';

const { connectSupervision, POLICY } = require('../local-ci/delivery-supervision');

function historicalAdminRemote(options, dependencies, signal) {
  const { createAdminStore } = require('./admin-store');
  const { repository } = require('./source-state');
  const { git } = require('../local-ci/candidate-inputs');
  const anchor = createAdminStore({ cwd: options.cwd }).readAnchor(options.anchorId);
  const currentRepository = repository(git(options.cwd, ['remote', 'get-url', 'origin']).trim());
  if (currentRepository !== anchor.repo) throw new Error('Administrative historical repository binding differs.');
  return (dependencies.createReadonlyRemote || require('./readonly-remote').createReadonlyRemote)({
    cwd: options.cwd, repository: anchor.repo, allowHistorical: true, signal, home: process.env.HOME
  });
}

function projectCloseoutRemote(options, dependencies, signal) {
  if (typeof dependencies.createProjectCloseoutRemoteImpl === 'function') {
    return dependencies.createProjectCloseoutRemoteImpl({ cwd: options.cwd, signal });
  }
  const createReadonlyRemote = dependencies.createReadonlyRemote || require('./readonly-remote').createReadonlyRemote;
  return createReadonlyRemote({ cwd: options.cwd, signal, home: process.env.HOME });
}

const RECOVERY_FILE_KEYS = ['path', 'device', 'inode', 'uid', 'mode', 'nlink', 'size', 'mtimeNs', 'ctimeNs', 'sha256'];
function validRecoveryFile(value, limit, uid) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).sort().join(',') === [...RECOVERY_FILE_KEYS].sort().join(',') &&
    typeof value.path === 'string' && require('path').isAbsolute(value.path) && require('path').normalize(value.path) === value.path &&
    /^(?:0|[1-9][0-9]{0,31})$/.test(value.device) && /^[1-9][0-9]{0,31}$/.test(value.inode) &&
    value.uid === uid && value.mode === 0o600 && value.nlink === 1 && Number.isSafeInteger(value.size) &&
    value.size > 0 && value.size <= limit && /^(?:0|[1-9][0-9]{0,31})$/.test(value.mtimeNs) &&
    /^(?:0|[1-9][0-9]{0,31})$/.test(value.ctimeNs) && /^[a-f0-9]{64}$/.test(value.sha256);
}
function validRecoveryOptions(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options) || options.cwd !== process.cwd()) return false;
  const keys = Object.keys(options);
  const uid = process.getuid();
  const hasReviewAssertions = Object.hasOwn(options, 'reviewAssertions');
  if (Object.hasOwn(options, 'planPath') || Object.hasOwn(options, 'planInput')) {
    const hasApproval = Object.hasOwn(options, 'approvalPath') || Object.hasOwn(options, 'approvalInput');
    const expected = ['cwd', 'planPath', 'planInput',
      ...(hasApproval ? ['approvalPath', 'approvalInput'] : []),
      ...(hasReviewAssertions ? ['reviewAssertions'] : [])].sort().join(',');
    return keys.sort().join(',') === expected &&
      options.planPath === options.planInput?.path &&
      validRecoveryFile(options.planInput, 262144, uid) &&
      (!hasApproval || (options.approvalPath === options.approvalInput?.path &&
        validRecoveryFile(options.approvalInput, 16384, uid)));
  }
  const hasOperationId = Object.hasOwn(options, 'operationId');
  const hasLocalReview = Object.hasOwn(options, 'localReviewPath') || Object.hasOwn(options, 'localReviewInput');
  const hasAdminEvidence = Object.hasOwn(options, 'adminEvidence');
  const expected = ['cwd', 'pinPath', 'pinInput',
    ...(hasOperationId ? ['operationId'] : []),
    ...(hasLocalReview ? ['localReviewPath', 'localReviewInput'] : []),
    ...(hasAdminEvidence ? ['adminEvidence'] : []),
    ...(hasReviewAssertions ? ['reviewAssertions'] : [])].sort().join(',');
  return keys.sort().join(',') === expected &&
    options.pinPath === options.pinInput?.path &&
    validRecoveryFile(options.pinInput, 65536, uid) &&
    (!hasOperationId || (typeof options.operationId === 'string' && /^[a-f0-9]{32}$/.test(options.operationId))) &&
    (!hasLocalReview || (options.localReviewPath === options.localReviewInput?.path &&
      validRecoveryFile(options.localReviewInput, 65536, uid))) &&
    (!hasAdminEvidence || (typeof options.adminEvidence === 'string' && /^[a-f0-9]{64}$/.test(options.adminEvidence)));
}

function closeoutFailureDiagnostic(value) {
  try {
    const { failureDiagnosticProperty, projectFailureDiagnostic } = require('./failure-diagnostic');
    const property = failureDiagnosticProperty(value);
    if (!property.present || !property.valid) return null;
    const { PROFILE_COMMAND_IDS } = require('./project-closeout-profile');
    const diagnostic = projectFailureDiagnostic(property.value, {
      expectedDomain: 'project-closeout-v2',
      expectedStage: 'profile-command',
      commandIds: PROFILE_COMMAND_IDS
    });
    return diagnostic && diagnostic.commandId && ['unknown', 'fixed-command-failed'].includes(diagnostic.cause)
      ? diagnostic : null;
  } catch (_) {
    return null;
  }
}

// Private fixed coordinator child: command output never enters terminal JSON.
function installWorker(channel = process, dependencies = {}) {
  const controller = new AbortController();
  let started = false, requestId, terminal = false, poisoned = false, supervision;
  const send = (type, fields = {}, callback) => {
    if (!channel.connected) return controller.abort();
    channel.send({ version: 1, requestId, type, ...fields }, callback || (() => {}));
  };
  const abort = () => {
    controller.abort();
    if (started && !terminal) send('cancelling');
  };
  const disconnect = () => {
    controller.abort();
    // IPC loss is loss of the foreground owner. Ordinary descendants share our
    // detached group; hook coordinators receive TERM and cancel their snapshots.
    if (channel !== process) return;
    try {
      const { identity } = require('../local-ci/delivery-supervision');
      if (identity(process.pid).group === process.pid) {
        process.kill(-process.pid, 'SIGTERM');
        setTimeout(() => { try { process.kill(-process.pid, 'SIGKILL'); } catch (_) { /* Already gone. */ } }, POLICY.termMs);
      }
    } catch (_) { /* Parent supervisor must retain unknown cleanup if unconfirmed. */ }
  };
  const fail = () => { poisoned = true; abort(); };
  const finish = (value, diagnosticMode = null) => {
    if (terminal) return;
    terminal = true;
    const primaryDiagnostic = closeoutFailureDiagnostic(value);
    if (controller.signal.aborted || supervision?.signal.aborted || poisoned) value = diagnosticMode
      ? { ...value, ok: false, success: false,
        error: value.error || (diagnosticMode === 'ready' ? 'READY_CANCELLED' : 'PREFLIGHT_CANCELLED') }
      : { ok: false, ...(primaryDiagnostic ? { failureDiagnostic: primaryDiagnostic } : {}) };
    try { supervision?.close(); }
    catch (cleanupError) {
      if (!primaryDiagnostic) throw cleanupError;
      value = { ...value, failureDiagnostic: { ...primaryDiagnostic, cleanupCertain: false } };
    }
    channel.exitCode = value.ok ? 0 : 1;
    send('result', { value }, () => { if (channel.connected) channel.disconnect(); });
    channel.removeListener('message', receive);
    channel.removeListener('SIGTERM', abort); channel.removeListener('SIGINT', abort);
    channel.removeListener('disconnect', disconnect);
  };
  async function receive(message) {
    const frameLimit = message?.type === 'start' && message.action === 'source' && message.method === 'pr' ? 8 * 1024 * 1024 : 65536;
    if (!message || Buffer.byteLength(JSON.stringify(message)) > frameLimit || message.version !== 1 || typeof message.requestId !== 'string'
        || !/^[a-f0-9]{32}$/.test(message.requestId)) return fail();
    if (started) {
      if (message.requestId === requestId && message.type === 'cancel'
          && Object.keys(message).sort().join(',') === 'requestId,type,version' && !controller.signal.aborted) return abort();
      return fail();
    }
    if (message.type !== 'start' || Object.keys(message).sort().join(',') !== 'action,control,method,options,requestId,type,version'
         || !['validate', 'preflight', 'ready', 'source', 'admin'].includes(message.action) || !message.options || typeof message.options !== 'object'
         || (['validate', 'preflight', 'ready'].includes(message.action) && message.method !== null)
          || (message.action === 'ready' && Object.keys(message.options).some(key =>
            !['cwd', 'scratchParent', 'hookDisabled', 'reviewAssertions', 'cohort'].includes(key) ||
            key === 'hookDisabled' && typeof message.options[key] !== 'boolean' ||
            key === 'cohort' && !['native', 'browser'].includes(message.options[key])))
         || (message.action === 'admin' && message.method !== 'validate')
         || (message.action === 'source' && !['inspect', 'push', 'pr', 'merge', 'status', 'reconcile', 'recoverPush'].includes(message.method))
         || (message.action === 'source' && message.method === 'recoverPush' && !validRecoveryOptions(message.options))) return fail();
    let validAssertions;
    if (Object.hasOwn(message.options, 'reviewAssertions')) {
      try {
        const { normalizeReviewAssertions } = require('./review-assertions');
        validAssertions = normalizeReviewAssertions(message.options.reviewAssertions);
      } catch (_) {
        return fail();
      }
    }
    started = true; requestId = message.requestId;
    clearTimeout(startup);
    try {
      supervision = await (dependencies.connectSupervision || connectSupervision)(message.control, { signal: controller.signal });
      send('ready');
      const began = performance.now();
      send('progress', { phase: 'running', elapsedMs: 0 });
      const value = await supervision.run(async () => {
        if (validAssertions?.designReviewed === true) {
          process.env.DESIGN_REVIEWED = '1';
        } else {
          delete process.env.DESIGN_REVIEWED;
        }
        if (message.action === 'preflight') {
          const runDeliveryPreflight = dependencies.runDeliveryPreflight || require('../local-ci/delivery-preflight').runDeliveryPreflight;
          const { reviewAssertions: _, ...preflightOptions } = message.options;
          const result = await runDeliveryPreflight({ ...preflightOptions, signal: supervision.signal });
          return { ...result, ok: result.success === true };
        }
        if (message.action === 'ready') {
          const runDeliveryReady = dependencies.runDeliveryReady || require('../local-ci/delivery-ready').runDeliveryReady;
          const { reviewAssertions: _, ...readyOptions } = message.options;
          const result = await runDeliveryReady({ ...readyOptions, signal: supervision.signal });
          return { ...result, ok: result.success === true };
        }
        if (message.action === 'validate') {
          const ensureFullGate = dependencies.ensureFullGate || require('../local-ci/full-gate').ensureFullGate;
          const { reviewAssertions: _, ...validateOptions } = message.options;
          const result = await ensureFullGate({ ...validateOptions, signal: supervision.signal });
          const diagnostics = require('./cli-results').coordinatorDiagnostics({ ...result,
            coordinatorStatus: result.success === true ? 'passed' : 'failed' });
          return result.success === true ? { ok: true, reused: result.reused === true,
            candidateTree: result.candidateTree, fingerprint: result.fingerprint, runId: result.runId, ...diagnostics }
            : { ok: false, ...diagnostics };
        }
        if (message.action === 'admin') {
          const { PROJECT_CLOSEOUT_V2_CLASS, RELEASE_RESERVATION_V2_CLASS, SELECTABLE_CLASSES } = require('./admin-change-policy');
          const closeoutV2 = message.options.acceptanceClass === PROJECT_CLOSEOUT_V2_CLASS;
          const reservationV2 = message.options.acceptanceClass === RELEASE_RESERVATION_V2_CLASS;
          const allowed = ['cwd', 'acceptanceClass', 'scratchParent', 'reviewAssertions',
            ...(reservationV2 ? ['applicationAnchorId'] : []),
            ...(!closeoutV2 && !reservationV2 ? ['anchorId', 'predecessorOperationId'] : [])];
          if (Object.keys(message.options).some(key => !allowed.includes(key)) ||
              !SELECTABLE_CLASSES.includes(message.options.acceptanceClass) ||
              (reservationV2 ? Object.hasOwn(message.options, 'anchorId') || Object.hasOwn(message.options, 'predecessorOperationId') ||
                typeof message.options.applicationAnchorId !== 'string' || !/^[a-f0-9]{64}$/.test(message.options.applicationAnchorId)
               : closeoutV2 ? Object.hasOwn(message.options, 'anchorId') || Object.hasOwn(message.options, 'predecessorOperationId') ||
                 Object.hasOwn(message.options, 'applicationAnchorId')
               : Object.hasOwn(message.options, 'applicationAnchorId') || typeof message.options.anchorId !== 'string' || !/^[a-f0-9]{64}$/.test(message.options.anchorId) ||
                  message.options.predecessorOperationId !== undefined && !/^[a-f0-9]{32}$/.test(message.options.predecessorOperationId))) {
            throw new Error('Invalid administrative validation frame.');
          }
          const { reviewAssertions: _, ...adminOptions } = message.options;
          let result;
          if (reservationV2) {
            const validateReleaseReservationV2 = dependencies.validateReleaseReservationV2 ||
              require('./release-reservation-v2-core').validateReleaseReservationV2;
            result = await validateReleaseReservationV2({ ...adminOptions, signal: supervision.signal,
              env: process.env });
          } else if (closeoutV2) {
            const validateProjectCloseoutCandidate = dependencies.validateProjectCloseoutCandidate ||
              require('./project-closeout-acceptance').validateProjectCloseoutCandidate;
            const readRemote = projectCloseoutRemote(adminOptions, dependencies, supervision.signal);
            result = await validateProjectCloseoutCandidate({ ...adminOptions, signal: supervision.signal,
              env: process.env, readRemote,
              ...(dependencies.captureProjectCloseoutCandidateImpl
                ? { captureCandidateImpl: dependencies.captureProjectCloseoutCandidateImpl } : {}) });
          } else {
            const validateAdminCandidate = dependencies.validateAdminCandidate || require('./admin-acceptance').validateAdminCandidate;
            const readRemote = adminOptions.predecessorOperationId
              ? historicalAdminRemote(adminOptions, dependencies, supervision.signal) : undefined;
            result = await validateAdminCandidate({ ...adminOptions, signal: supervision.signal, env: process.env,
              ...(readRemote ? { readRemote } : {}) });
          }
          let evidence = result?.evidence;
          if (!evidence && typeof result?.evidenceId === 'string' && /^[a-f0-9]{64}$/.test(result.evidenceId)) {
            evidence = reservationV2
              ? require('./release-reservation-v2-store').createReleaseReservationV2Store({ cwd: adminOptions.cwd }).readEvidence(result.evidenceId)
              : closeoutV2
                ? require('./project-closeout-store').createProjectCloseoutStore({ cwd: adminOptions.cwd }).readEvidence(result.evidenceId)
                : require('./admin-store').createAdminStore({ cwd: adminOptions.cwd }).readEvidence(result.evidenceId);
          }
          if (!evidence) return { ok: false };
          return { ok: true, evidence };
        }
        const { cwd, stateDir, reviewAssertions: _, ...inputs } = message.options;
        const factory = dependencies.createSourceDelivery || require('./source-operations').createSourceDelivery;
        return factory({ cwd, stateDir, signal: supervision.signal, control: message.control, requestId,
          ...(validAssertions ? { reviewAssertions: validAssertions } : {}) })[message.method](inputs);
      });
      if (!controller.signal.aborted) send('progress', { phase: 'finalizing', elapsedMs: Math.floor(performance.now() - began) });
      finish(value, ['preflight', 'ready'].includes(message.action) ? message.action : null);
    } catch (error) {
      if (message.action === 'ready') finish({ ok: false, success: false, fullRun: false, receiptPublished: false,
        authority: false, fullGateRequired: true, mode: 'ready', selectedCoverageOnly: true,
        error: 'READY_FAILED', timings: [] }, 'ready');
      else {
        const closeoutV2 = message.action === 'admin' &&
          message.options.acceptanceClass === require('./admin-change-policy').PROJECT_CLOSEOUT_V2_CLASS;
        const failureDiagnostic = closeoutV2
          ? closeoutFailureDiagnostic(error) : null;
        if (message.action === 'source' && (message.method === 'recoverPush' ||
            (message.method === 'push' && error?.recovery))) {
          const failure = require('./source-errors').failure(error);
          finish({ ...failure, ...(error?.recovery ? { recovery: error.recovery } : {}) });
          return;
        }
        finish({ ok: false, ...(message.action === 'validate' ? { coordinatorStatus: 'failed' } : {}),
          ...(failureDiagnostic ? { failureDiagnostic } : {}) });
      }
    }
  }
  const startup = setTimeout(() => { fail(); channel.exitCode = 1; if (channel.connected) channel.disconnect(); }, POLICY.startupMs);
  channel.on('message', receive); channel.on('disconnect', disconnect);
  channel.on('SIGINT', abort); channel.on('SIGTERM', abort);
  return { abort };
}

if (require.main === module) installWorker();
module.exports = { installWorker };
