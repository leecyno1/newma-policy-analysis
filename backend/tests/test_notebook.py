import sqlite3
from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi.testclient import TestClient

from newma_policy.app import create_app
from newma_policy.runtime import Settings


URL = "/api/policy-analysis/notebook/policy-1"


def draft(note="结论"):
    return {"policyId": "policy-1", "sourceUrl": "https://www.gov.cn/test", "savedAt": "client-time",
            "documentRevision": 2, "state": "observing", "note": note, "observation": "反证",
            "nextReview": "2026-11-10", "report": {"policyId": "policy-1", "title": "合成政策", "mode": "rule",
            "impactAnalysis": {"facts": [], "inferences": [], "uncertainties": []},
            "historicalComparison": {"matchedPolicies": [], "added": [], "removed": [], "shared": [], "note": "合成"},
            "transcriptComparison": {"status": "unavailable", "basis": "none", "note": "合成"},
            "sourceUrl": "https://www.gov.cn/test", "document": {"revision": 2, "text": "全文", "paragraphs": ["段落"]}}}


def test_local_notebook_save_reopen_and_conflict_without_public_db(tmp_path):
    settings = Settings(database_path=tmp_path / "policy.sqlite3")
    notebook = tmp_path / "policy.notebook.sqlite3"
    with TestClient(create_app(settings)) as client:
        assert client.get(URL).status_code == 404
        assert not notebook.exists()
        saved = client.put(URL, json={"expectedRevision": 0, "value": draft()})
        assert saved.status_code == 200, saved.text
        record = saved.json()
        assert record["revision"] == 1
        assert record["value"]["savedAt"] != "client-time"
        assert record["value"]["report"]["document"] == {"revision": 2}
        assert client.get(URL).json() == record
        conflict = client.put(URL, json={"expectedRevision": 0, "value": draft("覆盖")})
        assert conflict.status_code == 409
        assert client.get(URL).json() == record
    assert not settings.database_path.exists()
    with TestClient(create_app(settings)) as client:
        assert client.get(URL).json() == record
        updated = client.put(URL, json={"expectedRevision": 1, "value": draft("复核后结论")})
        assert updated.json()["revision"] == 2
    other = Settings(database_path=tmp_path / "other.sqlite3")
    with TestClient(create_app(other)) as client:
        assert client.get(URL).status_code == 404
    assert not (tmp_path / "other.notebook.sqlite3").exists()


def test_desk_and_bearer_cannot_use_local_notebook(tmp_path):
    settings = Settings(database_path=tmp_path / "policy.sqlite3", access_mode="desk",
                        desk_scope_url="http://127.0.0.1:8999/api/mods/runtime/policy-scope")
    with TestClient(create_app(settings)) as client:
        assert client.get(URL).status_code == 403
        assert client.put(URL, json={"expectedRevision": 0, "value": draft()}).status_code == 403
    with TestClient(create_app(Settings(database_path=settings.database_path))) as client:
        assert client.get(URL, headers={"Authorization": "Bearer test-only"}).status_code == 503
    assert list(tmp_path.iterdir()) == []


def test_notebook_rejects_wrong_policy_or_body_revision(tmp_path):
    with TestClient(create_app(Settings(database_path=tmp_path / "policy.db"))) as client:
        value = draft()
        value["report"]["policyId"] = "other"
        assert client.put(URL, json={"expectedRevision": 0, "value": value}).status_code == 422
        value = draft()
        value["documentRevision"] = 3
        assert client.put(URL, json={"expectedRevision": 0, "value": value}).status_code == 422
        assert client.put(URL.replace("policy-1", "other"), json={"expectedRevision": 0, "value": draft()}).status_code == 422
    assert list(tmp_path.iterdir()) == []


def test_corrupt_notebook_is_not_missing_or_overwritten(tmp_path):
    notebook = tmp_path / "notes.db"
    notebook.write_bytes(b"corrupt-notebook")
    settings = Settings(database_path=tmp_path / "policy.db", notebook_path=notebook)
    with TestClient(create_app(settings)) as client:
        assert client.get(URL).status_code == 503
        assert client.put(URL, json={"expectedRevision": 0, "value": draft()}).status_code == 503
    assert notebook.read_bytes() == b"corrupt-notebook"


def test_notebook_does_not_repurpose_public_database(tmp_path):
    database = tmp_path / "policy.db"
    with pytest.raises(ValueError):
        Settings(database_path=database, notebook_path=database)
    # Existing unrelated files must never be initialized as notebooks.
    notebook = tmp_path / "notes.db"
    with sqlite3.connect(notebook) as conn:
        conn.execute("CREATE TABLE private_data (value TEXT)")
    with TestClient(create_app(Settings(database_path=database, notebook_path=notebook))) as client:
        assert client.put(URL, json={"expectedRevision": 0, "value": draft()}).status_code == 503
    with sqlite3.connect(notebook) as conn:
        assert conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall() == [("private_data",)]


def test_two_editors_cannot_both_replace_the_same_revision(tmp_path):
    settings = Settings(database_path=tmp_path / "policy.db")
    with TestClient(create_app(settings)) as client:
        assert client.put(URL, json={"expectedRevision": 0, "value": draft()}).status_code == 200
    def save(note):
        with TestClient(create_app(settings)) as client:
            return client.put(URL, json={"expectedRevision": 1, "value": draft(note)}).status_code
    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sorted(pool.map(save, ["编辑者A", "编辑者B"])) == [200, 409]
    with TestClient(create_app(settings)) as client:
        record = client.get(URL).json()
        assert record["revision"] == 2
        assert record["value"]["note"] in {"编辑者A", "编辑者B"}


def test_first_conflict_does_not_leave_an_unusable_notebook(tmp_path):
    with TestClient(create_app(Settings(database_path=tmp_path / "policy.db"))) as client:
        assert client.put(URL, json={"expectedRevision": 5, "value": draft()}).status_code == 409
        assert client.get(URL).status_code == 404
        assert client.put(URL, json={"expectedRevision": 0, "value": draft()}).status_code == 200
