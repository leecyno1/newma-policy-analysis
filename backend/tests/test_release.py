import json
from fastapi.testclient import TestClient

from newma_policy.app import create_app
from newma_policy.runtime import Settings
from newma_policy import release


def test_health_identity_is_process_fixed_and_independent_of_working_directory(tmp_path, monkeypatch):
    expected = release.process_release()
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("NEWMA_SOURCE_COMMIT", "f" * 40)
    monkeypatch.setattr(release, "load_release", lambda _path: {"sourceCommit": "f" * 40})
    with TestClient(create_app(Settings(database_path=tmp_path / "policy.db"))) as client:
        first = client.get("/api/health").json()
        assert first["release"] == expected
        assert first["runtime"]["instance"]["id"]
        assert first["runtime"]["instance"]["started_at"]
        first["release"]["sourceCommit"] = "mutated-client-copy"
        second = client.get("/api/health").json()
        assert second["release"] == expected
        assert first["runtime"] == second["runtime"]
        assert second["agent"] == "host-only" and not second["scheduledRefresh"]


def test_missing_or_other_project_release_remains_unknown(tmp_path):
    path = tmp_path / "_release.json"
    assert release.load_release(path)["sourceCommit"] is None
    path.write_text(json.dumps({"projectId": "industry-research", "sourceCommit": "a" * 40}), encoding="utf-8")
    assert release.load_release(path)["sourceCommit"] is None


def test_release_preserves_dirty_candidates_and_rejects_invalid_identity_fields(tmp_path):
    path = tmp_path / "_release.json"
    identity = {"projectId": "policy-analysis", "packageVersion": "0.5.0",
                "sourceCommit": "a" * 40, "sourceDirty": True}
    path.write_text(json.dumps(identity), encoding="utf-8")
    assert release.load_release(path) == identity
    path.write_text(json.dumps({**identity, "sourceCommit": "main", "sourceDirty": "false"}), encoding="utf-8")
    result = release.load_release(path)
    assert result["sourceCommit"] is None and result["sourceDirty"] is None
