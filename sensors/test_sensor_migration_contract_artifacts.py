"""Tests for sensor_migration_expected.py — PR3a expected-ledger/allocation core.

Coverage:
- Identity vectors: legacy_id and canonical event_id length-prefixed derivations
- Unicode byte sorting
- Invalid canonical bytes
- All DST classes under hostile TZ
- Duplicates/fanout/zero/heater projection enumeration
- Predecessor proof completeness/secondary block
- Allocation exhaustion/duplicate triples
- Mapped exact/partial/hash/type/outbox reverse-map conflict
- Exact 16 premap concept generalized to exact manifest
- Final old/new generation boundary filtering
- Cross-language vectors using existing fixture
"""

import hashlib
import json
import os
import struct

import pytest

from sensors.sensor_migration_expected import (
    CONTRACT_ALLOCATION_POLICY,
    CONTRACT_DRY_RUN_REPORT,
    CONTRACT_PREMAP_EVIDENCE,
    CONTRACT_SENTINEL_REVISION,
    CONTRACT_SOURCE_MAPPING_PROOF,
    DOMAIN_CANONICAL_EVENT_ID,
    DOMAIN_LEGACY_EVENT,
    DST_POLICY_EARLIER_REJECT,
    DST_POLICY_LATER_REJECT,
    DST_POLICY_REJECT_REJECT,
    PROJ_HEATER_MARKER,
    PROJ_HUMIDITY,
    PROJ_TEMPERATURE,
    SENSOR_READINGS_PROJECTIONS,
    SENSOR_SAMPLES_PROJECTIONS,
    TS_AMBIGUOUS,
    TS_MALFORMED,
    TS_NONEXISTENT,
    TS_VALID,
    MigrationBlockingError,
    allocate_unmapped_sequences,
    apply_final_mode_boundary,
    build_dry_run_report,
    build_expected_ledger_bytes,
    build_expected_ledger_lines,
    build_legacy_heater_payload,
    build_legacy_reading_payload,
    build_mapping_manifest,
    canonical_event_id,
    canonical_json_bytes,
    canonical_json_sha256,
    check_reverse_map_corruption,
    classify_timestamp,
    compute_dry_run_id,
    compute_payload_hash,
    enumerate_sensor_readings_projections_with_map,
    enumerate_sensor_samples_projections,
    legacy_id,
    legacy_id_readings,
    legacy_id_samples,
    parse_activation_receipt_payload,
    parse_allocation_policy,
    parse_premap_evidence_manifest,
    parse_source_mapping_proof,
    resolve_timestamp,
    utf8_bytes_key,
    utf8_bytes_less,
    utf8_sort,
    utc_to_observed_at_str,
    validate_mapped_sample,
    verify_premap_exemptions,
)


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _lp(*parts):
    """Reproduce length-prefixed preimage for test verification."""
    result = bytearray()
    for part in parts:
        if isinstance(part, str):
            part = part.encode("utf-8")
        result += struct.pack(">Q", len(part))
        result += part
    return bytes(result)


def _make_sentinel_payload(kind, terrarium_id, label):
    """Build a valid sentinel payload string (canonical JSON+LF)."""
    payload = {
        "contract_version": CONTRACT_SENTINEL_REVISION,
        "revision_kind": kind,
        "provenance": "unknown",
        "terrarium_id": terrarium_id,
        "label": label,
    }
    return json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n"


def _scope(terrarium_id, label, producer_id, generation_id, seq_start=1, seq_end=1000):
    cfg_payload = _make_sentinel_payload("config", terrarium_id, label)
    cal_payload = _make_sentinel_payload("calibration", terrarium_id, label)
    return {
        "terrarium_id": terrarium_id,
        "label": label,
        "producer_id": producer_id,
        "producer_allocation": "existing_exact",
        "producer_node_id": "node-1",
        "generation_id": generation_id,
        "sequence_start": seq_start,
        "sequence_end": seq_end,
        "sentinel_config_revision_id": "cfg-" + producer_id,
        "sentinel_config_revision_sha256": hashlib.sha256(cfg_payload.encode()).hexdigest(),
        "sentinel_config_revision_payload": cfg_payload,
        "sentinel_calibration_revision_id": "cal-" + producer_id,
        "sentinel_calibration_revision_sha256": hashlib.sha256(cal_payload.encode()).hexdigest(),
        "sentinel_calibration_revision_payload": cal_payload,
    }


def _make_policy(scopes, source_namespace="ns1"):
    policy = {
        "contract_version": CONTRACT_ALLOCATION_POLICY,
        "source_namespace": source_namespace,
        "migration_principal_id": "migration-1",
        "scopes": scopes,
    }
    return (json.dumps(policy, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")


def _make_proof(sensor_readings_entries=None, source_namespace="ns1"):
    if sensor_readings_entries is None:
        sensor_readings_entries = [
            {"column": f"col{i}", "projection_name": SENSOR_READINGS_PROJECTIONS[i],
             "terrarium_id": "t1", "label": "l1", "unit": "C"}
            for i in range(8)
        ]
    proof = {
        "contract_version": CONTRACT_SOURCE_MAPPING_PROOF,
        "source_namespace": source_namespace,
        "evidence": [{"commit": "abc123", "claim": "reviewed column mappings"}],
        "sensor_samples": {
            "temperature": {"terrarium_source": "t1", "label_source": "top", "unit": "C"},
            "humidity": {"terrarium_source": "t1", "label_source": "top", "unit": "%"},
            "heater-marker": {
                "terrarium_source": "t1", "target_label": "heater",
                "state": "on", "reason": "scheduled",
            },
        },
        "sensor_readings": sensor_readings_entries,
        "sensor_readings_secondary": {"required_row_count": 0},
    }
    return (json.dumps(proof, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")


def _make_premap_manifest(entries, source_namespace="ns1"):
    manifest = {
        "contract_version": CONTRACT_PREMAP_EVIDENCE,
        "source_namespace": source_namespace,
        "entries": entries,
    }
    return (json.dumps(manifest, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")


def _premap_entry(producer_id, generation_id, sequence, payload_hash=None, event_type="reading"):
    return {
        "producer_id": producer_id,
        "generation_id": generation_id,
        "sequence": sequence,
        "payload_hash": payload_hash or ("a" * 64),
        "event_type": event_type,
    }


_PREMAP_PAIRS = (
    ("ambient-terrarium-room", "gen-1"), ("bicho-s-woodland-basking", "gen-1"),
    ("bicho-s-woodland-cold-side", "gen-1"), ("bicho-s-woodland-hot-side", "gen-1"),
    ("gaia-bask", "gen-1"), ("gaia-canopy", "gen-1"),
    ("gaia-forest-floor", "gen-1"), ("gaia-mid-height", "gen-1"),
)


def _reviewed_premap_entries():
    entries = [_premap_entry(producer, generation, sequence, f"{sequence:064x}")
               for producer, generation in _PREMAP_PAIRS for sequence in range(1, 63)]
    return sorted(entries, key=lambda entry: (entry["producer_id"].encode(),
                                               entry["generation_id"].encode(),
                                               str(entry["sequence"]).encode()))



# ---------------------------------------------------------------------------
# Allocation-policy parsing and validation
# ---------------------------------------------------------------------------

class TestParseAllocationPolicy:
    def test_valid_single_scope(self):
        scope = _scope("t1", "label1", "prod1", "gen1")
        policy_bytes = _make_policy([scope])
        result = parse_allocation_policy(policy_bytes)
        assert result["contract_version"] == CONTRACT_ALLOCATION_POLICY
        assert len(result["scopes"]) == 1

    def test_rejects_missing_lf(self):
        policy = {"contract_version": CONTRACT_ALLOCATION_POLICY,
                  "source_namespace": "ns1", "migration_principal_id": "migration-1", "scopes": []}
        raw = json.dumps(policy, separators=(",", ":")).encode("utf-8")  # no LF
        with pytest.raises(MigrationBlockingError):
            parse_allocation_policy(raw)

    def test_rejects_double_lf(self):
        policy = {"contract_version": CONTRACT_ALLOCATION_POLICY,
                  "source_namespace": "ns1", "migration_principal_id": "migration-1", "scopes": []}
        raw = (json.dumps(policy, separators=(",", ":")) + "\n\n").encode("utf-8")
        with pytest.raises(MigrationBlockingError):
            parse_allocation_policy(raw)

    def test_rejects_wrong_contract_version(self):
        policy = {"contract_version": "wrong",
                  "source_namespace": "ns1", "migration_principal_id": "migration-1", "scopes": []}
        raw = (json.dumps(policy, separators=(",", ":")) + "\n").encode("utf-8")
        with pytest.raises(MigrationBlockingError):
            parse_allocation_policy(raw)

    def test_rejects_wrong_key_order(self):
        # scopes before source_namespace
        raw = (json.dumps({"contract_version": CONTRACT_ALLOCATION_POLICY,
                           "scopes": [], "source_namespace": "ns1", "migration_principal_id": "migration-1"},
                          separators=(",", ":")) + "\n").encode("utf-8")
        with pytest.raises(MigrationBlockingError):
            parse_allocation_policy(raw)

    def test_rejects_duplicate_scope(self):
        scope = _scope("t1", "label1", "prod1", "gen1")
        scope2 = _scope("t1", "label1", "prod2", "gen2")
        policy_bytes = _make_policy([scope, scope2])
        with pytest.raises(MigrationBlockingError, match="Duplicate scope"):
            parse_allocation_policy(policy_bytes)

    def test_rejects_unsorted_scopes(self):
        scope1 = _scope("z_terrarium", "a", "prod1", "gen1")
        scope2 = _scope("a_terrarium", "a", "prod2", "gen2")
        # scope1 before scope2 — wrong UTF-8 order
        policy = {
            "contract_version": CONTRACT_ALLOCATION_POLICY,
            "source_namespace": "ns1",
            "migration_principal_id": "migration-1",
            "scopes": [scope1, scope2],
        }
        raw = (json.dumps(policy, separators=(",", ":")) + "\n").encode("utf-8")
        with pytest.raises(MigrationBlockingError):
            parse_allocation_policy(raw)

    def test_rejects_invalid_sequence_range(self):
        scope = _scope("t1", "label1", "prod1", "gen1", seq_start=100, seq_end=50)
        with pytest.raises(MigrationBlockingError):
            parse_allocation_policy(_make_policy([scope]))


class TestOperatorEvidenceFailClosed:
    @pytest.mark.parametrize("mutation", [
        lambda proof: proof.update(source_namespace=""),
        lambda proof: proof.update(evidence={}),
        lambda proof: proof["evidence"].append(dict(proof["evidence"][0])),
        lambda proof: proof.update(sensor_samples=[]),
        lambda proof: proof["sensor_samples"]["temperature"].update(unit=""),
        lambda proof: proof.update(sensor_readings=[]),
        lambda proof: proof["sensor_readings"][0].update(projection_name="wrong"),
        lambda proof: proof["sensor_readings"][1].update(column=proof["sensor_readings"][0]["column"]),
        lambda proof: proof.update(sensor_readings_secondary={"required_row_count": 1}),
    ])
    def test_source_mapping_proof_mutations_block(self, mutation):
        proof = json.loads(_make_proof())
        mutation(proof)
        with pytest.raises(MigrationBlockingError):
            parse_source_mapping_proof(canonical_json_bytes(proof))

    @pytest.mark.parametrize("mutation", [
        lambda manifest: manifest.update(source_namespace=""),
        lambda manifest: manifest.update(entries={}),
        lambda manifest: manifest["entries"][0].update(producer_id="bad id"),
        lambda manifest: manifest["entries"][0].update(sequence=True),
        lambda manifest: manifest["entries"][0].update(payload_hash="bad"),
        lambda manifest: manifest["entries"][0].update(event_type="unknown"),
    ])
    def test_premap_evidence_mutations_block(self, mutation):
        manifest = json.loads(_make_premap_manifest([_premap_entry("p", "g", 1)]))
        mutation(manifest)
        with pytest.raises(MigrationBlockingError):
            parse_premap_evidence_manifest(canonical_json_bytes(manifest))

    def test_rejects_sentinel_hash_mismatch(self):
        scope = _scope("t1", "label1", "prod1", "gen1")
        scope["sentinel_config_revision_sha256"] = "a" * 64  # wrong hash
        with pytest.raises(MigrationBlockingError):
            parse_allocation_policy(_make_policy([scope]))

    @pytest.mark.parametrize("mutation", [
        lambda policy: policy.update(migration_principal_id="bad id"),
        lambda policy: policy["scopes"][0].update(producer_allocation="invent"),
        lambda policy: policy["scopes"][0].update(producer_node_id="bad id"),
        lambda policy: policy["scopes"][0].update(terrarium_id=""),
        lambda policy: policy["scopes"][0].update(label=3),
        lambda policy: policy["scopes"][0].update(sequence_start=True),
        lambda policy: policy["scopes"][0].update(sentinel_config_revision_payload=3),
    ])
    def test_v2_reservation_fields_fail_closed(self, mutation):
        policy = json.loads(_make_policy([_scope("t1", "label1", "prod1", "gen1")]))
        mutation(policy)
        with pytest.raises(MigrationBlockingError):
            parse_allocation_policy(canonical_json_bytes(policy))

    @pytest.mark.parametrize("field,value", [
        ("contract_version", "wrong"), ("revision_kind", "calibration"),
        ("provenance", "known"), ("terrarium_id", "other"), ("label", "other"),
    ])
    def test_sentinel_payload_binding_fails_closed(self, field, value):
        scope = _scope("t1", "label1", "prod1", "gen1")
        payload = json.loads(scope["sentinel_config_revision_payload"])
        payload[field] = value
        scope["sentinel_config_revision_payload"] = json.dumps(payload, separators=(",", ":")) + "\n"
        scope["sentinel_config_revision_sha256"] = hashlib.sha256(scope["sentinel_config_revision_payload"].encode()).hexdigest()
        with pytest.raises(MigrationBlockingError):
            parse_allocation_policy(_make_policy([scope]))

    def test_rejects_sentinel_wrong_terrarium(self):
        scope = _scope("t1", "label1", "prod1", "gen1")
        # Tamper with the payload to have wrong terrarium_id
        bad_payload = _make_sentinel_payload("config", "wrong_terrarium", "label1")
        scope["sentinel_config_revision_payload"] = bad_payload
        scope["sentinel_config_revision_sha256"] = hashlib.sha256(bad_payload.encode()).hexdigest()
        with pytest.raises(MigrationBlockingError):
            parse_allocation_policy(_make_policy([scope]))

    def test_rejects_duplicate_producer_generation(self):
        scope1 = _scope("t1", "l1", "prod1", "gen1")
        scope2 = _scope("t2", "l2", "prod1", "gen1")  # same (producer, generation)
        # Sort correctly
        policy = {
            "contract_version": CONTRACT_ALLOCATION_POLICY,
            "source_namespace": "ns1",
            "migration_principal_id": "migration-1",
            "scopes": [scope1, scope2],
        }
        raw = (json.dumps(policy, separators=(",", ":")) + "\n").encode("utf-8")
        with pytest.raises(MigrationBlockingError, match="Duplicate.*producer_id.*generation_id"):
            parse_allocation_policy(raw)

    def test_valid_multiple_sorted_scopes(self):
        scope1 = _scope("aa", "l1", "prod1", "gen1")
        scope2 = _scope("bb", "l2", "prod2", "gen2")
        policy_bytes = _make_policy([scope1, scope2])
        result = parse_allocation_policy(policy_bytes)
        assert len(result["scopes"]) == 2


# ---------------------------------------------------------------------------
# Source-mapping-proof parsing
# ---------------------------------------------------------------------------

class TestParseSourceMappingProof:
    def test_valid_proof(self):
        proof_bytes = _make_proof()
        result = parse_source_mapping_proof(proof_bytes)
        assert result["contract_version"] == CONTRACT_SOURCE_MAPPING_PROOF

    def test_rejects_wrong_contract_version(self):
        proof = json.loads(_make_proof().decode("utf-8"))
        proof["contract_version"] = "wrong"
        raw = (json.dumps(proof, separators=(",", ":")) + "\n").encode("utf-8")
        with pytest.raises(MigrationBlockingError):
            parse_source_mapping_proof(raw)

    def test_rejects_non_empty_secondary(self):
        proof = json.loads(_make_proof().decode("utf-8"))
        proof["sensor_readings_secondary"]["required_row_count"] = 1
        raw = (json.dumps(proof, separators=(",", ":")) + "\n").encode("utf-8")
        with pytest.raises(MigrationBlockingError, match="required_row_count must be 0"):
            parse_source_mapping_proof(raw)

    def test_rejects_wrong_number_of_readings_entries(self):
        entries_7 = [
            {"column": f"col{i}", "projection_name": SENSOR_READINGS_PROJECTIONS[i],
             "terrarium_id": "t1", "label": "l1", "unit": "C"}
            for i in range(7)  # Only 7 instead of 8
        ]
        with pytest.raises(MigrationBlockingError, match="exactly 8"):
            parse_source_mapping_proof(_make_proof(sensor_readings_entries=entries_7))

    def test_rejects_wrong_projection_order(self):
        # Swap first two entries
        entries = [
            {"column": f"col{i}", "projection_name": SENSOR_READINGS_PROJECTIONS[i],
             "terrarium_id": "t1", "label": "l1", "unit": "C"}
            for i in range(8)
        ]
        entries[0], entries[1] = entries[1], entries[0]  # swap
        with pytest.raises(MigrationBlockingError, match="projection_name"):
            parse_source_mapping_proof(_make_proof(sensor_readings_entries=entries))

    def test_rejects_duplicate_column(self):
        entries = [
            {"column": "col0", "projection_name": SENSOR_READINGS_PROJECTIONS[i],
             "terrarium_id": "t1", "label": "l1", "unit": "C"}
            for i in range(8)
        ]
        with pytest.raises(MigrationBlockingError, match="Duplicate column"):
            parse_source_mapping_proof(_make_proof(sensor_readings_entries=entries))

    def test_rejects_missing_lf(self):
        proof = json.loads(_make_proof().decode("utf-8"))
        raw = json.dumps(proof, separators=(",", ":")).encode("utf-8")  # no LF
        with pytest.raises(MigrationBlockingError):
            parse_source_mapping_proof(raw)

    def test_rejects_unsorted_evidence(self):
        proof = json.loads(_make_proof().decode("utf-8"))
        proof["evidence"] = [
            {"commit": "zzz", "claim": "first"},
            {"commit": "aaa", "claim": "second"},
        ]
        raw = (json.dumps(proof, separators=(",", ":")) + "\n").encode("utf-8")
        with pytest.raises(MigrationBlockingError):
            parse_source_mapping_proof(raw)


# ---------------------------------------------------------------------------
# Premap evidence manifest parsing
# ---------------------------------------------------------------------------

class TestParsePremapEvidenceManifest:
    def _sorted_entries(self, entries):
        return sorted(entries, key=lambda e: (
            e["producer_id"].encode("utf-8"),
            e["generation_id"].encode("utf-8"),
            str(e["sequence"]).encode("utf-8"),
        ))

    def test_valid_496_entries(self):
        raw = _make_premap_manifest(_reviewed_premap_entries())
        result = parse_premap_evidence_manifest(raw)
        assert len(result["entries"]) == 496

    def test_rejects_duplicate_triple(self):
        entries = _reviewed_premap_entries()
        entries[-1] = dict(entries[0])
        raw = _make_premap_manifest(entries)
        with pytest.raises(MigrationBlockingError, match="Duplicate premap entry"):
            parse_premap_evidence_manifest(raw)

    def test_rejects_unsorted_entries(self):
        entries = _reviewed_premap_entries()
        entries[0], entries[1] = entries[1], entries[0]
        raw = _make_premap_manifest(entries)
        with pytest.raises(MigrationBlockingError, match="ascending"):
            parse_premap_evidence_manifest(raw)

    def test_rejects_zero_sequence(self):
        entries = [_premap_entry("p", "g", 0)]
        raw = _make_premap_manifest(entries)
        with pytest.raises(MigrationBlockingError):
            parse_premap_evidence_manifest(raw)

    def test_rejects_invalid_payload_hash(self):
        entries = [{"producer_id": "p", "generation_id": "g", "sequence": 1,
                    "payload_hash": "not64chars", "event_type": "reading"}]
        raw = _make_premap_manifest(entries)
        with pytest.raises(MigrationBlockingError):
            parse_premap_evidence_manifest(raw)

    def test_rejects_invalid_event_type(self):
        entries = [_premap_entry("p", "g", 1, event_type="unknown_type")]
        raw = _make_premap_manifest(entries)
        with pytest.raises(MigrationBlockingError):
            parse_premap_evidence_manifest(raw)

    def test_rejects_wrong_contract_version(self):
        manifest = {"contract_version": "wrong", "source_namespace": "ns1", "entries": []}
        raw = (json.dumps(manifest, separators=(",", ":")) + "\n").encode("utf-8")
        with pytest.raises(MigrationBlockingError):
            parse_premap_evidence_manifest(raw)

    def test_empty_manifest_rejected(self):
        raw = _make_premap_manifest([])
        with pytest.raises(MigrationBlockingError, match="496"):
            parse_premap_evidence_manifest(raw)

    @pytest.mark.parametrize("mutation", [
        lambda entries: entries[0].update(producer_id="unknown-producer"),
        lambda entries: entries[0].update(generation_id="other-generation"),
        lambda entries: entries[0].update(sequence=0),
        lambda entries: entries[0].update(payload_hash="bad"),
        lambda entries: entries[0].update(event_type="gap_marker"),
        lambda entries: entries.pop(),
    ])
    def test_exact_reviewed_cohort_mutations_block(self, mutation):
        entries = _reviewed_premap_entries()
        mutation(entries)
        with pytest.raises(MigrationBlockingError):
            parse_premap_evidence_manifest(_make_premap_manifest(entries))
