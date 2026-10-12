"""Raspberry Pi side implementation of BW-07 isolated sensor recovery.

Public facade coordinating candidate credential handling, attestation, atomic apply,
activation acknowledgment, post-activation tail replay, and old-server rejection guards.

Default OFF: all operations require an explicit enabled=True flag/config.
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
import sqlite3
import time
from typing import Any, Callable, Optional, Union

from sensors.sensor_recovery_protocol import RecoveryProtocolError

from sensors.sensor_recovery_pi_apply import (
    RecoveryDriftError,
    RecoveryStateError,
    acknowledge_activation,
    apply_recovery_authorization,
)
from sensors.sensor_recovery_pi_attest import (
    RecoveryAttestationError,
    RecoveryDisabledError,
    build_recovery_attestation,
    get_historical_seals,
    get_max_known_fences,
    get_outbox_sequence,
    get_sample_high_water,
    row_to_pointer,
)
from sensors.sensor_recovery_pi_credential import (
    load_candidate_credential,
    save_candidate_credential,
)
from sensors.sensor_recovery_pi_owner import load_owner_binding, save_owner_binding
from sensors.sensor_recovery_pi_guard import (
    OldServerRejectedError,
    validate_active_epoch_and_fence,
)
from sensors.sensor_recovery_pi_replay import (
    REPLAY_ROUTE,
    ReplayResult,
    ReplayTransportError,
    find_missing_outbox_intervals,
    run_recovery_replay,
)
from sensors.sensor_recovery_pi_schema import (
    RECOVERY_SCHEMA_SQL,
    init_recovery_schema,
)

__all__ = [
    "OldServerRejectedError",
    "RECOVERY_SCHEMA_SQL",
    "REPLAY_ROUTE",
    "RecoveryAttestationError",
    "RecoveryDisabledError",
    "RecoveryDriftError",
    "RecoveryPiConfig",
    "RecoveryPiManager",
    "RecoveryProtocolError",
    "RecoveryStateError",
    "ReplayResult",
    "ReplayTransportError",
    "acknowledge_activation",
    "apply_recovery_authorization",
    "build_recovery_attestation",
    "find_missing_outbox_intervals",
    "get_historical_seals",
    "get_max_known_fences",
    "get_outbox_sequence",
    "get_sample_high_water",
    "init_recovery_schema",
    "load_candidate_credential",
    "load_owner_binding",
    "row_to_pointer",
    "run_recovery_replay",
    "save_candidate_credential",
    "save_owner_binding",
    "validate_active_epoch_and_fence",
]


@dataclass(frozen=True)
class RecoveryPiConfig:
    """Configuration for BW-07 Raspberry Pi recovery. Default OFF."""

    enabled: bool = False
    credential_dir: Optional[Union[str, Path]] = None
    isolated_loopback: bool = False


class RecoveryPiManager:
    """Manages the full lifecycle of Raspberry Pi BW-07 recovery.

    Default-off: all mutating or transport methods fail closed unless enabled=True.
    Never prints or logs secret keys or credentials.
    """

    def __init__(
        self,
        database: sqlite3.Connection,
        config: Optional[RecoveryPiConfig] = None,
        *,
        clock: Optional[Callable[[], float]] = None,
        nonce_factory: Optional[Callable[[], str]] = None,
    ):
        self.database = database
        self.config = config or RecoveryPiConfig()
        self.clock = clock or time.time
        self.nonce_factory = nonce_factory

    @property
    def enabled(self) -> bool:
        return self.config.enabled

    @property
    def isolated_loopback(self) -> bool:
        return self.config.isolated_loopback

    def save_credential(self, credential_id: str, key_bytes: bytes) -> Path:
        if not self.config.credential_dir:
            raise ValueError("credential_dir must be configured")
        return save_candidate_credential(self.config.credential_dir, credential_id, key_bytes)

    def load_credential(self, credential_id: str) -> bytes:
        if not self.config.credential_dir:
            raise ValueError("credential_dir must be configured")
        return load_candidate_credential(self.config.credential_dir, credential_id)

    def save_owner_binding(self, binding: dict[str, str]) -> Path:
        if not self.config.credential_dir:
            raise ValueError("credential_dir must be configured")
        return save_owner_binding(self.config.credential_dir, binding)

    def load_owner_binding(self, credential_id: str) -> dict[str, str]:
        if not self.config.credential_dir:
            raise ValueError("credential_dir must be configured")
        return load_owner_binding(self.config.credential_dir, credential_id)

    def attest(
        self,
        pair_artifact: Any,
        *,
        candidate_key: Optional[bytes] = None,
        credential_id: Optional[str] = None,
        expected_b: Optional[dict[str, Any]] = None,
        context: Optional[dict[str, Any]] = None,
        known_fences: Optional[dict[tuple[str, str], int]] = None,
    ):
        binding_credential_id = credential_id or (
            expected_b.get("fresh_credential_id") if isinstance(expected_b, dict) else None
        )
        if not binding_credential_id:
            raise ValueError("credential_id is required to load the locally Owner-pinned B binding")
        pinned_b = self.load_owner_binding(binding_credential_id)
        if expected_b is not None and expected_b != pinned_b:
            raise RecoveryProtocolError("supplied B differs from the locally Owner-pinned binding")
        expected_b = pinned_b
        key = (
            candidate_key
            if candidate_key is not None
            else self.load_credential(credential_id or "")
        )
        return build_recovery_attestation(
            self.database,
            pair_artifact,
            candidate_key=key,
            expected_b=expected_b,
            context=context,
            clock=self.clock,
            nonce_factory=self.nonce_factory,
            known_fences=known_fences,
            enabled=self.enabled,
            isolated_loopback=self.isolated_loopback,
        )

    def apply(
        self,
        authorization_artifact: Any,
        *,
        context: dict[str, Any],
        candidate_key: Optional[bytes] = None,
        credential_id: Optional[str] = None,
        step: Optional[Callable[[str, sqlite3.Connection], None]] = None,
        known_fences: Optional[dict[tuple[str, str], int]] = None,
    ):
        key = (
            candidate_key
            if candidate_key is not None
            else self.load_credential(credential_id or "")
        )
        return apply_recovery_authorization(
            self.database,
            authorization_artifact,
            candidate_key=key,
            context=context,
            clock=self.clock,
            nonce_factory=self.nonce_factory,
            step=step,
            known_fences=known_fences,
            enabled=self.enabled,
            isolated_loopback=self.isolated_loopback,
        )

    def acknowledge(
        self,
        activation_ack_artifact: Any,
        *,
        candidate_key: Optional[bytes] = None,
        credential_id: Optional[str] = None,
        context: Optional[dict[str, Any]] = None,
    ) -> bool:
        key = (
            candidate_key
            if candidate_key is not None
            else self.load_credential(credential_id or "")
        )
        return acknowledge_activation(
            self.database,
            activation_ack_artifact,
            candidate_key=key,
            context=context,
            clock=self.clock,
            enabled=self.enabled,
            isolated_loopback=self.isolated_loopback,
        )

    def replay(
        self,
        operation_id: str,
        *,
        transport: Callable[[str, str, dict[str, str], bytes, float], Any],
        candidate_key: Optional[bytes] = None,
        credential_id: Optional[str] = None,
        context: Optional[dict[str, Any]] = None,
        batch_id_factory: Optional[Callable[[], str]] = None,
        max_events: int = 256,
        max_body_bytes: int = 1024 * 1024,
    ) -> ReplayResult:
        key = (
            candidate_key
            if candidate_key is not None
            else self.load_credential(credential_id or "")
        )
        return run_recovery_replay(
            self.database,
            operation_id,
            candidate_key=key,
            transport=transport,
            context=context,
            clock=self.clock,
            nonce_factory=self.nonce_factory,
            batch_id_factory=batch_id_factory,
            max_events=max_events,
            max_body_bytes=max_body_bytes,
            enabled=self.enabled,
            isolated_loopback=self.isolated_loopback,
        )

    def validate_message(
        self,
        *,
        credential_id: str,
        fence: int,
        terrarium_id: str,
        label: str,
        producer_id: str,
        generation_id: str,
        sequence: Optional[int] = None,
        gap_range_end: Optional[int] = None,
        endpoint: Optional[str] = None,
        operation_id: Optional[str] = None,
    ) -> bool:
        return validate_active_epoch_and_fence(
            self.database,
            credential_id=credential_id,
            fence=fence,
            terrarium_id=terrarium_id,
            label=label,
            producer_id=producer_id,
            generation_id=generation_id,
            sequence=sequence,
            gap_range_end=gap_range_end,
            endpoint=endpoint,
            operation_id=operation_id,
        )
