'use strict';

const {
  ASSIGNMENTS_MAX_COUNT,
  B_KEYS,
  canonicalBytes,
  canonicalError,
  decodeFatalUtf8,
  exactKeys,
  normalizeApprovedScope,
  normalizeEndpoint,
  normalizeHex,
  normalizeMachineId,
  normalizeSafeInt,
  normalizeUuid,
  scopeCompare,
  sha256,
  utf8Compare
} = require('./sensor-recovery-canonical-types');
const { canonicalRecoveryArtifact, parseRecoveryArtifact, recoverySwitchDigests } = require('./sensor-recovery-canonical-artifacts');
const { parseRecoveryEnvelope } = require('./sensor-recovery-canonical-transport');

function canonicalOwnerInput(input, { isolatedLoopback = false } = {}) {
  exactKeys(input, ['contract_version', 'recovery_id', 'recovery_root_id', 'installation_id', 'archive_sha256', 'dla_root_sha256', 'endpoint', 'nodes'], 'owner_input');
  if (input.contract_version !== 'bw07-recovery-owner-input-v1') {
    throw canonicalError('contract_version must be bw07-recovery-owner-input-v1.');
  }
  const recovery_id = normalizeHex(input.recovery_id, 32, 'recovery_id');
  const recovery_root_id = normalizeUuid(input.recovery_root_id, 'recovery_root_id');
  const installation_id = normalizeUuid(input.installation_id, 'installation_id');
  const archive_sha256 = normalizeHex(input.archive_sha256, 64, 'archive_sha256');
  const dla_root_sha256 = normalizeHex(input.dla_root_sha256, 64, 'dla_root_sha256');
  const endpoint = normalizeEndpoint(input.endpoint, { isolatedLoopback });

  if (!Array.isArray(input.nodes) || input.nodes.length === 0) {
    throw canonicalError('nodes must be a non-empty array.');
  }

  const seenNodeIds = new Set();
  const seenFreshCreds = new Set();
  const seenOperationIds = new Set();
  const globalScopes = new Set();

  const nodes = input.nodes.map(n => {
    exactKeys(n, ['node_id', 'fresh_credential_id', 'operation_id', 'scopes'], 'owner_input_node');
    const node_id = normalizeMachineId(n.node_id, 'node_id');
    const fresh_credential_id = normalizeMachineId(n.fresh_credential_id, 'fresh_credential_id');
    const operation_id = normalizeUuid(n.operation_id, 'operation_id');

    if (seenNodeIds.has(node_id)) throw canonicalError('Duplicate node_id in owner input.');
    if (seenFreshCreds.has(fresh_credential_id)) throw canonicalError('Duplicate fresh_credential_id in owner input.');
    if (seenOperationIds.has(operation_id)) throw canonicalError('Duplicate operation_id in owner input.');
    seenNodeIds.add(node_id);
    seenFreshCreds.add(fresh_credential_id);
    seenOperationIds.add(operation_id);

    if (!Array.isArray(n.scopes) || n.scopes.length === 0) {
      throw canonicalError('node scopes array must not be empty.');
    }
    if (n.scopes.length > ASSIGNMENTS_MAX_COUNT) {
      throw canonicalError(`node scopes array exceeds maximum of ${ASSIGNMENTS_MAX_COUNT} scopes.`);
    }

    const scopes = n.scopes.map(normalizeApprovedScope).sort(scopeCompare);
    const seenNodeScopes = new Set();
    const seenChannels = new Set();

    for (let i = 0; i < scopes.length; i += 1) {
      const scopeKey = `${scopes[i].terrarium_id}\0${scopes[i].label}`;
      if (seenNodeScopes.has(scopeKey)) {
        throw canonicalError('Duplicate approved scope in node.');
      }
      if (globalScopes.has(scopeKey)) {
        throw canonicalError('Conflicting approved scope across nodes.');
      }
      seenNodeScopes.add(scopeKey);
      globalScopes.add(scopeKey);

      const channel = scopes[i]._channel;
      delete scopes[i]._channel;
      if (seenChannels.has(channel)) {
        throw canonicalError('Duplicate physical channel in node approved scopes.');
      }
      seenChannels.add(channel);
    }

    return { node_id, fresh_credential_id, operation_id, scopes };
  }).sort((a, b) => utf8Compare(a.node_id, b.node_id));

  const value = {
    contract_version: 'bw07-recovery-owner-input-v1',
    recovery_id,
    recovery_root_id,
    installation_id,
    archive_sha256,
    dla_root_sha256,
    endpoint,
    nodes
  };

  const rawBytes = canonicalBytes(value);
  return { value, bytes: rawBytes, sha256: sha256(rawBytes) };
}

function unwrapAndValidateOwnerInput(input, { isolatedLoopback = false } = {}) {
  if (!input || (typeof input !== 'object' && typeof input !== 'string' && !Buffer.isBuffer(input))) {
    throw canonicalError('ownerInput is required for pair context validation.');
  }

  let rawBytes = null;
  let doc;
  if (typeof input === 'string' || Buffer.isBuffer(input)) {
    rawBytes = Buffer.isBuffer(input) ? input : Buffer.from(input, 'utf8');
    const text = decodeFatalUtf8(rawBytes);
    try {
      doc = JSON.parse(text);
    } catch (_) {
      throw canonicalError('ownerInput is not valid JSON.');
    }
  } else if (input.value && typeof input.value === 'object') {
    doc = input.value;
  } else {
    doc = input;
  }

  const canonicalRes = canonicalOwnerInput(doc, { isolatedLoopback });

  // Raw wire owner input must already be the exact canonical encoding; never repair it.
  if (rawBytes !== null && !canonicalRes.bytes.equals(rawBytes)) {
    throw canonicalError('ownerInput raw wire bytes are not exact canonical encoding.');
  }

  if (typeof input === 'object' && !Buffer.isBuffer(input)) {
    if (input.sha256 && input.sha256 !== canonicalRes.sha256) {
      throw canonicalError('Supplied owner input wrapper sha256 does not match recomputed digest.');
    }
    if (input.bytes && !input.bytes.equals(canonicalRes.bytes)) {
      throw canonicalError('Supplied owner input wrapper bytes do not match canonical bytes.');
    }
  }

  return canonicalRes;
}

function unwrapAndValidateArtifact(art, expectedVersion, { isolatedLoopback = false } = {}) {
  if (art === null || art === undefined) {
    throw canonicalError(`${expectedVersion || 'Artifact'} is required.`);
  }

  let res;
  if (typeof art === 'string' || Buffer.isBuffer(art)) {
    res = parseRecoveryArtifact(art, { isolatedLoopback });
  } else if (typeof art === 'object') {
    if (typeof art.artifact === 'string' && typeof art.signature === 'string') {
      // Envelope form
      const parsedArt = parseRecoveryArtifact(art.artifact, { isolatedLoopback });
      const computedSha = sha256(parsedArt.bytes);
      if (art.sha256 && art.sha256 !== computedSha) {
        throw canonicalError('Supplied envelope sha256 does not match artifact bytes.');
      }
      res = parsedArt;
    } else {
      const val = (art.value && typeof art.value === 'object') ? art.value : art;
      if (expectedVersion && val && typeof val === 'object' && val.contract_version && val.contract_version !== expectedVersion) {
        throw canonicalError(`Artifact must be ${expectedVersion}.`);
      }
      res = canonicalRecoveryArtifact(val, { isolatedLoopback });
      if (art.sha256 && art.sha256 !== res.sha256) {
        throw canonicalError('Supplied artifact wrapper sha256 does not match recomputed digest.');
      }
      if (art.bytes && !art.bytes.equals(res.bytes)) {
        throw canonicalError('Supplied artifact wrapper bytes do not match canonical bytes.');
      }
    }
  } else {
    throw canonicalError('Artifact must be a string, Buffer, or object.');
  }

  if (expectedVersion && res.value.contract_version !== expectedVersion) {
    throw canonicalError(`Artifact must be ${expectedVersion}.`);
  }

  return res;
}

function assertAttestationBindsPair(attestation, pair, scopeLabel) {
  for (const key of B_KEYS) {
    if (attestation.value[key] !== pair.value[key]) {
      throw canonicalError(`${scopeLabel} attestation binding field '${key}' does not match pair.`);
    }
  }
  if (attestation.value.pair_sha256 !== pair.sha256) {
    throw canonicalError(`${scopeLabel} attestation pair_sha256 does not match pair digest.`);
  }
  if (attestation.value.challenge_nonce !== pair.value.nonce) {
    throw canonicalError(`${scopeLabel} attestation challenge_nonce does not match pair nonce.`);
  }
}

function assertAuthorizationBindsPrerequisites(auth, pair, attestation) {
  for (const key of B_KEYS) {
    if (auth.value[key] !== pair.value[key]) {
      throw canonicalError(`receipt authorization binding field '${key}' does not match pair.`);
    }
  }
  if (auth.value.pair_sha256 !== pair.sha256) {
    throw canonicalError('receipt authorization pair_sha256 does not match pair digest.');
  }
  if (auth.value.attestation_sha256 !== attestation.sha256) {
    throw canonicalError('receipt authorization attestation_sha256 does not match attestation digest.');
  }
  if (auth.value.expires_at_ms !== pair.value.expires_at_ms) {
    throw canonicalError('receipt authorization expires_at_ms must inherit exact pair deadline.');
  }
}

function validateRecoveryPairContext(pairInput, { ownerInput: ownerInputArg, nowMs = null, isolatedLoopback = false } = {}) {
  const pair = unwrapAndValidateArtifact(pairInput, 'bw07-recovery-pair-v1', { isolatedLoopback });
  const pairArtifact = pair.value;

  if (!ownerInputArg) {
    throw canonicalError('ownerInput is required for pair context validation.');
  }
  const ownerInput = unwrapAndValidateOwnerInput(ownerInputArg, { isolatedLoopback });

  if (pairArtifact.owner_input_sha256 !== ownerInput.sha256) {
    throw canonicalError('pair artifact owner_input_sha256 does not match approved owner input digest.');
  }

  const sharedFields = [
    'recovery_id',
    'recovery_root_id',
    'installation_id',
    'archive_sha256',
    'dla_root_sha256',
    'endpoint'
  ];
  for (const field of sharedFields) {
    if (pairArtifact[field] !== ownerInput.value[field]) {
      throw canonicalError(`pair artifact field '${field}' does not match approved owner input.`);
    }
  }

  const node = ownerInput.value.nodes.find(n => n.node_id === pairArtifact.node_id);
  if (!node) {
    throw canonicalError(`pair node_id '${pairArtifact.node_id}' is not in approved owner input.`);
  }

  if (pairArtifact.fresh_credential_id !== node.fresh_credential_id) {
    throw canonicalError('pair fresh_credential_id does not match approved owner input.');
  }
  if (pairArtifact.operation_id !== node.operation_id) {
    throw canonicalError('pair operation_id does not match approved owner input.');
  }

  if (pairArtifact.scopes.length !== node.scopes.length) {
    throw canonicalError('pair scopes count does not match approved node scopes.');
  }
  for (let i = 0; i < pairArtifact.scopes.length; i += 1) {
    if (canonicalBytes(pairArtifact.scopes[i]).compare(canonicalBytes(node.scopes[i])) !== 0) {
      throw canonicalError('pair scopes do not match approved node scopes.');
    }
  }

  if (nowMs !== null) {
    normalizeSafeInt(nowMs, 'nowMs', 0);
    if (nowMs < pairArtifact.issued_at_ms || nowMs >= pairArtifact.expires_at_ms) {
      throw canonicalError('pair artifact has expired or is premature.');
    }
  }

  return true;
}

function validateRecoveryAttestationContext(attestationInput, { pairArtifact: pairInput, isolatedLoopback = false } = {}) {
  if (!pairInput) {
    throw canonicalError('pairArtifact is required for attestation context validation.');
  }
  const attestation = unwrapAndValidateArtifact(attestationInput, 'bw07-recovery-attestation-v1', { isolatedLoopback });
  const pair = unwrapAndValidateArtifact(pairInput, 'bw07-recovery-pair-v1', { isolatedLoopback });
  const attestationArtifact = attestation.value;
  const pairArtifact = pair.value;

  for (const key of B_KEYS) {
    if (attestationArtifact[key] !== pairArtifact[key]) {
      throw canonicalError(`attestation binding field '${key}' does not match pair.`);
    }
  }

  if (attestationArtifact.pair_sha256 !== pair.sha256) {
    throw canonicalError('attestation pair_sha256 does not match pair artifact digest.');
  }
  if (attestationArtifact.challenge_nonce !== pairArtifact.nonce) {
    throw canonicalError('attestation challenge_nonce does not match pair nonce.');
  }

  if (attestationArtifact.active_assignments.length !== pairArtifact.scopes.length) {
    throw canonicalError('attestation active_assignments count does not match approved pair scopes count.');
  }
  const approvedScopeKeys = new Set(pairArtifact.scopes.map(s => `${s.terrarium_id}\0${s.label}`));
  for (const assignment of attestationArtifact.active_assignments) {
    const key = `${assignment.pointer.terrarium_id}\0${assignment.pointer.label}`;
    if (!approvedScopeKeys.has(key)) {
      throw canonicalError(`attestation contains active assignment scope '${key}' not in approved pair scopes.`);
    }
  }

  if (attestationArtifact.max_known_fences.length !== pairArtifact.scopes.length) {
    throw canonicalError('attestation max_known_fences count does not match approved pair scopes count.');
  }
  const fenceScopeKeys = new Set(attestationArtifact.max_known_fences.map(f => `${f.terrarium_id}\0${f.label}`));
  for (const s of pairArtifact.scopes) {
    const key = `${s.terrarium_id}\0${s.label}`;
    if (!fenceScopeKeys.has(key)) {
      throw canonicalError(`attestation max_known_fences missing approved scope '${key}'.`);
    }
  }

  return true;
}

function validateRecoveryAuthorizationContext(authInput, { pairArtifact: pairInput, attestationArtifact: attestationInput, nowMs = null, isolatedLoopback = false } = {}) {
  if (!pairInput) {
    throw canonicalError('pairArtifact is required for authorization context validation.');
  }
  if (!attestationInput) {
    throw canonicalError('attestationArtifact is required for authorization context validation.');
  }
  const auth = unwrapAndValidateArtifact(authInput, 'bw07-recovery-authorization-v1', { isolatedLoopback });
  const pair = unwrapAndValidateArtifact(pairInput, 'bw07-recovery-pair-v1', { isolatedLoopback });
  const attestation = unwrapAndValidateArtifact(attestationInput, 'bw07-recovery-attestation-v1', { isolatedLoopback });
  const authArtifact = auth.value;
  const pairArtifact = pair.value;
  const attestationArtifact = attestation.value;

  for (const key of B_KEYS) {
    if (authArtifact[key] !== pairArtifact[key]) {
      throw canonicalError(`authorization binding field '${key}' does not match pair.`);
    }
  }

  if (authArtifact.pair_sha256 !== pair.sha256) {
    throw canonicalError('authorization pair_sha256 does not match pair artifact digest.');
  }
  if (authArtifact.attestation_sha256 !== attestation.sha256) {
    throw canonicalError('authorization attestation_sha256 does not match attestation digest.');
  }
  if (authArtifact.expires_at_ms !== pairArtifact.expires_at_ms) {
    throw canonicalError('authorization expires_at_ms must inherit exact pair deadline.');
  }

  assertAttestationBindsPair(attestation, pair, 'authorization');
  // An attested active scope must belong to the approved pair scope set (no extra scope copied to old_assignments).
  const approvedActiveKeys = new Set(pairArtifact.scopes.map(s => `${s.terrarium_id}\0${s.label}`));
  for (const activeObs of attestationArtifact.active_assignments) {
    const key = `${activeObs.pointer.terrarium_id}\0${activeObs.pointer.label}`;
    if (!approvedActiveKeys.has(key)) {
      throw canonicalError(`authorization attestation contains active assignment scope '${key}' not in approved pair scopes.`);
    }
  }

  if (nowMs !== null) {
    normalizeSafeInt(nowMs, 'nowMs', 0);
    if (nowMs >= authArtifact.expires_at_ms) {
      throw canonicalError('authorization first publication deadline has expired.');
    }
  }

  // Old pointers exactly attested
  if (authArtifact.old_assignments.length !== attestationArtifact.active_assignments.length) {
    throw canonicalError('authorization old_assignments count does not match attested active assignments count.');
  }
  for (let i = 0; i < authArtifact.old_assignments.length; i += 1) {
    if (canonicalBytes(authArtifact.old_assignments[i]).compare(canonicalBytes(attestationArtifact.active_assignments[i].pointer)) !== 0) {
      throw canonicalError('authorization old_assignments does not match attested active assignments.');
    }
  }

  // Historical seals preserved
  if (authArtifact.historical_seals.length !== attestationArtifact.historical_seals.length) {
    throw canonicalError('authorization historical_seals count does not match attested historical seals count.');
  }
  for (let i = 0; i < authArtifact.historical_seals.length; i += 1) {
    if (canonicalBytes(authArtifact.historical_seals[i]).compare(canonicalBytes(attestationArtifact.historical_seals[i])) !== 0) {
      throw canonicalError('authorization historical_seals does not match attested historical seals.');
    }
  }

  // New assignments complete map
  if (authArtifact.new_assignments.length !== pairArtifact.scopes.length) {
    throw canonicalError('authorization new_assignments count does not match approved pair scopes count.');
  }

  const approvedScopeMap = new Map(pairArtifact.scopes.map(s => [`${s.terrarium_id}\0${s.label}`, s]));
  const piKnownFenceMap = new Map(attestationArtifact.max_known_fences.map(f => [`${f.terrarium_id}\0${f.label}`, f.max_known_fence]));
  const oldFenceMap = new Map(authArtifact.old_assignments.map(p => [`${p.terrarium_id}\0${p.label}`, p.fence]));
  const oldGenIds = new Set([
    ...authArtifact.old_assignments.map(p => p.generation_id),
    ...authArtifact.historical_seals.map(s => s.pointer.generation_id)
  ]);
  const newGenIds = new Set();

  for (const p of authArtifact.new_assignments) {
    const key = `${p.terrarium_id}\0${p.label}`;
    const approvedQ = approvedScopeMap.get(key);
    if (!approvedQ) {
      throw canonicalError(`new_assignment scope '${key}' is not an approved scope.`);
    }
    const piKnownFence = piKnownFenceMap.get(key);
    if (piKnownFence === undefined) {
      throw canonicalError(`new_assignment scope '${key}' missing attested max known fence.`);
    }
    if (p.fence <= approvedQ.max_archived_fence) {
      throw canonicalError(`new_assignment fence ${p.fence} must be strictly greater than archived max fence ${approvedQ.max_archived_fence}.`);
    }
    if (p.fence <= piKnownFence) {
      throw canonicalError(`new_assignment fence ${p.fence} must be strictly greater than Pi-known max fence ${piKnownFence}.`);
    }
    const oldFence = oldFenceMap.get(key);
    if (oldFence !== undefined && p.fence <= oldFence) {
      throw canonicalError(`new_assignment fence ${p.fence} must be strictly greater than old active fence ${oldFence}.`);
    }

    if (oldGenIds.has(p.generation_id)) {
      throw canonicalError(`new_assignment generation_id '${p.generation_id}' must be completely fresh.`);
    }
    if (newGenIds.has(p.generation_id)) {
      throw canonicalError(`Duplicate generation_id '${p.generation_id}' in new_assignments.`);
    }
    newGenIds.add(p.generation_id);

    // Revisions must reuse exact approved revision IDs, bytes, and hash
    if (p.config_revision.id !== approvedQ.config_revision.id ||
        p.config_revision.sha256 !== approvedQ.config_revision.sha256 ||
        p.config_revision.payload_hex !== approvedQ.config_revision.payload_hex) {
      throw canonicalError(`new_assignment scope '${key}' config_revision does not match approved Q specification.`);
    }
    if (p.calibration_revision.id !== approvedQ.calibration_revision.id ||
        p.calibration_revision.sha256 !== approvedQ.calibration_revision.sha256 ||
        p.calibration_revision.payload_hex !== approvedQ.calibration_revision.payload_hex) {
      throw canonicalError(`new_assignment scope '${key}' calibration_revision does not match approved Q specification.`);
    }
  }

  return true;
}

function verifyReceiptOldSeals(receiptArtifact, attestationArtifact) {
  const expectedOldSealsCount = attestationArtifact.historical_seals.length + attestationArtifact.active_assignments.length;
  if (receiptArtifact.old_seals.length !== expectedOldSealsCount) {
    throw canonicalError(`receipt old_seals count (${receiptArtifact.old_seals.length}) must exactly equal historical seals (${attestationArtifact.historical_seals.length}) plus active closing seals (${attestationArtifact.active_assignments.length}).`);
  }

  for (const histSeal of attestationArtifact.historical_seals) {
    const match = receiptArtifact.old_seals.find(
      s => s.pointer.producer_id === histSeal.pointer.producer_id && s.pointer.generation_id === histSeal.pointer.generation_id
    );
    if (!match) {
      throw canonicalError('receipt old_seals missing immutable historical seal.');
    }
    if (match.final_sequence !== histSeal.final_sequence) {
      throw canonicalError('receipt old_seals modified immutable historical seal final sequence.');
    }
    if (canonicalBytes(match.pointer).compare(canonicalBytes(histSeal.pointer)) !== 0) {
      throw canonicalError('receipt old_seals modified immutable historical seal pointer.');
    }
  }

  for (const activeObs of attestationArtifact.active_assignments) {
    const match = receiptArtifact.old_seals.find(
      s => s.pointer.producer_id === activeObs.pointer.producer_id && s.pointer.generation_id === activeObs.pointer.generation_id
    );
    if (!match) {
      throw canonicalError('receipt old_seals missing active-generation closing seal.');
    }
    if (match.final_sequence < activeObs.counter_at_attestation) {
      throw canonicalError(`closing seal sequence ${match.final_sequence} must be >= attested counter ${activeObs.counter_at_attestation}.`);
    }
    if (canonicalBytes(match.pointer).compare(canonicalBytes(activeObs.pointer)) !== 0) {
      throw canonicalError('closing seal pointer does not match attested active pointer.');
    }
  }
}

function verifyReceiptSwitchDigests(receiptArtifact, pair, auth, switchDigests, isolatedLoopback) {
  const computedSwitchDigests = recoverySwitchDigests({
    B: {
      recovery_id: receiptArtifact.recovery_id,
      recovery_root_id: receiptArtifact.recovery_root_id,
      installation_id: receiptArtifact.installation_id,
      archive_sha256: receiptArtifact.archive_sha256,
      dla_root_sha256: receiptArtifact.dla_root_sha256,
      owner_input_sha256: receiptArtifact.owner_input_sha256,
      endpoint: receiptArtifact.endpoint,
      node_id: receiptArtifact.node_id,
      fresh_credential_id: receiptArtifact.fresh_credential_id,
      operation_id: receiptArtifact.operation_id
    },
    node_id: receiptArtifact.node_id,
    assignments: receiptArtifact.new_assignments,
    new_assignments: receiptArtifact.new_assignments,
    pair_sha256: pair.sha256,
    authorization_sha256: auth.sha256,
    old_seals: receiptArtifact.old_seals,
    local_sample_high_water: receiptArtifact.local_sample_high_water,
    isolatedLoopback
  });

  if (receiptArtifact.active_map_sha256 !== computedSwitchDigests.active_map.sha256) {
    throw canonicalError('receipt active_map_sha256 does not match computed switch digest.');
  }
  if (receiptArtifact.transport_binding_sha256 !== computedSwitchDigests.transport_binding.sha256) {
    throw canonicalError('receipt transport_binding_sha256 does not match computed switch digest.');
  }
  if (receiptArtifact.switch_record_sha256 !== computedSwitchDigests.switch_record.sha256) {
    throw canonicalError('receipt switch_record_sha256 does not match computed switch digest.');
  }

  if (switchDigests) {
    if (switchDigests.active_map && switchDigests.active_map.sha256 !== computedSwitchDigests.active_map.sha256) {
      throw canonicalError('caller switchDigests active_map mismatch.');
    }
    if (switchDigests.transport_binding && switchDigests.transport_binding.sha256 !== computedSwitchDigests.transport_binding.sha256) {
      throw canonicalError('caller switchDigests transport_binding mismatch.');
    }
    if (switchDigests.switch_record && switchDigests.switch_record.sha256 !== computedSwitchDigests.switch_record.sha256) {
      throw canonicalError('caller switchDigests switch_record mismatch.');
    }
  }
}

function validateRecoveryReceiptContext(receiptInput, { pairArtifact: pairInput, attestationArtifact: attestationInput, authArtifact: authInput, switchDigests = null, isolatedLoopback = false } = {}) {
  if (!pairInput) {
    throw canonicalError('pairArtifact is required for receipt context validation.');
  }
  if (!attestationInput) {
    throw canonicalError('attestationArtifact is required for receipt context validation.');
  }
  if (!authInput) {
    throw canonicalError('authArtifact is required for receipt context validation.');
  }
  const receipt = unwrapAndValidateArtifact(receiptInput, 'bw07-recovery-activation-receipt-v1', { isolatedLoopback });
  const pair = unwrapAndValidateArtifact(pairInput, 'bw07-recovery-pair-v1', { isolatedLoopback });
  const attestation = unwrapAndValidateArtifact(attestationInput, 'bw07-recovery-attestation-v1', { isolatedLoopback });
  const auth = unwrapAndValidateArtifact(authInput, 'bw07-recovery-authorization-v1', { isolatedLoopback });
  const receiptArtifact = receipt.value;
  const pairArtifact = pair.value;
  const attestationArtifact = attestation.value;
  const authArtifact = auth.value;

  for (const key of B_KEYS) {
    if (receiptArtifact[key] !== pairArtifact[key]) {
      throw canonicalError(`receipt binding field '${key}' does not match pair.`);
    }
  }

  if (receiptArtifact.pair_sha256 !== pair.sha256) {
    throw canonicalError('receipt pair_sha256 does not match pair digest.');
  }
  if (receiptArtifact.attestation_sha256 !== attestation.sha256) {
    throw canonicalError('receipt attestation_sha256 does not match attestation digest.');
  }
  if (receiptArtifact.authorization_sha256 !== auth.sha256) {
    throw canonicalError('receipt authorization_sha256 does not match authorization digest.');
  }

  assertAttestationBindsPair(attestation, pair, 'receipt');
  assertAuthorizationBindsPrerequisites(auth, pair, attestation);
  // Enforce the complete authorization semantics (approved revisions, fresh generations, higher fences)
  // and its internal attested-scope coverage, not just predecessor hashes.
  validateRecoveryAuthorizationContext(auth, { pairArtifact: pair, attestationArtifact: attestation, isolatedLoopback });

  // New assignments match authorized new_assignments
  if (receiptArtifact.new_assignments.length !== authArtifact.new_assignments.length) {
    throw canonicalError('receipt new_assignments length does not match authorized new_assignments.');
  }
  for (let i = 0; i < receiptArtifact.new_assignments.length; i += 1) {
    if (canonicalBytes(receiptArtifact.new_assignments[i]).compare(canonicalBytes(authArtifact.new_assignments[i])) !== 0) {
      throw canonicalError('receipt new_assignments does not match authorized new_assignments.');
    }
  }

  verifyReceiptOldSeals(receiptArtifact, attestationArtifact);
  verifyReceiptSwitchDigests(receiptArtifact, pair, auth, switchDigests, isolatedLoopback);

  return true;
}

function validateRecoveryActivationAckContext(ackInput, { authArtifact: authInput, receiptArtifact: receiptInput, isolatedLoopback = false } = {}) {
  if (!authInput) throw canonicalError('authArtifact is required for activation ACK context validation.');
  if (!receiptInput) throw canonicalError('receiptArtifact is required for activation ACK context validation.');
  const ack = unwrapAndValidateArtifact(ackInput, 'bw07-recovery-activation-ack-v1', { isolatedLoopback });
  const auth = unwrapAndValidateArtifact(authInput, 'bw07-recovery-authorization-v1', { isolatedLoopback });
  const receipt = unwrapAndValidateArtifact(receiptInput, 'bw07-recovery-activation-receipt-v1', { isolatedLoopback });

  for (const key of B_KEYS) {
    if (ack.value[key] !== receipt.value[key]) {
      throw canonicalError(`activation ACK binding field '${key}' does not match receipt.`);
    }
  }

  if (ack.value.authorization_sha256 !== auth.sha256) {
    throw canonicalError('activation ACK authorization_sha256 does not match authorization digest.');
  }
  if (ack.value.receipt_sha256 !== receipt.sha256) {
    throw canonicalError('activation ACK receipt_sha256 does not match receipt digest.');
  }
  if (ack.value.active_map_sha256 !== receipt.value.active_map_sha256) {
    throw canonicalError('activation ACK active_map_sha256 does not match receipt active_map_sha256.');
  }
  if (ack.value.transport_binding_sha256 !== receipt.value.transport_binding_sha256) {
    throw canonicalError('activation ACK transport_binding_sha256 does not match receipt transport_binding_sha256.');
  }

  // The authorization actually used must be the one embedded in the receipt, not merely rehashed.
  for (const key of B_KEYS) {
    if (auth.value[key] !== receipt.value[key]) {
      throw canonicalError(`activation ACK authorization binding field '${key}' does not match receipt.`);
    }
  }
  if (auth.value.pair_sha256 !== receipt.value.pair_sha256) {
    throw canonicalError('activation ACK authorization pair_sha256 does not match receipt.');
  }
  if (auth.value.attestation_sha256 !== receipt.value.attestation_sha256) {
    throw canonicalError('activation ACK authorization attestation_sha256 does not match receipt.');
  }

  return true;
}

function validateRecoveryReplayRequestContext(reqInput, { receiptArtifact: receiptInput, isolatedLoopback = false } = {}) {
  if (!receiptInput) throw canonicalError('receiptArtifact is required for replay request context validation.');
  const req = unwrapAndValidateArtifact(reqInput, 'bw07-recovery-replay-request-v1', { isolatedLoopback });
  const receipt = unwrapAndValidateArtifact(receiptInput, 'bw07-recovery-activation-receipt-v1', { isolatedLoopback });

  for (const key of B_KEYS) {
    if (req.value[key] !== receipt.value[key]) {
      throw canonicalError(`replay request binding field '${key}' does not match receipt.`);
    }
  }

  if (req.value.receipt_sha256 !== receipt.sha256) {
    throw canonicalError('replay request receipt_sha256 does not match receipt digest.');
  }

  return true;
}

function validateRecoveryReplayAckContext(ackInput, { reqArtifact: reqInput, receiptArtifact: receiptInput, requestEnvelope = null, isolatedLoopback = false } = {}) {
  if (!reqInput) throw canonicalError('reqArtifact is required for replay ACK context validation.');
  if (!receiptInput) throw canonicalError('receiptArtifact is required for replay ACK context validation.');
  const ack = unwrapAndValidateArtifact(ackInput, 'bw07-recovery-replay-ack-v1', { isolatedLoopback });
  const req = unwrapAndValidateArtifact(reqInput, 'bw07-recovery-replay-request-v1', { isolatedLoopback });
  const receipt = unwrapAndValidateArtifact(receiptInput, 'bw07-recovery-activation-receipt-v1', { isolatedLoopback });

  if (requestEnvelope === null || requestEnvelope === undefined) {
    throw canonicalError('requestEnvelope actual signed bytes are required for replay ACK context validation.');
  }
  let envelopeInput = requestEnvelope;
  let envelopeBytes;
  if (Buffer.isBuffer(requestEnvelope)) {
    envelopeBytes = requestEnvelope;
    envelopeInput = requestEnvelope;
  } else if (typeof requestEnvelope === 'string') {
    envelopeBytes = Buffer.from(requestEnvelope, 'utf8');
    envelopeInput = envelopeBytes;
  } else if (typeof requestEnvelope === 'object' && !Array.isArray(requestEnvelope)) {
    if (Buffer.isBuffer(requestEnvelope.bytes)) {
      envelopeBytes = requestEnvelope.bytes;
      envelopeInput = envelopeBytes;
    } else if (Buffer.isBuffer(requestEnvelope.raw)) {
      envelopeBytes = requestEnvelope.raw;
      envelopeInput = envelopeBytes;
    } else if (requestEnvelope.value && typeof requestEnvelope.value === 'object') {
      envelopeInput = requestEnvelope.value;
      envelopeBytes = canonicalBytes(requestEnvelope.value);
    }
  }
  if (!envelopeBytes) {
    throw canonicalError('requestEnvelope actual signed bytes are required for replay ACK context validation.');
  }

  const transmitted = parseRecoveryEnvelope(envelopeInput, { isolatedLoopback });
  if (transmitted.artifact.sha256 !== req.sha256) {
    throw canonicalError('requestEnvelope does not contain the replay request artifact.');
  }
  const transmittedSha = sha256(envelopeBytes);

  for (const key of B_KEYS) {
    if (ack.value[key] !== receipt.value[key]) {
      throw canonicalError(`replay ACK binding field '${key}' does not match receipt.`);
    }
    if (req.value[key] !== receipt.value[key]) {
      throw canonicalError(`replay request binding field '${key}' does not match receipt.`);
    }
  }

  if (ack.value.request_sha256 !== transmittedSha) {
    throw canonicalError('replay ACK request_sha256 does not match SHA256(W) transmitted request envelope.');
  }
  if (ack.value.receipt_sha256 !== receipt.sha256) {
    throw canonicalError('replay ACK receipt_sha256 does not match receipt digest.');
  }
  if (ack.value.nonce !== req.value.nonce) {
    throw canonicalError('replay ACK nonce does not echo the replay request attempt nonce.');
  }
  if (ack.value.cursor_before !== req.value.cursor_before) {
    throw canonicalError('replay ACK cursor_before does not match request cursor_before.');
  }
  if (ack.value.cursor_after !== req.value.cursor_after) {
    throw canonicalError('replay ACK cursor_after does not match request cursor_after.');
  }

  return true;
}

module.exports = {
  canonicalOwnerInput,
  unwrapAndValidateOwnerInput,
  unwrapAndValidateArtifact,
  validateRecoveryPairContext,
  validateRecoveryAttestationContext,
  validateRecoveryAuthorizationContext,
  validateRecoveryReceiptContext,
  validateRecoveryActivationAckContext,
  validateRecoveryReplayRequestContext,
  validateRecoveryReplayAckContext
};
