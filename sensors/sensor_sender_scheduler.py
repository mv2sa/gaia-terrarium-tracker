"""Pure sender orchestration for sealed-generation fairness.

The transition store supplies sender objects whose assignment is an immutable
sealed envelope.  This module deliberately knows nothing about acquisition,
heaters, or provisioning.  It only persists the round-robin position and calls
the already-tested V1 sender.
"""

class SenderSchedulerUnavailable(RuntimeError):
    """Raised when the D2 cursor table has not been integrated."""

class SenderSchedulerContractError(RuntimeError):
    """Raised when scheduler scopes or cursor values violate the contract."""


class SensorSenderScheduler:
    """Spend eight sealed attempts, then give every active scope one attempt."""

    def __init__(self, store, *, sender_budget=8, cursor_name="default", fatal_predicate=None):
        if not 1 <= sender_budget <= 8:
            raise ValueError("sender_budget must be between 1 and 8")
        self.store = store
        self.sender_budget = sender_budget
        self.cursor_name = cursor_name
        self.fatal_predicate = fatal_predicate or (lambda error: error.__class__.__name__ == "HostileAckError")

    def _cursor_columns(self, database):
        exists = database.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='sensor_sender_cursor'").fetchone()
        if not exists:
            raise SenderSchedulerUnavailable("sensor_sender_cursor is unavailable")
        info = list(database.execute("PRAGMA table_info(sensor_sender_cursor)"))
        columns = {row[1] for row in info}
        pk = [row[1] for row in info if row[5]]
        if columns != {"cursor_name", "cursor"} or pk != ["cursor_name"]:
            raise SenderSchedulerUnavailable("sensor_sender_cursor has an incompatible shape")

    def _cursor(self, database):
        self._cursor_columns(database)
        database.execute("INSERT OR IGNORE INTO sensor_sender_cursor(cursor_name,cursor) VALUES (?,0)",
                         (self.cursor_name,))
        value = database.execute("SELECT cursor FROM sensor_sender_cursor WHERE cursor_name=?",
                                 (self.cursor_name,)).fetchone()[0]
        if isinstance(value, bool) or not isinstance(value, int) or value < 0:
            raise SenderSchedulerContractError("cursor must be a non-negative integer")
        return value

    def _advance_before_attempt(self, index, count):
        database = self.store.connect(self.store.db_path)
        try:
            database.execute("BEGIN IMMEDIATE")
            self._cursor(database)
            # Persist before transport: a crash loses a slot, never duplicates fairness.
            database.execute("UPDATE sensor_sender_cursor SET cursor=? WHERE cursor_name=?",
                             ((index + 1) % max(count, 1), self.cursor_name))
            database.commit()
        except Exception:
            database.rollback()
            raise
        finally:
            database.close()

    def run_cycle(self, sealed, active):
        """Run one cycle; entries are ``(scope_key, sender)`` pairs.

        A sender's false result or transport exception consumes its slot.  Active
        senders are always attempted once after the bounded sealed phase.
        """
        sealed = self._normalize(sealed)
        active = self._normalize(active)
        if not sealed and not active:
            return []
        results = []
        if sealed:
            database = self.store.connect(self.store.db_path)
            try:
                start = self._cursor(database) % len(sealed)
            finally:
                database.close()
            ordered = sealed[start:] + sealed[:start]
            for index, (scope, sender) in enumerate(ordered[:self.sender_budget]):
                self._advance_before_attempt((start + index) % len(sealed), len(sealed))
                try:
                    value = bool(sender.send_once())
                except Exception as error:  # slot is already consumed; preserve scheduler progress
                    if self.fatal_predicate(error):
                        raise
                    results.append((scope, False, error))
                else:
                    results.append((scope, value, None))
        for scope, sender in active:
            try:
                value = bool(sender.send_once())
            except Exception as error:
                if self.fatal_predicate(error):
                    raise
                results.append((scope, False, error))
            else:
                results.append((scope, value, None))
        return results

    @staticmethod
    def _normalize(entries):
        entries = list(entries)
        keys = [item[0] for item in entries]
        if any(not isinstance(key, str) for key in keys) or len(keys) != len(set(keys)):
            raise SenderSchedulerContractError("scope keys must be unique strings")
        return sorted(entries, key=lambda item: item[0])


__all__ = ["SensorSenderScheduler", "SenderSchedulerUnavailable", "SenderSchedulerContractError"]
