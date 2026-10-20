"""Policy-owned settings; Desk injects its existing configuration at this seam."""
from pathlib import Path

from fastapi import HTTPException, Request
from pydantic import Field, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict
from urllib.parse import urlsplit


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="POLICY_RESEARCH_", env_file=None, extra="ignore")

    database_path: Path = Path.home() / ".local/state/newma-policy/policy.sqlite3"
    policy_rsshub_base_url: str = ""
    policy_collector_timeout_seconds: float = Field(default=8.0, gt=0, le=30)
    policy_refresh_seconds: float = Field(default=14400, ge=300, le=86400)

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
