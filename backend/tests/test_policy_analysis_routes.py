import asyncio

from fastapi.testclient import TestClient

import httpx
import pytest

from newma_policy.app import create_app
from newma_policy.collector import (
    assess_policy,
    classify_document_type,
    classify_lifecycle,
    extract_policy_entities,
    is_policy_document,
    clean_policy_text,
    collect_policy_feeds,
    parse_policy_feed,
)
from newma_policy.store import PolicyStore
from newma_policy.refresher import PolicyRefreshService
from newma_policy.service import compare_policy_events


def test_policy_windows_roll_into_current_month_and_next_year():
    from datetime import date
    from newma_policy.service import policy_events

    events = policy_events(date(2026, 11, 14))
    assert any(item["date"] == "2026-11-20" and "LPR" in item["title"] for item in events)
    assert any(item["date"] == "2027-01-31" and item["documentType"] == "macro-data" for item in events)
    assert all(item["certainty"] != "official" for item in events if item["status"] == "scheduled")
    assert all(item["assessmentStatus"] == "machine" for item in events)


def test_seed_label_is_not_a_human_review_and_real_review_is_preserved(tmp_path):
    from datetime import date
    from newma_policy.service import policy_events

    store = PolicyStore(tmp_path / "policy.db")
    event = policy_events(date(2026, 10, 14))[0]
    store.upsert_events([{**event, "assessmentStatus": "reviewed", "assessmentConfidence": 1}])
    store.upsert_events([event])
    assert store.list_events()[0]["assessmentStatus"] == "machine"
    store.review_assessment(event["id"], 1, "实际人工复核")
    store.upsert_events([event])
    assert store.list_events()[0]["assessmentStatus"] == "reviewed"
    assert store.list_events()[0]["level"] == 1


def test_policy_dashboard_exposes_calendar_sources_and_levels(tmp_path):
    from newma_policy.runtime import Settings

    app = create_app(Settings(database_path=tmp_path / "policy.db"))
    with TestClient(app) as client:
        response = client.get("/api/policy-analysis?as_of=2026-08-15")
    assert response.status_code == 200
    payload = response.json()
    assert payload["schemaVersion"] == "newma-desk.policy-analysis.v1"
    assert {item["level"] for item in payload["events"]} == {1, 2, 3}
    assert any(item["id"] == "pbc" for item in payload["sources"])
    assert next(item for item in payload["sources"] if item["id"] == "stats")["rssHubPath"]
    assert all(item["sourceUrl"].startswith("https://") for item in payload["events"])
    assert all("lifecycleStage" in item for item in payload["events"])
    assert all("relatedPolicyIds" in item for item in payload["events"])
    assert all("entities" in item and "comparison" in item for item in payload["events"])
    assert payload["summary"]["lifecycle"]["scheduled"] >= 1
    assert set(payload["summary"]["lifecycle"]) == {
        "scheduled", "solicitation", "published", "effective",
        "amended", "adjusted", "repealed", "expired",
    }
    assert payload["collector"]["status"] == "not-configured"
    with TestClient(app) as client:
        refresh_response = client.post("/api/policy-analysis/refresh")
    assert refresh_response.status_code == 200


def test_unconfigured_collector_keeps_historical_runs_without_claiming_a_new_attempt(tmp_path):
    from newma_policy.runtime import Settings
    from newma_policy.service import OFFICIAL_SOURCES

    database = tmp_path / "policy.db"
    store = PolicyStore(database)
    sources = [source for source in OFFICIAL_SOURCES if source["rssHubPath"]]
    store.record_source_runs(
        [{"sourceId": source["id"], "status": "ok", "items": 3} for source in sources],
        "2026-10-28T00:00:00+00:00",
    )
    app = create_app(Settings(database_path=database))
    with TestClient(app) as client:
        cached = client.get("/api/policy-analysis").json()["collector"]
        refresh = client.post("/api/policy-analysis/refresh").json()["collector"]
    assert cached["configured"] is False
    assert cached["mode"] == "rsshub-cache" and cached["status"] == "not-configured"
    assert refresh["configured"] is False and refresh["status"] == "not-configured"
    assert len(refresh["feeds"]) == len(sources)
    assert all(feed["lastAttemptAt"] == "2026-10-28T00:00:00+00:00" for feed in refresh["feeds"])


def test_configured_collector_with_no_history_is_pending_not_unconfigured(tmp_path):
    from newma_policy.runtime import Settings
    from newma_policy.service import OFFICIAL_SOURCES

    app = create_app(Settings(database_path=tmp_path / "policy.db",
                              policy_rsshub_base_url="http://127.0.0.1:65534"))
    with TestClient(app) as client:
        collector = client.get("/api/policy-analysis").json()["collector"]
    assert collector["configured"] is True
    assert collector["status"] == "pending"
    assert len(collector["feeds"]) == sum(bool(source["rssHubPath"]) for source in OFFICIAL_SOURCES)
    assert all(feed["status"] == "pending" for feed in collector["feeds"])


def test_obsolete_source_runs_do_not_turn_first_collection_into_a_failure(tmp_path):
    from newma_policy.runtime import Settings

    database = tmp_path / "policy.db"
    PolicyStore(database).record_source_runs(
        [{"sourceId": "retired-source", "status": "ok", "items": 4}], "2026-10-28T00:00:00+00:00"
    )
    app = create_app(Settings(database_path=database, policy_rsshub_base_url="http://127.0.0.1:65534"))
    with TestClient(app) as client:
        collector = client.get("/api/policy-analysis").json()["collector"]
    assert collector["configured"] is True and collector["status"] == "pending"
    assert all(feed["status"] == "pending" for feed in collector["feeds"])


def test_policy_assessment_can_be_reviewed_through_api(tmp_path):
    from newma_policy.runtime import Settings

    app = create_app(Settings(database_path=tmp_path / "policy.db"))
    with TestClient(app) as client:
        dashboard = client.get("/api/policy-analysis?as_of=2026-08-15").json()
        event_id = dashboard["events"][0]["id"]
        response = client.patch(
            f"/api/policy-analysis/events/{event_id}/assessment",
            json={"level": 2, "note": "研究员复核"},
        )
    assert response.status_code == 200
    assert response.json()["level"] == 2
    assert response.json()["assessmentStatus"] == "reviewed"
    assert response.json()["assessmentConfidence"] == 1


def test_published_policy_exposes_auditable_rule_analysis(tmp_path):
    from newma_policy.runtime import Settings

    app = create_app(Settings(database_path=tmp_path / "policy.db"))

    assert not hasattr(app.state, "agent_task_service")
    assert not hasattr(app.state, "model_gateway_service")
    with TestClient(app) as client:
        dashboard = client.get("/api/policy-analysis?as_of=2026-08-15").json()
        event = next(item for item in dashboard["events"] if item["status"] == "published")
        response = client.post(
            f"/api/policy-analysis/events/{event['id']}/interpretation"
        )
    assert response.status_code == 200
    payload = response.json()
    assert payload["policyId"] == event["id"]
    assert payload["mode"] == "rule"
    assert payload["impactAnalysis"]["facts"]
    assert payload["transcriptComparison"]["status"] == "unavailable"


def test_scheduled_policy_cannot_be_interpreted(tmp_path):
    from newma_policy.runtime import Settings

    app = create_app(Settings(database_path=tmp_path / "policy.db"))
    with TestClient(app) as client:
        dashboard = client.get("/api/policy-analysis?as_of=2026-08-15").json()
        event = next(item for item in dashboard["events"] if item["status"] == "scheduled")
        response = client.post(
            f"/api/policy-analysis/events/{event['id']}/interpretation"
        )
    assert response.status_code == 409


def test_policy_feed_keeps_official_link_and_scores_level():
    source = {"id": "pbc", "name": "中国人民银行", "url": "https://www.pbc.gov.cn/", "categories": ["货币政策"]}
    events = parse_policy_feed("""<?xml version="1.0"?><rss><channel><item>
      <title>中国人民银行决定降低存款准备金率</title>
      <link>https://www.pbc.gov.cn/example.html</link>
      <pubDate>Fri, 15 Aug 2026 08:00:00 GMT</pubDate>
      <description>政策原文摘要</description>
    </item></channel></rss>""", source)
    assert events[0]["sourceUrl"] == "https://www.pbc.gov.cn/example.html"
    assert events[0]["level"] == 3
    assert events[0]["certainty"] == "official"
    assert events[0]["assessmentStatus"] == "machine"
    assert events[0]["documentType"] == "formal-policy"


@pytest.mark.parametrize("published", [
    "Wed, 07 Oct 2026 23:43:00 GMT",
    "2026-10-07T23:43:00Z",
    "2026-10-08T07:43:00+08:00",
    "2026-10-08",
])
def test_policy_feed_uses_chinese_official_publication_date(published):
    source = {"id": "mofcom", "name": "商务部", "url": "https://www.mofcom.gov.cn/", "categories": ["对外经贸"]}
    events = parse_policy_feed(f"""<rss><channel><item>
      <title>商务部办公厅关于做好2027年度汽车和摩托车出口许可申报工作的通知</title>
      <link>https://www.mofcom.gov.cn/policy/1.html</link>
      <pubDate>{published}</pubDate>
    </item></channel></rss>""", source)
    assert events[0]["date"] == "2026-10-08"


def test_statistics_https_refresh_keeps_existing_record_and_review(tmp_path):
    source = {"id": "stats", "name": "国家统计局", "url": "https://www.stats.gov.cn/", "categories": ["宏观数据"]}

    def event(scheme, article="same"):
        return parse_policy_feed(f"""<rss><channel><item>
          <title>国家统计局解读工业生产数据</title>
          <link>{scheme}://www.stats.gov.cn/sj/sjjd/{article}.html</link>
          <pubDate>2026-10-27</pubDate><description>工业增加值增长情况</description>
        </item></channel></rss>""", source)[0]

    previous = event("http")
    store = PolicyStore(tmp_path / "stats.db")
    store.upsert_events([previous])
    first_seen = store.list_events()[0]["firstSeenAt"]
    store.review_assessment(previous["id"], 2, "已核实工业生产口径")
    current = event("https")
    store.upsert_events([current])
    persisted = store.list_events()
    assert len(persisted) == 1
    assert persisted[0]["id"] == previous["id"] == current["id"]
    assert persisted[0]["sourceUrl"].startswith("https://")
    assert persisted[0]["firstSeenAt"] == first_seen
    assert persisted[0]["assessmentStatus"] == "reviewed"
    assert any("已核实工业生产口径" in item for item in persisted[0]["rationale"])
    assert event("https", "different")["id"] != current["id"]


def test_general_government_news_is_not_treated_as_policy():
    assert not is_policy_document("某同志遗体火化", "政务新闻", "gov")
    assert is_policy_document("国务院关于印发人工智能行动方案的通知", "政策原文", "gov")


@pytest.mark.parametrize("xml", [
    "<html><body>upstream error</body></html>",
    "<rss><channel><item><title>政策通知</title><link>https://example.com/1</link><pubDate>2026-10-22</pubDate></item></channel></rss>",
    "<rss><channel><item><title>政策通知</title><link>https://www.gov.cn/1</link></item></channel></rss>",
])
def test_policy_feed_rejects_error_pages_and_unusable_entries(xml):
    source = {"id": "gov", "name": "中国政府网", "url": "https://www.gov.cn/", "categories": ["综合"]}
    with pytest.raises(ValueError):
        parse_policy_feed(xml, source)


def test_valid_feed_without_policy_matches_is_not_a_collection_failure():
    source = {"id": "gov", "name": "中国政府网", "url": "https://www.gov.cn/", "categories": ["综合"]}
    xml = "<rss><channel><item><title>普通政务新闻</title><link>https://www.gov.cn/1</link><pubDate>2026-10-22</pubDate></item></channel></rss>"
    assert parse_policy_feed(xml, source) == []
    assert parse_policy_feed("<rss><channel /></rss>", source) == []


@pytest.mark.parametrize("title", [
    "国务院关于《国家残疾预防行动计划（2026—2030年）》的批复",
    "国务院办公厅转发文化和旅游部等部门《关于促进房车消费的若干措施》的通知",
    "国务院办公厅关于进一步加强烟花爆竹全链条安全监管的意见",
])
def test_issuing_authority_is_not_evidence_of_cross_market_impact(title):
    level, _, rationale = assess_policy(title)
    assert level == 2
    assert any("不等于" in item for item in rationale)


def test_honour_decisions_do_not_become_investment_policy_signals():
    title = "中共中央 国务院 中央军委关于给张陆颁发二级航天功勋奖章、授予英雄航天员荣誉称号的决定"
    assert not is_policy_document(title, "", "gov")
    assert is_policy_document("国务院关于国家荣誉称号管理办法的通知", "", "gov")


@pytest.mark.parametrize("title", [
    "中国人民银行宣布降低存款准备金率",
    "财政部发布特别国债发行安排",
    "中共中央 国务院关于发展新质生产力的意见",
    "中办国办关于推动科技创新和产业创新深度融合的意见",
])
def test_explicit_market_scope_retains_strategic_policy_candidates(title):
    assert assess_policy(title)[0] == 3


def test_policy_assessment_does_not_treat_every_decision_as_strategic():
    level, confidence, rationale = assess_policy(
        "国家发展改革委关于修改部分行政规范性文件的决定"
    )
    assert level == 2
    assert confidence >= 0.6
    assert any("规则" in item for item in rationale)


def test_policy_document_type_reduces_false_strategic_level():
    title = "中共中央政治局召开经济工作会议并发表重要讲话"
    document_type = classify_document_type(title)
    level, _, rationale = assess_policy(
        title,
        document_type=document_type,
    )
    assert document_type == "meeting-speech"
    assert level == 2
    assert any("不直接视为战略级" in item for item in rationale)


def test_policy_lifecycle_classification_links_related_documents():
    stage, key = classify_lifecycle("一图读懂《工业绿色低碳发展“十五五”规划》", "policy-interpretation")
    formal_stage, formal_key = classify_lifecycle("《工业绿色低碳发展“十五五”规划》", "formal-policy")
    assert stage == "published"
    assert formal_stage == "published"
    assert key == formal_key
    assert classify_lifecycle("关于修订某办法的决定", "formal-policy")[0] == "amended"
    assert classify_lifecycle("关于调整某项政策的通知", "formal-policy")[0] == "adjusted"
    assert classify_lifecycle("关于废止某办法的决定", "formal-policy")[0] == "repealed"
    assert classify_lifecycle("关于某办法失效的公告", "formal-policy")[0] == "expired"
    assert classify_lifecycle("关于修订某办法公开征求意见", "formal-policy")[0] == "solicitation"
    assert classify_document_type("《工业绿色低碳发展规划》解读") == "policy-interpretation"


def test_policy_summary_is_plain_text():
    assert clean_policy_text("<p>支持 <b>科技创新</b></p><table><tr><td>扩大投资</td></tr></table>") == (
        "支持 科技创新 扩大投资"
    )


def test_policy_summary_ignores_embedded_styles_scripts_and_word_metadata():
    assert clean_policy_text(
        '<html><head><title>网页标题</title><style>@font-face {font-family: Calibri;}</style></head>'
        '<body><script>window.track("降准");</script><p>商务部决定发起反倾销调查。</p>'
        '<template><div>非正文模板</div></template><p>调查期限以公告为准。</p></body></html>'
    ) == "商务部决定发起反倾销调查。 调查期限以公告为准。"


def test_policy_summary_preserves_inline_dates_and_percentages():
    assert clean_policy_text(
        '<p>公示期为<span>202</span><b>6</b>年10月<span>2</span><span>1</span>日。'
        '税率<span>1</span><em>0</em><span>.5</span>%。</p>'
        '<p>下一段<br>截止日期</p><table><tr><td>数量</td><td>12吨</td></tr></table>'
    ) == '公示期为2026年10月21日。税率10.5%。 下一段 截止日期 数量 12吨'


def test_statistics_source_keeps_macro_category():
    source = {"id": "stats", "categories": ["宏观数据"]}
    from newma_policy.collector import classify_policy

    category, scope = classify_policy("工业企业利润数据解读", "文化产业企业数据", source)
    assert category == "宏观数据"
    assert "商品" in scope


def test_policy_entities_are_rule_based_and_tradable_subjects_are_explicit():
    entities = extract_policy_entities("医药ETF与医疗服务政策", "ETF代码512010与医药行业")
    by_name = {item["displayName"]: item for item in entities}
    assert by_name["医药ETF"]["canonicalId"] == "etf:CN:512010"
    assert by_name["医药生物"]["source"] == "rule"
    assert by_name["医药生物"]["confidence"] < 1


def test_policy_comparison_is_explicitly_summary_based():
    previous = {"id": "old", "title": "制造业补贴办法", "summary": "补贴100亿元"}
    current = {"id": "new", "title": "制造业补贴办法修订", "summary": "补贴120亿元并强化监管"}
    result = compare_policy_events(current, previous)
    assert result["basis"] == "title-summary"
    assert "120亿元" in result["added"]
    assert "100亿元" in result["removed"]
    assert "制造业" in result["shared"]


@pytest.mark.asyncio
async def test_policy_collector_reports_failed_sources_without_hiding_success():
    sources = [
        {"id": "ok", "name": "正常源", "url": "https://example.gov.cn", "categories": ["综合"], "rssHubPath": "/ok"},
        {"id": "bad", "name": "失败源", "url": "https://example.gov.cn", "categories": ["综合"], "rssHubPath": "/bad"},
    ]

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/bad":
            return httpx.Response(502)
        return httpx.Response(200, text="""<rss><channel><item><title>政策通知</title>
          <link>https://example.gov.cn/policy/1</link><pubDate>Fri, 15 Aug 2026 08:00:00 GMT</pubDate>
        </item></channel></rss>""")

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        events, status = await collect_policy_feeds(sources, "http://rsshub.local", 1, client)
    assert len(events) == 1
    assert status["status"] == "degraded"
    assert [item["status"] for item in status["feeds"]] == ["ok", "failed"]


@pytest.mark.asyncio
@pytest.mark.parametrize("failure, expected", [
    ("timeout", "请求超时"), ("connect", "连接失败"),
    ("http", "HTTP 503"), ("format", "格式无效"),
])
async def test_collection_failure_is_explainable_and_survives_reread(tmp_path, failure, expected):
    source = {"id": "pbc", "name": "央行", "url": "https://www.pbc.gov.cn",
              "categories": ["货币政策"], "rssHubPath": "/pbc"}

    def handler(request):
        if failure == "timeout":
            raise httpx.ReadTimeout("", request=request)
        if failure == "connect":
            raise httpx.ConnectError("internal-secret", request=request)
        if failure == "http":
            return httpx.Response(503, text="internal-secret")
        return httpx.Response(200, text="<html>internal-secret</html>")

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        events, result = await collect_policy_feeds([source], "http://private-internal", 1, client)
    assert not events and result["status"] == "unavailable"
    feed = result["feeds"][0]
    assert expected in feed["reason"]
    assert "internal-secret" not in feed["reason"] and "private-internal" not in feed["reason"]
    store = PolicyStore(tmp_path / "policy.db")
    store.record_source_runs([{"sourceId": "pbc", "status": "ok", "items": 3}], "2026-10-26T08:00:00Z")
    store.record_source_runs([feed], result["collectedAt"])
    reread = store.source_runs()["pbc"]
    assert reread["reason"] == feed["reason"]
    assert reread["lastSuccessAt"] == "2026-10-26T08:00:00Z"


@pytest.mark.asyncio
async def test_government_fallback_failure_explains_both_paths():
    source = {"id": "gov", "name": "政府网", "url": "https://www.gov.cn",
              "categories": ["综合"], "rssHubPath": "/gov"}
    calls = []

    def handler(request):
        calls.append(str(request.url))
        if request.url.host == "www.gov.cn":
            raise httpx.ReadTimeout("", request=request)
        return httpx.Response(503)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        _, result = await collect_policy_feeds([source], "http://rsshub.local", 1, client)
    reason = result["feeds"][0]["reason"]
    assert "HTTP 503" in reason and "官方目录" in reason and "请求超时" in reason
    assert len(calls) == 2


def test_policy_store_preserves_events_and_source_success_across_failures(tmp_path):
    store = PolicyStore(tmp_path / "policy.db")
    event = {
        "id": "feed-csrc-1", "title": "资本市场管理办法",
        "date": "2026-08-15", "institution": "中国证监会",
        "category": "资本市场", "level": 2, "status": "published",
        "certainty": "official", "summary": "规范市场运行。",
        "rationale": ["涉及行业规则"], "sourceUrl": "https://www.csrc.gov.cn/1",
        "marketScope": ["A股"], "assessmentConfidence": 0.7,
        "assessmentStatus": "machine", "contentHash": "hash-1",
    }
    store.upsert_events([event])
    store.record_source_runs(
        [{"sourceId": "csrc", "status": "ok", "items": 1}],
        "2026-08-15T08:00:00+00:00",
    )
    store.record_source_runs(
        [{"sourceId": "csrc", "status": "failed", "items": 0, "reason": "timeout"}],
        "2026-08-16T08:00:00+00:00",
    )

    assert store.list_events()[0]["title"] == "资本市场管理办法"
    assert store.source_runs()["csrc"]["lastSuccessAt"] == "2026-08-15T08:00:00+00:00"
    assert store.source_runs()["csrc"]["reason"] == "timeout"


def test_policy_assessment_review_is_persisted_and_not_overwritten(tmp_path):
    store = PolicyStore(tmp_path / "policy.db")
    event = {
        "id": "feed-csrc-review", "title": "资本市场管理办法",
        "date": "2026-08-15", "institution": "中国证监会",
        "category": "资本市场", "level": 2, "status": "published",
        "certainty": "official", "summary": "规范市场运行。",
        "rationale": ["机器初筛"], "sourceUrl": "https://www.csrc.gov.cn/review",
        "marketScope": ["A股"], "assessmentConfidence": 0.7,
        "assessmentStatus": "machine", "contentHash": "hash-review",
    }
    store.upsert_events([event])
    reviewed = store.review_assessment(event["id"], 3, "影响全市场")
    event.update(level=1, rationale=["机器刷新"], assessmentConfidence=0.5)
    store.upsert_events([event])

    persisted = store.list_events()[0]
    assert reviewed["assessmentStatus"] == "reviewed"
    assert persisted["level"] == 3
    assert persisted["assessmentConfidence"] == 1
    assert any("影响全市场" in item for item in persisted["rationale"])


@pytest.mark.asyncio
async def test_policy_refresher_runs_and_stops_cleanly(tmp_path, monkeypatch):
    calls = 0
    started = asyncio.Event()

    async def fake_dashboard(*args, **kwargs):
        nonlocal calls
        calls += 1
        started.set()
        return {}

    monkeypatch.setattr(
        "newma_policy.refresher.policy_dashboard",
        fake_dashboard,
    )
    service = PolicyRefreshService(
        database_path=tmp_path / "policy.db",
        rsshub_base_url="http://rsshub.local",
        timeout_seconds=1,
        interval_seconds=300,
    )
    service.start()
    await asyncio.wait_for(started.wait(), timeout=1)
    await service.stop()

    assert calls == 1
