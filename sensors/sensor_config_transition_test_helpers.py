import hashlib
import sqlite3

from sensors import sensor_assignment_v3 as v3
from sensors.sensor_mapping import initialize_mapping
from sensors.sensor_outbox import SensorOutboxStore
from sensors.sensor_transition_store import TransitionStore

UUID = "01234567-89ab-4cde-8123-456789abcdef"


def rev(identifier, payload):
    return {
        "id": identifier,
        "sha256": hashlib.sha256(payload.encode()).hexdigest(),
        "payload": payload,
    }


def ptr(generation="g1", fence=1, channel=0):
    config = f'{{"channel":{channel},"terrarium":"terra","label":"temp"}}'
    cal = '{"temp_offset_c":0,"humidity_offset_pct":0}'
    return {
        "terrarium_id": "terra",
        "label": "temp",
        "producer_id": "p1",
        "generation_id": generation,
        "fence": fence,
        "config_revision": rev(f"c{generation}", config),
        "calibration_revision": rev(f"a{generation}", cal),
    }


def assignment(pointer):
    return {
        "terrarium_id": pointer["terrarium_id"],
        "label": pointer["label"],
        "producer_id": pointer["producer_id"],
        "generation_id": pointer["generation_id"],
        "fence": pointer["fence"],
        "config_revision_id": pointer["config_revision"]["id"],
        "config_revision_sha256": pointer["config_revision"]["sha256"],
        "calibration_revision_id": pointer["calibration_revision"]["id"],
        "calibration_revision_sha256": pointer["calibration_revision"]["sha256"],
    }


def operation(old=None, new=None, intent="save"):
    retained = []
    replaced = []
    added = []
    removed = []
    entry = {"terrarium_id": "terra", "label": "temp", "old": old, "new": new}
    if old and new:
        (retained if old == new else replaced).append(entry)
    elif new:
        added.append(entry)
    else:
        removed.append(entry)
    set_bytes = v3.operation_set(intent, retained, replaced, added, removed)
    return {
        "operation_id": UUID,
        "node_id": "node",
        "intent": intent,
        "base_version": "a" * 64,
        "desired_version": "b" * 64,
        "request_sha256": "c" * 64,
        "created_at": 1,
        "published_at": 2,
        "retained": retained,
        "replaced": replaced,
        "added": added,
        "removed": removed,
        "operation_set_sha256": v3.sha256(set_bytes),
    }


def database(tmp_path, old=None, step=None):
    path = tmp_path / "transition.db"
    if path.exists():
        path.unlink()
    db = sqlite3.connect(path)
    db.execute(
        "CREATE TABLE sensor_samples(id INTEGER PRIMARY KEY,timestamp TEXT,terrarium TEXT,label TEXT,temp_c REAL,humidity_pct REAL,heater_active INTEGER)"
    )
    db.execute(
        "CREATE TABLE sensor_capture_faults(id INTEGER PRIMARY KEY,reason TEXT,resolved INTEGER)"
    )
    active = (
        []
        if old is None
        else [
            (
                assignment(old),
                old["config_revision"]["payload"].encode(),
                old["calibration_revision"]["payload"].encode(),
            )
        ]
    )
    initialize_mapping(db, active, expected_scopes=[] if old is None else [("terra", "temp")])
    SensorOutboxStore(str(path), lambda *_: True).initialize(connection=db)
    db.commit()
    return db, TransitionStore(db, clock=lambda: 10, step=step)


def fetched(store, op):
    raw = v3.bytes_for(op)
    return store.fetch(
        raw,
        publication_bytes=raw,
        publication_sha256=v3.sha256(raw),
        publication_signature=b"sig",
        pinned_signer="cred",
        request_sha256=op["request_sha256"],
        operation_set_sha256=op["operation_set_sha256"],
        created_at=1,
        published_at=2,
    )


def ack_response(op):
    old_set = v3.pointer_sort(
        [
            entry["old"]
            for kind in ("retained", "replaced", "removed")
            for entry in op[kind]
            if entry["old"] is not None
        ]
    )
    new_set = v3.pointer_sort(
        [
            entry["new"]
            for kind in ("retained", "replaced", "added")
            for entry in op[kind]
            if entry["new"] is not None
        ]
    )
    authorization = {
        "contract_version": "bw07-config-activation-v1",
        "operation_id": UUID,
        "node_id": "node",
        "intent": op["intent"],
        "request_sha256": op["request_sha256"],
        "operation_set_sha256": op["operation_set_sha256"],
        "old_set": old_set,
        "new_set": new_set,
        "expires_at": v3.MAX_SAFE,
    }
    authorization_raw = v3.bytes_for(authorization, lf=True)
    authorization_hash = v3.sha256(authorization_raw)
    grant = {
        "contract_version": "bw07-config-fence-grant-v1",
        "operation_id": UUID,
        "node_id": "node",
        "authorization_sha256": authorization_hash,
        "operation_set_sha256": op["operation_set_sha256"],
        "old_set": old_set,
        "new_set": new_set,
        "granted_at_ms": 3,
        "expires_at": v3.MAX_SAFE,
    }
    grant_raw = v3.bytes_for(grant, lf=True)

    def envelope(raw):
        return {
            "artifact": raw.decode(),
            "sha256": v3.sha256(raw),
            "signing_credential_id": "cred",
            "signature": "a" * 64,
        }

    return {
        "mode": "config-transition-ack",
        "protocol_version": "v3",
        "node_id": "node",
        "operation_id": UUID,
        "operation_set_sha256": op["operation_set_sha256"],
        "authorization": envelope(authorization_raw),
        "grant": envelope(grant_raw),
    }


def acknowledge(store, op):
    return store.acknowledge(UUID, v3.bytes_for(ack_response(op)))
