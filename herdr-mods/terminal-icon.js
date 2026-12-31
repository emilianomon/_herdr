import { div, svg, image } from "gpui-kit";
import { terminals, panes, spaces, focused, shared, setShared } from "herdr";
import { inOrchestratorHome, hasOrchestrator, ORC_SPACES } from "./settings.js";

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

// A terminal record that runs an agent now (owners.py is_agent; its launcher counts). Unlike agentLike, the harness label
// alone does not count: it stays on a shell whose agent ended.
export function runsAgent(terminal, pane = null) {
  return isAgentPane(terminal) || isAgentPane(pane) || Boolean(harnessOfApp(String(terminal?.agent ?? "").replace(/^herdr-/, "")));
}

// REVIEW CHAT (bin/review-chat.py): the chat terminal of a space's Review dialog. It has no pane and is shown only in
// that dialog, so the lists of space-less terminals leave it out.
export function isReviewChat(terminal) {
  return Boolean(terminal?.labels?.["review.chat"]);
}

// TASK MARKS (bin/task-mark.py, references/sidebar.md): the mark of an Orchestrator's terminal, "ready" | "done" | null,
// and when it was set (ms).
export function taskMark(terminal) {
  const mark = terminal?.labels?.["herdr.mark"];
  return mark === "ready" || mark === "done" ? mark : null;
}
export const taskMarkAt = (terminal) => Number(terminal?.labels?.["herdr.mark-at"]) || 0;

// PERMANENT ORCHESTRATOR (bin/overseer.py): Herdr keeps its terminal alive and only the Notes view shows it, so the
// lists, closers and menus of terminals leave it out.
export function isOverseer(terminal) {
  return terminal?.state === "live" && terminal.labels?.["herdr.overseer"] === "1";
}
export function overseerTerminal(all = terminals()) {
  return (all ?? []).find((t) => isOverseer(t) && !t.address.includes("/"))?.address ?? null;
}
export const overseerWorks = (all = terminals()) => hasOrchestrator() && (all ?? []).some((t) => isOverseer(t) && !t.address.includes("/") && t.status === "working");
// focused(), but while the permanent Orchestrator has the keyboard: the shown tab's terminal, for what acts on the space
// (its Review, git check, PR, a new terminal's folder). Herdr names no focused pane while a layout terminal has the
// keyboard, so herdr-tabs keeps the pane last used of a split tab (keepWorkPane).
const WORK_PANE = "herdr-tabs.work-pane"; // {tab, pane}
export function keepWorkPane(f = focused()) {
  const last = shared(WORK_PANE);
  if (!f?.pane || !f.terminal || (last?.pane === f.pane && last.tab === f.tab)) return;
  if (panes().filter((p) => p.tab === f.tab && p.terminal).length > 1) setShared(WORK_PANE, { tab: f.tab, pane: f.pane });
}
export function workFocus(f = focused(), all, ps) {
  if (!f?.terminal || f.terminal !== overseerTerminal(all)) return f;
  const own = (ps ?? panes()).filter((p) => p.tab === f.tab && p.terminal);
  const last = shared(WORK_PANE)?.pane, pane = own.find((p) => p.pane === last) ?? own[0];
  return { ...f, pane: pane?.pane ?? null, terminal: pane?.terminal ?? null, cwd: pane?.cwd ?? null, shown: null, agent: null };
}
// The Notes icon: an outline crown while the Notes hold the permanent Orchestrator, else a notebook.
export const notesIcon = () => `mods/space-notes/${hasOrchestrator() ? "crown-outline" : "notebook-pen"}.svg`;
// Its name in the app: the permanent Orchestrator is the "Overseer".
export const notesName = () => (hasOrchestrator() ? "Overseer" : "Notes");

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

// QUESTION OWNERS: bin/owners.py's rule for the mods. ownerOf(address): the agent that relays that agent's questions to
// the user (its live agent parent, else the live Orchestrator of its space, else the permanent Orchestrator), or null: an
// Orchestrator, or nobody owns it. leads(address): it is an Orchestrator there.
export function questionOwners(ts = terminals(), ps = panes(), all = spaces()) {
  const live = new Map(), children = new Map(), paneOf = new Map(), found = new Map();
  for (const t of ts ?? []) {
    if (!t?.address || t.address.includes("/") || (t.state && t.state !== "live")) continue;
    live.set(t.address, t);
    if (t.parent) children.set(t.parent, [...(children.get(t.parent) ?? []), t]);
  }
  for (const p of ps ?? []) if (p.terminal && !paneOf.has(p.terminal)) paneOf.set(p.terminal, p);
  const agent = (t) => Boolean(t) && runsAgent(t, paneOf.get(t.address));
  const home = (t) => agent(t) && !isReviewChat(t) && inOrchestratorHome(paneOf.get(t.address)?.cwd ?? t.cwd);
  const leadsAgents = (t) => Boolean(t) && leads(t.address) && (children.get(t.address) ?? []).some(agent);
  function leads(address) {
    const t = live.get(address), kids = children.get(address) ?? [];
    if (home(t)) return true;
    if (!agent(t) || agent(live.get(t.parent))) return false;
    return kids.some(agent) || (kids.length > 0 && !t.parent);
  }
  const pick = (members, is) => {
    const own = members.find((a) => is(live.get(a)));
    if (own) return own;
    const votes = new Map();
    for (const a of members) {
      const parent = live.get(a)?.parent;
      if (parent && is(live.get(parent))) votes.set(parent, (votes.get(parent) ?? 0) + 1);
    }
    return [...votes].sort((x, y) => y[1] - x[1])[0]?.[0] ?? null;
  };
  const ofSpace = (space) => {
    if (!space || space.machine || ORC_SPACES.includes(String(space.name ?? "").toLowerCase())) return null;
    if (!found.has(space.id)) {
      const members = (space.tabs ?? []).flatMap((tab) => (ps ?? []).filter((p) => p.tab === tab.id && p.terminal).map((p) => p.terminal));
      found.set(space.id, pick(members, home) ?? pick(members, leadsAgents));
    }
    return found.get(space.id);
  };
  const spaceOf = (t) => {
    const tab = paneOf.get(t.address)?.tab;
    if (tab) return (all ?? []).find((s) => (s.tabs ?? []).some((x) => x.id === tab));
    const name = String(t.where ?? "").split(" / ")[0], hits = (all ?? []).filter((s) => name && !s.machine && s.name === name);
    return hits.length === 1 ? hits[0] : null;
  };
  const ownerOf = (address) => {
    const t = live.get(address);
    if (!agent(t) || home(t)) return null;
    if (agent(live.get(t.parent))) return t.parent;
    if (leads(address) || !hasOrchestrator() || isReviewChat(t)) return null;
    const last = overseerTerminal([...live.values()]);
    return ofSpace(spaceOf(t)) ?? (home(live.get(last)) ? last : null);
  };
  return { ownerOf, leads };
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
