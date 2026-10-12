import sqlite3
from unittest.mock import Mock

import pytest

from sensors.sensor_sender_scheduler import (
    SenderSchedulerContractError, SenderSchedulerUnavailable, SensorSenderScheduler,
)


def store(tmp_path, schema=True):
    path = tmp_path / "scheduler.db"
    connection = sqlite3.connect(path)
    if schema and not connection.execute("SELECT 1 FROM sqlite_master WHERE name='sensor_sender_cursor'").fetchone():
        connection.execute("CREATE TABLE sensor_sender_cursor (cursor_name TEXT PRIMARY KEY, cursor INTEGER NOT NULL)")
    connection.commit(); connection.close()
    return type("Store", (), {"db_path": str(path), "connect": staticmethod(sqlite3.connect)})()


def entries(names, calls, value=False):
    return [(name, Mock(send_once=Mock(side_effect=lambda name=name: calls.append(name) or value))) for name in names]


def test_missing_and_incompatible_cursor_are_unavailable(tmp_path):
    with pytest.raises(SenderSchedulerUnavailable):
        SensorSenderScheduler(store(tmp_path, False)).run_cycle([("a", Mock())], [])
    db = store(tmp_path); connection = sqlite3.connect(db.db_path)
    connection.execute("DROP TABLE sensor_sender_cursor")
    connection.execute("CREATE TABLE sensor_sender_cursor (cursor_name TEXT PRIMARY KEY, wrong INTEGER)")
    connection.commit(); connection.close()
    with pytest.raises(SenderSchedulerUnavailable):
        SensorSenderScheduler(db).run_cycle([("a", Mock())], [])


def test_budget_and_duplicate_scope_validation(tmp_path):
    for budget in (0,9):
        with pytest.raises(ValueError): SensorSenderScheduler(store(tmp_path), sender_budget=budget)
    scheduler = SensorSenderScheduler(store(tmp_path))
    with pytest.raises(SenderSchedulerContractError): scheduler.run_cycle([("a", Mock()), ("a", Mock())], [])
    with pytest.raises(SenderSchedulerContractError): scheduler.run_cycle([(1, Mock())], [])


def test_eight_slots_failures_are_consumed_and_active_still_runs(tmp_path):
    calls = []
    scheduler = SensorSenderScheduler(store(tmp_path))
    sealed = entries([f"s{i}" for i in range(9)], calls, False)
    active = entries(["active"], calls, True)
    result = scheduler.run_cycle(sealed, active)
    assert calls == [f"s{i}" for i in range(8)] + ["active"]
    assert len(result) == 9


def test_cursor_advances_before_attempt_and_restarts_at_next_scope(tmp_path):
    db = store(tmp_path); calls = []
    first = entries(["a", "b", "c"], calls, False)
    scheduler = SensorSenderScheduler(db, sender_budget=2)
    scheduler.run_cycle(first, [])
    assert calls == ["a", "b"]
    connection = sqlite3.connect(db.db_path)
    assert connection.execute("SELECT cursor FROM sensor_sender_cursor").fetchone() == (2,)
    connection.close()
    calls.clear(); scheduler.run_cycle(entries(["a", "b", "c"], calls, False), [])
    assert calls == ["c", "a"]


def test_empty_and_cursor_type_rejected(tmp_path):
    db = store(tmp_path); scheduler = SensorSenderScheduler(db)
    assert scheduler.run_cycle([], []) == []
    connection = sqlite3.connect(db.db_path)
    connection.execute("INSERT INTO sensor_sender_cursor VALUES ('default', -1)")
    connection.commit(); connection.close()
    with pytest.raises(SenderSchedulerContractError): scheduler.run_cycle([("a", Mock())], [])


def test_active_only_cycle_does_not_require_cursor_table(tmp_path):
    db=store(tmp_path,False);calls=[];result=SensorSenderScheduler(db).run_cycle([],entries(["active"],calls,True));assert calls==["active"];assert result==[("active",True,None)]


def test_sender_exceptions_consume_slots_and_active_exceptions_are_recorded(tmp_path):
    db = store(tmp_path)
    sealed = [("a", Mock(send_once=Mock(side_effect=RuntimeError("old")))),
              ("b", Mock(send_once=Mock(return_value=True)))]
    active = [("active", Mock(send_once=Mock(side_effect=RuntimeError("active"))))]
    result = SensorSenderScheduler(db, sender_budget=2).run_cycle(sealed, active)
    assert [item[:2] for item in result] == [("a", False), ("b", True), ("active", False)]
    assert isinstance(result[0][2], RuntimeError)
    connection = sqlite3.connect(db.db_path)
    assert connection.execute("SELECT cursor FROM sensor_sender_cursor").fetchone() == (0,)
    connection.close()


def test_cursor_transaction_rolls_back_and_closes_on_update_failure(tmp_path):
    db = store(tmp_path)
    connection = sqlite3.connect(db.db_path)
    connection.execute("DROP TABLE sensor_sender_cursor")
    connection.execute("CREATE TABLE sensor_sender_cursor(cursor_name TEXT PRIMARY KEY,cursor INTEGER NOT NULL CHECK(cursor=0))")
    connection.commit()
    connection.close()
    scheduler = SensorSenderScheduler(db, sender_budget=1)
    with pytest.raises(sqlite3.IntegrityError):
        scheduler.run_cycle([("a", Mock(send_once=Mock())), ("b", Mock(send_once=Mock()))], [])
    connection = sqlite3.connect(db.db_path)
    assert connection.execute("SELECT cursor FROM sensor_sender_cursor").fetchone() is None
    connection.close()
