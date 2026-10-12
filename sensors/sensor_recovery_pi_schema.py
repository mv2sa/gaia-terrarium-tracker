"""Database schema and initialization for BW-07 Raspberry Pi recovery."""

from __future__ import annotations

import sqlite3

RECOVERY_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS sensor_recovery_state (
    operation_id TEXT PRIMARY KEY,
    recovery_id TEXT NOT NULL,
    recovery_root_id TEXT NOT NULL,
    installation_id TEXT NOT NULL,
    endpoint TEXT NOT NULL,
    node_id TEXT NOT NULL,
    fresh_credential_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('attested', 'switched', 'activated', 'completed')),
    pair_sha256 TEXT NOT NULL,
    attestation_sha256 TEXT NOT NULL,
    authorization_sha256 TEXT NOT NULL,
    receipt_sha256 TEXT NOT NULL,
    receipt_bytes BLOB NOT NULL,
    active_map_sha256 TEXT NOT NULL,
    transport_binding_sha256 TEXT NOT NULL,
    switch_record_sha256 TEXT NOT NULL,
    local_sample_high_water INTEGER NOT NULL CHECK(local_sample_high_water >= 0),
    switched_at_ms INTEGER NOT NULL CHECK(switched_at_ms >= 0),
    activation_ack_bytes BLOB,
    created_at_ms INTEGER NOT NULL CHECK(created_at_ms >= 0),
    updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms >= 0),
    archive_sha256 TEXT NOT NULL DEFAULT '',
    dla_root_sha256 TEXT NOT NULL DEFAULT '',
    owner_input_sha256 TEXT NOT NULL DEFAULT '',
    attestation_envelope_bytes BLOB
);

CREATE TRIGGER IF NOT EXISTS sensor_recovery_state_no_delete
BEFORE DELETE ON sensor_recovery_state
BEGIN
    SELECT RAISE(ABORT, 'sensor_recovery_state is immutable');
END;

CREATE TRIGGER IF NOT EXISTS sensor_recovery_state_identity
BEFORE UPDATE ON sensor_recovery_state
WHEN NEW.operation_id <> OLD.operation_id
  OR NEW.recovery_id <> OLD.recovery_id
  OR NEW.recovery_root_id <> OLD.recovery_root_id
  OR NEW.installation_id <> OLD.installation_id
  OR NEW.endpoint <> OLD.endpoint
  OR NEW.node_id <> OLD.node_id
  OR NEW.fresh_credential_id <> OLD.fresh_credential_id
  OR NEW.pair_sha256 <> OLD.pair_sha256
  OR NEW.attestation_sha256 <> OLD.attestation_sha256
  OR NEW.created_at_ms <> OLD.created_at_ms
  OR (OLD.state IN ('switched', 'activated', 'completed') AND (
      NEW.authorization_sha256 <> OLD.authorization_sha256
      OR NEW.receipt_sha256 <> OLD.receipt_sha256
      OR NEW.receipt_bytes <> OLD.receipt_bytes
      OR NEW.active_map_sha256 <> OLD.active_map_sha256
      OR NEW.transport_binding_sha256 <> OLD.transport_binding_sha256
      OR NEW.switch_record_sha256 <> OLD.switch_record_sha256
      OR NEW.local_sample_high_water <> OLD.local_sample_high_water
      OR NEW.switched_at_ms <> OLD.switched_at_ms
  ))
BEGIN
    SELECT RAISE(ABORT, 'sensor_recovery_state identity fields are immutable');
END;

CREATE TRIGGER IF NOT EXISTS sensor_recovery_state_forward_only
BEFORE UPDATE OF state ON sensor_recovery_state
WHEN NOT (
    (OLD.state = 'attested' AND NEW.state = 'switched') OR
    (OLD.state = 'switched' AND NEW.state = 'activated') OR
    (OLD.state = 'activated' AND NEW.state = 'completed') OR
    (OLD.state = NEW.state)
)
BEGIN
    SELECT RAISE(ABORT, 'sensor_recovery_state transition must be forward-only');
END;

CREATE TABLE IF NOT EXISTS sensor_recovery_replay_state (
    operation_id TEXT NOT NULL,
    producer_id TEXT NOT NULL,
    generation_id TEXT NOT NULL,
    terrarium_id TEXT NOT NULL,
    label TEXT NOT NULL,
    fence INTEGER NOT NULL CHECK(fence > 0),
    final_sequence INTEGER NOT NULL CHECK(final_sequence >= 0),
    cursor INTEGER NOT NULL CHECK(cursor >= 0),
    status TEXT NOT NULL CHECK(status IN ('in_progress', 'completed')),
    pending_batch_id TEXT,
    pending_batch_bytes BLOB,
    pending_w_bytes BLOB,
    pending_nonce TEXT,
    pending_sent_at_ms INTEGER,
    pending_cursor_before INTEGER,
    pending_cursor_after INTEGER,
    updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms >= 0),
    PRIMARY KEY (operation_id, producer_id, generation_id),
    FOREIGN KEY (operation_id) REFERENCES sensor_recovery_state(operation_id)
);

CREATE TRIGGER IF NOT EXISTS sensor_recovery_replay_state_no_delete
BEFORE DELETE ON sensor_recovery_replay_state
BEGIN
    SELECT RAISE(ABORT, 'sensor_recovery_replay_state is immutable');
END;
"""


def init_recovery_schema(database: sqlite3.Connection) -> None:
    """Initialize the recovery authority tables and triggers."""
    database.execute("PRAGMA foreign_keys = ON")
    database.executescript(RECOVERY_SCHEMA_SQL)
