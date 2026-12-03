import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

const HISTORY_LIMIT = 60;
let activePanel = null;
const preferences = { interval: 2000, gpu: "all", x: 80, y: 100, mode: "sidebar" };
try {
    const saved = JSON.parse(localStorage.getItem("ComfyUI.Vitals.preferences"));
    if (saved && typeof saved === "object") {
        if ([1000, 2000, 5000].includes(saved.interval)) preferences.interval = saved.interval;
        if (["sidebar", "floating", "topbar", "actionbar"].includes(saved.mode)) preferences.mode = saved.mode;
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

function watts(value) {
    return typeof value === "number" && Number.isFinite(value) && value >= 0
        ? `${value >= 100 ? Math.round(value) : value.toFixed(1)} W` : "N/A";
}

function gigabytes(value) {
    return (value / 1024 ** 3).toFixed(1);
}

// Board power is an absolute reading, so its chart is scaled against the card's own
// ceiling (the enforced limit) instead of a fixed 0-100% axis. Without a limit the
// scale falls back to a desktop-sized reference so the line still has a range.
const POWER_REFERENCE = 600;

function powerScale(limit) {
    const ceiling = typeof limit === "number" && Number.isFinite(limit) && limit > 0 ? limit : POWER_REFERENCE;
    return (value) => (typeof value === "number" && Number.isFinite(value) && value >= 0
        ? percentage(value / ceiling * 100) : null);
}

// The clear action lives outside the panel because the canvas menu can invoke it
// while the sidebar has never been opened. One request at a time, and the button
// that started it gets the result so a slow worker does not look like a dead click.
let purgeInFlight = null;

function toast(kind, title, description) {
    const store = app.extensionManager?.toast;
    if (typeof store?.[kind] === "function") {
        store[kind](title, description ? { description } : undefined);
        return;
    }
    console[kind === "error" ? "error" : "info"](`Vitals: ${title}${description ? ` — ${description}` : ""}`);
}

function describePurge(result) {
    if (!result || typeof result !== "object") return "No response from ComfyUI.";
    if (result.requested === false) return "A clear is already running.";
    if (result.deferred) return "Queued: ComfyUI releases the memory when the running prompt finishes.";
    const before = result.before ?? {};
    const after = result.after ?? {};
    const parts = [];
    if (typeof before.vram_free === "number" && typeof after.vram_free === "number") {
        const freed = after.vram_free - before.vram_free;
        if (freed > 0) parts.push(`${gigabytes(freed)} GiB VRAM`);
    }
    if (typeof before.ram_available === "number" && typeof after.ram_available === "number") {
        const freed = after.ram_available - before.ram_available;
        if (freed > 0) parts.push(`${gigabytes(freed)} GiB RAM`);
    }
    if (typeof before.loaded_models === "number" && before.loaded_models > 0) {
        parts.push(`${before.loaded_models} model${before.loaded_models === 1 ? "" : "s"} unloaded`);
    }
    const freed = parts.length ? `Freed ${parts.join(", ")}.` : "Caches cleared; nothing was holding memory.";
    if (result.completed === false) return `${freed} ComfyUI did not confirm the release in time.`;
    return freed;
}

async function clearMemoryCache() {
    if (purgeInFlight) return purgeInFlight;
    purgeInFlight = (async () => {
        try {
            const response = await api.fetchApi("/vitals/purge", { method: "POST" });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const result = await response.json();
            const failed = result?.completed === false || result?.requested === false;
            toast(failed ? "warning" : "success",
                result?.deferred ? "Memory clear queued" : "Memory cache cleared",
                describePurge(result));
            return result;
        } catch (error) {
            toast("error", "Memory cache clear failed", error instanceof Error ? error.message : String(error));
            throw error;
        } finally {
            purgeInFlight = null;
        }
    })();
    return purgeInFlight;
}

// Every card is a value, a description and a 60-sample chart. The defaults suit a
// percentage; `format`, `scale` and `level` let a card show an absolute reading
// (power in watts) without losing the shared chart and level colouring.
function metric(label, options = {}) {
    const format = typeof options.format === "function" ? options.format : null;
    const scale = typeof options.scale === "function" ? options.scale : percentage;
    const level = typeof options.level === "function" ? options.level : null;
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
            const sample = scale(next);
            value.textContent = format
                ? format(next)
                : sample === null ? "N/A" : `${Math.round(sample)}%`;
            detail.textContent = description;
            card.dataset.level = level
                ? level(sample, next)
                : sample === null ? "unknown" : sample >= 90 ? "high" : sample >= 70 ? "elevated" : "normal";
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

// ComfyUI renders both host bars itself, so neither offers an extension point that
// re-renders on every sample: the strip injects DOM and drives its own refresh loop.
//
// The top bar's row is shared with the workflow tabs and with a right-hand action
// group whose margin the frontend computes from the tab widths, so the strip is
// overlaid on that row instead of joining it. The action bar is a flex column whose
// width comes from its first row, so a second row can be appended without widening
// the card - and unlike the top bar it never competes with the workflow tabs.
const TOPBAR_SELECTORS = [
    '[data-testid="topbar-workflow-tabs"]',
    '[data-testid="top-menu-actionbars"]',
];

const ACTIONBAR_SELECTOR = '[data-testid="action-bar-card"]';

function findTopbarHost() {
    for (const [index, selector] of TOPBAR_SELECTORS.entries()) {
        const element = document.querySelector(selector);
        if (element) return { element, overlay: index === 0 };
    }
    // The legacy menu is only usable when the old menu layout is active.
    const legacy = app?.ui?.menuContainer;
    if (legacy?.isConnected && legacy.getBoundingClientRect().width > 0) {
        return { element: legacy, overlay: false };
    }
    return null;
}

function findActionBarHost() {
    const card = document.querySelector(ACTIONBAR_SELECTOR);
    if (!card) return null;
    // A collapsed or hidden action bar must not swallow the strip, and the card has
    // to be wide enough to lay the readings out on one row.
    const rect = card.getBoundingClientRect();
    if (rect.width < 240 || rect.height < 20) return null;
    return { element: card, overlay: false };
}

function findBarHost(mode) {
    return mode === "actionbar" ? findActionBarHost() : findTopbarHost();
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
    const pause = element("button", "vitals-pause", "Pause");
    pause.type = "button";
    pause.setAttribute("aria-pressed", "false");
    const detach = element("button", "vitals-dock", "Detach");
    detach.type = "button";
    const topbar = element("button", "vitals-topbar-toggle", "Top bar");
    topbar.type = "button";
    topbar.title = "Show the compact readout in the ComfyUI top bar";
    const actionbar = element("button", "vitals-actionbar-toggle", "Action bar");
    actionbar.type = "button";
    actionbar.title = "Show the compact readout as a second row of the ComfyUI action bar";
    const clear = element("button", "vitals-clear", "Clear cache");
    clear.type = "button";
    clear.title = "Unload cached models and drop the execution cache";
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
    controls.append(grip, intervalLabel, gpuLabel, pause, clear, detach, topbar, actionbar);
    const cpu = metric("CPU");
    const ram = metric("RAM");
    const gpuContainer = element("div", "vitals-gpus");
    const gpuStatus = element("p", "vitals-detail");
    const footer = element("p", "vitals-footnote", "System-wide usage. Last 60 samples; CPU, RAM and GPU are 0–100%, power is watts against the card's enforced limit. Teal <70%, amber 70–89%, coral ≥90%. High GPU load with low power draw usually means the workflow is waiting on something else.");
    panel.append(header, controls, cpu.card, ram.card, gpuContainer, gpuStatus, footer);
    if (container) container.append(panel);

    const gpuCards = new Map();
    let timer = null;
    let request = null;
    let paused = false;
    let visible = false;
    let disposed = false;
    let placement = "sidebar";
    let docking = false;
    let barRetry = null;
    let barWatch = null;
    let barHostElement = null;
    let topbarRight = null;
    let host = container ?? null;
    let placeholder = null;
    let drag = null;
    let restoredGPU = false;

    function filterGPUs() {
        for (const [id, cards] of gpuCards) {
            cards.group.hidden = gpuSelect.value !== "all" && gpuSelect.value !== id;
        }
        if (placement === "floating") clampPosition();
    }

    function clampPosition(x, y) {
        const rect = panel.getBoundingClientRect();
        panel.style.left = `${Math.max(8, Math.min(x ?? rect.left, window.innerWidth - rect.width - 8))}px`;
        panel.style.top = `${Math.max(8, Math.min(y ?? rect.top, window.innerHeight - rect.height - 8))}px`;
    }

    function showPlaceholder() {
        placeholder?.remove();
        if (!host) return;
        const where = { topbar: "top bar", actionbar: "action bar" }[placement] ?? "floating bar";
        placeholder = element("p", "vitals-placeholder", `Vitals is in the ${where}. `);
        const dock = element("button", "", "Dock here");
        dock.type = "button";
        dock.addEventListener("click", dockPanel);
        placeholder.append(dock);
        host.append(placeholder);
    }

    function saveMode() {
        preferences.mode = placement;
        savePreferences();
    }

    function syncControls() {
        grip.hidden = placement !== "floating";
        detach.textContent = placement === "floating" ? "Dock" : "Detach";
        detach.title = placement === "floating" ? "Open Vitals sidebar and dock" : "Float the panel";
        // Each bar button docks when it is the active placement, and moves there otherwise.
        for (const bar of [
            { button: topbar, mode: "topbar", label: "Top bar" },
            { button: actionbar, mode: "actionbar", label: "Action bar" },
        ]) {
            bar.button.textContent = placement === bar.mode ? "Dock" : bar.label;
            bar.button.title = placement === bar.mode
                ? "Return the readout to the sidebar"
                : `Show the compact readout in the ComfyUI ${bar.label.toLowerCase()}`;
        }
    }

    // Both host bars are Vue-managed and can be re-created at any time, so the strip
    // puts itself back whenever it loses its host.
    // The top bar lays its right-hand actions out after the first paint, so measuring
    // them too early reads a left edge near zero and would push the strip off screen.
    // An action cluster that has not moved right yet is ignored, and the offset is
    // recomputed on every refresh so a late layout still lands correctly.
    function topbarOffset(hostRect, actions) {
        const rect = actions?.getBoundingClientRect();
        const placed = rect && rect.width > 0 && rect.left > hostRect.left + hostRect.width * 0.2;
        const right = placed
            ? Math.round(hostRect.right - rect.left) + 8
            : Math.round(hostRect.width * 0.2);
        return Math.max(12, Math.min(right, Math.round(hostRect.width) - 24));
    }

    function positionTopbar(element) {
        if (!element?.getBoundingClientRect) return;
        const hostRect = element.getBoundingClientRect();
        if (!hostRect.width) return;
        const actions = element.querySelector('[data-testid="integrated-tab-bar-actions"]');
        const right = topbarOffset(hostRect, actions);
        if (right === topbarRight) return;
        topbarRight = right;
        panel.style.right = `${right}px`;
    }

    function isBarPlacement() {
        return placement === "topbar" || placement === "actionbar";
    }

    function attachBar() {
        const next = findBarHost(placement);
        if (!next) return false;
        // The action bar lays its own row out in normal flow; the top bar is overlaid,
        // and only its inline fallback joins the host's flow.
        panel.classList.toggle(
            "vitals-topbar-inline",
            placement !== "actionbar" && !next.overlay,
        );
        // The card is a flex column sized by its widest row. Marking the host lets the
        // stylesheet right-align the card's button row against the readings, so both
        // rows end at the same edge instead of leaving a gap on the right.
        for (const marked of document.querySelectorAll(".vitals-actionbar-host")) {
            if (marked !== next.element) marked.classList.remove("vitals-actionbar-host");
        }
        next.element.classList.toggle("vitals-actionbar-host", placement === "actionbar");
        if (panel.parentElement !== next.element) next.element.append(panel);
        barHostElement = next.element;
        if (next.overlay) positionTopbar(next.element);
        else { panel.style.right = ""; topbarRight = null; }
        return true;
    }

    // Drop the host marker when the strip moves somewhere else, so the action bar
    // returns to the frontend's own layout.
    function releaseBarHost() {
        for (const marked of document.querySelectorAll(".vitals-actionbar-host")) {
            marked.classList.remove("vitals-actionbar-host");
        }
        barHostElement = null;
    }

    function watchBar() {
        if (barWatch) return;
        barWatch = new MutationObserver(() => {
            if (!isBarPlacement() || disposed) return;
            // Cheap guard: only look for a host when the current one is gone.
            if (panel.isConnected && barHostElement?.isConnected) return;
            if (attachBar()) showPlaceholder();
        });
        barWatch.observe(document.body, { childList: true, subtree: true });
    }

    function stopBarWatch() {
        barWatch?.disconnect();
        barWatch = null;
        clearInterval(barRetry);
        barRetry = null;
    }

    function enterBar(mode) {
        stopBarWatch();
        placement = mode;
        panel.classList.remove("vitals-floating");
        panel.classList.add("vitals-topbar");
        panel.classList.toggle("vitals-actionbar", mode === "actionbar");
        panel.style.left = "";
        panel.style.top = "";
        syncControls();
        saveMode();
        if (attachBar()) showPlaceholder();
        watchBar();
        // Keeps re-attaching if the frontend rebuilds the bar, and gives up after
        // 30 seconds if this ComfyUI build has no usable bar.
        let attempts = 0;
        barRetry = setInterval(() => {
            if (!isBarPlacement() || disposed) return;
            const next = findBarHost(placement);
            if (!next) {
                if (!barHostElement && ++attempts >= 60) {
                    console.warn(`ComfyUI-Vitals: no ${placement} found; keeping the sidebar panel.`);
                    finishDock();
                }
                return;
            }
            if (panel.parentElement !== next.element && attachBar()) showPlaceholder();
        }, 1000);
        visible = true;
        observer.unobserve(panel);
        observer.observe(panel);
        if (allowed() && !timer && !request) void poll();
    }

    function enterFloating() {
        placement = "floating";
        stopBarWatch();
        releaseBarHost();
        topbarRight = null;
        panel.classList.remove("vitals-topbar", "vitals-topbar-inline", "vitals-actionbar");
        panel.classList.add("vitals-floating");
        panel.style.right = "";
        syncControls();
        saveMode();
        document.body.append(panel);
        showPlaceholder();
        clampPosition(preferences.x, preferences.y);
        visible = true;
        observer.unobserve(panel);
        observer.observe(panel);
        if (allowed() && !timer && !request) void poll();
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
        placement = "sidebar";
        stopBarWatch();
        releaseBarHost();
        topbarRight = null;
        placeholder?.remove();
        panel.classList.remove("vitals-floating", "vitals-topbar", "vitals-topbar-inline", "vitals-actionbar");
        panel.style.left = "";
        panel.style.top = "";
        panel.style.right = "";
        syncControls();
        saveMode();
        if (!host) { enterFloating(); return; }
        host.append(panel);
        visible = true;
        observer.unobserve(panel);
        observer.observe(panel);
        if (allowed() && !timer && !request) void poll();
    }

    detach.addEventListener("click", () => {
        if (placement === "floating") dockPanel();
        else enterFloating();
    });
    topbar.addEventListener("click", () => {
        if (placement === "topbar") dockPanel();
        else enterBar("topbar");
    });
    actionbar.addEventListener("click", () => {
        if (placement === "actionbar") dockPanel();
        else enterBar("actionbar");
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
    const onResize = () => {
        if (placement === "floating") clampPosition();
        else if (placement === "topbar" && barHostElement) positionTopbar(barHostElement);
    };
    window.addEventListener("resize", onResize);

    function clearHistory() {
        cpu.clear();
        ram.clear();
        for (const gpu of gpuCards.values()) { gpu.usage.clear(); gpu.memory.clear(); gpu.power.clear(); }
    }

    function allowed() {
        return !disposed && !paused && (placement !== "sidebar" || visible) && !document.hidden;
    }

    function stop(resetHistory = true) {
        clearTimeout(timer);
        timer = null;
        request?.abort();
        if (resetHistory) clearHistory();
        else {
            cpu.suspend();
            ram.suspend();
            for (const gpu of gpuCards.values()) { gpu.usage.suspend(); gpu.memory.suspend(); gpu.power.suspend(); }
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
                memory.card.classList.add("vitals-metric-absolute");
                // The enforced limit can change at runtime (power-limit tools), so the
                // card reads it through a holder rather than capturing it once.
                const limit = { value: device.power_limit };
                const power = metric("PWR", {
                    format: watts,
                    scale: (value) => powerScale(limit.value)(value),
                    level: (sample) => sample === null ? "unknown" : sample >= 85 ? "high" : sample >= 60 ? "elevated" : "normal",
                });
                power.card.classList.add("vitals-metric-power");
                const shortName = element("h3", "vitals-device-short");
                group.append(name, shortName, usage.card, memory.card, power.card);
                gpuContainer.append(group);
                const option = element("option", "", `GPU ${device.id}`);
                option.value = device.id;
                gpuSelect.append(option);
                cards = { group, name, shortName, usage, memory, power, limit, option };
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
            const limit = typeof device.power_limit === "number" && Number.isFinite(device.power_limit) && device.power_limit > 0
                ? device.power_limit : null;
            cards.limit.value = limit;
            const draw = typeof device.power === "number" && Number.isFinite(device.power) && device.power >= 0
                ? device.power : null;
            const powerParts = [];
            if (limit !== null) powerParts.push(`Limit ${Math.round(limit)} W`);
            else powerParts.push("Power limit unavailable");
            if (draw !== null && limit !== null) powerParts.push(`${Math.round(limit - draw)} W headroom`);
            // A busy GPU drawing far less than its limit usually means the workflow is
            // waiting on something else - CPU work, a slow disk, or a swap to system RAM.
            if (draw !== null && limit !== null && percent !== null && percent >= 90 && draw < limit * 0.6) {
                powerParts.push("low draw for this load");
            }
            cards.power.update(draw, powerParts.join(" · "),
                limit !== null ? `${draw === null ? "N/A" : Math.round(draw)} / ${Math.round(limit)} W` : watts(draw));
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
    clear.addEventListener("click", async () => {
        if (clear.disabled) return;
        clear.disabled = true;
        const label = clear.textContent;
        clear.textContent = "Clearing…";
        try {
            await clearMemoryCache();
            // The point of clearing is to see the memory come back, so re-read at once
            // instead of waiting for the next interval tick.
            sync(false);
        } catch (error) {
            console.debug("Vitals cache clear failed:", error);
        } finally {
            clear.disabled = false;
            clear.textContent = label;
        }
    });
    interval.addEventListener("change", () => {
        preferences.interval = Number(interval.value);
        savePreferences();
        sync();
    });
    const onVisibilityChange = () => sync(false);
    document.addEventListener("visibilitychange", onVisibilityChange);
    const observer = new IntersectionObserver(([entry]) => {
        if (placement === "sidebar" && visible !== entry.isIntersecting) { visible = entry.isIntersecting; sync(false); }
    });
    observer.observe(panel);
    function dispose() {
        disposed = true;
        stop();
        stopBarWatch();
        releaseBarHost();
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
            else if (placement !== "sidebar") showPlaceholder();
        },
        unmount() {
            host = null;
            placeholder?.remove();
            if (placement === "sidebar") dispose();
        },
        place(mode) {
            if (mode === "topbar" || mode === "actionbar") enterBar(mode);
            else if (mode === "floating") enterFloating();
        },
    };
    syncControls();
}

app.registerExtension({
    name: "ComfyUI.Vitals",
    // The canvas menu is reachable without opening the sidebar, which is exactly when
    // a stale model from the previous workflow is noticed: it belongs here as well as
    // on the readout itself.
    getCanvasMenuItems() {
        return [
            null,
            {
                content: "Clear memory cache",
                title: "Unload cached models and drop the execution cache",
                callback: () => { void clearMemoryCache().catch(() => {}); },
            },
        ];
    },
    setup() {
        const sidebarApi = typeof app.extensionManager?.registerSidebarTab === "function";
        if (!sidebarApi) {
            console.warn("ComfyUI-Vitals needs the sidebar extension API to dock into the sidebar.");
        }
        const stylesheet = element("link");
        stylesheet.rel = "stylesheet";
        stylesheet.href = new URL("./vitals.css", import.meta.url).href;
        document.head.append(stylesheet);
        if (sidebarApi) {
            app.extensionManager.registerSidebarTab({
                id: "comfyui-vitals",
                icon: "pi pi-chart-line",
                title: "Vitals",
                tooltip: "ComfyUI Vitals: system resources",
                type: "custom",
                render: renderPanel,
                destroy: () => activePanel?.unmount(),
            });
        }
        // A restored top bar or floating bar must not wait for the sidebar to be opened.
        if (preferences.mode !== "sidebar") {
            renderPanel(null);
            activePanel?.place(preferences.mode);
        }
    },
});
