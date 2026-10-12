'use strict';

const {
  canonicalOwnerInput,
  unwrapAndValidateOwnerInput,
  unwrapAndValidateArtifact,
  canonicalRecoveryArtifact,
  recoverySwitchDigests,
  signRecoveryEnvelope,
  validateRecoveryPairContext,
  validateRecoveryAttestationContext,
  validateRecoveryAuthorizationContext,
  validateRecoveryReceiptContext,
  validateRecoveryActivationAckContext,
  validateRecoveryReplayRequestContext,
  validateRecoveryReplayAckContext,
  PAIR_DEADLINE_MS,
  sha256
} = require('../lib/sensor-recovery-canonical');

const {
  createCanonicalTestVectors
} = require('./helpers/sensor-recovery-canonical-fixture');

describe('sensor-recovery-canonical semantic context validation', () => {
  const {
    testSecretKey,
    validScopeQ,
    validOldPointer,
    validNewPointer,
    validActiveObservation,
    validHistPointer,
    validHistSeal,
    validClosingSeal,
    validTailSeal,
    validMaxFence,
    baseOwnerInput,
    validB
  } = createCanonicalTestVectors();

  const canonicalOwnerResult = canonicalOwnerInput(baseOwnerInput);

  const pairArtifact = canonicalRecoveryArtifact({
    contract_version: 'bw07-recovery-pair-v1',
    ...validB,
    state: 'prepared',
    nonce: 'c'.repeat(64),
    issued_at_ms: 1000000,
    expires_at_ms: 1000000 + PAIR_DEADLINE_MS,
    scopes: [validScopeQ]
  });

  const attestationArtifact = canonicalRecoveryArtifact({
    contract_version: 'bw07-recovery-attestation-v1',
    ...validB,
    state: 'attested',
    nonce: 'd'.repeat(64),
    pair_sha256: pairArtifact.sha256,
    challenge_nonce: pairArtifact.value.nonce,
    active_assignments: [validActiveObservation],
    historical_seals: [validHistSeal],
    max_known_fences: [validMaxFence],
    local_sample_high_water: 48650
  });

  const authArtifact = canonicalRecoveryArtifact({
    contract_version: 'bw07-recovery-authorization-v1',
    ...validB,
    state: 'staged',
    nonce: 'e'.repeat(64),
    pair_sha256: pairArtifact.sha256,
    attestation_sha256: attestationArtifact.sha256,
    issued_at_ms: 1000100,
    expires_at_ms: pairArtifact.value.expires_at_ms,
    old_assignments: [validOldPointer],
    new_assignments: [validNewPointer],
    historical_seals: [validHistSeal]
  });

  const switchDigests = recoverySwitchDigests({
    B: validB,
    node_id: 'node-a',
    assignments: [validNewPointer],
    pair_sha256: pairArtifact.sha256,
    authorization_sha256: authArtifact.sha256,
    old_seals: [validHistSeal, validClosingSeal],
    new_assignments: [validNewPointer],
    local_sample_high_water: 48652
  });

  const receiptArtifact = canonicalRecoveryArtifact({
    contract_version: 'bw07-recovery-activation-receipt-v1',
    ...validB,
    state: 'switched',
    nonce: 'f'.repeat(64),
    pair_sha256: pairArtifact.sha256,
    attestation_sha256: attestationArtifact.sha256,
    authorization_sha256: authArtifact.sha256,
    old_seals: [validHistSeal, validClosingSeal],
    new_assignments: [validNewPointer],
    active_map_sha256: switchDigests.active_map.sha256,
    transport_binding_sha256: switchDigests.transport_binding.sha256,
    local_sample_high_water: 48652,
    switch_record_sha256: switchDigests.switch_record.sha256
  });

  describe('canonicalOwnerInput context validations', () => {
    test('enforces unique credentials, operations, and non-conflicting scopes', () => {
      // Duplicate fresh_credential_id across nodes
      expect(() => canonicalOwnerInput({
        ...baseOwnerInput,
        nodes: [
          baseOwnerInput.nodes[0],
          {
            node_id: 'node-b',
            fresh_credential_id: 'credential-new-a', // duplicate
            operation_id: '55555555-5555-4555-8555-555555555555',
            scopes: [validScopeQ]
          }
        ]
      })).toThrow(/Duplicate fresh_credential_id/);

      // Duplicate operation_id across nodes
      expect(() => canonicalOwnerInput({
        ...baseOwnerInput,
        nodes: [
          baseOwnerInput.nodes[0],
          {
            node_id: 'node-b',
            fresh_credential_id: 'credential-new-b',
            operation_id: '33333333-3333-4333-8333-333333333333', // duplicate
            scopes: [validScopeQ]
          }
        ]
      })).toThrow(/Duplicate operation_id/);

      // Duplicate physical channel within same node
      const cfgPayloadChannel0 = '{"channel":0,"terrarium":"terra-2","label":"temp2"}';
      const cfgShaChannel0 = sha256(Buffer.from(cfgPayloadChannel0, 'utf8'));
      const scope2Channel0 = {
        terrarium_id: 'terra-2',
        label: 'temp2',
        max_archived_fence: 1,
        config_revision: {
          id: 'c-dup-ch',
          sha256: cfgShaChannel0,
          payload_hex: Buffer.from(cfgPayloadChannel0, 'utf8').toString('hex')
        },
        calibration_revision: validScopeQ.calibration_revision
      };

      expect(() => canonicalOwnerInput({
        ...baseOwnerInput,
        nodes: [
          {
            ...baseOwnerInput.nodes[0],
            scopes: [validScopeQ, scope2Channel0] // both have channel 0!
          }
        ]
      })).toThrow(/Duplicate physical channel in node approved scopes/);

      // Conflicting scope across different nodes
      expect(() => canonicalOwnerInput({
        ...baseOwnerInput,
        nodes: [
          baseOwnerInput.nodes[0],
          {
            node_id: 'node-b',
            fresh_credential_id: 'credential-new-b',
            operation_id: '55555555-5555-4555-8555-555555555555',
            scopes: [validScopeQ] // same scope terra/temp as node-a!
          }
        ]
      })).toThrow(/Conflicting approved scope across nodes/);
    });
  });

  describe('validateRecoveryPairContext', () => {
    test('validates pair against owner input and deadline', () => {
      expect(validateRecoveryPairContext(pairArtifact.value, {
        ownerInput: canonicalOwnerResult,
        nowMs: 1000500
      })).toBe(true);

      // nowMs omitted and nowMs: null
      expect(validateRecoveryPairContext(pairArtifact.value, {
        ownerInput: canonicalOwnerResult
      })).toBe(true);
      expect(validateRecoveryPairContext(pairArtifact.value, {
        ownerInput: canonicalOwnerResult,
        nowMs: null
      })).toBe(true);

      // Wrong version
      expect(() => validateRecoveryPairContext({ ...pairArtifact.value, contract_version: 'wrong' }, { ownerInput: canonicalOwnerResult }))
        .toThrow(/Artifact must be bw07-recovery-pair-v1/);

      // Missing ownerInput
      expect(() => validateRecoveryPairContext(pairArtifact.value, {}))
        .toThrow(/ownerInput is required/);

      // owner_input_sha256 mismatch
      expect(() => validateRecoveryPairContext({ ...pairArtifact.value, owner_input_sha256: '0'.repeat(64) }, { ownerInput: canonicalOwnerResult }))
        .toThrow(/owner_input_sha256 does not match/);

      // node_id not in owner input
      expect(() => validateRecoveryPairContext({ ...pairArtifact.value, node_id: 'unknown-node' }, { ownerInput: canonicalOwnerResult }))
        .toThrow(/not in approved owner input/);

      // fresh_credential_id mismatch
      expect(() => validateRecoveryPairContext({ ...pairArtifact.value, fresh_credential_id: 'cred-other' }, { ownerInput: canonicalOwnerResult }))
        .toThrow(/fresh_credential_id does not match/);

      // operation_id mismatch
      expect(() => validateRecoveryPairContext({ ...pairArtifact.value, operation_id: '99999999-9999-4999-8999-999999999999' }, { ownerInput: canonicalOwnerResult }))
        .toThrow(/operation_id does not match/);

      // scopes mismatch
      expect(() => validateRecoveryPairContext({
        ...pairArtifact.value,
        scopes: [{ ...validScopeQ, max_archived_fence: 99 }]
      }, { ownerInput: canonicalOwnerResult })).toThrow(/scopes do not match/);

      // nowMs expired or premature
      expect(() => validateRecoveryPairContext(pairArtifact.value, {
        ownerInput: canonicalOwnerResult,
        nowMs: pairArtifact.value.expires_at_ms + 1000
      })).toThrow(/expired or is premature/);

      expect(() => validateRecoveryPairContext(pairArtifact.value, {
        ownerInput: canonicalOwnerResult,
        nowMs: -5
      })).toThrow(/safe integer between 0/);
    });
  });

  describe('validateRecoveryAttestationContext', () => {
    test('validates attestation bindings, challenge nonce, and approved scopes', () => {
      expect(validateRecoveryAttestationContext(attestationArtifact.value, {
        pairArtifact: pairArtifact.value
      })).toBe(true);

      // Wrong version
      expect(() => validateRecoveryAttestationContext({ ...attestationArtifact.value, contract_version: 'wrong' }, { pairArtifact: pairArtifact.value }))
        .toThrow(/Artifact must be bw07-recovery-attestation-v1/);

      // Missing pairArtifact
      expect(() => validateRecoveryAttestationContext(attestationArtifact.value, {}))
        .toThrow(/pairArtifact is required/);

      // B binding mismatch
      expect(() => validateRecoveryAttestationContext({ ...attestationArtifact.value, recovery_id: '0'.repeat(32) }, { pairArtifact: pairArtifact.value }))
        .toThrow(/binding field 'recovery_id' does not match pair/);

      // pair_sha256 mismatch
      expect(() => validateRecoveryAttestationContext({ ...attestationArtifact.value, pair_sha256: '0'.repeat(64) }, { pairArtifact: pairArtifact.value }))
        .toThrow(/pair_sha256 does not match pair/);

      // challenge_nonce mismatch
      expect(() => validateRecoveryAttestationContext({ ...attestationArtifact.value, challenge_nonce: '0'.repeat(64) }, { pairArtifact: pairArtifact.value }))
        .toThrow(/challenge_nonce does not match pair nonce/);

      // Active assignment with unapproved scope
      const unapprovedCfg = '{"channel":0,"terrarium":"unapproved-terra","label":"temp"}';
      const unapprovedPointer = {
        ...validOldPointer,
        terrarium_id: 'unapproved-terra',
        config_revision: {
          id: 'c-unapp',
          sha256: sha256(Buffer.from(unapprovedCfg, 'utf8')),
          payload_hex: Buffer.from(unapprovedCfg, 'utf8').toString('hex')
        }
      };
      const unapprovedActive = {
        pointer: unapprovedPointer,
        counter_at_attestation: 10
      };
      expect(() => validateRecoveryAttestationContext({
        ...attestationArtifact.value,
        active_assignments: [unapprovedActive]
      }, { pairArtifact: pairArtifact.value })).toThrow(/not in approved pair scopes/);

      // Missing max_known_fence for approved scope
      expect(() => validateRecoveryAttestationContext({
        ...attestationArtifact.value,
        max_known_fences: [{ terrarium_id: 'other', label: 'temp', max_known_fence: 1 }]
      }, { pairArtifact: pairArtifact.value })).toThrow(/missing approved scope/);
    });
  });

  describe('validateRecoveryAuthorizationContext', () => {
    test('validates authorization deadlines, fence monotonicity, and fresh UUIDs', () => {
      expect(validateRecoveryAuthorizationContext(authArtifact.value, {
        pairArtifact: pairArtifact.value,
        attestationArtifact: attestationArtifact.value,
        nowMs: 1000200
      })).toBe(true);

      // Wrong version
      expect(() => validateRecoveryAuthorizationContext({ ...authArtifact.value, contract_version: 'wrong' }, { pairArtifact: pairArtifact.value, attestationArtifact: attestationArtifact.value }))
        .toThrow(/Artifact must be bw07-recovery-authorization-v1/);

      // Missing prerequisites
      expect(() => validateRecoveryAuthorizationContext(authArtifact.value, {}))
        .toThrow(/pairArtifact is required/);
      expect(() => validateRecoveryAuthorizationContext(authArtifact.value, { pairArtifact: pairArtifact.value }))
        .toThrow(/attestationArtifact is required/);

      // B binding mismatch
      expect(() => validateRecoveryAuthorizationContext({ ...authArtifact.value, node_id: 'other' }, { pairArtifact: pairArtifact.value, attestationArtifact: attestationArtifact.value }))
        .toThrow(/binding field 'node_id' does not match pair/);

      // Hashes mismatch
      expect(() => validateRecoveryAuthorizationContext({ ...authArtifact.value, pair_sha256: '0'.repeat(64) }, { pairArtifact: pairArtifact.value, attestationArtifact: attestationArtifact.value }))
        .toThrow(/pair_sha256 does not match/);
      expect(() => validateRecoveryAuthorizationContext({ ...authArtifact.value, attestation_sha256: '0'.repeat(64) }, { pairArtifact: pairArtifact.value, attestationArtifact: attestationArtifact.value }))
        .toThrow(/attestation_sha256 does not match/);

      // Deadline not inherited
      expect(() => validateRecoveryAuthorizationContext({ ...authArtifact.value, expires_at_ms: 1000100 + 5000 }, { pairArtifact: pairArtifact.value, attestationArtifact: attestationArtifact.value }))
        .toThrow(/expires_at_ms must inherit exact pair deadline/);

      // Expired first publication deadline
      expect(() => validateRecoveryAuthorizationContext(authArtifact.value, {
        pairArtifact: pairArtifact.value,
        attestationArtifact: attestationArtifact.value,
        nowMs: authArtifact.value.expires_at_ms + 100
      })).toThrow(/first publication deadline has expired/);

      // New fence not strictly higher than archived max fence (7)
      expect(() => validateRecoveryAuthorizationContext({
        ...authArtifact.value,
        new_assignments: [{ ...validNewPointer, fence: 7 }] // not > 7!
      }, { pairArtifact: pairArtifact.value, attestationArtifact: attestationArtifact.value }))
        .toThrow(/must be strictly greater than archived max fence/);

      // New fence not strictly higher than Pi-known max fence (7)
      expect(() => validateRecoveryAuthorizationContext({
        ...authArtifact.value,
        new_assignments: [{ ...validNewPointer, fence: 7 }]
      }, { pairArtifact: pairArtifact.value, attestationArtifact: attestationArtifact.value }))
        .toThrow(/must be strictly greater than/);

      // Reused old generation ID (not fresh)
      expect(() => validateRecoveryAuthorizationContext({
        ...authArtifact.value,
        new_assignments: [{ ...validNewPointer, generation_id: validHistPointer.generation_id }]
      }, { pairArtifact: pairArtifact.value, attestationArtifact: attestationArtifact.value }))
        .toThrow(/must be completely fresh/);
    });
  });

  describe('validateRecoveryReceiptContext', () => {
    test('validates receipt hashes, switch digests, and new assignments', () => {
      expect(validateRecoveryReceiptContext(receiptArtifact.value, {
        pairArtifact: pairArtifact.value,
        attestationArtifact: attestationArtifact.value,
        authArtifact: authArtifact.value,
        switchDigests
      })).toBe(true);

      // Wrong version
      expect(() => validateRecoveryReceiptContext({ ...receiptArtifact.value, contract_version: 'wrong' }, { pairArtifact: pairArtifact.value, attestationArtifact: attestationArtifact.value, authArtifact: authArtifact.value, switchDigests }))
        .toThrow(/Artifact must be bw07-recovery-activation-receipt-v1/);

      // Missing prerequisites
      expect(() => validateRecoveryReceiptContext(receiptArtifact.value, {}))
        .toThrow(/pairArtifact is required/);
      expect(() => validateRecoveryReceiptContext(receiptArtifact.value, { pairArtifact: pairArtifact.value }))
        .toThrow(/attestationArtifact is required/);
      expect(() => validateRecoveryReceiptContext(receiptArtifact.value, { pairArtifact: pairArtifact.value, attestationArtifact: attestationArtifact.value }))
        .toThrow(/authArtifact is required/);
      // Caller switchDigests is optional (recomputed internally), but tampered caller switchDigests rejects
      expect(validateRecoveryReceiptContext(receiptArtifact.value, {
        pairArtifact: pairArtifact.value,
        attestationArtifact: attestationArtifact.value,
        authArtifact: authArtifact.value
      })).toBe(true);

      expect(() => validateRecoveryReceiptContext(receiptArtifact.value, {
        pairArtifact: pairArtifact.value,
        attestationArtifact: attestationArtifact.value,
        authArtifact: authArtifact.value,
        switchDigests: {
          ...switchDigests,
          active_map: { ...switchDigests.active_map, sha256: '0'.repeat(64) }
        }
      })).toThrow(/caller switchDigests active_map mismatch/);

      // B binding mismatch
      expect(() => validateRecoveryReceiptContext({ ...receiptArtifact.value, endpoint: 'https://other.invalid' }, { pairArtifact: pairArtifact.value, attestationArtifact: attestationArtifact.value, authArtifact: authArtifact.value, switchDigests }))
        .toThrow(/binding field 'endpoint' does not match pair/);

      // Digest mismatches
      expect(() => validateRecoveryReceiptContext({ ...receiptArtifact.value, active_map_sha256: '0'.repeat(64) }, { pairArtifact: pairArtifact.value, attestationArtifact: attestationArtifact.value, authArtifact: authArtifact.value, switchDigests }))
        .toThrow(/active_map_sha256 does not match/);
      expect(() => validateRecoveryReceiptContext({ ...receiptArtifact.value, transport_binding_sha256: '0'.repeat(64) }, { pairArtifact: pairArtifact.value, attestationArtifact: attestationArtifact.value, authArtifact: authArtifact.value, switchDigests }))
        .toThrow(/transport_binding_sha256 does not match/);
      expect(() => validateRecoveryReceiptContext({ ...receiptArtifact.value, switch_record_sha256: '0'.repeat(64) }, { pairArtifact: pairArtifact.value, attestationArtifact: attestationArtifact.value, authArtifact: authArtifact.value, switchDigests }))
        .toThrow(/switch_record_sha256 does not match/);

      // new_assignments mismatch
      expect(() => validateRecoveryReceiptContext({
        ...receiptArtifact.value,
        new_assignments: [{ ...validNewPointer, fence: 99 }]
      }, { pairArtifact: pairArtifact.value, attestationArtifact: attestationArtifact.value, authArtifact: authArtifact.value, switchDigests }))
        .toThrow(/new_assignments does not match/);

      // Predecessor hash mismatches
      expect(() => validateRecoveryReceiptContext({ ...receiptArtifact.value, pair_sha256: '0'.repeat(64) }, { pairArtifact: pairArtifact.value, attestationArtifact: attestationArtifact.value, authArtifact: authArtifact.value }))
        .toThrow(/receipt pair_sha256 does not match pair digest/);
      expect(() => validateRecoveryReceiptContext({ ...receiptArtifact.value, attestation_sha256: '0'.repeat(64) }, { pairArtifact: pairArtifact.value, attestationArtifact: attestationArtifact.value, authArtifact: authArtifact.value }))
        .toThrow(/receipt attestation_sha256 does not match attestation digest/);
      expect(() => validateRecoveryReceiptContext({ ...receiptArtifact.value, authorization_sha256: '0'.repeat(64) }, { pairArtifact: pairArtifact.value, attestationArtifact: attestationArtifact.value, authArtifact: authArtifact.value }))
        .toThrow(/receipt authorization_sha256 does not match authorization digest/);

      // new_assignments count mismatch
      expect(() => validateRecoveryReceiptContext({ ...receiptArtifact.value, new_assignments: [] }, { pairArtifact: pairArtifact.value, attestationArtifact: attestationArtifact.value, authArtifact: authArtifact.value }))
        .toThrow();

      // old_seals count mismatch
      expect(() => validateRecoveryReceiptContext({ ...receiptArtifact.value, old_seals: [receiptArtifact.value.old_seals[0]] }, { pairArtifact: pairArtifact.value, attestationArtifact: attestationArtifact.value, authArtifact: authArtifact.value }))
        .toThrow(/receipt old_seals count/);

      // missing historical seal
      const fakeHistSeal = { pointer: { ...validHistPointer, generation_id: 'g-other' }, final_sequence: 10 };
      expect(() => validateRecoveryReceiptContext({ ...receiptArtifact.value, old_seals: [fakeHistSeal, receiptArtifact.value.old_seals[1]] }, { pairArtifact: pairArtifact.value, attestationArtifact: attestationArtifact.value, authArtifact: authArtifact.value }))
        .toThrow(/receipt old_seals missing immutable historical seal/);

      // modified historical seal final_sequence
      const modHistSeq = { ...receiptArtifact.value.old_seals[0], final_sequence: 999 };
      expect(() => validateRecoveryReceiptContext({ ...receiptArtifact.value, old_seals: [modHistSeq, receiptArtifact.value.old_seals[1]] }, { pairArtifact: pairArtifact.value, attestationArtifact: attestationArtifact.value, authArtifact: authArtifact.value }))
        .toThrow(/receipt old_seals modified immutable historical seal final sequence/);

      // modified historical seal pointer
      const modHistPtr = { ...receiptArtifact.value.old_seals[0], pointer: { ...receiptArtifact.value.old_seals[0].pointer, fence: 99 } };
      expect(() => validateRecoveryReceiptContext({ ...receiptArtifact.value, old_seals: [modHistPtr, receiptArtifact.value.old_seals[1]] }, { pairArtifact: pairArtifact.value, attestationArtifact: attestationArtifact.value, authArtifact: authArtifact.value }))
        .toThrow(/receipt old_seals modified immutable historical seal pointer/);

      // missing active closing seal
      const fakeActSeal = { pointer: { ...validOldPointer, generation_id: 'g-other-act' }, final_sequence: 150 };
      expect(() => validateRecoveryReceiptContext({ ...receiptArtifact.value, old_seals: [receiptArtifact.value.old_seals[0], fakeActSeal] }, { pairArtifact: pairArtifact.value, attestationArtifact: attestationArtifact.value, authArtifact: authArtifact.value }))
        .toThrow(/receipt old_seals missing active-generation closing seal/);

      // closing seal sequence < counter_at_attestation
      const lowActSeq = { ...receiptArtifact.value.old_seals[1], final_sequence: 5 };
      expect(() => validateRecoveryReceiptContext({ ...receiptArtifact.value, old_seals: [receiptArtifact.value.old_seals[0], lowActSeq] }, { pairArtifact: pairArtifact.value, attestationArtifact: attestationArtifact.value, authArtifact: authArtifact.value }))
        .toThrow(/must be >= attested counter/);

      // closing seal pointer does not match attested active pointer
      const modActPtr = { ...receiptArtifact.value.old_seals[1], pointer: { ...receiptArtifact.value.old_seals[1].pointer, fence: 99 } };
      expect(() => validateRecoveryReceiptContext({ ...receiptArtifact.value, old_seals: [receiptArtifact.value.old_seals[0], modActPtr] }, { pairArtifact: pairArtifact.value, attestationArtifact: attestationArtifact.value, authArtifact: authArtifact.value }))
        .toThrow(/closing seal pointer does not match attested active pointer/);

      // switchDigests transport_binding and switch_record mismatches
      expect(() => validateRecoveryReceiptContext(receiptArtifact.value, {
        pairArtifact: pairArtifact.value,
        attestationArtifact: attestationArtifact.value,
        authArtifact: authArtifact.value,
        switchDigests: { ...switchDigests, transport_binding: { ...switchDigests.transport_binding, sha256: '0'.repeat(64) } }
      })).toThrow(/caller switchDigests transport_binding mismatch/);

      expect(() => validateRecoveryReceiptContext(receiptArtifact.value, {
        pairArtifact: pairArtifact.value,
        attestationArtifact: attestationArtifact.value,
        authArtifact: authArtifact.value,
        switchDigests: { ...switchDigests, switch_record: { ...switchDigests.switch_record, sha256: '0'.repeat(64) } }
      })).toThrow(/caller switchDigests switch_record mismatch/);
    });
  });

  describe('validateRecoveryActivationAckContext, validateRecoveryReplayRequestContext, and validateRecoveryReplayAckContext', () => {
    const ackArtifact = canonicalRecoveryArtifact({
      contract_version: 'bw07-recovery-activation-ack-v1',
      ...validB,
      state: 'activated',
      nonce: '5'.repeat(64),
      authorization_sha256: authArtifact.sha256,
      receipt_sha256: receiptArtifact.sha256,
      active_map_sha256: switchDigests.active_map.sha256,
      transport_binding_sha256: switchDigests.transport_binding.sha256
    });

    const batchBytes = Buffer.from('v1-batch-test', 'utf8');
    const reqArtifact = canonicalRecoveryArtifact({
      contract_version: 'bw07-recovery-replay-request-v1',
      ...validB,
      state: 'replay',
      nonce: '6'.repeat(64),
      sent_at_ms: 1700000000500,
      receipt_sha256: receiptArtifact.sha256,
      cursor_before: 0,
      cursor_after: 10,
      batch_hex: batchBytes.toString('hex')
    });

    const reqEnvelope = signRecoveryEnvelope({
      artifact: reqArtifact,
      signingCredentialId: validB.fresh_credential_id,
      secretKey: testSecretKey
    });

    const replayAckArtifact = canonicalRecoveryArtifact({
      contract_version: 'bw07-recovery-replay-ack-v1',
      ...validB,
      state: 'accepted',
      nonce: '6'.repeat(64),
      request_sha256: reqEnvelope.sha256,
      receipt_sha256: receiptArtifact.sha256,
      cursor_before: 0,
      cursor_after: 10,
      batch_id: '88888888-8888-4888-8888-888888888888',
      batch_body_sha256: sha256(batchBytes),
      ack_body_hex: '040506'
    });

    test('validateRecoveryActivationAckContext positive and rejections', () => {
      expect(validateRecoveryActivationAckContext(ackArtifact.value, {
        authArtifact: authArtifact.value,
        receiptArtifact: receiptArtifact.value
      })).toBe(true);

      // missing prerequisites
      expect(() => validateRecoveryActivationAckContext(ackArtifact.value, {})).toThrow(/authArtifact is required/);
      expect(() => validateRecoveryActivationAckContext(ackArtifact.value, { authArtifact: authArtifact.value })).toThrow(/receiptArtifact is required/);

      // B key mismatch
      expect(() => validateRecoveryActivationAckContext({ ...ackArtifact.value, node_id: 'other' }, { authArtifact: authArtifact.value, receiptArtifact: receiptArtifact.value }))
        .toThrow(/activation ACK binding field 'node_id' does not match/);

      // Hash mismatches
      expect(() => validateRecoveryActivationAckContext({ ...ackArtifact.value, authorization_sha256: '0'.repeat(64) }, { authArtifact: authArtifact.value, receiptArtifact: receiptArtifact.value }))
        .toThrow(/activation ACK authorization_sha256 does not match/);
      expect(() => validateRecoveryActivationAckContext({ ...ackArtifact.value, receipt_sha256: '0'.repeat(64) }, { authArtifact: authArtifact.value, receiptArtifact: receiptArtifact.value }))
        .toThrow(/activation ACK receipt_sha256 does not match/);
      expect(() => validateRecoveryActivationAckContext({ ...ackArtifact.value, active_map_sha256: '0'.repeat(64) }, { authArtifact: authArtifact.value, receiptArtifact: receiptArtifact.value }))
        .toThrow(/activation ACK active_map_sha256 does not match/);
      expect(() => validateRecoveryActivationAckContext({ ...ackArtifact.value, transport_binding_sha256: '0'.repeat(64) }, { authArtifact: authArtifact.value, receiptArtifact: receiptArtifact.value }))
        .toThrow(/activation ACK transport_binding_sha256 does not match/);

      // The authorization actually used must be the one embedded in the receipt, not merely rehashed
      const authOtherNode = canonicalRecoveryArtifact({ ...authArtifact.value, node_id: 'other-node' });
      const ackAuthOtherNode = canonicalRecoveryArtifact({ ...ackArtifact.value, authorization_sha256: authOtherNode.sha256 });
      expect(() => validateRecoveryActivationAckContext(ackAuthOtherNode.value, { authArtifact: authOtherNode, receiptArtifact: receiptArtifact.value }))
        .toThrow(/activation ACK authorization binding field 'node_id' does not match receipt/);

      const authBadPair = canonicalRecoveryArtifact({ ...authArtifact.value, pair_sha256: '0'.repeat(64) });
      const ackAuthBadPair = canonicalRecoveryArtifact({ ...ackArtifact.value, authorization_sha256: authBadPair.sha256 });
      expect(() => validateRecoveryActivationAckContext(ackAuthBadPair.value, { authArtifact: authBadPair, receiptArtifact: receiptArtifact.value }))
        .toThrow(/activation ACK authorization pair_sha256 does not match receipt/);

      const authBadAtt = canonicalRecoveryArtifact({ ...authArtifact.value, attestation_sha256: '0'.repeat(64) });
      const ackAuthBadAtt = canonicalRecoveryArtifact({ ...ackArtifact.value, authorization_sha256: authBadAtt.sha256 });
      expect(() => validateRecoveryActivationAckContext(ackAuthBadAtt.value, { authArtifact: authBadAtt, receiptArtifact: receiptArtifact.value }))
        .toThrow(/activation ACK authorization attestation_sha256 does not match receipt/);
    });

    test('validateRecoveryReplayRequestContext positive and rejections', () => {
      expect(validateRecoveryReplayRequestContext(reqArtifact.value, {
        receiptArtifact: receiptArtifact.value
      })).toBe(true);

      expect(() => validateRecoveryReplayRequestContext(reqArtifact.value, {})).toThrow(/receiptArtifact is required/);

      expect(() => validateRecoveryReplayRequestContext({ ...reqArtifact.value, node_id: 'other' }, { receiptArtifact: receiptArtifact.value }))
        .toThrow(/replay request binding field 'node_id' does not match/);

      expect(() => validateRecoveryReplayRequestContext({ ...reqArtifact.value, receipt_sha256: '0'.repeat(64) }, { receiptArtifact: receiptArtifact.value }))
        .toThrow(/replay request receipt_sha256 does not match/);
    });

    test('validateRecoveryReplayAckContext positive and rejections', () => {
      expect(validateRecoveryReplayAckContext(replayAckArtifact.value, {
        reqArtifact: reqArtifact.value,
        receiptArtifact: receiptArtifact.value,
        requestEnvelope: reqEnvelope
      })).toBe(true);

      // Envelope provided as Buffer, string, and canonical value object
      expect(validateRecoveryReplayAckContext(replayAckArtifact.value, {
        reqArtifact: reqArtifact.value,
        receiptArtifact: receiptArtifact.value,
        requestEnvelope: reqEnvelope.bytes
      })).toBe(true);
      expect(validateRecoveryReplayAckContext(replayAckArtifact.value, {
        reqArtifact: reqArtifact.value,
        receiptArtifact: receiptArtifact.value,
        requestEnvelope: reqEnvelope.text
      })).toBe(true);
      expect(validateRecoveryReplayAckContext(replayAckArtifact.value, {
        reqArtifact: reqArtifact.value,
        receiptArtifact: receiptArtifact.value,
        requestEnvelope: { value: reqEnvelope.value }
      })).toBe(true);
      expect(validateRecoveryReplayAckContext(replayAckArtifact.value, {
        reqArtifact: reqArtifact.value,
        receiptArtifact: receiptArtifact.value,
        requestEnvelope: { raw: reqEnvelope.bytes }
      })).toBe(true);

      // request B must also match the receipt B even when the ACK binds the receipt
      const reqOtherNode = canonicalRecoveryArtifact({ ...reqArtifact.value, node_id: 'other-node' });
      const otherNodeEnvelope = signRecoveryEnvelope({
        artifact: reqOtherNode,
        signingCredentialId: validB.fresh_credential_id,
        secretKey: testSecretKey
      });
      const ackOtherNode = canonicalRecoveryArtifact({
        ...replayAckArtifact.value,
        request_sha256: otherNodeEnvelope.sha256
      });
      expect(() => validateRecoveryReplayAckContext(ackOtherNode.value, {
        reqArtifact: reqOtherNode.value,
        receiptArtifact: receiptArtifact.value,
        requestEnvelope: otherNodeEnvelope
      })).toThrow(/replay request binding field 'node_id' does not match receipt/);

      expect(() => validateRecoveryReplayAckContext(replayAckArtifact.value, {})).toThrow(/reqArtifact is required/);
      expect(() => validateRecoveryReplayAckContext(replayAckArtifact.value, { reqArtifact: reqArtifact.value })).toThrow(/receiptArtifact is required/);
      expect(() => validateRecoveryReplayAckContext(replayAckArtifact.value, {
        reqArtifact: reqArtifact.value,
        receiptArtifact: receiptArtifact.value
      })).toThrow(/requestEnvelope actual signed bytes are required/);
      expect(() => validateRecoveryReplayAckContext(replayAckArtifact.value, {
        reqArtifact: reqArtifact.value,
        receiptArtifact: receiptArtifact.value,
        requestEnvelope: {}
      })).toThrow(/requestEnvelope actual signed bytes are required/);
      expect(() => validateRecoveryReplayAckContext(replayAckArtifact.value, {
        reqArtifact: reqArtifact.value,
        receiptArtifact: receiptArtifact.value,
        requestEnvelope: []
      })).toThrow(/requestEnvelope actual signed bytes are required/);

      // W is the transmitted signed envelope, never the raw request artifact digest
      expect(() => validateRecoveryReplayAckContext({ ...replayAckArtifact.value, request_sha256: reqArtifact.sha256 }, {
        reqArtifact: reqArtifact.value,
        receiptArtifact: receiptArtifact.value,
        requestEnvelope: reqEnvelope
      })).toThrow(/SHA256\(W\) transmitted request envelope/);

      // An envelope carrying a different artifact is rejected
      const otherEnvelope = signRecoveryEnvelope({
        artifact: pairArtifact,
        signingCredentialId: validB.fresh_credential_id,
        secretKey: testSecretKey
      });
      expect(() => validateRecoveryReplayAckContext(replayAckArtifact.value, {
        reqArtifact: reqArtifact.value,
        receiptArtifact: receiptArtifact.value,
        requestEnvelope: otherEnvelope
      })).toThrow(/does not contain the replay request artifact/);

      // ACK nonce must echo the request attempt nonce
      expect(() => validateRecoveryReplayAckContext({ ...replayAckArtifact.value, nonce: '0'.repeat(64) }, {
        reqArtifact: reqArtifact.value,
        receiptArtifact: receiptArtifact.value,
        requestEnvelope: reqEnvelope
      })).toThrow(/does not echo the replay request attempt nonce/);

      // Mixed binding: ACK must match receipt B
      expect(() => validateRecoveryReplayAckContext({ ...replayAckArtifact.value, node_id: 'other' }, {
        reqArtifact: reqArtifact.value,
        receiptArtifact: receiptArtifact.value,
        requestEnvelope: reqEnvelope
      })).toThrow(/replay ACK binding field 'node_id' does not match/);

      expect(() => validateRecoveryReplayAckContext({ ...replayAckArtifact.value, receipt_sha256: '0'.repeat(64) }, {
        reqArtifact: reqArtifact.value,
        receiptArtifact: receiptArtifact.value,
        requestEnvelope: reqEnvelope
      })).toThrow(/replay ACK receipt_sha256 does not match/);
      expect(() => validateRecoveryReplayAckContext({ ...replayAckArtifact.value, cursor_before: 5 }, {
        reqArtifact: reqArtifact.value,
        receiptArtifact: receiptArtifact.value,
        requestEnvelope: reqEnvelope
      })).toThrow(/replay ACK cursor_before does not match/);
      expect(() => validateRecoveryReplayAckContext({ ...replayAckArtifact.value, cursor_after: 50 }, {
        reqArtifact: reqArtifact.value,
        receiptArtifact: receiptArtifact.value,
        requestEnvelope: reqEnvelope
      })).toThrow(/replay ACK cursor_after does not match/);
    });
  });

  describe('unwrapAndValidateOwnerInput and unwrapAndValidateArtifact helpers', () => {
    test('unwrapAndValidateOwnerInput validates all input forms and detects tampering', () => {
      expect(() => unwrapAndValidateOwnerInput(null)).toThrow(/ownerInput is required/);
      expect(() => unwrapAndValidateOwnerInput(12345)).toThrow(/ownerInput is required/);
      expect(() => unwrapAndValidateOwnerInput('bad-json')).toThrow(/ownerInput is not valid JSON/);

      // JSON string, Buffer, and plain object forms
      const ownerJsonStr = JSON.stringify(baseOwnerInput);
      const fromStr = unwrapAndValidateOwnerInput(ownerJsonStr);
      expect(fromStr.sha256).toBe(canonicalOwnerResult.sha256);

      const fromBuf = unwrapAndValidateOwnerInput(Buffer.from(ownerJsonStr, 'utf8'));
      expect(fromBuf.sha256).toBe(canonicalOwnerResult.sha256);

      const fromPlain = unwrapAndValidateOwnerInput(baseOwnerInput);
      expect(fromPlain.sha256).toBe(canonicalOwnerResult.sha256);

      // Tampered wrapper sha256
      expect(() => unwrapAndValidateOwnerInput({ ...canonicalOwnerResult, sha256: '0'.repeat(64) }))
        .toThrow(/Supplied owner input wrapper sha256 does not match/);

      // Tampered wrapper bytes
      expect(() => unwrapAndValidateOwnerInput({ ...canonicalOwnerResult, bytes: Buffer.from('different', 'utf8') }))
        .toThrow(/Supplied owner input wrapper bytes do not match/);

      // RAW wire owner input must be the exact canonical encoding; it is never repaired
      expect(() => unwrapAndValidateOwnerInput(JSON.stringify(baseOwnerInput, null, 2)))
        .toThrow(/raw wire bytes are not exact canonical encoding/);
      expect(() => unwrapAndValidateOwnerInput(`${ownerJsonStr}\n`))
        .toThrow(/raw wire bytes are not exact canonical encoding/);
      expect(() => unwrapAndValidateOwnerInput(Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from(ownerJsonStr, 'utf8')
      ]))).toThrow(/byte-order mark|raw wire bytes/);
      // A wrapper/typed object still canonicalizes (not raw wire)
      expect(unwrapAndValidateOwnerInput(canonicalOwnerResult).sha256).toBe(canonicalOwnerResult.sha256);
    });

    test('unwrapAndValidateArtifact validates all forms and detects tampering', () => {
      expect(() => unwrapAndValidateArtifact(null)).toThrow(/Artifact is required/);
      expect(() => unwrapAndValidateArtifact(12345)).toThrow(/Artifact must be a string, Buffer, or object/);

      // string and Buffer forms
      const fromStr = unwrapAndValidateArtifact(pairArtifact.text);
      expect(fromStr.sha256).toBe(pairArtifact.sha256);
      const fromBuf = unwrapAndValidateArtifact(pairArtifact.bytes);
      expect(fromBuf.sha256).toBe(pairArtifact.sha256);

      // Envelope form
      const env = {
        artifact: pairArtifact.text,
        sha256: pairArtifact.sha256,
        signing_credential_id: validB.fresh_credential_id,
        signature: 's'.repeat(64)
      };
      const fromEnv = unwrapAndValidateArtifact(env, 'bw07-recovery-pair-v1');
      expect(fromEnv.sha256).toBe(pairArtifact.sha256);

      // Envelope with tampered sha256
      expect(() => unwrapAndValidateArtifact({ ...env, sha256: '0'.repeat(64) }))
        .toThrow(/Supplied envelope sha256 does not match artifact bytes/);

      // Wrapper with tampered sha256 and bytes
      expect(() => unwrapAndValidateArtifact({ value: pairArtifact.value, sha256: '0'.repeat(64) }))
        .toThrow(/Supplied artifact wrapper sha256 does not match/);
      expect(() => unwrapAndValidateArtifact({ value: pairArtifact.value, bytes: Buffer.from('different') }))
        .toThrow(/Supplied artifact wrapper bytes do not match/);

      // expectedVersion mismatch
      expect(() => unwrapAndValidateArtifact(pairArtifact.value, 'bw07-recovery-attestation-v1'))
        .toThrow(/Artifact must be bw07-recovery-attestation-v1/);
      expect(() => unwrapAndValidateArtifact(pairArtifact.text, 'bw07-recovery-attestation-v1'))
        .toThrow(/Artifact must be bw07-recovery-attestation-v1/);
    });
  });

});
