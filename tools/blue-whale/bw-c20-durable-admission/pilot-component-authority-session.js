'use strict';

const path = require('path');
const { authenticatedPreferenceFileResult } = require('./pilot-care-preference-resolver');

// Private authority-owned session lifecycle. Capability issuers and identity checks are
// injected from the one main authority closure; this factory exports no singleton or issuer.

function createAuthoritySessionOps(deps) {
  const {
    assertAuthorityInstance, assertAuthenticatedStateCap, createSessionCap, assertSessionCap,
    casAcquireSessionFence, releaseSessionFence, verifySessionFence, assertBoundSource,
    validateSourceAllocationRecord, validateOrdinarySourceAllocationMembers,
    allocationScopeFor, getPrivateAllocationRecord, assertOrdinaryAllocationFile,
    assertAllocationForState,
    careAuthorityProtocol, getPreferenceAuthorityOps, readAuthenticatedComponentState,
    buildAuthenticatedProof
  } = deps || {};
  for (const [name, value] of Object.entries({
    assertAuthorityInstance, assertAuthenticatedStateCap, createSessionCap, assertSessionCap,
    casAcquireSessionFence, releaseSessionFence, verifySessionFence, assertBoundSource,
    validateSourceAllocationRecord, validateOrdinarySourceAllocationMembers,
    allocationScopeFor, getPrivateAllocationRecord, assertOrdinaryAllocationFile,
    assertAllocationForState, careAuthorityProtocol, getPreferenceAuthorityOps, readAuthenticatedComponentState,
    buildAuthenticatedProof
  })) if (typeof value !== 'function') throw new TypeError(`Authority session ops requires ${name}`);

  const scopeHandles = new WeakMap();

  function acquireComponentSession({ authority, state } = {}) {
    const inst = assertAuthorityInstance(authority);
    assertAuthenticatedStateCap(state);
    if (state.authorityId !== inst.authorityId) {
      throw Object.assign(new Error('State capability does not belong to this authority'), { code: 'AUTHORITY_MISMATCH' });
    }
    const fenceResult = casAcquireSessionFence({ db: inst.db, terrariumId: state.terrariumId, expectedHeadSha: state.headSha256 });
    const sessionCap = createSessionCap({
      format: 'bw-c20-component-session', version: 1, authorityId: inst.authorityId,
      terrariumId: state.terrariumId, sessionId: fenceResult.sessionId,
      headSha256: state.headSha256, acquiredAtMs: fenceResult.acquiredAtMs
    }, {
      sessionId: fenceResult.sessionId, fenceToken: fenceResult.fenceToken,
      terrariumId: state.terrariumId, headSha256: state.headSha256, state
    });
    const scopeHandle = allocationScopeFor({ authority, enrollmentOrState: state, session: sessionCap });
    scopeHandles.set(sessionCap, [scopeHandle]);
    return sessionCap;
  }

  function releaseComponentSession({ authority, session } = {}) {
    const inst = assertAuthorityInstance(authority);
    const sessionPriv = assertSessionCap(session);
    if (session.authorityId !== inst.authorityId) {
      throw Object.assign(new Error('Session cleanup belongs to another authority'), { code: 'AUTHORITY_MISMATCH' });
    }
    const handles = scopeHandles.get(session) || [];
    require('./pilot-component-bootstrap').assertAuthenticatedSourceQuiescent(session);
    for (const handle of handles) { try { handle.release(); } catch (_) {} }
    scopeHandles.delete(session);
    return releaseSessionFence({ db: inst.db, sessionId: sessionPriv.sessionId, fenceToken: sessionPriv.fenceToken });
  }

  function registerSessionScopeHandle(session, handle) {
    assertSessionCap(session);
    if (!handle || typeof handle.release !== 'function') throw new TypeError('Private session scope handle is required');
    const handles = scopeHandles.get(session) || [];
    handles.push(handle);
    scopeHandles.set(session, handles);
  }

  function admitAuthorityAllocationScope(options = {}) {
    const inst = assertAuthorityInstance(options.authority);
    const allocationRecord = getPrivateAllocationRecord(options.enrollmentOrState, inst.authorityId);
    if (allocationRecord?.version === 2 || allocationRecord?.version === 3) {
      getPreferenceAuthorityOps().validatePreferenceAllocation({
        authority: options.authority, enrollmentOrState: options.enrollmentOrState, allocationRecord
      });
    }
    return allocationScopeFor(options);
  }

  function assertAuthenticatedSessionAllocationFile({ authority, session, filePath } = {}) {
    const inst = assertAuthorityInstance(authority);
    const sessionRecord = assertSessionCap(session);
    if (session.authorityId !== inst.authorityId) throw Object.assign(
      new Error('Session allocation assertion belongs to another authority'), { code: 'AUTHORITY_MISMATCH' }
    );
    assertCurrentComponentSession({ authority, session });
    const state = assertAuthenticatedStateCap(sessionRecord.state);
    const enrollment = require('./core-artifacts').parseStrict(
      Buffer.from(state.enrollRow.signed_enrollment_json, 'utf8')
    );
    if (enrollment.payload.contractVersion !== 9 && enrollment.payload.contractVersion !== 11 && !(enrollment.payload.contractVersion === 10 &&
      require('./pilot-care-continuity-contract').isCareContinuityEnrollment(enrollment.payload))) {
      return assertAllocationForState({ authority, enrollmentOrState: sessionRecord.state, filePath });
    }
    const head = require('./core-artifacts').parseStrict(Buffer.from(state.headRow.signed_head_json, 'utf8')).payload;
    const resolution = getPreferenceAuthorityOps().resolveSigned({
      inst, enrollment: enrollment.payload, enrollmentSha256: state.enrollRow.enrollment_sha256,
      enrollmentSignature: enrollment.signature, allocationRecord: state.allocationRecord,
      headPayload: head, mode: 'live'
    });
    const resolvedPath = path.resolve(filePath);
    const preferenceFile = authenticatedPreferenceFileResult(resolution, resolvedPath);
    if (preferenceFile) return preferenceFile;
    return assertOrdinaryAllocationFile({ allocationRecord: state.allocationRecord, filePath: resolvedPath });
  }

  function readAuthenticatedProof({ authority, expectedTerrariumId } = {}) {
    const inst = assertAuthorityInstance(authority);
    const state = readAuthenticatedComponentState({ authority, expectedTerrariumId });
    const stateRecord = assertAuthenticatedStateCap(state);
    const enrollment = require('./core-artifacts').parseStrict(
      Buffer.from(stateRecord.enrollRow.signed_enrollment_json, 'utf8')
    );
    if (enrollment.payload.contractVersion === 9 || enrollment.payload.contractVersion === 11 || enrollment.payload.contractVersion === 10 &&
        require('./pilot-care-continuity-contract').isCareContinuityEnrollment(enrollment.payload)) {
      const head = require('./core-artifacts').parseStrict(Buffer.from(stateRecord.headRow.signed_head_json, 'utf8')).payload;
      getPreferenceAuthorityOps().resolveSigned({
        inst, enrollment: enrollment.payload, enrollmentSha256: stateRecord.enrollRow.enrollment_sha256,
        enrollmentSignature: enrollment.signature, allocationRecord: stateRecord.allocationRecord,
        headPayload: head, mode: 'sealed'
      });
    }
    return buildAuthenticatedProof({ inst, statePriv: stateRecord, expectedTerrariumId });
  }

  function assertCurrentComponentSession({ authority, session, source = null } = {}) {
    const inst = assertAuthorityInstance(authority);
    const sessionPriv = assertSessionCap(session);
    if (session.authorityId !== inst.authorityId) {
      throw Object.assign(new Error('Session capability does not belong to this authority'), { code: 'AUTHORITY_MISMATCH' });
    }
    const headRow = inst.db.prepare('SELECT head_sha256 FROM authority_head WHERE id = 1').get();
    if (!headRow || headRow.head_sha256 !== sessionPriv.headSha256) {
      throw Object.assign(new Error('Session does not bind the current authoritative head'), { code: 'STALE_SESSION_FENCE' });
    }
    verifySessionFence({ db: inst.db, sessionId: sessionPriv.sessionId,
      fenceToken: sessionPriv.fenceToken, terrariumId: session.terrariumId });

    const sessionState = assertAuthenticatedStateCap(sessionPriv.state);
    const enrollment = require('./core-artifacts').parseStrict(
      Buffer.from(sessionState.enrollRow.signed_enrollment_json, 'utf8')
    );
    if (enrollment.payload.contractVersion === 9 || enrollment.payload.contractVersion === 11 || enrollment.payload.contractVersion === 10 &&
        require('./pilot-care-continuity-contract').isCareContinuityEnrollment(enrollment.payload)) {
      const careProtocol = careAuthorityProtocol();
      let activePreferenceOperation = null;
      if (source?.fileCohort && careProtocol.hasBinding(source.fileCohort)) {
        activePreferenceOperation = careProtocol.assertSessionPendingAllowed(source.fileCohort);
      } else getPreferenceAuthorityOps().assertNoPendingAuthority(authority);
      if (activePreferenceOperation) getPreferenceAuthorityOps().assertOwnerPhase(activePreferenceOperation);
      else {
        const head = require('./core-artifacts').parseStrict(Buffer.from(sessionState.headRow.signed_head_json, 'utf8')).payload;
        getPreferenceAuthorityOps().resolveSigned({
          inst, enrollment: enrollment.payload, enrollmentSha256: sessionState.enrollRow.enrollment_sha256,
          enrollmentSignature: enrollment.signature, allocationRecord: sessionState.allocationRecord,
          headPayload: head, mode: 'live'
        });
      }
    }

    if (source) {
      const row = inst.db.prepare(
        'SELECT signed_enrollment_json, allocation_record_json FROM authority_enrollments WHERE terrarium_id = ?'
      ).get(session.terrariumId);
      if (!row) throw Object.assign(new Error('Enrolled source not found for session terrarium'), { code: 'SOURCE_MISMATCH' });
      assertBoundSource({ source, enrollment: require('./core-artifacts').parseStrict(Buffer.from(row.signed_enrollment_json)).payload });
      const allocationRecord = JSON.parse(row.allocation_record_json);
      if (allocationRecord.version === 2 || allocationRecord.version === 3) validateOrdinarySourceAllocationMembers({ allocationRecord });
      else validateSourceAllocationRecord({ allocationRecord });
    }
    return true;
  }

  return Object.freeze({ acquireComponentSession, releaseComponentSession,
    assertCurrentComponentSession, registerSessionScopeHandle,
    admitAuthorityAllocationScope, assertAuthenticatedSessionAllocationFile, readAuthenticatedProof });
}

module.exports = { createAuthoritySessionOps };
