"""Release cached models and execution outputs through ComfyUI's own worker.

ComfyUI runs every prompt on a single worker thread, and that thread owns both the
loaded models and the execution cache. Releasing either from an HTTP handler would
race a running prompt, so this module asks the worker instead, using the same
``unload_models`` / ``free_memory`` flags that ``POST /free`` sets. The worker
consumes them between prompts, which is exactly when the memory is safe to drop.

Two details shape the wait below:

* ``PromptQueue.set_flag`` notifies the queue condition, and ``PromptQueue.get``
  returns ``None`` on that notify, so an idle worker picks the flags up at once.
* ``main.prompt_worker`` reads the flags with ``reset=True``, so flags that have
  disappeared mean the worker has already started the release. A short settle wait
  then lets the model list drain before the "after" readings are taken.
"""

import asyncio
import logging
import time

WAIT_SECONDS = 8.0
SETTLE_SECONDS = 2.0
POLL_SECONDS = 0.05

# One purge at a time. A plain flag keeps this module free of event-loop state,
# which matters for tests and for ComfyUI's own module reloads.
_running = False


def _queue():
    from server import PromptServer

    return PromptServer.instance.prompt_queue


def _management():
    import comfy.model_management

    return comfy.model_management


def snapshot():
    """Best-effort memory readings around a purge; never raises."""
    readings = {"loaded_models": None, "vram_free": None, "vram_total": None,
                "ram_available": None}
    try:
        management = _management()
    except Exception:
        logging.debug("[Vitals] ComfyUI memory management unavailable", exc_info=True)
        management = None
    if management is not None:
        try:
            readings["loaded_models"] = len(management.loaded_models())
        except Exception:
            logging.debug("[Vitals] Loaded model count unavailable", exc_info=True)
        try:
            readings["vram_free"] = management.get_free_memory()
            readings["vram_total"] = management.get_total_memory()
        except Exception:
            logging.debug("[Vitals] Device memory unavailable", exc_info=True)
    try:
        import psutil

        readings["ram_available"] = psutil.virtual_memory().available
    except Exception:
        logging.debug("[Vitals] Available RAM unavailable", exc_info=True)
    return readings


def pending(queue):
    """True while the worker has not consumed the purge flags.

    ``None`` means this ComfyUI cannot report flags without consuming them, which
    is the case before ``get_flags`` gained its ``reset`` argument.
    """
    try:
        flags = queue.get_flags(reset=False)
    except TypeError:
        return None
    return bool(flags.get("unload_models") or flags.get("free_memory"))


def busy(queue):
    """True while a prompt is queued or running, so the worker cannot act yet."""
    try:
        return queue.get_tasks_remaining() > 0
    except Exception:
        logging.debug("[Vitals] Queue state unavailable", exc_info=True)
        return False


async def _settle(management, seconds):
    """Wait briefly for the loaded-model list to empty after the flags clear."""
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        try:
            if not management.loaded_models():
                return
        except Exception:
            return
        await asyncio.sleep(POLL_SECONDS)


async def purge(wait=WAIT_SECONDS):
    """Unload cached models and clear the execution cache; report both sides."""
    global _running
    if _running:
        # A second click while the first purge still waits would only add the same
        # two flags again, so report the wait instead of queueing another one.
        return {"requested": False, "deferred": False, "busy": True,
                "completed": None, "before": None, "after": None}
    _running = True
    try:
        return await _purge(wait)
    finally:
        _running = False


async def _purge(wait):
    queue = _queue()
    busy_now = busy(queue)
    before = snapshot()
    queue.set_flag("unload_models", True)
    queue.set_flag("free_memory", True)
    if busy_now:
        # The worker is mid-prompt and will apply both flags when it finishes, so
        # there is nothing to wait for here: report the request, not a result.
        return {"requested": True, "deferred": True, "busy": True,
                "completed": None, "before": before, "after": None}
    deadline = time.monotonic() + wait
    completed = None
    while True:
        state = pending(queue)
        if state is None:
            # This ComfyUI cannot report flags without consuming them, so give the
            # worker a short grace and report the request without a confirmation.
            await asyncio.sleep(min(wait, 0.5))
            break
        if not state:
            completed = True
            break
        if time.monotonic() >= deadline:
            completed = False
            break
        await asyncio.sleep(POLL_SECONDS)
    if completed:
        try:
            await _settle(_management(), SETTLE_SECONDS)
        except Exception:
            logging.debug("[Vitals] Memory settle check unavailable", exc_info=True)
    return {"requested": True, "deferred": False, "busy": False,
            "completed": completed, "before": before, "after": snapshot()}
