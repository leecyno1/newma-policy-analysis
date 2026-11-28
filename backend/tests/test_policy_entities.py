import json
import sqlite3
from datetime import date

import pytest

from newma_policy.collector import extract_policy_entities
from newma_policy.market_evidence import policy_candidates
from newma_policy.service import policy_events
from newma_policy.store import PolicyStore


@pytest.mark.parametrize("title,summary,expected", [
    ("中国人民银行公开市场业务交易公告", "中国人民银行网站", set()),
    ("中国证券监督管理委员会公告", "中国银行保险监督管理委员会联合发布", set()),
    ("中国银行业监督管理委员会通知", "中国保险监督管理委员会", set()),
    ("中国人民银行关于加快航运保险高质量发展的指导意见", "", {"保险"}),
    ("中国人民银行降低存款准备金率", "", {"银行"}),
    ("中国人民银行通知", "支持商业银行增加信贷投放", {"银行"}),
    ("中国证券监督管理委员会通知", "证券公司与保险机构风险管理", {"证券", "保险"}),
    ("中国人民银行", "银 行", set()),
])
def test_regulator_names_are_not_industry_evidence(title, summary, expected):
    entities = extract_policy_entities(title, summary)
    assert {item["displayName"] for item in entities if item["type"] == "industry"} == expected
    if "存款" in title:
        assert next(item for item in entities if item["displayName"] == "银行")["evidence"] == "存款"


def test_existing_rule_entities_rechecked_without_rewriting_saved_records(tmp_path):
    path = tmp_path / "policy.sqlite3"
    store = PolicyStore(path)
    original = policy_events(date(2026, 11, 9))[0]
    original.update(id="saved-shipping", title="中国人民银行关于航运保险的指导意见", summary="支持航运保险发展",
        date="2026-11-06", status="published", sourceUrl="https://www.mofcom.gov.cn/test",
        entities=[
            {"type":"industry", "displayName":"银行", "source":"rule", "evidence":"银行"},
            {"type":"industry", "displayName":"保险", "source":"rule", "evidence":"保险"},
            {"type":"industry", "displayName":"交通运输", "source":"manual", "evidence":"人工核验"},
            {"type":"etf", "assetType":"etf", "displayName":"医药ETF", "symbol":"512010", "source":"rule"}])
    store.upsert_events([original])
    with sqlite3.connect(path) as db:
        before = db.execute("SELECT entities_json,first_seen_at,last_seen_at FROM policy_events").fetchone()
    read = store.list_events()
    assert [item["displayName"] for item in read[0]["entities"]] == ["保险", "交通运输", "医药ETF"]
    assert policy_candidates(read, {}, code="512800.SH", aliases=["银行"], as_of=date(2026,11,6))["matchedCount"] == 0
    assert policy_candidates(read, {}, code="512070.SH", aliases=["保险"], as_of=date(2026,11,6))["matchedCount"] == 1
    with sqlite3.connect(path) as db:
        after = db.execute("SELECT entities_json,first_seen_at,last_seen_at FROM policy_events").fetchone()
    assert after == before
    assert json.loads(before[0])[0]["displayName"] == "银行"


def test_full_document_industry_is_not_deleted_using_only_short_summary(tmp_path):
    store = PolicyStore(tmp_path / "import.sqlite3")
    imported = policy_events(date(2026, 11, 9))[0]
    imported.update(id="official-import", title="关于支持企业发展的通知", summary="摘要前280字未包含行业条款",
        discoveredBy="official-import", entities=[
            {"type":"industry", "displayName":"银行", "source":"rule", "evidence":"信贷"}])
    store.upsert_events([imported])
    assert store.list_events()[0]["entities"] == imported["entities"]
    store.save_document(imported["id"], {"text":"中国人民银行发布。" + "背景说明。" * 100 + "增加商业银行信贷支持。",
        "sourceUrl":"https://www.pbc.gov.cn/test", "publishedAt":"2026-11-06", "fetchedAt":"2026-11-09T12:00:00Z"})
    assert store.list_events()[0]["entities"][0]["displayName"] == "银行"
    store.save_document(imported["id"], {"text":"中国人民银行发布，支持航运保险发展。",
        "sourceUrl":"https://www.pbc.gov.cn/test", "publishedAt":"2026-11-06", "fetchedAt":"2026-11-09T13:00:00Z"})
    assert store.list_events()[0]["entities"] == []
