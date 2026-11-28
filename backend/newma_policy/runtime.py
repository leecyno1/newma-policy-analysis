"""Policy-owned settings; Desk injects its existing configuration at this seam."""
from pathlib import Path
from typing import Literal

from fastapi import HTTPException, Request
from pydantic import Field, field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict
from urllib.parse import urlsplit


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="POLICY_RESEARCH_", env_file=None, extra="ignore")

    database_path: Path = Path.home() / ".local/state/newma-policy/policy.sqlite3"
    notebook_path: Path | None = None
    policy_rsshub_base_url: str = ""
    policy_collector_timeout_seconds: float = Field(default=25.0, gt=0, le=30)
    policy_refresh_seconds: float = Field(default=14400, ge=300, le=86400)
    access_mode: Literal["local", "desk"] = "local"
    desk_scope_url: str = ""

    @model_validator(mode="after")
    def validate_access(self):
        from .access import validate_scope_url
        if self.notebook_path is not None and self.notebook_path.resolve() == self.database_path.resolve():
            raise ValueError("notebook_path must not select the public policy database")
        if self.access_mode == "desk":
            validate_scope_url(self.desk_scope_url)
        elif self.desk_scope_url:
            raise ValueError("desk_scope_url requires access_mode=desk")
        return self

    @property
    def local_notebook_path(self) -> Path:
        return self.notebook_path or self.database_path.with_suffix(".notebook.sqlite3")

    @field_validator("policy_rsshub_base_url")
    @classmethod
    def validate_rsshub_url(cls, value: str) -> str:
        if not value:
            return value
        parsed = urlsplit(value)
        if (parsed.scheme not in {"http", "https"} or not parsed.netloc
                or parsed.username is not None or parsed.password is not None
                or parsed.query or parsed.fragment):
            raise ValueError("Policy RSSHub base URL must be an HTTP URL")
        return value.rstrip("/")


def get_settings(request: Request) -> Settings:
    settings = getattr(request.app.state, "policy_settings", None)
    if settings is None:
        raise HTTPException(503, "政策研究运行配置未接入")
    return settings
