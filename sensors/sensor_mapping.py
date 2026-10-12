"""Atomic local identity mapping and assignment authority for BW-07 PR3-1d."""

import json
import hashlib
import hmac
import time
from pathlib import Path

try:
    from .sensor_fence_grant import verify_fence_grant
except ImportError:
    from sensor_fence_grant import verify_fence_grant
MIGRATION_ID = "bw07-pr3-1d-map-v1"


def initialize_mapping(database, active=(), staged=(), expected_scopes=()):
    """Install the additive mapping schema atomically and mark the boundary last."""
    database.execute("BEGIN IMMEDIATE")
    try:
        database.execute(
            "CREATE TABLE IF NOT EXISTS sensor_local_schema_migrations (migration_id TEXT PRIMARY KEY, applied_at TEXT NOT NULL)"
        )
        database.execute("""CREATE TABLE IF NOT EXISTS sensor_capture_assignments (
            terrarium_id TEXT NOT NULL,label TEXT NOT NULL,slot TEXT NOT NULL CHECK(slot IN ('active','staged')),
            producer_id TEXT NOT NULL,generation_id TEXT NOT NULL,fence INTEGER NOT NULL,
            config_revision_id TEXT NOT NULL,config_revision_sha256 TEXT NOT NULL,
            calibration_revision_id TEXT NOT NULL,calibration_revision_sha256 TEXT NOT NULL,
            config_hex TEXT NOT NULL,calibration_hex TEXT NOT NULL,
            PRIMARY KEY(terrarium_id,label,slot),UNIQUE(producer_id,generation_id))""")
        database.execute("""CREATE TABLE IF NOT EXISTS sensor_sample_event_map (
            sample_id INTEGER NOT NULL REFERENCES sensor_samples(id),projection_name TEXT NOT NULL
                CHECK(projection_name IN ('temperature','humidity','heater-marker')),
            producer_id TEXT NOT NULL,generation_id TEXT NOT NULL,sequence INTEGER NOT NULL,
            payload_hash TEXT NOT NULL,event_type TEXT NOT NULL,
            PRIMARY KEY(sample_id,projection_name),UNIQUE(producer_id,generation_id,sequence))""")
        database.execute("""CREATE TABLE IF NOT EXISTS sensor_generation_seals (
            activation_id TEXT NOT NULL,producer_id TEXT NOT NULL,generation_id TEXT NOT NULL,
            final_sequence INTEGER NOT NULL,PRIMARY KEY(producer_id,generation_id))""")
        database.execute("""CREATE TABLE IF NOT EXISTS sensor_activation_epochs (
            activation_id TEXT PRIMARY KEY,node_id TEXT NOT NULL,authorization_json TEXT NOT NULL,
            receipt_json TEXT,committed_at TEXT)""")
        database.execute(
            "CREATE TABLE IF NOT EXISTS sensor_migration_fault_manifests (operation_id TEXT PRIMARY KEY, activation_id TEXT NOT NULL UNIQUE, contract_version TEXT NOT NULL, source_namespace TEXT NOT NULL, manifest_sha256 TEXT NOT NULL UNIQUE, manifest_bytes BLOB NOT NULL, premap_evidence_manifest_sha256 TEXT NOT NULL, rehearsal_metadata_sha256 TEXT NOT NULL, rehearsal_snapshot_sha256 TEXT NOT NULL, rehearsal_mapping_manifest_sha256 TEXT NOT NULL, rehearsal_sensor_samples_high_water INTEGER NOT NULL, committed_at_ms INTEGER NOT NULL)"
        )
        database.execute(
            "CREATE TABLE IF NOT EXISTS sensor_migration_fault_bindings (operation_id TEXT NOT NULL REFERENCES sensor_migration_fault_manifests(operation_id), fault_id INTEGER NOT NULL, sample_id INTEGER NOT NULL, boundary TEXT NOT NULL CHECK(boundary IN ('rehearsal','post_rehearsal')), fault_row_sha256 TEXT NOT NULL, sample_row_sha256 TEXT NOT NULL, projection_name TEXT NOT NULL CHECK(projection_name IN ('temperature','humidity','heater-marker')), legacy_id TEXT NOT NULL UNIQUE, allocation_kind TEXT NOT NULL CHECK(allocation_kind='legacy_import'), PRIMARY KEY(operation_id,fault_id,projection_name), UNIQUE(operation_id,sample_id,projection_name))"
        )
        for table in ("sensor_migration_fault_manifests", "sensor_migration_fault_bindings"):
            database.execute(
                f"CREATE TRIGGER IF NOT EXISTS {table}_no_update BEFORE UPDATE ON {table} BEGIN SELECT RAISE(ABORT,'fault accounting is append-only'); END"
            )
            database.execute(
                f"CREATE TRIGGER IF NOT EXISTS {table}_no_delete BEFORE DELETE ON {table} BEGIN SELECT RAISE(ABORT,'fault accounting is append-only'); END"
            )
        database.execute(
            "CREATE TRIGGER IF NOT EXISTS sensor_capture_faults_accounted_no_update BEFORE UPDATE ON sensor_capture_faults WHEN OLD.resolved=1 AND EXISTS(SELECT 1 FROM sensor_migration_fault_bindings WHERE fault_id=OLD.id) BEGIN SELECT RAISE(ABORT,'accounted fault is immutable'); END"
        )
        database.execute(
            "CREATE TRIGGER IF NOT EXISTS sensor_capture_faults_accounted_no_delete BEFORE DELETE ON sensor_capture_faults WHEN EXISTS(SELECT 1 FROM sensor_migration_fault_bindings WHERE fault_id=OLD.id) BEGIN SELECT RAISE(ABORT,'accounted fault is immutable'); END"
        )
        marked = database.execute(
            "SELECT 1 FROM sensor_local_schema_migrations WHERE migration_id=?", (MIGRATION_ID,)
        ).fetchone()
        if marked:
            _seed(database, staged, "staged")
            database.commit()
            scopes = database.execute(
                "SELECT terrarium_id,label FROM sensor_capture_assignments WHERE slot='active' ORDER BY terrarium_id,label"
            ).fetchall()
            if not set(expected_scopes).issubset(set(scopes)):
                raise ValueError("Mapping boundary active assignment set is incomplete.")
            return
        if not active:
            database.commit()
            return
        _seed(database, active, "active")
        _seed(database, staged, "staged")
        scopes = database.execute(
            "SELECT terrarium_id,label FROM sensor_capture_assignments WHERE slot='active' ORDER BY terrarium_id,label"
        ).fetchall()
        if (
            not expected_scopes
            or not set(expected_scopes).issubset(set(scopes))
            or len(scopes) != len(active)
        ):
            raise ValueError("Mapping boundary requires a complete verified active assignment set.")
        database.execute(
            "INSERT INTO sensor_local_schema_migrations VALUES (?,strftime('%Y-%m-%dT%H:%M:%fZ','now'))",
            (MIGRATION_ID,),
        )
        database.commit()
    except Exception:
        database.rollback()
        raise


def mapping_active(database):
    return bool(
        database.execute(
            "SELECT 1 FROM sensor_local_schema_migrations WHERE migration_id=?", (MIGRATION_ID,)
        ).fetchone()
    )


def _seed(database, assignments, slot):
    for assignment, config, calibration in assignments:
        if (
            hashlib.sha256(config).hexdigest() != assignment["config_revision_sha256"]
            or hashlib.sha256(calibration).hexdigest() != assignment["calibration_revision_sha256"]
        ):
            raise ValueError("Verified assignment bytes do not match revision hashes.")
        row = (
            assignment["terrarium_id"],
            assignment["label"],
            slot,
            assignment["producer_id"],
            assignment["generation_id"],
            assignment["fence"],
            assignment["config_revision_id"],
            assignment["config_revision_sha256"],
            assignment["calibration_revision_id"],
            assignment["calibration_revision_sha256"],
            config.hex(),
            calibration.hex(),
        )
        existing = database.execute(
            "SELECT * FROM sensor_capture_assignments WHERE terrarium_id=? AND label=? AND slot=?",
            row[:3],
        ).fetchone()
        if existing and tuple(existing) != row:
            raise ValueError(
                f"{slot.title()} assignment pointer conflicts with verified provisioning state."
            )
        if not existing:
            identity = database.execute(
                "SELECT * FROM sensor_capture_assignments WHERE producer_id=? AND generation_id=?",
                (assignment["producer_id"], assignment["generation_id"]),
            ).fetchone()
            if identity:
                consumed = list(row)
                consumed[2] = "active"
                if tuple(identity) == tuple(consumed) and slot == "staged":
                    continue
                raise ValueError(
                    f"{slot.title()} assignment identity conflicts with local pointer state."
                )
            database.execute(
                "INSERT INTO sensor_capture_assignments VALUES (?,?,?,?,?,?,?,?,?,?,?,?)", row
            )


def seed_active_assignments(database, assignments):
    """Seed exact verified active assignment bytes; never infer or replace a mismatch."""
    database.execute("BEGIN IMMEDIATE")
    try:
        _seed(database, assignments, "active")
        database.commit()
    except Exception:
        database.rollback()
        raise


def active_assignment(database, terrarium, label):
    row = database.execute(
        "SELECT * FROM sensor_capture_assignments WHERE terrarium_id=? AND label=? AND slot='active'",
        (terrarium, label),
    ).fetchone()
    if not row:
        return None
    keys = (
        "terrarium_id",
        "label",
        "slot",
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
    value = dict(zip(keys, row))
    assignment = {
        key: value[key] for key in keys if key not in ("slot", "config_hex", "calibration_hex")
    }
    return assignment, bytes.fromhex(value["config_hex"]), bytes.fromhex(value["calibration_hex"])


def active_assignments(database):
    rows = database.execute(
        "SELECT terrarium_id,label FROM sensor_capture_assignments WHERE slot='active' ORDER BY terrarium_id,label"
    ).fetchall()
    return [active_assignment(database, *row) for row in rows]


def stage_assignments(database, assignments):
    """Persist verified staged bytes separately; they never affect active selection."""
    database.execute("BEGIN IMMEDIATE")
    try:
        _seed(database, assignments, "staged")
        database.commit()
    except Exception:
        database.rollback()
        raise


def generation_sealed(database, producer_id, generation_id):
    return bool(
        database.execute(
            "SELECT 1 FROM sensor_generation_seals WHERE producer_id=? AND generation_id=?",
            (producer_id, generation_id),
        ).fetchone()
    )


def _length_prefixed(*values):
    return b"".join(len(value).to_bytes(8, "big") + value for value in values)


def apply_fence(
    database,
    authorization,
    artifact_sha256,
    signature,
    signer_id,
    expected_signer_id,
    node_id,
    secret,
    *,
    now=None,
    grant=None,
    operation_id=None,
    premap_evidence_sha256=None,
    manifest=None,
    rehearsal_artifact_dir=None,
    phase_step=None,
):
    """Atomically seal old ranges, switch local pointers, and persist a signed receipt."""
    now = now or time.time
    artifact_bytes = authorization.encode("utf-8")
    artifact_hash = hashlib.sha256(artifact_bytes).hexdigest()
    if artifact_hash != artifact_sha256 or signer_id != expected_signer_id:
        raise ValueError("Activation authorization envelope invalid.")
    expected = hmac.new(
        secret,
        _length_prefixed(b"bw07-staged-activation-v1", artifact_hash.encode("ascii")),
        hashlib.sha256,
    ).hexdigest()
    if not hmac.compare_digest(expected, signature):
        raise ValueError("Activation authorization signature invalid.")
    payload = json.loads(authorization)
    required_top = ("contract_version", "activation_id", "node_id", "expires_at", "assignments")
    required_entry = (
        "terrarium_id",
        "label",
        "old_producer_id",
        "old_generation_id",
        "old_fence",
        "old_config_revision_id",
        "old_config_revision_sha256",
        "old_calibration_revision_id",
        "old_calibration_revision_sha256",
        "new_producer_id",
        "new_generation_id",
        "new_fence",
        "new_config_revision_id",
        "new_config_revision_sha256",
        "new_calibration_revision_id",
        "new_calibration_revision_sha256",
    )
    if (
        tuple(payload) != required_top
        or json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n" != authorization
        or payload.get("contract_version") != "bw07-staged-activation-v1"
        or payload.get("node_id") != node_id
        or not isinstance(payload.get("expires_at"), int)
        or isinstance(payload.get("expires_at"), bool)
        or not isinstance(payload.get("assignments"), list)
        or not payload["assignments"]
    ):
        raise ValueError("Activation authorization invalid.")
    scopes = [(item.get("terrarium_id"), item.get("label")) for item in payload["assignments"]]
    if (
        scopes != sorted(scopes)
        or len(scopes) != len(set(scopes))
        or any(
            not isinstance(item, dict) or tuple(item) != required_entry
            for item in payload["assignments"]
        )
    ):
        raise ValueError("Activation authorization assignments invalid.")
    activation_id = payload["activation_id"]
    if manifest is None:
        raise ValueError("Fault manifest and rehearsal artifacts are required.")
    if isinstance(manifest, (str, Path)):
        manifest_raw = Path(manifest).read_bytes()
    else:
        manifest_raw = None
    try:
        from .sensor_migration_fault_recovery import parse_manifest_bytes, sha256, verify_manifest
        from .bw07_fault_manifest import artifact_bytes as manifest_artifact_bytes
    except ImportError:
        from sensor_migration_fault_recovery import parse_manifest_bytes, sha256, verify_manifest
        from bw07_fault_manifest import artifact_bytes as manifest_artifact_bytes
    if rehearsal_artifact_dir is None:
        raise ValueError("Rehearsal artifact directory is required.")
    rehearsal = Path(rehearsal_artifact_dir)
    manifest = parse_manifest_bytes(manifest_raw) if manifest_raw is not None else manifest
    manifest_bytes = manifest_artifact_bytes(manifest)
    manifest_hash = sha256(manifest_bytes)
    if grant is None:
        raise ValueError("Fence grant is required.")
    grant_payload = verify_fence_grant(grant, secret)
    if grant.get("signing_credential_id") != signer_id:
        raise ValueError("Fence grant signer does not match the activation signer.")
    manifest_premap = manifest.get("premap_evidence_manifest_sha256")
    grant_premap = grant_payload.get("premap_evidence_manifest_sha256")
    if manifest_premap != premap_evidence_sha256 or grant_premap != premap_evidence_sha256:
        raise ValueError("Fault manifest, CLI, and grant premap evidence do not match.")
    database.execute("PRAGMA synchronous=FULL")
    database.execute("BEGIN IMMEDIATE")
    try:
        prior = database.execute(
            "SELECT receipt_json FROM sensor_activation_epochs WHERE activation_id=?",
            (activation_id,),
        ).fetchone()
        if prior and prior[0]:
            stored = database.execute(
                "SELECT authorization_json FROM sensor_activation_epochs WHERE activation_id=?",
                (activation_id,),
            ).fetchone()[0]
            accounted = database.execute(
                "SELECT manifest_sha256,manifest_bytes FROM sensor_migration_fault_manifests WHERE operation_id=? AND activation_id=?",
                (operation_id, activation_id),
            ).fetchone()
            retained_receipt = json.loads(prior[0])
            retained_payload = json.loads(retained_receipt["receipt"])
            if (
                stored != authorization
                or grant is None
                or retained_payload.get("fence_grant_sha256") != grant.get("artifact_sha256")
                or not accounted
                or accounted[0] != manifest_hash
                or bytes(accounted[1]) != manifest_bytes
            ):
                raise ValueError("Activation id conflicts with prior authorization.")
            database.rollback()
            return retained_receipt
        if prior:
            raise ValueError("Activation is incomplete.")
        if (
            manifest.get("operation_id") != operation_id
            or manifest.get("activation_id") != activation_id
        ):
            raise ValueError("Fault manifest identity does not match activation.")
        verify_manifest(database, manifest, rehearsal_artifact_dir=rehearsal)
        if (
            (
                grant_payload["activation_id"],
                grant_payload["node_id"],
                grant_payload["operation_id"],
                grant_payload["authorization_sha256"],
                grant_payload["premap_evidence_manifest_sha256"],
            )
            != (
                payload["activation_id"],
                node_id,
                operation_id,
                artifact_hash,
                premap_evidence_sha256,
            )
            or grant_payload["granted_at_ms"] >= grant_payload["authorization_expires_at"] * 1000
            or grant_payload["authorization_expires_at"] != payload["expires_at"]
        ):
            raise ValueError("Fence grant binding invalid.")
        active_scopes = database.execute(
            "SELECT terrarium_id,label FROM sensor_capture_assignments WHERE slot='active' ORDER BY terrarium_id,label"
        ).fetchall()
        staged_scopes = database.execute(
            "SELECT terrarium_id,label FROM sensor_capture_assignments WHERE slot='staged' ORDER BY terrarium_id,label"
        ).fetchall()
        if scopes != active_scopes or scopes != staged_scopes:
            raise ValueError(
                "Activation authorization does not cover the complete local scope set."
            )
        final_sample = database.execute(
            "SELECT COALESCE(MAX(id),0) FROM sensor_samples"
        ).fetchone()[0]
        old_watermarks = []
        new_set = []
        database.execute(
            "INSERT INTO sensor_migration_fault_manifests VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                operation_id,
                activation_id,
                manifest["contract_version"],
                manifest["source_namespace"],
                manifest_hash,
                manifest_bytes,
                manifest["premap_evidence_manifest_sha256"],
                manifest["rehearsal_metadata_sha256"],
                manifest["rehearsal_snapshot_sha256"],
                manifest["rehearsal_mapping_manifest_sha256"],
                manifest["rehearsal_sensor_samples_high_water"],
                int(now() * 1000),
            ),
        )
        for entry in manifest["entries"]:
            for projection in entry["projections"]:
                database.execute(
                    "INSERT INTO sensor_migration_fault_bindings VALUES (?,?,?,?,?,?,?,?,?)",
                    (
                        operation_id,
                        entry["fault_id"],
                        entry["sample_id"],
                        entry["boundary"],
                        entry["fault_row_sha256"],
                        entry["sample_row_sha256"],
                        projection["projection_name"],
                        projection["legacy_id"],
                        projection["allocation_kind"],
                    ),
                )
        phase_step and phase_step("accounting-inserted", database)
        accounted = 0
        for entry in manifest["entries"]:
            fault = database.execute(
                "SELECT reason,resolved FROM sensor_capture_faults WHERE id=?", (entry["fault_id"],)
            ).fetchone()
            if not fault or fault[0] != "unprovisioned" or fault[1] != 0:
                raise ValueError("Fault set contains an extra, changed, mapped, or resolved fault.")
            database.execute(
                "UPDATE sensor_capture_faults SET resolved=1 WHERE id=? AND resolved=0 AND reason='unprovisioned'",
                (entry["fault_id"],),
            )
            accounted += database.execute("SELECT changes()").fetchone()[0]
        if accounted != len(manifest["entries"]):
            raise ValueError("Exact fault accounting set was not resolved.")
        phase_step and phase_step("fault-updates", database)
        for item in payload["assignments"]:
            columns = "producer_id,generation_id,fence,config_revision_id,config_revision_sha256,calibration_revision_id,calibration_revision_sha256"
            active = database.execute(
                f"SELECT {columns} FROM sensor_capture_assignments WHERE terrarium_id=? AND label=? AND slot='active'",
                (item["terrarium_id"], item["label"]),
            ).fetchone()
            staged = database.execute(
                f"SELECT {columns} FROM sensor_capture_assignments WHERE terrarium_id=? AND label=? AND slot='staged'",
                (item["terrarium_id"], item["label"]),
            ).fetchone()
            old_expected = tuple(item[key] for key in required_entry[2:9])
            new_expected = tuple(item[key] for key in required_entry[9:])
            if active != old_expected or staged != new_expected:
                raise ValueError("Activation assignment state mismatch.")
            final_sequence = database.execute(
                "SELECT COALESCE(last_sequence,0) FROM sensor_outbox_sequences WHERE producer_id=? AND generation_id=?",
                active[:2],
            ).fetchone()
            final_sequence = final_sequence[0] if final_sequence else 0
            database.execute(
                "INSERT INTO sensor_generation_seals VALUES (?,?,?,?)",
                (activation_id, active[0], active[1], final_sequence),
            )
            old_watermarks.append(
                {
                    "producer_id": active[0],
                    "generation_id": active[1],
                    "final_sequence": final_sequence,
                }
            )
        phase_step and phase_step("seals", database)
        for item in payload["assignments"]:
            columns = "producer_id,generation_id,fence"
            staged = database.execute(
                f"SELECT {columns} FROM sensor_capture_assignments WHERE terrarium_id=? AND label=? AND slot='staged'",
                (item["terrarium_id"], item["label"]),
            ).fetchone()
            database.execute(
                "DELETE FROM sensor_capture_assignments WHERE terrarium_id=? AND label=? AND slot='active'",
                (item["terrarium_id"], item["label"]),
            )
            database.execute(
                "UPDATE sensor_capture_assignments SET slot='active' WHERE terrarium_id=? AND label=? AND slot='staged'",
                (item["terrarium_id"], item["label"]),
            )
            new_set.append(
                {
                    "terrarium_id": item["terrarium_id"],
                    "label": item["label"],
                    "producer_id": staged[0],
                    "generation_id": staged[1],
                    "fence": staged[2],
                }
            )
        phase_step and phase_step("pointer-changes", database)
        receipt_payload = {
            "contract_version": "bw07-activation-receipt-v2",
            "activation_id": activation_id,
            "node_id": node_id,
            "authorization_sha256": artifact_hash,
            "fence_grant_sha256": grant["artifact_sha256"],
            "final_sample_high_water": final_sample,
            "old_producer_watermarks": sorted(
                old_watermarks, key=lambda row: (row["producer_id"], row["generation_id"])
            ),
            "new_generation_set": sorted(
                new_set, key=lambda row: (row["terrarium_id"], row["label"])
            ),
            "committed_at": int(now()),
        }
        receipt = json.dumps(receipt_payload, ensure_ascii=False, separators=(",", ":")) + "\n"
        receipt_hash = hashlib.sha256(receipt.encode()).hexdigest()
        receipt_signature = hmac.new(
            secret,
            _length_prefixed(b"bw07-activation-receipt-v2", receipt_hash.encode("ascii")),
            hashlib.sha256,
        ).hexdigest()
        envelope = {
            "receipt": receipt,
            "receipt_sha256": receipt_hash,
            "signature": receipt_signature,
            "signing_credential_id": signer_id,
        }
        database.execute(
            "INSERT INTO sensor_activation_epochs VALUES (?,?,?,?,?)",
            (
                activation_id,
                node_id,
                authorization,
                json.dumps(envelope, separators=(",", ":")),
                str(int(now())),
            ),
        )
        phase_step and phase_step("receipt-insertion", database)
        database.commit()
        return envelope
    except Exception:
        database.rollback()
        raise


def canonical_json(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))
