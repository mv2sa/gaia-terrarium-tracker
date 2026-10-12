'use strict';

const { ERROR_CODES, createR1Error } = require('./errors');
const { RECOVERY_NONCE_RETENTION_MS } = require('./replay-constants');

// Durable, credential-scoped nonce consumption for the isolated recovery replay plane.
//
// The protocol requires that an authenticated request consume its nonce durably BEFORE any semantic
// rejection, so a hostile body cannot be replayed against a different decision. This is a compact
// recovery-local port of the shared production nonce claim: the same
// (credential_id, nonce) primary key and the same 30-second retention horizon, but scoped strictly
// to R1 so it never reaches into production authority state.
function consumeRecoveryReplayNonce(r1, {
  credentialId,
  nodeId,
  nonce,
  timestampSeconds,
  now = Date.now
}) {
  if (!r1 || typeof r1.prepare !== 'function') {
    throw createR1Error(ERROR_CODES.R1_REPLAY_REJECTED, 'Database handle must be provided to consumeRecoveryReplayNonce.', 400);
  }
  if (typeof credentialId !== 'string' || !credentialId || typeof nodeId !== 'string' || !nodeId) {
    throw createR1Error(ERROR_CODES.R1_REPLAY_REJECTED, 'Recovery replay nonce credential is invalid.', 400);
  }
  if (typeof nonce !== 'string' || !/^[0-9a-f]{64}$/.test(nonce)) {
    throw createR1Error(ERROR_CODES.R1_REPLAY_REJECTED, 'Recovery replay nonce is invalid.', 400);
  }

  const ts = typeof now === 'function' ? now() : Number(now);
  if (!Number.isSafeInteger(ts) || ts < 0) {
    throw createR1Error(ERROR_CODES.R1_REPLAY_REJECTED, 'Recovery replay nonce clock is invalid.', 500);
  }
  const requestTimestampMs = Number.isSafeInteger(timestampSeconds) && timestampSeconds >= 0
    ? timestampSeconds * 1000
    : ts;

  const expiresAtMs = Math.max(requestTimestampMs + RECOVERY_NONCE_RETENTION_MS, ts + RECOVERY_NONCE_RETENTION_MS);

  // Expired rows are pruned first, exactly like the production claim, so retention is bounded.
  r1.prepare('DELETE FROM sensor_credential_nonces WHERE expires_at_ms < ?').run(ts);
  try {
    r1.prepare(
      'INSERT INTO sensor_credential_nonces (credential_id, nonce, expires_at_ms) VALUES (?, ?, ?)'
    ).run(credentialId, nonce, expiresAtMs);
  } catch (error) {
    if (error && (error.code === 'SQLITE_CONSTRAINT_PRIMARYKEY' || error.code === 'SQLITE_CONSTRAINT_UNIQUE')) {
      throw createR1Error(ERROR_CODES.R1_REPLAY_REJECTED, 'Recovery replay nonce has already been used.', 409);
    }
    throw error;
  }
  return { credentialId, nodeId, nonce, expiresAtMs };
}

module.exports = {
  consumeRecoveryReplayNonce
};
