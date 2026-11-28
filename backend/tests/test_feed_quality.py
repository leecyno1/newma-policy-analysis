import httpx
import pytest

from newma_policy.collector import collect_policy_feeds, parse_policy_feed
from newma_policy.service import OFFICIAL_SOURCES, policy_dashboard
from newma_policy.store import PolicyStore


SOURCE = OFFICIAL_SOURCES[1]
GOOD = '''<item><title>信贷支持政策通知</title>
<link>https://www.pbc.gov.cn/policy/quality.html</link>
<pubDate>2026-11-13</pubDate><description>支持商业银行信贷投放。</description></item>'''


@pytest.mark.asyncio
@pytest.mark.parametrize("broken", [
    GOOD.replace("<title>信贷支持政策通知</title>", ""),
    GOOD.replace("2026-11-13", "unknown"),
    GOOD.replace("https://www.pbc.gov.cn/policy/quality.html", "https://example.com/policy"),
    GOOD.replace("https://www.pbc.gov.cn/policy/quality.html", "javascript://www.pbc.gov.cn/policy"),
    GOOD.replace("https://www.pbc.gov.cn/policy/quality.html", "https://[broken"),
])
async def test_mixed_feed_keeps_valid_policy_and_reports_rejected_entries(broken):
    xml = f"<rss><channel>{GOOD}{broken}</channel></rss>"
    async with httpx.AsyncClient(transport=httpx.MockTransport(lambda _: httpx.Response(200, text=xml))) as client:
        events, result = await collect_policy_feeds([SOURCE], "http://127.0.0.1:1", 1, client)
    assert len(events) == 1 and events[0]["sourceUrl"].endswith("quality.html")
    assert result["status"] == "degraded"
    feed = result["feeds"][0]
    assert feed["status"] == "partial" and feed["items"] == 1
    assert "1/2" in feed["reason"] and "条目" in feed["reason"]
    assert len(parse_policy_feed(xml, SOURCE)) == 1


@pytest.mark.asyncio
async def test_engine_partial_and_parser_gaps_are_both_disclosed():
    xml = f'<rss><channel>{GOOD}<item><title>缺少日期的通知</title></item></channel></rss>'
    async with httpx.AsyncClient(transport=httpx.MockTransport(lambda _: httpx.Response(
        200, text=xml, headers={"X-Newma-Policy-Partial": "2/15"},
    ))) as client:
        events, result = await collect_policy_feeds([SOURCE], "http://127.0.0.1:1", 1, client)
    assert len(events) == 1 and result["status"] == "degraded"
    assert "2/15" in result["feeds"][0]["reason"]
    assert "1/2" in result["feeds"][0]["reason"]


@pytest.mark.asyncio
@pytest.mark.parametrize("payload", [[None], ["error"], {"error": "upstream"}])
async def test_malformed_government_fallback_does_not_abort_other_sources(payload):
    def handle(request):
        if request.url.host == "www.gov.cn":
            return httpx.Response(200, json=payload)
        if request.url.path == OFFICIAL_SOURCES[0]["rssHubPath"]:
            return httpx.Response(503)
        return httpx.Response(200, text=f"<rss><channel>{GOOD}</channel></rss>")

    async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as client:
        events, result = await collect_policy_feeds(OFFICIAL_SOURCES[:2], "http://127.0.0.1:1", 1, client)
    assert len(events) == 1 and result["status"] == "degraded"
    assert [item["status"] for item in result["feeds"]] == ["failed", "ok"]
    assert "官方目录" in result["feeds"][0]["reason"]


@pytest.mark.asyncio
async def test_government_fallback_keeps_valid_rows_but_does_not_claim_complete():
    def handle(request):
        if request.url.host != "www.gov.cn":
            return httpx.Response(503)
        return httpx.Response(200, json=[None,
            {"TITLE": "国务院信贷政策通知", "URL": "https://www.gov.cn/quality.html", "DOCRELPUBTIME": "2026-11-13"},
            {"TITLE": None, "URL": "https://www.gov.cn/bad.html", "DOCRELPUBTIME": "2026-11-13"},
        ])

    async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as client:
        events, result = await collect_policy_feeds(OFFICIAL_SOURCES[:1], "http://127.0.0.1:1", 1, client)
    assert len(events) == 1 and result["status"] == "degraded"
    feed = result["feeds"][0]
    assert feed["status"] == "partial" and "2/3" in feed["reason"]
    assert "官方政策目录" in feed["reason"]


@pytest.mark.asyncio
async def test_policy_selection_is_not_a_parse_gap():
    xml = '''<rss><channel><item><title>普通政务新闻</title>
<link>https://www.gov.cn/quality.html</link><pubDate>2026-11-13</pubDate></item></channel></rss>'''
    async with httpx.AsyncClient(transport=httpx.MockTransport(lambda _: httpx.Response(200, text=xml))) as client:
        events, result = await collect_policy_feeds(OFFICIAL_SOURCES[:1], "http://127.0.0.1:1", 1, client)
    assert events == [] and result["status"] == "ready"


@pytest.mark.asyncio
async def test_partial_parse_status_survives_storage_without_advancing_full_success(tmp_path, monkeypatch):
    path = tmp_path / "policy.sqlite3"
    store = PolicyStore(path)
    store.record_source_runs([{"sourceId": "pbc", "status": "ok", "items": 10}], "2026-11-12T01:00:00Z")
    xml = f"<rss><channel>{GOOD}<item><title>缺日期通知</title></item></channel></rss>"
    async with httpx.AsyncClient(transport=httpx.MockTransport(lambda _: httpx.Response(200, text=xml))) as client:
        collected = await collect_policy_feeds([SOURCE], "http://127.0.0.1:1", 1, client)

    async def collect(*_args):
        return collected

    monkeypatch.setattr("newma_policy.service.collect_policy_feeds", collect)
    live = await policy_dashboard(database_path=path, rsshub_base_url="http://127.0.0.1:1", refresh=True)
    cached = await policy_dashboard(database_path=path, rsshub_base_url="http://127.0.0.1:1")
    for dashboard in (live, cached):
        feed = next(row for row in dashboard["collector"]["feeds"] if row["sourceId"] == "pbc")
        assert feed["status"] == "partial" and "1/2" in feed["reason"]
        assert feed["lastSuccessAt"] == "2026-11-12T01:00:00Z"
        assert dashboard["collector"]["status"] == "degraded"
        assert any(row["sourceUrl"].endswith("quality.html") for row in dashboard["events"])
