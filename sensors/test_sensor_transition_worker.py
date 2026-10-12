import importlib.util
import re
import sys
from types import SimpleNamespace

import pytest

from sensors import sensor_assignment_v3 as v3
from sensors.sensor_transition_worker import ConfigTransitionWorker, TransitionOutcome


PID = "01234567-89ab-4cde-8123-456789abcdef"


def op():
    pointer = {"terrarium_id": "terra", "label": "temp"}
    return {
        "operation_id": PID,
        "request_sha256": "r",
        "operation_set_sha256": "s",
        "created_at": 1,
        "published_at": 2,
        "replaced": [],
        "added": [],
    }


def ev(value, raw=b"response", sig=b"outer", signer="rotated"):
    return SimpleNamespace(value=value, response_bytes=raw, outer_signature=sig, signer=signer)


class Store:
    def __init__(self, pending=None):
        self.pending = pending
        self.calls = []
        self.receipt = b"receipt"
        self.operation = op()
        self.commit_fail = False

    def unresolved_operation(self):
        self.calls.append(("unresolved",))
        return self.pending

    def replay(self, operation_id, kind):
        self.calls.append(("replay", operation_id, kind))
        return self.receipt if kind == "receipt" else v3.bytes_for(self.operation)

    def stage(self, operation_id):
        self.calls.append(("stage", operation_id))
        self.pending = SimpleNamespace(operation_id=operation_id, state="staged")

    def acknowledge(self, operation_id, raw):
        self.calls.append(("acknowledge", operation_id, raw))
        self.pending = SimpleNamespace(operation_id=operation_id, state="acknowledged")

    def switch(self, operation_id):
        self.calls.append(("switch", operation_id))
        self.pending = SimpleNamespace(operation_id=operation_id, state="switched")
        return self.receipt

    def commit_proof(self, *args, **kwargs):
        self.calls.append(("commit_proof", args, kwargs))
        if self.commit_fail:
            self.commit_fail = False
            raise RuntimeError("crash")
        self.pending = None

    def fetch(self, *args, **kwargs):
        self.calls.append(("fetch", args, kwargs))
        self.pending = SimpleNamespace(operation_id=PID, state="fetched")


class Client:
    def __init__(self, responses, ack=None, receipt=None):
        self.responses = list(responses)
        self.acks = []
        self.receipts = []
        self.ack_response = ack or ev({"ack": True}, b"ack")
        self.receipt_response = receipt or ev({"committed": True, "state": "committed"})

    def config_transition_fetch_with_evidence(self, pid, publish):
        self.acks.append(("fetch", pid, publish))
        return self.responses.pop(0) if self.responses else null()

    def config_transition_ack_with_evidence(self, pid, operation, staged):
        self.acks.append(("ack", pid, operation, staged))
        return self.ack_response

    def config_transition_receipt_with_evidence(self, pid, operation_id, receipt):
        self.receipts.append((pid, operation_id, receipt))
        if isinstance(self.receipt_response, Exception):
            raise self.receipt_response
        return self.receipt_response


def worker(store, client, enabled=False, ids=None, sleep_fn=None):
    values = iter(ids or ["pid"])
    return ConfigTransitionWorker(store, client, sync_enabled=enabled,
                                  provisioning_id_factory=lambda: next(values, "pid"),
                                  sleep_fn=sleep_fn or (lambda _seconds: None))


def null():
    return ev({"operation": None})


def test_default_uuid4_and_receipt_first_for_disabled_and_enabled():
    store = Store(SimpleNamespace(operation_id=PID, state="switched"))
    client = Client([null()])
    result = ConfigTransitionWorker(store, client).run_once()
    assert result == "idle" and client.acks == [("fetch", client.acks[0][1], False)]
    assert re.fullmatch(r"[0-9a-f-]{36}", client.acks[0][1])
    store = Store(SimpleNamespace(operation_id=PID, state="blocked"))
    client = Client([])
    assert worker(store, client, True).run_once() == "blocked"
    assert client.acks == []


def test_missing_receipt_operation_and_unsupported_state():
    store = Store(SimpleNamespace(operation_id=PID, state="switched"))
    store.receipt = None
    with pytest.raises(ValueError, match="missing"):
        worker(store, Client([])).run_once()
    store = Store(SimpleNamespace(operation_id=PID, state="fetched"))
    store.replay = lambda operation_id, kind: None
    with pytest.raises(ValueError, match="operation is missing"):
        worker(store, Client([])).run_once()
    with pytest.raises(ValueError, match="unsupported"):
        worker(Store(SimpleNamespace(operation_id=PID, state="weird")), Client([])).run_once()


@pytest.mark.parametrize("state", ["fetched", "staged", "acknowledged"])
def test_restart_states_and_exact_staged_sort(state):
    pending = SimpleNamespace(operation_id=PID, state=state)
    store = Store(pending)
    client = Client([null()])
    result = worker(store, client, ids=["a", "b", "c"]).run_once()
    assert result == "idle"
    assert [x[0] for x in client.acks] == ["ack", "fetch"] if state != "acknowledged" else ["fetch"]


def test_staged_sort_and_added_entries():
    store = Store(SimpleNamespace(operation_id=PID, state="staged"))
    store.operation["added"] = [{"new": {"terrarium_id": "terra", "label": "temp"}}]
    client = Client([null()])
    assert worker(store, client).run_once() == "idle"
    assert client.acks[0][3] == [{"terrarium_id": "terra", "label": "temp"}]


def test_pending_receipt_retry_and_commit_proof_crash():
    pending = SimpleNamespace(operation_id=PID, state="switched")
    store = Store(pending); store.commit_fail = True
    client = Client([], receipt=ev({"committed": True, "state": "committed"}, b"exact", b"sig", "new"))
    with pytest.raises(RuntimeError):
        worker(store, client, ids=["receipt-1"]).run_once()
    assert client.acks == []
    assert worker(store, client, ids=["receipt-2"]).run_once() == "idle"
    proof = [x for x in store.calls if x[0] == "commit_proof"][-1]
    assert proof[1][0] == PID and proof[1][1] == b"exact" and proof[2] == {"outer_signature": b"sig", "signer": "new"}


def test_false_reconciliation_then_enabled_publish_and_fetch_fields():
    first = {"operation": {**op(), "created_at": 3, "published_at": 4}}
    first.update(operation_sha256="hash", signature="sig", signing_credential_id="signer")
    responses = [ev(first), null(), null(),]
    store = Store(); client = Client(responses); sleeps = []
    assert worker(store, client, True, ["f1", "f2", "p"], sleeps.append).run_once() == "idle"
    fetches = [x for x in store.calls if x[0] == "fetch"]
    assert fetches[0][2] == {"publication_bytes": v3.bytes_for(first["operation"]),
                             "publication_sha256": "hash", "publication_signature": "sig",
                             "pinned_signer": "signer", "request_sha256": "r", "operation_set_sha256": "s",
                             "created_at": 3, "published_at": 4}
    assert [x[2] for x in client.acks if x[0] == "fetch"] == [False, False, True]
    assert sleeps == [1.0]


def test_sync_disabled_does_not_sleep_or_publish():
    sleeps = []
    store = Store(); client = Client([null(), null()])
    assert worker(store, client, False, sleep_fn=sleeps.append).run_once() == "idle"
    assert [item[2] for item in client.acks if item[0] == "fetch"] == [False]
    assert sleeps == []


def test_pacing_exception_stops_before_publication_fetch():
    store = Store(); client = Client([null()])

    def fail_sleep(_seconds):
        raise RuntimeError("pacing interrupted")

    with pytest.raises(RuntimeError, match="pacing interrupted"):
        worker(store, client, True, sleep_fn=fail_sleep).run_once()
    assert [item[2] for item in client.acks if item[0] == "fetch"] == [False]


def test_published_full_flow_lost_ack_retry_and_pending_receipt():
    store = Store(); client = Client([null(), ev({"operation": op(), "operation_sha256": "h", "signature": "s", "signing_credential_id": "c"})], receipt=ev({"committed": False, "state": "switched"}))
    assert worker(store, client, True).run_once() == "pending"
    assert client.receipts
    store.pending = SimpleNamespace(operation_id=PID, state="staged")
    assert worker(store, client, True).run_once() == "pending"


def test_reconciled_operation_pending_stops_before_next_fetch():
    operation = op()
    store = Store()
    client = Client([ev({"operation": operation, "operation_sha256": "h", "signature": "s", "signing_credential_id": "c"}),], receipt=ev({"committed": False, "state": "switched"}))
    assert worker(store, client, ids=["fetch", "receipt"]).run_once() == "pending"
    assert [item[2] for item in client.acks if item[0] == "fetch"] == [False]


def test_errors_propagate_and_stop_later_calls():
    class Broken(Store):
        def unresolved_operation(self):
            raise OSError("boom")
    with pytest.raises(OSError):
        worker(Broken(), Client([])).run_once()
    class BrokenClient(Client):
        def config_transition_fetch_with_evidence(self, pid, publish):
            raise RuntimeError("network")
    store = Store(); client = BrokenClient([])
    with pytest.raises(RuntimeError):
        worker(store, client).run_once()
    assert store.calls == [("unresolved",)]


def test_flat_import_covers_fallback():
    path = __import__("pathlib").Path(__file__).with_name("sensor_transition_worker.py")
    spec = importlib.util.spec_from_file_location("flat_transition_worker", path)
    module = importlib.util.module_from_spec(spec)
    old = sys.modules.pop("sensors.sensor_assignment_v3", None)
    sys.path.insert(0, str(path.parent))
    try:
        spec.loader.exec_module(module)
    finally:
        sys.path.pop(0)
        if old is not None:
            sys.modules["sensors.sensor_assignment_v3"] = old
    assert module.TransitionOutcome.IDLE.value == "idle"
