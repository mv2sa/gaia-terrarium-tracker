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

  describe('additional context edge checks', () => {
    test('owner input and pair context scope count and B fields', () => {
      // canonicalOwnerInput max scopes exceeded
      const nineScopes = Array.from({ length: 9 }, (_, i) => ({
        ...validScopeQ,
        terrarium_id: `terra-${i}`,
        label: `temp-${i}`,
        config_revision: {
          ...validScopeQ.config_revision,
          id: `cfg-${i}`,
          payload_hex: Buffer.from(`{"channel":${i % 8},"terrarium":"terra-${i}","label":"temp-${i}"}`, 'utf8').toString('hex')
        }
      }));
      expect(() => canonicalOwnerInput({ ...baseOwnerInput, nodes: [{ ...baseOwnerInput.nodes[0], scopes: nineScopes }] }))
        .toThrow(/exceeds maximum of 8 scopes/);

      // canonicalOwnerInput channel not safe integer or out of 0..7
      const ch9Payload = '{"channel":9,"terrarium":"terra","label":"temp"}';
      const invalidChannelScope = {
        ...validScopeQ,
        config_revision: {
          ...validScopeQ.config_revision,
          sha256: sha256(Buffer.from(ch9Payload, 'utf8')),
          payload_hex: Buffer.from(ch9Payload, 'utf8').toString('hex')
        }
      };
      expect(() => canonicalOwnerInput({ ...baseOwnerInput, nodes: [{ ...baseOwnerInput.nodes[0], scopes: [invalidChannelScope] }] }))
        .toThrow(/between 0 and 7/);

      // validateRecoveryPairContext shared fields mismatch
      for (const field of ['recovery_root_id', 'installation_id', 'archive_sha256', 'dla_root_sha256']) {
        const fakeVal = (field === 'recovery_root_id' || field === 'installation_id') ? '99999999-9999-4999-8999-999999999999' : '9'.repeat(64);
        expect(() => validateRecoveryPairContext({ ...pairArtifact.value, [field]: fakeVal }, { ownerInput: canonicalOwnerResult }))
          .toThrow(new RegExp(`pair artifact field '${field}' does not match`));
      }

      // validateRecoveryPairContext scopes count mismatch
      const cfgHumScope = '{"channel":1,"terrarium":"terra","label":"hum"}';
      const validScopeHum = {
        ...validScopeQ,
        label: 'hum',
        config_revision: {
          id: 'cfg-hum-q',
          sha256: sha256(Buffer.from(cfgHumScope, 'utf8')),
          payload_hex: Buffer.from(cfgHumScope, 'utf8').toString('hex')
        }
      };
      const twoScopesPair = {
        ...pairArtifact.value,
        scopes: [validScopeHum, validScopeQ]
      };
      expect(() => validateRecoveryPairContext(twoScopesPair, { ownerInput: canonicalOwnerResult }))
        .toThrow(/pair scopes count does not match/);
    });

    test('attestation and authorization additional edge cases', () => {
      const cfgHum = '{"channel":1,"terrarium":"terra","label":"hum"}';
      const validNewPointerHum = {
        ...validNewPointer,
        label: 'hum',
        generation_id: '88888888-8888-4888-8888-888888888888',
        config_revision: {
          id: 'cfg-hum',
          sha256: sha256(Buffer.from(cfgHum, 'utf8')),
          payload_hex: Buffer.from(cfgHum, 'utf8').toString('hex')
        }
      };

      // attestation active_assignments count mismatch
      const actHum = {
        pointer: { ...validNewPointerHum, producer_id: 'p-hum', generation_id: 'g-hum' },
        counter_at_attestation: 10
      };
      const attWith2Active = {
        ...attestationArtifact.value,
        active_assignments: [actHum, validActiveObservation]
      };
      expect(() => validateRecoveryAttestationContext(attWith2Active, { pairArtifact: pairArtifact.value }))
        .toThrow(/attestation active_assignments count does not match approved pair scopes count/);

      // attestation max_known_fences count mismatch
      const fenceHum = {
        terrarium_id: 'terra',
        label: 'hum',
        max_known_fence: 5
      };
      const attWith2Fences = {
        ...attestationArtifact.value,
        max_known_fences: [fenceHum, validMaxFence]
      };
      expect(() => validateRecoveryAttestationContext(attWith2Fences, { pairArtifact: pairArtifact.value }))
        .toThrow(/attestation max_known_fences count does not match approved pair scopes count/);

      // authorization old_assignments count and pointer mismatches
      expect(() => validateRecoveryAuthorizationContext({
        ...authArtifact.value,
        old_assignments: []
      }, { pairArtifact: pairArtifact.value, attestationArtifact: attestationArtifact.value }))
        .toThrow(/authorization old_assignments count does not match/);

      expect(() => validateRecoveryAuthorizationContext({
        ...authArtifact.value,
        old_assignments: [{ ...validOldPointer, fence: 99 }]
      }, { pairArtifact: pairArtifact.value, attestationArtifact: attestationArtifact.value }))
        .toThrow(/authorization old_assignments does not match/);

      // authorization historical_seals count and seal mismatches
      expect(() => validateRecoveryAuthorizationContext({
        ...authArtifact.value,
        historical_seals: []
      }, { pairArtifact: pairArtifact.value, attestationArtifact: attestationArtifact.value }))
        .toThrow(/authorization historical_seals count does not match/);

      expect(() => validateRecoveryAuthorizationContext({
        ...authArtifact.value,
        historical_seals: [{ ...validHistSeal, final_sequence: 999 }]
      }, { pairArtifact: pairArtifact.value, attestationArtifact: attestationArtifact.value }))
        .toThrow(/authorization historical_seals does not match/);

      // authorization new_assignments count mismatch
      expect(() => validateRecoveryAuthorizationContext({
        ...authArtifact.value,
        new_assignments: [validNewPointer, validNewPointerHum]
      }, { pairArtifact: pairArtifact.value, attestationArtifact: attestationArtifact.value }))
        .toThrow(/authorization new_assignments count does not match/);

      // authorization unapproved new scope
      expect(() => validateRecoveryAuthorizationContext({
        ...authArtifact.value,
        new_assignments: [validNewPointerHum]
      }, { pairArtifact: pairArtifact.value, attestationArtifact: attestationArtifact.value }))
        .toThrow(/is not an approved scope/);

      // authorization rejects an attested EXTRA active scope not in the approved pair (even if copied to old_assignments)
      const cfgHumExtra = '{"channel":1,"terrarium":"terra","label":"hum"}';
      const extraActivePointer = {
        ...validOldPointer,
        label: 'hum',
        producer_id: 'p-hum-extra',
        generation_id: 'g-hum-extra',
        config_revision: {
          ...validOldPointer.config_revision,
          id: 'cfg-hum-extra',
          payload_hex: Buffer.from(cfgHumExtra).toString('hex'),
          sha256: sha256(Buffer.from(cfgHumExtra))
        }
      };
      const attExtraScope = canonicalRecoveryArtifact({
        ...attestationArtifact.value,
        active_assignments: [validActiveObservation, { pointer: extraActivePointer, counter_at_attestation: 0 }],
        max_known_fences: [validMaxFence]
      });
      expect(() => validateRecoveryAuthorizationContext({
        ...authArtifact.value,
        attestation_sha256: attExtraScope.sha256,
        old_assignments: [validOldPointer, extraActivePointer]
      }, { pairArtifact: pairArtifact.value, attestationArtifact: attExtraScope }))
        .toThrow(/authorization attestation contains active assignment scope .* not in approved pair scopes/);

      // authorization missing max_known_fence in attestation
      const attWithoutFence = { ...attestationArtifact.value, max_known_fences: [{ terrarium_id: 'other', label: 'temp', max_known_fence: 1 }] };
      const attWithoutFenceRes = canonicalRecoveryArtifact(attWithoutFence);
      expect(() => validateRecoveryAuthorizationContext({ ...authArtifact.value, attestation_sha256: attWithoutFenceRes.sha256 }, {
        pairArtifact: pairArtifact.value,
        attestationArtifact: attWithoutFenceRes
      })).toThrow(/missing attested max known fence/);

      // authorization fence <= piKnownFence (archived < fence <= piKnown)
      const pairLowArch = canonicalRecoveryArtifact({
        ...pairArtifact.value,
        scopes: [{ ...validScopeQ, max_archived_fence: 5 }]
      });
      const attHighFence = canonicalRecoveryArtifact({
        ...attestationArtifact.value,
        pair_sha256: pairLowArch.sha256,
        max_known_fences: [{ terrarium_id: 'terra', label: 'temp', max_known_fence: 7 }]
      });
      expect(() => validateRecoveryAuthorizationContext({
        ...authArtifact.value,
        pair_sha256: pairLowArch.sha256,
        attestation_sha256: attHighFence.sha256,
        new_assignments: [{ ...validNewPointer, fence: 7 }]
      }, { pairArtifact: pairLowArch, attestationArtifact: attHighFence }))
        .toThrow(/must be strictly greater than Pi-known max fence/);

      // authorization fence <= old active fence
      const oldHigher = { ...validOldPointer, fence: 8 };
      const attOldHigher = canonicalRecoveryArtifact({
        ...attestationArtifact.value,
        pair_sha256: pairLowArch.sha256,
        active_assignments: [{ pointer: oldHigher, counter_at_attestation: 10 }],
        max_known_fences: [{ terrarium_id: 'terra', label: 'temp', max_known_fence: 5 }]
      });
      expect(() => validateRecoveryAuthorizationContext({
        ...authArtifact.value,
        pair_sha256: pairLowArch.sha256,
        attestation_sha256: attOldHigher.sha256,
        old_assignments: [oldHigher],
        new_assignments: [{ ...validNewPointer, fence: 7 }]
      }, { pairArtifact: pairLowArch, attestationArtifact: attOldHigher }))
        .toThrow(/must be strictly greater than old active fence/);

      // authorization duplicate generation_id across new_assignments
      const validOldPointerHum = {
        ...validOldPointer,
        label: 'hum',
        generation_id: 'g-hum-old',
        producer_id: 'p-hum-old',
        config_revision: {
          id: 'cfg-hum-2',
          sha256: sha256(Buffer.from(cfgHum, 'utf8')),
          payload_hex: Buffer.from(cfgHum, 'utf8').toString('hex')
        }
      };
      const pair2Scopes = canonicalRecoveryArtifact({
        ...pairArtifact.value,
        scopes: [
          {
            ...validScopeQ,
            label: 'hum',
            config_revision: {
              id: 'cfg-hum-2',
              sha256: sha256(Buffer.from(cfgHum, 'utf8')),
              payload_hex: Buffer.from(cfgHum, 'utf8').toString('hex')
            }
          },
          validScopeQ
        ]
      });
      const att2Scopes = canonicalRecoveryArtifact({
        ...attestationArtifact.value,
        pair_sha256: pair2Scopes.sha256,
        active_assignments: [
          { pointer: validOldPointerHum, counter_at_attestation: 0 },
          validActiveObservation
        ],
        max_known_fences: [
          { terrarium_id: 'terra', label: 'hum', max_known_fence: 5 },
          validMaxFence
        ]
      });
      const dupUuid = '44444444-4444-4444-8444-444444444444';
      const authDupGen = {
        ...authArtifact.value,
        pair_sha256: pair2Scopes.sha256,
        attestation_sha256: att2Scopes.sha256,
        old_assignments: [
          validOldPointerHum,
          validOldPointer
        ],
        new_assignments: [
          {
            ...validNewPointer,
            label: 'hum',
            producer_id: 'p-hum-new',
            generation_id: dupUuid,
            config_revision: {
              id: 'cfg-hum-2',
              sha256: sha256(Buffer.from(cfgHum, 'utf8')),
              payload_hex: Buffer.from(cfgHum, 'utf8').toString('hex')
            }
          },
          { ...validNewPointer, generation_id: dupUuid }
        ],
        historical_seals: [validHistSeal]
      };
      expect(() => validateRecoveryAuthorizationContext(authDupGen, { pairArtifact: pair2Scopes, attestationArtifact: att2Scopes }))
        .toThrow(/Duplicate generation_id/);

      // receipt new_assignments length mismatch
      const receipt2New = {
        ...receiptArtifact.value,
        new_assignments: [
          {
            ...validNewPointer,
            label: 'hum',
            producer_id: 'p-hum-new',
            generation_id: '77777777-7777-4777-8777-777777777777',
            config_revision: {
              id: 'cfg-hum-2',
              sha256: sha256(Buffer.from(cfgHum, 'utf8')),
              payload_hex: Buffer.from(cfgHum, 'utf8').toString('hex')
            }
          },
          validNewPointer
        ]
      };
      expect(() => validateRecoveryReceiptContext(receipt2New, { pairArtifact: pairArtifact.value, attestationArtifact: attestationArtifact.value, authArtifact: authArtifact.value }))
        .toThrow(/receipt new_assignments length does not match/);

      // authorization new_assignment revisions mismatch with Q
      const diffCfgNewP = { ...validNewPointer, config_revision: { ...validNewPointer.config_revision, id: 'diff-cfg' } };
      expect(() => validateRecoveryAuthorizationContext({ ...authArtifact.value, new_assignments: [diffCfgNewP] }, { pairArtifact: pairArtifact.value, attestationArtifact: attestationArtifact.value }))
        .toThrow(/config_revision does not match approved Q specification/);

      const diffCalNewP = { ...validNewPointer, calibration_revision: { ...validNewPointer.calibration_revision, id: 'diff-cal' } };
      expect(() => validateRecoveryAuthorizationContext({ ...authArtifact.value, new_assignments: [diffCalNewP] }, { pairArtifact: pairArtifact.value, attestationArtifact: attestationArtifact.value }))
        .toThrow(/calibration_revision does not match approved Q specification/);

      // Context functions called without second argument (default options = {})
      expect(() => validateRecoveryPairContext(pairArtifact.value)).toThrow(/ownerInput is required/);
      expect(() => validateRecoveryAttestationContext(attestationArtifact.value)).toThrow(/pairArtifact is required/);
      expect(() => validateRecoveryAuthorizationContext(authArtifact.value)).toThrow(/pairArtifact is required/);
      expect(() => validateRecoveryReceiptContext(receiptArtifact.value)).toThrow(/pairArtifact is required/);

      const ackArtifactForDefault = canonicalRecoveryArtifact({
        contract_version: 'bw07-recovery-activation-ack-v1',
        ...validB,
        state: 'activated',
        nonce: '5'.repeat(64),
        authorization_sha256: authArtifact.sha256,
        receipt_sha256: receiptArtifact.sha256,
        active_map_sha256: switchDigests.active_map.sha256,
        transport_binding_sha256: switchDigests.transport_binding.sha256
      });
      expect(() => validateRecoveryActivationAckContext(ackArtifactForDefault.value)).toThrow(/authArtifact is required/);

      const reqArtifactForDefault = canonicalRecoveryArtifact({
        contract_version: 'bw07-recovery-replay-request-v1',
        ...validB,
        state: 'replay',
        nonce: '6'.repeat(64),
        sent_at_ms: 1700000000500,
        receipt_sha256: receiptArtifact.sha256,
        cursor_before: 0,
        cursor_after: 10,
        batch_hex: '0102'
      });
      expect(() => validateRecoveryReplayRequestContext(reqArtifactForDefault.value)).toThrow(/receiptArtifact is required/);

      const replayAckForDefault = canonicalRecoveryArtifact({
        contract_version: 'bw07-recovery-replay-ack-v1',
        ...validB,
        state: 'accepted',
        nonce: '7'.repeat(64),
        request_sha256: sha256(Buffer.from(reqArtifactForDefault.text, 'utf8')),
        receipt_sha256: receiptArtifact.sha256,
        cursor_before: 0,
        cursor_after: 10,
        batch_id: '88888888-8888-4888-8888-888888888888',
        batch_body_sha256: sha256(Buffer.from('0102', 'hex')),
        ack_body_hex: '040506'
      });
      expect(() => validateRecoveryReplayAckContext(replayAckForDefault.value)).toThrow(/reqArtifact is required/);

      // validateRecoveryAuthorizationContext with nowMs: null
      expect(validateRecoveryAuthorizationContext(authArtifact.value, {
        pairArtifact: pairArtifact.value,
        attestationArtifact: attestationArtifact.value,
        nowMs: null
      })).toBe(true);
    });

    test('prerequisite chain binds attestation and authorization internally', () => {
      // Authorization must reject an attestation that does not itself bind the pair
      const attWrongPairSha = canonicalRecoveryArtifact({
        ...attestationArtifact.value,
        pair_sha256: '0'.repeat(64)
      });
      expect(() => validateRecoveryAuthorizationContext({
        ...authArtifact.value,
        attestation_sha256: attWrongPairSha.sha256
      }, { pairArtifact: pairArtifact.value, attestationArtifact: attWrongPairSha }))
        .toThrow(/authorization attestation pair_sha256 does not match pair digest/);

      const attWrongBinding = canonicalRecoveryArtifact({
        ...attestationArtifact.value,
        node_id: 'other-node'
      });
      expect(() => validateRecoveryAuthorizationContext({
        ...authArtifact.value,
        attestation_sha256: attWrongBinding.sha256
      }, { pairArtifact: pairArtifact.value, attestationArtifact: attWrongBinding }))
        .toThrow(/authorization attestation binding field 'node_id' does not match pair/);

      const attWrongChallenge = canonicalRecoveryArtifact({
        ...attestationArtifact.value,
        challenge_nonce: '0'.repeat(64)
      });
      expect(() => validateRecoveryAuthorizationContext({
        ...authArtifact.value,
        attestation_sha256: attWrongChallenge.sha256
      }, { pairArtifact: pairArtifact.value, attestationArtifact: attWrongChallenge }))
        .toThrow(/authorization attestation challenge_nonce does not match pair nonce/);

      // Receipt must reject a valid-looking authorization that does not bind the pair/attestation
      const badAuthPairSha = canonicalRecoveryArtifact({
        ...authArtifact.value,
        pair_sha256: '0'.repeat(64)
      });
      expect(() => validateRecoveryReceiptContext({
        ...receiptArtifact.value,
        authorization_sha256: badAuthPairSha.sha256
      }, {
        pairArtifact: pairArtifact.value,
        attestationArtifact: attestationArtifact.value,
        authArtifact: badAuthPairSha
      })).toThrow(/receipt authorization pair_sha256 does not match pair digest/);

      const badAuthAttRef = canonicalRecoveryArtifact({
        ...authArtifact.value,
        attestation_sha256: '0'.repeat(64)
      });
      expect(() => validateRecoveryReceiptContext({
        ...receiptArtifact.value,
        authorization_sha256: badAuthAttRef.sha256
      }, {
        pairArtifact: pairArtifact.value,
        attestationArtifact: attestationArtifact.value,
        authArtifact: badAuthAttRef
      })).toThrow(/receipt authorization attestation_sha256 does not match attestation digest/);

      // Receipt must run the full authorization semantics: approved revisions and strictly higher fences.
      const authBadRevision = canonicalRecoveryArtifact({
        ...authArtifact.value,
        new_assignments: [{ ...validNewPointer, config_revision: { ...validNewPointer.config_revision, id: 'diff-cfg' } }]
      });
      expect(() => validateRecoveryReceiptContext({
        ...receiptArtifact.value,
        authorization_sha256: authBadRevision.sha256,
        new_assignments: [{ ...validNewPointer, config_revision: { ...validNewPointer.config_revision, id: 'diff-cfg' } }]
      }, {
        pairArtifact: pairArtifact.value,
        attestationArtifact: attestationArtifact.value,
        authArtifact: authBadRevision
      })).toThrow(/config_revision does not match approved Q specification/);

      const authLowFence = canonicalRecoveryArtifact({
        ...authArtifact.value,
        new_assignments: [{ ...validNewPointer, fence: 7 }]
      });
      expect(() => validateRecoveryReceiptContext({
        ...receiptArtifact.value,
        authorization_sha256: authLowFence.sha256,
        new_assignments: [{ ...validNewPointer, fence: 7 }]
      }, {
        pairArtifact: pairArtifact.value,
        attestationArtifact: attestationArtifact.value,
        authArtifact: authLowFence
      })).toThrow(/must be strictly greater than archived max fence/);

      const badAuthBinding = canonicalRecoveryArtifact({
        ...authArtifact.value,
        node_id: 'other-node'
      });
      expect(() => validateRecoveryReceiptContext({
        ...receiptArtifact.value,
        authorization_sha256: badAuthBinding.sha256
      }, {
        pairArtifact: pairArtifact.value,
        attestationArtifact: attestationArtifact.value,
        authArtifact: badAuthBinding
      })).toThrow(/receipt authorization binding field 'node_id' does not match pair/);

      const badAuthExpiry = canonicalRecoveryArtifact({
        ...authArtifact.value,
        expires_at_ms: pairArtifact.value.expires_at_ms + 1
      });
      expect(() => validateRecoveryReceiptContext({
        ...receiptArtifact.value,
        authorization_sha256: badAuthExpiry.sha256
      }, {
        pairArtifact: pairArtifact.value,
        attestationArtifact: attestationArtifact.value,
        authArtifact: badAuthExpiry
      })).toThrow(/receipt authorization expires_at_ms must inherit exact pair deadline/);

      // Receipt must reject an attestation that does not bind the pair even when hashes agree
      const attWrongPairSha2 = canonicalRecoveryArtifact({
        ...attestationArtifact.value,
        pair_sha256: '0'.repeat(64)
      });
      expect(() => validateRecoveryReceiptContext({
        ...receiptArtifact.value,
        attestation_sha256: attWrongPairSha2.sha256
      }, {
        pairArtifact: pairArtifact.value,
        attestationArtifact: attWrongPairSha2,
        authArtifact: authArtifact.value
      })).toThrow(/receipt attestation pair_sha256 does not match pair digest/);

      // Every B field mutation of an internally consistent authorization rejects
      const bAlternates = {
        recovery_id: 'd'.repeat(32),
        recovery_root_id: '99999999-9999-4999-8999-999999999999',
        installation_id: '99999999-9999-4999-8999-999999999998',
        archive_sha256: '9'.repeat(64),
        dla_root_sha256: '9'.repeat(64),
        owner_input_sha256: '9'.repeat(64),
        endpoint: 'https://other.invalid',
        node_id: 'other-node',
        fresh_credential_id: 'cred-other',
        operation_id: '99999999-9999-4999-8999-999999999999'
      };
      for (const key of Object.keys(bAlternates)) {
        const mutatedAuth = canonicalRecoveryArtifact({ ...authArtifact.value, [key]: bAlternates[key] });
        expect(() => validateRecoveryAuthorizationContext(mutatedAuth.value, {
          pairArtifact: pairArtifact.value,
          attestationArtifact: attestationArtifact.value
        })).toThrow(new RegExp(`binding field '${key}' does not match pair`));
      }
    });
  });
});
