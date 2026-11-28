import httpx
import pytest
from fastapi.testclient import TestClient

from newma_policy.app import create_app
from newma_policy.runtime import Settings


def test_local_mode_never_treats_a_desk_session_as_anonymous(tmp_path):
    app = create_app(Settings(database_path=tmp_path / "policy.db"))
    with TestClient(app) as client:
        assert client.get("/api/policy-analysis", headers={"Authorization": "Bearer example"}).status_code == 503
        assert not (tmp_path / "policy.db").exists()
        assert client.get("/api/policy-analysis").status_code == 200


@pytest.mark.parametrize("url", ["", "https://example.com/validate", "http://127.0.0.1/wrong",
                                      "http://user@localhost/api/mods/runtime/policy-scope"])
def test_desk_mode_requires_fixed_local_scope_endpoint(url):
    with pytest.raises(ValueError):
        Settings(access_mode="desk", desk_scope_url=url)


@pytest.mark.parametrize("status,payload,expected", [
    (200, {"userId": "user-a", "workspaceId": "workspace-a"}, 200),
    (200, {"userId": "forged"}, 503), (401, {}, 401), (403, {}, 403),
    (302, {}, 503), (500, {}, 503),
])
def test_desk_scope_is_checked_before_policy_data_access(tmp_path, monkeypatch, status, payload, expected):
    import newma_policy.access as access
    calls = []
    def callback(request):
        calls.append(request)
        assert request.url.path == "/api/mods/runtime/policy-scope"
        assert request.headers["authorization"] == "Bearer example"
        assert request.headers["x-newma-desk-instance-id"] == "instance-a"
        assert "cookie" not in request.headers and "x-user-id" not in request.headers
        assert b'"method":"GET"' in request.content
        return httpx.Response(status, json=payload)
    factory = httpx.AsyncClient
    monkeypatch.setattr(access.httpx, "AsyncClient", lambda **kw: factory(transport=httpx.MockTransport(callback), **kw))
    app = create_app(Settings(database_path=tmp_path / "policy.db", access_mode="desk",
        desk_scope_url="http://127.0.0.1:8911/api/mods/runtime/policy-scope"))
    with TestClient(app) as client:
        assert client.get("/api/policy-analysis").status_code == 401
        assert calls == []
        response = client.get("/api/policy-analysis?as_of=2026-08-15", headers={
            "Authorization": "Bearer example", "X-Newma-Desk-Instance-Id": "instance-a",
            "X-User-Id": "forged", "Cookie": "private=example",
        })
        assert response.status_code == expected, response.text
        assert len(calls) == 1
        assert client.get("/api/health").json()["accessMode"] == "desk"
        if expected != 200:
            assert not (tmp_path / "policy.db").exists()


def test_scope_operation_permissions_are_explicit():
    from newma_policy.access import required_permissions
    assert required_permissions("/api/policy-analysis", "GET") == ("investment.read",)
    assert required_permissions("/api/policy-analysis/refresh", "POST") == ("investment.read",)
    assert required_permissions("/api/policy-analysis/import", "POST") == ("investment.read", "storage.write")
    assert required_permissions("/api/policy-analysis/events/a/assessment", "PATCH") == ("investment.read", "storage.write")
    assert required_permissions("/api/policy-analysis/events/a/interpretation", "POST") == ("investment.read",)
    assert required_permissions("/api/policy-analysis/events/a/document", "GET") == ("investment.read",)
    assert required_permissions("/api/policy-analysis/events/a/document", "POST") == ("investment.read", "storage.write")
    assert required_permissions("/api/policy-analysis/anything", "POST") is None
    assert required_permissions("/api/policy-analysis/import", "DELETE") is None
