import { div, svg, image } from "gpui-kit";
import { terminals } from "herdr";
import { inOrchestratorHome } from "./settings.js";

// INTEGRATION CONTRACT (settings.js): an Orchestrator is an agent whose folder is the Settings Orchestrator folder or
// inside it. No folder set: nothing is an Orchestrator by folder.
export { inOrchestratorHome };

// The agent harnesses _herdr runs, in models.json priority order (p1, p2): label, launcher (bin/herdr-*) and the
// names Herdr gives their terminals (pane.app / program.name). The one list every mod reads.
export const HARNESSES = {
  claude: { label: "Claude", launcher: "herdr-claude", apps: ["claude-code", "claude"] },
  codex: { label: "Codex", launcher: "herdr-codex", apps: ["codex"] },
};
export const HARNESS_ORDER = Object.keys(HARNESSES);
export const AGENT_APPS = HARNESS_ORDER.flatMap((key) => HARNESSES[key].apps);
const APP_HARNESS = Object.fromEntries(HARNESS_ORDER.flatMap((key) => HARNESSES[key].apps.map((app) => [app, key])));

// "claude" | "codex" | null for a Herdr app or program name ("claude-code", "Claude Code", "codex").
export function harnessOfApp(app) {
  return APP_HARNESS[String(app ?? "").trim().toLowerCase().replace(/\s+/g, "-")] ?? null;
}
// The harness of a pane: its app, else its program name.
export const harnessOf = (pane) => harnessOfApp(pane?.app) ?? harnessOfApp(pane?.program?.name);

// A Claude or Codex pane / terminal record (Herdr sets program.agent for both).
export function isAgentPane(pane) {
  return Boolean(pane?.program?.agent);
}

// A launcher still starting can be identified by its terminal label or command.
const LAUNCHERS = new Set(Object.values(HARNESSES).map((h) => h.launcher));
export function agentLike(terminal) {
  if (isAgentPane(terminal) || harnessOfApp(terminal.labels?.["agent.harness"])) return true;
  const command = String(terminal.argv?.[0] ?? "").split("/").pop();
  return LAUNCHERS.has(command) || Boolean(harnessOfApp(command));
}

// REVIEW CHAT (bin/review-chat.py): the chat terminal of a space's Review dialog. It has no pane and is shown only in
// that dialog, so the lists of space-less terminals leave it out.
export function isReviewChat(terminal) {
  return Boolean(terminal?.labels?.["review.chat"]);
}

// A copy of the pane's program record (name, icon, agent) for the header, the Spaces terminal row and the crown.
export function displayProgram(pane) {
  return { ...(pane?.program ?? {}) };
}

// The addresses with at least one live hc child, from terminals(); one set for every caller, kept for 1 s.
const PARENTS_EVERY_MS = 1000;
let parentSet = new Set();
let parentsAt = 0;
export function liveParents() {
  const now = Date.now();
  if (now - parentsAt > PARENTS_EVERY_MS) {
    parentsAt = now;
    try {
      const s = new Set();
      for (const t of terminals() ?? []) if (t?.state === "live" && t.parent) s.add(t.parent);
      parentSet = s;
    } catch { /* not available while the mod reloads: keep the last set */ }
  }
  return parentSet;
}

// An Orchestrator (ORCHESTRATOR BY CHILDREN, references/sidebar.md): a local terminal that is an agent in the
// Orchestrator folder, or any local terminal (agent, shell, app) with a live hc child.
// `parents`: the addresses with live children (liveParents(), or a snapshot's own set).
export function isOrchestratorTerminal(pane, _tab, parents = liveParents()) {
  if (!pane?.terminal || pane.terminal.includes("/")) return false;
  if (parents.has(pane.terminal)) return true;
  return isAgentPane(pane) && inOrchestratorHome(pane.cwd);
}

export function terminalIcon(program, size, color, orchestrator = false, { detached = false, background, badgeColor = color } = {}) {
  if (!program?.icon && !detached && !orchestrator) return null;
  const asset = program?.icon ?? "mods/workspace-chrome/terminal.svg";
  const base = !program?.icon || program.tint ? svg(asset).size(size).flex_none().text_color(color)
    : image(asset).size(size).flex_none();
  const crowned = Boolean(orchestrator);
  if (!crowned && !detached) return base;
  const icon = div().relative().size(size).flex_none().child(base);
  if (crowned) icon.child(svg("mods/herdr-tabs/crown.svg").absolute().left((size - 8) / 2).top(-5).size(8).text_color("#e8b34b"));
  if (detached) icon.tooltip("Detached terminal · Keep to interact")
    .child(div().absolute().right(-2).bottom(-2).size(10).rounded(3).bg(background).flex().items_center().justify_center()
      .child(svg("mods/herdr-tabs/eye.svg").size(8).text_color(badgeColor)));
  return icon;
}
