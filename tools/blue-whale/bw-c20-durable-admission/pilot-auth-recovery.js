'use strict';

const { readRecoveryBasis } = require('./pilot-component-recovery-basis');
const { read, fail, validateAuthCustody, assertNativeAuthOperation } = require('./pilot-auth-validation');
const { createAuthCustody } = require('./pilot-auth-custody');
const { createAuthRuntime } = require('./pilot-auth-factory');
const { canonicalJson } = require('./db-projection');
const { isKnownDeadOwner } = require('./pilot-component-authority-process');

function createAuthRecovery(input, deps) {
  const { authorityRoot, trustedPin, expectedTerrariumId, expectedHeadSha256, authDir, operationId, fault = () => {} } = input;
  const options = Object.freeze({ authorityRoot, trustedPin: Object.freeze({ ...trustedPin }),
    expectedTerrariumId, expectedHeadSha256, transactionId: `tx-auth-${operationId}` });
  let closed = false, busy = false;
  function basis() {
    if (closed) fail('REFUSED_AUTH_CLOSED', 'Auth recovery handle is closed');
    const result = readRecoveryBasis(options);
    if (result.sealed && result.enrollment.contractVersion === 6 && !result.head.authCustodyDigest) fail('REFUSED_AUTH_SOURCE_ALLOCATION', 'Owned successor has no signed auth custody');
    return result;
  }
  function inspect(b) {
    if (b.enrollment.contractVersion !== 6 || b.enrollment.authSource?.authDir !== authDir) fail('REFUSED_AUTH_SOURCE_ALLOCATION', 'Recovery source is not this signed auth enrollment');
    const authority = deps.openPinnedFixtureAuthority({ authorityRoot, trustedPin });
    try {
      const inst = deps.assertAuthorityInstance(authority);
      const state = validateAuthCustody(inst, b.enrollment, { allowPending: true, expectedDigest: b.sealed ? b.head.authCustodyDigest : null });
      const record = state.pending || read(inst.db, 'auth-outbox-completions-v1').find(item => item.operationId === operationId);
      if (!record || record.operationId !== operationId || record.transactionId !== options.transactionId ||
          record.enrollmentSha256 !== b.enrollRow.enrollment_sha256) fail('REFUSED_AUTH_OPERATION_BINDING', 'Auth operation lacks its exact protected binding');
      return { ...state, record, completed: !state.pending };
    } finally { authority.close(); }
  }
  function qualified(status) {
    return status.completed || (status.pending.phase === 'AUTHORITY_FINALIZED' && status.pending.witness);
  }
  function verifyCompletion(inst, b, status) {
    assertNativeAuthOperation(status.record, status.state, { requireComplete: true, requireOutbox: false });
    if (status.record.current.writeVersion !== status.current.writeVersion ||
        status.record.current.witness.sha256 !== status.current.witness.sha256) fail('REFUSED_AUTH_SOURCE_ALLOCATION', 'Completed auth source differs from retained native completion');
    require('./pilot-reserved-completion').verifyReservedCompletion(inst, b.enrollment, status.record.continuityPlan);
  }
  function preview() {
    const b = basis();
    try {
      const status = inspect(b), dead = isKnownDeadOwner(status.record.ownerProcess);
      return Object.freeze({ operationId, phase: status.completed ? 'COMPLETE' : status.pending.phase,
        status: status.completed ? 'COMPLETE' : qualified(status) ? 'RECOVERABLE' : 'UNQUALIFIED',
        actionable: !status.completed && qualified(status) && dead, deadOwner: dead });
    } catch (error) {
      return Object.freeze({ operationId, phase: error.code || 'REFUSED', status: error.code || 'REFUSED', actionable: false, deadOwner: false });
    }
  }
  async function owned(work) {
    if (busy) fail('AUTH_OWNERSHIP_BUSY', 'This recovery handle already owns an operation');
    const b = basis(), status = inspect(b);
    if (!qualified(status)) fail('REFUSED_AUTH_PRECOMMIT_UNQUALIFIED', 'Native auth phase cannot authorize a role publication');
    if (!isKnownDeadOwner(status.record.ownerProcess)) fail('REFUSED_AUTH_OWNER_ALIVE', 'Original auth owner is live or unverifiable');
    busy = true;
    const authority = deps.openPinnedFixtureAuthority({ authorityRoot, trustedPin });
    let custody;
    try {
      const inst = deps.assertAuthorityInstance(authority);
      custody = createAuthCustody(inst, b.enrollment, b.enrollRow.enrollment_sha256, { recovery: true });
      fault('auth-recovery-fence-acquired');
      return await work({ b, status, inst, custody });
    } finally {
      custody?.release(); authority.close(); busy = false;
    }
  }
  async function authorized(ctx, action, work) {
    const { b, inst, custody } = ctx;
    const initial = custody.validate();
    const record = initial.pending || initial.state && read(inst.db, 'auth-outbox-completions-v1').find(item => item.operationId === operationId);
    const authorization = deps.authorizations.issue({ authorityRoot: b.resolved,
      enrollmentSha256: b.enrollRow.enrollment_sha256, transactionId: options.transactionId,
      expectedHeadSha256, operationId, witness: initial.current.witness.sha256, fence: custody.fence.token },
    (actual, requestedAction) => {
      custody.check();
      if (requestedAction !== action || actual.enrollRow.enrollment_sha256 !== b.enrollRow.enrollment_sha256) fail('REFUSED_AUTH_OPERATION_BINDING', 'Auth recovery authorization does not cover this action');
      const state = custody.validate();
      if (state.current.witness.sha256 !== initial.current.witness.sha256) fail('REFUSED_AUTH_SOURCE_ALLOCATION', 'Auth recovery source changed during publication');
      if (action === 'seal') verifyCompletion(inst, actual, { ...state, record });
      else assertNativeAuthOperation(record, state.state, { requireOutbox: !actual.completion });
    });
    const handle = deps.openReservedContinuityRecovery({ ...options, authz: authorization.token, fault });
    try { return await work(handle); } finally { handle.close(); authorization.revoke(); }
  }
  async function resume({ apply = false } = {}) {
    if (!apply) return preview();
    return owned(async ctx => {
      if (ctx.status.completed) {
        verifyCompletion(ctx.inst, ctx.b, ctx.status);
        return { operationId, status: 'COMPLETE', result: ctx.status.record.result };
      }
      assertNativeAuthOperation(ctx.status.record, ctx.status.state, {
        requireOutbox: !ctx.b.completion });
      const runtime = createAuthRuntime({ inst: ctx.inst, enrollment: ctx.b.enrollment, custody: ctx.custody, fault,
        publishRecovered: async () => authorized(ctx, 'publish', async handle => {
          let result = await handle.resume({ apply: true });
          if (result.status === 'RESERVED') result = await handle.publish({ ticket: result.ticket, apply: true });
          if (result.status !== 'COMPLETE') fail('REFUSED_AUTH_PUBLICATION', 'Owned continuity did not complete');
          return result;
        }) });
      const result = await runtime.replay(operationId);
      fault('auth-recovery-native-complete');
      await runtime.close();
      ctx.custody = null;
      return { operationId, status: 'COMPLETE', result };
    });
  }
  async function seal({ apply = false, ownedStagingRoot } = {}) {
    if (!apply) { const b = basis(), status = inspect(b); return { readyToSeal: status.completed }; }
    return owned(async ctx => {
      if (!ctx.status.completed) fail('REFUSED_AUTH_PHASE', 'Native auth completion is required before sealing');
      verifyCompletion(ctx.inst, ctx.b, ctx.status);
      return authorized(ctx, 'seal', handle => handle.seal({ apply: true, ownedStagingRoot }));
    });
  }
  return Object.freeze({ preview, resume, seal, close() {
    if (busy) fail('AUTH_OWNERSHIP_BUSY', 'In-flight recovery prevents close'); closed = true;
  } });
}
function openAuthOutboxRecovery(options) { return require('./pilot-component-authority').openAuthCustodyRecovery(options); }
module.exports = { openAuthOutboxRecovery, createAuthRecovery };
