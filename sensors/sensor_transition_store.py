"""SQLite authority for the local PR5b configuration-transition lifecycle."""

import hashlib
import json
import time
from dataclasses import dataclass
from contextlib import contextmanager

try:
    from . import sensor_assignment_v3 as v3
except ImportError:
    import sensor_assignment_v3 as v3

STATES = ("fetched", "staged", "acknowledged", "switched", "committed", "blocked")


@dataclass(frozen=True)
class PendingTransition:
    operation_id: str
    state: str
_ORDER = {name: index for index, name in enumerate(STATES[:-1])}
_ASSIGNMENT_COLUMNS = (
    "terrarium_id",
    "label",
    "producer_id",
    "generation_id",
    "fence",
    "config_revision_id",
    "config_revision_sha256",
    "calibration_revision_id",
    "calibration_revision_sha256",
    "config_hex",
    "calibration_hex",
)

SCHEMA = """
CREATE TABLE IF NOT EXISTS sensor_config_transition_operations (
 operation_id TEXT PRIMARY KEY, node_id TEXT NOT NULL, state TEXT NOT NULL
  CHECK(state IN ('fetched','staged','acknowledged','switched','committed','blocked')),
 operation_bytes BLOB NOT NULL, operation_sha256 TEXT NOT NULL,
 publication_bytes BLOB NOT NULL, publication_sha256 TEXT NOT NULL,
 publication_signature BLOB NOT NULL, pinned_signer TEXT NOT NULL,
 request_sha256 TEXT NOT NULL, operation_set_sha256 TEXT NOT NULL,
 created_at INTEGER NOT NULL, published_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sensor_config_transition_events (
 operation_id TEXT NOT NULL, ordinal INTEGER NOT NULL, state TEXT NOT NULL
  CHECK(state IN ('fetched','staged','acknowledged','switched','committed','blocked')),
 recorded_at INTEGER NOT NULL, evidence_bytes BLOB NOT NULL, evidence_sha256 TEXT NOT NULL,
 PRIMARY KEY(operation_id,ordinal), FOREIGN KEY(operation_id) REFERENCES sensor_config_transition_operations
);
CREATE TABLE IF NOT EXISTS sensor_config_transition_artifacts (
 operation_id TEXT NOT NULL, artifact_kind TEXT NOT NULL, artifact_bytes BLOB NOT NULL,
 artifact_sha256 TEXT NOT NULL, artifact_signature BLOB NOT NULL, pinned_signer TEXT NOT NULL,
 PRIMARY KEY(operation_id,artifact_kind), FOREIGN KEY(operation_id) REFERENCES sensor_config_transition_operations
);
CREATE TABLE IF NOT EXISTS sensor_config_transition_receipts (
 operation_id TEXT PRIMARY KEY, receipt_bytes BLOB NOT NULL, receipt_sha256 TEXT NOT NULL,
 FOREIGN KEY(operation_id) REFERENCES sensor_config_transition_operations
);
CREATE TABLE IF NOT EXISTS sensor_config_transition_commit_proofs (
 operation_id TEXT PRIMARY KEY, response_bytes BLOB NOT NULL, response_sha256 TEXT NOT NULL,
 outer_signature BLOB NOT NULL, signer TEXT NOT NULL,
 FOREIGN KEY(operation_id) REFERENCES sensor_config_transition_operations
);
CREATE TABLE IF NOT EXISTS sensor_config_transition_sealed_assignments (
 operation_id TEXT NOT NULL, terrarium_id TEXT NOT NULL, label TEXT NOT NULL,
 producer_id TEXT NOT NULL, generation_id TEXT NOT NULL, fence INTEGER NOT NULL,
 config_revision_id TEXT NOT NULL, config_revision_sha256 TEXT NOT NULL,
 calibration_revision_id TEXT NOT NULL, calibration_revision_sha256 TEXT NOT NULL,
 config_hex TEXT NOT NULL, calibration_hex TEXT NOT NULL, final_sequence INTEGER NOT NULL,
 envelope_bytes BLOB NOT NULL, envelope_sha256 TEXT NOT NULL,
 PRIMARY KEY(operation_id,producer_id,generation_id), FOREIGN KEY(operation_id) REFERENCES sensor_config_transition_operations
);
CREATE TABLE IF NOT EXISTS sensor_sender_cursor (
 cursor_name TEXT PRIMARY KEY, cursor INTEGER NOT NULL CHECK(cursor >= 0 AND cursor <= 9007199254740991)
);
CREATE TABLE IF NOT EXISTS sensor_outbox_terminal_faults (
 producer_id TEXT NOT NULL, generation_id TEXT NOT NULL, sequence INTEGER NOT NULL,
 fault_code TEXT NOT NULL, event_bytes BLOB NOT NULL, event_sha256 TEXT NOT NULL,
 PRIMARY KEY(producer_id,generation_id,sequence)
);
"""

_IMMUTABLE = (
    "events",
    "artifacts",
    "receipts",
    "commit_proofs",
    "sealed_assignments",
    "outbox_terminal_faults",
)
for _name in _IMMUTABLE:
    _table = (
        "sensor_config_transition_" + _name
        if _name != "outbox_terminal_faults"
        else "sensor_outbox_terminal_faults"
    )
    SCHEMA += f"""
CREATE TRIGGER IF NOT EXISTS {_table}_immutable_update BEFORE UPDATE ON {_table}
 BEGIN SELECT RAISE(ABORT,'immutable transition record'); END;
CREATE TRIGGER IF NOT EXISTS {_table}_immutable_delete BEFORE DELETE ON {_table}
 BEGIN SELECT RAISE(ABORT,'immutable transition record'); END;
"""
SCHEMA += """
CREATE TRIGGER IF NOT EXISTS sensor_config_transition_operations_no_delete BEFORE DELETE ON sensor_config_transition_operations
 BEGIN SELECT RAISE(ABORT,'transition operation is immutable'); END;
CREATE TRIGGER IF NOT EXISTS sensor_config_transition_operations_identity BEFORE UPDATE ON sensor_config_transition_operations
 WHEN NEW.operation_id<>OLD.operation_id OR NEW.node_id<>OLD.node_id OR NEW.operation_bytes<>OLD.operation_bytes
 OR NEW.operation_sha256<>OLD.operation_sha256 OR NEW.publication_bytes<>OLD.publication_bytes
 OR NEW.publication_sha256<>OLD.publication_sha256 OR NEW.publication_signature<>OLD.publication_signature
 OR NEW.pinned_signer<>OLD.pinned_signer OR NEW.request_sha256<>OLD.request_sha256
 OR NEW.operation_set_sha256<>OLD.operation_set_sha256 OR NEW.created_at<>OLD.created_at OR NEW.published_at<>OLD.published_at
 BEGIN SELECT RAISE(ABORT,'transition operation identity is immutable'); END;
CREATE TRIGGER IF NOT EXISTS sensor_config_transition_operations_state_guard BEFORE UPDATE OF state,updated_at ON sensor_config_transition_operations
 WHEN NEW.updated_at<OLD.updated_at
  OR NOT ((OLD.state='fetched' AND NEW.state IN ('staged','blocked'))
      OR (OLD.state='staged' AND NEW.state IN ('acknowledged','blocked'))
      OR (OLD.state='acknowledged' AND NEW.state IN ('switched','blocked'))
      OR (OLD.state='switched' AND NEW.state IN ('committed','blocked')))
  OR NOT EXISTS(SELECT 1 FROM sensor_config_transition_events e
      WHERE e.operation_id=OLD.operation_id AND e.state=NEW.state AND e.recorded_at=NEW.updated_at
      AND e.ordinal=(SELECT MAX(x.ordinal) FROM sensor_config_transition_events x WHERE x.operation_id=OLD.operation_id))
 BEGIN SELECT RAISE(ABORT,'invalid transition state projection'); END;
"""
_IDENTITIES = {
    "sensor_config_transition_events": "operation_id=NEW.operation_id AND ordinal=NEW.ordinal",
    "sensor_config_transition_artifacts": "operation_id=NEW.operation_id AND artifact_kind=NEW.artifact_kind",
    "sensor_config_transition_receipts": "operation_id=NEW.operation_id",
    "sensor_config_transition_commit_proofs": "operation_id=NEW.operation_id",
    "sensor_config_transition_sealed_assignments": "operation_id=NEW.operation_id AND producer_id=NEW.producer_id AND generation_id=NEW.generation_id",
    "sensor_outbox_terminal_faults": "producer_id=NEW.producer_id AND generation_id=NEW.generation_id AND sequence=NEW.sequence",
}
for _table, _identity in _IDENTITIES.items():
    SCHEMA += f"""
CREATE TRIGGER IF NOT EXISTS {_table}_no_replace BEFORE INSERT ON {_table}
 WHEN EXISTS(SELECT 1 FROM {_table} WHERE {_identity})
 BEGIN SELECT RAISE(ABORT,'immutable transition record already exists'); END;
"""
SCHEMA += """
CREATE TRIGGER IF NOT EXISTS sensor_config_transition_operations_no_replace BEFORE INSERT ON sensor_config_transition_operations
 WHEN EXISTS(SELECT 1 FROM sensor_config_transition_operations WHERE operation_id=NEW.operation_id)
 BEGIN SELECT RAISE(ABORT,'transition operation already exists'); END;
"""


def _digest(raw: bytes) -> str:
    return hashlib.sha256(raw).hexdigest()


def _raw(value) -> bytes:
    if isinstance(value, bytes):
        return value
    if isinstance(value, str):
        return value.encode()
    return v3.bytes_for(value)


def _parse(raw: bytes):
    return json.loads(raw.decode())


class TransitionStore:
    def __init__(self, database, *, clock=None, step=None):
        self.db = database
        self.clock = clock or (lambda: int(time.time()))
        self.step = step or (lambda _name, _db: None)
        self.db.execute("PRAGMA synchronous=FULL")
        self.db.execute("PRAGMA foreign_keys=ON")
        self.db.executescript(SCHEMA)
        self.db.commit()

    @contextmanager
    def _transaction(self):
        self.db.execute("PRAGMA synchronous=FULL")
        self.db.execute("BEGIN IMMEDIATE")
        try:
            yield
            self.db.commit()
        except Exception:
            self.db.rollback()
            raise

    def _event(self, operation_id, state, evidence, recorded_at=None):
        raw = _raw(evidence)
        ordinal = self.db.execute(
            "SELECT COALESCE(MAX(ordinal),-1)+1 FROM sensor_config_transition_events WHERE operation_id=?",
            (operation_id,),
        ).fetchone()[0]
        self.db.execute(
            "INSERT INTO sensor_config_transition_events VALUES (?,?,?,?,?,?)",
            (
                operation_id,
                ordinal,
                state,
                self.clock() if recorded_at is None else recorded_at,
                raw,
                _digest(raw),
            ),
        )

    def _set_state(self, operation_id, state, evidence=None):
        old = self.db.execute(
            "SELECT state FROM sensor_config_transition_operations WHERE operation_id=?",
            (operation_id,),
        ).fetchone()
        if not old:
            raise ValueError("unknown transition operation")
        if old[0] == state:
            return
        if old[0] == "blocked" or (
            state != "blocked" and (state not in _ORDER or _ORDER.get(old[0], -1) + 1 != _ORDER[state])
        ):
            raise ValueError("invalid transition state")
        recorded_at=self.clock()
        self._event(
            operation_id,
            state,
            evidence if evidence is not None else {"state": state, "operation_id": operation_id},
            recorded_at,
        )
        self.db.execute(
            "UPDATE sensor_config_transition_operations SET state=?,updated_at=? WHERE operation_id=?",
            (state, recorded_at, operation_id),
        )

    def fetch(
        self,
        operation_bytes,
        *,
        publication_bytes,
        publication_sha256,
        publication_signature,
        pinned_signer,
        request_sha256,
        operation_set_sha256,
        created_at,
        published_at,
    ):
        """Validate and durably retain the signed fetch response. All inputs are exact bytes."""
        raw = _raw(operation_bytes)
        operation = v3.operation(_parse(raw))
        if raw != v3.bytes_for(operation):
            raise ValueError("operation bytes are not canonical")
        if operation["request_sha256"] != request_sha256 or operation["operation_set_sha256"] != operation_set_sha256 or operation["created_at"] != created_at or operation["published_at"] != published_at:
            raise ValueError("operation projection mismatch")
        if _digest(_raw(publication_bytes)) != publication_sha256:
            raise ValueError("publication hash mismatch")
        if _raw(publication_bytes) != raw:
            raise ValueError("publication bytes differ from operation")
        values = (
            operation["operation_id"],
            operation["node_id"],
            "fetched",
            raw,
            _digest(raw),
            _raw(publication_bytes),
            publication_sha256,
            _raw(publication_signature),
            pinned_signer,
            request_sha256,
            operation_set_sha256,
            created_at,
            published_at,
            created_at,
        )
        with self._transaction():
            old = self.db.execute(
                "SELECT operation_id,node_id,operation_bytes,operation_sha256,publication_bytes,publication_sha256,publication_signature,pinned_signer,request_sha256,operation_set_sha256,created_at,published_at FROM sensor_config_transition_operations WHERE operation_id=?",
                (operation["operation_id"],),
            ).fetchone()
            immutable = values[:2] + values[3:13]
            if old and tuple(old) != immutable:
                raise ValueError("operation conflicts with durable evidence")
            if not old:
                self.db.execute(
                    "INSERT INTO sensor_config_transition_operations VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    values,
                )
                self._event(operation["operation_id"], "fetched", raw, created_at)
        return operation["operation_id"]

    def _operation(self, operation_id):
        row = self.db.execute(
            "SELECT operation_bytes FROM sensor_config_transition_operations WHERE operation_id=?",
            (operation_id,),
        ).fetchone()
        return v3.operation(_parse(bytes(row[0]))) if row else None

    def unresolved_operation(self):
        rows = self.db.execute("SELECT operation_id,state FROM sensor_config_transition_operations WHERE state IN ('fetched','staged','acknowledged','switched','blocked') ORDER BY operation_id").fetchall()
        if len(rows) > 1:
            raise ValueError("multiple unresolved transition operations")
        return PendingTransition(*rows[0]) if rows else None

    def artifact(self, operation_id, kind, artifact_bytes, *, signature=b"", signer=""):
        raw = _raw(artifact_bytes)
        with self._transaction():
            self._put_artifact(operation_id, kind, raw, signature, signer)
        return raw

    def _put_artifact(self, operation_id, kind, raw, signature=b"", signer=""):
        old = self.db.execute(
            "SELECT artifact_bytes,artifact_sha256,artifact_signature,pinned_signer FROM sensor_config_transition_artifacts WHERE operation_id=? AND artifact_kind=?",
            (operation_id, kind),
        ).fetchone()
        value = (operation_id, kind, raw, _digest(raw), _raw(signature), signer)
        if old and tuple(old) != value[2:]:
            raise ValueError("artifact conflicts with durable evidence")
        if not old:
            self.db.execute(
                "INSERT INTO sensor_config_transition_artifacts VALUES (?,?,?,?,?,?)", value
            )

    def stage(self, operation_id):
        op = self._operation(operation_id)
        if op is None:
            raise ValueError("unknown transition operation")
        with self._transaction():
            current = {
                tuple(row[:2]): tuple(row)
                for row in self.db.execute(
                    "SELECT * FROM sensor_capture_assignments WHERE slot='active'"
                )
            }
            entries = {key: op[key] for key in ("retained", "replaced", "added", "removed")}
            old_map = {
                (x["terrarium_id"], x["label"]): x["old"]
                for key in entries
                for x in entries[key]
                if x["old"] is not None
            }
            if set(old_map) != set(current):
                raise ValueError("operation is not a complete map")
            for scope, pointer in old_map.items():
                row = current[scope]
                expected = (
                    row[0],
                    row[1],
                    row[3],
                    row[4],
                    row[5],
                    row[6],
                    row[7],
                    row[8],
                    row[9],
                    row[10],
                    row[11],
                )
                actual = (
                    pointer["terrarium_id"],
                    pointer["label"],
                    pointer["producer_id"],
                    pointer["generation_id"],
                    pointer["fence"],
                    pointer["config_revision"]["id"],
                    pointer["config_revision"]["sha256"],
                    pointer["calibration_revision"]["id"],
                    pointer["calibration_revision"]["sha256"],
                    pointer["config_revision"]["payload"].encode().hex(),
                    pointer["calibration_revision"]["payload"].encode().hex(),
                )
                if expected != actual:
                    raise ValueError("active pointer mismatch")
            for key in ("retained", "replaced", "added"):
                for entry in entries[key]:
                    if key != "retained":
                        self._stage_pointer(entry["new"])
            self._set_state(operation_id, "staged")

    def _stage_pointer(self, pointer):
        row = (
            pointer["terrarium_id"],
            pointer["label"],
            "staged",
            pointer["producer_id"],
            pointer["generation_id"],
            pointer["fence"],
            pointer["config_revision"]["id"],
            pointer["config_revision"]["sha256"],
            pointer["calibration_revision"]["id"],
            pointer["calibration_revision"]["sha256"],
            pointer["config_revision"]["payload"].encode().hex(),
            pointer["calibration_revision"]["payload"].encode().hex(),
        )
        old = self.db.execute(
            "SELECT * FROM sensor_capture_assignments WHERE terrarium_id=? AND label=? AND slot='staged'",
            row[:2],
        ).fetchone()
        if old and tuple(old) != row:
            raise ValueError("staged pointer conflicts")
        if not old:
            self.db.execute(
                "INSERT INTO sensor_capture_assignments VALUES (?,?,?,?,?,?,?,?,?,?,?,?)", row
            )

    def acknowledge(self, operation_id, ack_bytes):
        with self._transaction():
            operation = self._operation(operation_id)
            if operation is None:
                raise ValueError("unknown transition operation")
            raw = _raw(ack_bytes)
            ack = v3.parse(raw, ("mode", "protocol_version", "node_id", "operation_id", "operation_set_sha256", "authorization", "grant"))
            if ack["mode"] != "config-transition-ack" or ack["protocol_version"] != "v3" or ack["node_id"] != operation["node_id"] or ack["operation_id"] != operation_id or ack["operation_set_sha256"] != operation["operation_set_sha256"]:
                raise ValueError("ACK response does not match operation")
            expected_old = v3.pointer_sort([entry["old"] for kind in ("retained", "replaced", "removed") for entry in operation[kind] if entry["old"] is not None])
            expected_new = v3.pointer_sort([entry["new"] for kind in ("retained", "replaced", "added") for entry in operation[kind] if entry["new"] is not None])
            envelopes = {}
            for kind, validator in (("authorization", v3.authorization_artifact), ("grant", v3.grant_artifact)):
                envelope = ack[kind]
                if not isinstance(envelope, dict) or tuple(envelope) != ("artifact", "sha256", "signing_credential_id", "signature") or not isinstance(envelope["artifact"], str) or not envelope["artifact"].endswith("\n"):
                    raise ValueError("ACK artifact envelope is invalid")
                artifact_raw = envelope["artifact"].encode()
                if _digest(artifact_raw) != envelope["sha256"] or not isinstance(envelope["signature"], str) or not v3.HEX.fullmatch(envelope["signature"]):
                    raise ValueError("ACK artifact evidence is invalid")
                artifact = validator(v3.parse(artifact_raw[:-1]))
                envelopes[kind] = (envelope, artifact, artifact_raw)
            authorization_envelope, authorization, authorization_raw = envelopes["authorization"]
            grant_envelope, grant, grant_raw = envelopes["grant"]
            pinned = self.db.execute("SELECT pinned_signer FROM sensor_config_transition_operations WHERE operation_id=?", (operation_id,)).fetchone()[0]
            if authorization_envelope["signing_credential_id"] != pinned or grant_envelope["signing_credential_id"] != pinned or authorization["operation_id"] != operation_id or authorization["node_id"] != operation["node_id"] or grant["operation_id"] != operation_id or grant["node_id"] != operation["node_id"] or authorization["intent"] != operation["intent"] or authorization["request_sha256"] != operation["request_sha256"] or authorization["operation_set_sha256"] != operation["operation_set_sha256"] or authorization["old_set"] != expected_old or authorization["new_set"] != expected_new or grant["authorization_sha256"] != authorization_envelope["sha256"] or grant["operation_set_sha256"] != operation["operation_set_sha256"] or grant["old_set"] != expected_old or grant["new_set"] != expected_new:
                raise ValueError("ACK artifacts do not match operation")
            self._put_artifact(operation_id, "authorization", authorization_raw, authorization_envelope["signature"], pinned)
            self._put_artifact(operation_id, "grant", grant_raw, grant_envelope["signature"], pinned)
            self._set_state(operation_id, "acknowledged", raw)

    # --- Bounded reusable primitives shared by the production v3 switch and the additive
    # --- recovery completion profile. Each is a pure read or a scoped single-table write; none
    # --- creates a v3 operation row or writes a v3 child FK table.

    @staticmethod
    def _revision_payload(revision):
        """Return the exact revision payload text.

        Current v3 pointers carry ``payload``. Recovery profile pointers carry ``payload_hex``
        (the R type's frozen ``id,sha256,payload_hex`` order); decode those exact bytes back to
        payload text. Historical revision bytes are never re-parsed through current authoring.
        """
        if "payload" in revision:
            return revision["payload"]
        if "payload_hex" in revision:
            return bytes.fromhex(revision["payload_hex"]).decode("utf-8")
        raise ValueError("revision payload is missing")

    @classmethod
    def _revision_payload_hex(cls, revision):
        return cls._revision_payload(revision).encode("utf-8").hex()

    def _slot_map(self, slot):
        return {
            (row[0], row[1]): tuple(row)
            for row in self.db.execute(
                "SELECT * FROM sensor_capture_assignments WHERE slot=?", (slot,)
            )
        }

    def _assert_switch_maps(self, entries, current, staged):
        """Recheck the complete active/staged maps and every pointer immediately before switching."""
        old_entries = entries["retained"] + entries["replaced"] + entries["removed"]
        if {(entry["terrarium_id"], entry["label"]) for entry in old_entries} != set(current):
            raise ValueError("active map changed before switch")
        for entry in old_entries:
            scope = (entry["terrarium_id"], entry["label"])
            if self._pointer_row(entry["old"], "active") != current[scope]:
                raise ValueError("active pointer changed before switch")
        expected_staged = entries["replaced"] + entries["added"]
        if {(entry["terrarium_id"], entry["label"]) for entry in expected_staged} != set(staged):
            raise ValueError("staged map changed before switch")
        for entry in expected_staged:
            scope = (entry["terrarium_id"], entry["label"])
            if self._pointer_row(entry["new"], "staged") != staged[scope]:
                raise ValueError("staged pointer changed before switch")

    def _closing_seals(self, entries):
        """Counter-derived closing seals for replaced/removed generations (no writes).

        The final sequence is the actual ``sensor_outbox_sequences.last_sequence``; every retained
        outbox row, including a gap marker's range end, must fit within it. A guessed maximum or an
        invented gap is never permitted.
        """
        seals = []
        for key in ("replaced", "removed"):
            for entry in entries[key]:
                old = entry["old"]
                row = self.db.execute(
                    "SELECT last_sequence FROM sensor_outbox_sequences WHERE producer_id=? AND generation_id=?",
                    (old["producer_id"], old["generation_id"]),
                ).fetchone()
                final = row[0] if row else 0
                for (event_json,) in self.db.execute(
                    "SELECT event_json FROM sensor_outbox WHERE producer_id=? AND generation_id=?",
                    (old["producer_id"], old["generation_id"]),
                ):
                    event = json.loads(event_json)
                    end = event.get("gap_range_end", event["sequence"])
                    if event["sequence"] > final or end > final:
                        raise ValueError("outbox exceeds seal")
                seals.append((entry, old, final))
        return seals

    def _commit_counter_seal(self, operation_id, entry, old, final, *, store_envelope=True):
        """Commit one counter seal; duplicate evidence must agree exactly or the seal refuses."""
        seal = (operation_id, old["producer_id"], old["generation_id"], final)
        existing = self.db.execute(
            "SELECT activation_id,producer_id,generation_id,final_sequence FROM sensor_generation_seals WHERE producer_id=? AND generation_id=?",
            (old["producer_id"], old["generation_id"]),
        ).fetchone()
        if existing and tuple(existing) != seal:
            raise ValueError("generation seal conflicts")
        if not existing:
            self.db.execute("INSERT INTO sensor_generation_seals VALUES (?,?,?,?)", seal)
        if store_envelope:
            self._seal(operation_id, entry, old, final)

    def _switch_capture_pointers(self, entries, *, stop=None):
        """Delete closed active pointers and promote the staged replacements/added in place."""
        for entry in entries["replaced"] + entries["removed"]:
            self.db.execute(
                "DELETE FROM sensor_capture_assignments WHERE terrarium_id=? AND label=? AND slot='active'",
                (entry["terrarium_id"], entry["label"]),
            )
        if stop is not None:
            stop("old-removed", self.db)
        for entry in entries["replaced"] + entries["added"]:
            self.db.execute(
                "UPDATE sensor_capture_assignments SET slot='active' WHERE terrarium_id=? AND label=? AND slot='staged'",
                (entry["terrarium_id"], entry["label"]),
            )
        if stop is not None:
            stop("new-promoted", self.db)

    def _seal(self, operation_id, entry, old, final):
        envelope = v3.bytes_for(old)
        row = (
            operation_id,
            entry["terrarium_id"],
            entry["label"],
            old["producer_id"],
            old["generation_id"],
            old["fence"],
            old["config_revision"]["id"],
            old["config_revision"]["sha256"],
            old["calibration_revision"]["id"],
            old["calibration_revision"]["sha256"],
            old["config_revision"]["payload"].encode().hex(),
            old["calibration_revision"]["payload"].encode().hex(),
            final,
            envelope,
            _digest(envelope),
        )
        old_row = self.db.execute(
            "SELECT * FROM sensor_config_transition_sealed_assignments WHERE operation_id=? AND producer_id=? AND generation_id=?",
            (operation_id, old["producer_id"], old["generation_id"]),
        ).fetchone()
        if old_row and tuple(old_row) != row:
            raise ValueError("sealed envelope conflicts")
        if not old_row:
            self.db.execute(
                "INSERT INTO sensor_config_transition_sealed_assignments VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                row,
            )

    def switch(self, operation_id):
        op = self._operation(operation_id)
        if op is None:
            raise ValueError("unknown transition operation")
        with self._transaction():
            state = self.db.execute(
                "SELECT state FROM sensor_config_transition_operations WHERE operation_id=?",
                (operation_id,),
            ).fetchone()[0]
            if state in ("switched", "committed"):
                persisted = self.db.execute(
                    "SELECT receipt_bytes,receipt_sha256 FROM sensor_config_transition_receipts WHERE operation_id=?",
                    (operation_id,),
                ).fetchone()
                if persisted is None or _digest(bytes(persisted[0])) != persisted[1]:
                    raise ValueError("persisted receipt evidence is invalid")
                return bytes(persisted[0])
            if state != "acknowledged":
                raise ValueError("acknowledgement required")
            self._artifact_required(operation_id, "authorization")
            self._artifact_required(operation_id, "grant")
            authorization = self.db.execute("SELECT artifact_bytes FROM sensor_config_transition_artifacts WHERE operation_id=? AND artifact_kind='authorization'", (operation_id,)).fetchone()[0]
            grant = self.db.execute("SELECT artifact_bytes FROM sensor_config_transition_artifacts WHERE operation_id=? AND artifact_kind='grant'", (operation_id,)).fetchone()[0]
            entries = {key: op[key] for key in ("retained", "replaced", "added", "removed")}
            self._assert_switch_maps(entries, self._slot_map("active"), self._slot_map("staged"))
            retained = [x["new"] for x in entries["retained"]]
            added = [entry["new"] for entry in entries["replaced"] + entries["added"]]
            seals = []
            for entry, old, final in self._closing_seals(entries):
                self._commit_counter_seal(operation_id, entry, old, final)
                self.step("sealed", self.db)
                seals.append(
                    {
                        "terrarium_id": entry["terrarium_id"],
                        "label": entry["label"],
                        "producer_id": old["producer_id"],
                        "generation_id": old["generation_id"],
                        "final_sequence": final,
                    }
                )
            self._switch_capture_pointers(entries, stop=self.step)
            receipt = v3.receipt_payload(
                operation_id,
                op["request_sha256"],
                op["operation_set_sha256"],
                _digest(_raw(authorization)),
                _digest(_raw(grant)),
                v3.pointer_sort(retained),
                v3.pointer_sort(added),
                seals,
                int(self.clock()),
            )
            self._immutable_receipt(operation_id, receipt)
            self.step("receipt", self.db)
            self._set_state(operation_id, "switched", receipt)
            self.step("switched",self.db)
            return receipt

    @classmethod
    def _pointer_row(cls,pointer,slot):
        return (pointer["terrarium_id"],pointer["label"],slot,pointer["producer_id"],pointer["generation_id"],pointer["fence"],pointer["config_revision"]["id"],pointer["config_revision"]["sha256"],pointer["calibration_revision"]["id"],pointer["calibration_revision"]["sha256"],cls._revision_payload_hex(pointer["config_revision"]),cls._revision_payload_hex(pointer["calibration_revision"]))

    def _artifact_required(self, operation_id, kind):
        if not self.db.execute(
            "SELECT 1 FROM sensor_config_transition_artifacts WHERE operation_id=? AND artifact_kind=?",
            (operation_id, kind),
        ).fetchone():
            raise ValueError("required artifact missing")

    def _immutable_receipt(self, operation_id, raw):
        old = self.db.execute(
            "SELECT receipt_bytes,receipt_sha256 FROM sensor_config_transition_receipts WHERE operation_id=?",
            (operation_id,),
        ).fetchone()
        if old and (bytes(old[0]) != raw or old[1] != _digest(raw)):
            raise ValueError("receipt conflicts")
        if not old:
            self.db.execute(
                "INSERT INTO sensor_config_transition_receipts VALUES (?,?,?)",
                (operation_id, raw, _digest(raw)),
            )

    def commit_proof(self, operation_id, response_bytes, *, outer_signature, signer):
        raw = _raw(response_bytes)
        with self._transaction():
            state = self.db.execute(
                "SELECT state FROM sensor_config_transition_operations WHERE operation_id=?",
                (operation_id,),
            ).fetchone()
            if not state or state[0] not in ("switched", "committed"):
                raise ValueError("commit proof requires switched operation")
            try:
                response = v3.parse(raw, ("mode", "protocol_version", "node_id", "operation_id", "receipt_sha256", "committed", "state"))
            except v3.V3Error as error:
                raise ValueError("commit proof response invalid") from error
            operation = self._operation(operation_id)
            receipt = self.db.execute(
                "SELECT receipt_sha256 FROM sensor_config_transition_receipts WHERE operation_id=?",
                (operation_id,),
            ).fetchone()
            if (
                tuple(response) != ("mode", "protocol_version", "node_id", "operation_id", "receipt_sha256", "committed", "state")
                or response["mode"] != "config-transition-receipt"
                or response["protocol_version"] != "v3"
                or response["operation_id"] != operation_id
                or response["node_id"] != operation["node_id"]
                or not isinstance(response["committed"], bool)
                or not response["committed"]
                or response["state"] != "committed"
                or not receipt
                or response["receipt_sha256"] != receipt[0]
            ):
                raise ValueError("commit proof response invalid")
            row = self.db.execute(
                "SELECT response_bytes,response_sha256,outer_signature,signer FROM sensor_config_transition_commit_proofs WHERE operation_id=?",
                (operation_id,),
            ).fetchone()
            value = (raw, _digest(raw), _raw(outer_signature), signer)
            if row and tuple(row) != value:
                raise ValueError("commit proof conflicts")
            if not row:
                self.db.execute(
                    "INSERT INTO sensor_config_transition_commit_proofs VALUES (?,?,?,?,?)",
                    (operation_id, *value),
                )
            self._set_state(operation_id, "committed", raw)

    def block(self, operation_id, evidence):
        with self._transaction():
            self._set_state(operation_id, "blocked", evidence)

    def replay(self, operation_id, kind):
        tables = {
            "operation": ("sensor_config_transition_operations", "operation_bytes"),
            "receipt": ("sensor_config_transition_receipts", "receipt_bytes"),
            "proof": ("sensor_config_transition_commit_proofs", "response_bytes"),
        }
        table, column = tables[kind]
        row = self.db.execute(
            f"SELECT {column} FROM {table} WHERE operation_id=?", (operation_id,)
        ).fetchone()
        return bytes(row[0]) if row else None

    def pending_artifacts(self, operation_id):
        return [
            (kind, bytes(raw))
            for kind, raw in self.db.execute(
                "SELECT artifact_kind,artifact_bytes FROM sensor_config_transition_artifacts WHERE operation_id=? ORDER BY artifact_kind",
                (operation_id,),
            )
        ]

    def sealed_assignment_envelopes(self):
        """Return validated, immutable envelopes for generations no longer active.

        This is the daemon-facing boundary: callers never need to inspect transition tables.
        Corrupt evidence is fail-closed rather than becoming a sender assignment.
        """
        rows = self.db.execute(
            "SELECT terrarium_id,label,producer_id,generation_id,fence,"
            "config_revision_id,config_revision_sha256,calibration_revision_id,"
            "calibration_revision_sha256,config_hex,calibration_hex,final_sequence,"
            "envelope_bytes,envelope_sha256 FROM sensor_config_transition_sealed_assignments "
            "ORDER BY terrarium_id,label,producer_id,generation_id"
        ).fetchall()
        result = []
        seen = set()
        for row in rows:
            (terrarium, label, producer, generation, fence, config_id, config_hash,
             calibration_id, calibration_hash, config_hex, calibration_hex, final, raw, digest) = row
            key = (producer, generation)
            if key in seen or not isinstance(final, int) or isinstance(final, bool) or final < 0:
                raise ValueError("malformed sealed assignment evidence")
            try:
                pointer = v3.pointer(v3.parse(bytes(raw)))
                if v3.bytes_for(pointer) != bytes(raw) or _digest(bytes(raw)) != digest:
                    raise ValueError
                expected = (terrarium, label, producer, generation, fence, config_id, config_hash,
                            calibration_id, calibration_hash, config_hex, calibration_hex)
                envelope = {
                    "terrarium_id": pointer["terrarium_id"], "label": pointer["label"],
                    "producer_id": pointer["producer_id"], "generation_id": pointer["generation_id"],
                    "fence": pointer["fence"],
                    "config_revision_id": pointer["config_revision"]["id"],
                    "config_revision_sha256": pointer["config_revision"]["sha256"],
                    "calibration_revision_id": pointer["calibration_revision"]["id"],
                    "calibration_revision_sha256": pointer["calibration_revision"]["sha256"],
                    "config_hex": pointer["config_revision"]["payload"].encode().hex(),
                    "calibration_hex": pointer["calibration_revision"]["payload"].encode().hex(),
                }
                actual = tuple(envelope[column] for column in _ASSIGNMENT_COLUMNS)
                if actual != expected:
                    raise ValueError
                bytes.fromhex(config_hex)
                bytes.fromhex(calibration_hex)
            except (ValueError, TypeError, KeyError, v3.V3Error):
                raise ValueError("malformed sealed assignment evidence")
            seen.add(key)
            result.append({**envelope, "final_sequence": final})
        return result
