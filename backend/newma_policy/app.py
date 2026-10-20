"""Independent policy API. Refresh scheduling is explicit, never host-owned."""
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles

from .refresher import PolicyRefreshService
from .routes import router
from .runtime import Settings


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
    app.include_router(router)

    @app.get("/api/health")
    async def health():
        return {"ok": True, "project": "policy-analysis", "agent": "host-only",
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
    args = parser.parse_args()
    uvicorn.run(create_app(frontend_dist=args.frontend_dist, enable_refresh=args.enable_refresh),
                host=args.host, port=args.port)


if __name__ == "__main__":
    main()
