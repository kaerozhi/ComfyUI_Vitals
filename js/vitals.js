import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

const HISTORY_LIMIT = 60;
let activePanel = null;
const preferences = { interval: 2000, gpu: "all", x: 80, y: 100 };
try {
    const saved = JSON.parse(localStorage.getItem("ComfyUI.Vitals.preferences"));
    if (saved && typeof saved === "object") {
        if ([1000, 2000, 5000].includes(saved.interval)) preferences.interval = saved.interval;
        if (typeof saved.gpu === "string" && /^(all|[0-9]{1,4})$/.test(saved.gpu)) preferences.gpu = saved.gpu;
        for (const axis of ["x", "y"]) {
            if (typeof saved[axis] === "number" && Number.isFinite(saved[axis])) preferences[axis] = saved[axis];
        }
    }
} catch (error) {
    console.debug("Vitals preferences unavailable:", error);
}
function savePreferences() {
    try { localStorage.setItem("ComfyUI.Vitals.preferences", JSON.stringify(preferences)); }
    catch (error) { console.debug("Vitals preferences could not be saved:", error); }
}

function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
}

function percentage(value) {
    return typeof value === "number" && Number.isFinite(value)
        ? Math.min(100, Math.max(0, value)) : null;
}

function bytes(value) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return "N/A";
    return `${(value / 1024 ** 3).toFixed(1)} GiB`;
}

function memoryPercent(used, total) {
    return typeof used === "number" && Number.isFinite(used) && used >= 0
        && typeof total === "number" && Number.isFinite(total) && total > 0
        ? percentage(used / total * 100) : null;
}

function metric(label) {
    const card = element("section", "vitals-metric");
    const heading = element("div", "vitals-metric-heading");
    const title = element("h3", "", label);
    const value = element("span", "vitals-value", "N/A");
    const detail = element("p", "vitals-detail", "Waiting for data");
    heading.append(title, value);
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 240 48");
    svg.setAttribute("preserveAspectRatio", "none");
    svg.setAttribute("aria-hidden", "true");
    svg.classList.add("vitals-chart");
    const path = document.createElementNS(svg.namespaceURI, "path");
    path.setAttribute("vector-effect", "non-scaling-stroke");
    const area = document.createElementNS(svg.namespaceURI, "path");
    area.classList.add("vitals-chart-area");
    const marker = document.createElementNS(svg.namespaceURI, "circle");
    marker.setAttribute("r", "2");
    marker.classList.add("vitals-chart-marker");
    marker.setAttribute("visibility", "hidden");
    svg.append(area, path, marker);
    const compactDetail = element("p", "vitals-compact-detail");
    card.append(heading, detail, svg, compactDetail);
    const history = [];
    let gapPending = false;
    return {
        card,
        update(next, description, compact = "") {
            compactDetail.textContent = compact;
            const sample = percentage(next);
            value.textContent = sample === null ? "N/A" : `${Math.round(sample)}%`;
            detail.textContent = description;
            card.dataset.level = sample === null ? "unknown" : sample >= 90 ? "high" : sample >= 70 ? "elevated" : "normal";
            card.title = `${label}: ${value.textContent}. ${description}`;
            if (gapPending && history.length && history.at(-1) !== null) history.push(null);
            gapPending = false;
            history.push(sample);
            if (history.length > HISTORY_LIMIT) history.splice(0, history.length - HISTORY_LIMIT);
            let connected = false;
            path.setAttribute("d", history.map((point, index) => {
                if (point === null) { connected = false; return ""; }
                const command = connected ? "L" : "M";
                connected = true;
                return `${command}${((index + HISTORY_LIMIT - history.length) * 240 / (HISTORY_LIMIT - 1)).toFixed(1)},${(47 - point * 0.46).toFixed(1)}`;
            }).join(" "));
            let segment = [];
            const areas = [];
            const finishSegment = () => {
                if (!segment.length) return;
                areas.push(`M${segment[0][0]},48 ${segment.map(([x, y]) => `L${x},${y}`).join(" ")} L${segment.at(-1)[0]},48 Z`);
                segment = [];
            };
            history.forEach((point, index) => {
                if (point === null) { finishSegment(); return; }
                segment.push([((index + HISTORY_LIMIT - history.length) * 240 / (HISTORY_LIMIT - 1)).toFixed(1), (47 - point * 0.46).toFixed(1)]);
            });
            finishSegment();
            area.setAttribute("d", areas.join(" "));
            marker.setAttribute("visibility", sample === null ? "hidden" : "visible");
            marker.setAttribute("cx", "240");
            marker.setAttribute("cy", String(sample === null ? 47 : 47 - sample * 0.46));
        },
        suspend() { gapPending = true; },
        clear() {
            gapPending = false;
            history.length = 0;
            path.setAttribute("d", "");
            area.setAttribute("d", "");
            marker.setAttribute("visibility", "hidden");
        },
    };
}

function renderPanel(container) {
    if (activePanel) {
        activePanel.mount(container);
        return;
    }
    const panel = element("div", "vitals-panel");
    const header = element("header", "vitals-header");
    header.append(element("h2", "", "Vitals"), element("p", "", "Room to create."));
    const controls = element("div", "vitals-controls");
    const intervalLabel = element("label", "vitals-refresh", "Refresh");
    const interval = element("select");
    interval.setAttribute("aria-label", "Refresh");
    for (const seconds of [1, 2, 5]) {
        const option = element("option", "", `${seconds}s`);
        option.value = String(seconds * 1000);
        option.selected = seconds * 1000 === preferences.interval;
        interval.append(option);
    }
    intervalLabel.append(interval);
    const pause = element("button", "", "Pause");
    pause.type = "button";
    pause.setAttribute("aria-pressed", "false");
    const detach = element("button", "", "Detach");
    detach.type = "button";
    const gpuLabel = element("label", "vitals-gpu-filter", "GPU");
    const gpuSelect = element("select");
    gpuSelect.setAttribute("aria-label", "GPU");
    const all = element("option", "", "All GPUs");
    all.value = "all";
    gpuSelect.append(all);
    gpuLabel.append(gpuSelect);
    gpuLabel.hidden = true;
    const grip = element("button", "vitals-grip", "Vitals");
    const moveIcon = element("span", "pi pi-arrows-alt");
    moveIcon.setAttribute("aria-hidden", "true");
    grip.prepend(moveIcon);
    grip.type = "button";
    grip.hidden = true;
    grip.title = "Drag to move. Arrow keys move 10 pixels; Shift moves 40.";
    grip.setAttribute("aria-label", "Move Vitals bar");
    controls.append(grip, intervalLabel, gpuLabel, pause, detach);
    const cpu = metric("CPU");
    const ram = metric("RAM");
    const gpuContainer = element("div", "vitals-gpus");
    const gpuStatus = element("p", "vitals-detail");
    const footer = element("p", "vitals-footnote", "System-wide usage. Last 60 samples, 0–100%. Teal <70%, amber 70–89%, coral ≥90%. High GPU load is normal during generation.");
    panel.append(header, controls, cpu.card, ram.card, gpuContainer, gpuStatus, footer);
    container.append(panel);

    const gpuCards = new Map();
    let timer = null;
    let request = null;
    let paused = false;
    let visible = false;
    let disposed = false;
    let detached = false;
    let docking = false;
    let host = container;
    let placeholder = null;
    let drag = null;
    let restoredGPU = false;

    function filterGPUs() {
        for (const [id, cards] of gpuCards) {
            cards.group.hidden = gpuSelect.value !== "all" && gpuSelect.value !== id;
        }
        if (detached) clampPosition();
    }

    function clampPosition(x, y) {
        const rect = panel.getBoundingClientRect();
        panel.style.left = `${Math.max(8, Math.min(x ?? rect.left, window.innerWidth - rect.width - 8))}px`;
        panel.style.top = `${Math.max(8, Math.min(y ?? rect.top, window.innerHeight - rect.height - 8))}px`;
    }

    function showPlaceholder() {
        placeholder?.remove();
        placeholder = element("p", "vitals-placeholder", "Vitals is in the floating bar. ");
        const dock = element("button", "", "Dock here");
        dock.type = "button";
        dock.addEventListener("click", dockPanel);
        placeholder.append(dock);
        host.append(placeholder);
    }

    function dockPanel() {
        if (!host?.isConnected) {
            if (docking) return;
            docking = true;
            const command = app.extensionManager.command;
            const toggle = command.commands.find((item) => item.id === "Workspace.ToggleSidebarTab.comfyui-vitals");
            if (!toggle) {
                docking = false;
                detach.title = "Sidebar command unavailable; open Vitals to dock";
                return;
            }
            if (!toggle.active?.()) {
                void command.execute(toggle.id, {
                    errorHandler: (error) => {
                        docking = false;
                        detach.title = String(error);
                    },
                }).catch((error) => {
                    docking = false;
                    detach.title = String(error);
                });
            }
            return;
        }
        finishDock();
    }

    function finishDock() {
        docking = false;
        detached = false;
        placeholder?.remove();
        panel.classList.remove("vitals-floating");
        panel.style.left = "";
        panel.style.top = "";
        grip.hidden = true;
        detach.textContent = "Detach";
        host.append(panel);
        visible = true;
        observer.unobserve(panel);
        observer.observe(panel);
        if (allowed() && !timer && !request) void poll();
    }

    detach.addEventListener("click", () => {
        if (detached) { dockPanel(); return; }
        detached = true;
        panel.classList.add("vitals-floating");
        grip.hidden = false;
        detach.textContent = "Dock";
        detach.title = "Open Vitals sidebar and dock";
        document.body.append(panel);
        showPlaceholder();
        clampPosition(preferences.x, preferences.y);
        if (allowed() && !timer && !request) void poll();
    });
    gpuSelect.addEventListener("change", () => {
        preferences.gpu = gpuSelect.value;
        savePreferences();
        filterGPUs();
    });
    function savePosition() {
        const rect = panel.getBoundingClientRect();
        preferences.x = rect.left;
        preferences.y = rect.top;
        savePreferences();
    }
    grip.addEventListener("pointerdown", (event) => {
        if (event.button !== 0) return;
        const rect = panel.getBoundingClientRect();
        drag = { x: event.clientX - rect.left, y: event.clientY - rect.top };
        grip.setPointerCapture(event.pointerId);
        event.preventDefault();
    });
    grip.addEventListener("pointermove", (event) => {
        if (drag) clampPosition(event.clientX - drag.x, event.clientY - drag.y);
    });
    grip.addEventListener("pointerup", () => { drag = null; savePosition(); });
    grip.addEventListener("lostpointercapture", () => { drag = null; });
    grip.addEventListener("keydown", (event) => {
        const delta = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
        if (!delta) return;
        event.preventDefault();
        const rect = panel.getBoundingClientRect();
        const step = event.shiftKey ? 40 : 10;
        clampPosition(rect.left + delta[0] * step, rect.top + delta[1] * step);
        savePosition();
    });
    const onResize = () => { if (detached) clampPosition(); };
    window.addEventListener("resize", onResize);

    function clearHistory() {
        cpu.clear();
        ram.clear();
        for (const gpu of gpuCards.values()) { gpu.usage.clear(); gpu.memory.clear(); }
    }

    function allowed() {
        return !disposed && !paused && (detached || visible) && !document.hidden;
    }

    function stop(resetHistory = true) {
        clearTimeout(timer);
        timer = null;
        request?.abort();
        if (resetHistory) clearHistory();
        else {
            cpu.suspend();
            ram.suspend();
            for (const gpu of gpuCards.values()) { gpu.usage.suspend(); gpu.memory.suspend(); }
        }
    }

    function showSnapshot(data) {
        if (!data || typeof data !== "object" || !data.ram || !Array.isArray(data.gpus)
            || typeof data.timestamp !== "number" || !Number.isFinite(data.timestamp)) {
            throw new Error("Invalid resource response");
        }
        const info = data.cpu_info;
        const cpuDescription = [];
        if (typeof info?.model === "string" && info.model) cpuDescription.push(info.model);
        else if (typeof info?.architecture === "string" && info.architecture) cpuDescription.push(`${info.architecture} · CPU model unavailable`);
        if (Number.isInteger(info?.cores) && info.cores > 0) cpuDescription.push(`${info.cores} cores`);
        if (Number.isInteger(info?.threads) && info.threads > 0) cpuDescription.push(`${info.threads} logical processors`);
        cpu.update(data.cpu_percent, cpuDescription.join(" · ") || "Processor utilization");
        ram.update(data.ram.percent, `${bytes(data.ram.used)} / ${bytes(data.ram.total)}`);
        const current = new Set();
        for (const device of data.gpus) {
            if (!device || typeof device.id !== "string") continue;
            current.add(device.id);
            let cards = gpuCards.get(device.id);
            if (!cards) {
                const group = element("section", "vitals-gpu");
                const name = element("h3", "vitals-device-name");
                const usage = metric("GPU");
                const memory = metric("VRAM");
                const shortName = element("h3", "vitals-device-short");
                group.append(name, shortName, usage.card, memory.card);
                gpuContainer.append(group);
                const option = element("option", "", `GPU ${device.id}`);
                option.value = device.id;
                gpuSelect.append(option);
                cards = { group, name, shortName, usage, memory, option };
                gpuCards.set(device.id, cards);
            }
            cards.name.textContent = `GPU ${device.id} · ${typeof device.name === "string" ? device.name : "Unknown"}`;
            cards.option.title = cards.name.textContent;
            cards.shortName.textContent = `GPU ${device.id} · ${typeof device.name === "string" ? device.name.replace(/^NVIDIA\s+(GeForce\s+)?/i, "") : "Unknown"}`;
            cards.shortName.title = cards.name.textContent;
            const temperature = typeof device.temperature === "number" && Number.isFinite(device.temperature)
                ? `${Math.round(device.temperature)} °C` : "Temperature N/A";
            cards.usage.update(device.utilization, temperature);
            const percent = memoryPercent(device.memory_used, device.memory_total);
            const available = percent !== null && device.memory_used <= device.memory_total
                ? bytes(device.memory_total - device.memory_used) : "N/A";
            cards.memory.update(percent,
                `${bytes(device.memory_used)} / ${bytes(device.memory_total)} · ${available} available`,
                `${bytes(device.memory_used).replace(" GiB", "")} / ${bytes(device.memory_total)}`);
        }
        for (const [id, cards] of gpuCards) {
            if (!current.has(id)) { cards.group.remove(); cards.option.remove(); gpuCards.delete(id); }
        }
        if (!restoredGPU) {
            gpuSelect.value = gpuCards.has(preferences.gpu) ? preferences.gpu : "all";
            restoredGPU = true;
        }
        if (!gpuSelect.value) gpuSelect.value = "all";
        gpuLabel.hidden = gpuCards.size < 2;
        filterGPUs();
        gpuStatus.textContent = typeof data.gpu_status === "string" ? data.gpu_status : "GPU status unavailable";
        panel.classList.remove("vitals-stale");
        pause.title = "Pause resource updates";
    }

    async function poll() {
        if (!allowed() || request) return;
        const controller = new AbortController();
        request = controller;
        const timeout = setTimeout(() => controller.abort(new DOMException("Resource request timed out", "TimeoutError")), 5000);
        try {
            const response = await api.fetchApi("/vitals/stats", { signal: controller.signal });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const data = await response.json();
            if (allowed() && !controller.signal.aborted) showSnapshot(data);
        } catch (error) {
            if (allowed() && (!controller.signal.aborted || controller.signal.reason?.name === "TimeoutError")) {
                clearHistory();
                panel.classList.add("vitals-stale");
                pause.title = error instanceof Error ? error.message : "Resource request failed";
            }
        } finally {
            clearTimeout(timeout);
            request = null;
            if (allowed()) timer = setTimeout(poll, Number(interval.value));
        }
    }

    function sync(resetHistory = true) {
        stop(resetHistory);
        panel.classList.add("vitals-stale");
        if (allowed()) {
            pause.title = "Waiting for a current sample";
            void poll();
        } else {
            pause.title = paused ? "Resume resource updates" : "Updates suspended while hidden";
        }
    }

    pause.addEventListener("click", () => {
        paused = !paused;
        pause.textContent = paused ? "Resume" : "Pause";
        pause.setAttribute("aria-pressed", String(paused));
        sync();
    });
    interval.addEventListener("change", () => {
        preferences.interval = Number(interval.value);
        savePreferences();
        sync();
    });
    const onVisibilityChange = () => sync(false);
    document.addEventListener("visibilitychange", onVisibilityChange);
    const observer = new IntersectionObserver(([entry]) => {
        if (!detached && visible !== entry.isIntersecting) { visible = entry.isIntersecting; sync(false); }
    });
    observer.observe(panel);
    function dispose() {
        disposed = true;
        stop();
        observer.disconnect();
        document.removeEventListener("visibilitychange", onVisibilityChange);
        window.removeEventListener("resize", onResize);
        placeholder?.remove();
        panel.remove();
        activePanel = null;
    }
    activePanel = {
        mount(nextHost) {
            host = nextHost;
            if (docking) finishDock();
            else if (detached) showPlaceholder();
        },
        unmount() {
            host = null;
            placeholder?.remove();
            if (!detached) dispose();
        },
    };
}

app.registerExtension({
    name: "ComfyUI.Vitals",
    setup() {
        if (typeof app.extensionManager?.registerSidebarTab !== "function") {
            console.warn("ComfyUI-Vitals requires the ComfyUI sidebar extension API.");
            return;
        }
        const stylesheet = element("link");
        stylesheet.rel = "stylesheet";
        stylesheet.href = new URL("./vitals.css", import.meta.url).href;
        document.head.append(stylesheet);
        app.extensionManager.registerSidebarTab({
            id: "comfyui-vitals",
            icon: "pi pi-chart-line",
            title: "Vitals",
            tooltip: "ComfyUI Vitals: system resources",
            type: "custom",
            render: renderPanel,
            destroy: () => activePanel?.unmount(),
        });
    },
});
