'use strict';

const crypto = require('crypto');
const { createLocalAuthService } = require('../../../lib/local-auth');
const { createOwnerAuthorityCoordinator } = require('../../../lib/owner-authority');
const { TRANSITIONS } = require('../../../lib/owner-authority-schema');
const { createReauthGrantStore } = require('../../../lib/reauth-grants');
const { createLocalAuthCredentialCleanup } = require('../../../lib/auth-v2/credential-cleanup');
const { createAuthAuditRecorder } = require('../../../lib/auth-audit');
const { createWitnessedAuthRepository, createAuthContinuityHooks } = require('./pilot-auth-outbox');
const { computeRequestFingerprint } = require('./pilot-auth-custody');
const { fail, assertNativeAuthOperation } = require('./pilot-auth-validation');

// The executable protocol is composed through one registry-private admission.
function createAuthRuntime({ inst, enrollment, custody, cohort, installationContext, fault = () => {}, publishRecovered, releaseScope = () => {} }) {
  const grants = createReauthGrantStore();
  const cleanup = createLocalAuthCredentialCleanup({ notesDir: enrollment.authSource.authDir });
  const audit = createAuthAuditRecorder(enrollment.authSource.authDir);
  const repository = createWitnessedAuthRepository({ inst, enrollment, custody, fault });
  const hooks = createAuthContinuityHooks({ inst, enrollment, cohort, installationContext, custody, publishRecovered });
  const coordinator = createOwnerAuthorityCoordinator({ repository, grantStore: grants,
    credentialCleanup: async op => { custody.validate(); await cleanup.deleteSessionsAndPasskeysForLocalUser(op.target_id); },
    cleanupReady: async () => { custody.validate(); fault('auth-cleanup-ready'); await cleanup.ready(); },
    publishAudit: async event => {
      const before = custody.validate();
      if (!before.pending || !before.state.operations.find(op => op.operation_id === before.pending.operationId)?.audit_events.some(item => item.eventId === event.eventId)) fail('REFUSED_AUTH_OPERATION_BINDING', 'Audit event is not owned by the native auth operation');
      custody.put('auth-outbox-pending-v1', { ...before.pending, auditPrepared: event.eventId });
      audit(event);
      const actual = require('./pilot-recovery-source').pinnedBytes(require('path').join(enrollment.authSource.authDir, 'auth/recovery-audit.log'), 1);
      custody.transaction(() => {
        custody.put('auth-audit-current-v1', { dev: actual.dev, ino: actual.ino, sha256: actual.sha256, size: actual.size });
        custody.put('auth-outbox-pending-v1', { ...before.pending, auditPrepared: null });
      });
    },
    ...hooks, crashInjector: fault });
  const local = createLocalAuthService({ notesDir: enrollment.authSource.authDir,
    stateFile: enrollment.authSource.authFilePath, ownerAuthority: coordinator, reauthGrantStore: grants,
    recordAuditEvent: audit,
    reconcileContinuity: async () => { custody.validate(); },
    publishContinuity: async () => fail('REFUSED_AUTH_OPERATION_BINDING', 'Unowned top-level outbox cannot be drained') });
  let queue = Promise.resolve(), closing = false, closed = false;
  function run(work) {
    if (closing || closed) return Promise.reject(Object.assign(new Error('Auth runtime is closed'), { code: 'REFUSED_AUTH_CLOSED' }));
    const result = queue.then(() => { custody.validate(); return work(); });
    queue = result.then(() => undefined, () => undefined);
    return result;
  }
  function verifyCompletion(record) {
    const { current, state } = custody.validate();
    if (record.current.writeVersion !== current.writeVersion || record.current.witness.sha256 !== current.witness.sha256) fail('REFUSED_AUTH_SOURCE_ALLOCATION', 'Completed auth state changed');
    assertNativeAuthOperation(record, state, { requireComplete: true, requireOutbox: false });
    require('./pilot-reserved-completion').verifyReservedCompletion(inst, enrollment, record.continuityPlan);
    return record.result;
  }
  async function execute(action, input) {
    const snapshot = Object.freeze({ action, actorId: input.actorId || input.actorUserId,
      actorPassword: input.actorPassword, actorLabel: input.actorLabel || 'Actor',
      targetId: input.targetId || input.targetUserId, subjectLabel: input.subjectLabel || 'Subject',
      sessionId: input.sessionId, operationId: input.operationId || crypto.randomUUID(),
      authorityRevision: input.authorityRevision });
    return run(async () => {
      const { state, current, pending } = custody.validate();
      const captured = { ...snapshot, authorityRevision: snapshot.authorityRevision ?? state.authorityRevision };
      const fingerprint = computeRequestFingerprint(captured);
      const completions = custody.read('auth-outbox-completions-v1');
      const completed = completions.find(item => item.operationId === captured.operationId);
      if (completed) {
        if (completed.requestFingerprint !== fingerprint) fail('AUTH_REQUEST_CONFLICT', 'Completed request fingerprint changed');
        if (completed.denied) {
          if (completed.current.writeVersion !== current.writeVersion || completed.current.witness.sha256 !== current.witness.sha256) fail('REFUSED_AUTH_SOURCE_ALLOCATION', 'Terminal denial state changed');
          return completed.result;
        }
        return verifyCompletion(completed);
      }
      if (pending) fail(pending.operationId === captured.operationId ? 'AUTH_REQUEST_CONFLICT' : 'AUTH_OPERATION_IN_PROGRESS', 'Pending auth ownership cannot be replaced');
      if (!TRANSITIONS[action] || !['demote_owner', 'remove_owner_access'].includes(action)) fail('REFUSED_AUTH_OPERATION_BINDING', 'Unsupported role transition');
      if (!local.isLiveActiveOwnerSession({ sessionId: captured.sessionId, ownerId: captured.actorId })) return { status: 403, code: 'SESSION_INVALID' };
      const auth = local.verifyCurrentPassword({ sessionId: captured.sessionId, password: captured.actorPassword });
      if (!auth || auth.user.id !== captured.actorId) return { status: 401, code: 'AUTHENTICATION_FAILED' };
      const grant = grants.issue({ action, actorUserId: captured.actorId, sessionId: captured.sessionId,
        targetId: captured.targetId, finalRole: TRANSITIONS[action].finalRole, authorityRevision: captured.authorityRevision });
      if (!grant) return { status: 503, code: 'GRANT_ISSUANCE_FAILED' };
      const { actorPassword: _password, ...request } = captured;
      custody.put('auth-outbox-pending-v1', { ...request, requestFingerprint: fingerprint,
        transactionId: `tx-auth-${captured.operationId}`, phase: 'AUTH_MUTATION_PREPARED',
        ownerProcess: { pid: custody.fence.pid, owner_boot_id: custody.fence.owner_boot_id, owner_start_ticks: custody.fence.owner_start_ticks },
        originalFence: custody.fence, prestate: current, enrollmentSha256: custody.fence.enrollmentSha256 });
      const result = await local.requestOwnerAuthority({ ...request, grant: grant.grant });
      if (result.status === 200 && result.phase === 'complete') custody.complete(result);
      else if ([403, 503].includes(result.status)) {
        const live = custody.validate();
        const op = live.state.operations.find(item => item.operation_id === captured.operationId);
        if (op && (op.phase !== 'denied' || op.audit_events.some(event => !op.audit_published_event_ids.includes(event.eventId)))) fail('REFUSED_AUTH_PHASE', 'Native denial audit is not settled');
        if (live.pending.continuityEvent || live.pending.writePrepared) fail('REFUSED_AUTH_PHASE', 'Reservation or uncertain native write remains held');
        custody.transaction(() => {
          custody.put('auth-outbox-completions-v1', [...completions, { ...request, requestFingerprint: fingerprint, result, denied: true, current: live.current }]);
          inst.db.prepare('DELETE FROM authority_meta WHERE key=?').run('auth-outbox-pending-v1');
        });
      }
      return result;
    });
  }
  return Object.freeze({
    ready: () => run(async () => {
      const { pending } = custody.validate();
      if (pending) fail('REFUSED_AUTH_PHASE', 'Pending native auth must use restricted recovery');
      await local.ready(); custody.validate();
      if (!local.humanAuthAvailable()) fail('REFUSED_AUTH_PHASE', 'Native readiness did not establish human auth');
    }),
    replay: operationId => run(async () => {
      const { pending, state } = custody.validate();
      if (!publishRecovered) {
        const done = custody.read('auth-outbox-completions-v1').find(item => item.operationId === operationId);
        if (!done) fail('REFUSED_AUTH_PHASE', 'Replay lacks a protected completion');
        return done.denied ? done.result : verifyCompletion(done);
      }
      if (!pending || pending.operationId !== operationId) fail('REFUSED_AUTH_OPERATION_BINDING', 'Recovery operation is not owned');
      const receipt = custody.read('continuity-reserved-completions-v1').find(item => item.transactionId === pending.transactionId);
      assertNativeAuthOperation(pending, state, { requireOutbox: !receipt });
      const result = await local.replayOwnerAuthority(operationId);
      custody.complete(result); return result;
    }),
    close: async () => {
      if (closed) return;
      closing = true;
      await queue;
      try {
        if (custody.validate().pending) fail('REFUSED_AUTH_PHASE', 'Pending native auth cannot be silently recovered by close');
        await local.close();
      } catch (error) { closing = false; throw error; }
      custody.release(); releaseScope(); grants.clear?.(); closed = true;
    },
    request: input => execute(input.action, input),
    demoteOwner: input => execute('demote_owner', input),
    removeOwnerAccess: input => execute('remove_owner_access', input),
    login: async () => fail('REFUSED_AUTH_LOGIN_WORKFLOW', 'Native Local Auth login lacks an injected witnessed write seam in this envelope'),
    getAuthorityRevision: () => custody.validate().state.authorityRevision,
    humanAuthAvailable: () => { custody.validate(); return local.humanAuthAvailable(); },
    status: input => run(() => local.statusOwnerAuthority(input)),
    CLEANUP_BRANCH: 'ABSENT_AUTH_DB_BRANCH'
  });
}
function createPilotAuthService(options) { return require('./pilot-component-authority').createAuthCustody(options); }
module.exports = { createPilotAuthService, createAuthRuntime, ABSENT_AUTH_DB_BRANCH: 'ABSENT_AUTH_DB_BRANCH' };
