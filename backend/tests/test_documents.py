import httpx
import pytest

from newma_policy.documents import fetch_official_document, parse_official_document
from newma_policy.service import build_policy_interpretation
from newma_policy.store import PolicyStore
from newma_policy.research import compare_documents, transmission_hypotheses


# Synthetic official-page structure, not a real policy or investment conclusion.
HTML = """<html><head><meta name="author" content="网站编辑"></head><body>
<nav>首页 投资入口</nav><table class="bd1">
<tr><td><b>发文机关：</b></td><td>测试机关</td><td>成文日期：</td><td>2026年09月19日</td></tr>
<tr><td>标题：</td><td colspan="3">测试政策条例</td></tr>
<tr><td>发文字号：</td><td>测试〔2026〕1号</td><td>发布日期：</td><td>2026年09月24日</td></tr>
</table><div id="UCAP-CONTENT"><script>不能作为正文</script>
<p>第一条 为加强政策研究工作，明确依法履行职责，制定本条例。相关观察结论仅用于测试，不能作为任何真实政策的解读依据。</p>
<p>第二条 到2027年完成测试目标，并参考2020年1月1日施行的其他文件。</p>
<p>第三条 本条例自2026年12月1日起施行。</p>
</div><footer>版权所有</footer></body></html>"""
URL = "https://www.gov.cn/zhengce/content/test.htm"


def news_document(sentence, title="公布《测试政策条例》"):
    return ('<html><head><meta name="ArticleTitle" content="' + title
            + '"><meta name="firstpublishedtime" content="2026-11-09"></head>'
            + '<div id="UCAP-CONTENT"><p>' + sentence + '</p><p>'
            + '本段为合成测试说明，文件旨在明确相关制度安排；尚未核验实际执行、产业传导和投资影响。'
              '这些内容不是任何真实政策结论，不能据此推算持仓收益。'
            + '</p></div></html>')


@pytest.mark.parametrize("sentence", [
    '近日公布 《测试政策条例》 （以下简称《条例》），自2027年1月1日起施行。',
    '《测试政策条例》自2027年1月1日起施行。',
    '本条例将自2027年1月1日开始施行。',
    '公布《测试政策条例》（以下简称《条例》）。《条例》自2027年1月1日起施行。',
    '《测试政策条例》已经2026年9月18日会议通过，现予公布，自2027年1月1日起施行。',
])
def test_news_commencement_is_bound_to_named_current_document(sentence):
    document = parse_official_document(news_document(sentence), URL)
    assert document["effectiveAt"] == "2027-01-01"
    assert "2027年1月1日" in document["effectiveDateQuote"]
    assert document["publishedAt"] == "2026-11-09"
    assert document["issuedAt"] is None


@pytest.mark.parametrize("sentence", [
    '《其他条例》自2027年1月1日起施行；《测试政策条例》施行日期另行公布。',
    '《测试政策条例》参考《其他条例》自2027年1月1日起施行的规定。',
    '《测试政策条例》拟自2027年1月1日起施行，现向社会征求意见。',
    '《测试政策条例》到2027年1月1日完成试点，再研究施行日期。',
    '《测试政策条例》第三条自2027年1月1日起施行，其余条款另行公布。',
    '《测试政策条例》自2027年2月30日起施行。',
    '本条例参照《其他条例》自2027年1月1日起施行的规定。',
    '《测试政策条例》自2027年1月1日起施行。另载本条例自2027年2月1日起施行。',
])
def test_news_does_not_promote_other_dates_or_ambiguous_commencement(sentence):
    document = parse_official_document(news_document(sentence), URL)
    assert document["effectiveAt"] is None


@pytest.mark.parametrize("signature,expected", [("2026年09月19日", "2026-09-19"), ("待核验", None)])
def test_immediate_commencement_does_not_use_website_republication(signature, expected):
    html = HTML.replace("2026年09月19日", signature).replace(
        "本条例自2026年12月1日起施行。", "本条例自公布之日起施行。")
    document = parse_official_document(html, URL)
    assert document["effectiveAt"] == expected
    assert document["publishedAt"] == "2026-09-24"
    assert "公布之日起施行" in document["effectiveDateQuote"]


def test_document_excludes_navigation_and_distinguishes_dates():
    result = parse_official_document(HTML, URL)
    assert result["issuer"] == "测试机关"
    assert result["title"] == "测试政策条例"
    assert result["publishedAt"] == "2026-09-24"
    assert result["issuedAt"] == "2026-09-19"
    assert result["effectiveAt"] == "2026-12-01"
    assert "首页" not in result["text"] and "不能作为正文" not in result["text"]
    assert result["effectiveDateQuote"].startswith("第三条")


@pytest.mark.parametrize("metadata", [
    '<meta name="firstpublishedtime" content="2026-10-21-18:17:00">',
    '<meta name="FirstPublishedTime" content="2026-10-21-18:17:00">',
    '<meta name="pubdate" content="待核验"><meta name="firstpublishedtime" content="2026-10-21-18:17:00">',
])
def test_gov_first_publication_metadata_not_page_modification(metadata):
    html = HTML.replace("发布日期：", "其他字段：").replace("<head>", "<head>" + metadata +
        '<meta name="lastmodifiedtime" content="2026-10-27-18:17:00">')
    result = parse_official_document(html, URL)
    assert result["publishedAt"] == "2026-10-21"
    assert result["issuedAt"] == "2026-09-19"
    assert result["effectiveAt"] == "2026-12-01"


def test_missing_publication_is_not_inferred_from_modified_time_or_body():
    html = HTML.replace("发布日期：", "其他字段：").replace("<head>", "<head>" +
        '<meta name="lastmodifiedtime" content="2026-10-27-18:17:00">')
    assert parse_official_document(html, URL)["publishedAt"] is None


def test_targets_and_other_documents_are_not_effective_dates():
    result = parse_official_document(HTML.replace("本条例自2026年12月1日起施行。", "施行日期待明确。"), URL)
    assert result["effectiveAt"] is None
    assert result["effectiveDateQuote"] is None
    with pytest.raises(ValueError, match="未识别到官方正文"):
        parse_official_document("<nav>只有导航没有正文</nav>", URL)


@pytest.mark.asyncio
async def test_redirect_to_non_official_host_is_not_fetched():
    calls = []
    def handler(request):
        calls.append(str(request.url))
        return httpx.Response(302, headers={"location": "http://127.0.0.1/private"})
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        with pytest.raises(ValueError, match="官方来源"):
            await fetch_official_document(URL, client=client)
    assert calls == [URL]


@pytest.mark.asyncio
async def test_official_fetch_and_failed_fetch_preserve_saved_versions(tmp_path):
    store = PolicyStore(tmp_path / "policy.db")
    async with httpx.AsyncClient(transport=httpx.MockTransport(
        lambda request: httpx.Response(200, text=HTML, headers={"content-type": "text/html; charset=utf-8"}),
    )) as client:
        document = await fetch_official_document(URL, client=client)
    first = store.save_document("test", document)
    assert store.save_document("test", {**document, "fetchedAt": "2026-10-13T12:00:00+00:00"})["revision"] == first["revision"]
    second = store.save_document("test", {**document, "text": document["text"].replace("2027年", "2028年")})
    assert second["revision"] != first["revision"]
    assert len(store.document_versions("test")) == 2
    assert "text" not in store.document_summaries()["test"]
    async with httpx.AsyncClient(transport=httpx.MockTransport(lambda request: httpx.Response(503))) as client:
        with pytest.raises(httpx.HTTPStatusError):
            await fetch_official_document(URL, client=client)
    assert store.document_versions("test")[0]["revision"] == second["revision"]


def test_assessment_is_not_fact_and_future_documents_are_not_history():
    event = {"id": "test", "title": "测试政策", "date": "2026-09-01", "summary": "官方摘要",
             "sourceUrl": URL, "rationale": ["规则判断"], "marketScope": [], "documentType": "formal-policy"}
    future = {**event, "id": "future", "date": "2026-10-01"}
    interpretation = build_policy_interpretation(event, [future])
    assert interpretation["impactAnalysis"]["facts"] == ["官方摘要"]
    assert interpretation["assessment"]["rationale"] == ["规则判断"]
    assert not interpretation["historicalComparison"]["matchedPolicies"]


def test_text_comparison_does_not_substitute_summary_or_truncated_text():
    before = parse_official_document(HTML, URL)
    after = parse_official_document(HTML.replace("2027年", "2028年"), URL)
    result = compare_documents(after, before, relation="same-page-revision")
    assert result["status"] == "available" and result["changeCount"] == 1
    assert "2027年" in result["changes"][0]["before"][0]
    assert "2028年" in result["changes"][0]["after"][0]
    assert result["relation"] == "same-page-revision"
    assert compare_documents(after, None)["status"] == "unavailable"
    assert compare_documents({**after, "truncated": True}, before)["status"] == "unavailable"


def test_transmission_is_anchored_in_body_not_summary():
    document = parse_official_document(HTML.replace("加强政策研究工作", "加强人工智能与算力研究工作"), URL)
    document["revision"] = 7
    rows = transmission_hypotheses(document)
    technology = next(row for row in rows if row["id"] == "technology")
    assert technology["status"] == "hypothesis" and technology["reviewStatus"] == "unreviewed"
    assert technology["documentRevision"] == 7
    assert technology["evidence"][0]["quote"] in document["text"]
    assert technology["indicators"] and technology["invalidation"]
    assert not transmission_hypotheses(None)


@pytest.mark.asyncio
async def test_gov_discovery_uses_official_index_when_rsshub_fails():
    from newma_policy.collector import collect_policy_feeds
    from newma_policy.service import OFFICIAL_SOURCES
    def handler(request):
        if request.url.host == "rsshub.local":
            return httpx.Response(503)
        assert str(request.url) == "https://www.gov.cn/zhengce/zuixin/ZUIXINZHENGCE.json"
        return httpx.Response(200, json=[{"TITLE": "测试政策通知", "URL": URL, "DOCRELPUBTIME": "2026-09-24"}])
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        events, state = await collect_policy_feeds([OFFICIAL_SOURCES[0]], "http://rsshub.local", 1, client)
    assert state["status"] == "ready"
    assert "JSON" in state["feeds"][0]["reason"]
    assert events[0]["sourceUrl"] == URL
    assert "正文尚未读取" in events[0]["summary"]


def test_sector_framework_is_not_strategic_due_to_referenced_authority():
    from newma_policy.collector import assess_policy
    assert assess_policy("铁路科技创新规划通知", "依据国务院条例推进工作")[0] == 2


@pytest.mark.asyncio
async def test_directory_summary_reflects_saved_body_without_claiming_verified_clauses(tmp_path):
    from newma_policy.service import policy_dashboard, policy_events

    database = tmp_path / "policy.db"
    store = PolicyStore(database)
    event = {**policy_events()[0], "id": "feed-gov-test", "discoveredBy": "rsshub",
             "title": "测试政策通知", "summary": "官方政策目录已发现此文件，正文尚未读取；目录标题不能代替条款证据。"}
    store.upsert_events([event])
    before = await policy_dashboard(database_path=database)
    assert "正文尚未读取" in next(row for row in before["events"] if row["id"] == event["id"])["summary"]
    store.save_document(event["id"], parse_official_document(HTML, URL))
    after = await policy_dashboard(database_path=database)
    row = next(row for row in after["events"] if row["id"] == event["id"])
    assert row["documentEvidence"]["status"] == "available"
    assert "正文已保存" in row["summary"]
    assert "正文尚未读取" not in row["summary"]
    assert "核验条款" in row["summary"]


def test_import_document_persists_and_interpretation_uses_body(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient
    from newma_policy.app import create_app
    from newma_policy.runtime import Settings
    async def fetch(url):
        return parse_official_document(HTML, URL)
    monkeypatch.setattr("newma_policy.routes.fetch_official_document", fetch)
    with TestClient(create_app(Settings(database_path=tmp_path / "policy.db"))) as client:
        result = client.post("/api/policy-analysis/import", json={"url": URL})
        assert result.status_code == 200
        identity = result.json()["event"]["id"]
        document = client.get(f"/api/policy-analysis/events/{identity}/document").json()
        assert document["text"] and document["revision"]
        report = client.post(f"/api/policy-analysis/events/{identity}/interpretation").json()
        assert report["impactAnalysis"]["basis"] == "official-text-excerpts"
        assert report["reviewStatus"] == "unreviewed"
        events = client.get("/api/policy-analysis?as_of=2026-10-13").json()["events"]
        event = next(item for item in events if item["id"] == identity)
        assert event["lifecycleStage"] == "published"  # Dec 1 is not effective in October.
        events = client.get("/api/policy-analysis?as_of=2026-12-02").json()["events"]
        event = next(item for item in events if item["id"] == identity)
        assert event["lifecycleStage"] == "effective"
        assert event["lifecycleBasis"] == "official-effective-date"


def test_reextract_commencement_keeps_old_evidence_and_updates_dashboard(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient
    from newma_policy.app import create_app
    from newma_policy.runtime import Settings

    database = tmp_path / "policy.db"
    parsed = parse_official_document(news_document(
        '公布《测试政策条例》（以下简称《条例》），自2027年1月1日起施行。'), URL)
    old = {**parsed, "effectiveAt": None, "effectiveDateQuote": None}
    response = old

    async def fetch(url):
        return response

    monkeypatch.setattr("newma_policy.routes.fetch_official_document", fetch)
    with TestClient(create_app(Settings(database_path=database))) as client:
        imported = client.post("/api/policy-analysis/import", json={"url": URL}).json()
        identity = imported["event"]["id"]
        first = imported["document"]
        response = parsed
        updated = client.post(f"/api/policy-analysis/events/{identity}/document")
        assert updated.status_code == 200
        current = updated.json()
        assert current["revision"] > first["revision"]
        assert current["text"] == first["text"]
        assert current["effectiveAt"] == "2027-01-01"
        versions = PolicyStore(database).document_versions(identity)
        assert versions[1]["effectiveAt"] is None
        assert versions[1]["revision"] == first["revision"]
        repeated = client.post(f"/api/policy-analysis/events/{identity}/document").json()
        assert repeated["revision"] == current["revision"]
        for as_of, stage in [("2026-11-09", "published"), ("2027-01-01", "effective")]:
            data = client.get(f"/api/policy-analysis?as_of={as_of}").json()
            event = next(row for row in data["events"] if row["id"] == identity)
            assert event["date"] == "2026-11-09"
            assert event["lifecycleStage"] == stage
            assert event["documentEvidence"]["effectiveAt"] == "2027-01-01"
            assert event["documentEvidence"]["effectiveDateQuote"] == parsed["effectiveDateQuote"]
        report = client.post(f"/api/policy-analysis/events/{identity}/interpretation").json()
        assert report["document"]["effectiveAt"] == "2027-01-01"
        assert report["document"]["revision"] == current["revision"]
