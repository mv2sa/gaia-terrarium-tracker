'use strict';

const { CONTROL_ARTIFACT_MAX_BYTES } = require('./sensor-recovery-canonical-types');

const ARTIFACT_VERSIONS = Object.freeze([
  'bw07-recovery-pair-v1',
  'bw07-recovery-attestation-v1',
  'bw07-recovery-authorization-v1',
  'bw07-recovery-activation-receipt-v1',
  'bw07-recovery-activation-ack-v1',
  'bw07-recovery-replay-request-v1',
  'bw07-recovery-replay-ack-v1'
]);

const ARTIFACT_SUFFIX_KEYS = Object.freeze({
  'bw07-recovery-pair-v1': ['state', 'nonce', 'issued_at_ms', 'expires_at_ms', 'scopes'],
  'bw07-recovery-attestation-v1': ['state', 'nonce', 'pair_sha256', 'challenge_nonce', 'active_assignments', 'historical_seals', 'max_known_fences', 'local_sample_high_water'],
  'bw07-recovery-authorization-v1': ['state', 'nonce', 'pair_sha256', 'attestation_sha256', 'issued_at_ms', 'expires_at_ms', 'old_assignments', 'new_assignments', 'historical_seals'],
  'bw07-recovery-activation-receipt-v1': ['state', 'nonce', 'pair_sha256', 'attestation_sha256', 'authorization_sha256', 'old_seals', 'new_assignments', 'active_map_sha256', 'transport_binding_sha256', 'local_sample_high_water', 'switch_record_sha256'],
  'bw07-recovery-activation-ack-v1': ['state', 'nonce', 'authorization_sha256', 'receipt_sha256', 'active_map_sha256', 'transport_binding_sha256'],
  'bw07-recovery-replay-request-v1': ['state', 'nonce', 'sent_at_ms', 'receipt_sha256', 'cursor_before', 'cursor_after', 'batch_hex'],
  'bw07-recovery-replay-ack-v1': ['state', 'nonce', 'request_sha256', 'receipt_sha256', 'cursor_before', 'cursor_after', 'batch_id', 'batch_body_sha256', 'ack_body_hex']
});

const RECOVERY_REPLAY_ROUTE = '/api/node/r1/recovery-replay';
const REPLAY_REQUEST_ENVELOPE_MAX_BYTES = 2097152 + 16384; // 2 MiB + 16 KiB
const REPLAY_RESPONSE_ENVELOPE_MAX_BYTES = 16384; // 16 KiB
const REPLAY_BATCH_MAX_BYTES = 1048576; // 1 MiB
const REPLAY_ACK_MAX_BYTES = 4096; // 4 KiB
const REPLAY_BATCH_MAX_EVENTS = 256;

const ENVELOPE_MAX_BYTES_BY_VERSION = Object.freeze({
  'bw07-recovery-pair-v1': CONTROL_ARTIFACT_MAX_BYTES,
  'bw07-recovery-attestation-v1': CONTROL_ARTIFACT_MAX_BYTES,
  'bw07-recovery-authorization-v1': CONTROL_ARTIFACT_MAX_BYTES,
  'bw07-recovery-activation-receipt-v1': CONTROL_ARTIFACT_MAX_BYTES,
  'bw07-recovery-activation-ack-v1': CONTROL_ARTIFACT_MAX_BYTES,
  'bw07-recovery-replay-request-v1': REPLAY_REQUEST_ENVELOPE_MAX_BYTES,
  'bw07-recovery-replay-ack-v1': REPLAY_RESPONSE_ENVELOPE_MAX_BYTES
});

module.exports = {
  ARTIFACT_VERSIONS,
  ARTIFACT_SUFFIX_KEYS,
  RECOVERY_REPLAY_ROUTE,
  REPLAY_REQUEST_ENVELOPE_MAX_BYTES,
  REPLAY_RESPONSE_ENVELOPE_MAX_BYTES,
  REPLAY_BATCH_MAX_BYTES,
  REPLAY_ACK_MAX_BYTES,
  REPLAY_BATCH_MAX_EVENTS,
  ENVELOPE_MAX_BYTES_BY_VERSION
};
