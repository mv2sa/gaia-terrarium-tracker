"""Single-pass, receipt-first configuration transition worker."""

import json
import time
import uuid
from enum import Enum

try:
    from .sensor_assignment_v3 import bytes_for, pointer_sort
except ImportError:
    from sensor_assignment_v3 import bytes_for, pointer_sort


class TransitionOutcome(str, Enum):
    IDLE = "idle"
    FETCHED = "fetched"
    STAGED = "staged"
    ACKNOWLEDGED = "acknowledged"
    SWITCHED = "switched"
    COMMITTED = "committed"
    PENDING = "pending"
    BLOCKED = "blocked"


def _default_provisioning_id():
    return str(uuid.uuid4())


class ConfigTransitionWorker:
    """Drive one transition without owning a scheduler or a transport."""

    def __init__(
        self,
        store,
        client,
        *,
        sync_enabled=False,
        provisioning_id_factory=None,
        sleep_fn=None,
    ):
        self.store = store
        self.client = client
        self.sync_enabled = sync_enabled
        self.provisioning_id_factory = provisioning_id_factory or _default_provisioning_id
        self.sleep_fn = sleep_fn or time.sleep

    def _pid(self):
        return self.provisioning_id_factory()

    def _receipt(self, operation_id, receipt):
        evidence = self.client.config_transition_receipt_with_evidence(
            self._pid(), operation_id, receipt
        )
        result = evidence.value
        if result["committed"] and result["state"] == "committed":
            self.store.commit_proof(
                operation_id,
                evidence.response_bytes,
                outer_signature=evidence.outer_signature,
                signer=evidence.signer,
            )
            return TransitionOutcome.COMMITTED
        return TransitionOutcome.PENDING

    def _recover(self, pending):
        operation_id, state = pending.operation_id, pending.state
        if state == "blocked":
            return TransitionOutcome.BLOCKED
        if state == "switched":
            receipt = self.store.replay(operation_id, "receipt")
            if receipt is None:
                raise ValueError("switched transition receipt is missing")
            return self._receipt(operation_id, receipt)

        operation_raw = self.store.replay(operation_id, "operation")
        if operation_raw is None:
            raise ValueError("unresolved transition operation is missing")
        operation = json.loads(operation_raw.decode())
        if state == "fetched":
            self.store.stage(operation_id)
            state = "staged"
        if state == "staged":
            staged = pointer_sort(
                [entry["new"] for kind in ("replaced", "added") for entry in operation[kind]]
            )
            evidence = self.client.config_transition_ack_with_evidence(
                self._pid(), operation, staged
            )
            self.store.acknowledge(operation_id, evidence.response_bytes)
            state = "acknowledged"
        if state == "acknowledged":
            receipt = self.store.switch(operation_id)
            return self._receipt(operation_id, receipt)
        raise ValueError("unsupported transition state")

    def _fetch(self, allow_publish):
        return self.client.config_transition_fetch_with_evidence(self._pid(), allow_publish)

    def run_once(self):
        pending = self.store.unresolved_operation()
        if pending is not None:
            outcome = self._recover(pending)
            if outcome in (TransitionOutcome.BLOCKED, TransitionOutcome.PENDING):
                return outcome.value

        # False reconciliation is deliberately performed even when sync is off.
        while True:
            evidence = self._fetch(False)
            if evidence.value["operation"] is None:
                break
            operation = evidence.value["operation"]
            # The client response is an envelope; retain the canonical operation bytes.
            canonical = bytes_for(operation)
            self.store.fetch(
                canonical,
                publication_bytes=canonical,
                publication_sha256=evidence.value["operation_sha256"],
                publication_signature=evidence.value["signature"],
                pinned_signer=evidence.value["signing_credential_id"],
                request_sha256=operation["request_sha256"],
                operation_set_sha256=operation["operation_set_sha256"],
                created_at=operation["created_at"],
                published_at=operation["published_at"],
            )
            outcome = self._recover(self.store.unresolved_operation())
            if outcome in (TransitionOutcome.BLOCKED, TransitionOutcome.PENDING):
                return outcome.value
            # Reconciliation must reach a null response before publication.

        if not self.sync_enabled:
            return TransitionOutcome.IDLE.value
        # The server rate-limits V3 fetches per node.  Leave a full second
        # between the final reconciliation fetch and the publication fetch.
        self.sleep_fn(1.0)
        evidence = self._fetch(True)
        if evidence.value["operation"] is None:
            return TransitionOutcome.IDLE.value
        operation = evidence.value["operation"]
        canonical = bytes_for(operation)
        self.store.fetch(
            canonical,
            publication_bytes=canonical,
            publication_sha256=evidence.value["operation_sha256"],
            publication_signature=evidence.value["signature"],
            pinned_signer=evidence.value["signing_credential_id"],
            request_sha256=operation["request_sha256"],
            operation_set_sha256=operation["operation_set_sha256"],
            created_at=operation["created_at"],
            published_at=operation["published_at"],
        )
        return self._recover(self.store.unresolved_operation()).value
