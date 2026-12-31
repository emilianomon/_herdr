---
name: fix-mods
description: Routine to repair these Herdr mods when they stop working, mostly right after a Herdr app update (no tab names, stock sidebar or tab bar, no app links, no Usage / Notifications / Jobs panels). Finds the cause (layout `herdr` rejected, a block not placed, a mod failing to load) and fixes it in `bin/herdr-layout.py` or the mod. Use for "my mods stopped working", "mods broken after the update", "fix the mods", "/fix-mods". A reinstall or new machine is /herdr-setup.
---

# Fix mods

`/herdr-dev` specs and review chain apply. Run from the repo root.

## Why they all stop at once
Mods run only while layout `herdr` (`~/.config/herdr-app/layouts/herdr.json`) holds them. `bin/tab-namer-install.sh` rebuilds it from the shipped `layouts/main.json` with `bin/herdr-layout.py`. A Herdr update that reshapes `main` makes that layout invalid (Herdr rejects the whole file) or leaves blocks on the shipped mods.

## Steps
1. Diagnose (read-only): `herdr-app status` (`layout`, `errors`), `~/.config/herdr-app/layout.error`, `bin/setup-check.sh` (❌ lines), `herdr-app check ~/.config/herdr-app/mods/<mod>` per mod.
2. Learn what changed: the top of `~/.config/herdr-app/update-notes-cache.md`, Herdr's docs `~/.config/herdr-app/AGENTS.md` (Layouts, Layout options), the shipped `mods/<name>/main.js`.
3. Compare the node tree of `layouts/main.json` (ids, `content` of each block, `options.*.set` targets) with what `bin/herdr-layout.py` expects. Its `warning: no ... block` lines = a mod silently not placed.
4. Fix the generator (never hand-edit `herdr.json`; it is rebuilt) and add the new shape to `bin/test-herdr-layout.py`. A mod that fails `herdr-app check`: fix the mod (re-clone the shipped one it copies when needed, specs in `/herdr-dev`).
5. Install and verify: `python3 -B bin/test-herdr-layout.py`, `bin/tab-namer-install.sh` (no `warning: ...` line from `herdr-layout.py`, every mod `check passed`; `herdr-app check` `WARN` lines are normal), `herdr-app status` errors `[]`, `bin/setup-check.sh --fix` → `setup ok`. Ask the user to look.
6. Specs and README in sync, HERDR REVIEW CHAIN, report.

## Learnings
- Herdr 0.1.19: `main` became the "sheet" layout. `brand` (workspace-chrome) → `sidebar-top` (`sheet-side` part `top`), `spaces` → `sheet-side` part `spaces`, `tabs` → `sheet-tabs`, footer → `sidebar-footer` (`sheet-side` part `foot`, kept), pane header `sheet-pane` (replaced by `app-link`).
- `options.pane_gaps.set` patches node `main`; our `main` → stack (`task-view`) made Herdr reject the layout ("content.pane requires an existing pane style on a tab block"). Patches go to `task-view`. Options only the replaced sheet mods read (`sidebar_button`, `space_marks`, `helpers`) are dropped.
