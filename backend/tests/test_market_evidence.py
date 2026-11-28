from datetime import date
from datetime import datetime, timedelta, timezone
from fastapi.testclient import TestClient
from newma_policy.app import create_app
from newma_policy.runtime import Settings
from newma_policy.store import PolicyStore

from newma_policy.market_evidence import policy_candidates
import pytest


@pytest.mark.parametrize("kind", ["partial", "uncollected", "recorded"])
def test_evidence_carries_collection_gaps_without_discarding_matches(tmp_path, kind):
    from newma_policy.service import OFFICIAL_SOURCES, policy_events
    now = datetime.now(timezone.utc).isoformat()
    day = datetime.now(timezone(timedelta(hours=8))).date() - timedelta(days=1)
    runs = {source["id"]: {"sourceId": source["id"], "status": "ok", "items": 1,
        "lastAttemptAt": now, "lastSuccessAt": now} for source in OFFICIAL_SOURCES}
    if kind == "partial":
        runs["nfra"].update(status="failed", reason="请求超时")
        del runs["stats"]
    elif kind == "uncollected":
        runs = {}
    store = PolicyStore(tmp_path / "policy.sqlite")
    store.upsert_events([{**policy_events(day)[0], **event(date=day.isoformat())}])
    store.record_source_runs(list(runs.values()), now)
    app = create_app(Settings(database_path=tmp_path / "policy.sqlite"))
    with TestClient(app) as client:
        data = client.get("/api/policy-analysis/market-evidence", params={
            "code": "512800.SH", "as_of": day.isoformat(), "industry": "银行"}).json()
    assert data["status"] == "ready" and data["matchedCount"] == 1
    coverage = data["collectionCoverage"]
    assert coverage["totalSources"] == 9
    assert coverage["successfulSources"] == {"partial": 7, "uncollected": 0, "recorded": 9}[kind]
    assert coverage["status"] == kind
    assert coverage["completeHistory"] is False
    assert "不代表90日历史完整" in data["note"]
    if kind == "partial":
        assert {item["sourceId"] for item in coverage["gaps"]} == {"nfra", "stats"}
        assert "国家金融监督管理总局" in data["note"] and "国家统计局" in data["note"]
    assert len(store.list_events()) == 1


def test_evidence_endpoint_reads_only_saved_entities_and_bounded_window(tmp_path, monkeypatch):
    from newma_policy.service import policy_events
    day = datetime.now(timezone(timedelta(hours=8))).date() - timedelta(days=1)
    app = create_app(Settings(database_path=tmp_path / "policy.sqlite"))
    store = PolicyStore(tmp_path / "policy.sqlite")
    store.upsert_events([{**policy_events(day)[0], **event(date=day.isoformat())}])
    reads = []
    original = PolicyStore.evidence_snapshot
    def snapshot(self):
        reads.append("snapshot")
        return original(self)
    monkeypatch.setattr(PolicyStore, "evidence_snapshot", snapshot)
    with TestClient(app) as client:
        params = {"code": "512800.SH", "as_of": day.isoformat(), "industry": "银行", "aliases": ["金融", "银行"]}
        response = client.get("/api/policy-analysis/market-evidence", params=params)
        assert response.status_code == 200, response.text
        data = response.json()
        assert data["code"] == params["code"] and data["requestedDate"] == day.isoformat()
        assert data["aliases"] == ["银行", "金融"]
        assert data["status"] == "ready" and data["matchedCount"] == 1
        assert data["items"][0]["id"] == "bank" and data["pointInTimeVerified"] is False
        assert reads == ["snapshot"]
        for changes in ({"code": "600000"}, {"as_of": (day + timedelta(days=1)).isoformat()},
                        {"as_of": "2020-01-01"}, {"aliases": ["x"] * 13},
                        {"aliases": [""]}, {"industry": ""}, {"refresh": "true"}):
            assert client.get("/api/policy-analysis/market-evidence", params={**params, **changes}).status_code == 422
        assert reads == ["snapshot"]
        assert client.post("/api/policy-analysis/market-evidence", json=params).status_code == 405
    assert len(store.list_events()) == 1

def event(key="bank", **changes):
    return {"id": key, "title": "银行政策", "date": "2026-09-15", "status": "published",
            "sourceUrl": "https://www.gov.cn/policy/test", "firstSeenAt": "2026-10-01T00:00:00+00:00",
            "entities": [{"type": "industry", "displayName": "银行", "evidence": "银行", "source": "rule"}], **changes}


def test_policy_explicit_entity_and_publication_dates_not_title_or_calendar():
    events = [event(), event("future", date="2026-10-01"), event("calendar", status="scheduled"),
              event("title-only", entities=[]), event("concept", entities=[{"type": "concept", "displayName": "银行"}]),
              event("unsafe", sourceUrl="javascript:alert(1)"), event("old", date="2025-01-01"),
              event("document-future"), event("etf", entities=[{"type": "security", "assetType": "etf", "symbol": "512800"}])]
    docs = {"document-future": {"publishedAt": "2026-09-22"}, "bank": {"publishedAt": "2026-09-16", "status": "ready"}}
    result = policy_candidates(events, docs, code="512800.SH", aliases=["银行"], as_of=date(2026, 9, 21))
    assert {item["id"] for item in result["items"]} == {"bank", "etf"}
    assert result["items"][0]["dateBasis"] == "已保存正文发布日期"
    assert result["items"][0]["publishedDate"] == "2026-09-16"
    assert all(item["timingLabel"] == "复盘日后入库，仅供事后参考" for item in result["items"])
    assert not result["pointInTimeVerified"]


def test_explicit_alias_and_missing_data_are_not_zero_or_positive_evidence():
    result = policy_candidates([event(entities=[{"type": "industry", "displayName": "证券"}])], {},
        code="512070.SH", aliases=["非银金融", "证券", "保险"], as_of=date(2026, 9, 21))
    assert result["matchedCount"] == 1
    assert result["items"][0]["documentStatus"] == "missing"
    assert "待核验" in result["items"][0]["dateBasis"]
