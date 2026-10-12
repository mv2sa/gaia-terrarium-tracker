'use strict';

// Recovery replay plane bounds. These mirror docs/features/blue-whale-bw07-recovery-protocol.md §8
// and lib/sensor-recovery-canonical-constants.js exactly; they are re-declared here only so the
// runtime owns its own admission limits and does not widen the protocol module's surface.
const REPLAY_NONCE_RETENTION_MS = 30000;
const REPLAY_MAX_SKEW_MS = 30000;

module.exports = {
  RECOVERY_NONCE_RETENTION_MS: REPLAY_NONCE_RETENTION_MS,
  RECOVERY_REPLAY_MAX_SKEW_MS: REPLAY_MAX_SKEW_MS
};
