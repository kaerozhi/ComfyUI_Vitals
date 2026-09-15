"""Single-flight, demand-driven sampling shared by every browser client."""

import asyncio
import logging
from concurrent.futures import ThreadPoolExecutor
import time

from .collector import Collector


class SamplingService:
    def __init__(self):
        self.collector = Collector()
        self.executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="vitals")
        self.pending = None
        self.cached = None
        self.sampled_at = 0

    async def _sample(self):
        result = await asyncio.get_running_loop().run_in_executor(self.executor, self.collector.collect)
        self.cached = result
        self.sampled_at = time.monotonic()
        return result

    async def get(self):
        if self.cached is not None and time.monotonic() - self.sampled_at < 1:
            return self.cached
        if self.pending is None or self.pending.done():
            self.pending = asyncio.create_task(self._sample())
            # A disconnected HTTP client must not leave an unobserved exception.
            self.pending.add_done_callback(lambda task: task.exception() if not task.cancelled() else None)
        return await asyncio.shield(self.pending)

    async def close(self, _app):
        try:
            if self.pending is not None:
                await asyncio.shield(self.pending)
        except Exception:
            logging.warning("[Vitals] Last sample failed during cleanup", exc_info=True)
        finally:
            try:
                await asyncio.get_running_loop().run_in_executor(self.executor, self.collector.close)
            finally:
                self.executor.shutdown(wait=False)
