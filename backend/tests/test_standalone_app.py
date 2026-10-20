from fastapi.testclient import TestClient

from newma_policy.app import create_app
from newma_policy.runtime import Settings


def test_standalone_keeps_policy_routes_without_agent_or_background_collection(tmp_path):
    app = create_app(Settings(database_path=tmp_path / "policy.db"))
    assert not hasattr(app.state, "agent_task_service")
    with TestClient(app) as client:
        assert client.get("/api/health").json()["scheduledRefresh"] is False
        payload = client.get("/api/policy-analysis?as_of=2026-08-15").json()
        assert payload["collector"]["status"] == "not-configured"
        assert payload["events"]
        event = next(item for item in payload["events"] if item["status"] == "published")
        response = client.patch(f"/api/policy-analysis/events/{event['id']}/assessment",
                                json={"level": 2, "note": "local review"})
        assert response.status_code == 200
        assert response.json()["assessmentStatus"] == "reviewed"
        assert client.post(f"/api/policy-analysis/events/{event['id']}/interpretation").status_code == 200
    assert app.state.policy_refresh_service._task is None
    assert (tmp_path / "policy.db").is_file()


def test_standalone_serves_both_frontend_paths(tmp_path):
    (tmp_path / "index.html").write_text("<html>policy</html>")
    with TestClient(create_app(Settings(database_path=tmp_path / "policy.db"), str(tmp_path))) as client:
        for route in ("/", "/mod-runtime/policy-analysis/"):
            assert client.get(route).text == "<html>policy</html>"


def test_standalone_refresh_is_explicit_and_stopped(monkeypatch, tmp_path):
    calls = []
    from newma_policy.refresher import PolicyRefreshService
    monkeypatch.setattr(PolicyRefreshService, "start", lambda self: calls.append("start"))
    async def stop(self):
        calls.append("stop")
    monkeypatch.setattr(PolicyRefreshService, "stop", stop)
    with TestClient(create_app(Settings(database_path=tmp_path / "policy.db"), enable_refresh=True)) as client:
        assert client.get("/api/health").json()["scheduledRefresh"] is True
        assert calls == ["start"]
    assert calls == ["start", "stop"]
