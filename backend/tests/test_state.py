import json
import sqlite3

import pytest

from newma_policy.store import SCHEMA, PolicyStore


def test_inspection_never_initializes_missing_state(tmp_path):
    from newma_policy.state import inspect_state
    path = tmp_path / "missing" / "policy.db"
    assert inspect_state(path)["status"] == "missing"
    assert not path.parent.exists()


def test_existing_policy_records_and_schema_are_inspected_read_only(tmp_path):
    from newma_policy.state import inspect_state
    path = tmp_path / "policy.db"
    store = PolicyStore(path)
    store.save_document("test", {"status": "available", "text": "测试正文", "fetchedAt": "2026-10-28T00:00:00Z"})
    before = path.stat().st_mtime_ns
    result = inspect_state(path)
    assert result["status"] == "ready" and result["dedicated"] is True
    assert result["counts"]["policy_documents"] == 1
    assert path.stat().st_mtime_ns == before
    with sqlite3.connect(path) as db:
        db.execute("CREATE TABLE another_project (value TEXT)")
    result = inspect_state(path)
    assert result["status"] == "ready" and result["dedicated"] is False
    assert result["counts"]["policy_documents"] == 1


def test_incomplete_schema_and_non_sqlite_are_not_usable(tmp_path):
    from newma_policy.state import inspect_state
    path = tmp_path / "policy.db"
    with sqlite3.connect(path) as db:
        db.execute("CREATE TABLE policy_events (id TEXT)")
    assert inspect_state(path)["status"] == "incomplete"
    path.write_bytes(b"not a SQLite database")
    assert inspect_state(path)["status"] == "unreadable"


def test_cli_check_is_read_only_and_managed_start_requires_existing_dedicated_state(tmp_path, monkeypatch, capsys):
    import newma_policy.app as app
    import uvicorn
    path = tmp_path / "policy.db"
    monkeypatch.setenv("POLICY_RESEARCH_DATABASE_PATH", str(path))
    monkeypatch.setattr("sys.argv", ["newma-policy", "--check-state"])
    with pytest.raises(SystemExit) as stopped:
        app.main()
    assert stopped.value.code == 2
    assert json.loads(capsys.readouterr().out)["status"] == "missing"
    assert not path.exists()
    calls = []
    monkeypatch.setattr(uvicorn, "run", lambda *args, **kwargs: calls.append(kwargs))
    monkeypatch.setattr("sys.argv", ["newma-policy", "--require-existing-state"])
    with pytest.raises(SystemExit):
        app.main()
    assert calls == [] and not path.exists()
    with sqlite3.connect(path) as db:
        db.executescript(SCHEMA)
    app.main()
    assert len(calls) == 1 and calls[0]["host"] == "127.0.0.1"
    with sqlite3.connect(path) as db:
        db.execute("CREATE TABLE other_project (id TEXT)")
    with pytest.raises(SystemExit):
        app.main()
    assert len(calls) == 1


@pytest.mark.parametrize("database", [None, "relative.db"])
def test_cli_preflight_requires_explicit_absolute_database(database, monkeypatch):
    from newma_policy.app import main
    monkeypatch.delenv("POLICY_RESEARCH_DATABASE_PATH", raising=False)
    if database:
        monkeypatch.setenv("POLICY_RESEARCH_DATABASE_PATH", database)
    monkeypatch.setattr("sys.argv", ["newma-policy", "--check-state"])
    with pytest.raises(SystemExit) as stopped:
        main()
    assert stopped.value.code == 2


def test_cli_does_not_open_unauthenticated_public_listener(tmp_path, monkeypatch):
    from newma_policy.app import main
    import uvicorn
    calls = []
    monkeypatch.setenv("POLICY_RESEARCH_DATABASE_PATH", str(tmp_path / "policy.db"))
    monkeypatch.setattr(uvicorn, "run", lambda *args, **kwargs: calls.append(kwargs))
    monkeypatch.setattr("sys.argv", ["newma-policy", "--host", "0.0.0.0"])
    with pytest.raises(SystemExit):
        main()
    assert calls == [] and not (tmp_path / "policy.db").exists()
