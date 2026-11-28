import asyncio

import httpx
import pytest

from newma_policy.app import create_app
from newma_policy.runtime import Settings
from newma_policy.refresher import PolicyRefreshService


def service(tmp_path, name="policy"):
    return PolicyRefreshService(database_path=tmp_path / f"{name}.db",
                                rsshub_base_url="http://rsshub.local",
                                timeout_seconds=1, interval_seconds=300)


@pytest.mark.asyncio
async def test_scheduled_and_manual_refresh_share_only_the_active_round(tmp_path, monkeypatch):
    started, release = asyncio.Event(), asyncio.Event()
    calls = []

    async def collect(**kwargs):
        calls.append(kwargs)
        started.set()
        await release.wait()
        return {"round": len(calls)}

    monkeypatch.setattr("newma_policy.refresher.policy_dashboard", collect)
    current = service(tmp_path)
    current.start()
    await asyncio.wait_for(started.wait(), 1)
    first, second = asyncio.create_task(current.refresh()), asyncio.create_task(current.refresh())
    await asyncio.sleep(0)
    release.set()
    try:
        assert await first == await second == {"round": 1}
        assert len(calls) == 1
        assert await current.refresh() == {"round": 2}
    finally:
        await current.stop()


@pytest.mark.asyncio
async def test_cancelled_waiter_does_not_cancel_collection_and_stop_waits(tmp_path, monkeypatch):
    started, release = asyncio.Event(), asyncio.Event()
    completed = []

    async def collect(**kwargs):
        started.set()
        await release.wait()
        completed.append(True)
        return {"saved": True}

    monkeypatch.setattr("newma_policy.refresher.policy_dashboard", collect)
    current = service(tmp_path)
    first = asyncio.create_task(current.refresh())
    await asyncio.wait_for(started.wait(), 1)
    second = asyncio.create_task(current.refresh())
    await asyncio.sleep(0)
    first.cancel()
    with pytest.raises(asyncio.CancelledError):
        await first
    stopping = asyncio.create_task(current.stop())
    await asyncio.sleep(0)
    assert not stopping.done()
    release.set()
    assert await second == {"saved": True}
    await stopping
    assert completed == [True]


@pytest.mark.asyncio
async def test_failure_is_shared_logged_safely_and_not_automatically_retried(tmp_path, monkeypatch, caplog):
    started, release = asyncio.Event(), asyncio.Event()
    calls = 0

    async def collect(**kwargs):
        nonlocal calls
        calls += 1
        started.set()
        await release.wait()
        raise RuntimeError("private-source-secret")

    monkeypatch.setattr("newma_policy.refresher.policy_dashboard", collect)
    current = service(tmp_path)
    first = asyncio.create_task(current.refresh())
    await asyncio.wait_for(started.wait(), 1)
    second = asyncio.create_task(current.refresh())
    await asyncio.sleep(0)
    release.set()
    outcomes = await asyncio.gather(first, second, return_exceptions=True)
    assert all(isinstance(item, RuntimeError) for item in outcomes)
    assert calls == 1
    assert "RuntimeError" in caplog.text and "private-source-secret" not in caplog.text
    with pytest.raises(RuntimeError):
        await current.refresh()
    assert calls == 2
    await current.stop()


@pytest.mark.asyncio
async def test_refresh_is_not_shared_between_project_instances(tmp_path, monkeypatch):
    async def collect(**kwargs):
        await asyncio.sleep(0)
        return {"database": str(kwargs["database_path"])}

    monkeypatch.setattr("newma_policy.refresher.policy_dashboard", collect)
    first, second = service(tmp_path, "one"), service(tmp_path, "two")
    results = await asyncio.gather(first.refresh(), second.refresh())
    assert results[0] != results[1]
    await first.stop()
    await second.stop()


@pytest.mark.asyncio
async def test_http_refresh_uses_instance_service_and_does_not_return_early(tmp_path, monkeypatch):
    started, release = asyncio.Event(), asyncio.Event()
    calls = 0

    async def collect(**kwargs):
        nonlocal calls
        calls += 1
        started.set()
        await release.wait()
        return {"collector": {"status": "ready", "round": calls}}

    monkeypatch.setattr("newma_policy.refresher.policy_dashboard", collect)
    app = create_app(Settings(database_path=tmp_path / "policy.db"))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
        first = asyncio.create_task(client.post("/api/policy-analysis/refresh"))
        await asyncio.wait_for(started.wait(), 1)
        second = asyncio.create_task(client.post("/api/policy-analysis/refresh"))
        await asyncio.sleep(0)
        assert not first.done() and not second.done()
        release.set()
        responses = await asyncio.gather(first, second)
        assert all(item.status_code == 200 for item in responses)
        assert responses[0].json() == responses[1].json() == {"collector": {"status": "ready", "round": 1}}
    await app.state.policy_refresh_service.stop()


@pytest.mark.asyncio
async def test_missing_refresh_service_is_not_an_unmanaged_fallback(tmp_path):
    app = create_app(Settings(database_path=tmp_path / "policy.db"))
    del app.state.policy_refresh_service
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
        response = await client.post("/api/policy-analysis/refresh")
    assert response.status_code == 503
    assert not (tmp_path / "policy.db").exists()
