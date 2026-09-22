# Changelog

## Unreleased

- Add a **Top bar** placement: a single compact line with CPU, RAM, GPU and VRAM
  traces, overlaid on the right of the ComfyUI top bar next to the user avatar.
  It stays visible without opening the sidebar, and restores on reload.
- Place the strip without joining the frontend's flex row, because the top bar
  sets a computed margin on its own right-hand actions.
- Re-attach the strip automatically when the frontend rebuilds the top bar, and
  fall back to the sidebar if the build has no top bar at all.
- Persist the placement (sidebar, floating or top bar) alongside the other
  preferences.
- Add `tests/browser_topbar.py` covering placement, live updates, self re-attach
  and the round trip back to the sidebar.
- R02: Exclude the entire local `docs/` directory from Git.
- R03: Continue detecting other NVIDIA GPUs when a device handle or name is unavailable.
- R04: Preserve dependency import errors on subsequent sampling requests.
- R05: Preserve graphs across browser-tab switches, mark sampling gaps and suppress intentional-abort offline flashes.
- R06: Log failed sampling during shutdown without preventing later host cleanup handlers.
- Remove status text from docked and detached monitors; retain Pause/Resume, stale dimming and error tooltips.
- Arrange detached controls in compact rows beside the graphs, with a full-width GPU selector when needed.
- Remove the detached Close button; keep Pause and Dock in an equal-width button row.
