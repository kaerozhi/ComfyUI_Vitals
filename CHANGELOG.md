# Changelog

## Unreleased

- R02: Exclude the entire local `docs/` directory from Git.
- R03: Continue detecting other NVIDIA GPUs when a device handle or name is unavailable.
- R04: Preserve dependency import errors on subsequent sampling requests.
- R05: Preserve graphs across browser-tab switches, mark sampling gaps and suppress intentional-abort offline flashes.
- R06: Log failed sampling during shutdown without preventing later host cleanup handlers.
- Remove status text from docked and detached monitors; retain Pause/Resume, stale dimming and error tooltips.
- Arrange detached controls in compact rows beside the graphs, with a full-width GPU selector when needed.
- Remove the detached Close button; keep Pause and Dock in an equal-width button row.
