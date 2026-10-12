"""Additive recovery-owned completion over the bounded TransitionStore primitives.

This is the narrowly scoped split helper for the BW-07 recovery profile. It reuses the transition
store's atomic ``BEGIN IMMEDIATE`` mechanics, counter-seal codec, and capture-pointer row codec, but
it deliberately does not create a production v3 operation, does not write the v3 child FK table
``sensor_config_transition_sealed_assignments``, and does not write ``sensor_activation_epochs``.
"""

from __future__ import annotations


def complete_recovery_switch(
    store,
    *,
    seal_owner,
    old_pointers,
    new_assignments,
    receipt_old_seals,
    validate,
    persist,
    step=None,
):
    """Atomically commit counter seals, capture pointers, receipt, and trust for recovery.

    Both ``validate`` and ``persist`` are REQUIRED and are trusted, injected hooks that run inside the
    single ``BEGIN IMMEDIATE`` transaction:

    - ``validate(connection)`` runs immediately after the transaction begins and BEFORE any seal or
      pointer write. It must perform the recovery-owned authenticated immutability checks (complete
      active/staged maps, pointers, revisions, known fences, historical seal set, B binding, trust
      epoch) on the same connection and raise to refuse. Because it shares the transaction, a drift
      observed here and the switch are atomic.
    - ``persist(connection)`` runs after the seals and pointers are written, still inside the same
      transaction, to store the receipt bytes and trust-epoch switch.

    Callbacks MUST NOT commit, roll back, or otherwise escape the transaction; doing so would break
    atomicity. All other arguments feed the counter seal and pointer writes. ``seal_owner`` is stored
    as ``sensor_generation_seals.activation_id``. ``receipt_old_seals`` are cross-checked against the
    actual ``sensor_generation_seals`` rows (including real outbox gap ends) and duplicate
    producer/generation identities are refused.
    """
    if not callable(validate):
        raise ValueError("validate must be a callable transaction-local validator")
    if not callable(persist):
        raise ValueError("persist must be a callable transaction-local persistence hook")

    stop = step or store.step
    with store._transaction():
        # Transaction-local validation boundary: refuse before any seal or pointer write.
        validate(store.db)

        seals = _closing_seals(store, old_pointers)
        for pointer, final in seals:
            store._commit_counter_seal(
                seal_owner,
                {"terrarium_id": pointer["terrarium_id"], "label": pointer["label"]},
                pointer,
                final,
                store_envelope=False,
            )
        stop("sealed", store.db)

        actual = {
            (row[0], row[1]): row[2]
            for row in store.db.execute(
                "SELECT producer_id,generation_id,final_sequence FROM sensor_generation_seals"
            )
        }
        expected = {}
        for seal in receipt_old_seals:
            pointer = seal["pointer"]
            key = (pointer["producer_id"], pointer["generation_id"])
            if key in expected:
                raise ValueError("duplicate receipt seal identity")
            expected[key] = seal["final_sequence"]
        if expected != actual:
            raise ValueError("receipt old_seals do not match actual generation seals")

        for pointer in old_pointers:
            store.db.execute(
                "DELETE FROM sensor_capture_assignments WHERE terrarium_id=? AND label=? AND slot='active'",
                (pointer["terrarium_id"], pointer["label"]),
            )
        for pointer in new_assignments:
            store.db.execute(
                "INSERT INTO sensor_capture_assignments VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
                store._pointer_row(pointer, "active"),
            )
        stop("pointers-switched", store.db)

        result = persist(store.db)
        stop("pre-commit", store.db)
    stop("post-commit", store.db)
    return result


def _closing_seals(store, old_pointers):
    """Reuse the TransitionStore counter-seal codec for real outbox gap coverage.

    Builds ``replaced`` entries keyed by the closed pointer so ``store._closing_seals`` computes the
    actual ``sensor_outbox_sequences.last_sequence`` and validates every retained outbox row,
    including a gap marker's range end. No copied ``_final_sequence`` implementation.
    """
    entries = {
        "retained": [],
        "replaced": [
            {"terrarium_id": pointer["terrarium_id"], "label": pointer["label"], "old": pointer, "new": None}
            for pointer in old_pointers
        ],
        "added": [],
        "removed": [],
    }
    return [(old, final) for _entry, old, final in store._closing_seals(entries)]


__all__ = ["complete_recovery_switch"]
