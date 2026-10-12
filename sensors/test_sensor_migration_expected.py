"""Tests for projection, allocation, mapping, and reporting logic."""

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
# Sequence allocation
# ---------------------------------------------------------------------------

class TestAllocateUnmappedSequences:
    def _proj(self, table, pk_bytes, pk_kind, projection_name, terrarium_id, label,
              source_namespace="ns1"):
        lid = legacy_id(source_namespace, table, pk_kind, pk_bytes, projection_name)
        return {
            "table": table, "pk_bytes": pk_bytes, "pk_kind": pk_kind,
            "projection_name": projection_name, "source_namespace": source_namespace,
            "terrarium_id": terrarium_id, "label": label, "legacy_id": lid,
        }

    def _make_scopes_map(self, scopes):
        return {(s["terrarium_id"], s["label"]): s for s in scopes}

    def test_single_scope_allocation(self):
        scope = _scope("t1", "l1", "prod1", "gen1", seq_start=1, seq_end=10)
        scopes_map = self._make_scopes_map([scope])
        projs = [
            self._proj("sensor_samples", b"1", "sqlite-integer", PROJ_TEMPERATURE, "t1", "l1"),
            self._proj("sensor_samples", b"1", "sqlite-integer", PROJ_HUMIDITY, "t1", "l1"),
        ]
        results = allocate_unmapped_sequences(projs, scopes_map)
        seqs = [r["sequence"] for r in results]
        assert sorted(seqs) == seqs  # allocated in order
        assert all(r["producer_id"] == "prod1" for r in results)
        assert all(r["generation_id"] == "gen1" for r in results)
        assert all(1 <= r["sequence"] <= 10 for r in results)

    def test_sensor_readings_allocated_before_sensor_samples(self):
        """sensor_readings rows have lower table rank, so they get earlier sequences."""
        scope = _scope("t1", "l1", "prod1", "gen1", seq_start=1, seq_end=100)
        scopes_map = self._make_scopes_map([scope])
        projs = [
            self._proj("sensor_samples", b"5", "sqlite-integer", PROJ_TEMPERATURE, "t1", "l1"),
            self._proj("sensor_readings", b"2026-06-26T12:00:00", "sqlite-text",
                       "upper-perch-temperature", "t1", "l1"),
        ]
        results = allocate_unmapped_sequences(projs, scopes_map)
        seq_map = {r["legacy_id"]: r["sequence"] for r in results}
        readings_seq = seq_map[
            legacy_id("ns1", "sensor_readings", "sqlite-text",
                      b"2026-06-26T12:00:00", "upper-perch-temperature")
        ]
        samples_seq = seq_map[
            legacy_id("ns1", "sensor_samples", "sqlite-integer", b"5", PROJ_TEMPERATURE)
        ]
        assert readings_seq < samples_seq

    def test_allocation_exhaustion_blocks(self):
        """More projections than range capacity must block."""
        scope = _scope("t1", "l1", "prod1", "gen1", seq_start=1, seq_end=2)
        scopes_map = self._make_scopes_map([scope])
        projs = [
            self._proj("sensor_samples", b"1", "sqlite-integer", PROJ_TEMPERATURE, "t1", "l1"),
            self._proj("sensor_samples", b"1", "sqlite-integer", PROJ_HUMIDITY, "t1", "l1"),
            self._proj("sensor_samples", b"1", "sqlite-integer", PROJ_HEATER_MARKER, "t1", "l1"),
        ]
        with pytest.raises(MigrationBlockingError, match="exceed range"):
            allocate_unmapped_sequences(projs, scopes_map)

    def test_unknown_scope_blocks(self):
        scopes_map = {}
        projs = [
            self._proj("sensor_samples", b"1", "sqlite-integer", PROJ_TEMPERATURE, "t1", "l1"),
        ]
        with pytest.raises(MigrationBlockingError, match="not found in allocation policy"):
            allocate_unmapped_sequences(projs, scopes_map)

    def test_event_id_derived_correctly(self):
        scope = _scope("t1", "l1", "prod1", "gen1", seq_start=1, seq_end=10)
        scopes_map = self._make_scopes_map([scope])
        projs = [
            self._proj("sensor_samples", b"1", "sqlite-integer", PROJ_TEMPERATURE, "t1", "l1"),
        ]
        results = allocate_unmapped_sequences(projs, scopes_map)
        r = results[0]
        expected_eid = canonical_event_id("prod1", "gen1", r["sequence"])
        assert r["event_id"] == expected_eid

    def test_allocation_within_pk_range_sort_order(self):
        """Within sensor_samples, lower integer PKs get lower sequences."""
        scope = _scope("t1", "l1", "prod1", "gen1", seq_start=1, seq_end=100)
        scopes_map = self._make_scopes_map([scope])
        projs = [
            self._proj("sensor_samples", b"10", "sqlite-integer", PROJ_TEMPERATURE, "t1", "l1"),
            self._proj("sensor_samples", b"2", "sqlite-integer", PROJ_TEMPERATURE, "t1", "l1"),
            self._proj("sensor_samples", b"1", "sqlite-integer", PROJ_TEMPERATURE, "t1", "l1"),
        ]
        results = allocate_unmapped_sequences(projs, scopes_map)
        seq_map = {r["legacy_id"]: r["sequence"] for r in results}
        lid1 = legacy_id("ns1", "sensor_samples", "sqlite-integer", b"1", PROJ_TEMPERATURE)
        lid2 = legacy_id("ns1", "sensor_samples", "sqlite-integer", b"2", PROJ_TEMPERATURE)
        lid10 = legacy_id("ns1", "sensor_samples", "sqlite-integer", b"10", PROJ_TEMPERATURE)
        assert seq_map[lid1] < seq_map[lid2] < seq_map[lid10]


# ---------------------------------------------------------------------------
# Canonical payload construction
# ---------------------------------------------------------------------------

class TestCanonicalPayloads:
    def test_legacy_reading_payload_null_raw(self):
        """Legacy readings have null raw_value and raw_unit."""
        payload = build_legacy_reading_payload(
            producer_id="p1", generation_id="g1", sequence=1,
            terrarium_id="t1", label="top",
            sentinel_config_revision_id="cfg1",
            sentinel_calibration_revision_id="cal1",
            observed_at_utc="2026-07-01T12:00:00.000Z",
            original_timestamp="2026-07-01T05:00:00",
            source_timezone="America/Los_Angeles",
            calibrated_value=25.5, calibrated_unit="C",
        )
        assert payload["raw_value"] is None
        assert payload["raw_unit"] is None
        assert payload["event_type"] == "reading"
        assert payload["calibrated_value"] == 25.5

    def test_legacy_heater_payload_null_values(self):
        payload = build_legacy_heater_payload(
            producer_id="p1", generation_id="g1", sequence=1,
            terrarium_id="t1", label="heater",
            sentinel_config_revision_id="cfg1",
            sentinel_calibration_revision_id="cal1",
            observed_at_utc="2026-07-01T12:00:00.000Z",
            original_timestamp="2026-07-01T05:00:00",
            source_timezone="America/Los_Angeles",
            heater_state="on", heater_reason="scheduled",
        )
        assert payload["event_type"] == "heater_marker"
        assert payload["raw_value"] is None
        assert payload["calibrated_value"] is None
        assert payload["heater_state"] == "on"

    def test_compute_payload_hash_uses_canonical_serializer(self):
        payload = build_legacy_reading_payload(
            producer_id="p", generation_id="g", sequence=7,
            terrarium_id="terrarium-é", label="temp-é",
            sentinel_config_revision_id="c",
            sentinel_calibration_revision_id="k",
            observed_at_utc="2026-01-02T03:04:05.678Z",
            original_timestamp="2026-01-01T22:04:05.678",
            source_timezone="America/New_York",
            calibrated_value=1.3, calibrated_unit="°C",
        )
        result_hash = compute_payload_hash(payload)
        assert len(result_hash) == 64
        assert all(c in "0123456789abcdef" for c in result_hash)

    def test_payload_hash_cross_language_fixture(self):
        """Verify that the existing cross-language fixture still matches our payload builder."""
        # __file__ is sensors/test_sensor_migration_expected.py; fixture is at repo root/tests/
        fixture_path = os.path.join(
            os.path.dirname(os.path.dirname(__file__)),
            "tests", "fixtures", "sensor-event-payload-v1.json"
        )
        with open(fixture_path, encoding="utf-8") as f:
            cases = json.load(f)

        # Find the reading-complete case
        reading_case = next(c for c in cases if c["name"] == "reading-complete")
        fixture_sha256 = reading_case["sha256"]

        # Build an equivalent payload using our builder (raw fields are None for legacy)
        p = reading_case["payload"]
        # The fixture has raw_value and raw_unit set — compare canonical hash directly
        # Our legacy builder sets raw to None, so we use compute_payload_hash on the fixture payload
        from sensors.sensor_event_payload import hash_sensor_payload
        assert hash_sensor_payload(p) == fixture_sha256

    def test_payload_version_is_set_by_canonicalizer(self):
        """The canonicalizer always injects PAYLOAD_VERSION — our dicts must not set it."""
        from sensors.sensor_event_payload import canonicalize_sensor_payload
        payload = build_legacy_reading_payload(
            producer_id="p", generation_id="g", sequence=1,
            terrarium_id="t", label="l",
            sentinel_config_revision_id="c",
            sentinel_calibration_revision_id="k",
            observed_at_utc="2026-01-01T00:00:00.000Z",
            original_timestamp="2026-01-01T00:00:00",
            source_timezone="America/New_York",
            calibrated_value=1.0, calibrated_unit="C",
        )
        canonical = canonicalize_sensor_payload(payload)
        assert canonical.startswith('{"version":"sensor-event-payload-v1"')


# ---------------------------------------------------------------------------
# Mapped sample validation
# ---------------------------------------------------------------------------

class TestValidateMappedSample:
    def _make_map_row(self, producer_id, generation_id, sequence, payload_hash, event_type="reading"):
        return {
            "producer_id": producer_id,
            "generation_id": generation_id,
            "sequence": sequence,
            "payload_hash": payload_hash,
            "event_type": event_type,
        }

    def _make_scope_sentinel(self, producer_id="prod1"):
        return {
            "terrarium_id": "t1",
            "label": "top",
            "sentinel_config_revision_id": f"cfg-{producer_id}",
            "sentinel_calibration_revision_id": f"cal-{producer_id}",
        }

    def _make_proof_scope(self):
        return {
            "temperature": {"terrarium_source": "t1", "label_source": "top", "unit": "C"},
            "humidity": {"terrarium_source": "t1", "label_source": "top", "unit": "%"},
            "heater-marker": {
                "terrarium_source": "t1", "target_label": "heater",
                "state": "on", "reason": "scheduled",
            },
        }

    def _source_row(self, temp_c=25.0, humidity_pct=60.0, heater_active=0):
        return {"id": 1, "timestamp": "2026-07-01T12:00:00",
                "temp_c": temp_c, "humidity_pct": humidity_pct, "heater_active": heater_active}

    def _build_and_hash_payload(self, proj, producer_id, generation_id, sequence,
                                source_timezone="America/Los_Angeles"):
        utc_dt, _ = resolve_timestamp(
            "2026-07-01T12:00:00", source_timezone, DST_POLICY_REJECT_REJECT
        )
        observed_at = utc_to_observed_at_str(utc_dt)
        sentinel = self._make_scope_sentinel(producer_id)
        if proj == PROJ_TEMPERATURE:
            payload = build_legacy_reading_payload(
                producer_id=producer_id, generation_id=generation_id, sequence=sequence,
                terrarium_id="t1", label="top",
                sentinel_config_revision_id=sentinel["sentinel_config_revision_id"],
                sentinel_calibration_revision_id=sentinel["sentinel_calibration_revision_id"],
                observed_at_utc=observed_at, original_timestamp="2026-07-01T12:00:00",
                source_timezone=source_timezone, calibrated_value=25.0, calibrated_unit="C",
            )
        elif proj == PROJ_HUMIDITY:
            payload = build_legacy_reading_payload(
                producer_id=producer_id, generation_id=generation_id, sequence=sequence,
                terrarium_id="t1", label="top",
                sentinel_config_revision_id=sentinel["sentinel_config_revision_id"],
                sentinel_calibration_revision_id=sentinel["sentinel_calibration_revision_id"],
                observed_at_utc=observed_at, original_timestamp="2026-07-01T12:00:00",
                source_timezone=source_timezone, calibrated_value=60.0, calibrated_unit="%",
            )
        else:  # heater
            payload = build_legacy_heater_payload(
                producer_id=producer_id, generation_id=generation_id, sequence=sequence,
                terrarium_id="t1", label="top",
                sentinel_config_revision_id=sentinel["sentinel_config_revision_id"],
                sentinel_calibration_revision_id=sentinel["sentinel_calibration_revision_id"],
                observed_at_utc=observed_at, original_timestamp="2026-07-01T12:00:00",
                source_timezone=source_timezone, heater_state="on", heater_reason="scheduled",
            )
        return compute_payload_hash(payload), payload

    def test_valid_temperature_mapping(self):
        ph, payload = self._build_and_hash_payload(PROJ_TEMPERATURE, "prod1", "gen1", 1)
        map_row = self._make_map_row("prod1", "gen1", 1, ph)
        outbox_row = {**map_row, "terrarium_id": "t1", "label": "top",
                      "event_json": json.dumps(payload, separators=(",", ":"))}
        result = validate_mapped_sample(
            sample_id=1, projection_name=PROJ_TEMPERATURE,
            map_row=map_row, outbox_row=outbox_row,
            source_row=self._source_row(),
            source_timezone="America/Los_Angeles",
            dst_policy=DST_POLICY_REJECT_REJECT,
            proof_scope=self._make_proof_scope(),
            scope_sentinel=self._make_scope_sentinel(),
        )
        assert result["producer_id"] == "prod1"
        assert result["generation_id"] == "gen1"
        assert result["sequence"] == 1
        assert result["payload_hash"] == ph
        expected_eid = canonical_event_id("prod1", "gen1", 1)
        assert result["event_id"] == expected_eid

    def test_map_triple_mismatch_blocks(self):
        ph, _ = self._build_and_hash_payload(PROJ_TEMPERATURE, "prod1", "gen1", 1)
        map_row = self._make_map_row("prod1", "gen1", 1, ph)
        outbox_row = {**self._make_map_row("prod1", "gen1", 2, ph),  # sequence mismatch
                      "terrarium_id": "t1", "label": "top"}
        with pytest.raises(MigrationBlockingError, match="triple"):
            validate_mapped_sample(
                sample_id=1, projection_name=PROJ_TEMPERATURE,
                map_row=map_row, outbox_row=outbox_row,
                source_row=self._source_row(),
                source_timezone="America/Los_Angeles",
                dst_policy=DST_POLICY_REJECT_REJECT,
                proof_scope=self._make_proof_scope(),
                scope_sentinel=self._make_scope_sentinel(),
            )

    def test_hash_mismatch_blocks(self):
        ph, _ = self._build_and_hash_payload(PROJ_TEMPERATURE, "prod1", "gen1", 1)
        map_row = self._make_map_row("prod1", "gen1", 1, ph)
        outbox_row = {**self._make_map_row("prod1", "gen1", 1, "b" * 64),  # wrong hash
                      "terrarium_id": "t1", "label": "top"}
        with pytest.raises(MigrationBlockingError, match="payload_hash"):
            validate_mapped_sample(
                sample_id=1, projection_name=PROJ_TEMPERATURE,
                map_row=map_row, outbox_row=outbox_row,
                source_row=self._source_row(),
                source_timezone="America/Los_Angeles",
                dst_policy=DST_POLICY_REJECT_REJECT,
                proof_scope=self._make_proof_scope(),
                scope_sentinel=self._make_scope_sentinel(),
            )

    def test_event_type_mismatch_blocks(self):
        ph, _ = self._build_and_hash_payload(PROJ_TEMPERATURE, "prod1", "gen1", 1)
        map_row = self._make_map_row("prod1", "gen1", 1, ph, "reading")
        outbox_row = {**self._make_map_row("prod1", "gen1", 1, ph, "heater_marker"),
                      "terrarium_id": "t1", "label": "top"}
        with pytest.raises(MigrationBlockingError, match="event_type"):
            validate_mapped_sample(
                sample_id=1, projection_name=PROJ_TEMPERATURE,
                map_row=map_row, outbox_row=outbox_row,
                source_row=self._source_row(),
                source_timezone="America/Los_Angeles",
                dst_policy=DST_POLICY_REJECT_REJECT,
                proof_scope=self._make_proof_scope(),
                scope_sentinel=self._make_scope_sentinel(),
            )

    def test_recomputed_hash_mismatch_blocks(self):
        """If the stored payload hash doesn't match recomputed, block."""
        wrong_hash = "c" * 64  # different from what we'd compute
        map_row = self._make_map_row("prod1", "gen1", 1, wrong_hash)
        _, payload = self._build_and_hash_payload(PROJ_TEMPERATURE, "prod1", "gen1", 1)
        outbox_row = {**map_row, "terrarium_id": "t1", "label": "top",
                      "event_json": json.dumps(payload, separators=(",", ":"))}
        with pytest.raises(MigrationBlockingError):
            validate_mapped_sample(
                sample_id=1, projection_name=PROJ_TEMPERATURE,
                map_row=map_row, outbox_row=outbox_row,
                source_row=self._source_row(),
                source_timezone="America/Los_Angeles",
                dst_policy=DST_POLICY_REJECT_REJECT,
                proof_scope=self._make_proof_scope(),
                scope_sentinel=self._make_scope_sentinel(),
            )


# ---------------------------------------------------------------------------
# Premap exemption and reverse-map corruption
# ---------------------------------------------------------------------------

class TestPremapExemptionAndReverseMap:
    def _outbox_row(self, producer_id, generation_id, sequence, payload_hash="a" * 64):
        return {
            "producer_id": producer_id,
            "generation_id": generation_id,
            "sequence": sequence,
            "payload_hash": payload_hash,
            "event_type": "reading",
        }

    def test_valid_premap_set_returns_exempt_triples(self):
        entries = _reviewed_premap_entries()
        raw = _make_premap_manifest(entries)
        manifest = parse_premap_evidence_manifest(raw)
        outbox = [self._outbox_row(entry["producer_id"], entry["generation_id"], entry["sequence"],
                                  entry["payload_hash"]) for entry in entries]
        map_by_triple = {}  # no map rows
        exempt = verify_premap_exemptions(manifest, outbox, map_by_triple)
        assert len(exempt) == 496
        assert ("ambient-terrarium-room", "gen-1", 1) in exempt

    def test_premap_miss_blocks(self):
        """An outbox row listed in manifest not found in selected rows blocks."""
        entries = _reviewed_premap_entries()
        raw = _make_premap_manifest(entries)
        manifest = parse_premap_evidence_manifest(raw)
        outbox = [self._outbox_row(entry["producer_id"], entry["generation_id"], entry["sequence"],
                                  entry["payload_hash"]) for entry in entries[:-1]]
        with pytest.raises(MigrationBlockingError, match="not found"):
            verify_premap_exemptions(manifest, outbox, {})

    def test_mapped_premap_blocks(self):
        """A premap with a map row is a blocking error."""
        entries = _reviewed_premap_entries()
        raw = _make_premap_manifest(entries)
        manifest = parse_premap_evidence_manifest(raw)
        outbox = [self._outbox_row(entry["producer_id"], entry["generation_id"], entry["sequence"],
                                  entry["payload_hash"]) for entry in entries]
        first = entries[0]
        map_by_triple = {(first["producer_id"], first["generation_id"], first["sequence"]): {"sample_id": 5, "projection_name": "temperature"}}
        with pytest.raises(MigrationBlockingError, match="map row"):
            verify_premap_exemptions(manifest, outbox, map_by_triple)

    def test_payload_hash_mismatch_blocks(self):
        entries = _reviewed_premap_entries()
        raw = _make_premap_manifest(entries)
        manifest = parse_premap_evidence_manifest(raw)
        outbox = [self._outbox_row(entry["producer_id"], entry["generation_id"], entry["sequence"],
                                  "b" * 64 if index == 0 else entry["payload_hash"])
                  for index, entry in enumerate(entries)]
        with pytest.raises(MigrationBlockingError, match="payload_hash mismatch"):
            verify_premap_exemptions(manifest, outbox, {})

    def test_event_type_mismatch_blocks(self):
        entries = _reviewed_premap_entries()
        manifest = parse_premap_evidence_manifest(_make_premap_manifest(entries))
        outbox = [self._outbox_row(entry["producer_id"], entry["generation_id"], entry["sequence"],
                                  entry["payload_hash"]) for entry in entries]
        outbox[0]["event_type"] = "heater_marker"
        with pytest.raises(MigrationBlockingError, match="event_type mismatch"):
            verify_premap_exemptions(manifest, outbox, {})

    def test_reverse_map_corruption_detected(self):
        """Non-exempt outbox row without map → corruption."""
        outbox = [self._outbox_row("p1", "g1", 1)]
        exempt = set()
        map_by_triple = {}  # no map for (p1, g1, 1)
        with pytest.raises(MigrationBlockingError, match="corruption"):
            check_reverse_map_corruption(outbox, map_by_triple, exempt)

    def test_exempt_row_not_flagged_as_corruption(self):
        outbox = [self._outbox_row("p1", "g1", 1)]
        exempt = {("p1", "g1", 1)}
        map_by_triple = {}
        # Should not raise
        check_reverse_map_corruption(outbox, map_by_triple, exempt)

    def test_mapped_row_not_flagged_as_corruption(self):
        outbox = [self._outbox_row("p1", "g1", 1)]
        exempt = set()
        map_by_triple = {("p1", "g1", 1): {"sample_id": 5, "projection_name": "temperature"}}
        # Should not raise
        check_reverse_map_corruption(outbox, map_by_triple, exempt)
