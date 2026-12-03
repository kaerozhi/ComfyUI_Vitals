# Changelog

## Unreleased

## 0.2.0 - 2026-12-03

- Publish as `comfyui-vitals-plus` under the `kaerozhi` publisher. The upstream
  `comfyui-vitals` id belongs to the original author, so this fork needs its own
  registry entry, repository URL and MIT license file.
- Add a **PWR** card per GPU: board power draw in watts from NVML, plotted against
  the card's enforced power limit. The sidebar card shows `Limit N W · N W
  headroom`, compact placements show `draw / limit W`, and a GPU that is saturated
  but drawing well under its limit is called out, since that points at the workflow
  rather than the card.
- Add **Clear cache** to the panel controls and **Clear memory cache** to the
  canvas context menu. Both call the new `POST /vitals/purge` endpoint, which hands
  `unload_models` and `free_memory` to ComfyUI's prompt worker, waits for the worker
  to consume them, then reports the VRAM and RAM that came back. A clear requested
  while a prompt is running is reported as queued instead of racing the prompt.
- Scale the power card against the enforced limit instead of a fixed ceiling, with
  coral at 85% of the limit, and fall back to a 600 W reference when a driver does
  not report one.
- Keep the top bar strip on screen when the frontend has not laid out its
  right-hand actions yet: an action cluster that has not moved right is ignored and
  the offset is recomputed on every refresh, instead of pushing the strip off the
  left edge.
- Add `tests/browser_power.py` covering the power card against the stats payload
  and both cache-clear entry points, and extend the visibility fixture with power
  fields.
- Stop the readout strip from resizing as its readings change. Every value cell in
  the compact strip is now pinned to the width of the longest reading it can show,
  with tabular figures and right alignment, so `7%` and `100%` occupy the same space.
  Previously the action bar card, which is sized by its widest row, dragged its own
  left edge -- and the menu row above it -- sideways on every refresh. Both
  placements are now checked for that drift in the browser tests.
- Right-align the action bar's button row while the readout lives in that card, so
  the readings and the buttons share a right edge. The card is sized by its widest
  row, and once the readings became the wider one the buttons were left sitting at
  the card's left edge with dead space to their right. The extension marks the card
  only while the strip is attached and clears the mark when it moves, so the action
  bar returns to the frontend's own layout.
- Add **Top bar** and **Action bar** placements: the same single compact line with
  CPU, RAM, GPU and VRAM traces, either overlaid on the right of the ComfyUI top
  bar next to the user avatar, or appended as a second row of the action bar card
  and right-aligned under that card's own controls. Both stay visible without
  opening the sidebar and restore on reload.
- Place the strip without joining the frontend's flex row, because the top bar
  sets a computed margin on its own right-hand actions. The action bar row spans
  the card's existing width, so it never competes with the workflow tabs.
- Order the hover-only controls before the readings, so the readings end flush
  with their host instead of leaving a gap the width of the hidden controls.
- Re-attach the strip automatically when the frontend rebuilds either bar, and
  fall back to the sidebar when the chosen bar is missing or collapsed.
- Persist the placement (sidebar, floating, top bar or action bar) alongside the
  other preferences.
- Add `tests/browser_topbar.py` and `tests/browser_actionbar.py` covering
  placement, live updates, self re-attach and the round trip back to the sidebar.
- R02: Exclude the entire local `docs/` directory from Git.
- R03: Continue detecting other NVIDIA GPUs when a device handle or name is unavailable.
- R04: Preserve dependency import errors on subsequent sampling requests.
- R05: Preserve graphs across browser-tab switches, mark sampling gaps and suppress intentional-abort offline flashes.
- R06: Log failed sampling during shutdown without preventing later host cleanup handlers.
- Remove status text from docked and detached monitors; retain Pause/Resume, stale dimming and error tooltips.
- Arrange detached controls in compact rows beside the graphs, with a full-width GPU selector when needed.
- Remove the detached Close button; keep Pause and Dock in an equal-width button row.
