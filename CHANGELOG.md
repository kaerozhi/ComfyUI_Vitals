# Changelog

## Unreleased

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
