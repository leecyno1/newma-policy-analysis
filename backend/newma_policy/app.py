"""Independent policy API. Refresh scheduling is explicit, never host-owned."""
from contextlib import asynccontextmanager
from pathlib import Path
from datetime import datetime, timezone
from uuid import uuid4

from fastapi import Depends, FastAPI
from fastapi.staticfiles import StaticFiles

from .refresher import PolicyRefreshService
from .routes import router
from .runtime import Settings
from .release import process_release
from .access import authorize_policy
from .notebook import router as notebook_router


_INSTANCE = {"id": str(uuid4()), "started_at": datetime.now(timezone.utc).isoformat()}


def create_app(settings: Settings | None = None, frontend_dist: str | None = None,
               *, enable_refresh: bool = False) -> FastAPI:
    settings = settings or Settings()
    refresher = PolicyRefreshService(
        database_path=settings.database_path,
        rsshub_base_url=settings.policy_rsshub_base_url,
        timeout_seconds=settings.policy_collector_timeout_seconds,
        interval_seconds=settings.policy_refresh_seconds,
    )

    @asynccontextmanager
    async def lifespan(app):
        if enable_refresh:
            refresher.start()
        try:
            yield
        finally:
            await refresher.stop()

    app = FastAPI(title="Policy Research", version="0.5.0", lifespan=lifespan)
    app.state.policy_settings = settings
    app.state.policy_refresh_service = refresher
    app.include_router(router, dependencies=[Depends(authorize_policy)])
    app.include_router(notebook_router, dependencies=[Depends(authorize_policy)])

    @app.get("/api/health")
    async def health():
        return {"ok": True, "service": "newma-policy-analysis", "project": "policy-analysis", "agent": "host-only",
                "accessMode": settings.access_mode,
                "release": process_release(), "runtime": {"instance": dict(_INSTANCE)},
                "rsshubConfigured": bool(settings.policy_rsshub_base_url),
                "scheduledRefresh": enable_refresh}

    if frontend_dist:
        directory = Path(frontend_dist).resolve(strict=True)
        if not (directory / "index.html").is_file():
            raise ValueError("frontend_dist must contain a built index.html")
        app.mount("/mod-runtime/policy-analysis", StaticFiles(directory=directory, html=True), name="desk-frontend")
        app.mount("/", StaticFiles(directory=directory, html=True), name="frontend")
    return app


def main():
    import argparse
    import uvicorn
    parser = argparse.ArgumentParser(description="Independent policy research runtime")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=18953)
    parser.add_argument("--frontend-dist")
    parser.add_argument("--enable-refresh", action="store_true", help="Enable scheduled RSSHub collection")
    state_mode = parser.add_mutually_exclusive_group()
    state_mode.add_argument("--check-state", action="store_true", help="只读检查显式数据库，不启动服务或初始化")
    state_mode.add_argument("--require-existing-state", action="store_true", help="启动前要求完整的独立政策库，不创建空库或迁库")
    args = parser.parse_args()
    settings = Settings()
    if args.check_state or args.require_existing_state:
        import json
        from .state import inspect_state
        if "database_path" not in settings.model_fields_set or not settings.database_path.is_absolute():
            parser.error("必须显式配置 POLICY_RESEARCH_DATABASE_PATH 绝对路径")
        state = inspect_state(settings.database_path)
        ready = state["status"] == "ready" and state["dedicated"] is True
        if args.check_state:
            print(json.dumps(state, ensure_ascii=False))
            parser.exit(0 if ready else 2)
        if not ready:
            parser.error("业务库缺失、不完整或包含其他项目数据；请先确认归属，未创建或迁移数据库")
    if args.host not in {"127.0.0.1", "::1", "localhost"}:
        parser.error("仅支持本机监听；远程入口须由受控宿主提供")
    uvicorn.run(create_app(settings, frontend_dist=args.frontend_dist, enable_refresh=args.enable_refresh),
                host=args.host, port=args.port)


if __name__ == "__main__":
    main()
