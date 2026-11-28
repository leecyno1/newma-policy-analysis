from __future__ import annotations

import asyncio
import logging
from pathlib import Path

from newma_policy.service import policy_dashboard


logger = logging.getLogger(__name__)


class PolicyRefreshService:
    def __init__(
        self,
        *,
        database_path: Path,
        rsshub_base_url: str,
        timeout_seconds: float,
        interval_seconds: float,
    ):
        self._database_path = database_path
        self._rsshub_base_url = rsshub_base_url
        self._timeout_seconds = timeout_seconds
        self._interval_seconds = interval_seconds
        self._stop_event = asyncio.Event()
        self._task: asyncio.Task[None] | None = None
        self._refresh_task: asyncio.Task[dict] | None = None

    def start(self) -> None:
        if not self._rsshub_base_url or (self._task and not self._task.done()):
            return
        self._stop_event = asyncio.Event()
        self._task = asyncio.create_task(self._run())

    async def stop(self) -> None:
        self._stop_event.set()
        if self._task is not None:
            await self._task
            self._task = None
        if self._refresh_task is not None:
            # Manual collection may still run after its HTTP waiter disconnects.
            await asyncio.gather(self._refresh_task, return_exceptions=True)
            self._refresh_task = None

    async def refresh(self) -> dict:
        if self._refresh_task is None or self._refresh_task.done():
            self._refresh_task = asyncio.create_task(policy_dashboard(
                database_path=self._database_path,
                rsshub_base_url=self._rsshub_base_url,
                timeout_seconds=self._timeout_seconds,
                refresh=True,
            ))
            self._refresh_task.add_done_callback(self._observe_refresh)
        # One caller cancelling must not cancel other callers or the scheduler.
        return await asyncio.shield(self._refresh_task)

    @staticmethod
    def _observe_refresh(task: asyncio.Task[dict]) -> None:
        if not task.cancelled() and (error := task.exception()) is not None:
            logger.error("Policy refresh result unconfirmed (%s)", type(error).__name__)

    async def _run(self) -> None:
        while not self._stop_event.is_set():
            try:
                await self.refresh()
            except Exception:
                # The shared task reports failures even if every waiter disconnected.
                pass
            try:
                await asyncio.wait_for(
                    self._stop_event.wait(), timeout=self._interval_seconds
                )
            except TimeoutError:
                continue
