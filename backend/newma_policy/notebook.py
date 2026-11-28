"""Local-only research notes. Desk mode keeps using its scoped storage gateway."""
import json
import sqlite3
from contextlib import closing
from datetime import date, datetime, timezone
from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator

from .runtime import Settings, get_settings

router = APIRouter(prefix="/api/policy-analysis/notebook")


class Followup(BaseModel):
    model_config = ConfigDict(extra="forbid")
    policyId: str = Field(min_length=1, max_length=200)
    documentRevision: int | None = Field(default=None, ge=1)
    sourceUrl: str
    savedAt: str = ""
    state: Literal["watching", "observing", "archived"]
    note: str = Field(max_length=50000)
    observation: str = Field(max_length=50000)
    nextReview: str
    report: dict[str, Any]

    @model_validator(mode="after")
    def validate_snapshot(self):
        document = self.report.get("document") or {}
        if not isinstance(document, dict):
            raise ValueError("底稿正文版本格式错误")
        if (self.report.get("mode") != "rule" or not isinstance(self.report.get("title"), str)
                or any(not isinstance(self.report.get(key), dict) for key in
                       ("impactAnalysis", "historicalComparison", "transcriptComparison"))):
            raise ValueError("研究底稿不完整")
        if (self.report.get("policyId") != self.policyId
                or self.report.get("sourceUrl") != self.sourceUrl
                or document.get("revision") != self.documentRevision):
            raise ValueError("底稿的政策、来源或正文版本不一致")
        if self.nextReview:
            date.fromisoformat(self.nextReview)
        # Store evidence, not a duplicate of the public full-text document.
        if isinstance(document, dict) and self.report.get("document") is not None:
            self.report["document"] = {k: v for k, v in document.items() if k not in {"text", "paragraphs"}}
        return self


class SaveFollowup(BaseModel):
    value: Followup
    expectedRevision: int = Field(ge=0, strict=True)


def local_path(settings: Settings = Depends(get_settings)):
    if settings.access_mode != "local":
        raise HTTPException(403, "Desk 研究跟踪须使用用户工作区存储")
    return settings.local_notebook_path.resolve()


def read_record(conn, policy_id):
    row = conn.execute("SELECT revision, value FROM policy_followups WHERE policy_id=?", (policy_id,)).fetchone()
    if row is None:
        raise HTTPException(404, "尚无本机跟踪记录")
    value = Followup.model_validate_json(row[1]).model_dump(exclude_none=True)
    if value["policyId"] != policy_id or row[0] < 1:
        raise ValueError("Invalid notebook record")
    return {"revision": row[0], "value": value}


@router.get("/{policy_id}")
def get_followup(policy_id: str, path=Depends(local_path)):
    if not path.exists():
        raise HTTPException(404, "尚无本机跟踪记录")
    try:
        with closing(sqlite3.connect(f"{path.as_uri()}?mode=ro", uri=True)) as conn:
            return read_record(conn, policy_id)
    except (sqlite3.Error, ValidationError, ValueError, TypeError, AttributeError) as exc:
        raise HTTPException(503, "本机笔记无法读取，未作为空记录处理") from exc


@router.put("/{policy_id}")
def save_followup(policy_id: str, body: SaveFollowup, path=Depends(local_path)):
    if body.value.policyId != policy_id:
        raise HTTPException(422, "底稿与当前政策不一致")
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        # Only an explicit save can create a new, separate notebook file.
        try:
            with path.open("xb"):
                pass
            created = True
            path.chmod(0o600)
        except FileExistsError:
            created = False
        with closing(sqlite3.connect(f"{path.as_uri()}?mode=rw", uri=True)) as conn, conn:
            if created:
                conn.execute("CREATE TABLE policy_followups (policy_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, value TEXT NOT NULL)")
                conn.commit()
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute("SELECT revision FROM policy_followups WHERE policy_id=?", (policy_id,)).fetchone()
            current = row[0] if row else 0
            if current != body.expectedRevision:
                raise HTTPException(409, "本机记录已在他处更新；未覆盖，请保留草稿后重新载入合并")
            value = body.value.model_dump(exclude_none=True)
            value["savedAt"] = datetime.now(timezone.utc).isoformat()
            conn.execute("INSERT INTO policy_followups VALUES (?, ?, ?) ON CONFLICT(policy_id) DO UPDATE SET revision=excluded.revision, value=excluded.value",
                         (policy_id, current + 1, json.dumps(value, ensure_ascii=False)))
            record = read_record(conn, policy_id)
        return record
    except (sqlite3.Error, OSError, ValidationError, ValueError, TypeError, AttributeError) as exc:
        raise HTTPException(503, "本机笔记保存未获确认；请保留草稿，重新载入核对，不会自动重试") from exc
