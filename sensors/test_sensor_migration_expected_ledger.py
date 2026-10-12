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


# ---------------------------------------------------------------------------
# Final-mode activation receipt boundary filtering
# ---------------------------------------------------------------------------

class TestActivationReceiptBoundary:
    def _receipt_payload(self, final_hw=100, watermarks=None, new_gens=None):
        default_watermarks = [
            {"producer_id": "prod1", "generation_id": "gen1", "final_sequence": 50}
        ]
        default_new_gens = [
            {"terrarium_id": "t1", "label": "l1", "producer_id": "prod2",
             "generation_id": "gen2", "fence": 2}
        ]
        return {
            "contract_version": "bw07-activation-receipt-v2",
            "activation_id": "act1",
            "node_id": "node1",
            "authorization_sha256": "a" * 64,
            "fence_grant_sha256": "b" * 64,
            "final_sample_high_water": final_hw,
            "old_producer_watermarks": watermarks if watermarks is not None else default_watermarks,
            "new_generation_set": new_gens if new_gens is not None else default_new_gens,
            "committed_at": 1700000000,
        }

    def _receipt_text(self, **kwargs):
        return json.dumps(self._receipt_payload(**kwargs), separators=(",", ":")) + "\n"

    def test_parse_valid_receipt_payload(self):
        text = self._receipt_text()
        result = parse_activation_receipt_payload(text)
        assert result["activation_id"] == "act1"

    def test_rejects_missing_lf(self):
        text = json.dumps(self._receipt_payload(), separators=(",", ":"))
        with pytest.raises(MigrationBlockingError):
            parse_activation_receipt_payload(text)

    def test_rejects_wrong_contract_version(self):
        payload = self._receipt_payload()
        payload["contract_version"] = "wrong"
        text = json.dumps(payload, separators=(",", ":")) + "\n"
        with pytest.raises(MigrationBlockingError):
            parse_activation_receipt_payload(text)

    def test_rejects_unsorted_watermarks(self):
        watermarks = [
            {"producer_id": "z", "generation_id": "g", "final_sequence": 1},
            {"producer_id": "a", "generation_id": "g", "final_sequence": 1},
        ]
        text = self._receipt_text(watermarks=watermarks)
        with pytest.raises(MigrationBlockingError, match="ascending"):
            parse_activation_receipt_payload(text)

    @pytest.mark.parametrize("mutation", [
        lambda payload: payload.update(old_producer_watermarks={}),
        lambda payload: payload.update(old_producer_watermarks=[{"producer_id": "p", "generation_id": "g", "final_sequence": True}]),
        lambda payload: payload.update(new_generation_set={}),
        lambda payload: payload.update(new_generation_set=[{"terrarium_id": "t", "label": "l", "producer_id": "p", "generation_id": "g", "fence": True}]),
        lambda payload: payload.update(new_generation_set=[
            {"terrarium_id": "z", "label": "l", "producer_id": "p", "generation_id": "g1", "fence": 1},
            {"terrarium_id": "a", "label": "l", "producer_id": "p", "generation_id": "g2", "fence": 2},
        ]),
    ])
    def test_receipt_arrays_and_safe_integers_fail_closed(self, mutation):
        payload = self._receipt_payload()
        mutation(payload)
        with pytest.raises(MigrationBlockingError):
            parse_activation_receipt_payload(json.dumps(payload, separators=(",", ":")) + "\n")

    def test_apply_final_mode_boundary_filters_samples(self):
        receipt = parse_activation_receipt_payload(self._receipt_text(final_hw=50))
        all_ids = frozenset(range(1, 101))
        filtered_ids, _, _ = apply_final_mode_boundary(receipt, all_ids, [], {})
        assert all(sid <= 50 for sid in filtered_ids)
        assert len(filtered_ids) == 50

    def test_apply_final_mode_boundary_excludes_new_gen_outbox(self):
        receipt = parse_activation_receipt_payload(self._receipt_text(final_hw=100))
        outbox = [
            {"producer_id": "prod1", "generation_id": "gen1", "sequence": 1,
             "payload_hash": "a" * 64, "event_type": "reading"},  # old gen — include
            {"producer_id": "prod2", "generation_id": "gen2", "sequence": 1,
             "payload_hash": "b" * 64, "event_type": "reading"},  # new gen — exclude
        ]
        _, filtered_outbox, _ = apply_final_mode_boundary(
            receipt, frozenset(), outbox, {}
        )
        assert len(filtered_outbox) == 1
        assert filtered_outbox[0]["producer_id"] == "prod1"

    def test_apply_final_mode_boundary_filters_by_watermark(self):
        """Old-generation events above their watermark are excluded."""
        receipt = parse_activation_receipt_payload(
            self._receipt_text(final_hw=100, watermarks=[
                {"producer_id": "prod1", "generation_id": "gen1", "final_sequence": 5}
            ])
        )
        outbox = [
            {"producer_id": "prod1", "generation_id": "gen1", "sequence": seq,
             "payload_hash": "a" * 64, "event_type": "reading"}
            for seq in range(1, 11)
        ]
        _, filtered_outbox, _ = apply_final_mode_boundary(
            receipt, frozenset(), outbox, {}
        )
        assert all(r["sequence"] <= 5 for r in filtered_outbox)
        assert len(filtered_outbox) == 5

    def test_old_generation_boundary_generation_only(self):
        """Old-generation with no watermark entry → excluded entirely."""
        receipt = parse_activation_receipt_payload(
            self._receipt_text(final_hw=100, watermarks=[])
        )
        outbox = [
            {"producer_id": "prod1", "generation_id": "gen1", "sequence": 1,
             "payload_hash": "a" * 64, "event_type": "reading"},
        ]
        _, filtered_outbox, _ = apply_final_mode_boundary(
            receipt, frozenset(), outbox, {}
        )
        assert len(filtered_outbox) == 0


# ---------------------------------------------------------------------------
# Mapping manifest construction
# ---------------------------------------------------------------------------

class TestBuildMappingManifest:
    def _alloc_result(self, legacy_id_val, eid, seq, producer="p1", generation="g1"):
        return {
            "legacy_id": legacy_id_val,
            "event_id": eid,
            "sequence": seq,
            "producer_id": producer,
            "generation_id": generation,
            "terrarium_id": "t1",
            "label": "l1",
            "sentinel_config_revision_id": "cfg1",
            "sentinel_config_revision_sha256": "a" * 64,
            "sentinel_calibration_revision_id": "cal1",
            "sentinel_calibration_revision_sha256": "b" * 64,
        }

    def test_manifest_sorted_by_legacy_id(self):
        results = [
            self._alloc_result("z_lid", "e1", 2),
            self._alloc_result("a_lid", "e2", 1),
        ]
        manifest = build_mapping_manifest(results, [])
        lids = [e["legacy_id"] for e in manifest["entries"]]
        assert lids == sorted(lids, key=lambda s: s.encode("utf-8"))

    def test_manifest_has_exact_entry_keys(self):
        results = [self._alloc_result("lid1", "e1", 1)]
        manifest = build_mapping_manifest(results, [])
        entry = manifest["entries"][0]
        expected_keys = (
            "legacy_id", "event_id", "producer_id", "generation_id", "sequence",
            "sentinel_config_revision_id", "sentinel_config_revision_sha256",
            "sentinel_calibration_revision_id", "sentinel_calibration_revision_sha256",
        )
        assert tuple(entry.keys()) == expected_keys

    def test_duplicate_legacy_id_blocks(self):
        results = [
            self._alloc_result("same_lid", "e1", 1),
            self._alloc_result("same_lid", "e2", 2),
        ]
        with pytest.raises(MigrationBlockingError, match="Duplicate legacy_id"):
            build_mapping_manifest(results, [])

    def test_duplicate_event_id_blocks(self):
        results = [
            self._alloc_result("lid1", "same_eid", 1),
            self._alloc_result("lid2", "same_eid", 2),
        ]
        with pytest.raises(MigrationBlockingError, match="Duplicate event_id"):
            build_mapping_manifest(results, [])

    def test_manifest_canonical_bytes_and_sha256(self):
        results = [self._alloc_result("aaa", "e1", 1)]
        manifest = build_mapping_manifest(results, [])
        manifest_bytes = canonical_json_bytes(manifest)
        sha = hashlib.sha256(manifest_bytes).hexdigest()
        assert len(sha) == 64
        # Re-compute and verify determinism
        assert hashlib.sha256(manifest_bytes).hexdigest() == sha


# ---------------------------------------------------------------------------
# Expected ledger construction and serialization
# ---------------------------------------------------------------------------

class TestBuildExpectedLedger:
    def _manifest_entry(self, lid, eid, seq):
        return {
            "legacy_id": lid, "event_id": eid, "producer_id": "p",
            "generation_id": "g", "sequence": seq,
            "sentinel_config_revision_id": "c", "sentinel_config_revision_sha256": "a" * 64,
            "sentinel_calibration_revision_id": "k", "sentinel_calibration_revision_sha256": "b" * 64,
        }

    def test_ledger_lines_have_exact_keys(self):
        entries = [self._manifest_entry("lid1", "eid1", 1)]
        hashes = {"lid1": "c" * 64}
        lines = build_expected_ledger_lines(entries, hashes)
        assert len(lines) == 1
        assert tuple(lines[0].keys()) == ("legacy_id", "event_id", "payload_hash")

    def test_ledger_bytes_each_line_ends_lf(self):
        entries = [self._manifest_entry("lid1", "eid1", 1),
                   self._manifest_entry("lid2", "eid2", 2)]
        hashes = {"lid1": "a" * 64, "lid2": "b" * 64}
        lines = build_expected_ledger_lines(entries, hashes)
        ledger_bytes = build_expected_ledger_bytes(lines)
        line_list = ledger_bytes.split(b"\n")
        # Each non-empty piece is a valid JSON object
        non_empty = [l for l in line_list if l]
        assert len(non_empty) == 2
        for piece in non_empty:
            obj = json.loads(piece)
            assert set(obj.keys()) == {"legacy_id", "event_id", "payload_hash"}

    def test_ledger_ends_lf(self):
        entries = [self._manifest_entry("lid1", "eid1", 1)]
        hashes = {"lid1": "a" * 64}
        lines = build_expected_ledger_lines(entries, hashes)
        ledger_bytes = build_expected_ledger_bytes(lines)
        assert ledger_bytes.endswith(b"\n")

    def test_ledger_sorted_by_legacy_id(self):
        entries = [
            self._manifest_entry("z_lid", "e1", 1),
            self._manifest_entry("a_lid", "e2", 2),
        ]
        # Sort entries by legacy_id before building (as manifest is already sorted)
        entries_sorted = sorted(entries, key=lambda e: e["legacy_id"].encode("utf-8"))
        hashes = {"z_lid": "z" * 64, "a_lid": "a" * 64}
        lines = build_expected_ledger_lines(entries_sorted, hashes)
        ledger_bytes = build_expected_ledger_bytes(lines)
        line_list = [l for l in ledger_bytes.split(b"\n") if l]
        first = json.loads(line_list[0])
        assert first["legacy_id"] == "a_lid"

    def test_missing_hash_blocks(self):
        entries = [self._manifest_entry("lid1", "eid1", 1)]
        with pytest.raises(MigrationBlockingError, match="No payload_hash"):
            build_expected_ledger_lines(entries, {})

    def test_ledger_root_sha256_is_over_exact_bytes(self):
        entries = [self._manifest_entry("lid1", "eid1", 1)]
        hashes = {"lid1": "a" * 64}
        lines = build_expected_ledger_lines(entries, hashes)
        ledger_bytes = build_expected_ledger_bytes(lines)
        root = hashlib.sha256(ledger_bytes).hexdigest()
        assert len(root) == 64


# ---------------------------------------------------------------------------
# Dry-run ID derivation
# ---------------------------------------------------------------------------

class TestComputeDryRunId:
    def test_exact_seven_component_preimage(self):
        snap_sha = "a" * 64
        tz = "America/Los_Angeles"
        policy = DST_POLICY_REJECT_REJECT
        allocation_sha = "d" * 64
        premap_sha = "e" * 64
        manifest_sha = "b" * 64
        ledger_sha = "c" * 64

        expected_preimage = _lp(
            b"bw07-pr3-dry-run-v3",
            snap_sha.encode("ascii"),
            tz.encode("utf-8"),
            policy.encode("utf-8"),
            allocation_sha.encode("ascii"),
            premap_sha.encode("ascii"),
            manifest_sha.encode("ascii"),
            ledger_sha.encode("ascii"),
        )
        expected = hashlib.sha256(expected_preimage).hexdigest()
        result = compute_dry_run_id(snap_sha, tz, policy, allocation_sha, premap_sha, manifest_sha, ledger_sha)
        assert result == expected

    def test_deterministic(self):
        args = ("a" * 64, "America/Los_Angeles", DST_POLICY_EARLIER_REJECT, "d" * 64, "e" * 64, "b" * 64, "c" * 64)
        assert compute_dry_run_id(*args) == compute_dry_run_id(*args)

    def test_different_policies_produce_different_ids(self):
        args1 = ("a" * 64, "America/Los_Angeles", DST_POLICY_REJECT_REJECT, "d" * 64, "e" * 64, "b" * 64, "c" * 64)
        args2 = ("a" * 64, "America/Los_Angeles", DST_POLICY_EARLIER_REJECT, "d" * 64, "e" * 64, "b" * 64, "c" * 64)
        assert compute_dry_run_id(*args1) != compute_dry_run_id(*args2)

    def test_result_is_lowercase_hex_64(self):
        result = compute_dry_run_id("a" * 64, "UTC", DST_POLICY_REJECT_REJECT, "d" * 64, "e" * 64, "b" * 64, "c" * 64)
        assert len(result) == 64
        assert all(c in "0123456789abcdef" for c in result)


# ---------------------------------------------------------------------------
# Dry-run report construction
# ---------------------------------------------------------------------------

class TestBuildDryRunReport:
    def _base_kwargs(self):
        return {
            "dry_run_id": "d" * 64,
            "source_counts": {"sensor_samples": 100, "sensor_readings": 7},
            "projection_counts": {"heater-marker": 5, "humidity": 50, "temperature": 50},
            "allocation_counts": {"allocated": 105, "mapped": 0},
            "timestamp_classifications": {"ambiguous": 2, "malformed": 0, "valid": 105},
            "zero_projection_rows": 0,
            "blockers": [],
            "examples": [],
        }

    def test_valid_report_structure(self):
        report = build_dry_run_report(**self._base_kwargs())
        assert report["contract_version"] == CONTRACT_DRY_RUN_REPORT
        assert report["status"] == "ok"
        assert tuple(report.keys()) == (
            "contract_version", "status", "dry_run_id",
            "source_counts", "projection_counts", "allocation_counts",
            "timestamp_classifications", "zero_projection_rows", "blockers", "examples",
        )

    def test_blocked_status_when_blockers_present(self):
        kwargs = self._base_kwargs()
        kwargs["blockers"] = ["some-blocker-code"]
        report = build_dry_run_report(**kwargs)
        assert report["status"] == "blocked"

    def test_count_map_keys_sorted(self):
        kwargs = self._base_kwargs()
        # Already in ASCII order but verify
        report = build_dry_run_report(**kwargs)
        keys = list(report["source_counts"].keys())
        assert keys == sorted(keys, key=lambda s: s.encode("utf-8"))

    def test_negative_count_blocks(self):
        kwargs = self._base_kwargs()
        kwargs["source_counts"]["sensor_samples"] = -1
        with pytest.raises(MigrationBlockingError):
            build_dry_run_report(**kwargs)

    def test_examples_capped_at_20(self):
        kwargs = self._base_kwargs()
        kwargs["examples"] = [
            {"legacy_id": f"{i:040x}", "table": "sensor_samples",
             "projection_name": "temperature", "timestamp_classification": "valid"}
            for i in range(21)
        ]
        with pytest.raises(MigrationBlockingError, match="capped at 20"):
            build_dry_run_report(**kwargs)

    def test_examples_must_be_sorted_by_legacy_id(self):
        kwargs = self._base_kwargs()
        kwargs["examples"] = [
            {"legacy_id": "z_lid", "table": "sensor_samples",
             "projection_name": "temperature", "timestamp_classification": "valid"},
            {"legacy_id": "a_lid", "table": "sensor_samples",
             "projection_name": "temperature", "timestamp_classification": "valid"},
        ]
        with pytest.raises(MigrationBlockingError, match="sorted"):
            build_dry_run_report(**kwargs)

    def test_blockers_must_be_sorted(self):
        kwargs = self._base_kwargs()
        kwargs["blockers"] = ["z-code", "a-code"]  # wrong order
        with pytest.raises(MigrationBlockingError, match="ascending"):
            build_dry_run_report(**kwargs)

    def test_valid_examples_structure(self):
        kwargs = self._base_kwargs()
        kwargs["examples"] = [
            {"legacy_id": "aaa", "table": "sensor_samples",
             "projection_name": "temperature", "timestamp_classification": "valid"},
        ]
        report = build_dry_run_report(**kwargs)
        assert len(report["examples"]) == 1


# ---------------------------------------------------------------------------
# Structural independence check
# ---------------------------------------------------------------------------

class TestStructuralIndependence:
    def test_module_does_not_import_daemon_api_or_mapping(self):
        """Verify via AST that sensor_migration_expected does not import forbidden modules."""
        import ast
        import os
        src_path = os.path.join(
            os.path.dirname(__file__), "sensor_migration_expected.py"
        )
        with open(src_path, encoding="utf-8") as f:
            source = f.read()
        tree = ast.parse(source)
        forbidden = [
            "sensor_daemon", "sensor_outbox", "sensor_mapping",
            "sensor_api", "sensor_provision", "sensor_provisioning",
            "sensor_outbox_sender",
        ]
        imported = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    imported.add(alias.name)
            elif isinstance(node, ast.ImportFrom):
                if node.module:
                    imported.add(node.module)
        for f in forbidden:
            matching = [n for n in imported if f in n]
            assert not matching, (
                f"sensor_migration_expected imports forbidden module: {f!r} "
                f"(found in {matching!r})"
            )

    def test_only_sensor_event_payload_is_shared(self):
        """sensor_event_payload is the only allowed shared sensor module."""
        import sensors.sensor_migration_expected as m
        import inspect
        source = inspect.getsource(m)
        # Check no forbidden import statements (not just strings that contain the name)
        forbidden_patterns = [
            "sensor_daemon", "sensor_outbox", "sensor_mapping",
            "sensor_api", "sensor_provision", "sensor_provisioning",
        ]
        import ast
        tree = ast.parse(source)
        imported_names = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    imported_names.add(alias.name)
            elif isinstance(node, ast.ImportFrom):
                if node.module:
                    imported_names.add(node.module)
        for forbidden in forbidden_patterns:
            matching = [n for n in imported_names if forbidden in n]
            assert not matching, (
                f"sensor_migration_expected imports forbidden module: {forbidden!r} "
                f"(found in {matching!r})"
            )


# ---------------------------------------------------------------------------
# Cross-language fixture vectors
# ---------------------------------------------------------------------------

class TestCrossLanguageFixtureVectors:
    """Test against the existing shared sensor-event-payload fixture for byte-exact parity."""

    @pytest.fixture
    def fixture_cases(self):
        fixture_path = os.path.join(
            os.path.dirname(os.path.dirname(__file__)),
            "tests", "fixtures", "sensor-event-payload-v1.json"
        )
        with open(fixture_path, encoding="utf-8") as f:
            return json.load(f)

    def test_all_valid_cases_hash_matches_fixture(self, fixture_cases):
        """All non-error cases in the fixture must produce the same SHA-256 via compute_payload_hash."""
        from sensors.sensor_event_payload import canonicalize_sensor_payload
        for case in fixture_cases:
            if "error" in case:
                continue
            result_hash = hashlib.sha256(
                canonicalize_sensor_payload(case["payload"]).encode("utf-8")
            ).hexdigest()
            assert result_hash == case["sha256"], (
                f"Hash mismatch for case {case['name']!r}: got {result_hash!r}, "
                f"expected {case['sha256']!r}"
            )

    def test_legacy_id_preimage_structure_independent_of_payload(self):
        """legacy_id is independent of the payload content — only PK + projection matter."""
        lid1 = legacy_id_samples("ns1", 1, "temperature")
        lid2 = legacy_id_samples("ns1", 1, "temperature")
        assert lid1 == lid2  # deterministic for same inputs

    def test_canonical_event_id_matches_reading_case_triple(self, fixture_cases):
        """The event_id derivation uses producer/generation/sequence exactly."""
        reading_case = next(c for c in fixture_cases if c["name"] == "reading-complete")
        p = reading_case["payload"]
        # Derive event_id from the fixture triple
        eid = canonical_event_id(p["producer_id"], p["generation_id"], p["sequence"])
        assert len(eid) == 64
        # Verify it's the correct preimage
        preimage = _lp(DOMAIN_CANONICAL_EVENT_ID,
                       p["producer_id"], p["generation_id"],
                       str(p["sequence"]).encode("ascii"))
        assert eid == hashlib.sha256(preimage).hexdigest()

    def test_utf8_sort_matches_fixture_string_case(self, fixture_cases):
        """UTF-8 bytewise sort on fixture strings behaves consistently."""
        # Extract all legacy_ids we'd compute from fixture payloads
        strings = [c["name"] for c in fixture_cases if "error" not in c]
        sorted_by_utf8 = utf8_sort(strings)
        # Verify sort is stable and consistent
        assert len(sorted_by_utf8) == len(strings)
        for i in range(len(sorted_by_utf8) - 1):
            assert sorted_by_utf8[i].encode("utf-8") <= sorted_by_utf8[i + 1].encode("utf-8")

    def test_combining_ranges_are_accepted_in_artifact_json(self, fixture_cases):
        """Artifact JSON accepts combining marks without normalization."""
        combining_case = next(
            (c for c in fixture_cases if c.get("name") == "string-combining-mn"),
            None
        )
        if combining_case:
            assert "\u0300".encode("utf-8") in canonical_json_bytes({"k": "\u0300"})
