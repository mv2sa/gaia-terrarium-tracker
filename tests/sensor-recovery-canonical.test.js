'use strict';

const {
  canonicalOwnerInput,
  canonicalRecoveryArtifact,
  parseRecoveryArtifact,
  validateReplayCursorProgress,
  canonicalError,
  canonicalBytes,
  exactKeys,
  normalizeHex,
  normalizeUuid,
  normalizeMachineId,
  normalizeSafeInt,
  normalizePositiveSafeInt,
  normalizeByteHex,
  normalizeEndpoint,
  normalizeBindingB,
  normalizeRevision,
  normalizePointer,
  normalizeActiveObservation,
  normalizeTailSeal,
  normalizeMaximumFence,
  normalizeApprovedScope,
  validateCanonicalTerrarium,
  validateCanonicalLabel,
  scopeCompare,
  utf8Compare,
  historicalSealCompare,
  sha256,
  decodeFatalUtf8,
  signRecoveryEnvelope,
  parseRecoveryEnvelope,
  verifyRecoveryEnvelope,
  verifyRecoveryReplayHeaders,
  normalizePointersArray,
  normalizeHistoricalSealsArray,
  MAX_SAFE,
  PAIR_DEADLINE_MS
} = require('../lib/sensor-recovery-canonical');

const { createCanonicalTestVectors } = require('./helpers/sensor-recovery-canonical-fixture');

describe('sensor-recovery-canonical core types and artifacts', () => {
  const {
    testSecretKey,
    cfgPayload,
    cfgSha,
    validCfgRev,
    validCalRev,
    validScopeQ,
    validOldPointer,
    validNewPointer,
    validActiveObservation,
    validHistPointer,
    validHistSeal,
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
    historical_seals: [validTailSeal],
    max_known_fences: [validMaxFence],
    local_sample_high_water: 48650
  });

  test('canonicalOwnerInput produces deterministic compact JSON without LF and valid SHA-256', () => {
    expect(canonicalOwnerResult.value.contract_version).toBe('bw07-recovery-owner-input-v1');
    expect(canonicalOwnerResult.bytes[canonicalOwnerResult.bytes.length - 1]).not.toBe(10); // NO LF
    expect(canonicalOwnerResult.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(canonicalOwnerResult.bytes.toString('utf8')).not.toContain(' ');

    const parsed = canonicalOwnerInput(JSON.parse(canonicalOwnerResult.bytes.toString('utf8')));
    expect(parsed.sha256).toBe(canonicalOwnerResult.sha256);
    expect(parsed.bytes.equals(canonicalOwnerResult.bytes)).toBe(true);

    // Rejection of invalid version
    expect(() => canonicalOwnerInput({ ...baseOwnerInput, contract_version: 'wrong-v1' }))
      .toThrow(/contract_version must be/);

    // Rejection of duplicate node IDs
    const dupNodes = {
      ...baseOwnerInput,
      nodes: [
        baseOwnerInput.nodes[0],
        { ...baseOwnerInput.nodes[0] }
      ]
    };
    expect(() => canonicalOwnerInput(dupNodes)).toThrow(/Duplicate node_id/);

    // Rejection of duplicate scopes in a node
    const dupScopes = {
      ...baseOwnerInput,
      nodes: [
        {
          ...baseOwnerInput.nodes[0],
          scopes: [validScopeQ, { ...validScopeQ }]
        }
      ]
    };
    expect(() => canonicalOwnerInput(dupScopes)).toThrow(/Duplicate approved scope/);

    // Rejection of non-array nodes and scopes
    expect(() => canonicalOwnerInput({ ...baseOwnerInput, nodes: 'not-array' })).toThrow(/nodes must be a non-empty array/);
    expect(() => canonicalOwnerInput({ ...baseOwnerInput, nodes: [] })).toThrow(/nodes must be a non-empty array/);
    expect(() => canonicalOwnerInput({
      ...baseOwnerInput,
      nodes: [{ ...baseOwnerInput.nodes[0], scopes: 'not-array' }]
    })).toThrow(/node scopes array must not be empty/);
    expect(() => canonicalOwnerInput({
      ...baseOwnerInput,
      nodes: [{ ...baseOwnerInput.nodes[0], scopes: [] }]
    })).toThrow(/node scopes array must not be empty/);

    // OwnerInput with 2 distinct nodes executes node-sorting loop cleanly
    const twoNodesInput = canonicalOwnerInput({
      ...baseOwnerInput,
      nodes: [
        baseOwnerInput.nodes[0],
        {
          node_id: 'node-b',
          fresh_credential_id: 'credential-new-b',
          operation_id: '55555555-5555-4555-8555-555555555555',
          scopes: [
            {
              terrarium_id: 'terra-2',
              label: 'temp',
              max_archived_fence: 1,
              config_revision: {
                id: 'c-2',
                sha256: sha256(Buffer.from('{"channel":0,"terrarium":"terra-2","label":"temp"}', 'utf8')),
                payload_hex: Buffer.from('{"channel":0,"terrarium":"terra-2","label":"temp"}', 'utf8').toString('hex')
              },
              calibration_revision: validCalRev
            }
          ]
        }
      ]
    });
    expect(twoNodesInput.value.nodes).toHaveLength(2);
  });

  test('endpoint validation enforces canonical HTTPS and explicit loopback HTTP', () => {
    expect(normalizeEndpoint('https://recovery.invalid')).toBe('https://recovery.invalid');
    expect(normalizeEndpoint('https://recovery.invalid:8443')).toBe('https://recovery.invalid:8443');

    // HTTPS rejections
    expect(() => normalizeEndpoint('https://user:pass@recovery.invalid')).toThrow(/canonical HTTPS origin/);
    expect(() => normalizeEndpoint('https://recovery.invalid/path')).toThrow(/canonical HTTPS origin/);
    expect(() => normalizeEndpoint('https://recovery.invalid?query=1')).toThrow(/canonical HTTPS origin/);
    expect(() => normalizeEndpoint('https://recovery.invalid#fragment')).toThrow(/canonical HTTPS origin/);
    expect(() => normalizeEndpoint('https://recovery.invalid:99999')).toThrow(/port is out of range/);
    expect(() => normalizeEndpoint('https://recovery.invalid:0')).toThrow(/port is out of range/);
    expect(() => normalizeEndpoint(12345)).toThrow(/must be a string/);
    expect(() => normalizeEndpoint('https://999.999.999.999')).toThrow(/canonical HTTPS origin/);
    expect(() => normalizeEndpoint('https://recovery.invalid:443'))
      .toThrow(/explicit default port 443 is noncanonical for HTTPS endpoint/);

    // HTTP loopback allowed only when isolatedLoopback: true
    expect(() => normalizeEndpoint('http://127.0.0.1:8080')).toThrow(/HTTP endpoint permitted only for explicitly isolated literal-loopback/);
    expect(normalizeEndpoint('http://127.0.0.1:8080', { isolatedLoopback: true })).toBe('http://127.0.0.1:8080');
    expect(normalizeEndpoint('http://[::1]:8080', { isolatedLoopback: true })).toBe('http://[::1]:8080');

    // Loopback HTTP rejections
    expect(() => normalizeEndpoint('http://localhost:8080', { isolatedLoopback: true })).toThrow(/literal loopback/);
    expect(() => normalizeEndpoint('http://127.0.0.1', { isolatedLoopback: true })).toThrow(/literal loopback/);
    expect(() => normalizeEndpoint('http://127.0.0.1:0', { isolatedLoopback: true })).toThrow(/port is out of range/);
    expect(() => normalizeEndpoint('http://127.0.0.1:8080/path', { isolatedLoopback: true })).toThrow(/literal loopback/);
    expect(() => normalizeEndpoint('ftp://127.0.0.1:8080', { isolatedLoopback: true })).toThrow(/canonical HTTPS origin/);
  });

  test('canonical scope strings reject un-normalized or malformed values', () => {
    expect(validateCanonicalTerrarium('terra')).toBe('terra');
    expect(validateCanonicalLabel('temp')).toBe('temp');

    expect(() => validateCanonicalTerrarium('  terra  ')).toThrow(/must be in exact canonical form/);
    expect(() => validateCanonicalLabel('  temp  ')).toThrow(/must be in exact canonical form/);
    expect(() => validateCanonicalLabel('heater')).toThrow(/Heater scope is not permitted/);
    expect(() => validateCanonicalTerrarium(123)).toThrow(/must be a string/);
    expect(() => validateCanonicalLabel(123)).toThrow(/must be a string/);
  });

  test('nested types validation: R, P, A, S, F, Q', () => {
    // R validation
    expect(normalizeRevision(validCfgRev)).toEqual({
      id: 'c-1',
      sha256: cfgSha,
      payload_hex: validCfgRev.payload_hex,
      _payloadText: cfgPayload
    });

    // R sha mismatch
    expect(() => normalizeRevision({ ...validCfgRev, sha256: '0'.repeat(64) }))
      .toThrow(/does not match recomputed payload hash/);

    // R invalid UTF-8 sequence in payload_hex
    expect(() => normalizeRevision({
      id: 'c-1',
      sha256: sha256(Buffer.from('ff', 'hex')),
      payload_hex: 'ff'
    })).toThrow(/invalid UTF-8 bytes/);

    // R size limits for current config (512) and calibration (128)
    const largeConfigHex = Buffer.alloc(513, 0x20).toString('hex');
    const largeConfigSha = sha256(Buffer.from(largeConfigHex, 'hex'));
    expect(() => normalizeRevision({ id: 'c-large', sha256: largeConfigSha, payload_hex: largeConfigHex }, { kind: 'current', role: 'config' }))
      .toThrow(/exceeds maximum of 512 bytes/);

    // P validation
    expect(normalizePointer(validNewPointer)).toBeDefined();
    // Heater label rejected in pointer
    expect(() => normalizePointer({ ...validNewPointer, label: 'heater' }))
      .toThrow(/Heater scope is not permitted/);

    // Invalid JSON in current config payload
    const badJsonHex = Buffer.from('invalid-json', 'utf8').toString('hex');
    const badJsonSha = sha256(Buffer.from(badJsonHex, 'hex'));
    expect(() => normalizePointer({
      ...validNewPointer,
      config_revision: { id: 'c-bad', sha256: badJsonSha, payload_hex: badJsonHex }
    }, { kind: 'current' })).toThrow(/invalid JSON/);

    // A, S, F, Q validation
    expect(normalizeActiveObservation(validActiveObservation)).toBeDefined();
    expect(normalizeTailSeal(validTailSeal)).toBeDefined();
    expect(normalizeMaximumFence(validMaxFence)).toBeDefined();
    expect(normalizeApprovedScope(validScopeQ)).toBeDefined();
  });

  describe('canonicalRecoveryArtifact and parseRecoveryArtifact for all 7 versions', () => {
    test('1. bw07-recovery-pair-v1', () => {
      const issuedAt = 1000000;
      const pair = {
        contract_version: 'bw07-recovery-pair-v1',
        ...validB,
        state: 'prepared',
        nonce: 'c'.repeat(64),
        issued_at_ms: issuedAt,
        expires_at_ms: issuedAt + PAIR_DEADLINE_MS,
        scopes: [validScopeQ]
      };

      const result = canonicalRecoveryArtifact(pair);
      expect(result.text.endsWith('\n')).toBe(true);
      expect(result.text.endsWith('\r\n')).toBe(false);
      expect(result.sha256).toMatch(/^[0-9a-f]{64}$/);

      const parsed = parseRecoveryArtifact(result.bytes);
      expect(parsed.value.contract_version).toBe('bw07-recovery-pair-v1');
      expect(parsed.sha256).toBe(result.sha256);

      // Probe 3 regression: empty scopes rejected!
      expect(() => canonicalRecoveryArtifact({ ...pair, scopes: [] }))
        .toThrow(/pair scopes array must not be empty/);

      // Rejection: expires_at_ms !== issued_at_ms + 900000
      expect(() => canonicalRecoveryArtifact({ ...pair, expires_at_ms: issuedAt + 100 }))
        .toThrow(/pair expires_at_ms must be exactly/);

      // Rejection: state !== 'prepared'
      expect(() => canonicalRecoveryArtifact({ ...pair, state: 'switched' }))
        .toThrow(/pair state must be prepared/);

      // Rejection: duplicate scopes
      expect(() => canonicalRecoveryArtifact({ ...pair, scopes: [validScopeQ, { ...validScopeQ }] }))
        .toThrow(/Duplicate approved scope/);
    });

    test('2. bw07-recovery-attestation-v1', () => {
      const attestation = {
        contract_version: 'bw07-recovery-attestation-v1',
        ...validB,
        state: 'attested',
        nonce: 'd'.repeat(64),
        pair_sha256: 'c'.repeat(64),
        challenge_nonce: 'c'.repeat(64),
        active_assignments: [validActiveObservation],
        historical_seals: [validTailSeal],
        max_known_fences: [validMaxFence],
        local_sample_high_water: 48650
      };

      const result = canonicalRecoveryArtifact(attestation);
      const parsed = parseRecoveryArtifact(result.bytes);
      expect(parsed.value.state).toBe('attested');
      expect(parsed.value.local_sample_high_water).toBe(48650);

      // Empty active_assignments rejected
      expect(() => canonicalRecoveryArtifact({ ...attestation, active_assignments: [] }))
        .toThrow(/active_assignments array must not be empty/);

      // Rejection: duplicate active assignments scope
      expect(() => canonicalRecoveryArtifact({
        ...attestation,
        active_assignments: [validActiveObservation, { ...validActiveObservation }]
      })).toThrow(/Duplicate scope in active_assignments/);

      // Rejection: duplicate historical seals prod/gen
      expect(() => canonicalRecoveryArtifact({
        ...attestation,
        historical_seals: [validTailSeal, { ...validTailSeal }]
      })).toThrow(/contains duplicate producer\/generation/);

      // Rejection: duplicate max_known_fences scope
      expect(() => canonicalRecoveryArtifact({
        ...attestation,
        max_known_fences: [validMaxFence, { ...validMaxFence }]
      })).toThrow(/Duplicate scope in max_known_fences/);

      // Rejection: state !== 'attested'
      expect(() => canonicalRecoveryArtifact({ ...attestation, state: 'prepared' }))
        .toThrow(/attestation state must be attested/);
    });

    test('3. bw07-recovery-authorization-v1', () => {
      const auth = {
        contract_version: 'bw07-recovery-authorization-v1',
        ...validB,
        state: 'staged',
        nonce: 'e'.repeat(64),
        pair_sha256: 'c'.repeat(64),
        attestation_sha256: 'd'.repeat(64),
        issued_at_ms: 1000100,
        expires_at_ms: 1000100 + PAIR_DEADLINE_MS,
        old_assignments: [validOldPointer],
        new_assignments: [validNewPointer],
        historical_seals: [validTailSeal]
      };

      const result = canonicalRecoveryArtifact(auth);
      const parsed = parseRecoveryArtifact(result.bytes);
      expect(parsed.value.state).toBe('staged');
      expect(parsed.value.new_assignments[0].fence).toBe(8);

      // Rejection: empty new_assignments
      expect(() => canonicalRecoveryArtifact({ ...auth, new_assignments: [] }))
        .toThrow(/new_assignments array must not be empty/);

      // Rejection: state !== 'staged'
      expect(() => canonicalRecoveryArtifact({ ...auth, state: 'switched' }))
        .toThrow(/authorization state must be staged/);

      // Rejection: generation_id in new_assignments must be UUIDv4
      expect(() => canonicalRecoveryArtifact({
        ...auth,
        new_assignments: [{ ...validNewPointer, generation_id: 'not-a-uuid' }]
      })).toThrow(/must be lowercase UUID v4/);
    });

    test('4. bw07-recovery-activation-receipt-v1', () => {
      const receipt = {
        contract_version: 'bw07-recovery-activation-receipt-v1',
        ...validB,
        state: 'switched',
        nonce: 'f'.repeat(64),
        pair_sha256: 'c'.repeat(64),
        attestation_sha256: 'd'.repeat(64),
        authorization_sha256: 'e'.repeat(64),
        old_seals: [validTailSeal],
        new_assignments: [validNewPointer],
        active_map_sha256: '1'.repeat(64),
        transport_binding_sha256: '2'.repeat(64),
        local_sample_high_water: 48652,
        switch_record_sha256: '3'.repeat(64)
      };

      const result = canonicalRecoveryArtifact(receipt);
      const parsed = parseRecoveryArtifact(result.bytes);
      expect(parsed.value.state).toBe('switched');
      expect(parsed.value.local_sample_high_water).toBe(48652);

      // Empty new_assignments rejected
      expect(() => canonicalRecoveryArtifact({ ...receipt, new_assignments: [] }))
        .toThrow(/new_assignments array must not be empty/);

      // Rejection: state !== 'switched'
      expect(() => canonicalRecoveryArtifact({ ...receipt, state: 'staged' }))
        .toThrow(/receipt state must be switched/);
    });

    test('5. bw07-recovery-activation-ack-v1', () => {
      const ack = {
        contract_version: 'bw07-recovery-activation-ack-v1',
        ...validB,
        state: 'activated',
        nonce: '1'.repeat(64),
        authorization_sha256: 'e'.repeat(64),
        receipt_sha256: 'f'.repeat(64),
        active_map_sha256: '1'.repeat(64),
        transport_binding_sha256: '2'.repeat(64)
      };

      const result = canonicalRecoveryArtifact(ack);
      const parsed = parseRecoveryArtifact(result.bytes);
      expect(parsed.value.state).toBe('activated');

      // Rejection: state !== 'activated'
      expect(() => canonicalRecoveryArtifact({ ...ack, state: 'switched' }))
        .toThrow(/activation ack state must be activated/);
    });

    test('6. bw07-recovery-replay-request-v1', () => {
      const batchHex = Buffer.from('v1-batch-bytes', 'utf8').toString('hex');
      const req = {
        contract_version: 'bw07-recovery-replay-request-v1',
        ...validB,
        state: 'replay',
        nonce: '2'.repeat(64),
        sent_at_ms: 1000200,
        receipt_sha256: 'f'.repeat(64),
        cursor_before: 0,
        cursor_after: 257,
        batch_hex: batchHex
      };

      const result = canonicalRecoveryArtifact(req);
      const parsed = parseRecoveryArtifact(result.bytes);
      expect(parsed.value.state).toBe('replay');
      expect(parsed.value.cursor_after).toBe(257);

      // Rejection: cursor_after < cursor_before
      expect(() => canonicalRecoveryArtifact({ ...req, cursor_before: 500, cursor_after: 200 }))
        .toThrow(/cursor_after must be a safe integer between 500/);

      // Rejection: batch_hex exceeding 1 MiB decoded
      const largeBatchHex = Buffer.alloc(1048577).toString('hex');
      expect(() => canonicalRecoveryArtifact({ ...req, batch_hex: largeBatchHex }))
        .toThrow(/batch_hex decoded size exceeds 1 MiB/);
    });

    test('7. bw07-recovery-replay-ack-v1', () => {
      const ackHex = Buffer.from('v1-ack-bytes', 'utf8').toString('hex');
      const ack = {
        contract_version: 'bw07-recovery-replay-ack-v1',
        ...validB,
        state: 'accepted',
        nonce: '3'.repeat(64),
        request_sha256: '4'.repeat(64),
        receipt_sha256: 'f'.repeat(64),
        cursor_before: 0,
        cursor_after: 257,
        batch_id: 'b-1',
        batch_body_sha256: '5'.repeat(64),
        ack_body_hex: ackHex
      };

      const result = canonicalRecoveryArtifact(ack);
      const parsed = parseRecoveryArtifact(result.bytes);
      expect(parsed.value.state).toBe('accepted');
      expect(parsed.value.batch_id).toBe('b-1');

      // Rejection: ack_body_hex exceeding 4 KiB decoded
      const largeAckHex = Buffer.alloc(4097).toString('hex');
      expect(() => canonicalRecoveryArtifact({ ...ack, ack_body_hex: largeAckHex }))
        .toThrow(/ack_body_hex decoded size exceeds 4 KiB/);
    });
  });

  describe('parseRecoveryArtifact strict error handling and fatal UTF-8', () => {
    const validPair = {
      contract_version: 'bw07-recovery-pair-v1',
      ...validB,
      state: 'prepared',
      nonce: 'c'.repeat(64),
      issued_at_ms: 1000000,
      expires_at_ms: 1000000 + PAIR_DEADLINE_MS,
      scopes: [validScopeQ]
    };
    const validCanonical = canonicalRecoveryArtifact(validPair);

    test('rejects missing or invalid types', () => {
      expect(() => parseRecoveryArtifact(null)).toThrow(/Artifact input is required/);
      expect(() => parseRecoveryArtifact(undefined)).toThrow(/Artifact input is required/);
      expect(() => parseRecoveryArtifact(12345)).toThrow(/must be a string or Buffer/);
      expect(() => parseRecoveryArtifact({})).toThrow(/must be a string or Buffer/);
    });

    test('rejects input exceeding maxBytes', () => {
      expect(() => parseRecoveryArtifact(validCanonical.bytes, { maxBytes: 50 }))
        .toThrow(/Artifact exceeds maximum quota of 50 bytes/);

      // maxBytes override validation
      expect(() => parseRecoveryArtifact(validCanonical.bytes, { maxBytes: Infinity }))
        .toThrow(/maxBytes must be a positive safe integer/);
      expect(() => parseRecoveryArtifact(validCanonical.bytes, { maxBytes: -1 }))
        .toThrow(/maxBytes must be a positive safe integer/);
      expect(() => parseRecoveryArtifact(validCanonical.bytes, { maxBytes: 5000000 }))
        .toThrow(/maxBytes must be a positive safe integer/);
    });

    test('rejects BOM', () => {
      const bomBuffer = Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), validCanonical.bytes]);
      expect(() => parseRecoveryArtifact(bomBuffer)).toThrow(/forbidden byte-order mark/);
      const bomString = `\uFEFF${validCanonical.text}`;
      expect(() => parseRecoveryArtifact(bomString)).toThrow(/forbidden byte-order mark/);
    });

    test('rejects missing or irregular trailing newline', () => {
      expect(() => parseRecoveryArtifact(validCanonical.text.slice(0, -1)))
        .toThrow(/must terminate with exactly one LF/);
      expect(() => parseRecoveryArtifact(`${validCanonical.text.slice(0, -1)}\r\n`))
        .toThrow(/must terminate with exactly one LF/);
      expect(() => parseRecoveryArtifact(`${validCanonical.text}\n`))
        .toThrow(/must not contain whitespace around canonical JSON/);
      expect(() => parseRecoveryArtifact(` ${validCanonical.text}`))
        .toThrow(/must not contain whitespace around canonical JSON/);
    });

    test('rejects invalid JSON', () => {
      expect(() => parseRecoveryArtifact('{\n')).toThrow(/not valid JSON/);
    });

    test('rejects non-canonical key order or whitespace inside JSON', () => {
      const prettyJson = `${JSON.stringify(validCanonical.value, null, 2)}\n`;
      expect(() => parseRecoveryArtifact(prettyJson)).toThrow(/not canonical compact JSON/);
    });

    test('Probe 2 regression: rejects invalid UTF-8 byte 0xff inserted into JSON text/label', () => {
      const invalidUtf8Buffer = Buffer.concat([
        Buffer.from('{"contract_version":"bw07-recovery-pair-v1","label":"', 'utf8'),
        Buffer.from([0xFF]),
        Buffer.from('"}\n', 'utf8')
      ]);
      expect(() => parseRecoveryArtifact(invalidUtf8Buffer)).toThrow(/Input contains invalid UTF-8 bytes/);
    });
  });

  describe('validateReplayCursorProgress', () => {
    test('validates cursor advancement to last submitted starting sequence', () => {
      expect(validateReplayCursorProgress({
        cursorBefore: 0,
        cursorAfter: 10,
        submittedStartingSequences: [1, 5, 10]
      })).toBe(true);

      expect(validateReplayCursorProgress({
        cursorBefore: 10,
        cursorAfter: 25,
        submittedStartingSequences: [15, 20, 25]
      })).toBe(true);

      // Empty sequences
      expect(() => validateReplayCursorProgress({
        cursorBefore: 0,
        cursorAfter: 10,
        submittedStartingSequences: []
      })).toThrow(/non-empty array/);

      // Sequence <= cursorBefore
      expect(() => validateReplayCursorProgress({
        cursorBefore: 10,
        cursorAfter: 20,
        submittedStartingSequences: [10, 20]
      })).toThrow(/strictly greater than cursorBefore/);

      // Non-increasing sequence
      expect(() => validateReplayCursorProgress({
        cursorBefore: 0,
        cursorAfter: 20,
        submittedStartingSequences: [5, 4, 20]
      })).toThrow(/strictly increasing/);

      // cursorAfter does not match last submitted starting sequence (+1 error)
      expect(() => validateReplayCursorProgress({
        cursorBefore: 0,
        cursorAfter: 21,
        submittedStartingSequences: [1, 10, 20]
      })).toThrow(/cursorAfter must equal the last submitted starting sequence/);
    });
  });

  describe('type helpers and boundary assertions', () => {
    test('safe integers, hex, and byte hex boundaries', () => {
      expect(() => normalizeSafeInt(-1, 'test', 0)).toThrow(/safe integer/);
      expect(() => normalizeSafeInt(1.5, 'test', 0)).toThrow(/safe integer/);
      expect(() => normalizeSafeInt(-0, 'test', 0)).toThrow(/safe integer/);
      expect(() => normalizeSafeInt('1', 'test', 0)).toThrow(/safe integer/);
      expect(() => normalizeSafeInt(MAX_SAFE + 1, 'large_int', 0, MAX_SAFE)).toThrow(/safe integer/);
      expect(normalizeSafeInt(10)).toBe(10); // default parameter

      expect(() => normalizePositiveSafeInt(0, 'fence')).toThrow(/safe integer/);
      expect(normalizePositiveSafeInt(10)).toBe(10); // default parameter

      expect(() => normalizeHex('bad', 64)).toThrow(/64 lowercase/);
      expect(() => normalizeHex('bad-32-hex', 32, 'hex32')).toThrow(/32 lowercase hexadecimal/);
      expect(() => normalizeHex(12345, 64)).toThrow(/must be a string/);
      expect(normalizeHex('0'.repeat(64))).toBe('0'.repeat(64)); // default parameter

      expect(() => normalizeUuid('not-uuid')).toThrow(/lowercase UUID v4/);
      expect(() => normalizeUuid(123)).toThrow(/must be a string/);

      expect(() => normalizeMachineId('invalid char!')).toThrow(/valid machine identifier/);
      expect(() => normalizeMachineId(123)).toThrow(/must be a string/);

      expect(() => normalizeByteHex('abc')).toThrow(/strict even-length/); // odd length
      expect(() => normalizeByteHex(123)).toThrow(/must be a string/);

      expect(() => exactKeys('not-object', ['a'], 'test')).toThrow(/must be a JSON object/);
      expect(() => exactKeys({ a: 1, b: 2 }, ['a'], 'test')).toThrow(/unexpected or missing keys/);
      expect(() => exactKeys({ b: 1, a: 2 }, ['a', 'b'], 'test')).toThrow(/strictly match expected order/);

      expect(scopeCompare({ terrarium_id: 'a', label: '1' }, { terrarium_id: 'b', label: '1' })).toBeLessThan(0);
      expect(historicalSealCompare(validTailSeal, validTailSeal)).toBe(0);
    });

    test('rejection of unsupported artifact version or key order', () => {
      expect(() => canonicalRecoveryArtifact({ contract_version: 'unknown-v1' }))
        .toThrow(/Unsupported recovery artifact version/);
      expect(() => canonicalRecoveryArtifact({ contract_version: 'bw07-recovery-pair-v1' }))
        .toThrow(/unexpected or missing keys/);
    });

    test('canonicalBytes formatting of primitives, arrays, booleans, and null', () => {
      const obj = {
        boolTrue: true,
        boolFalse: false,
        nullVal: null,
        num: 42,
        arr: [1, 2, 'three'],
        nested: { inner: 'val' }
      };
      const bytes = canonicalBytes(obj);
      expect(bytes.toString('utf8')).toBe('{"boolTrue":true,"boolFalse":false,"nullVal":null,"num":42,"arr":[1,2,"three"],"nested":{"inner":"val"}}');
      expect(() => canonicalBytes({ bad: undefined })).toThrow(/Unsupported canonical JSON value/);
      expect(() => canonicalBytes({ bad: NaN })).toThrow(/number must be a minimal safe integer/);
    });

    test('additional grammar and parser edge coverage', () => {
      // decodeFatalUtf8 with unpaired surrogate
      expect(() => decodeFatalUtf8('\uD800')).toThrow(/unpaired surrogates/);

      // normalizeEndpoint trailing dot origin mismatch
      expect(() => normalizeEndpoint('https://127.000.000.001')).toThrow(/canonical HTTPS origin with no userinfo, path, query, or fragment/);

      // normalizeApprovedScope with invalid JSON config payload
      const badJsonCfg = 'not-json';
      expect(() => normalizeApprovedScope({
        ...validScopeQ,
        config_revision: {
          ...validScopeQ.config_revision,
          sha256: sha256(Buffer.from(badJsonCfg, 'utf8')),
          payload_hex: Buffer.from(badJsonCfg, 'utf8').toString('hex')
        }
      })).toThrow(/Config revision payload is invalid JSON/);

      // canonicalRecoveryArtifact non-object inputs
      expect(() => canonicalRecoveryArtifact(123)).toThrow(/Artifact must be a JSON object/);
      expect(() => canonicalRecoveryArtifact([])).toThrow(/Artifact must be a JSON object/);

      // pair with > 8 scopes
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
      expect(() => canonicalRecoveryArtifact({ ...pairArtifact.value, scopes: nineScopes }))
        .toThrow(/pair scopes exceeds maximum of 8 scopes/);

      // attestation with empty max_known_fences
      expect(() => canonicalRecoveryArtifact({ ...attestationArtifact.value, max_known_fences: [] }))
        .toThrow(/max_known_fences must be a non-empty array/);

      // canonicalRecoveryArtifact exceeds maximum quota
      const hugeHistPayload = Buffer.alloc(525000, 0x6b);
      const hugeHistR = {
        id: 'cfg-huge',
        sha256: sha256(hugeHistPayload),
        payload_hex: hugeHistPayload.toString('hex')
      };
      const hugeHistP = {
        ...validOldPointer,
        generation_id: '55555555-5555-4555-8555-555555555555',
        fence: 5,
        config_revision: hugeHistR
      };
      expect(() => canonicalRecoveryArtifact({
        ...attestationArtifact.value,
        historical_seals: [{ pointer: hugeHistP, final_sequence: 5 }]
      })).toThrow(/Artifact exceeds maximum quota/);

      // replay request batch_hex with > 256 events
      const batch257Events = JSON.stringify({ events: Array.from({ length: 257 }, (_, i) => ({ id: i })) });
      expect(() => canonicalRecoveryArtifact({
        contract_version: 'bw07-recovery-replay-request-v1',
        ...validB,
        state: 'replay',
        nonce: '4'.repeat(64),
        sent_at_ms: 1000000000,
        receipt_sha256: 'f'.repeat(64),
        cursor_before: 0,
        cursor_after: 256,
        batch_hex: Buffer.from(batch257Events, 'utf8').toString('hex')
      })).toThrow(/batch_hex exceeds maximum of 256 events/);

      // parseRecoveryArtifact maxBytes limit
      expect(() => parseRecoveryArtifact(pairArtifact.bytes, { maxBytes: 50 }))
        .toThrow(/Artifact exceeds maximum quota/);

      // parseRecoveryArtifact invalid JSON payload
      expect(() => parseRecoveryArtifact(Buffer.from('{"bad-json"\n', 'utf8')))
        .toThrow(/Artifact is not valid JSON/);

      // signRecoveryEnvelope from string, buffer, and plain object
      const fromStr = signRecoveryEnvelope({ artifact: pairArtifact.text, signingCredentialId: validB.fresh_credential_id, secretKey: testSecretKey });
      expect(fromStr.value.sha256).toBe(pairArtifact.sha256);

      const fromPlainObj = signRecoveryEnvelope({ artifact: pairArtifact.value, signingCredentialId: validB.fresh_credential_id, secretKey: testSecretKey });
      expect(fromPlainObj.value.sha256).toBe(pairArtifact.sha256);

      // signRecoveryEnvelope and parseRecoveryEnvelope quota exceeded
      // Construct a valid control artifact whose payload is ~1,048,450 bytes (<= 1 MiB),
      // but its signing envelope exceeds 1 MiB.
      const largeHistBytes = Buffer.alloc(523142, 0x6b);
      const largeHistR = {
        id: 'cfg-large',
        sha256: sha256(largeHistBytes),
        payload_hex: largeHistBytes.toString('hex')
      };
      const largeHistP = {
        ...validOldPointer,
        generation_id: '55555555-5555-4555-8555-555555555555',
        fence: 5,
        config_revision: largeHistR
      };
      const largeAttArtifact = canonicalRecoveryArtifact({
        ...attestationArtifact.value,
        historical_seals: [{ pointer: largeHistP, final_sequence: 5 }]
      });
      expect(() => signRecoveryEnvelope({ artifact: largeAttArtifact, signingCredentialId: validB.fresh_credential_id, secretKey: testSecretKey }))
        .toThrow(/Signed envelope exceeds maximum quota/);

      const largeEnvObj = {
        artifact: largeAttArtifact.text,
        sha256: largeAttArtifact.sha256,
        signing_credential_id: validB.fresh_credential_id,
        signature: '0'.repeat(64)
      };
      expect(() => parseRecoveryEnvelope(largeEnvObj)).toThrow(/Envelope exceeds maximum quota/);

      // verifyRecoveryReplayHeaders edge cases
      const reqEnvelope = signRecoveryEnvelope({ artifact: pairArtifact, signingCredentialId: validB.fresh_credential_id, secretKey: testSecretKey });

      // Duplicate case header
      expect(() => verifyRecoveryReplayHeaders({
        headers: { 'X-TT-Nonce': '0'.repeat(64), 'x-tt-nonce': '0'.repeat(64) },
        requestBytes: reqEnvelope.bytes,
        expectedNonce: '0'.repeat(64)
      })).toThrow(/Duplicate header with different case/);

      // Body sha mismatch
      expect(() => verifyRecoveryReplayHeaders({
        headers: {
          'x-tt-body-sha256': '1'.repeat(64),
          'x-tt-nonce': '0'.repeat(64),
          'x-tt-timestamp': '1000000'
        },
        requestBytes: reqEnvelope.bytes,
        expectedNonce: '0'.repeat(64)
      })).toThrow(/does not match request envelope bytes/);

      // Nonce mismatch
      expect(() => verifyRecoveryReplayHeaders({
        headers: {
          'x-tt-body-sha256': reqEnvelope.sha256,
          'x-tt-nonce': '1'.repeat(64),
          'x-tt-timestamp': '1000000'
        },
        requestBytes: reqEnvelope.bytes,
        expectedNonce: '0'.repeat(64)
      })).toThrow(/does not match expected attempt nonce/);

      // Invalid / negative parsed timestamp
      expect(() => verifyRecoveryReplayHeaders({
        headers: {
          'x-tt-body-sha256': reqEnvelope.sha256,
          'x-tt-nonce': '0'.repeat(64),
          'x-tt-timestamp': '999999999999999999999'
        },
        requestBytes: reqEnvelope.bytes,
        expectedNonce: '0'.repeat(64)
      })).toThrow(/Header x-tt-timestamp is invalid/);

      // validateReplayCursorProgress edge cases
      expect(() => validateReplayCursorProgress({
        cursorBefore: 10,
        cursorAfter: 10,
        submittedStartingSequences: [10]
      })).toThrow(/must be strictly greater than cursorBefore/);

      expect(() => validateReplayCursorProgress({
        cursorBefore: 0,
        cursorAfter: 10,
        submittedStartingSequences: [10],
        ackFinalSequence: 5,
        finalCoveredSequence: 10
      })).toThrow(/must cover finalCoveredSequence/);

      expect(validateReplayCursorProgress({
        cursorBefore: 0,
        cursorAfter: 10,
        submittedStartingSequences: [10],
        ackFinalSequence: 10,
        finalCoveredSequence: 10
      })).toBe(true);

      // Leading zero in endpoint port
      expect(() => normalizeEndpoint('https://recovery.invalid:080')).toThrow(/endpoint port has leading zeros/);

      // normalizeBindingB defaults
      expect(normalizeBindingB(validB)).toBeDefined();
      expect(normalizeBindingB(validB, { isolatedLoopback: false, standalone: true })).toBeDefined();

      // Missing integer channel in config payload
      const emptyJson = Buffer.from('{}');
      const badCfgRev = { ...validCfgRev, payload_hex: emptyJson.toString('hex'), sha256: sha256(emptyJson) };
      expect(() => normalizePointer({ ...validOldPointer, config_revision: badCfgRev }, { kind: 'current' }))
        .toThrow(/channel is invalid/);
      expect(() => normalizeApprovedScope({ ...validScopeQ, config_revision: badCfgRev }))
        .toThrow(/Config payload channel must be an integer between 0 and 7/);

      // normalizePointersArray and normalizeHistoricalSealsArray edges
      expect(normalizePointersArray([validOldPointer], 'test')).toBeDefined();
      expect(() => normalizePointersArray('not-array', 'test')).toThrow(/must be an array/);
      expect(() => normalizePointersArray([], 'test', { allowEmpty: false })).toThrow(/array must not be empty/);
      expect(() => normalizePointersArray(Array.from({ length: 9 }, (_, i) => ({ ...validOldPointer, label: `temp-${i}`, config_revision: { ...validCfgRev, id: `c-${i}`, payload_hex: Buffer.from(`{"channel":${i%8},"terrarium":"terra","label":"temp-${i}"}`).toString('hex'), sha256: sha256(Buffer.from(`{"channel":${i%8},"terrarium":"terra","label":"temp-${i}"}`)) } })), 'test', { maxCount: 8 })).toThrow(/exceeds maximum of 8 pointers/);
      expect(() => normalizePointersArray([validOldPointer, { ...validOldPointer, generation_id: 'g-other' }], 'test'))
        .toThrow(/contains duplicate scope/);
      const cfgHumPointer = {
        ...validOldPointer,
        label: 'hum',
        config_revision: {
          ...validOldPointer.config_revision,
          payload_hex: Buffer.from('{"channel":1,"terrarium":"terra","label":"hum"}').toString('hex'),
          sha256: sha256(Buffer.from('{"channel":1,"terrarium":"terra","label":"hum"}'))
        }
      };
      expect(() => normalizePointersArray([validOldPointer, cfgHumPointer], 'test'))
        .toThrow(/contains duplicate producer\/generation identity/);

      // Same physical channel with a different scope rejects for current pointer maps
      const cfgHumChannel0 = '{"channel":0,"terrarium":"terra","label":"hum"}';
      const humPointerChannel0 = {
        ...validOldPointer,
        label: 'hum',
        producer_id: 'p-hum-ch0',
        generation_id: 'g-hum-ch0',
        config_revision: {
          ...validOldPointer.config_revision,
          id: 'cfg-hum-ch0',
          payload_hex: Buffer.from(cfgHumChannel0).toString('hex'),
          sha256: sha256(Buffer.from(cfgHumChannel0))
        }
      };
      expect(() => normalizePointersArray([validOldPointer, humPointerChannel0], 'test'))
        .toThrow(/contains duplicate physical channel/);
      // Historical pointer maps skip current-profile channel parsing entirely
      expect(normalizePointersArray([validHistPointer], 'test', { kind: 'historical' })).toBeDefined();
      // Historical seals may legitimately repeat a channel across generations
      expect(normalizeHistoricalSealsArray([
        validHistSeal,
        { pointer: { ...humPointerChannel0, generation_id: 'g-hum-hist' }, final_sequence: 1 }
      ], 'test')).toBeDefined();
      // Attestation active_assignments reject a repeated physical channel
      expect(() => canonicalRecoveryArtifact({
        ...attestationArtifact.value,
        active_assignments: [validActiveObservation, { pointer: humPointerChannel0, counter_at_attestation: 0 }]
      })).toThrow(/Duplicate physical channel in active_assignments/);
      expect(normalizeHistoricalSealsArray([validHistSeal], 'test')).toBeDefined();
      expect(() => normalizeHistoricalSealsArray('not-array', 'test')).toThrow(/must be an array/);
      expect(() => normalizeHistoricalSealsArray([validHistSeal, { ...validHistSeal, pointer: { ...validHistPointer, label: 'hum' } }], 'test'))
        .toThrow(/contains duplicate producer\/generation identity/);
      expect(() => normalizeHistoricalSealsArray([validHistSeal, validHistSeal], 'test', { maxCount: 1 }))
        .toThrow(/exceeds maximum of 1 historical seals/);

      // Artifact state rejections
      expect(() => canonicalRecoveryArtifact({
        contract_version: 'bw07-recovery-replay-request-v1',
        ...validB,
        state: 'wrong',
        nonce: '4'.repeat(64),
        sent_at_ms: 1000000000,
        receipt_sha256: 'f'.repeat(64),
        cursor_before: 0,
        cursor_after: 256,
        batch_hex: '0102'
      })).toThrow(/replay request state must be replay/);

      expect(() => canonicalRecoveryArtifact({
        contract_version: 'bw07-recovery-replay-ack-v1',
        ...validB,
        state: 'wrong',
        nonce: '5'.repeat(64),
        request_sha256: 'a'.repeat(64),
        receipt_sha256: 'b'.repeat(64),
        cursor_before: 0,
        cursor_after: 256,
        batch_id: 'b-1',
        batch_body_sha256: 'c'.repeat(64),
        ack_body_hex: '0102'
      })).toThrow(/replay ack state must be accepted/);

      // replay request batch_hex with non-array events and non-object JSON
      const batchNonArrayEvents = Buffer.from(JSON.stringify({ events: 'not-an-array' })).toString('hex');
      expect(canonicalRecoveryArtifact({
        contract_version: 'bw07-recovery-replay-request-v1',
        ...validB,
        state: 'replay',
        nonce: '4'.repeat(64),
        sent_at_ms: 1000000000,
        receipt_sha256: 'f'.repeat(64),
        cursor_before: 0,
        cursor_after: 256,
        batch_hex: batchNonArrayEvents
      })).toBeDefined();

      const batchArrayJson = Buffer.from(JSON.stringify([1, 2, 3])).toString('hex');
      expect(canonicalRecoveryArtifact({
        contract_version: 'bw07-recovery-replay-request-v1',
        ...validB,
        state: 'replay',
        nonce: '4'.repeat(64),
        sent_at_ms: 1000000000,
        receipt_sha256: 'f'.repeat(64),
        cursor_before: 0,
        cursor_after: 256,
        batch_hex: batchArrayJson
      })).toBeDefined();

      // attestation active_assignments count and duplicate prod/gen
      const nineActive = Array.from({ length: 9 }, (_, i) => ({
        pointer: {
          ...validOldPointer,
          label: `temp-${i}`,
          config_revision: {
            ...validCfgRev,
            id: `cfg-${i}`,
            payload_hex: Buffer.from(`{"channel":${i % 8},"terrarium":"terra","label":"temp-${i}"}`).toString('hex'),
            sha256: sha256(Buffer.from(`{"channel":${i % 8},"terrarium":"terra","label":"temp-${i}"}`))
          }
        },
        counter_at_attestation: 0
      }));
      expect(() => canonicalRecoveryArtifact({ ...attestationArtifact.value, active_assignments: nineActive }))
        .toThrow(/active_assignments exceeds 8/);

      const cfgHumScope = '{"channel":1,"terrarium":"terra","label":"hum"}';
      const activeSameProdGen = [
        validActiveObservation,
        {
          pointer: {
            ...validOldPointer,
            label: 'hum',
            config_revision: {
              ...validCfgRev,
              id: 'cfg-hum',
              payload_hex: Buffer.from(cfgHumScope).toString('hex'),
              sha256: sha256(Buffer.from(cfgHumScope))
            }
          },
          counter_at_attestation: 0
        }
      ];
      expect(() => canonicalRecoveryArtifact({ ...attestationArtifact.value, active_assignments: activeSameProdGen }))
        .toThrow(/Duplicate producer\/generation in active_assignments/);

      // verifyRecoveryEnvelope default options
      expect(() => verifyRecoveryEnvelope(pairArtifact.bytes)).toThrow(/secretKey must be a 32-byte Buffer/);

      // verifyRecoveryReplayHeaders default nowSeconds and windowSeconds
      const nowSec = Math.floor(Date.now() / 1000);
      const currentHeaders = {
        'x-tt-body-sha256': reqEnvelope.sha256,
        'x-tt-nonce': '0'.repeat(64),
        'x-tt-timestamp': String(nowSec)
      };
      expect(verifyRecoveryReplayHeaders({
        headers: currentHeaders,
        requestBytes: reqEnvelope.bytes,
        expectedNonce: '0'.repeat(64),
        expectedTimestampSeconds: nowSec
      })).toBe(true);

      expect(() => verifyRecoveryReplayHeaders({ headers: null, requestBytes: reqEnvelope.bytes }))
        .toThrow(/Headers object is required/);
      expect(() => verifyRecoveryReplayHeaders({ headers: 'not-object', requestBytes: reqEnvelope.bytes }))
        .toThrow(/Headers object is required/);
    });
  });
});
