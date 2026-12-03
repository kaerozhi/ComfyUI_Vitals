"""Host telemetry without torch, subprocesses, or a sampling loop."""

import logging
import platform
import time

import psutil


def cpu_details():
    """Read static CPU information once, without starting a subprocess."""
    model = None
    if platform.system() == "Linux":
        try:
            with open("/proc/cpuinfo", encoding="utf-8") as info:
                for line in info:
                    key, separator, value = line.partition(":")
                    if separator and key.strip() == "model name":
                        model = value.strip() or None
                        break
        except OSError as exc:
            logging.debug("[Vitals] CPU model unavailable: %s", exc)
    elif platform.system() == "Windows":
        import winreg
        try:
            with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE,
                                r"HARDWARE\DESCRIPTION\System\CentralProcessor\0") as key:
                model = winreg.QueryValueEx(key, "ProcessorNameString")[0].strip() or None
        except OSError as exc:
            logging.debug("[Vitals] CPU model unavailable: %s", exc)
    counts = {}
    for label, logical in (("cores", False), ("threads", True)):
        try:
            counts[label] = psutil.cpu_count(logical=logical)
        except OSError as exc:
            logging.debug("[Vitals] CPU %s unavailable: %s", label, exc)
            counts[label] = None
    return {"model": model, "architecture": platform.machine(), **counts}


class Collector:
    """Call from one worker thread to preserve psutil's CPU baseline."""

    def __init__(self):
        self.last_sample = None
        self.cpu_info = None
        self.nvml = None
        self.initialized = False
        self.devices = []
        self.gpu_status = "GPU monitoring unavailable"

    def _initialize_gpu(self):
        try:
            import pynvml
        except ModuleNotFoundError as exc:
            if exc.name != "pynvml":
                raise
            self.initialized = True
            self.gpu_status = "Install nvidia-ml-py for NVIDIA GPU monitoring"
            return
        self.initialized = True
        try:
            pynvml.nvmlInit()
        except pynvml.NVMLError:
            self.gpu_status = "NVIDIA driver unavailable; CPU and RAM remain available"
            return
        self.nvml = pynvml
        try:
            count = pynvml.nvmlDeviceGetCount()
        except pynvml.NVMLError:
            self.gpu_status = "Some NVIDIA devices could not be enumerated"
            return
        incomplete = False
        for index in range(count):
            try:
                handle = pynvml.nvmlDeviceGetHandleByIndex(index)
                name = pynvml.nvmlDeviceGetName(handle)
            except pynvml.NVMLError:
                incomplete = True
                continue
            if isinstance(name, bytes):
                name = name.decode("utf-8", errors="replace")
            self.devices.append((str(index), name, handle))
        if incomplete:
            self.gpu_status = "Some NVIDIA devices could not be enumerated"
        else:
            self.gpu_status = "NVIDIA physical devices, system-wide" if self.devices else "No NVIDIA GPUs found"

    def _power(self, handle):
        """Board power draw and enforced limit in watts, when NVML reports them."""
        readings = {}
        for key, reader in (("power", "nvmlDeviceGetPowerUsage"),
                            ("power_limit", "nvmlDeviceGetEnforcedPowerLimit")):
            try:
                milliwatts = getattr(self.nvml, reader)(handle)
            except (self.nvml.NVMLError, AttributeError):
                # An older pynvml may not expose the reading at all; power is optional.
                milliwatts = None
            readings[key] = (round(milliwatts / 1000, 1)
                             if isinstance(milliwatts, (int, float)) and milliwatts >= 0 else None)
        return readings

    def collect(self):
        if self.cpu_info is None:
            self.cpu_info = cpu_details()
        now = time.monotonic()
        cpu = psutil.cpu_percent(interval=None)
        # The first reading, and readings across long pauses, are not live load.
        if self.last_sample is None or now - self.last_sample > 10:
            cpu = None
        self.last_sample = now
        ram = psutil.virtual_memory()
        if not self.initialized:
            self._initialize_gpu()
        gpus = []
        for device_id, name, handle in self.devices:
            gpu = dict(id=device_id, name=name, utilization=None,
                       memory_used=None, memory_total=None, temperature=None,
                       power=None, power_limit=None)
            try:
                gpu["utilization"] = self.nvml.nvmlDeviceGetUtilizationRates(handle).gpu
            except self.nvml.NVMLError:
                gpu["utilization"] = None
            try:
                memory = self.nvml.nvmlDeviceGetMemoryInfo(handle)
                gpu.update(memory_used=memory.used, memory_total=memory.total)
            except self.nvml.NVMLError:
                gpu["memory_used"] = None
            try:
                gpu["temperature"] = self.nvml.nvmlDeviceGetTemperature(handle, self.nvml.NVML_TEMPERATURE_GPU)
            except self.nvml.NVMLError:
                gpu["temperature"] = None
            gpu.update(self._power(handle))
            gpus.append(gpu)
        return {
            "timestamp": time.time(), "cpu_percent": cpu, "cpu_info": self.cpu_info,
            "ram": {"used": ram.total - ram.available, "total": ram.total, "percent": ram.percent},
            "gpus": gpus, "gpu_status": self.gpu_status,
        }

    def close(self):
        if self.nvml is not None:
            self.nvml.nvmlShutdown()
            self.nvml = None
