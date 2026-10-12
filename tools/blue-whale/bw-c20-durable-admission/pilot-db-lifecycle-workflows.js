'use strict';

const crypto = require('crypto');
const { hashSensorPayload } = require('../../../lib/sensor-authority-canonical');
const { createSensorAuthorityService } = require('../../../lib/services/sensor-authority');
const { sha256Hex } = require('./pilot-db-fixtures');
const workflowRuns = new WeakMap();

function createDeterministicClock(initialTimestamp = 1760000000000) {
  let currentTime = Number.isSafeInteger(initialTimestamp) ? initialTimestamp : 1760000000000;
  return {
    now: () => currentTime,
    advance: ms => {
      currentTime += Math.max(0, Number.isSafeInteger(ms) ? ms : 0);
      return currentTime;
    }
  };
}

function transactLedger(pilotFixture, label, counter, fn) {
  return pilotFixture.ledger.transact({
    transactionId: `tx-pilot-lifecycle-${workflowRuns.get(pilotFixture)}-${label}-${counter}`,
    writerId: 'sensor-authority',
    requestDigest: sha256Hex(`req-pilot-lifecycle-${label}-${counter}`)
  }, fn);
}

function exerciseUnknownTerrariumNegative(service) {
  let unknownTerrariumBlocked = false;
  try {
    service.enrollNode({
      allowedTerrariumIds: ['rogue-unknown-explicit-terrarium-negative']
    });
  } catch (err) {
    if (err.code === 'SENSOR_TERRARIUM_UNKNOWN') {
      unknownTerrariumBlocked = true;
    }
  }
  if (!unknownTerrariumBlocked) {
    throw new Error('Unknown explicit terrarium was not rejected before mutable effects');
  }
}

function exerciseEnrollmentStep(service, pilotFixture, terrariumId, secondaryTerrariumId, txCounter) {
  const txEnroll = transactLedger(pilotFixture, 'enroll', txCounter, () => {
    return service.enrollNode({
      allowedTerrariumIds: [terrariumId, secondaryTerrariumId]
    });
  });

  const enrolled = txEnroll.result;
  if (!enrolled?.nodeId || !enrolled?.credentialId || !enrolled?.secret) {
    throw new Error('enrollNode did not return valid node enrollment');
  }

  const nodeRow = pilotFixture.db.prepare(
    'SELECT state FROM sensor_node_credentials WHERE credential_id = ? AND node_id = ?'
  ).get(enrolled.credentialId, enrolled.nodeId);
  if (nodeRow?.state !== 'active') {
    throw new Error('Enrolled node credential was not committed in active state');
  }

  const terrariumRows = pilotFixture.db.prepare(
    'SELECT terrarium_id FROM sensor_credential_terrariums WHERE credential_id = ? ORDER BY terrarium_id'
  ).all(enrolled.credentialId).map(r => r.terrarium_id);
  const expectedTerrariums = [terrariumId, secondaryTerrariumId].sort();
  if (JSON.stringify(terrariumRows.sort()) !== JSON.stringify(expectedTerrariums)) {
    throw new Error('Credential terrarium scope does not match enrolled terrarium set');
  }

  return { txEnroll, enrolled };
}

function exerciseRegisterPendingStep(service, pilotFixture, enrolledNodeId, terrariumId, secondaryTerrariumId, writeSecret, txCounter) {
  const pendingCredId = crypto.randomBytes(16).toString('hex');
  const pendingSecretBuf = crypto.randomBytes(32);
  writeSecret({ credentialId: pendingCredId, secret: pendingSecretBuf });

  const txRegPending = transactLedger(pilotFixture, 'reg-pending', txCounter, () => {
    return service.registerCredentialMetadata({
      credentialId: pendingCredId,
      nodeId: enrolledNodeId,
      state: 'pending',
      allowedTerrariumIds: [terrariumId, secondaryTerrariumId],
      rejectExisting: true
    });
  });

  const pendingRow = pilotFixture.db.prepare(
    'SELECT state FROM sensor_node_credentials WHERE credential_id = ? AND node_id = ?'
  ).get(pendingCredId, enrolledNodeId);
  if (pendingRow?.state !== 'pending') {
    throw new Error('Pending credential metadata was not committed in pending state');
  }

  return { txRegPending, pendingCredId };
}

function exerciseClaimNonceStep(service, pilotFixture, enrolled, terrariumId, nowFn, txCounter) {
  const relNonce = service.admitIngest();
  const nonceHex = crypto.randomBytes(32).toString('hex');
  const nowMs = nowFn();
  const expiresAtMs = nowMs + 60000;
  const timestampSeconds = Math.floor(nowMs / 1000);

  let txClaimNonce;
  try {
    txClaimNonce = transactLedger(pilotFixture, 'claim-nonce', txCounter, () => {
      return service.claimNonce({
        credentialId: enrolled.credentialId,
        nodeId: enrolled.nodeId,
        nonce: nonceHex,
        expiresAtMs,
        timestampSeconds,
        route: 'batch',
        terrariumId,
        lease: relNonce.lease
      });
    });
  } finally {
    relNonce();
  }

  const nonceRow = pilotFixture.db.prepare(
    'SELECT nonce, expires_at_ms FROM sensor_credential_nonces WHERE credential_id = ? AND nonce = ?'
  ).get(enrolled.credentialId, nonceHex);
  if (!nonceRow || nonceRow.nonce !== nonceHex) {
    throw new Error('Claimed nonce was not durably committed in sensor_credential_nonces');
  }

  return { txClaimNonce, nonceHex, expiresAtMs, timestampSeconds };
}

function exerciseReplayNonceNegative(service, pilotFixture, enrolled, terrariumId, nonceHex, expiresAtMs, timestampSeconds, txCounter) {
  const preReplaySeq = BigInt(pilotFixture.ledger.cursor().sequence);
  const preReplayJournalCount = pilotFixture.db.prepare('SELECT count(*) as c FROM _bw_journal').get().c;
  let replayBlocked = false;
  const relReplay = service.admitIngest();

  try {
    transactLedger(pilotFixture, 'nonce-replay-negative', txCounter, () => {
      service.claimNonce({
        credentialId: enrolled.credentialId,
        nodeId: enrolled.nodeId,
        nonce: nonceHex,
        expiresAtMs,
        timestampSeconds,
        route: 'batch',
        terrariumId,
        lease: relReplay.lease
      });
    });
  } catch (err) {
    if (err.code === 'SENSOR_AUTH_NONCE_REPLAY') {
      replayBlocked = true;
    }
  } finally {
    relReplay();
  }

  if (!replayBlocked) {
    throw new Error('Replayed nonce was not rejected');
  }

  const postReplaySeq = BigInt(pilotFixture.ledger.cursor().sequence);
  const postReplayJournalCount = pilotFixture.db.prepare('SELECT count(*) as c FROM _bw_journal').get().c;
  if (postReplaySeq !== preReplaySeq || postReplayJournalCount !== preReplayJournalCount) {
    throw new Error('Failed replayed nonce transaction advanced journal or cursor');
  }
}

function exerciseClaimAuthNonceStep(service, pilotFixture, enrolled, nowFn, txCounter) {
  const relAuth = service.admitIngest();
  const authNonceHex = crypto.randomBytes(32).toString('hex');
  const nowMs = nowFn();
  const expiresAtMs = nowMs + 60000;
  const timestampSeconds = Math.floor(nowMs / 1000);

  let txAuthNonce;
  try {
    txAuthNonce = transactLedger(pilotFixture, 'claim-auth-nonce', txCounter, () => {
      return service.claimAuthenticatedNonce({
        credentialId: enrolled.credentialId,
        nodeId: enrolled.nodeId,
        nonce: authNonceHex,
        expiresAtMs,
        timestampSeconds,
        lease: relAuth.lease
      });
    });
  } finally {
    relAuth();
  }

  const authNonceRow = pilotFixture.db.prepare(
    'SELECT nonce FROM sensor_credential_nonces WHERE credential_id = ? AND nonce = ?'
  ).get(enrolled.credentialId, authNonceHex);
  if (!authNonceRow) {
    throw new Error('Authenticated nonce was not durably recorded');
  }

  return { txAuthNonce };
}

function exerciseProofPrepareStep(service, pilotFixture, enrolled, pendingCredId, txCounter) {
  const proofId = crypto.randomBytes(16).toString('hex');
  const relPrep = service.admitIngest();

  let txProofPrep;
  try {
    txProofPrep = transactLedger(pilotFixture, 'proof-prep', txCounter, () => {
      return service.proof({
        signed: {
          generation_id: 'proof',
          fence: '0',
          credential_id: enrolled.credentialId,
          node_id: enrolled.nodeId,
          batch_id: proofId
        },
        body: {
          mode: 'prepare',
          pending_credential_id: pendingCredId
        },
        lease: relPrep.lease
      });
    });
  } finally {
    relPrep();
  }

  const challenge = txProofPrep.result?.challenge;
  if (!challenge || typeof challenge !== 'string' || challenge.length !== 64) {
    throw new Error('proof prepare did not return a valid challenge');
  }

  const proofRow = pilotFixture.db.prepare(
    'SELECT active_credential_id, pending_credential_id, challenge, consumed_at_ms FROM sensor_credential_proofs WHERE proof_id = ? AND node_id = ?'
  ).get(proofId, enrolled.nodeId);
  if (!proofRow || proofRow.challenge !== challenge || proofRow.consumed_at_ms !== null) {
    throw new Error('Prepared proof was not durably inserted into sensor_credential_proofs');
  }

  return { txProofPrep, proofId, challenge };
}

function exerciseUnauthorizedProofNegative(service, pilotFixture, enrolled, pendingCredId, proofId, txCounter) {
  const preProofNegSeq = BigInt(pilotFixture.ledger.cursor().sequence);
  let unauthorizedProofBlocked = false;
  const relProofNeg = service.admitIngest();

  try {
    transactLedger(pilotFixture, 'proof-neg', txCounter, () => {
      service.proof({
        signed: {
          generation_id: 'proof',
          fence: '0',
          credential_id: pendingCredId,
          node_id: enrolled.nodeId,
          batch_id: proofId
        },
        body: {
          mode: 'prove',
          challenge: 'f'.repeat(64),
          proof_id: proofId
        },
        lease: relProofNeg.lease
      });
    });
  } catch (err) {
    if (err.code === 'SENSOR_PROOF_INVALID') {
      unauthorizedProofBlocked = true;
    }
  } finally {
    relProofNeg();
  }

  if (!unauthorizedProofBlocked) {
    throw new Error('Unauthorized proof challenge was not rejected');
  }

  const postProofNegSeq = BigInt(pilotFixture.ledger.cursor().sequence);
  if (postProofNegSeq !== preProofNegSeq) {
    throw new Error('Failed proof transaction advanced ledger cursor');
  }
}

function exerciseProofProveStep(service, pilotFixture, enrolled, pendingCredId, proofId, challenge, txCounter) {
  const relProve = service.admitIngest();
  let txProofProve;

  try {
    txProofProve = transactLedger(pilotFixture, 'proof-prove', txCounter, () => {
      return service.proof({
        signed: {
          generation_id: 'proof',
          fence: '0',
          credential_id: pendingCredId,
          node_id: enrolled.nodeId,
          batch_id: proofId
        },
        body: {
          mode: 'prove',
          challenge,
          proof_id: proofId
        },
        lease: relProve.lease
      });
    });
  } finally {
    relProve();
  }

  if (!txProofProve.result?.proven) {
    throw new Error('proof prove did not succeed');
  }

  const proofConsumed = pilotFixture.db.prepare(
    'SELECT consumed_at_ms FROM sensor_credential_proofs WHERE proof_id = ? AND node_id = ?'
  ).get(proofId, enrolled.nodeId);
  if (!proofConsumed || proofConsumed.consumed_at_ms === null) {
    throw new Error('Consumed timestamp was not durably recorded on proven challenge');
  }

  return { txProofProve };
}

function exerciseCredentialTransitions(service, pilotFixture, enrolled, pendingCredId, txCounter) {
  const txActivate = transactLedger(pilotFixture, 'activate', txCounter, () => {
    return service.activatePendingCredential({
      pendingCredentialId: pendingCredId,
      nodeId: enrolled.nodeId
    });
  });

  const activeRow = pilotFixture.db.prepare(
    'SELECT state FROM sensor_node_credentials WHERE credential_id = ? AND node_id = ?'
  ).get(pendingCredId, enrolled.nodeId);
  const overlapRow = pilotFixture.db.prepare(
    'SELECT state FROM sensor_node_credentials WHERE credential_id = ? AND node_id = ?'
  ).get(enrolled.credentialId, enrolled.nodeId);
  if (activeRow?.state !== 'active' || overlapRow?.state !== 'overlap') {
    throw new Error('Active/overlap credential state transitions failed');
  }

  const txRevoke = transactLedger(pilotFixture, 'revoke', txCounter + 1, () => {
    return service.revokeCredential({
      credentialId: enrolled.credentialId,
      nodeId: enrolled.nodeId
    });
  });

  const revokedRow = pilotFixture.db.prepare(
    'SELECT state, revoked_at_ms FROM sensor_node_credentials WHERE credential_id = ? AND node_id = ?'
  ).get(enrolled.credentialId, enrolled.nodeId);
  if (revokedRow?.state !== 'revoked' || !revokedRow.revoked_at_ms) {
    throw new Error('Revoked credential state transition failed');
  }

  const txFinalize = transactLedger(pilotFixture, 'finalize', txCounter + 2, () => {
    return service.finalizeCredential({
      credentialId: enrolled.credentialId,
      nodeId: enrolled.nodeId
    });
  });

  const finalizedRow = pilotFixture.db.prepare(
    'SELECT finalized_at_ms FROM sensor_assignment_credential_finalizations WHERE credential_id = ? AND node_id = ?'
  ).get(enrolled.credentialId, enrolled.nodeId);
  if (!finalizedRow || !finalizedRow.finalized_at_ms) {
    throw new Error('Finalization record was not durably created');
  }

  return { txActivate, txRevoke, txFinalize };
}

function exerciseAbortPendingCredential(service, pilotFixture, enrolledNodeId, terrariumId, writeSecret, txCounter) {
  const abortCredId = crypto.randomBytes(16).toString('hex');
  const abortSecret = crypto.randomBytes(32);
  writeSecret({ credentialId: abortCredId, secret: abortSecret });

  const txRegAbort = transactLedger(pilotFixture, 'reg-abort', txCounter, () => {
    return service.registerCredentialMetadata({
      credentialId: abortCredId,
      nodeId: enrolledNodeId,
      state: 'pending',
      allowedTerrariumIds: [terrariumId],
      rejectExisting: true
    });
  });

  const txAbort = transactLedger(pilotFixture, 'abort', txCounter + 1, () => {
    return service.abortPendingCredential({
      credentialId: abortCredId,
      nodeId: enrolledNodeId
    });
  });

  const abortRow = pilotFixture.db.prepare(
    'SELECT 1 FROM sensor_node_credentials WHERE credential_id = ?'
  ).get(abortCredId);
  if (abortRow) {
    throw new Error('Aborted pending credential was not removed from sensor_node_credentials');
  }

  return { txRegAbort, txAbort, abortCredId };
}

function exerciseCoordinatorLifecycle(service, pilotFixture, advanceClock, txCounter) {
  const maintOpId = '00000000-0000-4000-8000-000000000071';
  const txBeginMaint = transactLedger(pilotFixture, 'maint-begin', txCounter, () => {
    return service.beginMaintenance({
      operationId: maintOpId,
      owner: 'coordinator-qual-owner',
      type: 'restore',
      scope: 'all'
    });
  });

  const coordDraining = pilotFixture.db.prepare(
    'SELECT singleton, operation_id, owner, phase FROM sensor_writer_coordinator WHERE singleton = 1'
  ).get();
  if (coordDraining?.phase !== 'draining' || coordDraining.operation_id !== maintOpId) {
    throw new Error('Coordinator row did not enter draining phase');
  }

  const txHoldMaint = transactLedger(pilotFixture, 'maint-hold', txCounter + 1, () => {
    return service.holdMaintenance(maintOpId);
  });

  const coordHeld = pilotFixture.db.prepare(
    'SELECT phase FROM sensor_writer_coordinator WHERE singleton = 1'
  ).get();
  if (coordHeld?.phase !== 'held') {
    throw new Error('Coordinator row did not enter held phase');
  }

  advanceClock(5000);
  const txHeartbeat = transactLedger(pilotFixture, 'maint-hb', txCounter + 2, () => {
    service.heartbeat(maintOpId);
    return { heartbeat: true };
  });

  advanceClock(70000);
  const recoverOpId = '00000000-0000-4000-8000-000000000072';
  const txRecover = transactLedger(pilotFixture, 'maint-recover', txCounter + 3, () => {
    return service.recoverStale({
      operationId: recoverOpId,
      owner: 'recovery-supervisor'
    });
  });

  if (txRecover.result?.phase !== 'blocked' || txRecover.result?.recoveredFrom !== maintOpId) {
    throw new Error('recoverStale did not transition coordinator to blocked');
  }

  const coordBlocked = pilotFixture.db.prepare(
    'SELECT operation_id, owner, phase FROM sensor_writer_coordinator WHERE singleton = 1'
  ).get();
  if (coordBlocked?.phase !== 'blocked' || coordBlocked.operation_id !== recoverOpId) {
    throw new Error('Coordinator row did not reflect CAS blocked recovery state');
  }

  const actualReleasedId = txRecover.result.operationId;
  const txRelease = transactLedger(pilotFixture, 'maint-release', txCounter + 4, () => {
    service.releaseMaintenance(actualReleasedId);
    return { released: true };
  });

  const coordReleased = pilotFixture.db.prepare(
    'SELECT count(*) as c FROM sensor_writer_coordinator'
  ).get().c;
  if (coordReleased !== 0) {
    throw new Error('Coordinator row was not deleted upon releaseMaintenance');
  }

  return { txBeginMaint, txHoldMaint, txHeartbeat, txRecover, txRelease };
}

function exerciseForcedRollbackIntegrity(service, pilotFixture, terrariumId, txCounter) {
  const preCursor = pilotFixture.ledger.cursor();
  const preJournalCount = pilotFixture.db.prepare('SELECT count(*) as c FROM _bw_journal').get().c;
  let forcedRollbackCaught = false;
  let mutationObserved = false;
  const credentialId = crypto.randomBytes(16).toString('hex');
  const nodeId = crypto.randomBytes(16).toString('hex');

  try {
    transactLedger(pilotFixture, 'forced-rollback', txCounter, () => {
      service.registerCredentialMetadata({ credentialId, nodeId, state: 'pending', allowedTerrariumIds: [terrariumId] });
      mutationObserved = Boolean(pilotFixture.db.prepare('SELECT 1 FROM sensor_node_credentials WHERE credential_id=?').get(credentialId));
      throw new Error('Forced rollback intentional simulation');
    });
  } catch (err) {
    if (err.message === 'Forced rollback intentional simulation') {
      forcedRollbackCaught = true;
    }
  }

  if (!forcedRollbackCaught || !mutationObserved) {
    throw new Error('Forced rollback was not caught');
  }

  const postCursor = pilotFixture.ledger.cursor();
  const postJournalCount = pilotFixture.db.prepare('SELECT count(*) as c FROM _bw_journal').get().c;
  const touchResidualCount = pilotFixture.db.prepare('SELECT count(*) as c FROM _bw_tx_touches').get().c;

  if (postCursor.sequence !== preCursor.sequence || postCursor.digest !== preCursor.digest ||
      pilotFixture.db.prepare('SELECT 1 FROM sensor_node_credentials WHERE credential_id=?').get(credentialId) ||
      pilotFixture.db.prepare('SELECT 1 FROM sensor_credential_terrariums WHERE credential_id=?').get(credentialId)) {
    throw new Error('Forced rollback improperly advanced ledger cursor sequence');
  }
  if (postJournalCount !== preJournalCount) {
    throw new Error('Forced rollback improperly inserted an entry into _bw_journal');
  }
  if (touchResidualCount !== 0) {
    throw new Error('Forced rollback left uncommitted residual rows in _bw_tx_touches');
  }
}

async function exercisePilotCredentialLifecycleWorkflows({
  pilotFixture,
  terrariumId = 'forest-1',
  secondaryTerrariumId = 'canopy-2',
  clock = null,
  initialTimestamp = 1760000000000,
  secretStore = null,
  secretsExposed = null
} = {}) {
  if (!pilotFixture || !pilotFixture.db || !pilotFixture.ledger) {
    throw new TypeError('Valid pilotFixture with db and ledger is required');
  }

  const deterministicClock = clock && typeof clock.now === 'function'
    ? clock
    : createDeterministicClock(initialTimestamp);
  workflowRuns.set(pilotFixture, crypto.randomBytes(8).toString('hex'));

  const localSecretStore = secretStore instanceof Map ? secretStore : new Map();
  const generatedSecrets = [];

  const writeCredentialSecret = ({ credentialId, secret }) => {
    const buf = Buffer.isBuffer(secret) ? Buffer.from(secret) : Buffer.from(String(secret), 'utf8');
    if (localSecretStore.has(credentialId)) throw new Error('Generated credential collides with caller-owned secret');
    localSecretStore.set(credentialId, buf);
    const item = { credentialId, secret: Buffer.from(buf), base64url: buf.toString('base64url') };
    generatedSecrets.push(item);
    if (Array.isArray(secretsExposed)) {
      secretsExposed.push(item);
    }
  };

  const readCredentialSecret = ({ credentialId }) => {
    return localSecretStore.get(credentialId) || null;
  };

  const deleteCredentialSecret = ({ credentialId }) => {
    localSecretStore.get(credentialId)?.fill(0);
    localSecretStore.delete(credentialId);
  };

  const proxiedDb = new Proxy(pilotFixture.db, {
    get(target, prop, receiver) {
      if (prop === 'close') return () => {};
      return Reflect.get(target, prop, receiver);
    }
  });

  const validTerrariums = new Set([terrariumId, secondaryTerrariumId]);
  const validateTerrarium = id => typeof id === 'string' && validTerrariums.has(id);

  const service = createSensorAuthorityService({
    config: { enabled: true, runtimeSchema: 'v11', dbPath: pilotFixture.dbPath },
    openStore: () => proxiedDb,
    hashPayload: hashSensorPayload,
    writeCredentialSecret,
    readCredentialSecret,
    deleteCredentialSecret,
    validateTerrarium,
    now: deterministicClock.now,
    staleAfterMs: 60000,
    randomBytes: crypto.randomBytes
  });

  try {
    let counter = 100;
    const successfulTransactions = [];

    // 1. Unknown explicit terrarium rejected before mutable effects
    exerciseUnknownTerrariumNegative(service);

    // 2. Primary enrollNode
    counter += 1;
    const { txEnroll, enrolled } = exerciseEnrollmentStep(
      service, pilotFixture, terrariumId, secondaryTerrariumId, counter
    );
    successfulTransactions.push(txEnroll);

    // 3. Register pending credential metadata
    counter += 1;
    const { txRegPending, pendingCredId } = exerciseRegisterPendingStep(
      service, pilotFixture, enrolled.nodeId, terrariumId, secondaryTerrariumId, writeCredentialSecret, counter
    );
    successfulTransactions.push(txRegPending);

    // 4. Claim nonce on batch route
    counter += 1;
    const { txClaimNonce, nonceHex, expiresAtMs, timestampSeconds } = exerciseClaimNonceStep(
      service, pilotFixture, enrolled, terrariumId, deterministicClock.now, counter
    );
    successfulTransactions.push(txClaimNonce);

    // 5. Negative: replayed nonce rejected
    counter += 1;
    exerciseReplayNonceNegative(
      service, pilotFixture, enrolled, terrariumId, nonceHex, expiresAtMs, timestampSeconds, counter
    );

    // 6. Claim authenticated nonce
    counter += 1;
    const { txAuthNonce } = exerciseClaimAuthNonceStep(
      service, pilotFixture, enrolled, deterministicClock.now, counter
    );
    successfulTransactions.push(txAuthNonce);

    // 7. Proof prepare
    counter += 1;
    const { txProofPrep, proofId, challenge } = exerciseProofPrepareStep(
      service, pilotFixture, enrolled, pendingCredId, counter
    );
    successfulTransactions.push(txProofPrep);

    // 8. Negative: unauthorized proof challenge rejected
    counter += 1;
    exerciseUnauthorizedProofNegative(
      service, pilotFixture, enrolled, pendingCredId, proofId, counter
    );

    // 9. Proof prove
    counter += 1;
    const { txProofProve } = exerciseProofProveStep(
      service, pilotFixture, enrolled, pendingCredId, proofId, challenge, counter
    );
    successfulTransactions.push(txProofProve);

    // 10-12. Activate, revoke, finalize credential
    counter += 1;
    const { txActivate, txRevoke, txFinalize } = exerciseCredentialTransitions(
      service, pilotFixture, enrolled, pendingCredId, counter
    );
    successfulTransactions.push(txActivate, txRevoke, txFinalize);
    counter += 2;

    // 13. Abort pending credential
    counter += 1;
    const { txRegAbort, txAbort } = exerciseAbortPendingCredential(
      service, pilotFixture, enrolled.nodeId, terrariumId, writeCredentialSecret, counter
    );
    successfulTransactions.push(txRegAbort, txAbort);
    counter += 1;

    // 14-18. Coordinator lifecycle
    counter += 1;
    const { txBeginMaint, txHoldMaint, txHeartbeat, txRecover, txRelease } = exerciseCoordinatorLifecycle(
      service, pilotFixture, deterministicClock.advance, counter
    );
    successfulTransactions.push(txBeginMaint, txHoldMaint, txHeartbeat, txRecover, txRelease);
    counter += 4;

    // 19. Forced rollback integrity
    counter += 1;
    exerciseForcedRollbackIntegrity(service, pilotFixture, terrariumId, counter);

    // Collect and sort all unique droppedTouches across transactions
    const droppedTouchesSet = new Set();
    for (const tx of successfulTransactions) {
      if (Array.isArray(tx.droppedTouches)) {
        for (const tbl of tx.droppedTouches) {
          droppedTouchesSet.add(tbl);
        }
      }
    }
    const sortedDroppedTouches = [...droppedTouchesSet].sort();

    return {
      workflow: 'pilot-credential-coordinator-lifecycle',
      status: 'PASSED',
      executed: [
        'unknown-terrarium-rejected',
        'enroll-node',
        'register-credential-metadata-pending',
        'claim-nonce-batch',
        'replayed-nonce-rejected',
        'claim-authenticated-nonce',
        'proof-prepare',
        'unauthorized-proof-rejected',
        'proof-prove',
        'activate-pending-credential',
        'revoke-credential',
        'finalize-credential',
        'abort-pending-credential',
        'coordinator-begin-draining',
        'coordinator-hold',
        'coordinator-heartbeat',
        'coordinator-recover-stale-blocked',
        'coordinator-release-maintenance',
        'forced-rollback-no-advance'
      ],
      methodIds: [
        'enrollNode',
        'registerCredentialMetadata',
        'claimNonce',
        'claimAuthenticatedNonce',
        'proof',
        'activatePendingCredential',
        'revokeCredential',
        'finalizeCredential',
        'abortPendingCredential',
        'beginMaintenance',
        'holdMaintenance',
        'heartbeat',
        'recoverStale',
        'releaseMaintenance'
      ],
      witnessSequences: successfulTransactions.map(tx => tx.sequence),
      droppedTouches: sortedDroppedTouches,
      proofSummary: {
        modesExercised: ['prepare', 'prove'],
        proofCompleted: true
      }
    };
  } finally {
    service.close();
    for (const { credentialId } of generatedSecrets) deleteCredentialSecret({ credentialId });
    workflowRuns.delete(pilotFixture);
  }
}

module.exports = {
  createDeterministicClock,
  exercisePilotCredentialLifecycleWorkflows
};
