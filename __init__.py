"""ComfyUI-Vitals: a UI-only resource monitor."""

import importlib
import logging

from aiohttp import web
from server import PromptServer

from . import purge
from .service import SamplingService

WEB_DIRECTORY = "./js"

try:
    api = importlib.import_module("comfy_api.latest")
except ModuleNotFoundError as exc:
    if exc.name not in {"comfy_api", "comfy_api.latest"}:
        raise
    api = None

if api is not None and hasattr(api, "ComfyExtension"):
    class VitalsExtension(api.ComfyExtension):
        async def get_node_list(self):
            return []

    async def comfy_entrypoint():
        return VitalsExtension()

    REGISTRATION_PATH = "V3"
else:
    NODE_CLASS_MAPPINGS = {}
    REGISTRATION_PATH = "V1"

service = SamplingService()


@PromptServer.instance.routes.get("/vitals/stats")
async def vitals_stats(_request):
    return web.json_response(await service.get(), headers={"Cache-Control": "no-store"})


@PromptServer.instance.routes.post("/vitals/purge")
async def vitals_purge(_request):
    """Drop cached models and execution outputs, then report the memory change."""
    result = await purge.purge()
    return web.json_response(result, headers={"Cache-Control": "no-store"})


PromptServer.instance.app.on_cleanup.append(service.close)
logging.info("[Vitals] %s UI extension registered; sampling starts on demand", REGISTRATION_PATH)
