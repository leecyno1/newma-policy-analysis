import json
import sqlite3
from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient

from newma_policy.app import create_app
from newma_policy.runtime import Settings
from newma_policy.service import policy_events
from newma_policy.store import PolicyStore


DAY = datetime.now(timezone(timedelta(hours=8))).date() - timedelta(days=1)
PARAMS = {"code": "512800.SH", "as_of": DAY.isoformat(), "industry": "银行"}


def seed(path, count=1):
    store = PolicyStore(path)
    for number in range(count):
        event = dict(policy_events(DAY)[0], id=f"bank-{number}", title="企业支持政策", summary="未包含行业条款的短摘要",
            date=DAY.isoformat(), status="published", discoveredBy="official-import",
            entities=[{"type":"industry", "displayName":"银行", "evidence":"信贷", "source":"rule"}])
        store.upsert_events([event])
        store.save_document(event["id"], {"text":"支持商业银行信贷投放", "status":"ready",
            "publishedAt":DAY.isoformat(), "fetchedAt":DAY.isoformat() + "T01:00:00Z"})
    store.record_source_runs([{"sourceId":"pbc", "status":"ok", "items":count}], DAY.isoformat() + "T02:00:00Z")
    return store


@pytest.mark.parametrize("kind", ["missing", "corrupt", "old-schema", "bad-json", "wrong-json-type"])
def test_unavailable_store_never_creates_repairs_or_claims_zero_matches(tmp_path, kind):
    path = tmp_path / "absent-parent" / "policy.sqlite3"
    if kind != "missing":
        path.parent.mkdir()
        if kind == "corrupt":
            path.write_bytes(b"Not a database")
        elif kind == "old-schema":
            with sqlite3.connect(path) as db:
                db.execute("CREATE TABLE policy_events(id TEXT PRIMARY KEY)")
        else:
            seed(path)
            with sqlite3.connect(path) as db:
                db.execute("UPDATE policy_events SET entities_json=?", ("{" if kind == "bad-json" else "{}",))
    with TestClient(create_app(Settings(database_path=path)), raise_server_exceptions=False) as client:
        response = client.get("/api/policy-analysis/market-evidence", params=PARAMS)
    assert response.status_code == 503
    assert "政策证据库" in response.json()["detail"]
    assert str(path) not in response.text
    if kind == "missing":
        assert not path.parent.exists()
    elif kind == "corrupt":
        assert path.read_bytes() == b"Not a database"
    elif kind == "old-schema":
        with sqlite3.connect(path) as db:
            assert [row[1] for row in db.execute("PRAGMA table_info(policy_events)")] == ["id"]
            assert db.execute("SELECT count(*) FROM sqlite_master WHERE type='table'").fetchone()[0] == 1


def test_evidence_uses_one_readonly_connection_for_full_text_and_coverage(tmp_path, monkeypatch):
    path = tmp_path / "policy.sqlite3"
    seed(path, 12)
    original = sqlite3.connect
    connections = []

    def connect(database, *args, **kwargs):
        assert kwargs.get("uri") is True and str(database).endswith("?mode=ro")
        # The request reads in FastAPI's worker; inspect closure from the test thread.
        db = original(database, *args, check_same_thread=False, **kwargs)
        connections.append(db)
        writes = {sqlite3.SQLITE_CREATE_TABLE, sqlite3.SQLITE_CREATE_INDEX, sqlite3.SQLITE_ALTER_TABLE,
                  sqlite3.SQLITE_INSERT, sqlite3.SQLITE_UPDATE, sqlite3.SQLITE_DELETE}
        db.set_authorizer(lambda action, *_: sqlite3.SQLITE_DENY if action in writes else sqlite3.SQLITE_OK)
        return db

    monkeypatch.setattr(sqlite3, "connect", connect)
    with TestClient(create_app(Settings(database_path=path))) as client:
        response = client.get("/api/policy-analysis/market-evidence", params=PARAMS)
    assert response.status_code == 200, response.text
    assert response.json()["matchedCount"] == 12
    assert response.json()["collectionCoverage"]["successfulSources"] == 1
    assert len(connections) == 1
    with pytest.raises(sqlite3.ProgrammingError, match="closed"):
        connections[0].execute("SELECT 1")


def test_documents_and_source_runs_share_the_event_snapshot(tmp_path, monkeypatch):
    path = tmp_path / "policy.sqlite3"
    seed(path)
    original = sqlite3.connect
    with original(path) as writer:
        writer.execute("PRAGMA journal_mode=WAL")
    changed = False

    def connect(database, *args, **kwargs):
        db = original(database, *args, **kwargs)

        def trace(sql):
            nonlocal changed
            if not changed and "SELECT d." in sql:
                changed = True
                with original(path) as writer:
                    writer.execute("UPDATE policy_documents SET payload_json=?", (json.dumps({"text":"只有机构名称：中国人民银行", "publishedAt":DAY.isoformat()}),))
                    writer.execute("UPDATE policy_source_runs SET status='failed'")
        db.set_trace_callback(trace)
        return db

    monkeypatch.setattr(sqlite3, "connect", connect)
    with TestClient(create_app(Settings(database_path=path))) as client:
        first = client.get("/api/policy-analysis/market-evidence", params=PARAMS).json()
        second = client.get("/api/policy-analysis/market-evidence", params=PARAMS).json()
    assert changed
    assert first["matchedCount"] == 1 and first["collectionCoverage"]["successfulSources"] == 1
    assert second["matchedCount"] == 0 and second["collectionCoverage"]["successfulSources"] == 0


def test_complete_but_empty_library_is_distinct_from_missing(tmp_path):
    path = tmp_path / "policy.sqlite3"
    seed(path)
    with sqlite3.connect(path) as db:
        for table in ("policy_events", "policy_documents", "policy_source_runs"):
            db.execute(f"DELETE FROM {table}")
    with TestClient(create_app(Settings(database_path=path))) as client:
        response = client.get("/api/policy-analysis/market-evidence", params=PARAMS)
    assert response.status_code == 200 and response.json()["matchedCount"] == 0
    assert response.json()["collectionCoverage"]["status"] == "uncollected"
