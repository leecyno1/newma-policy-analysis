import httpx
import pytest

from newma_policy.collector import collect_policy_feeds
from newma_policy.service import OFFICIAL_SOURCES, policy_dashboard
from newma_policy.store import PolicyStore


SOURCE = {"id": "stats", "name": "统计局", "url": "https://www.stats.gov.cn", "categories": ["综合"], "rssHubPath": "/gov/stats/sj/sjjd"}
FEED = '''<rss><channel><item><title>统计局解读经济运行数据</title>
<link>https://www.stats.gov.cn/sj/test.html</link><pubDate>Mon, 09 Nov 2026 08:00:00 GMT</pubDate>
<description>工业生产增长，完整正文。</description></item></channel></rss>'''


@pytest.mark.asyncio
async def test_partial_articles_survive_refresh_and_cached_read_without_advancing_full_success(tmp_path):
    async with httpx.AsyncClient(transport=httpx.MockTransport(lambda _: httpx.Response(
        200, text=FEED, headers={"X-Newma-Policy-Partial": "1/15"},
    ))) as client:
        events, report = await collect_policy_feeds([SOURCE], "http://127.0.0.1:1200", 1, client)
    assert len(events) == 1
    assert report["status"] == "degraded"
    feed = report["feeds"][0]
    assert feed["status"] == "partial" and feed["items"] == 1
    assert "1/15" in feed["reason"]
    store = PolicyStore(tmp_path / "policy.db")
    store.record_source_runs([{"sourceId": "stats", "status": "ok", "items": 15}], "2026-11-08T08:00:00Z")
    store.upsert_events(events)
    store.record_source_runs(report["feeds"], report["collectedAt"])
    dashboard = await policy_dashboard(database_path=tmp_path / "policy.db", rsshub_base_url="http://127.0.0.1:1200")
    assert dashboard["collector"]["status"] == "degraded"
    saved = next(item for item in dashboard["collector"]["feeds"] if item["sourceId"] == "stats")
    assert saved["status"] == "partial"
    assert saved["lastSuccessAt"] == "2026-11-08T08:00:00Z"
    assert any(event["id"] == events[0]["id"] for event in dashboard["events"])
    from datetime import date, timedelta
    from newma_policy.market_evidence import EvidenceQuery, read_market_evidence
    evidence = read_market_evidence(tmp_path / "policy.db", EvidenceQuery(
        code="512800.SH", as_of=date.today() - timedelta(days=1), industry="银行",
    ))
    gap = next(item for item in evidence["collectionCoverage"]["gaps"] if item["sourceId"] == "stats")
    assert gap["status"] == "partial" and "1/15" in gap["reason"]
    assert evidence["collectionCoverage"]["successfulSources"] == 0


@pytest.mark.asyncio
async def test_nfra_preserves_full_success_until_a_complete_feed_recovers(tmp_path):
    source = next(item for item in OFFICIAL_SOURCES if item["id"] == "nfra")
    database = tmp_path / "policy.db"
    store = PolicyStore(database)
    last_success = "2026-11-23T08:00:00Z"
    store.record_source_runs([{"sourceId": "nfra", "status": "ok", "items": 18}], last_success)

    def rss(count):
        items = "".join(
            f"<item><title>监管总局关于金融机构风险管理的规定{i}</title>"
            f"<link>https://www.nfra.gov.cn/cn/view/pages/ItemDetail.html?docId={i}</link>"
            "<pubDate>Mon, 23 Nov 2026 08:00:00 GMT</pubDate>"
            "<description>模拟监管规定及施行范围。</description></item>"
            for i in range(1, count + 1)
        )
        return f"<rss><channel>{items}</channel></rss>"

    upstream = iter([
        httpx.Response(200, text=rss(17), headers={"X-Newma-Policy-Partial": "17/18"}),
        httpx.Response(503),
        httpx.Response(200, text=rss(18)),
    ])

    def reply(request):
        assert request.url.path == "/gov/nfra/926"
        assert int(request.headers["X-Newma-Policy-Timeout-Ms"]) > 0
        return next(upstream)

    base_url = "http://127.0.0.1:1200"
    async with httpx.AsyncClient(transport=httpx.MockTransport(reply)) as client:
        for hour, (status, count, aggregate) in enumerate([
            ("partial", 17, "degraded"), ("failed", 0, "unavailable"), ("ok", 18, "ready"),
        ], start=1):
            events, report = await collect_policy_feeds([source], base_url, 1, client)
            assert len(events) == count
            assert report["status"] == aggregate
            attempted_at = f"2026-11-24T0{hour}:00:00Z"
            store.upsert_events(events)
            store.record_source_runs(report["feeds"], attempted_at)
            dashboard = await policy_dashboard(database_path=database, rsshub_base_url=base_url)
            saved = next(item for item in dashboard["collector"]["feeds"] if item["sourceId"] == "nfra")
            assert saved["status"] == status
            assert saved["lastAttemptAt"] == attempted_at
            assert saved["lastSuccessAt"] == (attempted_at if status == "ok" else last_success)
            if status == "partial":
                assert "17/18" in saved["reason"]


@pytest.mark.asyncio
@pytest.mark.parametrize("marker", ["", "garbled", "0/15", "15/15", "16/15"])
async def test_invalid_partial_marker_is_not_reported_as_complete(marker):
    async with httpx.AsyncClient(transport=httpx.MockTransport(lambda _: httpx.Response(
        200, text=FEED, headers={"X-Newma-Policy-Partial": marker},
    ))) as client:
        events, report = await collect_policy_feeds([SOURCE], "http://127.0.0.1:1200", 1, client)
    assert not events and report["status"] == "unavailable"
