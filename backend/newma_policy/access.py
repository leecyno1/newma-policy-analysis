"""Domain operations delegate signed-session validation to the owning Desk."""
import re
from urllib.parse import urlsplit

import httpx
from fastapi import HTTPException, Request, Response

POLICY_MODULES = frozenset({"policy-analysis", "policy-calendar", "policy-flow", "policy-interpretation"})


def required_permissions(path: str, method: str) -> tuple[str, ...] | None:
    read = ("investment.read",)
    write = (*read, "storage.write")
    if (method, path) == ("GET", "/api/policy-analysis/market-evidence"):
        return read
    if (method, path) in {("GET", "/api/policy-analysis"), ("POST", "/api/policy-analysis/refresh")}:
        return read
    if method == "POST" and path == "/api/policy-analysis/import":
        return write
    match = re.fullmatch(r"/api/policy-analysis/events/[^/]+/(document|assessment|interpretation)", path)
    if match:
        operation = match[1]
        if (method, operation) in {("GET", "document"), ("POST", "interpretation")}:
            return read
        if (method, operation) in {("POST", "document"), ("PATCH", "assessment")}:
            return write
    return None


def validate_scope_url(value: str) -> str:
    url = urlsplit(value)
    if (url.scheme != "http" or url.hostname not in {"127.0.0.1", "::1", "localhost"}
            or url.path != "/api/mods/runtime/policy-scope" or url.username is not None
            or url.password is not None or url.query or url.fragment):
        raise ValueError("desk_scope_url must select the loopback Desk policy-scope validator")
    return value


async def authorize_policy(request: Request, response: Response):
    response.headers["Cache-Control"] = "private, no-store"
    settings = request.app.state.policy_settings
    if settings.access_mode == "local":
        if any(key in request.headers for key in ("authorization", "x-newma-desk-instance-id", "x-newma-desk-session")):
            raise HTTPException(503, "当前为本机单用户模式，未配置 Desk 会话校验")
        return
    if required_permissions(request.url.path, request.method) is None:
        raise HTTPException(403, "当前政策操作未获授权")
    authorization = request.headers.get("authorization", "")
    instance = request.headers.get("x-newma-desk-instance-id", "")
    if not authorization.startswith("Bearer ") or not authorization[7:] or not instance:
        raise HTTPException(401, "需要有效的 Desk 会话和实例")
    try:
        async with httpx.AsyncClient(timeout=8, trust_env=False, follow_redirects=False) as client:
            checked = await client.post(settings.desk_scope_url,
                headers={"Authorization": authorization, "X-Newma-Desk-Instance-Id": instance},
                json={"method": request.method, "path": request.url.path})
        if checked.status_code in (401, 403):
            raise HTTPException(checked.status_code, "Desk 会话已失效或未获政策操作权限")
        if checked.status_code != 200:
            raise ValueError("scope unavailable")
        identity = checked.json()
        if not isinstance(identity, dict) or not all(
            isinstance(identity.get(key), str) and identity[key] for key in ("userId", "workspaceId")
        ):
            raise ValueError("invalid scope")
        # Public policy documents remain project-owned. Private notebooks stay in Desk storage.
        return identity["userId"], identity["workspaceId"]
    except (httpx.HTTPError, ValueError) as error:
        raise HTTPException(503, "Desk 授权校验暂不可用，未回退到本机匿名访问") from error
