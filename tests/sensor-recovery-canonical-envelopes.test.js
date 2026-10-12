'use strict';

const crypto = require('crypto');
const {
  canonicalRecoveryArtifact,
  parseRecoveryArtifact,
  recoverySwitchDigests,
  signRecoveryEnvelope,
  parseRecoveryEnvelope,
  verifyRecoveryEnvelope,
  bindRecoveryReplayHeaders,
  verifyRecoveryReplayHeaders,
  verifyRecoveryReplayResponse,
  validateReplayWireBindings,
  constantTimeEqual,
  PAIR_DEADLINE_MS,
  REPLAY_REQUEST_ENVELOPE_MAX_BYTES,
  sha256
} = require('../lib/sensor-recovery-canonical');

const {
  expectedHmacSignature,
  createCanonicalTestVectors
} = require('./helpers/sensor-recovery-canonical-fixture');

describe('sensor-recovery-canonical envelopes, switch digests, and replay bindings', () => {
  const {
    testSecretKey,
    validScopeQ,
    validNewPointer,
    validTailSeal,
    validB
  } = createCanonicalTestVectors();

  const pairArtifact = canonicalRecoveryArtifact({
    contract_version: 'bw07-recovery-pair-v1',
    ...validB,
    state: 'prepared',
    nonce: 'c'.repeat(64),
    issued_at_ms: 1000000,
    expires_at_ms: 1000000 + PAIR_DEADLINE_MS,
    scopes: [validScopeQ]
  });

  test('Buffer envelopes reject outer whitespace and duplicate keys', () => {
    const signed = signRecoveryEnvelope({ artifact: pairArtifact, signingCredentialId: validB.fresh_credential_id, secretKey: testSecretKey });
    const verifyOptions = { pinnedB: validB, secretKey: testSecretKey };
    expect(verifyRecoveryEnvelope(signed.bytes, verifyOptions).artifact.sha256).toBe(pairArtifact.sha256);
    const noncanonical = [
      JSON.stringify(signed.value, null, 2),
      signed.text.slice(0, -1) + ',"sha256":' + JSON.stringify(signed.value.sha256) + '}'
    ];
    for (const text of noncanonical) {
      expect(() => verifyRecoveryEnvelope(Buffer.from(text), verifyOptions)).toThrow(/not canonical compact JSON/);
    }
  });

  describe('recoverySwitchDigests normative helper', () => {
    test('computes active_map, transport_binding, and switch_record without LF', () => {
      const digests = recoverySwitchDigests({
        B: validB,
        node_id: 'node-a',
        assignments: [validNewPointer],
        pair_sha256: 'c'.repeat(64),
        authorization_sha256: 'e'.repeat(64),
        old_seals: [validTailSeal],
        new_assignments: [validNewPointer],
        local_sample_high_water: 48652
      });

      expect(digests.active_map.value.contract_version).toBe('bw07-recovery-active-map-v1');
      expect(digests.active_map.bytes[digests.active_map.bytes.length - 1]).not.toBe(10); // NO LF
      expect(digests.active_map.sha256).toMatch(/^[0-9a-f]{64}$/);

      expect(digests.transport_binding.value.contract_version).toBe('bw07-recovery-active-trust-v1');
      expect(digests.transport_binding.bytes[digests.transport_binding.bytes.length - 1]).not.toBe(10); // NO LF
      expect(digests.transport_binding.sha256).toMatch(/^[0-9a-f]{64}$/);

      expect(digests.switch_record.value.contract_version).toBe('bw07-recovery-switch-record-v1');
      expect(digests.switch_record.bytes[digests.switch_record.bytes.length - 1]).not.toBe(10); // NO LF
      expect(digests.switch_record.sha256).toMatch(/^[0-9a-f]{64}$/);
    });

    test('enforces node_id matching B.node_id and assignments matching new_assignments', () => {
      // Mismatched node_id vs B.node_id
      expect(() => recoverySwitchDigests({
        B: validB,
        node_id: 'other-node',
        assignments: [validNewPointer],
        pair_sha256: 'c'.repeat(64),
        authorization_sha256: 'e'.repeat(64),
        old_seals: [validTailSeal],
        new_assignments: [validNewPointer],
        local_sample_high_water: 48652
      })).toThrow(/node_id must match B\.node_id/);

      // Mismatched assignments vs new_assignments
      const differentPointer = {
        ...validNewPointer,
        generation_id: '55555555-5555-4555-8555-555555555555'
      };
      expect(() => recoverySwitchDigests({
        B: validB,
        node_id: 'node-a',
        assignments: [validNewPointer],
        pair_sha256: 'c'.repeat(64),
        authorization_sha256: 'e'.repeat(64),
        old_seals: [validTailSeal],
        new_assignments: [differentPointer],
        local_sample_high_water: 48652
      })).toThrow(/assignments and new_assignments must match in switch digests/);
    });
  });

  describe('signRecoveryEnvelope and parseRecoveryEnvelope', () => {
    test('signs envelope with exact 4 keys, verified against expectedHmacSignature', () => {
      const envelope = signRecoveryEnvelope({
        artifact: pairArtifact,
        signingCredentialId: 'credential-new-a',
        secretKey: testSecretKey
      });

      expect(Object.keys(envelope.value)).toEqual(['artifact', 'sha256', 'signing_credential_id', 'signature']);
      expect(envelope.bytes[envelope.bytes.length - 1]).not.toBe(10); // NO LF on envelope
      expect(envelope.value.sha256).toBe(pairArtifact.sha256);
      expect(envelope.value.signing_credential_id).toBe('credential-new-a');

      // Verify HMAC against independent reference computation
      const expectedSig = expectedHmacSignature(
        testSecretKey,
        'bw07-recovery-pair-v1',
        validB.operation_id,
        'credential-new-a',
        pairArtifact.sha256
      );
      expect(envelope.value.signature).toBe(expectedSig);

      // parseRecoveryEnvelope accepts raw text and Buffer
      const parsedFromBuf = parseRecoveryEnvelope(envelope.bytes);
      expect(parsedFromBuf.envelope.signature).toBe(expectedSig);
      expect(parsedFromBuf.artifact.value.contract_version).toBe('bw07-recovery-pair-v1');

      const parsedFromStr = parseRecoveryEnvelope(envelope.text);
      expect(parsedFromStr.envelope.signature).toBe(expectedSig);

      const parsedFromObj = parseRecoveryEnvelope(envelope.value);
      expect(parsedFromObj.envelope.signature).toBe(expectedSig);
    });

    test('always canonicalizes actual bytes on signing rather than trusting caller wrapper', () => {
      const tamperedWrapper = {
        value: pairArtifact.value,
        text: 'tampered text that caller passed',
        sha256: '0'.repeat(64)
      };

      const signed = signRecoveryEnvelope({
        artifact: tamperedWrapper,
        signingCredentialId: 'credential-new-a',
        secretKey: testSecretKey
      });

      // Verification succeeds because signRecoveryEnvelope freshly canonicalized actual payload bytes
      expect(signed.value.sha256).toBe(pairArtifact.sha256);
      expect(signed.value.artifact).toBe(pairArtifact.text);
    });

    test('signing rejects invalid secretKey, mismatched credential, or invalid artifact', () => {
      expect(() => signRecoveryEnvelope({
        artifact: pairArtifact,
        signingCredentialId: 'credential-new-a',
        secretKey: Buffer.alloc(16) // not 32 bytes
      })).toThrow(/secretKey must be a 32-byte Buffer/);

      expect(() => signRecoveryEnvelope({
        artifact: pairArtifact,
        signingCredentialId: 'credential-new-a',
        secretKey: 'not-a-buffer'
      })).toThrow(/secretKey must be a 32-byte Buffer/);

      expect(() => signRecoveryEnvelope({
        artifact: pairArtifact,
        signingCredentialId: 'credential-mismatched',
        secretKey: testSecretKey
      })).toThrow(/signingCredentialId must match artifact fresh_credential_id/);

      expect(() => signRecoveryEnvelope({
        artifact: 12345,
        signingCredentialId: 'credential-new-a',
        secretKey: testSecretKey
      })).toThrow(/artifact must be a canonical recovery artifact string or object/);
    });

    test('parseRecoveryEnvelope rejects malformed, invalid, or BOM envelopes', () => {
      expect(() => parseRecoveryEnvelope(null)).toThrow(/Envelope input is required/);
      expect(() => parseRecoveryEnvelope(undefined)).toThrow(/Envelope input is required/);
      expect(() => parseRecoveryEnvelope(12345)).toThrow(/Envelope input must be a string, Buffer, or object/);
      expect(() => parseRecoveryEnvelope('{ bad-json')).toThrow(/Envelope is not valid JSON/);

      // maxBytes validation
      const envelope = signRecoveryEnvelope({
        artifact: pairArtifact,
        signingCredentialId: 'credential-new-a',
        secretKey: testSecretKey
      });
      expect(() => parseRecoveryEnvelope(envelope.bytes, { maxBytes: 50 })).toThrow(/Envelope exceeds maximum/);
      expect(() => parseRecoveryEnvelope(envelope.bytes, { maxBytes: -1 })).toThrow(/maxBytes must be a positive safe integer/);
      expect(() => parseRecoveryEnvelope(envelope.bytes, { maxBytes: Infinity })).toThrow(/maxBytes must be a positive safe integer/);

      // BOM in envelope
      const bomBuffer = Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), envelope.bytes]);
      expect(() => parseRecoveryEnvelope(bomBuffer)).toThrow(/forbidden byte-order mark/);
      expect(() => parseRecoveryEnvelope(`\uFEFF${envelope.text}`)).toThrow(/forbidden byte-order mark/);

      // Non-string artifact field
      expect(() => parseRecoveryEnvelope({ ...envelope.value, artifact: 12345 }))
        .toThrow(/artifact must be a string/);

      // Non-canonical envelope JSON spacing
      expect(() => parseRecoveryEnvelope(`${JSON.stringify(envelope.value, null, 2)}`))
        .toThrow(/Envelope is not canonical compact JSON/);

      // Envelope sha mismatch
      const shaMismatched = { ...envelope.value, sha256: '0'.repeat(64) };
      expect(() => parseRecoveryEnvelope(shaMismatched)).toThrow(/Envelope sha256 does not match artifact bytes/);

      // Envelope signer mismatch
      const signerMismatched = {
        ...envelope.value,
        signing_credential_id: 'credential-other',
        sha256: envelope.value.sha256
      };
      expect(() => parseRecoveryEnvelope(signerMismatched)).toThrow(/signing_credential_id does not match payload/);
    });
  });

  describe('verifyRecoveryEnvelope Probe 1: mandatory secretKey and pinnedB', () => {
    const envelope = signRecoveryEnvelope({
      artifact: pairArtifact,
      signingCredentialId: 'credential-new-a',
      secretKey: testSecretKey
    });

    test('Probe 1 regression: rejects missing secretKey or missing pinnedB', () => {
      // Rejects missing secretKey
      expect(() => verifyRecoveryEnvelope(envelope.bytes, { pinnedB: validB }))
        .toThrow(/secretKey must be a 32-byte Buffer/);

      // Rejects invalid secretKey
      expect(() => verifyRecoveryEnvelope(envelope.bytes, { pinnedB: validB, secretKey: Buffer.alloc(16) }))
        .toThrow(/secretKey must be a 32-byte Buffer/);

      // Rejects missing pinnedB
      expect(() => verifyRecoveryEnvelope(envelope.bytes, { secretKey: testSecretKey }))
        .toThrow(/pinnedB is required/);

      expect(() => verifyRecoveryEnvelope(envelope.bytes, { secretKey: testSecretKey, pinnedB: null }))
        .toThrow(/pinnedB is required/);

      expect(() => verifyRecoveryEnvelope(envelope.bytes, { secretKey: testSecretKey, pinnedB: 'not-object' }))
        .toThrow(/pinnedB is required/);
    });

    test('Probe 1 regression: rejects all-zero fake signature with key and pins', () => {
      const fakeEnvelope = {
        ...envelope.value,
        signature: '0'.repeat(64) // all-zero fake signature
      };

      expect(() => verifyRecoveryEnvelope(fakeEnvelope, {
        pinnedB: validB,
        secretKey: testSecretKey
      })).toThrow(/Invalid envelope signature/);
    });

    test('rejects tampered payload content or pinned B divergence', () => {
      // Tampered artifact text
      const tamperedText = envelope.value.artifact.replace('prepared', 'tampered');
      const tamperedEnvelope = { ...envelope.value, artifact: tamperedText };
      expect(() => verifyRecoveryEnvelope(tamperedEnvelope, { pinnedB: validB, secretKey: testSecretKey }))
        .toThrow(/Envelope sha256 does not match artifact bytes/);

      // Pinned B field divergence
      const divergentB = { ...validB, node_id: 'node-b' };
      expect(() => verifyRecoveryEnvelope(envelope.bytes, { pinnedB: divergentB, secretKey: testSecretKey }))
        .toThrow(/Artifact field node_id does not match pinned binding/);
    });

    test('verifies valid envelope successfully with exact pins and key', () => {
      const verified = verifyRecoveryEnvelope(envelope.bytes, {
        pinnedB: validB,
        secretKey: testSecretKey
      });
      expect(verified.artifact.value.contract_version).toBe('bw07-recovery-pair-v1');
      expect(verified.envelope.signature).toBe(envelope.value.signature);
    });
  });

  describe('Probe 4 regression: 600,000-byte decoded replay batch fits under 2MiB+16KiB envelope quota', () => {
    test('near-limit 600,000-byte valid batch passes serialization, parsing, signing, and verification', () => {
      // 600,000 bytes decoded is <= 1 MiB (REPLAY_BATCH_MAX_BYTES).
      // Encoded to hex, batch_hex is 1,200,000 characters, so total payload is ~1.2 MiB.
      // This exceeds 1 MiB (control artifact limit) but fits within 2 MiB + 16 KiB (REPLAY_REQUEST_ENVELOPE_MAX_BYTES).
      const batchBytes = Buffer.alloc(600000, 0x42);
      const batchHex = batchBytes.toString('hex');

      const replayReq = {
        contract_version: 'bw07-recovery-replay-request-v1',
        ...validB,
        state: 'replay',
        nonce: '4'.repeat(64),
        sent_at_ms: 1000200,
        receipt_sha256: 'f'.repeat(64),
        cursor_before: 0,
        cursor_after: 256,
        batch_hex: batchHex
      };

      // 1. Serialization passes
      const canonicalReq = canonicalRecoveryArtifact(replayReq);
      expect(canonicalReq.bytes.length).toBeGreaterThan(1048576); // > 1 MiB
      expect(canonicalReq.bytes.length).toBeLessThanOrEqual(REPLAY_REQUEST_ENVELOPE_MAX_BYTES);

      // 2. Parsing passes
      const parsedReq = parseRecoveryArtifact(canonicalReq.bytes);
      expect(parsedReq.value.contract_version).toBe('bw07-recovery-replay-request-v1');
      expect(parsedReq.value.cursor_after).toBe(256);

      // 3. Signing passes
      const envelope = signRecoveryEnvelope({
        artifact: canonicalReq,
        signingCredentialId: 'credential-new-a',
        secretKey: testSecretKey
      });
      expect(envelope.bytes.length).toBeLessThanOrEqual(REPLAY_REQUEST_ENVELOPE_MAX_BYTES);

      // 4. Verification passes
      const verified = verifyRecoveryEnvelope(envelope.bytes, {
        pinnedB: validB,
        secretKey: testSecretKey
      });
      expect(verified.artifact.value.contract_version).toBe('bw07-recovery-replay-request-v1');
      expect(Buffer.from(verified.artifact.value.batch_hex, 'hex').equals(batchBytes)).toBe(true);
    });
  });

  describe('replay headers and response verification', () => {
    const batchBytes = Buffer.from('v1-batch-test', 'utf8');
    const v1AckBytes = Buffer.from('v1-ack-test', 'utf8');
    const reqArtifact = canonicalRecoveryArtifact({
      contract_version: 'bw07-recovery-replay-request-v1',
      ...validB,
      state: 'replay',
      nonce: '4'.repeat(64),
      sent_at_ms: 1000000000,
      receipt_sha256: 'f'.repeat(64),
      cursor_before: 0,
      cursor_after: 256,
      batch_hex: batchBytes.toString('hex')
    });

    const requestEnvelope = signRecoveryEnvelope({
      artifact: reqArtifact,
      signingCredentialId: 'credential-new-a',
      secretKey: testSecretKey
    });

    const ackArtifact = canonicalRecoveryArtifact({
      contract_version: 'bw07-recovery-replay-ack-v1',
      ...validB,
      state: 'accepted',
      nonce: '5'.repeat(64),
      request_sha256: requestEnvelope.sha256,
      receipt_sha256: 'f'.repeat(64),
      cursor_before: 0,
      cursor_after: 256,
      batch_id: 'b-1',
      batch_body_sha256: sha256(batchBytes),
      ack_body_hex: v1AckBytes.toString('hex')
    });

    const responseEnvelope = signRecoveryEnvelope({
      artifact: ackArtifact,
      signingCredentialId: 'credential-new-a',
      secretKey: testSecretKey
    });

    test('bindRecoveryReplayHeaders and verifyRecoveryReplayHeaders strict canonical formats', () => {
      const headers = bindRecoveryReplayHeaders({
        requestEnvelope,
        sentAtMs: 1000000000,
        nonce: '4'.repeat(64)
      });

      expect(headers['x-tt-body-sha256']).toBe(sha256(requestEnvelope.bytes));
      expect(headers['x-tt-nonce']).toBe('4'.repeat(64));
      expect(headers['x-tt-timestamp']).toBe('1000000');

      // SHA is derived from actual transmitted bytes; a wrapper-only claim is never trusted
      expect(() => bindRecoveryReplayHeaders({
        requestEnvelope: { sha256: '0'.repeat(64) },
        sentAtMs: 1000000000,
        nonce: '4'.repeat(64)
      })).toThrow(/actual bytes are required/);
      expect(() => bindRecoveryReplayHeaders({
        requestEnvelope: { bytes: requestEnvelope.bytes, sha256: '0'.repeat(64) },
        sentAtMs: 1000000000,
        nonce: '4'.repeat(64)
      })).toThrow(/does not match actual transmitted envelope bytes/);

      // Binder accepts actual raw bytes directly and via explicit requestEnvelopeBytes
      const fromBuffer = bindRecoveryReplayHeaders({
        requestEnvelope: requestEnvelope.bytes,
        sentAtMs: 1000000000,
        nonce: '4'.repeat(64)
      });
      expect(fromBuffer['x-tt-body-sha256']).toBe(sha256(requestEnvelope.bytes));
      const fromText = bindRecoveryReplayHeaders({
        requestEnvelope: requestEnvelope.text,
        sentAtMs: 1000000000,
        nonce: '4'.repeat(64)
      });
      expect(fromText['x-tt-body-sha256']).toBe(sha256(requestEnvelope.bytes));
      const fromExplicit = bindRecoveryReplayHeaders({
        requestEnvelopeBytes: requestEnvelope.bytes,
        sentAtMs: 1000000000,
        nonce: '4'.repeat(64)
      });
      expect(fromExplicit['x-tt-body-sha256']).toBe(sha256(requestEnvelope.bytes));
      const fromRaw = bindRecoveryReplayHeaders({
        requestEnvelope: { raw: requestEnvelope.bytes },
        sentAtMs: 1000000000,
        nonce: '4'.repeat(64)
      });
      expect(fromRaw['x-tt-body-sha256']).toBe(sha256(requestEnvelope.bytes));

      // Valid verification with exact timestamp
      expect(verifyRecoveryReplayHeaders({
        headers,
        requestBytes: requestEnvelope.bytes,
        expectedNonce: '4'.repeat(64),
        expectedTimestampSeconds: 1000000,
        nowSeconds: 1000010,
        windowSeconds: 30
      })).toBe(true);

      // Strict canonical forms: non-canonical body sha (e.g. uppercase) rejected without toLowerCase
      expect(() => verifyRecoveryReplayHeaders({
        headers: { ...headers, 'x-tt-body-sha256': requestEnvelope.sha256.toUpperCase() },
        requestBytes: requestEnvelope.bytes,
        expectedNonce: '4'.repeat(64)
      })).toThrow(/Header x-tt-body-sha256 must be a 64-character lowercase hex digest/);

      // Strict canonical forms: non-canonical nonce (uppercase) rejected
      expect(() => verifyRecoveryReplayHeaders({
        headers: { ...headers, 'x-tt-nonce': 'a'.repeat(64).toUpperCase() },
        requestBytes: requestEnvelope.bytes,
        expectedNonce: 'a'.repeat(64),
        nowSeconds: 1000000,
        expectedTimestampSeconds: 1000000
      })).toThrow(/Header x-tt-nonce must be a 64-character lowercase hex nonce/);

      // Strict canonical forms: timestamp with scientific notation or leading zero rejected
      expect(() => verifyRecoveryReplayHeaders({
        headers: { ...headers, 'x-tt-timestamp': '1e6' },
        requestBytes: requestEnvelope.bytes,
        expectedNonce: '4'.repeat(64)
      })).toThrow(/Header x-tt-timestamp is invalid/);

      expect(() => verifyRecoveryReplayHeaders({
        headers: { ...headers, 'x-tt-timestamp': '01000000' },
        requestBytes: requestEnvelope.bytes,
        expectedNonce: '4'.repeat(64)
      })).toThrow(/Header x-tt-timestamp is invalid/);

      // Timestamp mismatch with artifact
      expect(() => verifyRecoveryReplayHeaders({
        headers,
        requestBytes: requestEnvelope.bytes,
        expectedNonce: '4'.repeat(64),
        expectedTimestampSeconds: 9999999,
        nowSeconds: 1000000
      })).toThrow(/Header x-tt-timestamp does not match artifact sent_at_ms timestamp/);

      // Artifact timestamp correlation is mandatory (no successful skip)
      expect(() => verifyRecoveryReplayHeaders({
        headers,
        requestBytes: requestEnvelope.bytes,
        expectedNonce: '4'.repeat(64),
        nowSeconds: 1000000
      })).toThrow(/artifact correlation is required/);

      // Outside freshness window
      expect(() => verifyRecoveryReplayHeaders({
        headers,
        requestBytes: requestEnvelope.bytes,
        expectedNonce: '4'.repeat(64),
        nowSeconds: 1000100,
        windowSeconds: 30
      })).toThrow(/outside the ±30s freshness window/);

      // Non-finite, negative, or out-of-range clock/window never succeed
      expect(() => verifyRecoveryReplayHeaders({
        headers,
        requestBytes: requestEnvelope.bytes,
        expectedNonce: '4'.repeat(64),
        expectedTimestampSeconds: 1000000,
        nowSeconds: Number.NaN
      })).toThrow(/nowSeconds must be a safe integer/);
      expect(() => verifyRecoveryReplayHeaders({
        headers,
        requestBytes: requestEnvelope.bytes,
        expectedNonce: '4'.repeat(64),
        expectedTimestampSeconds: 1000000,
        nowSeconds: Number.POSITIVE_INFINITY
      })).toThrow(/nowSeconds must be a safe integer/);
      expect(() => verifyRecoveryReplayHeaders({
        headers,
        requestBytes: requestEnvelope.bytes,
        expectedNonce: '4'.repeat(64),
        expectedTimestampSeconds: 1000000,
        nowSeconds: -1
      })).toThrow(/nowSeconds must be a safe integer/);
      expect(() => verifyRecoveryReplayHeaders({
        headers,
        requestBytes: requestEnvelope.bytes,
        expectedNonce: '4'.repeat(64),
        expectedTimestampSeconds: 1000000,
        nowSeconds: 1000000,
        windowSeconds: 31
      })).toThrow(/windowSeconds must be an integer between 0 and 30/);
      expect(() => verifyRecoveryReplayHeaders({
        headers,
        requestBytes: requestEnvelope.bytes,
        expectedNonce: '4'.repeat(64),
        expectedTimestampSeconds: 1000000,
        nowSeconds: 1000000,
        windowSeconds: -1
      })).toThrow(/windowSeconds must be an integer between 0 and 30/);

      // Missing headers
      expect(() => verifyRecoveryReplayHeaders({ headers: {}, requestBytes: requestEnvelope.bytes }))
        .toThrow(/Missing required recovery replay headers/);
    });

    test('verifyRecoveryReplayResponse checks W, V, A, Z domains and pending context', () => {
      const pending = {
        receipt_sha256: 'f'.repeat(64),
        nonce: '5'.repeat(64),
        batch_id: 'b-1',
        cursor_before: 0,
        cursor_after: 256
      };

      const verified = verifyRecoveryReplayResponse({
        responseBytes: responseEnvelope.bytes,
        expectedRequestSha256: requestEnvelope.sha256,
        expectedBatchBodySha256: sha256(batchBytes),
        expectedV1AckBodyBytes: v1AckBytes,
        secretKey: testSecretKey,
        pinnedB: validB,
        expectedPending: pending
      });

      expect(verified.ackBytes.equals(v1AckBytes)).toBe(true);
      expect(verified.ackSha256).toBe(sha256(v1AckBytes));

      // expectedPending is mandatory and must be complete
      expect(() => verifyRecoveryReplayResponse({
        responseBytes: responseEnvelope.bytes,
        expectedRequestSha256: requestEnvelope.sha256,
        expectedBatchBodySha256: sha256(batchBytes),
        secretKey: testSecretKey,
        pinnedB: validB
      })).toThrow(/expectedPending context is required/);
      expect(() => verifyRecoveryReplayResponse({
        responseBytes: responseEnvelope.bytes,
        expectedRequestSha256: requestEnvelope.sha256,
        expectedBatchBodySha256: sha256(batchBytes),
        secretKey: testSecretKey,
        pinnedB: validB,
        expectedPending: { ...pending, nonce: undefined }
      })).toThrow(/expectedPending\.nonce is required/);
      expect(() => verifyRecoveryReplayResponse({
        responseBytes: responseEnvelope.bytes,
        expectedRequestSha256: requestEnvelope.sha256,
        expectedBatchBodySha256: sha256(batchBytes),
        secretKey: testSecretKey,
        pinnedB: validB,
        expectedPending: { ...pending, cursor_before: undefined }
      })).toThrow(/expectedPending\.cursor_before is required/);

      // Typed counters on the extraction path reject non-safe integers (never permission)
      expect(() => verifyRecoveryReplayResponse({
        responseBytes: responseEnvelope.bytes,
        expectedRequestSha256: requestEnvelope.sha256,
        expectedBatchBodySha256: sha256(batchBytes),
        secretKey: testSecretKey,
        pinnedB: validB,
        expectedPending: { ...pending, cursor_after: Number.NaN }
      })).toThrow(/expectedPending\.cursor_after/);

      // Mismatched expectedPending receipt_sha256
      expect(() => verifyRecoveryReplayResponse({
        responseBytes: responseEnvelope.bytes,
        expectedRequestSha256: requestEnvelope.sha256,
        expectedBatchBodySha256: sha256(batchBytes),
        secretKey: testSecretKey,
        pinnedB: validB,
        expectedPending: { ...pending, receipt_sha256: '0'.repeat(64) }
      })).toThrow(/Response receipt_sha256 does not match expected pending receipt/);

      // Mismatched expectedPending batch_id
      expect(() => verifyRecoveryReplayResponse({
        responseBytes: responseEnvelope.bytes,
        expectedRequestSha256: requestEnvelope.sha256,
        expectedBatchBodySha256: sha256(batchBytes),
        secretKey: testSecretKey,
        pinnedB: validB,
        expectedPending: { ...pending, batch_id: 'b-different' }
      })).toThrow(/Response batch_id does not match expected pending batch/);

      // Mismatched expectedPending cursor endpoints
      expect(() => verifyRecoveryReplayResponse({
        responseBytes: responseEnvelope.bytes,
        expectedRequestSha256: requestEnvelope.sha256,
        expectedBatchBodySha256: sha256(batchBytes),
        secretKey: testSecretKey,
        pinnedB: validB,
        expectedPending: { ...pending, cursor_before: 10 }
      })).toThrow(/Response cursor does not match expected pending cursor endpoints/);

      expect(() => verifyRecoveryReplayResponse({
        responseBytes: responseEnvelope.bytes,
        expectedRequestSha256: requestEnvelope.sha256,
        expectedBatchBodySha256: sha256(batchBytes),
        secretKey: testSecretKey,
        pinnedB: validB,
        expectedPending: { ...pending, cursor_after: 999 }
      })).toThrow(/Response cursor does not match expected pending cursor endpoints/);

      // Mismatched expectedPending nonce
      expect(() => verifyRecoveryReplayResponse({
        responseBytes: responseEnvelope.bytes,
        expectedRequestSha256: requestEnvelope.sha256,
        expectedBatchBodySha256: sha256(batchBytes),
        secretKey: testSecretKey,
        pinnedB: validB,
        expectedPending: { ...pending, nonce: '0'.repeat(64) }
      })).toThrow(/Response nonce does not match/);

      // Derive SHA from requestBytes and batchBytes directly
      const fromBytes = verifyRecoveryReplayResponse({
        responseBytes: responseEnvelope.bytes,
        requestBytes: requestEnvelope.bytes,
        batchBytes,
        secretKey: testSecretKey,
        pinnedB: validB,
        expectedPending: pending
      });
      expect(fromBytes.isAuthorized).toBe(false);
      expect(fromBytes.cursorPermitted).toBe(false);

      // requestBytes string form and mismatch with expectedRequestSha256
      expect(() => verifyRecoveryReplayResponse({
        responseBytes: responseEnvelope.bytes,
        requestBytes: requestEnvelope.text,
        expectedRequestSha256: '0'.repeat(64),
        batchBytes,
        secretKey: testSecretKey,
        pinnedB: validB
      })).toThrow(/expectedRequestSha256 mismatch with requestBytes digest/);

      // batchBytes string form and mismatch with expectedBatchBodySha256
      expect(() => verifyRecoveryReplayResponse({
        responseBytes: responseEnvelope.bytes,
        requestBytes: requestEnvelope.bytes,
        batchBytes: batchBytes.toString('utf8'),
        expectedBatchBodySha256: '0'.repeat(64),
        secretKey: testSecretKey,
        pinnedB: validB
      })).toThrow(/expectedBatchBodySha256 mismatch with batchBytes digest/);

      // Mismatched request_sha256 in payload
      expect(() => verifyRecoveryReplayResponse({
        responseBytes: responseEnvelope.bytes,
        expectedRequestSha256: '0'.repeat(64),
        expectedBatchBodySha256: sha256(batchBytes),
        secretKey: testSecretKey,
        pinnedB: validB
      })).toThrow(/Response request_sha256 does not match/);

      // Mismatched batch_body_sha256 in payload
      expect(() => verifyRecoveryReplayResponse({
        responseBytes: responseEnvelope.bytes,
        expectedRequestSha256: requestEnvelope.sha256,
        expectedBatchBodySha256: '0'.repeat(64),
        secretKey: testSecretKey,
        pinnedB: validB
      })).toThrow(/Response batch_body_sha256 does not match/);

      // Response artifact version is not replay-ack
      const notReplayAck = signRecoveryEnvelope({
        artifact: pairArtifact,
        signingCredentialId: validB.fresh_credential_id,
        secretKey: testSecretKey
      });
      expect(() => verifyRecoveryReplayResponse({
        responseBytes: notReplayAck.bytes,
        expectedRequestSha256: requestEnvelope.sha256,
        expectedBatchBodySha256: sha256(batchBytes),
        secretKey: testSecretKey,
        pinnedB: validB
      })).toThrow(/Response artifact must be bw07-recovery-replay-ack-v1/);

      // expectedV1AckBodyBytes mismatch
      expect(() => verifyRecoveryReplayResponse({
        responseBytes: responseEnvelope.bytes,
        expectedRequestSha256: requestEnvelope.sha256,
        expectedBatchBodySha256: sha256(batchBytes),
        expectedV1AckBodyBytes: Buffer.from('different-ack-bytes'),
        secretKey: testSecretKey,
        pinnedB: validB,
        expectedPending: pending
      })).toThrow(/Response ack_body_hex does not match expected v1 ACK body/);

      // Only a real boolean true authorizes
      const authorized = verifyRecoveryReplayResponse({
        responseBytes: responseEnvelope.bytes,
        expectedRequestSha256: requestEnvelope.sha256,
        expectedBatchBodySha256: sha256(batchBytes),
        secretKey: testSecretKey,
        pinnedB: validB,
        expectedPending: pending,
        sharedV1Verifier: ({ ackBytes: ab, ackSha256: asha }) => ab.length > 0 && asha.length === 64
      });
      expect(authorized.isAuthorized).toBe(false);
      expect(authorized.cursorPermitted).toBe(false);

      const notAuth = verifyRecoveryReplayResponse({
        responseBytes: responseEnvelope.bytes,
        expectedRequestSha256: requestEnvelope.sha256,
        expectedBatchBodySha256: sha256(batchBytes),
        secretKey: testSecretKey,
        pinnedB: validB,
        expectedPending: pending,
        sharedV1Verifier: () => false
      });
      expect(notAuth.isAuthorized).toBe(false);
      expect(notAuth.cursorPermitted).toBe(false);

      // Truthy non-boolean results never authorize
      for (const nonBoolean of ['authorized', { ok: true }, 1]) {
        const nonBoolRes = verifyRecoveryReplayResponse({
          responseBytes: responseEnvelope.bytes,
          expectedRequestSha256: requestEnvelope.sha256,
          expectedBatchBodySha256: sha256(batchBytes),
          secretKey: testSecretKey,
          pinnedB: validB,
          expectedPending: pending,
          sharedV1Verifier: () => nonBoolean
        });
        expect(nonBoolRes.isAuthorized).toBe(false);
        expect(nonBoolRes.cursorPermitted).toBe(false);
      }

      // Async / unresolved verification is rejected, never treated as authorization
      expect(() => verifyRecoveryReplayResponse({
        responseBytes: responseEnvelope.bytes,
        expectedRequestSha256: requestEnvelope.sha256,
        expectedBatchBodySha256: sha256(batchBytes),
        secretKey: testSecretKey,
        pinnedB: validB,
        expectedPending: pending,
        sharedV1Verifier: () => Promise.resolve(true)
      })).toThrow(/unresolved async verification is never authorization/);

      // A non-function verifier is rejected rather than treated as success
      expect(() => verifyRecoveryReplayResponse({
        responseBytes: responseEnvelope.bytes,
        expectedRequestSha256: requestEnvelope.sha256,
        expectedBatchBodySha256: sha256(batchBytes),
        secretKey: testSecretKey,
        pinnedB: validB,
        expectedPending: pending,
        sharedV1Verifier: 'authorized'
      })).toThrow(/sharedV1Verifier must be a function/);
    });

    test('validateReplayWireBindings comprehensive validation', () => {
      const v = Buffer.from('v1-batch-test', 'utf8');
      const w = requestEnvelope.bytes;
      const a = v1AckBytes;
      const z = responseEnvelope.bytes;
      const sha_w = sha256(w);
      const sha_v = sha256(v);
      const sha_a = sha256(a);
      const sha_z = sha256(z);

      const reqHeaders = { 'X-TT-Body-SHA256': sha_w };
      const respHeaders = { 'X-TT-ACK-Body-SHA256': sha_a };
      const recAck = { request_sha256: sha_w, batch_body_sha256: sha_v };
      const innerAck = { request_body_sha256: sha_w };

      // Non-buffer inputs
      expect(() => validateReplayWireBindings({ vBytes: 'not-buf', wBytes: w, aBytes: a, zBytes: z, requestHeaders: reqHeaders, responseHeaders: respHeaders, recoveryAckPayload: recAck, innerAckPayload: innerAck }))
        .toThrow(/V, W, A, Z must all be Buffers/);

      // Quotas
      expect(() => validateReplayWireBindings({ vBytes: Buffer.alloc(1048577), wBytes: w, aBytes: a, zBytes: z, requestHeaders: reqHeaders, responseHeaders: respHeaders, recoveryAckPayload: recAck, innerAckPayload: innerAck }))
        .toThrow(/V bytes exceeds/);

      const batch257 = Buffer.from(JSON.stringify({ events: Array.from({ length: 257 }, (_, i) => ({ id: i })) }));
      expect(() => validateReplayWireBindings({ vBytes: batch257, wBytes: w, aBytes: a, zBytes: z, requestHeaders: reqHeaders, responseHeaders: respHeaders, recoveryAckPayload: recAck, innerAckPayload: innerAck }))
        .toThrow(/V batch events exceeds/);

      expect(() => validateReplayWireBindings({ vBytes: v, wBytes: Buffer.alloc(2097152 + 16385), aBytes: a, zBytes: z, requestHeaders: reqHeaders, responseHeaders: respHeaders, recoveryAckPayload: recAck, innerAckPayload: innerAck }))
        .toThrow(/W bytes exceeds/);

      expect(() => validateReplayWireBindings({ vBytes: v, wBytes: w, aBytes: Buffer.alloc(4097), zBytes: z, requestHeaders: reqHeaders, responseHeaders: respHeaders, recoveryAckPayload: recAck, innerAckPayload: innerAck }))
        .toThrow(/A bytes exceeds/);

      expect(() => validateReplayWireBindings({ vBytes: v, wBytes: w, aBytes: a, zBytes: Buffer.alloc(16385), requestHeaders: reqHeaders, responseHeaders: respHeaders, recoveryAckPayload: recAck, innerAckPayload: innerAck }))
        .toThrow(/Z bytes exceeds/);

      // Missing headers/payloads
      expect(() => validateReplayWireBindings({ vBytes: v, wBytes: w, aBytes: a, zBytes: z, requestHeaders: null, responseHeaders: respHeaders, recoveryAckPayload: recAck, innerAckPayload: innerAck }))
        .toThrow(/requestHeaders is required/);
      expect(() => validateReplayWireBindings({ vBytes: v, wBytes: w, aBytes: a, zBytes: z, requestHeaders: reqHeaders, responseHeaders: null, recoveryAckPayload: recAck, innerAckPayload: innerAck }))
        .toThrow(/responseHeaders is required/);
      expect(() => validateReplayWireBindings({ vBytes: v, wBytes: w, aBytes: a, zBytes: z, requestHeaders: reqHeaders, responseHeaders: respHeaders, recoveryAckPayload: null, innerAckPayload: innerAck }))
        .toThrow(/recoveryAckPayload is required/);
      expect(() => validateReplayWireBindings({ vBytes: v, wBytes: w, aBytes: a, zBytes: z, requestHeaders: reqHeaders, responseHeaders: respHeaders, recoveryAckPayload: recAck, innerAckPayload: null }))
        .toThrow(/innerAckPayload is required/);

      // Duplicate case headers
      expect(() => validateReplayWireBindings({ vBytes: v, wBytes: w, aBytes: a, zBytes: z, requestHeaders: { 'X-TT-Body-SHA256': sha_w, 'x-tt-body-sha256': sha_w }, responseHeaders: respHeaders, recoveryAckPayload: recAck, innerAckPayload: innerAck }))
        .toThrow(/duplicate header with different case in requestHeaders/);
      expect(() => validateReplayWireBindings({ vBytes: v, wBytes: w, aBytes: a, zBytes: z, requestHeaders: reqHeaders, responseHeaders: { 'X-TT-ACK-Body-SHA256': sha_a, 'x-tt-ack-body-sha256': sha_a }, recoveryAckPayload: recAck, innerAckPayload: innerAck }))
        .toThrow(/duplicate header with different case in responseHeaders/);

      // Header hash mismatches
      expect(() => validateReplayWireBindings({ vBytes: v, wBytes: w, aBytes: a, zBytes: z, requestHeaders: { 'x-tt-body-sha256': '0'.repeat(64) }, responseHeaders: respHeaders, recoveryAckPayload: recAck, innerAckPayload: innerAck }))
        .toThrow(/does not match SHA256\(W\)/);

      expect(() => validateReplayWireBindings({ vBytes: v, wBytes: w, aBytes: a, zBytes: z, requestHeaders: reqHeaders, responseHeaders: {}, recoveryAckPayload: recAck, innerAckPayload: innerAck }))
        .toThrow(/response X-TT-ACK-Body-SHA256 is required/);

      expect(() => validateReplayWireBindings({ vBytes: v, wBytes: w, aBytes: a, zBytes: z, requestHeaders: reqHeaders, responseHeaders: { 'x-tt-ack-body-sha256': sha_z }, recoveryAckPayload: recAck, innerAckPayload: innerAck }))
        .toThrow(/matches SHA256\(Z\); it must match SHA256\(A\)/);

      expect(() => validateReplayWireBindings({ vBytes: v, wBytes: w, aBytes: a, zBytes: z, requestHeaders: reqHeaders, responseHeaders: { 'x-tt-ack-body-sha256': '0'.repeat(64) }, recoveryAckPayload: recAck, innerAckPayload: innerAck }))
        .toThrow(/does not match SHA256\(A\)/);

      // Payload hash mismatches
      expect(() => validateReplayWireBindings({ vBytes: v, wBytes: w, aBytes: a, zBytes: z, requestHeaders: reqHeaders, responseHeaders: respHeaders, recoveryAckPayload: { ...recAck, request_sha256: '0'.repeat(64) }, innerAckPayload: innerAck }))
        .toThrow(/recovery ACK request_sha256/);

      expect(() => validateReplayWireBindings({ vBytes: v, wBytes: w, aBytes: a, zBytes: z, requestHeaders: reqHeaders, responseHeaders: respHeaders, recoveryAckPayload: { ...recAck, batch_body_sha256: '0'.repeat(64) }, innerAckPayload: innerAck }))
        .toThrow(/recovery ACK batch_body_sha256/);

      expect(() => validateReplayWireBindings({ vBytes: v, wBytes: w, aBytes: a, zBytes: z, requestHeaders: reqHeaders, responseHeaders: respHeaders, recoveryAckPayload: recAck, innerAckPayload: { ...innerAck, request_body_sha256: '0'.repeat(64) } }))
        .toThrow(/inner v1 ACK request_body_sha256/);

      // Positive binding validation requires a complete pending context
      const completePending = {
        receipt_sha256: 'f'.repeat(64),
        nonce: 'd'.repeat(64),
        cursor_before: 0,
        cursor_after: 10,
        batch_id: 'b-1',
        generation_id: 'gen-1',
        fence: 5,
        final_sequence: 15,
        b: validB
      };
      const completeInner = {
        ...innerAck,
        generation_id: 'gen-1',
        fence: 5,
        committed_through_sequence: 20
      };
      const completeRecAck = {
        ...recAck,
        ...validB,
        receipt_sha256: 'f'.repeat(64),
        nonce: 'd'.repeat(64),
        cursor_before: 0,
        cursor_after: 10,
        batch_id: 'b-1'
      };

      const positiveRes = validateReplayWireBindings({
        vBytes: v,
        wBytes: w,
        aBytes: a,
        zBytes: z,
        requestHeaders: reqHeaders,
        responseHeaders: respHeaders,
        recoveryAckPayload: completeRecAck,
        innerAckPayload: completeInner,
        expectedPending: completePending,
        sharedV1Verified: true
      });
      expect(positiveRes.ok).toBe(true);
      expect(positiveRes.isAuthorized).toBe(true);
      expect(positiveRes.cursorPermitted).toBe(true);

      // Non-boolean sharedV1Verified never permits cursor advancement
      const unverified = validateReplayWireBindings({
        vBytes: v,
        wBytes: w,
        aBytes: a,
        zBytes: z,
        requestHeaders: reqHeaders,
        responseHeaders: respHeaders,
        recoveryAckPayload: completeRecAck,
        innerAckPayload: completeInner,
        expectedPending: completePending
      });
      expect(unverified.ok).toBe(true);
      expect(unverified.isAuthorized).toBe(false);
      expect(unverified.cursorPermitted).toBe(false);
      const verifiedString = validateReplayWireBindings({
        vBytes: v,
        wBytes: w,
        aBytes: a,
        zBytes: z,
        requestHeaders: reqHeaders,
        responseHeaders: respHeaders,
        recoveryAckPayload: completeRecAck,
        innerAckPayload: completeInner,
        expectedPending: completePending,
        sharedV1Verified: 'true'
      });
      expect(verifiedString.isAuthorized).toBe(false);

      // expectedPending is mandatory and every pending/inner field must be present
      expect(() => validateReplayWireBindings({
        vBytes: v, wBytes: w, aBytes: a, zBytes: z,
        requestHeaders: reqHeaders, responseHeaders: respHeaders,
        recoveryAckPayload: completeRecAck, innerAckPayload: completeInner
      })).toThrow(/expectedPending context is required/);
      expect(() => validateReplayWireBindings({
        vBytes: v, wBytes: w, aBytes: a, zBytes: z,
        requestHeaders: reqHeaders, responseHeaders: respHeaders,
        recoveryAckPayload: completeRecAck, innerAckPayload: completeInner,
        expectedPending: { ...completePending, generation_id: undefined }
      })).toThrow(/expectedPending\.generation_id is required/);
      expect(() => validateReplayWireBindings({
        vBytes: v, wBytes: w, aBytes: a, zBytes: z,
        requestHeaders: reqHeaders, responseHeaders: respHeaders,
        recoveryAckPayload: completeRecAck, innerAckPayload: completeInner,
        expectedPending: { ...completePending, fence: undefined }
      })).toThrow(/expectedPending\.fence is required/);
      expect(() => validateReplayWireBindings({
        vBytes: v, wBytes: w, aBytes: a, zBytes: z,
        requestHeaders: reqHeaders, responseHeaders: respHeaders,
        recoveryAckPayload: completeRecAck, innerAckPayload: completeInner,
        expectedPending: { ...completePending, b: undefined }
      })).toThrow(/expectedPending\.b current attempt binding is required/);
      expect(() => validateReplayWireBindings({
        vBytes: v, wBytes: w, aBytes: a, zBytes: z,
        requestHeaders: reqHeaders, responseHeaders: respHeaders,
        recoveryAckPayload: { ...completeRecAck, node_id: 'other-node' },
        innerAckPayload: completeInner,
        expectedPending: completePending
      })).toThrow(/recovery ACK binding field 'node_id' does not match pending current attempt B/);
      expect(() => validateReplayWireBindings({
        vBytes: v, wBytes: w, aBytes: a, zBytes: z,
        requestHeaders: reqHeaders, responseHeaders: respHeaders,
        recoveryAckPayload: completeRecAck,
        innerAckPayload: { request_body_sha256: sha_w },
        expectedPending: completePending
      })).toThrow(/innerAckPayload\.generation_id is required/);
      expect(() => validateReplayWireBindings({
        vBytes: v, wBytes: w, aBytes: a, zBytes: z,
        requestHeaders: reqHeaders, responseHeaders: respHeaders,
        recoveryAckPayload: completeRecAck,
        innerAckPayload: { ...completeInner, fence: undefined },
        expectedPending: completePending
      })).toThrow(/innerAckPayload\.fence is required/);
      expect(() => validateReplayWireBindings({
        vBytes: v, wBytes: w, aBytes: a, zBytes: z,
        requestHeaders: reqHeaders, responseHeaders: respHeaders,
        recoveryAckPayload: completeRecAck,
        innerAckPayload: { ...completeInner, committed_through_sequence: undefined },
        expectedPending: completePending
      })).toThrow(/innerAckPayload\.committed_through_sequence is required/);

      // Pending context mismatches
      expect(() => validateReplayWireBindings({
        vBytes: v, wBytes: w, aBytes: a, zBytes: z,
        requestHeaders: reqHeaders, responseHeaders: respHeaders,
        recoveryAckPayload: { ...completeRecAck, receipt_sha256: '0'.repeat(64) },
        innerAckPayload: completeInner,
        expectedPending: completePending
      })).toThrow(/receipt_sha256 does not match pending receipt/);

      expect(() => validateReplayWireBindings({
        vBytes: v, wBytes: w, aBytes: a, zBytes: z,
        requestHeaders: reqHeaders, responseHeaders: respHeaders,
        recoveryAckPayload: { ...completeRecAck, nonce: '0'.repeat(64) },
        innerAckPayload: completeInner,
        expectedPending: completePending
      })).toThrow(/nonce does not match pending nonce/);

      expect(() => validateReplayWireBindings({
        vBytes: v, wBytes: w, aBytes: a, zBytes: z,
        requestHeaders: reqHeaders, responseHeaders: respHeaders,
        recoveryAckPayload: { ...completeRecAck, cursor_before: 5 },
        innerAckPayload: completeInner,
        expectedPending: completePending
      })).toThrow(/cursor_before does not match pending cursor/);

      expect(() => validateReplayWireBindings({
        vBytes: v, wBytes: w, aBytes: a, zBytes: z,
        requestHeaders: reqHeaders, responseHeaders: respHeaders,
        recoveryAckPayload: { ...completeRecAck, cursor_after: 5 },
        innerAckPayload: completeInner,
        expectedPending: completePending
      })).toThrow(/cursor_after does not match pending cursor/);

      expect(() => validateReplayWireBindings({
        vBytes: v, wBytes: w, aBytes: a, zBytes: z,
        requestHeaders: reqHeaders, responseHeaders: respHeaders,
        recoveryAckPayload: { ...completeRecAck, batch_id: 'other' },
        innerAckPayload: completeInner,
        expectedPending: completePending
      })).toThrow(/batch_id does not match pending batch_id/);

      expect(() => validateReplayWireBindings({
        vBytes: v, wBytes: w, aBytes: a, zBytes: z,
        requestHeaders: reqHeaders, responseHeaders: respHeaders,
        recoveryAckPayload: completeRecAck,
        innerAckPayload: { ...completeInner, generation_id: 'other-gen' },
        expectedPending: completePending
      })).toThrow(/inner v1 ACK generation_id does not match pending/);

      expect(() => validateReplayWireBindings({
        vBytes: v, wBytes: w, aBytes: a, zBytes: z,
        requestHeaders: reqHeaders, responseHeaders: respHeaders,
        recoveryAckPayload: completeRecAck,
        innerAckPayload: { ...completeInner, fence: 99 },
        expectedPending: completePending
      })).toThrow(/inner v1 ACK fence does not match pending/);

      expect(() => validateReplayWireBindings({
        vBytes: v, wBytes: w, aBytes: a, zBytes: z,
        requestHeaders: reqHeaders, responseHeaders: respHeaders,
        recoveryAckPayload: completeRecAck,
        innerAckPayload: { ...completeInner, committed_through_sequence: 10 },
        expectedPending: completePending
      })).toThrow(/inner v1 ACK committed_through_sequence does not cover/);

      // Testing vBytes with events <= 256, events not list, and no events key
      const vValidEvents = Buffer.from(JSON.stringify({ events: [1, 2] }));
      expect(validateReplayWireBindings({
        vBytes: vValidEvents,
        wBytes: w,
        aBytes: a,
        zBytes: z,
        requestHeaders: reqHeaders,
        responseHeaders: respHeaders,
        recoveryAckPayload: { ...completeRecAck, batch_body_sha256: sha256(vValidEvents) },
        innerAckPayload: completeInner,
        expectedPending: completePending
      }).ok).toBe(true);

      const vNonListEvents = Buffer.from(JSON.stringify({ events: 'not-a-list' }));
      expect(validateReplayWireBindings({
        vBytes: vNonListEvents,
        wBytes: w,
        aBytes: a,
        zBytes: z,
        requestHeaders: reqHeaders,
        responseHeaders: respHeaders,
        recoveryAckPayload: { ...completeRecAck, batch_body_sha256: sha256(vNonListEvents) },
        innerAckPayload: completeInner,
        expectedPending: completePending
      }).ok).toBe(true);

      const vNoEvents = Buffer.from(JSON.stringify({ other: 1 }));
      expect(validateReplayWireBindings({
        vBytes: vNoEvents,
        wBytes: w,
        aBytes: a,
        zBytes: z,
        requestHeaders: reqHeaders,
        responseHeaders: respHeaders,
        recoveryAckPayload: { ...completeRecAck, batch_body_sha256: sha256(vNoEvents) },
        innerAckPayload: completeInner,
        expectedPending: completePending
      }).ok).toBe(true);
    });

    test('validateReplayWireBindings rejects non-safe counters and threads explicit isolation', () => {
      const v = Buffer.from('v1-batch-isolated', 'utf8');
      const w = requestEnvelope.bytes;
      const a = v1AckBytes;
      const z = responseEnvelope.bytes;
      const sha_w = sha256(w);
      const sha_a = sha256(a);
      const sha_v = sha256(v);
      const reqHeaders = { 'X-TT-Body-SHA256': sha_w };
      const respHeaders = { 'X-TT-ACK-Body-SHA256': sha_a };
      const recAck = { request_sha256: sha_w, batch_body_sha256: sha_v };
      const inner = { request_body_sha256: sha_w, generation_id: 'gen-1', fence: 5, committed_through_sequence: 20 };
      const pending = {
        receipt_sha256: 'f'.repeat(64),
        nonce: 'd'.repeat(64),
        cursor_before: 0,
        cursor_after: 10,
        batch_id: 'b-1',
        generation_id: 'gen-1',
        fence: 5,
        final_sequence: 15,
        b: validB
      };
      const recAckFull = {
        ...recAck,
        ...validB,
        receipt_sha256: 'f'.repeat(64),
        nonce: 'd'.repeat(64),
        cursor_before: 0,
        cursor_after: 10,
        batch_id: 'b-1'
      };
      const runWith = overrides => validateReplayWireBindings({
        vBytes: v, wBytes: w, aBytes: a, zBytes: z,
        requestHeaders: reqHeaders, responseHeaders: respHeaders,
        recoveryAckPayload: recAckFull, innerAckPayload: inner,
        expectedPending: pending,
        ...overrides
      });

      // Every numeric pending field rejects NaN/Infinity/fraction/bool/-0/negative on the authorizing path.
      for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 1.5, true, -0, -1]) {
        expect(() => runWith({ expectedPending: { ...pending, final_sequence: bad } })).toThrow(/expectedPending\.final_sequence/);
        expect(() => runWith({ expectedPending: { ...pending, cursor_before: bad } })).toThrow(/expectedPending\.cursor_before/);
        expect(() => runWith({ expectedPending: { ...pending, cursor_after: bad } })).toThrow(/expectedPending\.cursor_after/);
        expect(() => runWith({ expectedPending: { ...pending, fence: bad } })).toThrow(/expectedPending\.fence/);
      }
      // Typed digests/ids and the full pending B schema are enforced
      expect(() => runWith({ expectedPending: { ...pending, nonce: 'ZZ'.repeat(32) } })).toThrow(/expectedPending\.nonce/);
      expect(() => runWith({ expectedPending: { ...pending, receipt_sha256: 'not-hex' } })).toThrow(/expectedPending\.receipt_sha256/);
      expect(() => runWith({ expectedPending: { ...pending, b: { ...validB, endpoint: 'http://127.0.0.1:8443' } } })).toThrow(/isolated/);
      // Inner ACK identity/progress is mandatory and typed
      expect(() => runWith({ innerAckPayload: { request_body_sha256: sha_w, fence: 5, committed_through_sequence: 20 } })).toThrow(/innerAckPayload\.generation_id is required/);
      expect(() => runWith({ innerAckPayload: { ...inner, fence: 0 } })).toThrow(/innerAckPayload\.fence/);
      expect(() => runWith({ innerAckPayload: { ...inner, committed_through_sequence: Number.NaN } })).toThrow(/innerAckPayload\.committed_through_sequence/);

      // Explicit isolated-loopback W/Z chain passes only when the isolation flag is forwarded.
      const loopbackB = { ...validB, endpoint: 'http://127.0.0.1:8443' };
      const loopbackAck = { ...recAckFull, ...loopbackB };
      expect(validateReplayWireBindings({
        vBytes: v, wBytes: w, aBytes: a, zBytes: z,
        requestHeaders: reqHeaders, responseHeaders: respHeaders,
        recoveryAckPayload: loopbackAck, innerAckPayload: inner,
        expectedPending: { ...pending, b: loopbackB },
        isolatedLoopback: true
      }).ok).toBe(true);
      expect(() => validateReplayWireBindings({
        vBytes: v, wBytes: w, aBytes: a, zBytes: z,
        requestHeaders: reqHeaders, responseHeaders: respHeaders,
        recoveryAckPayload: loopbackAck, innerAckPayload: inner,
        expectedPending: { ...pending, b: loopbackB }
      })).toThrow(/isolated/);
      // Remote/non-loopback HTTP is never accepted even with the flag
      expect(() => validateReplayWireBindings({
        vBytes: v, wBytes: w, aBytes: a, zBytes: z,
        requestHeaders: reqHeaders, responseHeaders: respHeaders,
        recoveryAckPayload: { ...recAckFull, endpoint: 'http://10.0.0.5:8443' },
        innerAckPayload: inner,
        expectedPending: { ...pending, b: { ...validB, endpoint: 'http://10.0.0.5:8443' } },
        isolatedLoopback: true
      })).toThrow(/loopback/);
    });
  });

  describe('constantTimeEqual edge cases', () => {
    test('handles valid and invalid inputs cleanly', () => {
      expect(constantTimeEqual('aa', 'aa')).toBe(true);
      expect(constantTimeEqual('aa', 'bb')).toBe(false);
      expect(constantTimeEqual('aa', 'aaa')).toBe(false);
      expect(constantTimeEqual(123, 'aa')).toBe(false);
      expect(constantTimeEqual('aa', 123)).toBe(false);
      expect(constantTimeEqual(null, 'aa')).toBe(false);
      expect(constantTimeEqual('aa', null)).toBe(false);
    });
  });
});
