'use strict';

const { loadState, saveState, normalizeState } = require('../../../lib/local-auth-store');
const { canonicalJson } = require('./db-projection');
const { sha256Hex } = require('./pilot-component-cut');
const { retainAuthAllocation } = require('./pilot-auth-source-binding');
const { assertNativeAuthOperation, fail } = require('./pilot-auth-validation');

function createWitnessedAuthRepository({ inst, enrollment, custody, fault = () => {} }) {
  const file = enrollment.authSource.authFilePath;
  return Object.freeze({
    load() { custody.validate(); return loadState(file); },
    save(nextState) {
      const { current, pending } = custody.validate();
      if (!pending) fail('REFUSED_AUTH_OPERATION_BINDING', 'Native save lacks admitted operation');
      const bytes = Buffer.from(JSON.stringify(normalizeState(nextState, { strict: true }), null, 2));
      const version = String(BigInt(current.writeVersion) + 1n);
      const prepared = { ...pending, phase: 'AUTH_SAVE_PREPARED', witness: null,
        writePrepared: { prior: current, postHash: sha256Hex(bytes), bytes: bytes.toString('base64'), version, fence: custody.fence.token } };
      custody.put('auth-outbox-pending-v1', prepared);
      saveState(file, nextState);
      fault('auth-native-save-before-witness');
      custody.check();
      const witness = retainAuthAllocation(inst.authorityRoot, file, version, bytes);
      const op = nextState.operations.find(item => item.operation_id === pending.operationId);
      const phase = op?.checkpoints.authority_finalized_at ? 'AUTHORITY_FINALIZED' : 'AUTH_SAVE_WITNESSED';
      custody.transaction(() => {
        custody.put('auth-current-allocation-v1', { witness, writeVersion: version, authRevision: nextState.authorityRevision });
        custody.put('auth-outbox-pending-v1', { ...prepared, phase, writePrepared: null, witness });
      });
      fault('auth-native-save-witnessed');
      return nextState;
    }
  });
}

function createAuthContinuityHooks({ inst, enrollment, cohort, installationContext, custody, publishRecovered }) {
  const tickets = new Map();
  return Object.freeze({
    async reserveContinuity(event) {
      const { pending } = custody.validate();
      if (!pending || pending.continuityEvent) fail('REFUSED_AUTH_OPERATION_BINDING', 'Auth reservation is not a fresh admitted operation');
      const expectedTransition = `${pending.actorId === pending.targetId ? 'self_' : ''}${pending.action === 'demote_owner' ? 'owner_demoted' : 'owner_access_removed'}`;
      if (event.version !== 1 || event.transition !== expectedTransition || event.actor_label !== pending.actorLabel || event.subject_label !== pending.subjectLabel) fail('REFUSED_AUTH_OPERATION_BINDING', 'Native event differs from admitted role request');
      const { version: _version, ...fiveFieldEvent } = event;
      custody.put('auth-outbox-pending-v1', { ...pending, continuityEvent: { ...event }, fiveFieldEvent,
        phase: 'AUTH_RESERVE_PREPARED' });
      const ticket = await cohort.reserveContinuity({ event: fiveFieldEvent, installationContext, transactionId: pending.transactionId });
      custody.check(); tickets.set(pending.operationId, ticket);
      custody.put('auth-outbox-pending-v1', { ...custody.read('auth-outbox-pending-v1'), phase: 'RESERVED' });
    },
    async cancelContinuity() {
      custody.validate();
      fail('REFUSED_AUTH_PRECOMMIT_UNQUALIFIED', 'Owned precommit reservation remains held for explicit recovery');
    },
    async publishContinuity(event) {
      const { pending, state } = custody.validate();
      if (!pending || canonicalJson(event) !== canonicalJson(pending.continuityEvent)) fail('REFUSED_AUTH_OPERATION_BINDING', 'Publication event differs from protected auth request');
      const done = custody.read('continuity-reserved-completions-v1').find(item => item.transactionId === pending.transactionId);
      const op = assertNativeAuthOperation(pending, state, { requireOutbox: !done });
      if (op.audit_events.some(item => !op.audit_published_event_ids.includes(item.eventId))) fail('REFUSED_AUTH_PHASE', 'Native audit acknowledgment must precede continuity publication');
      const ticket = tickets.get(pending.operationId);
      let result;
      if (publishRecovered) result = await publishRecovered(pending);
      else {
        if (!ticket) fail('REFUSED_AUTH_OPERATION_BINDING', 'Original protected ticket is missing');
        result = await cohort.publishReservedContinuity({ installationContext, ticket });
      }
      custody.check();
      const receipt = custody.read('continuity-reserved-completions-v1').find(item => item.transactionId === pending.transactionId);
      if (!receipt?.recoveryPlan || canonicalJson(receipt.event) !== canonicalJson(pending.fiveFieldEvent)) fail('REFUSED_AUTH_PUBLICATION', 'Owned durable publication is missing');
      require('./pilot-reserved-completion').verifyReservedCompletion(inst, enrollment, receipt.recoveryPlan);
      return result;
    }
  });
}

module.exports = { createWitnessedAuthRepository, createAuthContinuityHooks };
