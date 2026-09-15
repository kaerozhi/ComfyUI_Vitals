import asyncio
import importlib.util
from pathlib import Path
import sys
import threading
import types
import unittest
from unittest.mock import AsyncMock, Mock, mock_open, patch

ROOT = Path(__file__).resolve().parents[1]
PACKAGE = "vitals_test"
package = types.ModuleType(PACKAGE)
package.__path__ = [str(ROOT)]
sys.modules[PACKAGE] = package
collector_module = __import__(f"{PACKAGE}.collector", fromlist=["Collector"])
service_module = __import__(f"{PACKAGE}.service", fromlist=["SamplingService"])


class CollectorTests(unittest.TestCase):
    def test_cpu_model_and_counts(self):
        with patch.object(collector_module.platform, "system", return_value="Linux"), \
                patch("builtins.open", mock_open(read_data="processor : 0\nmodel name : Example CPU\n")), \
                patch.object(collector_module.psutil, "cpu_count", side_effect=[8, 16]):
            info = collector_module.cpu_details()
        self.assertEqual(info["model"], "Example CPU")
        self.assertEqual((info["cores"], info["threads"]), (8, 16))

    def test_cpu_model_unavailable(self):
        with patch.object(collector_module.platform, "system", return_value="Linux"), \
                patch("builtins.open", side_effect=PermissionError("unavailable")):
            self.assertIsNone(collector_module.cpu_details()["model"])

    def test_static_cpu_details_are_collected_once(self):
        collector = collector_module.Collector()
        collector.initialized = True
        with patch.object(collector_module, "cpu_details", return_value={"model": "Example CPU"}) as details:
            self.assertEqual(collector.collect()["cpu_info"]["model"], "Example CPU")
            collector.collect()
            details.assert_called_once()

    def test_cpu_baseline_pause_and_ram_available(self):
        collector = collector_module.Collector()
        collector.initialized = True
        memory = types.SimpleNamespace(total=100, available=40, percent=60)
        with patch.object(collector_module.psutil, "cpu_percent", return_value=23), \
                patch.object(collector_module.psutil, "virtual_memory", return_value=memory), \
                patch.object(collector_module.time, "monotonic", side_effect=[1, 3, 20]):
            first, second, resumed = [collector.collect() for _ in range(3)]
        self.assertIsNone(first["cpu_percent"])
        self.assertEqual(second["cpu_percent"], 23)
        self.assertIsNone(resumed["cpu_percent"])
        self.assertEqual(first["ram"], dict(total=100, used=60, percent=60))

    def test_missing_nvml_keeps_cpu_and_ram(self):
        with patch.dict(sys.modules, {"pynvml": None}):
            result = collector_module.Collector().collect()
        self.assertEqual(result["gpus"], [])
        self.assertIn("Install", result["gpu_status"])
        self.assertGreater(result["ram"]["total"], 0)

    def test_broken_nvml_dependency_is_not_silently_disabled(self):
        import builtins
        original_import = builtins.__import__
        def broken_import(name, *args, **kwargs):
            if name == "pynvml":
                raise ModuleNotFoundError("No module named 'broken_dependency'", name="broken_dependency")
            return original_import(name, *args, **kwargs)
        collector = collector_module.Collector()
        with patch("builtins.__import__", side_effect=broken_import):
            for _ in range(2):
                with self.assertRaisesRegex(ModuleNotFoundError, "broken_dependency"):
                    collector.collect()

    def test_unavailable_gpu_does_not_hide_later_devices(self):
        class NVError(Exception):
            pass
        for failed_sensor in ("handle", "name"):
            with self.subTest(failed_sensor=failed_sensor):
                nvml = Mock(NVMLError=NVError)
                nvml.nvmlDeviceGetCount.return_value = 2
                nvml.nvmlDeviceGetHandleByIndex.side_effect = (
                    [NVError(), "b"] if failed_sensor == "handle" else ["a", "b"])
                nvml.nvmlDeviceGetName.side_effect = (
                    ["GPU B"] if failed_sensor == "handle" else [NVError(), "GPU B"])
                collector = collector_module.Collector()
                with patch.dict(sys.modules, {"pynvml": nvml}):
                    collector._initialize_gpu()
                self.assertEqual(collector.devices, [("1", "GPU B", "b")])
                self.assertIn("could not be enumerated", collector.gpu_status)
                collector.close()
                nvml.nvmlShutdown.assert_called_once()

    def test_multiple_gpus_and_partial_sensor_failure(self):
        class NVError(Exception):
            pass
        nvml = Mock(NVMLError=NVError, NVML_TEMPERATURE_GPU=0)
        nvml.nvmlDeviceGetCount.return_value = 2
        nvml.nvmlDeviceGetHandleByIndex.side_effect = ["a", "b"]
        nvml.nvmlDeviceGetName.side_effect = [b"GPU A", "GPU B"]
        nvml.nvmlDeviceGetUtilizationRates.side_effect = [NVError(), types.SimpleNamespace(gpu=75)]
        nvml.nvmlDeviceGetMemoryInfo.return_value = types.SimpleNamespace(used=10, total=20)
        nvml.nvmlDeviceGetTemperature.return_value = 45
        with patch.dict(sys.modules, {"pynvml": nvml}):
            collector = collector_module.Collector()
            result = collector.collect()
            collector.close()
        self.assertEqual(len(result["gpus"]), 2)
        self.assertIsNone(result["gpus"][0]["utilization"])
        self.assertEqual(result["gpus"][0]["memory_used"], 10)
        self.assertEqual(result["gpus"][1]["utilization"], 75)
        nvml.nvmlShutdown.assert_called_once()


class ServiceTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.service = service_module.SamplingService()

    async def asyncTearDown(self):
        await self.service.close(None)

    async def test_concurrent_requests_share_sample_and_cache(self):
        self.service.collector.collect = Mock(return_value={"sample": 1})
        results = await asyncio.gather(*(self.service.get() for _ in range(20)))
        self.assertTrue(all(result == {"sample": 1} for result in results))
        await self.service.get()
        self.service.collector.collect.assert_called_once()
        self.service.sampled_at -= 2
        await self.service.get()
        self.assertEqual(self.service.collector.collect.call_count, 2)

    async def test_disconnected_client_does_not_start_another_sample(self):
        entered, release = threading.Event(), threading.Event()
        def collect():
            entered.set()
            if not release.wait(3):
                raise TimeoutError("test worker was not released")
            return {"sample": 1}
        self.service.collector.collect = Mock(side_effect=collect)
        request = asyncio.create_task(self.service.get())
        try:
            await asyncio.to_thread(entered.wait, 2)
            self.assertTrue(entered.is_set())
            request.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await request
            second = asyncio.create_task(self.service.get())
        finally:
            release.set()
        self.assertEqual(await second, {"sample": 1})
        self.service.collector.collect.assert_called_once()

    async def test_collection_errors_propagate_and_next_request_recovers(self):
        self.service.collector.collect = Mock(side_effect=[RuntimeError("sensor failed"), {}])
        with self.assertRaisesRegex(RuntimeError, "sensor failed"):
            await self.service.get()
        self.assertEqual(await self.service.get(), {})


class CleanupTests(unittest.IsolatedAsyncioTestCase):
    async def test_failed_sample_does_not_abort_other_cleanup_handlers(self):
        from aiohttp import web
        service = service_module.SamplingService()
        service.collector.collect = Mock(side_effect=RuntimeError("sensor failed"))
        service.collector.close = Mock()
        app = web.Application()
        following = AsyncMock()
        app.on_cleanup.append(service.close)
        app.on_cleanup.append(following)
        app.freeze()
        with self.assertRaisesRegex(RuntimeError, "sensor failed"):
            await service.get()
        try:
            with self.assertLogs(level="WARNING"):
                await app.cleanup()
            following.assert_awaited_once_with(app)
            service.collector.close.assert_called_once()
        finally:
            service.executor.shutdown(wait=True)


class RegistrationTests(unittest.TestCase):
    def load(self, api):
        spec = importlib.util.spec_from_file_location("vitals_registration", ROOT / "__init__.py")
        module = importlib.util.module_from_spec(spec)
        server = types.ModuleType("server")
        server.PromptServer = types.SimpleNamespace(instance=types.SimpleNamespace(
            routes=types.SimpleNamespace(get=lambda path: lambda function: function),
            app=types.SimpleNamespace(on_cleanup=[])))
        with patch.dict(sys.modules, {"vitals_registration": module, "server": server,
                                     "comfy_api": types.ModuleType("comfy_api"), "comfy_api.latest": api}):
            spec.loader.exec_module(module)
        module.service.executor.shutdown()
        return module

    def test_v3_is_the_only_exported_path(self):
        api = types.SimpleNamespace(ComfyExtension=type("ComfyExtension", (), {}))
        module = self.load(api)
        self.assertEqual(module.REGISTRATION_PATH, "V3")
        self.assertFalse(hasattr(module, "NODE_CLASS_MAPPINGS"))
        extension = asyncio.run(module.comfy_entrypoint())
        self.assertIsInstance(extension, api.ComfyExtension)
        self.assertEqual(asyncio.run(extension.get_node_list()), [])

    def test_missing_api_uses_only_v1(self):
        module = self.load(None)
        self.assertEqual(module.NODE_CLASS_MAPPINGS, {})
        self.assertFalse(hasattr(module, "comfy_entrypoint"))

    def test_missing_capability_uses_v1(self):
        self.assertEqual(self.load(types.SimpleNamespace()).REGISTRATION_PATH, "V1")

    def test_unrelated_api_dependency_failure_propagates(self):
        failure = ModuleNotFoundError("No module named 'broken_dependency'", name="broken_dependency")
        with patch("importlib.import_module", side_effect=failure):
            with self.assertRaisesRegex(ModuleNotFoundError, "broken_dependency"):
                self.load(None)


if __name__ == "__main__":
    unittest.main()
