"""Policy-owned retrospective evidence; no collection or private notebooks."""
from datetime import date, datetime, timedelta, timezone
from urllib.parse import urlsplit

from pydantic import BaseModel, ConfigDict, Field, field_validator

from .store import PolicyStore

class EvidenceQuery(BaseModel):
    model_config = ConfigDict(extra="forbid")
    code: str = Field(pattern=r"^\d{6}\.(SH|SZ)$")
    as_of: date
    industry: str = Field(min_length=1, max_length=32)
    aliases: list[str] = Field(default_factory=list, max_length=12)

    @field_validator("as_of")
    @classmethod
    def ended_day(cls, value):
        today = datetime.now(timezone(timedelta(hours=8))).date()
        if not today - timedelta(days=150) <= value < today:
            raise ValueError("复盘日期须为最近150天内已结束的日期")
        return value

    @field_validator("aliases")
    @classmethod
    def bounded_aliases(cls, values):
        if any(not value or len(value) > 32 for value in values):
            raise ValueError("行业别名须为1至32字符")
        return list(dict.fromkeys(values))


def iso_date(value) -> str | None:
    value = str(value or "").replace("-", "")
    if len(value) != 8:
        return None
    try:
        return datetime.strptime(value, "%Y%m%d").date().isoformat()
    except ValueError:
        return None

def policy_candidates(events: list[dict], documents: dict, *, code: str, aliases: list[str], as_of: date) -> dict:
    start, end = (as_of - timedelta(days=89)).isoformat(), as_of.isoformat()
    matches = []
    for event in events:
        document = documents.get(event["id"], {})
        # A saved official publication date overrides the event/calendar date.
        published = iso_date(document.get("publishedAt") or event.get("date"))
        if event.get("status") != "published" or not published or not start <= published <= end:
            continue
        url = event.get("sourceUrl", "")
        if urlsplit(url).scheme not in {"https", "http"} or not urlsplit(url).hostname:
            continue
        entities = [entity for entity in event.get("entities", [])
                    if (entity.get("type") == "industry" and entity.get("displayName") in aliases)
                    or (entity.get("assetType") == "etf" and entity.get("symbol") == code.split(".")[0])]
        if not entities:
            continue
        first_seen = event.get("firstSeenAt")
        try:
            seen_date = datetime.fromisoformat(first_seen.replace("Z", "+00:00")).astimezone(timezone(timedelta(hours=8))).date().isoformat()
        except (AttributeError, ValueError, TypeError):
            seen_date = None
        matches.append({"id": event["id"], "title": event["title"], "publishedDate": published,
            "dateBasis": "已保存正文发布日期" if document.get("publishedAt") else "政策记录日期，原文发布日期待核验",
            "institution": event.get("institution"), "sourceUrl": url,
            "firstSeenAt": first_seen, "documentFetchedAt": document.get("fetchedAt"),
            "documentStatus": document.get("status", "missing"),
            "timingLabel": "复盘日后入库，仅供事后参考" if seen_date and seen_date > end else "内容历史版本未核验",
            "matchedEntities": [{key: entity.get(key) for key in ("displayName", "type", "evidence", "source", "confidence")} for entity in entities],
            "pointInTimeVerified": False})
    matches.sort(key=lambda row: (row["publishedDate"], row["id"]), reverse=True)
    return {"items": matches[:8], "matchedCount": len(matches), "start": start, "end": end,
            "pointInTimeVerified": False,
            "note": "仅按明确行业实体/ETF代码关联；规则命中不证明受益方向。仅列截止日前90日已发布记录，不纳入排名或历史交易确认。"}


def read_market_evidence(database_path, query: EvidenceQuery):
    from .service import OFFICIAL_SOURCES

    store = PolicyStore(database_path)
    aliases = list(dict.fromkeys([query.industry, *query.aliases]))
    events, documents, runs = store.evidence_snapshot()
    result = policy_candidates(events, documents,
        code=query.code, aliases=aliases, as_of=query.as_of)
    sources = [{"sourceId": source["id"], "name": source["name"],
                **{key: runs.get(source["id"], {}).get(key) for key in
                   ("status", "lastAttemptAt", "lastSuccessAt", "reason")}}
               for source in OFFICIAL_SOURCES if source["rssHubPath"]]
    gaps = [source for source in sources if source["status"] != "ok"]
    successful = len(sources) - len(gaps)
    coverage = {"status": "uncollected" if not any(source["status"] for source in sources)
                else "partial" if gaps else "recorded",
                "totalSources": len(sources), "successfulSources": successful,
                "sources": sources, "gaps": gaps, "completeHistory": False}
    coverage_note = (f"各渠道最近一次留存采集记录成功 {successful}/{len(sources)}；"
                     "不是本次重新采集，不代表90日历史完整或当前来源可用。")
    if gaps:
        coverage_note += "未确认渠道：" + "、".join(source["name"] for source in gaps) + "；未命中不代表没有相关政策。"
    return {**result, "schemaVersion": "newma-desk.policy-market-evidence.v1",
        "code": query.code, "requestedDate": query.as_of.isoformat(), "industry": query.industry,
        "aliases": aliases, "status": "ready", "reason": "", "source": "policy-library",
        "collectionCoverage": coverage, "note": coverage_note + result["note"],
        "retrievedAt": datetime.now(timezone.utc).isoformat()}
