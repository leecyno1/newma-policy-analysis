import asyncio

import httpx
import pytest

from newma_policy.collector import collect_policy_feeds


def source(name):
    return {"id": name, "name": name, "url": "https://example.gov.cn", "categories": ["综合"], "rssHubPath": f"/gov/{name}"}


FEED = """<rss><channel><item><title>政策通知</title><link>https://example.gov.cn/policy</link>
<pubDate>Fri, 15 Aug 2026 08:00:00 GMT</pubDate></item></channel></rss>"""


@pytest.mark.asyncio
async def test_total_deadline_preserves_finished_source_and_closes_trickling_body():
    closed = asyncio.Event()
    headers = []

    class Trickle(httpx.AsyncByteStream):
        async def __aiter__(self):
            for _ in range(40):
                await asyncio.sleep(.01)
                yield b" "
            yield FEED.encode()

        async def aclose(self):
            closed.set()

    async def handle(request):
        headers.append(request.headers.get("X-Newma-Policy-Timeout-Ms"))
        if request.url.path.endswith("slow"):
            return httpx.Response(200, stream=Trickle())
        return httpx.Response(200, text=FEED)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handle), timeout=1) as client:
        started = asyncio.get_running_loop().time()
        events, report = await collect_policy_feeds([source("ok"), source("slow")], "http://127.0.0.1:1200", .06, client)
    assert asyncio.get_running_loop().time() - started < .3
    assert len(events) == 1 and report["status"] == "degraded"
    assert [feed["status"] for feed in report["feeds"]] == ["ok", "failed"]
    assert "超时" in report["feeds"][1]["reason"]
    assert closed.is_set()
    assert all(0 < int(value) <= 60 for value in headers)


@pytest.mark.asyncio
async def test_fallback_shares_deadline_instead_of_starting_another_budget():
    fallback_cancelled = asyncio.Event()

    async def handle(request):
        if request.url.host == "127.0.0.1":
            await asyncio.sleep(.03)
            return httpx.Response(503)
        try:
            await asyncio.sleep(.2)
            return httpx.Response(200, json=[{"TITLE":"测试政策通知", "URL":"https://www.gov.cn/test.html", "DOCRELPUBTIME":"2026-11-09"}])
        finally:
            fallback_cancelled.set()

    async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as client:
        started = asyncio.get_running_loop().time()
        events, report = await collect_policy_feeds([source("gov")], "http://127.0.0.1:1200", .06, client)
    assert asyncio.get_running_loop().time() - started < .18
    assert fallback_cancelled.is_set()
    assert not events and report["status"] == "unavailable"
    assert "超时" in report["feeds"][0]["reason"]


@pytest.mark.asyncio
async def test_caller_cancellation_is_not_reported_as_completed_collection():
    started = asyncio.Event()
    stopped = asyncio.Event()

    async def handle(_request):
        started.set()
        try:
            await asyncio.sleep(10)
        finally:
            stopped.set()

    async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as client:
        task = asyncio.create_task(collect_policy_feeds([source("slow")], "http://127.0.0.1:1200", 1, client))
        await started.wait()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    assert stopped.is_set()
