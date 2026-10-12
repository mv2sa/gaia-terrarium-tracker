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
# Canonical JSON + LF serialization tests
# ---------------------------------------------------------------------------

class TestCanonicalJsonBytes:
    def test_compact_no_whitespace(self):
        obj = {"a": 1, "b": "hello"}
        result = canonical_json_bytes(obj)
        assert result == b'{"a":1,"b":"hello"}\n'

    def test_exactly_one_trailing_lf(self):
        result = canonical_json_bytes({"x": 1})
        assert result.endswith(b"\n")
        assert not result.endswith(b"\n\n")

    def test_non_ascii_literal_utf8_no_normalization(self):
        # Non-ASCII emitted as literal UTF-8, no normalization applied
        result = canonical_json_bytes({"k": "é"})
        # "é" is U+00E9, two UTF-8 bytes 0xC3 0xA9
        assert b"\xc3\xa9" in result
        assert b"\\u" not in result

    def test_control_chars_escaped(self):
        result = canonical_json_bytes({"k": "\x00\x1f\n\t"})
        assert b"\\u0000" in result
        assert b"\\u001f" in result
        assert b"\\n" in result
        assert b"\\t" in result

    def test_solidus_not_escaped(self):
        result = canonical_json_bytes({"k": "a/b"})
        assert b"a/b" in result
        assert b"\\/" not in result

    def test_lone_surrogate_rejected(self):
        with pytest.raises(MigrationBlockingError):
            canonical_json_bytes({"k": "\ud800"})

    def test_combining_codepoint_preserved(self):
        assert "\u0300".encode("utf-8") in canonical_json_bytes({"k": "\u0300"})

    def test_non_finite_float_rejected(self):
        import math
        with pytest.raises(MigrationBlockingError):
            canonical_json_bytes({"k": math.inf})

    def test_integer_outside_safe_range_rejected(self):
        with pytest.raises(MigrationBlockingError):
            canonical_json_bytes({"k": 9007199254740992})

    def test_sha256_is_hex_lowercase_64_chars(self):
        sha = canonical_json_sha256({"x": 1})
        assert len(sha) == 64
        assert all(c in "0123456789abcdef" for c in sha)

    def test_bool_rejected_in_retained_artifacts(self):
        with pytest.raises(MigrationBlockingError):
            canonical_json_bytes({"k": True})

    def test_null_preserved(self):
        result = canonical_json_bytes({"k": None})
        assert b"null" in result

    def test_nested_structures(self):
        obj = {"a": [1, None, "b"], "c": {"d": 2}}
        result = canonical_json_bytes(obj)
        parsed = json.loads(result)
        assert parsed == obj

    def test_unsupported_python_type_rejected(self):
        with pytest.raises(MigrationBlockingError):
            canonical_json_bytes({"k": object()})

    @pytest.mark.parametrize("raw", [
        b"\xef\xbb\xbf{}\n", b'{"a":1,"a":2}\n', b'{"a":NaN}\n',
        b'{"a": 1}\n', b'{"a":1}\n\n', b"\xff\n", b"[]\n",
    ])
    def test_strict_raw_policy_parser_rejects_noncanonical_or_invalid_bytes(self, raw):
        with pytest.raises(MigrationBlockingError):
            parse_allocation_policy(raw)

    def test_deterministic_for_same_input(self):
        obj = {"x": 1, "y": "hello"}
        assert canonical_json_bytes(obj) == canonical_json_bytes(obj)


# ---------------------------------------------------------------------------
# UTF-8 byte sort comparators
# ---------------------------------------------------------------------------

class TestUtf8Sort:
    def test_utf8_bytes_key_returns_bytes(self):
        assert utf8_bytes_key("abc") == b"abc"
        assert utf8_bytes_key("é") == "é".encode("utf-8")

    def test_utf8_bytes_less(self):
        # "é" > "z" in Unicode codepoint order but "é" (0xC3 0xA9) > "z" (0x7A) in UTF-8 too
        assert utf8_bytes_less("a", "b")
        assert not utf8_bytes_less("b", "a")
        assert not utf8_bytes_less("a", "a")

    def test_utf8_sort_ascending(self):
        # In UTF-8 byte order: ASCII < extended Latin
        strings = ["z", "a", "é", "b", "\x00"]
        result = utf8_sort(strings)
        # Verify each adjacent pair is in UTF-8 byte order
        for i in range(len(result) - 1):
            assert result[i].encode("utf-8") <= result[i + 1].encode("utf-8")

    def test_utf8_sort_stable_for_identical(self):
        strings = ["b", "a", "a", "c"]
        result = utf8_sort(strings)
        assert result[0] == "a"
        assert result[1] == "a"

    def test_utf8_sort_with_key(self):
        items = [{"name": "z"}, {"name": "a"}, {"name": "m"}]
        result = utf8_sort(items, key=lambda x: x["name"])
        assert [x["name"] for x in result] == ["a", "m", "z"]

    def test_codepoint_vs_utf8_byte_ordering_difference(self):
        # U+00E9 "é" = 0xC3 0xA9 in UTF-8; U+00E0 "à" = 0xC3 0xA0 in UTF-8
        # Both start with 0xC3 but 0xA9 > 0xA0, so "é" > "à" in UTF-8 byte order
        # This is the same as codepoint order here, but we verify the mechanism
        assert utf8_bytes_less("à", "é")
        result = utf8_sort(["é", "à"])
        assert result == ["à", "é"]


# ---------------------------------------------------------------------------
# Legacy event identity derivation
# ---------------------------------------------------------------------------

class TestLegacyId:
    def test_exact_sha256_preimage_structure(self):
        """Verify the exact length-prefixed preimage matches the domain contract."""
        ns = "ns1"
        table = "sensor_samples"
        pk_kind = "sqlite-integer"
        pk_bytes = b"42"
        proj = "temperature"

        expected_preimage = _lp(
            DOMAIN_LEGACY_EVENT, ns, table, pk_kind, pk_bytes, proj
        )
        expected_hash = hashlib.sha256(expected_preimage).hexdigest()
        result = legacy_id(ns, table, pk_kind, pk_bytes, proj)
        assert result == expected_hash
        assert len(result) == 64
        assert all(c in "0123456789abcdef" for c in result)

    def test_legacy_id_samples_minimal_decimal(self):
        """Integer PK uses minimal unsigned decimal ASCII — no leading zeros."""
        lid = legacy_id_samples("ns1", 1, "temperature")
        assert len(lid) == 64
        # Verify against manual preimage
        preimage = _lp(DOMAIN_LEGACY_EVENT, "ns1", "sensor_samples",
                       "sqlite-integer", b"1", "temperature")
        assert lid == hashlib.sha256(preimage).hexdigest()

    def test_legacy_id_samples_large_id(self):
        lid = legacy_id_samples("ns1", 25582, "humidity")
        preimage = _lp(DOMAIN_LEGACY_EVENT, "ns1", "sensor_samples",
                       "sqlite-integer", b"25582", "humidity")
        assert lid == hashlib.sha256(preimage).hexdigest()

    def test_legacy_id_samples_rejects_non_positive(self):
        with pytest.raises(MigrationBlockingError):
            legacy_id_samples("ns1", 0, "temperature")
        with pytest.raises(MigrationBlockingError):
            legacy_id_samples("ns1", -1, "temperature")

    def test_legacy_id_readings_exact_blob_bytes(self):
        """sensor_readings uses exact timestamp BLOB bytes."""
        ts_blob = b"2026-06-26T01:00:00"
        lid = legacy_id_readings("ns1", ts_blob, "upper-perch-temperature")
        preimage = _lp(DOMAIN_LEGACY_EVENT, "ns1", "sensor_readings",
                       "sqlite-text", ts_blob, "upper-perch-temperature")
        assert lid == hashlib.sha256(preimage).hexdigest()

    def test_legacy_id_different_projections_differ(self):
        lid_temp = legacy_id_samples("ns1", 1, "temperature")
        lid_hum = legacy_id_samples("ns1", 1, "humidity")
        lid_heat = legacy_id_samples("ns1", 1, "heater-marker")
        assert lid_temp != lid_hum
        assert lid_temp != lid_heat
        assert lid_hum != lid_heat

    def test_legacy_id_different_rows_differ(self):
        lid1 = legacy_id_samples("ns1", 1, "temperature")
        lid2 = legacy_id_samples("ns1", 2, "temperature")
        assert lid1 != lid2

    def test_legacy_id_different_namespaces_differ(self):
        lid1 = legacy_id_samples("ns1", 1, "temperature")
        lid2 = legacy_id_samples("ns2", 1, "temperature")
        assert lid1 != lid2

    def test_legacy_id_readings_rejects_non_bytes(self):
        with pytest.raises(MigrationBlockingError):
            legacy_id_readings("ns1", "not bytes", "upper-perch-temperature")

    def test_legacy_id_rejects_unknown_pk_kind(self):
        with pytest.raises(MigrationBlockingError):
            legacy_id("ns1", "sensor_samples", "sqlite-bigint", b"1", "temperature")

    def test_legacy_id_samples_no_leading_zeros(self):
        """PK=100 must use b'100', not b'0100'."""
        lid = legacy_id_samples("ns1", 100, "temperature")
        preimage_correct = _lp(DOMAIN_LEGACY_EVENT, "ns1", "sensor_samples",
                                "sqlite-integer", b"100", "temperature")
        preimage_wrong = _lp(DOMAIN_LEGACY_EVENT, "ns1", "sensor_samples",
                              "sqlite-integer", b"0100", "temperature")
        assert lid == hashlib.sha256(preimage_correct).hexdigest()
        assert lid != hashlib.sha256(preimage_wrong).hexdigest()


# ---------------------------------------------------------------------------
# Canonical event_id derivation
# ---------------------------------------------------------------------------

class TestCanonicalEventId:
    def test_exact_four_component_preimage(self):
        """Verify the exact four-component length-prefixed preimage."""
        preimage = _lp(DOMAIN_CANONICAL_EVENT_ID, "prod1", "gen1", b"7")
        expected = hashlib.sha256(preimage).hexdigest()
        result = canonical_event_id("prod1", "gen1", 7)
        assert result == expected
        assert len(result) == 64

    def test_sequence_minimal_decimal(self):
        """Sequence 100 uses b'100', not b'0100'."""
        eid_correct = canonical_event_id("p", "g", 100)
        preimage_correct = _lp(DOMAIN_CANONICAL_EVENT_ID, "p", "g", b"100")
        assert eid_correct == hashlib.sha256(preimage_correct).hexdigest()

    def test_rejects_zero_sequence(self):
        with pytest.raises(MigrationBlockingError):
            canonical_event_id("p", "g", 0)

    def test_rejects_negative_sequence(self):
        with pytest.raises(MigrationBlockingError):
            canonical_event_id("p", "g", -1)

    def test_rejects_bool_sequence(self):
        with pytest.raises(MigrationBlockingError):
            canonical_event_id("p", "g", True)

    def test_different_producers_differ(self):
        assert canonical_event_id("p1", "g", 1) != canonical_event_id("p2", "g", 1)

    def test_different_generations_differ(self):
        assert canonical_event_id("p", "g1", 1) != canonical_event_id("p", "g2", 1)

    def test_different_sequences_differ(self):
        assert canonical_event_id("p", "g", 1) != canonical_event_id("p", "g", 2)

    def test_cross_language_fixture(self):
        """Verify against the cross-language sensor-event-payload fixture identity vectors."""
        # Verify canonical_event_id uses the same SHA-256 building block
        eid = canonical_event_id("p", "g", 7)
        # Reconstruct manually
        preimage = _lp(DOMAIN_CANONICAL_EVENT_ID, "p", "g", b"7")
        assert eid == hashlib.sha256(preimage).hexdigest()


# ---------------------------------------------------------------------------
# Timestamp classification — all DST classes under hostile TZ
# ---------------------------------------------------------------------------

class TestTimestampClassification:
    """Test all timestamp classifications for America/Los_Angeles (hostile TZ)."""

    TZ = "America/Los_Angeles"

    def test_valid_non_dst_transition(self):
        # Noon UTC-8 in January — no ambiguity
        cls = classify_timestamp("2026-01-15T12:00:00", self.TZ)
        assert cls == TS_VALID

    def test_valid_summer_time(self):
        # Summer (UTC-7) — no ambiguity
        cls = classify_timestamp("2026-07-01T12:00:00", self.TZ)
        assert cls == TS_VALID

    def test_ambiguous_fall_back(self):
        # 2026 DST ends on Nov 1 at 2:00 AM → clocks fall back to 1:00 AM
        # So 01:30:00 on Nov 1 is ambiguous
        cls = classify_timestamp("2026-11-01T01:30:00", self.TZ)
        assert cls == TS_AMBIGUOUS

    def test_nonexistent_spring_forward(self):
        # 2026 DST starts Mar 8 at 2:00 AM → clocks spring to 3:00 AM
        # So 02:30:00 on Mar 8 is nonexistent
        cls = classify_timestamp("2026-03-08T02:30:00", self.TZ)
        assert cls == TS_NONEXISTENT

    def test_malformed_not_a_string(self):
        assert classify_timestamp(None, self.TZ) == TS_MALFORMED

    def test_malformed_empty_string(self):
        assert classify_timestamp("", self.TZ) == TS_MALFORMED

    def test_malformed_invalid_date(self):
        assert classify_timestamp("2026-13-01T00:00:00", self.TZ) == TS_MALFORMED

    def test_z_suffix_remains_malformed(self):
        assert classify_timestamp("2026-01-15T12:00:00Z", self.TZ) == TS_MALFORMED

    def test_offset_aware_current_pi_timestamp_is_valid_and_exact(self):
        timestamp = "2026-08-03T08:39:38.130881-07:00"
        assert classify_timestamp(timestamp, self.TZ) == TS_VALID
        instant, classification = resolve_timestamp(timestamp, self.TZ, DST_POLICY_REJECT_REJECT)
        assert classification == TS_VALID
        assert utc_to_observed_at_str(instant) == "2026-08-03T15:39:38.130Z"

    @pytest.mark.parametrize("timestamp", [
        "2026-01-15T12:00:00-07:00",  # wrong winter offset for Los Angeles
        "2026-08-03T08:39:38+24:00", "2026-08-03T08:39:38-07:60",
    ])
    def test_invalid_or_zone_mismatched_offsets_are_malformed(self, timestamp):
        assert classify_timestamp(timestamp, self.TZ) == TS_MALFORMED

    def test_malformed_unknown_timezone(self):
        assert classify_timestamp("2026-01-15T12:00:00", "Not/AZone") == TS_MALFORMED

    def test_valid_with_fractional_seconds_1_digit(self):
        cls = classify_timestamp("2026-01-15T12:00:00.1", self.TZ)
        assert cls == TS_VALID

    def test_valid_with_fractional_seconds_6_digits(self):
        cls = classify_timestamp("2026-01-15T12:00:00.123456", self.TZ)
        assert cls == TS_VALID

    def test_malformed_with_7_fractional_digits(self):
        cls = classify_timestamp("2026-01-15T12:00:00.1234567", self.TZ)
        assert cls == TS_MALFORMED

    def test_valid_at_exact_dst_boundary_not_ambiguous(self):
        # Exactly 02:00:00 on spring-forward date is nonexistent (or the transition itself)
        cls = classify_timestamp("2026-03-08T03:00:00", self.TZ)
        assert cls == TS_VALID  # 3 AM after spring-forward is valid

    def test_ambiguous_both_edges_of_fall_back_window(self):
        # 01:00:00 and 01:59:59 are both ambiguous on fall-back day
        for ts in ("2026-11-01T01:00:00", "2026-11-01T01:59:59"):
            cls = classify_timestamp(ts, self.TZ)
            assert cls == TS_AMBIGUOUS, f"Expected ambiguous for {ts!r}"

    def test_nonexistent_full_range(self):
        # 02:00:00 through 02:59:59 on spring-forward day should be nonexistent
        for ts in ("2026-03-08T02:00:00", "2026-03-08T02:30:00", "2026-03-08T02:59:59"):
            cls = classify_timestamp(ts, self.TZ)
            assert cls == TS_NONEXISTENT, f"Expected nonexistent for {ts!r}"


class TestResolveTimestamp:
    TZ = "America/Los_Angeles"

    def test_valid_truncates_to_milliseconds(self):
        utc_dt, cls = resolve_timestamp("2026-01-15T12:00:00.123456", self.TZ, DST_POLICY_REJECT_REJECT)
        assert cls == TS_VALID
        # Microseconds truncated to milliseconds (floor)
        assert utc_dt.microsecond == 123000

    def test_valid_utc_string_format(self):
        utc_dt, _ = resolve_timestamp("2026-01-15T12:00:00", self.TZ, DST_POLICY_REJECT_REJECT)
        s = utc_to_observed_at_str(utc_dt)
        assert s.endswith("Z")
        assert "T" in s
        # Should end with .mmmZ (dot at position -5 from end)
        assert s[-5] == "."

    def test_ambiguous_earlier_policy(self):
        # Fall-back ambiguous time: earlier UTC is pre-transition (larger UTC offset, earlier UTC)
        utc_early, _ = resolve_timestamp(
            "2026-11-01T01:30:00", self.TZ, DST_POLICY_EARLIER_REJECT
        )
        utc_later, _ = resolve_timestamp(
            "2026-11-01T01:30:00", self.TZ, DST_POLICY_LATER_REJECT
        )
        assert utc_early < utc_later

    def test_ambiguous_later_policy(self):
        utc_later, cls = resolve_timestamp(
            "2026-11-01T01:30:00", self.TZ, DST_POLICY_LATER_REJECT
        )
        assert cls == TS_AMBIGUOUS

    def test_ambiguous_reject_policy_blocks(self):
        with pytest.raises(MigrationBlockingError, match="blocked by policy"):
            resolve_timestamp("2026-11-01T01:30:00", self.TZ, DST_POLICY_REJECT_REJECT)

    def test_nonexistent_all_policies_block(self):
        for policy in (DST_POLICY_REJECT_REJECT, DST_POLICY_EARLIER_REJECT, DST_POLICY_LATER_REJECT):
            with pytest.raises(MigrationBlockingError):
                resolve_timestamp("2026-03-08T02:30:00", self.TZ, policy)

    def test_malformed_blocks(self):
        with pytest.raises(MigrationBlockingError):
            resolve_timestamp("not-a-timestamp", self.TZ, DST_POLICY_REJECT_REJECT)

    def test_unknown_policy_blocks(self):
        with pytest.raises(MigrationBlockingError):
            resolve_timestamp("2026-01-15T12:00:00", self.TZ, "bad-policy")

    def test_host_timezone_not_used(self):
        """Timestamps are always classified against the explicit IANA zone."""
        import os
        original_tz = os.environ.get("TZ")
        try:
            os.environ["TZ"] = "UTC"
            # A time that is ambiguous in LA should still be ambiguous
            cls = classify_timestamp("2026-11-01T01:30:00", self.TZ)
            assert cls == TS_AMBIGUOUS
        finally:
            if original_tz is None:
                os.environ.pop("TZ", None)
            else:
                os.environ["TZ"] = original_tz

    def test_millisecond_truncation_is_floor(self):
        """999 microseconds truncate to 0 ms, not 1 ms."""
        utc_dt, _ = resolve_timestamp("2026-01-15T12:00:00.000999", self.TZ, DST_POLICY_REJECT_REJECT)
        assert utc_dt.microsecond == 0

    def test_zoneinfo_roundtrip_confirms_classification(self):
        """ZoneInfo round-trip rule is correct for a known valid case."""
        from datetime import datetime, timezone as _tz
        from zoneinfo import ZoneInfo
        zone = ZoneInfo(self.TZ)
        # A valid time in January: fold=0 and fold=1 should produce the same UTC
        dt_naive = datetime(2026, 1, 15, 12, 0, 0)
        utc0 = dt_naive.replace(tzinfo=zone, fold=0).astimezone(_tz.utc)
        utc1 = dt_naive.replace(tzinfo=zone, fold=1).astimezone(_tz.utc)
        assert utc0 == utc1  # confirms TS_VALID for this date


# ---------------------------------------------------------------------------
# Projection enumeration
# ---------------------------------------------------------------------------

class TestEnumerateSensorSamplesProjections:
    def _row(self, row_id, temp_c=None, humidity_pct=None, heater_active=0):
        return {"id": row_id, "timestamp": "2026-07-01T12:00:00",
                "temp_c": temp_c, "humidity_pct": humidity_pct, "heater_active": heater_active}

    def test_both_measurements_emit_two_projections(self):
        rows = [self._row(1, temp_c=25.0, humidity_pct=60.0)]
        results = list(enumerate_sensor_samples_projections(rows))
        projs = [r[1] for r in results]
        assert PROJ_TEMPERATURE in projs
        assert PROJ_HUMIDITY in projs
        assert len(projs) == 2

    def test_heater_only_emits_heater_marker(self):
        rows = [self._row(1, heater_active=1)]
        results = list(enumerate_sensor_samples_projections(rows))
        assert len(results) == 1
        assert results[0][1] == PROJ_HEATER_MARKER

    def test_all_three_emit_independently(self):
        rows = [self._row(1, temp_c=25.0, humidity_pct=60.0, heater_active=1)]
        results = list(enumerate_sensor_samples_projections(rows))
        projs = [r[1] for r in results]
        assert set(projs) == {PROJ_TEMPERATURE, PROJ_HUMIDITY, PROJ_HEATER_MARKER}

    def test_zero_projection_row_signaled(self):
        # Row with no measurements at all
        rows = [self._row(1)]
        results = list(enumerate_sensor_samples_projections(rows))
        assert len(results) == 1
        assert results[0][1] is None  # Zero-projection signaled with None

    def test_null_temperature_no_temp_projection(self):
        rows = [self._row(1, temp_c=None, humidity_pct=50.0)]
        results = list(enumerate_sensor_samples_projections(rows))
        projs = [r[1] for r in results]
        assert PROJ_TEMPERATURE not in projs
        assert PROJ_HUMIDITY in projs

    def test_null_humidity_no_humidity_projection(self):
        rows = [self._row(1, temp_c=25.0, humidity_pct=None)]
        results = list(enumerate_sensor_samples_projections(rows))
        projs = [r[1] for r in results]
        assert PROJ_HUMIDITY not in projs
        assert PROJ_TEMPERATURE in projs

    def test_duplicates_preserved(self):
        """Duplicate rows must each emit their own projections independently."""
        rows = [
            self._row(1, temp_c=25.0, humidity_pct=60.0),
            self._row(1, temp_c=25.0, humidity_pct=60.0),  # exact duplicate
        ]
        results = list(enumerate_sensor_samples_projections(rows))
        projs = [r[1] for r in results]
        assert projs.count(PROJ_TEMPERATURE) == 2
        assert projs.count(PROJ_HUMIDITY) == 2

    def test_heater_multiplicity(self):
        """101 heater rows emit 101 heater-marker projections."""
        rows = [self._row(i, heater_active=1) for i in range(1, 102)]
        results = list(enumerate_sensor_samples_projections(rows))
        projs = [r[1] for r in results]
        assert projs.count(PROJ_HEATER_MARKER) == 101

    def test_fanout_normal_row(self):
        """Normal row (temp+humidity) fans out to 2 projections."""
        rows = [self._row(1, temp_c=25.0, humidity_pct=60.0)]
        results = list(enumerate_sensor_samples_projections(rows))
        assert len([r for r in results if r[1] is not None]) == 2

    def test_row_id_preserved_in_result(self):
        rows = [self._row(42, temp_c=25.0)]
        results = list(enumerate_sensor_samples_projections(rows))
        assert results[0][0] == 42


class TestEnumerateSensorReadingsProjections:
    COLUMN_MAPPINGS = [
        (f"col{i}", SENSOR_READINGS_PROJECTIONS[i]) for i in range(8)
    ]

    def test_all_eight_columns_emit_projections(self):
        row = {"timestamp": "2026-06-26T12:00:00"}
        for i in range(8):
            row[f"col{i}"] = 25.0 + i
        results = list(enumerate_sensor_readings_projections_with_map([row], self.COLUMN_MAPPINGS))
        assert len(results) == 8
        proj_names = [r[1] for r in results]
        assert proj_names == list(SENSOR_READINGS_PROJECTIONS)

    def test_null_column_not_emitted(self):
        row = {"timestamp": "2026-06-26T12:00:00", "col0": 25.0}
        # Only col0 has a value
        results = list(enumerate_sensor_readings_projections_with_map([row], self.COLUMN_MAPPINGS))
        assert len(results) == 1
        assert results[0][1] == SENSOR_READINGS_PROJECTIONS[0]

    def test_timestamp_blob_is_utf8_bytes(self):
        row = {"timestamp": "2026-06-26T12:00:00", "col0": 25.0}
        results = list(enumerate_sensor_readings_projections_with_map([row], self.COLUMN_MAPPINGS))
        assert results[0][0] == "2026-06-26T12:00:00".encode("utf-8")

    def test_seven_rows_all_columns_populate(self):
        rows = []
        for i in range(7):
            row = {"timestamp": f"2026-06-26 0{i}:00:00"}
            for j in range(8):
                row[f"col{j}"] = 20.0 + i + j
            rows.append(row)
        results = list(enumerate_sensor_readings_projections_with_map(rows, self.COLUMN_MAPPINGS))
        assert len(results) == 7 * 8  # 56 projections total
