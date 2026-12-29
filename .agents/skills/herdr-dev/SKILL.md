---
name: herdr-dev
description: Herdr development specs and risk-based review selection for the mods, scripts, configuration and behavioral instructions of this repo. Run applicable reviewers and reuse valid evidence before reporting an implementation complete.
---

# Herdr development

For any agent changing this repo. Rules referenced by name are in `AGENTS.md` at the repo root. Read it first. Run the scripts from the repo root (`bin/...`).

## 1. Specs (read the area before changing it)
The specs below are the rules of this repo. Read the file of the area you change; keep every behavior it states unless the user changes it, then update the spec in the same change.
| Area | File |
|---|---|
| Spaces list, terminal rows, badges, Usage block, favicons, hover cards (agent name / model / effort badges), sidebar logo | `references/sidebar.md` |
| Pane header (app link, branch, Handoff pill), spinner, Cmd+W, tab strip, Orchestrator aliases, pinned tabs | `references/tabs-panes.md` |
| Panel buttons, the Review dialog (file diff dialog, Push, Fetch), the Questions dialog (Cmd+Shift+E), PR panel, the Notes / Overseer (note and permanent Orchestrator side by side), dialogs | `references/panels.md` |
| Default agent, Cmd+Shift+T (closed terminals) / O / F, Cmd+P search, Cmd+Shift+P actions, keyboard navigation, Ctrl+Tab switcher | `references/keys-picker.md` |
| Agent watchdog, permanent Orchestrator, stall probe, mod memory guard, app icon, plan notifications, quiet agent terminals, `models.json` readers | `references/system.md` |
| Jobs | `references/jobs.md` |
| Responsive window: modes (wide / medium / tablet / phone), phone regions and bar, panel on demand, fitted overlays, the controller | `references/responsive.md` |

## 2. Install and checks
- Mods are copied from the working tree: after a mod change run `bin/tab-namer-install.sh` (must end with `check passed`); `bin/setup-check.sh --fix` must end with `setup ok`.
- Upstream mods (`pr-flow`, `t3-limits`; `git-graph` keeps its history only): the upstream commit and our `local:` changes are listed in each mod's `UPSTREAM`; re-apply them after an upstream update.
- README IN SYNC: update `README.md` in the same change.

## 3. Review applicability

Apply REVIEW APPLICABILITY, REVIEW TRIGGERS and REVIEW REUSE AND EVIDENCE in AGENTS.md before spawning. The invoking session selects roles, runs checks and applies fixes. Scope reviews to your own actual changes and affected paths in this shared tree.

| Role | Start condition |
|---|---|
| bug-finder | Changed behavior, compatibility or behavioral instructions: correctness only, regressions are the regression-detector's. |
| regression-detector | Every implementation that changes behavior, whatever its size (AGENTS.md, REGRESSION CHECK): its own reviewer, on the final diff, with a recheck after every later fix. Exempt: prose, comments, typos, an empty diff. |
| style-guide | Changed conventions need judgment beyond automated checks. |
| unused-code | Symbols, imports, exports, routes, fields or consumers were added, removed, renamed or disconnected. |
| performance | Credible runtime risk in rendering, layout, polling, queries, allocations or I/O, including scripts and configuration that feed these paths. |
| impartiality-check | Every implementation with a non-empty task diff, whatever its size or kind (AGENTS.md, IMPARTIALITY CHECK): values and assumptions of one machine, user or organization. Never inapplicable while the diff is not empty. |

Ordinary prose uses author checks. Product claims, deployment, migration and security guidance use one relevant subject reviewer. Rules, skills, workflows, templates and executable examples are reviewed for the behavior they control. Unclear applicability uses one focused reviewer. Small behavior changes still receive correctness and regression review.

### Run applicable reviews

- Reviewers are read-only subagents of your session. Use your harness role file and its reviewer model from models.json. Codex uses fork_turns "none" so the role model applies. If subagents are unavailable, perform each applicable review yourself and label it.
- Brief each reviewer with the goal, reviewed revision or working-tree diff identity, exact task hunks, affected behavior and assigned risk. Independent applicable roles may run in parallel. Keep correctness and regression scopes distinct.
- Fix confirmed findings and run affected checks. Send focused rechecks to the same reviewer. Reassess applicability when fixes add behavior. Reject unrelated or incorrect findings with evidence.
- Record completed, reused and inapplicable roles in the existing task report with reasons, scope, relevant rule versions, check results and reviewed revision or working-tree diff identity. Reuse requires accessible evidence and unchanged reviewed content, relevant rules and dependency assumptions. Inspect target deltas, conflict resolutions and contract interactions before reuse.
- Run checks appropriate to the changed behavior. Repeat checks when edits, failures or unresolved concerns invalidate earlier results. A mod change still requires bin/tab-namer-install.sh and setup verification.
