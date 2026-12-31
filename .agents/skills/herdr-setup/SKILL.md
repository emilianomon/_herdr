---
name: herdr-setup
description: Routine to install, reinstall, update or repair Herdr with every customization of this repo (mods, layout `herdr`, keys, launchers, notifiers, app icon, CLI model defaults) and to back up and restore the user's own Herdr state (settings, keys, themes, pins, space order, the note, mod data) with `bin/herdr-backup.py`. Use for "reinstall / update / fresh install Herdr", "set Herdr up on a new machine", "how do I get the mods back", "mods / keys / layout / launchers missing" (mods that stopped working after a Herdr update: /fix-mods), "back up / restore my Herdr settings".
---

# Herdr setup

Rules referenced by name are in `AGENTS.md` at the repo root. Read it first. Run the scripts from the repo root (`bin/...`). The user installs Herdr, quits or opens its app and signs in; you run the scripts. Ask the user with the question tool.

## 0. Where things live
| What | Source of truth | Installed to | Comes back by |
|---|---|---|---|
| These mods (`herdr-mods/<name>`: `tab-namer`, `app-link`, `herdr-spaces`, `herdr-tabs`, `herdr-picker`, `herdr-chrome`, `herdr-settings`, `git-graph`, `space-notes`, ...) | `herdr-mods/` (git) | `~/.config/herdr-app/mods/<name>` (copies; Herdr does not load a symlinked mod) | `bin/setup-check.sh --fix` |
| Herdr's own mods and layouts (`agents`, `spaces`, `tabs`, `main`, ...) | Herdr | listed in `~/.config/herdr-app/installed.json` | the Herdr install itself |
| Layout `herdr`, our keys in `keys.json`, launchers, notifiers, app icon, CLI model defaults | `bin/install.sh`, `bin/tab-namer-install.sh` | `~/.config/herdr-app`, `~/.local/bin`, `~/.claude`, `~/.codex` | `bin/setup-check.sh --fix` |
| The Orchestrator folder (Settings > Orchestrator) and its cached workflow values | `~/.config/herdr-app/data/herdr-settings/` | — | `bin/herdr-backup.py restore` (part of `data/`), or set it again in the Settings dialog |
| User state: `settings.json`, `keys.json`, `themes/`, `shared.json` (pins, space order, colors, Notifications, toggles), personal `layouts/` and `layouts/.state/`, `data/` (the note, usage, costs, mod data) | only `~/.config/herdr-app` | — | `bin/herdr-backup.py restore` |
| Subscription accounts (Settings > Subscriptions) and their rotation state (`data/t3-limits/accounts`, `data/t3-limits/rotation`) | this machine's keychain and CLI logins | — | not backed up (logins and tokens bound to this machine): the user adds them again in Settings > Subscriptions |
| Sessions and jobs (`.session/`, `jobs.local.json`), MCP config, CLI logins | outside the Herdr config | — | not touched by a reinstall; `bin/restore.sh` brings the saved session back |

Never copy files into `~/.config/herdr-app/mods/` by hand: change `herdr-mods/`, then run the installer.

## 1. Repair (mods, keys, layout or launchers missing; tabs not auto-named)
1. Herdr window open (the layout switch needs it).
2. `bin/setup-check.sh --fix` (on any ❌ it runs `bin/install.sh` and checks again). It must end with `setup ok`.
3. Still ❌: report only those lines. A mod error: `bin/tab-namer-install.sh` must end with `check passed`.

## 2. Before a reinstall or Herdr update
1. `python3 bin/herdr-backup.py backup` → `<backup dir>/herdr-app-<ts>.tgz` (`$HERDR_BACKUP_DIR`, else `.herdr-backups` beside this repo; the newest 10 kept). Give the user the path; for another machine they copy that file over.
2. `git status --short` and `git fetch -q origin && git log --oneline origin/HEAD..HEAD`: another machine gets only what is committed and pushed. Report what is not; commit or push only on the user's explicit request (NEVER COMMIT WITHOUT PERMISSION).
3. Live agents: a reinstall that keeps herdr-core running keeps them; otherwise the autosave (`.session/latest.json`) brings them back through `bin/restore.sh`.

## 3. Reinstall on this machine
1. The user installs Herdr. Check `hc --version` and `herdr-app --version` (both in `~/.local/bin`).
2. The user QUITS the Herdr app (Herdr rewrites `shared.json` while it runs).
3. `python3 bin/herdr-backup.py restore --dry-run` (newest backup; `--from <file>` for another), then `python3 bin/herdr-backup.py restore`. It saves the files it replaces to `<backup dir>/pre-restore/` first and refuses while Herdr runs. Skip both when there is no backup (`list` shows none): the user state starts fresh.
4. The user opens the Herdr window.
5. `bin/setup-check.sh --fix`, until `setup ok` (section 1). It re-adds our keys only where still free, so a restored `keys.json` keeps the user's own bindings.
6. Orchestrator features: the user sets the Orchestrator folder in the Settings dialog (Cmd+Shift+P > Settings (mods), or the gear in the sidebar header), unless the restore brought it back.

## 4. New machine
1. Needs Herdr, Claude Code, Codex (optional), Node, Python 3, `git`, `gh` (logged in, for the PRs of the right-click menus and the Actions line of a Push).
2. Clone this repo where the user wants it (any folder).
3. A backup from the old machine: copy it into the backup dir, then section 3 steps 2-3.
4. Herdr window open, `bin/setup-check.sh --fix` until `setup ok`.
5. `~/.zshenv`: the user adds `source <this repo>/bin/env-guard.zsh` (`setup-check.sh` warns while it is missing; TRANSCRIPTS).
6. Section 3 step 6.

## 5. Back up or restore only ("back up my Herdr settings", "restore my Herdr settings")
- Back up: section 2 step 1. List: `python3 bin/herdr-backup.py list`.
- Restore: section 3 steps 2-5. An earlier state: `--from <path>`. The restore prints the `pre-restore/` archive it wrote: restoring it puts back the files that restore replaced (files it added stay).

## 6. Report
One table `step | result`: each step run with ✅ / ❌ / ⚠️ / 🟡 and its path (backup file, `pre-restore` file), steps waiting on the user (🟡 install, quit or open Herdr, sign in) first. Nothing else.
